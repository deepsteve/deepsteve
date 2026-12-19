// Unit tests for the desktop-app half of public/js/mod-manager.js: which mods are desktop apps
// (`"desktopApp"` in the manifest), the page it builds for one (the mod's entry with ?desktop=1,
// under the shared mod sandbox), and the bridge subscriptions that page holds. It runs beside the
// same mod's panel, so each must drop only its own: closing the desktop app may not deafen the
// panel, and the panel's reload may not deafen the app.
//
// Run: node --test test/unit/desktop-app-frames.test.js

const { test } = require('node:test');
const assert = require('node:assert');

const storeMap = new Map();
globalThis.localStorage = {
  getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
  setItem: (k, v) => storeMap.set(k, String(v)),
  removeItem: (k) => storeMap.delete(k),
};
globalThis.sessionStorage = globalThis.localStorage;

let allElements = [];

function fakeElement(tag = 'div') {
  const classes = new Set();
  const children = [];
  let text = '';
  const el = {
    tag, title: '', style: {}, dataset: {}, children, listeners: {},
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
    // Every listener kept: a panel's iframe has a second 'load' listener once it is focused.
    addEventListener: (ev, fn) => { (el.listeners[ev] ||= []).push(fn); },
    removeEventListener: () => {},
    appendChild: (child) => { children.push(child); child.parent = el; return child; },
    append: (...kids) => { for (const k of kids) el.appendChild(k); },
    insertBefore: (child, ref) => {
      const i = children.indexOf(ref);
      children.splice(i === -1 ? children.length : i, 0, child);
      child.parent = el;
      return child;
    },
    setAttribute: (k, v) => { el[k] = v; },
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: (other) => other === el,
    getBoundingClientRect: () => ({ right: 0, bottom: 0, width: 0, height: 0 }),
    remove: () => {
      el.removed = true;
      const p = el.parent;
      if (p) { const i = p.children.indexOf(el); if (i >= 0) p.children.splice(i, 1); }
      el.parent = null;
    },
  };
  Object.defineProperty(el, 'className', {
    get: () => [...classes].join(' '),
    set: (v) => { classes.clear(); for (const c of String(v).split(/\s+/)) if (c) classes.add(c); },
  });
  Object.defineProperty(el, 'textContent', {
    get: () => text,
    set: (v) => { text = String(v); children.length = 0; },
  });
  Object.defineProperty(el, 'parentNode', { get: () => el.parent || null });
  Object.defineProperty(el, 'nextSibling', {
    get: () => {
      const sibs = el.parent?.children || [];
      return sibs[sibs.indexOf(el) + 1] || null;
    },
  });
  el.id = '';
  allElements.push(el);
  return el;
}

globalThis.document = {
  getElementById: (id) => allElements.find(e => e.id === id) || null,
  createElement: (tag) => fakeElement(tag),
  querySelectorAll: () => [],
  querySelector: () => null,
  addEventListener: () => {},
  removeEventListener: () => {},
  body: { style: {}, appendChild: () => {} },
};
globalThis.window = { innerWidth: 1400, innerHeight: 900, addEventListener: () => {}, dispatchEvent: () => {} };
globalThis.window.parent = globalThis.window;
globalThis.requestAnimationFrame = (fn) => fn();

const MODS = [
  { id: 'tasks', name: 'Tasks', entry: 'index.html', display: 'panel', toolbar: { label: 'Tasks' }, desktopApp: { icon: 'pad.svg' } },
  { id: 'notes', name: 'Notes', entry: 'main.html', desktopApp: true },
  { id: 'off', name: 'Off', entry: 'index.html', desktopApp: true },
  { id: 'tower', name: 'Tower', entry: 'index.html' },
  { id: 'skill:x', name: 'x', type: 'skill', entry: 'x', desktopApp: true },
];
let importCount = 0;

async function setup() {
  allElements = [];
  storeMap.clear();
  storeMap.set('deepsteve-enabled-mods', JSON.stringify(['tasks', 'notes', 'tower', 'skill:x']));
  const appRoot = fakeElement();
  const terminals = fakeElement();
  terminals.id = 'terminals';
  appRoot.appendChild(terminals);
  const tabs = fakeElement();
  tabs.id = 'tabs';
  const layoutToggle = fakeElement('button');
  layoutToggle.id = 'layout-toggle';
  tabs.appendChild(layoutToggle);
  const modsBtn = fakeElement('button');
  modsBtn.id = 'mods-btn';
  tabs.appendChild(modsBtn);
  globalThis.fetch = (url) => {
    if (String(url).includes('/api/mods')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ mods: MODS, deepsteveVersion: '9.9.9' }) });
    }
    return Promise.reject(new Error('unexpected fetch ' + url));
  };
  const url = new URL('../../public/js/mod-manager.js', `file://${__filename}`);
  url.search = `?t=${++importCount}`;
  const mod = await import(url.href);
  mod.ModManager.init({
    getSessions: () => [],
    getActiveSessionId: () => null,
    focusSession: () => {},
    getWindowId: () => 'w1',
    onViewChanged: () => {},
  });
  await mod.ModManager.loadAvailableMods();
  return mod.ModManager;
}

/** Fire an iframe's load, as the browser would once its page is there, and return its bridge. */
function load(iframe) {
  iframe.contentWindow = { addEventListener: () => {}, focus: () => {} };
  for (const fn of iframe.listeners.load) fn();
  return iframe.contentWindow.deepsteve;
}

const panelFrame = () => allElements.find(e => e.tag === 'iframe' && /^\/mods\/tasks\/index\.html(\?v=\d+)?$/.test(e.src));

test('the desktop apps are the enabled mods that declare one, with their icons', async () => {
  const MM = await setup();
  assert.deepStrictEqual(MM.getDesktopApps(), [
    { id: 'tasks', label: 'Tasks', icon: '/mods/tasks/pad.svg' },
    { id: 'notes', label: 'Notes', icon: null },
  ], 'not a disabled mod, not a skill pseudo-mod; the label is the toolbar label, else the name');
});

test("a desktop app's page is the mod's entry with ?desktop=1, in the shared mod sandbox", async () => {
  const MM = await setup();
  const frame = MM.createDesktopAppFrame('notes');
  assert.match(frame.src, /^\/mods\/notes\/main\.html\?desktop=1&v=\d+$/);
  assert.match(frame.sandbox, /allow-scripts/);
  assert.match(frame.sandbox, /allow-same-origin/, 'the bridge needs it, as for every mod page');
  assert.strictEqual(frame.title, 'Notes');
  assert.strictEqual(MM.createDesktopAppFrame('tower'), null, 'a mod that is not a desktop app');
  assert.strictEqual(MM.createDesktopAppFrame('off'), null, 'a disabled one');
});

test('the desktop app and the panel beside it each drop only their own subscriptions', async () => {
  const MM = await setup();
  const panel = load(panelFrame());
  const heard = { panel: 0, desktop: 0 };
  panel.onTasksChanged(() => heard.panel++);
  const frame = MM.createDesktopAppFrame('tasks');
  const desktop = load(frame);
  desktop.onTasksChanged(() => heard.desktop++);
  assert.ok(desktop.getSettings, 'bridged as the mod itself, so its settings are the mod\'s');

  MM.notifyTasksChanged([]);
  assert.deepStrictEqual(heard, { panel: 1, desktop: 1 });

  // The panel's page changed: its reload drops the panel's subscriptions, and reloads the app.
  MM.handleModChanged('tasks');
  assert.match(frame.src, /\?desktop=1&v=\d+$/, 'the app reloads with the new code, still on the desktop');
  MM.notifyTasksChanged([]);
  assert.deepStrictEqual(heard, { panel: 1, desktop: 2 }, "the app kept its own until its reload lands");

  // The app's reload lands: what its old page subscribed goes, and the new page subscribes.
  const reloaded = load(frame);
  MM.notifyTasksChanged([]);
  assert.deepStrictEqual(heard, { panel: 1, desktop: 2 });
  reloaded.onTasksChanged(() => heard.desktop++);
  load(panelFrame()).onTasksChanged(() => heard.panel++);
  MM.notifyTasksChanged([]);
  assert.deepStrictEqual(heard, { panel: 2, desktop: 3 });

  // Closing the app takes its page and its subscriptions, and leaves the panel's.
  MM.releaseDesktopAppFrame('tasks');
  assert.ok(frame.removed);
  MM.notifyTasksChanged([]);
  assert.deepStrictEqual(heard, { panel: 3, desktop: 3 });
});
