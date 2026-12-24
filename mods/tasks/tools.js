const fs = require('fs');
const path = require('path');
const { stateDir, spawnCwdProblem } = require('../../paths');
const { callerShellId, getContexts, pathInside } = require('../../project-scope');
const { z } = require('zod');

const TASKS_FILE = path.join(stateDir(), 'tasks.json');
let tasks = [];
let nextId = 1;

// The daemon's initMCP context. init() and registerRoutes() are handed the same object, and the
// session references below need it from both.
let ctx = null;

// Load existing tasks
try {
  if (fs.existsSync(TASKS_FILE)) {
    tasks = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8'));
    if (tasks.length > 0) {
      nextId = Math.max(...tasks.map(t => t.id)) + 1;
    }
  }
} catch {}

function saveTasks() {
  try {
    fs.mkdirSync(path.dirname(TASKS_FILE), { recursive: true });
    fs.writeFileSync(TASKS_FILE, JSON.stringify(tasks, null, 2));
  } catch {}
}

// ── Session references (#719) ────────────────────────────────────────────────
//
// A task stores `sessions: [{ id, name }]`: the deepsteve shell id, which survives a close and a
// reopen, and the name the session had when it was attached. The stored name is shown only once
// the session record itself is gone, so a purged badge still says what it was.
//
// Whether a session is live, closed or gone is the daemon's state, not the task's. It is read as
// the task list goes out (describeSession) and never written back, because a stored copy would go
// stale the moment a tab closed.

/** A task's stored references. Tasks written before #719 have none. */
function sessionRefs(task) {
  return Array.isArray(task.sessions) ? task.sessions : [];
}

/** The daemon's record for a session id, live or tombstoned, or null. */
function sessionEntry(id) {
  if (!id || !ctx) return null;
  return ctx.shells.get(id) || (ctx.getSavedSession ? ctx.getSavedSession(id) : null) || null;
}

/** Attach a session to a task (#719), once, under the name it has now. The caller saves. */
function attachSession(task, sessionId, name) {
  if (sessionRefs(task).some(r => r.id === sessionId)) return false;
  task.sessions = [...sessionRefs(task), { id: sessionId, name: name || null }];
  return true;
}

// ── A task's status ──────────────────────────────────────────────────────────
//
// pending -> in-progress -> done. A task is in progress while a session is working on it, which is
// the session's own record (`entry.tasks`, below), so it is read off the sessions as the list goes
// out and not stored: a session that closes puts its tasks back to pending with no write, and
// reopening it picks them up again. Only 'done', and an 'in-progress' that
// somebody set by hand with no session on it, are stored.

/** A session's task references, in the order it took them. A record saved before a session could
 *  have several has one, in `task`. */
const heldTasks = (entry) => (entry && (entry.tasks || (entry.task ? [entry.task] : []))) || [];

/** Is this task on this session's record? A closed session has none, until it is reopened. */
const holdsTask = (entry, task) => !!(entry && !entry.closed && heldTasks(entry).some(r => r.id === task.id));

/** The attached sessions working on a task now. Nobody is working on a finished one. */
function workers(task) {
  return task.status === 'done' ? [] : sessionRefs(task).filter(r => holdsTask(sessionEntry(r.id), task));
}

function statusOf(task) {
  return task.status === 'pending' && workers(task).length ? 'in-progress' : task.status;
}

/** Tasks the user handed to a busy session, which it is given when its turn ends. In memory, like
 *  the prompt queue they wait in: they go with the session. */
const isQueued = (entry, taskId) => !!(entry && (entry.queuedTasks || []).includes(taskId));
function unqueue(entry, taskId) {
  if (isQueued(entry, taskId)) entry.queuedTasks = entry.queuedTasks.filter(id => id !== taskId);
}

/** Take a session off a task: not waiting to start it, and not working on it. */
function releaseSession(sessionId, task) {
  const entry = sessionEntry(sessionId);
  unqueue(entry, task.id);
  if (!holdsTask(entry, task)) return false;
  entry.tasks = heldTasks(entry).filter(r => r.id !== task.id);
  return true;
}

/**
 * Set a task's status outright. 'pending' means nobody is working on it, so it takes every session
 * off. 'done' leaves them on it, so a finished session still says what it finished, but nobody is
 * given it any more.
 */
function setTaskStatus(task, status) {
  task.status = status;
  const cleared = [];
  for (const { id } of sessionRefs(task)) {
    if (status === 'done') unqueue(sessionEntry(id), task.id);
    if (status === 'pending' && releaseSession(id, task)) cleared.push(id);
  }
  if (cleared.length && typeof ctx.saveState === 'function') ctx.saveState();
  saveTasks();
  broadcastTasks(cleared);
}

/**
 * One stored reference -> what the panel draws: { id, label, state, closedAt, working, queued, order }.
 *
 * state is 'live' (a running shell), 'closed' (a tombstone, reopenable with --resume), 'saved'
 * (a record that is neither running nor closed — restorable all the same) or 'gone' (the
 * retention sweep purged the tombstone, and there is nothing left to reopen).
 *
 * working: this session is on the task now. queued: it has been given the task and starts it when
 * its turn ends. order: the task's place among the ones it is working on, or among the ones it has
 * been given, first is 0.
 */
function describeSession(ref, task) {
  const live = ctx ? ctx.shells.get(ref.id) : null;
  const saved = live ? null : sessionEntry(ref.id);
  const entry = live || saved;
  const label = (entry && entry.name) || ref.name || (entry && entry.cwd ? path.basename(entry.cwd) : '') || ref.id;
  const working = task.status !== 'done' && holdsTask(entry, task);
  const queued = isQueued(live, task.id);
  const order = working ? openHeld(entry).findIndex(r => r.id === task.id)
    : queued ? live.queuedTasks.indexOf(task.id) : null;
  if (live) return { id: ref.id, label, state: 'live', closedAt: null, working, queued, order };
  if (saved) {
    return {
      id: ref.id, label,
      state: saved.closed ? 'closed' : 'saved',
      closedAt: saved.closed ? (saved.closedAt || saved.lastActivity || null) : null,
      working, queued: false, order,
    };
  }
  return { id: ref.id, label, state: 'gone', closedAt: null, working: false, queued: false, order: null };
}

// ── The tasks a session is working on ────────────────────────────────────────
//
// The other direction from the references above. A session that says which tasks it is working on
// (work_on_task, or being given one by the user in Tasks) keeps them on its own shell entry, next
// to its id: `entry.tasks = [{ id, title }]`, which state.json carries through a restart, a close
// and a restore (server.js, restoreTaskRefs). So they are part of the session's own context — what
// get_session_info tells it, what list_sessions tells other sessions, what its overview tile shows.
//
// A task comes off when the session gives it back, or the user frees it. A finished one stays until
// the session takes another, so a tab that is done still says what it did.
//
// Only the id is the reference. A task's title and status are read from the task as they go out
// (sessionTask), the way a session's state is read for a task above; the stored title is shown only
// once the task itself has been deleted.

/** The references whose task is still there to work on. */
const openHeld = (entry) => heldTasks(entry).filter(r => tasks.some(t => t.id === r.id && t.status !== 'done'));

function readTaskRef(ref) {
  const t = tasks.find(x => x.id === ref.id);
  if (!t) return { id: ref.id, title: ref.title || null, status: 'deleted', description: '' };
  return { id: t.id, title: t.title, status: statusOf(t), description: t.description || '' };
}

/** `[{ id, title, status, description }]`: every open task a session entry is working on. */
const sessionTasks = (entry) => openHeld(entry).map(readTaskRef);

/**
 * The one to show where there is room for one: the open task it took last, else the last it
 * finished, or null. `more` is how many other open ones it has.
 */
function sessionTask(entry) {
  const open = openHeld(entry);
  const ref = open.at(-1) || heldTasks(entry).at(-1);
  return ref ? { ...readTaskRef(ref), more: Math.max(0, open.length - 1) } : null;
}

/** Tell every window what the live sessions that have tasks are working on now (and `also`). */
function pingSessionTasks(also = []) {
  if (!ctx || !ctx.shells) return;
  const out = {};
  for (const id of also) out[id] = null;
  for (const [id, entry] of ctx.shells) {
    const t = sessionTask(entry);
    if (t) out[id] = { id: t.id, title: t.title, status: t.status, more: t.more };
  }
  if (!Object.keys(out).length) return;
  const msg = { type: 'session-tasks', tasks: out };
  try { ctx.broadcast(msg); } catch {}
  const data = JSON.stringify(msg);
  for (const client of ctx.reloadClients || []) {
    if (client.readyState === 1) client.send(data);
  }
}

/**
 * Add a task to the ones a live session is working on, or take it off all of them (`task` null).
 * Attaches the session to the task as well (the #719 reference, so the panel badges it), which is
 * what puts the task in progress. A stored 'in-progress' is dropped, because the session says it now
 * and it has to end with it.
 */
function setSessionTask(sessionId, task) {
  const entry = ctx && ctx.shells.get(sessionId);
  if (!entry) return false;
  // Finished ones go as a new one is taken; one it already has keeps its place.
  const open = openHeld(entry);
  entry.tasks = !task ? [] : open.some(r => r.id === task.id) ? open : [...open, { id: task.id, title: task.title }];
  if (task) {
    unqueue(entry, task.id);
    attachSession(task, sessionId, entry.name);
    if (task.status === 'in-progress') task.status = 'pending';
    saveTasks();
  }
  if (typeof ctx.saveState === 'function') ctx.saveState();
  broadcastTasks([sessionId]);
  return true;
}

/** An agent the user can hand a task to. In a plain shell its text would run as commands. */
const isAgent = (entry) => !!entry && !entry.killed && entry.agentType !== 'terminal' && entry.agentType !== 'tmux-attach';

/**
 * What an agent is told when the user gives it a task. The text may have come from anywhere, and a
 * control character is a key in a terminal, so only line breaks and tabs are kept.
 */
function taskPrompt(task) {
  return [
    `Work on task #${task.id} from the Deep Steve task list: ${task.title}`,
    task.description,
    `When it is finished, mark it done with the complete_task tool (id ${task.id}). If you don't have that tool, say that it is finished.`,
  ].filter(Boolean).join('\n\n').replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '');
}

/**
 * The registered project a directory sits in: the first whose dirs contain it. { id, name, dir }
 * or null. The one rule for both sides of list_tasks' scoping — a task's project and the caller's.
 */
function projectForCwd(cwd) {
  if (!cwd) return null;
  for (const c of getContexts(ctx)) {
    const dir = (c.dirs || []).find(d => pathInside(cwd, d, ctx));
    if (dir) return { id: c.id, name: c.name, dir };
  }
  return null;
}

/**
 * The project a task belongs to, derived from where its sessions ran: the first session whose cwd
 * sits inside a registered project's directory. { id, name, dir } or null. Derived rather than
 * stored for the same reason as a session's state — a project can be renamed or archived.
 */
function taskProject(task) {
  for (const ref of sessionRefs(task)) {
    const entry = sessionEntry(ref.id);
    const project = projectForCwd(entry && entry.cwd);
    if (project) return project;
  }
  return null;
}

/** Not done. The rail badge counts these, and they are what list_tasks lists by default. */
const isOpen = (t) => t.status !== 'done';

/** The task list as it goes over the wire: each reference decorated with its session's state. */
function wireTasks() {
  return tasks.map(t => ({ ...t, status: statusOf(t), sessions: sessionRefs(t).map(r => describeSession(r, t)), project: taskProject(t) }));
}

/** Every directory of every registered project — the only places the Tasks app starts a session. */
function projectDirs() {
  const contexts = ctx && ctx.getContexts ? ctx.getContexts() : [];
  return (Array.isArray(contexts) ? contexts : []).flatMap(c => c.dirs || []);
}

// The screen preview's row cap. A session is spawned 40 rows tall, and the preview never needs its
// scrollback.
const SCREEN_ROWS_MAX = 60;

/**
 * Every change to the task list ends here. A rename, a status change or a delete also changes
 * what the sessions working on that task show, so they are pinged too; `cleared` names sessions
 * that just stopped working on one.
 */
function broadcastTasks(cleared = []) {
  if (ctx) ctx.broadcast({ type: 'tasks', tasks: wireTasks() });
  pingSessionTasks(cleared);
}

/** A windowId only if that window is connected now — otherwise the open would reach nobody. */
function connectedWindow(windowId) {
  if (!windowId || !ctx || !ctx.reloadClients) return null;
  for (const client of ctx.reloadClients) {
    if (client.readyState === 1 && client.windowId === windowId) return windowId;
  }
  return null;
}

// list_tasks' `status` values, as the word the header and the footer use. `open` is pending plus
// in-progress; `all` adds done.
const STATUS_WORDS = { open: 'open', pending: 'pending', 'in-progress': 'in-progress', done: 'done', all: '' };

function statusMatches(task, status) {
  if (status === 'all') return true;
  if (status === 'open') return isOpen(task);
  return statusOf(task) === status;
}

/** `withProject` adds each task's project, for a listing that spans projects. */
function formatTaskList(filtered, { withProject = false } = {}) {
  if (filtered.length === 0) return 'No tasks found.';
  return filtered.map(t => {
    const status = { done: '[x]', 'in-progress': '[~]' }[statusOf(t)] || '[ ]';
    const priority = t.priority ? ` (${t.priority})` : '';
    const tag = t.session_tag ? ` [${t.session_tag}]` : '';
    const desc = t.description ? `\n    ${t.description}` : '';
    const refs = sessionRefs(t).map(r => describeSession(r, t));
    const sessions = refs.length
      ? `\n    sessions: ${refs.map(r => `${r.label} (${r.id}, ${r.state}${r.working ? ', working on it' : ''})`).join(', ')}`
      : '';
    const project = withProject ? `\n    project: ${(taskProject(t) || { name: 'none' }).name}` : '';
    return `${status} #${t.id}: ${t.title}${priority}${tag}${desc}${sessions}${project}`;
  }).join('\n');
}

/**
 * Initialize task tools. Returns tool definitions keyed by name.
 * Each tool has: { description, schema (Zod raw shape), handler }
 */
function init(context) {
  ctx = context;

  // A session that closes is off its task, and the panel greys out a task by who has it. Sent once
  // the close is over: the entry is still on the live map while this fires.
  if (context.sessionLog) {
    context.sessionLog.on('tombstoned', (id) => {
      if (!tasks.some(t => t.status !== 'done' && sessionRefs(t).some(r => r.id === id))) return;
      setImmediate(() => broadcastTasks());
    });
  }

  return {
    add_task: {
      description: 'Add a task to the user\'s task list, for them to do or to give to an agent. The calling session is attached to the task automatically, so the user can get back to this conversation from the task later.',
      schema: {
        title: z.string().describe('Short title of the task'),
        description: z.string().optional().describe('Detailed description'),
        priority: z.enum(['low', 'medium', 'high']).optional().describe('Priority level'),
        session_tag: z.string().optional().describe('Tag to identify which session created this task'),
      },
      handler: async ({ title, description, priority, session_tag }, extra) => {
        // The session that creates a task is its first reference (#719).
        const callerId = callerShellId(extra);
        const caller = callerId ? ctx.shells.get(callerId) : null;
        const task = {
          id: nextId++,
          title,
          description: description || '',
          priority: priority || 'medium',
          status: 'pending',
          session_tag: session_tag || '',
          sessions: caller ? [{ id: callerId, name: caller.name || null }] : [],
          created: Date.now(),
        };
        tasks.push(task);
        saveTasks();
        broadcastTasks();
        return { content: [{ type: 'text', text: `Task #${task.id} created: "${task.title}"` }] };
      },
    },

    update_task: {
      description: 'Update an existing task',
      schema: {
        id: z.number().describe('Task ID to update'),
        title: z.string().optional().describe('New title'),
        description: z.string().optional().describe('New description'),
        status: z.enum(['pending', 'in-progress', 'done']).optional().describe('New status. in-progress means this session is working on the task, the same as work_on_task; pending means nobody is'),
        priority: z.enum(['low', 'medium', 'high']).optional().describe('New priority'),
      },
      handler: async ({ id, title, description, status, priority }, extra) => {
        const task = tasks.find(t => t.id === id);
        if (!task) return { content: [{ type: 'text', text: `Task #${id} not found.` }] };

        if (title !== undefined) task.title = title;
        if (description !== undefined) task.description = description;
        if (priority !== undefined) task.priority = priority;
        const callerId = callerShellId(extra);
        if (status === 'in-progress' && callerId && ctx.shells.get(callerId)) {
          // A session that starts a task is the one working on it, unless another already is.
          if (task.status === 'done') task.status = 'pending';
          if (!workers(task).length) setSessionTask(callerId, task);
        } else if (status !== undefined) {
          setTaskStatus(task, status);
        }
        saveTasks();
        broadcastTasks();
        return { content: [{ type: 'text', text: `Task #${id} updated.` }] };
      },
    },

    complete_task: {
      description: 'Mark a task as done',
      schema: {
        id: z.number().describe('Task ID to complete'),
      },
      handler: async ({ id }) => {
        const task = tasks.find(t => t.id === id);
        if (!task) return { content: [{ type: 'text', text: `Task #${id} not found.` }] };

        setTaskStatus(task, 'done');
        return { content: [{ type: 'text', text: `Task #${id} marked as done.` }] };
      },
    },

    work_on_task: {
      description: 'Take a task: say that this session is working on it, by its id from list_tasks. Call it when you start on a task from the list, whether you picked it or the user asked for it. It is kept on this session\'s own record, next to its id, so it becomes part of this session\'s Deep Steve context: get_session_info returns it in `tasks`, other sessions see it on your row in list_sessions, and the user sees it in the Tasks panel and on this tab\'s overview tile (⌘O). The task is in-progress for as long as a session is working on it, and nobody else will start it. A session can have several: each call adds one. Call complete_task on each as it is done. To give one back unfinished, set it to pending with update_task; pass id null to give them all back.',
      schema: {
        id: z.number().int().nullable().describe('The task id, or null to give back every task this session has'),
      },
      handler: async ({ id }, extra) => {
        const callerId = callerShellId(extra);
        if (!callerId || !ctx.shells.get(callerId)) {
          return { content: [{ type: 'text', text: 'Only a Deep Steve session can work on a task, and this call did not come from one.' }] };
        }
        if (id == null) {
          setSessionTask(callerId, null);
          return { content: [{ type: 'text', text: 'This session is not working on a task now.' }] };
        }
        const task = tasks.find(t => t.id === id);
        if (!task) return { content: [{ type: 'text', text: `Task #${id} not found.` }] };
        setSessionTask(callerId, task);
        const others = workers(task).filter(r => r.id !== callerId).map(r => `${describeSession(r, task).label} (${r.id})`);
        const also = others.length ? ` Also working on it: ${others.join(', ')}.` : '';
        const rest = sessionTasks(ctx.shells.get(callerId)).filter(t => t.id !== task.id).map(t => `#${t.id} "${t.title}"`);
        const has = rest.length ? ` This session also still has ${rest.join(', ')}: finish each with complete_task, or give it back by setting it to pending with update_task.` : '';
        const desc = task.description ? `\n\n${task.description}` : '';
        return { content: [{ type: 'text', text: `This session is working on task #${task.id}: "${task.title}" (${statusOf(task)}).${also}${has}${desc}` }] };
      },
    },

    list_tasks: {
      description: 'List tasks. By default lists only the OPEN tasks (pending and in-progress) of YOUR project — the registered Deep Steve project your working directory sits in, the same list the Tasks panel\'s "This project" toggle shows. A task belongs to a project through the sessions attached to it, so a task the human wrote in the Tasks app with no session attached has no project and is listed only with scope "all". Pass status "done" or "all" to include finished tasks, and scope "all" for every project. A caller outside every registered project gets every project\'s tasks, and the result says so.',
      schema: {
        status: z.enum(['open', 'pending', 'in-progress', 'done', 'all']).optional().describe('open (default: pending + in-progress), pending, in-progress, done, or all'),
        scope: z.enum(['project', 'all']).optional().describe('project (default: the calling session\'s project) or all'),
        session_tag: z.string().optional().describe('Filter by session tag'),
      },
      handler: async ({ status, scope, session_tag }, extra) => {
        const effStatus = status || 'open';
        const callerId = callerShellId(extra);
        const caller = callerId ? ctx.shells.get(callerId) : null;
        // The caller's project is derived exactly as a task's is, so "in my project" means what the
        // panel's toggle means. No project means the unscoped list, said out loud below.
        const project = scope === 'all' ? null : projectForCwd(caller && caller.cwd);

        let matching = tasks.filter(t => statusMatches(t, effStatus));
        if (session_tag) matching = matching.filter(t => t.session_tag === session_tag);
        const listed = project
          ? matching.filter(t => { const p = taskProject(t); return !!p && p.id === project.id; })
          : matching;

        const word = STATUS_WORDS[effStatus];
        const what = word ? `${word[0].toUpperCase()}${word.slice(1)} tasks` : 'Tasks';
        const tagged = session_tag ? ` tagged "${session_tag}"` : '';
        const where = project ? `in ${project.name}` : 'in every project';
        const lines = [];
        if (!project && scope !== 'all') {
          lines.push(caller
            ? 'This session is not in a registered project, so this lists every project\'s tasks.'
            : 'The caller is not a Deep Steve session, so this lists every project\'s tasks.');
        }
        lines.push(`${what}${tagged} ${where} (${listed.length}):`, '', formatTaskList(listed, { withProject: !project }));
        // What the scope hid, so an empty list cannot read as "there are no tasks".
        const hidden = matching.length - listed.length;
        if (hidden > 0) {
          const one = hidden === 1;
          lines.push('', `${hidden} more ${word ? `${word} ` : ''}task${one ? ' is' : 's are'} in another project or in none — scope: "all" lists ${one ? 'it' : 'them'}.`);
        }
        // Said here, where an agent is choosing one, rather than in every session's instructions.
        if (caller && listed.some(t => statusOf(t) === 'pending')) {
          lines.push('', 'To take a task, call work_on_task with its id, and complete_task when it is done.');
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      },
    },
  };
}

/**
 * Register REST endpoints for the browser panel.
 */
function registerRoutes(app, context) {
  ctx = context;

  app.get('/api/tasks', (req, res) => {
    res.json({ tasks: wireTasks() });
  });

  // The Tasks app's rail badge: how many tasks are not done. Polled every 5s by every window, so it
  // reads the in-memory list and nothing else.
  app.get('/api/tasks/count', (req, res) => {
    res.json({ count: tasks.filter(isOpen).length });
  });

  // A task the human writes in the Tasks app. add_task is the agents' door; this is the human's, so
  // it attaches no session.
  app.post('/api/tasks', (req, res) => {
    const body = req.body || {};
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) return res.status(400).json({ error: 'A task needs a title' });
    const priority = ['low', 'medium', 'high'].includes(body.priority) ? body.priority : 'medium';
    const task = {
      id: nextId++,
      title: title.slice(0, 500),
      description: typeof body.description === 'string' ? body.description : '',
      priority,
      status: 'pending',
      session_tag: '',
      sessions: [],
      created: Date.now(),
    };
    tasks.push(task);
    saveTasks();
    broadcastTasks();
    res.json({ task });
  });

  app.post('/api/tasks/:id/status', (req, res) => {
    const id = parseInt(req.params.id);
    const { status } = req.body;
    const task = tasks.find(t => t.id === id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!['pending', 'in-progress', 'done'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    setTaskStatus(task, status);
    res.json({ task });
  });

  app.post('/api/tasks/:id/description', (req, res) => {
    const id = parseInt(req.params.id);
    const { description } = req.body;
    const task = tasks.find(t => t.id === id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (typeof description !== 'string') {
      return res.status(400).json({ error: 'Invalid description' });
    }
    task.description = description;
    saveTasks();
    broadcastTasks();
    res.json({ task });
  });

  app.delete('/api/tasks/:id', (req, res) => {
    const id = parseInt(req.params.id);
    const idx = tasks.findIndex(t => t.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Task not found' });
    for (const ref of sessionRefs(tasks[idx])) unqueue(sessionEntry(ref.id), id);
    tasks.splice(idx, 1);
    saveTasks();
    broadcastTasks();
    res.json({ deleted: id });
  });

  // Attach a session from the panel's picker (#719). Only one the daemon has a record of, live or
  // tombstoned: an id that names nothing would be a "gone" badge from the moment it was added.
  app.post('/api/tasks/:id/sessions', (req, res) => {
    const id = parseInt(req.params.id);
    const task = tasks.find(t => t.id === id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const sessionId = req.body && typeof req.body.sessionId === 'string' ? req.body.sessionId : '';
    const entry = sessionEntry(sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });
    if (attachSession(task, sessionId, entry.name)) {
      saveTasks();
      broadcastTasks();
    }
    res.json({ task });
  });

  app.delete('/api/tasks/:id/sessions/:sessionId', (req, res) => {
    const id = parseInt(req.params.id);
    const task = tasks.find(t => t.id === id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const kept = sessionRefs(task).filter(s => s.id !== req.params.sessionId);
    if (kept.length !== sessionRefs(task).length) {
      // Off the task altogether: a session waiting to start it no longer will.
      const cleared = releaseSession(req.params.sessionId, task) ? [req.params.sessionId] : [];
      if (cleared.length && typeof ctx.saveState === 'function') ctx.saveState();
      task.sessions = kept;
      saveTasks();
      broadcastTasks(cleared);
    }
    res.json({ task });
  });

  // Go to one of a task's sessions (#719): bring its tab forward if it is running, reopen it with
  // --resume if it is closed. These are the two pushes Inbox's Discuss sends (discussItem in
  // mods/inbox/tools.js), and app.js's open-session handler does the rest. Live or closed is
  // decided HERE, at click time, so a badge drawn before its session closed still does the right
  // thing. Scoped to a session this task references, so the route is not a door to any session.
  app.post('/api/tasks/:id/sessions/:sessionId/open', (req, res) => {
    const id = parseInt(req.params.id);
    const task = tasks.find(t => t.id === id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const sessionId = req.params.sessionId;
    if (!sessionRefs(task).some(s => s.id === sessionId)) {
      return res.status(404).json({ error: 'Session is not attached to this task' });
    }
    const clickedWindow = connectedWindow(req.body && req.body.windowId);

    const live = ctx.shells.get(sessionId);
    if (live) {
      // The window that already has the tab, if it is connected; the one that clicked otherwise.
      const target = connectedWindow(live.windowId) || clickedWindow;
      const tabDelivery = ctx.deliverToWindow({
        type: 'open-session', id: sessionId, cwd: live.cwd, name: live.name, windowId: target, repair: true, focus: true,
      }, target, { openBrowser: true });
      ctx.log(`[tasks] task #${id} -> focus ${sessionId} (${tabDelivery})`);
      return res.json({ opened: 'focused', tabDelivery });
    }

    const saved = ctx.getSavedSession ? ctx.getSavedSession(sessionId) : null;
    if (!saved) {
      return res.status(410).json({
        error: 'gone',
        message: 'This session was removed by the closed-session retention sweep and cannot be reopened.',
      });
    }
    const problem = saved.cwd
      ? spawnCwdProblem(saved.cwd)
      : { code: 'cwd-missing', message: 'This session has no working directory to reopen in.' };
    if (problem) return res.status(409).json({ error: problem.code, message: problem.message });

    const tabDelivery = ctx.deliverToWindow({
      type: 'open-session', id: sessionId, cwd: saved.cwd, name: saved.name, windowId: clickedWindow, restore: true,
    }, clickedWindow, { openBrowser: true });
    ctx.log(`[tasks] task #${id} -> restore ${sessionId} (${tabDelivery})`);
    res.json({ opened: 'restored', tabDelivery });
  });

  // The Tasks app's terminal preview: the bottom of a live session's screen, as plain text. Scoped
  // like the open route, so it is not a way to read any session's screen. linesSync, not the
  // awaited read, because this is polled every second and a chatty session must not stall it.
  app.get('/api/tasks/:id/sessions/:sessionId/screen', (req, res) => {
    const id = parseInt(req.params.id);
    const task = tasks.find(t => t.id === id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const sessionId = req.params.sessionId;
    if (!sessionRefs(task).some(s => s.id === sessionId)) {
      return res.status(404).json({ error: 'Session is not attached to this task' });
    }
    const entry = ctx.shells.get(sessionId);
    if (!entry) return res.status(409).json({ error: 'not-live' });
    const n = Math.max(1, Math.min(SCREEN_ROWS_MAX, Number(req.query.lines) || 40));
    let lines = [];
    try {
      const scr = entry.terminalScreen;
      if (scr && typeof scr.linesSync === 'function') lines = scr.linesSync(n) || [];
    } catch {}
    const state = ctx.sessionInputState ? ctx.sessionInputState(entry) : null;
    res.json({ lines, state });
  });

  // Give a task to an agent that is already open: the user's "Start" button. It is typed into
  // that agent's composer once its turn ends, and the task is the one it is working on from that
  // moment; until then the session is attached and marked queued. It types into any tab, so it is
  // for a person only: an agent doing that needs meta_type's consent.
  app.post('/api/tasks/:id/work', context.personOnly, (req, res) => {
    const id = parseInt(req.params.id);
    const task = tasks.find(t => t.id === id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (task.status === 'done') return res.status(409).json({ error: 'task-done', message: 'This task is already done.' });
    const sessionId = req.body && typeof req.body.sessionId === 'string' ? req.body.sessionId : '';
    const entry = ctx.shells.get(sessionId);
    // Not defensive: deliverPromptWhenReady is a silent no-op on a missing shell.
    if (!entry || entry.killed) return res.status(409).json({ error: 'session-gone', message: 'That session has closed.' });
    if (!isAgent(entry)) return res.status(409).json({ error: 'not-an-agent', message: 'The open tab is a terminal, not an agent.' });
    if (!holdsTask(entry, task) && !isQueued(entry, id)) {
      entry.queuedTasks = [...(entry.queuedTasks || []), id];
      if (attachSession(task, sessionId, entry.name)) saveTasks();
      broadcastTasks();
      ctx.deliverPromptWhenReady(sessionId, taskPrompt(task), {
        source: 'tasks',
        midTurn: true,
        afterTurn: true,
        // Finished, deleted or detached while it waited: nothing to start.
        skipIf: (sid) => !isQueued(ctx.shells.get(sid), id),
        skipReason: `task #${id} was finished, deleted or detached before this session could start it`,
        onDeliver: (sid) => setSessionTask(sid, task),
      });
      ctx.log(`[tasks] task #${id} -> given to ${sessionId}`);
    }
    res.json({ id: sessionId });
  });

  // Start a new agent session on a task, in one of a registered project's directories, and attach
  // it (#719's reference, so it gets a badge and survives a close like any other). The spawn is
  // server-side because the browser's createSession cannot hand back the id the task needs.
  app.post('/api/tasks/:id/start', (req, res) => {
    const id = parseInt(req.params.id);
    const task = tasks.find(t => t.id === id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const cwd = req.body && typeof req.body.cwd === 'string' ? req.body.cwd : '';
    if (!projectDirs().includes(cwd)) {
      return res.status(400).json({ error: 'not-a-project', message: 'Tasks start sessions only in a registered project\'s directory.' });
    }
    if (typeof ctx.spawnAgentSession !== 'function') {
      return res.status(501).json({ error: 'This daemon cannot start sessions for Tasks' });
    }
    const name = task.title.length > 40 ? task.title.slice(0, 39) + '…' : task.title;
    const result = ctx.spawnAgentSession({
      cwd,
      agentType: (ctx.settings && ctx.settings.defaultAgent) || 'claude',
      name,
      prompt: taskPrompt(task),
      windowId: connectedWindow(req.body && req.body.windowId),
      background: !!req.body.background,
      source: `tasks #${id}`,
    });
    if (!result || result.error) {
      const err = result && result.error;
      return res.status(409).json({ error: (err && err.code) || 'spawn-failed', message: (err && err.message) || 'The session did not start' });
    }
    attachSession(task, result.id, name);
    saveTasks();
    // Started for this task, so it is a task the session is working on (setSessionTask saves
    // and broadcasts).
    if (!setSessionTask(result.id, task)) broadcastTasks();
    ctx.log(`[tasks] task #${id} -> started ${result.id} in ${cwd}`);
    res.json({ id: result.id, tabDelivery: result.tabDelivery });
  });
}

// These two are not test-only: sessionFacts() in mods/project-mods reads them, which is how
// get_session_info, list_sessions and the overview tiles learn a session's tasks.
module.exports = { init, registerRoutes, sessionTask, sessionTasks };
