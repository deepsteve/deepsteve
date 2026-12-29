/**
 * Where Claude Code's own controls start on the screen, so Super view can end right above them.
 *
 * Claude Code draws the conversation at the top and pins everything you interact with to the
 * bottom: the working line, messages waiting in its queue, the / and @ menus, a side question,
 * the input box and its footer, or a dialog in place of the box. None of that is in the
 * transcript, so Super view leaves it on screen and covers only what is above it.
 *
 * PURE: screen rows in, a row number out. The shapes were captured from real sessions (Claude
 * Code as of 2026-12-28) and are the fixtures of test/unit/input-area.test.js.
 */

// A rule across the screen from its first column. The box has one above and one below it, and a
// dialog has one on top. A rule inside a dialog or an answer is indented.
const RULE_RE = /^[─━]{10}/;
// "✳ Nebulizing… (9s · ↓ 648 tokens)". The finished form, "✻ Cooked for 26s", has no ellipsis.
const WORKING_RE = /^[^\s\w⏺●∴⎿❯∷]\s+\S[^(]*…/;
const QUEUED_RE = /^\s+⎿\s+Queued\b/;
const BOX_BOTTOM_RE = /^\s?[╰└]/;
const BOX_TOP_RE = /^\s?[╭┌]/;
// The token count, right-aligned above the box.
const RIGHT_ALIGNED_RE = /^\s{20,}\S/;
// What a row of the conversation starts with, below which a dialog's rule has to be.
const CONVERSATION_RE = /^[⏺●∴✻❯∷]/;
// Fewer rows than this without an input box is a status line, not a dialog.
const MIN_DIALOG_ROWS = 4;

const blank = (line) => !line || !line.trim();

/** The first row of the unbroken run of text that ends just above `below`. */
function blockTop(lines, below) {
  let i = below;
  while (i > 0 && !blank(lines[i - 1])) i--;
  return i;
}

/** The part of the text directly above the box that belongs to it. */
function attachedTop(lines, rule) {
  const top = blockTop(lines, rule);
  let head = rule - 1;
  while (head >= top && /^\s/.test(lines[head])) head--;
  if (head >= top) {
    if (WORKING_RE.test(lines[head]) || BOX_BOTTOM_RE.test(lines[head])) return head;
  } else if (!lines.slice(top, rule).some((l) => l.includes('⎿'))) {
    return top;   // a menu: every row is indented, and none of them is a tool's output
  }
  // Otherwise it is the end of the conversation, with at most the token count under it.
  let i = rule;
  while (i > top && RIGHT_ALIGNED_RE.test(lines[i - 1])) i--;
  return i;
}

/** Take in a side question's frame and the working line when they sit right above `top`. */
function extend(lines, top) {
  if (BOX_BOTTOM_RE.test(lines[top] || '')) {
    let i = top;
    while (i > 0 && !BOX_TOP_RE.test(lines[i])) i--;
    if (BOX_TOP_RE.test(lines[i])) top = i;
  }
  let below = top;
  while (below > 0 && blank(lines[below - 1])) below--;
  let head = below - 1;
  while (head >= 0 && !blank(lines[head]) && /^\s/.test(lines[head])) head--;
  if (head >= 0 && head < top && WORKING_RE.test(lines[head])) return head;
  return top;
}

/**
 * Messages waiting in the queue sit at the end of the conversation, above the gap, with one hint
 * under the last of them. Each is "❯ text", wrapped onto indented rows.
 */
function queueTop(lines, top) {
  let hint = top - 1;
  while (hint >= 0 && blank(lines[hint])) hint--;
  if (hint < 0 || !QUEUED_RE.test(lines[hint])) return top;
  let found = top;
  let i = hint - 1;
  while (i >= 0) {
    while (i >= 0 && /^\s+\S/.test(lines[i]) && !lines[i].includes('⎿')) i--;
    if (i < 0 || !lines[i].startsWith('❯')) break;
    found = i;
    i--;
    while (i >= 0 && blank(lines[i])) i--;
  }
  return found;
}

/**
 * @param {string[]} lines  every row of the screen, top to bottom
 * @returns {number|null}   the first row that is Claude Code's controls, or null when they cannot
 *                          be found: a settings screen, a startup banner, a full-screen view
 */
export function inputAreaTop(lines) {
  const rules = [];
  for (let i = lines.length - 1; i >= 0 && rules.length < 2; i--) if (RULE_RE.test(lines[i])) rules.push(i);
  const [bottom, top] = rules;

  // The box: two rules with the prompt glyph (❯, or ! in shell mode) at the start of the first
  // row between them. A dialog's rows are indented.
  if (top !== undefined && bottom - top > 1 && /^\S/.test(lines[top + 1])) {
    return queueTop(lines, extend(lines, attachedTop(lines, top)));
  }

  // A dialog: the highest rule with none of the conversation under it.
  let dialog = null;
  for (let i = lines.length - 1; i >= 0 && !CONVERSATION_RE.test(lines[i]); i--) if (RULE_RE.test(lines[i])) dialog = i;
  return dialog !== null && lines.length - dialog >= MIN_DIALOG_ROWS ? dialog : null;
}

/** The rows an xterm is showing. */
export function screenRows(term) {
  const buffer = term.buffer.active;
  const rows = [];
  // Up to term.cols: a row can keep cells past the width after the tab narrows (composer-caret.js).
  for (let y = 0; y < term.rows; y++) {
    rows.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true, 0, term.cols) || '');
  }
  return rows;
}
