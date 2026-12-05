// Offline support: the app shell is cached so the session runs with no signal.
// Bump CACHE (courtq-v4, courtq-v5, ...) whenever the files change, so phones load the new version.
const CACHE = 'courtq-v4';
const SHELL = [
  './', './index.html', './player.html', './scorer.html', './scorer.js', './join.html', './styles.css', './core.js', './checkin.js',
  './app.js', './player.js', './vendor/qrcode.js', './manifest.webmanifest', './icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    caches.match(event.request).then((hit) => hit || fetch(event.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(event.request, copy));
      return res;
    }).catch(() => caches.match('./index.html')))
  );
});
