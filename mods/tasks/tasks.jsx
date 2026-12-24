import * as React from 'react';
import * as ReactDOM from 'react-dom/client';
const { useState, useEffect, useLayoutEffect, useCallback, useRef } = React;

// Opened from the app bar on a project's Desktop (desktop-apps.js loads the page with
// ?desktop=1), Tasks is a legal pad: yellow paper ruled in blue, a red margin line, and a black
// band across the top. The panel keeps its dark look. Every colour comes from one palette, so
// the two looks never mix: C for the page, H for the header, which on the pad is the band.
const PAD = new URLSearchParams(window.location.search).has('desktop');
const DARK = {
  bg: 'var(--ds-bg-primary, #0d1117)',
  text: '#c9d1d9', strong: '#f0f6fc', muted: '#8b949e', border: '#30363d',
  accent: '#58a6ff', accentSoft: 'rgba(88,166,255,0.1)', accentLine: 'rgba(88,166,255,0.2)', accentEdge: 'rgba(88,166,255,0.4)',
  danger: '#f85149', warn: '#f0883e', warnSoft: 'rgba(240,136,62,0.1)', warnLine: 'rgba(240,136,62,0.2)',
  live: '#3fb950', check: '#238636', onAccent: '#fff',
  field: '#0d1117', chip: 'rgba(255,255,255,0.06)', wash: 'rgba(255,255,255,0.02)', divider: 'rgba(255,255,255,0.06)',
  card: '#2b313b', cardShadow: 'inset 0 1px 0 rgba(255,255,255,0.1), 0 2px 4px rgba(0,0,0,0.5), 0 10px 22px 4px rgba(0,0,0,0.8)',
};
const PAPER = {
  bg: '#f7ebab',
  text: '#262521', strong: '#141414', muted: '#6f6a52', border: '#c8b766',
  accent: '#1f4e8c', accentSoft: 'rgba(31,78,140,0.1)', accentLine: 'rgba(31,78,140,0.25)', accentEdge: 'rgba(31,78,140,0.45)',
  danger: '#b3261e', warn: '#a8560c', warnSoft: 'rgba(168,86,12,0.1)', warnLine: 'rgba(168,86,12,0.3)',
  live: '#2e7d32', check: '#1f4e8c', onAccent: '#fff',
  field: '#fbf4d2', chip: 'rgba(0,0,0,0.05)', wash: 'rgba(0,0,0,0.03)', divider: 'transparent',
  card: '#fffdf0', cardShadow: '0 1px 3px rgba(70,55,10,0.35), 0 8px 18px 2px rgba(70,55,10,0.35)',
};
// The pad's black band, lettered in gold.
const BAND = {
  ...DARK,
  text: '#d6bd72', strong: '#e8cf85', muted: '#9c8b57', border: '#4a432c',
  accent: '#d6bd72', accentSoft: 'rgba(214,189,114,0.12)', accentEdge: 'rgba(214,189,114,0.45)', onAccent: '#141414',
  field: '#1e1e1e', chip: 'rgba(214,189,114,0.08)', divider: 'transparent',
};
const C = PAD ? PAPER : DARK;
const H = PAD ? BAND : DARK;
// The pad's ruling: a blue rule every RULE px, RULE_AT px down each line so the text sits on it,
// and the red margin's double line at MARGIN px.
const RULE = 28;
const RULE_AT = 21;
const MARGIN = 40;
const HAND = '"Noteworthy", "Bradley Hand", "Segoe Print", "Marker Felt", cursive';
if (PAD) document.body.classList.add('pad');

const PRIORITY_COLORS = {
  high: C.danger,
  medium: C.warn,
  low: C.muted,
};

// A task an agent has stays in "open", greyed out, so starting one never makes it vanish.
const FILTERS = [['open', 'open'], ['no-agent', 'no agent'], ['has-agent', 'has agent'], ['done', 'done']];
// What a browser stored under the filters before these.
const OLD_FILTERS = { all: 'open', pending: 'open', 'in-progress': 'has-agent' };

/** The sessions on an open task now: working on it, or handed it and starting it next. */
const agentsOn = (task) => (task.status === 'done' ? [] : (task.sessions || []).filter(s => s.working || s.queued));

function matchesFilter(task, filter) {
  if (filter === 'done') return task.status === 'done';
  if (task.status === 'done') return false;
  if (filter === 'no-agent') return agentsOn(task).length === 0;
  if (filter === 'has-agent') return agentsOn(task).length > 0;
  return true;
}

// A task's session badges, and the picker that adds them, collapse past this many (#719).
const SESSIONS_SHOWN = 10;

// A session reopening does not re-broadcast the task list, so the panel re-reads it on this tick,
// which also moves "closed 3 minutes ago" along.
const REFRESH_MS = 60 * 1000;

const GONE_TITLE = 'This closed session was removed by the closed-session retention sweep and can\'t be reopened.';

// A copy of formatTimeAgo in public/js/session-restore-modal.js. Importing that module would load
// tab-manager.js into this iframe.
function formatTimeAgo(ms, now) {
  const seconds = Math.floor((now - ms) / 1000);
  if (seconds < 60) return 'just now';
  const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  if (seconds < 3600) return plural(Math.floor(seconds / 60), 'minute');
  if (seconds < 86400) return plural(Math.floor(seconds / 3600), 'hour');
  return plural(Math.floor(seconds / 86400), 'day');
}

/** The words after a session's name on its badge. The server decides `state`; see tools.js. */
function sessionStatusText(session, now) {
  if (session.state === 'live' && session.working) return 'working';
  if (session.queued) return 'queued';
  if (session.state === 'closed') return session.closedAt ? `closed ${formatTimeAgo(session.closedAt, now)}` : 'closed';
  if (session.state === 'saved') return 'not running';
  if (session.state === 'gone') return 'gone';
  return null;
}

const pillStyle = {
  fontSize: 10,
  padding: '1px 6px',
  borderRadius: 8,
  background: C.chip,
  color: C.muted,
  border: `1px solid ${C.border}`,
};

const chipButtonStyle = {
  ...pillStyle,
  cursor: 'pointer',
  fontFamily: 'inherit',
  lineHeight: 'inherit',
};

/** The colors index.html's classes draw with. */
const cssColors = {
  '--row-hover': C.wash,
  '--card-bg': C.card,
  '--card-shadow': C.cardShadow,
  '--card-muted': C.muted,
  '--split-on-accent': C.onAccent,
  '--split-bg': C.chip,
  '--split-edge': C.border,
  '--split-text': C.text,
  '--split-off': `color-mix(in srgb, ${C.muted} 55%, transparent)`,
  '--split-accent': C.accent,
  '--split-hover': C.accentSoft,
  '--split-press': C.accentLine,
};

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

/** Bring a task's session forward, or reopen it. The server decides which. */
function openTaskSession(taskId, sessionId) {
  const windowId = window.deepsteve?.getWindowId?.() || null;
  return postJSON(`/api/tasks/${taskId}/sessions/${encodeURIComponent(sessionId)}/open`, { windowId });
}

/**
 * Give the selected task to an agent: Start hands it to the one in the open tab, New Chat to a new
 * one. A new one starts in the task's project. A task with no project asks which, because any
 * default would be a guess. `lit` is the half the arrow keys are on.
 */
function AgentButtons({ task, openAgent, projects, onError, lit }) {
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const dirs = projects.filter(p => !p.archived).flatMap(p => (p.dirs || []).map(dir => ({
    dir, label: p.dirs.length > 1 ? `${p.name} · ${basename(dir)}` : p.name,
  })));
  const canStart = !!task.project || dirs.length > 0;
  const chooserRef = useRef(null);
  useEffect(() => {
    if (!choosing || !chooserRef.current) return;
    chooserRef.current.focus();
    // Open, the arrow keys only move through it; closed, on Linux they would pick, and start.
    try { chooserRef.current.showPicker(); } catch {}
  }, [choosing]);

  const send = async (url, body) => {
    setBusy(true);
    try {
      await postJSON(url, body);
      setChoosing(false);
    } catch (e) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
  };
  // In the background: the user stays in the list, and the task's badge is the way to the agent.
  const start = (cwd) => send(`/api/tasks/${task.id}/start`, { cwd, background: true, windowId: window.deepsteve?.getWindowId?.() || null });

  return (
    <>
      <div className="split">
        <button
          type="button"
          data-act="start"
          className={lit === 'start' ? 'lit' : undefined}
          disabled={!openAgent || busy}
          onClick={() => send(`/api/tasks/${task.id}/work`, { sessionId: openAgent.id })}
          title={openAgent ? 'in the current selected session' : 'The selected tab is not an agent'}
        >
          Start
        </button>
        <button
          type="button"
          data-act="new"
          className={lit === 'new' ? 'lit' : undefined}
          disabled={!canStart || busy}
          onClick={() => (task.project ? start(task.project.dir) : setChoosing(v => !v))}
          title={!canStart ? 'Add a project first, for the agent to work in'
            : task.project ? `Starts a new chat in this task's project: ${task.project.name}`
              : 'Starts a new chat in a project you choose'}
        >
          New Chat
        </button>
      </div>
      {choosing && !task.project && (
        <select
          ref={chooserRef}
          value=""
          disabled={busy}
          onChange={(e) => { if (e.target.value) start(e.target.value); }}
          title="Start the agent in this project"
          style={{ fontSize: 11, padding: '1px 4px', maxWidth: '100%', background: C.field, color: C.text, border: `1px solid ${C.border}`, borderRadius: 4 }}
        >
          <option value="">Choose a project&hellip;</option>
          {dirs.map(d => <option key={d.dir} value={d.dir} title={d.dir}>{d.label}</option>)}
        </select>
      )}
    </>
  );
}

/**
 * Which agent has the task: a click goes to its tab, and in that tab there is nowhere to go. An
 * agent can have several, and the ones it has not started wait in `order`.
 */
function AgentBadge({ session, here, lit, onOpen }) {
  const text = session.state !== 'live' ? 'Agent not running'
    : !session.working ? (session.order > 0 ? 'Waiting for agent' : 'Agent starts this next')
      : here ? 'Agent in this tab' : 'Agent working';
  if (here) return <span className="agent-badge">{text}</span>;
  const act = `go:${session.id}`;
  return (
    <button
      type="button"
      data-act={act}
      className={`agent-badge${lit === act ? ' lit' : ''}`}
      onClick={() => onOpen(session)}
      title={session.state !== 'live' ? `Show this session's history: ${session.label}`
        : session.working ? `Go to this agent's tab: ${session.label}`
          : session.order > 0 ? `The agent has other tasks to start before this one. Go to its tab: ${session.label}`
            : `The agent starts this when it finishes what it's doing now. Go to its tab: ${session.label}`}
    >
      {text} &rarr;
    </button>
  );
}

/** Take a task off its agent, once the user has said yes. */
function FreeButton({ onFree, lit }) {
  const [asking, setAsking] = useState(false);
  const askRef = useRef(null);
  useEffect(() => { if (asking && askRef.current) askRef.current.scrollIntoView({ block: 'nearest' }); }, [asking]);
  const half = (act, label, onClick, title) => (
    <button type="button" data-act={act} className={lit === act ? 'lit' : undefined} onClick={onClick} title={title}>{label}</button>
  );
  if (!asking) {
    return (
      <div className="split small">
        {half('free', 'Free this task', () => setAsking(true), 'Takes this task off its agent, so you can start it again')}
      </div>
    );
  }
  return (
    <div ref={askRef}>
      <div style={{ fontSize: 12, color: C.text, marginBottom: 6, ...(PAD ? { lineHeight: `${RULE}px`, marginBottom: 0 } : {}) }}>
        Are you sure you want to free this task? Its agent won't be stopped.
      </div>
      <div className="split small">
        {half('free-yes', 'Free it', onFree)}
        {half('free-no', 'Cancel', () => setAsking(false))}
      </div>
    </div>
  );
}

function SessionBadge({ session, now, onOpen }) {
  const status = sessionStatusText(session, now);
  const live = session.state === 'live';
  const gone = session.state === 'gone';
  return (
    <button
      type="button"
      disabled={gone}
      onClick={() => onOpen(session)}
      title={live ? 'Go to this session' : gone ? GONE_TITLE : 'Show this session\'s history'}
      style={{
        ...chipButtonStyle,
        display: 'inline-flex',
        gap: 4,
        maxWidth: '100%',
        overflow: 'hidden',
        whiteSpace: 'nowrap',
        cursor: gone ? 'default' : 'pointer',
        opacity: gone ? 0.5 : 1,
        ...(live ? {
          background: C.accentSoft,
          color: C.accent,
          border: `1px solid ${C.accentLine}`,
        } : {}),
      }}
    >
      {live && <span style={{ color: C.live }}>&#9679;</span>}
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{session.label}</span>
      {status && <span style={{ flexShrink: 0 }}>&middot; {status}</span>}
    </button>
  );
}

const basename = (p) => (p || '').split('/').filter(Boolean).pop() || '';

/** GET /api/shells rows -> picker rows: live sessions first, then the most recently closed. */
function pickerRows(shells) {
  const byId = new Map();
  for (const s of shells) {
    if (!s || !s.id || s.agentType === 'tmux-attach') continue;
    // A live session wins over a saved record for the same id.
    if (!byId.has(s.id) || s.status === 'active') byId.set(s.id, s);
  }
  const rank = (s) => (s.status === 'active' ? 1 : 0);
  const when = (s) => (s.status === 'closed' ? (s.closedAt || s.lastActivity) : s.lastActivity) || 0;
  return [...byId.values()]
    .sort((a, b) => rank(b) - rank(a) || when(b) - when(a))
    .map((s) => ({
      id: s.id,
      label: s.name || basename(s.cwd) || s.id,
      cwd: s.cwd || '',
      state: s.status === 'active' ? 'live' : s.status,
      closedAt: s.closedAt || s.lastActivity || null,
    }));
}

function SessionPicker({ task, now }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/shells')
      .then((r) => r.json())
      .then((data) => { if (!cancelled) setRows(pickerRows(data.shells || [])); })
      .catch(() => { if (!cancelled) setError('Could not load sessions.'); });
    return () => { cancelled = true; };
  }, []);

  const attached = new Set((task.sessions || []).map((s) => s.id));

  const toggle = useCallback(async (row) => {
    setError(null);
    try {
      if (attached.has(row.id)) {
        const res = await fetch(`/api/tasks/${task.id}/sessions/${encodeURIComponent(row.id)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } else {
        await postJSON(`/api/tasks/${task.id}/sessions`, { sessionId: row.id });
      }
    } catch (e) {
      setError(`Could not update the task: ${e.message}`);
    }
  }, [task.id, task.sessions]);

  if (error && !rows) return <div style={{ fontSize: 11, color: C.danger, marginTop: 6 }}>{error}</div>;
  if (!rows) return <div style={{ fontSize: 11, color: C.muted, marginTop: 6 }}>Loading sessions&hellip;</div>;

  const q = query.trim().toLowerCase();
  const matching = q
    ? rows.filter((r) => r.label.toLowerCase().includes(q) || r.cwd.toLowerCase().includes(q) || r.id.includes(q))
    : rows;
  const shown = showAll ? matching : matching.slice(0, SESSIONS_SHOWN);

  return (
    <div style={{
      marginTop: 6,
      border: `1px solid ${C.border}`,
      borderRadius: 6,
      padding: 6,
      background: C.wash,
    }}>
      <input
        type="text"
        value={query}
        placeholder="Filter sessions"
        onChange={(e) => setQuery(e.target.value)}
        style={{
          width: '100%',
          padding: '3px 6px',
          fontSize: 11,
          background: C.field,
          border: `1px solid ${C.border}`,
          borderRadius: 4,
          color: C.text,
          marginBottom: 4,
        }}
      />
      {error && <div style={{ fontSize: 11, color: C.danger, margin: '2px 0' }}>{error}</div>}
      {matching.length === 0 && (
        <div style={{ fontSize: 11, color: C.muted, padding: '2px 0' }}>No sessions match.</div>
      )}
      {shown.map((row) => (
        <label
          key={row.id}
          title={`${row.cwd} (${row.id})`}
          style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, padding: '2px 0', cursor: 'pointer' }}
        >
          <input
            type="checkbox"
            checked={attached.has(row.id)}
            onChange={() => toggle(row)}
            style={{ accentColor: C.check, cursor: 'pointer', flexShrink: 0, margin: 0 }}
          />
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: C.text }}>
            {row.label}
          </span>
          <span style={{ flexShrink: 0, color: row.state === 'live' ? C.live : C.muted }}>
            {row.state === 'live' ? 'live' : sessionStatusText(row, now)}
          </span>
        </label>
      ))}
      {matching.length > SESSIONS_SHOWN && (
        <button type="button" onClick={() => setShowAll((v) => !v)} style={{ ...chipButtonStyle, marginTop: 4 }}>
          {showAll ? 'Show fewer' : `Show all (${matching.length})`}
        </button>
      )}
    </div>
  );
}

// Which transcript entries are the conversation: what the human typed, and the agent's final
// answers. The same predicates as isPromptEntry / isAnswerEntry in public/js/session-history.js,
// copied because importing that module registers a global shortcut.
const isPromptEntry = (e) => !!e && e.role === 'user' && e.kind === 'text' && !e.meta;
const isAnswerEntry = (e) => !!e && e.role === 'assistant' && e.kind === 'text' && !e.meta && e.stopReason === 'end_turn';

/** A closed session's history, with the offer to reopen it (#719). Covers the panel. */
function HistoryView({ taskId, session, now, onClose }) {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [openError, setOpenError] = useState(null);
  const [reopening, setReopening] = useState(false);
  const bodyRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/shells/${encodeURIComponent(session.id)}/transcript?limit=200`)
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (r.status === 404) throw new Error('This session\'s record is gone, so there is no history to show.');
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        return d;
      })
      .then((d) => { if (!cancelled) setData(d); })
      .catch((e) => { if (!cancelled) setLoadError(e.message); });
    return () => { cancelled = true; };
  }, [session.id]);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [data]);

  const reopen = useCallback(async () => {
    setReopening(true);
    setOpenError(null);
    try {
      await openTaskSession(taskId, session.id);
      onClose();
    } catch (e) {
      setOpenError(e.message);
      setReopening(false);
    }
  }, [taskId, session.id, onClose]);

  const messages = data ? (data.entries || []).filter((e) => isPromptEntry(e) || isAnswerEntry(e)) : [];
  let empty = null;
  if (data && data.supported === false) empty = 'This agent keeps no transcript, so there is no history to show.';
  else if (data && !data.exists) empty = 'No conversation on disk for this session. Reopening starts a fresh agent in the same folder.';
  else if (data && messages.length === 0) empty = 'No messages in the latest part of this conversation.';

  return (
    <div style={{
      position: 'fixed',
      inset: 0,
      background: C.bg,
      display: 'flex',
      flexDirection: 'column',
      zIndex: 10,
    }}>
      <div style={{ padding: '10px 12px', borderBottom: `1px solid ${C.divider}`, flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: C.strong, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {session.label}
            </div>
            <div style={{ fontSize: 11, color: C.muted }}>{sessionStatusText(session, now)}</div>
          </div>
          <button
            type="button"
            onClick={reopen}
            disabled={reopening}
            style={{
              padding: '4px 10px',
              fontSize: 12,
              border: 'none',
              borderRadius: 4,
              cursor: reopening ? 'default' : 'pointer',
              background: C.check,
              color: C.onAccent,
              opacity: reopening ? 0.6 : 1,
              flexShrink: 0,
            }}
          >
            {reopening ? 'Reopening…' : 'Reopen'}
          </button>
          <button
            type="button"
            onClick={onClose}
            title="Close history"
            style={{ background: 'none', border: 'none', color: C.muted, cursor: 'pointer', fontSize: 14, padding: '0 4px', flexShrink: 0 }}
          >
            &#10005;
          </button>
        </div>
        {openError && <div style={{ fontSize: 11, color: C.danger, marginTop: 6 }}>{openError}</div>}
      </div>
      <div ref={bodyRef} style={{ flex: 1, overflowY: 'auto', padding: '8px 12px' }}>
        {!data && !loadError && <div style={{ fontSize: 12, color: C.muted }}>Loading history&hellip;</div>}
        {loadError && <div style={{ fontSize: 12, color: C.danger }}>{loadError}</div>}
        {empty && <div style={{ fontSize: 12, color: C.muted }}>{empty}</div>}
        {data && data.cursor && data.cursor.hasMore && messages.length > 0 && (
          <div style={{ fontSize: 11, color: C.muted, marginBottom: 8 }}>
            Showing the latest part of this conversation.
          </div>
        )}
        {messages.map((m) => (
          <div key={`${m.offset}:${m.seq}`} style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 10, fontWeight: 600, color: m.role === 'user' ? C.accent : C.live, marginBottom: 2 }}>
              {m.role === 'user' ? 'You' : 'Agent'}
            </div>
            <div style={{ fontSize: 12, color: C.text, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {m.text}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function renderOlGroup(items) {
  const result = [];
  let i = 0;
  const baseIndent = items[0].indent;
  while (i < items.length) {
    const item = items[i];
    if (item.indent > baseIndent) {
      // Collect all consecutive items with indent > baseIndent as a nested group
      const nested = [];
      while (i < items.length && items[i].indent > baseIndent) {
        nested.push(items[i]);
        i++;
      }
      // Append nested <ol> inside the previous <li>
      if (result.length > 0) {
        const prev = result[result.length - 1];
        result[result.length - 1] = (
          <li key={prev.key} style={{ padding: PAD ? 0 : '1px 0' }}>
            {prev.props.children}
            {renderOlGroup(nested)}
          </li>
        );
      } else {
        // Nested items with no parent — render them as a standalone nested list
        result.push(renderOlGroup(nested));
      }
    } else {
      result.push(
        <li key={item.lineIndex} style={{ padding: PAD ? 0 : '1px 0' }}>{item.text}</li>
      );
      i++;
    }
  }
  return (
    <ol style={{ margin: PAD ? 0 : '2px 0', paddingLeft: 20, listStyleType: 'decimal' }}>
      {result}
    </ol>
  );
}

function renderDescription(description, onCheckToggle) {
  if (!description) return null;
  const lines = description.split('\n');
  const checklistRe = /^- \[([ xX])\] (.*)$/;
  const orderedRe = /^(\s*)(\d+)\.\s+(.*)$/;

  const elements = [];
  let olBuffer = [];

  function flushOl() {
    if (olBuffer.length === 0) return;
    elements.push(
      <React.Fragment key={`ol-${olBuffer[0].lineIndex}`}>
        {renderOlGroup(olBuffer)}
      </React.Fragment>
    );
    olBuffer = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Ordered list item
    const olMatch = line.match(orderedRe);
    if (olMatch) {
      olBuffer.push({ indent: olMatch[1].length, text: olMatch[3], lineIndex: i });
      continue;
    }

    // Flush any pending OL items before rendering a non-OL line
    flushOl();

    // Checkbox line
    const checkMatch = line.match(checklistRe);
    if (checkMatch) {
      const checked = checkMatch[1] !== ' ';
      const text = checkMatch[2];
      elements.push(
        <label key={i} style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: 5,
          padding: PAD ? 0 : '1px 0',
          cursor: 'pointer',
        }}>
          <input
            type="checkbox"
            checked={checked}
            onChange={() => onCheckToggle(i)}
            style={{ marginTop: PAD ? RULE_AT - 14 : 2, accentColor: C.check, cursor: 'pointer', flexShrink: 0 }}
          />
          <span style={{
            textDecoration: checked ? 'line-through' : 'none',
            opacity: checked ? 0.6 : 1,
          }}>
            {text}
          </span>
        </label>
      );
      continue;
    }

    // Plain text or empty line
    elements.push(
      line ? <div key={i}>{line}</div> : <div key={i} style={{ height: PAD ? RULE : 4 }} />
    );
  }

  flushOl();

  return (
    <div style={{ fontSize: 12, color: C.muted, marginTop: 3, wordBreak: 'break-word', ...(PAD ? { marginTop: 0, lineHeight: `${RULE}px` } : {}) }}>
      {elements}
    </div>
  );
}

// The pad's paper: the red margin's double line over blue rules. The rules scroll with the rows
// ('local'), and every row is a whole number of lines tall (useRuledRow), so each task's first
// line sits on a rule however tall the tasks above it are.
const PAPER_STYLE = {
  backgroundColor: PAPER.bg,
  backgroundImage: [
    `linear-gradient(90deg, transparent ${MARGIN}px, #d9574a ${MARGIN}px, #d9574a ${MARGIN + 1}px, transparent ${MARGIN + 1}px, transparent ${MARGIN + 3}px, #d9574a ${MARGIN + 3}px, #d9574a ${MARGIN + 4}px, transparent ${MARGIN + 4}px)`,
    `repeating-linear-gradient(180deg, transparent 0, transparent ${RULE_AT}px, #9fc4d3 ${RULE_AT}px, #9fc4d3 ${RULE_AT + 1}px, transparent ${RULE_AT + 1}px, transparent ${RULE}px)`,
  ].join(', '),
  backgroundAttachment: 'local',
};

/**
 * On the pad, round `rowRef`'s height up to whole lines of the ruling, as `colRef` grows. Selecting
 * a row resizes it, and the list measures it right after (TasksPanel), so that fits before paint.
 */
function useRuledRow(rowRef, colRef, selected) {
  const fit = () => {
    const row = rowRef.current;
    const col = colRef.current;
    if (PAD && row && col) row.style.minHeight = `${Math.max(1, Math.ceil(col.offsetHeight / RULE)) * RULE}px`;
  };
  useLayoutEffect(fit, [selected]);
  useEffect(() => {
    if (!PAD || !colRef.current || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(fit);
    ro.observe(colRef.current);
    return () => ro.disconnect();
  }, []);
}

/**
 * One task. Its buttons show only while it is `selected`; `lit` is the one the arrow keys are on.
 * A task an agent has is greyed out under that agent's badge, and can only be freed. `pinned` is one
 * of the open tab's own tasks, drawn above the list: not greyed, and not selectable.
 */
const TaskItem = React.memo(function TaskItem({ task, compact, now, openTabId, openAgent, projects, selected, lit, pinned, onSelect, onError, onToggle, onDelete, onDescriptionUpdate, onOpenSession }) {
  const isDone = task.status === 'done';
  const rowRef = useRef(null);
  const colRef = useRef(null);
  useRuledRow(rowRef, colRef, selected);
  const [showAllSessions, setShowAllSessions] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const sessions = task.sessions || [];
  const agents = agentsOn(task);
  const started = pinned && agents.some(s => s.id === openTabId && s.working);
  // Under the "This tab's task" heading, a badge saying the same is noise.
  const badges = pinned ? agents.filter(s => s.id !== openTabId || !s.working) : agents;
  const grey = agents.length > 0 && !pinned ? { opacity: 0.4 } : {};
  const otherSessions = sessions.filter(s => !agents.includes(s));
  const shownSessions = showAllSessions ? otherSessions : otherSessions.slice(0, SESSIONS_SHOWN);

  const handleCheckToggle = useCallback((lineIndex) => {
    const lines = task.description.split('\n');
    const checklistRe = /^- \[([ xX])\] (.*)$/;
    const m = lines[lineIndex].match(checklistRe);
    if (!m) return;
    const checked = m[1] !== ' ';
    lines[lineIndex] = `- [${checked ? ' ' : 'x'}] ${m[2]}`;
    onDescriptionUpdate(task.id, lines.join('\n'));
  }, [task.id, task.description, onDescriptionUpdate]);

  return (
    <div
      ref={rowRef}
      data-task={task.id}
      className={`task-row${selected ? ' selected' : ''}`}
      aria-current={selected || undefined}
      onClick={onSelect && ((e) => {
        if (!e.target.closest('button, input, select, a') && window.getSelection().isCollapsed) onSelect(task.id);
      })}
      style={{
      padding: compact ? '5px 12px' : '10px 12px',
      borderBottom: pinned ? 'none' : `1px solid ${C.divider}`,
      opacity: isDone ? 0.5 : 1,
      display: 'flex',
      alignItems: 'flex-start',
      gap: 8,
      ...(PAD ? { padding: '0 10px 0 14px', borderBottom: 'none', gap: MARGIN + 4 + 10 - 14 - 13, boxSizing: 'border-box' } : {}),
    }}>
      <input
        type="checkbox"
        checked={isDone}
        onChange={() => onToggle(task.id, isDone ? 'pending' : 'done')}
        style={{ marginTop: 3, accentColor: C.check, cursor: 'pointer', flexShrink: 0, ...grey, ...(PAD ? { margin: `${RULE_AT - 14}px 0 0`, width: 13, height: 13 } : {}) }}
      />
      <div ref={colRef} style={{ flex: 1, minWidth: 0 }}>
        {badges.length > 0 && (
          <div style={{ display: 'flex', gap: 4, marginBottom: 4, flexWrap: 'wrap', alignItems: 'center', ...(PAD ? { marginBottom: 0, minHeight: RULE } : {}) }}>
            {badges.map(s => (
              <AgentBadge key={s.id} session={s} here={s.id === openTabId} lit={lit} onOpen={(session) => onOpenSession(task, session)} />
            ))}
          </div>
        )}
        <div style={{
          ...grey,
          fontSize: 13,
          color: isDone ? C.muted : started ? C.strong : C.text,
          fontWeight: started ? 600 : 400,
          textDecoration: isDone ? 'line-through' : 'none',
          wordBreak: 'break-word',
          ...(PAD ? { fontFamily: HAND, fontSize: 16, lineHeight: `${RULE}px`, color: isDone ? C.muted : C.accent } : {}),
        }}>
          {task.title}
        </div>
        {/* Directly under the title: under a long description they would be off the screen. */}
        {selected && !isDone && (
          <div style={{ display: 'flex', gap: 6, margin: '6px 0 4px', flexWrap: 'wrap', alignItems: 'center', ...(PAD ? { margin: 0, minHeight: RULE } : {}) }}>
            {agents.length === 0 ? (
              <AgentButtons task={task} openAgent={openAgent} projects={projects} onError={onError} lit={lit} />
            ) : (
              <FreeButton onFree={() => onToggle(task.id, 'pending')} lit={lit} />
            )}
          </div>
        )}
        <div style={grey}>
        {!compact && renderDescription(task.description, handleCheckToggle)}
        {!compact && (
          <div style={{ display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap', ...(PAD ? { marginTop: 0, alignItems: 'center', minHeight: RULE } : {}) }}>
            {task.priority && (
              <span style={{
                fontSize: 10,
                padding: '1px 6px',
                borderRadius: 8,
                background: C.chip,
                color: PRIORITY_COLORS[task.priority] || C.muted,
                border: `1px solid ${PRIORITY_COLORS[task.priority] || C.border}33`,
              }}>
                {task.priority}
              </span>
            )}
            {task.session_tag && (
              <span style={{
                fontSize: 10,
                padding: '1px 6px',
                borderRadius: 8,
                background: C.accentSoft,
                color: C.accent,
                border: `1px solid ${C.accentLine}`,
              }}>
                {task.session_tag}
              </span>
            )}
            {task.status === 'in-progress' && agents.length === 0 && (
              <span style={{
                fontSize: 10,
                padding: '1px 6px',
                borderRadius: 8,
                background: C.warnSoft,
                color: C.warn,
                border: `1px solid ${C.warnLine}`,
              }}>
                in progress
              </span>
            )}
          </div>
        )}
        {!compact && (
          <div style={{ display: 'flex', gap: 4, marginTop: 4, flexWrap: 'wrap', alignItems: 'center', ...(PAD ? { marginTop: 0, minHeight: RULE } : {}) }}>
            {shownSessions.map(s => (
              <SessionBadge key={s.id} session={s} now={now} onOpen={(session) => onOpenSession(task, session)} />
            ))}
            {otherSessions.length > SESSIONS_SHOWN && (
              <button type="button" onClick={() => setShowAllSessions(v => !v)} style={chipButtonStyle}>
                {showAllSessions ? 'fewer' : `+${otherSessions.length - SESSIONS_SHOWN} more`}
              </button>
            )}
            <button
              type="button"
              onClick={() => setPickerOpen(v => !v)}
              title="Attach or detach sessions"
              style={{ ...chipButtonStyle, borderStyle: 'dashed', color: pickerOpen ? C.accent : C.muted }}
            >
              {pickerOpen ? 'done' : '+ session'}
            </button>
          </div>
        )}
        {!compact && pickerOpen && <SessionPicker task={task} now={now} />}
        </div>
      </div>
      <button
        onClick={() => onDelete(task.id)}
        style={{
          background: 'none',
          border: 'none',
          color: C.muted,
          cursor: 'pointer',
          fontSize: 14,
          padding: '0 4px',
          opacity: 0.5,
          flexShrink: 0,
          ...(PAD ? { lineHeight: `${RULE}px` } : {}),
        }}
        onMouseEnter={e => e.target.style.opacity = 1}
        onMouseLeave={e => e.target.style.opacity = 0.5}
        title="Delete task"
      >
        &#10005;
      </button>
    </div>
  );
});

function TasksPanel() {
  const [tasks, setTasks] = useState([]);
  const [filter, setFilter] = useState('open');
  const [tagFilter, setTagFilter] = useState('all');
  const [compactView, setCompactView] = useState(false);
  // "This project": only the tasks of the project selected in the rail. null there means All,
  // which leaves nothing to narrow to, so every task shows. On unless this browser turned it off.
  const [projectOnly, setProjectOnly] = useState(true);
  const [activeProjectId, setActiveProjectId] = useState(null);
  const [projects, setProjects] = useState([]);
  const [tabs, setTabs] = useState([]);           // this window's tabs, and the one that is open
  const [openTabId, setOpenTabId] = useState(null);
  const [now, setNow] = useState(Date.now());
  const [history, setHistory] = useState(null);   // { taskId, session } while a history is up
  const [notice, setNotice] = useState(null);
  const [selectedId, setSelectedId] = useState(null);   // the task a click or the arrow keys are on
  const [lit, setLit] = useState(null);                 // the button on it that Enter presses
  const listRef = useRef(null);
  const clickedAt = useRef(null);
  const nav = useRef({ ids: [], at: 0 });

  useEffect(() => {
    let unsubTasks = null;
    let unsubSettings = null;
    let unsubSessions = null;
    let unsubProjects = null;
    let unsubActiveProject = null;
    let unsubOpenTab = null;
    let refreshTimer = null;
    let sessionsTimer = null;

    // Each task's session states are read by the server as the list goes out, and a session
    // reopening does not re-send the list. So re-read it on a tick, and shortly after this window's
    // tabs change — shortly after, because the close reaches the server after the tab is gone.
    const refresh = () => {
      fetch('/api/tasks').then(r => r.json()).then(data => setTasks(data.tasks || [])).catch(() => {});
      setNow(Date.now());
    };

    function setup() {
      unsubTasks = window.deepsteve.onTasksChanged((newTasks) => {
        setTasks(newTasks || []);
      });

      let lastIds = null;
      unsubSessions = window.deepsteve.onSessionsChanged((list) => {
        setTabs(list || []);
        const ids = (list || []).map(s => s.id).sort().join(',');
        if (lastIds !== null && ids !== lastIds) {
          clearTimeout(sessionsTimer);
          sessionsTimer = setTimeout(refresh, 1000);
        }
        lastIds = ids;
      });
      refreshTimer = setInterval(refresh, REFRESH_MS);
      unsubOpenTab = window.deepsteve.onActiveSessionChanged((id) => setOpenTabId(id || null));

      // The rail's projects, for the toggle's label, and which one is selected.
      if (window.deepsteve.onContextsChanged) {
        unsubProjects = window.deepsteve.onContextsChanged((list) => setProjects(list || []));
      }
      if (window.deepsteve.onActiveContextChanged) {
        unsubActiveProject = window.deepsteve.onActiveContextChanged((id) => setActiveProjectId(id || null));
      }

      // Restore persisted settings
      const settings = window.deepsteve.getSettings();
      if (settings.compactView != null) setCompactView(settings.compactView);
      if (settings.projectOnly != null) setProjectOnly(settings.projectOnly);
      if (settings.statusFilter != null) setFilter(OLD_FILTERS[settings.statusFilter] || settings.statusFilter);
      if (settings.tagFilter != null) setTagFilter(settings.tagFilter);

      // React to settings changes (e.g. toggled from settings panel)
      unsubSettings = window.deepsteve.onSettingsChanged((settings) => {
        if (settings.compactView != null) setCompactView(settings.compactView);
        if (settings.projectOnly != null) setProjectOnly(settings.projectOnly);
        if (settings.statusFilter != null) setFilter(OLD_FILTERS[settings.statusFilter] || settings.statusFilter);
        if (settings.tagFilter != null) setTagFilter(settings.tagFilter);
      });
    }

    // Bridge API is injected by the parent after iframe load event,
    // so it may not be available yet when this effect runs. Poll for it.
    if (window.deepsteve) {
      setup();
    } else {
      let attempts = 0;
      const poll = setInterval(() => {
        if (window.deepsteve) {
          clearInterval(poll);
          setup();
        } else if (++attempts > 100) {
          clearInterval(poll);
        }
      }, 100);
    }

    return () => {
      if (unsubTasks) unsubTasks();
      if (unsubSettings) unsubSettings();
      if (unsubSessions) unsubSessions();
      if (unsubProjects) unsubProjects();
      if (unsubActiveProject) unsubActiveProject();
      if (unsubOpenTab) unsubOpenTab();
      clearInterval(refreshTimer);
      clearTimeout(sessionsTimer);
    };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  // A live session goes to its tab: this window's own tab directly, anything else through the
  // server, which knows which window has it. Any other session shows its history first, and
  // the history offers the reopen.
  const openSession = useCallback(async (task, session) => {
    if (session.state === 'gone') return;
    if (session.state !== 'live') {
      setHistory({ taskId: task.id, session });
      return;
    }
    const ds = window.deepsteve;
    if (ds && (ds.getSessions() || []).some(s => s.id === session.id)) {
      ds.focusSession(session.id);
      return;
    }
    try {
      await openTaskSession(task.id, session.id);
    } catch (e) {
      setNotice(`Could not open "${session.label}": ${e.message}`);
    }
  }, []);

  const closeHistory = useCallback(() => setHistory(null), []);

  const toggleStatus = useCallback(async (id, newStatus) => {
    try {
      await fetch(`/api/tasks/${id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus }),
      });
    } catch (e) {
      console.error('Failed to update task:', e);
    }
  }, []);

  const deleteTask = useCallback(async (id) => {
    try {
      await fetch(`/api/tasks/${id}`, { method: 'DELETE' });
    } catch (e) {
      console.error('Failed to delete task:', e);
    }
  }, []);

  const updateDescription = useCallback(async (id, description) => {
    try {
      await fetch(`/api/tasks/${id}/description`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description }),
      });
    } catch (e) {
      console.error('Failed to update description:', e);
    }
  }, []);

  const handleFilterChange = useCallback((s) => {
    setFilter(s);
    if (window.deepsteve) window.deepsteve.updateSetting('statusFilter', s);
  }, []);

  const handleTagFilterChange = useCallback((t) => {
    setTagFilter(t);
    if (window.deepsteve) window.deepsteve.updateSetting('tagFilter', t);
  }, []);

  const toggleCompactView = useCallback(() => {
    setCompactView(prev => {
      const next = !prev;
      if (window.deepsteve) window.deepsteve.updateSetting('compactView', next);
      return next;
    });
  }, []);

  const toggleProjectOnly = useCallback(() => {
    setProjectOnly(prev => {
      const next = !prev;
      if (window.deepsteve) window.deepsteve.updateSetting('projectOnly', next);
      return next;
    });
  }, []);

  const openAgent = tabs.find(s => s.id === openTabId && s.kind === 'agent') || null;
  // The open tab's own tasks: the ones it is working on as it took them, then the ones it has yet to
  // start, in the order it will.
  const mine = !openTabId ? [] : tasks
    .map(task => ({ task, on: agentsOn(task).find(s => s.id === openTabId) }))
    .filter(t => t.on)
    .sort((a, b) => (b.on.working - a.on.working) || (a.on.order - b.on.order))
    .map(t => t.task);

  // Get unique session tags for filter dropdown
  const tags = [...new Set(tasks.map(t => t.session_tag).filter(Boolean))];

  // A task's project is derived by the server from where its sessions ran (tools.js taskProject),
  // so a task with no session in any project belongs to none and is hidden here.
  const scoped = projectOnly && activeProjectId;
  const activeProject = projects.find(p => p.id === activeProjectId) || null;
  const projectName = activeProject ? activeProject.name : 'this project';
  const inScope = scoped ? tasks.filter(t => t.project && t.project.id === activeProjectId) : tasks;

  // In the server's order, whatever a task's status: one that an agent takes stays where it is.
  let filtered = inScope.filter(t => matchesFilter(t, filter));
  if (tagFilter !== 'all') filtered = filtered.filter(t => t.session_tag === tagFilter);

  // The arrow keys go by what is on screen. A selected task can leave the list (New Chat under
  // "no agent"), and then they carry on from the place it had.
  const ids = filtered.map(t => t.id);
  const found = ids.indexOf(selectedId);
  nav.current = { ids, found, at: found >= 0 ? found : nav.current.at, selectedId, lit, off: !!history };

  const select = useCallback((id) => {
    if (id === nav.current.selectedId) return;
    setSelectedId(id);
    setLit(null);
  }, []);
  const rowOf = (id) => listRef.current && listRef.current.querySelector(`[data-task="${id}"]`);
  // A click on the selected task unselects it.
  const selectClicked = useCallback((id) => {
    const again = id === nav.current.selectedId;
    clickedAt.current = again ? null : { id, top: rowOf(id).getBoundingClientRect().top };
    select(again ? null : id);
    listRef.current.focus({ preventScroll: true });
  }, []);

  // The buttons leave one row and join another, which moves the rows between. Hold a clicked row
  // where it was clicked, then scroll only as far as it takes to see what was selected.
  useLayoutEffect(() => {
    const clicked = clickedAt.current;
    clickedAt.current = null;
    const row = selectedId !== null && rowOf(selectedId);
    if (!row) return;
    const list = listRef.current;
    const held = clicked && clicked.id === selectedId;
    if (held) list.scrollTop += row.getBoundingClientRect().top - clicked.top;
    const box = list.getBoundingClientRect();
    const card = document.querySelector('.this-tab');   // it covers the top of the list
    const top = card ? card.getBoundingClientRect().bottom : box.top;
    const r = ((held && row.querySelector('.split')) || row).getBoundingClientRect();
    if (r.top < top || r.height > box.bottom - top) list.scrollTop += r.top - top;
    else if (r.bottom > box.bottom) list.scrollTop += r.bottom - box.bottom;
  }, [selectedId]);

  // Up and down move between tasks. Left and right move between the buttons of the selected one,
  // none of which starts out lit, and Enter presses the lit one.
  useEffect(() => {
    const onKey = (e) => {
      const { ids, found, at, selectedId, lit, off } = nav.current;
      if (off || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing) return;
      if (e.target.closest && e.target.closest('input:not([type="checkbox"]), select, textarea')) return;
      const row = found >= 0 ? rowOf(selectedId) : null;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!ids.length) return;
        const next = selectedId === null ? at
          : e.key === 'ArrowUp' ? at - 1
            : found >= 0 ? at + 1 : at;
        select(ids[Math.max(0, Math.min(ids.length - 1, next))]);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const acts = row ? [...row.querySelectorAll('[data-act]:enabled')].map(b => b.dataset.act) : [];
        if (!acts.length) return;
        const step = e.key === 'ArrowLeft' ? -1 : 1;
        const i = acts.indexOf(lit);
        setLit(acts[i < 0 ? (step < 0 ? 0 : acts.length - 1) : Math.max(0, Math.min(acts.length - 1, i + step))]);
      } else if (e.key === 'Enter') {
        // A button the mouse left focused takes its own Enter.
        if (!lit || !row || (e.target.closest && e.target.closest('button, a'))) return;
        const button = [...row.querySelectorAll('[data-act]')].find(b => b.dataset.act === lit);
        setLit(null);
        if (button) button.click();
      } else if (e.key === 'Escape') {
        if (lit) setLit(null);
        else if (selectedId !== null) setSelectedId(null);
        else return;
      } else {
        return;
      }
      e.preventDefault();
      if (e.key.startsWith('Arrow')) listRef.current.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const row = (task, extra) => (
    <TaskItem
      key={task.id}
      task={task}
      compact={compactView}
      now={now}
      openTabId={openTabId}
      openAgent={openAgent}
      projects={projects}
      onError={setNotice}
      onToggle={toggleStatus}
      onDelete={deleteTask}
      onDescriptionUpdate={updateDescription}
      onOpenSession={openSession}
      {...extra}
    />
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', ...cssColors }}>
      {/* Header */}
      <div style={{
        padding: '12px 12px 8px',
        borderBottom: `1px solid ${H.divider}`,
        flexShrink: 0,
        ...(PAD ? { background: '#141414', boxShadow: '0 2px 4px rgba(0,0,0,0.3)', position: 'relative', zIndex: 1 } : {}),
      }}>
        <div style={{ fontSize: 14, fontWeight: 600, color: H.strong, marginBottom: 8, display: 'flex', alignItems: 'center' }}>
          <span style={PAD ? { letterSpacing: '0.18em', textTransform: 'uppercase', fontFamily: '"Avenir Next Condensed", "Arial Narrow", sans-serif' } : undefined}>
            Tasks
            {/* Pending plus in-progress, so "open" — list_tasks' word for the same set. Labelled
                "pending", it disagreed with the pending chip whenever a task was in progress. */}
            {inScope.length > 0 && (
              <span style={{ fontSize: 12, color: H.muted, fontWeight: 400, marginLeft: 6, letterSpacing: 'normal', textTransform: 'none' }}>
                {inScope.filter(t => t.status !== 'done').length} open
              </span>
            )}
          </span>
          <button
            type="button"
            onClick={toggleProjectOnly}
            title={!projectOnly
              ? `Showing every project's tasks. Click to show only the tasks in ${activeProjectId ? projectName : 'the project selected in the rail'}.`
              : scoped
                ? `Showing only the tasks in ${projectName}. Click to show every project's.`
                : 'No project is selected in the rail, so every task shows. Select one to narrow the list.'}
            style={{
              ...chipButtonStyle,
              background: H.chip,
              color: H.muted,
              border: `1px solid ${H.border}`,
              marginLeft: 'auto',
              whiteSpace: 'nowrap',
              fontWeight: 400,
              ...(projectOnly ? {
                background: scoped ? H.accent : H.accentSoft,
                color: scoped ? H.onAccent : H.accent,
                border: `1px solid ${H.accentEdge}`,
              } : {}),
            }}
          >
            {projectOnly ? 'This project' : 'All projects'}
          </button>
          <button
            onClick={toggleCompactView}
            style={{
              marginLeft: 6,
              background: 'none',
              border: 'none',
              color: compactView ? H.accent : H.muted,
              cursor: 'pointer',
              fontSize: 14,
              padding: '0 2px',
              lineHeight: 1,
            }}
            title={compactView ? 'Expand view' : 'Compact view'}
          >
            &#9776;
          </button>
        </div>

        {/* Status filter */}
        <div style={{ display: 'flex', gap: 2, marginBottom: tags.length > 0 ? 6 : 0 }}>
          {FILTERS.map(([s, label]) => (
            <button
              key={s}
              onClick={() => handleFilterChange(s)}
              style={{
                padding: '3px 8px',
                fontSize: 11,
                border: 'none',
                borderRadius: 4,
                cursor: 'pointer',
                background: filter === s ? H.accent : H.chip,
                color: filter === s ? H.onAccent : H.muted,
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Session tag filter */}
        {tags.length > 0 && (
          <select
            value={tagFilter}
            onChange={e => handleTagFilterChange(e.target.value)}
            style={{
              width: '100%',
              padding: '4px 8px',
              fontSize: 11,
              background: H.field,
              border: `1px solid ${H.border}`,
              borderRadius: 4,
              color: H.text,
              cursor: 'pointer',
            }}
          >
            <option value="all">All sessions</option>
            {tags.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        )}
      </div>

      {notice && (
        <div style={{ padding: '6px 12px', fontSize: 11, color: C.danger, borderBottom: `1px solid ${C.divider}`, flexShrink: 0 }}>
          {notice}
        </div>
      )}

      {/* Outside the list's own scroller, so it comes and goes with the tab and the list stays put. */}
      {mine.length > 0 && (
        <div className="this-tab">
          <h2>{mine.length > 1 ? `This tab's ${mine.length} tasks` : "This tab's task"}</h2>
          {mine.map(task => row(task, { pinned: true }))}
        </div>
      )}

      {/* Task list */}
      <div ref={listRef} className="task-list" tabIndex={0} aria-label="Tasks" onClick={(e) => { if (e.target === e.currentTarget) select(null); }} style={{ flex: 1, overflowY: 'auto', ...(PAD ? PAPER_STYLE : {}) }}>
        {filtered.length === 0 ? (
          <div style={{
            padding: 24,
            textAlign: 'center',
            color: C.muted,
            fontSize: 13,
          }}>
            {tasks.length === 0
              ? 'No tasks yet. Claude sessions can create tasks via MCP tools.'
              : scoped && inScope.length === 0
                ? `No tasks in ${projectName}.`
                : 'No tasks match the current filter.'}
          </div>
        ) : (
          filtered.map(task => row(task, {
            onSelect: selectClicked,
            selected: task.id === selectedId,
            lit: task.id === selectedId ? lit : null,
          }))
        )}
      </div>

      {history && (
        <HistoryView
          key={history.session.id}
          taskId={history.taskId}
          session={history.session}
          now={now}
          onClose={closeHistory}
        />
      )}
    </div>
  );
}

const root = ReactDOM.createRoot(document.getElementById('tasks-root'));
root.render(<TasksPanel />);
