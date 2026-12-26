# sms-ingest — 정가계부 문자 자동수신 Edge Function

> 실제 Supabase 에 배포된 함수 이름은 **`dynamic-api`** 다(소스 파일·폴더 이름만 `sms-ingest` 그대로). 아래 배포·URL 예시는 운영 중인 `dynamic-api` 기준이다.

아이폰 단축어가 카드 승인 문자를 보내면, **가구별 개인 토큰(`x-ingest-secret`)**으로 가구를 찾아
그 가구의 규칙·카드·설정대로 `ledger_transactions` 에 기록하고 친절한 `message` 를 돌려줍니다.

- 파일: [`index.ts`](index.ts) — 외부 import 없는 단일 파일(파서 포함). 대시보드에 그대로 붙여넣을 수 있습니다.
- 먼저 SQL 마이그레이션 [`../../migrations/20261226_sms_ingest.sql`](../../migrations/20261226_sms_ingest.sql) 을 실행해야 합니다(`households.ingest_token` · RPC).

## 배포 (Verify JWT OFF)

```bash
# 프로젝트 폴더에서 (iqkeukpwtwdftqwfoaha 에 연결된 상태)
# 폴더 이름이 함수 이름이 되므로 sms-ingest 로 배포된다 — 운영 중인 dynamic-api 갱신은 아래 대시보드 Via Editor 경로를 쓴다
supabase functions deploy sms-ingest --no-verify-jwt
```

또는 Supabase Dashboard → **Edge Functions → Deploy a new function → Via Editor**

1. 이름 `dynamic-api` (운영 중인 `dynamic-api` 함수를 열어 수정)
2. `index.ts` 전체를 붙여넣기
3. **Verify JWT** 끄기 (단축어는 Supabase 로그인 없이 호출)
4. **Deploy**

`SUPABASE_URL` · `SUPABASE_SERVICE_ROLE_KEY` 는 Edge Runtime 이 자동으로 넣어 주므로 시크릿 등록이 따로 없습니다.
`service_role` 키는 함수 서버 안에서만 쓰고 응답에 절대 넣지 않습니다.

## 요청

```
POST https://iqkeukpwtwdftqwfoaha.supabase.co/functions/v1/dynamic-api
Headers : apikey          : 정가계부 공개키 (앱 [공개키 복사])
          x-ingest-secret : 내 자동문자 토큰 (앱 [토큰 복사])
          Content-Type    : application/json
Body    : { "sms": "<문자 원문>", "owner_hint": "<선택: 구성원 닉네임>" }
```

- `text`/`message`, `owner`/`user`/`holder`, `sender`/`from`, `received_at` 도 같은 뜻으로 받습니다. JSON 이 아닌 평문 본문도 `sms` 로 처리합니다.
- `x-ingest-secret` 이 없거나 어느 가구의 `households.ingest_token` 과도 맞지 않으면 `401`.

## 응답

| 상황 | 상태 | 본문 (요약) |
| --- | --- | --- |
| 기록됨 | 200 | `{ ok:true, recorded:true, status:"inserted", id, amount, merchant, card, book_name, txn_date, txn_time, message:"💰 15,000원 스타벅스 기록됐어요" }` |
| 이미 기록된 문자 | 200 | `{ ok:true, recorded:false, duplicate:true, id, message:"✅ 이미 기록된 문자예요 (…)" }` |
| 제외 규칙에 걸림 | 200 | `{ ok:true, recorded:false, status:"excluded", message:"🚫 제외 규칙에 걸려 기록하지 않았어요" }` |
| 승인취소·환불 | 200 | `{ ok:true, recorded:false, status:"canceled", message:"↩️ 취소·환불 문자라 기록하지 않았어요" }` |
| 못 알아봄 | 422 | `{ ok:false, status:"parse_failed", reason, message:"⚠️ …" }` |
| 토큰 없음/틀림 | 401 | `{ ok:false, error:"missing_token" \| "invalid_token", message }` |

`message` 는 아이폰 단축어의 `알림 표시` 동작에 그대로 띄울 수 있게 만들었습니다.

## 동작 순서

1. `x-ingest-secret` → `households.ingest_token` 대조로 가구 확정
2. 그 가구의 `ledger_sms_rules`(제외·치환) · `ledger_cards` · `ledger_books` · `ledger_categories` · `ledger_settings.extra`(`smsRoutes` · `smsCategoryRules`) · `household_members`(닉네임) 로드
3. 파서(`src/app.js` 의 `SmsJs` 를 그대로 옮긴 블록)로 제외 → 원문 치환 → 파싱 → 가맹점 치환 → 카드 매칭 → 가계부 이동·분류 규칙 적용
4. `ingest_hash` = SHA-256(공백을 하나로 접은 소문자 원문) — `(household_id, ingest_hash)` 로 가구별 중복 방지
5. `ledger_transactions` INSERT + `ledger_ingest_logs` 기록

가계부 귀속: 자동 이동 규칙 → 카드 `default_book_id` → 기본 가계부. 혼자 쓰는 가구(구성원 1명 이하)는 화면에서 숨긴 `공용`·`상대` 를 건너뛰고 `나 → 고정 → 보이는 첫 가계부` 순으로 고릅니다.

## 확인

```bash
curl -s https://iqkeukpwtwdftqwfoaha.supabase.co/functions/v1/dynamic-api
# → {"ok":true,"service":"sms-ingest","app":"정가계부","time":"..."}

curl -s -X POST https://iqkeukpwtwdftqwfoaha.supabase.co/functions/v1/dynamic-api \
  -H "apikey: <공개키>" -H "x-ingest-secret: <내 토큰>" -H "Content-Type: application/json" \
  -d '{"sms":"[신한카드] 승인 홍*동 15,000원 일시불 12/26 14:32 (주)스타벅스"}'
```
