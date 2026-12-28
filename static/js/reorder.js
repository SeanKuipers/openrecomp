/**
 * Reusable drag-to-reorder engine: a grip handle drags an item up and down its list (mouse, touch and pen), the
 * arrow keys move the item of a focused handle one place, and the pure index helpers are shared with tests.
 * Listeners live on the container (event delegation), so a view may replace its children at any time without
 * attaching anything again.
 * CSP note: no inline styles — the dragged item and its neighbours move through CSS custom properties
 * (--drag-y, --drag-shift) set with the CSSOM; layout and transitions live in app.css.
 */
import { buzz } from './dom.js';

const START_PX = 4; // vertical movement before a press on a handle becomes a drag
const EDGE = 96; // px from the top/bottom of the viewport where auto-scroll starts
const MAX_SPEED = 18; // px per frame at the very edge
const CLICK_MS = 150; // how long a click right after a drag is swallowed

/**
 * A new array with the item at `from` moved to `to`. A shallow copy when nothing moves (same index) or when either
 * index is outside the list, so callers never get a hole or a silent wrap-around.
 */
export function moveIndex(list, from, to) {
  const out = Array.isArray(list) ? list.slice() : [];
  const n = out.length;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= n || to < 0 || to >= n || from === to) return out;
  const [item] = out.splice(from, 1);
  out.splice(to, 0, item);
  return out;
}

/**
 * Target index (0..rects.length-1) for the item at `from` while the pointer is at `pointerY`.
 * Every other item gives way once the pointer is past its own vertical midpoint (`top + height / 2`), so the number
 * of midpoints above the pointer is the slot the dragged item takes. Midpoints come from the layout at the start of
 * the drag, so the list never oscillates, and each item is measured on its own: an open exercise card and a closed
 * line both give way at the right place. The dragged item itself is skipped, so it never fights its own old slot.
 * `rects`: [{ top, bottom, height }] in list order, in the same coordinate space (document or viewport) as `pointerY`.
 */
export function computeDropIndex(rects, pointerY, from) {
  const list = Array.isArray(rects) ? rects : [];
  const n = list.length;
  if (!n) return 0;
  let to = 0;
  for (let i = 0; i < n; i++) {
    if (i === from) continue;
    const r = list[i];
    if (!r) continue;
    const h = Number.isFinite(r.height) ? r.height : (r.bottom - r.top) || 0;
    if (pointerY > r.top + h / 2) to++;
  }
  return Math.max(0, Math.min(n - 1, to));
}

/**
 * attachReorder(container, { itemSelector, handleSelector = '[data-drag-handle]', onReorder, isDisabled }) → cleanup()
 * - Drag: press a handle (an element matching handleSelector inside an item), move 4 px or more, release. `onReorder(from, to, { via: 'pointer' })`
 *   is called once, after the styles are cleared, only when the item really moved.
 * - Keyboard: ArrowUp / ArrowDown on a focused handle calls `onReorder(from, to, { via: 'keyboard' })`.
 * - Escape or pointercancel ends a drag where it started, with no onReorder.
 */
export function attachReorder(container, opts = {}) {
  const { itemSelector, handleSelector = '[data-drag-handle]', onReorder, isDisabled } = opts;
  if (!container || !itemSelector) return () => {};

  let drag = null;
  let unblockClick = null;

  const off = () => !!isDisabled?.();
  const scrollTop = () => Math.max(0, window.scrollY || 0);

  /** The handle the event started on, when it belongs to this container. */
  const handleFrom = (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return null;
    const handle = target.closest(handleSelector);
    return handle && container.contains(handle) ? handle : null;
  };

  /**
   * The items as they are now (children may have been replaced since the last event) and the handle's place in them.
   * The item is the one containing the handle, not handle.closest(itemSelector): itemSelector may be scoped to the
   * container (`:scope > .gy-ex`), and `closest` would read `:scope` as the handle itself and never match.
   */
  const locate = (handle) => {
    const items = [...container.querySelectorAll(itemSelector)];
    if (items.length < 2) return null;
    const item = items.find((el) => el.contains(handle));
    if (!item) return null;
    return { items, item, from: items.indexOf(item) };
  };

  const stopAutoScroll = (d) => {
    if (d.scrollRaf) window.cancelAnimationFrame?.(d.scrollRaf);
    d.scrollRaf = 0;
  };

  /** Px to scroll this frame: the deeper the pointer is in the top/bottom band, the faster; 0 away from the edges. */
  const edgeSpeed = (y) => {
    const h = window.innerHeight || 0;
    const band = Math.min(EDGE, h / 4);
    if (!band) return 0;
    if (y < band) return -Math.min(MAX_SPEED, Math.max(2, Math.ceil(((band - y) / band) * MAX_SPEED)));
    if (y > h - band) return Math.min(MAX_SPEED, Math.max(2, Math.ceil(((y - (h - band)) / band) * MAX_SPEED)));
    return 0;
  };

  /** Move the dragged item with the finger and let the items it passes slide out of the way. */
  const applyDrag = (d, clientY) => {
    const docY = clientY + scrollTop();
    d.item.style.setProperty('--drag-y', `${docY - (d.startY + d.startScrollY)}px`);
    const to = computeDropIndex(d.rects, docY, d.from);
    if (to === d.to) return;
    d.to = to;
    buzz(6);
    const shift = d.rects[d.from].height + d.gap;
    for (let i = 0; i < d.items.length; i++) {
      if (i === d.from) continue;
      const el = d.items[i];
      let y = 0;
      if (d.from < to && i > d.from && i <= to) y = -shift;
      else if (d.from > to && i >= to && i < d.from) y = shift;
      el.style.setProperty('--drag-shift', `${y}px`);
      el.classList.add('gy-drag-shifting');
    }
  };

  const scheduleAutoScroll = (d) => {
    if (d.scrollRaf || !edgeSpeed(d.clientY) || typeof window.requestAnimationFrame !== 'function') return;
    d.scrollRaf = window.requestAnimationFrame(() => autoScrollStep(d));
  };

  const autoScrollStep = (d) => {
    d.scrollRaf = 0;
    if (drag !== d || !d.active) return;
    if (!d.item.isConnected) {
      endDrag(true);
      return;
    }
    const speed = edgeSpeed(d.clientY);
    if (!speed) return;
    const before = window.scrollY;
    window.scrollBy(0, speed);
    const after = window.scrollY;
    applyDrag(d, d.clientY);
    // At the top or bottom the page does not move: wait for the next pointer move or scroll instead of asking for frames.
    if (after === before) return;
    if (drag === d && d.active) scheduleAutoScroll(d);
  };

  /**
   * Swallow the click the browser sends right after a drag: one click, or at most CLICK_MS. Independent of the cleanup
   * returned by attachReorder: a view that redraws itself from onReorder (and so tears its listeners down) must not
   * also disarm this guard, or the trailing click would land on whatever the redraw put under the finger.
   */
  const suppressClick = () => {
    unblockClick?.();
    const guard = (ev) => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      ev.stopImmediatePropagation?.();
      unblockClick?.();
    };
    const timer = setTimeout(() => unblockClick?.(), CLICK_MS);
    timer?.unref?.();
    unblockClick = () => {
      window.removeEventListener('click', guard, true);
      clearTimeout(timer);
      unblockClick = null;
    };
    window.addEventListener('click', guard, true);
  };

  /** Page scrolled (by the finger, the wheel or auto-scroll): the drag follows, unless its item was redrawn away. */
  const onScroll = () => {
    const d = drag;
    if (!d) return;
    if (!d.item.isConnected) {
      endDrag(true);
      return;
    }
    if (!d.active) return;
    applyDrag(d, d.clientY);
    scheduleAutoScroll(d);
  };

  /** The window lost focus mid-drag (another app, a sheet, the address bar): never leave the drag or body class stuck. */
  const onBlur = () => {
    if (drag) endDrag(true);
  };

  const endDrag = (cancelled) => {
    const d = drag;
    if (!d) return;
    drag = null;
    stopAutoScroll(d);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerCancel);
    window.removeEventListener('keydown', onWindowKey, true);
    window.removeEventListener('scroll', onScroll, { capture: true });
    window.removeEventListener('blur', onBlur);
    try {
      d.handle.releasePointerCapture?.(d.pointerId);
    } catch {
      /* the pointer is already gone */
    }
    if (!d.active) return;
    container.classList.remove('gy-drag-list');
    document.body?.classList.remove('gy-reordering');
    for (const el of d.items) {
      el.classList.remove('gy-drag-item', 'gy-drag-shifting', 'gy-drag-active');
      el.style.removeProperty('--drag-y');
      el.style.removeProperty('--drag-shift');
    }
    suppressClick();
    // A detached item means the list was redrawn mid-drag: the saved indices point at the old DOM, so never reorder.
    if (!cancelled && d.item.isConnected && d.to !== d.from) onReorder?.(d.from, d.to, { via: 'pointer' });
  };

  const onPointerDown = (e) => {
    if (drag) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.isPrimary === false) return;
    if (off()) return;
    const handle = handleFrom(e);
    if (!handle) return;
    const found = locate(handle);
    if (!found) return;
    // The handle owns the gesture from here: no text selection, no page scroll fighting the drag, no tap turning into a drag.
    e.preventDefault?.();
    const startY = e.clientY;
    const startScrollY = scrollTop();
    const rects = found.items.map((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top + startScrollY, bottom: r.bottom + startScrollY, height: r.height };
    });
    const gap = Math.max(0, rects[1].top - rects[0].bottom);
    drag = { pointerId: e.pointerId, handle, item: found.item, items: found.items, from: found.from, startY, startScrollY, rects, gap, active: false, to: found.from, clientY: startY, scrollRaf: 0 };
    try {
      handle.setPointerCapture?.(e.pointerId);
    } catch {
      /* not an active pointer (synthetic events) */
    }
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onWindowKey, true);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('blur', onBlur);
  };

  const onPointerMove = (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const d = drag;
    d.clientY = e.clientY;
    if (!d.item.isConnected) {
      endDrag(true);
      return;
    }
    if (!d.active) {
      // A press that barely moves is a tap on the handle, not a drag: nothing changes until it clears START_PX.
      if (Math.abs(e.clientY + scrollTop() - (d.startY + d.startScrollY)) < START_PX) return;
      d.active = true;
      container.classList.add('gy-drag-list');
      d.item.classList.add('gy-drag-active');
      for (const el of d.items) el.classList.add('gy-drag-item');
      document.body?.classList.add('gy-reordering');
      buzz(10);
    }
    if (e.cancelable) e.preventDefault?.();
    applyDrag(d, e.clientY);
    scheduleAutoScroll(d);
  };

  const onPointerUp = (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    endDrag(false);
  };

  const onPointerCancel = (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    endDrag(true);
  };

  const onWindowKey = (e) => {
    if (!drag || e.key !== 'Escape') return;
    e.preventDefault?.();
    endDrag(true);
  };

  const onKeyDown = (e) => {
    if (drag || off()) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const handle = handleFrom(e);
    if (!handle) return;
    const found = locate(handle);
    if (!found) return;
    const { items, from } = found;
    if (e.key === 'ArrowUp' && from > 0) {
      e.preventDefault();
      onReorder?.(from, from - 1, { via: 'keyboard' });
    } else if (e.key === 'ArrowDown' && from < items.length - 1) {
      e.preventDefault();
      onReorder?.(from, from + 1, { via: 'keyboard' });
    }
  };

  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('keydown', onKeyDown);

  return () => {
    container.removeEventListener('pointerdown', onPointerDown);
    container.removeEventListener('keydown', onKeyDown);
    if (drag) endDrag(true);
  };
}
