/**
 * Context Views — group tabs into folder-based "contexts" and filter the tab
 * strip to one context at a time (#522).
 *
 * NAMING (#618): everything the USER sees now says **Projects** — the rail header,
 * "+ New project", the editor, the ⌘? descriptions, the settings section. Every
 * identifier stayed `context*`: this module, `contextViewsEnabled`, `/api/contexts`,
 * `contexts.json`, the `{type:'contexts'}` broadcast, the `.context-*` CSS and the
 * `window.deepsteve.onContextsChanged` mod API. That split is deliberate — renaming
 * the internals would need a settings + on-disk migration and would break third-party
 * mods, to buy nothing. Read "context" below as "project".
 *
 * A context = { id, name, dirs: [absolute repo paths] }. A tab belongs to a
 * context when its cwd is inside one of those folders (prefix match), so
 * subdirectories AND worktree sessions (<repo>/.claude/worktrees/...) are
 * included automatically. Selecting a context hides non-matching tabs; "All"
 * shows everything. Display tabs carry the cwd of the session that spawned them
 * (#530), so they scope to that context like any session tab. Tabs with no cwd
 * (mod tabs) are treated as global and stay visible in every context.
 *
 * UI: a left context panel (#context-rail) toggled by the #context-toggle button
 * (next to the layout switcher) or by Cmd+P — preventDefault'd so the browser's
 * Print dialog never opens. Cmd+Up / Cmd+Down cycle through [All, ...contexts].
 * Chord: Cmd+P then A (Cmd held the whole time) jumps to the "All" view — the A
 * is gated behind Cmd+P so a bare Cmd+A stays native (terminal/input select-all).
 *
 * Creating a tab outside the active context auto-switches the view to the new
 * tab's own context — first matching context in rail order, else "All" — via
 * revealTabContext(), so a fresh tab is never hidden the moment it opens (#547).
 *
 * Contexts can be ARCHIVED (#601) — a server-side flag that keeps everything
 * stored (dirs, icon, order) but drops the context out of the rail's main list,
 * the ⌘↑/↓ cycle, and the auto-reveal above. Archived ones live under an
 * ARCHIVED header just above "+ New project", which shows only the archived
 * project you are in until it is opened, and unarchive from the same
 * right-click menu. Scheduled Tasks still sees them, so a dormant
 * project's tasks keep firing.
 *
 * SECONDARY LISTS are user-made groups between the main list and Archived, and the rail
 * treats them exactly as it treats Archived. A project is in one place only: the main list,
 * one secondary list (`listId`), or Archived. placeOf() is the one reader of that.
 *
 * Self-contained module following the cmd-tab-switch.js / command-palette.js
 * pattern: init(callbacks), setEnabled(val), plus applyFilter()/
 * requestNewTabInContext() for app.js to call.
 */

import { nsKey } from './storage-namespace.js';
import { register, registerInfo } from './shortcuts.js';
import { tabIcon } from './tab-manager.js';
// Project Mods (#618) register an entry beneath their project's row. One-way import:
// project-mods.js learns about the active view through callbacks app.js injects, never
// by importing this module back.
import { railModsFor, appendRailRows, isCompactRail, setCompactRail, modsForProject, openMod, modIcon } from './project-mods.js';
// Apps (#661) get a section above Projects, and an excursion takes ⌘↑/⌘↓ off the rail for as
// long as it lasts. Same one-way shape as the project-mods import above: mod-manager.js
// imports only storage-namespace + tab-manager, so this adds no cycle. Do not import this
// module back from there — mod-manager reaches context-views through app.js's hooks.
import { ModManager, appendAppRows } from './mod-manager.js';
// The issue-pipeline stage editor (#717), shared with Settings. A leaf module: it
// imports nothing, so this adds no cycle.
import { createPipelineEditor } from './pipeline-editor.js';
// The project editor's Claude Login row (#748). Imports only api.js — no cycle.
import { createLoginPicker } from './claude-logins.js';

// Context definitions are server-owned (#526): they are the same entity as the
// Scheduled Tasks "project groups", loaded from /api/contexts and kept fresh by
// the 'contexts' WS broadcast (app.js → setContexts). Only the VIEW state stays
// client-side, and it splits along the line docs/frontend.md draws: WHERE you are
// is per-window sessionStorage, HOW THE RAIL LOOKS is a browser-wide preference in
// localStorage — the same home the Apps panel's visibility and the compact-rail
// flag already use. A preference has to outlive the window: the daemon opens a
// brand-new browser tab at login, which has no sessionStorage at all, so a rail
// stored per-window came back closed after every machine restart.
const ACTIVE_KEY = nsKey('deepsteve-context-active');   // sessionStorage: active id (per window)
const SIDEBAR_KEY = nsKey('deepsteve-context-sidebar'); // localStorage: open state (per browser)
const LAST_TAB_KEY = nsKey('deepsteve-context-last-tab'); // sessionStorage: { [contextId]: tabId } (per window, #541)
const WIDTH_KEY = nsKey('deepsteve-context-width');     // localStorage: rail width in px (per browser, #569)
const ARCHIVED_KEY = nsKey('deepsteve-context-archived'); // localStorage: archived section expanded (per browser, #601)
const AUTO_COLLAPSE_KEY = nsKey('deepsteve-context-archived-autocollapse'); // localStorage: picking a project outside Archived shuts it (per browser)
const LIST_OPEN_KEY = nsKey('deepsteve-context-list-open');                 // localStorage: the same two for a secondary list,
const LIST_AUTO_COLLAPSE_KEY = nsKey('deepsteve-context-list-autocollapse'); // …each suffixed ':<list id>'

let enabled = true;
let contexts = [];          // [{ id, name, dirs: [] }]
let lists = [];             // secondary project lists [{ id, name }], in rail order
let activeContextId = null; // null = view all
let lastTabByContext = {};  // { contextId: tabId } — last tab viewed while that context was active (#541)
let sidebarOpen = false;
let railSuppressed = false; // excursion chrome (#661) — deliberately NEVER persisted
let railQuiet = false;      // quiet mode (#662) — a MIRROR; mod-manager owns and persists it
// The collapsible sections' two preferences, by place (a list id, or ARCHIVED), read from
// storage the first time each is asked for.
const sectionOpen = new Map();
const sectionAutoCollapse = new Map();
let cmdChordArmed = false;  // true between a Cmd+P press and the Cmd release — see onKeyDown

let cb = {};       // callbacks injected by app.js
let rail = null;   // #context-rail element
let resizer = null; // #context-resizer — drag handle at the rail's right edge (#569)
let toggleBtn = null;
let indicatorEl = null; // #context-indicator — muted active-context name shown next to the toggle when the rail is closed (#531)
let indicatorIconEl = null;  // chip child of the indicator — the collapsed icon rail's presentation of it (#585)
let indicatorLabelEl = null; // text child of the indicator — every other layout's presentation
let ruleTitleEl = null; // #context-rule-title — dashed ruled variant of the same label shown at the top of the terminal in the retro-monitor theme (#535)

// ---------------------------------------------------------------- persistence

// Definitions come from the server. Fetch once on init; live updates arrive via
// setContexts() (called by app.js on the 'contexts' broadcast).
function fetchContexts() {
  fetch('/api/contexts')
    .then(r => r.json())
    .then(d => setContexts(d.contexts || [], d.lists || []))
    .catch(() => {});
}
// Persist a single upsert / delete to the server. The server broadcasts the new
// full list back to every window (setContexts), so we don't reconcile by hand.
function saveContext(c) {
  fetch('/api/contexts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(c),
  }).catch(() => {});
}
function deleteContextOnServer(id) {
  fetch('/api/contexts/' + encodeURIComponent(id), { method: 'DELETE' }).catch(() => {});
}
// Archive / unarchive (#601) — server-owned like name/dirs/icon, so the state is
// shared by every window. Its own endpoint (not a field on the upsert) so a
// name/dirs edit can never flip it.
function setArchivedOnServer(id, archived) {
  fetch('/api/contexts/' + encodeURIComponent(id) + '/archive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ archived }),
  }).catch(() => {});
}
// Persist a drag-to-reorder (#532). Send the full id order; the server rebuilds
// its array and broadcasts the new list back (setContexts) to every window.
function persistOrder(order) {
  fetch('/api/contexts/reorder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ order }),
  }).catch(() => {});
}
// Delete a context locally (optimistic) + on the server. Shared by the editor
// modal's Delete button and the row right-click menu (#532).
function deleteContext(ctx) {
  contexts = contexts.filter(c => c.id !== ctx.id);
  if (activeContextId === ctx.id) { activeContextId = null; saveActive(); notifyActive(); }
  deleteContextOnServer(ctx.id);
  applyFilter();
}
// Archive / unarchive a context (#601). Optimistic local flip + server write; the
// broadcast (setContexts) reconciles this and every other window. Archiving the
// ACTIVE context falls back to "All" — otherwise the view would keep filtering to a
// context that's no longer in the list.
function archiveContext(ctx, archived) {
  const local = contexts.find(c => c.id === ctx.id);
  if (local) { local.archived = !!archived; local.listId = null; }
  if (archived && activeContextId === ctx.id) {
    activeContextId = null;
    saveActive();
    notifyActive();
  }
  setArchivedOnServer(ctx.id, !!archived);
  applyFilter();
}
// Move a project to a secondary list, or (null) to the main one, out of wherever it was.
// Unlike archiving, this keeps you in it if you were: filing a project is not leaving it, and
// a shut section still lists the project you are in.
function moveToList(ctx, listId) {
  const local = contexts.find(c => c.id === ctx.id);
  if (local) { local.archived = false; local.listId = listId; }
  fetch('/api/contexts/' + encodeURIComponent(ctx.id) + '/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ listId }),
  }).catch(() => {});
  applyFilter();
}
// Create, rename or delete a secondary list. Not optimistic: the server mints the id, and it
// refuses to delete a list that another window has just put a project in.
async function changeLists(method, url, body) {
  try {
    const r = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    lists = d.lists;
    renderRail();
    return d;
  } catch (e) {
    showToast(`Couldn’t change the project lists — ${e.message}`);
    return null;
  }
}
/** Ask for a name and make a list; with `ctx`, move that project into it. */
async function createList(ctx = null) {
  const name = (prompt('Name the new project list.') || '').trim();
  if (!name) return;
  const d = await changeLists('POST', '/api/context-lists', { name });
  if (d && ctx) moveToList(ctx, d.list.id);
}
function renameList(list) {
  const name = (prompt('Rename project list', list.name) || '').trim();
  if (name && name !== list.name) changeLists('POST', '/api/context-lists/' + encodeURIComponent(list.id), { name });
}
function deleteList(list) {
  changeLists('DELETE', '/api/context-lists/' + encodeURIComponent(list.id));
}
function loadActive() {
  return sessionStorage.getItem(ACTIVE_KEY) || null;
}
function saveActive() {
  if (activeContextId) sessionStorage.setItem(ACTIVE_KEY, activeContextId);
  else sessionStorage.removeItem(ACTIVE_KEY);
}
// The rail-appearance preferences (open, width, each section's disclosure and auto-collapse) go through
// this pair. Reads adopt a value left in the old sessionStorage home so an already-open
// tab keeps what it had, and the legacy key is dropped only once the localStorage write
// has actually landed — in a private window localStorage throws, and per-window
// persistence is better than none.
function loadPref(key) {
  try {
    const v = localStorage.getItem(key);
    if (v !== null) return v;
  } catch { /* private mode */ }
  return sessionStorage.getItem(key);
}
function savePref(key, val) {
  try {
    localStorage.setItem(key, val);
    sessionStorage.removeItem(key);
  } catch {
    sessionStorage.setItem(key, val);
  }
}
function loadSidebar() {
  return loadPref(SIDEBAR_KEY) === '1';
}
function saveSidebar() {
  savePref(SIDEBAR_KEY, sidebarOpen ? '1' : '0');
}
// A section's open/closed state — part of how the rail looks, so it rides along (#601).
const sectionKey = (place, archivedKey, listKey) => (place === ARCHIVED ? archivedKey : `${listKey}:${place}`);
function isSectionOpen(place) {
  if (!sectionOpen.has(place)) sectionOpen.set(place, loadPref(sectionKey(place, ARCHIVED_KEY, LIST_OPEN_KEY)) === '1');
  return sectionOpen.get(place);
}
function setSectionOpen(place, open) {
  sectionOpen.set(place, open);
  savePref(sectionKey(place, ARCHIVED_KEY, LIST_OPEN_KEY), open ? '1' : '0');
}
// Auto-collapse — default ON, so only an explicit '0' turns it off.
function autoCollapses(place) {
  if (!sectionAutoCollapse.has(place)) {
    sectionAutoCollapse.set(place, loadPref(sectionKey(place, AUTO_COLLAPSE_KEY, LIST_AUTO_COLLAPSE_KEY)) !== '0');
  }
  return sectionAutoCollapse.get(place);
}
function setAutoCollapses(place, on) {
  sectionAutoCollapse.set(place, on);
  savePref(sectionKey(place, AUTO_COLLAPSE_KEY, LIST_AUTO_COLLAPSE_KEY), on ? '1' : '0');
}
// Rail width (#569). Like the vertical-tabs sidebar (#552) the restored value is
// guarded for SHAPE not size — no Math.max floor — so a width dragged down to the
// rail floor (icon rail) survives a reload instead of silently re-inflating.
function loadWidth() {
  const n = parseFloat(loadPref(WIDTH_KEY));
  return Number.isFinite(n) && n > 0 ? n : null;
}
function saveWidth(px) {
  savePref(WIDTH_KEY, String(Math.round(px)));
}
function loadLastTabs() {
  try { return JSON.parse(sessionStorage.getItem(LAST_TAB_KEY)) || {}; } catch { return {}; }
}
function saveLastTabs() {
  sessionStorage.setItem(LAST_TAB_KEY, JSON.stringify(lastTabByContext));
}

function genId() {
  try { return crypto.randomUUID().slice(0, 8); }
  catch { return Math.random().toString(36).slice(2, 10); }
}

// ------------------------------------------------------------------- matching

function tabInContext(cwd, ctx) {
  if (!ctx) return true;
  if (!cwd) return true; // no cwd (mod/display tab) → global, visible everywhere
  return ctx.dirs.some(d => {
    const base = d.replace(/\/+$/, '');
    return cwd === base || cwd.startsWith(base + '/');
  });
}

/**
 * The directory a new tab opens in when it inherits `cwd` from the active tab: `cwd` itself,
 * except that anywhere inside a worktree (`<repo>/.claude/worktrees/<name>/…`) maps to
 * `<repo>`. A worktree is one agent's branch, and the display tabs and terminals that agent
 * opens carry its path as their cwd — so with one of those active, "new tab" would otherwise
 * start a second, unmanaged session on that branch. Picking a worktree's directory outright
 * (the directory picker, a recent dir) is not inheriting, and still opens there.
 */
export function newTabCwd(cwd) {
  const m = typeof cwd === 'string' && cwd.match(/^(.+?)\/\.claude\/worktrees\/[^/]+(?:\/|$)/);
  return m ? m[1] : cwd;
}

// Pure (no module state / globals): split `recentDirs` into the active context's
// repos followed by the remaining recents, for the new-tab flow (#573). The
// context group is ALL of `contextDirs` in stored order (even repos with no
// recent-dir entry), mapped to the same `{path}` shape recent-dir entries use.
// `rest` is `recentDirs` with any entry whose path EXACTLY matches a context dir
// removed (trailing-slash-insensitive) — a recent SUBDIR of a context repo is
// kept, since it's a distinct quick-pick; this is ordering, not filtering. With
// no context (`contextDirs` empty) `contextGroup` is [] and `rest` === the input
// order, so callers collapse to the pre-#573 behavior.
export function orderRecentDirsByContext(contextDirs, recentDirs) {
  const norm = (p) => (p || '').replace(/\/+$/, '');
  const ctxPaths = new Set((contextDirs || []).map(norm));
  const contextGroup = (contextDirs || []).map((path) => ({ path }));
  const rest = (recentDirs || []).filter((d) => !ctxPaths.has(norm(d.path)));
  return { contextGroup, rest };
}

// Where a project is, and it is only ever in one place: null for the main list, a secondary
// list's id, or ARCHIVED. A project naming a list we don't have is drawn under Archived, as the
// server would file it, so no project can be missing from the rail.
const ARCHIVED = 'archived';
function placeOf(ctx) {
  if (ctx.archived) return ARCHIVED;
  if (!ctx.listId) return null;
  return lists.some(l => l.id === ctx.listId) ? ctx.listId : ARCHIVED;
}

// The contexts in the main list, which are the ones the new-tab auto-reveal (#547) can jump
// to — not those in a secondary list or archived (#601). Lookups by id (getActiveContext,
// setActiveContext) still use the full list, and a section always lists the project you are
// in, so the view never filters to an unlisted row.
function visibleContexts() {
  return contexts.filter(c => placeOf(c) === null);
}

// The collapsible sections, in rail order: the secondary lists, then Archived.
const sectionPlaces = () => [...lists.map(l => l.id), ARCHIVED];

// The projects a section draws: open, all of its own; shut, those holding open tabs and the
// one you are in (appendSection says why).
function sectionContexts(place) {
  const mine = contexts.filter(c => placeOf(c) === place);
  return isSectionOpen(place) ? mine : mine.filter(c => c.id === activeContextId || contextTabCount(c) > 0);
}

// Every project row the rail draws, top to bottom: the main list, then each section's. This is
// what ⌘↑/↓ walks, so a key press can reach exactly the rows a click can. Built from state, not
// from the DOM, so it is the same walk with the rail hidden.
function railContexts() {
  return [...visibleContexts(), ...sectionPlaces().flatMap(sectionContexts)];
}

// The built-in Deep Steve project (#696) — server-seeded, server-owned. Identified by the
// flag rather than by name or id, because the name is editable: renaming it (or repointing
// its folder at another checkout) must not turn it back into an ordinary project.
const isBuiltin = (ctx) => ctx?.builtin === true;
const builtinContext = () => contexts.find(isBuiltin) || null;

function getActiveContext() {
  return contexts.find(c => c.id === activeContextId) || null;
}

// Decision Tab mode (#716) sets the filter aside: an inbox that hides the decisions of the
// project you are not looking at is not an inbox. While suspended the view filters as "All",
// never selects a different context, and never records a last-viewed tab, so leaving the
// mode lands you back on exactly the project you left.
function filterSuspended() {
  return !!cb.isFilterSuspended?.();
}

// Project views (#726) narrow a project further: a tab is shown when it is in the project AND
// in the view this window has selected for it. The view half is project-views.js's, injected
// as cb.tabInView so this module never imports it. No callback, or no project, is no view filter.
function tabInActiveView(id, ctx) {
  return !ctx || cb.tabInView?.(id, ctx) !== false;
}

// Last-tab memory (#541) is per project AND view: the tab you were on in Marketing is not the
// one to come back to in All. The All view keeps the bare project id it always had.
function memoKey(ctx) {
  const view = cb.viewKey?.(ctx);
  return view ? `${ctx.id}#${view}` : ctx.id;
}

function activeContextHasTabs() {
  const ctx = getActiveContext();
  if (!ctx) return true;
  const ids = cb.getOrderedTabIds ? cb.getOrderedTabIds() : [];
  return ids.some(id => tabInContext(cb.getTabCwd?.(id), ctx) && tabInActiveView(id, ctx));
}

// Owned-tab count for the rail badge (#529). "All" (ctx null) → every tab. A real
// context → only tabs whose real cwd is inside its dirs; no-cwd global tabs
// (mod/display) are excluded so they don't inflate every context. This means the
// per-context counts intentionally won't sum to the "All" total.
function contextTabCount(ctx) {
  const ids = cb.getOrderedTabIds ? cb.getOrderedTabIds() : [];
  if (!ctx) return ids.length;
  return ids.reduce((n, id) => {
    const cwd = cb.getTabCwd?.(id);
    return n + (cwd && tabInContext(cwd, ctx) ? 1 : 0);
  }, 0);
}

// Does this project hold a tab that opened in the background and hasn't been looked at (#741)?
// Counted the way contextTabCount counts, so the ring sits on exactly the rows whose number the
// new tab added to; "All" (ctx null) holds every tab.
function contextHasNewTab(ctx) {
  if (!cb.isTabNew) return false;
  const ids = cb.getOrderedTabIds ? cb.getOrderedTabIds() : [];
  return ids.some(id => {
    if (!cb.isTabNew(id)) return false;
    if (!ctx) return true;
    const cwd = cb.getTabCwd?.(id);
    return !!cwd && tabInContext(cwd, ctx);
  });
}

// --------------------------------------------------------------------- filter

// True when a real context is active but none of the open tabs belong to it —
// the "empty context" case. app.js queries this so the shared #empty-state
// welcome screen (nice ASCII branding + "+ New") covers the stale terminal
// instead of a separate bland placeholder (#534). "All" / disabled → never empty.
export function activeContextIsEmpty() {
  return enabled && !filterSuspended() && !!getActiveContext() && !activeContextHasTabs();
}

// The active tab can be one the filter is hiding: a project or view with no tab of its own has
// nothing to snap to, so the tab you left stays active behind its empty state — and closing a
// project's last tab hands "active" to its DOM neighbour, usually the last tab of the project
// before it in the strip. Such a tab was never on screen here, so it is not where you were.
function activeTabOffscreen() {
  const id = cb.getActiveTabId?.();
  return !!id && !!document.getElementById('tab-' + id)?.classList.contains('context-hidden');
}

// `picked`: the user just chose what to look at — a project (selectContext) or one of its views.
// An active tab the OUTGOING filter was hiding then gets replaced from last-tab memory even when
// the incoming filter shows it. Without this, coming back to the project that owns that tab
// skipped the memory and landed on it. Only for picks: revealTabContext() also re-filters with a
// tab that was hidden a moment ago, and there that tab is exactly where you were sent.
export function applyFilter({ picked = false } = {}) {
  if (!enabled) return;
  const ctx = filterSuspended() ? null : getActiveContext();
  const ids = cb.getOrderedTabIds ? cb.getOrderedTabIds() : [];
  const wasOffscreen = picked && activeTabOffscreen(); // read before the loop rewrites the classes
  let firstVisible = null;

  for (const id of ids) {
    const tabEl = document.getElementById('tab-' + id);
    if (!tabEl) continue;
    const visible = tabInContext(cb.getTabCwd?.(id), ctx) && tabInActiveView(id, ctx);
    tabEl.classList.toggle('context-hidden', !visible);
    if (visible && !firstVisible) firstVisible = id;
  }

  // If a context is active and the current active tab is now hidden, restore the
  // tab last viewed in this context (#541); fall back to the first visible tab
  // when there's no memory yet or the remembered tab is gone / no longer matches.
  if (ctx) {
    const activeTab = cb.getActiveTabId?.();
    const activeHidden = !activeTab || wasOffscreen || activeTabOffscreen();
    if (activeHidden) {
      const remembered = lastTabByContext[memoKey(ctx)];
      const rEl = remembered ? document.getElementById('tab-' + remembered) : null;
      const target = (rEl && !rEl.classList.contains('context-hidden')) ? remembered : firstVisible;
      if (target && target !== activeTab) cb.switchToTab?.(target);
    }
  }

  // A context with no matching tabs has no terminal to show — ask app.js to
  // recompute the shared #empty-state screen (it covers the stale terminal via
  // activeContextIsEmpty). Any other state hides it. See #534.
  cb.updateEmptyState?.();

  renderRail();
  updateIndicator();

  // The one "the view is now settled on this context" edge (#590). Deliberately
  // here and not in notifyActive(): notifyActive() runs BEFORE this function, so
  // the .context-hidden classes a consumer would read are still the old
  // context's, and the snap-back above may not have picked the final active tab
  // yet. Overview mode uses it to hide the outgoing context's grid and re-show
  // the incoming one's. Fires on tab-set changes too (notifyTabsChanged), which
  // is why consumers must be idempotent.
  cb.onContextViewApplied?.(activeContextId);
}

// Muted active-context name shown right of the ◧ toggle, but only while the rail
// is closed and a real context is filtering (in "All" nothing is hidden, so the
// label stays blank). This is the sole "which context?" cue when the menu is
// collapsed (#531). Driven from applyFilter() + setSidebar(), the two choke
// points every context / open-close transition already passes through.
function updateIndicator() {
  const ctx = getActiveContext();               // null in "All"
  const show = enabled && !sidebarOpen && !!ctx; // rail closed + real context
  const name = show ? ctx.name : '';
  const tip  = show ? `Project: ${ctx.name} — click to open (⌘P)` : '';
  // Drive both presentations: the tab-strip indicator (#context-indicator) and the
  // ruled terminal title (#context-rule-title). CSS picks what's visible — the
  // retro-monitor theme hides the former and reveals the latter (#535), and the
  // collapsed icon rail shows the indicator's chip child instead of its label
  // (#585). The indicator carries children, so it can't share a plain-textContent
  // loop with the ruled title.
  if (indicatorEl) {
    indicatorLabelEl.textContent = name;
    // Rebuild the chip on every pass, straight off the live context object, so an
    // icon edit / server broadcast can never leave a stale chip behind.
    if (show) applyContextIcon(indicatorIconEl, ctx, name);
    else {
      indicatorIconEl.textContent = '';
      indicatorIconEl.classList.remove('is-image', 'is-emoji');
    }
    indicatorEl.classList.toggle('hidden', !show);
    indicatorEl.title = tip;
  }
  if (ruleTitleEl) {
    ruleTitleEl.textContent = name;
    ruleTitleEl.classList.toggle('hidden', !show);
    ruleTitleEl.title = tip;
  }
}

// ----------------------------------------------------------------- rail (DOM)

// Does this project row read as selected? Only while the view slot is DOWN (#727) — the
// rail's half of the rule #639 gave the tab strip: with a view on screen, no project's tabs
// are what you are looking at, so no project row may say they are. mod-manager lights an app
// row on exactly the opposite condition, which is what makes "an app and a project both
// selected" a state the rail cannot draw rather than one every navigation path must avoid.
const projectRowSelected = (id) => id === activeContextId && !ModManager.isModViewVisible();

// Every project row the last renderRail() drew, keyed by context id ("All" is null), so a
// slot flip can repaint them without re-rendering the rail.
const projectRows = new Map();

/**
 * Re-derive which project row is selected. A sweep over the rows already on screen, called
 * (via app.js) from mod-manager's one visibility writer — deliberately not applyFilter() or
 * renderRail(): a re-filter from inside a view change can snap-switch a tab, which would
 * background the view that was just opened.
 */
export function paintProjectRows() {
  for (const [id, row] of projectRows) row.classList.toggle('active', projectRowSelected(id));
}

/**
 * Re-derive which project rows carry the "new tab" ring (#741). A sweep for the same reason
 * paintProjectRows is one: it runs from inside switchTo(), and a renderRail() there would wipe
 * the rail out from under the press that may have started the switch (#546).
 */
export function paintNewMarks() {
  for (const [id, row] of projectRows) {
    const ctx = id == null ? null : contexts.find(c => c.id === id);
    row.classList.toggle('has-new', (id == null || !!ctx) && contextHasNewTab(ctx));
  }
}

function renderRail() {
  if (!rail || !railVisible()) return;
  rail.innerHTML = '';
  projectRows.clear();
  layoutButtons.clear();

  // Apps (#661) — mods that are a place you work from rather than a tool you visit. Drawn by
  // mod-manager, which owns the manifests and the view slot; it appends nothing when no app is
  // enabled, so a rail without apps is byte-for-byte the rail that was here before.
  appendAppRows(rail);

  const header = document.createElement('div');
  header.className = 'context-rail-header';
  header.textContent = 'Projects';
  // Section-level right-click (#696): New project, and archive/unarchive for the built-in one.
  // The header is where you look for "something about this whole list", and it is the only
  // affordance that still works when the project you want back is inside a collapsed
  // Archived section.
  header.title = 'Right-click for project options';
  header.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showHeaderMenu(e.clientX, e.clientY);
  });
  rail.appendChild(header);

  const list = document.createElement('div');
  // `projects-list` names the one this function owns. The Apps block above is a sibling
  // .app-list, so "the first .context-list in the rail" can never come to mean something else.
  list.className = 'context-list projects-list';
  list.appendChild(makeRow(null, 'All', projectRowSelected(null), null));
  for (const ctx of visibleContexts()) {
    list.appendChild(makeRow(ctx.id, ctx.name, projectRowSelected(ctx.id), ctx));
    appendProjectModRows(list, ctx);
    appendProjectAgentRows(list, ctx);
  }
  rail.appendChild(list);

  // The collapsible sections, at the foot of the rail: the secondary lists, then Archived
  // (#601) right above "+ New project". An empty Archived is not drawn; an empty list is, or
  // it could be neither filled nor deleted.
  for (const list of lists) appendSection(list.id, list.name, list);
  if (contexts.some(c => placeOf(c) === ARCHIVED)) appendSection(ARCHIVED, 'Archived', null);

  const add = document.createElement('div');
  add.className = 'context-add';
  // The + sits in the icon column, so "New project" starts where every row's label does.
  for (const [cls, text] of [['context-add-plus', '+'], ['context-add-label', 'New project']]) {
    const part = document.createElement('span');
    part.className = cls;
    part.textContent = text;
    add.appendChild(part);
  }
  add.title = 'New project';  // the collapsed rail hides the label, leaving a bare "+" (#602)
  add.onclick = () => openContextEditor(null);
  rail.appendChild(add);

  const hint = document.createElement('div');
  hint.className = 'context-hint';
  // The rows carry no tooltip (one on every row covered the row below it), so the
  // right-click and drag affordances are said here, once.
  for (const text of ['Right-click edits · drag sorts', '⌘↑/↓ switch · ⌘P hide']) {
    const line = document.createElement('div');
    line.textContent = text;
    hint.appendChild(line);
  }
  rail.appendChild(hint);
}

/**
 * One collapsible section: a header like Apps and Projects (name, count, chevron), and its
 * projects as the same rows with the same right-click menu. `list` is null for Archived.
 *
 * Shut, it still lists every project of its own that holds open tabs, and the one you are in:
 * such a project can be the active view (picked from here, or by the Scheduled Tasks panel),
 * and a tab open in one has to be reachable from its row. Forcing the whole section open for
 * that put 37 rows on screen.
 */
function appendSection(place, name, list) {
  const open = isSectionOpen(place);
  const mine = contexts.filter(c => placeOf(c) === place);
  const kind = list ? 'context-secondary' : 'context-archived';

  const toggle = document.createElement('div');
  toggle.className = `context-section-toggle ${kind}-toggle` + (open ? ' open' : '');
  toggle.title = `${open ? 'Hide' : 'Show'} ${list ? name : 'archived projects'}`;
  for (const [cls, text] of [['context-section-label', name], ['context-section-count', String(mine.length)], ['context-section-chevron', '']]) {
    const part = document.createElement('span');
    part.className = cls;
    part.textContent = text;
    toggle.appendChild(part);
  }
  // A disclosure toggle, not a pick: it never moves the filter, because the row you are
  // in stays on screen either way.
  toggle.onclick = () => {
    setSectionOpen(place, !open);
    renderRail();
  };
  toggle.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showSectionMenu(e.clientX, e.clientY, place, list);
  });
  rail.appendChild(toggle);

  const shown = sectionContexts(place);
  if (!shown.length && !open) return;
  const rows = document.createElement('div');
  rows.className = `context-list context-section-list ${kind}-list` + (open ? ' open' : '');
  for (const ctx of shown) {
    rows.appendChild(makeRow(ctx.id, ctx.name, projectRowSelected(ctx.id), ctx));
    // The mods of a project in here are drawn only while you are in it: "always show" is for
    // the projects in the main list, and every archived one drawing its chips is what made
    // the open section run on past the screen.
    if (ctx.id === activeContextId) appendProjectModRows(rows, ctx);
    appendProjectAgentRows(rows, ctx);
  }
  if (!shown.length) {
    const empty = document.createElement('div');
    empty.className = 'context-section-empty';
    empty.textContent = 'No projects';
    rows.appendChild(empty);
  }
  rail.appendChild(rows);
}

/**
 * Project Mods registered to `ctx` (#618), rendered directly beneath its row.
 *
 * Drawn for the ACTIVE project, and for any project that asked to always show them
 * (#647) — a per-project, persisted flag, default ON, toggled from the row's right-click
 * menu. That is the whole feature: a project mod is usually a dashboard, and a dashboard
 * you have to navigate to is one you don't look at. The other two surfaces (strip button,
 * pinned tab) stay scoped to the active project deliberately — they are chrome for the
 * project you are working in, and duplicating a dozen projects' buttons into the strip is
 * the wall this option is careful not to build.
 *
 * The project's id goes down with the rows because they can now be pressed from another
 * project: openMod() selects the owner first, or the mod's tab lands filtered out.
 *
 * How they're laid out (one per line, or the compact wrapping grid, #646) is
 * project-mods' call, not ours — appendRailRows owns that branch.
 */
function appendProjectModRows(list, ctx) {
  if (!ctx) return;
  if (ctx.id !== activeContextId && !alwaysShowsMods(ctx)) return;
  appendRailRows(list, railModsFor(ctx), ctx.id);
}

/**
 * The project's longstanding agents (GitHub Webhooks' Work), beneath its mods. Every project
 * that has one shows it, active or not: there are few of them, and an agent the project runs on
 * its own is exactly the thing you want to find without hunting for its project first.
 */
function appendProjectAgentRows(list, ctx) {
  const agents = ctx && cb.getProjectAgents ? cb.getProjectAgents(ctx.id) : [];
  if (!agents.length) return;
  const head = document.createElement('div');
  head.className = 'project-agents-head';
  head.textContent = 'Longstanding agents';
  list.appendChild(head);
  for (const a of agents) {
    const row = document.createElement('div');
    row.className = 'context-row project-mod-row project-agent-row' + (a.waiting ? ' waiting' : '');
    row.dataset.sessionId = a.id;
    row.title = `${a.name} — runs for this project while its Work is on`;
    const iconEl = document.createElement('span');
    iconEl.className = 'context-row-icon';
    iconEl.setAttribute('aria-hidden', 'true');
    iconEl.textContent = '◆';
    row.appendChild(iconEl);
    const label = document.createElement('span');
    label.className = 'context-row-label';
    label.textContent = a.name;
    row.appendChild(label);
    row.onclick = () => {
      if (ctx.id !== activeContextId) applyContext(ctx.id);
      cb.jumpToTab?.(a.id);
    };
    list.appendChild(row);
  }
}

/** Redraw the rail when the set of project agents changed (app.js decides that). */
export function refreshProjectAgentRows() {
  renderRail();
}

/** Default ON — an absent flag (every context written before #647) means "show them". */
const alwaysShowsMods = (ctx) => ctx?.alwaysShowMods !== false;

// Flip the flag (#647). Optimistic local write + re-render so the rail responds to the
// press, then the POST; the server's broadcast reconciles this and every other window.
function setAlwaysShowMods(ctx, val) {
  ctx.alwaysShowMods = val;
  renderRail();
  fetch(`/api/contexts/${encodeURIComponent(ctx.id)}/always-show-mods`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ alwaysShowMods: val }),
  }).catch(() => {});
}

function makeRow(id, name, active, ctx) {
  const row = document.createElement('div');
  row.className = 'context-row' + (active ? ' active' : '');
  projectRows.set(id, row);

  // Icon square (#569/#579) — see applyContextIcon for the image/emoji/glyph chain. Every
  // row shows it, a derived monogram included, so every label starts at the same x.
  const iconEl = document.createElement('span');
  iconEl.className = 'context-row-icon';
  iconEl.setAttribute('aria-hidden', 'true');
  applyContextIcon(iconEl, ctx, name);
  row.appendChild(iconEl);

  const label = document.createElement('span');
  label.className = 'context-row-label';
  label.textContent = name;
  row.appendChild(label);

  // The ⊞, left of the new-tab ring and the count (so the ring stays beside the count it adds to).
  if (ctx && cb.layoutMenu) row.appendChild(makeLayoutButton(ctx));

  // The "new tab" ring (#741). Always present and toggled by .has-new, so paintNewMarks() can
  // flip it without rebuilding the row. Collapsed, it floats onto the icon like the tab badge.
  const newMark = document.createElement('span');
  newMark.className = 'context-row-new';
  newMark.setAttribute('aria-label', 'Has a new tab');
  row.appendChild(newMark);
  if (contextHasNewTab(ctx)) row.classList.add('has-new');

  const n = contextTabCount(ctx);
  if (n > 0) {
    const count = document.createElement('span');
    count.className = 'context-row-count';
    count.textContent = n;
    count.title = n + (n === 1 ? ' tab' : ' tabs');
    row.appendChild(count);
  }

  if (ctx) {
    // Real contexts: Edit/Delete via right-click menu (keeps the row to just
    // name + badge so everything aligns), and drag-to-reorder. Click selects.
    // A data attribute both marks the row draggable and identifies it in the
    // reorder/drag logic. The "All" row (ctx null) gets no data attribute, so it
    // stays pinned at the top and non-draggable.
    // No title: the rail's hint says "Right-click edits · drag sorts" once, where a
    // tooltip on every row covered the row below it.
    row.dataset.contextId = ctx.id;
    wireRowDrag(row, ctx);
  } else {
    row.onclick = () => selectContext(id);
  }
  // Every row answers right-click with OUR menu, "All" included (#548). "All" is
  // a synthetic view — no id, no dirs — so its menu offers New context instead of
  // Edit/Delete. It still looks like a context row (same class, same list, right
  // above real ones) and the rail hint advertises right-click, so falling through
  // to the browser's native menu here read as a bug. showRowMenu picks the items.
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showRowMenu(e.clientX, e.clientY, ctx);
  });
  return row;
}

// ------------------------------------------------------------- layout button (⊞)

// Every project row's ⊞, keyed by context id, so a layout change can repaint them without
// re-rendering the rail (the same reason projectRows exists).
const layoutButtons = new Map();

/**
 * The ⊞ on a project's row, left of its tab count. A click toggles the project's desktop: with it
 * showing, the click is a plain pick of the project — the row's own way back to the regular view;
 * otherwise it picks the project and lays it out as Desktop. A right-click opens the menu of every
 * layout (Tabs, the two overview grids, Desktop). The layouts are project-layout.js's, injected as
 * cb.layoutMenu / cb.pickLayout / cb.layoutOf / cb.desktopShowing; this module only draws the
 * button and its menu. Lit while the project's desktop is on screen.
 */
function makeLayoutButton(ctx) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'context-row-layout';
  btn.textContent = '⊞';
  btn.title = 'Desktop Layout';
  btn.setAttribute('aria-label', `${ctx.name} desktop layout`);
  paintLayoutButton(btn, ctx);
  layoutButtons.set(ctx.id, btn);
  // Not a press on the row: no select on release, and no drag.
  btn.addEventListener('mousedown', (e) => e.stopPropagation());
  btn.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (cb.desktopShowing?.(ctx)) selectContext(ctx.id);
    else pickLayout(ctx, 'desktop');
  });
  // Its own menu, not the row's.
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showLayoutMenu(e.clientX, e.clientY, ctx);
  });
  return btn;
}

/** Lay `ctx` out as `layout`, picking it first: a layout is shown where you are. */
function pickLayout(ctx, layout) {
  selectContext(ctx.id, { forLayout: true });
  cb.pickLayout?.(ctx, layout);
}

/** Lit exactly while the project's desktop is on screen: leave it, and the ⊞ goes back to normal. */
function paintLayoutButton(btn, ctx) {
  btn.classList.toggle('on', !!cb.desktopShowing?.(ctx));
}

/** Re-derive which ⊞ buttons are lit — the desktop went up or down. */
export function paintLayoutButtons() {
  for (const [id, btn] of layoutButtons) {
    const ctx = contexts.find(c => c.id === id);
    if (ctx) paintLayoutButton(btn, ctx);
  }
}

/** The ⊞'s right-click menu: every layout, the current one ticked. */
function showLayoutMenu(x, y, ctx) {
  hideRowMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu context-row-menu context-layout-menu';
  for (const item of cb.layoutMenu(ctx)) {
    addRowMenuItem(menu, `${item.current ? '✓ ' : '   '}${item.label}`, () => pickLayout(ctx, item.id));
  }
  presentRowMenu(menu, x, y);
}

// -------------------------------------------------------- row right-click menu

let rowMenu = null;
function hideRowMenu() {
  if (rowMenu) { rowMenu.remove(); rowMenu = null; }
  document.removeEventListener('mousedown', onRowMenuDocMouseDown, true);
  document.removeEventListener('keydown', onRowMenuKey, true);
}
function onRowMenuKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); hideRowMenu(); }
}
// Close on any press outside the menu. Kept as a stable reference (not a
// self-removing one-shot) so it survives an inside-menu press that isn't on an
// item — the listener stays until the menu is actually hidden, so a later
// outside press still dismisses it.
//
// Must be 'mousedown', NOT 'click' (#546): rows select on mouseup (wireRowDrag's
// onUp → selectContext → applyFilter → renderRail), and renderRail wipes the rail
// with innerHTML = ''. That detaches the pressed row mid-gesture, so the click the
// browser dispatches afterwards has a propagation path of just the orphaned
// row/list subtree — document isn't in it, and a click listener here never fires.
// mousedown lands before the re-render, while the row is still attached.
function onRowMenuDocMouseDown(e) {
  if (rowMenu && !rowMenu.contains(e.target)) hideRowMenu();
}
function addRowMenuItem(menu, label, onPick, color) {
  const item = document.createElement('div');
  item.className = 'context-menu-item';
  item.textContent = label;
  if (color) item.style.color = color;
  item.onclick = () => { hideRowMenu(); onPick(); };
  menu.appendChild(item);
  return item;
}
function addRowMenuSeparator(menu) {
  const sep = document.createElement('div');
  sep.className = 'context-menu-separator';
  menu.appendChild(sep);
}

// ctx null = the "All" row, which has nothing to edit or delete — it gets the one
// action that makes sense there, reusing the same call as the rail's "+ New
// context" button (#548).
function showRowMenu(x, y, ctx) {
  hideRowMenu();

  const menu = document.createElement('div');
  menu.className = 'context-menu context-row-menu';

  if (ctx) {
    // The project's mods, as things you PRESS (#647). Before #647 a mod was only
    // reachable once you had clicked into its project — the rail row is drawn for the
    // active project only, and so are the strip button and the pinned tab. Listing them
    // here makes every project's mods one right-click away from anywhere, without
    // putting another project's chrome in the strip.
    //
    // Every mod, not just the ones carrying the 'rail' surface: `surfaces` scopes the
    // three launchers project-mods.js owns, and this menu is a fourth that is always on.
    const projectMods = modsForProject(ctx);
    for (const mod of projectMods) {
      const { glyph } = modIcon(mod);
      addRowMenuItem(menu, `${glyph}  ${mod.name}`, () => {
        // Select the project first. A project mod's tab carries cwd = mod.project, so
        // applyFilter() hides it while another project is selected, and syncModView()
        // tears down a view whose mod isn't in visibleMods() on the very next render
        // pass — opening without selecting would appear to do nothing. This still costs
        // the user a single press, which is the whole point of the item.
        selectContext(ctx.id);
        openMod(mod.id);
      });
    }
    if (projectMods.length) addRowMenuSeparator(menu);

    addRowMenuItem(menu, 'Edit', () => openContextEditor(ctx));
    // The project level of the issue pipeline (#717): what an issue session started in
    // this project's folders runs. A ✓ says this project has its own.
    addRowMenuItem(menu, `${ctx.pipeline ? '✓ ' : ''}Issue pipeline…`, () => openIssuePipelineEditor(ctx));
    // Set icon: emoji or an uploaded PNG/SVG image (#569/#579). Right-click (not
    // double-click-the-square) so it works at any rail width and reuses this menu's
    // dismissal machinery. The picker offers both an emoji grid and a "Choose image…"
    // button; they're mutually exclusive, so one "Clear icon" removes whichever is set.
    const hasIcon = ctx.icon || ctx.iconImage;
    addRowMenuItem(menu, hasIcon ? 'Change icon…' : 'Set icon…', () => showIconPicker(x, y, ctx));
    if (hasIcon) addRowMenuItem(menu, 'Clear icon', () => clearContextIcon(ctx));
    // Archive (#601) — the non-destructive alternative to Delete: the context keeps
    // its dirs/icon/position but leaves the list until it's unarchived.
    //
    // The built-in project says the same (#709). It once read "Hide"/"Show" (#696), but
    // the item archives it, and it then sits under Archived like any other project.
    addRowMenuItem(menu, 'Move to…', () => showMoveMenu(x, y, ctx));
    addRowMenuItem(menu, ctx.archived ? 'Unarchive' : 'Archive',
      () => archiveContext(ctx, !ctx.archived));
    // Compact view (#646) — the same per-browser toggle the mod rows' own right-click
    // menu carries, offered here too because the row you right-click when the rail has
    // grown too tall is as likely to be the project as one of its mods. Only shown when
    // there is something for it to compact; projectModsEnabled:false empties
    // railModsFor, so the item disappears with the feature for free.
    if (railModsFor(ctx).length) {
      addRowMenuSeparator(menu);
      // The option this menu exists for (#647). Per-project and persisted, unlike the
      // per-browser compact toggle below it — hence the two live in one group but read
      // differently: this one names THIS project, that one says "all project mods".
      const always = alwaysShowsMods(ctx);
      addRowMenuItem(menu, `${always ? '✓ ' : '   '}Always show this project's mods`,
        () => setAlwaysShowMods(ctx, !always));
      const compact = isCompactRail();
      addRowMenuItem(menu, `${compact ? '✓ ' : '   '}Compact view (all project mods)`,
        () => setCompactRail(!compact));
      addRowMenuSeparator(menu);
    }
    // No Delete for the built-in Deep Steve project (#696) — Archive is its only removal, and
    // the server refuses the delete anyway (it would be re-seeded on the next restart).
    if (!isBuiltin(ctx)) {
      addRowMenuItem(menu, 'Delete', () => {
        if (confirm(`Delete project "${ctx.name}"?`)) deleteContext(ctx);
      }, 'var(--ds-accent-red)');
    }
  } else {
    addProjectsSectionItems(menu);
  }

  presentRowMenu(menu, x, y);
}

/**
 * The items for a right-click that named no particular project: the "All" row, and the
 * "Projects" section header (#696). One builder for both, so the two menus that mean
 * "nothing in particular is selected" cannot drift apart.
 */
function addProjectsSectionItems(menu) {
  addRowMenuItem(menu, 'New project', () => openContextEditor(null));
  addRowMenuItem(menu, 'New project list…', () => createList());
  // The built-in project's archive/unarchive, reachable without having to find its row —
  // which is the point when it is archived and the row is inside a collapsed Archived
  // section. The label names the project because this menu belongs to no row.
  const ds = builtinContext();
  if (ds) {
    addRowMenuSeparator(menu);
    addRowMenuItem(menu, `${ds.archived ? 'Unarchive' : 'Archive'} ${ds.name}`,
      () => archiveContext(ds, !ds.archived));
  }
}

/** The "Projects" header's own menu (#696) — the section-level half of the same items. */
function showHeaderMenu(x, y) {
  hideRowMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu context-row-menu';
  addProjectsSectionItems(menu);
  presentRowMenu(menu, x, y);
}

/** A project row's "Move to…": every place a project can be, the one it is in ticked. */
function showMoveMenu(x, y, ctx) {
  hideRowMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu context-row-menu';
  const here = placeOf(ctx);
  const add = (place, name, move) =>
    addRowMenuItem(menu, `${here === place ? '✓ ' : '   '}${name}`, () => { if (here !== place) move(); });
  add(null, 'Projects', () => moveToList(ctx, null));
  for (const list of lists) add(list.id, list.name, () => moveToList(ctx, list.id));
  add(ARCHIVED, 'Archived', () => archiveContext(ctx, true));
  addRowMenuSeparator(menu);
  addRowMenuItem(menu, 'New project list…', () => createList(ctx));
  presentRowMenu(menu, x, y);
}

/**
 * A section header's own menu: the auto-collapse toggle, and for a secondary list (`list`)
 * Rename and Delete. On, auto-collapse shuts the open section when you pick a project outside
 * it — see collapseSectionsOnPick. A per-browser preference, like the open state it governs.
 */
function showSectionMenu(x, y, place, list) {
  hideRowMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu context-row-menu';
  if (list) addRowMenuItem(menu, 'Rename…', () => renameList(list));
  const auto = autoCollapses(place);
  addRowMenuItem(menu, `${auto ? '✓ ' : '   '}Auto-collapse`, () => setAutoCollapses(place, !auto));
  if (list) {
    addRowMenuSeparator(menu);
    if (contexts.some(c => placeOf(c) === place)) {
      const item = addRowMenuItem(menu, 'Delete', () => {});
      item.classList.add('disabled');
      item.title = 'Move its projects out first';
      item.onclick = null;
    } else {
      addRowMenuItem(menu, 'Delete', () => deleteList(list), 'var(--ds-accent-red)');
    }
  }
  presentRowMenu(menu, x, y);
}

/**
 * Place a built menu, clamp it on-screen, and wire its dismissal. Shared by every menu in
 * this module so there is one answer to "how does a rail menu close".
 *
 * `mousedown` capture rather than `click` is load-bearing: a rail row selects on mouseup →
 * selectContext → applyFilter → renderRail(), which empties the rail and detaches the very
 * row that was pressed, so a later `click` never reaches document and the menu would sit
 * there forever (#546).
 */
function presentRowMenu(menu, x, y) {
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  document.body.appendChild(menu);

  // Nudge back on-screen if it would overflow (mirror tab-manager positioning).
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 8) + 'px';
  if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 8) + 'px';

  rowMenu = menu;
  // Dismiss on any outside press (deferred so this menu's own opening
  // right-click doesn't immediately close it) and on Escape. The guard keeps a
  // stale queued timeout from re-registering for a menu that's already replaced.
  setTimeout(() => {
    if (rowMenu === menu) document.addEventListener('mousedown', onRowMenuDocMouseDown, true);
  }, 0);
  document.addEventListener('keydown', onRowMenuKey, true);
}

// -------------------------------------------------------------- context icons (#569)

// Icon = server-side per-context state (rides contexts.json like name/dirs). Set via
// the row right-click menu → showIconPicker. A chosen icon shows in the rail square
// AND next to the name in the expanded panel; cleared, the square falls back to a
// derived glyph (tabIcon). Match tabIcon's own emoji test so isEmoji styling agrees.
function isEmojiGlyph(g) {
  try { return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(g || ''); }
  catch { return false; }
}

// Paint a context's icon into iconEl — shared by the rail rows (makeRow) and the
// closed-rail indicator chip (updateIndicator, #585) so the fallback chain can't
// fork. An uploaded image (ctx.iconImage) wins, then a chosen emoji (ctx.icon),
// else a glyph derived the same way tabs do (tabIcon) so every square is legible
// in the collapsed rail; the synthetic "All" row (ctx null) always gets ≡. The
// image renders via <img> only (never inline the SVG markup), so a crafted SVG
// can't script in our origin; on load failure, fall back to the derived glyph.
function applyContextIcon(iconEl, ctx, name) {
  iconEl.textContent = ''; // also drops any previous <img>
  iconEl.classList.remove('is-image', 'is-emoji');
  if (ctx?.iconImage) {
    iconEl.classList.add('is-image');
    const img = document.createElement('img');
    img.src = '/api/contexts/' + encodeURIComponent(ctx.id) + '/icon';
    img.alt = '';
    img.decoding = 'async';
    img.onerror = () => {
      iconEl.classList.remove('is-image');
      const fb = tabIcon(name);
      iconEl.textContent = fb.glyph;
      iconEl.classList.toggle('is-emoji', fb.isEmoji);
    };
    iconEl.appendChild(img);
  } else {
    const resolved = ctx?.icon
      ? { glyph: ctx.icon, isEmoji: isEmojiGlyph(ctx.icon) }
      : (ctx ? tabIcon(name) : { glyph: '≡', isEmoji: false });
    iconEl.textContent = resolved.glyph;
    iconEl.classList.toggle('is-emoji', resolved.isEmoji);
  }
}
// First grapheme, not first code point — keep ZWJ sequences / flags intact (as tabIcon does).
function firstGrapheme(s) {
  try {
    const [first] = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)];
    return first?.segment ?? '';
  } catch { return [...(s || '')][0] || ''; }
}

// Optimistic local set + server persist. contexts holds the live object makeRow was
// given, so mutating ctx.icon updates the rail immediately; the server broadcast
// (setContexts) reconciles this and every other window. Send the FULL object — the
// POST handler requires name. Setting an emoji drops any uploaded image (they're
// mutually exclusive, #579); the server does the same, deleting the file.
function setContextIcon(ctx, raw) {
  if (!ctx) return;
  const value = firstGrapheme(String(raw || '').trim());
  ctx.icon = value;
  if (value) ctx.iconImage = '';
  saveContext({ id: ctx.id, name: ctx.name, dirs: ctx.dirs, icon: value });
  renderRail();
}

// Clear a context's icon entirely (emoji AND uploaded image) → the rail falls back to
// the derived glyph. Optimistic; the DELETE also removes any stored file server-side.
function clearContextIcon(ctx) {
  if (!ctx) return;
  ctx.icon = '';
  ctx.iconImage = '';
  fetch('/api/contexts/' + encodeURIComponent(ctx.id) + '/icon', { method: 'DELETE' }).catch(() => {});
  renderRail();
}

const MAX_ICON_BYTES = 2 * 1024 * 1024; // matches the server's express.raw limit

// Upload a chosen PNG/SVG as the context's icon (#579). Validates format/size locally
// (the server re-checks the bytes), PUTs the raw file, and on success updates optimistically
// — image wins over emoji. The server broadcast reconciles every other window.
function chooseContextImage(ctx, file) {
  if (!ctx || !file) return;
  const name = (file.name || '').toLowerCase();
  const ext = file.type === 'image/png' || name.endsWith('.png') ? 'png'
    : (file.type === 'image/svg+xml' || name.endsWith('.svg') ? 'svg' : '');
  if (!ext) { alert('Please choose a PNG or SVG image.'); return; }
  if (file.size > MAX_ICON_BYTES) { alert('Image is too large (max 2 MB).'); return; }
  fetch('/api/contexts/' + encodeURIComponent(ctx.id) + '/icon?ext=' + ext, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  })
    .then(r => {
      if (!r.ok) { alert('Could not set the image icon.'); return; }
      ctx.iconImage = ext;
      ctx.icon = '';
      renderRail();
    })
    .catch(() => { alert('Could not set the image icon.'); });
}

const ICON_PRESETS = ['🚀','🐛','⚙️','📦','🧪','🌐','🎨','🔧','📊','💡','🔥','⭐','🧠','📝','🗂️','🤖'];

// Small popover anchored where the right-click menu was, reusing the row-menu
// dismissal (mousedown-outside via onRowMenuDocMouseDown, Escape via onRowMenuKey,
// and the rowMenu handle so hideRowMenu tears it down). #546's mousedown-not-click
// dismissal already accounts for renderRail() wiping the DOM mid-gesture.
function showIconPicker(x, y, ctx) {
  hideRowMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu context-icon-picker';

  const grid = document.createElement('div');
  grid.className = 'context-icon-grid';
  for (const emoji of ICON_PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'context-icon-choice' + (ctx.icon === emoji ? ' selected' : '');
    b.textContent = emoji;
    b.onclick = () => { hideRowMenu(); setContextIcon(ctx, emoji); };
    grid.appendChild(b);
  }
  menu.appendChild(grid);

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'context-icon-input';
  input.placeholder = 'Type or paste an emoji';
  input.value = ctx.icon || '';
  input.maxLength = 8; // room for a multi-codepoint grapheme (ZWJ / flags)
  input.onkeydown = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); hideRowMenu(); setContextIcon(ctx, input.value); }
  };
  menu.appendChild(input);

  // Choose image… (#579): a native file picker for a PNG/SVG, uploaded to the server and
  // rendered as the real icon (mutually exclusive with the emoji above). The hidden input
  // is scoped to the picker so it's torn down with it.
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.png,.svg,image/png,image/svg+xml';
  fileInput.style.display = 'none';
  fileInput.onchange = () => {
    const file = fileInput.files && fileInput.files[0];
    hideRowMenu();
    if (file) chooseContextImage(ctx, file);
  };
  const chooseImg = document.createElement('button');
  chooseImg.type = 'button';
  chooseImg.className = 'context-icon-image-btn';
  chooseImg.textContent = 'Choose image (PNG/SVG)…';
  chooseImg.onclick = () => fileInput.click();
  menu.appendChild(chooseImg);
  menu.appendChild(fileInput);

  const actions = document.createElement('div');
  actions.className = 'context-icon-actions';
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'context-icon-apply';
  apply.textContent = 'Set';
  apply.onclick = () => { hideRowMenu(); setContextIcon(ctx, input.value); };
  actions.appendChild(apply);
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'context-icon-clear';
  clear.textContent = 'Clear';
  clear.onclick = () => { hideRowMenu(); clearContextIcon(ctx); };
  actions.appendChild(clear);
  menu.appendChild(actions);

  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  document.body.appendChild(menu);

  // Nudge back on-screen (mirror showRowMenu).
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 8) + 'px';
  if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 8) + 'px';

  rowMenu = menu;
  setTimeout(() => {
    if (rowMenu === menu) document.addEventListener('mousedown', onRowMenuDocMouseDown, true);
  }, 0);
  document.addEventListener('keydown', onRowMenuKey, true);
  input.focus();
  input.select();
}

// ------------------------------------------------------- row drag-to-reorder

// Vertical drag adapted from tab-manager.js: start only after the pointer moves
// past a small threshold (so a plain click still selects); reorder the real DOM
// rows live; persist the new order on release. Only rows carrying
// data-contextId participate, so the "All" row can never be displaced.
const ROW_MOVE_THRESHOLD = 5;
let rowDrag = null; // { row } while a drag is in progress

function wireRowDrag(row, ctx) {
  const onPointerDown = (e) => {
    if (e.button && e.button !== 0) return; // left button / touch only
    const startX = e.touches ? e.touches[0].clientX : e.clientX;
    const startY = e.touches ? e.touches[0].clientY : e.clientY;
    let dragging = false;

    const onMove = (me) => {
      const cx = me.touches ? me.touches[0].clientX : me.clientX;
      const cy = me.touches ? me.touches[0].clientY : me.clientY;
      if (!dragging && (Math.abs(cx - startX) > ROW_MOVE_THRESHOLD || Math.abs(cy - startY) > ROW_MOVE_THRESHOLD)) {
        dragging = true;
        startRowDrag(row);
      }
    };
    const onUp = () => {
      cleanup();
      if (!dragging) selectContext(ctx.id); // no drag → treat as a click
    };
    const cleanup = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('touchend', onUp);
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('touchmove', onMove, { passive: true });
    document.addEventListener('mouseup', onUp);
    document.addEventListener('touchend', onUp);
  };

  row.addEventListener('mousedown', onPointerDown);
  row.addEventListener('touchstart', onPointerDown, { passive: true });
}

function startRowDrag(row) {
  rowDrag = { row };
  row.classList.add('dragging');
  document.body.style.cursor = 'grabbing';
  document.body.style.userSelect = 'none';
  document.addEventListener('mousemove', onRowDragMove);
  document.addEventListener('touchmove', onRowDragMove, { passive: false });
  document.addEventListener('mouseup', endRowDrag);
  document.addEventListener('touchend', endRowDrag);
  document.addEventListener('visibilitychange', endRowDrag);
}

function onRowDragMove(e) {
  if (!rowDrag) return;
  e.preventDefault();
  const clientY = e.touches ? e.touches[0].clientY : e.clientY;
  const list = rowDrag.row.parentNode;
  if (!list) return;
  const rows = [...list.querySelectorAll('.context-row')].filter(r => r.dataset.contextId);
  for (const other of rows) {
    if (other === rowDrag.row) continue;
    const rect = other.getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) {
      list.insertBefore(rowDrag.row, other);
      return;
    }
  }
  list.appendChild(rowDrag.row); // past all rows → move to end
}

function endRowDrag() {
  if (!rowDrag) return;
  const { row } = rowDrag;
  rowDrag = null;
  row.classList.remove('dragging');
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  document.removeEventListener('mousemove', onRowDragMove);
  document.removeEventListener('touchmove', onRowDragMove);
  document.removeEventListener('mouseup', endRowDrag);
  document.removeEventListener('touchend', endRowDrag);
  document.removeEventListener('visibilitychange', endRowDrag);

  const list = row.parentNode;
  if (!list) return;
  const byId = new Map(contexts.map(c => [c.id, c]));
  const listOrder = [...list.querySelectorAll('.context-row')]
    .map(r => r.dataset.contextId).filter(id => id && byId.has(id));
  // The rail renders several lists (main, secondary, archived) and a drag only reorders
  // within one of them. Splice the dragged list's new sequence back into the slots
  // its members already occupied in the full array, so the other lists' contexts
  // keep their positions instead of being dropped / shoved to the end.
  const inList = new Set(listOrder);
  let i = 0;
  const order = contexts.map(c => (inList.has(c.id) ? listOrder[i++] : c.id));
  // Optimistic local reorder so the rail is stable immediately; the server
  // broadcast (setContexts) reconciles this and every other window.
  contexts = order.map(id => byId.get(id)).filter(Boolean);
  persistOrder(order);
  renderRail(); // rebuild rows with fresh handlers / cleared drag state
}

// A user picking a project (#727): a rail press, ⌘↑/↓, the ⌘P→A chord, a project mod
// opened from another project's row, setActiveContext(). Picking a project leaves whatever is
// in the view slot, through ModManager's one entry point, so the project is what you see —
// before this, an app stayed fullscreen whenever the filter had no tab to snap-switch to.
function selectContext(id, { forLayout = false } = {}) {
  ModManager.leaveForProject();
  collapseSectionsOnPick(id);
  applyContext(id, { picked: true });
  // Last, after the filter has settled and any snap-switch is done: picking a project is the way
  // back to its regular view, so one showing its desktop stops (project-layout.js). Not for the
  // ⊞, which picks the project to lay it out, and never from revealTabContext().
  if (!forLayout) cb.onContextPicked?.(id);
}

// Auto-collapse (a section header's right-click toggle, default on): picking a project outside
// an open section, or All, shuts it back to its shut form — which still lists every project of
// its own holding open tabs, so nothing you are using leaves the rail. Picking a project inside
// it leaves it open. Only picks reach this, never revealTabContext: following the screen is not
// choosing to leave the section. applyContext's re-render draws the result.
function collapseSectionsOnPick(id) {
  const ctx = id ? contexts.find(c => c.id === id) : null;
  const picked = ctx ? placeOf(ctx) : null;
  for (const place of sectionPlaces()) {
    if (place !== picked && isSectionOpen(place) && autoCollapses(place)) setSectionOpen(place, false);
  }
}

// Set the active project WITHOUT touching the view slot — for the paths that follow the
// screen rather than change it. revealTabContext() is the one that matters: it runs inside
// every excursion (visitSession → focusTab → reveal), where leaving would end the very
// excursion that just put you there.
function applyContext(id, { picked = false } = {}) {
  activeContextId = id;
  saveActive();
  notifyActive();
  applyFilter({ picked });
  maybeWelcomeBuiltin(id);
}

// One request per page load, whatever the server answers. The server is the authority on
// "has this been shown" and this flag adds nothing to that — it exists so a burst of
// selections (⌘↑/↓ held down across the built-in row) is one POST rather than a dozen.
let welcomeRequested = false;

/**
 * First open of the built-in project → ask the server for the welcome tab (#696).
 *
 * "Opened" is the project becoming the active view, not a tab being spawned in it — so the
 * hook is in applyContext, which every pick reaches through selectContext: a rail press, ⌘↑/↓
 * cycling, and setActiveContext (the Scheduled Tasks panel, and a project mod row pressed
 * from another project).
 *
 * Nothing fires at page load: the active project is restored straight out of sessionStorage
 * without going through applyContext, and on a genuine first run there is nothing stored
 * anyway. So the tab arrives when someone presses the row, never behind their back.
 *
 * `welcomedAt` is set optimistically for the same reason archiveContext flips `archived`
 * locally — the contexts broadcast is what confirms it, and a second window learns from
 * that broadcast rather than from its own POST.
 */
function maybeWelcomeBuiltin(id) {
  const ctx = contexts.find(c => c.id === id);
  if (!isBuiltin(ctx) || ctx.welcomedAt || welcomeRequested) return;
  welcomeRequested = true;
  ctx.welcomedAt = Date.now();
  fetch('/api/contexts/' + encodeURIComponent(id) + '/welcome', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ windowId: cb.getWindowId?.() || null }),
  }).catch(() => {});
}

// Called by app.js's switchTo() on every tab activation: remember the tab as the
// active context's last-viewed tab so switching back restores it (#541). The
// "All" view needs no memory (nothing is hidden there). An out-of-context
// activation (e.g. the close-fallback picking a context-hidden neighbor before
// applyFilter corrects it) must not clobber the memory.
export function noteActiveTab(tabId) {
  if (!enabled || !tabId || filterSuspended()) return;
  const ctx = getActiveContext();
  if (!ctx) return;
  if (!tabInContext(cb.getTabCwd?.(tabId), ctx) || !tabInActiveView(tabId, ctx)) return;
  const key = memoKey(ctx);
  if (lastTabByContext[key] === tabId) return;
  lastTabByContext[key] = tabId;
  saveLastTabs();
}

// Auto-switch the view to a newly created tab's context (#547). Called by
// app.js right after a non-restore tab creation activates the new tab
// (switchTo already ran, so the tab is active and its cwd is in the sessions
// map). Only acts when a real (non-All) context is filtering and the new tab
// is NOT in it: jump to the first context (rail order) whose dirs contain the
// tab's cwd, else to "All" — so a tab is never hidden the instant it's
// created. No-ops for global tabs (no cwd → tabInContext true), the All view,
// restores/background tabs (not called), and before context definitions load
// (getActiveContext() → null).
export function revealTabContext(tabId) {
  if (!enabled || filterSuspended()) return;
  const ctx = getActiveContext();
  if (!ctx) return;
  const cwd = cb.getTabCwd?.(tabId);
  if (tabInContext(cwd, ctx)) {
    // In the project, but perhaps not in the view this window is looking at (#726). Move the
    // VIEW — to the first one holding the tab, else All — rather than let the filter snap away
    // from a tab you were just sent to.
    const viewName = cb.revealTabView?.(tabId, ctx);
    if (viewName) {
      applyFilter();
      noteActiveTab(tabId);
      if (!ModManager.isExcursionActive()) showToast(`${ctx.name} · ${viewName}`);
    }
    return;
  }
  // Only the main list is a jump target: a tab in an archived project (#601), or one in a
  // secondary list, reveals as "All".
  const match = visibleContexts().find(c => tabInContext(cwd, c));
  // The destination's view is settled BEFORE applyContext() filters, for the same reason: a
  // view it remembers that doesn't hold this tab would snap straight away from it (#726).
  if (match) cb.revealTabView?.(tabId, match);
  applyContext(match ? match.id : null);
  noteActiveTab(tabId);                        // record as destination's last tab (#541); self-no-ops for All
  // Explain the jump (mirrors cycleContext) — except on an excursion, where every ⌘↓ through
  // a queue would pop the same project's name and the excursion bar already says where you
  // are (#661).
  if (!ModManager.isExcursionActive()) showToast(match ? match.name : 'All tabs');
}

// Tell app.js (→ the scheduled-tasks panel) which context is active. Half of the
// bidirectional sync; the other half is setActiveContext(), called when the panel
// picks a group.
function notifyActive() {
  cb.onActiveContextChanged?.(activeContextId);
}

// -------------------------------------------------------------------- sidebar

// Is the rail on screen? Three independent facts: the user's ⌘P preference, whether an
// excursion is currently borrowing the screen (#661), and whether an app is being sat in with
// the chrome gone (#662). Splitting them is the point — routing either kind of chrome through
// setSidebar() would write SIDEBAR_KEY and silently overwrite a preference the user never
// changed. The two suppressions also cannot share one flag: onExcursionChanged writes
// railSuppressed=false on every excursion EXIT, which would put the rail back mid-quiet-mode.
const railVisible = () => sidebarOpen && !railSuppressed && !railQuiet;

// ------------------------------------------------------- open/close motion (#691)
//
// The rail is a flex SIBLING of #app-main, so animating its WIDTH is what carries the
// terminal's left edge along with the panel's edge; an overlay slide would have drawn the
// panel over live terminal output instead. display:none stays the resting closed state — a
// themed bezel leaves a sliver at width:0, and it is what every caller reads — so an open
// sets display first and a close clears it on settle. CSS owns the durations and easings
// (--ds-context-anim-*); this owns the width endpoints.

/**
 * The rail and its drag handle slide as one. The handle is 6px, and left to pop in at full
 * width it put a visible step on the terminal at one end of every toggle, so it carries the
 * same state classes and the CSS gives it the same timing.
 */
const railClass = (op, ...names) => {
  rail.classList[op](...names);
  resizer?.classList[op](...names);
};

let railAnim = null;           // { onEnd, timer } while a transition is in flight
let railShown = false;         // last applied visibility — an unchanged state must not replay the motion
let railChromeApplied = false; // the page's first apply is instant: a restored-open rail must not animate on reload

/**
 * May we animate? matchMedia is the discriminator, and it is honest — no media-query support
 * means no motion preference to read, so no motion. It is also what keeps the unit-test fake
 * DOMs on today's synchronous display flip; requestAnimationFrame alone would not do, since
 * two of those harnesses stub it.
 *
 * Reduced motion is checked HERE and not only in CSS: a close defers display:none to
 * transitionend, and a suppressed transition never fires one.
 */
function railCanAnimate() {
  const mm = window.matchMedia;
  if (typeof mm !== 'function' || typeof window.requestAnimationFrame !== 'function') return false;
  return !mm.call(window, '(prefers-reduced-motion: reduce)').matches;
}

/**
 * How long the transition we just started will take, read back from CSS so a theme that
 * retunes --ds-context-anim-* is never cut short by the fallback timer below.
 */
function railTransitionMs() {
  const gcs = globalThis.getComputedStyle;
  if (typeof gcs !== 'function') return 400;
  const cs = gcs(rail);
  const secs = (v) => Math.max(0, ...String(v || '').split(',').map((s) => parseFloat(s) || 0));
  return (secs(cs.transitionDuration) + secs(cs.transitionDelay)) * 1000;
}

/** Stop any transition in flight and return the width it had reached, or null if none was. */
function cancelRailAnim() {
  if (!railAnim || !rail) return null;
  clearTimeout(railAnim.timer);
  rail.removeEventListener?.('transitionend', railAnim.onEnd);
  railAnim = null;
  const w = rail.getBoundingClientRect().width;
  railClass('remove', 'rail-animating', 'rail-opening', 'rail-closing', 'rail-hidden');
  rail.style.width = w + 'px'; // freeze, so a reversal starts from where the eye already is
  return w;
}

/**
 * Finish the transition just started. transitionend is the real settle; the timer only
 * rescues a transition that never runs (a theme at 0s, a backgrounded tab), which would
 * otherwise strand a closing rail on screen forever.
 */
function armRailSettle(closing) {
  let entry = null;
  const finish = () => {
    if (railAnim !== entry) return; // superseded by a later toggle
    clearTimeout(entry.timer);
    rail.removeEventListener?.('transitionend', entry.onEnd);
    railAnim = null;
    railClass('remove', 'rail-animating', 'rail-opening', 'rail-closing', 'rail-hidden');
    rail.style.removeProperty('--ds-rail-anim-w');
    if (closing) {
      rail.style.display = 'none';
      if (resizer) resizer.style.display = 'none';
      rail.style.width = ''; // the next open re-applies the saved width itself
      updateIndicator();     // the closed-state chip belongs after the panel is gone, not on top of it
    }
    window.dispatchEvent(new Event('resize'));
  };
  const onEnd = (e) => { if (e.target === rail && e.propertyName === 'width') finish(); };
  entry = { onEnd, timer: setTimeout(finish, railTransitionMs() + 120) };
  railAnim = entry;
  rail.addEventListener('transitionend', onEnd);
}

/**
 * Grow from `startW` to the width applyRailWidth() has just established. Runs AFTER it on
 * purpose: .collapsed is derived from a synchronous measurement, so starting the rail at zero
 * first would latch the 48px icon rail on every open.
 */
function startRailOpen(startW) {
  const targetInline = rail.style.width; // '' = theme default, else the saved drag width
  rail.style.setProperty('--ds-rail-anim-w', rail.clientWidth + 'px'); // content box: a scrollbar must not push rows into the clip
  railClass('add', 'rail-hidden');       // instant: .rail-hidden is not gated on .rail-animating
  rail.style.width = startW + 'px';
  void rail.offsetWidth;                 // flush, so the writes below read as a change
  railClass('add', 'rail-animating', 'rail-opening');
  railClass('remove', 'rail-hidden');
  rail.style.width = targetInline;       // '' resolves to --ds-context-width, a length, so it still interpolates
  armRailSettle(false);
}

/** Shrink from `startW` to nothing; display and the resizer are cleared at the settle. */
function startRailClose(startW) {
  rail.style.setProperty('--ds-rail-anim-w', rail.clientWidth + 'px');
  rail.style.width = startW + 'px';
  void rail.offsetWidth;
  railClass('add', 'rail-animating', 'rail-closing', 'rail-hidden');
  rail.style.width = '0px';
  armRailSettle(true);
}

/** Everything setSidebar() does EXCEPT persisting — so suppression can reuse it. */
function applyRailChrome() {
  const on = railVisible();
  const frozen = cancelRailAnim();
  // Only a real change animates: ⌘P→A on an already-open rail, and the page's first apply,
  // both have to land silently.
  const animate = !!rail && railChromeApplied && on !== railShown && railCanAnimate();
  railChromeApplied = true;
  railShown = on;

  if (toggleBtn) {
    toggleBtn.classList.toggle('active', on); // immediate either way: it is the press feedback
    toggleBtn.title = on ? 'Hide projects (⌘P)' : 'Show projects (⌘P)';
  }

  if (on) {
    if (rail) rail.style.display = 'flex';
    if (resizer) resizer.style.display = 'block';
    renderRail();
    applyRailWidth(loadWidth()); // restore the dragged width (null → CSS/theme default)
    if (animate) startRailOpen(frozen ?? 0);
    updateIndicator();
  } else if (animate) {
    startRailClose(frozen ?? rail.getBoundingClientRect().width);
  } else {
    if (rail) rail.style.display = 'none';
    if (resizer) resizer.style.display = 'none';
    updateIndicator();
  }

  window.dispatchEvent(new Event('resize'));
}

function setSidebar(open) {
  sidebarOpen = open;
  saveSidebar();
  applyRailChrome();
}

/**
 * Excursion chrome: hide the rail without touching the user's preference. Exported for
 * app.js, which drives it off ModManager's excursion state — mod-manager never imports this
 * module, the same one-way rule project-mods.js follows.
 */
export function setRailSuppressed(on) {
  const next = !!on;
  if (next === railSuppressed) return;
  railSuppressed = next;
  applyRailChrome();
}

/**
 * Quiet mode's half of the same split (#662). mod-manager decides and persists; this only
 * mirrors, so that railVisible() has one place to read.
 */
export function setRailQuiet(on) {
  const next = !!on;
  if (next === railQuiet) return;
  railQuiet = next;
  applyRailChrome();
}

/**
 * Asking for the rail wins. Every "show the rail" affordance runs this first, so none of them
 * can become a dead key while something is suppressing it — the alternative is a half-state
 * where the rail is on screen but ⌘↑/⌘↓ still belongs to the app.
 *
 * Quiet mode has to be cleared through mod-manager rather than by dropping the mirror here:
 * the mirror is not the state. Clearing it locally would leave localStorage still saying
 * "quiet", the tab strip still hidden, and the next reload swallowing the rail again.
 */
function unsuppressRail() {
  let asked = false;
  if (railSuppressed) {
    railSuppressed = false;
    ModManager.endExcursion({ goHome: false });
    asked = true;
  }
  if (railQuiet) {
    ModManager.setQuietMode(false);   // calls back into setRailQuiet(false)
    asked = true;
  }
  return asked;
}

function toggleSidebar() {
  if (unsuppressRail()) setSidebar(true);
  else setSidebar(!sidebarOpen);
  document.activeElement?.blur();
}

// ------------------------------------------------------- resize / collapse (#569)
//
// The rail is freely resizable by dragging #context-resizer, and collapses to a
// compact icon rail at its floor — the same behaviour the vertical tab bar got in
// #552, so the two rails read as one system. Modelled on setupResizer() in
// layout-manager.js. Both rails share ONE floor number: --ds-rail-width on
// #app-container (CSS owns it; we read it back rather than keep a copy).

let railWidthPx = 0;      // last width we applied, saved on mouseup / auto-fit
let measureCanvas = null; // reused offscreen canvas for auto-fit text measurement

function contextRailFloor() {
  const el = document.getElementById('app-container');
  const v = el ? parseFloat(getComputedStyle(el).getPropertyValue('--ds-rail-width')) : NaN;
  return Number.isFinite(v) && v > 0 ? v : 48;
}

// Apply an explicit width (px) or, when null, clear the inline width so the CSS
// default (--ds-context-width, theme-overridable) governs again. Either way the
// collapsed class is derived from the resulting width so the icon rail turns on at
// the floor. Only meaningful while the rail is visible (getBoundingClientRect is 0
// when display:none), so callers apply it after opening the rail.
function applyRailWidth(px) {
  if (!rail) return;
  const floor = contextRailFloor();
  if (px == null) {
    rail.style.width = '';
    railWidthPx = rail.getBoundingClientRect().width;
  } else {
    railWidthPx = px;
    rail.style.width = px + 'px';
  }
  rail.classList.toggle('collapsed', railWidthPx <= floor);
}

function setupContextResizer() {
  if (!resizer || !rail) return;
  let dragging = false;

  resizer.addEventListener('mousedown', (e) => {
    if (e.button && e.button !== 0) return;
    dragging = true;
    railWidthPx = rail.getBoundingClientRect().width; // so a click without a drag saves the current width
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });

  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const floor = contextRailFloor();
    // Measure from the rail's OWN left edge, not the viewport — body padding and
    // the retro-monitor gap sit to its left and would otherwise offset the drag.
    let w = e.clientX - rail.getBoundingClientRect().left;
    if (w < floor * 2) w = floor;               // snap shut to the icon rail (like #552)
    w = Math.min(w, window.innerWidth * 0.5);   // max 50% of the viewport
    railWidthPx = w;
    rail.style.width = w + 'px';
    rail.classList.toggle('collapsed', w <= floor);
  });

  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    saveWidth(railWidthPx);
    window.dispatchEvent(new Event('resize')); // refit terminals once, on release (not per-move)
  });

  // Double-click the handle → auto-fit to content, à la a spreadsheet column (#569).
  resizer.addEventListener('dblclick', autoSizeRail);
}

// Size the rail to its widest content: the longest context name plus the fixed
// chrome ("+ New context", header) and a per-row allowance, clamped to the floor
// and half the viewport. Excludes the multi-line .context-hint, which wraps by
// design. There is no existing text-measurement helper, so measure with a canvas.
function autoSizeRail() {
  if (!rail) return;
  const floor = contextRailFloor();
  if (!measureCanvas) measureCanvas = document.createElement('canvas');
  const g = measureCanvas.getContext('2d');
  // Build the font from individual props — getComputedStyle(...).font returns '' in
  // Firefox for the shorthand. Read it off a real label so it tracks the theme.
  const labelEl = rail.querySelector('.context-row-label');
  if (labelEl) {
    const cs = getComputedStyle(labelEl);
    g.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  } else {
    g.font = '13px system-ui';
  }
  let textW = 0;
  const appLabels = ModManager.getApps().map(m => m.toolbar?.label || m.name);
  for (const s of ['Projects', 'Apps', '+ New project', 'All', ...appLabels, ...contexts.map(c => c.name)]) {
    textW = Math.max(textW, g.measureText(s || '').width);
  }
  // Allowance: row padding (12+12) + icon chip + gap + a worst-case count badge +
  // slack. Tuned by eye; auto-fit needn't be exact.
  let w = textW + 95;
  w = Math.max(floor, Math.min(w, window.innerWidth * 0.5));
  railWidthPx = w;
  rail.style.width = w + 'px';
  rail.classList.remove('collapsed'); // auto-fit always lands above the floor
  saveWidth(w);
  window.dispatchEvent(new Event('resize'));
}

// ---------------------------------------------------------------------- toast

let toastEl = null;
let toastTimer = null;
// Exported: app.js reuses it for one-line feedback (e.g. "No sessions to
// restore", #560) — it's the only generic toast in the frontend.
export function showToast(text) {
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.className = 'context-toast';
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = text;
  toastEl.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl && toastEl.classList.remove('visible'), 1300);
}

// ------------------------------------------------------------------- keyboard

// All, then every project row the rail draws, wrapping. The order is read before the pick, so
// it still holds a row that is on screen only because you are in it.
function cycleContext(dir) {
  const order = [null, ...railContexts().map(c => c.id)];
  if (order.length <= 1) return;
  const idx = order.indexOf(activeContextId);
  const next = dir > 0
    ? (idx >= order.length - 1 ? 0 : idx + 1)
    : (idx <= 0 ? order.length - 1 : idx - 1);
  selectContext(order[next]);
  showToast(activeContextId ? (getActiveContext()?.name || 'Context') : 'All tabs');
}

// The ⌘-hold tab switcher arms itself after a full second and then owns ← / → (its own
// capture listener is on this same node, and stopPropagation does not reach siblings there —
// so without this both would fire and ⌘← would pop the excursion AND switch tabs).
const inTabSwitchMode = () =>
  !!document.getElementById('tabs')?.classList.contains('tab-switch-mode');

// True for real form fields where Cmd+P / Cmd+Arrow should stay native. The
// terminal's own xterm-helper-textarea is deliberately excluded so shortcuts
// still work while a terminal is focused.
function isFormField(el) {
  if (!el || !el.tagName) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'SELECT') return true;
  if (tag === 'TEXTAREA') return !el.classList.contains('xterm-helper-textarea');
  return !!el.isContentEditable;
}

// Cmd+P is matcher-backed; the chord and the cycle keys are doc-only because the
// registry can't express "armed by a preceding key" or "two keys, one description".
// All three live here so they get edited alongside onKeyDown right below.
const matchesPanelToggle = register({
  id: 'context-panel',
  group: 'Views',
  description: 'Toggle the projects panel',
  shortcut: 'Meta+p',
  match: 'code', // e.code === 'KeyP' — pinned to the physical key, layout-independent
  isEnabled: () => enabled,
});

registerInfo({
  id: 'context-all',
  group: 'Views',
  description: 'Jump to the All view (Cmd held the whole time)',
  keys: ['⌘P', '⌘A'],
  combine: 'then',
  isEnabled: () => enabled,
});

registerInfo({
  id: 'context-cycle',
  group: 'Views',
  description: 'Cycle through All + your projects',
  keys: ['⌘↑', '⌘↓'],
  // Hidden while an app has borrowed the keys, so the overlay shows one meaning at a time.
  isEnabled: () => enabled && !ModManager.isExcursionActive(),
});

// The other half of that overload (#661). During an excursion the projects rail is hidden by
// the app's chrome, so the surface these keys drive is not on screen and lending them to the
// app's queue is coherent rather than arbitrary — but a binding that means two things is
// exactly what the registry exists to make legible, so both meanings are declared.
registerInfo({
  id: 'app-queue-cycle',
  group: 'Views',
  description: "Walk the app's queue, session to session",
  keys: ['⌘↑', '⌘↓'],
  isEnabled: () => ModManager.isExcursionActive(),
});

// ⌘← is a real binding, unlike its two neighbours: one key, one meaning, expressible by the
// matcher. `match:'key'` is not a choice — keyToCode() maps only letters and digits, so
// match:'code' would throw at import time for an arrow.
//
// It overlaps the ⌘-hold tab switcher, which claims ArrowLeft after a full second of holding
// ⌘ (cmd-tab-switch.js TAB_KEYS). A quick ⌘← never reaches that state and lands here; a held
// ⌘ then ← still switches tabs. onKeyDown skips this branch while the strip is in hold mode,
// because capture-phase stopPropagation does not stop listeners on the same node.
const matchesAppBack = register({
  id: 'app-back',
  group: 'Views',
  description: 'Back to the app that sent you here',
  shortcut: 'Meta+ArrowLeft',
  isEnabled: () => ModManager.isExcursionActive(),
});

// ⌘\ — quiet mode (#662). Registered here, beside ⌘←, for the same reason: this module already
// imports ModManager and already owns the app-scoped keys, so the app keys stay in one place.
//
// `match:'key'` is forced again, and again not as a choice — keyToCode() maps only letters and
// digits, so match:'code' throws at import time for punctuation. The cost is that on a layout
// where `\` is not its own key the binding follows the character rather than the position.
//
// This entry is HALF the story, and the smaller half. A host listener sits on the top document
// and keystrokes inside a mod iframe never reach it — which is exactly the case quiet mode is
// for. It fires when chrome has focus (on an excursion, say); the app binds the same key inside
// its own page and calls deepsteve.toggleQuiet(). The toggle in the slot is what covers both.
const matchesQuiet = register({
  id: 'app-quiet',
  group: 'Views',
  description: 'Quiet mode — hide everything but the app',
  shortcut: 'Meta+\\',
  isEnabled: () => ModManager.isQuietAvailable(),
});

function onKeyDown(e) {
  if (!e.metaKey) return;
  if (isFormField(e.target)) return;

  // Above the `enabled` guard for the same reason ⌘← is: quiet mode belongs to the app, and
  // turning context views off must not leave you looking at an app with no chrome and no key
  // to bring it back. isQuietAvailable() is the guard — with no app on screen ⌘\ is not ours.
  if (matchesQuiet(e) && ModManager.isQuietAvailable()) {
    e.preventDefault();
    e.stopPropagation();
    ModManager.setQuietMode(!ModManager.isQuietMode());
    return;
  }

  // Deliberately ABOVE the `enabled` guard: an excursion is the app's, not the projects
  // feature's, and turning context views off must not strand you out on one with a dead ⌘←.
  if (ModManager.isExcursionActive() && !inTabSwitchMode()) {
    if (matchesAppBack(e)) {
      e.preventDefault();
      e.stopPropagation();
      ModManager.popExcursion();
      return;
    }
    // Also above `railContexts().length === 0` below: with no projects defined that early
    // return would swallow ⌘↑/⌘↓ before the app ever heard about them.
    if ((e.code === 'ArrowUp' || e.code === 'ArrowDown') && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      // False when the app registered no cycle handler — then fall through to cycling
      // projects, so the key is never merely dead.
      if (ModManager.requestExcursionCycle(e.code === 'ArrowDown' ? 1 : -1)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
  }

  if (!enabled) return;

  // Cmd+P — toggle the context panel. We swallow the event (preventDefault) so
  // the browser's Print dialog never opens. Unlike the old Cmd+C binding, this
  // needs no copy special-casing since Cmd+P doesn't collide with terminal copy.
  // Also arms the Cmd+P→A chord until Cmd is released (see onKeyUp).
  if (matchesPanelToggle(e)) {
    e.preventDefault();
    e.stopPropagation();
    cmdChordArmed = true;
    toggleSidebar();
    return;
  }

  // Cmd+P then A (Cmd held) — jump to the "All" view. Only fires while the chord
  // is armed by a preceding Cmd+P, so a bare Cmd+A stays native (select-all).
  if (e.code === 'KeyA' && cmdChordArmed && !e.ctrlKey && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    unsuppressRail();
    if (!sidebarOpen) setSidebar(true);
    selectContext(null);
    showToast('All tabs');
    return;
  }

  // Cmd+Up / Cmd+Down — cycle through [All, ...the project rows in the rail].
  if ((e.code === 'ArrowUp' || e.code === 'ArrowDown') && !e.ctrlKey && !e.altKey && !e.shiftKey) {
    if (railContexts().length === 0) return; // nothing to cycle; leave native behavior
    e.preventDefault();
    e.stopPropagation();
    cycleContext(e.code === 'ArrowDown' ? 1 : -1);
  }
}

// Releasing Cmd closes the Cmd+P→A chord window.
function onKeyUp(e) {
  if (e.key === 'Meta' || e.code === 'MetaLeft' || e.code === 'MetaRight') cmdChordArmed = false;
}

// ------------------------------------------------------ new tab in a context

/**
 * Which repo does the ACTIVE CONTEXT determine? The one answer shared by every
 * "open a new thing" flow — the new-tab button (#581) and the GitHub issue
 * picker (#598) — so the two can never drift apart again.
 *
 * Pure: no DOM, no await, no side effects. Callers own the interaction, which is
 * what lets each one prompt in its own idiom (and lets this be unit-tested).
 *
 *   { kind: 'inherit', cwd }            → the caller's own inherit-the-active-tab
 *                                         default is safe: contexts off, the "All"
 *                                         view, or an active tab already inside the
 *                                         context. `cwd` is the active tab's, out of
 *                                         any worktree (newTabCwd), and may be null (a
 *                                         mod/display tab is active, or nothing is open).
 *   { kind: 'dirs', dirs, contextName } → the context's repos; 1 → just use it,
 *                                         N → let the user choose (#522).
 *   { kind: 'ask', contextName }        → context with NO dirs configured: nothing
 *                                         is inferable, the caller must prompt (#581).
 *
 * The subtle case is that last one. When a no-dirs context is empty of tabs,
 * activeId still points at a context-hidden tab from ANOTHER context, so
 * inheriting its cwd would open there and #547 would yank the view away. Note
 * also the `activeCwd &&` guard: a no-cwd active tab (mod/display) is global, so
 * it must NOT count as "already in-context" and short-circuit to inherit.
 */
export function resolveContextRepo() {
  const activeCwd = cb.getTabCwd?.(cb.getActiveTabId?.()) || null;
  const inherited = newTabCwd(activeCwd);
  if (!enabled) return { kind: 'inherit', cwd: inherited };
  const ctx = getActiveContext();
  if (!ctx) return { kind: 'inherit', cwd: inherited };        // "All" view → inherit is fine
  if (activeCwd && tabInContext(activeCwd, ctx))               // already in-context → inherit stays in-context
    return { kind: 'inherit', cwd: inherited, contextName: ctx.name };
  if (ctx.dirs.length === 0) return { kind: 'ask', contextName: ctx.name };
  return { kind: 'dirs', dirs: [...ctx.dirs], contextName: ctx.name };
}

/**
 * Called by app.js's new-tab flow. Returns true when it has taken ownership of
 * the new tab — either opening it in the active context or prompting for a dir —
 * so quickNewSession must NOT fall through. Returns false only when the default
 * inherit-the-active-tab's-cwd flow is safe (see resolveContextRepo above).
 * `opts` rides along to the session it opens (a view launcher's filing).
 */
export function requestNewTabInContext(opts) {
  const d = resolveContextRepo();
  if (d.kind === 'inherit') return false;
  if (d.kind === 'ask') {
    cb.promptNewTabDir?.(opts);          // empty context, no inferable repo → directory picker (#581)
    return true;
  }
  if (d.dirs.length === 1) cb.createSessionInDir?.(d.dirs[0], opts);
  else chooseDir(d.dirs).then(dir => { if (dir) cb.createSessionInDir?.(dir, opts); });  // multiple → chooser (#522)
  return true;                           // handled — never let quickNewSession inherit a foreign cwd
}

function chooseDir(dirs, { title = 'Open new tab in…' } = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const modal = document.createElement('div');
    modal.className = 'modal context-dir-chooser';
    const h = document.createElement('h2');
    h.textContent = title;
    modal.appendChild(h);
    const close = (dir) => {
      document.removeEventListener('keydown', onEsc);
      overlay.remove();
      resolve(dir);
    };
    const onEsc = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(null); } };
    document.addEventListener('keydown', onEsc);
    for (const d of dirs) {
      const b = document.createElement('button');
      b.className = 'btn-secondary context-choose-dir';
      b.textContent = d;
      b.title = d;
      b.onclick = () => close(d);
      modal.appendChild(b);
    }
    const cancel = document.createElement('button');
    cancel.className = 'btn-secondary';
    cancel.textContent = 'Cancel';
    cancel.onclick = () => close(null);
    modal.appendChild(cancel);
    overlay.appendChild(modal);
    overlay.onclick = (e) => { if (e.target === overlay) close(null); };
    document.body.appendChild(overlay);
  });
}

// The issue picker's "which of this context's repos?" prompt (#598) — the same
// chooser the new-tab flow uses, with its own title.
export const chooseContextDir = (dirs, title) => chooseDir(dirs, { title });

// ------------------------------------------------------------- context editor

function openContextEditor(ctx) {
  const isNew = !ctx;
  const draft = {
    id: ctx?.id || genId(),
    name: ctx?.name || '',
    dirs: ctx ? [...ctx.dirs] : [],
  };

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal context-editor';
  overlay.appendChild(modal);

  const h = document.createElement('h2');
  h.textContent = isNew ? 'New project' : 'Edit project';
  modal.appendChild(h);

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.placeholder = 'Project name';
  nameInput.value = draft.name;
  nameInput.className = 'context-name-input';
  modal.appendChild(nameInput);

  const dirsWrap = document.createElement('div');
  dirsWrap.className = 'context-dirs';
  modal.appendChild(dirsWrap);

  const addWrap = document.createElement('div');
  addWrap.className = 'context-add-dir';
  modal.appendChild(addWrap);

  function renderDirs() {
    dirsWrap.innerHTML = '';
    if (draft.dirs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'context-dirs-empty';
      empty.textContent = 'No folders yet — add a repo below.';
      dirsWrap.appendChild(empty);
    }
    for (const d of draft.dirs) {
      const row = document.createElement('div');
      row.className = 'context-dir-row';
      const path = document.createElement('span');
      path.className = 'context-dir-path';
      path.textContent = d;
      path.title = d;
      row.appendChild(path);
      const rm = document.createElement('button');
      rm.className = 'context-dir-remove';
      rm.textContent = '✕';
      rm.title = 'Remove';
      rm.onclick = () => { draft.dirs = draft.dirs.filter(x => x !== d); renderDirs(); };
      row.appendChild(rm);
      dirsWrap.appendChild(row);
    }
    renderAddControls();
  }

  function renderAddControls() {
    addWrap.innerHTML = '';
    const recents = (cb.getRecentDirs?.() || [])
      .map(r => r && r.path).filter(Boolean)
      .filter(p => !draft.dirs.includes(p));
    if (recents.length) {
      const sel = document.createElement('select');
      sel.className = 'context-recent-select';
      const def = document.createElement('option');
      def.value = '';
      def.textContent = 'Add recent folder…';
      sel.appendChild(def);
      for (const p of recents) {
        const o = document.createElement('option');
        o.value = p;
        o.textContent = p;
        sel.appendChild(o);
      }
      sel.onchange = () => {
        if (sel.value && !draft.dirs.includes(sel.value)) {
          draft.dirs.push(sel.value);
          renderDirs();
        }
      };
      addWrap.appendChild(sel);
    }
    const browse = document.createElement('button');
    browse.className = 'btn-secondary';
    browse.textContent = 'Browse…';
    browse.onclick = async () => {
      const dir = await cb.showDirPicker?.();
      if (dir && typeof dir === 'string' && !draft.dirs.includes(dir)) {
        draft.dirs.push(dir);
        renderDirs();
      }
    };
    addWrap.appendChild(browse);
  }

  renderDirs();

  // Claude Login (#748): which Claude account this project's sessions sign in as.
  const loginPicker = createLoginPicker({ selectedId: ctx?.claudeLoginId || null });
  modal.appendChild(loginPicker.element);

  const btns = document.createElement('div');
  btns.className = 'modal-buttons';

  if (!isNew) {
    const del = document.createElement('button');
    del.className = 'btn-danger';
    del.textContent = 'Delete';
    del.onclick = () => {
      deleteContext(draft);
      overlay.remove();
    };
    btns.appendChild(del);
  }

  const cancel = document.createElement('button');
  cancel.className = 'btn-secondary';
  cancel.textContent = 'Cancel';
  cancel.onclick = () => overlay.remove();
  btns.appendChild(cancel);

  const save = document.createElement('button');
  save.className = 'btn-primary';
  save.textContent = 'Save';
  save.onclick = () => {
    const name = nameInput.value.trim();
    if (!name) { nameInput.focus(); return; }
    // Optimistic local upsert so the rail updates immediately; the server
    // broadcast (setContexts) reconciles this and every other window.
    const existing = contexts.find(c => c.id === draft.id);
    // The login rides the upsert only once the picker has the list: before that (or if
    // the fetch failed) the key is left out, and the server keeps the stored login.
    const login = loginPicker.loaded() ? { claudeLoginId: loginPicker.value() } : {};
    if (existing) {
      existing.name = name;
      existing.dirs = draft.dirs;
      Object.assign(existing, login);
    } else {
      contexts.push({ id: draft.id, name, dirs: draft.dirs, ...login });
    }
    saveContext({ id: draft.id, name, dirs: draft.dirs, ...login });
    activeContextId = draft.id; // focus the context we just saved
    saveActive();
    notifyActive();
    overlay.remove();
    applyFilter();
  };
  btns.appendChild(save);
  modal.appendChild(btns);

  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  nameInput.onkeydown = (e) => {
    if (e.key === 'Enter') save.click();
    else if (e.key === 'Escape') overlay.remove();
  };
  document.body.appendChild(overlay);
  nameInput.focus();
}

/**
 * The project's issue pipeline (#717). Each switch can inherit the global one, and the
 * layout either inherits the global pipeline (null) or replaces it. Saved through its own
 * route, like `archived`, so the project editor's upsert can never touch it; the
 * `contexts` broadcast brings it back to every window.
 */
async function openIssuePipelineEditor(ctx) {
  let global;
  try {
    const r = await fetch('/api/issue-pipeline');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    global = await r.json();
  } catch (e) {
    showToast(`Couldn’t load the issue pipeline — ${e.message}`);
    return;
  }
  const builtinIds = new Set(global.builtins.map(b => b.id));
  const own = ctx.pipeline || null;
  // Without its own pipeline the project starts from the global layout; the built-ins'
  // resolved `enabled` is dropped so every switch starts as Inherit.
  const initialStages = (own ? own.stages : global.stages)
    .map(({ enabled, ...s }) => (builtinIds.has(s.id) ? s : { ...s, ...(enabled === false ? { enabled } : {}) }));
  const switches = {};
  for (const id of ['plan', 'review', 'merge']) {
    const s = own && own.stages.find(x => x.id === id);
    switches[id] = s && typeof s.enabled === 'boolean' ? s.enabled : null;
  }
  const editor = createPipelineEditor({
    mode: 'project', builtins: global.builtins, limits: global.limits, stages: initialStages,
    switches, inherited: { plan: global.plan, review: global.review, merge: global.merge },
  });
  const baseline = JSON.stringify(editor.read());

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal pipeline-modal';
  overlay.appendChild(modal);
  const h = document.createElement('h2');
  h.textContent = `Issue pipeline — ${ctx.name}`;
  modal.appendChild(h);
  const note = document.createElement('p');
  note.className = 'pipeline-modal-note';
  note.textContent = own
    ? 'Issue sessions started in this project\'s folders run this pipeline instead of the global one. '
      + 'A repo\'s committed .deepsteve/pipeline.json still replaces the layout, and may turn review on and merge off.'
    : 'This project uses the global pipeline (Settings → GitHub). Change anything here to give it its own. '
      + 'A repo\'s committed .deepsteve/pipeline.json still replaces the layout, and may turn review on and merge off.';
  modal.appendChild(note);
  modal.appendChild(editor.el);

  const send = (pipeline) => fetch(`/api/contexts/${encodeURIComponent(ctx.id)}/pipeline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pipeline }),
  }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); })
    .catch(e => showToast(`Couldn’t save the issue pipeline — ${e.message}`));

  const btns = document.createElement('div');
  btns.className = 'modal-buttons';
  if (own) {
    const reset = document.createElement('button');
    reset.className = 'btn-secondary';
    reset.textContent = 'Use global pipeline';
    reset.style.marginRight = 'auto';
    reset.onclick = () => { send(null); overlay.remove(); };
    btns.appendChild(reset);
  }
  const cancel = document.createElement('button');
  cancel.className = 'btn-secondary';
  cancel.textContent = 'Cancel';
  cancel.onclick = () => overlay.remove();
  btns.appendChild(cancel);
  const save = document.createElement('button');
  save.className = 'btn-primary';
  save.textContent = 'Save';
  save.onclick = () => {
    const edit = editor.read();
    // Saving an untouched editor on a project that inherits must not materialize a copy
    // of the global layout — that copy would stop following the global one.
    if (!own && JSON.stringify(edit) === baseline) { overlay.remove(); return; }
    send({ stages: edit.stages });
    overlay.remove();
  };
  btns.appendChild(save);
  modal.appendChild(btns);

  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); overlay.remove(); }
  }, true);
  document.body.appendChild(overlay);
}

// ------------------------------------------------------------------ lifecycle

export function init(callbacks) {
  cb = callbacks || {};
  contexts = [];                    // seeded from the server by fetchContexts() below
  activeContextId = loadActive();   // restored per-window; validated once contexts arrive
  sidebarOpen = loadSidebar();
  // Chrome, not preference: a fresh init has no excursion and no app on screen yet.
  // mod-manager re-asserts both once the mod list lands — syncExcursion() for the one,
  // showModView()'s _applyQuietChrome() for the other — and both run after this does.
  railSuppressed = false;
  railQuiet = false;
  sectionOpen.clear();
  sectionAutoCollapse.clear();
  lastTabByContext = loadLastTabs(); // stale tab ids are validated at restore time (#541)

  toggleBtn = document.getElementById('context-toggle');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', toggleSidebar);
    // Muted active-context label injected right after the toggle (like the rail
    // itself, it's created here rather than hard-coded in index.html). Clicking
    // it opens the rail — it's only ever visible while the rail is closed.
    indicatorEl = document.createElement('span');
    indicatorEl.id = 'context-indicator';
    indicatorEl.className = 'hidden';
    indicatorEl.addEventListener('click', () => {
      unsuppressRail();
      setSidebar(true);
      document.activeElement?.blur();
    });
    // Two presentations of the same readout, icon-then-label like the tab markup:
    // the label everywhere a word fits, the chip only in the collapsed icon rail
    // (#585). CSS picks one; the click handler and title live on the outer span.
    indicatorIconEl = document.createElement('span');
    indicatorIconEl.className = 'context-indicator-icon';
    indicatorIconEl.setAttribute('aria-hidden', 'true');
    indicatorEl.appendChild(indicatorIconEl);
    indicatorLabelEl = document.createElement('span');
    indicatorLabelEl.className = 'context-indicator-label';
    indicatorEl.appendChild(indicatorLabelEl);
    toggleBtn.insertAdjacentElement('afterend', indicatorEl);
  }

  // Mount the rail as the left-most child of #app-container so it spans the full
  // height to the LEFT of everything (tab strip + terminal), not tucked under the
  // tabs. #app-main wraps the tabs + content column; the rail sits before it.
  rail = document.createElement('div');
  rail.id = 'context-rail';
  // The rail's empty space and its foot answer right-click with the Projects header's menu.
  // Rows and headers have their own, and the Apps block is not about projects.
  rail.addEventListener('contextmenu', (e) => {
    if (e.defaultPrevented || e.target.closest('.context-row, .context-rail-header, .app-list')) return;
    e.preventDefault();
    showHeaderMenu(e.clientX, e.clientY);
  });
  const appContainer = document.getElementById('app-container');
  const appMain = document.getElementById('app-main');
  if (appContainer && appMain) appContainer.insertBefore(rail, appMain);
  else if (appContainer) appContainer.insertBefore(rail, appContainer.firstChild);

  // Drag handle at the rail's right edge (#569). A SIBLING of the rail, never a
  // child — renderRail() does rail.innerHTML='' on every render and would wipe an
  // in-rail handle. Sits [#context-rail | #context-resizer | #app-main], mirroring
  // the vertical-tabs [#tabs | #sidebar-resizer | #terminals] arrangement. Its
  // visibility follows the rail's open state (toggled in setSidebar), so it shows
  // in both layouts whenever the rail is open.
  resizer = document.createElement('div');
  resizer.id = 'context-resizer';
  resizer.title = 'Drag to resize · double-click to auto-fit';
  if (appContainer && appMain) appContainer.insertBefore(resizer, appMain);
  else if (appContainer && rail.nextSibling) appContainer.insertBefore(resizer, rail.nextSibling);
  else if (appContainer) appContainer.appendChild(resizer);
  setupContextResizer();

  // Closed-context label variant for the retro-monitor CRT theme (#535). It is
  // display:none in every theme by default; the retro-monitor theme reveals it and
  // insets it into the monitor's top frame line (like a fieldset legend), hiding the
  // tab-strip #context-indicator instead. Mounted as a child of #app-container (not
  // #app-main, whose overflow:clip would crop a label straddling its top bezel edge)
  // so it can sit on the frame line. Kept in sync by updateIndicator(); clicking it
  // opens the rail like the indicator.
  if (appContainer) {
    ruleTitleEl = document.createElement('div');
    ruleTitleEl.id = 'context-rule-title';
    ruleTitleEl.className = 'hidden';
    ruleTitleEl.addEventListener('click', () => {
      unsuppressRail();
      setSidebar(true);
      document.activeElement?.blur();
    });
    appContainer.insertBefore(ruleTitleEl, appContainer.firstChild);
  }

  setSidebar(sidebarOpen);
  applyFilter();

  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('keyup', onKeyUp, true);

  fetchContexts(); // seed definitions from the server (single source of truth)
}

// Called by app.js when the server pushes the full context list and the secondary lists
// (initial load + every 'contexts' broadcast). Re-validates the active id and re-filters.
export function setContexts(list, secondaryLists) {
  contexts = Array.isArray(list) ? list : [];
  if (Array.isArray(secondaryLists)) lists = secondaryLists;
  // Only a DELETED context drops the view back to "All". An archived one (#601) may
  // still be the active view — selected from the rail's archived section or by the
  // Scheduled Tasks panel — and renderRail keeps its section expanded so it's visible.
  if (activeContextId && !contexts.find(c => c.id === activeContextId)) {
    activeContextId = null;
    saveActive();
    notifyActive();
  }
  // Drop last-tab memory for contexts that no longer exist (#541).
  let pruned = false;
  for (const key of Object.keys(lastTabByContext)) {
    const id = key.split('#')[0];   // `<ctx>#<view>` since #726
    if (!contexts.find(c => c.id === id)) { delete lastTabByContext[key]; pruned = true; }
  }
  if (pruned) saveLastTabs();
  applyFilter();
}

// Bidirectional-in: the scheduled-tasks panel picked a group → make it active
// here too. Guards against a no-op / feedback loop and ignores unknown ids.
export function setActiveContext(id) {
  const next = id || null;
  if (next === activeContextId) return;
  if (next && !contexts.find(c => c.id === next)) return;
  // A pick like any other (#727), so it leaves the view slot — and opening the project from a
  // panel is still opening it, so the built-in welcome fires too (#696).
  selectContext(next);
}

export function getActiveContextId() {
  return activeContextId;
}

// Read-only snapshot of the active context for the new-tab flow (#573): its name
// (for the menu header) and a copy of its dirs (stored order, for ordering), or
// null when the view is "All" OR the feature is disabled — so callers behave
// exactly as before the change in both cases.
export function getActiveContextInfo() {
  if (!enabled) return null;
  const c = getActiveContext();
  return c ? { name: c.name, dirs: [...c.dirs] } : null;
}

// Every project whose folders hold `cwd`, as copies — for project views (#726), which file a
// tab an agent opens into the views its opener is in, and need the opener's projects to know
// which views those are. Empty for no cwd (tabInContext would call that "every project").
export function contextsForCwd(cwd) {
  if (!cwd) return [];
  return contexts.filter(c => tabInContext(cwd, c)).map(c => ({ id: c.id, name: c.name, dirs: [...c.dirs] }));
}

export function setEnabled(val) {
  enabled = !!val;
  if (toggleBtn) toggleBtn.style.display = enabled ? '' : 'none';
  if (!enabled) {
    // Suppression is this module's, so it goes with it — otherwise turning the feature off
    // mid-excursion leaves a hidden rail with nothing left able to bring it back. The
    // excursion itself survives: ⌘← is handled above the `enabled` guard on purpose.
    //
    // railQuiet is deliberately NOT cleared here: it is a mirror of mod-manager's state, not
    // this module's, and setSidebar(false) below hides the rail anyway. Dropping it would only
    // desynchronise the mirror, so that re-enabling the feature mid-quiet-mode put the rail
    // back beside a tab strip that is still gone.
    railSuppressed = false;
    setSidebar(false);
    // Un-hide any filtered tabs so disabling the feature reveals everything.
    document.querySelectorAll('.tab.context-hidden').forEach(t => t.classList.remove('context-hidden'));
    cb.updateEmptyState?.(); // recompute (activeContextIsEmpty now returns false)
  } else {
    applyFilter();
  }
}
