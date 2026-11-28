// 데이터 접근 — attendence 스키마 (src/supabase.js 의 db.schema 설정)
import { supabase } from './supabase.js';

const unwrap = ({ data, error }) => {
  if (error) throw new Error(error.message || String(error));
  return data;
};

// 목록 조회에 쓰는 칸 (사진 본문 photo_data 는 무거워서 records() 기본 조회에서 뺴다)
const RECORD_FIELDS = 'id, class_id, student_id, attend_date, status, method, confidence, checked_at, note, has_photo, location_name, lat, lng, distance_m';

export const db = {
  // ---------------- 교사 명부 ----------------
  async teacherRow(userId) {
    const rows = unwrap(await supabase.from('teachers').select('user_id, email, name, role').eq('user_id', userId).limit(1));
    return rows?.[0] ?? null;
  },
  async registerSelf({ email, name }) {
    // BMR APPS 승인 직원이면 본인 계정을 첫 교사로 등록할 수 있다 (RLS 가 확인)
    return unwrap(await supabase.from('teachers').insert({ user_id: (await supabase.auth.getUser()).data.user.id, email, name }).select().single());
  },
  async teachers() {
    return unwrap(await supabase.from('teachers').select('user_id, email, name, role, created_at').order('created_at'));
  },
  async removeTeacher(userId) {
    unwrap(await supabase.from('teachers').delete().eq('user_id', userId));
  },
  async requests() {
    return unwrap(await supabase.from('teacher_requests').select('user_id, email, name, note, created_at').order('created_at'));
  },
  async requestAccess({ email, name }) {
    const { data: { user } } = await supabase.auth.getUser();
    unwrap(await supabase.from('teacher_requests').upsert({ user_id: user.id, email, name }, { onConflict: 'user_id' }));
  },
  async approveRequest(row) {
    const { data: { user } } = await supabase.auth.getUser();
    unwrap(await supabase.from('teachers').insert({ user_id: row.user_id, email: row.email, name: row.name }));
    unwrap(await supabase.from('teacher_requests').delete().eq('user_id', row.user_id));
    return user.id;
  },
  async rejectRequest(userId) {
    unwrap(await supabase.from('teacher_requests').delete().eq('user_id', userId));
  },

  // ---------------- 반 ----------------
  async classes() {
    return unwrap(await supabase.from('classes').select('id, name, description, created_at').order('created_at'));
  },
  async createClass({ name, description }) {
    return unwrap(await supabase.from('classes').insert({ name, description: description || null }).select().single());
  },
  async updateClass(id, patch) {
    return unwrap(await supabase.from('classes').update(patch).eq('id', id).select().single());
  },
  async deleteClass(id) {
    unwrap(await supabase.from('classes').delete().eq('id', id));
  },

  // ---------------- 학생 ----------------
  async students(classId = null) {
    let q = supabase.from('students').select('id, class_id, student_no, name, email, face_descriptor, memo, created_at');
    if (classId !== null && classId !== undefined) q = q.eq('class_id', classId);
    return unwrap(await q.order('student_no', { nullsFirst: false }).order('id'));
  },
  async addStudent({ classId, studentNo, name, email, memo }) {
    return unwrap(await supabase.from('students')
      .insert({ class_id: classId, student_no: studentNo || null, name, email: email || null, memo: memo || null })
      .select().single());
  },
  async addStudents(rows) {
    return unwrap(await supabase.from('students').insert(rows).select());
  },
  async updateStudent(id, patch) {
    return unwrap(await supabase.from('students').update(patch).eq('id', id).select().single());
  },
  async deleteStudent(id) {
    unwrap(await supabase.from('students').delete().eq('id', id));
  },
  async setFace(id, descriptor) {
    return unwrap(await supabase.from('students').update({ face_descriptor: descriptor }).eq('id', id).select().single());
  },

  // ---------------- 출석 기록 ----------------
  /** from~to (포함) 기록. 사진 본문(photo_data)은 무거우므로 따로 photosFor() 로 가져온다. */
  async records({ from, to, classId = null, withPhotos = false }) {
    let q = supabase.from('attendance_records')
      .select(withPhotos ? `${RECORD_FIELDS}, photo_data` : RECORD_FIELDS)
      .gte('attend_date', from).lte('attend_date', to);
    if (classId !== null && classId !== undefined) q = q.eq('class_id', classId);
    return unwrap(await q.order('attend_date'));
  },
  /** 사진이 있는 기록의 사진만 한 번에 (목록 썸네일용). 반환: Map(id → data URL) */
  async photosFor(ids = []) {
    const list = Array.from(new Set(ids.filter((v) => v !== null && v !== undefined))).slice(0, 200);
    if (!list.length) return new Map();
    const rows = unwrap(await supabase.from('attendance_records').select('id, photo_data').in('id', list));
    const map = new Map();
    for (const r of rows || []) if (r.photo_data) map.set(r.id, r.photo_data);
    return map;
  },
  /** 같은 학생·같은 날 기록을 만들거나 바꾼다. photoData 를 주지 않으면 기존 사진은 그대로 둔다. */
  async mark({ classId, studentId, date, status, method = 'manual', confidence = null, note = null, photoData = null }) {
    const row = {
      class_id: classId, student_id: studentId, attend_date: date, status,
      method, confidence, checked_at: new Date().toISOString(), note,
    };
    // upsert 는 넘긴 칸만 바뀐다 → 사진을 안 넘기면 예전 사진이 지워지지 않는다
    if (photoData) row.photo_data = photoData;
    // 사진 본문은 되돌려 받지 않는다(용량) — 필요한 has_photo 만
    return unwrap(await supabase.from('attendance_records').upsert(row, { onConflict: 'student_id,attend_date' }).select(RECORD_FIELDS).single());
  },
  /**
   * 출석 기록 지우기. 지워진 행을 되돌려 받아 '정말 지워졌는지' 확인한다.
   * (PostgREST 는 RLS 로 막힌 DELETE 도 204 로 조용히 돌려주기 때문에,
   *  이 확인이 없으면 화면만 '지웠습니다'가 되고 DB 에는 그대로 남는다)
   */
  async unmark(studentId, date) {
    const rows = unwrap(await supabase.from('attendance_records').delete()
      .eq('student_id', studentId).eq('attend_date', date).select('id'));
    if (!rows || !rows.length) throw new Error('기록을 지우지 못했습니다. 교사 권한과 연결 상태를 확인해 주세요.');
    return rows.length;
  },
  /** 기록 번호(id)로 지우기 (출석부·사진 창에서) */
  async removeRecord(id) {
    const rows = unwrap(await supabase.from('attendance_records').delete().eq('id', id).select('id'));
    if (!rows || !rows.length) throw new Error('기록을 지우지 못했습니다. 교사 권한과 연결 상태를 확인해 주세요.');
    return rows.length;
  },

  // ---------------- 셀프 출석 설정·허용 장소 (교사) ----------------
  async selfSettings() {
    const rows = unwrap(await supabase.from('self_settings')
      .select('id, enabled, allow_link_face, allow_google_gps, updated_at').eq('id', 1).limit(1));
    return rows?.[0] ?? { id: 1, enabled: true, allow_link_face: true, allow_google_gps: true };
  },
  async saveSelfSettings(patch) {
    return unwrap(await supabase.from('self_settings')
      .update({ ...patch, updated_at: new Date().toISOString() }).eq('id', 1)
      .select('id, enabled, allow_link_face, allow_google_gps, updated_at').single());
  },
  async locations({ activeOnly = false } = {}) {
    let q = supabase.from('locations').select('id, name, lat, lng, radius_m, active, created_at');
    if (activeOnly) q = q.eq('active', true);
    return unwrap(await q.order('created_at'));
  },
  async addLocation({ name, lat, lng, radiusM }) {
    return unwrap(await supabase.from('locations')
      .insert({ name, lat, lng, radius_m: radiusM })
      .select('id, name, lat, lng, radius_m, active, created_at').single());
  },
  async updateLocation(id, patch) {
    return unwrap(await supabase.from('locations').update(patch).eq('id', id)
      .select('id, name, lat, lng, radius_m, active, created_at').single());
  },
  async deleteLocation(id) {
    const rows = unwrap(await supabase.from('locations').delete().eq('id', id).select('id'));
    if (!rows || !rows.length) throw new Error('장소를 지우지 못했습니다. 교사 권한과 연결 상태를 확인해 주세요.');
    return rows.length;
  },

  // ---------------- 셀프 출석 (학생 · 로그인 없이도 호출) ----------------
  /** 셀프 출석이 켜져 있는지, 어떤 방식·장소·반이 있는지 */
  async selfContext() {
    return unwrap(await supabase.rpc('get_self_context'));
  },
  /** 반 학생 이름·번호·얼굴 등록 여부 (특징 벡터는 서버가 주지 않는다) */
  async selfStudents(classId) {
    return unwrap(await supabase.rpc('get_self_students', { p_class_id: classId }));
  },
  /** 위치 반경 + 얼굴/구글 확인을 서버에서 통과하면 출석 기록 */
  async selfCheckIn({ classId, studentId, lat, lng, descriptor = null, photoData = null, mode = 'face' }) {
    return unwrap(await supabase.rpc('self_check_in', {
      p_class_id: classId,
      p_student_id: studentId,
      p_lat: lat,
      p_lng: lng,
      p_descriptor: descriptor,
      p_photo_data: photoData,
      p_mode: mode,
    }));
  },
};
