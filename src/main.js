// 별무리 출석 관리 — 화면 흐름(로그인 → 교사 확인 → 화면 4개)
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css';
import './style.css';
import { applyAppInfo } from './app-info.js';
import { supabase } from './supabase.js';
import { loginWithGoogle, logout, onUserChange } from './auth.js';
import { db } from './db.js';
import { state, refreshClasses, restoreClass } from './state.js';
import { local } from './store.js';
import { h, $, errText, toast } from './util.js';

const VIEWS = {
  check: () => import('./views/check.js'),
  students: () => import('./views/students.js'),
  report: () => import('./views/report.js'),
  settings: () => import('./views/settings.js'),
};
const TITLES = { check: '출석 체크', students: '명단 관리', report: '출석부', settings: '설정' };
let routeSeq = 0;

const bootEl = $('#boot');
const gateEl = $('#gate');
const appEl = $('#app');
const selfEl = $('#self');
const viewEl = $('#view');

function show(el, on = true) { el.hidden = !on; }
function hideBoot() { bootEl?.remove(); }

// ---------------- 셀프 출석(#self) — 교사 로그인 화면을 거치지 않는다 ----------------
let selfOpen = false;
let selfMount = null;

function wantsSelf() {
  if (/^#self/.test(location.hash)) return true;
  try { return new URLSearchParams(location.search).get('self') === '1'; } catch { return false; }
}

async function openSelf() {
  selfOpen = true;
  show(gateEl, false);
  show(appEl, false);
  selfEl.hidden = false;
  try { selfMount?.destroy?.(); } catch { /* 화면 정리 실패는 무시 */ }
  try {
    const mod = await import('./views/self.js');
    selfMount = await mod.mount(selfEl);
    document.title = '셀프 출석 · 별무리 출석';
  } catch (e) {
    console.error(e);
    selfEl.replaceChildren(h('div', { class: 'self-page' }, h('div', { class: 'empty', text: errText(e) })));
  }
  // 구글 로그인에서 돌아온 ?code=·#access_token 은 이미 처리됐다 → 주소를 #self 로 정리
  try {
    if (location.hash !== '#self' || location.search) history.replaceState(null, '', './#self');
  } catch { /* 주소 정리는 실패해도 화면에 지장 없음 */ }
}

// ---------------- 로그인 화면 ----------------
$('#btn-google').addEventListener('click', async () => {
  const { error } = await loginWithGoogle();
  if (error) toast(errText(error), 'err');
});

function renderAccessCard() {
  const card = $('#access-card');
  const name = state.user?.user_metadata?.full_name || state.user?.user_metadata?.name || '';
  card.replaceChildren(
    h('span', { class: 'card-tab', text: '교사 확인' }),
    h('h2', { text: '아직 교사 명부에 없습니다' }),
    h('p', { class: 'muted', style: null, text: `${state.user?.email || ''} 계정으로 로그인했습니다. 명단과 출석부는 교사만 볼 수 있습니다.` }),
    h('div', { class: 'field' },
      h('label', { for: 'req-name', text: '이름' }),
      h('input', { class: 'input', id: 'req-name', value: name, placeholder: '예: 조은길' })),
    h('div', { class: 'row-inline' },
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => startAsStaff() }, '교사로 시작하기'),
      h('button', { class: 'btn', type: 'button', onclick: () => requestAccess() }, '승인 요청 보내기')),
    h('p', { class: 'tiny muted', text: '앱을 처음 여는 교사는 [교사로 시작하기]로 바로 등록됩니다. 그 뒤로는 기존 교사가 승인해야 들어올 수 있습니다.' }),
    h('div', { class: 'row-inline' },
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => signOut() }, '다른 계정으로 로그인')),
  );
  show(card, true);
  show($('#login-card'), false);
}

async function startAsStaff() {
  const el = $('#req-name');
  const name = el?.value.trim() || '';
  try {
    await db.registerSelf({ email: state.user.email, name: name || null });
    toast('교사로 등록되었습니다.', 'ok');
    await route(state.user);
  } catch (e) {
    toast('바로 등록할 수 없습니다. [승인 요청 보내기]를 눌러 주세요.', 'warn');
    console.warn(e);
  }
}

async function requestAccess() {
  const name = $('#req-name')?.value.trim() || '';
  try {
    await db.requestAccess({ email: state.user.email, name: name || null });
    toast('승인 요청을 보냈습니다. 교사가 승인하면 들어올 수 있습니다.', 'ok');
    renderPending();
  } catch (e) {
    toast(errText(e), 'err');
  }
}

async function renderPending() {
  const card = $('#access-card');
  card.replaceChildren(
    h('span', { class: 'card-tab', text: '승인 대기' }),
    h('h2', { text: '교사 승인을 기다리는 중입니다' }),
    h('p', { class: 'muted', text: '기존 교사가 설정 → 교사 명부에서 승인하면 명단과 출석부를 쓸 수 있습니다. 승인 뒤 새로고침해 주세요.' }),
    h('div', { class: 'row-inline' },
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => route(state.user) }, '다시 확인'),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => signOut() }, '로그아웃')),
  );
  show(card, true);
  show($('#login-card'), false);
}

async function signOut() {
  await logout();
}

function showGate() {
  show(gateEl, true);
  show(appEl, false);
  show($('#login-card'), true);
  show($('#access-card'), false);
}

// ---------------- 앱 ----------------
$('#btn-logout').addEventListener('click', async () => {
  await logout();
});

for (const tab of document.querySelectorAll('#tabs .tab')) {
  tab.addEventListener('click', () => {
    location.hash = `#${tab.dataset.view}`;
  });
}

window.addEventListener('hashchange', () => {
  // 셀프 출석 화면은 교사 화면과 따로 움직인다. 드나들 때는 새로 연다.
  if (wantsSelf() || selfOpen) { location.reload(); return; }
  if (!state.teacher) return;
  const next = location.hash.replace('#', '');
  if (VIEWS[next]) renderView(next);
});

function setActiveTab(view) {
  for (const tab of document.querySelectorAll('#tabs .tab')) {
    const on = tab.dataset.view === view;
    tab.classList.toggle('on', on);
    tab.setAttribute('aria-current', on ? 'page' : 'false');
  }
}

let mount = null;
let mountSeq = 0;

async function renderView(view) {
  state.view = view;
  setActiveTab(view);
  const seq = ++mountSeq;
  const root = viewEl;
  if (mount?.destroy) {
    try { mount.destroy(); } catch { /* 화면 정리 실패는 무시 */ }
  }
  mount = null;
  root.replaceChildren(h('div', { class: 'boot-card', style: null }, h('span', { class: 'spinner' }), h('p', { text: '불러오는 중…' })));
  try {
    const mod = await VIEWS[view]();
    if (seq !== mountSeq) return;
    root.replaceChildren();
    mount = await mod.mount(root);
    document.title = `${TITLES[view]} · 별무리 출석`;
  } catch (e) {
    console.error(e);
    root.replaceChildren(h('div', { class: 'empty', text: errText(e) }));
  }
}

async function route(user) {
  if (selfOpen) return; // 셀프 출석 화면이 열려 있으면 교사 화면으로 돌아가지 않는다
  const seq = ++routeSeq;
  state.user = user || null;
  if (!user) {
    state.teacher = null;
    showGate();
    return;
  }
  let teacher = null;
  try {
    teacher = await db.teacherRow(user.id);
  } catch (e) {
    console.warn('교사 확인 실패', e);
  }
  if (seq !== routeSeq) return;
  state.teacher = teacher;
  if (!teacher) {
    show(gateEl, true);
    show(appEl, false);
    const { data } = await supabase.from('teacher_requests').select('user_id').eq('user_id', user.id).limit(1);
    if (seq !== routeSeq) return;
    if (data?.length) renderPending();
    else renderAccessCard();
    return;
  }

  show(gateEl, false);
  show(appEl, true);
  $('#who-name').textContent = `${teacher.name || user.email}${teacher.role === 'admin' ? ' · 관리자' : ''}`;
  restoreClass();
  try {
    await refreshClasses();
  } catch (e) {
    toast(errText(e), 'err');
  }
  if (seq !== routeSeq) return;
  const wanted = location.hash.replace('#', '');
  await renderView(VIEWS[wanted] ? wanted : 'check');
}

async function start() {
  // 허브의 앱 이름을 문서 제목에 먼저 넣어 두고(비동기), 셀프 출석이면 그 위에 제목을 다시 정한다.
  await applyAppInfo(' · BMR APPS');
  // 세션이 아주 없을 때도 화면이 멈추지 않게 (여기서 OAuth 로 돌아온 주소의 토큰도 정리된다)
  const { data } = await supabase.auth.getSession().catch(() => ({ data: null }));

  // 셀프 출석으로 돌아왔는지: 주소의 #self 또는 구글 로그인 때 남긴 표시
  const backToSelf = local.get('selfRedirect', false) === true;
  if (backToSelf) local.remove('selfRedirect');
  if (backToSelf || wantsSelf()) {
    hideBoot();
    await openSelf();
    return;
  }

  onUserChange((user) => { route(user); });
  if (!data?.session) {
    hideBoot();
    showGate();
  }
  setTimeout(hideBoot, 4000);
}

start();
