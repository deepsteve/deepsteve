/**
 * Super view — read an agent tab as prompt → answer, above Claude Code's own controls (⌘S).
 *
 * Your prompt, one folded line for the work, then the answer. It reads the transcript Claude Code
 * writes, the only record that exists outside its alternate screen (docs/terminal-engines.md). It
 * grew out of the History pane (#672, #704), and the file, the CSS classes and the shortcut id
 * still say history.
 *
 * IT COVERS THE CONVERSATION AND NOTHING ELSE. The bottom of the terminal stays on screen and keeps
 * the keyboard: the input box, messages waiting in the queue, menus, dialogs and the working line
 * are Claude Code's own, and none of them is in the transcript. input-area.js finds where they
 * start on every screen update, and the pane ends there. When it cannot find them (a settings
 * screen, a startup banner), or there is no conversation yet, the terminal shows as it is.
 *
 * IT IS A MODE OF A TAB, NOT A POPUP. Each agent tab is in Super view or it is not, and that
 * survives a reload. A new tab opens the way the agent tab you were last looking at is. The pane
 * mounts inside that session's `.terminal-container`, so it hides and comes back with its tab.
 *
 * IT OPENS AT THE BOTTOM and follows the conversation from there. Scroll up and it stays where you
 * put it, until you press Latest or send something.
 *
 * IT IS SET ON THE TERMINAL'S GRID. Every row has a mark in the terminal's first column and its
 * text from the third, which is where Claude Code puts them. Your prompts are in the terminal's own
 * font, so the last one and the input box under it read as one thing; the answers are prose.
 * alignToTerminal() measures the grid, and the stylesheet does the rest from --sv-* variables.
 *
 * UNDER THE CONVERSATION IS A BAR, above Claude Code's controls: what else the pane can show.
 * Its one button swaps the conversation for the session's decisions (decision tabs it asked,
 * and what was answered), and swaps it back.
 *
 * WHAT IS LOADED is one contiguous byte range of the file: the tail, extended backwards as you
 * scroll up (`?before=`) and forwards by a poll (`?after=`). Every render works out the whole range
 * again, which is what lets a tool_use find its tool_result and an answer find its prompt across a
 * page boundary. What it draws is reused by key (see node()), so text you have selected survives
 * the next poll.
 */

import { nsKey } from './storage-namespace.js';
import { register } from './shortcuts.js';
import { renderMarkdown } from './markdown-dom.js';
import { inputAreaTop, screenRows } from './input-area.js';

// { tabs: { sessionId: bool }, last: bool }, per browser tab. `last` is also kept in
// localStorage, so the first agent tab of a new window opens the way you left the last one.
const MODE_KEY = nsKey('deepsteve-super-view');

const POLL_MS = 1000;
const AT_BOTTOM_PX = 40;
const MIN_HEIGHT_PX = 90;      // a dialog that leaves less than this gets the whole screen
// A half-drawn frame can lose the input box for a moment. The pane gives up room at once, and
// takes it back or goes away only when the screen has said so for this long.
const SETTLE_MS = 180;
const MAX_AUTO_PAGES = 6;      // how far to look back by itself for the prompt being answered
const LONG_PROMPT_LINES = 14;
const LONG_PROMPT_CHARS = 1400;
// The decisions list is read again this long after the conversation last grew, and once more
// this long after a decision changed: the click is written to the conversation a moment later.
const DECISIONS_EVERY_MS = 5000;
const DECISIONS_RECHECK_MS = 2500;

// ⌘S, and ⌘H (#704) from when this was History. Claimed on EVERY tab, not only the ones
// with a transcript: the browser gives ⌘S to Save Page and macOS gives ⌘H to Hide, and
// Firefox skips those items only when the page called preventDefault. A press on a
// terminal tab is therefore a no-op rather than a save dialog or the whole browser
// vanishing. Strict modifiers keep Ctrl+S and Ctrl+H — flow control and backspace, to a
// terminal — reaching the PTY.
const matchesHistory = register({
  id: 'session-history',
  group: 'Terminal',
  description: 'Toggle Super view: each prompt and its final answers (agent tabs)',
  shortcut: ['Meta+s', 'Meta+h'],
});

let callbacks = {};
// sessionId -> pane. More than one can be open at a time, because a pane hides
// with its tab instead of closing.
const panes = new Map();

// ---------------------------------------------------------------- pure helpers
//
// Exported for test/unit/session-history-client.test.js. The join and the
// grouping are the two things that go silently wrong (a tool line with no output,
// a turn split into three bubbles, an answer hung off the wrong prompt) and none
// of them is visible in a screenshot.

/** tool_use_id -> the tool_result entry that answers it. */
export function indexToolResults(entries) {
  const byId = new Map();
  for (const e of entries || []) {
    if (e.kind === 'tool_result' && e.toolUseId) byId.set(e.toolUseId, e);
  }
  return byId;
}

/**
 * Drop the tool_result entries that are already shown inside a tool line.
 *
 * A tool call and its answer are two records, in two different turns -- the call
 * is the assistant's, the result is recorded as the USER's -- joined only by
 * tool_use_id. Rendered flat, every Bash call produces a second "you said" block
 * containing its own output, which is both wrong and twice the rows. A result
 * survives only when its call is NOT in view, which happens at the edge of the
 * loaded range and is exactly when it is worth showing on its own.
 */
export function foldToolResults(entries) {
  const claimed = new Set();
  for (const e of entries || []) {
    if (e.kind === 'tool_use' && e.toolUseId) claimed.add(e.toolUseId);
  }
  return (entries || []).filter((e) => !(e.kind === 'tool_result' && claimed.has(e.toolUseId)));
}

/**
 * One assistant TURN arrives as several records -- thinking, then prose, then a
 * tool call -- sharing `message.id`. Group by that, and by uuid for everything
 * else, so the pane draws one speaker block instead of three loose bubbles.
 */
export function groupEntries(entries) {
  const groups = [];
  for (const e of entries || []) {
    const key = e.groupId || e.uuid || `${e.offset}:${e.seq}`;
    const last = groups[groups.length - 1];
    if (last && last.key === key && last.role === e.role) last.entries.push(e);
    else groups.push({ key, role: e.role, entries: [e] });
  }
  return groups;
}

/** Something a person typed: the head of an exchange. */
export function isPromptEntry(e) {
  return !!e && e.role === 'user' && e.kind === 'text' && !e.meta;
}

/**
 * A final answer: assistant text that ended its turn. Text whose stopReason is
 * `tool_use` is narration written just before a tool call, and belongs to the work.
 */
export function isAnswerEntry(e) {
  return !!e && e.role === 'assistant' && e.kind === 'text' && !e.meta && e.stopReason === 'end_turn';
}

/**
 * Loaded entries -> exchanges: a prompt, then its work and its answers
 * interleaved in file order.
 *
 * Interleaved, not "all the work, then all the answers": in the transcripts
 * measured for #704, 32 of ~35 prompts with several answers did work BETWEEN
 * them (auto mode, a background task waking the agent), and hoisting that work
 * above the first answer would put it in the wrong place.
 *
 * Runs over everything loaded, unfiltered. Entries ahead of the first
 * prompt become an exchange with `prompt: null`: at the edge of the loaded range
 * the prompt is simply further back, and its answers must not vanish with it.
 *
 * @returns {Array<{key, prompt, answered, items: Array<{type:'work', key, entries, stats}|{type:'answer', entry}>}>}
 */
export function groupByPrompt(entries) {
  const exchanges = [];
  let cur = null;
  let work = null;
  // When the prompt or answer the open work follows was written.
  let since = null;

  const endWork = (until) => {
    if (work) work.stats = workStats(work.entries, since, until);
    work = null;
  };

  for (const e of entries || []) {
    if (isPromptEntry(e)) {
      endWork(null);
      cur = { key: keyOf(e), prompt: e, items: [], answered: false };
      exchanges.push(cur);
      since = e.ts || null;
      continue;
    }
    if (!cur) {
      cur = { key: `lead:${keyOf(e)}`, prompt: null, items: [], answered: false };
      exchanges.push(cur);
    }
    if (isAnswerEntry(e)) {
      endWork(e.ts || null);
      cur.items.push({ type: 'answer', entry: e });
      cur.answered = true;
      since = e.ts || null;
      continue;
    }
    if (!work) {
      work = { type: 'work', key: keyOf(e), entries: [], stats: null };
      cur.items.push(work);
    }
    work.entries.push(e);
  }
  endWork(null);
  return exchanges;
}

/**
 * What one stretch of work amounts to. Counts skip meta records, which the pane
 * hides by default; the duration runs from the step the work follows to the
 * answer it produced, or to its own last record when nothing followed.
 */
function workStats(entries, since, until) {
  let toolCalls = 0, notes = 0, thinking = 0, nonMeta = 0;
  let first = null, last = null;
  for (const e of entries) {
    if (e.ts) { if (!first) first = e.ts; last = e.ts; }
    if (e.meta) continue;
    nonMeta++;
    if (e.kind === 'tool_use') toolCalls++;
    else if (e.kind === 'thinking') thinking++;
    else if (e.kind === 'text' && e.role === 'assistant') notes++;
  }
  const start = Date.parse(since || first);
  const end = Date.parse(until || last);
  return { toolCalls, notes, thinking, nonMeta, durationMs: end > start ? end - start : 0 };
}

/** "12 tool calls · 3 notes · 4m" — what a folded work line says. */
export function formatWorkSummary(stats) {
  const s = stats || {};
  const bits = [];
  if (s.toolCalls) bits.push(plural(s.toolCalls, 'tool call'));
  if (s.notes) bits.push(plural(s.notes, 'note'));
  if (!bits.length) bits.push(s.thinking ? 'thinking' : 'notices');
  const took = formatDuration(s.durationMs);
  if (took) bits.push(took);
  return bits.join(' · ');
}

function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

function formatDuration(ms) {
  const sec = Math.floor((ms || 0) / 1000);
  if (sec < 1) return '';
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

/** The arguments that say what a tool call did, most telling first. */
const SUMMARY_KEYS = ['command', 'file_path', 'path', 'pattern', 'query', 'description', 'url', 'skill'];

/** A one-line summary of a tool call: the argument worth seeing at a glance. */
export function toolSummary(entry) {
  let input = entry.input;
  try { input = JSON.parse(entry.input); } catch { /* clipped mid-JSON, or already a string */ }
  if (input && typeof input === 'object') {
    const key = SUMMARY_KEYS.find((k) => input[k]);
    if (key) return String(input[key]);
    return Object.keys(input).map((k) => `${k}: ${typeof input[k] === 'string' ? input[k] : JSON.stringify(input[k])}`).join(', ');
  }
  if (typeof input !== 'string') return '';
  // Clipped JSON does not parse, and the argument worth seeing is usually ahead of the cut.
  for (const key of SUMMARY_KEYS) {
    const found = clippedField(input, key);
    if (found) return found;
  }
  const first = /^\{\s*"([^"\\]+)"/.exec(input);
  const value = first ? clippedField(input, first[1]) : '';
  return value ? `${first[1]}: ${value}` : input;
}

/** A string field's value, read out of JSON that was cut off before it closed. */
function clippedField(json, key) {
  const name = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const found = new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(json);
  if (!found) return '';
  try { return JSON.parse(`"${found[1]}"`); } catch { return found[1]; }
}

/**
 * A tool call's arguments as lines to read, not the JSON they were sent as. A value that runs
 * over several lines starts on a line of its own.
 */
export function toolInputText(entry) {
  let input = null;
  try { input = JSON.parse(entry.input); } catch { /* clipped mid-JSON: show what there is */ }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return typeof entry.input === 'string' ? entry.input : '';
  return Object.keys(input).map((key) => {
    const value = typeof input[key] === 'string' ? input[key] : JSON.stringify(input[key]);
    return value.includes('\n') ? `${key}:\n${value}` : `${key}: ${value}`;
  }).join('\n');
}

/** A path inside the session's folder, without the folder in front of it. */
export function withinFolder(text, folder) {
  const root = folder ? `${String(folder).replace(/\/+$/, '')}/` : '';
  return root.length > 1 && text.startsWith(root) ? text.slice(root.length) : text;
}

/** Why a decision has no answer under it, or '' when it has one. */
export function decisionStatusText(d) {
  if (!d || d.status === 'answered') return '';
  if (d.waiting) return 'Waiting for your answer';
  return d.status === 'closed' ? 'Closed without an answer' : 'No answer recorded';
}

/** "9:12 AM" for today, "Dec 28, 9:12 AM" for any other day. */
export function formatWhen(ts, now = Date.now()) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

/** "+124 KB" for a clipped field, or '' when nothing was cut. */
export function truncationNote(entry) {
  if (!entry || !entry.truncated) return '';
  const shown = (entry.text || entry.output || entry.input || '').length;
  const hidden = Math.max(0, (entry.fullBytes || 0) - shown);
  if (!hidden) return '';
  if (hidden < 1024) return `+${hidden} B`;
  if (hidden < 1024 * 1024) return `+${Math.round(hidden / 1024)} KB`;
  return `+${(hidden / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------- the mode

const windowStore = () => { try { return globalThis.sessionStorage || null; } catch { return null; } };
const sharedStore = () => { try { return globalThis.localStorage || null; } catch { return null; } };

function readJson(store, key) {
  try { return JSON.parse(store.getItem(key)) || {}; } catch { return {}; }
}
function writeJson(store, key, value) {
  try { store.setItem(key, JSON.stringify(value)); } catch { /* private mode or quota: it lasts until a reload */ }
}

function readModes() {
  const m = readJson(windowStore(), MODE_KEY);
  const last = typeof m.last === 'boolean' ? m.last : readJson(sharedStore(), MODE_KEY).last === true;
  return { tabs: m.tabs && typeof m.tabs === 'object' ? m.tabs : {}, last };
}

function saveModes(m) {
  writeJson(windowStore(), MODE_KEY, m);
  writeJson(sharedStore(), MODE_KEY, { last: m.last });
}

function setMode(id, on) {
  const m = readModes();
  m.tabs[id] = on;
  m.last = on;
  saveModes(m);
}

const adopted = new Set();

/**
 * An agent tab arrived in this window. One we know (a reload, a reconnect) comes back the way it
 * was; a new one opens the way the agent tab you were last looking at is.
 */
export function adopt(sessionId) {
  if (adopted.has(sessionId)) return;
  adopted.add(sessionId);
  const m = readModes();
  if (typeof m.tabs[sessionId] !== 'boolean') {
    m.tabs[sessionId] = m.last;
    saveModes(m);
  }
  if (m.tabs[sessionId]) open(sessionId);
}

/** The user switched to this tab. */
export function shown(sessionId) {
  const m = readModes();
  const mode = m.tabs[sessionId];
  if (typeof mode === 'boolean' && mode !== m.last) { m.last = mode; saveModes(m); }
  refresh(sessionId);
}

/** This tab came into view, or the server said something new about what its agent is doing. */
export function refresh(sessionId) {
  const p = panes.get(sessionId);
  if (!p) return;
  scheduleLayout(p);
  poll(p);
}

// ----------------------------------------------------------------------- data

async function fetchPage(sessionId, params) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`/api/shells/${encodeURIComponent(sessionId)}/transcript${qs ? '?' + qs : ''}`);
  if (!res.ok) {
    // 409 means the file was replaced under a cursor we minted. Not an error the
    // reader can act on — reload from the tail.
    if (res.status === 409) return { rewound: true };
    throw new Error(`Could not read the conversation (HTTP ${res.status})`);
  }
  return res.json();
}

/** Replace the loaded range with the tail of the file. */
async function loadTail(p) {
  if (p.loading) return;
  p.loading = true;
  try {
    const data = await fetchPage(p.id, {});
    if (panes.get(p.id) !== p) return;
    applyMeta(p, data);
    p.entries = data.entries || [];
    p.nodes.clear();
    p.rows.clear();
    p.backCursor = data.cursor ? data.cursor.before : null;
    p.hasOlder = !!(data.cursor && data.cursor.hasMore);
    p.fwdCursor = data.file ? data.file.size : 0;
    p.loaded = true;
    p.follow = true;
    p.autoPages = 0;
  } catch {
    // The next poll tries again.
  } finally {
    p.loading = false;
    if (panes.get(p.id) === p) { render(p); fillBack(p); }
  }
}

/** Reach back for the prompt that is being answered, and for enough to fill the pane. */
function fillBack(p) {
  const short = p.body.clientHeight && p.body.scrollHeight <= p.body.clientHeight;
  if (!p.hasOlder || p.autoPages >= MAX_AUTO_PAGES || (p.entries.some(isPromptEntry) && !short)) return;
  p.autoPages++;
  loadOlder(p);
}

/**
 * Carry over the fields that describe the transcript rather than a page of it.
 * Returns true when the id rotated: a fork, a /clear or a plan-mode exit makes Claude
 * Code start a NEW transcript, and a byte cursor into the old file means nothing in it.
 */
function applyMeta(p, data) {
  const rotated = !!(p.claudeSessionId && data.claudeSessionId && p.claudeSessionId !== data.claudeSessionId);
  if (rotated) p.open.clear();
  p.claudeSessionId = data.claudeSessionId || null;
  return rotated;
}

async function loadOlder(p) {
  if (p.loading || !p.hasOlder || p.backCursor == null) return;
  p.loading = true;
  let reload = false;
  try {
    const data = await fetchPage(p.id, { before: p.backCursor });
    if (panes.get(p.id) !== p) return;
    if (data.rewound || applyMeta(p, data)) { reload = true; return; }
    p.entries = (data.entries || []).concat(p.entries);
    p.backCursor = data.cursor ? data.cursor.before : null;
    // hasMore, never entries.length: a window can be entirely bookkeeping and
    // legitimately yield zero entries while there is still history behind it.
    p.hasOlder = !!(data.cursor && data.cursor.hasMore);
  } catch {
    p.hasOlder = false;   // stop the scroll handler from retrying forever
  } finally {
    p.loading = false;
    if (panes.get(p.id) === p) { if (reload) loadTail(p); else { render(p); fillBack(p); } }
  }
}

async function loadNewer(p) {
  if (p.loading || p.fwdCursor == null) return;
  p.loading = true;
  let reload = false;
  let changed = false;
  try {
    const data = await fetchPage(p.id, { after: p.fwdCursor });
    if (panes.get(p.id) !== p) return;
    if (data.rewound || applyMeta(p, data)) { reload = true; return; }
    const fresh = data.entries || [];
    if (fresh.length) p.entries = p.entries.concat(fresh);
    changed = fresh.length > 0;
    if (changed) p.decisionsStale = true;
    // You sent something: that is where you are looking now.
    if (fresh.some(isPromptEntry)) p.follow = true;
    // A tab nobody has prompted has no file yet, and its answer carries no cursor. Keep ours,
    // or the view never notices the first prompt.
    if (data.cursor && data.cursor.after != null) p.fwdCursor = data.cursor.after;
  } catch {
    // A failed tail poll is not worth surfacing; the next tick retries.
  } finally {
    p.loading = false;
    // An unanswered prompt is explained once it has been idle for a while, so it is redrawn too.
    if (panes.get(p.id) === p) { if (reload) loadTail(p); else if (changed || p.unanswered) render(p); }
  }
}

/**
 * What this session asked in decision tabs, and what was answered. The server reads it out of
 * the conversation (mods/display-tab/decision-history.js), so it is all of them, not only the
 * ones whose page still exists. A 404 is the Display Tabs mod switched off, or a session that
 * has gone: either way there is nothing to list.
 */
async function loadDecisions(p) {
  if (p.decisionsBusy) { p.decisionsStale = true; return; }
  p.decisionsBusy = true;
  p.decisionsStale = false;
  p.decisionsAt = Date.now();
  try {
    const res = await fetch(`/api/decision-tabs/session/${encodeURIComponent(p.id)}`);
    const data = res.ok ? await res.json() : {};
    if (panes.get(p.id) !== p) return;
    p.decisions = Array.isArray(data.decisions) ? data.decisions : [];
  } catch {
    p.decisionsStale = true;   // the next poll tries again
  } finally {
    p.decisionsBusy = false;
    if (panes.get(p.id) === p) paintDecisions(p);
  }
}

/** A decision was asked, answered or closed somewhere, or a closed page came or went. */
export function decisionsChanged() {
  for (const p of panes.values()) {
    p.decisionsStale = true;
    p.decisionsRecheck = Date.now() + DECISIONS_RECHECK_MS;
    if (isShown(p)) loadDecisions(p);
  }
}

// ----------------------------------------------------------------- open/close

/** Is this tab in Super view? */
export function isOpen(sessionId) { return panes.has(sessionId); }

/** Is the pane on screen right now, over this tab's conversation? */
export function isCovering(sessionId) {
  const p = panes.get(sessionId);
  return !!p && !p.el.hidden;
}

export function toggle(sessionId) {
  const on = !panes.has(sessionId);
  setMode(sessionId, on);
  if (on) open(sessionId); else remove(sessionId);
  callbacks.focusTerminal?.(sessionId);
}

/**
 * Toggle the active tab, if it is a tab that can have a Super view. Only Claude Code
 * writes a transcript, so on any other tab this does nothing — the tab's ⧗ glyph is
 * absent there for the same reason.
 */
export function toggleActive() {
  const id = callbacks.getActiveSessionId?.();
  const session = id ? callbacks.getSession?.(id) : null;
  if (session && session.agentType === 'claude') toggle(id);
}

function open(sessionId) {
  const session = callbacks.getSession?.(sessionId);
  if (panes.has(sessionId) || !session || !session.container) return;

  const p = {
    id: sessionId, container: session.container, term: session.term,
    entries: [], backCursor: null, fwdCursor: null, hasOlder: false,
    loading: false, loaded: false, claudeSessionId: null, autoPages: 0, unanswered: false,
    follow: true, scrollTop: 0,
    // How tall the pane is, and the height it is waiting to change to. See setHeight().
    height: null, wantHeight: null, heightTimer: null, frame: 0,
    // The terminal grid the pane was last aligned to. See alignToTerminal().
    grid: '',
    // key -> { sig, el }: what is drawn, reused until its signature changes. And entry key ->
    // the element that stands for it, which is what the scroll anchor goes by.
    nodes: new Map(), rows: new Map(),
    // Keys of the work lines, tool outputs and long prompts the reader opened.
    open: new Set(),
    // The session's decisions, and whether the pane is showing them in place of the conversation.
    decisions: [], showDecisions: false, decisionsFollow: true,
    decisionsBusy: false, decisionsStale: true, decisionsAt: 0, decisionsRecheck: 0,
    cleanup: [],
  };
  panes.set(sessionId, p);
  build(p);
  scheduleLayout(p);
  const timer = setInterval(() => poll(p), POLL_MS);
  p.cleanup.push(() => clearInterval(timer));
  loadTail(p);
}

/** A session left this window: forget it. */
export function discard(sessionId) {
  remove(sessionId);
  adopted.delete(sessionId);
  const m = readModes();
  if (sessionId in m.tabs) { delete m.tabs[sessionId]; saveModes(m); }
}

function remove(sessionId) {
  const p = panes.get(sessionId);
  if (!p) return;
  panes.delete(sessionId);
  clearTimeout(p.heightTimer);
  for (const undo of p.cleanup) undo();
  p.el.remove();
}

function isShown(p) {
  return document.visibilityState !== 'hidden' && callbacks.getActiveSessionId?.() === p.id;
}

function poll(p) {
  if (panes.get(p.id) !== p || !isShown(p)) return;
  if (p.loaded) loadNewer(p); else loadTail(p);
  const now = Date.now();
  const recheck = p.decisionsRecheck && now >= p.decisionsRecheck;
  if (recheck) p.decisionsRecheck = 0;
  if (recheck || (p.decisionsStale && now - p.decisionsAt >= DECISIONS_EVERY_MS)) loadDecisions(p);
}

// --------------------------------------------------------------------- layout

/** Measure once per frame, however many chunks of output arrive in it. */
function scheduleLayout(p) {
  if (p.frame) return;
  p.frame = requestAnimationFrame(() => {
    p.frame = 0;
    if (panes.get(p.id) === p && isShown(p)) setHeight(p, measure(p));
  });
}

/** How far down the pane may reach: to the first row of Claude Code's controls. 0 for not at all. */
function measure(p) {
  const screen = p.term?.element?.querySelector('.xterm-screen');
  const box = p.container.getBoundingClientRect();
  if (!screen || !box.height) return p.height || 0;   // hidden: nothing to measure yet
  const rows = screen.getBoundingClientRect();
  alignToTerminal(p, rows, box);
  let row = null;
  try { row = inputAreaTop(screenRows(p.term)); } catch { /* a terminal being torn down */ }
  if (row === null) return 0;
  const height = Math.round(rows.top - box.top + (row * rows.height) / p.term.rows);
  return height < MIN_HEIGHT_PX ? 0 : height;
}

/**
 * Give the stylesheet the terminal's grid: where its first column is, how big a cell is, how far
 * its last column is from the right edge, and the font it is drawn in. The pane's marks, prompts
 * and times sit on it (--sv-* in styles.css).
 */
function alignToTerminal(p, rows, box) {
  const { cols, rows: lines, options = {} } = p.term;
  if (!cols || !lines || !rows.width) return;
  const cell = rows.width / cols;
  const left = rows.left - box.left;
  // Claude Code right-aligns its token count two cells short of the last column. So do the times.
  const edge = Math.max(0, box.right - rows.right) + cell * 2;
  const grid = [left, cell, rows.height / lines, edge, options.fontSize, options.fontFamily]
    .map((v) => (typeof v === 'number' ? v.toFixed(2) : v || '')).join('|');
  if (grid === p.grid) return;
  p.grid = grid;
  const style = p.el.style;
  style.setProperty('--sv-left', `${left.toFixed(2)}px`);
  style.setProperty('--sv-cell', `${cell.toFixed(2)}px`);
  style.setProperty('--sv-row', `${(rows.height / lines).toFixed(2)}px`);
  style.setProperty('--sv-edge', `${edge.toFixed(2)}px`);
  if (options.fontSize) style.setProperty('--sv-mono-size', `${options.fontSize}px`);
  if (options.fontFamily) style.setProperty('--sv-mono', options.fontFamily);
}

function setHeight(p, height) {
  if (p.wantHeight === height) return;
  p.wantHeight = height;
  clearTimeout(p.heightTimer);
  const first = p.height === null;
  const givesRoom = height > 0 && height < p.height;
  if (first || givesRoom || height === p.height) applyHeight(p);
  else p.heightTimer = setTimeout(() => applyHeight(p), SETTLE_MS);
}

function applyHeight(p) {
  p.height = p.wantHeight;
  p.el.style.height = `${p.height}px`;
  paintVisibility(p);
  // What moved the controls (a prompt was sent, a turn ended) usually wrote to the file too.
  poll(p);
}

function paintVisibility(p) {
  p.el.hidden = !p.height || !p.drawn;
}

// -------------------------------------------------------------------- keyboard

function onKeyDown(e) {
  // Claimed on a tab that has no pane at all, too.
  if (matchesHistory(e)) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) toggleActive();
    return;
  }

  // The terminal has the keyboard. The pane takes only the keys that would otherwise scroll the
  // conversation it covers.
  const id = callbacks.getActiveSessionId?.();
  if (!id || !isCovering(id)) return;
  const p = panes.get(id);
  const at = document.activeElement;
  // Not from a button, which Space presses, nor from anything else that has focus of its own.
  const elsewhere = at && at !== document.body && !p.term.element?.contains(at);
  if (elsewhere || e.metaKey && e.key.toLowerCase() !== 'v' || e.ctrlKey || e.altKey) return;
  if ((e.key === 'PageUp' || e.key === 'PageDown') && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    const list = p.showDecisions ? p.decisionsBody : p.body;
    list.scrollBy({ top: (e.key === 'PageUp' ? -0.9 : 0.9) * list.clientHeight });
    return;
  }
  // Selecting text leaves the keyboard nowhere. Moving focus during the keydown is enough for
  // the character, or the paste, to land in the terminal.
  if (e.key.length === 1 && (!at || at === document.body)) callbacks.focusTerminal?.(id);
}

/**
 * Claim ⌘S and ⌘H inside a same-origin iframe (a mod, a project mod, a display tab).
 *
 * A keystroke in an iframe never reaches the listener init() puts on the top
 * document, so without this ⌘S opens a save dialog, and ⌘H hides the browser, whenever an
 * App or a display tab has focus. The claim only prevents the default, so an App with a
 * ⌘S of its own (Steveonardo saves its canvas) still gets the key.
 * Called on every `load`, beside wrapRealmFetch, because a reloaded page is a new
 * realm with no listener on it.
 */
export function claimHistoryKey(win) {
  try { win.addEventListener('keydown', preventHistoryKey, true); } catch { /* gone, or not same-origin */ }
}

function preventHistoryKey(e) {
  if (matchesHistory(e)) e.preventDefault();
}

function keyOf(e) { return `${e.offset}:${e.seq}`; }

// ---------------------------------------------------------------------- build

function h(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function button(className, text, title, onClick) {
  const b = h('button', className, text);
  b.type = 'button';
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

/**
 * What sits in the terminal's first column: ❯ for you. The stylesheet draws the others: a dot
 * for an answer, and + or − for a line that opens, from its button's aria-expanded.
 */
function mark(text) {
  const el = h('span', 'sess-hist-mark', text);
  el.setAttribute('aria-hidden', 'true');
  return el;
}

function build(p) {
  const el = p.el = h('div', 'sess-hist');
  el.hidden = true;
  p.body = h('div', 'sess-hist-body');
  p.column = h('div', 'sess-hist-column');
  p.body.append(p.column);
  p.body.addEventListener('scroll', () => onScroll(p));
  p.latest = button('sess-hist-latest', 'Latest', 'Go to the end', () => { p.follow = true; settle(p); });
  p.latest.hidden = true;
  // The decisions list takes the conversation's place while its button in the bar is pressed.
  p.decisionsBody = h('div', 'sess-hist-body sess-hist-decisions');
  p.decisionsBody.hidden = true;
  p.decisionsColumn = h('div', 'sess-hist-column');
  p.decisionsBody.append(p.decisionsColumn);
  p.decisionsBody.addEventListener('scroll', () => {
    const { scrollTop, scrollHeight, clientHeight } = p.decisionsBody;
    if (clientHeight) p.decisionsFollow = scrollHeight - scrollTop - clientHeight < AT_BOTTOM_PX;
  });
  p.bar = h('div', 'sess-hist-bar');
  p.decisionsButton = button('sess-hist-tool', '', '', () => showDecisions(p, !p.showDecisions));
  p.decisionsCount = h('span', 'sess-hist-count');
  p.decisionsButton.append(h('span', '', 'Decisions'), p.decisionsCount);
  p.bar.append(p.decisionsButton);
  el.append(p.body, p.decisionsBody, p.bar, p.latest);
  paintDecisions(p);
  // A click in the tab focuses the terminal (terminal.js), which would drop a selection made here.
  el.addEventListener('click', (e) => {
    const sel = document.getSelection();
    if (sel && !sel.isCollapsed && el.contains(sel.anchorNode) && !e.target.closest('a')) e.preventDefault();
  });
  p.container.appendChild(el);

  // Hiding the tab throws the scroll position away in some browsers, and nothing drawn while it is
  // hidden can be measured. So the position is put back whenever the body gets a size.
  const sizer = new ResizeObserver(() => {
    if (!p.body.clientHeight) return;
    if (!p.follow) p.body.scrollTop = p.scrollTop;
    settle(p);
    fillBack(p);
  });
  sizer.observe(p.body);
  // The newest decision is at the end, and stays in view when the pane gives up room to it.
  const ender = new ResizeObserver(() => settleDecisions(p));
  ender.observe(p.decisionsBody);
  const mover = new ResizeObserver(() => scheduleLayout(p));
  mover.observe(p.container);
  p.cleanup.push(() => { sizer.disconnect(); ender.disconnect(); mover.disconnect(); });
  for (const on of [p.term?.onWriteParsed, p.term?.onResize]) {
    const sub = on?.(() => scheduleLayout(p));
    if (sub) p.cleanup.push(() => sub.dispose());
  }
}

// --------------------------------------------------------------------- scroll

function settle(p) {
  if (!p.body.clientHeight) return;
  if (p.follow) {
    p.body.scrollTop = p.body.scrollHeight;
    p.scrollTop = p.body.scrollTop;
  }
  p.latest.hidden = p.follow || p.showDecisions;
}

function onScroll(p) {
  const { scrollTop, scrollHeight, clientHeight } = p.body;
  if (!clientHeight) return;
  p.scrollTop = scrollTop;
  p.follow = scrollHeight - scrollTop - clientHeight < AT_BOTTOM_PX;
  p.latest.hidden = p.follow || p.showDecisions;
  if (scrollTop < 200 && p.hasOlder) loadOlder(p);
}

// --------------------------------------------------------------------- render

/** The element for `key`, rebuilt only when `sig` changes. */
function node(p, key, sig, make) {
  const have = p.nodes.get(key);
  if (have && have.sig === sig) return have.el;
  const el = make();
  p.nodes.set(key, { sig, el });
  return el;
}

/** Make `wanted` the children of `parent`, leaving the ones already in place untouched. */
function reconcile(parent, wanted) {
  wanted.forEach((el, i) => {
    if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] || null);
  });
  while (parent.children.length > wanted.length) parent.lastElementChild.remove();
}

function render(p) {
  // Hold whatever is under the top of the viewport, so an older page does not push the text
  // being read down the screen.
  const keep = p.follow ? null : topVisible(p);
  const keepOffset = keep ? keep.offsetTop - p.body.scrollTop : 0;

  // The index is built over everything loaded, so a call and its result meet across a page boundary.
  const results = indexToolResults(p.entries);
  const exchanges = groupByPrompt(p.entries);
  const wanted = exchanges.map((x, i) => renderExchange(p, x, results, exchanges[i + 1])).filter(Boolean);
  p.drawn = wanted.length > 0;
  if (p.hasOlder) wanted.unshift(node(p, 'older', '', () => button('sess-hist-more', 'Show older', '', () => loadOlder(p))));
  const last = exchanges[exchanges.length - 1];
  p.unanswered = !!(last && last.prompt && !last.answered);

  reconcile(p.column, wanted);
  paintVisibility(p);
  if (keep && keep.isConnected && p.body.clientHeight) {
    const top = keep.offsetTop - keepOffset;
    if (Math.abs(top - p.body.scrollTop) > 1) p.body.scrollTop = top;
  }
  settle(p);
}

/** The element at the top of the viewport. */
function topVisible(p) {
  const top = p.body.scrollTop;
  let best = null;
  for (const el of p.rows.values()) {
    if (!el.isConnected || el.offsetTop + el.offsetHeight <= top) continue;
    if (!best || el.offsetTop < best.offsetTop) best = el;
  }
  return best;
}

/** Why a prompt has no answer under it, or '' when there is nothing to explain. */
function unansweredText(p, x, next) {
  if (!x.prompt || x.answered) return '';
  // A message sent while it was working is answered together with the one before it.
  if (next) return next.prompt && next.prompt.midTurn ? '' : 'Ended without an answer';
  const { waiting, asking } = callbacks.getStatus?.(p.id) || {};
  // The prompt is recorded a moment before the screen reads busy.
  const settled = waiting && !asking && Date.now() - Date.parse(x.prompt.ts || 0) > 10000;
  return settled ? 'Ended without an answer' : '';
}

/** A line that is neither yours nor the agent's: why something is missing. */
function marker(text) {
  const el = h('div', 'sess-hist-row sess-hist-marker');
  el.append(mark(''), h('span', '', text));
  return el;
}

/**
 * One exchange: the prompt, then its work lines and answers in file order. Null
 * when nothing in it is worth showing (all of it bookkeeping), so it draws nothing
 * rather than an empty block.
 */
function renderExchange(p, x, results, next) {
  const parts = [];
  if (x.prompt) parts.push(renderPrompt(p, x.prompt));
  for (const item of x.items) {
    const el = item.type === 'answer' ? renderAnswer(p, item.entry) : renderWork(p, item, results);
    if (el) parts.push(el);
  }
  if (!parts.length) return null;
  if (!x.prompt && p.hasOlder) {
    // The loaded range starts mid-exchange. Its prompt is on an older page, and
    // the next load older re-attaches everything below to it.
    parts.unshift(node(p, `lead:${x.key}`, '', () => marker('The prompt for this is further back')));
  }
  const why = unansweredText(p, x, next);
  if (why) parts.push(node(p, `why:${x.key}`, why, () => marker(why)));

  const el = node(p, `exchange:${x.key}`, '', () => h('div', 'sess-hist-exchange'));
  reconcile(el, parts);
  return el;
}

function renderPrompt(p, e) {
  const key = keyOf(e);
  const openKey = `prompt:${key}`;
  const long = e.text.length > LONG_PROMPT_CHARS || e.text.split('\n').length > LONG_PROMPT_LINES;
  const isOpen = p.open.has(openKey);
  return node(p, openKey, String(isOpen), () => {
    const el = h('div', 'sess-hist-row sess-hist-prompt');
    const said = h('div', 'sess-hist-said');
    said.append(h('div', 'sess-hist-prompt-text', e.text));
    if (long) {
      if (!isOpen) el.classList.add('is-clamped');
      said.append(button('sess-hist-link', isOpen ? 'Show less' : 'Show all', '', () => {
        if (isOpen) p.open.delete(openKey); else p.open.add(openKey);
        render(p);
      }));
    }
    const cut = truncationNote(e);
    if (cut && (isOpen || !long)) said.append(h('div', 'sess-hist-cut', `${cut} not shown`));
    el.append(mark('❯'), said);
    const when = e.ts ? formatWhen(e.ts) : '';
    if (when) {
      const time = h('time', 'sess-hist-when', when);
      time.dateTime = e.ts;
      el.append(time);
      el.title = when;   // a narrow tab has no room for the time itself
    }
    p.rows.set(key, el);
    return el;
  });
}

function renderAnswer(p, e) {
  const key = keyOf(e);
  return node(p, `answer:${key}`, '', () => {
    const el = h('div', 'sess-hist-row sess-hist-answer');
    const said = h('div', 'sess-hist-said');
    said.append(renderMarkdown(e.text));
    const cut = truncationNote(e);
    if (cut) said.append(h('div', 'sess-hist-cut', `${cut} not shown`));
    el.append(mark(''), said);
    if (e.ts) el.title = formatWhen(e.ts);
    p.rows.set(key, el);
    return el;
  });
}

/** A folded line summarising a stretch of work; opened, the detailed rows. */
function renderWork(p, work, results) {
  const visible = work.entries.filter((e) => !e.meta);
  if (!visible.length) return null;
  const openKey = `work:${work.key}`;
  const isOpen = p.open.has(openKey);
  const summary = formatWorkSummary(work.stats);
  const answered = visible.filter((e) => e.kind === 'tool_use' && results.has(e.toolUseId)).length;
  const sig = [isOpen, work.entries.length, answered, summary].join('|');
  return node(p, openKey, sig, () => {
    const el = h('div', 'sess-hist-work');
    const line = button('sess-hist-foldline', '', '', () => {
      if (isOpen) p.open.delete(openKey); else p.open.add(openKey);
      render(p);
    });
    line.setAttribute('aria-expanded', String(isOpen));
    line.append(mark(''), h('span', 'sess-hist-summary', summary));
    el.append(line);

    if (!isOpen) {
      // Folded entries still have a position. Point each at this line, so the
      // viewport anchor works inside the work too.
      for (const e of work.entries) p.rows.set(keyOf(e), line);
      return el;
    }
    const inner = h('div', 'sess-hist-work-body');
    for (const group of groupEntries(foldToolResults(visible))) {
      for (const e of group.entries) inner.append(renderEntry(p, e, results));
    }
    el.append(inner);
    return el;
  });
}

function renderEntry(p, e, results) {
  const row = h('div', `sess-hist-step kind-${e.kind}`);
  const key = keyOf(e);
  p.rows.set(key, row);

  if (e.kind === 'text') {
    const text = h('div', 'sess-hist-text', e.text || '');
    const cut = truncationNote(e);
    if (cut) text.append(h('span', 'sess-hist-cut', ` ${cut} not shown`));
    row.append(text);
  } else if (e.kind === 'thinking') {
    row.append(disclosure(p, key, { name: 'Thinking', summary: plural(wordCount(e.text), 'word'), prose: true }, [{ text: e.text }], e));
  } else if (e.kind === 'tool_use') {
    const result = results.get(e.toolUseId);
    const failed = !!(result && result.isError);
    const folder = callbacks.getSession?.(p.id)?.cwd;
    const parts = [{ text: toolInputText(e), className: 'is-input' }];
    if (result) parts.push({ text: result.output, className: failed ? 'is-failed' : '' });
    row.append(disclosure(p, key, { name: e.name, summary: withinFolder(toolSummary(e), folder), flag: failed ? 'failed' : '' },
      parts, result && result.truncated ? result : e));
  } else if (e.kind === 'tool_result') {
    // Only reached when the tool_use it answers is outside the loaded range;
    // otherwise it is folded into the tool line above.
    row.append(disclosure(p, key, { name: 'Result', flag: e.isError ? 'failed' : '' },
      [{ text: e.output, className: e.isError ? 'is-failed' : '' }], e));
  } else if (e.kind === 'image') {
    row.append(oneLine(`${e.mediaType}, ${formatBytes(e.fullBytes)}, not shown`));
  } else if (e.kind === 'oversize') {
    row.append(oneLine(`One record of ${formatBytes(e.fullBytes)} was too large to read`));
  } else if (e.kind === 'system') {
    row.append(oneLine(`${e.subtype || 'system'}${e.text ? ': ' + firstLine(e.text) : ''}`));
  } else {
    row.append(disclosure(p, key, { name: e.name || e.kind }, [{ text: e.text || '' }], e));
  }
  return row;
}

/**
 * A one-line summary that opens to its detail on click, and stays open across rebuilds.
 * `parts` are the blocks of the detail, in order: what went in, then what came back.
 */
function disclosure(p, key, { name, summary = '', flag = '', prose = false }, parts, entry) {
  const el = h('div', 'sess-hist-fold');
  const detail = h('div', prose ? 'sess-hist-detail is-prose' : 'sess-hist-detail');
  for (const part of parts) {
    if (part.text) detail.append(h('pre', `sess-hist-io ${part.className || ''}`.trim(), part.text));
  }
  const cut = truncationNote(entry);
  if (cut) detail.append(h('div', 'sess-hist-cut', `${cut} not shown`));
  detail.hidden = !p.open.has(key);

  const line = button('sess-hist-foldline', '', '', () => {
    detail.hidden = !detail.hidden;
    line.setAttribute('aria-expanded', String(!detail.hidden));
    if (detail.hidden) p.open.delete(key); else p.open.add(key);
  });
  line.setAttribute('aria-expanded', String(!detail.hidden));
  line.append(mark(''), h('span', 'sess-hist-name', name));
  // Said in words as well as in red: a theme can make its red the colour of everything else.
  if (flag) line.append(h('span', 'sess-hist-flag', flag));
  line.append(h('span', 'sess-hist-summary', summary));
  el.append(line, detail);
  return el;
}

function oneLine(text) {
  return h('div', 'sess-hist-oneline', text);
}

// ------------------------------------------------------------------- decisions

/** Show the session's decisions where the conversation is, or put the conversation back. */
function showDecisions(p, on) {
  p.showDecisions = on;
  p.body.hidden = on;
  p.decisionsBody.hidden = !on;
  paintDecisions(p);
  if (on) {
    p.decisionsFollow = true;   // the newest is at the end
    settleDecisions(p);
    loadDecisions(p);
  } else {
    settle(p);
  }
  callbacks.focusTerminal?.(p.id);
}

function settleDecisions(p) {
  if (p.decisionsFollow && p.decisionsBody.clientHeight) p.decisionsBody.scrollTop = p.decisionsBody.scrollHeight;
}

/** The bar's button, and the list when it is the one showing. */
function paintDecisions(p) {
  const n = p.decisions.length;
  p.decisionsButton.setAttribute('aria-pressed', String(p.showDecisions));
  p.decisionsButton.title = p.showDecisions ? 'Show the conversation' : 'Show decisions';
  // Only the number goes at none. The button stays, so the list is always somewhere to look.
  p.decisionsCount.textContent = n ? String(n) : '';
  p.latest.hidden = p.follow || p.showDecisions;
  if (!p.showDecisions) return;
  const wanted = p.decisions.map((d) => renderDecision(p, d));
  if (!n) wanted.push(node(p, 'decisions:none', '', () => marker('No decisions asked in this conversation')));
  reconcile(p.decisionsColumn, wanted);
  settleDecisions(p);
}

/**
 * One decision, in the conversation's own terms: the agent's question under its dot, with the
 * buttons it offered, then what you chose on the band your prompts get.
 */
function renderDecision(p, d) {
  const key = `decision:${d.key}`;
  const noteKey = `${key}:note`;
  const note = d.note || '';
  const long = note.length > LONG_PROMPT_CHARS || note.split('\n').length > LONG_PROMPT_LINES;
  const isOpen = p.open.has(noteKey);
  const page = callbacks.decisionPage?.(d.tabId) || '';
  const why = decisionStatusText(d);
  const sig = [d.name, d.prompt, d.buttons.join('\u0001'), d.status, why, d.choice, note.length, (d.state || '').length, d.answeredAt, page, isOpen].join('|');
  return node(p, key, sig, () => {
    const el = h('div', 'sess-hist-exchange sess-hist-decision');

    const asked = h('div', 'sess-hist-row sess-hist-answer');
    const said = h('div', 'sess-hist-said');
    said.append(h('div', 'sess-hist-asked', d.name));
    if (d.prompt && d.prompt !== d.name) said.append(h('div', 'sess-hist-asked-prompt', d.prompt));
    const options = h('div', 'sess-hist-options');
    for (const label of d.buttons) {
      const option = h('span', 'sess-hist-option', label);
      if (d.status === 'answered' && label === d.choice) option.classList.add('is-chosen');
      options.append(option);
    }
    said.append(options);
    const where = decisionPageLine(p, d, page);
    if (where) said.append(where);
    asked.append(mark(''), said);
    if (d.askedAt) asked.title = `Asked ${formatWhen(d.askedAt)}`;
    el.append(asked);

    if (why) {
      el.append(marker(why));
      return el;
    }
    const chose = h('div', 'sess-hist-row sess-hist-prompt');
    const mine = h('div', 'sess-hist-said');
    mine.append(h('div', 'sess-hist-prompt-text', d.choice || ''));
    if (note) {
      mine.append(h('div', 'sess-hist-note', note));
      if (long) {
        if (!isOpen) chose.classList.add('is-clamped');
        mine.append(button('sess-hist-link', isOpen ? 'Show less' : 'Show all', '', () => {
          if (isOpen) p.open.delete(noteKey); else p.open.add(noteKey);
          paintDecisions(p);
        }));
      }
    }
    chose.append(mark('❯'), mine);
    const when = d.answeredAt ? formatWhen(d.answeredAt) : '';
    if (when) {
      const time = h('time', 'sess-hist-when', when);
      time.dateTime = new Date(d.answeredAt).toISOString();
      chose.append(time);
      chose.title = when;
    }
    el.append(chose);
    // Picks made in the page travel with the click, apart from the note.
    if (d.state) el.append(disclosure(p, `${key}:state`, { name: '', summary: 'What the page held when you answered' }, [{ text: d.state }], null));
    return el;
  });
}

/**
 * A way to the decision's page, while there is one: a tab in this window, or a page on the
 * closed stack, which keeps the newest 20 for a week. One drawn under the terminal is already
 * on screen, and one that is gone has only what the conversation kept, which is the rest of
 * the row.
 */
function decisionPageLine(p, d, page) {
  const text = page === 'tab' ? 'Go to the page' : page === 'closed' ? 'Reopen the page' : '';
  if (!text) return null;
  const line = h('div', 'sess-hist-page');
  line.append(button('sess-hist-link', text, '', () => callbacks.openDecisionPage?.(d.tabId)));
  return line;
}

// ------------------------------------------------------------------ formatting

function wordCount(s) { return s ? s.trim().split(/\s+/).length : 0; }
function firstLine(s) { return String(s || '').split('\n')[0].slice(0, 120); }

export function formatBytes(n) {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// ----------------------------------------------------------------------- init

export function init(cbs) {
  callbacks = cbs || {};
  document.addEventListener('keydown', onKeyDown, true);
}
