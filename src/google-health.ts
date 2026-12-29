/**
 * Google Health API (v4) sync for Fitbit Air and other Google Health wearables.
 *
 * One OAuth connection per Recomp account (stored in that account's own SQLite DB, excluded from data exports).
 * Syncs steps (into both wearable_daily and daily_metrics.steps), sleep duration & stages, resting heart rate,
 * HRV, SpO2, active zone minutes, total calories burned, and optionally weight (fills empty daily_metrics days only).
 */
import crypto from 'node:crypto';
import { listUsers, type AccountUser } from './accounts.ts';
import { readCookie, safeEqual } from './auth.ts';
import { getMetric, putMetric } from './body.ts';
import { config } from './config.ts';
import { all, get, run, runWithUserDb, toApi } from './db.ts';
import { badRequest, bool, has, HttpError, int } from './http.ts';
import { addDays, currentTimeZone, isDay, localDay, nowIso } from './time.ts';

export const GOOGLE_HEALTH_SCOPES = [
  'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
  'https://www.googleapis.com/auth/googlehealth.sleep.readonly',
  'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
] as const;

export const OAUTH_STATE_COOKIE = 'recomp_gh_state';
const STATE_TTL_MS = 15 * 60_000;
const REFRESH_SKEW_MS = 2 * 60_000;
const ROLLUP_CHUNK_DAYS = 14;
const SYNC_INTERVAL_MS = 30 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;

export type WearableDaily = {
  logDate: string;
  steps: number | null;
  sleepMinutes: number | null;
  sleepDeepMin: number | null;
  sleepRemMin: number | null;
  sleepLightMin: number | null;
  sleepAwakeMin: number | null;
  sleepStart: string | null;
  sleepEnd: string | null;
  restingHr: number | null;
  hrvMs: number | null;
  spo2Pct: number | null;
  activeZoneMin: number | null;
  caloriesKcal: number | null;
  source: string;
  updatedAt: string;
};

type AuthRow = {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  scopes: string;
  syncWeight: boolean;
  connectedAt: string;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lastSyncSummary: string | null;
};

export type GoogleHealthStatus = {
  configured: boolean;
  connected: boolean;
  callbackUrl: string;
  connectedAt: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lastSyncSummary: string | null;
  syncWeight: boolean;
  scopes: string[];
};

export type SyncResult = {
  ok: true;
  from: string;
  to: string;
  syncedDays: number;
  todaySteps: number | null;
  metrics: {
    steps: number;
    sleep: number;
    restingHr: number;
    hrv: number;
    spo2: number;
    activeZoneMin: number;
    calories: number;
    weight: number;
  };
  warnings: string[];
  status: GoogleHealthStatus;
};

/** In-memory PKCE verifiers keyed by OAuth nonce (cleaned up on use or expiry). */
const pkceStore = new Map<string, { verifier: string; expiresAt: number }>();

function prunePkce(now = Date.now()): void {
  for (const [k, v] of pkceStore) if (v.expiresAt <= now) pkceStore.delete(k);
}

export function isConfigured(): boolean {
  return Boolean(config.googleHealth.clientId && config.googleHealth.clientSecret);
}

export function callbackUrl(): string {
  return `${config.url}/api/google-health/callback`;
}

function getAuthRow(): AuthRow | null {
  const r = get('SELECT * FROM google_health_auth WHERE id = 1');
  return r ? toApi<AuthRow>(r) : null;
}

export function status(): GoogleHealthStatus {
  const row = getAuthRow();
  return {
    configured: isConfigured(),
    connected: row !== null,
    callbackUrl: callbackUrl(),
    connectedAt: row?.connectedAt ?? null,
    lastSyncAt: row?.lastSyncAt ?? null,
    lastSyncError: row?.lastSyncError ?? null,
    lastSyncSummary: row?.lastSyncSummary ?? null,
    syncWeight: row?.syncWeight ?? false,
    scopes: row?.scopes ? row.scopes.split(/\s+/).filter(Boolean) : [],
  };
}

export function updateOptions(body: Record<string, unknown>): GoogleHealthStatus {
  const row = getAuthRow();
  if (!row) throw badRequest('Google Health is not connected');
  if (!has(body, 'syncWeight')) throw badRequest('give syncWeight');
  const syncWeight = bool(body.syncWeight, 'syncWeight');
  run('UPDATE google_health_auth SET sync_weight = ? WHERE id = 1', syncWeight ? 1 : 0);
  return status();
}

/* ---------------- OAuth 2.0 + PKCE ---------------- */

function signState(payload: string): string {
  return crypto.createHmac('sha256', config.secret).update(`gh-oauth:${payload}`).digest('base64url');
}

export function stateCookie(nonce: string, secure: boolean, maxAge = Math.floor(STATE_TTL_MS / 1000)): string {
  return `${OAUTH_STATE_COOKIE}=${nonce}; Path=/api/google-health; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function clearStateCookie(secure: boolean): string {
  return stateCookie('', secure, 0);
}

/** Builds Google's OAuth 2.0 consent URL with PKCE + HMAC-signed state bound to the user and a browser cookie. */
export function buildConnectUrl(user: Pick<AccountUser, 'id'>, now = Date.now()): { url: string; nonce: string } {
  if (!isConfigured()) throw new HttpError(503, 'Google Health is not configured on this server (set RECOMP_GOOGLE_HEALTH_CLIENT_ID and RECOMP_GOOGLE_HEALTH_CLIENT_SECRET)');
  prunePkce(now);
  const nonce = crypto.randomBytes(16).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  pkceStore.set(nonce, { verifier, expiresAt: now + STATE_TTL_MS });

  const exp = String(now + STATE_TTL_MS);
  const payload = `${user.id}.${exp}.${nonce}`;
  const state = `${payload}.${signState(payload)}`;

  const u = new URL(config.googleHealth.oauthUrl);
  u.searchParams.set('client_id', config.googleHealth.clientId);
  u.searchParams.set('redirect_uri', callbackUrl());
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', GOOGLE_HEALTH_SCOPES.join(' '));
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  u.searchParams.set('include_granted_scopes', 'true');
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return { url: u.toString(), nonce };
}

/** Verifies the OAuth state parameter against the signed-in account and the browser's state cookie. */
export function verifyState(state: string | null, cookieHeader: string | undefined, userId: number, now = Date.now()): string {
  if (!state) throw badRequest('missing OAuth state');
  const parts = state.split('.');
  if (parts.length !== 4) throw badRequest('invalid OAuth state');
  const [uid, exp, nonce, sig] = parts as [string, string, string, string];
  const payload = `${uid}.${exp}.${nonce}`;
  if (!safeEqual(sig, signState(payload))) throw badRequest('invalid OAuth state signature');
  if (!/^\d{1,12}$/.test(uid) || Number(uid) !== userId) throw badRequest('OAuth state belongs to another account');
  if (!/^\d{10,16}$/.test(exp) || Number(exp) <= now) throw badRequest('OAuth sign-in expired — try connecting again');
  const cookieNonce = readCookie(cookieHeader, OAUTH_STATE_COOKIE);
  if (!cookieNonce || !safeEqual(cookieNonce, nonce)) throw badRequest('OAuth session check failed — try connecting again');
  return nonce;
}

type FetchFn = typeof fetch;

/** Exchanges the authorization code for tokens and saves them in the active account's database. */
export async function completeCallback(code: string, nonce: string, fetchImpl: FetchFn = fetch, now = Date.now()): Promise<GoogleHealthStatus> {
  if (!isConfigured()) throw new HttpError(503, 'Google Health is not configured');
  const pkce = pkceStore.get(nonce);
  pkceStore.delete(nonce);

  const form = new URLSearchParams({
    client_id: config.googleHealth.clientId,
    client_secret: config.googleHealth.clientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: callbackUrl(),
  });
  if (pkce?.verifier) form.set('code_verifier', pkce.verifier);

  const res = await fetchImpl(config.googleHealth.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof data.access_token !== 'string') {
    const msg = typeof data.error_description === 'string' ? data.error_description : typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
    throw new HttpError(502, `Google token exchange failed: ${msg}`);
  }

  const existing = getAuthRow();
  const refreshToken = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : existing?.refreshToken ?? '';
  if (!refreshToken) throw new HttpError(502, 'Google did not return a refresh token — revoke Recomp in your Google account security settings and reconnect');
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : Number(data.expires_in) || 3600;
  const expiresAt = nowIso(now + expiresIn * 1000);
  const scopes = typeof data.scope === 'string' ? data.scope : GOOGLE_HEALTH_SCOPES.join(' ');
  const connectedAt = existing?.connectedAt ?? nowIso(now);
  const syncWeight = existing?.syncWeight ? 1 : 0;

  run(
    `INSERT INTO google_health_auth (id, access_token, refresh_token, expires_at, scopes, sync_weight, connected_at, last_sync_at, last_sync_error, last_sync_summary)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT (id) DO UPDATE SET
       access_token = excluded.access_token,
       refresh_token = excluded.refresh_token,
       expires_at = excluded.expires_at,
       scopes = excluded.scopes,
       connected_at = excluded.connected_at,
       last_sync_error = NULL`,
    data.access_token,
    refreshToken,
    expiresAt,
    scopes,
    syncWeight,
    connectedAt,
    existing?.lastSyncAt ?? null,
    existing?.lastSyncSummary ?? null,
  );
  return status();
}

async function refreshAccessToken(row: AuthRow, fetchImpl: FetchFn, now: number): Promise<string> {
  if (!isConfigured()) throw new HttpError(503, 'Google Health is not configured');
  const form = new URLSearchParams({
    client_id: config.googleHealth.clientId,
    client_secret: config.googleHealth.clientSecret,
    refresh_token: row.refreshToken,
    grant_type: 'refresh_token',
  });
  const res = await fetchImpl(config.googleHealth.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof data.access_token !== 'string') {
    const code = typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
    const msg = code === 'invalid_grant' ? 'Google authorization expired — reconnect in Settings' : `Google token refresh failed (${code})`;
    run('UPDATE google_health_auth SET last_sync_error = ? WHERE id = 1', msg);
    throw new HttpError(502, msg);
  }
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : Number(data.expires_in) || 3600;
  const expiresAt = nowIso(now + expiresIn * 1000);
  const nextRefresh = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : row.refreshToken;
  run('UPDATE google_health_auth SET access_token = ?, refresh_token = ?, expires_at = ? WHERE id = 1', data.access_token, nextRefresh, expiresAt);
  return data.access_token;
}

async function validAccessToken(fetchImpl: FetchFn, now: number, forceRefresh = false): Promise<{ token: string; row: AuthRow }> {
  const row = getAuthRow();
  if (!row) throw badRequest('Google Health is not connected');
  const expMs = Date.parse(row.expiresAt);
  if (!forceRefresh && Number.isFinite(expMs) && expMs - now > REFRESH_SKEW_MS) return { token: row.accessToken, row };
  const token = await refreshAccessToken(row, fetchImpl, now);
  return { token, row: getAuthRow()! };
}

export async function disconnect(fetchImpl: FetchFn = fetch): Promise<{ ok: true }> {
  const row = getAuthRow();
  if (row) {
    // Best-effort token revocation; local disconnect always succeeds.
    try {
      await fetchImpl(`${config.googleHealth.revokeUrl}?token=${encodeURIComponent(row.refreshToken || row.accessToken)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      /* ignore network errors on revoke */
    }
    run('DELETE FROM google_health_auth WHERE id = 1');
  }
  return { ok: true };
}

/* ---------------- Google Health API v4 helpers & parsers ---------------- */

type JsonObj = Record<string, unknown>;

function numOf(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function intOf(v: unknown): number | null {
  const n = numOf(v);
  return n == null ? null : Math.round(n);
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function civilDate(day: string): { year: number; month: number; day: number } {
  const [year, month, d] = day.split('-').map(Number) as [number, number, number];
  return { year, month, day: d };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Extracts a YYYY-MM-DD calendar day from the different date/time shapes Google Health v4 uses. */
export function extractDay(v: unknown, tz = currentTimeZone()): string | null {
  if (!v) return null;
  if (typeof v === 'string') {
    const prefix = v.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(v) && isDay(v)) return v;
    // Civil datetime without Z/offset: take calendar date verbatim.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(v)) return isDay(prefix) ? prefix : null;
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return localDay(ms, tz);
    return isDay(prefix) ? prefix : null;
  }
  if (typeof v === 'object') {
    const o = v as JsonObj;
    if (o.date) return extractDay(o.date, tz);
    if (o.civilTime) return extractDay(o.civilTime, tz);
    if (o.civilEndTime) return extractDay(o.civilEndTime, tz);
    if (o.civilStartTime) return extractDay(o.civilStartTime, tz);
    if (o.physicalTime) return extractDay(o.physicalTime, tz);
    if (o.startTime) return extractDay(o.startTime, tz);
    if (o.start) return extractDay(o.start, tz);
    const y = intOf(o.year);
    const m = intOf(o.month);
    const d = intOf(o.day);
    if (y && m && d) {
      const s = `${y}-${pad2(m)}-${pad2(d)}`;
      return isDay(s) ? s : null;
    }
  }
  return null;
}

function rollupItems(payload: JsonObj): JsonObj[] {
  for (const key of ['rollupDataPoints', 'dailyRollupDataPoints', 'dataPoints']) {
    if (Array.isArray(payload[key])) return payload[key] as JsonObj[];
  }
  return [];
}

function listItems(payload: JsonObj): JsonObj[] {
  if (Array.isArray(payload.dataPoints)) return payload.dataPoints as JsonObj[];
  return [];
}

function itemDay(item: JsonObj, tz: string, preferEnd = false): string | null {
  if (item.civilStartTime || item.civilEndTime) {
    return extractDay(preferEnd ? (item.civilEndTime ?? item.civilStartTime) : (item.civilStartTime ?? item.civilEndTime), tz);
  }
  if (item.range && typeof item.range === 'object') {
    const r = item.range as JsonObj;
    return extractDay(preferEnd ? (r.end ?? r.endTime ?? r.start ?? r.startTime) : (r.start ?? r.startTime), tz);
  }
  if (item.interval && typeof item.interval === 'object') {
    const iv = item.interval as JsonObj;
    return extractDay(preferEnd ? (iv.civilEndTime ?? iv.endTime ?? iv.civilStartTime ?? iv.startTime) : (iv.civilStartTime ?? iv.startTime), tz);
  }
  if (item.sampleTime) return extractDay(item.sampleTime, tz);
  if (item.startTime || item.endTime) return extractDay(preferEnd ? (item.endTime ?? item.startTime) : item.startTime, tz);
  return null;
}

/** Calls Google Health API v4, refreshing the access token once on 401. */
async function ghFetch(
  method: 'GET' | 'POST',
  pathAndQuery: string,
  body: unknown,
  state: { token: string; fetchImpl: FetchFn; now: number },
): Promise<{ status: number; data: JsonObj }> {
  const call = async (token: string) =>
    state.fetchImpl(`${config.googleHealth.apiBase}${pathAndQuery}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

  let res = await call(state.token);
  if (res.status === 401) {
    const refreshed = await validAccessToken(state.fetchImpl, state.now, true);
    state.token = refreshed.token;
    res = await call(state.token);
  }
  const data = (await res.json().catch(() => ({}))) as JsonObj;
  return { status: res.status, data };
}

/** Splits [from, to] (inclusive) into closed-open civil ranges of at most ROLLUP_CHUNK_DAYS days. */
function chunks(from: string, to: string, maxDays = ROLLUP_CHUNK_DAYS): { start: string; endExclusive: string }[] {
  const out: { start: string; endExclusive: string }[] = [];
  let cur = from;
  while (cur <= to) {
    const endInc = addDays(cur, maxDays - 1);
    const clamped = endInc > to ? to : endInc;
    out.push({ start: cur, endExclusive: addDays(clamped, 1) });
    cur = addDays(clamped, 1);
  }
  return out;
}

async function fetchDailyRollup(dataType: string, from: string, to: string, state: { token: string; fetchImpl: FetchFn; now: number }): Promise<{ ok: boolean; items: JsonObj[]; error?: string }> {
  const items: JsonObj[] = [];
  for (const chunk of chunks(from, to)) {
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const reqBody: JsonObj = {
        range: {
          start: { date: civilDate(chunk.start), time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 } },
          end: { date: civilDate(chunk.endExclusive), time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 } },
        },
        windowSizeDays: 1,
        pageSize: 90,
        ...(pageToken ? { pageToken } : {}),
      };
      const { status, data } = await ghFetch('POST', `/users/me/dataTypes/${dataType}/dataPoints:dailyRollUp`, reqBody, state);
      if (status === 403 || status === 404) return { ok: false, items, error: `${dataType}: HTTP ${status}` };
      if (status < 200 || status >= 300) {
        const msg = (data.error as JsonObj | undefined)?.message;
        return { ok: false, items, error: `${dataType}: ${typeof msg === 'string' ? msg : `HTTP ${status}`}` };
      }
      items.push(...rollupItems(data));
      pageToken = typeof data.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : undefined;
      if (!pageToken) break;
    }
  }
  return { ok: true, items };
}

async function fetchDataPoints(
  dataType: string,
  filter: string | null,
  state: { token: string; fetchImpl: FetchFn; now: number },
): Promise<{ ok: boolean; items: JsonObj[]; error?: string }> {
  const items: JsonObj[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 15; page++) {
    const params = new URLSearchParams({ pageSize: '100' });
    if (filter) params.set('filter', filter);
    if (pageToken) params.set('pageToken', pageToken);
    const { status, data } = await ghFetch('GET', `/users/me/dataTypes/${dataType}/dataPoints?${params}`, undefined, state);
    if (status === 403 || status === 404) return { ok: false, items, error: `${dataType}: HTTP ${status}` };
    if (status < 200 || status >= 300) {
      const msg = (data.error as JsonObj | undefined)?.message;
      return { ok: false, items, error: `${dataType}: ${typeof msg === 'string' ? msg : `HTTP ${status}`}` };
    }
    items.push(...listItems(data));
    pageToken = typeof data.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : undefined;
    if (!pageToken) break;
  }
  return { ok: true, items };
}

type DayPatch = {
  steps?: number;
  sleepMinutes?: number;
  sleepDeepMin?: number;
  sleepRemMin?: number;
  sleepLightMin?: number;
  sleepAwakeMin?: number;
  sleepStart?: string | null;
  sleepEnd?: string | null;
  restingHr?: number;
  hrvMs?: number;
  spo2Pct?: number;
  activeZoneMin?: number;
  caloriesKcal?: number;
  weightKg?: number;
  _weightTime?: string;
};

type SleepSession = {
  day: string;
  sleepMinutes: number;
  sleepDeepMin: number | null;
  sleepRemMin: number | null;
  sleepLightMin: number | null;
  sleepAwakeMin: number | null;
  sleepStart: string | null;
  sleepEnd: string | null;
  startMs: number | null;
  endMs: number | null;
  mainSleep: boolean;
};

const SLEEP_OVERLAP_MIN_MS = 5 * 60_000;
const SLEEP_CLUSTER_GAP_MS = 3 * 60 * 60_000;

/** Parses an RFC 3339 timestamp or local civil datetime string (in `tz`) to UTC epoch ms. */
function parseTimestampMs(raw: unknown, tz: string): number | null {
  if (typeof raw !== 'string') return null;
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(raw);
  if (!m) return null;
  const wallUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
  const offsetAt = (ms: number): number => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(ms);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - ms;
  };
  const approx = wallUtc - offsetAt(wallUtc);
  return wallUtc - offsetAt(approx);
}

function parseSleepPoint(dp: JsonObj, tz: string): SleepSession | null {
  const sl = (dp.sleep ?? dp) as JsonObj;
  const iv = (sl.interval ?? dp.interval) as JsonObj | undefined;
  const day = extractDay(iv?.civilEndTime ?? iv?.endTime, tz) ?? itemDay(dp, tz, true);
  if (!day) return null;

  const summary = (sl.summary ?? {}) as JsonObj;
  const meta = (sl.metadata ?? {}) as JsonObj;
  let deep: number | null = null;
  let rem: number | null = null;
  let light: number | null = null;
  let awake: number | null = null;

  const stagesSummary = Array.isArray(summary.stagesSummary) ? (summary.stagesSummary as JsonObj[]) : Array.isArray(sl.stagesSummary) ? (sl.stagesSummary as JsonObj[]) : null;
  if (stagesSummary) {
    for (const raw of stagesSummary) {
      const kind = String(raw.type ?? raw.stage ?? '').toUpperCase();
      const mins = intOf(raw.minutes);
      if (mins == null) continue;
      if (kind === 'DEEP') deep = (deep ?? 0) + mins;
      else if (kind === 'REM') rem = (rem ?? 0) + mins;
      else if (kind === 'LIGHT') light = (light ?? 0) + mins;
      else if (kind === 'AWAKE') awake = (awake ?? 0) + mins;
    }
  } else if (Array.isArray(sl.stages)) {
    for (const raw of sl.stages as JsonObj[]) {
      const kind = String(raw.stage ?? raw.type ?? '').toUpperCase();
      const siv = (raw.interval ?? raw) as JsonObj;
      const sMs = typeof siv?.startTime === 'string' ? Date.parse(siv.startTime) : NaN;
      const eMs = typeof siv?.endTime === 'string' ? Date.parse(siv.endTime) : NaN;
      if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || eMs <= sMs) continue;
      const mins = Math.round((eMs - sMs) / 60_000);
      if (kind === 'DEEP') deep = (deep ?? 0) + mins;
      else if (kind === 'REM') rem = (rem ?? 0) + mins;
      else if (kind === 'LIGHT') light = (light ?? 0) + mins;
      else if (kind === 'AWAKE') awake = (awake ?? 0) + mins;
    }
  }

  let asleep = intOf(summary.minutesAsleep);
  if (asleep == null && (deep != null || rem != null || light != null)) asleep = (deep ?? 0) + (rem ?? 0) + (light ?? 0);
  if (asleep == null && typeof iv?.startTime === 'string' && typeof iv?.endTime === 'string') {
    const sMs = Date.parse(iv.startTime);
    const eMs = Date.parse(iv.endTime);
    if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) asleep = Math.round((eMs - sMs) / 60_000) - (awake ?? 0);
  }
  if (asleep == null || asleep <= 0) return null;

  if (awake == null) awake = intOf(summary.minutesAwake);
  const sleepStart = typeof iv?.civilStartTime === 'string' ? iv.civilStartTime : typeof iv?.startTime === 'string' ? iv.startTime : null;
  const sleepEnd = typeof iv?.civilEndTime === 'string' ? iv.civilEndTime : typeof iv?.endTime === 'string' ? iv.endTime : null;
  const startMs = parseTimestampMs(iv?.startTime, tz) ?? parseTimestampMs(iv?.civilStartTime, tz);
  const endMs = parseTimestampMs(iv?.endTime, tz) ?? parseTimestampMs(iv?.civilEndTime, tz);

  return {
    day,
    sleepMinutes: asleep,
    sleepDeepMin: deep,
    sleepRemMin: rem,
    sleepLightMin: light,
    sleepAwakeMin: awake,
    sleepStart,
    sleepEnd,
    startMs,
    endMs,
    mainSleep: meta.mainSleep === true,
  };
}

function sessionsOverlap(a: SleepSession, b: SleepSession): boolean {
  if (a.startMs != null && a.endMs != null && a.endMs > a.startMs && b.startMs != null && b.endMs != null && b.endMs > b.startMs) {
    const overlapMs = Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs);
    if (overlapMs <= 0) return false;
    const shorterMs = Math.min(a.endMs - a.startMs, b.endMs - b.startMs);
    return overlapMs > SLEEP_OVERLAP_MIN_MS || overlapMs >= shorterMs * 0.25;
  }
  return a.sleepMinutes === b.sleepMinutes && a.sleepStart === b.sleepStart && a.sleepEnd === b.sleepEnd;
}

/**
 * Merges all non-overlapping sleep sessions for a single calendar day (split nights + naps)
 * to match Google Health's daily total, while scoping sleepStart/sleepEnd to the overnight cluster.
 */
function mergeSleepSessions(sessions: SleepSession[]): DayPatch | null {
  if (!sessions.length) return null;
  const hasStages = (s: SleepSession) => s.sleepDeepMin != null || s.sleepRemMin != null || s.sleepLightMin != null;
  const prioritized = [...sessions].sort(
    (a, b) =>
      Number(b.mainSleep) - Number(a.mainSleep) ||
      b.sleepMinutes - a.sleepMinutes ||
      Number(hasStages(b)) - Number(hasStages(a)) ||
      (a.startMs ?? Infinity) - (b.startMs ?? Infinity),
  );

  const kept: SleepSession[] = [];
  for (const s of prioritized) {
    if (!kept.some((k) => sessionsOverlap(k, s))) kept.push(s);
  }
  if (!kept.length) return null;

  const sumOpt = (pick: (s: SleepSession) => number | null): number | undefined => {
    let total = 0;
    let found = false;
    for (const s of kept) {
      const v = pick(s);
      if (v != null) {
        total += v;
        found = true;
      }
    }
    return found ? total : undefined;
  };

  const anchor = kept[0]!;
  let sleepStart = anchor.sleepStart;
  let sleepEnd = anchor.sleepEnd;
  const timed = kept
    .filter((s): s is SleepSession & { startMs: number; endMs: number } => s.startMs != null && s.endMs != null && s.endMs > s.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  const anchorIdx = timed.indexOf(anchor as SleepSession & { startMs: number; endMs: number });
  if (anchorIdx >= 0) {
    let lo = anchorIdx;
    let hi = anchorIdx;
    while (lo > 0 && timed[lo]!.startMs - timed[lo - 1]!.endMs <= SLEEP_CLUSTER_GAP_MS) lo--;
    while (hi < timed.length - 1 && timed[hi + 1]!.startMs - timed[hi]!.endMs <= SLEEP_CLUSTER_GAP_MS) hi++;
    sleepStart = timed[lo]!.sleepStart;
    sleepEnd = timed[hi]!.sleepEnd;
  }

  const sleepDeepMin = sumOpt((s) => s.sleepDeepMin);
  const sleepRemMin = sumOpt((s) => s.sleepRemMin);
  const sleepLightMin = sumOpt((s) => s.sleepLightMin);
  const sleepAwakeMin = sumOpt((s) => s.sleepAwakeMin);

  return {
    sleepMinutes: kept.reduce((acc, s) => acc + s.sleepMinutes, 0),
    ...(sleepDeepMin != null ? { sleepDeepMin } : {}),
    ...(sleepRemMin != null ? { sleepRemMin } : {}),
    ...(sleepLightMin != null ? { sleepLightMin } : {}),
    ...(sleepAwakeMin != null ? { sleepAwakeMin } : {}),
    sleepStart,
    sleepEnd,
  };
}

/** Upserts synced wearable metrics for a day; preserves any already-stored fields not present in this patch. */
function upsertWearableDay(date: string, p: DayPatch, now: number): void {
  const cur = getWearableDay(date);
  run(
    `INSERT INTO wearable_daily (
       log_date, steps, sleep_minutes, sleep_deep_min, sleep_rem_min, sleep_light_min, sleep_awake_min,
       sleep_start, sleep_end, resting_hr, hrv_ms, spo2_pct, active_zone_min, calories_kcal, source, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'google_health', ?)
     ON CONFLICT (log_date) DO UPDATE SET
       steps = excluded.steps,
       sleep_minutes = excluded.sleep_minutes,
       sleep_deep_min = excluded.sleep_deep_min,
       sleep_rem_min = excluded.sleep_rem_min,
       sleep_light_min = excluded.sleep_light_min,
       sleep_awake_min = excluded.sleep_awake_min,
       sleep_start = excluded.sleep_start,
       sleep_end = excluded.sleep_end,
       resting_hr = excluded.resting_hr,
       hrv_ms = excluded.hrv_ms,
       spo2_pct = excluded.spo2_pct,
       active_zone_min = excluded.active_zone_min,
       calories_kcal = excluded.calories_kcal,
       updated_at = excluded.updated_at`,
    date,
    p.steps ?? cur?.steps ?? null,
    p.sleepMinutes ?? cur?.sleepMinutes ?? null,
    p.sleepDeepMin ?? cur?.sleepDeepMin ?? null,
    p.sleepRemMin ?? cur?.sleepRemMin ?? null,
    p.sleepLightMin ?? cur?.sleepLightMin ?? null,
    p.sleepAwakeMin ?? cur?.sleepAwakeMin ?? null,
    p.sleepStart !== undefined ? p.sleepStart : cur?.sleepStart ?? null,
    p.sleepEnd !== undefined ? p.sleepEnd : cur?.sleepEnd ?? null,
    p.restingHr ?? cur?.restingHr ?? null,
    p.hrvMs ?? cur?.hrvMs ?? null,
    p.spo2Pct ?? cur?.spo2Pct ?? null,
    p.activeZoneMin ?? cur?.activeZoneMin ?? null,
    p.caloriesKcal ?? cur?.caloriesKcal ?? null,
    nowIso(now),
  );
}

/** Syncs Fitbit Air / Google Health metrics for the last `days` calendar days (default 7, max 90). With `stepsOnly`, fetches steps only for a fast one-tap refresh. */
export async function syncNow(opts: { days?: number; stepsOnly?: boolean; now?: number; fetchImpl?: FetchFn } = {}): Promise<SyncResult> {
  const now = opts.now ?? Date.now();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const days = opts.days == null ? 7 : int(opts.days, 'days', { min: 1, max: 90 });
  const stepsOnly = opts.stepsOnly === true;
  const tz = currentTimeZone();
  const to = localDay(now, tz);
  const from = addDays(to, -(days - 1));

  const { token, row } = await validAccessToken(fetchImpl, now);
  const state = { token, fetchImpl, now };

  const byDay = new Map<string, DayPatch>();
  const touch = (d: string): DayPatch => {
    let p = byDay.get(d);
    if (!p) byDay.set(d, (p = {}));
    return p;
  };
  const inRange = (d: string | null): d is string => d != null && d >= from && d <= to;

  const warnings: string[] = [];
  const counts = { steps: 0, sleep: 0, restingHr: 0, hrv: 0, spo2: 0, activeZoneMin: 0, calories: 0, weight: 0 };

  // 1. Steps (dailyRollUp)
  const stepsRes = await fetchDailyRollup('steps', from, to, state);
  if (!stepsRes.ok && stepsRes.error) warnings.push(stepsRes.error);
  for (const item of stepsRes.items) {
    const d = itemDay(item, tz);
    const st = (item.steps ?? item) as JsonObj;
    const count = intOf(st.countSum ?? st.count);
    if (inRange(d) && count != null && count >= 0 && count <= 150_000) {
      touch(d).steps = count;
      counts.steps++;
    }
  }

  if (!stepsOnly) {
    // 2. Total calories burned (rollup-only, max 14d per chunk)
    const calRes = await fetchDailyRollup('total-calories', from, to, state);
    if (!calRes.ok && calRes.error) warnings.push(calRes.error);
    for (const item of calRes.items) {
      const d = itemDay(item, tz);
      const c = (item.totalCalories ?? item) as JsonObj;
      const kcal = intOf(c.kcalSum ?? c.kcal ?? c.calories);
      if (inRange(d) && kcal != null && kcal > 0 && kcal < 25_000) {
        touch(d).caloriesKcal = kcal;
        counts.calories++;
      }
    }

    // 3. Active Zone Minutes (dailyRollUp, with raw interval fallback)
    let azmRes = await fetchDailyRollup('active-zone-minutes', from, to, state);
    if (!azmRes.ok) {
      const fallback = await fetchDataPoints('active-zone-minutes', `interval.start_time >= "${addDays(from, -1)}T00:00:00Z"`, state);
      if (fallback.ok) azmRes = fallback;
      else if (azmRes.error) warnings.push(azmRes.error);
    }
    const azmSums = new Map<string, number>();
    for (const item of azmRes.items) {
      const d = itemDay(item, tz);
      const a = (item.activeZoneMinutes ?? item) as JsonObj;
      let mins = intOf(a.totalMinutesSum ?? a.totalMinutes ?? a.activeZoneMinutes);
      if (mins == null) {
        const fb = intOf(a.sumInFatBurnHeartZone ?? a.fatBurnMinutes);
        const ca = intOf(a.sumInCardioHeartZone ?? a.cardioMinutes);
        const pk = intOf(a.sumInPeakHeartZone ?? a.peakMinutes);
        if (fb != null || ca != null || pk != null) mins = (fb ?? 0) + (ca ?? 0) + (pk ?? 0);
      }
      if (inRange(d) && mins != null && mins >= 0) azmSums.set(d, (azmSums.get(d) ?? 0) + mins);
    }
    for (const [d, mins] of azmSums) {
      touch(d).activeZoneMin = mins;
      counts.activeZoneMin++;
    }

    // 4. Sleep (session list; wake-up day = calendar day; merges split nights + naps)
    const sleepFilter = `sleep.interval.end_time >= "${addDays(from, -1)}T00:00:00Z"`;
    const sleepRes = await fetchDataPoints('sleep', sleepFilter, state);
    if (!sleepRes.ok && sleepRes.error) warnings.push(sleepRes.error);
    const sleepByDay = new Map<string, SleepSession[]>();
    for (const item of sleepRes.items) {
      const parsed = parseSleepPoint(item, tz);
      if (!parsed || !inRange(parsed.day)) continue;
      let list = sleepByDay.get(parsed.day);
      if (!list) sleepByDay.set(parsed.day, (list = []));
      list.push(parsed);
    }
    for (const [day, sessions] of sleepByDay) {
      const merged = mergeSleepSessions(sessions);
      if (!merged) continue;
      Object.assign(touch(day), merged);
      counts.sleep++;
    }

    // 5. Daily resting heart rate
    const rhrRes = await fetchDataPoints('daily-resting-heart-rate', `daily_resting_heart_rate.date >= "${from}"`, state);
    if (!rhrRes.ok && rhrRes.error) warnings.push(rhrRes.error);
    for (const item of rhrRes.items) {
      const r = (item.dailyRestingHeartRate ?? item) as JsonObj;
      const d = extractDay(r.date, tz) ?? itemDay(item, tz);
      const bpm = intOf(r.beatsPerMinute ?? r.restingHeartRateBeatsPerMinute);
      if (inRange(d) && bpm != null && bpm >= 25 && bpm <= 220) {
        touch(d).restingHr = bpm;
        counts.restingHr++;
      }
    }

    // 6. Daily HRV (RMSSD ms)
    const hrvRes = await fetchDataPoints('daily-heart-rate-variability', `daily_heart_rate_variability.date >= "${from}"`, state);
    if (!hrvRes.ok && hrvRes.error) warnings.push(hrvRes.error);
    for (const item of hrvRes.items) {
      const h = (item.dailyHeartRateVariability ?? item) as JsonObj;
      const d = extractDay(h.date, tz) ?? itemDay(item, tz);
      const ms = numOf(h.averageHeartRateVariabilityMilliseconds ?? h.rmssdMilliseconds ?? h.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds);
      if (inRange(d) && ms != null && ms > 0 && ms < 500) {
        touch(d).hrvMs = round1(ms);
        counts.hrv++;
      }
    }

    // 7. Daily SpO2 (%)
    const spo2Res = await fetchDataPoints('daily-oxygen-saturation', `daily_oxygen_saturation.date >= "${from}"`, state);
    if (!spo2Res.ok && spo2Res.error) warnings.push(spo2Res.error);
    for (const item of spo2Res.items) {
      const o = (item.dailyOxygenSaturation ?? item) as JsonObj;
      const d = extractDay(o.date, tz) ?? itemDay(item, tz);
      const pct = numOf(o.averagePercentage ?? o.percentage);
      if (inRange(d) && pct != null && pct >= 50 && pct <= 100) {
        touch(d).spo2Pct = round1(pct);
        counts.spo2++;
      }
    }

    // 8. Optional weight import (never overwrites an existing manual weigh-in)
    if (row.syncWeight) {
      const weightRes = await fetchDataPoints('weight', `weight.sample_time.physical_time >= "${addDays(from, -1)}T00:00:00Z"`, state);
      if (!weightRes.ok && weightRes.error) warnings.push(weightRes.error);
      for (const item of weightRes.items) {
        const w = (item.weight ?? item) as JsonObj;
        const d = extractDay(item.sampleTime ?? w.sampleTime, tz) ?? itemDay(item, tz);
        const grams = numOf(w.weightGrams);
        const kg = grams != null ? round1(grams / 1000) : numOf(w.kilograms) != null ? round1(numOf(w.kilograms)!) : null;
        const stamp = String(((item.sampleTime ?? w.sampleTime) as JsonObj | undefined)?.physicalTime ?? '');
        if (inRange(d) && kg != null && kg >= 30 && kg <= 350) {
          const cur = touch(d);
          if (!cur._weightTime || stamp >= cur._weightTime) {
            cur.weightKg = kg;
            cur._weightTime = stamp;
          }
        }
      }
    }
  }

  // Persist into wearable_daily + daily_metrics (steps & optional empty-day weight)
  for (const [date, patch] of byDay) {
    const hasWearable =
      patch.steps != null ||
      patch.sleepMinutes != null ||
      patch.restingHr != null ||
      patch.hrvMs != null ||
      patch.spo2Pct != null ||
      patch.activeZoneMin != null ||
      patch.caloriesKcal != null;
    if (hasWearable) upsertWearableDay(date, patch, now);

    const metricPatch: Record<string, unknown> = {};
    if (patch.steps != null) metricPatch.steps = patch.steps;
    if (patch.weightKg != null && getMetric(date).weightKg == null) {
      metricPatch.weightKg = patch.weightKg;
      counts.weight++;
    }
    if (Object.keys(metricPatch).length) putMetric(date, metricPatch);
  }

  const summaryParts = [
    counts.steps && `${counts.steps}d steps`,
    counts.sleep && `${counts.sleep}d sleep`,
    counts.restingHr && `${counts.restingHr}d HR`,
    counts.hrv && `${counts.hrv}d HRV`,
    counts.spo2 && `${counts.spo2}d SpO2`,
    counts.activeZoneMin && `${counts.activeZoneMin}d AZM`,
    counts.calories && `${counts.calories}d kcal`,
    counts.weight && `${counts.weight}d weight`,
  ].filter(Boolean);
  const summary = summaryParts.length ? `Synced ${summaryParts.join(', ')}` : 'Synced (no new data in range)';
  const errText = warnings.length && !summaryParts.length ? warnings[0]! : null;
  if (!stepsOnly) {
    run('UPDATE google_health_auth SET last_sync_at = ?, last_sync_error = ?, last_sync_summary = ? WHERE id = 1', nowIso(now), errText, summary);
  } else {
    run('UPDATE google_health_auth SET last_sync_at = ?, last_sync_error = ? WHERE id = 1', nowIso(now), errText);
  }

  return {
    ok: true,
    from,
    to,
    syncedDays: byDay.size,
    todaySteps: byDay.get(to)?.steps ?? getMetric(to).steps,
    metrics: counts,
    warnings,
    status: status(),
  };
}

/* ---------------- read queries for Dashboard, Body, Check-in, MCP ---------------- */

export function getWearableDay(date: string): WearableDaily | null {
  const r = get('SELECT * FROM wearable_daily WHERE log_date = ?', date);
  return r ? toApi<WearableDaily>(r) : null;
}

export function wearableBetween(from: string, to: string): WearableDaily[] {
  return all('SELECT * FROM wearable_daily WHERE log_date BETWEEN ? AND ? ORDER BY log_date', from, to).map((r) => toApi<WearableDaily>(r));
}

function avg(nums: (number | null | undefined)[], digits = 0): number | null {
  const valid = nums.filter((n): n is number => n != null && Number.isFinite(n));
  if (!valid.length) return null;
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  const factor = 10 ** digits;
  return Math.round(mean * factor) / factor;
}

export type WearableAverages = {
  days: number;
  sleepMinutes: number | null;
  restingHr: number | null;
  hrvMs: number | null;
  spo2Pct: number | null;
  activeZoneMin: number | null;
  caloriesKcal: number | null;
};

function summarize(entries: WearableDaily[]): WearableAverages {
  return {
    days: entries.length,
    sleepMinutes: avg(entries.map((e) => e.sleepMinutes)),
    restingHr: avg(entries.map((e) => e.restingHr)),
    hrvMs: avg(entries.map((e) => e.hrvMs), 1),
    spo2Pct: avg(entries.map((e) => e.spo2Pct), 1),
    activeZoneMin: avg(entries.map((e) => e.activeZoneMin)),
    caloriesKcal: avg(entries.map((e) => e.caloriesKcal)),
  };
}

/** Today's wearable snapshot + 7-day averages for the dashboard. Null when not connected and no wearable data exists. */
export function wearableDashboard(date: string) {
  const auth = getAuthRow();
  const entries = wearableBetween(addDays(date, -6), date);
  const today = entries.find((e) => e.logDate === date) ?? null;
  const latest = entries.at(-1) ?? null;
  const lastSleep = [...entries].reverse().find((e) => e.sleepMinutes != null) ?? null;
  if (!auth && !entries.length) return null;
  return {
    connected: auth !== null,
    lastSyncAt: auth?.lastSyncAt ?? null,
    lastSyncError: auth?.lastSyncError ?? null,
    today,
    latest,
    lastSleep,
    avg7: summarize(entries),
  };
}

/** Wearable range response for /api/wearable and MCP recomp_get_wearable. */
export function wearablePage(days: number, date: string) {
  const clamped = Math.max(1, Math.min(90, days));
  const from = addDays(date, -(clamped - 1));
  const entries = wearableBetween(from, date);
  const auth = getAuthRow();
  return {
    days: clamped,
    from,
    to: date,
    connected: auth !== null,
    lastSyncAt: auth?.lastSyncAt ?? null,
    today: entries.find((e) => e.logDate === date) ?? null,
    latest: entries.at(-1) ?? null,
    averages: summarize(entries),
    entries: [...entries].reverse(),
  };
}

/** Weekly check-in comparison for sleep & recovery (7 days ending `date` vs 7 days before). Null when no data. */
export function wearableCheckin(date: string) {
  const curFrom = addDays(date, -6);
  const prevFrom = addDays(date, -13);
  const prevTo = addDays(date, -7);
  const curEntries = wearableBetween(curFrom, date);
  const prevEntries = wearableBetween(prevFrom, prevTo);
  if (!curEntries.length && !prevEntries.length) return null;
  const current = summarize(curEntries);
  const previous = summarize(prevEntries);
  const diff = (a: number | null, b: number | null, digits = 0) => (a != null && b != null ? Math.round((a - b) * 10 ** digits) / 10 ** digits : null);
  return {
    current,
    previous,
    deltas: {
      sleepMinutes: diff(current.sleepMinutes, previous.sleepMinutes),
      restingHr: diff(current.restingHr, previous.restingHr),
      hrvMs: diff(current.hrvMs, previous.hrvMs, 1),
      spo2Pct: diff(current.spo2Pct, previous.spo2Pct, 1),
      activeZoneMin: diff(current.activeZoneMin, previous.activeZoneMin),
      caloriesKcal: diff(current.caloriesKcal, previous.caloriesKcal),
    },
  };
}

/* ---------------- background polling ---------------- */

/** Syncs every active account with a connected Google Health token (skips accounts needing reconnect). */
export async function syncAllAccounts(fetchImpl: FetchFn = fetch, now = Date.now()): Promise<number> {
  if (!isConfigured()) return 0;
  let synced = 0;
  for (const user of listUsers()) {
    if (!user.active) continue;
    try {
      const ran = await runWithUserDb(user, async () => {
        const auth = getAuthRow();
        if (!auth) return false;
        if (auth.lastSyncError?.includes('reconnect')) return false;
        await syncNow({ days: 3, now, fetchImpl });
        return true;
      });
      if (ran) synced++;
    } catch (err) {
      console.warn(`[recomp] google health sync failed for account ${user.id}:`, (err as Error).message);
    }
  }
  return synced;
}

export function startGoogleHealthSync(): void {
  if (!isConfigured()) return;
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    syncAllAccounts()
      .catch((err) => console.error('[recomp] google health background sync failed', err))
      .finally(() => (busy = false));
  }, SYNC_INTERVAL_MS).unref();
}
