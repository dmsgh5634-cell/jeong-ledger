// =============================================================================
// Supabase Edge Function: send-push  (정가계부 v26 — Web Push(VAPID) 백그라운드 알림)
// -----------------------------------------------------------------------------
// 앱을 완전히 닫아 둔 아이폰(홈 화면에 추가한 PWA) · PC 브라우저로 푸시 알림을 보낸다.
//
//  1) Web Push 표준 구현 (외부 import 없음 · Web Crypto API 만 사용)
//       · VAPID(ES256 JWT, RFC 8292) 서명
//       · 페이로드 암호화 aes128gcm (RFC 8291 + RFC 8188, 단일 레코드)
//         ECDH P-256 → HKDF-SHA256(auth secret) → HKDF-SHA256(salt) → AES-128-GCM
//  2) 인증
//       · 내부 호출(sms-ingest): Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY> + body.household_id
//       · 앱 호출(수기 등록·테스트): 로그인 사용자 JWT → /auth/v1/user 로 검증 → 본인 가구 구성원만
//         (본인 제외 · notify_partner=true 구독자에게만 발송)
//  3) 만료된 구독(HTTP 404/410)은 push_subscriptions 에서 자동 삭제한다.
//  4) VAPID 시크릿이 아직 없으면(설치 전) 200 { ok:true, configured:false } 로 조용히 넘어간다.
//
// 배포 — Verify JWT ON(기본값 그대로) 권장. 함수 안에서 인증을 따로 검사한다.
//   대시보드: Edge Functions → Deploy a new function → Via Editor → 이름 send-push
//             → 이 파일 전체 붙여넣기 → Deploy
//   시크릿:   Edge Functions → Secrets 에 VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT 3개 등록
//   * SUPABASE_URL · SUPABASE_SERVICE_ROLE_KEY 는 Edge Runtime 이 자동 주입한다.
//   * VAPID_PRIVATE_KEY 는 이 저장소(공개 GitHub)에 절대 넣지 않는다 — Supabase Secrets 에만.
//
// 요청 (sms-ingest 내부):
//   { event:"sms", household_id, txn_id, actor_name, actor_user_id?, amount, kind, merchant,
//     category_name, card_name, book_name }
// 요청 (앱):
//   { event:"manual", txn_id, txn:{ amount, kind, merchant, category_name, book_name } }
//   { event:"test" }
// 응답: 200 { ok:true, configured:true, event, targets, sent, failed, pruned, errors[] }
// =============================================================================
// @ts-nocheck

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, authorization, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const APP_URL = "https://dmsgh5634-cell.github.io/jeong-ledger/";
const ICON_URL = APP_URL + "icons/icon-192.png?v=26";
const DEFAULT_SUBJECT = "mailto:admin@jeong-ledger.app";
const PUSH_TTL_SECONDS = 86400;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({}, CORS_HEADERS, { "Content-Type": "application/json; charset=utf-8" }),
  });
}

// ---- WEBPUSH-CRYPTO-BEGIN ---------------------------------------------------
// 이 사이 블록은 순수 JS(Web Crypto)다 — 로컬 단위 테스트가 그대로 꺼내 Chromium 에서 실행한다.
var WEBPUSH_RECORD_SIZE = 4096;

function puB64UrlEncode(bytes) {
  var b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  var s = "";
  for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function puB64UrlDecode(str) {
  var s = String(str == null ? "" : str).replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  while (s.length % 4) s += "=";
  var bin = atob(s);
  var out = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function puUtf8(str) { return new TextEncoder().encode(String(str)); }
function puConcat() {
  var total = 0, i;
  for (i = 0; i < arguments.length; i++) total += arguments[i].length;
  var out = new Uint8Array(total);
  var off = 0;
  for (i = 0; i < arguments.length; i++) { out.set(arguments[i], off); off += arguments[i].length; }
  return out;
}
function puNormalizeVapidPublicKey(raw) {
  var pub = raw instanceof Uint8Array ? raw : puB64UrlDecode(raw);
  if (pub.length === 64) { var out = new Uint8Array(65); out[0] = 4; out.set(pub, 1); return out; }
  if (pub.length === 65 && pub[0] === 4) return pub;
  throw new Error("VAPID_PUBLIC_KEY must be a 65-byte uncompressed P-256 point (base64url)");
}
async function puImportVapidPrivateKey(publicKeyBytes, privateKeyBytes) {
  var pub = puNormalizeVapidPublicKey(publicKeyBytes);
  var d = privateKeyBytes instanceof Uint8Array ? privateKeyBytes : puB64UrlDecode(privateKeyBytes);
  if (d.length !== 32) throw new Error("VAPID_PRIVATE_KEY must be a 32-byte P-256 scalar (base64url)");
  var jwk = {
    kty: "EC", crv: "P-256",
    x: puB64UrlEncode(pub.subarray(1, 33)),
    y: puB64UrlEncode(pub.subarray(33, 65)),
    d: puB64UrlEncode(d),
    ext: true,
  };
  return await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}
// VAPID JWT (RFC 8292) — ES256. WebCrypto ECDSA 서명은 IEEE P1363(r||s) 형식이라 JWT 서명과 같다.
async function puCreateVapidJwt(endpointUrl, subject, vapidPrivateKey, expSeconds) {
  var u = new URL(endpointUrl);
  var header = { typ: "JWT", alg: "ES256" };
  var exp = expSeconds || (Math.floor(Date.now() / 1000) + 12 * 3600);
  var payload = { aud: u.origin, exp: exp, sub: subject };
  var input = puB64UrlEncode(puUtf8(JSON.stringify(header))) + "." + puB64UrlEncode(puUtf8(JSON.stringify(payload)));
  var sig = await crypto.subtle.sign({ name: "ECDSA", hash: { name: "SHA-256" } }, vapidPrivateKey, puUtf8(input));
  return input + "." + puB64UrlEncode(new Uint8Array(sig));
}
async function puHkdfSha256(salt, ikm, info, length) {
  var key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  var bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt, info: info }, key, length * 8);
  return new Uint8Array(bits);
}
// RFC 8291 (aes128gcm) 단일 레코드 암호화 — 반환값이 곧 push 요청 본문(bytes)
async function puEncryptPushPayload(p256dhB64, authB64, plaintextBytes) {
  var uaPublic = typeof p256dhB64 === "string" ? puB64UrlDecode(p256dhB64) : p256dhB64;
  var authSecret = typeof authB64 === "string" ? puB64UrlDecode(authB64) : authB64;
  if (!uaPublic || uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("invalid p256dh");
  if (!authSecret || authSecret.length !== 16) throw new Error("invalid auth secret");
  var eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  var asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  var uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  var ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  // IKM = HKDF(salt=authSecret, ikm=ecdhSecret, info="WebPush: info\0" || ua_public || as_public, 32)
  var keyInfo = puConcat(puUtf8("WebPush: info"), new Uint8Array([0]), uaPublic, asPublic);
  var ikm = await puHkdfSha256(authSecret, ecdhSecret, keyInfo, 32);
  var salt = crypto.getRandomValues(new Uint8Array(16));
  var cek = await puHkdfSha256(salt, ikm, puConcat(puUtf8("Content-Encoding: aes128gcm"), new Uint8Array([0])), 16);
  var nonce = await puHkdfSha256(salt, ikm, puConcat(puUtf8("Content-Encoding: nonce"), new Uint8Array([0])), 12);
  var aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  var record = puConcat(plaintextBytes, new Uint8Array([2])); // 마지막 레코드 구분자 0x02 (RFC 8188)
  var cipherText = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, record));
  var rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, WEBPUSH_RECORD_SIZE, false);
  return puConcat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipherText);
}
function puFormatWon(n) {
  var v = Math.round(Number(n) || 0);
  var s = String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (v < 0 ? "-" : "") + s + "원";
}
function puClip(s, max) {
  var t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return t.length > max ? (t.slice(0, max - 1) + "…") : t;
}
// 푸시 문구 — event: 'sms' | 'manual' | 'test'
//   · 본인 문자 자동 등록:  💳 정가계부 · 스타벅스 5,500원 등록됨
//   · 상대 등록(문자/수기): 💳 정가계부 · 은호님이 스타벅스 5,500원 등록 / ✏️ 정가계부 · 은호님이 점심 12,000원 등록
function puBuildPushMessage(ev) {
  ev = ev || {};
  if (ev.event === "test") {
    return { title: "🔔 정가계부 · 테스트 알림", body: "알림 설정이 정상 동작해요", kind: "test", txnId: null };
  }
  var prefix = ev.event === "manual" ? "✏️" : "💳";
  var place = puClip(ev.merchant || ev.categoryName || ev.bookName || (ev.kind === "income" ? "수입" : "내역"), 24) || "내역";
  var amt = puFormatWon(ev.amount);
  var actor = puClip(ev.actorName || "", 20);
  var title;
  if (ev.event === "sms" && ev.own) title = prefix + " 정가계부 · " + place + " " + amt + " 등록됨";
  else if (actor) title = prefix + " 정가계부 · " + actor + "님이 " + place + " " + amt + " 등록";
  else title = prefix + " 정가계부 · " + place + " " + amt + " 등록됨";
  var parts = [];
  if (ev.bookName) parts.push(ev.bookName + " 가계부");
  if (ev.categoryName) parts.push(ev.categoryName);
  if (ev.cardName) parts.push(ev.cardName);
  var body = parts.length ? parts.join(" · ") : "정가계부에 새 내역이 등록됐어요";
  return { title: puClip(title, 120), body: puClip(body, 140), kind: ev.event, txnId: ev.txnId || null };
}
// ---- WEBPUSH-CRYPTO-END -----------------------------------------------------

function safeEqualStr(a, b) {
  a = String(a == null ? "" : a); b = String(b == null ? "" : b);
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function cleanTxnId(v) {
  var s = String(v == null ? "" : v).trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(s) ? s : null;
}
function cleanMemberName(v) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().replace(/님$/, "").slice(0, 20);
}
function matchMemberByActorName(members, actorName) {
  var nm = cleanMemberName(actorName).replace(/\s+/g, "");
  if (!nm) return null;
  var norm = function (s) { return String(s || "").replace(/\s+/g, ""); };
  var exact = members.filter(function (m) { return norm(m.display_name) === nm; });
  if (exact.length === 1) return exact[0];
  var suffix = members.filter(function (m) {
    var dn = norm(m.display_name);
    return dn && nm.length > dn.length && nm.slice(nm.length - dn.length) === dn;
  });
  if (suffix.length === 1) return suffix[0];
  return null;
}

// ---- Supabase PostgREST (service_role) — 외부 라이브러리 없이 fetch 만 쓴다 ----
function restHeaders(serviceKey, extra) {
  return Object.assign({ apikey: serviceKey, Authorization: "Bearer " + serviceKey, Accept: "application/json" }, extra || {});
}
async function restReadJson(res) {
  var text = "";
  try { text = await res.text(); } catch (_e) { return null; }
  if (!text) return null;
  try { return JSON.parse(text); } catch (_e) { return text; }
}
async function restSelect(baseUrl, serviceKey, pathAndQuery) {
  var res = await fetch(baseUrl + "/rest/v1/" + pathAndQuery, { headers: restHeaders(serviceKey) });
  var data = await restReadJson(res);
  if (!res.ok) {
    var msg = (data && (data.message || data.error || data.hint)) || ("HTTP " + res.status);
    var err = new Error("REST SELECT 실패 (" + pathAndQuery.split("?")[0] + "): " + msg);
    err.status = res.status; err.code = data && data.code;
    throw err;
  }
  return Array.isArray(data) ? data : (data == null ? [] : [data]);
}
async function restDelete(baseUrl, serviceKey, pathAndQuery) {
  try {
    var res = await fetch(baseUrl + "/rest/v1/" + pathAndQuery, { method: "DELETE", headers: restHeaders(serviceKey) });
    try { await res.text(); } catch (_e) { /* ignore */ }
    return res.ok;
  } catch (_e) { return false; }
}

function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  } catch (_e) { /* ignore */ }
  return undefined;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });

  var supabaseUrl = String(Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
  var serviceKey = String(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "");
  var vapidPublic = String(Deno.env.get("VAPID_PUBLIC_KEY") || "").trim();
  var vapidPrivate = String(Deno.env.get("VAPID_PRIVATE_KEY") || "").trim();
  var vapidSubject = String(Deno.env.get("VAPID_SUBJECT") || "").trim() || DEFAULT_SUBJECT;

  if (req.method === "GET") {
    return jsonResponse({
      ok: true, service: "send-push", app: "정가계부",
      configured: !!(vapidPublic && vapidPrivate), time: new Date().toISOString(),
    });
  }
  if (req.method !== "POST") return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
  if (!supabaseUrl || !serviceKey) return jsonResponse({ ok: false, error: "server_not_configured" }, 500);

  // VAPID 시크릿이 아직 없으면(설치 전) 조용히 성공으로 응답한다 — 호출자는 무시한다.
  if (!vapidPublic || !vapidPrivate) {
    return jsonResponse({ ok: true, configured: false, sent: 0, skipped: "vapid_not_configured" });
  }

  var vapidPubBytes, vapidKey;
  try {
    vapidPubBytes = puNormalizeVapidPublicKey(vapidPublic);
    vapidKey = await puImportVapidPrivateKey(vapidPubBytes, vapidPrivate);
  } catch (e) {
    return jsonResponse({ ok: false, error: "invalid_vapid_keys", message: String((e && e.message) || e) }, 500);
  }

  var body = {};
  try { body = JSON.parse(await req.text()) || {}; } catch (_e) { return jsonResponse({ ok: false, error: "invalid_json" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) body = {};

  // ---- 인증: 내부(service_role) 호출 vs 로그인 사용자 JWT ----
  var authHeader = String(req.headers.get("authorization") || "");
  var token = authHeader.replace(/^Bearer\s+/i, "").trim();
  var mode = null, userId = null;
  if (token && safeEqualStr(token, serviceKey)) {
    mode = "internal";
  } else if (token) {
    var ures = await fetch(supabaseUrl + "/auth/v1/user", { headers: { apikey: serviceKey, Authorization: "Bearer " + token }, signal: timeoutSignal(8000) });
    if (!ures.ok) return jsonResponse({ ok: false, error: "invalid_user_token" }, 401);
    var ujson = null; try { ujson = await ures.json(); } catch (_e) { /* ignore */ }
    userId = (ujson && ujson.id) ? String(ujson.id) : null;
    if (!userId) return jsonResponse({ ok: false, error: "invalid_user_token" }, 401);
    mode = "user";
  } else {
    return jsonResponse({ ok: false, error: "missing_authorization" }, 401);
  }

  var event = String(body.event || (mode === "internal" ? "sms" : "manual")).toLowerCase();
  if (mode === "internal" && event !== "sms") return jsonResponse({ ok: false, error: "event_not_allowed" }, 400);
  if (mode === "user" && event !== "manual" && event !== "test") return jsonResponse({ ok: false, error: "event_not_allowed" }, 400);

  // ---- 가구 · 발신자 · 거래 정보 정리 ----
  var householdId = null, actorUserId = null, actorName = "";
  var txnId = cleanTxnId(body.txn_id || body.txnId);
  var amount = 0, kind = "expense", merchant = "", categoryName = "", cardName = "", bookName = "";

  try {
    if (mode === "internal") {
      householdId = String(body.household_id || "").trim() || null;
      if (!householdId) return jsonResponse({ ok: false, error: "household_id_required" }, 400);
      var members = await restSelect(supabaseUrl, serviceKey,
        "household_members?select=user_id,display_name&household_id=eq." + encodeURIComponent(householdId) + "&order=joined_at.asc&limit=50");
      var givenActorUserId = body.actor_user_id ? String(body.actor_user_id) : null;
      if (givenActorUserId) {
        var hit = members.filter(function (m) { return String(m.user_id) === givenActorUserId; })[0];
        if (hit) { actorUserId = String(hit.user_id); actorName = String(hit.display_name || ""); }
      } else {
        var matched = matchMemberByActorName(members, body.actor_name);
        if (matched) { actorUserId = String(matched.user_id); actorName = String(matched.display_name || ""); }
        else { actorName = cleanMemberName(body.actor_name); }
      }
      amount = Number(body.amount) || 0;
      kind = String(body.kind || "expense");
      merchant = String(body.merchant || "");
      categoryName = String(body.category_name || "");
      cardName = String(body.card_name || "");
      bookName = String(body.book_name || "");
    } else if (event === "manual") {
      var mem = await restSelect(supabaseUrl, serviceKey,
        "household_members?select=household_id,display_name&user_id=eq." + encodeURIComponent(userId) + "&order=joined_at.asc&limit=1");
      if (!mem.length) return jsonResponse({ ok: false, error: "no_household" }, 403);
      householdId = String(mem[0].household_id);
      actorUserId = String(userId);
      actorName = String(mem[0].display_name || "");
      var tx = (body.txn && typeof body.txn === "object" && !Array.isArray(body.txn)) ? body.txn : body;
      amount = Number(tx.amount) || 0;
      if (!(amount > 0)) return jsonResponse({ ok: false, error: "amount_required" }, 400);
      kind = String(tx.kind || "expense");
      merchant = String(tx.merchant || "");
      categoryName = String(tx.category_name || "");
      bookName = String(tx.book_name || "");
      cardName = String(tx.card_name || "");
    } else {
      // test — 본인 가구 전체(본인 포함)에게
      var memT = await restSelect(supabaseUrl, serviceKey,
        "household_members?select=household_id,display_name&user_id=eq." + encodeURIComponent(userId) + "&order=joined_at.asc&limit=1");
      if (!memT.length) return jsonResponse({ ok: false, error: "no_household" }, 403);
      householdId = String(memT[0].household_id);
      actorUserId = String(userId);
      actorName = String(memT[0].display_name || "");
    }
  } catch (e) {
    var es = e && e.status;
    if (es === 404 || (e && e.code === "42P01")) return jsonResponse({ ok: true, configured: true, sent: 0, skipped: "table_missing" });
    return jsonResponse({ ok: false, error: "lookup_failed", message: String((e && e.message) || e).slice(0, 200) }, 500);
  }

  // ---- 구독자 조회 ----
  var subs = [];
  try {
    subs = await restSelect(supabaseUrl, serviceKey,
      "push_subscriptions?select=id,user_id,endpoint,p256dh,auth,notify_own_sms,notify_partner,enabled&household_id=eq." +
      encodeURIComponent(householdId) + "&enabled=eq.true&limit=200");
  } catch (e2) {
    var es2 = e2 && e2.status;
    if (es2 === 404 || (e2 && e2.code === "42P01")) return jsonResponse({ ok: true, configured: true, sent: 0, skipped: "table_missing" });
    return jsonResponse({ ok: false, error: "subscriptions_lookup_failed", message: String((e2 && e2.message) || e2).slice(0, 200) }, 500);
  }

  // ---- 받을 사람 고르기 (설정 토글 반영) ----
  //   sms    : 발신자 본인 구독 → notify_own_sms, 그 외 구성원 구독 → notify_partner (발신자 불명이면 모두 notify_own_sms)
  //   manual : 작성자 본인 제외, 같은 가구의 다른 구성원 중 notify_partner=true 만
  //   test   : 가구 전체 구독 (토글 무시)
  var targets = [];
  subs.forEach(function (s) {
    var sameAsActor = !!(actorUserId && s.user_id && String(s.user_id) === String(actorUserId));
    if (event === "test") { targets.push({ sub: s, own: sameAsActor }); return; }
    if (event === "sms") {
      if (actorUserId) {
        if (sameAsActor) { if (s.notify_own_sms !== false) targets.push({ sub: s, own: true }); }
        else if (s.notify_partner !== false) targets.push({ sub: s, own: false });
      } else if (s.notify_own_sms !== false) {
        targets.push({ sub: s, own: true });
      }
      return;
    }
    // manual — 본인 제외 · 상대만
    if (sameAsActor) return;
    if (s.notify_partner !== false) targets.push({ sub: s, own: false });
  });

  if (!targets.length) {
    return jsonResponse({ ok: true, configured: true, event: event, targets: 0, sent: 0, failed: 0, pruned: 0, errors: [] });
  }

  var kParam = puB64UrlEncode(vapidPubBytes);
  var results = await Promise.all(targets.map(async function (t) {
    var s = t.sub;
    try {
      var msg = puBuildPushMessage({
        event: event, own: t.own, actorName: actorName, amount: amount, kind: kind,
        merchant: merchant, categoryName: categoryName, bookName: bookName, cardName: cardName, txnId: txnId,
      });
      var payload = {
        title: msg.title, body: msg.body, kind: msg.kind,
        txnId: msg.txnId, householdId: householdId,
        icon: ICON_URL, badge: ICON_URL,
        tag: msg.txnId ? ("jeong-txn-" + msg.txnId) : "jeong-ledger-push",
        url: APP_URL + (msg.txnId ? ("?tx=" + encodeURIComponent(msg.txnId)) : ""),
      };
      var encBody = await puEncryptPushPayload(s.p256dh, s.auth, puUtf8(JSON.stringify(payload)));
      var jwt = await puCreateVapidJwt(s.endpoint, vapidSubject, vapidKey);
      var res = await fetch(s.endpoint, {
        method: "POST",
        headers: {
          "TTL": String(PUSH_TTL_SECONDS),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          "Urgency": "normal",
          "Authorization": "vapid t=" + jwt + ", k=" + kParam,
        },
        body: encBody,
        signal: timeoutSignal(10000),
      });
      var detail = "";
      try { detail = (await res.text() || "").slice(0, 200); } catch (_e) { /* ignore */ }
      if (res.status === 404 || res.status === 410) {
        await restDelete(supabaseUrl, serviceKey, "push_subscriptions?id=eq." + encodeURIComponent(s.id));
        return { ok: false, pruned: true, status: res.status };
      }
      if (res.ok) return { ok: true, status: res.status };
      return { ok: false, status: res.status, detail: detail };
    } catch (e) {
      return { ok: false, status: 0, detail: String((e && e.message) || e).slice(0, 200) };
    }
  }));

  var sent = 0, failed = 0, pruned = 0;
  var errors = [];
  results.forEach(function (r) {
    if (r.ok) sent += 1;
    else if (r.pruned) pruned += 1;
    else { failed += 1; if (errors.length < 5) errors.push({ status: r.status, detail: r.detail || "" }); }
  });

  return jsonResponse({
    ok: true, configured: true, event: event,
    targets: targets.length, sent: sent, failed: failed, pruned: pruned, errors: errors,
  });
});
