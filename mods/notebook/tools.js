// Notebook: one route, a session's transcript as notebook rounds (see rounds.js).
//
// No MCP tools. The agent is not asked to do anything differently; the page reads what it
// already writes. Answering a dialog and sending a message go through the Inbox's routes,
// which own the delicate parts (dialog detection, verified cursor moves, the prompt FIFO),
// and mod.json `requires` the Inbox so its backend runs whenever this one does.

const fs = require('fs');
const { readBackwardWindow } = require('../../transcript-window');
const { normalizeLines } = require('../../transcript-view');
const { groupRounds } = require('./rounds');

// How far back to read. A busy round can be megabytes of tool output, so the tail is read in
// windows until enough prompts have turned up or the budget runs out.
const WINDOW = 512 * 1024;
const MAX_WINDOWS = 6;
const WANT_PROMPTS = 12;

let ctx = null;

// transcript file -> { size, mtimeMs, entries }. A poll on an unchanged file costs one stat.
const cache = new Map();
const CACHE_MAX = 50;

async function entriesFor(file) {
  const st = await fs.promises.stat(file);
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.entries;

  let entries = [];
  let before = st.size;
  const { size, mtimeMs } = st;
  for (let i = 0; i < MAX_WINDOWS; i++) {
    const page = await readBackwardWindow(file, { before, window: WINDOW });
    entries = normalizeLines({ lines: page.lines }).entries.concat(entries);
    before = page.start;
    const prompts = entries.filter((e) => e.role === 'user' && e.kind === 'text' && !e.meta).length;
    if (page.atStart || page.start === 0 || prompts > WANT_PROMPTS) break;
  }
  if (!cache.has(file) && cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(file, { size, mtimeMs, entries });
  return entries;
}

function registerRoutes(app, context) {
  ctx = context;

  app.get('/api/notebook/:sessionId', async (req, res) => {
    const id = req.params.sessionId;
    const live = ctx.shells.get(id);
    const entry = live || ctx.getSavedSession(id);
    if (!entry) return res.status(404).json({ error: 'session-not-found' });

    const envelope = { sessionId: id, name: entry.name || null, live: !!live, rounds: [] };
    if (!ctx.getAgentConfig(entry.agentType || 'claude').supportsSessionWatch) {
      return res.json({ ...envelope, reason: 'unsupported-agent' });
    }
    const file = ctx.transcriptPath(entry);
    if (!file) return res.json({ ...envelope, reason: 'never-prompted' });

    try {
      const entries = await entriesFor(file);
      // A closed session is finished whatever its last line says.
      const idle = live ? !!live.waitingForInput : true;
      res.json({ ...envelope, rounds: groupRounds(entries, { idle }) });
    } catch (e) {
      if (e && e.code === 'ENOENT') return res.json({ ...envelope, reason: 'never-prompted' });
      ctx.log(`[notebook] ${id}: ${e.message}`);
      res.status(500).json({ error: 'read-failed' });
    }
  });
}

module.exports = { registerRoutes };
