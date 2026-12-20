// Unit test for public/js/page-title.js — the browser tab's title.
//
// The asking state used to be a leading "? ", which read as a broken character. It is now
// words naming the tab, and these cases pin that wording.
//
// Run: node --test test/unit/page-title.test.js

const { test } = require('node:test');
const assert = require('node:assert');

const MODULE_URL = new URL('../../public/js/page-title.js', `file://${__filename}`).href;
const load = () => import(MODULE_URL);
const nameOf = s => s.name;

test('nothing to report is the bare name', async () => {
  const { pageTitle } = await load();
  assert.strictEqual(pageTitle([], nameOf), 'deepsteve');
  assert.strictEqual(pageTitle([{ name: 'a' }, { name: 'b', asking: null }], nameOf), 'deepsteve');
});

test('unseen activity is a count in front', async () => {
  const { pageTitle } = await load();
  const sessions = [{ name: 'a', hasUnseenActivity: true }, { name: 'b', hasUnseenActivity: true }, { name: 'c' }];
  assert.strictEqual(pageTitle(sessions, nameOf), '(2) deepsteve');
});

test('one tab asking is named, never a bare "?"', async () => {
  const { pageTitle } = await load();
  const sessions = [{ name: 'api', hasUnseenActivity: true, asking: { kind: 'decision', text: 'Merge now?' } }];
  const title = pageTitle(sessions, nameOf);
  assert.strictEqual(title, '(1) api is asking · deepsteve');
  assert.ok(!title.startsWith('?'));
});

test('a permission dialog says so', async () => {
  const { pageTitle } = await load();
  const sessions = [{ name: 'build', asking: { kind: 'permission', text: 'Bash(rm x)' } }];
  assert.strictEqual(pageTitle(sessions, nameOf), 'build needs permission · deepsteve');
});

test('several tabs asking are counted rather than named', async () => {
  const { pageTitle } = await load();
  const sessions = [
    { name: 'a', asking: { kind: 'question' } },
    { name: 'b', asking: { kind: 'permission' } },
    { name: 'c' },
  ];
  assert.strictEqual(pageTitle(sessions, nameOf), '2 tabs are asking · deepsteve');
});

test('accepts a Map\'s values, which is what app.js passes', async () => {
  const { pageTitle } = await load();
  const sessions = new Map([['x', { name: 'api', asking: { kind: 'question' } }]]);
  assert.strictEqual(pageTitle(sessions.values(), nameOf), 'api is asking · deepsteve');
});
