/**
 * /workouts: the Gym hub. Resume or start the next alternating workout, manage templates (exercises, order,
 * rep ranges, rest, increments) and look back at recent sessions.
 */
import { addDays, del, get, patch, post } from '../api.js';
import { buildQuery, busy, card, confirmTap, dateDay, empty, exerciseGuide, field, fmt, h, icon, numVal, openSheet, plural, relDay, toast, toastError, unitInput } from '../dom.js';
import { loadGym, startWorkout } from '../gym-store.js';
import { alternativesFor, balanceCard, equipmentOf, MUSCLES, muscleStrip } from '../muscles.js';
import { attachReorder, moveIndex } from '../reorder.js';
import { openTrend, strengthCard } from '../strength.js';

const openTemplates = new Set(); // template ids expanded (kept across re-renders)
const openExercises = new Set(); // exercise ids expanded in their template
const reorderingTemplates = new Set(); // template ids with a reorder save in flight
let editing = null; // exercise id with its edit form open
let adding = null; // template id with its add-exercise form open
let renaming = null; // template id with its rename form open

const w = (n) => (n == null ? 'BW' : fmt(n, 2));
const setsText = (sets) => sets.filter((x) => !x.isWarmup).map((x) => `${w(x.weightKg)}×${x.reps ?? '—'}`).join(', ');

export default async function render(ctx) {
  let data = await loadGym(ctx.today);
  const dragCleanups = []; // stop functions for the drag listeners of the current render
  const clearDrag = () => dragCleanups.splice(0).forEach((stop) => stop());
  ctx.onCleanup(clearDrag);

  async function reload() {
    data = await loadGym(ctx.today);
    draw();
  }

  /** Keyboard reorder: put focus back on the moved exercise's drag handle after the list was redrawn. */
  function focusDragHandle(templateId, exId, when) {
    if (!when || exId == null) return;
    ctx.root.querySelector(`[data-template-id="${templateId}"] .gy-tex[data-ex-id="${exId}"] [data-drag-handle]`)?.focus();
  }

  /** Start a template's workout, or an empty one. Works without signal. */
  async function start(templateId, btn) {
    await busy(btn, async () => {
      const w = await startWorkout(ctx.today, templateId);
      if (w.resumed) toast(`${w.name} is already in progress`, { type: 'warn' });
      else toast(`${w.name} started. Let's go!`);
      ctx.navigate(`/workout/${w.id}`);
    });
  }

  /** A workout that was done but not logged: pick the day, then fill it in like any other. */
  function addEarlier() {
    const on = h('input', { type: 'date', required: true, max: ctx.today, value: addDays(ctx.today, -1) });
    const which = h('select', {}, data.templates.filter((t) => t.active).map((t) => h('option', { value: t.id, selected: t.id === data.next?.templateId }, t.name)), h('option', { value: '' }, 'Something else (empty)'));
    const go = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Fill it in');
    const sheet = openSheet('Add a workout you forgot', (close) =>
      h(
        'form',
        {
          class: 'stack',
          onsubmit: (e) => {
            e.preventDefault();
            busy(go, async () => {
              const day = on.value;
              const w = await startWorkout(ctx.today, which.value ? Number(which.value) : null, day);
              close();
              toast(w.resumed ? `${w.name} is already in progress` : `${w.name} for ${dateDay(day)}: tick what you did`, w.resumed ? { type: 'warn' } : {});
              ctx.navigate(`/workout/${w.id}`);
            });
          },
        },
        field('Day', on),
        field('Workout', which, 'It opens with your usual weights. Change what was different and tick the sets you did.'),
        go,
      ),
    );
    ctx.onCleanup(() => sheet.close.force());
  }

  /* ---------------- top: resume / next up ---------------- */
  function weekRow() {
    const { done, goal } = data.week;
    return h(
      'div',
      { class: 'row gy-week' },
      h('div', { class: 'week-dots', 'aria-hidden': 'true' }, Array.from({ length: Math.max(goal, done) }, (_, i) => h('i', { class: { on: i < done } }))),
      h('span', { class: 'small muted num' }, `${done} / ${goal} this week`),
    );
  }

  function resumeCard() {
    const a = data.activeSession;
    const sets = a.exercises.flatMap((e) => e.sets);
    const done = sets.filter((x) => x.completed).length;
    return h(
      'section',
      { class: 'card accent-protein gy-resume' },
      h(
        'div',
        { class: 'workout-next' },
        h('div', { class: 'workout-badge active' }, a.session.templateCode || '+'),
        h('div', { class: 'grow' }, h('div', { class: 'card-title c-protein' }, 'In progress'), h('div', { class: 'gy-big' }, a.session.templateName), h('div', { class: 'small muted num' }, `${done} / ${sets.length} sets done · ${relDay(a.session.sessionDate, ctx.today)}`)),
      ),
      h('a', { class: 'btn btn-primary btn-lg btn-block mt-2', href: `/workout/${a.session.id}` }, icon('play'), 'Resume active workout'),
    );
  }

  function nextCard() {
    const n = data.next;
    if (!n) {
      return card({ title: 'Next up' }, empty('gym', 'No active templates', 'Create a template below, or start an empty workout.', emptyStartBtn()));
    }
    const t = data.templates.find((x) => x.id === n.templateId);
    const ready = t ? t.exercises.filter((e) => e.readyToProgress).length : 0;
    const startBtn = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block' }, icon('play'), `Start ${n.name}`);
    startBtn.addEventListener('click', () => start(n.templateId, startBtn));
    const others = data.templates.filter((x) => x.active && x.id !== n.templateId);
    return h(
      'section',
      { class: 'card accent-kcal gy-next' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Next up'), h('span', { class: 'spacer' }), weekRow()),
      h(
        'div',
        { class: 'workout-next' },
        h('div', { class: 'workout-badge' }, n.code),
        h(
          'div',
          { class: 'grow' },
          h('div', { class: 'gy-big' }, n.name),
          h('div', { class: 'small muted' }, plural(n.exerciseCount, 'exercise')),
          ready ? h('span', { class: 'badge protein mt-1' }, icon('trendUp'), `${ready} ready to progress`) : null,
        ),
      ),
      h('div', { class: 'mt-2' }, startBtn),
      t?.exercises.length ? h('div', { class: 'gy-plan' }, t.exercises.map(planRow)) : null,
      h(
        'div',
        { class: 'chips mt-2' },
        others.map((o) => {
          const b = h('button', { type: 'button', class: 'chip' }, icon('play'), `Start ${o.name} instead`);
          b.addEventListener('click', () => start(o.id, b));
          return b;
        }),
        emptyStartBtn(),
        h('button', { type: 'button', class: 'chip chip-add', onclick: addEarlier }, icon('calendar'), 'Forgot one?'),
      ),
    );
  }

  /* What today asks for: the exercise and the weight to use. Tap for last time, muscles, video and how-to. */
  function planRow(ex) {
    const kg = ex.progression?.suggestedWeightKg;
    return h(
      'button',
      {
        type: 'button',
        class: ['gy-plan-row', ex.readyToProgress && 'ready'],
        onclick: () => {
          const tpl = data.templates.find((t) => t.id === ex.templateId) ?? null;
          openSheet(
            ex.name,
            h(
              'div',
              { class: 'stack' },
              exerciseFacts(ex),
              h(
                'div',
                { class: 'row wrap' },
                h('button', { type: 'button', class: 'btn btn-outline', onclick: () => openAlternativesSheet(ex, tpl) }, icon('repeat'), 'Alternatives'),
                h('button', { type: 'button', class: 'btn btn-outline', onclick: () => openTrend(ex.name) }, icon('chart'), 'Strength trend'),
              ),
            ),
          );
        },
      },
      h('span', { class: 'gy-plan-name' }, ex.name),
      h('span', { class: 'gy-plan-reps num' }, `${ex.targetSets} × ${ex.repMin}–${ex.repMax}`),
      h('span', { class: 'gy-plan-kg num' }, ex.readyToProgress && icon('arrowUp'), kg != null ? `${fmt(kg, 2)} kg` : ex.previous ? 'BW' : 'new', ex.readyToProgress && h('span', { class: 'sr-only' }, ' (more than last time)')),
    );
  }

  /** Last time, the hint for next time, muscles, video and how-to of a template exercise. */
  function exerciseFacts(ex) {
    const prev = ex.previous;
    return [
      h(
        'div',
        {},
        h('div', { class: 'small muted num' }, `${ex.targetSets} × ${ex.repMin}–${ex.repMax} · ${ex.restSeconds}s rest · +${fmt(ex.progression?.incrementKg, 2)} kg`),
        prev ? h('div', { class: 'small num gy-prev' }, h('span', { class: 'faint' }, `Last ${dateDay(prev.date)}: `), setsText(prev.sets) || '—') : null,
        ex.progression?.hint && h('div', { class: ['tiny', ex.readyToProgress ? 'c-protein' : 'faint'] }, ex.progression.hint),
        ex.notes && h('div', { class: 'tiny faint' }, ex.notes),
      ),
      muscleStrip(ex.name),
      exerciseGuide(ex),
    ];
  }

  function emptyStartBtn() {
    const b = h('button', { type: 'button', class: 'chip chip-add' }, icon('plus'), 'Empty workout');
    b.addEventListener('click', () => start(null, b));
    return b;
  }

  let catalogCache = null;
  async function loadCatalog() {
    if (catalogCache) return catalogCache;
    catalogCache = await get('/api/workouts/catalog');
    return catalogCache;
  }

  /** Replace an existing template exercise with a library alternative (keeps sets/reps/rest, updates video & cues). */
  async function swapTemplateExercise(ex, alt, templateName) {
    const body = {
      name: alt.name,
      notes: alt.notes ?? '',
      videoUrl: alt.videoUrl ?? '',
      howTo: alt.howTo ?? '',
      incrementKg: alt.incrementKg ?? null,
    };
    await patch(`/api/workouts/exercises/${ex.id}`, body);
    toast(`Swapped ${ex.name} → ${alt.name}${templateName ? ` (${templateName})` : ''}`);
    await reload();
  }

  /** Compact inline strip of same-muscle / other-equipment alternatives shown inside an expanded template exercise. */
  function alternativesInlineStrip(t, ex) {
    if (!catalogCache?.exercises?.length) return null;
    const { currentEquipment, items } = alternativesFor(ex.name, catalogCache.exercises);
    if (!items.length) return null;
    const diff = items.filter((x) => x.differentEquipment);
    const picks = (diff.length ? diff : items).slice(0, 4);
    const title = currentEquipment ? `Same muscles · other than ${currentEquipment}` : 'Same muscles · other methods';
    return h(
      'div',
      { class: 'gy-alt-strip' },
      h(
        'div',
        { class: 'gy-alt-head' },
        h('span', { class: 'tiny muted' }, title),
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => openAlternativesSheet(ex, t) }, `All (${items.length})`, icon('chevronRight')),
      ),
      h(
        'div',
        { class: 'chips scroll gy-alt-chips' },
        picks.map((alt) =>
          h(
            'button',
            {
              type: 'button',
              class: 'chip gy-alt-chip',
              onclick: () => openAlternativesSheet(ex, t, alt.id),
            },
            alt.equipment && h('span', { class: 'gy-alt-eq' }, alt.equipment),
            h('span', {}, alt.name),
          ),
        ),
      ),
    );
  }

  /** Sheet listing same-muscle alternatives grouped/filterable by training method & equipment, with 1-tap swap. */
  async function openAlternativesSheet(ex, template = null, focusId = null) {
    let cat;
    try {
      cat = await loadCatalog();
    } catch (err) {
      return toastError(err);
    }
    const { currentEquipment, muscles, items } = alternativesFor(ex.name, cat.exercises);
    const hasDiff = items.some((x) => x.differentEquipment);
    const eqTypes = [...new Set(items.map((x) => x.equipment).filter(Boolean))];
    let filter = focusId ? 'All' : hasDiff ? 'Different' : 'All';
    const expandedIds = new Set(focusId ? [focusId] : []);

    const filterRow = h('div', { class: 'chips scroll gy-lib-chips', role: 'group', 'aria-label': 'Equipment filter' });
    const listEl = h('div', { class: 'gy-lib-list' });
    let sheet = null;

    function paintFilters() {
      const opts = [
        ...(hasDiff ? [{ value: 'Different', label: currentEquipment ? `Other than ${currentEquipment}` : 'Different method' }] : []),
        { value: 'All', label: `All (${items.length})` },
        ...eqTypes.map((eq) => ({ value: eq, label: eq })),
      ];
      filterRow.replaceChildren(
        ...opts.map((o) =>
          h(
            'button',
            {
              type: 'button',
              class: ['chip', filter === o.value && 'on'],
              onclick: () => {
                filter = o.value;
                paintFilters();
                paintList();
              },
            },
            o.label,
          ),
        ),
      );
    }

    function paintList() {
      const shown = items.filter((x) => (filter === 'All' ? true : filter === 'Different' ? x.differentEquipment : x.equipment === filter));
      if (!shown.length) {
        listEl.replaceChildren(empty('repeat', 'No matching alternatives', 'Try switching the equipment filter above or browse the full 52-exercise library.'));
        return;
      }
      listEl.replaceChildren(
        ...shown.map((alt) => {
          const isOpen = expandedIds.has(alt.id);
          const swapBtn =
            ex.id && template
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-primary btn-sm',
                    onclick: (e) => {
                      e.stopPropagation();
                      busy(swapBtn, async () => {
                        await swapTemplateExercise(ex, alt, template.name);
                        sheet?.close();
                      }).catch(toastError);
                    },
                  },
                  icon('repeat'),
                  'Use this',
                )
              : null;
          return h(
            'div',
            { class: ['gy-lib-item', isOpen && 'open'] },
            h(
              'button',
              {
                type: 'button',
                class: 'gy-lib-head',
                'aria-expanded': String(isOpen),
                onclick: () => {
                  if (isOpen) expandedIds.delete(alt.id);
                  else expandedIds.add(alt.id);
                  paintList();
                },
              },
              h(
                'div',
                { class: 'grow' },
                h(
                  'div',
                  { class: 'row wrap tight' },
                  h('span', { class: 'gy-lib-name' }, alt.name),
                  alt.equipment && h('span', { class: ['badge', alt.differentEquipment ? 'protein' : null] }, alt.equipment),
                ),
                h('div', { class: 'gy-lib-meta' }, `${alt.category} · ${alt.targetSets}×${alt.repMin}–${alt.repMax}${alt.differentEquipment ? ' · different method' : ''}`),
              ),
              alt.videoUrl && h('span', { class: 'badge kcal gy-lib-vid' }, 'Video'),
              icon(isOpen ? 'chevronUp' : 'chevronDown', 'gy-chev'),
            ),
            isOpen &&
              h(
                'div',
                { class: 'gy-lib-body stack' },
                alt.notes && h('p', { class: 'small muted' }, alt.notes),
                muscleStrip(alt.name),
                exerciseGuide(alt),
                swapBtn && h('div', { class: 'row' }, swapBtn, h('span', { class: 'tiny faint' }, `Replaces ${ex.name} in ${template.name}; keeps your sets & past logs.`)),
              ),
          );
        }),
      );
    }

    const muscleNames = (muscles?.main ?? []).map((m) => MUSCLES[m] ?? m);
    paintFilters();
    paintList();
    sheet = openSheet(
      `Alternatives for ${ex.name}`,
      h(
        'div',
        { class: 'stack' },
        h(
          'div',
          { class: 'row wrap tight' },
          ...muscleNames.map((m) => h('span', { class: 'badge kcal' }, m)),
          currentEquipment && h('span', { class: 'badge' }, `Currently: ${currentEquipment}`),
        ),
        h('p', { class: 'small muted' }, 'Same primary muscles using another machine, free weights, cables or bodyweight. Tap any option for its form video and cues.'),
        filterRow,
        listEl,
      ),
    );
    ctx.onCleanup(() => sheet.close.force());
  }

  /** Exercise detail sheet (reused by both the Exercise Library and Schedule previews). */
  function openExercisePreview(ex, targetTemplate = null) {
    const activeTemplates = data.templates.filter((t) => t.active);
    const tplList = activeTemplates.length ? activeTemplates : data.templates;
    const sel =
      !targetTemplate && tplList.length
        ? h('select', { 'aria-label': 'Target template' }, tplList.map((t) => h('option', { value: t.id }, `${t.code} · ${t.name}`)))
        : null;
    const addBtn =
      targetTemplate || tplList.length
        ? h(
            'button',
            {
              type: 'button',
              class: 'btn btn-primary',
              onclick: () =>
                busy(addBtn, async () => {
                  const tid = targetTemplate ? targetTemplate.id : Number(sel.value);
                  const tName = targetTemplate ? targetTemplate.name : tplList.find((x) => x.id === tid)?.name ?? 'template';
                  const body = {
                    name: ex.name,
                    targetSets: ex.targetSets,
                    repMin: ex.repMin,
                    repMax: ex.repMax,
                    restSeconds: ex.restSeconds,
                    notes: ex.notes ?? '',
                    videoUrl: ex.videoUrl ?? '',
                    howTo: ex.howTo ?? '',
                    ...(ex.incrementKg != null ? { incrementKg: ex.incrementKg } : {}),
                  };
                  await post(`/api/workouts/templates/${tid}/exercises`, body);
                  toast(`${ex.name} added to ${tName}`);
                  await reload();
                }),
            },
            icon('plus'),
            targetTemplate ? `Add to ${targetTemplate.name}` : 'Add to template',
          )
        : null;
    const sheet = openSheet(
      ex.name,
      h(
        'div',
        { class: 'stack' },
        h(
          'div',
          { class: 'row wrap tight' },
          ex.category && h('span', { class: 'badge kcal' }, ex.category),
          ex.equipment && h('span', { class: 'badge' }, ex.equipment),
          h('span', { class: 'small muted num' }, `${ex.targetSets} × ${ex.repMin}–${ex.repMax} · ${ex.restSeconds}s rest`),
        ),
        ex.notes && h('p', { class: 'small faint' }, ex.notes),
        muscleStrip(ex.name),
        exerciseGuide(ex),
        addBtn && (sel ? h('div', { class: 'gy-lib-add-bar' }, sel, addBtn) : addBtn),
      ),
    );
    ctx.onCleanup(() => sheet.close.force());
  }

  /** Browse & search the 50+ built-in exercises with muscle maps, videos, how-to cues and 1-tap add. */
  async function openLibrarySheet(targetTemplate = null) {
    let cat;
    try {
      cat = await loadCatalog();
    } catch (err) {
      return toastError(err);
    }
    let query = '';
    let category = 'All';
    let equipment = 'All';
    const expandedIds = new Set();

    const searchIn = h('input', {
      type: 'search',
      placeholder: `Search ${cat.exercises.length} exercises…`,
      'aria-label': 'Search exercises',
      autocomplete: 'off',
    });
    const catRow = h('div', { class: 'chips scroll gy-lib-chips', role: 'group', 'aria-label': 'Muscle group' });
    const eqRow = h('div', { class: 'chips scroll gy-lib-chips', role: 'group', 'aria-label': 'Equipment' });
    const countEl = h('div', { class: 'tiny faint' });
    const listEl = h('div', { class: 'gy-lib-list' });

    const activeTemplates = data.templates.filter((t) => t.active);
    const tplList = activeTemplates.length ? activeTemplates : data.templates;

    const addExerciseTo = async (ex, tid, btn) => {
      const tName = tplList.find((x) => x.id === tid)?.name ?? targetTemplate?.name ?? 'template';
      await busy(btn, async () => {
        const body = {
          name: ex.name,
          targetSets: ex.targetSets,
          repMin: ex.repMin,
          repMax: ex.repMax,
          restSeconds: ex.restSeconds,
          notes: ex.notes ?? '',
          videoUrl: ex.videoUrl ?? '',
          howTo: ex.howTo ?? '',
          ...(ex.incrementKg != null ? { incrementKg: ex.incrementKg } : {}),
        };
        await post(`/api/workouts/templates/${tid}/exercises`, body);
        toast(`${ex.name} added to ${tName}`);
        await reload();
      });
    };

    function paintFilters() {
      catRow.replaceChildren(
        ...['All', ...cat.categories].map((c) =>
          h(
            'button',
            {
              type: 'button',
              class: ['chip', category === c && 'on'],
              onclick: () => {
                category = c;
                paintFilters();
                paintList();
              },
            },
            c,
          ),
        ),
      );
      eqRow.replaceChildren(
        ...['All', ...cat.equipment].map((eq) =>
          h(
            'button',
            {
              type: 'button',
              class: ['chip', equipment === eq && 'on'],
              onclick: () => {
                equipment = eq;
                paintFilters();
                paintList();
              },
            },
            eq === 'All' ? 'All equipment' : eq,
          ),
        ),
      );
    }

    function paintList() {
      const q = query.trim().toLowerCase();
      const filtered = cat.exercises.filter((ex) => {
        if (category !== 'All' && ex.category !== category) return false;
        if (equipment !== 'All' && ex.equipment !== equipment) return false;
        if (q && !`${ex.name} ${ex.category} ${ex.equipment} ${ex.notes ?? ''}`.toLowerCase().includes(q)) return false;
        return true;
      });
      countEl.textContent = `${filtered.length} ${filtered.length === 1 ? 'exercise' : 'exercises'}`;
      if (!filtered.length) {
        listEl.replaceChildren(empty('search', 'No matching exercises', 'Try clearing a filter or searching another muscle group.'));
        return;
      }
      listEl.replaceChildren(
        ...filtered.map((ex) => {
          const open = expandedIds.has(ex.id);
          const head = h(
            'button',
            {
              type: 'button',
              class: 'gy-lib-head',
              'aria-expanded': String(open),
              onclick: () => {
                if (open) expandedIds.delete(ex.id);
                else expandedIds.add(ex.id);
                paintList();
              },
            },
            h(
              'div',
              { class: 'grow' },
              h('div', { class: 'gy-lib-name' }, ex.name),
              h('div', { class: 'gy-lib-meta' }, `${ex.category} · ${ex.equipment} · ${ex.targetSets} × ${ex.repMin}–${ex.repMax}`),
            ),
            ex.videoEmbedUrl && h('span', { class: 'badge protein gy-lib-vid', title: 'Includes demo video' }, icon('play'), 'Video'),
            icon(open ? 'chevronUp' : 'chevronDown', 'gy-chev'),
          );
          if (!open) return h('div', { class: 'gy-lib-item' }, head);
          const sel = !targetTemplate && tplList.length ? h('select', { 'aria-label': 'Add to template' }, tplList.map((t) => h('option', { value: t.id }, `${t.code} · ${t.name}`))) : null;
          const addBtn =
            targetTemplate || tplList.length
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-primary btn-sm',
                    onclick: () => addExerciseTo(ex, targetTemplate ? targetTemplate.id : Number(sel.value), addBtn),
                  },
                  icon('plus'),
                  targetTemplate ? `Add to ${targetTemplate.name}` : 'Add',
                )
              : null;
          return h(
            'div',
            { class: 'gy-lib-item open' },
            head,
            h(
              'div',
              { class: 'gy-lib-body stack' },
              ex.notes && h('div', { class: 'tiny faint' }, ex.notes),
              muscleStrip(ex.name),
              exerciseGuide(ex),
              addBtn && (sel ? h('div', { class: 'gy-lib-add-bar' }, sel, addBtn) : addBtn),
            ),
          );
        }),
      );
    }

    searchIn.addEventListener('input', () => {
      query = searchIn.value;
      paintList();
    });
    paintFilters();
    paintList();

    const sheet = openSheet(
      targetTemplate ? `Add to ${targetTemplate.name}` : 'Exercise library',
      h('div', { class: 'stack' }, searchIn, catRow, eqRow, countEl, listEl),
    );
    ctx.onCleanup(() => sheet.close.force());
    searchIn.focus();
  }

  /** Browse curated workout schedules, preview every day & video, and apply in one tap. */
  async function openSchedulesSheet() {
    let cat;
    try {
      cat = await loadCatalog();
    } catch (err) {
      return toastError(err);
    }
    let dayFilter = 'all';
    const openIds = new Set([cat.schedules[0]?.id]);
    const filterRow = h('div', { class: 'chips scroll gy-lib-chips', role: 'group', 'aria-label': 'Days per week' });
    const listEl = h('div', { class: 'stack' });

    const filters = [
      { id: 'all', label: 'All schedules' },
      { id: '2', label: '2× / wk' },
      { id: '3', label: '3× / wk' },
      { id: '4', label: '4× / wk' },
      { id: 'minimal', label: 'Dumbbells' },
    ];

    function paintFilters() {
      filterRow.replaceChildren(
        ...filters.map((f) =>
          h(
            'button',
            {
              type: 'button',
              class: ['chip', dayFilter === f.id && 'on'],
              onclick: () => {
                dayFilter = f.id;
                paintFilters();
                paintSchedules();
              },
            },
            f.label,
          ),
        ),
      );
    }

    let sheet;
    function paintSchedules() {
      const shown = cat.schedules.filter((s) => {
        if (dayFilter === 'all') return true;
        if (dayFilter === 'minimal') return /dumbbell/i.test(s.equipment);
        return String(s.daysPerWeek) === dayFilter;
      });
      listEl.replaceChildren(
        ...shown.map((sched) => {
          const open = openIds.has(sched.id);
          const head = h(
            'button',
            {
              type: 'button',
              class: 'gy-sched-head',
              'aria-expanded': String(open),
              onclick: () => {
                if (open) openIds.delete(sched.id);
                else openIds.add(sched.id);
                paintSchedules();
              },
            },
            h(
              'div',
              { class: 'grow' },
              h('div', { class: 'row wrap tight' }, h('strong', {}, sched.name), h('span', { class: 'badge protein' }, sched.daysLabel)),
              h('div', { class: 'small muted' }, `${sched.level} · ${sched.equipment} · ${plural(sched.days.length, 'day')}`),
              h('div', { class: 'tiny faint' }, sched.tagline),
            ),
            icon(open ? 'chevronUp' : 'chevronDown', 'gy-chev'),
          );
          if (!open) return h('div', { class: 'gy-sched' }, head);

          const syncGoal = h('input', { type: 'checkbox', checked: true });
          const apply = (mode, btn) =>
            busy(btn, async () => {
              await post(`/api/workouts/schedules/${sched.id}/apply`, { mode, updateWeeklyGoal: syncGoal.checked });
              openTemplates.clear();
              toast(mode === 'replace' ? `Switched to ${sched.name}` : `Added ${sched.name} templates`);
              sheet?.close();
              await reload();
            });
          const replaceBtn = h(
            'button',
            {
              type: 'button',
              class: 'btn btn-primary grow',
              onclick: confirmTap(() => apply('replace', replaceBtn), 'Replace templates?'),
            },
            icon('check'),
            'Use this schedule',
          );
          const addBtn = h(
            'button',
            {
              type: 'button',
              class: 'btn btn-outline',
              onclick: () => apply('add', addBtn),
            },
            icon('plus'),
            'Add alongside',
          );

          return h(
            'div',
            { class: 'gy-sched open' },
            head,
            h(
              'div',
              { class: 'gy-sched-body stack' },
              h('p', { class: 'small muted' }, sched.description),
              ...sched.days.map((day) =>
                h(
                  'div',
                  { class: 'gy-sched-day' },
                  h('div', { class: 'gy-sched-day-head' }, h('span', { class: 'workout-badge gy-badge-xs' }, day.code), h('strong', {}, day.name)),
                  h(
                    'div',
                    { class: 'gy-sched-exs' },
                    day.exercises.map((ex) =>
                      h(
                        'button',
                        { type: 'button', class: 'gy-sched-ex', onclick: () => openExercisePreview(ex) },
                        h('span', { class: 'grow' }, ex.name),
                        h('span', { class: 'tiny muted num' }, `${ex.targetSets}×${ex.repMin}–${ex.repMax}`),
                        icon('play', 'gy-sched-play'),
                      ),
                    ),
                  ),
                ),
              ),
              h('label', { class: 'check small' }, syncGoal, `Set weekly workout goal to ${sched.daysPerWeek}× / week`),
              h('div', { class: 'row wrap' }, replaceBtn, addBtn),
              h('p', { class: 'tiny faint' }, 'Replacing templates never deletes your past workouts, PRs or lift history.'),
            ),
          );
        }),
      );
    }

    paintFilters();
    paintSchedules();
    sheet = openSheet(
      'Workout schedules',
      h('div', { class: 'stack' }, h('p', { class: 'small muted' }, 'Pick a ready-made split with form videos and progression cues. Tap any exercise to preview its video and muscle map.'), filterRow, listEl),
    );
    ctx.onCleanup(() => sheet.close.force());
  }

  /* ---------------- templates ---------------- */
  function exerciseForm(t, ex) {
    const name = h('input', { type: 'text', value: ex?.name ?? '', required: true, maxlength: 80, placeholder: 'Exercise name', autocomplete: 'off' });
    const sets = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 10, step: 1, value: ex?.targetSets ?? 3 });
    const repMin = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 100, step: 1, value: ex?.repMin ?? 8 });
    const repMax = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 100, step: 1, value: ex?.repMax ?? 12 });
    const rest = unitInput('s', { inputmode: 'numeric', min: 0, max: 900, step: 15, value: ex?.restSeconds ?? 90 });
    const inc = unitInput('kg', { min: 0.25, max: 40, value: ex?.incrementKg ?? '', placeholder: ex ? `auto (${fmt(ex.progression?.incrementKg, 2)})` : 'auto' });
    const notes = h('input', { type: 'text', value: ex?.notes ?? '', maxlength: 300, placeholder: 'Seat height, grip, cues…' });
    const video = h('input', { type: 'url', inputmode: 'url', value: ex?.videoUrl ?? '', maxlength: 500, placeholder: 'Paste a YouTube link', autocomplete: 'off' });
    const howTo = h('textarea', { rows: 4, maxlength: 2000, placeholder: 'One step per line', value: ex?.howTo ?? '' });
    const save = h('button', { type: 'submit', class: 'btn btn-primary' }, icon('check'), ex ? 'Save' : 'Add exercise');
    const cancel = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-ghost',
        onclick: () => {
          editing = null;
          adding = null;
          draw();
        },
      },
      'Cancel',
    );
    return h(
      'form',
      {
        class: 'gy-ex-form stack',
        onsubmit: (e) => {
          e.preventDefault();
          const body = {
            name: name.value.trim(),
            targetSets: numVal(sets),
            repMin: numVal(repMin),
            repMax: numVal(repMax),
            restSeconds: numVal(rest.input) ?? 90,
            notes: notes.value.trim(),
            videoUrl: video.value.trim(),
            howTo: howTo.value.trim(),
          };
          const incV = numVal(inc.input);
          if (ex) body.incrementKg = incV;
          else if (incV != null) body.incrementKg = incV;
          busy(save, async () => {
            if (ex) await patch(`/api/workouts/exercises/${ex.id}`, body);
            else await post(`/api/workouts/templates/${t.id}/exercises`, body);
            toast(ex ? (ex.name !== body.name ? `Swapped to ${body.name}` : 'Exercise saved') : `${body.name} added to ${t.name}`);
            editing = null;
            adding = null;
            await reload();
          });
        },
      },
      field(ex ? 'Name (rename to swap the exercise)' : 'Name', name),
      h('div', { class: 'form-grid g4' }, field('Sets', sets), field('Rep min', repMin), field('Rep max', repMax), field('Rest', rest)),
      h('div', { class: 'form-grid' }, field('Increment', inc, 'Empty = +2.5 kg upper, +5 kg legs'), field('Notes', notes)),
      field('Video link', video),
      field('How to', howTo, 'Setup and execution, one step per line'),
      h('div', { class: 'form-actions' }, cancel, save),
    );
  }

  function exerciseItem(t, ex, idx) {
    const ids = t.exercises.map((e) => e.id);
    const move = (dir) => async (e) => {
      const order = [...ids];
      const j = idx + dir;
      [order[idx], order[j]] = [order[j], order[idx]];
      await busy(e.currentTarget, async () => {
        await patch(`/api/workouts/templates/${t.id}`, { exerciseOrder: order });
        await reload();
      });
    };
    const open = openExercises.has(ex.id) || editing === ex.id;
    const kg = ex.progression?.suggestedWeightKg;
    const head = h(
      'button',
      {
        type: 'button',
        class: 'gy-tex-head',
        'aria-expanded': String(open),
        onclick: () => {
          if (open) {
            openExercises.delete(ex.id);
            if (editing === ex.id) editing = null;
          } else openExercises.add(ex.id);
          draw();
        },
      },
      h('span', { class: 'grow' }, h('strong', {}, ex.name), h('span', { class: 'small muted num gy-tex-sub' }, `${ex.targetSets} × ${ex.repMin}–${ex.repMax}`, kg != null && ` · ${fmt(kg, 2)} kg`)),
      ex.readyToProgress && h('span', { class: 'badge protein' }, icon('trendUp'), 'Ready'),
      icon(open ? 'chevronUp' : 'chevronDown', 'gy-chev'),
    );
    const saving = reorderingTemplates.has(t.id);
    const top =
      t.exercises.length > 1
        ? h(
            'div',
            { class: 'gy-tex-row' },
            h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon gy-drag-handle', 'data-drag-handle': '1', 'aria-label': `Reorder ${ex.name}`, 'aria-keyshortcuts': 'ArrowUp ArrowDown', title: 'Drag or use arrow keys to reorder', disabled: saving }, icon('grip')),
            head,
          )
        : head;
    if (!open) return h('div', { class: ['gy-tex', ex.readyToProgress && 'ready'], 'data-ex-id': ex.id }, top);
    return h(
      'div',
      { class: ['gy-tex open', ex.readyToProgress && 'ready'], 'data-ex-id': ex.id },
      top,
      exerciseFacts(ex),
      alternativesInlineStrip(t, ex),
      h(
        'div',
        { class: 'gy-tex-actions' },
        h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: () => openAlternativesSheet(ex, t) }, icon('repeat'), 'Alternatives'),
        h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: () => openTrend(ex.name) }, icon('chart'), 'Trend'),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-outline btn-sm',
            onclick: () => {
              editing = editing === ex.id ? null : ex.id;
              adding = null;
              draw();
            },
          },
          icon('edit'),
          'Edit',
        ),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon', 'aria-label': `Move ${ex.name} up`, disabled: saving || idx === 0, onclick: move(-1) }, icon('chevronUp')),
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon', 'aria-label': `Move ${ex.name} down`, disabled: saving || idx === ids.length - 1, onclick: move(1) }, icon('chevronDown')),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-ghost btn-sm btn-icon gy-danger-icon',
            'aria-label': `Delete ${ex.name}`,
            onclick: confirmTap(async () => {
              await del(`/api/workouts/exercises/${ex.id}`);
              toast(`${ex.name} removed`, { type: 'info' });
              await reload();
            }, 'Del?'),
          },
          icon('trash'),
        ),
      ),
      editing === ex.id && exerciseForm(t, ex),
    );
  }

  function renameForm(t) {
    const code = h('input', { type: 'text', value: t.code, maxlength: 12, required: true, autocomplete: 'off' });
    const name = h('input', { type: 'text', value: t.name, maxlength: 80, required: true, autocomplete: 'off' });
    const save = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Save');
    return h(
      'form',
      {
        class: 'gy-ex-form stack',
        onsubmit: (e) => {
          e.preventDefault();
          busy(save, async () => {
            await patch(`/api/workouts/templates/${t.id}`, { code: code.value.trim(), name: name.value.trim() });
            renaming = null;
            toast('Template saved');
            await reload();
          });
        },
      },
      h('div', { class: 'form-grid' }, field('Code', code), field('Name', name)),
      h(
        'div',
        { class: 'form-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-danger',
            onclick: confirmTap(async () => {
              await del(`/api/workouts/templates/${t.id}`);
              renaming = null;
              toast(`${t.name} deleted`, { type: 'info' });
              await reload();
            }, 'Delete template?'),
          },
          icon('trash'),
          'Delete',
        ),
        h('span', { class: 'spacer' }),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-ghost',
            onclick: () => {
              renaming = null;
              draw();
            },
          },
          'Cancel',
        ),
        save,
      ),
    );
  }

  function templateCard(t) {
    const open = openTemplates.has(t.id);
    const ready = t.exercises.filter((e) => e.readyToProgress).length;
    const isNext = data.next?.templateId === t.id;
    const toggle = () => {
      if (open) openTemplates.delete(t.id);
      else openTemplates.add(t.id);
      draw();
    };
    const head = h(
      'button',
      { type: 'button', class: 'gy-tpl-head', 'aria-expanded': String(open), onclick: toggle },
      h('div', { class: ['workout-badge', 'gy-badge-sm'] }, t.code),
      h(
        'div',
        { class: 'grow' },
        h('div', { class: 'row wrap' }, h('strong', {}, t.name), isNext && h('span', { class: 'badge kcal' }, 'Next'), !t.active && h('span', { class: 'badge' }, 'Inactive')),
        h('div', { class: 'small muted' }, plural(t.exercises.length, 'exercise'), ready ? h('span', { class: 'c-protein' }, ` · ${ready} ready to progress`) : null),
      ),
      icon(open ? 'chevronUp' : 'chevronDown', 'gy-chev'),
    );
    if (!open) return h('section', { class: 'card gy-tpl', 'data-template-id': t.id }, head);

    const startBtn = h('button', { type: 'button', class: 'btn btn-sm' }, icon('play'), 'Start');
    startBtn.addEventListener('click', () => start(t.id, startBtn));
    const list = h('div', { class: 'gy-tex-list' }, t.exercises.length ? t.exercises.map((ex, i) => exerciseItem(t, ex, i)) : h('p', { class: 'small muted' }, 'No exercises yet.'));
    if (t.exercises.length > 1) {
      dragCleanups.push(
        attachReorder(list, {
          itemSelector: ':scope > .gy-tex',
          handleSelector: '[data-drag-handle]',
          isDisabled: () => reorderingTemplates.has(t.id),
          onReorder: async (from, to, meta) => {
            if (reorderingTemplates.has(t.id)) {
              // A save is still in flight: show the order it is saving, and keep keyboard focus on the same item.
              const stay = meta?.via === 'keyboard' ? t.exercises[from]?.id : null;
              draw();
              focusDragHandle(t.id, stay, stay != null);
              return;
            }
            reorderingTemplates.add(t.id);
            const prev = [...t.exercises];
            const moved = prev[from];
            const viaKeyboard = meta?.via === 'keyboard';
            // Show the new order at once, then save it; put it back only if the server refuses the save itself.
            const order = moveIndex(t.exercises, from, to);
            const ids = order.map((e) => e.id);
            t.exercises = order;
            draw();
            focusDragHandle(t.id, moved?.id, viaKeyboard);
            try {
              await patch(`/api/workouts/templates/${t.id}`, { exerciseOrder: ids });
            } catch (err) {
              reorderingTemplates.delete(t.id);
              t.exercises = prev;
              draw();
              focusDragHandle(t.id, moved?.id, viaKeyboard);
              toastError(err);
              return;
            }
            try {
              const fresh = await loadGym(ctx.today);
              // A kept copy from this phone can still hold the old order: never let a stale answer undo the save.
              if (!fresh.fromPhone) data = fresh;
            } catch {
              /* the save went through: keep showing the new order even if the reload failed */
            }
            reorderingTemplates.delete(t.id);
            if (ctx.alive()) {
              draw();
              focusDragHandle(t.id, moved?.id, viaKeyboard);
            }
          },
        }),
      );
    }
    return h(
      'section',
      { class: 'card gy-tpl open', 'data-template-id': t.id },
      head,
      renaming === t.id ? renameForm(t) : null,
      list,
      adding === t.id
        ? exerciseForm(t, null)
        : h(
            'div',
            { class: 'card-foot' },
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-primary btn-sm',
                onclick: () => openLibrarySheet(t),
              },
              icon('book'),
              'From library',
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-outline btn-sm',
                onclick: () => {
                  adding = t.id;
                  editing = null;
                  draw();
                },
              },
              icon('plus'),
              'Custom',
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-ghost btn-sm',
                onclick: () => {
                  renaming = renaming === t.id ? null : t.id;
                  draw();
                },
              },
              icon('edit'),
              'Rename',
            ),
            h('span', { class: 'spacer' }),
            !data.activeSession && startBtn,
          ),
    );
  }

  let newTemplateOpen = false;
  function newTemplate() {
    if (!newTemplateOpen) {
      return h(
        'button',
        {
          type: 'button',
          class: 'btn btn-outline btn-block',
          onclick: () => {
            newTemplateOpen = true;
            draw();
          },
        },
        icon('plus'),
        'New template',
      );
    }
    const used = new Set(data.templates.map((t) => t.code.toUpperCase()));
    const suggestion = 'CDEFGHIJ'.split('').find((c) => !used.has(c)) ?? '';
    const code = h('input', { type: 'text', value: suggestion, maxlength: 12, required: true, autocomplete: 'off' });
    const name = h('input', { type: 'text', placeholder: `Workout ${suggestion}`, maxlength: 80, autocomplete: 'off' });
    const save = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Create');
    return card(
      { title: 'New template' },
      h(
        'form',
        {
          class: 'stack',
          onsubmit: (e) => {
            e.preventDefault();
            busy(save, async () => {
              const t = await post('/api/workouts/templates', { code: code.value.trim(), name: name.value.trim() || undefined });
              newTemplateOpen = false;
              openTemplates.add(t.id);
              adding = t.id;
              toast(`${t.name} created. Add its exercises.`);
              await reload();
            });
          },
        },
        h('div', { class: 'form-grid' }, field('Code', code), field('Name', name)),
        h(
          'div',
          { class: 'form-actions' },
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-ghost',
              onclick: () => {
                newTemplateOpen = false;
                draw();
              },
            },
            'Cancel',
          ),
          save,
        ),
      ),
    );
  }

  /* ---------------- history ---------------- */
  const expanded = new Map(); // session id → detail element
  let shown = 5;
  /* First what is already here, then everything from the server. */
  function moreWorkouts() {
    const older = shown >= data.history.length && data.history.length === 20;
    if (shown >= data.history.length && !older) return null;
    const btn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-block mt-1' }, 'Show older workouts', icon('chevronDown'));
    btn.addEventListener('click', () =>
      busy(btn, async () => {
        if (older) data.history = (await get('/api/workouts/history?limit=200')).history;
        shown = older ? 200 : 20;
        const list = historyCard();
        btn.closest('.gy-recent').replaceWith(list);
      }),
    );
    return btn;
  }
  function historyCard() {
    if (!data.history.length) return card({ title: 'Recent workouts' }, empty('calendar', 'No completed workouts yet', 'Finished sessions show up here with sets, volume and cardio.'));
    return card(
      { title: 'Recent workouts', class: 'gy-recent' },
      h(
        'div',
        { class: 'list' },
        data.history.slice(0, shown).map((s) => {
          const body = h('div', { class: 'gy-hist-body', hidden: true });
          const chev = icon('chevronDown', 'gy-chev');
          const row = h(
            'button',
            { type: 'button', class: 'gy-hist-row', 'aria-expanded': 'false' },
            h('div', { class: 'workout-badge gy-badge-sm' }, s.templateCode || '+'),
            h('div', { class: 'li-main' }, h('div', { class: 'li-title' }, s.templateName), h('div', { class: 'li-sub' }, `${relDay(s.sessionDate, ctx.today)} · ${plural(s.workingSets, 'set')} · ${fmt(s.volumeKg)} kg${s.cardioMin ? ` · ${fmt(s.cardioMin)} min cardio` : ''}`)),
            chev,
          );
          row.addEventListener('click', async () => {
            const open = body.hidden;
            body.hidden = !open;
            row.setAttribute('aria-expanded', String(open));
            if (!open || expanded.has(s.id)) return;
            expanded.set(s.id, true);
            body.replaceChildren(h('div', { class: 'small muted' }, 'Loading…'));
            try {
              const dd = await get(`/api/workouts/sessions/${s.id}`);
              body.replaceChildren(
                ...dd.exercises
                  .filter((ex) => ex.sets.some((x) => x.completed))
                  .map((ex) => {
                    const done = ex.sets.filter((x) => x.completed);
                    return h('div', { class: 'gy-hist-ex' }, h('div', { class: 'small strong' }, ex.name), h('div', { class: 'small muted num' }, done.map((x) => `${x.isWarmup ? 'W ' : ''}${w(x.weightKg)}×${x.reps ?? '—'}`).join(', ')));
                  }),
                ...dd.cardio.map((c) => h('div', { class: 'small muted' }, `${c.phase === 'warmup' ? 'Warm-up' : 'Cardio'}: ${c.modality === 'stationary_bike' ? 'bike' : 'incline treadmill'} ${fmt(c.durationMin, 1)} min`)),
                ...(dd.session.notes ? [h('p', { class: 'small faint' }, dd.session.notes)] : []),
                h('a', { class: 'btn btn-sm btn-outline mt-1', href: `/workout/${s.id}` }, 'Open'),
              );
            } catch (err) {
              expanded.delete(s.id);
              body.replaceChildren(h('div', { class: 'small c-danger' }, err.message));
            }
          });
          return h('div', { class: 'gy-hist' }, row, body);
        }),
      ),
      moreWorkouts(),
    );
  }

  /* ---------------- page ---------------- */
  /* Film yourself (form checks, progress clips): only a small corner preview, or none, while recording. */
  let filmSheet = null;
  ctx.onCleanup(() => filmSheet?.close.force());
  function videoCard() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return null;
    return h(
      'button',
      {
        class: 'card gy-video',
        type: 'button',
        onclick: async () => {
          const m = await import(`../recorder.js${buildQuery()}`);
          filmSheet = m.openVideoRecorder({ title: 'Record video', name: 'gym' });
          filmSheet?.dialog.addEventListener('close', () => (filmSheet = null));
        },
      },
      icon('video'),
      h('span', { class: 'grow' }, h('strong', {}, 'Record a video'), h('span', { class: 'small muted' }, 'Stays on your phone')),
      icon('chevronRight', 'gy-chev'),
    );
  }

  function discoverBar() {
    return h(
      'div',
      { class: 'gy-discover' },
      h(
        'button',
        { type: 'button', class: 'gy-discover-btn', onclick: openSchedulesSheet },
        h('span', { class: 'gy-disc-ico is-mint' }, icon('sparkles')),
        h('span', { class: 'grow' }, h('strong', {}, 'Workout schedules'), h('span', { class: 'small muted' }, '8 ready-made splits')),
        icon('chevronRight', 'gy-chev'),
      ),
      h(
        'button',
        { type: 'button', class: 'gy-discover-btn', onclick: () => openLibrarySheet(null) },
        h('span', { class: 'gy-disc-ico is-blue' }, icon('book')),
        h('span', { class: 'grow' }, h('strong', {}, 'Exercise library'), h('span', { class: 'small muted' }, '52 lifts with videos')),
        icon('chevronRight', 'gy-chev'),
      ),
    );
  }

  function draw() {
    clearDrag();
    expanded.clear();
    ctx.root.replaceChildren(...[
      h('div', { class: 'page-head' }, h('h1', {}, 'Gym'), h('span', { class: 'spacer' }), data.activeSession ? weekRow() : null),
      data.fromPhone && h('p', { class: 'small muted gy-kept', role: 'status' }, icon('info'), 'No signal: this is what this phone last knew.'),
      h(
        'div',
        { class: 'grid-2' },
        h('div', { class: 'col' }, data.activeSession ? resumeCard() : nextCard(), discoverBar(), videoCard(), strengthCard(data.strength)),
        h('div', { class: 'col' }, historyCard(), balanceCard(data.recentSets), h('div', { class: 'section-label' }, 'Templates'), data.templates.map(templateCard), newTemplate()),
      ),
    ].filter(Boolean));
  }

  draw();
  loadCatalog()
    .then(() => {
      if (ctx.alive() && openExercises.size) draw();
    })
    .catch(() => {});
}
