/**
 * Capabilities and shared components (docs/capabilities.md).
 *
 * A PRODUCT is a project (a context in contexts.json), so one product can span several repos.
 * A product has CAPABILITIES: some detected by reading its repos (a detector a mod registers),
 * some declared in a committed `.deepsteve/product.json` in any of its repos. A COMPONENT is a
 * piece of recurring work a mod registers, with a rule naming the capabilities it needs. The
 * reconciler keeps one thin scheduled task per (component, product) — or one per component
 * for a component that runs once over every matching product — and the grid reports, for each
 * pair, whether it is running, failing, paused, customized, ejected, eligible but off, or not
 * applicable.
 *
 * Core knows no product vocabulary beyond two keys: `focus` (declared; a read component may
 * never filter on it, which is how "an archived product keeps its watches" is enforced at
 * registration) and `ships_inside` (declared; resolved to the product it names). Every other
 * capability name comes from whatever mods register.
 *
 * Everything here is injected — contexts, the filesystem, git-root lookup, the task store, the
 * clock — so the whole module is unit-tested without a daemon (test/unit/capabilities.test.js).
 * The scheduled-tasks mod attaches the task store; this module never requires a mod.
 */
'use strict';

const nodeFs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { projectProductPath, projectComponentsDir } = require('./paths');

const CAP_NAME = /^[a-z][a-z0-9_]{0,47}$/;
// Ids name directories (`.deepsteve/components/<id>/`) and mods, which use both - and _.
const COMPONENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KINDS = new Set(['read', 'work']);
const MODES = new Set(['per-product', 'all-products']);
const SETTING_TYPES = new Set(['string', 'number', 'boolean', 'string[]', 'object']);
const FOCUS = 'focus';
const SHIPS_INSIDE = 'ships_inside';
// The product key an all-products component's task is tagged with.
const ALL_PRODUCTS = '*';
// Tasks the reconciler created carry metadata.managedBy = this. Only those are ever turned
// on or off by it; a task a person tagged with component/product (an ejected copy) is only read.
const MANAGED_BY = 'capabilities';
const ACTOR = Object.freeze({ type: 'system', reason: 'capabilities' });
// Run statuses still in flight (scheduled-tasks' ACTIVE_STATUSES); health reads the newest
// run that has finished.
const ACTIVE_RUN = new Set(['queued', 'running', 'started']);
const HEALTHY_RUN = new Set(['succeeded', 'completed']);
const MAX_JSON_BYTES = 64 * 1024;
// The brief is typed into an agent's composer on every fire, on top of the run prefix. Over
// this it is refused rather than truncated: half a set of instructions is worse than none.
const MAX_BRIEF_CHARS = 16000;
const DEFAULT_TTL_MS = 60_000;

const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const isScalar = v => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const present = v => v !== undefined && v !== null && v !== false;
const sha12 = text => createHash('sha1').update(text).digest('hex').slice(0, 12);
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** A deterministic 0..spread-1 offset for `key`, so a component can stagger its products' crons. */
function stagger(key, spread = 60) {
  const n = Math.max(1, Math.floor(spread));
  return parseInt(createHash('sha1').update(String(key)).digest('hex').slice(0, 8), 16) % n;
}

// --- Rules -------------------------------------------------------------------

/**
 * Validate a component's `requires`. Each key is a capability; each value says what it must be:
 * true = present, false = absent, a scalar = equal to it, an array of scalars = one of them.
 */
function validateRequires(requires, where) {
  if (requires === undefined) return {};
  if (!isPlainObject(requires)) throw new Error(`${where}: requires must be an object of capability → condition`);
  for (const [key, want] of Object.entries(requires)) {
    if (!CAP_NAME.test(key)) throw new Error(`${where}: "${key}" is not a capability name (lowercase, digits, underscores)`);
    const ok = want === true || want === false || isScalar(want)
      || (Array.isArray(want) && want.length > 0 && want.every(isScalar));
    if (!ok) throw new Error(`${where}: requires.${key} must be true, false, a value, or a non-empty list of values`);
  }
  return { ...requires };
}

/** Does a product's capability map satisfy `requires`? Returns every failed condition. */
function evaluate(requires, caps) {
  const failed = [];
  for (const [key, want] of Object.entries(requires || {})) {
    const have = caps[key] ? caps[key].value : undefined;
    const has = present(have);
    let ok;
    if (want === true) ok = has;
    else if (want === false) ok = !has;
    else if (Array.isArray(want)) ok = has && want.includes(have);
    else ok = has && have === want;
    if (!ok) failed.push({ key, want, have: has ? have : null });
  }
  return { ok: failed.length === 0, failed };
}

function describeFailure({ key, want, have }) {
  if (want === true) return `no ${key}`;
  if (want === false) return `has ${key}${have === true ? '' : ` (${have})`}`;
  const wanted = Array.isArray(want) ? want.join(' or ') : String(want);
  return have === null ? `no ${key} (needs ${wanted})` : `${key} is ${have}, needs ${wanted}`;
}

function describeRequires(requires) {
  const parts = Object.entries(requires || {}).map(([k, w]) => {
    if (w === true) return k;
    if (w === false) return `no ${k}`;
    return `${k} = ${Array.isArray(w) ? w.join(' | ') : w}`;
  });
  return parts.length ? parts.join(', ') : 'every product';
}

// --- Settings ----------------------------------------------------------------

function validateSettingsSchema(schema, where) {
  if (schema === undefined) return {};
  if (!isPlainObject(schema)) throw new Error(`${where}: settings must be an object of name → { type, default }`);
  const out = {};
  for (const [name, spec] of Object.entries(schema)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(name)) throw new Error(`${where}: "${name}" is not a usable setting name`);
    if (!isPlainObject(spec) || !SETTING_TYPES.has(spec.type)) {
      throw new Error(`${where}: settings.${name}.type must be one of ${[...SETTING_TYPES].join(', ')}`);
    }
    if (spec.default !== undefined && !typeOk(spec.type, spec.default)) {
      throw new Error(`${where}: settings.${name}.default is not a ${spec.type}`);
    }
    out[name] = { type: spec.type, default: clone(spec.default), description: String(spec.description || '') };
  }
  return out;
}

function typeOk(type, v) {
  switch (type) {
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'boolean': return typeof v === 'boolean';
    case 'string[]': return Array.isArray(v) && v.every(x => typeof x === 'string');
    case 'object': return isPlainObject(v);
    default: return false;
  }
}

/** A product's settings over the component's defaults. A bad value keeps the default. */
function resolveSettings(schema, given) {
  const values = {};
  const problems = [];
  const src = isPlainObject(given) ? given : {};
  for (const [name, spec] of Object.entries(schema)) {
    if (src[name] === undefined) { values[name] = clone(spec.default); continue; }
    if (typeOk(spec.type, src[name])) values[name] = clone(src[name]);
    else { values[name] = clone(spec.default); problems.push(`setting "${name}" is not a ${spec.type}; the default is used`); }
  }
  for (const name of Object.keys(src)) {
    if (!Object.hasOwn(schema, name)) problems.push(`unknown setting "${name}" is ignored`);
  }
  return { values, problems };
}

// --- The registry ------------------------------------------------------------

/**
 * @param {object} deps
 * @param {() => Array} deps.getContexts   contexts.json's list
 * @param {(dir: string) => string|null} deps.findGitRoot
 * @param {string} [deps.stateFile]        where the reconciler remembers the tasks it created
 * @param {object} [deps.fs]               node's fs (injectable)
 * @param {(msg: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {number} [deps.ttlMs]            how long a scan is reused
 */
function createCapabilities({ getContexts, findGitRoot, stateFile = null, fs = nodeFs, log = () => {}, now = Date.now, ttlMs = DEFAULT_TTL_MS } = {}) {
  const detectors = new Map();
  const components = new Map();
  let taskStore = null;
  let version = 0;
  let scan = null;          // { at, signature, products }
  const repoCache = new Map(); // `${detectorId}\0${repo}` → { at, result }

  const say = msg => log(`[capabilities] ${msg}`);

  // --- registration ---

  function registerDetector(def) {
    if (!isPlainObject(def)) throw new Error('registerDetector takes { id, capabilities, scope, detect }');
    const id = String(def.id || '');
    if (!COMPONENT_ID.test(id)) throw new Error(`detector id "${id}" must be lowercase letters, digits, dashes and underscores`);
    if (typeof def.detect !== 'function') throw new Error(`detector "${id}": detect must be a function`);
    const scope = def.scope || 'repo';
    if (scope !== 'repo' && scope !== 'product') throw new Error(`detector "${id}": scope must be "repo" or "product"`);
    const caps = Array.isArray(def.capabilities) ? def.capabilities.map(String) : [];
    for (const c of caps) if (!CAP_NAME.test(c)) throw new Error(`detector "${id}": "${c}" is not a capability name`);
    if (detectors.has(id)) say(`detector "${id}" registered again; the later one wins`);
    detectors.set(id, { id, owner: def.owner ? String(def.owner) : null, scope, capabilities: caps, description: String(def.description || ''), detect: def.detect });
    invalidate();
    return id;
  }

  function registerComponent(def) {
    if (!isPlainObject(def)) throw new Error('registerComponent takes a component definition object');
    const id = String(def.id || '');
    if (!COMPONENT_ID.test(id)) throw new Error(`component id "${id}" must be lowercase letters, digits, dashes and underscores`);
    const where = `component "${id}"`;
    const kind = def.kind;
    if (!KINDS.has(kind)) throw new Error(`${where}: kind must be "read" (only reads data: watches, reports, checks) or "work" (builds, ships, changes things)`);
    const mode = def.mode || 'per-product';
    if (!MODES.has(mode)) throw new Error(`${where}: mode must be "per-product" or "all-products"`);
    const requires = validateRequires(def.requires, where);
    // The standing rule this layer exists to keep: a product's focus going to archived never
    // turns off a task that only reads data. Enforced here, once, instead of trusted per rule.
    if (kind === 'read' && Object.hasOwn(requires, FOCUS)) {
      throw new Error(`${where}: a read component may not filter on "${FOCUS}". Reads (watches, reports, checks) keep running whatever a product's focus is; filter on a detected capability such as "live" instead, or make it a work component`);
    }
    const settings = validateSettingsSchema(def.settings, where);
    const task = isPlainObject(def.task) ? def.task : null;
    if (!task || (typeof task.cron !== 'string' && typeof task.cron !== 'function')) {
      throw new Error(`${where}: task.cron must be a 5-field cron string or a function(product) returning one`);
    }
    if (task.repo !== undefined && !CAP_NAME.test(String(task.repo))) throw new Error(`${where}: task.repo must name a capability`);
    if (typeof def.instructions !== 'string' && typeof def.instructions !== 'function') {
      throw new Error(`${where}: instructions must be a string or a function returning one`);
    }
    if (components.has(id)) say(`component "${id}" registered again; the later one wins`);
    components.set(id, {
      id, owner: def.owner ? String(def.owner) : null,
      name: String(def.name || id), description: String(def.description || ''),
      kind, mode, requires, settings, task: { ...task }, instructions: def.instructions,
      // true: the component's own code runs each product's before/after hooks, so the brief
      // lists them without telling the agent to run them (which would run them twice).
      runsHooks: def.runsHooks === true,
    });
    invalidate();
    return id;
  }

  /** The scheduled-tasks mod hands over the three calls the reconciler needs. */
  function attachTaskStore(store) {
    if (!store || typeof store.list !== 'function' || typeof store.create !== 'function' || typeof store.update !== 'function') {
      throw new Error('attachTaskStore takes { list, create, update }');
    }
    taskStore = store;
  }

  function invalidate() {
    version++;
    scan = null;
    repoCache.clear();
  }

  // --- reading repos ---

  // A committed JSON file, read without following a symlink: a pulled repo must not be able
  // to point product.json at some other file on this machine.
  function readJson(file) {
    let st;
    try { st = fs.lstatSync(file); } catch { return null; }
    if (!st.isFile()) return { error: `${file} is not a regular file` };
    if (st.size > MAX_JSON_BYTES) return { error: `${file} is over ${MAX_JSON_BYTES} bytes` };
    try { return { data: JSON.parse(fs.readFileSync(file, 'utf8')) }; }
    catch (e) { return { error: `${file} is not valid JSON (${e.message})` }; }
  }

  function repoHelpers(repo) {
    const inside = rel => {
      const abs = path.resolve(repo, rel);
      return abs === repo || abs.startsWith(repo + path.sep) ? abs : null;
    };
    const stat = rel => { const a = inside(rel); try { return a ? fs.statSync(a) : null; } catch { return null; } };
    return {
      repo,
      read: rel => { const a = inside(rel); try { return a ? fs.readFileSync(a, 'utf8') : ''; } catch { return ''; } },
      exists: rel => !!stat(rel),
      isFile: rel => !!(stat(rel) && stat(rel).isFile()),
      isDir: rel => !!(stat(rel) && stat(rel).isDirectory()),
      list: rel => { const a = inside(rel); try { return a ? fs.readdirSync(a) : []; } catch { return []; } },
      json: rel => { const a = inside(rel); try { return a ? JSON.parse(fs.readFileSync(a, 'utf8')) : null; } catch { return null; } },
    };
  }

  // Turn a detector's answer into capability entries. `{ cap: true }`, `{ cap: 'godot' }`
  // and `{ cap: { value?, ...evidence } }` are all accepted; false/null means "not here".
  function normalizeDetected(detId, raw, problems) {
    const out = [];
    if (raw === null || raw === undefined) return out;
    if (!isPlainObject(raw)) { problems.push(`detector "${detId}" returned ${typeof raw}, not an object`); return out; }
    for (const [cap, v] of Object.entries(raw)) {
      if (!CAP_NAME.test(cap)) { problems.push(`detector "${detId}" reported "${cap}", which is not a capability name`); continue; }
      if (!present(v)) continue;
      if (isPlainObject(v)) {
        const { value = true, ...evidence } = v;
        if (!isScalar(value)) { problems.push(`detector "${detId}": ${cap}.value must be a string, number or boolean`); continue; }
        if (!present(value)) continue;
        out.push({ cap, value, evidence });
      } else if (isScalar(v)) {
        out.push({ cap, value: v, evidence: {} });
      } else {
        problems.push(`detector "${detId}": ${cap} must be true, a value, or an object`);
      }
    }
    return out;
  }

  function detectRepo(det, repo, problems) {
    const key = `${det.id}\0${repo}`;
    const hit = repoCache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.result;
    let result = [];
    try {
      result = normalizeDetected(det.id, det.detect(repo, repoHelpers(repo)), problems);
    } catch (e) {
      problems.push(`detector "${det.id}" failed on ${repo}: ${e.message}`);
    }
    repoCache.set(key, { at: now(), result });
    return result;
  }

  function readComponentConfigs(repo, problems) {
    const dir = projectComponentsDir(repo);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const name of names.sort()) {
      const cdir = path.join(dir, name);
      const file = path.join(cdir, 'config.json');
      const r = readJson(file);
      if (!r) continue;
      if (r.error) { problems.push(r.error); continue; }
      const d = r.data;
      if (!isPlainObject(d)) { problems.push(`${file} must hold an object`); continue; }
      const cfgProblems = [];
      const hooks = {};
      if (d.hooks !== undefined) {
        if (!isPlainObject(d.hooks)) cfgProblems.push('hooks must be an object of { before, after }');
        else {
          for (const [when, rel] of Object.entries(d.hooks)) {
            if (when !== 'before' && when !== 'after') { cfgProblems.push(`unknown hook "${when}" (use before or after)`); continue; }
            if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
              cfgProblems.push(`hooks.${when} must be a file name inside .deepsteve/components/${name}/`);
              continue;
            }
            let st = null;
            try { st = fs.lstatSync(path.join(cdir, rel)); } catch {}
            if (!st || !st.isFile()) { cfgProblems.push(`hooks.${when}: ${rel} is not a file in .deepsteve/components/${name}/`); continue; }
            hooks[when] = path.join(path.relative(repo, cdir), rel);
          }
        }
      }
      if (d.cron !== undefined && typeof d.cron !== 'string') cfgProblems.push('cron must be a 5-field cron string');
      out.push({
        component: name, repo, dir: cdir, file,
        enabled: d.enabled !== false,
        ejected: d.ejected === true,
        settings: isPlainObject(d.settings) ? d.settings : {},
        hasSettings: isPlainObject(d.settings) && Object.keys(d.settings).length > 0,
        hooks,
        cron: typeof d.cron === 'string' ? d.cron.trim() : null,
        problems: cfgProblems,
      });
    }
    return out;
  }

  function signature(ctxs) {
    return JSON.stringify([version, ctxs.map(c => [c.id, c.name, !!c.archived, c.dirs])]);
  }

  /** Every product with its capabilities, component configs and problems. Cached for ttlMs. */
  function products({ refresh = false } = {}) {
    const ctxs = (getContexts && getContexts()) || [];
    const sig = signature(ctxs);
    if (!refresh && scan && scan.signature === sig && now() - scan.at < ttlMs) return scan.products;
    if (refresh) repoCache.clear();
    const repoDetectors = [...detectors.values()].filter(d => d.scope === 'repo');
    const productDetectors = [...detectors.values()].filter(d => d.scope === 'product');
    const list = [];
    for (const c of ctxs) {
      if (!c || !c.id) continue;
      const problems = [];
      const repos = [];
      for (const dir of c.dirs || []) {
        const root = findGitRoot(dir);
        if (root && !repos.includes(root)) repos.push(root);
      }
      const caps = {};
      const add = (entry, detId, repo) => {
        const ev = { detector: detId, repo, ...entry.evidence };
        if (!caps[entry.cap]) caps[entry.cap] = { value: entry.value, source: 'detected', evidence: [ev] };
        else caps[entry.cap].evidence.push(ev);
      };
      for (const repo of repos) {
        for (const det of repoDetectors) for (const e of detectRepo(det, repo, problems)) add(e, det.id, repo);
      }
      const view = { id: c.id, name: c.name, archived: !!c.archived, dirs: [...(c.dirs || [])], repos: [...repos], capabilities: clone(caps) };
      for (const det of productDetectors) {
        let raw;
        try { raw = det.detect(view); } catch (e) { problems.push(`detector "${det.id}" failed: ${e.message}`); continue; }
        for (const e of normalizeDetected(det.id, raw, problems)) add(e, det.id, e.evidence.repo || null);
      }
      // Declared: product.json in any repo. The first repo in the project's folder order wins
      // a disagreement, and the disagreement is reported. A declaration beats detection, and
      // `false` removes a detected capability (a false positive the repo can correct).
      const declaredFrom = {};
      for (const repo of repos) {
        const file = projectProductPath(repo);
        const r = readJson(file);
        if (!r) continue;
        if (r.error) { problems.push(r.error); continue; }
        const declared = r.data && r.data.capabilities;
        if (!isPlainObject(declared)) { problems.push(`${file} must be { "capabilities": { ... } }`); continue; }
        for (const [cap, v] of Object.entries(declared)) {
          if (!CAP_NAME.test(cap)) { problems.push(`${file}: "${cap}" is not a capability name`); continue; }
          if (!isScalar(v) && v !== null) { problems.push(`${file}: ${cap} must be true, false, or a value`); continue; }
          if (declaredFrom[cap]) {
            if (declaredFrom[cap].value !== v) problems.push(`${cap} is declared ${JSON.stringify(declaredFrom[cap].value)} in ${declaredFrom[cap].file} and ${JSON.stringify(v)} in ${file}; the first wins`);
            continue;
          }
          declaredFrom[cap] = { value: v, file, repo };
        }
      }
      const denied = {};
      for (const [cap, d] of Object.entries(declaredFrom)) {
        if (!present(d.value)) {
          if (caps[cap]) denied[cap] = { file: d.file, detected: caps[cap] };
          delete caps[cap];
          continue;
        }
        caps[cap] = { value: d.value, source: 'declared', file: d.file, repo: d.repo, evidence: caps[cap] ? caps[cap].evidence : [] };
      }
      const configs = {};
      for (const repo of repos) {
        for (const cfg of readComponentConfigs(repo, problems)) {
          if (configs[cfg.component]) { problems.push(`${cfg.file} is ignored: ${configs[cfg.component].file} configures "${cfg.component}" for this project already`); continue; }
          configs[cfg.component] = cfg;
        }
      }
      list.push({ id: c.id, name: c.name, archived: !!c.archived, dirs: [...(c.dirs || [])], repos, capabilities: caps, denied, configs, problems });
    }
    // Second pass: ships_inside names another product (by project name or a repo's folder name).
    const byName = new Map();
    for (const p of list) {
      byName.set(p.name.toLowerCase(), p.id);
      for (const r of p.repos) if (!byName.has(path.basename(r).toLowerCase())) byName.set(path.basename(r).toLowerCase(), p.id);
    }
    for (const p of list) {
      const s = p.capabilities[SHIPS_INSIDE];
      if (!s) continue;
      const host = byName.get(String(s.value).toLowerCase());
      if (host && host !== p.id) s.product = host;
      else p.problems.push(`ships_inside "${s.value}" names no other project (use a project name or a repo folder name)`);
    }
    for (const p of list) for (const cfg of Object.values(p.configs)) {
      if (!components.has(cfg.component)) p.problems.push(`${cfg.file} configures "${cfg.component}", which no mod has registered`);
    }
    scan = { at: now(), signature: sig, products: list };
    return list;
  }

  function findProduct(ref, list = products()) {
    if (!ref) return null;
    const s = String(ref).toLowerCase();
    return list.find(p => p.id === ref) || list.find(p => p.name.toLowerCase() === s) || null;
  }

  // --- per-pair evaluation ---

  function runRepoFor(comp, p) {
    if (comp.task.repo && p.capabilities[comp.task.repo]) {
      const cap = p.capabilities[comp.task.repo];
      const ev = (cap.evidence || []).find(e => e.repo);
      if (ev) return ev.repo;
      if (cap.repo) return cap.repo;
    }
    return p.repos[0] || '';
  }

  function productView(comp, p) {
    const cfg = p.configs[comp.id] || null;
    const { values, problems } = resolveSettings(comp.settings, cfg ? cfg.settings : {});
    return {
      id: p.id, name: p.name, repos: [...p.repos],
      repo: comp.mode === 'per-product' ? runRepoFor(comp, p) : (p.repos[0] || ''),
      capabilities: clone(p.capabilities),
      settings: values,
      hooks: cfg ? { ...cfg.hooks } : {},
      configFile: cfg ? cfg.file : null,
      settingsProblems: problems,
    };
  }

  function cronFor(comp, view) {
    const cfg = view && view.configCron;
    if (cfg) return cfg;
    return typeof comp.task.cron === 'function' ? String(comp.task.cron(view)) : comp.task.cron;
  }

  /** Is this pair one the component should run for, and if not, why. */
  function eligibility(comp, p) {
    const match = evaluate(comp.requires, p.capabilities);
    const cfg = p.configs[comp.id] || null;
    const customization = cfg ? (cfg.ejected ? 'ejected' : Object.keys(cfg.hooks).length ? 'hooks' : cfg.hasSettings ? 'settings' : null) : null;
    const problems = cfg ? [...cfg.problems] : [];
    if (cfg) problems.push(...resolveSettings(comp.settings, cfg.settings).problems);
    let reason = null;
    if (!match.ok) reason = match.failed.map(describeFailure).join('; ');
    else if (cfg && !cfg.enabled) reason = `opted out in ${cfg.file}`;
    else if (cfg && cfg.ejected) reason = `ejected in ${cfg.file}`;
    return {
      applicable: match.ok, optedOut: !!(cfg && !cfg.enabled), ejected: !!(cfg && cfg.ejected),
      eligible: match.ok && !(cfg && (!cfg.enabled || cfg.ejected)),
      reason, customization, problems, config: cfg,
    };
  }

  // --- tasks ---

  function allTasks() {
    if (!taskStore) return [];
    try { return taskStore.list() || []; } catch (e) { say(`task store list failed: ${e.message}`); return []; }
  }

  const tagOf = t => (t && t.metadata && t.metadata.component ? { component: t.metadata.component, product: t.metadata.product || '', managed: t.metadata.managedBy === MANAGED_BY } : null);

  function lastFinishedRun(task) {
    return (task.runs || []).find(r => !ACTIVE_RUN.has(r.status)) || null;
  }

  function health(task) {
    if (!task.enabled) return 'paused';
    const last = lastFinishedRun(task);
    if (!last) return 'running';
    return HEALTHY_RUN.has(last.status) || last.success === true ? 'running' : 'failing';
  }

  function runSummary(task) {
    const last = lastFinishedRun(task);
    return last ? { at: last.endedAt || last.startedAt || null, status: last.status, success: last.success ?? null, summary: last.summary || null } : null;
  }

  // --- reconciler memory: which task it made for which pair ---

  let memory = null;
  function loadMemory() {
    if (memory) return memory;
    memory = { pairs: {} };
    if (!stateFile) return memory;
    try {
      const v = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (isPlainObject(v) && isPlainObject(v.pairs)) memory = { pairs: v.pairs };
    } catch {}
    return memory;
  }
  function saveMemory() {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = stateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(memory, null, 2));
      fs.renameSync(tmp, stateFile);
    } catch (e) { say(`could not save ${stateFile}: ${e.message}`); }
  }
  const pairKey = (c, p) => `${c}\0${p}`;

  // --- the grid ---

  /**
   * One cell per (component, product), plus every tagged task the grid can't place.
   * state: running | failing | paused | eligible_off | ejected | not_applicable
   * customization: null | settings | hooks | ejected
   */
  function grid({ product: pRef = null, component: cRef = null, refresh = false } = {}) {
    const list = products({ refresh });
    const tasks = allTasks();
    const tagged = tasks.filter(tagOf);
    const byPair = new Map();
    for (const t of tagged) {
      const tag = tagOf(t);
      const k = pairKey(tag.component, tag.product);
      if (!byPair.has(k)) byPair.set(k, []);
      byPair.get(k).push(t);
    }
    const mem = loadMemory();
    const placed = new Set();
    const staleManaged = [];
    const cells = [];
    const wantProduct = pRef ? findProduct(pRef, list) : null;
    if (pRef && !wantProduct) throw new Error(`no project matches "${pRef}"`);
    if (cRef && !components.has(cRef)) throw new Error(`no component "${cRef}" is registered`);

    for (const comp of components.values()) {
      if (cRef && comp.id !== cRef) continue;
      const fleetTasks = comp.mode === 'all-products' ? (byPair.get(pairKey(comp.id, ALL_PRODUCTS)) || []) : [];
      fleetTasks.forEach(t => placed.add(t.id));
      for (const p of list) {
        const el = eligibility(comp, p);
        // An all-products component still has per-product tasks in one case: a product that
        // ejected it runs its own copy, tagged for itself. A managed task tagged for one
        // product is a mistake there, so it stays unplaced and is reported below.
        const pairTasks = (byPair.get(pairKey(comp.id, p.id)) || [])
          .filter(t => comp.mode === 'per-product' || !tagOf(t).managed);
        pairTasks.forEach(t => placed.add(t.id));
        if (wantProduct && p.id !== wantProduct.id) continue;
        const managed = pairTasks.filter(t => tagOf(t).managed);
        const own = pairTasks.filter(t => !tagOf(t).managed);
        let serving = null;
        if (comp.mode === 'all-products') serving = el.eligible ? (fleetTasks.find(t => tagOf(t).managed) || null) : (own[0] || null);
        else serving = (el.ejected ? own[0] : managed[0]) || own[0] || null;
        // A task Deep Steve made for a pair that is no longer eligible: shown in the cell when
        // it is the one serving, and always listed, so it can be found and retired by hand.
        if (!el.eligible) {
          for (const t of managed) staleManaged.push({ taskId: t.id, title: t.title, component: comp.id, product: p.id, managed: true, enabled: !!t.enabled, reason: `no longer eligible: ${el.reason}` });
        }
        let state;
        let why = el.reason;
        if (serving) state = health(serving);
        else if (!el.applicable) state = 'not_applicable';
        else if (el.ejected) { state = 'ejected'; why = `${el.reason}; tag its own task with metadata component=${comp.id}, product=${p.id} to show its health`; }
        else {
          state = 'eligible_off';
          if (!el.optedOut) {
            const rec = mem.pairs[pairKey(comp.id, comp.mode === 'all-products' ? ALL_PRODUCTS : p.id)];
            const recGone = rec && !tasks.some(t => t.id === rec.taskId);
            why = recGone ? `its task ${rec.taskId} was removed; reconcile with recreate to bring it back` : 'no task yet; reconcile_components with apply creates it';
          }
        }
        cells.push({
          component: comp.id, product: p.id, state,
          applicable: el.applicable, eligible: el.eligible,
          customization: el.customization, optedOut: el.optedOut,
          reason: why || null,
          taskId: serving ? serving.id : null,
          managed: serving ? tagOf(serving).managed : null,
          shared: comp.mode === 'all-products',
          lastRun: serving ? runSummary(serving) : null,
          problems: el.problems,
        });
      }
      if (comp.mode === 'all-products' && !list.some(p => eligibility(comp, p).eligible)) {
        for (const t of fleetTasks.filter(x => tagOf(x).managed)) {
          staleManaged.push({ taskId: t.id, title: t.title, component: comp.id, product: ALL_PRODUCTS, managed: true, enabled: !!t.enabled, reason: 'no project matches its rule' });
        }
      }
    }
    const orphans = [];
    for (const t of tagged) {
      if (placed.has(t.id)) continue;
      const tag = tagOf(t);
      if (cRef && tag.component !== cRef) continue;
      const comp = components.get(tag.component);
      let why;
      if (!comp) why = `component "${tag.component}" is not registered (its mod may have failed to load)`;
      else if (comp.mode === 'all-products' && tag.product !== ALL_PRODUCTS) why = `"${comp.id}" runs once for all products, but this task is tagged for one`;
      else if (comp.mode === 'per-product' && tag.product === ALL_PRODUCTS) why = `"${comp.id}" runs per product, but this task is tagged for all products`;
      else why = `project "${tag.product}" does not exist`;
      orphans.push({ taskId: t.id, title: t.title, component: tag.component, product: tag.product, managed: tag.managed, enabled: !!t.enabled, reason: why });
    }
    // A pair with more than one task, and a managed task on a pair that is no longer eligible.
    for (const [k, ts] of byPair) {
      const [c, prod] = k.split('\0');
      const comp = components.get(c);
      if (!comp || (cRef && c !== cRef)) continue;
      if (ts.length > 1) orphans.push({ taskId: ts.map(t => t.id).join(','), component: c, product: prod, managed: null, enabled: null, reason: `${ts.length} tasks serve this pair` });
    }
    orphans.push(...staleManaged);
    return {
      at: now(),
      attached: !!taskStore,
      products: list.filter(p => !wantProduct || p.id === wantProduct.id).map(p => ({
        id: p.id, name: p.name, archived: p.archived, repos: p.repos,
        capabilities: Object.fromEntries(Object.entries(p.capabilities).map(([k, v]) => [k, summarizeCap(v)])),
        denied: Object.keys(p.denied),
        problems: p.problems,
      })),
      components: catalog().components.filter(c => !cRef || c.id === cRef),
      cells,
      orphans,
    };
  }

  function summarizeCap(v) {
    const out = { value: v.value, source: v.source };
    if (v.file) out.file = v.file;
    if (v.product) out.product = v.product;
    if (v.evidence && v.evidence.length) out.evidence = v.evidence;
    return out;
  }

  function catalog() {
    return {
      detectors: [...detectors.values()].map(d => ({ id: d.id, owner: d.owner, scope: d.scope, capabilities: d.capabilities, description: d.description })),
      components: [...components.values()].map(c => ({
        id: c.id, owner: c.owner, name: c.name, description: c.description, kind: c.kind, mode: c.mode, runsHooks: c.runsHooks,
        requires: c.requires, requiresText: describeRequires(c.requires),
        settings: c.settings,
        cron: typeof c.task.cron === 'string' ? c.task.cron : '(per product)',
      })),
    };
  }

  // --- reconcile ---

  function thinPrompt(comp, p) {
    const target = p ? p.name : 'every project it applies to';
    const where = p ? ` or in that project's .deepsteve/components/${comp.id}/config.json` : '';
    return `Run the shared "${comp.name}" component (${comp.id}) for ${target}. ` +
      `Deep Steve appends the component's current instructions when this task fires. ` +
      `This task holds nothing else: a change belongs in the component${where}, never in this prompt.`;
  }

  function taskSpec(comp, p) {
    const view = p ? productView(comp, p) : null;
    if (view && p.configs[comp.id] && p.configs[comp.id].cron) view.configCron = p.configs[comp.id].cron;
    const t = comp.task;
    let project = '';
    if (p) project = view.repo;
    else if (typeof t.cwd === 'function') project = String(t.cwd() || '');
    else if (typeof t.cwd === 'string') project = t.cwd;
    return {
      title: p ? `${comp.name} · ${p.name}` : `${comp.name} · all products`,
      prompt: thinPrompt(comp, p),
      cron: cronFor(comp, view || { id: ALL_PRODUCTS, name: 'all products' }),
      project,
      agentType: t.agentType, model: t.model, effort: t.effort,
      maxRuntimeMinutes: t.maxRuntimeMinutes, isolateWorktree: t.isolateWorktree,
      keepOpenOnFailure: t.keepOpenOnFailure,
      enabled: true,
      createdBy: MANAGED_BY,
      metadata: { managedBy: MANAGED_BY, component: comp.id, product: p ? p.id : ALL_PRODUCTS },
      by: ACTOR,
    };
  }

  /**
   * Work out — and with apply, carry out — what keeps the tasks in step with the grid.
   * Creates a missing task; turns its own task off for an opted-out or ejected pair, and for a
   * work component that no longer matches; turns back on a task only it turned off. Never
   * deletes, never touches a task it didn't create, and never turns off a read component's task
   * because its rule stopped matching — that is reported instead.
   */
  function reconcile({ apply = false, component: cRef = null, product: pRef = null, recreate = false } = {}) {
    if (apply && !taskStore) throw new Error('the scheduled-tasks mod has not attached; nothing can be created');
    const list = products();
    const wantProduct = pRef ? findProduct(pRef, list) : null;
    if (pRef && !wantProduct) throw new Error(`no project matches "${pRef}"`);
    if (cRef && !components.has(cRef)) throw new Error(`no component "${cRef}" is registered`);
    const tasks = allTasks();
    const mem = loadMemory();
    const actions = [];

    const managedFor = (c, prod) => tasks.filter(t => { const g = tagOf(t); return g && g.managed && g.component === c && g.product === prod; });
    const ownFor = (c, prod) => tasks.filter(t => { const g = tagOf(t); return g && !g.managed && g.component === c && g.product === prod; });
    const turnedOffByUs = t => !t.enabled && t.disabledBy && t.disabledBy.type === 'system' && t.disabledBy.reason === ACTOR.reason;

    const settle = (comp, prodKey, p, el) => {
      const managed = managedFor(comp.id, prodKey);
      const label = p ? `${comp.id} × ${p.name}` : `${comp.id} × all products`;
      if (el.eligible) {
        if (!managed.length) {
          if (ownFor(comp.id, prodKey).length) {
            actions.push({ type: 'skip', component: comp.id, product: prodKey, message: `${label}: a task tagged for it already exists that Deep Steve did not create; leaving it as the pair's task` });
            return;
          }
          const rec = mem.pairs[pairKey(comp.id, prodKey)];
          if (rec && !tasks.some(t => t.id === rec.taskId) && !recreate) {
            actions.push({ type: 'removed', component: comp.id, product: prodKey, taskId: rec.taskId, message: `${label}: its task ${rec.taskId} was removed by hand, so it is not recreated (pass recreate to bring it back)` });
            return;
          }
          const spec = taskSpec(comp, p);
          if (p && !spec.project) {
            actions.push({ type: 'skip', component: comp.id, product: prodKey, message: `${label}: the project has no git repo to run in` });
            return;
          }
          actions.push({ type: 'create', component: comp.id, product: prodKey, spec, message: `${label}: create a task` });
          return;
        }
        if (managed.length > 1) actions.push({ type: 'duplicate', component: comp.id, product: prodKey, taskId: managed.map(t => t.id).join(','), message: `${label}: ${managed.length} tasks; leaving all of them` });
        for (const t of managed) {
          if (turnedOffByUs(t)) actions.push({ type: 'enable', component: comp.id, product: prodKey, taskId: t.id, message: `${label}: eligible again; turn back on the task Deep Steve turned off` });
          const want = taskSpec(comp, p).cron;
          if (t.cron !== want) actions.push({ type: 'drift', component: comp.id, product: prodKey, taskId: t.id, message: `${label}: task runs at "${t.cron}", the component says "${want}"; not changed` });
        }
        return;
      }
      for (const t of managed) {
        if (!t.enabled) continue;
        const explicit = el.optedOut || el.ejected;
        if (explicit || comp.kind === 'work') {
          actions.push({ type: 'disable', component: comp.id, product: prodKey, taskId: t.id, reason: el.reason, message: `${label}: ${el.reason}; turn its task off` });
        } else {
          actions.push({ type: 'orphan', component: comp.id, product: prodKey, taskId: t.id, message: `${label}: ${el.reason}; a read component's task is never turned off automatically, so it keeps running` });
        }
      }
    };

    for (const comp of components.values()) {
      if (cRef && comp.id !== cRef) continue;
      if (comp.mode === 'all-products') {
        if (wantProduct) continue; // one task for all products; a product filter can't narrow it
        const matching = list.filter(p => eligibility(comp, p).eligible);
        const el = matching.length
          ? { eligible: true }
          : { eligible: false, optedOut: false, ejected: false, reason: 'no project matches its rule' };
        settle(comp, ALL_PRODUCTS, null, el);
        continue;
      }
      for (const p of list) {
        if (wantProduct && p.id !== wantProduct.id) continue;
        settle(comp, p.id, p, eligibility(comp, p));
      }
    }

    if (apply) {
      for (const a of actions) {
        try {
          if (a.type === 'create') {
            const { by, ...fields } = a.spec;
            const t = taskStore.create({ ...fields, by });
            a.taskId = t.id;
            mem.pairs[pairKey(a.component, a.product)] = { taskId: t.id, createdAt: now() };
            a.done = true;
          } else if (a.type === 'disable') {
            taskStore.update(a.taskId, { enabled: false, statusNote: `Turned off by Deep Steve's capability layer: ${a.reason}`.slice(0, 500) }, { by: ACTOR });
            a.done = true;
          } else if (a.type === 'enable') {
            taskStore.update(a.taskId, { enabled: true }, { by: ACTOR });
            a.done = true;
          }
        } catch (e) {
          a.error = e.message;
        }
      }
      saveMemory();
      const did = actions.filter(a => a.done);
      if (did.length) say(`reconciled: ${did.map(a => `${a.type} ${a.component}/${a.product}${a.taskId ? ` (${a.taskId})` : ''}`).join(', ')}`);
      for (const a of actions.filter(x => x.error)) say(`${a.type} ${a.component}/${a.product} failed: ${a.error}`);
    }
    return { applied: !!apply, actions };
  }

  // --- the brief: what a component's task is handed when it fires ---

  function capLine(name, v) {
    const val = v.value === true ? '' : `: ${v.value}`;
    const ev = (v.evidence || []).map(e => {
      const detail = Object.entries(e).filter(([k, x]) => k !== 'detector' && k !== 'repo' && isScalar(x)).map(([k, x]) => `${k}=${x}`);
      return `${detail.length ? `${detail.join(', ')} ` : ''}(found by ${e.detector}${e.repo ? ` in ${e.repo}` : ''})`;
    });
    const src = v.source === 'declared' ? `declared in ${v.file}` : ev.join('; ');
    return `- ${name}${val}${src ? ` — ${src}` : ''}`;
  }

  function productSection(comp, p, runRepo) {
    const view = productView(comp, p);
    const lines = [`### ${p.name} (project id ${p.id})`];
    lines.push(`Repos: ${p.repos.join(', ') || 'none'}`);
    if (comp.mode === 'per-product') lines.push(`Runs in: ${view.repo || 'no repo'}`);
    const capNames = Object.keys(p.capabilities).sort();
    if (capNames.length) lines.push('Capabilities:', ...capNames.map(k => capLine(k, p.capabilities[k])));
    if (Object.keys(comp.settings).length) {
      lines.push(`Settings${view.configFile ? ` (from ${view.configFile}, over the component's defaults)` : ' (the component\'s defaults)'}: ${JSON.stringify(view.settings)}`);
      for (const pr of view.settingsProblems) lines.push(`(note: ${pr})`);
    }
    for (const when of ['before', 'after']) {
      const rel = view.hooks[when];
      if (!rel) continue;
      const cfg = p.configs[comp.id];
      const local = runRepo && cfg.repo === runRepo;
      const shown = local ? rel : path.join(cfg.repo, rel);
      if (comp.runsHooks) lines.push(`${when === 'before' ? 'Before' : 'After'} hook: ${shown} (the component runs it itself; don't run it separately).`);
      else lines.push(`${when === 'before' ? 'Before' : 'After'} the shared step, run this project's own hook: ${shown} (from ${local ? 'the repo root you are in' : cfg.repo}). If it fails, the run fails.`);
    }
    return { text: lines.join('\n'), view };
  }

  function renderInstructions(comp, arg) {
    const text = typeof comp.instructions === 'function' ? comp.instructions(arg) : comp.instructions;
    if (typeof text !== 'string' || !text.trim()) throw new Error(`component "${comp.id}" returned no instructions`);
    return text.trim();
  }

  /** The text a component's task is handed for `productRef` (or '*' for an all-products one). */
  function brief(componentId, productRef = ALL_PRODUCTS) {
    const comp = components.get(componentId);
    if (!comp) throw new Error(`component "${componentId}" is not registered; its mod may have failed to load`);
    const list = products();
    const head = [
      '---',
      `Shared component: ${comp.name} (${comp.id}), a ${comp.kind} component${comp.owner ? ` registered by the ${comp.owner} mod` : ''}.`,
    ];
    if (comp.description) head.push(comp.description);
    head.push(`It runs for: ${describeRequires(comp.requires)}. Every product runs the same component, so a fault in the shared part is fixed in the component, not here.`);
    let sections;
    let arg;
    if (comp.mode === 'all-products') {
      const matching = list.filter(p => eligibility(comp, p).eligible);
      if (!matching.length) throw new Error(`no project matches component "${comp.id}"`);
      const skipped = list.filter(p => { const e = eligibility(comp, p); return e.applicable && !e.eligible; });
      const built = matching.map(p => productSection(comp, p, null));
      sections = [`This run covers ${matching.length} project${matching.length === 1 ? '' : 's'}:`, ...built.map(b => b.text)];
      if (skipped.length) sections.push(`Left out on purpose: ${skipped.map(p => `${p.name} (${eligibility(comp, p).reason})`).join('; ')}.`);
      arg = { component: comp.id, products: built.map(b => b.view) };
    } else {
      const p = findProduct(productRef, list);
      if (!p) throw new Error(`project "${productRef}" does not exist`);
      const runRepo = runRepoFor(comp, p);
      const built = productSection(comp, p, runRepo);
      const el = eligibility(comp, p);
      sections = [built.text];
      if (!el.eligible) sections.push(`Note: this project is no longer eligible (${el.reason}).`);
      arg = { component: comp.id, product: built.view, products: [built.view], settings: built.view.settings };
    }
    const text = [...head, '', ...sections, '', 'Instructions:', renderInstructions(comp, arg)].join('\n');
    if (text.length > MAX_BRIEF_CHARS) throw new Error(`component "${comp.id}"'s brief is ${text.length} characters, over the ${MAX_BRIEF_CHARS} cap`);
    return { text, sha: sha12(text), component: comp.id, product: comp.mode === 'all-products' ? ALL_PRODUCTS : findProduct(productRef, list).id };
  }

  /** For scheduled-tasks at fire time: null for an ordinary task, { text, sha } or { error }. */
  function briefForTask(task) {
    const tag = tagOf(task);
    if (!tag || !tag.managed) return null;
    try { return brief(tag.component, tag.product); }
    catch (e) { return { error: e.message, component: tag.component, product: tag.product }; }
  }

  return {
    registerDetector, registerComponent, attachTaskStore, invalidate,
    products, findProduct, catalog, grid, reconcile, brief, briefForTask,
    stagger, isAttached: () => !!taskStore,
  };
}

module.exports = {
  createCapabilities, evaluate, describeRequires, resolveSettings, stagger,
  FOCUS, SHIPS_INSIDE, ALL_PRODUCTS, MANAGED_BY, MAX_BRIEF_CHARS,
};
