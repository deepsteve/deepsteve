// Unit tests: create_display_tab scopes its tab to the calling session even when the
// session_id it was passed names no running session.
//
// A scheduled run passed the literal "${DEEPSTEVE_SESSION_ID}" (its env var, unexpanded).
// The tab got no cwd, which makes a display tab global, so one project's report showed in
// another project's tab bar. The caller's own MCP request carries its shellId, so the server
// falls back to that.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRATCH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-tab-owner-'));
process.env.HOME = SCRATCH_HOME;
delete process.env.DEEPSTEVE_HOME;

const displayTab = require('../../mods/display-tab/tools.js');
const { createPendingOpens } = require('../../pending-opens.js');

const requestFrom = (shellId) => ({ requestInfo: { url: new URL(`http://localhost:3000/mcp?shellId=${shellId}`) } });

function makeDisplayTab() {
  const sent = [];
  const stored = new Map();
  const shells = new Map([
    ['runner', { cwd: '/repos/my-app', windowId: 'w1' }],
    ['other', { cwd: '/repos/other-app', windowId: 'w1' }],
  ]);
  const tools = displayTab.init({
    shells,
    reloadClients: new Set([{ readyState: 1, windowId: 'w1', send: (m) => sent.push(JSON.parse(m)) }]),
    pendingOpens: createPendingOpens(),
    settings: {},
    log: () => {},
    displayTabs: stored,
    setDisplayTab: (id, html, info) => stored.set(id, { html, ...(info || {}) }),
    deleteDisplayTab: (id) => stored.delete(id),
    sessionPaths: (e) => ({ cwd: e.cwd }),
    isDisplayTabLocked: () => false,
    setDisplayTabLocked: () => null,
  });
  const opens = () => sent.filter(m => m.type === 'open-display-tab');
  return { tools, stored, opens };
}

test('an unexpanded session_id falls back to the session the request comes from', async () => {
  const d = makeDisplayTab();
  const r = await d.tools.create_display_tab.handler(
    { session_id: '${DEEPSTEVE_SESSION_ID}', html: '<p>report</p>', name: 'Report' },
    requestFrom('runner'),
  );
  assert.ok(!r.isError, r.content[0].text);
  const { id } = JSON.parse(r.content[0].text);
  assert.strictEqual(d.stored.get(id).cwd, '/repos/my-app');
  assert.strictEqual(d.opens()[0].cwd, '/repos/my-app');
  assert.strictEqual(d.opens()[0].openerId, 'runner');
});

test('an omitted session_id is read off the request', async () => {
  const d = makeDisplayTab();
  const r = await d.tools.create_display_tab.handler({ html: '<p>x</p>' }, requestFrom('runner'));
  const { id } = JSON.parse(r.content[0].text);
  assert.strictEqual(d.stored.get(id).cwd, '/repos/my-app');
});

test('a running session_id passed explicitly still wins over the request', async () => {
  const d = makeDisplayTab();
  const r = await d.tools.create_display_tab.handler({ session_id: 'other', html: '<p>x</p>' }, requestFrom('runner'));
  const { id } = JSON.parse(r.content[0].text);
  assert.strictEqual(d.stored.get(id).cwd, '/repos/other-app');
});

test('an unwired caller with no running session still gets a tab, unscoped as before', async () => {
  const d = makeDisplayTab();
  const r = await d.tools.create_display_tab.handler({ session_id: 'nope', html: '<p>x</p>' });
  assert.ok(!r.isError, r.content[0].text);
  const { id } = JSON.parse(r.content[0].text);
  assert.strictEqual(d.stored.get(id).cwd, null);
});

test('a decision tab takes its owner from the request when session_id is unexpanded', async () => {
  const d = makeDisplayTab();
  const r = await d.tools.create_display_tab.handler(
    { session_id: '$DEEPSTEVE_SESSION_ID', html: '<p>x</p>', decision: { buttons: [{ label: 'Yes' }] } },
    requestFrom('runner'),
  );
  assert.ok(!r.isError, r.content[0].text);
  assert.strictEqual(JSON.parse(r.content[0].text).decision, true);
});
