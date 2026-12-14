/**
 * Notebook: a Claude Code transcript, read as rounds of an engineering notebook.
 *
 * A round is one thing you asked and everything the agent did about it, drawn as one page:
 *
 *   Going to do  the agent's text before its first tool call, plus the questions it asked you
 *   Doing        one short line per tool call
 *   Analysis     the agent's text after its last tool call
 *
 * Nothing tells the agent to write this way. The shape falls out of how Claude Code already
 * works: it says what it is about to do, calls tools, then says what it found. Text written
 * BETWEEN tool calls is narration; a finished page leaves it out, and a page still being
 * written shows the latest one as its status line.
 *
 * PURE: it takes the entries transcript-view.js makes (the same reader and meta rules as the
 * History pane) and returns plain objects. No fs, no clock, no server globals, so the rules
 * below are tested from node:test with literal entries.
 */

const PROMPT_CHARS = 2000;
const TEXT_CHARS = 12000;
const STEP_CHARS = 90;
const MAX_ROUNDS = 40;

// Tool calls that are the harness's bookkeeping, not work anyone would recognise as a step.
const QUIET_TOOLS = new Set(['ToolSearch', 'TodoWrite', 'TodoRead']);

function clip(s, n) {
  const t = String(s == null ? '' : s).trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t;
}

function oneLine(s, n = STEP_CHARS) {
  return clip(String(s == null ? '' : s).replace(/\s+/g, ' '), n);
}

function base(p) {
  const s = String(p || '').replace(/\/+$/, '');
  return s.slice(s.lastIndexOf('/') + 1) || s;
}

// The input fields a step label reads, in the order a clipped input can still recover them.
const LABEL_FIELDS = ['file_path', 'notebook_path', 'description', 'pattern', 'url', 'query', 'skill', 'command'];

/**
 * A tool_use entry's input, parsed. transcript-view clips inputs to 4 KB, so a Write of a big
 * file arrives as half a JSON object. The short fields a label needs usually come before the
 * clip, so they are read straight out of the text.
 */
function inputOf(e) {
  if (e.input && typeof e.input === 'object') return e.input;
  try { return JSON.parse(e.input); } catch {}
  const raw = String(e.input || '');
  const out = {};
  for (const k of LABEL_FIELDS) {
    const m = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(raw);
    if (!m) continue;
    try { out[k] = JSON.parse(`"${m[1]}"`); } catch { out[k] = m[1].replace(/\\n/g, '\n'); }
  }
  return out;
}

/** One tool call -> the few words the Doing list shows for it. */
function stepLabel(name, input) {
  const i = input || {};
  switch (name) {
    case 'Bash': return oneLine(i.description || String(i.command || '').split('\n')[0] || 'Ran a command');
    case 'Read': return oneLine(`Read ${base(i.file_path)}`);
    case 'Edit': case 'MultiEdit': return oneLine(`Edited ${base(i.file_path)}`);
    case 'Write': return oneLine(`Wrote ${base(i.file_path)}`);
    case 'NotebookEdit': return oneLine(`Edited ${base(i.notebook_path)}`);
    case 'Grep': return oneLine(`Searched for "${i.pattern || ''}"`);
    case 'Glob': return oneLine(`Listed ${i.pattern || 'files'}`);
    case 'WebFetch': {
      let host = '';
      try { host = new URL(i.url).host; } catch {}
      return oneLine(host ? `Fetched ${host}` : 'Fetched a page');
    }
    case 'WebSearch': return oneLine(`Searched the web for "${i.query || ''}"`);
    case 'Agent': case 'Task': return oneLine(`Agent: ${i.description || 'a subtask'}`);
    case 'Skill': return oneLine(`Ran /${i.skill || 'a skill'}`);
    default: break;
  }
  // mcp__<server>__<tool> -> "<tool>" in words: create_display_tab -> "create display tab".
  const parts = String(name || '').split('__');
  if (parts[0] === 'mcp' && parts.length >= 3) return oneLine(parts.slice(2).join(' ').replace(/_/g, ' '));
  return oneLine(name || 'tool');
}

/**
 * An AskUserQuestion result -> { question text: answer }.
 * Claude Code writes `...answered: "Q1"="A1", "Q2"="A2". You can now continue...`; the
 * wording before the colon has changed across versions, so only the pairs are read.
 */
function answersFrom(output, questions) {
  const out = {};
  const text = String(output || '');
  for (const q of questions) {
    const key = `"${q}"="`;
    const at = text.indexOf(key);
    if (at === -1) continue;
    const rest = text.slice(at + key.length);
    const end = rest.search(/"(?=, "|\. |\.?$)/);
    out[q] = end === -1 ? rest : rest.slice(0, end);
  }
  return out;
}

/** An AskUserQuestion call -> one card per question it asked. */
function questionCards(e, result) {
  const input = inputOf(e);
  const qs = Array.isArray(input.questions) ? input.questions : [];
  const answers = result && !result.isError ? answersFrom(result.output, qs.map((q) => q && q.question)) : {};
  return qs.filter((q) => q && q.question).map((q, i) => {
    let answer = null;
    if (result) {
      const v = answers[q.question];
      answer = result.isError
        ? { value: 'Not answered', at: result.ts || null, declined: true }
        : { value: v != null ? v : 'Answered', at: result.ts || null };
    }
    return {
      id: `${e.toolUseId || 'q'}:${i}`,
      ask: clip(q.question, 600),
      why: q.header ? clip(q.header, 80) : '',
      options: (Array.isArray(q.options) ? q.options : [])
        .map((o) => clip(o && typeof o === 'object' ? o.label : o, 120))
        .filter(Boolean),
      multi: !!q.multiSelect,
      answer,
    };
  });
}

function isPrompt(e) {
  return e && e.role === 'user' && e.kind === 'text' && !e.meta && String(e.text || '').trim();
}

// What you wrote, without the wrapper Claude Code puts around pasted text.
function promptWords(e) {
  return String(e.text || '').replace(/<\/?pasted_content\b[^>]*>/g, '').trim();
}

/**
 * Normalized transcript entries -> rounds, oldest first.
 *
 * `opts.idle` is the daemon's word on whether the session is waiting for you. Without it the
 * last round counts as finished only when its last entry is text that ended the turn.
 *
 * Entries before the first prompt are dropped: when the caller read only the tail of a long
 * transcript, they are the end of a round whose beginning was cut off.
 */
function groupRounds(entries, opts = {}) {
  const { idle = null, maxRounds = MAX_ROUNDS } = opts;
  const raw = [];
  let cur = null;
  for (const e of entries || []) {
    if (!e || e.meta) continue;
    if (isPrompt(e)) {
      cur = { prompt: e, items: [] };
      raw.push(cur);
      continue;
    }
    if (!cur) continue;
    if (e.role === 'assistant' && (e.kind === 'text' || e.kind === 'tool_use')) cur.items.push(e);
    else if (e.kind === 'tool_result') cur.items.push(e);
  }

  // A message that got nothing back (you interrupted, or sent a second message before the
  // agent began) is not a page of its own: its words move to the top of the next page. Claude
  // Code sometimes records a message sent mid-interrupt twice, so an exact repeat is dropped.
  const merged = [];
  let carry = [];
  raw.forEach((r, i) => {
    const words = promptWords(r.prompt);
    if (i < raw.length - 1 && isEmpty(r)) {
      if (carry[carry.length - 1] !== words) carry.push(words);
      return;
    }
    const lead = carry.filter((w) => w !== words);
    carry = [];
    merged.push(lead.length ? { ...r, lead } : r);
  });

  const kept = merged.slice(-maxRounds);
  return kept.map((r, idx) => buildRound(r, idx === kept.length - 1, idle));
}

function isEmpty(r) {
  return !r.items.some((e) => (e.kind === 'text' && String(e.text || '').trim())
    || (e.kind === 'tool_use' && !QUIET_TOOLS.has(e.name)));
}

function buildRound(r, isLast, idle) {
  const results = new Map();
  for (const e of r.items) {
    if (e.kind === 'tool_result' && e.toolUseId) {
      results.set(e.toolUseId, { isError: !!e.isError, output: e.output, ts: e.ts || null });
    }
  }
  const work = r.items.filter((e) => e.kind !== 'tool_result');
  const tools = work.filter((e) => e.kind === 'tool_use');
  const firstTool = work.findIndex((e) => e.kind === 'tool_use');
  let lastTool = -1;
  work.forEach((e, i) => { if (e.kind === 'tool_use') lastTool = i; });

  const last = work[work.length - 1] || null;
  const endedTurn = !!last && last.kind === 'text' && last.stopReason !== 'tool_use';
  const done = !isLast || idle === true || (idle == null && endedTurn);

  // A reply with no tool calls is all Analysis once it is finished. While it is still being
  // written it is more likely the opening of a round about to call tools, so it is Going to do.
  const textOf = (list) => list.filter((e) => e.kind === 'text').map((e) => String(e.text || '').trim()).filter(Boolean);
  const noTools = firstTool === -1;
  const before = noTools ? (done ? [] : textOf(work)) : textOf(work.slice(0, firstTool));
  const after = noTools ? (done ? textOf(work) : []) : textOf(work.slice(lastTool + 1));
  const between = noTools ? [] : textOf(work.slice(firstTool + 1, lastTool));

  const questions = [];
  const steps = [];
  let current = null;
  for (const t of tools) {
    const result = results.get(t.toolUseId) || null;
    if (t.name === 'AskUserQuestion') { questions.push(...questionCards(t, result)); continue; }
    if (QUIET_TOOLS.has(t.name)) continue;
    const label = stepLabel(t.name, inputOf(t));
    if (!result && !done && t === tools[tools.length - 1]) current = label;
    else steps.push(label);
  }

  const goingToDo = clip(before.join('\n\n'), TEXT_CHARS);
  const analysis = clip(after.join('\n\n'), TEXT_CHARS);
  // While the page is being written, the newest narration is the best "what now" there is.
  const status = done ? '' : oneLine(after.length ? '' : between[between.length - 1] || '', 240);

  const words = [...(r.lead || []), promptWords(r.prompt)].join('\n\n');
  return {
    id: r.prompt.uuid || String(r.prompt.offset || 0),
    at: r.prompt.ts || null,
    title: oneLine(words, 60),
    prompt: clip(words, PROMPT_CHARS),
    goingToDo,
    questions,
    steps,
    current,
    status,
    analysis,
    done,
  };
}

module.exports = { groupRounds, stepLabel, answersFrom, MAX_ROUNDS };
