// Offline support for CourtQ.
// Live data (the /.netlify/functions API) is never cached: it always goes to the network.
// App files are fetched from the network first, so updates arrive as soon as they're deployed,
// and the saved copy is used only when the network is unavailable.
// Bump CACHE (courtq-v5, courtq-v6, ...) whenever the files change.
const CACHE = 'courtq-v5';
const SHELL = [
  './', './index.html', './player.html', './scorer.html', './scorer.js', './join.html',
  './styles.css', './core.js', './checkin.js', './app.js', './player.js',
  './vendor/qrcode.js', './manifest.webmanifest', './icon.svg'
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
  const url = new URL(event.request.url);

  // Never serve live session data from a saved copy.
  if (url.pathname.indexOf('/.netlify/functions/') === 0) return;

  event.respondWith(
    fetch(event.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(event.request, copy));
      }
      return res;
    }).catch(() => caches.match(event.request).then((hit) => hit || caches.match('./index.html')))
  );
});
