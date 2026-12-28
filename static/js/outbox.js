/**
 * The outbox: changes made in the gym (and, without signal, on the day screens: day-store.js) are kept on the phone
 * first and sent to the server in order, so a set is never
 * lost (or waited for) when the reception is bad. The list lives in localStorage per account and survives closing the
 * app; sending is retried when the signal is back, when the app is opened again and every few seconds in between.
 *
 * - Changing something twice does no harm (PATCH, DELETE), and every POST carries an Idempotency-Key, so sending
 *   again after a lost answer never adds a set twice (src/once.ts).
 * - Something added without signal gets a temporary negative id; later changes may use it in their path, it is
 *   replaced by the real id when they are sent.
 * - Every request names its account (X-Recomp-Account): the server refuses it when another one is signed in.
 */
import { api, ApiError, newKey, unreachable } from './api.js';

const KEY = (id) => `recomp.outbox.${id}`;
const TIMEOUT = 12_000;
const RETRY = [3_000, 6_000, 12_000, 25_000];
const MAX_IDS = 600;
const WORKOUT = /\/sessions\/-?\d+(\/(swap-exercise|reorder-exercises))?$/;

let account = null;
let memory = null; // used when the phone refuses localStorage (full, private mode)
let sending = null;
let timer = 0;
let failures = 0;
let failed = false;
const listeners = new Set();

function load() {
  if (memory) return memory;
  try {
    const st = JSON.parse(localStorage.getItem(KEY(account)) ?? 'null');
    if (st && Array.isArray(st.ops)) return { ops: st.ops, ids: st.ids ?? {} };
  } catch {
    /* unreadable: start clean */
  }
  return { ops: [], ids: {} };
}
function save(st) {
  const ids = Object.entries(st.ids);
  if (ids.length > MAX_IDS) st.ids = Object.fromEntries(ids.slice(-MAX_IDS));
  try {
    localStorage.setItem(KEY(account), JSON.stringify(st));
    memory = null;
  } catch {
    memory = st;
  }
}
function emit(event) {
  for (const fn of listeners) fn(event);
}

/** Listen to { type: 'change' | 'rejected', op?, error? }; returns the function that stops it. */
export function onOutbox(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** How many changes are still only on this phone. */
export const pending = () => (account == null ? 0 : load().ops.length);
/** Whether a change to something under this path is still only on this phone. */
export const waiting = (path) => account != null && load().ops.some((op) => op.path.startsWith(path));
/** True when the last try got no answer (not just "still sending"). */
export const stuck = () => failed && pending() > 0;

/** A temporary id for something added on the phone: negative, so it can't be a real one. */
let lastTemp = 0;
export function tempId() {
  lastTemp = Math.max(lastTemp + 1, Date.now() * 100 + Math.floor(Math.random() * 100));
  return -lastTemp;
}

/** The path with temporary ids replaced; null when one was never accepted by the server. */
function realPath(path, ids) {
  let ok = true;
  const out = path.replace(/\/(-\d+)(?=\/|$)/g, (_, id) => {
    if (ids[id] == null) ok = false;
    return `/${ids[id]}`;
  });
  return ok ? out : null;
}

/** A path with temporary ids as the server knows it now; null while that isn't sent yet (or was refused). */
export const sentPath = (path) => realPath(path, load().ids);

/** The real id of something added on this phone; the same (temporary, negative) one while it isn't sent yet. */
export const realId = (id) => load().ids[id] ?? id;

/**
 * Keep a change and send it as soon as possible. `temp`: the temporary id (tempId()) of what this POST creates, `temps`:
 * those of the log entries it creates, `setTemps`: those of the planned sets of a workout it starts.
 * A PATCH of something that already has one waiting is folded into it (typing 8, 82, 82.5 is one change).
 * Returns the key to ask answerTo() about.
 */
export function send(method, path, body, { temp, temps, setTemps } = {}) {
  const st = load();
  if (method === 'PATCH') {
    for (let i = st.ops.length - 1; i >= 0; i--) {
      const op = st.ops[i];
      if (op.path === path && op.method === 'PATCH' && !op.tried) {
        Object.assign(op.body, body);
        save(st);
        flush();
        return op.key;
      }
      // Finishing a workout removes its open sets, and a swap or reorder plans them anew: nothing moves from one side of that to the other.
      if (WORKOUT.test(op.path) || WORKOUT.test(path)) break;
    }
  }
  const op = { key: newKey(), method, path, body, temp, temps, setTemps, at: Date.now() };
  st.ops.push(op);
  save(st);
  emit({ type: 'change' });
  flush();
  return op.key;
}

/** Who waits for the server's word on a change: key → resolve. */
const asking = new Map();
function tell(key, word) {
  const heard = asking.get(key);
  asking.delete(key);
  heard?.(word);
  return heard != null;
}

/** No word yet: whoever waits goes on with what the phone knows, in the order the changes were made. */
const stopAsking = () => [...asking.keys()].forEach((key) => tell(key, null));

/** What the server says to a change just sent, { data } or { error }; null when it says nothing within `ms` (the change stays kept). */
export function answerTo(key, ms) {
  return new Promise((resolve) => {
    asking.set(key, resolve);
    setTimeout(() => asking.has(key) && stopAsking(), ms);
  });
}

/** Worth trying again later: no answer, a server that is restarting or busy, or another account signed in here. */
function retryable(err, op) {
  if (unreachable(err) || err?.status === 401 || err?.data?.wrongAccount) return true;
  if ([408, 425, 429, 502, 503, 504].includes(err?.status) || err?.status > 504) return true;
  return err?.status === 500 && (op.errors ?? 0) < 5;
}

function update(key, fn) {
  const st = load();
  fn(st, st.ops.findIndex((o) => o.key === key));
  save(st);
}
const drop = (key) => update(key, (st, i) => i >= 0 && st.ops.splice(i, 1));

async function sendAll() {
  for (;;) {
    const st = load();
    const op = st.ops[0];
    if (!op) break;
    const path = realPath(op.path, st.ids);
    if (path == null) {
      drop(op.key); // it belongs to something the server refused
      tell(op.key, { error: new ApiError(404, 'That was not saved.') });
      emit({ type: 'change' });
      continue;
    }
    update(op.key, (s, i) => i >= 0 && (s.ops[i].tried = true));
    try {
      const data = await api(op.method, path, op.body, { direct: true, timeout: TIMEOUT, headers: { 'X-Recomp-Account': String(account), ...(op.method === 'POST' ? { 'Idempotency-Key': op.key } : {}) } });
      update(op.key, (s, i) => {
        if (i >= 0) s.ops.splice(i, 1);
        const id = data?.id ?? data?.session?.id;
        if (op.temp != null && id != null) s.ids[op.temp] = id;
        op.temps?.forEach((t, n) => data?.logs?.[n] && (s.ids[t] = data.logs[n].id));
        op.setTemps?.forEach((t, n) => data?.setIds?.[n] != null && (s.ids[t] = data.setIds[n]));
      });
      failures = 0;
      failed = false;
      tell(op.key, { data });
    } catch (err) {
      if (retryable(err, op)) {
        if (err.status === 500) update(op.key, (s, i) => i >= 0 && (s.ops[i].errors = (s.ops[i].errors ?? 0) + 1));
        failed = true;
        stopAsking();
        clearTimeout(timer);
        timer = setTimeout(flush, RETRY[Math.min(failures++, RETRY.length - 1)]);
        timer?.unref?.();
        emit({ type: 'change' });
        return;
      }
      drop(op.key);
      if (op.method === 'DELETE' && err?.status === 404) tell(op.key, { data: { ok: true } });
      else if (!tell(op.key, { error: err })) emit({ type: 'rejected', op, error: err });
    }
    emit({ type: 'change' });
  }
}

/** Send what is waiting now. Resolves when everything is sent or a try got no answer. */
export function flush() {
  if (account == null) return Promise.resolve();
  if (sending) return sending;
  if (!load().ops.length) return Promise.resolve();
  clearTimeout(timer);
  const locks = globalThis.navigator?.locks;
  // One tab at a time, so two open tabs don't send the same change side by side.
  sending = (locks ? locks.request('recomp-outbox', sendAll) : sendAll()).finally(() => {
    sending = null;
    if (!failed && load().ops.length) flush(); // added while the last answer came in
  });
  return sending;
}

/** Wait until everything is sent, `ms` at most; true when nothing is left on the phone. */
export async function settled(ms = 2500) {
  if (!pending()) return true;
  let t;
  await Promise.race([flush(), new Promise((r) => (t = setTimeout(r, ms)))]);
  clearTimeout(t);
  return !pending();
}

/** Start for the signed-in account (its id): sends what was left from last time and listens for the signal. */
export function startOutbox(accountId) {
  account = accountId;
  memory = null;
  failures = 0;
  failed = false;
  flush();
}
if (typeof window !== 'undefined') {
  const now = () => {
    failures = 0;
    flush();
  };
  window.addEventListener('online', now);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && now());
}
