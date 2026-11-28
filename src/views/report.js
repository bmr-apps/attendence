// 출석부 — 기간·반별 현황, 학생별 요약, 날짜별 명단, CSV 내려받기
import { db } from '../db.js';
import { state, currentClass, refreshClasses, rememberClass } from '../state.js';
import { h, isoDate, monthStart, parseISO, longDate, shortDate, STATUSES, STATUS_KEY, STATUS_SHORT, toast, errText, downloadCSV, matchesName, methodText } from '../util.js';
import { openPhotoModal } from '../photo.js';
import { openModal } from '../modal.js';

export async function mount(root) {
  await refreshClasses();
  let from = monthStart();
  let to = isoDate();
  let scope = 'class';      // 'class' | 'all'
  let mode = 'student';     // 'student' | 'day'
  let query = '';
  let students = [];
  let records = [];
  let photoMap = new Map();   // record id → 사진 data URL

  const classSelect = h('select', {
    class: 'select', 'aria-label': '반 선택',
    onchange: (e) => {
      if (e.target.value === 'all') { scope = 'all'; } else { scope = 'class'; rememberClass(Number(e.target.value)); }
      load();
    },
  }, [
    ...state.classes.map((c) => h('option', { value: String(c.id), selected: c.id === state.classId }, c.name)),
    h('option', { value: 'all', selected: false }, '전체 반'),
  ]);
  if (!state.classes.length) classSelect.replaceChildren(h('option', { value: 'all' }, '전체 반'));

  const fromInput = h('input', { class: 'input', type: 'date', value: from, 'aria-label': '시작일', onchange: (e) => { from = e.target.value || from; load(); } });
  const toInput = h('input', { class: 'input', type: 'date', value: to, 'aria-label': '끝일', onchange: (e) => { to = e.target.value || to; load(); } });
  const searchInput = h('input', { class: 'input', type: 'search', placeholder: '이름/초성 검색', 'aria-label': '학생 검색', oninput: (e) => { query = e.target.value; render(); } });

  const statsEl = h('div', { class: 'stat-grid' });
  const bodyEl = h('div', {});
  const seg = h('div', { class: 'seg' },
    h('button', { class: 'on', type: 'button', dataset: { m: 'student' }, onclick: () => setMode('student') }, '학생별 요약'),
    h('button', { type: 'button', dataset: { m: 'day' }, onclick: () => setMode('day') }, '날짜별 명단'));

  function setMode(next) {
    mode = next;
    for (const b of seg.children) b.classList.toggle('on', b.dataset.m === mode);
    render();
  }

  function setRange(kind) {
    if (kind === 'month') { from = monthStart(); to = isoDate(); }
    if (kind === 'last') {
      const d = parseISO(monthStart());
      d.setMonth(d.getMonth() - 1);
      const last = new Date(d.getFullYear(), d.getMonth() + 1, 0);
      from = isoDate(d);
      to = isoDate(last);
    }
    if (kind === 'week') { from = isoDate(new Date(Date.now() - 6 * 86400000)); to = isoDate(); }
    fromInput.value = from;
    toInput.value = to;
    load();
  }

  root.replaceChildren(
    h('div', { class: 'page-head' },
      h('div', {},
        h('span', { class: 'eyebrow', text: '출석부' }),
        h('h1', { text: '출석 현황과 통계' }),
        h('p', { class: 'sub', text: '기간을 골라 학생별 출석률과 날짜별 명단을 봅니다. CSV는 엑셀에서 바로 열립니다.' })),
      h('div', { class: 'head-actions' },
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => setRange('week') }, '최근 7일'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => setRange('month') }, '이번 달'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => setRange('last') }, '지난 달'))),
    h('section', { class: 'panel' },
      h('div', { class: 'panel-body' },
        h('div', { class: 'filters' },
          h('div', { class: 'field' }, h('label', { text: '반' }), classSelect),
          h('div', { class: 'field' }, h('label', { text: '시작일' }), fromInput),
          h('div', { class: 'field' }, h('label', { text: '끝일' }), toInput),
          h('div', { class: 'field' }, h('label', { text: '학생 검색' }), searchInput),
          h('div', { class: 'field' }, h('label', { text: '보기' }), seg)),
        statsEl,
        bodyEl)),
  );

  async function load() {
    const cls = scope === 'all' ? null : (currentClass()?.id ?? null);
    try {
      if (scope === 'all') students = await db.students();
      else students = cls ? await db.students(cls) : [];
      records = await db.records({ from, to, classId: cls });
    } catch (e) {
      students = []; records = [];
      toast(errText(e), 'err');
    }
    await loadPhotos();
    render();
  }

  /** 사진은 본문이 커서 목록 조회에 넣지 않고, 있는 기록만 따로 모아 온다 */
  async function loadPhotos() {
    const ids = records.filter((r) => r.has_photo && !photoMap.has(r.id)).map((r) => r.id);
    if (!ids.length) return;
    try {
      const map = await db.photosFor(ids);
      for (const [id, data] of map) photoMap.set(id, data);
    } catch { /* 사진 없이도 통계는 보여 준다 */ }
  }

  function photoOf(rec) {
    return rec?.has_photo ? photoMap.get(rec.id) || null : null;
  }

  function openPhoto(rec, student, afterDelete = null) {
    const photo = photoOf(rec);
    if (!photo) { toast('사진을 아직 불러오지 못했습니다. 잠시 뒤 다시 눌러 주세요.', 'warn'); return; }
    openPhotoModal({
      photo, name: student?.name || '', status: rec.status, date: rec.attend_date,
      checkedAt: rec.checked_at, method: rec.method, confidence: rec.confidence,
      locationName: rec.location_name, distanceM: rec.distance_m,
      onDelete: async () => {
        const ok = await deleteRecord(rec, student);
        if (ok && afterDelete) afterDelete();
        return ok;
      },
    });
  }

  /** 출석부에서 기록 지우기 — 목록·통계를 바로 다시 그린다 */
  async function deleteRecord(rec, student) {
    try {
      await db.removeRecord(rec.id);
      records = records.filter((r) => r.id !== rec.id);
      photoMap.delete(rec.id);
      render();
      toast(`${student?.name || ''} ${shortDate(rec.attend_date)} 기록을 지웠습니다.`.trim(), 'warn');
      return true;
    } catch (e) {
      toast(errText(e), 'err');
      load();
      return false;
    }
  }

  /** 목록에 붙는 작은 사진 버튼 */
  function photoThumb(rec, student, cls = '') {
    if (!rec?.has_photo) return null;
    const photo = photoOf(rec);
    return h('button', {
      class: `rec-thumb${photo ? '' : ' pending'}${cls ? ` ${cls}` : ''}`, type: 'button',
      title: `${student?.name || ''} ${rec.attend_date} 사진`.trim(), 'aria-label': `${student?.name || ''} 출석 사진 보기`.trim(),
      onclick: (e) => { e.stopPropagation(); openPhoto(rec, student); },
    }, photo ? h('img', { src: photo, alt: '', loading: 'lazy' }) : h('span', { text: '📷' }));
  }

  /** 한 학생의 기간 내 사진 모아 보기 */
  function openStudentPhotos(student, list) {
    const shots = list.filter((r) => r.has_photo);
    const body = shots.length
      ? h('div', { class: 'photo-grid' }, ...shots.map((r) => {
        if (!photoOf(r)) loadPhotos().then(() => { /* 늦게 온 사진은 다시 열면 보인다 */ });
        // 사진 창에서 기록을 지우면 모아 보기 창도 닫는다 (지운 사진이 남아 보이지 않게)
        return h('button', { class: 'photo-cell', type: 'button', onclick: () => openPhoto(r, student, () => grid.close()) },
          photoOf(r) ? h('img', { src: photoOf(r), alt: '', loading: 'lazy' }) : h('span', { class: 'tiny muted', text: '불러오는 중' }),
          h('span', { class: 'tiny', text: `${shortDate(r.attend_date)} · ${r.status}` }));
      }))
      : h('div', { class: 'empty', text: '이 기간에는 저장된 사진이 없습니다.' });
    const grid = openModal({ title: `${student?.name || ''} 출석 사진`, wide: true, body });
    return grid;
  }

  function render() {
    const classOf = new Map(state.classes.map((c) => [c.id, c]));
    const shown = students.filter((s) => matchesName(s.name, query));
    const idSet = new Set(shown.map((s) => s.id));
    const recs = records.filter((r) => idSet.has(r.student_id));

    // 통계
    const totalCells = shown.length;
    const counted = recs.length;
    let presentLike = 0;
    let absent = 0;
    for (const r of recs) {
      if (r.status === '출석' || r.status === '지각' || r.status === '공결') presentLike += 1;
      if (r.status === '결석') absent += 1;
    }
    const rate = counted ? Math.round((presentLike / counted) * 1000) / 10 : 0;
    statsEl.replaceChildren(
      h('div', { class: 'stat stat-blue' }, h('b', { text: `${totalCells}명` }), h('span', { text: scope === 'all' ? '전체 반 학생' : '이 반 학생' })),
      h('div', { class: 'stat stat-yellow' }, h('b', { text: `${counted}건` }), h('span', { text: `${shortDate(from)} ~ ${shortDate(to)} 기록` })),
      h('div', { class: 'stat stat-green' }, h('b', { text: `${rate}%` }), h('span', { text: '평균 출석률' })),
      h('div', { class: 'stat stat-purple' }, h('b', { text: `${absent}건` }), h('span', { text: '결석' })));

    if (!shown.length) {
      bodyEl.replaceChildren(h('div', { class: 'empty', text: state.classes.length ? '조건에 맞는 학생이 없습니다.' : '아직 반이 없습니다. 명단 관리에서 반과 학생을 먼저 만들어 주세요.' }));
      return;
    }

    if (mode === 'student') {
      const byStudent = new Map();
      for (const r of recs) {
        if (!byStudent.has(r.student_id)) byStudent.set(r.student_id, []);
        byStudent.get(r.student_id).push(r);
      }
      const rows = shown.map((s) => {
        const list = byStudent.get(s.id) || [];
        const c = { 출석: 0, 지각: 0, 결석: 0, 조퇴: 0, 공결: 0 };
        for (const r of list) c[r.status] += 1;
        const n = list.length;
        const okr = n ? Math.round(((c.출석 + c.지각 + c.공결) / n) * 1000) / 10 : 0;
        return { s, c, n, list, rate: okr };
      });
      rows.sort((a, b) => b.rate - a.rate || (a.s.student_no || '').localeCompare(b.s.student_no || '', 'ko', { numeric: true }));

      bodyEl.replaceChildren(
        h('div', { class: 'row-inline', style: null },
          h('span', { class: 'tiny muted', text: '출석률 = (출석 + 지각 + 공결) ÷ 기록 수 · 공결은 출석으로 인정합니다.' }),
          h('span', { class: 'grow', style: null }),
          h('button', { class: 'btn btn-sm btn-green', type: 'button', onclick: () => exportCSV(rows) }, 'CSV 내려받기')),
        h('div', { class: 'table-wrap report-table' },
          h('table', {},
            h('thead', {}, h('tr', {},
              scope === 'all' ? h('th', { text: '반' }) : null,
              h('th', { text: '번호' }), h('th', { text: '이름' }), h('th', { text: '사진' }),
              ...STATUSES.map((s) => h('th', {}, h('span', { class: 'th-full', text: s }), h('span', { class: 'th-short', text: STATUS_SHORT[s] }))), h('th', { text: '기록' }), h('th', { text: '출석률' }))),
            h('tbody', {}, rows.map(({ s, c, n, list, rate: rr }) => {
              const shots = list.filter((r) => r.has_photo);
              return h('tr', {},
                scope === 'all' ? h('td', { class: 'tiny muted', text: classOf.get(s.class_id)?.name || '-' }) : null,
                h('td', { class: 'num', text: s.student_no || '–' }),
                h('td', {}, h('b', { text: s.name })),
                h('td', { class: 'photo-cell' }, shots.length
                  ? h('button', {
                    class: 'rec-thumb multi', type: 'button',
                    title: `${s.name} 사진 ${shots.length}장`, 'aria-label': `${s.name} 출석 사진 ${shots.length}장 보기`,
                    onclick: (e) => { e.stopPropagation(); openStudentPhotos(s, list); },
                  },
                    photoOf(shots[0]) ? h('img', { src: photoOf(shots[0]), alt: '', loading: 'lazy' }) : h('span', { text: '📷' }),
                    shots.length > 1 ? h('i', { class: 'rec-thumb-n', text: `+${shots.length - 1}` }) : null)
                  : h('span', { class: 'tiny muted', text: '·' })),
                ...STATUSES.map((st) => h('td', { class: 'num cnt', text: c[st] ? String(c[st]) : '·' })),
                h('td', { class: 'cnt', text: String(n) }),
                h('td', { class: 'rate-cell' },
                  h('progress', { value: String(rr), max: '100' }),
                  h('span', { text: `${rr}%` })));
            })))),
        h('p', { class: 'tiny muted', text: `기간 ${longDate(from)} ~ ${longDate(to)} · 기록이 없는 날은 계산에서 빠집니다.` }),
      );
      return;
    }

    // 날짜별
    const dates = Array.from(new Set(recs.map((r) => r.attend_date))).sort().reverse();
    if (!dates.length) {
      bodyEl.replaceChildren(h('div', { class: 'empty', text: '이 기간에는 출석 기록이 없습니다.' }));
      return;
    }
    const nameOf = new Map(shown.map((s) => [s.id, s]));
    bodyEl.replaceChildren(
      h('div', { class: 'row-inline', style: null },
        h('span', { class: 'tiny muted', text: `${dates.length}일 · 날짜를 누르면 명단이 펼쳐집니다.` }),
        h('span', { class: 'grow', style: null }),
        h('button', { class: 'btn btn-sm btn-green', type: 'button', onclick: () => exportDetailCSV(recs, nameOf, classOf) }, 'CSV 내려받기')),
      ...dates.map((d) => {
        const list = recs.filter((r) => r.attend_date === d);
        const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
        for (const r of list) counts[r.status] += 1;
        return h('details', { class: 'day-group', open: d === dates[0] },
          h('summary', {},
            h('span', { text: longDate(d) }),
            h('span', { class: 'tiny', text: STATUSES.filter((s) => counts[s]).map((s) => `${s} ${counts[s]}`).join(' · ') })),
          h('div', { class: 'day-body' },
            ...STATUSES.filter((s) => counts[s]).map((s) => h('div', {},
              h('span', { class: 'k', text: s }),
              h('span', { class: 'day-list' }, ...list.filter((r) => r.status === s).map((r) => {
                const st = nameOf.get(r.student_id);
                return h('span', { class: 'day-chip' },
                  h('span', { text: `${st?.name || '?'}${r.method === 'face' ? ' ⚡' : r.method === 'self' ? ' 📍' : ''}` }),
                  photoThumb(r, st),
                  h('button', {
                    class: 'day-del', type: 'button',
                    title: `${st?.name || ''} ${shortDate(r.attend_date)} 기록 지우기`,
                    'aria-label': `${st?.name || ''} ${shortDate(r.attend_date)} 출석 기록 지우기`,
                    onclick: (e) => { e.preventDefault(); e.stopPropagation(); deleteRecord(r, st); },
                  }, '✕'));
              }))))));
      }),
      h('p', { class: 'tiny muted', text: '⚡ = 얼굴 인식 · 📍 = 셀프 출석(위치) · 📷 를 누르면 출석 인정 순간 사진을 봅니다. ✕ 를 누르면 그 기록을 지웁니다(지우면 되돌릴 수 없습니다).' }),
    );
  }

  function exportCSV(rows) {
    const head = ['반', '번호', '이름', ...STATUSES, '기록', '출석률(%)'];
    const data = rows.map(({ s, c, n, rate: rr }) => [
      state.classes.find((x) => x.id === s.class_id)?.name || '', s.student_no || '', s.name,
      ...STATUSES.map((st) => c[st]), n, rr,
    ]);
    downloadCSV(`별무리_출석부_${from}_${to}.csv`, [head, ...data]);
    toast('CSV를 내려받았습니다.', 'ok');
  }

  function exportDetailCSV(recs, nameOf, classOf) {
    const head = ['날짜', '반', '번호', '이름', '상태', '방식', '일치도(%)', '기록시각', '사진'];
    const data = recs.slice().sort((a, b) => a.attend_date.localeCompare(b.attend_date) || a.student_id - b.student_id)
      .map((r) => {
        const s = nameOf.get(r.student_id);
        return [r.attend_date, classOf.get(r.class_id)?.name || '', s?.student_no || '', s?.name || '', r.status,
          methodText(r), r.confidence != null ? Math.round(r.confidence * 100) : '',
          new Date(r.checked_at).toLocaleString('ko-KR'), r.has_photo ? '있음' : ''];
      });
    downloadCSV(`별무리_출석기록_${from}_${to}.csv`, [head, ...data]);
    toast('CSV를 내려받았습니다.', 'ok');
  }

  await load();
  return { destroy() {} };
}
