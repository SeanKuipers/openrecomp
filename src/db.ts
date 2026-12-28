/**
 * SQLite (Node's built-in driver), one database file per account. Migrations are numbered and run once each
 * (PRAGMA user_version) whenever a database is opened, so they are safe to run on every start. Timestamps are ISO
 * strings; days are "YYYY-MM-DD"; booleans are 0/1.
 *
 * Which database a query goes to comes from the request: every signed-in request (app, MCP, hub) runs inside
 * runWithUserDb(user, …), an AsyncLocalStorage context, so all(), get(), run(), tx() and photosDir() reach only that
 * account's file. The owner's database stays where it always was (RECOMP_DB or <data>/recomp.db, photos in
 * <data>/photos); other accounts get <data>/users/<id>.db and <data>/photos/<id>/. Outside any request (startup,
 * scripts, tests calling domain functions directly) queries go to the owner's database.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { AccountUser, FeatureKey } from './accounts.ts';
import { config } from './config.ts';

/** The owner's database file, as stored in users.db (db_file). */
export const OWNER_DB_FILE = 'recomp.db';

const MIGRATIONS: string[] = [
  /* 1: everything */ `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    height_cm REAL NOT NULL,
    baseline_date TEXT,
    baseline_weight_kg REAL NOT NULL,
    baseline_body_fat_pct REAL NOT NULL,
    baseline_waist_cm REAL,
    kcal_min INTEGER NOT NULL,
    kcal_target INTEGER NOT NULL,
    kcal_max INTEGER NOT NULL,
    protein_min INTEGER NOT NULL,
    protein_target INTEGER NOT NULL,
    protein_max INTEGER NOT NULL,
    low_kcal_threshold INTEGER NOT NULL,
    target_weight_kg REAL NOT NULL,
    target_weight_min REAL NOT NULL,
    target_weight_max REAL NOT NULL,
    target_body_fat_pct REAL NOT NULL,
    target_body_fat_min REAL NOT NULL,
    target_body_fat_max REAL NOT NULL,
    target_lean_mass_kg REAL NOT NULL,
    target_lean_mass_min REAL NOT NULL,
    target_lean_mass_max REAL NOT NULL,
    target_waist_delta_cm REAL NOT NULL,
    target_waist_delta_min REAL NOT NULL,
    target_waist_delta_max REAL NOT NULL,
    steps_goal INTEGER NOT NULL,
    steps_range_min INTEGER NOT NULL,
    steps_range_max INTEGER NOT NULL,
    workouts_per_week INTEGER NOT NULL,
    creatine_mode TEXT NOT NULL CHECK (creatine_mode IN ('single_5g', 'split_2x5g')),
    magnesium_mg INTEGER NOT NULL,
    electrolytes_enabled INTEGER NOT NULL DEFAULT 1,
    progression_upper_kg REAL NOT NULL DEFAULT 2.5,
    progression_lower_kg REAL NOT NULL DEFAULT 5,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS foods (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'other',
    serving_label TEXT NOT NULL DEFAULT '1 serving',
    serving_grams REAL,
    kcal REAL NOT NULL DEFAULT 0,
    protein_g REAL NOT NULL DEFAULT 0,
    carbs_g REAL NOT NULL DEFAULT 0,
    fat_g REAL NOT NULL DEFAULT 0,
    use_count INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    is_staple INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS foods_name ON foods (name COLLATE NOCASE);

  CREATE TABLE IF NOT EXISTS saved_meals (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    default_slot TEXT NOT NULL DEFAULT 'snack' CHECK (default_slot IN ('breakfast', 'lunch', 'dinner', 'snack')),
    notes TEXT NOT NULL DEFAULT '',
    use_count INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS saved_meal_items (
    id INTEGER PRIMARY KEY,
    saved_meal_id INTEGER NOT NULL REFERENCES saved_meals (id) ON DELETE CASCADE,
    food_id INTEGER REFERENCES foods (id) ON DELETE SET NULL,
    label TEXT NOT NULL,
    servings REAL NOT NULL DEFAULT 1,
    kcal REAL NOT NULL DEFAULT 0,
    protein_g REAL NOT NULL DEFAULT 0,
    carbs_g REAL NOT NULL DEFAULT 0,
    fat_g REAL NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS saved_meal_items_meal ON saved_meal_items (saved_meal_id);

  CREATE TABLE IF NOT EXISTS food_logs (
    id INTEGER PRIMARY KEY,
    log_date TEXT NOT NULL,
    meal_slot TEXT NOT NULL CHECK (meal_slot IN ('breakfast', 'lunch', 'dinner', 'snack')),
    food_id INTEGER REFERENCES foods (id) ON DELETE SET NULL,
    saved_meal_id INTEGER REFERENCES saved_meals (id) ON DELETE SET NULL,
    label TEXT NOT NULL,
    servings REAL NOT NULL DEFAULT 1,
    kcal REAL NOT NULL DEFAULT 0,
    protein_g REAL NOT NULL DEFAULT 0,
    carbs_g REAL NOT NULL DEFAULT 0,
    fat_g REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS food_logs_date ON food_logs (log_date);

  CREATE TABLE IF NOT EXISTS shopping_items (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'pantry' CHECK (category IN ('meat_protein', 'dairy', 'produce', 'pantry', 'supplements')),
    quantity TEXT NOT NULL DEFAULT '',
    checked INTEGER NOT NULL DEFAULT 0,
    source_food_id INTEGER REFERENCES foods (id) ON DELETE SET NULL,
    is_default_staple INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workout_templates (
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE UNIQUE INDEX IF NOT EXISTS workout_templates_code ON workout_templates (code COLLATE NOCASE);
  CREATE TABLE IF NOT EXISTS template_exercises (
    id INTEGER PRIMARY KEY,
    template_id INTEGER NOT NULL REFERENCES workout_templates (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    target_sets INTEGER NOT NULL DEFAULT 3,
    rep_min INTEGER NOT NULL DEFAULT 8,
    rep_max INTEGER NOT NULL DEFAULT 12,
    rest_seconds INTEGER NOT NULL DEFAULT 90,
    notes TEXT NOT NULL DEFAULT '',
    increment_kg REAL,
    sort_order INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS template_exercises_template ON template_exercises (template_id);

  CREATE TABLE IF NOT EXISTS workout_sessions (
    id INTEGER PRIMARY KEY,
    template_id INTEGER REFERENCES workout_templates (id) ON DELETE SET NULL,
    template_code TEXT NOT NULL DEFAULT '',
    template_name TEXT NOT NULL DEFAULT '',
    session_date TEXT NOT NULL,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    notes TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS workout_sessions_date ON workout_sessions (session_date);
  CREATE TABLE IF NOT EXISTS workout_sets (
    id INTEGER PRIMARY KEY,
    session_id INTEGER NOT NULL REFERENCES workout_sessions (id) ON DELETE CASCADE,
    template_exercise_id INTEGER REFERENCES template_exercises (id) ON DELETE SET NULL,
    exercise_name TEXT NOT NULL,
    set_number INTEGER NOT NULL,
    weight_kg REAL,
    reps INTEGER,
    is_warmup INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workout_sets_session ON workout_sets (session_id);
  CREATE INDEX IF NOT EXISTS workout_sets_name ON workout_sets (exercise_name COLLATE NOCASE);
  CREATE TABLE IF NOT EXISTS workout_cardio (
    id INTEGER PRIMARY KEY,
    session_id INTEGER NOT NULL REFERENCES workout_sessions (id) ON DELETE CASCADE,
    phase TEXT NOT NULL CHECK (phase IN ('warmup', 'post')),
    modality TEXT NOT NULL CHECK (modality IN ('incline_treadmill', 'stationary_bike', 'other')),
    duration_min REAL NOT NULL,
    speed_kmh REAL,
    incline_pct REAL,
    resistance REAL,
    notes TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS workout_cardio_session ON workout_cardio (session_id);

  CREATE TABLE IF NOT EXISTS daily_metrics (
    log_date TEXT PRIMARY KEY,
    weight_kg REAL,
    waist_cm REAL,
    body_fat_pct REAL,
    steps INTEGER,
    creatine_am INTEGER NOT NULL DEFAULT 0,
    creatine_pm INTEGER NOT NULL DEFAULT 0,
    magnesium INTEGER NOT NULL DEFAULT 0,
    electrolytes INTEGER NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS progress_photos (
    id INTEGER PRIMARY KEY,
    log_date TEXT NOT NULL,
    filename TEXT NOT NULL UNIQUE,
    mime_type TEXT NOT NULL,
    pose TEXT NOT NULL DEFAULT 'front' CHECK (pose IN ('front', 'side', 'back', 'other')),
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS mounjaro_logs (
    id INTEGER PRIMARY KEY,
    injected_at TEXT NOT NULL,
    dose_mg REAL NOT NULL,
    site TEXT NOT NULL DEFAULT '',
    appetite_score INTEGER CHECK (appetite_score BETWEEN 1 AND 5),
    side_effect_score INTEGER CHECK (side_effect_score BETWEEN 1 AND 5),
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mounjaro_logs_date ON mounjaro_logs (injected_at);
  `,
  /* 2: a demo video and how-to steps per template exercise */ `
  ALTER TABLE template_exercises ADD COLUMN video_url TEXT NOT NULL DEFAULT '';
  ALTER TABLE template_exercises ADD COLUMN how_to TEXT NOT NULL DEFAULT '';
  `,
  /* 3: a vitamin D3 tick per day, with a setting to show it */ `
  ALTER TABLE daily_metrics ADD COLUMN vitamin_d3 INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE settings ADD COLUMN vitamin_d3_enabled INTEGER NOT NULL DEFAULT 1;
  `,
  /* 4: hydration: drinks per day (water, coffee, Coke Zero, …) and a daily fluid goal */ `
  CREATE TABLE IF NOT EXISTS hydration_logs (
    id INTEGER PRIMARY KEY,
    log_date TEXT NOT NULL,
    drink_type TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    amount_ml INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS hydration_logs_date ON hydration_logs (log_date);
  ALTER TABLE settings ADD COLUMN hydration_goal_ml INTEGER NOT NULL DEFAULT 2500;
  `,
  /* 5: a food's EAN/UPC barcode, so a scanned product is found in the library before asking Open Food Facts */ `
  ALTER TABLE foods ADD COLUMN barcode TEXT;
  CREATE INDEX IF NOT EXISTS foods_barcode ON foods (barcode);
  `,
  /* 6: the pantry: what's in the fridge, freezer and cupboard (from a supermarket receipt or by hand) */ `
  CREATE TABLE IF NOT EXISTS pantry_items (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'pantry' CHECK (category IN ('meat_protein', 'dairy', 'produce', 'pantry', 'supplements')),
    location TEXT NOT NULL DEFAULT 'fridge' CHECK (location IN ('fridge', 'freezer', 'cupboard')),
    count INTEGER NOT NULL DEFAULT 1 CHECK (count >= 1),
    size TEXT NOT NULL DEFAULT '',
    bought_on TEXT NOT NULL,
    expires_on TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pantry_items_expires ON pantry_items (expires_on);
  `,
  /*
   * 7: supplements & medications the user sets up themselves (each with one or more daily slots), and a tick per
   * slot per day. An existing database (its settings row already there) gets its fixed creatine / magnesium /
   * electrolytes / vitamin D3 setup and every historical tick copied over; the old columns stay as they were. A new
   * database has no settings row yet while this runs, so it starts with an empty list.
   */ `
  CREATE TABLE IF NOT EXISTS supplements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'supplement' CHECK (kind IN ('supplement', 'medication')),
    dose_amount REAL,
    dose_unit TEXT,
    schedule TEXT NOT NULL DEFAULT 'daily' CHECK (schedule IN ('daily', 'am_pm', 'custom')),
    notes TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    archived_at TEXT,
    legacy_key TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS supplement_slots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supplement_id INTEGER NOT NULL REFERENCES supplements (id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    remind_after_hour INTEGER CHECK (remind_after_hour BETWEEN 0 AND 23),
    sort_order INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS supplement_slots_supplement ON supplement_slots (supplement_id);
  CREATE TABLE IF NOT EXISTS supplement_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supplement_id INTEGER NOT NULL REFERENCES supplements (id) ON DELETE RESTRICT,
    slot_id INTEGER REFERENCES supplement_slots (id) ON DELETE SET NULL,
    log_date TEXT NOT NULL,
    taken_at TEXT,
    name TEXT NOT NULL,
    dose_amount REAL,
    dose_unit TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (supplement_id, slot_id, log_date)
  );
  CREATE INDEX IF NOT EXISTS supplement_logs_date ON supplement_logs (log_date);

  INSERT INTO supplements (name, kind, dose_amount, dose_unit, schedule, notes, sort_order, active, archived_at, legacy_key, created_at, updated_at)
    SELECT 'Creatine', 'supplement', 5, 'g', CASE WHEN creatine_mode = 'split_2x5g' THEN 'am_pm' ELSE 'daily' END, '', 0, 1, NULL, 'creatine',
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM settings WHERE id = 1;
  INSERT INTO supplements (name, kind, dose_amount, dose_unit, schedule, notes, sort_order, active, archived_at, legacy_key, created_at, updated_at)
    SELECT 'Magnesium', 'supplement', CASE WHEN magnesium_mg > 0 THEN magnesium_mg END, 'mg', 'daily', 'Bisglycinate, before sleep.', 1,
      ok, CASE WHEN ok = 1 THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END, 'magnesium',
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM (SELECT magnesium_mg, CASE WHEN magnesium_mg > 0 OR EXISTS (SELECT 1 FROM daily_metrics WHERE magnesium = 1) THEN 1 ELSE 0 END AS ok FROM settings WHERE id = 1);
  INSERT INTO supplements (name, kind, dose_amount, dose_unit, schedule, notes, sort_order, active, archived_at, legacy_key, created_at, updated_at)
    SELECT 'Electrolytes', 'supplement', NULL, NULL, 'daily', '', 2, CASE WHEN electrolytes_enabled = 1 THEN 1 ELSE 0 END,
      CASE WHEN electrolytes_enabled = 1 THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END, 'electrolytes',
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM settings WHERE id = 1;
  INSERT INTO supplements (name, kind, dose_amount, dose_unit, schedule, notes, sort_order, active, archived_at, legacy_key, created_at, updated_at)
    SELECT 'Vitamin D3', 'supplement', NULL, NULL, 'daily', '', 3, CASE WHEN vitamin_d3_enabled = 1 THEN 1 ELSE 0 END,
      CASE WHEN vitamin_d3_enabled = 1 THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END, 'vitamin_d3',
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM settings WHERE id = 1;

  INSERT INTO supplement_slots (supplement_id, label, remind_after_hour, sort_order, active)
    SELECT id, 'Daily', 18, 0, 1 FROM supplements WHERE legacy_key = 'creatine' AND schedule = 'daily';
  INSERT INTO supplement_slots (supplement_id, label, remind_after_hour, sort_order, active)
    SELECT id, 'AM', 18, 0, 1 FROM supplements WHERE legacy_key = 'creatine' AND schedule = 'am_pm';
  INSERT INTO supplement_slots (supplement_id, label, remind_after_hour, sort_order, active)
    SELECT id, 'PM', 18, 1, 1 FROM supplements WHERE legacy_key = 'creatine' AND schedule = 'am_pm';
  INSERT INTO supplement_slots (supplement_id, label, remind_after_hour, sort_order, active)
    SELECT id, 'Daily', 20, 0, 1 FROM supplements WHERE legacy_key = 'magnesium';
  INSERT INTO supplement_slots (supplement_id, label, remind_after_hour, sort_order, active)
    SELECT id, 'Daily', NULL, 0, 1 FROM supplements WHERE legacy_key IN ('electrolytes', 'vitamin_d3');

  INSERT INTO supplement_logs (supplement_id, slot_id, log_date, taken_at, name, dose_amount, dose_unit, created_at)
    SELECT s.id, sl.id, m.log_date, NULL, s.name, s.dose_amount, s.dose_unit, m.updated_at
    FROM daily_metrics m JOIN supplements s ON s.legacy_key = 'creatine' JOIN supplement_slots sl ON sl.supplement_id = s.id AND sl.label = 'Daily'
    WHERE m.creatine_am = 1 OR m.creatine_pm = 1;
  INSERT INTO supplement_logs (supplement_id, slot_id, log_date, taken_at, name, dose_amount, dose_unit, created_at)
    SELECT s.id, sl.id, m.log_date, NULL, s.name, s.dose_amount, s.dose_unit, m.updated_at
    FROM daily_metrics m JOIN supplements s ON s.legacy_key = 'creatine' JOIN supplement_slots sl ON sl.supplement_id = s.id AND sl.label = 'AM'
    WHERE m.creatine_am = 1;
  INSERT INTO supplement_logs (supplement_id, slot_id, log_date, taken_at, name, dose_amount, dose_unit, created_at)
    SELECT s.id, sl.id, m.log_date, NULL, s.name, s.dose_amount, s.dose_unit, m.updated_at
    FROM daily_metrics m JOIN supplements s ON s.legacy_key = 'creatine' JOIN supplement_slots sl ON sl.supplement_id = s.id AND sl.label = 'PM'
    WHERE m.creatine_pm = 1;
  INSERT INTO supplement_logs (supplement_id, slot_id, log_date, taken_at, name, dose_amount, dose_unit, created_at)
    SELECT s.id, sl.id, m.log_date, NULL, s.name, s.dose_amount, s.dose_unit, m.updated_at
    FROM daily_metrics m JOIN supplements s ON s.legacy_key = 'magnesium' JOIN supplement_slots sl ON sl.supplement_id = s.id
    WHERE m.magnesium = 1;
  INSERT INTO supplement_logs (supplement_id, slot_id, log_date, taken_at, name, dose_amount, dose_unit, created_at)
    SELECT s.id, sl.id, m.log_date, NULL, s.name, s.dose_amount, s.dose_unit, m.updated_at
    FROM daily_metrics m JOIN supplements s ON s.legacy_key = 'electrolytes' JOIN supplement_slots sl ON sl.supplement_id = s.id
    WHERE m.electrolytes = 1;
  INSERT INTO supplement_logs (supplement_id, slot_id, log_date, taken_at, name, dose_amount, dose_unit, created_at)
    SELECT s.id, sl.id, m.log_date, NULL, s.name, s.dose_amount, s.dose_unit, m.updated_at
    FROM daily_metrics m JOIN supplements s ON s.legacy_key = 'vitamin_d3' JOIN supplement_slots sl ON sl.supplement_id = s.id
    WHERE m.vitamin_d3 = 1;
  `,
  /* 8: answers to requests sent with an Idempotency-Key (src/once.ts), so a repeat is not done twice */ `
  CREATE TABLE IF NOT EXISTS request_keys (
    key TEXT PRIMARY KEY,
    route TEXT NOT NULL,
    status INTEGER NOT NULL,
    response TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS request_keys_created ON request_keys (created_at);
  `,
  /* 9: the hour of the shot-day reminder (src/reminders.ts); null: none. The owner asked for 6:00, the others keep 9:00. */ `
  ALTER TABLE settings ADD COLUMN shot_reminder_hour INTEGER DEFAULT 9;
  UPDATE settings SET shot_reminder_hour = 6 WHERE NOT EXISTS (SELECT 1 FROM pragma_database_list WHERE name = 'main' AND file GLOB '*/users/[0-9]*.db');
  `,
  /* 10: the hour from which a day short of protein gets a reminder (src/reminders.ts); null: none, until you pick one */ `
  ALTER TABLE settings ADD COLUMN protein_reminder_hour INTEGER;
  `,
  /* 11: saved meals cooked for several portions (the items stay those of one portion), and what the whole dish weighed */ `
  ALTER TABLE saved_meals ADD COLUMN portions INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE saved_meals ADD COLUMN cooked_g INTEGER;
  `,
  /* 12: tape measurements: arms, chest, thighs… (src/tape.ts) */ `
  CREATE TABLE IF NOT EXISTS body_measurements (
    log_date TEXT NOT NULL,
    part TEXT NOT NULL,
    value_cm REAL NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (log_date, part)
  );
  `,
  /* 13: Google Health / wearable daily metrics (Fitbit Air: steps, sleep, RHR, HRV, SpO2, AZM, calories) & OAuth tokens */ `
  CREATE TABLE IF NOT EXISTS wearable_daily (
    log_date TEXT PRIMARY KEY,
    steps INTEGER,
    sleep_minutes INTEGER,
    sleep_deep_min INTEGER,
    sleep_rem_min INTEGER,
    sleep_light_min INTEGER,
    sleep_awake_min INTEGER,
    sleep_start TEXT,
    sleep_end TEXT,
    resting_hr INTEGER,
    hrv_ms REAL,
    spo2_pct REAL,
    active_zone_min INTEGER,
    calories_kcal INTEGER,
    source TEXT NOT NULL DEFAULT 'google_health',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS google_health_auth (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    access_token TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    scopes TEXT NOT NULL DEFAULT '',
    sync_weight INTEGER NOT NULL DEFAULT 0,
    connected_at TEXT NOT NULL,
    last_sync_at TEXT,
    last_sync_error TEXT,
    last_sync_summary TEXT
  );
  `,
  /* 14: configurable GLP-1 / shot medication label (default 'Mounjaro' for backward compatibility) */ `
  ALTER TABLE settings ADD COLUMN glp1_medication TEXT NOT NULL DEFAULT 'Mounjaro';
  `,
  /* 15: a workout's own exercise order (JSON string array of exercise names; empty: template order) */ `
  ALTER TABLE workout_sessions ADD COLUMN exercise_order TEXT NOT NULL DEFAULT '';
  `,
];

/** Every table with the account's data, in an order that respects foreign keys (export, tests). Not: meta, request_keys. */
export const TABLES = [
  'settings',
  'foods',
  'saved_meals',
  'saved_meal_items',
  'food_logs',
  'shopping_items',
  'pantry_items',
  'workout_templates',
  'template_exercises',
  'workout_sessions',
  'workout_sets',
  'workout_cardio',
  'daily_metrics',
  'wearable_daily',
  'body_measurements',
  'progress_photos',
  'mounjaro_logs',
  'hydration_logs',
  'supplements',
  'supplement_slots',
  'supplement_logs',
] as const;

/** Runs the migrations not yet applied (up to `target`, the latest by default: a lower one is for tests). */
export function migrate(d: DatabaseSync, target = MIGRATIONS.length): void {
  const current = Number((d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  for (let v = current; v < Math.min(target, MIGRATIONS.length); v++) {
    d.exec('BEGIN');
    try {
      d.exec(MIGRATIONS[v]!);
      d.exec(`PRAGMA user_version = ${v + 1}`);
      d.exec('COMMIT');
    } catch (err) {
      d.exec('ROLLBACK');
      throw err;
    }
  }
}

/* ---------------- per-account databases ---------------- */

type Store = { db: DatabaseSync; photosDir: string; user: AccountUser };
const als = new AsyncLocalStorage<Store>();
/** Open handles by db_file ("recomp.db", "users/2.db"). With RECOMP_DB=":memory:" (tests) each is its own in-memory database. */
const pool = new Map<string, DatabaseSync>();

export const inMemory = () => config.dbFile === ':memory:';

/** Where a db_file lives on disk. Only the owner's "recomp.db" and "users/<id>.db" are accepted. */
function fileFor(dbFile: string): string {
  if (dbFile === OWNER_DB_FILE) return config.dbFile || path.join(config.dataDir, 'recomp.db');
  if (!/^users\/\d{1,12}\.db$/.test(dbFile)) throw new Error(`refusing database file "${dbFile.slice(0, 60)}"`);
  return path.join(config.dataDir, dbFile);
}

/** The (cached, migrated) database of a db_file. */
export function openDb(dbFile: string): DatabaseSync {
  const cached = pool.get(dbFile);
  if (cached) return cached;
  const file = inMemory() ? ':memory:' : fileFor(dbFile);
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new DatabaseSync(file);
  d.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  migrate(d);
  pool.set(dbFile, d);
  return d;
}

/** An account's photo folder: <data>/photos for the owner, <data>/photos/<subdir> for everyone else. */
export function photosDirFor(user: Pick<AccountUser, 'photosSubdir'>): string {
  const sub = user.photosSubdir;
  if (sub && !/^[\w-]{1,40}$/.test(sub)) throw new Error('bad photos folder');
  return sub ? path.join(config.dataDir, 'photos', sub) : path.join(config.dataDir, 'photos');
}

/** Runs fn (sync or async) with every query going to this account's database. */
export function runWithUserDb<T>(user: AccountUser, fn: () => T): T {
  return als.run({ db: openDb(user.dbFile), photosDir: photosDirFor(user), user }, fn);
}

/** The account whose database is active, if any (undefined outside a request: the owner's database is used then). */
export function currentUser(): AccountUser | undefined {
  return als.getStore()?.user;
}

/** Whether the active account has a feature module enabled. Outside a request (owner default): all except shop. */
export function featureOn(key: FeatureKey): boolean {
  const u = currentUser();
  if (u) return u.features[key];
  return key !== 'shop';
}

/** Whether the active account tracks GLP-1 / Mounjaro. Outside a request: on (the owner). */
export function mounjaroOn(): boolean {
  return featureOn('mounjaro');
}

/** The active database: the current account's, or the owner's outside a request. */
export function getDb(): DatabaseSync {
  return als.getStore()?.db ?? openDb(OWNER_DB_FILE);
}

export function photosDir(): string {
  return als.getStore()?.photosDir ?? path.join(config.dataDir, 'photos');
}

/** Closes every open account database (tests, shutdown). */
export function closeAllDbs(): void {
  for (const d of pool.values()) {
    try {
      d.close();
    } catch {
      /* already closed */
    }
  }
  pool.clear();
}

/* ---------------- small query helpers ---------------- */

export type Row = Record<string, unknown>;
export type Param = SQLInputValue;

export function all<T = Row>(sql: string, ...params: Param[]): T[] {
  return getDb().prepare(sql).all(...params) as T[];
}

export function get<T = Row>(sql: string, ...params: Param[]): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

export function run(sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
  const r = getDb().prepare(sql).run(...params);
  return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
}

/** Runs fn in one transaction. */
export function tx<T>(fn: () => T): T {
  const d = getDb();
  d.exec('BEGIN');
  try {
    const out = fn();
    d.exec('COMMIT');
    return out;
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

const BOOL_COLUMNS = new Set([
  'is_staple',
  'checked',
  'is_default_staple',
  'active',
  'is_warmup',
  'completed',
  'creatine_am',
  'creatine_pm',
  'magnesium',
  'electrolytes',
  'electrolytes_enabled',
  'vitamin_d3',
  'vitamin_d3_enabled',
  'sync_weight',
]);

/** Column names as the API spells them, remembered: some pages turn thousands of rows. The set of names is the schema's, so it stays small. */
const camelNames = new Map<string, string>();
function camel(column: string): string {
  let name = camelNames.get(column);
  if (name === undefined) camelNames.set(column, (name = column.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())));
  return name;
}

/** A database row as the API shows it: camelCase keys, 0/1 flags as booleans. */
export function toApi<T = Row>(row: Row): T {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) out[camel(k)] = BOOL_COLUMNS.has(k) ? v === 1 || v === 1n : v;
  return out as T;
}

export function snake(key: string): string {
  return key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
}
