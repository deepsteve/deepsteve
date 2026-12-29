/**
 * Agent markdown as DOM nodes, for the plain-JS surfaces of the page (Super view).
 *
 * markdown.js turns the text into an AST and this turns the AST into elements. Agent text only
 * ever reaches the page as textContent, so it cannot become markup (pinned by
 * test/unit/markdown-dom.test.js, the same rule Inbox's two renderers have).
 */

import { tokenize } from './markdown.js';

function el(tag, className, children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const c of [].concat(children == null ? [] : children)) {
    node.append(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

// A path on this machine passes markdown.js's allowlist because it starts with "/", but as an
// href it would open a Deep Steve URL that does not exist. It is shown, not linked.
const isWeb = (url) => /^(?:https?:\/\/|mailto:)/i.test(url);

function link(href, children) {
  if (!isWeb(href)) {
    const span = el('span', 'md-path', children);
    span.title = href;
    return span;
  }
  const a = el('a', '', children);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

function spans(list) {
  return (list || []).map((s) => {
    if (s.type === 'code') return el('code', '', s.text);
    if (s.type === 'link') return link(s.href, spans(s.children));
    if (s.type === 'image') {
      // A remote image is a link: loading it by itself would tell its server that this was read.
      if (!/^data:/i.test(s.src)) return link(s.src, s.alt || s.src);
      const img = el('img');
      img.src = s.src;
      img.alt = s.alt || '';
      return img;
    }
    if (s.type === 'strong') return el('strong', '', spans(s.children));
    if (s.type === 'em') return el('em', '', spans(s.children));
    return document.createTextNode(s.text || '');
  });
}

function table(b) {
  const row = (cells, tag) => el('tr', '', cells.map((c, i) => {
    const cell = el(tag, '', spans(c));
    if (b.align[i]) cell.style.textAlign = b.align[i];
    return cell;
  }));
  // Its own scroller, so a wide table never makes the whole conversation scroll sideways.
  return el('div', 'md-table', el('table', '', [
    el('thead', '', row(b.header, 'th')),
    el('tbody', '', b.rows.map((r) => row(r, 'td'))),
  ]));
}

function block(b) {
  if (b.type === 'code') return el('pre', '', el('code', '', b.text));
  if (b.type === 'heading') return el(`h${b.level}`, '', spans(b.spans));
  if (b.type === 'hr') return el('hr');
  if (b.type === 'quote') return el('blockquote', '', spans(b.spans));
  if (b.type === 'table') return table(b);
  if (b.type === 'list') {
    const list = el(b.ordered ? 'ol' : 'ul', '', b.items.map((item) => el('li', '', spans(item))));
    if (b.ordered && b.start !== 1) list.start = b.start;
    return list;
  }
  return el('p', '', spans(b.spans));
}

export function renderMarkdown(text) {
  return el('div', 'md', tokenize(text, { tables: true }).map(block));
}
