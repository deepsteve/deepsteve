/**
 * Project layouts — how a project's tabs are laid out. The ⊞ on the project's row in the
 * projects rail opens its desktop, and right-clicked offers every layout (context-views.js draws
 * the button and its menu).
 *
 *   - Tabs: one terminal at a time, the strip switching between them. The default.
 *   - Overview — tall / Overview — tiled: overview mode's grid. overview-mode.js owns both, per
 *     place as it always has; this module only switches it, through injected hooks.
 *   - Desktop: the terminals are put away and every tab on screen in the strip is an icon on a
 *     desktop, named with its Summary (the one-liner: Custom Label, else Claude Code's title,
 *     else the first prompt — one-liners.js). Clicking an icon opens its tab.
 *
 * The desktop is the one this module draws. It is a layout only while you are looking at it:
 * whatever takes it down — a tab switched to (app.js calls dismiss() from switchTo), leaving the
 * project, a pick of the project, the ⊞ or ⌘O — puts the project back on its tabs, and that is
 * what you come back to. The ⊞ is lit exactly while it is up. The list of projects showing one
 * (localStorage `deepsteve-project-desktop`) is only for a reload, which never takes it down:
 * once the reload has restored the tabs, arrive() raises it again.
 *
 * Two extras, each a setting that defaults on, switched in the dialog the empty desktop's
 * right-click menu opens ("Show Desktop Layout Options"):
 *   - Status (desktopStatus): under an agent's name, what it is doing — Working, Waiting,
 *     Asking or Needs permission, with how long it has waited.
 *   - Peek (desktopPeek): hovering an icon, or Space on a focused one, shows the bottom of its
 *     terminal's screen without opening the tab. Only a tab with a terminal has one.
 *
 * It works like a view's cards grid (view-cards.js), with the ⊞ as its only way in, and out: a
 * press while it shows goes back to the tabs. There is no button for it in the tab strip.
 * #project-desktop sits over #terminals. While it is up no real tab reads as active and the
 * terminal under it has lost focus. A jump into the project from elsewhere — a new tab, a
 * notification — is not a pick, so it lands on the tab it was sent to.
 *
 * Imports neither views module nor overview-mode.js; app.js injects what it needs. render() is
 * called from the end of every filter pass and never asks for one.
 */

import { nsKey } from './storage-namespace.js';
import { createOneLiners, oneLiner } from './one-liners.js';

const DESKTOP_KEY = nsKey('deepsteve-project-desktop');  // localStorage: [contextId] laid out as a desktop
const POLL_MS = 5000;
const PEEK_DELAY_MS = 400;     // a pointer passing over an icon is not a peek
const PEEK_REFRESH_MS = 1000;  // the screen keeps moving while you look
export const PEEK_LINES = 30;  // the bottom of the screen: where an agent's latest turn and its prompt are

/** Every layout, in menu order. The overview ones are offered only while overview mode is on. */
export const LAYOUTS = [
  { id: 'tabs', label: 'Tabs' },
  { id: 'tall', label: 'Overview — tall', overview: true },
  { id: 'tiled', label: 'Overview — tiled', overview: true },
  { id: 'desktop', label: 'Desktop' },
];

/** An icon's glyph, by the tab's kind (app.js's tabKind): what sort of thing it opens. */
const KIND_GLYPH = { agent: '✦', terminal: '>_', 'display-tab': '▤', 'project-mod': '◆', 'mod-tab': '◆' };

let cb = {};
let paneEl = null;
let desktops = new Set();   // project ids laid out as a desktop
let up = false;             // is the desktop showing — this window only
let upFor = null;           // the project id it was raised for
let pendingArrival = false; // arrive() came before the projects did
let pollTimer = null;
let paneSig = null;
let options = { status: true, peek: true };  // desktopStatus, desktopPeek — the server's say
let peekEl = null;
let peekId = null;
let peekTimer = null;
let peekRefresh = null;
let optionsEl = null;
const facts = createOneLiners({ onChange: () => render() });

export const isUp = () => up;
/** Is `ctx`'s desktop the thing on screen? */
export const isShowingFor = (ctx) => up && !!ctx && ctx.id === upFor;

const ctxNow = () => cb.getActiveContext?.() || null;

function loadDesktops() {
  try {
    const arr = JSON.parse(localStorage.getItem(DESKTOP_KEY) || '[]');
    return new Set(Array.isArray(arr) ? arr.filter(id => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveDesktops() {
  try {
    localStorage.setItem(DESKTOP_KEY, JSON.stringify([...desktops]));
  } catch {
    // Private window or full storage: the in-memory set still drives this window.
  }
}

/** The project's layout id (see LAYOUTS). `ctx` is the project object, or null for All. */
export function layoutOf(ctx) {
  if (!ctx) return 'tabs';
  if (desktops.has(ctx.id)) return 'desktop';
  if (cb.overview?.isOn?.(ctx)) return cb.overview.layout?.() === 'tiled' ? 'tiled' : 'tall';
  return 'tabs';
}

/** The ⊞ menu's items for `ctx`: `{ id, label, current }`. */
export function menuFor(ctx) {
  const current = layoutOf(ctx);
  const overview = cb.overview?.enabled?.() !== false;
  return LAYOUTS.filter(l => overview || !l.overview).map(l => ({ id: l.id, label: l.label, current: l.id === current }));
}

/**
 * Lay the ACTIVE project out as `layout`. The menu selects the project first, because overview
 * mode only ever switches the place on screen.
 */
export function setLayout(layout) {
  const ctx = ctxNow();
  if (!ctx || !LAYOUTS.some(l => l.id === layout)) return;
  if (layout === 'desktop') {
    // The grid first: taking it down activates a tab, and that activation would lower a
    // desktop already up.
    cb.overview?.set?.(false);
    if (!desktops.has(ctx.id)) { desktops.add(ctx.id); saveDesktops(); }
    show();
  } else {
    const wasUp = up;
    if (desktops.delete(ctx.id)) saveDesktops();
    dismiss();
    if (layout !== 'tabs') cb.overview?.set?.(true, layout);
    else {
      cb.overview?.set?.(false);
      if (wasUp) cb.showActiveTab?.();
    }
  }
  render();
  cb.onLayoutChanged?.();
}

/**
 * ⌘O, which cycles what the active project shows: tabs → overview → desktop → tabs. Going by
 * what is on screen, so a desktop project showing one of its tabs (an icon was opened) goes to
 * overview next. Overview's own key handler asks this first; false hands it the plain toggle,
 * which is the tabs → overview step, and the whole cycle wherever there is no desktop (All,
 * Decision mode).
 */
export function cycleKey(overviewShown) {
  if (!ctxNow()) return false;
  if (up) { setLayout('tabs'); return true; }
  if (overviewShown) { setLayout('desktop'); return true; }
  return false;
}

/**
 * Overview mode was switched on from its own key: the project is laid out as a grid now, so it
 * is no longer a desktop.
 */
export function onOverviewOn() {
  const ctx = ctxNow();
  if (!ctx || !desktops.delete(ctx.id)) return;
  saveDesktops();
  dismiss();
  render();
  cb.onLayoutChanged?.();
}

/**
 * The project was picked in the rail (or with ⌘↑/↓): that is the way back to its regular view.
 * A desktop project stops being one, and if its desktop was up, the tab you were on is shown.
 */
export function onPicked() {
  const ctx = ctxNow();
  if (!ctx || !desktops.delete(ctx.id)) return;
  saveDesktops();
  const wasUp = up;
  dismiss();
  render();
  cb.onLayoutChanged?.();
  if (wasUp) cb.showActiveTab?.();
}

/**
 * A reload arrived at the active project: a desktop project shows its desktop. Before the
 * projects have loaded there is no project to ask about, so the arrival waits for render() to
 * see one — unless a tab is switched to first.
 */
export function arrive() {
  const ctx = ctxNow();
  if (!ctx) { pendingArrival = true; return; }
  pendingArrival = false;
  if (desktops.has(ctx.id)) show();
}

/** Put the desktop up for the active project. A no-op unless its layout is Desktop. */
export function show() {
  const ctx = ctxNow();
  if (!ctx || !desktops.has(ctx.id)) return;
  // A view's cards grid or task board sits in the same place; only one covers the terminals.
  cb.beforeShow?.();
  upFor = ctx.id;
  setUp(true);
  render();
  wantFacts();
}

/** Put the desktop down — a tab is being switched to. Leaves the strip's active tab to the caller. */
export function dismiss() {
  pendingArrival = false;
  if (!up) return;
  setUp(false);
  render();
}

/** A tab's Custom Label was set or cleared, in this window or another ('custom-label' ping). */
export function onCustomLabel(id, customLabel) {
  facts.onCustomLabel(id, customLabel);
}

/** A tab's Custom Label as last heard, for the icon's Rename to start from. */
export function customLabelOf(id) {
  return facts.get(id)?.customLabel || null;
}

function setUp(on) {
  if (up === on) return;
  up = on;
  if (on) {
    // No real tab is the one you are looking at, and none may take your keys.
    cb.setStripActive?.(false);
    document.activeElement?.blur?.();
    if (!pollTimer) pollTimer = setInterval(tick, POLL_MS);
  } else {
    // Down is the end of it: the project is back on its tabs, and comes back to them.
    if (upFor && desktops.delete(upFor)) saveDesktops();
    upFor = null;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    hidePeek();
    closeOptions();
    cb.setStripActive?.(true);
  }
  cb.onUpChanged?.();
}

/** The poll: Summaries, and the status lines' "· 20m" moving on. */
function tick() {
  wantFacts();
  if (options.status) render();
}

/** Ask about the agents on the desktop: only an agent keeps a transcript to read a Summary from. */
function wantFacts() {
  if (!up) return null;
  return facts.want((cb.desktopTabs?.() || []).filter(t => t.kind === 'agent').map(t => t.id));
}

function ensurePane() {
  if (paneEl && paneEl.isConnected) return paneEl;
  const host = document.getElementById('terminals');
  if (!host) return null;
  paneEl = document.createElement('div');
  paneEl.id = 'project-desktop';
  paneEl.className = 'hidden';
  paneEl.setAttribute('role', 'region');
  // Right-click: an icon gets its tab's own menu, the empty desktop the "New …" menu. Stopped
  // here, or tab-manager's document listener would close the menu as the event bubbles on.
  paneEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const iconEl = e.target.closest?.('.desktop-icon');
    if (iconEl) cb.iconMenu?.(iconEl.dataset.id, e.clientX, e.clientY);
    else cb.desktopMenu?.(e.clientX, e.clientY);
  });
  // A peek is drawn where its icon was; once the icons move under it, it is put away.
  paneEl.addEventListener('scroll', () => hidePeek());
  host.appendChild(paneEl);
  paneSig = null;
  return paneEl;
}

/**
 * Redraw the desktop while it is up. DOM only: called from the end of every filter pass, so it
 * never asks for one.
 */
export function render() {
  const ctx = ctxNow();
  const on = !!ctx && desktops.has(ctx.id);
  if (pendingArrival && ctx) { pendingArrival = false; if (on) show(); return; }
  // The desktop belongs to the project it was raised in, and only while that is a desktop.
  if (up && (!on || ctx.id !== upFor)) setUp(false);
  renderPane(ctx, up && on ? cb.desktopTabs?.() || [] : null);
}

/** What an icon is called: its Summary for an agent that has one, else the tab's name. */
function iconName(t) {
  if (t.kind !== 'agent') return t.name;
  const { text, empty } = oneLiner(facts.get(t.id));
  return empty ? t.name : text;
}

/** "20m", "3h", "2d": how long a wait has gone on, and '' under a minute. */
export function waitedFor(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return '';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/**
 * What an agent is doing, for the line under its name: '' for any other tab. The words are the
 * tab strip's (tab-manager.js updateAsking): waiting with a dialog up is Asking, or Needs
 * permission; waiting without one is Waiting.
 */
export function statusOf(t, now = Date.now()) {
  if (t.kind !== 'agent') return '';
  if (!t.waiting) return 'Working';
  const what = t.asking ? (t.asking.kind === 'permission' ? 'Needs permission' : 'Asking') : 'Waiting';
  const long = t.waitingSince ? waitedFor(now - t.waitingSince) : '';
  return long ? `${what} · ${long}` : what;
}

function icon(t) {
  const el = document.createElement('button');
  el.className = `desktop-icon kind-${t.kind || 'other'}` + (t.current ? ' current' : '') + (t.waiting ? ' waiting' : '')
    + (t.autonomous ? ' autonomous' : '');   // dimmed as in the strip, and still opens
  el.dataset.id = t.id;
  el.title = `Open ${t.name}`;
  const tile = document.createElement('span');
  tile.className = 'desktop-icon-tile';
  tile.setAttribute('aria-hidden', 'true');
  const glyph = document.createElement('span');
  glyph.className = 'desktop-icon-glyph';
  glyph.textContent = KIND_GLYPH[t.kind] || '•';
  tile.appendChild(glyph);
  const label = document.createElement('span');
  label.className = 'desktop-icon-label';
  label.textContent = iconName(t);
  el.append(tile, label);
  const status = options.status ? statusOf(t) : '';
  if (status) {
    const line = document.createElement('span');
    line.className = 'desktop-icon-status' + (t.waiting ? ' waiting' : '');
    line.textContent = status;
    el.appendChild(line);
  }
  el.addEventListener('click', () => cb.openTab?.(t.id));
  el.addEventListener('mouseenter', () => schedulePeek(t.id));
  el.addEventListener('mouseleave', () => { if (peekTimer || peekId === t.id) hidePeek(); });
  el.addEventListener('blur', () => { if (peekId === t.id && !el.matches?.(':hover')) hidePeek(); });
  // Space peeks instead of pressing the button. Both halves: a button is pressed on keyup.
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && peekId) { e.preventDefault(); hidePeek(); return; }
    if (e.key !== ' ') return;
    e.preventDefault();
    if (peekId === t.id) hidePeek(); else showPeek(t.id);
  });
  el.addEventListener('keyup', (e) => { if (e.key === ' ') e.preventDefault(); });
  return el;
}

function renderPane(ctx, tabs) {
  const pane = ensurePane();
  if (!pane) return;
  // No tabs: the project's empty state (#empty-state) already says how to start one.
  const showing = !!tabs && tabs.length > 0;
  pane.classList.toggle('hidden', !showing);
  if (!showing) { paneSig = null; return; }
  const now = Date.now();
  const sig = JSON.stringify([ctx.id, options.status, options.peek,
    tabs.map(t => [t.id, t.name, t.kind, !!t.current, !!t.waiting, !!t.autonomous, iconName(t), options.status ? statusOf(t, now) : ''])]);
  if (sig === paneSig) return;
  paneSig = sig;
  pane.setAttribute('aria-label', `${ctx.name} desktop`);
  pane.classList.toggle('with-status', options.status);
  const grid = document.createElement('div');
  grid.className = 'desktop-icons';
  for (const t of tabs) grid.appendChild(icon(t));
  // A peek that is open stays open over the new icons, and follows its own.
  pane.replaceChildren(grid, ...(peekEl ? [peekEl] : []));
  if (peekId && !tabs.some(t => t.id === peekId)) hidePeek();
}

// ------------------------------------------------------------------------------------ peek

function schedulePeek(id) {
  if (!options.peek) return;
  clearTimeout(peekTimer);
  peekTimer = setTimeout(() => { peekTimer = null; showPeek(id); }, PEEK_DELAY_MS);
}

/** Show the bottom of `id`'s screen by its icon, and keep it current while it is open. */
function showPeek(id) {
  clearTimeout(peekTimer);
  peekTimer = null;
  if (!up || !options.peek || !paneEl) return;
  const lines = cb.peekScreen?.(id);
  if (!lines) { hidePeek(); return; }
  if (!peekEl) {
    peekEl = document.createElement('pre');
    peekEl.className = 'desktop-peek';
    peekEl.setAttribute('aria-hidden', 'true');
    paneEl.appendChild(peekEl);
  }
  peekId = id;
  drawPeek(lines);
  if (!peekRefresh) peekRefresh = setInterval(refreshPeek, PEEK_REFRESH_MS);
}

function refreshPeek() {
  if (!peekId) return;
  const lines = cb.peekScreen?.(peekId);
  if (!lines) { hidePeek(); return; }
  drawPeek(lines);
}

function drawPeek(lines) {
  const text = lines.join('\n').replace(/\s+$/, '');
  peekEl.textContent = text || ' ';
  placePeek();
}

/** Under its icon, or over it when there is more room there; inside the desktop either way. */
function placePeek() {
  const iconEl = [...(paneEl.querySelectorAll?.('.desktop-icon') || [])].find(el => el.dataset.id === peekId);
  if (!iconEl || !paneEl.getBoundingClientRect) return;
  const p = paneEl.getBoundingClientRect();
  const r = iconEl.getBoundingClientRect();
  const w = peekEl.offsetWidth;
  const h = peekEl.offsetHeight;
  const gap = 4;
  const margin = 8;
  let x = r.left - p.left + paneEl.scrollLeft;
  x = Math.max(paneEl.scrollLeft + margin, Math.min(x, paneEl.scrollLeft + paneEl.clientWidth - w - margin));
  let y = r.bottom - p.top + paneEl.scrollTop + gap;
  const roomBelow = p.bottom - r.bottom - gap - margin;
  const roomAbove = r.top - p.top - gap - margin;
  if (h > roomBelow && roomAbove > roomBelow) y = Math.max(paneEl.scrollTop + margin, r.top - p.top + paneEl.scrollTop - gap - h);
  peekEl.style.left = `${x}px`;
  peekEl.style.top = `${y}px`;
}

function hidePeek() {
  clearTimeout(peekTimer);
  peekTimer = null;
  if (peekRefresh) { clearInterval(peekRefresh); peekRefresh = null; }
  peekId = null;
  peekEl?.remove?.();
  peekEl = null;
}

// --------------------------------------------------------------------------------- options

/**
 * The settings, as the server last said (app.js's applySettings, on load and on every change).
 * A field that is not a boolean is left as it was: a settings message may carry neither.
 */
export function setOptions({ status, peek } = {}) {
  const was = JSON.stringify(options);
  if (typeof status === 'boolean') options.status = status;
  if (typeof peek === 'boolean') options.peek = peek;
  if (!options.peek) hidePeek();
  if (optionsEl) syncOptions();
  if (JSON.stringify(options) !== was && up) render();
}

export const optionsOf = () => ({ ...options });

const OPTION_ROWS = [
  { key: 'status', setting: 'desktopStatus', label: 'Show what each agent is doing under its name' },
  { key: 'peek', setting: 'desktopPeek', label: "Peek at a tab's screen when you hover its icon, or press Space on it" },
];

/** The dialog the empty desktop's right-click menu opens. A tick saves at once. */
export function showOptions() {
  if (optionsEl) return;
  hidePeek();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay desktop-options';
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', 'Desktop Layout Options');
  const h = document.createElement('h2');
  h.textContent = 'Desktop Layout Options';
  modal.appendChild(h);
  for (const row of OPTION_ROWS) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = options[row.key];
    box.dataset.option = row.key;
    box.addEventListener('change', () => {
      setOptions({ [row.key]: box.checked });
      cb.saveOptions?.({ [row.setting]: box.checked });
    });
    const text = document.createElement('span');
    text.textContent = row.label;
    label.append(box, text);
    modal.appendChild(label);
  }
  const buttons = document.createElement('div');
  buttons.className = 'modal-buttons';
  const done = document.createElement('button');
  done.type = 'button';
  done.className = 'btn-primary';
  done.textContent = 'Done';
  done.addEventListener('click', () => closeOptions());
  buttons.appendChild(done);
  modal.appendChild(buttons);
  overlay.appendChild(modal);
  // A click on the dimmed backdrop closes it, as does Escape.
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeOptions(); });
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeOptions(); }
  });
  document.body.appendChild(overlay);
  optionsEl = overlay;
  done.focus?.();
}

function syncOptions() {
  for (const box of optionsEl.querySelectorAll?.('input[data-option]') || []) box.checked = options[box.dataset.option];
}

function closeOptions() {
  optionsEl?.remove?.();
  optionsEl = null;
}

export function init(callbacks) {
  cb = callbacks || {};
  desktops = loadDesktops();
  render();
}
