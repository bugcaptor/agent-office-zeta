// 알림 전용 서비스 워커. 휴대전화 브라우저는 서비스 워커를 거쳐야만 알림을 띄운다.
// 누른 알림을 여는 일만 하고 캐시, 요청 가로채기, 외부 푸시는 다루지 않는다.
const PATH = /^\/(?:settings|p\/[\w-]+(?:\/tasks\/\d+)?)$/;

addEventListener('install', () => skipWaiting());
addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(open(e.notification.data?.path));
});

/** 그 탭이 이미 보여 주는지(here), 옮겨도 되는지(free), 쓰던 것이 있는지(busy). 멈춰 있는 탭은 대답하지 못한다(silent). */
const ask = (tab, path) => new Promise((ok) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = (e) => ok(e.data);
  setTimeout(() => ok('silent'), 400); // 누른 뒤 오래 지나면 브라우저가 초점을 옮겨 주지 않는다.
  tab.postMessage({ type: 'notification-ask', path }, [port2]);
});

async function open(path) {
  if (!PATH.test(path)) return;
  // 탭에 바로 연 첨부 파일은 화면이 아니다.
  const tabs = (await clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((c) => !new URL(c.url).pathname.startsWith('/api/'));
  const states = await Promise.all(tabs.map((tab) => ask(tab, path)));
  const tab = ['here', 'free', 'silent'].map((s) => tabs[states.indexOf(s)]).find(Boolean);
  if (tab) try { await tab.focus(); return tab.postMessage({ type: 'notification-open', path }); } catch { /* 그사이 닫혔으면 새로 연다 */ }
  await clients.openWindow(path);
}
