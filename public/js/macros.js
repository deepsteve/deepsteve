/**
 * Macros: hash commands the user defines (`#set_macro <name> {code}`), whose code is
 * JavaScript run in this browser window. The daemon stores them (the `macros` setting) and
 * broadcasts the list, so every window has the same ones.
 *
 * The code is the body of an async function, so `await` works. The braces are optional:
 * `{ alert(1) }` is a block statement and runs the same as `alert(1)`.
 */

const AsyncFunction = (async () => {}).constructor;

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
    new AsyncFunction(code);
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
  return null;
}

/** Run a macro. Rejects with whatever its code throws. */
export async function runMacro({ name, code }) {
  // sourceURL names the macro in the console's stack traces.
  return new AsyncFunction(`${code}\n//# sourceURL=macro-${name}.js`)();
}
