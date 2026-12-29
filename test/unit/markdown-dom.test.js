// public/js/markdown-dom.js: agent markdown as DOM nodes, for Super view.
//
// Run: node --test test/unit/markdown-dom.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

class Node_ {
  constructor(tag) { this.tag = tag; this.kids = []; this.style = {}; }
  append(...c) { this.kids.push(...c); }
}
globalThis.document = {
  createElement: (tag) => new Node_(tag),
  createTextNode: (text) => ({ text }),
};
// Enough of a serializer to read the shape. It never has to escape: text is wrapped in quotes.
const show = (n) => (n.text !== undefined ? JSON.stringify(n.text)
  : `${n.tag}${n.href ? `[${n.href}]` : ''}${n.start ? `#${n.start}` : ''}(${n.kids.map(show).join(' ')})`);
const render = async (text) => {
  const { renderMarkdown } = await import('../../public/js/markdown-dom.js');
  return renderMarkdown(text).kids.map(show).join(' ');
};

test('a table is a table, and a pipe inside code or after a backslash is text', async () => {
  assert.strictEqual(await render('| a | b |\n|---|--:|\n| `x|y` | 1 \\| 2 |'),
    'div(table(thead(tr(th("a") th("b"))) tbody(tr(td(code("x|y")) td("1 | 2")))))');
});

test('a line with pipes and no rule under it is not a table', async () => {
  assert.strictEqual(await render('| just | text |'), 'p("| just | text |")');
});

test('a numbered list that a paragraph interrupts keeps counting', async () => {
  assert.strictEqual(await render('1. one\n\ntext\n\n2. two'), 'ol(li("one")) p("text") ol#2(li("two"))');
});

test('web links open; paths on this machine are shown, not linked; remote images are not loaded', async () => {
  assert.strictEqual(await render('[a](https://x.test) [b](/tmp/f.txt) ![c](https://x.test/p.png)'),
    'p(a[https://x.test]("a") " " span("b") " " a[https://x.test/p.png]("c"))');
});

test('agent text never becomes markup', async () => {
  assert.strictEqual(await render('<img src=x onerror=alert(1)>'), 'p("<img src=x onerror=alert(1)>")');
  for (const file of ['markdown-dom.js', 'session-history.js']) {
    const src = fs.readFileSync(path.join(__dirname, '../../public/js', file), 'utf8');
    for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'DOMParser']) {
      assert.ok(!src.includes(forbidden), `${file} references ${forbidden}`);
    }
  }
});
