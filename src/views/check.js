// 출석 체크 — 실시간 얼굴 인식 + 이름/초성 검색 + 원터치 상태 변경
import { db } from '../db.js';
import { state, currentClass, refreshClasses, rememberClass, go } from '../state.js';
import { local } from '../store.js';
import { h, isoDate, longDate, matchesName, STATUSES, STATUS_KEY, STATUS_SHORT, toast, errText } from '../util.js';
import { ensureModels, detect, buildPool, match, startCamera, stopCamera, backendName } from '../face.js';

const COOLDOWN_MS = 60 * 1000;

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
  let filter = 'all';
  let query = '';
  let running = false;
  let busy = false;
  let timer = null;
  let pool = [];
  let threshold = Number(local.get('threshold', 0.5));
  if (!Number.isFinite(threshold) || threshold < 0.3 || threshold > 0.65) threshold = 0.5;
  const cooldown = new Map();
  const streak = new Map();
  const logs = [];
  let destroyed = false;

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
  const canvas = h('canvas');
  const camEmptyText = h('p', { text: '카메라를 켜면 등록된 학생 얼굴을 실시간으로 찾아 자동으로 출석을 기록합니다.' });
  const camStartBtn = h('button', { class: 'btn', type: 'button', onclick: () => startCam() }, '카메라 시작');
  const camEmpty = h('div', { class: 'cam-empty' },
    h('svg', { viewBox: '0 0 48 48', fill: 'none', stroke: '#fff', 'stroke-width': '2.5', 'aria-hidden': 'true' },
      h('rect', { x: '9', y: '14', width: '30', height: '22' }),
      h('circle', { cx: '24', cy: '25', r: '6.5' }),
      h('path', { d: 'M18 14l2.5-4h7l2.5 4', stroke: '#FFDC1A' })),
    camEmptyText, camStartBtn);
  const camStage = h('div', { class: 'cam-stage' }, video, canvas, camEmpty);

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
    renderAll();
  }

  function renderAll() {
    renderSummary();
    renderRows();
    renderMeta();
  }

  function renderMeta() {
    const withFace = students.filter((s) => s.face_descriptor).length;
    const done = students.filter((s) => recMap.has(s.id)).length;
    rosterMeta.textContent = `얼굴 등록 ${withFace}명 / 전체 ${students.length}명 · 오늘 기록 ${done}건`;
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

  function rowFor(student) {
    const rec = recMap.get(student.id);
    const key = rec ? STATUS_KEY[rec.status] : 'none';
    const quick = h('div', { class: 'quick' },
      STATUSES.map((st) => h('button', {
        class: `qbtn${rec?.status === st ? ` on ${STATUS_KEY[st]}` : ''}`,
        type: 'button', title: st, 'aria-label': `${student.name} ${st}`, dataset: { st },
        onclick: (e) => { e.stopPropagation(); toggleStatus(student, st); },
      }, STATUS_SHORT[st])));
    const row = h('li', { class: `row-item${rec ? ' done' : ''}`, dataset: { id: String(student.id) } },
      h('span', { class: 'row-num', text: student.student_no || '·' }),
      h('span', { class: 'row-name' },
        h('b', { text: student.name }),
        h('small', { text: rec ? `${rec.status} · ${rec.method === 'face' ? '얼굴' : '수동'}${rec.confidence != null ? ` ${Math.round(rec.confidence * 100)}%` : ''}` : (student.face_descriptor ? '얼굴 등록됨' : '얼굴 미등록') })),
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

  async function toggleStatus(student, status) {
    const existing = recMap.get(student.id);
    try {
      if (existing && existing.status === status) {
        await db.unmark(student.id, date);
        recMap.delete(student.id);
        toast(`${student.name} · 기록을 지웠습니다.`, 'warn');
      } else {
        const rec = await db.mark({
          classId: student.class_id, studentId: student.id, date, status, method: 'manual',
        });
        recMap.set(student.id, rec);
        toast(`${student.name} · ${status}`, status === '결석' ? 'warn' : 'ok');
      }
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
    stopCamera(video);
    camEmpty.hidden = false;
    camStartBtn.disabled = false;
    camStopBtn.disabled = true;
    setCamState('대기');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    pushLog('카메라를 껐습니다.');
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
        if (date === isoDate()) handleMatches(found);
      } catch (e) {
        pushLog(`인식 오류: ${errText(e)}`, 'err');
      }
      busy = false;
      // 느린 기기(CPU 연산)에서는 간격을 늘려 화면이 버벅이지 않게
      const took = performance.now() - started;
      nextDelay = took > 900 ? 1400 : took > 500 ? 800 : 420;
    }
    if (running) timer = setTimeout(loop, nextDelay);
  }

  function draw(found) {
    const rect = video.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(rect.width));
    const hgt = Math.max(1, Math.round(rect.height));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(hgt * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hgt);
    const vw = video.videoWidth || 1;
    const vh = video.videoHeight || 1;
    const scale = Math.max(w / vw, hgt / vh); // object-fit: cover
    const offX = (w - vw * scale) / 2;
    const offY = (hgt - vh * scale) / 2;
    for (const { det, match: m, state } of found) {
      const b = det.detection.box;
      const x = w - (offX + (b.x + b.width) * scale);
      const y = offY + b.y * scale;
      const bw = b.width * scale;
      const bh = b.height * scale;
      const ok = Boolean(m);
      ctx.lineWidth = 3;
      ctx.strokeStyle = ok ? (state ? '#0ABBEE' : '#02C245') : '#FFDC1A';
      ctx.fillStyle = ok ? (state ? 'rgba(10,187,238,.14)' : 'rgba(2,194,69,.16)') : 'rgba(255,220,26,.14)';
      ctx.fillRect(x, y, bw, bh);
      ctx.strokeRect(x, y, bw, bh);
      const label = ok ? `${m.person.name} ${state || ` ${Math.round(m.confidence * 100)}%`}`.replace('  ', ' ') : '미등록 얼굴';
      ctx.font = '700 14px system-ui, sans-serif';
      const tw = ctx.measureText(label).width + 14;
      const ly = Math.max(0, y - 24);
      ctx.fillStyle = ok ? (state ? '#0ABBEE' : '#02C245') : '#FFDC1A';
      ctx.fillRect(x, ly, tw, 22);
      ctx.fillStyle = '#111';
      ctx.fillText(label, x + 7, ly + 16);
    }
  }

  async function handleMatches(found) {
    const seen = new Set();
    for (const { match: m } of found) {
      if (!m) continue;
      const student = students.find((s) => s.id === m.person.id);
      if (!student) continue;
      seen.add(student.id);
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
      try {
        const rec = await db.mark({
          classId: student.class_id, studentId: student.id, date,
          status: '출석', method: 'face', confidence: Math.round(m.confidence * 1000) / 1000,
        });
        recMap.set(student.id, rec);
        renderAll();
        flash(student.id);
        toast(`${student.name} · 출석 (일치 ${Math.round(m.confidence * 100)}%)`, 'face', 2200);
        pushLog(`${student.name} 출석 · ${Math.round(m.confidence * 100)}%`);
      } catch (e) {
        pushLog(`저장 실패: ${errText(e)}`, 'err');
      }
    }
    for (const id of Array.from(streak.keys())) if (!seen.has(id)) streak.delete(id);
  }

  // ---------------- 시작 ----------------
  await loadStudents();

  return {
    destroy() {
      destroyed = true;
      running = false;
      if (timer) clearTimeout(timer);
      stopCamera(video);
    },
  };
}
