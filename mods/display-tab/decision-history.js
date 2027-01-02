// What a session asked in decision tabs and what was answered, read out of its transcript.
//
// Why the transcript and not the store: a decision's record lives only as long as its page
// (tools.js drops it when the tab closes), and most decisions close themselves on the click.
// The conversation keeps both halves for good — the create_display_tab / update_display_tab
// call that asked, and the text the click came back as (decidePrompt's, in decision.js).
//
// An answer reaches the file three ways, and all three are read:
//   - the tool_result of the await_decision call that was holding for it;
//   - a task notification, for a call Claude Code had moved to the background before the click.
//     It is written as a `queue-operation` and again as the message it becomes;
//   - a prompt typed into the session, when no call was waiting. Typed while the agent is busy
//     it is a `queue-operation` first. It can have something in front of it: whatever was
//     already in the composer, or the wrapper Claude Code puts around a long paste.
//
// Only what this session asked counts. This repo's own docs, tests and grep output quote the
// answer text, so a line that merely contains it is not an answer: it has to arrive in one of
// those places AND name a tab a call in this file created. Only `assistant` and `user` records
// are conversation: Claude Code also writes records that replay both (`api-request-blob`), and
// reading those would ask every question twice.

const fs = require('fs');
const { StringDecoder } = require('string_decoder');
const { parseDecidePrompt } = require('./decision.js');

const ASK_TOOL = /(?:^|__)(create|update)_display_tab$/;
const AWAIT_TOOL = /(?:^|__)await_decision$/;
const CLOSED = /^Decision tab (\S+) was closed without a choice\./;
const ANSWER_HEAD = '[Decision tab "';
// The same words as they sit in a line of the file, where the quote after them is escaped.
const ANSWER_IN_LINE = '[Decision tab ';
const READ_CHUNK = 1024 * 1024;
const MAX_FILES = 40;
const MAX_LABELS = 12;

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('');
}

/** What a task notification says the tool returned. */
function notificationResult(content) {
  const from = content.indexOf('<result>');
  const to = content.lastIndexOf('</result>');
  return from >= 0 && to > from ? content.slice(from + '<result>'.length, to).trim() : '';
}

/**
 * Feed it a transcript's lines in order; list() is every decision asked so far, oldest first:
 *   { key, tabId, name, prompt, buttons: [label], askedAt, status, choice, note, state, answeredAt }
 * `status` is 'open' (no answer in the file), 'answered', or 'closed' (the tab was closed
 * without a choice). Asking again in a tab before an answer came is the same question revised:
 * it takes the place of the one before it, and keeps the time that one was asked.
 */
function createScanner() {
  const asks = [];
  const pendingAsks = new Map();    // tool_use id → the decision it asked, until its result names the tab
  const pendingAwaits = new Set();  // tool_use ids of await_decision calls with no result yet
  const seen = new Set();           // every such tool_use id: a resumed session writes some records again
  const byTab = new Map();          // tab id → its decisions, oldest first

  const waitingOn = (line) => {
    for (const id of pendingAsks.keys()) if (line.includes(id)) return true;
    for (const id of pendingAwaits) if (line.includes(id)) return true;
    return false;
  };

  function asked(block, at) {
    const input = block.input || {};
    const d = input.decision;
    if (!d || typeof d !== 'object' || !Array.isArray(d.buttons)) return;
    const buttons = d.buttons
      .map((b) => (b && typeof b.label === 'string' ? b.label.trim() : ''))
      .filter(Boolean)
      .slice(0, MAX_LABELS);
    if (!buttons.length) return;
    pendingAsks.set(block.id, {
      key: block.id,
      tabId: typeof input.tab_id === 'string' ? input.tab_id : null,
      name: typeof input.name === 'string' ? input.name.trim() : '',
      prompt: typeof d.prompt === 'string' ? d.prompt.trim() : '',
      buttons,
      askedAt: at,
      status: 'open', choice: null, note: '', state: '', answeredAt: null,
    });
  }

  /** The call that asked came back: now the decision has a tab, or it never opened. */
  function opened(ask, block) {
    if (block.is_error) return;
    let result = null;
    try { result = JSON.parse(blockText(block.content)); } catch { /* not a tab: a refusal in plain words */ }
    if (!result || typeof result.id !== 'string' || result.decision !== true) return;
    ask.tabId = result.id;
    const earlier = byTab.get(ask.tabId) || [];
    const before = earlier[earlier.length - 1];
    // A follow-up in the same tab carries no name of its own.
    if (!ask.name) ask.name = (typeof result.name === 'string' && result.name) || (before && before.name) || 'Display';
    if (before && before.status === 'open') {
      earlier.pop();
      asks.splice(asks.indexOf(before), 1);
      ask.askedAt = before.askedAt;
    }
    earlier.push(ask);
    byTab.set(ask.tabId, earlier);
    asks.push(ask);
  }

  const waiting = (tabId) => (byTab.get(tabId) || []).find((a) => a.status === 'open');

  /** What an await_decision call returned, or what a notification says it returned. */
  function returned(text, at) {
    if (text.startsWith(ANSWER_HEAD)) {
      const got = parseDecidePrompt(text);
      const ask = got && waiting(got.tabId);
      if (ask) Object.assign(ask, { status: 'answered', choice: got.label, note: got.note, state: got.state, answeredAt: at });
      return;
    }
    const gone = CLOSED.exec(text);
    const ask = gone && waiting(gone[1]);
    if (ask) Object.assign(ask, { status: 'closed', answeredAt: at });
  }

  /** Something that arrived as a message: a typed answer, or a notification of one. */
  function arrived(text, at) {
    const from = text.indexOf(ANSWER_HEAD);
    if (from >= 0) returned(text.slice(from), at);
    else if (text.includes('await_decision')) returned(notificationResult(text), at);
  }

  function feed(line) {
    if (!line.includes('display_tab') && !line.includes('await_decision') && !line.includes(ANSWER_IN_LINE) && !waitingOn(line)) return;
    let rec;
    try { rec = JSON.parse(line); } catch { return; }
    if (!rec || typeof rec !== 'object') return;
    const stamp = Date.parse(rec.timestamp);
    const at = Number.isFinite(stamp) ? stamp : null;

    if (rec.type === 'queue-operation') {
      if (typeof rec.content === 'string') arrived(rec.content, at);
      return;
    }
    if (rec.type !== 'assistant' && rec.type !== 'user') return;
    const content = rec.message && rec.message.content;
    if (typeof content === 'string') {
      if (rec.type === 'user') arrived(content, at);
      return;
    }
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (rec.type === 'assistant') {
        if (block.type !== 'tool_use' || typeof block.name !== 'string' || typeof block.id !== 'string' || seen.has(block.id)) continue;
        if (ASK_TOOL.test(block.name)) { seen.add(block.id); asked(block, at); }
        else if (AWAIT_TOOL.test(block.name)) { seen.add(block.id); pendingAwaits.add(block.id); }
      } else if (block.type === 'tool_result') {
        const ask = pendingAsks.get(block.tool_use_id);
        if (ask) {
          pendingAsks.delete(block.tool_use_id);
          opened(ask, block);
        } else if (pendingAwaits.delete(block.tool_use_id)) {
          returned(blockText(block.content), at);
        }
      } else if (block.type === 'text' && typeof block.text === 'string') {
        arrived(block.text, at);
      }
    }
  }

  return { feed, list: () => asks.map((a) => ({ ...a })) };
}

/**
 * read(file) → the decisions in that transcript. A transcript only grows, so each file is
 * scanned once and then only for what was appended; a file that shrank or was replaced is
 * scanned again from the start. The read is in chunks with an await between them, because the
 * first look at a long session is tens of megabytes and the daemon has terminals to serve.
 */
function createDecisionHistory() {
  const files = new Map();  // path → { ino, offset, scanner, decoder, rest, busy }

  async function advance(file, f) {
    let handle = null;
    try {
      handle = await fs.promises.open(file, 'r');
      const stat = await handle.stat();
      if (stat.ino !== f.ino || stat.size < f.offset) {
        Object.assign(f, { ino: stat.ino, offset: 0, scanner: createScanner(), decoder: new StringDecoder('utf8'), rest: '' });
      }
      const buf = Buffer.alloc(Math.min(READ_CHUNK, Math.max(1, stat.size - f.offset)));
      while (f.offset < stat.size) {
        const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, stat.size - f.offset), f.offset);
        if (!bytesRead) break;
        f.offset += bytesRead;
        const lines = (f.rest + f.decoder.write(buf.subarray(0, bytesRead))).split('\n');
        // The last piece has no newline yet: a record still being written, or the chunk's edge.
        f.rest = lines.pop();
        for (const line of lines) if (line) f.scanner.feed(line);
      }
    } catch {
      // No file yet (a tab nobody has prompted), or one we cannot read: what was found stands.
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async function read(file) {
    if (!file) return [];
    let f = files.get(file);
    if (!f) {
      f = { ino: null, offset: 0, scanner: createScanner(), decoder: new StringDecoder('utf8'), rest: '', busy: null };
    }
    // Most recently read last, so the cap drops the transcript nobody has looked at longest.
    files.delete(file);
    files.set(file, f);
    while (files.size > MAX_FILES) files.delete(files.keys().next().value);
    // One scan of a file at a time: two would each feed the same lines.
    if (!f.busy) f.busy = advance(file, f).finally(() => { f.busy = null; });
    await f.busy;
    return f.scanner.list();
  }

  return { read };
}

module.exports = { createScanner, createDecisionHistory };
