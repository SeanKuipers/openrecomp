/** Google Health API v4 (Fitbit Air) OAuth 2.0, sync, token refresh, partial consent, export safety, and UI integration. */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { client, login, startServer, TEST_ORIGIN, testEnv, type Server } from './helpers.ts';

let mockBase = '';
let mockServer: http.Server;
let lastTokenBody = '';
let revokedTokens: string[] = [];
let force401Once = false;
let denySpo2 = false;
let rollupChunksSeen: number[] = [];

const TODAY = new Date().toLocaleDateString('sv', { timeZone: 'Europe/Amsterdam' });
function addDaysStr(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const YESTERDAY = addDaysStr(TODAY, -1);
const [TY, TM, TD] = TODAY.split('-').map(Number) as [number, number, number];
const [YY, YM, YD] = YESTERDAY.split('-').map(Number) as [number, number, number];

function startMockGoogle(): Promise<string> {
  return new Promise((resolve) => {
    mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://mock');
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');

      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (url.pathname === '/oauth/token') {
        lastTokenBody = raw;
        const form = new URLSearchParams(raw);
        if (form.get('grant_type') === 'authorization_code') {
          return sendJson(200, {
            access_token: 'gh_access_1',
            refresh_token: 'gh_refresh_1',
            expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly https://www.googleapis.com/auth/googlehealth.sleep.readonly https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
          });
        }
        if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'gh_refresh_1') {
          return sendJson(200, { access_token: 'gh_access_2', expires_in: 3600 });
        }
        return sendJson(400, { error: 'invalid_grant' });
      }

      if (url.pathname === '/oauth/revoke') {
        revokedTokens.push(url.searchParams.get('token') ?? '');
        return sendJson(200, {});
      }

      // Google Health v4 API routes
      if (force401Once && req.headers.authorization === 'Bearer gh_access_1') {
        force401Once = false;
        return sendJson(401, { error: { message: 'token expired' } });
      }
      if (!req.headers.authorization?.startsWith('Bearer gh_access_')) {
        return sendJson(401, { error: { message: 'unauthorized' } });
      }

      if (url.pathname === '/v4/users/me/dataTypes/steps/dataPoints:dailyRollUp') {
        const body = JSON.parse(raw || '{}');
        const s = body.range?.start?.date;
        const e = body.range?.end?.date;
        if (s && e) {
          const days = Math.round((Date.UTC(e.year, e.month - 1, e.day) - Date.UTC(s.year, s.month - 1, s.day)) / 86_400_000);
          rollupChunksSeen.push(days);
        }
        return sendJson(200, {
          rollupDataPoints: [
            { civilStartTime: { date: { year: YY, month: YM, day: YD }, time: {} }, steps: { countSum: '9840' } },
            { civilStartTime: { date: { year: TY, month: TM, day: TD }, time: {} }, steps: { countSum: '6420' } },
          ],
        });
      }

      if (url.pathname === '/v4/users/me/dataTypes/total-calories/dataPoints:dailyRollUp') {
        return sendJson(200, {
          rollupDataPoints: [
            { civilStartTime: { date: { year: YY, month: YM, day: YD }, time: {} }, totalCalories: { kcalSum: 2540.4 } },
            { civilStartTime: { date: { year: TY, month: TM, day: TD }, time: {} }, totalCalories: { kcalSum: 1980.2 } },
          ],
        });
      }

      if (url.pathname === '/v4/users/me/dataTypes/active-zone-minutes/dataPoints:dailyRollUp') {
        return sendJson(200, {
          rollupDataPoints: [
            { civilStartTime: { date: { year: YY, month: YM, day: YD }, time: {} }, activeZoneMinutes: { sumInFatBurnHeartZone: '30', sumInCardioHeartZone: '12', sumInPeakHeartZone: '0' } },
            { civilStartTime: { date: { year: TY, month: TM, day: TD }, time: {} }, activeZoneMinutes: { sumInFatBurnHeartZone: '28', sumInCardioHeartZone: '0', sumInPeakHeartZone: '0' } },
          ],
        });
      }

      if (url.pathname === '/v4/users/me/dataTypes/sleep/dataPoints') {
        return sendJson(200, {
          dataPoints: [
            // Afternoon nap on TODAY sums into daily total without stretching the overnight window
            {
              sleep: {
                interval: { civilStartTime: `${TODAY}T14:00:00`, civilEndTime: `${TODAY}T14:35:00` },
                summary: { minutesAsleep: '30', minutesAwake: '5' },
                metadata: { mainSleep: false },
              },
            },
            // Overlapping duplicate on TODAY must NOT be double-counted
            {
              sleep: {
                interval: { startTime: `${YESTERDAY}T22:15:00Z`, endTime: `${TODAY}T05:50:00Z` },
                summary: { minutesAsleep: '420', minutesAwake: '30' },
                metadata: { mainSleep: false },
              },
            },
            {
              sleep: {
                interval: { startTime: `${YESTERDAY}T22:10:00Z`, endTime: `${TODAY}T05:55:00Z` },
                summary: {
                  minutesAsleep: '432',
                  minutesAwake: '33',
                  stagesSummary: [
                    { type: 'DEEP', minutes: '95' },
                    { type: 'REM', minutes: '112' },
                    { type: 'LIGHT', minutes: '225' },
                    { type: 'AWAKE', minutes: '33' },
                  ],
                },
                metadata: { mainSleep: true },
              },
            },
            // Split night on YESTERDAY (~1h awake gap between two sessions) merges into full night
            {
              sleep: {
                interval: { startTime: `${YESTERDAY}T00:05:00Z`, endTime: `${YESTERDAY}T04:10:00Z` },
                summary: {
                  minutesAsleep: '235',
                  minutesAwake: '10',
                  stagesSummary: [
                    { type: 'DEEP', minutes: '45' },
                    { type: 'REM', minutes: '55' },
                    { type: 'LIGHT', minutes: '135' },
                    { type: 'AWAKE', minutes: '10' },
                  ],
                },
                metadata: { mainSleep: false },
              },
            },
            {
              sleep: {
                interval: { startTime: `${YESTERDAY}T05:15:00Z`, endTime: `${YESTERDAY}T09:56:00Z` },
                summary: {
                  minutesAsleep: '270',
                  minutesAwake: '11',
                  stagesSummary: [
                    { type: 'DEEP', minutes: '40' },
                    { type: 'REM', minutes: '70' },
                    { type: 'LIGHT', minutes: '160' },
                    { type: 'AWAKE', minutes: '11' },
                  ],
                },
                metadata: { mainSleep: true },
              },
            },
          ],
        });
      }

      if (url.pathname === '/v4/users/me/dataTypes/daily-resting-heart-rate/dataPoints') {
        return sendJson(200, {
          dataPoints: [
            { dailyRestingHeartRate: { date: { year: YY, month: YM, day: YD }, beatsPerMinute: '57' } },
            { dailyRestingHeartRate: { date: { year: TY, month: TM, day: TD }, beatsPerMinute: '55' } },
          ],
        });
      }

      if (url.pathname === '/v4/users/me/dataTypes/daily-heart-rate-variability/dataPoints') {
        return sendJson(200, {
          dataPoints: [
            { dailyHeartRateVariability: { date: { year: TY, month: TM, day: TD }, averageHeartRateVariabilityMilliseconds: 48.6 } },
          ],
        });
      }

      if (url.pathname === '/v4/users/me/dataTypes/daily-oxygen-saturation/dataPoints') {
        if (denySpo2) return sendJson(403, { error: { message: 'scope not granted' } });
        return sendJson(200, {
          dataPoints: [
            { dailyOxygenSaturation: { date: { year: TY, month: TM, day: TD }, averagePercentage: 97.4 } },
          ],
        });
      }

      if (url.pathname === '/v4/users/me/dataTypes/weight/dataPoints') {
        return sendJson(200, {
          dataPoints: [
            { sampleTime: { civilTime: `${YESTERDAY}T07:30:00`, physicalTime: `${YESTERDAY}T06:30:00Z` }, weight: { weightGrams: 84200 } },
            { sampleTime: { civilTime: `${TODAY}T07:30:00`, physicalTime: `${TODAY}T06:30:00Z` }, weight: { weightGrams: 83900 } },
          ],
        });
      }

      return sendJson(404, { error: { message: `unexpected path: ${url.pathname}` } });
    });
    mockServer.listen(0, '127.0.0.1', () => {
      mockBase = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;
      resolve(mockBase);
    });
  });
}

let srv: Server;
let cookie = '';
let call: ReturnType<typeof client>;

before(async () => {
  await startMockGoogle();
  testEnv({
    RECOMP_GOOGLE_HEALTH_CLIENT_ID: 'test-client-id.apps.googleusercontent.com',
    RECOMP_GOOGLE_HEALTH_CLIENT_SECRET: 'test-client-secret',
    RECOMP_GOOGLE_HEALTH_API: `${mockBase}/v4`,
    RECOMP_GOOGLE_OAUTH_URL: `${mockBase}/oauth/authorize`,
    RECOMP_GOOGLE_TOKEN_URL: `${mockBase}/oauth/token`,
    RECOMP_GOOGLE_REVOKE_URL: `${mockBase}/oauth/revoke`,
  });
  srv = await startServer();
  cookie = await login(srv.base, 'dev');
  call = client(srv.base, cookie);
});

after(async () => {
  await srv.close();
  await new Promise<void>((r) => mockServer.close(() => r()));
});

test('Google Health: status, OAuth connect with PKCE + state cookie, callback security, and initial sync', async () => {
  const beforeStatus = await call('GET', '/api/google-health');
  assert.equal(beforeStatus.status, 200);
  assert.equal(beforeStatus.data.configured, true);
  assert.equal(beforeStatus.data.connected, false);
  assert.equal(beforeStatus.data.callbackUrl, `${TEST_ORIGIN}/api/google-health/callback`);

  // Signed-out connect redirects to login
  const signedOut = await fetch(`${srv.base}/api/google-health/connect`, { redirect: 'manual' });
  assert.equal(signedOut.status, 302);
  assert.match(signedOut.headers.get('location') ?? '', /\/login/);

  // Signed-in connect redirects to Google OAuth with PKCE + state cookie
  const connectRes = await fetch(`${srv.base}/api/google-health/connect`, {
    headers: { Cookie: cookie },
    redirect: 'manual',
  });
  assert.equal(connectRes.status, 302);
  const loc = new URL(connectRes.headers.get('location')!);
  assert.equal(loc.origin + loc.pathname, `${mockBase}/oauth/authorize`);
  assert.equal(loc.searchParams.get('client_id'), 'test-client-id.apps.googleusercontent.com');
  assert.equal(loc.searchParams.get('access_type'), 'offline');
  assert.equal(loc.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(loc.searchParams.get('code_challenge'));
  const state = loc.searchParams.get('state')!;
  assert.ok(state);
  const stateCookie = (connectRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  assert.match(stateCookie, /^recomp_gh_state=/);

  // Callback with missing state cookie is rejected cleanly
  const badCb = await fetch(`${srv.base}/api/google-health/callback?code=abc&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: cookie },
    redirect: 'manual',
  });
  assert.equal(badCb.status, 303);
  assert.match(badCb.headers.get('location') ?? '', /gh=error/);

  // Callback with access_denied redirects with cancelled
  const cancelCb = await fetch(`${srv.base}/api/google-health/callback?error=access_denied`, {
    headers: { Cookie: `${cookie}; ${stateCookie}` },
    redirect: 'manual',
  });
  assert.equal(cancelCb.status, 303);
  assert.equal(cancelCb.headers.get('location'), '/settings?gh=cancelled#google-health');

  // Valid callback exchanges code with PKCE verifier, stores tokens, and runs initial sync
  const okCb = await fetch(`${srv.base}/api/google-health/callback?code=auth-code-123&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: `${cookie}; ${stateCookie}` },
    redirect: 'manual',
  });
  assert.equal(okCb.status, 303);
  assert.equal(okCb.headers.get('location'), '/settings?gh=connected#google-health');
  assert.match(lastTokenBody, /code_verifier=/);
  assert.match(lastTokenBody, /code=auth-code-123/);

  // Connected status + synced Fitbit Air metrics
  const afterStatus = await call('GET', '/api/google-health');
  assert.equal(afterStatus.data.connected, true);
  assert.equal(afterStatus.data.lastSyncError, null);
  assert.ok(afterStatus.data.lastSyncAt);
  assert.match(afterStatus.data.lastSyncSummary, /steps/);

  const wear = await call('GET', `/api/wearable?days=7&date=${TODAY}`);
  assert.equal(wear.status, 200);
  assert.equal(wear.data.today.steps, 6420);
  assert.equal(wear.data.today.sleepMinutes, 462, 'mainSleep + afternoon nap summed; overlapping duplicate ignored');
  assert.equal(wear.data.today.sleepDeepMin, 95);
  assert.equal(wear.data.today.sleepRemMin, 112);
  assert.equal(wear.data.today.sleepLightMin, 225);
  assert.equal(wear.data.today.sleepAwakeMin, 38);
  assert.equal(wear.data.today.sleepStart, `${YESTERDAY}T22:10:00Z`, 'afternoon nap does not stretch overnight window');
  assert.equal(wear.data.today.sleepEnd, `${TODAY}T05:55:00Z`, 'afternoon nap does not stretch overnight window');
  const yWear = wear.data.entries.find((e: any) => e.logDate === YESTERDAY);
  assert.ok(yWear);
  assert.equal(yWear.sleepMinutes, 505, 'split-night sessions merge into full night total');
  assert.equal(yWear.sleepDeepMin, 85);
  assert.equal(yWear.sleepRemMin, 125);
  assert.equal(yWear.sleepLightMin, 295);
  assert.equal(yWear.sleepAwakeMin, 21);
  assert.equal(yWear.sleepStart, `${YESTERDAY}T00:05:00Z`, 'split-night window spans first block start');
  assert.equal(yWear.sleepEnd, `${YESTERDAY}T09:56:00Z`, 'split-night window spans second block end');
  assert.equal(wear.data.today.restingHr, 55);
  assert.equal(wear.data.today.hrvMs, 48.6);
  assert.equal(wear.data.today.spo2Pct, 97.4);
  assert.equal(wear.data.today.activeZoneMin, 28);
  assert.equal(wear.data.today.caloriesKcal, 1980);

  // Steps also flowed into daily_metrics (for Today, Body, Check-in)
  const metricToday = await call('GET', `/api/metrics/${TODAY}`);
  assert.equal(metricToday.data.steps, 6420);
  assert.equal(metricToday.data.weightKg, null, 'weight import is off by default');

  // Dashboard and check-in include wearable summaries
  const dash = await call('GET', `/api/dashboard?date=${TODAY}&hour=14`);
  assert.equal(dash.data.steps.today, 6420);
  assert.equal(dash.data.wearable.connected, true);
  assert.equal(dash.data.wearable.today.sleepMinutes, 462);
  const ci = await call('GET', `/api/checkin?date=${TODAY}`);
  assert.equal(ci.data.wearable.current.sleepMinutes, 484);
  assert.equal(ci.data.wearable.current.restingHr, 56);
});

test('Google Health: 401 refresh, partial consent, 30-day chunking, optional weight without clobbering manual weigh-ins, and safe export', async () => {
  // Log a manual weight for TODAY; leave YESTERDAY empty
  await call('PUT', `/api/metrics/${TODAY}`, { weightKg: 85.1 });
  const opt = await call('PATCH', '/api/google-health', { syncWeight: true });
  assert.equal(opt.status, 200);
  assert.equal(opt.data.syncWeight, true);

  // Force 401 on first call (triggers refresh) + 403 on SpO2 (partial consent) + 30-day backfill (<= 14d chunks)
  force401Once = true;
  denySpo2 = true;
  rollupChunksSeen = [];
  const sync = await call('POST', '/api/google-health/sync', { days: 30 });
  assert.equal(sync.status, 200);
  assert.equal(sync.data.ok, true);
  assert.ok(rollupChunksSeen.length >= 3, '30-day rollup split into <= 14-day chunks');
  assert.ok(rollupChunksSeen.every((d) => d <= 14), `all chunks <= 14 days (got ${rollupChunksSeen})`);
  assert.equal(sync.data.metrics.weight, 1, 'only empty yesterday received Google Health weight');
  assert.ok(sync.data.warnings.some((w: string) => w.includes('daily-oxygen-saturation')));

  // Today kept manual weight; yesterday got Google Health weight
  assert.equal((await call('GET', `/api/metrics/${TODAY}`)).data.weightKg, 85.1);
  assert.equal((await call('GET', `/api/metrics/${YESTERDAY}`)).data.weightKg, 84.2);

  // Fast steps-only sync returns todaySteps without touching other metrics
  const fast = await call('POST', '/api/google-health/sync', { days: 2, stepsOnly: true });
  assert.equal(fast.status, 200);
  assert.equal(fast.data.todaySteps, 6420);
  assert.equal(fast.data.metrics.steps, 2);
  assert.equal(fast.data.metrics.sleep, 0);

  // Export includes wearable_daily but NEVER OAuth tokens (google_health_auth)
  const exp = await call('GET', '/api/export?format=json');
  assert.equal(exp.status, 200);
  assert.ok(Array.isArray(exp.data.tables.wearable_daily));
  assert.ok(exp.data.tables.wearable_daily.length >= 2);
  assert.equal(exp.data.tables.google_health_auth, undefined);
  assert.doesNotMatch(JSON.stringify(exp.data), /gh_refresh_1|gh_access_/);
});

test('Google Health: disconnect revokes token and keeps synced wearable history', async () => {
  denySpo2 = false;
  revokedTokens = [];
  const res = await call('POST', '/api/google-health/disconnect', {});
  assert.equal(res.status, 200);
  assert.deepEqual(revokedTokens, ['gh_refresh_1']);

  const st = await call('GET', '/api/google-health');
  assert.equal(st.data.connected, false);

  // Synced wearable history remains intact
  const wear = await call('GET', `/api/wearable?days=7&date=${TODAY}`);
  assert.equal(wear.data.connected, false);
  assert.equal(wear.data.today.sleepMinutes, 462);
});

test('GET /privacy: public CSP-clean privacy policy for Google OAuth Branding', async () => {
  const res = await fetch(`${srv.base}/privacy`, { redirect: 'manual' });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Privacy policy/);
  assert.match(html, /Google Health/);
  assert.doesNotMatch(html, /\sstyle=|<script(?![^>]*src=)/);
});

test('Health page shell and Shop feature flag (off by default, toggleable per account)', async () => {
  const healthShell = await fetch(`${srv.base}/health`, { headers: { Cookie: cookie } });
  assert.equal(healthShell.status, 200);
  assert.match(await healthShell.text(), /js\/views\/health\.js/);

  const meBefore = await call('GET', '/api/me');
  assert.equal(meBefore.data.features.shop, false);

  const meOn = await call('PATCH', '/api/me', { shopEnabled: true });
  assert.equal(meOn.status, 200);
  assert.equal(meOn.data.features.shop, true);

  const meOff = await call('PATCH', '/api/me', { shopEnabled: false });
  assert.equal(meOff.status, 200);
  assert.equal(meOff.data.features.shop, false);

  const mjOn = await call('PATCH', '/api/me', { mounjaroEnabled: true });
  assert.equal(mjOn.status, 200);
  assert.equal(mjOn.data.features.mounjaro, true);

  const mjOff = await call('PATCH', '/api/me', { mounjaroEnabled: false });
  assert.equal(mjOff.status, 200);
  assert.equal(mjOff.data.features.mounjaro, false);

  // Modular feature toggles: Gym-only mode suppresses food/hydration nudges and filters MCP tools.
  const gymOnly = await call('PATCH', '/api/me', { features: { food: false, gym: true, body: false, health: false, hydration: false, shop: false, mounjaro: false } });
  assert.equal(gymOnly.status, 200);
  assert.deepEqual(gymOnly.data.features, { food: false, gym: true, body: false, health: false, hydration: false, shop: false, mounjaro: false });

  // Cannot disable every core module at once.
  const emptyCore = await call('PATCH', '/api/me', { features: { gym: false } });
  assert.equal(emptyCore.status, 400);

  // Dashboard in Gym-only mode emits no food or hydration nudges.
  const dashGym = await call('GET', '/api/dashboard?date=2026-12-27&hour=21');
  assert.equal(dashGym.status, 200);
  for (const n of dashGym.data.nudges) assert.ok(!['protein-gap', 'protein-hit', 'late-day-low-intake', 'multi-day-under', 'hydration'].includes(n.id), `unexpected nudge ${n.id}`);

  // MCP tools/list hides food/body/wearable/hydration/shop/mounjaro tools while keeping workouts.
  const tok = (await call('POST', '/api/me/mcp-tokens', { label: 'GymOnlyTest' })).data.token;
  const mcpRes = await fetch(`${srv.base}/api/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  const names = ((await mcpRes.json()) as any).result.tools.map((t: any) => t.name);
  assert.ok(names.includes('recomp_get_workouts'));
  assert.ok(!names.includes('recomp_log_food'));
  assert.ok(!names.includes('recomp_get_metrics'));
  assert.ok(!names.includes('recomp_get_wearable'));
  assert.ok(!names.includes('recomp_get_hydration'));
  assert.ok(!names.includes('recomp_get_shopping_list'));
  assert.ok(!names.includes('recomp_get_mounjaro'));

  // Restore defaults for any subsequent tests.
  const restored = await call('PATCH', '/api/me', { features: { food: true, gym: true, body: true, health: true, hydration: true } });
  assert.equal(restored.status, 200);
});
