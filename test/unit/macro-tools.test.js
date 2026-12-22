// set_macro and run_macro (mods/deepsteve-core/macro-tools.js), against a fake page.
const { test } = require('node:test');
const assert = require('node:assert');
const { macroTools, registerMacroRoutes, MACRO_TIMINGS } = require('../../mods/deepsteve-core/macro-tools');

const NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
let caller = 0;

function setup({ macros = [], windows = ['w1'] } = {}) {
  const id = `s${++caller}`;   // a fresh caller each time: a "no" is remembered per caller
  const sent = [];
  const settings = { macros };
  const ctx = {
    settings,
    log: () => {},
    shells: new Map([[id, { name: 'api', windowId: 'w2' }]]),
    reloadClients: new Set(windows.map(windowId => ({ readyState: 1, windowId, send: (m) => sent.push({ to: windowId, ...JSON.parse(m) }) }))),
    isMacro: (m) => NAME_RE.test(m.name) && !!m.code.trim(),
    saveMacros: (all) => { settings.macros = all; },
    personOnly: 'personOnly',
  };
  const routes = {};
  registerMacroRoutes({ post: (path, gate, fn) => { assert.strictEqual(gate, 'personOnly', `${path} is for a person`); routes[path] = fn; } }, ctx);
  const post = (path, id, body) => { let out; routes[path]({ params: { id }, body }, { json: (o) => { out = o; }, status: () => ({ json: (o) => { out = o; } }) }); return out; };
  const extra = { requestInfo: { url: new URL(`http://x/mcp?shellId=${id}`) } };
  const tools = macroTools(ctx);
  return {
    settings, sent,
    call: async (tool, args) => { const r = await tools[tool].handler(args, extra); return r.content[0].text; },
    last: (type) => sent.filter(m => m.type === type).at(-1),
    answer: (askId, body) => post('/api/macro-asks/:id', askId, body),
    result: (runId, body) => post('/api/macro-runs/:id', runId, body),
  };
}
const tick = () => new Promise(r => setImmediate(r));
const hi = { name: 'hi', code: 'say(arg)', description: 'Says it' };

test('set_macro saves only what was shown, and only after a yes', async () => {
  const t = setup();
  const call = t.call('set_macro', hi);
  await tick();
  assert.deepStrictEqual(t.settings.macros, []);
  const { askId, macro, kind } = t.last('macro-ask');
  assert.deepStrictEqual([kind, macro], ['save', hi]);
  t.answer(askId, { decision: 'confirmed', macro: { name: 'hi', code: 'other' } });
  assert.match(await call, /Saved.*did not allow agents/);
  assert.deepStrictEqual(t.settings.macros, [{ ...hi, agents: false }]);
  assert.strictEqual(t.last('macro-ask-resolved').askId, askId);
  assert.deepStrictEqual(t.answer(askId, { decision: 'confirmed' }), { stale: true });
});

test('a no saves nothing, and is not asked again straight away', async () => {
  const t = setup();
  const call = t.call('set_macro', hi);
  await tick();
  t.answer(t.last('macro-ask').askId, { decision: 'declined' });
  assert.match(await call, /not saved.*said no/);
  assert.match(await t.call('set_macro', hi), /said no/);
  assert.strictEqual(t.sent.filter(m => m.type === 'macro-ask').length, 1);
  assert.deepStrictEqual(t.settings.macros, []);
});

test('nothing is asked for a bad name or code that does not parse, or with no page open', async () => {
  const t = setup();
  assert.match(await t.call('set_macro', { ...hi, name: 'two words' }), /Not saved/);
  assert.match(await t.call('set_macro', { ...hi, code: 'say(' }), /SyntaxError/);
  assert.deepStrictEqual(t.sent, []);
  assert.match(await setup({ windows: [] }).call('set_macro', hi), /No Deep Steve page/);
});

test('one question at a time, and an unanswered one gives up', async () => {
  const t = setup();
  const was = MACRO_TIMINGS.askMs;
  MACRO_TIMINGS.askMs = 30;
  try {
    const first = t.call('set_macro', hi);
    await tick();
    assert.match(await t.call('set_macro', { ...hi, name: 'other' }), /already being asked/);
    assert.match(await first, /did not answer/);
    assert.deepStrictEqual(t.settings.macros, []);
  } finally { MACRO_TIMINGS.askMs = was; }
});

test('a macro open to agents runs without asking, in the caller\'s window only', async () => {
  const t = setup({ macros: [{ ...hi, agents: true }], windows: ['w1', 'w2'] });
  const call = t.call('run_macro', { name: '#hi', arg: ' there ' });
  await tick();
  const runs = t.sent.filter(m => m.type === 'run-macro');
  assert.strictEqual(runs.length, 1);
  assert.strictEqual(t.sent.length, 1, 'no question');
  assert.deepStrictEqual([runs[0].to, runs[0].arg, runs[0].macro.code], ['w2', 'there', 'say(arg)']);
  t.result(runs[0].runId, { result: '42' });
  assert.strictEqual(await call, '42');
});

test('any other macro asks first; a yes is remembered, a no runs nothing', async () => {
  const t = setup({ macros: [{ name: 'hi', code: '1' }] });
  const call = t.call('run_macro', { name: 'hi' });
  await tick();
  assert.strictEqual(t.last('run-macro'), undefined);
  t.answer(t.last('macro-ask').askId, { decision: 'confirmed' });
  await tick();
  assert.strictEqual(t.settings.macros[0].agents, true);
  t.result(t.last('run-macro').runId, { error: 'boom' });
  assert.match(await call, /failed: boom/);

  const u = setup({ macros: [{ name: 'hi', code: '1' }] });
  const no = u.call('run_macro', { name: 'hi' });
  await tick();
  u.answer(u.last('macro-ask').askId, { decision: 'declined' });
  assert.match(await no, /was not run/);
  assert.strictEqual(u.last('run-macro'), undefined);
});

test('a macro whose code changed while the user decided is not run', async () => {
  const t = setup({ macros: [{ name: 'hi', code: '1' }] });
  const call = t.call('run_macro', { name: 'hi' });
  await tick();
  t.settings.macros = [{ name: 'hi', code: '2' }];
  t.answer(t.last('macro-ask').askId, { decision: 'confirmed' });
  assert.match(await call, /changed while/);
  assert.deepStrictEqual(t.settings.macros, [{ name: 'hi', code: '2' }]);
  assert.strictEqual(t.last('run-macro'), undefined);
});

test('run_macro lists the macros, and names them when there is no such one', async () => {
  const t = setup({ macros: [{ ...hi, agents: true }, { name: 'b', code: '1' }] });
  assert.deepStrictEqual(JSON.parse(await t.call('run_macro', {})), [
    { name: 'hi', description: 'Says it', agents_may_run: true }, { name: 'b', description: null, agents_may_run: false }]);
  assert.match(await t.call('run_macro', { name: 'nope' }), /#hi, #b/);
});
