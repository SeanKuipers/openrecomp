/** Workout templates (A/B…), sessions, sets, cardio, and progressive overload against the previous session. */
import { bests, defaultIncrement, e1rm, isWorkingSet, liftTrends, nextTemplate, progression, sessionMetrics, type Bests, type ExerciseTarget, type Progression, type SetLite } from './analytics.ts';
import { all, get, run, toApi, tx, type Param } from './db.ts';
import { EXERCISE_CATEGORIES, EXERCISE_EQUIPMENT, EXERCISE_LIBRARY, resolveScheduleDay, SCHEDULE_BY_ID, WORKOUT_SCHEDULES } from './exercise-catalog.ts';
import { badRequest, bool, day, has, HttpError, int, notFound, numOrNull, intOrNull, oneOf, str } from './http.ts';
import { getSettings, updateSettings } from './settings.ts';
import { addDays, daysBetween, localDay, nowIso, weekStart } from './time.ts';

export type Template = { id: number; code: string; name: string; sortOrder: number; active: boolean };
export type TemplateExercise = {
  id: number;
  templateId: number;
  name: string;
  targetSets: number;
  repMin: number;
  repMax: number;
  restSeconds: number;
  notes: string;
  videoUrl: string;
  /** Player URL for showing the video inside the app (YouTube, privacy-enhanced mode), or '' when it can't be embedded. */
  videoEmbedUrl: string;
  howTo: string;
  incrementKg: number | null;
  sortOrder: number;
};
export type Session = {
  id: number;
  templateId: number | null;
  templateCode: string;
  templateName: string;
  sessionDate: string;
  startedAt: string;
  completedAt: string | null;
  notes: string;
  /** Custom order of exercise names for this workout (empty: template order, then extras). */
  exerciseOrder: string[];
};
export type WorkoutSet = {
  id: number;
  sessionId: number;
  templateExerciseId: number | null;
  exerciseName: string;
  setNumber: number;
  weightKg: number | null;
  reps: number | null;
  isWarmup: boolean;
  completed: boolean;
  createdAt: string;
};
export type Cardio = {
  id: number;
  sessionId: number;
  phase: 'warmup' | 'post';
  modality: 'incline_treadmill' | 'stationary_bike' | 'other';
  durationMin: number;
  speedKmh: number | null;
  inclinePct: number | null;
  resistance: number | null;
  notes: string;
};
export type PreviousPerformance = { sessionId: number; date: string; sets: WorkoutSet[] } | null;
/** One completed session of one exercise, for its strength trend. */
export type ExercisePoint = { date: string; sessionId: number; topWeightKg: number | null; bestE1rmKg: number | null; volumeKg: number; sets: { weightKg: number | null; reps: number | null }[] };

export const CARDIO_PHASES = ['warmup', 'post'] as const;
export const CARDIO_MODALITIES = ['incline_treadmill', 'stationary_bike', 'other'] as const;

function increments() {
  const s = getSettings();
  return { upperKg: s.progressionUpperKg, lowerKg: s.progressionLowerKg };
}

/* ---------------- templates ---------------- */

const YT_ID = /^[A-Za-z0-9_-]{11}$/;

/** Seconds from a YouTube `t`/`start` value: "90", "90s", "1m30s", "1h2m3s". */
function ytSeconds(v: string | null): number {
  if (!v) return 0;
  if (/^\d+$/.test(v)) return Number(v);
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(v);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
}

/**
 * The in-app player for a demo video link: YouTube watch, youtu.be, Shorts, live and embed links become a
 * youtube-nocookie.com embed URL (start time kept) for the app's own player. Anything else gives '' and stays a plain link.
 */
export function videoEmbedUrl(link: string): string {
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    return '';
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  const parts = u.pathname.split('/').filter(Boolean);
  let id = '';
  if (host === 'youtu.be') id = parts[0] ?? '';
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (parts[0] === 'watch') id = u.searchParams.get('v') ?? '';
    else if (['shorts', 'embed', 'live', 'v'].includes(parts[0] ?? '')) id = parts[1] ?? '';
  }
  if (!YT_ID.test(id)) return '';
  // The app's player adds its own parameters (no YouTube controls, JS API, autoplay…).
  const start = ytSeconds(u.searchParams.get('t') ?? u.searchParams.get('start'));
  return `https://www.youtube-nocookie.com/embed/${id}${start > 0 ? `?start=${start}` : ''}`;
}

/** A template_exercises row as the API shows it. */
function exerciseRow(r: Record<string, unknown>): TemplateExercise {
  const e = toApi<Omit<TemplateExercise, 'videoEmbedUrl'>>(r);
  return { ...e, videoEmbedUrl: videoEmbedUrl(e.videoUrl) };
}

export function listTemplates(): (Template & { exercises: TemplateExercise[] })[] {
  const templates = all('SELECT * FROM workout_templates ORDER BY sort_order, id').map((r) => toApi<Template>(r));
  const exercises = all('SELECT * FROM template_exercises ORDER BY sort_order, id').map(exerciseRow);
  return templates.map((t) => ({ ...t, exercises: exercises.filter((e) => e.templateId === t.id) }));
}

export function getTemplate(id: number) {
  const t = listTemplates().find((x) => x.id === id);
  if (!t) throw notFound('no such template');
  return t;
}

export function getExercise(id: number): TemplateExercise {
  const r = get('SELECT * FROM template_exercises WHERE id = ?', id);
  if (!r) throw notFound('no such exercise');
  return exerciseRow(r);
}

export function createTemplate(body: Record<string, unknown>) {
  const code = str(body.code, 'code', 12, true);
  const name = str(body.name, 'name', 80) || `Workout ${code}`;
  if (get('SELECT id FROM workout_templates WHERE code = ? COLLATE NOCASE', code)) throw badRequest(`template code "${code}" is already used`);
  const order = Number(get<{ n: number | null }>('SELECT MAX(sort_order) AS n FROM workout_templates')?.n ?? -1) + 1;
  const { lastInsertRowid } = run('INSERT INTO workout_templates (code, name, sort_order, active) VALUES (?, ?, ?, 1)', code, name, order);
  if (Array.isArray(body.exercises)) for (const e of body.exercises) addExercise(lastInsertRowid, (e ?? {}) as Record<string, unknown>);
  return getTemplate(lastInsertRowid);
}

/** Rename, (de)activate, reorder, or reorder its exercises (`exerciseOrder`: exercise ids in the new order). */
export function updateTemplate(id: number, body: Record<string, unknown>) {
  const t = getTemplate(id);
  tx(() => {
    if (has(body, 'name')) run('UPDATE workout_templates SET name = ? WHERE id = ?', str(body.name, 'name', 80, true), id);
    if (has(body, 'code')) {
      const code = str(body.code, 'code', 12, true);
      if (get('SELECT id FROM workout_templates WHERE code = ? COLLATE NOCASE AND id != ?', code, id)) throw badRequest(`template code "${code}" is already used`);
      run('UPDATE workout_templates SET code = ? WHERE id = ?', code, id);
    }
    if (has(body, 'active')) run('UPDATE workout_templates SET active = ? WHERE id = ?', bool(body.active, 'active') ? 1 : 0, id);
    if (has(body, 'sortOrder')) run('UPDATE workout_templates SET sort_order = ? WHERE id = ?', int(body.sortOrder, 'sortOrder', { min: 0, max: 1000 }), id);
    if (has(body, 'exerciseOrder')) {
      const order = body.exerciseOrder;
      const ids = new Set(t.exercises.map((e) => e.id));
      if (!Array.isArray(order) || order.length !== ids.size || !order.every((x) => ids.has(Number(x)))) {
        throw badRequest('exerciseOrder must list every exercise id of this template exactly once');
      }
      order.forEach((x, i) => run('UPDATE template_exercises SET sort_order = ? WHERE id = ?', i, Number(x)));
    }
  });
  return getTemplate(id);
}

export function deleteTemplate(id: number): void {
  if (!run('DELETE FROM workout_templates WHERE id = ?', id).changes) throw notFound('no such template');
}

/* ---------------- exercise library & curated schedules ---------------- */

/** The built-in exercise library and curated workout schedules, with in-app embed URLs ready. */
export function workoutCatalog() {
  return {
    categories: EXERCISE_CATEGORIES,
    equipment: EXERCISE_EQUIPMENT,
    exercises: EXERCISE_LIBRARY.map((e) => ({ ...e, videoEmbedUrl: videoEmbedUrl(e.videoUrl ?? '') })),
    schedules: WORKOUT_SCHEDULES.map((s) => ({
      ...s,
      days: s.days.map((d) => {
        const resolved = resolveScheduleDay(d);
        return {
          ...resolved,
          exercises: resolved.exercises.map((ex) => ({ ...ex, videoEmbedUrl: videoEmbedUrl(ex.videoUrl ?? '') })),
        };
      }),
    })),
  };
}

/**
 * Applies a curated schedule to the current account's workout templates. Past sessions and exercise history are
 * untouched (`workout_sessions.template_id` is ON DELETE SET NULL and history matches by exercise name).
 */
export function applySchedule(scheduleId: string, body: Record<string, unknown> = {}) {
  const schedule = SCHEDULE_BY_ID.get(scheduleId);
  if (!schedule) throw notFound('no such schedule');
  const mode = oneOf(body.mode ?? 'replace', 'mode', ['replace', 'add'] as const);
  const updateWeeklyGoal = body.updateWeeklyGoal === undefined ? false : bool(body.updateWeeklyGoal, 'updateWeeklyGoal');
  const resolvedDays = schedule.days.map(resolveScheduleDay);
  tx(() => {
    if (mode === 'replace') run('DELETE FROM workout_templates');
    let nextOrder = Number(get<{ n: number | null }>('SELECT MAX(sort_order) AS n FROM workout_templates')?.n ?? -1) + 1;
    const usedCodes = new Set(all<{ code: string }>('SELECT code FROM workout_templates').map((r) => r.code.toUpperCase()));
    const pickCode = (base: string) => {
      if (!usedCodes.has(base.toUpperCase())) return base;
      for (let n = 2; n < 99; n++) {
        const candidate = `${base.slice(0, 10)}${n}`;
        if (!usedCodes.has(candidate.toUpperCase())) return candidate;
      }
      return `${base.slice(0, 8)}${Date.now() % 1000}`;
    };
    for (const dayPlan of resolvedDays) {
      const code = pickCode(dayPlan.code);
      usedCodes.add(code.toUpperCase());
      const { lastInsertRowid: templateId } = run('INSERT INTO workout_templates (code, name, sort_order, active) VALUES (?, ?, ?, 1)', code, dayPlan.name, nextOrder++);
      dayPlan.exercises.forEach((e, ei) => {
        run(
          'INSERT INTO template_exercises (template_id, name, target_sets, rep_min, rep_max, rest_seconds, notes, video_url, how_to, increment_kg, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          templateId,
          e.name,
          e.targetSets,
          e.repMin,
          e.repMax,
          e.restSeconds,
          e.notes ?? '',
          e.videoUrl ?? '',
          e.howTo ?? '',
          e.incrementKg ?? null,
          ei,
        );
      });
    }
  });
  if (updateWeeklyGoal) updateSettings({ workoutsPerWeek: schedule.daysPerWeek });
  return {
    schedule: { id: schedule.id, name: schedule.name, daysPerWeek: schedule.daysPerWeek },
    mode,
    templates: listTemplates(),
  };
}

/** An http(s) link to a demo video, or '' to clear it. */
function videoUrl(v: unknown): string {
  const s = str(v, 'videoUrl', 500);
  if (!s) return '';
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw badRequest('videoUrl must be a link (https://…)');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw badRequest('videoUrl must be an http(s) link');
  return u.href;
}

function exerciseFields(body: Record<string, unknown>, partial: boolean) {
  const f: Record<string, Param> = {};
  if (!partial || has(body, 'name')) f.name = str(body.name, 'name', 80, true);
  const ints: [string, string, number, number, number][] = [
    ['targetSets', 'target_sets', 1, 10, 3],
    ['repMin', 'rep_min', 1, 100, 8],
    ['repMax', 'rep_max', 1, 100, 12],
    ['restSeconds', 'rest_seconds', 0, 900, 90],
  ];
  for (const [k, col, min, max, dflt] of ints) {
    if (has(body, k)) f[col] = int(body[k], k, { min, max });
    else if (!partial) f[col] = dflt;
  }
  if (has(body, 'notes')) f.notes = str(body.notes, 'notes', 300);
  else if (!partial) f.notes = '';
  if (has(body, 'videoUrl')) f.video_url = videoUrl(body.videoUrl);
  else if (!partial) f.video_url = '';
  if (has(body, 'howTo')) f.how_to = str(body.howTo, 'howTo', 2000);
  else if (!partial) f.how_to = '';
  if (has(body, 'incrementKg')) f.increment_kg = numOrNull(body.incrementKg, 'incrementKg', { min: 0.25, max: 40 });
  if (has(body, 'sortOrder')) f.sort_order = int(body.sortOrder, 'sortOrder', { min: 0, max: 1000 });
  return f;
}

export function addExercise(templateId: number, body: Record<string, unknown>): TemplateExercise {
  if (!get('SELECT id FROM workout_templates WHERE id = ?', templateId)) throw notFound('no such template');
  const f = exerciseFields(body, false);
  if (Number(f.rep_min) > Number(f.rep_max)) throw badRequest('repMin must not be above repMax');
  if (f.sort_order == null) f.sort_order = Number(get<{ n: number | null }>('SELECT MAX(sort_order) AS n FROM template_exercises WHERE template_id = ?', templateId)?.n ?? -1) + 1;
  const cols = Object.keys(f);
  const { lastInsertRowid } = run(`INSERT INTO template_exercises (template_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`, templateId, ...Object.values(f));
  return getExercise(lastInsertRowid);
}

/** Edit or swap an exercise (a new name keeps its place); `templateId` moves it to another template. */
export function updateExercise(id: number, body: Record<string, unknown>): TemplateExercise {
  const cur = getExercise(id);
  const f = exerciseFields(body, true);
  if (has(body, 'templateId')) {
    const tid = int(body.templateId, 'templateId', { min: 1 });
    if (!get('SELECT id FROM workout_templates WHERE id = ?', tid)) throw notFound('no such template');
    f.template_id = tid;
  }
  const repMin = Number(f.rep_min ?? cur.repMin);
  const repMax = Number(f.rep_max ?? cur.repMax);
  if (repMin > repMax) throw badRequest('repMin must not be above repMax');
  const cols = Object.keys(f);
  const renamed = f.name != null && String(f.name).toLowerCase() !== cur.name.toLowerCase();
  const newName = String(f.name ?? '');
  tx(() => {
    // A rename swaps the exercise: the planned (not yet done) sets of a workout in progress follow it, so what is
    // logged there counts for the new exercise's history (history is by name), not the old one's. Sets already
    // swapped to another exercise for that session only ("machine busy") keep their exercise.
    //
    // A workout in progress with its own exercise order follows the rename too, but only when the workout belongs to
    // the exercise (it uses this exercise's template, or holds sets of it). A free workout with an exercise that
    // merely has the same name is never touched. The order entry of this exercise's own card gives way to the new
    // name in place when nothing was done under the old one; else the new name (planned sets) is put right before
    // it, and the card holding the sets already done keeps the old name.
    const orderUpdates: { sessionId: number; order: string[] }[] = [];
    if (renamed) {
      const oldKey = cur.name.toLowerCase();
      // Planned before anything changes: which entry of each workout's order shows this exercise's card.
      const rows = all<{ id: number }>(
        `SELECT id FROM workout_sessions
         WHERE completed_at IS NULL AND exercise_order != ''
           AND (template_id = ? OR EXISTS (SELECT 1 FROM workout_sets x WHERE x.session_id = workout_sessions.id AND x.template_exercise_id = ?))`,
        cur.templateId,
        id,
      );
      for (const row of rows) {
        const session = getSessionRow(row.id);
        const order = session.exerciseOrder;
        if (!order.some((n) => n.toLowerCase() === oldKey)) continue;
        // Positional matching (see applyExerciseOrder) tells which entry shows this exercise's own card.
        const at = orderIndexOf(
          sessionExercisesInTemplateOrder(session),
          order,
          (ex) => ex.swappedFrom === null && (ex.templateExerciseId === id || (ex.templateExerciseId === 0 && ex.sets.some((x) => x.templateExerciseId === id))),
        );
        if (at < 0) continue;
        // Done sets that stay under the old name: ones of this exercise, or free sets this exercise's card holds.
        const done = Number(
          get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM workout_sets
             WHERE session_id = ? AND completed = 1 AND exercise_name = ? COLLATE NOCASE AND (template_exercise_id = ? OR template_exercise_id IS NULL)`,
            row.id,
            cur.name,
            id,
          )?.n ?? 0,
        );
        const next = done > 0 ? insertBeforeInOrder(order, at, newName) : renameInOrder(order, at, newName);
        if (JSON.stringify(next) !== JSON.stringify(order)) orderUpdates.push({ sessionId: row.id, order: next });
      }
    }
    if (cols.length) run(`UPDATE template_exercises SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...Object.values(f), id);
    if (renamed) {
      run(
        'UPDATE workout_sets SET exercise_name = ? WHERE template_exercise_id = ? AND exercise_name = ? COLLATE NOCASE AND completed = 0 AND session_id IN (SELECT id FROM workout_sessions WHERE completed_at IS NULL)',
        newName,
        id,
        cur.name,
      );
      for (const u of orderUpdates) run('UPDATE workout_sessions SET exercise_order = ? WHERE id = ?', JSON.stringify(u.order), u.sessionId);
    }
  });
  return getExercise(id);
}

export function deleteExercise(id: number): void {
  if (!run('DELETE FROM template_exercises WHERE id = ?', id).changes) throw notFound('no such exercise');
}

/* ---------------- history lookups ---------------- */

/**
 * The latest completed session (other than `excludeSessionId`) with completed sets of this exercise. With `before`
 * (a finished workout), only sessions before that one: what "last time" was then.
 */
export function previousPerformance(exerciseName: string, excludeSessionId: number | null = null, before: Pick<Session, 'id' | 'sessionDate'> | null = null): PreviousPerformance {
  const s = get<{ id: number; session_date: string }>(
    `SELECT ws.id, ws.session_date FROM workout_sessions ws
     WHERE ws.completed_at IS NOT NULL AND ws.id != ?
       AND ws.id IN (SELECT x.session_id FROM workout_sets x WHERE x.exercise_name = ? COLLATE NOCASE AND x.completed = 1)
       ${before ? 'AND (ws.session_date < ? OR (ws.session_date = ? AND ws.id < ?))' : ''}
     ORDER BY ws.session_date DESC, ws.completed_at DESC, ws.id DESC LIMIT 1`,
    excludeSessionId ?? -1,
    exerciseName,
    ...(before ? [before.sessionDate, before.sessionDate, before.id] : []),
  );
  if (!s) return null;
  const sets = all('SELECT * FROM workout_sets WHERE session_id = ? AND exercise_name = ? COLLATE NOCASE AND completed = 1 ORDER BY set_number, id', s.id, exerciseName).map((r) =>
    toApi<WorkoutSet>(r),
  );
  return { sessionId: s.id, date: s.session_date, sets };
}

function withProgress(ex: TemplateExercise, excludeSessionId: number | null = null, before: Session | null = null) {
  const previous = previousPerformance(ex.name, excludeSessionId, before);
  const progress: Progression = progression(ex, previous ? previous.sets.map((s): SetLite => s) : null, increments());
  return { ...ex, previous, progression: progress, readyToProgress: progress.readyToProgress };
}

/* ---------------- strength trends and records ---------------- */

/**
 * Best weight and estimated 1RM of an exercise over completed sessions (done working sets). With `before`, only
 * sessions before that one count (an earlier date, or the same date and started first), never the session itself:
 * the baseline a set in that session has to beat to be a PR.
 */
export function exerciseBests(exerciseName: string, before: Pick<Session, 'id' | 'sessionDate'> | null = null): Bests {
  const rows = all(
    `SELECT DISTINCT x.weight_kg, x.reps, x.is_warmup, x.completed FROM workout_sets x JOIN workout_sessions ws ON ws.id = x.session_id
     WHERE ws.completed_at IS NOT NULL AND x.exercise_name = ? COLLATE NOCASE AND x.completed = 1 AND x.is_warmup = 0
       ${before ? 'AND ws.id != ? AND (ws.session_date < ? OR (ws.session_date = ? AND ws.id < ?))' : ''}`,
    exerciseName,
    ...(before ? [before.id, before.sessionDate, before.sessionDate, before.id] : []),
  ).map((r) => toApi<SetLite>(r));
  return bests(rows);
}

/** An exercise's completed sessions, oldest first (the latest `limit`), with top weight, best e1RM and volume. */
export function exerciseHistory(exerciseName: string, limit = 30) {
  const name = str(exerciseName, 'name', 80, true);
  const lim = Math.max(1, Math.min(200, Math.trunc(limit) || 30));
  const sessions = all<{ id: number; session_date: string }>(
    `SELECT ws.id, ws.session_date FROM workout_sessions ws
     WHERE ws.completed_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM workout_sets x WHERE x.session_id = ws.id AND x.exercise_name = ? COLLATE NOCASE AND x.completed = 1 AND x.is_warmup = 0)
     ORDER BY ws.session_date DESC, ws.completed_at DESC, ws.id DESC LIMIT ?`,
    name,
    lim,
  ).reverse();
  const ids = sessions.map((s) => s.id);
  const sets = ids.length
    ? all(`SELECT * FROM workout_sets WHERE session_id IN (${ids.map(() => '?').join(', ')}) AND exercise_name = ? COLLATE NOCASE AND completed = 1 AND is_warmup = 0 ORDER BY set_number, id`, ...ids, name).map((r) =>
        toApi<WorkoutSet>(r),
      )
    : [];
  const points: ExercisePoint[] = sessions.map((s) => {
    const own = sets.filter((x) => x.sessionId === s.id);
    const m = sessionMetrics(own);
    return { date: s.session_date, sessionId: s.id, topWeightKg: m.topWeightKg, bestE1rmKg: m.bestE1rmKg, volumeKg: m.volumeKg, sets: own.map((x) => ({ weightKg: x.weightKg, reps: x.reps })) };
  });
  return { name, points, ...exerciseBests(name) };
}

const STRENGTH_WEEKS = 12;
/**
 * How strong you are getting: every lift of the active templates (in their order), then others done often and
 * lately, with its trend over twelve weeks and the best set of the last time (`known`: already looked up).
 */
export function strengthOverview(date: string, known: { name: string; previous: PreviousPerformance }[] = []) {
  const from = addDays(date, -7 * STRENGTH_WEEKS + 1);
  // Per set the same estimate as e1rm() in analytics.ts.
  const rows = all<{ session_id: number; name: string; date: string; e1rm: number | null; reps: number }>(
    `SELECT ws.id AS session_id, x.exercise_name AS name, ws.session_date AS date, MAX(x.reps) AS reps,
       MAX(CASE WHEN x.weight_kg > 0 THEN CASE WHEN x.reps = 1 THEN x.weight_kg ELSE x.weight_kg * (1 + x.reps / 30.0) END END) AS e1rm
     FROM workout_sets x JOIN workout_sessions ws ON ws.id = x.session_id
     WHERE ws.completed_at IS NOT NULL AND ws.session_date <= ? AND x.completed = 1 AND x.is_warmup = 0 AND x.reps > 0
     GROUP BY ws.id, x.exercise_name COLLATE NOCASE ORDER BY ws.session_date, ws.completed_at, ws.id`,
    date,
  );
  const trends = liftTrends(rows.map((r) => ({ name: r.name, date: r.date, e1rmKg: r.e1rm == null ? null : Math.round(r.e1rm * 100) / 100, reps: Number(r.reps) })), from);
  const order = all<{ name: string }>('SELECT e.name FROM template_exercises e JOIN workout_templates t ON t.id = e.template_id WHERE t.active = 1 ORDER BY t.sort_order, t.id, e.sort_order, e.id').map((r) => r.name.toLowerCase());
  const at = (name: string) => order.indexOf(name.toLowerCase());
  const lifts = trends
    .filter((t) => at(t.name) >= 0 || (t.points.length >= 3 && t.points.at(-1)!.date > addDays(date, -28)))
    .sort((a, b) => (at(a.name) < 0 ? 1e6 : at(a.name)) - (at(b.name) < 0 ? 1e6 : at(b.name)))
    .map((t) => {
      const seen = known.find((e) => e.name.toLowerCase() === t.name.toLowerCase());
      const last = (seen ? seen.previous : previousPerformance(t.name))?.sets.filter(isWorkingSet) ?? [];
      const top = last.reduce<WorkoutSet | null>((m, x) => (!m || (e1rm(x.weightKg, x.reps) ?? x.reps! / 1000) > (e1rm(m.weightKg, m.reps) ?? m.reps! / 1000) ? x : m), null);
      return { ...t, lastSet: top && { weightKg: top.weightKg, reps: top.reps } };
    });
  return { weeks: STRENGTH_WEEKS, from, lifts };
}

/**
 * Exercise names to pick from (e.g. to swap a busy machine): everything done in a completed workout, most recent
 * first, then template exercises never done yet. Names that differ only in case are one exercise.
 */
export type ExerciseName = { name: string; lastDate: string | null; sessions: number; inTemplate: boolean };
export function exerciseNames(): ExerciseName[] {
  const done = all<{ name: string; last_date: string; sessions: number }>(
    `SELECT x.exercise_name AS name, MAX(ws.session_date) AS last_date, COUNT(DISTINCT ws.id) AS sessions
     FROM workout_sets x JOIN workout_sessions ws ON ws.id = x.session_id
     WHERE ws.completed_at IS NOT NULL AND x.completed = 1
     GROUP BY x.exercise_name COLLATE NOCASE ORDER BY last_date DESC, name COLLATE NOCASE`,
  );
  const inTemplate = new Set(all<{ name: string }>('SELECT name FROM template_exercises').map((r) => r.name.toLowerCase()));
  const out: ExerciseName[] = done.map((r) => ({ name: r.name, lastDate: r.last_date, sessions: Number(r.sessions), inTemplate: inTemplate.has(r.name.toLowerCase()) }));
  const seen = new Set(out.map((r) => r.name.toLowerCase()));
  for (const r of all<{ name: string }>('SELECT name FROM template_exercises ORDER BY name COLLATE NOCASE, id')) {
    if (seen.has(r.name.toLowerCase())) continue;
    seen.add(r.name.toLowerCase());
    out.push({ name: r.name, lastDate: null, sessions: 0, inTemplate: true });
  }
  return out;
}

/**
 * The same exercises with what a workout needs to do one of them: its settings (null when it is in no template), the
 * last time and the bests. The phone keeps these, so a busy machine can be swapped without signal.
 */
export function knownExercises() {
  const steps = increments();
  const exercises = exerciseNames().slice(0, 150).map((n) => {
    const like = templateExerciseNamed(n.name);
    const { repMin, repMax, restSeconds, notes, videoUrl, videoEmbedUrl, howTo, incrementKg } = like ?? swapTarget(null, n.name, 1);
    return {
      ...n,
      settings: like && { repMin, repMax, restSeconds },
      notes,
      videoUrl,
      videoEmbedUrl,
      howTo,
      incrementKg,
      stepKg: defaultIncrement({ name: n.name, targetSets: 1, repMin, repMax, incrementKg }, steps),
      previous: n.lastDate ? previousPerformance(n.name) : null,
      pr: exerciseBests(n.name),
    };
  });
  return { exercises, steps };
}

/** A template exercise with this name (any template), to borrow its rep range, increment and guide. */
function templateExerciseNamed(name: string): TemplateExercise | null {
  const r = get('SELECT * FROM template_exercises WHERE name = ? COLLATE NOCASE ORDER BY id LIMIT 1', name);
  return r ? exerciseRow(r) : null;
}

/** A catalog exercise with this name (case-insensitive), so swapped/extra exercises still get demo videos and cues. */
const CATALOG_BY_NAME = new Map(EXERCISE_LIBRARY.map((e) => [e.name.toLowerCase(), e]));
function catalogExerciseNamed(name: string) {
  return CATALOG_BY_NAME.get(name.trim().toLowerCase()) ?? null;
}

/**
 * What a swapped-in exercise is aimed at: its own template settings when it is in a template, else its entry in the
 * exercise library, else the rep range and rest of the slot it replaces (or 8–12 for an extra exercise).
 */
function swapTarget(slot: TemplateExercise | null, name: string, setCount: number): TemplateExercise {
  const like = templateExerciseNamed(name);
  const cat = like ? null : catalogExerciseNamed(name);
  const videoUrl = like?.videoUrl || cat?.videoUrl || '';
  return {
    id: slot?.id ?? 0,
    templateId: slot?.templateId ?? 0,
    name,
    targetSets: slot?.targetSets ?? Math.max(1, setCount),
    repMin: like?.repMin ?? slot?.repMin ?? cat?.repMin ?? 8,
    repMax: like?.repMax ?? slot?.repMax ?? cat?.repMax ?? 12,
    restSeconds: like?.restSeconds ?? slot?.restSeconds ?? cat?.restSeconds ?? 90,
    notes: like?.notes || cat?.notes || '',
    videoUrl,
    videoEmbedUrl: like?.videoEmbedUrl || (videoUrl ? videoEmbedUrl(videoUrl) : ''),
    howTo: like?.howTo || (cat?.howTo ?? ''),
    incrementKg: like?.incrementKg ?? cat?.incrementKg ?? null,
    sortOrder: slot?.sortOrder ?? 1000,
  };
}

export function lastCompletedSession(): Session | null {
  const r = get('SELECT * FROM workout_sessions WHERE completed_at IS NOT NULL ORDER BY session_date DESC, completed_at DESC, id DESC LIMIT 1');
  return r ? sessionFromRow(r) : null;
}

export function activeSessionRow(): Session | null {
  const r = get('SELECT * FROM workout_sessions WHERE completed_at IS NULL ORDER BY started_at DESC, id DESC LIMIT 1');
  return r ? sessionFromRow(r) : null;
}

export function suggestedNext() {
  const t = nextTemplate(listTemplates(), lastCompletedSession());
  return t ? { templateId: t.id, code: t.code, name: t.name, exerciseCount: t.exercises.length } : null;
}

export function completedWorkoutDates(from: string, to: string): string[] {
  return all<{ d: string }>('SELECT session_date AS d FROM workout_sessions WHERE completed_at IS NOT NULL AND session_date BETWEEN ? AND ? ORDER BY session_date', from, to).map((r) => r.d);
}

/** Completed workouts in the Monday-to-Sunday week of `date`. */
export function workoutsThisWeek(date: string): { done: number; goal: number; weekStart: string } {
  const from = weekStart(date);
  return { done: completedWorkoutDates(from, addDays(from, 6)).length, goal: getSettings().workoutsPerWeek, weekStart: from };
}

/* ---------------- sessions ---------------- */

/** How many exercise names a session's custom order can hold, and how long each may be. */
const MAX_ORDERED_EXERCISES = 100;
const MAX_ORDERED_NAME = 120;

/** A workout_sessions row as the API shows it, `exercise_order` parsed into `exerciseOrder`. */
type SessionRow = Omit<Session, 'exerciseOrder'> & { exerciseOrder?: string | null };
function sessionFromRow(r: Record<string, unknown>): Session {
  const { exerciseOrder, ...rest } = toApi<SessionRow>(r);
  return { ...rest, exerciseOrder: parseExerciseOrder(exerciseOrder) };
}

/**
 * A session's stored exercise order (`exercise_order` is a JSON string array of exercise names): trimmed, non-empty
 * names, or [] when empty or not valid JSON.
 */
export function parseExerciseOrder(raw: string | null | undefined): string[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const names: string[] = [];
  for (const item of data) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (name) names.push(name);
  }
  return names;
}

/**
 * A valid exercise order from a request body: 1–100 names, each a string, trimmed non-empty and at most 120
 * characters. Repeats are kept (two exercises can share a name; see applyExerciseOrder).
 */
function cleanExerciseOrder(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ORDERED_EXERCISES) return null;
  const names: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const name = item.trim();
    if (!name || name.length > MAX_ORDERED_NAME) return null;
    names.push(name);
  }
  return names.length ? names : null;
}

/** The first exercise not placed yet whose name matches `rawName` (trimmed, case-insensitive), or -1. */
function takeMatching<T extends { name: string }>(exercises: T[], used: boolean[], rawName: string): number {
  const key = rawName.trim().toLowerCase();
  if (!key) return -1;
  return exercises.findIndex((ex, i) => !used[i] && ex.name.trim().toLowerCase() === key);
}

/**
 * The exercises in a session's custom order: those listed in `order` first (in that order), anything not listed
 * after them in its original relative order. Each entry of `order` takes, by name (trimmed, case-insensitively), the
 * first exercise not placed yet with that name — positional matching, so exercises that share a name can be ordered
 * just like any others; entries that match no remaining exercise are ignored. Every card's `sortOrder` becomes its
 * final index (0…n-1).
 */
export function applyExerciseOrder<T extends { name: string; sortOrder: number }>(exercises: T[], order: string[]): T[] {
  if (!order.length) return exercises;
  const used = new Array<boolean>(exercises.length).fill(false);
  const result: T[] = [];
  for (const rawName of order) {
    const idx = takeMatching(exercises, used, rawName);
    if (idx < 0) continue;
    used[idx] = true;
    result.push(exercises[idx]!);
  }
  for (let i = 0; i < exercises.length; i++) if (!used[i]) result.push(exercises[i]!);
  return result.map((ex, i) => ({ ...ex, sortOrder: i }));
}

/**
 * The index in `order` that positional matching (see applyExerciseOrder) gives to the exercise `match` picks, or -1
 * when that exercise is not listed (an order may list only some exercises, repeat names, or name absent ones).
 */
function orderIndexOf<T extends { name: string }>(exercises: T[], order: string[], match: (ex: T) => boolean): number {
  const used = new Array<boolean>(exercises.length).fill(false);
  for (let k = 0; k < order.length; k++) {
    const idx = takeMatching(exercises, used, order[k]!);
    if (idx < 0) continue;
    used[idx] = true;
    if (match(exercises[idx]!)) return k;
  }
  return -1;
}

/**
 * Replaces the exercise at `at` in an exercise order with `name` (its card was renamed), leaving every other entry —
 * including repeated names — exactly as it was.
 */
function renameInOrder(order: string[], at: number, name: string): string[] {
  if (at < 0 || at >= order.length) return order;
  return order.map((x, i) => (i === at ? name : x));
}

/** Inserts `name` right before the exercise at `at` in an exercise order (which stays where it is). */
function insertBeforeInOrder(order: string[], at: number, name: string): string[] {
  if (at < 0 || at >= order.length) return order;
  return [...order.slice(0, at), name, ...order.slice(at)];
}

/** Inserts `name` right after the exercise at `at` in an exercise order (which stays where it is). */
function insertAfterInOrder(order: string[], at: number, name: string): string[] {
  if (at < 0 || at >= order.length) return order;
  return [...order.slice(0, at + 1), name, ...order.slice(at + 1)];
}

export function getSessionRow(id: number): Session {
  const r = get('SELECT * FROM workout_sessions WHERE id = ?', id);
  if (!r) throw notFound('no such session');
  return sessionFromRow(r);
}

/** An exercise card of a session: its sets, last time's sets, the progression hint and the PR baseline to beat. */
export type SessionExercise = TemplateExercise & {
  templateExerciseId: number;
  previous: PreviousPerformance;
  progression: Progression;
  readyToProgress: boolean;
  /** The template exercise this one stands in for in this session only, or null. */
  swappedFrom: string | null;
  /** Bests from completed sessions before this one: a done working set above either is a PR. */
  pr: Bests;
  sets: WorkoutSet[];
};

/**
 * A session's exercise cards before its own exercise order is applied: template order (a swapped-in exercise right
 * after its slot's own card), then anything extra by first appearance of its sets.
 */
function buildSessionExercises(session: Session, sets: WorkoutSet[]): SessionExercise[] {
  const finished = session.completedAt ? session : null;
  const templateExercises = session.templateId != null ? all('SELECT * FROM template_exercises WHERE template_id = ? ORDER BY sort_order, id', session.templateId).map(exerciseRow) : [];
  const used = new Set<number>();
  const lower = (x: string) => x.toLowerCase();
  const exercises: SessionExercise[] = [];
  for (const ex of templateExercises) {
    const own = sets.filter((s) => s.templateExerciseId === ex.id || (s.templateExerciseId == null && lower(s.exerciseName) === lower(ex.name)));
    own.forEach((s) => used.add(s.id));
    // Sets kept in this slot under another name were swapped for this session only ("machine busy").
    const mine = own.filter((s) => lower(s.exerciseName) === lower(ex.name));
    const swappedNames = [...new Set(own.filter((s) => lower(s.exerciseName) !== lower(ex.name)).map((s) => s.exerciseName))];
    if (mine.length || !swappedNames.length) exercises.push({ ...withProgress(ex, session.id, finished), templateExerciseId: ex.id, swappedFrom: null, pr: exerciseBests(ex.name, session), sets: mine });
    for (const name of swappedNames) {
      const list = own.filter((s) => s.exerciseName === name);
      exercises.push({ ...withProgress(swapTarget(ex, name, list.length), session.id, finished), templateExerciseId: ex.id, swappedFrom: ex.name, pr: exerciseBests(name, session), sets: list });
    }
  }
  // Sets of exercises not (or no longer) in the template.
  const extraNames = [...new Set(sets.filter((s) => !used.has(s.id)).map((s) => s.exerciseName))];
  for (const name of extraNames) {
    const own = sets.filter((s) => !used.has(s.id) && s.exerciseName === name);
    const previous = previousPerformance(name, session.id, finished);
    const cat = catalogExerciseNamed(name);
    const vUrl = cat?.videoUrl ?? '';
    exercises.push({
      swappedFrom: null,
      pr: exerciseBests(name, session),
      id: 0,
      templateId: session.templateId ?? 0,
      templateExerciseId: 0,
      name,
      targetSets: own.length,
      repMin: cat?.repMin ?? 0,
      repMax: cat?.repMax ?? 0,
      restSeconds: cat?.restSeconds ?? 90,
      notes: cat?.notes ?? '',
      videoUrl: vUrl,
      videoEmbedUrl: vUrl ? videoEmbedUrl(vUrl) : '',
      howTo: cat?.howTo ?? '',
      incrementKg: cat?.incrementKg ?? null,
      sortOrder: 1000,
      previous,
      progression: progression({ name, targetSets: own.length || 1, repMin: cat?.repMin ?? 1, repMax: cat?.repMax ?? 1000 }, previous?.sets ?? null, increments()),
      readyToProgress: false,
      sets: own,
    });
  }
  return exercises;
}

/** A session's cards in template/extra order, before its custom `exerciseOrder` is applied (read from the database). */
function sessionExercisesInTemplateOrder(session: Session): SessionExercise[] {
  const sets = all('SELECT * FROM workout_sets WHERE session_id = ? ORDER BY set_number, id', session.id).map((r) => toApi<WorkoutSet>(r));
  return buildSessionExercises(session, sets);
}

/**
 * The session with its exercises (the session's own order when it has one, else template order, a swapped-in
 * exercise in its slot, then anything extra), sets, last time's sets, PR baselines and cardio.
 */
export function sessionDetail(id: number) {
  const session = getSessionRow(id);
  const sets = all('SELECT * FROM workout_sets WHERE session_id = ? ORDER BY set_number, id', id).map((r) => toApi<WorkoutSet>(r));
  const cardio = all('SELECT * FROM workout_cardio WHERE session_id = ? ORDER BY phase DESC, id', id).map((r) => toApi<Cardio>(r));
  const exercises = buildSessionExercises(session, sets);
  const done = sets.filter((s) => s.completed && !s.isWarmup);
  return {
    session,
    exercises: applyExerciseOrder(exercises, session.exerciseOrder),
    cardio,
    summary: {
      workingSets: done.length,
      volumeKg: Math.round(done.reduce((n, s) => n + (s.weightKg ?? 0) * (s.reps ?? 0), 0)),
      cardioMin: cardio.reduce((n, c) => n + c.durationMin, 0),
    },
  };
}

/**
 * Start a session from a template (templateId or templateCode; default: the suggested next one). With prefill
 * (default), the planned sets are created up front (not completed) with last time's weights, or the suggested
 * heavier weight when it's time to progress, so logging in the gym is one tap per set. With `sets` the workout was
 * already started on the phone (startedOnPhone).
 */
export function startSession(body: Record<string, unknown>) {
  if (body.sets !== undefined) return startedOnPhone(body);
  const active = activeSessionRow();
  if (active) throw new HttpError(409, 'a workout is already in progress; finish or delete it first', { activeSessionId: active.id });
  const rawDate = body.date ?? body.sessionDate;
  const date = rawDate != null && rawDate !== '' ? day(rawDate) : localDay();
  let template: ReturnType<typeof getTemplate> | null = null;
  if (body.templateId != null) template = getTemplate(Number(body.templateId));
  else if (body.templateCode) {
    const r = get<{ id: number }>('SELECT id FROM workout_templates WHERE code = ? COLLATE NOCASE', String(body.templateCode));
    if (!r) throw notFound('no such template');
    template = getTemplate(r.id);
  } else if (body.empty !== true) {
    const next = suggestedNext();
    if (next) template = getTemplate(next.templateId);
  }
  const prefill = body.prefill !== false;
  const now = nowIso();
  const id = tx(() => {
    const { lastInsertRowid } = run(
      'INSERT INTO workout_sessions (template_id, template_code, template_name, session_date, started_at, completed_at, notes) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      template?.id ?? null,
      template?.code ?? '',
      template?.name ?? 'Free workout',
      date,
      now,
      str(body.notes, 'notes', 1000),
    );
    if (template && prefill) {
      for (const ex of template.exercises) {
        const p = withProgress(ex, lastInsertRowid);
        const prev = p.previous?.sets.filter((s) => !s.isWarmup) ?? [];
        for (let n = 1; n <= ex.targetSets; n++) {
          const reps = p.readyToProgress ? ex.repMin : (prev[n - 1]?.reps ?? null);
          run(
            'INSERT INTO workout_sets (session_id, template_exercise_id, exercise_name, set_number, weight_kg, reps, is_warmup, completed, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)',
            lastInsertRowid,
            ex.id,
            ex.name,
            n,
            p.progression.suggestedWeightKg,
            reps,
            now,
          );
        }
      }
    }
    return lastInsertRowid;
  });
  return sessionDetail(id);
}

/** A moment the phone kept, when it can be right: between `from` and now. Else now. */
function phoneTime(v: unknown, field: string, from: number): string {
  const at = Date.parse(str(v, field, 40));
  return at >= from && at <= Date.now() ? new Date(at).toISOString() : nowIso();
}

/**
 * A workout started on the phone (startWorkout in static/js/gym-store.js), maybe without signal, with the sets planned
 * there. It can arrive when half of it is done, so it is never refused for another workout in progress or a template
 * that is gone by now. The answer adds `setIds`, in the order of `sets`.
 */
function startedOnPhone(body: Record<string, unknown>) {
  if (!Array.isArray(body.sets) || body.sets.length > 300) throw badRequest('sets must be a list of at most 300 sets');
  const planned = body.sets as Record<string, unknown>[];
  const template = body.templateId != null ? get<{ id: number }>('SELECT id FROM workout_templates WHERE id = ?', int(body.templateId, 'templateId', { min: 1 })) : undefined;
  const slots = new Set(template ? all<{ id: number }>('SELECT id FROM template_exercises WHERE template_id = ?', template.id).map((r) => r.id) : []);
  const date = body.date != null && body.date !== '' ? day(body.date) : localDay();
  // The phone's card order, when it sends a valid one; anything malformed is simply left out (template order).
  const exerciseOrder = cleanExerciseOrder(body.exerciseOrder);
  const setIds: number[] = [];
  const id = tx(() => {
    const { lastInsertRowid } = run(
      'INSERT INTO workout_sessions (template_id, template_code, template_name, session_date, started_at, completed_at, notes, exercise_order) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)',
      template?.id ?? null,
      str(body.templateCode, 'templateCode', 10),
      str(body.templateName, 'templateName', 80) || 'Free workout',
      date,
      phoneTime(body.startedAt, 'startedAt', Date.now() - 14 * 86_400_000),
      str(body.notes, 'notes', 1000),
      exerciseOrder ? JSON.stringify(exerciseOrder) : '',
    );
    for (const s of planned) {
      const { templateExerciseId, ...set } = s;
      setIds.push(addSet(lastInsertRowid, { ...set, completed: false, ...(slots.has(Number(templateExerciseId)) ? { templateExerciseId } : {}) }).id);
    }
    return lastInsertRowid;
  });
  return { ...sessionDetail(id), setIds };
}

/** Notes, date, or completion (`completedAt`: when, for one finished without signal). Completing removes planned sets that were never done. */
export function updateSession(id: number, body: Record<string, unknown>) {
  const cur = getSessionRow(id);
  tx(() => {
    if (has(body, 'notes')) run('UPDATE workout_sessions SET notes = ? WHERE id = ?', str(body.notes, 'notes', 1000), id);
    if (has(body, 'sessionDate') || has(body, 'date')) run('UPDATE workout_sessions SET session_date = ? WHERE id = ?', day(body.sessionDate ?? body.date, 'sessionDate'), id);
    if (has(body, 'completed')) {
      if (bool(body.completed, 'completed')) {
        if (!cur.completedAt) run('UPDATE workout_sessions SET completed_at = ? WHERE id = ?', phoneTime(body.completedAt, 'completedAt', Date.parse(cur.startedAt)), id);
        if (body.keepIncomplete !== true) run('DELETE FROM workout_sets WHERE session_id = ? AND completed = 0', id);
      } else {
        if (activeSessionRow() && activeSessionRow()!.id !== id) throw new HttpError(409, 'another workout is in progress');
        run('UPDATE workout_sessions SET completed_at = NULL WHERE id = ?', id);
      }
    }
  });
  return sessionDetail(id);
}

/**
 * "Machine busy": swap an exercise for another one in this workout only. Its unfinished sets (done ones stay) move
 * to `to` and are prefilled from that exercise's own last session and progression; a template exercise keeps its
 * place (the sets keep `templateExerciseId`), the template itself is not changed. Swapping back to the template's
 * exercise undoes it. Body: { from, to, templateExerciseId?, sets? } (no templateExerciseId: an extra exercise).
 * `sets`: the weight and reps planned on the phone (static/js/gym-store.js), so what stood there is what is kept.
 * The workout's own exercise order (`exercise_order`), when it has one, follows the swap.
 */
export function swapExercise(sessionId: number, body: Record<string, unknown>) {
  const session = getSessionRow(sessionId);
  if (session.completedAt) throw new HttpError(409, 'this workout is completed; reopen it to swap exercises');
  const from = str(body.from ?? body.exerciseName, 'from', 80, true);
  const to = str(body.to, 'to', 80, true);
  if (from.toLowerCase() === to.toLowerCase()) throw badRequest('pick a different exercise to swap to');
  const slotId = body.templateExerciseId == null || body.templateExerciseId === 0 || body.templateExerciseId === '' ? null : int(body.templateExerciseId, 'templateExerciseId', { min: 1 });
  const slot = slotId != null ? getExercise(slotId) : null;
  const planned = (Array.isArray(body.sets) ? body.sets.slice(0, 50) : []).map((s: Record<string, unknown> | null) => ({
    weightKg: numOrNull(s?.weightKg, 'weightKg', { min: 0, max: 1000 }),
    reps: intOrNull(s?.reps, 'reps', { min: 0, max: 500 }),
  }));
  const match = slot
    ? 'session_id = ? AND completed = 0 AND exercise_name = ? COLLATE NOCASE AND (template_exercise_id = ? OR template_exercise_id IS NULL)'
    : 'session_id = ? AND completed = 0 AND exercise_name = ? COLLATE NOCASE AND template_exercise_id IS NULL';
  const args: Param[] = slot ? [sessionId, from, slot.id] : [sessionId, from];
  tx(() => {
    let ids = all<{ id: number }>(`SELECT id FROM workout_sets WHERE ${match} ORDER BY set_number, id`, ...args).map((r) => r.id);
    // Before anything changes: the entry of the workout's own order that shows the card being swapped (if listed).
    // Positional matching (see applyExerciseOrder) tells cards with the same name apart.
    const at = session.exerciseOrder.length
      ? orderIndexOf(sessionExercisesInTemplateOrder(session), session.exerciseOrder, (ex) => {
          if (slot) {
            if (ex.templateExerciseId !== slot.id) return false;
            return ids.length ? ex.sets.some((x) => ids.includes(x.id)) : ex.name.toLowerCase() === from.toLowerCase();
          }
          return ex.templateExerciseId === 0 && ex.swappedFrom === null && (ids.length ? ex.sets.some((x) => ids.includes(x.id)) : ex.name.toLowerCase() === from.toLowerCase());
        })
      : -1;
    if (!ids.length) {
      if (!slot) throw notFound(`no unfinished sets of ${from} in this workout`);
      // Nothing planned yet (started without prefill, or every set done): plan the rest of the target.
      const done = Number(get<{ n: number }>('SELECT COUNT(*) AS n FROM workout_sets WHERE session_id = ? AND template_exercise_id = ? AND completed = 1 AND is_warmup = 0', sessionId, slot.id)?.n ?? 0);
      const now = nowIso();
      ids = Array.from(
        { length: Math.max(1, slot.targetSets - done) },
        () =>
          run(
            'INSERT INTO workout_sets (session_id, template_exercise_id, exercise_name, set_number, weight_kg, reps, is_warmup, completed, created_at) VALUES (?, ?, ?, 0, NULL, NULL, 0, 0, ?)',
            sessionId,
            slot.id,
            to,
            now,
          ).lastInsertRowid,
      );
    }
    const target = swapTarget(slot, to, ids.length);
    const previous = previousPerformance(to, sessionId);
    const p = progression(target, previous ? previous.sets.map((s): SetLite => s) : null, increments());
    const prev = previous?.sets.filter((s) => !s.isWarmup) ?? [];
    const base = Number(
      get<{ n: number | null }>(`SELECT MAX(set_number) AS n FROM workout_sets WHERE session_id = ? AND exercise_name = ? COLLATE NOCASE AND id NOT IN (${ids.map(() => '?').join(', ')})`, sessionId, to, ...ids)?.n ?? 0,
    );
    ids.forEach((setId, i) => {
      const reps = p.readyToProgress ? target.repMin : (prev[i]?.reps ?? prev[prev.length - 1]?.reps ?? null);
      run('UPDATE workout_sets SET exercise_name = ?, template_exercise_id = ?, set_number = ?, weight_kg = ?, reps = ?, is_warmup = 0 WHERE id = ?', to, slot?.id ?? null, base + i + 1, planned[i] ? planned[i].weightKg : p.suggestedWeightKg, planned[i] ? planned[i].reps : reps, setId);
    });
    // A custom card order of this workout follows the swap: the new name takes the swapped card's place in the order
    // when no set of it is left under the old name, else (sets already done stay) it is listed right after it.
    const order = session.exerciseOrder;
    if (order.length && at >= 0) {
      const left = slot
        ? Number(get<{ n: number }>('SELECT COUNT(*) AS n FROM workout_sets WHERE session_id = ? AND exercise_name = ? COLLATE NOCASE AND (template_exercise_id = ? OR template_exercise_id IS NULL)', sessionId, from, slot.id)?.n ?? 0)
        : Number(get<{ n: number }>('SELECT COUNT(*) AS n FROM workout_sets WHERE session_id = ? AND exercise_name = ? COLLATE NOCASE AND template_exercise_id IS NULL', sessionId, from)?.n ?? 0);
      const next = left === 0 ? renameInOrder(order, at, to) : insertAfterInOrder(order, at, to);
      if (JSON.stringify(next) !== JSON.stringify(order)) run('UPDATE workout_sessions SET exercise_order = ? WHERE id = ?', JSON.stringify(next), sessionId);
    }
  });
  return sessionDetail(sessionId);
}

/**
 * Reorder the exercise cards of a workout in progress, in this workout only (the template is not changed). Body:
 * { order: string[] } — 1–100 exercise names (max 120 characters each, trimmed; repeats kept). Each entry takes the
 * first card not placed yet with that name (case-insensitively), so cards sharing a name are ordered positionally;
 * entries that match no card are ignored. Listed exercises come first in that order; any not listed follow in their
 * previous relative order, renumbered `sortOrder` 0…n-1. A finished workout's order is fixed (409).
 */
export function reorderSessionExercises(sessionId: number, body: Record<string, unknown>) {
  const session = getSessionRow(sessionId);
  if (session.completedAt) throw new HttpError(409, 'This workout is already finished');
  const order = cleanExerciseOrder(body.order);
  if (!order) throw new HttpError(400, 'order must be a non-empty list of exercise names');
  run('UPDATE workout_sessions SET exercise_order = ? WHERE id = ?', JSON.stringify(order), sessionId);
  return sessionDetail(sessionId);
}

export function deleteSession(id: number): void {
  if (!run('DELETE FROM workout_sessions WHERE id = ?', id).changes) throw notFound('no such session');
}

export function getSet(id: number): WorkoutSet {
  const r = get('SELECT * FROM workout_sets WHERE id = ?', id);
  if (!r) throw notFound('no such set');
  return toApi<WorkoutSet>(r);
}

/** Log a set: `templateExerciseId` or `exerciseName`; set number defaults to the next one for that exercise. */
export function addSet(sessionId: number, body: Record<string, unknown>): WorkoutSet {
  getSessionRow(sessionId);
  let templateExerciseId: number | null = null;
  let name = str(body.exerciseName, 'exerciseName', 80);
  if (body.templateExerciseId != null) {
    const ex = getExercise(Number(body.templateExerciseId));
    templateExerciseId = ex.id;
    name ||= ex.name;
  }
  if (!name) throw badRequest('exerciseName (or templateExerciseId) is required');
  const setNumber = has(body, 'setNumber')
    ? int(body.setNumber, 'setNumber', { min: 1, max: 50 })
    : Number(get<{ n: number | null }>('SELECT MAX(set_number) AS n FROM workout_sets WHERE session_id = ? AND exercise_name = ? COLLATE NOCASE', sessionId, name)?.n ?? 0) + 1;
  const { lastInsertRowid } = run(
    'INSERT INTO workout_sets (session_id, template_exercise_id, exercise_name, set_number, weight_kg, reps, is_warmup, completed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    sessionId,
    templateExerciseId,
    name,
    setNumber,
    numOrNull(body.weightKg, 'weightKg', { min: 0, max: 1000 }),
    intOrNull(body.reps, 'reps', { min: 0, max: 500 }),
    bool(body.isWarmup, 'isWarmup') ? 1 : 0,
    has(body, 'completed') ? (bool(body.completed, 'completed') ? 1 : 0) : 1,
    nowIso(),
  );
  return getSet(lastInsertRowid);
}

export function updateSet(id: number, body: Record<string, unknown>): WorkoutSet {
  getSet(id);
  const f: Record<string, Param> = {};
  if (has(body, 'weightKg')) f.weight_kg = numOrNull(body.weightKg, 'weightKg', { min: 0, max: 1000 });
  if (has(body, 'reps')) f.reps = intOrNull(body.reps, 'reps', { min: 0, max: 500 });
  if (has(body, 'isWarmup')) f.is_warmup = bool(body.isWarmup, 'isWarmup') ? 1 : 0;
  if (has(body, 'completed')) f.completed = bool(body.completed, 'completed') ? 1 : 0;
  if (has(body, 'setNumber')) f.set_number = int(body.setNumber, 'setNumber', { min: 1, max: 50 });
  if (has(body, 'exerciseName')) f.exercise_name = str(body.exerciseName, 'exerciseName', 80, true);
  const cols = Object.keys(f);
  if (cols.length) run(`UPDATE workout_sets SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...Object.values(f), id);
  return getSet(id);
}

export function deleteSet(id: number): void {
  tx(() => {
    const set = get<{ session_id: number; exercise_name: string }>('SELECT session_id, exercise_name FROM workout_sets WHERE id = ?', id);
    if (!set) throw notFound('no such set');
    run('DELETE FROM workout_sets WHERE id = ?', id);
    // When the last set of an extra exercise (one not in the workout's template) goes, its name leaves the workout's
    // own exercise order too: adding that exercise again later appends it at the end, as the app does.
    const session = get<{ completed_at: string | null; template_id: number | null; exercise_order: string }>(
      'SELECT completed_at, template_id, exercise_order FROM workout_sessions WHERE id = ?',
      set.session_id,
    );
    if (!session || session.completed_at != null || !session.exercise_order) return;
    const key = set.exercise_name.trim().toLowerCase();
    const order = parseExerciseOrder(session.exercise_order);
    if (!order.some((n) => n.trim().toLowerCase() === key)) return;
    const remaining = Number(get<{ n: number }>('SELECT COUNT(*) AS n FROM workout_sets WHERE session_id = ? AND exercise_name = ? COLLATE NOCASE', set.session_id, set.exercise_name)?.n ?? 0);
    if (remaining > 0) return;
    if (session.template_id != null && get('SELECT id FROM template_exercises WHERE template_id = ? AND name = ? COLLATE NOCASE LIMIT 1', session.template_id, set.exercise_name)) return;
    const next = order.filter((n) => n.trim().toLowerCase() !== key);
    run('UPDATE workout_sessions SET exercise_order = ? WHERE id = ?', next.length ? JSON.stringify(next) : '', set.session_id);
  });
}

export function addCardio(sessionId: number, body: Record<string, unknown>): Cardio {
  getSessionRow(sessionId);
  const phase = oneOf(body.phase ?? 'post', 'phase', CARDIO_PHASES);
  const { lastInsertRowid } = run(
    'INSERT INTO workout_cardio (session_id, phase, modality, duration_min, speed_kmh, incline_pct, resistance, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    sessionId,
    phase,
    oneOf(body.modality ?? 'incline_treadmill', 'modality', CARDIO_MODALITIES),
    numOrNull(body.durationMin, 'durationMin', { min: 0, max: 300 }) ?? (phase === 'warmup' ? 5 : 15),
    numOrNull(body.speedKmh, 'speedKmh', { min: 0, max: 30 }),
    numOrNull(body.inclinePct, 'inclinePct', { min: -10, max: 40 }),
    numOrNull(body.resistance, 'resistance', { min: 0, max: 100 }),
    str(body.notes, 'notes', 300),
  );
  return toApi<Cardio>(get('SELECT * FROM workout_cardio WHERE id = ?', lastInsertRowid)!);
}

export function deleteCardio(id: number): void {
  if (!run('DELETE FROM workout_cardio WHERE id = ?', id).changes) throw notFound('no such cardio entry');
}

export function history(limit = 20) {
  return all(
    `SELECT ws.*,
       (SELECT COUNT(*) FROM workout_sets x WHERE x.session_id = ws.id AND x.completed = 1 AND x.is_warmup = 0) AS working_sets,
       (SELECT COALESCE(SUM(COALESCE(x.weight_kg, 0) * COALESCE(x.reps, 0)), 0) FROM workout_sets x WHERE x.session_id = ws.id AND x.completed = 1 AND x.is_warmup = 0) AS volume_kg,
       (SELECT COALESCE(SUM(c.duration_min), 0) FROM workout_cardio c WHERE c.session_id = ws.id) AS cardio_min
     FROM workout_sessions ws WHERE ws.completed_at IS NOT NULL
     ORDER BY ws.session_date DESC, ws.completed_at DESC, ws.id DESC LIMIT ?`,
    Math.max(1, Math.min(200, limit)),
  ).map((r) => {
    const { exerciseOrder, ...x } = toApi<SessionRow & { workingSets: number; volumeKg: number; cardioMin: number }>(r);
    return { ...x, exerciseOrder: parseExerciseOrder(exerciseOrder), volumeKg: Math.round(Number(x.volumeKg)) };
  });
}

/** The latest session (active or completed) dated `date`, if any. */
export function latestSessionOn(date: string): Session | null {
  const r = get('SELECT * FROM workout_sessions WHERE session_date = ? ORDER BY started_at DESC, id DESC LIMIT 1', date);
  return r ? sessionFromRow(r) : null;
}

/** A completed, empty session for cardio done without lifting (one INSERT, so callers can wrap it in a transaction). */
export function createCardioSession(date: string, notes = 'Cardio'): Session {
  const now = nowIso();
  const { lastInsertRowid } = run(
    "INSERT INTO workout_sessions (template_id, template_code, template_name, session_date, started_at, completed_at, notes) VALUES (NULL, '', 'Cardio', ?, ?, ?, ?)",
    day(date),
    now,
    now,
    str(notes, 'notes', 1000),
  );
  return getSessionRow(lastInsertRowid);
}

/**
 * Log a full workout session in one call (e.g. from an AI assistant via MCP): creates a session (completed by
 * default) and records all working/warm-up sets, linking them to the matching template exercises when templateCode is given.
 */
export function logWorkout(body: Record<string, unknown>) {
  const sessionDate = body.date == null || body.date === '' ? localDay() : day(body.date, 'date');
  const complete = body.complete == null ? true : bool(body.complete, 'complete');
  if (!complete && activeSessionRow()) throw new HttpError(409, 'a workout is already in progress; finish it or log with complete: true');
  const notes = body.notes == null ? '' : str(body.notes, 'notes', 1000);
  if (!Array.isArray(body.exercises) || !body.exercises.length) throw badRequest('exercises must be a non-empty list');
  if (body.exercises.length > 30) throw badRequest('at most 30 exercises per workout');

  let tpl: (Template & { exercises: TemplateExercise[] }) | null = null;
  if (body.templateCode != null && String(body.templateCode).trim() !== '') {
    const code = str(body.templateCode, 'templateCode', 20, true).toUpperCase();
    tpl = listTemplates().find((t) => t.code.toUpperCase() === code) ?? null;
    if (!tpl) throw notFound(`no active workout template with code ${code}`);
  }
  const tplName = body.name != null && String(body.name).trim() !== '' ? str(body.name, 'name', 80, true) : (tpl?.name ?? 'Custom workout');
  const tplCode = tpl?.code ?? '';

  type NormalizedEx = { name: string; templateExerciseId: number | null; sets: { weightKg: number | null; reps: number; isWarmup: boolean }[] };
  const normalized: NormalizedEx[] = body.exercises.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest(`exercises[${i}] must be an object`);
    const ex = raw as Record<string, unknown>;
    const name = str(ex.name, `exercises[${i}].name`, 80, true);
    if (!Array.isArray(ex.sets) || !ex.sets.length) throw badRequest(`exercises[${i}].sets must be a non-empty list`);
    if (ex.sets.length > 20) throw badRequest(`exercises[${i}].sets: at most 20 sets`);
    const matched = tpl?.exercises.find((te) => te.name.toLowerCase() === name.toLowerCase()) ?? null;
    const sets = ex.sets.map((sRaw, j) => {
      if (!sRaw || typeof sRaw !== 'object' || Array.isArray(sRaw)) throw badRequest(`exercises[${i}].sets[${j}] must be an object`);
      const s = sRaw as Record<string, unknown>;
      const reps = int(s.reps, `exercises[${i}].sets[${j}].reps`, { min: 1, max: 500 });
      const weightKg = s.weightKg == null ? null : numOrNull(s.weightKg, `exercises[${i}].sets[${j}].weightKg`, { min: 0, max: 1000 });
      const isWarmup = s.isWarmup == null ? false : bool(s.isWarmup, `exercises[${i}].sets[${j}].isWarmup`);
      return { weightKg, reps, isWarmup };
    });
    return { name: matched?.name ?? name, templateExerciseId: matched?.id ?? null, sets };
  });

  const sessionId = tx(() => {
    const now = nowIso();
    const { lastInsertRowid } = run(
      'INSERT INTO workout_sessions (template_id, template_code, template_name, session_date, started_at, completed_at, notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
      tpl?.id ?? null,
      tplCode,
      tplName,
      sessionDate,
      now,
      complete ? now : null,
      notes,
    );
    for (const ex of normalized) {
      let setNum = 1;
      for (const s of ex.sets) {
        run(
          'INSERT INTO workout_sets (session_id, template_exercise_id, exercise_name, set_number, weight_kg, reps, is_warmup, completed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)',
          lastInsertRowid,
          ex.templateExerciseId,
          ex.name,
          setNum++,
          s.weightKg,
          s.reps,
          s.isWarmup ? 1 : 0,
          now,
        );
      }
    }
    return lastInsertRowid;
  });

  return sessionDetail(sessionId);
}

/** Estimated one-rep max (Epley): weight × (1 + reps / 30); a single is its own weight. */
export function epley1rm(weightKg: number, reps: number): number {
  return reps <= 1 ? weightKg : weightKg * (1 + reps / 30);
}

export type ExerciseSessionSummary = {
  date: string;
  sessionId: number;
  templateCode: string;
  topWeightKg: number | null;
  bestE1rmKg: number | null;
  volumeKg: number;
  sets: { setNumber: number; weightKg: number | null; reps: number | null }[];
};

/**
 * Every completed session with completed working (non-warm-up) sets of this exercise (name case-insensitive):
 * the last `limit` of them oldest first, and the all-time best weight and estimated 1RM.
 */
export function exerciseHistorySummary(exerciseName: string, limit = 20) {
  const rows = all<{ session_id: number; session_date: string; template_code: string; set_number: number; weight_kg: number | null; reps: number | null }>(
    `SELECT x.session_id, ws.session_date, ws.template_code, x.set_number, x.weight_kg, x.reps
     FROM workout_sets x JOIN workout_sessions ws ON ws.id = x.session_id
     WHERE ws.completed_at IS NOT NULL AND x.completed = 1 AND x.is_warmup = 0 AND x.exercise_name = ? COLLATE NOCASE
     ORDER BY ws.session_date, ws.completed_at, ws.id, x.set_number, x.id`,
    exerciseName,
  );
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const byId = new Map<number, ExerciseSessionSummary>();
  for (const r of rows) {
    let s = byId.get(r.session_id);
    if (!s) {
      s = { date: r.session_date, sessionId: r.session_id, templateCode: r.template_code, topWeightKg: null, bestE1rmKg: null, volumeKg: 0, sets: [] };
      byId.set(r.session_id, s);
    }
    const w = r.weight_kg == null ? null : Number(r.weight_kg);
    const reps = r.reps == null ? null : Number(r.reps);
    s.sets.push({ setNumber: Number(r.set_number), weightKg: w, reps });
    if (w != null && (s.topWeightKg == null || w > s.topWeightKg)) s.topWeightKg = w;
    if (w != null && reps != null && reps > 0) {
      const e = r1(epley1rm(w, reps));
      if (s.bestE1rmKg == null || e > s.bestE1rmKg) s.bestE1rmKg = e;
      s.volumeKg += w * reps;
    }
  }
  const sessions = [...byId.values()].map((s) => ({ ...s, volumeKg: Math.round(s.volumeKg) }));
  const best = (k: 'topWeightKg' | 'bestE1rmKg') => sessions.reduce<number | null>((m, s) => (s[k] != null && (m == null || s[k]! > m) ? s[k] : m), null);
  return { exerciseName, totalSessions: sessions.length, bestWeightKg: best('topWeightKg'), bestE1rmKg: best('bestE1rmKg'), sessions: sessions.slice(-Math.max(1, limit)) };
}

/**
 * Done working sets per exercise over the last four weeks (ending on `date`): what the muscle balance is made of
 * (static/js/muscles.js). `weeks`: how many weeks that covers, fewer when the first workout is more recent.
 */
export function recentSets(date: string) {
  const from = addDays(date, -27);
  const exercises = all<{ name: string; sets: number }>(
    `SELECT x.exercise_name AS name, COUNT(*) AS sets
     FROM workout_sets x JOIN workout_sessions ws ON ws.id = x.session_id
     WHERE ws.completed_at IS NOT NULL AND ws.session_date BETWEEN ? AND ? AND x.completed = 1 AND x.is_warmup = 0
     GROUP BY x.exercise_name COLLATE NOCASE ORDER BY sets DESC, name`,
    from,
    date,
  );
  const first = get<{ d: string | null }>('SELECT MIN(session_date) AS d FROM workout_sessions WHERE completed_at IS NOT NULL')?.d ?? date;
  return { from, weeks: first <= from ? 4 : Math.max(1, Math.round((daysBetween(first, date) + 1) / 0.7) / 10), exercises };
}

/** Everything for the Workouts screen. */
export function workoutsPage(date: string) {
  const active = activeSessionRow();
  const templates = listTemplates().map((t) => ({ ...t, exercises: t.exercises.map((e) => withProgress(e)) }));
  return {
    templates,
    activeSession: active ? sessionDetail(active.id) : null,
    next: suggestedNext(),
    week: workoutsThisWeek(date),
    history: history(20),
    strength: strengthOverview(date, templates.flatMap((t) => t.exercises)),
  };
}

/** The Workouts screen's data plus the record to beat per exercise: all the phone needs to start a workout by itself. */
export function workoutsPageWithRecords(date: string) {
  const page = workoutsPage(date);
  return { ...page, templates: page.templates.map((t) => ({ ...t, exercises: t.exercises.map((e) => ({ ...e, pr: exerciseBests(e.name) })) })) };
}
