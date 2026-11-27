-- 별무리 출석 관리 — 핵심 표(반·학생·출석 기록·교사 명부)와 RLS
-- · 모든 객체는 attendence 스키마 안에만 만든다.
-- · 정책에서는 auth.uid() 대신 bmr.uid() 를 쓴다 (개발자 DB 계정은 auth 스키마 권한이 없음).
-- · 학생 개인정보 보호: 로그인한 사람이라도 '이 앱의 교사 명부(attendence.teachers)'에 있거나
--   BMR APPS 승인 직원(bmr.is_staff())일 때만 읽고 쓸 수 있다.
-- · 얼굴은 특징 벡터(숫자 128개)만 저장한다. 사진·영상은 저장하지 않는다.

-- ---------------------------------------------------------------- 교사 명부
create table if not exists attendence.teachers (
  user_id    uuid primary key,
  email      text,
  name       text,
  role       text not null default 'teacher' check (role in ('teacher', 'admin')),
  created_at timestamptz not null default now()
);
alter table attendence.teachers enable row level security;

-- 교사 여부 도우미 (security definer: teachers 표 RLS 와 무관하게 확인)
create or replace function attendence.is_teacher() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from attendence.teachers t where t.user_id = (select bmr.uid()))
$$;
revoke execute on function attendence.is_teacher() from public, anon;
grant execute on function attendence.is_teacher() to authenticated;

-- 교사가 한 명도 없는지 (security definer: 정책 안에서 자기 표를 다시 읽는 순환을 피한다)
create or replace function attendence.teacher_count() returns bigint
language sql stable security definer set search_path = '' as $$
  select count(*) from attendence.teachers
$$;
revoke execute on function attendence.teacher_count() from public, anon;
grant execute on function attendence.teacher_count() to authenticated;

-- BMR APPS 승인 직원 여부. bmr 헬퍼가 없는 환경에서도 마이그레이션이 실패하지 않게 감싼다.
create or replace function attendence.is_bmr_staff() returns boolean
language plpgsql stable security definer set search_path = '' as $$
begin
  return coalesce((select bmr.is_staff()), false);
exception when others then
  return false;
end $$;
revoke execute on function attendence.is_bmr_staff() from public, anon;
grant execute on function attendence.is_bmr_staff() to authenticated;

-- 교사 권한 요청 (로그인한 사람이 스스로 요청 → 기존 교사가 승인)
create table if not exists attendence.teacher_requests (
  user_id    uuid primary key,
  email      text,
  name       text,
  note       text,
  created_at timestamptz not null default now()
);
alter table attendence.teacher_requests enable row level security;

-- ---------------------------------------------------------------- 반(그룹)
create table if not exists attendence.classes (
  id          bigint generated always as identity primary key,
  name        text not null check (length(btrim(name)) between 1 and 60),
  description text,
  created_by  uuid not null default bmr.uid(),
  created_at  timestamptz not null default now()
);
alter table attendence.classes enable row level security;

-- ---------------------------------------------------------------- 학생
create table if not exists attendence.students (
  id              bigint generated always as identity primary key,
  class_id        bigint not null references attendence.classes(id) on delete cascade,
  student_no      text,
  name            text not null check (length(btrim(name)) between 1 and 40),
  -- 128차원 얼굴 특징 벡터만. {"v":1,"vectors":[[…128…], …]} 형태(여러 각도 등록 지원)
  face_descriptor jsonb,
  memo            text,
  created_at      timestamptz not null default now()
);
create index if not exists students_class_idx on attendence.students (class_id, student_no);
alter table attendence.students enable row level security;

-- ---------------------------------------------------------------- 출석 기록
create table if not exists attendence.attendance_records (
  id          bigint generated always as identity primary key,
  class_id    bigint not null references attendence.classes(id) on delete cascade,
  student_id  bigint not null references attendence.students(id) on delete cascade,
  attend_date date not null default ((now() at time zone 'Asia/Seoul')::date),
  status      text not null check (status in ('출석', '지각', '결석', '조퇴', '공결')),
  method      text not null default 'manual' check (method in ('face', 'manual')),
  confidence  real check (confidence is null or (confidence >= 0 and confidence <= 1)),
  checked_at  timestamptz not null default now(),
  note        text,
  unique (student_id, attend_date)
);
create index if not exists attendance_date_idx on attendence.attendance_records (class_id, attend_date);
alter table attendence.attendance_records enable row level security;

-- ---------------------------------------------------------------- 권한(표 + 순번)
-- 새 표는 브라우저 역할에 읽기(select)만 기본으로 주어지므로 쓰기 권한을 직접 준다.
grant select, insert, update, delete on attendence.teachers to authenticated;
grant select, insert, update, delete on attendence.teacher_requests to authenticated;
grant select, insert, update, delete on attendence.classes to authenticated;
grant select, insert, update, delete on attendence.students to authenticated;
grant select, insert, update, delete on attendence.attendance_records to authenticated;
-- identity(자동 번호) 칸에 넣으려면 순번 사용 권한이 필요하다
grant usage, select on all sequences in schema attendence to authenticated;
revoke all on attendence.teachers, attendence.teacher_requests, attendence.classes,
  attendence.students, attendence.attendance_records from anon;

-- ---------------------------------------------------------------- 정책: 교사 명부
create policy teachers_select on attendence.teachers for select to authenticated
  using ((select attendence.is_teacher()) or user_id = (select bmr.uid()));
-- 첫 교사 등록: 아직 교사가 한 명도 없을 때(앱 처음 설치) 또는 BMR APPS 승인 직원이 본인 계정을 등록한다.
-- 이미 교사인 사람은 동료를 직접 추가할 수 있다(권한 요청 승인 경로).
create policy teachers_insert on attendence.teachers for insert to authenticated
  with check ((select attendence.is_teacher())
    or (user_id = (select bmr.uid())
        and ((select attendence.teacher_count()) = 0 or (select attendence.is_bmr_staff()))));
create policy teachers_update on attendence.teachers for update to authenticated
  using ((select attendence.is_teacher())) with check ((select attendence.is_teacher()));
create policy teachers_delete on attendence.teachers for delete to authenticated
  using ((select attendence.is_teacher()) and user_id <> (select bmr.uid()));

-- ---------------------------------------------------------------- 정책: 권한 요청
create policy teacher_requests_select on attendence.teacher_requests for select to authenticated
  using (user_id = (select bmr.uid()) or (select attendence.is_teacher()));
create policy teacher_requests_insert on attendence.teacher_requests for insert to authenticated
  with check (user_id = (select bmr.uid()) and not (select attendence.is_teacher()));
create policy teacher_requests_update on attendence.teacher_requests for update to authenticated
  using (user_id = (select bmr.uid())) with check (user_id = (select bmr.uid()));
create policy teacher_requests_delete on attendence.teacher_requests for delete to authenticated
  using (user_id = (select bmr.uid()) or (select attendence.is_teacher()));

-- ---------------------------------------------------------------- 정책: 반·학생·출석 (교사만)
create policy classes_select on attendence.classes for select to authenticated
  using ((select attendence.is_teacher()));
create policy classes_insert on attendence.classes for insert to authenticated
  with check ((select attendence.is_teacher()));
create policy classes_update on attendence.classes for update to authenticated
  using ((select attendence.is_teacher())) with check ((select attendence.is_teacher()));
create policy classes_delete on attendence.classes for delete to authenticated
  using ((select attendence.is_teacher()));

create policy students_select on attendence.students for select to authenticated
  using ((select attendence.is_teacher()));
create policy students_insert on attendence.students for insert to authenticated
  with check ((select attendence.is_teacher()));
create policy students_update on attendence.students for update to authenticated
  using ((select attendence.is_teacher())) with check ((select attendence.is_teacher()));
create policy students_delete on attendence.students for delete to authenticated
  using ((select attendence.is_teacher()));

create policy attendance_select on attendence.attendance_records for select to authenticated
  using ((select attendence.is_teacher()));
create policy attendance_insert on attendence.attendance_records for insert to authenticated
  with check ((select attendence.is_teacher()));
create policy attendance_update on attendence.attendance_records for update to authenticated
  using ((select attendence.is_teacher())) with check ((select attendence.is_teacher()));
create policy attendance_delete on attendence.attendance_records for delete to authenticated
  using ((select attendence.is_teacher()));
