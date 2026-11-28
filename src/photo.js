// 출석 사진 보기 — 썸네일을 누르면 큰 사진과 촬영 정보를 모달로 보여 준다
import { h, downloadBlob, longDate } from './util.js';
import { openModal } from './modal.js';

function dataUrlToBlob(dataUrl) {
  const [head, body] = String(dataUrl).split(',');
  const mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
  if (!body) return null;
  const isBase64 = /;base64/i.test(head);
  const bytes = isBase64
    ? Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(body));
  return new Blob([bytes], { type: mime });
}

function timeText(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** photo: data URL, name: 학생 이름, status, date('YYYY-MM-DD'), checkedAt(ISO), method('face'|'manual'), confidence */
export function openPhotoModal({ photo, name = '', status = '', date = '', checkedAt = '', method = '', confidence = null }) {
  if (!photo) return null;
  const file = `출석사진_${name || '학생'}_${date || ''}.jpg`;
  const download = () => {
    const blob = dataUrlToBlob(photo);
    if (!blob) return;
    downloadBlob(file, blob);
  };
  const box = h('div', { class: 'photo-view' },
    h('img', { src: photo, alt: `${name || '학생'} 출석 사진`, class: 'photo-full' }));
  const meta = h('dl', { class: 'kv' },
    h('dt', { text: '학생' }), h('dd', { text: name || '-' }),
    h('dt', { text: '상태' }), h('dd', { text: status || '-' }),
    h('dt', { text: '날짜' }), h('dd', { text: date ? longDate(date) : '-' }),
    h('dt', { text: '촬영 시각' }), h('dd', { text: timeText(checkedAt) }),
    h('dt', { text: '기록 방식' }), h('dd', { text: `${method === 'face' ? '얼굴 인식' : '수동'}${confidence != null ? ` · 일치 ${Math.round(confidence * 100)}%` : ''}` }));
  const modal = openModal({
    title: '출석 사진',
    wide: true,
    body: [box, meta, h('p', { class: 'tiny muted', text: '사진은 출석 인정 순간에 찍혀 교사만 볼 수 있는 앱 DB(attendence)에 저장됩니다. 학생·학부모 안내 뒤 사용해 주세요.' })],
    footer: [h('button', { class: 'btn btn-sm btn-green', type: 'button', onclick: download }, '이미지 내려받기'), h('button', { class: 'btn btn-sm', type: 'button', onclick: () => modal.close() }, '닫기')].filter(Boolean),
  });
  return modal;
}
