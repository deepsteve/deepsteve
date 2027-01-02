// Unit tests for mods/display-tab/decision-history.js: the decisions a session asked and the
// answers it got, read out of its transcript. Covers the three ways an answer reaches the file
// (a held await_decision call, a task notification for a backgrounded one, a typed prompt), a
// tab closed with no choice, a follow-up in the same tab, everything that only looks like an
// answer, and the file reader that scans a growing transcript once.
//
// Run: node --test test/unit/decision-history.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createScanner, createDecisionHistory } = require('../../mods/display-tab/decision-history.js');
const { decidePrompt, parseDecidePrompt } = require('../../mods/display-tab/decision.js');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-decision-history-'));
test.after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

// ── transcript lines ─────────────────────────────────────────────────────────

const T0 = Date.parse('2026-09-27T12:00:00Z');
const at = (sec) => new Date(T0 + sec * 1000).toISOString();
const CREATE = 'mcp__deepsteve__create_display_tab';
const UPDATE = 'mcp__deepsteve__update_display_tab';
const AWAIT = 'mcp__deepsteve__await_decision';

const use = (id, name, input, sec) => JSON.stringify({
  type: 'assistant', timestamp: at(sec),
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const result = (id, content, sec, extra = {}) => JSON.stringify({
  type: 'user', timestamp: at(sec),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }] },
});
const typed = (text, sec) => JSON.stringify({ type: 'user', timestamp: at(sec), message: { role: 'user', content: text } });
const notified = (text, sec) => JSON.stringify({
  type: 'queue-operation', operation: 'enqueue', timestamp: at(sec),
  content: `<task-notification>\n<task-id>k3</task-id>\n<status>completed</status>\n<summary>MCP task k3 (deepsteve/await_decision) completed.</summary>\n<result>\n${text}\n</result>\n</task-notification>`,
});

const created = (id, name) => JSON.stringify({ id, name, decision: true, shown: 'below your terminal', message: `Now call await_decision with tab_id "${id}".` });
const chose = (tabId, name, label, more = {}) => decidePrompt({ tabId, name, button: { label, sends: label }, closed: true, ...more });

/** One question asked in tab `tabId` by tool call `callId`, up to the tab existing. */
const asking = (callId, tabId, name, buttons, sec, prompt) => [
  use(callId, CREATE, { name, html: '<p>page</p>', decision: { buttons: buttons.map((label) => ({ label })), ...(prompt ? { prompt } : {}) } }, sec),
  result(callId, created(tabId, name), sec + 1),
];

function scan(lines) {
  const s = createScanner();
  for (const line of lines) s.feed(line);
  return s.list();
}

// ── the answer text, read back ───────────────────────────────────────────────

test('parseDecidePrompt reads back what decidePrompt wrote', () => {
  const full = decidePrompt({
    tabId: 'ab12cd34', name: 'Pick "one" (now)', button: { label: 'Yes', sends: 'Go ahead\n\nwith it' },
    note: 'keep it\nshort', state: '{"picked":2}', closed: true,
  });
  assert.deepStrictEqual(parseDecidePrompt(full), {
    tabId: 'ab12cd34', name: 'Pick "one" (now)', label: 'Yes', sends: 'Go ahead\n\nwith it', note: 'keep it\nshort', state: '{"picked":2}',
  });
  const bare = decidePrompt({ tabId: 'ab12cd34', name: 'N', button: { label: 'No', sends: 'No' }, closed: false, locked: true });
  assert.deepStrictEqual(parseDecidePrompt(bare), { tabId: 'ab12cd34', name: 'N', label: 'No', sends: '', note: '', state: '' });
  const noteOnly = decidePrompt({ tabId: 'ab12cd34', name: 'N', button: { label: 'No', sends: 'No' }, note: 'later', closed: false });
  assert.strictEqual(parseDecidePrompt(noteOnly).note, 'later');
  const stateOnly = decidePrompt({ tabId: 'ab12cd34', name: 'N', button: { label: 'No', sends: 'No' }, state: 'a=1', closed: true });
  assert.deepStrictEqual([parseDecidePrompt(stateOnly).note, parseDecidePrompt(stateOnly).state], ['', 'a=1']);
  assert.strictEqual(parseDecidePrompt('Decision tab ab12cd34 was closed without a choice.'), null);
  assert.strictEqual(parseDecidePrompt(`see ${full}`), null, 'only at the start of the text');
  assert.strictEqual(parseDecidePrompt(null), null);
});

// ── the three ways an answer arrives ─────────────────────────────────────────

test('a decision answered through the await_decision call that was holding for it', () => {
  const [d] = scan([
    ...asking('toolu_1', 'aaaa1111', 'Name the view', ['Autonomous', 'Background'], 0, 'What should it be called?'),
    use('toolu_2', AWAIT, { tab_id: 'aaaa1111' }, 2),
    result('toolu_2', chose('aaaa1111', 'Name the view', 'Background', { note: 'shorter' }), 40),
  ]);
  assert.deepStrictEqual(d, {
    key: 'toolu_1', tabId: 'aaaa1111', name: 'Name the view', prompt: 'What should it be called?',
    buttons: ['Autonomous', 'Background'], askedAt: T0, status: 'answered',
    choice: 'Background', note: 'shorter', state: '', answeredAt: T0 + 40000,
  });
});

test('a decision answered after Claude Code moved the call to the background', () => {
  const [d] = scan([
    ...asking('toolu_1', 'aaaa1111', 'Pick a layout', ['Send my picks'], 0),
    use('toolu_2', AWAIT, { tab_id: 'aaaa1111' }, 2),
    result('toolu_2', 'MCP tool "deepsteve/await_decision" is still running after 120s.', 122),
    notified(chose('aaaa1111', 'Pick a layout', 'Send my picks', { state: '{"layout":"two panes"}' }), 300),
  ]);
  assert.deepStrictEqual([d.status, d.choice, d.state, d.answeredAt], ['answered', 'Send my picks', '{"layout":"two panes"}', T0 + 300000]);
});

test('a decision answered by a prompt typed into the session', () => {
  const lines = asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes', 'No'], 0);
  const asString = scan([...lines, typed(chose('aaaa1111', 'Ship it?', 'No'), 9)]);
  assert.deepStrictEqual([asString[0].status, asString[0].choice], ['answered', 'No']);
  const asBlock = scan([...lines, JSON.stringify({
    type: 'user', timestamp: at(9), message: { role: 'user', content: [{ type: 'text', text: chose('aaaa1111', 'Ship it?', 'Yes') }] },
  })]);
  assert.deepStrictEqual([asBlock[0].status, asBlock[0].choice], ['answered', 'Yes']);
});

test('a tab closed with no choice made', () => {
  const held = scan([
    ...asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes', 'No'], 0),
    use('toolu_2', AWAIT, { tab_id: 'aaaa1111' }, 2),
    result('toolu_2', 'Decision tab aaaa1111 was closed without a choice.', 30),
  ]);
  assert.deepStrictEqual([held[0].status, held[0].choice, held[0].answeredAt], ['closed', null, T0 + 30000]);
  const backgrounded = scan([
    ...asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes', 'No'], 0),
    notified('Decision tab aaaa1111 was closed without a choice.', 30),
  ]);
  assert.strictEqual(backgrounded[0].status, 'closed');
});

test('a decision nobody has answered is open', () => {
  const [d] = scan(asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes', 'No'], 0));
  assert.deepStrictEqual([d.status, d.choice, d.answeredAt], ['open', null, null]);
});

// ── more than one ────────────────────────────────────────────────────────────

test('a follow-up asked in the same tab is a second decision, under the first one\'s name', () => {
  const list = scan([
    ...asking('toolu_1', 'aaaa1111', 'Name the view', ['Autonomous', 'Background'], 0),
    typed(chose('aaaa1111', 'Name the view', 'Autonomous', { closed: false }), 5),
    use('toolu_3', UPDATE, { tab_id: 'aaaa1111', html: '<p>next</p>', decision: { buttons: [{ label: 'Keep' }, { label: 'Drop' }], prompt: 'And the old one?' } }, 10),
    result('toolu_3', JSON.stringify({ id: 'aaaa1111', updated: true, decision: true, message: 'Re-armed.' }), 11),
    typed(chose('aaaa1111', 'Name the view', 'Drop'), 20),
  ]);
  assert.deepStrictEqual(list.map((d) => [d.key, d.name, d.prompt, d.status, d.choice]), [
    ['toolu_1', 'Name the view', '', 'answered', 'Autonomous'],
    ['toolu_3', 'Name the view', 'And the old one?', 'answered', 'Drop'],
  ]);
});

test('asking again in a tab before an answer is the same question, revised', () => {
  const list = scan([
    ...asking('toolu_0', 'bbbb2222', 'Earlier', ['A'], -5),
    ...asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes', 'No'], 0),
    use('toolu_3', UPDATE, { tab_id: 'aaaa1111', decision: { buttons: [{ label: 'Ship' }, { label: 'Hold' }] } }, 10),
    result('toolu_3', JSON.stringify({ id: 'aaaa1111', updated: true, decision: true }), 11),
    typed(chose('aaaa1111', 'Ship it?', 'Hold'), 20),
  ]);
  assert.deepStrictEqual(list.map((d) => [d.key, d.name, d.buttons, d.askedAt, d.status, d.choice]), [
    ['toolu_0', 'Earlier', ['A'], T0 - 5000, 'open', null],
    ['toolu_3', 'Ship it?', ['Ship', 'Hold'], T0, 'answered', 'Hold'],
  ]);
});

test('two tabs are answered independently, and listed in the order they were asked', () => {
  const list = scan([
    ...asking('toolu_1', 'aaaa1111', 'First', ['A', 'B'], 0),
    ...asking('toolu_2', 'bbbb2222', 'Second', ['C', 'D'], 3),
    typed(chose('bbbb2222', 'Second', 'D'), 8),
    typed(chose('aaaa1111', 'First', 'A'), 9),
  ]);
  assert.deepStrictEqual(list.map((d) => [d.name, d.choice]), [['First', 'A'], ['Second', 'D']]);
});

// ── what is not a decision, and what is not an answer ────────────────────────

test('only a tab that opened with buttons is a decision', () => {
  const list = scan([
    use('toolu_1', CREATE, { name: 'Chart', html: '<p>chart</p>' }, 0),
    result('toolu_1', JSON.stringify({ id: 'cccc3333', name: 'Chart' }), 1),
    // Refused: no live owner. There was never a tab.
    use('toolu_2', CREATE, { name: 'Ship it?', html: '<p>x</p>', decision: { buttons: [{ label: 'Yes' }] } }, 2),
    result('toolu_2', 'A decision tab needs a live owner: "nobody" is not a running session.', 3, { is_error: true }),
    // Refused by the normalizer in plain words, with no is_error.
    use('toolu_3', CREATE, { name: 'Ship it?', html: '<p>x</p>', decision: { buttons: [{ label: 'Yes' }] } }, 4),
    result('toolu_3', 'decision.buttons[0] needs a non-empty label.', 5),
    // No buttons worth the name.
    use('toolu_4', CREATE, { name: 'Ship it?', html: '<p>x</p>', decision: { buttons: [] } }, 6),
    result('toolu_4', created('dddd4444', 'Ship it?'), 7),
    // Still being asked: its result is not in the file yet.
    use('toolu_5', CREATE, { name: 'Ship it?', html: '<p>x</p>', decision: { buttons: [{ label: 'Yes' }] } }, 8),
  ]);
  assert.deepStrictEqual(list, []);
});

test('text that quotes an answer is not an answer', () => {
  const answer = chose('aaaa1111', 'Ship it?', 'Yes');
  const [d] = scan([
    ...asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes', 'No'], 0),
    // A grep over the transcripts, a file read, the agent saying it back.
    use('toolu_8', 'Bash', { command: 'grep -r "The user chose" .' }, 2),
    result('toolu_8', answer, 3),
    result('toolu_9', `docs/mods.md: ${answer}`, 4),
    JSON.stringify({ type: 'assistant', timestamp: at(5), message: { role: 'assistant', content: [{ type: 'text', text: answer }] } }),
    JSON.stringify({ type: 'attachment', timestamp: at(7), attachment: { text: answer }, message: { content: answer } }),
    JSON.stringify({ type: 'call-started', timestamp: at(8), name: AWAIT, input: { tab_id: 'aaaa1111' }, content: answer }),
  ]);
  assert.strictEqual(d.status, 'open');
});

test('records that replay the conversation do not ask a question twice', () => {
  const ask = asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes', 'No'], 0);
  const replay = (line) => JSON.stringify({ ...JSON.parse(line), type: 'api-request-blob' });
  const list = scan([
    ...ask,
    ...ask.map(replay),
    use('toolu_2', AWAIT, { tab_id: 'aaaa1111' }, 2),
    result('toolu_2', chose('aaaa1111', 'Ship it?', 'Yes'), 9),
    replay(use('toolu_2', AWAIT, { tab_id: 'aaaa1111' }, 2)),
    replay(result('toolu_2', chose('aaaa1111', 'Ship it?', 'Yes'), 9)),
    // A resumed session writes the real records again.
    ...ask,
  ]);
  assert.deepStrictEqual(list.map((d) => [d.key, d.status, d.choice]), [['toolu_1', 'answered', 'Yes']]);
});

test('a typed answer is found behind whatever was in front of it', () => {
  const lines = asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes', 'No'], 0);
  const answer = chose('aaaa1111', 'Ship it?', 'No', { note: 'not yet' });
  // A character already in the composer.
  assert.deepStrictEqual(scan([...lines, typed(`m${answer}`, 9)]).map((d) => [d.choice, d.note]), [['No', 'not yet']]);
  // The wrapper around a long paste.
  assert.deepStrictEqual(scan([...lines, typed(`<pasted_content id="159b">\n${answer}\n</pasted_content>`, 9)]).map((d) => [d.choice, d.note]), [['No', 'not yet']]);
  // Typed while the agent was busy: queued first, then the message.
  const queued = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: at(9), content: answer });
  assert.deepStrictEqual(scan([...lines, queued, typed(answer, 12)]).map((d) => [d.choice, d.answeredAt]), [['No', T0 + 9000]]);
  // A backgrounded call's notification, once it has become a message.
  const message = JSON.parse(notified(answer, 9)).content;
  assert.deepStrictEqual(scan([...lines, typed(message, 9)]).map((d) => [d.choice, d.note]), [['No', 'not yet']]);
});

test('an answer for a tab this session never opened is ignored, and one answer is one answer', () => {
  const [d] = scan([
    ...asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes', 'No'], 0),
    typed(chose('eeee5555', 'Someone else\'s', 'Yes'), 4),
    typed(chose('aaaa1111', 'Ship it?', 'No'), 5),
    // The same answer again, as a notification replayed into the conversation.
    typed(chose('aaaa1111', 'Ship it?', 'Yes'), 6),
  ]);
  assert.deepStrictEqual([d.status, d.choice, d.answeredAt], ['answered', 'No', T0 + 5000]);
});

test('a line that is not a record does not stop the scan', () => {
  const [d] = scan([
    '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__deepsteve__create_display_tab"',
    'null',
    '"await_decision"',
    ...asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes'], 0),
  ]);
  assert.strictEqual(d.name, 'Ship it?');
});

// ── the file reader ──────────────────────────────────────────────────────────

test('a transcript is scanned once, then only for what was appended', async () => {
  const file = path.join(SCRATCH, 'grows.jsonl');
  const history = createDecisionHistory();
  assert.deepStrictEqual(await history.read(file), [], 'no file yet');
  assert.deepStrictEqual(await history.read(null), []);

  fs.writeFileSync(file, asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes', 'No'], 0).join('\n') + '\n');
  assert.deepStrictEqual((await history.read(file)).map((d) => d.status), ['open']);

  // Half a record, as a reader sees a line that is still being written.
  const answer = typed(chose('aaaa1111', 'Ship it?', 'Yes'), 9);
  fs.appendFileSync(file, answer.slice(0, 40));
  assert.deepStrictEqual((await history.read(file)).map((d) => d.status), ['open']);
  fs.appendFileSync(file, answer.slice(40) + '\n');
  assert.deepStrictEqual((await history.read(file)).map((d) => [d.status, d.choice]), [['answered', 'Yes']]);

  // Nothing new: the same answer, and a list the caller may change without harm.
  const again = await history.read(file);
  again[0].status = 'changed';
  assert.deepStrictEqual((await history.read(file)).map((d) => d.status), ['answered']);
});

test('a transcript that was replaced is read again from the start', async () => {
  const file = path.join(SCRATCH, 'replaced.jsonl');
  const history = createDecisionHistory();
  fs.writeFileSync(file, [
    ...asking('toolu_1', 'aaaa1111', 'First', ['A'], 0),
    ...asking('toolu_2', 'bbbb2222', 'Second', ['B'], 3),
  ].join('\n') + '\n');
  assert.deepStrictEqual((await history.read(file)).map((d) => d.name), ['First', 'Second']);
  fs.writeFileSync(file, asking('toolu_3', 'cccc3333', 'Other', ['C'], 0).join('\n') + '\n');
  assert.deepStrictEqual((await history.read(file)).map((d) => d.name), ['Other']);
});

test('records on either side of a read boundary are both found, whatever the boundary splits', async () => {
  const file = path.join(SCRATCH, 'long.jsonl');
  // Three-byte characters, so the 1 MB boundary lands inside one.
  const filler = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '日'.repeat(500000) }] } });
  fs.writeFileSync(file, [
    ...asking('toolu_1', 'aaaa1111', 'Before', ['A'], 0),
    filler,
    ...asking('toolu_2', 'bbbb2222', 'After — “quoted”', ['B'], 3),
    typed(chose('bbbb2222', 'After — “quoted”', 'B'), 5),
  ].join('\n') + '\n');
  assert.ok(fs.statSync(file).size > 1024 * 1024);
  const list = await createDecisionHistory().read(file);
  assert.deepStrictEqual(list.map((d) => [d.name, d.status]), [['Before', 'open'], ['After — “quoted”', 'answered']]);
});

test('two reads at once scan the file once', async () => {
  const file = path.join(SCRATCH, 'twice.jsonl');
  fs.writeFileSync(file, asking('toolu_1', 'aaaa1111', 'Ship it?', ['Yes'], 0).join('\n') + '\n');
  const history = createDecisionHistory();
  const [a, b] = await Promise.all([history.read(file), history.read(file)]);
  assert.deepStrictEqual([a.length, b.length], [1, 1]);
});
