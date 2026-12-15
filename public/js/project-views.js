/**
 * Project views — client (#726).
 *
 * A project view is a named view of the selected project's tabs — "Marketing", "Analytics" —
 * picked from a row of buttons over the tab strip. "All" is built in and is the default. The
 * definitions are files in the project's repo (`.deepsteve/views/<slug>.json`, see the
 * "Project views" section of mods/project-mods/tools.js), so they are committed and travel
 * with the checkout. This module owns everything else: which view a window is looking at,
 * which tabs are in it, and the chrome.
 *
 * A tab is in a view when the view's rules match it, or when it has been FILED there. Filing
 * is the manual mode: a tab opened while a view is selected is filed into it, the tab's
 * right-click "Views ▸" checklist files it in or out, and a tab an agent opens is filed into
 * whatever views its opener is in (or the one the spawn tool names). A filing lives with the
 * tab, in the client session stores, as a map `{ slug: true | false }` — `false` takes a tab
 * out of a view whose rules would otherwise match it, which is what makes "remove" mean
 * something for a rule-matched tab.
 *
 * Views only exist while a project is selected in the rail. The rail's "All" (or Projects
 * turned off) means no toggle, no bar and no filter; Decision Tab mode suspends them the way
 * it suspends the project filter.
 *
 * A DeepSteve-wide view (`global`, from ~/.deepsteve/views/) belongs to no repo and is in
 * every project's list. A view with a `footer` also names the fields view-footer.js draws
 * along the bottom of the monitor for a tab in it — footerFor() answers which, regardless of
 * the view that is selected. A `header` is the same on top of the terminal, drawn by
 * view-header.js and answered by headerFor().
 *
 * An ADDITIVE view (`additive: true`) is switched on rather than looked at: it never filters
 * the strip and is never the selected view, but stacks with whichever one is. It is a push
 * button in the bar rather than a folder tab, any number can be on, and what it adds is its
 * footer or header. On is the default; the ones switched off are a browser-wide preference.
 *
 * An additive view may also carry a `slot` (only `orchestrator` so far): a reserved place at
 * the head of the strip for the one tab that holds that role in the project. tab-slot.js draws
 * it; this module answers slotFor() and keeps the holder in every view while the slot is on.
 *
 * A selectable view may carry `launcher`, `cards` and `tasks`, and each shows only while it is
 * the selected view. The launcher is #view-launch-btn beside the +, drawn here: a new agent tab
 * in the project, filed into the view. The cards are a superview at the head of the strip, drawn
 * by view-cards.js; this module answers cardsFor(). The tasks are a superview too, a board drawn
 * by view-tasks.js, which this module answers with tasksFor(). A view is one or the other: a
 * view with `tasks` has no cards.
 *
 * An additive view may also carry `hideAutonomous`: while it is on, the project's autonomous tabs
 * (`#autonomous`) are out of the strip in every view, All included, filed or not. It is the one
 * additive view that filters. While the project has any, a button at the head of the strip, drawn
 * here, counts them and switches the view off and on; with none, neither it nor the view's push
 * button is drawn. (The `autonomous` rule field is the general matcher; a rule could not do
 * this, because a filing beats the rules.)
 *
 * Two pieces of chrome, both host-owned:
 *   - #views-toggle: the collapsed form (the default). The first child of #tabs-list-wrapper,
 *     so it sits immediately before the first tab — above it in vertical layout, left of it
 *     in horizontal — however many project-mod buttons get inserted before the wrapper.
 *   - #views-bar: the expanded form. A full-width row of view buttons across the top of the
 *     monitor (#app-main's first child), above the tab strip in either layout.
 *
 * Like project-mods.js this never imports context-views.js; app.js injects what it needs. And
 * the same re-entrancy rule holds: render() never applies the filter. applyFilter() ends in
 * onContextViewApplied → render(), so only the entry points that CHANGE what is filtered —
 * refresh(), selectView(), setMembership() — may ask for a filter pass.
 */

import { nsKey } from './storage-namespace.js';

export const ALL = 'all';

let views = [];       // every view of every registered repo — the server sends the lot
let loaded = false;   // until the first fetch lands, a stored selection is kept but not applied
let version = 0;      // bumped whenever `views` changes; keys the merge cache
let cb = {};          // callbacks injected by app.js

// --------------------------------------------------------------------- storage

// Which view a window is looking at, per project. sessionStorage, like the selected project:
// it is "where you are", so a second window keeps its own (docs/frontend.md).
const SELECT_KEY = nsKey('deepsteve-project-view');
// Expanded or collapsed. localStorage, like the rail's width: it is "how it looks", a
// browser-wide preference. Collapsed is the default.
const EXPANDED_KEY = nsKey('deepsteve-project-views-bar');
// Project agents (the long-lived agents a project owns — GitHub Webhooks' Work) hidden from
// the strip, per project. localStorage: "how it looks", like the bar's expanded state. A hidden
// agent's tab still holds its socket, so it stays reachable; this only filters the strip.
const AGENTS_HIDDEN_KEY = nsKey('deepsteve-project-agents-hidden');

// Additive views switched OFF, by slug. localStorage, like the bar's expanded state: "how it
// looks", the same in every window and every project. Absent means on.
const ADDITIVE_OFF_KEY = nsKey('deepsteve-project-views-off');

let selection = loadSelection();
let expanded = loadExpanded();
let agentsHidden = loadAgentsHidden();
let additiveOff = loadAdditiveOff();

function loadSelection() {
  try { return JSON.parse(sessionStorage.getItem(SELECT_KEY)) || {}; } catch { return {}; }
}
function saveSelection() {
  try { sessionStorage.setItem(SELECT_KEY, JSON.stringify(selection)); } catch { /* private mode */ }
}
function loadExpanded() {
  try { return localStorage.getItem(EXPANDED_KEY) === '1'; } catch { return false; }
}

function loadAdditiveOff() {
  try { return JSON.parse(localStorage.getItem(ADDITIVE_OFF_KEY)) || {}; } catch { return {}; }
}

/** Is the additive view `slug` switched on? */
export const isAdditiveOn = (slug) => !additiveOff[slug];

/**
 * Switch an additive view on or off. A footer filters nothing, so there is no filter pass: the
 * bar redraws, and app.js redraws the footer. A slot is an exception — its holder is kept in
 * every view only while the slot is on — and so is `hideAutonomous`, so either asks for a pass.
 */
export function setAdditive(slug, on) {
  if (on) delete additiveOff[slug];
  else additiveOff[slug] = true;
  try { localStorage.setItem(ADDITIVE_OFF_KEY, JSON.stringify(additiveOff)); } catch { /* private mode */ }
  if (views.some(v => v.slug === slug && (v.slot || v.hideAutonomous))) cb.applyFilter?.();
  render();
  cb.onViewsChanged?.();
}

function loadAgentsHidden() {
  try { return JSON.parse(localStorage.getItem(AGENTS_HIDDEN_KEY)) || {}; } catch { return {}; }
}

/** Is the project-agent kind filtered out of `ctx`'s strip? */
export const projectAgentsHidden = (ctx) => !!(ctx && agentsHidden[ctx.id]);

/** Show or hide `ctx`'s project agents. One filter pass, which ends in render(). */
export function setProjectAgentsHidden(ctx, hidden) {
  if (!ctx) return;
  if (hidden) agentsHidden[ctx.id] = true;
  else delete agentsHidden[ctx.id];
  try { localStorage.setItem(AGENTS_HIDDEN_KEY, JSON.stringify(agentsHidden)); } catch { /* private mode */ }
  cb.applyFilter?.();
  render();
}

/** `ctx`'s additive view that hides autonomous tabs, on or off, or null. */
export function autonomousHider(ctx) {
  if (!ctx || !loaded) return null;
  return viewsForContext(ctx).find(v => v.additive && v.hideAutonomous) || null;
}

/** Are `ctx`'s autonomous tabs out of its strip — a hider view, switched on? */
export function autonomousHidden(ctx) {
  if (suspended()) return false;
  const v = autonomousHider(ctx);
  return !!v && isAdditiveOn(v.slug);
}

export const isExpanded = () => expanded;

export function toggleExpanded(val = !expanded) {
  expanded = !!val;
  try { localStorage.setItem(EXPANDED_KEY, expanded ? '1' : '0'); } catch { /* private mode */ }
  render();
}

// --------------------------------------------------------------------- scoping

function inside(p, dir) {
  if (!p || !dir) return false;
  const base = String(dir).replace(/\/+$/, '');
  return p === base || p.startsWith(base + '/');
}

const suspended = () => !!cb.isSuspended?.();
const activeContext = () => cb.getActiveContext?.() || null;

let mergeCache = { key: null, list: [] };

/**
 * The views of one project (context): every view whose repo is one of the project's folders
 * (or holds one — a project registered as a subfolder still gets its repo's views), with
 * same-slug views from different repos merged into one. Name and icon come from the first by
 * the server's sort (order, then name); the rules are unioned, each keeping the repo root its
 * `paths` are relative to.
 */
export function viewsForContext(ctx) {
  if (!ctx || !Array.isArray(ctx.dirs)) return [];
  const key = `${version}|${ctx.id}|${ctx.dirs.join('\n')}`;
  if (mergeCache.key === key) return mergeCache.list;
  mergeCache = { key, list: mergeViews(views.filter(v => v.global || ctx.dirs.some(d => inside(v.project, d) || inside(d, v.project)))) };
  return mergeCache.list;
}

let globalCache = { version: -1, list: [] };

/** The DeepSteve-wide views alone, merged the same way — the footer's answer outside any project. */
function globalViews() {
  if (globalCache.version !== version) globalCache = { version, list: mergeViews(views.filter(v => v.global)) };
  return globalCache.list;
}

/**
 * Same-slug views → one. `ids` holds only the repo copies: those are what Rename and Delete
 * write, and a DeepSteve-wide view is edited as its file. The first footer, header and slot by
 * order win; name, icon and `additive` come from the first by order.
 */
function mergeViews(list) {
  const bySlug = new Map();
  for (const v of list) {
    const rules = (Array.isArray(v.match) ? v.match : []).map(r => ({ ...r, root: v.project }));
    const footer = Array.isArray(v.footer) ? v.footer : [];
    const header = Array.isArray(v.header) ? v.header : [];
    const cur = bySlug.get(v.slug);
    if (cur) {
      if (!v.global) cur.ids.push(v.id);
      cur.rules.push(...rules);
      cur.global = cur.global || !!v.global;
      if (!cur.footer.length) cur.footer = footer;
      if (!cur.header.length) cur.header = header;
      if (!cur.slot) cur.slot = v.slot || null;
      // Either copy asking for the launcher or the superview is enough to show it.
      cur.launcher = cur.launcher || !!v.launcher;
      cur.cards = cur.cards || !!v.cards;
      cur.tasks = cur.tasks || !!v.tasks;
      cur.hideAutonomous = cur.hideAutonomous || !!v.hideAutonomous;
    } else {
      bySlug.set(v.slug, { slug: v.slug, name: v.name, icon: v.icon || '', ids: v.global ? [] : [v.id], rules, global: !!v.global, footer, header, additive: !!v.additive, slot: v.slot || null, launcher: !!v.launcher, cards: !!v.cards, tasks: !!v.tasks, hideAutonomous: !!v.hideAutonomous });
    }
  }
  return [...bySlug.values()];
}

/** The views `ctx` can be looking at: all but the additive ones, which only stack. */
export const selectableViews = (ctx) => viewsForContext(ctx).filter(v => !v.additive);

/**
 * The slot `ctx` shows at the head of its strip — the role of the first additive view that has
 * one and is switched on — or null. Nothing while suspended or before the views have loaded.
 */
export function slotFor(ctx) {
  if (!ctx || !loaded || suspended()) return null;
  const v = viewsForContext(ctx).find(x => x.additive && x.slot && isAdditiveOn(x.slug));
  return v ? v.slot : null;
}

/** The view `ctx` is looking at when it asks for `flag`, else null. Nothing while suspended. */
function selectedWith(ctx, flag) {
  if (!ctx || !loaded || suspended()) return null;
  const slug = selectedSlug(ctx);
  if (slug === ALL) return null;
  return selectableViews(ctx).find(v => v.slug === slug && v[flag]) || null;
}

/** The selected view of `ctx` when it has a launcher (the button beside the +), else null. */
export const launcherFor = (ctx) => selectedWith(ctx, 'launcher');

/**
 * The selected view of `ctx` when it has a cards superview (view-cards.js), else null. Two repos
 * can disagree about one slug; the board wins, as it does in a single file.
 */
export function cardsFor(ctx) {
  const v = selectedWith(ctx, 'cards');
  return v && !v.tasks ? v : null;
}

/** The selected view of `ctx` when it has a task board (view-tasks.js), else null. */
export const tasksFor = (ctx) => selectedWith(ctx, 'tasks');

/** Does this tab hold `ctx`'s slot right now? Its marker names the project and the role. */
export const holdsSlot = (info, ctx) =>
  !!(info && info.slot && ctx && info.slot.contextId === ctx.id && info.slot.role === slotFor(ctx));

/** The slug a window is looking at in `ctx`: its stored choice if that view still exists, else All. */
export function selectedSlug(ctx) {
  if (!ctx) return ALL;
  const s = selection[ctx.id];
  if (!s || s === ALL || !loaded) return ALL;
  return selectableViews(ctx).some(v => v.slug === s) ? s : ALL;
}

function setSelection(ctx, slug) {
  if (!ctx) return;
  if (slug === ALL) delete selection[ctx.id];
  else selection[ctx.id] = slug;
  saveSelection();
}

// ------------------------------------------------------------------ membership

/**
 * A tab's cwd relative to a repo root, with a worktree's `.claude/worktrees/<name>/` prefix
 * stripped so a worktree counts as its repo. null when the cwd is not in that repo at all.
 */
export function repoRelative(cwd, root) {
  if (!cwd || !root) return null;
  const base = String(root).replace(/\/+$/, '');
  if (!inside(cwd, base)) return null;
  const rel = cwd === base ? '' : cwd.slice(base.length + 1);
  const wt = rel.match(/^\.claude\/worktrees\/[^/]+(?:\/(.*))?$/);
  return wt ? (wt[1] || '') : rel;
}

/**
 * Is this tab working in a worktree? A worktree session says so (`worktree`, its cwd being the
 * repo root); a tab opened inside one says so with its cwd.
 */
export const inWorktree = (info) => !!info.worktree || /\/\.claude\/worktrees\/[^/]+(\/|$)/.test(info.cwd || '');

/** One rule: EVERY field it states must match (any entry within a field). */
export function ruleMatches(rule, info) {
  if (typeof rule.worktree === 'boolean' && inWorktree(info) !== rule.worktree) return false;
  if (typeof rule.autonomous === 'boolean' && !!info.autonomous !== rule.autonomous) return false;
  if (rule.names) {
    const name = String(info.name || '').toLowerCase();
    if (!rule.names.some(n => name.includes(n))) return false;
  }
  if (rule.paths) {
    const rel = repoRelative(info.cwd, rule.root);
    if (rel === null) return false;
    if (!rule.paths.some(p => p === '' || rel === p || rel.startsWith(p + '/'))) return false;
  }
  if (rule.kinds) {
    if (!info.kind || !rule.kinds.includes(info.kind)) return false;
  }
  return true;
}

const rulesMatch = (view, info) => view.rules.some(r => ruleMatches(r, info));

/** Is this tab in this view? A filing wins either way; otherwise ANY rule decides. */
export function memberOf(info, view) {
  const filed = info?.views?.[view.slug];
  if (filed === true) return true;
  if (filed === false) return false;
  return rulesMatch(view, info || {});
}

/** Is tab `id` in `view` (one of viewsForContext()'s merged views)? */
export function isMember(id, view) {
  const info = cb.getTabInfo?.(id);
  return !!(info && view && memberOf(info, view));
}

/**
 * context-views' per-tab filter predicate (applyFilter ANDs it with the project match).
 * Visible when there is nothing to filter by — no project, the All view, a view list not yet
 * loaded — and for a tab that has no info yet (a restore placeholder), which is filtered once
 * it connects rather than flashing out and back.
 */
export function tabInView(id, ctx) {
  if (!ctx || suspended()) return true;
  const info = cb.getTabInfo?.(id);
  if (info && info.projectAgent && projectAgentsHidden(ctx)) return false;
  // A hider view switched on takes autonomous tabs out of every view, All included. Not left to
  // rules: a tab opened while a view is selected is FILED into it, and a filing beats the rules.
  if (info && info.autonomous && autonomousHidden(ctx)) return false;
  // The slot's holder has its place in every view, like the slot itself.
  if (holdsSlot(info, ctx)) return true;
  const slug = selectedSlug(ctx);
  if (slug === ALL) return true;
  if (!info) return true;
  const view = selectableViews(ctx).find(v => v.slug === slug);
  return view ? memberOf(info, view) : true;
}

/**
 * The footer for tab `id`: the first view with a `footer` that the tab is in, by the views' own
 * order — among the views of the projects holding the tab, else the DeepSteve-wide ones for a
 * tab in no project. Whichever view is selected: a footer follows the tab, not the selection.
 * An additive view that is switched off adds nothing. `{slug, name, fields}`, or null.
 */
export const footerFor = (id) => rowFor(id, 'footer');

/** The header for tab `id`, chosen by the same rules as its footer. */
export const headerFor = (id) => rowFor(id, 'header');

function rowFor(id, key) {
  if (!loaded) return null;
  const info = cb.getTabInfo?.(id);
  if (!info) return null;
  const lists = [...(cb.contextsForCwd?.(info.cwd) || []).map(viewsForContext), globalViews()];
  for (const list of lists) {
    for (const v of list) {
      if (!v[key].length || (v.additive && !isAdditiveOn(v.slug))) continue;
      if (memberOf(info, v)) return { slug: v.slug, name: v.name, fields: v[key] };
    }
  }
  return null;
}

/** The selected view's slug for last-tab memory, or '' for All (keeps the old per-project key). */
export function viewKey(ctx) {
  const slug = selectedSlug(ctx);
  return slug === ALL ? '' : slug;
}

/**
 * Make sure `id` is visible in `ctx`'s view before the filter runs — the view half of
 * revealTabContext(), which focusTab() uses so a tab you were just sent to is on screen.
 * Moves to the first view that holds the tab, else All. Returns the label of the view it
 * moved to (for the toast), or null when nothing changed. Never applies the filter itself.
 */
export function revealTabView(id, ctx) {
  if (!ctx || suspended()) return null;
  const info = cb.getTabInfo?.(id);
  // A hidden project agent you were just sent to comes back with the rest of them.
  let shown = null;
  if (info && info.projectAgent && projectAgentsHidden(ctx)) {
    delete agentsHidden[ctx.id];
    try { localStorage.setItem(AGENTS_HIDDEN_KEY, JSON.stringify(agentsHidden)); } catch { /* private mode */ }
    render();
    shown = 'project agents shown';
  }
  // Likewise a hidden autonomous tab: the hider view goes off, as its strip button would do it.
  if (info && info.autonomous && autonomousHidden(ctx)) {
    additiveOff[autonomousHider(ctx).slug] = true;
    try { localStorage.setItem(ADDITIVE_OFF_KEY, JSON.stringify(additiveOff)); } catch { /* private mode */ }
    render();
    shown = 'autonomous tabs shown';
  }
  const slug = selectedSlug(ctx);
  if (slug === ALL) return shown;
  if (!info || holdsSlot(info, ctx)) return shown;
  const list = selectableViews(ctx);
  const current = list.find(v => v.slug === slug);
  if (current && memberOf(info, current)) return shown;
  const next = list.find(v => memberOf(info, v));
  setSelection(ctx, next ? next.slug : ALL);
  render();
  return next ? next.name : 'All';
}

/**
 * The filing for a tab the user opens in this window: the selected view, if one is. Every
 * browser-initiated open (the + button, ⌘T, the issue picker, the empty state) passes this.
 */
export function activeJoins() {
  const ctx = activeContext();
  if (!ctx || suspended()) return undefined;
  const slug = selectedSlug(ctx);
  return slug === ALL ? undefined : { [slug]: true };
}

/**
 * The filing for a tab an AGENT opens. `view` is the spawn tool's argument, already cleaned
 * by the server: a slug files it there, "all" files it nowhere. Without one, the tab is filed
 * into every view its opener is in right now — by filing or by rule — so the charts an
 * analytics agent spawns land in Analytics beside it. Exclusions are not inherited, and nor
 * are additive views: they decorate a tab by its own rules, and a display tab filed into GitHub
 * because the agent that drew it was in a worktree would carry a footer about nothing.
 */
export function spawnJoins({ view, openerId } = {}) {
  if (view === ALL) return undefined;
  if (view) return { [view]: true };
  const info = openerId ? cb.getTabInfo?.(openerId) : null;
  if (!info) return undefined;
  const additive = new Set(views.filter(v => v.additive).map(v => v.slug));
  const out = {};
  for (const [slug, filed] of Object.entries(info.views || {})) if (filed === true && !additive.has(slug)) out[slug] = true;
  for (const ctx of cb.contextsForCwd?.(info.cwd) || []) {
    for (const v of selectableViews(ctx)) if (memberOf(info, v)) out[v.slug] = true;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The tab menu's "Views ▸" checklist: every view of the selected project, ticked when the tab
 * is in it. null (item omitted) when no project is selected — there is no view to file into.
 */
export function menuFor(id) {
  const ctx = activeContext();
  if (!ctx || suspended()) return null;
  const info = cb.getTabInfo?.(id);
  if (!info) return null;
  return viewsForContext(ctx).map(v => ({ slug: v.slug, name: v.name, icon: v.icon, on: memberOf(info, v) }));
}

/**
 * File a tab into (on) or out of (off) a view, writing the smallest map that says so: a tab
 * the rules already include needs no `true`, and only a rule-matched tab needs a `false`.
 */
export function setMembership(id, slug, on) {
  const info = cb.getTabInfo?.(id);
  if (!info || !slug || slug === ALL) return;
  const ctx = activeContext();
  const view = ctx ? viewsForContext(ctx).find(v => v.slug === slug) : null;
  const ruled = view ? rulesMatch(view, info) : false;
  const next = { ...(info.views || {}) };
  delete next[slug];
  if (on && !ruled) next[slug] = true;
  if (!on && ruled) next[slug] = false;
  cb.setTabViews?.(id, Object.keys(next).length ? next : undefined);
}

/** Look at a view (or "all"). One filter pass, which ends in render(). */
export function selectView(slug) {
  const ctx = activeContext();
  if (!ctx) return;
  setSelection(ctx, slug && slug !== ALL && selectableViews(ctx).some(v => v.slug === slug) ? slug : ALL);
  cb.applyFilter?.({ picked: true }); // a pick, like choosing a project: see context-views' applyFilter
  render();
}

// ------------------------------------------------------------------ server I/O

function setViews(list) {
  views = Array.isArray(list) ? list : [];
  loaded = true;
  version++;
}

export function refresh() {
  return fetch('/api/project-views')
    .then(r => r.json())
    .then(d => {
      setViews(d.views);
      // A selection whose view is gone (deleted, or the branch that had it checked out) is
      // dropped here, so the next view of that name starts from All rather than resurrecting it.
      const ctx = activeContext();
      if (ctx && selection[ctx.id] && !selectableViews(ctx).some(v => v.slug === selection[ctx.id])) {
        setSelection(ctx, ALL);
      }
      cb.applyFilter?.();
      render();
      cb.onViewsChanged?.();
    })
    .catch(() => {});
}

async function postJSON(url, method, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/**
 * "+ New view" — the manual mode. A view made here has no rules: it holds exactly the tabs
 * filed into it. The server picks which of the project's repos gets the file (the one the
 * relevant tab is in, else the first). `fileTabId` files that tab into the new view at once —
 * the tab menu's "New view…".
 */
export async function createView({ fileTabId = null } = {}) {
  const ctx = activeContext();
  if (!ctx) return null;
  const name = prompt('Name the new view (e.g. Marketing). It is saved in the project\'s repo.');
  if (!name || !name.trim()) return null;
  const cwd = (fileTabId ? cb.getTabInfo?.(fileTabId)?.cwd : cb.getActiveTabCwd?.()) || undefined;
  let data;
  try {
    data = await postJSON('/api/project-views', 'POST', { contextId: ctx.id, name: name.trim(), cwd });
  } catch (e) {
    alert(`Could not create the view: ${e.message}`);
    return null;
  }
  const v = data.view;
  // Merge it in now rather than waiting for the ping, so the filing below can see it.
  setViews([...views.filter(x => x.id !== v.id), v]);
  if (fileTabId) setMembership(fileTabId, v.slug, true);
  render();
  cb.showToast?.(`View "${v.name}" saved to ${data.path} — commit it to share it`);
  return v;
}

function renameView(view) {
  const name = prompt('Rename view', view.name);
  if (!name || !name.trim() || name.trim() === view.name) return;
  for (const id of view.ids) postJSON('/api/project-views/' + encodeURIComponent(id), 'PUT', { name: name.trim() }).catch(e => alert(e.message));
  // No local reconcile: the server pings 'project-mods' and refresh() redraws.
}

function deleteView(view) {
  if (!confirm(`Delete the view "${view.name}"? Its file is removed from the repo. Tabs in it are not closed.`)) return;
  for (const id of view.ids) postJSON('/api/project-views/' + encodeURIComponent(id), 'DELETE').catch(e => alert(e.message));
}

// ---------------------------------------------------------------------- render

let toggleEl = null;
let lastSig = null;

// The toggle's icon when the view has no emoji of its own: folder tabs over a pane. Inline SVG in
// currentColor, like every other .nav-btn icon (index.html), so themes recolour it the same way —
// and ascii-art.css swaps it for a character the same way.
const VIEWS_SVG = '<svg viewBox="0 0 16 16"><path d="M2 6V3.5h4.5V6M8 6V4.5h4V6" stroke="currentColor" fill="none" stroke-width="1.4" stroke-linejoin="round"/><rect x="1.5" y="6" width="13" height="7.5" rx="1.5" stroke="currentColor" fill="none" stroke-width="1.4"/></svg>';

function ensureToggle() {
  if (toggleEl && toggleEl.isConnected) return toggleEl;
  const wrapper = document.getElementById('tabs-list-wrapper');
  if (!wrapper) return null;
  toggleEl = document.createElement('button');
  toggleEl.id = 'views-toggle';
  toggleEl.className = 'views-toggle nav-btn hidden';
  toggleEl.tabIndex = -1;
  const icon = document.createElement('span');
  icon.className = 'btn-icon';
  icon.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.className = 'btn-label';
  const caret = document.createElement('span');
  caret.className = 'views-caret';
  caret.setAttribute('aria-hidden', 'true');
  toggleEl.append(icon, label, caret);
  toggleEl.addEventListener('click', () => toggleExpanded());
  wrapper.insertBefore(toggleEl, wrapper.firstChild);
  lastSig = null;
  return toggleEl;
}

function viewButton(view, active) {
  const btn = document.createElement('button');
  btn.className = 'view-tab' + (active ? ' active' : '');
  btn.setAttribute('role', 'tab');
  btn.setAttribute('aria-selected', active ? 'true' : 'false');
  btn.tabIndex = -1;
  btn.dataset.view = view ? view.slug : ALL;
  btn.title = view ? view.name : 'All tabs in this project';
  if (view?.icon) {
    const icon = document.createElement('span');
    icon.className = 'view-tab-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = view.icon;
    btn.appendChild(icon);
  }
  const label = document.createElement('span');
  label.className = 'view-tab-label';
  label.textContent = view ? view.name : 'All';
  btn.appendChild(label);
  btn.addEventListener('click', () => selectView(view ? view.slug : ALL));
  if (view) {
    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showViewMenu(e.clientX, e.clientY, view);
    });
  }
  return btn;
}

/**
 * An additive view's button: a push button, on or off, never the selection. Marked ●/○ rather
 * than shaped as a folder tab, because it does not open a view of the strip.
 */
function pushButton(view, first) {
  const on = isAdditiveOn(view.slug);
  const btn = document.createElement('button');
  btn.className = 'view-tab view-tab-push' + (on ? ' on' : '') + (first ? ' first' : '');
  btn.tabIndex = -1;
  btn.dataset.view = view.slug;
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.title = `${view.name} is ${on ? 'on' : 'off'}. `
    + (view.hideAutonomous ? 'While on, autonomous tabs are out of every view. ' : 'It adds to whichever view is selected and hides no tabs. ')
    + `Click to switch it ${on ? 'off' : 'on'}.`;
  const mark = document.createElement('span');
  mark.className = 'view-tab-mark';
  mark.setAttribute('aria-hidden', 'true');
  mark.textContent = on ? '●' : '○';
  btn.appendChild(mark);
  if (view.icon) {
    const icon = document.createElement('span');
    icon.className = 'view-tab-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = view.icon;
    btn.appendChild(icon);
  }
  const label = document.createElement('span');
  label.className = 'view-tab-label';
  label.textContent = view.name;
  btn.appendChild(label);
  btn.addEventListener('click', () => setAdditive(view.slug, !on));
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showViewMenu(e.clientX, e.clientY, view);
  });
  return btn;
}

/**
 * Redraw the toggle and the bar. DOM only, and cheap to call on every applyFilter pass:
 * a signature of everything drawn short-circuits a pass that would change nothing.
 */
export function render() {
  const toggle = ensureToggle();
  const bar = document.getElementById('views-bar');
  const appMain = document.getElementById('app-main');
  const ctx = activeContext();
  // Shown whenever a project is selected, views or not: in the manual mode the toggle is how
  // you get to "+ New view" for the project's first one.
  const show = !!ctx && !suspended();
  const list = show ? viewsForContext(ctx) : [];
  const slug = show ? selectedSlug(ctx) : ALL;
  const open = show && expanded;
  // The project-agents chip appears only for a project that has one (GitHub Webhooks' Work).
  const agentCount = show ? (cb.countProjectAgents?.(ctx) || 0) : 0;
  const agentsOff = projectAgentsHidden(ctx);
  // The autonomous hider and its count: nothing about it is drawn while the project has none.
  const autoView = show ? autonomousHider(ctx) : null;
  const autoCount = autoView ? (cb.countAutonomous?.(ctx) || 0) : 0;
  const autoOn = !!autoView && isAdditiveOn(autoView.slug);
  const sig = JSON.stringify([show, ctx?.id, slug, open, agentCount, agentsOff, autoView?.slug, autoCount, autoOn,
    list.map(v => [v.slug, v.name, v.icon, v.additive, v.additive && isAdditiveOn(v.slug), v.launcher, v.cards])]);
  if (sig === lastSig) return;
  lastSig = sig;

  renderLauncher(show ? launcherFor(ctx) : null);
  renderAutonomousToggle(autoCount > 0 ? autoView : null, ctx, autoCount, autoOn);

  const selectable = list.filter(v => !v.additive);
  const additive = list.filter(v => v.additive && !(v.hideAutonomous && autoCount === 0));
  const current = selectable.find(v => v.slug === slug) || null;
  if (toggle) {
    toggle.classList.toggle('hidden', !show);
    toggle.classList.toggle('active', open);
    toggle.classList.toggle('filtering', slug !== ALL);
    toggle.setAttribute('aria-pressed', open ? 'true' : 'false');
    const name = current ? current.name : 'All';
    toggle.title = `View: ${name} — ${open ? 'hide' : 'show'} the views`;
    toggle.setAttribute('aria-label', `View: ${name}`);
    const [icon, label, caret] = toggle.children;
    if (current?.icon) {
      icon.className = 'btn-icon is-text is-emoji';
      icon.textContent = current.icon;
    } else {
      icon.className = 'btn-icon';
      icon.innerHTML = VIEWS_SVG;
    }
    label.textContent = name;
    caret.textContent = open ? '▴' : '▾';  // ▴ / ▾
  }

  appMain?.classList.toggle('views-bar-open', open);
  if (!bar) return;
  bar.classList.toggle('hidden', !open);
  bar.replaceChildren();
  if (!open) return;
  bar.appendChild(viewButton(null, slug === ALL));
  for (const v of selectable) bar.appendChild(viewButton(v, v.slug === slug));
  additive.forEach((v, i) => bar.appendChild(pushButton(v, i === 0)));
  const add = document.createElement('button');
  add.className = 'view-tab view-tab-add';
  add.tabIndex = -1;
  add.title = 'Make a named view that shows only the tabs you pick for it';
  add.textContent = '+ New view';
  add.addEventListener('click', () => createView());
  bar.appendChild(add);
  if (agentCount > 0) {
    const chip = document.createElement('button');
    chip.className = 'view-tab view-tab-agents' + (agentsOff ? '' : ' active');
    chip.tabIndex = -1;
    chip.setAttribute('aria-pressed', agentsOff ? 'false' : 'true');
    chip.title = agentsOff
      ? `Show this project's long-lived agents (${agentCount}) in the tab strip`
      : `Hide this project's long-lived agents (${agentCount}) from the tab strip. They keep running.`;
    chip.textContent = `${agentsOff ? '○' : '●'} Project agents`;
    chip.addEventListener('click', () => setProjectAgentsHidden(ctx, !agentsOff));
    bar.appendChild(chip);
  }
}

// The plus #new-btn carries, for a launcher whose view has no emoji of its own.
const PLUS_SVG = '<svg viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9" stroke="currentColor" fill="none" stroke-width="1.6" stroke-linecap="round"/></svg>';

/**
 * #view-launch-btn, the button beside the + (index.html): shown only while a view with a
 * launcher is selected, labelled for it. The click is wired once, in init().
 */
function renderLauncher(view) {
  const btn = document.getElementById('view-launch-btn');
  if (!btn) return;
  btn.classList.toggle('hidden', !view);
  if (!view) return;
  const label = `New ${view.name} tab`;
  btn.dataset.view = view.slug;
  btn.title = label;
  btn.setAttribute('aria-label', label);
  const [icon, text] = btn.children;
  if (icon) {
    if (view.icon) {
      icon.className = 'btn-icon is-text is-emoji';
      icon.textContent = view.icon;
    } else {
      icon.className = 'btn-icon';
      icon.innerHTML = PLUS_SVG;
    }
  }
  if (text) text.textContent = label;
}

// The autonomous toggle's mark: a dotted circle, the hands-off tab it counts.
const AUTONOMOUS_GLYPH = '◌';
let autoToggleEl = null;

/**
 * #view-autonomous-tab: a tab-shaped button at the head of the strip, like the cards superview
 * (view-cards.js) — in #tabs-list-wrapper, outside #tabs-list, so no walk of the strip counts it.
 * It switches the hider view: pressed means switched off, the autonomous tabs in the strip.
 * Pressed is `.pressed`, never `.active`: TabManager.setActive() clears that off every `.tab`.
 */
function ensureAutonomousToggle() {
  if (autoToggleEl && autoToggleEl.isConnected) return autoToggleEl;
  const wrapper = document.getElementById('tabs-list-wrapper');
  const list = document.getElementById('tabs-list');
  if (!wrapper || !list) return null;
  autoToggleEl = document.createElement('div');
  autoToggleEl.id = 'view-autonomous-tab';
  autoToggleEl.className = 'tab view-autonomous-tab hidden';
  autoToggleEl.setAttribute('role', 'button');
  // .tab-icon shows only in the collapsed rail, where the label and glyph do not (styles.css).
  const icon = document.createElement('span');
  icon.className = 'tab-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = AUTONOMOUS_GLYPH;
  const glyph = document.createElement('span');
  glyph.className = 'view-autonomous-glyph';
  glyph.setAttribute('aria-hidden', 'true');
  glyph.textContent = AUTONOMOUS_GLYPH;
  const label = document.createElement('span');
  label.className = 'tab-label';
  label.textContent = 'Autonomous';
  const count = document.createElement('span');
  count.className = 'view-autonomous-count';
  autoToggleEl.append(icon, glyph, label, count);
  autoToggleEl.addEventListener('click', () => {
    const v = autonomousHider(activeContext());
    if (v) setAdditive(v.slug, !isAdditiveOn(v.slug));
  });
  // Ahead of the orchestrator's slot when tab-slot.js has drawn it, else of the first tab.
  const slot = document.getElementById('tab-slot');
  wrapper.insertBefore(autoToggleEl, slot && slot.parentNode === wrapper ? slot : list);
  return autoToggleEl;
}

function renderAutonomousToggle(view, ctx, count, hiding) {
  const el = view ? ensureAutonomousToggle() : autoToggleEl;
  if (!el) return;
  el.classList.toggle('hidden', !view);
  if (!view) return;
  const shown = !hiding;
  el.classList.toggle('pressed', shown);
  el.setAttribute('aria-pressed', shown ? 'true' : 'false');
  const n = `${count} autonomous tab${count === 1 ? '' : 's'}`;
  // The switch is the hider view's, so it holds in every project, not just this one.
  el.title = shown ? `Hide autonomous tabs, in every project (${n} in ${ctx.name})` : `Show autonomous tabs, in every project (${n} in ${ctx.name})`;
  el.children[3].textContent = String(count);
}

function onLaunchClick() {
  const view = launcherFor(activeContext());
  if (view) cb.launchInView?.(view.slug);
}

// ---------------------------------------------------------- view button menu
// The generic .context-menu classes, dismissed on mousedown like project-mods' menu (#546).

let viewMenu = null;
function hideViewMenu() {
  if (viewMenu) { viewMenu.remove(); viewMenu = null; }
  document.removeEventListener('mousedown', onViewMenuDocMouseDown, true);
  document.removeEventListener('keydown', onViewMenuKey, true);
}
function onViewMenuKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); hideViewMenu(); }
}
function onViewMenuDocMouseDown(e) {
  if (viewMenu && !viewMenu.contains(e.target)) hideViewMenu();
}

function showViewMenu(x, y, view) {
  hideViewMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu project-view-menu';
  const add = (label, onPick, color) => {
    const item = document.createElement('div');
    item.className = 'context-menu-item';
    item.textContent = label;
    if (color) item.style.color = color;
    item.onclick = () => { hideViewMenu(); onPick(); };
    menu.appendChild(item);
  };
  // A DeepSteve-wide view has no repo copy to write: it is edited as its file.
  if (view.ids.length) {
    add('Rename…', () => renameView(view));
    add('Delete…', () => deleteView(view), 'var(--ds-accent-red, #f85149)');
  }
  if (view.global) {
    const note = document.createElement('div');
    note.className = 'context-menu-item disabled';
    note.textContent = `DeepSteve-wide: edit ~/.deepsteve/views/${view.slug}.json`;
    menu.appendChild(note);
  }
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  document.body.appendChild(menu);
  viewMenu = menu;
  const r = menu.getBoundingClientRect();
  if (r.right > window.innerWidth) menu.style.left = Math.max(0, window.innerWidth - r.width - 8) + 'px';
  if (r.bottom > window.innerHeight) menu.style.top = Math.max(0, window.innerHeight - r.height - 8) + 'px';
  document.addEventListener('mousedown', onViewMenuDocMouseDown, true);
  document.addEventListener('keydown', onViewMenuKey, true);
}

// ------------------------------------------------------------------- lifecycle

export function init(callbacks) {
  cb = callbacks || {};
  document.getElementById('view-launch-btn')?.addEventListener('click', onLaunchClick);
  render();
  refresh();
}
