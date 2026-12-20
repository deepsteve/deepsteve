/**
 * The browser tab's title — what you see of deepsteve from another tab or another app.
 *
 * It carries two facts: how many tabs have news you haven't seen, as "(3)", and whether any
 * tab is asking you something (a dialog on its screen, or a decision tab it is waiting on).
 * The second is said in words with the tab's name, "api is asking", because the bare "? "
 * it replaced read as a broken character rather than a question waiting for you. It comes
 * before "deepsteve", so a narrow tab, which cuts the title from the right, still shows it.
 *
 * @param {Iterable<{hasUnseenActivity?: boolean, asking?: {kind?: string}|null}>} sessions
 * @param {(session: object) => string} nameOf  the name the tab bar shows for a session
 */
export function pageTitle(sessions, nameOf) {
  const all = [...sessions];
  const count = all.filter(s => s.hasUnseenActivity).length;
  const asking = all.filter(s => s.asking);
  const unseen = count > 0 ? `(${count}) ` : '';
  if (asking.length === 0) return `${unseen}deepsteve`;
  let what;
  if (asking.length > 1) what = `${asking.length} tabs are asking`;
  else if (asking[0].asking.kind === 'permission') what = `${nameOf(asking[0])} needs permission`;
  else what = `${nameOf(asking[0])} is asking`;
  return `${unseen}${what} · deepsteve`;
}
