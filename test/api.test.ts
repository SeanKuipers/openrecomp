import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { client, login, startServer, TEST_ORIGIN, testEnv, type Server } from './helpers.ts';

const dataDir = testEnv();
const { addDays } = await import('../src/time.ts');
const { videoEmbedUrl } = await import('../src/workouts.ts');
const { normalizeBarcode, parseOffProduct } = await import('../src/food.ts');
const { config } = await import('../src/config.ts');

let srv: Server;
let call: ReturnType<typeof client>;
let cookie = '';
before(async () => {
  srv = await startServer();
  cookie = await login(srv.base, 'dev'); // dev mode: no APP_PASSWORD_HASH → password "dev"
  call = client(srv.base, cookie);
});
after(() => srv.close());

const TODAY = '2026-12-13';
const YESTERDAY = addDays(TODAY, -1);

test('seeded settings and templates; empty food library, shopping list and logs', async () => {
  const s = (await call('GET', '/api/settings')).data;
  assert.equal(s.heightCm, 175);
  assert.equal(s.baselineWeightKg, 80);
  assert.equal(s.baselineBodyFatPct, 25);
  assert.deepEqual([s.kcalMin, s.kcalTarget, s.kcalMax], [1800, 2000, 2200]);
  assert.deepEqual([s.proteinMin, s.proteinTarget, s.proteinMax], [110, 130, 150]);
  assert.equal(s.lowKcalThreshold, 1500);
  assert.deepEqual([s.targetWeightKg, s.targetWeightMin, s.targetWeightMax], [75, 73, 77]);
  assert.deepEqual([s.targetBodyFatPct, s.targetBodyFatMin, s.targetBodyFatMax], [20, 18, 22]);
  assert.deepEqual([s.targetLeanMassKg, s.targetLeanMassMin, s.targetLeanMassMax], [60, 58, 62]);
  assert.deepEqual([s.targetWaistDeltaCm, s.targetWaistDeltaMin, s.targetWaistDeltaMax], [-5, -7, -3]);
  assert.equal(s.stepsGoal, 7000);
  for (const legacy of ['creatineMode', 'magnesiumMg', 'electrolytesEnabled', 'vitaminD3Enabled']) assert.ok(!(legacy in s), `${legacy} is no longer a setting`);
  // A new database starts with no supplements (they are set up by the user), with presets to pick from.
  const supps = (await call('GET', '/api/supplements')).data;
  assert.deepEqual(supps.items, []);
  assert.deepEqual(supps.presets.map((p: any) => p.name), ['Creatine', 'Magnesium', 'Vitamin D3', 'Omega-3', 'Multivitamin', 'Electrolytes']);
  assert.equal(s.hydrationGoalMl, 2500);

  // No starter foods: the user builds the library. "Default staples" has nothing to add until they star some.
  assert.deepEqual((await call('GET', '/api/foods')).data.foods, []);
  assert.deepEqual((await call('GET', '/api/shopping')).data.items, []);
  assert.equal((await call('POST', '/api/shopping/generate', { source: 'staples' })).data.added, 0);

  const w = (await call('GET', `/api/workouts?date=${TODAY}`)).data;
  assert.deepEqual(w.templates.map((t: any) => t.code), ['A', 'B']);
  assert.deepEqual(w.templates.map((t: any) => t.name), ['Full Body A', 'Full Body B']);
  assert.deepEqual(
    w.templates[0].exercises.map((e: any) => [e.name, e.targetSets, e.repMin, e.repMax, e.restSeconds]),
    [
      ['Hack Squat', 3, 6, 10, 150],
      ['Machine Chest Press', 3, 8, 12, 90],
      ['Lat Pulldown', 3, 8, 12, 90],
      ['LifeFitness Leg Curl', 3, 10, 12, 75],
      ['Dumbbell Lateral Raise', 3, 12, 15, 60],
      ['Cable Tricep Pushdown', 2, 10, 15, 60],
    ],
  );
  assert.deepEqual(
    w.templates[1].exercises.map((e: any) => e.name),
    ['Plate Loaded Leg Press', 'Dumbbell Romanian Deadlift', 'Seated Cable Row Small Grip', 'Dumbbell Seated Shoulder Press', 'Machine Fly', 'LifeFitness Bicep Curl'],
  );
  for (const e of w.templates.flatMap((t: any) => t.exercises)) {
    assert.match(e.videoUrl, /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/, `${e.name} has a video`);
    assert.equal(e.videoEmbedUrl, `https://www.youtube-nocookie.com/embed/${new URL(e.videoUrl).searchParams.get('v')}`, `${e.name} plays in the app`);
    assert.ok(e.howTo.split('\n').length >= 4, `${e.name} has how-to steps`);
  }
  assert.equal(w.templates[0].exercises[4].incrementKg, 2, 'dumbbells go up 2 kg');
  assert.equal(w.next.code, 'A');
  assert.equal(w.activeSession, null);
  assert.deepEqual(w.history, []);

  const food = (await call('GET', `/api/food?date=${TODAY}`)).data;
  assert.equal(food.totals.entries, 0);
  assert.equal((await call('GET', '/api/mounjaro')).data.logs.length, 0);
  assert.equal((await call('GET', '/api/metrics')).data.entries.length, 0);
});

test('settings: patch, validation', async () => {
  const r = await call('PATCH', '/api/settings', { baselineWaistCm: 120, baselineDate: '2026-12-01', creatineMode: 'split_2x5g', magnesiumMg: 350 });
  assert.equal(r.status, 200);
  assert.equal(r.data.baselineWaistCm, 120);
  assert.ok(!('creatineMode' in r.data), 'old supplement keys are ignored, never stored as settings');
  assert.equal((await call('PATCH', '/api/settings', { proteinTarget: 'abc' })).status, 400);
  assert.equal((await call('PATCH', '/api/settings', { kcalMin: 3000, kcalMax: 2000 })).status, 400);
  const s = (await call('GET', '/api/settings')).data;
  assert.equal(s.kcalMin, 1800, 'a refused patch changes nothing');
});

test('settings: hydration goal is a whole number between 500 and 10000 ml', async () => {
  assert.equal((await call('PATCH', '/api/settings', { hydrationGoalMl: 3000 })).data.hydrationGoalMl, 3000);
  for (const bad of [499, 10_001, 2500.5, 'lots']) assert.equal((await call('PATCH', '/api/settings', { hydrationGoalMl: bad })).status, 400, String(bad));
  assert.equal((await call('GET', '/api/settings')).data.hydrationGoalMl, 3000);
  await call('PATCH', '/api/settings', { hydrationGoalMl: 2500 });
});

let chickenId = 0;
let shakeLogId = 0;

test('build a food library (the foods the later tests use)', async () => {
  const mine = [
    { name: 'Chicken Breast', category: 'meat_protein', servingLabel: '150 g raw', servingGrams: 150, kcal: 165, proteinG: 34.5, carbsG: 0, fatG: 2.5, isStaple: true },
    { name: 'Whey Protein Isolate', category: 'supplements', servingLabel: '1 scoop (30 g)', servingGrams: 30, kcal: 112, proteinG: 27, carbsG: 1, fatG: 0.3, isStaple: true },
    { name: 'Skyr (plain)', category: 'dairy', servingLabel: '200 g', servingGrams: 200, kcal: 126, proteinG: 22, carbsG: 8, fatG: 0.4, isStaple: true },
  ];
  for (const f of mine) assert.equal((await call('POST', '/api/foods', f)).status, 201, f.name);
  const foods = (await call('GET', '/api/foods')).data.foods;
  assert.deepEqual(foods.map((f: any) => f.name).sort(), mine.map((f) => f.name).sort());
  assert.ok(foods.every((f: any) => f.useCount === 0 && f.isStaple));
});

test('food logging: library food, new food learned, edit, delete', async () => {
  const foods = (await call('GET', '/api/foods?q=chicken')).data.foods;
  chickenId = foods.find((f: any) => f.name === 'Chicken Breast').id;

  const a = await call('POST', '/api/food/log', { date: YESTERDAY, mealSlot: 'lunch', foodId: chickenId, servings: 2 });
  assert.equal(a.status, 201);
  assert.equal(a.data.label, 'Chicken Breast');
  assert.equal(a.data.kcal, 330);
  assert.equal(a.data.proteinG, 69);

  // A new food: per-serving macros, learned into the library.
  const b = await call('POST', '/api/food/log', { date: YESTERDAY, mealSlot: 'breakfast', label: 'Protein Pancakes', kcal: 350, proteinG: 30, carbsG: 40, fatG: 6, servings: 1, category: 'pantry' });
  assert.equal(b.status, 201);
  assert.ok(b.data.foodId > 0);
  const learned = (await call('GET', `/api/foods/${b.data.foodId}`)).data;
  assert.equal(learned.name, 'Protein Pancakes');
  assert.equal(learned.proteinG, 30);
  assert.equal(learned.useCount, 1);
  assert.ok(learned.lastUsedAt);

  // Logging the same name again reuses the food (case-insensitive) and counts it.
  const c = await call('POST', '/api/food/log', { date: YESTERDAY, mealSlot: 'snack', label: 'protein pancakes', kcal: 350, proteinG: 30 });
  assert.equal(c.data.foodId, b.data.foodId);
  assert.equal((await call('GET', `/api/foods/${b.data.foodId}`)).data.useCount, 2);

  // saveToLibrary: false → a one-off entry.
  const d = await call('POST', '/api/food/log', { date: YESTERDAY, mealSlot: 'dinner', label: 'Restaurant curry', kcal: 900, proteinG: 45, saveToLibrary: false });
  assert.equal(d.data.foodId, null);
  assert.ok(!(await call('GET', '/api/foods?q=curry')).data.foods.length);

  const chicken = (await call('GET', `/api/foods/${chickenId}`)).data;
  assert.equal(chicken.useCount, 1);

  // Edit: servings rescale totals.
  const e = await call('PATCH', `/api/food/log/${a.data.id}`, { servings: 1 });
  assert.equal(e.data.kcal, 165);
  assert.equal(e.data.proteinG, 34.5);
  const f = await call('PATCH', `/api/food/log/${a.data.id}`, { mealSlot: 'dinner', proteinG: 35 });
  assert.equal(f.data.mealSlot, 'dinner');
  assert.equal(f.data.proteinG, 35);

  assert.equal((await call('DELETE', `/api/food/log/${c.data.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/food/log/${c.data.id}`)).status, 404);

  // Validation.
  assert.equal((await call('POST', '/api/food/log', { date: 'yesterday', label: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/food/log', { date: TODAY, mealSlot: 'brunch', label: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/food/log', { date: TODAY })).status, 400);
  assert.equal((await call('POST', '/api/food/log', { date: TODAY, foodId: 99999 })).status, 404);
  assert.equal((await call('POST', '/api/food/log', { date: TODAY, label: 'x', kcal: -5 })).status, 400);

  const day = (await call('GET', `/api/food?date=${YESTERDAY}`)).data;
  assert.equal(day.totals.entries, 3);
  assert.equal(day.totals.kcal, 165 + 350 + 900);
  assert.equal(day.slots.length, 4);
  assert.equal(day.slots.find((s: any) => s.slot === 'dinner').entries.length, 2);
  // Smart library: what you just ate comes first (never-used staples after).
  assert.deepEqual(day.library.slice(0, 2).map((f: any) => f.name).sort(), ['Chicken Breast', 'Protein Pancakes']);
  assert.ok(day.library[0].score >= day.library[2].score);
});

test('copy yesterday (all, or one slot)', async () => {
  const all = await call('POST', '/api/food/copy-day', { fromDate: YESTERDAY, toDate: TODAY });
  assert.equal(all.status, 201);
  assert.equal(all.data.copied, 3);
  assert.ok(all.data.logs.every((l: any) => l.logDate === TODAY));
  const t = (await call('GET', `/api/food?date=${TODAY}`)).data;
  assert.equal(t.totals.kcal, 165 + 350 + 900);

  // Default fromDate is the day before; one slot only.
  const one = await call('POST', '/api/food/copy-day', { toDate: TODAY, mealSlot: 'breakfast' });
  assert.equal(one.data.copied, 1);
  assert.equal((await call('POST', '/api/food/copy-day', { fromDate: TODAY, toDate: TODAY })).status, 400);

  // Clean up today for the next tests.
  for (const l of (await call('GET', `/api/food?date=${TODAY}`)).data.slots.flatMap((s: any) => s.entries)) await call('DELETE', `/api/food/log/${l.id}`);
  assert.equal((await call('GET', `/api/food?date=${TODAY}`)).data.totals.entries, 0);
});

test('food library CRUD', async () => {
  const c = await call('POST', '/api/foods', { name: 'Biltong', category: 'meat_protein', servingLabel: '50 g', servingGrams: 50, kcal: 125, proteinG: 27, carbsG: 1, fatG: 2, isStaple: true });
  assert.equal(c.status, 201);
  assert.equal(c.data.isStaple, true);
  assert.equal((await call('POST', '/api/foods', { name: 'biltong' })).status, 400, 'duplicate name');
  const u = await call('PATCH', `/api/foods/${c.data.id}`, { proteinG: 28, isStaple: false });
  assert.equal(u.data.proteinG, 28);
  assert.equal(u.data.isStaple, false);
  assert.equal((await call('PATCH', `/api/foods/${c.data.id}`, { category: 'candy' })).status, 400);
  assert.equal((await call('DELETE', `/api/foods/${c.data.id}`)).status, 200);
  assert.equal((await call('GET', `/api/foods/${c.data.id}`)).status, 404);
  assert.equal((await call('GET', '/api/foods/abc')).status, 404);
});

test('saved meals: create from items or a logged slot, log in one tap', async () => {
  const whey = (await call('GET', '/api/foods?q=whey')).data.foods[0];
  const skyr = (await call('GET', '/api/foods?q=skyr')).data.foods[0];
  const m = await call('POST', '/api/saved-meals', {
    name: 'Shake + skyr',
    defaultSlot: 'breakfast',
    items: [
      { foodId: whey.id, servings: 1 },
      { foodId: skyr.id, servings: 1.5 },
    ],
  });
  assert.equal(m.status, 201);
  assert.equal(m.data.items.length, 2);
  assert.equal(m.data.totals.proteinG, 27 + 33);

  const fromSlot = await call('POST', '/api/saved-meals', { name: 'Yesterday dinner', fromDate: YESTERDAY, mealSlot: 'dinner' });
  assert.equal(fromSlot.status, 201);
  assert.equal(fromSlot.data.defaultSlot, 'dinner');
  assert.equal(fromSlot.data.items.length, 2);
  assert.equal((await call('POST', '/api/saved-meals', { name: 'Nothing', fromDate: TODAY, mealSlot: 'lunch' })).status, 400);

  const logged = await call('POST', `/api/saved-meals/${m.data.id}/log`, { date: TODAY });
  assert.equal(logged.status, 201);
  assert.equal(logged.data.logs.length, 2);
  assert.ok(logged.data.logs.every((l: any) => l.mealSlot === 'breakfast' && l.savedMealId === m.data.id));
  assert.equal(logged.data.totals.proteinG, 60);
  shakeLogId = logged.data.logs[0].id;

  const list = (await call('GET', '/api/saved-meals')).data.savedMeals;
  assert.equal(list[0].id, m.data.id, 'most used first');
  assert.equal(list[0].useCount, 1);

  const renamed = await call('PATCH', `/api/saved-meals/${fromSlot.data.id}`, { name: 'Curry night' });
  assert.equal(renamed.data.name, 'Curry night');
  assert.equal((await call('DELETE', `/api/saved-meals/${fromSlot.data.id}`)).status, 200);
  assert.equal((await call('GET', `/api/saved-meals/${fromSlot.data.id}`)).status, 404);
});

test('protein gap endpoint and food page', async () => {
  const g = (await call('GET', `/api/food/protein-gap?date=${TODAY}`)).data;
  assert.equal(g.totals.proteinG, 60);
  assert.equal(g.proteinRemainingG, 70);
  assert.equal(g.kcalRemaining, 2000 - g.totals.kcal);
  assert.ok(g.combos.length >= 3 && g.combos.length <= 5);
  assert.ok(g.combos[0].items.length >= 1);
  const page = (await call('GET', `/api/food?date=${TODAY}`)).data;
  assert.equal(page.proteinGap.proteinRemainingG, 70);
  assert.equal(page.remaining.proteinG, 70);
  assert.equal(page.yesterday.date, YESTERDAY);
  assert.equal(page.savedMeals.length, 1);
  assert.equal(shakeLogId > 0, true);
  // Saved meals are suggestions too: every combo says what to log.
  for (const c of g.combos) {
    assert.ok(c.kind === 'foods' || c.kind === 'saved_meal', c.kind);
    if (c.kind === 'saved_meal') assert.ok(c.savedMealId > 0 && [0.5, 1].includes(c.scale));
  }
});

test('usual foods: per slot, at the usual amount, with the plates that come back', async () => {
  const day0 = '2025-06-20'; // away from the days the other tests use
  const on = (n: number) => addDays(day0, -n);
  const mk = async (name: string, servingGrams: number | null, kcal: number, proteinG: number) => (await call('POST', '/api/foods', { name, servingLabel: '1 portion', servingGrams, kcal, proteinG })).data.id as number;
  const [turkey, quinoa, kefir] = [await mk('Usual turkey', 100, 110, 24), await mk('Usual quinoa', 180, 220, 8), await mk('Usual kefir', null, 90, 6)];
  const log = (n: number, mealSlot: string, foodId: number, servings = 1) => call('POST', '/api/food/log', { date: on(n), mealSlot, foodId, servings });
  const page = async (date = day0) => (await call('GET', `/api/food?date=${date}`)).data;
  const slotOf = (p: any, slot: string) => p.usual.find((u: any) => u.slot === slot);

  // Long ago 1 portion of turkey, lately 1.5; quinoa with it on three evenings.
  for (const n of [50, 49]) await log(n, 'dinner', turkey, 1);
  for (const n of [9, 6]) { await log(n, 'dinner', turkey, 1.5); await log(n, 'dinner', quinoa); }
  for (const n of [5, 4]) await log(n, 'breakfast', kefir, 2);
  await log(70, 'dinner', kefir); // too long ago to count
  let dinner = slotOf(await page(), 'dinner');
  assert.deepEqual(dinner.foods.slice(0, 2).map((f: any) => [f.name, f.servings, f.times, f.kcal, f.proteinG]), [['Usual turkey', 1.5, 4, 165, 36], ['Usual quinoa', 1, 2, 220, 8]]);
  assert.equal(dinner.foods.length, 6, 'topped up from the library');
  assert.ok(dinner.foods.slice(2).every((f: any) => f.times === 0));
  assert.deepEqual(dinner.meals, [], 'twice is not a habit yet');

  await log(2, 'dinner', quinoa, 2);
  await log(2, 'dinner', turkey, 1.5);
  let p = await page();
  dinner = slotOf(p, 'dinner');
  assert.deepEqual(dinner.meals[0].entries.map((e: any) => [e.foodId, e.servings]), [[quinoa, 2], [turkey, 1.5]]);
  assert.deepEqual(dinner.meals.map(({ entries: _e, ...m }: any) => m), [{ name: 'Usual quinoa + Usual turkey', foodIds: [turkey, quinoa], items: 2, savedMealId: null, fromDate: on(2), times: 3, kcal: 605, proteinG: 52 }]);
  assert.equal(slotOf(p, 'breakfast').foods[0].name, 'Usual kefir');
  assert.equal(slotOf(p, 'lunch').foods.every((f: any) => f.times === 0), true);
  assert.equal(p.library.find((f: any) => f.id === kefir).usualServings, 2);
  assert.equal(slotOf(await page(on(8)), 'dinner').meals.length, 0, 'an earlier day only knows what came before it');

  // A plate with a one-off entry can't be repeated, and a saved meal goes by its own name.
  await log(1, 'dinner', turkey, 1.5);
  await log(1, 'dinner', quinoa);
  await call('POST', '/api/food/log', { date: on(1), mealSlot: 'dinner', label: 'Quick entry', kcal: 300, proteinG: 10, saveToLibrary: false });
  assert.equal(slotOf(await page(), 'dinner').meals[0].times, 3);
  const saved = (await call('POST', '/api/saved-meals', { name: 'Usual bowl', items: [{ foodId: turkey, servings: 1.5 }, { foodId: quinoa, servings: 1 }] })).data;
  await call('POST', `/api/saved-meals/${saved.id}/log`, { date: day0, mealSlot: 'dinner' });
  p = await page(addDays(day0, 1));
  assert.deepEqual(slotOf(p, 'dinner').meals.map((m: any) => [m.name, m.savedMealId, m.items, m.times, m.kcal]), [['Usual bowl', saved.id, 2, 4, 385]]);

  // Today's quick add offers the usual amount too.
  const dash = (await call('GET', `/api/dashboard?date=${day0}`)).data;
  assert.equal(dash.quickAdd.find((f: any) => f.foodId === turkey).servings, 1.5);

  // Leave the library as the next tests expect it.
  for (let n = 0; n <= 70; n++) for (const g of (await page(on(n))).slots) for (const e of g.entries) await call('DELETE', `/api/food/log/${e.id}`);
  await call('DELETE', `/api/saved-meals/${saved.id}`);
  for (const id of [turkey, quinoa, kefir]) await call('DELETE', `/api/foods/${id}`);
});

test('food week: the seven days around a day, averages without today and without empty days', async () => {
  const { foodWeek } = await import('../src/food.ts');
  const today = '2025-02-20';
  const add = (date: string, kcal: number, proteinG: number) => call('POST', '/api/food/log', { date, mealSlot: 'lunch', label: 'Week test', kcal, proteinG, saveToLibrary: false });
  for (const [d, k, p] of [['2025-02-20', 500, 40], ['2025-02-19', 2000, 160], ['2025-02-17', 1000, 80], ['2025-02-17', 800, 65], ['2025-02-13', 3000, 200]] as const) await add(d, k, p);
  const w = foodWeek(today, today, 150);
  assert.deepEqual([w.from, w.to, w.days.length], ['2025-02-14', today, 7]);
  assert.deepEqual(w.days.map((d) => d.proteinG), [0, 0, 0, 145, 0, 160, 40]);
  assert.deepEqual([w.daysLogged, w.avgProteinG, w.avgKcal, w.proteinDays], [2, 153, 1900, 1]);
  assert.equal(foodWeek('2025-02-14', today, 150).to, today, 'still in the last seven days');
  const before = foodWeek('2025-02-13', today, 150);
  assert.deepEqual([before.from, before.to, before.daysLogged], ['2025-02-07', '2025-02-13', 1]);
  assert.equal(foodWeek('2025-02-22', today, 150).to, '2025-02-22', 'a planned day');
  const none = foodWeek('2024-01-01', today, 150);
  assert.deepEqual([none.daysLogged, none.avgProteinG, none.avgKcal], [0, null, null]);
  assert.equal((await call('GET', '/api/food?date=2025-02-19')).data.week.days.length, 7);
});

test('a dish for several portions: the items go in for the whole pan and are kept for one portion', async () => {
  const item = (label: string, servings: number, kcal: number, proteinG: number) => ({ label, servings, kcal, proteinG, carbsG: 0, fatG: 0 });
  const pan = [item('Mince', 5, 170, 20), item('Beans', 3, 80, 5), item('Olive oil', 1, 90, 0)];
  const made = (await call('POST', '/api/saved-meals', { name: 'Chili', defaultSlot: 'dinner', portions: 4, items: pan })).data;
  assert.deepEqual([made.portions, made.cookedG, made.totals.proteinG, made.totals.kcal], [4, null, 28.8, 295]);
  assert.deepEqual(made.items.map((i: any) => i.servings), [1.25, 0.75, 0.25]);

  const one = (await call('POST', `/api/saved-meals/${made.id}/log`, { date: '2026-11-02' })).data;
  assert.deepEqual([one.totals.kcal, one.logs.map((l: any) => l.servings)], [295, [1.25, 0.75, 0.25]]);
  const plate = (await call('POST', `/api/saved-meals/${made.id}/log`, { date: '2026-11-03', scale: 0.62 })).data;
  assert.ok(Math.abs(plate.totals.kcal - 295 * 0.62) < 0.5);

  // Opened, changed nothing and saved: the same; then for five, and the weight of the pan.
  const again = (await call('PATCH', `/api/saved-meals/${made.id}`, { portions: 4, items: made.items.map((i: any) => ({ label: i.label, servings: i.servings * 4, kcal: i.kcal / i.servings, proteinG: i.proteinG / i.servings })) })).data;
  assert.deepEqual([again.totals.kcal, again.totals.proteinG, again.items.map((i: any) => i.servings)], [295, 28.8, [1.25, 0.75, 0.25]]);
  assert.equal((await call('PATCH', `/api/saved-meals/${made.id}`, { portions: 5, items: pan })).data.totals.kcal, 236);
  assert.equal((await call('PATCH', `/api/saved-meals/${made.id}`, { cookedG: 1840 })).data.cookedG, 1840);

  // Whoever sends no portions (an assistant) means one portion, as before.
  const byAssistant = (await call('PATCH', `/api/saved-meals/${made.id}`, { items: [item('Mince', 1, 170, 20)] })).data;
  assert.deepEqual([byAssistant.portions, byAssistant.totals.kcal], [5, 170]);
  for (const portions of [0, 2.5, 25]) assert.equal((await call('POST', '/api/saved-meals', { name: 'X', portions, items: pan })).status, 400);
  await call('DELETE', `/api/saved-meals/${made.id}`);
  for (const l of [...one.logs, ...plate.logs]) await call('DELETE', `/api/food/log/${l.id}`);
});

test('protein gap: a saved meal that closes the gap is suggested and logs at its scale', async () => {
  const D = '2026-11-02';
  const s = (await call('GET', '/api/settings')).data;
  // Log enough to leave 35 g protein, then a meal of ~36 g closes the gap.
  const loggedP = s.proteinTarget - 35;
  await call('POST', '/api/food/log', { date: D, label: 'Gap filler', kcal: 1400, proteinG: loggedP, saveToLibrary: false });
  const meal = (await call('POST', '/api/saved-meals', { name: 'Tuna salad', items: [{ label: 'Tuna', servings: 1, kcal: 180, proteinG: 36, carbsG: 2, fatG: 3 }] })).data;
  const g = (await call('GET', `/api/food/protein-gap?date=${D}`)).data;
  assert.equal(g.proteinRemainingG, s.proteinTarget - loggedP);
  const hit = g.combos.find((c: any) => c.kind === 'saved_meal' && c.savedMealId === meal.id);
  assert.ok(hit, JSON.stringify(g.combos.map((c: any) => c.label)));
  assert.equal(hit.scale, 1);
  assert.equal(hit.fit, 'closes_gap');
  const half = await call('POST', `/api/saved-meals/${meal.id}/log`, { date: D, mealSlot: 'dinner', scale: 0.5 });
  assert.equal(half.status, 201);
  assert.equal(half.data.totals.proteinG, 18);
  assert.equal(half.data.logs[0].mealSlot, 'dinner');
  await call('DELETE', `/api/saved-meals/${meal.id}`);
});

test('quick macros: a one-off entry stays out of the library', async () => {
  const D = '2026-11-01';
  const before = (await call('GET', '/api/foods')).data.foods.length;
  const r = await call('POST', '/api/food/log', { date: D, mealSlot: 'dinner', label: 'Quick entry', servings: 1, kcal: 850, proteinG: 45, carbsG: 0, fatG: 0, saveToLibrary: false });
  assert.equal(r.status, 201);
  assert.equal(r.data.foodId, null);
  assert.deepEqual([r.data.kcal, r.data.proteinG], [850, 45]);
  assert.equal((await call('GET', '/api/foods')).data.foods.length, before);
  // Grams on the client become servings: 185 g of a 150 g serving = 1.23 servings.
  const chicken = (await call('POST', '/api/foods', { name: 'Grilled chicken (test)', servingLabel: '150 g', servingGrams: 150, kcal: 165, proteinG: 34.5 })).data;
  assert.equal(chicken.servingGrams, 150);
  const g = await call('POST', '/api/food/log', { date: D, foodId: chicken.id, servings: 1.23 });
  assert.equal(g.data.proteinG, 42.4);
  await call('DELETE', `/api/foods/${chicken.id}`);
});

test('barcode: digits are validated; Open Food Facts parsing (per serving, per 100 g, nothing)', () => {
  assert.equal(normalizeBarcode(' 8712-1000 00012 '), '8712100000012');
  assert.equal(normalizeBarcode('12345678'), '12345678');
  for (const bad of ['1234567', '123456789012345', 'abcdefgh', '', null, '12345678x']) assert.throws(() => normalizeBarcode(bad), /8–14 digits/, String(bad));

  const perServing = parseOffProduct('5000112637922', {
    status: 1,
    product: {
      product_name: '  Protein   Yoghurt ',
      brands: 'Arla, Arla Protein',
      serving_size: '200 g',
      serving_quantity: 200,
      nutriments: { 'energy-kcal_serving': 124, proteins_serving: 20, carbohydrates_serving: 7.6, fat_serving: 0.4, 'energy-kcal_100g': 62, proteins_100g: 10 },
    },
  });
  assert.deepEqual(perServing, { barcode: '5000112637922', name: 'Protein Yoghurt', brand: 'Arla', servingLabel: '200 g', servingGrams: 200, kcal: 124, proteinG: 20, carbsG: 7.6, fatG: 0.4 });

  // No serving data: per 100 g; energy in kJ only is converted.
  const per100 = parseOffProduct('12345678', { product: { product_name: 'Oats', nutriments: { energy_100g: 1569, proteins_100g: '13,5', carbohydrates_100g: 59, fat_100g: 7 } } });
  assert.deepEqual(per100, { barcode: '12345678', name: 'Oats', brand: '', servingLabel: '100 g', servingGrams: 100, kcal: 375, proteinG: 13.5, carbsG: 59, fatG: 7 });
  // A serving weight without per-serving values also falls back to 100 g.
  assert.equal(parseOffProduct('12345678', { product: { serving_quantity: 30, nutriments: { 'energy-kcal_100g': 400, proteins_100g: 10 } } })!.servingLabel, '100 g');
  assert.equal(parseOffProduct('12345678', { product: { nutriments: {} } }), null);
  assert.equal(parseOffProduct('12345678', { status: 0 }), null);
  assert.equal(parseOffProduct('12345678', { product: { nutriments: { proteins_100g: 5 } } })!.name, 'Product 12345678');
});

test('barcode endpoint: Open Food Facts server-side (mocked), then the library', async () => {
  const realFetch = globalThis.fetch;
  const seen: { url: string; ua: string | null }[] = [];
  let answer: () => Response | Promise<Response> = () => new Response('{}', { status: 500 });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('https://world.openfoodfacts.org/')) return realFetch(input, init);
    seen.push({ url, ua: new Headers(init?.headers).get('user-agent') });
    return answer();
  }) as typeof fetch;
  try {
    assert.equal((await call('GET', '/api/foods/barcode/123')).status, 400);
    assert.equal((await call('GET', '/api/foods/barcode/abcdefghij')).status, 400);
    assert.equal(seen.length, 0, 'invalid codes never reach Open Food Facts');

    answer = () =>
      Response.json({
        status: 1,
        product: { product_name: 'Skyr Natural', brands: 'Milbona', serving_size: '150 g', serving_quantity: 150, nutriments: { 'energy-kcal_serving': 95, proteins_serving: 16.5, carbohydrates_serving: 6, fat_serving: 0.3 } },
      });
    const found = await call('GET', '/api/foods/barcode/4056489012345');
    assert.equal(found.status, 200);
    assert.deepEqual(found.data, { barcode: '4056489012345', name: 'Skyr Natural', brand: 'Milbona', servingLabel: '150 g', servingGrams: 150, kcal: 95, proteinG: 16.5, carbsG: 6, fatG: 0.3, source: 'openfoodfacts' });
    assert.match(seen[0]!.url, /\/api\/v2\/product\/4056489012345\.json\?fields=product_name,brands,serving_size,serving_quantity,nutriments$/);
    assert.match(seen[0]!.ua ?? '', /^Recomp\//, 'a polite User-Agent');

    answer = () => Response.json({ status: 0, status_verbose: 'product not found' }, { status: 404 });
    const missing = await call('GET', '/api/foods/barcode/0000000000000');
    assert.equal(missing.status, 404);
    assert.match(missing.data.error, /no product with barcode 0000000000000/);
    answer = () => Response.json({ status: 0 });
    assert.equal((await call('GET', '/api/foods/barcode/00000000')).status, 404);
    answer = () => Response.json({ status: 1, product: { product_name: 'Water', nutriments: {} } });
    assert.match((await call('GET', '/api/foods/barcode/11111111')).data.error, /no nutrition facts/);

    answer = () => new Response('busy', { status: 503 });
    assert.equal((await call('GET', '/api/foods/barcode/22222222')).status, 502);
    answer = () => Promise.reject(new TypeError('fetch failed'));
    const down = await call('GET', '/api/foods/barcode/33333333');
    assert.equal(down.status, 502);
    assert.match(down.data.error, /could not reach Open Food Facts/);

    // Logged as a new food with its barcode: the next scan finds it in the library, without the network.
    const log = await call('POST', '/api/food/log', { date: '2026-11-03', label: 'Skyr Natural', servingLabel: '150 g', servingGrams: 150, barcode: '4056489012345', kcal: 95, proteinG: 16.5 });
    assert.equal(log.status, 201);
    const food = (await call('GET', `/api/foods/${log.data.foodId}`)).data;
    assert.equal(food.barcode, '4056489012345');
    assert.equal(food.servingGrams, 150);
    const calls = seen.length;
    const local = await call('GET', '/api/foods/barcode/4056489012345');
    assert.equal(local.data.source, 'library');
    assert.equal(local.data.foodId, food.id);
    assert.equal(seen.length, calls, 'no Open Food Facts call for a known barcode');
    assert.equal((await call('PATCH', `/api/foods/${food.id}`, { barcode: 'nope' })).status, 400);
    assert.equal((await call('PATCH', `/api/foods/${food.id}`, { barcode: null })).data.barcode, null);
    await call('DELETE', `/api/foods/${food.id}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('find a product by name: only words go out, only usable products come back (mocked)', async () => {
  const realFetch = globalThis.fetch;
  const seen: URL[] = [];
  const hit = (code: string, product_name: string, brand: string, per100: Record<string, number>, more = {}) => ({ code, product_name, brands: [`xx:${brand}`], nutriments: Object.fromEntries(Object.entries(per100).map(([k, v]) => [`${k}_100g`, v])), ...more });
  const kwark = { 'energy-kcal': 56, proteins: 9.8, carbohydrates: 3.8, fat: 0.1 };
  let answer: () => Response | Promise<Response> = () =>
    Response.json({
      hits: [
        hit('8700000000011', 'Magere kwark', 'de-blauwe-koe', kwark, { serving_quantity: 200, serving_size: '1 bowl (200 g)' }),
        hit('8700000000028', 'Magere  Kwark', 'de-blauwe-koe', kwark, { serving_quantity: 200, serving_size: '1 bowl (200 g)' }), // another package size
        hit('8700000000035', 'Volle kwark', 'WEIDEHOF', { 'energy-kj': 510, proteins: 8.1 }, { serving_quantity: '40', serving_size: '40.0g' }),
        hit('8700000000042', 'No numbers', 'x', {}),
        hit('8700000000059', 'No protein known', 'x', { 'energy-kcal': 50 }),
        hit('8700000000066', 'Impossible', 'x', { 'energy-kcal': 50, proteins: 98, fat: 40 }),
        hit('8700000000073', '', 'x', kwark),
        hit('12', 'No barcode', 'x', kwark),
        { code: '8700000000080', product_name: 'No brand', nutriments: { 'energy-kcal_100g': 60, proteins_100g: 10 }, serving_quantity: 1 },
        null,
      ],
    });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('https://search.openfoodfacts.org/')) return realFetch(input, init);
    seen.push(new URL(url));
    return answer();
  }) as typeof fetch;
  const find = (q: string) => call('GET', `/api/foods/online?q=${encodeURIComponent(q)}`);
  try {
    assert.equal((await find('')).status, 400);
    assert.equal((await find(' "": ')).status, 400);
    assert.equal(seen.length, 0, 'nothing to search for: nothing is asked');

    const found = await find('  Magere "Kwark" AND code:[1 TO 9] 0,5% ');
    assert.equal(found.status, 200);
    assert.equal(seen[0]!.searchParams.get('q'), 'magere kwark and code 1 to 9 0,5%', 'their search language stays out');
    assert.deepEqual([...seen[0]!.searchParams.keys()].sort(), ['fields', 'langs', 'page_size', 'q'], 'only the words go out');
    assert.deepEqual(found.data.products, [
      { barcode: '8700000000011', name: 'Magere kwark', brand: 'De Blauwe Koe', servingLabel: '1 bowl (200 g)', servingGrams: 200, kcal: 112, proteinG: 19.6, carbsG: 7.6, fatG: 0.2, source: 'openfoodfacts' },
      { barcode: '8700000000035', name: 'Volle kwark', brand: 'WEIDEHOF', servingLabel: '40 g', servingGrams: 40, kcal: 49, proteinG: 3.2, carbsG: 0, fatG: 0, source: 'openfoodfacts' },
      { barcode: '8700000000080', name: 'No brand', brand: '', servingLabel: '100 g', servingGrams: 100, kcal: 60, proteinG: 10, carbsG: 0, fatG: 0, source: 'openfoodfacts' },
    ]);

    // Once saved it comes back as your own food, with your own numbers.
    const own = (await call('POST', '/api/foods', { name: 'My kwark', barcode: '8700000000011', servingLabel: '250 g', servingGrams: 250, kcal: 140, proteinG: 24.5 })).data;
    const again = (await find('kwark')).data.products[0];
    assert.deepEqual([again.source, again.foodId, again.name, again.proteinG], ['library', own.id, 'My kwark', 24.5]);
    await call('DELETE', `/api/foods/${own.id}`);

    answer = () => Response.json({ hits: [] });
    assert.deepEqual((await find('nothing')).data, { products: [] });
    answer = () => Response.json({ errors: [{ title: 'QueryCheckError' }] });
    assert.equal((await find('odd words')).status, 502);
    answer = () => new Response('slow down', { status: 429 });
    assert.match((await find('kwark')).data.error, /busy; try again in a minute/);
    answer = () => Promise.reject(new TypeError('fetch failed'));
    assert.match((await find('kwark')).data.error, /could not reach Open Food Facts/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('barcode not found: add the product from its label, shared with Open Food Facts when an account is set (mocked)', async () => {
  const realFetch = globalThis.fetch;
  const writes: { url: string; form: FormData }[] = [];
  let answer: (url: string) => Response | Promise<Response> = () => Response.json({ status: 0 }, { status: 404 });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('https://world.openfoodfacts.org/')) return realFetch(input, init);
    if (init?.method === 'POST') writes.push({ url, form: init.body as FormData });
    return answer(url);
  }) as typeof fetch;
  const saved = { ...config.off };
  const label = { name: 'Eiwitreep Choco', brand: 'Huismerk', quantity: '4 x 45 g', kcal: 360, proteinG: 33, carbsG: 30, fatG: 11, sugarsG: 4.2, saltG: 0.5, servingGrams: 45 };
  try {
    // No account: the miss says so, and the label is turned into per-serving macros without any write.
    const miss = await call('GET', '/api/foods/barcode/8712345678906');
    assert.equal(miss.status, 404);
    assert.equal(miss.data.missing, 'product');
    assert.equal(miss.data.canShare, false);
    const local = await call('POST', '/api/foods/barcode/8712345678906', label);
    assert.equal(local.status, 200);
    assert.deepEqual(local.data, { barcode: '8712345678906', name: 'Eiwitreep Choco', brand: 'Huismerk', servingLabel: '45 g', servingGrams: 45, kcal: 162, proteinG: 14.9, carbsG: 13.5, fatG: 5, source: 'added', shared: false });
    assert.equal(writes.length, 0);
    const per100 = await call('POST', '/api/foods/barcode/87123456', { name: 'Oats', kcal: 370, proteinG: 13, carbsG: 59, fatG: 7 });
    assert.equal(per100.data.servingLabel, '100 g');
    assert.equal(per100.data.kcal, 370);
    assert.equal((await call('POST', '/api/foods/barcode/87123456/photo', {})).status, 400, 'a photo must be multipart');

    // Bad labels are refused before anything is sent.
    assert.equal((await call('POST', '/api/foods/barcode/87123456', { name: 'X', kcal: 100, proteinG: 10, carbsG: 10 })).status, 400, 'fat is required');
    assert.equal((await call('POST', '/api/foods/barcode/87123456', { kcal: 100, proteinG: 10, carbsG: 10, fatG: 1 })).status, 400, 'a name is required');
    assert.match((await call('POST', '/api/foods/barcode/87123456', { name: 'X', kcal: 500, proteinG: 60, carbsG: 40, fatG: 20 })).data.error, /more than 100 g/);
    assert.match((await call('POST', '/api/foods/barcode/87123456', { name: 'X', kcal: 100, proteinG: 1, carbsG: 5, fatG: 1, sugarsG: 9 })).data.error, /sugars/);
    assert.equal((await call('POST', '/api/foods/barcode/123', label)).status, 400);

    // With an account: the product goes to Open Food Facts per 100 g, with app fields and the account.
    Object.assign(config.off, { user: 'recomp-test', password: 'secret pw', lang: 'nl' });
    assert.equal((await call('GET', '/api/foods/barcode/8712345678906')).data.canShare, true);
    answer = () => Response.json({ status: 1, status_verbose: 'fields saved' });
    const shared = await call('POST', '/api/foods/barcode/8712345678906', label);
    assert.equal(shared.data.shared, true);
    assert.equal(shared.data.proteinG, 14.9);
    assert.equal(writes.length, 1);
    const w = writes[0]!;
    assert.equal(w.url, 'https://world.openfoodfacts.org/cgi/product_jqm2.pl');
    const f = (k: string) => w.form.get(k);
    assert.deepEqual(
      [f('code'), f('user_id'), f('password'), f('app_name'), f('lc'), f('product_name'), f('add_brands'), f('quantity'), f('nutrition_data_per'), f('serving_size')],
      ['8712345678906', 'recomp-test', 'secret pw', 'Recomp', 'nl', 'Eiwitreep Choco', 'Huismerk', '4 x 45 g', '100g', '45 g'],
    );
    assert.deepEqual(
      [f('nutriment_energy-kcal'), f('nutriment_energy-kcal_unit'), f('nutriment_proteins'), f('nutriment_carbohydrates'), f('nutriment_fat'), f('nutriment_sugars'), f('nutriment_salt'), f('nutriment_fiber')],
      ['360', 'kcal', '33', '30', '11', '4.2', '0.5', null],
    );
    assert.equal(f('brands'), null, 'brands are added to, never overwritten');

    // A product Open Food Facts has without nutrition facts: only those are sent, never its name.
    answer = (url) => (url.includes('/api/v2/') ? Response.json({ status: 1, product: { product_name: 'Kwark', brands: 'Melkweg, Other', nutriments: {} } }) : Response.json({ status: 1 }));
    const bare = await call('GET', '/api/foods/barcode/11112222');
    assert.equal(bare.status, 404);
    assert.deepEqual([bare.data.missing, bare.data.name, bare.data.brand], ['nutrition', 'Kwark', 'Melkweg']);
    await call('POST', '/api/foods/barcode/11112222', { name: 'Kwark mager', existing: true, kcal: 60, proteinG: 11, carbsG: 4, fatG: 0.1 });
    assert.equal(writes.at(-1)!.form.get('product_name'), null);
    assert.equal(writes.at(-1)!.form.get('nutriment_proteins'), '11');

    // share: false, a refusal, or Open Food Facts down: you still get the numbers to log.
    const n = writes.length;
    assert.equal((await call('POST', '/api/foods/barcode/8712345678906', { ...label, share: false })).data.shared, false);
    assert.equal(writes.length, n);
    answer = () => Response.json({ status: 0, status_verbose: 'no code or invalid code' });
    const refused = await call('POST', '/api/foods/barcode/8712345678906', label);
    assert.deepEqual([refused.status, refused.data.shared, refused.data.kcal], [200, false, 162]);
    assert.match(refused.data.shareError, /no code or invalid code/);
    answer = () => new Response('<html>Incorrect user name or password</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    assert.match((await call('POST', '/api/foods/barcode/8712345678906', label)).data.shareError, /refused the account/);
    answer = () => Promise.reject(new TypeError('fetch failed'));
    assert.match((await call('POST', '/api/foods/barcode/8712345678906', label)).data.shareError, /could not reach/);

    // Label photos are passed on as imgupload_<field>_<lang>; anything but a JPEG/PNG is refused here.
    const upload = async (field: string, bytes: Uint8Array) => {
      const fd = new FormData();
      fd.set('field', field);
      fd.set('file', new Blob([bytes], { type: 'image/jpeg' }), 'p.jpg');
      const r = await realFetch(`${srv.base}/api/foods/barcode/8712345678906/photo`, { method: 'POST', headers: { Cookie: cookie, Origin: TEST_ORIGIN }, body: fd });
      return { status: r.status, data: (await r.json()) as any };
    };
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    answer = () => Response.json({ status: 'status ok', imgid: 3, imagefield: 'nutrition_nl' });
    const photo = await upload('nutrition', jpeg);
    assert.deepEqual(photo, { status: 200, data: { ok: true, imageId: '3' } });
    const pw = writes.at(-1)!;
    assert.equal(pw.url, 'https://world.openfoodfacts.org/cgi/product_image_upload.pl');
    assert.equal(pw.form.get('imagefield'), 'nutrition_nl');
    assert.equal((pw.form.get('imgupload_nutrition_nl') as Blob).size, jpeg.length);
    assert.equal((await upload('selfie', jpeg)).status, 400);
    assert.equal((await upload('front', new Uint8Array([1, 2, 3]))).status, 400);
    answer = () => Response.json({ status: 'status not ok', debug: 'image too small' });
    const small = await upload('front', jpeg);
    assert.equal(small.status, 502);
    assert.match(small.data.error, /image too small/);
    Object.assign(config.off, { user: '', password: '' });
    assert.equal((await upload('front', jpeg)).status, 409, 'no account: nowhere to send photos');
  } finally {
    Object.assign(config.off, saved);
    globalThis.fetch = realFetch;
  }
});

let sessionA = 0;

test('workouts: start A with prefilled sets, log sets and cardio, complete', async () => {
  const start = await call('POST', '/api/workouts/sessions', { date: '2026-12-08' });
  assert.equal(start.status, 201);
  sessionA = start.data.session.id;
  assert.equal(start.data.session.templateCode, 'A', 'defaults to the suggested template');
  assert.equal(start.data.exercises.length, 6);
  const lp = start.data.exercises[0];
  assert.equal(lp.name, 'Hack Squat');
  assert.equal(lp.sets.length, 3, 'planned sets created');
  assert.ok(lp.sets.every((s: any) => !s.completed && s.weightKg === null));
  assert.equal(lp.previous, null);

  // Only one workout at a time.
  const dup = await call('POST', '/api/workouts/sessions', { templateCode: 'B' });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.activeSessionId, sessionA);

  // Do every set of the hack squat at 100 kg × 12 and chest press at 40 × 12/12/10.
  for (const s of lp.sets) assert.equal((await call('PATCH', `/api/workouts/sets/${s.id}`, { weightKg: 100, reps: 12, completed: true })).data.completed, true);
  const cp = start.data.exercises[1];
  const reps = [12, 12, 10];
  for (const [i, s] of cp.sets.entries()) await call('PATCH', `/api/workouts/sets/${s.id}`, { weightKg: 40, reps: reps[i], completed: true });
  // A warm-up set and an extra exercise.
  const warm = await call('POST', `/api/workouts/sessions/${sessionA}/sets`, { templateExerciseId: lp.id, weightKg: 50, reps: 10, isWarmup: true });
  assert.equal(warm.status, 201);
  assert.equal(warm.data.setNumber, 4);
  const extra = await call('POST', `/api/workouts/sessions/${sessionA}/sets`, { exerciseName: 'Plank', reps: 1 });
  assert.equal(extra.data.setNumber, 1);
  const delSet = await call('POST', `/api/workouts/sessions/${sessionA}/sets`, { exerciseName: 'Plank', reps: 1 });
  assert.equal((await call('DELETE', `/api/workouts/sets/${delSet.data.id}`)).status, 200);
  assert.equal((await call('POST', `/api/workouts/sessions/${sessionA}/sets`, { reps: 1 })).status, 400);

  const wu = await call('POST', `/api/workouts/sessions/${sessionA}/cardio`, { phase: 'warmup', modality: 'stationary_bike', durationMin: 5 });
  assert.equal(wu.status, 201);
  const post = await call('POST', `/api/workouts/sessions/${sessionA}/cardio`, { phase: 'post', modality: 'incline_treadmill', durationMin: 20, speedKmh: 5.2, inclinePct: 10 });
  assert.equal(post.data.inclinePct, 10);
  const bad = await call('POST', `/api/workouts/sessions/${sessionA}/cardio`, { phase: 'post', modality: 'rowing' });
  assert.equal(bad.status, 400);
  const extraCardio = await call('POST', `/api/workouts/sessions/${sessionA}/cardio`, { phase: 'post', modality: 'other' });
  assert.equal(extraCardio.data.durationMin, 15, 'post cardio defaults to 15 min');
  assert.equal((await call('DELETE', `/api/workouts/cardio/${extraCardio.data.id}`)).status, 200);

  const detail = (await call('GET', `/api/workouts/sessions/${sessionA}`)).data;
  assert.equal(detail.cardio.length, 2);
  assert.ok(detail.exercises.some((e: any) => e.name === 'Plank'), 'extra exercise listed');
  assert.equal(detail.summary.cardioMin, 25);

  const done = await call('PATCH', `/api/workouts/sessions/${sessionA}`, { completed: true, notes: 'Felt strong' });
  assert.ok(done.data.session.completedAt);
  assert.equal(done.data.session.notes, 'Felt strong');
  // Planned sets that were never done are removed.
  const lat = done.data.exercises.find((e: any) => e.name === 'Lat Pulldown');
  assert.equal(lat.sets.length, 0);
  assert.equal(done.data.summary.workingSets, 3 + 3 + 1);
  assert.equal(done.data.summary.volumeKg, 100 * 12 * 3 + 40 * 34);
});

test('workouts: next is B, then A with progression flags from last time', async () => {
  const w = (await call('GET', '/api/workouts?date=2026-12-09')).data;
  // Two days in: done working sets only, over at least one week.
  assert.deepEqual(w.recentSets, { from: '2026-11-12', weeks: 1, exercises: [{ name: 'Hack Squat', sets: 3 }, { name: 'Machine Chest Press', sets: 3 }, { name: 'Plank', sets: 1 }] });
  assert.deepEqual((await call('GET', '/api/workouts?date=2026-12-21')).data.recentSets.weeks, 2);
  assert.deepEqual((await call('GET', '/api/workouts?date=2027-01-05')).data.recentSets.exercises, [], 'older than four weeks');
  assert.equal(w.next.code, 'B');
  assert.equal(w.history.length, 1);
  assert.equal(w.history[0].workingSets, 7);
  assert.equal(w.week.done, 1);
  const a = w.templates.find((t: any) => t.code === 'A');
  const lp = a.exercises.find((e: any) => e.name === 'Hack Squat');
  assert.equal(lp.readyToProgress, true);
  assert.equal(lp.progression.suggestedWeightKg, 105, '+5 kg for the hack squat');
  assert.equal(lp.previous.sets.length, 4, 'previous includes the warm-up (flagged)');
  const cp = a.exercises.find((e: any) => e.name === 'Machine Chest Press');
  assert.equal(cp.readyToProgress, false, '12/12/10 is not 3 × 12');
  assert.equal(cp.progression.suggestedWeightKg, 40);
  // Strength: the lifts done so far, in the order of the templates.
  assert.deepEqual(w.strength.lifts.map((l: any) => [l.name, l.unit, l.points.length, l.change, l.lastSet]), [
    ['Hack Squat', 'kg', 1, null, { weightKg: 100, reps: 12 }],
    ['Machine Chest Press', 'kg', 1, null, { weightKg: 40, reps: 12 }],
  ]);
  assert.equal(w.strength.lifts[0].best.value, 140);

  // B session, completed quickly.
  const b = await call('POST', '/api/workouts/sessions', { templateCode: 'b', date: '2026-12-10', prefill: false });
  assert.equal(b.data.session.templateCode, 'B');
  assert.ok(b.data.exercises.every((e: any) => e.sets.length === 0));
  await call('POST', `/api/workouts/sessions/${b.data.session.id}/sets`, { exerciseName: 'Plate Loaded Leg Press', weightKg: 45, reps: 12 });
  await call('PATCH', `/api/workouts/sessions/${b.data.session.id}`, { completed: true });

  // A again: prefilled with the progressed weight for the hack squat and same weight for chest press.
  const a2 = await call('POST', '/api/workouts/sessions', { date: '2026-12-12' });
  assert.equal(a2.data.session.templateCode, 'A');
  const lp2 = a2.data.exercises.find((e: any) => e.name === 'Hack Squat');
  assert.ok(lp2.sets.every((s: any) => s.weightKg === 105 && s.reps === 6), 'heavier weight, bottom of the rep range');
  const cp2 = a2.data.exercises.find((e: any) => e.name === 'Machine Chest Press');
  assert.deepEqual(cp2.sets.map((s: any) => [s.weightKg, s.reps]), [[40, 12], [40, 12], [40, 10]]);
  assert.equal(lp2.previous.date, '2026-12-08');
  // Abandon it.
  assert.equal((await call('DELETE', `/api/workouts/sessions/${a2.data.session.id}`)).status, 200);
  assert.equal((await call('GET', `/api/workouts/sessions/${a2.data.session.id}`)).status, 404);
});

test('workouts: edit templates and exercises', async () => {
  const w = (await call('GET', '/api/workouts')).data;
  const a = w.templates.find((t: any) => t.code === 'A');
  // Swap an exercise and set its own increment.
  const lr = a.exercises.find((e: any) => e.name === 'Dumbbell Lateral Raise');
  const sw = await call('PATCH', `/api/workouts/exercises/${lr.id}`, { name: 'Cable Lateral Raises', incrementKg: 1.25, restSeconds: 75, videoUrl: 'https://youtu.be/abc', howTo: 'Step one\nStep two' });
  assert.equal(sw.data.name, 'Cable Lateral Raises');
  assert.equal(sw.data.incrementKg, 1.25);
  assert.equal(sw.data.videoUrl, 'https://youtu.be/abc');
  assert.equal(sw.data.howTo, 'Step one\nStep two');
  assert.equal(sw.data.videoEmbedUrl, '', 'not a YouTube video id: stays a plain link');
  const yt = await call('PATCH', `/api/workouts/exercises/${lr.id}`, { videoUrl: 'https://youtu.be/0tn5K9NlCfo?t=1m5s' });
  assert.equal(yt.data.videoEmbedUrl, 'https://www.youtube-nocookie.com/embed/0tn5K9NlCfo?start=65');
  assert.equal((await call('PATCH', `/api/workouts/exercises/${lr.id}`, { videoUrl: 'javascript:alert(1)' })).status, 400, 'only http(s) links');
  assert.equal((await call('PATCH', `/api/workouts/exercises/${lr.id}`, { videoUrl: 'not a link' })).status, 400);
  assert.equal((await call('PATCH', `/api/workouts/exercises/${lr.id}`, { videoUrl: '' })).data.videoUrl, '', 'cleared');
  assert.equal((await call('PATCH', `/api/workouts/exercises/${lr.id}`, { repMin: 20 })).status, 400, 'repMin above repMax');
  // Add, reorder, delete.
  const add = await call('POST', `/api/workouts/templates/${a.id}/exercises`, { name: 'Calf Raises', targetSets: 2, repMin: 12, repMax: 20, restSeconds: 45 });
  assert.equal(add.status, 201);
  assert.equal(add.data.sortOrder, 6);
  assert.deepEqual([add.data.videoUrl, add.data.videoEmbedUrl, add.data.howTo], ['', '', '']);
  const ids = [add.data.id, ...a.exercises.map((e: any) => e.id)];
  const re = await call('PATCH', `/api/workouts/templates/${a.id}`, { exerciseOrder: ids, name: 'Full Body A (calves)' });
  assert.equal(re.data.exercises[0].name, 'Calf Raises');
  assert.equal(re.data.name, 'Full Body A (calves)');
  assert.equal((await call('PATCH', `/api/workouts/templates/${a.id}`, { exerciseOrder: [ids[0]] })).status, 400);
  assert.equal((await call('DELETE', `/api/workouts/exercises/${add.data.id}`)).status, 200);
  // A custom template.
  const c = await call('POST', '/api/workouts/templates', { code: 'C', name: 'Workout C', exercises: [{ name: 'Hack Squat', repMin: 6, repMax: 10 }] });
  assert.equal(c.status, 201);
  assert.equal(c.data.exercises.length, 1);
  assert.equal((await call('POST', '/api/workouts/templates', { code: 'c' })).status, 400, 'code taken');
  await call('PATCH', `/api/workouts/templates/${c.data.id}`, { active: false });
  assert.equal((await call('GET', '/api/workouts')).data.next.code, 'A', 'inactive template skipped');
});

test('workouts: a finished workout is compared with the one before it, not with a later one', async () => {
  const one = async (date: string, weightKg: number) => {
    const s = (await call('POST', '/api/workouts/sessions', { date, templateId: null })).data;
    const sid = s.session.id;
    await call('POST', `/api/workouts/sessions/${sid}/sets`, { exerciseName: 'Recap Row', weightKg, reps: 10, completed: true });
    const done = await call('PATCH', `/api/workouts/sessions/${sid}`, { completed: true });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    return sid as number;
  };
  const ids = [await one('2025-03-01', 30), await one('2025-03-04', 32.5), await one('2025-03-08', 35)];
  const previous = async (sid: number) => (await call('GET', `/api/workouts/sessions/${sid}`)).data.exercises.find((e: any) => e.name === 'Recap Row').previous;
  assert.equal(await previous(ids[0]!), null);
  assert.equal((await previous(ids[1]!)).date, '2025-03-01');
  assert.equal((await previous(ids[2]!)).sets[0].weightKg, 32.5);
  for (const sid of ids) await call('DELETE', `/api/workouts/sessions/${sid}`);
});

test('workouts: per-exercise strength history and the names to pick from', async () => {
  // Hack squat on 12-08: 3 × 100 kg × 12 (+ a 50 × 10 warm-up that never counts).
  const hs = await call('GET', '/api/workouts/exercises/history?name=hack%20squat&limit=30');
  assert.equal(hs.status, 200);
  assert.equal(hs.data.name, 'hack squat');
  assert.equal(hs.data.points.length, 1, 'case-insensitive name');
  const p = hs.data.points[0];
  assert.equal(p.date, '2026-12-08');
  assert.equal(p.sessionId, sessionA);
  assert.equal(p.topWeightKg, 100);
  assert.equal(p.bestE1rmKg, 140, 'Epley: 100 × (1 + 12/30)');
  assert.equal(p.volumeKg, 3600, 'warm-up excluded');
  assert.deepEqual(p.sets, [{ weightKg: 100, reps: 12 }, { weightKg: 100, reps: 12 }, { weightKg: 100, reps: 12 }]);
  assert.equal(hs.data.bestWeightKg, 100);
  assert.equal(hs.data.bestE1rmKg, 140);
  const cp = (await call('GET', '/api/workouts/exercises/history?name=Machine%20Chest%20Press')).data;
  assert.equal(cp.points[0].bestE1rmKg, 56, '40 × 12 beats 40 × 10');
  assert.equal(cp.points[0].volumeKg, 40 * 34);
  const none = (await call('GET', '/api/workouts/exercises/history?name=Zercher%20Squat')).data;
  assert.deepEqual([none.points, none.bestWeightKg, none.bestE1rmKg], [[], null, null]);
  assert.equal((await call('GET', '/api/workouts/exercises/history')).status, 400, 'name is required');

  const names = (await call('GET', '/api/workouts/exercises/names')).data.exercises;
  assert.equal(names[0].name, 'Plate Loaded Leg Press', 'most recent first');
  assert.equal(names[0].lastDate, '2026-12-10');
  const hack = names.find((n: any) => n.name === 'Hack Squat');
  assert.deepEqual([hack.lastDate, hack.sessions, hack.inTemplate], ['2026-12-08', 1, true]);
  assert.ok(names.some((n: any) => n.name === 'Plank' && !n.inTemplate), 'extra exercises done before');
  const lat = names.find((n: any) => n.name === 'Lat Pulldown');
  assert.deepEqual([lat.lastDate, lat.sessions], [null, 0], 'in a template, never done');
  assert.equal(names.filter((n: any) => n.name.toLowerCase() === 'hack squat').length, 1, 'one entry per exercise');

  // What the phone keeps, to swap to one of them without signal.
  const known = (await call('GET', '/api/workouts/exercises/known')).data.exercises;
  assert.deepEqual(known.map((n: any) => n.name), names.map((n: any) => n.name));
  const hackKnown = known.find((n: any) => n.name === 'Hack Squat');
  assert.deepEqual([hackKnown.settings.repMax > 0, hackKnown.stepKg, hackKnown.previous.sets.length, hackKnown.pr.bestWeightKg], [true, 5, 4, 100]);
  assert.equal(known.find((n: any) => n.name === 'Plank').settings, null, 'in no template');
});

test('workouts: PR baselines, machine-busy swap for this session only, swap back', async () => {
  const start = await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-14' });
  assert.equal(start.status, 201);
  const sid = start.data.session.id;
  const hack = start.data.exercises[0];
  assert.equal(hack.name, 'Hack Squat');
  assert.deepEqual(hack.pr, { bestWeightKg: 100, bestE1rmKg: 140 }, 'bests before this workout');
  assert.equal(hack.swappedFrom, null);
  const lat = start.data.exercises.find((e: any) => e.name === 'Lat Pulldown');
  assert.deepEqual(lat.pr, { bestWeightKg: null, bestE1rmKg: null }, 'never done: nothing to beat');

  // The hack squat is taken: do the leg press in its place, prefilled from the leg press's own last session.
  const sw = await call('POST', `/api/workouts/sessions/${sid}/swap-exercise`, { from: 'Hack Squat', to: 'Plate Loaded Leg Press', templateExerciseId: hack.templateExerciseId });
  assert.equal(sw.status, 200);
  assert.equal(sw.data.exercises.length, start.data.exercises.length, 'replaced in place, not added');
  const lp = sw.data.exercises[0];
  assert.equal(lp.name, 'Plate Loaded Leg Press');
  assert.equal(lp.swappedFrom, 'Hack Squat');
  assert.equal(lp.templateExerciseId, hack.templateExerciseId, 'keeps the slot');
  assert.equal(lp.previous.date, '2026-12-10');
  assert.equal(lp.progression.suggestedWeightKg, 45);
  assert.equal(lp.restSeconds, 120, "the leg press's own template settings");
  assert.deepEqual([lp.repMin, lp.repMax, lp.targetSets], [8, 12, 3]);
  assert.deepEqual(lp.pr, { bestWeightKg: 45, bestE1rmKg: 63 });
  assert.deepEqual(lp.sets.map((s: any) => [s.setNumber, s.weightKg, s.reps, s.completed]), [[1, 45, 12, false], [2, 45, 12, false], [3, 45, 12, false]]);
  assert.ok(!sw.data.exercises.some((e: any) => e.name === 'Hack Squat'));
  // The template is not changed.
  const tplA = (await call('GET', '/api/workouts')).data.templates.find((t: any) => t.code === 'A');
  assert.equal(tplA.exercises[0].name, 'Hack Squat');

  // Log one set (a PR for the leg press), add a set in the slot under the swapped name.
  await call('PATCH', `/api/workouts/sets/${lp.sets[0].id}`, { weightKg: 50, reps: 12, completed: true });
  const added = await call('POST', `/api/workouts/sessions/${sid}/sets`, { exerciseName: 'Plate Loaded Leg Press', templateExerciseId: hack.templateExerciseId, weightKg: 45, reps: 12, completed: false });
  assert.equal(added.data.setNumber, 4);
  let d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.equal(d.exercises[0].sets.length, 4);
  assert.deepEqual(d.exercises[0].pr, { bestWeightKg: 45, bestE1rmKg: 63 }, "this session's own sets are not the baseline");

  // Swap back: the unfinished sets return to the hack squat (with its progression); the done set stays leg press.
  const back = await call('POST', `/api/workouts/sessions/${sid}/swap-exercise`, { from: 'Plate Loaded Leg Press', to: 'hack squat', templateExerciseId: hack.templateExerciseId });
  assert.equal(back.status, 200);
  const [h0, h1] = back.data.exercises;
  assert.equal(h0.name, 'Hack Squat');
  assert.equal(h0.swappedFrom, null);
  assert.deepEqual(h0.sets.map((s: any) => [s.setNumber, s.weightKg, s.reps]), [[1, 105, 6], [2, 105, 6], [3, 105, 6]], 'ready to progress: +5 kg, bottom of the range');
  assert.equal(h1.name, 'Plate Loaded Leg Press');
  assert.equal(h1.swappedFrom, 'Hack Squat');
  assert.deepEqual(h1.sets.map((s: any) => [s.weightKg, s.reps, s.completed]), [[50, 12, true]]);

  // An extra exercise swaps by name (no slot): a custom name with no history.
  await call('POST', `/api/workouts/sessions/${sid}/sets`, { exerciseName: 'Cable Curls', weightKg: 20, reps: 10, completed: false });
  const ex = await call('POST', `/api/workouts/sessions/${sid}/swap-exercise`, { from: 'cable curls', to: 'Dumbbell Hammer Curls' });
  const hammer = ex.data.exercises.find((e: any) => e.name === 'Dumbbell Hammer Curls');
  assert.ok(hammer);
  assert.equal(hammer.previous, null);
  assert.deepEqual(hammer.sets.map((s: any) => [s.weightKg, s.reps, s.templateExerciseId]), [[null, null, null]], 'nothing to prefill from');
  assert.ok(!ex.data.exercises.some((e: any) => e.name === 'Cable Curls'));

  // A slot without planned sets (all deleted) gets the target's sets planned.
  const cp = back.data.exercises.find((e: any) => e.name === 'Machine Chest Press');
  for (const s of cp.sets) await call('DELETE', `/api/workouts/sets/${s.id}`);
  const plan = await call('POST', `/api/workouts/sessions/${sid}/swap-exercise`, { from: 'Machine Chest Press', to: 'Dumbbell Bench Press', templateExerciseId: cp.templateExerciseId });
  const db = plan.data.exercises.find((e: any) => e.name === 'Dumbbell Bench Press');
  assert.equal(db.sets.length, 3);
  assert.equal(db.swappedFrom, 'Machine Chest Press');

  // Bad swaps.
  const bad = (b: unknown) => call('POST', `/api/workouts/sessions/${sid}/swap-exercise`, b);
  assert.equal((await bad({ from: 'Hack Squat', to: 'HACK SQUAT', templateExerciseId: hack.templateExerciseId })).status, 400, 'same exercise');
  assert.equal((await bad({ from: 'Hack Squat' })).status, 400, 'to is required');
  assert.equal((await bad({ to: 'Hack Squat' })).status, 400, 'from is required');
  assert.equal((await bad({ from: 'Nothing Here', to: 'Plank' })).status, 404, 'no unfinished sets to swap');
  assert.equal((await bad({ from: 'Hack Squat', to: 'Plank', templateExerciseId: 999999 })).status, 404, 'no such exercise');
  assert.equal((await call('POST', '/api/workouts/sessions/999999/swap-exercise', { from: 'a', to: 'b' })).status, 404);

  // Completed: the leg press set shows up in its history; a completed workout can't be swapped.
  await call('PATCH', `/api/workouts/sessions/${sid}`, { completed: true });
  assert.equal((await bad({ from: 'Hack Squat', to: 'Plank', templateExerciseId: hack.templateExerciseId })).status, 409);
  const lph = (await call('GET', '/api/workouts/exercises/history?name=Plate%20Loaded%20Leg%20Press')).data;
  assert.deepEqual(lph.points.map((x: any) => [x.date, x.topWeightKg, x.bestE1rmKg]), [['2026-12-10', 45, 63], ['2026-12-14', 50, 70]]);
  assert.deepEqual([lph.bestWeightKg, lph.bestE1rmKg], [50, 70]);
  assert.equal((await call('GET', '/api/workouts/exercises/history?name=Plate%20Loaded%20Leg%20Press&limit=1')).data.points.length, 1, 'latest only');
  d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(d.exercises.find((e: any) => e.name === 'Plate Loaded Leg Press').pr, { bestWeightKg: 45, bestE1rmKg: 63 }, 'a finished workout still compares with the ones before it');
  // A later workout's baseline includes it.
  const later = await call('POST', '/api/workouts/sessions', { templateCode: 'B', date: '2026-12-15', prefill: false });
  assert.deepEqual(later.data.exercises.find((e: any) => e.name === 'Plate Loaded Leg Press').pr, { bestWeightKg: 50, bestE1rmKg: 70 });
  // Leave the shared data as it was (the dashboard tests count this week's workouts).
  assert.equal((await call('DELETE', `/api/workouts/sessions/${later.data.session.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/workouts/sessions/${sid}`)).status, 200);
});

test('workouts: renaming a template exercise mid-workout leaves sets swapped to another exercise alone', async () => {
  const s = await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-14' });
  const sid = s.data.session.id;
  const [hack, cp] = s.data.exercises;
  await call('POST', `/api/workouts/sessions/${sid}/swap-exercise`, { from: 'Hack Squat', to: 'Goblet Squat', templateExerciseId: hack.templateExerciseId });
  assert.equal((await call('PATCH', `/api/workouts/exercises/${hack.templateExerciseId}`, { name: 'Pendulum Squat' })).status, 200);
  assert.equal((await call('PATCH', `/api/workouts/exercises/${cp.templateExerciseId}`, { name: 'Hammer Strength Chest Press' })).status, 200);
  const d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.equal(d.exercises[0].name, 'Goblet Squat', 'the swap stays');
  assert.equal(d.exercises[0].swappedFrom, 'Pendulum Squat');
  assert.equal(d.exercises[1].name, 'Hammer Strength Chest Press', 'planned sets follow a rename');
  assert.equal(d.exercises[1].sets.length, 3);
  // Put things back for the later tests.
  await call('PATCH', `/api/workouts/exercises/${hack.templateExerciseId}`, { name: 'Hack Squat' });
  await call('PATCH', `/api/workouts/exercises/${cp.templateExerciseId}`, { name: 'Machine Chest Press' });
  assert.equal((await call('DELETE', `/api/workouts/sessions/${sid}`)).status, 200);
});

test('workouts: reorder exercises in progress, with an extra exercise moved to the top, and the order stays after finishing', async () => {
  const start = await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-14' });
  assert.equal(start.status, 201);
  const sid = start.data.session.id;
  const templateNames = start.data.exercises.map((e: any) => e.name);
  assert.deepEqual(start.data.session.exerciseOrder, [], 'template order until the workout is reordered');

  // An exercise that is in no template, done once (finishing a workout drops planned sets that were never done).
  const extra = await call('POST', `/api/workouts/sessions/${sid}/sets`, { exerciseName: 'Cable Curl', weightKg: 15, reps: 12, completed: true });
  assert.equal(extra.status, 201);
  const before = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(before.exercises.map((e: any) => e.name), [...templateNames, 'Cable Curl'], 'an extra exercise comes last');

  const order = ['Cable Curl', 'Lat Pulldown', 'Hack Squat', 'Machine Chest Press', 'Cable Tricep Pushdown', 'LifeFitness Leg Curl', 'Cable Lateral Raises'];
  const re = await call('POST', `/api/workouts/sessions/${sid}/reorder-exercises`, { order });
  assert.equal(re.status, 200);
  assert.deepEqual(re.data.session.exerciseOrder, order);
  assert.deepEqual(re.data.exercises.map((e: any) => e.name), order);
  assert.deepEqual(re.data.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3, 4, 5, 6], 'sortOrder runs 0..n-1 in the new order');
  assert.deepEqual(re.data.exercises.find((e: any) => e.name === 'Hack Squat').sets.map((s: any) => s.setNumber), [1, 2, 3], 'sets stay with their exercise');
  assert.equal(re.data.exercises.find((e: any) => e.name === 'Cable Curl').sets[0].weightKg, 15, 'the extra exercise moved to the top with its set');

  const got = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(got.exercises.map((e: any) => e.name), order, 'GET returns the reordered list');
  assert.deepEqual(got.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual((await call('GET', '/api/workouts')).data.templates.find((t: any) => t.code === 'A').exercises.map((e: any) => e.name), templateNames, 'the template order is not changed');

  // Finished: the workout keeps its own order.
  const done = await call('PATCH', `/api/workouts/sessions/${sid}`, { completed: true });
  assert.equal(done.status, 200);
  assert.ok(done.data.session.completedAt);
  const after = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(after.session.exerciseOrder, order);
  assert.deepEqual(after.exercises.map((e: any) => e.name), order, 'the custom order persists after finishing');
  assert.deepEqual(after.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3, 4, 5, 6]);
  const hist = (await call('GET', '/api/workouts')).data.history.find((h: any) => h.id === sid);
  assert.deepEqual(hist.exerciseOrder, order, 'history lists the finished workout with its order');
  assert.equal((await call('DELETE', `/api/workouts/sessions/${sid}`)).status, 200);
});

test('workouts: partial exercise order keeps repeats, ignores unmatched entries, and refuses bad reorders', async () => {
  const start = await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-14' });
  const sid = start.data.session.id;
  const url = `/api/workouts/sessions/${sid}/reorder-exercises`;

  // Only some exercises listed: they come first in that order (any spelling), the rest follow in their previous relative order.
  // Repeats are kept as sent (trimmed): entries that match a card already placed simply match nothing on read.
  const partial = await call('POST', url, { order: ['  cable tricep pushdown ', 'HACK SQUAT', 'Hack Squat', 'CABLE TRICEP PUSHDOWN'] });
  assert.equal(partial.status, 200);
  assert.deepEqual(partial.data.session.exerciseOrder, ['cable tricep pushdown', 'HACK SQUAT', 'Hack Squat', 'CABLE TRICEP PUSHDOWN'], 'trimmed, repeats kept');
  assert.deepEqual(partial.data.exercises.map((e: any) => e.name), ['Cable Tricep Pushdown', 'Hack Squat', 'Machine Chest Press', 'Lat Pulldown', 'LifeFitness Leg Curl', 'Cable Lateral Raises']);
  assert.deepEqual(partial.data.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3, 4, 5], 'each card is listed once, renumbered 0..n-1');
  assert.equal(partial.data.exercises.find((e: any) => e.name === 'Hack Squat').templateExerciseId, start.data.exercises.find((e: any) => e.name === 'Hack Squat').templateExerciseId, 'the first matching card takes the entry');

  // Names that are in no card are allowed in the order and simply match nothing.
  const unknown = await call('POST', url, { order: ['Not In This Workout', 'Lat Pulldown'] });
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.data.exercises.map((e: any) => e.name), ['Lat Pulldown', 'Hack Squat', 'Machine Chest Press', 'LifeFitness Leg Curl', 'Cable Lateral Raises', 'Cable Tricep Pushdown']);
  assert.deepEqual(unknown.data.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3, 4, 5]);

  // Bad orders are refused with 400 and leave the stored order alone.
  const saved = ['Not In This Workout', 'Lat Pulldown'];
  for (const body of [
    undefined,
    {},
    { order: null },
    { order: [] },
    { order: 'Lat Pulldown' },
    { order: { 0: 'Lat Pulldown' } },
    { order: [''] },
    { order: ['   '] },
    { order: [42] },
    { order: ['Lat Pulldown', ''] },
    { order: ['Lat Pulldown', 7] },
    { order: ['x'.repeat(121)] },
    { order: Array.from({ length: 101 }, (_, i) => `Exercise ${i + 1}`) },
  ]) {
    const r = await call('POST', url, body);
    assert.equal(r.status, 400, `refused: ${JSON.stringify(body)}`);
  }
  assert.equal((await call('POST', '/api/workouts/sessions/999999/reorder-exercises', { order: ['Hack Squat'] })).status, 404, 'no such session');
  const still = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(still.session.exerciseOrder, saved);
  assert.equal(still.exercises[0].name, 'Lat Pulldown');

  // A finished workout cannot be reordered.
  await call('PATCH', `/api/workouts/sessions/${sid}`, { completed: true });
  const late = await call('POST', url, { order: ['Hack Squat'] });
  assert.equal(late.status, 409);
  const finished = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(finished.session.exerciseOrder, saved, 'the refused reorder changed nothing');
  assert.equal((await call('DELETE', `/api/workouts/sessions/${sid}`)).status, 200);
});

test('workouts: swaps follow a custom exercise order, keeping done sets and putting the new exercise in place', async () => {
  const start = await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-14' });
  const sid = start.data.session.id;
  const url = `/api/workouts/sessions/${sid}`;
  const hack = start.data.exercises.find((e: any) => e.name === 'Hack Squat');
  const lat = start.data.exercises.find((e: any) => e.name === 'Lat Pulldown');
  const order = ['Cable Tricep Pushdown', 'Lat Pulldown', 'Hack Squat', 'Machine Chest Press', 'Cable Lateral Raises', 'LifeFitness Leg Curl'];
  assert.equal((await call('POST', `${url}/reorder-exercises`, { order })).status, 200);

  // Nothing done yet in the slot: the swapped-in exercise takes its place in the custom order.
  const unstarted = await call('POST', `${url}/swap-exercise`, { from: 'Lat Pulldown', to: 'Plate Loaded Leg Press', templateExerciseId: lat.templateExerciseId });
  assert.equal(unstarted.status, 200);
  assert.deepEqual(unstarted.data.session.exerciseOrder, ['Cable Tricep Pushdown', 'Plate Loaded Leg Press', 'Hack Squat', 'Machine Chest Press', 'Cable Lateral Raises', 'LifeFitness Leg Curl']);
  assert.deepEqual(unstarted.data.exercises.map((e: any) => e.name), ['Cable Tricep Pushdown', 'Plate Loaded Leg Press', 'Hack Squat', 'Machine Chest Press', 'Cable Lateral Raises', 'LifeFitness Leg Curl']);
  const lp = unstarted.data.exercises[1];
  assert.deepEqual([lp.name, lp.swappedFrom, lp.templateExerciseId, lp.sets.length], ['Plate Loaded Leg Press', 'Lat Pulldown', lat.templateExerciseId, 3]);
  assert.ok(!unstarted.data.exercises.some((e: any) => e.name === 'Lat Pulldown'));

  // One set done in the slot: it stays with the old exercise, the new one is listed right after it.
  await call('PATCH', `/api/workouts/sets/${hack.sets[0].id}`, { weightKg: 100, reps: 8, completed: true });
  const partial = await call('POST', `${url}/swap-exercise`, { from: 'Hack Squat', to: 'Goblet Squat', templateExerciseId: hack.templateExerciseId });
  assert.equal(partial.status, 200);
  const expected = ['Cable Tricep Pushdown', 'Plate Loaded Leg Press', 'Hack Squat', 'Goblet Squat', 'Machine Chest Press', 'Cable Lateral Raises', 'LifeFitness Leg Curl'];
  assert.deepEqual(partial.data.session.exerciseOrder, expected);
  assert.deepEqual(partial.data.exercises.map((e: any) => e.name), expected);
  assert.deepEqual(partial.data.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3, 4, 5, 6]);
  const kept = partial.data.exercises[2];
  assert.deepEqual([kept.name, kept.swappedFrom], ['Hack Squat', null]);
  assert.deepEqual(kept.sets.map((s: any) => [s.setNumber, s.weightKg, s.reps, s.completed]), [[1, 100, 8, true]], 'the done set stays with the exercise it was done on');
  const goblet = partial.data.exercises[3];
  assert.deepEqual([goblet.name, goblet.swappedFrom, goblet.templateExerciseId], ['Goblet Squat', 'Hack Squat', hack.templateExerciseId]);
  assert.deepEqual(goblet.sets.map((s: any) => [s.setNumber, s.completed, s.templateExerciseId]), [[1, false, hack.templateExerciseId], [2, false, hack.templateExerciseId]]);

  const got = (await call('GET', url)).data;
  assert.deepEqual(got.exercises.map((e: any) => e.name), expected);
  assert.equal((await call('DELETE', url)).status, 200);
});

test('workouts: renaming a template exercise follows a custom order in progress', async () => {
  const start = await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-14' });
  const sid = start.data.session.id;
  const url = `/api/workouts/sessions/${sid}`;
  const tplA = (await call('GET', '/api/workouts')).data.templates.find((t: any) => t.code === 'A');
  const hack = tplA.exercises.find((e: any) => e.name === 'Hack Squat');
  const cp = tplA.exercises.find((e: any) => e.name === 'Machine Chest Press');
  const order = ['Cable Lateral Raises', 'Lat Pulldown', 'Hack Squat', 'Cable Tricep Pushdown', 'Machine Chest Press', 'LifeFitness Leg Curl'];
  assert.equal((await call('POST', `${url}/reorder-exercises`, { order })).status, 200);

  // Nothing done yet: the renamed exercise takes the old name's place.
  assert.equal((await call('PATCH', `/api/workouts/exercises/${hack.id}`, { name: 'Pendulum Squat' })).status, 200);
  let d = (await call('GET', url)).data;
  const renamed = ['Cable Lateral Raises', 'Lat Pulldown', 'Pendulum Squat', 'Cable Tricep Pushdown', 'Machine Chest Press', 'LifeFitness Leg Curl'];
  assert.deepEqual(d.session.exerciseOrder, renamed);
  assert.deepEqual(d.exercises.map((e: any) => e.name), renamed, 'the renamed exercise stays in its reordered slot');
  assert.equal(d.exercises[2].sets.length, 3, 'the planned sets follow the new name');

  // A done set stays under the old name: the renamed card comes right before it, where the old card was.
  const cpStart = start.data.exercises.find((e: any) => e.name === 'Machine Chest Press');
  await call('PATCH', `/api/workouts/sets/${cpStart.sets[0].id}`, { weightKg: 40, reps: 10, completed: true });
  assert.equal((await call('PATCH', `/api/workouts/exercises/${cp.id}`, { name: 'Hammer Strength Chest Press' })).status, 200);
  d = (await call('GET', url)).data;
  const both = ['Cable Lateral Raises', 'Lat Pulldown', 'Pendulum Squat', 'Cable Tricep Pushdown', 'Hammer Strength Chest Press', 'Machine Chest Press', 'LifeFitness Leg Curl'];
  assert.deepEqual(d.session.exerciseOrder, both);
  assert.deepEqual(d.exercises.map((e: any) => e.name), both);
  assert.deepEqual(d.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3, 4, 5, 6]);
  const hs = d.exercises[4];
  assert.deepEqual([hs.name, hs.swappedFrom, hs.sets.length, hs.sets.every((s: any) => !s.completed)], ['Hammer Strength Chest Press', null, 2, true], 'the planned sets follow the rename');
  const mc = d.exercises[5];
  assert.deepEqual([mc.name, mc.swappedFrom], ['Machine Chest Press', 'Hammer Strength Chest Press']);
  assert.deepEqual(mc.sets.map((s: any) => [s.weightKg, s.reps, s.completed]), [[40, 10, true]], 'the done set stays with the old name');

  // Put the template back; the workout keeps following it.
  assert.equal((await call('PATCH', `/api/workouts/exercises/${hack.id}`, { name: 'Hack Squat' })).status, 200);
  assert.equal((await call('PATCH', `/api/workouts/exercises/${cp.id}`, { name: 'Machine Chest Press' })).status, 200);
  d = (await call('GET', url)).data;
  assert.deepEqual(d.exercises.map((e: any) => e.name), ['Cable Lateral Raises', 'Lat Pulldown', 'Hack Squat', 'Cable Tricep Pushdown', 'Machine Chest Press', 'LifeFitness Leg Curl']);
  assert.equal(d.exercises[4].sets.length, 3, 'the done and planned sets are one card again');
  assert.equal((await call('DELETE', url)).status, 200);
});

test('workouts: a workout started on the phone stores its exercise order and applies it right away', async () => {
  const tplA = (await call('GET', '/api/workouts')).data.templates.find((t: any) => t.code === 'A');
  const order = ['Cable Tricep Pushdown', 'Machine Chest Press', 'Hack Squat'];
  const sets = tplA.exercises.map((ex: any, i: number) => ({ templateExerciseId: ex.id, exerciseName: ex.name, setNumber: 1, weightKg: 20 + i * 5, reps: 8 }));
  const phone = await call('POST', '/api/workouts/sessions', {
    date: '2026-12-14',
    templateId: tplA.id,
    templateCode: 'A',
    templateName: tplA.name,
    startedAt: new Date().toISOString(),
    sets,
    exerciseOrder: order,
  });
  assert.equal(phone.status, 201);
  const expected = ['Cable Tricep Pushdown', 'Machine Chest Press', 'Hack Squat', 'Lat Pulldown', 'LifeFitness Leg Curl', 'Cable Lateral Raises'];
  assert.deepEqual(phone.data.session.exerciseOrder, order, 'stored as sent');
  assert.deepEqual(phone.data.exercises.map((e: any) => e.name), expected, 'listed first, the rest in template order');
  assert.deepEqual(phone.data.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3, 4, 5]);
  assert.equal(phone.data.setIds.length, sets.length);
  for (const ex of phone.data.exercises) {
    assert.equal(ex.sets.length, 1, `${ex.name}: its planned set`);
    assert.equal(ex.sets[0].completed, false);
    assert.equal(ex.sets[0].weightKg, 20 + tplA.exercises.findIndex((t: any) => t.name === ex.name) * 5, `${ex.name}: the weight planned on the phone`);
  }
  const got = (await call('GET', `/api/workouts/sessions/${phone.data.session.id}`)).data;
  assert.deepEqual(got.exercises.map((e: any) => e.name), expected);
  assert.equal((await call('DELETE', `/api/workouts/sessions/${phone.data.session.id}`)).status, 200);

  // An empty order on the phone is ignored: template order as before.
  const plain = await call('POST', '/api/workouts/sessions', { date: '2026-12-14', templateId: tplA.id, templateCode: 'A', templateName: tplA.name, sets, exerciseOrder: [] });
  assert.equal(plain.status, 201);
  assert.deepEqual(plain.data.session.exerciseOrder, []);
  assert.deepEqual(plain.data.exercises.map((e: any) => e.name), tplA.exercises.map((e: any) => e.name), 'template order');
  assert.equal((await call('DELETE', `/api/workouts/sessions/${plain.data.session.id}`)).status, 200);
});

test('workouts: reordering with an Idempotency-Key answers the same on a repeat, without reordering again', async () => {
  const start = await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-14' });
  const sid = start.data.session.id;
  const url = `/api/workouts/sessions/${sid}/reorder-exercises`;
  const post = (body: unknown, key: string) =>
    fetch(srv.base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: TEST_ORIGIN, 'Idempotency-Key': key }, body: JSON.stringify(body) });
  const first = await post({ order: ['Lat Pulldown', 'Hack Squat'] }, 'reorder-key-0001');
  assert.equal(first.status, 200);
  const firstBody = await first.text();
  // Sent again with the same key (even with another order in the body): the cached answer, and the workout is left as it was.
  const again = await post({ order: ['Cable Tricep Pushdown', 'Machine Chest Press'] }, 'reorder-key-0001');
  assert.equal(again.status, 200);
  assert.equal(await again.text(), firstBody, 'identical cached response');
  const d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(d.session.exerciseOrder, ['Lat Pulldown', 'Hack Squat'], 'the repeat did not apply the new order');
  assert.deepEqual(d.exercises.slice(0, 2).map((e: any) => e.name), ['Lat Pulldown', 'Hack Squat']);
  const badKey = await fetch(srv.base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: TEST_ORIGIN, 'Idempotency-Key': 'bad key!' }, body: JSON.stringify({ order: ['Hack Squat'] }) });
  assert.equal(badKey.status, 400, 'a malformed key is refused');

  // Another session is another request: the same key cannot be used there.
  const other = await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-14', sets: [] });
  assert.equal(other.status, 201);
  assert.notEqual(other.data.session.id, sid);
  const otherUrl = `/api/workouts/sessions/${other.data.session.id}/reorder-exercises`;
  const reused = await fetch(srv.base + otherUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: TEST_ORIGIN, 'Idempotency-Key': 'reorder-key-0001' }, body: JSON.stringify({ order: ['Lat Pulldown', 'Hack Squat'] }) });
  assert.equal(reused.status, 400, 'a key used for another request is refused');
  assert.deepEqual((await call('GET', `/api/workouts/sessions/${other.data.session.id}`)).data.session.exerciseOrder, []);
  assert.equal((await call('DELETE', `/api/workouts/sessions/${other.data.session.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/workouts/sessions/${sid}`)).status, 200);
});

test('workouts: exercises sharing a name are reordered positionally, and renames keep each card in its place', async () => {
  const tpl = await call('POST', '/api/workouts/templates', {
    code: 'DUP',
    name: 'Duplicate names',
    exercises: [
      { name: 'Barbell Row', repMin: 8, repMax: 12 },
      { name: 'Bicep Curl', repMin: 8, repMax: 12 },
      { name: 'Dumbbell Row', repMin: 8, repMax: 12 },
      { name: 'Tricep Pushdown', repMin: 8, repMax: 12 },
    ],
  });
  assert.equal(tpl.status, 201);
  const [row1, curl, row3, tri] = tpl.data.exercises;
  // Two template exercises now share a name.
  assert.equal((await call('PATCH', `/api/workouts/exercises/${row3.id}`, { name: 'Barbell Row' })).status, 200);

  const start = await call('POST', '/api/workouts/sessions', { templateId: tpl.data.id, date: '2026-12-14' });
  assert.equal(start.status, 201);
  const sid = start.data.session.id;
  const url = `/api/workouts/sessions/${sid}/reorder-exercises`;
  assert.deepEqual(
    start.data.exercises.map((e: any) => [e.name, e.templateExerciseId]),
    [['Barbell Row', row1.id], ['Bicep Curl', curl.id], ['Barbell Row', row3.id], ['Tricep Pushdown', tri.id]],
  );
  const row3Set = start.data.exercises.find((e: any) => e.templateExerciseId === row3.id).sets[0];

  // Drag Tricep Pushdown between the two Barbell Rows: each "Barbell Row" entry takes the next card with that name.
  const order = ['Barbell Row', 'Tricep Pushdown', 'Barbell Row', 'Bicep Curl'];
  const re = await call('POST', url, { order });
  assert.equal(re.status, 200);
  assert.deepEqual(re.data.session.exerciseOrder, order);
  assert.deepEqual(
    re.data.exercises.map((e: any) => [e.name, e.templateExerciseId]),
    [['Barbell Row', row1.id], ['Tricep Pushdown', tri.id], ['Barbell Row', row3.id], ['Bicep Curl', curl.id]],
    'the two same-named exercises stay apart, in positional order',
  );
  assert.deepEqual(re.data.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3]);
  assert.ok(re.data.exercises.every((e: any) => e.sets.length === 3 && e.sets.every((s: any) => s.templateExerciseId === e.templateExerciseId)), 'every card keeps its own sets');

  // A single entry takes only the first matching card; the rest keep their previous relative order.
  const partial = await call('POST', url, { order: ['Barbell Row'] });
  assert.equal(partial.status, 200);
  assert.deepEqual(partial.data.exercises.map((e: any) => e.templateExerciseId), [row1.id, curl.id, row3.id, tri.id]);
  // More repeats than cards: kept as sent, and the extra entries simply match nothing.
  const repeats = await call('POST', url, { order: ['Bicep Curl', 'Barbell Row', 'Barbell Row', 'Barbell Row'] });
  assert.equal(repeats.status, 200);
  assert.deepEqual(repeats.data.session.exerciseOrder, ['Bicep Curl', 'Barbell Row', 'Barbell Row', 'Barbell Row']);
  assert.deepEqual(
    repeats.data.exercises.map((e: any) => [e.name, e.templateExerciseId]),
    [['Bicep Curl', curl.id], ['Barbell Row', row1.id], ['Barbell Row', row3.id], ['Tricep Pushdown', tri.id]],
  );
  assert.equal((await call('POST', url, { order: Array.from({ length: 101 }, () => 'Barbell Row') })).status, 400, 'the 100-entry cap counts repeats');
  assert.equal((await call('POST', url, { order: ['Barbell Row', 'Barbell Row', 'Bicep Curl', 'Tricep Pushdown'] })).status, 200);

  // Rename the second Barbell Row: only its own place in the order changes; the first keeps its entry and place.
  assert.equal((await call('PATCH', `/api/workouts/exercises/${row3.id}`, { name: 'Pendlay Row' })).status, 200);
  let d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(d.session.exerciseOrder, ['Barbell Row', 'Pendlay Row', 'Bicep Curl', 'Tricep Pushdown']);
  assert.deepEqual(d.exercises.map((e: any) => e.templateExerciseId), [row1.id, row3.id, curl.id, tri.id]);

  // Rename it back: it lines up with the other Barbell Row again.
  assert.equal((await call('PATCH', `/api/workouts/exercises/${row3.id}`, { name: 'Barbell Row' })).status, 200);
  d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(d.session.exerciseOrder, ['Barbell Row', 'Barbell Row', 'Bicep Curl', 'Tricep Pushdown']);

  // One set of the second Barbell Row done, then renamed: the new name (planned sets) goes before it, the done set
  // keeps the old name, and the other Barbell Row stays at the top.
  assert.equal((await call('PATCH', `/api/workouts/sets/${row3Set.id}`, { completed: true, weightKg: 50, reps: 8 })).status, 200);
  assert.equal((await call('PATCH', `/api/workouts/exercises/${row3.id}`, { name: 'Pendlay Row' })).status, 200);
  d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(d.session.exerciseOrder, ['Barbell Row', 'Pendlay Row', 'Barbell Row', 'Bicep Curl', 'Tricep Pushdown']);
  assert.deepEqual(
    d.exercises.map((e: any) => [e.name, e.templateExerciseId, e.swappedFrom]),
    [
      ['Barbell Row', row1.id, null],
      ['Pendlay Row', row3.id, null],
      ['Barbell Row', row3.id, 'Pendlay Row'],
      ['Bicep Curl', curl.id, null],
      ['Tricep Pushdown', tri.id, null],
    ],
  );
  assert.deepEqual(d.exercises[1].sets.map((s: any) => s.completed), [false, false], 'planned sets follow the rename');
  assert.deepEqual(d.exercises[2].sets.map((s: any) => [s.id, s.completed]), [[row3Set.id, true]], 'the done set stays under the old name');

  // Clean up the test template and workout.
  assert.equal((await call('DELETE', `/api/workouts/sessions/${sid}`)).status, 200);
  assert.equal((await call('DELETE', `/api/workouts/templates/${tpl.data.id}`)).status, 200);
});

test('workouts: renaming a template exercise never touches a free workout (or another template) with an exercise of the same name', async () => {
  const templates = (await call('GET', '/api/workouts')).data.templates;
  const tplA = templates.find((t: any) => t.code === 'A');
  const tplB = templates.find((t: any) => t.code === 'B');
  const hack = tplA.exercises.find((e: any) => e.name === 'Hack Squat');

  // An active free workout (no template) with an extra exercise named like template A's exercise, reordered.
  const free = await call('POST', '/api/workouts/sessions', { empty: true, date: '2026-12-14' });
  assert.equal(free.status, 201);
  const freeId = free.data.session.id;
  assert.equal(free.data.session.templateId, null);
  const doneSet = await call('POST', `/api/workouts/sessions/${freeId}/sets`, { exerciseName: 'Hack Squat', weightKg: 80, reps: 8, completed: true });
  const plannedSet = await call('POST', `/api/workouts/sessions/${freeId}/sets`, { exerciseName: 'Hack Squat', weightKg: 85, reps: 8, completed: false });
  assert.equal((await call('POST', `/api/workouts/sessions/${freeId}/sets`, { exerciseName: 'Cable Curl', weightKg: 15, reps: 12, completed: true })).status, 201);
  const freeOrder = ['Cable Curl', 'Hack Squat'];
  assert.equal((await call('POST', `/api/workouts/sessions/${freeId}/reorder-exercises`, { order: freeOrder })).status, 200);

  // A workout of another template (B) with a free extra exercise of that name: also not template A's exercise.
  const onB = await call('POST', '/api/workouts/sessions', { templateId: tplB.id, date: '2026-12-14', sets: [] });
  assert.equal(onB.status, 201);
  const bId = onB.data.session.id;
  assert.equal((await call('POST', `/api/workouts/sessions/${bId}/sets`, { exerciseName: 'Hack Squat', weightKg: 70, reps: 8, completed: true })).status, 201);
  const bOrder = ['Hack Squat', ...onB.data.exercises.map((e: any) => e.name)];
  assert.equal((await call('POST', `/api/workouts/sessions/${bId}/reorder-exercises`, { order: bOrder })).status, 200);

  // A workout of template A itself does follow the rename, in its reordered place.
  const onA = await call('POST', '/api/workouts/sessions', { templateId: tplA.id, date: '2026-12-14', sets: [] });
  assert.equal(onA.status, 201);
  const aId = onA.data.session.id;
  const aOrder = ['Cable Tricep Pushdown', 'Hack Squat', 'Machine Chest Press', 'Lat Pulldown', 'LifeFitness Leg Curl', 'Cable Lateral Raises'];
  assert.equal((await call('POST', `/api/workouts/sessions/${aId}/reorder-exercises`, { order: aOrder })).status, 200);

  assert.equal((await call('PATCH', `/api/workouts/exercises/${hack.id}`, { name: 'Pendulum Squat' })).status, 200);

  const f = (await call('GET', `/api/workouts/sessions/${freeId}`)).data;
  assert.deepEqual(f.session.exerciseOrder, freeOrder, 'the free workout keeps its order');
  assert.deepEqual(f.exercises.map((e: any) => [e.name, e.sortOrder]), [['Cable Curl', 0], ['Hack Squat', 1]], 'its exercises are not renamed');
  assert.deepEqual(f.exercises[1].sets.map((s: any) => [s.id, s.exerciseName, s.completed]), [[doneSet.data.id, 'Hack Squat', true], [plannedSet.data.id, 'Hack Squat', false]], 'its done and planned sets are untouched');
  assert.equal((await call('GET', `/api/workouts/sessions/${freeId}`)).data.session.exerciseOrder.includes('Pendulum Squat'), false);

  const b = (await call('GET', `/api/workouts/sessions/${bId}`)).data;
  assert.deepEqual(b.session.exerciseOrder, bOrder, 'a workout of another template keeps its order');
  assert.deepEqual([b.exercises[0].name, b.exercises[0].sortOrder, b.exercises[0].sets[0].weightKg], ['Hack Squat', 0, 70], 'the extra exercise of the same name stays first and unchanged');

  const a = (await call('GET', `/api/workouts/sessions/${aId}`)).data;
  assert.deepEqual(a.session.exerciseOrder, ['Cable Tricep Pushdown', 'Pendulum Squat', 'Machine Chest Press', 'Lat Pulldown', 'LifeFitness Leg Curl', 'Cable Lateral Raises'], 'the template A workout follows the rename');
  assert.deepEqual(a.exercises.map((e: any) => e.name), a.session.exerciseOrder);

  // Put the template back: the template A workout follows again.
  assert.equal((await call('PATCH', `/api/workouts/exercises/${hack.id}`, { name: 'Hack Squat' })).status, 200);
  const back = (await call('GET', `/api/workouts/sessions/${aId}`)).data;
  assert.deepEqual(back.session.exerciseOrder, aOrder);
  assert.equal((await call('GET', `/api/workouts/sessions/${freeId}`)).data.session.exerciseOrder.join('|'), freeOrder.join('|'));

  assert.equal((await call('DELETE', `/api/workouts/sessions/${freeId}`)).status, 200);
  assert.equal((await call('DELETE', `/api/workouts/sessions/${bId}`)).status, 200);
  assert.equal((await call('DELETE', `/api/workouts/sessions/${aId}`)).status, 200);
});

test('workouts: deleting the last set of a reordered extra exercise removes it from the order, and re-adding it appends it', async () => {
  const start = await call('POST', '/api/workouts/sessions', { templateCode: 'A', date: '2026-12-14' });
  const sid = start.data.session.id;
  const url = `/api/workouts/sessions/${sid}/reorder-exercises`;
  const templateNames = start.data.exercises.map((e: any) => e.name);

  // An extra exercise (in no template) with two sets, moved to the top of the workout.
  const s1 = await call('POST', `/api/workouts/sessions/${sid}/sets`, { exerciseName: 'Cable Curl', weightKg: 15, reps: 12, completed: true });
  const s2 = await call('POST', `/api/workouts/sessions/${sid}/sets`, { exerciseName: 'Cable Curl', weightKg: 17.5, reps: 10, completed: false });
  assert.equal(s1.status, 201);
  assert.equal(s2.status, 201);
  const order = ['Cable Curl', ...templateNames];
  assert.equal((await call('POST', url, { order })).status, 200);

  // Deleting one of its two sets keeps it in the order (it still has a card).
  assert.equal((await call('DELETE', `/api/workouts/sets/${s1.data.id}`)).status, 200);
  let d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(d.session.exerciseOrder, order, 'still listed while a set remains');
  assert.deepEqual(d.exercises.map((e: any) => e.name), order);

  // Deleting its last set removes its name from the order: the empty extra card is gone, the template order stays.
  assert.equal((await call('DELETE', `/api/workouts/sets/${s2.data.id}`)).status, 200);
  d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(d.session.exerciseOrder, templateNames, 'the empty extra exercise left the order');
  assert.deepEqual(d.exercises.map((e: any) => e.name), templateNames);
  assert.deepEqual(d.exercises.map((e: any) => e.sortOrder), [0, 1, 2, 3, 4, 5]);

  // Adding that exercise again appends it at the end, like the app does.
  assert.equal((await call('POST', `/api/workouts/sessions/${sid}/sets`, { exerciseName: 'Cable Curl', weightKg: 20, reps: 10, completed: true })).status, 201);
  d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(d.session.exerciseOrder, templateNames, 'the stored order was pruned');
  assert.deepEqual(d.exercises.map((e: any) => e.name), [...templateNames, 'Cable Curl'], 're-added at the end');
  assert.equal(d.exercises.at(-1).sortOrder, 6);

  // A template exercise of the workout keeps its order entry even with no sets left: it is still a card.
  const cp = d.exercises.find((e: any) => e.name === 'Machine Chest Press');
  for (const s of cp.sets) assert.equal((await call('DELETE', `/api/workouts/sets/${s.id}`)).status, 200);
  d = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.ok(d.session.exerciseOrder.includes('Machine Chest Press'), 'a template exercise stays in the order');
  assert.ok(d.exercises.some((e: any) => e.name === 'Machine Chest Press' && e.sets.length === 0));

  // A finished workout keeps its order when a set is deleted (reopening it does not resurrect a stale entry).
  const extra = d.exercises.at(-1);
  assert.equal((await call('PATCH', `/api/workouts/sessions/${sid}`, { completed: true })).status, 200);
  assert.equal((await call('DELETE', `/api/workouts/sets/${extra.sets[0].id}`)).status, 200);
  const finished = (await call('GET', `/api/workouts/sessions/${sid}`)).data;
  assert.deepEqual(finished.session.exerciseOrder, templateNames, 'a finished workout order is unchanged');
  assert.equal((await call('DELETE', `/api/workouts/sessions/${sid}`)).status, 200);
});

test('biometrics: upsert a day, series with rolling average and lean mass', async () => {
  const days = [
    ['2026-12-07', 79.8],
    ['2026-12-08', 79.6],
    ['2026-12-10', 79.2],
    ['2026-12-12', 78.9],
    [TODAY, 78.6],
  ] as const;
  for (const [d, w] of days) assert.equal((await call('PUT', `/api/metrics/${d}`, { weightKg: w })).status, 200);
  const m = await call('PUT', `/api/metrics/${TODAY}`, { waistCm: 116.5, steps: 4200, notes: 'cold day' });
  assert.equal(m.data.weightKg, 78.6, 'other fields kept');
  assert.equal(m.data.waistCm, 116.5);
  assert.ok(!('creatineAm' in m.data), 'supplement ticks live in supplement_logs now');
  const bf = await call('PUT', '/api/metrics/2026-12-10', { bodyFatPct: 24 });
  assert.equal(bf.data.bodyFatPct, 24);
  assert.equal((await call('PUT', `/api/metrics/${TODAY}`, { weightKg: 5 })).status, 400);
  assert.equal((await call('PUT', '/api/metrics/2026-13-01', { weightKg: 100 })).status, 400);
  assert.equal((await call('PUT', `/api/metrics/${TODAY}`, { steps: null })).data.steps, null, 'null clears');
  await call('PUT', `/api/metrics/${TODAY}`, { steps: 4200 });

  const r = (await call('GET', `/api/metrics?range=14d&date=${TODAY}`)).data;
  assert.equal(r.range, '14d');
  assert.equal(r.points.length, 14);
  const last = r.points[r.points.length - 1];
  assert.equal(last.weightKg, 78.6);
  assert.equal(last.avg7, Math.round(((79.8 + 79.6 + 79.2 + 78.9 + 78.6) / 5) * 100) / 100);
  assert.equal(last.bodyFatPct, 24);
  assert.equal(last.bodyFatEstimated, true);
  assert.equal(last.leanMassKg, Math.round(78.6 * 0.76 * 100) / 100);
  assert.equal(r.points.find((p: any) => p.date === '2026-12-07').bodyFatPct, 25, 'baseline before the first measurement');
  assert.equal(r.entries[0].logDate, TODAY);
  assert.equal(r.status.targets.waist.deltaCm, -3.5, 'vs baseline waist 120');
  assert.equal(r.status.targets.weight.target, 75);
  assert.ok(r.status.targets.weight.progress > 0);
  assert.equal(r.status.baseline.leanMassKg, 60);
  assert.equal((await call('GET', `/api/metrics?range=all&date=${TODAY}`)).data.range, 'all');
  assert.equal((await call('GET', `/api/metrics/${TODAY}`)).data.steps, 4200);
});

test('photos: upload (JSON and multipart), serve with auth, reject non-images, delete', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
  const up = await call('POST', '/api/photos', { date: TODAY, pose: 'front', notes: 'week 2', data: `data:image/png;base64,${png.toString('base64')}` });
  assert.equal(up.status, 201);
  assert.equal(up.data.mimeType, 'image/png');
  assert.match(up.data.url, new RegExp(`^/api/photos/${up.data.id}/file\\?v=[0-9a-f]{16}$`));
  assert.ok(fs.existsSync(path.join(dataDir, 'photos', up.data.filename)));

  const file = await fetch(srv.base + up.data.url, { headers: { Cookie: cookie } });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'image/png');
  assert.equal(file.headers.get('cache-control'), 'private, no-cache', 'the browser asks before showing its copy');
  const etag = file.headers.get('etag')!;
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  assert.equal((await fetch(srv.base + up.data.url)).status, 401, 'needs a session');
  const again = await fetch(srv.base + up.data.url, { headers: { Cookie: cookie, 'If-None-Match': etag } });
  assert.equal(again.status, 304);
  assert.equal((await again.arrayBuffer()).byteLength, 0);
  assert.equal((await fetch(srv.base + up.data.url, { headers: { 'If-None-Match': etag } })).status, 401, 'a kept copy is no pass');

  // Multipart with a JPEG.
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 7)]);
  const form = new FormData();
  form.append('date', TODAY);
  form.append('pose', 'side');
  form.append('file', new Blob([jpeg], { type: 'image/jpeg' }), 'me.jpg');
  const mp = await fetch(srv.base + '/api/photos', { method: 'POST', headers: { Cookie: cookie, Origin: TEST_ORIGIN }, body: form });
  assert.equal(mp.status, 201);
  const mpData = (await mp.json()) as any;
  assert.equal(mpData.pose, 'side');
  assert.equal(mpData.mimeType, 'image/jpeg');
  const back = Buffer.from(await (await fetch(srv.base + mpData.url, { headers: { Cookie: cookie } })).arrayBuffer());
  assert.deepEqual(back, jpeg);

  // WebP passes; text and SVG pretending to be images do not.
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);
  assert.equal((await call('POST', '/api/photos', { date: TODAY, data: webp.toString('base64') })).status, 201);
  assert.equal((await call('POST', '/api/photos', { date: TODAY, data: Buffer.from('<svg onload=alert(1)>').toString('base64') })).status, 400);
  assert.equal((await call('POST', '/api/photos', { date: TODAY, data: '' })).status, 400);
  assert.equal((await call('POST', '/api/photos', { date: TODAY, pose: 'upside-down', data: png.toString('base64') })).status, 400);
  // Over 10 MB.
  const big = Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024 + 10)]);
  assert.equal((await call('POST', '/api/photos', { date: TODAY, data: big.toString('base64') })).status, 413);

  // A small copy for the overview: sent along with the photo, or made later for one that has none.
  const small = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 3)]);
  const smallFile = (p: any) => path.join(dataDir, 'photos', p.filename.replace(/\.\w+$/, '.small.jpg'));
  const bytes = async (url: string) => Buffer.from(await (await fetch(srv.base + url, { headers: { Cookie: cookie } })).arrayBuffer());
  form.append('preview', new Blob([small], { type: 'image/jpeg' }), 'preview.jpg');
  const both = (await (await fetch(srv.base + '/api/photos', { method: 'POST', headers: { Cookie: cookie, Origin: TEST_ORIGIN }, body: form })).json()) as any;
  assert.deepEqual(await bytes(both.url), jpeg, 'the photo itself is kept as it was sent');
  assert.deepEqual(await bytes(both.previewUrl), small);
  assert.equal((await call('DELETE', `/api/photos/${both.id}`)).status, 200);
  assert.ok(!fs.existsSync(smallFile(both)), 'the small copy goes with the photo');
  assert.equal(up.data.previewUrl, null);
  assert.equal((await fetch(srv.base + `${up.data.url}&size=small`, { headers: { Cookie: cookie } })).status, 404);
  const version = new URL(up.data.url, srv.base).searchParams.get('v');
  const put = (body: object) => call('PUT', `/api/photos/${up.data.id}/preview`, body);
  assert.equal((await put({ version: '0'.repeat(16), data: small.toString('base64') })).status, 409, 'made from another photo');
  assert.equal((await put({ version, data: png.toString('base64') })).status, 400, 'only a JPEG');
  assert.equal((await put({ version, data: Buffer.concat([small, Buffer.alloc(401 * 1024)]).toString('base64') })).status, 400, 'not small');
  const kept = await put({ version, data: small.toString('base64') });
  assert.equal(kept.data.previewUrl, `${up.data.url}&size=small`);
  assert.deepEqual(await bytes(kept.data.previewUrl), small);
  assert.deepEqual(await bytes(up.data.url), png);

  const list = (await call('GET', '/api/photos')).data.photos;
  assert.equal(list.length, 3);
  assert.equal((await call('PATCH', `/api/photos/${up.data.id}`, { notes: 'front, relaxed' })).data.notes, 'front, relaxed');
  assert.equal((await call('DELETE', `/api/photos/${up.data.id}`)).status, 200);
  assert.ok(!fs.existsSync(path.join(dataDir, 'photos', up.data.filename)), 'file removed');
  assert.ok(!fs.existsSync(smallFile(up.data)), 'and its small copy');
  assert.equal((await fetch(srv.base + up.data.url, { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await fetch(srv.base + '/api/photos/..%2F..%2Fetc/file', { headers: { Cookie: cookie } })).status, 404);
});

test('Mounjaro: shots, day counter, correlation with intake', async () => {
  const s1 = await call('POST', '/api/mounjaro', { injectedAt: '2026-12-05', doseMg: 2.5, site: 'abdomen left', appetiteScore: 2, sideEffectScore: 1 });
  assert.equal(s1.status, 201);
  const s2 = await call('POST', '/api/mounjaro', { injectedAt: YESTERDAY, doseMg: 5, site: 'thigh right' });
  assert.equal(s2.data.doseMg, 5);
  assert.equal((await call('POST', '/api/mounjaro', { injectedAt: TODAY, doseMg: 5, appetiteScore: 9 })).status, 400);
  assert.equal((await call('POST', '/api/mounjaro', { injectedAt: TODAY })).status, 400);
  const m = (await call('GET', `/api/mounjaro?date=${TODAY}`)).data;
  assert.equal(m.status.daysSinceLastShot, 1);
  assert.equal(m.status.dayLabel, 'Day 1');
  assert.equal(m.status.lastShot.site, 'thigh right');
  assert.equal(m.status.nextShotDue, addDays(YESTERDAY, 7));
  assert.equal(m.logs.length, 2);
  assert.equal(m.correlation.length, 7);
  assert.equal(m.correlation[0].days, 1, 'yesterday (shot day) had food logged');
  assert.equal(m.correlation[1].days, 1, 'today (day 1) has food logged');
  const p = await call('PATCH', `/api/mounjaro/${s1.data.id}`, { notes: 'first shot' });
  assert.equal(p.data.notes, 'first shot');
  assert.equal((await call('DELETE', `/api/mounjaro/${s1.data.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/mounjaro/${s1.data.id}`)).status, 404);

  // The day that is really today is not over: its half day of food is no average yet.
  const now = (await import('../src/time.ts')).localDay();
  const shot = (await call('POST', '/api/mounjaro', { injectedAt: now, doseMg: 5 })).data;
  const food = (await call('POST', '/api/food/log', { date: now, mealSlot: 'breakfast', label: 'Toast', kcal: 200, proteinG: 8, carbsG: 30, fatG: 4, saveToLibrary: false })).data;
  assert.equal((await call('GET', `/api/mounjaro?date=${now}`)).data.correlation[0].days, 1, 'only the shot day that is over');
  await call('DELETE', `/api/mounjaro/${shot.id}`);
  await call('DELETE', `/api/food/log/${food.id}`);
});

test('shopping: add, check, generate, clear', async () => {
  const add = await call('POST', '/api/shopping', { name: 'Kipfilet', category: 'meat_protein', quantity: '2 packs' });
  assert.equal(add.status, 201);
  assert.equal(add.data.checked, false);
  const again = await call('POST', '/api/shopping', { name: 'kipfilet', category: 'meat_protein' });
  assert.equal(again.data.id, add.data.id, 'no duplicates');
  const checked = await call('PATCH', `/api/shopping/${add.data.id}`, { checked: true });
  assert.equal(checked.data.checked, true);
  assert.equal((await call('POST', '/api/shopping', { name: 'X', category: 'toys' })).status, 400);

  const cleared = await call('POST', '/api/shopping/clear-checked', {});
  assert.equal(cleared.data.removed, 1);
  // Empty the list, then generate from staples, frequent foods and saved meals.
  for (const i of (await call('GET', '/api/shopping')).data.items) await call('DELETE', `/api/shopping/${i.id}`);
  assert.equal((await call('GET', '/api/shopping')).data.items.length, 0);
  const g = await call('POST', '/api/shopping/generate', { sources: ['staples', 'saved_meals'] });
  assert.equal(g.status, 200);
  assert.ok(g.data.added >= 3);
  assert.ok(g.data.items.some((i: any) => i.name === 'Whey Protein Isolate'));
  assert.ok(g.data.groups.some((gr: any) => gr.category === 'supplements'));
  const g2 = await call('POST', '/api/shopping/generate', { source: 'staples' });
  assert.equal(g2.data.added, 0, 'already on the list');
  assert.equal((await call('POST', '/api/shopping/generate', { source: 'magic' })).status, 400);
  // "frequent" uses the last 14 days relative to the server's today; it may add nothing in this fixed-date test.
  assert.equal((await call('POST', '/api/shopping/generate', { source: 'frequent', limit: 5 })).status, 200);
});

test('pantry: add one or many, edit, use, clear expired, delete', async () => {
  const { localDay } = await import('../src/time.ts');
  const today = localDay();
  assert.deepEqual((await call('GET', '/api/pantry')).data, { items: [], groups: [], useSoon: [], total: 0 });
  const melk = await call('POST', '/api/pantry', { name: 'Halfvolle melk', size: '1 L', category: 'dairy', expiresOn: addDays(today, 1) });
  assert.equal(melk.status, 201);
  assert.equal(melk.data.location, 'fridge');
  assert.equal(melk.data.status, 'use_soon');
  const many = await call('POST', '/api/pantry', {
    items: [
      { name: 'Eieren', count: 1, size: '10 st', category: 'dairy', expiresOn: addDays(today, 20) },
      { name: 'Oud brood', boughtOn: addDays(today, -6), expiresOn: addDays(today, -2) },
    ],
  });
  assert.equal(many.status, 201);
  assert.equal(many.data.added, 2);
  assert.equal((await call('POST', '/api/pantry', { name: 'X', location: 'garage' })).status, 400);
  assert.equal((await call('POST', '/api/pantry', { items: [] })).status, 400);

  const list = (await call('GET', '/api/pantry')).data;
  assert.equal(list.total, 3);
  assert.deepEqual(list.useSoon.map((i: any) => i.status), ['expired', 'use_soon']);

  const eggs = many.data.items[0];
  assert.equal((await call('PATCH', `/api/pantry/${eggs.id}`, { count: 3, location: 'cupboard' })).data.count, 3);
  const used = await call('POST', `/api/pantry/${eggs.id}/use`, {});
  assert.equal(used.data.item.count, 2);
  const gone = await call('POST', `/api/pantry/${melk.data.id}/use`, { addToShoppingList: true });
  assert.equal(gone.data.usedUp, true);
  assert.ok((await call('GET', '/api/shopping')).data.items.some((i: any) => i.name === 'Halfvolle melk' && i.quantity === '1 L'));

  assert.equal((await call('POST', '/api/pantry/clear-expired', {})).data.removed, 1);
  assert.equal((await call('DELETE', `/api/pantry/${eggs.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/pantry/${eggs.id}`)).status, 404);
  assert.equal((await call('GET', '/api/pantry')).data.total, 0);
});

test('from the shop to the pantry: put away, known aisles, and a generated list without what is at home', async () => {
  const { localDay } = await import('../src/time.ts');
  const { sameFood } = await import('../src/shopping.ts');
  const today = localDay();
  const before = (await call('GET', '/api/shopping')).data.items.map((i: any) => i.id);
  const buy = async (name: string, category: string, quantity = '') => (await call('POST', '/api/shopping', { name, category, quantity })).data.id;
  const chicken = await buy('Kippendijen', 'meat_protein', '2 × 500 g');
  const soap = await buy('Handzeep', 'pantry');
  const away = '/api/shopping/put-away';

  // All or nothing: a mistake in the second leaves the first where it was.
  assert.equal((await call('POST', away, { items: [{ id: chicken }, { id: 99999 }] })).status, 404);
  assert.equal((await call('POST', away, { items: [{ id: chicken }, { id: soap, location: 'garage' }] })).status, 400);
  assert.equal((await call('POST', away, { items: [{ id: chicken, expiresOn: addDays(today, -1) }] })).status, 400);
  assert.equal((await call('POST', away, { items: [] })).status, 400);
  assert.ok((await call('GET', '/api/shopping')).data.items.some((i: any) => i.id === chicken));
  assert.equal((await call('GET', '/api/pantry')).data.total, 0);

  const r = await call('POST', away, { items: [{ id: chicken, count: 2, size: '500 g', location: 'freezer' }, { id: soap, keep: false }] });
  assert.deepEqual(r.data, { added: 1, merged: 0, removed: 2 });
  const home = (await call('GET', '/api/pantry')).data;
  assert.deepEqual(home.items.map((i: any) => [i.name, i.category, i.count, i.size, i.location, i.expiresOn]), [['Kippendijen', 'meat_protein', 2, '500 g', 'freezer', null]]);
  const list = (await call('GET', '/api/shopping')).data;
  assert.deepEqual(list.items.map((i: any) => i.id), before);
  assert.equal(list.aisles.kippendijen, 'meat_protein', 'the pantry knows the aisle');
  assert.equal(list.aisles['whey protein isolate'], 'supplements', 'and so does the library');

  // At home (and not past its date) stays off the list, when asked.
  for (const i of list.items) await call('DELETE', `/api/shopping/${i.id}`);
  const whey = (await call('POST', '/api/pantry', { name: 'whey protein isolates' })).data;
  const skip = await call('POST', '/api/shopping/generate', { source: 'staples', skipAtHome: true });
  assert.deepEqual(skip.data.atHome, ['Whey Protein Isolate']);
  assert.ok(!skip.data.items.some((i: any) => i.name === 'Whey Protein Isolate'));
  await call('PATCH', `/api/pantry/${whey.id}`, { boughtOn: addDays(today, -9), expiresOn: addDays(today, -1) });
  assert.deepEqual((await call('POST', '/api/shopping/generate', { source: 'staples', skipAtHome: true })).data.atHome, [], 'past its date does not count');
  const all = await call('POST', '/api/shopping/generate', { source: 'staples' });
  assert.equal(all.data.atHome, undefined, 'callers that do not ask get what they always got');
  assert.ok(all.data.items.some((i: any) => i.name === 'Whey Protein Isolate'));
  assert.equal(sameFood('Chicken breasts'), sameFood('chicken Breast'));
  assert.equal(sameFood('Tomatoes'), sameFood('tomato'));
  assert.notEqual(sameFood('Rice'), sameFood('Rice cakes'));
  for (const i of (await call('GET', '/api/pantry')).data.items) await call('DELETE', `/api/pantry/${i.id}`);
});

test('hydration: log drinks by type, day summary, 7-day average, delete', async () => {
  const empty = (await call('GET', `/api/hydration?date=${TODAY}`)).data;
  assert.deepEqual([empty.totalMl, empty.goalMl, empty.progress, empty.byType, empty.entries], [0, 2500, 0, [], []]);
  assert.equal(empty.week.avgMl, null);
  assert.deepEqual(empty.drinkTypes.map((d: any) => d.type), ['water', 'coffee', 'coke_zero', 'tea', 'sparkling_water', 'electrolytes', 'other']);
  assert.deepEqual(empty.drinkTypes.find((d: any) => d.type === 'coke_zero'), { type: 'coke_zero', label: 'Coke Zero', presets: [330] });

  const water = await call('POST', '/api/hydration', { date: TODAY, drinkType: 'water', amountMl: 500 });
  assert.equal(water.status, 201);
  assert.deepEqual([water.data.logDate, water.data.drinkType, water.data.amountMl, water.data.label], [TODAY, 'water', 500, '']);
  await call('POST', '/api/hydration', { date: TODAY, drinkType: 'water', amountMl: 250 });
  await call('POST', '/api/hydration', { date: TODAY, drinkType: 'coffee', amountMl: 200, label: 'Flat white' });
  await call('POST', '/api/hydration', { date: TODAY, drinkType: 'coffee', amountMl: '200' });
  const coke = await call('POST', '/api/hydration', { date: TODAY, drinkType: 'coke_zero', amountMl: 330 });
  // Earlier days: 2 L and 3 L logged, the rest of the week empty; older drinks fall outside the week.
  await call('POST', '/api/hydration', { date: YESTERDAY, drinkType: 'water', amountMl: 2000 });
  await call('POST', '/api/hydration', { date: addDays(TODAY, -3), drinkType: 'tea', amountMl: 3000 });
  await call('POST', '/api/hydration', { date: addDays(TODAY, -8), drinkType: 'water', amountMl: 1000 });

  for (const bad of [
    { date: TODAY, drinkType: 'beer', amountMl: 330 },
    { date: TODAY, drinkType: 'water', amountMl: 0 },
    { date: TODAY, drinkType: 'water', amountMl: 3001 },
    { date: TODAY, drinkType: 'water', amountMl: 12.5 },
    { date: TODAY, drinkType: 'water' },
    { date: '2026-13-01', drinkType: 'water', amountMl: 250 },
    { date: TODAY, drinkType: 'other', amountMl: 250, label: 'x'.repeat(61) },
  ]) assert.equal((await call('POST', '/api/hydration', bad)).status, 400, JSON.stringify(bad));
  // No date: today on the server.
  const noDate = await call('POST', '/api/hydration', { drinkType: 'other', amountMl: 100, label: 'Broth' });
  assert.equal(noDate.status, 201);
  assert.match(noDate.data.logDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(noDate.data.label, 'Broth');
  assert.equal((await call('DELETE', `/api/hydration/${noDate.data.id}`)).status, 200);

  // One tap: the usual glasses, until something is logged three times on earlier days. The buttons keep their order.
  const quick = async () => (await call('GET', `/api/hydration?date=${TODAY}`)).data.quick.map((q: any) => `${q.label || q.drinkType} ${q.amountMl}`);
  assert.deepEqual(await quick(), ['water 250', 'water 500', 'coffee 200', 'coke_zero 330']);
  const bottles: number[] = [];
  for (const [ago, drinkType, amountMl, label] of [[9, 'water', 750, ''], [10, 'water', 750, ''], [11, 'water', 750, ''], [9, 'coffee', 180, 'Flat white'], [10, 'coffee', 180, 'flat white'], [11, 'coffee', 180, 'Flat white'], [9, 'tea', 300, ''], [10, 'tea', 300, ''], [40, 'tea', 300, '']])
    bottles.push((await call('POST', '/api/hydration', { date: addDays(TODAY, -Number(ago)), drinkType, amountMl, label })).data.id);
  assert.deepEqual((await quick()).map((q: string) => q.toLowerCase()), ['water 250', 'water 500', 'water 750', 'flat white 180'], 'tea was only there twice in 30 days');
  assert.deepEqual((await call('GET', `/api/dashboard?date=${TODAY}`)).data.hydration.quick.length, 4);
  for (const id of bottles) await call('DELETE', `/api/hydration/${id}`);

  const day = (await call('GET', `/api/hydration?date=${TODAY}`)).data;
  assert.equal(day.totalMl, 1480);
  assert.equal(day.progress, 0.59);
  assert.equal(day.remainingMl, 1020);
  assert.deepEqual(
    day.byType.map((t: any) => [t.drinkType, t.label, t.totalMl, t.count]),
    [
      ['water', 'Water', 750, 2],
      ['coffee', 'Coffee', 400, 2],
      ['coke_zero', 'Coke Zero', 330, 1],
    ],
  );
  assert.equal(day.entries.length, 5);
  assert.equal(day.entries[2].label, 'Flat white');
  assert.deepEqual([day.week.from, day.week.to, day.week.days.length], [addDays(TODAY, -7), YESTERDAY, 7]);
  assert.equal(day.week.daysLogged, 2);
  assert.equal(day.week.avgMl, 2500, 'average over the days logged');
  assert.equal(day.week.daysAtGoal, 1);
  assert.equal(day.week.days.at(-1).totalMl, 2000);

  // Undo / delete.
  assert.equal((await call('DELETE', `/api/hydration/${coke.data.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/hydration/${coke.data.id}`)).status, 404);
  assert.equal((await call('DELETE', '/api/hydration/abc')).status, 404);
  assert.equal((await call('GET', `/api/hydration?date=${TODAY}`)).data.totalMl, 1150);
  assert.equal((await call('GET', '/api/hydration?date=nope')).status, 400);
  assert.equal((await call('PUT', '/api/hydration')).status, 405);
});

test('supplements & medications: set up, tick per slot, archive keeps history, reminders', async () => {
  const cre = await call('POST', '/api/supplements', { name: 'Creatine', doseAmount: 5, doseUnit: 'g', schedule: 'am_pm', remindAfterHour: 18 });
  assert.equal(cre.status, 201, JSON.stringify(cre.data));
  assert.deepEqual(cre.data.slots.map((s: any) => [s.label, s.remindAfterHour]), [['AM', 18], ['PM', 18]]);
  assert.equal(cre.data.dose, '5 g');
  const [am, pm] = cre.data.slots;
  const med = (await call('POST', '/api/supplements', { name: 'Thyroxine', kind: 'medication', doseAmount: 50, doseUnit: 'µg', slots: [{ label: 'Morning', remindAfterHour: 9 }] })).data;
  assert.equal(med.schedule, 'custom');
  assert.equal(med.kind, 'medication');
  for (const bad of [{}, { name: 'X', kind: 'potion' }, { name: 'X', schedule: 'custom' }, { name: 'X', slots: [{ label: 'A' }, { label: 'a' }] }, { name: 'X', remindAfterHour: 24 }]) {
    assert.equal((await call('POST', '/api/supplements', bad)).status, 400, JSON.stringify(bad));
  }

  // Tick AM today; an item with two slots needs a slot.
  const t = await call('PUT', '/api/supplements/log', { date: TODAY, supplementId: cre.data.id, slotId: am.id });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  assert.deepEqual(t.data.item.slots.map((s: any) => s.taken), [true, false]);
  assert.equal((await call('PUT', '/api/supplements/log', { date: TODAY, supplementId: cre.data.id })).status, 400);
  assert.equal((await call('PUT', '/api/supplements/log', { date: TODAY, supplementId: cre.data.id, slotId: med.slots[0].id })).status, 400, "another item's slot");
  assert.equal((await call('PUT', '/api/supplements/log', { date: TODAY, supplementId: med.id })).data.item.slots[0].taken, true, 'single slot needs no slotId');
  assert.equal((await call('PUT', '/api/supplements/log', { date: TODAY, supplementId: med.id, taken: false })).data.item.slots[0].taken, false);
  // Ticking twice is fine (idempotent).
  await call('PUT', '/api/supplements/log', { date: '2026-12-10', supplementId: cre.data.id, slotId: am.id });
  await call('PUT', '/api/supplements/log', { date: '2026-12-10', supplementId: cre.data.id, slotId: pm.id });
  await call('PUT', '/api/supplements/log', { date: '2026-12-10', supplementId: cre.data.id, slotId: pm.id });
  const metrics = (await call('GET', `/api/metrics?range=14d&date=${TODAY}`)).data;
  assert.deepEqual(metrics.supplementLogs['2026-12-10'].map((b: any) => [b.code, b.count]), [['C', 2]]);
  assert.deepEqual(metrics.supplementLogs[TODAY].map((b: any) => [b.code, b.count]), [['C', 1]]);

  // Renaming keeps the logged snapshot; archiving hides it from today's list but not from a day it was taken.
  assert.equal((await call('PATCH', `/api/supplements/${med.id}`, { name: 'Levothyroxine', doseAmount: 75 })).data.dose, '75 µg');
  await call('PUT', '/api/supplements/log', { date: '2026-12-11', supplementId: med.id });
  assert.equal((await call('POST', `/api/supplements/${med.id}/archive`)).data.active, false);
  assert.ok(!(await call('GET', '/api/supplements')).data.items.some((x: any) => x.id === med.id));
  assert.ok((await call('GET', '/api/supplements?archived=1')).data.items.some((x: any) => x.id === med.id && x.archivedAt));
  assert.ok(!(await call('GET', `/api/supplements/day?date=${TODAY}`)).data.items.some((x: any) => x.id === med.id));
  const past = (await call('GET', '/api/supplements/day?date=2026-12-11')).data.items.find((x: any) => x.id === med.id);
  assert.equal(past.active, false);
  assert.equal(past.slots[0].taken, true);
  assert.equal((await call('POST', `/api/supplements/${med.id}/restore`)).data.active, true);
  await call('POST', `/api/supplements/${med.id}/archive`);

  // Slots: switching to once a day retires AM/PM (they have history) instead of deleting them.
  const daily = (await call('PATCH', `/api/supplements/${cre.data.id}`, { schedule: 'daily' })).data;
  assert.deepEqual(daily.slots.map((s: any) => [s.label, s.remindAfterHour]), [['Daily', 18]]);
  const old = (await call('GET', '/api/supplements/day?date=2026-12-10')).data.items.find((x: any) => x.id === cre.data.id);
  assert.deepEqual(old.slots.map((s: any) => `${s.label}:${s.taken}`).sort(), ['AM:true', 'Daily:false', 'PM:true'], 'retired slots still show on days they were ticked');
  const back = (await call('PATCH', `/api/supplements/${cre.data.id}`, { schedule: 'am_pm' })).data;
  assert.deepEqual(back.slots.map((s: any) => s.id), [am.id, pm.id], 'the same AM/PM slots come back');
  assert.equal((await call('PATCH', `/api/supplements/${cre.data.id}`, { slots: [{ id: med.slots[0].id, label: 'X' }] })).status, 400);
  assert.equal((await call('PATCH', '/api/supplements/9999', { name: 'x' })).status, 404);
});

test('dashboard: everything in one call', async () => {
  const d = (await call('GET', `/api/dashboard?date=${TODAY}&range=14d&hour=18`)).data;
  assert.equal(d.date, TODAY);
  assert.equal(d.hour, 18);
  assert.equal(d.targets.proteinTarget, 130);
  assert.equal(d.today.totals.proteinG, 60);
  assert.equal(d.today.remaining.proteinG, 70);
  assert.equal(d.today.proteinStatus, 'under');
  assert.equal(d.steps.today, 4200);
  const cre = d.supplements.items.find((x: any) => x.name === 'Creatine');
  assert.deepEqual(cre.slots.map((s: any) => [s.label, s.taken]), [['AM', true], ['PM', false]]);
  assert.ok(!d.supplements.items.some((x: any) => x.name === 'Levothyroxine'), 'archived');
  const reminder = d.nudges.find((n: any) => n.id === `supplement:${cre.id}:${cre.slots[1].id}`);
  assert.equal(reminder?.message, 'Creatine (5 g · PM) not ticked yet today.');
  assert.ok(!d.nudges.some((n: any) => n.id === `supplement:${cre.id}:${cre.slots[0].id}`), 'AM is ticked');
  assert.equal(d.mounjaro.daysSinceLastShot, 1);
  assert.equal(d.workouts.next.code, 'A');
  assert.equal(d.workouts.week.done, 2, 'Mon 12-07 .. Sun 12-13: sessions on 12-08 and 12-10');
  assert.equal(d.body.series.points.length, 14);
  assert.equal(d.body.latest.weightKg, 78.6);
  assert.ok(d.quickAdd.length > 0 && d.quickAdd.length <= 6);
  assert.deepEqual(
    d.quickMeals.map((m: any) => [m.name, m.proteinG, m.items]),
    [['Shake + skyr', 60, 2]],
    'high-protein saved meals for one-tap logging',
  );
  const ids = d.nudges.map((n: any) => n.id);
  assert.ok(ids.includes('protein-gap'));
  assert.ok(ids.includes('late-day-low-intake'), '18:00 with 60 g protein');
  assert.ok(ids.includes('shot-window'));
  assert.ok(ids.includes('hydration'), '18:00 at 1.15 of 2.5 L, the day after a shot');
  assert.deepEqual([d.hydration.totalMl, d.hydration.goalMl, d.hydration.progress, d.hydration.entries.length], [1150, 2500, 0.46, 4]);
  assert.deepEqual(d.hydration.byType.map((t: any) => t.drinkType), ['water', 'coffee']);
  assert.equal(d.targets.hydrationGoalMl, 2500);
  const morning = (await call('GET', `/api/dashboard?date=${TODAY}&hour=9`)).data;
  assert.ok(!morning.nudges.some((n: any) => n.id === 'hydration'), 'no drink reminder in the morning');
  const gap = d.nudges.find((n: any) => n.id === 'protein-gap');
  assert.equal(gap.title, '70g protein left today');
  assert.ok(gap.suggestions.length > 0);
  // Bad params fall back to defaults instead of failing.
  const d2 = (await call('GET', `/api/dashboard?date=${TODAY}&range=5y&hour=99`)).data;
  assert.equal(d2.body.series.range, '30d');
  assert.equal(d2.hour, null);
  assert.equal((await call('GET', '/api/dashboard?date=13-12-2026')).status, 400);
});

test('weekly check-in', async () => {
  const c = (await call('GET', `/api/checkin?date=${TODAY}`)).data;
  assert.equal(c.current.from, '2026-12-07');
  assert.equal(c.current.to, TODAY);
  assert.equal(c.current.weighIns, 5);
  assert.equal(c.current.workouts, 2);
  assert.equal(c.current.workoutGoal, 3);
  assert.equal(c.current.daysLogged, 2);
  assert.equal(c.current.latestWaistCm, 116.5);
  assert.equal(c.deltas.waistVsBaselineCm, -3.5);
  assert.equal(c.deltas.waistCm, -3.5, 'no earlier measurement → against the baseline');
  assert.ok(Array.isArray(c.highlights));
  assert.equal(c.weeks.length, 8);
  assert.deepEqual(c.weeks.find((w: any) => w.to === TODAY), c.current);
  assert.deepEqual(c.weeks.find((w: any) => w.to === c.previous.to), c.previous);
  assert.ok('pace' in c);
  assert.equal(c.energy, null, 'two logged days say nothing about the calories used');
});

test('export: JSON and CSV', async () => {
  const r = await fetch(srv.base + '/api/export?format=json', { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition')!, /attachment; filename="recomp-.*\.json"/);
  const j = (await r.json()) as any;
  assert.equal(j.app, 'recomp');
  for (const t of ['settings', 'foods', 'food_logs', 'workout_sessions', 'workout_sets', 'daily_metrics', 'mounjaro_logs', 'shopping_items', 'pantry_items', 'progress_photos', 'hydration_logs']) assert.ok(Array.isArray(j.tables[t]), t);
  assert.ok(j.tables.hydration_logs.length >= 4);
  assert.equal(j.tables.settings[0].hydration_goal_ml, 2500);
  assert.ok(j.tables.food_logs.length >= 5);

  const csv = await fetch(srv.base + '/api/export?format=csv&table=daily_metrics', { headers: { Cookie: cookie } });
  assert.equal(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
  const text = await csv.text();
  assert.match(text.split('\r\n')[0]!, /^log_date,weight_kg,waist_cm/);
  assert.ok(text.includes(`${TODAY},78.6,116.5`));
  assert.ok(text.includes('cold day'));

  const all = await (await fetch(srv.base + '/api/export?format=csv', { headers: { Cookie: cookie } })).text();
  assert.ok(all.includes('# food_logs\r\n'));
  assert.ok(all.includes('# mounjaro_logs\r\n'));
  assert.ok(all.includes('# hydration_logs\r\n'));
  const hy = await (await fetch(srv.base + '/api/export?format=csv&table=hydration_logs', { headers: { Cookie: cookie } })).text();
  assert.match(hy.split('\r\n')[0]!, /^id,log_date,drink_type,label,amount_ml,created_at$/);
  assert.ok(hy.includes('Flat white'));
  assert.equal((await call('GET', '/api/export?format=csv&table=sqlite_master')).status, 400);
  assert.equal((await call('GET', '/api/export?format=xml')).status, 400);
});

test('unknown endpoints and methods', async () => {
  assert.equal((await call('GET', '/api/nope')).status, 404);
  const r = await call('PUT', '/api/food');
  assert.equal(r.status, 405);
  assert.equal((await call('GET', '/api/food/log/1')).status, 405);
  const bad = await fetch(srv.base + '/api/food/log', { method: 'POST', headers: { Cookie: cookie, Origin: TEST_ORIGIN, 'Content-Type': 'application/json' }, body: '{nope' });
  assert.equal(bad.status, 400);
  assert.equal((await fetch(srv.base + '/nothing-here', { headers: { Cookie: cookie } })).status, 404);
});

test('videoEmbedUrl: YouTube links of every shape play in the app; other links do not', () => {
  const e = (id: string, start = '') => `https://www.youtube-nocookie.com/embed/${id}${start}`;
  assert.equal(videoEmbedUrl('https://www.youtube.com/watch?v=P8Hx90LdGH4'), e('P8Hx90LdGH4'));
  assert.equal(videoEmbedUrl('https://m.youtube.com/watch?v=P8Hx90LdGH4&t=90'), e('P8Hx90LdGH4', '?start=90'));
  assert.equal(videoEmbedUrl('https://youtube.com/watch?list=PL1&v=P8Hx90LdGH4&t=1h2m3s'), e('P8Hx90LdGH4', '?start=3723'));
  assert.equal(videoEmbedUrl('https://youtu.be/P8Hx90LdGH4?si=x'), e('P8Hx90LdGH4'));
  assert.equal(videoEmbedUrl('https://www.youtube.com/shorts/P8Hx90LdGH4'), e('P8Hx90LdGH4'));
  assert.equal(videoEmbedUrl('https://www.youtube.com/embed/P8Hx90LdGH4?start=30'), e('P8Hx90LdGH4', '?start=30'));
  assert.equal(videoEmbedUrl('https://www.youtube.com/live/P8Hx90LdGH4'), e('P8Hx90LdGH4'));
  for (const bad of ['', 'not a link', 'https://vimeo.com/123456', 'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/@channel', 'https://evil.example/watch?v=P8Hx90LdGH4', 'https://youtube.com.evil.example/watch?v=P8Hx90LdGH4']) {
    assert.equal(videoEmbedUrl(bad), '', bad);
  }
});

test('migrations 4–6: hydration table/goal, foods.barcode, pantry_items; migrating again is a no-op', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { migrate } = await import('../src/db.ts');
  const d = new DatabaseSync(':memory:');
  migrate(d);
  assert.equal((d.prepare('PRAGMA user_version').get() as any).user_version, 15);
  // Re-running is a no-op.
  migrate(d);
  assert.equal((d.prepare('PRAGMA user_version').get() as any).user_version, 15);
  // A new database (no settings row while migration 7 runs) starts with no supplements.
  assert.equal((d.prepare('SELECT COUNT(*) AS n FROM supplements').get() as any).n, 0);
  const cols = (d.prepare('PRAGMA table_info(hydration_logs)').all() as any[]).map((c) => c.name);
  assert.deepEqual(cols, ['id', 'log_date', 'drink_type', 'label', 'amount_ml', 'created_at']);
  assert.ok((d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'hydration_logs_date'").get() as any)?.name);
  const goal = (d.prepare('PRAGMA table_info(settings)').all() as any[]).find((c) => c.name === 'hydration_goal_ml');
  assert.equal(goal.dflt_value, '2500');
  const foodCols = (d.prepare('PRAGMA table_info(foods)').all() as any[]).map((c) => c.name);
  assert.ok(foodCols.includes('barcode'));
  assert.ok((d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'foods_barcode'").get() as any)?.name);
  const pantryCols = (d.prepare('PRAGMA table_info(pantry_items)').all() as any[]).map((c) => c.name);
  assert.deepEqual(pantryCols, ['id', 'name', 'category', 'location', 'count', 'size', 'bought_on', 'expires_on', 'created_at']);
  d.close();
});

test('migration 7: an existing database keeps its supplement setup and every historical tick', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { migrate } = await import('../src/db.ts');
  const setup = (mode: string, mg: number, electrolytes: number, d3: number) => {
    const d = new DatabaseSync(':memory:');
    d.exec('PRAGMA foreign_keys = ON');
    migrate(d, 6);
    d.prepare(
      `INSERT INTO settings (id, height_cm, baseline_weight_kg, baseline_body_fat_pct, kcal_min, kcal_target, kcal_max, protein_min, protein_target, protein_max, low_kcal_threshold,
        target_weight_kg, target_weight_min, target_weight_max, target_body_fat_pct, target_body_fat_min, target_body_fat_max, target_lean_mass_kg, target_lean_mass_min, target_lean_mass_max,
        target_waist_delta_cm, target_waist_delta_min, target_waist_delta_max, steps_goal, steps_range_min, steps_range_max, workouts_per_week, creatine_mode, magnesium_mg,
        electrolytes_enabled, vitamin_d3_enabled, updated_at)
       VALUES (1, 195, 115, 29, 1900, 2000, 2100, 165, 175, 185, 1700, 108, 107, 109, 23, 22.5, 24, 83.5, 83, 84, -7.5, -9, -6, 4000, 3000, 5000, 3, ?, ?, ?, ?, '2026-12-01T00:00:00Z')`,
    ).run(mode, mg, electrolytes, d3);
    const day = d.prepare('INSERT INTO daily_metrics (log_date, weight_kg, creatine_am, creatine_pm, magnesium, electrolytes, vitamin_d3, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    day.run('2026-12-01', 115, 1, 1, 1, 0, 1, '2026-12-01T21:00:00Z');
    day.run('2026-12-02', 114.8, 0, 1, 0, 1, 0, '2026-12-02T21:00:00Z');
    day.run('2026-12-03', 114.6, 0, 0, 0, 0, 0, '2026-12-03T21:00:00Z');
    migrate(d);
    return d;
  };
  type Row = Record<string, any>;
  const items = (d: InstanceType<typeof DatabaseSync>) => d.prepare('SELECT * FROM supplements ORDER BY sort_order').all() as Row[];
  const logs = (d: InstanceType<typeof DatabaseSync>) =>
    (d.prepare('SELECT l.log_date, l.name, l.dose_amount, l.dose_unit, sl.label FROM supplement_logs l JOIN supplement_slots sl ON sl.id = l.slot_id ORDER BY l.log_date, l.supplement_id, sl.sort_order').all() as Row[]).map(
      (r) => `${r.log_date} ${r.name}${r.dose_amount != null ? ` ${r.dose_amount}${r.dose_unit}` : ''} ${r.label}`,
    );

  // Split creatine: AM and PM slots, each tick kept.
  const split = setup('split_2x5g', 300, 1, 0);
  assert.deepEqual(
    items(split).map((r) => [r.name, r.legacy_key, r.schedule, r.dose_amount, r.dose_unit, r.active, r.archived_at == null]),
    [
      ['Creatine', 'creatine', 'am_pm', 5, 'g', 1, true],
      ['Magnesium', 'magnesium', 'daily', 300, 'mg', 1, true],
      ['Electrolytes', 'electrolytes', 'daily', null, null, 1, true],
      ['Vitamin D3', 'vitamin_d3', 'daily', null, null, 0, false],
    ],
  );
  const slots = split.prepare('SELECT s.name, sl.label, sl.remind_after_hour AS h FROM supplement_slots sl JOIN supplements s ON s.id = sl.supplement_id ORDER BY s.sort_order, sl.sort_order').all() as Row[];
  assert.deepEqual(slots.map((r) => `${r.name}/${r.label}/${r.h}`), ['Creatine/AM/18', 'Creatine/PM/18', 'Magnesium/Daily/20', 'Electrolytes/Daily/null', 'Vitamin D3/Daily/null']);
  assert.deepEqual(logs(split), [
    '2026-12-01 Creatine 5g AM',
    '2026-12-01 Creatine 5g PM',
    '2026-12-01 Magnesium 300mg Daily',
    '2026-12-01 Vitamin D3 Daily',
    '2026-12-02 Creatine 5g PM',
    '2026-12-02 Electrolytes Daily',
  ]);
  // The old columns are left as they were (nothing dropped).
  assert.equal((split.prepare("SELECT creatine_pm FROM daily_metrics WHERE log_date = '2026-12-02'").get() as Row).creatine_pm, 1);
  assert.equal((split.prepare('SELECT creatine_mode FROM settings').get() as Row).creatine_mode, 'split_2x5g');
  split.close();

  // Single creatine: either tick counts as the one Daily dose.
  const single = setup('single_5g', 300, 1, 1);
  assert.deepEqual(logs(single).filter((l) => l.includes('Creatine')), ['2026-12-01 Creatine 5g Daily', '2026-12-02 Creatine 5g Daily']);
  single.close();
});
