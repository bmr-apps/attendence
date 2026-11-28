// 출석 체크 — 실시간 얼굴 인식 + 이름/초성 검색 + 원터치 상태 변경 + 카메라 배경
import { db } from '../db.js';
import { state, currentClass, refreshClasses, rememberClass, go } from '../state.js';
import { local } from '../store.js';
import { h, isoDate, longDate, matchesName, methodText, STATUSES, STATUS_KEY, STATUS_SHORT, toast, errText } from '../util.js';
import { ensureModels, detect, buildPool, match, startCamera, stopCamera, backendName } from '../face.js';
import {
  BACKGROUNDS, CUSTOM_ID, backgroundById, loadImage, shrinkImageFile,
  ensureSegmenter, segmenterState, segmentFrame, Compositor, captureVideoFrame,
} from '../bg.js';
import { openPhotoModal } from '../photo.js';

const COOLDOWN_MS = 60 * 1000;
const PHOTO_WIDTH = 480;
const PHOTO_QUALITY = 0.75;

export async function mount(root) {
  if (!state.classes.length) {
    try { await refreshClasses(); } catch (e) { toast(errText(e), 'err'); }
  }
  if (!state.classes.length) {
    root.replaceChildren(
      h('div', { class: 'page-head' },
        h('div', {}, h('span', { class: 'eyebrow', text: '출석 체크' }), h('h1', { text: '오늘의 출석' }))),
      h('div', { class: 'empty' },
        h('p', { text: '아직 반이 없습니다. 먼저 반을 만들고 학생 명단을 올려 주세요.' }),
        h('div', { class: 'row-inline', style: null },
          h('button', { class: 'btn btn-primary', type: 'button', onclick: () => go('students') }, '명단 관리로 가기'))),
    );
    return {};
  }

  let date = isoDate();
  let students = [];
  let recMap = new Map();
  let photoMap = new Map();       // record id → 사진 data URL (썸네일용)
  let filter = 'all';
  let query = '';
  let running = false;
  let busy = false;
  let timer = null;
  let paintFrame = null;
  let segBusy = false;
  let segFailed = false;
  let pool = [];
  let threshold = Number(local.get('threshold', 0.5));
  if (!Number.isFinite(threshold) || threshold < 0.3 || threshold > 0.65) threshold = 0.5;
  const cooldown = new Map();
  const streak = new Map();
  // 방금 기록을 지운 학생 — 얼굴이 화면에서 벗어났다가 다시 들어와야 새로 기록한다
  // (카메라 앞에 그대로 서 있는데 즉시 다시 찍히면 '삭제가 안 되는 것'처럼 보인다)
  const cleared = new Set();
  const logs = [];
  let destroyed = false;

  // ---------------- 배경 설정 (기기에 기억) ----------------
  let bgMode = String(local.get('bg', 'real') || 'real');
  let customBg = local.get('bgImage', null);
  if (bgMode === CUSTOM_ID && !customBg) bgMode = 'real';
  if (!BACKGROUNDS.some((b) => b.id === bgMode) && bgMode !== CUSTOM_ID) bgMode = 'real';
  let autoShot = local.get('autoShot', true) !== false;

  // ---------------- 뼈대 ----------------
  const classSelect = h('select', {
    class: 'select', 'aria-label': '반 선택',
    onchange: (e) => { rememberClass(Number(e.target.value)); loadStudents(); },
  }, state.classes.map((c) => h('option', { value: String(c.id), selected: c.id === state.classId }, c.name)));

  const dateInput = h('input', {
    class: 'input', type: 'date', value: date, 'aria-label': '출석 날짜',
    onchange: (e) => {
      date = e.target.value || isoDate();
      dateSub.textContent = longDate(date);
      loadRecords();
    },
  });
  const dateSub = h('p', { class: 'sub', text: longDate(date) });

  const camState = h('span', { class: 'pill', text: '대기' });
  const video = h('video', { playsinline: true, muted: true, autoplay: true });
  const compo = h('canvas', { class: 'cam-compo', 'aria-hidden': 'true' });
  const canvas = h('canvas', { class: 'cam-overlay', 'aria-hidden': 'true' });
  const camEmptyText = h('p', { text: '카메라를 켜면 등록된 학생 얼굴을 실시간으로 찾아 자동으로 출석을 기록합니다.' });
  const camStartBtn = h('button', { class: 'btn', type: 'button', onclick: () => startCam() }, '카메라 시작');
  const camEmpty = h('div', { class: 'cam-empty' },
    h('svg', { viewBox: '0 0 48 48', fill: 'none', stroke: '#fff', 'stroke-width': '2.5', 'aria-hidden': 'true' },
      h('rect', { x: '9', y: '14', width: '30', height: '22' }),
      h('circle', { cx: '24', cy: '25', r: '6.5' }),
      h('path', { d: 'M18 14l2.5-4h7l2.5 4', stroke: '#FFDC1A' })),
    camEmptyText, camStartBtn);
  const camStage = h('div', { class: 'cam-stage' }, video, compo, canvas, camEmpty);

  // ---------------- 배경 선택 바 ----------------
  const compositor = new Compositor(compo);
  setCompoVisible(false);

  /** 합성 캔버스 표시/숨김 — hidden 속성과 클래스를 함께 쓴다
   *  (사파리 등에서 [hidden] 이 캔버스에 안 먹는 경우가 있어 실제 배경에서 파란 화면이 비치는 일이 없게) */
  function setCompoVisible(on) {
    compo.hidden = !on;
    compo.classList.toggle('is-off', !on);
  }

  const bgChips = h('div', { class: 'bg-chips', role: 'group', 'aria-label': '카메라 배경' });
  const fileInput = h('input', {
    type: 'file', accept: 'image/*', class: 'bg-file', 'aria-label': '내 배경 이미지 파일',
    onchange: (e) => { const f = e.target.files?.[0]; if (f) setCustomBackground(f); e.target.value = ''; },
  });
  const autoShotInput = h('input', {
    type: 'checkbox', checked: autoShot,
    onchange: (e) => {
      autoShot = e.target.checked;
      local.set('autoShot', autoShot);
      toast(autoShot ? '출석 인정 순간에 사진을 함께 저장합니다.' : '사진 없이 출석만 저장합니다.', autoShot ? 'ok' : 'warn');
    },
  });
  const bgNote = h('p', { class: 'tiny muted bg-note' });

  function iconFor(id) {
    if (id === 'real') {
      return h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': '2' },
        h('rect', { x: '3', y: '4', width: '18', height: '16' }),
        h('circle', { cx: '12', cy: '10', r: '2.6' }),
        h('path', { d: 'M7 18c1.2-2.6 3-3.6 5-3.6s3.8 1 5 3.6' }));
    }
    if (id === 'blur') {
      return h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': '2' },
        h('circle', { cx: '8', cy: '9', r: '3', opacity: '.5' }),
        h('circle', { cx: '15', cy: '9', r: '3', opacity: '.3' }),
        h('circle', { cx: '11', cy: '16', r: '3', opacity: '.4' }),
        h('path', { d: 'M3 20h18', 'stroke-dasharray': '3 4' }));
    }
    return null;
  }

  function chip(def) {
    const on = def.id === bgMode;
    return h('button', {
      class: `bg-chip${on ? ' on' : ''}`, type: 'button', dataset: { bg: def.id },
      'aria-pressed': on ? 'true' : 'false',
      onclick: () => chooseBg(def.id),
    },
      def.src ? h('img', { class: 'bg-thumb', src: def.src, alt: '', loading: 'lazy' }) : h('span', { class: 'bg-ico' }, iconFor(def.id)),
      h('span', { class: 'bg-t', text: def.label }));
  }

  function renderBgChips() {
    const items = BACKGROUNDS.map(chip);
    if (customBg) {
      const def = { id: CUSTOM_ID, label: '내 이미지', src: customBg };
      const on = bgMode === CUSTOM_ID;
      items.push(h('span', { class: 'bg-chip-wrap' },
        h('button', {
          class: `bg-chip${on ? ' on' : ''}`, type: 'button', dataset: { bg: CUSTOM_ID },
          'aria-pressed': on ? 'true' : 'false', onclick: () => chooseBg(CUSTOM_ID),
        },
          h('img', { class: 'bg-thumb', src: customBg, alt: '', loading: 'lazy' }),
          h('span', { class: 'bg-t', text: def.label })),
        h('button', {
          class: 'bg-chip-x', type: 'button', title: '내 배경 이미지 지우기', 'aria-label': '내 배경 이미지 지우기',
          onclick: () => clearCustomBackground(),
        }, '✕')));
    }
    items.push(h('button', { class: 'bg-chip bg-upload', type: 'button', onclick: () => fileInput.click() },
      h('span', { class: 'bg-ico', 'aria-hidden': 'true', text: '＋' }),
      h('span', { class: 'bg-t', text: '내 이미지' })));
    bgChips.replaceChildren(...items);
  }

  const bgBar = h('div', { class: 'bg-bar' },
    h('div', { class: 'bg-bar-head' },
      h('span', { class: 'bg-title', text: '카메라 배경' }),
      h('label', { class: 'switch', title: '출석이 인정되는 순간 배경이 적용된 사진을 함께 저장합니다' },
        autoShotInput, h('span', { class: 'switch-ui', 'aria-hidden': 'true' }),
        h('span', { class: 'switch-t', text: '자동 사진 촬영' }))),
    bgChips,
    bgNote,
    fileInput);

  const camStopBtn = h('button', { class: 'btn btn-sm', type: 'button', disabled: true, onclick: () => stopCam() }, '정지');
  const thrLabel = h('b', { text: threshold.toFixed(2) });
  const thrInput = h('input', {
    type: 'range', min: '0.35', max: '0.65', step: '0.01', value: String(threshold), 'aria-label': '인식 민감도',
    oninput: (e) => {
      threshold = Number(e.target.value);
      local.set('threshold', threshold);
      thrLabel.textContent = threshold.toFixed(2);
    },
  });
  const modelState = h('span', { class: 'tiny muted', text: '모델 대기' });
  const camLog = h('div', { class: 'cam-log' }, h('div', { class: 'tiny muted' }, h('span', { text: '인식 기록이 여기에 쌓입니다.' })));

  const searchInput = h('input', {
    class: 'input', type: 'search', placeholder: '이름 또는 초성 (예: ㄱㅁㅅ)', 'aria-label': '학생 검색',
    oninput: (e) => { query = e.target.value; renderRows(); },
  });
  const filterChips = h('div', { class: 'chips' },
    [['all', '전체'], ['todo', '미체크'], ['done', '체크됨']].map(([k, label]) =>
      h('button', { class: `chip${k === 'all' ? ' on' : ''}`, type: 'button', dataset: { k }, onclick: (e) => {
        filter = k;
        for (const c of filterChips.children) c.classList.toggle('on', c.dataset.k === k);
        renderRows();
      } }, label)));
  const summaryEl = h('div', { class: 'summary' });
  const rowsEl = h('ul', { class: 'rows' });
  const rosterMeta = h('p', { class: 'tiny muted' });

  root.replaceChildren(
    h('div', { class: 'page-head' },
      h('div', {},
        h('span', { class: 'eyebrow', text: '출석 체크' }),
        h('h1', { text: '오늘의 출석' }),
        dateSub),
      h('div', { class: 'head-actions' }, classSelect, dateInput)),
    h('div', { class: 'check-grid' },
      h('section', { class: 'card cam-card' },
        h('div', { class: 'cam-head' },
          h('h2', { text: '얼굴 인식 출석' }),
          camState),
        camStage,
        bgBar,
        h('div', { class: 'cam-foot' },
          camStopBtn,
          h('span', { class: 'grow' }),
          h('div', { class: 'thr-wrap' }, h('span', { class: 'tiny', text: '민감도' }), thrInput, thrLabel),
          modelState),
        camLog),
      h('section', { class: 'card roster-card' },
        h('div', { class: 'roster-head' },
          h('h2', { text: '명단 · 즉시 체크' }),
          searchInput),
        filterChips,
        summaryEl,
        rowsEl,
        rosterMeta)),
  );

  renderBgChips();
  updateBgNote();

  // ---------------- 데이터 ----------------
  async function loadStudents() {
    const cls = currentClass();
    if (!cls) return;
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
    pool = buildPool(students);
    await loadRecords();
  }

  async function loadRecords() {
    const cls = currentClass();
    if (!cls) return;
    try {
      const list = await db.records({ from: date, to: date, classId: cls.id });
      recMap = new Map(list.map((r) => [r.student_id, r]));
    } catch (e) {
      recMap = new Map();
      toast(errText(e), 'err');
    }
    await loadPhotos();
    renderAll();
  }

  /** 사진이 있는 기록의 사진만 모아 온다 (목록 썸네일) */
  async function loadPhotos() {
    const ids = [];
    for (const r of recMap.values()) if (r.has_photo && !photoMap.has(r.id)) ids.push(r.id);
    if (!ids.length) return;
    try {
      const map = await db.photosFor(ids);
      for (const [id, data] of map) photoMap.set(id, data);
    } catch { /* 사진은 없어도 출석 체크에 지장 없음 */ }
  }

  function renderAll() {
    renderSummary();
    renderRows();
    renderMeta();
  }

  function renderMeta() {
    const withFace = students.filter((s) => s.face_descriptor).length;
    const done = students.filter((s) => recMap.has(s.id)).length;
    const shots = students.filter((s) => recMap.get(s.id)?.has_photo).length;
    rosterMeta.textContent = `얼굴 등록 ${withFace}명 / 전체 ${students.length}명 · 오늘 기록 ${done}건${shots ? ` · 사진 ${shots}장` : ''}`;
  }

  function renderSummary() {
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const s of students) {
      const r = recMap.get(s.id);
      if (r) counts[r.status] = (counts[r.status] || 0) + 1;
    }
    const classKey = { 출석: 'present', 지각: 'late', 결석: 'absent', 조퇴: 'early', 공결: 'excused' };
    summaryEl.replaceChildren(...STATUSES.map((s) =>
      h('div', { class: `sum-item sum-${classKey[s]}` },
        h('b', { text: String(counts[s] || 0) }),
        h('span', { text: s }))));
  }

  function renderRows() {
    const list = students.filter((s) => {
      if (!matchesName(s.name, query)) return false;
      const r = recMap.get(s.id);
      if (filter === 'todo') return !r;
      if (filter === 'done') return Boolean(r);
      return true;
    });
    if (!list.length) {
      rowsEl.replaceChildren(h('li', { class: 'empty', text: students.length ? '조건에 맞는 학생이 없습니다.' : '이 반에 학생이 없습니다. 명단 관리에서 추가해 주세요.' }));
      return;
    }
    rowsEl.replaceChildren(...list.map((s) => rowFor(s)));
  }

  function photoButton(student, rec) {
    if (!rec?.has_photo) return null;
    const photo = photoMap.get(rec.id);
    return h('button', {
      class: `row-photo${photo ? '' : ' pending'}`, type: 'button',
      title: `${student.name} 출석 사진 보기`, 'aria-label': `${student.name} 출석 사진 보기`,
      dataset: { photo: String(rec.id) },
      onclick: (e) => {
        e.stopPropagation();
        if (!photo) { toast('사진을 아직 불러오지 못했습니다. 잠시 뒤 다시 눌러 주세요.', 'warn'); return; }
        openPhotoModal({
          photo, name: student.name, status: rec.status, date: rec.attend_date,
          checkedAt: rec.checked_at, method: rec.method, confidence: rec.confidence,
          locationName: rec.location_name, distanceM: rec.distance_m,
          onDelete: () => deleteRecord(student),
        });
      },
    },
      photo
        ? h('img', { src: photo, alt: '', loading: 'lazy' })
        : h('span', { class: 'row-photo-ico', 'aria-hidden': 'true', text: '📷' }));
  }

  function rowFor(student) {
    const rec = recMap.get(student.id);
    const key = rec ? STATUS_KEY[rec.status] : 'none';
    const quick = h('div', { class: 'quick' },
      STATUSES.map((st) => h('button', {
        class: `qbtn${rec?.status === st ? ` on ${STATUS_KEY[st]}` : ''}`,
        type: 'button', title: st, 'aria-label': `${student.name} ${st}`, dataset: { st },
        onclick: (e) => { e.stopPropagation(); toggleStatus(student, st); },
      }, STATUS_SHORT[st])));
    // 체크된 행에는 눈에 띄는 '기록 지우기' 버튼을 함께 둔다 (상태 버튼을 한 번 더 누르는 방법도 그대로)
    if (rec) {
      quick.append(h('button', {
        class: 'qbtn qdel', type: 'button',
        title: `${student.name} 기록 지우기`, 'aria-label': `${student.name} 출석 기록 지우기`,
        onclick: (e) => { e.stopPropagation(); deleteRecord(student); },
      }, '✕'));
    }
    const row = h('li', { class: `row-item${rec ? ' done' : ''}`, dataset: { id: String(student.id) } },
      h('span', { class: 'row-num', text: student.student_no || '·' }),
      h('span', { class: 'row-name' },
        h('span', { class: 'row-name-t' },
          h('b', { text: student.name }),
          h('small', { text: rec ? `${rec.status} · ${methodText(rec)}${rec.confidence != null ? ` ${Math.round(rec.confidence * 100)}%` : ''}` : (student.face_descriptor ? '얼굴 등록됨' : '얼굴 미등록') })),
        photoButton(student, rec)),
      h('span', { class: `st ${key}`, text: rec ? rec.status : '미체크' }),
      quick);
    return row;
  }

  function flash(studentId) {
    const el = rowsEl.querySelector(`[data-id="${studentId}"]`);
    if (!el) return;
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
  }

  /** 기록 지우기 — 쿨다운·연속 인식 횟수도 같이 지운다. 지운 뒤 카메라 앞에서 얼굴이 한 번 벗어나면 바로 다시 인식된다. */
  async function deleteRecord(student) {
    try {
      await db.unmark(student.id, date);
      const rec = recMap.get(student.id);
      if (rec?.id) photoMap.delete(rec.id);
      recMap.delete(student.id);
      cooldown.delete(student.id);
      streak.delete(student.id);
      cleared.add(student.id);
      renderAll();
      flash(student.id);
      toast(`${student.name} · 기록을 지웠습니다.`, 'warn');
      return true;
    } catch (e) {
      toast(errText(e), 'err');
      // 지우지 못했으면 화면을 실제 DB 상태로 되돌린다
      loadRecords();
      return false;
    }
  }

  async function toggleStatus(student, status) {
    const existing = recMap.get(student.id);
    // 체크된 상태를 한 번 더 누르면 기록 지우기 (기존 방식 유지)
    if (existing && existing.status === status) {
      await deleteRecord(student);
      return;
    }
    try {
      // 손으로 바꿀 때는 photo_data 를 넘기지 않는다 → 찍혀 있던 사진은 그대로 남는다
      const rec = await db.mark({
        classId: student.class_id, studentId: student.id, date, status, method: 'manual',
      });
      recMap.set(student.id, rec);
      toast(`${student.name} · ${status}`, status === '결석' ? 'warn' : 'ok');
      renderAll();
      flash(student.id);
    } catch (e) {
      toast(errText(e), 'err');
    }
  }

  // ---------------- 카메라 & 인식 ----------------
  function setCamState(text, cls = 'pill') {
    camState.textContent = text;
    camState.className = cls;
  }

  function pushLog(text, kind = '') {
    logs.unshift({ text, kind, at: new Date() });
    if (logs.length > 8) logs.pop();
    camLog.replaceChildren(...logs.map((l) => h('div', {},
      h('span', { text: l.text }),
      h('span', { class: 'tiny muted', text: l.at.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) }))));
  }

  async function startCam() {
    if (running) return;
    camStartBtn.disabled = true;
    try {
      setCamState('카메라 여는 중', 'pill pill-yellow');
      await startCamera(video);
      camEmpty.hidden = true;
      running = true;
      camStartBtn.disabled = true;
      camStopBtn.disabled = false;
      pushLog('카메라를 켰습니다.');
      setCamState('모델 준비 중', 'pill pill-yellow');
      await ensureModels((msg) => { setCamState(msg, 'pill pill-yellow'); modelState.textContent = msg; });
      modelState.textContent = `준비 완료 · ${backendName()}`;

      // 배경 합성은 얼굴 인식이 준비된 뒤에 따로 켠다 (실패해도 출석 체크는 그대로)
      if (bgMode !== 'real') await applyBackground(true);

      setCamState('인식 중', 'pill pill-green');
      loop();
    } catch (e) {
      camStartBtn.disabled = false;
      const msg = /NotAllowed|Permission/i.test(String(e?.name || e?.message))
        ? '카메라 권한이 필요합니다. 주소창의 카메라 아이콘에서 허용해 주세요.'
        : /NotFound|Devices/i.test(String(e?.name || e?.message))
          ? '카메라를 찾지 못했습니다. 기기에 카메라가 있는지 확인해 주세요.'
          : errText(e);
      setCamState('오류', 'pill pill-red');
      camEmptyText.textContent = msg;
      camEmpty.hidden = false;
      pushLog(msg, 'err');
      toast(msg, 'err', 4200);
      console.warn(e);
    }
  }

  function stopCam() {
    running = false;
    if (timer) { clearTimeout(timer); timer = null; }
    stopPaint();
    stopCamera(video);
    camEmpty.hidden = false;
    camStartBtn.disabled = false;
    camStopBtn.disabled = true;
    setCompoVisible(false);
    setCamState('대기');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    pushLog('카메라를 껐습니다.');
  }

  // ---------------- 배경 ----------------
  function updateBgNote() {
    if (segFailed) {
      bgNote.textContent = '이 기기에서는 배경 합성을 쓸 수 없어 실제 배경으로 표시합니다.';
      bgNote.hidden = false;
      return;
    }
    if (bgMode === 'real') {
      bgNote.textContent = '배경을 바꾸면 사람만 남기고 뒤를 가립니다. 첫 준비에 몇 초 걸리고, 영상은 기기 밖으로 나가지 않습니다.';
      bgNote.hidden = false;
      return;
    }
    bgNote.textContent = segmenterState() === 'loading'
      ? '배경 분리 모델을 준비하는 중입니다…'
      : '사람 경계가 어색하면 조명을 밝게 하고 배경에서 조금 떨어져 보세요.';
    bgNote.hidden = false;
  }

  async function ensureBgReady() {
    if (segFailed) return false;
    try {
      const before = segmenterState();
      if (before !== 'ready') updateBgNote();
      await ensureSegmenter((msg) => {
        // 카메라를 켠 뒤에는 상태 표시를 '인식 중' 으로 두고, 준비 안내는 배경 안내줄에만 보여 준다
        if (!running) { setCamState(msg, 'pill pill-yellow'); modelState.textContent = msg; }
        bgNote.textContent = msg;
        bgNote.hidden = false;
      });
      if (running) setCamState('인식 중', 'pill pill-green');
      updateBgNote();
      return true;
    } catch (e) {
      segFailed = true;
      console.warn('배경 합성을 준비하지 못했습니다.', e);
      bgMode = 'real';
      local.set('bg', 'real');
      compositor.setBackground('real');
      stopPaint();
      setCompoVisible(false);
      renderBgChips();
      updateBgNote();
      toast('배경 합성을 준비하지 못해 실제 배경으로 진행합니다. 출석 체크는 그대로 쓸 수 있습니다.', 'warn', 4200);
      return false;
    }
  }

  async function applyBackground(fromStart = false) {
    const def = backgroundById(bgMode);
    if (def.kind === 'real') {
      // 실제 배경: 합성 화면을 끄고 원본 카메라 영상만 보여 준다
      compositor.setBackground('real');
      compositor.clearMask();
      stopPaint();
      compositor.clear();
      setCompoVisible(false);
      updateBgNote();
      return;
    }
    const ok = await ensureBgReady();
    if (!ok) return;
    if (def.kind === 'blur') {
      compositor.setBackground('blur');
    } else {
      const src = def.kind === 'custom' ? customBg : def.src;
      if (!src) {
        bgMode = 'real'; local.set('bg', 'real'); compositor.setBackground('real'); renderBgChips(); updateBgNote();
        return;
      }
      try {
        const img = await loadImage(src);
        compositor.setBackground('image', img);
      } catch (e) {
        toast(errText(e), 'err');
        bgMode = 'real'; local.set('bg', 'real'); compositor.setBackground('real'); renderBgChips(); updateBgNote();
        return;
      }
    }
    if (running) {
      setCompoVisible(true);
      startPaint();
      if (!fromStart) toast(`배경 · ${def.label}`, 'ok');
    }
    updateBgNote();
  }

  async function chooseBg(id) {
    bgMode = id;
    local.set('bg', id);
    renderBgChips();
    updateBgNote();
    await applyBackground();
  }

  async function setCustomBackground(file) {
    if (!file.type || !file.type.startsWith('image/')) {
      toast('이미지 파일만 올릴 수 있습니다.', 'warn');
      return;
    }
    try {
      const dataUrl = await shrinkImageFile(file);
      customBg = dataUrl;
      try { local.set('bgImage', dataUrl); } catch { toast('이미지가 너무 커서 기기에 저장하지 못했습니다. 이번에만 씁니다.', 'warn', 4200); }
      bgMode = CUSTOM_ID;
      local.set('bg', CUSTOM_ID);
      renderBgChips();
      await applyBackground();
      toast('내 배경 이미지를 등록했습니다.', 'ok');
    } catch (e) {
      toast(errText(e), 'err');
    }
  }

  function clearCustomBackground() {
    customBg = null;
    local.remove('bgImage');
    if (bgMode === CUSTOM_ID) { bgMode = 'real'; local.set('bg', 'real'); compositor.setBackground('real'); stopPaint(); compositor.clear(); setCompoVisible(false); }
    renderBgChips();
    updateBgNote();
    toast('내 배경 이미지를 지웠습니다.', 'warn');
  }

  /** 합성 화면을 매 프레임 다시 그린다 (마스크는 인식 주기마다 새로 들어온다) */
  function startPaint() {
    if (paintFrame) return;
    const step = () => {
      paintFrame = null;
      if (!running || bgMode === 'real' || destroyed) return;
      if (video.readyState >= 2) compositor.render(video);
      paintFrame = requestAnimationFrame(step);
    };
    paintFrame = requestAnimationFrame(step);
  }

  function stopPaint() {
    if (paintFrame) cancelAnimationFrame(paintFrame);
    paintFrame = null;
  }

  let nextDelay = 420;
  async function loop() {
    if (!running) return;
    if (!busy && video.readyState >= 2) {
      busy = true;
      const started = performance.now();
      try {
        const dets = await detect(video, { inputSize: 320, scoreThreshold: 0.45 });
        const found = [];
        for (const d of dets) {
          const m = match(d.descriptor, pool, threshold);
          const rec = m ? recMap.get(m.person.id) : null;
          found.push({ det: d, match: m, state: rec?.status || null });
        }
        draw(found);
        if (date === isoDate()) await handleMatches(found);
      } catch (e) {
        pushLog(`인식 오류: ${errText(e)}`, 'err');
      }
      busy = false;
      // 느린 기기(CPU 연산)에서는 간격을 늘려 화면이 버벅이지 않게
      const took = performance.now() - started;
      nextDelay = took > 900 ? 1400 : took > 500 ? 800 : 420;
      // 배경 마스크는 따로 (기다리지 않고) 갱신한다 — 인식 주기를 늦추지 않는다
      requestMask();
    }
    if (running) timer = setTimeout(loop, nextDelay);
  }

  function requestMask() {
    if (bgMode === 'real' || segBusy || segmenterState() !== 'ready') return;
    segBusy = true;
    segmentFrame(video, performance.now())
      .then((mask) => { if (mask) compositor.setMask(mask); })
      .catch(() => { /* 마스크 실패는 조용히 넘긴다 */ })
      .finally(() => { segBusy = false; });
  }

  function draw(found) {
    const rect = video.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(rect.width));
    const hgt = Math.max(1, Math.round(rect.height));
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    // 영상·화면 크기를 모를 때(0)는 그리지 않는다 — 엉뚱한 좌표로 화면 전체를 덮는 박스가 생기지 않게
    if (!vw || !vh || !rect.width || !rect.height) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(hgt * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hgt);
    const scale = Math.max(w / vw, hgt / vh); // object-fit: cover
    const offX = (w - vw * scale) / 2;
    const offY = (hgt - vh * scale) / 2;
    ctx.font = '700 12.5px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (const { det, match: m, state } of found) {
      const b = det.detection.box;
      const x = w - (offX + (b.x + b.width) * scale);
      const y = offY + b.y * scale;
      const bw = b.width * scale;
      const bh = b.height * scale;
      // 화면 밖으로 나간 부분은 잘라 그린다 (기기·브라우저마다 좌표가 달라도 화면을 덮지 않게)
      const x0 = Math.max(0, Math.min(w, x));
      const y0 = Math.max(0, Math.min(hgt, y));
      const x1 = Math.max(0, Math.min(w, x + bw));
      const y1 = Math.max(0, Math.min(hgt, y + bh));
      if (x1 - x0 < 4 || y1 - y0 < 4) continue;
      const ok = Boolean(m);
      const color = ok ? (state ? '#0ABBEE' : '#02C245') : '#FFDC1A';
      // 채우기는 거의 보이지 않게(또는 생략) — 테두리 중심으로 깔끔하게
      if (!state) {
        ctx.fillStyle = ok ? 'rgba(2,194,69,.06)' : 'rgba(255,220,26,.06)';
        ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      }
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = color;
      ctx.strokeRect(x0 + 1.25, y0 + 1.25, Math.max(1, x1 - x0 - 2.5), Math.max(1, y1 - y0 - 2.5));
      const label = ok ? `${m.person.name} ${state || ` ${Math.round(m.confidence * 100)}%`}`.replace('  ', ' ') : '미등록 얼굴';
      const tw = Math.min(w - 2, ctx.measureText(label).width + 12);
      const lx = Math.max(0, Math.min(w - tw, x0));
      const ly = y0 >= 22 ? y0 - 22 : Math.min(hgt - 20, y1 + 2);
      ctx.fillStyle = color;
      ctx.fillRect(lx, ly, tw, 20);
      ctx.fillStyle = '#111';
      ctx.fillText(label, lx + 6, ly + 10.5);
    }
  }

  /** 출석 인정 순간 사진 — 사용자가 고른 배경이 적용된 화면 그대로 */
  function capturePhoto() {
    if (!autoShot) return null;
    try {
      if (bgMode !== 'real' && !compo.hidden) {
        const shot = compositor.capture(PHOTO_WIDTH, PHOTO_QUALITY);
        if (shot) return shot;
      }
      return captureVideoFrame(video, PHOTO_WIDTH, PHOTO_QUALITY);
    } catch (e) {
      console.warn('출석 사진을 찍지 못했습니다.', e);
      return null;
    }
  }

  async function handleMatches(found) {
    const seen = new Set();
    for (const { match: m } of found) {
      if (!m) continue;
      const student = students.find((s) => s.id === m.person.id);
      if (!student) continue;
      seen.add(student.id);
      // 방금 지운 기록은 얼굴이 화면에서 한 번 벗어난 뒤에 다시 기록한다
      if (cleared.has(student.id)) continue;
      streak.set(student.id, (streak.get(student.id) || 0) + 1);
      const existing = recMap.get(student.id);
      if (existing) {
        if (existing.method === 'face') cooldown.set(student.id, Date.now());
        continue; // 손으로 바꾼 기록은 그대로 둔다
      }
      if (Date.now() - (cooldown.get(student.id) || 0) < COOLDOWN_MS) continue;
      // 한 프레임만 보고 찍지 않는다: 두 번 연속으로 같은 학생이 잡혀야 기록 (오인식 줄이기)
      if ((streak.get(student.id) || 0) < 2) continue;
      cooldown.set(student.id, Date.now());
      streak.delete(student.id);
      const shot = capturePhoto();
      try {
        const rec = await db.mark({
          classId: student.class_id, studentId: student.id, date,
          status: '출석', method: 'face', confidence: Math.round(m.confidence * 1000) / 1000,
          photoData: shot,
        });
        recMap.set(student.id, rec);
        if (shot && rec?.id) photoMap.set(rec.id, shot);
        renderAll();
        flash(student.id);
        toast(`${student.name} · 출석 (일치 ${Math.round(m.confidence * 100)}%)${shot ? ' · 사진 저장' : ''}`, 'face', 2200);
        pushLog(`${student.name} 출석 · ${Math.round(m.confidence * 100)}%${shot ? ' · 사진' : ''}`);
      } catch (e) {
        pushLog(`저장 실패: ${errText(e)}`, 'err');
      }
    }
    for (const id of Array.from(streak.keys())) if (!seen.has(id)) streak.delete(id);
    // 화면에서 벗어났으면 '지운 기록' 표시도 풀린다 → 다시 비추면 바로 인식
    for (const id of Array.from(cleared)) if (!seen.has(id)) cleared.delete(id);
  }

  // ---------------- 시작 ----------------
  await loadStudents();
  // 배경을 바꿔 두었으면 모델을 미리 준비해 둔다 (카메라를 켤 때 기다리지 않게)
  if (bgMode !== 'real' && !segFailed) ensureBgReady();

  return {
    destroy() {
      destroyed = true;
      running = false;
      if (timer) clearTimeout(timer);
      stopPaint();
      stopCamera(video);
    },
  };
}
