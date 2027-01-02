/**
 * Inline decisions — a decision drawn in a pane below its owner's terminal instead of in a tab.
 *
 * A decision is a display tab with a row of buttons (mods/display-tab/). By default
 * create_display_tab marks it `inline`, and the browser opens no tab for it: this module draws
 * the same page, served from the same /api/display-tab/:id with the same injected bar, in an
 * iframe below the terminal of the session that asked. `separate_tab: true` keeps the old tab.
 *
 * The server owns the list. Every `decision-tabs` message carries `inline` — each inline
 * decision whose page still exists, answered or not — and this module reconciles the panes
 * against it and against the terminals this window has. An answered one with
 * close_on_decision:false stays, so its bar can say what was sent, until the agent or the
 * pane's ✕ closes it.
 *
 * Layout. The pane lives INSIDE the owner's .terminal-container, the same as Super view
 * and the ⌘F bar, so it hides with the tab and comes back with it. The container's own box ends
 * above the pane (`.has-inline-decision` sets its `bottom`) and the pane hangs below it at
 * `top: 100%`. That keeps the container the box FitAddon measures (it reads the xterm element's
 * parent), so the terminal fits the space above the pane and the container's ResizeObserver
 * refits it whenever the pane comes, goes or is dragged. The split is one fraction,
 * --ds-inline-decision-f on #terminals, shared by every tab and kept in localStorage.
 *
 * Like project-views.js it never imports app.js; app.js injects what it needs.
 */

import { nsKey } from './storage-namespace.js';

const FRACTION_KEY = 'deepsteve-inline-decision-fraction';
export const DEFAULT_FRACTION = 0.4;
export const MIN_FRACTION = 0.15;
export const MAX_FRACTION = 0.85;
const KEY_STEP = 0.05;

let cb = {};
let entries = [];          // the server's list: [{ id, name, ownerSessionId, status, createdAt }]
const panes = new Map();   // owner session id → { container, el, head, body, frames: Map(id → iframe), selected }

export function clampFraction(f) {
  const n = Number(f);
  if (!Number.isFinite(n)) return DEFAULT_FRACTION;
  return Math.min(MAX_FRACTION, Math.max(MIN_FRACTION, n));
}

/**
 * Which decisions each owner's pane holds, and which one it shows. Pure.
 *
 * The one already shown stays shown while it is still in the list, unless it has been answered
 * and another is waiting; otherwise the oldest one waiting, else the newest.
 */
export function planPanes(list, selectedByOwner = new Map()) {
  const byOwner = new Map();
  for (const e of list || []) {
    if (!e || !e.id || !e.ownerSessionId) continue;
    if (!byOwner.has(e.ownerSessionId)) byOwner.set(e.ownerSessionId, []);
    byOwner.get(e.ownerSessionId).push(e);
  }
  const plan = new Map();
  for (const [owner, items] of byOwner) {
    const kept = items.find(e => e.id === selectedByOwner.get(owner));
    const waiting = items.find(e => e.status === 'open');
    const selected = kept && (kept.status === 'open' || !waiting) ? kept.id : (waiting || items[items.length - 1]).id;
    plan.set(owner, { items, selected });
  }
  return plan;
}

export function init(callbacks) {
  cb = callbacks || {};
  applyFraction(readFraction());
  sync();
}

/** The server's list arrived (on connect, and on every change). */
export function setInlineDecisions(list) {
  entries = Array.isArray(list) ? list.filter(e => e && e.id && e.ownerSessionId) : [];
  sync();
}

/** Is this decision's page drawn under its owner's terminal, answered or not? */
export function has(id) {
  return entries.some(e => e.id === id);
}

/** The agent changed the page (update_display_tab / edit_display_tab): reload it in place. */
export function reload(id) {
  for (const p of panes.values()) {
    const f = p.frames.get(id);
    if (f) {
      f.src = frameSrc(id, true);
      return true;
    }
  }
  return false;
}

/**
 * Idempotent reconciler. Runs on every server list, and from app.js's notifyTabsChanged(), so
 * a terminal that arrives after the list (a restore, a reconnect) picks up its pane, and one
 * that is closed lets it go.
 */
export function sync() {
  const prevSelected = new Map([...panes].map(([owner, p]) => [owner, p.selected]));
  const plan = planPanes(entries, prevSelected);

  for (const [owner, p] of [...panes]) {
    const container = cb.getContainer?.(owner) || null;
    if (!plan.has(owner) || container !== p.container || !p.container.isConnected) unmount(owner);
  }

  for (const [owner, { items, selected }] of plan) {
    const container = cb.getContainer?.(owner) || null;
    if (!container) continue;
    const p = panes.get(owner) || mount(owner, container);
    const want = new Set(items.map(e => e.id));
    for (const [id, f] of [...p.frames]) {
      if (!want.has(id)) { f.remove(); p.frames.delete(id); }
    }
    for (const e of items) {
      if (!p.frames.has(e.id)) p.frames.set(e.id, addFrame(p, e));
    }
    p.selected = selected;
    for (const [id, f] of p.frames) f.classList.toggle('shown', id === selected);
    paintHead(p, items);
  }
}

// ── panes ────────────────────────────────────────────────────────────────────

function mount(owner, container) {
  const el = document.createElement('div');
  el.className = 'inline-decision';
  el.setAttribute('role', 'region');
  el.setAttribute('aria-label', 'Decision');
  // The container's click focuses the terminal (terminal.js). A click on this pane's header is
  // not a click on the terminal.
  el.addEventListener('click', (e) => e.stopPropagation());

  const handle = document.createElement('div');
  handle.className = 'inline-decision-handle';
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'horizontal');
  handle.setAttribute('aria-label', 'Resize the decision pane');
  handle.tabIndex = 0;
  handle.title = 'Drag to resize';
  wireHandle(handle, container);

  const head = document.createElement('div');
  head.className = 'inline-decision-head';

  const body = document.createElement('div');
  body.className = 'inline-decision-body';

  el.append(handle, head, body);
  container.appendChild(el);
  container.classList.add('has-inline-decision');

  const p = { container, el, head, body, frames: new Map(), selected: null };
  panes.set(owner, p);
  return p;
}

function unmount(owner) {
  const p = panes.get(owner);
  if (!p) return;
  panes.delete(owner);
  p.el.remove();
  p.container.classList.remove('has-inline-decision');
}

function frameSrc(id, bust) {
  return `/api/display-tab/${encodeURIComponent(id)}${bust ? `?t=${Date.now()}` : ''}`;
}

function addFrame(p, e) {
  const f = document.createElement('iframe');
  f.className = 'inline-decision-frame';
  f.title = e.name || 'Decision';
  // The same sandbox as a display tab: it is the same page.
  f.sandbox = 'allow-scripts allow-forms allow-same-origin';
  f.allow = 'autoplay';
  f.src = frameSrc(e.id, false);
  f.addEventListener('load', () => cb.hookFrame?.(f, e.id));
  p.body.appendChild(f);
  return f;
}

function paintHead(p, items) {
  const head = p.head;
  head.textContent = '';

  const label = document.createElement('span');
  label.className = 'inline-decision-label';
  label.textContent = 'Decision';
  head.appendChild(label);

  if (items.length === 1) {
    const name = document.createElement('span');
    name.className = 'inline-decision-name';
    name.textContent = items[0].name || 'Decision';
    head.appendChild(name);
  } else {
    for (const e of items) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'inline-decision-chip';
      chip.classList.toggle('selected', e.id === p.selected);
      chip.classList.toggle('waiting', e.status === 'open');
      chip.textContent = e.name || 'Decision';
      chip.title = e.status === 'open' ? 'Show this decision — waiting on you' : 'Show this decision — answered';
      chip.addEventListener('click', () => {
        p.selected = e.id;
        for (const [id, f] of p.frames) f.classList.toggle('shown', id === e.id);
        paintHead(p, items);
      });
      head.appendChild(chip);
    }
  }

  const spacer = document.createElement('span');
  spacer.className = 'inline-decision-spacer';
  head.appendChild(spacer);

  const shown = items.find(e => e.id === p.selected);
  if (shown) {
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'inline-decision-close';
    close.textContent = '✕';
    close.title = shown.status === 'open' ? 'Close without answering' : 'Close';
    close.setAttribute('aria-label', close.title);
    close.addEventListener('click', () => closeDecision(shown));
    head.appendChild(close);
  }
}

/**
 * The pane's ✕ is a display tab's ✕: the same DELETE, so the page goes on the close stack, a
 * held await_decision hears "closed without a choice", and the server's next list removes the
 * pane. A locked one is refused there.
 */
function closeDecision(e) {
  fetch(`/api/display-tab/${encodeURIComponent(e.id)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: e.name }),
  }).then((res) => {
    if (res.status === 409) cb.toast?.(`"${e.name || 'Decision'}" is locked, so it stays open`);
  }).catch(() => cb.toast?.("Couldn't reach Deep Steve to close the decision"));
}

// ── the split ────────────────────────────────────────────────────────────────

function readFraction() {
  try {
    const raw = localStorage.getItem(nsKey(FRACTION_KEY));
    return raw === null ? DEFAULT_FRACTION : clampFraction(parseFloat(raw));
  } catch {
    return DEFAULT_FRACTION;
  }
}

function saveFraction(f) {
  try { localStorage.setItem(nsKey(FRACTION_KEY), String(f)); } catch {}
}

let fraction = DEFAULT_FRACTION;

function applyFraction(f) {
  fraction = clampFraction(f);
  document.getElementById('terminals')?.style.setProperty('--ds-inline-decision-f', String(fraction));
}

function wireHandle(handle, container) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const terminals = container.parentElement;
    if (!terminals) return;
    // Measured once: the drag moves the boundary, not the box it divides. The box runs from the
    // container's top (below the view header, when one is up) to the bottom of #terminals.
    const top = container.getBoundingClientRect().top;
    const bottom = terminals.getBoundingClientRect().bottom;
    const span = bottom - top;
    if (span <= 0) return;
    handle.setPointerCapture?.(e.pointerId);
    // An iframe under the pointer would take the moves for itself.
    terminals.classList.add('inline-decision-dragging');
    const move = (ev) => applyFraction((bottom - ev.clientY) / span);
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      terminals.classList.remove('inline-decision-dragging');
      saveFraction(fraction);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  });
  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    applyFraction(fraction + (e.key === 'ArrowUp' ? KEY_STEP : -KEY_STEP));
    saveFraction(fraction);
  });
}
