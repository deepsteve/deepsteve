// /mcp serves both MCP protocol eras from one endpoint and one tool list.
//
// 2026-07-28 removed the initialize handshake and protocol sessions; only the v2 SDK speaks it,
// and Claude Code does. 2025-era clients (Codex, older Claude Code) still open with `initialize`
// and hold an Mcp-Session-Id, and keep the v1 sessionful transport. This boots initMCP() with
// one scratch mod on a real port and drives it with both SDKs' own clients.
//
// Run: node --test test/unit/mcp-protocol-eras.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const { initMCP } = require('../../mcp-server.js');

// A scratch mod whose tools report what a real mod's handler gets from `extra`. The mods dir
// is outside the repo, so zod is required by absolute path.
const MOD_SOURCE = `
const { z } = require(${JSON.stringify(require.resolve('zod'))});
function init(context) {
  const probe = context.erasProbe;
  return {
    whoami: {
      description: 'Report the caller shellId and echo a string',
      schema: { echo: z.string() },
      handler: async ({ echo }, extra) => ({
        content: [{ type: 'text', text: JSON.stringify({
          shellId: extra.requestInfo.url.searchParams.get('shellId'),
          echo,
        }) }],
      }),
    },
    hold: {
      description: 'Hold until cancelled, like await_decision',
      schema: {},
      handler: (args, extra) => new Promise((resolve) => {
        probe.holding = true;
        extra.signal.addEventListener('abort', () => {
          probe.aborted = true;
          resolve({ content: [{ type: 'text', text: 'cancelled' }] });
        });
      }),
    },
  };
}
module.exports = { init, instructions: '  Use whoami to find out who you are.  ' };
`;

async function boot(t, { withSecurity = false, mcpLoadV2 } = {}) {
  const modsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-mcp-eras-'));
  fs.mkdirSync(path.join(modsDir, 'eras'));
  fs.writeFileSync(path.join(modsDir, 'eras', 'tools.js'), MOD_SOURCE);
  t.after(() => fs.rmSync(modsDir, { recursive: true, force: true }));

  // Filled in once the port is known; both legs read it per request or per session.
  const security = withSecurity ? { mcpAllowedHosts: [], allowedOrigins: new Set() } : undefined;
  const app = express();
  const logs = [];
  const erasProbe = { holding: false, aborted: false };
  await initMCP({ app, security, log: (...a) => logs.push(a.join(' ')), MODS_DIR: modsDir, erasProbe, mcpLoadV2 });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  if (security) {
    security.mcpAllowedHosts.push(`127.0.0.1:${port}`);
    security.allowedOrigins.add(`http://127.0.0.1:${port}`);
  }
  return { port, logs, erasProbe, url: (shellId) => new URL(`http://127.0.0.1:${port}/mcp?shellId=${shellId}`) };
}

// Records every exchange the client makes, so a test can see what went over the wire.
function recordingFetch(exchanges) {
  return async (url, init = {}) => {
    const res = await fetch(url, init);
    exchanges.push({
      method: init.method || 'GET',
      requestHeaders: new Headers(init.headers),
      body: typeof init.body === 'string' ? init.body : null,
      status: res.status,
      responseHeaders: res.headers,
    });
    return res;
  };
}

async function modernClient(url, exchanges = []) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'eras-modern', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(url, { fetch: recordingFetch(exchanges) }));
  // 'auto' falls back to the 2025 handshake without a word, which every test here would pass.
  assert.strictEqual(client.getNegotiatedProtocolVersion(), '2026-07-28');
  return client;
}

const parseText = (result) => JSON.parse(result.content[0].text);

test('a 2026-07-28 client is served statelessly, and its handler still sees its shellId', async (t) => {
  const { url, logs } = await boot(t);
  const exchanges = [];
  const client = await modernClient(url('shell-modern'), exchanges);
  t.after(() => client.close());

  const { tools } = await client.listTools();
  assert.deepStrictEqual(tools.map((x) => x.name).sort(), ['hold', 'whoami']);
  const whoami = tools.find((x) => x.name === 'whoami');
  assert.deepStrictEqual(whoami.inputSchema.required, ['echo'], 'the raw shape reached the wire as an object schema');

  const result = await client.callTool({ name: 'whoami', arguments: { echo: 'hi' } });
  assert.deepStrictEqual(parseText(result), { shellId: 'shell-modern', echo: 'hi' });

  // Arguments are validated against the mod's schema, as v1 validates them.
  let invalid;
  try { invalid = await client.callTool({ name: 'whoami', arguments: {} }); } catch (e) { invalid = { thrown: e }; }
  assert.ok(invalid.thrown || invalid.isError, `a call missing a required argument is refused: ${JSON.stringify(invalid)}`);

  assert.ok(exchanges.length > 0);
  for (const x of exchanges) {
    assert.strictEqual(x.method, 'POST', 'no GET stream and no DELETE in this era');
    assert.strictEqual(x.responseHeaders.get('mcp-session-id'), null, 'no session id is minted');
  }
  const call = exchanges.find((x) => x.requestHeaders.get('mcp-method') === 'tools/call');
  assert.ok(call, 'the tools/call went over the wire');
  assert.match(call.responseHeaders.get('content-type'), /text\/event-stream/, 'calls stream, so a held one carries keepalives');
  assert.ok(!logs.some((l) => /MCP: new session/.test(l)), logs.join('\n'));
});

test('2025-era clients still get a session, through the same endpoint', async (t) => {
  const { url, logs } = await boot(t);

  // v1's own client, as Codex and older Claude Code connect.
  const v1 = await import('@modelcontextprotocol/sdk/client/index.js');
  const v1Http = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const legacy = new v1.Client({ name: 'eras-v1', version: '1.0.0' });
  const legacyTransport = new v1Http.StreamableHTTPClientTransport(url('shell-v1'));
  await legacy.connect(legacyTransport);
  t.after(() => legacy.close());
  assert.ok(legacyTransport.sessionId, 'a 2025-era client is given a session');
  assert.deepStrictEqual(parseText(await legacy.callTool({ name: 'whoami', arguments: { echo: 'old' } })),
    { shellId: 'shell-v1', echo: 'old' });

  // v2's client in its default mode runs the plain 2025 handshake too.
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const v2Legacy = new Client({ name: 'eras-v2-legacy', version: '1.0.0' });
  await v2Legacy.connect(new StreamableHTTPClientTransport(url('shell-v2-legacy')));
  t.after(() => v2Legacy.close());
  assert.notStrictEqual(v2Legacy.getNegotiatedProtocolVersion(), '2026-07-28');
  assert.deepStrictEqual(parseText(await v2Legacy.callTool({ name: 'whoami', arguments: { echo: 'x' } })),
    { shellId: 'shell-v2-legacy', echo: 'x' });

  assert.strictEqual(logs.filter((l) => /MCP: new session/.test(l)).length, 2, logs.join('\n'));
});

test("a mod's instructions reach clients of both eras", async (t) => {
  const { url } = await boot(t);
  const modern = await modernClient(url('shell-instr'));
  t.after(() => modern.close());
  assert.strictEqual(modern.getInstructions(), 'Use whoami to find out who you are.');

  const v1 = await import('@modelcontextprotocol/sdk/client/index.js');
  const v1Http = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const legacy = new v1.Client({ name: 'eras-v1-instr', version: '1.0.0' });
  await legacy.connect(new v1Http.StreamableHTTPClientTransport(url('shell-instr-v1')));
  t.after(() => legacy.close());
  assert.strictEqual(legacy.getInstructions(), 'Use whoami to find out who you are.');
});

test('cancelling a held 2026-07-28 call aborts the handler signal', async (t) => {
  const { url, erasProbe } = await boot(t);
  const client = await modernClient(url('shell-hold'));
  t.after(() => client.close());

  const ac = new AbortController();
  const call = client.callTool({ name: 'hold', arguments: {} }, { signal: ac.signal }).catch((e) => e);
  const until = async (cond, what) => {
    const deadline = Date.now() + 5000;
    while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.ok(cond(), what);
  };
  await until(() => erasProbe.holding, 'the hold reached its handler');
  ac.abort();
  await until(() => erasProbe.aborted, 'the handler saw the cancel');
  await call;
});

// Replays a recorded modern request with chosen Host/Origin headers.
function replay(port, exchange, headers) {
  return new Promise((resolve, reject) => {
    const h = Object.fromEntries(exchange.requestHeaders.entries());
    Object.assign(h, headers);
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp?shellId=replay', method: 'POST', headers: h }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end(exchange.body);
  });
}

test('a 2026-07-28 request with a foreign Host or Origin is refused, as v1 refuses one', async (t) => {
  const { port, url, logs } = await boot(t, { withSecurity: true });
  const exchanges = [];
  const client = await modernClient(url('shell-guard'), exchanges);
  t.after(() => client.close());
  await client.listTools();
  const list = exchanges.find((x) => x.requestHeaders.get('mcp-method') === 'tools/list');
  assert.ok(list && list.body, 'recorded a modern tools/list');

  const ok = await replay(port, list, { origin: `http://127.0.0.1:${port}` });
  assert.strictEqual(ok.status, 200, `the replay itself is a valid request: ${ok.body}`);

  const badOrigin = await replay(port, list, { origin: 'http://evil.example' });
  assert.strictEqual(badOrigin.status, 403, badOrigin.body);
  assert.match(badOrigin.body, /Invalid Origin header/);

  const badHost = await replay(port, list, { host: `evil.example:${port}` });
  assert.strictEqual(badHost.status, 403, badHost.body);
  assert.match(badHost.body, /Invalid Host header/);

  assert.ok(logs.some((l) => /Invalid Origin header: http:\/\/evil\.example/.test(l)), logs.join('\n'));
});

// restart.sh restarts on the previous node_modules when its npm install fails, so a deploy can
// land this code without the v2 packages. That must cost 2026-07-28 only: every mod's tools
// stay reachable to every client, which all still speak a 2025-era revision.
test('without the v2 SDK, /mcp still serves every client on the 2025 protocol', async (t) => {
  const { url, logs } = await boot(t, {
    mcpLoadV2: () => Promise.reject(new Error("Cannot find module '@modelcontextprotocol/server'")),
  });
  assert.ok(logs.some((l) => /v2 SDK did not load .*2025-era clients only/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /registered tool "whoami"/.test(l)), 'mods still load');

  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'eras-fallback', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(url('shell-fallback')));
  t.after(() => client.close());
  assert.strictEqual(client.getNegotiatedProtocolVersion(), '2025-11-25', 'an auto client falls back, as it did before');
  assert.deepStrictEqual(parseText(await client.callTool({ name: 'whoami', arguments: { echo: 'still' } })),
    { shellId: 'shell-fallback', echo: 'still' });
});
