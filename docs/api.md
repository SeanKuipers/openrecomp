# Recomp JSON API

All `/api/*` routes need the `recomp_session` cookie (sign in at `POST /login`), except `/api/health`,
`/api/admin/status` and `/api/admin/sso` (Bearer, for the hub) and `/api/mcp` (Bearer, the MCP server for AI
assistants: [mcp.md](mcp.md)). `/api/admin/users*` is the app's account admin: session cookie of an admin. Writes
must be same-origin (`fetch` from the app is fine). The cookie lasts 30 days; `GET /api/me`, which the app asks at every
start, sends a new one when it is over a week old.

**Every account has its own database.** Each cookie names one account, and every route below reads and writes only
that account's data (food, workouts, metrics, photos, supplements, pantry, settings, export…). An id from another
account is simply unknown: 404.

- Keys are **camelCase**; flags are booleans; days are `"YYYY-MM-DD"`; timestamps are ISO strings.
- Send the **phone's local date** as `date` (and `hour` for the dashboard). Without it the server's today is used.
- Errors: `{ "error": "message" }` with 400 (bad input, the field is named), 401 (not signed in, or the account
  was disabled or its password changed), 403 (cross-site; `admins only`; Mounjaro routes while Mounjaro is off for
  the account), 404, 405, 409 (conflict, e.g. `{ error, activeSessionId }`, a taken username), 410 (used or expired
  link), 413 (too large), 429.
- Create endpoints answer **201** with the created object; deletes answer `{ "ok": true }`.
- **Sending again:** a `POST` with an `Idempotency-Key` header (8–80 letters, digits, `-`, `_`) is done once; the same
  key within a week gets the first answer again. An error is not remembered. PATCH, PUT and DELETE are repeatable anyway.
- `X-Recomp-Account: <id>` (optional) names the account a change was made in: 409 `{ error, wrongAccount: true }` when
  another account is signed in.
- Unauthenticated page requests redirect to `/login?next=…`; the app should send the user to `/login` on 401.

## Auth & pages

| | |
| --- | --- |
| `GET /login` | Login page (`?next=/food`), with a "Forgot password?" link. |
| `POST /login` | Form (`identifier`, `password`, `next`) → 303 to `next` with cookie; or JSON `{ identifier, password }` → `{ ok, next }`. `identifier` is the username **or** email (case-insensitive; `username`/`email` are accepted as the name too). A bare `{ password }` only works while there is a single account (older clients); otherwise 400. 401 wrong (same answer for an unknown, pending or disabled account), 429 locked per address or per name (`Retry-After`). |
| `POST /logout` | Clears the cookie, 303 to `/login`. |
| `GET /invite/:token` | Choose-a-password page for an invite (7 days) or reset link (30 minutes); a first invite also offers optional height and current weight. 410 when used, expired, superseded by a newer link, or the account is disabled. `Referrer-Policy: no-referrer`. |
| `POST /auth/invite/:token` | Form or JSON `{ password (8–1024), confirm?, heightCm?, weightKg? }` → uses up the link, sets the password (ending any other session), signs in: 303 to `/`, or JSON `{ ok, next: '/' }` with the cookie. Height/weight (invites only) become `heightCm`, `baselineWeightKg` and `baselineDate`. 400 too short / not the same, 410 invalid link. |
| `GET /forgot-password` | The forgot-password page. |
| `POST /auth/forgot-password` | Form or JSON `{ identifier }` → always `{ ok: true, message }` (or the page), whether or not the account exists; an active account with an email gets a 30-minute reset link by email. 5 requests per 15 minutes per address (429), 3 emails per 15 minutes per name. |
| `POST /webhooks/nightmail` | Nightmail delivery events, signed with Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`, or the `svix-*` aliases). No cookie, no same-origin check. 404 without `RECOMP_NIGHTMAIL_WEBHOOK_SECRET`; 400 bad signature, timestamp more than 5 minutes off, or not JSON; else `{ ok: true, result: 'ok'\|'duplicate'\|'ignored' }`. `email.delivered`/`bounced`/`complained`/`failed`… set the status of the matching sent email. |
| `GET /`, `/food`, `/workouts`, `/workout/…`, `/body`, `/metrics`, `/photos`, `/mounjaro`, `/shopping`, `/pantry`, `/checkin`, `/settings`, `/admin`, `/today` | App shell (`static/app.js` + `static/app.css`), for client-side routing. The app asks `GET /api/me` who is signed in: `/admin` shows only for admins, `/mounjaro` goes to `/body` when Mounjaro is off. |
| `GET /static/*` (nested, e.g. `/static/js/views/today.js`), `/manifest.webmanifest`, `/sw.js` (scope `/`) | Static files, no auth. ETag revalidation (`no-cache`); `?v=<build>` URLs are immutable, and so is `/static/b/<build>/…`: the same files under the name of their build, so everything one of them imports is of that build too (another build than the running one answers `no-store`). |
| `GET /api/health` | `{ ok: true, build }` |
| `GET /download/recomp.apk` | Newest Android APK (session cookie; signed out → 302 `/login?next=…`); `Cache-Control: private, no-store`. `/download` redirects here; `/download/recomp-<version>.apk` for a fixed version. |
| `GET /.well-known/assetlinks.json` | Digital Asset Links for the Android app (public). |
| `GET /api/app` | `{ build, url, android: { version, bytes, updatedAt, url, latestUrl } \| null }` — use `android.latestUrl` for a "Get the Android app" link in Settings. |

## Your account

| | |
| --- | --- |
| `GET /api/me` | `Me = { id, username, email: string\|null, displayName, role: 'admin'\|'user', timeZone, features: { mounjaro: boolean } }`. Fetched by the app at start (never baked into the cached shell). |
| `POST /api/first-day` | The getting-started list of a new account (`firstDay` in the dashboard: `{ numbers, foods, meal, workout: boolean, start }`, null for the owner, after 30 days, when hidden or done). `{ hide: true }`, or `{ weightKg, targetWeightKg, proteinTarget?, kcalTarget?, heightCm?, bodyFatPct?, date? }`: saves the person's own targets with a range around each, the baseline, and the weight as that day's weigh-in → `{ firstDay, settings }`. |
| `PATCH /api/me` | `{ displayName?, email? (null clears), timeZone? (IANA) }` → `Me`. 409 when the email is used by another account. Role and Mounjaro can only be changed by an admin. |
| `POST /api/me/password` | `{ currentPassword, newPassword (8–1024) }` → `{ ok }` with a fresh cookie; every other session of the account ends. 400 wrong current password. |
| `GET /api/me/mcp-tokens` | `{ tokens: McpToken[], mcpUrl }` (active tokens, newest first). `McpToken = { id, label, createdAt, lastUsedAt: string\|null, revokedAt: null }` |
| `POST /api/me/mcp-tokens` | `{ label? (≤ 60, default "AI assistant") }` → 201 `McpToken & { token: "rcmp_…", mcpUrl }`. The token is shown only here; only its SHA-256 is stored. At most 20 active tokens. |
| `DELETE /api/me/mcp-tokens/:id` | Revoke one of your tokens (404 for anyone else's). |

## Account admin (admins only)

Session cookie of an admin; anyone else gets 403 `admins only`.

| | |
| --- | --- |
| `GET /api/admin/users` | `{ users: AdminUser[], mailConfigured }` |
| `POST /api/admin/users` | `{ username (2–32 letters, digits, . _ -; starts with a letter or digit), displayName?, email?, role? ('user'), mounjaroEnabled? (false), timeZone? (RECOMP_TZ), sendEmail? (true) }` → 201 `Link & { user: AdminUser }`. Creates the account's own database (neutral settings, the A/B workouts, no foods or supplements) and a 7-day invite link. 409 taken username or email. |
| `PATCH /api/admin/users/:id` | `{ displayName?, email?, role?, mounjaroEnabled?, active?, timeZone? }` → `AdminUser`. Disabling signs the account out at once. 400 when it would leave no active admin. |
| `POST /api/admin/users/:id/invite` | `{ purpose?: 'invite'\|'reset' (default: invite until a password is set, else reset), sendEmail? (true) }` → `Link`. Older links of the account stop working. 400 for a disabled account. |

```ts
type AdminUser = { id; username; email: string|null; displayName; role: 'admin'|'user'; mounjaroEnabled: boolean; timeZone; active: boolean;
                   createdAt; lastLoginAt: string|null; hasPassword: boolean;
                   pendingInvite: boolean /* no password yet */; inviteExpiresAt: string|null; invitePurpose: 'invite'|'reset'|null };
type Link = { inviteUrl: "<RECOMP_URL>/invite/<token>"; purpose: 'invite'|'reset'; expiresAt;
              mailSent: boolean; mailError: string|null /* e.g. 'no email address on this account' */; mailConfigured: boolean };
```

The link is always returned to copy, also when it was emailed. Without `RECOMP_NIGHTMAIL_KEY` "emailing" writes to
`<data>/outbox/` (`mailSent: true`, `mailConfigured: false`).

## Shared shapes

```ts
type Totals = { kcal: number; proteinG: number; carbsG: number; fatG: number; entries: number };
type Food = { id; name; category: 'meat_protein'|'dairy'|'produce'|'pantry'|'supplements'|'other'; servingLabel; servingGrams: number|null; barcode: string|null;
              kcal; proteinG; carbsG; fatG;            // per ONE serving
              useCount; lastUsedAt: string|null; isStaple: boolean; createdAt; updatedAt; score?: number /* library sort, 0–1 */ };
type FoodLog = { id; logDate; mealSlot: 'breakfast'|'lunch'|'dinner'|'snack'; foodId: number|null; savedMealId: number|null;
                 label; servings; kcal; proteinG; carbsG; fatG /* TOTALS for the entry */; createdAt };
type Nudge = { id: 'multi-day-under'|'late-day-low-intake'|'protein-gap'|'protein-hit'|'hydration'|'shot-window' /* Mounjaro on only */
                   |`supplement:${supplementId}:${slotId}` /* a slot not ticked after its reminder hour */;
               level: 'success'|'info'|'warn'|'alert'; title; message;
               suggestions?: { foodId; name; servingLabel; servings; kcal; proteinG }[] };   // one-tap: POST /api/food/log { foodId, servings }
type Combo = { kind: 'foods'|'saved_meal'; savedMealId?; scale?: 0.5|1;   // saved_meal: POST /api/saved-meals/:id/log { scale }
               items: { foodId: number|null; name; servingLabel; servings; kcal; proteinG; carbsG; fatG }[];
               kcal; proteinG; carbsG; fatG; proteinShortfallG; kcalOverBudget; fit: 'closes_gap'|'close'|'partial'; label };
type Progression = { readyToProgress: boolean; incrementKg; topWeightKg: number|null; suggestedWeightKg: number|null; workingSets; hint: string };
type WorkoutSet = { id; sessionId; templateExerciseId: number|null; exerciseName; setNumber; weightKg: number|null; reps: number|null;
                    isWarmup: boolean; completed: boolean; createdAt };
type BodyPoint = { date; weightKg: number|null; avg7: number|null; bodyFatPct: number|null; bodyFatEstimated: boolean;
                   leanMassKg: number|null; fatMassKg: number|null; waistCm: number|null };
type Range = '14d'|'30d'|'90d'|'all';
```

## Dashboard

`GET /api/dashboard?date=&range=30d&hour=18` →

```ts
{ date, hour: number|null,
  targets: { kcalMin, kcalTarget, kcalMax, proteinMin, proteinTarget, proteinMax, lowKcalThreshold, stepsGoal, stepsRangeMin, stepsRangeMax, workoutsPerWeek, hydrationGoalMl },
  today: { totals: Totals, remaining: { kcal, proteinG }, kcalStatus: 'under'|'in_range'|'over', proteinStatus: …,
           slots: { slot, totals: Totals, count }[] },
  metrics: DailyMetric,                                  // today's row (empty values if none)
  steps: { today: number|null, goal, rangeMin, rangeMax },
  supplements: { items: DaySupplement[] },               // the account's own items, each slot ticked or not (see Supplements)
  nudges: Nudge[],                                       // ordered: alerts first
  hydration: HydrationDay,                               // today's drinks (see Hydration)
  mounjaro: MounjaroStatus|null,                         // null while Mounjaro is off for the account
  workouts: { next: { templateId, code, name, exerciseCount }|null, activeSessionId: number|null,
              lastCompleted: { id, code, name, date }|null, week: { done, goal, weekStart } },
  body: { latest: { date, weightKg, avg7, bodyFatPct, bodyFatEstimated, leanMassKg, fatMassKg, waistCm, waistDate },
          baseline: { date, weightKg, bodyFatPct, waistCm, leanMassKg, fatMassKg },
          targets: { weight:   { current, baseline, target, min, max, toGo, progress /*0–1*/, inRange },
                     bodyFat:  { current, estimated, baseline, target, min, max, toGo, progress, inRange },
                     leanMass: { current, baseline, target, min, max, toGo, progress, inRange },
                     waist:    { currentCm, baselineCm, deltaCm, targetDeltaCm, minDeltaCm, maxDeltaCm, progress, inRange } },
          pace: WeightPace|null,                         // see Weekly check-in
          series: { range, from, to, points: BodyPoint[] } },
  quickAdd: { foodId, name, servingLabel, kcal, proteinG, servings }[],    // top high-protein foods for 1-tap add; kcal and proteinG per serving, servings: the usual amount
  quickMeals: { savedMealId, name, defaultSlot, items, kcal, proteinG }[] }   // favourite high-protein saved meals (≤4)
```

## Food

| | |
| --- | --- |
| `GET /api/food?date=` | `{ date, targets, totals, remaining: { kcal, proteinG }, week: { from, to, days: { date, kcal, proteinG, entries }[] (7), daysLogged, avgProteinG, avgKcal, proteinDays } (averages over logged days, without today), slots: { slot, entries: FoodLog[], totals }[], usual: UsualSlot[], library: (Food & { usualServings })[] (smart order), savedMeals: SavedMeal[], proteinGap: ProteinGap, yesterday: { date, totals } }`. `UsualSlot = { slot, foods: { foodId, name, servingLabel, servingGrams, servings, kcal, proteinG, times }[] (≤6), meals: { name, foodIds, items, savedMealId, fromDate, times, kcal, proteinG }[] (≤2) }`: what you usually eat in that slot over the last 60 days, at the amount you usually take (macros are for that amount; `times: 0` tops up from the library). A meal is logged again with its saved meal, or with `copy-day` from `fromDate`. |
| `GET /api/food/protein-gap?date=` | `ProteinGap = { date, totals, proteinTargetG, proteinRemainingG, kcalTarget, kcalRemaining, flexKcal: 150, combos: Combo[] (≤5) }` |
| `POST /api/food/log` | `{ date, mealSlot, foodId?, label?, servings=1, kcal?, proteinG?, carbsG?, fatG? (per serving), saveToLibrary=true, category?, servingLabel?, servingGrams?, barcode? }` → `FoodLog`. With `foodId` macros come from the food. Without it, the food is learned into the library by name. Bumps `useCount`/`lastUsedAt`. |
| `PATCH /api/food/log/:id` | `{ servings?, mealSlot?, date?, label?, kcal?/proteinG?/… (per serving) }` → `FoodLog` (servings alone rescales). |
| `DELETE /api/food/log/:id` | |
| `POST /api/food/copy-day` | `{ toDate, fromDate? (default day before), mealSlot? (only that slot), toMealSlot? }` → `{ copied, logs: FoodLog[] }` |
| `GET /api/foods?q=` | `{ foods: Food[] }` smart order (frequency + recency + protein density) |
| `POST /api/foods` | `{ name, category?, servingLabel?, servingGrams?, barcode? (8–14 digits), kcal, proteinG, carbsG, fatG, isStaple? }` → `Food` (unique name) |
| `GET /api/foods/starter` | `{ foods: { name, category, servingLabel, servingGrams, kcal, proteinG, carbsG, fatG, inLibrary }[] }`: common foods (typical values) to fill a new library with. |
| `POST /api/foods/starter` | `{ names: string[] }` → 201 `{ added: Food[] }`. Foods already in the library are left alone; an unknown name is a 400. |
| `GET /api/foods/barcode/:code` | EAN/UPC (8–14 digits, else 400) → `{ barcode, name, brand, servingLabel, servingGrams, kcal, proteinG, carbsG, fatG, source: 'library'\|'openfoodfacts', foodId? }`, per serving (or per 100 g with `servingGrams: 100`). A library food with that barcode first, else Open Food Facts, fetched by the server (6 s timeout). 404 unknown / no nutrition facts, 502 Open Food Facts unreachable. |
| `GET /api/foods/online?q=` | Products by name (2–80 characters, else 400) from Open Food Facts, fetched by the server → `{ products }`, at most 15, each as from `/api/foods/barcode/:code`. Products without usable nutrition facts are left out; one that is in your library comes back as that food (`source: 'library'`). 502 Open Food Facts unreachable. |
| `GET/PATCH/DELETE /api/foods/:id` | |
| `GET /api/saved-meals` | `{ savedMeals: SavedMeal[] }`, `SavedMeal = { id, name, defaultSlot, notes, portions, cookedG: number\|null, useCount, lastUsedAt, createdAt, items: { id, savedMealId, foodId, label, servings, kcal, proteinG, carbsG, fatG }[], totals }` |
| `POST /api/saved-meals` | `{ name, defaultSlot?, notes?, portions?, items: [{ foodId? , label?, servings, kcal?… (per serving) }] }` (with `portions` the items are for the whole dish; they are kept, and returned, for one portion) or `{ name, fromDate, mealSlot }` (save what was logged) → `SavedMeal` |
| `GET/PATCH/DELETE /api/saved-meals/:id` | PATCH: `{ name?, defaultSlot?, notes?, portions?, items? (replaces; for the whole dish when `portions` comes along, else for one portion), cookedG? (what the whole dish weighed) }` |
| `POST /api/saved-meals/:id/log` | `{ date, mealSlot? (default: its defaultSlot), scale? (portions, 0.02–24) }` → `{ logs: FoodLog[], totals }` |

## Workouts

| | |
| --- | --- |
| `GET /api/workouts?date=` | `{ templates: (Template & { exercises: (TemplateExercise & { previous, progression: Progression, readyToProgress, pr })[] })[], activeSession: SessionDetail|null, next, week: { done, goal, weekStart }, history: HistoryItem[], strength: { weeks: 12, from, lifts: { name, unit: 'kg'|'reps', points: { date, value }[], change: { from, to, pct }|null, best: { value, date }, newBest, sinceBest, lastSet: { weightKg, reps }|null }[] }, recentSets: { from, weeks, exercises: { name, sets }[] } }`. `strength`: per lift the best estimated 1RM of each workout (reps for bodyweight), the best of the last three workouts against the first three of the window, and `sinceBest`: workouts since the all-time best. `recentSets`: done working sets per exercise in the last 28 days (`weeks`: 4, or fewer when the first workout is more recent) |
| `GET /api/workouts/history?limit=20` | `{ history: (Session & { workingSets, volumeKg, cardioMin })[] }` |
| `POST /api/workouts/templates` | `{ code, name?, exercises?: [...] }` → Template with exercises |
| `PATCH /api/workouts/templates/:id` | `{ name?, code?, active?, sortOrder?, exerciseOrder?: number[] (all exercise ids, new order) }` |
| `DELETE /api/workouts/templates/:id` | |
| `POST /api/workouts/templates/:id/exercises` | `{ name, targetSets=3, repMin=8, repMax=12, restSeconds=90, notes?, videoUrl? (http(s) link, '' clears), howTo? (steps, one per line), incrementKg?, sortOrder? }` → TemplateExercise (with `videoEmbedUrl`: the in-app youtube-nocookie.com player for a YouTube link, else '') |
| `GET /api/workouts/exercises/history?name=&limit=30` | Strength trend of one exercise (by name, case-insensitive): `{ name, points: { date, sessionId, topWeightKg, bestE1rmKg, volumeKg, sets: { weightKg, reps }[] }[] (oldest first, the latest limit completed sessions; done working sets only), bestWeightKg, bestE1rmKg }`. e1RM is Epley: `weight × (1 + reps/30)`, a single = the weight. 400 without `name`. |
| `GET /api/workouts/exercises/names` | `{ exercises: { name, lastDate: string|null, sessions, inTemplate }[] }`: everything done in a completed workout (most recent first), then template exercises never done. |
| `PATCH /api/workouts/exercises/:id` | any of the above + `templateId` (move). Renaming = swapping the exercise (planned sets of a workout in progress follow, unless swapped to another exercise for that workout); an in-progress workout that uses this exercise's template or holds its sets follows the rename in its `exerciseOrder` too (one with neither, e.g. a free workout with an exercise that merely shares the old name, is not touched). |
| `DELETE /api/workouts/exercises/:id` | |
| `POST /api/workouts/sessions` | `{ date?, templateId? | templateCode? (default: suggested next), prefill=true, empty?: true (no template), notes? }` → **SessionDetail** (201). 409 `{ activeSessionId }` if one is in progress. With prefill, planned sets exist with `completed: false`, weight = suggested (progressed) weight, reps = last time's (or repMin after a weight increase). A workout started on the phone sends its own `sets: { templateExerciseId?, exerciseName, setNumber, weightKg, reps }[]` with `startedAt`, `templateCode` and `templateName` (optional `exerciseOrder?: string[]`, the phone's card order, kept when valid): it is never refused for another workout in progress or a deleted template, and the answer adds `setIds` in the same order. |
| `GET /api/workouts/sessions/:id` | SessionDetail |
| `PATCH /api/workouts/sessions/:id` | `{ notes?, sessionDate?, completed?: boolean, completedAt? (when it was finished, default now), keepIncomplete? }` → SessionDetail. Completing deletes planned sets that were never completed. |
| `DELETE /api/workouts/sessions/:id` | |
| `GET /api/workouts/exercises/known` | The same (at most 150) with `settings: { repMin, repMax, restSeconds } \| null` (null: in no template), `notes`, the video fields, `incrementKg`, `stepKg`, `previous` and `pr`, and `steps: { upperKg, lowerKg }` for a new one: what the phone keeps to swap or add an exercise without signal. |
| `POST /api/workouts/sessions/:id/swap-exercise` | "Machine busy", this workout only: `{ from, to, templateExerciseId? (the card's slot; leave out for an extra exercise), sets? ({ weightKg, reps }[], instead of the prefilled ones) }` → SessionDetail. The unfinished sets of `from` become `to`, prefilled from `to`'s own last session and progression (its template settings when it is in a template, else the slot's rep range); the card keeps its place and gets `swappedFrom`. The template is not changed; swapping back to the template's exercise undoes it. A slot with no planned sets gets them planned. If the workout has its own `exerciseOrder` it follows the swap (the new name takes the old one's place when no sets are left under it, else it is listed right after it). 400 same exercise, 404 nothing to swap, 409 completed workout. |
| `POST /api/workouts/sessions/:id/reorder-exercises` | Reorder the exercise cards of a workout in progress, this workout only: `{ order: string[] }` (1–100 exercise names; each a string, non-empty after trim, max 120 characters; repeats are kept) → SessionDetail. `order` matches the workout's exercises positionally by name (case-insensitive): each entry takes the first exercise not placed yet with that name, so exercises that share a name (e.g. two template exercises called "Row") can be ordered like any others, and entries that match no remaining exercise are ignored. `order` is stored as sent (trimmed) on the session (`session.exerciseOrder`): the listed exercises come first in that order, any not listed follow in their previous relative order, and each card's `sortOrder` is renumbered to its new index (0…n-1). The template is not changed. 400 invalid or empty order, 404 no such session, 409 completed workout. |
| `POST /api/workouts/sessions/:id/sets` | `{ templateExerciseId? | exerciseName, weightKg?, reps?, isWarmup?, completed=true, setNumber? (default next) }` → WorkoutSet |
| `PATCH /api/workouts/sets/:setId` | `{ weightKg?, reps?, isWarmup?, completed?, setNumber?, exerciseName? }` → WorkoutSet |
| `DELETE /api/workouts/sets/:setId` | Deleting the last set of an extra exercise (one not in the workout's template) while the workout is in progress also removes that exercise's name from `session.exerciseOrder`, so adding it again later puts it at the end. |
| `POST /api/workouts/sessions/:id/cardio` | `{ phase: 'warmup'|'post', modality: 'incline_treadmill'|'stationary_bike'|'other', durationMin? (5 warm-up / 15 post), speedKmh?, inclinePct?, resistance?, notes? }` → Cardio |
| `DELETE /api/workouts/cardio/:cardioId` | |

```ts
type SessionDetail = {
  session: { id, templateId, templateCode, templateName, sessionDate, startedAt, completedAt: string|null, notes, exerciseOrder: string[] },  // exerciseOrder: names in the workout's own order; [] = template order
  exercises: { id, templateExerciseId, name, targetSets, repMin, repMax, restSeconds, notes, videoUrl, videoEmbedUrl, howTo, incrementKg, sortOrder,
               sets: WorkoutSet[], previous: { sessionId, date, sets: WorkoutSet[] }|null (for a finished workout: the one before it), progression: Progression, readyToProgress,
               swappedFrom: string|null,   // the template exercise this one stands in for in this workout only
               pr: { bestWeightKg, bestE1rmKg } }[],  // bests from completed workouts before this one: a done working set above either is a PR
               // extra exercises logged by name (not in the template) come last with id 0, unless the session's exerciseOrder places them
  cardio: Cardio[],
  summary: { workingSets, volumeKg, cardioMin } };
```

## Biometrics, photos, Mounjaro

| | |
| --- | --- |
| `GET /api/metrics?range=90d&date=` | `{ range, from, to, points: BodyPoint[], entries: DailyMetric[] (newest first), supplementLogs: { [day]: DayBadge[] }, today: DailyMetric, status: { latest, baseline, targets } }` |
| `GET /api/progress?range=all&date=` | What changed since the start in Settings (`all`) or in the range: `{ range, from, to, weight, waist: { from, to: { date, value }, change, points }\|null, composition: { from, to: BodyMeasure, fatKg, leanKg, fromSettings, points }\|null, measured, status, tape: { part, last: { date, value }, points, change: { from, cm }\|null }[], months: { month, weightKg, weightChangeKg, waistCm, bodyFatPct, stepsAvg, kcalAvg, proteinAvg, workouts }[] (newest first) }`. `composition` counts only days with a measured body fat %, at that week's average weight: `BodyMeasure = { date, weightKg, bodyFatPct, fatMassKg, leanMassKg }` |
| `GET /api/metrics/:date` | DailyMetric (empty values if none) |
| `GET/PUT /api/measurements/:date` | Tape measurements in cm: `{ date, values: { waist, neck, shoulders, chest, upperArm, hips, thigh, calf } (null: not measured), last: { [part]: { date, value }\|null } (before this day) }`. PUT takes any of the values (null takes one away); `waist` is the `waistCm` of `/api/metrics/:date`. |
| `PUT` (or `PATCH`) `/api/metrics/:date` | Partial upsert: `{ weightKg?, waistCm?, bodyFatPct?, steps?, notes? }` (null clears) → DailyMetric. Supplement ticks are `PUT /api/supplements/log`; the old `creatineAm`… keys are ignored. |
| `DELETE /api/metrics/:date` | |
| `GET /api/wearable?days=30&date=` | Synced Fitbit Air / Google Health daily metrics (`sleepMinutes`, stages, `restingHr`, `hrvMs`, `spo2Pct`, `activeZoneMin`, `caloriesKcal`, `steps`) + averages over the range. |
| `GET /api/google-health` | Connection status (`configured`, `connected`, `callbackUrl`, `lastSyncAt`, `lastSyncError`, `lastSyncSummary`, `syncWeight`, `scopes`). |
| `GET /api/google-health/connect` | Starts Google Health OAuth 2.0 + PKCE flow (302 to Google). |
| `GET /api/google-health/callback` | OAuth callback, exchanges code, runs initial 14-day sync, redirects to `/settings#google-health`. |
| `PATCH /api/google-health` | `{ syncWeight: boolean }`: optionally fill empty `daily_metrics.weightKg` days from Google Health. |
| `POST /api/google-health/sync` | `{ days?: 1–90 }` (default 7): pulls Fitbit Air / Google Health data and updates `wearable_daily` + `daily_metrics.steps`. |
| `POST /api/google-health/disconnect` | Revokes the token with Google and removes it locally (keeps synced history). |
| `GET /api/photos` | `{ photos: { id, logDate, filename, mimeType, pose, notes, createdAt, url, previewUrl }[] }`. `previewUrl`: a small JPEG of the photo (≤ 640 px), `null` when there is none yet |
| `POST /api/photos` | multipart (`file`, `date`, `pose`, `notes`, optional `preview`: a small JPEG ≤ 400 kB) or JSON `{ date, pose: 'front'|'side'|'back'|'other', notes?, data: base64 or data: URL }`. JPEG/PNG/WebP, ≤ 10 MB. → Photo |
| `GET /api/photos/:id/file` | the image; use `url` from the list as `<img src>` (it carries `?v=`, different for every photo in every account). `Cache-Control: private, no-cache` with an `ETag`: the browser asks before showing its copy (304 when unchanged), so nothing shows after signing out or in another account. Photos are stored per account; another account's photo id is 404. |
| `PUT /api/photos/:id/preview` | `{ version (the `v` of its `url`), data: base64 or data: URL }`: a small JPEG for a photo that has none. 409 when it was made from another photo. → Photo |
| `PATCH /api/photos/:id` | `{ pose?, notes?, date? }` |
| `DELETE /api/photos/:id` | removes the files too |
| `GET /api/mounjaro?date=` | `{ status: MounjaroStatus, logs: Shot[] (newest first), correlation: { day: 0–6, label: 'Day 0', days, avgKcal, avgProteinG }[] }` |
| `POST /api/mounjaro` | `{ injectedAt (day), doseMg, site?, appetiteScore? 1–5, sideEffectScore? 1–5, notes? }` → Shot |
| `PATCH/DELETE /api/mounjaro/:id` | |

`DailyMetric = { logDate, weightKg, waistCm, bodyFatPct, steps, notes, updatedAt }`
`MounjaroStatus = { daysSinceLastShot: number|null (0 = shot day), dayLabel: 'Day 3'|null, lastShot: Shot|null, nextShotDue: day|null, totalShots }`

Mounjaro is a per-account feature an admin switches on (off for new accounts). While it is off, all four
`/api/mounjaro*` routes answer **403** `{ "error": "Mounjaro tracking is not enabled for this account." }`; shots
already logged are kept and come back when it is switched on again.

## Supplements & medications

Each account sets up its own list (Settings → Supplements & Medications; new accounts start empty). An item has a
dose and one or more daily **slots** (`daily` → "Daily", `am_pm` → "AM" + "PM", `custom` → your own labels, at most
8), each with an optional reminder hour (a `supplement:<id>:<slot>` nudge from that hour while unticked). A tick
stores the name and dose of that moment, so editing an item never rewrites history. Removing an item **archives**
it: its history stays, and a past day still shows what was taken on it.

| | |
| --- | --- |
| `GET /api/supplements[?archived=1]` | `{ items: Supplement[] (active; with archived=1 archived ones too), presets: Preset[] }` |
| `POST /api/supplements` | `{ name (≤ 80), kind? ('supplement'\|'medication'), doseAmount?, doseUnit? (g, mg, µg, IU, ml, tablet, …), schedule? ('daily'), slots? ([{ label, remindAfterHour? }]; implies 'custom'), remindAfterHour? (0–23, for daily/am_pm), notes? }` → 201 Supplement |
| `PATCH /api/supplements/:id` | any of the above + `sortOrder`. `slots` sets the slots exactly (matched by `id`, else label; retired slots with history are kept inactive); a new `schedule` alone uses its default slots; `remindAfterHour` alone sets it on every slot. → Supplement |
| `POST /api/supplements/:id/archive` | off the daily list, history kept → Supplement |
| `POST /api/supplements/:id/restore` | back on the list → Supplement |
| `GET /api/supplements/day?date=` | `{ date, items: DaySupplement[] }`: active items plus archived ones ticked that day |
| `PUT /api/supplements/log` | `{ date?, supplementId, slotId? (needed when the item has several slots), taken? (default true; false unticks) }` → `{ date, item: DaySupplement, items: DaySupplement[] }`. Idempotent. |
| `GET /api/reminders[?endpoint=]` | Notifications: `{ publicKey (VAPID, for PushManager.subscribe), on (whether that endpoint is this account's), devices, planned: [{ what, hour }], shotHour? (only with Mounjaro on; null: no reminder), proteinHour, proteinMin }` |
| `PATCH /api/reminders` | `{ shotHour?, proteinHour?: 0–23 \| null }` → both: from which hour shot day is announced (403 with Mounjaro off), and a day still under `proteinMin` (not for someone who logged no food for three days). |
| `POST /api/reminders/on` · `/off` | `{ endpoint }` (of the PushSubscription; only the known push services) → `{ devices }`. An endpoint belongs to one account: the last that switched it on. |
| `POST /api/reminders/test` | `{ endpoint }` → `{ sent }` |
| `POST /api/reminders/due` | `{ endpoint }`, asked by the service worker when a push wakes it → `{ date, reminders: [{ tag, title, body, url, slots: [{ supplementId, slotId }] }] }`. 409 when that phone is not this account's. |

```ts
type Supplement = { id; name; kind: 'supplement'|'medication'; doseAmount: number|null; doseUnit: string|null; dose: string|null /* "5 g" */;
                    schedule: 'daily'|'am_pm'|'custom'; notes; sortOrder; active: boolean; archivedAt: string|null; legacyKey: string|null;
                    createdAt; updatedAt; slots: { id; label; remindAfterHour: number|null; sortOrder; active }[] };
type DaySupplement = { id; name; kind; doseAmount; doseUnit; dose; schedule; notes; active; code: string /* "C", "Mg", "D3" */;
                       slots: { id; label; remindAfterHour; taken: boolean; takenAt: string|null }[] };
type DayBadge = { supplementId; name; code; kind; count /* slots ticked */; slots: string[] };
type Preset = { key; name; kind; doseAmount; doseUnit; schedule; remindAfterHour };   // creatine, magnesium, vitamin_d3, omega_3, multivitamin, electrolytes
```

## Hydration

| | |
| --- | --- |
| `GET /api/hydration?date=` | `HydrationDay & { quick: { drinkType, label, amountMl }[] (four one-tap drinks: what was logged most in the 30 days before; also in the dashboard's hydration), week: { from, to (the 7 days before), days: { date, totalMl }[], daysLogged, avgMl: number\|null (over the days logged), daysAtGoal }, drinkTypes: { type, label, presets: ml[] }[] }` |
| `POST /api/hydration` | `{ date?, drinkType, amountMl (1–3000, whole), label? (≤ 60) }` → Drink (201) |
| `DELETE /api/hydration/:id` | (Undo) |

`drinkType = 'water'|'coffee'|'coke_zero'|'tea'|'sparkling_water'|'electrolytes'|'other'`
`Drink = { id, logDate, drinkType, label, amountMl, createdAt }`
`HydrationDay = { date, totalMl, goalMl, progress (0–1, capped), remainingMl, byType: { drinkType, label, totalMl, count }[], entries: Drink[] (oldest first) }`

The `hydration` nudge (info) shows from 16:00 under half the goal, and (with Mounjaro on) on shot day 0–2 already from 12:00 under a third.

## Shopping

| | |
| --- | --- |
| `GET /api/shopping` | `{ items: Item[], groups: { category, label, items }[], remaining, aisles }`; `aisles` = name (lower case) → category, from your library and pantry; `Item = { id, name, category: 'meat_protein'|'dairy'|'produce'|'pantry'|'supplements', quantity, checked, sourceFoodId, isDefaultStaple, sortOrder, createdAt }` |
| `POST /api/shopping` | `{ name, category?, quantity? }` → Item (an existing item with that name is reused and unchecked) |
| `PATCH /api/shopping/:id` | `{ name?, category?, quantity?, checked?, sortOrder? }` |
| `DELETE /api/shopping/:id` | |
| `POST /api/shopping/clear-checked` | `{ removed }` |
| `POST /api/shopping/generate` | `{ source | sources: ('staples'|'frequent'|'saved_meals')[], savedMealIds?, limit?, skipAtHome? }` → `{ added, addedItems, items, groups, remaining }`; with `skipAtHome` what is in the pantry is left out and named in `atHome` |
| `POST /api/shopping/put-away` | `{ items: { id, keep?, count?, size?, location?, expiresOn? }[] }` (ids from the list, 1–100, all or nothing) → `{ added, merged, removed }`. Each goes off the list and, unless `keep` is false, into the pantry |
| `GET /api/pantry` | `{ items: PantryItem[], groups: { location, label, items }[], useSoon, total }`, soonest to expire first; `PantryItem = { id, name, category, location: 'fridge'|'freezer'|'cupboard', count, size, boughtOn, expiresOn, createdAt, daysLeft, status: 'expired'|'use_soon'|'ok'|'no_date' }` |
| `POST /api/pantry` | `{ name, count?, size?, location?, category?, boughtOn?, expiresOn? }` → PantryItem, or `{ items: [...] }` (1–100, all or nothing) → `{ items, added, merged }`. The same name + size + location tops up the existing item. |
| `PATCH /api/pantry/:id` | any of `{ name, count, size, location, category, boughtOn, expiresOn }` (`expiresOn: null` clears) |
| `POST /api/pantry/:id/use` | `{ amount?, addToShoppingList? }` → `{ item \| null, usedUp, removed, shoppingItem }`; the last one removes the item |
| `DELETE /api/pantry/:id` | |
| `POST /api/pantry/clear-expired` | `{ removed }` |

## Check-in, settings, export

| | |
| --- | --- |
| `GET /api/checkin?date=` | `{ date, current: Window, previous: Window, deltas: { avgWeightKg, avgKcal, avgProteinG, avgSteps, workouts, waistCm, waistVsBaselineCm }, highlights: string[], weeks: Window[] (8, oldest first: the newest, or those around an older `date`), pace: WeightPace\|null, energy: EnergyUse\|null }`. Food and steps of a day that isn't over (today) stay out of the averages. `WeightPace = { kgPerWeek, days, weighIns, toGoKg, weeksToGo\|null }`: a line through the weigh-ins of the last four weeks (null under 5 weigh-ins or 2 weeks), `toGoKg` to the nearest edge of the target range; `EnergyUse = { kcal, margin, avgKcal, kgPerWeek, daysLogged, weighIns, halfDays }`: the calories used a day over the last four weeks, from the food log and the weigh-ins (7,700 kcal a kilo; `halfDays`: days under half of a usual day, left out). Null under 14 logged days, with too many days missing, or when the margin would be over 500 kcal; `Window = { from, to, avgWeightKg, weighIns, avgKcal, avgProteinG, daysLogged, proteinFloorDays, workouts, workoutGoal, avgSteps, stepDays, latestWaistCm }` |
| `GET /api/settings` | Settings (below) |
| `PATCH /api/settings` | any subset; validated, all-or-nothing |
| `GET /api/export?format=json` | download of your own account's data: `{ app, build, exportedAt, tables: { <table>: rows[] } }` (raw snake_case rows; includes `supplements`, `supplement_slots`, `supplement_logs`) |
| `GET /api/export?format=csv[&table=food_logs]` | one table, or every table under `# table` lines |

Settings: `heightCm, baselineDate, baselineWeightKg, baselineBodyFatPct, baselineWaistCm, kcalMin, kcalTarget,
kcalMax, proteinMin, proteinTarget, proteinMax, lowKcalThreshold, targetWeightKg/Min/Max, targetBodyFatPct,
targetBodyFatMin/Max, targetLeanMassKg/Min/Max, targetWaistDeltaCm, targetWaistDeltaMin/Max, stepsGoal,
stepsRangeMin/Max, workoutsPerWeek, progressionUpperKg, progressionLowerKg, hydrationGoalMl (500–10000 ml), updatedAt`.
Supplements are no longer settings (see Supplements & medications); Mounjaro is not a setting either (an admin
switches it per account), so `PATCH /api/settings` ignores `mounjaroEnabled`. New accounts start from neutral
values, not the owner's.
