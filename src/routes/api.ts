/**
 * The JSON API for the app (session cookie required). Request and response keys are camelCase; days are
 * "YYYY-MM-DD" (the phone's local date). Errors are { "error": "…" } with a 4xx status.
 */
import fs from 'node:fs';
import * as accounts from '../accounts.ts';
import type { AccountUser } from '../accounts.ts';
import { apkInfo } from '../android.ts';
import { createUserSession, readCookie, SESSION_COOKIE, sessionCookie, sessionIsAging, verifyPassword } from '../auth.ts';
import * as body from '../body.ts';
import { config } from '../config.ts';
import { allCsv, checkinPage, dashboard, exportJson, tableCsv } from '../dashboard.ts';
import { TABLES } from '../db.ts';
import * as firstDay from '../first-day.ts';
import * as food from '../food.ts';
import * as hydration from '../hydration.ts';
import { badRequest, bool, day, forbidden, has, HttpError, id, isSecure, json, readBody, readJson, redirect, Router, SECURITY_HEADERS, send, SENT, type Ctx } from '../http.ts';
import * as googleHealth from '../google-health.ts';
import { mailConfigured, sendInviteEmail, sendPasswordResetEmail } from '../mail.ts';
import * as reminders from '../reminders.ts';
import { ensureUserInitialized } from '../seed.ts';
import { getSettings, updateSettings } from '../settings.ts';
import * as pantry from '../pantry.ts';
import * as shopping from '../shopping.ts';
import { addStarterFoods, starterFoods } from '../starter-foods.ts';
import * as supplements from '../supplements.ts';
import { localDay } from '../time.ts';
import * as workouts from '../workouts.ts';
import { progressPage } from '../progress.ts';
import { putTape, tapeDay } from '../tape.ts';

/** ?date=… (default: today on the server). */
const dateParam = (ctx: Ctx, name = 'date') => {
  const v = ctx.query.get(name);
  return v ? day(v, name) : localDay();
};
const hourParam = (ctx: Ctx): number | null => {
  const v = ctx.query.get('hour');
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : null;
};
const created = <T>(ctx: Ctx, data: T): T => {
  ctx.status = 201;
  return data;
};

export const api = new Router();

/** The signed-in account (the server sets it on every /api/* request). */
const me = (ctx: Ctx): AccountUser => {
  if (!ctx.user) throw new HttpError(401, 'sign in first');
  return ctx.user;
};
const requireAdmin = (ctx: Ctx): AccountUser => {
  const u = me(ctx);
  if (u.role !== 'admin') throw forbidden('admins only');
  return u;
};
/** /api/me: who is signed in and which features their account has. Fetched by the app on start. */
const meView = (u: AccountUser) => ({ id: u.id, username: u.username, email: u.email, displayName: u.displayName, role: u.role, timeZone: u.timeZone, features: u.features });

/* ---------------- your account ---------------- */

api.get('/api/me', (ctx) => {
  const u = me(ctx);
  if (sessionIsAging(readCookie(ctx.req.headers.cookie, SESSION_COOKIE))) ctx.res.setHeader('Set-Cookie', sessionCookie(createUserSession(u), isSecure(ctx.req)));
  return meView(u);
});
api.patch('/api/me', async (ctx) => {
  const b = await ctx.body();
  const patch: accounts.UserPatch = {};
  if (has(b, 'displayName')) patch.displayName = b.displayName;
  if (has(b, 'email')) patch.email = b.email;
  if (has(b, 'timeZone')) patch.timeZone = b.timeZone;
  if (has(b, 'shopEnabled')) patch.shopEnabled = b.shopEnabled;
  if (has(b, 'mounjaroEnabled')) patch.mounjaroEnabled = b.mounjaroEnabled;
  if (has(b, 'features')) patch.features = b.features;
  const u = accounts.updateUser(me(ctx).id, patch);
  ctx.user = u;
  return meView(u);
});
/** { currentPassword, newPassword }: other sessions of the account end; this one gets a fresh cookie. */
api.post('/api/me/password', async (ctx) => {
  const u = me(ctx);
  const b = await ctx.body();
  if (typeof b.currentPassword !== 'string' || !u.passwordHash || !verifyPassword(b.currentPassword, u.passwordHash)) throw badRequest('current password is wrong');
  const next = accounts.checkNewPassword(b.newPassword, 'newPassword');
  const updated = accounts.setUserPassword(u.id, next);
  ctx.res.setHeader('Set-Cookie', sessionCookie(createUserSession(updated), isSecure(ctx.req)));
  return { ok: true };
});

/** Personal tokens for AI assistants (MCP, Bearer on /api/mcp); the token itself is shown once, at creation. */
api.get('/api/me/mcp-tokens', (ctx) => ({ tokens: accounts.listMcpTokens(me(ctx).id), mcpUrl: `${config.url}/api/mcp` }));
api.post('/api/me/mcp-tokens', async (ctx) => {
  const b = await ctx.body();
  const { token, info } = accounts.createMcpToken(me(ctx).id, b.label);
  return created(ctx, { token, ...info, mcpUrl: `${config.url}/api/mcp` });
});
api.delete('/api/me/mcp-tokens/:id', (ctx) => {
  accounts.revokeMcpToken(me(ctx).id, id(ctx.params.id, 'token'));
  return { ok: true };
});

/* ---------------- account admin (admins only) ---------------- */

const adminUserView = (u: AccountUser, pending: Map<number, { purpose: accounts.InvitePurpose; expiresAt: string }>) => {
  const inv = pending.get(u.id);
  return { ...accounts.publicUser(u), pendingInvite: !u.passwordHash, inviteExpiresAt: inv?.expiresAt ?? null, invitePurpose: inv?.purpose ?? null };
};

/** A fresh one-time link for an account, emailed when asked and possible; the link is always returned to copy. */
async function issueLink(admin: AccountUser, user: AccountUser, purpose: accounts.InvitePurpose, sendEmail: boolean) {
  const { token, expiresAt } = accounts.createInviteToken(user.id, purpose, admin.id);
  const url = accounts.inviteUrl(token);
  let mailSent = false;
  let mailError: string | null = null;
  if (sendEmail) {
    if (!user.email) mailError = 'no email address on this account';
    else {
      const r = purpose === 'invite' ? await sendInviteEmail(user, url) : await sendPasswordResetEmail(user, url);
      mailSent = r.ok;
      mailError = r.ok ? null : (r.error ?? 'send failed');
    }
  }
  return { inviteUrl: url, purpose, expiresAt, mailSent, mailError, mailConfigured: mailConfigured() };
}

api.get('/api/admin/users', (ctx) => {
  requireAdmin(ctx);
  const pending = accounts.pendingInvites();
  return { users: accounts.listUsers().map((u) => adminUserView(u, pending)), mailConfigured: mailConfigured() };
});
/** { username, displayName?, email?, role?, mounjaroEnabled?, timeZone?, sendEmail? }: a new account with its own (neutral) database and a 7-day invite link. */
api.post('/api/admin/users', async (ctx) => {
  const admin = requireAdmin(ctx);
  const b = await ctx.body();
  const user = accounts.createUser({ username: b.username, email: b.email, displayName: b.displayName, role: b.role, mounjaroEnabled: b.mounjaroEnabled, shopEnabled: b.shopEnabled, features: b.features, timeZone: b.timeZone });
  ensureUserInitialized(user, { isOwner: false });
  const link = await issueLink(admin, user, 'invite', b.sendEmail === undefined ? true : bool(b.sendEmail, 'sendEmail'));
  return created(ctx, { user: adminUserView(user, accounts.pendingInvites()), ...link });
});
/** { displayName?, email?, role?, mounjaroEnabled?, active?, timeZone? }. The last active admin cannot be demoted or disabled. */
api.patch('/api/admin/users/:id', async (ctx) => {
  requireAdmin(ctx);
  const b = await ctx.body();
  const patch: accounts.UserPatch = {};
  for (const k of ['displayName', 'email', 'role', 'mounjaroEnabled', 'shopEnabled', 'features', 'active', 'timeZone'] as const) if (has(b, k)) patch[k] = b[k];
  const u = accounts.updateUser(id(ctx.params.id, 'user'), patch);
  return adminUserView(u, accounts.pendingInvites());
});
/** { purpose?: 'invite' | 'reset', sendEmail? }: a fresh invite (no password yet) or reset link; older links stop working. */
api.post('/api/admin/users/:id/invite', async (ctx) => {
  const admin = requireAdmin(ctx);
  const user = accounts.getUserById(id(ctx.params.id, 'user'));
  if (!user) throw new HttpError(404, 'no such user');
  if (!user.active) throw badRequest('this account is disabled: enable it first');
  const b = await ctx.body();
  const purpose = b.purpose == null || b.purpose === '' ? (user.passwordHash ? 'reset' : 'invite') : b.purpose;
  if (purpose !== 'invite' && purpose !== 'reset') throw badRequest('purpose must be invite or reset');
  return issueLink(admin, user, purpose, b.sendEmail === undefined ? true : bool(b.sendEmail, 'sendEmail'));
});

api.get('/api/admin/waitlist', (ctx) => {
  requireAdmin(ctx);
  return { items: accounts.listWaitlist(), mailConfigured: mailConfigured() };
});
/** Approve a waitlist signup: creates the user with their requested preset, sends the 7-day invite email, and marks them invited. */
api.post('/api/admin/waitlist/:id/approve', async (ctx) => {
  const admin = requireAdmin(ctx);
  const entry = accounts.getWaitlistEntry(id(ctx.params.id, 'waitlist entry'));
  if (!entry) throw new HttpError(404, 'no such waitlist entry');
  if (entry.status === 'invited' && entry.userId) throw badRequest('this waitlist request was already invited');
  const b = await ctx.body();
  const username = b.username ? b.username : accounts.uniqueUsernameFor(entry.name, entry.email);
  const displayName = b.displayName ? b.displayName : (entry.name || String(username));
  const user = accounts.createUser({
    username,
    email: entry.email,
    displayName,
    role: 'user',
    features: b.features ?? accounts.featuresForInterest(entry.interest),
    timeZone: b.timeZone,
  });
  ensureUserInitialized(user, { isOwner: false });
  const link = await issueLink(admin, user, 'invite', b.sendEmail === undefined ? true : bool(b.sendEmail, 'sendEmail'));
  const updated = accounts.markWaitlistInvited(entry.id, user.id);
  return created(ctx, { user: adminUserView(user, accounts.pendingInvites()), entry: updated, ...link });
});
api.post('/api/admin/waitlist/:id/dismiss', (ctx) => {
  requireAdmin(ctx);
  return { entry: accounts.dismissWaitlistEntry(id(ctx.params.id, 'waitlist entry')) };
});

/* ---------------- dashboard, check-in, settings ---------------- */

api.get('/api/dashboard', (ctx) => dashboard(dateParam(ctx), body.parseRange(ctx.query.get('range')), hourParam(ctx)));
api.get('/api/checkin', (ctx) => checkinPage(dateParam(ctx)));
api.get('/api/settings', () => getSettings());
/** About the app itself, e.g. for a "Get the Android app" link in Settings. android: null until an APK is published. */
api.get('/api/app', () => ({ build: config.build, url: config.url, android: apkInfo() }));
api.patch('/api/settings', async (ctx) => updateSettings(await ctx.body()));

/* ---------------- the first days of a new account ---------------- */

/** { hide: true } or { weightKg, targetWeightKg, proteinTarget, kcalTarget, heightCm?, bodyFatPct?, date? } → { firstDay }. */
api.post('/api/first-day', async (ctx) => {
  const b = await ctx.body();
  return firstDay.saveFirstDay(b, b.date == null ? localDay() : day(b.date));
});

/* ---------------- food ---------------- */

api.get('/api/food', (ctx) => food.foodPage(dateParam(ctx)));
api.get('/api/food/protein-gap', (ctx) => food.proteinGap(dateParam(ctx)));
api.post('/api/food/log', async (ctx) => created(ctx, food.logFood(await ctx.body())));
api.patch('/api/food/log/:id', async (ctx) => food.updateLog(id(ctx.params.id, 'log entry'), await ctx.body()));
api.delete('/api/food/log/:id', (ctx) => {
  food.deleteLog(id(ctx.params.id, 'log entry'));
  return { ok: true };
});
api.post('/api/food/copy-day', async (ctx) => created(ctx, food.copyDay(await ctx.body())));

api.get('/api/foods', (ctx) => ({ foods: food.smartLibrary(Date.now(), ctx.query.get('q')?.slice(0, 60) ?? '') }));
api.post('/api/foods', async (ctx) => created(ctx, food.createFood(await ctx.body())));
/** Products by name from Open Food Facts (fetched server-side), for a food that is not in your library. */
api.get('/api/foods/online', (ctx) => food.searchProducts(ctx.query.get('q')));
/** A scanned EAN/UPC barcode as per-serving macros: your library first, then Open Food Facts (fetched server-side). */
api.get('/api/foods/barcode/:code', (ctx) => food.lookupBarcode(ctx.params.code));
/** A product the scan didn't find, typed in from its label (per 100 g): added to Open Food Facts when an account is set. */
api.post('/api/foods/barcode/:code', async (ctx) => food.addBarcodeProduct(ctx.params.code, await ctx.body()));
/** A label photo (multipart: field = front | nutrition | ingredients, file) passed on to Open Food Facts. */
api.post('/api/foods/barcode/:code/photo', async (ctx) => {
  const type = String(ctx.req.headers['content-type'] ?? '');
  if (!type.startsWith('multipart/form-data')) throw badRequest('send the photo as multipart/form-data');
  const parts = body.parseMultipart(await readBody(ctx.req, config.maxPhotoBytes + 64 * 1024), type);
  const file = parts.find((p) => p.filename != null);
  if (!file) throw badRequest('send the photo as a "file" field');
  const field = parts.find((p) => p.name === 'field' && p.filename == null)?.data.toString('utf8');
  return food.addBarcodePhoto(ctx.params.code, field, file.data);
});
/** Common foods for a new library: which there are, and adding the picked ones in one go. */
api.get('/api/foods/starter', () => ({ foods: starterFoods() }));
api.post('/api/foods/starter', async (ctx) => created(ctx, addStarterFoods((await ctx.body()).names)));
api.get('/api/foods/:id', (ctx) => food.getFood(id(ctx.params.id, 'food')));
api.patch('/api/foods/:id', async (ctx) => food.updateFood(id(ctx.params.id, 'food'), await ctx.body()));
api.delete('/api/foods/:id', (ctx) => {
  food.deleteFood(id(ctx.params.id, 'food'));
  return { ok: true };
});

api.get('/api/saved-meals', () => ({ savedMeals: food.listSavedMeals() }));
api.post('/api/saved-meals', async (ctx) => created(ctx, food.createSavedMeal(await ctx.body())));
api.get('/api/saved-meals/:id', (ctx) => food.getSavedMeal(id(ctx.params.id, 'saved meal')));
api.patch('/api/saved-meals/:id', async (ctx) => food.updateSavedMeal(id(ctx.params.id, 'saved meal'), await ctx.body()));
api.delete('/api/saved-meals/:id', (ctx) => {
  food.deleteSavedMeal(id(ctx.params.id, 'saved meal'));
  return { ok: true };
});
api.post('/api/saved-meals/:id/log', async (ctx) => created(ctx, food.logSavedMeal(id(ctx.params.id, 'saved meal'), await ctx.body())));

/* ---------------- workouts ---------------- */

api.get('/api/workouts', (ctx) => ({ ...workouts.workoutsPageWithRecords(dateParam(ctx)), recentSets: workouts.recentSets(dateParam(ctx)) }));
api.get('/api/workouts/catalog', () => workouts.workoutCatalog());
api.post('/api/workouts/schedules/:id/apply', async (ctx) => workouts.applySchedule(ctx.params.id ?? '', await ctx.body()));
api.get('/api/workouts/history', (ctx) => ({ history: workouts.history(Number(ctx.query.get('limit')) || 20) }));
api.post('/api/workouts/templates', async (ctx) => created(ctx, workouts.createTemplate(await ctx.body())));
api.patch('/api/workouts/templates/:id', async (ctx) => workouts.updateTemplate(id(ctx.params.id, 'template'), await ctx.body()));
api.delete('/api/workouts/templates/:id', (ctx) => {
  workouts.deleteTemplate(id(ctx.params.id, 'template'));
  return { ok: true };
});
api.post('/api/workouts/templates/:id/exercises', async (ctx) => created(ctx, workouts.addExercise(id(ctx.params.id, 'template'), await ctx.body())));
/** Strength trend of one exercise: completed sessions oldest first, with its best weight and estimated 1RM. */
api.get('/api/workouts/exercises/history', (ctx) => workouts.exerciseHistory(ctx.query.get('name') ?? '', Number(ctx.query.get('limit')) || 30));
/** Every exercise done before (most recent first) and in the templates: what can be swapped in. */
api.get('/api/workouts/exercises/names', () => ({ exercises: workouts.exerciseNames() }));
/** The same with their last sets and records, for the phone to keep. */
api.get('/api/workouts/exercises/known', () => workouts.knownExercises());
api.patch('/api/workouts/exercises/:id', async (ctx) => workouts.updateExercise(id(ctx.params.id, 'exercise'), await ctx.body()));
api.delete('/api/workouts/exercises/:id', (ctx) => {
  workouts.deleteExercise(id(ctx.params.id, 'exercise'));
  return { ok: true };
});
api.post('/api/workouts/sessions', async (ctx) => created(ctx, workouts.startSession(await ctx.body())));
api.get('/api/workouts/sessions/:id', (ctx) => workouts.sessionDetail(id(ctx.params.id, 'session')));
api.patch('/api/workouts/sessions/:id', async (ctx) => workouts.updateSession(id(ctx.params.id, 'session'), await ctx.body()));
api.delete('/api/workouts/sessions/:id', (ctx) => {
  workouts.deleteSession(id(ctx.params.id, 'session'));
  return { ok: true };
});
/** "Machine busy": swap an exercise for another in this workout only (the template is not changed). */
api.post('/api/workouts/sessions/:id/swap-exercise', async (ctx) => workouts.swapExercise(id(ctx.params.id, 'session'), await ctx.body()));
/** Reorder the exercise cards of a workout in progress, this workout only (the template is not changed). */
api.post('/api/workouts/sessions/:id/reorder-exercises', async (ctx) => workouts.reorderSessionExercises(id(ctx.params.id, 'session'), await ctx.body()));
api.post('/api/workouts/sessions/:id/sets', async (ctx) => created(ctx, workouts.addSet(id(ctx.params.id, 'session'), await ctx.body())));
api.patch('/api/workouts/sets/:setId', async (ctx) => workouts.updateSet(id(ctx.params.setId, 'set'), await ctx.body()));
api.delete('/api/workouts/sets/:setId', (ctx) => {
  workouts.deleteSet(id(ctx.params.setId, 'set'));
  return { ok: true };
});
api.post('/api/workouts/sessions/:id/cardio', async (ctx) => created(ctx, workouts.addCardio(id(ctx.params.id, 'session'), await ctx.body())));
api.delete('/api/workouts/cardio/:cardioId', (ctx) => {
  workouts.deleteCardio(id(ctx.params.cardioId, 'cardio entry'));
  return { ok: true };
});

/* ---------------- biometrics ---------------- */

api.get('/api/metrics', (ctx) => body.metricsPage(body.parseRange(ctx.query.get('range'), '90d'), dateParam(ctx)));
api.get('/api/progress', (ctx) => progressPage(body.parseRange(ctx.query.get('range'), 'all'), dateParam(ctx)));
/** Tape measurements of a day (chest, upper arm, thigh…), with the last time per part. */
api.get('/api/measurements/:date', (ctx) => tapeDay(day(ctx.params.date)));
api.put('/api/measurements/:date', async (ctx) => putTape(day(ctx.params.date), await ctx.body()));
api.get('/api/metrics/:date', (ctx) => body.getMetric(day(ctx.params.date)));
api.put('/api/metrics/:date', async (ctx) => body.putMetric(day(ctx.params.date), await ctx.body()));
api.patch('/api/metrics/:date', async (ctx) => body.putMetric(day(ctx.params.date), await ctx.body()));
api.delete('/api/metrics/:date', (ctx) => {
  body.deleteMetric(day(ctx.params.date));
  return { ok: true };
});

/* ---------------- Google Health / wearable (Fitbit Air) ---------------- */

api.get('/api/wearable', (ctx) => googleHealth.wearablePage(Number(ctx.query.get('days')) || 30, dateParam(ctx)));
api.get('/api/google-health', () => googleHealth.status());
api.patch('/api/google-health', async (ctx) => googleHealth.updateOptions(await ctx.body()));
api.get('/api/google-health/connect', (ctx) => {
  const { url, nonce } = googleHealth.buildConnectUrl(me(ctx));
  ctx.res.setHeader('Set-Cookie', googleHealth.stateCookie(nonce, isSecure(ctx.req)));
  redirect(ctx.res, url, 302);
  return SENT;
});
api.get('/api/google-health/callback', async (ctx) => {
  const secure = isSecure(ctx.req);
  ctx.res.setHeader('Set-Cookie', googleHealth.clearStateCookie(secure));
  const err = ctx.query.get('error');
  if (err) {
    redirect(ctx.res, `/settings?gh=${err === 'access_denied' ? 'cancelled' : 'error'}#google-health`, 303);
    return SENT;
  }
  try {
    const nonce = googleHealth.verifyState(ctx.query.get('state'), ctx.req.headers.cookie, me(ctx).id);
    const code = ctx.query.get('code');
    if (!code) throw badRequest('missing authorization code');
    await googleHealth.completeCallback(code, nonce);
    await googleHealth.syncNow({ days: 14 }).catch((e) => console.warn('[recomp] initial google health sync failed:', (e as Error).message));
    redirect(ctx.res, '/settings?gh=connected#google-health', 303);
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 120) : 'connection failed';
    redirect(ctx.res, `/settings?gh=error&ghMsg=${encodeURIComponent(msg)}#google-health`, 303);
  }
  return SENT;
});
api.post('/api/google-health/sync', async (ctx) => {
  const b = await ctx.body();
  return googleHealth.syncNow({
    days: b.days == null ? undefined : Number(b.days),
    stepsOnly: b.stepsOnly === true,
  });
});
api.post('/api/google-health/disconnect', () => googleHealth.disconnect());

/* ---------------- photos ---------------- */

api.get('/api/photos', () => ({ photos: body.listPhotos() }));
api.post('/api/photos', async (ctx) => {
  const type = String(ctx.req.headers['content-type'] ?? '');
  if (type.startsWith('multipart/form-data')) {
    const parts = body.parseMultipart(await readBody(ctx.req, config.maxPhotoBytes + 64 * 1024), type);
    const field = (n: string) => parts.find((p) => p.name === n && p.filename == null)?.data.toString('utf8');
    const preview = parts.find((p) => p.name === 'preview')?.data ?? null;
    const file = parts.find((p) => p.filename != null && p.name !== 'preview') ?? parts.find((p) => p.name === 'file' || p.name === 'photo');
    if (!file) throw badRequest('send the photo as a "file" field');
    return created(ctx, body.savePhoto({ date: field('date') ?? localDay(), pose: field('pose'), notes: field('notes'), data: file.data, preview }));
  }
  // JSON: { date, pose, notes, data: "<base64 or data: URL>" }. Base64 is a third larger than the photo.
  const b = await readJson(ctx.req, Math.ceil(config.maxPhotoBytes * 1.37) + 64 * 1024);
  return created(ctx, body.savePhoto({ date: b.date ?? localDay(), pose: b.pose, notes: b.notes, data: body.decodeBase64Image(b.data) }));
});
api.get('/api/photos/:id/file', (ctx) => {
  const p = body.getPhoto(id(ctx.params.id, 'photo'));
  const small = ctx.query.get('size') === 'small';
  // The browser may keep a copy but asks every time whether it may show it: never after signing out, after deleting
  // the photo, or in someone else's account. Unchanged is a 304 without the picture.
  const headers = { 'Cache-Control': 'private, no-cache', ETag: `"${body.photoVersion(p)}${small ? '-small' : ''}"`, Vary: 'Cookie' };
  if (ctx.req.headers['if-none-match'] === headers.ETag) {
    ctx.res.writeHead(304, { ...SECURITY_HEADERS, ...headers }).end();
    return SENT;
  }
  let data: Buffer;
  try {
    data = fs.readFileSync(small ? body.previewFilePath(p) : body.photoFilePath(p));
  } catch {
    throw new HttpError(404, 'photo file is missing');
  }
  send(ctx.res, 200, data, small ? 'image/jpeg' : p.mimeType, { ...headers, 'Content-Disposition': 'inline' });
  return SENT;
});
/** { version, data (base64 or data: URL) }: a small copy for a photo that has none yet; the browser makes it from the photo. */
api.put('/api/photos/:id/preview', async (ctx) => {
  const b = await readJson(ctx.req, 600 * 1024);
  return body.setPhotoPreview(id(ctx.params.id, 'photo'), b.version, body.decodeBase64Image(b.data));
});
api.patch('/api/photos/:id', async (ctx) => body.updatePhoto(id(ctx.params.id, 'photo'), await ctx.body()));
api.delete('/api/photos/:id', (ctx) => {
  body.deletePhoto(id(ctx.params.id, 'photo'));
  return { ok: true };
});

/* ---------------- Mounjaro ---------------- */

/** Mounjaro is a per-account feature an admin switches on; while off, the logs stay in the database untouched. */
const requireMounjaro = (ctx: Ctx): void => {
  if (!me(ctx).mounjaroEnabled) throw forbidden('Mounjaro tracking is not enabled for this account.');
};
api.get('/api/mounjaro', (ctx) => {
  requireMounjaro(ctx);
  return { ...body.mounjaroPage(dateParam(ctx)), medication: getSettings().glp1Medication };
});
api.post('/api/mounjaro', async (ctx) => {
  requireMounjaro(ctx);
  return created(ctx, body.createShot(await ctx.body()));
});
api.patch('/api/mounjaro/:id', async (ctx) => {
  requireMounjaro(ctx);
  return body.updateShot(id(ctx.params.id, 'shot'), await ctx.body());
});
api.delete('/api/mounjaro/:id', (ctx) => {
  requireMounjaro(ctx);
  body.deleteShot(id(ctx.params.id, 'shot'));
  return { ok: true };
});

/* ---------------- supplements & medications ---------------- */

api.get('/api/supplements', (ctx) => ({ items: supplements.listSupplements(bool(ctx.query.get('archived'), 'archived')), presets: supplements.SUPPLEMENT_PRESETS }));
api.post('/api/supplements', async (ctx) => created(ctx, supplements.createSupplement(await ctx.body())));
api.get('/api/supplements/day', (ctx) => {
  const date = dateParam(ctx);
  return { date, items: supplements.daySupplements(date) };
});
/** { date?, supplementId, slotId?, taken? }: tick (default) or untick one slot on a day. */
api.put('/api/supplements/log', async (ctx) => supplements.logFromBody(await ctx.body(), localDay()));
api.patch('/api/supplements/:id', async (ctx) => supplements.updateSupplement(id(ctx.params.id, 'supplement'), await ctx.body()));
api.post('/api/supplements/:id/archive', (ctx) => supplements.archiveSupplement(id(ctx.params.id, 'supplement')));
api.post('/api/supplements/:id/restore', (ctx) => supplements.restoreSupplement(id(ctx.params.id, 'supplement')));

/** Reminders as a notification, per phone: `endpoint` is the address its browser made for that (PushSubscription). */
api.get('/api/reminders', (ctx) => reminders.status(me(ctx), ctx.query.get('endpoint')));
/** { shotHour?, proteinHour?: 0–23 or null }: from which hour shot day (only with Mounjaro on) and a day short of protein are announced. */
api.patch('/api/reminders', async (ctx) => reminders.setHours(await ctx.body()));
api.post('/api/reminders/on', async (ctx) => reminders.addDevice(me(ctx), (await ctx.body()).endpoint));
api.post('/api/reminders/off', async (ctx) => reminders.removeDevice(me(ctx), (await ctx.body()).endpoint));
api.post('/api/reminders/test', async (ctx) => reminders.sendTest(me(ctx), (await ctx.body()).endpoint));
/** What to show now; asked by the service worker (static/sw.js) when a push wakes it. */
api.post('/api/reminders/due', async (ctx) => reminders.dueFor(me(ctx), (await ctx.body()).endpoint));

/* ---------------- hydration ---------------- */

api.get('/api/hydration', (ctx) => ({ ...hydration.hydrationPage(dateParam(ctx)), quick: hydration.quickDrinks(dateParam(ctx)) }));
api.post('/api/hydration', async (ctx) => created(ctx, hydration.logDrink(await ctx.body())));
api.delete('/api/hydration/:id', (ctx) => {
  hydration.deleteDrink(id(ctx.params.id, 'drink'));
  return { ok: true };
});

/* ---------------- shopping ---------------- */

api.get('/api/shopping', () => ({ ...shopping.listShopping(), aisles: shopping.knownAisles() }));
api.post('/api/shopping', async (ctx) => {
  const r = shopping.addItem(await ctx.body());
  return created(ctx, r.item);
});
api.post('/api/shopping/clear-checked', () => shopping.clearChecked());
api.post('/api/shopping/put-away', async (ctx) => pantry.putAway(await ctx.body()));
api.post('/api/shopping/generate', async (ctx) => shopping.generate(await ctx.body()));
api.patch('/api/shopping/:id', async (ctx) => shopping.updateItem(id(ctx.params.id, 'shopping item'), await ctx.body()));
api.delete('/api/shopping/:id', (ctx) => {
  shopping.deleteItem(id(ctx.params.id, 'shopping item'));
  return { ok: true };
});

/* ---------------- pantry ---------------- */

api.get('/api/pantry', () => pantry.listPantry());
/** One item, or { items: [...] } for several at once. */
api.post('/api/pantry', async (ctx) => {
  const b = await ctx.body();
  if (Array.isArray(b.items)) return created(ctx, pantry.addPantryItems(b.items));
  return created(ctx, pantry.addPantryItem(b).item);
});
api.post('/api/pantry/clear-expired', () => pantry.clearExpired());
api.patch('/api/pantry/:id', async (ctx) => pantry.updatePantryItem(id(ctx.params.id, 'pantry item'), await ctx.body()));
api.post('/api/pantry/:id/use', async (ctx) => pantry.usePantryItem(id(ctx.params.id, 'pantry item'), await ctx.body()));
api.delete('/api/pantry/:id', (ctx) => {
  pantry.deletePantryItem(id(ctx.params.id, 'pantry item'));
  return { ok: true };
});

/* ---------------- export ---------------- */

api.get('/api/export', (ctx) => {
  const format = ctx.query.get('format') ?? 'json';
  const stamp = localDay();
  if (format === 'json') {
    json(ctx.res, 200, exportJson(config.build), { 'Content-Disposition': `attachment; filename="recomp-${stamp}.json"` });
    return SENT;
  }
  if (format !== 'csv') throw badRequest('format must be json or csv');
  const table = ctx.query.get('table');
  if (table && !(TABLES as readonly string[]).includes(table)) throw badRequest(`table must be one of: ${TABLES.join(', ')}`);
  send(ctx.res, 200, table ? tableCsv(table) : allCsv(), 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="recomp-${table ?? 'all'}-${stamp}.csv"` });
  return SENT;
});
