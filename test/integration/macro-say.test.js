// POST /api/shells/:id/say, which a macro's `say(text)` uses.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const { WsClient, cleanupSessions, personHeaders, BASE_URL, AUTH_TOKEN } = require('../helpers/ws-client');

const say = (id, text, headers = personHeaders()) => fetch(`${BASE_URL}/api/shells/${id}/say`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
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

  it('refuses the token agents hold, and a page that is not ours', async () => {
    const tab = new WsClient();
    clients.push(tab);
    await tab.connect({ new: '1', agentType: 'terminal', cwd: '/tmp' });
    assert.strictEqual((await say(tab.sessionId, 'x', { Authorization: `Bearer ${AUTH_TOKEN}` })).status, 403);
    const { Origin, ...cookieOnly } = personHeaders();
    assert.strictEqual((await say(tab.sessionId, 'x', cookieOnly)).status, 403);
    assert.strictEqual((await say(tab.sessionId, 'x', { ...cookieOnly, Origin: 'http://evil.example' })).status, 403);
  });

  it('drops control characters', async () => {
    const tab = new WsClient();
    clients.push(tab);
    await tab.connect({ new: '1', agentType: 'terminal', cwd: '/tmp' });
    // Kept, the ^C would throw away the first half of the line.
    assert.strictEqual((await say(tab.sessionId, 'echo kept\x03_$((6*7))\x1b')).status, 200);
    await tab.waitForOutput(/kept_42/, 15000);
    assert.strictEqual((await say(tab.sessionId, '\x03\x1b')).status, 400);
  });

  it('refuses a tab that is gone, and empty text', async () => {
    const tab = new WsClient();
    clients.push(tab);
    await tab.connect({ new: '1', agentType: 'terminal', cwd: '/tmp' });
    assert.strictEqual((await say(tab.sessionId, '  ')).status, 400);
    assert.strictEqual((await say('nope0000', 'hi')).status, 404);
  });
});
