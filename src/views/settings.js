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

  root.replaceChildren(
    h('div', { class: 'page-head' },
      h('div', {},
        h('span', { class: 'eyebrow', text: '설정' }),
        h('h1', { text: '계정과 교사 명부' }),
        h('p', { class: 'sub', text: '이 앱은 교사 명부에 있는 계정만 명단과 출석을 열람할 수 있습니다.' }))),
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

  await load();
  return { destroy() {} };
}
