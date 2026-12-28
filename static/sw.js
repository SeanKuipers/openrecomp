/*
 * Recomp service worker: small and safe.
 * - /api/*, /login, /logout, /auth/*, /invite/*, /forgot-password, /webhooks/*, /download/*, /ad, /static/ad/*,
 *   /.well-known/*: never touched (always the network: auth cookies and live data stay fresh, nothing private is
 *   stored in the cache, a one-time invite or reset page never becomes the offline app shell, APK downloads and
 *   Digital Asset Links come straight from the server).
 * - Pages (navigations): the server's answer when it is quick (so a new deploy shows at once), else the kept app shell,
 *   so the app opens at once on a slow connection and also without signal. A newer build that comes in after that is
 *   kept for the next page load, and the open page hears about it ('new-build').
 * - /static/b/<build>/…: the app's own files. Every module of a build is fetched together, not only the screens opened
 *   before, and kept apart from other builds: a page never mixes old and new modules, and nothing is asked twice.
 * - Other /static/* and the manifest: network first with a cached fallback. Unversioned files are fetched with
 *   cache: 'no-cache': Cloudflare rewrites our `no-cache` header to `max-age=14400` for .js/.css, which would
 *   otherwise let the browser's HTTP cache serve files from the previous deploy for 4 hours.
 */
const CACHE = 'recomp-v6';
/** The files of one build: recomp-v6:<build>. The previous build stays too, for a page that is still open. */
const FILES = `${CACHE}:`;
const SHELL = '/__shell';
const BUILD = '/__build';
const PRECACHE = [
  '/static/app.css',
  '/static/app.js',
  '/static/icon.svg',
  '/manifest.webmanifest',
  ...['api', 'charts', 'day-store', 'dom', 'groceries', 'gym-store', 'hydration', 'meal-text', 'muscles', 'outbox', 'player', 'recorder', 'reorder', 'strength', 'supplements', 'timer', 'wearable'].map((m) => `/static/js/${m}.js`),
  ...['admin', 'body', 'checkin', 'food', 'health', 'pantry', 'settings', 'shopping', 'today', 'workout', 'workouts'].map((v) => `/static/js/views/${v}.js`),
];
/** How long the server may take for a page before the kept app shell is shown instead. */
const PATIENCE = 500;
/** While developing, the files change without a new build name: always ask the server first. */
const released = (build) => !['', 'dev', 'local'].includes(build);

/** The kept page and its build: { build, shell } or null. */
async function keptPage() {
  const c = await caches.open(CACHE);
  const [shell, build] = await Promise.all([c.match(SHELL), c.match(BUILD)]);
  return shell && build ? { shell, build: await build.text() } : null;
}

/** Fetch every file of a build, then store them together: never half of one build and half of another. */
async function keepFiles(build) {
  const at = (u) => (u.startsWith('/static/') ? u.replace('/static/', `/static/b/${encodeURIComponent(build)}/`) : u);
  const files = await Promise.all(PRECACHE.map(async (u) => [u, await fetch(new Request(at(u), { cache: 'no-cache' }))]));
  // no-store: the server is at another build by now (a deploy is under way).
  if (files.some(([, res]) => !res.ok || res.headers.get('cache-control') === 'no-store')) throw new Error('a file is missing');
  const c = await caches.open(FILES + build);
  await Promise.all(files.map(([u, res]) => c.put(u, res)));
}

/** Keep the app shell; when it is from another build than the kept one, fetch its files first. Resolves to the new build's name. */
async function keepShell(res) {
  const copy = res.clone();
  const build = /data-build="([^"]*)"/.exec(await res.text())?.[1];
  if (build === undefined) return;
  const before = (await keptPage())?.build;
  if (before !== build) await keepFiles(build);
  const c = await caches.open(CACHE);
  await c.put(SHELL, copy);
  await c.put(BUILD, new Response(build));
  if (before === build) return;
  const old = (await caches.keys()).filter((k) => k.startsWith(FILES) && k !== FILES + build && k !== FILES + before);
  await Promise.all(old.map((k) => caches.delete(k)));
  return build;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    // The app shell too: someone who opens the app for the first time may lose the signal before the second page.
    fetch(new Request('/', { cache: 'no-cache' }))
      .then((res) => (res.ok && !res.redirected ? keepShell(res) : undefined))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && !k.startsWith(FILES)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/* A push is only a wake-up call (src/reminders.ts): what to show is asked with this phone's own sign-in. Signed out, or
   someone else is signed in now: nothing is shown but a note, and this phone asks for no more of them. */
const askServer = (method, path, body) => fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function remind() {
  const sub = await self.registration.pushManager.getSubscription();
  const show = (r, date) => self.registration.showNotification(r.title, { body: r.body, tag: r.tag, icon: '/static/icon-192.png', badge: '/static/badge.png', data: { url: r.url, date, slots: r.slots }, actions: r.slots?.length ? [{ action: 'taken', title: r.slots.length > 1 ? 'All taken' : 'Taken' }] : [] });
  const res = await askServer('POST', '/api/reminders/due', { endpoint: sub?.endpoint }).catch(() => null);
  if (res?.ok) {
    const { date, reminders } = await res.json();
    return Promise.all(reminders.map((r) => show(r, date)));
  }
  if (res?.status !== 401 && res?.status !== 409) return show({ title: 'A reminder from Recomp', body: 'No connection just now. Tap to open.', tag: 'supplements', url: '/' });
  await sub?.unsubscribe();
  return show({ title: 'Reminders are off on this phone', body: 'Sign in and turn them on again in Settings.', tag: 'off', url: '/settings' });
}
self.addEventListener('push', (event) => event.waitUntil(remind()));

async function openApp(url) {
  const [open] = await self.clients.matchAll({ type: 'window' });
  if (!open) return self.clients.openWindow(url);
  await open.focus().catch(() => undefined);
  open.postMessage({ type: 'go', url });
}
self.addEventListener('notificationclick', (event) => {
  const { url = '/', date, slots = [] } = event.notification.data ?? {};
  event.notification.close();
  if (event.action !== 'taken') return event.waitUntil(openApp(url));
  const tick = Promise.all(slots.map((s) => askServer('PUT', '/api/supplements/log', { date, ...s, taken: true }).then((r) => r.ok))).then((ok) => {
    if (!ok.every(Boolean)) throw new Error('not saved');
  });
  event.waitUntil(
    tick
      .then(async () => (await self.clients.matchAll({ type: 'window' })).forEach((c) => c.postMessage({ type: 'ticked' })))
      .catch(() => self.registration.showNotification('Not saved', { body: 'Tap to open Recomp and tick it there.', tag: 'supplements', icon: '/static/icon-192.png', data: { url } })),
  );
});

const PRIVATE = /^\/(api|login|logout|auth|invite|forgot-password|webhooks|ad|static\/ad|download|\.well-known)(\/|$)/;

/** The server's page, or the kept app shell when there is no answer (in time). */
async function page(fromServer) {
  const kept = await keptPage();
  if (!kept) return fromServer.catch(offline);
  let timer;
  const late = new Promise((r) => (timer = setTimeout(r, PATIENCE)));
  const res = await Promise.race([fromServer.catch(() => undefined), late]);
  clearTimeout(timer);
  return res ?? kept.shell;
}
const offline = () => new Response('<!doctype html><title>Offline</title><p>Recomp is offline. Reconnect and reload.</p>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

/** A kept file of whichever build is the newest here. */
const keptFile = async (name) => {
  const kept = await keptPage();
  return kept ? (await caches.open(FILES + kept.build)).match(name) : undefined;
};

/** A file of a build: the kept one without asking the server; what isn't kept yet comes from the network. */
async function buildFile(req, build, name) {
  const sure = released(build);
  if (sure) {
    const kept = await caches.match(name, { cacheName: FILES + build });
    if (kept) return kept;
  }
  return fetch(sure ? req : new Request(req, { cache: 'no-cache' })).catch(async () => (await caches.match(name, { cacheName: FILES + build })) || Response.error());
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || PRIVATE.test(url.pathname)) return;

  if (req.mode === 'navigate') {
    const fromServer = fetch(req);
    event.waitUntil(
      fromServer
        // Keep only a real app shell (not a redirect to /login, not an error page).
        .then((res) => (res.ok && !res.redirected ? keepShell(res.clone()) : undefined))
        .then(async (build) => {
          if (build) for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'new-build', build });
        })
        .catch(() => undefined),
    );
    event.respondWith(page(fromServer));
    return;
  }

  const own = /^\/static\/b\/([^/]+)\/(.+)$/.exec(url.pathname);
  if (own) {
    event.respondWith(buildFile(req, decodeURIComponent(own[1]), `/static/${own[2]}`));
    return;
  }
  if (url.pathname.startsWith('/static/') || url.pathname === '/manifest.webmanifest') {
    // ?v=<build> files are immutable; everything else is revalidated with the server (a 304 when unchanged).
    const fresh = url.searchParams.has('v') ? req : new Request(req, { cache: 'no-cache' });
    event.respondWith(fetch(fresh).catch(async () => (await keptFile(url.pathname)) || Response.error()));
  }
});
