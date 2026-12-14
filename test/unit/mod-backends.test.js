// Which mods' backends (tools.js) run: the rules in mod-backends.js (docs/mods.md#backends).
//
// Run: node --test test/unit/mod-backends.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scanMods, backendsToRun, adoptDefaultMods, sanitizeModIds } = require('../../mod-backends.js');

const mod = (id, { manifest = { version: '1.0.0' }, hasBackend = true } = {}) => ({ id, manifest, hasBackend });
const run = (mods, settings) => [...backendsToRun(mods, settings)].sort();

test('a mod that is off does not run its backend; one that is on does', () => {
  const mods = [mod('inbox'), mod('deploys'), mod('home', { hasBackend: false })];
  assert.deepStrictEqual(run(mods, { enabledMods: ['inbox', 'home'] }), ['inbox']);
});

test('a backend switched on runs while its mod is off', () => {
  const mods = [mod('inbox'), mod('deploys'), mod('simeon')];
  assert.deepStrictEqual(run(mods, { enabledMods: ['inbox'], modBackendsOn: ['deploys'] }), ['deploys', 'inbox']);
});

test('no list yet means every backend runs, as before the switch existed', () => {
  const mods = [mod('inbox'), mod('deploys')];
  assert.deepStrictEqual(run(mods, { enabledMods: null }), ['deploys', 'inbox']);
  assert.deepStrictEqual(run(mods, {}), ['deploys', 'inbox']);
});

test('a tools.js with no row in the Mods modal always runs, since nothing could switch it off', () => {
  const mods = [
    mod('helper-lib', { manifest: null }),
    mod('inbox'),
  ];
  assert.deepStrictEqual(run(mods, { enabledMods: [] }), ['helper-lib']);
});

test('what an enabled or switched-on mod requires runs too, transitively, and a cycle ends', () => {
  const mods = [
    mod('agent-poker', { manifest: { version: '1', requires: ['agent-chat'] } }),
    mod('agent-chat', { manifest: { version: '1', requires: ['locks'] } }),
    mod('locks', { manifest: { version: '1', requires: ['agent-chat'] } }),
    mod('simeon'),
  ];
  assert.deepStrictEqual(run(mods, { enabledMods: ['agent-poker'] }), ['agent-chat', 'agent-poker', 'locks']);
  assert.deepStrictEqual(run(mods, { enabledMods: [], modBackendsOn: ['agent-poker'] }), ['agent-chat', 'agent-poker', 'locks']);
});

test('scanMods lists a mod only when its mod.json parses and has a version', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-mod-backends-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = (id, files) => {
    fs.mkdirSync(path.join(dir, id));
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, id, name), body);
  };
  make('listed', { 'mod.json': '{"version":"1.0.0"}', 'tools.js': '' });
  make('no-version', { 'mod.json': '{"name":"x"}', 'tools.js': '' });
  make('broken', { 'mod.json': '{', 'tools.js': '' });
  make('bare', { 'tools.js': '' });
  make('ui-only', { 'mod.json': '{"version":"1.0.0"}' });
  fs.writeFileSync(path.join(dir, 'stray.txt'), '');

  const byId = Object.fromEntries(scanMods(dir).map(m => [m.id, m]));
  assert.deepStrictEqual(Object.keys(byId).sort(), ['bare', 'broken', 'listed', 'no-version', 'ui-only']);
  assert.ok(byId.listed.manifest && byId.listed.hasBackend);
  for (const id of ['no-version', 'broken', 'bare']) assert.strictEqual(byId[id].manifest, null, id);
  assert.strictEqual(byId['ui-only'].hasBackend, false);
  // Unlisted means no switch, so all three run even with an empty list.
  assert.deepStrictEqual(run(scanMods(dir), { enabledMods: [] }), ['bare', 'broken', 'no-version']);
  assert.deepStrictEqual(scanMods(path.join(dir, 'missing')), []);
});

test('adoptDefaultMods turns on a new enabledByDefault mod once, and never one the daemon offered before', () => {
  const mods = [
    mod('inbox', { manifest: { version: '1' } }),
    mod('tasks', { manifest: { version: '1', enabledByDefault: true } }),
    mod('fresh', { manifest: { version: '1', enabledByDefault: true, requires: ['dep'] } }),
    mod('dep', { manifest: { version: '1' } }),
    mod('quiet-new', { manifest: { version: '1' } }),
    mod('no-manifest', { manifest: null }),
  ];
  // tasks was offered and turned off since; fresh is new and on by default.
  const out = adoptDefaultMods(mods, { enabledMods: ['inbox'], knownMods: ['inbox', 'tasks'] });
  assert.deepStrictEqual(out.adopted.sort(), ['dep', 'fresh']);
  assert.deepStrictEqual(out.enabledMods.sort(), ['dep', 'fresh', 'inbox']);
  assert.deepStrictEqual(out.knownMods.sort(), ['dep', 'fresh', 'inbox', 'quiet-new', 'tasks']);

  // A second boot offers nothing.
  const again = adoptDefaultMods(mods, out);
  assert.deepStrictEqual(again.adopted, []);
  assert.deepStrictEqual(again.enabledMods, out.enabledMods);
});

test('adoptDefaultMods does nothing before a browser reports, and counts everything present as offered after', () => {
  const mods = [mod('tasks', { manifest: { version: '1', enabledByDefault: true } })];
  assert.deepStrictEqual(adoptDefaultMods(mods, { enabledMods: null, knownMods: null }),
    { enabledMods: null, knownMods: null, adopted: [] });
  // The browser's list already holds what its own first visit turned on, or what its user
  // turned off since: a reported list with no record of offers adopts nothing.
  assert.deepStrictEqual(adoptDefaultMods(mods, { enabledMods: [], knownMods: null }),
    { enabledMods: [], knownMods: ['tasks'], adopted: [] });
});

test('sanitizeModIds takes a list of mod ids, deduped, and rejects anything else', () => {
  assert.deepStrictEqual(sanitizeModIds(['inbox', 'app_store_search', 'inbox']), ['inbox', 'app_store_search']);
  assert.deepStrictEqual(sanitizeModIds([]), []);
  for (const bad of [null, 'inbox', [1], ['../etc'], ['a b'], ['.hidden'], [''], ['x'.repeat(129)]]) {
    assert.strictEqual(sanitizeModIds(bad), undefined, JSON.stringify(bad));
  }
});

test('GET /api/mods stamps backend after the manifest spread, so a mod cannot report its own', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');
  const push = src.match(/^\s*mods\.push\(\{ id, .*$/m);
  assert.ok(push, 'the GET /api/mods push line was not found — has the handler been rewritten?');
  assert.match(push[0], /\.\.\.manifest,.*\bbackend \}\);/);
});
