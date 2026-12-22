/**
 * The dialog an agent's macro waits behind (mods/deepsteve-core/macro-tools.js): save it, or
 * let agents run one. Every window shows it and the first answer wins. The server holds the
 * macro, so the answer is only yes or no, and whether agents may run it.
 */

let open = null;   // { askId, close }

const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;   // names and code are never HTML
  return e;
};

const answer = (askId, body) => fetch(`/api/macro-asks/${encodeURIComponent(askId)}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}).catch(() => {});

function codeBlock(label, code) {
  const details = el('details', 'macro-ask-code');
  details.append(el('summary', '', label), el('pre', '', code));
  return details;
}

/** `problemOf(macro)` says why it can't be saved, or null. */
export function showMacroAsk({ askId, kind, macro, replaces, requester }, problemOf) {
  open?.close();
  const problem = kind === 'run' ? null : problemOf(macro);
  if (problem) { answer(askId, { decision: 'refused', reason: problem }); return; }

  const run = kind === 'run';
  const overlay = el('div', 'modal-overlay');
  const modal = el('div', 'modal macro-ask');
  modal.append(el('h2', '', run ? `Let agents run #${macro.name}?` : kind === 'replace' ? `Replace #${macro.name}?` : `Save #${macro.name}?`));
  if (macro.description) modal.append(el('p', 'macro-ask-what', macro.description));
  modal.append(el('p', '', `${requester || 'An agent'} ${run ? 'wants to run this macro. After this, agents can run it without asking.' : 'wrote this macro.'}`));
  modal.append(codeBlock('Show code', macro.code));
  if (replaces) modal.append(codeBlock('Show the code it replaces', replaces.code));

  let agents = null;
  if (!run) {
    const label = el('label');
    agents = el('input');
    agents.type = 'checkbox';
    label.append(agents, 'Agents can run this');
    modal.append(label);
  }
  const buttons = el('div', 'modal-buttons');
  const no = el('button', 'btn-secondary', 'Cancel');
  const yes = el('button', 'btn-primary', run ? 'Allow' : kind === 'replace' ? 'Replace' : 'Save');
  buttons.append(no, yes);
  modal.append(buttons);
  overlay.append(modal);

  // Keys are kept from the terminal under it, and only a click says yes: the dialog can open
  // while the person is typing.
  const onKey = (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (e.key === 'Escape') decide('declined');
  };
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    open = null;
  };
  const decide = (decision) => {
    close();
    answer(askId, { decision, agents: !!agents?.checked });
  };
  no.onclick = () => decide('declined');
  yes.onclick = () => decide('confirmed');
  document.addEventListener('keydown', onKey, true);
  document.body.append(overlay);
  open = { askId, close };
}

/** Answered in another window, or timed out. */
export function dismissMacroAsk(askId) {
  if (open?.askId === askId) open.close();
}
