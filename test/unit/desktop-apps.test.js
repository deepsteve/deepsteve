// Unit tests for public/js/desktop-apps.js: the Mac-style app bar along the bottom of a project's
// Desktop, the app it opens beside the session icons, and the divider between them. The bar is
// resized from its top edge, and its right-click puts it under the terminal on Tabs as well.
//
// No browser, no daemon: stubbed DOM globals, and the module is re-imported with a unique ?query
// per test so its state starts fresh. What app.js would supply comes through the callbacks.
//
// Run: node --test test/unit/desktop-apps.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

function fakeElement(tag = 'div') {
  const classes = new Set();
  let children = [];
  let text = '';
  const props = {};
  const el = {
    tag, id: '', title: '', dataset: {}, attrs: {}, listeners: {},
    style: { setProperty: (k, v) => { props[k] = v; }, getPropertyValue: (k) => props[k] },
    get children() { return children; },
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
    replaceChildren: (...kids) => { children = []; for (const k of kids) el.appendChild(k); },
    setAttribute: (k, v) => { el.attrs[k] = String(v); },
    contains: (other) => other === el || children.some(c => c.contains?.(other)),
    getBoundingClientRect: () => el.rect || { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 },
    remove: () => {
      if (!el.parent) return;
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
const body = fakeElement('body');
body.parent = {};
const docListeners = {};
globalThis.document = {
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => fakeElement(tag),
  addEventListener: (ev, fn) => { docListeners[ev] = fn; },
  removeEventListener: (ev) => { delete docListeners[ev]; },
  body,
};
const winListeners = {};
globalThis.window = {
  innerWidth: 1400,
  innerHeight: 900,
  addEventListener: (ev, fn) => { winListeners[ev] = fn; },
  removeEventListener: (ev, fn) => { if (winListeners[ev] === fn) delete winListeners[ev]; },
};
// A top-level window, so storage keys carry no nesting prefix (storage-namespace.js).
globalThis.window.parent = globalThis.window;
const local = new Map();
globalThis.localStorage = {
  getItem: (k) => (local.has(k) ? local.get(k) : null),
  setItem: (k, v) => local.set(k, String(v)),
  removeItem: (k) => local.delete(k),
};

const SIZE_KEY = 'deepsteve-desktop-bar-size';
const SPLIT_KEY = 'deepsteve-desktop-app-split';
const TABS_KEY = 'deepsteve-desktop-bar-on-tabs';
const PROJECT = { id: 'ctx1', name: 'Acme' };
const TASKS = { id: 'tasks', label: 'Tasks', icon: '/mods/tasks/pad.svg' };
let importCount = 0;

/** Fresh module and DOM. `state` is what the callbacks read and record. */
async function setup({ apps = [TASKS], ctx = PROJECT, desktopUp = false, overview = false, stored = {} } = {}) {
  byId.clear();
  local.clear();
  for (const [k, v] of Object.entries(stored)) local.set(k, String(v));
  for (const k of Object.keys(winListeners)) delete winListeners[k];
  body.replaceChildren();
  const terminals = fakeElement();
  terminals.id = 'terminals';
  terminals.parent = {};
  byId.set('terminals', terminals);

  const state = { apps, ctx, desktopUp, overview, created: [], released: [], desktopOpened: 0 };
  const mod = await import(`../../public/js/desktop-apps.js?t=${++importCount}`);
  mod.init({
    apps: () => state.apps,
    createFrame: (id) => { state.created.push(id); const f = fakeElement('iframe'); f.appId = id; return f; },
    releaseFrame: (id) => state.released.push(id),
    getActiveContext: () => state.ctx,
    isDesktopUp: () => state.desktopUp,
    isOverview: () => state.overview,
    openDesktop: () => { state.desktopOpened++; state.desktopUp = true; mod.render(); },
  });
  const find = (id) => terminals.children.find(c => c.id === id);
  const dock = () => find('desktop-dock');
  const bar = () => dock().children.find(c => c.className === 'desktop-dock-bar');
  const grip = () => dock().children.find(c => c.className === 'desktop-dock-grip');
  const buttons = () => bar().children;
  const v = (name, el = terminals) => el.style.getPropertyValue(name);
  return { mod, state, terminals, dock, bar, grip, buttons, app: () => find('desktop-app'), divider: () => find('desktop-divider'), v };
}

const STRIP = (size) => `${size + 22}px`;

// ------------------------------------------------------------------------- the bar

test('no desktop apps, no bar', async () => {
  const { mod, state, dock, v } = await setup({ apps: [], desktopUp: true });
  assert.strictEqual(mod.placement(), null);
  assert.ok(dock().classList.contains('hidden'));
  assert.strictEqual(v('--ds-dock-h'), '0px');
  state.apps = [TASKS];
  mod.render();
  assert.strictEqual(mod.placement(), 'desktop', 'an app switched on brings it back');
});

test('the bar shows on the desktop, and by default only there', async () => {
  const { mod, state, dock, buttons, v } = await setup();
  assert.strictEqual(mod.placement(), null, 'Tabs: not until its right-click puts it there');
  assert.ok(dock().classList.contains('hidden'));

  state.desktopUp = true;
  mod.render();
  assert.strictEqual(mod.placement(), 'desktop');
  assert.ok(!dock().classList.contains('hidden'));
  assert.ok(!dock().classList.contains('on-tabs'));
  assert.strictEqual(v('--ds-dock-h'), STRIP(44), 'the desktop ends above the bar');
  assert.strictEqual(v('--ds-tabs-dock-h'), '0px', 'no terminal makes room for a bar that is not on Tabs');
  assert.strictEqual(v('--ds-dock-icon', dock()), '44px');

  const [tasks] = buttons();
  assert.strictEqual(tasks.dataset.id, 'tasks');
  assert.strictEqual(tasks.title, 'Open Tasks');
  const img = tasks.children[0].children[0];
  assert.strictEqual(img.src, '/mods/tasks/pad.svg', "the mod's own icon");
});

test('an app with no icon gets a monogram', async () => {
  const { buttons } = await setup({ apps: [{ id: 'notes', label: 'notes', icon: null }], desktopUp: true });
  const tile = buttons()[0].children[0];
  assert.ok(tile.classList.contains('monogram'));
  assert.strictEqual(tile.textContent, 'N');
});

// ----------------------------------------------------------------- the split pane

test('clicking an app opens it beside the icons, and clicking it again closes it', async () => {
  const { mod, state, buttons, app, divider, v } = await setup({ desktopUp: true });
  buttons()[0].listeners.click();
  assert.strictEqual(mod.openAppId(), 'tasks');
  assert.deepStrictEqual(state.created, ['tasks']);
  assert.strictEqual(app().children[0].appId, 'tasks', "the app's page sits in the right-hand pane");
  assert.ok(!app().classList.contains('hidden'));
  assert.ok(!divider().classList.contains('hidden'), 'the divider is there while an app is open');
  assert.strictEqual(v('--ds-desktop-app-w'), '50.00%', 'the icons give up the right half');
  const [open] = buttons();
  assert.ok(open.classList.contains('open'), "the open app's dot");
  assert.strictEqual(open.attrs['aria-pressed'], 'true');
  assert.strictEqual(open.title, 'Close Tasks');

  open.listeners.click();
  assert.strictEqual(mod.openAppId(), null);
  assert.deepStrictEqual(state.released, ['tasks'], 'closing takes its page down');
  assert.ok(app().classList.contains('hidden'));
  assert.ok(divider().classList.contains('hidden'));
  assert.strictEqual(v('--ds-desktop-app-w'), '0px', 'the icons have the whole desktop again');
});

test('the open app stays loaded while the desktop is down, and comes back as it was', async () => {
  const { mod, state, buttons, app, v } = await setup({ desktopUp: true });
  buttons()[0].listeners.click();
  state.desktopUp = false;
  mod.render();
  assert.ok(app().classList.contains('hidden'));
  assert.strictEqual(v('--ds-desktop-app-w'), '0px');
  assert.deepStrictEqual(state.released, [], 'not taken down');
  state.desktopUp = true;
  mod.render();
  assert.ok(!app().classList.contains('hidden'));
  assert.deepStrictEqual(state.created, ['tasks'], 'the same page, not a second one');
});

test('an app whose mod is switched off closes', async () => {
  const { mod, state, buttons } = await setup({ desktopUp: true });
  buttons()[0].listeners.click();
  state.apps = [];
  mod.render();
  assert.strictEqual(mod.openAppId(), null);
  assert.deepStrictEqual(state.released, ['tasks']);
});

test('a page that cannot be had leaves nothing open', async () => {
  const { mod, state, buttons } = await setup({ desktopUp: true });
  mod.init({ apps: () => state.apps, createFrame: () => null, isDesktopUp: () => true, getActiveContext: () => PROJECT });
  buttons()[0].listeners.click();
  assert.strictEqual(mod.openAppId(), null);
});

// ---------------------------------------------------------------------- on Tabs

const rightClick = (el) => {
  const ev = { clientX: 40, clientY: 50, prevented: 0, stopped: 0 };
  ev.preventDefault = () => ev.prevented++;
  ev.stopPropagation = () => ev.stopped++;
  el.listeners.contextmenu(ev);
  return ev;
};
const menu = () => body.children.find(c => c.className.includes('desktop-dock-menu'));

test('right-click on the bar puts it under the terminal on Tabs, and takes it away again', async () => {
  const { mod, state, dock, v } = await setup({ desktopUp: true });
  const ev = rightClick(dock());
  assert.strictEqual(ev.prevented, 1, "never the browser's own menu");
  assert.strictEqual(ev.stopped, 1);
  const [item] = menu().children;
  assert.strictEqual(item.textContent, 'Show this bar under the terminal on Tabs');
  item.onclick();
  assert.ok(mod.isOnTabs());
  assert.strictEqual(local.get(TABS_KEY), '1', 'a browser-wide preference');
  assert.strictEqual(menu(), undefined, 'picking closes the menu');

  state.desktopUp = false;
  mod.render();
  assert.strictEqual(mod.placement(), 'tabs');
  assert.ok(dock().classList.contains('on-tabs'));
  assert.strictEqual(v('--ds-tabs-dock-h'), STRIP(44), 'the terminal ends above the bar');

  rightClick(dock());
  const [hide] = menu().children;
  assert.strictEqual(hide.textContent, 'Hide this bar on Tabs');
  hide.onclick();
  assert.strictEqual(mod.placement(), null);
  assert.strictEqual(local.has(TABS_KEY), false);
  assert.strictEqual(v('--ds-tabs-dock-h'), '0px');
});

test('on Tabs the bar is only where there is a project and no overview grid', async () => {
  const { mod, state, v } = await setup({ stored: { [TABS_KEY]: '1' } });
  assert.strictEqual(mod.placement(), 'tabs');
  state.overview = true;
  mod.render();
  assert.strictEqual(mod.placement(), null, 'overview tiles the terminals; no bar under them');
  state.overview = false;
  state.ctx = null;
  mod.render();
  assert.strictEqual(mod.placement(), null, 'All has no Desktop for the bar to open');
  assert.strictEqual(v('--ds-tabs-dock-h'), '0px');
});

test('the terminal keeps the bar\'s room while the desktop covers it, so it is never resized under it', async () => {
  const { mod, state, v } = await setup({ stored: { [TABS_KEY]: '1' } });
  assert.strictEqual(v('--ds-tabs-dock-h'), STRIP(44));
  state.desktopUp = true;
  mod.render();
  assert.strictEqual(mod.placement(), 'desktop');
  assert.strictEqual(v('--ds-tabs-dock-h'), STRIP(44));
});

test('on Tabs, clicking an app puts the project on its Desktop with the app open', async () => {
  const { mod, state, buttons, app, v } = await setup({ stored: { [TABS_KEY]: '1' } });
  const [tasks] = buttons();
  assert.strictEqual(tasks.title, 'Open Tasks on the Desktop');
  tasks.listeners.click();
  assert.strictEqual(state.desktopOpened, 1);
  assert.strictEqual(mod.placement(), 'desktop');
  assert.strictEqual(mod.openAppId(), 'tasks');
  assert.ok(!app().classList.contains('hidden'));
  assert.strictEqual(v('--ds-desktop-app-w'), '50.00%');

  // Already open: from Tabs it opens the Desktop, it never closes the app.
  state.desktopUp = false;
  mod.render();
  buttons()[0].listeners.click();
  assert.strictEqual(mod.openAppId(), 'tasks');
});

// ---------------------------------------------------------------------- resizing

const drag = (handle, from, moves) => {
  handle.listeners.pointerdown({ button: 0, clientX: from.x, clientY: from.y, preventDefault() {} });
  for (const m of moves) winListeners.pointermove({ clientX: m.x, clientY: m.y });
};
const release = () => winListeners.pointerup({});

test('dragging the bar\'s top edge resizes it and its icons; the size is saved when you let go', async () => {
  const { dock, grip, terminals, v } = await setup({ desktopUp: true });
  drag(grip(), { x: 0, y: 500 }, [{ x: 0, y: 480 }]);
  assert.ok(terminals.classList.contains('desktop-dragging'), "an app's page can't swallow the pointer");
  assert.strictEqual(v('--ds-dock-icon', dock()), '64px', 'up is bigger');
  assert.strictEqual(v('--ds-dock-h'), STRIP(64), 'the strip grows with its icons');
  assert.strictEqual(local.has(SIZE_KEY), false, 'not saved mid-drag');
  winListeners.pointermove({ clientX: 0, clientY: 0 });
  assert.strictEqual(v('--ds-dock-icon', dock()), '96px', 'clamped');
  winListeners.pointermove({ clientX: 0, clientY: 900 });
  assert.strictEqual(v('--ds-dock-icon', dock()), '28px', 'clamped');
  release();
  assert.strictEqual(local.get(SIZE_KEY), '28');
  assert.ok(!terminals.classList.contains('desktop-dragging'));
  assert.strictEqual(winListeners.pointermove, undefined, 'the drag lets go of the window');
});

test('dragging the divider sets both widths, clamped, and saves the split', async () => {
  const { mod, buttons, divider, terminals, v } = await setup({ desktopUp: true });
  terminals.rect = { left: 0, right: 1000, top: 0, bottom: 800, width: 1000, height: 800 };
  buttons()[0].listeners.click();
  drag(divider(), { x: 500, y: 300 }, [{ x: 700, y: 300 }]);
  assert.strictEqual(v('--ds-desktop-app-w'), '30.00%');
  winListeners.pointermove({ clientX: 10, clientY: 300 });
  assert.strictEqual(v('--ds-desktop-app-w'), '80.00%', 'the icons keep a fifth');
  release();
  assert.strictEqual(local.get(SPLIT_KEY), '0.8');
  assert.strictEqual(mod.splitOf(), 0.8);
});

test('the size, the split and Tabs are read back on load; nonsense falls back', async () => {
  const a = await setup({ stored: { [SIZE_KEY]: '60', [SPLIT_KEY]: '0.35', [TABS_KEY]: '1' } });
  assert.strictEqual(a.mod.sizeOf(), 60);
  assert.strictEqual(a.mod.splitOf(), 0.35);
  assert.ok(a.mod.isOnTabs());
  const b = await setup({ stored: { [SIZE_KEY]: 'huge', [SPLIT_KEY]: '7' } });
  assert.strictEqual(b.mod.sizeOf(), 44);
  assert.strictEqual(b.mod.splitOf(), 0.8);
  assert.ok(!b.mod.isOnTabs());
});

test('desktop-apps.js imports nothing but storage-namespace.js', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'desktop-apps.js'), 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1]);
  assert.deepStrictEqual(imports, ['./storage-namespace.js']);
});
