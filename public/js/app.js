/**
 * Main application entry point
 */

import { initClientLog, clientLog, wrapRealmFetch } from './client-log.js';
import { initWsTrace } from './ws-trace.js';
// Before anything initializes: wrap fetch + install global error handlers so
// failures are beaconed to the server log. (Imports are hoisted, so this runs
// after module-scope code but before every init call and fetch below —
// 2026-07-15: hours of silent fetch failures were invisible in every log.)
initClientLog();
// Arms the pagehide sweep that reports sockets abandoned mid-handshake (#674). Must run
// before the first socket is asked for, which is initLiveReload() far below.
initWsTrace();

import { fetchJSON, authMessage } from './api.js';
import { onAuthLost, isAuthLost, forcePageReload, AUTH_RELOADING } from './auth-heal.js';
import { SessionStore } from './session-store.js';
import { SessionStores, getTabSessions } from './session-stores.js';
import { WindowManager } from './window-manager.js';
import { TabManager, getDefaultTabName, initTabArrows, refreshTabArrows } from './tab-manager.js';
import { pageTitle } from './page-title.js';
import { createTerminal, setupTerminalIO, fitTerminal, resizeTerminal, observeTerminalResize, measureTerminalSize, updateTerminalTheme, installTerminalWheelGuard } from './terminal.js';
import { createWebSocket } from './ws-client.js';
import { createConnectionTracker } from './connection-status.js';
import { formatElapsed, relativeTime } from './elapsed.js';
import { showDirectoryPicker } from './dir-picker.js';
import { recentDirItem, sessionRow } from './menu-rows.js';
import { showSessionRestoreModal } from './session-restore-modal.js';
import { LayoutManager } from './layout-manager.js';
import { initLiveReload } from './live-reload.js';
import { ModManager } from './mod-manager.js';
import { initFileDrop } from './file-drop.js';
import { init as initCmdHoldMode, setEnabled as setCmdHoldModeEnabled, setHoldMs as setCmdHoldModeHoldMs } from './cmd-tab-switch.js';
import { init as initCommandPalette, setEnabled as setCommandPaletteEnabled, setShortcut as setCommandPaletteShortcut } from './command-palette.js';
import { init as initShortcutsHelp, setEnabled as setShortcutsHelpEnabled, setShortcut as setShortcutsHelpShortcut, open as openShortcutsHelp } from './shortcuts-help.js';
import { init as initScheduledHistory, open as openScheduledHistory, refresh as refreshScheduledHistory } from './scheduled-history.js';
import { init as initTimecardPresence, setEnabled as setTimecardPresenceEnabled } from './timecard-presence.js';
import { init as initProgressBar, start as progressStart, done as progressDone } from './progress-bar.js';
import { tabAwayTarget } from './tab-away.js';
import { init as initHashCommands, beforeSend as hashCommandsBeforeSend, setWaitingForInput as setHashCommandsWaiting, setEnabled as setHashCommandsEnabled, setMacros, problemWithMacro, dismiss as dismissHashCommands } from './hash-commands.js';
import { runMacro, resultText } from './macros.js';
import { showMacroAsk, dismissMacroAsk } from './macro-dialog.js';
import { init as initOverviewMode, setEnabled as setOverviewModeEnabled, setShortcut as setOverviewModeShortcut, setDefaultLayout as setOverviewDefaultLayout, toggle as toggleOverviewMode, isOverviewActive, getLayout as getOverviewLayout, updateFocus as updateOverviewFocus, onTabsReordered as onOverviewTabsReordered, syncToContext as syncOverviewToContext, tiledIds as overviewTiledIds, refreshLabels as refreshOverviewLabels, setOn as setOverviewOn, isOnFor as isOverviewOnFor, preferredLayout as overviewPreferredLayout, isEnabled as isOverviewEnabled } from './overview-mode.js';
import { init as initTerminalSearch, attachSearchAddon, closeIfOpen as closeTerminalSearch } from './terminal-search.js';
import * as SessionHistory from './session-history.js';
import { init as initContextViews, refreshProjectAgentRows, paintLayoutButtons, setEnabled as setContextViewsEnabled, applyFilter as refreshContextFilter, requestNewTabInContext, resolveContextRepo, newTabCwd, chooseContextDir, setContexts as applyServerContexts, setActiveContext as setActiveContextFromPanel, getActiveContextId, getActiveContextInfo, orderRecentDirsByContext, activeContextIsEmpty, noteActiveTab, revealTabContext, showToast, setRailSuppressed, setRailQuiet, paintProjectRows, paintNewMarks as paintRailNewMarks, contextsForCwd } from './context-views.js';
import * as ProjectMods from './project-mods.js';
import * as ProjectViews from './project-views.js';
import * as ViewFooter from './view-footer.js';
import * as ViewHeader from './view-header.js';
import * as TabSlot from './tab-slot.js';
import * as ViewCards from './view-cards.js';
import * as ViewTasks from './view-tasks.js';
import * as ProjectLayout from './project-layout.js';
import * as DesktopApps from './desktop-apps.js';
import { createOneLiners } from './one-liners.js';
import * as DecisionMode from './decision-mode.js';
import * as InlineDecisions from './inline-decisions.js';
import * as Onboarding from './onboarding.js';
import { nsKey } from './storage-namespace.js';
import { formatShortcut } from './shortcuts.js';
import { init as initWakeWatch } from './wake-watch.js';
import { openNewWindow, isFreshRequest } from './new-window.js';
import { init as initTimelapse, setEnabled as setTimelapseEnabled, setIntervalMinutes as setTimelapseInterval } from './timelapse.js';
import { createPipelineEditor } from './pipeline-editor.js';
import { mountClaudeLoginsSettings } from './claude-logins.js';
import { frameLines } from './composer-caret.js';

// Configuration
let maxIssueTitleLength = 25;

function truncateTitle(title) {
  if (title.length <= maxIssueTitleLength) return title;
  return title.slice(0, maxIssueTitleLength) + '…';
}

// Active sessions in memory
const sessions = new Map();
let activeId = null;

// What each overview tile's bar says: the tab's one-liner (one-liners.js), the words the task
// board titles its cards with. Asked about as tabs are tiled and every 5s while the grid is up,
// so the Summary Claude Code writes during the first reply lands without leaving the grid.
const TILE_LABEL_POLL_MS = 5000;
const tileLabels = createOneLiners({ onChange: () => refreshOverviewLabels() });

// Cached automations for the new-tab dropdown (refreshed on load + modal close)
let cachedAutomations = [];
function refreshAutomationsCache() {
  fetchJSON('/api/automations').then(data => {
    cachedAutomations = data.automations || [];
    refreshAutomationsDropdown();
  }).catch(() => {});
}

let _automationsDropdownInited = false;
function refreshAutomationsDropdown() {
  const dropdown = document.getElementById('automations-dropdown');
  const menu = document.getElementById('automations-menu');
  if (!dropdown || !menu) return;

  if (!_automationsDropdownInited) {
    _automationsDropdownInited = true;
    document.addEventListener('click', () => {
      document.getElementById('automations-menu')?.classList.remove('open');
    });
  }

  if (cachedAutomations.length === 0) {
    dropdown.style.display = 'none';
    return;
  }

  dropdown.style.display = 'flex';

  // Clone-replace button to clear old event listeners
  const oldBtn = document.getElementById('automations-btn');
  const btn = oldBtn.cloneNode(true);
  oldBtn.replaceWith(btn);

  // Build menu items
  let html = '';
  for (const auto of cachedAutomations) {
    const icon = auto.icon || '\u26A1';
    html += `<div class="dropdown-item clickable" data-automation-id="${escapeHtml(String(auto.id))}">${escapeHtml(`${icon} ${auto.name}`)}</div>`;
  }
  html += '<div style="height:1px;background:var(--ds-border);margin:4px 0;"></div>';
  html += '<div class="dropdown-item clickable" data-action="manage">Manage Automations\u2026</div>';
  menu.innerHTML = html;

  // Handle item clicks
  menu.querySelectorAll('.dropdown-item').forEach(item => {
    item.addEventListener('click', async () => {
      menu.classList.remove('open');
      const automationId = item.dataset.automationId;
      if (automationId) {
        try {
          await fetch('/api/start-automation', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ automationId, windowId: getWindowId() }),
          });
        } catch (err) {
          console.error('Failed to start automation:', err);
        }
      } else if (item.dataset.action === 'manage') {
        document.getElementById('mods-btn')?.click();
      }
    });
  });

  // Toggle dropdown
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.classList.toggle('open');
  });
}

// Dedup set for browser-eval/console requests (each tab processes once)
const processedBrowserRequests = new Set();

/**
 * Persist the active tab ID in sessionStorage so it survives page refresh.
 */
const ActiveTab = {
  KEY: nsKey('deepsteve-active-tab'),
  get() { return sessionStorage.getItem(this.KEY); },
  set(id) { sessionStorage.setItem(this.KEY, id); },
  clear() { sessionStorage.removeItem(this.KEY); }
};

/**
 * The remembered Autopilot choice for new issue sessions (#651). This used to be a
 * per-BROWSER localStorage flag, which meant only the picker checkbox could read it —
 * an issue started by MCP `start_issue`, a skill or an autonomous agent always came up
 * with Autopilot off. It is now the server setting `issueAutopilot`, and this is only a
 * cache of the last value the server announced, so the picker can paint its checkbox
 * synchronously. `applySettings()` is the sole writer, exactly as with the per-session
 * `autopilot` value: the browser renders what the server said, it never decides.
 */
let issueAutopilotDefault = false;

/**
 * Persist the picker checkbox as that preference. POST /api/settings only touches keys
 * present in the body, and its broadcast is what updates `issueAutopilotDefault` here
 * and in every other window — so nothing is written locally.
 */
function saveIssueAutopilotDefault(next) {
  fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ issueAutopilot: !!next }),
  }).catch(() => { /* the checkbox already shows the choice; the next open re-seeds */ });
}

// Prevent accidental browser navigation (back/forward)
window.addEventListener('popstate', (e) => {
  // Push state back to prevent navigation
  history.pushState(null, '', location.href);
});
// Initialize history state
history.pushState(null, '', location.href);

// Warn before leaving page with active sessions
window.addEventListener('beforeunload', (e) => {
  if (window.__deepsteveReloadPending) return; // Skip prompt during server restart reload
  const hasActiveSessions = [...sessions.values()].some(s => s.type !== 'mod-tab' && s.type !== 'display-tab' && !s.waitingForInput);
  if (hasActiveSessions) {
    e.preventDefault();
    e.returnValue = '';
    return '';
  }
});

// Notification infrastructure
let notifPermission = 'Notification' in window ? Notification.permission : 'denied';
const notifCooldown = new Map();
const activeNotifications = new Map();
const COOLDOWN_MS = 10000;

// Request notification permission on first click
document.addEventListener('click', () => {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().then(p => notifPermission = p);
  }
}, { once: true });

// Register service worker for PWA
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js');
}

// The notifyOnlyWhenAsking setting: with it on, a session that merely finished its
// turn stays quiet and only a dialog notifies.
let notifyOnlyWhenAsking = false;

// What a notification says, from what the daemon saw on the session's screen
// (docs/sessions.md#asking). A dialog is a question you have to answer; an empty
// composer is a turn that finished.
function notificationText(name, asking) {
  if (asking && asking.kind === 'permission') {
    return { title: `"${name}" needs permission`, body: asking.text || 'A permission dialog is waiting' };
  }
  if (asking) return { title: `"${name}" is asking`, body: asking.text || 'A question is waiting for your answer' };
  return { title: `"${name}" finished`, body: 'Waiting for input' };
}

function showNotification(id, name, asking = null) {
  if (notifPermission !== 'granted') return;
  if (notifyOnlyWhenAsking && !asking) return;
  if (activeId === id && document.hasFocus()) return;
  // Cooled down per QUESTION, not per session: a turn that finishes and then, seconds
  // later, asks something has two things to say, and the second is the one that matters.
  const key = `${id}|${asking ? asking.fp : ''}`;
  const now = Date.now();
  if (now - (notifCooldown.get(key) || 0) < COOLDOWN_MS) return;
  for (const [k, t] of notifCooldown) if (now - t >= COOLDOWN_MS) notifCooldown.delete(k);
  notifCooldown.set(key, now);

  const { title, body } = notificationText(name, asking);
  // One notification per session (the tag), so a question replaces the "finished" it
  // followed; renotify makes that replacement alert again instead of swapping silently.
  const notif = new Notification(title, { body, tag: id, renotify: !!asking });
  notif.onclose = () => activeNotifications.delete(id);
  activeNotifications.set(id, notif);
}

function clearNotification(id) {
  const notif = activeNotifications.get(id);
  if (notif) {
    notif.close();
    activeNotifications.delete(id);
  }
}

function clearAllNotifications() {
  for (const [id, notif] of activeNotifications) {
    notif.close();
  }
  activeNotifications.clear();
}

/**
 * Apply a theme by injecting/updating a <style> tag with the given CSS.
 * Pass empty string to revert to default (built-in CSS variables).
 */
function applyTheme(css) {
  let style = document.getElementById('ds-theme');
  if (!css) {
    if (style) style.remove();
  } else {
    if (!style) {
      style = document.createElement('style');
      style.id = 'ds-theme';
      document.head.appendChild(style);
    }
    style.textContent = css;
  }
  // Update all existing terminal backgrounds to match the new --ds-bg-primary
  for (const [, session] of sessions) {
    updateTerminalTheme(session.term);
  }
}

async function requestMacro(method, name, body, done) {
  try {
    const res = await fetch(`/api/macros/${encodeURIComponent(name)}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    showToast(res.ok ? done : `#${name}: ${data.error || `HTTP ${res.status}`}`);
  } catch {
    showToast(`Could not reach the server, so #${name} was not changed`);
  }
}

// A macro's `say(text)`. Throws what went wrong, for runMacro's toast.
async function sayToSession(id, text) {
  if (!id) throw new Error('There is no tab to say it to');
  const res = await fetch(`/api/shells/${encodeURIComponent(id)}/say`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (res.ok) return;
  const data = await res.json().catch(() => ({}));
  throw new Error(data.error || `HTTP ${res.status}`);
}

// An agent's run_macro, sent to this window alone. Its `say` goes to that agent's tab.
async function runMacroForAgent({ runId, macro, arg, sessionId, requester }) {
  showToast(`${requester || 'An agent'} ran #${macro.name}`);
  let body;
  try {
    body = { result: resultText(await runMacro(macro, { arg, say: (text) => sayToSession(sessionId, text) })) };
  } catch (e) {
    console.error(`Macro #${macro.name} failed:`, e);
    body = { error: String(e?.message || e) };
  }
  fetch(`/api/macro-runs/${encodeURIComponent(runId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => {});
}

function applySettings(settings) {
  // Which mods are on, and whose backend runs while off (docs/mods.md#backends).
  ModManager.handleModSettings(settings);
  if (settings.maxIssueTitleLength !== undefined) {
    maxIssueTitleLength = settings.maxIssueTitleLength;
  }
  if (settings.issueAutopilot !== undefined) {
    issueAutopilotDefault = !!settings.issueAutopilot;
  }
  if (settings.cmdTabSwitch !== undefined) {
    setCmdHoldModeEnabled(settings.cmdTabSwitch);
  }
  if (settings.cmdTabSwitchHoldMs !== undefined) {
    setCmdHoldModeHoldMs(settings.cmdTabSwitchHoldMs);
  }
  if (settings.commandPaletteEnabled !== undefined) {
    setCommandPaletteEnabled(settings.commandPaletteEnabled);
  }
  if (settings.commandPaletteShortcut !== undefined) {
    setCommandPaletteShortcut(settings.commandPaletteShortcut);
  }
  if (settings.shortcutsHelpEnabled !== undefined) {
    setShortcutsHelpEnabled(settings.shortcutsHelpEnabled);
  }
  if (settings.shortcutsHelpShortcut !== undefined) {
    setShortcutsHelpShortcut(settings.shortcutsHelpShortcut);
  }
  if (settings.hashCommandsEnabled !== undefined) {
    setHashCommandsEnabled(settings.hashCommandsEnabled);
  }
  if (settings.macros !== undefined) {
    setMacros(settings.macros);
  }
  if (settings.notifyOnlyWhenAsking !== undefined) {
    notifyOnlyWhenAsking = !!settings.notifyOnlyWhenAsking;
  }
  if (settings.overviewModeEnabled !== undefined) {
    setOverviewModeEnabled(settings.overviewModeEnabled);
  }
  if (settings.overviewModeShortcut !== undefined) {
    setOverviewModeShortcut(settings.overviewModeShortcut);
  }
  if (settings.overviewDefaultLayout !== undefined) {
    setOverviewDefaultLayout(settings.overviewDefaultLayout);
  }
  ProjectLayout.setOptions({ peek: settings.desktopPeek });
  if (settings.contextViewsEnabled !== undefined) {
    setContextViewsEnabled(settings.contextViewsEnabled);
    // applyFilter() returns early with Projects off, so the views chrome needs its own pass.
    ProjectViews.render();
    TabSlot.render();
    ViewCards.render();
    ViewTasks.render();
  }
  if (settings.timelapseEnabled !== undefined) {
    setTimelapseEnabled(settings.timelapseEnabled);
  }
  if (settings.timelapseIntervalMinutes !== undefined) {
    setTimelapseInterval(settings.timelapseIntervalMinutes);
  }
  // Project mods (#618): the gate lives with the list, not with this payload, so
  // re-read it — refresh() re-renders every surface, dropping or restoring them.
  if (settings.projectModsEnabled !== undefined) {
    ProjectMods.refresh();
  }
  if (settings.symlinkWorktreeSettings !== undefined) {
    const el = document.querySelector('#symlink-worktree-settings');
    if (el) el.checked = settings.symlinkWorktreeSettings;
  }
  if (settings.recentSessionsLimit !== undefined) {
    const el = document.querySelector('#recent-sessions-limit');
    if (el) el.value = settings.recentSessionsLimit;
  }
  // Timecard (#666). The beacon is armed from the server's own flag, not from a mod
  // toggle, so turning sampling off in one window silences every window's beacon.
  if (settings.timecardEnabled !== undefined) {
    setTimecardPresenceEnabled(settings.timecardEnabled);
    const el = document.querySelector('#timecard-enabled');
    if (el) el.checked = settings.timecardEnabled;
  }
  if (settings.timecardSampleMinutes !== undefined) {
    const el = document.querySelector('#timecard-sample-minutes');
    if (el) el.value = String(settings.timecardSampleMinutes);
  }
  // Enabled agents + custom config profiles (#537) aren't in the broadcast payload
  // (broadcast:false), so re-fetch /api/agents to pick up changes made in another window
  // and keep the pickers + badge mapping current. (`which` probes are fast.)
  fetchJSON('/api/agents').then(data => {
    window.__deepsteveAgents = data.agents || [];
    const stillExists = window.__deepsteveAgents.some(a => a.id === window.__deepsteveDefaultAgent);
    if (!stillExists) window.__deepsteveDefaultAgent = data.defaultAgent || 'claude';
    if (typeof refreshEnginesDropdown === 'function') refreshEnginesDropdown();
  }).catch(() => {});
  // Same "fact isn't in the payload" move for the engine (#620): tmuxAvailable and
  // migrationOffer are derived, not settings. This is how a second window drops its
  // copy of the migration modal once the first one answers — the answer broadcasts
  // settings, which lands here, and migrationOffer is now false.
  if (settings.engine !== undefined || settings.engineMigrationOffered !== undefined) {
    if (typeof refreshEngineStatus === 'function') refreshEngineStatus();
  }
}

// The one place the support tier becomes user-visible text (#622). The server owns the
// tier (AGENT_CATALOG in server.js) and ships it as data; before this, "(experimental)"
// was hardcoded into the server's `name` AND again into the Settings HTML, and Hermes
// was in neither — so it read as experimental in the README and as supported in the UI.
// See docs/agents.md for what the tiers mean.
function agentLabel(agent) {
  if (!agent) return '';
  return agent.tier === 'experimental' ? `${agent.name} (experimental)` : agent.name;
}

// When the browser tab regains visibility, clear its notification state.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && activeId) {
    clearNotification(activeId);
  }
});
window.addEventListener('focus', () => {
  if (activeId) clearNotification(activeId);
});

function updateTitle() {
  document.title = pageTitle(sessions.values(), s => s.name || getDefaultTabName(s.cwd));
}

// The #empty-state welcome screen covers the terminal area both when there are no
// tabs at all AND when the active context has no matching tabs (#534) — the latter
// reuses the same nice screen instead of a separate bland overlay. The .context-empty
// class (CSS) lifts it above the still-alive stale terminal and drops the cross-repo
// config shortcuts (they aren't context-scoped).
function updateEmptyState() {
  const el = document.getElementById('empty-state');
  if (!el) return;
  const noSessions = sessions.size === 0;
  const contextEmpty = !noSessions && activeContextIsEmpty();
  // Decision Tab mode (#716) has its own empty screen, the empty inbox.
  const show = !DecisionMode.isDecisionModeActive() && (noSessions || contextEmpty);
  const wasHidden = el.classList.contains('hidden');
  el.classList.toggle('hidden', !show);
  el.classList.toggle('context-empty', contextEmpty);
  // Covering a live terminal? Move focus onto the button so keystrokes don't leak
  // into the covered terminal's still-focused hidden textarea.
  if (show && wasHidden && !noSessions) document.getElementById('empty-state-btn')?.focus();
}

// Ordered tab ids from the strip. getAllTabIds() is context-filter unaware (use
// where the full set matters: applying the context filter). getVisibleTabIds()
// drops tabs the active context hides — so tab navigation stays in-context —
// and equals getAllTabIds() whenever no context filter is active (the "All"
// view / disabled feature un-hide every tab). Decision Tab mode (#716) hides everything
// but decision tabs the same way, with .decision-hidden, so every navigator built on
// getVisibleTabIds() steps through decisions only while it is on.
const getAllTabIds = () =>
  [...document.querySelectorAll('#tabs-list .tab')].map(t => t.id.replace('tab-', ''));
const getVisibleTabIds = () =>
  [...document.querySelectorAll('#tabs-list .tab:not(.context-hidden):not(.decision-hidden)')].map(t => t.id.replace('tab-', ''));

// Overview is per PLACE (#590), and a project view is a place of its own (#726): the grid of
// Marketing's tabs is not the grid of All's. The All view keeps the bare project id; null is All.
const overviewPlaceKey = (ctx) => {
  if (!ctx) return null;
  const view = ProjectViews.viewKey(ctx);
  return view ? `${ctx.id}#${view}` : ctx.id;
};

// --- Recent sessions (issue #533): a server-side ring buffer of the last N
// session configs, restorable from any browser/window/tab. See renderEmptyStateRecent
// (empty-state buttons) and restoreRecentSession (the restore action).
let recentSessions = [];

function renderEmptyStateRecent() {
  const container = document.getElementById('empty-state-recent');
  if (!container) return;
  container.innerHTML = '';
  for (const r of recentSessions) {
    const btn = document.createElement('button');
    btn.className = 'recent-session-btn';
    const label = r.name || getDefaultTabName(r.cwd) || r.cwd || 'session';
    btn.textContent = label;
    const parts = [r.cwd, r.agentType, relativeTime(r.updatedAt)].filter(Boolean);
    btn.title = `Restore ${label}\n${parts.join(' · ')}`;
    btn.onclick = () => {
      btn.disabled = true;
      btn.textContent = 'Restoring…';
      restoreRecentSession(r.key);
    };
    container.appendChild(btn);
  }
}

async function loadRecentSessions() {
  try {
    const resp = await fetch('/api/recent-sessions');
    const data = await resp.json();
    recentSessions = data.sessions || [];
    renderEmptyStateRecent();
  } catch {}
}

// Restore a recent session: the server pre-seeds savedState under a fresh id, then
// we connect to it — the normal reconnect path resumes the conversation (with the
// server's 5s resume-fail → fork fallback). The restored tab then behaves like any
// live tab (claudeSessionId tracked into the per-tab session list, persisted to both stores).
async function restoreRecentSession(key) {
  let r;
  try {
    const resp = await fetch(`/api/recent-sessions/${encodeURIComponent(key)}/restore`, { method: 'POST' });
    if (!resp.ok) return;
    r = await resp.json();
  } catch { return; }
  if (!r || !r.id) return;
  TabManager.addPlaceholderTab(r.id, r.name || getDefaultTabName(r.cwd));
  updateEmptyState();
  createSession(r.cwd, r.id, false, { name: r.name, agentType: r.agentType, allowDuplicate: true });
}

// Load recent sessions on startup. init()'s landing decision (landWithNoTabs) awaits
// this rather than racing it — whether the empty state has anything on it is the whole
// question there.
const recentSessionsReady = loadRecentSessions();

/**
 * Build a session list for the mod bridge API
 */
function getSessionList() {
  return [...sessions.entries()].map(([id, s]) => ({
    id,
    name: s.name || getDefaultTabName(s.cwd),
    cwd: s.cwd,
    // A project agent (GitHub Webhooks' Work) idles at its prompt by design, between the
    // issues it is sent, so it is never "waiting on you" — only when it is actually asking.
    waitingForInput: s.projectAgent ? !!s.asking : (s.waitingForInput || false),
    asking: s.asking || null,
    type: s.type || 'terminal',
    // An agent and a plain shell are both `type: 'terminal'`; this tells them apart.
    kind: tabKind(s),
    projectAgent: !!s.projectAgent,
  }));
}

// What the rail's "Longstanding agents" rows last drew, so they redraw only when it changes.
let projectAgentSig = '';

function projectAgentRows(contextId) {
  const out = [];
  for (const [id, s] of sessions) {
    if (s.projectAgent && s.projectAgent.contextId === contextId) out.push({ id, name: s.name || 'Project agent', waiting: !!s.waitingForInput });
  }
  return out;
}

function syncProjectAgentRows() {
  const sig = JSON.stringify([...sessions].filter(([, s]) => s.projectAgent).map(([id, s]) => [id, s.name, s.projectAgent.contextId]));
  if (sig === projectAgentSig) return;
  projectAgentSig = sig;
  refreshProjectAgentRows();
  ProjectViews.render();
}

/**
 * Notify listeners that the tab set changed. Fans out to the mod system and
 * re-applies the context-views filter (so newly added/removed tabs are
 * shown/hidden according to the active context).
 */
function notifyTabsChanged() {
  ModManager.notifySessionsChanged(getSessionList());
  // The title names a tab that is asking, so a rename or a close has to reach it too.
  updateTitle();
  syncProjectAgentRows();
  // Before the context filter: it reads DecisionMode as its suspend switch, and a closed
  // decision tab must be resolved (next decision, or the empty inbox) before it settles.
  DecisionMode.sync();
  // A terminal that arrived after the server's list picks up its decision pane; a closed one
  // lets it go.
  InlineDecisions.sync();
  refreshContextFilter();
  // Also reached through onContextViewApplied, except with Projects off, where applyFilter()
  // returns early — and a closed active tab must take its footer and header with it either way.
  renderViewRows();
  // refreshContextFilter() normally drives this via onContextViewApplied, but it
  // early-returns when context views are disabled — and a persisted grid still
  // has to come back once the restored tabs exist (#590). syncToContext() no-ops
  // when the grid already matches the active context, so the double call while
  // context views are on costs nothing.
  syncOverviewToContext();
  // Same belt-and-braces for the prev/next arrows: they are an index into this set, so any
  // add/remove/reorder moves their ends (#610).
  refreshTabArrows();
}

// Expose session internals for mods that need direct terminal access (e.g. reparenting)
window.__deepsteve = {
  refreshAutomationsCache,
  fitSession(id) {
    const s = sessions.get(id);
    if (s) fitTerminal(s.term, s.fit, s.ws);
  },
  getTerminalContainer(id) {
    const s = sessions.get(id);
    return s ? s.container : null;
  },
  writeSession(id, data) {
    const s = sessions.get(id);
    if (s) s.ws.send(data);
  },
  getTerminal(id) {
    const s = sessions.get(id);
    return s ? s.term : null;
  },
  // Subscribe to raw terminal output data for a session. Returns unsubscribe function.
  _dataListeners: new Map(),
  onSessionData(id, callback) {
    if (!this._dataListeners.has(id)) this._dataListeners.set(id, new Set());
    this._dataListeners.get(id).add(callback);
    return () => { this._dataListeners.get(id)?.delete(callback); };
  },
};

// Sessions dropdown
const sessionsBtn = document.getElementById('sessions-btn');
const sessionsMenu = document.getElementById('sessions-menu');

sessionsBtn?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const isOpen = sessionsMenu.classList.toggle('open');
  if (isOpen) {
    await refreshSessionsDropdown();
  }
});

document.addEventListener('click', () => {
  sessionsMenu?.classList.remove('open');
});

function formatRelativeTime(timestamp) {
  if (!timestamp) return '';
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// Closed tombstones (#561) are hidden by default: "Clear disconnected" turns rows into
// tombstones rather than deleting them, so rendering them kept the list exactly as long
// and made the button look like a no-op (#603). They stay one click away via the footer
// toggle — still clickable to resume, still ✕-able to forget for good. Deliberately not
// persisted: the default should be "hidden" every time the page loads.
let showClosedSessions = false;

async function refreshSessionsDropdown() {
  try {
    const res = await fetch('/api/shells');
    const data = await res.json();
    const allShells = data.shells || [];

    if (allShells.length === 0) {
      sessionsMenu.innerHTML = '<div class="dropdown-empty">No sessions</div>';
      return;
    }

    // Get IDs of sessions connected in THIS tab
    const connectedIds = new Set(sessions.keys());

    // Classify each session into three states
    const thisTab = s => connectedIds.has(s.id);
    const otherWindow = s => !connectedIds.has(s.id) && (s.connectedClients || 0) > 0;
    // Sort: this-tab first, then other-window, then disconnected
    const stateOrder = s => thisTab(s) ? 0 : otherWindow(s) ? 1 : 2;
    const statusOrder = { active: 0, saved: 1, closed: 2 };
    allShells.sort((a, b) => {
      const orderDiff = stateOrder(a) - stateOrder(b);
      if (orderDiff !== 0) return orderDiff;
      return (statusOrder[a.status] || 0) - (statusOrder[b.status] || 0);
    });

    const showAgentBadge = window.__deepsteveAgents?.length > 1;

    const closedShells = allShells.filter(s => s.status === 'closed');
    const visibleShells = showClosedSessions ? allShells : allShells.filter(s => s.status !== 'closed');

    // Rows are built by sessionRow() (menu-rows.js), not a template: a session's name
    // defaults to its cwd's leaf and an issue session's is the issue title (#747).
    sessionsMenu.replaceChildren(...visibleShells.map(shell => {
      const isThisTab = thisTab(shell);
      const isOtherWindow = otherWindow(shell);
      const isClosed = shell.status === 'closed';
      const name = sessions.get(shell.id)?.name || shell.name || getDefaultTabName(shell.cwd);
      const staleness = !isThisTab && !isOtherWindow && shell.lastActivity ? formatRelativeTime(shell.lastActivity) : '';
      const statusText = isThisTab ? 'connected' : isOtherWindow ? 'other window' : (isClosed ? (staleness ? `closed ${staleness}` : 'closed') : (staleness || (shell.status === 'saved' ? 'saved' : 'not connected')));
      const statusClass = isThisTab ? 'active' : isOtherWindow ? 'other-window' : (isClosed ? 'closed' : '');
      const canClose = !isThisTab && !isOtherWindow;
      // Custom config profile (#537): a profile session is agentType 'claude' + a configDir;
      // label the tab with the profile's display name (mapped from the dir) so it's distinct
      // from a plain Claude session. Fall back to the dir's basename if the profile is gone.
      let agentLabel;
      if (shell.configDir) {
        const profile = (window.__deepsteveAgents || []).find(a => a.custom && a.configDir === shell.configDir);
        agentLabel = profile ? profile.name : (shell.configDir.split('/').filter(Boolean).pop() || 'Claude');
      } else {
        agentLabel = shell.agentType === 'opencode' ? 'OpenCode' : (shell.agentType ? shell.agentType.charAt(0).toUpperCase() + shell.agentType.slice(1) : '');
      }

      return sessionRow({
        id: shell.id, cwd: shell.cwd, name,
        agentLabel: showAgentBadge ? agentLabel : '',
        statusText, statusClass, isThisTab, isOtherWindow, isClosed, canClose,
      });
    }));
    if (visibleShells.length === 0) sessionsMenu.innerHTML = '<div class="dropdown-empty">No sessions</div>';

    // Add "Clear disconnected" button at the top — only count truly disconnected
    // sessions. Closed tombstones are excluded: the endpoint never hard-deletes
    // (#561), so they wouldn't be affected by the button.
    const disconnectedCount = allShells.filter(s => !connectedIds.has(s.id) && (s.connectedClients || 0) === 0 && s.status !== 'closed').length;
    const clearBtn = document.createElement('div');
    clearBtn.className = 'dropdown-clear-disconnected' + (disconnectedCount === 0 ? ' disabled' : '');
    clearBtn.textContent = disconnectedCount > 0 ? `Clear disconnected (${disconnectedCount})` : 'Clear disconnected';
    if (disconnectedCount > 0) {
      clearBtn.addEventListener('click', async () => {
        await fetch('/api/shells/clear-disconnected', { method: 'POST' });
        // The server also broadcasts `sessions-cleared` to every window (including
        // this one), which is what removes any live tab rows; this re-render just
        // updates the menu we're standing in.
        await refreshSessionsDropdown();
      });
    }
    sessionsMenu.prepend(clearBtn);

    // Footer toggle for the hidden tombstones.
    if (closedShells.length > 0) {
      const closedToggle = document.createElement('div');
      closedToggle.className = 'dropdown-show-closed';
      closedToggle.textContent = showClosedSessions
        ? `Hide closed (${closedShells.length}) ▴`
        : `Show closed (${closedShells.length}) ▾`;
      closedToggle.addEventListener('click', async (e) => {
        e.stopPropagation();  // the document-level handler would close the menu
        showClosedSessions = !showClosedSessions;
        await refreshSessionsDropdown();
      });
      sessionsMenu.appendChild(closedToggle);
    }

    // Add click handlers to attach to non-connected sessions
    sessionsMenu.querySelectorAll('.dropdown-item.clickable').forEach(item => {
      item.addEventListener('click', (e) => {
        if (e.target.closest('.session-close')) return;
        const id = item.dataset.id;
        sessionsMenu.classList.remove('open');

        if (item.dataset.otherWindow) {
          // Find which window owns this session and ask it to focus
          const ownerWindow = WindowManager.getLiveWindows().find(w =>
            w.sessions.some(s => s.id === id)
          );
          if (ownerWindow) {
            WindowManager.focusSessionInWindow(ownerWindow.windowId, id);
          }
        } else {
          const cwd = item.dataset.cwd;
          const name = item.dataset.name || null;
          createSession(cwd, id, false, { name });
        }
      });
    });

    // Add close handlers
    sessionsMenu.querySelectorAll('.session-close').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.id;
        if (!(await confirmCloseSession(id))) return;
        // ✕ on an already-closed row is the deliberate permanent delete — the
        // server only ever hard-forgets a session on an explicit ?forget=1 (#561).
        const forget = btn.dataset.closed === '1';
        await fetch(`/api/shells/${id}${forget ? '?forget=1' : ''}`, { method: 'DELETE' });
        await refreshSessionsDropdown();
      });
    });
  } catch (err) {
    sessionsMenu.innerHTML = '<div class="dropdown-empty">Error loading sessions</div>';
  }
}

// Settings modal
const settingsBtn = document.getElementById('settings-btn');

// --- Settings-button status badges ---
// Two independent conditions raise the ⚙ dot and want a say in its tooltip, so
// both funnel through one renderer instead of overwriting each other's title.
let badgeUpdateAvailable = false;
let badgeEngineFallback = false;
function refreshSettingsBadges() {
  if (!settingsBtn) return;
  settingsBtn.classList.toggle('update-available', badgeUpdateAvailable);
  settingsBtn.classList.toggle('engine-fallback', badgeEngineFallback);
  const notes = [];
  if (badgeEngineFallback) notes.push('sessions will not survive a restart');
  if (badgeUpdateAvailable) notes.push('update available');
  settingsBtn.title = notes.length ? `Settings — ${notes.join('; ')}` : 'Settings';
}
function setUpdateAvailableBadge(on) { badgeUpdateAvailable = !!on; refreshSettingsBadges(); }
function setEngineFallbackBadge(on) { badgeEngineFallback = !!on; refreshSettingsBadges(); }

// Do an initial version fetch so the badge reflects the cached server state
// even before any WebSocket broadcast arrives.
fetch('/api/version').then(r => r.json()).then(data => {
  setUpdateAvailableBadge(!!data.updateAvailable);
  showNodeAdvisoryBanner(data.node);
}).catch(() => {});

// Same idea for the engine (#620): without tmux we're on node-pty, every session
// dies with the daemon, and until now the only trace was one line in the server
// log. Badge it, and offer the one-time migration to installs that have tmux but
// are still on the old default.
function refreshEngineStatus() {
  return fetch('/api/engines').then(r => r.json()).then(data => {
    setEngineFallbackBadge(data.tmuxAvailable === false || !!data.tmuxRuntimeFailure);
    if (data.migrationOffer) showEngineMigrationOffer();
    else dismissEngineMigrationOffer();
    return data;
  }).catch(() => null);
}
refreshEngineStatus();

let autoApplyToastEl = null;
let autoApplyCountdownTimer = null;
function hideAutoApplyToast() {
  if (autoApplyCountdownTimer) { clearInterval(autoApplyCountdownTimer); autoApplyCountdownTimer = null; }
  if (autoApplyToastEl) { autoApplyToastEl.remove(); autoApplyToastEl = null; }
}
function showAutoApplyToast(tag, deadline) {
  hideAutoApplyToast();
  autoApplyToastEl = document.createElement('div');
  autoApplyToastEl.className = 'auto-apply-toast';
  autoApplyToastEl.innerHTML = `
    <div class="auto-apply-toast-body">
      <strong>Updating to ${escapeHtml(tag || 'latest')}</strong>
      <span class="auto-apply-toast-countdown">in <span id="auto-apply-remaining">…</span>s</span>
    </div>
    <div class="auto-apply-toast-actions">
      <button type="button" class="btn-secondary" id="auto-apply-cancel" style="font-size: 11px; padding: 4px 10px;">Cancel</button>
      <button type="button" class="btn-primary" id="auto-apply-now" style="font-size: 11px; padding: 4px 10px;">Update now</button>
    </div>
  `;
  document.body.appendChild(autoApplyToastEl);
  const remainingEl = autoApplyToastEl.querySelector('#auto-apply-remaining');
  const tick = () => {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    if (remainingEl) remainingEl.textContent = remaining;
    if (remaining <= 0) {
      clearInterval(autoApplyCountdownTimer);
      autoApplyCountdownTimer = null;
    }
  };
  tick();
  autoApplyCountdownTimer = setInterval(tick, 500);
  autoApplyToastEl.querySelector('#auto-apply-cancel').onclick = async () => {
    try {
      await fetch('/api/update/pending', { method: 'DELETE' });
    } catch {}
    hideAutoApplyToast();
  };
  autoApplyToastEl.querySelector('#auto-apply-now').onclick = async () => {
    try {
      await fetch('/api/update/curl-reinstall', { method: 'POST' });
    } catch {}
    // Server will broadcast version-applying → showReloadOverlay
  };
}

// Auto-cycle "switching soon" toast (#500). Driven by the action-required mod via the
// bridge: it owns the policy; this is a self-counting countdown UI that lives in the main
// window so it floats over the terminal you're looking at (not just the side panel).
let autoCycleToastEl = null;
let autoCycleCountdownTimer = null;
function hideAutoCycleToast() {
  if (autoCycleCountdownTimer) { clearInterval(autoCycleCountdownTimer); autoCycleCountdownTimer = null; }
  if (autoCycleToastEl) { autoCycleToastEl.remove(); autoCycleToastEl = null; }
}
function showAutoCycleToast({ name, seconds = 5, onExpire, onCancel } = {}) {
  hideAutoCycleToast();
  const deadline = Date.now() + seconds * 1000;
  let fired = false;
  const finish = (cb) => {
    if (fired) return;
    fired = true;
    hideAutoCycleToast();
    try { cb && cb(); } catch (e) { console.error('Auto-cycle toast callback error:', e); }
  };
  autoCycleToastEl = document.createElement('div');
  autoCycleToastEl.className = 'auto-apply-toast auto-cycle-toast';
  const safeName = (name || 'next tab').replace(/[<>&]/g, '');
  autoCycleToastEl.innerHTML = `
    <div class="auto-apply-toast-body">
      <strong>Switching to "${safeName}"</strong>
      <span class="auto-apply-toast-countdown">in <span class="auto-cycle-remaining">…</span>s</span>
    </div>
    <div class="auto-apply-toast-actions">
      <button type="button" class="btn-secondary auto-cycle-stay" style="font-size: 11px; padding: 4px 10px;">Stay</button>
      <button type="button" class="btn-primary auto-cycle-go" style="font-size: 11px; padding: 4px 10px;">Go now</button>
    </div>
  `;
  document.body.appendChild(autoCycleToastEl);
  const remainingEl = autoCycleToastEl.querySelector('.auto-cycle-remaining');
  const tick = () => {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    if (remainingEl) remainingEl.textContent = remaining;
    if (remaining <= 0) finish(onExpire);
  };
  tick();
  autoCycleCountdownTimer = setInterval(tick, 250);
  autoCycleToastEl.querySelector('.auto-cycle-stay').onclick = () => finish(onCancel);
  autoCycleToastEl.querySelector('.auto-cycle-go').onclick = () => finish(onExpire);
}

settingsBtn?.addEventListener('click', async () => {
  // /api/settings and /api/themes have no fallback on purpose — a Settings modal
  // rendered from guessed values would offer to SAVE them over the real ones. So
  // their failure aborts the open, loudly (#676). Before, they had no .catch at
  // all: a 401 rejected the whole await and the modal silently never appeared.
  let settingsData, themesData, versionData, defaultsData, enginesData, agentsData, pipelineData;
  try {
    [settingsData, themesData, versionData, defaultsData, enginesData, agentsData, pipelineData] = await Promise.all([
      fetchJSON('/api/settings'),
      fetchJSON('/api/themes'),
      fetchJSON('/api/version').catch(() => ({ current: '?', latest: null, updateAvailable: false })),
      fetchJSON('/api/settings/defaults').catch(() => ({})),
      fetchJSON('/api/engines').catch(() => ({ engines: [], current: null })),
      // Fetched here rather than read off the page-load cache (#622): the agent rows are
      // now generated from this, so a failed init fetch would render an empty section —
      // and Settings is exactly where you land after installing an agent, so a fresh
      // availability probe beats a snapshot taken when the page loaded.
      fetchJSON('/api/agents').catch(() => null),
      // The global issue pipeline and the stage model (#717), for the Magic Wand editor.
      fetchJSON('/api/issue-pipeline').catch(() => null),
    ]);
  } catch (e) {
    // An auth failure already put the page-level banner up; anything else needs
    // its own word, or the button reads as dead.
    if (!isAuthLost()) showToast(`Couldn’t open Settings — ${e.message}`);
    return;
  }
  const currentProfile = settingsData.shellProfile || '~/.zshrc';
  const currentMaxTitle = settingsData.maxIssueTitleLength || 25;
  const currentWandTemplate = settingsData.wandPromptTemplate || defaultsData.wandPromptTemplate || '';
  const currentSymlinkWorktreeSettings = !!settingsData.symlinkWorktreeSettings;
  const currentCmdTabSwitch = !!settingsData.cmdTabSwitch;
  const currentCmdTabSwitchHoldMs = settingsData.cmdTabSwitchHoldMs !== undefined ? settingsData.cmdTabSwitchHoldMs : 1000;
  const currentCommandPaletteEnabled = settingsData.commandPaletteEnabled !== undefined ? settingsData.commandPaletteEnabled : true;
  const currentCommandPaletteShortcut = settingsData.commandPaletteShortcut || 'Meta+k';
  const currentShortcutsHelpEnabled = settingsData.shortcutsHelpEnabled !== undefined ? settingsData.shortcutsHelpEnabled : true;
  // A list, not a string (#549) — the default binds ⌘⇧? and ⌘/ so a browser Help
  // menu claiming ⌘⇧/ can't leave the overlay unreachable.
  const currentShortcutsHelpShortcut = [].concat(settingsData.shortcutsHelpShortcut || ['Meta+Shift+?', 'Meta+/']);
  const currentHashCommandsEnabled = settingsData.hashCommandsEnabled !== undefined ? settingsData.hashCommandsEnabled : true;
  const currentNotifyOnlyWhenAsking = !!settingsData.notifyOnlyWhenAsking;
  const currentContextViewsEnabled = settingsData.contextViewsEnabled !== undefined ? settingsData.contextViewsEnabled : true;
  const currentProjectModsEnabled = settingsData.projectModsEnabled !== false;
  const currentOverviewDefaultLayout = settingsData.overviewDefaultLayout || 'tall';
  const currentMetaControlsEnabled = !!settingsData.metaControlsEnabled;
  const currentTimelapseEnabled = settingsData.timelapseEnabled !== false;
  const currentTimelapseInterval = settingsData.timelapseIntervalMinutes || 5;
  const currentInheritRc = settingsData.inheritRemoteControl !== false;
  const currentInheritRcFork = settingsData.inheritRemoteControlOnFork !== false;
  const currentAutoUpdateCheckEnabled = settingsData.autoUpdateCheckEnabled !== undefined ? settingsData.autoUpdateCheckEnabled : true;
  const currentAutoUpdateCheckIntervalHours = settingsData.autoUpdateCheckIntervalHours || 6;
  const currentAutoUpdateApply = settingsData.autoUpdateApply !== undefined ? settingsData.autoUpdateApply : true;
  const currentSessionLogEnabled = !!settingsData.sessionLogEnabled;
  // Timecard (#666). `!== false` rather than `!!`, so the modal paints the real default
  // (on) during the tick before /api/settings has resolved.
  const currentTimecardEnabled = settingsData.timecardEnabled !== false;
  const currentTimecardSampleMinutes = [1, 5, 15].includes(settingsData.timecardSampleMinutes)
    ? settingsData.timecardSampleMinutes : 5;
  const currentScheduledTasksEnabled = settingsData.scheduledTasksEnabled !== false;
  const currentScheduledTasksOpenInBackground = settingsData.scheduledTasksOpenInBackground !== false;
  const currentAgentTabsOpenInBackground = settingsData.agentTabsOpenInBackground !== false;
  // #604: system-wide fallback model/effort for scheduled runs. '' = inherit Claude
  // Code's own. Anything that isn't one of the offered aliases (e.g. a full model id
  // like claude-fable-5) preselects "Custom…" and fills the free-text field.
  const SCHEDULED_MODEL_ALIASES = ['opus', 'sonnet', 'haiku', 'fable'];
  const SCHEDULED_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
  const currentScheduledDefaultModel = settingsData.scheduledDefaultModel || '';
  const currentScheduledDefaultEffort = settingsData.scheduledDefaultEffort || '';
  const scheduledModelIsCustom = !!currentScheduledDefaultModel && !SCHEDULED_MODEL_ALIASES.includes(currentScheduledDefaultModel);
  const currentPreventSleep = settingsData.preventSleepWhileActive !== false;
  const currentDefaultAgent = settingsData.defaultAgent || 'claude';
  const currentScrollbackKB = settingsData.scrollbackKB || 100;
  const currentRecentSessionsLimit = settingsData.recentSessionsLimit ?? 8;
  // Custom Claude config profiles (#537): editable [name, configDir] rows.
  const currentCustomConfigs = Array.isArray(settingsData.customAgentConfigs) ? settingsData.customAgentConfigs : [];
  const inputStyle = 'padding:4px 8px; border-radius:4px; border:1px solid var(--ds-border); background:var(--ds-bg-secondary); color:var(--ds-text-primary); font-size:12px;';
  const customConfigRowHtml = (name = '', dir = '', id = '') => `
    <div class="custom-config-row" data-id="${escapeHtml(id)}" style="display:flex; gap:6px; align-items:center; margin-bottom:6px;">
      <input type="text" class="cc-name" value="${escapeHtml(name)}" placeholder="Display name" style="${inputStyle} width:130px;">
      <input type="text" class="cc-dir" value="${escapeHtml(dir)}" placeholder="~/.claude-alt" style="${inputStyle} flex:1; min-width:120px;">
      <button type="button" class="cc-browse" style="padding:4px 8px; font-size:12px; border-radius:4px; border:1px solid var(--ds-border); background:var(--ds-bg-secondary); color:var(--ds-text-primary); cursor:pointer;">Browse…</button>
      <button type="button" class="cc-remove" title="Remove" style="padding:4px 8px; font-size:12px; border-radius:4px; border:1px solid var(--ds-border); background:var(--ds-bg-secondary); color:var(--ds-text-secondary); cursor:pointer;">✕</button>
    </div>`;
  const customConfigsHtml = currentCustomConfigs.map(c => customConfigRowHtml(c.name, c.configDir, c.id)).join('');
  const agents = agentsData?.agents || window.__deepsteveAgents || [];
  if (agentsData?.agents) window.__deepsteveAgents = agentsData.agents;
  // One row per built-in agent, driven entirely by /api/agents (#622). Hand-writing a
  // block per agent is what left Hermes with no checkbox at all — and then needed the
  // renderedAgentIds preserve-hack in the save path to stop every save disabling it.
  // Agents with a binarySetting also get a path input, revealed with their checkbox.
  const builtinAgents = agents.filter(a => !a.custom);
  const agentRowsHtml = builtinAgents.map(a => {
    const id = escapeHtml(a.id);
    const suffix = a.available ? '' : ' (not installed)';
    // Also shown when the binary wasn't found: that's precisely when the path needs
    // correcting, and the checkbox is disabled then, so it can't reveal the field.
    const showBinaryRow = a.enabled || !a.available;
    const binaryRow = a.binarySetting ? `
        <div class="agent-binary-row" data-agent="${id}" style="display: ${showBinaryRow ? 'block' : 'none'}; margin: 0 0 8px 24px;">
          <label style="font-size: 12px; color: var(--ds-text-secondary);">Binary path</label>
          <input type="text" class="agent-binary" data-setting="${escapeHtml(a.binarySetting)}" value="${escapeHtml(a.binary || a.id)}" placeholder="${id}" style="width: 200px; padding: 4px 8px; border-radius: 4px; border: 1px solid var(--ds-border); background: var(--ds-bg-secondary); color: var(--ds-text-primary);">
        </div>` : '';
    return `
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px; margin-bottom: 8px;">
          <input type="checkbox" class="agent-toggle" data-agent="${id}" ${a.enabled ? 'checked' : ''} ${a.available ? '' : 'disabled'} style="accent-color: var(--ds-accent-green);">
          ${escapeHtml(agentLabel(a))}${suffix}
        </label>${binaryRow}`;
  }).join('');
  const themes = themesData.themes || [];
  const activeTheme = themesData.active || '';

  const themeOptions = ['<option value="">None</option>']
    .concat(themes.map(t => `<option value="${escapeHtml(t)}" ${t === activeTheme ? 'selected' : ''}>${escapeHtml(t)}</option>`))
    .join('');

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal settings-modal">
      <div class="settings-header">
        <h2>Settings</h2>
        <div class="settings-tabs">
          <button class="settings-tab active" data-tab="general">General</button>
          <button class="settings-tab" data-tab="terminal">Terminal</button>
          <button class="settings-tab" data-tab="github">GitHub</button>
          <button class="settings-tab" data-tab="tips">Tips</button>
        </div>
      </div>
      <div class="settings-body">
      <div class="settings-tab-content active" data-tab="general">
      <div class="settings-section" id="updates-section">
        <h3>Updates</h3>
        <div id="updates-body"></div>
        <div style="margin-top: 10px; display: flex; gap: 6px; flex-wrap: wrap;">
          <button type="button" class="btn-secondary" id="updates-check-now" style="font-size: 11px; padding: 4px 10px;">Check now</button>
          <button type="button" class="btn-primary" id="updates-action-btn" style="font-size: 11px; padding: 4px 10px; display: none;"></button>
        </div>
        <label style="font-size: 12px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px; margin-top: 12px;">
          <input type="checkbox" id="auto-update-check-enabled" ${currentAutoUpdateCheckEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Check for updates in the background
        </label>
        <label style="font-size: 12px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px; margin-top: 6px;">
          Every
          <input type="number" id="auto-update-check-interval-hours" value="${currentAutoUpdateCheckIntervalHours}" min="1" max="168" step="1" style="width: 60px; padding: 3px 6px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 12px;">
          hours
        </label>
        <label id="auto-update-apply-row" style="font-size: 12px; color: var(--ds-text-primary); cursor: pointer; display: none; align-items: center; gap: 8px; margin-top: 6px;">
          <input type="checkbox" id="auto-update-apply" ${currentAutoUpdateApply ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Apply curl-pipe updates automatically (60s grace window)
        </label>
      </div>
      <p style="font-size: 13px; color: var(--ds-text-secondary); margin-bottom: 12px;">
        Shell profile to source before running Claude:
      </p>
      <div class="settings-option">
        <input type="radio" name="profile" id="profile-zshrc" value="~/.zshrc" ${currentProfile === '~/.zshrc' ? 'checked' : ''}>
        <label for="profile-zshrc">~/.zshrc (zsh)</label>
      </div>
      <div class="settings-option">
        <input type="radio" name="profile" id="profile-bashrc" value="~/.bashrc" ${currentProfile === '~/.bashrc' ? 'checked' : ''}>
        <label for="profile-bashrc">~/.bashrc (bash)</label>
      </div>
      <div class="settings-option">
        <input type="radio" name="profile" id="profile-custom" value="custom" ${currentProfile !== '~/.zshrc' && currentProfile !== '~/.bashrc' ? 'checked' : ''}>
        <label for="profile-custom">Custom</label>
      </div>
      <div class="settings-custom">
        <input type="text" id="custom-profile" placeholder="~/.config/myprofile" value="${currentProfile !== '~/.zshrc' && currentProfile !== '~/.bashrc' ? currentProfile : ''}">
      </div>
      <div class="settings-section">
        <h3>Theme</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary); margin-bottom: 8px;">
          Place .css files in ~/.deepsteve/themes/ to add themes.
        </p>
        <select class="theme-select" id="theme-select">${themeOptions}</select>
      </div>
      <div class="settings-section">
        <h3>Tab Switching</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="cmd-tab-switch" ${currentCmdTabSwitch ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Hold \u2318 to switch tabs (\u23181-9, \u2318&lt; \u2318&gt;)
        </label>
        <label style="font-size: 13px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px; margin-top: 8px;">
          Hold delay:
          <input type="number" id="cmd-tab-switch-hold-ms" value="${currentCmdTabSwitchHoldMs}" min="0" max="5000" step="100" style="width: 80px; padding: 4px 6px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px;">
          ms
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Hold Command for this long to activate, then press 1-9 to jump to a tab or &lt; / &gt; to cycle. Set to 0 for instant.
        </p>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px; margin-top: 10px;">
          <input type="checkbox" id="agent-tabs-open-in-background" ${currentAgentTabsOpenInBackground ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Open tabs that agents start in the background
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          A tab an agent or Deep Steve opens for you (a terminal, an issue session, a display tab) stays behind the one you're on, with a ring on the tab and on its project until you look at it. Tabs you open yourself always switch. On by default.
        </p>
      </div>
      <div class="settings-section">
        <h3>Command Palette</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="command-palette-enabled" ${currentCommandPaletteEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Enabled
        </label>
        <label style="font-size: 13px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px; margin-top: 8px;">
          Shortcut:
          <button type="button" id="command-palette-shortcut-btn" style="padding: 4px 10px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px; cursor: pointer; min-width: 60px;">${escapeHtml(formatShortcut(currentCommandPaletteShortcut))}</button>
          <input type="hidden" id="command-palette-shortcut" value="${escapeHtml(currentCommandPaletteShortcut)}">
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Click the button and press a key combo to set the shortcut.
        </p>
      </div>
      <div class="settings-section">
        <h3>Keyboard Shortcuts Help</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="shortcuts-help-enabled" ${currentShortcutsHelpEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Enabled
        </label>
        <label style="font-size: 13px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px; margin-top: 8px;">
          Shortcut:
          <button type="button" id="shortcuts-help-shortcut-btn" style="padding: 4px 10px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px; cursor: pointer; min-width: 60px;">${escapeHtml(currentShortcutsHelpShortcut.map(formatShortcut).join(' or '))}</button>
          <input type="hidden" id="shortcuts-help-shortcut" value="${escapeHtml(JSON.stringify(currentShortcutsHelpShortcut))}">
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Opens an overlay listing every deepsteve keyboard shortcut. Defaults to two
          combos because some browsers claim ⌘⇧? for their own Help menu; rebinding
          replaces both with your single combo.
        </p>
      </div>
      <div class="settings-section">
        <h3>Overview Mode</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px;">
          Default layout:
          <select id="overview-default-layout" style="padding: 4px 6px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px;">
            <option value="tall" ${currentOverviewDefaultLayout === 'tall' ? 'selected' : ''}>Tall</option>
            <option value="tiled" ${currentOverviewDefaultLayout === 'tiled' ? 'selected' : ''}>Tiled</option>
          </select>
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Layout used when entering overview mode (\u2318O). Tall stacks vertically; Tiled uses a 2-row grid.
        </p>
      </div>
      <div class="settings-section">
        <h3>Notifications</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="notify-only-when-asking" ${currentNotifyOnlyWhenAsking ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Only when a session is asking
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          A session showing a permission prompt or a question gets a notification and a <b>?</b> on its tab. With this on, a session that just finished its turn stays quiet. Off by default.
        </p>
      </div>
      <div class="settings-section">
        <h3>Hash Commands</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="hash-commands-enabled" ${currentHashCommandsEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Enabled <span style="font-size: 11px; color: var(--ds-text-secondary);">(# prefix for instant actions)</span>
        </label>
      </div>
      <div class="settings-section">
        <h3>Projects</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="context-views-enabled" ${currentContextViewsEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Enabled <span style="font-size: 11px; color: var(--ds-text-secondary);">(group tabs into folder-based projects)</span>
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Adds the ◧ projects panel toggle next to the layout switcher. ⌘P toggles the panel, ⌘↑/⌘↓ switch projects.
        </p>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px; margin-top: 10px;">
          <input type="checkbox" id="project-mods-enabled" ${currentProjectModsEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Project mods
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Lets an agent register a page as a mod for the project it is working in — a dashboard or live tooling that
          shows up in that project's rail entry, as a square button in the tab strip, or as a pinned background tab.
          Entirely local to this machine, and to that one project. Turning this off hides every project mod and
          refuses new ones.
        </p>
      </div>
      <div class="settings-section">
        <h3>Timelapse</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="timelapse-enabled" ${currentTimelapseEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Enabled
        </label>
        <label style="font-size: 13px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px; margin-top: 10px;">
          Interval (minutes)
          <input type="number" id="timelapse-interval" value="${currentTimelapseInterval}" min="1" max="60" step="1" style="width: 80px; padding: 4px 6px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px;">
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Puts a recording circle above the panel tabs, top right. Click it and deepsteve saves a screenshot plus a
          JSON snapshot of the tab layout on every interval, into <code>~/.deepsteve/timelapse/&lt;run&gt;/</code> — one folder
          per browser window, per run. Recording needs the browser open, so a closed laptop simply leaves a gap.
          Turning this off hides the circle and refuses new frames.
        </p>
      </div>
      <div class="settings-section">
        <h3>Meta Controls</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="meta-controls-enabled" ${currentMetaControlsEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Enabled
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Lets agents type into terminals via the <code>meta_type</code> tool — self-driving loops are possible. Off by default.
        </p>
      </div>
      <div class="settings-section">
        <h3>Remote Control Inheritance</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="inherit-rc-newtab" ${currentInheritRc ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          New tabs
        </label>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px; margin-top: 6px;">
          <input type="checkbox" id="inherit-rc-fork" ${currentInheritRcFork ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Forks
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          When a tab already has Claude Code's <code>/rc</code> (remote control) active, automatically run <code>/rc</code> in new tabs / forks opened from it. On by default.
        </p>
      </div>
      <div class="settings-section">
        <h3>Log Session Lifecycle</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="session-log-enabled" ${currentSessionLogEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Enabled
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Record an append-only log of session opens and closes to ~/.deepsteve/session-lifecycle.jsonl. Agents can read it (read_session_log) or fetch /api/session-lifecycle to recap what happened. Off by default.
        </p>
      </div>
      <div class="settings-section">
        <h3>Timecard</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="timecard-enabled" ${currentTimecardEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Sample my activity
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Record whether you're working in Deep Steve to ~/.deepsteve/timecard.jsonl, and chart it in the Timecard app. A sample counts when you've typed or clicked here, or when a window is focused while a session is running. Local to this machine. On by default.
        </p>
        <label style="font-size: 13px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px; margin-top: 10px;">
          Sample every:
          <select id="timecard-sample-minutes" style="padding: 4px 6px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px;">
            <option value="1" ${currentTimecardSampleMinutes === 1 ? 'selected' : ''}>1 minute</option>
            <option value="5" ${currentTimecardSampleMinutes === 5 ? 'selected' : ''}>5 minutes</option>
            <option value="15" ${currentTimecardSampleMinutes === 15 ? 'selected' : ''}>15 minutes</option>
          </select>
        </label>
      </div>
      <div class="settings-section">
        <h3>Scheduled Tasks</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="scheduled-tasks-enabled" ${currentScheduledTasksEnabled ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Run scheduled tasks
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Master switch for the locally-queued cron. When on, tasks in the Scheduled panel run on this machine at their cron time (local time), with full MCP access. Overdue tasks catch up once at startup. On by default.
        </p>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px; margin-top: 10px;">
          <input type="checkbox" id="scheduled-tasks-open-in-background" ${currentScheduledTasksOpenInBackground ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Open runs in the background
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          A scheduled run opens its tab without switching to it, so an unattended run never interrupts what you're doing. The tab shows a "new" ring until you visit it. The Scheduled panel's own "Run now" button always switches. On by default.
        </p>
        <label style="font-size: 13px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px; margin-top: 10px;">
          Default model:
          <select id="scheduled-default-model" style="padding: 4px 6px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px;">
            <option value="" ${!currentScheduledDefaultModel ? 'selected' : ''}>Unset</option>
            ${SCHEDULED_MODEL_ALIASES.map(m => `<option value="${m}" ${currentScheduledDefaultModel === m ? 'selected' : ''}>${m}</option>`).join('')}
            <option value="__custom__" ${scheduledModelIsCustom ? 'selected' : ''}>Custom&hellip;</option>
          </select>
          <input type="text" id="scheduled-default-model-custom" value="${scheduledModelIsCustom ? currentScheduledDefaultModel : ''}" placeholder="claude-fable-5"
                 style="flex: 1; min-width: 0; padding: 4px 6px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px; ${scheduledModelIsCustom ? '' : 'display: none;'}">
        </label>
        <label style="font-size: 13px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px; margin-top: 8px;">
          Default thinking level:
          <select id="scheduled-default-effort" style="padding: 4px 6px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px;">
            <option value="" ${!currentScheduledDefaultEffort ? 'selected' : ''}>Unset</option>
            ${SCHEDULED_EFFORT_LEVELS.map(l => `<option value="${l}" ${currentScheduledDefaultEffort === l ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Used by any scheduled task that doesn't pin its own model / thinking level in the Scheduled panel — including tasks an agent creates later. Applies from the next run, no restart. When unset, no model / thinking level flag is passed at all, so runs can silently fall back to a cheaper model when you hit usage limits. Claude only; other agents have no such flags.
        </p>
      </div>
      <div class="settings-section">
        <h3>Prevent Sleep</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="prevent-sleep-while-active" ${currentPreventSleep ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Prevent idle sleep while sessions are open
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Keeps this Mac from idle-sleeping while any session is open, so agents and connections aren't interrupted (macOS only; closing the lid still sleeps). On by default.
        </p>
      </div>
      <div class="settings-section">
        <h3>Enabled Agents</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary); margin-bottom: 8px;">
          Choose which installed agents are enabled. If multiple are enabled, you can switch between them using the Engine dropdown.
          Agents marked <em>experimental</em> run, but get no deepsteve MCP tools and no skills — see <code>docs/agents.md</code>.
        </p>${agentRowsHtml}
        <div style="margin-top: 16px; border-top: 1px solid var(--ds-border); padding-top: 12px;">
          <label style="font-size: 13px; color: var(--ds-text-primary); font-weight: 600;">Custom Claude configs</label>
          <p style="font-size: 11px; color: var(--ds-text-secondary); margin: 4px 0 8px;">
            Each profile opens a normal Claude Code session pinned to its own config directory (<code>CLAUDE_CONFIG_DIR</code>) — its own settings.json, credentials, and history. Use this to run an alternate provider, a second account, or a locked-down profile side by side. Profiles appear at the end of the agent list. <code>~</code> is expanded.
          </p>
          <div id="custom-configs-list">${customConfigsHtml}</div>
          <button type="button" id="add-custom-config" style="margin-top: 4px; padding: 4px 10px; font-size: 12px; border-radius: 4px; border: 1px solid var(--ds-border); background: var(--ds-bg-secondary); color: var(--ds-text-primary); cursor: pointer;">+ Add config</button>
        </div>
        <div style="margin-top: 16px; border-top: 1px solid var(--ds-border); padding-top: 12px;">
          <label style="font-size: 13px; color: var(--ds-text-primary); font-weight: 600;">Claude logins</label>
          <p style="font-size: 11px; color: var(--ds-text-secondary); margin: 4px 0 8px;">
            Each login is a Claude account. Pick one for a project in its Edit dialog (right-click the project &rarr; Edit), and Claude sessions in that project sign in as it. Only the sign-in changes &mdash; settings, transcripts and history stay in <code>~/.claude</code>. Projects without one use <em>System</em>, whatever <code>claude /login</code> signed this machine in as.
            To add one, run <code>claude setup-token</code> in a terminal, sign in as that account, and paste the token here. Adding and removing take effect immediately.
          </p>
          <div id="claude-logins-settings"></div>
        </div>
      </div>
      </div>
      <div class="settings-tab-content" data-tab="terminal">
      <div class="settings-section">
        <h3>Default Terminal Engine</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary); margin-bottom: 8px;">
          Default engine for new sessions. Existing sessions keep their engine.
          Under tmux, agents keep running through a daemon restart and when you close the
          browser; under node-pty they are children of the server and die with it.
        </p>
        <select id="engine-select" style="padding: 4px 8px; border-radius: 4px; border: 1px solid var(--ds-border); background: var(--ds-bg-secondary); color: var(--ds-text-primary);">
          ${(enginesData.engines || []).map(e => {
            const isDefault = e.id === 'tmux' ? ' (recommended)' : '';
            const label = e.available ? `${e.name}${e.version ? ' v' + e.version : ''}${isDefault}` : `${e.name} (not installed)`;
            return `<option value="${e.id}" ${e.id === enginesData.current ? 'selected' : ''} ${!e.available ? 'disabled' : ''}>${escapeHtml(label)}</option>`;
          }).join('')}
        </select>
        ${(enginesData.tmuxAvailable === false || enginesData.tmuxRuntimeFailure) ? `
        <p class="version-warn" style="font-size: 12px; margin-top: 10px; line-height: 1.5;">
          <strong>Running the node-pty fallback — sessions will not survive a restart.</strong><br>
          ${enginesData.tmuxRequired ? `
             <strong>tmux is required on this platform</strong>, and this install does not have a
             working one. Unlike macOS, the daemon here is restarted by the service manager on
             every crash and every upgrade — so sessions will be lost at moments nobody chose.
             Install it with <code>sudo apt install tmux</code> (or <code>dnf</code>/<code>pacman</code>)
             and restart the daemon.<br>` : ''}
          ${enginesData.tmuxRuntimeFailure
            ? `tmux is installed but could not create a session: ${escapeHtml(enginesData.tmuxRuntimeFailure)}<br>
               deepsteve's tmux socket is
               <code>${escapeHtml(enginesData.tmuxSocket || '~/.deepsteve/tmux.sock')}</code>${
                 enginesData.tmuxSocketBytes
                   ? ` (${enginesData.tmuxSocketBytes} bytes; the limit is about ${enginesData.sunPathLimit || 103})`
                   : ''}.
               The two things that break it are a path over that limit and a home directory
               on a network filesystem. Either way, set <code>tmuxSocket</code> in
               <code>~/.deepsteve/settings.json</code> to a short local path and restart the daemon.`
            : `${escapeHtml(enginesData.engines?.find(e => e.id === 'tmux')?.reason || 'tmux was not found.')}<br>
               Install tmux to get durable sessions. If it is installed somewhere the search
               can't see, set <code>tmuxBinary</code> in <code>~/.deepsteve/settings.json</code>
               to its full path and restart the daemon.`}
        </p>` : ''}
      </div>
      <div class="settings-section">
        <h3>Scrollback Buffer</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary); margin-bottom: 8px;">
          Size of the per-session scrollback buffer used for replay on reconnect/restore.
        </p>
        <label style="font-size: 13px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px;">
          <input type="number" id="scrollback-kb" value="${currentScrollbackKB}" min="1" max="10000" step="1" style="width: 80px; padding: 4px 6px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px;">
          KB
        </label>
      </div>
      <div class="settings-section">
        <h3>Recent Sessions</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary); margin-bottom: 8px;">
          How many recently-opened session configs to keep for restore (from the directory picker or empty state, in any browser/window). Set to 0 to disable.
        </p>
        <label style="font-size: 13px; color: var(--ds-text-primary); display: flex; align-items: center; gap: 8px;">
          <input type="number" id="recent-sessions-limit" value="${currentRecentSessionsLimit}" min="0" max="50" step="1" style="width: 80px; padding: 4px 6px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 13px;">
          sessions
        </label>
      </div>
      </div>
      <div class="settings-tab-content" data-tab="github">
      <div class="settings-section">
        <h3>Issue Title Length</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary); margin-bottom: 8px;">
          Max characters to display for GitHub issue titles in tabs.
        </p>
        <input type="number" id="max-issue-title-length" min="10" max="200" value="${currentMaxTitle}" style="width: 80px; padding: 4px 8px; border-radius: 4px; border: 1px solid var(--ds-border); background: var(--ds-bg-secondary); color: var(--ds-text-primary);">
      </div>
      <div class="settings-section">
        <h3>Magic Wand</h3>
        <p style="font-size: 12px; color: var(--ds-text-secondary); margin: 0 0 8px;">
          The issue pipeline: the stages every issue session runs, in order. Turn a stage on or off,
          give any stage its own instructions, or add stages of your own between them. A project can
          override this from its right-click menu (<em>Issue pipeline…</em>), and a repo can commit
          <code>.deepsteve/pipeline.json</code>, which may turn review on and merge off but never the reverse.
          The issue picker's Autopilot checkbox writes the merge switch too.
        </p>
        <div id="wand-pipeline-editor"></div>
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
          <span style="font-size: 13px; color: var(--ds-text-primary);">Prompt template</span>
          <button class="btn-secondary" id="wand-template-reset" style="padding: 2px 8px; font-size: 11px;">Reset</button>
        </div>
        <textarea id="wand-prompt-template" rows="6" style="width: 100%; box-sizing: border-box; padding: 8px; background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; color: var(--ds-text-primary); font-size: 12px; font-family: monospace; resize: vertical;">${escapeHtml(currentWandTemplate)}</textarea>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Variables: <code>{{number}}</code> <code>{{title}}</code> <code>{{labels}}</code> <code>{{url}}</code> <code>{{body}}</code>
        </p>
      </div>
      <div class="settings-section">
        <h3>Worktrees</h3>
        <label style="font-size: 13px; color: var(--ds-text-primary); cursor: pointer; display: flex; align-items: center; gap: 8px;">
          <input type="checkbox" id="symlink-worktree-settings" ${currentSymlinkWorktreeSettings ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Symlink settings.local.json into worktrees
        </label>
        <p style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">
          Shares tool permissions from the parent repo so worktrees don't re-prompt.
        </p>
      </div>
      </div>
      <div class="settings-tab-content" data-tab="tips">
      <div class="settings-section">
        <h3>Take the Tour</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary);">
          Opens an agent session that builds you a guided tour of mods, projects, apps and
          scheduled tasks — the same one a first run offers.
        </p>
        <button type="button" class="btn-secondary" id="tips-take-tour" style="margin-top: 8px;">Take the tour</button>
        <p id="tips-tour-status" style="font-size: 12px; color: var(--ds-text-secondary); margin-top: 8px;"></p>
      </div>
      <div class="settings-section">
        <h3>Tab Switching Hold Delay</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary);">
          Lower the <kbd>\u2318</kbd> hold duration (General \u2192 Tab Switching) to press it faster
          for browser tab navigation. Wait for the full duration to navigate between DeepSteve tabs.
        </p>
      </div>
      <div class="settings-section">
        <h3>Switch Tabs</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary);">
          <kbd>\u2318</kbd><kbd>&lt;</kbd> / <kbd>\u2318</kbd><kbd>&gt;</kbd> \u2014 switch to the previous or next tab.
        </p>
      </div>
      <div class="settings-section">
        <h3>Overview Mode</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary);">
          <kbd>\u2318</kbd><kbd>O</kbd> \u2014 see all of your tabs at once.
        </p>
      </div>
      <div class="settings-section">
        <h3>Custom Themes</h3>
        <p style="font-size: 13px; color: var(--ds-text-secondary);">
          Create your own <code>.css</code> theme file and place it in <code>~/.deepsteve/themes/</code>.
          It will appear in the Theme dropdown under General settings.
        </p>
      </div>
      </div>
      </div>
      <div class="modal-buttons">
        <button class="btn-secondary" id="settings-cancel">Cancel</button>
        <button class="btn-primary" id="settings-save">Save</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  // Tab switching
  overlay.querySelectorAll('.settings-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      overlay.querySelectorAll('.settings-tab').forEach(t => t.classList.remove('active'));
      overlay.querySelectorAll('.settings-tab-content').forEach(c => c.classList.remove('active'));
      tab.classList.add('active');
      overlay.querySelector(`.settings-tab-content[data-tab="${tab.dataset.tab}"]`).classList.add('active');
      overlay.querySelector('.modal-buttons').style.display = tab.dataset.tab === 'tips' ? 'none' : 'flex';
    });
  });

  const customInput = overlay.querySelector('#custom-profile');
  overlay.querySelectorAll('input[name="profile"]').forEach(radio => {
    radio.addEventListener('change', () => {
      customInput.disabled = radio.value !== 'custom';
    });
  });
  customInput.disabled = overlay.querySelector('#profile-custom:checked') === null;

  // Live preview: apply theme immediately on select change
  const themeSelect = overlay.querySelector('#theme-select');
  themeSelect.addEventListener('change', async () => {
    const theme = themeSelect.value || null;
    await fetch('/api/themes/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme })
    });
    // The server will broadcast the theme CSS via WebSocket — applyTheme runs from the WS handler
  });

  // Reveal an agent's binary-path input with its checkbox. One handler for every agent
  // that has one, paired by data-agent — the rows are generated from /api/agents.
  overlay.querySelectorAll('.agent-toggle').forEach(cb => {
    const row = overlay.querySelector(`.agent-binary-row[data-agent="${cb.dataset.agent}"]`);
    if (!row) return;
    cb.addEventListener('change', () => { row.style.display = cb.checked ? 'block' : 'none'; });
  });

  // #604: the scheduled default-model free-text field only exists for "Custom…".
  const scheduledModelSelect = overlay.querySelector('#scheduled-default-model');
  const scheduledModelCustom = overlay.querySelector('#scheduled-default-model-custom');
  scheduledModelSelect?.addEventListener('change', () => {
    const custom = scheduledModelSelect.value === '__custom__';
    scheduledModelCustom.style.display = custom ? '' : 'none';
    if (custom) scheduledModelCustom.focus();
  });

  // Claude logins (#748): its own requests, not part of Save — see claude-logins.js.
  mountClaudeLoginsSettings(overlay.querySelector('#claude-logins-settings'));

  // Custom Claude config profiles (#537): add / remove rows + Browse via dir-picker.
  const customConfigsList = overlay.querySelector('#custom-configs-list');
  overlay.querySelector('#add-custom-config')?.addEventListener('click', () => {
    customConfigsList.insertAdjacentHTML('beforeend', customConfigRowHtml());
    customConfigsList.querySelector('.custom-config-row:last-child .cc-name')?.focus();
  });
  customConfigsList?.addEventListener('click', async (ev) => {
    const removeBtn = ev.target.closest('.cc-remove');
    if (removeBtn) { removeBtn.closest('.custom-config-row')?.remove(); return; }
    const browseBtn = ev.target.closest('.cc-browse');
    if (browseBtn) {
      const dirInput = browseBtn.closest('.custom-config-row')?.querySelector('.cc-dir');
      const result = await showDirectoryPicker();
      if (typeof result === 'string' && result && dirInput) dirInput.value = result;
    }
  });

  // The issue pipeline editor (#717). Its three switches ARE the old checkboxes'
  // settings keys; only the layout (order, instructions, custom stages) is new. If the
  // pipeline could not be loaded, the editor is left out and Save leaves those keys alone.
  let wandPipeline = null;
  if (pipelineData && Array.isArray(pipelineData.builtins)) {
    wandPipeline = createPipelineEditor({
      mode: 'global',
      builtins: pipelineData.builtins,
      limits: pipelineData.limits,
      stages: pipelineData.stages.map(({ enabled, ...s }) => (pipelineData.builtins.some(b => b.id === s.id) ? s : { ...s, enabled })),
      switches: { plan: !!pipelineData.plan, review: !!pipelineData.review, merge: !!pipelineData.merge },
    });
    overlay.querySelector('#wand-pipeline-editor').appendChild(wandPipeline.el);
  } else {
    overlay.querySelector('#wand-pipeline-editor').textContent = 'Could not load the issue pipeline.';
  }

  // Wand template reset button
  overlay.querySelector('#wand-template-reset').onclick = async () => {
    if (!confirm('Reset magic wand prompt template to default?')) return;
    const templateInput = overlay.querySelector('#wand-prompt-template');
    templateInput.value = defaultsData.wandPromptTemplate || '';
  };

  // --- Updates section ---
  // Both halves in one string so they can't drift apart: `npm install -g` only replaces the
  // package in npm's prefix, and `deepsteve start` is what deploys it into ~/.deepsteve and
  // restarts the daemon. Running the first without the second leaves the daemon on the old
  // version with a new package sitting unused.
  const NPM_UPDATE_COMMAND = 'npm install -g deepsteve@latest && deepsteve start';
  const updatesBody = overlay.querySelector('#updates-body');
  const updatesCheckBtn = overlay.querySelector('#updates-check-now');
  const updatesActionBtn = overlay.querySelector('#updates-action-btn');
  const autoUpdateApplyRow = overlay.querySelector('#auto-update-apply-row');
  let currentStatus = versionData.status || {
    current: versionData.current,
    latest: versionData.latest,
    updateAvailable: versionData.updateAvailable,
    installSource: { type: 'unknown' },
    gitTreeClean: null,
    checkError: null,
    checkedAt: null,
    releaseNotes: null,
    releaseUrl: null,
    releaseTag: null,
  };

  function renderUpdates() {
    const s = currentStatus || {};
    const src = s.installSource || { type: 'unknown' };
    const releaseHref = safeHref(s.releaseUrl);
    const srcLabel =
      src.type === 'git' ? `git checkout${src.sourcePath ? ` (${escapeHtml(src.sourcePath)})` : ''}` :
      src.type === 'curl' ? 'curl install' :
      src.type === 'npm' ? 'npm (global)' :
      'unknown';
    const statusPill =
      s.checkError ? `<span class="version-status version-failed">Check failed: ${escapeHtml(s.checkError)}</span>` :
      s.latest === null ? `<span class="version-status version-failed">Couldn\u2019t check for updates</span>` :
      s.updateAvailable ? `<span class="version-status version-update">Update available</span>` :
      `<span class="version-status version-ok">Up to date</span>`;

    let notesBlock = '';
    if (s.updateAvailable && s.releaseNotes) {
      notesBlock = `
        <details style="margin-top: 8px;">
          <summary style="cursor: pointer; font-size: 12px; color: var(--ds-text-secondary);">Release notes for ${escapeHtml(s.releaseTag || s.latest || '')}</summary>
          <pre style="white-space: pre-wrap; font-size: 11px; color: var(--ds-text-primary); background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; padding: 8px; margin-top: 6px; max-height: 200px; overflow-y: auto;">${escapeHtml(s.releaseNotes)}</pre>
        </details>`;
    }

    const checkedLabel = s.checkedAt ? ` &middot; checked ${new Date(s.checkedAt).toLocaleString()}` : '';

    // An npm install updates through npm, not through us (#636/#518): the package lives in
    // a prefix we may not own, and `deepsteve start` is what re-deploys it into ~/.deepsteve
    // afterwards. So the command IS the update affordance here — it belongs in the body as
    // selectable text, not on the `title` of a disabled button, which no touch device can
    // reach and nobody can copy from.
    let commandBlock = '';
    if (s.updateAvailable && src.type === 'npm') {
      commandBlock = `
        <div style="margin-top: 8px;">
          <div style="font-size: 11px; color: var(--ds-text-secondary); margin-bottom: 4px;">Update with:</div>
          <code style="display: block; user-select: all; font-size: 11px; color: var(--ds-text-primary); background: var(--ds-bg-primary); border: 1px solid var(--ds-border); border-radius: 4px; padding: 6px 8px; overflow-x: auto; white-space: nowrap;">${escapeHtml(NPM_UPDATE_COMMAND)}</code>
        </div>`;
    }

    updatesBody.innerHTML = `
      <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
        <span style="font-size: 13px;">Version <strong>${escapeHtml(s.current || '?')}</strong></span>
        ${s.updateAvailable && s.latest ? `<span style="font-size: 12px; color: var(--ds-text-secondary);">\u2192 ${escapeHtml(s.latest)}</span>` : ''}
        ${statusPill}
      </div>
      <div style="font-size: 11px; color: var(--ds-text-secondary); margin-top: 4px;">Installed via: ${srcLabel}${checkedLabel}</div>
      ${s.updateAvailable && releaseHref ? `<div style="font-size: 11px; margin-top: 4px;"><a href="${escapeHtml(releaseHref)}" target="_blank" rel="noopener noreferrer" style="color: var(--ds-accent-blue);">View on GitHub</a></div>` : ''}
      ${notesBlock}
      ${commandBlock}
    `;

    // Action button — only shown when an update is available
    updatesActionBtn.style.display = 'none';
    updatesActionBtn.disabled = false;
    updatesActionBtn.title = '';
    if (s.updateAvailable) {
      if (src.type === 'git') {
        updatesActionBtn.style.display = '';
        updatesActionBtn.textContent = 'Pull and restart';
        if (s.gitTreeClean === false) {
          updatesActionBtn.disabled = true;
          updatesActionBtn.title = 'Working tree has uncommitted changes';
        } else if (s.gitTreeClean === null) {
          updatesActionBtn.disabled = true;
          updatesActionBtn.title = 'Could not determine working tree state';
        }
      } else if (src.type === 'curl') {
        updatesActionBtn.style.display = '';
        updatesActionBtn.textContent = 'Update now';
      } else if (src.type === 'npm') {
        // No button at all: commandBlock above carries the whole affordance, and a
        // permanently-disabled one beside it reads as something that broke rather than
        // as something we deliberately don't do.
      } else {
        updatesActionBtn.style.display = '';
        updatesActionBtn.textContent = 'Update unavailable';
        updatesActionBtn.disabled = true;
        updatesActionBtn.title = 'Run ./restart.sh or re-install to enable auto-updates';
      }
    }

    autoUpdateApplyRow.style.display = src.type === 'curl' ? 'flex' : 'none';
  }

  renderUpdates();

  updatesCheckBtn.onclick = async () => {
    updatesCheckBtn.disabled = true;
    updatesCheckBtn.textContent = 'Checking...';
    try {
      const resp = await fetch('/api/version/check', { method: 'POST' });
      const data = await resp.json();
      if (data.status) {
        currentStatus = data.status;
        renderUpdates();
      }
    } catch (e) {
      alert(`Check failed: ${e.message}`);
    } finally {
      updatesCheckBtn.disabled = false;
      updatesCheckBtn.textContent = 'Check now';
    }
  };

  updatesActionBtn.onclick = async () => {
    const src = (currentStatus || {}).installSource || { type: 'unknown' };
    const path = src.type === 'git' ? '/api/update/git-pull' : src.type === 'curl' ? '/api/update/curl-reinstall' : null;
    if (!path) return;
    const verb = src.type === 'git' ? 'pull and restart' : 're-download and reinstall';
    if (!confirm(`Are you sure you want to ${verb}? Your sessions will be preserved.`)) return;
    updatesActionBtn.disabled = true;
    const originalText = updatesActionBtn.textContent;
    updatesActionBtn.textContent = 'Starting...';
    try {
      const resp = await fetch(path, { method: 'POST' });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        alert(`Update failed: ${data.error || resp.status}`);
        updatesActionBtn.disabled = false;
        updatesActionBtn.textContent = originalText;
        return;
      }
      updatesActionBtn.textContent = 'Restarting...';
    } catch (e) {
      alert(`Update failed: ${e.message}`);
      updatesActionBtn.disabled = false;
      updatesActionBtn.textContent = originalText;
    }
  };

  // Keep Updates section in sync with WebSocket broadcasts while the modal is open.
  // Cleanup is handled by the Save/Cancel/overlay click handlers below.
  const versionStatusHandler = (e) => {
    currentStatus = e.detail;
    renderUpdates();
  };
  window.addEventListener('deepsteve:version-status', versionStatusHandler);

  // Shortcut capture: click the button, press a combo. Produces the canonical
  // Meta+Ctrl+Alt+Shift+key string that shortcuts.js parseShortcut() consumes.
  // `serialize` exists because shortcutsHelpShortcut stores a list, not a string.
  const wireShortcutRecorder = (btnSel, inputSel, serialize = (combo) => combo) => {
    const shortcutBtn = overlay.querySelector(btnSel);
    const shortcutInput = overlay.querySelector(inputSel);
    if (!shortcutBtn || !shortcutInput) return;
    shortcutBtn.onclick = () => {
      shortcutBtn.textContent = 'Press key...';
      shortcutBtn.style.borderColor = 'var(--ds-accent-blue)';
      const handler = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) return; // wait for non-modifier
        const parts = [];
        if (e.metaKey) parts.push('Meta');
        if (e.ctrlKey) parts.push('Ctrl');
        if (e.altKey) parts.push('Alt');
        if (e.shiftKey) parts.push('Shift');
        parts.push(e.key.toLowerCase());
        const combo = parts.join('+');
        shortcutInput.value = serialize(combo);
        shortcutBtn.textContent = formatShortcut(combo);
        shortcutBtn.style.borderColor = '';
        document.removeEventListener('keydown', handler, true);
      };
      document.addEventListener('keydown', handler, true);
    };
  };
  wireShortcutRecorder('#command-palette-shortcut-btn', '#command-palette-shortcut');
  // JSON, not a comma-join: a combo can legitimately *be* a comma (Meta+,).
  wireShortcutRecorder('#shortcuts-help-shortcut-btn', '#shortcuts-help-shortcut',
    (combo) => JSON.stringify([combo]));

  // Settings → Tips is the documented way back to the first-run tour (#695). It closes
  // the modal on success, because what it does is open a tab behind this overlay — and
  // reports the failure in place rather than closing onto nothing if the spawn is
  // refused. Nothing to save, so it does not go through the save handler below.
  const tourBtn = overlay.querySelector('#tips-take-tour');
  const tourStatus = overlay.querySelector('#tips-tour-status');
  if (tourBtn) tourBtn.onclick = async () => {
    tourBtn.disabled = true;
    if (tourStatus) tourStatus.textContent = 'Opening…';
    try {
      await Onboarding.startTour({ windowId: getWindowId() });
      Onboarding.markOnboarded();
      window.removeEventListener('deepsteve:version-status', versionStatusHandler);
      overlay.remove();
    } catch (e) {
      if (tourStatus) tourStatus.textContent = e?.message || 'Could not start the tour.';
      tourBtn.disabled = false;
    }
  };

  overlay.querySelector('#settings-cancel').onclick = () => {
    window.removeEventListener('deepsteve:version-status', versionStatusHandler);
    overlay.remove();
  };
  overlay.querySelector('#settings-save').onclick = async () => {
    const selected = overlay.querySelector('input[name="profile"]:checked').value;
    const shellProfile = selected === 'custom' ? customInput.value : selected;
    const newMaxTitle = Number(overlay.querySelector('#max-issue-title-length').value) || 25;
    // The issue pipeline (#717): the switches go to their own settings keys, and the
    // layout is sent as null whenever it equals the default — this Save runs on every
    // settings change, and a materialized default would stop a later shipped default from
    // ever reaching this install. With no editor (the pipeline failed to load) none of
    // the four keys is sent, so nothing is overwritten with a guess.
    const pipelineEdit = wandPipeline ? wandPipeline.read() : null;
    const pipelinePayload = pipelineEdit ? {
      wandPlanMode: !!pipelineEdit.switches.plan,
      issueAutopilot: !!pipelineEdit.switches.merge,
      issueStagesEnabled: !!pipelineEdit.switches.review,
      issuePipeline: pipelineEdit.isDefault ? null : { stages: pipelineEdit.stages },
    } : {};
    const wandPromptTemplate = overlay.querySelector('#wand-prompt-template').value;
    const symlinkWorktreeSettings = overlay.querySelector('#symlink-worktree-settings').checked;
    const cmdTabSwitch = overlay.querySelector('#cmd-tab-switch').checked;
    const cmdTabSwitchHoldMs = Math.max(0, Number(overlay.querySelector('#cmd-tab-switch-hold-ms').value) || 0);
    const commandPaletteEnabled = overlay.querySelector('#command-palette-enabled').checked;
    const commandPaletteShortcut = overlay.querySelector('#command-palette-shortcut').value;
    const shortcutsHelpEnabled = overlay.querySelector('#shortcuts-help-enabled').checked;
    // Stored as JSON (a list of alternates). Fall back to the raw value rather than
    // throwing out of the whole save if it's somehow not parseable — the server's
    // sanitize accepts a bare string too.
    let shortcutsHelpShortcut;
    try {
      shortcutsHelpShortcut = JSON.parse(overlay.querySelector('#shortcuts-help-shortcut').value);
    } catch {
      shortcutsHelpShortcut = overlay.querySelector('#shortcuts-help-shortcut').value;
    }
    const hashCommandsEnabled = overlay.querySelector('#hash-commands-enabled').checked;
    const notifyOnlyWhenAskingChecked = overlay.querySelector('#notify-only-when-asking').checked;
    const contextViewsEnabled = overlay.querySelector('#context-views-enabled').checked;
    const timelapseEnabled = overlay.querySelector('#timelapse-enabled').checked;
    const timelapseIntervalMinutes = Math.max(1, Math.min(60, Math.round(Number(overlay.querySelector('#timelapse-interval').value)) || 5));
    const projectModsEnabled = overlay.querySelector('#project-mods-enabled').checked;
    const metaControlsEnabled = overlay.querySelector('#meta-controls-enabled').checked;
    const overviewDefaultLayout = overlay.querySelector('#overview-default-layout').value;
    // Rebuilt from the rendered rows (#622). Every agent /api/agents knows about has a
    // row, so there's no hand-maintained id list to fall out of sync — that list is what
    // used to omit hermes and silently disable it on every save (#519).
    const prevEnabledAgents = settingsData.enabledAgents || [];
    const enabledAgents = [];
    const renderedAgentIds = new Set();
    for (const cb of overlay.querySelectorAll('.agent-toggle')) {
      renderedAgentIds.add(cb.dataset.agent);
      // A missing binary renders the row disabled+unchecked. Keep its previous
      // membership rather than reading that as "the user turned it off", so
      // reinstalling the binary brings the agent straight back.
      const keep = cb.disabled ? prevEnabledAgents.includes(cb.dataset.agent) : cb.checked;
      if (keep) enabledAgents.push(cb.dataset.agent);
    }
    // Preserve only agents this page never rendered at all (an agent added by a newer
    // server than this page's JS). Must key on "was it rendered", NOT on "is it already
    // in the list" — the latter re-adds every agent the user just unchecked.
    // Appended last because the server derives defaultAgent from the first entry.
    for (const a of prevEnabledAgents) if (!renderedAgentIds.has(a)) enabledAgents.push(a);
    // Overridable binary paths, keyed by the settings name the server sent with the row.
    // Empty is posted as-is: these settings are fallbackOnEmpty, so blanking the field
    // restores the default rather than pinning ''.
    const agentBinaries = {};
    for (const inp of overlay.querySelectorAll('.agent-binary')) {
      if (inp.dataset.setting) agentBinaries[inp.dataset.setting] = inp.value.trim();
    }
    // Custom Claude config profiles (#537): collect rows; drop incomplete ones. Keep the
    // existing id (data-id) so a profile's id is stable across saves (new rows have none;
    // the server assigns one).
    const customAgentConfigs = [...overlay.querySelectorAll('#custom-configs-list .custom-config-row')].map(row => ({
      id: row.dataset.id || undefined,
      name: row.querySelector('.cc-name').value.trim(),
      configDir: row.querySelector('.cc-dir').value.trim(),
    })).filter(c => c.name && c.configDir);
    // Never guess this one. It used to fall back to the literal 'node-pty', so a
    // failed /api/engines fetch (or a select that didn't render) turned an unrelated
    // Settings save into a silent downgrade off the durable engine (#620). Unknown →
    // omit the field; POST /api/settings only touches keys present in the body.
    const selectedEngine = overlay.querySelector('#engine-select')?.value || enginesData.current || null;
    const scrollbackKB = Math.max(1, Math.min(10000, Math.round(Number(overlay.querySelector('#scrollback-kb').value)) || 100));
    const recentSessionsLimit = Math.max(0, Math.min(50, Math.round(Number(overlay.querySelector('#recent-sessions-limit').value)) || 0));
    const autoUpdateCheckEnabled = overlay.querySelector('#auto-update-check-enabled').checked;
    const autoUpdateCheckIntervalHours = Math.max(1, Math.min(168, Number(overlay.querySelector('#auto-update-check-interval-hours').value) || 6));
    const autoUpdateApply = overlay.querySelector('#auto-update-apply').checked;
    const sessionLogEnabled = overlay.querySelector('#session-log-enabled').checked;
    const timecardEnabled = overlay.querySelector('#timecard-enabled').checked;
    // The server rejects anything outside {1,5,15} into `warnings` rather than silently
    // defaulting, so send what the select says and let it be the judge.
    const timecardSampleMinutes = Number(overlay.querySelector('#timecard-sample-minutes').value);
    const scheduledTasksEnabled = overlay.querySelector('#scheduled-tasks-enabled').checked;
    const scheduledTasksOpenInBackground = overlay.querySelector('#scheduled-tasks-open-in-background').checked;
    const agentTabsOpenInBackground = overlay.querySelector('#agent-tabs-open-in-background').checked;
    const scheduledModelChoice = overlay.querySelector('#scheduled-default-model').value;
    const scheduledDefaultModel = scheduledModelChoice === '__custom__'
      ? overlay.querySelector('#scheduled-default-model-custom').value.trim()
      : scheduledModelChoice;
    const scheduledDefaultEffort = overlay.querySelector('#scheduled-default-effort').value;
    const preventSleepWhileActive = overlay.querySelector('#prevent-sleep-while-active').checked;
    const inheritRemoteControl = overlay.querySelector('#inherit-rc-newtab').checked;
    const inheritRemoteControlOnFork = overlay.querySelector('#inherit-rc-fork').checked;
    const settingsPayload = { shellProfile, maxIssueTitleLength: newMaxTitle, ...pipelinePayload, wandPromptTemplate, symlinkWorktreeSettings, cmdTabSwitch, cmdTabSwitchHoldMs, commandPaletteEnabled, commandPaletteShortcut, shortcutsHelpEnabled, shortcutsHelpShortcut, hashCommandsEnabled, notifyOnlyWhenAsking: notifyOnlyWhenAskingChecked, contextViewsEnabled, projectModsEnabled, timelapseEnabled, timelapseIntervalMinutes, metaControlsEnabled, inheritRemoteControl, inheritRemoteControlOnFork, overviewDefaultLayout, enabledAgents, ...agentBinaries, ...(selectedEngine ? { engine: selectedEngine } : {}), scrollbackKB, recentSessionsLimit, autoUpdateCheckEnabled, autoUpdateCheckIntervalHours, autoUpdateApply, sessionLogEnabled, timecardEnabled, timecardSampleMinutes, scheduledTasksEnabled, scheduledTasksOpenInBackground, agentTabsOpenInBackground, scheduledDefaultModel, scheduledDefaultEffort, preventSleepWhileActive, customAgentConfigs };
    let resp = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settingsPayload)
    });
    let result = await resp.json();
    if (!resp.ok && result.error) {
      alert(result.error);
      return;
    }
    maxIssueTitleLength = Math.max(10, Math.min(200, newMaxTitle));
    setCmdHoldModeEnabled(cmdTabSwitch);
    setCmdHoldModeHoldMs(cmdTabSwitchHoldMs);
    setCommandPaletteEnabled(commandPaletteEnabled);
    setCommandPaletteShortcut(commandPaletteShortcut);
    setShortcutsHelpEnabled(shortcutsHelpEnabled);
    setShortcutsHelpShortcut(shortcutsHelpShortcut);
    setHashCommandsEnabled(hashCommandsEnabled);
    notifyOnlyWhenAsking = notifyOnlyWhenAskingChecked;
    setContextViewsEnabled(contextViewsEnabled);
    ProjectViews.render();   // see the settings-broadcast twin: applyFilter() skips it with Projects off
    TabSlot.render();
    ViewCards.render();
    ViewTasks.render();
    setTimelapseEnabled(timelapseEnabled);
    setTimelapseInterval(timelapseIntervalMinutes);
    ProjectMods.refresh();   // the project-mods gate ships with the list, not with settings (#618)
    // Refresh agents data — enabled set and/or custom config profiles (#537) may have
    // changed (custom-config edits aren't reflected in the enabledAgents diff), so just
    // re-fetch. Preserve the current picker selection if it still exists.
    try {
      const agentsResp = await fetch('/api/agents');
      const agentsData = await agentsResp.json();
      window.__deepsteveAgents = agentsData.agents || [];
      const stillExists = window.__deepsteveAgents.some(a => a.id === window.__deepsteveDefaultAgent);
      if (!stillExists) window.__deepsteveDefaultAgent = agentsData.defaultAgent || 'claude';
      refreshEnginesDropdown();
    } catch {}
    window.removeEventListener('deepsteve:version-status', versionStatusHandler);
    overlay.remove();
  };
  overlay.onclick = (e) => {
    if (e.target === overlay) {
      window.removeEventListener('deepsteve:version-status', versionStatusHandler);
      overlay.remove();
    }
  };
  const onEscSettings = (e) => { if (e.key === 'Escape') { e.preventDefault(); window.removeEventListener('deepsteve:version-status', versionStatusHandler); overlay.remove(); } };
  document.addEventListener('keydown', onEscSettings);
  new MutationObserver((_, obs) => { if (!overlay.parentNode) { document.removeEventListener('keydown', onEscSettings); obs.disconnect(); } }).observe(document.body, { childList: true });
});

function updateAppBadge() {
  if (!('setAppBadge' in navigator)) return;
  const count = [...sessions.values()].filter(s => s.hasUnseenActivity).length;
  if (count > 0) navigator.setAppBadge(count);
  else navigator.clearAppBadge();
}

/**
 * Get the current window ID
 */
function getWindowId() {
  return WindowManager.getWindowId();
}

/**
 * Attach to an existing tmux session (raw terminal)
 */
function createTmuxAttachSession(tmuxSessionName) {
  const { cols, rows } = measureTerminalSize();
  const ws = createWebSocket({
    action: 'tmux-attach',
    session: tmuxSessionName,
    name: tmuxSessionName,
    cols,
    rows,
    windowId: getWindowId(),
  });

  // Same reconnect-state tracking as createSession (#556); no tab exists
  // until the session message lands, so the handle starts without a tabId.
  const connHandle = ConnectionStatus.track({ tabId: null });

  let pendingData = [];
  let assignedId = null;

  ws.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
      if (typeof msg !== 'object' || msg === null) throw null;
    } catch {
      const session = assignedId && sessions.get(assignedId);
      if (session) {
        session.term.write(e.data);
      } else {
        pendingData.push(e.data);
      }
      return;
    }

    if (msg.type === 'session') {
      assignedId = msg.id;
      ws.serverSupportsPing = !!msg.pingPong; // wake-probe capability (#563)
      ws.setSessionId(msg.id);
      connHandle.setSessionId(msg.id);
      initTerminal(msg.id, ws, null, msg.name || tmuxSessionName, { pendingData, cols, rows });
      pendingData = [];
      const sess = sessions.get(msg.id);
      if (sess) {
        sess.connHandle = connHandle; // so killSession/sendToWindow can untrack
        if (msg.engineType) sess.engineType = msg.engineType;
      }
    } else if (msg.type === 'error') {
      alert(msg.message || 'Failed to attach to tmux session');
      connHandle.untrack();
      ws.close();
    }
  };

  ws.onreconnecting = () => {
    connHandle.noteReconnecting();
    const session = assignedId ? sessions.get(assignedId) : null;
    // A handshake actually went out, so this is an ordinary outage again — drop the
    // refused label, the same handover connection-status.js does for the tab badge.
    if (session) {
      session.container.classList.remove('auth-blocked');
      session.container.classList.add('reconnecting');
    }
  };

  // #677: the gate refused to emit a handshake — server up, our cookie rejected. The
  // container gets both classes: `reconnecting` draws the dimming overlay, `auth-blocked`
  // overrides its "Reconnecting..." label, which would otherwise promise that waiting
  // fixes this. It doesn't; a reload does, and #676's banner offers that button.
  ws.onunauthed = () => {
    connHandle.noteBlocked();
    const session = assignedId ? sessions.get(assignedId) : null;
    if (session) session.container.classList.add('reconnecting', 'auth-blocked');
  };

  ws.onreconnected = () => {
    connHandle.noteReconnected();
    const session = assignedId ? sessions.get(assignedId) : null;
    if (session) session.container.classList.remove('reconnecting', 'auth-blocked');
  };
}

/**
 * A tab's project-view filings (#726) as persisted — `{slug: true|false}` or undefined. The
 * per-tab store first (it is this tab's truth), then the window's cross-tab list.
 */
function storedViews(id) {
  return getTabSessions().find(s => s.id === id)?.views
    || SessionStore.getWindowSessions(getWindowId()).find(s => s.id === id)?.views
    || undefined;
}

/** The tab kind a project view's `kinds` rule matches on (#726), or null while unknown. */
function tabKind(s) {
  if (s.type === 'mod-tab' || s.type === 'display-tab' || s.type === 'project-mod') return s.type;
  if (!s.agentType) return null;
  return s.agentType === 'terminal' || s.agentType === 'tmux-attach' ? 'terminal' : 'agent';
}

/**
 * Create a new terminal session
 */
function createSession(cwd, existingId = null, isNew = false, opts = {}) {
  const { cols, rows } = measureTerminalSize();
  // Project views (#726): every tab the user opens in this window goes through here with
  // isNew, and is filed into the view they are looking at — a fork, into its parent's views.
  if (isNew && opts.views === undefined) {
    opts = { ...opts, views: opts.fork ? ProjectViews.spawnJoins({ openerId: opts.fork }) : ProjectViews.activeJoins() };
  }
  // Custom Claude config profiles (#537): a profile is picked as agentType 'config:<pid>'.
  // Resolve it here (the single WS-creation choke point) into a real agentType:'claude'
  // plus a configProfile param the server maps to a CLAUDE_CONFIG_DIR.
  let agentType = opts.agentType;
  let configProfile;
  if (typeof agentType === 'string' && agentType.startsWith('config:')) {
    configProfile = agentType.slice('config:'.length);
    agentType = 'claude';
  }
  const ws = createWebSocket({ id: existingId, cwd, isNew, worktree: opts.worktree, fresh: opts.fresh, name: opts.name, planMode: opts.planMode, issue: !!opts.issue, agentType, configProfile, cols, rows, windowId: getWindowId(), fork: opts.fork, rcParent: opts.rcParent, noRestore: opts.noRestore });

  // Reconnect state lives on this handle, not the sessions map (#556): the map
  // entry only exists after the first {type:'session'} message, so a connect
  // that never succeeds would otherwise be invisible. Restores carry the
  // requested id so the dot lands on their placeholder tab; brand-new creates
  // stay off the reconnect banner pre-session — that outage belongs to the
  // pending-create banner below.
  const connHandle = ConnectionStatus.track({ tabId: existingId, bannerEligible: !isNew });

  // Promise that resolves when the session is fully initialized (terminal created)
  let resolveReady;
  const ready = new Promise(r => { resolveReady = r; });

  // A brand-new session has no tab until the server answers — surface a
  // "server unreachable" banner if the first connect doesn't land quickly (#563).
  const pendingCreate = isNew ? trackPendingCreate(ws, resolveReady, connHandle) : null;

  // Buffer terminal data that arrives before the terminal is created
  let pendingData = [];
  let hasScrollback = false;
  let assignedId = null; // session ID assigned by server

  ws.onmessage = (e) => {
    // Try to parse as JSON control message
    let msg;
    try {
      msg = JSON.parse(e.data);
      if (typeof msg !== 'object' || msg === null) throw null;
    } catch {
      // Not a JSON control message - pass to terminal (or buffer if not yet created)
      // Stamp the first byte for the restore beacon (see reportRestoreTiming). Taken here,
      // ahead of the branch, so buffered-before-the-terminal-exists still counts as arrival.
      const paintKey = assignedId || existingId;
      if (paintKey && !firstDataAt.has(paintKey)) firstDataAt.set(paintKey, performance.now());
      const session = [...sessions.values()].find(s => s.ws === ws);
      if (session) {
        session.term.write(e.data);
        // Forward to data listeners (e.g. VR mirror terminal)
        if (assignedId) {
          const listeners = window.__deepsteve._dataListeners?.get(assignedId);
          if (listeners) for (const cb of listeners) try { cb(e.data); } catch {}
        }
      } else {
        pendingData.push(e.data);
      }
      return;
    }

    // Valid JSON control message - handle (never write to terminal)
    try {
      if (msg.type === 'session') {
        assignedId = msg.id;
        if (pendingCreate) pendingCreate.settle();
        // Reject unexpected duplicates: another window already has this session.
        // Exempt isNew sessions (#554): their id is client-minted, so no other tab
        // can legitimately hold it — an existing client can only be this tab's own
        // not-yet-reaped dead socket from a prior create attempt, and closing here
        // would kill the retry loop and orphan the shell.
        if (!isNew && msg.existingClients > 0 && !opts.allowDuplicate) {
          console.log(`[createSession] Rejecting duplicate session ${msg.id} (${msg.existingClients} existing client(s))`);
          connHandle.untrack();
          ws.close();
          resolveReady(null);
          return;
        }
        // Update reconnect URL to use the assigned session ID
        ws.setSessionId(msg.id);
        connHandle.setSessionId(msg.id);
        ws.serverSupportsPing = !!msg.pingPong; // wake-probe capability (#563)
        hasScrollback = msg.scrollback || false;
        // If server assigned a different ID than requested, update the per-tab session id
        if (existingId && msg.id !== existingId) {
          SessionStores.updateId(existingId, msg.id);
        }
        // Check if this WebSocket already has a session (reconnect case)
        const existingSession = [...sessions.entries()].find(([, s]) => s.ws === ws);
        if (!existingSession) {
          // Use client-provided name, or fall back to server-persisted name
          const sessionName = opts.name || msg.name;
          // views + agentType ride in now (#726), not after: initTerminal focuses the tab, and
          // whether it is in the selected view has to be answerable by then.
          initTerminal(msg.id, ws, cwd, sessionName, { hasScrollback, pendingData, restoreActive: opts.restoreActive, background: opts.background, cols, rows, views: opts.views, agentType: msg.agentType, projectAgent: msg.projectAgent || null, slot: msg.slot || null });
          resolveReady(msg.id);
          if (opts.loading) {
            const sess = sessions.get(msg.id);
            if (sess) showLoadingBanner(msg.id, sess.container);
          }
          if (opts.initialPrompt) {
            // Forward `loading` so the server marks this shell as a loading session
            // (blocks input + emits prompt-submitted to dismiss the banner) for the
            // client-initiated issue-start path, mirroring /api/start-issue (#495).
            ws.sendJSON({ type: 'initialPrompt', text: opts.initialPrompt, loading: opts.loading });
          } else if (opts.issue) {
            // Wand picker (#642): the server renders wandPromptTemplate from these
            // fields. Same `loading` contract as initialPrompt above. `autopilot` is
            // sent only when the picker's checkbox was touched (#717) — absent, the
            // server applies the issue pipeline's merge switch for this repo.
            ws.sendJSON({ type: 'issue', issue: opts.issue, loading: opts.loading, ...(opts.autopilot != null ? { autopilot: !!opts.autopilot } : {}) });
          }
          // Apply persisted waiting state from the server. This restores the
          // busy/idle flag after a reconnect so close-confirm and the hash
          // commands overlay see the correct state. Do NOT raise the badge or
          // notification here — a reconnect restoring existing state is not
          // new activity the user has missed.
          // A session can be asking while it works: an agent waiting on a decision tab.
          if (msg.waitingForInput || msg.asking) {
            const sess = sessions.get(msg.id);
            if (sess) {
              if (msg.waitingForInput) sess.waitingForInput = true;
              sess.asking = msg.asking || null;
              TabManager.updateAsking(msg.id, sess.asking);
              updateTitle();
              if (msg.waitingForInput && msg.id === activeId) setHashCommandsWaiting(true);
              notifyTabsChanged();
            }
          }
        }
        // Expose the reconnect handle to close paths outside this closure
        // (killSession, sendToWindow) — a teardown mid-outage must untrack it
        // or the connection-lost banner would be pinned forever.
        const connSess = sessions.get(msg.id);
        if (connSess) connSess.connHandle = connHandle;
        // The server re-sends these on every (re)connect, so a page reload restores
        // what the tab context menu needs to render the Autopilot item (#643).
        {
          const sess = sessions.get(msg.id);
          if (sess) {
            sess.worktree = msg.worktree || null;
            sess.autopilot = !!msg.autopilot;
            // What a view's `autonomous` rule and its toggle read.
            sess.autonomous = !!msg.autonomous;
            sess.mergeBlock = msg.mergeBlock || null;
            sess.projectAgent = msg.projectAgent || null;
            sess.slot = msg.slot || null;
          }
        }
        // `worktree` is what a view's `worktree` rule reads, so a footer or header can only be
        // decided now.
        renderViewRows();
        // Painted from the (re)connect payload, not only from the live event: the state
        // is persisted server-side, so a page reload — or a ./restart.sh — must bring the
        // glyph back rather than waiting for the next merge to fail again.
        TabManager.updateMergeBlocked(msg.id, !!msg.mergeBlock);
        TabManager.updateAutonomous(msg.id, !!msg.autonomous);
        // Track engineType and claudeSessionId for session verification (after initTerminal
        // so SessionStores.add has already created the entry)
        if (msg.engineType) {
          const sess = sessions.get(msg.id);
          if (sess) sess.engineType = msg.engineType;
          // engineType tracked on session object (tooltip shows tab name, set by TabManager)
        }
        if (msg.claudeSessionId) {
          SessionStores.setClaudeSessionId(msg.id, msg.claudeSessionId);
        }
        // agentType has always been on this message; nothing read it until #672.
        // It is what decides whether the tab gets a History glyph — only Claude
        // Code keeps a transcript on disk, so only its tabs have one to show.
        if (msg.agentType) {
          const sess = sessions.get(msg.id);
          if (sess) sess.agentType = msg.agentType;
          TabManager.updateHistoryAffordance(msg.id, msg.agentType === 'claude');
          if (msg.agentType === 'claude') SessionHistory.adopt(msg.id);
        }
      } else if (msg.type === 'close-tab') {
        if (assignedId) killSession(assignedId);
      } else if (msg.type === 'gone') {
        // `gone` now also answers a *reconnect* whose session was closed meanwhile
        // (#603), so the tab may already be fully built. Tear it down properly in
        // that case; on the original initial-connect path there is no session yet.
        if (sessions.has(msg.id)) {
          killSession(msg.id);
        } else {
          connHandle.untrack();
          SessionStores.remove(getWindowId(), msg.id);
          TabManager.removeTab(msg.id);
        }
        // Close the wrapper, not just the socket: without this the retry loop never
        // sees `closed` and re-dials the same dead id forever.
        ws.close();
        resolveReady(null);
      } else if (msg.type === 'error') {
        // The server refused this connect — #632's missing cwd, or any spawn failure —
        // and has closed its side. This message used to have no branch at all, so it
        // was parsed, matched against nothing, and dropped. Tear down the way `gone`
        // does, and SAY WHY.
        //
        // settle() is not optional: without it trackPendingCreate's 1500ms timer still
        // fires and pins "Server unreachable — your new session will open when it
        // reconnects…" over a create the server has definitively refused.
        if (pendingCreate) pendingCreate.settle();
        showSessionErrorBanner(msg.message || 'The server refused to start this session.');
        const failedId = assignedId || existingId;
        if (failedId && sessions.has(failedId)) {
          killSession(failedId);
        } else {
          connHandle.untrack();
          if (existingId) {
            SessionStores.remove(getWindowId(), existingId);
            TabManager.removeTab(existingId);
          }
        }
        // Removing the placeholder loses nothing: the server kept its saved record,
        // so a refused restore still appears in the restore modal (flagged there).
        ws.close();
        resolveReady(null);
      } else if (msg.type === 'theme') {
        applyTheme(msg.css || '');
      } else if (msg.type === 'settings') {
        applySettings(msg);
      } else if (msg.type === 'skills-changed') {
        ModManager.handleSkillsChanged(msg.enabledSkills);
      } else if (msg.type === 'mod-changed') {
        ModManager.handleModChanged(msg.modId);
      } else if (msg.type === 'merge-block') {
        // Its own message rather than a field on `state`: that one is the waiting flag,
        // which flips on every turn, and a merge outcome changes a handful of times a day.
        const entry = [...sessions.entries()].find(([, s]) => s.ws === ws);
        if (entry) {
          const [sid, s] = entry;
          s.mergeBlock = msg.mergeBlock || null;
          TabManager.updateMergeBlocked(sid, !!msg.mergeBlock);
          notifyTabsChanged();
        }
      } else if (msg.type === 'autonomous') {
        // `#autonomous` took effect, or the agent stopped without closing its session.
        const entry = [...sessions.entries()].find(([, s]) => s.ws === ws);
        if (entry) {
          const [sid, s] = entry;
          s.autonomous = !!msg.autonomous;
          TabManager.updateAutonomous(sid, s.autonomous);
          if (s.autonomous && sid === activeId) tabAwayFromAutonomous(sid);
          // A view's `autonomous` rule hides it or brings it back, and its toggle recounts.
          notifyTabsChanged();
        }
      } else if (msg.type === 'state') {
        const entry = [...sessions.entries()].find(([, s]) => s.ws === ws);
        if (entry) {
          const [sid, s] = entry;
          s.waitingForInput = msg.waiting;
          // The daemon decides what is asking; a decision tab keeps it on while the agent works.
          s.asking = msg.asking || null;
          TabManager.updateAsking(sid, s.asking);
          SessionHistory.refresh(sid);
          if (sid === activeId) setHashCommandsWaiting(msg.waiting);
          s.scrollControl.syncViewport();
          if (msg.waiting && activeId !== sid) {
            s.hasUnseenActivity = true;
          }
          TabManager.updateBadge(sid, s.hasUnseenActivity);
          updateTitle();
          updateAppBadge();
          if (msg.waiting) {
            showNotification(sid, s.name || getDefaultTabName(s.cwd), s.asking);
          }
          notifyTabsChanged();
        }
      } else if (msg.type === 'asking') {
        // The question changed while the session stayed waiting: a dialog appeared over an
        // idle composer, a multi-question dialog moved on, or Esc took it away.
        const entry = [...sessions.entries()].find(([, s]) => s.ws === ws);
        if (entry) {
          const [sid, s] = entry;
          const wasAsking = !!s.asking;
          s.asking = msg.asking || null;
          TabManager.updateAsking(sid, s.asking);
          // News only when it STARTS asking. The next tab of a multi-question dialog is the
          // same conversation you are already in, and alerting on it is noise.
          const started = !!s.asking && !wasAsking;
          if (started && activeId !== sid) {
            s.hasUnseenActivity = true;
            TabManager.updateBadge(sid, true);
            updateAppBadge();
          }
          updateTitle();
          if (started) showNotification(sid, s.name || getDefaultTabName(s.cwd), s.asking);
          notifyTabsChanged();
        }
      } else if (msg.type === 'tasks') {
        ModManager.notifyTasksChanged(msg.tasks);
      } else if (msg.type === 'scheduled-tasks') {
        ModManager.notifyScheduledTasksChanged();
        refreshScheduledHistory();
      } else if (msg.type === 'contexts') {
        // Unified groups (#526): update the tab-strip rail and any panel subscribers.
        applyServerContexts(msg.contexts, msg.lists);
        ModManager.notifyContextsChanged(msg.contexts);
        // A rename/archive/reorder changes the run-history grid's row hierarchy,
        // not just its cells — so it needs this branch too (#633).
        refreshScheduledHistory();
        // Adding a folder to a project changes which repos the server scans for project
        // mods, so that repo's existing mods only appear once the list is refetched (#703).
        ProjectMods.refresh();
        ProjectViews.refresh();   // …and its views (#726), found by the same scan
      } else if (msg.type === 'project-mods') {
        // Payload-less ping (#618) — refetch and re-derive all three surfaces. Project views
        // (#726) share the scan and the ping.
        ProjectMods.refresh();
        ProjectViews.refresh();
      } else if (msg.type === 'view-tasks') {
        ViewTasks.onPing(msg.contextId);   // a task board changed, in this window or another
      } else if (msg.type === 'custom-label') {
        ViewHeader.onCustomLabel(msg.id, msg.customLabel);   // set or cleared in some window
        ViewTasks.onCustomLabel(msg.id, msg.customLabel);    // …and a lone tab's card is titled with it
        tileLabels.onCustomLabel(msg.id, msg.customLabel);   // …and so is its overview tile
        ProjectLayout.onCustomLabel(msg.id, msg.customLabel); // …and its desktop icon
      } else if (msg.type === 'session-tasks') {
        tileLabels.onSessionTasks(msg.tasks);   // a tab said which task it is on, or the task changed
      } else if (msg.type === 'agent-chat') {
        ModManager.notifyAgentChatChanged(msg.channels);
      } else if (msg.type === 'browser-eval-request') {
        if (msg.targetWindowId && msg.targetWindowId !== WindowManager.getWindowId()) return;
        if (!processedBrowserRequests.has(msg.requestId)) {
          processedBrowserRequests.add(msg.requestId);
          setTimeout(() => processedBrowserRequests.delete(msg.requestId), 15000);
          ModManager.notifyBrowserEvalRequest(msg);
        }
      } else if (msg.type === 'browser-console-request') {
        if (msg.targetWindowId && msg.targetWindowId !== WindowManager.getWindowId()) return;
        if (!processedBrowserRequests.has(msg.requestId)) {
          processedBrowserRequests.add(msg.requestId);
          setTimeout(() => processedBrowserRequests.delete(msg.requestId), 15000);
          ModManager.notifyBrowserConsoleRequest(msg);
        }
      } else if (msg.type === 'screenshot-capture-request') {
        if (msg.targetWindowId && msg.targetWindowId !== WindowManager.getWindowId()) return;
        if (!processedBrowserRequests.has(msg.requestId)) {
          processedBrowserRequests.add(msg.requestId);
          setTimeout(() => processedBrowserRequests.delete(msg.requestId), 60000);
          ModManager.notifyScreenshotCaptureRequest(msg);
        }
      } else if (msg.type === 'screenshot-added' || msg.type === 'screenshot-deleted') {
        ModManager.notifyScreenshotEvent(msg);
      } else if (msg.type === 'scene-update-request') {
        if (msg.targetWindowId && msg.targetWindowId !== WindowManager.getWindowId()) return;
        if (!processedBrowserRequests.has(msg.requestId)) {
          processedBrowserRequests.add(msg.requestId);
          setTimeout(() => processedBrowserRequests.delete(msg.requestId), 60000);
          ModManager.notifySceneUpdateRequest(msg);
        }
      } else if (msg.type === 'scene-query-request') {
        if (msg.targetWindowId && msg.targetWindowId !== WindowManager.getWindowId()) return;
        if (!processedBrowserRequests.has(msg.requestId)) {
          processedBrowserRequests.add(msg.requestId);
          setTimeout(() => processedBrowserRequests.delete(msg.requestId), 60000);
          ModManager.notifySceneQueryRequest(msg);
        }
      } else if (msg.type === 'scene-snapshot-request') {
        if (msg.targetWindowId && msg.targetWindowId !== WindowManager.getWindowId()) return;
        if (!processedBrowserRequests.has(msg.requestId)) {
          processedBrowserRequests.add(msg.requestId);
          setTimeout(() => processedBrowserRequests.delete(msg.requestId), 60000);
          ModManager.notifySceneSnapshotRequest(msg);
        }
      } else if (msg.type === 'baby-browser-request') {
        if (msg.targetWindowId && msg.targetWindowId !== WindowManager.getWindowId()) return;
        if (!processedBrowserRequests.has(msg.requestId)) {
          processedBrowserRequests.add(msg.requestId);
          setTimeout(() => processedBrowserRequests.delete(msg.requestId), 15000);
          ModManager.notifyBabyBrowserRequest(msg);
        }
      }
    } catch (err) {
      console.error('Error handling control message:', err);
    }
  };

  ws.onerror = () => {
    // Don't wipe session storage on WS error — the server might just be restarting.
    // Sessions will be cleaned up if the server responds with 'gone' on reconnect.
    console.log('[ws] error for session', existingId, '— keeping in storage for reconnect');
  };

  ws.onreconnecting = () => {
    connHandle.noteReconnecting();
    // Full-container overlay for an established session (active tab only —
    // the tab dot and banner via connHandle cover everything else).
    const session = assignedId ? sessions.get(assignedId) : null;
    // See the twin in createTmuxAttachSession: a real handshake means this is no longer
    // a refusal, so the "Signed out" label hands back to "Reconnecting...".
    if (session) {
      session.container.classList.remove('auth-blocked');
      session.container.classList.add('reconnecting');
    }
  };

  // #677: refused, not merely dropped. See the twin in createTmuxAttachSession.
  ws.onunauthed = () => {
    connHandle.noteBlocked();
    const session = assignedId ? sessions.get(assignedId) : null;
    if (session) session.container.classList.add('reconnecting', 'auth-blocked');
  };

  ws.onreconnected = () => {
    connHandle.noteReconnected();
    const session = assignedId ? sessions.get(assignedId) : null;
    if (session) {
      session.container.classList.remove('reconnecting', 'auth-blocked');
      // ResizeObserver handles fit; just request redraw from server
      ws.send(JSON.stringify({ type: 'redraw' }));
      // After a daemon restart the PTY is respawned at the cols/rows frozen into
      // the WS URL at creation time — stale if the window was resized since. A
      // bare resize to the live xterm dims forces a SIGWINCH redraw when they
      // differ, and is a no-op when they match (#566). redraw is a server no-op
      // for the node-pty path, so this is what actually repairs stale sizing.
      ws.send(JSON.stringify({ type: 'resize', cols: session.term.cols, rows: session.term.rows }));
      session.scrollControl.scrollToBottom();
    }
    ModManager.notifyWSReconnected();
  };

  return ready;
}

/**
 * Pending new-session banner (#563).
 *
 * A brand-new session is a WS connect: while the server is unreachable the
 * wrapper's retry loop silently queues the create, and the tab only appears
 * when a {type:'session'} message finally lands — possibly minutes later, with
 * zero feedback in between. This page-level banner makes that pending state
 * visible and cancellable. One banner is shared by all pending creates.
 */
const pendingCreates = new Set();
let pendingBannerEl = null;
let pendingBannerTicker = null;

/**
 * The label, with the running elapsed time (#681). Without it the text is identical
 * at 2 seconds and at 2 minutes and the only cue is a spinner, which says "something
 * is happening" rather than "this has been stuck for a while".
 *
 * With several creates pending we show the OLDEST — that is the number that says how
 * bad it is, and it is the one that keeps growing.
 */
function renderPendingBannerLabel() {
  if (!pendingBannerEl || pendingCreates.size === 0) return;
  let oldest = Infinity;
  for (const p of pendingCreates) if (p.startedAt < oldest) oldest = p.startedAt;
  const elapsed = formatElapsed(Date.now() - oldest);
  pendingBannerEl.querySelector('.pending-session-banner-label').textContent =
    pendingCreates.size > 1
      ? `Server unreachable — ${pendingCreates.size} new sessions will open when it reconnects… (${elapsed})`
      : `Server unreachable — your new session will open when it reconnects… (${elapsed})`;
}

// The reconnect banner (#556) sits in the same spot as the pending-create
// banner and the auth banner (#676), and says less than either, so it yields to
// both. Two independent writers of one boolean is last-writer-wins, so every
// setSuppressed call goes through here and reads both conditions.
function syncBannerSuppression() {
  ConnectionStatus.setSuppressed(pendingCreates.size > 0 || !!isAuthLost());
}

function updatePendingBanner() {
  // Every add/settle/cancel funnels through here.
  syncBannerSuppression();
  if (pendingCreates.size === 0) {
    // The only teardown site. settle(), cancel() and the {type:'error'} handler all
    // funnel here, so stopping the ticker once here is what keeps a 1s interval from
    // being left running behind a banner that is gone.
    clearInterval(pendingBannerTicker);
    pendingBannerTicker = null;
    if (pendingBannerEl) { pendingBannerEl.remove(); pendingBannerEl = null; }
    return;
  }
  if (!pendingBannerEl) {
    pendingBannerEl = document.createElement('div');
    pendingBannerEl.className = 'pending-session-banner';
    const spinner = document.createElement('span');
    spinner.className = 'loading-banner-spinner';
    const label = document.createElement('span');
    label.className = 'pending-session-banner-label';
    const btn = document.createElement('button');
    btn.className = 'pending-session-banner-cancel';
    btn.textContent = 'Cancel';
    btn.addEventListener('click', () => {
      for (const p of [...pendingCreates]) p.cancel();
    });
    pendingBannerEl.append(spinner, label, btn);
    document.body.appendChild(pendingBannerEl);
  }
  // Render once now so the banner never appears without a value, then tick. Guarded
  // so a second pending create doesn't stack a second interval.
  renderPendingBannerLabel();
  if (!pendingBannerTicker) pendingBannerTicker = setInterval(renderPendingBannerLabel, 1000);
}

// Arms a delayed banner for a brand-new session's first connect. Returns a
// handle: settle() when the session arrives, cancel() aborts the attempt.
function trackPendingCreate(ws, resolveReady, connHandle) {
  const entry = {
    // When the create was ATTEMPTED, not when the banner arms. The 1500ms delay below
    // is presentation; a timer that opens at 0s after 1.5s of waiting is the same
    // dishonesty in a smaller form (#681).
    startedAt: Date.now(),
    timer: null,
    settle() {
      clearTimeout(entry.timer);
      pendingCreates.delete(entry);
      updatePendingBanner();
    },
    cancel() {
      entry.settle();
      connHandle.untrack(); // ws.close() stops retries without ever firing onreconnected
      ws.close(); // wrapper close also stops the retry loop
      resolveReady(null);
    },
  };
  // Only surface the banner if the connect hasn't succeeded quickly — a healthy
  // server answers in milliseconds and needs no UI.
  entry.timer = setTimeout(() => {
    pendingCreates.add(entry);
    updatePendingBanner();
  }, 1500);
  return entry;
}

/**
 * Persistent banner for a session the server REFUSED to start (#632) — most often
 * a cwd that no longer exists. Until this existed the server's `{type:'error'}` was
 * parsed, matched against nothing, and dropped, so a deleted repo just became a
 * silent $HOME shell (under tmux) or a tab that vanished (under node-pty).
 *
 * Deliberately not alert(): "Restore All" over a deleted repo refuses N sessions at
 * once, and N modal alerts each block the event loop while the other sockets close.
 * Deliberately not showToast(): it auto-hides after 1.3s and is pointer-events:none,
 * and you cannot read — let alone copy — a filesystem path in 1.3s. Dedupe by message
 * is what turns one deleted repo with eight tabs into one line.
 */
const sessionErrors = new Set();
let sessionErrorBannerEl = null;

function showSessionErrorBanner(message) {
  if (sessionErrors.has(message)) return;
  sessionErrors.add(message);
  if (!sessionErrorBannerEl) {
    sessionErrorBannerEl = document.createElement('div');
    sessionErrorBannerEl.className = 'session-error-banner';
    const list = document.createElement('div');
    list.className = 'session-error-banner-list';
    const btn = document.createElement('button');
    btn.className = 'session-error-banner-dismiss';
    btn.textContent = 'Dismiss';
    btn.addEventListener('click', () => {
      sessionErrors.clear();
      sessionErrorBannerEl.remove();
      sessionErrorBannerEl = null;
    });
    sessionErrorBannerEl.append(list, btn);
    document.body.appendChild(sessionErrorBannerEl);
  }
  const line = document.createElement('div');
  line.className = 'session-error-banner-line';
  line.textContent = message;
  sessionErrorBannerEl.querySelector('.session-error-banner-list').appendChild(line);
}

/**
 * Banner for a daemon running a Node.js with a known security hole (#745), read from
 * `/api/version`'s `node` field at page load. Before this the verdict went only to the daemon
 * log, which nobody reads. The server writes the advisory text; this only lays it out.
 *
 * Lowest z-index of the page-level banners: it shares their spot, and while one of those is
 * up it is the better explanation of what the user is looking at. Dismiss lasts for this page
 * load only — the hole is still there after a reload, so the banner is too.
 */
let nodeAdvisoryBannerEl = null;

function showNodeAdvisoryBanner(node) {
  const advisories = Array.isArray(node?.advisories) ? node.advisories : [];
  if (!advisories.length || nodeAdvisoryBannerEl) return;
  nodeAdvisoryBannerEl = document.createElement('div');
  nodeAdvisoryBannerEl.className = 'node-advisory-banner';
  nodeAdvisoryBannerEl.setAttribute('role', 'alert');
  const list = document.createElement('div');
  list.className = 'node-advisory-banner-list';
  const addLine = (text, href) => {
    const line = document.createElement('div');
    line.className = 'node-advisory-banner-line';
    line.textContent = text;
    if (href) {
      const a = document.createElement('a');
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = 'Advisory';
      line.append(' ', a);
    }
    list.appendChild(line);
  };
  for (const adv of advisories) addLine(`Security: ${adv.message}`, adv.url);
  if (advisories.some(a => a.blocksProxy)) addLine('Baby Browser\'s web proxy is off until then.');
  if (node.execPath) addLine(`Deep Steve runs ${node.execPath} — restart it after upgrading.`);
  const btn = document.createElement('button');
  btn.className = 'node-advisory-banner-dismiss';
  btn.textContent = 'Dismiss';
  btn.addEventListener('click', () => {
    nodeAdvisoryBannerEl.remove();
  });
  nodeAdvisoryBannerEl.append(list, btn);
  document.body.appendChild(nodeAdvisoryBannerEl);
}

/**
 * Global connection-lost banner (#556). Rendered by ConnectionStatus once any
 * session's socket has been down past the grace period — including a socket
 * whose first connect never succeeded, which has no sessions entry, no
 * container, and (for restores) only a placeholder tab. Same recipe as the
 * pending-create banner above; no Cancel because retry is automatic.
 */
let reconnectBannerEl = null;

function renderReconnectBanner(count) {
  if (count === 0) {
    if (reconnectBannerEl) { reconnectBannerEl.remove(); reconnectBannerEl = null; }
    return;
  }
  if (!reconnectBannerEl) {
    reconnectBannerEl = document.createElement('div');
    reconnectBannerEl.className = 'reconnect-banner';
    const spinner = document.createElement('span');
    spinner.className = 'loading-banner-spinner';
    const label = document.createElement('span');
    label.className = 'reconnect-banner-label';
    reconnectBannerEl.append(spinner, label);
    document.body.appendChild(reconnectBannerEl);
  }
  reconnectBannerEl.querySelector('.reconnect-banner-label').textContent =
    count > 1
      ? `Connection lost — reconnecting ${count} sessions…`
      : 'Connection lost — reconnecting…';
}

// Per-connection reconnect state (#556): drives the tab-strip dot and the
// banner above. Handles are created in createSession/createTmuxAttachSession
// at ws-creation time — before any sessions-map entry exists, which is exactly
// when the old container-class overlay could not fire.
const ConnectionStatus = createConnectionTracker({
  setTabIndicator: (tabId, on) => TabManager.updateReconnecting(tabId, on),
  setTabBlocked: (tabId, on) => TabManager.updateAuthBlocked(tabId, on),
  renderBanner: renderReconnectBanner,
});

/**
 * Auth-lost banner (#676). A tab whose ds_auth cookie has gone stale gets a 401
 * on every request, and until now said nothing: each caller swallowed its own
 * failure and the pollers kept hammering. api.js's fetch watch reports the
 * status, auth-heal decides what it means, and this renders the one thing the
 * user can act on.
 *
 * Not dismissible and not a toast: nothing in the tab works until it is fixed.
 * auth-heal already attempts one silent reload per minute; this is what shows
 * when that reload did not take (or is on cooldown), plus the button to do it
 * by hand. forcePageReload, not location.reload() — Firefox blocks the latter
 * while a beforeunload handler is registered, and app.js registers one.
 */
let authBannerEl = null;

function renderAuthBanner(status) {
  if (!status) {
    if (authBannerEl) { authBannerEl.remove(); authBannerEl = null; }
    // The socket comes back with the cookie; hand the spot back to #556.
    syncBannerSuppression();
    return;
  }
  // A "Connection lost — reconnecting…" banner in the same spot would be both
  // wrong (the server is up) and useless (it never will reconnect).
  syncBannerSuppression();
  if (!authBannerEl) {
    authBannerEl = document.createElement('div');
    authBannerEl.className = 'auth-banner';
    const label = document.createElement('span');
    label.className = 'auth-banner-label';
    authBannerEl.appendChild(label);
    document.body.appendChild(authBannerEl);
  }
  authBannerEl.querySelector('.auth-banner-label').textContent = authMessage(status);
  // Rebuilt per render rather than only on create, because the status can change under
  // a live banner: 401 → AUTH_RELOADING when the heal fires, and back again if its
  // watchdog trips (#677). A button left over from the previous status offers a remedy
  // that no longer applies.
  //
  // Absent for 403 — a Host/Origin misconfiguration reloading cannot fix — and for
  // AUTH_RELOADING, where the reload is already happening and a button would just invite
  // the user to race it.
  authBannerEl.querySelector('.auth-banner-reload')?.remove();
  if (status !== 403 && status !== AUTH_RELOADING) {
    const btn = document.createElement('button');
    btn.className = 'auth-banner-reload';
    btn.textContent = 'Reload';
    btn.addEventListener('click', () => forcePageReload());
    authBannerEl.appendChild(btn);
  }
}

onAuthLost(renderAuthBanner);

/**
 * A keystroke went nowhere because the socket wasn't OPEN (#677).
 *
 * Throttled hard: a user who has noticed nothing is happening keeps typing, and one toast
 * per character would be its own kind of broken. The tab badge and the banner are the
 * durable signals — this is only here so the FIRST dropped keystroke gets an immediate
 * answer instead of the silence that made this a two-minute mystery.
 *
 * showToast rather than a banner on purpose: it is transient, and so is the fact it
 * reports. The state behind it is already on screen in a form that persists.
 */
const INPUT_DROP_TOAST_MS = 3000;
let lastInputDropToast = 0;

function noteInputDropped(sessionId) {
  const now = Date.now();
  if (now - lastInputDropToast < INPUT_DROP_TOAST_MS) return;
  lastInputDropToast = now;
  showToast('Not connected — that keystroke was not sent');
  clientLog('input-dropped', `session ${sessionId}`);
}

/**
 * Show a loading banner at the top of a terminal container.
 * Auto-dismisses after 60s as a safety net.
 */
function showLoadingBanner(sessionId, container) {
  if (container.querySelector('.loading-banner')) return;
  const banner = document.createElement('div');
  banner.className = 'loading-banner';
  banner.innerHTML = '<span class="loading-banner-spinner"></span> Reading GitHub issue and populating tab\u2026';
  // "Enable input" override: input is blocked server-side while the issue prompt is
  // auto-submitted (#512); this lets the user take control immediately if they want.
  const btn = document.createElement('button');
  btn.className = 'loading-banner-override';
  btn.textContent = 'Enable input';
  btn.addEventListener('click', () => {
    const sess = sessions.get(sessionId);
    if (sess?.ws) sess.ws.sendJSON({ type: 'unblock-input' });
    dismissLoadingBanner(sessionId);
  });
  banner.appendChild(btn);
  container.prepend(banner);
  banner._loadingTimeout = setTimeout(() => dismissLoadingBanner(sessionId), 60000);
}

function dismissLoadingBanner(sessionId) {
  const container = document.getElementById('term-' + sessionId);
  if (!container) return;
  const banner = container.querySelector('.loading-banner');
  if (!banner) return;
  if (banner._loadingTimeout) clearTimeout(banner._loadingTimeout);
  banner.classList.add('loading-banner-dismiss');
  setTimeout(() => banner.remove(), 300);
}

/**
 * Initialize a terminal after WebSocket connection is established
 */
/**
 * Is there nothing to look at right now?
 *
 * The one escape hatch in #600's "a background open must not steal focus" rule: with no tab
 * active, an inactive lone tab leaves a blank pane behind a hidden empty state, so the open
 * takes focus after all. The fullscreen view slot is the other thing that can be on screen
 * (#628) — a project mod running as a view holds no tab and never sets `activeId`, so a
 * window showing one and nothing else reads as empty here. It isn't: a page the user is
 * looking at, that opened a session for itself in the background, would be replaced by the
 * terminal it just started. `activeId` alone answered "is a tab selected"; both together
 * answer the question the rule is actually asking.
 */
const nothingOnScreen = () => !activeId && !ModManager.isModViewVisible();

/**
 * The "new, not yet seen" mark (#741): a tab that opened in the background and that you have
 * not looked at yet. Deliberately not hasUnseenActivity — that one means "this tab wants you",
 * and it is what updateTitle() and updateAppBadge() count; a tab that merely appeared does not
 * want anything. If it later starts waiting, the waiting path sets hasUnseenActivity on top,
 * and the filled dot takes the badge slot from the ring.
 *
 * Set only by a background open, cleared only by switchTo() — every route to a tab ends there.
 * In memory and per window, like hasUnseenActivity: a reload drops it.
 */
function markTabNew(id) {
  const sess = sessions.get(id);
  if (!sess) return;
  sess.unseenNew = true;
  TabManager.updateNew(id, true);
  paintRailNewMarks();
}

function clearTabNew(id) {
  const sess = sessions.get(id);
  if (!sess?.unseenNew) return;
  sess.unseenNew = false;
  TabManager.updateNew(id, false);
  paintRailNewMarks();
}

/** Land a tab the user didn't open: focused only if nothing else is on screen (#600), else marked new. */
function openUnfocused(id) {
  if (nothingOnScreen()) focusTab(id);
  else markTabNew(id);
}

function initTerminal(id, ws, cwd, initialName, { hasScrollback = false, pendingData = [], restoreActive = false, background = false, cols, rows, views, agentType, projectAgent = null, slot = null } = {}) {
  const container = document.createElement('div');
  container.className = 'terminal-container';
  container.id = 'term-' + id;
  document.getElementById('terminals').appendChild(container);

  // Pass the measured grid size so the xterm opens at the right dims and
  // scrollback replays into the correct grid on refresh (#566).
  const { term, fit } = createTerminal(container, { cols, rows });
  const scrollControl = setupTerminalIO(term, ws, {
    onUserInput: () => {
      clearNotification(id);
      updateOverviewFocus(id);
      ModManager.notifyUserActivity(id);
    },
    container,
    beforeSend: (data) => hashCommandsBeforeSend(data, container, term),
    onInputDropped: () => noteInputDropped(id),
  });

  // Get saved name or generate default
  const windowId = getWindowId();
  const savedSessions = SessionStore.getWindowSessions(windowId);
  const savedSession = savedSessions.find(s => s.id === id);
  const name = initialName || savedSession?.name || getDefaultTabName(cwd);

  // Store session in memory
  const searchAddon = attachSearchAddon(term);
  // A reconnect or restore that didn't carry its project-view filings (#726) reads them back.
  const tabViews = views !== undefined ? views : storedViews(id);
  sessions.set(id, { term, fit, ws, container, cwd, name, waitingForInput: false, hasUnseenActivity: false, scrollControl, searchAddon, views: tabViews, agentType, projectAgent, slot });

  // Flush any buffered data that arrived before the terminal was created
  for (const data of pendingData) {
    term.write(data);
    // Also notify data listeners (e.g. VR mirror terminal)
    const listeners = window.__deepsteve._dataListeners?.get(id);
    if (listeners) for (const cb of listeners) try { cb(data); } catch {}
  }
  pendingData.length = 0;

  // Add tab UI with callbacks
  const tabCallbacks = {
    onSwitch: (sessionId) => onTabStripClick(sessionId),
    onClose: async (sessionId) => {
      if (await confirmCloseSession(sessionId)) killSession(sessionId);
    },
    onRename: (sessionId) => renameSession(sessionId),
    // History (#672). Only agent tabs get this callback — the three iframe-backed
    // tab types have no transcript, and their tabs never carry the glyph either.
    onHistory: (sessionId) => SessionHistory.toggle(sessionId),
    onReorder: (orderedIds) => {
      SessionStores.reorder(getWindowId(), orderedIds);
      notifyTabsChanged();
      onOverviewTabsReordered(orderedIds);
    },
    getLiveWindows: () => WindowManager.getLiveWindows(),
    onSendToWindow: (sessionId, targetWindowId) => sendToWindow(sessionId, targetWindowId),
    onFork: (sessionId) => {
      const session = sessions.get(sessionId);
      const sessionCwd = session?.cwd || '~';
      createSession(sessionCwd, null, true, { fork: sessionId, name: session?.name });
    },
    getSessionType: () => 'terminal',
    // null means "don't render the item". Autopilot is offered on any worktree
    // session, since running the merge skill is meaningful for all of them.
    getAutopilot: () => {
      const s = sessions.get(id);
      return s && s.worktree ? !!s.autopilot : null;
    },
    onToggleAutopilot: (sessionId, next) => setSessionAutopilot(sessionId, next),
    // Merge (#688). A separate callback from getAutopilot rather than reusing its
    // null: the two happen to be offered on the same tabs today, and tying one
    // item's visibility to the other's applicability would make that a coincidence
    // the next change has to preserve.
    getWorktree: () => {
      const s = sessions.get(id);
      return (s && s.worktree) || null;
    },
    onMerge: (sessionId) => mergeSessionFromUI(sessionId),
    getModMenuItems: () => {
      return ModManager.getContextMenuItems().map(item => ({
        label: item.label,
        onClick: () => {
          if (item.action === 'focus-panel') ModManager.focusPanel(item.modId);
        },
      }));
    },
  };

  TabManager.addTab(id, name, tabCallbacks);
  updateEmptyState();

  // During restore, skip switchTo() — restoreSessions() will select the
  // correct tab after all sessions are initialized. For new sessions,
  // always switch to the new tab immediately.
  //
  // A background open (an unattended scheduled run, #600; anything an agent or the
  // server opened, #741) is the exception: the tab lands inactive so the user isn't
  // yanked out of what they were doing — focusTab() would also drag the context rail
  // to the new tab's context. It still takes focus when nothing is on screen yet,
  // since an inactive lone tab would leave a blank pane behind a hidden empty state.
  // The "new" mark is what makes it discoverable; switchTo() clears it on a visit.
  if (!restoreActive) {
    if (background) openUnfocused(id);
    else focusTab(id); // switch to the new tab + jump to its context / All (#547/#559)
  }

  // Per-tab store (sessionStorage) is truth for this tab, SessionStore (localStorage)
  // is for cross-tab; the facade writes both in one call (#385).
  SessionStores.add(windowId, { id, cwd, name, ...(tabViews ? { views: tabViews } : {}) });
  SessionStore.addRecentDir(cwd);

  // ResizeObserver handles window resize, layout toggle, mod panel.
  // Tab switching is handled by switchTo() calling fitTerminal() directly.
  sessions.get(id).resizeObserver = observeTerminalResize(container, term, fit, ws);

  // One-time init after first fit (which happens in switchTo's rAF above)
  requestAnimationFrame(() => {
    if (hasScrollback) {
      scrollControl.scrollToBottom();
      // Hide the host terminal cursor — Claude Code renders its own cursor
      // via Ink. The original DECTCEM hide sequence from session start may
      // have been trimmed from the scrollback circular buffer.
      term.write('\x1b[?25l');
      // Heal the mismatched-size case (#566): if the PTY's size differs from
      // this freshly-created xterm (window resized/zoomed while away, PTY sized
      // by another window, or respawned at stale dims after a daemon restart),
      // a real resize triggers SIGWINCH → Ink redraws a clean current frame.
      // If sizes match, TIOCSWINSZ with no change emits no SIGWINCH — harmless.
      // A bare resize (not fitTerminal) also heals hidden/background tabs, whose
      // 0×0 containers FitAddon and the ResizeObserver can't measure.
      ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    } else {
      scrollControl.scrollToBottom();
      ws.send(JSON.stringify({ type: 'redraw' }));
    }
  });

  updateEmptyState();

  // Notify mods of session list change
  notifyTabsChanged();
}

/**
 * Create a mod tab (client-only, no PTY or WebSocket).
 */
function createModTab(modId, opts = {}) {
  const mod = ModManager.getNewTabItems().find(m => m.modId === modId);
  if (!mod) {
    // Mod disabled or removed — clean up stale storage if restoring
    if (opts.id) {
      SessionStores.remove(getWindowId(), opts.id);
    }
    return;
  }

  const id = opts.id || crypto.randomUUID().slice(0, 8);
  const name = opts.name || mod.label;

  const container = document.createElement('div');
  container.className = 'terminal-container';
  container.id = 'term-' + id;
  document.getElementById('terminals').appendChild(container);

  const iframe = document.createElement('iframe');
  let iframeSrc = `/mods/${modId}/${mod.entry}`;
  if (opts.url) iframeSrc += `?url=${encodeURIComponent(opts.url)}`;
  iframe.src = iframeSrc;
  iframe.style.cssText = 'width:100%;height:100%;border:none;';
  iframe.sandbox = 'allow-same-origin allow-scripts allow-forms allow-popups';
  container.appendChild(iframe);

  // Inject bridge API so tab mods can register MCP callbacks (e.g. Baby Browser tools)
  iframe.addEventListener('load', () => {
    ModManager.injectBridgeAPI(iframe, modId, id);
  });

  // A fresh mod tab is filed into the view you are looking at (#726); a restored one keeps its own.
  const views = opts.views !== undefined ? opts.views : (opts.id ? storedViews(id) : ProjectViews.activeJoins());
  sessions.set(id, {
    term: null, fit: null, ws: null, container, cwd: null,
    name, waitingForInput: false, hasUnseenActivity: false, scrollControl: null,
    type: 'mod-tab', modId, views,
  });

  const tabCallbacks = {
    onSwitch: (sessionId) => onTabStripClick(sessionId),
    onClose: async (sessionId) => {
      if (await confirmCloseSession(sessionId)) killSession(sessionId);
    },
    onRename: (sessionId) => renameSession(sessionId),
    onReorder: (orderedIds) => {
      SessionStores.reorder(getWindowId(), orderedIds);
      notifyTabsChanged();
      onOverviewTabsReordered(orderedIds);
    },
    getLiveWindows: () => [],
    onSendToWindow: () => {},
    onFork: () => {},
    getSessionType: () => 'mod-tab',
    getAutopilot: () => null,
    getWorktree: () => null,
    getModMenuItems: () => [],
  };

  TabManager.addTab(id, name, tabCallbacks);
  updateEmptyState();

  if (!opts.restoreActive) {
    switchTo(id);
  }

  // Persist
  const windowId = getWindowId();
  SessionStores.add(windowId, { id, name, type: 'mod-tab', modId, ...(views ? { views } : {}) });

  // Forward resize events to iframe
  const ro = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    iframe.contentWindow?.postMessage({ type: 'resize', width, height }, '*');
  });
  ro.observe(container);
  sessions.get(id).resizeObserver = ro;

  notifyTabsChanged();
}

// Display tabs the server says are locked, and the ones it can reopen (#715) — the stack itself,
// [{id, name, closedAt}] newest first, which the "Reopen closed tab" submenu lists (#723).
// Server-owned: it arrives as one full-state `display-tab-state` message on connect and on every
// change, so a tab created before or after that message reads the same answer.
const displayTabLocks = new Set();
let closedDisplayTabs = [];

function applyDisplayTabState(state) {
  if (!state) return;
  displayTabLocks.clear();
  for (const id of state.locked || []) displayTabLocks.add(id);
  closedDisplayTabs = Array.isArray(state.closed) ? state.closed : [];
  for (const [id, s] of sessions) {
    if (s.type !== 'display-tab') continue;
    s.locked = displayTabLocks.has(id);
    TabManager.updateLocked(id, s.locked);
  }
}

// The response carries the new state too, so the tab is right even if the control socket is down.
function setDisplayTabLock(id, locked) {
  fetchJSON(`/api/display-tab/${encodeURIComponent(id)}/lock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ locked: !!locked }),
  }).then(r => applyDisplayTabState(r.state))
    .catch(() => showToast(`Couldn't ${locked ? 'lock' : 'unlock'} the tab`));
}

/**
 * "Reopen closed tab" (#715): the server takes the tab off its stack — the one with `id` (#723),
 * or the newest — and hands it back to the window that asked. The tab may still be open here —
 * a ✕ in another window closes only that window's copy — so an existing tab is jumped to, never
 * created twice.
 */
async function reopenClosedTab(id) {
  const byId = typeof id === 'string';
  let tab;
  try {
    // The Content-Type is what makes the server parse the body; without it the id is dropped
    // and the newest tab comes back instead of the one that was picked.
    tab = await fetchJSON('/api/display-tabs/reopen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(byId ? { id } : {}),
    });
  } catch {
    showToast("Couldn't reopen the tab");
    return;
  }
  applyDisplayTabState(tab.state);
  if (!tab.id) { showToast(byId ? 'That tab can no longer be reopened' : 'No recently closed tabs'); return; }
  // A reopened tab is never a decision tab (its record went with the close), and Decision Tab
  // mode hides every tab that isn't one.
  DecisionMode.exit();
  if (sessions.has(tab.id)) userJumpTo(tab.id);
  else createDisplayTab(tab.id, tab.name, { cwd: tab.cwd });
}

/**
 * Create a display tab (agent-generated HTML in a sandboxed iframe, no PTY).
 */
function createDisplayTab(id, name, opts = {}) {
  const container = document.createElement('div');
  container.className = 'terminal-container';
  container.id = 'term-' + id;
  document.getElementById('terminals').appendChild(container);

  const iframe = document.createElement('iframe');
  iframe.src = `/api/display-tab/${id}`;
  iframe.style.cssText = 'width:100%;height:100%;border:none;';
  iframe.sandbox = 'allow-scripts allow-forms allow-same-origin';
  iframe.allow = 'autoplay';
  container.appendChild(iframe);
  // Same-origin, separate realm: its fetches need the beacon + auth heal wrapper the shell's own
  // window got at startup, or a 401 here is invisible and unhealed (#675). Display tabs get no
  // bridge injection, so unlike mod and project-mod iframes this is their only hookup. Not
  // `{ once: true }` — an updated display tab reloads by reassigning src.
  // ⌘S and ⌘H are claimed on the same hookup: a keystroke in here never reaches the top document, and
  // unclaimed it hides the browser (#704).
  iframe.addEventListener('load', () => {
    wrapRealmFetch(iframe.contentWindow, `display-tab:${id}`);
    SessionHistory.claimHistoryKey(iframe.contentWindow);
  });

  const tabName = name || 'Display';
  // cwd = the spawning session's dir, so Context Views scopes this tab to the
  // context it was created from (#530). null → global (e.g. saved-layout tabs).
  const cwd = opts.cwd || null;
  // Project views (#726): an agent's open passes the filing it computed; anything else (a
  // restore, a reopen) keeps whatever this tab had.
  const views = opts.views !== undefined ? opts.views : storedViews(id);
  sessions.set(id, {
    term: null, fit: null, ws: null, container, cwd,
    name: tabName, waitingForInput: false, hasUnseenActivity: false, scrollControl: null,
    type: 'display-tab', emittingAudio: false, locked: displayTabLocks.has(id), views,
  });

  SessionStores.add(getWindowId(), { id, name: tabName, type: 'display-tab', cwd, ...(views ? { views } : {}) });

  const tabCallbacks = {
    onSwitch: (sessionId) => onTabStripClick(sessionId),
    onClose: async (sessionId) => {
      if (await confirmCloseSession(sessionId)) killSession(sessionId);
    },
    onRename: (sessionId) => renameSession(sessionId),
    onReorder: (orderedIds) => {
      SessionStores.reorder(getWindowId(), orderedIds);
      notifyTabsChanged();
      onOverviewTabsReordered(orderedIds);
    },
    getLiveWindows: () => WindowManager.getLiveWindows(),
    onSendToWindow: (sessionId, targetWindowId) => sendToWindow(sessionId, targetWindowId),
    onFork: () => {},
    getSessionType: () => 'display-tab',
    getAutopilot: () => null,
    getWorktree: () => null,
    getModMenuItems: () => [],
    getLocked: () => !!sessions.get(id)?.locked,
    onToggleLock: (sessionId, locked) => setDisplayTabLock(sessionId, locked),
  };

  TabManager.addTab(id, tabName, tabCallbacks);
  TabManager.updateLocked(id, sessions.get(id).locked);
  updateEmptyState();
  if (!opts.restoreActive) {
    // An agent's page lands behind the tab you're on, marked new (#741) — same rule as initTerminal.
    if (opts.background) openUnfocused(id);
    else focusTab(id); // (#547/#559)
  }

  // Forward resize events to iframe
  const ro = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    iframe.contentWindow?.postMessage({ type: 'resize', width, height }, '*');
  });
  ro.observe(container);
  sessions.get(id).resizeObserver = ro;

  notifyTabsChanged();
}

/**
 * The sandbox a project mod's page gets, as a tab and as a view — one constant so the two
 * paths cannot drift. allow-pointer-lock is here for the same reason MOD_SANDBOX has it: a
 * walkable 3D page needs requestPointerLock(), and without the flag it is refused silently,
 * so the camera only turns while a mouse button is held.
 */
const PROJECT_MOD_SANDBOX = 'allow-scripts allow-forms allow-same-origin allow-pointer-lock';

/**
 * Create a project-mod tab (#618) — an agent-authored page registered to one project.
 *
 * Shaped like a display tab (no PTY, no WebSocket, an iframe served same-origin) with
 * two differences: the page is durable, so the tab can be re-opened forever from the
 * rail / the strip button; and the window.deepsteve bridge is injected, the same call
 * createModTab() makes, so the page can drive the UI and not merely render.
 *
 * cwd is set to the mod's project so the existing Projects filter scopes this tab to
 * the project it belongs to, exactly the way display tabs are scoped (#530).
 *
 * `opts.pinned` records the tab's ORIGIN: true only when autoOpenPinned() opened it
 * because the mod carries the 'tab' surface. It is the one thing that distinguishes
 * that tab from one the user opened by clicking, so un-pinning can close the first and
 * leave the second (#645) — and it is persisted, because the restore path is the only
 * thing that survives a reload and would otherwise bring the tab back forever.
 */
function createProjectModTab(mod, opts = {}) {
  const id = projectModTabId(mod.id);
  if (sessions.has(id)) return id;
  const background = !!opts.background;
  const pinned = !!opts.pinned;

  const container = document.createElement('div');
  container.className = 'terminal-container';
  container.id = 'term-' + id;
  document.getElementById('terminals').appendChild(container);

  const iframe = document.createElement('iframe');
  iframe.src = `/api/project-mods/${mod.id}/page`;
  iframe.style.cssText = 'width:100%;height:100%;border:none;';
  // allow-same-origin is what lets the bridge be injected cross-frame (and lets the
  // page fetch /api/... with the auth cookie) — the same combination display tabs and
  // mod iframes already use. See the trust note in mods/project-mods/tools.js.
  iframe.sandbox = PROJECT_MOD_SANDBOX;
  iframe.allow = 'autoplay';
  container.appendChild(iframe);
  iframe.addEventListener('load', () => {
    ModManager.injectBridgeAPI(iframe, projectModViewId(mod.id), id);
  });

  const tabName = projectModTabName(mod);
  // Project views (#726): opened by a click, it is filed into the view you are looking at. A
  // pinned background open is the project's, not yours, and a restore keeps its own.
  const views = opts.views !== undefined ? opts.views
    : opts.restoreActive ? storedViews(id)
    : background ? undefined : ProjectViews.activeJoins();
  sessions.set(id, {
    term: null, fit: null, ws: null, container, cwd: mod.project,
    name: tabName, waitingForInput: false, hasUnseenActivity: false, scrollControl: null,
    type: 'project-mod', projectModId: mod.id, pinned, views,
  });

  SessionStores.add(getWindowId(), { id, name: tabName, type: 'project-mod', projectModId: mod.id, cwd: mod.project, pinned, ...(views ? { views } : {}) });

  const tabCallbacks = {
    onSwitch: (sessionId) => onTabStripClick(sessionId),
    onClose: async (sessionId) => {
      if (await confirmCloseSession(sessionId)) killSession(sessionId);
    },
    onRename: (sessionId) => renameSession(sessionId),
    onReorder: (orderedIds) => {
      SessionStores.reorder(getWindowId(), orderedIds);
      notifyTabsChanged();
      onOverviewTabsReordered(orderedIds);
    },
    // No send-to-window (same as a mod tab): the hand-off message carries only
    // {id, type, cwd, name}, so the target window could not rebuild the mod, and a
    // project mod already appears in whichever window has its project in view.
    getLiveWindows: () => [],
    onSendToWindow: () => {},
    onFork: () => {},
    getSessionType: () => 'project-mod',
    getAutopilot: () => null,
    getWorktree: () => null,
    getModMenuItems: () => [],
  };

  TabManager.addTab(id, tabName, tabCallbacks);
  updateEmptyState();

  // A pinned mod opens unattended, so it must not steal focus (#600's rule verbatim) —
  // except when nothing is on screen yet, where an inactive lone tab would leave a blank
  // pane behind a hidden empty state.
  if (!opts.restoreActive && (!background || nothingOnScreen())) {
    focusTab(id);
  }

  const ro = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    iframe.contentWindow?.postMessage({ type: 'resize', width, height }, '*');
  });
  ro.observe(container);
  sessions.get(id).resizeObserver = ro;

  notifyTabsChanged();
  return id;
}

// All derived, all owned by project-mods.js — see the notes there for why the tab id, the
// view id and the label are computed from the mod rather than minted alongside it. The view
// id doubles as the id its bridge is injected under, in BOTH modes, which is what makes
// ModManager's per-view callback sweeps cover a project mod.
const projectModTabId = (modId) => ProjectMods.tabIdFor(modId);
const projectModViewId = (modId) => ProjectMods.viewIdFor(modId);
const projectModTabName = (mod) => ProjectMods.tabNameFor(mod);

/** Every open tab showing a given project mod (0 or 1, kept as a list for the sweeps). */
function projectModTabIds(modId) {
  const id = projectModTabId(modId);
  return sessions.has(id) ? [id] : [];
}

/**
 * Open this mod's tab, or focus it if it's already open.
 *
 * The already-open branch deliberately does NOT stamp `pinned` onto the existing
 * session. Origin is decided once, when the tab is created: a tab you opened by
 * clicking does not become the pin's just because the mod was pinned afterwards, so
 * removing that pin later leaves your tab alone (#645).
 */
function ensureProjectModTab(mod, { background = false, restoreActive = false, pinned = false } = {}) {
  const id = projectModTabId(mod.id);
  if (sessions.has(id)) {
    if (!background && !restoreActive) focusTab(id);
    return id;
  }
  return createProjectModTab(mod, { background, restoreActive, pinned });
}

/**
 * Show this mod as a VIEW (#628): it takes over the content area and consumes no tab, so
 * nothing is added to the strip, there is no session entry and nothing is persisted.
 *
 * `dismissOnLeave` is what distinguishes it from a DeepSteve Mod view: clicking any tab
 * tears it down rather than parking it behind a ← button, because a project mod's launcher
 * is already in the strip and a back button would be the second thing representing it.
 * `persist:false` keeps it out of the reload restore, which could only ever be racy — see
 * the note on restoreSessions below.
 */
function showProjectModView(mod) {
  ModManager.showView({
    id: projectModViewId(mod.id),
    // tabNameFor, not mod.name: the icon belongs in the label everywhere else a project mod
    // appears. dismissOnLeave means this name never actually reaches the ← button, but the
    // descriptor should still describe the page honestly.
    name: projectModTabName(mod),
    src: `/api/project-mods/${mod.id}/page`,
    sandbox: PROJECT_MOD_SANDBOX,
    allow: 'autoplay',
    persist: false,
    dismissOnLeave: true,
  });
}

/** The mod's page was rewritten — reload the iframe of every open tab, and the view. */
function reloadProjectModTab(mod) {
  for (const id of projectModTabIds(mod.id)) {
    const iframe = sessions.get(id)?.container?.querySelector('iframe');
    // Cache-bust, the same way an updated display tab reloads.
    if (iframe) iframe.src = `/api/project-mods/${mod.id}/page?t=${Date.now()}`;
  }
  const viewId = projectModViewId(mod.id);
  if (ModManager.getActiveViewId() === viewId) ModManager.handleModChanged(viewId);
}

/**
 * The mod was renamed — carry it to any open tab (and its persisted entry).
 *
 * Only notifies when something actually changed. An unconditional notify here is a
 * cycle: notifyTabsChanged() → applyFilter() → onContextViewApplied → ProjectMods
 * .render() → back into this function.
 */
function renameProjectModTab(mod) {
  const tabName = projectModTabName(mod);
  let changed = false;
  for (const id of projectModTabIds(mod.id)) {
    const sess = sessions.get(id);
    if (!sess || sess.name === tabName) continue;
    sess.name = tabName;
    TabManager.updateLabel(id, tabName);
    SessionStores.rename(getWindowId(), id, tabName);
    changed = true;
  }
  if (changed) notifyTabsChanged();
}

/**
 * The mod was deleted or disabled — close its tabs without a confirm prompt.
 *
 * `pinnedOnly` is the weaker, un-pin form (#645): it closes only a tab autoOpenPinned()
 * opened, so removing the 'tab' surface takes away the tab the pin was responsible for
 * and leaves one the user opened by clicking a tab-mode mod.
 */
function closeProjectModTabs(modId, { pinnedOnly = false } = {}) {
  for (const id of projectModTabIds(modId)) {
    if (pinnedOnly && !sessions.get(id)?.pinned) continue;
    killSession(id);
  }
}

// Display tabs post {type:'ds-audio-state', tabId, emitting} from the detector script
// injected by the server. Toggle a speaker icon on the matching tab. The icon reflects
// audio state regardless of which tab is active (unlike the unread .badge).
window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.type !== 'ds-audio-state') return;
  const s = sessions.get(d.tabId);
  if (!s || s.type !== 'display-tab') return;
  s.emittingAudio = !!d.emitting;
  TabManager.updateSpeakerIcon(d.tabId, s.emittingAudio);
});

// Decision Tab mode (#716) re-reads the active tab after every switch — for its n/m pager, and
// to leave the mode when focus moves to a tab that is not a decision. On a microtask, never
// inline: the reconcile may itself switch tabs, and that must not nest inside this switch.
let decisionSyncQueued = false;
function scheduleDecisionSync() {
  if (decisionSyncQueued) return;
  decisionSyncQueued = true;
  queueMicrotask(() => { decisionSyncQueued = false; DecisionMode.sync(); });
}

/** The rows about the tab on screen: the footer under the monitor, the header on top of the terminal. */
function renderViewRows() {
  ViewFooter.render();
  ViewHeader.render();
}

/**
 * Switch to a specific session tab
 */
/**
 * The tab you are on was just marked autonomous: go to the nearest tab before it in the strip
 * that is on screen and not autonomous, else the nearest after it (tab-away.js). With none, stay;
 * the filter pass that follows takes the tab off screen if autonomous tabs are being hidden (an
 * additive view with `hideAutonomous`), which is the project's empty state. Only from a tab that is what you are looking
 * at: over an app, overview mode, a view's cards or task board, or a decision, switching would
 * take that away from you.
 */
function tabAwayFromAutonomous(id) {
  if (ModManager.isModViewVisible() || isOverviewActive() || ViewCards.isUp() || ViewTasks.isUp()
    || ProjectLayout.isUp() || DecisionMode.isDecisionModeActive()) return;
  const onScreen = (x) => {
    const el = document.getElementById('tab-' + x);
    return !!el && !el.classList.contains('context-hidden') && !el.classList.contains('decision-hidden');
  };
  const target = tabAwayTarget(getAllTabIds(), id, (x) => onScreen(x) && !sessions.get(x)?.autonomous);
  if (target) switchTo(target);
}

function switchTo(id) {
  // A view's cards grid or task board, or a project's desktop, covers the terminals; any tab
  // switched to is what you look at next.
  ViewCards.dismiss();
  ViewTasks.dismiss();
  ProjectLayout.dismiss();
  // If mod view is active, delegate to ModManager to show terminal with back button
  if (ModManager.isModViewVisible()) {
    ModManager.showTerminalForSession(id);
    return;
  }

  closeTerminalSearch();
  // The popup is parented to the outgoing tab's container; leaving it up would
  // swallow every keystroke in the incoming one with nothing on screen.
  dismissHashCommands();

  // Deactivate current
  if (activeId) {
    const current = sessions.get(activeId);
    if (current) {
      current.container.classList.remove('active');
    }
    TabManager.setActive(null);
  }

  // Activate new
  activeId = id;
  ActiveTab.set(id);
  noteActiveTab(id); // remember as the active context's last-viewed tab (#541)
  updateOverviewFocus(id);
  ModManager.notifyActiveSessionChanged(id);
  scheduleDecisionSync();
  // Before the fit below: the footer and header rows change the height the incoming terminal gets.
  renderViewRows();
  const session = sessions.get(id);
  if (session) {
    session.container.classList.add('active');
    TabManager.setActive(id);
    // Clear badge and notification when switching to this tab —
    // viewing the tab acknowledges any unseen activity.
    session.hasUnseenActivity = false;
    TabManager.updateBadge(id, false);
    clearTabNew(id); // and it is no longer new (#741) — the tab's ring and, if it was the last, its project's
    clearNotification(id);
    updateTitle();
    updateAppBadge();

    // Everything below is terminal machinery. All three iframe-backed tab types have a null
    // term/fit/ws/scrollControl, so falling through throws inside the rAF — see the same
    // three-way list in killSession() and confirmCloseSession().
    if (session.type === 'mod-tab' || session.type === 'display-tab' || session.type === 'project-mod') return;

    setHashCommandsWaiting(!!session.waitingForInput);
    requestAnimationFrame(() => {
      try {
        fitTerminal(session.term, session.fit, session.ws);
      } finally {
        // In Super view too: its pane covers the conversation, not the input box.
        session.term.focus();
        SessionHistory.shown(id);
        requestAnimationFrame(() => {
          session.scrollControl.scrollToBottom();
        });
      }
    });
  }
}

// User-initiated jump to an EXISTING tab: activate it AND bring its context into
// view (#559). Distinct from switchTo(), which stays context-neutral so the
// close-tab fallback and applyFilter's snap-back can land on a hidden neighbor
// without changing your context. Every "go to this tab" affordance (Action
// Required + other mods, cross-window focus, restore, new tabs) routes here;
// switchTo() is only for mechanical/internal activations. Do NOT merge the two —
// revealing inside switchTo() would let closing a tab teleport you into the
// DOM-adjacent neighbor's context.
function focusTab(id) {
  switchTo(id);
  revealTabContext(id);
}

// ── The two user-intent activations, for excursions (#661) ────────────────────────────────
//
// While an app has lent you out, "go look at that one instead" pushes a frame so ⌘← unwinds
// the way you came. Which activations count is not a judgement call — app.js already draws
// exactly this line, and draws it in a comment that says not to erase it: focusTab() is the
// user-initiated jump, switchTo() is mechanical. So the push hangs off the user side only.
//
// Everything mechanical stays on bare switchTo() and pushes nothing: the context filter's
// snap-back, the close-tab fallback, sendToWindow, and — the one that would otherwise bite —
// restoreSessions()' final focusTab(), which on every reload would add a frame and grow the
// stack by one for the rest of the window's life.

/** A literal click on a tab. tab-manager fires onSwitch only when no drag happened. */
function onTabStripClick(id) {
  ModManager.noteExcursionDrill(id);
  switchTo(id);   // NOT focusTab: a visible tab is in-context already, and revealing here is
                  // what the comment above focusTab() forbids.
}

/** A deliberate jump named by some affordance other than the tab strip. */
function userJumpTo(id) {
  ModManager.noteExcursionDrill(id);
  focusTab(id);
}

/**
 * Restore multiple sessions and select the previously active tab.
 * Reads ActiveTab before any sessions initialize, waits for all to finish,
 * then selects the right tab once — avoiding the race where the last session
 * to connect wins.
 */
// When the first byte reached each restored session's terminal, relative to page start.
// "The tabs sat there connecting for half a minute" and "the daemon answered every one of
// them in 48ms" are both true readings of the same restart; this is the number that says
// which leg the wait was actually in.
const firstDataAt = new Map();

/**
 * Beacon how the restore itself went, as `[client <windowId>] restore-timing: ...` in the
 * daemon log — next to the [startup] marks and live-reload.js's reload-timing line, so one
 * grep covers the whole path from node start to a painted terminal.
 *
 * The daemon can see neither end of this leg: not when the page got around to asking (it
 * only sees the socket arrive), and not whether the scrollback it wrote ever reached a
 * terminal. Sampled on a delay rather than at ready-time because a paint can land just
 * after the connect promise settles — and a session still unpainted when the sample runs is
 * itself the finding, which is why the count is reported as a fraction and not waited on.
 */
const RESTORE_SAMPLE_MS = 5000;

function reportRestoreTiming(sessionList, askedAt) {
  const terminals = sessionList.filter(e =>
    e.type !== 'display-tab' && e.type !== 'mod-tab' && e.type !== 'project-mod');
  if (terminals.length === 0) return;
  const readyAt = performance.now();
  setTimeout(() => {
    const paints = terminals.map(e => firstDataAt.get(e.id)).filter(t => typeof t === 'number');
    const last = paints.length ? `+${Math.round(Math.max(...paints))}ms` : 'never';
    clientLog('restore-timing',
      `${terminals.length} session(s) — asked +${Math.round(askedAt)}ms, ready +${Math.round(readyAt)}ms, ` +
      `painted ${paints.length}/${terminals.length}, last ${last} (from page start)`);
  }, RESTORE_SAMPLE_MS);
}

async function restoreSessions(sessionList, opts = {}) {
  const askedAt = performance.now();
  const savedActiveId = ActiveTab.get();
  const allowDuplicate = opts.allowDuplicate !== undefined ? opts.allowDuplicate : true;

  // Pre-create placeholder tab stubs in correct order for instant visual feedback
  for (const entry of sessionList) {
    // Mod tabs and project-mod tabs (#618) get no placeholder: both may already be
    // open (or may fail their liveness probe), and a placeholder for a tab that never
    // materializes is an un-upgradable orphan in the strip.
    if (!(entry.type === 'mod-tab' && entry.modId) && entry.type !== 'project-mod') {
      const name = entry.name || getDefaultTabName(entry.cwd);
      TabManager.addPlaceholderTab(entry.id, name);
    }
  }
  updateEmptyState();

  // Connect all sessions in parallel — placeholders are upgraded by initTerminal's addTab()
  const promises = sessionList.map(entry => {
    if (entry.type === 'display-tab') {
      return fetch(`/api/display-tab/${entry.id}`, { method: 'HEAD' })
        .then(resp => {
          if (resp.ok) {
            createDisplayTab(entry.id, entry.name, { restoreActive: true, cwd: entry.cwd, views: entry.views });
            return entry.id;
          }
          return null; // server no longer has it
        })
        .catch(() => null);
    } else if (entry.type === 'project-mod' && entry.projectModId) {
      // Probe the page the same way a display tab is probed — a project mod deleted
      // while this window was closed must not restore as a 404 iframe (#618). Goes
      // through ensureProjectModTab, not createProjectModTab, because autoOpenPinned()
      // may already have opened this exact mod while the probe was in flight.
      return fetch(`/api/project-mods/${entry.projectModId}/page`, { method: 'HEAD' })
        .then(resp => {
          if (!resp.ok) return null;
          const known = ProjectMods.getMod(entry.projectModId);
          // A mod flipped to openMode:'view' can still carry a persisted tab entry from
          // before the flip. Reject it here — when the registry fetch has already landed —
          // so the existing null-result cleanup drops it without the tab ever appearing.
          // If the registry is still in flight, syncOpenTabs() closes it on the first
          // render instead, so the entry is reclaimed either way.
          if (known?.openMode === 'view') return null;
          // Same shape for the pin (#645): this entry exists only because the mod used to
          // be pinned, and it isn't any more. The `known &&` guard is what makes the
          // in-flight case safe — with no registry yet we must not reject a legitimate
          // tab, and carrying `pinned` onto the restored session below is what lets
          // syncOpenTabs() be the backstop.
          if (entry.pinned && known && !known.surfaces.includes('tab')) return null;
          return ensureProjectModTab(
            { id: entry.projectModId, name: entry.name, project: entry.cwd },
            // ?? migrates an entry persisted before the flag existed: a mod that is pinned
            // right now almost certainly opened that tab itself.
            { restoreActive: true, pinned: entry.pinned ?? !!known?.surfaces?.includes('tab') },
          );
        })
        .catch(() => null);
    } else if (entry.type === 'mod-tab' && entry.modId) {
      createModTab(entry.modId, { id: entry.id, name: entry.name, restoreActive: true, views: entry.views });
      return Promise.resolve(entry.id);
    } else {
      return createSession(entry.cwd, entry.id, false, { name: entry.name, restoreActive: true, allowDuplicate, views: entry.views });
    }
  });

  const results = await Promise.all(promises);
  reportRestoreTiming(sessionList, askedAt);

  // Clean up rejected sessions
  results.forEach((resolvedId, i) => {
    if (resolvedId === null) {
      const entry = sessionList[i];
      console.log('[restore] Session', entry.id, 'rejected (duplicate), cleaning up storage');
      SessionStores.remove(getWindowId(), entry.id);
      TabManager.removeTab(entry.id);
    }
  });

  const target = savedActiveId && sessions.has(savedActiveId)
    ? savedActiveId
    : sessions.keys().next().value;
  if (target) {
    if (target === savedActiveId) {
      console.log('[restore] Selecting saved active tab', target);
    } else {
      console.log('[restore] Saved active tab', savedActiveId, 'not found, falling back to', target);
    }
    // A saved active tab the saved project hides was never on screen. That is the empty-project
    // state: the tab you left stays active behind the empty state, and closing a project's last
    // tab hands "active" to a DOM neighbour from another project. Revealing it would move the
    // window into that tab's project on every reload, so it is activated without the reveal and
    // the filter below keeps the project the window was showing. Anything else reveals (#559).
    const offscreen = document.getElementById('tab-' + target)?.classList.contains('context-hidden');
    if (offscreen) switchTo(target);
    else focusTab(target); // reveal the restored tab's context if it diverges from the saved one (#559)
  }

  // Re-apply the context filter once all tabs exist and the active tab is
  // chosen — if the saved active tab isn't in the active context, this moves
  // to the first in-context tab.
  refreshContextFilter();
}

/**
 * The restore flow (#560), shared by the startup offer, the command palette, the
 * ▾ new-tab menu, and the empty-state button.
 * Returns 'restored' | 'fresh' (declined / nothing usable) | 'none' (nothing
 * to offer at all).
 *
 * #658: two shapes, and which one you get is decided here rather than in the modal.
 * The normal one is a WINDOW picker, and it deliberately fetches without the closed
 * archive — the daemon spends a synchronous transcript read per unnamed tombstone
 * building that bucket, and nothing in this shape draws it.
 *
 * The archive is the fallback for the wipe case (#561): a deliberate re-entry that
 * found no windows at all, where the per-session list is the only thing that could
 * help. That second fetch is why `closedCount` exists — the first response withholds
 * the rows but still says whether asking again is worth it.
 */
let restoreOfferOpen = false;
async function offerSessionRestore({ secondaryLabel, onlyIfOrphans = false } = {}) {
  if (restoreOfferOpen) return 'fresh';
  restoreOfferOpen = true;
  try {
    let data = await WindowManager.listRecoverable();
    let mode = 'windows';
    const offerable = data.windows.length + data.ungrouped.length;

    // Startup auto-show gate: a brand-new window is only worth interrupting for
    // windows or ungrouped sessions someone actually lost.
    if (onlyIfOrphans && offerable === 0) return 'none';

    if (offerable === 0) {
      if (!data.closedCount) return 'none';
      data = await WindowManager.listArchive();
      if (data.closed.length + data.recents.length === 0) return 'none';
      mode = 'archive';
    }

    const result = await showSessionRestoreModal(data, { secondaryLabel, mode });
    if (result.action !== 'restore') return 'fresh';

    const myWindowId = getWindowId();
    // A selected session can already be open in this window (stale localStorage
    // while the server fetch failed, say). Restoring it again would create a
    // second tab-<id> DOM node, and the duplicate-attach cleanup would then
    // tear down the LIVE tab — so filter against the live map, and dedupe
    // across buckets.
    const seen = new Set(sessions.keys());
    const toRestore = [];
    const take = (sess) => {
      if (!sess || seen.has(sess.id)) return;
      seen.add(sess.id);
      toRestore.push(sess);
    };

    for (const win of result.selection.windows) {
      for (const sess of WindowManager.claimSessions(win, win.sessions)) take(sess);
    }
    for (const sess of result.selection.sessions) {
      SessionStore.addSession(myWindowId, { id: sess.id, cwd: sess.cwd, name: sess.name });
      take(sess);
    }
    // Recents lineages have no state.json record — the server mints a fresh id
    // and pre-seeds savedState; the normal reconnect path then resumes it.
    for (const r of result.selection.recents) {
      try {
        const resp = await fetch(`/api/recent-sessions/${encodeURIComponent(r.key)}/restore`, { method: 'POST' });
        if (!resp.ok) continue;
        const restored = await resp.json();
        SessionStore.addSession(myWindowId, { id: restored.id, cwd: restored.cwd, name: restored.name });
        take(restored);
      } catch {
        // ring buffer changed under us — skip this one, the rest still restore
      }
    }

    if (toRestore.length === 0) return 'fresh';
    for (const sess of toRestore) SessionStores.addTabOnly(sess);
    await restoreSessions(toRestore, { allowDuplicate: false });
    return 'restored';
  } finally {
    restoreOfferOpen = false;
  }
}

/**
 * Re-entry surfaces (palette, ▾ menu, empty state): the user explicitly asked
 * for the view, so declining must NOT dump them into the directory picker the
 * way the startup path does, and an empty result deserves feedback.
 */
async function reopenSessionRestore() {
  const outcome = await offerSessionRestore({ secondaryLabel: 'Cancel' });
  if (outcome === 'none') showToast('Nothing to reopen');
}

/**
 * The reachability repair (#680): adopt live sessions the server groups under THIS
 * window that this window is not showing.
 *
 * The bug it closes: a session spawned into this window whose open-session message
 * reached a page that reloaded (rejected WS upgrade on a stale auth cookie) before it
 * persisted anything. Server-side the session is healthy and correctly grouped; this
 * window's stores simply never heard about it, and no surface reads the server — the
 * tab bar draws from localStorage, and the restore modal only offers windows that are
 * LOST, which mine is not. See unclaimedOwnSessions() for why the predicate is narrow.
 *
 * ORDERING IS THE WHOLE POINT of where this is called from. It has to run AFTER the
 * startup restore has settled, for two independent reasons:
 *
 *   1. `sessions` must be populated, or every tab we just opened looks unclaimed and
 *      we adopt duplicates of all of them.
 *   2. The restore modal broadcasts `restore-claimed` when another window takes a
 *      session. Reconciling first would race that, and adoption is automatic — we
 *      would re-open a session a sibling window is mid-claim on.
 *
 * Never blocks startup: any failure means zero adoptions.
 */
async function reconcileOwnWindow() {
  const known = new Set([...sessions.keys(), ...getTabSessions().map(s => s.id)]);
  const missing = await WindowManager.listOwnMissing(known);
  if (missing.length === 0) return;

  // Over the live-reload socket, not fetch — this is exactly the dead-cookie state in
  // which every fetch() 401s while the sockets stay healthy, and a silent repair is
  // how the original bug stayed invisible for two minutes.
  clientLog('window-reconcile',
    `adopting ${missing.length} session(s) the server groups here but this window never saw: `
    + missing.map(s => s.id).join(','));

  const windowId = getWindowId();
  for (const sess of missing) SessionStores.add(windowId, { id: sess.id, cwd: sess.cwd, name: sess.name });
  await restoreSessions(missing, { allowDuplicate: false });
  showToast(`Reopened ${missing.length} session${missing.length > 1 ? 's' : ''} that belonged to this window`);
}

/**
 * Show confirmation dialog if agent is busy. Returns true if close should proceed.
 * For locally-connected sessions, checks in-memory state. For server-only sessions
 * (dropdown), fetches state from the server.
 */
function confirmCloseSession(id) {
  const session = sessions.get(id);
  // Mod tabs are config UIs — always allow close
  if (session?.type === 'mod-tab') return Promise.resolve(true);
  // A project mod's page is durable: closing the tab loses nothing, and it re-opens
  // from the rail (or on the next visit, if it's pinned). No prompt (#618).
  if (session?.type === 'project-mod') return Promise.resolve(true);
  // A closed display tab comes back from the tab bar's "Reopen closed tab", and a locked one
  // refuses in killSession() — so there is nothing to confirm (#715).
  if (session?.type === 'display-tab') return Promise.resolve(true);

  // Check local session first (tab is connected in this window)
  const isIdle = session ? session.waitingForInput : null;

  if (isIdle === null) {
    // No local session — fetch from server
    return fetch(`/api/shells/${id}/state`)
      .then(r => r.ok ? r.json() : { waitingForInput: true })
      .then(data => data.waitingForInput ? true : showCloseConfirmDialog())
      .catch(() => true); // on error, allow close
  }

  if (isIdle) return Promise.resolve(true);
  return showCloseConfirmDialog();
}

function showCloseConfirmDialog() {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal">
        <h2>Close running session?</h2>
        <p style="font-size:13px;color:var(--ds-text-secondary);margin-bottom:16px;">This agent is still running. Closing will terminate it immediately.</p>
        <div class="modal-buttons">
          <button class="btn-secondary" id="close-confirm-cancel">Cancel</button>
          <button class="btn-danger" id="close-confirm-ok">Close anyway</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const cleanup = (result) => { overlay.remove(); resolve(result); };
    overlay.querySelector('#close-confirm-cancel').onclick = () => cleanup(false);
    overlay.querySelector('#close-confirm-ok').onclick = () => cleanup(true);
    overlay.onclick = (e) => { if (e.target === overlay) cleanup(false); };
  });
}

/**
 * Resume / Start fresh / Cancel for an issue that already has a worktree (#689).
 *
 * Resolves `'resume' | 'fresh' | null`. Escape, Cancel and a click outside all mean
 * null, which means "do not start" rather than "go back to the picker" — the picker
 * overlay is already gone by the time this opens, because its own Escape handler is
 * registered on `document` and would otherwise close both at once.
 *
 * Everything shown is server-computed and arrives in `status`; this function formats.
 * Resume is the primary action, EXCEPT when another session is already open on that
 * worktree — two agents editing one checkout is the state this feature must not walk
 * anyone into by momentum, so there the safe answer becomes the default one.
 */
function showResumeIssueDialog(issue, status) {
  return new Promise(resolve => {
    const wt = status.worktree;
    const live = status.liveSessions || [];
    const row = (k, v) => `<div style="display:flex;gap:10px;"><span style="min-width:104px;color:var(--ds-text-secondary);">${k}</span><span>${escapeHtml(String(v))}</span></div>`;
    const facts = [
      wt.branch ? row('branch', wt.branch) : '',
      wt.commits == null ? '' : row('commits', `${wt.commits} ahead of ${wt.base || 'base'}`),
      wt.dirty == null ? '' : row('uncommitted', wt.dirty === 0 ? 'none' : `${wt.dirty} file${wt.dirty === 1 ? '' : 's'}`),
      wt.lastTouched ? row('last touched', relativeTime(wt.lastTouched)) : '',
    ].join('');
    const warning = live.length
      ? `<p style="font-size:13px;color:var(--ds-accent-orange);margin:12px 0 0;">${live.length === 1 ? 'A session is' : `${live.length} sessions are`} already open on this worktree${live[0].name ? ` (${escapeHtml(live[0].name)})` : ''}. Resuming means two agents editing the same files.</p>`
      : '';

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal modal-wide">
        <h2>Issue #${issue.number} already has a worktree</h2>
        <div style="font-size:13px;color:var(--ds-text-primary);display:flex;flex-direction:column;gap:4px;">${facts}</div>
        ${warning}
        <p style="font-size:12px;color:var(--ds-text-secondary);margin:12px 0 16px;">Starting fresh creates a second worktree${status.freshName ? ` (<code>${escapeHtml(status.freshName)}</code>)` : ''} and leaves this one exactly as it is. Nothing is deleted either way.</p>
        <div class="modal-buttons">
          <button class="btn-secondary" id="resume-cancel">Cancel</button>
          <button class="${live.length ? 'btn-primary' : 'btn-secondary'}" id="resume-fresh">Start fresh</button>
          <button class="${live.length ? 'btn-secondary' : 'btn-primary'}" id="resume-go">Resume</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const cleanup = (result) => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(result);
    };
    // Capture phase, like the restart confirm: a modal over the terminal must not let
    // Escape reach the PTY. No Enter binding — the two start actions are not
    // interchangeable enough for a blind default.
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      cleanup(null);
    };
    document.addEventListener('keydown', onKey, true);
    overlay.querySelector('#resume-cancel').onclick = () => cleanup(null);
    overlay.querySelector('#resume-fresh').onclick = () => cleanup('fresh');
    overlay.querySelector('#resume-go').onclick = () => cleanup('resume');
    overlay.onclick = (e) => { if (e.target === overlay) cleanup(null); };
  });
}

/**
 * `impact` is the server's sentence about what this restart actually costs —
 * a tmux-backed agent keeps running through it (#620), so the old unconditional
 * "running agents will be interrupted" was false for most tabs. The server owns
 * the wording because it owns the session list and the shutdown predicate; the
 * literal below is the fallback for a server that doesn't send one.
 */
function showRestartConfirmDialog(impact) {
  let resolve;
  const promise = new Promise(r => { resolve = r; });

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal">
      <h2>Restart DeepSteve?</h2>
      <p style="font-size:13px;color:var(--ds-text-secondary);margin-bottom:16px;">This will restart the server and reload the page. ${escapeHtml(impact || 'Running agents will be interrupted but sessions will be restored.')}</p>
      <div class="modal-buttons">
        <button class="btn-secondary" id="restart-confirm-cancel">Cancel</button>
        <button class="btn-primary" id="restart-confirm-ok">Restart</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  let cleaned = false;
  const cleanup = (result) => {
    if (cleaned) return;
    cleaned = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    resolve(result);
  };
  overlay.querySelector('#restart-confirm-cancel').onclick = () => cleanup(false);
  overlay.querySelector('#restart-confirm-ok').onclick = () => cleanup(true);
  const onKey = (e) => {
    // Stop all key events from reaching the terminal while modal is open
    e.stopPropagation();
    e.preventDefault();
    if (e.key === 'Enter') cleanup(true);
    else if (e.key === 'Escape') cleanup(false);
  };
  document.addEventListener('keydown', onKey, true);

  return { promise, dismiss: cleanup };
}

// Meta Controls consent (#519): an agent called meta_type while the setting is
// off. The server holds the pending tool call while every window shows this
// dialog; the first decision wins (POST /api/meta-controls-consent) and the
// server broadcasts confirm-meta-controls-resolved so other windows' copies
// dismiss. Approving flips the persistent metaControlsEnabled setting — exactly
// what the Settings toggle does.
let metaConsentDialog = null;

function dismissMetaControlsConsentDialog() {
  if (metaConsentDialog) metaConsentDialog.dismiss();
}

function showMetaControlsConsentDialog(msg) {
  dismissMetaControlsConsentDialog(); // never stack two

  const requesterName = msg.requester?.name || msg.requester?.id || 'An agent';
  const targetName = msg.target?.name || msg.target?.id || 'a session';
  const isSelf = !!msg.requester?.id && msg.requester.id === msg.target?.id;

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal">
      <h2>Enable Meta Controls?</h2>
      <p style="font-size:13px;color:var(--ds-text-secondary);margin-bottom:8px;">
        Agent session <strong id="meta-consent-requester"></strong> wants to type into
        <span id="meta-consent-target-wrap">session <strong id="meta-consent-target"></strong></span>,
        which requires the <strong>Meta Controls</strong> setting (currently off).
      </p>
      <p style="font-size:13px;color:var(--ds-text-secondary);margin-bottom:16px;">
        Meta Controls lets agents send keystrokes to any session — including their own,
        which enables self-driving loops. Enabling it keeps the setting on until you turn
        it off in Settings.
      </p>
      <div class="modal-buttons">
        <button class="btn-secondary" id="meta-consent-cancel">Cancel</button>
        <button class="btn-primary" id="meta-consent-ok">Enable</button>
      </div>
    </div>`;
  // Session names are user data — set via textContent, never interpolated HTML.
  overlay.querySelector('#meta-consent-requester').textContent = requesterName;
  if (isSelf) {
    overlay.querySelector('#meta-consent-target-wrap').textContent = 'its own terminal';
  } else {
    overlay.querySelector('#meta-consent-target').textContent = targetName;
  }
  document.body.appendChild(overlay);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    metaConsentDialog = null;
  };
  const decide = (decision) => {
    cleanup();
    fetch('/api/meta-controls-consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    }).catch(() => {});
  };
  overlay.querySelector('#meta-consent-cancel').onclick = () => decide('declined');
  overlay.querySelector('#meta-consent-ok').onclick = () => decide('confirmed');
  const onKey = (e) => {
    // Stop all key events from reaching the terminal while the modal is open.
    e.stopPropagation();
    e.preventDefault();
    // Deliberately no Enter→approve: enabling a security gate takes a click.
    if (e.key === 'Escape') decide('declined');
  };
  document.addEventListener('keydown', onKey, true);

  metaConsentDialog = { dismiss: cleanup };
}

// One-time engine migration offer (#620). Every install that has ever saved
// settings has an explicit "engine": "node-pty" on disk, so changing the schema
// default moves nobody — those users get asked instead of migrated behind their
// back. Shown from the startup /api/engines fetch, so a daemon that booted with no
// browser open simply offers when one appears. Either answer latches
// engineMigrationOffered, and the resulting settings broadcast dismisses the copy
// open in any other window.
let engineMigrationDialog = null;

function dismissEngineMigrationOffer() {
  if (engineMigrationDialog) engineMigrationDialog.dismiss();
}

function showEngineMigrationOffer() {
  if (engineMigrationDialog) return; // already asking — don't stack or reset it

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal">
      <h2>tmux is available</h2>
      <p style="font-size:13px;color:var(--ds-text-secondary);margin-bottom:16px;">
        You have tmux but are using the node-pty backend. tmux support in DeepSteve is
        getting first-class support and your sessions will survive restarts.
      </p>
      <p style="font-size:12px;color:var(--ds-text-secondary);margin-bottom:16px;">
        You can change this anytime in Settings → Terminal → Default Terminal Engine.
      </p>
      <div class="modal-buttons">
        <button class="btn-secondary" id="engine-migrate-keep">Keep as-is</button>
        <button class="btn-primary" id="engine-migrate-go">Migrate to tmux</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    engineMigrationDialog = null;
  };
  const decide = (decision) => {
    cleanup();
    fetch('/api/engine-migration', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    }).catch(() => {});
  };
  overlay.querySelector('#engine-migrate-keep').onclick = () => decide('keep');
  overlay.querySelector('#engine-migrate-go').onclick = () => decide('migrate');
  const onKey = (e) => {
    e.stopPropagation();
    e.preventDefault();
    // Escape is "keep as-is", not "ask me again": either way the offer is answered
    // once. The setting stays reachable in Settings.
    if (e.key === 'Escape') decide('keep');
  };
  document.addEventListener('keydown', onKey, true);

  engineMigrationDialog = { dismiss: cleanup };
}

function showReloadOverlay() {
  const overlay = document.createElement('div');
  // Scope to #terminals (not the viewport) so this centers on the same box as the
  // per-terminal "Reconnecting..." overlay, regardless of which side rails/panels are open (#572).
  overlay.className = 'reload-overlay';
  overlay.style.cursor = 'default';
  overlay.innerHTML = `
    <div style="text-align:center;">
      <div class="reload-spinner"></div>
      <div style="color:var(--ds-text-bright);font-size:16px;font-weight:600;margin-top:16px;">Restarting...</div>
    </div>`;
  (document.getElementById('terminals') || document.body).appendChild(overlay);
}

/**
 * `serverClosed`: the server already closed this display tab (an agent's close_display_tab, or a
 * decision tab closing itself), so there is no lock to honour and no DELETE to send. An echo
 * DELETE from every window could otherwise land after a "Reopen closed tab" and close it again.
 */
function killSession(id, { serverClosed = false } = {}) {
  const session = sessions.get(id);
  if (!session) return;
  // The one guard every UI close passes through — ✕, the menu, ⌘K, a mod's killSession even
  // with `force` — because a locked tab removed here would leave the server keeping a page no
  // window shows (#715).
  if (session.type === 'display-tab' && session.locked && !serverClosed) {
    showToast(`"${session.name}" is locked — right-click the tab to unlock it`);
    return;
  }

  // The Super view pane lives inside session.container, so removing the container
  // takes its DOM with it — but not its poll timer or its Map entry (#672).
  SessionHistory.discard(id);

  if (session.type === 'mod-tab' || session.type === 'display-tab' || session.type === 'project-mod') {
    // Mod/display/project-mod tabs: no PTY/WS to clean up
    if (session.type === 'display-tab' && !serverClosed) {
      // The name rides along so "Reopen closed tab" brings it back under the name shown here.
      const { name, cwd } = session;
      fetch(`/api/display-tab/${id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }).then(res => {
        // Locked between our last state message and this close: the server kept it, so put it back.
        if (res.status === 409 && !sessions.has(id)) {
          displayTabLocks.add(id);
          createDisplayTab(id, name, { cwd });
          showToast(`"${name}" is locked — right-click the tab to unlock it`);
        }
      }).catch(() => {});
    }
    // A project mod is deliberately NOT deleted here: closing its tab is closing a
    // window onto something durable, not unregistering it. Deleting is an explicit
    // action in the rail's right-click menu (#618).
    if (session.resizeObserver) session.resizeObserver.disconnect();
    session.container.remove();
  } else {
    // Tell server to close this client's connection to the shell.
    // If no other clients are connected, the server kills the shell immediately.
    // If other clients remain, the shell stays alive for them.
    try { session.ws.sendJSON({ type: 'close-session' }); } catch {}

    if (session.resizeObserver) session.resizeObserver.disconnect();
    // Untrack reconnect state before closing (#556): wrapper.close() stops the
    // retry loop without firing onreconnected, so a tab closed mid-outage
    // would otherwise pin the connection-lost banner forever.
    session.connHandle?.untrack();
    session.ws.close();
    session.term.dispose();
    session.container.remove();
  }

  // Compute adjacent tab BEFORE removing from DOM
  const nextId = (activeId === id) ? TabManager.getAdjacentTabId(id) : null;

  TabManager.removeTab(id);
  sessions.delete(id);

  SessionStores.remove(getWindowId(), id);

  // Switch to adjacent tab (left preferred, then right)
  if (activeId === id) {
    if (nextId && sessions.has(nextId)) {
      switchTo(nextId);
    } else {
      activeId = null;
      ActiveTab.clear();
      ModManager.notifyActiveSessionChanged(null);
    }
  }

  updateEmptyState();

  // Notify mods of session list change
  notifyTabsChanged();
}

/**
 * Send a session to another browser window.
 * Like killSession() but does NOT send DELETE to server — the shell stays alive
 * and the target window adopts it via createSession().
 */
async function sendToWindow(id, targetWindowId) {
  const session = sessions.get(id);
  if (!session) return;

  // Send session data and wait for ack from target window
  try {
    await WindowManager.sendSessionToWindow(targetWindowId, {
      id,
      type: session.type || 'terminal',
      cwd: session.cwd,
      name: session.name,
      // Project-view filings (#726) are the tab's, so they go where it goes.
      views: session.views,
    });
  } catch (err) {
    // Target window didn't ack — keep the session
    console.warn(`Send to window failed: ${err.message}. Keeping session.`);
    return;
  }

  // Ack received — clean up locally (no server DELETE — shell stays alive for 30s grace period;
  // display-tab HTML stays on disk so the target window can fetch it)
  SessionHistory.discard(id);
  if (session.resizeObserver) session.resizeObserver.disconnect();
  session.connHandle?.untrack(); // see killSession (#556)
  if (session.ws) session.ws.close();
  if (session.term) session.term.dispose();
  session.container.remove();

  // Compute adjacent tab BEFORE removing from DOM
  const nextId = (activeId === id) ? TabManager.getAdjacentTabId(id) : null;

  TabManager.removeTab(id);
  sessions.delete(id);

  SessionStores.remove(getWindowId(), id);

  // Switch to adjacent tab (left preferred, then right)
  if (activeId === id) {
    if (nextId && sessions.has(nextId)) {
      switchTo(nextId);
    } else {
      activeId = null;
      ActiveTab.clear();
      ModManager.notifyActiveSessionChanged(null);
    }
  }

  updateEmptyState();
  notifyTabsChanged();
}

/**
 * Rename a session
 */
function renameSession(id) {
  const session = sessions.get(id);
  if (!session) return;

  TabManager.promptRename(id, session.name, (newName) => {
    const name = newName || getDefaultTabName(session.cwd);
    // A project-mod tab's name IS the mod's name (#618) — renaming it here and not on
    // the mod would be undone by the very next 'project-mods' broadcast, which
    // re-derives every open tab's label from the registry. Write it to the registry
    // instead and let the broadcast bring it back.
    if (session.type === 'project-mod' && session.projectModId) {
      fetch('/api/project-mods/' + encodeURIComponent(session.projectModId), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }).catch(() => {});
      return;
    }
    session.name = name;
    TabManager.updateLabel(id, name);
    SessionStores.rename(getWindowId(), id, name);
    // Tell server so it persists across tab close/restore (skip for mod tabs — no WS)
    if (session.ws) session.ws.sendJSON({ type: 'rename', name });
    // A project view can match on the name (#726), so a rename can take the tab you are
    // looking at out of the view on screen. Move the view to it rather than snap away.
    if (id === activeId) revealTabContext(id);
    notifyTabsChanged();
  });
}

/** The directory a new tab inherits from the active one — its cwd, never a worktree (newTabCwd). */
function inheritedCwd() {
  return newTabCwd(activeId ? sessions.get(activeId)?.cwd : null) || null;
}

/**
 * Quick new session in same repo as active session. `extra` is merged into the new session's
 * opts — a view launcher passes its filing as `views`.
 */
function quickNewSession(extra = {}) {
  // If a context is selected and the active tab isn't already inside it, open
  // the new tab in the context's repo instead (folder-based context, #522).
  if (requestNewTabInContext(extra)) return;
  // Pass the active tab as the parent so the new tab can inherit its /rc state.
  createSession(inheritedCwd() || '~', null, true, { agentType: getDefaultAgentType(), rcParent: activeId, ...extra });
}

function quickNewTerminal() {
  createSession(inheritedCwd() || '~', null, true, { agentType: 'terminal' });
}

/** Get the default agent type from cached settings */
function getDefaultAgentType() {
  // Cached from /api/agents fetch at init
  return window.__deepsteveDefaultAgent || 'claude';
}

/**
 * Initialize the engines dropdown (shown when multiple agents are enabled).
 * Sets up the document-level click-to-close listener once, then builds the UI.
 */
function initEnginesDropdown() {
  document.addEventListener('click', () => {
    document.getElementById('engines-menu')?.classList.remove('open');
  });
  refreshEnginesDropdown();
}

/**
 * Rebuild the engines dropdown UI. Safe to call multiple times —
 * clone-replaces the button to clear stale event listeners.
 */
function refreshEnginesDropdown() {
  const agents = window.__deepsteveAgents || [];
  const enabledAgents = agents.filter(a => a.enabled);

  const dropdown = document.getElementById('engines-dropdown');
  const oldBtn = document.getElementById('engines-btn');
  const menu = document.getElementById('engines-menu');

  if (enabledAgents.length <= 1) {
    dropdown.style.display = 'none';
    return;
  }

  dropdown.style.display = 'flex';

  // Clone-replace button to clear old event listeners
  const btn = oldBtn.cloneNode(true);
  oldBtn.replaceWith(btn);

  // Build menu items
  menu.innerHTML = enabledAgents.map(a => {
    const isDefault = a.id === window.__deepsteveDefaultAgent;
    return `<div class="dropdown-item ${isDefault ? 'active' : 'clickable'}" data-agent="${escapeHtml(String(a.id))}">${escapeHtml(String(a.name))}${isDefault ? ' ✓' : ''}</div>`;
  }).join('');

  // Write the LABEL, never the button. #engines-btn is the only nav button with a dynamic label, and
  // `btn.textContent = …` would take .btn-icon down with it — the icon is markup-owned inline SVG
  // (the cloneNode above deliberately preserves it), so the button would lose its icon here on load
  // and again on every hover (#552). aria-label tracks the label so the accessible name matches
  // what's on screen even in the collapsed rail, where .btn-label is display:none and the name would
  // otherwise silently fall back to the title.
  const setEngineLabel = (text) => {
    btn.querySelector('.btn-label').textContent = text;
    btn.setAttribute('aria-label', text);
  };

  // Update button text (short name by default, full name on hover)
  const currentAgent = agents.find(a => a.id === window.__deepsteveDefaultAgent);
  setEngineLabel(currentAgent?.shortName || currentAgent?.name || 'Engine');
  btn.title = currentAgent?.name || 'Engine';

  btn.addEventListener('mouseenter', () => {
    const a = agents.find(a => a.id === window.__deepsteveDefaultAgent);
    setEngineLabel(a?.name || 'Engine');
  });
  btn.addEventListener('mouseleave', () => {
    const a = agents.find(a => a.id === window.__deepsteveDefaultAgent);
    setEngineLabel(a?.shortName || a?.name || 'Engine');
  });

  // Handle clicks on menu items
  menu.querySelectorAll('.dropdown-item').forEach(item => {
    item.addEventListener('click', () => {
      const agentId = item.dataset.agent;
      window.__deepsteveDefaultAgent = agentId;
      menu.querySelectorAll('.dropdown-item').forEach(i => {
        const a = agents.find(ag => ag.id === i.dataset.agent);
        const isSelected = i.dataset.agent === agentId;
        i.textContent = (a?.name || '') + (isSelected ? ' ✓' : '');
      });
      const newDefault = agents.find(a => a.id === agentId);
      setEngineLabel(newDefault?.name || 'Engine');
      btn.title = newDefault?.name || 'Engine';
      menu.classList.remove('open');
    });
  });

  // Toggle dropdown
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.classList.toggle('open');
  });
}

// Close fn for the currently-open new-tab menu, or null — single source of truth so a
// repeat press of the trigger toggles the menu closed instead of reopening it (#574).
let newTabMenuCloser = null;

/**
 * Show dropdown menu for new tab options (recent repos + actions)
 */
function showNewTabMenu(e) {
  // Toggle: a repeat press of the trigger (the ▾, or the rail long-press/right-click
  // on +) while the menu is open closes it instead of reopening (#574).
  if (newTabMenuCloser) { newTabMenuCloser(); return; }
  // Defensive: drop any stray menu that lost its tracker (shouldn't happen).
  document.querySelector('.new-tab-menu')?.remove();

  const menu = document.createElement('div');
  menu.className = 'new-tab-menu context-menu';

  const agents = window.__deepsteveAgents || [];
  const enabledAgents = agents.filter(a => a.enabled);
  const currentAgent = getDefaultAgentType();

  // Build agent submenu item (only if multiple enabled)
  let html = '';
  if (enabledAgents.length > 1) {
    const currentAgentName = agentLabel(agents.find(a => a.id === currentAgent)) || 'Claude Code';
    html += `<div class="context-menu-item context-menu-has-submenu" id="agent-submenu-trigger">Agent: ${escapeHtml(currentAgentName)} <span class="context-menu-arrow"></span></div>`;
  }

  // Build recent dirs section. With a context active (#573), the context's repos
  // are listed first (in stored order), then a separator, then the remaining
  // recents — ordering, not filtering. "All" / disabled → identical to before.
  const recentDirs = SessionStore.getRecentDirs();
  const INITIAL_SHOW = 10;
  const MORE_INCREMENT = 20;
  const ctxInfo = getActiveContextInfo();               // { name, dirs } | null
  const { contextGroup, rest } =
    orderRecentDirsByContext(ctxInfo ? ctxInfo.dirs : [], recentDirs);
  // Single easy-to-change spot for the top-group header text (empty → no header).
  const ctxHeaderLabel = ctxInfo ? ctxInfo.name : '';
  let recentShown = 0;

  // Disambiguate duplicate leaf names across BOTH groups by appending parent dir.
  const leafCounts = {};
  for (const d of [...contextGroup, ...rest]) {
    const leaf = d.path.split('/').pop();
    leafCounts[leaf] = (leafCounts[leaf] || 0) + 1;
  }
  const dirItem = (d) => {
    const parts = d.path.split('/');
    const leaf = parts.pop();
    const label = leafCounts[leaf] > 1 && parts.length > 0
      ? `${leaf} (${parts.pop()})`
      : leaf;
    return recentDirItem(d.path, label);
  };
  // The rest of this menu is a template, but a directory name must never pass through
  // one (#747). Each recent dir gets an empty slot here, and the slot is replaced with a
  // real element from dirItem() once `menu.innerHTML` has been set.
  const recentSlots = [];
  const dirSlotHtml = (d) => {
    recentSlots.push(d);
    return `<div data-recent-slot="${recentSlots.length - 1}"></div>`;
  };

  // Top group: the active context's repos (all of them, stored order).
  if (contextGroup.length > 0) {
    if (ctxHeaderLabel) html += `<div class="context-menu-header">${escapeHtml(ctxHeaderLabel)}</div>`;
    for (const d of contextGroup) html += dirSlotHtml(d);
    html += '<div class="context-menu-separator"></div>';
  }

  // Bottom group: the rest of the recents (paginated, as before).
  if (rest.length > 0) {
    html += '<div class="context-menu-header">Recent</div>';
    const initialSlice = rest.slice(0, INITIAL_SHOW);
    recentShown = initialSlice.length;
    for (const d of initialSlice) html += dirSlotHtml(d);
    if (rest.length > INITIAL_SHOW) {
      html += `<div class="context-menu-item context-menu-more" data-action="more">More...</div>`;
    }
    html += '<div class="context-menu-separator" id="recent-dirs-separator"></div>';
  }
  html += `
    <div class="context-menu-item" data-action="worktree">New worktree...</div>
    <div class="context-menu-item" data-action="repo">New tab in repo...</div>
    <div class="context-menu-item" data-action="terminal">New terminal</div>
    <div class="context-menu-item context-menu-has-submenu" id="tmux-attach-trigger">Attach tmux session <span class="context-menu-arrow"></span></div>
  `;

  // Add automations section
  html += '<div class="context-menu-separator"></div>';
  html += '<div class="context-menu-header">Automations</div>';
  for (const auto of cachedAutomations) {
    const icon = auto.icon || '\u26A1';
    const label = `${icon} ${auto.name}`;
    html += `<div class="context-menu-item" data-action="automation" data-automation-id="${escapeHtml(String(auto.id))}">${escapeHtml(label)}</div>`;
  }
  html += '<div class="context-menu-item" data-action="manage-automations">Manage Automations\u2026</div>';

  // Add mod tab items
  const modTabItems = ModManager.getNewTabItems();
  if (modTabItems.length > 0) {
    html += '<div class="context-menu-separator"></div>';
    for (const item of modTabItems) {
      html += `<div class="context-menu-item" data-action="mod-tab" data-mod-id="${escapeHtml(String(item.modId))}">${escapeHtml(String(item.label))}</div>`;
    }
  }

  // New window + session recovery options
  html += '<div class="context-menu-separator"></div>';
  html += '<div class="context-menu-item" data-action="new-window">New window</div>';
  html += '<div class="context-menu-item" data-action="restore-sessions">Restore sessions…</div>';

  menu.innerHTML = html;
  menu.querySelectorAll('[data-recent-slot]').forEach(slot => {
    slot.replaceWith(dirItem(recentSlots[Number(slot.dataset.recentSlot)]));
  });

  // Set up agent submenu
  const agentTrigger = menu.querySelector('#agent-submenu-trigger');
  let submenu = null;
  if (agentTrigger) {
    const showSubmenu = () => {
      if (submenu) return;
      submenu = document.createElement('div');
      submenu.className = 'context-menu context-submenu';
      submenu.innerHTML = enabledAgents.map(a => {
        const isSelected = a.id === getDefaultAgentType();
        return `<div class="context-menu-item" data-agent="${escapeHtml(String(a.id))}">${isSelected ? '&#10003; ' : '&nbsp;&nbsp; '}${escapeHtml(String(agentLabel(a)))}</div>`;
      }).join('');
      // Append to body (not agentTrigger) to avoid overflow clipping from .new-tab-menu
      document.body.appendChild(submenu);

      // Position next to trigger
      const triggerRect = agentTrigger.getBoundingClientRect();
      submenu.style.left = (triggerRect.right + 2) + 'px';
      submenu.style.top = triggerRect.top + 'px';
      const subRect = submenu.getBoundingClientRect();
      if (subRect.right > window.innerWidth) {
        submenu.style.left = (triggerRect.left - subRect.width - 2) + 'px';
      }
      if (subRect.bottom > window.innerHeight) {
        submenu.style.top = (window.innerHeight - subRect.height - 8) + 'px';
      }

      submenu.addEventListener('mouseleave', delayedHideSubmenu);
      submenu.addEventListener('click', (ev) => {
        const item = ev.target.closest('.context-menu-item');
        if (!item) return;
        ev.stopPropagation();
        const agentId = item.dataset.agent;
        window.__deepsteveDefaultAgent = agentId;
        const newName = agents.find(a => a.id === agentId)?.name || 'Claude Code';
        agentTrigger.innerHTML = `Agent: ${escapeHtml(newName)} <span class="context-menu-arrow"></span>`;
        initEnginesDropdown();
        hideSubmenu();
      });
    };
    const hideSubmenu = () => {
      if (submenu) { submenu.remove(); submenu = null; }
    };
    const delayedHideSubmenu = () => {
      setTimeout(() => {
        if (submenu && !submenu.matches(':hover') && !agentTrigger.matches(':hover')) {
          hideSubmenu();
        }
      }, 100);
    };
    agentTrigger.addEventListener('mouseenter', showSubmenu);
    agentTrigger.addEventListener('mouseleave', delayedHideSubmenu);
    agentTrigger.addEventListener('click', (ev) => {
      ev.stopPropagation();
      submenu ? hideSubmenu() : showSubmenu();
    });
  }

  // Set up tmux attach submenu
  const tmuxTrigger = menu.querySelector('#tmux-attach-trigger');
  let tmuxSubmenu = null;
  if (tmuxTrigger) {
    let tmuxHideTimer = null;
    const hideTmuxSubmenu = () => { if (tmuxSubmenu) { tmuxSubmenu.remove(); tmuxSubmenu = null; } };
    const delayedHideTmux = () => { tmuxHideTimer = setTimeout(hideTmuxSubmenu, 100); };
    const cancelHideTmux = () => { clearTimeout(tmuxHideTimer); };

    const showTmuxSubmenu = async () => {
      cancelHideTmux();
      if (tmuxSubmenu) return;
      tmuxSubmenu = document.createElement('div');
      tmuxSubmenu.className = 'context-menu context-submenu';
      tmuxSubmenu.innerHTML = '<div class="context-menu-item" style="opacity:0.5;pointer-events:none">Loading...</div>';
      document.body.appendChild(tmuxSubmenu);
      const triggerRect = tmuxTrigger.getBoundingClientRect();
      tmuxSubmenu.style.left = (triggerRect.right + 2) + 'px';
      tmuxSubmenu.style.top = triggerRect.top + 'px';

      try {
        const data = await fetch('/api/tmux-sessions').then(r => r.json());
        if (!tmuxSubmenu) return; // closed while fetching
        const sessions = data.sessions || [];
        if (sessions.length === 0) {
          tmuxSubmenu.innerHTML = '<div class="context-menu-item" style="opacity:0.5;pointer-events:none">No tmux sessions</div>';
        } else {
          tmuxSubmenu.innerHTML = sessions.map(s => {
            const label = s.attached ? `${s.name} (attached)` : s.name;
            return `<div class="context-menu-item" data-tmux-session="${escapeHtml(s.name)}">${escapeHtml(label)}</div>`;
          }).join('');
          tmuxSubmenu.addEventListener('click', (ev) => {
            const item = ev.target.closest('.context-menu-item');
            if (!item || !item.dataset.tmuxSession) return;
            ev.stopPropagation();
            const sessionName = item.dataset.tmuxSession;
            close();
            createTmuxAttachSession(sessionName);
          });
        }
        // Reposition in case size changed
        const subRect = tmuxSubmenu.getBoundingClientRect();
        if (subRect.right > window.innerWidth) {
          tmuxSubmenu.style.left = (triggerRect.left - subRect.width - 2) + 'px';
        }
        if (subRect.bottom > window.innerHeight) {
          tmuxSubmenu.style.top = (window.innerHeight - subRect.height - 8) + 'px';
        }
      } catch {
        if (tmuxSubmenu) tmuxSubmenu.innerHTML = '<div class="context-menu-item" style="opacity:0.5;pointer-events:none">tmux not available</div>';
      }
      if (tmuxSubmenu) {
        tmuxSubmenu.addEventListener('mouseenter', cancelHideTmux);
        tmuxSubmenu.addEventListener('mouseleave', delayedHideTmux);
      }
    };

    tmuxTrigger.addEventListener('mouseenter', showTmuxSubmenu);
    tmuxTrigger.addEventListener('mouseleave', delayedHideTmux);
    tmuxTrigger.addEventListener('click', (ev) => {
      ev.stopPropagation();
      tmuxSubmenu ? hideTmuxSubmenu() : showTmuxSubmenu();
    });
  }

  // Position below the dropdown arrow button
  const btn = e.target.closest('#new-btn-dropdown') || e.target.closest('#new-btn-group');
  const rect = btn.getBoundingClientRect();
  const isVertical = document.getElementById('app-container').classList.contains('vertical-layout');

  if (isVertical) {
    menu.style.left = (rect.right + 4) + 'px';
    menu.style.top = rect.top + 'px';
  } else {
    menu.style.left = rect.left + 'px';
    menu.style.top = (rect.bottom + 4) + 'px';
  }

  document.body.appendChild(menu);

  // Adjust if off-screen
  const menuRect = menu.getBoundingClientRect();
  if (menuRect.right > window.innerWidth) {
    menu.style.left = (window.innerWidth - menuRect.width - 8) + 'px';
  }
  if (menuRect.bottom > window.innerHeight) {
    menu.style.top = (window.innerHeight - menuRect.height - 8) + 'px';
  }

  // Handle selection
  const selectItem = async (ev) => {
    const item = ev.target.closest('.context-menu-item');
    if (!item) return;
    const action = item.dataset.action;
    if (!action) return; // ignore clicks on items without actions (e.g. agent submenu trigger)
    // "More" button: append next batch of the remaining recents (the `rest`
    // group — context repos above the separator are shown in full) (#573).
    if (action === 'more') {
      ev.stopPropagation();
      const moreBtn = item;
      const nextSlice = rest.slice(recentShown, recentShown + MORE_INCREMENT);
      recentShown += nextSlice.length;
      const separator = menu.querySelector('#recent-dirs-separator');
      for (const d of nextSlice) menu.insertBefore(dirItem(d), moreBtn);
      if (recentShown >= rest.length) {
        moreBtn.remove();
      }
      // Re-check if menu extends off-screen after adding items
      const updatedRect = menu.getBoundingClientRect();
      if (updatedRect.bottom > window.innerHeight) {
        menu.style.top = (window.innerHeight - updatedRect.height - 8) + 'px';
      }
      return;
    }
    close();
    if (action === 'recent') {
      createSession(item.dataset.path, null, true, { agentType: getDefaultAgentType() });
    } else if (action === 'terminal') {
      quickNewTerminal();
    } else if (action === 'worktree') {
      await promptWorktreeSession();
    } else if (action === 'repo') {
      await promptRepoSession();
    } else if (action === 'automation') {
      fetch('/api/start-automation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ automationId: item.dataset.automationId, windowId: getWindowId() }),
      }).catch(err => console.error('Failed to start automation:', err));
    } else if (action === 'manage-automations') {
      ModManager.showAutomationsModal();
    } else if (action === 'mod-tab') {
      createModTab(item.dataset.modId);
    } else if (action === 'opencode') {
      createSession(inheritedCwd() || '~', null, true, { agentType: 'opencode' });
    } else if (action === 'new-window') {
      openNewWindow();
    } else if (action === 'restore-sessions') {
      reopenSessionRestore();
    }
  };

  menu.addEventListener('click', selectItem);

  // Close on outside click. The trigger button subtree (btn) counts as "inside" so its
  // mousedown never pre-closes the menu — that lets the click/contextmenu-time toggle at
  // the top of showNewTabMenu decide, which is what makes a repeat press close it (#574).
  const close = () => {
    menu.remove();
    if (submenu) submenu.remove();
    if (tmuxSubmenu) tmuxSubmenu.remove();
    document.removeEventListener('mousedown', closeHandler);
    newTabMenuCloser = null;
  };
  const closeHandler = (ev) => {
    if (!menu.contains(ev.target) && !(submenu && submenu.contains(ev.target)) && !(tmuxSubmenu && tmuxSubmenu.contains(ev.target)) && !btn.contains(ev.target)) {
      close();
    }
  };
  newTabMenuCloser = close;
  setTimeout(() => document.addEventListener('mousedown', closeHandler), 0);
}

/**
 * Wire the "+" (#new-btn): plain click opens the default tab, and — in the collapsed icon rail,
 * where CSS hides the ▾ caret (#new-btn-dropdown) — long-press and right-click open the same
 * new-tab menu the ▾ opens elsewhere (#567). Gated to the rail: in horizontal / expanded-vertical
 * the visible ▾ is the affordance, so + keeps its plain click and the native context menu there.
 *
 * Click, contextmenu, and long-press share one owner so they can share the `longPressFired` flag —
 * cleaner than suppressing the post-long-press click across separate listeners by phase ordering.
 */
function wireNewTabGestures() {
  const newBtn = document.getElementById('new-btn');
  if (!newBtn) return;
  const inIconRail = () => document.getElementById('app-container')?.classList.contains('icon-rail');

  let longPressFired = false;

  // Plain click — open the default tab, unless a long-press just opened the menu.
  newBtn.addEventListener('click', () => {
    if (longPressFired) { longPressFired = false; return; }
    quickNewSession();
  });

  // Right-click — rail only; elsewhere let the native menu show and the ▾ do the job.
  newBtn.addEventListener('contextmenu', (e) => {
    if (!inIconRail()) return;
    e.preventDefault();
    showNewTabMenu(e); // anchors via #new-btn-group, flyout-right (showNewTabMenu's vertical branch)
  });

  // Long-press (mouse + touch) — rail only. Mirrors tab-manager's pointer skeleton with a hold timer.
  const LONG_PRESS_MS = 500;
  const MOVE_SLOP = 8;
  let pressTimer = null;
  const onDown = (e) => {
    if (!inIconRail()) return;
    if (e.type === 'mousedown' && e.button !== 0) return; // left only; right-click handled above
    const sx = e.touches ? e.touches[0].clientX : e.clientX;
    const sy = e.touches ? e.touches[0].clientY : e.clientY;
    longPressFired = false; // reset every press so a click-less touch long-press can't swallow a later click
    const onMove = (me) => {
      const cx = me.touches ? me.touches[0].clientX : me.clientX;
      const cy = me.touches ? me.touches[0].clientY : me.clientY;
      if (Math.abs(cx - sx) > MOVE_SLOP || Math.abs(cy - sy) > MOVE_SLOP) cancel();
    };
    const cancel = () => {
      clearTimeout(pressTimer);
      pressTimer = null;
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('mouseup', cancel);
      document.removeEventListener('touchend', cancel);
    };
    pressTimer = setTimeout(() => {
      longPressFired = true; // suppresses the click that follows the release
      showNewTabMenu(e);
      cancel();
      // Lifting a finger after a touch long-press synthesizes mousedown→mouseup→click on the
      // button AFTER the menu is already open. showNewTabMenu closes on an outside mousedown, so
      // swallow that one synthetic mousedown if it lands on the button — otherwise touch long-press
      // opens then instantly dismisses. Mouse press-hold ends with mouseup only (no mousedown), so
      // this one-shot capture listener simply falls through and removes itself there.
      const swallowSynthetic = (me) => {
        if (newBtn.contains(me.target)) me.stopPropagation();
        document.removeEventListener('mousedown', swallowSynthetic, true);
      };
      document.addEventListener('mousedown', swallowSynthetic, true);
    }, LONG_PRESS_MS);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('touchmove', onMove, { passive: true });
    document.addEventListener('mouseup', cancel);
    document.addEventListener('touchend', cancel);
  };
  newBtn.addEventListener('mousedown', onDown);
  newBtn.addEventListener('touchstart', onDown, { passive: true });
}

/**
 * Prompt for worktree name and create session
 */
async function promptWorktreeSession() {
  const cwd = inheritedCwd();   // a worktree started from inside one is its repo's, not nested in it
  if (!cwd) return promptRepoSession();

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal">
      <h2>New worktree</h2>
      <p style="font-size: 13px; color: var(--ds-text-secondary); margin-bottom: 12px;">
        Creates a git worktree and opens Claude in it.
      </p>
      <input type="text" id="worktree-name" placeholder="e.g. feature-auth, bugfix-123" style="width: 100%; box-sizing: border-box;">
      <div class="modal-buttons" style="margin-top: 16px;">
        <button class="btn-secondary" id="wt-cancel">Cancel</button>
        <button class="btn-primary" id="wt-create">Create</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const input = overlay.querySelector('#worktree-name');
  input.focus();

  return new Promise((resolve) => {
    const submit = () => {
      const name = input.value.trim();
      overlay.remove();
      if (name) {
        createSession(cwd, null, true, { worktree: name, agentType: getDefaultAgentType() });
      }
      resolve();
    };

    overlay.querySelector('#wt-cancel').onclick = () => { overlay.remove(); resolve(); };
    overlay.querySelector('#wt-create').onclick = submit;
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    overlay.onclick = (e) => { if (e.target === overlay) { overlay.remove(); resolve(); } };
  });
}

/**
 * Prompt for directory and create session
 */
async function promptRepoSession(extra = {}) {
  // Pure directory picker (#575): the per-session "Recent sessions" list was removed —
  // session resume lives on dedicated surfaces (empty-state recents, the ▾ menu's
  // "Restore sessions…" #560 modal, the command palette). With a context active, still
  // surface its repos first as directory quick-picks (#573).
  const ctxInfo = getActiveContextInfo();
  const result = await showDirectoryPicker({
    contextDirs: ctxInfo ? ctxInfo.dirs : [],
    contextLabel: ctxInfo ? ctxInfo.name : '',
  });
  if (result === null) return;
  createSession(result, null, true, { agentType: getDefaultAgentType(), ...extra });
}

/**
 * Where a window with no tabs should land (#597).
 *
 * The empty state is the landing surface, not a backdrop: it already carries "+ New",
 * the recent-session chips (#533) and "Restore sessions…" (#560). Opening a modal
 * directory picker on top of it is what made the new-window flow unpleasant —
 * cancelling that modal put you exactly where you wanted to be. So prompt only when
 * the empty state is genuinely bare (a first run with no recents), where the picker is
 * onboarding rather than an obstacle. And never prompt right after the user dismissed
 * the restore modal — that is two modals in a row.
 *
 * #695 upgrades exactly that bare branch, and nowhere else. "No tabs, no recents, not
 * declined" is the only state in which interrupting somebody is free, so it is the only
 * state the welcome card appears in — a browser opened fresh against an install that
 * already has recents is somebody who knows what this is, and gets the picker it always
 * got. Skipping hands straight back to promptRepoSession(), so the old path is intact
 * one click away and the two can never race: this returns without calling it, or the
 * card calls it for us.
 */
async function landWithNoTabs({ declined = false } = {}) {
  await recentSessionsReady;
  if (declined || recentSessions.length > 0) {
    updateEmptyState();
    document.getElementById('empty-state-btn')?.focus();  // so Enter opens a tab
    return;
  }
  if (!Onboarding.hasOnboarded()) {
    Onboarding.showWelcomeCard({
      windowId: getWindowId(),
      onSkip: () => promptRepoSession(),
    });
    return;
  }
  await promptRepoSession();
}

/**
 * Escape HTML special characters for safe rendering
 */
function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// escapeHtml() makes a value safe to sit INSIDE an attribute; it says nothing about what the
// attribute then means. For `href` the scheme is the payload — `javascript:` needs no quote,
// no angle bracket and no escape to survive. Anything that isn't plain http(s) renders as no
// link at all rather than a link that runs.
function safeHref(url) {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url, window.location.href);
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : null;
  } catch { return null; }
}

// cwd → git root. Successes only, page lifetime: a `null` must stay retryable
// (a dir can become a repo), and roots don't move in practice. Shared by the
// picker and its hover prefetch so a hover saves the open a round-trip.
const gitRootCache = new Map();

// Prefetch path: resolves or gives up silently. Never alerts.
async function resolveGitRootQuiet(cwd) {
  if (!cwd) return null;
  if (gitRootCache.has(cwd)) return gitRootCache.get(cwd);
  try {
    const res = await fetch('/api/git-root?cwd=' + encodeURIComponent(cwd));
    if (!res.ok) return null;
    const root = (await res.json()).root;
    if (root) gitRootCache.set(cwd, root);
    return root || null;
  } catch { return null; }
}

// Interactive path: returns null after telling the user WHY. Only the endpoint's
// own 400 means "not a repo" — blaming git for a 401/500/network failure sent a
// whole debugging session the wrong way (2026-07-15), so every other failure
// reports what actually happened.
async function resolveGitRootLoud(cwd) {
  if (gitRootCache.has(cwd)) return gitRootCache.get(cwd);
  try {
    const res = await fetch('/api/git-root?cwd=' + encodeURIComponent(cwd));
    if (res.status === 400) {
      // Name the directory: with the repo now coming from the active context
      // (#598), it may not be the one the user is sitting in.
      alert(`${cwd} is not a git repository.`);
      return null;
    }
    if (!res.ok) {
      const authHint = (res.status === 401 || res.status === 429) ? ' (auth) — try reloading the page' : '';
      alert(`Couldn't check the git repository: server responded ${res.status}${authHint}.`);
      return null;
    }
    const root = (await res.json()).root;
    if (root) gitRootCache.set(cwd, root);
    return root || null;
  } catch (e) {
    alert(`Couldn't check the git repository: ${e && e.message ? e.message : 'network error'} — is the server reachable?`);
    return null;
  }
}

/**
 * Ask the server to flip a live session's Autopilot value (#643). Nothing is
 * updated locally: the server writes the value and announces it back over the
 * `autopilot` broadcast, which is what moves the menu's tick — in every window,
 * not just this one.
 */
function setSessionAutopilot(sessionId, next) {
  fetch(`/api/shells/${encodeURIComponent(sessionId)}/autopilot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ autopilot: !!next }),
  }).catch(() => { /* offline: the tick stays where it was, which is the truth */ });
}

function showMergeConfirmDialog(worktree) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal">
        <h2>Merge ${escapeHtml(worktree)}?</h2>
        <p style="font-size:13px;color:var(--ds-text-secondary);margin-bottom:16px;">Anything uncommitted is committed first, then the branch is merged into whatever the main checkout has checked out. On a <code>github-issue-&lt;n&gt;</code> branch the issue is closed too. If the target checkout is dirty or the merge conflicts, nothing changes and you'll be told which. The tab stays open either way.</p>
        <div class="modal-buttons">
          <button class="btn-secondary" id="merge-confirm-cancel">Cancel</button>
          <button class="btn-primary" id="merge-confirm-ok">Merge</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const cleanup = (result) => { overlay.remove(); resolve(result); };
    overlay.querySelector('#merge-confirm-cancel').onclick = () => cleanup(false);
    overlay.querySelector('#merge-confirm-ok').onclick = () => cleanup(true);
    overlay.onclick = (e) => { if (e.target === overlay) cleanup(false); };
  });
}

// Tabs with a merge in flight, so a second click (or the palette command on the same
// tab) can't start a concurrent one. `git merge` on the same target twice over is not
// something to find out about from the output.
const merging = new Set();

/**
 * Merge a worktree tab, with no agent involved (#688).
 *
 * The whole point is that this costs zero model turns: the daemon knows the branch, the
 * dirty state, the target and the issue number, so nothing is asked of the session. It
 * therefore works the same whether that session's agent is idle, mid-turn or long dead.
 *
 * Unlike setSessionAutopilot above, the RESPONSE MATTERS. A refused merge — a dirty
 * target checkout, a conflict — comes back HTTP 200 with a `status` that is not
 * `merged`, so ignoring the body would render every refusal as a success.
 */
async function mergeSessionFromUI(sessionId) {
  const session = sessions.get(sessionId);
  const worktree = (session && session.worktree) || 'this worktree';
  if (merging.has(sessionId)) return;
  if (!await showMergeConfirmDialog(worktree)) return;

  merging.add(sessionId);
  try {
    const r = await fetch(`/api/shells/${encodeURIComponent(sessionId)}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      showSessionErrorBanner(`Merge of ${worktree} failed: ${data.error || `HTTP ${r.status}`}`);
      return;
    }
    if (data.status !== 'merged') {
      // Which status it was is the difference between "commit that WIP and try again"
      // and "go and look at the conflict", so it goes in the banner, not the 1.3s toast.
      showSessionErrorBanner(`Merge of ${worktree} did not run (${data.status}). `
        + (data.message || data.output || 'The target checkout is unchanged.'));
      return;
    }
    const closed = data.issue && data.issue.closed ? `, closed #${data.issue.number}` : '';
    showToast(`Merged into ${data.target}${closed}`);
    // Reported separately: the merge really did succeed, and a failed `gh issue close`
    // must not read as a failed merge — but it does need saying, since nobody else will.
    if (data.issue && data.issue.number != null && !data.issue.closed) {
      showSessionErrorBanner(`Merged into ${data.target}, but issue #${data.issue.number} was not closed (${data.issue.error}).`);
    }
  } catch (e) {
    showSessionErrorBanner(`Merge of ${worktree} failed: ${e.message}`);
  } finally {
    merging.delete(sessionId);
  }
}

// Guards the user-length prompts below: without it, repeated clicks stack N
// directory pickers and then N issue modals.
let issuePickerOpening = false;

/**
 * Show GitHub issue picker and create worktree session
 */
async function showIssuePicker() {
  if (issuePickerOpening) return;
  // #598 — decide SYNCHRONOUSLY, at event time. The repo comes from the ACTIVE
  // CONTEXT, never from the foreign last-selected tab that an empty context
  // leaves behind as activeId; and activeId / the active context can both change
  // while a prompt is up.
  const decision = resolveContextRepo();
  const contextDirs = decision.kind === 'dirs' ? decision.dirs : [];
  let seedDir = decision.kind === 'dirs'
    ? (decision.dirs.length === 1 ? decision.dirs[0] : null)
    : (decision.kind === 'inherit' ? decision.cwd : null);

  if (!seedDir) {
    issuePickerOpening = true;
    try {
      if (decision.kind === 'dirs') {
        seedDir = await chooseContextDir(decision.dirs, 'Pick issues from…');
      } else {
        // 'ask' (a context with no dirs), or the All view with a mod/display tab
        // (or nothing) open. Pick a dir and CONTINUE into the picker — this used
        // to `return promptRepoSession()`, which silently created a plain session
        // and never showed a single issue (#598).
        const info = getActiveContextInfo();
        seedDir = await showDirectoryPicker({
          contextDirs: info ? info.dirs : [],
          contextLabel: info ? info.name : '',
        });
      }
    } finally { issuePickerOpening = false; }
    if (!seedDir) return;                        // cancelled → create nothing
  }

  let gitRoot = await resolveGitRootLoud(seedDir);
  if (!gitRoot) return;

  // Candidate paths for the repo selector. With a context active it offers that
  // context's repos ONLY — the whole point of #598 is that an unrelated repo must
  // never be one click away from an in-context issue pick. gitRoot itself is
  // always seeded: on the inherit path it may be a `.claude/worktrees/<name>`
  // root (findGitRoot honors a `.git` FILE), which is not one of ctx.dirs, and
  // without an <option> for it the browser would silently select the first one —
  // showing a repo that disagrees with the issues being fetched.
  const allCwds = contextDirs.length
    ? [...new Set([gitRoot, ...contextDirs])]
    : [...new Set([
        gitRoot,
        ...[...sessions.values()].map(s => s.cwd).filter(Boolean),
        ...SessionStore.getRecentDirs().map(d => d.path),
      ])];

  // Show modal immediately with loading state
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal" style="width: 520px;">
      <h2>Pick a GitHub Issue</h2>
      <div class="issue-repo-selector" style="display:none;">
        <select class="issue-repo-select" id="issue-repo-select">
          <option value="${escapeHtml(gitRoot)}">${escapeHtml(gitRoot.split('/').pop())}</option>
        </select>
      </div>
      <div class="issue-list">
        <div class="issue-loading">
          <span class="issue-loading-text">Loading issues…</span>
        </div>
      </div>
      <div class="modal-buttons">
        <label for="issue-autopilot" style="display:flex; align-items:center; gap:6px; font-size:12px; cursor:pointer;">
          <input type="checkbox" id="issue-autopilot" ${issueAutopilotDefault ? 'checked' : ''} style="accent-color: var(--ds-accent-green);">
          Autopilot
        </label>
        <span id="issue-pipeline-label" style="margin:0 auto 0 4px; font-size:11px; color: var(--ds-text-secondary);"></span>
        <button class="btn-secondary" id="issue-cancel">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const closeIssuePicker = () => overlay.remove();
  overlay.querySelector('#issue-cancel').onclick = closeIssuePicker;
  // #717: the issue pipeline for this repo — global, project or committed repo file —
  // resolved by the server, which is what the spawn will use. The checkbox is seeded from
  // its merge switch and the line beside it names the level that applies.
  let pipelineInfo = null;
  // Touched = the user chose for THIS start. Only then is `autopilot` sent; untouched, the
  // server applies the pipeline, so a project or repo level is never overridden by a
  // checkbox that merely displayed it.
  let autopilotTouched = false;
  const PIPELINE_LEVEL_LABELS = { default: 'default', global: 'Settings', project: 'project', repo: 'repo file' };
  async function refreshPipeline() {
    const forRoot = gitRoot;
    const agentType = getDefaultAgentType();
    const info = await fetchJSON(`/api/issue-pipeline?cwd=${encodeURIComponent(forRoot)}&agentType=${encodeURIComponent(agentType)}`)
      .catch(() => null);
    if (!info || forRoot !== gitRoot || !overlay.parentNode) return;
    pipelineInfo = info;
    const label = overlay.querySelector('#issue-pipeline-label');
    if (label) {
      const where = info.level === 'project' && info.project ? `project “${info.project.name}”` : PIPELINE_LEVEL_LABELS[info.level] || info.level;
      // The plan stage is prompt text, so it applies to every agent: on or off, never n/a.
      const plan = info.plan ? 'on' : 'off';
      label.textContent = `Pipeline: ${where} · plan ${plan}${info.review ? ' · review' : ''}`;
      label.title = info.stages.filter(s => s.enabled).map(s => s.label || s.id).join(' → ')
        + (info.clamped.length ? `\n${info.repoPath} may only tighten review and merge; ignored: ${info.clamped.join(', ')}` : '');
    }
    const box = overlay.querySelector('#issue-autopilot');
    if (box && !autopilotTouched) box.checked = !!info.merge;
  }
  refreshPipeline();
  // A choice made here is remembered as the global preference (#651) — even if the
  // picker is then cancelled — but only while that preference is what decides this repo.
  // When a project or the repo file sets the merge switch, the checkbox is a one-off.
  overlay.querySelector('#issue-autopilot').onchange = (e) => {
    autopilotTouched = true;
    if (!pipelineInfo || pipelineInfo.sources.merge === 'setting') saveIssueAutopilotDefault(e.target.checked);
  };
  overlay.onclick = (e) => { if (e.target === overlay) closeIssuePicker(); };
  const onEscIssuePicker = (e) => { if (e.key === 'Escape') { e.preventDefault(); closeIssuePicker(); } };
  document.addEventListener('keydown', onEscIssuePicker);
  let issueObserver = null;  // infinite-scroll IntersectionObserver; hoisted so teardown is centralized here
  new MutationObserver((_, obs) => { if (!overlay.parentNode) { document.removeEventListener('keydown', onEscIssuePicker); issueObserver?.disconnect(); obs.disconnect(); } }).observe(document.body, { childList: true });

  let issues, hasMore;
  let selectedIssue = null;
  let currentPage = 1;
  let loadingMore = false;

  function bindIssueItem(item) {
    item.addEventListener('click', () => {
      overlay.querySelectorAll('.issue-item').forEach(i => i.classList.remove('selected'));
      item.classList.add('selected');
      selectedIssue = issues.find(i => i.number === parseInt(item.dataset.number));
      const startBtn = overlay.querySelector('#issue-start');
      if (startBtn) startBtn.disabled = false;
    });
    item.addEventListener('dblclick', () => {
      selectedIssue = issues.find(i => i.number === parseInt(item.dataset.number));
      startIssue();
    });
    const link = item.querySelector('.issue-link');
    if (link) link.addEventListener('click', e => e.stopPropagation());
  }

  /**
   * The "this issue already has work parked in it" pill (#689).
   *
   * Every fact here is computed by the SERVER and arrives on the row — the browser
   * formats, it never inspects a worktree. Two states, because "a worktree exists"
   * and "there is work in it" are genuinely different answers: a merged issue leaves
   * its worktree behind, so an empty one is common and must not read as a resume.
   */
  function issueWorktreeBadge(wt) {
    if (!wt) return '';
    const when = wt.lastTouched ? relativeTime(wt.lastTouched) : '';
    const empty = wt.commits === 0;
    const label = empty
      ? ['worktree', 'empty', when].filter(Boolean).join(' · ')
      : ['resume', wt.commits == null ? null : `${wt.commits} commit${wt.commits === 1 ? '' : 's'}`, when].filter(Boolean).join(' · ');
    const title = wt.branch
      ? `Branch ${wt.branch}${wt.base ? `, ${wt.commits ?? '?'} commit(s) ahead of ${wt.base}` : ''}`
      : 'A worktree for this issue already exists';
    return `<span class="issue-worktree-badge${empty ? ' empty' : ''}" title="${escapeHtml(title)}">${escapeHtml(label)}</span>`;
  }

  function renderIssues(issuesToRender) {
    const list = overlay.querySelector('.issue-list');
    if (!list) return;
    const sentinel = list.querySelector('.issue-sentinel');
    for (const issue of issuesToRender) {
      const el = document.createElement('div');
      el.className = 'issue-item';
      el.dataset.number = issue.number;
      const badge = issueWorktreeBadge(issue.worktree);
      el.innerHTML = `
        <span class="issue-number">#${issue.number}</span>
        <div class="issue-info">
          <div class="issue-title">${escapeHtml(issue.title)}</div>
          ${badge || (issue.labels && issue.labels.length > 0) ? `
            <div class="issue-labels">${badge}${(issue.labels || []).map(l => `<span class="issue-label">${escapeHtml(l.name)}</span>`).join('')}</div>
          ` : ''}
        </div>
        <a class="issue-link" href="${escapeHtml(issue.url)}" target="_blank" title="Open on GitHub">&#8599;</a>
      `;
      // Keep the sentinel as the last child so it stays at the bottom.
      if (sentinel) list.insertBefore(el, sentinel);
      else list.appendChild(el);
      bindIssueItem(el);
    }
  }

  async function loadMore() {
    if (loadingMore || !hasMore) return;
    const list = overlay.querySelector('.issue-list');
    const sentinel = list?.querySelector('.issue-sentinel');
    if (!sentinel) return;
    loadingMore = true;
    sentinel.classList.add('is-loading');   // reveal the "Loading more…" row while fetching
    currentPage++;
    try {
      const res = await fetch(`/api/issues?cwd=${encodeURIComponent(gitRoot)}&page=${currentPage}`);
      if (!res.ok) return;                   // finally clears the spinner; a later scroll can retry
      const data = await res.json();
      if (!overlay.parentNode) return;       // picker dismissed mid-fetch — do no DOM work
      issues = issues.concat(data.issues);
      hasMore = data.hasMore;
      renderIssues(data.issues);             // items insert BEFORE the sentinel, so no scroll jump
      if (hasMore) {
        // IntersectionObserver only fires on intersection *transitions*, so a sentinel that
        // stays inside root+margin after appending never re-triggers. Re-observing forces a
        // fresh initial callback for the sentinel's CURRENT position, continuing auto-fill
        // until it finally sits out of view — then this same observer catches genuine scroll
        // edges. (observe() on an already-observed target is a no-op, so unobserve first.)
        issueObserver?.unobserve(sentinel);
        issueObserver?.observe(sentinel);
      } else {
        sentinel.remove();
      }
    } finally {
      loadingMore = false;
      if (sentinel.isConnected) sentinel.classList.remove('is-loading');
    }
  }

  async function startIssue() {
    if (!selectedIssue) return;
    // Read BEFORE the overlay is torn down, and here rather than off the Start
    // button — double-clicking a row calls this directly. Undefined unless touched (#717).
    const autopilot = autopilotTouched ? !!overlay.querySelector('#issue-autopilot')?.checked : undefined;
    const issue = selectedIssue;
    overlay.remove();

    // #689: the picker's row already carries a badge, but the row can be minutes old
    // and cannot afford an uncommitted-file count. Ask the server for the authoritative
    // answer at the moment of the click, then let the user choose. A failure here is
    // not a reason to refuse the session — `worktree: null` starts exactly as before.
    let fresh = false;
    if (issue.worktree) {
      const status = await fetchJSON(`/api/issue-worktree?cwd=${encodeURIComponent(gitRoot)}&number=${issue.number}`)
        .catch(() => null);
      if (status?.worktree) {
        const choice = await showResumeIssueDialog(issue, status);
        if (!choice) return;   // Cancel, Escape, or a click outside: do not start.
        fresh = choice === 'fresh';
      }
    }

    // Send the issue fields, not a rendered prompt (#642): the server owns
    // wandPromptTemplate, so a user-edited template has exactly one reader and
    // this path can't drift from /api/start-issue or MCP start_issue.
    createSession(gitRoot, null, true, {
      worktree: 'github-issue-' + issue.number,
      // "Start fresh" is a REQUEST, not a name (#689). The server mints the sibling
      // worktree at the moment it spawns, so nothing here has to know the naming
      // convention and no name can go stale between the dialog and the spawn.
      fresh,
      issue: {
        number: issue.number,
        title: issue.title,
        labels: issue.labels,
        url: issue.url,
        body: issue.body,
      },
      // No planMode (#717): `issue` makes the WS create carry `issue=1`, and the server
      // takes plan mode from this repo's issue pipeline.
      name: truncateTitle(`#${issue.number} ${issue.title}`),
      agentType: getDefaultAgentType(),
      // Seeds the session's server-side autopilot value (#643) when the user chose one
      // here; the tab context menu is what changes it afterwards.
      autopilot,
      // Show the loading banner + block input while the issue prompt auto-submits,
      // matching the server-initiated /api/start-issue path (#495, #512).
      loading: true
    });
  }

  // Fetch issues and settings in background, update modal when done
  async function fetchAndRender() {
    // Drop any observer from a prior render (e.g. a repo switch) before re-fetching.
    // Runs synchronously before the awaits below, so a stale observer can't fire in between.
    issueObserver?.disconnect();
    issueObserver = null;
    try {
      // Settings is ancillary — it supplies a default the picker already
      // has. Before #676 its failure rejected the whole Promise.all, so a 401
      // on /api/settings blanked an issue list that had loaded fine; and since
      // it was parsed with no res.ok check, what surfaced was the JSON.parse
      // error from authGate's text/plain "Unauthorized" body, not a reason.
      const [issuesData, settingsData] = await Promise.all([
        fetchJSON('/api/issues?cwd=' + encodeURIComponent(gitRoot)),
        fetchJSON('/api/settings').catch(() => ({}))
      ]);
      issues = issuesData.issues;
      hasMore = issuesData.hasMore;
      if (settingsData.maxIssueTitleLength) maxIssueTitleLength = settingsData.maxIssueTitleLength;

      // Modal may have been dismissed while loading
      if (!overlay.parentNode) return;

      const list = overlay.querySelector('.issue-list');
      if (issues.length === 0) {
        list.outerHTML = '<div class="issue-empty">No open issues found</div>';
      } else {
        list.innerHTML = '';
        // Sentinel drives infinite scroll via IntersectionObserver: fires as
        // soon as it's in the list viewport, which covers both "user scrolled
        // near the bottom" and "initial page doesn't fill the container"
        // (otherwise a scroll listener never fires and we're stuck at page 1).
        const sentinel = document.createElement('div');
        sentinel.className = 'issue-sentinel';
        list.appendChild(sentinel);
        renderIssues(issues);
        if (!hasMore) {
          sentinel.remove();
        } else {
          issueObserver = new IntersectionObserver((entries) => {
            if (entries.some(e => e.isIntersecting)) loadMore();
          }, { root: list, rootMargin: '200px' });
          issueObserver.observe(sentinel);
          // Teardown is centralized in the overlay-removal MutationObserver above.
        }
        const buttons = overlay.querySelector('.modal-buttons');
        const startBtn = document.createElement('button');
        startBtn.className = 'btn-primary';
        startBtn.id = 'issue-start';
        startBtn.disabled = true;
        startBtn.textContent = 'Start';
        startBtn.onclick = startIssue;
        buttons.appendChild(startBtn);
      }
    } catch (e) {
      if (!overlay.parentNode) return;
      const list = overlay.querySelector('.issue-list');
      if (list) {
        // On an auth failure, retrying in place can never succeed — the cookie
        // is what is wrong, and only a full page load re-issues it. So the
        // button becomes a reload instead of a retry (#676), and for a 403
        // (Host/Origin misconfig, which a reload does not fix either) there is
        // no button at all rather than one that lies about what it will do.
        const canReload = e.status === 401 || e.status === 429;
        const button = e.status === 403
          ? ''
          : `<button class="issue-retry" id="issue-retry">${canReload ? 'Reload' : 'Retry'}</button>`;
        list.outerHTML = `
          <div class="issue-error">
            <div class="issue-error-message">${escapeHtml(e.message)}</div>
            ${button}
          </div>`;
        const retryBtn = overlay.querySelector('#issue-retry');
        if (retryBtn) retryBtn.onclick = () => {
          if (canReload) { forcePageReload(); return; }
          const errorDiv = overlay.querySelector('.issue-error');
          if (errorDiv) {
            errorDiv.outerHTML = '<div class="issue-list"><div class="issue-loading"><span class="issue-loading-text">Loading issues…</span></div></div>';
          }
          fetchAndRender();
        };
      }
    }
  }

  fetchAndRender();

  // Wire repo selector change handler
  const repoSelect = overlay.querySelector('#issue-repo-select');
  repoSelect.addEventListener('change', () => {
    gitRoot = repoSelect.value;
    currentPage = 1;
    issues = null;
    selectedIssue = null;
    hasMore = false;
    // Replace issue list (or error/empty state) with fresh loading spinner
    const existing = overlay.querySelector('.issue-list') || overlay.querySelector('.issue-empty') || overlay.querySelector('.issue-error');
    if (existing) {
      const fresh = document.createElement('div');
      fresh.className = 'issue-list';
      fresh.innerHTML = '<div class="issue-loading"><span class="issue-loading-text">Loading issues…</span></div>';
      existing.replaceWith(fresh);
    }
    const startBtn = overlay.querySelector('#issue-start');
    if (startBtn) startBtn.remove();
    fetchAndRender();
    refreshPipeline(); // another repo can have another pipeline (#717)
  });

  // Populate repo dropdown asynchronously
  fetchJSON('/api/git-roots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: allCwds })
  }).then(data => {
    if (!overlay.parentNode || !data.roots || data.roots.length <= 1) return;
    repoSelect.innerHTML = data.roots.map(r =>
      `<option value="${escapeHtml(r.root)}"${r.root === gitRoot ? ' selected' : ''}>${escapeHtml(r.name)}</option>`
    ).join('');
    overlay.querySelector('.issue-repo-selector').style.display = '';
  }).catch(() => {});
}

/**
 * Main initialization
 */
async function init() {
  // Fresh window requested (▾ new-tab menu / ⌘K → New Window). This MUST run before
  // the isExistingTab capture below, not merely before getWindowId(): window.open()
  // copies the opener's sessionStorage, so an un-reset fresh window still reports
  // hasExistingWindowId() === true. That made it take the "existing tab" branch and
  // land on the directory picker, never the genuine new-window path (#597).
  //
  // Deliberately scoped to session *identity* — window id, tab list, active tab. The
  // inherited view preferences (deepsteve-context-* , deepsteve-overview-active) are
  // left alone so a window opened from a context lands in that context. Never reach
  // for sessionStorage.clear(): at recursionDepth > 0 (Baby Browser) the storage area
  // is shared with the top-level instance, so it would wipe the parent's real state.
  if (isFreshRequest()) {
    WindowManager.resetWindowId();
    SessionStores.clearTabSessions();
    ActiveTab.clear();
    history.replaceState(null, '', window.location.pathname);
  }

  // Nothing but the fresh-window reset above may precede this: getWindowId() mints and
  // persists the id on first call, so any earlier caller (initLiveReload below passes
  // windowId, and a stray fetch callback could too) makes this read true forever. When
  // that happened the "new tab" branch became unreachable and whole-window restore
  // silently died — the sessions were fine, the modal just never ran (#551).
  const isExistingTab = WindowManager.hasExistingWindowId();

  // Cache available agents and default agent setting for new-tab menu and settings
  fetchJSON('/api/agents').then(data => {
    window.__deepsteveAgents = data.agents || [];
    window.__deepsteveDefaultAgent = data.defaultAgent || 'claude';
    initEnginesDropdown();
  }).catch(() => {});
  fetchJSON('/api/settings').then(s => { window.__deepsteveDefaultAgent = s.defaultAgent || 'claude'; }).catch(() => {});
  refreshAutomationsCache();

  // Initialize layout manager
  LayoutManager.init();

  // Initialize the prev/next tab arrows. Same three callbacks as the Cmd-hold switcher below
  // (and for the same reasons): getVisibleTabIds so navigation stays inside the active
  // context, focusTab because a button press is a deliberate user jump (#559).
  initTabArrows({
    getOrderedTabIds: getVisibleTabIds,
    getActiveTabId: () => activeId,
    switchToTab: userJumpTo,
  });

  // "Reopen closed tab" in the tab bar's right-click menus (#715), and its submenu (#723).
  TabManager.setReopenClosedTab({
    list: () => closedDisplayTabs,
    reopen: reopenClosedTab,
  });

  // Keep macOS pinch-zoom (ctrl-wheel) away from xterm so the browser can zoom
  // over the terminal (#583). Delegated on #terminals; ModManager's #content-row
  // wrap moves the same node, so the listener survives regardless of ordering.
  installTerminalWheelGuard(document.getElementById('terminals'));

  // Initialize mod system
  ModManager.init({
    getSessions: getSessionList,
    getActiveSessionId: () => activeId,
    // Action Required + other mods jump to a session through this bridge; focusTab
    // (not switchTo) so the context rail follows the jump (#559). userJumpTo adds the
    // excursion push (#661) — a panel mod sending you somewhere while you are out is
    // drilling. visitSession()'s own trip through here is suppressed inside mod-manager,
    // which is what keeps a ⌘↓ queue walk from pushing on top of itself.
    focusSession: userJumpTo,
    createSession: (cwd, opts) => createSession(cwd, null, true, opts),
    killSession: async (id, opts) => {
      if (opts?.force || await confirmCloseSession(id)) killSession(id);
    },
    getWindowId: () => getWindowId(),
    closeModTabs: (modId) => {
      for (const [id, s] of sessions) {
        if (s.type === 'mod-tab' && s.modId === modId) killSession(id);
      }
    },
    showAutoCycleToast,
    hideAutoCycleToast,
    // The Scheduled panel's history button opens a page that lives in the TOP
    // document (#633) — it needs theme variables, which no mod iframe receives.
    openScheduledHistory: () => openScheduledHistory(),
    // Unified groups/contexts (#526): let a panel read + drive the active context.
    getActiveContextId: () => getActiveContextId(),
    setActiveContext: (id) => setActiveContextFromPanel(id),
    // The one fullscreen view slot changed occupant (#628). Project mods paint an .active
    // launcher off it and reconcile a view whose mod went away, so they need to know.
    // Fires before ProjectMods.init() during boot, where cb is {} and every call is
    // optional-chained — and re-entrantly from syncModView(), which render()'s guard
    // absorbs.
    onViewChanged: () => ProjectMods.render(),
    // ── Excursions (#661) ──
    // Does this window have a tab for that session? The stack validates on the way OUT
    // rather than pruning: one question here covers a killed session, a closed tab, a tab
    // sent to another window, and a reload where the tabs have not come back yet.
    hasSession: (id) => sessions.has(id),
    // An app was enabled or disabled: the rail's Apps section is a projection of that set,
    // so redraw it. applyFilter() ends in renderRail(), which is the one entry point.
    onAppsChanged: () => refreshContextFilter(),
    // The excursion bar's trail. mod-manager owns neither the sessions map nor the project
    // list, so it asks — the same shape as getActiveContextId above.
    getBreadcrumb: (id) => {
      const s = sessions.get(id);
      return {
        project: getActiveContextInfo()?.name || null,
        tab: s ? (s.name || getDefaultTabName(s.cwd || '')) : null,
      };
    },
    // The host's half of the chrome: the app sent you, so you are not browsing projects.
    // The other half — filtering the strip to the visited session's project — is already
    // free, because focusSession is focusTab and focusTab reveals the session's context.
    onExcursionChanged: (ex) => setRailSuppressed(ex.depth > 0 && ex.chrome?.rail !== 'keep'),
    // Quiet mode's rail half (#662). The tab strip half is a class mod-manager puts on
    // #app-container; the rail's display is written inline by context-views, so it has to be
    // asked. Same one-way rule as above — mod-manager never imports context-views.
    onQuietChanged: (on) => setRailQuiet(on),
    // The slot went up or down (#727), so the rail's selection moves between an app row and a
    // project row. mod-manager repaints its app rows itself; the project rows are context-views'.
    onViewVisibilityChanged: () => { paintProjectRows(); renderViewRows(); },
  });

  // Timelapse recorder (#667). After ModManager.init() — the recording dot mounts at the
  // top of #panel-tabs, which mod-manager creates. The window-level state it reports
  // (layout, overview, quiet, panel) is read off the DOM classes those modules already
  // set, rather than widening four modules' APIs for one consumer.
  initTimelapse({
    mountIndicator: (el) => ModManager.mountRailIndicator(el),
    // The rail hides itself when nothing visible is left in it, and a dot hidden by the
    // off switch does not count — otherwise turning timelapse off with no panel mods
    // enabled leaves a bare bordered column standing next to nothing.
    onIndicatorVisibility: (on) => ModManager.setRailIndicatorVisible(on),
    getWindowId: () => getWindowId(),
    getActiveTabId: () => activeId,
    getTabInfo: (id) => {
      const s = sessions.get(id);
      if (!s) return null;
      return {
        name: s.name || getDefaultTabName(s.cwd || ''),
        type: s.type || 'terminal',
        cwd: s.cwd || null,
        waitingForInput: !!s.waitingForInput,
        asking: s.asking || null,
        hasUnseenActivity: !!s.hasUnseenActivity,
        modId: s.modId || null,
        projectModId: s.projectModId || null,
      };
    },
    getLayoutInfo: () => {
      const container = document.getElementById('app-container');
      const panel = document.getElementById('panel-container');
      return {
        tabLayout: LayoutManager.getLayout(),
        iconRail: !!container?.classList.contains('icon-rail'),
        quiet: !!container?.classList.contains('quiet-mode'),
        overview: { active: isOverviewActive(), layout: getOverviewLayout() },
        activeViewId: ModManager.getActiveViewId() || null,
        panelWidth: panel && panel.style.display !== 'none' ? panel.offsetWidth : 0,
        contextId: getActiveContextId() || null,
      };
    },
  });

  // Initialize Context Views (folder-based tab grouping + left panel).
  // Must run after ModManager.init() — the rail mounts as #app-container's first child.
  initContextViews({
    getOrderedTabIds: getAllTabIds,
    getActiveTabId: () => activeId,
    getProjectAgents: (contextId) => projectAgentRows(contextId),
    jumpToTab: (id) => userJumpTo(id),
    getTabCwd: (id) => sessions.get(id)?.cwd || null,
    isTabNew: (id) => !!sessions.get(id)?.unseenNew,
    getTabName: (id) => {
      const s = sessions.get(id);
      return s?.name || getDefaultTabName(s?.cwd || '');
    },
    switchToTab: switchTo,
    updateEmptyState,
    isFilterSuspended: () => DecisionMode.isDecisionModeActive(),
    createSessionInDir: (cwd, extra) => createSession(cwd, null, true, { agentType: getDefaultAgentType(), ...extra }),
    // Empty context (no dirs) new-tab: prompt the directory picker instead of
    // inheriting the last-active tab's (foreign) cwd (#581). promptRepoSession
    // already surfaces the active context's repos first via #573 ordering.
    promptNewTabDir: (extra) => promptRepoSession(extra),
    showDirPicker: () => showDirectoryPicker(),
    getRecentDirs: () => SessionStore.getRecentDirs(),
    // The built-in project's welcome tab (#696) has to land in the window that opened the
    // project, not an arbitrary one — same targeting every other server-opened tab uses.
    getWindowId: () => getWindowId(),
    // Bidirectional group/context sync (#526): tell the scheduled-tasks panel
    // which context is active whenever the rail changes it.
    onActiveContextChanged: (id) => ModManager.notifyActiveContextChanged(id),
    // Overview mode is per-context view state (#590): reconcile the grid once the
    // filter has settled, so switching away hides the old context's tiles (and
    // restores their size) and switching back re-shows that context's grid.
    // The filter decides which tabs are navigable, so the arrows' ends move with it. Same
    // belt-and-braces as syncOverviewToContext above: applyFilter() early-returns when
    // context views are disabled, so notifyTabsChanged() covers that case separately.
    // Project mods are scoped to the project you're LOOKING at (#618), so the same
    // hook that settles the filter re-derives the strip buttons and opens the pinned
    // ones. Deliberately not the rail rows: renderRail() pulls those itself, and
    // calling render() from inside applyFilter would re-enter it.
    onContextViewApplied: () => { syncOverviewToContext(); refreshTabArrows(); ProjectMods.render(); ProjectViews.render(); TabSlot.render(); ViewCards.render(); ViewTasks.render(); ProjectLayout.render(); DesktopApps.render(); renderViewRows(); },
    // Project views (#726) narrow the selected project to one view's tabs. The filter, the
    // per-view last-tab memory and the reveal-on-focus all ask project-views.js.
    tabInView: (id, ctx) => ProjectViews.tabInView(id, ctx),
    viewKey: (ctx) => ProjectViews.viewKey(ctx),
    revealTabView: (id, ctx) => ProjectViews.revealTabView(id, ctx),
    // Each project row's ⊞: how its tabs are laid out (project-layout.js). The menu selects the
    // project before pickLayout, so the layout is switched where you are.
    layoutMenu: (ctx) => ProjectLayout.menuFor(ctx),
    layoutOf: (ctx) => ProjectLayout.layoutOf(ctx),
    desktopShowing: (ctx) => ProjectLayout.isShowingFor(ctx),
    pickLayout: (ctx, layout) => ProjectLayout.setLayout(layout),
    // A pick, never a reveal: the way back to the project's regular view, off its desktop.
    onContextPicked: () => ProjectLayout.onPicked(),
  });

  // Project Mods (#618). Everything about the active view arrives through these, so
  // project-mods.js never has to import context-views.js.
  ProjectMods.init({
    getActiveContext: () => getActiveContextInfo(),
    getActiveTabCwd: () => (activeId ? sessions.get(activeId)?.cwd || null : null),
    // An always-show project's rail rows can be pressed from another project (#647), and
    // a mod tab carries cwd = its repo, so opening one has to select its project first.
    // Same entry point the Scheduled panel drives the rail through.
    selectProject: (id) => setActiveContextFromPanel(id),
    ensureModTab: (mod, opts) => ensureProjectModTab(mod, opts),
    reloadModTab: (mod) => reloadProjectModTab(mod),
    renameModTab: (mod) => renameProjectModTab(mod),
    closeModTabs: (modId) => closeProjectModTabs(modId),
    // Un-pinning (#645). A separate callback rather than an option on closeModTabs: the
    // two are different guarantees — "this mod must own no tab" vs "the pin's tab goes,
    // yours stays" — and a caller that forgot the option would silently get the
    // destructive one.
    closePinnedModTab: (modId) => closeProjectModTabs(modId, { pinnedOnly: true }),
    renderRail: () => refreshContextFilter(),
    // openMode:'view' (#628). One snapshot rather than three getters, so openMod()'s toggle
    // and syncModView()'s teardown always see the occupant and the front/back state agree
    // within a single render pass.
    showModView: (mod) => showProjectModView(mod),
    hideModView: (modId) => ModManager.hideView(projectModViewId(modId)),
    getViewInfo: () => ({ id: ModManager.getActiveViewId(), front: ModManager.isModViewVisible() }),
  });

  // Project views (#726). Like project-mods.js, it never imports context-views.js.
  ProjectViews.init({
    // getActiveContextInfo() is {name, dirs} (a test pins that shape), so the id is added here.
    getActiveContext: () => {
      const id = getActiveContextId();
      const info = getActiveContextInfo();
      return id && info ? { id, ...info } : null;
    },
    contextsForCwd: (cwd) => contextsForCwd(cwd),
    getTabInfo: (id) => {
      const s = sessions.get(id);
      // `projectAgent`: a long-lived agent a project owns (GitHub Webhooks' Work). Its kind is
      // still 'agent', so view rules match it like any agent; the strip can hide it on its own.
      return s ? { cwd: s.cwd || null, name: s.name || '', kind: tabKind(s), views: s.views, projectAgent: !!s.projectAgent, slot: s.slot || null, worktree: s.worktree || null, autonomous: !!s.autonomous } : null;
    },
    setTabViews: (id, views) => {
      const s = sessions.get(id);
      if (!s) return;
      s.views = views;
      SessionStores.setViews(getWindowId(), id, views);
      refreshContextFilter();
    },
    getActiveTabCwd: () => (activeId ? sessions.get(activeId)?.cwd || null : null),
    applyFilter: (opts) => refreshContextFilter(opts),
    countProjectAgents: (ctx) => [...sessions.values()].filter(s => s.projectAgent && s.projectAgent.contextId === ctx.id).length,
    countAutonomous: (ctx) => [...sessions.values()].filter(s => s.autonomous && contextsForCwd(s.cwd).some(c => c.id === ctx.id)).length,
    isSuspended: () => DecisionMode.isDecisionModeActive(),
    showToast: (text) => showToast(text),
    // The view list changed, or an additive view was switched. applyFilter() redraws the view
    // rows and the slot too, but not with Projects off, and switching a footer applies no filter.
    onViewsChanged: () => { renderViewRows(); TabSlot.render(); ViewCards.render(); ViewTasks.render(); },
    // A view's launcher (the button beside the +): the + 's own path — the project's folder,
    // never a worktree (newTabCwd) — filed into the view by name rather than by the selection.
    launchInView: (slug) => quickNewSession({ views: { [slug]: true } }),
  });
  // The tab slot (the orchestrator): a reserved place at the head of the strip, switched on by
  // an additive view with a `slot`. Its holder is the tab whose session carries the marker.
  TabSlot.init({
    getActiveContext: () => {
      const id = getActiveContextId();
      const info = getActiveContextInfo();
      return id && info ? { id, ...info } : null;
    },
    slotFor: (ctx) => ProjectViews.slotFor(ctx),
    holderFor: (ctx, role) => {
      for (const [id, s] of sessions) if (s.slot && s.slot.contextId === ctx.id && s.slot.role === role) return id;
      return null;
    },
    getTabEl: (id) => TabManager.getTab(id),
    // Persisted like a drag, so a reload restores the holder where it is shown.
    pinFirst: (id) => {
      if (!TabManager.moveToFront(id)) return;
      const ordered = getAllTabIds();
      SessionStores.reorder(getWindowId(), ordered);
      onOverviewTabsReordered(ordered);
    },
    hasTab: (id) => sessions.has(id),
    focusTab: (id) => userJumpTo(id),
    getWindowId: () => getWindowId(),
    showToast: (text) => showToast(text),
  });
  // A view's superviews: the cards grid, or the task board, of every agent tab in a selected
  // view with `cards` or `tasks`. Either one draws the strip as filtered (a tab hidden there is
  // hidden here), agents only, and only members — the orchestrator is kept in every view but is
  // not in this one by being kept.
  const superviewContext = () => {
    const id = getActiveContextId();
    const info = getActiveContextInfo();
    return id && info ? { id, ...info } : null;
  };
  const viewAgentTabs = (view) => getAllTabIds().filter((id) => {
    const s = sessions.get(id);
    const el = TabManager.getTab(id);
    return s && el && !el.classList.contains('context-hidden') && tabKind(s) === 'agent' && ProjectViews.isMember(id, view);
  }).map(id => ({ id, name: sessions.get(id).name || getDefaultTabName(sessions.get(id).cwd || ''), current: id === activeId }));
  // Three things can cover the terminals — a view's cards grid or task board, and a project's
  // desktop — and one coming down while another goes up must not mark a tab active under it.
  const coverUp = () => ViewCards.isUp() || ViewTasks.isUp() || ProjectLayout.isUp();
  const setStripActive = (on) => TabManager.setActive(on && !coverUp() ? activeId : null);
  ViewCards.init({
    getActiveContext: superviewContext,
    cardsFor: (ctx) => ProjectViews.cardsFor(ctx),
    cardTabs: viewAgentTabs,
    openTab: (id) => onTabStripClick(id),
    setStripActive,
    // The view rows describe the tab you are looking at, and with the grid up that is none.
    onUpChanged: () => { if (ViewCards.isUp()) ProjectLayout.dismiss(); renderViewRows(); },
  });
  ViewTasks.init({
    getActiveContext: superviewContext,
    tasksFor: (ctx) => ProjectViews.tasksFor(ctx),
    memberTabs: viewAgentTabs,
    // A task's tab in this window but outside the view is not "in another window".
    hasTab: (id) => sessions.has(id),
    openTab: (id) => onTabStripClick(id),
    setStripActive,
    onUpChanged: () => { if (ViewTasks.isUp()) ProjectLayout.dismiss(); renderViewRows(); },
    showToast: (text) => showToast(text),
  });
  // A project's layout (the ⊞ on its rail row): Tabs, overview's two grids, or a desktop of
  // icons. Overview is per place, and a project view is a place of its own, so the grid a
  // project is laid out in is the one for the view it has selected.
  ProjectLayout.init({
    getActiveContext: () => (DecisionMode.isDecisionModeActive() ? null : superviewContext()),
    // Every tab on screen in the strip, in its order — the filter and the selected view decide.
    desktopTabs: () => getVisibleTabIds().filter(id => sessions.has(id)).map((id) => {
      const s = sessions.get(id);
      return { id, name: s.name || getDefaultTabName(s.cwd || ''), kind: tabKind(s), waiting: !!s.waitingForInput, current: id === activeId, autonomous: !!s.autonomous };
    }),
    overview: {
      enabled: () => isOverviewEnabled(),
      isOn: (ctx) => isOverviewOnFor(overviewPlaceKey(ctx)),
      layout: () => overviewPreferredLayout(),
      set: (on, layout) => setOverviewOn(on, layout),
    },
    openTab: (id) => onTabStripClick(id),
    // Off the desktop by a pick: the tab you were on, fitted and focused like any switch to it.
    showActiveTab: () => { if (activeId && getVisibleTabIds().includes(activeId)) switchTo(activeId); },
    setStripActive,
    beforeShow: () => { ViewCards.dismiss(); ViewTasks.dismiss(); },
    // The ⊞ is lit exactly while the desktop is up, and the app bar goes with it.
    onUpChanged: () => { renderViewRows(); paintLayoutButtons(); DesktopApps.render(); },
    // Right-click on the desktop: an icon gets its tab's own menu, the empty space "New …".
    // An agent's icon is named with its Summary, so its Rename sets the Custom Label (which
    // the Summary shows first); any other icon is named with its tab, and renames the tab.
    iconMenu: (id, x, y) => TabManager.showTabMenu(id, x, y, tabKind(sessions.get(id)) === 'agent'
      ? { onRename: () => ViewHeader.editCustomLabel(id, ProjectLayout.customLabelOf(id)) }
      : {}),
    desktopMenu: (x, y) => TabManager.showBarMenu(x, y, [
      { label: 'New agent', onClick: () => quickNewSession() },
      { label: 'New terminal', onClick: () => quickNewSession({ agentType: 'terminal' }) },
      { label: 'Show Desktop Layout Options', onClick: () => ProjectLayout.showOptions() },
    ]),
    // A peek at an icon: the bottom of its terminal's screen. Only a tab with a terminal has one.
    peekScreen: (id) => {
      const term = sessions.get(id)?.term;
      return term ? frameLines(term, ProjectLayout.PEEK_LINES) : null;
    },
    // The options dialog saves as you tick; the settings broadcast brings it back to every window.
    saveOptions: (body) => fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => { /* this window already shows the choice; the next settings message re-seeds */ }),
    onLayoutChanged: () => paintLayoutButtons(),
  });
  // The app bar along the bottom of a desktop, and the app it opens beside the icons. On Tabs
  // too, under the terminal, once its right-click has put it there.
  DesktopApps.init({
    apps: () => ModManager.getDesktopApps(),
    createFrame: (id) => ModManager.createDesktopAppFrame(id),
    releaseFrame: (id) => ModManager.releaseDesktopAppFrame(id),
    getActiveContext: () => (DecisionMode.isDecisionModeActive() ? null : superviewContext()),
    isDesktopUp: () => ProjectLayout.isUp(),
    isOverview: () => isOverviewActive(),
    openDesktop: () => ProjectLayout.setLayout('desktop'),
  });
  // View rows: the footer under the monitor and the header on top of the terminal, for a tab in
  // a view that names one. Both describe the tab you are looking at, so they share the answer to
  // which tab that is.
  const viewRowHooks = {
    getActiveTabId: () => activeId,
    isViewSlotUp: () => ModManager.isModViewVisible() || ViewCards.isUp() || ViewTasks.isUp() || ProjectLayout.isUp(),
    // The same two classes getVisibleTabIds() skips: the project/view filter and Decision mode.
    isTabHidden: (id) => {
      const el = document.getElementById('tab-' + id);
      return !!el && (el.classList.contains('context-hidden') || el.classList.contains('decision-hidden'));
    },
  };
  ViewFooter.init({ ...viewRowHooks, footerFor: (id) => ProjectViews.footerFor(id) });
  ViewHeader.init({ ...viewRowHooks, headerFor: (id) => ProjectViews.headerFor(id) });
  TabManager.setTabViews({
    menu: (id) => ProjectViews.menuFor(id),
    set: (id, slug, on) => ProjectViews.setMembership(id, slug, on),
    create: (id) => ProjectViews.createView({ fileTabId: id }),
  });

  // File drag-and-drop upload
  initFileDrop({
    getActiveSession: () => {
      if (!activeId) return null;
      const s = sessions.get(activeId);
      if (!s) return null;
      return { id: activeId, cwd: s.cwd, container: s.container, ws: s.ws };
    },
    getSessionByContainerId: (id) => {
      const s = sessions.get(id);
      if (!s) return null;
      return { id, cwd: s.cwd, container: s.container, ws: s.ws };
    }
  });

  // Wake detection (#563): after a system sleep, probe/kick every WebSocket
  // immediately instead of waiting for the browser to notice dead sockets.
  initWakeWatch();

  // Auto-reload browser when server restarts (restart.sh, node --watch, etc.)
  initLiveReload({
    windowId: getWindowId(),
    onMessage: async (msg) => {
      if (msg.type === 'theme') applyTheme(msg.css || '');
      if (msg.type === 'settings') applySettings(msg);
      if (msg.type === 'skills-changed') ModManager.handleSkillsChanged(msg.enabledSkills);
      if (msg.type === 'contexts') {
        applyServerContexts(msg.contexts, msg.lists);
        ModManager.notifyContextsChanged(msg.contexts);
        ProjectMods.refresh();   // a project's folders decide which repos' mods exist (#703)
        ProjectViews.refresh();  // …and which repos' views (#726)
      }
      // The reload channel is the one that reaches a window with no session sockets,
      // which is exactly when an unattended agent registers a project mod (#618).
      if (msg.type === 'project-mods') { ProjectMods.refresh(); ProjectViews.refresh(); }
      if (msg.type === 'view-tasks') ViewTasks.onPing(msg.contextId);
      if (msg.type === 'custom-label') {
        ViewHeader.onCustomLabel(msg.id, msg.customLabel);
        ViewTasks.onCustomLabel(msg.id, msg.customLabel);
        tileLabels.onCustomLabel(msg.id, msg.customLabel);
        ProjectLayout.onCustomLabel(msg.id, msg.customLabel);
      }
      if (msg.type === 'session-tasks') tileLabels.onSessionTasks(msg.tasks);
      if (msg.type === 'recent-sessions') {
        recentSessions = msg.sessions || [];
        renderEmptyStateRecent();
      }
      if (msg.type === 'sessions-cleared') {
        // "Clear disconnected" ran in some window (#603). These sessions are dead
        // server-side, so drop their tab rows and store entries here too — otherwise
        // this window keeps a row whose reconnect loop would resurrect the tombstone.
        for (const id of msg.ids || []) {
          if (sessions.has(id)) killSession(id);
          else SessionStores.remove(getWindowId(), id);
        }
      }
      if (msg.type === 'open-session') {
        // Server created a session (e.g. via /api/start-issue) — open a tab for it.
        // noRestore (#596): the server just told us this session exists, so this is
        // never a restore request. If it died in the meantime (a queued unattended
        // run that finished before this window connected), we want a clean "gone",
        // not a resurrected tombstone. The one exception is `restore` (#705): a human
        // pressed Discuss on a decision link whose asking session has closed, which IS an
        // explicit restore — the same request the restore modal makes.
        if (msg.windowId && msg.windowId !== getWindowId()) return;
        // A repair re-emit from the server's orphan sweep (#680) says "you should have
        // a tab for this" — which is only news if we don't. The normal path keeps
        // allowDuplicate: true, so without this guard every sweep would stack a second
        // tab-<id> node on a window that was fine all along. `focus` (#705) rides on a
        // repair: Discuss on a live session brings its existing tab forward.
        if (msg.repair && sessions.has(msg.id)) {
          if (msg.focus) userJumpTo(msg.id);
          return;
        }
        // Project views (#726): an agent's tab is filed under the spawn tool's `view`, else into
        // whatever views the tab that opened it is in. A repair re-emit carries neither.
        const views = ProjectViews.spawnJoins({ view: msg.view, openerId: msg.openerId });
        createSession(msg.cwd, msg.id, false, { name: msg.name, allowDuplicate: true, initialPrompt: msg.initialPrompt, loading: msg.loading, background: msg.background, noRestore: !msg.restore, views });
        // A background open (unattended scheduled run, #600) stays silent — the
        // top-of-page progress bar is ambient interruption for work the user
        // didn't just start.
        if (msg.prefill && !msg.background) progressStart(msg.id);
      }
      if (msg.type === 'deliver-prompt') {
        // Async prompt delivery (e.g. GitHub issue fetch completed after tab opened)
        const session = sessions.get(msg.id);
        if (session?.ws) {
          session.ws.sendJSON({ type: 'initialPrompt', text: msg.initialPrompt });
        }
      }
      if (msg.type === 'autopilot') {
        // The server is the only writer of this value (#643); the tab context menu
        // renders whatever lands here, so a flip from another window is reflected
        // too, and a picker start doesn't have to guess ahead of the server.
        const session = sessions.get(msg.id);
        if (session) session.autopilot = !!msg.autopilot;
      }
      if (msg.type === 'prompt-submitted') {
        dismissLoadingBanner(msg.id);
        if (msg.prefill) progressDone(msg.id);
      }
      if (msg.type === 'open-display-tab') {
        if (msg.windowId && msg.windowId !== getWindowId()) return;
        createDisplayTab(msg.id, msg.name, { cwd: msg.cwd, background: !!msg.background, views: ProjectViews.spawnJoins({ view: msg.view, openerId: msg.openerId }) });
      }
      if (msg.type === 'open-browser-tab') {
        if (msg.windowId && msg.windowId !== getWindowId()) return;
        window.open(msg.url, '_blank');
      }
      if (msg.type === 'open-mod-tab') {
        if (msg.windowId && msg.windowId !== getWindowId()) return;
        createModTab(msg.modId, { name: msg.name, url: msg.url });
      }
      if (msg.type === 'update-display-tab') {
        // An inline decision has no tab: its page is in a pane below its owner's terminal.
        InlineDecisions.reload(msg.id);
        const session = sessions.get(msg.id);
        if (session?.type === 'display-tab') {
          const iframe = session.container.querySelector('iframe');
          if (iframe) iframe.src = `/api/display-tab/${msg.id}?t=${Date.now()}`;
          // Clear audio indicator during reload; the reloaded detector re-reports state.
          session.emittingAudio = false;
          TabManager.updateSpeakerIcon(msg.id, false);
        }
      }
      if (msg.type === 'close-display-tab') {
        if (sessions.has(msg.id)) killSession(msg.id, { serverClosed: true });
      }
      if (msg.type === 'display-tab-state') {
        applyDisplayTabState(msg);
        SessionHistory.decisionsChanged();   // a decision's closed page came or went
      }
      if (msg.type === 'decision-tabs') {
        // Panes first, so a Decision Tab mode switch to an owner's terminal finds its pane there.
        InlineDecisions.setInlineDecisions(msg.inline);
        DecisionMode.setDecisionTabs(msg.tabs);
        SessionHistory.decisionsChanged();
      }
      if (msg.type === 'version-status') {
        setUpdateAvailableBadge(!!msg.status?.updateAvailable);
        window.dispatchEvent(new CustomEvent('deepsteve:version-status', { detail: msg.status }));
      }
      if (msg.type === 'version-auto-applying') {
        showAutoApplyToast(msg.tag, msg.deadline);
      }
      if (msg.type === 'version-auto-apply-cancelled') {
        hideAutoApplyToast();
      }
      if (msg.type === 'version-applying') {
        hideAutoApplyToast();
        showReloadOverlay();
      }
      if (msg.type === 'macro-ask') showMacroAsk(msg, problemWithMacro);
      if (msg.type === 'macro-ask-resolved') dismissMacroAsk(msg.askId);
      if (msg.type === 'run-macro') runMacroForAgent(msg);
      if (msg.type === 'confirm-meta-controls') {
        showMetaControlsConsentDialog(msg);
      }
      if (msg.type === 'confirm-meta-controls-resolved') {
        // Decided elsewhere (another window, or the server-side timeout) — dismiss ours.
        dismissMetaControlsConsentDialog();
      }
    },
    onShowRestartConfirm: (impact) => showRestartConfirmDialog(impact),
    onShowReloadOverlay: () => showReloadOverlay()
  });

  // Initialize Cmd hold mode (tab switching — capture-phase listeners, off by default)
  initCmdHoldMode({
    getOrderedTabIds: getVisibleTabIds,
    getActiveTabId: () => activeId,
    // focusTab, not switchTo: reveal is a no-op under visible-scoping today, but
    // keeps "every deliberate jump reveals its context" true if this ever moves
    // to getAllTabIds (#559).
    switchToTab: userJumpTo,
  });

  // Initialize the top-of-page progress bar (automation prefill feedback)
  initProgressBar();

  // Initialize Command Palette (Cmd+K by default, on by default)
  initCommandPalette({
    getOrderedTabIds: getVisibleTabIds,
    getActiveTabId: () => activeId,
    getTabName: (id) => {
      const s = sessions.get(id);
      return s?.name || getDefaultTabName(s?.cwd || '');
    },
    // focusTab, not switchTo: no-op reveal under visible-scoping today, but keeps
    // the "every deliberate jump reveals its context" invariant (#559).
    switchToTab: userJumpTo,
    // Apps (#661) — a launcher that survives the rail being hidden.
    getApps: () => ModManager.getApps(),
    openApp: (id) => ModManager.openApp(id),
    quickNewSession,
    quickNewTerminal,
    createSession: (cwd, opts) => createSession(cwd, null, true, opts),
    getDefaultAgentType,
    closeActiveTab: () => { if (activeId) confirmCloseSession(activeId).then(ok => { if (ok) killSession(activeId); }); },
    openSettings: () => { document.getElementById('settings-btn')?.click(); },
    openMods: () => { document.getElementById('mods-btn')?.click(); },
    toggleOverviewMode: () => toggleOverviewMode(),
    showShortcutsHelp: () => openShortcutsHelp(),
    restoreSessions: () => reopenSessionRestore(),
    // Only meaningful on an agent tab; on any other the glyph is absent too, so
    // the palette entry quietly does nothing rather than opening an empty pane.
    // ⌘S shares the rule, which is why it lives in session-history.js.
    toggleHistory: () => SessionHistory.toggleActive(),
    // #688. The predicate is what keeps the entry out of the list on a tab it cannot
    // apply to; the action re-reads the session rather than trusting it, since the
    // palette can be open across a tab switch.
    canMergeActiveSession: () => {
      const s = activeId && sessions.get(activeId);
      return !!(s && s.worktree);
    },
    mergeActiveSession: () => {
      const s = activeId && sessions.get(activeId);
      if (s && s.worktree) mergeSessionFromUI(activeId);
    },
    focusTerminal: () => {
      if (activeId) {
        const s = sessions.get(activeId);
        if (s?.term) s.term.focus();
      }
    },
  });

  // Initialize the keyboard shortcuts overlay (Cmd+? / Cmd+/ by default)
  initShortcutsHelp({
    focusTerminal: () => {
      if (activeId) {
        const s = sessions.get(activeId);
        if (s?.term) s.term.focus();
      }
    },
  });

  // Scheduled task run history (#633). No key binding — it is opened from the
  // Scheduled panel's header button, through the bridge hook above.
  initScheduledHistory({
    focusTerminal: () => {
      if (activeId) {
        const s = sessions.get(activeId);
        if (s?.term) s.term.focus();
      }
    },
    // This window's OWN tabs, deliberately — not the server's live session set.
    getSessions: getSessionList,
    focusSession: userJumpTo,
  });

  // Timecard presence (#666). init() only installs listeners; setEnabled from
  // applySettings is what actually starts the beacon, so a daemon with sampling off
  // never sees a request.
  initTimecardPresence({ windowId: getWindowId() });

  // Super view (#672). Toggled from the tab's ⧗, its right-click menu,
  // the palette, or ⌘S (⌘H too, #704), whose registry entry and handler live in
  // session-history.js.
  SessionHistory.init({
    getSession: (id) => sessions.get(id) || null,
    getActiveSessionId: () => activeId,
    getStatus: (id) => {
      const s = sessions.get(id);
      return s ? { waiting: !!s.waitingForInput, asking: s.asking || null } : null;
    },
    focusTerminal: (id) => {
      const s = sessions.get(id || activeId);
      if (s?.term) s.term.focus();
    },
    // Where a decision's page is now: a tab in this window, drawn under its session's terminal,
    // on the closed stack, or nowhere ('').
    decisionPage: (tabId) => (sessions.has(tabId) ? 'tab'
      : InlineDecisions.has(tabId) ? 'below'
      : closedDisplayTabs.some((t) => t.id === tabId) ? 'closed' : ''),
    openDecisionPage: (tabId) => (sessions.has(tabId) ? userJumpTo(tabId) : reopenClosedTab(tabId)),
  });

  // Initialize Overview Mode (Cmd+O by default)
  initOverviewMode({
    // ⌘O's desktop step: in a project it cycles tabs → overview → desktop.
    cycleKey: (overviewShown) => ProjectLayout.cycleKey(overviewShown),
    getOrderedTabIds: getVisibleTabIds,
    getActiveTabId: () => activeId,
    getSession: (id) => sessions.get(id),
    // A tile's bar is the tab's one-liner; the name only stands in for a tab with none.
    getTileLabel: (id) => tileLabels.text(id),
    // …with the task it said it is working on (the Tasks mod's work_on_task) ahead of it.
    getTileTask: (id) => tileLabels.task(id),
    onTiles: (ids) => tileLabels.want(ids),
    getTabName: (id) => {
      const s = sessions.get(id);
      return s?.name || getDefaultTabName(s?.cwd || '');
    },
    // focusTab, not switchTo: no-op reveal under visible-scoping today, but keeps
    // the "every deliberate jump reveals its context" invariant (#559).
    switchToTab: userJumpTo,
    // Non-revealing counterpart to switchToTab: used when the grid comes down as
    // part of a context switch, where focusTab's revealTabContext would bounce
    // the view back to the context being left (#590).
    activateTab: switchTo,
    // Per place: see overviewPlaceKey.
    getActiveContextId: () => {
      const id = getActiveContextId();
      const info = getActiveContextInfo();
      return id && info ? overviewPlaceKey({ id, ...info }) : id;
    },
    // Switched on by its own key or off by its ×: the project's layout changed with it.
    onToggled: () => { if (isOverviewActive()) ProjectLayout.onOverviewOn(); paintLayoutButtons(); DesktopApps.render(); },
    fitTerminals: (ids) => {
      for (const id of ids) {
        const s = sessions.get(id);
        if (s?.term && s.fit && s.ws) fitTerminal(s.term, s.fit, s.ws);
      }
    },
    // Give each terminal in the grid its pre-overview size back. Only the one
    // still-visible container can be measured; every other one is display:none by
    // now, and FitAddon silently no-ops on those — which is exactly how #421's
    // fix left them stranded at tile dimensions. Hand those the numbers instead
    // (#590).
    restoreTerminals: (dims) => {
      for (const [id, d] of dims) {
        const s = sessions.get(id);
        if (!s?.term || !s.ws) continue;
        if (s.container.clientWidth > 0 && s.container.clientHeight > 0) {
          if (s.fit) fitTerminal(s.term, s.fit, s.ws);
        } else {
          resizeTerminal(s.term, s.ws, d.cols, d.rows);
        }
      }
    },
    focusTerminal: () => {
      if (activeId) {
        const s = sessions.get(activeId);
        if (s?.term) s.term.focus();
      }
    },
  });
  // A no-op with no grid up: tiledIds() is empty, and so is want()'s request.
  setInterval(() => {
    const ids = overviewTiledIds();
    if (ids.length) tileLabels.want(ids);
  }, TILE_LABEL_POLL_MS);

  // Decision Tab mode (#716). The server pushes the list of waiting decision tabs on the
  // control socket (on connect, and on every change); see public/js/decision-mode.js.
  DecisionMode.init({
    getAllTabIds,
    getActiveTabId: () => activeId,
    // The pager is a deliberate jump; landing on a decision after a close is not.
    switchToTab: userJumpTo,
    activateTab: switchTo,
    // Overview's grid shows every visible tab at once, which is not an inbox.
    beforeEnter: () => { if (isOverviewActive()) toggleOverviewMode(); },
    // The filter's suspend switch just flipped: re-settle the strip, arrows and empty screens.
    onModeChanged: () => { notifyTabsChanged(); updateEmptyState(); },
  });

  // Inline decisions: a decision drawn below its owner's terminal instead of in a tab. The list
  // rides the same `decision-tabs` message; see public/js/inline-decisions.js.
  InlineDecisions.init({
    // Terminal tabs only: an iframe-backed tab has no terminal to sit under.
    getContainer: (id) => {
      const s = sessions.get(id);
      return s && s.term ? s.container : null;
    },
    // The same hookup a display tab's iframe gets in createDisplayTab(): it is the same page.
    hookFrame: (iframe, id) => {
      wrapRealmFetch(iframe.contentWindow, `display-tab:${id}`);
      SessionHistory.claimHistoryKey(iframe.contentWindow);
    },
    toast: showToast,
  });

  // Initialize Terminal Search (Cmd+F)
  initTerminalSearch({
    isCovered: () => !!activeId && SessionHistory.isCovering(activeId),
    getActiveSession: () => {
      if (!activeId) return null;
      const s = sessions.get(activeId);
      if (!s?.term) return null;
      return { term: s.term, container: s.container, searchAddon: s.searchAddon };
    },
    focusTerminal: () => {
      if (activeId) {
        const s = sessions.get(activeId);
        if (s?.term) s.term.focus();
      }
    },
  });

  // Initialize Hash Commands (# prefix for instant actions)
  initHashCommands({
    quickNewTerminal,
    // The server sends the prompt and announces the dimmed state back once it is typed.
    markAutonomous: () => {
      if (!activeId) return;
      fetch(`/api/shells/${encodeURIComponent(activeId)}/autonomous`, { method: 'POST' })
        .catch(() => showToast('Could not reach the server, so #autonomous was not sent'));
    },
    closeActiveTab: () => { if (activeId) confirmCloseSession(activeId).then(ok => { if (ok) killSession(activeId); }); },
    openSettings: () => { document.getElementById('settings-btn')?.click(); },
    openMods: () => { document.getElementById('mods-btn')?.click(); },
    // The palette hears about a saved or deleted macro from the settings broadcast.
    setMacro: ({ name, code }) => requestMacro('PUT', name, { code }, `Saved #${name}`),
    deleteMacro: (name) => requestMacro('DELETE', name, undefined, `Deleted #${name}`),
    runMacro: (macro, arg) => {
      const id = activeId;   // the tab it was run in, wherever the person goes meanwhile
      runMacro(macro, { arg, say: (text) => sayToSession(id, text) }).catch((e) => {
        console.error(`Macro #${macro.name} failed:`, e);
        showToast(`#${macro.name}: ${e?.message || e}`);
      });
    },
    renameActiveTab: (name) => {
      if (!activeId) return;
      const session = sessions.get(activeId);
      if (!session) return;
      const finalName = name || getDefaultTabName(session.cwd);
      session.name = finalName;
      TabManager.updateLabel(activeId, finalName);
      if (session.ws) session.ws.sendJSON({ type: 'rename', name: finalName });
      SessionStores.rename(getWindowId(), activeId, finalName);
      revealTabContext(activeId);   // a name rule may have let go of it (#726) — see renameSession
      notifyTabsChanged();
    },
    restart: () => { fetch('/api/request-restart', { method: 'POST' }); },
    focusTerminal: () => {
      if (activeId) {
        const s = sessions.get(activeId);
        if (s?.term) s.term.focus();
      }
    },
  });

  // Load settings before creating any terminals (prevents color flash, applies title length)
  try {
    const settingsData = await fetch('/api/settings').then(r => r.json());
    if (settingsData.themeCSS) {
      applyTheme(settingsData.themeCSS);
    }
    applySettings(settingsData);
  } catch {}

  // Load available mods (creates Mods button, auto-activates persisted mod)
  // Fire-and-forget — don't block session restore on mod loading
  ModManager.loadAvailableMods();

  // Split button: + creates tab (plus rail-only long-press/right-click for the menu, #567),
  // ▾ opens the dropdown menu.
  wireNewTabGestures();
  document.getElementById('new-btn-dropdown').addEventListener('click', (e) => showNewTabMenu(e));
  document.getElementById('issue-btn').addEventListener('click', () => showIssuePicker());
  // Prefetch issues on hover so results are cached when the dialog opens
  let issuePrefetching = false;
  document.getElementById('issue-btn').addEventListener('mouseenter', async () => {
    if (issuePrefetching) return;
    // Same resolver the picker uses (#598), so we never warm a repo it won't open.
    // Only prefetch when the repo is unambiguous: a multi-repo or no-dirs context
    // needs a prompt, and hover must never open a modal.
    const d = resolveContextRepo();
    const seed = d.kind === 'inherit' ? d.cwd : (d.dirs && d.dirs.length === 1 ? d.dirs[0] : null);
    if (!seed) return;
    issuePrefetching = true;
    try {
      // Key on the ROOT, not the cwd: /api/issues caches on the cwd it's given,
      // and the modal always fetches with the git root — so prefetching the raw
      // cwd of a subdir warmed a key the modal never read.
      const root = await resolveGitRootQuiet(seed);
      if (root) await fetch('/api/issues?cwd=' + encodeURIComponent(root));
    } finally { issuePrefetching = false; }
  });
  document.getElementById('empty-state-btn')?.addEventListener('click', () => quickNewSession());
  document.getElementById('empty-state-restore')?.addEventListener('click', async (e) => {
    // listRecoverable's roll-call takes ~1.5s — show progress on the button
    // instead of appearing dead.
    const btn = e.currentTarget;
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Checking…';
    try {
      await reopenSessionRestore();
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // isExistingTab was captured at the very top of init() — by now the window ID
  // exists no matter what, so it cannot be re-derived here.
  console.log('[init] isExistingTab:', isExistingTab);
  console.log('[init] sessionStorage windowId:', sessionStorage.getItem(nsKey('deepsteve-window-id')));
  console.log('[init] localStorage:', localStorage.getItem(nsKey('deepsteve')));

  // Check for legacy storage format and migrate
  const legacySessions = SessionStore.migrateFromLegacy();

  // Now get/create window ID and start heartbeat
  const windowId = WindowManager.getWindowId();

  // Register sessions provider so heartbeats include session metadata
  WindowManager.setSessionsProvider(() =>
    [...sessions.entries()].map(([id, s]) => ({ id, name: s.name || getDefaultTabName(s.cwd) }))
  );

  // Handle sessions sent from other windows
  WindowManager.onSessionReceived((session) => {
    if (session.type === 'display-tab') {
      // Pass the cwd sendToWindow transmits, or the adopted tab loses its
      // context scoping (#530) and dodges revealTabContext (#547).
      createDisplayTab(session.id, session.name, { cwd: session.cwd, views: session.views });
    } else {
      createSession(session.cwd, session.id, false, { name: session.name, allowDuplicate: true, views: session.views });
    }
  });

  // Handle focus-session requests from other windows
  WindowManager.onFocusSession((sessionId) => {
    userJumpTo(sessionId); // reveal the focused session's context too (#559)
  });

  WindowManager.startHeartbeat();

  // The per-tab session list (sessionStorage) is the authoritative per-tab source.
  // It survives page refresh and doesn't depend on localStorage window-ID mapping.
  const tabSessions = getTabSessions();
  console.log('[init] tab sessions:', tabSessions);

  // Held so reconcileOwnWindow() can wait for the restore to settle — see the note at
  // the bottom of init() for why it is a race and not an await.
  let startupRestore = Promise.resolve();

  if (isExistingTab && tabSessions.length > 0) {
    // Existing tab with sessions saved in sessionStorage — restore them
    console.log('[init] Restoring from tab sessions');
    startupRestore = restoreSessions(tabSessions);
  } else if (isExistingTab) {
    // Existing tab but the tab-session list is empty — try localStorage as fallback
    const savedSessions = SessionStore.getWindowSessions(windowId);
    console.log('[init] windowId:', windowId, 'savedSessions (fallback):', savedSessions);
    if (savedSessions.length > 0) {
      console.log('[init] Restoring from localStorage fallback');
      startupRestore = restoreSessions(savedSessions);
    } else {
      console.log('[init] No saved sessions, landing on the empty state');
      await landWithNoTabs();
    }
  } else {
    // New tab - check for orphaned windows or legacy sessions
    if (legacySessions && legacySessions.length > 0) {
      // Migrate legacy sessions to this window
      for (const session of legacySessions) {
        SessionStores.add(windowId, session);
      }
      startupRestore = restoreSessions(legacySessions);
    } else {
      // Startup restore offer (#560, reshaped by #658). Auto-shows only when there
      // are orphaned window groups or ungrouped sessions to reclaim — closed
      // tombstones exist almost always (#561 tombstones every deliberate close), so
      // they alone must not pop a modal on every new window, and since #658 they are
      // not even fetched here. The per-session archive stays behind a deliberate
      // re-entry: the empty state, the ▾ menu, and the command palette.
      const outcome = await offerSessionRestore({ onlyIfOrphans: true, secondaryLabel: 'Not now' });
      if (outcome !== 'restored') {
        // Declined, nothing to offer, or another window claimed everything —
        // land on the empty state either way. `declined` suppresses the directory
        // picker so dismissing the restore modal can't stack a second one (#597).
        await landWithNoTabs({ declined: outcome === 'fresh' });
      }
    }
  }

  // The reachability repair (#680) — the ONE surface that reads the server's session
  // list for this window rather than localStorage, which is what makes "a live session
  // is always reachable" true rather than merely usually true. See reconcileOwnWindow()
  // for why it cannot run before the restore.
  //
  // A RACE, not an await, and the deadline is the load-bearing part. A restore's
  // promise resolves only when the server answers each session's WS; when it doesn't
  // (dead cookie, daemon down) ws-client reconnects forever and the promise never
  // settles. Awaiting it would mean the repair never runs in precisely the degraded
  // state that creates the sessions it exists to find. Reconciling early cannot double
  // up: every id being restored is already in TabSessions — that is where the restore
  // list came from — so reconcileOwnWindow() counts them as known either way.
  // Update window activity periodically. Armed BEFORE the reconciliation below, which
  // waits on things that can take seconds — a repair must never cost this window its
  // lastActive heartbeat.
  setInterval(() => {
    SessionStore.touchWindow(windowId);
  }, 60000);

  // A reload arrives at its project like a pick does: one laid out as a desktop shows it, once
  // the restore has chosen the active tab (its final focusTab would take the desktop down).
  startupRestore.then(() => ProjectLayout.arrive(), () => {});

  const RESTORE_SETTLE_DEADLINE_MS = 15000;
  await Promise.race([
    startupRestore.catch(() => {}),
    new Promise(r => setTimeout(r, RESTORE_SETTLE_DEADLINE_MS)),
  ]);
  // A repair that throws must not be the reason a window fails to finish starting.
  await reconcileOwnWindow().catch(e => clientLog('window-reconcile', `failed: ${e && e.message ? e.message : e}`));
}

// Start the app
init();
