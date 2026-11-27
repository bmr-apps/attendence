-- 로그인 사용자 아이디 도우미 — 정책이 한 곳만 보게 모은다.
-- · 평소에는 플랫폼 표준 bmr.uid() 를 그대로 쓴다.
-- · bmr.uid() 를 실행할 수 없는 역할(예: security definer 함수의 소유 계정)에서도 멈추지 않도록
--   요청 토큰(request.jwt.claims)의 sub 로 한 번 더 시도한다.
-- · 이 파일은 이미 적용한 앞 마이그레이션을 고치지 않고 정책을 새로 만든다(drop → create).
create or replace function attendence.current_uid() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare
  uid uuid;
  claims text;
  sub text;
begin
  begin
    uid := (select bmr.uid());
  exception when others then
    uid := null;
  end;
  if uid is null then
    begin
      claims := current_setting('request.jwt.claims', true);
      sub := (claims::jsonb) ->> 'sub';
      if sub is not null and sub <> '' then uid := sub::uuid; end if;
    exception when others then
      uid := null;
    end;
  end if;
  return uid;
end $$;
revoke execute on function attendence.current_uid() from public, anon;
grant execute on function attendence.current_uid() to authenticated;

-- 교사 여부 (current_uid 사용)
create or replace function attendence.is_teacher() returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  uid uuid := (select attendence.current_uid());
begin
  if uid is null then return false; end if;
  return exists (select 1 from attendence.teachers t where t.user_id = uid);
end $$;
revoke execute on function attendence.is_teacher() from public, anon;
grant execute on function attendence.is_teacher() to authenticated;

-- 반 만든 사람 기본값도 도우미로
alter table attendence.classes alter column created_by set default attendence.current_uid();

-- ---------------------------------------------------------------- 교사 명부
drop policy if exists teachers_select on attendence.teachers;
create policy teachers_select on attendence.teachers for select to authenticated
  using ((select attendence.is_teacher()) or user_id = (select attendence.current_uid()));

drop policy if exists teachers_insert on attendence.teachers;
create policy teachers_insert on attendence.teachers for insert to authenticated
  with check ((select attendence.is_teacher())
    or (user_id = (select attendence.current_uid())
        and ((select attendence.teacher_count()) = 0 or (select attendence.is_bmr_staff()))));

drop policy if exists teachers_update on attendence.teachers;
create policy teachers_update on attendence.teachers for update to authenticated
  using ((select attendence.is_teacher())) with check ((select attendence.is_teacher()));

drop policy if exists teachers_delete on attendence.teachers;
create policy teachers_delete on attendence.teachers for delete to authenticated
  using ((select attendence.is_teacher()) and user_id <> (select attendence.current_uid()));

-- ---------------------------------------------------------------- 권한 요청
drop policy if exists teacher_requests_select on attendence.teacher_requests;
create policy teacher_requests_select on attendence.teacher_requests for select to authenticated
  using (user_id = (select attendence.current_uid()) or (select attendence.is_teacher()));

drop policy if exists teacher_requests_insert on attendence.teacher_requests;
create policy teacher_requests_insert on attendence.teacher_requests for insert to authenticated
  with check (user_id = (select attendence.current_uid()) and not (select attendence.is_teacher()));

drop policy if exists teacher_requests_update on attendence.teacher_requests;
create policy teacher_requests_update on attendence.teacher_requests for update to authenticated
  using (user_id = (select attendence.current_uid())) with check (user_id = (select attendence.current_uid()));

drop policy if exists teacher_requests_delete on attendence.teacher_requests;
create policy teacher_requests_delete on attendence.teacher_requests for delete to authenticated
  using (user_id = (select attendence.current_uid()) or (select attendence.is_teacher()));

-- ---------------------------------------------------------------- 반·학생·출석 (교사만)
drop policy if exists classes_select on attendence.classes;
create policy classes_select on attendence.classes for select to authenticated using ((select attendence.is_teacher()));
drop policy if exists classes_insert on attendence.classes;
create policy classes_insert on attendence.classes for insert to authenticated with check ((select attendence.is_teacher()));
drop policy if exists classes_update on attendence.classes;
create policy classes_update on attendence.classes for update to authenticated
  using ((select attendence.is_teacher())) with check ((select attendence.is_teacher()));
drop policy if exists classes_delete on attendence.classes;
create policy classes_delete on attendence.classes for delete to authenticated using ((select attendence.is_teacher()));

drop policy if exists students_select on attendence.students;
create policy students_select on attendence.students for select to authenticated using ((select attendence.is_teacher()));
drop policy if exists students_insert on attendence.students;
create policy students_insert on attendence.students for insert to authenticated with check ((select attendence.is_teacher()));
drop policy if exists students_update on attendence.students;
create policy students_update on attendence.students for update to authenticated
  using ((select attendence.is_teacher())) with check ((select attendence.is_teacher()));
drop policy if exists students_delete on attendence.students;
create policy students_delete on attendence.students for delete to authenticated using ((select attendence.is_teacher()));

drop policy if exists attendance_select on attendence.attendance_records;
create policy attendance_select on attendence.attendance_records for select to authenticated using ((select attendence.is_teacher()));
drop policy if exists attendance_insert on attendence.attendance_records;
create policy attendance_insert on attendence.attendance_records for insert to authenticated with check ((select attendence.is_teacher()));
drop policy if exists attendance_update on attendence.attendance_records;
create policy attendance_update on attendence.attendance_records for update to authenticated
  using ((select attendence.is_teacher())) with check ((select attendence.is_teacher()));
drop policy if exists attendance_delete on attendence.attendance_records;
create policy attendance_delete on attendence.attendance_records for delete to authenticated using ((select attendence.is_teacher()));
