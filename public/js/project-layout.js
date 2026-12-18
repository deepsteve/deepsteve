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
    if (!pollTimer) pollTimer = setInterval(wantFacts, POLL_MS);
  } else {
    // Down is the end of it: the project is back on its tabs, and comes back to them.
    if (upFor && desktops.delete(upFor)) saveDesktops();
    upFor = null;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    cb.setStripActive?.(true);
  }
  cb.onUpChanged?.();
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
  el.addEventListener('click', () => cb.openTab?.(t.id));
  return el;
}

function renderPane(ctx, tabs) {
  const pane = ensurePane();
  if (!pane) return;
  // No tabs: the project's empty state (#empty-state) already says how to start one.
  const showing = !!tabs && tabs.length > 0;
  pane.classList.toggle('hidden', !showing);
  if (!showing) { paneSig = null; return; }
  const sig = JSON.stringify([ctx.id, tabs.map(t => [t.id, t.name, t.kind, !!t.current, !!t.waiting, !!t.autonomous, iconName(t)])]);
  if (sig === paneSig) return;
  paneSig = sig;
  pane.setAttribute('aria-label', `${ctx.name} desktop`);
  const grid = document.createElement('div');
  grid.className = 'desktop-icons';
  for (const t of tabs) grid.appendChild(icon(t));
  pane.replaceChildren(grid);
}

export function init(callbacks) {
  cb = callbacks || {};
  desktops = loadDesktops();
  render();
}
