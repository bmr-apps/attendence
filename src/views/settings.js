// 설정 — 내 계정, 교사 명부·승인, 데이터 현황, 개인정보 안내
import { supabase } from '../supabase.js';
import { db } from '../db.js';
import { state, refreshClasses } from '../state.js';
import { h, toast, errText } from '../util.js';
import { modelsUrl, backendName } from '../face.js';

export async function mount(root) {
  const teacher = state.teacher;
  const isAdmin = teacher?.role === 'admin';
  const counts = { classes: 0, students: 0, faces: 0, records: 0 };

  const teachersBox = h('div', {});
  const requestsBox = h('div', {});

  async function load() {
    try {
      await refreshClasses();
      const [students, records, teachers, requests] = await Promise.all([
        db.students(), db.records({ from: '2000-01-01', to: '2099-12-31' }), db.teachers(), db.requests(),
      ]);
      counts.classes = state.classes.length;
      counts.students = students.length;
      counts.faces = students.filter((s) => s.face_descriptor).length;
      counts.records = records.length;
      drawCounts();
      renderTeachers(teachers);
      renderRequests(requests);
    } catch (e) {
      toast(errText(e), 'err');
    }
  }

  const countBox = h('div', { class: 'stat-grid' });
  function drawCounts() {
    countBox.replaceChildren(
      h('div', { class: 'stat stat-blue' }, h('b', { text: `${counts.classes}` }), h('span', { text: '반' })),
      h('div', { class: 'stat stat-yellow' }, h('b', { text: `${counts.students}` }), h('span', { text: '학생' })),
      h('div', { class: 'stat stat-green' }, h('b', { text: `${counts.faces}` }), h('span', { text: '얼굴 등록' })),
      h('div', { class: 'stat stat-purple' }, h('b', { text: `${counts.records}` }), h('span', { text: '출석 기록' })));
  }

  function renderTeachers(list) {
    teachersBox.replaceChildren(
      h('div', { class: 'table-wrap' },
        h('table', {},
          h('thead', {}, h('tr', {}, h('th', { text: '이름' }), h('th', { text: '메일' }), h('th', { text: '역할' }), h('th', { text: '' }))),
          h('tbody', {}, list.map((t) => h('tr', {},
            h('td', {}, h('b', { text: t.name || '이름 없음' })),
            h('td', { class: 'tiny', text: t.email || '-' }),
            h('td', {}, h('span', { class: `pill ${t.role === 'admin' ? 'pill-purple' : 'pill-blue'}`, text: t.role === 'admin' ? '관리자' : '교사' })),
            h('td', { class: 'actions' },
              t.user_id === state.user.id
                ? h('span', { class: 'tiny muted', text: '나' })
                : h('button', { class: 'btn btn-sm', type: 'button', onclick: () => removeTeacher(t) }, '내보내기'))))))),
      h('p', { class: 'tiny muted', text: '교사는 이 앱의 명단·출석을 모두 보고 고칠 수 있습니다. 명단 관리와 출석 체크는 교사만 쓸 수 있습니다.' }));
  }

  function renderRequests(list) {
    if (!list.length) {
      requestsBox.replaceChildren(h('p', { class: 'tiny muted', text: '대기 중인 권한 요청이 없습니다.' }));
      return;
    }
    requestsBox.replaceChildren(...list.map((r) => h('div', { class: 'req-item' },
      h('span', {}, h('b', { text: r.name || '(이름 없음)' }), h('span', { class: 'tiny muted', text: ` ${r.email || ''}` })),
      h('span', { class: 'row-inline' },
        h('button', { class: 'btn btn-sm btn-green', type: 'button', onclick: () => approve(r) }, '승인'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => reject(r) }, '거절')))));
  }

  async function approve(r) {
    try {
      await db.approveRequest(r);
      toast(`${r.name || r.email} 님을 교사로 추가했습니다.`, 'ok');
      await load();
    } catch (e) { toast(errText(e), 'err'); }
  }
  async function reject(r) {
    try {
      await db.rejectRequest(r.user_id);
      toast('요청을 거절했습니다.', 'warn');
      await load();
    } catch (e) { toast(errText(e), 'err'); }
  }
  async function removeTeacher(t) {
    if (!window.confirm(`${t.name || t.email} 님을 교사 명부에서 뺄까요?`)) return;
    try {
      await db.removeTeacher(t.user_id);
      toast('내보냈습니다.', 'warn');
      await load();
    } catch (e) { toast(errText(e), 'err'); }
  }

  const myRequest = h('div', { class: 'tiny muted', text: '' });

  // ---------------- GPS 출석 위치 & 셀프 출석 ----------------
  const SELF_URL = `${new URL(import.meta.env.BASE_URL, location.origin).href}#self`;
  const selfEnabled = h('input', { type: 'checkbox' });
  const allowFace = h('input', { type: 'checkbox' });
  const allowGoogle = h('input', { type: 'checkbox' });
  const selfStatePill = h('span', { class: 'pill', text: '확인 중' });
  const locList = h('div', {});
  const qrBox = h('div', { class: 'qr-box', hidden: true });
  const linkInput = h('input', { class: 'input mono-input', readonly: true, value: SELF_URL, 'aria-label': '셀프 출석 링크' });
  const latIn = h('input', { class: 'input', inputmode: 'decimal', placeholder: '예: 36.123456', 'aria-label': '위도' });
  const lngIn = h('input', { class: 'input', inputmode: 'decimal', placeholder: '예: 127.123456', 'aria-label': '경도' });
  const radiusIn = h('input', { class: 'input', type: 'number', min: '10', max: '5000', step: '10', value: '100', 'aria-label': '반경(m)' });
  const nameIn = h('input', { class: 'input', placeholder: '예: 10학년 교실, 별드림관 현관', maxlength: '60' });
  const gpsBtn = h('button', { class: 'btn btn-yellow', type: 'button', onclick: () => fillFromGps() }, '현재 GPS 위치 가져오기');
  const gpsNote = h('span', { class: 'tiny muted', text: '' });
  let locs = [];
  let qrReady = false;
  let addingLoc = false;

  function drawSelfState() {
    const on = selfEnabled.checked;
    selfStatePill.textContent = on ? '켜짐' : '꺼짐';
    selfStatePill.className = `pill ${on ? 'pill-green' : 'pill-yellow'}`;
  }

  async function loadSelf() {
    try {
      const [settings, list] = await Promise.all([db.selfSettings(), db.locations()]);
      selfEnabled.checked = settings.enabled !== false;
      allowFace.checked = settings.allow_link_face !== false;
      allowGoogle.checked = settings.allow_google_gps !== false;
      locs = list || [];
      drawSelfState();
      drawLocations();
    } catch (e) {
      toast(errText(e), 'err');
      selfStatePill.textContent = '불러오지 못함';
      selfStatePill.className = 'pill pill-red';
    }
  }

  async function saveSelf(patch) {
    try {
      const row = await db.saveSelfSettings(patch);
      selfEnabled.checked = row.enabled !== false;
      allowFace.checked = row.allow_link_face !== false;
      allowGoogle.checked = row.allow_google_gps !== false;
      drawSelfState();
      toast('셀프 출석 설정을 저장했습니다.', 'ok');
    } catch (e) {
      toast(errText(e), 'err');
      await loadSelf();
    }
  }

  function saveFromInputs() {
    return saveSelf({
      enabled: selfEnabled.checked,
      allow_link_face: allowFace.checked,
      allow_google_gps: allowGoogle.checked,
    });
  }

  for (const box of [selfEnabled, allowFace, allowGoogle]) box.addEventListener('change', saveFromInputs);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(SELF_URL);
      toast('셀프 출석 링크를 복사했습니다.', 'ok');
      return;
    } catch { /* 아래 예비 방법 */ }
    try {
      linkInput.focus();
      linkInput.select();
      document.execCommand('copy');
      toast('셀프 출석 링크를 복사했습니다.', 'ok');
    } catch {
      toast('복사하지 못했습니다. 링크를 길게 눌러 복사해 주세요.', 'warn');
    }
  }

  async function toggleQr() {
    qrBox.hidden = !qrBox.hidden;
    if (qrBox.hidden || qrReady) return;
    qrBox.replaceChildren(h('p', { class: 'tiny muted', text: 'QR 코드를 만드는 중…' }));
    try {
      const mod = await import('qrcode');
      const QR = mod.default ?? mod;
      const dataUrl = await QR.toDataURL(SELF_URL, {
        margin: 1, width: 280, errorCorrectionLevel: 'M',
        color: { dark: '#111111', light: '#ffffff' },
      });
      const img = h('img', { class: 'qr-img', src: dataUrl, alt: '셀프 출석 링크 QR 코드' });
      qrBox.replaceChildren(img, h('p', { class: 'tiny muted', text: '학생이 휴대전화 카메라로 스캔하면 셀프 출석 화면이 열립니다. 교실 문에 붙여 두어도 됩니다.' }));
      qrReady = true;
    } catch (e) {
      qrBox.replaceChildren(h('p', { class: 'tiny muted', text: errText(e) }));
    }
  }

  async function fillFromGps() {
    if (!navigator.geolocation) { toast('이 브라우저에서는 위치를 쓸 수 없습니다.', 'warn'); return; }
    gpsBtn.disabled = true;
    gpsNote.textContent = '현재 위치를 확인하는 중…';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        latIn.value = pos.coords.latitude.toFixed(6);
        lngIn.value = pos.coords.longitude.toFixed(6);
        gpsNote.textContent = `현재 위치를 넣었습니다 (±${Math.round(pos.coords.accuracy || 0)}m).`;
        gpsBtn.disabled = false;
      },
      (err) => {
        gpsNote.textContent = err?.code === 1
          ? '위치 권한이 꺼져 있습니다. 주소창의 위치 아이콘에서 허용해 주세요.'
          : err?.code === 3 ? '위치 확인이 오래 걸립니다. 다시 시도해 주세요.' : '위치를 확인하지 못했습니다. 직접 입력해 주세요.';
        gpsBtn.disabled = false;
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 },
    );
  }

  async function addLocation() {
    if (addingLoc) return;
    const name = nameIn.value.trim();
    const lat = Number(latIn.value);
    const lng = Number(lngIn.value);
    const radius = Number(radiusIn.value || 100);
    if (!name) { toast('장소 이름을 적어 주세요.', 'warn'); nameIn.focus(); return; }
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) { toast('위도를 숫자로 적어 주세요 (-90 ~ 90).', 'warn'); latIn.focus(); return; }
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) { toast('경도를 숫자로 적어 주세요 (-180 ~ 180).', 'warn'); lngIn.focus(); return; }
    if (!Number.isFinite(radius) || radius < 10 || radius > 5000) { toast('반경은 10~5000m 사이로 적어 주세요.', 'warn'); radiusIn.focus(); return; }
    addingLoc = true;
    try {
      await db.addLocation({ name, lat, lng, radiusM: Math.round(radius) });
      nameIn.value = '';
      gpsNote.textContent = '';
      await loadSelf();
      toast(`${name} 위치를 추가했습니다.`, 'ok');
    } catch (e) {
      toast(errText(e), 'err');
    } finally {
      addingLoc = false;
    }
  }

  async function toggleLocation(loc) {
    try {
      await db.updateLocation(loc.id, { active: !loc.active });
      await loadSelf();
      toast(`${loc.name} · ${loc.active ? '꺼짐' : '켜짐'}`, loc.active ? 'warn' : 'ok');
    } catch (e) { toast(errText(e), 'err'); }
  }

  async function removeLocation(loc) {
    if (!window.confirm(`${loc.name} 위치를 지울까요? 이 위치에서는 셀프 출석을 할 수 없게 됩니다.`)) return;
    try {
      await db.deleteLocation(loc.id);
      await loadSelf();
      toast('위치를 지웠습니다.', 'warn');
    } catch (e) { toast(errText(e), 'err'); }
  }

  function drawLocations() {
    if (!locs.length) {
      locList.replaceChildren(h('div', { class: 'empty', text: '등록된 출석 위치가 없습니다. 아래에서 교실이나 현관 위치를 추가해 주세요.' }));
      return;
    }
    const rows = locs.map((l) => h('tr', {},
      h('td', {}, h('b', { text: l.name }),
        h('div', { class: 'tiny muted coords', text: `${Number(l.lat).toFixed(6)}, ${Number(l.lng).toFixed(6)}` })),
      h('td', { class: 'num', text: `${l.radius_m}m` }),
      h('td', {}, h('span', { class: `pill ${l.active ? 'pill-green' : 'pill-yellow'}`, text: l.active ? '켜짐' : '꺼짐' })),
      h('td', { class: 'actions' },
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => toggleLocation(l) }, l.active ? '끄기' : '켜기'),
        h('button', { class: 'btn btn-sm btn-red', type: 'button', onclick: () => removeLocation(l) }, '삭제'))));
    locList.replaceChildren(h('div', { class: 'table-wrap' },
      h('table', {},
        h('thead', {}, h('tr', {},
          h('th', { text: '장소' }), h('th', { text: '반경' }), h('th', { text: '상태' }), h('th', { text: '관리' }))),
        h('tbody', {}, rows))));
  }

  const selfHead = h('div', { class: 'panel-head' },
    h('h2', { text: 'GPS 출석 위치 & 셀프 출석' }),
    selfStatePill);

  const selfToggleCol = h('div', { class: 'stack' },
    h('label', { class: 'switch' }, selfEnabled, h('span', { class: 'switch-ui', 'aria-hidden': 'true' }),
      h('span', { class: 'switch-t', text: '셀프 출석 켜기' })),
    h('div', { class: 'chk-row' },
      h('label', { class: 'chk' }, allowFace, h('span', { text: '링크/QR + GPS + 얼굴 인식' })),
      h('label', { class: 'chk' }, allowGoogle, h('span', { text: '구글 로그인 + GPS' }))),
    h('p', { class: 'tiny muted', text: '학생이 자기 휴대전화로 링크에 들어와 위치(반경)와 얼굴 또는 구글 계정을 확인하면 출석이 기록됩니다. 위치·얼굴 판정은 서버에서 하고, 얼굴 영상은 기기 밖으로 나가지 않습니다.' }));

  const selfLinkCol = h('div', { class: 'stack' },
    h('div', { class: 'field' }, h('label', { text: '학생에게 보낼 셀프 출석 링크' }), linkInput),
    h('div', { class: 'row-inline' },
      h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: copyLink }, '링크 복사'),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: toggleQr }, 'QR 코드 보기')),
    qrBox);

  const selfGrid = h('div', { class: 'self-setting-grid' }, selfToggleCol, selfLinkCol);

  const locForm = h('div', { class: 'loc-form' },
    h('div', { class: 'field' }, h('label', { text: '장소 이름' }), nameIn),
    h('div', { class: 'field' }, h('label', { text: '위도' }), latIn),
    h('div', { class: 'field' }, h('label', { text: '경도' }), lngIn),
    h('div', { class: 'field' }, h('label', { text: '반경(m)' }), radiusIn),
    h('div', { class: 'loc-form-actions' },
      gpsBtn,
      h('button', { class: 'btn btn-green', type: 'button', onclick: addLocation }, '위치 추가')),
    gpsNote);

  const selfNote = h('div', { class: 'note-box' },
    h('b', { text: '운영 안내' }),
    h('p', { text: '셀프 출석 링크를 아는 사람은 반경 안에서 그 반 학생의 이름·번호·얼굴 등록 여부를 볼 수 있습니다(얼굴 특징은 주지 않습니다). 학기 초 학생·학부모 안내를 마친 뒤 켜 주세요. 위치를 끄면 그 장소에서는 셀프 출석이 되지 않고, 셀프 출석을 끄면 링크로 아무것도 남길 수 없습니다. 구글 로그인 방식은 명단 관리에서 학생 이메일을 넣어 두면 본인 확인이 확실해집니다.' }));

  const selfPanel = h('section', { class: 'panel' }, selfHead,
    h('div', { class: 'panel-body self-settings' },
      selfGrid,
      h('div', { class: 'self-sub-head' }, h('h3', { text: '허용 장소' })),
      locForm,
      locList,
      selfNote));

  root.replaceChildren(
    h('div', { class: 'page-head' },
      h('div', {},
        h('span', { class: 'eyebrow', text: '설정' }),
        h('h1', { text: '계정 · 출석 설정' }),
        h('p', { class: 'sub', text: '이 앱은 교사 명부에 있는 계정만 명단과 출석을 열람할 수 있습니다. GPS 허용 장소와 셀프 출석은 아래에서 켜고 끕니다.' }))),
    selfPanel,
    h('div', { class: 'settings-grid' },
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', { text: '내 계정' })),
        h('div', { class: 'panel-body' },
          h('dl', { class: 'kv' },
            h('dt', { text: '이름' }), h('dd', { text: teacher?.name || '(이름 없음)' }),
            h('dt', { text: '메일' }), h('dd', { text: state.user?.email || '-' }),
            h('dt', { text: '역할' }), h('dd', { text: teacher?.role === 'admin' ? '관리자' : '교사' }),
            h('dt', { text: '로그인' }), h('dd', { text: 'BMR APPS 공용 계정(구글)' })),
          myRequest,
          h('div', { class: 'row-inline' },
            h('button', { class: 'btn btn-sm', type: 'button', onclick: async () => {
              const { logout } = await import('../auth.js');
              await logout();
            } }, '이 앱에서 로그아웃')),
          h('p', { class: 'tiny muted', text: '로그아웃은 이 앱에서만 합니다. 허브·다른 앱 로그인은 그대로 남습니다.' }))),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', { text: '데이터 현황' })),
        h('div', { class: 'panel-body' },
          countBox,
          h('p', { class: 'tiny muted', text: 'BMR APPS 공용 Supabase(attendence 스키마)에 저장됩니다. 프로젝트 전체 무료 한도(DB 500MB)를 나눠 씁니다.' }))),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', { text: '교사 명부' }), h('span', { class: 'tiny muted', text: `${state.teacher?.role === 'admin' ? '관리자' : '교사'} 권한` })),
        h('div', { class: 'panel-body' }, teachersBox)),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', { text: '권한 요청' })),
        h('div', { class: 'panel-body' }, requestsBox)),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', { text: '얼굴 인식 · 개인정보' })),
        h('div', { class: 'panel-body' },
          h('dl', { class: 'kv' },
            h('dt', { text: '처리 위치' }), h('dd', { text: '브라우저 안 (얼굴 인식·사진 촬영·배경 합성 모두 기기에서)' }),
            h('dt', { text: '저장 내용' }), h('dd', { text: '얼굴 특징 벡터(숫자 128개) + 출석 인정 순간의 사진(켠 경우)' }),
            h('dt', { text: '출석 사진' }), h('dd', { text: '출석이 인정되는 순간 고른 배경을 합성해 가로 480px JPEG 1장을 그 출석 기록에 함께 저장합니다. 교사만 볼 수 있고, 기록을 지우면 사진도 함께 삭제됩니다. 출석 체크 화면의 [자동 사진 촬영]을 끄면 사진 없이 기록합니다.' }),
            h('dt', { text: '모델 파일' }), h('dd', { class: 'tiny' }, h('code', { text: modelsUrl() })),
            h('dt', { text: '연산 장치' }), h('dd', { text: backendName() })),
          h('div', { class: 'note-box' },
            h('b', { text: '학생 개인정보 보호' }),
            h('p', { text: '얼굴 특징은 생체정보에 준하는 개인정보입니다. 학기 초 학생·학부모 안내와 학교 방침을 먼저 확인하고, 얼굴 등록은 동의한 학생만 해 주세요. 출석 사진도 같은 개인정보이므로 보관 목적·기간을 안내한 범위 안에서만 쓰고, 필요 없어진 사진은 출석 기록을 지워 함께 삭제해 주세요. 등록을 지우면 특징 벡터도 DB에서 바로 사라집니다. 내보내기 CSV 에는 이름·출석만 담기고 얼굴 데이터·사진은 들어가지 않습니다.' })))),
    ),
  );

  await Promise.all([load(), loadSelf()]);
  return { destroy() {} };
}
