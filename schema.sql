-- =============================================================================
-- 정가계부 (jeong-ledger) — Supabase Schema v1 (멀티유저 가구 격리)
-- -----------------------------------------------------------------------------
-- 대상: 새 Supabase 프로젝트 (project ref: iqkeukpwtwdftqwfoaha)
-- 원칙:
--   1) 모든 가계부 데이터는 household_id 로 가구(집) 단위 격리한다.
--   2) 접근 경계는 PostgreSQL RLS 다.
--      - authenticated 사용자는 자기가 속한 가구(household_members)의 행만
--        SELECT / INSERT / UPDATE / DELETE 할 수 있다 (public.is_household_member).
--      - anon 롤은 어떤 테이블에도 권한이 없다(완전 차단).
--   3) 가구 생성 · 초대 코드 참여 · 내 가구 조회는 SECURITY DEFINER RPC 로만
--      가능하다(직접 INSERT 권한을 주지 않는다).
--   4) 여러 번 실행해도 안전하도록(idempotent) 작성했다:
--      if not exists / create or replace / drop policy if exists / DO $$ ... $$.
--      기존 데이터를 삭제(drop/truncate/delete)하는 구문은 없다.
--
-- 실행 방법:
--   Supabase Dashboard > SQL Editor 에서 이 파일 전체를 1회 실행합니다.
--   (다시 실행해도 오류 없이 안전합니다.)
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0. 공용 함수 (updated_at 자동 갱신)
-- -----------------------------------------------------------------------------
create or replace function public.ledger_set_updated_at()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- 0-1. 문자 자동수신 토큰 생성 (households.ingest_token 기본값)
--   pgcrypto(extensions.gen_random_bytes) 가 있으면 24바이트(48자 hex) 난수,
--   없으면 gen_random_uuid() 두 개(64자 hex)로 대신한다. (PGlite 등 pgcrypto 없는 환경도 동작)
do $$
begin
  create schema if not exists extensions;
  create extension if not exists pgcrypto with schema extensions;
exception when others then
  raise notice 'pgcrypto 확장을 만들지 못해 gen_random_uuid 기반 토큰 생성으로 동작합니다: %', sqlerrm;
end $$;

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

-- -----------------------------------------------------------------------------
-- 1. households — 가구(함께 쓰는 가계부 단위)
-- -----------------------------------------------------------------------------
create table if not exists public.households (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(btrim(name)) between 1 and 60),
  invite_code text not null unique check (invite_code ~ '^[A-Z0-9]{6}$'),
  created_by  uuid default auth.uid() references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  -- 가구 전용 문자 수신 토큰(x-ingest-secret). 2026-12-26 추가 — 기존 DB 는 아래 18-4 블록에서 채운다.
  ingest_token text not null default public.generate_ingest_token() unique
);

comment on table public.households is '정가계부 가구(집). 가구마다 6자리 초대 코드로 최대 10명이 함께 사용한다.';
comment on column public.households.ingest_token is '가구 전용 문자 자동수신 토큰. 아이폰 단축어가 x-ingest-secret 헤더로 보내면 Edge Function sms-ingest 가 이 값으로 가구를 찾는다. rotate_ingest_token 으로 재발급하면 이전 토큰은 즉시 무효.';

-- -----------------------------------------------------------------------------
-- 2. household_members — 가구 구성원
-- -----------------------------------------------------------------------------
create table if not exists public.household_members (
  household_id uuid not null references public.households(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  display_name text not null default '멤버' check (char_length(btrim(display_name)) between 1 and 20),
  role         text not null default 'member' check (role in ('owner', 'member')),
  joined_at    timestamptz not null default now(),
  primary key (household_id, user_id)
);

create index if not exists household_members_user_idx on public.household_members (user_id);
create index if not exists household_members_household_idx on public.household_members (household_id);

-- 현재 요청자가 해당 가구의 구성원인지 검사.
-- SECURITY DEFINER 로 정의해 household_members 자체의 RLS 순환 참조를 피한다.
create or replace function public.is_household_member(p_hid uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.household_members m
    where m.household_id = p_hid
      and m.user_id = auth.uid()
  );
$$;

revoke all on function public.is_household_member(uuid) from public;
revoke all on function public.is_household_member(uuid) from anon;
grant execute on function public.is_household_member(uuid) to authenticated, service_role;

-- 6자리 초대 코드 생성 — 헷갈리는 문자(I, O, 0, 1)를 뺀 대문자+숫자 32글자.
-- 이미 쓰는 코드가 나오면 다시 뽑는다.
create or replace function public.generate_invite_code()
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  code text;
  i int;
begin
  loop
    code := '';
    for i in 1..6 loop
      code := code || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
    end loop;
    exit when not exists (select 1 from public.households h where h.invite_code = code);
  end loop;
  return code;
end;
$$;

revoke all on function public.generate_invite_code() from public;
revoke all on function public.generate_invite_code() from anon;
grant execute on function public.generate_invite_code() to service_role;

-- -----------------------------------------------------------------------------
-- 3. ledger_settings — 가구별 가계부 설정 (가구당 1행, household_id 가 PK)
--    * extra: 태그 속성·태그 리포트·보조통화·문자 자동 이동 규칙·복지카드 설정 등
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_settings (
  household_id     uuid primary key references public.households(id) on delete cascade,
  household_name   text not null default '정가계부' check (char_length(btrim(household_name)) between 1 and 60),
  month_start_day  smallint not null default 1 check (month_start_day between 1 and 28),
  week_start_dow   smallint not null default 0 check (week_start_dow between 0 and 6), -- 0=일요일 ... 6=토요일
  currency         text not null default 'KRW' check (currency ~ '^[A-Z]{3}$'),
  timezone         text not null default 'Asia/Seoul',
  extra            jsonb not null default '{}'::jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

comment on column public.ledger_settings.month_start_day is '월 시작일(1~28). 1이면 달력 월 기준, 25이면 매월 25일~다음달 24일이 한 달.';
comment on column public.ledger_settings.week_start_dow is '주 시작 요일. 0=일요일, 1=월요일 ... 6=토요일.';
comment on column public.ledger_settings.extra is '앱 확장 설정 JSON: tagMeta · tagReports · subCurrency · smsRoutes · welfareCards · webAccessCode · webAccessGate 등.';

-- -----------------------------------------------------------------------------
-- 4. ledger_books — 가계부 (공용 / 고정 / 나 / 상대 ...)
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_books (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  name         text not null check (char_length(btrim(name)) between 1 and 40),
  description  text,
  color        text not null default '#1e3655',
  sort_order   smallint not null default 0,
  is_default   boolean not null default false,
  is_active    boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create unique index if not exists ledger_books_household_name_uidx on public.ledger_books (household_id, name);
-- 가구당 기본 가계부는 최대 1개
create unique index if not exists ledger_books_one_default_uidx on public.ledger_books (household_id) where is_default;
create index if not exists ledger_books_household_idx on public.ledger_books (household_id, sort_order);

-- -----------------------------------------------------------------------------
-- 5. ledger_categories — 분류(대분류 / 소분류)
--    저축 대분류(parent_name = '저축') 아래 상조·청약·적금·연금저축은 kind = 'transfer'(화면 표시 '저축'),
--    is_savings_or_insurance = true 로 둔다. 저축 거래는 지출과 섞지 않고 따로 합산한다.
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_categories (
  id                      uuid primary key default gen_random_uuid(),
  household_id            uuid not null references public.households(id) on delete cascade,
  book_id                 uuid references public.ledger_books(id) on delete cascade, -- null = 가구의 모든 가계부 공통
  parent_name             text not null default '기타' check (char_length(btrim(parent_name)) between 1 and 40),
  name                    text not null check (char_length(btrim(name)) between 1 and 40),
  kind                    text not null default 'expense' check (kind in ('expense', 'income', 'transfer', 'both')),
  is_savings_or_insurance boolean not null default false,
  color                   text,
  icon                    text,
  sort_order              smallint not null default 0,
  is_active               boolean not null default true,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

create unique index if not exists ledger_categories_unique_name_uidx
  on public.ledger_categories (
    household_id,
    coalesce(book_id, '00000000-0000-0000-0000-000000000000'::uuid),
    parent_name,
    name
  );
create index if not exists ledger_categories_household_idx on public.ledger_categories (household_id, sort_order);
create index if not exists ledger_categories_book_idx on public.ledger_categories (book_id);

-- -----------------------------------------------------------------------------
-- 6. ledger_assets — 계좌 / 보유 자산
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_assets (
  id              uuid primary key default gen_random_uuid(),
  household_id    uuid not null references public.households(id) on delete cascade,
  name            text not null check (char_length(btrim(name)) between 1 and 60),
  asset_type      text not null default 'bank_account'
                  check (asset_type in ('bank_account', 'cash', 'savings', 'investment', 'card_settlement', 'other')),
  institution     text,
  account_masked  text,
  initial_balance numeric(14, 2) not null default 0,
  currency        text not null default 'KRW' check (currency ~ '^[A-Z]{3}$'),
  is_active       boolean not null default true,
  sort_order      smallint not null default 0,
  memo            text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create unique index if not exists ledger_assets_household_name_uidx on public.ledger_assets (household_id, name);
create index if not exists ledger_assets_household_idx on public.ledger_assets (household_id, sort_order);

comment on column public.ledger_assets.initial_balance is '기준 잔액. 현재 잔액 = initial_balance + 수입 - 지출 + 이체입금 - 이체출금(앱에서 계산).';

-- -----------------------------------------------------------------------------
-- 7. ledger_cards — 카드(실적 관리) + 즉시결제 정산판 지원 플래그
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_cards (
  id                     uuid primary key default gen_random_uuid(),
  household_id           uuid not null references public.households(id) on delete cascade,
  name                   text not null check (char_length(btrim(name)) between 1 and 60),
  issuer                 text,
  card_type              text not null default 'credit' check (card_type in ('credit', 'debit', 'prepaid', 'instant')),
  last4                  text check (last4 is null or last4 ~ '^[0-9]{4}$'),
  default_book_id        uuid references public.ledger_books(id) on delete set null,
  credit_limit           numeric(14, 2),
  monthly_target_amount  numeric(14, 2) not null default 0 check (monthly_target_amount >= 0),
  performance_start_day  smallint not null default 1 check (performance_start_day between 1 and 31),
  payment_day            smallint check (payment_day between 1 and 31),
  is_instant_settlement  boolean not null default false,
  settlement_asset_id    uuid references public.ledger_assets(id) on delete set null,
  settlement_day         smallint check (settlement_day between 1 and 31),
  color                  text not null default '#334155',
  memo                   text,
  sort_order             smallint not null default 0,
  is_active              boolean not null default true,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

create unique index if not exists ledger_cards_household_name_uidx on public.ledger_cards (household_id, name);
create index if not exists ledger_cards_household_idx on public.ledger_cards (household_id, sort_order);

-- -----------------------------------------------------------------------------
-- 8. ledger_recurring_rules — 고정 금액 관리(매월 반복)
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_recurring_rules (
  id              uuid primary key default gen_random_uuid(),
  household_id    uuid not null references public.households(id) on delete cascade,
  book_id         uuid not null references public.ledger_books(id) on delete cascade,
  name            text not null check (char_length(btrim(name)) between 1 and 80),
  kind            text not null default 'expense' check (kind in ('income', 'expense', 'transfer')),
  amount          numeric(14, 2) not null check (amount > 0),
  category_id     uuid references public.ledger_categories(id) on delete set null,
  asset_id        uuid references public.ledger_assets(id) on delete set null,
  to_asset_id     uuid references public.ledger_assets(id) on delete set null,
  card_id         uuid references public.ledger_cards(id) on delete set null,
  day_of_month    smallint not null check (day_of_month between 1 and 31),
  interval_months smallint not null default 1 check (interval_months between 1 and 24),
  start_month     date not null default date_trunc('month', now())::date
                  check (start_month = date_trunc('month', start_month)::date),
  end_month       date check (end_month is null or (end_month = date_trunc('month', end_month)::date and end_month >= start_month)),
  auto_post       boolean not null default false,
  tags            text[] not null default '{}',
  memo            text,
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists ledger_recurring_rules_household_idx on public.ledger_recurring_rules (household_id);
create index if not exists ledger_recurring_rules_book_idx on public.ledger_recurring_rules (book_id);

-- -----------------------------------------------------------------------------
-- 9. ledger_import_batches — Excel 이관/복원 배치(롤백 단위)
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_import_batches (
  id             uuid primary key default gen_random_uuid(),
  household_id   uuid not null references public.households(id) on delete cascade,
  file_name      text not null,
  source         text not null default 'other'
                 check (source in ('couple_ledger_backup', 'hansseu_excel', 'other')),
  row_count      integer not null default 0 check (row_count >= 0),
  inserted_count integer not null default 0 check (inserted_count >= 0),
  skipped_count  integer not null default 0 check (skipped_count >= 0),
  error_count    integer not null default 0 check (error_count >= 0),
  status         text not null default 'completed'
                 check (status in ('preview', 'committing', 'completed', 'failed', 'rolled_back')),
  options        jsonb not null default '{}'::jsonb,
  error_summary  jsonb not null default '[]'::jsonb,
  created_by     uuid default auth.uid() references auth.users(id) on delete set null,
  created_at     timestamptz not null default now(),
  rolled_back_at timestamptz
);
create index if not exists ledger_import_batches_household_idx on public.ledger_import_batches (household_id, created_at desc);

-- -----------------------------------------------------------------------------
-- 10. ledger_transactions — 거래 내역 (수입 / 지출 / 저축)
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_transactions (
  id                    uuid primary key default gen_random_uuid(),
  household_id          uuid not null references public.households(id) on delete cascade,
  book_id               uuid not null references public.ledger_books(id) on delete restrict,
  txn_date              date not null,
  txn_time              time,
  kind                  text not null check (kind in ('income', 'expense', 'transfer')),
  amount                numeric(14, 2) not null check (amount > 0),
  category_id           uuid references public.ledger_categories(id) on delete set null,
  asset_id              uuid references public.ledger_assets(id) on delete set null,
  to_asset_id           uuid references public.ledger_assets(id) on delete set null,
  card_id               uuid references public.ledger_cards(id) on delete set null,
  merchant              text,
  memo                  text,
  tags                  text[] not null default '{}',
  is_instant_settlement boolean not null default false,
  settlement_status     text not null default 'none' check (settlement_status in ('none', 'unsettled', 'settled')),
  settled_date          date,
  recurring_rule_id     uuid references public.ledger_recurring_rules(id) on delete set null,
  source                text not null default 'manual' check (source in ('manual', 'sms', 'excel_import', 'recurring')),
  ingest_hash           text,
  raw_sms               text,
  import_batch_id       uuid references public.ledger_import_batches(id) on delete set null,
  installment_label     text,
  sub_currency          text,
  sub_rate              numeric(14, 4),
  sub_amount            numeric(14, 4),
  registrant            text,
  created_by            uuid default auth.uid() references auth.users(id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint ledger_transactions_transfer_target_chk
    check (kind <> 'transfer' or to_asset_id is null or asset_id is null or to_asset_id <> asset_id),
  constraint ledger_transactions_settlement_flag_chk
    check (
      (is_instant_settlement and settlement_status in ('unsettled', 'settled'))
      or (not is_instant_settlement and settlement_status = 'none')
    ),
  constraint ledger_transactions_settled_date_chk
    check (settlement_status <> 'settled' or settled_date is not null)
);

create unique index if not exists ledger_transactions_ingest_hash_uidx
  on public.ledger_transactions (household_id, ingest_hash) where ingest_hash is not null;
create index if not exists ledger_transactions_household_date_idx
  on public.ledger_transactions (household_id, txn_date desc, txn_time desc nulls last);
create index if not exists ledger_transactions_book_date_idx
  on public.ledger_transactions (book_id, txn_date desc, txn_time desc nulls last);
create index if not exists ledger_transactions_category_idx on public.ledger_transactions (category_id);
create index if not exists ledger_transactions_card_idx on public.ledger_transactions (card_id) where card_id is not null;
create index if not exists ledger_transactions_tags_gin_idx on public.ledger_transactions using gin (tags);
create index if not exists ledger_transactions_settlement_idx
  on public.ledger_transactions (card_id, settlement_status) where is_instant_settlement;
create index if not exists ledger_transactions_import_batch_idx
  on public.ledger_transactions (import_batch_id) where import_batch_id is not null;

-- -----------------------------------------------------------------------------
-- 11. ledger_budgets — 월 예산 (book/category null = 가구 전체 범위)
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_budgets (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  book_id      uuid references public.ledger_books(id) on delete cascade,
  category_id  uuid references public.ledger_categories(id) on delete cascade,
  budget_month date not null check (budget_month = date_trunc('month', budget_month)::date),
  amount       numeric(14, 2) not null check (amount >= 0),
  memo         text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create unique index if not exists ledger_budgets_unique_scope_uidx
  on public.ledger_budgets (
    household_id,
    budget_month,
    coalesce(book_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(category_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );
create index if not exists ledger_budgets_household_idx on public.ledger_budgets (household_id, budget_month);

-- -----------------------------------------------------------------------------
-- 12. ledger_sms_rules — 문자 인식 규칙
--     rule_type = 'exclude' : pattern 이 포함/일치하면 그 문자는 인식하지 않음
--     rule_type = 'replace' : pattern 을 replacement 로 치환한 뒤 파싱
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_sms_rules (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  name         text not null default '' check (char_length(name) <= 80),
  rule_type    text not null check (rule_type in ('exclude', 'replace')),
  match_mode   text not null default 'contains' check (match_mode in ('contains', 'regex', 'prefix')),
  pattern      text not null check (char_length(pattern) between 1 and 200),
  replacement  text not null default '' check (char_length(replacement) <= 200),
  target_field text not null default 'raw' check (target_field in ('raw', 'merchant', 'memo')),
  priority     smallint not null default 100,
  is_active    boolean not null default true,
  note         text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists ledger_sms_rules_active_idx
  on public.ledger_sms_rules (household_id, is_active, priority, created_at);

-- -----------------------------------------------------------------------------
-- 13. ledger_todos / ledger_memos — 할 일 / 공유 메모
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_todos (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  book_id      uuid references public.ledger_books(id) on delete set null,
  title        text not null check (char_length(btrim(title)) between 1 and 120),
  due_date     date,
  priority     smallint not null default 2 check (priority between 1 and 3),
  is_done      boolean not null default false,
  done_at      timestamptz,
  tags         text[] not null default '{}',
  memo         text,
  created_by   uuid default auth.uid() references auth.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists ledger_todos_household_idx on public.ledger_todos (household_id, is_done, due_date);

create table if not exists public.ledger_memos (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  book_id      uuid references public.ledger_books(id) on delete set null,
  title        text check (title is null or char_length(title) <= 120),
  body         text not null default '',
  is_pinned    boolean not null default false,
  color        text,
  tags         text[] not null default '{}',
  created_by   uuid default auth.uid() references auth.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists ledger_memos_household_idx on public.ledger_memos (household_id, is_pinned desc, created_at desc);

-- -----------------------------------------------------------------------------
-- 14. ledger_ingest_logs — 문자 자동 인식 처리 기록 (앱은 읽기만, 쓰기는 service_role)
-- -----------------------------------------------------------------------------
create table if not exists public.ledger_ingest_logs (
  id              uuid primary key default gen_random_uuid(),
  household_id    uuid not null references public.households(id) on delete cascade,
  received_at     timestamptz not null default now(),
  sender          text,
  raw_text        text not null,
  ingest_hash     text,
  status          text not null check (status in ('inserted', 'duplicate', 'excluded', 'parse_failed', 'canceled', 'error')),
  message         text,
  matched_rule_id uuid references public.ledger_sms_rules(id) on delete set null,
  transaction_id  uuid references public.ledger_transactions(id) on delete set null,
  parsed          jsonb,
  created_at      timestamptz not null default now()
);
create index if not exists ledger_ingest_logs_household_idx on public.ledger_ingest_logs (household_id, created_at desc);
create index if not exists ledger_ingest_logs_hash_idx on public.ledger_ingest_logs (ingest_hash);

-- -----------------------------------------------------------------------------
-- 15. updated_at 트리거 일괄 부착
-- -----------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array[
    'ledger_settings', 'ledger_books', 'ledger_categories', 'ledger_assets', 'ledger_cards',
    'ledger_recurring_rules', 'ledger_transactions', 'ledger_budgets', 'ledger_sms_rules',
    'ledger_todos', 'ledger_memos'
  ]
  loop
    execute format('drop trigger if exists trg_%1$s_updated_at on public.%1$I', t);
    execute format(
      'create trigger trg_%1$s_updated_at before update on public.%1$I
       for each row execute function public.ledger_set_updated_at()', t);
  end loop;
end $$;

-- =============================================================================
-- 16. 권한(GRANT) — anon 완전 차단, authenticated 는 RLS 와 함께만
-- =============================================================================
revoke all on table
  public.households,
  public.household_members,
  public.ledger_settings,
  public.ledger_books,
  public.ledger_categories,
  public.ledger_assets,
  public.ledger_cards,
  public.ledger_recurring_rules,
  public.ledger_import_batches,
  public.ledger_transactions,
  public.ledger_budgets,
  public.ledger_sms_rules,
  public.ledger_todos,
  public.ledger_memos,
  public.ledger_ingest_logs
from anon;

revoke all on table
  public.households,
  public.household_members,
  public.ledger_settings,
  public.ledger_books,
  public.ledger_categories,
  public.ledger_assets,
  public.ledger_cards,
  public.ledger_recurring_rules,
  public.ledger_import_batches,
  public.ledger_transactions,
  public.ledger_budgets,
  public.ledger_sms_rules,
  public.ledger_todos,
  public.ledger_memos,
  public.ledger_ingest_logs
from authenticated;

-- 가구 이름 변경은 구성원 누구나(RLS), 가구 생성·삭제는 RPC 전용
grant select, update on table public.households to authenticated;
-- 구성원: 조회 + 내 닉네임 수정 + 스스로 나가기만(추가는 join RPC 전용)
grant select, update, delete on table public.household_members to authenticated;

grant select, insert, update, delete on table
  public.ledger_settings,
  public.ledger_books,
  public.ledger_categories,
  public.ledger_assets,
  public.ledger_cards,
  public.ledger_recurring_rules,
  public.ledger_import_batches,
  public.ledger_transactions,
  public.ledger_budgets,
  public.ledger_sms_rules,
  public.ledger_todos,
  public.ledger_memos
to authenticated;

-- 처리 로그는 구성원도 조회만 가능
grant select on table public.ledger_ingest_logs to authenticated;

-- service_role(관리 작업·Edge Function)은 RLS 우회 + 전체 권한
grant all on table
  public.households,
  public.household_members,
  public.ledger_settings,
  public.ledger_books,
  public.ledger_categories,
  public.ledger_assets,
  public.ledger_cards,
  public.ledger_recurring_rules,
  public.ledger_import_batches,
  public.ledger_transactions,
  public.ledger_budgets,
  public.ledger_sms_rules,
  public.ledger_todos,
  public.ledger_memos,
  public.ledger_ingest_logs
to service_role;

-- =============================================================================
-- 17. RLS 활성화 + 정책 — 모든 테이블이 "내가 속한 가구"로만 제한된다
-- =============================================================================
alter table public.households             enable row level security;
alter table public.household_members      enable row level security;
alter table public.ledger_settings        enable row level security;
alter table public.ledger_books           enable row level security;
alter table public.ledger_categories      enable row level security;
alter table public.ledger_assets          enable row level security;
alter table public.ledger_cards           enable row level security;
alter table public.ledger_recurring_rules enable row level security;
alter table public.ledger_import_batches  enable row level security;
alter table public.ledger_transactions    enable row level security;
alter table public.ledger_budgets         enable row level security;
alter table public.ledger_sms_rules       enable row level security;
alter table public.ledger_todos           enable row level security;
alter table public.ledger_memos           enable row level security;
alter table public.ledger_ingest_logs     enable row level security;

-- 17-1. households: 구성원만 조회·이름 변경 (생성/삭제 정책 없음 = RPC 전용)
drop policy if exists households_select on public.households;
create policy households_select on public.households
  for select to authenticated
  using (public.is_household_member(id));

drop policy if exists households_update on public.households;
create policy households_update on public.households
  for update to authenticated
  using (public.is_household_member(id))
  with check (public.is_household_member(id));

-- 17-2. household_members: 같은 가구 구성원 목록은 조회 가능,
--       수정·삭제는 본인 행만 (추가는 join_household_by_code RPC 전용)
drop policy if exists household_members_select on public.household_members;
create policy household_members_select on public.household_members
  for select to authenticated
  using (public.is_household_member(household_id));

drop policy if exists household_members_update on public.household_members;
create policy household_members_update on public.household_members
  for update to authenticated
  using (public.is_household_member(household_id) and user_id = auth.uid())
  with check (public.is_household_member(household_id) and user_id = auth.uid());

drop policy if exists household_members_delete on public.household_members;
create policy household_members_delete on public.household_members
  for delete to authenticated
  using (public.is_household_member(household_id) and user_id = auth.uid());

-- 17-3. 가계부 데이터 테이블 공통: 내가 속한 가구의 행만 전체 CRUD
do $$
declare
  t text;
begin
  foreach t in array array[
    'ledger_settings', 'ledger_books', 'ledger_categories', 'ledger_assets', 'ledger_cards',
    'ledger_recurring_rules', 'ledger_import_batches', 'ledger_transactions', 'ledger_budgets',
    'ledger_sms_rules', 'ledger_todos', 'ledger_memos'
  ]
  loop
    execute format('drop policy if exists %1$I on public.%2$I', t || '_household_all', t);
    execute format(
      'create policy %1$I on public.%2$I
         for all to authenticated
         using (public.is_household_member(household_id))
         with check (public.is_household_member(household_id))', t || '_household_all', t);
  end loop;
end $$;

-- 17-4. ledger_ingest_logs: 구성원은 SELECT 만
drop policy if exists ledger_ingest_logs_select on public.ledger_ingest_logs;
create policy ledger_ingest_logs_select on public.ledger_ingest_logs
  for select to authenticated
  using (public.is_household_member(household_id));

-- =============================================================================
-- 18. RPC — 가구 만들기 / 초대 코드로 참여 / 내 가구 조회
--     모두 SECURITY DEFINER + authenticated 에게만 실행 권한.
--     (이메일 없이도 동작: auth.uid() + 표시 이름(닉네임)만 사용)
-- =============================================================================

-- 18-1. 내 가구 조회 — 가구 정보 + 초대 코드 + 구성원 목록 (없으면 null)
create or replace function public.get_my_household()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with mine as (
    select m.household_id, m.role
    from public.household_members m
    where m.user_id = auth.uid()
    order by m.joined_at asc
    limit 1
  )
  select jsonb_build_object(
    'id', h.id,
    'name', h.name,
    'invite_code', h.invite_code,
    'role', mine.role,
    'created_at', h.created_at,
    'members', coalesce((
      select jsonb_agg(jsonb_build_object(
        'user_id', m.user_id,
        'display_name', m.display_name,
        'role', m.role,
        'joined_at', m.joined_at
      ) order by m.joined_at asc)
      from public.household_members m
      where m.household_id = h.id
    ), '[]'::jsonb)
  )
  from mine
  join public.households h on h.id = mine.household_id;
$$;

-- 18-2. 새 가구 만들기 — 가구 + 6자리 초대 코드 + 만든 사람(owner) + 기본 가계부 4개 + 분류 + 설정
create or replace function public.create_household(p_name text, p_display_name text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid      uuid := auth.uid();
  v_name     text := btrim(coalesce(p_name, ''));
  v_display  text := btrim(coalesce(p_display_name, ''));
  v_hid      uuid;
  v_code     text;
  v_attempt  int := 0;
  b_shared   uuid := gen_random_uuid();
  b_fixed    uuid := gen_random_uuid();
  b_me       uuid := gen_random_uuid();
  b_partner  uuid := gen_random_uuid();
begin
  if v_uid is null then
    raise exception '로그인이 필요합니다.';
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 60 then
    raise exception '가계부 이름은 1~60자로 입력해 주세요.';
  end if;
  if v_display = '' then v_display := '멤버'; end if;
  if char_length(v_display) > 20 then v_display := left(v_display, 20); end if;

  if exists (select 1 from public.household_members m where m.user_id = v_uid) then
    raise exception '이미 참여 중인 가계부가 있습니다.';
  end if;

  loop
    v_attempt := v_attempt + 1;
    v_code := public.generate_invite_code();
    begin
      insert into public.households (name, invite_code, created_by)
      values (v_name, v_code, v_uid)
      returning id into v_hid;
      exit;
    exception when unique_violation then
      if v_attempt >= 10 then raise; end if;
    end;
  end loop;

  insert into public.household_members (household_id, user_id, display_name, role)
  values (v_hid, v_uid, v_display, 'owner');

  -- 기본 가계부 4개: 공용 · 고정 · 나 · 상대
  insert into public.ledger_books (id, household_id, name, description, color, sort_order, is_default) values
    (b_shared,  v_hid, '공용', '함께 쓰는 공용 생활비 가계부', '#1e3655', 1, true),
    (b_fixed,   v_hid, '고정', '매월 반복되는 고정비·보험·저축', '#b45309', 2, false),
    (b_me,      v_hid, '나',   '내 개인 가계부',                '#0e8f7e', 3, false),
    (b_partner, v_hid, '상대', '상대방 개인 가계부',            '#6d4bd8', 4, false);

  -- 기본 분류 (가구의 모든 가계부 공통, book_id = null)
  insert into public.ledger_categories (household_id, parent_name, name, kind, is_savings_or_insurance, sort_order) values
    -- 수입
    (v_hid, '수입', '급여',       'income', false, 10),
    (v_hid, '수입', '상여금',     'income', false, 11),
    (v_hid, '수입', '부수입',     'income', false, 12),
    (v_hid, '수입', '금융수익',   'income', false, 13),
    (v_hid, '수입', '기타수입',   'income', false, 14),
    -- 식비
    (v_hid, '식비', '마트·장보기', 'expense', false, 20),
    (v_hid, '식비', '외식',        'expense', false, 21),
    (v_hid, '식비', '배달·간편식', 'expense', false, 22),
    (v_hid, '식비', '카페·간식',   'expense', false, 23),
    -- 생활
    (v_hid, '생활', '통신비',      'expense', false, 30),
    (v_hid, '생활', '공과금',      'expense', false, 31),
    (v_hid, '생활', '생필품',      'expense', false, 32),
    (v_hid, '생활', '정수기·렌탈', 'expense', false, 33),
    (v_hid, '생활', '구독서비스',  'expense', false, 34),
    -- 주거
    (v_hid, '주거', '월세',          'expense', false, 40),
    (v_hid, '주거', '관리비',        'expense', false, 41),
    (v_hid, '주거', '수리·인테리어', 'expense', false, 42),
    -- 교통
    (v_hid, '교통', '주유',       'expense', false, 50),
    (v_hid, '교통', '대중교통',   'expense', false, 51),
    (v_hid, '교통', '택시',       'expense', false, 52),
    (v_hid, '교통', '자동차유지', 'expense', false, 53),
    -- 육아
    (v_hid, '육아', '기저귀·분유', 'expense', false, 60),
    (v_hid, '육아', '아동용품',    'expense', false, 61),
    (v_hid, '육아', '병원·접종',   'expense', false, 62),
    (v_hid, '육아', '교육·놀이',   'expense', false, 63),
    -- 의료·건강
    (v_hid, '의료·건강', '병원',         'expense', false, 70),
    (v_hid, '의료·건강', '약국',         'expense', false, 71),
    (v_hid, '의료·건강', '건강기능식품', 'expense', false, 72),
    -- 문화·여가
    (v_hid, '문화·여가', '구독·OTT', 'expense', false, 80),
    (v_hid, '문화·여가', '여행',     'expense', false, 81),
    (v_hid, '문화·여가', '취미',     'expense', false, 82),
    -- 의류·미용
    (v_hid, '의류·미용', '의류', 'expense', false, 90),
    (v_hid, '의류·미용', '미용', 'expense', false, 91),
    -- 경조사
    (v_hid, '경조사', '축의·조의', 'expense', false, 100),
    (v_hid, '경조사', '선물',      'expense', false, 101),
    -- 보험
    (v_hid, '보험', '종신보험',      'expense', true,  110),
    (v_hid, '보험', '실손·건강보험', 'expense', false, 111),
    (v_hid, '보험', '자동차보험',    'expense', false, 112),
    -- 저축 (화면 표시 '저축' — DB kind='transfer', is_savings_or_insurance=true)
    (v_hid, '저축', '상조',     'transfer', true, 119),
    (v_hid, '저축', '적금',     'transfer', true, 120),
    (v_hid, '저축', '청약',     'transfer', true, 121),
    (v_hid, '저축', '연금저축', 'transfer', true, 122),
    -- 세금·공과
    (v_hid, '세금·공과', '세금',        'expense', false, 130),
    (v_hid, '세금·공과', '벌금·과태료', 'expense', false, 131),
    -- 기타
    (v_hid, '기타', '기타지출', 'expense', false, 140);

  -- 기본 설정 1행
  insert into public.ledger_settings (household_id, household_name, month_start_day, week_start_dow, currency)
  values (v_hid, v_name, 1, 0, 'KRW');

  -- 문자 규칙은 기본으로 만들지 않는다(가구마다 필요한 규칙만 앱의 더보기 → 문자 인식 규칙에서 추가).
  return public.get_my_household();
end;
$$;

-- 18-3. 초대 코드로 참여하기 — 코드 정규화(공백 제거·대문자), 최대 10명, 이미 참여했으면 그대로 반환
create or replace function public.join_household_by_code(p_code text, p_display_name text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid     uuid := auth.uid();
  v_code    text := upper(regexp_replace(coalesce(p_code, ''), '\s+', '', 'g'));
  v_display text := btrim(coalesce(p_display_name, ''));
  v_hid     uuid;
  v_existing uuid;
  v_count   int;
begin
  if v_uid is null then
    raise exception '로그인이 필요합니다.';
  end if;
  if v_code = '' then
    raise exception '초대 코드를 입력해 주세요.';
  end if;

  select h.id into v_hid from public.households h where h.invite_code = v_code;
  if v_hid is null then
    raise exception '초대 코드를 찾을 수 없습니다. 코드를 다시 확인해 주세요.';
  end if;

  -- 이미 이 가구 구성원이면 그대로 반환 (멱등)
  if exists (select 1 from public.household_members m where m.household_id = v_hid and m.user_id = v_uid) then
    return public.get_my_household();
  end if;

  select m.household_id into v_existing from public.household_members m where m.user_id = v_uid limit 1;
  if v_existing is not null then
    raise exception '이미 다른 가계부에 참여 중입니다. 한 계정은 가계부 하나에만 참여할 수 있어요.';
  end if;

  -- 정원 확인은 가구 행을 잠가 동시 참여를 직렬화한다
  perform 1 from public.households h where h.id = v_hid for update;
  select count(*) into v_count from public.household_members m where m.household_id = v_hid;
  if v_count >= 10 then
    raise exception '이 가계부는 이미 정원(10명)이 가득 찼습니다.';
  end if;

  if v_display = '' then v_display := '멤버'; end if;
  if char_length(v_display) > 20 then v_display := left(v_display, 20); end if;

  insert into public.household_members (household_id, user_id, display_name, role)
  values (v_hid, v_uid, v_display, 'member');

  return public.get_my_household();
end;
$$;

revoke all on function public.get_my_household() from public;
revoke all on function public.get_my_household() from anon;
grant execute on function public.get_my_household() to authenticated, service_role;

revoke all on function public.create_household(text, text) from public;
revoke all on function public.create_household(text, text) from anon;
grant execute on function public.create_household(text, text) to authenticated, service_role;

revoke all on function public.join_household_by_code(text, text) from public;
revoke all on function public.join_household_by_code(text, text) from anon;
grant execute on function public.join_household_by_code(text, text) to authenticated, service_role;

-- =============================================================================
-- 18-4. 문자 자동수신 토큰 (2026-12-26 추가)
--   * households.ingest_token — 가구마다 하나뿐인 개인 토큰. Edge Function sms-ingest 가
--     요청 헤더 x-ingest-secret 값으로 가구를 찾는다(service_role 로 households 조회).
--   * 기존 설치(이미 households 가 있는 DB)에서도 이 블록이 컬럼·백필·제약을 채운다.
--     idempotent: if not exists / where ingest_token is null / create or replace.
-- =============================================================================
alter table public.households add column if not exists ingest_token text;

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

-- 18-4-1. 내 가구의 문자 수신 토큰 조회 (로그인한 구성원 누구나 — 자기 가구 토큰만)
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

-- 18-4-2. 토큰 재발급 — 로그인한 구성원(owner/member)이 자기 가구 토큰을 새 난수로 교체하고 새 값을 반환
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

-- =============================================================================
-- 19. Supabase Realtime(postgres_changes) 활성화 — 멱등(idempotent)
--     * Realtime 이벤트도 RLS 를 따른다(구성원은 자기 가구 행만 수신).
--     * SQL Editor(postgres 롤)에서 파일 전체를 실행하면 이 블록도 함께 처리된다.
-- =============================================================================
do $$
declare
  t text;
  has_pub boolean;
begin
  select exists (select 1 from pg_publication where pubname = 'supabase_realtime') into has_pub;
  if not has_pub then
    begin
      create publication supabase_realtime;
    exception
      when insufficient_privilege or feature_not_supported then
        raise notice 'supabase_realtime publication 을 만들 수 없어 Realtime 활성화를 건너뜁니다.';
        return;
    end;
  end if;
  foreach t in array array[
    'households', 'household_members',
    'ledger_settings', 'ledger_books', 'ledger_categories', 'ledger_assets', 'ledger_cards',
    'ledger_recurring_rules', 'ledger_import_batches', 'ledger_transactions', 'ledger_budgets',
    'ledger_sms_rules', 'ledger_todos', 'ledger_memos', 'ledger_ingest_logs'
  ]
  loop
    if exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      continue;
    end if;
    execute format('alter publication supabase_realtime add table public.%I', t);
  end loop;
end $$;

-- =============================================================================
-- 끝. 설계 메모
--   * 수입(income) · 지출(expense) · 저축(transfer)은 각각 따로 합산해 표시한다.
--     저축 대분류(상조·적금·청약·연금저축)는 kind='transfer' · is_savings_or_insurance=true.
--   * 가구 격리는 household_id + RLS(is_household_member)로만 이뤄진다.
--     클라이언트는 항상 household_id=eq.<내 가구> 로 조회·저장하고, RLS가 2차 방어한다.
--   * 한 계정은 가구 하나에만 참여한다(join RPC 가 중복 참여를 막는다).
--   * SMS 중복 방지: ingest_hash = SHA-256(정규화 원문), (household_id, ingest_hash) unique.
--   * Excel 이관 롤백: transactions.import_batch_id -> ledger_import_batches.id.
-- =============================================================================
