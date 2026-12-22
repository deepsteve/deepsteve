const { describe, it } = require('node:test');
const assert = require('node:assert');
const { httpGet, httpPost, personHeaders, BASE_URL, AUTH_TOKEN } = require('../helpers/ws-client');

describe('Settings API', () => {
  it('POST /api/settings updates a setting', async () => {
    // Get current settings first
    const before = await httpGet('/api/settings');
    const originalValue = before.commandPaletteEnabled;

    // Toggle the setting
    const newValue = !originalValue;
    await httpPost('/api/settings', { commandPaletteEnabled: newValue });

    // Verify the change
    const after = await httpGet('/api/settings');
    assert.strictEqual(after.commandPaletteEnabled, newValue, 'setting should be updated');

    // Restore original
    await httpPost('/api/settings', { commandPaletteEnabled: originalValue });
  });

  it('GET /api/settings returns expected default keys', async () => {
    const settings = await httpGet('/api/settings');
    const expectedKeys = ['engine', 'commandPaletteEnabled', 'commandPaletteShortcut'];
    for (const key of expectedKeys) {
      assert.ok(key in settings, `settings should contain "${key}"`);
    }
  });

  it('POST /api/settings warns when enabledAgents items are pruned (#519)', async () => {
    const original = (await httpGet('/api/settings')).enabledAgents;

    // A stale/unknown agent id (like the issue's leftover "gemini") is pruned by
    // the itemEnum filter — the response must say so instead of dropping it silently.
    const resp = await httpPost('/api/settings', { enabledAgents: [...original, 'gemini'] });
    assert.ok(Array.isArray(resp.warnings), 'response should carry a warnings array');
    assert.ok(resp.warnings.some(w => w.includes('enabledAgents') && w.includes('gemini')),
      `warnings should name the dropped item, got: ${JSON.stringify(resp.warnings)}`);
    assert.deepStrictEqual(resp.enabledAgents, original, 'unknown id is pruned from the stored value');

    // A clean save carries no warnings key at all.
    const clean = await httpPost('/api/settings', { enabledAgents: original });
    assert.strictEqual(clean.warnings, undefined, 'clean saves must not grow a warnings key');
    assert.deepStrictEqual((await httpGet('/api/settings')).enabledAgents, original);
  });

  it('PUT and DELETE /api/macros/:name change one macro and leave the rest', async () => {
    const send = (method, name, body) => fetch(`${BASE_URL}/api/macros/${name}`, {
      method, headers: { ...personHeaders(), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    });
    const macros = async () => (await httpGet('/api/settings')).macros;
    assert.strictEqual((await send('PUT', 'one', { code: '1' })).status, 200);
    assert.strictEqual((await send('PUT', 'two', { code: '2' })).status, 200);
    assert.strictEqual((await send('PUT', 'one', { code: '3' })).status, 200);
    assert.deepStrictEqual(await macros(), [{ name: 'one', code: '3' }, { name: 'two', code: '2' }]);

    // Not with the token agents hold, and not through the settings route either.
    for (const method of ['PUT', 'DELETE']) {
      const res = await fetch(`${BASE_URL}/api/macros/one`, {
        method, headers: { Authorization: `Bearer ${AUTH_TOKEN}`, 'Content-Type': 'application/json' }, body: '{"code":"9"}',
      });
      assert.strictEqual(res.status, 403);
    }
    await httpPost('/api/settings', { macros: [{ name: 'one', code: '9' }] });
    assert.deepStrictEqual(await macros(), [{ name: 'one', code: '3' }, { name: 'two', code: '2' }]);

    assert.strictEqual((await send('PUT', 'Bad.Name', { code: '1' })).status, 400);
    assert.strictEqual((await send('PUT', 'empty', { code: ' ' })).status, 400);
    assert.strictEqual((await send('DELETE', 'nope')).status, 404);

    assert.strictEqual((await send('DELETE', 'one')).status, 200);
    assert.strictEqual((await send('DELETE', 'two')).status, 200);
    assert.deepStrictEqual(await macros(), []);
  });
});
