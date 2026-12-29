// Where Super view ends: public/js/input-area.js over real Claude Code screens.
//
// The fixtures are whole screens captured from a scratch session (tmux capture-pane, 101x40,
// Claude Code as of 2026-12-28). `starts` is how the first row left uncovered begins: RULE for a
// dialog's top rule, TOKENS for the right-aligned token count, null when the terminal should show
// as it is. A Claude Code release that redraws any of this shows up here as a wrong row, and in
// the app as a pane that covers the input box or leaves the conversation on screen twice.
//
// Run: node --test test/unit/input-area.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const screens = require('../fixtures/claude-screens.json');

const load = () => import('../../public/js/input-area.js');
const RULE = '─'.repeat(101);

for (const [name, { starts, rows }] of Object.entries(screens)) {
  test(`${name}: ${starts === null ? 'the terminal shows as it is' : `the controls start at ${starts}`}`, async () => {
    const { inputAreaTop } = await load();
    const top = inputAreaTop(rows);
    if (starts === null) { assert.strictEqual(top, null); return; }
    assert.notStrictEqual(top, null, 'the controls were not found');
    if (starts === 'RULE') assert.match(rows[top], /^─{50}/);
    else if (starts === 'TOKENS') assert.match(rows[top], /^\s{20,}\d+ tokens$/);
    else assert.ok(rows[top].startsWith(starts), `starts at ${JSON.stringify(rows[top])}`);
  });
}

test('a queued message above a working line keeps both, and the prompt being worked on is not taken', async () => {
  const { inputAreaTop } = await load();
  const rows = [
    '❯ the prompt being worked on', '', '⏺ Bash(sleep 9)', '  ⎿  Running…', '',
    '❯ a queued message that is long enough', '  to wrap', '', '❯ another', '  ⎿  Queued · ctrl+x ctrl+s to send now', '',
    '✢ Pondering… (4s · ↓ 1 tokens)', '  ⎿  Tip: x', RULE, '❯ ', RULE, '  footer',
  ];
  assert.strictEqual(inputAreaTop(rows), 5);
});

test('a finished turn is conversation, however close it sits to the box', async () => {
  const { inputAreaTop } = await load();
  const rows = ['⏺ Declined', '  ⎿  · Tea or coffee?', `${' '.repeat(80)}51452 tokens`, RULE, '❯ ', RULE, '  footer'];
  assert.strictEqual(inputAreaTop(rows), 2);
});

test('a side question over a working line takes in both', async () => {
  const { inputAreaTop } = await load();
  const rows = ['⏺ text', '', '✳ Pondering… (4s)', '', '╭────✕─╮', '│ ❯ q  │', '╰──────╯', RULE, '❯ ', RULE, '  footer'];
  assert.strictEqual(inputAreaTop(rows), 2);
});

test('an empty screen and a plain shell have no controls', async () => {
  const { inputAreaTop } = await load();
  assert.strictEqual(inputAreaTop([]), null);
  assert.strictEqual(inputAreaTop(['', '', '']), null);
  assert.strictEqual(inputAreaTop(['$ ls', 'a  b', '$ ']), null);
});
