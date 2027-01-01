# 정가계부 (jeong-ledger)

가족·부부·친구가 **초대 코드 하나로** 함께 쓰는 무료 베타 가계부 웹앱(PWA).
정적 사이트(GitHub Pages) + Supabase(Auth · PostgreSQL · RLS · Realtime)로 동작하며, 빌드 도구 없이 단일 `index.html` 로 배포된다.

- 라이브: https://dmsgh5634-cell.github.io/jeong-ledger/
- 저장소: https://github.com/dmsgh5634-cell/jeong-ledger
- Supabase 프로젝트: `iqkeukpwtwdftqwfoaha` (https://iqkeukpwtwdftqwfoaha.supabase.co)

---

## 핵심 개념

| 개념 | 설명 |
| --- | --- |
| **가구(household)** | 함께 쓰는 가계부 단위. `households` 행 하나가 가구 하나. |
| **구성원(household_members)** | 가구에 속한 로그인 계정. 닉네임(`display_name`)과 역할(`owner`/`member`)을 가진다. 가구당 최대 **10명**. |
| **초대 코드** | 헷갈리는 문자(I, O, 0, 1)를 뺀 6자리 대문자·숫자 코드. 가구당 하나이며 `더보기 → 가구 · 초대 코드`에서 복사할 수 있다. |
| **개인 문자 토큰** | `households.ingest_token` — 가구마다 하나뿐인 문자 자동수신 토큰. 아이폰 단축어가 `x-ingest-secret` 헤더로 보내면 Edge Function `dynamic-api` 가 이 값으로 가구를 찾아 **그 가구에만** 기록한다. 앱 `더보기 → 자동 문자 인식 설정 → 🔑 단축어에 붙여 넣을 값`의 ③ 내 자동문자 토큰에서 보기·복사·재발급. |
| **가구 격리** | 모든 `ledger_*` 테이블에 `household_id` 가 있고, RLS(`public.is_household_member(household_id)`)가 **자기 가구의 행만** 조회·수정·삭제할 수 있게 막는다. `anon` 롤은 어떤 테이블에도 접근할 수 없다. |
| **한 계정 = 한 가구** | 가구에 참여한 계정은 다른 가구를 새로 만들거나 참여할 수 없다. |

### 기본 가계부 4개 (가구를 만들면 자동 생성)

| 이름 | 용도 |
| --- | --- |
| 공용 | 함께 쓰는 공용 생활비 가계부 (기본) |
| 고정 | 매월 반복되는 고정비·보험·저축 |
| 나 | 내 개인 가계부 |
| 상대 | 상대방 개인 가계부 |

기본 분류(식비·생활·주거·교통·육아·의료·건강·문화·여가·의류·미용·경조사·보험·저축·세금·기타, 수입/지출/저축)와 설정이 함께 생성된다(문자 규칙은 기본으로 만들지 않는다). 저축 분류(`상조`·`적금`·`청약`·`연금저축`)는 `kind = 'transfer'` 로 지출과 분리 합산된다.

> **혼자 쓰는 가구(구성원 1명 이하)**: 화면에서 `공용`·`상대`를 숨기고 **`통합`·`고정`·`나`** 만 보여 준다(DB의 `ledger_books` 행은 그대로 유지). 숨긴 가계부에 머물러 있던 저장 선택은 `통합`으로 옮겨지고, 새 내역의 기본 가계부는 `나`다. 두 번째 구성원이 초대 코드로 참여하면(`members >= 2`) `공용`·`상대`가 즉시 다시 나타난다. 데모 모드는 함께 쓰는 체험 그대로 5개를 모두 보여 준다.

### 데이터 테이블

- `households` (`ingest_token` 포함), `household_members`
- `ledger_settings` (가구당 1행, PK = `household_id`)
- `ledger_books`, `ledger_categories`, `ledger_assets`, `ledger_cards`
- `ledger_transactions`, `ledger_recurring_rules`, `ledger_budgets`
- `ledger_sms_rules`, `ledger_todos`, `ledger_memos` (공유 메모)
- `ledger_import_batches`, `ledger_ingest_logs`

### RPC (SECURITY DEFINER, `authenticated` 전용)

| RPC | 하는 일 |
| --- | --- |
| `public.get_my_household()` | 내 가구 정보 + `invite_code` + 구성원 목록 (jsonb, 없으면 `null`). |
| `public.create_household(p_name, p_display_name)` | 새 가구 + 6자리 초대 코드 + 만든 사람(`owner`) + 기본 가계부 4개 + 기본 분류 + 설정 1행을 만들고 가구 정보를 반환. |
| `public.join_household_by_code(p_code, p_display_name)` | 코드를 정리(공백 제거·대문자)해 가구를 찾고, 10명 정원 확인 후 `member` 로 참여. 이미 참여한 가구면 그대로 반환(멱등). |
| `public.get_my_ingest_token()` | 내 가구의 개인 문자 토큰(`households.ingest_token`, text)을 반환. 로그인한 구성원은 자기 가구 토큰만 볼 수 있다. |
| `public.rotate_ingest_token()` | 내 가구의 문자 토큰을 새 난수(24바이트 hex)로 재발급하고 새 값을 반환. 이전 토큰은 즉시 무효. (owner·member 모두 가능) |

헬퍼: `public.is_household_member(p_hid uuid)`, `public.generate_invite_code()`, `public.generate_ingest_token()`.

---

## Supabase 설정 (최초 1회, 대시보드 수동 단계)

### 1) 스키마 실행

Supabase Dashboard → **SQL Editor** 에서 [`schema.sql`](schema.sql) 전체를 붙여넣고 실행한다.
여러 번 실행해도 안전하도록(idempotent) 작성되어 있다. 실행하면 테이블·RLS·RPC·Realtime publication 이 한 번에 만들어진다.

### 2) Authentication → URL Configuration

- **Site URL**: `https://dmsgh5634-cell.github.io/jeong-ledger/`
- **Redirect URLs** 에 아래를 추가:
  - `https://dmsgh5634-cell.github.io/jeong-ledger/`
  - (로컬 테스트용) `http://localhost:8000/`

> 앱은 로그인 후 `window.location.origin + window.location.pathname` 으로 되돌아온다. 위 주소가 허용 목록에 없으면 Supabase가 콜백을 거부한다.

### 3) Kakao 로그인 (선택 · 로그인 화면의 기본 버튼)

1. [Kakao Developers](https://developers.kakao.com) → 내 애플리케이션 → 새 앱 생성(또는 기존 앱).
2. **카카오 로그인** 활성화 → **Redirect URI** 에 등록:
   `https://iqkeukpwtwdftqwfoaha.supabase.co/auth/v1/callback`
3. **동의항목** 에서 닉네임(필수)을 켠다. 이메일은 카카오 비즈 앱이 아니면 제공되지 않을 수 있고, **정가계부는 이메일 없이 `user_id + 닉네임` 만으로 동작한다.**
4. 앱 키 → **REST API 키**(Client ID) 와 (사용 중이면) **Client Secret** 을 복사.
5. Supabase Dashboard → **Authentication → Providers → Kakao** 를 켜고 Client ID · Client Secret 을 붙여넣고 저장.
6. 앱 로그인 화면에서 **카카오로 시작하기** 를 누르면 `…/auth/v1/authorize?provider=kakao&redirect_to=…` 로 이동해 로그인 후 돌아온다.

> 카카오 로그인이 안 될 때: 앱은 `provider` 미설정(`validation_failed`), Redirect URL 불일치(`redirect…not allowed`), 취소(`access_denied`), 만료를 구분해 한국어 안내를 띄운다. 대부분은 위 2)·3) 단계 누락이다.

### 4) 문자 자동수신 (`dynamic-api` Edge Function · 선택)

> 실제 Supabase 에 배포된 Edge Function 이름은 `dynamic-api` 이다. 소스 파일은 `supabase/functions/sms-ingest/index.ts` 그대로 두고, 대시보드의 함수 이름만 `dynamic-api` 다.

카드 승인 문자를 아이폰 단축어(또는 안드로이드 MacroDroid)가 자동으로 보내 가계부에 기록하게 하려면 한 번만 설정한다.

1. **SQL** — Supabase SQL Editor 에서 [`supabase/migrations/20261226_sms_ingest.sql`](supabase/migrations/20261226_sms_ingest.sql) 실행 (이미 `schema.sql` 을 새로 실행했다면 포함되어 있음).
   - `households.ingest_token` 컬럼 + 기존 가구 백필 + `get_my_ingest_token()` · `rotate_ingest_token()` RPC 가 생긴다.
2. **Edge Function** — [`supabase/functions/sms-ingest/index.ts`](supabase/functions/sms-ingest/index.ts) (외부 import 없는 단일 파일)
   - CLI: `supabase functions deploy sms-ingest --no-verify-jwt` (폴더 이름이 함수 이름이 된다 — 운영 함수는 `dynamic-api` 이름으로 배포되어 있으니 갱신은 아래 대시보드 경로를 쓴다)
   - 대시보드: **Edge Functions → Via Editor** → 이름 `dynamic-api` → 파일 전체 붙여넣기 → **Verify JWT OFF** → Deploy
   - `SUPABASE_URL` · `SUPABASE_SERVICE_ROLE_KEY` 는 Edge Runtime 이 자동 주입한다(따로 시크릿 등록 없음).
3. **아이폰(단축어)** — 앱 `더보기 → 자동 문자 인식 설정 → 🔑 단축어에 붙여 넣을 값` 의 `주소 복사` · `공개키 복사` · `토큰 복사` 로 세 값을 단축어 `콘텐츠 가져오기` 순서(① 주소 → ② 공개키 → ③ 내 자동문자 토큰)대로 복사하고, 같은 화면 `🍎 아이폰 (단축어)` 탭의 `단축어 받기 ↗` · `📖 매뉴얼 보기 (사진 포함)` 사진 3장을 따라 붙여넣는다.
4. **안드로이드(MacroDroid)** — 앱 `더보기 → 자동 문자 인식 설정 → 🤖 안드로이드 (MacroDroid)` 탭: Play 스토어에서 MacroDroid(무료) 설치 → 매크로 추가 → 트리거 `연결/통신 → SMS 수신`(또는 `기기 이벤트 → 알림 수신`) 내용 포함 `승인` → 동작 `웹 상호작용 → HTTP 요청` POST · URL=① 주소 · 헤더 `apikey`=② 공개키 · `x-ingest-secret`=③ 내 토큰 · `Content-Type`=application/json · 본문 `{"sms": "{sms_message}"}`(알림 수신은 `{"sms": "{notification}"}` · 화면의 `본문 복사` 1탭 복사) → 저장 후 스위치 ON.

요청/응답:

```
POST https://iqkeukpwtwdftqwfoaha.supabase.co/functions/v1/dynamic-api
Headers: apikey: <공개키> · x-ingest-secret: <내 자동문자 토큰> · Content-Type: application/json
Body:    { "sms": "<문자 원문>", "owner_hint": "<선택: 구성원 닉네임>" }
→ 200 { ok:true, recorded:true, status:"inserted", id, amount, merchant, card, book_name, message:"💰 15,000원 스타벅스 기록됐어요" }
→ 200 duplicate / excluded / canceled, 401 잘못된 토큰, 422 parse_failed
```

- 토큰마다 가구가 달라 한 함수를 여러 가구가 함께 쓴다. 같은 가구의 문자는 `ingest_hash`(SHA-256)로 중복을 막는다.
- 파서는 앱 문자 테스터(`src/app.js` 의 `SmsJs`)와 같은 코드를 그대로 옮긴 것이다 — 제외/치환 규칙, 카드 9종·KB국민 체크 출금 형식, 소유자(구성원 닉네임) 판별, `smsRoutes` 가계부 이동, `smsCategoryRules` 분류 자동 지정, 즉시결제 카드의 `unsettled` 정산 상태까지 같다.
- 혼자 쓰는 가구(구성원 1명 이하)는 화면에서 숨긴 `공용`·`상대` 가계부로 문자를 넣지 않고 `나 → 고정` 순으로 귀속한다.

### 5) 이메일 로그인 / 회원가입 (보조)

- Supabase Dashboard → **Authentication → Providers → Email** 은 기본으로 켜져 있다.
- 베타 테스터가 바로 쓰게 하려면 **Confirm email** 을 끄면 가입 즉시 로그인된다. 켜 두면 가입 후 메일함의 인증 링크를 누르면 `#access_token=…` 콜백으로 자동 로그인된다.
- 무료 플랜은 메일 발송 한도가 작아 매직링크·인증 메일이 `email rate limit exceeded` 를 낼 수 있다.

---

## 앱 사용 흐름

1. **로그인** — `카카오로 시작하기`(기본) 또는 접혀 있는 `이메일로 로그인 / 회원가입`.
2. **온보딩** (가구가 없는 계정)
   - `새 가계부 만들기`: 가계부 이름 + 내 닉네임 → `create_household`
   - `초대 코드로 참여`: 6자리 코드 + 내 닉네임 → `join_household_by_code`
   - 닉네임은 카카오/프로필 이름으로 미리 채워진다.
3. **앱** — 가계부 전환(통합 · 공용 · 고정 · 나 · 상대, 혼자 쓰는 가구는 통합 · 고정 · 나 — 맨 위 가계부 전환 칩은 둘 이상이 쓰는 가구에서 공용 가계부를 저장된 이름과 관계없이 `공용` 으로 짧게 표시한다), 달력 · 일일 내역 · 검색 · 자산 · 카드(실적/즉시결제 정산판/복지카드 게이지) · 예산 · 통계 · 보고서 · TODO·메모 · 고정 금액 · 문자 인식 규칙/테스터 · Excel 백업/복원.
   - **분류 아이콘 직접 변경** — 설정 → 분류·태그·자산·카드 → 분류 관리의 대분류 헤더 · 소분류 행 이모지 버튼, 또는 홈/내역 목록·보고서 내역 팝업·요약 탭 정기 결제의 동그란 분류 아이콘 배지를 눌러 이모지를 바로 바꾼다. 선택 팝업에서 `이 분류 전체`(소분류만) / `대분류 전체`(그룹 전체) 범위를 고르고, 53개 추천 이모지 그리드 · 직접 입력 · `기본값 복원`을 쓸 수 있다. 값은 `ledger_settings.extra.categoryIcons`(`{ parents: {대분류명: 이모지}, cats: {분류ID: 이모지} }`) + localStorage fallback 에 저장(SQL 변경 없음). 우선순위는 소분류 직접 지정 → 대분류 직접 지정 → 기본값(`PARENT_EMOJI`, `카드`는 `💳`).
   - **현대 Z work 서브카드 인식 (v30)** — `이소이 님, 현대 Z work 승인` 문자가 `unknown_issuer` 로 실패하던 문제를 고쳤다. `SUB_CARD_SRC`(앱 `SmsJs`·`sms-ingest` 동일)에 `Z\s*work|Z\s*워크` 를 추가하고, `normalizeSubCard` 가 `work` 를 `워크` 로 바꿔 영문 `Z work` 와 한글 카드 이름(`소이 Z워크`)이 같은 서브카드(`z워크`)로 매칭되게 했다. 문제 문자 `이소이 님, 현대 Z work 승인 29,800원 일시불, 1/1 17:04 쿠팡페이주식회사 누적2,155,952원` 이 `issuer 현대 · subCard z워크 · amount 29800 · date 2027-01-01 · time 17:04 · merchant 쿠팡페이주식회사 · owner 이소이 · canceled false` 로 파싱되고 카드 `소이 Z워크`(현대)를 고르는 것 확인. 기존 현대 네이버(페이)·현대 체크·현대 에너지·현대카드 1234 회귀 없음. `scripts/test_sms_parser.js` H1~H7 추가. 캐시버스팅 `v=30`, `index.html` 재빌드. Supabase `sms-ingest` Edge Function 은 웹 에디터에 붙여넣어 따로 배포해야 반영된다.
   - **알림 시트 '알림 설정' 바로가기 (v29)** — 종(🔔) 알림 바텀 시트 헤더의 `모두 읽음` 과 `✕` 사이에 알림 설정 버튼(`#notifSettingsBtn`, `svgIcon('settings')`, `aria-label="알림 설정"`, 32×32 원형 · `.notif-gear-btn`)을 추가했다. 누르면 시트를 닫고 `설정 → 기록 알림` 탭으로 이동해 `📲 백그라운드 푸시 알림` 카드로 `scrollIntoView` 하고 푸시·기록 알림 카드를 잠깐 파랗게 강조(`.notif-flash` 1.8초)한다. 360·390·1440px 에서 헤더 한 줄 · 겹침/줄바꿈 없음 확인. 프론트엔드 전용(푸시 URL·`sms-ingest`·`send-push`·DB 변경 없음). 캐시버스팅 `v=29`, `index.html` 재빌드.
   - **카드 소유자 성(姓) 분리 매칭 (v28)** — 구성원 이름이 성이 붙은 3글자(`이은호`)일 때 카드 이름(`은호네이버`)의 2글자 이름과 매칭되지 않아 `소이네이버` 같은 다른 카드로 잘못 선택되던 문제를 고쳤다. `cardMatchesOwner`(앱 `SmsJs`·`sms-ingest` 동일)가 기존 전체 `ownerKey` 포함에 더해, `ownerKey` 가 3글자 한글(`^[가-힣]{3}$`)이고 첫 글자가 흔한 성(`COMMON_SURNAME_CHARS`)이면 성을 뗀 2글자 이름이 카드 이름에 들어 있을 때도 같은 소유자로 본다. `scripts/test_sms_parser.js` G1~G6 추가. 캐시버스팅 `v=28`, `index.html` 재빌드.
   - **푸시 함수 호출 주소 수정 (v27)** — Supabase Edge Function 배포 슬러그가 자동 생성된 `swift-function` 이라 `src/app.js`(`WEBPUSH_SEND_PATH`) 와 `sms-ingest` 의 호출 주소를 `/functions/v1/swift-function` 으로 바꿨다(저장소 함수 폴더 이름은 `send-push` 그대로). 캐시버스팅 `v=27`, `index.html` 재빌드.
   - **백그라운드 웹 푸시 알림 (v26)** — 앱을 완전히 닫아 둔 아이폰(홈 화면에 추가한 PWA) · PC 에서도 새 내역 알림을 받는다. Supabase Edge Function `send-push`(외부 import 없는 순수 WebCrypto — VAPID ES256 JWT + RFC 8291 aes128gcm 암호화, 만료 구독 404/410 자동 삭제)가 발송하고, 앱은 `push_subscriptions` 테이블(RLS: 본인 행만)에 기기별 구독을 저장한다. `sms-ingest` 는 문자 INSERT 성공 직후에만 내부 호출(service_role)로 가구 전원에게 발송(본인 `💳 정가계부 · 스타벅스 5,500원 등록됨` · 상대 `💳 정가계부 · 은호님이 스타벅스 5,500원 등록`, 각각 `notify_own_sms`/`notify_partner` 토글), 앱에서 손으로 등록한 내역은 로그인 JWT 로 호출해 작성자 본인을 뺀 상대에게만(`✏️ 정가계부 · 은호님이 점심 12,000원 등록`) 보낸다(데모 제외·실패는 조용히 무시). `sw.js` 는 `push` → `showNotification(tag=jeong-txn-<id>, data.txnId)` · `notificationclick` → `?tx=<id>` 로 앱을 열거나 열린 창을 이동 · `jeong-close-notification` 으로 삭제된 내역 알림 닫기 시도. 앱은 `?tx=<id>` 가 있으면 해당 내역 수정 창을 열고, 없으면(삭제됨) `삭제된 내역이에요` 토스트를 띄우며 URL 에서 `tx` 를 지운다. 종모양 목록은 거래에서 파생돼 삭제된 내역이 자동 정리된다. 설정 → 기록 알림 맨 위에 `📲 백그라운드 푸시 알림` 카드(푸시 알림 받기 토글 · 내 문자 자동 등록 알림 · 상대 등록 알림 · 테스트 푸시 보내기 · iOS 사파리 탭 '홈 화면에 추가' 안내 · 권한 차단 재설정 안내)를 추가. DB 는 [`supabase/push_notifications.sql`](supabase/push_notifications.sql), 함수는 [`supabase/functions/send-push/index.ts`](supabase/functions/send-push/index.ts). 캐시버스팅 `v=26`, `index.html` 재빌드.
   - **선택 항목 합계 표시 (v25)** — 다중 선택 바(`selectBarHtml`, 홈 달력 `#dayPanel` · 홈 목록 모드 · 일일 내역 화면 공용)의 `N건 선택` 바로 옆에 선택한 항목의 합계를 표시한다. `summarize()` 와 같은 기준으로 수입은 `+`, 지출은 `−`로 합산한 순액(`+…원` · `−…원` · `0원`, 수입은 `.inc` 파랑 · 지출은 `.exp` 빨강)을 보여 주고, 저축(`transfer`)은 합계에 섞지 않고 `저축 …원`으로 따로 붙인다(저축만 선택하면 `저축 …원`만 표시). 0건이면 `0건 선택`만, 선택을 토글·`전체 선택` 할 때마다 건수와 합계가 바로 갱신된다. 좁은 모바일 화면에서는 `.sb-count` 가 줄바꿈되어 `전체 선택` · `선택 취소` 버튼과 겹치지 않는다. 캐시버스팅 `v=25`, `index.html` 재빌드.
   - **홈 안에서 달력 ↔ 목록 전환 (v24)** — 홈 탭 달력 카드 헤더의 `#homeDailyBtn` 이 이제 레거시 일일 내역 화면(`ui.view === 'daily'`)으로 이동하지 않고 **홈 안에서 그 자리에서** 달력 모드 ↔ 목록 모드를 전환한다. `ui.homeCalMode`(`'calendar'` 기본 / `'list'`)를 추가하고, `< YYYY.MM >` 월 이동 + 도구 4버튼 헤더를 `homeCalHeadHtml(isList)` 공용 헬퍼로 추출해 두 모드가 똑같은 `#homeCalCard` 헤더(슬림 블루 히어로 · `#homeSummaryStrip` 수입/지출/저축/합계 · 개인 가계부면 `#settleSummary` 미정산/정산 완료 그대로)를 쓴다. 달력 모드에서는 `#homeDailyBtn` 이 목록 아이콘(`svgIcon('list')`, `목록으로 보기`), 목록 모드에서는 달력 아이콘(`svgIcon('calendar')`, `달력으로 보기`, `.active` 강조)을 보여 주고, 카드 본문만 달력 그리드 + `#dayPanel` ↔ 날짜별 그룹(최신순, `viewDaily` 와 같은 `dailyDayGroupsHtml` 마크업 · 날짜 헤더/소계 · `✓ 정산` 체크 · 스와이프 삭제)으로 바뀐다. 두 모드 모두 헤더의 `‹ 2026.12 ›` 월 이동과 `2026.12` 탭(이번 달)이 동작하고, 월을 바꾸면 `#homeSummaryStrip`·`#settleSummary`·목록이 함께 갱신된다. PC(≥1024px) 목록 모드는 `.home-grid.is-list` 1열 + 카드 전체 폭으로 빈 오른쪽 열이 없다. 목록 모드에서도 `✓ 정산` 토글이 PATCH 와 알약 갱신을 즉시 처리한다. 하단/사이드바 `홈` 탭을 누르면 `homeCalMode` 가 `'calendar'` 로 돌아오고, 레거시 `daily` 화면(사이드바 `전체 내역 · 목록`·더보기)은 그대로 남아 있다. 캐시버스팅 `v=24`, `index.html` 재빌드.
   - **달력 헤더 일자별 내역 버튼 (v23)** — 홈 탭 달력 카드 헤더의 아이콘 줄(`.cal-head-tools`) 맨 왼쪽에 **일자별 내역**(`#homeDailyBtn`, 목록 아이콘 `svgIcon('list')`, `data-action="nav" data-view="daily"`) 버튼을 하나 추가했다. 누르면 기존 일일 내역 화면(`viewDaily` — 날짜별 카드 목록, 개인 가계부면 상단 미정산·정산 완료 합산과 `✓ 정산` 체크 포함)으로 바로 이동하고, 하단 탭 `홈`(PC 는 사이드바 `홈`)을 누르면 달력 홈으로 돌아온다. 버튼 순서는 `일자별 → 할 일 → 공유 메모 → 검색`(검색은 맨 오른쪽 유지). 모바일 360·390·402px 와 PC 1440px 에서 헤더 한 줄·겹침/넘침/잘림 없음 확인. 캐시버스팅 `v=23`, `index.html` 재빌드.
   - **홈 탭 미정산 / 정산 완료 합산 복구 (v22)** — v5/v6 블루 히어로 개편 이후 기본 시작 탭이 `홈`(`ui.view === 'home'`)이 되면서, 개인 가계부를 골라도 홈 탭에는 `미정산 / 정산 완료` 합산 알약(`settleSummaryHtml()`)이 전혀 보이지 않았다. 홈은 `#summaryBar` 를 숨기고 `viewHome()` 이 홈 요약 스트립(`수입 / 지출 / 저축 / 합계`) → 달력 → 선택 날짜 패널만 그렸기 때문이다. `settleSummaryVisible()` 에 `ui.view === 'home'` 을 포함하고 `viewHome()` 의 `#homeSummaryStrip` 바로 아래에 개인 가계부(공용·고정 제외)일 때만 `settleSummaryHtml()` 을 렌더한다(홈에서는 `#summaryBar` 가 비어 있어 `#settleSummary` id 중복 없음). PC(≥1024px)에서는 `.home-grid` 그리드에서 `grid-column:1/-1` 로 스트립과 같은 전체 폭 줄에 놓이고 `max-width:560px` 로 달력 왼쪽 열에 맞춰 정렬된다. 홈 날짜 패널·모아보기 팝업·수정 모달 어디서 `✓ 정산` 을 눌러도 `renderApp()` 이 홈을 다시 그려 알약 건수·합계가 즉시 갱신된다. `통합`·`공용`·`고정` 에는 표시되지 않는다. 캐시버스팅 `v=22`, `index.html` 재빌드.
   - **개인 가계부 정산 이름 판별 수정 (v21)** — v20 이후에도 실사용 가구에서 `미정산 / 정산 완료` 합산 바와 `✓ 정산` 체크가 여전히 안 보이던 원인은, 개인 가계부를 이름 `'나'`·`'상대'` 로만 판별하고 있었기 때문이다. 실제로는 기존 가구에서 이관된 가계부 이름이 `은호`·`소이` 처럼 닉네임이었다. `isSettleLedgerBook(bookId)` 을 이름 대신 **공용(`isSharedBook`)·고정(`isFixedBook`)이 아닌 실제 가계부면 모두 개인 가계부**로 판별하도록 바꿨고, 거래 수정 모달의 가계부 바로 이동 버튼(`tx-quick-books`, `은호`·`소이`)도 같은 판별로 필터한다. 이름이 `나`·`상대` 인 기본 가구도 그대로 동작하고, `통합`·`공용`·`고정` 에는 표시되지 않는다. 캐시버스팅 `v=21`, `index.html` 재빌드.
   - **개인 가계부 정산 체크 복구 (v20)** — 멀티유저 가구의 `나`·`상대` 가계부(실제 Supabase UUID)에서 내역 목록·모아보기 팝업·수정 모달의 `✓ 정산` 체크가 보이지 않던 문제를 고쳤다. 원인은 체크 표시·수정 모달·저장 시 정산 상태 보존의 세 곳이 옛 시드 하드코딩 UUID(`BOOK_ME`·`BOOK_PARTNER`)와 비교하던 것. 세 곳 모두 이름 기준 `isSettleLedgerBook(bookId)`(상단 미정산·정산 완료 합산과 같은 판별)으로 통일하고, 내역 목록의 체크는 지출 행에만 표시한다(수입·저축 행에는 의미 없는 체크가 붙지 않음). 공용·고정 가계부에는 표시되지 않는다. 캐시버스팅 `v=20`, `index.html` 재빌드.
   - **하단 탭바 잘림 수정 (v19)** — iOS 홈 화면 웹앱(standalone)에서 v18 이 하단 알약 탭바·＋ FAB 를 화면 밖으로 밀어 라벨·버튼 아래쪽이 잘리던 문제를 고쳤다. iOS 26 홈 화면 웹앱(기본 상태바)은 상태바가 불투명해 웹뷰가 상태바 아래에서 시작하고 레이아웃 뷰포트 높이(`window.innerHeight`·`100dvh`)가 화면 전체보다 상태바 높이만큼 짧은데(iPhone 16 Pro: 화면 874pt − 상태바 62pt = 812pt), `100vh`·`100lvh` 는 상태바를 포함한 화면 전체(874pt)를 돌려준다(WebKit bug 316008). v18 은 standalone 에서 `#appRoot` 를 `position:fixed` + `height:100lvh` 로 잡아 앱 셸이 화면 아래로 62pt 넘쳤다. v19 는 standalone 도 `100dvh`(실제 레이아웃 뷰포트 높이)로 앱 셸을 채우고 `html`/`body` 100% + `overflow:hidden` 으로 문서 스크롤을 잠그며, v18 의 1px 여유 스페이서(`body::after`)와 `100lvh` 를 제거했다 — 이제 알약 탭바가 홈 인디케이터(34pt) + 12pt 위에 온전히 떠 있고, 스크롤 중 고정은 v18 그대로다. 캐시버스팅 `v=19`, `scripts/screenshots/test_v19_bottom_nav_ios.py` 로 iOS 26 standalone(402×812·safe-area bottom 34·100vh/lvh=874 재현)·풀스크린 standalone·모바일 Safari 탭·데스크톱을 검증한다.
   - **하단 탭 고정 + 다중 키워드 문자 규칙 (v18)** — iOS 홈 화면 웹앱(standalone)에서 긴 목록을 스크롤하면 하단 알약 탭바와 ＋ FAB 버튼이 화면 아래 1/4~1/3 지점까지 떠오르던 문제를 고쳤다. 문서(`html`·`body`)는 스크롤을 잠그고 `#appRoot`(앱 셸)를 화면 높이(`100dvh`, standalone 은 `100lvh`)에 고정한 뒤 `.main-col` 안에서만 스크롤하게 하고, `.bottom-nav` 는 스크롤 영역 밖 맨 아래의 일반 흐름 자식으로 두어 어떤 스크롤·오버스크롤에도 화면 맨 아래에 고정된다(데스크톱 ＋ FAB 는 앱 셸 기준 `absolute` 우하단). 또 `"의원, 병원"` 처럼 쉼표가 든 키워드 한 줄로 저장·이관된 규칙이 전혀 매칭되지 않던 문제를 `src/app.js` 의 SmsJs 와 `supabase/functions/sms-ingest/index.ts` 파서에서 쉼표(, ， 、) 다중 키워드로 나눠 매칭하도록 고쳤고(`행복내과의원`·`OO이비인후과병원` 모두 매칭), `"7,890원 일시불"` 같은 숫자 사이의 천 단위 쉼표는 키워드 분리 대상에서 보호했다. `scripts/test_sms_parser.js` 에 다중 키워드 테스트(E1~E8)를 추가했고 `scripts/screenshots/test_v18_bottom_nav.py` 로 모바일·standalone 분기·데스크톱 고정을 검증한다.
   - **문자 파서 성(姓) 붙은 이름·체크카드 매칭 보완 (v17)** — 구성원 닉네임이 2글자(`길동`·`영희`)여도 카드사 문자의 `홍길동 님`·`김영희 님` 같은 성 붙은 이름을 소유자로 인식한다(닉네임 단독·마스킹 `홍*동` 일치가 없을 때만 보완하고, 님 없이 줄 맨 앞에 온 경우는 흔한 성일 때만 인정). 문자에 `현대 체크 승인`·`KB국민체크(5678)`·`체크카드 승인` 같은 체크/신용 표기가 있으면 카드 종류(`cardType`/앱 `type` 의 `debit`, 이름의 `체크`)까지 맞는 카드로 좁히고, 가맹점 `체크인호텔` 은 체크카드로 오탐하지 않는다. `src/app.js` SmsJs 와 `supabase/functions/sms-ingest/index.ts` 의 파서를 똑같이 수정했고 `node scripts/test_sms_parser.js` 로 두 구현을 함께 검사한다.
   - **분류 선택 팝업에서 바로 수정·삭제 (v16)** — 내역 추가·수정·고정금액 입력의 `분류 선택` 팝업에서 `편집`을 누르면 각 분류 카드에 ✏️ 수정(대분류·이름·구분·가계부·아이콘) · ↑↓ 순서 · 🗑 삭제 버튼이 나타난다. 삭제는 `분류 관리`의 삭제와 같은 로직(`applyCategoryDelete` — 거래·고정금액의 분류 연결만 해제, 예산 항목은 삭제, 즐겨찾기에서도 제거)을 팝업 안 확인 바에서 처리하고, 팝업 밑에 열려 있는 입력 폼(입력값 포함)은 닫히지 않는다. 좌측 그룹 레일을 122px로 넓혀 `⭐ 즐겨찾기`가 잘리지 않는다(390px 모바일은 카드 도구 버튼 2×2).
   - **더보기 → 📲 자동 문자 인식 설정** (문자 인식 규칙과 분리된 전용 메뉴): 공용 `🔑 단축어에 붙여 넣을 값` 상자(위에서부터 ① 주소 `https://iqkeukpwtwdftqwfoaha.supabase.co/functions/v1/dynamic-api` + `주소 복사`, ② 공개 `apikey` + `공개키 복사`, ③ 내 자동문자 토큰 `x-ingest-secret` 마스킹 → `토큰 보기` · `토큰 복사` · `재발급`), 그 아래 `🍎 아이폰 (단축어)` / `🤖 안드로이드 (MacroDroid)` 2탭 — 아이폰 탭은 iCloud 공유 단축어(`https://www.icloud.com/shortcuts/f8559ebf68f845778c6d73e462036ea1`) `단축어 받기 ↗` · `링크 복사` + 접혀 있는 `📖 매뉴얼 보기 (사진 포함)`(6단계 + 번호·화살표 사진 3장 `docs/guide-step1~3.jpg`), 안드로이드 탭은 MacroDroid 4단계 안내(설치 → SMS/알림 수신 트리거 → HTTP 요청 POST·헤더 3개·본문) + `본문 복사` · `알림용 본문 복사`. 토큰 조회 RPC가 아직 없으면(마이그레이션 전) `서버 설정 완료 후 발급됩니다` 라고 안내한다.
   - **더보기 → 💬 문자 인식 규칙** — 문자 자동화 규칙 · 제외 규칙 · 문자 인식 테스터(카드사 예시 9종)만 두고, 맨 위 한 줄 링크로 `자동 문자 인식 설정`으로 이동한다.
4. **더보기 → 웹 버전** — PC·다른 기기에서 여는 주소(`https://dmsgh5634-cell.github.io/jeong-ledger/`) 1탭 복사, 6자리 웹 접속 코드(새 코드 만들기 · 코드 복사 · 잠금 켜기/끄기). 잠금이 켜져 있으면 PC(1024px 이상) 화면이나 `?web=1` 로 열었을 때 로그인 뒤 6자리 코드를 한 번 더 확인한다(코드는 `ledger_settings.extra.webAccessCode` · `webAccessGate`). 실제 인증과 데이터 보호는 기존 카카오/이메일 로그인 + RLS 그대로다.
5. **더보기 → 가구 · 초대 코드** — 가계부 이름 변경, 내 닉네임 변경, 구성원 목록, 6자리 초대 코드 + 1탭 복사, 로그아웃.
6. **더보기 → 🔔 기록 알림** — `기록될 때 알림 받기` 스위치(기본 켜짐, `localStorage` + `ledger_settings.extra.txnNotify`). 앱을 열어 둔 동안 새 거래가 기록되면(Realtime·문자 자동 기록·다른 구성원 기록) 앱 안 배너 `💰 15,000원 스타벅스 기록됐어요`를 띄우고, 브라우저 알림이 허용돼 있으면 Web Notification(서비스 워커 `showNotification` 우선)도 보낸다. 엑셀 일괄 가져오기는 알리지 않는다. 앱을 완전히 닫은 아이폰·PC 알림은 위 카드의 **📲 백그라운드 푸시 알림**(v26: `푸시 알림 받기` · `내 문자 자동 등록 알림` · `상대 등록 알림` · `테스트 푸시 보내기`)에서 켠다 — 아이폰은 iOS 16.4 이상에서 **홈 화면에 추가한 앱**으로 열어야 한다. Supabase 설치(SQL·VAPID 시크릿·`send-push`·`sms-ingest` 배포) 전에도 기존 기능은 그대로 동작한다.
7. **동기화** — 같은 가구 구성원의 변경은 Supabase Realtime(`postgres_changes`, RLS 적용)으로 즉시 반영되고, 탭 복귀·포커스 시 즉시 재조회 + 30초 백업 폴링으로 보완한다.

### 데모 모드

로그인 화면의 `서버 연결 · 데모 체험` 안의 **데모로 둘러보기** 는 이 브라우저의 localStorage 샌드박스에서만 동작한다(Supabase에는 아무것도 쓰지 않음). 간단한 예시 데이터로 화면을 둘러볼 수 있다.

---

## 개발

```bash
# index.html 빌드 (src/index.template.html + src/app.js + src/xlsx.full.min.js 인라인)
python3 scripts/build_index.py

# 로컬 미리보기
python3 -m http.server 8000
# → http://localhost:8000/  (Supabase Redirect URLs 에 http://localhost:8000/ 추가 필요)
```

- `src/app.js` — 앱 전체 로직(단일 IIFE, 외부 번들러 없음)
- `src/index.template.html` — 스타일·HTML 셸
- `src/xlsx.full.min.js` — SheetJS(Apache-2.0, Excel 입출력용 인라인)
- `schema.sql` — Supabase 스키마 전체(테이블·RLS·RPC·Realtime)
- `supabase/migrations/` — 이미 설치한 DB 에 나중에 붙이는 마이그레이션(실행 순서는 [`supabase/migrations/README.md`](supabase/migrations/README.md))
- `supabase/functions/sms-ingest/index.ts` — 문자 자동수신 Edge Function (Verify JWT OFF · Supabase 에는 `dynamic-api` 이름으로 배포)
- `supabase/functions/send-push/index.ts` — v26 Web Push(VAPID) 발송 Edge Function (순수 WebCrypto · Verify JWT 기본값 그대로 · `VAPID_PUBLIC_KEY`·`VAPID_PRIVATE_KEY`·`VAPID_SUBJECT` 시크릿 3개 필요 · 비밀키는 저장소에 없음)
- `supabase/push_notifications.sql` — v26 `push_subscriptions` 테이블 + RLS (SQL Editor 에서 1회 실행 · 키 없음)
- `docs/guide-step1~3.jpg` — 아이폰 단축어 사진 매뉴얼(개인 주소·키는 가려서 새로 그림 · 원본 스크린샷은 저장소에 넣지 않음)
- `sw.js` — 서비스 워커(웹 알림 표시 · 알림 클릭 시 앱 열기 · v26 `push`/`notificationclick`/`jeong-close-notification` — `?tx=<id>` 이동). `index.html` 에서 `navigator.serviceWorker.register('sw.js')` 로 등록하며, 캐시는 하지 않는다.
- `manifest.webmanifest`, `icons/` — PWA 매니페스트와 앱 아이콘(겹친 흰색·세이지 에메랄드 알약 · `#1e3655` 남색)

### 보안 메모

- 클라이언트에는 공개 **anon(publishable) 키**만 들어 있다. `service_role` 키는 어디에도 두지 않는다.
- v26 VAPID **공개키**만 `src/app.js` 에 있고 **비밀키는 Supabase Secrets 에만** 둔다(공개 저장소·앱에 없음).
- 접근 경계는 전적으로 PostgreSQL RLS + SECURITY DEFINER RPC 다. 화면 잠금(비밀번호) 방식이 아니다.
- 웹 접속 코드(6자리)는 로그인 뒤 PC·다른 기기 화면을 한 번 더 잠그는 화면 잠금일 뿐, 인증을 대신하지 않는다(로그인 전에는 코드 화면조차 뜨지 않고, 로그인·RLS 를 그대로 통과해야 데이터가 보인다).
- 로그인 토큰은 브라우저 `localStorage`(`jeong-ledger-session-v1`)에 보관하며, 만료 시 `refresh_token` 으로 자동 갱신한다.
- 카카오 OAuth 는 PKCE(S256)로 요청하고, 콜백 후 URL의 `code`/토큰 파편을 정리한다.
