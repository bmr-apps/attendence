// 화면들이 함께 쓰는 상태 — 지금 로그인한 사람, 교사 여부, 반 목록, 고른 반
import { db } from './db.js';
import { local } from './store.js';

export const state = {
  user: null,
  teacher: null,   // { user_id, email, name, role } 또는 null
  classes: [],
  classId: null,
  view: 'check',
};

export function currentClass() {
  return state.classes.find((c) => c.id === state.classId) || null;
}

export function rememberClass(id) {
  state.classId = id;
  local.set('class', id);
}

export async function refreshClasses() {
  state.classes = await db.classes();
  if (!state.classes.some((c) => c.id === state.classId)) {
    state.classId = state.classes[0]?.id ?? null;
  }
  if (state.classId !== null) local.set('class', state.classId);
  return state.classes;
}

export function restoreClass() {
  const saved = Number(local.get('class', 0));
  if (Number.isFinite(saved) && saved > 0) state.classId = saved;
}

export function go(view) {
  state.view = view;
  if (location.hash !== `#${view}`) location.hash = `#${view}`;
}
