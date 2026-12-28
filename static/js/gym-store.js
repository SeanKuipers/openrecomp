/**
 * What the Gym screens keep on the phone, per account: the workout in progress (as last seen or changed) and the last
 * Gym page, so both open without signal. Only the workout data of these two screens, nothing else; the sign-in page
 * removes it (static/login.js).
 */
import { addDays, badSignal, get, unreachable } from './api.js';
import { pending, realId, send, settled, stuck, tempId, waiting } from './outbox.js';

let account = null;
export function startGymStore(accountId) {
  account = accountId;
}
const key = (what) => `recomp.gym.${account}.${what}`;

function read(what) {
  if (account == null) return null;
  try {
    return JSON.parse(localStorage.getItem(key(what)) ?? 'null');
  } catch {
    return null;
  }
}
function write(what, value) {
  if (account == null) return;
  try {
    if (value == null) localStorage.removeItem(key(what));
    else localStorage.setItem(key(what), JSON.stringify(value));
  } catch {
    /* no room: the outbox still has the changes themselves */
  }
}

export const keepWorkout = (d) => write('workout', d);
export const dropWorkout = () => write('workout', null);
export const keptWorkout = (id) => {
  const d = read('workout');
  return d?.session && realId(d.session.id) === realId(id) ? d : null;
};

/**
 * Get `path`, or the copy on the phone when the server can't be reached (or takes too long), or while
 * changes on the phone haven't been sent yet: then the copy is newer than what the server knows.
 */
async function getOrKept(path, kept, quick = badSignal()) {
  const sent = await settled(quick ? 800 : 2500);
  if (!sent && kept) return { data: kept, fromPhone: true };
  try {
    return { data: await get(path(), kept ? { timeout: quick ? 1500 : 3500 } : undefined), fromPhone: false };
  } catch (err) {
    if (kept && unreachable(err)) return { data: kept, fromPhone: true };
    throw err;
  }
}

export async function loadWorkout(id) {
  const mine = realId(id) < 0 && keptWorkout(id);
  if (mine) return mine; // started here and not sent yet: the server can't know more
  const { data, fromPhone } = await getOrKept(() => `/api/workouts/sessions/${realId(id)}`, keptWorkout(id));
  if (!fromPhone && !data.session.completedAt) keepWorkout(data);
  if (!fromPhone) refreshKnown().catch(() => {});
  return data;
}

/** The kept count of this week's workouts; nothing done yet when it is from an earlier week. */
function weekOf(week, date) {
  let from = week.weekStart;
  while (addDays(from, 7) <= date) from = addDays(from, 7);
  return from === week.weekStart ? week : { ...week, weekStart: from, done: 0 };
}

/** Today's workout card as this phone knows it while a workout started or finished here isn't sent yet. */
export function workoutCard(w, date) {
  const page = waiting('/api/workouts/sessions') && read('page');
  if (!page || date < page.week.weekStart) return w;
  const s = read('workout')?.session;
  return { ...w, activeSessionId: s && !s.completedAt ? s.id : null, next: page.next, week: weekOf(page.week, date) };
}

/* ---------------- other exercises: to swap to, or to add ---------------- */

let knownAt = -Infinity;
let catalogAt = -Infinity;
/** What this phone knows of every exercise done before or in a template: its last sets, records and settings. */
export const knownExercises = () => read('exercises') ?? [];
/** Built-in exercise library cached on this phone for mid-workout "machine busy" swaps (with demo videos & cues). */
export const catalogExercises = () => read('catalog') ?? [];
/** Ask the server for them again (now and then); true when there is something new. */
export async function refreshKnown() {
  if (performance.now() - knownAt < 10 * 60_000 || pending()) return false;
  const { exercises, steps } = await get('/api/workouts/exercises/known', { timeout: 8000 });
  knownAt = performance.now();
  write('exercises', exercises);
  write('steps', steps);
  return true;
}
/** Cache the 52-exercise library on the phone (video links, cues, equipment) for offline mid-workout swaps. */
export async function refreshCatalog() {
  if (performance.now() - catalogAt < 30 * 60_000 && catalogExercises().length) return false;
  const { exercises } = await get('/api/workouts/catalog', { timeout: 8000 });
  catalogAt = performance.now();
  write('catalog', exercises ?? []);
  return true;
}
/** How much weight to add at a time to an exercise never done: as defaultIncrement() in src/analytics.ts. */
const LOWER = /\b(leg press|squat|deadlift|hack|hip thrust|lunge|romanian|rdl|calf)\b/i;
const stepFor = (name) => (LOWER.test(name) ? (read('steps')?.lowerKg ?? 5) : (read('steps')?.upperKg ?? 2.5));
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** What to aim for after the last time: the same as progression() in src/analytics.ts. */
export function progressionOf({ targetSets, repMin, repMax }, stepKg, previous) {
  const working = (previous?.sets ?? []).filter((s) => s.completed && !s.isWarmup && s.reps != null);
  if (!working.length) return { readyToProgress: false, incrementKg: stepKg, topWeightKg: null, suggestedWeightKg: null, workingSets: 0, hint: `First time: pick a weight you can do for ${repMin}–${repMax} reps.` };
  const weights = working.map((s) => s.weightKg).filter((kg) => kg != null);
  const top = weights.length ? Math.max(...weights) : null;
  const ready = working.length >= targetSets && working.every((s) => s.reps >= repMax);
  const at = top != null ? `${top} kg` : 'bodyweight';
  const next = top == null ? null : ready ? Math.round((top + stepKg) * 100) / 100 : top;
  const hint = ready
    ? `Hit ${working.length} × ${repMax}+ at ${at} last time → try ${next != null ? `${next} kg (+${stepKg})` : 'adding load'}`
    : `Last time: ${at} × ${working.map((s) => s.reps).join(', ')}. Stay at ${at} and aim for ${repMax} reps on every set.`;
  return { readyToProgress: ready, incrementKg: stepKg, topWeightKg: top, suggestedWeightKg: next, workingSets: working.length, hint };
}

/** An exercise of a workout made on the phone, as sessionDetail() in src/workouts.ts gives it (without its sets). */
function exerciseFor(name, target) {
  const k = knownExercises().find((x) => same(x.name, name));
  const c = k ? null : catalogExercises().find((x) => same(x.name, name));
  const previous = k?.previous ?? null;
  const progression = progressionOf(target, k?.stepKg ?? c?.incrementKg ?? stepFor(name), previous);
  const howTo = k?.howTo || (Array.isArray(c?.howTo) ? c.howTo.join('\n') : (c?.howTo ?? ''));
  return {
    ...target,
    name,
    notes: k?.notes || c?.notes || '',
    videoUrl: k?.videoUrl || c?.videoUrl || '',
    videoEmbedUrl: k?.videoEmbedUrl || c?.videoEmbedUrl || '',
    howTo,
    incrementKg: k?.incrementKg ?? c?.incrementKg ?? null,
    previous,
    progression,
    readyToProgress: progression.readyToProgress,
    pr: k?.pr ?? { bestWeightKg: null, bestE1rmKg: null },
    sets: [],
  };
}

/** An exercise that is not in the workout's template. */
export function extraExercise(name) {
  const c = catalogExercises().find((x) => same(x.name, name));
  const range = { targetSets: 1, repMin: c?.repMin ?? 1, repMax: c?.repMax ?? 1000 };
  const ex = exerciseFor(c?.name ?? name, range);
  return { ...ex, id: 0, templateExerciseId: 0, swappedFrom: null, repMin: c?.repMin ?? 0, repMax: c?.repMax ?? 0, restSeconds: c?.restSeconds ?? 90, readyToProgress: false };
}

/**
 * "Machine busy": do `to` instead of `ex` in this workout, on the phone (swapExercise in src/workouts.ts does the same
 * on the server). The unfinished sets of `ex` (there must be one) move to `to`, with its own last weight and reps; done
 * ones stay. Returns the name it got and the planned sets, for the server.
 */
export function swapOnPhone(d, ex, to) {
  const slotId = ex.templateExerciseId || 0;
  const slotName = slotId ? (ex.swappedFrom ?? ex.name) : null;
  const fromIdx = d.exercises.indexOf(ex);
  const fromName = ex.name;
  const known = knownExercises().find((x) => same(x.name, to));
  const cat = known ? null : catalogExercises().find((x) => same(x.name, to));
  const name = slotName && same(slotName, to) ? slotName : (known?.name ?? cat?.name ?? to);
  let into = d.exercises.find((x) => same(x.name, name) && (slotId ? x.templateExerciseId === slotId : !x.swappedFrom));
  const stays = ex.sets.some((s) => s.completed);
  const reordered = Array.isArray(d.session?.exerciseOrder) && d.session.exerciseOrder.length > 0;
  if (!into) {
    // The range of the slot counts for an exercise that has none of its own.
    const slot = ex.swappedFrom ? knownExercises().find((x) => same(x.name, slotName))?.settings : ex.repMax ? ex : null;
    const catSettings = cat ? { repMin: cat.repMin, repMax: cat.repMax, restSeconds: cat.restSeconds } : null;
    const { repMin, repMax, restSeconds } = known?.settings ?? slot ?? catSettings ?? { repMin: 8, repMax: 12, restSeconds: 90 };
    into = slotId
      ? { ...exerciseFor(name, { targetSets: ex.targetSets, repMin, repMax, restSeconds }), id: slotId, templateId: ex.templateId, sortOrder: ex.sortOrder, templateExerciseId: slotId, swappedFrom: same(name, slotName) ? null : slotName }
      : extraExercise(name);
    const there = (x) => (slotId ? x.templateExerciseId === slotId : x === ex);
    if (!reordered) {
      // No custom order yet (template order): the exercise of the template comes first in its place, the ones done instead after it.
      const at = slotId && !into.swappedFrom ? d.exercises.findIndex(there) : d.exercises.findLastIndex(there) + 1;
      d.exercises.splice(at, 0, into);
    } else if (stays) {
      // Reordered, and ex keeps its done sets: the new card goes right after it (as insertAfterInOrder on the server).
      d.exercises.splice(Math.max(0, fromIdx + 1), 0, into);
    } else if (fromIdx >= 0) {
      // Reordered, and nothing stays under ex: the new card takes its place (as renameInOrder on the server).
      d.exercises.splice(fromIdx, 1, into);
    } else {
      d.exercises.push(into);
    }
  }
  const moved = ex.sets.filter((s) => !s.completed);
  const p = slotId ? into.progression : progressionOf({ targetSets: moved.length, repMin: 8, repMax: 12, ...known?.settings }, known?.stepKg ?? stepFor(name), into.previous);
  const prev = into.previous?.sets.filter((s) => !s.isWarmup) ?? [];
  const base = Math.max(0, ...into.sets.map((s) => s.setNumber ?? 0));
  moved.forEach((s, i) => {
    Object.assign(s, { exerciseName: name, setNumber: base + i + 1, weightKg: p.suggestedWeightKg, reps: p.readyToProgress ? (known?.settings ?? into).repMin || 8 : (prev[i]?.reps ?? prev.at(-1)?.reps ?? null), isWarmup: false });
  });
  into.sets.push(...moved);
  ex.sets = ex.sets.filter((s) => s.completed);
  const kept = ex.sets.length > 0;
  if (!kept) {
    const at = d.exercises.indexOf(ex);
    if (at >= 0) d.exercises.splice(at, 1);
  }
  // A custom order of this workout follows the swap exactly as swapExercise does on the server.
  if (reordered) {
    const order = d.session.exerciseOrder;
    const next = kept ? insertAfterName(order, fromName, name) : replaceNameInOrder(order, fromName, name);
    d.session.exerciseOrder = next;
    if (next.length) {
      d.exercises = orderedExercises(d.exercises, next);
      d.exercises.forEach((x, i) => {
        if (x) x.sortOrder = i;
      });
    }
  }
  return { name, sets: moved.map(({ weightKg, reps }) => ({ weightKg, reps })) };
}

/** `order` without blanks, each name trimmed; repeated names stay (an order can name two cards that share a name). */
function cleanOrder(order) {
  return order.map((n) => String(n ?? '').trim()).filter(Boolean);
}

/**
 * The exercises in `order`: each listed name takes the first card of that name not taken before (so two cards with the
 * same name are matched one after the other, as applyExerciseOrder on the server does), the rest follow in their old
 * relative order. Always a new array, and every card lands in it once.
 */
function orderedExercises(exercises, order) {
  const used = new Array(exercises.length).fill(false);
  const out = [];
  for (const name of order) {
    const key = String(name ?? '').trim().toLowerCase();
    if (!key) continue;
    const i = exercises.findIndex((ex, j) => !used[j] && String(ex?.name ?? '').trim().toLowerCase() === key);
    if (i < 0) continue;
    used[i] = true;
    out.push(exercises[i]);
  }
  exercises.forEach((ex, i) => {
    if (!used[i]) out.push(ex);
  });
  return out;
}

/** The server's renameInOrder: `from` gives way to `to`, keeping one entry per name (case-insensitive, first place). */
function replaceNameInOrder(order, from, to) {
  const fromKey = from.trim().toLowerCase();
  const out = [];
  const seen = new Set();
  for (const raw of order) {
    const name = String(raw ?? '').trim();
    const next = name.toLowerCase() === fromKey ? to : name;
    const key = next.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(next);
  }
  return out;
}

/** The server's insertAfterInOrder: `name` right after `after`, unless `name` is already listed. */
function insertAfterName(order, after, name) {
  const key = (x) => String(x ?? '').trim().toLowerCase();
  if (order.some((x) => key(x) === key(name))) return order;
  const at = order.findIndex((x) => key(x) === key(after));
  if (at < 0) return order;
  return [...order.slice(0, at + 1), name, ...order.slice(at + 1)];
}

/**
 * Reorder the exercises of a workout on the phone, as reorderSessionExercises / applyExerciseOrder in src/workouts.ts
 * do on the server: `order` is the list of exercise names as the new order. Names match without case or surrounding
 * spaces and are taken in turn (a name listed twice takes two cards of that name), and an exercise `order` doesn't
 * mention (added by hand on another screen, say) keeps its relative place after the listed ones rather than vanishing.
 * Updates sortOrder, session.exerciseOrder and the kept copy, and returns d.
 */
export function reorderOnPhone(d, order) {
  if (!d || !Array.isArray(d.exercises) || !Array.isArray(order)) return d;
  const clean = cleanOrder(order);
  if (!clean.length) return d;
  d.exercises = orderedExercises(d.exercises, clean);
  d.exercises.forEach((ex, i) => {
    if (ex) ex.sortOrder = i;
  });
  if (d.session) d.session.exerciseOrder = clean;
  keepWorkout(d);
  return d;
}

/** When the server last answered with the Gym page: starting a workout right after that doesn't ask again. */
let askedAt = -Infinity;
const FRESH_MS = 3 * 60_000;

/** The kept Gym page with what happened on this phone since: the workout in progress, and the week it is now. */
function asOfNow(page, date) {
  const workout = read('workout');
  if (workout && !workout.session.completedAt) page.activeSession = workout;
  page.week = weekOf(page.week, date);
  return page;
}

/** A changed note at an exercise, also in the kept Gym page: the next workout started without signal has it too. */
export function keepNote(exerciseId, notes) {
  const page = read('page');
  const ex = page?.templates.flatMap((t) => t.exercises).find((x) => x.id === exerciseId);
  if (!ex) return;
  ex.notes = notes;
  write('page', page);
  // And where a swap looks: swapping away and back shows the new note.
  write('exercises', knownExercises().map((x) => (same(x.name, ex.name) ? { ...x, notes } : x)));
}

/** The Gym page; `fromPhone` when it is the kept copy (with the workout in progress as it is on this phone). */
export async function loadGym(date, quick) {
  const kept = read('page');
  const { data, fromPhone } = await getOrKept(() => `/api/workouts?date=${date}`, kept, quick);
  if (!fromPhone) {
    write('page', data);
    askedAt = performance.now();
    if (!data.activeSession && !pending()) dropWorkout(); // finished or discarded on another device
    refreshKnown().catch(() => {});
  } else asOfNow(data, date);
  return { ...data, fromPhone };
}

/**
 * Start a workout on the phone (`templateId`, or none for an empty one) and go on without waiting for the server: the
 * sets are planned here from the kept Gym page, the way startSession in src/workouts.ts does it. Resolves to the id for
 * /workout/:id, a temporary one while there is no signal, and whether it was already in progress. `on`: the day it counts
 * for, when it is filled in afterwards.
 */
export async function startWorkout(date, templateId = null, on = date) {
  const fresh = performance.now() - askedAt < FRESH_MS && read('page');
  const page = fresh ? asOfNow(fresh, date) : await loadGym(date, true);
  if (page.activeSession) return { id: page.activeSession.session.id, name: page.activeSession.session.templateName, resumed: true };
  const t = page.templates.find((x) => x.id === templateId);
  if (templateId != null && !t) throw new Error('This workout is gone. Open the Gym page to see the ones you have.');
  const id = tempId();
  const exercises = (t?.exercises ?? []).map((ex) => {
    const last = ex.previous?.sets.filter((s) => !s.isWarmup) ?? [];
    const sets = Array.from({ length: ex.targetSets }, (_, i) => ({
      id: tempId(),
      sessionId: id,
      templateExerciseId: ex.id,
      exerciseName: ex.name,
      setNumber: i + 1,
      weightKg: ex.progression.suggestedWeightKg,
      reps: ex.readyToProgress ? ex.repMin : (last[i]?.reps ?? null),
      isWarmup: false,
      completed: false,
    }));
    return { ...ex, pr: ex.pr ?? null, templateExerciseId: ex.id, swappedFrom: null, sets };
  });
  const session = { id, templateId, templateCode: t?.code ?? '', templateName: t?.name ?? 'Free workout', sessionDate: on, startedAt: new Date().toISOString(), completedAt: null, notes: '', exerciseOrder: [] };
  const d = { session, exercises, cardio: [], summary: { workingSets: 0, volumeKg: 0, cardioMin: 0 } };
  keepWorkout(d);
  const sets = exercises.flatMap((e) => e.sets);
  const { templateCode, templateName, startedAt } = session;
  send(
    'POST',
    '/api/workouts/sessions',
    { date: on, templateId, templateCode, templateName, startedAt, sets: sets.map(({ templateExerciseId, exerciseName, setNumber, weightKg, reps }) => ({ templateExerciseId, exerciseName, setNumber, weightKg, reps })) },
    { temp: id, setTemps: sets.map((s) => s.id) },
  );
  if (!stuck()) await settled(badSignal() ? 300 : 1200);
  return { id: realId(id), name: session.templateName, resumed: false };
}

/** Totals of the done working sets, as the server counts them (src/workouts.ts sessionDetail). */
export function totals(d) {
  const done = d.exercises.flatMap((e) => e.sets).filter((s) => s.completed && !s.isWarmup);
  return {
    workingSets: done.length,
    volumeKg: Math.round(done.reduce((n, s) => n + (s.weightKg ?? 0) * (s.reps ?? 0), 0)),
    cardioMin: d.cardio.reduce((n, c) => n + (c.durationMin ?? 0), 0),
  };
}

/** A workout finished (or, with d = null, discarded) on the phone: the kept Gym page shows it before the server knows. */
export function finishOnPhone(d) {
  const page = read('page');
  if (d) keepWorkout(d);
  else dropWorkout();
  askedAt = knownAt = -Infinity;
  if (!page) return;
  page.activeSession = null;
  if (d) {
    page.history = [{ ...d.session, ...totals(d) }, ...page.history.filter((s) => s.id !== d.session.id)].sort((a, b) => b.sessionDate.localeCompare(a.sessionDate));
    if (d.session.sessionDate >= page.week.weekStart) page.week = { ...page.week, done: page.week.done + 1 };
    const active = page.templates.filter((t) => t.active);
    const i = active.findIndex((t) => t.id === d.session.templateId);
    const next = active[(i + 1) % active.length];
    if (next && page.history[0].id === d.session.id) page.next = { templateId: next.id, code: next.code, name: next.name, exerciseCount: next.exercises.length };
  }
  write('page', page);
}
