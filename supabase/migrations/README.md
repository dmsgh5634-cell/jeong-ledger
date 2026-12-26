# Supabase 마이그레이션

이미 `schema.sql` 로 만든 정가계부 DB(`iqkeukpwtwdftqwfoaha`)에 나중에 붙인 변경입니다.
**Supabase Dashboard → SQL Editor** 에 아래 파일을 **한 파일씩, 위에서 아래 순서로** 붙여넣고 실행합니다.
모두 여러 번 실행해도 안전합니다(기존 데이터 삭제 없음).

| 순서 | 파일 | 내용 |
| --- | --- | --- |
| 1 | [`20261226_sms_ingest.sql`](20261226_sms_ingest.sql) | 가구별 개인 문자 수신 토큰 `households.ingest_token` + `get_my_ingest_token()` · `rotate_ingest_token()` RPC |

> 새로 설치하는 경우에는 `schema.sql` 전체에 이 내용이 이미 들어 있어 따로 실행하지 않아도 됩니다.

## 20261226 — 문자 자동 수신 토큰 (`dynamic-api` / 소스 `sms-ingest`)

실행 후 해야 할 일:

1. Edge Function `dynamic-api` 배포 — **Verify JWT OFF** (소스 파일은 `supabase/functions/sms-ingest/index.ts` 그대로, 대시보드 함수 이름만 `dynamic-api`)
   - 대시보드: **Edge Functions → Deploy a new function → Via Editor**, 이름 `dynamic-api`,
     [`../functions/sms-ingest/index.ts`](../functions/sms-ingest/index.ts) 전체를 붙여넣고
     **Verify JWT** 를 끈 뒤 **Deploy**.
   - CLI(폴더 이름 그대로 배포됨): `supabase functions deploy sms-ingest --no-verify-jwt`
2. 앱 → **더보기 → 문자 인식 규칙** 맨 위 **`내 자동문자 토큰`** 에서 `토큰 보기` → `토큰 복사`.
   같은 카드의 `주소 복사`(endpoint URL) · `공개키 복사`(`apikey`)와 함께 아이폰 단축어에 붙여넣습니다.

### 최소 SQL (한 번만 실행)

```sql
-- 1) 24바이트 난수 토큰 생성 함수 (pgcrypto 가 있으면 gen_random_bytes, 없으면 UUID 2개)
do $$ begin
  create schema if not exists extensions;
  create extension if not exists pgcrypto with schema extensions;
exception when others then null; end $$;

create or replace function public.generate_ingest_token()
returns text language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  begin
    return encode(extensions.gen_random_bytes(24), 'hex');
  exception when others then
    return replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  end;
end; $$;

-- 2) households.ingest_token 컬럼 + 기존 가구 백필 + unique
alter table public.households add column if not exists ingest_token text;
update public.households set ingest_token = public.generate_ingest_token() where ingest_token is null;
alter table public.households alter column ingest_token set default public.generate_ingest_token();
alter table public.households alter column ingest_token set not null;
do $$ begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.households'::regclass and conname = 'households_ingest_token_key') then
    alter table public.households add constraint households_ingest_token_key unique (ingest_token);
  end if;
end $$;

-- 3) 내 토큰 조회 RPC
create or replace function public.get_my_ingest_token()
returns text language sql stable security definer set search_path = public, pg_temp as $$
  select h.ingest_token
  from public.household_members m
  join public.households h on h.id = m.household_id
  where m.user_id = auth.uid()
  order by m.joined_at asc
  limit 1;
$$;

-- 4) 내 토큰 재발급 RPC
create or replace function public.rotate_ingest_token()
returns text language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid(); v_hid uuid; v_token text; v_try int := 0;
begin
  if v_uid is null then raise exception '로그인이 필요합니다.'; end if;
  select m.household_id into v_hid from public.household_members m
   where m.user_id = v_uid order by m.joined_at asc limit 1;
  if v_hid is null then raise exception '가구 정보를 찾을 수 없습니다.'; end if;
  loop
    v_try := v_try + 1;
    v_token := public.generate_ingest_token();
    exit when not exists (select 1 from public.households h where h.ingest_token = v_token);
    if v_try >= 10 then raise exception '토큰을 만들지 못했습니다. 다시 시도해 주세요.'; end if;
  end loop;
  update public.households set ingest_token = v_token where id = v_hid;
  return v_token;
end; $$;

revoke all on function public.generate_ingest_token() from public, anon;
revoke all on function public.get_my_ingest_token() from public, anon;
revoke all on function public.rotate_ingest_token() from public, anon;
grant execute on function public.generate_ingest_token() to authenticated, service_role;
grant execute on function public.get_my_ingest_token() to authenticated, service_role;
grant execute on function public.rotate_ingest_token() to authenticated, service_role;
```
