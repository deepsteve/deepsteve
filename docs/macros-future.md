# Macros: ideas for later

Nothing here is built or decided. How macros work today is in
[frontend.md](frontend.md#hash-commands-publicjshash-commandsjs).

## Where macros are now

Deep Steve is a running program you extend from inside itself, in the language its page is written
in, without restarting it. Emacs is the closest relative: `#name` is `M-x name`.

They are not macros in the Lisp sense, which take unevaluated code and rewrite it before it runs.
Ours are named functions, stored as JavaScript text, that take one string.

A skill is instructions a model reads and interprets. A macro is code: the same thing happens every
time, and no model is involved unless it calls `say()`. `say()` hands text to a model, which can
call `run_macro` and end up back in code.

## Macros that call macros

`run(name, arg)` inside a macro would run another one and give back what it returned, so small
macros could build bigger ones:

```
#set_macro standup { say('Summarize this for me: ' + await run('waiting_tabs')) }
```

To work out:

- **Permission.** An agent runs a macro the user opened to agents, and it calls one they did not.
  Does the first yes cover the second? Leaning no: ask, as if the agent had called it directly.
- **Loops.** Two macros can call each other forever. A depth limit would stop that. It would not stop
  a loop that goes through a model, where `say()` prompts an agent to run the same macro again.
- **Which tab.** `say()` in the inner macro should go to the tab the outer one was run in.

## Macros that write macros

This already works, without a dialog: a macro has the page's authority, so its code can `PUT`
`/api/macros/<name>`. The new macro is not open to agents. Clicking Save on a macro therefore
trusts it to save others.

- Should a macro saving a macro ask too? The server cannot tell the two apart today: both are
  requests from the page.
- If it is worth having, a `define(name, code)` helper would make it something you can see in the
  code, and somewhere to put the question.

## Arguments with more shape

`arg` is one string, and each macro splits it up itself. `run()` would make that more awkward,
since one macro could pass another a list or an object. Passing any value through `run()` while
typing still gives a string may be enough.
