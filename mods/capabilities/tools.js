// Capabilities: the MCP tools, REST routes and hourly reconcile over the registry in
// capabilities.js (docs/capabilities.md). The registry itself is core — server.js creates it
// and hands it to every mod as context.capabilities — so this file holds no state of its own.
//
// Routes (behind authGate like every mod route):
//   GET  /api/capabilities                 every project's capabilities, plus the detector/component catalog
//   GET  /api/components/grid              ?product=&component=&refresh=1 — the cells, orphans and problems
//   POST /api/components/reconcile         { apply, component, product, recreate } — plan, or carry out
//   GET  /api/components/:id/brief         ?product= — what that component's task is handed when it fires

const FIRST_PASS_MS = 90_000;      // after boot: let the scheduled-tasks mod attach and mods register
const INTERVAL_MS = 60 * 60_000;   // then hourly

const STATE_LABEL = {
  running: 'running',
  failing: 'FAILING',
  paused: 'paused',
  eligible_off: 'eligible, off',
  ejected: 'ejected (its own copy)',
  not_applicable: 'not applicable',
};

const when = ms => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '');

function capText(name, c) {
  if (c.value === true) return name;
  return `${name}=${c.value}`;
}

/** The grid as text for an agent: projects, then one block per component, then orphans. */
function formatGrid(g, { autoReconcile = false } = {}) {
  const lines = [];
  const names = new Map(g.products.map(p => [p.id, p.name]));
  lines.push(`${g.products.length} project(s), ${g.components.length} component(s). Auto-apply is ${autoReconcile ? 'on' : 'off'}${g.attached ? '' : '; the scheduled-tasks mod has not attached, so task state is unknown'}.`);
  lines.push('', 'Projects:');
  for (const p of g.products) {
    const caps = Object.entries(p.capabilities).map(([k, v]) => capText(k, v)).sort();
    lines.push(`- ${p.name} (${p.id})${p.archived ? ' [archived in the rail]' : ''}: ${caps.join(', ') || 'no capabilities'}`);
    for (const pr of p.problems) lines.push(`    problem: ${pr}`);
  }
  for (const c of g.components) {
    lines.push('', `Component ${c.id} "${c.name}" (${c.kind}, ${c.mode}; runs for ${c.requiresText}):`);
    const cells = g.cells.filter(x => x.component === c.id);
    const na = cells.filter(x => x.state === 'not_applicable');
    for (const x of cells) {
      if (x.state === 'not_applicable') continue;
      const bits = [STATE_LABEL[x.state] || x.state];
      if (x.customization) bits.push(`customized: ${x.customization}`);
      if (x.taskId) bits.push(`task ${x.taskId}${x.managed === false ? ' (its own)' : ''}`);
      if (x.lastRun) bits.push(`last run ${x.lastRun.status}${x.lastRun.at ? ` ${when(x.lastRun.at)}` : ''}${x.lastRun.summary ? `: ${x.lastRun.summary}` : ''}`);
      if (x.reason && x.state !== 'running' && x.state !== 'failing') bits.push(x.reason);
      lines.push(`- ${names.get(x.product) || x.product}: ${bits.join(' · ')}`);
      for (const pr of x.problems) lines.push(`    problem: ${pr}`);
    }
    if (na.length) lines.push(`- not applicable (${na.length}): ${na.map(x => names.get(x.product) || x.product).join(', ')}`);
  }
  if (g.orphans.length) {
    lines.push('', 'Tasks the grid cannot place (reported, never deleted):');
    for (const o of g.orphans) lines.push(`- task ${o.taskId} ${o.component}/${o.product}${o.enabled === false ? ' (off)' : ''}: ${o.reason}`);
  }
  return lines.join('\n');
}

function formatReconcile(r) {
  if (!r.actions.length) return 'Nothing to do: every eligible pair has its task.';
  const head = r.applied ? 'Reconciled:' : 'Dry run (pass apply: true to carry it out):';
  return [head, ...r.actions.map(a => {
    const status = a.error ? ` — FAILED: ${a.error}` : a.done ? ' — done' : '';
    return `- ${a.type}: ${a.message}${a.taskId && a.type === 'create' ? ` (task ${a.taskId})` : ''}${status}`;
  })].join('\n');
}

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

let timers = null;

function init(context) {
  const { z } = require('zod');
  const caps = context.capabilities;
  const settings = context.settings || {};
  const log = msg => context.log && context.log(`[capabilities] ${msg}`);
  if (!caps) {
    log('no capability registry on the context; tools answer with an error');
  } else if (!timers) {
    const pass = () => {
      if (!settings.componentsAutoReconcile || settings.scheduledTasksEnabled === false || !caps.isAttached()) return;
      try { caps.reconcile({ apply: true }); } catch (e) { log(`auto reconcile failed: ${e.message}`); }
    };
    timers = { first: setTimeout(pass, FIRST_PASS_MS), every: setInterval(pass, INTERVAL_MS) };
    timers.first.unref?.();
    timers.every.unref?.();
  }
  const missing = () => text('The capability registry is not available in this daemon.', true);

  return {
    capability_grid: {
      description:
        'Which projects have which capabilities (e.g. app_store, meta_quest, live, focus) and, for every shared component, ' +
        'whether it is running, failing, paused, customized, ejected, eligible but off, or not applicable for each project — ' +
        'the gaps. Capabilities are detected from the projects\' repos by mods, or declared in a repo\'s committed ' +
        '.deepsteve/product.json ({"capabilities": {"focus": "maintenance"}}); per-project component settings, hooks and ' +
        'ejection live in .deepsteve/components/<component>/config.json. See docs/capabilities.md.',
      schema: {
        product: z.string().optional().describe('A project id or name; omit for every project'),
        component: z.string().optional().describe('A component id; omit for every component'),
        refresh: z.boolean().optional().describe('Rescan the repos now instead of using the last minute\'s scan'),
      },
      handler: async ({ product, component, refresh }) => {
        if (!caps) return missing();
        try {
          return text(formatGrid(caps.grid({ product, component, refresh }), { autoReconcile: !!settings.componentsAutoReconcile }));
        } catch (e) { return text(e.message, true); }
      },
    },
    reconcile_components: {
      description:
        'Bring the shared components\' scheduled tasks in step with the grid. Without apply it only reports what it would do. ' +
        'With apply it creates the missing task for each eligible (component, project) — one per component for a component ' +
        'that runs once over every project — and turns off a task it created when the project opted out, ejected, or (for a ' +
        'work component only) stopped matching. It never deletes a task, never touches one it did not create, never turns off ' +
        'a read component\'s task, and does not recreate a task someone removed unless recreate is passed.',
      schema: {
        apply: z.boolean().optional().describe('Carry the plan out (default false: report only)'),
        component: z.string().optional().describe('Only this component'),
        product: z.string().optional().describe('Only this project (id or name)'),
        recreate: z.boolean().optional().describe('Also recreate tasks that were removed by hand'),
      },
      handler: async ({ apply, component, product, recreate }) => {
        if (!caps) return missing();
        if (apply && settings.scheduledTasksEnabled === false) {
          return text('Scheduled tasks are turned off (the scheduledTasksEnabled setting), so no component task can be created or changed.', true);
        }
        try { return text(formatReconcile(caps.reconcile({ apply: !!apply, component, product, recreate: !!recreate }))); }
        catch (e) { return text(e.message, true); }
      },
    },
    component_brief: {
      description:
        'The exact text a shared component\'s scheduled task is handed when it fires for a project: the component, the ' +
        'project\'s capabilities and evidence, its effective settings and hooks, and the component\'s instructions. ' +
        'For a component that runs once over every project, omit product.',
      schema: {
        component: z.string().describe('The component id'),
        product: z.string().optional().describe('A project id or name (omit for a component that runs once over every project)'),
      },
      handler: async ({ component, product }) => {
        if (!caps) return missing();
        try { return text(caps.brief(component, product || '*').text); }
        catch (e) { return text(e.message, true); }
      },
    },
  };
}

function registerRoutes(app, context) {
  const caps = context.capabilities;
  const settings = context.settings || {};
  const guard = (res) => { if (!caps) { res.status(503).json({ error: 'no capability registry' }); return false; } return true; };
  const fail = (res, e) => res.status(400).json({ error: e.message });

  app.get('/api/capabilities', (req, res) => {
    if (!guard(res)) return;
    try {
      const g = caps.grid({ refresh: req.query.refresh === '1' });
      res.json({ products: g.products, catalog: caps.catalog() });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/components/grid', (req, res) => {
    if (!guard(res)) return;
    try {
      const g = caps.grid({ product: req.query.product || null, component: req.query.component || null, refresh: req.query.refresh === '1' });
      res.json({ ...g, autoReconcile: !!settings.componentsAutoReconcile });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/components/reconcile', (req, res) => {
    if (!guard(res)) return;
    const b = req.body || {};
    if (b.apply && settings.scheduledTasksEnabled === false) {
      return res.status(403).json({ error: 'Scheduled tasks are turned off (scheduledTasksEnabled).' });
    }
    try { res.json(caps.reconcile({ apply: !!b.apply, component: b.component || null, product: b.product || null, recreate: !!b.recreate })); }
    catch (e) { fail(res, e); }
  });

  app.get('/api/components/:id/brief', (req, res) => {
    if (!guard(res)) return;
    try { res.json(caps.brief(req.params.id, req.query.product || '*')); }
    catch (e) { fail(res, e); }
  });
}

module.exports = { init, registerRoutes, formatGrid, formatReconcile };
