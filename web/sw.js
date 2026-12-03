// Service worker веб-версии SmartWallet: приложение открывается без интернета.
// Сначала сеть (чтобы обновления приходили сразу), без сети — сохранённая копия.
// BUILD подставляет tools/build-web.mjs — новая сборка получает новый кэш.
const BUILD = '__BUILD__';
const CACHE = 'smartwallet-' + BUILD;
// Заранее — только открытые файлы. Само приложение (index.html, сканер) сервер отдаёт лишь после
// активации, оно попадает в кэш при первом открытии.
const CORE = ['activation.html', 'web-bridge.js', 'manifest.webmanifest', 'icon.svg', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('smartwallet-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  // Чужие адреса (сервер ИИ и лицензий, проверка чеков) не кэшируем — только свои файлы
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(req)
      .then(res => {
        // Перенаправление на экран активации не сохраняем под именем приложения
        if (res.ok && !res.redirected && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then(hit => hit || caches.match('index.html')))
  );
});
