/**
 * Desktop apps: a Mac-style bar of apps along the bottom of a project's Desktop
 * (project-layout.js). An app is an enabled mod whose manifest declares `desktopApp`
 * (ModManager.getDesktopApps). Tasks is the only one so far. The session icons stay the
 * desktop's own; apps never appear among them.
 *
 *   - Clicking an app on the bar splits the desktop: the session icons keep the left and lay
 *     themselves out again to fit, the app takes the right, and the divider between them,
 *     there only while an app is open, is dragged to set both widths. Clicking the open app again
 *     closes it, and the icons take the whole desktop again.
 *   - The bar is resized by dragging its top edge, and its icons scale with it.
 *   - Right-clicking the bar offers to show it under the terminal on Tabs as well. There,
 *     clicking an app puts the project on its Desktop with that app open.
 *
 * Every element hangs off #terminals beside #project-desktop, which keeps its own DOM: the
 * desktop ends above the bar (--ds-dock-h) and left of the app (--ds-desktop-app-w). A terminal
 * makes room for the bar only while the bar is on Tabs (--ds-tabs-dock-h), and keeps that room
 * while the desktop covers it, so raising the desktop never resizes the terminal underneath.
 *
 * The bar's size, the split and whether the bar shows on Tabs are browser-wide preferences in
 * localStorage. Which app is open is this window's alone. The open app's page stays loaded
 * while the desktop is down, so it comes back as you left it.
 *
 * Imports no other app module: app.js injects what it needs, and calls render() whenever any
 * of it may have changed.
 */

import { nsKey } from './storage-namespace.js';

const SIZE_KEY = nsKey('deepsteve-desktop-bar-size');      // the icons' size, in px
const SPLIT_KEY = nsKey('deepsteve-desktop-app-split');    // the app's share of the width
const TABS_KEY = nsKey('deepsteve-desktop-bar-on-tabs');   // '1' while the bar shows on Tabs

export const SIZE_MIN = 28;
export const SIZE_MAX = 96;
export const SIZE_DEFAULT = 44;
export const SPLIT_MIN = 0.2;
export const SPLIT_MAX = 0.8;
export const SPLIT_DEFAULT = 0.5;
// The strip the bar sits in is this much taller than its icons: the bar's own padding, the
// open dot under an icon, and a margin below.
export const STRIP_EXTRA = 22;

let cb = {};
let size = SIZE_DEFAULT;
let split = SPLIT_DEFAULT;
let onTabs = false;
let openId = null;      // the app open beside the icons, this window only
let frame = null;       // { id, el } — the open app's page
let dockEl = null;      // #desktop-dock: the strip
let barEl = null;       //   .desktop-dock-bar: the bar in it
let appEl = null;       // #desktop-app: where the open app's page sits
let dividerEl = null;   // #desktop-divider
let barSig = null;
let menuEl = null;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function load() {
  try {
    const s = Number(localStorage.getItem(SIZE_KEY));
    if (Number.isFinite(s) && s > 0) size = clamp(Math.round(s), SIZE_MIN, SIZE_MAX);
    const f = Number(localStorage.getItem(SPLIT_KEY));
    if (Number.isFinite(f) && f > 0) split = clamp(f, SPLIT_MIN, SPLIT_MAX);
    onTabs = localStorage.getItem(TABS_KEY) === '1';
  } catch {
    // Private window: the defaults drive this window.
  }
}

function save(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  } catch {
    // Private window or full storage: the in-memory value still drives this window.
  }
}

export const sizeOf = () => size;
export const splitOf = () => split;
export const isOnTabs = () => onTabs;
export const openAppId = () => openId;
/** The strip's height for the current size. */
export const stripHeight = () => size + STRIP_EXTRA;

const apps = () => cb.apps?.() || [];

/**
 * Where the bar is on screen: 'desktop' while the active project's desktop is up, 'tabs' while
 * it is on Tabs (switched on, a project selected, and no overview grid), else null.
 */
export function placement() {
  if (!apps().length) return null;
  if (cb.isDesktopUp?.()) return 'desktop';
  if (onTabs && cb.getActiveContext?.() && !cb.isOverview?.()) return 'tabs';
  return null;
}

/**
 * Click an app on the bar. On the desktop it toggles: open beside the icons, or closed again.
 * On Tabs it opens the project's Desktop with the app open.
 */
export function clickApp(id) {
  if (!apps().some(a => a.id === id)) return;
  if (placement() === 'tabs') {
    openId = id;
    cb.openDesktop?.();
  } else {
    openId = openId === id ? null : id;
  }
  render();
}

/** Show the bar under the terminal on Tabs as well, or stop. */
export function setOnTabs(on) {
  onTabs = !!on;
  save(TABS_KEY, onTabs ? '1' : null);
  render();
}

/** The icons' size in px, clamped. `persist` false while a drag is under way. */
export function setSize(px, { persist = true } = {}) {
  size = clamp(Math.round(px), SIZE_MIN, SIZE_MAX);
  if (persist) save(SIZE_KEY, size);
  render();
}

/** The app's share of the desktop's width, clamped. `persist` false while a drag is under way. */
export function setSplit(fraction, { persist = true } = {}) {
  split = clamp(fraction, SPLIT_MIN, SPLIT_MAX);
  if (persist) save(SPLIT_KEY, split);
  render();
}

// ------------------------------------------------------------------------------ rendering

function host() {
  return document.getElementById('terminals');
}

function ensureElements(h) {
  if (dockEl && dockEl.isConnected) return;
  dockEl = document.createElement('div');
  dockEl.id = 'desktop-dock';
  dockEl.className = 'hidden';
  dockEl.setAttribute('role', 'toolbar');
  dockEl.setAttribute('aria-label', 'Desktop apps');
  dockEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showMenu(e.clientX, e.clientY);
  });
  barEl = document.createElement('div');
  barEl.className = 'desktop-dock-bar';
  const grip = document.createElement('div');
  grip.className = 'desktop-dock-grip';
  grip.title = 'Drag to resize';
  grip.addEventListener('pointerdown', (e) => startDrag(e, 'size'));
  dockEl.append(grip, barEl);

  appEl = document.createElement('div');
  appEl.id = 'desktop-app';
  appEl.className = 'hidden';

  dividerEl = document.createElement('div');
  dividerEl.id = 'desktop-divider';
  dividerEl.className = 'hidden';
  dividerEl.title = 'Drag to resize';
  dividerEl.setAttribute('role', 'separator');
  dividerEl.setAttribute('aria-orientation', 'vertical');
  dividerEl.addEventListener('pointerdown', (e) => startDrag(e, 'split'));

  h.append(appEl, dividerEl, dockEl);
  barSig = null;
}

/** Redraw the bar, the open app and the split. DOM only; safe to call as often as you like. */
export function render() {
  const h = host();
  if (!h) return;
  ensureElements(h);
  const list = apps();
  // An app that stops being one (its mod switched off) closes.
  if (openId && !list.some(a => a.id === openId)) openId = null;
  if (frame && frame.id !== openId) {
    cb.releaseFrame?.(frame.id);
    frame = null;
  }

  const where = placement();
  const strip = `${stripHeight()}px`;
  const tabsRoom = onTabs && list.length && cb.getActiveContext?.() ? strip : '0px';
  const appOpen = where === 'desktop' && !!openId;

  setVar(h, '--ds-dock-h', where ? strip : '0px');
  setVar(h, '--ds-tabs-dock-h', tabsRoom);
  setVar(h, '--ds-desktop-app-w', appOpen ? `${(split * 100).toFixed(2)}%` : '0px');

  dockEl.classList.toggle('hidden', !where);
  dockEl.classList.toggle('on-tabs', where === 'tabs');
  setVar(dockEl, '--ds-dock-icon', `${size}px`);
  renderBar(list, where);

  if (openId && !frame) {
    const el = cb.createFrame?.(openId) || null;
    if (el) {
      frame = { id: openId, el };
      appEl.appendChild(el);
    } else {
      openId = null;
    }
  }
  appEl.classList.toggle('hidden', !appOpen);
  dividerEl.classList.toggle('hidden', !appOpen);
}

function setVar(el, name, value) {
  if (typeof el.style?.setProperty === 'function') el.style.setProperty(name, value);
  else el.style[name] = value;
}

function renderBar(list, where) {
  const sig = JSON.stringify([list.map(a => [a.id, a.label, a.icon]), openId, where]);
  if (sig === barSig) return;
  barSig = sig;
  barEl.replaceChildren(...list.map(a => appButton(a, where)));
}

function appButton(app, where) {
  const open = where === 'desktop' && app.id === openId;
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'desktop-dock-app' + (open ? ' open' : '');
  el.dataset.id = app.id;
  el.title = where === 'tabs' ? `Open ${app.label} on the Desktop` : open ? `Close ${app.label}` : `Open ${app.label}`;
  el.setAttribute('aria-pressed', open ? 'true' : 'false');
  const tile = document.createElement('span');
  tile.className = 'desktop-dock-tile';
  tile.setAttribute('aria-hidden', 'true');
  if (app.icon) {
    const img = document.createElement('img');
    img.src = app.icon;
    img.alt = '';
    img.draggable = false;
    tile.appendChild(img);
  } else {
    tile.classList.add('monogram');
    tile.textContent = (app.label || '?').trim().charAt(0).toUpperCase();
  }
  const dot = document.createElement('span');
  dot.className = 'desktop-dock-dot';
  dot.setAttribute('aria-hidden', 'true');
  el.append(tile, dot);
  el.addEventListener('click', () => clickApp(app.id));
  return el;
}

// ---------------------------------------------------------------------------------- drags

/**
 * Drag the bar's top edge (`size`) or the divider (`split`). A page in an iframe would swallow
 * the pointer as it passes over, so #terminals is marked while the drag lasts and the CSS takes
 * pointer events off the app's page. The value is saved once, at the end.
 */
function startDrag(e, what) {
  if (e.button !== undefined && e.button !== 0) return;
  e.preventDefault();
  const h = host();
  const startY = e.clientY;
  const startSize = size;
  h?.classList.add('desktop-dragging');
  const move = (ev) => {
    if (what === 'size') setSize(startSize + (startY - ev.clientY), { persist: false });
    else {
      const r = h.getBoundingClientRect();
      if (r.width > 0) setSplit((r.right - ev.clientX) / r.width, { persist: false });
    }
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    h?.classList.remove('desktop-dragging');
    if (what === 'size') save(SIZE_KEY, size);
    else save(SPLIT_KEY, split);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

// ------------------------------------------------------------------------------ right-click

/** The bar's menu: show it on Tabs as well, or stop. */
export function menuItems() {
  return [{
    label: onTabs ? 'Hide this bar on Tabs' : 'Show this bar under the terminal on Tabs',
    run: () => setOnTabs(!onTabs),
  }];
}

function hideMenu() {
  menuEl?.remove();
  menuEl = null;
  document.removeEventListener('mousedown', onMenuDocMouseDown, true);
  document.removeEventListener('keydown', onMenuKey, true);
}
function onMenuKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); hideMenu(); }
}
function onMenuDocMouseDown(e) {
  if (menuEl && !menuEl.contains(e.target)) hideMenu();
}

function showMenu(x, y) {
  hideMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu desktop-dock-menu';
  for (const item of menuItems()) {
    const row = document.createElement('div');
    row.className = 'context-menu-item';
    row.textContent = item.label;
    row.onclick = () => { hideMenu(); item.run(); };
    menu.appendChild(row);
  }
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 8) + 'px';
  if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 8) + 'px';
  menuEl = menu;
  // Deferred, so the opening right-click's own mousedown can't close it.
  setTimeout(() => {
    if (menuEl === menu) document.addEventListener('mousedown', onMenuDocMouseDown, true);
  }, 0);
  document.addEventListener('keydown', onMenuKey, true);
}

/**
 * `callbacks`:
 *   apps()             the enabled desktop apps, `[{ id, label, icon }]`
 *   createFrame(id)    a new iframe holding that app's page, bridged; null if it can't be had
 *   releaseFrame(id)   take that app's page down
 *   getActiveContext() the project on screen, or null (All, Decision mode)
 *   isDesktopUp()      is that project's desktop on screen
 *   isOverview()       is the overview grid on screen
 *   openDesktop()      lay the active project out as a Desktop
 */
export function init(callbacks) {
  cb = callbacks || {};
  load();
  render();
}
