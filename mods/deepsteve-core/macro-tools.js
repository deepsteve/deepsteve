/**
 * set_macro and run_macro: an agent's half of macros (docs/frontend.md, "Macros").
 *
 * Macros run in the page with the page's authority, which an agent doesn't have, so a person
 * decides what agents get. Every macro an agent writes is put to the user first, and the user
 * ticks whether agents may run it. After that they run it without asking, until its code changes.
 *
 * The server holds the proposal. The dialog's answer names the ask and says yes or no, never
 * what to save, so what is saved is what was shown.
 */

const { z } = require('zod');
const { randomUUID } = require('crypto');
const path = require('path');

// Exported so tests can shrink them.
const MACRO_TIMINGS = { askMs: 120000, declineCooldownMs: 60000, runMs: 30000 };
const MAX_RESULT = 20000;

const AsyncFunction = (async () => {}).constructor;
const text = (t, isError) => ({ content: [{ type: 'text', text: t }], ...(isError && { isError: true }) });

let ask = null;             // the one open dialog: { id, kind, macro, callerId, finish }
const declinedAt = new Map(); // caller → when the user last said no to it
const runs = new Map();     // runId → { resolve }

const readyClients = (ctx) => [...ctx.reloadClients].filter(c => c.readyState === 1);
const sendAll = (ctx, msg) => readyClients(ctx).forEach(c => { try { c.send(JSON.stringify(msg)); } catch {} });

/** What to call the asking tab. */
function tabLabel(ctx, id) {
  const e = ctx.shells.get(id);
  return e?.name || (e?.cwd && path.basename(e.cwd)) || null;
}

/** Put a macro to the user. Resolves { outcome, agents, reason }. */
function askUser(ctx, { kind, macro, replaces = null, callerId }) {
  if (ask) return Promise.resolve({ outcome: 'busy' });
  if (Date.now() - (declinedAt.get(callerId) ?? -Infinity) < MACRO_TIMINGS.declineCooldownMs) {
    return Promise.resolve({ outcome: 'declined' });
  }
  if (!readyClients(ctx).length) return Promise.resolve({ outcome: 'no-clients' });

  return new Promise((resolve) => {
    const id = randomUUID();
    const finish = (answer) => {
      if (ask?.id !== id) return;
      clearTimeout(timer);
      ask = null;
      if (answer.outcome === 'declined') declinedAt.set(callerId, Date.now());
      ctx.setModAsking?.(callerId, null);
      sendAll(ctx, { type: 'macro-ask-resolved', askId: id });
      ctx.log(`[macros] ${kind} #${macro.name} for ${callerId || '?'}: ${answer.outcome}${answer.agents ? ', agents may run it' : ''}`);
      resolve(answer);
    };
    const timer = setTimeout(() => finish({ outcome: 'timeout' }), MACRO_TIMINGS.askMs);
    ask = { id, finish };
    ctx.setModAsking?.(callerId, { kind: 'question', text: `${kind === 'run' ? 'Run' : 'Save'} #${macro.name}?`, fp: id });
    sendAll(ctx, { type: 'macro-ask', askId: id, kind, macro, replaces, requester: tabLabel(ctx, callerId) });
  });
}

const WHY_NOT = {
  declined: 'The user said no. Do not ask again unless they bring it up.',
  timeout: 'The user did not answer. Tell them what the macro is for, and try again when they are around.',
  'no-clients': 'No Deep Steve page is open, so there is nobody to ask and nowhere to run it.',
  busy: 'The user is already being asked about another macro. Try again once they have answered.',
};

/** Replace or add one macro, leaving the rest. */
function store(ctx, macro) {
  const all = ctx.settings.macros;
  const i = all.findIndex(m => m.name === macro.name);
  ctx.saveMacros(i < 0 ? [...all, macro] : all.with(i, macro));
}

/** Run it in the caller's window, or any open one, and in exactly one. */
function runInPage(ctx, macro, arg, callerId) {
  const clients = readyClients(ctx);
  const windowId = ctx.shells.get(callerId)?.windowId;
  const client = clients.find(c => windowId && c.windowId === windowId) || clients[0];
  if (!client) return Promise.resolve(text(WHY_NOT['no-clients'], true));
  return new Promise((resolve) => {
    const runId = randomUUID();
    const timer = setTimeout(() => {
      runs.delete(runId);
      resolve(text(`#${macro.name} has not finished after ${MACRO_TIMINGS.runMs / 1000}s. It may still be running in the page, but its result will not reach you. Do not run it again just to check.`));
    }, MACRO_TIMINGS.runMs);
    runs.set(runId, { resolve: (r) => { clearTimeout(timer); runs.delete(runId); resolve(r); } });
    ctx.log(`[macros] ${callerId || '?'} runs #${macro.name}`);
    client.send(JSON.stringify({
      type: 'run-macro', runId, macro: { name: macro.name, code: macro.code }, arg,
      sessionId: callerId || null, requester: tabLabel(ctx, callerId),
    }));
  });
}

function macroTools(ctx) {
  const callerOf = (extra) => extra?.requestInfo?.url?.searchParams?.get('shellId') || null;
  return {
    set_macro: {
      description: 'Save a macro: JavaScript the user runs by typing `#<name>` in any Deep Steve tab, and that agents run with run_macro if the user allows it. Use it when the user asks for a macro or a # command, or for something worth running again with one word. The user is shown a dialog and nothing is saved until they click Save (this call waits up to 2 minutes for them); they also choose there whether agents may run it. An existing name is replaced.\n\n'
        + 'The code is the body of an async function that runs in the Deep Steve web page, in the browser, not in Node or a shell. It has:\n'
        + '- `arg`: what was typed after the name, as one string ("" for nothing). `#task fix the icon` gets "fix the icon".\n'
        + '- `say(text)`: submits text to the tab the macro was run in: a prompt for an agent, a command line in a plain terminal.\n'
        + '- The page itself: `document`, `await`, `import("https://esm.sh/…")`, and Deep Steve\'s own API through fetch with no credentials needed, e.g. GET /api/shells (live tabs), GET /api/shells/<id>/state, GET /api/shells/<id>/transcript, GET /api/settings.\n'
        + '- `return value` hands a result to an agent that ran it with run_macro. A person sees nothing from it, so show them something: a <dialog> appended to document.body works well.\n\n'
        + 'Example: { say("Explain your last message in plain words. " + arg) }',
      schema: {
        name: z.string().describe('One lowercase word: letters, digits, _ and -, starting with a letter. Built-in commands (terminal, tab, close, …) are refused.'),
        code: z.string().describe('The JavaScript. Outer braces are optional.'),
        description: z.string().max(120).describe('What it does, in a few plain words. The user sees this in the dialog and in the # list, and agents see it when they list macros.'),
      },
      handler: async ({ name, code, description }, extra) => {
        const callerId = callerOf(extra);
        const macro = { name: name.replace(/^#/, '').toLowerCase(), code: code.trim(), description: description.trim() };
        if (!ctx.isMacro(macro)) return text('Not saved: a macro needs a one-word name (letters, digits, _ and -, starting with a letter) and some code.', true);
        // Compiles it without running it.
        try { new AsyncFunction('arg', 'say', macro.code); } catch (e) { return text(`Not saved: ${e.name}: ${e.message}`, true); }
        const replaces = ctx.settings.macros.find(m => m.name === macro.name) || null;
        const { outcome, agents, reason } = await askUser(ctx, { kind: replaces ? 'replace' : 'save', macro, replaces, callerId });
        if (outcome === 'refused') return text(`Not saved: ${reason}`, true);
        if (outcome !== 'confirmed') return text(`#${macro.name} was not saved. ${WHY_NOT[outcome]}`);
        store(ctx, { ...macro, agents });
        return text(`Saved. The user runs it by typing #${macro.name}. ${agents ? 'Agents can run it with run_macro.' : 'They did not allow agents to run it.'}`);
      },
    },

    run_macro: {
      description: 'Run one of the user\'s macros: saved JavaScript that runs in the Deep Steve web page and can act on Deep Steve itself. Call it with no `name` to list them. Returns what the macro\'s code returned; anything it says with say() arrives as a prompt in YOUR session. A macro the user has not opened to agents asks them first (waiting up to 2 minutes). To write a new one, use set_macro.',
      schema: {
        name: z.string().optional().describe('The macro to run, without the #. Omit to list every macro.'),
        arg: z.string().optional().describe('Text for the macro, as if typed after its name.'),
      },
      handler: async ({ name, arg }, extra) => {
        const callerId = callerOf(extra);
        const all = ctx.settings.macros;
        if (!name) {
          return text(JSON.stringify(all.map(m => ({ name: m.name, description: m.description || null, agents_may_run: !!m.agents })), null, 2));
        }
        const wanted = name.replace(/^#/, '').toLowerCase();
        const macro = all.find(m => m.name === wanted);
        if (!macro) return text(`There is no macro named #${wanted}. Macros: ${all.map(m => '#' + m.name).join(', ') || 'none'}.`, true);
        if (!macro.agents) {
          const { outcome } = await askUser(ctx, { kind: 'run', macro, callerId });
          if (outcome !== 'confirmed') return text(`#${wanted} was not run. ${WHY_NOT[outcome]}`);
          // Allowed is the code they were shown, so not if it changed while they decided.
          if (ctx.settings.macros.find(m => m.name === wanted)?.code !== macro.code) return text(`#${wanted} changed while the user was deciding, so it was not run.`);
          store(ctx, { ...macro, agents: true });
        }
        return runInPage(ctx, macro, (arg || '').trim(), callerId);
      },
    },
  };
}

function registerMacroRoutes(app, ctx) {
  // The dialog's answer. `refused` is the page finding the macro can't be saved.
  app.post('/api/macro-asks/:id', ctx.personOnly, (req, res) => {
    if (ask?.id !== req.params.id) return res.json({ stale: true });
    const { decision, agents, reason } = req.body || {};
    if (!['confirmed', 'declined', 'refused'].includes(decision)) return res.status(400).json({ error: 'Unknown decision' });
    ask.finish({ outcome: decision, agents: agents === true, reason: String(reason || '') });
    res.json({ ok: true });
  });

  app.post('/api/macro-runs/:id', ctx.personOnly, (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) return res.json({ stale: true });
    const { result, error } = req.body || {};
    const out = String(error ?? result ?? '');
    const shown = out.length > MAX_RESULT ? `${out.slice(0, MAX_RESULT)}\n… (${out.length - MAX_RESULT} more characters)` : out;
    run.resolve(error != null ? text(`The macro failed: ${shown}`, true) : text(shown || 'Done. The macro returned nothing.'));
    res.json({ ok: true });
  });
}

module.exports = { macroTools, registerMacroRoutes, MACRO_TIMINGS };
