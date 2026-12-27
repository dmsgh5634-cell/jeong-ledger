/* =============================================================================
 * 정가계부(jeong-ledger) 서비스 워커 — 웹 알림 표시 · 알림 클릭 시 앱 열기
 * -----------------------------------------------------------------------------
 *  - 지금(베타): 앱이 열려 있을 때 기록 알림을 서비스 워커의 showNotification 으로
 *    표시하고, 알림을 누르면 정가계부를 엽니다(포커스).
 *  - v1.1 예정: VAPID 키 + Supabase Edge Function(Web Push)을 붙이면 앱을 완전히 닫은
 *    아이폰(홈 화면에 추가)에서도 아래 'push' 이벤트로 백그라운드 알림을 받을 수 있어요.
 *    (그때까지는 앱을 열어 둔 동안의 실시간 배너 + 브라우저 알림만 동작합니다.)
 *  - 캐시(오프라인 저장)는 하지 않습니다 — fetch 가로채기 없음. 그래서 새 버전이
 *    배포되면 다음 접속에 바로 반영됩니다.
 * ============================================================================= */
'use strict';

var APP_URL = 'https://dmsgh5634-cell.github.io/jeong-ledger/';
var DEFAULT_ICON = 'icons/icon-192.png?v=12';

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

// Web Push(v1.1 서버 푸시) — 앱을 닫아도 도착하는 알림
self.addEventListener('push', function (event) {
  var payload = {};
  if (event && event.data) {
    try { payload = event.data.json() || {}; } catch (e) { payload = { body: event.data.text() }; }
  }
  var title = payload.title || '정가계부';
  var body = payload.body || payload.message || '새 내역이 기록됐어요';
  var options = {
    body: body,
    icon: payload.icon || DEFAULT_ICON,
    badge: payload.badge || DEFAULT_ICON,
    tag: payload.tag || 'jeong-ledger-push',
    data: { url: payload.url || APP_URL, txnId: payload.txnId || null }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// 알림 클릭 — 정가계부 창을 열거나 이미 열린 창으로 포커스
self.addEventListener('notificationclick', function (event) {
  var n = event.notification;
  if (n && typeof n.close === 'function') n.close();
  var data = (n && n.data) || {};
  var target = data.url || APP_URL;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (c && c.url && c.url.indexOf('dmsgh5634-cell.github.io/jeong-ledger') >= 0 && typeof c.focus === 'function') {
          return c.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
      return null;
    }).catch(function () {
      if (self.clients.openWindow) return self.clients.openWindow(target);
    })
  );
});
