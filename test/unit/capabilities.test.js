// Unit tests for capabilities.js: products, their capabilities, shared components, the grid
// and the reconciler (docs/capabilities.md).
//
// Real temp repos and the real findGitRoot, and an in-memory task store that behaves like the
// scheduled-tasks mod's createTask/updateTask on the fields the reconciler reads (enabled,
// disabledBy, statusNote, metadata, cron, runs). No daemon, no PTY.
//
// Run: node --test test/unit/capabilities.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { findGitRoot } = require('../../git-root');
const { createCapabilities, evaluate, resolveSettings, stagger, MANAGED_BY } = require('../../capabilities');

// ------------------------------------------------------------------- fixtures

function makeRepo(name, files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ds-caps-${name}-`)));
  fs.mkdirSync(path.join(root, '.git'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return root;
}

function makeStore() {
  const tasks = [];
  let n = 0;
  return {
    tasks,
    list: () => tasks.filter(t => !t.deleted),
    create(fields) {
      const { by, ...rest } = fields;
      const t = { id: `t${++n}`, runs: [], disabledBy: null, statusNote: null, ...rest, enabled: rest.enabled !== false };
      tasks.push(t);
      return t;
    },
    update(id, fields, { by } = {}) {
      const t = tasks.find(x => x.id === id);
      if (!t) throw new Error('no such task');
      if (fields.enabled === false && t.enabled) { t.disabledBy = by || null; t.disabledAt = 1; }
      if (fields.enabled === true && !t.enabled) { t.disabledBy = null; t.disabledAt = null; if (fields.statusNote === undefined) t.statusNote = null; }
      Object.assign(t, fields);
      return t;
    },
  };
}

// A registry over `contexts`, with a fastlane-ish detector and a declared-file reader.
function setup(contexts, { stateFile = null } = {}) {
  const caps = createCapabilities({ getContexts: () => contexts, findGitRoot, stateFile, ttlMs: 0 });
  caps.registerDetector({
    id: 'fastlane', capabilities: ['app_store', 'google_play'],
    detect: (repo, h) => {
      const fastfile = h.read('fastlane/Fastfile');
      if (!fastfile) return null;
      const id = (fastfile.match(/app_identifier "([^"]+)"/) || [])[1];
      return {
        app_store: /platform :ios/.test(fastfile) ? { bundleId: id || null } : false,
        google_play: /platform :android/.test(fastfile),
      };
    },
  });
  const store = makeStore();
  caps.attachTaskStore(store);
  return { caps, store };
}

const IOS = 'platform :ios do\nend\napp_identifier "com.example.app"\n';
const ANDROID = 'platform :android do\nend\n';

const readComponent = (extra = {}) => ({
  id: 'store-archive', name: 'Store archive', kind: 'read',
  requires: { app_store: true, ships_inside: false },
  settings: { keywords: { type: 'string[]', default: [] }, storefronts: { type: 'string[]', default: ['US'] } },
  task: { cron: '0 6 * * 1', repo: 'app_store' },
  instructions: ({ product, settings }) => `Archive ${product.name} for ${settings.storefronts.join(',')}.`,
  ...extra,
});

const cell = (grid, c, p) => grid.cells.find(x => x.component === c && x.product === p);

// ------------------------------------------------------------------- rules

test('evaluate: true, false, a value and a list of values', () => {
  const caps = { app_store: { value: true }, focus: { value: 'active' }, engine: { value: 'godot' } };
  assert.ok(evaluate({ app_store: true }, caps).ok);
  assert.ok(!evaluate({ google_play: true }, caps).ok);
  assert.ok(evaluate({ google_play: false }, caps).ok);
  assert.ok(!evaluate({ app_store: false }, caps).ok);
  assert.ok(evaluate({ focus: 'active' }, caps).ok);
  assert.ok(evaluate({ engine: ['unity', 'godot'] }, caps).ok);
  assert.ok(!evaluate({ engine: ['unity'] }, caps).ok);
  assert.ok(!evaluate({ quest: ['a'] }, caps).ok, 'a list needs the capability present');
  assert.deepStrictEqual(evaluate({ focus: ['archived'] }, caps).failed, [{ key: 'focus', want: ['archived'], have: 'active' }]);
});

test('a read component may not filter on focus; a work component may', () => {
  const caps = createCapabilities({ getContexts: () => [], findGitRoot });
  assert.throws(() => caps.registerComponent(readComponent({ requires: { app_store: true, focus: ['active'] } })), /may not filter on "focus"/);
  assert.throws(() => caps.registerComponent(readComponent({ requires: { focus: false } })), /may not filter on "focus"/);
  caps.registerComponent(readComponent({ id: 'shipper', kind: 'work', requires: { app_store: true, focus: ['active', 'maintenance'] } }));
  caps.registerComponent(readComponent({ requires: { app_store: true, live: true } }));
  assert.deepStrictEqual(caps.catalog().components.map(c => c.id).sort(), ['shipper', 'store-archive']);
});

test('registration refuses a bad kind, mode, cron or rule', () => {
  const caps = createCapabilities({ getContexts: () => [], findGitRoot });
  assert.throws(() => caps.registerComponent(readComponent({ kind: 'watch' })), /kind must be/);
  assert.throws(() => caps.registerComponent(readComponent({ mode: 'fleet' })), /mode must be/);
  assert.throws(() => caps.registerComponent(readComponent({ task: {} })), /task.cron/);
  assert.throws(() => caps.registerComponent(readComponent({ requires: { 'App Store': true } })), /not a capability name/);
  assert.throws(() => caps.registerComponent(readComponent({ settings: { k: { type: 'string', default: 3 } } })), /default is not a string/);
  assert.throws(() => caps.registerDetector({ id: 'x', detect: 1 }), /detect must be a function/);
  assert.throws(() => caps.registerComponent(readComponent({ id: 'Product Report' })), /lowercase letters/);
  assert.strictEqual(caps.registerComponent(readComponent({ id: 'product_report' })), 'product_report', 'a mod directory name with an underscore is a usable id');
});

test('resolveSettings fills defaults and reports unknown and mistyped values', () => {
  const schema = { keywords: { type: 'string[]', default: [] }, limit: { type: 'number', default: 5 } };
  const r = resolveSettings(schema, { keywords: ['yarn'], limit: 'ten', extra: 1 });
  assert.deepStrictEqual(r.values, { keywords: ['yarn'], limit: 5 });
  assert.strictEqual(r.problems.length, 2);
});

test('stagger is deterministic and inside the spread', () => {
  assert.strictEqual(stagger('abc', 60), stagger('abc', 60));
  for (const k of ['a', 'b', 'c', 'mukbang']) { const v = stagger(k, 45); assert.ok(v >= 0 && v < 45); }
});

// ------------------------------------------------------------------- products

test('detected capabilities merge across a project\'s repos; declared ones win', () => {
  const ios = makeRepo('ios', { 'fastlane/Fastfile': IOS, '.deepsteve/product.json': { capabilities: { focus: 'maintenance' } } });
  const droid = makeRepo('droid', { 'fastlane/Fastfile': ANDROID, '.deepsteve/product.json': { capabilities: { focus: 'active', google_play: false } } });
  const { caps } = setup([{ id: 'p1', name: 'Mukbang', dirs: [ios, path.join(droid, 'sub-does-not-matter')] }]);
  fs.mkdirSync(path.join(droid, 'sub-does-not-matter'));
  caps.invalidate();
  const [p] = caps.products();
  assert.deepStrictEqual(p.repos, [ios, droid]);
  assert.strictEqual(p.capabilities.app_store.value, true);
  assert.strictEqual(p.capabilities.app_store.evidence[0].bundleId, 'com.example.app');
  assert.strictEqual(p.capabilities.app_store.evidence[0].repo, ios);
  assert.strictEqual(p.capabilities.focus.value, 'maintenance', 'the first repo in folder order wins');
  assert.ok(p.problems.some(x => /focus is declared "maintenance" .* and "active"/.test(x)));
  assert.ok(!p.capabilities.google_play, 'declared false removes a detected capability');
  assert.ok(p.denied.google_play);
});

test('a product-scope detector sees the repo-detected capabilities', () => {
  const ios = makeRepo('live', { 'fastlane/Fastfile': IOS });
  const { caps } = setup([{ id: 'p1', name: 'Hello', dirs: [ios] }]);
  caps.registerDetector({
    id: 'store-state', scope: 'product', capabilities: ['live'],
    detect: (product) => (product.capabilities.app_store ? { live: { version: '2.1', repo: product.repos[0] } } : null),
  });
  const [p] = caps.products();
  assert.strictEqual(p.capabilities.live.value, true);
  assert.strictEqual(p.capabilities.live.evidence[0].version, '2.1');
});

test('a detector that throws is a problem on the product, not a crash', () => {
  const r = makeRepo('throws');
  const { caps } = setup([{ id: 'p1', name: 'X', dirs: [r] }]);
  caps.registerDetector({ id: 'boom', detect: () => { throw new Error('nope'); } });
  const [p] = caps.products();
  assert.ok(p.problems.some(x => /boom.*nope/.test(x)));
});

test('a symlinked product.json is refused', () => {
  const r = makeRepo('link');
  const outside = path.join(makeRepo('outside'), 'secret.json');
  fs.writeFileSync(outside, JSON.stringify({ capabilities: { focus: 'active' } }));
  fs.mkdirSync(path.join(r, '.deepsteve'));
  fs.symlinkSync(outside, path.join(r, '.deepsteve', 'product.json'));
  const { caps } = setup([{ id: 'p1', name: 'X', dirs: [r] }]);
  const [p] = caps.products();
  assert.ok(!p.capabilities.focus);
  assert.ok(p.problems.some(x => /not a regular file/.test(x)));
});

test('ships_inside resolves to the host project, and store components skip the guest', () => {
  const host = makeRepo('instruments', { 'fastlane/Fastfile': IOS });
  const guest = makeRepo('clarinet', { 'fastlane/Fastfile': IOS, '.deepsteve/product.json': { capabilities: { ships_inside: 'Instruments' } } });
  const lost = makeRepo('lost', { '.deepsteve/product.json': { capabilities: { ships_inside: 'Nowhere' } } });
  const { caps } = setup([
    { id: 'host', name: 'Instruments', dirs: [host] },
    { id: 'guest', name: 'Clarinet', dirs: [guest] },
    { id: 'lost', name: 'Lost', dirs: [lost] },
  ]);
  caps.registerComponent(readComponent());
  const ps = caps.products();
  assert.strictEqual(ps.find(p => p.id === 'guest').capabilities.ships_inside.product, 'host');
  assert.ok(ps.find(p => p.id === 'lost').problems.some(x => /names no other project/.test(x)));
  const g = caps.grid();
  assert.strictEqual(cell(g, 'store-archive', 'host').state, 'eligible_off');
  assert.strictEqual(cell(g, 'store-archive', 'guest').state, 'not_applicable');
  assert.match(cell(g, 'store-archive', 'guest').reason, /has ships_inside/);
});

// ------------------------------------------------------------------- grid + reconcile

test('reconcile: a dry run plans, apply creates one tagged task per eligible product, and a rerun does nothing', () => {
  const a = makeRepo('a', { 'fastlane/Fastfile': IOS });
  const b = makeRepo('b', { 'fastlane/Fastfile': ANDROID });
  const { caps, store } = setup([{ id: 'pa', name: 'Alpha', dirs: [a] }, { id: 'pb', name: 'Beta', dirs: [b] }]);
  caps.registerComponent(readComponent());

  const dry = caps.reconcile();
  assert.strictEqual(dry.applied, false);
  assert.deepStrictEqual(dry.actions.map(x => [x.type, x.product]), [['create', 'pa']]);
  assert.strictEqual(store.tasks.length, 0, 'a dry run creates nothing');

  const done = caps.reconcile({ apply: true });
  assert.ok(done.actions[0].done);
  const [t] = store.tasks;
  assert.deepStrictEqual(t.metadata, { managedBy: MANAGED_BY, component: 'store-archive', product: 'pa' });
  assert.strictEqual(t.project, a, 'runs in the repo whose evidence matched task.repo');
  assert.strictEqual(t.cron, '0 6 * * 1');
  assert.match(t.prompt, /Run the shared "Store archive" component/);
  assert.ok(!/Archive Alpha/.test(t.prompt), 'the stored prompt is thin; instructions come at fire time');

  assert.deepStrictEqual(caps.reconcile({ apply: true }).actions, []);
  const g = caps.grid();
  assert.strictEqual(cell(g, 'store-archive', 'pa').state, 'running');
  assert.strictEqual(cell(g, 'store-archive', 'pa').taskId, t.id);
  assert.strictEqual(cell(g, 'store-archive', 'pb').state, 'not_applicable');
});

test('grid health: failing from the newest finished run, paused when off', () => {
  const a = makeRepo('h', { 'fastlane/Fastfile': IOS });
  const { caps, store } = setup([{ id: 'pa', name: 'Alpha', dirs: [a] }]);
  caps.registerComponent(readComponent());
  caps.reconcile({ apply: true });
  const t = store.tasks[0];
  t.runs = [{ status: 'running' }, { status: 'failed', success: false, summary: 'ASC 401', endedAt: 5 }];
  let c = cell(caps.grid(), 'store-archive', 'pa');
  assert.strictEqual(c.state, 'failing');
  assert.strictEqual(c.lastRun.summary, 'ASC 401');
  t.runs.unshift({ status: 'succeeded', success: true });
  assert.strictEqual(cell(caps.grid(), 'store-archive', 'pa').state, 'running');
  store.update(t.id, { enabled: false }, { by: { type: 'user' } });
  assert.strictEqual(cell(caps.grid(), 'store-archive', 'pa').state, 'paused');
});

test('a task removed by hand is not recreated unless asked', () => {
  const a = makeRepo('rm', { 'fastlane/Fastfile': IOS });
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ds-caps-state-')), 'components-state.json');
  const { caps, store } = setup([{ id: 'pa', name: 'Alpha', dirs: [a] }], { stateFile });
  caps.registerComponent(readComponent());
  caps.reconcile({ apply: true });
  const first = store.tasks[0].id;
  store.tasks.splice(0, 1);
  const again = caps.reconcile({ apply: true });
  assert.deepStrictEqual(again.actions.map(x => x.type), ['removed']);
  assert.strictEqual(store.tasks.length, 0);
  assert.match(cell(caps.grid(), 'store-archive', 'pa').reason, new RegExp(`${first} was removed`));
  caps.reconcile({ apply: true, recreate: true });
  assert.strictEqual(store.tasks.length, 1);
  assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pairs['store-archive\0pa']);
});

test('focus going archived turns off a work task but never a read task; coming back turns on only what it turned off', () => {
  const a = makeRepo('focus', { 'fastlane/Fastfile': IOS, '.deepsteve/product.json': { capabilities: { focus: 'active', live: true } } });
  const { caps, store } = setup([{ id: 'pa', name: 'Alpha', dirs: [a] }]);
  caps.registerComponent(readComponent({ requires: { app_store: true, live: true } }));
  caps.registerComponent(readComponent({ id: 'shipper', name: 'Shipper', kind: 'work', requires: { app_store: true, focus: ['active', 'maintenance'] } }));
  caps.reconcile({ apply: true });
  assert.strictEqual(store.tasks.length, 2);
  const read = store.tasks.find(t => t.metadata.component === 'store-archive');
  const work = store.tasks.find(t => t.metadata.component === 'shipper');

  fs.writeFileSync(path.join(a, '.deepsteve/product.json'), JSON.stringify({ capabilities: { focus: 'archived', live: true } }));
  caps.invalidate();
  const r = caps.reconcile({ apply: true });
  assert.ok(r.actions.some(x => x.type === 'disable' && x.taskId === work.id));
  assert.ok(!r.actions.some(x => x.taskId === read.id), 'the read task is not even reported: it still matches');
  assert.strictEqual(work.enabled, false);
  assert.match(work.statusNote, /capability layer: focus is archived/);
  assert.strictEqual(read.enabled, true);

  fs.writeFileSync(path.join(a, '.deepsteve/product.json'), JSON.stringify({ capabilities: { focus: 'maintenance', live: true } }));
  caps.invalidate();
  caps.reconcile({ apply: true });
  assert.strictEqual(work.enabled, true, 'turned back on, since the reconciler turned it off');

  store.update(work.id, { enabled: false }, { by: { type: 'user' } });
  caps.reconcile({ apply: true });
  assert.strictEqual(work.enabled, false, 'a task the user paused stays paused');
});

test('a read task whose rule stops matching is reported and left running', () => {
  const a = makeRepo('drop', { 'fastlane/Fastfile': IOS });
  const { caps, store } = setup([{ id: 'pa', name: 'Alpha', dirs: [a] }]);
  caps.registerComponent(readComponent());
  caps.reconcile({ apply: true });
  fs.rmSync(path.join(a, 'fastlane'), { recursive: true });
  caps.invalidate();
  const r = caps.reconcile({ apply: true });
  assert.deepStrictEqual(r.actions.map(x => x.type), ['orphan']);
  assert.strictEqual(store.tasks[0].enabled, true);
  const g = caps.grid();
  assert.strictEqual(cell(g, 'store-archive', 'pa').state, 'running', 'the cell shows the task that is really running');
  assert.strictEqual(cell(g, 'store-archive', 'pa').applicable, false);
  assert.ok(g.orphans.some(o => o.taskId === store.tasks[0].id && /no longer eligible/.test(o.reason)));
});

test('opting out and ejecting turn off the shared task; config customizations show on the cell', () => {
  const a = makeRepo('cfg', { 'fastlane/Fastfile': IOS });
  const { caps, store } = setup([{ id: 'pa', name: 'Alpha', dirs: [a] }]);
  caps.registerComponent(readComponent());
  caps.reconcile({ apply: true });
  const t = store.tasks[0];
  const cfgDir = path.join(a, '.deepsteve/components/store-archive');
  fs.mkdirSync(cfgDir, { recursive: true });
  const writeCfg = (o) => { fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify(o)); caps.invalidate(); };

  writeCfg({ settings: { keywords: ['yarn'] } });
  assert.strictEqual(cell(caps.grid(), 'store-archive', 'pa').customization, 'settings');

  fs.writeFileSync(path.join(cfgDir, 'after.sh'), '#!/bin/sh\n');
  writeCfg({ settings: { keywords: ['yarn'] }, hooks: { after: 'after.sh', before: '../escape.sh' } });
  const c = cell(caps.grid(), 'store-archive', 'pa');
  assert.strictEqual(c.customization, 'hooks');
  assert.ok(c.problems.some(x => /hooks.before/.test(x)));

  writeCfg({ ejected: true });
  let r = caps.reconcile({ apply: true });
  assert.deepStrictEqual(r.actions.map(x => x.type), ['disable'], 'ejecting turns off even a read component\'s shared task');
  assert.strictEqual(t.enabled, false);
  let g = caps.grid();
  assert.strictEqual(cell(g, 'store-archive', 'pa').customization, 'ejected');
  // Its own copy, tagged by hand, is what the cell reports once it exists.
  store.create({ title: 'my copy', cron: '0 7 * * 1', metadata: { component: 'store-archive', product: 'pa' } });
  g = caps.grid();
  assert.strictEqual(cell(g, 'store-archive', 'pa').state, 'running');
  assert.strictEqual(cell(g, 'store-archive', 'pa').managed, false);

  writeCfg({ enabled: false });
  g = caps.grid();
  assert.strictEqual(cell(g, 'store-archive', 'pa').optedOut, true);
});

test('an ejected product with no tagged task shows as ejected, not missing', () => {
  const a = makeRepo('ej', { 'fastlane/Fastfile': IOS, '.deepsteve/components/store-archive/config.json': { ejected: true } });
  const { caps } = setup([{ id: 'pa', name: 'Alpha', dirs: [a] }]);
  caps.registerComponent(readComponent());
  const c = cell(caps.grid(), 'store-archive', 'pa');
  assert.strictEqual(c.state, 'ejected');
  assert.strictEqual(c.customization, 'ejected');
  assert.deepStrictEqual(caps.reconcile().actions, []);
});

test('the reconciler never touches a task it did not create, and an untagged hand-made task is invisible to it', () => {
  const a = makeRepo('hand', { 'fastlane/Fastfile': IOS });
  const { caps, store } = setup([{ id: 'pa', name: 'Alpha', dirs: [a] }]);
  caps.registerComponent(readComponent({ kind: 'work' }));
  const legacy = store.create({ title: 'ASO Weekly Report (Alpha)', cron: '0 17 * * 1', metadata: null });
  const tagged = store.create({ title: 'tagged', cron: '0 1 * * 1', metadata: { component: 'store-archive', product: 'pa' } });
  const r = caps.reconcile({ apply: true });
  assert.deepStrictEqual(r.actions.map(x => x.type), ['skip'], 'a tagged hand-made task stands in for the shared one');
  fs.rmSync(path.join(a, 'fastlane'), { recursive: true });
  caps.invalidate();
  caps.reconcile({ apply: true });
  assert.strictEqual(tagged.enabled, true, 'not ours, so not turned off even for a work component');
  assert.strictEqual(legacy.enabled, true);
});

test('drift is reported, not corrected; a component that is not registered leaves its tasks alone', () => {
  const a = makeRepo('drift', { 'fastlane/Fastfile': IOS });
  const contexts = [{ id: 'pa', name: 'Alpha', dirs: [a] }];
  const { caps, store } = setup(contexts);
  caps.registerComponent(readComponent());
  caps.reconcile({ apply: true });
  const t = store.tasks[0];
  t.cron = '5 6 * * 1';
  const r = caps.reconcile({ apply: true });
  assert.deepStrictEqual(r.actions.map(x => x.type), ['drift']);
  assert.strictEqual(t.cron, '5 6 * * 1');

  // A second registry where the component's mod never loaded.
  const bare = createCapabilities({ getContexts: () => contexts, findGitRoot, ttlMs: 0 });
  bare.attachTaskStore(store);
  assert.deepStrictEqual(bare.reconcile({ apply: true }).actions, []);
  assert.strictEqual(t.enabled, true);
  assert.ok(bare.grid().orphans.some(o => o.taskId === t.id && /not registered/.test(o.reason)));
});

test('a product with no git repo gets no task', () => {
  const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ds-caps-plain-')));
  const { caps, store } = setup([{ id: 'pa', name: 'Plain', dirs: [plain] }]);
  caps.registerComponent(readComponent({ requires: {} }));
  const r = caps.reconcile({ apply: true });
  assert.deepStrictEqual(r.actions.map(x => x.type), ['skip']);
  assert.strictEqual(store.tasks.length, 0);
});

// ------------------------------------------------------------------- all-products mode

test('an all-products component gets one task, and its brief covers every matching product', () => {
  const a = makeRepo('fa', { 'fastlane/Fastfile': IOS });
  const b = makeRepo('fb', { 'fastlane/Fastfile': IOS, '.deepsteve/components/store-archive/config.json': { settings: { storefronts: ['US', 'GB'] } } });
  const c = makeRepo('fc', { 'fastlane/Fastfile': IOS, '.deepsteve/components/store-archive/config.json': { ejected: true } });
  const { caps, store } = setup([
    { id: 'pa', name: 'Alpha', dirs: [a] }, { id: 'pb', name: 'Beta', dirs: [b] }, { id: 'pc', name: 'Gamma', dirs: [c] },
  ]);
  caps.registerComponent(readComponent({
    mode: 'all-products', task: { cron: '0 5 * * *', cwd: a },
    instructions: ({ products }) => `Pull one report, split it across ${products.map(p => `${p.name}=${p.settings.storefronts.join('+')}`).join(', ')}.`,
  }));
  caps.reconcile({ apply: true });
  assert.strictEqual(store.tasks.length, 1);
  const t = store.tasks[0];
  assert.strictEqual(t.metadata.product, '*');
  assert.strictEqual(t.project, a);
  assert.strictEqual(t.title, 'Store archive · all products');

  const g = caps.grid();
  assert.strictEqual(cell(g, 'store-archive', 'pa').taskId, t.id);
  assert.strictEqual(cell(g, 'store-archive', 'pb').taskId, t.id);
  assert.strictEqual(cell(g, 'store-archive', 'pb').customization, 'settings');
  assert.strictEqual(cell(g, 'store-archive', 'pc').state, 'ejected');

  const b1 = caps.briefForTask(t);
  assert.match(b1.text, /This run covers 2 projects/);
  assert.match(b1.text, /Pull one report, split it across Alpha=US, Beta=US\+GB\./);
  assert.match(b1.text, /Left out on purpose: Gamma \(ejected/);
  assert.strictEqual(b1.product, '*');
});

// ------------------------------------------------------------------- the brief

test('the per-product brief carries evidence, merged settings, hooks and the instructions', () => {
  const a = makeRepo('brief', {
    'fastlane/Fastfile': IOS,
    '.deepsteve/product.json': { capabilities: { focus: 'maintenance' } },
    '.deepsteve/components/store-archive/config.json': { settings: { keywords: ['dog walk'] }, hooks: { before: 'before.sh' } },
    '.deepsteve/components/store-archive/before.sh': '#!/bin/sh\n',
  });
  const { caps, store } = setup([{ id: 'pa', name: 'Off Leash', dirs: [a] }]);
  caps.registerComponent(readComponent());
  caps.reconcile({ apply: true });
  const b = caps.briefForTask(store.tasks[0]);
  assert.ok(!b.error, b.error);
  assert.match(b.text, /Shared component: Store archive \(store-archive\), a read component/);
  assert.match(b.text, /app_store — bundleId=com\.example\.app \(found by fastlane in /);
  assert.match(b.text, /focus: maintenance — declared in .*product\.json/);
  assert.match(b.text, /"keywords":\["dog walk"\],"storefronts":\["US"\]/);
  assert.match(b.text, /Before the shared step, run this project's own hook: \.deepsteve\/components\/store-archive\/before\.sh \(from the repo root you are in\)/);
  assert.match(b.text, /Instructions:\nArchive Off Leash for US\./);
  assert.strictEqual(b.sha.length, 12);
});

test('a component that runs hooks itself gets them listed, not assigned', () => {
  const a = makeRepo('selfhooks', {
    'fastlane/Fastfile': IOS,
    '.deepsteve/components/store-archive/config.json': { hooks: { after: 'after.sh' } },
    '.deepsteve/components/store-archive/after.sh': '#!/bin/sh\n',
  });
  const { caps } = setup([{ id: 'pa', name: 'Alpha', dirs: [a] }]);
  caps.registerComponent(readComponent({
    mode: 'all-products', runsHooks: true, task: { cron: '0 5 * * *', cwd: a },
    instructions: ({ products }) => `Run the script for ${products.length}.`,
  }));
  const text = caps.brief('store-archive').text;
  assert.ok(text.includes(`After hook: ${path.join(a, '.deepsteve/components/store-archive/after.sh')} (the component runs it itself; don't run it separately).`), text);
  assert.ok(!/run this project's own hook/.test(text));
  assert.strictEqual(caps.catalog().components[0].runsHooks, true);
});

test('briefForTask: null for an ordinary task, an error for an unknown component or project', () => {
  const { caps } = setup([]);
  assert.strictEqual(caps.briefForTask({ metadata: null }), null);
  assert.strictEqual(caps.briefForTask({ metadata: { component: 'x', product: 'y' } }), null, 'a hand-tagged task keeps its own prompt');
  assert.match(caps.briefForTask({ metadata: { managedBy: MANAGED_BY, component: 'x', product: 'y' } }).error, /not registered/);
  caps.registerComponent(readComponent());
  assert.match(caps.briefForTask({ metadata: { managedBy: MANAGED_BY, component: 'store-archive', product: 'gone' } }).error, /does not exist/);
});

test('a brief over the cap is refused, not truncated', () => {
  const a = makeRepo('big', { 'fastlane/Fastfile': IOS });
  const { caps } = setup([{ id: 'pa', name: 'Alpha', dirs: [a] }]);
  caps.registerComponent(readComponent({ instructions: 'x'.repeat(20000) }));
  assert.throws(() => caps.brief('store-archive', 'pa'), /over the 16000 cap/);
});

test('a cron function lets a component stagger its products', () => {
  const a = makeRepo('st1', { 'fastlane/Fastfile': IOS });
  const b = makeRepo('st2', { 'fastlane/Fastfile': IOS });
  const { caps, store } = setup([{ id: 'pa', name: 'A', dirs: [a] }, { id: 'pb', name: 'B', dirs: [b] }]);
  caps.registerComponent(readComponent({ task: { repo: 'app_store', cron: (p) => `${stagger(p.id, 60)} 6 * * 1` } }));
  caps.reconcile({ apply: true });
  assert.deepStrictEqual(store.tasks.map(t => t.cron).sort(), [`${stagger('pa', 60)} 6 * * 1`, `${stagger('pb', 60)} 6 * * 1`].sort());
});
