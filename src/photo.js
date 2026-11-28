// 출석 사진 보기 — 썸네일을 누르면 큰 사진과 촬영 정보를 모달로 보여 준다
import { h, downloadBlob, longDate, methodText } from './util.js';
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

/**
 * photo: data URL, name: 학생 이름, status, date('YYYY-MM-DD'), checkedAt(ISO), method('face'|'manual'), confidence
 * onDelete: () => Promise<boolean> — 주면 [출석 기록 삭제] 버튼이 생긴다 (지우면 true 를 돌려주면 창을 닫는다)
 */
export function openPhotoModal({ photo, name = '', status = '', date = '', checkedAt = '', method = '', confidence = null, locationName = null, distanceM = null, onDelete = null }) {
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
    h('dt', { text: '기록 방식' }), h('dd', { text: `${methodText({ method, location_name: locationName, distance_m: distanceM })}${confidence != null ? ` · 일치 ${Math.round(confidence * 100)}%` : ''}` }));

  let modal = null;
  let armed = false;
  const deleteBtn = onDelete
    ? h('button', {
      class: 'btn btn-sm btn-red', type: 'button',
      onclick: async () => {
        // 한 번 더 눌러 확인 — 실수로 지우지 않게
        if (!armed) {
          armed = true;
          deleteBtn.textContent = '정말 삭제할까요?';
          deleteBtn.classList.add('armed');
          return;
        }
        deleteBtn.disabled = true;
        const ok = await onDelete();
        if (ok === false) {
          armed = false;
          deleteBtn.disabled = false;
          deleteBtn.textContent = '출석 기록 삭제';
          deleteBtn.classList.remove('armed');
          return;
        }
        modal?.close();
      },
    }, '출석 기록 삭제')
    : null;

  const notes = [h('p', { class: 'tiny muted', text: '사진은 출석 인정 순간에 찍혀 교사만 볼 수 있는 앱 DB(attendence)에 저장됩니다. 학생·학부모 안내 뒤 사용해 주세요.' })];
  if (onDelete) notes.push(h('p', { class: 'tiny muted', text: '[출석 기록 삭제]를 누르면 이 사진과 출석 기록이 함께 지워집니다. 지운 뒤에는 되돌릴 수 없습니다.' }));

  modal = openModal({
    title: '출석 사진',
    wide: true,
    body: [box, meta, ...notes],
    footer: [deleteBtn, h('button', { class: 'btn btn-sm btn-green', type: 'button', onclick: download }, '이미지 내려받기'), h('button', { class: 'btn btn-sm', type: 'button', onclick: () => modal.close() }, '닫기')].filter(Boolean),
  });
  return modal;
}
