/** The gym outbox (static/js/outbox.js) against a real server, with a connection that fails in every way it can. */
import http from 'node:http';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { client, login, startServer, TEST_ORIGIN, testEnv, type Server } from './helpers.ts';

testEnv();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let srv: Server;
let call: ReturnType<typeof client>;
let cookie = '';
let outbox: any;
let gym: any;
/** 'ok'; 'down': nothing leaves the phone; 'mute': the server does the work but its answer is lost. */
let signal: 'ok' | 'down' | 'mute' = 'ok';
const sent: string[] = [];
const store = new Map<string, string>();

before(async () => {
  srv = await startServer();
  cookie = await login(srv.base, 'dev');
  call = client(srv.base, cookie);
  const realFetch = globalThis.fetch;
  const g = globalThis as Record<string, unknown>;
  g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, String(v)), removeItem: (k: string) => void store.delete(k) };
  const phoneFetch = async (url: string, init: RequestInit) => {
    if (!url.startsWith('/')) return realFetch(url, init);
    sent.push(`${init.method} ${url}`);
    if (signal === 'down') throw new TypeError('Failed to fetch');
    const r = await realFetch(srv.base + url, { ...init, headers: { ...(init.headers as Record<string, string>), Cookie: cookie, Origin: TEST_ORIGIN } });
    if (signal === 'mute') {
      await r.arrayBuffer();
      throw new TypeError('Failed to fetch');
    }
    return r;
  };
  g.fetch = phoneFetch;
  outbox = await import(pathToFileURL(path.join(ROOT, 'static/js/outbox.js')).href);
  outbox.startOutbox(1);
  gym = await import(pathToFileURL(path.join(ROOT, 'static/js/gym-store.js')).href);
  gym.startGymStore(1);
});
after(() => srv.close());

const sets = async (id: number) => (await call('GET', `/api/workouts/sessions/${id}`)).data.exercises.flatMap((e: any) => e.sets.map((s: any) => ({ ...s, exercise: e.name })));

test('outbox: a workout logged without signal arrives in order, with temporary ids replaced', async () => {
  const s = (await call('POST', '/api/workouts/sessions', { templateCode: 'A' })).data;
  const id = s.session.id;
  const first = s.exercises[0].sets[0];
  signal = 'down';
  outbox.send('PATCH', `/api/workouts/sets/${first.id}`, { weightKg: 80, reps: 8, completed: true });
  const temp = outbox.tempId();
  assert.ok(temp < 0 && Number.isSafeInteger(temp));
  outbox.send('POST', `/api/workouts/sessions/${id}/sets`, { exerciseName: 'Farmer walk', completed: false }, { temp });
  outbox.send('PATCH', `/api/workouts/sets/${temp}`, { weightKg: 4 });
  outbox.send('PATCH', `/api/workouts/sets/${temp}`, { weightKg: 40, reps: 12 });
  outbox.send('PATCH', `/api/workouts/sets/${temp}`, { completed: true });
  assert.equal(await outbox.settled(500), false);
  assert.equal(outbox.stuck(), true);
  assert.equal(outbox.pending(), 3, 'changes of one set are folded together');
  assert.equal((await sets(id)).filter((x: any) => x.completed).length, 0);

  // The app is closed and opened again: the changes are still there.
  signal = 'ok';
  outbox.startOutbox(1);
  assert.equal(await outbox.settled(3000), true);
  const now = await sets(id);
  assert.deepEqual(now.filter((x: any) => x.completed).map((x: any) => [x.exercise, x.weightKg, x.reps]), [[s.exercises[0].name, 80, 8], ['Farmer walk', 40, 12]]);

  // A temporary id keeps working after everything was sent.
  outbox.send('PATCH', `/api/workouts/sets/${temp}`, { reps: 13 });
  assert.equal(await outbox.settled(3000), true);
  assert.equal((await sets(id)).find((x: any) => x.exercise === 'Farmer walk').reps, 13);
  await call('DELETE', `/api/workouts/sessions/${id}`);
});

test('outbox: a lost answer never adds a set twice', async () => {
  const id = (await call('POST', '/api/workouts/sessions', { empty: true })).data.session.id;
  signal = 'mute';
  outbox.send('POST', `/api/workouts/sessions/${id}/sets`, { exerciseName: 'Row', weightKg: 50, reps: 10 }, { temp: outbox.tempId() });
  await outbox.settled(500);
  await outbox.flush();
  await outbox.flush();
  assert.equal(outbox.pending(), 1);
  assert.equal((await sets(id)).length, 1, 'the server has it, the phone does not know yet');
  signal = 'ok';
  await outbox.flush();
  assert.equal(outbox.pending(), 0);
  assert.equal((await sets(id)).length, 1);
  await call('DELETE', `/api/workouts/sessions/${id}`);
});

test('outbox: finishing a workout keeps the sets checked before it, whatever was queued', async () => {
  const s = (await call('POST', '/api/workouts/sessions', { templateCode: 'B' })).data;
  const id = s.session.id;
  const [a, b] = s.exercises[0].sets;
  signal = 'down';
  outbox.send('PATCH', `/api/workouts/sessions/${id}`, { notes: 'seat 4' });
  outbox.send('PATCH', `/api/workouts/sessions/${id}`, { notes: 'seat 5' });
  outbox.send('PATCH', `/api/workouts/sets/${a.id}`, { weightKg: 60, reps: 9, completed: true });
  outbox.send('PATCH', `/api/workouts/sets/${b.id}`, { weightKg: 60, reps: 8, completed: true });
  outbox.send('PATCH', `/api/workouts/sessions/${id}`, { completed: true, notes: 'seat 5, good' });
  await outbox.settled(300);
  signal = 'ok';
  await outbox.flush();
  const d = (await call('GET', `/api/workouts/sessions/${id}`)).data;
  assert.ok(d.session.completedAt);
  assert.equal(d.session.notes, 'seat 5, good');
  assert.deepEqual(d.exercises[0].sets.map((x: any) => x.reps), [9, 8]);
  await call('DELETE', `/api/workouts/sessions/${id}`);
});

test('outbox: a change the server refuses is dropped and reported; the rest still arrives', async () => {
  const s = (await call('POST', '/api/workouts/sessions', { templateCode: 'A' })).data;
  const id = s.session.id;
  const [a, b] = s.exercises[0].sets;
  const refused: string[] = [];
  const stop = outbox.onOutbox((e: any) => e.type === 'rejected' && refused.push(e.error.message));
  signal = 'down';
  outbox.send('PATCH', `/api/workouts/sets/${a.id}`, { weightKg: 99_999 });
  const temp = outbox.tempId();
  outbox.send('POST', `/api/workouts/sessions/${id}/sets`, { exerciseName: '' }, { temp });
  outbox.send('PATCH', `/api/workouts/sets/${temp}`, { completed: true });
  outbox.send('PATCH', `/api/workouts/sets/${b.id}`, { weightKg: 70, reps: 7, completed: true });
  await outbox.settled(300);
  signal = 'ok';
  await outbox.flush();
  stop();
  assert.equal(outbox.pending(), 0);
  assert.equal(refused.length, 2);
  assert.match(refused[0]!, /WeightKg must be at most 1000/i);
  assert.deepEqual((await sets(id)).filter((x: any) => x.completed).map((x: any) => x.weightKg), [70]);
  await call('DELETE', `/api/workouts/sessions/${id}`);
});

test('a workout started without signal: the plan is the same as the server makes, and all of it arrives once', async () => {
  const date = '2026-12-10';
  const before = (await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-08' })).data;
  for (const s of before.exercises[0].sets) await call('PATCH', `/api/workouts/sets/${s.id}`, { weightKg: 60, reps: before.exercises[0].repMax, completed: true });
  await call('PATCH', `/api/workouts/sets/${before.exercises[1].sets[0].id}`, { weightKg: 40, reps: 9, completed: true });
  await call('PATCH', `/api/workouts/sessions/${before.session.id}`, { completed: true });
  const page = await gym.loadGym(date);
  const a = page.templates.find((t: any) => t.code === 'A');

  // What the server would plan, to compare with.
  const theirs = (await call('POST', '/api/workouts/sessions', { templateCode: 'A', date })).data;
  await call('DELETE', `/api/workouts/sessions/${theirs.session.id}`);
  const plan = (d: any) => d.exercises.map((e: any) => ({ name: e.name, pr: e.pr, hint: e.progression.hint, slot: e.templateExerciseId, sets: e.sets.map((s: any) => [s.setNumber, s.weightKg, s.reps, s.completed, s.templateExerciseId]) }));

  signal = 'down';
  const w = await gym.startWorkout(date, a.id);
  assert.ok(w.id < 0 && !w.resumed);
  const mine = await gym.loadWorkout(w.id);
  assert.deepEqual(plan(mine), plan(theirs));
  assert.equal((await gym.startWorkout(date, a.id)).id, w.id, 'starting again goes on with the same one');
  assert.equal((await gym.loadGym(date)).activeSession.session.id, w.id);

  const today = { activeSessionId: null, next: page.next, week: page.week };
  assert.equal(gym.workoutCard(today, date).activeSessionId, w.id);
  assert.equal(gym.workoutCard(today, '2026-12-14').week.done, 0, 'a new week starts at nothing');

  const [one, two] = mine.exercises[0].sets;
  outbox.send('PATCH', `/api/workouts/sets/${one.id}`, { completed: true });
  signal = 'mute'; // the server gets it, its answer is lost
  await outbox.flush();
  signal = 'down';
  outbox.send('PATCH', `/api/workouts/sets/${two.id}`, { completed: true, reps: 7 });
  const completedAt = new Date().toISOString();
  outbox.send('PATCH', `/api/workouts/sessions/${w.id}`, { completed: true, completedAt });
  outbox.startOutbox(1); // the app is closed and opened again
  await outbox.settled(300);
  signal = 'ok';
  assert.equal(await outbox.settled(3000), true);

  const id = outbox.realId(w.id);
  assert.ok(id > 0);
  const d = await gym.loadWorkout(w.id);
  assert.equal(d.session.id, id);
  assert.equal(d.session.completedAt, completedAt);
  assert.equal(d.session.startedAt, mine.session.startedAt);
  assert.equal(d.session.templateId, a.id);
  assert.deepEqual(d.exercises[0].sets.map((s: any) => [s.weightKg, s.reps]), [[one.weightKg, one.reps], [two.weightKg, 7]]);
  assert.equal(gym.workoutCard(today, date), today, 'sent: the server knows best again');
  const after = (await call('GET', '/api/workouts')).data;
  assert.equal(after.activeSession, null);
  assert.equal(after.history.filter((s: any) => s.sessionDate === date).length, 1);
  for (const x of [id, before.session.id]) await call('DELETE', `/api/workouts/sessions/${x}`);
});

test('a workout started without signal is never refused: another one in progress, a template that is gone, a wrong clock', async () => {
  const t = (await call('POST', '/api/workouts/templates', { code: 'Z', name: 'Gone soon' })).data;
  const ex = (await call('POST', `/api/workouts/templates/${t.id}/exercises`, { name: 'Sled push', targetSets: 2, repMin: 8, repMax: 10 })).data;
  const other = (await call('POST', '/api/workouts/sessions', { empty: true })).data;
  await call('DELETE', `/api/workouts/templates/${t.id}`);
  const start = { templateId: t.id, templateCode: 'Z', templateName: 'Gone soon', sets: [{ templateExerciseId: ex.id, exerciseName: 'Sled push', setNumber: 1, weightKg: 50, reps: 8 }] };
  const r = await call('POST', '/api/workouts/sessions', { ...start, startedAt: '2099-01-01T00:00:00Z' });
  assert.equal(r.status, 201);
  assert.equal(r.data.session.templateName, 'Gone soon');
  assert.ok(Date.parse(r.data.session.startedAt) <= Date.now());
  assert.deepEqual(r.data.exercises.map((e: any) => [e.name, e.sets.length]), [['Sled push', 1]]);
  assert.equal(r.data.setIds.length, 1);
  assert.equal((await call('POST', '/api/workouts/sessions', { sets: 'no' })).status, 400);
  const early = await call('PATCH', `/api/workouts/sessions/${r.data.session.id}`, { completed: true, completedAt: '2001-01-01T00:00:00Z' });
  assert.ok(Date.parse(early.data.session.completedAt) >= Date.parse(early.data.session.startedAt), 'never finished before it started');
  for (const x of [other.session.id, r.data.session.id]) await call('DELETE', `/api/workouts/sessions/${x}`);
});

test('a note at an exercise (seat height), changed without signal: in the next workout too, and it arrives', async () => {
  const page = await gym.loadGym('2026-12-10');
  const ex = page.templates[0].exercises[0];
  signal = 'down';
  outbox.send('PATCH', `/api/workouts/exercises/${ex.id}`, { notes: 'Seat 4, pin 7' });
  gym.keepNote(ex.id, 'Seat 4, pin 7');
  assert.equal((await gym.loadGym('2026-12-10')).templates[0].exercises[0].notes, 'Seat 4, pin 7');
  for (const x of gym.knownExercises().filter((k: any) => k.name === ex.name)) assert.equal(x.notes, 'Seat 4, pin 7', 'swapping back to it shows it too');
  signal = 'ok';
  await outbox.flush();
  const now = (await call('GET', '/api/workouts')).data.templates[0].exercises[0];
  assert.deepEqual([now.notes, now.name, now.targetSets], ['Seat 4, pin 7', ex.name, ex.targetSets], 'only the note changed');
});

test('the kept workout goes away once it was finished on another device', async () => {
  const s = (await call('POST', '/api/workouts/sessions', { empty: true })).data;
  await gym.loadWorkout(s.session.id);
  await call('DELETE', `/api/workouts/sessions/${s.session.id}`);
  await gym.loadGym('2026-12-10');
  signal = 'down';
  assert.equal((await gym.loadGym('2026-12-10')).activeSession, null);
  signal = 'ok';
});

test('a workout filled in afterwards counts for its own day, and can be moved to another one', async () => {
  const date = '2026-12-16';
  const done = (await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-15' })).data;
  await call('PATCH', `/api/workouts/sets/${done.exercises[0].sets[0].id}`, { weightKg: 60, reps: 8, completed: true });
  await call('PATCH', `/api/workouts/sessions/${done.session.id}`, { completed: true });
  const page = await gym.loadGym(date);
  assert.deepEqual([page.week.done, page.next.code], [1, 'B']);

  signal = 'down';
  const w = await gym.startWorkout(date, page.next.templateId, '2026-12-12');
  const d = await gym.loadWorkout(w.id);
  assert.equal(d.session.sessionDate, '2026-12-12');
  outbox.send('PATCH', `/api/workouts/sets/${d.exercises[0].sets[0].id}`, { completed: true, weightKg: 50, reps: 9 });
  outbox.send('PATCH', `/api/workouts/sessions/${w.id}`, { completed: true, completedAt: d.session.startedAt });
  d.exercises[0].sets[0].completed = true;
  d.session.completedAt = d.session.startedAt;
  gym.finishOnPhone(d);
  const kept = await gym.loadGym(date);
  assert.deepEqual([kept.week.done, kept.next.code], [1, 'B'], 'last week: not one of this week, and not the last workout');
  assert.deepEqual(kept.history.slice(0, 2).map((s: any) => s.sessionDate), ['2026-12-15', '2026-12-12']);

  signal = 'ok';
  assert.equal(await outbox.settled(3000), true);
  const id = outbox.realId(w.id);
  const theirs = (await call('GET', `/api/workouts/sessions/${id}`)).data.session;
  assert.deepEqual([theirs.sessionDate, theirs.completedAt], ['2026-12-12', theirs.startedAt]);
  assert.equal((await gym.loadGym(date)).week.done, 1);
  outbox.send('PATCH', `/api/workouts/sessions/${id}`, { sessionDate: '2026-12-14' });
  assert.equal(await outbox.settled(3000), true);
  assert.equal((await gym.loadGym(date)).week.done, 2);
  for (const x of [id, done.session.id]) await call('DELETE', `/api/workouts/sessions/${x}`);
});

test("outbox: kept changes never reach another account's data", async () => {
  const made = (await call('POST', '/api/admin/users', { username: 'kim', sendEmail: false })).data;
  const link = new URL(made.inviteUrl).pathname.replace('/invite/', '/auth/invite/');
  const r = await fetch(srv.base + link, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN }, body: JSON.stringify({ password: 'a long password' }) });
  const kim = r.headers.get('set-cookie')!.split(';')[0]!;
  const id = (await call('POST', '/api/workouts/sessions', { empty: true })).data.session.id;
  const kims = (await client(srv.base, kim)('POST', '/api/workouts/sessions', { templateCode: 'A' })).data;
  assert.equal(kims.session.id !== undefined, true);

  const mine = cookie;
  cookie = kim; // someone else signs in on this phone while a change of account 1 is still waiting
  outbox.send('POST', `/api/workouts/sessions/${kims.session.id}/sets`, { exerciseName: 'Not yours', weightKg: 1, reps: 1 });
  await outbox.settled(500);
  assert.equal(outbox.pending(), 1, 'refused, and kept for its own account');
  const theirs = (await client(srv.base, kim)('GET', `/api/workouts/sessions/${kims.session.id}`)).data;
  assert.ok(!theirs.exercises.some((e: any) => e.name === 'Not yours'));
  outbox.startOutbox(made.user.id);
  assert.equal(outbox.pending(), 0, 'each account has its own list');
  cookie = mine;
  outbox.startOutbox(1);
  await outbox.settled(2000);
  assert.equal(outbox.pending(), 0);
  await call('DELETE', `/api/workouts/sessions/${id}`);
});

test('Idempotency-Key: the same key answers the same, another route or a bad key is refused, no key means no memory', async () => {
  const post = (p: string, body: unknown, key?: string) => fetch(srv.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: TEST_ORIGIN, ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
  const drink = { date: '2026-12-01', drinkType: 'water', amountMl: 250 };
  const one = await post('/api/hydration', drink, 'key-0000001');
  const two = await post('/api/hydration', drink, 'key-0000001');
  assert.deepEqual([one.status, two.status], [201, 201]);
  assert.deepEqual(await one.json(), await two.json());
  await post('/api/hydration', drink);
  await post('/api/hydration', drink);
  assert.equal((await call('GET', '/api/hydration?date=2026-12-01')).data.totalMl, 750);
  assert.equal((await post('/api/shopping', { name: 'Milk' }, 'key-0000001')).status, 400);
  assert.equal((await post('/api/hydration', drink, 'no spaces!')).status, 400);
  // A refused request is not remembered: the same key may succeed later.
  assert.equal((await post('/api/hydration', { ...drink, amountMl: -1 }, 'key-0000002')).status, 400);
  assert.equal((await post('/api/hydration', drink, 'key-0000002')).status, 201);
});

test('Idempotency-Key: a request that hangs halfway on a bad connection and is sent again meanwhile is still done once', async () => {
  const drink = JSON.stringify({ date: '2026-12-02', drinkType: 'water', amountMl: 250 });
  const send = () => {
    const req = http.request(srv.base + '/api/hydration', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': drink.length, Cookie: cookie, Origin: TEST_ORIGIN, 'Idempotency-Key': 'key-0000003' } });
    const status = new Promise((resolve, reject) => req.on('response', (res) => resolve(res.resume().statusCode)).on('error', reject));
    return { req, status };
  };
  const slow = send();
  slow.req.write(drink.slice(0, 10));
  await new Promise((r) => setTimeout(r, 60));
  const again = send();
  again.req.write(drink.slice(0, 10));
  await new Promise((r) => setTimeout(r, 60));
  slow.req.end(drink.slice(10));
  again.req.end(drink.slice(10));
  assert.deepEqual(await Promise.all([slow.status, again.status]), [201, 201]);
  assert.equal((await call('GET', '/api/hydration?date=2026-12-02')).data.totalMl, 250);
});

test('gym: swapping a busy machine works on the phone, and the server ends up with the same workout', async () => {
  signal = 'ok';
  const day = '2026-11-20';
  const pick = (d: any) =>
    d.exercises.map((e: any) => ({
      ...Object.fromEntries(['name', 'templateExerciseId', 'swappedFrom', 'targetSets', 'repMin', 'repMax', 'restSeconds', 'notes', 'readyToProgress', 'progression', 'pr'].map((k) => [k, e[k]])),
      last: e.previous?.date ?? null,
      sets: e.sets.map((s: any) => [s.exerciseName, s.setNumber, s.weightKg, s.reps, s.completed]),
    }));
  /** A finished workout with these sets, so there is a last time to go by. */
  const done = async (date: string, sets: [string, number | null, number][]) => {
    const { data } = await call('POST', '/api/workouts/sessions', { date, templateName: 'Before' });
    for (const [exerciseName, weightKg, reps] of sets) await call('POST', `/api/workouts/sessions/${data.session.id}/sets`, { exerciseName, weightKg, reps });
    await call('PATCH', `/api/workouts/sessions/${data.session.id}`, { completed: true });
  };
  await call('PATCH', '/api/workouts/exercises/' + (await call('GET', '/api/workouts')).data.templates[0].exercises[0].id, { notes: 'Seat 4' });
  const templates = (await call('GET', '/api/workouts')).data.templates;
  const [first, second] = templates[0].exercises;
  const other = templates[1].exercises.find((e: any) => !templates[0].exercises.some((x: any) => x.name === e.name));
  await done('2026-11-10', [...Array.from({ length: 5 }, (): [string, number, number] => [other.name, 60, other.repMax]), ['Goblet squat', 24, 9], ['Goblet squat', 26, 8]]);
  await done('2026-11-12', [['Push-ups', null, 15]]);

  await gym.loadGym(day);
  gym.finishOnPhone(null); // after a workout it asks for them again
  await gym.loadGym(day);
  for (let i = 0; i < 40 && !gym.knownExercises().some((x: any) => x.name === 'Push-ups'); i++) await new Promise((r) => setTimeout(r, 25));
  const { id } = await gym.startWorkout(day, templates[0].id);
  let d = await gym.loadWorkout(id);
  const swap = (from: string, to: string) => {
    const ex = d.exercises.find((x: any) => x.name === from);
    const templateExerciseId = ex.templateExerciseId || null;
    const { name, sets } = gym.swapOnPhone(d, ex, to);
    outbox.send('POST', `/api/workouts/sessions/${id}/swap-exercise`, { from, to: name, templateExerciseId, sets });
    return d.exercises.find((x: any) => x.name === name);
  };
  const tick = (set: any, body: object) => outbox.send('PATCH', `/api/workouts/sets/${set.id}`, Object.assign(set, body, { completed: true }) && { ...body, completed: true });
  const equal = async (what: string) => {
    signal = 'ok';
    for (let i = 0; i < 20 && !(await outbox.settled(1000)); i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(outbox.pending(), 0, what);
    assert.deepEqual(pick(d), pick((await call('GET', `/api/workouts/sessions/${outbox.realId(id)}`)).data), what);
    signal = 'down';
  };

  signal = 'down';
  // An exercise of the other workout, that is ready for more weight.
  const a = swap(first.name, other.name.toUpperCase());
  assert.equal(a.name, other.name);
  assert.equal(a.swappedFrom, first.name);
  assert.ok(a.sets.every((s: any) => s.weightKg > 60 && s.reps === other.repMin), 'more weight, from the bottom of the range');
  tick(a.sets[0], { weightKg: 70, reps: 9 });
  await equal('swapped to an exercise of another workout');

  // Changed before and after a swap in one go without signal: what was typed last is what counts.
  const b = d.exercises.find((x: any) => x.name === second.name);
  outbox.send('PATCH', `/api/workouts/sets/${b.sets[0].id}`, { weightKg: 11 });
  const c = swap(second.name, 'goblet squat');
  assert.deepEqual(c.sets.map((s: any) => [s.weightKg, s.reps]).slice(0, 2), [[26, 9], [26, 8]]);
  tick(c.sets[0], { weightKg: 28, reps: 10 });
  await equal('swapped to one that is in no workout');

  // And back: the done set stays with the exercise it was done on.
  assert.equal(swap('Goblet squat', second.name).swappedFrom, null);
  assert.equal(swap(other.name, first.name).notes, 'Seat 4');
  await equal('both swapped back');
  assert.deepEqual(d.exercises.slice(0, 4).map((x: any) => x.name), [first.name, other.name, second.name, 'Goblet squat']);

  // Something never done, then something without weight.
  assert.equal(swap(first.name, 'Zercher squat').sets[0].weightKg, null);
  await equal('swapped to a new exercise');
  swap('Zercher squat', 'push-ups');
  await equal('swapped once more');

  // An exercise added by hand has no place in the template.
  const extra = gym.extraExercise('Cable curl');
  extra.sets.push({ id: outbox.tempId(), exerciseName: 'Cable curl', setNumber: 1, weightKg: null, reps: null, completed: false, isWarmup: false });
  outbox.send('POST', `/api/workouts/sessions/${id}/sets`, { exerciseName: 'Cable curl', setNumber: 1, weightKg: null, reps: null, completed: false }, { temp: extra.sets[0].id });
  d.exercises.push(extra);
  await equal('added by hand');
  swap('Cable curl', 'Goblet squat x');
  await equal('an added one swapped');
  signal = 'ok';
  await call('DELETE', `/api/workouts/sessions/${outbox.realId(id)}`);
});

test('gym: reordering exercises without signal arrives in the same order, and set changes do not fold across the reorder', async () => {
  signal = 'ok';
  const day = '2026-11-25';
  const page = await gym.loadGym(day);
  const template = page.templates.find((t: any) => t.code === 'B');
  assert.ok(template, 'template B on the kept Gym page');
  assert.equal(outbox.pending(), 0);

  signal = 'down';
  const w = await gym.startWorkout(day, template.id);
  assert.ok(w.id < 0, 'started on the phone, not sent yet');
  const d = await gym.loadWorkout(w.id);
  const names = d.exercises.map((e: any) => e.name);
  assert.ok(names.length >= 5);
  const order = [names[4]!, names[1]!, names[3]!]; // some of them: the rest keep their relative place after these
  const target = d.exercises[0].sets[1];
  const blocker = d.exercises[1].sets[0];

  // One PATCH starts the attempt (so it is marked tried); the next one waits, still foldable, when the reorder goes in.
  outbox.send('PATCH', `/api/workouts/sets/${blocker.id}`, { reps: 9 });
  outbox.send('PATCH', `/api/workouts/sets/${target.id}`, { weightKg: 55 });

  gym.reorderOnPhone(d, order);
  const phone = { names: d.exercises.map((e: any) => e.name), sort: d.exercises.map((e: any) => e.sortOrder) };
  const unlisted = names.filter((n: string) => !order.some((o: string) => o.toLowerCase() === n.toLowerCase()));
  assert.deepEqual(phone.names, [...order, ...unlisted], 'listed first, the unlisted after them in their old relative order');
  assert.deepEqual(phone.sort, phone.names.map((_: unknown, i: number) => i), 'sortOrder follows the new order');

  // While offline, what the phone keeps is already in the new order.
  const kept = gym.keptWorkout(w.id);
  assert.deepEqual(kept.exercises.map((e: any) => e.name), phone.names);
  assert.deepEqual(kept.exercises.map((e: any) => e.sortOrder), phone.sort);

  outbox.send('POST', `/api/workouts/sessions/${outbox.realId(w.id)}/reorder-exercises`, { order });
  // Set changes on both sides of the reorder: the ones after it fold together, never into the one before it.
  outbox.send('PATCH', `/api/workouts/sets/${target.id}`, { weightKg: 60, reps: 10, completed: true });
  outbox.send('PATCH', `/api/workouts/sets/${target.id}`, { reps: 11 });

  assert.equal(outbox.pending(), 5, 'start, two changes, the reorder and the change after it stay apart');
  const stored = JSON.parse(store.get('recomp.outbox.1') ?? '{}');
  assert.deepEqual(stored.ops.map((o: any) => `${o.method} ${o.path}`), [
    'POST /api/workouts/sessions',
    `PATCH /api/workouts/sets/${blocker.id}`,
    `PATCH /api/workouts/sets/${target.id}`,
    `POST /api/workouts/sessions/${w.id}/reorder-exercises`,
    `PATCH /api/workouts/sets/${target.id}`,
  ]);
  assert.deepEqual(stored.ops[2].body, { weightKg: 55 }, 'the change before the reorder is kept as it was');
  assert.deepEqual(stored.ops[4].body, { weightKg: 60, reps: 11, completed: true }, 'the changes after it fold together');
  assert.deepEqual(gym.keptWorkout(w.id).exercises.map((e: any) => e.name), phone.names, 'queuing changes leaves the kept order alone');

  // Nothing leaves the phone while there is no signal.
  assert.equal(await outbox.settled(300), false);
  assert.equal(outbox.pending(), 5);
  assert.equal(gym.keptWorkout(w.id).exercises[0].name, phone.names[0], 'still reordered on the phone');

  // Signal back: all of it arrives, and the server's order is exactly the phone's.
  signal = 'ok';
  assert.equal(await outbox.settled(3000), true);
  assert.equal(outbox.pending(), 0);
  const id = outbox.realId(w.id);
  assert.ok(id > 0);
  const server = (await call('GET', `/api/workouts/sessions/${id}`)).data;
  assert.deepEqual(server.session.exerciseOrder, order);
  assert.deepEqual(server.exercises.map((e: any) => e.name), phone.names, 'the server order matches the phone');
  assert.deepEqual(server.exercises.map((e: any) => e.sortOrder), phone.sort, 'the server sortOrder matches the phone');
  const sets = server.exercises.flatMap((e: any) => e.sets);
  const done = sets.filter((s: any) => s.id === outbox.realId(target.id));
  assert.equal(done.length, 1);
  assert.deepEqual([done[0].weightKg, done[0].reps, done[0].completed], [60, 11, true], 'what was typed last after the reorder counts');
  assert.equal(sets.find((s: any) => s.id === outbox.realId(blocker.id)).reps, 9);

  await call('DELETE', `/api/workouts/sessions/${id}`);
  gym.finishOnPhone(null);
});

test('gym: swapping a reordered stand-in takes its place above the template card on the phone and the server alike', async () => {
  signal = 'ok';
  const day = '2026-11-27';
  const page = await gym.loadGym(day);
  const template = page.templates.find((t: any) => t.code === 'B');
  assert.ok(template && template.exercises.length >= 3);
  const original = template.exercises[0];
  const standIn = 'Dumbbell Press';
  const third = 'Cable Fly';
  assert.ok(!template.exercises.some((e: any) => [standIn, third].includes(e.name)), 'names that are not already in this workout');

  signal = 'down';
  const w = await gym.startWorkout(day, template.id);
  assert.ok(w.id < 0, 'started on the phone, not sent yet');
  const d = await gym.loadWorkout(w.id);
  const tick = (set: any, body: object) => outbox.send('PATCH', `/api/workouts/sets/${set.id}`, Object.assign(set, body, { completed: true }) && { ...body, completed: true });
  const swap = (ex: any, to: string) => {
    const templateExerciseId = ex.templateExerciseId || null;
    const { name, sets } = gym.swapOnPhone(d, ex, to);
    outbox.send('POST', `/api/workouts/sessions/${w.id}/swap-exercise`, { from: ex.name, to: name, templateExerciseId, sets });
    return d.exercises.find((x: any) => x.name === name);
  };

  // Tick set 1 of the first exercise, so the card keeps a done set when it is swapped.
  const first = d.exercises.find((x: any) => x.name === original.name);
  assert.ok(first);
  tick(first.sets[0], { weightKg: 50, reps: 8 });

  // Swap it to a stand-in: the done set stays with the original, the pending sets move to the stand-in.
  const stand = swap(first, standIn);
  assert.equal(stand.name, standIn);
  assert.equal(stand.swappedFrom, original.name);
  assert.deepEqual(d.exercises.slice(0, 2).map((x: any) => x.name), [original.name, standIn], 'template card first, stand-in after it');

  // Drag the stand-in above the original card.
  const order = [standIn, original.name, ...d.exercises.filter((x: any) => x !== stand && x.name !== original.name).map((x: any) => x.name)];
  gym.reorderOnPhone(d, order);
  outbox.send('POST', `/api/workouts/sessions/${w.id}/reorder-exercises`, { order });
  assert.deepEqual(d.exercises.slice(0, 2).map((x: any) => x.name), [standIn, original.name]);
  assert.deepEqual(d.exercises.map((x: any) => x.sortOrder), d.exercises.map((_: unknown, i: number) => i));
  assert.deepEqual(d.session.exerciseOrder, order, 'the phone keeps the custom order it sent');

  // Swap the stand-in again: nothing was done under it, so the third exercise takes its (reordered) place, not the slot's end.
  const moved = swap(stand, third);
  assert.equal(moved.name, third);
  assert.deepEqual(d.exercises.slice(0, 2).map((x: any) => x.name), [third, original.name], 'the new card stays above the original card');

  // Nothing leaves the phone while there is no signal.
  assert.equal(await outbox.settled(300), false);
  assert.equal(outbox.pending(), 5);

  // Signal back: the server ends up with the same cards in the same order.
  signal = 'ok';
  assert.equal(await outbox.settled(3000), true);
  assert.equal(outbox.pending(), 0);
  const id = outbox.realId(w.id);
  const server = (await call('GET', `/api/workouts/sessions/${id}`)).data;
  assert.deepEqual(d.exercises.map((e: any) => e.name), server.exercises.map((e: any) => e.name), 'phone and server card order match');
  assert.deepEqual(d.session.exerciseOrder, server.session.exerciseOrder, 'and the stored exerciseOrder too');
  assert.deepEqual(server.exercises.slice(0, 2).map((e: any) => e.name), [third, original.name]);
  assert.equal(server.exercises.find((e: any) => e.name === original.name).sets.filter((s: any) => s.completed).length, 1, 'the done set stayed with the original exercise');
  await call('DELETE', `/api/workouts/sessions/${id}`);
  gym.finishOnPhone(null);
});

test('gym: the phone and the server suggest the same next weight', async () => {
  const { progression } = await import('../src/analytics.ts');
  for (let i = 0; i < 400; i++) {
    const n = (k: number) => Math.floor(((Math.sin(i * 12.9898 + k * 78.233) * 43758.5453) % 1 + 1) % 1 * 100);
    const target = { name: 'Row', targetSets: 1 + (n(1) % 4), repMin: 6, repMax: 8 + (n(2) % 5), incrementKg: [1, 2.5, 5][n(3) % 3] };
    const sets = Array.from({ length: n(4) % 5 }, (_, k) => ({ weightKg: n(5 + k) % 6 ? 40 + (n(6 + k) % 3) * 1.25 : null, reps: n(7 + k) % 9 ? 7 + (n(8 + k) % 7) : null, isWarmup: n(9 + k) % 7 === 0, completed: n(10 + k) % 8 !== 0 }));
    assert.deepEqual(gym.progressionOf(target, target.incrementKg, { sets }), progression(target, sets));
  }
});
