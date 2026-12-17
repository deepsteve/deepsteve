const path = require('path');
const { randomUUID } = require('crypto');
const { scanMods, backendsToRun } = require('./mod-backends');

// The single source of truth for "which MCP tools exist, and what does each one say".
// Populated by initMCP() as each mod's tools.js is loaded, and read back by server.js's
// GET /api/mods (#644) — which used to ship a hand-maintained second copy out of every
// mod.json. Being hand-maintained, that copy rotted: 48 names declared against 55 really
// registered, with descriptions rewritten independently on each side.
//
// Module scope rather than a closure inside initMCP: mcp-server.js is required exactly
// once (server.js:10), so this IS a singleton, and the accessor stays correct if initMCP
// is ever made re-runnable. Arrays are handed out uncopied — GET /api/mods spreads them
// straight into JSON and never mutates them.
const modToolIndex = new Map();   // modId (directory name) → [{ name, description }]
let mcpReady = false;

// Which backends (tools.js) this boot has started, and how to start the rest that are now
// wanted. A mod that is switched off is never required at all (mod-backends.js says which).
// Starting is the only direction there is: nothing can stop the timers and subscriptions a
// tools.js began, so a backend switched off keeps running until the next restart.
const startedBackends = new Set();
let startWanted = () => [];

/**
 * The tools a mod's tools.js registered, in registration order. Total: returns [] for a
 * mod with no tools.js, for an unknown mod, and for EVERY mod until initMCP() has
 * finished — it is async (dynamic import of the ESM-only SDK), so ask isMcpReady() when
 * the difference between "no tools" and "not scanned yet" matters.
 */
function getModTools(modId) {
  return modToolIndex.get(modId) || [];
}

/** False until initMCP() has finished scanning mods and the index is complete. */
function isMcpReady() {
  return mcpReady;
}

/** True once this mod's tools.js has been started in this daemon's life. */
function isBackendStarted(modId) {
  return startedBackends.has(modId);
}

/**
 * Start every backend the settings now want that is not running yet, and return the ids
 * started. A no-op before initMCP() has finished; each backend gets one attempt per boot, so a
 * tools.js whose init() threw is not run twice.
 */
function startWantedBackends() {
  return startWanted();
}

// Both SDKs' default cap on a POST body.
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Initialize MCP server with Streamable HTTP transport.
 * Scans mods for tools.js files and mounts /mcp on the Express app, serving every protocol
 * revision a client may speak:
 *
 * - 2026-07-28 (the current spec) has no initialize handshake and no protocol sessions: each
 *   request carries its own version and client capabilities. Only the v2 SDK
 *   (@modelcontextprotocol/server) speaks it. Claude Code speaks it.
 * - 2025-era revisions open with `initialize` and hold an Mcp-Session-Id plus a GET
 *   notification stream. The v1 SDK (@modelcontextprotocol/sdk) keeps serving those exactly as
 *   before, session keepalive pings included; Codex and older Claude Code land here.
 *
 * Each POST is classified by the v2 SDK's own isLegacyRequest(), the code its handler runs to
 * make that decision, so the router can never disagree with it. The tool set is one list
 * registered on both.
 */
async function initMCP(context) {
  const { app, security, broadcast, log, MODS_DIR } = context;

  // v1, for 2025-era clients.
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  // v2, for 2026-07-28. Never fatal: restart.sh restarts on the previous node_modules when
  // its npm install fails, and a throw here would take every mod's tools and REST routes
  // with it. Without v2, /mcp serves 2025-era clients only, which every client still speaks.
  // `mcpLoadV2` exists for test/unit/mcp-protocol-eras.test.js.
  const loadV2 = context.mcpLoadV2
    || (() => Promise.all([import('@modelcontextprotocol/server'), import('@modelcontextprotocol/node')]));
  let v2 = null;
  let toNodeHandler;
  let toWebRequest;
  try {
    let node;
    [v2, node] = await loadV2();
    ({ toNodeHandler, toWebRequest } = node);
  } catch (e) {
    v2 = null;
    log(`MCP: WARNING the v2 SDK did not load (${e.message}), so /mcp serves 2025-era clients only`);
  }
  const { z } = require('zod');

  // Collect tool definitions from mods that have a tools.js file
  const modTools = {};  // { toolName: { description, schema, handler } }
  const toolOwner = new Map();  // toolName → modId, for the collision warning below
  const modInstructions = new Map();  // modId → its `instructions` export, from started backends only
  // Read when a server is built, so a backend started after boot is included from then on.
  const serverOptions = () => {
    const text = [...modInstructions.values()].join('\n\n');
    return text ? { instructions: text } : {};
  };

  // Cheap insurance if initMCP is ever called twice: a mod deleted since the last scan
  // must not linger in the index.
  modToolIndex.clear();
  mcpReady = false;
  startedBackends.clear();
  const attempted = new Set();

  // Read live: POST /api/settings mutates this object in place. A caller with no settings
  // (the unit tests) has no list of mods that are on, so every backend runs, as on an install
  // no browser has reported to yet.
  const settings = context.settings || {};
  const wantedBackends = (mods = scanMods(MODS_DIR)) => backendsToRun(mods, {
    enabledMods: settings.enabledMods ?? null,
    modBackendsOn: settings.modBackendsOn || [],
  });

  // Require one mod's tools.js and register its tools and routes. Returns the tool names it
  // registered, or null when it failed.
  function startBackend(modId) {
    attempted.add(modId);
    const toolsPath = path.resolve(MODS_DIR, modId, 'tools.js');
    const names = [];
    try {
      const mod = require(toolsPath);
      if (typeof mod.init === 'function') {
        const tools = mod.init(context);
        const declared = [];
        for (const [name, def] of Object.entries(tools)) {
          // A collision used to be invisible-but-consistent. Now that /api/mods reports
          // per-mod ownership it would list one name under two mods while only one is
          // reachable, so say so. Log, never throw: the catch below is per-mod, so a
          // throw here would silently drop the whole mod — far worse than a warning.
          if (toolOwner.has(name)) {
            log(`MCP: WARNING mod "${modId}" registers tool "${name}", already registered by mod "${toolOwner.get(name)}" — the later load wins, and mods load in readdir order, so which one is live is not stable`);
          }
          modTools[name] = def;
          toolOwner.set(name, modId);
          declared.push({ name, description: def.description || '' });
          names.push(name);
          log(`MCP: registered tool "${name}" from mod "${modId}"`);
        }
        // Set even when empty, so "has tools.js but exports nothing" is recorded.
        modToolIndex.set(modId, declared);
      }
      // A mod's word on when to reach for its tools. It joins the server's instructions, which
      // a client puts in the agent's system prompt, so it is paid on every turn: keep it short.
      if (typeof mod.instructions === 'string' && mod.instructions.trim()) {
        modInstructions.set(modId, mod.instructions.trim());
      }
      startedBackends.add(modId);
      if (typeof mod.registerRoutes === 'function') {
        mod.registerRoutes(app, context);
        log(`MCP: registered REST routes from mod "${modId}"`);
      }
      return names;
    } catch (e) {
      log(`MCP: failed to load tools from mod "${modId}":`, e.message);
      return startedBackends.has(modId) ? names : null;
    }
  }

  const mods = scanMods(MODS_DIR);
  const bootWanted = wantedBackends(mods);
  for (const { id, hasBackend } of mods) {
    if (!hasBackend) continue;
    if (!bootWanted.has(id)) {
      log(`MCP: mod "${id}" is off, so its backend (tools.js) is not started`);
      continue;
    }
    startBackend(id);
  }

  // The index is complete here — registerRoutes adds REST routes, never tools.
  mcpReady = true;

  if (Object.keys(modTools).length === 0) {
    log('MCP: no mod tools found, MCP endpoint will have no tools');
  }

  // 2025-era session management (v1): one McpServer+transport per Mcp-Session-Id.
  // 2026-07-28 has no sessions, so none of this, keepalive included, applies to it.
  const sessions = new Map(); // sessionId → { server, transport, keepalive, pingFailures }

  // Claude Code puts a read timeout on the GET notification stream (358s measured on 2.1.283:
  // "SSE stream disconnected: TimeoutError"), and counts it as a transport error: 90s later it
  // declares every tool call still running on this server lost, though each call's own stream
  // is fine. acquire_lock waits and await_decision holds for as long as a person takes, so the
  // stream must never go quiet. A ping is a request the client has to answer, and it rides
  // that stream. A client that stops answering is left alone after three misses.
  // `mcpKeepaliveMs` exists for test/unit/mcp-keepalive.test.js.
  const KEEPALIVE_MS = context.mcpKeepaliveMs || 60_000;
  const KEEPALIVE_MAX_MISSES = 3;
  function scheduleKeepalive(sessionId) {
    const s = sessions.get(sessionId);
    if (!s) return;
    s.keepalive = setTimeout(async () => {
      const cur = sessions.get(sessionId);
      if (cur !== s) return;
      try {
        await s.server.server.ping();
        s.pingFailures = 0;
      } catch (e) {
        s.pingFailures = (s.pingFailures || 0) + 1;
        if (s.pingFailures >= KEEPALIVE_MAX_MISSES) {
          log(`MCP: session ${sessionId} missed ${KEEPALIVE_MAX_MISSES} keepalive pings (${e.message}) — no more pings`);
          return;
        }
      }
      scheduleKeepalive(sessionId);
    }, KEEPALIVE_MS);
    if (s.keepalive.unref) s.keepalive.unref();
  }

  function createSession() {
    const server = new McpServer({
      name: 'deepsteve',
      version: '1.0.0',
    }, serverOptions());

    // Register all mod tools on this server instance
    for (const [name, def] of Object.entries(modTools)) {
      server.tool(name, def.description, def.schema, def.handler);
    }

    // Defense-in-depth mirroring the MCP SDK's DNS-rebinding fix (#536). allowedHosts must be
    // port-qualified — the SDK matches the FULL Host header exactly; Origin is validated only when
    // present, so Origin-less agent clients still pass. The Express Host guard + token gate that
    // already run ahead of /mcp remain the primary controls.
    const dnsProtect = security ? {
      enableDnsRebindingProtection: true,
      allowedHosts: security.mcpAllowedHosts,
      allowedOrigins: [...security.allowedOrigins],
    } : {};
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      ...dnsProtect,
    });

    server.connect(transport);
    return { server, transport };
  }

  // ── 2026-07-28 ──────────────────────────────────────────────────────────────────────────
  // createMcpHandler builds a fresh server per HTTP request, so the schemas are wrapped once
  // per change to the tool set rather than on every call. Mods declare zod raw shapes, which
  // v1 wrapped implicitly. Rebuilt when a backend starts after boot.
  let modernTools = [];
  const refusedByModern = new Set();  // tool names a backend started after boot brought, refused by v2
  function wrapModernTools() {
    return Object.entries(modTools).filter(([name]) => !refusedByModern.has(name)).map(([name, def]) => ({
      name,
      handler: def.handler,
      config: {
        description: def.description,
        inputSchema: def.schema && typeof def.schema.safeParse === 'function' ? def.schema : z.object(def.schema || {}),
      },
    }));
  }

  // Every handler was written against v1's `extra` and reads two things from it: the caller's
  // `?shellId=` (requestInfo.url, via project-scope.js) and the cancel signal. Give it that
  // shape rather than teaching every mod a second one.
  function v1Extra(ctx) {
    const req = ctx.http && ctx.http.req;
    return {
      signal: ctx.mcpReq.signal,
      requestInfo: req ? { url: new URL(req.url), headers: Object.fromEntries(req.headers.entries()) } : undefined,
    };
  }

  function createModernServer() {
    const server = new v2.McpServer({ name: 'deepsteve', version: '1.0.0' }, serverOptions());
    for (const t of modernTools) {
      server.registerTool(t.name, t.config, (args, ctx) => t.handler(args, v1Extra(ctx)));
    }
    return server;
  }

  // null when the v2 SDK is missing or will not take the tool set; /mcp then serves 2025-era
  // clients only, exactly as before 2026-07-28 support existed.
  const serveModern = v2 ? buildModernHandler() : null;

  function buildModernHandler() {
    try {
      const handler = modernHandler();
      log('MCP: serving protocol 2026-07-28 and 2025-era clients');
      return handler;
    } catch (e) {
      log(`MCP: WARNING 2026-07-28 serving failed to start (${e.message}), so /mcp serves 2025-era clients only`);
      return null;
    }
  }

  function modernHandler() {
    modernTools = wrapModernTools();
    // Built once here so a tool the v2 SDK refuses fails at boot, not on every request.
    createModernServer();

    const reportError = (e) => log(`MCP: ${e && e.message ? e.message : e}`);
    const modern = v2.createMcpHandler(createModernServer, {
      // The router below sends 2025-era traffic to v1, so this handler never serves it.
      legacy: 'reject',
      // Always stream. A held call (await_decision, acquire_lock) emits nothing until a person
      // acts, and under 'auto' that response would stay a silent JSON body for as long as they
      // take. As SSE it carries a keepalive comment every 15s.
      responseMode: 'sse',
      onerror: reportError,
      logger: { warn: (...a) => log('MCP:', ...a) },
    });
    return toNodeHandler(modern, { onerror: reportError });
  }

  // createMcpHandler checks neither Host nor Origin. v1's transport does (dnsProtect above),
  // so check the same lists with the same exact matching, and both eras refuse alike.
  function rebindingRejection(req) {
    if (!security) return null;
    const host = req.headers.host;
    if (!host || !security.mcpAllowedHosts.includes(host)) return `Invalid Host header: ${host}`;
    const origin = req.headers.origin;
    if (origin && !security.allowedOrigins.has(origin)) return `Invalid Origin header: ${origin}`;
    return null;
  }

  function sendJsonRpcError(res, status, code, message) {
    res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
  }

  // server.js leaves /mcp unparsed, because the SDKs read their own bodies. Classifying a
  // request needs its body, so it is read once here and handed to whichever SDK serves it.
  // An app that already parsed it (the unit tests use express.json()) is taken at its word.
  async function readJsonBody(req) {
    if (req.body !== undefined) return { body: req.body };
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return { tooLarge: true };
      chunks.push(chunk);
    }
    try {
      return { body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    } catch {
      return { invalid: true };
    }
  }

  // POST /mcp — main MCP endpoint, both eras
  app.post('/mcp', async (req, res) => {
    try {
      if (!serveModern) return await serveLegacyPost(req, res, req.body);
      // A non-JSON POST goes to v1 unread, which refuses it with the 415 it always has.
      if (!v2.isJsonContentType(req.headers['content-type'])) return await serveLegacyPost(req, res, undefined);
      const read = await readJsonBody(req);
      if (read.tooLarge) return sendJsonRpcError(res, 413, -32000, `Request body exceeds ${MAX_BODY_BYTES} bytes`);
      if (read.invalid) return sendJsonRpcError(res, 400, -32700, 'Parse error: Invalid JSON');
      if (await v2.isLegacyRequest(await toWebRequest(req, read.body), read.body)) {
        return await serveLegacyPost(req, res, read.body);
      }
      const rejected = rebindingRejection(req);
      if (rejected) {
        log(`MCP: ${rejected}`);
        return sendJsonRpcError(res, 403, -32000, rejected);
      }
      await serveModern(req, res, read.body);
    } catch (e) {
      log(`MCP: POST failed: ${e && e.stack ? e.stack : e}`);
      if (!res.headersSent) sendJsonRpcError(res, 500, -32603, 'Internal error');
    }
  });

  // ── 2025-era ────────────────────────────────────────────────────────────────────────────
  async function serveLegacyPost(req, res, body) {
    const sessionId = req.headers['mcp-session-id'];

    if (sessionId && sessions.has(sessionId)) {
      // Existing session — route to its transport
      const { transport } = sessions.get(sessionId);
      await transport.handleRequest(req, res, body);
      return;
    }

    if (sessionId && !sessions.has(sessionId)) {
      log(`MCP: stale session ${sessionId}, creating new session`);
    }

    // No session ID or stale session — create new session
    const { server, transport } = createSession();

    // Capture the session ID after the transport generates it
    const origSetHeader = res.setHeader.bind(res);
    let capturedSessionId = null;
    res.setHeader = function(name, value) {
      if (name.toLowerCase() === 'mcp-session-id') {
        capturedSessionId = value;
      }
      return origSetHeader(name, value);
    };

    await transport.handleRequest(req, res, body);

    if (capturedSessionId) {
      sessions.set(capturedSessionId, { server, transport });
      scheduleKeepalive(capturedSessionId);
      log(`MCP: new session ${capturedSessionId}`);
    }
  }

  // GET and DELETE exist only in the 2025 era: 2026-07-28 has no notification stream and no
  // session to end.

  // GET /mcp — SSE stream for server→client notifications
  app.get('/mcp', async (req, res) => {
    const sessionId = req.headers['mcp-session-id'];
    if (!sessionId || !sessions.has(sessionId)) {
      // Stale or missing session — tell client to re-initialize
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const { transport } = sessions.get(sessionId);
    await transport.handleRequest(req, res, req.body);
  });

  // DELETE /mcp — session teardown
  app.delete('/mcp', async (req, res) => {
    const sessionId = req.headers['mcp-session-id'];
    if (sessionId && sessions.has(sessionId)) {
      const { transport, keepalive } = sessions.get(sessionId);
      clearTimeout(keepalive);
      await transport.handleRequest(req, res);
      sessions.delete(sessionId);
      log(`MCP: session ${sessionId} deleted`);
    } else {
      // Stale session — nothing to clean up, just ack
      res.status(200).end();
    }
  });

  // Switching a mod on starts its backend now rather than at the next restart, so its page
  // finds its routes. Its tools reach a 2026-07-28 client on its next request and a 2025-era
  // client in its next session; an agent already running keeps the list it read at startup.
  startWanted = () => {
    if (!mcpReady) return [];
    const started = [];
    for (const id of wantedBackends()) {
      if (attempted.has(id)) continue;
      const names = startBackend(id);
      if (!names) continue;
      started.push(id);
      log(`MCP: started the backend of mod "${id}", switched on while the daemon runs`);
      if (!serveModern || names.length === 0) continue;
      modernTools = wrapModernTools();
      try {
        createModernServer();
      } catch (e) {
        // At boot this would turn 2026-07-28 serving off; here it would break every tool, so
        // drop this mod's tools from that era instead.
        for (const name of names) refusedByModern.add(name);
        modernTools = wrapModernTools();
        log(`MCP: WARNING mod "${id}"'s tools were refused by the 2026-07-28 server (${e.message}), so only 2025-era clients get them`);
      }
    }
    return started;
  };

  log(`MCP: server initialized with ${Object.keys(modTools).length} tools`);
}

module.exports = { initMCP, getModTools, isMcpReady, isBackendStarted, startWantedBackends };
