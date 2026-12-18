// Unit tests for public/js/project-layout.js — a project's layout (the ⊞ on its rail row) and the
// Desktop layout it draws: one icon per tab on screen, named with the tab's Summary, over the
// terminals. Overview's two grids are switched through injected hooks, so they are recorded here
// rather than run.
//
// No browser, no daemon: stubbed DOM globals and a fake fetch, and the module is re-imported with
// a unique ?query per test so its state starts fresh.
//
// Run: node --test test/unit/project-layout.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

function fakeElement(tag = 'div') {
  const classes = new Set();
  let children = [];
  let text = '';
  const el = {
    tag, id: '', title: '', style: {}, dataset: {}, attrs: {}, listeners: {},
    get children() { return children; },
    get parentNode() { return el.parent || null; },
    get isConnected() { return !!el.parent; },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : !!force;
        on ? classes.add(c) : classes.delete(c);
        return on;
      },
    },
    addEventListener: (ev, fn) => { el.listeners[ev] = fn; },
    append: (...kids) => { for (const k of kids) el.appendChild(k); },
    appendChild: (child) => { child.parent = el; children.push(child); return child; },
    insertBefore: (child, ref) => {
      const i = ref ? children.indexOf(ref) : -1;
      children.splice(i === -1 ? children.length : i, 0, child);
      child.parent = el;
      return child;
    },
    replaceChildren: (...kids) => { children = []; for (const k of kids) el.appendChild(k); },
    setAttribute: (k, v) => { el.attrs[k] = String(v); },
    blur: () => { el.blurred = true; },
    focus: () => { el.focused = true; },
    remove: () => {
      if (!el.parent || !el.parent.children) return;
      const i = el.parent.children.indexOf(el);
      if (i !== -1) el.parent.children.splice(i, 1);
      el.parent = null;
    },
  };
  Object.defineProperty(el, 'className', {
    get: () => [...classes].join(' '),
    set: (v) => { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
  });
  Object.defineProperty(el, 'textContent', {
    get: () => text + children.map(c => c.textContent).join(''),
    set: (v) => { text = String(v); children = []; },
  });
  return el;
}

const byId = new Map();
const root = fakeElement('body');
root.parent = {};
globalThis.document = {
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => fakeElement(tag),
  activeElement: null,
  body: root,
};
const local = new Map();
globalThis.localStorage = {
  getItem: (k) => (local.has(k) ? local.get(k) : null),
  setItem: (k, v) => local.set(k, String(v)),
  removeItem: (k) => local.delete(k),
};
// The desktop polls while it is up; the test runs the poll by hand.
const timers = new Set();
globalThis.setInterval = (fn) => { const t = { fn }; timers.add(t); return t; };
globalThis.clearInterval = (t) => { timers.delete(t); };

const KEY = 'deepsteve-project-desktop';
const FNCORE = { id: 'ctx1', name: 'Fncore', dirs: ['/repo/fncore'] };
const OTHER = { id: 'ctx2', name: 'Other', dirs: ['/repo/other'] };
const flush = () => new Promise(r => setTimeout(r, 0));
let importCount = 0;

/**
 * Fresh module + DOM. `state` is what the callbacks read and record: the active project, the
 * tabs on screen, what the server answers, overview's switch, and every open / strip call.
 */
async function setup({ ctx = FNCORE, tabs = [], answers = {}, stored = null, overviewOn = false, overviewEnabled = true } = {}) {
  byId.clear();
  timers.clear();
  local.clear();
  if (stored) local.set(KEY, JSON.stringify(stored));
  root.children.length = 0;
  const wrapper = fakeElement();
  root.appendChild(wrapper);
  const toggle = fakeElement('button');
  toggle.id = 'views-toggle';
  const cards = fakeElement();
  cards.id = 'view-cards-tab';
  const list = fakeElement();
  list.id = 'tabs-list';
  wrapper.append(toggle, cards, list);
  const terminals = fakeElement();
  root.appendChild(terminals);
  byId.set('tabs-list-wrapper', wrapper);
  byId.set('tabs-list', list);
  byId.set('terminals', terminals);
  const xterm = fakeElement('textarea');
  document.activeElement = xterm;

  const state = {
    ctx, tabs, answers, overviewOn, overviewLayout: 'tall', overviewEnabled,
    fetches: [], opened: [], strip: [], overview: [], before: 0, layoutChanges: 0, shown: 0, menus: [],
    screens: {}, saved: [],
  };
  globalThis.fetch = async (url) => {
    state.fetches.push(url);
    const ids = decodeURIComponent(url.split('ids=')[1]).split(',');
    const prompts = {};
    for (const id of ids) prompts[id] = state.answers[id] || { prompt: null, supported: true };
    return { ok: true, status: 200, json: async () => ({ prompts }) };
  };
  const mod = await import(`../../public/js/project-layout.js?t=${++importCount}`);
  mod.init({
    getActiveContext: () => state.ctx,
    desktopTabs: () => state.tabs,
    overview: {
      enabled: () => state.overviewEnabled,
      isOn: () => state.overviewOn,
      layout: () => state.overviewLayout,
      set: (on, layout) => {
        state.overview.push(layout ? [on, layout] : [on]);
        state.overviewOn = on;
        if (layout) state.overviewLayout = layout;
      },
    },
    openTab: (id) => state.opened.push(id),
    showActiveTab: () => state.shown++,
    setStripActive: (on) => state.strip.push(on),
    beforeShow: () => state.before++,
    onLayoutChanged: () => state.layoutChanges++,
    iconMenu: (id, x, y) => state.menus.push(['icon', id, x, y]),
    desktopMenu: (x, y) => state.menus.push(['desktop', x, y]),
    peekScreen: (id) => state.screens[id] || null,
    saveOptions: (body) => state.saved.push(body),
  });
  const pane = () => terminals.children.find(c => c.id === 'project-desktop');
  const icons = () => (pane().children[0] ? pane().children[0].children : []);
  const names = () => icons().map(i => i.children[1].textContent);
  return { mod, state, wrapper, xterm, pane, icons, names };
}

const TABS = [
  { id: 'a1', name: 'claude', kind: 'agent', current: true },
  { id: 't1', name: 'zsh', kind: 'terminal' },
  { id: 'a2', name: '#549 Fix login', kind: 'agent', waiting: true },
  { id: 'd1', name: 'Charts', kind: 'display-tab' },
];

// ------------------------------------------------------------------------ the menu

test('the menu lists Tabs, the two overview grids and Desktop, with the current one ticked', async () => {
  const { mod, state } = await setup();
  const ids = (ctx) => mod.menuFor(ctx).map(i => i.id);
  const current = (ctx) => mod.menuFor(ctx).find(i => i.current).id;
  assert.deepStrictEqual(ids(FNCORE), ['tabs', 'tall', 'tiled', 'desktop']);
  assert.deepStrictEqual(mod.menuFor(FNCORE).map(i => i.label), ['Tabs', 'Overview — tall', 'Overview — tiled', 'Desktop']);
  assert.strictEqual(current(FNCORE), 'tabs', 'the default');

  state.overviewOn = true;
  state.overviewLayout = 'tiled';
  assert.strictEqual(current(FNCORE), 'tiled', "overview's own state, in its own layout");

  state.overviewEnabled = false;
  state.overviewOn = false;
  assert.deepStrictEqual(ids(FNCORE), ['tabs', 'desktop'], 'overview switched off in Settings offers no grids');
  assert.strictEqual(mod.layoutOf(null), 'tabs', 'All has no layout of its own');
});

test('Desktop is kept per project, in localStorage, and read back on load', async () => {
  const { mod } = await setup({ stored: ['ctx2'] });
  assert.strictEqual(mod.layoutOf(OTHER), 'desktop');
  assert.strictEqual(mod.layoutOf(FNCORE), 'tabs');
  mod.setLayout('desktop');
  assert.deepStrictEqual(JSON.parse(local.get(KEY)).sort(), ['ctx1', 'ctx2']);
  mod.setLayout('tabs');
  assert.deepStrictEqual(JSON.parse(local.get(KEY)), ['ctx2'], 'only the active project changes');
});

// --------------------------------------------------------------------- the desktop

test('picking Desktop takes the grid down first, then puts the desktop up: one icon per tab, named with its Summary', async () => {
  const { mod, state, pane, icons, names, xterm } = await setup({
    tabs: TABS,
    overviewOn: true,
    answers: { a1: { prompt: 'Why does the build fail on CI?', title: 'Fix CI build failure', supported: true } },
  });
  mod.setLayout('desktop');
  assert.deepStrictEqual(state.overview, [[false]], 'the grid comes down before the desktop goes up');
  assert.strictEqual(mod.layoutOf(FNCORE), 'desktop');
  assert.ok(mod.isUp());
  assert.strictEqual(state.before, 1, "a view's cards grid or task board is put away");
  assert.deepStrictEqual(state.strip, [false], 'no real tab reads as active under the desktop');
  assert.ok(xterm.blurred, 'keys can no longer reach the terminal underneath');
  assert.strictEqual(state.layoutChanges, 1, 'the rail relights its ⊞');
  assert.ok(!pane().classList.contains('hidden'));

  assert.deepStrictEqual(names(), ['claude', 'zsh', '#549 Fix login', 'Charts'], "until the Summaries land, the tab's name");
  await flush(); await flush();
  assert.strictEqual(state.fetches.length, 1);
  assert.match(state.fetches[0], /ids=a1,a2$/, 'only agents keep a transcript to read a Summary from');
  assert.deepStrictEqual(names(), ['Fix CI build failure', 'zsh', '#549 Fix login', 'Charts'],
    'an agent with no Summary yet keeps its name');

  const [a1, t1, a2, d1] = icons();
  assert.ok(a1.className.includes('kind-agent') && a1.className.includes('current'));
  assert.ok(t1.className.includes('kind-terminal'));
  assert.ok(a2.className.includes('waiting'), 'waiting for you');
  assert.ok(d1.className.includes('kind-display-tab'));
  assert.strictEqual(a1.children[0].textContent, '✦');
  assert.strictEqual(t1.children[0].textContent, '>_');
  assert.strictEqual(a1.title, 'Open claude');

  // A Custom Label is the Summary's first word, and arrives by ping.
  mod.onCustomLabel('a1', 'Release prep');
  assert.strictEqual(names()[0], 'Release prep');

  t1.listeners.click();
  assert.deepStrictEqual(state.opened, ['t1'], 'clicking an icon opens its tab');
});

test('nothing is drawn in the tab strip: the ⊞ is the way in, and back', async () => {
  const { mod, state, wrapper } = await setup({ tabs: TABS });
  assert.strictEqual(mod.isShowingFor(FNCORE), false);
  mod.setLayout('desktop');
  assert.strictEqual(mod.isShowingFor(FNCORE), true, "what the ⊞ reads to know a press means 'back to the tabs'");
  assert.strictEqual(mod.isShowingFor(OTHER), false, "another project's ⊞ still opens that one's desktop");
  assert.deepStrictEqual(wrapper.children.map(c => c.id), ['views-toggle', 'view-cards-tab', 'tabs-list'], 'the strip is untouched');

  mod.dismiss();   // app.js's switchTo(): an icon or a tab was opened
  assert.ok(!mod.isUp());
  assert.strictEqual(mod.isShowingFor(FNCORE), false, 'so the ⊞ goes back to normal');
  assert.strictEqual(mod.layoutOf(FNCORE), 'tabs', 'a desktop is a layout only while you look at it');
  assert.deepStrictEqual(JSON.parse(local.get(KEY)), [], 'and a reload will not bring it back');
  assert.deepStrictEqual(state.strip, [false, true], 'the active tab is marked again');
  assert.strictEqual(timers.size, 0, 'no poll while down');

  mod.setLayout('desktop');   // the ⊞ again
  assert.ok(mod.isUp(), 'the ⊞ raises it again');
});

test('a reload comes back to the desktop; leaving the project ends it, so you come back to tabs', async () => {
  const { mod, state, pane } = await setup({ tabs: TABS, stored: ['ctx1'] });
  assert.ok(!mod.isUp(), 'init alone does not raise it');
  mod.arrive();
  assert.ok(mod.isUp(), 'a reload never takes the desktop down, so it is raised again');

  const lit = state.layoutChanges;
  state.ctx = OTHER;
  mod.render();
  assert.ok(!mod.isUp(), 'the desktop belongs to the project it was raised in');
  assert.ok(pane().classList.contains('hidden'));
  assert.strictEqual(mod.isShowingFor(FNCORE), false, "Fncore's ⊞ goes back to normal while you are away");
  assert.strictEqual(mod.layoutOf(FNCORE), 'tabs');
  assert.deepStrictEqual(JSON.parse(local.get(KEY)), []);
  assert.strictEqual(state.layoutChanges, lit, 'nothing else to tell: onUpChanged is what repaints the ⊞');
  mod.arrive();
  assert.ok(!mod.isUp());

  state.ctx = FNCORE;
  mod.render();
  mod.arrive();
  assert.ok(!mod.isUp(), 'back in Fncore: its tabs, even after a reload');

  mod.setLayout('desktop');
  state.ctx = null;   // Decision mode sets the project aside
  mod.render();
  assert.ok(!mod.isUp());
});

test('picking the project goes back to its regular view: no desktop, your tab shown', async () => {
  const { mod, state, pane } = await setup({ tabs: TABS });
  mod.setLayout('desktop');
  assert.ok(mod.isUp());
  const changes = state.layoutChanges;
  mod.onPicked();
  assert.ok(!mod.isUp());
  assert.strictEqual(mod.layoutOf(FNCORE), 'tabs', 'no longer a desktop');
  assert.deepStrictEqual(JSON.parse(local.get(KEY)), [], 'and remembered as such');
  assert.ok(pane().classList.contains('hidden'));
  assert.strictEqual(state.shown, 1, 'the tab you were on is shown, fitted and focused');
  assert.strictEqual(state.layoutChanges, changes + 1, 'the rail unlights its ⊞');

  // Desktop as the layout but put down (a tab was opened from it): the pick still ends it,
  // with no tab to re-show because one already is.
  mod.setLayout('desktop');
  mod.dismiss();
  mod.onPicked();
  assert.strictEqual(mod.layoutOf(FNCORE), 'tabs');
  assert.strictEqual(state.shown, 1);

  // A project that is not a desktop is left alone.
  const settled = state.layoutChanges;
  mod.onPicked();
  assert.strictEqual(state.layoutChanges, settled);
});

test('Tabs from the menu, picked from the desktop, shows your tab', async () => {
  const { mod, state } = await setup({ tabs: TABS });
  mod.setLayout('desktop');
  mod.setLayout('tabs');
  assert.ok(!mod.isUp());
  assert.strictEqual(state.shown, 1);
  mod.setLayout('tabs');
  assert.strictEqual(state.shown, 1, 'nothing to come back from');
});

test('an arrival before the projects load waits for them — unless a tab is switched to first', async () => {
  const { mod, state } = await setup({ ctx: null, tabs: TABS, stored: ['ctx1'] });
  mod.arrive();
  assert.ok(!mod.isUp());
  state.ctx = FNCORE;
  mod.render();
  assert.ok(mod.isUp(), 'the reload lands on the desktop');

  mod.dismiss();
  state.ctx = null;
  mod.arrive();
  mod.dismiss();      // a tab was switched to
  state.ctx = FNCORE;
  mod.render();
  assert.ok(!mod.isUp());
});

test('an overview layout takes the desktop away; overview switched on by its own key does too', async () => {
  const { mod, state } = await setup({ tabs: TABS });
  mod.setLayout('desktop');
  mod.setLayout('tiled');
  assert.ok(!mod.isUp());
  assert.deepStrictEqual(state.overview, [[false], [true, 'tiled']]);
  assert.strictEqual(mod.layoutOf(FNCORE), 'tiled');
  mod.setLayout('tabs');
  assert.deepStrictEqual(state.overview.at(-1), [false]);
  assert.strictEqual(mod.layoutOf(FNCORE), 'tabs');

  mod.setLayout('desktop');
  state.overviewOn = true;   // ⌘O
  mod.onOverviewOn();
  assert.ok(!mod.isUp());
  assert.strictEqual(mod.layoutOf(FNCORE), 'tiled', "the grid, in overview's own (browser-wide) choice of the two");
  assert.deepStrictEqual(JSON.parse(local.get(KEY)), []);
});

test('a project with no tabs draws no desktop: its empty state says how to start one', async () => {
  const { mod, pane } = await setup({ tabs: [] });
  mod.setLayout('desktop');
  assert.ok(pane().classList.contains('hidden'));
});

test('project-layout.js never imports the views modules or overview-mode.js', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'project-layout.js'), 'utf8');
  for (const m of ['context-views', 'project-views', 'overview-mode']) {
    assert.ok(!new RegExp(`from '\\./${m}\\.js'`).test(src), m);
  }
});

// ------------------------------------------------------------------------ right-click

test('right-click: an icon opens its tab\'s menu, the empty desktop the New menu', async () => {
  const { mod, state, pane, icons } = await setup({ tabs: TABS });
  mod.setLayout('desktop');
  let stopped = 0, prevented = 0;
  const rightClick = (target) => pane().listeners.contextmenu({
    target, clientX: 40, clientY: 50,
    preventDefault: () => prevented++, stopPropagation: () => stopped++,
  });
  // A press on the icon's label: closest() walks up to the icon.
  const t1 = icons()[1];
  rightClick({ closest: (sel) => (sel === '.desktop-icon' ? t1 : null) });
  rightClick({ closest: () => null });
  assert.deepStrictEqual(state.menus, [['icon', 't1', 40, 50], ['desktop', 40, 50]]);
  assert.strictEqual(prevented, 2, "never the browser's own menu");
  assert.strictEqual(stopped, 2, "tab-manager's document listener would close the menu as it bubbled on");
  assert.deepStrictEqual(state.opened, [], 'a right-click opens nothing');
});

// ------------------------------------------------------------------------ ⌘O

test('⌘O cycles tabs → overview → desktop → tabs, going by what is on screen', async () => {
  const { mod, state } = await setup({ tabs: TABS });
  assert.strictEqual(mod.cycleKey(false), false, "tabs → overview is overview's own toggle");

  assert.strictEqual(mod.cycleKey(true), true, 'overview → desktop');
  assert.ok(mod.isUp());
  assert.strictEqual(mod.layoutOf(FNCORE), 'desktop');
  assert.deepStrictEqual(state.overview.at(-1), [false], 'the grid goes first');

  assert.strictEqual(mod.cycleKey(false), true, 'desktop → tabs');
  assert.ok(!mod.isUp());
  assert.strictEqual(mod.layoutOf(FNCORE), 'tabs');
  assert.strictEqual(state.shown, 1, 'with your tab shown');

  mod.setLayout('desktop');
  mod.dismiss();   // an icon was opened: a tab is on screen
  assert.strictEqual(mod.cycleKey(false), false, 'so the next step is overview, not tabs');

  state.ctx = null;   // All, Decision mode: no desktop in the cycle
  assert.strictEqual(mod.cycleKey(true), false);
});

test('an autonomous session is dimmed like its tab, and still opens', async () => {
  const tabs = TABS.map(t => (t.id === 'a2' ? { ...t, autonomous: true } : t));
  const { mod, state, icons } = await setup({ tabs });
  mod.setLayout('desktop');
  const a2 = icons()[2];
  assert.ok(a2.className.includes('autonomous'));
  assert.ok(!icons()[0].className.includes('autonomous'));
  a2.listeners.click();
  assert.deepStrictEqual(state.opened, ['a2']);

  // The daemon clears it when the agent stops: the icon brightens on the next draw.
  state.tabs = TABS;
  mod.render();
  assert.ok(!icons()[2].className.includes('autonomous'));
});

test("customLabelOf is the Custom Label the icon shows, for its Rename to start from", async () => {
  const { mod, names } = await setup({ tabs: TABS, answers: { a1: { prompt: 'Fix CI', title: null, customLabel: 'Release prep', supported: true } } });
  mod.setLayout('desktop');
  await flush(); await flush();
  assert.strictEqual(mod.customLabelOf('a1'), 'Release prep');
  assert.strictEqual(names()[0], 'Release prep');
  assert.strictEqual(mod.customLabelOf('t1'), null);
  mod.onCustomLabel('a1', 'Ship it');   // the ping after a save
  assert.strictEqual(mod.customLabelOf('a1'), 'Ship it');
  assert.strictEqual(names()[0], 'Ship it', 'and the icon is renamed');
});

// ------------------------------------------------------------------ status, peek, options

const key = (k) => ({ key: k, preventDefault() { this.prevented = true; }, stopPropagation() {} });
const statusLine = (iconEl) => iconEl.children.find(c => c.className.split(' ').includes('desktop-icon-status')) || null;
const peekOf = (pane) => pane().children.find(c => c.className === 'desktop-peek') || null;

test('statusOf: what an agent is doing, in the tab strip\'s words, with how long it has waited', async () => {
  const { mod } = await setup();
  const now = 10 * 3600 * 1000;
  assert.strictEqual(mod.statusOf({ kind: 'agent', waiting: false }, now), 'Working');
  assert.strictEqual(mod.statusOf({ kind: 'agent', waiting: true, waitingSince: now - 30 * 1000 }, now), 'Waiting', 'under a minute says no time');
  assert.strictEqual(mod.statusOf({ kind: 'agent', waiting: true, waitingSince: now - 20 * 60000 }, now), 'Waiting · 20m');
  assert.strictEqual(mod.statusOf({ kind: 'agent', waiting: true, waitingSince: now - 3 * 3600000, asking: { kind: 'question', text: 'Which?' } }, now), 'Asking · 3h');
  assert.strictEqual(mod.statusOf({ kind: 'agent', waiting: true, waitingSince: now - 50 * 3600000, asking: { kind: 'permission' } }, now), 'Needs permission · 2d');
  assert.strictEqual(mod.statusOf({ kind: 'agent', waiting: true }, now), 'Waiting', 'no stamp from an older daemon: no time');
  assert.strictEqual(mod.statusOf({ kind: 'terminal', waiting: true }, now), '', 'only an agent has a status');
  assert.strictEqual(mod.statusOf({ kind: 'display-tab' }, now), '');
});

test('the status line is under each agent\'s name by default, and the setting takes it away', async () => {
  const tabs = [
    { id: 'a1', name: 'claude', kind: 'agent' },
    { id: 'a2', name: 'fix', kind: 'agent', waiting: true, waitingSince: Date.now() - 20 * 60000 },
    { id: 't1', name: 'zsh', kind: 'terminal' },
  ];
  const { mod, pane, icons } = await setup({ tabs, stored: ['ctx1'] });
  mod.arrive();
  assert.ok(pane().classList.contains('with-status'));
  assert.deepStrictEqual(icons().map(i => statusLine(i)?.textContent || null), ['Working', 'Waiting · 20m', null]);
  assert.ok(statusLine(icons()[1]).classList.contains('waiting'), 'a waiting status is marked');

  mod.setOptions({ status: false });
  assert.ok(!pane().classList.contains('with-status'));
  assert.deepStrictEqual(icons().map(i => statusLine(i)), [null, null, null]);
  mod.setOptions({});   // a settings message without the field leaves it as it was
  assert.strictEqual(mod.optionsOf().status, false);
});

test('the poll moves the waits on', async () => {
  const tabs = [{ id: 'a2', name: 'fix', kind: 'agent', waiting: true, waitingSince: Date.now() - 4 * 60000 }];
  const { mod, icons } = await setup({ tabs, stored: ['ctx1'] });
  mod.arrive();
  assert.strictEqual(statusLine(icons()[0]).textContent, 'Waiting · 4m');
  tabs[0].waitingSince -= 2 * 60000;
  for (const t of timers) t.fn();
  assert.strictEqual(statusLine(icons()[0]).textContent, 'Waiting · 6m');
});

test('Space on an icon peeks at its screen, and again puts it away; a tab with no terminal has none', async () => {
  const { mod, state, pane, icons } = await setup({ tabs: TABS, stored: ['ctx1'] });
  state.screens.a1 = ['> fix the login', '', '● Done.   ', '', '', ''];
  mod.arrive();
  const a1 = icons()[0];
  const ev = key(' ');
  a1.listeners.keydown(ev);
  assert.ok(ev.prevented, 'Space does not press the button');
  assert.strictEqual(peekOf(pane)?.textContent, '> fix the login\n\n● Done.', 'trailing blanks trimmed');

  state.screens.a1 = ['> fix the login', '● Done. Merged.'];
  const refresh = [...timers].at(-1);
  refresh.fn();
  assert.strictEqual(peekOf(pane).textContent, '> fix the login\n● Done. Merged.', 'it keeps up with the screen');

  a1.listeners.keydown(key(' '));
  assert.strictEqual(peekOf(pane), null);

  const d1 = icons()[3];   // a display tab: no terminal to peek at
  d1.listeners.keydown(key(' '));
  assert.strictEqual(peekOf(pane), null);
});

test('hovering an icon peeks after a moment; leaving, opening a tab or the setting puts it away', async () => {
  const { mod, state, pane, icons } = await setup({ tabs: TABS, stored: ['ctx1'] });
  state.screens.a1 = ['claude screen'];
  state.screens.t1 = ['$ ls'];
  mod.arrive();
  icons()[0].listeners.mouseenter();
  assert.strictEqual(peekOf(pane), null, 'not at once: a pointer passing over is not a peek');
  icons()[0].listeners.mouseleave();
  await new Promise(r => setTimeout(r, 450));
  assert.strictEqual(peekOf(pane), null, 'left before the moment was up');

  icons()[1].listeners.mouseenter();
  await new Promise(r => setTimeout(r, 450));
  assert.strictEqual(peekOf(pane)?.textContent, '$ ls');
  icons()[1].listeners.mouseleave();
  assert.strictEqual(peekOf(pane), null);

  icons()[1].listeners.keydown(key(' '));
  assert.ok(peekOf(pane));
  mod.dismiss();
  assert.strictEqual(peekOf(pane), null, 'the desktop going down takes it with it');

  mod.setLayout('desktop');
  mod.setOptions({ peek: false });
  icons()[1].listeners.keydown(key(' '));
  icons()[1].listeners.mouseenter();
  await new Promise(r => setTimeout(r, 450));
  assert.strictEqual(peekOf(pane), null, 'peek switched off');
});

test('Show Desktop Layout Options: two ticks that save as you tick them, and Done', async () => {
  const { mod, state, pane, icons } = await setup({ tabs: TABS, stored: ['ctx1'] });
  mod.arrive();
  mod.showOptions();
  const overlay = root.children.find(c => c.className.includes('desktop-options'));
  assert.ok(overlay, 'the dialog is up');
  const modal = overlay.children[0];
  assert.strictEqual(modal.children[0].textContent, 'Desktop Layout Options');
  const rows = modal.children.filter(c => c.tag === 'label');
  assert.deepStrictEqual(rows.map(r => r.children[1].textContent), [
    'Show what each agent is doing under its name',
    "Peek at a tab's screen when you hover its icon, or press Space on it",
  ]);
  const [statusBox, peekBox] = rows.map(r => r.children[0]);
  assert.deepStrictEqual([statusBox.checked, peekBox.checked], [true, true], 'both default on');

  statusBox.checked = false;
  statusBox.listeners.change();
  assert.deepStrictEqual(state.saved, [{ desktopStatus: false }]);
  assert.strictEqual(statusLine(icons()[0]), null, 'applied at once, before the broadcast');
  assert.ok(!pane().classList.contains('with-status'));

  peekBox.checked = false;
  peekBox.listeners.change();
  assert.deepStrictEqual(state.saved.at(-1), { desktopPeek: false });
  assert.deepStrictEqual(mod.optionsOf(), { status: false, peek: false });

  const done = modal.children.at(-1).children[0];
  assert.strictEqual(done.textContent, 'Done');
  done.listeners.click();
  assert.ok(!root.children.includes(overlay), 'Done closes it');
});
