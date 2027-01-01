/* =============================================================================
 * 정가계부(jeong-ledger) 서비스 워커 — 웹 알림 표시 · 알림 클릭 시 앱 열기 · v26 백그라운드 푸시
 * -----------------------------------------------------------------------------
 *  - 앱이 열려 있을 때: 앱이 기록 알림을 서비스 워커의 showNotification 으로 표시한다.
 *  - v26 백그라운드 푸시(Web Push · VAPID): Supabase Edge Function send-push 가 보낸
 *    암호화 푸시(aes128gcm)를 브라우저가 풀어 아래 'push' 이벤트로 전달한다.
 *      · 앱을 완전히 닫아 둔 아이폰(홈 화면에 추가한 PWA) · PC 에서도 알림이 온다.
 *      · 알림을 누르면 앱을 열고 ?tx=<내역 id> 로 이동한다(패턴: APP_URL + '?tx=…').
 *      · 이미 열린 창이 있으면 그 창으로 ?tx= 주소를 열어 이동하고(지원 시) 포커스한다.
 *      · 앱에서 내역을 삭제하면 'jeong-close-notification' 메시지로 같은 tag 알림을 닫으려 시도한다.
 *        (아이폰 알림센터에 이미 뜬 알림은 원격으로 지울 수 없어, 앱이 열려 있을 때만 닫힌다)
 *  - 캐시(오프라인 저장)는 하지 않습니다 — fetch 가로채기 없음. 그래서 새 버전이
 *    배포되면 다음 접속에 바로 반영됩니다.
 * ============================================================================= */
'use strict';

var APP_URL = 'https://dmsgh5634-cell.github.io/jeong-ledger/';
var DEFAULT_ICON = 'icons/icon-192.png?v=30';

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

// Web Push(v26 서버 푸시) — 앱을 닫아도 도착하는 알림
self.addEventListener('push', function (event) {
  var payload = {};
  if (event && event.data) {
    try { payload = event.data.json() || {}; } catch (e) { payload = { body: event.data.text() }; }
  }
  var txnId = payload.txnId || payload.txId || null;
  var title = payload.title || '정가계부';
  var body = payload.body || payload.message || '새 내역이 기록됐어요';
  var options = {
    body: body,
    icon: payload.icon || DEFAULT_ICON,
    badge: payload.badge || DEFAULT_ICON,
    tag: payload.tag || (txnId ? 'jeong-txn-' + txnId : 'jeong-ledger-push'),
    data: {
      url: payload.url || (txnId ? APP_URL + '?tx=' + encodeURIComponent(txnId) : APP_URL),
      txnId: txnId,
      householdId: payload.householdId || null,
      kind: payload.kind || null
    }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// 알림 클릭 — 정가계부 창을 열거나 이미 열린 창을 ?tx=<내역 id> 로 이동 + 포커스
self.addEventListener('notificationclick', function (event) {
  var n = event.notification;
  if (n && typeof n.close === 'function') n.close();
  var data = (n && n.data) || {};
  var txnId = data.txnId || null;
  var target = data.url || (txnId ? APP_URL + '?tx=' + encodeURIComponent(txnId) : APP_URL);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (c && c.url && c.url.indexOf('dmsgh5634-cell.github.io/jeong-ledger') >= 0) {
          // 내역 id 가 있으면 그 주소(?tx=)로 이동시켜 해당 내역을 열게 한다(삭제됐으면 앱이 "삭제된 내역이에요" 안내).
          if (txnId && typeof c.navigate === 'function') {
            try {
              return c.navigate(target).then(function (nc) {
                return (nc && typeof nc.focus === 'function') ? nc.focus() : nc;
              }, function () {
                try { if (typeof c.postMessage === 'function') c.postMessage({ type: 'jeong-push-click', txnId: txnId, url: target }); } catch (e2) { /* ignore */ }
                return (typeof c.focus === 'function') ? c.focus() : null;
              });
            } catch (e1) { /* 아래 기본 처리 */ }
          }
          try {
            if (typeof c.postMessage === 'function') c.postMessage({ type: 'jeong-push-click', txnId: txnId, url: target });
          } catch (e3) { /* ignore */ }
          if (typeof c.focus === 'function') return c.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
      return null;
    }).catch(function () {
      if (self.clients.openWindow) return self.clients.openWindow(target);
    })
  );
});

// 앱에서 내역을 삭제하면 같은 tag('jeong-txn-<id>') 로 떠 있는 알림을 닫아 달라는 메시지(지원 브라우저만)
self.addEventListener('message', function (event) {
  var d = event && event.data;
  if (!d || d.type !== 'jeong-close-notification' || !d.tag) return;
  if (typeof self.registration.getNotifications !== 'function') return;
  event.waitUntil(
    self.registration.getNotifications({ tag: d.tag }).then(function (ns) {
      (ns || []).forEach(function (n) { try { n.close(); } catch (e) { /* ignore */ } });
    }).catch(function () { /* ignore */ })
  );
});
