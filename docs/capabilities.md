# Capabilities and shared components

A **product** is a project, meaning an entry in `contexts.json`, so one product can span
several repos. A product has **capabilities**, such as `app_store`, `meta_quest`, `live` and
`focus`. Some are *detected* from its repos by detectors that mods register. Others are
*declared* in a committed file in one of its repos.

A **component** is recurring work that a mod registers, together with a rule naming the
capabilities it needs. The **reconciler** keeps one thin scheduled task per (component,
product), or one task per component for a component that runs once over every product it
matches. The **grid** shows each pair's state. That makes the gaps visible: products a
component should run for but doesn't, and copies that have drifted.

Core is the mechanism and nothing more. It ships no detectors and no components, and it knows
only two capability names, `focus` and `ships_inside` (below). The rest comes from mods.

| Piece | Where |
|---|---|
| Registry, scan, grid, reconciler, brief | `capabilities.js` (root, pure, `test/unit/capabilities.test.js`) |
| Created once, handed to every mod as `context.capabilities` | `server.js`, beside `loadContexts()` |
| Task store and fire-time brief | `mods/scheduled-tasks/tools.js` (`attachTaskStore` in `init`, `briefForTask` in `runTask`) |
| MCP tools, REST routes, hourly auto-reconcile | `mods/capabilities/tools.js` |
| Repo file locations | `projectProductPath()` and `projectComponentsDir()` in `paths.js` |

## Declared capabilities: `.deepsteve/product.json`

```json
{ "capabilities": { "focus": "maintenance", "ships_inside": "Instruments", "google_play": false } }
```

- Any repo of the product may hold one. If two disagree, the repo that comes first in the
  project's folder order wins, and the disagreement is listed as a problem on the product.
- **A declaration beats detection.** `false` removes a detected capability, which is how a repo
  corrects a false positive. The grid lists the removed capability under `denied`.
- Values are `true`, `false`, a string or a number.
- The file is read with `lstat`, and a symlink is refused, so a pulled repo cannot point the
  file at another file on this machine. Like everything under `.deepsteve/`, it is meant to be
  committed and is never gitignored.

The two names core knows:

- **`focus`** is how much attention a product gets (for example active, maintenance or
  archived). **A `read` component may not mention `focus` in its rule**, and registration
  throws if it does. That's how the standing rule "an archived product keeps its watches,
  reports and checks" is enforced once, instead of trusted to every rule. Archived in the
  projects rail is a display flag and is unrelated to `focus`.
- **`ships_inside`** names the product another one ships inside: a project name or a repo
  folder name. Core resolves it to the host's id (`capabilities.ships_inside.product` in the
  grid), and reports a value that names nothing. Core skips nothing on its own account; a store
  component that shouldn't run for a guest says `ships_inside: false` in its rule.

## Per-product component config: `.deepsteve/components/<componentId>/config.json`

```json
{
  "enabled": true,
  "settings": { "keywords": ["dog walk"], "storefronts": ["US", "GB"] },
  "hooks": { "before": "before.sh", "after": "after.sh" },
  "ejected": false,
  "cron": "15 6 * * 1"
}
```

A product can change a component in three ways. The cell's `customization` reports the
strongest one: `ejected`, then `hooks`, then `settings`.

- **`settings`** are checked against the component's schema. A wrong type keeps the default,
  and an unknown key is ignored. Both are reported as problems on the cell.
- **`hooks`** are files in this same directory that run before or after the shared step. Core
  doesn't run them. It names them in the brief, and the agent runs them, unless the component
  registered with `runsHooks: true`, in which case its own code runs them and the brief only
  lists them. A path that escapes the directory or doesn't exist is reported and dropped.
- **`ejected: true`** means the product runs its own copy. The reconciler makes no shared task
  for it and turns off one it made before. Tag the product's own scheduled task with metadata
  `component=<id>, product=<contextId>` and the grid reports that task's health. Without the
  tag the cell reads `ejected`, which says customized, not missing.
- **`enabled: false`** is the durable opt-out. The reconciler turns off its own task for the
  pair, whatever the component's kind.
- **`cron`** overrides the component's schedule for this product when its task is created.

If two repos of one product configure the same component, the first one wins and the other is
reported.

## Registering a detector

```js
// in a mod's tools.js init(context)
context.capabilities.registerDetector({
  id: 'fastlane', owner: 'deploys', capabilities: ['app_store', 'google_play'],
  scope: 'repo',                       // default; 'product' for a cross-repo source
  detect: (repoRoot, h) => ({ app_store: { bundleId: 'com.x' }, google_play: false }),
});
```

- A **repo** detector runs once per git root of every project, archived ones included. Its
  result is cached for 60 seconds. `h` offers `read`, `exists`, `isFile`, `isDir`, `list` and
  `json`, each confined to the repo. A **product** detector gets
  `{ id, name, repos, dirs, archived, capabilities }` after the repo detectors have run, so it
  can map a cache keyed by repo or bundle id onto products. That is how `live` is meant to
  come from Deploys' store cache.
- A detector returns capability → `true`, a value, `false` (absent), or
  `{ value?, ...evidence }`. Evidence such as a bundle id or a fastlane directory is shown in
  the grid and handed to the component's run.
- **A detector must be synchronous, read only the filesystem, and be cheap.** It runs on the
  request path of the grid and of every component task's fire. It never touches the network;
  it reads a cache that something else keeps fresh. A detector that throws becomes a problem
  on the product.

## Registering a component

```js
context.capabilities.registerComponent({
  id: 'store-archive', name: 'App Store archive', owner: 'my-mod',
  kind: 'read',                         // 'read': watches, reports, checks. 'work': builds, ships, changes things.
  mode: 'all-products',                 // or 'per-product' (the default)
  requires: { app_store: true, live: true, ships_inside: false },
  settings: { keywords: { type: 'string[]', default: [], description: 'Search terms to rank' } },
  task: {
    cron: (p) => `${context.capabilities.stagger(p.id, 60)} 6 * * 1`,   // or a string
    repo: 'app_store',                  // per-product: run in the repo whose evidence matched
    cwd: '/path',                       // all-products: where its one task runs ('' = no project)
    model: 'sonnet', effort: 'medium', maxRuntimeMinutes: 60,
  },
  instructions: ({ product, products, settings }) => `node /path/to/run.mjs --product ${product.id} …`,
});
```

- **`requires`** maps each capability name to `true` (present), `false` (absent), a value
  (equal to it) or a list (one of them).
- **`kind`** decides what the reconciler may switch off. See below.
- **`settings`** types are `string`, `number`, `boolean`, `string[]` and `object`.
- **`instructions`** is a string or a function. For `per-product` it gets
  `{ product, products: [product], settings }`, and for `all-products` it gets `{ products }`.
  Each product view carries `id`, `name`, `repos`, `repo`, `capabilities`, `settings`, `hooks`
  and `configFile`.
- **`runsHooks: true`** says the component's own code runs each product's hooks (it gets them
  on each product view). The brief then lists the hooks without telling the agent to run them,
  so they don't run twice.
- Ids are lowercase letters, digits, dashes and underscores.
- Registering an id again replaces the old registration, and the change is logged.

## The thin task, and the brief it gets at fire time

The reconciler creates a task through the scheduled-tasks mod's own `createTask`, so the task
goes through the same validation, change log and broadcasts as any other:

- **title** `<component name> · <product name>`, or `· all products`
- **prompt** one line saying to run the component for the product
- **metadata** `{ managedBy: "capabilities", component, product }`. The product is `"*"` for
  an all-products component.

When the task fires, `runTask` asks `capabilities.briefForTask(task)` and appends the brief
after the one-line prompt. The brief holds the component, each product's capabilities with
their evidence, the effective settings, the hooks and the component's current instructions. A
fix to a component therefore reaches every product on its next fire, with no task edited.

- The run row records `component: { id, product, sha }`, and the fire log line carries
  `component=<id>/<product>@<sha7>`.
- **A brief that cannot be built is refused, not run.** For example, the component's mod
  failed to load or the project is gone. The refusal uses the same terminal run row as a
  missing project folder, with the reason as its summary, because a one-line prompt alone
  would send an unattended agent off with nothing to do.
- A brief over 16,000 characters is refused rather than truncated.
- Only tasks tagged `managedBy: capabilities` are expanded. A product's own tagged copy keeps
  its own prompt.

## The reconciler

`reconcile({ apply, component, product, recreate })`. Without `apply` it only plans.

| Situation | What it does |
|---|---|
| Eligible pair, no task | Creates one |
| Eligible pair, a hand-made task tagged for it | Nothing; that task serves the pair |
| Eligible pair, its task was deleted by hand | Reports `removed` and does not recreate it unless `recreate` is passed (remembered in `~/.deepsteve/components-state.json`) |
| Eligible pair, its own task turned off **by the reconciler** | Turns it back on; a task a person paused stays paused |
| Its own task's cron differs from the component's | Reports `drift`; changes nothing |
| Opted out or ejected | Turns its own task off, with a status note |
| Rule stopped matching, `work` component | Turns its own task off |
| Rule stopped matching, `read` component | Reports an orphan; **never turns it off** |
| Component not registered, or the project is gone | Reports an orphan; changes nothing |

It never deletes a task, and it never changes a task it didn't create. Turning off a task
stamps `disabledBy: {type:'system', reason:'capabilities'}`, which is how it later knows the
task was its own doing.

**Auto-apply is the `componentsAutoReconcile` setting, and it is off by default.** With it on,
`mods/capabilities` applies a full reconcile 90 seconds after boot and then hourly, as long as
`scheduledTasksEnabled` is on. With it off, the grid still shows every gap as `eligible_off`,
and `reconcile_components` with `apply` turns pairs on deliberately. It defaults off because a
newly registered component would otherwise create a task for every product at once, beside
the hand-made copies that already run.

## The grid

`grid({ product, component, refresh })` returns `products` (capabilities with source and
evidence, `denied`, `problems`), `components` (the catalog), `cells` and `orphans`.

Each cell has a **state**, one of:

- **running**: the task is on, and its newest finished run succeeded or it hasn't run yet.
- **failing**: the newest finished run failed, timed out or ended without reporting.
- **paused**: the task is off.
- **eligible_off**: the pair is eligible but has no task. `reason` says why: no task yet,
  opted out, or removed by hand.
- **ejected**: the product runs its own copy and has no tagged task to report on.
- **not_applicable**: the rule doesn't match, and `reason` names the failed condition.

A cell also carries `customization` (`settings`, `hooks`, `ejected` or null), `applicable`,
`eligible`, `taskId`, `managed`, `lastRun` and `problems`. A pair that is no longer eligible
but still has a running task shows that task's real state, with `applicable: false`, and is
also listed in `orphans`.

## API

| | |
|---|---|
| `GET /api/capabilities` | Products with capabilities, plus the detector and component catalog |
| `GET /api/components/grid?product=&component=&refresh=1` | The grid, plus `autoReconcile` |
| `POST /api/components/reconcile` `{apply, component, product, recreate}` | Plan, or apply (403 while scheduled tasks are off) |
| `GET /api/components/:id/brief?product=` | The brief that component's task is handed |

MCP: `capability_grid`, `reconcile_components` (refuses `apply` while scheduled tasks are off)
and `component_brief`.

## Trust

`product.json` and `config.json` arrive with a clone or a pull, like `CONTEXT.md`
([scheduled-tasks.md](scheduled-tasks.md)) and project mods ([mods.md](mods.md)).

- A declaration can make a product eligible, and with auto-apply on, that creates a task that
  runs unattended with the project's MCP servers.
- The task runs only the component's own installed instructions. A repo cannot supply the
  prompt.
- Hooks are the exception: they are repo-authored scripts that an unattended agent is told to
  run. Read a `.deepsteve/components/` diff with the same care as a CI config change.
