/**
 * Where to go when the tab you are on is marked autonomous (`#autonomous`): it is working on its
 * own and will close itself when done, so it is not where you need to be.
 *
 * The nearest tab before it in the strip that `eligible` accepts — app.js asks for one that is on
 * screen and not autonomous itself — else the nearest after it. Nothing records which tab you saw
 * last, so the strip order stands in for that. null when there is none: the caller leaves the tab
 * where it is, and a view that hides autonomous tabs then takes it off screen, which leaves the
 * project's empty state.
 *
 * @param {string[]} orderedIds         Every tab in strip order, hidden ones included.
 * @param {string}   fromId             The tab that turned autonomous.
 * @param {(id: string) => boolean} eligible
 * @returns {string|null}
 */
export function tabAwayTarget(orderedIds, fromId, eligible) {
  const i = orderedIds.indexOf(fromId);
  if (i === -1) return null;
  for (let j = i - 1; j >= 0; j--) if (eligible(orderedIds[j])) return orderedIds[j];
  for (let j = i + 1; j < orderedIds.length; j++) if (eligible(orderedIds[j])) return orderedIds[j];
  return null;
}
