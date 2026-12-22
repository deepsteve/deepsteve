// POST /api/shells/:id/say, which a macro's `say(text)` uses.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const { WsClient, cleanupSessions, BASE_URL, AUTH_TOKEN } = require('../helpers/ws-client');

const say = (id, text) => fetch(`${BASE_URL}/api/shells/${id}/say`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
  body: JSON.stringify({ text }),
});

describe('say', () => {
  const clients = [];
  afterEach(async () => { await cleanupSessions(clients, []); clients.length = 0; });

  it('runs text as commands in a plain terminal, one line each, in order', async () => {
    const tab = new WsClient();
    clients.push(tab);
    await tab.connect({ new: '1', agentType: 'terminal', cwd: '/tmp' });
    // Only the shell can turn these into 42 and 43, so an echo of the line can't match.
    assert.strictEqual((await say(tab.sessionId, 'echo first_$((6*7))')).status, 200);
    assert.strictEqual((await say(tab.sessionId, 'echo second_$((6*7+1))')).status, 200);
    const out = await tab.waitForOutput(/first_42[\s\S]*second_43/, 15000);
    assert.match(out, /second_43/);
  });

  it('refuses a tab that is gone, and empty text', async () => {
    const tab = new WsClient();
    clients.push(tab);
    await tab.connect({ new: '1', agentType: 'terminal', cwd: '/tmp' });
    assert.strictEqual((await say(tab.sessionId, '  ')).status, 400);
    assert.strictEqual((await say('nope0000', 'hi')).status, 404);
  });
});
