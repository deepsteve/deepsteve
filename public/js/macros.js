/**
 * Macros: hash commands the user defines (`#set_macro <name> {code}`), whose code is
 * JavaScript run in this browser window. The daemon stores them (the `macros` setting) and
 * broadcasts the list, so every window has the same ones.
 *
 * The code is the body of an async function, so `await` works. The braces are optional:
 * `{ alert(1) }` is a block statement and runs the same as `alert(1)`.
 *
 * The code is given two names:
 *   arg        what was typed after the macro's name, as one string ('' for nothing)
 *   say(text)  submits text to the tab the macro was run in, as a prompt (or as a command
 *              line, in a plain terminal)
 */

const AsyncFunction = (async () => {}).constructor;

const compile = (code) => new AsyncFunction('arg', 'say', code);

// The same rule as MACRO_NAME_RE in server.js, which has the last word.
const NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

/** Split `name {code}`. The name ends at whitespace or at the opening brace. */
export function parseMacro(arg) {
  const [, name, code] = /^\s*([^\s{]*)\s*([\s\S]*)$/.exec(arg || '');
  return { name: name.toLowerCase(), code: code.trim() };
}

/** Why this definition can't be saved, or null. Compiles the code without running it. */
export function macroProblem({ name, code }, reservedNames = []) {
  if (!name) return 'Give the macro a name: #set_macro <name> {code}';
  if (!NAME_RE.test(name)) return `"${name}" can't be a name: use letters, digits, _ and -, starting with a letter`;
  if (reservedNames.includes(name)) return `#${name} is built in`;
  if (!code) return `Add the JavaScript to run: #set_macro ${name} {code}`;
  try {
    compile(code);
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
  return null;
}

/**
 * Run a macro. Rejects with whatever its code throws. `say(text)` does the sending and
 * rejects when it can't. Resolves to what the code returned.
 */
export async function runMacro({ name, code }, { arg = '', say } = {}) {
  // One at a time, so messages arrive in the order the code said them, and waited for at
  // the end, so one that fails is reported even when the code didn't `await` it.
  let sent = Promise.resolve();
  const sayInOrder = (text) => (sent = sent.then(() => say(String(text ?? ''))));
  // sourceURL names the macro in the console's stack traces.
  const result = await compile(`${code}\n//# sourceURL=macro-${name}.js`)(arg, sayInOrder);
  await sent;
  return result;
}

/** What a macro returned, as text for the agent that ran it. */
export function resultText(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2) ?? String(value); } catch { return String(value); }
}
