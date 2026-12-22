// Agent Chat's resource locks across a daemon restart. A restart is simulated by dropping the
// module from the require cache and initialising it again against the same scratch
// DEEPSTEVE_HOME, on a mocked clock so no test waits out a real timeout.
//
// Run: node --test test/unit/agent-chat-locks.test.js

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-locks-'));
process.env.DEEPSTEVE_HOME = HOME;
const LOCKS_FILE = path.join(HOME, 'agent-chat-locks.json');
const TOOLS = require.resolve('../../mods/agent-chat/tools.js');
const MIN = 60_000;
const START = Date.UTC(2026, 0, 1);

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

beforeEach(() => {
  for (const f of fs.readdirSync(HOME)) fs.rmSync(path.join(HOME, f));
});

// `downMs` passes with no daemon running. mock.timers.reset() drops the old process's timers.
function boot(t, { downMs = 0, at = START } = {}) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: at + downMs });
  delete require.cache[TOOLS];
  const logs = [];
  const tools = require(TOOLS).init({ broadcast() {}, log: m => logs.push(m) });
  const text = async p => (await p).content[0].text;
  return {
    logs,
    acquire: (requester, timeout_ms) => text(tools.acquire_lock.handler({ resource: 'headset', requester, timeout_ms })),
    release: requester => text(tools.release_lock.handler({ resource: 'headset', requester })),
    status: () => text(tools.lock_status.handler({ resource: 'headset' })),
    channel: () => text(tools.read_messages.handler({ channel: 'locks' })),
  };
}

test('a held lock survives a restart, keeps its deadline, and a retry queues behind it', async (t) => {
  let d = boot(t);
  await d.acquire('first', 45 * MIN);
  d.acquire('second', 45 * MIN); // queued; this call dies with the old process
  t.mock.timers.tick(11 * MIN);

  d = boot(t, { at: Date.now(), downMs: MIN });
  assert.match(await d.status(), /held by first for 720s \(auto-releases at 2700s\)$/);
  assert.match(await d.channel(), /\[restored\] first still holds lock on `headset`.*auto-releases in 1980s/);

  let granted = null;
  d.acquire('second', 45 * MIN).then(r => { granted = r; });
  assert.match(await d.status(), /held by first[^]*1\. second/);

  t.mock.timers.tick(33 * MIN - 1);
  await null;
  assert.match(await d.status(), /held by first/, 'not released before the original deadline');
  t.mock.timers.tick(1);
  assert.match(await d.status(), /held by second/);
  assert.match(granted, /acquired \(was queued\)/);
  assert.match(await d.channel(), /\[auto-released\] first's lock/);

  // The lock handed over from the queue is saved too.
  d = boot(t, { at: Date.now() });
  assert.match(await d.status(), /held by second/);
});

test('the restored holder can release its lock, and it stays released', async (t) => {
  let d = boot(t);
  await d.acquire('first', 45 * MIN);
  d = boot(t, { at: Date.now() });
  assert.match(await d.release('first'), /released/);
  d = boot(t, { at: Date.now() });
  assert.match(await d.status(), /No active lock/);
});

test('a lock whose deadline passed while the server was down is let go, and the channel says so', async (t) => {
  let d = boot(t);
  await d.acquire('first', 5 * MIN);
  d = boot(t, { at: Date.now(), downMs: 5 * MIN });
  assert.match(await d.status(), /No active lock/);
  assert.match(await d.channel(), /\[auto-released\] first's lock on `headset` expired while the server was down/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(LOCKS_FILE, 'utf8')).locks, []);
  assert.match(await d.acquire('second'), /acquired/);
});

test('a missing or damaged locks file starts with no locks', async (t) => {
  assert.deepStrictEqual(boot(t).logs, [], 'a first run is not an error');
  for (const bad of ['{', 'null', '{"locks":[null,{"resource":"headset"}]}']) {
    fs.writeFileSync(LOCKS_FILE, bad);
    assert.match(await boot(t).status(), /No active lock/);
  }
});
