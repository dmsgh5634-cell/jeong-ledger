// =============================================================================
// Supabase Edge Function: sms-ingest  (정가계부 — 가구별 개인 토큰으로 문자 자동 기록)
// -----------------------------------------------------------------------------
// 아이폰 단축어 "메시지 수신 시" 자동화가 카드 승인 문자를 POST 하면:
//   1) 헤더 x-ingest-secret(= households.ingest_token)으로 가구를 찾는다.
//      → 한 함수를 여러 가구가 같이 쓰고, 토큰마다 자기 가구에만 기록된다.
//   2) 그 가구의 문자 규칙(ledger_sms_rules 제외/치환) · 카드(ledger_cards) ·
//      자동 이동/분류 규칙(ledger_settings.extra.smsRoutes · smsCategoryRules)을 적용한다.
//   3) src/app.js 의 문자 테스터(SmsJs)와 같은 규칙으로 카드사·금액·일시·가맹점·소유자를 파싱한다.
//   4) SHA-256 ingest_hash 로 가구별 중복을 막고 ledger_transactions 에 넣은 뒤
//      ledger_ingest_logs 에 처리 결과를 남긴다.
//   5) 단축어 '알림 표시'에 그대로 보여 줄 수 있는 친절한 message 를 돌려준다.
//
// 배포 — Verify JWT OFF (아이폰 단축어는 Supabase 로그인 없이 호출)
//   CLI    : supabase functions deploy sms-ingest --no-verify-jwt
//   대시보드: Edge Functions → Deploy a new function → Via Editor → 이름 sms-ingest
//            → 이 파일 전체 붙여넣기 → Verify JWT OFF → Deploy
//   * SUPABASE_URL · SUPABASE_SERVICE_ROLE_KEY 는 Edge Runtime 이 자동 주입한다(따로 시크릿 등록 없음).
//   * 외부 import 가 없는 단일 파일이다. service_role 키는 서버 안에서만 쓰고 응답에 절대 넣지 않는다.
//
// 요청 (아이폰 단축어):
//   POST https://<project-ref>.supabase.co/functions/v1/sms-ingest
//   Headers : apikey          : 프로젝트 공개키 (앱 [공개키 복사])
//             x-ingest-secret : 내 자동문자 토큰 (앱 [토큰 복사])
//             Content-Type    : application/json
//   Body    : { "sms": "<문자 원문>", "owner_hint": "<선택: 구성원 닉네임>" }
//             (text·message / owner·user·holder / sender·from / received_at 도 허용, 평문 본문도 sms 로 허용)
//
// 응답:
//   200 { ok:true, recorded:true,  status:"inserted", id, amount, merchant, card, book_name, category_id, txn_date, txn_time, message }
//   200 { ok:true, recorded:false, status:"duplicate", id, message }
//   200 { ok:true, recorded:false, status:"excluded" | "canceled", message }
//   401 { ok:false, error:"missing_token" | "invalid_token", message }
//   422 { ok:false, status:"parse_failed", reason, message }
//   400 / 405 / 413 / 500
// =============================================================================
// @ts-nocheck

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, authorization, content-type, x-ingest-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({}, CORS_HEADERS, { "Content-Type": "application/json; charset=utf-8" }),
  });
}

// -----------------------------------------------------------------------------
// Supabase PostgREST (service_role) — 외부 라이브러리 없이 fetch 만 쓴다
// -----------------------------------------------------------------------------
function restHeaders(serviceKey, extra) {
  return Object.assign(
    { apikey: serviceKey, Authorization: "Bearer " + serviceKey, Accept: "application/json" },
    extra || {},
  );
}

async function restReadJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_e) {
    return text;
  }
}

async function restSelect(baseUrl, serviceKey, pathAndQuery) {
  const res = await fetch(baseUrl + "/rest/v1/" + pathAndQuery, { headers: restHeaders(serviceKey) });
  const data = await restReadJson(res);
  if (!res.ok) {
    const msg = (data && (data.message || data.error || data.hint)) || ("HTTP " + res.status);
    const err = new Error("REST SELECT 실패 (" + pathAndQuery.split("?")[0] + "): " + msg);
    err.status = res.status;
    err.code = data && data.code;
    throw err;
  }
  return Array.isArray(data) ? data : (data == null ? [] : [data]);
}

async function restInsert(baseUrl, serviceKey, table, row) {
  const res = await fetch(baseUrl + "/rest/v1/" + table, {
    method: "POST",
    headers: restHeaders(serviceKey, { "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify(row),
  });
  const data = await restReadJson(res);
  if (!res.ok) {
    const msg = (data && (data.message || data.error || data.hint)) || ("HTTP " + res.status);
    const err = new Error("REST INSERT 실패 (" + table + "): " + msg);
    err.status = res.status;
    err.code = data && data.code;
    throw err;
  }
  if (Array.isArray(data)) return data[0] || null;
  return data || null;
}

// -----------------------------------------------------------------------------
// SHA-256 (src/app.js 의 순수 JS 구현과 동일) — ingest_hash 계산용
// -----------------------------------------------------------------------------
var SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
function rotr32(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
function utf8Bytes(str) {
  var bytes = [];
  for (var i = 0; i < str.length; i++) {
    var code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      var next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000; i++; }
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return bytes;
}
function sha256Hex(input) {
  var msg = utf8Bytes(String(input));
  var bitLen = msg.length * 8;
  msg.push(0x80);
  while (msg.length % 64 !== 56) msg.push(0);
  var hi = Math.floor(bitLen / 0x100000000);
  var lo = bitLen >>> 0;
  msg.push((hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff);
  msg.push((lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);
  var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  var w = new Array(64);
  for (var off = 0; off < msg.length; off += 64) {
    for (var i = 0; i < 16; i++) {
      w[i] = ((msg[off + i * 4] << 24) | (msg[off + i * 4 + 1] << 16) | (msg[off + i * 4 + 2] << 8) | msg[off + i * 4 + 3]) >>> 0;
    }
    for (var i2 = 16; i2 < 64; i2++) {
      var s0 = (rotr32(w[i2 - 15], 7) ^ rotr32(w[i2 - 15], 18) ^ (w[i2 - 15] >>> 3)) >>> 0;
      var s1 = (rotr32(w[i2 - 2], 17) ^ rotr32(w[i2 - 2], 19) ^ (w[i2 - 2] >>> 10)) >>> 0;
      w[i2] = (w[i2 - 16] + s0 + w[i2 - 7] + s1) >>> 0;
    }
    var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (var i3 = 0; i3 < 64; i3++) {
      var S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      var ch = ((e & f) ^ (~e & g)) >>> 0;
      var temp1 = (h + S1 + ch + SHA256_K[i3] + w[i3]) >>> 0;
      var S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      var maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      var temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  var out = "";
  for (var k = 0; k < 8; k++) out += ("00000000" + (H[k] >>> 0).toString(16)).slice(-8);
  return out;
}

// -----------------------------------------------------------------------------
// 한국 카드/계좌 문자 파서 — src/app.js 의 SmsJs (문자 인식 테스터와 같은 코드) 를 그대로 옮긴 것.
//   * 규칙: 제외(exclude) → 원문 치환(raw) → 파싱 → 가맹점 치환(merchant) → 카드 매칭 → 이동/분류 규칙
//   * 소유자 판별은 그 가구 구성원 닉네임(householdMemberNames)으로만 한다 — 이름을 코드에 박지 않는다.
//   * 카드사 9종(신한·삼성·현대·KB국민·롯데·NH농협·하나·우리·네이버페이) + KB국민 체크(승인 없는 체크 출금) 포함.
//   * app.js 파서와 똑같이 유지하려면 app.js 쪽 SmsJs 를 고치면 이 블록도 같이 옮긴다.
// -----------------------------------------------------------------------------
function createSmsJs(memberNames) {
  function householdMemberNames() { return Array.isArray(memberNames) ? memberNames : []; }
  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  var SmsJs = (function () {
    // parser.ts 와 동일: '카드' 생략형(현대 네이버/현대 체크/현대 에너지, 신한 승인 등)과 서브 카드명 인식
    // v30 — 현대 Z work/Z워크(현대카드 Z work) 서브카드 인식. normalizeSubCard 가 work→워크 로 맞춰 카드 이름 '소이 Z워크' 와 매칭한다.
    var SUB_CARD_SRC = '네이버\\s*페이|네이버|에너지|롯데|Z\\s*work|Z\\s*워크';
    var CARD_KIND_SRC = '체크카드|체크|신용카드|신용|법인카드|법인';
    var APPROVAL_SRC = '승인\\s*취소|승인취소|결제\\s*취소|결제취소|승인|결제|취소';
    var LAST4_TOKEN_SRC = '[\\(\\[\\{]?\\d{4}[\\)\\]\\}]?\\s*\\*?';
    function omittedCardSrc(alias) {
      return '(?:' + alias + ')\\s*(?:(?:' + CARD_KIND_SRC + ')\\s*)?(?:(?:' + SUB_CARD_SRC + ')\\s*)?(?:' + LAST4_TOKEN_SRC + ')?\\s*(?:' + APPROVAL_SRC + ')';
    }
    function cardIssuerRe(alias) {
      return new RegExp('(?:(?:' + alias + ')\\s*카드|' + omittedCardSrc(alias) + '|\\[\\s*(?:' + alias + ')\\s*\\])', 'i');
    }
    var KB_ALIAS_SRC = 'KB\\s*국민|KB';
    var NH_ALIAS_SRC = 'NH\\s*농협|농협|NH';
    var CARD_ISSUERS = [
      ['네이버페이', /네이버\s*페이|N\s*pay/i, '네이버\\s*페이|N\\s*pay'],
      ['신한', cardIssuerRe('신한'), '신한'],
      ['삼성', cardIssuerRe('삼성'), '삼성'],
      ['현대', cardIssuerRe('현대'), '현대'],
      ['KB국민', new RegExp('(?:KB\\s*국민\\s*카드|국민\\s*카드|KB\\s*카드|' + omittedCardSrc(KB_ALIAS_SRC) + '|(?:KB\\s*국민|KB)\\s*(?:체크카드|체크|신용카드|법인카드)\\s*[\\(\\[]?\\s*\\d{4}\\s*[\\)\\]]?|\\[\\s*(?:' + KB_ALIAS_SRC + ')\\s*\\])', 'i'), KB_ALIAS_SRC],
      ['롯데', cardIssuerRe('롯데'), '롯데'],
      ['NH농협', cardIssuerRe(NH_ALIAS_SRC), NH_ALIAS_SRC],
      ['하나', cardIssuerRe('하나'), '하나'],
      ['우리', cardIssuerRe('우리'), '우리']
    ];
    var BANK_ISSUERS = [
      ['신한은행', /신한\s*은행/], ['국민은행', /KB\s*국민\s*은행|국민\s*은행/i], ['하나은행', /하나\s*은행/], ['우리은행', /우리\s*은행/],
      ['농협은행', /NH\s*농협\s*은행|농협\s*은행/i], ['카카오뱅크', /카카오\s*뱅크/], ['토스뱅크', /토스\s*뱅크/]
    ];
    var KEYWORD_WORDS = /(?:승인\s*취소|승인취소|결제\s*취소|결제취소|승인|결제|취소|일시불|할부\s*\d{1,2}\s*개월|체크|신용|포인트|적립|사용|완료|안내|감사합니다|고객센터|문의|Web\s*발신|Web\s*발송|자동\s*이체|이체|출금|잔액|누적|한도|가용|잔여)/gi;
    var STRUCTURAL_RE = /(?:일시불|할부\s*\d{1,2}\s*개월|부분\s*무이자\s*\d{1,2}\s*개월|(?:\d{1,3}(?:,\d{3})+|\d+)\s*원|\d{1,2}\s*[\/.]\s*\d{1,2}\s+\d{1,2}:\d{2}|\d{1,2}:\d{2})/g;

    function normText(input) {
      var s = typeof input === 'string' ? input : '';
      s = s.replace(/\u00a0/g, ' ').replace(/[\u200b\u200c\u200d\ufeff]/g, '');
      s = s.replace(/[\uff10-\uff19]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xfee0); });
      s = s.replace(/\uff1a/g, ':').replace(/\r\n?/g, '\n');
      return s.trim();
    }
    function kstParts(d) {
      var t = new Date(d.getTime() + 9 * 3600000);
      return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
    }
    function extractAmount(text) {
      var masked = [];
      var maskRe = /(?:잔액|누적|한도|가용|잔여|포인트|캐시백|할인|적립)[^\d]{0,8}(\d{1,3}(?:,\d{3})+|\d+)\s*원/g;
      var mm;
      while ((mm = maskRe.exec(text)) !== null) masked.push([mm.index, mm.index + mm[0].length]);
      var amtRe = /(\d{1,3}(?:,\d{3})+|\d+)\s*원/g;
      var m;
      while ((m = amtRe.exec(text)) !== null) {
        var start = m.index;
        var skip = false;
        for (var i = 0; i < masked.length; i++) { if (start >= masked[i][0] && start < masked[i][1]) skip = true; }
        if (skip) continue;
        var v = Number(m[1].replace(/,/g, ''));
        if (isFinite(v) && v > 0 && v < 1000000000) return v;
      }
      return null;
    }
    function extractDateTime(text, receivedAt) {
      var kst = kstParts(receivedAt);
      var year = null, month = null, day = null, m;
      m = text.match(/(\d{4})\s*[.\/-]\s*(\d{1,2})\s*[.\/-]\s*(\d{1,2})/);
      if (m) { year = Number(m[1]); month = Number(m[2]); day = Number(m[3]); }
      if (month === null) { m = text.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/); if (m) { month = Number(m[1]); day = Number(m[2]); } }
      if (month === null) { m = text.match(/(?:^|[^\d])(\d{1,2})\s*[\/.]\s*(\d{1,2})(?=\s|$|\()/); if (m) { month = Number(m[1]); day = Number(m[2]); } }
      var time = null;
      var tm = text.match(/(?:^|[^\d])(\d{1,2}):(\d{2})(?:[^\d]|$)/);
      if (tm) { var hh = Number(tm[1]), mi = Number(tm[2]); if (hh >= 0 && hh <= 23 && mi >= 0 && mi <= 59) time = pad2(hh) + ':' + pad2(mi); }
      var valid = month !== null && day !== null && month >= 1 && month <= 12 && day >= 1 && day <= 31;
      if (!valid) return { date: kst.y + '-' + pad2(kst.mo) + '-' + pad2(kst.d), time: time };
      if (year === null) {
        year = kst.y;
        var cand = Date.UTC(year, month - 1, day);
        var recv = Date.UTC(kst.y, kst.mo - 1, kst.d);
        if (cand - recv > 2 * 86400000) year -= 1;
      }
      return { date: year + '-' + pad2(month) + '-' + pad2(day), time: time };
    }
    function extractLast4(text) {
      var m = text.match(/\((\d{4})[)\-*]/); if (m) return m[1];
      m = text.match(/(?:^|[^\d])(\d{4})\s*\*/); if (m) return m[1];
      m = text.match(/\*\s*(\d{4})(?!\d)/); if (m) return m[1];
      m = text.match(/(?:^|[^\d])(\d{4})-\*{2,4}/); if (m) return m[1];
      m = text.match(/(?:^|[^\d])(\d{4})\s*(?:승인|결제|취소)/); if (m) return m[1]; // 삼성4050승인
      return null;
    }
    function extractInstallment(text) {
      if (/일시불/.test(text)) return '일시불';
      var m = text.match(/할부\s*(\d{1,2})\s*개월/); if (m) return '할부 ' + Number(m[1]) + '개월';
      m = text.match(/부분\s*무이자\s*(\d{1,2})\s*개월/); if (m) return '부분무이자 ' + Number(m[1]) + '개월';
      if (/무이자\s*할부/.test(text)) return '무이자할부';
      return null;
    }
    function protectMaskedTokens(s) {
      var saved = [];
      var out = String(s).replace(/[^\s()[\]]*\*[^\s()[\]]*/g, function (tok) {
        // '(7*1*)'·'7**1*' 같은 마스킹 카드번호(숫자·*만)는 보관하지 않고 아래 제거 규칙에 맡긴다.
        if (/^[\d*]+$/.test(tok)) return tok;
        if (!(tok.indexOf('**') >= 0 || (tok.indexOf('-') >= 0 && /\d/.test(tok)))) return tok;
        saved.push(tok);
        return '\u0000' + (saved.length - 1) + '\u0000';
      });
      return { text: out, saved: saved };
    }
    function restoreMaskedTokens(s, saved) {
      if (!saved || !saved.length) return s;
      return String(s).replace(/\u0000(\d+)\u0000/g, function (_m, i) { return saved[Number(i)] || ''; });
    }
    function cleanMerchant(raw) {
      var s = ' ' + raw + ' ';
      s = s.replace(/\r?\n/g, ' ');
      var masked = protectMaskedTokens(s);
      s = masked.text;
      s = s.replace(/(승인|결제)\s+([가-힣]{2,4})\s*님?(?=\s+(?:\d{2,4}\s*\*|\*+\d{1,4}|[\d,]+\s*원))/g, '$1 ');
      s = s.replace(/\[[^\]]*\]/g, ' ');
      s = s.replace(/\(주\)|\(유\)|㈜/g, ' ');
      s = s.replace(/\(\s*승인\s*\)|\(\s*취소\s*\)/g, ' ');
      s = s.replace(/\(\s*\d+\s*건\s*\)/g, ' '); // '46,510원(1건) 승인' 건수 표기
      s = s.replace(/엘지\s*헬로\s*비전\s*(?:카드)?\s*\(\s*(?=[\d*]*\d)[\d*]{3,}\s*\)/g, ' '); // 롯데 제휴 카드 라인 '엘지헬로비전(7*1*)' — 한글 표기만 인식(영문 'LG헬로비전' 제외)
      s = s.replace(/\(\s*(?=[\d*]*\d)[\d*]{3,}\s*\)/g, ' '); // '(7*1*)' '(1234)' 괄호 마스킹 카드번호
      s = s.replace(/(?:^|\s)\d{2,4}\s*\*+\s*\d{0,4}(?=\s|$)/g, ' ');
      s = s.replace(/\*+\s*\d{2,4}(?=\s|$)/g, ' ');
      s = s.replace(/[가-힣]{1,3}\*[가-힣]{0,2}님?/g, ' ');
      s = s.replace(/(?:신한카드|삼성카드|현대카드|KB\s*국민카드|국민카드|KB카드|롯데카드|NH\s*농협카드|농협카드|NH카드|하나카드|우리카드|네이버\s*페이|N\s*pay)/gi, ' ');
      s = s.replace(/(?:신한은행|KB\s*국민은행|국민은행|하나은행|우리은행|NH\s*농협은행|농협은행|카카오뱅크|토스뱅크)/gi, ' ');
      s = s.replace(KEYWORD_WORDS, ' ');
      s = s.replace(/\d{4}\s*[.\/-]\s*\d{1,2}\s*[.\/-]\s*\d{1,2}/g, ' ');
      s = s.replace(/\d{1,2}\s*월\s*\d{1,2}\s*일/g, ' ');
      s = s.replace(/\d{1,2}\s*[\/.]\s*\d{1,2}/g, ' ');
      s = s.replace(/\d{1,2}:\d{2}/g, ' ');
      s = s.replace(/총\s*[\d,]+\s*원/g, ' '); // '총3,490,125원' 하나카드 누적 사용액 표기
      s = s.replace(/[\d,]+\s*원/g, ' ');
      s = s.replace(/\b\d{4,}\b/g, ' ');
      s = s.replace(/(?:^|\s)님(?=\s|$)/g, ' ');
      s = s.replace(/[\s:,.·\-_/\\|]+/g, ' ').trim();
      s = restoreMaskedTokens(s, masked.saved).trim();
      if (s.replace(/[^가-힣a-zA-Z0-9]/g, '').length < 2) return '';
      return s.slice(0, 80);
    }
    function extractMerchant(text) {
      // "잔액 1,250,000원" · "누적 2,000,000원" · "총3,490,125원 잔여9,875원" 같은 꼬리 요약 문구를 먼저 잘라낸다.
      // (parser.ts stripSummaryTail 과 동일: 문장 맨 앞 금액은 자르지 않고 뒤쪽 요약 문구만 반복 제거)
      var source = String(text || '').trim();
      var summaryRe = /\s*(?:총|잔액|누적|한도|가용|잔여|캐시백|적립)\s*[:：]?\s*[\d,]+\s*원.*$/;
      for (var si = 0; si < 4; si++) {
        var sm = summaryRe.exec(source);
        if (!sm || sm.index === 0) break;
        source = source.slice(0, sm.index).trim();
      }
      var lastEnd = 0, m;
      STRUCTURAL_RE.lastIndex = 0;
      while ((m = STRUCTURAL_RE.exec(source)) !== null) {
        var end = m.index + m[0].length;
        if (end > lastEnd) lastEnd = end;
      }
      if (lastEnd > 0) {
        var rawTail = source.slice(lastEnd);
        var tail = cleanMerchant(rawTail);
        if (tail) return tail;
        // '11/26 23:32 네이버페이'처럼 구조 토큰 뒤 꼬리가 결제 브랜드명(가맹점)뿐이면
        // 카드사 단어 제거 규칙에 지워지지 않도록 가맹점으로 살린다.
        if (/(?:^|[^가-힣a-zA-Z0-9])(?:네이버\s*페이|N\s*pay)(?=\s|$)/i.test(rawTail)) return '네이버페이';
      }
      var whole = cleanMerchant(source);
      return whole || null;
    }
    function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
    // parser.ts 의 containsPatternRegex 와 동일: 특수문자(*, -, 등)는 리터럴, 대소문자·공백 무시
    function containsPatternRegex(pattern) {
      var chars = String(pattern == null ? '' : pattern).replace(/\s+/g, '').split('');
      if (!chars.length) return null;
      try { return new RegExp(chars.map(escapeRegExp).join('\\s*'), 'gi'); } catch (e) { return null; }
    }
    function ruleMatches(text, rule) {
      var mode = rule.matchMode || 'contains';
      try {
        if (mode === 'contains') { var re = containsPatternRegex(rule.pattern); return !!re && re.test(text); }
        if (mode === 'prefix') return String(text).toLowerCase().indexOf(String(rule.pattern).toLowerCase()) === 0;
        return new RegExp(rule.pattern).test(text);
      } catch (e) { return false; }
    }
    function applyReplace(text, rule) {
      var rep = rule.replacement == null ? '' : rule.replacement;
      var mode = rule.matchMode || 'contains';
      try {
        if (mode === 'contains') {
          var re = containsPatternRegex(rule.pattern);
          return { text: re ? text.replace(re, function () { return rep; }) : text };
        }
        if (mode === 'prefix') return { text: text.toLowerCase().indexOf(String(rule.pattern).toLowerCase()) === 0 ? rep + text.slice(rule.pattern.length) : text };
        return { text: text.replace(new RegExp(rule.pattern, 'g'), rep) };
      } catch (e) { return { text: text, warning: '잘못된 정규식 규칙(' + (rule.name || rule.pattern) + '): ' + e }; }
    }
    function issuerKey(v) { return String(v || '').replace(/\s+/g, '').replace(/카드$/, '').replace(/은행$/, '').toLowerCase(); }
    function normalizeSubCard(v) { return String(v || '').replace(/\s+/g, '').replace(/페이$/, '').replace(/카드$/, '').toLowerCase().replace(/work/g, '워크'); }
    function detectSubCard(text, aliases) {
      var after = new RegExp('(?:' + aliases + ')\\s*(?:카드)?\\s*(?:(?:' + CARD_KIND_SRC + ')\\s*)?(' + SUB_CARD_SRC + ')\\s*(?:(?:' + LAST4_TOKEN_SRC + ')\\s*)?(?:' + APPROVAL_SRC + ')', 'i');
      var m = after.exec(text);
      if (m) return normalizeSubCard(m[1]);
      var before = new RegExp('(' + SUB_CARD_SRC + ')\\s*(?:' + aliases + ')\\s*카드', 'i');
      m = before.exec(text);
      if (m) return normalizeSubCard(m[1]);
      return null;
    }
    // 카드 종류(체크/신용) — 카드사·승인 문맥의 '체크'/'신용' 표기만 인정한다.
    //   예: '현대 체크 승인', '현대체크 1234 승인', 'KB국민체크(5678)', '[현대체크] 승인', '체크카드 승인'
    //   가맹점명('체크인호텔' 등)의 '체크'는 뒤에 승인/결제/취소나 카드번호가 이어지지 않으므로 잡지 않는다.
    var CARD_KIND_ALIAS_SRC = '네이버\\s*페이|N\\s*pay|신한|삼성|현대|KB\\s*국민|KB|롯데|NH\\s*농협|농협|NH|하나|우리';
    function detectCardKind(text) {
      var A = CARD_KIND_ALIAS_SRC;
      var L4 = LAST4_TOKEN_SRC;
      var AP = APPROVAL_SRC;
      function kindPatterns(word, fullWord) {
        return [
          new RegExp('(?:' + A + ')\\s*(?:카드\\s*)?(?:' + word + ')\\s*(?:' + L4 + '\\s*)?(?:' + AP + ')', 'i'),
          new RegExp('(?:' + A + ')\\s*(?:카드\\s*)?(?:' + word + ')\\s*[\\(\\[]\\s*\\d{4}\\s*[\\)\\]]', 'i'),
          new RegExp('\\[\\s*(?:' + A + ')\\s*(?:' + word + ')\\s*\\]', 'i'),
          new RegExp('(?:' + fullWord + ')\\s*(?:' + L4 + '\\s*)?(?:' + AP + ')', 'i')
        ];
      }
      var checkPatterns = kindPatterns('체크카드|체크', '체크카드');
      for (var i = 0; i < checkPatterns.length; i++) { if (checkPatterns[i].test(text)) return 'check'; }
      var creditPatterns = kindPatterns('신용카드|신용', '신용카드');
      for (var j = 0; j < creditPatterns.length; j++) { if (creditPatterns[j].test(text)) return 'credit'; }
      return null;
    }
    // 카드가 체크카드인지 — 앱 store 카드는 type('debit'=체크카드), Edge Function 은 card_type→cardType 을 쓴다.
    //   cardType 이 'check' 인 경우와 카드 이름에 '체크'가 들어간 경우도 체크카드로 본다.
    function cardIsCheckKind(c) {
      if (!c) return false;
      var ct = String(c.cardType != null ? c.cardType : (c.type != null ? c.type : '')).toLowerCase();
      if (ct === 'check' || ct === 'debit') return true;
      return String(c.name || '').indexOf('체크') >= 0;
    }
    function cardKindMatches(c, kind) {
      if (kind === 'check') return cardIsCheckKind(c);
      if (kind === 'credit') return !cardIsCheckKind(c);
      return true;
    }
    // 소유자(owner) 힌트 — 가구 구성원 닉네임 기준으로 정규화·자동 감지
    function ownerIdentities() {
      var names = (typeof householdMemberNames === 'function') ? householdMemberNames() : [];
      var out = [];
      names.forEach(function (n) { if (n && n !== '공용' && out.indexOf(n) < 0) out.push(n); });
      return out.map(function (n) { return { key: n, names: [n] }; });
    }
    function normalizeOwnerHint(input) {
      if (typeof input !== 'string') return null;
      var s = normText(input).replace(/\s+/g, '').toLowerCase().replace(/님$/, '');
      if (!s) return null;
      var ids = ownerIdentities();
      for (var i = 0; i < ids.length; i++) {
        for (var j = 0; j < ids[i].names.length; j++) {
          if (ids[i].names[j].replace(/\s+/g, '').toLowerCase() === s) return ids[i].key;
        }
      }
      return s;
    }
    // 마스킹된 이름(홍*동 / 홍○동 / 홍O동 등) 소유자 판별
    var OWNER_MASK_CHARS = '*○Ooㅇ●';
    var OWNER_MASK_RE = new RegExp('[' + OWNER_MASK_CHARS.replace(/[\]\\]/g, '\\$&') + ']');
    function maskedOwnerFromToken(token) {
      if (!OWNER_MASK_RE.test(token)) return null;
      var ids = ownerIdentities();
      var matchedKey = null;
      for (var oi = 0; oi < ids.length; oi++) {
        var owner = ids[oi];
        var hit = false;
        for (var ni = 0; ni < owner.names.length; ni++) {
          var name = owner.names[ni];
          if (name.length !== token.length) continue;
          var ok = true, realMatches = 0;
          for (var i = 0; i < name.length; i++) {
            var tc = token.charAt(i);
            if (OWNER_MASK_CHARS.indexOf(tc) >= 0) continue;
            if (tc !== name.charAt(i)) { ok = false; break; }
            realMatches += 1;
          }
          if (ok && realMatches >= 1) { hit = true; break; }
        }
        if (hit) {
          if (matchedKey && matchedKey !== owner.key) return null;
          matchedKey = owner.key;
        }
      }
      return matchedKey;
    }
    // 성(姓) 1글자 + 2글자 닉네임('홍길동 님') — 가구가 닉네임('길동')만 저장해도 카드사 문자의 성 붙은 이름을 소유자로 인식한다.
    //   · 닉네임 단독 일치(plain)·마스킹 이름(홍*동) 판별이 없을 때만 보완으로 쓴다.
    //   · '님'(고객님 포함) 호칭이 바로 뒤따르면 성 종류와 무관하게 인정한다.
    //   · 님 없이 줄/문장 맨 앞에 홀로 온 경우는 흔한 성(姓)일 때만 인정해 가맹점명·일반 단어 오탐을 막는다.
    var COMMON_SURNAME_CHARS = '김이박최정강조윤장임한오서신권황안송전홍유고문양손배백허남심노하곽성차주우구민진지엄채원천방공현함변염여추도석선설마길연위표명기반왕금옥육인맹제모탁국어은편용예경봉사부귀근';
    function detectSurnamePrefixedOwner(src, names) {
      var two = names.filter(function (n) { return n.length === 2; });
      if (!two.length) return null;
      var escRe = function (x) { return String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
      var alt = two.map(escRe).join('|');
      var hit = null, m;
      var withHonor = new RegExp('(?:^|[^가-힣])([가-힣])(' + alt + ')(?=\\s*(?:고객\\s*)?님)', 'g');
      while ((m = withHonor.exec(src)) !== null) {
        hit = { key: m[2], index: m.index };
        break;
      }
      if (hit) return hit;
      var atLineStart = new RegExp('(?:^|\\n)[ \\t]*([가-힣])(' + alt + ')(?=\\s|[)\\]\\[,:：]|$)', 'g');
      while ((m = atLineStart.exec(src)) !== null) {
        if (COMMON_SURNAME_CHARS.indexOf(m[1]) < 0) continue;
        hit = { key: m[2], index: m.index };
        break;
      }
      return hit;
    }
    function detectOwnerFromText(text) {
      var src = typeof text === 'string' ? text : '';
      var plain = null, masked = null, m;
      var ids = ownerIdentities();
      var names = [];
      ids.forEach(function (o) { o.names.forEach(function (n) { if (names.indexOf(n) < 0) names.push(n); }); });
      names.sort(function (a, b) { return b.length - a.length; });
      if (names.length) {
        var escRe = function (x) { return String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
        var re = new RegExp('(?:^|[^가-힣])(' + names.map(escRe).join('|') + ')(?=\\s*님|[^가-힣]|$)', 'g');
        while ((m = re.exec(src)) !== null) {
          var hitName = names.filter(function (n) { return n === m[1]; })[0] || m[1];
          plain = { key: hitName, index: m.index };
          break;
        }
      }
      var maskRe = /(?:^|[^가-힣])([가-힣][가-힣*○Ooㅇ●]{1,3})(?=\s*님|[^가-힣]|$)/g;
      while ((m = maskRe.exec(src)) !== null) {
        var token = m[1];
        if (token.length > 2 && token.charAt(token.length - 1) === '님') token = token.slice(0, -1);
        var key = maskedOwnerFromToken(token);
        if (key) { masked = { key: key, index: m.index }; break; }
      }
      if (plain && masked) return masked.index < plain.index ? masked.key : plain.key;
      if (plain) return plain.key;
      if (masked) return masked.key;
      var surnameHit = names.length ? detectSurnamePrefixedOwner(src, names) : null;
      return surnameHit ? surnameHit.key : null;
    }
    function resolveOwnerHint(text, explicit) {
      var fromRequest = normalizeOwnerHint(explicit);
      if (fromRequest) return fromRequest;
      return detectOwnerFromText(text);
    }
    // 카드 이름에 소유자 힌트가 들어 있는지 — 성(姓)이 붙은 3글자 한글 이름('이은호')은 성을 뗀 2글자('은호')가
    // 카드 이름('은호네이버')에 들어 있어도 같은 소유자로 본다(카드 이름에는 보통 성을 넣지 않는다).
    function cardMatchesOwner(c, ownerKey) {
      if (!ownerKey) return false;
      var nm = String(c.name || '').replace(/\s+/g, '').toLowerCase();
      if (nm.indexOf(ownerKey) >= 0) return true;
      if (/^[가-힣]{3}$/.test(ownerKey) && COMMON_SURNAME_CHARS.indexOf(ownerKey.charAt(0)) >= 0) {
        var given = ownerKey.slice(1);
        if (given.length === 2 && nm.indexOf(given) >= 0) return true;
      }
      return false;
    }
    function matchCard(parsed, cards) {
      if (parsed.channel !== 'card' || !parsed.issuer) return { card: null, confidence: 'none' };
      var active = cards.filter(function (c) { return c && c.active !== false; });
      var pi = issuerKey(parsed.issuer);
      var pCore = parsed.issuer.replace(/\s+/g, '').replace(/페이$/, '').replace(/카드$/, '').toLowerCase();
      var sub = parsed.subCard ? normalizeSubCard(parsed.subCard) : '';
      function issuerMatches(c) {
        var raw = String(c.issuer || '').trim();
        if (raw) {
          var ci = issuerKey(raw);
          if (ci && pi && (ci === pi || pi.indexOf(ci) >= 0 || ci.indexOf(pi) >= 0)) return true;
        }
        var nm = String(c.name || '').replace(/\s+/g, '').toLowerCase();
        return pCore.length >= 2 && nm.indexOf(pCore) >= 0;
      }
      function subMatches(c) {
        if (sub.length < 2) return false;
        var nm = String(c.name || '').replace(/\s+/g, '').toLowerCase();
        var is = String(c.issuer || '').replace(/\s+/g, '').toLowerCase();
        return nm.indexOf(sub) >= 0 || is.indexOf(sub) >= 0 || normalizeSubCard(is) === sub;
      }
      var pool = [];
      if (sub.length >= 2) {
        var bySub = active.filter(subMatches);
        if (bySub.length) {
          var refined = bySub.filter(function (c) {
            var raw = String(c.issuer || '').trim();
            if (!raw) return false;
            var ci = issuerKey(raw);
            return !!ci && !!pi && (ci === pi || pi.indexOf(ci) >= 0 || ci.indexOf(pi) >= 0);
          });
          pool = refined.length ? refined : bySub;
        }
      }
      if (!pool.length) pool = active.filter(issuerMatches);
      if (!pool.length) return { card: null, confidence: 'none' };
      var ownerKeyForLast4 = normalizeOwnerHint(parsed.owner);
      var cardKind = parsed.cardKind || null;
      if (parsed.cardLast4) {
        var last4Hits = pool.filter(function (c) { return (c.last4 || '') === parsed.cardLast4; });
        if (last4Hits.length > 1 && cardKind) {
          var kindLast4 = last4Hits.filter(function (c) { return cardKindMatches(c, cardKind); });
          if (kindLast4.length) last4Hits = kindLast4;
        }
        if (last4Hits.length === 1) return { card: last4Hits[0], confidence: 'high' };
        if (last4Hits.length > 1) {
          if (ownerKeyForLast4) {
            var ownHits = last4Hits.filter(function (c) { return cardMatchesOwner(c, ownerKeyForLast4); });
            if (ownHits.length === 1) return { card: ownHits[0], confidence: 'high' };
            if (ownHits.length > 1) {
              ownHits.sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || '')); });
              return { card: ownHits[0], confidence: 'high' };
            }
          }
          return { card: last4Hits[0], confidence: 'high' };
        }
      }
      if (pool.length === 1) return { card: pool[0], confidence: 'medium' };
      // 소유자 힌트(요청 owner 또는 문자 원문 자동 감지)와 카드 종류(체크/신용)로 localeCompare 정렬 전에 pool 을 좁힌다.
      //   ① 카드 이름에 소유자 이름이 포함된 카드 — ② 문자에 '체크'/'신용' 표기가 있으면 그 종류 카드
      //   소유자·종류를 모두 만족하는 카드가 1장이면 최우선, 엇갈리면 소유자(문자 받는 사람) 쪽을 믿는다.
      //   종류 후보가 0장이면 그 조건은 그냥 버리고 기존 pool 폴백을 유지한다.
      if (pool.length > 1) {
        var ownerKey = normalizeOwnerHint(parsed.owner);
        var byOwner = ownerKey ? pool.filter(function (c) { return cardMatchesOwner(c, ownerKey); }) : [];
        var byKind = cardKind ? pool.filter(function (c) { return cardKindMatches(c, cardKind); }) : [];
        if (byOwner.length && byKind.length) {
          var bothHits = byOwner.filter(function (c) { return byKind.indexOf(c) >= 0; });
          if (bothHits.length === 1) return { card: bothHits[0], confidence: 'high' };
          pool = bothHits.length ? bothHits : byOwner;
        } else if (byOwner.length) {
          pool = byOwner;
        } else if (byKind.length) {
          pool = byKind;
        }
        if (pool.length === 1) return { card: pool[0], confidence: 'high' };
      }
      var sorted = pool.slice().sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || '')); });
      return { card: sorted[0], confidence: 'medium' };
    }
    // parser.ts 와 동일: '네이버페이'는 카드 헤더(문장 시작/대괄호)일 때만 강한 카드사 신호로 본다.
    var NAVER_PAY_HEADER_RE = /(?:^\s*\[?\s*(?:네이버\s*페이|N\s*pay)|\[\s*(?:네이버\s*페이|N\s*pay)\s*\])/i;
    function issuerHeaderRe(x) { return x[0] === '네이버페이' ? NAVER_PAY_HEADER_RE : x[1]; }
    // parser.ts 와 동일: 롯데카드 제휴 카드 '엘지헬로비전' — '롯데' 없이 제휴 카드명 + 괄호 마스킹 번호만 오는 형식
    //   홍*동 엘지헬로비전(7*1*)
    //   한글 '엘지헬로비전'(공백 허용)만 인식한다 — 영문 'LG헬로비전'은 제외.
    var HELLO_VISION_TOKEN_RE = /엘지\s*헬로\s*비전/;
    var HELLO_VISION_CARD_LINE_RE = /엘지\s*헬로\s*비전\s*(?:카드)?\s*\(\s*(?=[\d*]*\d)[\d*]{3,}\s*\)/;
    var HELLO_VISION_APPROVAL_RE = /승인\s*취소|승인취소|결제\s*취소|결제취소|승인|결제|취소/;
    var HELLO_VISION_SUB_CARD = '엘지헬로비전';
    function detectHelloVisionBrand(text) {
      var line = HELLO_VISION_CARD_LINE_RE.exec(text);
      if (line) return { subCard: HELLO_VISION_SUB_CARD, strong: true, index: line.index };
      var token = HELLO_VISION_TOKEN_RE.exec(text);
      if (token && HELLO_VISION_APPROVAL_RE.test(text)) return { subCard: HELLO_VISION_SUB_CARD, strong: false, index: token.index };
      return null;
    }
    function detectCardBrand(text) {
      var best = null;
      for (var i = 0; i < CARD_ISSUERS.length; i++) {
        var x = CARD_ISSUERS[i];
        var wide = x[1].exec(text);
        if (!wide) continue;
        var header = issuerHeaderRe(x).exec(text);
        var strong = !!header;
        var index = header ? header.index : wide.index;
        var better = !best || (strong && !best.strong) || (strong === best.strong && index < best.index);
        if (better) best = { rule: x, index: index, strong: strong };
      }
      var hello = detectHelloVisionBrand(text);
      if (hello) {
        if (best && best.rule[0] === '롯데') {
          return { issuer: '롯데', subCard: detectSubCard(text, best.rule[2]) || hello.subCard };
        }
        var helloBetter = !best || (hello.strong && !best.strong) || (hello.strong === best.strong && hello.index < best.index);
        if (helloBetter) return { issuer: '롯데', subCard: hello.subCard };
      }
      if (!best) return { issuer: null, subCard: null };
      return { issuer: best.rule[0], subCard: detectSubCard(text, best.rule[2]) };
    }
    function parse(text, receivedAt, rawText, ownerHint) {
      var normalized = normText(text);
      var bank = null, i;
      var brand = detectCardBrand(normalized);
      var cardIssuer = brand.issuer, subCard = brand.subCard;
      if (!cardIssuer) { for (i = 0; i < BANK_ISSUERS.length; i++) { if (BANK_ISSUERS[i][1].test(normalized)) { bank = BANK_ISSUERS[i][0]; break; } } }
      var channel = cardIssuer ? 'card' : (bank ? 'bank' : 'card');
      var issuer = cardIssuer || bank || null;
      if (cardIssuer) { /* subCard 는 카드일 때만 */ } else { subCard = null; }
      var canceled = /취소|환불/.test(normalized);
      var dt = extractDateTime(normalized, receivedAt);
      var amount = extractAmount(normalized);
      var merchant = extractMerchant(normalized);
      var last4 = channel === 'card' ? extractLast4(normalized) : null;
      var owner = resolveOwnerHint(normalized, ownerHint);
      var cardKind = channel === 'card' ? detectCardKind(normalized) : null;
      var installment = channel === 'card' ? extractInstallment(normalized) : null;
      var kind = 'expense';
      if (channel === 'bank' && /입금|입금완료|이체\s*입금/.test(normalized)) kind = 'income';
      var reason = null;
      if (!issuer) reason = 'unknown_issuer';
      else if (amount === null || amount <= 0) reason = 'amount_not_found';
      else if (/충전/.test(normalized) && !/결제|승인/.test(normalized)) reason = 'unsupported_charge';
      return {
        channel: channel, issuer: issuer, subCard: subCard, cardKind: cardKind, kind: kind, amount: amount || 0, date: dt.date, time: dt.time,
        merchant: merchant, cardLast4: last4, owner: owner, installment: installment, canceled: canceled,
        rawText: rawText == null ? text : rawText, transformedText: normalized, reason: reason
      };
    }
    // parser.ts 의 matchSmsRoute 와 동일: 제외/치환 적용 뒤 가맹점·치환 원문에서 키워드 우선순위 순 매칭
    function routePriority(r) { var n = r && r.priority != null ? Number(r.priority) : NaN; return isFinite(n) ? n : 100; }
    // 키워드 하나(또는 쉼표로 묶은 다중 키워드 "의원, 병원") → 비교용 조각 목록(공백 제거·소문자).
    //  · 앱은 저장할 때 다중 키워드를 키워드별 행으로 펼치지만, 예전에 저장·이관된 규칙은
    //    "의원, 병원" 처럼 쉼표가 든 키워드 한 줄로 남아 있어 파서에서도 쉼표(, ， 、)로 나눠 매칭한다.
    //  · "7,890원 일시불" 처럼 숫자 사이의 쉼표는 금액 천 단위 구분자이므로 쪼개지 않는다.
    function keywordNeedles(kw) {
      var raw = String(kw == null ? '' : kw);
      var MARK = String.fromCharCode(1);
      raw = raw.replace(/(\d),(?=\d)/g, '$1' + MARK);
      var out = [];
      raw.split(/[,，、]/).forEach(function (part) {
        var n = part.split(MARK).join(',').trim().toLowerCase().replace(/\s+/g, '');
        if (n && out.indexOf(n) < 0) out.push(n);
      });
      return out;
    }
    function keywordMatches(parts, kw) {
      var needles = keywordNeedles(kw);
      if (!needles.length) return false;
      for (var i = 0; i < parts.length; i++) {
        var hay = String(parts[i] == null ? '' : parts[i]).toLowerCase().replace(/\s+/g, '');
        if (!hay) continue;
        for (var j = 0; j < needles.length; j++) {
          if (hay.indexOf(needles[j]) >= 0) return true;
        }
      }
      return false;
    }
    function matchRoute(parsed, routes) {
      var list = (routes || []).map(function (r, i) { return { r: r, i: i }; })
        .filter(function (x) { return x.r && x.r.active !== false && x.r.is_active !== false && typeof x.r.keyword === 'string' && keywordNeedles(x.r.keyword).length > 0; })
        .sort(function (a, b) { return (routePriority(a.r) - routePriority(b.r)) || (a.i - b.i); });
      for (var i = 0; i < list.length; i++) {
        var r = list[i].r;
        if (keywordMatches([parsed.merchant, parsed.transformedText], r.keyword)) {
          return { rule: r, bookId: r.bookId || r.book_id || null, bookName: r.bookName || r.book_name || null };
        }
      }
      return null;
    }
    // parser.ts 의 matchSmsCategory 와 동일: 치환 후 가맹점/제목·치환 원문에서 키워드 우선순위 순 매칭
    function matchCategory(parsed, categoryRules) {
      var list = (categoryRules || []).map(function (r, i) { return { r: r, i: i }; })
        .filter(function (x) { return x.r && x.r.active !== false && x.r.is_active !== false && typeof x.r.keyword === 'string' && keywordNeedles(x.r.keyword).length > 0; })
        .sort(function (a, b) { return (routePriority(a.r) - routePriority(b.r)) || (a.i - b.i); });
      for (var i = 0; i < list.length; i++) {
        var r = list[i].r;
        if (keywordMatches([parsed.merchant, parsed.transformedText], r.keyword)) {
          return { rule: r, categoryId: r.categoryId || r.category_id || null, categoryName: r.categoryName || r.category_name || null };
        }
      }
      return null;
    }
    function processText(text, rules, cards, receivedAt, ownerHint, routes, categoryRules) {
      var warnings = [];
      var raw = typeof text === 'string' ? text : '';
      var normalizedRaw = normText(raw);
      var recv = receivedAt ? new Date(receivedAt) : new Date();
      if (isNaN(recv.getTime())) recv = new Date();
      var active = (rules || []).filter(function (r) { return r && r.active !== false && typeof r.pattern === 'string' && r.pattern.length > 0; })
        .slice().sort(function (a, b) { return (a.priority || 100) - (b.priority || 100); });
      var i;
      for (i = 0; i < active.length; i++) {
        if (active[i].ruleType === 'exclude' && ruleMatches(normalizedRaw, active[i])) {
          return { status: 'excluded', matchedRule: active[i], warnings: warnings };
        }
      }
      var transformed = normalizedRaw;
      for (i = 0; i < active.length; i++) {
        if (active[i].ruleType === 'replace' && (active[i].targetField || 'raw') === 'raw') {
          var res = applyReplace(transformed, active[i]);
          transformed = res.text;
          if (res.warning) warnings.push(res.warning);
        }
      }
      var parsed = parse(transformed, recv, raw, ownerHint);
      if (parsed.canceled) return { status: 'canceled', parsed: parsed, warnings: warnings };
      for (i = 0; i < active.length; i++) {
        if (active[i].ruleType === 'replace' && active[i].targetField === 'merchant' && parsed.merchant) {
          var res2 = applyReplace(parsed.merchant, active[i]);
          var next = res2.text.trim();
          if (next) parsed.merchant = next;
          if (res2.warning) warnings.push(res2.warning);
        }
      }
      if (parsed.reason) return { status: 'parse_failed', reason: parsed.reason, parsed: parsed, warnings: warnings };
      var matched = matchCard(parsed, cards || []);
      var routeHit = matchRoute(parsed, routes || []);
      var catHit = matchCategory(parsed, categoryRules || []);
      return {
        status: 'ok', parsed: parsed, card: matched.card, confidence: matched.confidence,
        route: routeHit ? routeHit.rule : null, routeBookId: routeHit ? routeHit.bookId : null, routeBookName: routeHit ? routeHit.bookName : null,
        category: catHit ? catHit.rule : null, categoryId: catHit ? catHit.categoryId : null, categoryName: catHit ? catHit.categoryName : null,
        warnings: warnings
      };
    }
    return { processText: processText, sha256Hex: sha256Hex, matchRoute: matchRoute, matchCategory: matchCategory };
  })();
  return SmsJs;
}

// -----------------------------------------------------------------------------
// 가구별 데이터 → 파서가 쓰는 모양으로 바꾸는 어댑터
// -----------------------------------------------------------------------------
function stripSpacesLower(s) { return String(s == null ? "" : s).replace(/\s+/g, "").toLowerCase(); }
// 혼자 쓰는 가구(구성원 1명 이하) 화면에서는 공용·상대 가계부를 숨긴다(앱 isSoloHiddenBook 과 동일).
function isSoloHiddenBook(book) {
  var nm = stripSpacesLower(book && book.name);
  return nm === "공용" || nm === "상대";
}

function mapRuleRow(r) {
  return {
    id: r.id, name: r.name || "", ruleType: r.rule_type,
    matchMode: r.match_mode || "contains", pattern: r.pattern || "",
    replacement: r.replacement == null ? "" : r.replacement,
    targetField: r.target_field || "raw",
    priority: Number(r.priority) || 100, active: r.is_active !== false,
  };
}
function mapCardRow(r) {
  return {
    id: r.id, name: r.name || "", issuer: r.issuer || "", last4: r.last4 || null,
    defaultBookId: r.default_book_id || null, instant: !!r.is_instant_settlement,
    settlementAssetId: r.settlement_asset_id || null, active: r.is_active !== false,
    cardType: r.card_type || "credit",
  };
}
function mapBookRow(r) {
  return { id: r.id, name: r.name || "", isDefault: !!r.is_default, active: r.is_active !== false };
}
function mapCategoryRow(r) {
  return { id: r.id, parent: r.parent_name || "", name: r.name || "", active: r.is_active !== false };
}

// ledger_settings.extra.smsRoutes — 키워드 → 가계부 자동 이동 규칙(앱 저장 표기와 스네이크 표기 모두 허용)
function extractRouteRules(extra, books) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return [];
  var raw = extra.smsRoutes;
  if (!Array.isArray(raw)) return [];
  var activeBooks = books.filter(function (b) { return b && b.id && b.active !== false; });
  var out = [];
  raw.forEach(function (item, idx) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    var keyword = typeof item.keyword === "string" ? item.keyword.trim() : "";
    if (!keyword) return;
    if (item.active === false || item.is_active === false) return;
    var bookId = typeof item.bookId === "string" ? item.bookId.trim() : (typeof item.book_id === "string" ? item.book_id.trim() : "");
    if (!bookId) {
      var bookName = typeof item.bookName === "string" ? item.bookName.trim() : (typeof item.book_name === "string" ? item.book_name.trim() : "");
      var hit = bookName ? activeBooks.filter(function (b) { return b.name === bookName; })[0] : null;
      if (hit) bookId = hit.id;
    }
    var book = bookId ? activeBooks.filter(function (b) { return b.id === bookId; })[0] : null;
    if (!book) return;
    var pn = item.priority == null ? NaN : Number(item.priority);
    out.push({
      id: typeof item.id === "string" ? item.id : null,
      keyword: keyword, bookId: book.id, bookName: book.name,
      priority: isFinite(pn) ? pn : (idx + 1) * 100,
      active: true,
    });
  });
  return out.sort(function (a, b) { return (a.priority - b.priority); });
}

// ledger_settings.extra.smsCategoryRules — 키워드 → 분류 자동 지정 규칙
function extractCategoryRules(extra, categories) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return [];
  var raw = extra.smsCategoryRules;
  if (!Array.isArray(raw)) return [];
  var activeCats = categories.filter(function (c) { return c && c.id && c.active !== false; });
  var out = [];
  raw.forEach(function (item, idx) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    var keyword = typeof item.keyword === "string" ? item.keyword.trim() : "";
    if (!keyword) return;
    if (item.active === false || item.is_active === false) return;
    var categoryId = typeof item.categoryId === "string" ? item.categoryId.trim() : (typeof item.category_id === "string" ? item.category_id.trim() : "");
    var categoryName = typeof item.categoryName === "string" ? item.categoryName.trim() : (typeof item.category_name === "string" ? item.category_name.trim() : "");
    if (!categoryId) {
      var byName = categoryName
        ? activeCats.filter(function (c) { return c.name === categoryName || ((c.parent ? c.parent + " · " : "") + c.name) === categoryName; })[0]
        : null;
      if (byName) categoryId = byName.id;
    }
    var cat = categoryId ? activeCats.filter(function (c) { return c.id === categoryId; })[0] : null;
    if (!cat) return;
    if (!categoryName) categoryName = (cat.parent ? cat.parent + " · " : "") + cat.name;
    var pn = item.priority == null ? NaN : Number(item.priority);
    out.push({
      id: typeof item.id === "string" ? item.id : null,
      keyword: keyword, categoryId: cat.id, category_id: cat.id, categoryName: categoryName,
      priority: isFinite(pn) ? pn : (idx + 1) * 100,
      active: true,
    });
  });
  return out.sort(function (a, b) { return (a.priority - b.priority); });
}

// 문자 중복 방지 해시 — SHA-256(공백을 하나로 접은 소문자 원문)
function normalizeSmsForHash(text) {
  return String(text == null ? "" : text).replace(/\s+/g, " ").trim().toLowerCase();
}
function computeIngestHash(text) { return sha256Hex(normalizeSmsForHash(text)); }

function formatWon(n) {
  var v = Math.round(Number(n) || 0);
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "원";
}

// 가계부 귀속 — 자동 이동 규칙 > 카드 기본 가계부 > 기본 가계부.
// 혼자 쓰는 가구면 앱 화면처럼 공용·상대를 건너뛰고 '나 → 고정 → 보이는 첫 가계부' 순으로 고른다.
function chooseBook(books, solo, routeBookId, card) {
  var active = books.filter(function (b) { return b && b.active !== false; });
  var visible = solo ? active.filter(function (b) { return !isSoloHiddenBook(b); }) : active;
  var findById = function (id) { return id ? visible.filter(function (b) { return b.id === id; })[0] : null; };
  var rb = findById(routeBookId);
  if (rb) return { book: rb, source: "route" };
  var cb = findById(card && card.defaultBookId);
  if (cb) return { book: cb, source: "card" };
  if (solo) {
    var pickName = function (nm) { return visible.filter(function (b) { return stripSpacesLower(b.name) === stripSpacesLower(nm); })[0]; };
    var sb = pickName("나") || pickName("고정") || visible[0];
    if (sb) return { book: sb, source: "default" };
  }
  var db = visible.filter(function (b) { return b.isDefault; })[0] || visible[0] || active.filter(function (b) { return b.isDefault; })[0] || active[0] || null;
  return { book: db, source: "default" };
}

// -----------------------------------------------------------------------------
// v26 — 백그라운드 웹 푸시 알림 (Edge Function send-push 호출 · v27 배포 슬러그 swift-function)
//   · 문자 자동 등록이 성공(INSERT)했을 때만 호출한다.
//   · 실패·미배포·VAPID 미설정이어도 문자 등록 응답에는 절대 영향을 주지 않는다.
// -----------------------------------------------------------------------------
async function notifyWebPushV26(baseUrl, serviceKey, householdId, info) {
  try {
    var body = {
      event: "sms",
      household_id: householdId,
      txn_id: info.txnId || null,
      actor_name: info.actorName || null,
      amount: info.amount,
      kind: info.kind || "expense",
      merchant: info.merchant || null,
      category_name: info.categoryName || null,
      card_name: info.cardName || null,
      book_name: info.bookName || null,
    };
    var res = await fetch(baseUrl + "/functions/v1/swift-function", { // v27 — Supabase 배포 슬러그 swift-function
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + serviceKey, "apikey": serviceKey },
      body: JSON.stringify(body),
    });
    try { await res.text(); } catch (_e) { /* 응답 본문은 쓰지 않는다 */ }
  } catch (_e) {
    // 푸시 실패는 조용히 무시 — 문자 기록 결과에 영향을 주지 않는다.
  }
}

// -----------------------------------------------------------------------------
// HTTP 핸들러
// -----------------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method === "GET") {
    return jsonResponse({ ok: true, service: "sms-ingest", app: "정가계부", time: new Date().toISOString() });
  }
  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "method_not_allowed", message: "POST 로 문자를 보내 주세요." }, 405);
  }

  var supabaseUrl = String(Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
  var serviceKey = String(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "");
  if (!supabaseUrl || !serviceKey) {
    return jsonResponse({ ok: false, error: "server_not_configured", message: "서버 설정이 없어 문자를 받을 수 없어요." }, 500);
  }

  // --- 1) 가구 개인 토큰(x-ingest-secret) → households.ingest_token ---
  var token = String(req.headers.get("x-ingest-secret") || "").trim();
  if (!token) {
    return jsonResponse({ ok: false, error: "missing_token", message: "내 자동문자 토큰(x-ingest-secret)이 없어요." }, 401);
  }
  if (token.length < 16 || token.length > 200) {
    return jsonResponse({ ok: false, error: "invalid_token", message: "토큰이 올바르지 않아요. 앱에서 토큰을 다시 복사해 주세요." }, 401);
  }

  // --- 2) 요청 본문 ---
  var rawBody = "";
  try { rawBody = await req.text(); } catch (_e) {
    return jsonResponse({ ok: false, error: "invalid_body", message: "요청 본문을 읽지 못했어요." }, 400);
  }
  if (rawBody.length > 12000) {
    return jsonResponse({ ok: false, error: "payload_too_large", message: "문자 본문이 너무 길어요." }, 413);
  }
  var payload = {};
  var trimmed = rawBody.trim();
  if (trimmed.charAt(0) === "{") {
    try { payload = JSON.parse(trimmed) || {}; } catch (_e) {
      return jsonResponse({ ok: false, error: "invalid_json", message: "요청 JSON을 읽지 못했어요." }, 400);
    }
  } else {
    payload = { sms: rawBody };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = {};
  var smsValue = payload.sms != null ? payload.sms : (payload.text != null ? payload.text : (payload.message != null ? payload.message : ""));
  var sms = typeof smsValue === "string" ? smsValue : "";
  if (!sms.trim()) {
    return jsonResponse({ ok: false, error: "sms_required", message: "문자 원문(sms)이 비어 있어요.", hint: '{"sms":"<문자 원문>"}' }, 400);
  }
  if (sms.length > 4000) {
    return jsonResponse({ ok: false, error: "payload_too_large", message: "문자 원문이 너무 길어요." }, 413);
  }
  var senderValue = payload.sender != null ? payload.sender : payload.from;
  var sender = typeof senderValue === "string" && senderValue.trim() ? senderValue.trim().slice(0, 120) : null;
  var ownerValue = payload.owner_hint != null ? payload.owner_hint : (payload.owner != null ? payload.owner : (payload.user != null ? payload.user : payload.holder));
  var ownerHint = typeof ownerValue === "string" ? ownerValue : null;
  var receivedRaw = payload.received_at != null ? payload.received_at : payload.receivedAt;
  var receivedAt = receivedRaw ? new Date(receivedRaw) : new Date();
  if (isNaN(receivedAt.getTime())) receivedAt = new Date();

  var ingestHash = computeIngestHash(sms);
  var hid = null;

  var logIngest = async function (status, extra) {
    if (!hid) return;
    try {
      await restInsert(supabaseUrl, serviceKey, "ledger_ingest_logs", Object.assign({
        household_id: hid,
        received_at: receivedAt.toISOString(),
        sender: sender,
        raw_text: sms.slice(0, 4000),
        ingest_hash: ingestHash,
        status: status,
        message: null,
        matched_rule_id: null,
        transaction_id: null,
        parsed: null,
      }, extra || {}));
    } catch (_e) {
      // 로그 실패는 문자 기록 결과에 영향을 주지 않는다.
    }
  };

  try {
    // --- 3) 토큰으로 가구 찾기 (service_role 로만 조회) ---
    var households = await restSelect(
      supabaseUrl, serviceKey,
      "households?select=id,name&ingest_token=eq." + encodeURIComponent(token) + "&limit=1",
    );
    if (!households.length) {
      return jsonResponse({ ok: false, error: "invalid_token", message: "토큰이 올바르지 않아요. 앱에서 토큰을 다시 복사해 주세요." }, 401);
    }
    hid = households[0].id;
    var hidQuery = "household_id=eq." + encodeURIComponent(hid);

    // --- 4) 그 가구의 규칙·카드·가계부·분류·설정·구성원 ---
    var results = await Promise.all([
      restSelect(supabaseUrl, serviceKey, "ledger_sms_rules?select=id,name,rule_type,match_mode,pattern,replacement,target_field,priority,is_active&" + hidQuery + "&order=priority.asc"),
      restSelect(supabaseUrl, serviceKey, "ledger_cards?select=id,name,issuer,last4,default_book_id,is_instant_settlement,settlement_asset_id,card_type,is_active&" + hidQuery + "&order=sort_order.asc"),
      restSelect(supabaseUrl, serviceKey, "ledger_books?select=id,name,is_default,is_active&" + hidQuery + "&order=sort_order.asc"),
      restSelect(supabaseUrl, serviceKey, "ledger_categories?select=id,parent_name,name,is_active&" + hidQuery + "&order=sort_order.asc"),
      restSelect(supabaseUrl, serviceKey, "ledger_settings?select=extra&" + hidQuery + "&limit=1"),
      restSelect(supabaseUrl, serviceKey, "household_members?select=display_name&" + hidQuery + "&order=joined_at.asc"),
    ]);
    var rules = results[0].map(mapRuleRow);
    var cards = results[1].map(mapCardRow);
    var books = results[2].map(mapBookRow);
    var categories = results[3].map(mapCategoryRow);
    var settingsExtra = (results[4][0] && results[4][0].extra && typeof results[4][0].extra === "object" && !Array.isArray(results[4][0].extra)) ? results[4][0].extra : {};
    var memberNames = [];
    results[5].forEach(function (m) {
      var nm = m && typeof m.display_name === "string" ? m.display_name.trim() : "";
      if (nm && memberNames.indexOf(nm) < 0) memberNames.push(nm);
    });
    var solo = memberNames.length <= 1;
    var routes = extractRouteRules(settingsExtra, books);
    var categoryRules = extractCategoryRules(settingsExtra, categories);

    // --- 5) 규칙 적용 + 파싱 (app.js 문자 테스터와 같은 파서) ---
    var SmsJs = createSmsJs(memberNames);
    var res = SmsJs.processText(sms, rules, cards, receivedAt, ownerHint || "", routes, categoryRules);

    if (res.status === "excluded") {
      var mr = res.matchedRule || {};
      await logIngest("excluded", { matched_rule_id: mr.id || null, message: "제외 규칙 일치: " + (mr.name || mr.pattern || "") });
      return jsonResponse({ ok: true, recorded: false, status: "excluded", matched_rule: mr.name || mr.pattern || null, message: "🚫 제외 규칙에 걸려 기록하지 않았어요" });
    }
    if (res.status === "canceled") {
      await logIngest("canceled", { parsed: res.parsed || null, message: "승인취소/환불 문자" });
      return jsonResponse({ ok: true, recorded: false, status: "canceled", message: "↩️ 취소·환불 문자라 기록하지 않았어요" });
    }
    if (res.status !== "ok" || !res.parsed) {
      var reason = res.reason || "parse_failed";
      await logIngest("parse_failed", { parsed: res.parsed || null, message: reason });
      var reasonKo = reason === "unknown_issuer" ? "카드사/은행을 알아보지 못했어요"
        : reason === "amount_not_found" ? "금액을 찾지 못했어요"
        : reason === "unsupported_charge" ? "충전 문자는 지원하지 않아요"
        : "문자를 알아보지 못했어요";
      return jsonResponse({ ok: false, recorded: false, status: "parse_failed", reason: reason, message: "⚠️ " + reasonKo + " (" + reason + ")" }, 422);
    }

    var parsed = res.parsed;
    var card = res.card || null;

    // --- 6) 가계부 귀속 + 거래 행 ---
    var chosen = chooseBook(books, solo, res.routeBookId, card);
    if (!chosen.book) {
      await logIngest("error", { parsed: parsed, message: "no_book_configured" });
      return jsonResponse({ ok: false, error: "no_book_configured", message: "가계부가 없어 기록하지 못했어요." }, 500);
    }
    var book = chosen.book;
    var categoryId = res.categoryId || null;
    var isInstant = !!(card && card.instant);
    var row = {
      household_id: hid,
      book_id: book.id,
      txn_date: parsed.date,
      txn_time: parsed.time || null,
      kind: parsed.kind === "income" ? "income" : "expense",
      amount: parsed.amount,
      category_id: categoryId,
      asset_id: null,
      to_asset_id: null,
      card_id: card ? card.id : null,
      merchant: parsed.merchant || null,
      memo: null,
      tags: [],
      is_instant_settlement: isInstant,
      settlement_status: isInstant ? "unsettled" : "none",
      settled_date: null,
      recurring_rule_id: null,
      source: "sms",
      ingest_hash: ingestHash,
      raw_sms: sms.slice(0, 4000),
      import_batch_id: null,
      installment_label: parsed.installment || null,
      registrant: parsed.owner || null,
    };
    var amountText = formatWon(parsed.amount);
    var merchantLabel = parsed.merchant || card && card.name || parsed.issuer || "내역";
    var friendly = "💰 " + amountText + " " + merchantLabel + " 기록됐어요";

    // --- 7) 가구별 중복 검사 (1차) ---
    var existing = await restSelect(supabaseUrl, serviceKey, "ledger_transactions?select=id&" + hidQuery + "&ingest_hash=eq." + encodeURIComponent(ingestHash) + "&limit=1");
    if (existing.length) {
      var dupId = existing[0].id;
      await logIngest("duplicate", { transaction_id: dupId, parsed: parsed, message: "동일 ingest_hash 가 이미 존재" });
      return jsonResponse({ ok: true, recorded: false, duplicate: true, status: "duplicate", id: dupId, amount: parsed.amount, merchant: parsed.merchant || null, message: "✅ 이미 기록된 문자예요 (" + amountText + " " + merchantLabel + ")" });
    }

    // --- 8) INSERT (household_id + ingest_hash unique 가 동시 요청 2차 방어) ---
    var inserted = null;
    try {
      inserted = await restInsert(supabaseUrl, serviceKey, "ledger_transactions", row);
    } catch (insErr) {
      if (insErr && insErr.code === "23505") {
        var again = await restSelect(supabaseUrl, serviceKey, "ledger_transactions?select=id&" + hidQuery + "&ingest_hash=eq." + encodeURIComponent(ingestHash) + "&limit=1");
        var againId = again.length ? again[0].id : null;
        await logIngest("duplicate", { transaction_id: againId, parsed: parsed, message: "동시 INSERT 중복 방어(unique 23505)" });
        return jsonResponse({ ok: true, recorded: false, duplicate: true, status: "duplicate", id: againId, amount: parsed.amount, merchant: parsed.merchant || null, message: "✅ 이미 기록된 문자예요 (" + amountText + " " + merchantLabel + ")" });
      }
      throw insErr;
    }
    var txnId = inserted && inserted.id ? inserted.id : null;
    await logIngest("inserted", { transaction_id: txnId, parsed: parsed });

    // v26 — 문자 자동 등록 성공 직후 백그라운드 웹 푸시(가구 전원: 본인 notify_own_sms · 상대 notify_partner).
    //        send-push 미배포·실패여도 아래 200 응답에는 영향이 없다.
    await notifyWebPushV26(supabaseUrl, serviceKey, hid, {
      txnId: txnId,
      actorName: parsed.owner || null,
      amount: parsed.amount,
      kind: row.kind,
      merchant: parsed.merchant || null,
      categoryName: res.categoryName || null,
      cardName: card ? card.name : null,
      bookName: book.name,
    });

    return jsonResponse({
      ok: true,
      recorded: true,
      status: "inserted",
      id: txnId,
      amount: parsed.amount,
      merchant: parsed.merchant || null,
      card: card ? card.name : null,
      book_name: book.name,
      book_source: chosen.source,
      category_id: categoryId,
      category_name: res.categoryName || null,
      issuer: parsed.issuer || null,
      txn_date: parsed.date,
      txn_time: parsed.time || null,
      kind: row.kind,
      card_last4: parsed.cardLast4 || null,
      installment: parsed.installment || null,
      owner: parsed.owner || null,
      card_confidence: res.confidence || "none",
      is_instant_settlement: isInstant,
      settlement_status: row.settlement_status,
      message: friendly,
    });
  } catch (err) {
    var errMsg = err instanceof Error ? err.message : String(err);
    await logIngest("error", { message: errMsg.slice(0, 500) });
    return jsonResponse({ ok: false, error: "internal_error", message: "기록 중 문제가 생겼어요: " + errMsg.slice(0, 200) }, 500);
  }
});
