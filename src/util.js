// 작은 도우미들 — DOM 만들기, 날짜, 초성 검색, CSV, 토스트
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'value') el.value = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden' || k === 'multiple') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(4)) {
    if (kid === null || kid === undefined || kid === false || kid === '') continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const pad = (n) => String(n).padStart(2, '0');
/** 오늘(기기 시간대) 'YYYY-MM-DD' */
export function isoDate(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export function parseISO(s) {
  const [y, m, d] = String(s).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}
const WEEK = ['일', '월', '화', '수', '목', '금', '토'];
/** '2026-11-28' → '2026년 11월 28일 (금)' */
export function longDate(s) {
  const d = parseISO(s);
  return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 (${WEEK[d.getDay()]})`;
}
/** '2026-11-28' → '11.28 (금)' */
export function shortDate(s) {
  const d = parseISO(s);
  return `${d.getMonth() + 1}.${d.getDate()} (${WEEK[d.getDay()]})`;
}
export function monthStart(s = isoDate()) {
  const d = parseISO(s);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`;
}
export function addDays(s, n) {
  const d = parseISO(s);
  d.setDate(d.getDate() + n);
  return isoDate(d);
}

// ---------------- 초성 검색 ----------------
const CHO = ['ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
/** '김민수' → 'ㄱㅁㅅ' */
export function chosung(str) {
  let out = '';
  for (const ch of String(str)) {
    const code = ch.charCodeAt(0);
    if (code >= 0xac00 && code <= 0xd7a3) out += CHO[Math.floor((code - 0xac00) / 588)];
    else out += ch;
  }
  return out;
}
/** 이름 또는 초성으로 찾기 (공백 무시) */
export function matchesName(name, query) {
  const q = String(query || '').replace(/\s+/g, '').toLowerCase();
  if (!q) return true;
  const n = String(name || '').replace(/\s+/g, '').toLowerCase();
  return n.includes(q) || chosung(n).includes(q);
}

// ---------------- 상태 이름/색 ----------------
export const STATUSES = ['출석', '지각', '결석', '조퇴', '공결'];
export const STATUS_KEY = { 출석: 'present', 지각: 'late', 결석: 'absent', 조퇴: 'early', 공결: 'excused' };
export const STATUS_SHORT = { 출석: '출', 지각: '지', 결석: '결', 조퇴: '조', 공결: '공' };

/** 기록 방식을 사람이 읽는 말로 — '얼굴' / '수동' / '셀프 · 교실(35m)' */
export function methodText(rec) {
  if (!rec) return '';
  if (rec.method === 'self') {
    const place = rec.location_name || '자리';
    return `셀프 · ${place}${rec.distance_m != null ? `(${rec.distance_m}m)` : ''}`;
  }
  if (rec.method === 'face') return '얼굴';
  return '수동';
}

// ---------------- 토스트 ----------------
export function toast(message, kind = 'ok', ms = 2600) {
  let box = document.getElementById('toasts');
  if (!box) return;
  const item = h('div', { class: `toast toast-${kind}`, role: 'status' },
    h('span', { class: 'toast-dot' }),
    h('span', { text: message }));
  box.append(item);
  requestAnimationFrame(() => item.classList.add('in'));
  setTimeout(() => {
    item.classList.remove('in');
    setTimeout(() => item.remove(), 260);
  }, ms);
}

// ---------------- 파일 내려받기 ----------------
export function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/** rows: 2차원 배열. 엑셀에서 한글이 깨지지 않게 UTF-8 BOM 을 붙인다. */
export function downloadCSV(filename, rows) {
  const text = rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  downloadBlob(filename, new Blob(['\uFEFF' + text], { type: 'text/csv;charset=utf-8' }));
}

/** 오류 메시지를 사람이 읽을 수 있게 */
export function errText(e) {
  const m = String(e?.message || e || '알 수 없는 오류');
  if (/row-level security|violates row-level/i.test(m)) return '권한이 없습니다. 교사로 등록되어 있는지 확인해 주세요.';
  if (/duplicate key/i.test(m)) return '이미 있는 기록입니다.';
  if (/Failed to fetch|NetworkError|fetch failed/i.test(m)) return '연결이 끊겼습니다. 잠시 뒤 다시 시도해 주세요.';
  return m;
}
