/** The frontend: static files (nested modules, service worker, manifest), caching, the shell, and CSP hygiene. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { login, startServer, TEST_ORIGIN, testEnv, type Server } from './helpers.ts';

testEnv();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let srv: Server;
let cookie = '';
before(async () => {
  srv = await startServer();
  cookie = await login(srv.base, 'dev');
});
after(() => srv.close());

const JS = /^text\/javascript/;

test('static files: top-level and nested modules with the right types and CSP', async () => {
  const cases: [string, RegExp][] = [
    ['/static/app.css', /^text\/css/],
    ['/static/app.js', JS],
    ['/static/login.js', JS],
    ['/static/js/api.js', JS],
    ['/static/js/dom.js', JS],
    ['/static/js/player.js', JS],
    ['/static/js/charts.js', JS],
    ['/static/js/strength.js', JS],
    ['/static/js/views/today.js', JS],
    ['/static/icon.svg', /^image\/svg\+xml/],
    ['/static/apple-touch-icon.png', /^image\/png/], // iPhones do not take an SVG
    ['/manifest.webmanifest', /^application\/manifest\+json/],
  ];
  for (const [p, type] of cases) {
    const r = await fetch(srv.base + p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type') ?? '', type, p);
    assert.match(r.headers.get('content-security-policy') ?? '', /script-src 'self'/, p);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', p);
    await r.arrayBuffer();
  }
});

test('every view the router can load exists and is served', async () => {
  const app = fs.readFileSync(path.join(ROOT, 'static/app.js'), 'utf8');
  const views = [...new Set([...app.matchAll(/view: '([a-z]+)'/g)].map((m) => m[1]!))];
  assert.ok(views.length >= 8, 'routes found');
  for (const v of views) {
    const r = await fetch(`${srv.base}/static/js/views/${v}.js`);
    assert.equal(r.status, 200, v);
    assert.match(r.headers.get('content-type') ?? '', JS, v);
    assert.match(await r.text(), /export default async function render/, v);
  }
});

test('service worker: served at the root scope, never cached by the browser', async () => {
  const r = await fetch(srv.base + '/sw.js');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', JS);
  assert.equal(r.headers.get('service-worker-allowed'), '/');
  assert.equal(r.headers.get('cache-control'), 'no-cache');
  const body = await r.text();
  assert.match(body, /addEventListener\('fetch'/);
  assert.match(body, /new Request\(req, \{ cache: 'no-cache' \}\)/, 'unversioned static files bypass a stale HTTP cache (Cloudflare sets max-age)');
  assert.match(body, /api\|login\|logout\|auth/, 'API and auth requests bypass the cache');
  assert.match(body, /download\|\\\.well-known/, 'APK downloads and Digital Asset Links bypass the service worker');
});

test('service worker: every module of the app is kept for use without signal, and it registers after a slow start', async () => {
  const { runInNewContext } = await import('node:vm');
  const sw = fs.readFileSync(path.join(ROOT, 'static/sw.js'), 'utf8');
  const kept: string[] = runInNewContext(/const PRECACHE = (\[[\s\S]*?\n\]);/.exec(sw)![1]!);
  const modules = walk(path.join(ROOT, 'static/js')).map((f) => '/static/' + path.relative(path.join(ROOT, 'static'), f).split(path.sep).join('/'));
  assert.deepEqual([...kept].filter((u) => u.startsWith('/static/js/')).sort(), modules.sort());
  for (const u of kept) assert.equal((await fetch(srv.base + u)).status, 200, u);
  // app.js waits for /api/me: the load event has usually fired by then, so registering must not depend on it.
  const app = fs.readFileSync(path.join(ROOT, 'static/app.js'), 'utf8');
  assert.match(app, /firstScreen\.finally\(\(\) => setTimeout\(register/);
  assert.doesNotMatch(app, /addEventListener\('load'/);
});

test('app shell: announces every module the screen needs, by the exact address the browser will ask for', async () => {
  const { modulesOf } = await import('../src/routes/pages.ts');
  assert.ok(modulesOf('js/views/today.js').includes('js/charts.js'));
  assert.ok(modulesOf('js/views/today.js').includes('js/dom.js'));
  for (const [page, view] of [['/', 'today'], ['/food', 'food'], ['/workout/12', 'workout'], ['/photos', 'body'], ['/progress', 'body'], ['/pantry', 'shopping']] as const) {
    const html = await (await fetch(srv.base + page, { headers: { Cookie: cookie } })).text();
    const links = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]!);
    assert.equal(new Set(links).size, links.length, `${page}: nothing twice`);
    for (const m of [...modulesOf('app.js'), ...modulesOf(`js/views/${view}.js`)]) assert.ok(links.some((l) => l.endsWith('/' + m)), `${page}: ${m}`);
    assert.ok(links.some((l) => new RegExp(`/static/b/[^/]+/js/views/${view}\\.js\\?v=`).test(l)), `${page}: the screen itself, with the ?v= the router asks for`);
    for (const l of links) assert.equal((await fetch(srv.base + l)).status, 200, l);
  }
});

test('caching: ETag revalidation (304) and no-cache for unversioned files', async () => {
  const r = await fetch(srv.base + '/static/js/dom.js');
  const etag = r.headers.get('etag');
  assert.ok(etag);
  assert.equal(r.headers.get('cache-control'), 'no-cache');
  await r.arrayBuffer();
  const again = await fetch(srv.base + '/static/js/dom.js', { headers: { 'If-None-Match': etag! } });
  assert.equal(again.status, 304);
  assert.equal(await again.text(), '');
  assert.match(again.headers.get('content-security-policy') ?? '', /default-src 'self'/);
});

test('static: traversal, dot-files, unknown types and folders are refused', async () => {
  for (const p of ['/static/js/%2e%2e/%2e%2e/src/config.ts', '/static/js/..%2f..%2fpackage.json', '/static/.hidden.js', '/static/js', '/static/js/views', '/static/%5c..%5cpackage.json', '/static/js//dom.js', '/static/nope.js']) {
    const r = await fetch(srv.base + p);
    assert.equal(r.status, 404, p);
    await r.arrayBuffer();
  }
});

test('login page and app shell: no inline scripts or styles, CSP on every page', async () => {
  const loginRes = await fetch(srv.base + '/login');
  assert.equal(loginRes.status, 200);
  assert.match(loginRes.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(loginRes.headers.get('content-security-policy') ?? '', /style-src 'self'/);
  const loginHtml = await loginRes.text();
  assert.match(loginHtml, /autocomplete="current-password"/);
  assert.match(loginHtml, /<script type="module" src="\/static\/login\.js\?v=/);

  const shellRes = await fetch(srv.base + '/', { headers: { Cookie: cookie } });
  assert.equal(shellRes.status, 200);
  assert.match(shellRes.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  const shell = await shellRes.text();
  assert.match(shell, /<script type="module" src="\/static\/b\/[^/"]+\/app\.js"/);
  assert.match(shell, /<link rel="stylesheet" href="\/static\/b\/[^/"]+\/app\.css">/);
  assert.match(shell, /<link rel="manifest" href="\/manifest\.webmanifest">/);

  for (const [name, html] of [
    ['login', loginHtml],
    ['shell', shell],
  ] as const) {
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, `${name}: no inline <script>`);
    assert.doesNotMatch(html, /<style[\s>]/, `${name}: no <style> blocks`);
    assert.doesNotMatch(html, /\sstyle=/, `${name}: no style attributes`);
    assert.doesNotMatch(html, /\son[a-z]+=/, `${name}: no inline event handlers`);
  }

  for (const p of ['/food', '/workouts', '/workout/1', '/body', '/metrics', '/photos', '/mounjaro', '/shopping', '/pantry', '/checkin', '/settings', '/today']) {
    const r = await fetch(srv.base + p, { headers: { Cookie: cookie } });
    assert.equal(r.status, 200, p);
    assert.match(await r.text(), /\/static\/b\/[^/"]+\/app\.js/, p);
  }
});

test('/: public Open Recomp starter page while signed out, CSP-clean, and serves landing assets', async () => {
  const r = await fetch(srv.base + '/', { redirect: 'manual' });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  const html = await r.text();
  assert.match(html, /Open Recomp/);
  assert.match(html, /id="lp-agent-prompt"/);
  assert.match(html, /Copy prompt/);
  assert.match(html, /<link rel="stylesheet" href="\/static\/landing\/landing\.css\?v=/);
  assert.match(html, /<script type="module" src="\/static\/landing\/landing\.js\?v=/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline <script>');
  assert.doesNotMatch(html, /<style[\s>]/, 'no <style> blocks');
  assert.doesNotMatch(html, /\sstyle=/, 'no style attributes');
  assert.doesNotMatch(html, /\son[a-z]+=/, 'no inline event handlers');
  assert.match(html, /<video[^>]+src="\/static\/landing\/demo\.mp4\?v=/);
  for (const [p, type] of [
    ['/static/landing/landing.css', /^text\/css/],
    ['/static/landing/landing.js', JS],
    ['/static/landing/poster.png', /^image\/png/],
    ['/static/landing/demo.mp4', /^video\/mp4/],
  ] as const) {
    const f = await fetch(srv.base + p);
    assert.equal(f.status, 200, p);
    assert.match(f.headers.get('content-type') ?? '', type, p);
    await f.arrayBuffer();
  }
});

test('/ad: the promo film is public, CSP-clean, and its files are served', async () => {
  const r = await fetch(srv.base + '/ad', { redirect: 'manual' });
  assert.equal(r.status, 200, 'no sign-in needed');
  assert.match(r.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  const html = await r.text();
  assert.match(html, /<script type="module" src="\/static\/ad\/ad\.js\?v=/);
  assert.match(html, /<link rel="stylesheet" href="\/static\/ad\/ad\.css\?v=/);
  assert.match(html, /<meta property="og:image" content="https:\/\/recomp\.example\.test\/static\/ad\/og\.png/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline <script>');
  assert.doesNotMatch(html, /<style[\s>]/, 'no <style> blocks');
  assert.doesNotMatch(html, /\sstyle=/, 'no style attributes');
  assert.equal((await fetch(srv.base + '/ad/')).status, 200);
  assert.match(html, /recomp\.example\.test/, 'outro shows the configured host');
  for (const [p, type] of [
    ['/static/ad/ad.js', JS],
    ['/static/ad/ad.css', /^text\/css/],
    ['/static/ad/music.mp3', /^audio\/mpeg/],
    ['/static/ad/og.png', /^image\/png/],
  ] as const) {
    const f = await fetch(srv.base + p);
    assert.equal(f.status, 200, p);
    assert.match(f.headers.get('content-type') ?? '', type, p);
    await f.arrayBuffer();
  }
  // every scene starts on a bar line of the 96 BPM soundtrack (2.5 s), and the scenes tile the film
  const scenes = [...html.matchAll(/data-start="([\d.]+)" data-end="([\d.]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.ok(scenes.length >= 8);
  scenes.forEach(([a, b], i) => {
    assert.equal(a! % 2.5, 0, `scene ${i} starts on a bar`);
    if (i) assert.equal(a, scenes[i - 1]![1], `scene ${i} follows the previous one`);
    assert.ok(b! > a!);
  });
  assert.equal(scenes.at(-1)![1], Number(html.match(/data-duration="([\d.]+)"/)![1]));
  // the app's pages stay private
  assert.equal((await fetch(srv.base + '/today', { redirect: 'manual' })).status, 302);
});

test('number fields: 37,5 stays 37.5 and 1,800 stays 1800, whatever language the browser has; scrolling changes nothing', async () => {
  const { keepNumbers } = await import(new URL('../static/js/dom.js', import.meta.url).href);
  const on: Record<string, ((e: any) => void)[]> = {};
  let left = 0;
  const input = { type: 'number', value: '', dispatchEvent: () => true, blur: () => left++ };
  const fire = (type: string, e: object) => on[type]?.forEach((fn) => fn({ target: input, ...e }));
  /** What a browser set to English does: whatever is not a digit, point or minus is dropped. */
  const insert = (text: string) => {
    input.value += text.replace(/[^\d.-]/g, '');
    fire('input', {});
  };
  keepNumbers({ activeElement: input, addEventListener: (type: string, fn: (e: any) => void) => (on[type] ??= []).push(fn), execCommand: (_: string, __: boolean, text: string) => insert(text) });
  const type = (parts: string[], { type: fieldType = 'number', safari = false } = {}) => {
    Object.assign(input, { type: fieldType, value: '' });
    fire('focusin', {});
    for (const data of parts) {
      let stopped = false;
      fire('keydown', { key: data });
      fire('beforeinput', { data: safari ? data.replace(',', '') : data, cancelable: true, preventDefault: () => (stopped = true) });
      if (!stopped) insert(data);
    }
    return input.value;
  };
  assert.equal(type([...'37,5']), '37.5', 'key by key');
  assert.equal(type([...'37,5'], { safari: true }), '37.5', 'Safari takes the comma out first');
  assert.equal(type(['82,4']), '82.4', 'pasted, or a whole suggestion');
  assert.equal(type([...'37.5']), '37.5');
  assert.equal(type([...'0,125']), '0.125');
  assert.equal(type([...'1,800']), '1800', 'three digits after it: thousands');
  assert.equal(type(['1,800']), '1800');
  assert.equal(type([...'1.234']), '1.234', 'a point typed as a point stays');
  assert.equal(type([...'37,5'], { type: 'text' }), '375', 'only number fields (the pretend browser drops it here)');
  Object.assign(input, { type: 'number', value: '824' });
  fire('compositionend', { data: '82,4' });
  assert.equal(input.value, '82.4', 'a keyboard that writes whole words');
  fire('wheel', {});
  assert.equal(left, 1, 'scrolling with the pointer on the field leaves it, so the browser does not change the number');
});

test('static media: Range requests (206/416), HEAD and Accept-Ranges', async () => {
  const url = srv.base + '/static/ad/music.mp3';
  const full = await fetch(url);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'audio/mpeg');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.match(full.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  const all = Buffer.from(await full.arrayBuffer());
  assert.ok(all.length > 1000);

  const part = await fetch(url, { headers: { Range: 'bytes=0-99' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 0-99/${all.length}`);
  assert.equal(part.headers.get('content-length'), '100');
  assert.equal(part.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), all.subarray(0, 100));

  const tail = await fetch(url, { headers: { Range: 'bytes=-50' } });
  assert.equal(tail.status, 206);
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), all.subarray(all.length - 50));
  const open = await fetch(url, { headers: { Range: `bytes=${all.length - 10}-` } });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get('content-range'), `bytes ${all.length - 10}-${all.length - 1}/${all.length}`);
  await open.arrayBuffer();
  const over = await fetch(url, { headers: { Range: `bytes=10-${all.length + 999}` } });
  assert.equal(over.headers.get('content-range'), `bytes 10-${all.length - 1}/${all.length}`, 'end is clamped');
  await over.arrayBuffer();

  const bad = await fetch(url, { headers: { Range: `bytes=${all.length}-` } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('content-range'), `bytes */${all.length}`);
  await bad.arrayBuffer();

  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(all.length));
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const nm = await fetch(url, { headers: { 'If-None-Match': full.headers.get('etag')! } });
  assert.equal(nm.status, 304);
});

/** Every file under a folder (recursively). */
function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

test('an older iPhone can read every script: no lookbehind in a regular expression (Safari before 16.4)', () => {
  const dir = path.join(ROOT, 'static');
  for (const f of fs.readdirSync(dir, { recursive: true }).map(String).filter((x) => x.endsWith('.js'))) assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), /\(\?<[=!]/, f);
});

test('CSP hygiene in the source: no inline styles, handlers or markup injection', () => {
  const files = [...walk(path.join(ROOT, 'static')), ...walk(path.join(ROOT, 'src/views'))].filter((f) => /\.(js|ts|html|svg)$/.test(f));
  assert.ok(files.length > 5);
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const rel = path.relative(ROOT, f);
    assert.doesNotMatch(src, /\bstyle=["']/, `${rel}: style attribute`);
    assert.doesNotMatch(src, /setAttribute\(\s*['"]style['"]/, `${rel}: setAttribute('style')`);
    assert.doesNotMatch(src, /\.style\.cssText/, `${rel}: style.cssText`);
    assert.doesNotMatch(src, /\son(click|change|input|submit|load|error)=["']/, `${rel}: inline event handler`);
    assert.doesNotMatch(src, /\b(eval|new Function)\(/, `${rel}: eval`);
    if (f.endsWith('.js')) {
      assert.doesNotMatch(src, /\.(innerHTML|outerHTML)\s*=/, `${rel}: innerHTML`);
      assert.doesNotMatch(src, /insertAdjacentHTML|document\.write/, `${rel}: HTML injection`);
      assert.doesNotMatch(src, /https?:\/\/(?!www\.w3\.org\/2000\/svg)/, `${rel}: external URL`);
    }
  }
});

test('styles: a box that should be narrow is not stretched by the width every text and number field has', () => {
  const css = fs.readFileSync(path.join(ROOT, 'static/app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const js = fs.readdirSync(path.join(ROOT, 'static/js'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(ROOT, 'static/js', f), 'utf8')).join('\n');
  const onFields = new Set([...js.matchAll(/h\('input', \{[^}]*?class: '([^']+)'/g)].flatMap((m) => m[1]!.split(' ')));
  assert.ok(onFields.has('fd-builder-serv') && onFields.has('sh-qty-edit'));
  // input[type='number'] { width: 100% } wins from a rule with only one class: such a rule needs its parent in front.
  const lost = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /(^|[;\s])width:/.test(m[2]!)).flatMap((m) => m[1]!.split(',')).map((x) => x.trim()).filter((x) => /^\.[\w-]+$/.test(x) && onFields.has(x.slice(1)) && x !== '.sr-only');
  assert.deepEqual(lost, []);
});

test('settings view: Android App card links the newest APK from /api/app, without inline styles', () => {
  const src = fs.readFileSync(path.join(ROOT, 'static/js/views/settings.js'), 'utf8');
  assert.match(src, /get\('\/api\/app'\)/);
  assert.match(src, /Get Android App \(APK v/);
  assert.match(src, /android\.latestUrl/);
  assert.doesNotMatch(src, /style:|\.style\b|innerHTML/);
});

test('settings view: every number the server knows is on the page once, and each range has its three fields', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'static/js/views/settings.js'), 'utf8');
  const { FIELDS } = await import('../src/settings.ts');
  const form = src.slice(src.indexOf('const GROUPS = ['), src.indexOf('const RANGES'));
  const shown = [...form.matchAll(/'([a-z]+[A-Z]\w+)'/g)].map((m) => m[1]!);
  assert.equal(new Set(shown).size, shown.length, 'no field twice');
  const numbers = Object.entries(FIELDS).filter(([, f]) => ['num', 'int', 'day'].includes(f.kind)).map(([k]) => k);
  assert.deepEqual([...shown].sort(), numbers.sort());
  for (const [, low, target, high] of form.matchAll(/, '(\w+)', '(\w+)', '(\w+)'\],/g)) {
    assert.match(low!, /Min$/);
    assert.match(high!, /Max$/);
    assert.doesNotMatch(target!, /M(in|ax)$/);
  }
});

test('lazy modules (views, the video player) load as ?v=<build>, and the service worker skips the HTTP cache', async () => {
  const app = fs.readFileSync(path.join(ROOT, 'static/app.js'), 'utf8');
  const dom = fs.readFileSync(path.join(ROOT, 'static/js/dom.js'), 'utf8');
  assert.match(app, /import\(`\.\/js\/views\/\$\{route\.view\}\.js\$\{BUILD_QUERY\}`\)/, 'views are imported versioned');
  assert.match(dom, /import\(`\.\/player\.js\$\{buildQuery\(\)\}`\)/, 'the player is imported versioned');
  assert.match(dom, /dataset\.build/, 'the version comes from the app shell');
  assert.match(app, /register\('\/sw\.js', \{ scope: '\/', updateViaCache: 'none' \}\)/);
  const shell = await fetch(srv.base + '/', { headers: { cookie } });
  assert.match(await shell.text(), /<div id="app" data-build="[^"]+"/);
  const r = await fetch(srv.base + '/static/js/player.js?v=test');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', JS);
  await r.arrayBuffer();
});

test('warm-up sets: only for the first heavy exercise of a muscle, lighter steps up to the working weight', async () => {
  const { warmUpFor } = await import(path.join(ROOT, 'static/js/muscles.js'));
  const ex = (name: string, weightKg: number | null, warm = false) => ({ name, sets: [...(warm ? [{ weightKg: 40, isWarmup: true }] : []), { weightKg, isWarmup: false }] });
  const day = [ex('Hack Squat', 185), ex('Machine Chest Press', 90), ex('Lat Pulldown', 50), ex('LifeFitness Leg Curl', 85), ex('Dumbbell Lateral Raise', 8), ex('Cable Tricep Pushdown', 60), ex('My own machine', 100)];
  const at = (i: number) => warmUpFor(day[i], day).map((s: any) => `${s.kg}x${s.reps}`).join(' ');
  assert.equal(at(0), '95x8 140x4');
  assert.equal(at(1), '45x8 70x4');
  assert.equal(at(2), '25x8 37.5x4', 'smaller steps for a lighter weight');
  assert.equal(at(3), '', 'hamstrings already worked in the squat');
  assert.equal(at(4), '', 'light');
  assert.equal(at(5), '', 'triceps already worked in the press');
  assert.equal(at(6), '', 'unknown muscles, not the first exercise');
  assert.equal(warmUpFor(ex('Hack Squat', 185, true), [ex('Hack Squat', 185, true)]).length, 0, 'has its own warm-up set');
  assert.equal(warmUpFor(ex('Pull-up', null), [ex('Pull-up', null)]).length, 0, 'bodyweight');
  const own = ex('My own machine', 100);
  assert.equal(warmUpFor(own, [own]).length, 2, 'unknown, but the first one of the day');
});

test('video player: phones can always start it, errors and silence fall back to YouTube controls', () => {
  const src = fs.readFileSync(path.join(ROOT, 'static/js/player.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'static/app.css'), 'utf8');
  // both YouTube origins, but only from our own iframe
  const m = /const YT_ORIGIN = (\/.+\/);/.exec(src);
  assert.ok(m, 'YT_ORIGIN regex');
  const re = new Function(`return ${m[1]}`)() as RegExp; // test-only: evaluates the literal from the source
  for (const ok of ['https://www.youtube-nocookie.com', 'https://www.youtube.com']) assert.ok(re.test(ok), ok);
  for (const bad of ['http://www.youtube.com', 'https://www.youtube.com.evil.example', 'https://evil.example', 'https://youtube.com']) assert.ok(!re.test(bad), bad);
  assert.match(src, /e\.source !== iframe\.contentWindow/);
  // the handshake starts on the frame's load event as well as on a timer
  assert.match(src, /iframe\.addEventListener\('load'/);
  // onError and a refused start are handled
  assert.match(src, /m\.event === 'onError'/);
  assert.match(src, /goNative\(/);
  assert.match(src, /expectPlay\(\)/);
  // until it plays, taps reach the iframe (a phone only starts the embed from a tap inside it)
  assert.match(css, /\.vp-gate \.vp-stage iframe \{ pointer-events: auto; \}/);
  assert.match(css, /\.vp-gate \.vp-shield \{ pointer-events: none; \}/);
  assert.match(css, /\.vp-native \.vp-stage iframe \{ pointer-events: auto; \}/);
  // the rotation is on the inner wrapper: Chrome forces transform: none on a fullscreen element
  assert.match(css, /\.vp\.rotated > \.vp-in \{[^}]*rotate\(90deg\)/);
  assert.doesNotMatch(css, /\.vp\.rotated \{/);
  // YouTube's seek/pause chrome (top title bar, bottom "More videos") is pushed off-stage except in native mode
  assert.match(src, /class: 'vp-frame'/);
  assert.match(css, /\.vp-stage iframe \{[^}]*top: -100%;[^}]*height: 300%;/);
  assert.match(css, /\.vp-native \.vp-frame iframe \{[^}]*top: 0;[^}]*height: 100%;/);
});

test('sheets hear the back gesture before the router does', async () => {
  // For popstate the window calls its listeners in the order they came: dom.js has to listen when it loads, before app.js.
  const g = globalThis as any;
  const heard: string[] = [];
  g.window = { addEventListener: (type: string) => heard.push(type) };
  try {
    await import(`../static/js/dom.js?back` as string);
  } finally {
    delete g.window;
  }
  assert.deepEqual(heard, ['popstate']);
  const app = fs.readFileSync(path.join(ROOT, 'static/app.js'), 'utf8');
  assert.ok(app.indexOf("from './js/dom.js'") < app.indexOf("addEventListener('popstate'"));
});

test('errors name a field in words, not as the API spells it', async () => {
  const { inWords } = await import(new URL('../static/js/dom.js', import.meta.url).href);
  assert.equal(inWords('proteinG must be at most 1000'), 'Protein must be at most 1000');
  assert.equal(inWords('proteinMin must not be above proteinMax'), 'Minimum protein must not be above maximum protein');
  assert.equal(inWords('bodyFatPct must be at least 3'), 'Body fat must be at least 3');
  assert.equal(inWords('durationMin must be at most 300'), 'Duration must be at most 300');
  assert.equal(inWords('a food called "myProtein iPhone bar" already exists'), 'A food called "myProtein iPhone bar" already exists');
  assert.equal(inWords('That is too large.'), 'That is too large.');
  assert.equal(inWords('Not saved: WeightKg must be at most 1000'), 'Not saved: weight must be at most 1000');
  assert.equal(inWords('Only JPEG, PNG or WebP photos are accepted'), 'Only JPEG, PNG or WebP photos are accepted');
});

test('hydration: the client knows every drink type, the export list every table, and the views use the card', async () => {
  const { DRINKS } = await import('../src/hydration.ts');
  const { TABLES } = await import('../src/db.ts');
  const client = fs.readFileSync(path.join(ROOT, 'static/js/hydration.js'), 'utf8');
  const types = [...client.matchAll(/\{ type: '([a-z_]+)', label: '([^']+)'/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(types, DRINKS.map((d) => [d.type, d.label]), 'static/js/hydration.js mirrors src/hydration.ts');
  const settings = fs.readFileSync(path.join(ROOT, 'static/js/views/settings.js'), 'utf8');
  const list = JSON.parse(/const TABLES = (\[[^\]]+\])/.exec(settings)![1]!.replace(/'/g, '"'));
  assert.deepEqual([...list].sort(), [...TABLES].sort(), 'Settings → CSV offers every table');
  assert.match(settings, /'hydrationGoalMl'/);
  for (const v of ['today', 'body']) assert.match(fs.readFileSync(path.join(ROOT, `static/js/views/${v}.js`), 'utf8'), /hydrationCard\(/, `${v}.js shows the hydration card`);
  const r = await fetch(srv.base + '/static/js/hydration.js', { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type')!, JS);
});

test('dates about a year or more away carry their year, the others stay short', async () => {
  const { addDays } = await import('../src/time.ts');
  const { dateDay, dateMonth, dateShort, relDay } = (await import(path.join(ROOT, 'static/js/dom.js'))) as any;
  const today = new Date().toLocaleDateString('sv');
  for (const n of [0, -30, -330, 330]) assert.doesNotMatch(dateDay(addDays(today, n)) + dateShort(addDays(today, n)), /\d{4}/);
  for (const n of [-350, -800, 400]) {
    const d = addDays(today, n);
    assert.match(dateShort(d), new RegExp(`^\\d+ [A-Z][a-z]+ ${d.slice(0, 4)}$`));
    assert.ok(dateDay(d).endsWith(` ${d.slice(0, 4)}`) && relDay(d, today) === dateDay(d));
  }
  assert.equal(dateMonth('2024-12-14'), 'Dec 2024');
  assert.deepEqual([dateShort(null), dateDay(null)], ['—', '—']);
});

test('food view: grams ↔ servings conversion (2 decimals, clamped to what the API accepts)', async () => {
  // A browser module with no top-level DOM use, so its pure helpers load in Node too.
  const { gramsToServings } = (await import(pathToFileURL(path.join(ROOT, 'static/js/views/food.js')).href)) as { gramsToServings: (g: number, per: number) => number };
  assert.equal(gramsToServings(185, 150), 1.23);
  assert.equal(gramsToServings(150, 150), 1);
  assert.equal(gramsToServings(75, 30), 2.5);
  assert.equal(gramsToServings(1, 150), 0.05, 'never below 0.05');
  assert.equal(gramsToServings(99_999, 10), 50, 'never above 50');
});

test('today view: the weigh-in is on top in the morning of regular weighers, and slips are caught', async () => {
  const { weighInDue, looksOff, untickedSupplements } = await import('../static/js/views/today.js' as string);
  const at = { date: '2026-12-21', hour: 7, todayKg: null, lastDate: '2026-12-20' };
  assert.equal(weighInDue(at), true);
  assert.equal(weighInDue({ ...at, hour: 12 }), false, 'not after noon');
  assert.equal(weighInDue({ ...at, todayKg: 87.3 }), false, 'done for today');
  assert.equal(weighInDue({ ...at, lastDate: null }), false, 'never weighed in: not pushed');
  assert.equal(weighInDue({ ...at, lastDate: '2026-12-07' }), true, 'two weeks is still a habit');
  assert.equal(weighInDue({ ...at, lastDate: '2026-12-06' }), false);
  assert.equal(looksOff(78.1, 87.1), true);
  assert.equal(looksOff(86.4, 87.1), false);
  assert.equal(looksOff(87.1, null), false, 'the first weigh-in has nothing to compare with');

  const still = untickedSupplements([
    { id: 1, name: 'Creatine', active: true, slots: [{ id: 1, label: 'AM', remindAfterHour: 18, taken: true }, { id: 2, label: 'PM', remindAfterHour: 18, taken: false }] },
    { id: 2, name: 'Magnesium', active: true, slots: [{ id: 3, label: 'Daily', remindAfterHour: 20, taken: false }] },
    { id: 3, name: 'Vitamin D3', active: true, slots: [{ id: 4, label: 'Daily', remindAfterHour: null, taken: false }] },
    { id: 4, name: 'Done Med', active: true, slots: [{ id: 5, label: 'Daily', remindAfterHour: null, taken: true }] },
    { id: 5, name: 'Archived Med', active: false, slots: [{ id: 6, label: 'AM', remindAfterHour: null, taken: true }, { id: 7, label: 'PM', remindAfterHour: null, taken: false }] },
  ]);
  assert.deepEqual(
    still.map((it: { name: string; slots: { label: string }[] }) => [it.name, it.slots.map((s) => s.label)]),
    [
      ['Creatine', ['PM']],
      ['Magnesium', ['Daily']],
      ['Vitamin D3', ['Daily']],
    ],
    'includes every active unticked slot regardless of reminder hour, skips ticked and archived items',
  );
  assert.deepEqual(untickedSupplements([]), []);
});

test('food view: barcode scanning stays CSP-clean (camera + BarcodeDetector, lookup on our own server)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'static/js/views/food.js'), 'utf8');
  assert.match(src, /getUserMedia\(\{ video: \{ facingMode: 'environment' \}/);
  assert.match(src, /new window\.BarcodeDetector\(\{ formats \}\)/);
  for (const f of ['ean_13', 'ean_8', 'upc_a', 'upc_e']) assert.ok(src.includes(`'${f}'`), f);
  assert.match(src, /getTracks\(\) \?\? \[\]\) t\.stop\(\)/, 'camera tracks are stopped');
  assert.match(src, /onClose: \(\) => \{\s*stop\(\);/, 'closing the sheet stops the camera');
  assert.match(src, /get\(`\/api\/foods\/barcode\/\$\{digits\}`\)/, 'products are looked up through our API');
  assert.doesNotMatch(src, /openfoodfacts/i, 'the browser never talks to Open Food Facts (connect-src stays self)');
  assert.match(src, /Barcode number/, 'a manual barcode field for browsers without BarcodeDetector');
  // quick macros and saved meals in the gap tab
  assert.match(src, /'Quick macros'/);
  assert.match(src, /saveToLibrary: save\.checked/);
  assert.match(src, /\/api\/saved-meals\/\$\{c\.savedMealId\}\/log/);
  const today = fs.readFileSync(path.join(ROOT, 'static/js/views/today.js'), 'utf8');
  assert.match(today, /d\.quickMeals/);
  assert.match(today, /\/api\/saved-meals\/\$\{m\.savedMealId\}\/log/);
  const css = fs.readFileSync(path.join(ROOT, 'static/app.css'), 'utf8');
  for (const c of ['.fd-amount-head', '.fd-scan-cam', '.fd-scan-video', '.fd-combo-meal-name', '.chip.meal-pill']) assert.ok(css.includes(c), c);
});

test('CSP: camera and microphone are allowed for this origin only, and connect-src stays self', async () => {
  const r = await fetch(srv.base + '/login');
  await r.arrayBuffer();
  assert.match(r.headers.get('permissions-policy') ?? '', /camera=\(self\)/);
  assert.match(r.headers.get('permissions-policy') ?? '', /microphone=\(self\)/, 'sound for self-recorded videos');
  assert.match(r.headers.get('content-security-policy') ?? '', /media-src 'self' blob:;/, 'recorded takes play back from blob: URLs');
  assert.match(r.headers.get('content-security-policy') ?? '', /connect-src 'self';/);
});

test('workout recap: change against last time, the record, and the weight for next time', async () => {
  const { recap } = (await import(pathToFileURL(path.join(ROOT, 'static/js/strength.js')).href)) as { recap: (ex: any) => any };
  const set = (weightKg: number | null, reps: number | null, extra = {}) => ({ weightKg, reps, isWarmup: false, completed: true, ...extra });
  const ex = (sets: any[], last: any[] | null, extra = {}) => ({ targetSets: 3, repMin: 8, repMax: 12, progression: { incrementKg: 2.5 }, previous: last && { date: '2026-12-15', sets: last }, pr: { bestWeightKg: 40, bestE1rmKg: 52 }, sets, ...extra });
  assert.equal(recap(ex([set(40, 8, { completed: false }), set(20, 10, { isWarmup: true })], null)), null, 'nothing done');
  assert.deepEqual(recap(ex([set(40, 8)], null, { pr: { bestWeightKg: null, bestE1rmKg: null } })), { change: { dir: 0, text: 'First time' }, record: null, next: null });
  const heavier = recap(ex([set(42.5, 8), set(40, 8)], [set(40, 8), set(40, 8)]));
  assert.deepEqual(heavier.change, { dir: 1, text: '+2.5 kg' });
  assert.equal(heavier.record.set.weightKg, 42.5);
  assert.equal(heavier.record.pr.weight, true);
  assert.equal(heavier.next, null, 'not every set at the top of the range');
  assert.deepEqual(recap(ex([set(40, 9), set(40, 8)], [set(40, 8), set(40, 8), set(40, 8)])).change, { dir: 1, text: '+1 rep' }, 'reps compare over the sets both have');
  assert.deepEqual(recap(ex([set(40, 8), set(40, 8)], [set(40, 8), set(40, 8), set(40, 8)])).change, { dir: -1, text: '−1 set' });
  assert.deepEqual(recap(ex([set(null, 12)], [set(null, 12), set(20, 5, { isWarmup: true })])).change, { dir: 0, text: 'Same' }, 'bodyweight; warm-ups do not count');
  assert.equal(recap(ex([set(40, 12), set(40, 13), set(40, 12)], [set(40, 10)])).next, 42.5);
  assert.equal(recap(ex([set(40, 12), set(40, 12)], null)).next, null, 'fewer sets than planned');
});

test('gym views: strength trend sheet, live PRs, ± steppers, machine-busy swap and wake lock are wired up', () => {
  const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const strength = read('static/js/strength.js');
  assert.match(strength, /\/api\/workouts\/exercises\/history/);
  assert.match(strength, /lineChart\(/);
  assert.match(strength, /openSheet\(/);
  for (const label of ['Top weight', 'Est. 1RM', 'Volume']) assert.ok(strength.includes(`'${label}'`), `trend toggle: ${label}`);
  assert.match(strength, /reps === 1 \? weightKg : weightKg \* \(1 \+ reps \/ 30\)/, 'Epley, as on the server');

  const hub = read('static/js/views/workouts.js');
  assert.match(hub, /import \{ openTrend, strengthCard \} from '\.\.\/strength\.js'/);
  assert.match(hub, /openTrend\(ex\.name\)/, 'trend button on each exercise');
  assert.match(strength, /openTrend\(l\.name\)/, 'and on each lift of the overview');
  assert.match(hub, /icon\('chart'\)/);

  const w = read('static/js/views/workout.js');
  assert.match(w, /openTrend\(ex\.name\)/, 'trend button on each exercise');
  assert.match(w, /prOf\(set, ex\.pr\)/, 'live PR badge against the baseline');
  assert.match(w, /New PR!/);
  assert.match(w, /navigator\.wakeLock\.request\('screen'\)/);
  assert.match(w, /addEventListener\('visibilitychange'/, 'the lock is taken again on return');
  assert.match(w, /removeEventListener\('visibilitychange'/);
  assert.match(w, /ctx\.onCleanup\(\(\) => \{[\s\S]*?releaseWake\(\)/, 'released when leaving the page');
  assert.match(w, /Keep screen on/);
  assert.match(w, /localStorage\.setItem\(WAKE_KEY/);
  assert.match(w, /\/swap-exercise`/);
  assert.match(read('static/js/gym-store.js'), /'\/api\/workouts\/exercises\/known'/);
  assert.match(w, /refreshKnown\(\)/, 'the list to swap from is on the phone, and refreshed when it can be');
  assert.match(w, /bumpWeight\(-step\)/);
  assert.match(w, /bumpReps\(1\)/);
  for (const src of [strength, hub, w]) assert.doesNotMatch(src, /style:|\.style\b|innerHTML/);

  const css = read('static/app.css');
  for (const c of ['.gy-pr', '.gy-step', '.gy-adj', '.gy-wake', '.gy-swapped', '.st-chart']) assert.ok(css.includes(c), `css: ${c}`);
});

test('active workout: one exercise open at a time, the next one a tap away, later sets follow a changed weight', () => {
  const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const w = read('static/js/views/workout.js');
  assert.match(w, /showAll \|\| ex\.name === openName \? exerciseCard\(ex\) : exerciseLine\(ex\)/);
  assert.match(w, /localStorage\.setItem\(ALL_KEY/, 'whoever wants them all open keeps that');
  assert.match(w, /timerBar\(\{ next: upNext \}\)/);
  assert.match(w, /carryWeight\(ex, set, planned, list\)/);
  assert.match(w, /later\.completed \|\| later\.isWarmup \|\| later\.weightKg !== planned/, 'only sets with the same plan');
  for (const c of ['.gy-line', '.gy-on', '.gy-timer-next']) assert.ok(read('static/app.css').includes(c), `css: ${c}`);
});

test('exercise reorder helpers: moveIndex moves one item, computeDropIndex measures each card by its own midpoint', async () => {
  const { moveIndex, computeDropIndex } = (await import(new URL('../static/js/reorder.js', import.meta.url).href)) as {
    moveIndex: (list: string[], from: number, to: number) => string[];
    computeDropIndex: (rects: { top: number; bottom: number; height?: number }[], pointerY: number, from: number) => number;
  };

  // moveIndex: a new array, never the same one, and the input is left alone.
  const base = ['a', 'b', 'c', 'd', 'e'];
  const copy = [...base];
  const forward = moveIndex(base, 1, 3);
  assert.deepEqual(forward, ['a', 'c', 'd', 'b', 'e'], 'moving forward');
  assert.notEqual(forward, base);
  assert.deepEqual(base, copy, 'the input is not mutated');
  const backward = moveIndex(base, 3, 1);
  assert.deepEqual(backward, ['a', 'd', 'b', 'c', 'e'], 'moving backward');
  assert.notEqual(backward, base);
  assert.deepEqual(base, copy, 'still not mutated');
  assert.deepEqual(moveIndex(base, 0, 4), ['b', 'c', 'd', 'e', 'a'], 'first to last');
  assert.deepEqual(moveIndex(base, 4, 0), ['e', 'a', 'b', 'c', 'd'], 'last to first');
  const same = moveIndex(base, 2, 2);
  assert.deepEqual(same, base, 'same index: nothing moves');
  assert.notEqual(same, base, 'but it is still a copy');
  for (const [from, to] of [[-1, 2], [0, 5], [5, 0], [2, -1], [0, 10], [10, 0], [1.5, 2], [0, Number.NaN], [0, Number.POSITIVE_INFINITY]] as const) {
    const r = moveIndex(base, from, to);
    assert.deepEqual(r, base, `out of bounds or not whole: from ${from} to ${to}`);
    assert.notEqual(r, base);
  }
  assert.deepEqual(moveIndex(['only'], 0, 0), ['only'], 'one item');
  assert.deepEqual(moveIndex(['only'], 0, 1), ['only'], 'one item, target outside');
  assert.deepEqual(moveIndex([], 0, 0), [], 'empty list');

  const drop = (rects: { top: number; bottom: number; height?: number }[], pointerY: number, from: number) => computeDropIndex(rects, pointerY, from);

  // Equal heights (60 px rows, midpoints 30/90/150/210).
  const eq = [0, 60, 120, 180].map((top) => ({ top, bottom: top + 60, height: 60 }));
  assert.equal(drop(eq, 0, 0), 0, 'own midpoint is skipped');
  assert.equal(drop(eq, 29, 0), 0);
  assert.equal(drop(eq, 31, 0), 0, 'the dragged card does not count its own midpoint');
  assert.equal(drop(eq, 91, 0), 1, 'past the second card midpoint');
  assert.equal(drop(eq, 151, 0), 2);
  assert.equal(drop(eq, 211, 0), 3);
  assert.equal(drop(eq, 40, 2), 1, 'own midpoint skipped, the first card passed');
  assert.equal(drop(eq, 90, 2), 1, 'exactly on a midpoint has not passed it');
  assert.equal(drop(eq, 91, 2), 2);
  assert.equal(drop(eq, -100, 3), 0, 'above the first card');
  assert.equal(drop(eq, 10_000, 0), 3, 'below the last card');

  // Variable heights: one tall open card (300 px) over short collapsed lines (62 px); midpoints 150/339/409/479.
  const mixed = [
    { top: 0, bottom: 300, height: 300 },
    { top: 308, bottom: 370, height: 62 },
    { top: 378, bottom: 440, height: 62 },
    { top: 448, bottom: 510, height: 62 },
  ];
  assert.equal(drop(mixed, 149, 1), 0, 'a short line dragged above the tall card midpoint goes to the top');
  assert.equal(drop(mixed, 151, 1), 1, 'just below the tall midpoint it stays under the tall card');
  assert.equal(drop(mixed, 340, 0), 1, 'the tall card passes the first short line at its midpoint');
  assert.equal(drop(mixed, 409, 0), 1, 'not yet past the second short line at exactly its midpoint');
  assert.equal(drop(mixed, 410, 0), 2, 'a short line gives way at its own middle, not before');
  assert.equal(drop(mixed, 480, 0), 3, 'down to the bottom');
  assert.equal(drop(mixed, 149, 3), 0, 'a short line dragged up past the tall card midpoint goes above it');
  assert.equal(drop(mixed, 151, 3), 1, 'just below the tall midpoint lands right under it');
  assert.equal(drop(mixed, 340, 3), 2, 'past the first short line, not yet the second');
  // Without a height, bottom - top is used.
  const noHeight = [{ top: 0, bottom: 100 }, { top: 100, bottom: 200 }];
  assert.equal(drop(noHeight, 120, 0), 0);
  assert.equal(drop(noHeight, 160, 0), 1);

  // Boundaries and tiny lists.
  const one = [{ top: 10, bottom: 70, height: 60 }];
  for (const y of [-50, 0, 40, 70, 1000]) assert.equal(drop(one, y, 0), 0, `single item at ${y}`);
  for (const y of [-50, 0, 123, 1000]) assert.equal(drop([], y, 0), 0, `empty list at ${y}`);
});

test('exercise reorder: grips, phone reorder and styles are wired up, without inline styles', () => {
  const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const dom = read('static/js/dom.js');
  assert.match(dom, /\bgrip:\s*\[/, 'a grip icon for the drag handles');
  assert.ok(dom.includes('M9 6h.01') && dom.includes('M15 18h.01'), 'the grip icon is the two columns of dots');

  for (const file of ['static/js/views/workouts.js', 'static/js/views/workout.js']) {
    const src = read(file);
    assert.match(src, /import \{[^}]*\battachReorder\b[^}]*\} from '\.\.\/reorder\.js'/, `${file}: imports attachReorder from ../reorder.js`);
    assert.match(src, /import \{[^}]*\bmoveIndex\b[^}]*\} from '\.\.\/reorder\.js'/, `${file}: imports moveIndex from ../reorder.js`);
    assert.ok(src.includes("'[data-drag-handle]'"), `${file}: listens for the drag handles`);
    assert.ok(src.includes("'data-drag-handle': '1'"), `${file}: draws the drag handles`);
    assert.match(src, /gy-drag-handle/, `${file}: the handle is styled`);
    assert.match(src, /attachReorder\(/, `${file}: attaches the reorder engine`);
    assert.doesNotMatch(src, /style:|\.style\b|innerHTML/, `${file}: CSP-clean`);
  }

  const w = read('static/js/views/workout.js');
  assert.match(w, /reorderOnPhone\(/, 'the phone reorders first');
  assert.match(w, /send\('POST', `\/api\/workouts\/sessions\/\$\{realId\(id\)\}\/reorder-exercises`, \{ order \}\)/, 'then the server hears about it');

  const css = read('static/app.css');
  for (const c of ['.gy-drag-handle', '.gy-drag-active', '.gy-drag-shifting', '.gy-tex-row', '.gy-line-btn']) assert.ok(css.includes(c), `css: ${c}`);
});

test('exercise reorder: reorderOnPhone takes names by position, so two cards with the same name are consumed in turn', async () => {
  const store = new Map<string, string>();
  const g = globalThis as any;
  const had = Object.getOwnPropertyDescriptor(g, 'localStorage');
  Object.defineProperty(g, 'localStorage', { configurable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, String(v)), removeItem: (k: string) => store.delete(k) } });
  try {
    const gym = (await import(new URL('../static/js/gym-store.js', import.meta.url).href)) as any;
    gym.startGymStore(7);
    const ex = (id: number, name: string) => ({ id, name, sets: [], sortOrder: 99 });
    const names = (d: any) => d.exercises.map((e: any) => e.name);
    const ids = (d: any) => d.exercises.map((e: any) => e.id);

    // A name listed twice takes the first two cards of that name in turn; the card in between keeps its listed place.
    const d = { session: { id: 1, exerciseOrder: [] }, exercises: [ex(1, 'Press'), ex(2, 'Row'), ex(3, 'Press'), ex(4, 'Squat')] };
    gym.reorderOnPhone(d, ['Press', 'Row', 'Press']);
    assert.deepEqual(ids(d), [1, 2, 3, 4], 'positional: Press #1, Row, Press #2; a name->rank map would have grouped both Press cards first');
    assert.deepEqual(names(d), ['Press', 'Row', 'Press', 'Squat'], 'Squat was not listed and follows the listed ones');
    assert.deepEqual(d.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3]);
    assert.deepEqual(d.session.exerciseOrder, ['Press', 'Row', 'Press'], 'the repeated name is kept, in sync with the server');

    // Case and surrounding spaces do not matter; a listed name that has no card left is simply skipped.
    const d2 = { session: { id: 2, exerciseOrder: [] }, exercises: [ex(1, 'Press'), ex(2, 'Row'), ex(3, ' press '), ex(4, 'Squat')] };
    gym.reorderOnPhone(d2, [' press ', 'Squat', 'PRESS', 'PRESS']);
    assert.deepEqual(ids(d2), [1, 4, 3, 2]);
    assert.deepEqual(d2.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3]);
    assert.deepEqual(d2.session.exerciseOrder, ['press', 'Squat', 'PRESS', 'PRESS'], 'trimmed, repeats kept');

    // The kept copy on the phone is in the same order.
    const kept = JSON.parse(store.get('recomp.gym.7.workout')!);
    assert.deepEqual(kept.exercises.map((e: any) => e.id), [1, 4, 3, 2]);
    assert.deepEqual(kept.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3]);
    assert.deepEqual(kept.session.exerciseOrder, ['press', 'Squat', 'PRESS', 'PRESS']);

    // One exercise: still put in order and numbered when there is something to apply.
    const one = { session: { id: 3, exerciseOrder: [] }, exercises: [ex(9, 'Only')] };
    assert.equal(gym.reorderOnPhone(one, [' only ']), one);
    assert.deepEqual(one.session.exerciseOrder, ['only']);
    assert.equal(one.exercises[0]!.sortOrder, 0);

    // Nothing to apply (blank names, no names, not a list): the workout is left as it was.
    const same = { session: { id: 4, exerciseOrder: ['B'] }, exercises: [ex(1, 'A'), ex(2, 'B')] };
    for (const empty of [[], ['  ', ''], null, undefined, 'A']) assert.equal(gym.reorderOnPhone(same, empty), same);
    assert.deepEqual(ids(same), [1, 2]);
    assert.deepEqual(same.session.exerciseOrder, ['B'], 'left alone');
  } finally {
    const gym = (await import(new URL('../static/js/gym-store.js', import.meta.url).href)) as any;
    gym.startGymStore(null);
    if (had) Object.defineProperty(g, 'localStorage', had);
    else delete g.localStorage;
  }
});

test('rest timer: goes on after the app was closed, and an old one is not picked up', async () => {
  const store = new Map<string, string>();
  const g = globalThis as any;
  const had = Object.getOwnPropertyDescriptor(g, 'localStorage');
  Object.defineProperty(g, 'localStorage', { configurable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, String(v)), removeItem: (k: string) => store.delete(k) } });
  const open = (n: number) => import(`../static/js/timer.js?rest=${n}`) as Promise<any>;
  try {
    const one = await open(1);
    one.start(120);
    assert.ok(JSON.parse(store.get('recomp.rest')!).endAt > Date.now() + 110_000);
    const two = await open(2);
    assert.ok(two.remaining() > 110_000 && two.remaining() <= 120_000, 'still counting');
    two.pause();
    assert.equal(store.has('recomp.rest'), false, 'paused: nothing to go on with');
    store.set('recomp.rest', JSON.stringify({ total: 90_000, endAt: Date.now() - 1000 }));
    assert.equal((await open(3)).remaining(), 90_000, 'an old one is over');
    store.set('recomp.rest', 'nonsense');
    const four = await open(4);
    assert.equal(four.remaining(), 90_000);
    four.plan(150);
    assert.equal(four.remaining(), 150_000, 'the rest of the exercise that is open');
    four.start();
    four.plan(60);
    assert.ok(four.remaining() > 140_000, 'a running rest is left alone');
    four.addTime(-20);
    four.pause();
    four.plan(60);
    assert.ok(four.remaining() > 120_000, 'a paused one too');
    four.plan(60, true);
    assert.equal(four.remaining(), 60_000, 'until the next set is done');
  } finally {
    if (had) Object.defineProperty(g, 'localStorage', had);
    else delete g.localStorage;
  }
});

test('rest timer: ends on any page of the app, with a way back to the workout', async () => {
  const texts: string[] = [];
  class El {
    children = [];
    classList = { add() {} };
    isConnected = true;
    append = (...x: unknown[]) => texts.push(...x.filter((t) => typeof t === 'string'));
    setAttribute() {}
    addEventListener() {}
    remove() {}
  }
  const el = () => new El();
  const g = globalThis as any;
  const wait = setTimeout;
  const had = ['localStorage', 'document', 'Node', 'setTimeout'].map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const);
  const store = new Map([['recomp.rest', JSON.stringify({ total: 90_000, endAt: Date.now() + 300 })]]);
  Object.defineProperty(g, 'localStorage', { configurable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
  Object.defineProperty(g, 'document', { configurable: true, value: { createElement: el, createElementNS: el, createTextNode: String, querySelectorAll: () => [], body: el(), hidden: false } });
  g.Node = El;
  g.setTimeout = (fn: () => void, ms: number) => wait(fn, ms).unref(); // the message closes by itself, after this test
  try {
    const timer = (await import(`../static/js/timer.js?rest=5` as string)) as any;
    timer.addTime(0); // no bar on screen: another page is open
    assert.ok(timer.remaining() > 0);
    await new Promise((r) => wait(r, 900));
    assert.equal(timer.remaining(), 0);
    assert.equal(store.has('recomp.rest'), false, 'over, not waiting for the workout page');
    assert.match(texts.join('|'), /Rest done/);
    assert.match(texts.join('|'), /Open/);
  } finally {
    for (const [k, d] of had) d ? Object.defineProperty(g, k, d) : delete g[k];
  }
});

test('body photos: in-app camera sheet uses getUserMedia, stops tracks on close, and stays CSP-clean', () => {
  const src = fs.readFileSync(path.join(ROOT, 'static/js/views/body.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'static/app.css'), 'utf8');
  assert.match(src, /function openPhotoCamera\(\)/);
  assert.match(src, /navigator\.mediaDevices\.getUserMedia/);
  assert.match(src, /getTracks\(\) \?\? \[\]\) t\.stop\(\)/, 'camera tracks are stopped');
  assert.match(src, /onClose: \(\) => \{[\s\S]*?stopStream\(\)/, 'closing the sheet stops the camera');
  assert.match(src, /Ghost guide/, 'previous pose ghost overlay supported');
  assert.match(src, /Use device camera instead/, 'system camera fallback available');
  assert.doesNotMatch(src, /style:|\.style\b|innerHTML/);
  for (const c of ['.bd-cam-box', '.bd-cam-video', '.bd-cam-ghost', '.bd-cam-count']) assert.ok(css.includes(c), `css: ${c}`);
});

test('video recorder: small/no preview while recording, local-only save, tracks stopped, guarded close, CSP-clean', async () => {
  const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const src = read('static/js/recorder.js');
  const css = read('static/app.css');
  assert.match(src, /export function openVideoRecorder\(/);
  assert.match(src, /new MediaRecorder\(stream/);
  assert.match(src, /getTracks\(\) \?\? \[\]\) t\.stop\(\)/, 'camera tracks are stopped');
  assert.match(src, /onClose: \(\) => \{[\s\S]*?stopStream\(\)/, 'closing the sheet stops the camera');
  assert.match(src, /beforeClose: \(\) =>/, 'an unsaved take is not thrown away by one stray tap');
  assert.match(src, /navigator\.wakeLock\?\.request\('screen'\)/, 'screen stays on while recording');
  assert.match(src, /download: take\.name/, 'saved on the phone');
  assert.doesNotMatch(src, /\bapi\(|\bpost\(|fetch\(/, 'recordings are never uploaded');
  assert.doesNotMatch(src, /style:|\.style\b|innerHTML/);
  for (const c of ['.vr-stage.rec .vr-cam', '.vr-stage.rec.nopeek .vr-cam', '.vr-sheet [hidden]', '.vr-review-video']) assert.ok(css.includes(c), `css: ${c}`);
  // both entry points load it lazily and versioned
  for (const v of ['static/js/views/workouts.js', 'static/js/views/workout.js']) assert.match(read(v), /import\(`\.\.\/recorder\.js\$\{buildQuery\(\)\}`\)/, v);
  assert.doesNotMatch(read('static/js/views/body.js'), /recorder\.js/, 'it lives in Gym, not Body');
  const r = await fetch(srv.base + '/static/js/recorder.js?v=test');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', JS);
  await r.arrayBuffer();
});

test('on-screen keyboard: the window gets lower instead of lying under it, and the menu bar steps aside', () => {
  const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  assert.match(read('src/views/layout.ts'), /<meta name="viewport" content="[^"]*interactive-widget=resizes-content"/);
  assert.match(read('static/app.js'), /toggle\('kb', up\)/);
  assert.match(read('static/app.css'), /\.kb \.tabbar \{ display: none; \}/);
});

test('video recorder helpers: H.264 MP4 first, tidy file names, m:ss clock', async () => {
  const g = globalThis as Record<string, unknown>;
  const m = await import(path.join(ROOT, 'static/js/recorder.js'));
  assert.equal(m.pickMimeType(true, () => true), 'video/mp4;codecs=avc1,mp4a.40.2');
  assert.equal(m.pickMimeType(true, (t: string) => !t.includes('mp4a')), 'video/mp4;codecs=avc1,opus', 'no AAC encoder: H.264 + Opus');
  assert.equal(m.pickMimeType(false, () => true), 'video/mp4;codecs=avc1');
  assert.equal(m.pickMimeType(true, (t: string) => t.startsWith('video/webm')), 'video/webm;codecs=vp9');
  assert.equal(m.pickMimeType(false, () => false), '');
  assert.equal(m.pickMimeType(true, () => { throw new Error('x'); }), '');
  const when = new Date(2026, 11, 18, 9, 5);
  assert.equal(m.videoFileName('video/mp4', 'Day A · Lower', when), 'recomp-2026-12-18-0905-day-a-lower.mp4');
  assert.equal(m.videoFileName('video/webm;codecs=vp9', '', when), 'recomp-2026-12-18-0905.webm');
  assert.equal(m.clock(0), '0:00');
  assert.equal(m.clock(75.9), '1:15');
  assert.equal(m.clock(600), '10:00');
  assert.equal(g.document, undefined, 'imported without a DOM');
});

test('muscle balance: a set counts once per group, half for helpers, and unknown exercises are named', async () => {
  const m = await import(path.join(ROOT, 'static/js/muscles.js'));
  const { groups, unknown } = m.muscleBalance({ weeks: 2, exercises: [{ name: 'Lat Pulldown', sets: 6 }, { name: 'Seated Cable Row', sets: 6 }, { name: 'Bicep Curl', sets: 4 }, { name: 'Mystery machine', sets: 9 }] });
  const at = (l: string) => groups.find((g: any) => g.label === l);
  assert.equal(at('Back').perWeek, 6, 'lats and upper back are one group: not counted twice');
  assert.equal(at('Biceps').perWeek, 2 + 1.5 + 1.5);
  assert.deepEqual(at('Biceps').from.map((f: any) => [f.name, f.perWeek, f.half]), [['Bicep Curl', 2, false], ['Lat Pulldown', 1.5, true], ['Seated Cable Row', 1.5, true]]);
  assert.equal(at('Quads').perWeek, 0);
  assert.deepEqual(unknown, ['Mystery machine']);
  const known = new Set(groups.flatMap((g: any) => g.keys));
  assert.ok([...known].every((k) => (k as string) in m.MUSCLES));
});

test('muscle maps: every exercise in the program (and its usual swaps) maps to the right muscles', async () => {
  const m = await import(path.join(ROOT, 'static/js/muscles.js'));
  const main = (n: string) => m.musclesFor(n)?.main;
  const cases: [string, string[]][] = [
    ['Hack Squat', ['quads', 'glutes']],
    ['Plate Loaded Leg Press', ['quads', 'glutes']],
    ['Machine Chest Press', ['chest']],
    ['Incline Dumbbell Press', ['chest', 'frontDelts']],
    ['Incline machine press', ['chest', 'frontDelts']],
    ['Machine Fly', ['chest']],
    ['Lat Pulldown', ['lats']],
    ['Seated Cable Row Small Grip', ['upperBack', 'lats']],
    ['LifeFitness Leg Curl', ['hamstrings']],
    ['Lying leg curl', ['hamstrings']],
    ['Dumbbell Lateral Raise', ['sideDelts']],
    ['Dumbbell Seated Shoulder Press', ['frontDelts', 'sideDelts']],
    ['Machine Tricep Extension', ['triceps']],
    ['Cable Tricep Pushdown', ['triceps']],
    ['Seated dip machine', ['triceps']],
    ['LifeFitness Bicep Curl', ['biceps']],
    ['Dumbbell Hammer Curls', ['biceps', 'forearms']],
    ['45° Back Extension', ['glutes', 'hamstrings']],
    ['Hip thrust machine', ['glutes']],
    ['Romanian Deadlift', ['hamstrings', 'glutes']],
    ['Leg Extension', ['quads']],
    ['Rear Delt Fly', ['rearDelts']],
  ];
  for (const [name, want] of cases) assert.deepEqual(main(name), want, name);
  assert.equal(m.musclesFor('Incline treadmill'), null, 'cardio has no map');
  const r = m.musclesFor('Machine Chest Press');
  assert.ok(!r.also.some((k: string) => r.main.includes(k)), 'helpers never repeat a main muscle');
  const src = fs.readFileSync(path.join(ROOT, 'static/js/muscles.js'), 'utf8');
  for (const key of Object.keys(m.MUSCLES)) assert.match(src, new RegExp(`\\['${key}', 'M`), `figure draws ${key}`);
  assert.doesNotMatch(src, /style:|\.style\b|innerHTML/);
  for (const v of ['static/js/views/workout.js', 'static/js/views/workouts.js']) assert.match(fs.readFileSync(path.join(ROOT, v), 'utf8'), /muscleStrip\(ex\.name\)/, v);
  const css = fs.readFileSync(path.join(ROOT, 'static/app.css'), 'utf8');
  for (const c of ['.mm-fig .mm-m.p', '.mm-fig .mm-m.s', '.mm-strip', '.mm-sil']) assert.ok(css.includes(c), `css: ${c}`);
});

test('account pages and the new modules: served, parseable, CSP-clean, wired into the router; the manifest suits every account', async () => {
  const NEW = ['static/invite.js', 'static/forgot.js', 'static/js/views/admin.js', 'static/js/supplements.js'];
  for (const f of NEW) {
    const r = await fetch(`${srv.base}/${f}`);
    assert.equal(r.status, 200, f);
    assert.match(r.headers.get('content-type') ?? '', JS, f);
    assert.match(r.headers.get('content-security-policy') ?? '', /script-src 'self'/, f);
    await r.arrayBuffer();
  }
  // Every browser module parses as an ES module (one child process, parse only: nothing is linked or run).
  const all = walk(path.join(ROOT, 'static')).filter((f) => f.endsWith('.js'));
  for (const f of NEW) assert.ok(all.includes(path.join(ROOT, f)), `${f} is in the parse check`);
  const { spawnSync } = await import('node:child_process');
  const check = spawnSync(
    process.execPath,
    ['--experimental-vm-modules', '--no-warnings', '-e', `const vm = require('node:vm'); const fs = require('node:fs'); let bad = 0; for (const f of process.argv.slice(1)) { try { new vm.SourceTextModule(fs.readFileSync(f, 'utf8'), { identifier: f }); } catch (e) { bad++; console.error(f + ': ' + e.message); } } process.exit(bad ? 1 : 0);`, ...all],
    { encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(check.status, 0, check.stderr);

  // The pages that load them: no inline code, the right script, no caching of one-time links.
  const made = await fetch(srv.base + '/api/admin/users', { method: 'POST', headers: { Cookie: cookie, Origin: TEST_ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'csp-check', sendEmail: false }) });
  assert.equal(made.status, 201);
  const invitePath = new URL(((await made.json()) as any).inviteUrl).pathname;
  for (const [p, script] of [
    [invitePath, '/static/invite.js'],
    ['/forgot-password', '/static/forgot.js'],
    ['/login', '/static/login.js'],
  ] as const) {
    const r = await fetch(srv.base + p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-security-policy') ?? '', /script-src 'self'/, p);
    const html = await r.text();
    assert.ok(html.includes(`<script type="module" src="${script}?v=`), `${p} loads ${script}`);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, `${p}: no inline <script>`);
    assert.doesNotMatch(html, /<style[\s>]|\sstyle=|\son[a-z]+=/, `${p}: no inline styles or handlers`);
  }
  assert.equal((await fetch(srv.base + invitePath)).headers.get('referrer-policy'), 'no-referrer', 'the token never leaks in a Referer');
  const sw = fs.readFileSync(path.join(ROOT, 'static/sw.js'), 'utf8');
  const priv = new RegExp(/const PRIVATE = \/(.+)\/;/.exec(sw)![1]!);
  for (const p of ['/invite/abc', '/forgot-password', '/webhooks/nightmail', '/auth/invite/abc']) assert.ok(priv.test(p), `service worker never caches ${p} (it would become the offline shell)`);
  for (const p of ['/', '/admin', '/settings']) assert.ok(!priv.test(p), `${p} is an app page`);

  // The router has the admin view (admins only), the server serves its shell, and the imports resolve.
  const app = fs.readFileSync(path.join(ROOT, 'static/app.js'), 'utf8');
  assert.match(app, /view: 'admin'[^}]*admin: true/);
  assert.match(app, /me\?\.role === 'admin'/, 'the Admin link only for admins');
  assert.match(await (await fetch(srv.base + '/admin', { headers: { Cookie: cookie } })).text(), /\/static\/b\/[^/"]+\/app\.js/);
  for (const v of ['today', 'body']) assert.match(fs.readFileSync(path.join(ROOT, `static/js/views/${v}.js`), 'utf8'), /from '\.\.\/supplements\.js'/, `${v}.js uses the shared supplement chips`);
  assert.match(fs.readFileSync(path.join(ROOT, 'static/invite.js'), 'utf8'), /from '\.\/login\.js'/);

  // One manifest for every account: no feature only some accounts have.
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'static/manifest.webmanifest'), 'utf8'));
  assert.doesNotMatch(JSON.stringify(manifest), /Mounjaro/i);
  for (const s of manifest.shortcuts) assert.ok(!/mounjaro|admin/.test(s.url), s.url);
});

test('replaceChildren takes nodes, not a list: a list would show up as "[object HTMLElement]"', () => {
  const dir = path.join(ROOT, 'static/js');
  for (const f of fs.readdirSync(dir, { recursive: true }).map(String).filter((x) => x.endsWith('.js'))) {
    for (const [i, line] of fs.readFileSync(path.join(dir, f), 'utf8').split('\n').entries()) assert.doesNotMatch(line, /replaceChildren\((?!\.\.\.)[^()]*\? \[/, `${f}:${i + 1}`);
  }
});
