// The capability layer wired to the real scheduled-tasks mod and the capabilities mod
// (docs/capabilities.md): the reconciler creates tasks through createTask, a component
// task's prompt gets the brief at fire time, a task whose brief can't be built is refused
// with a run row saying why, and the MCP tools answer over a real registry.
//
// HOME points at a scratch dir before the scheduled-tasks mod loads (it reads its tasks
// file at require time). No daemon, no PTY: a refused run never spawns.
//
// Run: node --test test/unit/capabilities-scheduled.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-caps-sched-home-'));

const sched = require('../../mods/scheduled-tasks/tools.js');
const capsMod = require('../../mods/capabilities/tools.js');
const { createCapabilities, MANAGED_BY } = require('../../capabilities');
const { findGitRoot } = require('../../git-root');

const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ds-caps-sched-repo-')));
fs.mkdirSync(path.join(repo, '.git'));
fs.mkdirSync(path.join(repo, 'fastlane'));
fs.writeFileSync(path.join(repo, 'fastlane', 'Fastfile'), 'platform :ios do\nend\n');

const contexts = [{ id: 'p1', name: 'Alpha', dirs: [repo] }];
const caps = createCapabilities({ getContexts: () => contexts, findGitRoot, ttlMs: 0 });
caps.registerDetector({ id: 'fastlane', detect: (r, h) => (h.isFile('fastlane/Fastfile') ? { app_store: true } : null) });
caps.registerComponent({
  id: 'store-archive', name: 'Store archive', kind: 'read',
  requires: { app_store: true },
  task: { cron: '0 6 * * 1', repo: 'app_store' },
  instructions: ({ product }) => `Archive {{title}} for ${product.name}.`,
});

let store = null;
const attach = caps.attachTaskStore;
caps.attachTaskStore = (s) => { store = s; attach(s); };

const settings = { scheduledTasksEnabled: true, componentsAutoReconcile: false };
const ctx = {
  settings, log: () => {}, broadcast: () => {}, shells: new Map(),
  getContexts: () => contexts, capabilities: caps,
  getAgentConfig: () => ({}),
};
const schedTools = sched.init(ctx);
const tools = capsMod.init(ctx);

test('the scheduled-tasks mod attaches its store, and reconcile creates a real task', async () => {
  assert.ok(store, 'attachTaskStore was called from init');
  assert.ok(caps.isAttached());
  const res = await tools.reconcile_components.handler({ apply: true }, {});
  assert.notStrictEqual(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, /create: store-archive × Alpha: create a task \(task \w+\) — done/);
  const [t] = store.list().filter(x => x.metadata && x.metadata.component === 'store-archive');
  assert.ok(t);
  assert.deepStrictEqual(t.metadata, { managedBy: MANAGED_BY, component: 'store-archive', product: 'p1' });
  assert.strictEqual(t.project, repo);
  assert.strictEqual(t.createdBy, 'capabilities');
  assert.ok(t.nextRun, 'scheduled like any other task');

  const listed = await schedTools.list_scheduled_tasks.handler({ scope: 'all', metadata: { managedBy: MANAGED_BY } }, {});
  assert.match(listed.content[0].text, /Store archive · Alpha/);
});

test('a component task\'s run prompt is its one-liner, then the brief, untemplated', () => {
  const [t] = store.list().filter(x => x.metadata && x.metadata.component === 'store-archive');
  const brief = caps.briefForTask(t);
  const mcp = sched.scheduledRunPrompt(t, { mcpWired: true, component: brief });
  const yourTask = mcp.indexOf('Your task:\n');
  assert.ok(yourTask > 0);
  assert.ok(mcp.indexOf(t.prompt) > yourTask, 'the stored one-liner comes first');
  assert.ok(mcp.indexOf('Shared component: Store archive') > mcp.indexOf(t.prompt), 'then the brief');
  assert.match(mcp, /Archive \{\{title\}\} for Alpha\./, 'a {{x}} in the brief stays literal');
  assert.strictEqual(sched.scheduledRunPrompt(t, { mcpWired: false, component: brief }), `${t.prompt}\n\n${brief.text}`);
  assert.strictEqual(sched.scheduledRunPrompt(t, { mcpWired: false }), t.prompt, 'no brief, no change');
});

test('a component task whose brief cannot be built is refused, with the reason on its run row', async () => {
  const made = await schedTools.schedule_task.handler({
    title: 'orphaned component', prompt: 'Run the shared x component.', cron: '0 6 * * 1', project: repo,
    metadata: { managedBy: MANAGED_BY, component: 'not-registered', product: 'p1' },
  }, {});
  const id = made.content[0].text.match(/#(\w{8})/)[1];
  const res = await schedTools.run_scheduled_task_now.handler({ id }, {});
  assert.match(res.content[0].text, /not started/);
  const t = store.list().find(x => x.id === id);
  assert.strictEqual(t.runs[0].success, false);
  assert.match(t.runs[0].summary, /shared component "not-registered" could not be briefed: .*not registered/);
});

test('capability_grid and component_brief answer over the real registry', async () => {
  const g = await tools.capability_grid.handler({}, {});
  assert.match(g.content[0].text, /Auto-apply is off/);
  assert.match(g.content[0].text, /- Alpha \(p1\): app_store/);
  assert.match(g.content[0].text, /Component store-archive "Store archive" \(read, per-product; runs for app_store\):\n- Alpha: running · task \w+/);
  assert.match(g.content[0].text, /task \w+ not-registered\/p1: component "not-registered" is not registered/);
  const b = await tools.component_brief.handler({ component: 'store-archive', product: 'Alpha' }, {});
  assert.match(b.content[0].text, /Instructions:\nArchive \{\{title\}\} for Alpha\./);
  const bad = await tools.capability_grid.handler({ product: 'nope' }, {});
  assert.strictEqual(bad.isError, true);
});

test('reconcile with apply is refused while scheduled tasks are off; a dry run is not', async () => {
  settings.scheduledTasksEnabled = false;
  try {
    const off = await tools.reconcile_components.handler({ apply: true }, {});
    assert.strictEqual(off.isError, true);
    assert.match(off.content[0].text, /scheduledTasksEnabled/);
    const dry = await tools.reconcile_components.handler({}, {});
    assert.notStrictEqual(dry.isError, true);
  } finally {
    settings.scheduledTasksEnabled = true;
  }
});
