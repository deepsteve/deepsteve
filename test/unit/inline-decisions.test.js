// Headless unit test for public/js/inline-decisions.js — a decision drawn in a pane below its
// owner's terminal instead of in a tab.
//
// No browser: a small fake DOM (createElement, classList, append/remove) is enough for the
// reconciler, which only builds the pane, adds and drops iframes, and toggles classes. What a
// real browser does with the layout (the split, the fit, the drag) is driven end to end by the
// verify skill, not here.
//
// What this pins:
//   - planPanes: which decisions each owner holds and which one is shown
//   - a pane mounts inside the owner's terminal container and marks it, and only for a
//     terminal this window has
//   - a later list keeps the iframes it already has (a reload would lose the user's picks),
//     adds new ones and drops gone ones; an empty list unmounts and unmarks
//   - a terminal that arrives after the list picks its pane up on sync()
//
// Run: node --test test/unit/inline-decisions.test.js

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');

function fakeNode(tag) {
  const classes = new Set();
  const listeners = {};
  const node = {
    tagName: String(tag).toUpperCase(),
    children: [],
    parentElement: null,
    style: { setProperty() {} },
    attrs: {},
    textContent: '',
    get isConnected() { let n = this; while (n.parentElement) n = n.parentElement; return n === root; },
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => { if (on === undefined) on = !classes.has(c); if (on) classes.add(c); else classes.delete(c); return on; },
    },
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = node;
      node.children.push(child);
      return child;
    },
    append(...kids) { for (const k of kids) node.appendChild(k); },
    remove() {
      const p = node.parentElement;
      if (!p) return;
      p.children.splice(p.children.indexOf(node), 1);
      node.parentElement = null;
    },
    fire(type) { for (const fn of listeners[type] || []) fn({ stopPropagation() {}, preventDefault() {} }); },
  };
  return node;
}

const root = fakeNode('html');
const terminals = fakeNode('div');
root.appendChild(terminals);
globalThis.document = {
  createElement: (tag) => fakeNode(tag),
  getElementById: (id) => (id === 'terminals' ? terminals : null),
};
globalThis.localStorage = { getItem: () => null, setItem() {} };

function all(node, pred, out = []) {
  for (const c of node.children) {
    if (pred(c)) out.push(c);
    all(c, pred, out);
  }
  return out;
}
const frames = (container) => all(container, n => n.tagName === 'IFRAME');
const pane = (container) => all(container, n => n.classList.contains('inline-decision'))[0] || null;

let ID;
let containers;   // session id → terminal container
let hooked;

beforeEach(async () => {
  terminals.children.length = 0;
  containers = new Map();
  hooked = [];
  ID = await import(`../../public/js/inline-decisions.js?t=${Date.now()}-${Math.random()}`);
  ID.init({
    getContainer: (id) => containers.get(id) || null,
    hookFrame: (iframe, id) => hooked.push(id),
    toast() {},
  });
});

function terminal(id) {
  const c = fakeNode('div');
  terminals.appendChild(c);
  containers.set(id, c);
  return c;
}

const entry = (id, owner, status = 'open', createdAt = 1) => ({ id, name: `Pick ${id}`, ownerSessionId: owner, status, createdAt });

test('planPanes groups by owner and shows the oldest waiting one', () => {
  const plan = ID.planPanes([entry('a', 's1', 'decided'), entry('b', 's1'), entry('c', 's1'), entry('d', 's2')]);
  assert.deepStrictEqual([...plan.keys()], ['s1', 's2']);
  assert.deepStrictEqual(plan.get('s1').items.map(e => e.id), ['a', 'b', 'c']);
  assert.strictEqual(plan.get('s1').selected, 'b');
  assert.strictEqual(plan.get('s2').selected, 'd');
});

test('planPanes keeps the one shown, unless it was answered and another is waiting', () => {
  const list = [entry('a', 's1'), entry('b', 's1')];
  assert.strictEqual(ID.planPanes(list, new Map([['s1', 'b']])).get('s1').selected, 'b');
  const answered = [entry('a', 's1'), entry('b', 's1', 'decided')];
  assert.strictEqual(ID.planPanes(answered, new Map([['s1', 'b']])).get('s1').selected, 'a');
  // Nothing waiting: the answered one stays, so its bar can say what was sent.
  const done = [entry('b', 's1', 'decided')];
  assert.strictEqual(ID.planPanes(done, new Map([['s1', 'b']])).get('s1').selected, 'b');
  // Nothing waiting and nothing kept: the newest.
  assert.strictEqual(ID.planPanes([entry('a', 's1', 'decided'), entry('b', 's1', 'decided')]).get('s1').selected, 'b');
});

test('clampFraction keeps the split usable', () => {
  assert.strictEqual(ID.clampFraction(0.5), 0.5);
  assert.strictEqual(ID.clampFraction(0), ID.MIN_FRACTION);
  assert.strictEqual(ID.clampFraction(2), ID.MAX_FRACTION);
  assert.strictEqual(ID.clampFraction('nope'), ID.DEFAULT_FRACTION);
});

test('a pane mounts inside the owner\'s terminal container, and only there', () => {
  const t1 = terminal('s1');
  const t2 = terminal('s2');
  ID.setInlineDecisions([entry('a', 's1'), entry('z', 'elsewhere')]);
  assert.ok(pane(t1), 'drawn under s1');
  assert.ok(t1.classList.contains('has-inline-decision'), 'the container makes room for it');
  assert.strictEqual(pane(t2), null);
  assert.ok(!t2.classList.contains('has-inline-decision'));
  const [f] = frames(t1);
  assert.strictEqual(f.src, '/api/display-tab/a');
  assert.ok(f.classList.contains('shown'));
  f.fire('load');
  assert.deepStrictEqual(hooked, ['a'], 'the iframe gets the same hookup as a display tab');
});

test('a later list keeps the iframes it has, adds new ones and drops gone ones', () => {
  const t1 = terminal('s1');
  ID.setInlineDecisions([entry('a', 's1')]);
  const [a] = frames(t1);
  ID.setInlineDecisions([entry('a', 's1'), entry('b', 's1', 'open', 2)]);
  const now = frames(t1);
  assert.strictEqual(now.length, 2);
  assert.strictEqual(now[0], a, 'the same iframe, never reloaded — the user\'s picks live in it');
  assert.strictEqual(a.src, '/api/display-tab/a');
  assert.ok(a.classList.contains('shown'), 'the one already shown stays shown');
  assert.ok(!now[1].classList.contains('shown'));

  ID.setInlineDecisions([entry('b', 's1', 'open', 2)]);
  assert.deepStrictEqual(frames(t1).map(f => f.src), ['/api/display-tab/b']);
  assert.ok(frames(t1)[0].classList.contains('shown'));

  ID.setInlineDecisions([]);
  assert.strictEqual(pane(t1), null);
  assert.ok(!t1.classList.contains('has-inline-decision'), 'the terminal gets its space back');
});

test('reload() reloads only the inline page it names', () => {
  const t1 = terminal('s1');
  ID.setInlineDecisions([entry('a', 's1')]);
  assert.strictEqual(ID.reload('a'), true);
  assert.match(frames(t1)[0].src, /^\/api\/display-tab\/a\?t=\d+$/);
  assert.strictEqual(ID.reload('not-inline'), false);
});

test('a terminal that arrives after the list picks up its pane on sync(); one that goes lets it go', () => {
  ID.setInlineDecisions([entry('a', 's1')]);
  const t1 = terminal('s1');
  assert.strictEqual(pane(t1), null);
  ID.sync();
  assert.ok(pane(t1));
  // The tab closed (its container left the DOM) and a new one came up for the same session.
  t1.remove();
  containers.delete('s1');
  ID.sync();
  const t1b = terminal('s1');
  ID.sync();
  assert.ok(pane(t1b));
  assert.strictEqual(frames(t1b).length, 1);
});
