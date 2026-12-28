/**
 * Tiny DOM toolkit: element builder, SVG icons, toasts, sheets and formatting.
 * CSP note: never set a `style` attribute or innerHTML with markup. Dynamic values go through CSS custom
 * properties set with the CSSOM (`vars: { '--p': 0.5 }` → element.style.setProperty), which CSP allows.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * "?v=<build>" (from the app shell's data-build) for dynamic imports: a versioned URL is fetched fresh after each
 * deploy, whatever the HTTP cache, Cloudflare or an older service worker still holds for the bare file name.
 * Leaf modules only: their own imports ('../dom.js') go without it (the folder already names the build,
 * /static/b/<build>/), so shared modules are never loaded twice.
 */
export function buildQuery() {
  const b = document.getElementById('app')?.dataset.build;
  return b ? `?v=${encodeURIComponent(b)}` : '';
}

/**
 * h('button', { class: 'btn', onclick: fn, disabled: true, vars: { '--p': 0.4 }, dataset: { id: 3 } }, 'Text', child)
 * - class: string | array | { name: bool }
 * - on<event>: listener; value/checked/selected/disabled/hidden/... set as properties
 * - vars: CSS custom properties (CSSOM, CSP-safe); `style` is refused on purpose
 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) applyProps(el, props);
  append(el, children);
  return el;
}

const PROP_KEYS = new Set(['value', 'checked', 'selected', 'disabled', 'hidden', 'readOnly', 'required', 'multiple', 'indeterminate', 'open', 'defaultValue', 'defaultChecked']);

function applyProps(el, props) {
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) {
      if (PROP_KEYS.has(k) && v === false) el[k] = false;
      continue;
    }
    if (k === 'class') el.setAttribute('class', cls(v));
    else if (k === 'vars') for (const [name, val] of Object.entries(v)) el.style.setProperty(name, String(val));
    else if (k === 'dataset') for (const [dk, dv] of Object.entries(v)) el.dataset[dk] = String(dv);
    else if (k === 'style') throw new Error('inline styles are blocked by the CSP: use classes or vars');
    else if (k === 'ref') v(el);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (PROP_KEYS.has(k)) el[k] = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
}

export function cls(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(cls).filter(Boolean).join(' ');
  return Object.entries(v)
    .filter(([, on]) => on)
    .map(([name]) => name)
    .join(' ');
}

export function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false || c === true) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** SVG element (attributes as given; `class` accepted). */
export function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.setAttribute('class', cls(v));
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

/* ---------------------------------------------------------------- icons (24×24 stroke paths) */

const ICONS = {
  home: ['M3 10.5 12 3l9 7.5', 'M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5'],
  food: ['M7 3v8', 'M4 3v5a3 3 0 0 0 6 0V3', 'M7 11v10', 'M17 21V3c-2.5 1.5-4 4.5-4 8h4'],
  gym: ['M6.5 6.5v11', 'M17.5 6.5v11', 'M3 9.5v5', 'M21 9.5v5', 'M6.5 12h11'],
  body: ['M12 4.5a1.8 1.8 0 1 0 0-.01', 'M7 8.5h10', 'M12 8.5v6', 'M9 21l3-6.5L15 21', 'M5 21h14'],
  scale: ['M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M8.5 10a5 5 0 0 1 7 0', 'M12 10l1.5-2'],
  cart: ['M3 4h2l2.4 11.2a1.5 1.5 0 0 0 1.5 1.2h8.7a1.5 1.5 0 0 0 1.5-1.1L21 8H6.2', 'M9.5 20.5a.5.5 0 1 0 0-.01', 'M17.5 20.5a.5.5 0 1 0 0-.01'],
  settings: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'],
  users: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M22 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'],
  key: ['M21 2l-2 2', 'M15.5 7.5l3 3L22 7l-3-3', 'M11.4 11.6a5.5 5.5 0 1 1-7.78 7.78 5.5 5.5 0 0 1 7.78-7.78z', 'M11.4 11.6 19 4'],
  link: ['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'],
  mail: ['M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M22 6l-10 7L2 6'],
  checkin: ['M9 11l3 3 8-8', 'M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M5 12h14'],
  check: ['M20 6 9 17l-5-5'],
  x: ['M18 6 6 18', 'M6 6l12 12'],
  trash: ['M3 6h18', 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6', 'M10 11v6', 'M14 11v6'],
  edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'],
  chevronLeft: ['M15 18l-6-6 6-6'],
  chevronRight: ['M9 18l6-6-6-6'],
  chevronDown: ['M6 9l6 6 6-6'],
  chevronUp: ['M18 15l-6-6-6 6'],
  arrowUp: ['M12 19V5', 'M5 12l7-7 7 7'],
  arrowDown: ['M12 5v14', 'M19 12l-7 7-7-7'],
  copy: ['M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2z', 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'],
  repeat: ['M17 1l4 4-4 4', 'M3 11V9a4 4 0 0 1 4-4h14', 'M7 23l-4-4 4-4', 'M21 13v2a4 4 0 0 1-4 4H3'],
  star: ['M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4 6.1 20.5l1.2-6.5L2.5 9.4l6.6-.9z'],
  bolt: ['M13 2 4 14h7l-1 8 9-12h-7z'],
  flame: ['M12 22c4 0 7-2.7 7-6.8 0-3.3-2.2-5.5-3.4-6.7-.3 1.9-1.3 3-2.4 3.5.5-3.6-1.1-7-4.2-9 .2 3.4-1.6 5.3-3 7A8.4 8.4 0 0 0 5 15.2C5 19.3 8 22 12 22z'],
  drop: ['M12 2.7s-6.5 7-6.5 11.8a6.5 6.5 0 0 0 13 0C18.5 9.7 12 2.7 12 2.7z'],
  coffee: ['M17 8h1a4 4 0 0 1 0 8h-1', 'M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4z', 'M6 2v3', 'M10 2v3', 'M14 2v3'],
  cup: ['M4 10h13v4a6 6 0 0 1-6 6h-1a6 6 0 0 1-6-6z', 'M17 11h1.5a2.5 2.5 0 0 1 0 5H17', 'M9 3c0 2 2 2 2 4', 'M13 3c0 2 2 2 2 4'],
  can: ['M7 5.5 8 3h8l1 2.5', 'M7 5.5h10v14a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 19.5z', 'M7 9h10', 'M7 17h10'],
  glass: ['M5 3h14l-1.6 16.2A2 2 0 0 1 15.4 21H8.6a2 2 0 0 1-2-1.8z', 'M5.6 9h12.8'],
  bubbles: ['M8 19a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M16 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4z', 'M16.5 20a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M9 7a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z'],
  syringe: ['M18 2l4 4', 'M17 7l3-3', 'M19 9 8.7 19.3a1 1 0 0 1-1.4 0l-2.6-2.6a1 1 0 0 1 0-1.4L15 5', 'M9 11l4 4', 'M5 19l-3 3', 'M14 4l6 6'],
  pill: ['M10.5 20.5 20.5 10.5a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7z', 'M8.5 8.5l7 7'],
  steps: ['M4 16v-2.4C4 11.5 3 10.5 3 8c0-2.7 1.5-6 4.5-6C9.4 2 10 3.8 10 5.5c0 3.1-2 5.7-2 8.7V16a2 2 0 1 1-4 0z', 'M20 20v-2.4c0-2.1 1-3.1 1-5.6 0-2.7-1.5-6-4.5-6C14.6 6 14 7.8 14 9.5c0 3.1 2 5.7 2 8.7V20a2 2 0 1 0 4 0z'],
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12'],
  camera: ['M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z', 'M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'],
  image: ['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M21 15l-5-5L5 21'],
  timer: ['M10 2h4', 'M12 14l3-3', 'M12 22a8 8 0 1 0 0-16 8 8 0 0 0 0 16z'],
  play: ['M6 4l14 8-14 8z'],
  pause: ['M7 4h3v16H7z', 'M14 4h3v16h-3z'],
  reset: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'],
  bell: ['M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9', 'M13.7 21a2 2 0 0 1-3.4 0'],
  info: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 16v-4', 'M12 8h.01'],
  alert: ['M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z', 'M12 9v4', 'M12 17h.01'],
  trophy: ['M8 21h8', 'M12 17v4', 'M7 4h10v5a5 5 0 0 1-10 0z', 'M17 5h3v2a3 3 0 0 1-3 3', 'M7 5H4v2a3 3 0 0 0 3 3'],
  chart: ['M3 3v18h18', 'M7 15l4-4 3 3 5-6'],
  trendDown: ['M23 18l-9.5-9.5-5 5L1 6', 'M17 18h6v-6'],
  trendUp: ['M23 6l-9.5 9.5-5-5L1 18', 'M17 6h6v6'],
  calendar: ['M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M16 2v4', 'M8 2v4', 'M3 10h18'],
  search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.35-4.35'],
  download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'],
  logout: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'M16 17l5-5-5-5', 'M21 12H9'],
  list: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
  book: ['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'],
  target: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 18a6 6 0 1 0 0-12 6 6 0 0 0 0 12z', 'M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z'],
  ruler: ['M21.3 8.7 8.7 21.3a1 1 0 0 1-1.4 0l-4.6-4.6a1 1 0 0 1 0-1.4L15.3 2.7a1 1 0 0 1 1.4 0l4.6 4.6a1 1 0 0 1 0 1.4z', 'M7.5 10.5l2 2', 'M10.5 7.5l2 2', 'M13.5 4.5l2 2', 'M4.5 13.5l2 2'],
  heart: ['M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21.2l8.8-8.8a5.5 5.5 0 0 0 0-7.8z'],
  bike: ['M5.5 21a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M18.5 21a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M15 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2z', 'M12 17.5V14l-3-3 4-3 2 3h2'],
  run: ['M13 4a1.5 1.5 0 1 0 0-.01', 'M6 21l3-6 3 2 1 5', 'M9 15l1-5 4-2 2 4h3', 'M10 10l-3 1-1 3'],
  sparkles: ['M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z', 'M19 17l.8 2.2L22 20l-2.2.8L19 23l-.8-2.2L16 20l2.2-.8z'],
  sun: ['M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z', 'M12 1v2', 'M12 21v2', 'M4.2 4.2l1.4 1.4', 'M18.4 18.4l1.4 1.4', 'M1 12h2', 'M21 12h2', 'M4.2 19.8l1.4-1.4', 'M18.4 5.6l1.4-1.4'],
  moon: ['M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z'],
  barcode: ['M3 7V5a2 2 0 0 1 2-2h2', 'M17 3h2a2 2 0 0 1 2 2v2', 'M21 17v2a2 2 0 0 1-2 2h-2', 'M7 21H5a2 2 0 0 1-2-2v-2', 'M7 8v8', 'M10 8v8', 'M13 8v8', 'M17 8v8'],
  grid: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M14 14h7v7h-7z', 'M3 14h7v7H3z'],
  columns: ['M12 3v18', 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z'],
  more: ['M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z', 'M19 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z', 'M5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z'],
  grip: ['M9 6h.01', 'M15 6h.01', 'M9 12h.01', 'M15 12h.01', 'M9 18h.01', 'M15 18h.01'],
  save: ['M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z', 'M17 21v-8H7v8', 'M7 3v5h8'],
  refresh: ['M23 4v6h-6', 'M1 20v-6h6', 'M3.5 9a9 9 0 0 1 14.9-3.4L23 10', 'M1 14l4.6 4.4A9 9 0 0 0 20.5 15'],
  clock: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 6v6l4 2'],
  utensils: ['M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2', 'M7 2v20', 'M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3zm0 0v7'],
  egg: ['M12 22c-4.4 0-7-3-7-7.5S8 2 12 2s7 8 7 12.5S16.4 22 12 22z'],
  volume: ['M11 5 6 9H2v6h4l5 4z', 'M15.5 8.5a5 5 0 0 1 0 7', 'M19 5a10 10 0 0 1 0 14'],
  mute: ['M11 5 6 9H2v6h4l5 4z', 'M22 9l-6 6', 'M16 9l6 6'],
  expand: ['M15 3h6v6', 'M9 21H3v-6', 'M21 3l-7 7', 'M3 21l7-7'],
  rotate: ['M4 9h11a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z', 'M14 2.5a7 7 0 0 1 7 6.5', 'M23 7l-2 2.2L18.8 7'],
  back5: ['M3.5 12a8.5 8.5 0 1 0 2.8-6.3L3.5 8', 'M3.5 3.5V8H8'],
  fwd5: ['M20.5 12a8.5 8.5 0 1 1-2.8-6.3L20.5 8', 'M20.5 3.5V8H16'],
  video: ['M23 7l-7 5 7 5z', 'M3 5h11a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z'],
  mic: ['M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z', 'M19 10v2a7 7 0 0 1-14 0v-2', 'M12 19v4', 'M8 23h8'],
  eye: ['M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'],
  eyeOff: ['M17.9 17.9A10 10 0 0 1 12 20c-7 0-11-8-11-8a18.5 18.5 0 0 1 5.1-5.9', 'M9.9 4.2A9 9 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.2 3.2', 'M14.1 14.1a3 3 0 1 1-4.2-4.2', 'M1 1l22 22'],
  fridge: ['M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z', 'M5 10h14', 'M9 5v2', 'M9 13v3'],
  share: ['M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8', 'M16 6l-4-4-4 4', 'M12 2v13'],
};

export function icon(name, className) {
  const paths = ICONS[name] ?? ICONS.info;
  return s(
    'svg',
    { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false', class: className },
    paths.map((d) => s('path', { d })),
  );
}

/* ---------------------------------------------------------------- formatting */

const nf = new Map();
/** Number with up to `digits` decimals (trailing zeros dropped), locale separators; '—' for null. */
export function fmt(n, digits = 0, dash = '—') {
  if (n == null || n === '' || !Number.isFinite(Number(n))) return dash;
  const key = digits;
  if (!nf.has(key)) nf.set(key, new Intl.NumberFormat('en-GB', { maximumFractionDigits: digits, minimumFractionDigits: 0 }));
  return nf.get(key).format(Number(n));
}
/** Fixed decimals (e.g. weights: 108.4). */
export function fixed(n, digits = 1, dash = '—') {
  if (n == null || n === '' || !Number.isFinite(Number(n))) return dash;
  return Number(n).toFixed(digits);
}
/** Signed delta: +0.4 / −1.2 (true minus sign). */
export function signed(n, digits = 1, dash = '—') {
  if (n == null || !Number.isFinite(Number(n))) return dash;
  const v = Number(n);
  const abs = Math.abs(v).toFixed(digits).replace(/\.0+$/, '');
  if (Number(abs) === 0) return `±${abs}`;
  return `${v > 0 ? '+' : '−'}${abs}`;
}
export const kg = (n, d = 1) => (n == null ? '—' : `${fixed(n, d)} kg`);
/** The pace of the weight in words: ["−0.5 kg a week", "about 3 weeks to your target range at this pace"]. Null while there is no pace yet. */
export function paceText(p) {
  if (!p) return null;
  const speed = Math.abs(p.kgPerWeek) < 0.05 ? 'Weight is steady' : `${signed(p.kgPerWeek)} kg a week`;
  if (!p.toGoKg) return [speed, 'in your target range'];
  if (p.weeksToGo) return [speed, `about ${p.weeksToGo} ${p.weeksToGo === 1 ? 'week' : 'weeks'} to your target range at this pace`];
  return [speed, `${fmt(Math.abs(p.toGoKg), 1)} kg ${p.toGoKg < 0 ? 'above' : 'below'} your target range`];
}
export const grams = (n) => (n == null ? '—' : `${fmt(n, 0)} g`);
export const kcal = (n) => (n == null ? '—' : `${fmt(n, 0)} kcal`);
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const round1 = (n) => Math.round(n * 10) / 10;

/** "YYYY-MM-DD" → Date at local noon (safe across DST). */
export function parseDay(d) {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(y, m - 1, dd, 12);
}
const dfShort = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const dfDay = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const dfLong = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
const dfMonth = new Intl.DateTimeFormat('en-GB', { month: 'short', year: 'numeric' });
/** With the year when it is about a year or more away: "5 Jan" could be either one then. */
const dated = (format, day) => format.format(day) + (Math.abs(day - Date.now()) > 340 * 86_400_000 ? ` ${day.getFullYear()}` : '');
/** "14 Dec", or "14 Dec 2024" */
export const dateShort = (d) => (d ? dated(dfShort, parseDay(d)) : '—');
/** "Mon 14 Dec", or "Sat 14 Dec 2024" */
export const dateDay = (d) => (d ? dated(dfDay, parseDay(d)) : '—');
/** "Dec 2024" */
export const dateMonth = (d) => dfMonth.format(parseDay(d));
/** "Monday 14 December" */
export const dateLong = (d) => (d ? dfLong.format(parseDay(d)) : '—');

/** Today / Yesterday / Tomorrow / "Mon 14 Dec", relative to `today`. */
export function relDay(d, today) {
  if (!d) return '—';
  const diff = Math.round((parseDay(d) - parseDay(today)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === -1) return 'Yesterday';
  if (diff === 1) return 'Tomorrow';
  return dateDay(d);
}

export function plural(n, one, many = one + 's') {
  return `${fmt(n)} ${n === 1 ? one : many}`;
}

/** An amount of a food as you would say it: "1 banana", "225 g", or "1.5× 1 bowl" without a serving weight. */
export function amountText(food, servings) {
  if (servings === 1) return food.servingLabel;
  return food.servingGrams ? `${fmt(food.servingGrams * servings)} g` : `${fmt(servings, 2)}× ${food.servingLabel}`;
}

export const SLOT_LABELS = { breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner', snack: 'Snack' };
export const SLOTS = ['breakfast', 'lunch', 'dinner', 'snack'];

/** The meal slot that fits the time of day (local hour). */
export function slotForHour(hour = new Date().getHours()) {
  if (hour < 10) return 'breakfast';
  if (hour < 14) return 'lunch';
  if (hour >= 17 && hour < 21) return 'dinner';
  return 'snack';
}

/* ---------------------------------------------------------------- toasts */

let toastHost;
/** toast('Logged', { type: 'success'|'error'|'warn'|'info', action: { label, fn }, ms }) */
export function toast(message, opts = {}) {
  const type = opts.type ?? 'success';
  if (type === 'error') message = inWords(message);
  toastHost ??= h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
  // An open sheet covers the rest of the page: a message under it is one nobody sees.
  const place = [...document.querySelectorAll('dialog.sheet[open]')].at(-1) ?? document.body;
  if (toastHost.parentElement !== place) place.append(toastHost);
  const ic = { success: 'check', error: 'alert', warn: 'alert', info: 'info' }[type] ?? 'info';
  let timer;
  const close = () => {
    clearTimeout(timer);
    t.classList.add('out');
    setTimeout(() => t.remove(), 200);
  };
  const t = h(
    'div',
    { class: ['toast', type] },
    icon(ic),
    h('div', { class: 't-msg' }, message),
    opts.action &&
      h(
        'button',
        {
          class: 't-action',
          type: 'button',
          onclick: () => {
            close();
            opts.action.fn();
          },
        },
        opts.action.label,
      ),
  );
  toastHost.append(t);
  while (toastHost.children.length > 3) toastHost.firstChild.remove();
  timer = setTimeout(close, opts.ms ?? (type === 'error' ? 5200 : opts.action ? 5000 : 2600));
  return close;
}

/** The server names fields as in the API ("proteinMin must not be above proteinMax"); people read "Minimum protein …". */
export function inWords(msg) {
  const text = String(msg).replace(/"[^"]*"|(^|: )([A-Z][a-z]+(?:[A-Z][a-z]*)+)\b|\b[a-z]{2,}(?:[A-Z][a-z]*)+\b/g, (m, before = '', name = m) => {
    if (m[0] === '"') return m; // a name someone gave
    if (/^durationMin$/i.test(name)) return `${before}duration`;
    const words = name.replace(/(G|Kg|Cm|Mg|Ml|Pct|At|On)$/, '').split(/(?=[A-Z])/).map((w) => w.toLowerCase());
    const edge = { min: 'minimum', max: 'maximum' }[words.at(-1)];
    return before + (edge ? [edge, ...words.slice(0, -1)] : words).join(' ');
  });
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Error → readable toast (API errors carry the server's message). */
export function toastError(err, fallback = 'Something went wrong') {
  if (err && err.name === 'AbortError') return;
  if (err && err.status === 401) return;
  toast(err?.message || fallback, { type: 'error' });
}

/* ---------------------------------------------------------------- async buttons */

/** Disable a button while `fn` runs; errors become toasts. Returns fn's result (or undefined on error). */
export async function busy(btn, fn) {
  if (btn?.classList.contains('is-busy')) return;
  btn?.classList.add('is-busy');
  if (btn) btn.disabled = true;
  try {
    return await fn();
  } catch (err) {
    toastError(err);
    return undefined;
  } finally {
    btn?.classList.remove('is-busy');
    if (btn) btn.disabled = false;
  }
}

/**
 * Two-tap confirm for destructive buttons (no modal): first tap arms ("Delete?"), second within 3 s runs.
 * Use as onclick: confirmTap(fn, 'Delete?').
 */
export function confirmTap(fn, armedLabel = 'Confirm?') {
  return (ev) => {
    const btn = ev.currentTarget;
    if (btn.dataset.armed === '1') {
      btn.dataset.armed = '';
      btn.classList.remove('confirming');
      clearTimeout(Number(btn.dataset.armTimer));
      if (btn._origChildren) btn.replaceChildren(...btn._origChildren);
      busy(btn, () => fn(ev));
      return;
    }
    btn.dataset.armed = '1';
    btn._origChildren = [...btn.childNodes];
    btn.classList.add('confirming');
    btn.replaceChildren(armedLabel);
    btn.dataset.armTimer = String(
      setTimeout(() => {
        btn.dataset.armed = '';
        btn.classList.remove('confirming');
        if (btn._origChildren) btn.replaceChildren(...btn._origChildren);
      }, 3000),
    );
  };
}

/* ---------------------------------------------------------------- sheet (native <dialog>) */

const openSheets = []; // how to close each open sheet, the top one last
let returning = 0;
/** The back gesture closes the top sheet and leaves the page under it as it is (Android does that by itself). */
function backCloses(e) {
  if (!returning && !openSheets.length) return;
  e.stopImmediatePropagation(); // not for the router
  if (returning) {
    clearTimeout(returning);
    returning = 0;
    return;
  }
  returning = setTimeout(() => (returning = 0), 1000);
  history.forward();
  openSheets.at(-1)();
}
// Here, not when a sheet opens: listeners of the window go in the order they came, and the router (app.js) comes after its imports.
globalThis.window?.addEventListener('popstate', backCloses);

/**
 * openSheet('Edit food', bodyNode | (close) => bodyNode) → { close, dialog }.
 * Bottom sheet on phones, centred dialog on wide screens. Escape / backdrop tap closes; a form with something in it
 * asks for a second time, so a stray tap does not throw away what you typed.
 */
export function openSheet(title, content, opts = {}) {
  const dialog = h('dialog', { class: ['sheet', opts.class] });
  // opts.beforeClose() returning false keeps the sheet open (✕, backdrop tap, Esc / Android back); close.force() skips it.
  const forceClose = () => {
    if (dialog.open) dialog.close();
  };
  const close = () => {
    if (dialog.open && opts.beforeClose?.() === false) return;
    forceClose();
  };
  close.force = forceClose;
  const typed = new Set(); // the fields filled in; one is quickly typed again
  let warnedAt = -Infinity;
  const strayClose = () => {
    if (opts.beforeClose || typed.size < 2 || performance.now() - warnedAt < 5000) return false;
    warnedAt = performance.now();
    toast('Not saved yet. Close once more to throw it away.', { type: 'warn' });
    return true;
  };
  dialog.addEventListener('cancel', (e) => {
    if (e.target === dialog && (strayClose() || opts.beforeClose?.() === false)) e.preventDefault();
  });
  const body = h('div', { class: 'sheet-body' });
  dialog.append(
    h('div', { class: 'sheet-head' }, h('h2', {}, title), h('button', { class: 'btn btn-ghost btn-icon', type: 'button', 'aria-label': 'Close', onclick: close }, icon('x'))),
    body,
  );
  append(body, [typeof content === 'function' ? content(close) : content]);
  body.addEventListener('input', (e) => typed.add(e.target));
  // Selecting text and letting go outside the sheet is a click on the backdrop too: only one that began there counts.
  let downOutside = false;
  dialog.addEventListener('pointerdown', (e) => (downOutside = e.target === dialog));
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog && downOutside && !strayClose()) close();
  });
  const back = () => !strayClose() && close();
  openSheets.push(back);
  dialog.addEventListener('close', () => {
    openSheets.splice(openSheets.indexOf(back), 1);
    if (toastHost && dialog.contains(toastHost)) document.body.append(toastHost); // "Saved" stays on screen
    dialog.remove();
    opts.onClose?.();
  });
  document.body.append(dialog);
  dialog.showModal();
  return { close, dialog, body };
}

/* ---------------------------------------------------------------- small components */

/** Segmented control: segmented([{ value, label }], current, onChange, { class }) */
export function segmented(options, value, onChange, opts = {}) {
  const wrap = h('div', { class: ['segmented', opts.class], role: 'group', 'aria-label': opts.label });
  const buttons = options.map((o) => {
    const b = h(
      'button',
      {
        type: 'button',
        class: { on: String(o.value) === String(value) },
        'aria-pressed': String(String(o.value) === String(value)),
        onclick: () => {
          for (const x of buttons) {
            const on = x === b;
            x.classList.toggle('on', on);
            x.setAttribute('aria-pressed', String(on));
          }
          onChange(o.value);
        },
      },
      o.label ?? String(o.value),
    );
    return b;
  });
  wrap.append(...buttons);
  return wrap;
}

/** Labeled field wrapper. */
export function field(label, input, help) {
  return h('label', { class: 'field' }, h('span', { class: 'label' }, label), input, help && h('span', { class: 'help' }, help));
}

/** Number input with a unit suffix. Returns the wrapper; the input is wrapper.input. */
export function unitInput(unit, props = {}) {
  const input = h('input', { type: 'number', inputmode: 'decimal', step: 'any', autocomplete: 'off', ...props });
  const wrap = h('div', { class: 'input-unit' }, input, h('span', { class: 'unit' }, unit));
  wrap.input = input;
  return wrap;
}

/** Read a number input: null when empty, NaN-safe. */
export function numVal(input) {
  const v = String(input.value ?? '').trim().replace(',', '.');
  if (v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * What you type in a number field stays that number.
 * Scrolling with the pointer on it: the browser would turn the number up or down instead of scrolling the page.
 * A decimal comma: a browser set to English drops it while you type, and 37,5 kg silently became 375. Three digits
 * after it were a thousands comma after all: 1,800 kcal stays 1800.
 */
export function keepNumbers(doc = document) {
  let commaIn = null;
  let key = '';
  const thousands = (text) => /^[1-9]\d{0,2}[.,]\d{3}$/.test(text);
  /** What was typed, with a point for the comma; null when there is nothing to change. */
  const withPoint = (e) => {
    const text = e.data === '' && key === ',' ? ',' : (e.data?.trim() ?? ''); // Safari already took the comma out
    return e.target.type === 'number' && /^-?\d*,\d*$/.test(text) ? text.replace(',', thousands(text) ? '' : '.') : null;
  };
  doc.addEventListener('wheel', (e) => e.target.type === 'number' && e.target === doc.activeElement && e.target.blur(), { passive: true });
  doc.addEventListener('focusin', () => (commaIn = null));
  doc.addEventListener('keydown', (e) => (key = e.key), true);
  doc.addEventListener('beforeinput', (e) => {
    const text = withPoint(e);
    if (text === null || !e.cancelable) return;
    e.preventDefault();
    commaIn = e.target;
    doc.execCommand('insertText', false, text);
  });
  // A keyboard that writes whole words can't be stopped halfway: put the point in afterwards.
  doc.addEventListener('compositionend', (e) => {
    const text = withPoint(e);
    if (text === null || e.target.value !== e.data.trim().replace(',', '')) return;
    e.target.value = text;
    e.target.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // Before the screen's own listeners, so they read the right number.
  doc.addEventListener('input', (e) => e.target === commaIn && thousands(commaIn.value) && (commaIn.value = commaIn.value.replace('.', '')), true);
}
if (typeof document !== 'undefined') keepNumbers(); // not in the tests

export function empty(iconName, title, msg, action) {
  return h('div', { class: 'empty' }, icon(iconName), h('div', { class: 'e-title' }, title), msg && h('div', { class: 'e-msg' }, msg), action);
}

export function card(opts, ...children) {
  const { title, hint, action, class: c, id } = opts ?? {};
  return h(
    'section',
    { class: ['card', c], id },
    (title || action) && h('div', { class: 'card-head' }, title && h('h2', {}, title, hint && h('span', { class: 'hint' }, hint)), h('span', { class: 'spacer' }), action),
    ...children,
  );
}

/** Progress bar: bar(0.6, 'protein') */
export function bar(fraction, variant, extra) {
  return h('div', { class: ['bar', variant, extra], vars: { '--p': clamp(Number(fraction) || 0, 0, 1) } }, h('div', { class: 'fill' }));
}

export function skeleton(...heights) {
  return h('div', { class: 'skeleton', 'aria-busy': 'true', 'aria-label': 'Loading' }, heights.map((x) => h('div', { class: ['sk', `h-${x}`] })));
}

/** Debounce for typeahead. */
export function debounce(fn, ms = 180) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

/** Haptic tick where supported. */
export function buzz(pattern = 12) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* not supported */
  }
}

/* ---------------- exercise guide (video + how-to) ---------------- */
const openGuides = new Set(); // exercise ids with their how-to steps shown (kept across re-renders)

/** "Watch video" link and a "How to" toggle with the steps (one per line of `howTo`); null when there is neither. */
export function exerciseGuide(ex) {
  const steps = (ex.howTo ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
  if (!ex.videoUrl && !steps.length) return null;
  const key = ex.templateExerciseId || ex.id || ex.name;
  const list = steps.length ? h('ol', { class: 'ex-howto', hidden: !openGuides.has(key) }, steps.map((x) => h('li', {}, x))) : null;
  const toggle = steps.length
    ? h(
        'button',
        {
          type: 'button',
          class: ['chip', openGuides.has(key) && 'on-kcal'],
          'aria-expanded': String(openGuides.has(key)),
          onclick: (e) => {
            const open = list.hidden;
            list.hidden = !open;
            if (open) openGuides.add(key);
            else openGuides.delete(key);
            e.currentTarget.setAttribute('aria-expanded', String(open));
            e.currentTarget.classList.toggle('on-kcal', open);
          },
        },
        icon('book'),
        'How to',
      )
    : null;
  const video = ex.videoEmbedUrl
    ? h('button', { type: 'button', class: 'chip', onclick: () => import(`./player.js${buildQuery()}`).then((m) => m.openVideo(ex, steps)) }, icon('play'), 'Watch video')
    : ex.videoUrl
      ? h('a', { class: 'chip', href: ex.videoUrl, target: '_blank', rel: 'noopener noreferrer' }, icon('play'), 'Watch video')
      : null;
  return h('div', { class: 'ex-guide' }, video, toggle, list);
}

