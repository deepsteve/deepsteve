#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

/**
 * Validate one parsed manifest. Pure — returns human-readable error strings, [] when clean.
 *
 * Exported so test/unit/mod-tools-source.test.js can exercise the rules directly.
 * release.sh:159 is the ONLY caller of the CLI below, so a rule enforced solely there is
 * a rule no pull request ever runs (#644).
 */
function validateManifest(mod, manifest) {
  const errors = [];

  for (const field of ['name', 'version', 'description']) {
    if (!manifest[field]) {
      errors.push(`[${mod}] missing required field: ${field}`);
    }
  }

  if (manifest.version && !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
    errors.push(`[${mod}] invalid version "${manifest.version}" (expected x.y.z)`);
  }

  if ((manifest.display === 'panel' || manifest.display === 'tab') && !manifest.entry) {
    errors.push(`[${mod}] display="${manifest.display}" requires an "entry" field`);
  }

  // #661: an App is a place you work FROM — it owns the fullscreen view slot and lends you out
  // to sessions. A tools-only mod has no page to own it with, so the flag would buy a rail row
  // that opens nothing.
  if (manifest.app === true && !manifest.entry) {
    errors.push(`[${mod}] "app": true requires an "entry" field — an app is a page, not a tool`);
  }

  // #644: the tool inventory is derived from the mod's tools.js at MCP init and served by
  // GET /api/mods. A manifest copy is read by nothing and drifted the moment it existed.
  if ('tools' in manifest) {
    errors.push(`[${mod}] mod.json must not declare "tools" — tools.js is the only source of truth (#644). Delete the key.`);
  }

  // #673: `kind` decides which section of the Mods modal a mod appears under, and it is
  // derived by mod-kind.js. GET /api/mods stamps it after the manifest spread, so a declared
  // one is ignored rather than obeyed — say so at build time instead of letting an author
  // believe it did something.
  if ('kind' in manifest) {
    errors.push(`[${mod}] mod.json must not declare "kind" — it is derived from display/app/tags/entry by mod-kind.js (#673). Delete the key.`);
  }

  // #673: `tags: "games"` instead of `["games"]` used to be harmless. Now it silently misses
  // the Games section, which is placement the author can see is wrong but not why.
  if ('tags' in manifest && (!Array.isArray(manifest.tags) || manifest.tags.some(t => typeof t !== 'string'))) {
    errors.push(`[${mod}] "tags" must be an array of strings (e.g. ["games"])`);
  }

  // #718: a count badge is drawn on the app's row in the Apps rail, so it means nothing on a
  // mod that has no row — and a malformed one would simply never paint, with nothing to say why.
  if ('badge' in manifest) {
    const b = manifest.badge;
    if (manifest.app !== true) {
      errors.push(`[${mod}] "badge" requires "app": true — the badge is drawn on the Apps rail row`);
    }
    // `//host/x` starts with a slash too, and is protocol-relative — another origin.
    if (!b || typeof b.url !== 'string' || !/^\/(?!\/)/.test(b.url)) {
      errors.push(`[${mod}] "badge.url" must be a same-origin path (e.g. "/api/${mod}/count")`);
    }
    if (b && 'params' in b && (!b.params || typeof b.params !== 'object' || Array.isArray(b.params)
        || Object.values(b.params).some(v => typeof v !== 'string'))) {
      errors.push(`[${mod}] "badge.params" must map query keys to setting keys (strings)`);
    }
  }

  // Home: an app may claim the row above the Apps header. The row is an app's row, so a
  // non-app has none to move, and a non-boolean ("yes", 1) would be read as not claiming it.
  if ('home' in manifest) {
    if (typeof manifest.home !== 'boolean') {
      errors.push(`[${mod}] "home" must be true or false`);
    } else if (manifest.home && manifest.app !== true) {
      errors.push(`[${mod}] "home": true requires "app": true — Home is an app's rail row, drawn above Apps`);
    }
  }

  // A mod's own settings page, opened by the gear in the Mods modal. A plain file in the mod's
  // folder — the browser imports it from /mods/<id>/, so a path could reach another mod's code.
  if ('settingsModule' in manifest) {
    const f = manifest.settingsModule;
    if (typeof f !== 'string' || !/^[\w-]+(\.[\w-]+)*\.js$/.test(f)) {
      errors.push(`[${mod}] "settingsModule" must be a .js file name in the mod's folder (e.g. "settings.js")`);
    }
  }

  return errors;
}

function main() {
  const modsDir = path.join(__dirname, 'mods');
  const modDirs = fs.readdirSync(modsDir).filter(d =>
    fs.statSync(path.join(modsDir, d)).isDirectory()
  );

  let errors = 0;

  for (const mod of modDirs) {
    const jsonPath = path.join(modsDir, mod, 'mod.json');
    if (!fs.existsSync(jsonPath)) {
      console.error(`[${mod}] missing mod.json`);
      errors++;
      continue;
    }

    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch (e) {
      console.error(`[${mod}] invalid JSON: ${e.message}`);
      errors++;
      continue;
    }

    for (const msg of validateManifest(mod, manifest)) {
      console.error(msg);
      errors++;
    }
    // The one rule that needs the disk, so it lives here rather than in the pure validator.
    if (typeof manifest.settingsModule === 'string' && !fs.existsSync(path.join(modsDir, mod, manifest.settingsModule))) {
      console.error(`[${mod}] "settingsModule" names ${manifest.settingsModule}, which does not exist`);
      errors++;
    }
  }

  if (errors) {
    console.error(`\n${errors} error(s) found. Fix mod.json files before release.`);
    process.exit(1);
  } else {
    console.log(`All ${modDirs.length} mods validated successfully.`);
  }
}

// Guarded so requiring this file is side-effect free: the unit test imports
// validateManifest, and release.sh:184-186 embeds every root *.js into install.sh.
if (require.main === module) main();

module.exports = { validateManifest };
