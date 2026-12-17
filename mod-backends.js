// Which mods' backends run (docs/mods.md#backends).
//
// A mod's backend is its tools.js: the MCP tools its init() returns, the REST routes its
// registerRoutes() adds, and every timer and subscription either one starts. The daemon used
// to require every mods/*/tools.js at boot, whatever the Mods modal said, because which mods
// were on lived only in each browser's localStorage. It is now one list on the server, the
// `enabledMods` setting, and a backend runs when:
//
//   - its mod has no row in the Mods modal (no mod.json with a version), so nothing could ever
//     switch it off, such as a tools.js that only serves other mods' pages;
//   - `enabledMods` is null: no browser has reported its list since the upgrade, so the daemon
//     cannot know which mods are off and runs them all, as it always did;
//   - the mod is on, or its backend alone is switched on (`modBackendsOn`);
//   - a mod in the last group `requires` it, directly or through another.
//
// Pure apart from the directory scan: mcp-server.js does the requiring.

const fs = require('fs');
const path = require('path');

// The same rule POST /api/mods/install applies to an id, since a mod id is a directory name.
const MOD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const MAX_IDS = 1000;

/** A mod's manifest when the Mods modal would list it (parses, has a version), else null. */
function listedManifest(modsDir, id) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(modsDir, id, 'mod.json'), 'utf8'));
    return manifest && typeof manifest === 'object' && manifest.version ? manifest : null;
  } catch {
    return null;
  }
}

/** Every mod directory: { id, manifest (null when unlisted), hasBackend }, in readdir order. */
function scanMods(modsDir) {
  let entries;
  try { entries = fs.readdirSync(modsDir, { withFileTypes: true }); } catch { return []; }
  return entries.filter(e => e.isDirectory()).map(e => ({
    id: e.name,
    manifest: listedManifest(modsDir, e.name),
    hasBackend: fs.existsSync(path.join(modsDir, e.name, 'tools.js')),
  }));
}

/** `ids` plus everything they require, transitively. A cycle or a missing mod is not an error. */
function withRequired(ids, mods) {
  const byId = new Map(mods.map(m => [m.id, m]));
  const out = new Set();
  const visit = (id) => {
    if (out.has(id)) return;
    out.add(id);
    const requires = byId.get(id)?.manifest?.requires;
    if (Array.isArray(requires)) for (const dep of requires) if (typeof dep === 'string') visit(dep);
  };
  for (const id of ids) visit(id);
  return out;
}

/** The ids of the mods whose backends should run, from a scanMods() result and the settings. */
function backendsToRun(mods, { enabledMods = null, modBackendsOn = [] } = {}) {
  const wanted = Array.isArray(enabledMods)
    ? withRequired([...enabledMods, ...(modBackendsOn || [])], mods)
    : null;
  return new Set(mods
    .filter(m => m.hasBackend && (!m.manifest || !wanted || wanted.has(m.id)))
    .map(m => m.id));
}

/**
 * Turn on the mods the daemon has not offered before that ship `enabledByDefault`, as a
 * browser did on its first sight of one. Total: returns the settings' own lists when there is
 * nothing to adopt, and does nothing at all before a browser has reported its list.
 * `knownMods` null (a list reported, nothing offered yet) counts every mod present as offered.
 */
function adoptDefaultMods(mods, { enabledMods = null, knownMods = null } = {}) {
  const listed = mods.filter(m => m.manifest);
  if (!Array.isArray(enabledMods)) return { enabledMods, knownMods, adopted: [] };
  if (!Array.isArray(knownMods)) return { enabledMods, knownMods: listed.map(m => m.id), adopted: [] };
  const known = new Set(knownMods);
  const fresh = listed.filter(m => !known.has(m.id) && m.manifest.enabledByDefault).map(m => m.id);
  const on = new Set(enabledMods);
  const adopted = [...withRequired(fresh, mods)].filter(id => !on.has(id) && listed.some(m => m.id === id));
  return {
    enabledMods: [...enabledMods, ...adopted],
    knownMods: [...new Set([...knownMods, ...listed.map(m => m.id)])],
    adopted,
  };
}

/** SETTINGS_SCHEMA sanitize for a list of mod ids: deduped, or undefined to reject the write. */
function sanitizeModIds(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_IDS) return undefined;
  if (!raw.every(id => typeof id === 'string' && id.length <= 128 && MOD_ID_RE.test(id))) return undefined;
  return [...new Set(raw)];
}

module.exports = { listedManifest, scanMods, withRequired, backendsToRun, adoptDefaultMods, sanitizeModIds };
