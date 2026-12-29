-- =============================================================================
-- 정가계부 v26 · 웹 푸시(VAPID) 알림 — push_subscriptions 테이블 + RLS
-- -----------------------------------------------------------------------------
-- 대상: Supabase 프로젝트 iqkeukpwtwdftqwfoaha (https://iqkeukpwtwdftqwfoaha.supabase.co)
-- 실행: Supabase Dashboard → SQL Editor 에 이 파일 전체를 붙여넣고 1회 실행
--       (여러 번 실행해도 안전 · 기존 데이터를 지우지 않음)
--
-- 설치 순서(자세한 안내는 downloads/jeong-ledger-webpush-설치안내.md):
--   1) 이 SQL 실행
--   2) Edge Functions → Secrets 에 VAPID_PUBLIC_KEY · VAPID_PRIVATE_KEY · VAPID_SUBJECT 등록
--   3) Edge Function `send-push` 배포 + 문자 함수(sms-ingest / dynamic-api) 최신 코드 재배포
--   4) 아이폰 홈 화면 앱 → 더보기 → 기록 알림 → 푸시 알림 받기 켜기
--
-- 보안:
--   · 이 파일에는 어떤 키·비밀값도 없다.
--   · RLS: 로그인한 사용자는 "본인(user_id = auth.uid())" 구독 행만 조회·등록·수정·삭제할 수 있다.
--     같은 가구원이라도 다른 사람의 endpoint·p256dh·auth(암호화 키)는 직접 조회할 수 없다.
--   · 구독 목록 조회·발송은 Edge Function send-push 가 service_role 로만 수행한다.
-- =============================================================================

-- 1) 구독 테이블 — 기기(브라우저) 1대당 1행. endpoint 가 기기별 고유값.
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  user_agent text,
  notify_own_sms boolean not null default true,   -- 내 문자 자동 등록 알림 (기본 ON)
  notify_partner boolean not null default true,   -- 상대 등록 알림 (기본 ON)
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists push_subscriptions_household_idx on public.push_subscriptions (household_id);
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);

comment on table public.push_subscriptions is
  '정가계부 v26 — Web Push(VAPID) 기기별 구독. 앱 설정 토글로 notify_own_sms·notify_partner·enabled 를 바꾼다. 발송은 Edge Function send-push 의 service_role 만 한다.';

-- 2) updated_at 자동 갱신
create or replace function public.push_subscriptions_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists push_subscriptions_touch on public.push_subscriptions;
create trigger push_subscriptions_touch
  before update on public.push_subscriptions
  for each row execute function public.push_subscriptions_touch_updated_at();

-- 3) 권한 — anon 은 접근 불가, 로그인 사용자는 CRUD(아래 RLS 로 본인 행만), service_role 은 전체
alter table public.push_subscriptions enable row level security;

revoke all on table public.push_subscriptions from anon;
revoke all on table public.push_subscriptions from public;
grant select, insert, update, delete on table public.push_subscriptions to authenticated;
grant all on table public.push_subscriptions to service_role;

-- 4) RLS 정책 — 본인(user_id = auth.uid()) 행만. 등록 시에는 본인 가구 소속인지도 확인.
drop policy if exists push_subscriptions_select on public.push_subscriptions;
create policy push_subscriptions_select on public.push_subscriptions
  for select to authenticated
  using (user_id = auth.uid());

drop policy if exists push_subscriptions_insert on public.push_subscriptions;
create policy push_subscriptions_insert on public.push_subscriptions
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from public.household_members m
      where m.user_id = auth.uid()
        and m.household_id = push_subscriptions.household_id
    )
  );

drop policy if exists push_subscriptions_update on public.push_subscriptions;
create policy push_subscriptions_update on public.push_subscriptions
  for update to authenticated
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from public.household_members m
      where m.user_id = auth.uid()
        and m.household_id = push_subscriptions.household_id
    )
  );

drop policy if exists push_subscriptions_delete on public.push_subscriptions;
create policy push_subscriptions_delete on public.push_subscriptions
  for delete to authenticated
  using (user_id = auth.uid());

-- 확인용(선택) — 실행 결과에 테이블·정책이 보이면 성공
-- select policyname, cmd from pg_policies where tablename = 'push_subscriptions' order by policyname;
