// mods/notebook/rounds.js: transcript entries -> notebook rounds.
// Entries are built through transcript-view.js's normalizeRecord, so the shapes here are the
// ones the route really hands over, not a hand-written imitation of them.
//
// Run: node --test test/unit/notebook-rounds.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const { normalizeRecord } = require('../../transcript-view');
const { groupRounds, stepLabel, answersFrom } = require('../../mods/notebook/rounds');

let n = 0;
const ts = () => new Date(Date.UTC(2026, 11, 14, 12, 0, n)).toISOString();

function rec(type, content, extra = {}) {
  n++;
  return normalizeRecord({
    type, uuid: `u${n}`, timestamp: ts(),
    message: { role: type, content, ...(extra.stop ? { stop_reason: extra.stop } : {}) },
    ...(extra.record || {}),
  }, { offset: n * 100, bytes: 100 });
}
const human = (text, record) => rec('user', text, { record });
const say = (text, stop = 'end_turn') => rec('assistant', [{ type: 'text', text }], { stop });
const tool = (id, name, input) => rec('assistant', [{ type: 'tool_use', id, name, input }], { stop: 'tool_use' });
const result = (id, content, isError = false) => rec('user', [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }]);
const entries = (...recs) => recs.flat();

test('a finished round: text before tools, steps, text after', () => {
  const rounds = groupRounds(entries(
    human('Find the bug'),
    say('I will read the parser first.', 'tool_use'),
    tool('t1', 'Read', { file_path: '/repo/src/parser.js' }),
    result('t1', 'file body'),
    say('Found it, checking the caller.', 'tool_use'),
    tool('t2', 'Bash', { command: 'npm test', description: 'Run the unit tests' }),
    result('t2', 'ok'),
    say('The bug was an off-by-one in the tail reader.'),
  ), { idle: true });

  assert.strictEqual(rounds.length, 1);
  const r = rounds[0];
  assert.strictEqual(r.prompt, 'Find the bug');
  assert.strictEqual(r.goingToDo, 'I will read the parser first.');
  assert.deepStrictEqual(r.steps, ['Read parser.js', 'Run the unit tests']);
  assert.strictEqual(r.analysis, 'The bug was an off-by-one in the tail reader.');
  assert.strictEqual(r.current, null);
  assert.strictEqual(r.done, true);
  // Narration between tool calls is left off a finished page.
  assert.ok(!JSON.stringify(r).includes('checking the caller'));
});

test('a round in progress shows its running tool as current and its latest narration', () => {
  const [r] = groupRounds(entries(
    human('Deploy it'),
    say('Going to build, then deploy.', 'tool_use'),
    tool('t1', 'Bash', { command: 'make build' }),
    result('t1', 'built'),
    say('Build is green, deploying now.', 'tool_use'),
    tool('t2', 'Bash', { command: 'make deploy', description: 'Deploy to staging' }),
  ), { idle: false });

  assert.strictEqual(r.done, false);
  assert.deepStrictEqual(r.steps, ['make build']);
  assert.strictEqual(r.current, 'Deploy to staging');
  assert.strictEqual(r.status, 'Build is green, deploying now.');
  assert.strictEqual(r.analysis, '');
});

test('without the daemon\'s idle flag, the last round is done only when its text ended the turn', () => {
  const working = groupRounds(entries(human('a'), say('thinking out loud', 'tool_use'), tool('t', 'Grep', { pattern: 'x' })));
  assert.strictEqual(working[0].done, false);
  const finished = groupRounds(entries(human('a'), say('all done')));
  assert.strictEqual(finished[0].done, true);
});

test('a reply with no tools is Analysis once finished, Going to do while still streaming', () => {
  const [done] = groupRounds(entries(human('What is X?'), say('X is a thing.')), { idle: true });
  assert.strictEqual(done.goingToDo, '');
  assert.strictEqual(done.analysis, 'X is a thing.');
  const [live] = groupRounds(entries(human('Fix X'), say('I will look at X.', 'tool_use')), { idle: false });
  assert.strictEqual(live.goingToDo, 'I will look at X.');
  assert.strictEqual(live.analysis, '');
});

test('earlier rounds are always done; each prompt starts a page', () => {
  const rounds = groupRounds(entries(
    human('one'), say('first answer'),
    human('two'), say('on it', 'tool_use'), tool('t', 'Glob', { pattern: '**/*.js' }),
  ), { idle: false });
  assert.deepStrictEqual(rounds.map((r) => [r.title, r.done]), [['one', true], ['two', false]]);
});

test('AskUserQuestion becomes question cards, answered from its result', () => {
  const input = { questions: [
    { question: 'Which surface?', header: 'Surface', options: [{ label: 'Tab strip' }, { label: 'Rail app' }] },
    { question: 'Ship where?', header: 'Ships in', options: [{ label: 'Built in' }, { label: 'Catalog' }] },
  ] };
  const [r] = groupRounds(entries(
    human('Plan it'),
    say('Two choices first.', 'tool_use'),
    tool('q1', 'AskUserQuestion', input),
    result('q1', 'Your questions have been answered: "Which surface?"="Tab strip", "Ship where?"="Built in". You can now continue with these answers in mind.'),
    say('Building the tab-strip version.'),
  ), { idle: true });

  assert.deepStrictEqual(r.steps, [], 'a question is a card, not a step');
  assert.strictEqual(r.questions.length, 2);
  assert.deepStrictEqual(r.questions[0].options, ['Tab strip', 'Rail app']);
  assert.strictEqual(r.questions[0].why, 'Surface');
  assert.strictEqual(r.questions[0].answer.value, 'Tab strip');
  assert.strictEqual(r.questions[1].answer.value, 'Built in');
});

test('a pending question has no answer; a rejected one reads Not answered', () => {
  const input = { questions: [{ question: 'Go?', options: [{ label: 'Yes' }, { label: 'No' }] }] };
  const [pending] = groupRounds(entries(human('x'), tool('q', 'AskUserQuestion', input)), { idle: true });
  assert.strictEqual(pending.questions[0].answer, null);
  const [rejected] = groupRounds(entries(human('x'), tool('q', 'AskUserQuestion', input), result('q', 'The user doesn\'t want to proceed', true)), { idle: true });
  assert.strictEqual(rejected.questions[0].answer.value, 'Not answered');
});

test('entries before the first prompt are the cut-off end of an older round and are dropped', () => {
  const rounds = groupRounds(entries(say('tail of something older'), tool('t', 'Read', { file_path: '/a' }), human('fresh'), say('ok')), { idle: true });
  assert.strictEqual(rounds.length, 1);
  assert.strictEqual(rounds[0].title, 'fresh');
});

test('machinery and sidechains never start or join a round', () => {
  const rounds = groupRounds(entries(
    human('real prompt'),
    human('<task-notification>done</task-notification>'),
    human('subagent chatter', { isSidechain: true }),
    say('answer'),
  ), { idle: true });
  assert.strictEqual(rounds.length, 1);
  assert.strictEqual(rounds[0].analysis, 'answer');
});

test('a message that got nothing back moves to the top of the next page; a repeat is dropped', () => {
  const rounds = groupRounds(entries(
    human('first ask'), tool('a', 'ToolSearch', { query: 'x' }), result('a', 'ok'),
    human('second ask'),
    human('second ask'),
    say('Working on the second ask.'),
  ), { idle: true });
  assert.strictEqual(rounds.length, 1);
  assert.strictEqual(rounds[0].prompt, 'first ask\n\nsecond ask');
  assert.strictEqual(rounds[0].title, 'first ask second ask');
  // The newest message is always its own page, even before anything comes back.
  const pending = groupRounds(entries(human('one'), say('done'), human('two')), { idle: false });
  assert.deepStrictEqual(pending.map((r) => r.title), ['one', 'two']);
});

test('pasted text shows without its wrapper tags', () => {
  const [r] = groupRounds(entries(human('<pasted_content id="ab12">\nDo the thing\n</pasted_content id="ab12">'), say('ok')), { idle: true });
  assert.strictEqual(r.prompt, 'Do the thing');
  assert.strictEqual(r.title, 'Do the thing');
});

test('quiet tools are left out of Doing', () => {
  const [r] = groupRounds(entries(human('x'), tool('a', 'ToolSearch', { query: 'select:Foo' }), result('a', 'ok'), tool('b', 'Read', { file_path: '/x/y.md' }), result('b', 'ok'), say('done')), { idle: true });
  assert.deepStrictEqual(r.steps, ['Read y.md']);
});

test('a clipped tool input still yields its file name', () => {
  const big = JSON.stringify({ file_path: '/repo/docs/huge.md', content: 'x'.repeat(10000) });
  const [r] = groupRounds(entries(human('x'), tool('w', 'Write', big), result('w', 'ok'), say('done')), { idle: true });
  assert.deepStrictEqual(r.steps, ['Wrote huge.md']);
});

test('step labels', () => {
  assert.strictEqual(stepLabel('mcp__deepsteve__create_display_tab', {}), 'create display tab');
  assert.strictEqual(stepLabel('Edit', { file_path: '/a/b/c.js' }), 'Edited c.js');
  assert.strictEqual(stepLabel('WebFetch', { url: 'https://example.com/x' }), 'Fetched example.com');
  assert.strictEqual(stepLabel('Bash', { command: 'ls -la\necho hi' }), 'ls -la');
  assert.ok(stepLabel('Bash', { description: 'x'.repeat(300) }).length <= 90);
});

test('answersFrom reads each pair, including the older "User has answered" wording', () => {
  assert.deepStrictEqual(
    answersFrom('User has answered your questions: "A?"="yes". You can now continue.', ['A?']),
    { 'A?': 'yes' },
  );
  assert.deepStrictEqual(answersFrom('nothing here', ['A?']), {});
});

test('only the newest rounds are kept', () => {
  const recs = [];
  for (let i = 0; i < 50; i++) recs.push(human(`p${i}`), say(`a${i}`));
  const rounds = groupRounds(entries(...recs), { idle: true, maxRounds: 5 });
  assert.deepStrictEqual(rounds.map((r) => r.title), ['p45', 'p46', 'p47', 'p48', 'p49']);
});
