/**
 * /workout/:id: the active session. One exercise is open at a time (the rest are one line each, or all open if you
 * like that better), and the timer says which set comes next. One tap per set (prefilled weight/reps, ± steppers so the keyboard can stay
 * down), rest timer, live PR badges, per-exercise strength trends, a one-tap "machine busy" swap, cardio, finish.
 * The screen stays on while a workout is in progress (Screen Wake Lock, can be turned off).
 * Set changes update rows in place (no full re-render) and the summary is recomputed locally. Every change is kept on
 * the phone and sent through the outbox, so a gym without signal never costs a set or a wait; a
 * workout started there has a temporary id at first. Only reopening or deleting a finished workout needs the server.
 */
import { del, get, localDate, patch, post } from '../api.js';
import { buildQuery, busy, buzz, card, confirmTap, dateDay, empty, exerciseGuide, field, fmt, h, icon, numVal, openSheet, plural, segmented, toast, unitInput } from '../dom.js';
import { catalogExercises, extraExercise, finishOnPhone, keepNote, keepWorkout, knownExercises, loadWorkout, refreshCatalog, refreshKnown, reorderOnPhone, swapOnPhone } from '../gym-store.js';
import { equipmentOf, muscleStrip, musclesFor, warmUpFor } from '../muscles.js';
import { onOutbox, realId, send, sentPath, settled, tempId } from '../outbox.js';
import { attachReorder, moveIndex } from '../reorder.js';
import { openTrend, prOf, recap, setsText, withSets } from '../strength.js';
import * as timer from '../timer.js';

const CARDIO_KEY = 'recomp.cardio';
const WAKE_KEY = 'recomp.wakeLock'; // '0' = let the screen sleep; anything else (default) = keep it on
const ALL_KEY = 'recomp.gym.all'; // '1' = every exercise open
const MODALITY = { incline_treadmill: 'Incline treadmill', stationary_bike: 'Stationary bike', other: 'Other' };

const w = (n) => (n == null ? 'BW' : fmt(n, 2));
const restLabel = (sec) => `${sec}s`;
const timeOf = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

function cardioPrefs() {
  try {
    return JSON.parse(localStorage.getItem(CARDIO_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

export default async function render(ctx) {
  const id = Number(ctx.params.id);
  const sessionPath = `/api/workouts/sessions/${id}`;
  let d = await loadWorkout(id);
  // Started without signal and known to the server by now: its real address from here on.
  if (d.session.id > 0 && d.session.id !== id) history.replaceState(history.state, '', `/workout/${d.session.id}`);
  const completed = () => !!d.session.completedAt;
  let justFinished = false;

  /* ---------------- changes: kept on the phone, sent by the outbox ---------------- */
  /** What was typed but not sent yet (a short pause ends typing); sent at once when the page closes. */
  const typing = new Map();
  function saveSoon(set, body) {
    const t = typing.get(set) ?? { body: {} };
    clearTimeout(t.timer);
    Object.assign(t.body, body);
    t.timer = setTimeout(() => saveNow(set), 600);
    typing.set(set, t);
  }
  function saveNow(set) {
    const t = typing.get(set);
    if (!t) return;
    clearTimeout(t.timer);
    typing.delete(set);
    send('PATCH', `/api/workouts/sets/${set.id}`, t.body);
  }
  const saveAllNow = () => [...typing.keys()].forEach(saveNow);
  const onHide = () => document.visibilityState === 'hidden' && saveAllNow();
  document.addEventListener('visibilitychange', onHide);
  const stopListening = onOutbox((e) => {
    // The server said no to a change (a weight that can't be right, a set removed elsewhere): show what it has.
    if (e.type === 'rejected' && ctx.alive()) reload().catch(() => {});
  });
  ctx.onCleanup(() => {
    saveAllNow();
    stopListening();
    document.removeEventListener('visibilitychange', onHide);
  });
  /** For the few things only the server can work out. */
  async function needSignal(what) {
    saveAllNow();
    if (!(await settled(6000))) throw new Error(`${what} needs signal. Your sets are safe on this phone.`);
  }

  /* ---------------- keep the screen on (Screen Wake Lock) ---------------- */
  const wakeSupported = 'wakeLock' in navigator;
  let wakeWanted = wakeSupported && localStorage.getItem(WAKE_KEY) !== '0';
  let wakeLock = null;
  let wakePending = false;
  let alive = true;
  let wakeChip = null;

  function paintWake() {
    if (!wakeChip) return;
    wakeChip.classList.toggle('on', wakeWanted);
    wakeChip.classList.toggle('held', !!wakeLock);
    wakeChip.setAttribute('aria-pressed', String(wakeWanted));
    wakeChip.title = wakeWanted ? (wakeLock ? 'The screen stays on during this workout' : 'Keeps the screen on when this tab is visible') : 'The screen may sleep';
  }
  async function acquireWake() {
    if (!wakeSupported || !wakeWanted || !alive || completed() || wakeLock || wakePending || document.visibilityState !== 'visible') return;
    wakePending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!alive || !wakeWanted || completed()) {
        lock.release().catch(() => {});
        return;
      }
      wakeLock = lock;
      // The browser drops the lock when the tab is hidden; visibilitychange takes it again.
      lock.addEventListener('release', () => {
        if (wakeLock === lock) wakeLock = null;
        paintWake();
      });
    } catch {
      wakeLock = null; // refused (battery saver, no user gesture yet…): the chip stays as a wish
    } finally {
      wakePending = false;
      paintWake();
    }
  }
  function releaseWake() {
    const lock = wakeLock;
    wakeLock = null;
    lock?.release().catch(() => {});
    paintWake();
  }
  const onVisibility = () => {
    if (document.visibilityState === 'visible') acquireWake();
  };
  document.addEventListener('visibilitychange', onVisibility);
  ctx.onCleanup(() => {
    alive = false;
    document.removeEventListener('visibilitychange', onVisibility);
    releaseWake();
  });

  function wakeToggle() {
    if (!wakeSupported) return null;
    wakeChip = h(
      'button',
      {
        type: 'button',
        class: 'chip gy-wake',
        onclick: () => {
          wakeWanted = !wakeWanted;
          localStorage.setItem(WAKE_KEY, wakeWanted ? '1' : '0');
          if (wakeWanted) acquireWake();
          else releaseWake();
          paintWake();
        },
      },
      icon('sun'),
      'Keep screen on',
    );
    paintWake();
    return wakeChip;
  }

  /* ---------------- film a set (form check), small or no preview while recording ---------------- */
  let filmSheet = null;
  ctx.onCleanup(() => filmSheet?.close.force());
  function filmChip() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return null;
    return h(
      'button',
      {
        type: 'button',
        class: 'chip gy-film',
        onclick: async () => {
          const m = await import(`../recorder.js${buildQuery()}`);
          const name = d.session.templateName || 'workout';
          filmSheet = m.openVideoRecorder({ title: 'Film a set', name });
          filmSheet?.dialog.addEventListener('close', () => (filmSheet = null));
        },
      },
      icon('video'),
      'Film a set',
    );
  }

  /* ---------------- summary (local) ---------------- */
  const sumSets = h('span', { class: 'stat-value' });
  const sumVol = h('span', { class: 'stat-value' });
  const sumCardio = h('span', { class: 'stat-value' });
  const pendingNote = h('p', { class: 'small muted' });

  function allSets() {
    return d.exercises.flatMap((e) => e.sets);
  }
  function updateSummary() {
    const sets = allSets();
    const working = sets.filter((x) => !x.isWarmup);
    const done = working.filter((x) => x.completed);
    const vol = done.reduce((n, x) => n + (x.weightKg ?? 0) * (x.reps ?? 0), 0);
    const cmin = d.cardio.reduce((n, c) => n + (c.durationMin ?? 0), 0);
    sumSets.replaceChildren(`${done.length}`, h('span', { class: 'unit' }, `/ ${working.length}`));
    sumVol.replaceChildren(fmt(vol), h('span', { class: 'unit' }, 'kg'));
    sumCardio.replaceChildren(fmt(cmin), h('span', { class: 'unit' }, 'min'));
    const pending = sets.filter((x) => !x.completed).length;
    if (!completed()) keepWorkout(d);
    pendingNote.textContent = pending ? `${pending} unchecked set${pending === 1 ? '' : 's'} will be dropped when you complete.` : 'Every set is checked. Nice work.';
  }

  /* ---------------- set rows ---------------- */
  function setRow(ex, set, list) {
    const workingIdx = () => ex.sets.filter((x) => !x.isWarmup).indexOf(set);
    const prevSets = (ex.previous?.sets ?? []).filter((x) => !x.isWarmup);
    const numEl = h('span', { class: 'gy-set-num num' });
    const prevEl = h('span', { class: 'gy-set-prev num' });
    const weight = h('input', { type: 'number', inputmode: 'decimal', step: 'any', min: 0, class: 'input-sm gy-in', 'aria-label': 'Weight (kg)', placeholder: '—', value: set.weightKg ?? '' });
    const reps = h('input', { type: 'number', inputmode: 'numeric', step: 1, min: 0, class: 'input-sm gy-in', 'aria-label': 'Reps', placeholder: '—', value: set.reps ?? '' });
    const warm = h('button', { type: 'button', class: 'btn btn-sm gy-warm-btn', 'aria-label': 'Warm-up set', title: 'Warm-up set' }, 'W');
    const check = h('button', { type: 'button', class: 'gy-check', 'aria-label': 'Mark set done' }, icon('check'));
    const remove = h('button', { type: 'button', class: 'btn btn-ghost btn-sm gy-del', 'aria-label': 'Delete set' }, icon('x'));
    const prEl = h('span', { class: 'gy-pr', hidden: true }, icon('trophy'), 'PR');
    // ± steppers (shown on the set that is up next, or one being edited): no keyboard between sets.
    const step = ex.progression?.incrementKg || ex.incrementKg || 2.5;
    const stepBtn = (label, aria, fn) => h('button', { type: 'button', class: 'gy-step num', 'aria-label': aria, onclick: fn }, label);
    const adjW = h('div', { class: 'gy-adj gy-adj-w' }, stepBtn(`−${fmt(step, 2)} kg`, `${fmt(step, 2)} kg less`, () => bumpWeight(-step)), stepBtn(`+${fmt(step, 2)} kg`, `${fmt(step, 2)} kg more`, () => bumpWeight(step)));
    const adjR = h('div', { class: 'gy-adj gy-adj-r' }, stepBtn('−1 rep', 'One rep less', () => bumpReps(-1)), stepBtn('+1 rep', 'One rep more', () => bumpReps(1)));
    const planned = set.weightKg;
    const row = h('div', { class: 'gy-set' }, h('div', { class: 'gy-set-id' }, h('div', { class: 'gy-set-top' }, numEl, prEl), prevEl), weight, reps, warm, check, remove, adjW, adjR);
    row.set = set;

    function paint() {
      row.classList.toggle('done', set.completed);
      row.classList.toggle('warm', set.isWarmup);
      warm.classList.toggle('on', set.isWarmup);
      warm.setAttribute('aria-pressed', String(set.isWarmup));
      check.setAttribute('aria-pressed', String(set.completed));
      check.setAttribute('aria-label', set.completed ? 'Set done (tap to undo)' : 'Mark set done');
      numEl.textContent = set.isWarmup ? 'W' : String(workingIdx() + 1);
      const p = set.isWarmup ? null : prevSets[workingIdx()];
      prevEl.textContent = p ? `Prev ${w(p.weightKg)} kg × ${p.reps ?? '—'}` : set.isWarmup ? 'Warm-up' : 'Prev —';
      const pr = set.completed ? prOf(set, ex.pr) : null;
      prEl.hidden = !pr;
      prEl.title = pr ? (pr.weight ? `Heaviest ${ex.name} yet` : `Best estimated 1RM yet: ${fmt(pr.est, 1)} kg`) : '';
      row.classList.toggle('pr', !!pr);
    }
    row.paint = paint;

    const onWeight = () => {
      set.weightKg = numVal(weight);
      set.touched = true;
      paint();
      updateSummary();
      saveSoon(set, { weightKg: set.weightKg });
    };
    const onReps = () => {
      set.reps = numVal(reps) == null ? null : Math.round(numVal(reps));
      set.touched = true;
      paint();
      updateSummary();
      saveSoon(set, { reps: set.reps });
    };
    weight.addEventListener('input', onWeight);
    reps.addEventListener('input', onReps);
    function bumpWeight(dx) {
      const cur = numVal(weight);
      if (cur == null && dx < 0) return;
      weight.value = String(Math.max(0, Math.round(((cur ?? 0) + dx) * 100) / 100));
      buzz(6);
      onWeight();
    }
    function bumpReps(dx) {
      const cur = numVal(reps);
      if (cur == null && dx < 0) return;
      reps.value = String(Math.max(0, Math.round(cur ?? 0) + dx));
      buzz(6);
      onReps();
    }
    for (const inp of [weight, reps]) inp.addEventListener('focus', () => inp.select());

    let askedReps = false;
    let askedWeight = null; // the weight that was asked about
    check.addEventListener('click', () => {
      const next = !set.completed;
      const body = { completed: next, weightKg: numVal(weight), reps: numVal(reps) == null ? null : Math.round(numVal(reps)) };
      // Easily forgotten at an exercise without a last time: such a set counts for nothing. (A plank has no reps: tick again.)
      if (next && body.reps == null && !askedReps) {
        askedReps = true;
        reps.focus();
        return void toast('How many reps? Tick again to leave it empty.', { type: 'info' });
      }
      // 375 for 37.5: such a record would stay the best for ever.
      const best = ex.pr?.bestWeightKg;
      if (next && best > 0 && body.weightKg > Math.max(best * 1.5, best + 20) && askedWeight !== body.weightKg) {
        askedWeight = body.weightKg;
        return void toast(`${w(body.weightKg)} kg is far above your best (${w(best)} kg). Tick again if it is right.`, { type: 'warn', ms: 6000 });
      }
      Object.assign(set, body);
      if (next && !set.isWarmup && set.weightKg != null && set.weightKg !== planned) carryWeight(ex, set, planned, list);
      refreshRows(ex, list);
      updateSummary();
      // A record: above the bests before this workout and above this workout's other sets (one toast per record).
      const record = next && prOf(set, ex.pr) && prOf(set, withSets(ex.pr, ex.sets.filter((x) => x !== set && x.completed)));
      if (record) {
        buzz([18, 60, 18, 60, 40]);
        row.classList.remove('pr-new');
        void row.offsetWidth; // restart the flash
        row.classList.add('pr-new');
        toast(`New PR! ${ex.name}: ${w(set.weightKg)} kg × ${set.reps}${record.e1rm ? ` (est. 1RM ${fmt(record.est, 1)} kg)` : ''}`);
      } else buzz(next ? [18] : 8);
      if (next && timer.autoRest.get() && !completed() && d.exercises.some(pending)) timer.start(ex.restSeconds || 90);
      else {
        timer.unlockAudio();
        if (next) timer.plan(ex.restSeconds || 90, true); // whoever starts the rest by hand gets this exercise's rest
      }
      timer.refresh();
      saveSoon(set, body);
      saveNow(set);
    });
    warm.addEventListener('click', () => {
      set.isWarmup = !set.isWarmup;
      for (const r of list.children) r.paint?.();
      updateSummary();
      saveSoon(set, { isWarmup: set.isWarmup });
      saveNow(set);
    });
    remove.addEventListener(
      'click',
      confirmTap(async () => {
        saveNow(set);
        send('DELETE', `/api/workouts/sets/${set.id}`);
        ex.sets.splice(ex.sets.indexOf(set), 1);
        row.remove();
        refreshRows(ex, list);
        updateSummary();
      }, 'Del?'),
    );
    paint();
    return row;
  }

  /** Repaint an exercise's set rows and mark the one that is up next (it shows the ± steppers). */
  function refreshRows(ex, list) {
    const next = ex.sets.find((x) => !x.completed);
    for (const r of list.children) {
      r.paint?.();
      r.classList.toggle('current', r.set === next);
    }
    list.onRefresh?.();
  }

  /** Another weight than planned: the sets after it that had the same plan get it too. */
  function carryWeight(ex, set, planned, list) {
    let changed = false;
    for (const later of ex.sets.slice(ex.sets.indexOf(set) + 1)) {
      if (later.completed || later.isWarmup || later.weightKg !== planned) continue;
      later.weightKg = set.weightKg;
      saveSoon(later, { weightKg: later.weightKg });
      changed = true;
    }
    if (changed) list.replaceChildren(...ex.sets.map((x) => (x === set ? [...list.children].find((r) => r.set === x) : setRow(ex, x, list))));
  }

  /** Add a planned set to an exercise: on the phone right away (with a temporary id), then on the server. */
  function addSet(ex, { weightKg = null, reps = null } = {}) {
    const setNumber = Math.min(50, Math.max(0, ...ex.sets.map((x) => x.setNumber ?? 0)) + 1);
    // The name always goes along: a swapped-in exercise keeps its template slot but not the slot's name.
    const body = { exerciseName: ex.name, setNumber, weightKg, reps, completed: false, ...(ex.id !== 0 && ex.templateExerciseId ? { templateExerciseId: ex.templateExerciseId } : {}) };
    const set = { id: tempId(), sessionId: id, templateExerciseId: null, isWarmup: false, ...body };
    ex.sets.push(set);
    send('POST', `${sessionPath}/sets`, body, { temp: set.id });
    return set;
  }

  /* ---------------- exercise cards ---------------- */
  function exerciseCard(ex) {
    const list = h('div', { class: 'gy-sets' });
    for (const set of ex.sets) list.append(setRow(ex, set, list));
    refreshRows(ex, list);
    const p = ex.progression;
    const isExtra = ex.id === 0;
    const target = isExtra ? 'Extra exercise' : `${ex.targetSets} × ${ex.repMin}–${ex.repMax}`;

    /** Goes away by itself (in the CSS) once a set of this exercise is done. */
    const warmUp = completed() ? [] : warmUpFor(ex, d.exercises);
    const warmLine = warmUp.length
      ? h('p', { class: 'small gy-warmup num' }, h('span', { class: 'muted' }, 'Warm up first'), warmUp.map((s) => h('span', { class: 'gy-warmup-set' }, h('b', {}, `${fmt(s.kg, 1)} kg`), ` × ${s.reps}`)))
      : null;

    const addBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm' }, icon('plus'), 'Add set');
    addBtn.addEventListener('click', () => {
      const last = ex.sets[ex.sets.length - 1];
      const set = addSet(ex, { weightKg: last?.weightKg ?? p?.suggestedWeightKg ?? null, reps: last?.reps ?? null });
      list.append(setRow(ex, set, list));
      refreshRows(ex, list);
      updateSummary();
    });
    const trendBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon', 'aria-label': `Strength trend: ${ex.name}`, title: 'Strength trend', onclick: () => openTrend(ex.name) }, icon('chart'));
    const canSwap = ex.templateExerciseId > 0 || ex.sets.some((x) => !x.completed);
    const swapBtn = canSwap ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm gy-swap-btn', 'aria-label': `Swap ${ex.name} for another exercise, this workout only`, onclick: () => openSwap(ex) }, icon('repeat'), 'Swap') : null;
    const undoBtn = ex.swappedFrom ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'aria-label': `Back to ${ex.swappedFrom}` }, 'Undo') : null;
    undoBtn?.addEventListener('click', () => swap(ex, ex.swappedFrom));

    /* The note of this exercise (seat height, grip): kept with the exercise, so it is there again next time. */
    const canNote = !isExtra && ex.templateExerciseId === ex.id && !ex.swappedFrom && !completed();
    const noteBtn = canNote ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => editNote() }, icon('edit'), 'Note') : null;
    const noteHost = h('div', { class: 'gy-note' });
    function showNote() {
      noteHost.replaceChildren(
        ...(!ex.notes ? [] : canNote ? [h('button', { type: 'button', class: 'gy-note-btn small', title: 'Change this note', onclick: () => editNote() }, h('span', {}, ex.notes), icon('edit'))] : [h('p', { class: 'small muted' }, ex.notes)]),
      );
      if (noteBtn) noteBtn.hidden = !!ex.notes;
    }
    function editNote() {
      const input = h('input', { type: 'text', value: ex.notes ?? '', maxlength: 300, placeholder: 'Seat 4, pin 7, narrow grip…', 'aria-label': `Note for ${ex.name}`, enterkeyhint: 'done' });
      const save = () => {
        const notes = input.value.trim();
        if (notes !== (ex.notes ?? '')) {
          ex.notes = notes;
          send('PATCH', `/api/workouts/exercises/${ex.id}`, { notes });
          keepNote(ex.id, notes);
          keepWorkout(d);
        }
        showNote();
      };
      noteHost.replaceChildren(h('form', { class: 'gy-note-form', onsubmit: (e) => (e.preventDefault(), input.blur()) }, input, h('button', { type: 'submit', class: 'btn btn-sm' }, 'Save')));
      if (noteBtn) noteBtn.hidden = true;
      input.addEventListener('blur', save, { once: true });
      input.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        input.value = ex.notes ?? '';
        input.blur();
      });
      input.focus();
    }
    showNote();

    // All done: on to the next one. The button is there instead of a jump by itself, so a rep can still be corrected.
    const nextHost = h('div', { class: 'gy-on-host' });
    const foot = h('div', { class: 'gy-ex-foot' }, addBtn, noteBtn, nextHost);
    list.onRefresh = () => {
      const isDone = ex.sets.length > 0 && ex.sets.every((x) => x.completed);
      const to = isDone && !showAll ? nextExercise(ex) : null;
      nextHost.replaceChildren(
        ...(isDone && !showAll
          ? [h('button', { type: 'button', class: 'btn btn-primary btn-block gy-on', onclick: () => (to ? openExercise(to) : toFinish()) }, h('span', { class: 'gy-on-name' }, to ? `Next: ${to.name}` : 'Last one done: finish'), icon(to ? 'chevronRight' : 'chevronDown'))]
          : []),
      );
      foot.classList.toggle('done', isDone && !showAll);
    };
    list.onRefresh();

    return h(
      'section',
      { class: ['card', 'gy-ex', ex.readyToProgress && 'ready'], 'aria-label': ex.name },
      h(
        'div',
        { class: 'gy-ex-head' },
        d.exercises.length > 1 &&
          h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon gy-drag-handle', 'data-drag-handle': '1', 'aria-label': `Reorder ${ex.name}`, 'aria-keyshortcuts': 'ArrowUp ArrowDown', title: 'Drag or use arrow keys to reorder' }, icon('grip')),
        h('div', { class: 'grow' }, h('h3', { class: 'gy-ex-name' }, ex.name), h('div', { class: 'gy-ex-meta num' }, h('span', { class: 'badge' }, target), !isExtra && h('span', { class: 'badge' }, icon('timer'), restLabel(ex.restSeconds)), p?.incrementKg && !isExtra ? h('span', { class: 'faint tiny' }, `+${fmt(p.incrementKg, 2)} kg steps`) : null)),
        h('div', { class: 'gy-ex-tools' }, trendBtn, swapBtn),
      ),
      ex.swappedFrom && h('div', { class: 'gy-swapped small' }, icon('repeat'), h('span', { class: 'grow' }, 'Instead of ', h('strong', {}, ex.swappedFrom), ', this workout only'), undoBtn),
      noteHost,
      ex.readyToProgress
        ? h(
            'div',
            { class: 'gy-prog' },
            icon('trendUp'),
            h(
              'div',
              {},
              h('strong', {}, `Hit top reps last session — try +${fmt(p.incrementKg, 2)} kg today!`),
              p.suggestedWeightKg != null && h('div', { class: 'small' }, `Suggested: ${fmt(p.suggestedWeightKg, 2)} kg × ${ex.repMin}+ reps`),
            ),
          )
        : p?.hint && !isExtra && h('p', { class: 'small faint gy-hint' }, p.hint),
      warmLine,
      ex.sets.length ? h('div', { class: 'gy-set-head tiny' }, h('span', {}, 'Set'), h('span', {}, 'kg'), h('span', {}, 'Reps'), h('span', {}), h('span', {}, 'Done'), h('span', {})) : null,
      list,
      foot,
      exerciseGuide(ex),
      muscleStrip(ex.name),
    );
  }

  /* ---------------- one exercise at a time ---------------- */
  let showAll = localStorage.getItem(ALL_KEY) === '1';
  const pending = (ex) => ex.sets.some((x) => !x.completed);
  const firstOpen = () => (d.exercises.find((x) => pending(x) && x.sets.some((y) => y.completed)) ?? d.exercises.find(pending))?.name ?? null;
  let openName = firstOpen();
  const exHost = h('div', { class: 'stack' });

  /** The next exercise with sets to do: after this one, else one that was passed over. */
  function nextExercise(ex) {
    const at = d.exercises.indexOf(ex);
    return [...d.exercises.slice(at + 1), ...d.exercises.slice(0, at)].find(pending) ?? null;
  }
  /** What the timer shows: the set you are resting for. */
  function upNext() {
    const cur = d.exercises.find((x) => x.name === openName);
    const ex = cur && pending(cur) ? cur : cur ? nextExercise(cur) : d.exercises.find(pending);
    if (!ex) return '';
    const set = ex.sets.find((x) => !x.completed);
    const load = set.weightKg != null || set.reps != null ? `${w(set.weightKg)}${set.weightKg != null ? ' kg' : ''}${set.reps != null ? ` × ${set.reps}` : ''}` : '';
    if (ex !== cur) return `Next: ${ex.name}`;
    const what = showAll ? ex.name : set.isWarmup ? 'Warm-up' : `Set ${ex.sets.filter((x) => !x.isWarmup).indexOf(set) + 1} of ${ex.sets.filter((x) => !x.isWarmup).length}`;
    return [what, load].filter(Boolean).join(' · ');
  }
  function openExercise(ex) {
    openName = ex.name;
    drawExercises();
    timer.refresh();
    exHost.children[d.exercises.indexOf(ex)]?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  }
  const toFinish = () => {
    openName = null;
    drawExercises();
    allBtn.scrollIntoView({ block: 'start' });
  };

  /** "75 kg × 6, 6, 5", or set by set when the weights differ. */
  function didText(sets) {
    const real = sets.some((x) => !x.isWarmup) ? sets.filter((x) => !x.isWarmup) : sets;
    const same = real.every((x) => x.weightKg === real[0].weightKg);
    const kg = (x) => (x.weightKg == null ? 'BW' : `${w(x.weightKg)} kg`);
    return same ? `${kg(real[0])} × ${real.map((x) => x.reps ?? '—').join(', ')}` : real.map((x) => `${kg(x)} × ${x.reps ?? '—'}`).join(', ');
  }
  /** An exercise as one line: what is planned, or what you did. */
  function exerciseLine(ex) {
    const done = ex.sets.filter((x) => x.completed);
    const working = ex.sets.filter((x) => !x.isWarmup);
    const isDone = done.length > 0 && !pending(ex);
    const first = working.find((x) => !x.completed) ?? working[0];
    const sub = done.length
      ? didText(done)
      : [`${plural(working.length, 'set')}`, first?.weightKg != null && `${w(first.weightKg)} kg`, first?.reps != null && `${first.reps} reps`].filter(Boolean).join(' · ');
    return h(
      'div',
      { class: ['card', 'gy-line', isDone && 'done'] },
      d.exercises.length > 1 &&
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon gy-drag-handle', 'data-drag-handle': '1', 'aria-label': `Reorder ${ex.name}`, 'aria-keyshortcuts': 'ArrowUp ArrowDown', title: 'Drag or use arrow keys to reorder' }, icon('grip')),
      h(
        'button',
        { type: 'button', class: 'gy-line-btn', 'aria-expanded': 'false', onclick: () => openExercise(ex) },
        h('span', { class: 'gy-line-mark num' }, isDone ? icon('check') : done.length ? `${done.length}/${ex.sets.length}` : String(d.exercises.indexOf(ex) + 1)),
        h('span', { class: 'gy-line-main' }, h('span', { class: 'gy-line-name' }, ex.name), h('span', { class: 'gy-line-sub num' }, sub)),
        ex.readyToProgress && !done.length ? h('span', { class: 'badge protein' }, icon('trendUp'), `+${fmt(ex.progression.incrementKg, 2)} kg`) : null,
        icon('chevronDown', 'gy-chev'),
      ),
    );
  }
  function drawExercises() {
    exHost.replaceChildren(
      ...(d.exercises.length ? d.exercises.map((ex) => (showAll || ex.name === openName ? exerciseCard(ex) : exerciseLine(ex))) : [card({}, empty('gym', 'No exercises yet', 'Add an exercise below to start logging sets.'))]),
    );
  }

  /* Reorder exercises by dragging the grip (or with the keyboard on it): phone first, then the server. */
  const stopReorder = attachReorder(exHost, {
    itemSelector: ':scope > .gy-ex, :scope > .gy-line',
    handleSelector: '[data-drag-handle]',
    isDisabled: () => Boolean(d.session.completedAt) || d.exercises.length < 2,
    onReorder: (from, to, meta) => {
      if (from === to || completed() || d.exercises.length < 2) return;
      saveAllNow();
      const next = moveIndex(d.exercises, from, to);
      const order = next.map((e) => e.name);
      reorderOnPhone(d, order);
      drawExercises();
      timer.refresh();
      send('POST', `/api/workouts/sessions/${realId(id)}/reorder-exercises`, { order });
      if (meta?.via === 'keyboard') exHost.children[to]?.querySelector('[data-drag-handle]')?.focus();
    },
  });
  ctx.onCleanup(stopReorder);
  const allBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm gy-all',
    onclick: () => {
      showAll = !showAll;
      localStorage.setItem(ALL_KEY, showAll ? '1' : '0');
      if (!showAll) openName = firstOpen();
      drawAllBtn();
      drawExercises();
      timer.refresh();
    },
  });
  const drawAllBtn = () => allBtn.replaceChildren(icon('list'), showAll ? 'Show one exercise at a time' : 'Open all exercises');

  /* ---------------- machine busy: swap an exercise for this workout only ---------------- */
  function swap(ex, to) {
    saveAllNow();
    const from = ex.name;
    // Nothing planned any more (every set done, or removed): plan what is left of the target first.
    if (!ex.sets.some((x) => !x.completed)) for (let n = Math.max(1, (ex.targetSets || 1) - ex.sets.filter((x) => !x.isWarmup).length); n > 0; n--) addSet(ex);
    const { name, sets } = swapOnPhone(d, ex, to);
    send('POST', `${sessionPath}/swap-exercise`, { from, to: name, templateExerciseId: ex.templateExerciseId || null, sets });
    openName = name;
    draw();
    toast(ex.swappedFrom && to.toLowerCase() === ex.swappedFrom.toLowerCase() ? `Back to ${to}` : `Swapped to ${to} for this workout`);
  }

  function mergeSwapCandidates() {
    const out = [...knownExercises()];
    const seen = new Set(out.map((n) => n.name.toLowerCase()));
    for (const c of catalogExercises()) {
      const k = c.name.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ name: c.name, lastDate: null, sessions: 0, inTemplate: false, inLibrary: true, category: c.category, equipment: c.equipment, videoUrl: c.videoUrl });
    }
    return out;
  }

  function openSwap(ex) {
    let names = mergeSwapCandidates();
    let eqFilter = 'All';
    const currentEq = equipmentOf(ex.swappedFrom ?? ex.name);
    const search = h('input', { type: 'search', placeholder: 'Search 52+ exercises, or type your own', autocomplete: 'off', enterkeyhint: 'go', maxlength: 80, 'aria-label': 'Exercise' });
    const eqRow = h('div', { class: 'chips scroll gy-lib-chips', role: 'group', 'aria-label': 'Filter by equipment' });
    const listEl = h('div', { class: 'list gy-swap-list' }, h('p', { class: 'small muted' }, 'Loading…'));
    const useBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, icon('repeat'), 'Swap');
    let sheet = null;
    const pick = (to) => {
      if (to.toLowerCase() === ex.name.toLowerCase()) return toast(`This is ${ex.name}. Pick another exercise.`, { type: 'warn' });
      sheet?.close();
      swap(ex, to);
    };
    // What trains the same muscles as the exercise of the template comes first — prioritizing OTHER equipment/methods.
    const muscles = musclesFor(ex.swappedFrom ?? ex.name)?.main ?? [];
    const alike = (n) => (musclesFor(n.name)?.main ?? []).some((m) => muscles.includes(m));
    const eqOf = (n) => equipmentOf(n.name, n.equipment ?? null);
    const otherMethod = (n) => {
      const e = eqOf(n);
      return Boolean(currentEq && e && e !== currentEq);
    };
    const planned = (n) => d.exercises.some((x) => x.name.toLowerCase() === n.name.toLowerCase());
    const subOf = (n) => {
      const eq = eqOf(n);
      if (planned(n)) return [eq, 'Also in this workout'].filter(Boolean).join(' · ');
      if (n.lastDate) return [eq, `Last ${dateDay(n.lastDate)} · ${plural(n.sessions, 'session')}`].filter(Boolean).join(' · ');
      if (n.inTemplate) return [eq, 'In a template, not done yet'].filter(Boolean).join(' · ');
      return [eq || 'Library', n.videoUrl ? 'video' : null].filter(Boolean).join(' · ');
    };
    const row = (n) => {
      const eq = eqOf(n);
      return h(
        'button',
        { type: 'button', class: 'list-item gy-swap-item', onclick: () => pick(n.name) },
        h(
          'div',
          { class: 'li-main' },
          h('div', { class: 'row wrap tight' }, h('span', { class: 'li-title' }, n.name), eq && alike(n) && otherMethod(n) && h('span', { class: 'badge protein' }, eq)),
          h('div', { class: 'li-sub' }, subOf(n)),
        ),
        icon('chevronRight'),
      );
    };
    function paintEqFilters() {
      const avail = [...new Set(names.map(eqOf).filter(Boolean))];
      const opts = [
        { value: 'All', label: 'All methods' },
        ...(currentEq ? [{ value: 'Other', label: `Not ${currentEq}` }] : []),
        ...avail.map((e) => ({ value: e, label: e })),
      ];
      eqRow.replaceChildren(
        ...opts.map((o) =>
          h(
            'button',
            {
              type: 'button',
              class: ['chip', eqFilter === o.value && 'on'],
              onclick: () => {
                eqFilter = o.value;
                paintEqFilters();
                paintList();
              },
            },
            o.label,
          ),
        ),
      );
    }
    function paintList() {
      const q = search.value.trim().toLowerCase();
      const items = names.filter((n) => {
        if (n.name.toLowerCase() === ex.name.toLowerCase()) return false;
        const eq = eqOf(n);
        if (eqFilter === 'Other' && currentEq && eq === currentEq) return false;
        if (eqFilter !== 'All' && eqFilter !== 'Other' && eq !== eqFilter) return false;
        if (q && !`${n.name} ${n.category ?? ''} ${eq ?? ''}`.toLowerCase().includes(q)) return false;
        return true;
      });
      const sameMuscles = items.filter(alike);
      const diffEq = sameMuscles.filter(otherMethod);
      const sameEq = sameMuscles.filter((n) => !diffEq.includes(n));
      const others = items.filter((n) => !sameMuscles.includes(n)).slice(0, 60);
      const label = (text) => h('div', { class: 'section-label gy-swap-label' }, text);
      listEl.replaceChildren(
        ...(items.length
          ? [
              ...(diffEq.length ? [label(currentEq ? `Same muscles · other than ${currentEq}` : 'Same muscles · other methods'), ...diffEq.map(row)] : []),
              ...(sameEq.length ? [label(diffEq.length ? `Same muscles · ${currentEq || 'same method'}` : 'Same muscles'), ...sameEq.map(row)] : []),
              ...((diffEq.length || sameEq.length) && others.length ? [label('Other exercises')] : []),
              ...others.map(row),
            ]
          : [h('p', { class: 'small muted' }, q ? `Nothing matches: tap Swap to do "${search.value.trim()}".` : 'No exercises match this filter — switch to All methods or type one above.')]),
      );
    }
    search.addEventListener('input', paintList);
    const form = h(
      'form',
      {
        class: 'row',
        onsubmit: (e) => {
          e.preventDefault();
          const to = search.value.trim();
          if (!to) return search.focus();
          pick(to);
        },
      },
      h('div', { class: 'grow' }, search),
      useBtn,
    );
    sheet = openSheet(
      `Swap ${ex.name}`,
      h('div', { class: 'stack' }, h('p', { class: 'small muted' }, 'Machine busy? Same-muscle alternatives using other equipment appear first, with form videos and cues.'), form, eqRow, listEl),
      { class: 'gy-swap-sheet' },
    );
    paintEqFilters();
    if (names.length) paintList();
    Promise.all([refreshKnown().catch(() => {}), refreshCatalog().catch(() => {})]).then(() => {
      names = mergeSwapCandidates();
      paintEqFilters();
      paintList();
    });
  }

  /* ---------------- ad-hoc exercise ---------------- */
  function addExerciseCard() {
    const known = h('datalist', { id: 'gy-known' }, mergeSwapCandidates().map((x) => h('option', { value: x.name })));
    const name = h('input', { type: 'text', placeholder: 'e.g. Cable Face Pulls', autocomplete: 'off', enterkeyhint: 'done', maxlength: 80, list: 'gy-known', 'aria-label': 'Exercise to add' });
    const btn = h('button', { type: 'submit', class: 'btn' }, icon('plus'), 'Add');
    const form = h(
      'form',
      {
        class: 'row',
        onsubmit: (e) => {
          e.preventDefault();
          const n = name.value.trim().replace(/\s+/g, ' ');
          if (!n) return name.focus();
          let ex = d.exercises.find((x) => x.name.toLowerCase() === n.toLowerCase());
          if (!ex) d.exercises.push((ex = extraExercise(knownExercises().find((x) => x.name.toLowerCase() === n.toLowerCase())?.name ?? n)));
          addSet(ex, { weightKg: ex.progression?.suggestedWeightKg, reps: ex.previous?.sets.find((x) => !x.isWarmup)?.reps });
          openName = ex.name;
          draw();
          toast(`${ex.name} added`);
        },
      },
      h('div', { class: 'grow' }, name, known),
      btn,
    );
    return card({ title: 'Add an exercise', hint: 'not in the template' }, form);
  }

  /* ---------------- cardio ---------------- */
  function cardioCard() {
    const listEl = h('div', { class: 'list' });
    const formHost = h('div', {});
    function paintList() {
      listEl.replaceChildren(
        ...(d.cardio.length
          ? d.cardio.map((c) => {
              const parts = [`${fmt(c.durationMin, 1)} min`];
              if (c.speedKmh != null) parts.push(`${fmt(c.speedKmh, 1)} km/h`);
              if (c.inclinePct != null) parts.push(`${fmt(c.inclinePct, 1)}% incline`);
              if (c.resistance != null) parts.push(`resistance ${fmt(c.resistance, 1)}`);
              return h(
                'div',
                { class: 'list-item' },
                h('span', { class: 'gy-cardio-icon' }, icon(c.modality === 'stationary_bike' ? 'bike' : 'run')),
                h('div', { class: 'li-main' }, h('div', { class: 'li-title' }, `${c.phase === 'warmup' ? 'Warm-up' : 'Post-lifting'} · ${MODALITY[c.modality] ?? c.modality}`), h('div', { class: 'li-sub' }, parts.join(' · '))),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-ghost btn-sm btn-icon',
                    'aria-label': 'Delete cardio',
                    onclick: confirmTap(async () => {
                      send('DELETE', `/api/workouts/cardio/${c.id}`);
                      d.cardio = d.cardio.filter((x) => x.id !== c.id);
                      paintList();
                      updateSummary();
                    }, 'Del?'),
                  },
                  icon('trash'),
                ),
              );
            })
          : [h('p', { class: 'small muted' }, 'No cardio yet. A 5-minute warm-up and 15–20 minutes after lifting work well.')]),
      );
    }

    function openForm(phase) {
      const prefs = cardioPrefs();
      let modality = prefs.modality ?? 'incline_treadmill';
      const dur = unitInput('min', { value: phase === 'warmup' ? 5 : (prefs.postMin ?? 15), min: 0, max: 300 });
      const speed = unitInput('km/h', { value: prefs.speedKmh ?? '', min: 0, max: 30 });
      const incline = unitInput('%', { value: prefs.inclinePct ?? '', min: -10, max: 40 });
      const resist = unitInput('lvl', { value: prefs.resistance ?? '', min: 0, max: 100 });
      const tread = h('div', { class: 'form-grid' }, field('Speed', speed), field('Incline', incline));
      const bike = h('div', { class: 'form-grid' }, field('Resistance', resist));
      const showMod = () => {
        tread.hidden = modality !== 'incline_treadmill';
        bike.hidden = modality !== 'stationary_bike';
      };
      const quickDur =
        phase === 'post'
          ? h(
              'div',
              { class: 'chips' },
              [15, 20].map((m) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'chip',
                    onclick: () => {
                      dur.input.value = m;
                    },
                  },
                  `${m} min`,
                ),
              ),
            )
          : null;
      const save = h('button', { type: 'submit', class: 'btn btn-primary' }, icon('check'), 'Add cardio');
      const form = h(
        'form',
        {
          class: 'stack gy-cardio-form',
          onsubmit: (e) => {
            e.preventDefault();
            busy(save, async () => {
              const body = { phase, modality, durationMin: numVal(dur.input) ?? (phase === 'warmup' ? 5 : 15) };
              if (modality === 'incline_treadmill') Object.assign(body, { speedKmh: numVal(speed.input), inclinePct: numVal(incline.input) });
              if (modality === 'stationary_bike') body.resistance = numVal(resist.input);
              const c = { id: tempId(), sessionId: id, speedKmh: null, inclinePct: null, resistance: null, notes: '', ...body };
              send('POST', `${sessionPath}/cardio`, body, { temp: c.id });
              localStorage.setItem(
                CARDIO_KEY,
                JSON.stringify({ ...prefs, modality, speedKmh: body.speedKmh ?? prefs.speedKmh, inclinePct: body.inclinePct ?? prefs.inclinePct, resistance: body.resistance ?? prefs.resistance, postMin: phase === 'post' ? body.durationMin : prefs.postMin }),
              );
              d.cardio.push(c);
              d.cardio.sort((a, b) => (a.phase === b.phase ? 0 : a.phase === 'warmup' ? -1 : 1));
              paintList();
              updateSummary();
              formHost.replaceChildren();
              toast(`${phase === 'warmup' ? 'Warm-up' : 'Cardio'} logged`);
            });
          },
        },
        h('div', { class: 'row between' }, h('strong', {}, phase === 'warmup' ? '5-min warm-up' : 'Post-lifting cardio'), h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon', 'aria-label': 'Close', onclick: () => formHost.replaceChildren() }, icon('x'))),
        segmented(
          [
            { value: 'incline_treadmill', label: 'Incline treadmill' },
            { value: 'stationary_bike', label: 'Stationary bike' },
          ],
          modality,
          (v) => {
            modality = v;
            showMod();
          },
          { class: 'block' },
        ),
        h('div', { class: 'form-grid' }, field('Duration', dur), quickDur ? h('div', { class: 'field' }, h('span', { class: 'label' }, 'Quick'), quickDur) : h('div')),
        tread,
        bike,
        h('div', { class: 'form-actions' }, save),
      );
      showMod();
      formHost.replaceChildren(form);
      dur.input.focus();
    }

    paintList();
    return card(
      { title: 'Cardio' },
      h(
        'div',
        { class: 'btn-row' },
        h('button', { type: 'button', class: 'btn btn-outline', onclick: () => openForm('warmup') }, icon('run'), '5-min warm-up'),
        h('button', { type: 'button', class: 'btn btn-outline', onclick: () => openForm('post') }, icon('heart'), 'Post-lifting 15–20 min'),
      ),
      formHost,
      h('div', { class: 'mt-1' }, listEl),
    );
  }

  /* ---------------- finish ---------------- */
  function askFinish(forgot, finish) {
    const n = forgot.length;
    openSheet(n ? `${plural(n, 'set')} not ticked` : 'Nothing is ticked yet', (close) => {
      const button = (cls, ic, text, fn) => h('button', { type: 'button', class: `btn btn-block ${cls}`, onclick: () => (close(), fn?.()) }, icon(ic), text);
      const nameOf = (set) => d.exercises.find((ex) => ex.sets.includes(set)).name;
      return h(
        'div',
        { class: 'stack' },
        h('p', { class: 'small muted' }, n ? `You filled ${n === 1 ? 'this set' : 'these sets'} in but did not tick ${n === 1 ? 'it' : 'them'}. Without a tick ${n === 1 ? 'it does' : 'they do'} not count.` : 'This would count as a workout without any sets.'),
        n > 0 && h('div', { class: 'list' }, forgot.map((set) => h('div', { class: 'list-item' }, h('span', { class: 'li-main' }, nameOf(set)), h('b', { class: 'num' }, `${w(set.weightKg)} × ${set.reps}`)))),
        n > 0 &&
          button('btn-primary btn-lg', 'check', `Count ${n === 1 ? 'it' : 'them'} and complete`, () => {
            for (const set of forgot) {
              set.completed = true;
              saveSoon(set, { completed: true });
            }
            finish();
          }),
        n === 0 && button('btn-primary btn-lg', 'chevronLeft', 'Back to the workout'),
        button('', 'trophy', n ? 'Complete without' : 'Complete anyway', finish),
      );
    });
  }

  function finishCard() {
    const notes = h('textarea', { placeholder: 'How did it feel? Machine settings, seat height…', maxlength: 1000, rows: 3, value: d.session.notes ?? '' });
    notes.addEventListener('blur', () => {
      if (completed() || notes.value === (d.session.notes ?? '')) return;
      d.session.notes = notes.value;
      send('PATCH', sessionPath, { notes: notes.value });
      keepWorkout(d);
    });
    const complete = h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block' }, icon('trophy'), 'Complete workout');
    complete.addEventListener('click', () => {
      // Sets you filled in but did not tick, or nothing ticked at all: that is worth a question, a planned set is not.
      const forgot = allSets().filter((x) => !x.completed && x.touched && x.reps != null);
      if (forgot.length || (!allSets().some((x) => x.completed) && !d.cardio.length)) return void askFinish(forgot, finish);
      finish();
    });
    const finish = () => {
      saveAllNow();
      const completedAt = afterwards() ? d.session.startedAt : new Date().toISOString();
      send('PATCH', sessionPath, { completed: true, completedAt, notes: notes.value });
      for (const ex of d.exercises) ex.sets = ex.sets.filter((x) => x.completed);
      d.session = { ...d.session, completedAt, notes: notes.value };
      finishOnPhone(d);
      releaseWake();
      timer.reset();
      buzz([30, 40, 30]);
      justFinished = true;
      draw();
      window.scrollTo({ top: 0 });
    };
    const discard = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-danger btn-block',
        onclick: confirmTap(async () => {
          typing.forEach((t) => clearTimeout(t.timer));
          typing.clear();
          send('DELETE', sessionPath);
          finishOnPhone(null);
          timer.reset();
          toast('Workout discarded', { type: 'info' });
          ctx.navigate('/workouts');
        }, 'Tap again to discard'),
      },
      icon('trash'),
      'Discard workout',
    );
    return card({ title: 'Finish', class: 'gy-finish' }, h('div', { class: 'stack' }, field('Session notes', notes), pendingNote, complete, discard));
  }

  /* ---------------- completed (read-only summary) ---------------- */
  /** What this workout came to: records first, then what goes up next time. All of it is known on the phone. */
  function recapCard() {
    const done = d.exercises.map((ex) => ({ ex, r: recap(ex) })).filter((x) => x.r);
    const records = done.filter((x) => x.r.record);
    const next = done.filter((x) => x.r.next != null);
    const better = done.filter((x) => x.r.change.dir > 0).length;
    const compared = done.filter((x) => x.ex.previous).length;
    if (!justFinished && !records.length && !next.length && !compared) return null;
    const min = d.session.startedAt ? Math.round((Date.parse(d.session.completedAt) - Date.parse(d.session.startedAt)) / 60_000) : 0;
    const facts = [
      min >= 5 && min <= 240 && `${min} minutes`,
      better > 0 && `more than last time on ${better} of ${plural(compared, 'exercise')}`,
    ].filter(Boolean);
    return card(
      { class: 'accent-protein gy-recap' },
      h('div', { class: 'row' }, h('span', { class: 'gy-recap-ic' }, icon(records.length ? 'trophy' : 'check')), h('div', { class: 'grow' }, h('h2', {}, justFinished ? 'Workout done' : 'How it went'), facts.length > 0 && h('div', { class: 'small muted' }, facts.join(' · ')))),
      records.length > 0 &&
        h(
          'div',
          { class: 'gy-recap-part' },
          h('div', { class: 'label' }, plural(records.length, 'personal record')),
          records.map(({ ex, r }) =>
            h(
              'div',
              { class: 'gy-recap-row' },
              h('span', { class: 'grow' }, ex.name),
              h('b', { class: 'num' }, `${w(r.record.set.weightKg)} kg × ${r.record.set.reps}`),
              h('span', { class: 'small muted num' }, r.record.pr.weight ? `was ${fmt(ex.pr.bestWeightKg, 2)} kg` : 'best set so far'),
            ),
          ),
        ),
      next.length > 0 &&
        h(
          'div',
          { class: 'gy-recap-part' },
          h('div', { class: 'label' }, 'Ready for more next time'),
          next.map(({ ex, r }) => h('div', { class: 'gy-recap-row' }, h('span', { class: 'grow' }, ex.name), h('b', { class: 'num c-protein' }, `${fmt(r.next, 2)} kg`))),
        ),
      justFinished && h('a', { class: 'btn btn-primary btn-block mt-2', href: '/workouts' }, 'Back to Gym'),
    );
  }

  function completedView() {
    const reopen = h('button', { type: 'button', class: 'btn btn-sm' }, icon('refresh'), 'Reopen');
    reopen.addEventListener('click', () =>
      busy(reopen, async () => {
        await needSignal('Reopening a workout');
        d = await patch(sentPath(sessionPath), { completed: false });
        toast('Workout reopened');
        draw();
      }),
    );
    const remove = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-danger btn-sm',
        onclick: confirmTap(async () => {
          await needSignal('Deleting a finished workout');
          await del(sentPath(sessionPath));
          toast('Workout deleted', { type: 'info' });
          ctx.navigate('/workouts');
        }, 'Delete?'),
      },
      icon('trash'),
      'Delete',
    );
    return [
      ...d.exercises.map((ex) => {
        const sets = ex.sets.filter((x) => x.completed);
        const change = recap(ex)?.change;
        const last = ex.previous?.sets.filter((x) => !x.isWarmup) ?? [];
        return card(
          { title: ex.name, action: [change && h('span', { class: ['badge gy-change', change.dir > 0 && 'protein'] }, change.text), h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-icon', 'aria-label': `Strength trend: ${ex.name}`, title: 'Strength trend', onclick: () => openTrend(ex.name) }, icon('chart'))] },
          sets.length
            ? h(
                'div',
                { class: 'chips' },
                sets.map((x) => {
                  const pr = prOf(x, ex.pr);
                  return h('span', { class: ['badge', x.isWarmup ? '' : 'protein', pr && 'gy-pr-chip'], title: pr ? 'Personal record' : null }, pr && icon('trophy'), `${x.isWarmup ? 'W ' : ''}${w(x.weightKg)} × ${x.reps ?? '—'}`);
                }),
              )
            : h('p', { class: 'small muted' }, 'No sets logged.'),
          sets.length > 0 && last.length > 0 && h('p', { class: 'small muted num mt-1' }, `Last time (${dateDay(ex.previous.date)}): ${setsText(last)}`),
        );
      }),
      d.cardio.length
        ? card(
            { title: 'Cardio' },
            h(
              'div',
              { class: 'list' },
              d.cardio.map((c) => h('div', { class: 'list-item' }, h('span', { class: 'gy-cardio-icon' }, icon(c.modality === 'stationary_bike' ? 'bike' : 'run')), h('div', { class: 'li-main' }, h('div', { class: 'li-title' }, `${c.phase === 'warmup' ? 'Warm-up' : 'Post-lifting'} · ${MODALITY[c.modality] ?? c.modality}`), h('div', { class: 'li-sub' }, `${fmt(c.durationMin, 1)} min`)))),
            ),
          )
        : null,
      d.session.notes ? card({ title: 'Notes' }, h('p', { class: 'small' }, d.session.notes)) : null,
      h('div', { class: 'btn-row' }, reopen, remove),
    ];
  }

  /* ---------------- page ---------------- */
  let bar = null;
  ctx.onCleanup(() => bar?.destroy());

  /** Filled in on another day than it counts for: no rests, no start time, no duration. */
  function afterwards() {
    return localDate(new Date(d.session.startedAt)) !== d.session.sessionDate;
  }
  /** Under the name: the day it counts for. Tap to move it to another one. */
  function dayButton() {
    const when = afterwards() ? 'filled in afterwards' : `started ${timeOf(d.session.startedAt)}`;
    return h('button', { type: 'button', class: 'gy-day num', 'aria-label': `${dateDay(d.session.sessionDate)}, change the day`, onclick: changeDay }, `${dateDay(d.session.sessionDate)} · ${when}`, icon('edit'));
  }
  function changeDay() {
    const input = h('input', { type: 'date', required: true, max: ctx.today, value: d.session.sessionDate });
    const sheet = openSheet('Which day was this workout?', (close) =>
      h(
        'form',
        {
          class: 'stack',
          onsubmit: (e) => {
            e.preventDefault();
            close();
            if (input.value === d.session.sessionDate) return;
            saveAllNow();
            send('PATCH', sessionPath, { sessionDate: input.value });
            d.session = { ...d.session, sessionDate: input.value };
            if (!completed()) keepWorkout(d);
            timer.reset();
            draw();
            toast(`Moved to ${dateDay(input.value)}`);
          },
        },
        field('Day', input, 'It counts for the week this day is in.'),
        h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Save'),
      ),
    );
    ctx.onCleanup(() => sheet.close.force());
  }

  function draw() {
    timer.autoRest.off = !completed() && afterwards();
    bar?.destroy();
    bar = null;
    const done = completed();
    const head = h(
      'div',
      { class: 'page-head' },
      h('a', { href: '/workouts', class: 'btn btn-ghost btn-sm btn-icon', 'aria-label': 'Back to Gym' }, icon('chevronLeft')),
      h('div', { class: ['workout-badge', 'gy-head-badge', !done && 'active'] }, d.session.templateCode || '+'),
      h('div', { class: 'grow' }, h('h1', {}, d.session.templateName || 'Workout'), dayButton()),
      done && h('span', { class: 'badge protein' }, icon('check'), 'Completed'),
    );
    wakeChip = null;
    const tools = done ? null : [wakeToggle(), filmChip()].filter(Boolean);
    const summary = h(
      'div',
      { class: 'cols-3 gy-summary' },
      h('div', { class: 'stat stat-tile' }, h('span', { class: 'stat-label' }, 'Sets'), sumSets),
      h('div', { class: 'stat stat-tile' }, h('span', { class: 'stat-label' }, 'Volume'), sumVol),
      h('div', { class: 'stat stat-tile' }, h('span', { class: 'stat-label' }, 'Cardio'), sumCardio),
    );
    updateSummary();
    if (done) {
      releaseWake();
      ctx.root.replaceChildren(...[head, recapCard(), summary, ...completedView()].filter(Boolean));
      return;
    }
    acquireWake();
    bar = timer.timerBar({ next: upNext });
    timer.plan(d.exercises.find((x) => x.name === openName)?.restSeconds || 90);
    drawAllBtn();
    drawExercises();
    ctx.root.replaceChildren(
      head,
      ...(tools?.length ? [h('div', { class: 'gy-head-tools' }, tools)] : []),
      bar.el,
      exHost,
      ...(d.exercises.length > 1 ? [allBtn] : []),
      addExerciseCard(),
      cardioCard(),
      summary,
      finishCard(),
    );
  }

  async function reload() {
    d = await loadWorkout(id);
    if (ctx.alive()) draw();
  }

  draw();
}
