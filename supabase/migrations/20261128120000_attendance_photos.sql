-- 출석 인정 순간의 사진 — 배경을 합성한 JPEG(data URL)를 출석 기록에 함께 남긴다.
-- · 얼굴 인식 자체는 브라우저 안에서 하고(특징 벡터만 저장), 사진은 교사가 켠 경우에만 찍는다.
-- · 사진은 교사 명부(attendence.teachers)에 있는 사람만 읽을 수 있다(기존 attendance_* 정책 그대로).
-- · 기록을 지우면 사진도 함께 사라진다(같은 행).

alter table attendence.attendance_records
  add column if not exists photo_data text;

comment on column attendence.attendance_records.photo_data is
  '출석 인정 순간 촬영한 사진 (data:image/jpeg;base64,… · 가로 480px · 품질 0.75). 없으면 null.';

-- 목록·통계에서는 사진 본문 없이 유무만 필요하다 (records() 가 has_photo 를 읽는다).
alter table attendence.attendance_records
  add column if not exists has_photo boolean generated always as (photo_data is not null) stored;

create index if not exists attendance_has_photo_idx
  on attendence.attendance_records (attend_date) where has_photo;
