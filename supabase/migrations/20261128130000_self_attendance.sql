-- 셀프 출석 — GPS 허용 장소 등록 + 학생이 스스로 찍는 출석(링크/QR·얼굴, 구글 로그인)
-- · 교사가 설정에서 '허용 장소'(위도·경도·반경)를 등록하고 셀프 출석을 켜면,
--   학생이 그 반경 안에서 링크(#self)로 들어와 얼굴 인식 또는 구글 로그인으로 출석을 남긴다.
-- · 위치 판정·얼굴 대조·중복 방지는 모두 서버(SECURITY DEFINER 함수)에서 한다.
--   브라우저가 보낸 위도·경도만 믿고 화면에서 판정하지 않는다.
-- · 익명(anon)에게는 학생 이름과 '얼굴 등록 여부'까지만 준다. 얼굴 특징 벡터 원본은 절대 내보내지 않는다.
-- · 정책에서는 auth.uid() 대신 attendence.current_uid()/is_teacher() 를 쓴다(기존 규칙 그대로).

-- ---------------------------------------------------------------- 허용 장소
create table if not exists attendence.locations (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(btrim(name)) between 1 and 60),
  lat         double precision not null check (lat between -90 and 90),
  lng         double precision not null check (lng between -180 and 180),
  radius_m    integer not null default 100 check (radius_m between 10 and 5000),
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);
create index if not exists locations_active_idx on attendence.locations (active, name);
alter table attendence.locations enable row level security;

-- ---------------------------------------------------------------- 셀프 출석 설정 (한 행)
create table if not exists attendence.self_settings (
  id               int primary key default 1 check (id = 1),
  enabled          boolean not null default true,
  allow_link_face  boolean not null default true,
  allow_google_gps boolean not null default true,
  updated_at       timestamptz not null default now()
);
insert into attendence.self_settings (id) values (1) on conflict (id) do nothing;
alter table attendence.self_settings enable row level security;

-- ---------------------------------------------------------------- 학생 이메일(선택)
-- 구글 로그인 셀프 출석에서 '로그인한 구글 계정 = 이 학생' 을 맞추는 데만 쓴다.
alter table attendence.students add column if not exists email text;

-- ---------------------------------------------------------------- 출석 기록: 셀프 출석 흔적
alter table attendence.attendance_records add column if not exists location_name text;
alter table attendence.attendance_records add column if not exists lat double precision;
alter table attendence.attendance_records add column if not exists lng double precision;
alter table attendence.attendance_records add column if not exists distance_m integer;

comment on column attendence.attendance_records.location_name is
  '셀프 출석이 인정된 허용 장소 이름. 얼굴/수동 기록은 null.';
comment on column attendence.attendance_records.distance_m is
  '셀프 출석 때 장소 중심에서 학생 기기까지의 거리(m). 서버가 Haversine 으로 계산한다.';

-- 기록 방식(method)에 'self' 를 더한다. 기존 'face'·'manual' 은 그대로.
-- 제약 이름이 환경마다 다를 수 있어, method 를 검사하는 check 제약을 찾아 지운 뒤 다시 만든다.
do $$
declare c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'attendence.attendance_records'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%method%'
  loop
    execute format('alter table attendence.attendance_records drop constraint %I', c.conname);
  end loop;
end $$;
alter table attendence.attendance_records
  add constraint attendance_records_method_check check (method in ('face', 'manual', 'self'));

-- ---------------------------------------------------------------- 권한
grant select, insert, update, delete on attendence.locations to authenticated;
grant select, update on attendence.self_settings to authenticated;
revoke all on attendence.locations, attendence.self_settings from anon;

-- ---------------------------------------------------------------- 정책: 교사만
drop policy if exists locations_select on attendence.locations;
create policy locations_select on attendence.locations for select to authenticated
  using ((select attendence.is_teacher()));
drop policy if exists locations_insert on attendence.locations;
create policy locations_insert on attendence.locations for insert to authenticated
  with check ((select attendence.is_teacher()));
drop policy if exists locations_update on attendence.locations;
create policy locations_update on attendence.locations for update to authenticated
  using ((select attendence.is_teacher())) with check ((select attendence.is_teacher()));
drop policy if exists locations_delete on attendence.locations;
create policy locations_delete on attendence.locations for delete to authenticated
  using ((select attendence.is_teacher()));

drop policy if exists self_settings_select on attendence.self_settings;
create policy self_settings_select on attendence.self_settings for select to authenticated
  using ((select attendence.is_teacher()));
drop policy if exists self_settings_update on attendence.self_settings;
create policy self_settings_update on attendence.self_settings for update to authenticated
  using ((select attendence.is_teacher())) with check ((select attendence.is_teacher()));

-- ================================================================ 서버 함수
-- 모두 SECURITY DEFINER: 교사 전용 표(RLS)를 거치지 않고 '정해진 만큼만' 돌려준다.

-- 로그인한 사람의 이메일(구글 로그인). 토큰 클레임에서만 읽고 auth 스키마는 건드리지 않는다.
create or replace function attendence.jwt_email() returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  claims jsonb;
begin
  begin
    claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  exception when others then
    return '';
  end;
  return lower(coalesce(claims ->> 'email', ''));
end $$;
revoke execute on function attendence.jwt_email() from public, anon;
grant execute on function attendence.jwt_email() to authenticated;

-- 셀프 출석 화면이 처음 여는 문 — 켜져 있으면 방식·장소·반 목록만 준다.
create or replace function attendence.get_self_context() returns jsonb
language plpgsql stable security definer set search_path = attendence, public as $$
declare
  s attendence.self_settings;
  v_enabled boolean := true;
  v_face boolean := true;
  v_google boolean := true;
begin
  select * into s from attendence.self_settings where id = 1;
  if s.id is not null then
    v_enabled := s.enabled;
    v_face := s.allow_link_face;
    v_google := s.allow_google_gps;
  end if;
  if not v_enabled then
    return jsonb_build_object('enabled', false);
  end if;
  return jsonb_build_object(
    'enabled', true,
    'allow_link_face', v_face,
    'allow_google_gps', v_google,
    'locations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'name', l.name, 'lat', l.lat, 'lng', l.lng, 'radius_m', l.radius_m
      ) order by l.name)
      from attendence.locations l where l.active
    ), '[]'::jsonb),
    'classes', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.created_at, c.id)
      from attendence.classes c
    ), '[]'::jsonb)
  );
end $$;
revoke execute on function attendence.get_self_context() from public;
grant execute on function attendence.get_self_context() to anon, authenticated;

-- 반 학생 목록 — 이름·번호·얼굴 등록 여부만. 얼굴 특징 벡터는 절대 넣지 않는다.
create or replace function attendence.get_self_students(p_class_id bigint) returns jsonb
language plpgsql stable security definer set search_path = attendence, public as $$
declare
  s attendence.self_settings;
  v_enabled boolean := true;
  v_email text := '';
begin
  select * into s from attendence.self_settings where id = 1;
  if s.id is not null then v_enabled := s.enabled; end if;
  if not v_enabled then
    return '[]'::jsonb;
  end if;
  begin
    v_email := attendence.jwt_email();
  exception when others then
    v_email := '';
  end;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', st.id,
      'student_no', st.student_no,
      'name', st.name,
      'has_face', st.face_descriptor is not null,
      'is_me', (v_email <> '' and st.email is not null and lower(btrim(st.email)) = v_email)
    ) order by st.student_no nulls last, st.id)
    from attendence.students st
    where st.class_id = p_class_id
  ), '[]'::jsonb);
end $$;
revoke execute on function attendence.get_self_students(bigint) from public;
grant execute on function attendence.get_self_students(bigint) to anon, authenticated;

-- 셀프 출석 기록 — 위치 반경 + (얼굴 일치 또는 구글 계정 일치)를 모두 통과해야 남는다.
create or replace function attendence.self_check_in(
  p_class_id   bigint,
  p_student_id bigint,
  p_lat        double precision,
  p_lng        double precision,
  p_descriptor float8[] default null,
  p_photo_data text default null,
  p_mode       text default 'face'
) returns jsonb
language plpgsql volatile security definer set search_path = attendence, public as $$
declare
  s attendence.self_settings;
  v_enabled boolean := true;
  v_face_ok boolean := true;
  v_google_ok boolean := true;
  st attendence.students;
  v_mode text := lower(coalesce(nullif(btrim(p_mode), ''), 'face'));
  v_email text := '';
  loc record;
  v_near_name text := null;
  v_near_d double precision := null;
  v_in_name text := null;
  v_in_d double precision := null;
  v_d double precision;
  v_vecs jsonb;
  vec jsonb;
  sumd double precision;
  bestd double precision := null;
  v_conf real := null;
  v_today date := ((now() at time zone 'Asia/Seoul'))::date;
  v_photo text := p_photo_data;
  v_id bigint;
begin
  select * into s from attendence.self_settings where id = 1;
  if s.id is not null then
    v_enabled := s.enabled;
    v_face_ok := s.allow_link_face;
    v_google_ok := s.allow_google_gps;
  end if;
  if not v_enabled then
    raise exception '셀프 출석이 꺼져 있습니다. 교사에게 문의해 주세요.';
  end if;

  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    raise exception '위치를 확인하지 못했습니다. 위치 권한을 허용한 뒤 다시 시도해 주세요.';
  end if;

  select * into st from attendence.students
   where id = p_student_id and class_id = p_class_id;
  if st.id is null then
    raise exception '학생을 찾지 못했습니다. 반과 이름을 다시 골라 주세요.';
  end if;

  -- 가장 가까운 허용 장소(안내용)와, 반경 안에서 가장 가까운 장소(통과용)를 함께 찾는다.
  for loc in select l.* from attendence.locations l where l.active loop
    v_d := 6371000 * 2 * asin(least(1, sqrt(
      power(sin(radians((loc.lat - p_lat) / 2)), 2)
      + cos(radians(p_lat)) * cos(radians(loc.lat)) * power(sin(radians((loc.lng - p_lng) / 2)), 2)
    )));
    if v_near_d is null or v_d < v_near_d then
      v_near_d := v_d; v_near_name := loc.name;
    end if;
    if v_d <= loc.radius_m and (v_in_d is null or v_d < v_in_d) then
      v_in_d := v_d; v_in_name := loc.name;
    end if;
  end loop;

  if v_in_name is null then
    if v_near_name is null then
      raise exception '등록된 출석 위치가 없습니다. 교사에게 문의해 주세요.';
    end if;
    raise exception '허용된 위치 반경 밖입니다 (가장 가까운 곳: % · %m)', v_near_name, round(v_near_d)::int;
  end if;

  if v_mode = 'google' then
    if not v_google_ok then
      raise exception '구글 로그인 셀프 출석이 꺼져 있습니다.';
    end if;
    if attendence.current_uid() is null then
      raise exception '구글 로그인 후 출석할 수 있습니다.';
    end if;
    v_email := attendence.jwt_email();
    if st.email is not null and btrim(st.email) <> '' then
      if v_email = '' or lower(btrim(st.email)) <> v_email then
        raise exception '로그인한 구글 계정이 등록된 이메일과 다릅니다. 선생님께 확인해 주세요.';
      end if;
    end if;
  elsif v_mode = 'face' then
    if not v_face_ok then
      raise exception '링크/QR 얼굴 인식 셀프 출석이 꺼져 있습니다.';
    end if;
    if p_descriptor is null or array_length(p_descriptor, 1) <> 128 then
      raise exception '얼굴 정보를 읽지 못했습니다. 카메라 앞에서 다시 시도해 주세요.';
    end if;
    if st.face_descriptor is null then
      raise exception '이 학생은 얼굴이 등록되어 있지 않습니다. 교사에게 문의해 주세요.';
    end if;
    -- 저장 형식: {"v":1,"vectors":[[…128…], …]} (예전의 128개 배열도 읽는다)
    if jsonb_typeof(st.face_descriptor) = 'array' then
      v_vecs := case when jsonb_array_length(st.face_descriptor) = 128
                     then jsonb_build_array(st.face_descriptor) else '[]'::jsonb end;
    elsif st.face_descriptor ? 'vectors' then
      v_vecs := st.face_descriptor -> 'vectors';
    else
      v_vecs := '[]'::jsonb;
    end if;
    for vec in select e.value from jsonb_array_elements(v_vecs) as e loop
      if jsonb_typeof(vec) = 'array' and jsonb_array_length(vec) = 128 then
        sumd := 0;
        for i in 1..128 loop
          sumd := sumd + power((vec ->> (i - 1))::double precision - p_descriptor[i], 2);
        end loop;
        if bestd is null or sumd < bestd then bestd := sumd; end if;
      end if;
    end loop;
    if bestd is null then
      raise exception '이 학생의 얼굴 등록 정보를 읽지 못했습니다. 교사에게 문의해 주세요.';
    end if;
    bestd := sqrt(bestd);
    if bestd > 0.55 then
      raise exception '얼굴이 일치하지 않습니다 (일치도 %). 본인 얼굴로 다시 시도해 주세요.', round((1 - least(1, bestd)) * 100)::int;
    end if;
    v_conf := greatest(0, least(1, 1 - bestd))::real;
  else
    raise exception '알 수 없는 출석 방식입니다.';
  end if;

  -- 사진은 data URL 한 장. 너무 큰 값은 무시한다(무료 저장 공간 보호).
  if v_photo is not null and length(v_photo) > 700000 then
    v_photo := null;
  end if;

  insert into attendence.attendance_records
    (class_id, student_id, attend_date, status, method, confidence, checked_at,
     location_name, lat, lng, distance_m, photo_data)
  values
    (p_class_id, p_student_id, v_today, '출석', 'self', v_conf, now(),
     v_in_name, p_lat, p_lng, round(v_in_d)::int, v_photo)
  on conflict (student_id, attend_date) do update set
    class_id      = excluded.class_id,
    status        = '출석',
    method        = 'self',
    confidence    = excluded.confidence,
    checked_at    = excluded.checked_at,
    location_name = excluded.location_name,
    lat           = excluded.lat,
    lng           = excluded.lng,
    distance_m    = excluded.distance_m,
    -- 새 사진이 없으면 앞서 저장된 사진은 그대로 둔다
    photo_data    = coalesce(excluded.photo_data, attendance_records.photo_data)
  returning id into v_id;

  return jsonb_build_object(
    'ok', true,
    'record_id', v_id,
    'student_name', st.name,
    'location_name', v_in_name,
    'distance_m', round(v_in_d)::int,
    'mode', v_mode,
    'attend_date', v_today,
    'checked_at', now()
  );
end $$;
revoke execute on function attendence.self_check_in(bigint, bigint, double precision, double precision, float8[], text, text) from public;
grant execute on function attendence.self_check_in(bigint, bigint, double precision, double precision, float8[], text, text) to anon, authenticated;

comment on function attendence.get_self_context() is
  '셀프 출석 화면용 설정·허용 장소·반 목록. 셀프 출석이 꺼져 있으면 {enabled:false} 만 돌려준다.';
comment on function attendence.get_self_students(bigint) is
  '반 학생 이름·번호·얼굴 등록 여부만 돌려준다(익명 허용). 얼굴 특징 벡터는 포함하지 않는다.';
comment on function attendence.self_check_in(bigint, bigint, double precision, double precision, float8[], text, text) is
  '위치 반경 안에서 얼굴 또는 구글 계정이 맞을 때만 출석을 남긴다. 판정은 모두 이 함수 안에서 한다.';
