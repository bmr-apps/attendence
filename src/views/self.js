// 셀프 출석 — 학생이 링크(#self)·QR 코드로 들어와 자기 자리에서 출석을 남긴다.
// · 교사 로그인(#gate) 없이 열린다. 방식은 두 가지: ① 링크/QR + GPS + 얼굴 인식 ② 구글 로그인 + GPS
// · 화면은 위치·얼굴을 '확인'만 하고, 인정 여부(반경·얼굴 일치·계정 일치)는 서버 함수 self_check_in 이 정한다.
// · 영상·얼굴 계산은 기기 안에서만. 서버로 가는 것은 숫자 128개 특징과(켠 경우) 출석 사진 한 장뿐이다.
import { supabase } from '../supabase.js';
import { db } from '../db.js';
import { loginWithGoogle, logout } from '../auth.js';
import { local } from '../store.js';
import { h, toast, errText, longDate } from '../util.js';
import { startCamera, stopCamera, detectOne, ensureModels, frameCanvas } from '../face.js';
import { captureVideoFrame } from '../bg.js';

const FACE = 'face';
const GOOGLE = 'google';
const PHOTO_WIDTH = 480;
const PHOTO_QUALITY = 0.75;

/** 두 좌표 사이 거리(m) — 서버(Haversine)와 같은 식. 화면 안내용으로만 쓴다. */
function distanceM(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function geoErrorText(e) {
  const code = e?.code;
  if (code === 1) return '위치 권한이 꺼져 있습니다. 브라우저 주소창의 위치 아이콘에서 허용해 주세요.';
  if (code === 2) return '기기에서 위치를 확인하지 못했습니다. GPS를 켠 뒤 다시 시도해 주세요.';
  if (code === 3) return '위치 확인이 오래 걸립니다. 하늘이 보이는 곳에서 다시 시도해 주세요.';
  return '위치를 확인하지 못했습니다. 다시 시도해 주세요.';
}

const metersText = (m) => `${Math.round(m)}m`;
const coordText = (n) => Number(n).toFixed(6);

export async function mount(root) {
  const video = h('video', { playsinline: true, muted: true, autoplay: true });
  const stage = h('div', { class: 'face-stage' });

  const state = {
    ctx: null,
    user: null,
    mode: FACE,
    classes: [],
    classId: null,
    students: [],
    studentId: null,
    loadingStudents: false,
    pos: null,          // { lat, lng, acc }
    geo: 'idle',        // idle | loading | ok | err
    geoMsg: '',
    cam: 'idle',        // idle | loading | on | err
    camMsg: '',
    busy: false,
    status: '',
    statusKind: '',
    done: null,
    dead: false,
  };

  // ---------------- 뼈대 ----------------
  const brand = h('a', { class: 'brand', href: './', 'aria-label': '별무리 출석 첫 화면' },
    h('span', { class: 'brand-mark brand-mark-doc', 'aria-hidden': 'true' },
      h('i', { class: 'bm-sheet' }), h('i', { class: 'bm-tick' })),
    h('span', { class: 'brand-text' }, h('b', { text: '별무리 출석' }), h('small', { text: 'SELF CHECK-IN' })));

  const locBox = h('div', {});
  const modeBox = h('div', {});
  const panelBox = h('div', {});
  const doneBox = h('div', { hidden: true });

  const page = h('div', { class: 'self-page' },
    h('header', { class: 'self-top' },
      brand,
      h('span', { class: 'tag-neo', text: '셀프 출석' })),
    h('div', { class: 'self-body' },
      h('div', { class: 'self-intro' },
        h('span', { class: 'eyebrow', text: 'BMR APPS · 별무리학교' }),
        h('h1', { text: '도착했으면 여기서 출석' }),
        h('p', { class: 'sub', text: '위치를 확인하고 자기 이름을 고른 뒤, 얼굴을 보여 주거나 구글 계정으로 출석합니다. 반경 안에 있을 때만 기록됩니다.' })),
      doneBox,
      h('div', { class: 'self-step' }, locBox),
      h('div', { class: 'self-step' }, modeBox),
      h('div', { class: 'self-step' }, panelBox),
      h('p', { class: 'tiny muted self-foot', text: '위치와 얼굴은 출석 확인에만 씁니다. 영상은 기기 안에서 처리되고, 서버에는 얼굴 특징 숫자와(교사가 켠 경우) 출석 사진 한 장만 남습니다.' })));

  root.replaceChildren(page);

  // ---------------- 위치 ----------------
  function nearest() {
    const locs = state.ctx?.locations || [];
    if (!state.pos || !locs.length) return null;
    let best = null;
    for (const l of locs) {
      const d = distanceM(state.pos.lat, state.pos.lng, l.lat, l.lng);
      if (!best || d < best.dist) best = { ...l, dist: d, inRadius: d <= l.radius_m };
    }
    return best;
  }

  function locate() {
    if (!navigator.geolocation) {
      state.geo = 'err';
      state.geoMsg = '이 브라우저에서는 위치를 쓸 수 없습니다. 선생님께 알려 주세요.';
      render();
      return;
    }
    state.geo = 'loading';
    state.geoMsg = '';
    render();
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (state.dead) return;
        state.pos = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy };
        state.geo = 'ok';
        state.geoMsg = '';
        render();
      },
      (err) => {
        if (state.dead) return;
        state.geo = 'err';
        state.geoMsg = geoErrorText(err);
        render();
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 20000 },
    );
  }

  function renderLoc() {
    if (state.done) { locBox.replaceChildren(); return; }
    const near = nearest();
    const badge = () => {
      if (state.geo === 'ok' && near) {
        return h('span', { class: `geo-badge ${near.inRadius ? 'geo-in' : 'geo-out'}` },
          near.inRadius ? '반경 안' : '반경 밖');
      }
      if (state.geo === 'ok' && !near) return h('span', { class: 'geo-badge geo-wait', text: '장소 미등록' });
      return h('span', { class: 'geo-badge geo-wait', text: '위치 확인 전' });
    };
    const line = () => {
      if (state.geo === 'loading') return h('p', { class: 'self-line' }, h('span', { class: 'spinner spinner-sm', 'aria-hidden': 'true' }), '위치 확인 중…');
      if (state.geo === 'err') return h('p', { class: 'self-line self-err', text: state.geoMsg });
      if (state.geo !== 'ok' || !state.pos) return h('p', { class: 'self-line muted', text: '아래 버튼을 눌러 지금 위치를 확인해 주세요.' });
      return h('div', {},
        h('p', { class: 'self-line loc-coords', text: `${coordText(state.pos.lat)}, ${coordText(state.pos.lng)}${state.pos.acc ? ` · ±${Math.round(state.pos.acc)}m` : ''}` }),
        near
          ? h('p', { class: 'self-line' },
            h('b', { text: near.name }),
            h('span', { class: 'muted', text: ` · ${metersText(near.dist)} (허용 ${near.radius_m}m)` }))
          : h('p', { class: 'self-line muted', text: '아직 등록된 출석 장소가 없습니다. 선생님께 알려 주세요.' }));
    };

    locBox.replaceChildren(
      h('section', { class: 'self-card' },
        h('div', { class: 'self-card-head' },
          h('h2', { text: '① 내 위치' }),
          badge()),
        line(),
        h('div', { class: 'row-inline' },
          h('button', {
            class: 'btn btn-sm btn-primary', type: 'button', disabled: state.geo === 'loading',
            onclick: locate,
          }, state.geo === 'ok' ? '위치 다시 확인' : '위치 확인'))));
  }

  // ---------------- 반·이름 ----------------
  function pickers() {
    const selClass = h('select', {
      class: 'select', 'aria-label': '반 선택', disabled: !state.classes.length,
      onchange: (e) => {
        state.classId = Number(e.target.value);
        state.studentId = null;
        loadStudents();
      },
    }, state.classes.map((c) => h('option', { value: String(c.id), selected: c.id === state.classId }, c.name)));

    const selStudent = h('select', {
      class: 'select', 'aria-label': '이름 선택', disabled: !state.students.length,
      onchange: (e) => {
        state.studentId = e.target.value ? Number(e.target.value) : null;
        state.status = '';
        render();
      },
    }, [
      h('option', { value: '' }, state.loadingStudents ? '학생을 불러오는 중…' : (state.students.length ? '이름을 고르세요' : '학생이 없습니다')),
      ...state.students.map((s) => h('option', { value: String(s.id), selected: s.id === state.studentId },
        `${s.student_no ? `${s.student_no}. ` : ''}${s.name}${s.has_face ? '' : ' (얼굴 미등록)'}`)),
    ]);

    const picked = state.students.find((s) => s.id === state.studentId) || null;
    return h('div', { class: 'self-pick' },
      h('div', { class: 'field' }, h('label', { text: '반' }), selClass),
      h('div', { class: 'field' }, h('label', { text: '내 이름' }), selStudent),
      picked && !picked.has_face && state.mode === FACE
        ? h('p', { class: 'tiny muted', text: `${picked.name} 학생은 얼굴이 등록되어 있지 않습니다. 선생님께 등록을 부탁하거나 구글 로그인 방식으로 출석해 주세요.` })
        : null);
  }

  async function loadStudents() {
    if (state.classId == null) { state.students = []; render(); return; }
    state.loadingStudents = true;
    render();
    try {
      const list = await db.selfStudents(state.classId);
      if (state.dead) return;
      state.students = Array.isArray(list) ? list : [];
      if (!state.studentId) {
        const me = state.students.find((s) => s.is_me);
        if (me) state.studentId = me.id;
      }
      if (state.studentId && !state.students.some((s) => s.id === state.studentId)) state.studentId = null;
    } catch (e) {
      state.students = [];
      toast(errText(e), 'err');
    } finally {
      state.loadingStudents = false;
    }
    render();
  }

  // ---------------- 얼굴 인식 카메라 ----------------
  async function camStart() {
    if (state.cam === 'loading' || state.cam === 'on') return;
    state.cam = 'loading';
    state.camMsg = '카메라를 여는 중…';
    render();
    try {
      const stream = await startCamera(video);
      if (state.dead) { stopCamera(video); stream?.getTracks?.().forEach((t) => t.stop()); return; }
      state.cam = 'on';
      state.camMsg = '';
      render();
      await ensureModels((msg) => {
        if (state.dead || state.cam !== 'on') return;
        state.camMsg = msg;
        renderCamOnly();
      });
      state.camMsg = '';
      render();
    } catch (e) {
      state.cam = 'err';
      state.camMsg = /NotAllowed|Permission/i.test(String(e?.name || e?.message))
        ? '카메라 권한이 필요합니다. 주소창의 카메라 아이콘에서 허용해 주세요.'
        : /NotFound|Devices/i.test(String(e?.name || e?.message))
          ? '카메라를 찾지 못했습니다. 기기에 카메라가 있는지 확인해 주세요.'
          : errText(e);
      render();
    }
  }

  function stopCam() {
    stopCamera(video);
    state.cam = 'idle';
    state.camMsg = '';
  }

  // ---------------- 방식별 패널 ----------------
  function facePanel() {
    const picked = state.students.find((s) => s.id === state.studentId) || null;
    const ready = Boolean(state.studentId && state.pos && state.cam === 'on' && !state.busy && (!picked || picked.has_face));
    const emptyNote = state.cam === 'on' ? null
      : h('div', { class: 'cam-empty' },
        h('span', { class: 'cam-empty-ico', 'aria-hidden': 'true', text: '📷' }),
        h('p', { text: state.camMsg || '카메라를 켜면 이 기기 안에서만 얼굴을 확인합니다.' }),
        state.cam === 'loading'
          ? h('span', { class: 'spinner', 'aria-hidden': 'true' })
          : h('button', { class: 'btn', type: 'button', onclick: camStart }, '카메라 켜기'));

    stage.replaceChildren(video, ...[emptyNote].filter(Boolean));

    return h('section', { class: 'self-card' },
      h('div', { class: 'self-card-head' }, h('h2', { text: '② 이름과 얼굴' })),
      pickers(),
      stage,
      h('div', { class: 'row-inline self-actions' },
        h('button', { class: 'btn btn-green btn-block', type: 'button', disabled: !ready, onclick: faceSubmit },
          state.busy ? '얼굴 확인 중…' : '얼굴로 출석하기')),
      statusLine(),
      h('p', { class: 'tiny muted', text: picked && !picked.has_face
        ? '이 학생은 얼굴이 등록되어 있지 않아 얼굴 방식으로는 출석할 수 없습니다.'
        : '얼굴이 등록된 본인일 때만 인정됩니다. 반경 밖이거나 다른 사람 얼굴이면 기록되지 않습니다.' }));
  }

  function googlePanel() {
    const ready = Boolean(state.studentId && state.pos && !state.busy);
    const account = state.user
      ? h('div', { class: 'self-account' },
        h('span', { class: 'tiny muted', text: '로그인' }),
        h('b', { text: state.user.email || '' }),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: googleLogout }, '다른 계정'))
      : h('button', { class: 'btn btn-primary btn-block', type: 'button', onclick: googleLogin }, '구글로 로그인');

    return h('section', { class: 'self-card' },
      h('div', { class: 'self-card-head' }, h('h2', { text: '② 구글 계정으로 출석' })),
      account,
      pickers(),
      h('div', { class: 'row-inline self-actions' },
        h('button', { class: 'btn btn-green btn-block', type: 'button', disabled: !ready, onclick: googleSubmit },
          state.busy ? '출석 처리 중…' : '출석하기')),
      statusLine(),
      h('p', { class: 'tiny muted', text: state.user
        ? '로그인한 구글 계정의 이메일이 학생 정보와 같으면 이름이 자동으로 선택됩니다. 계정이 다르면 출석되지 않습니다.'
        : '구글 로그인 후 위치 반경 안에서 [출석하기]를 누르면 기록됩니다.' }));
  }

  function statusLine() {
    if (!state.status) return h('p', { class: 'self-line muted', text: state.pos ? '' : '위치를 먼저 확인해 주세요.' });
    return h('p', { class: `self-line ${state.statusKind === 'err' ? 'self-err' : 'self-ok'}`, text: state.status });
  }

  function renderCamOnly() {
    // 모델을 받는 동안에는 빈 화면 문구만 갱신한다 (카메라 화면은 그대로)
    const note = stage.querySelector('.cam-empty p');
    if (note) note.textContent = state.camMsg || '';
  }

  function renderMode() {
    if (state.done) { modeBox.replaceChildren(); return; }
    const c = state.ctx;
    if (!c?.enabled) { modeBox.replaceChildren(); return; }
    const both = c.allow_link_face && c.allow_google_gps;
    if (!both) { modeBox.replaceChildren(); return; }
    modeBox.replaceChildren(h('div', { class: 'seg self-seg', role: 'tablist', 'aria-label': '출석 방식' },
      h('button', { class: state.mode === FACE ? 'on' : '', type: 'button', role: 'tab', 'aria-selected': String(state.mode === FACE), onclick: () => setMode(FACE) }, '얼굴 인식'),
      h('button', { class: state.mode === GOOGLE ? 'on' : '', type: 'button', role: 'tab', 'aria-selected': String(state.mode === GOOGLE), onclick: () => setMode(GOOGLE) }, '구글 로그인')));
  }

  function setMode(mode) {
    if (state.mode === mode) return;
    state.mode = mode;
    state.status = '';
    state.statusKind = '';
    if (mode === GOOGLE && state.cam === 'on') stopCam();
    render();
  }

  function renderPanel() {
    if (state.done) { panelBox.replaceChildren(); return; }
    const c = state.ctx;
    if (!c || c.enabled === false) { panelBox.replaceChildren(); return; }
    if (!state.classes.length) {
      panelBox.replaceChildren(h('section', { class: 'self-card' },
        h('div', { class: 'empty', text: '아직 등록된 반이 없습니다. 선생님께 알려 주세요.' })));
      return;
    }
    if (state.mode === FACE && !c.allow_link_face) { panelBox.replaceChildren(); return; }
    if (state.mode === GOOGLE && !c.allow_google_gps) { panelBox.replaceChildren(); return; }
    panelBox.replaceChildren(state.mode === FACE ? facePanel() : googlePanel());
  }

  function renderDone() {
    const d = state.done;
    doneBox.hidden = !d;
    page.classList.toggle('is-done', Boolean(d));
    if (!d) { doneBox.replaceChildren(); return; }
    doneBox.replaceChildren(
      h('section', { class: 'self-done', role: 'status' },
        h('span', { class: 'self-done-mark', 'aria-hidden': 'true' }, h('i', { class: 'tick' })),
        h('span', { class: 'self-done-tab', text: '출석 완료' }),
        h('h2', { text: d.student_name || '' }),
        h('p', { class: 'self-done-loc', text: `${d.location_name || ''} · ${metersText(d.distance_m ?? 0)}` }),
        h('p', { class: 'tiny muted', text: [
          d.attend_date ? longDate(d.attend_date) : '',
          state.mode === GOOGLE ? '구글 로그인' : '얼굴 인식',
          new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }),
        ].filter(Boolean).join(' · ') })),
      h('p', { class: 'tiny muted self-foot', text: '선생님 출석부에 바로 반영되었습니다. 화면을 닫아도 됩니다.' }));
  }

  function render() {
    renderDone();
    renderLoc();
    renderMode();
    renderPanel();
  }

  // ---------------- 제출 ----------------
  async function faceSubmit() {
    if (state.busy || state.done) return;
    if (!state.pos) { state.status = '위치를 먼저 확인해 주세요.'; state.statusKind = 'err'; locate(); return; }
    const picked = state.students.find((s) => s.id === state.studentId);
    if (!picked) { state.status = '이름을 먼저 골라 주세요.'; state.statusKind = 'err'; render(); return; }
    if (state.cam !== 'on') { state.status = '카메라를 먼저 켜 주세요.'; state.statusKind = 'err'; render(); return; }
    state.busy = true;
    state.status = '얼굴을 확인하는 중…';
    state.statusKind = '';
    render();
    try {
      const shot = (() => {
        try { return captureVideoFrame(video, PHOTO_WIDTH, PHOTO_QUALITY); } catch { return null; }
      })();
      const found = await detectOne(frameCanvas(video));
      if (!found) throw new Error('얼굴을 찾지 못했습니다. 정면을 보고 밝은 곳에서 다시 시도해 주세요.');
      const res = await db.selfCheckIn({
        classId: state.classId,
        studentId: picked.id,
        lat: state.pos.lat,
        lng: state.pos.lng,
        descriptor: Array.from(found.descriptor),
        photoData: shot,
        mode: FACE,
      });
      finish(res);
    } catch (e) {
      state.busy = false;
      state.status = errText(e);
      state.statusKind = 'err';
      render();
      toast(state.status, 'err', 4200);
    }
  }

  async function googleSubmit() {
    if (state.busy || state.done) return;
    if (!state.user) { state.status = '구글 로그인을 먼저 해 주세요.'; state.statusKind = 'err'; render(); return; }
    if (!state.pos) { state.status = '위치를 먼저 확인해 주세요.'; state.statusKind = 'err'; locate(); return; }
    const picked = state.students.find((s) => s.id === state.studentId);
    if (!picked) { state.status = '이름을 먼저 골라 주세요.'; state.statusKind = 'err'; render(); return; }
    state.busy = true;
    state.status = '출석을 기록하는 중…';
    state.statusKind = '';
    render();
    try {
      const res = await db.selfCheckIn({
        classId: state.classId,
        studentId: picked.id,
        lat: state.pos.lat,
        lng: state.pos.lng,
        descriptor: null,
        photoData: null,
        mode: GOOGLE,
      });
      finish(res);
    } catch (e) {
      state.busy = false;
      state.status = errText(e);
      state.statusKind = 'err';
      render();
      toast(state.status, 'err', 4200);
    }
  }

  function finish(res) {
    state.busy = false;
    state.status = '';
    state.statusKind = '';
    state.done = res || { student_name: '', location_name: '', distance_m: 0 };
    if (state.cam === 'on') stopCam();
    render();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ---------------- 구글 로그인 ----------------
  async function googleLogin() {
    // 돌아왔을 때 #self 로 다시 오도록 표시 (OAuth 리다이렉트는 주소의 # 를 보존하지 않는다)
    local.set('selfRedirect', true);
    const { error } = await loginWithGoogle();
    if (error) {
      local.remove('selfRedirect');
      toast(errText(error), 'err');
    }
  }
  async function googleLogout() {
    try { await logout(); } catch { /* 무시 */ }
    state.user = null;
    state.status = '로그아웃했습니다.';
    state.statusKind = '';
    render();
  }

  // ---------------- 시작 ----------------
  async function boot() {
    try {
      const { data } = await supabase.auth.getUser();
      state.user = data?.user || null;
    } catch { state.user = null; }

    try {
      state.ctx = await db.selfContext();
    } catch (e) {
      state.ctx = { enabled: false, error: errText(e) };
    }
    if (state.dead) return;

    if (!state.ctx || state.ctx.enabled === false) {
      locBox.replaceChildren();
      panelBox.replaceChildren(h('section', { class: 'self-card' },
        h('div', { class: 'empty' },
          h('p', { text: '셀프 출석이 지금은 꺼져 있습니다.' }),
          h('p', { class: 'tiny muted', text: '선생님이 출석 체크 화면에서 출석을 남겨 주실 때까지 기다려 주세요.' }))));
      modeBox.replaceChildren();
      return;
    }

    state.classes = Array.isArray(state.ctx.classes) ? state.ctx.classes : [];
    state.classId = state.classes[0]?.id ?? null;

    // 아직 허용 장소가 없으면 아무도 출석할 수 없다 → 학생에게 이유를 먼저 알려 준다
    if (!Array.isArray(state.ctx.locations) || !state.ctx.locations.length) {
      locBox.replaceChildren();
      modeBox.replaceChildren();
      panelBox.replaceChildren(h('section', { class: 'self-card' },
        h('div', { class: 'empty' },
          h('p', { text: '선생님이 아직 출석 위치를 등록하지 않았습니다.' }),
          h('p', { class: 'tiny muted', text: '출석 위치가 등록되면 같은 링크에서 바로 출석할 수 있습니다. 선생님께 알려 주세요.' }))));
      return;
    }

    const face = state.ctx.allow_link_face !== false;
    const google = state.ctx.allow_google_gps !== false;
    if (!face && google) state.mode = GOOGLE;
    if (!face && !google) {
      panelBox.replaceChildren(h('section', { class: 'self-card' },
        h('div', { class: 'empty', text: '출석 방식이 모두 꺼져 있습니다. 선생님께 문의해 주세요.' })));
      modeBox.replaceChildren();
      locBox.replaceChildren();
      return;
    }

    render();
    locate();
    await loadStudents();
  }

  await boot();

  return {
    destroy() {
      state.dead = true;
      stopCamera(video);
      video.srcObject = null;
    },
  };
}
