// 모달 하나 띄우는 도우미 — 바깥 클릭·ESC 로 닫기
import { h } from './util.js';

export function openModal({ title, body, footer, wide = false, onClose = null }) {
  const root = document.getElementById('modal-root');
  const box = h('div', { class: `modal${wide ? ' wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title || '창' });
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    back.remove();
    if (onClose) { try { onClose(); } catch { /* 무시 */ } }
  }
  function onKey(e) {
    if (e.key === 'Escape') close();
  }

  const back = h('div', { class: 'modal-back', onclick: (e) => { if (e.target === back) close(); } },
    box,
    null);
  box.append(
    h('div', { class: 'modal-head' },
      h('h2', { text: title || '' }),
      h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': '닫기', onclick: close }, '✕')),
    h('div', { class: 'modal-body' }, body),
    footer ? h('div', { class: 'modal-foot' }, footer) : null,
  );
  root.append(back);
  document.addEventListener('keydown', onKey);
  return { close, el: box };
}
