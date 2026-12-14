// initMCP starts only the backends (tools.js) of mods that are on, or switched on alone, and
// startWantedBackends() starts one switched on while the daemon runs (docs/mods.md#backends).
// Boots initMCP() over scratch mods on a real port, as mcp-protocol-eras.test.js does.
//
// Run: node --test test/unit/mcp-backends.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const { initMCP, getModTools, isBackendStarted, startWantedBackends } = require('../../mcp-server.js');

// Every scratch tools.js reports here: once when it is required, once per init().
globalThis.__dsBackendProbe = [];

const toolsSource = (id, { throwInInit = false } = {}) => `
const { z } = require(${JSON.stringify(require.resolve('zod'))});
globalThis.__dsBackendProbe.push(${JSON.stringify(`${id}:required`)});
function init() {
  globalThis.__dsBackendProbe.push(${JSON.stringify(`${id}:init`)});
  ${throwInInit ? "throw new Error('init failed on purpose');" : ''}
  return {
    ${id.replace(/-/g, '_')}_ping: {
      description: 'Answer from ${id}',
      schema: { echo: z.string().optional() },
      handler: async () => ({ content: [{ type: 'text', text: ${JSON.stringify(id)} }] }),
    },
  };
}
function registerRoutes(app) {
  app.get(${JSON.stringify(`/api/${id}`)}, (req, res) => res.json({ from: ${JSON.stringify(id)} }));
}
module.exports = { init, registerRoutes };
`;

async function boot(t, settings, specs) {
  const modsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-mcp-backends-'));
  t.after(() => fs.rmSync(modsDir, { recursive: true, force: true }));
  for (const [id, spec] of Object.entries(specs)) {
    fs.mkdirSync(path.join(modsDir, id));
    if (spec.manifest !== null) fs.writeFileSync(path.join(modsDir, id, 'mod.json'), JSON.stringify({ version: '1.0.0', ...spec.manifest }));
    fs.writeFileSync(path.join(modsDir, id, 'tools.js'), toolsSource(id, spec));
  }
  globalThis.__dsBackendProbe = [];
  const app = express();
  const logs = [];
  await initMCP({ app, log: (...a) => logs.push(a.join(' ')), MODS_DIR: modsDir, settings });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, logs, probe: () => globalThis.__dsBackendProbe };
}

async function listTools(base) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'backends', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?shellId=t`)));
  try {
    return (await client.listTools()).tools.map((x) => x.name).sort();
  } finally {
    await client.close();
  }
}

const status = async (url) => (await fetch(url)).status;

test('a mod that is off is never required: no tools, no routes, no init', async (t) => {
  const settings = { enabledMods: ['inbox'], modBackendsOn: [] };
  const { base, logs, probe } = await boot(t, settings, {
    inbox: {},
    deploys: {},
    'helper-lib': { manifest: null },
  });

  assert.deepStrictEqual(probe().filter((p) => p.startsWith('deploys')), [], 'deploys/tools.js was required');
  assert.ok(probe().includes('inbox:init') && probe().includes('helper-lib:init'), probe().join(', '));
  assert.ok(isBackendStarted('inbox') && isBackendStarted('helper-lib'));
  assert.ok(!isBackendStarted('deploys'));
  assert.deepStrictEqual(getModTools('deploys'), []);
  assert.strictEqual(await status(`${base}/api/inbox`), 200);
  assert.strictEqual(await status(`${base}/api/deploys`), 404);
  assert.deepStrictEqual(await listTools(base), ['helper_lib_ping', 'inbox_ping']);
  assert.ok(logs.some((l) => /mod "deploys" is off/.test(l)), logs.join('\n'));
});

test('switching a backend on starts it now, once, and its tools reach the next client', async (t) => {
  const settings = { enabledMods: ['inbox'], modBackendsOn: [] };
  const { base, probe } = await boot(t, settings, { inbox: {}, deploys: {}, simeon: {} });
  assert.deepStrictEqual(startWantedBackends(), [], 'nothing new is wanted yet');

  settings.modBackendsOn = ['deploys'];   // what POST /api/settings does, in place
  assert.deepStrictEqual(startWantedBackends(), ['deploys']);
  assert.deepStrictEqual(startWantedBackends(), [], 'a started backend is not started again');
  assert.deepStrictEqual(probe().filter((p) => p === 'deploys:init'), ['deploys:init']);
  assert.ok(isBackendStarted('deploys'));
  assert.deepStrictEqual(getModTools('deploys').map((x) => x.name), ['deploys_ping']);
  assert.strictEqual(await status(`${base}/api/deploys`), 200);
  assert.deepStrictEqual(await listTools(base), ['deploys_ping', 'inbox_ping']);

  // Enabling the mod itself works the same way.
  settings.enabledMods = ['inbox', 'simeon'];
  assert.deepStrictEqual(startWantedBackends(), ['simeon']);
  assert.strictEqual(await status(`${base}/api/simeon`), 200);

  // Switching off cannot stop what a tools.js started: it runs until the next restart.
  settings.modBackendsOn = [];
  settings.enabledMods = ['inbox'];
  assert.deepStrictEqual(startWantedBackends(), []);
  assert.ok(isBackendStarted('deploys') && isBackendStarted('simeon'));
});

test('a backend whose init() throws is tried once, at boot or when switched on', async (t) => {
  const settings = { enabledMods: [], modBackendsOn: [] };
  const { base, logs, probe } = await boot(t, settings, { flaky: { throwInInit: true }, other: {} });
  settings.modBackendsOn = ['flaky'];
  assert.deepStrictEqual(startWantedBackends(), []);
  assert.deepStrictEqual(startWantedBackends(), []);
  assert.deepStrictEqual(probe().filter((p) => p === 'flaky:init'), ['flaky:init']);
  assert.ok(!isBackendStarted('flaky'));
  assert.ok(logs.some((l) => /failed to load tools from mod "flaky"/.test(l)), logs.join('\n'));
  assert.deepStrictEqual(await listTools(base), []);
});

test('with no list reported yet, every backend runs, as before', async (t) => {
  const { base } = await boot(t, { enabledMods: null, modBackendsOn: [] }, { inbox: {}, deploys: {} });
  assert.deepStrictEqual(await listTools(base), ['deploys_ping', 'inbox_ping']);
});
