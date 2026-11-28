// 명단 관리 — 반 만들기, 학생 개별/일괄 등록, 얼굴 등록
import { db } from '../db.js';
import { state, currentClass, refreshClasses, rememberClass } from '../state.js';
import { h, toast, errText, downloadCSV, isoDate } from '../util.js';
import { openModal } from '../modal.js';
import { detectOne, frameCanvas, imageFromFile, startCamera, stopCamera, vectorsOf, packVectors, distance } from '../face.js';

export async function mount(root) {
  let students = [];
  let counts = new Map();
  // 지금 화면의 '학생 추가' 입력칸들 (renderRight 가 다시 그릴 때마다 바뀐다)
  let addForm = null;
  let adding = false;

  await refreshClasses();

  const classList = h('div', { class: 'class-list' });
  const newName = h('input', { class: 'input', placeholder: '예: 10학년 A반', maxlength: '60' });
  const newDesc = h('input', { class: 'input', placeholder: '설명 (선택)' });
  const classCountEl = h('span', { class: 'tiny muted', text: `${state.classes.length}개` });

  // Enter 로도 반을 만들 수 있게 (한글 조합 중 Enter 는 글자 확정이므로 건너뛴다)
  for (const el of [newName, newDesc]) {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); createClass(); }
    });
  }

  const leftPanel = h('section', { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', { text: '반 / 그룹' }), classCountEl),
    h('div', { class: 'panel-body' },
      classList,
      h('div', { class: 'field' }, h('label', { text: '새 반 이름' }), newName),
      h('div', { class: 'field' }, newDesc),
      h('button', { class: 'btn btn-primary btn-block', type: 'button', style: null, onclick: createClass }, '반 추가')));

  const rightPanel = h('section', { class: 'panel' });
  root.replaceChildren(
    h('div', { class: 'page-head' },
      h('div', {},
        h('span', { class: 'eyebrow', text: '명단 관리' }),
        h('h1', { text: '반과 학생 명단' }),
        h('p', { class: 'sub', text: '엑셀에서 복사한 명단을 그대로 붙여넣을 수 있습니다. 얼굴을 등록해 두면 출석 체크에서 자동으로 인식합니다.' }))),
    h('div', { class: 'manage-grid' }, leftPanel, rightPanel));

  // ---------------- 반 ----------------
  function renderClasses() {
    classCountEl.textContent = `${state.classes.length}개`;
    classList.replaceChildren(...(state.classes.length ? state.classes.map((c) => {
      const n = counts.get(c.id) ?? '';
      return h('button', {
        class: `class-item${c.id === state.classId ? ' on' : ''}`, type: 'button', dataset: { id: String(c.id) },
        onclick: () => { rememberClass(c.id); renderClasses(); renderRight(); },
      },
        h('span', {}, h('b', { text: c.name }), c.description ? h('small', { text: c.description }) : null),
        h('span', { class: 'cnt', text: n === '' ? '–' : String(n) }));
    }) : [h('p', { class: 'tiny muted', text: '아직 반이 없습니다. 아래에서 첫 반을 만들어 주세요.' })]));
  }

  async function loadCounts() {
    try {
      const all = await db.students();
      const map = new Map();
      for (const s of all) map.set(s.class_id, (map.get(s.class_id) || 0) + 1);
      counts = map;
    } catch (e) {
      counts = new Map();
    }
  }

  async function createClass() {
    const name = newName.value.trim();
    if (!name) { toast('반 이름을 적어 주세요.', 'warn'); return; }
    try {
      const c = await db.createClass({ name, description: newDesc.value.trim() });
      newName.value = '';
      newDesc.value = '';
      await refreshClasses();
      rememberClass(c.id);
      await loadCounts();
      renderClasses();
      await renderRight();
      toast(`${c.name} 을(를) 만들었습니다.`, 'ok');
    } catch (e) {
      toast(errText(e), 'err');
    }
  }

  // ---------------- 오른쪽: 학생 ----------------
  async function renderRight() {
    const cls = currentClass();
    if (!cls) {
      rightPanel.replaceChildren(h('div', { class: 'empty', text: '왼쪽에서 반을 먼저 만들어 주세요.' }));
      return;
    }
    try {
      students = await db.students(cls.id);
    } catch (e) {
      students = [];
      toast(errText(e), 'err');
    }
    students.sort((a, b) => {
      const an = a.student_no || '', bn = b.student_no || '';
      if (an && bn) return an.localeCompare(bn, 'ko', { numeric: true });
      if (an) return -1;
      if (bn) return 1;
      return a.name.localeCompare(b.name, 'ko');
    });
    const withFace = students.filter((s) => vectorsOf(s.face_descriptor).length).length;

    const noInput = h('input', { class: 'input in-no', placeholder: '번호', inputmode: 'numeric' });
    const nameInput = h('input', { class: 'input in-name', placeholder: '이름' });
    const memoInput = h('input', { class: 'input in-memo', placeholder: '메모 (선택)' });
    const emailInput = h('input', { class: 'input in-email', placeholder: '학생 구글 이메일 (선택)', inputmode: 'email' });
    addForm = { no: noInput, name: nameInput, memo: memoInput, email: emailInput };
    // 함수 안에서 만든 입력칸은 함수 밖(addStudent)에서 보이지 않으므로, 누를 때 넘겨 준다
    const submit = () => addStudent(noInput, nameInput, memoInput, emailInput);
    for (const input of [noInput, nameInput, memoInput, emailInput]) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); }
      });
    }
    const addBtn = h('button', { class: 'btn btn-primary', type: 'button', onclick: submit }, '학생 추가');
    const form = h('div', { class: 'add-form' },
      h('div', { class: 'field' }, h('label', { text: '번호' }), noInput),
      h('div', { class: 'field' }, h('label', { text: '이름' }), nameInput),
      h('div', { class: 'field' }, h('label', { text: '메모' }), memoInput),
      h('div', { class: 'field' }, h('label', { text: '이메일 (선택)' }), emailInput),
      addBtn);

    rightPanel.replaceChildren(
      h('div', { class: 'panel-head' },
        h('div', {},
          h('h2', { text: cls.name }),
          h('span', { class: 'tiny muted', text: `학생 ${students.length}명 · 얼굴 등록 ${withFace}명` })),
        h('div', { class: 'row-inline' },
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => renameClass(cls) }, '반 이름 바꾸기'),
          h('button', { class: 'btn btn-sm btn-red', type: 'button', onclick: () => deleteClass(cls) }, '반 삭제'))),
      h('div', { class: 'panel-body' },
        form,
        h('div', { class: 'row-inline', style: null },
          h('button', { class: 'btn', type: 'button', onclick: () => bulkModal(cls) }, '엑셀·텍스트로 일괄 등록'),
          h('button', { class: 'btn', type: 'button', onclick: () => exportRoster(cls) }, '명단 CSV'),
          h('span', { class: 'tiny muted', text: '이름을 누르면 얼굴 등록·수정 창이 열립니다.' })),
        tableEl()));
  }

  function tableEl() {
    if (!students.length) {
      return h('div', { class: 'empty', text: '학생이 없습니다. 위에서 한 명씩 추가하거나 엑셀 명단을 붙여넣어 주세요.' });
    }
    const rows = students.map((s) => {
      const vecs = vectorsOf(s.face_descriptor);
      return h('tr', {},
        h('td', { class: 'num', text: s.student_no || '–' }),
        h('td', {}, h('b', { text: s.name }),
          s.email ? h('div', { class: 'tiny muted', text: s.email }) : null,
          s.memo ? h('div', { class: 'tiny muted', text: s.memo }) : null),
        h('td', {},
          vecs.length
            ? h('span', { class: 'face-badge face-yes', text: `등록 ${vecs.length}각도` })
            : h('span', { class: 'face-badge face-no', text: '미등록' })),
        h('td', { class: 'actions' },
          h('button', { class: 'btn btn-sm btn-yellow', type: 'button', onclick: () => faceModal(s) }, vecs.length ? '얼굴 다시' : '얼굴 등록'),
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => editStudent(s) }, '수정'),
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => removeStudent(s) }, '삭제')));
    });
    return h('div', { class: 'table-wrap' },
      h('table', {},
        h('thead', {}, h('tr', {},
          h('th', { text: '번호' }), h('th', { text: '이름' }), h('th', { text: '얼굴' }), h('th', { text: '관리' }))),
        h('tbody', {}, rows)));
  }

  async function addStudent(noEl = addForm?.no, nameEl = addForm?.name, memoEl = addForm?.memo, emailEl = addForm?.email) {
    const cls = currentClass();
    if (!cls) { toast('왼쪽에서 반을 먼저 골라 주세요.', 'warn'); return; }
    if (!nameEl || adding) return;
    const name = nameEl.value.trim();
    if (!name) { toast('이름을 적어 주세요.', 'warn'); nameEl.focus(); return; }
    adding = true;
    try {
      await db.addStudent({ classId: cls.id, studentNo: noEl?.value.trim() || '', name, memo: memoEl?.value.trim() || '', email: emailEl?.value.trim() || '' });
      await loadCounts();
      renderClasses();
      await renderRight();
      toast(`${name} 을(를) 추가했습니다.`, 'ok');
      addForm?.name?.focus();
    } catch (e) {
      toast(errText(e), 'err');
    } finally {
      adding = false;
    }
  }

  function editStudent(s) {
    const name = h('input', { class: 'input', value: s.name });
    const no = h('input', { class: 'input', value: s.student_no || '' });
    const memo = h('input', { class: 'input', value: s.memo || '' });
    const email = h('input', { class: 'input', value: s.email || '', inputmode: 'email', placeholder: '구글 로그인 셀프 출석에 씀 (선택)' });
    const save = h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
      if (!name.value.trim()) { toast('이름을 적어 주세요.', 'warn'); return; }
      try {
        await db.updateStudent(s.id, { name: name.value.trim(), student_no: no.value.trim() || null, memo: memo.value.trim() || null, email: email.value.trim() || null });
        m.close();
        await renderRight();
        toast('저장했습니다.', 'ok');
      } catch (e) { toast(errText(e), 'err'); }
    } }, '저장');
    const m = openModal({
      title: '학생 정보 수정',
      body: [
        h('div', { class: 'field' }, h('label', { text: '이름' }), name),
        h('div', { class: 'field' }, h('label', { text: '번호' }), no),
        h('div', { class: 'field' }, h('label', { text: '메모' }), memo),
        h('div', { class: 'field' }, h('label', { text: '이메일 (선택)' }), email),
        h('p', { class: 'tiny muted', text: '이메일은 구글 로그인 셀프 출석에서 본인 확인에만 씁니다. 비워 두면 이름으로 직접 고른 뒤 위치만 확인합니다.' }),
      ],
      footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, '취소'), save],
    });
  }

  async function removeStudent(s) {
    if (!window.confirm(`${s.name} 학생을 명단에서 지울까요? 이 학생의 출석 기록도 함께 지워집니다.`)) return;
    try {
      await db.deleteStudent(s.id);
      await loadCounts();
      renderClasses();
      await renderRight();
      toast('지웠습니다.', 'warn');
    } catch (e) { toast(errText(e), 'err'); }
  }

  function renameClass(cls) {
    const name = h('input', { class: 'input', value: cls.name });
    const desc = h('input', { class: 'input', value: cls.description || '' });
    const save = h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
      if (!name.value.trim()) { toast('반 이름을 적어 주세요.', 'warn'); return; }
      try {
        await db.updateClass(cls.id, { name: name.value.trim(), description: desc.value.trim() || null });
        m.close();
        await refreshClasses();
        renderClasses();
        await renderRight();
        toast('고쳤습니다.', 'ok');
      } catch (e) { toast(errText(e), 'err'); }
    } }, '저장');
    const m = openModal({
      title: '반 정보 바꾸기',
      body: [h('div', { class: 'field' }, h('label', { text: '반 이름' }), name),
        h('div', { class: 'field' }, h('label', { text: '설명' }), desc)],
      footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, '취소'), save],
    });
  }

  async function deleteClass(cls) {
    if (!window.confirm(`${cls.name} 을(를) 지울까요? 학생 명단과 출석 기록이 모두 지워집니다. 되돌릴 수 없습니다.`)) return;
    try {
      await db.deleteClass(cls.id);
      await refreshClasses();
      await loadCounts();
      renderClasses();
      await renderRight();
      toast('반을 지웠습니다.', 'warn');
    } catch (e) { toast(errText(e), 'err'); }
  }

  function exportRoster(cls) {
    const rows = [['번호', '이름', '얼굴 등록', '메모']];
    for (const s of students) rows.push([s.student_no || '', s.name, vectorsOf(s.face_descriptor).length ? 'O' : '', s.memo || '']);
    downloadCSV(`별무리_명단_${cls.name}_${isoDate()}.csv`, rows);
  }

  // ---------------- 일괄 등록 ----------------
  function parseBulk(text) {
    const out = [];
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (/^(번호|No\.?|no|이름|성명)(\s*[,탭\t].*)?$/i.test(line)) continue; // 머리글
      let no = '';
      let name = '';
      let memo = '';
      const cells = line.split(/\t|,|\s{2,}|(?<=\d)\s+(?=\D)/).map((c) => c.trim()).filter((c) => c !== '');
      if (cells.length >= 2) {
        if (/^\d+$/.test(cells[0])) { no = cells[0]; name = cells[1]; memo = cells.slice(2).join(' '); }
        else { name = cells[0]; memo = cells.slice(1).join(' '); }
      } else {
        const m = line.match(/^(\d+)[.)\-]?\s+(.+)$/);
        if (m) { no = m[1]; name = m[2].trim(); }
        else name = line;
      }
      name = name.replace(/^["']|["']$/g, '').trim();
      if (!name || name.length > 40) continue;
      out.push({ student_no: no || null, name, memo: memo || null });
    }
    return out;
  }

  function bulkModal(cls) {
    const area = h('textarea', { class: 'textarea', placeholder: '예)\n1\t김민수\n2\t박서연\n3\t이도현\n\n또는\n1. 김민수\n2. 박서연' });
    const preview = h('div', { class: 'preview-list', hidden: true });
    const count = h('span', { class: 'tiny muted', text: '' });
    let parsed = [];
    area.addEventListener('input', () => {
      parsed = parseBulk(area.value);
      count.textContent = parsed.length ? `${parsed.length}명으로 읽었습니다.` : '';
      preview.hidden = !parsed.length;
      preview.replaceChildren(...parsed.slice(0, 200).map((r) =>
        h('div', {}, h('em', { text: r.student_no || '–' }), h('span', { text: r.name }), r.memo ? h('em', { text: r.memo }) : null)));
    });
    const save = h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
      parsed = parseBulk(area.value);
      if (!parsed.length) { toast('등록할 이름을 찾지 못했습니다.', 'warn'); return; }
      try {
        const rows = parsed.map((r) => ({ ...r, class_id: cls.id }));
        await db.addStudents(rows);
        m.close();
        await loadCounts();
        renderClasses();
        await renderRight();
        toast(`${rows.length}명을 등록했습니다.`, 'ok');
      } catch (e) { toast(errText(e), 'err'); }
    } }, '등록');
    const m = openModal({
      title: `${cls.name} · 명단 일괄 등록`,
      wide: true,
      body: [
        h('p', { class: 'tiny muted', text: '엑셀에서 번호·이름 열을 복사해 붙여넣으세요. 한 줄에 한 명, 탭·쉼표·공백으로 나뉘어도 됩니다. "1. 김민수" 형식도 읽습니다.' }),
        area, count, preview,
      ],
      footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, '취소'), save],
    });
    setTimeout(() => area.focus(), 50);
  }

  // ---------------- 얼굴 등록 ----------------
  function faceModal(student) {
    let shots = vectorsOf(student.face_descriptor).slice();
    let running = false;
    let stream = null;

    const video = h('video', { playsinline: true, muted: true, autoplay: true });
    const stageText = h('p', { class: 'tiny', text: '카메라를 켜고 얼굴을 화면 가운데에 맞춘 뒤 [촬영]을 누르세요. 사진 파일로도 등록할 수 있습니다.' });
    const stage = h('div', { class: 'face-stage' }, video,
      h('div', { class: 'cam-empty' },
        h('p', { text: '카메라가 꺼져 있습니다.' }),
      ));
    const emptyBox = stage.querySelector('.cam-empty');
    const shotList = h('div', { class: 'shots' });
    const msg = h('p', { class: 'tiny muted', text: '' });
    const fileInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });

    function renderShots() {
      shotList.replaceChildren(...(shots.length
        ? shots.map((v, i) => h('span', { class: 'shot' }, h('i'), `각도 ${i + 1}`, h('button', {
            class: 'btn btn-sm', type: 'button', 'aria-label': `각도 ${i + 1} 지우기`,
            onclick: () => { shots.splice(i, 1); renderShots(); },
          }, '✕')))
        : [h('span', { class: 'tiny muted', text: '아직 등록된 얼굴 특징이 없습니다.' })]));
      saveBtn.disabled = !shots.length;
      delBtn.disabled = !shots.length && !vectorsOf(student.face_descriptor).length;
    }

    async function camOn() {
      try {
        stream = await startCamera(video);
        running = true;
        emptyBox.hidden = true;
        camBtn.disabled = true;
        camBtn.textContent = '카메라 켜짐';
      } catch (e) {
        msg.textContent = errText(e);
        toast('카메라를 열지 못했습니다. 사진 파일로 등록할 수 있습니다.', 'warn');
      }
    }

    async function shoot() {
      if (!running) { toast('카메라를 먼저 켜 주세요.', 'warn'); return; }
      shootBtn.disabled = true;
      msg.textContent = '얼굴을 찾는 중…';
      try {
        const box = video.getBoundingClientRect();
        const canvas = frameCanvas(video);
        const r = await detectOne(canvas);
        if (!r) {
          msg.textContent = '얼굴을 찾지 못했습니다. 정면을 보고 밝은 곳에서 다시 시도해 주세요.';
          return;
        }
        if (r.detection.box.width < 70) {
          msg.textContent = '얼굴이 너무 작습니다. 카메라 가까이 와 주세요.';
          return;
        }
        if (shots.length) {
          const near = Math.min(...shots.map((v) => distance(v, r.descriptor)));
          if (near < 0.25) { msg.textContent = '방금 찍은 각도와 거의 같습니다. 고개를 조금 돌려 다른 각도를 찍어 보세요.'; return; }
        }
        shots.push(r.descriptor);
        if (shots.length > 6) shots.shift();
        renderShots();
        msg.textContent = `각도 ${shots.length}장 등록됨. 다른 각도도 찍으면 인식이 좋아집니다.`;
      } catch (e) {
        msg.textContent = errText(e);
      } finally {
        shootBtn.disabled = false;
      }
    }

    async function addFiles(files) {
      for (const file of Array.from(files || [])) {
        if (!file.type.startsWith('image/')) continue;
        msg.textContent = `${file.name} 분석 중…`;
        try {
          const img = await imageFromFile(file);
          const r = await detectOne(img);
          if (!r) { msg.textContent = `${file.name}: 얼굴을 찾지 못했습니다.`; continue; }
          if (r.detection.box.width < 60) { msg.textContent = `${file.name}: 얼굴이 너무 작습니다.`; continue; }
          shots.push(r.descriptor);
          if (shots.length > 6) shots.shift();
          renderShots();
          msg.textContent = `${file.name} 등록 · 모두 ${shots.length}장`;
        } catch (e) {
          msg.textContent = errText(e);
        }
      }
    }

    const camBtn = h('button', { class: 'btn', type: 'button', style: null, onclick: camOn }, '카메라 켜기');
    const shootBtn = h('button', { class: 'btn btn-primary', type: 'button', onclick: shoot }, '촬영');
    const pickBtn = h('button', { class: 'btn', type: 'button', onclick: () => fileInput.click() }, '사진 파일로 등록');
    fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });

    const saveBtn = h('button', { class: 'btn btn-green', type: 'button', onclick: async () => {
      if (!shots.length) return;
      saveBtn.disabled = true;
      try {
        await db.setFace(student.id, packVectors(shots));
        m.close();
        await renderRight();
        toast(`${student.name} 얼굴 ${shots.length}각도 등록 완료`, 'ok');
      } catch (e) {
        saveBtn.disabled = false;
        toast(errText(e), 'err');
      }
    } }, '저장');
    const delBtn = h('button', { class: 'btn btn-sm btn-red', type: 'button', onclick: async () => {
      if (!window.confirm(`${student.name} 학생의 얼굴 등록을 지울까요?`)) return;
      try {
        await db.setFace(student.id, null);
        m.close();
        await renderRight();
        toast('얼굴 등록을 지웠습니다.', 'warn');
      } catch (e) { toast(errText(e), 'err'); }
    } }, '등록 지우기');

    const m = openModal({
      title: `${student.name} · 얼굴 등록`,
      body: [
        h('p', { class: 'tiny muted', text: '여러 각도(정면·좌·우)를 2~3장 등록하면 인식이 안정됩니다. 서버에는 사진이 아니라 숫자 128개의 특징만 저장됩니다.' }),
        stage,
        h('div', { class: 'row-inline' }, camBtn, shootBtn, pickBtn, fileInput),
        shotList, msg, stageText,
      ],
      footer: [delBtn, h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, '취소'), saveBtn],
      onClose: () => { stopCamera(video); },
    });
    renderShots();
    // 창을 열면 모델을 미리 받아 둔다 (첫 촬영이 느리지 않게)
    import('../face.js').then((m2) => m2.ensureModels((t) => { stageText.textContent = t; })).catch(() => {});
  }

  await loadCounts();
  renderClasses();
  await renderRight();

  return { destroy() {} };
}
