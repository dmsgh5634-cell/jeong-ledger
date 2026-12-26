-- =============================================================================
-- 정가계부 마이그레이션 · 2026-12-26
--   가구별 개인 문자 수신 토큰(households.ingest_token) + 내 토큰 조회/재발급 RPC
-- -----------------------------------------------------------------------------
-- 대상: Supabase 프로젝트 iqkeukpwtwdftqwfoaha (https://iqkeukpwtwdftqwfoaha.supabase.co)
-- 실행: Supabase Dashboard → SQL Editor 에 이 파일 전체를 붙여넣고 1회 실행
--       (여러 번 실행해도 안전 · 기존 데이터를 지우지 않음)
--
-- 실행 순서:
--   1) 이 파일을 SQL Editor 에서 실행
--   2) Edge Function `sms-ingest` 배포 (Verify JWT OFF)
--   3) 앱 → 더보기 → 문자 인식 규칙 → [내 자동문자 토큰] 에서 토큰 보기/복사
--      → 아이폰 단축어 헤더 x-ingest-secret 에 붙여넣기
-- =============================================================================

-- 0) pgcrypto (24바이트 난수 토큰용). 프로젝트에 이미 있으면 그대로 둔다.
do $$
begin
  create schema if not exists extensions;
  create extension if not exists pgcrypto with schema extensions;
exception when others then
  raise notice 'pgcrypto 확장을 만들지 못해 기본 gen_random_uuid 기반 토큰 생성으로 동작합니다: %', sqlerrm;
end $$;

-- 1) 토큰 생성 함수 — 24바이트(48자 hex) 난수. pgcrypto 가 없으면 UUID 2개(64자 hex)로 대체.
create or replace function public.generate_ingest_token()
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
begin
  begin
    return encode(extensions.gen_random_bytes(24), 'hex');
  exception when others then
    return replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  end;
end;
$$;

revoke all on function public.generate_ingest_token() from public;
revoke all on function public.generate_ingest_token() from anon;
grant execute on function public.generate_ingest_token() to authenticated, service_role;

-- 2) households.ingest_token — 가구 전용 문자 수신 토큰 (x-ingest-secret 헤더 값)
alter table public.households add column if not exists ingest_token text;

-- 기존 가구 모두에 토큰 발급 (아직 없는 행만)
update public.households
   set ingest_token = public.generate_ingest_token()
 where ingest_token is null;

alter table public.households alter column ingest_token set default public.generate_ingest_token();
alter table public.households alter column ingest_token set not null;

-- unique 제약(이미 있으면 건너뜀) — households.ingest_token text unique
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.households'::regclass
      and contype = 'u'
      and conname = 'households_ingest_token_key'
  ) then
    alter table public.households add constraint households_ingest_token_key unique (ingest_token);
  end if;
end $$;

comment on column public.households.ingest_token is '가구 전용 문자 자동수신 토큰. 아이폰 단축어가 x-ingest-secret 헤더로 보내면 Edge Function sms-ingest 가 이 값으로 가구를 찾는다. rotate_ingest_token 으로 재발급하면 이전 토큰은 즉시 무효.';

-- 3) 내 가구의 문자 수신 토큰 조회 (로그인한 구성원 누구나 — 자기 가구 토큰만)
create or replace function public.get_my_ingest_token()
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select h.ingest_token
  from public.household_members m
  join public.households h on h.id = m.household_id
  where m.user_id = auth.uid()
  order by m.joined_at asc
  limit 1;
$$;

revoke all on function public.get_my_ingest_token() from public;
revoke all on function public.get_my_ingest_token() from anon;
grant execute on function public.get_my_ingest_token() to authenticated, service_role;

-- 4) 토큰 재발급 — 로그인한 구성원(owner/member)이 자기 가구 토큰을 새 난수로 교체하고 새 값을 반환
create or replace function public.rotate_ingest_token()
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid   uuid := auth.uid();
  v_hid   uuid;
  v_token text;
  v_try   int := 0;
begin
  if v_uid is null then
    raise exception '로그인이 필요합니다.';
  end if;
  select m.household_id into v_hid
    from public.household_members m
   where m.user_id = v_uid
   order by m.joined_at asc
   limit 1;
  if v_hid is null then
    raise exception '가구 정보를 찾을 수 없습니다. 가계부를 먼저 만들거나 초대 코드로 참여해 주세요.';
  end if;
  loop
    v_try := v_try + 1;
    v_token := public.generate_ingest_token();
    exit when not exists (select 1 from public.households h where h.ingest_token = v_token);
    if v_try >= 10 then
      raise exception '토큰을 만들지 못했습니다. 다시 시도해 주세요.';
    end if;
  end loop;
  update public.households set ingest_token = v_token where id = v_hid;
  return v_token;
end;
$$;

revoke all on function public.rotate_ingest_token() from public;
revoke all on function public.rotate_ingest_token() from anon;
grant execute on function public.rotate_ingest_token() to authenticated, service_role;
