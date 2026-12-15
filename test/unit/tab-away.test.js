// Unit test for public/js/tab-away.js — where `#autonomous` moves you when the tab you are on
// turns autonomous: the nearest eligible tab before it in the strip, else after it, else none.
//
// Run: node --test test/unit/tab-away.test.js

const { test } = require('node:test');
const assert = require('node:assert');

const load = () => import('../../public/js/tab-away.js');

test('the nearest eligible tab before it wins over any after it', async () => {
  const { tabAwayTarget } = await load();
  const ok = (id) => id !== 'auto';
  assert.strictEqual(tabAwayTarget(['a', 'b', 'auto', 'c'], 'auto', ok), 'b');
});

test('ineligible tabs before it are skipped: other autonomous tabs, tabs off screen', async () => {
  const { tabAwayTarget } = await load();
  const eligible = new Set(['a', 'd']);
  assert.strictEqual(tabAwayTarget(['a', 'hidden', 'auto2', 'auto', 'd'], 'auto', (id) => eligible.has(id)), 'a');
});

test('with nothing eligible before it, the nearest after it', async () => {
  const { tabAwayTarget } = await load();
  const eligible = new Set(['c', 'd']);
  assert.strictEqual(tabAwayTarget(['auto', 'x', 'c', 'd'], 'auto', (id) => eligible.has(id)), 'c');
});

test('null when nothing is eligible, or the tab is not in the strip', async () => {
  const { tabAwayTarget } = await load();
  assert.strictEqual(tabAwayTarget(['a', 'auto', 'b'], 'auto', () => false), null);
  assert.strictEqual(tabAwayTarget(['auto'], 'auto', () => true), null, 'never itself');
  assert.strictEqual(tabAwayTarget(['a', 'b'], 'gone', () => true), null);
});
