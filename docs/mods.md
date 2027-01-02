# Mods Guide

There are two kinds of mod, and they are not the same thing:

- **DeepSteve Mods** — mods on the UI of the DeepSteve platform itself. They live in `mods/`, are **global to the install** (one list of which are on, and the `tools.js` of a mod that is on serves every session), and can be published to the marketplace. This guide is about these.
- **Project Mods** — custom behaviour, like a dashboard, that an agent implements **for one project**. A directory of files, registered to one git repo root and **stored in that repo** at `.deepsteve/mods/<name>/`, visible only when you are looking at that project. It is committed, so it travels with the checkout. See [Project Mods](#project-mods) at the end.

A rule of thumb: if the thing belongs to *deepsteve*, it's a DeepSteve Mod. If it belongs to *what you're building*, it's a Project Mod.

## Using Mods

### Enable/Disable

Open the **Mods** modal — the toolbar button, `⌘K → Mods`, or `#mods` — to see everything
available. Toggle the switch on a row to enable or disable it. Mods with
`enabledByDefault: true` are turned on the first time the daemon sees them.

Which mods are on is **one list for the whole install**: the daemon's `enabledMods` setting.
Every browser shows the same mods as on, and a toggle in one reaches the others through the
`settings` broadcast. Each browser keeps a copy in `localStorage`, but the daemon's list wins on
load and on every broadcast.

### Backends

A mod's **backend** is its `tools.js`: the MCP tools its `init()` returns, the REST routes its
`registerRoutes()` adds, and every timer and subscription either one starts. **A mod that is off
does not run its backend.** The daemon never requires its `tools.js`, so none of it exists:
agents don't see its tools, its routes 404, and its timers never start.

An expanded mod row with a `tools.js` has a **Backend** switch and a line saying what that
backend is doing:

- When the mod is **on**, the switch is locked on, because the mod needs its backend.
- When the mod is **off**, the switch is off unless someone turns it on. Turning it on runs the
  backend without the mod: the `modBackendsOn` setting. Deploys is the case it exists for.
  Three shared components need the `app_store` and `live` capabilities its detectors and daily
  store poll provide, while the Deploys app itself stays off.

**Turning a backend on starts it straight away.** That covers enabling a mod and switching on
its backend alone: `startWantedBackends()` in `mcp-server.js` requires the `tools.js` and
registers its tools and routes, so the mod's page finds its routes at once. A 2026-07-28 client
gets the new tools on its next request, and a 2025-era client gets them in its next session. An
agent that is already running keeps the tool list it read at startup. **Turning a backend off
takes effect at the next restart.** Nothing can stop the timers and subscriptions a `tools.js`
started, so until then the status line reads *Running until the next restart*. Each backend
gets one start attempt per boot, so an `init()` that threw is not run a second time.

The rules are in `mod-backends.js`. A backend runs when any of these is true:

- **Its mod has no row in the Mods modal.** That means no `mod.json`, or one without a
  `version`, so nothing could switch it off, such as a `tools.js` that only serves other
  mods' pages.
- **`enabledMods` is `null`.** No browser has reported its list since the upgrade, so the
  daemon cannot know which mods are off and runs them all, as it always did. The first browser
  to load fills the list in from its `localStorage`, and the list takes effect at the next
  restart.
- **The mod is on, or its backend is in `modBackendsOn`.**
- **A mod in the previous rule `requires` it**, directly or through another mod.

Before `initMCP` runs, the boot turns on any mod that is new to this daemon and ships
`enabledByDefault`, so its backend runs from its first boot. The ids the daemon has already
offered live in `knownMods`, which is daemon state and not a setting. A browser used to make
this decision on its first sight of the mod, through `deepsteve-known-mods`, and the browser
still does when the daemon has no list yet.

Tests: `test/unit/mod-backends.test.js` covers the rules, and `test/unit/mcp-backends.test.js`
covers the loader.

### Browsing (#673)

The modal is one scrolling list, grouped into sections with sticky headings:
**Automations**, then **Apps · Panels · Fullscreen · Games · Tabs · Background**, then
**Skills**, and **Available** when a catalog mod is not installed. Which section a mod lands
in is [derived from its manifest](#how-a-mod-is-grouped-673), not chosen by hand.

Three controls, and they are three different things on purpose:

- The **chips** above the list are *jump-to navigation* with a count each — they scroll to a
  section, they do not hide the others. They replaced a row of exclusive filter pills that
  mixed what a thing *is* with how a mod *draws* and whether it is *on*, so telling the kinds
  apart meant hiding everything else.
- **Enabled only** is the one state control, and it is separate because state is its own axis.
  It is not remembered between openings — a filter should never silently hide a mod you are
  looking for. Automations are unaffected: an automation is not on or off, it is runnable.
- **Search** spans every section at once, over names, descriptions, tags, slash commands and
  the names of the MCP tools a mod registers. Sections that come out empty drop their heading
  rather than standing over nothing.

A row is one line: name, the badges that change a decision (`Experimental`, `Update`,
`Incompatible`, `Not installed`), a one-line description, and its controls. **Click the row**
to expand it in place for the full description, the version and source, its dependencies, the
MCP tools it registers, and — depending on what it is — a skill's `Usage:` line and **View**
button, or a catalog mod's Install / Uninstall / Update buttons. The detail is built on first
expand and never before; putting all of it on all 32 entries is what made four fit on screen.

### Per-Mod Settings

Mods can define settings (boolean or number). Click the gear icon on the mod's row to
configure it. Settings are saved immediately to localStorage.

A mod whose settings need more than that — or that has a daemon half, whose switches must be
server settings rather than per-browser values — ships its own settings page instead:
`"settingsModule": "settings.js"` names an ES module in the mod's folder exporting
`render(container)`, and the same gear opens it. The page saves its own values as they change
(GitHub Webhooks posts to `/api/settings` and to its own routes). A mod's settings live behind its
gear and nowhere else.

### Display Modes

Mods have four display modes:

- **Fullscreen** — activated via a toolbar button, replaces the terminal view. Clicking a session in the mod switches back to the terminal with a back button to return. Only one fullscreen mod iframe is on screen at a time; it's created on show and destroyed on hide, except that an [App](#apps-661)'s is parked instead. An App has neither of those buttons — the Apps rail section and the command palette both launch it and return you to it.
- **Panel** — docked to the right side of the terminal area, with tabs if multiple panel mods are enabled. A drag handle allows resizing. Panel iframes stay alive even when hidden, so MCP tools keep working.
- **Tab** (`display: "tab"`) — opens as its own tab in the tab strip, offered in the new-tab menu under `tabOption.label`. `baby-browser` and `steveonardo` are the two. It gets no toolbar button.
- **Tools-only** — no UI, no iframe, no toolbar button. Only provides MCP tools to sessions. Omit both `display` and `entry` from `mod.json`.

### Apps (#661)

An **App** is a fullscreen mod that is a *place you work from* rather than a tool you visit —
an inbox you sit in all day, not a view you glance at. Declare it with `"app": true` alongside
an `entry`. The flag is purely additive: a mod without it behaves exactly as it always has.

Declaring it buys four things:

- a row in an **Apps** section at the top of the projects rail, above `Projects`,
- a command-palette entry (`Open: <name>`). This is **not optional for an app** — the rail is
  ⌘P-toggled, so the palette is the entry that works while the rail is closed,
- **quiet mode** below,
- the **excursion** API below.

and costs one: `"app": true` **implies no button of its own in the tab strip** (#662) — not the
toolbar launcher, and not the `← <name>` back button either. The Apps section is how you get to
a place, so it is also how you get back to one, and the `←` is only that launcher pointing the
other way. The rail row raises a backgrounded app with its state intact, ⌘← pops an excursion,
and the palette entry is the route while the ⌘P rail is closed. There is no second manifest field for
this — one flag means one thing, so every future app inherits the decision. `toolbar.label` is
still read: it names the rail row and the palette entry. Non-app fullscreen mods keep both
buttons; they have no rail row to carry the job.

**An app's page outlives leaving it.** Closing an app, or opening another view in its place,
**parks** its iframe (`display: none` in `#mod-container`, bridge callbacks intact) rather than
destroying it, and the next open shows that same page as it was. The slot still has one occupant;
`keptFrames` in `mod-manager.js` holds the rest, and `_releaseIframe()` is the one place that
decides between parking and destroying. Parking is what makes an app openable: a fresh load is
a blank pane for about a second and a half while the page compiles its JSX in the browser, and
the rail row toggles, so the second click a user makes when nothing seems to happen used to
close a page that was still loading. Two consequences for an app author. A parked page keeps
running, so its timers and polls keep firing while it is hidden. It also gets no new `load`, so
it subscribes once and keeps its subscriptions: excursion callbacks are scoped per app
(`getExcursion(viewId)`), so a parked app only ever hears its own trail, and ⌘↑/⌘↓ handlers are
kept per app. A parked page is destroyed when it stops being an enabled app (`_pruneKeptFrames()`)
or when its code changes (`handleModChanged()`).

**The rail has one selection** (#727), derived from what is on screen rather than kept in sync
by each navigation path. An app row is lit only while its app is *on screen* — occupying the slot
is not enough, so a backgrounded app's row is unlit, though its click still raises it — and a
project row only while the slot is *down*, for any view in it: the rule #639 gave the tab strip,
one level up. Both repaint off `_setModViewVisible()`, the one place the slot's visibility
changes. Picking a project — a rail press, ⌘↑/⌘↓, a project mod row pressed from another project,
`setActiveContext()` — leaves the slot through `ModManager.leaveForProject()`, the same way
leaving for a tab does (a `dismissOnLeave` view is torn down, anything else backgrounded), and
ends an excursion without going home. Following a tab into its project (`revealTabContext`) is
not a pick and leaves nothing; it runs inside every excursion.

**Quiet mode** takes the host's chrome away and leaves the app alone on screen — the tab strip
(which is also the toolbar) and the projects rail. The panels need no rule: they live in
`#content-row`, which the fullscreen slot already hides.

It belongs to the host, not to the app: an iframe cannot hide the tab strip that contains it,
and a control built in one would be stuck on hardcoded fallback colours (mod iframes receive no
theme variables). So it is built once against the view slot and every app gets it. The toggle
sits at the top-left **of the slot**, not in the strip beside the `←` button, because the strip
is exactly what it takes away — it has to survive that, or quiet mode is a state with no exit.

⌘\ toggles it. That binding exists twice on purpose: the host registers it for when chrome has
focus, and an app binds it inside its own page and calls `deepsteve.toggleQuiet()`, because a
host listener sits on the top document and never sees a keystroke made inside a mod iframe —
which is exactly the moment you want the chrome gone. ⌘P wins over quiet mode and leaves it, on
the standing rule that no affordance asking for the rail may become a dead key.

The state is per app id in `localStorage` (`deepsteve-app-quiet`), so it holds across reloads
and windows; it never reaches the server, so there is no `SETTINGS_SCHEMA` entry. It is
*derived* from the slot rather than bookkept, which is what makes an excursion free: while you
are out the slot is down and so is quiet mode — so the rail carrying your way home is back on
screen — and coming home re-derives it with nothing saved or restored in between.

**Excursions** are a navigation stack owned by the host. An app calls `visitSession()` instead
of `focusSession()`; the host hides the projects rail and filters the tab strip to the visited
session's project. ⌘← pops one frame, and the app's rail row ends the errand and takes you home;
an emptied stack restores the app, which was only *backgrounded* — its iframe stayed
loaded, so you come back to the state you left. (A non-app fullscreen mod may start an excursion
too, and there the `← <name>` button becomes a trail: `← Tower · deepsteve / issue-661`.)

While you are out, ⌘↑/⌘↓ move the app's own cursor and the *terminal* follows, so a queue of
twenty blocked agents can be walked without returning to the inbox. That walk **replaces** the
top frame rather than pushing, or "back" would cost one press per agent; drilling from a
visited session into another one *does* push. The app owns the queue and the host asks it to
move (`onExcursionCycle`), because only the app knows what resolved while you were away.

The stack lives in `sessionStorage`, so it survives a reload of the same window and does not
leak into a second one. That is a deliberate split from which app is *open*, which is a
browser-wide `localStorage` preference.

**Count badge** (#718). An app can put a red count on its rail row so you can tell something is
waiting without opening it. Inbox's is how many rows its list has, which is how many things
are waiting on you right now. Declare the route that answers it:

```json
"badge": { "url": "/api/inbox/count", "params": { "projects": "projects" } }
```

The host polls `url` for `{ "count": n }`: every 5s, every 30s while the window is hidden, and
immediately when you leave the app or come back to the window. The poll runs whether or not the
app is open, since the badge matters most while it is closed. Each `params` entry maps a query
key to one of the app's own stored settings. Arrays are joined with commas, booleans become
`1`/`0`, and empty values are left off. That is how a count is scoped the same way the app
scopes its list, so the badge and the list can't disagree. Because the route runs every 5s in
every window, keep it cheap. Inbox's reads a terminal screen only for a tab that is already
asking, and caches that read until the tab draws something new.
The badge sits on the icon square, the one part of a row the collapsed 48px rail keeps. It is
hidden at 0 and reads `99+` above 99. An auth rejection (401/403/429) stops the poll for the
rest of the page's life.

Right-clicking a badged row, or the Apps header, offers **Hide/Show *label* count**. The choice
is per app id in `localStorage` (`deepsteve-app-badge-hidden`), like quiet mode, and a hidden
badge is not polled. `validate-mods.js` rejects a `badge` on a non-app, a `url` that is not a
same-origin path, and `params` that are not string-to-string.

**Home.** One app can be your Home: a row of its own at the very top of the rail, above the
Apps header, with a drawn house for an icon. Declare it with `"home": true` beside
`"app": true`:

```json
{ "name": "Home", "app": true, "home": true, "entry": "index.html", "toolbar": { "label": "Home" } }
```

Deep Steve ships no Home app; this is only the slot, so what a home page shows is yours to
write. The row is the app's ordinary row moved: the same click, active state, badge and palette
entry, and it is left out of the Apps list so it appears once. Its label is the app's
`toolbar.label`, like any app; only the icon is fixed, because in the collapsed rail the icon is
all that is left. The first enabled app that claims Home (`getHomeApp()`, in manifest order)
gets the row. A second claimant is not refused; it stays under Apps. When Home is the only
app, there is no Apps header. `validate-mods.js` rejects a `home` that is not a boolean, and
`"home": true` without `"app": true`.

### Desktop apps

A **desktop app** is a mod with `"desktopApp"` in its manifest. It gets an icon on the app bar
along the bottom of a project's Desktop, and clicking that icon opens the mod's page beside the
session icons ([frontend.md](frontend.md#desktop-apps-publicjsdesktop-appsjs) has the bar and the
split). Like `app`, the field is additive: a panel mod stays a panel and also gets the icon.

- **The page is the mod's own entry with `?desktop=1`**, so it can tell where it is. Tasks draws
  itself as a legal pad there (yellow ruled paper, a red margin line, a black band) and keeps the
  dark look in its panel.
- **It is bridged as the mod itself**, so `getSettings()` and `updateSetting()` are the mod's own,
  but its subscriptions are filed under an owner of its own (`<id>#desktop`). It runs beside the
  same mod's panel, and each drops only what it subscribed: closing the app cannot deafen the
  panel, and the panel's reload cannot deafen the app. `forgetCallbacks()` takes that owner; a
  page's owner is otherwise its mod id.
- `ModManager.createDesktopAppFrame(id)` builds the page under the shared `MOD_SANDBOX`, and
  `releaseDesktopAppFrame(id)` takes it and its subscriptions down. A changed mod reloads an open
  app's page as it reloads the panel.

### How a mod is grouped (#673)

The Mods modal has one section per **kind**. Kind is derived once, server-side, by
`modKind()` in `mod-kind.js`, and served as a `kind` field on every `GET /api/mods` entry;
the client groups by that field and never re-derives it (a guard test enforces both halves).
The ladder, in order — the order is the substance:

| Test | Kind | Section |
|---|---|---|
| `type: "skill"` | `skill` | Skills — stamped by the server, never derived, so a skill can't file itself under Apps |
| no `entry` | `background` | Background — nothing to render, so nowhere else to put it |
| `app: true` | `app` | Apps |
| `tags` includes `"games"` | `game` | Games |
| `display: "panel"` | `panel` | Panels |
| `display: "tab"` | `tab` | Tabs |
| otherwise | `fullscreen` | Fullscreen |

`!entry` is checked before `app`/`display` only because it *can* be: `validate-mods.js`
already rejects `app: true`, `display: "panel"` and `display: "tab"` without an `entry`. It
is what gives the right answer for the one real ambiguity — a tools-only mod tagged `games`
is not a game you can play. `app` outranks `display` because it is a stronger statement about
what the thing is (#661), and `games` outranks `display` because Games is a kind, so a
panel-shaped game belongs there rather than swelling Panels.

`kind` sits **after** the manifest spread in the `/api/mods` push, for the same later-key-wins
reason `tools` does: a third-party mod arrives as a tarball whose `mod.json` we do not write,
and it must not be able to declare which section it appears in. A manifest that sets `kind` is
ignored.

**`kind` is a presentation grouping, not a behaviour predicate.** `getApps()`,
`getNewTabItems()` and every `display === 'panel'` branch keep reading the manifest fields
directly: they ask *how does this mount*, which is a different question from *which heading
does it live under*, and the two answers deliberately disagree for apps and for games.

A catalog mod that is not installed gets `kind: 'available'` from the **client**, not the
server: a `/api/mods/catalog` row is a remote `catalog.json` entry with no
`entry`/`display`/`tags` to read, so running the ladder over it would file every downloadable
mod under Background.

### Built-in Mods

| Mod | Display | Default | Description |
|---|---|---|---|
| **Action Required** | panel | on | Auto-cycle through tabs needing input |
| **Agent Chat** | panel | off | Shared message bus for agent-to-agent communication |
| **Connectome** | tools-only | off | Fruit fly circuits from the connectome as spiking neural networks, for pages to import — see [its README](../mods/connectome/README.md) |
| **Console** | panel | off | Browser console passthrough for Agents |
| **Fly TikTok** | app | off | A fly brain from the connectome watches your iPhone's TikTok feed over USB and swipes — see [its README](../mods/fly-tiktok/README.md) |
| **GitHub Webhooks** | tools-only | on | Issue sessions hear about new collaborator comments, and a project can pick up issues on its own — see [GitHub Webhooks](#github-webhooks) |
| **Go Karts** | fullscreen | off | 3D go-kart racing with your Claude sessions |
| **Notebook** | fullscreen | off | The active Claude tab as an engineering notebook, built from its transcript: a page per message, with Going to do, Doing and Analysis, its questions as cards, and a Next: box. Requires Inbox, whose routes answer dialogs and deliver messages |
| **Project Notes** | app | on | A notepad of plain-text notes filed by project, most recently edited first, with pinning and a Trash; stored in `~/.deepsteve/project-notes.json` |
| **Screenshots** | panel | off | Capture terminal screenshots as PNG |
| **Session Info** | tools-only | on | Sessions discover their own identity and tab name |
| **Tasks** | panel | on | Task list populated by Agent sessions, each linked back to its sessions — see [Tasks](#tasks). Also the first [desktop app](#desktop-apps): a legal pad beside a project's Desktop |
| **Tasks App** | app | off | The same tasks beside their terminals, drawn by a view agents can rewrite — see [Tasks app](#tasks-app) |
| **Tower** | fullscreen | off | Pixel art skyscraper view of sessions |
| **Village** | fullscreen | off | Walk a rainy town where every house is a project |
| **Inbox** | app | off | One inbox for every agent that needs you — see [Inbox](#inbox) |

This is a highlights list, not an inventory — it names neither every mod nor the tools each one
registers. Those are declared in the mod's `tools.js` and reported by `GET /api/mods`, which derives
the list at runtime (#644); the Mods modal is the live version of this table.

## Creating a Mod

### Directory Structure

```
mods/<name>/
  mod.json       # Manifest (required)
  index.html     # Entry point (required unless tools-only)
  tools.js       # MCP tools (optional)
```

### mod.json Reference

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Display name |
| `version` | string | yes | Semver version (e.g. `"0.3.0"`) |
| `minDeepsteveVersion` | string | no | Minimum compatible deepsteve version. Incompatible mods are shown but disabled. |
| `description` | string | no | Short description shown on the mod's row in the Mods modal |
| `enabledByDefault` | boolean | no | If `true`, mod is enabled on first visit without user action |
| `entry` | string | no | HTML entry point, defaults to `"index.html"`. Omit for tools-only mods. |
| `display` | string | no | `"panel"` for a docked panel, `"tab"` for a mod that opens as its own tab (`baby-browser`, `steveonardo`). Omit for fullscreen (default) or tools-only mods. |
| `app` | boolean | no | `true` marks a fullscreen mod as an **App** — a place you work from. Adds an Apps rail row and a palette entry, unlocks the excursion API and quiet mode, and **suppresses both tab-strip buttons** (the toolbar launcher and the `←` back button). Requires `entry`. See [Apps](#apps-661). |
| `home` | boolean | no | Apps only. `true` claims the **Home** row above the Apps header, with a house icon. The first enabled claimant wins. See [Apps](#apps-661). |
| `badge` | object | no | Apps only. `{ url, params? }`: a same-origin route answering `{ count }`, polled by the host to draw a red count on the app's rail row. `params` maps query keys to the app's setting keys. See [Apps](#apps-661). |
| `desktopApp` | object or `true` | no | `{ icon? }`: an icon on the app bar along the bottom of a project's Desktop, which opens the mod's page beside the session icons. `icon` is a file in the mod's folder; without one the bar draws a monogram. Requires `entry`. See [Desktop apps](#desktop-apps). |
| `panel.position` | string | no | `"right"` (only value currently supported) |
| `panel.defaultWidth` | number | no | Initial panel width in pixels |
| `panel.minWidth` | number | no | Minimum panel width when resizing |
| `toolbar.label` | string | no | Display label: the toolbar button (fullscreen mods), the panel tab (panel mods), or the Apps rail row and palette entry (apps, which have no tab-strip button) |
| `tags` | array | no | `["games"]` files the mod under the **Games** section of the Mods modal (see [How a mod is grouped](#how-a-mod-is-grouped-673)). Tags are searched too. |
| `experimental` | boolean | no | Shows an **Experimental** badge on the mod's row |
| `settings` | array | no | Per-mod settings (see below) |
| `settingsModule` | string | no | A `.js` file in the mod's folder exporting `render(container)`; the gear opens it instead of the generated form. See [Per-Mod Settings](#per-mod-settings). |

There is no `tools` field. A mod's MCP tools are declared only in `tools.js` — see
[MCP Tools](#mcp-tools-toolsjs). `validate-mods.js` fails a manifest that declares one. There
is no `kind` field either: it is derived (see
[How a mod is grouped](#how-a-mod-is-grouped-673)) and a manifest that sets one is ignored.

**Settings entries:**

```json
{
  "key": "allowMultiFloor",
  "type": "boolean",
  "label": "Allow multi-floor sessions",
  "description": "Allow one session to be assigned to multiple floors at once",
  "default": false
}
```

Supported types: `"boolean"` (rendered as a checkbox) and `"number"` (rendered as a number input).

### Example: Fullscreen Mod (Tower)

```json
{
  "name": "Tower",
  "version": "0.4.0",
  "minDeepsteveVersion": "0.3.0",
  "description": "Pixel art skyscraper view of your Agent sessions",
  "entry": "index.html",
  "toolbar": {
    "label": "Tower"
  },
  "settings": [
    {
      "key": "allowMultiFloor",
      "type": "boolean",
      "label": "Allow multi-floor sessions",
      "description": "Allow one session to be assigned to multiple floors at once",
      "default": false
    }
  ]
}
```

### Example: Panel Mod (Tasks)

```json
{
  "name": "Tasks",
  "version": "0.4.0",
  "minDeepsteveVersion": "0.3.0",
  "description": "Task list for you and your agents",
  "enabledByDefault": true,
  "entry": "index.html",
  "display": "panel",
  "panel": { "position": "right", "defaultWidth": 360, "minWidth": 200 },
  "toolbar": { "label": "Tasks" },
  "settings": [
    { "key": "panelPosition", "type": "boolean", "label": "Panel on left", "description": "Show panel on left side instead of right", "default": false }
  ]
}
```

### Example: Tools-Only Mod (Session Info)

```json
{
  "name": "Session Info",
  "version": "0.4.0",
  "minDeepsteveVersion": "0.3.0",
  "enabledByDefault": true,
  "description": "MCP tool for sessions to discover their own identity and tab name"
}
```

A tools-only mod is one with no `display` and no `entry`. The manifest says nothing about the tools
themselves — they live in `tools.js`.

## Bridge API (`deepsteve.*`)

Every mod iframe gets a `deepsteve` object injected on its `window` after load. This is the only interface between mods and the host application.

### `getDeepsteveVersion()`
Returns the deepsteve version string (e.g. `"0.3.0"`).

### `getSessions()`
Returns an array of session objects with the current state of all sessions:
`{id, name, cwd, waitingForInput, asking, type, kind}`. `kind` is `agent` or `terminal` for a
session (both have `type: 'terminal'`), or the tab's own type. `asking` is null, or `{kind, text, fp}`
while the session is showing a dialog ([sessions.md](sessions.md#asking)).

### `focusSession(id)`
Switches from the mod view to the terminal view and focuses the given session. The mod is only *backgrounded* — for a fullscreen mod a `←` back button returns to it, and for an [App](#apps-661) the Apps rail row does (it has no strip button).

### `onSessionsChanged(cb)`
Registers a callback that fires whenever sessions change. Fires immediately with current sessions. Returns an unsubscribe function.

```js
const unsub = deepsteve.onSessionsChanged(sessions => {
  console.log('Sessions:', sessions);
});
// Later: unsub();
```

### `createSession(cwd)`
Creates a new Claude Code session in the given working directory.

### `killSession(id)`
Kills the session with the given ID.

### `getSettings()`
Returns the mod's current settings object — stored values merged with defaults from `mod.json`.

### `onSettingsChanged(cb)`
Registers a callback that fires when the mod's settings change. Fires immediately with current settings. Returns an unsubscribe function.

### `onTasksChanged(cb)`
Registers a callback that fires when tasks change (via the Tasks mod's MCP tools or REST API). Fires immediately after fetching current tasks from `/api/tasks`. Returns an unsubscribe function.

### `onBrowserEvalRequest(cb)`
Registers a callback that fires when a `browser_eval` MCP tool call is received. The callback receives `{ requestId, code }`. Used by the Console mod to execute JS in the browser and POST results back. Returns an unsubscribe function.

### `onBrowserConsoleRequest(cb)`
Registers a callback for `browser_console` MCP tool calls. Receives `{ requestId, level, limit, search }`. Returns an unsubscribe function.

### `onScreenshotCaptureRequest(cb)`
Registers a callback for `screenshot_capture` MCP tool calls. Receives `{ requestId, selector }`. Returns an unsubscribe function.

### `openScheduledHistory()`
Opens the cross-project scheduled-run history page (#633). Like `showAutoCycleToast`, this is a host hook a single mod uses rather than a general capability — the Scheduled Tasks panel calls it from its header button. The page deliberately renders in the **top document**, not in the calling iframe, because mod iframes receive no theme variables; see [scheduled-tasks.md](scheduled-tasks.md).

### Excursions — for [Apps](#apps-661) only

These four are available to any mod, but only the page currently occupying the fullscreen view slot can start an excursion — a panel mod calling `visitSession()` would begin a trail back to a view that is not on screen, so the call is ignored. `focusSession()` above keeps its one-hop semantics untouched; excursions are strictly opt-in and no existing mod changes.

### `visitSession(id, opts?)`
Like `focusSession(id)`, but the host remembers where you came from. `opts` takes `label` and `reason` (shown in the excursion bar and returned in the stack), `replace: true` to overwrite the top frame instead of pushing — which is what a queue walk must use, or "back" costs one press per item — and `chrome`, currently `{ rail: 'hide' | 'keep' }`.

### `getExcursion()`
Returns `{ appId, depth, stack, chrome }`. `depth` is `0` and `stack` empty when there is no excursion.

### `onExcursionChanged(cb)`
Registers a callback that fires whenever the stack or the view changes, including when you come home. Fires immediately with the current state. Returns an unsubscribe function.

### `onExcursionCycle(cb)`
Registers the handler for ⌘↑/⌘↓ while out. The callback receives `{ delta: 1 | -1 }` and should move the app's own cursor and then call `visitSession(next, { replace: true })`. The app owns the queue because it is the only thing that knows what resolved while you were away. There is one view slot and therefore one handler; registering again replaces it. If no app registers one, ⌘↑/⌘↓ keep cycling projects rather than going dead.

### `endExcursion()`
Pops everything and returns to the app.

### Quiet mode — for [Apps](#apps-661) only

Both are ignored unless the caller is the page currently in the fullscreen slot. The host owns the state, renders the toggle and applies the chrome; these exist only so an app can bind ⌘\ *inside its own page*, because a host-registered shortcut listens on the top document and never sees a keystroke made in a mod iframe — which is exactly when you want the chrome gone. `mods/inbox/inbox.jsx` does this in the same keydown handler it already uses for its cursor keys.

### `toggleQuiet()`
Flips quiet mode for this app and persists it. Do **not** build a toggle in the iframe as well — the host's is always on screen, and one built in here would be stuck on hardcoded fallback colours.

### `isQuiet()`
Whether the chrome is currently down for this app. `false` for any mod that is not in the slot.

## MCP Tools (`tools.js`)

Mods can expose tools to Claude Code sessions via the MCP protocol. Tools are defined in a `tools.js` file using CommonJS exports.

**`tools.js` is the only place a mod's MCP tools are declared.** `mod.json` used to carry a parallel
array of `{ name, description }` objects, and it rotted the way a second copy always does: 48 names
declared across 15 manifests against 55 actually registered, with three of Agent Chat's tools,
Display Tabs' edit tool and three of Screenshots' four missing outright — plus short human-written
descriptions that no longer resembled the long model-facing ones. `GET /api/mods` now derives each
mod's `tools` array from the object that mod's `init()` returns, so the inventory is generated and
cannot go stale. The response also carries `mcpReady`, which is `false` for the brief window after
boot while the ESM-only MCP SDK is still being imported and the index is empty — that is what
separates "this mod registers no tools" from "nothing has been scanned yet". `validate-mods.js`
fails a manifest that declares `tools` (#644).

### `exports.init(context)`

Called once, when the mod's backend starts: at boot if the mod is on, or later in the boot's
life when it is switched on ([Backends](#backends)). A mod that is off is never required, so
nothing at a `tools.js`'s top level runs for it either. Returns an object mapping tool names to
definitions:

```js
function init(context) {
  const { broadcast } = context;

  return {
    my_tool: {
      description: 'What this tool does',
      schema: {
        param1: z.string().describe('Description of param1'),
        param2: z.number().optional().describe('Optional param'),
      },
      handler: async ({ param1, param2 }) => {
        // Do work...
        return {
          content: [{ type: 'text', text: 'Result message' }],
        };
      },
    },
  };
}
```

Each tool has:
- **`description`** — shown to Claude in the MCP tool listing, and the exact text `GET /api/mods` reports for this tool. Write it for the model, not as a UI caption.
- **`schema`** — Zod shape object defining input parameters
- **`handler`** — async function that receives validated params and returns an MCP content response

### `exports.registerRoutes(app, context)` (optional)

Register Express routes for browser-side communication (REST endpoints for the mod's iframe to call):

```js
function registerRoutes(app, context) {
  app.get('/api/my-mod/data', (req, res) => {
    res.json({ items: [] });
  });
}
```

### `exports.instructions` (optional)

A string telling agents when to reach for this mod's tools. `mcp-server.js` joins the
`instructions` of every started backend into the deepsteve MCP server's instructions, which
Claude Code puts in each agent's system prompt. That costs tokens on every turn of every session,
so keep it to a sentence or two. A mod that is off contributes nothing. The display-tab mod uses
it to send questions to decision tabs.

### Context Object

Both `init` and `registerRoutes` receive a context object:

| Field | Description |
|---|---|
| `broadcast` | `broadcast(msg)` — send a WebSocket message to all connected clients |
| `log` | `log(...args)` — write to the deepsteve log file |
| `app` | Express app instance |
| `shells` | Map of active shell instances |
| `wss` | WebSocket server instance |
| `MODS_DIR` | Absolute path to the `mods/` directory |
| `claudeLogins` | `{ list(), get(id), tokenFile(id) }` — the Claude logins (#748), read-only. `list`/`get` never carry a token; `tokenFile` is the path of the 0600 file holding one. Resolve a project's login from `getContexts()`' `claudeLoginId` (null = System) |
| `capabilities` | The capability registry (`capabilities.js`): `registerDetector`, `registerComponent`, `grid`, `reconcile`, `brief`, `stagger`. A mod adds detectors and shared components here. See [capabilities.md](capabilities.md) |
| `transcriptPath` | `transcriptPath(entry)` — where a session's `.jsonl` **would** be, or `null` if it has no `claudeSessionId`. It does not ask whether the agent keeps a transcript at all; a caller that cares must check `getAgentConfig(agentType).supportsSessionWatch` itself. Re-derive it every time — a fork rewrites the transcript id with no event (#670, #672) |

The table is the short list, not the whole object: `initMCP` (`server.js`) hands both
functions the daemon's full context — `deliverPromptWhenReady`, `sessionPaths`,
`getSavedSession`, `getAgentConfig`, `pathInside`, `settings`, `screenshots` and ~45 more.
Read the call site before re-implementing something.

### Browser-Bridge Pattern

Some tools need to execute code in the browser (e.g. evaluating JS, capturing screenshots). Since the server can't access the DOM directly, these tools use a broadcast-and-respond pattern:

1. MCP tool handler creates a `requestId` and a pending Promise
2. Handler broadcasts a request message to all WebSocket clients
3. The mod's iframe (registered via `onBrowserEvalRequest` etc.) receives the broadcast and executes the work
4. The iframe POSTs the result back to a REST endpoint (e.g. `/api/browser-console/result`)
5. The REST handler resolves the pending Promise, returning the result to Claude

```js
// In tools.js — handler broadcasts request, waits for browser response
handler: async ({ code }) => {
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      resolve({ content: [{ type: 'text', text: 'Error: Timed out.' }] });
    }, TIMEOUT_MS);

    pendingRequests.set(requestId, { resolve, timer });
    broadcast({ type: 'browser-eval-request', requestId, code });
  });
},

// In tools.js — registerRoutes receives browser response
function registerRoutes(app, context) {
  app.post('/api/browser-console/result', (req, res) => {
    const { requestId, result, error } = req.body;
    const pending = pendingRequests.get(requestId);
    if (!pending) return res.json({ accepted: false });

    pendingRequests.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve({
      content: [{ type: 'text', text: error ? `Error: ${error}` : result }],
    });
    res.json({ accepted: true });
  });
}
```

## Mod Lifecycle

### Iframe Sandboxing

Every mod iframe gets the same sandbox, declared once as `MOD_SANDBOX` in
`public/js/mod-manager.js` so the panel path and the fullscreen path cannot drift apart:

```
allow-scripts allow-same-origin allow-pointer-lock allow-popups allow-popups-to-escape-sandbox
```

Each token is there for a reason, and every one of them fails **silently** when removed —
nothing throws, the affordance just stops existing:

| Token | Without it |
|---|---|
| `allow-scripts` | the page does not run at all |
| `allow-same-origin` | no `window.deepsteve`; the bridge is injected across the boundary and needs it |
| `allow-pointer-lock` | `requestPointerLock()` throws SecurityError and a 3D mod's mouse-look camera never turns |
| `allow-popups` | a mod cannot link out at all — `<a target="_blank">` and `window.open()` are both refused, with no console error |
| `allow-popups-to-escape-sandbox` | the popup *opens* but inherits this sandbox, so it has no `allow-top-navigation`: the linked page appears and then every link on it does nothing |

The last two ship together or the pop-out is worse than absent. `test/unit/mod-sandbox.test.js`
pins all five with those reasons in the failure messages.

**This attribute is not what isolates a mod, and nothing should be written as though it were.**
`allow-same-origin` gives every mod iframe full same-origin reach into the host document — that
is the design (mods, display tabs and project mods are same-origin and trusted), and it is why
`allow-popups-to-escape-sandbox` grants a mod no authority it did not already have.

**Pages from the internet are the exception (#731).** Baby Browser is a trusted mod, but the page
inside it is not: `/api/proxy` serves remote HTML from *our* origin, so `proxy.js` stamps every
response with `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups`. That puts
the document in an opaque origin however it is loaded, Baby Browser's inner iframe (itself
sandboxed without `allow-same-origin`) or top-level through `open_browser_tab`. Its requests send
`Origin: null` and no `SameSite=Strict` cookie, and `top`, `localStorage` and service workers
throw. Upstream headers pass through an allowlist (`FORWARDED_HEADERS`), never a denylist,
because `Set-Cookie`, `Clear-Site-Data` and `Service-Worker-Allowed` all act on our origin.

Since the parent cannot touch an opaque frame, the proxy injects a bridge script first in
`<head>`. It talks to the parent by `postMessage`, tagged `deepsteve-proxy`:

| Message | Direction | Meaning |
|---|---|---|
| `{ kind: 'read', id }` | parent → page | asks for the page text (`baby_browser_read`) |
| `{ kind: 'read-result', id, title, text }` | page → parent | the answer; no answer within 5s means a non-HTML page or one that left the proxy |
| `{ kind: 'navigate', url }` | page → parent | a plain left-click on a link or a GET form submit; the parent navigates the frame and keeps history |

The parent accepts a message only when `event.source === frame.contentWindow`. The page controls
what it says, so a forged message can only lie about the page itself. Links are not rewritten
server-side: the injected `<base>` resolves a root-relative `/api/proxy?url=…` against the remote
origin, so a rewritten link never reached us.

**On a Node with a hole that remote bytes can reach, the proxy is off (#745).** The proxy is the
one route that hands arbitrary internet responses, and every redirect hop, to Node's own
decoders. So while an advisory marked `blocksProxy` in `node-advisories.js` applies to the running
Node, every `/api/proxy` request gets a 503 before anything is fetched. A navigation
(`Accept: text/html`) gets a page saying why, with the bridge, so `baby_browser_read` hands the
explanation to an agent. Anything else, such as a display tab's `fetch()`, gets JSON
`{ error, advisories }`. Upgrading Node and restarting the daemon turns the proxy back on. See
[platform.md](platform.md#which-nodejs-runs-the-daemon-745).

**Where a proxied page can make the daemon go (#746).** The page writes its own `navigate`
messages, so it picks the next URL the daemon fetches, from the daemon's host. `/api/proxy`
therefore decides where a fetch may go by who chose the URL:

| Request | Chosen by | May reach |
|---|---|---|
| `/api/proxy?url=…&by=user` | the user (Baby Browser's address bar or Go, a restored tab, back/forward/refresh of such an entry) or an agent (`baby_browser_navigate`, a display tab's own code) | any address |
| `/api/proxy?url=…` | anyone else, a page's `navigate` included | public addresses only |

- A page's `navigate` is sent bare, with one exception so a local dev server's own links work: a
  same-origin link on a `by=user` page inherits `by=user` when that page's host is one DNS cannot
  rebind (an IP literal, `localhost`, `*.localhost`, `.local`, `.test`, `.internal`, `.home.arpa`,
  or a single label). A public hostname the user typed does not lend its trust to its links. The
  rule lives in `mods/baby-browser/nav-trust.js`.
- Whoever started it, a redirect chain that has connected to a public address never steps back to
  a non-public one. A public site's 302 to `localhost` is refused; open that URL from the address
  bar instead.
- "Public" is `proxy-address.js`'s allowlist: IPv4 outside the IANA special-purpose registry, IPv6
  inside `2000::/3` minus its special blocks, with IPv4-mapped and well-known NAT64 addresses judged
  by the IPv4 address they carry, and anything non-canonical refused. It is checked on the address
  the socket dials, inside its own DNS lookup, on every redirect hop, so DNS rebinding cannot pass
  the check and then connect elsewhere.
- Baby Browser takes a page's `navigate` from a token bucket (a burst of 3, then one a second) and
  drops the excess, and the proxy abandons an upstream fetch once the browser stops waiting for it.
- Every fetch has a 30s deadline over the whole chain and a 20 MiB cap on decoded body bytes, so a
  gzip bomb hits it too. Either answers 502 with `limit: "time"` or `"size"`; more than 10 redirects
  is `limit: "redirects"`. A refusal is a 403 with `refused: { url, address, class }`. The Fetch
  standard's bad ports (25, 6667, …) stay blocked, as they were when the proxy used `fetch()`.

### Panel Mods

Panel mod iframes are created when the mod is enabled and stay alive for the duration of the session. When you switch between panel tabs, iframes are shown/hidden via `display: none` — they are not destroyed. This is important because MCP tools registered by panel mods (e.g. `browser_eval`) need the iframe to be alive to handle requests.

### Fullscreen Mods

Fullscreen mod iframes are created when shown and destroyed when hidden. If you switch to a different fullscreen mod, the previous one's iframe is destroyed first. Session and settings callbacks registered by a fullscreen mod are cleaned up on hide. An [App](#apps-661) is the exception: its iframe is parked, not destroyed, and keeps its callbacks.

### Hot Reload

The server watches mod directories with `fs.watch()`. When files change, it broadcasts a `mod-changed` message. Active iframes reload with a cache-busting query parameter. Stale bridge API callbacks are cleaned up before the iframe reloads.

### Version Compatibility

If a mod declares `minDeepsteveVersion`, the server compares it against its own version using semver. Incompatible mods appear in the Mods modal but are disabled (checkbox grayed out) with a "Requires deepsteve vX.Y.Z+" warning.

## State & Storage

Mod state is stored in localStorage with the following keys:

| Key | Description |
|---|---|
| `deepsteve-enabled-mods` | JSON set of enabled mod IDs: this browser's copy of the daemon's `enabledMods`, which wins ([Backends](#backends)) |
| `deepsteve-active-mod-view` | ID of the currently shown fullscreen mod |
| `deepsteve-panel-visible` | Whether the panel is visible (`"true"` / `"false"`) |
| `deepsteve-active-panel` | ID of the active panel tab |
| `deepsteve-panel-width` | Panel width in pixels (persisted across resizes) |
| `deepsteve-mod-settings-<modId>` | Per-mod settings object (one key per mod) |
| `deepsteve-app-quiet` | JSON array of the app IDs you sit in with the chrome gone (#662) |

Panel mods are auto-enabled on first visit (when no mod preferences have been saved yet). The
daemon's `enabledMods` and `modBackendsOn` settings are the server half; see
[Backends](#backends).

## Tasks

**A task is pending, then in-progress while a session is working on it, then done.** In-progress is
read off the sessions as the list goes out (`statusOf()`), from the task each one says it is on
(`entry.tasks`, below), and is not stored. So a session that closes puts its tasks back to pending,
and reopening it picks them up again; a session waiting to be resumed
after a restart still counts. Only `done` is stored, and an `in-progress` somebody set by hand
with no session on the task, which is dropped when a session takes it. Setting `pending` outright
takes every session off the task.

**Who starts a task:**

- **An agent, by itself**, with `work_on_task`. `list_tasks` ends with how to take one. An agent
  that sets `in-progress` through `update_task` takes the task too, unless another session has it.
- **Start**, on each open task in the panel and on the pad: `POST /api/tasks/:id/work` with
  the tab in front. The task is typed into that agent with `deliverPromptWhenReady`'s
  `midTurn` + `afterTurn`, so it waits for the turn to end and a half-typed draft is stashed and
  put back. Until it is typed the session is attached and marked `queued` (in memory, on the shell
  entry), and finishing, deleting or detaching the task cancels it. The route is `personOnly`,
  because it types into any tab, and it refuses a plain terminal, where the text would run as
  commands. The bridge's `getSessions()` rows carry `kind`, which is how the panel knows.
- **New Chat**: `POST /api/tasks/:id/start`, which spawns the default agent in the task's project
  with the task as its prompt. A task with no project asks which one rather than guess. The panel
  sends `background: true`, so the tab opens without taking the user out of the list; the
  full-screen app does not, because it shows the terminal it started.

**The panel shows who has a task** (`mods/tasks/tasks.jsx`; an agent "has" a task while one of the
task's sessions is `working` or `queued`):

- Start and New Chat are the two halves of one button (`.split` in `index.html`), drawn only on the
  selected task, directly under its title. A click selects, and so do up and down. A second click, a
  click on empty space or Escape unselects. Left and right move between the halves, neither of which
  starts out lit, and Enter presses the lit one. The keys need the panel to have the focus, which a
  click in it gives.
- A task an agent has is greyed out in place, under a badge that goes to that agent's tab. It has no
  Start or New Chat. Selected, it has **Free this task**, which sets it to pending: off its agent, for
  one that dropped it without saying so. It asks first, in the row (a mod's iframe has no
  `window.confirm`). The agent is not stopped. The list is in the server's order whatever a task's status, so an agent taking
  one never moves it.
- An agent can have several. The ones it was given and has not started say "Agent starts this next",
  then "Waiting for agent", by `order`, which `describeSession()` sends with `working` and `queued`.
- The open tab's own tasks are also drawn above the list, outside its scroller, whatever the filters:
  the ones it is working on, then the waiting ones in order.
- The filters are open, no agent, has agent and done. Open is the middle two together. They go by
  the agents, not the stored status, so an `in-progress` set by hand is under "no agent".

Both prompts end by asking for `complete_task`. Tests: `test/unit/tasks-sessions.test.js`,
`tasks-app.test.js`, and the `afterTurn` cases in `prompt-delivery.test.js`.

**A task links to the sessions that worked on it, live or closed (#719).**

- The session that calls `add_task` is attached automatically, by its shell id (`callerShellId`).
  That id survives a close and a reopen.
- Each task's `+ session` picker lists every session from `GET /api/shells`, live ones first. It
  attaches or detaches them.
- The badge row and the picker both collapse past 10.
- Tasks store only `sessions: [{ id, name }]` in `tasks.json`. Whether each session is live,
  closed, saved or gone is read from the daemon as `GET /api/tasks` and the `tasks` broadcast go
  out, and it is never written back.
- A session closing re-sends the list (`sessionLog`'s `tombstoned`, from `tombstoneSession()`), so its
  task is free at once. One reopening does not, so the panel re-reads it every minute and shortly
  after its own tabs change.

**A session can say which tasks it is working on (`work_on_task`).** That is the other direction,
and it is kept on the **session**, not the task: `entry.tasks = [{ id, title }]` on the shell entry,
next to its id, which `state.json` carries through a restart, a close and a restore
(`restoreTaskRefs()` in `server.js`). So they are part of the session's own Deep Steve context. A
record from before a session could have several has one, in `task`; `heldTasks()` reads both.

- **Writers.** `work_on_task({ id })` from the session itself (it names only its caller; each call
  adds one, and `id: null` gives them all back), `update_task` to in-progress, and the user's Start
  and New Chat. Each also attaches the session to the task, which is what puts it in progress.
  `update_task` to pending takes one off. `complete_task` leaves the reference alone until the
  session takes another task, so a finished session still says what it finished.
- **Only the id is the reference.** `sessionTasks(entry)` (every open one) and `sessionTask(entry)`
  (the one to show where there is room for one: the open task taken last, with `more`, how many
  others) read the task's title, status and description as they go out, the way a task reads its sessions' state; the stored title is shown
  only once the task has been deleted (status `"deleted"`).
- **Readers.** `get_session_info` returns `task` and `tasks` (with descriptions), each
  `list_sessions` row `{ id, title, status, more }`, and `list_tasks` marks the session "working on it". All three go
  through `sessionFacts()` in `mods/project-mods/tools.js`, which the cards route shares, so
  overview mode (⌘O) gets the task with each tile's one-liner and draws it as a chip ahead of it
  (`paintLabel()` in `overview-mode.js`; ✓ when done, nothing once deleted).
- **Live updates.** Every change to the task list ends in `broadcastTasks()`, which also sends
  `{ type: 'session-tasks', tasks: { [sessionId]: task | null } }` on both channels for every live
  session that has a task (and `null` for one just taken off), so a rename, a status change or a
  `work_on_task` repaints the tiles without a refetch.
- Tests: the `work_on_task` cases in `test/unit/tasks-sessions.test.js`, the start case in
  `tasks-app.test.js`, the task cases in `list-sessions.test.js`, `one-liners.test.js` and
  `overview-mode.test.js`.

**This project.** The header's toggle (the `projectOnly` mod setting, per browser, on by default)
keeps only the tasks whose derived `project` (see [Tasks app](#tasks-app)) is the one selected in
the rail, followed through `onActiveContextChanged`. A task with no session in any project has no
project and is hidden while it is on. With **All** selected in the rail there is nothing to narrow
to, so every task shows.

**`list_tasks` is scoped the same way (#729).** With no arguments an agent gets the *open* tasks
(`pending` + `in-progress`) of its own project. Its project is `projectForCwd()` of the caller's
cwd, the same derivation as a task's `project`, so a worktree session lands on its parent project
and the list is what **This project** would show. A task with no project is left out, and a footer
counts whatever the scope hid. `scope: "all"` and `status: "done" | "all"` widen the list. A
caller in no registered project, or one that is not a session at all, gets the unscoped list with a
line saying so. Tests: `test/unit/tasks-list-scope.test.js`.

**Clicking a badge**

- **Live session:** focuses its tab.
- **Closed session:** shows its history, read from core `GET /api/shells/:id/transcript` and
  filtered to prompts and final answers, with a **Reopen** button.
- **How the tab is reached:** `POST /api/tasks/:id/sessions/:sessionId/open` pushes the same two
  `open-session` messages Inbox's Discuss does. `repair+focus` goes to the window that has a live
  tab. `restore` goes to the clicking window, which runs `--resume` with the same shell id.
  Live or closed is decided at click time.
- **Refusals:** the route refuses a session its task does not reference.

**Retention is not exempted.**

- A referenced tombstone ages out with every other one under `closedSessionRetentionDays`.
- Its badge then reads `<name> · gone`, using the name stored at attach time.
- Keeping the tombstone longer would not keep the conversation: Claude Code deletes its own
  transcripts after about 30 days, and a restore with no transcript starts a fresh agent.

## Tasks app

`mods/tasks-app` is an [App](#apps-661) over the Tasks mod's store. It has no store of its own.
The left side is a **view** that draws the tasks. The right side shows the selected task and its
terminal.

**The shell and the view are split on purpose.** The shell (`app.js`) owns selection, the terminal
pane and getting to a session. The view owns only the drawing. That is what lets an agent rewrite
a view freely: a broken view cannot lose a task or strand a session.

- **Views are HTML files.** Built-ins ship in `mods/tasks-app/views/` (`board`, `orbit`). Custom
  ones live in `<stateDir>/tasks-app/views/`, and a custom file with a built-in's name shadows it.
  `views/README.md` is the contract a view is written against: the `taskApp` API, the key
  rules, and the colours.
- **Edit view** copies a built-in into the custom directory, then starts the default agent there
  with a prompt pointing at the file and the README. The shell polls view mtimes every 2s and
  reloads on a save, so the user watches each edit land. **Reset** deletes the custom copy.
- **The terminal pane** polls `GET /api/tasks/:id/sessions/:sessionId/screen` (plain text, via
  `linesSync`). Opening goes through #719's open route. A live tab in this window is an
  [excursion](#excursions--for-apps-only), so ⌘↑/⌘↓ walk the view's order (`taskApp.setOrder`).
- **New Chat** is `POST /api/tasks/:id/start`, the panel's own button. It spawns the default agent
  server-side, because the bridge's `createSession` cannot return the id the task needs, gives it
  the task as its prompt, and attaches it. It refuses any cwd that is not a registered project's
  directory.
- A task's `project` is derived as the list goes out, from the first session whose cwd sits inside
  a project directory. It is never stored.
- The rail badge is `GET /api/tasks/count`, the tasks that are not done.
- The mod iframe has no `allow-forms` or `allow-modals`. A `<form>` there never fires `submit`,
  and `confirm()` does nothing, so the composer is a plain `div` and Reset asks by relabelling
  itself.

## Inbox

One fullscreen list of **what is waiting on you right now**, and nothing else. A row exists only
while something is blocked on you, and it goes the moment that stops being true. Two things
qualify: a tab that is **asking** (sitting on a Claude Code permission, AskUserQuestion or plan
dialog, with the question and options parsed and rendered inline), and an open **question or
result** an agent posted with `inbox_ask` or `share_result` while its session is still alive.
Briefings, finished or working tabs, merges that did not land, and anything whose session has
closed are not on it, and the App bar's badge is the length of the same list
(`inboxRows()` in `tools.js` builds both). A scheduled run's report goes to its task's run
history instead ([scheduled-tasks.md](scheduled-tasks.md)). You answer from the inbox instead of
switching to the tab, and since #669 a finished issue has to be approved here before
`issue_complete` will say "merge". Approving is a transaction, though, and the reaction to a
result is usually a question — so since #670 a third column turns any item with a session
behind it into a conversation. See [The chat pane](#the-chat-pane-670).

Everything lives in `mods/inbox/`. There is no new bridge hook:
`registerRoutes(app, context)` already hands every mod the full `initMCP` context, and the panel
polls its own routes. (The [Backlog](#the-backlog-671) added one host change — two popup flags on
`MOD_SANDBOX` — but that is the shared iframe sandbox, made once for every mod, not an Inbox
hook. The [workflow stages](#the-workflow-stages-668) added a real one, the
[merge gate](#results-and-the-merge-gate-669) three more, and the
[chat pane](#the-chat-pane-670) a fourth — `transcriptPath`, which is server.js's own helper,
shared with #672, put into the mod context.)

**Inbox is the first [App](#apps-661).** Going to look at an agent is a `visitSession()`, not
a `focusSession()`, so ⌘← brings you back; and its `onExcursionCycle` handler moves the *same*
cursor the bare ↑/↓ keys move, so ⌘↑/⌘↓ walk the queue from inside a terminal. That walk steps
past any item with no tab in this window — `getSessions()` is window-scoped, so a scheduled run
is a legitimate inbox row with nothing to visit, and stopping on one would end the walk at the
first unattended agent.

**Blocked items are derived, never stored.** They are computed per request from `ctx.shells`, so
they exist exactly as long as the dialog does — nothing to reconcile, no tombstone, and no stale
row when a dialog resolves itself in its own terminal. Questions, results and briefings are stored
at `stateDir()/inbox.json`, and a stored item is listed only while `inbox.isListed()` holds: open,
a question or a result, and its session alive. Leaving the list closes nothing. A question whose
session has gone stays open in the store, so its decision link still answers it and
`inbox_answers` still reads it, and `all=1` lists the whole store as an archive.

**Membership is the daemon's `asking` signal, not `waitingForInput`.** `waitingForInput` is true
for a session sitting at an empty composer just as much as for one showing a modal, so a tab is a
row only while `entry.waitingForInput && entry.asking` — the signal that puts the `?` on the tab
([sessions.md](sessions.md#asking)), read with the same `dialog-parse.js` detector. The Inbox and
the tab strip therefore cannot disagree about who is asking. The dialog itself is then read off the
screen, cached on `outputSeq`, because the row renders and answers it. The listing reads `entry.terminalScreen.linesSync(n)` and never
`readTerminalScreen`, which would replay the whole scrollback into a fresh emulator and `await`
a parse queue one chatty session can defer indefinitely.

**The option run is walked upward from the footer, and steps over one rule.** Claude Code draws a
divider above its escape hatches ("Type something.", "Chat about this") on every multi-option
AskUserQuestion, and treating that as the end of the run made the majority of them unreadable
(#664). Stepping over it is safe because it decides nothing: contiguity — `n !== expected` — still
decides, and every row past the divider goes through the same budgets as any other. A second rule
means box borders rather than a divider, and the run stops.

### The workflow stages (#668)

Nothing about the inbox makes an agent *use* it. The workflow stages are four numbered lines
appended to every GitHub-issue prompt — orient with a `inbox_brief` before writing code, take a
decision you cannot make alone to `inbox_ask` rather than assuming, post a surprise the moment
you find it, and justify the result before merging — so a finished issue can be judged from the
inbox instead of by opening its tab.

They live in `issue-prompt.js` and are appended by `renderIssuePrompt()`, so this is the one part
of Inbox that **is** a host edit. **The toggle is `issueStagesEnabled`, a `SETTINGS_SCHEMA`
entry, not an Inbox mod setting** — a mod's own settings are per-browser `localStorage`
(`public/js/mod-manager.js`) and never reach the server, and this decision is made server-side at
spawn time, which is the same reason `scheduledTasksEnabled`, `projectModsEnabled` and
`metaControlsEnabled` exist. Default **off**. The mechanism — the single reader, the three call
sites, the `stages=<on|off>` field on the `[issue] #N:` line — is in
[sessions.md](sessions.md); what matters here is the coupling in the other direction: the stage
text **names Inbox's tools**, so renaming one breaks a prompt that lives outside this mod. A
unit test in `test/unit/issue-prompt.test.js` fails if the stages name a tool no mod registers.

Turning it on is a decision about two mods' worth of state, because Inbox the *app* is off by
default per browser while its MCP tools register server-side regardless: stages on with the app
never enabled means agents posting into an inbox nobody is reading. The two briefings the stages
ask for are never listed at all, since the Inbox shows only what is waiting on you; they are kept
in the store, and `inbox_brief` tells the agent to say anything you need to see in its own tab.

### How an item leaves the inbox

Every row is an obligation, so nothing is dropped silently — but a row nobody will ever act on is
its own failure, and before #663 the inbox had no way to shed one. On top of the table below, every
stored item leaves the **list** the moment its session is gone (`isListed`); the table is about
when it leaves the **store's open set**.

| Kind | Leaves when |
|---|---|
| Question (`inbox_ask`) | answered, archived with `e`, **superseded** (below), or its session has been absent from `ctx.shells` for `EXPIRY_GRACE_MS` (5 min). A **durable** question (`durable_days`, #705) skips that sweep: it leaves when answered, archived, superseded, or when `durableUntil` passes (`expired`). See [links.md](links.md) |
| Briefing (`inbox_brief`) | never listed. Its session going sweeps it like a question |
| Result (`share_result`) | approved, returned for changes, or archived with `e`. **Never by the dead-session sweep** — see below |
| Blocked (derived) | the dialog resolves, the session goes, or **`e` mutes it** |

The dead-session sweep is two-phase and never eager: the first pass only stamps `missingSince`,
and a session that comes back inside the grace clears it. `ctx.shells` is briefly *empty* during
the daemon's own boot, before sessions are restored, so an eager sweep would dismiss the whole
inbox on every restart. `BOOT_GRACE_MS` in `tools.js` skips the sweep entirely until either a
session shows up or a minute has passed.

### Superseded questions (#710)

A stored question is dismissed with reason `superseded`, and `supersededBy: { rule, at }`, once the
daemon can see that something replaced it. That judgement is made from facts the daemon holds.
It never depends on the asking agent, which may have been killed or closed by then.

**Rule 1 (`tab-reply`): a person sent the asking session something after `createdAt`.**

*What sets the stamp.* The signal is `lastHumanInputAt` on the session entry. `serializeShellEntry`
persists it, so it survives a restart and is carried onto the closed record. Two things set it:
- **A line submitted in the tab.** server.js calls observers registered with
  `ctx.registerSubmitKeyObserver(name, fn)` when a WebSocket payload carries Enter
  (`hasSubmitKey()` in `terminal-input.js`). The call comes after the terminal-report and
  `inputBlocked` drops and before the PTY write. The observer gets the session, never the bytes.
  Inbox ignores that Enter if its dialog detector (`scrapeFor().detected`) shows a permission
  or AskUserQuestion dialog, because that Enter answers the dialog.
- **An Inbox chat-pane or idle-row prompt.** It is stamped with the time it was sent, from its
  `onDeliver`, so a prompt dropped before delivery replaces nothing.

*What does not count.* Scheduled-task prompts, `initialPrompt`/`issue` messages, `meta_type`, and
Inbox's own dialog key presses never reach either path. Neither does answering a stored question
from the inbox or its link: that goes through `answerStored()`, which knows which item it closed.

*When it is checked.* A stamp is written, and settled at once, only while the session has an open
question older than it. Typing in an ordinary tab costs one inbox scan and no state write.

*Known limits.*
- An Enter on an empty composer counts.
- `dialog-parse.js` knows Claude Code's dialogs only, so a Codex approval prompt answered with
  Enter reads as a reply.
- A fork has its own session id and never supersedes its parent's questions.
- The stamp is lost by `?forget=1`, closed-session retention and a recents restore. That matters
  only if nothing settled the question first.

**Rule 2 (`later-run`): a later run of the same scheduled task succeeded.**
- The run has to have **started** after the asking run, and ended `succeeded`.
- The asking run's start is captured at ask time as `scheduledRunStartedAt`. It is read from
  `taskSnapshot()`, which scheduled-tasks exports for this.
- A failed, timed-out, queued or running run supersedes nothing.
- Neither does a one-time, disabled or deleted task: its `then` may still be wanted.

**Every reader computes it.** `inbox.supersession()` runs the way `isExpired` does, so the verdict
is right on a machine where no panel has polled.
- These readers also record it through `settleSuperseded()`: the list route, `answerStored`,
  `inbox_check`, `inbox_answers` and `inbox_ask`. The list route runs it before the
  dead-session sweep and without the boot gate.
- The decision link's GET only computes. A recorded verdict is final, because its facts are not:
  a task keeps 20 runs, and closed records are pruned.

**What a superseded question does.**
- It leaves the inbox. `all=1` carries a `closedNote`.
- Its answer endpoint returns 409 `superseded` with a `hint`. No `then` ever runs.
- `inbox_check` says why. `inbox_answers` never listed it, because it lists only answered
  questions.
- A `wait_seconds` hold on it is released at once.
- Results and briefings are never superseded.

**`e` on a blocked row is a mute, not a dismissal.** Nothing is written, no tombstone is minted,
and the dialog is left exactly as it stands — Escape *is* a decision and Inbox still never makes
it for you. The mute is keyed on `dialogParse.dialogFingerprint()`, the dialog itself rather than
the session: the row stays gone while that question is on screen and returns unprompted the moment
the tab asks a different one. That is the whole moved-on rule — a tab that moves on either paints a
different dialog or none, and both stop the mute applying. It lives in memory and dies with the
daemon, for the reason the `wait_seconds` holds do: losing one costs a row you already read coming
back once, and persisting one costs a second store to reconcile against sessions that are gone.

The fingerprint is the whole dialog block, not the parsed question, because `parseDialog()` returns
`null` on any dialog whose option run it cannot walk — a run truncated by the read window, a single
option on screen, a rule the run does not continue across. Those all share one empty fingerprint, so
hashing the question alone would let a single dismissal silence every unreadable dialog on the
machine, and give each of them one inherited age. The cursor glyph is stripped, so arrowing between
options is navigation rather than a new question.

A blocked row carries the `fingerprint` it was drawn with, and the panel echoes it back as
`expect` — the same confirmed-not-assumed check `sendChoice` makes before pressing a button. A
dialog can be replaced between the poll and the click, and muting whatever is on screen *now*
would silence a question nobody has seen; a mismatch is a `409 dialog-changed` and the row
redraws.

Only `POST /api/inbox/items/blocked:<id>/dismiss` writes a mute, and no MCP tool calls it. **An
agent must never be able to silence a human's inbox** — same line as the meta-controls reasoning
below.

### Results, and the merge gate (#669)

A **result** is the writeup an agent posts to justify its work *before* it is allowed to
merge — `share_result({ summary, before?, after?, images?, caveats? })`. The point is not
ceremony: the context needed to judge a change is built by the agent at the moment it
still has it, instead of being reconstructed by a human hours later from a diff.

**A result is a question with a fixed two-option set.** That is the whole implementation.
`applyAnswer`, the waits registry, the answer-to-PTY path and the panel's 1-9 bindings
all work on it unchanged, and the two options — **Approve** / **Request changes** — are
*minted* in `inbox.js` and any `options` the caller passed is discarded. That matters
because the gate unlocks on `optionIndex === APPROVE_INDEX` and on nothing else: an agent
that could add or reorder an option could write the button it needs clicked.

The gate is two fields on the shell entry, stamped the way the issue picker stamps
`autopilot` and read by `issue_complete` at completion time:

| Field | Written by | Effect |
|---|---|---|
| `resultItemId` | `share_result` — the **agent's own** call | *Refuses* the merge: "you shared #N, it is awaiting review" |
| `resultApprovedAt` | `answerStored`, from the panel | Permits it: `issue_complete` answers as it always did |

The asymmetry is the security property. An agent can only ever move itself from "share
one" to "waiting"; the field that permits a merge is written on exactly one line, reached
only from a human pressing a key in the panel. Both are carried by `serializeShellEntry()`
and the restore path, so a `./restart.sh` between Approve and `issue_complete` does not
silently send the agent back to the start.

The gate rides on **[`issueStagesEnabled`](#the-workflow-stages-668)**, the same setting the
stage text does, rather than a second toggle of its own. Stage 4 is what tells an agent
`share_result` exists at all, so a gate that could be on while the stages were off would refuse a
merge for a tool the session was never told about. With it off — the default — neither field is
consulted and `issue_complete` answers byte-identically to before the feature existed.

Since #717 that setting is the global level of the issue pipeline's `review` stage, and the gate
is `issueReviewEnabled(entry)`. That function combines the setting, the session's project level
(both read live) and the repo's committed `.deepsteve/pipeline.json` as it was snapshotted at
spawn. A repo file can turn the gate on but never off.

**Request changes clears both stamps**, so the agent is back to "share a result first":
the result it shared no longer stands. **Archiving an open result clears them too** — the
session would otherwise sit on "awaiting review" for a review that was thrown away, which
is the one state `issue_complete` has no way out of. Text with no option picked is read as
a request for changes and never as an approval; the ambiguous case must not be the one
that unlocks a merge.

**Nothing arms the auto-close before approval.** `merge_worktree` is still the only site
that calls `armSessionAutoClose`, so a session parked on a result is safe — but any future
"close it when it looks done" sweep would collect exactly the sessions waiting to be read.

#### Two rules the store enforces for results

**A result outlives its session in the store, so it is exempt from `sweepDeadSessions`.** The
sweep dismisses open items whose session has been gone for five minutes; a result is the record
of what a change did and why, and it is never closed that way. Results are not even stamped with
`missingSince`, so one cannot age into the dismissal branch later. It does leave the Inbox
**list** when its session goes, like every stored item: nothing is waiting on an approval once
the agent that would act on it has closed. It stays readable with `all=1`, and an open one there
reports `pendingPath: 'gone'`. Answering it still records the decision, writes to no PTY, and
returns a note saying the agent was not told.

**Results have their own retention bucket.** `RETENTION_CAP` keeps 200 closed items;
`RESULT_RETENTION_CAP` keeps 200 closed *results* separately. One shared cap would let a
chatty week of `inbox_brief` quietly delete the writeup for the change that broke
production. It is a second bucket rather than an exemption, so the file is still bounded.

#### Images are copied, not referenced

`images` takes screenshot ids and paths, and `mods/inbox/images.js` **copies the bytes**
into `stateDir()/inbox-images/` at share time, storing only `<itemId>-<n>.png` on the
item. Two independent reasons:

- `inbox.json` is read whole on every poll of `/api/inbox/items`, so base64 in there
  is fatal to the panel's 2-second refresh — not merely wasteful.
- A screenshot id rots. The screenshots subsystem deletes anything older than seven days,
  so a durable record that only *references* one loses its evidence in a week.

Copying also collapses the security question. `GET /api/inbox/images/:file` accepts only
names this module produces and reads out of one directory; every decision about where the
bytes came from was made once, at ingest, where a refusal can be explained to the agent
that caused it. A path ref must **realpath** into the calling session's repo root or cwd,
and that ordering is load-bearing: `ctx.pathInside` is a pure string prefix test with no
canonicalization, so `<repo>/../../../etc/passwd` and a symlink out of the repo both
satisfy it happily until the path is resolved first. `.svg` is refused along with every
non-image type — it is a script-bearing document, and these render in a same-origin
iframe. `sweepOrphans()` runs on each share and deletes any file no live item names, which
is what bounds the store when retention evicts an old result.

### The chat pane (#670)

Approve and reject are a transaction. The actual reaction to a piece of work is usually neither —
it is *"why did you do it this way?"* — so a third column, **list | detail | chat**, makes it a
conversation with the agent that did the work. It is bound to a **session**, not to an item: two
rows from the same agent are one thread, and the cursor moving between them must not tear it down.
`c` toggles it, and its width is a per-browser `updateSetting` key with no gear control.

**Receiving splits by agent, and the split is `transcriptFor(entry)` returning `null`** — a
three-line wrapper in `tools.js` that asks `supportsSessionWatch` *and then*
`ctx.transcriptPath`. The ctx helper alone answers only "where would it be", which for a
non-transcript agent is a path that never exists; reading that as the agent-type switch
works today only because those agents happen to carry no `claudeSessionId`.

| Source | When | Cost |
|---|---|---|
| the session's own `.jsonl` | `getAgentConfig(agentType).supportsSessionWatch` — Claude | none; no extra turn, no cooperation from the agent |
| `stateDir()/inbox-chat.json` | everything else, filled by the `inbox_say` tool | one turn per reply |

Both emit the same `{ id, role, text, at }` shape, so the pane cannot tell them apart. On the
transcript path the store is **not written at all** — Claude records the human's message itself,
and a copy would show every question twice. On the store path it holds **both** sides, because
nothing else records that the human asked anything.

**The transcript path is re-derived every request and never cached.** `adoptClaudeSession` rewrites
`entry.claudeSessionId` on a fork, a `/clear` and a plan-mode exit and emits no event, so the path
*is* the cache key and every rotation would be a full rebuild anyway. Measured on the transcripts
on one machine, parsing a 1 MB tail costs ~2.6 ms even when the file behind it is 139 MB; a delta
reader would buy that back only by assuming the file is strictly append-only, which we cannot
prove, and a wrong assumption there corrupts a thread silently. The bound that matters is on the
wire: `GET /api/inbox/chat/:id?since=<messageId>` returns only what is new. A rotation shows up
as a changed `threadKey`, which is the client's cue to drop its cursor and take the thread whole.

The tail is **1 MB**, four times `prompt-delivery-check.js`'s window, because that module wants the
last user message and finds it immediately while this one wants a conversation: a tool-heavy
session is ~20 KB of `tool_result` and `thinking` per rendered message, and 256 KB yielded as few
as one readable message on a real 52 MB transcript.

**A session that has never been prompted has no `.jsonl` at all** (#542). That renders as "nothing
yet", never as an error. A **closed** session still reads, through `ctx.getSavedSession` — the
session is gone, the conversation is not — with the composer disabled.

**Sending is `ctx.deliverPromptWhenReady`, and three cases refuse before it.** Two of them prevent
a real misfire rather than a confusing message:

| Refusal | Why it is not merely defensive |
|---|---|
| session gone | `deliverPromptWhenReady` is a **silent no-op** on a missing shell, so without the gate the human watches a message sit queued forever |
| session showing a dialog | a permission prompt classifies as `'waiting'` (`screen-classifier.js`), so `drainPromptQueue` would read the screen as idle and type a paragraph of prose into the modal 500 ms later |
| mid key-dance (`inFlightChoices`) | a chat message interleaved with `sendChoice`'s arrows corrupts both |

None writes a byte to a PTY, and `test/unit/inbox-chat-routes.test.js` asserts exactly that.

**The reply instruction is chosen at delivery time, by agent type** — appended to the prompt only
when the agent keeps no transcript. That is what lets the workflow stages stay agent-agnostic while
the agents that need `inbox_say` still hear about it.

**Markdown is a tokenizer, not a library.** `mods/inbox/markdown.js` returns an AST and
`inbox.jsx` maps it to React **elements**, so there is no HTML string at any point and
agent-authored text cannot become markup — the class of bug is absent by construction rather than
filtered by a sanitizer. Mod iframes are `allow-same-origin` (they must be, for the bridge), so the
sandbox provides no XSS containment; the element tree is the containment.
`test/unit/inbox-mod-shape.test.js` fails the build if `innerHTML` or its React twin appears in
`inbox.jsx`. A scheme allowlist is still needed and still enforced — React renders
`<a href="javascript:…">` happily — and `data:image/svg+xml` is refused, an SVG being a code URL
wearing an image's name.

`inbox_say` takes **no session parameter**: it writes the caller's own thread via
`callerFields()`, reaches no PTY, and is rate-limited, so it does not move the consent line below.

### The three answer paths, and why they differ

| Situation | What happens | PTY write |
|---|---|---|
| The agent is holding inside `inbox_ask` (`wait_seconds`) | resolve its pending promise | **none** |
| The agent's turn ended and it is idle at its composer | `deliverPromptWhenReady(…, { source: 'inbox' })` | via the prompt FIFO |
| The agent is showing a live dialog | raw key writes, 250 ms apart | arrows + `\r` |
| The asker has gone (a stored question, #705) | the picked option's `then` starts a new session in the project; with no `then`, the answer is recorded for `inbox_answers` | the new session's prompt FIFO, or none |

The third is **not** `submitToShell`: its `confirmEcho` waits for the composer to echo the text,
and a modal has no composer, so every answer would burn the full cap waiting for an echo that can
never arrive. Instead Inbox moves the cursor **relative to where it already is**, re-reads the
screen to confirm `❯` landed on the intended option, and only then sends Enter — #607's
"confirmed, not assumed" applied to a menu. **A failed verification sends no Enter**, and does not
send Escape either: Escape cancels the dialog, which is a decision the human did not make.

Each control byte is its own `engine.write` separated by 250 ms, because Ink recognizes a control
byte only when it arrives as its own stdin read. `test/integration-standalone/inbox-dialog-answer.test.js`
proves this through a real PTY using the `menu` policy in `test/helpers/stubs/fake-claude-tui.js`.

A blocked item is answered **by option only**. Free text is refused with a 400 and a hint to open
the tab: a permission prompt has no text field, and Escape-then-type would cancel the tool call
the agent was asking about.

### Decision links (#705)

A stored question has an address. `inbox_ask` returns `url`, which is `/v1/decision/<id>`: it
opens the question in a plain browser tab and answers it in one click.

The scheme is core (`links.js`), and Inbox registers the provider that says what each item is:
- a question resolves to `decision`
- a briefing resolves to the reserved `markdown` type
- a result resolves to nothing. Approve unlocks a merge, and the panel stays the only place that
  happens.

The page's answer button calls `answerStored()`, the same function the panel calls. Durable
questions, `then` follow-ups, Discuss and `inbox_answers` are in [links.md](links.md).

### It deliberately skips the meta-controls consent gate

That gate prices one risk: an *agent* typing into another agent's session (#519). Every PTY write
in Inbox originates from a human pressing a key in the host UI, behind the same auth cookie
that already authorizes closing the session. Routing it through the modal would ask the user to
approve their own click, and a decline there starts a 60 s cooldown that would block the next
unrelated `meta_type`. The five MCP tools write nothing to any PTY. The two that look like they
move this line do not: `share_result` can only stamp the field that *refuses* a merge, never the
one that permits it (see the asymmetry above), and `inbox_say` takes no session parameter, so
there is no spelling of it that reaches another agent's conversation. **If an agent ever gains a
way to answer another agent's item, or to put text into another agent's session through here,
revisit this** — at that point Inbox becomes exactly what #519 guards. The reasoning is
repeated in the header of `mods/inbox/tools.js`.

`logRcWrite` only logs text matching `/(^|\s)\/rc(\s|$)/` — deliberately not a keylogger — and
arrow keys plus `\r` can never match it, so the explicit `[inbox] answer …` log line is the
only record that a human moved a cursor in someone else's session.

### The Backlog (#671)

A second, collapsible section under the inbox listing the **open issues** of the project in
focus — every one of them, or only those carrying one label — and marking the ones a Deep Steve
tab is already on. The inbox answers
"which agent needs me"; this answers "what is outstanding that nothing is working on yet", and
the reason they share a column is the diff between them.

**The label lives on the panel, not in the gear menu.** The mod settings modal renders only
checkboxes and number inputs (`_showSettingsModal`, `public/js/mod-manager.js`), so a string
setting there would be an invisible control. It is stored through `updateSetting('issueLabel', …)`
like `blockingOnly`, and listed in `UNRENDERED_SETTINGS` in `test/unit/inbox-mod-shape.test.js`.
`showBacklog` and `backlogPollSeconds` **are** in `mod.json`, because those two types do render.

**The first option in the picker is `all issues`, and it is the default (#679).** Its value is the
empty string — a *scope*, not a label — and it is what `DEFAULTS.issueLabel` now holds. The read in
`inbox.jsx` is `String(settings.issueLabel || '')` and must stay that way: the `|| 'bug'` it
replaced would coerce a cleared filter straight back on every reload, so the "all" choice could
never survive one. For the same reason the synthesised stand-in option (the one that keeps a label
the repo no longer defines visible in the picker) is skipped when the label is empty — `{ name: '' }`
would draw a second, blank row.

**Mod settings never reach the server**, so the label travels as `?label=`. That is also why the
server-side cache is keyed on `project + label` rather than on the panel's idea of state; the
unfiltered list is simply the empty-label key, `` `${project}\0` ``.

**The project follows the focused tab.** `GET /api/inbox/backlog?session=<id>` resolves it with
`projectScope.resolveProject`, which goes through `ctx.sessionPaths` — so a `github-issue-671`
worktree tab asks about its **parent repo**, not about the worktree. With no session named, or one
that has since closed, it falls back to the most recently active live session; with no sessions at
all it returns `error: 'no-project'` and says so rather than showing some other project's backlog.
The resolved `projectName` is rendered in the section header, so it is never ambiguous.

**Matching an issue to a tab is two tiers, and the order matters:**

1. `entry.worktree === 'github-issue-<n>'` — exact. Minted once by `startIssueSession`, on
   `serializeShellEntry`'s persisted allowlist, and never rewritten.
2. a `#<n>` token in `entry.name` — a mention, not a claim.

The worktree tier is authoritative because **a tab's name is mutable and its worktree is not**.
The ws `{type:'rename'}` handler assigns `entry.name` outright, so an agent can rename its own tab
to whatever describes the work and take the `#N` with it; `entry.worktree` is minted once by
`startIssueSession` and never written again. The title tier exists for the case where
`usableWorktree()` dropped the worktree (a repo with no commits, #656) and the name is the only
signal left; rows say `(by name)` when that is what matched.

**Every match is project-scoped, and that is part of the rule rather than a nicety.** Each repo
numbers its issues from 1, so on a machine with two checkouts open an ungated `github-issue-12`
would routinely mark an unrelated issue #12 as in progress.

Matching happens **server-side and on the way out, never cached**: the issue list is minutes-stale
by design, but "which tab is on it" has to be current or a tab opened thirty seconds ago stays
invisible for two minutes. It has to be server-side at all because the bridge's session list
carries no `worktree` (`getSessions()` returns `{id, name, cwd, waitingForInput, asking, type}`), so a
panel-side match could only ever guess from the name.

**Cadence.** The panel polls on its own clock — default 120s, clamped to 30s–30min — and the
server caches per `project + label` for two minutes, with failures cached for twenty seconds and
concurrent requests sharing one subprocess. The server cache is not redundant with the poll:
each browser window loads its own copy of the app and polls independently, and a reload, or
reopening the app after its code changed, is a fresh mount and an immediate fetch. (Closing the
app is not: an app's page is [parked](#apps-661), not destroyed.)

**It never returns 500.** A missing `gh`, an unauthenticated one, a repo with no GitHub remote and
a label the repo has never defined all produce an empty list plus an `error` string the section
renders as one grey line. So does a **malformed** label — over 60 characters, or carrying a newline
or a NUL. That one is refused by `cleanLabel` in `tools.js` before any subprocess is spawned
(`error: 'bad-label'`), because the value arrives from the browser's own settings and a junk one
would otherwise cost a 15 s `gh` timeout on every refresh, forever. `cleanLabel` therefore has
three outcomes rather than two: `''` for absent, which means *list everything*; `null` for
malformed; the label itself otherwise. Absent and malformed used to collapse to the same `''`,
which is precisely why "no filter" had nowhere to live before #679. The inbox's error path paints a red bar across the top of the app, and a
project that simply is not on GitHub must not be able to trigger it. (`GET /api/issues` in
`server.js` does 500, deliberately — that serves a picker the user opened on purpose.)

One thing `gh` cannot tell you: **a label that does not exist and a label with no open issues are
byte-identical** — exit 0, `[]`, both. The picker is populated from `gh label list` precisely so
the choice comes from labels the repo actually has.

The argv itself is built by `backlog.issueListArgs(label)` rather than inline in the route, so the
two shapes can be asserted without a subprocess in `test/unit/inbox-backlog.test.js`. An empty
label omits `--label` **entirely** — `--label=` with nothing after it is a real argument to `gh`
and matches nothing, which is the opposite of what "all" means.

**One cursor, two sections.** Backlog ids (`issue:<n>`) join the inbox's single `order` inside
`visibleItems()`, so ↑/↓ walks straight out of the inbox and into the backlog, and collapsing the
section moves the cursor back out rather than blanking the pane. `e`, Enter and the digits return
`null` on an issue row instead of being ignored later; `g` opens it on GitHub. The ⌘↑/⌘↓ excursion
walk needed no change at all — it already steps past anything `visit()` refuses, which is exactly
the issues nobody has started.

### Coexisting with Action Required

Both surfaces are untouched by each other, and Action Required's auto-cycle **will switch tabs out
from under Inbox**. Inbox cannot detect that — `getSettings()` is scoped to the calling mod
— so it shows a one-time dismissible note instead. Turn auto-cycle off while sitting in the inbox.

Two known gaps, both needing the platform work in #661: a fullscreen mod has no way to show an
unread count while it is off screen (`setPanelBadge` returns early when there is no panel tab), and
`o` (open the tab) only works for sessions that have a tab in *this* browser window — the bridge's
`focusSession` cannot attach one that does not.

## GitHub Webhooks

`mods/github-webhooks/` keeps agents in step with GitHub issues. Despite the name it receives no
webhooks: that would need something on the public internet — a tunnel per user, or a relay the
project hosts that could forge comments into anyone's agent. It **polls**, rarely, with conditional
requests. Two features, both configured from the mod's own settings page (the gear on its row in the
Mods modal, `settings.js`).

### Issue watch (`githubIssueWatch`)

An issue session's issue is stamped on its entry (`entry.issue = { number, url }`, persisted), and
the mod re-reads it on a tapering schedule. A session with no stamp — started before the mod was live —
is matched by its `github-issue-<n>` worktree name, and on its first read the comments posted since it
started count as new. The policy is `{ preset, custom }`; `watch-policy.js`
owns the presets and clamps every delay to a 30s floor:

| Preset | Reads | New context |
|---|---|---|
| Off | never | — |
| Merge gate only | only right before a merge | holds the merge |
| **Safety net** (default) | 30s, 2m, 5m, 10m, 15m, then 15m while busy / 60m while idle | typed when the turn ends; holds the merge |
| Monitor | every minute | typed mid-turn; holds the merge |

Finding something restarts the taper; a quiet issue gets quieter. The design assumption is that an
agent builds what it saw at start, and GitHub is a safety net rather than a channel — so a watch never
needs to be fast, only to make sure nothing is merged without being seen.

The rules, all in `issue-context.js`:

- **Only collaborators reach an agent.** A comment is delivered only when GitHub's `author_association`
  is OWNER, MEMBER or COLLABORATOR, and never from a Bot. Everything else is marked seen and dropped.
  A body edit is delivered as the issue's text — the standing the body already had at start.
- **A session never gets its own comment back.** Deep Steve's comments end in an invisible
  `<!-- deepsteve:session=ID -->` (defined once, `commentMarker()` in `issue-hooks.js`); the first
  prompt tells the agent to add it, and the merge's `Merged into X.` comment carries it. Another
  session's marked comment IS delivered, attributed — that is how agents hear from each other.
- **New context is information, not an instruction.** The typed text opens `[GitHub] New context …
  It is from the issue thread, not from me`, and never starts with `/`, `!` or `#`.

The first prompt also carries the collaborator comments already on the issue.

### Work (`githubWorkEnabled`, plus a per-project config)

A project opts in from the mod's settings page, which lists every project with a **Configure…**
button (config in the mod's state file, `statePath('github-webhooks.json')`). Every `checkMinutes`, **only while there is room** under
`maxConcurrent`, the mod reads the repo's open issues and runs them through the project's triggers
(`work-triggers.js`): presets for a trust label (`agent-ready`), any collaborator issue, build fixes,
infra, and feature work for a build (`labelPattern` passes the matched label to the session as
`{{label}}`).

On a public repo anyone can file an issue, so **nothing a stranger can do alone starts an agent**: a
trigger is satisfied by who filed the issue (a collaborator) or by a label, which only triage access
can apply — and a trigger with no label condition is forced to collaborators-only. A label-less trigger
also takes only issues filed after Work was switched on.

Two worker models:

- **Project agent coordinates** (default). Work starts a longstanding Claude session for the project
  (`spawnAgentSession({ projectAgent: { contextId, role: 'work' } })`), types each matching issue to it
  as `[GitHub Work] …`, and it calls `github_work_start` or `github_work_decline`; `github_work_status`
  shows the state. Those three tools refuse any caller that is not a Work agent. The agent belongs to
  the project, not the user: it opens as a background tab, is filed under **Longstanding agents** in
  the rail, can be hidden from the strip with the Views bar's **Project agents** chip, never counts as
  "waiting" in Action Required, is restarted ~60s after it dies (at most 3 starts per 30 minutes), and
  is closed when Work is turned off.
- **One session per issue.** The daemon calls `startIssueSession` itself; no model turns are spent on
  routing, and nothing judges scope.

A project's `model` applies to its agent and every session Work starts.

### How it hooks into core

Core never requires the mod. `issue-hooks.js` (repo root) holds three registries, each a no-op when
empty, so an install without the mod starts byte-identical sessions:

- `collectPromptExtras` — every issue start renders through `deliverIssuePrompt()` in server.js, which
  awaits the mod's `discussion` and `commentRule` (8s deadline) before typing. `renderIssuePrompt`
  puts the discussion with the resume text and the rule right after the completion instruction.
- `checkMergeGates` — called by `issue_complete`/`merge_session` (through `mergeCallerSession`) and by
  `merge_worktree`, before anything is committed. A hold returns `status: "held"`, `next:
  "read_new_context"`; the gate marks what it showed, so the next call merges. **Merges a human presses
  (tab menu, Inbox) are not gated.** A gate that throws allows the merge.
- `notifyIssueClosed` — `mergeSession()` calls it after closing the issue, so the watch stops treating
  the close as news and takes one last look a minute later.

### GitHub, politely

`github-client.js` is the only code that talks to GitHub: `fetch` with the token from `gh auth token`
(`gh api` exits 1 on a 304). Every GET is conditional on its last ETag, and GitHub does not count a 304
against the rate limit. Requests are serialized, comments are fetched only when the issue itself
changed, and a 403/429 rate-limit response pauses every request until the reset GitHub names — the
docs' one ban warning is for continuing to request while limited. `GET /api/github-webhooks/status`
shows the policy, every watched session, each project's Work state, and request counts.

## Tutorials

- [Three.js VR Skeleton](../mod-tutorials/threejs-vr-skeleton/) — Minimal three.js + WebXR starter template for building VR mods

---

## Project Mods

A **Project Mod** is a page an agent writes for **one project** and nowhere else. Where a display tab is a one-shot snapshot that disappears with the session, a project mod is durable: it stays registered to the project and is reachable every session. The intended use is a dashboard or live tooling the project carries with it, rather than something you re-create each time.

It lives **in the repo**, at `.deepsteve/mods/<name>/`, and is meant to be committed — that is how it survives a re-clone and reaches anyone else working on the project. Its chrome belongs to *that* project — and since #647 a project can keep its rail rows on screen from anywhere.

### Launcher surfaces

Two independent axes: **`surfaces` says where the launchers go, `openMode` says what a launcher does.**

A mod declares which of three launcher placements it wants, via `surfaces`:

| Surface | Where it appears |
|---|---|
| `rail` (default) | An entry beneath its project in the projects rail. Rendered for the **active** project, and for any project set to always show its mods (#647) — the one surface that can appear while you are elsewhere. |
| `button` | A square button in the tab strip — the **top** of the strip in vertical tab layout, the **left** of it in horizontal. |
| `tab` | A pinned tab that **auto-opens in the background** whenever its project is the active one, and keeps running while you work elsewhere. Removing the surface closes the tab the pin opened; a tab *you* opened by clicking stays. |

Any combination is allowed; an empty list falls back to `["rail"]`, because a mod with no surface could never be opened.

### Open mode

| `openMode` | What a launcher does |
|---|---|
| `view` (default) | Takes over the content area and **consumes no tab at all**. Nothing is added to the strip, so the mod is represented by its launcher and nothing else — which is the point of choosing `button` in the first place. |
| `tab` | Opens a real, closeable tab at the end of the strip. What every mod did before the mode existed, and still right for a page you *work in* rather than glance at. |

The default was `tab` when the mode was introduced, so existing mods kept their behaviour. It is `view` now, because `tab` was quietly the wrong default for what a project mod usually is: an agent that never considers `open_mode` produced a dashboard that took a tab, permanently, whenever its project was active. The Terminal Wall mod is the worked example — its second commit is titled "rail-only launcher, opened as a view", correcting the default one commit after creation.

Nothing changes for a **pinned** mod: the `"tab"` surface overrides the stored mode while it is set, so a manifest with `surfaces: ["rail","tab"]` and no `openMode` opens exactly as it always did. What changes is the rail/button-only mod that never stated a preference.

A view:

- is dismissed by clicking its launcher again, by clicking any tab, or by switching to another project — it can't outlive the chrome that opens it, and it never leaves a back button behind;
- can't be closed by accident, because there is nothing closeable;
- reloads in place when `update_project_mod` / `edit_project_mod` rewrites its page;
- is **not** restored after a page reload. Re-opening is one click on a launcher that is, by definition, on screen.

`openMode: "view"` and the `"tab"` surface can't both be in force — a view can't also be a pinned background tab — but they resolve asymmetrically, and the asymmetry is the point (#645):

- **`open_mode: "view"` is a rewrite.** It drops a `"tab"` surface, because a view that a pin kept overriding would look like the setting did nothing.
- **The pin is an override, not a rewrite.** Adding `"tab"` to a view-mode mod leaves the stored `openMode` alone and simply wins for as long as the pin is there. Removing the pin restores the view, with no second gesture — which is what makes the right-click checklist undoable by un-ticking.

So `mod.json` legitimately holds `openMode: "view"` alongside a `"tab"` surface, meaning "a view, pinned for now". The wire shape resolves it for the client: `openMode` is the **effective** mode (`"tab"` while pinned) so no consumer has to know the rule, and `storedOpenMode` carries the standing choice underneath, used only to render "Open as a full view" as still-ticked-but-paused in the menu.

There is exactly **one** full-content view slot in the window, shared with fullscreen DeepSteve Mods: showing a second view replaces the first.

A view is **on screen** without being a tab, which every "is anything active?" test has to allow for. The one that bit: a background open (#600) focuses its new tab anyway when nothing is active, so that an inactive lone tab never leaves a blank pane — and a window whose only occupant was a view has no `activeId`, so a session a view started for itself replaced the page the user was looking at. `nothingOnScreen()` in app.js is the shared answer; see [docs/scheduled-tasks.md](scheduled-tasks.md).

### Scoping

A mod belongs to a **git repo root**, resolved the same way a scheduled task's project is (`findGitRoot`, or the calling session's `repoRoot`). It shows when you are *looking at* that project:

- a project selected in the rail → the mod's repo root is inside one of that project's folders;
- the **All** view → the active tab's cwd is inside the mod's repo root.

Both directions are the same folder-prefix rule the rest of the Projects feature uses, so worktrees under `<repo>/.claude/worktrees/…` are included for free.

### Authoring

```
create_project_mod({
  session_id: process.env.DEEPSTEVE_SESSION_ID,   // infers the project from your session
  name: "Build Dashboard",
  icon: "📊",                                     // optional; else a monogram from the name
  surfaces: ["rail", "button"],                   // where the launchers go
  open_mode: "view",                              // …and what they do; "tab" is the default
  file_path: "/repo/tools/dashboard.html",        // or inline `html`
  replacements: { "%%REPO%%": "deepsteve" },      // optional literal find→replace
})
```

`name` also seeds the directory name (kebab-cased, uniquified within the repo), and the result comes back as `path` alongside the id, with a `commitReminder`.

Then `update_project_mod` (page and/or metadata — `name`, `icon`, `surfaces`, `open_mode`, `enabled`), `edit_project_mod` (exact-substring patch, like the Edit tool), `list_project_mods` (`scope: "project" | "all"`, each result carrying its `path`), `delete_project_mod` — which removes the whole directory — and `refresh_project_mods` (below). Exactly one of `html` / `file_path` — the same `resolveHtml()` display tabs use.

Since #638 the tools are a convenience, not the only door: the mod is a directory of ordinary files, so writing `mod.json` or editing `index.html` with your own Edit/Write tool works. What the tools do that a plain write doesn't is **tell the browser**, and an open window redraws only when it is told (#703). So after changing a mod any other way — your own Write, or a `git pull` / checkout / rebase that adds, removes or renames a `.deepsteve/mods/<name>/` — call **`refresh_project_mods`**. It rescans every registered repo, pings every window, and returns the mods now found in your project (`session_id` / `project` scope it the way they scope `list_project_mods`). A mod missing from that list has no valid manifest (it needs `"scope": "project"`) or lives in a repo outside every registered project, and the result carries a `note` for the second case and for `projectModsEnabled` being off. An open tab of an edited mod then reloads, because `updatedAt` — the directory's newest mtime — moved. The tools still earn their place for *creating* one — they pick the directory name, write the manifest and tell the browser immediately.

The page is served same-origin from `GET /api/project-mods/:id/page`, so it calls back into deepsteve with relative `/api/...` URLs (never a hard-coded port), and the host injects `window.deepsteve` into its iframe — the same bridge documented above — so a project mod can drive tabs, not just render. Sibling files in the mod's directory are served from `GET /api/project-mods/:id/<file>`, which is what a relative `./style.css` in the page resolves to — so a mod can be a small site rather than one document. Nothing outside its own directory is reachable.

**To link to a mod from an email**, use the `url` that `create_project_mod`, `list_project_mods` and `refresh_project_mods` return: `http://deepsteve.localhost:3000/v1/project-mod/<id>` (#711). Never hand the page address to an email. A click in webmail arrives without the SameSite=Strict cookie, and so does a pasted `localhost` copy in Firefox, and both get a plain 401 on `/api/...`. The `/v1` link recovers through the link bounce and then redirects to the page. Opened that way, the page is its own top-level tab, with no `window.deepsteve`. See [links.md](links.md#the-project-mod-type).

### Managing one

Right-click its rail row or its strip button: Open, Rename, Set icon, toggle each of the three launcher surfaces, toggle "Open as a full view (no tab)", Disable, Delete. Renaming its tab renames the mod. Closing its tab does **not** delete it — a pinned mod returns the next time its project is active. **Un-pinning** it does close it, and it stays closed, across a page reload too.

**Compact view** (#646) is the odd one out in that menu, and also appears on the *project* row's right-click menu whenever the project has rail mods. It drops the names and lays the mods out as bare icon squares, flowing left-to-right and wrapping down, so a project's tooling costs one rail line instead of one line per mod. It applies to **all** project mods, not the one you right-clicked — hence the parenthetical in the label. It is a per-browser display preference in `localStorage` (`deepsteve-project-mods-compact`), not a setting: it never reaches the server and has no `SETTINGS_SCHEMA` entry, because how tall the rows are is nobody's business but this browser's. Off by default, and off renders exactly the DOM it did before the option existed — `appendRailRows()` in `public/js/project-mods.js` only emits the `.project-mod-flow` wrapper when it is on.

Both modes build the **same row**, label included; compact hides it in CSS (`display: none`), so the toggle needs no second DOM shape and the name a square drops is still on the row's `title`. Squares show for every mod, chosen icon or derived monogram, as they do on every rail row. The chip owning the view slot is marked with an outline rather than the `.active` row background, which with the label gone is indistinguishable from `:hover`. The collapsed 48px rail falls back to a single column of 22px squares, matching the project rows above them.

### Always show a project's mods (#647)

The three surfaces above are all scoped to the project you are looking at, so a dashboard was only ever on screen once you had navigated to it — which is the opposite of what a dashboard is for. **Always show this project's mods** lifts that for the rail: a project with the flag set draws its mod rows beneath its row *whatever* project is selected.

- **Per-project and persisted**, on `contexts.json` beside `archived`, and **on by default** — including for every project written before the flag existed (`loadContexts()` normalizes an absent field to `true`, which is the whole migration). Toggled from the **project row's** right-click menu, offered whenever the project has rail mods, right above Compact view.
- Its own route, `POST /api/contexts/:id/always-show-mods`, for the same reason `archived` has one: a name/dirs edit from the project editor must not reset a display choice.
- Deliberately **not** a browser-local preference the way compact view is. Which projects are worth watching is a property of the projects, and should follow you to another window and another machine.
- **Rail rows only.** The strip button and the pinned background tab stay scoped to the active project: they are chrome for the project you are *working in*, and a dozen projects' buttons in the strip is the wall this option is careful not to build.
- Pressing a row drawn under another project **selects that project first** — a project mod's tab carries `cwd = <its repo root>`, so the tab filter would hide it, and an `openMode: "view"` mod would be torn down by the next `syncModView()` pass. That is why a rail row now carries the project it was drawn under (`appendRailRows(list, mods, ctxId)` → `makeRailRow(mod, ownerContextId)` → `openMod(id, { fromContextId })`), and why `app.js` injects a `selectProject` callback: `project-mods.js` still never imports `context-views.js`.

Right-clicking a project row also **lists that project's mods** at the top of its menu, above Edit/Archive/Delete — press one and it opens. That list ignores `surfaces` (a mod pinned only as a background tab is in it too): `surfaces` scopes the three launchers `project-mods.js` owns, and the project menu is a fourth that is always present. `modsForProject(ctx)` is that list; `railModsFor` is it filtered by surface.

### Disk layout

One directory per mod, inside the repo:

```
<repoRoot>/.deepsteve/mods/<name>/mod.json     # the manifest
<repoRoot>/.deepsteve/mods/<name>/index.html   # the entry page (override with "entry")
<repoRoot>/.deepsteve/mods/<name>/…            # anything else the page loads
```

```jsonc
{
  "scope": "project",   // REQUIRED — the marker that says this directory is a project mod
  "name": "Pulse",
  "icon": "💓",
  "surfaces": ["rail", "button"],
  "openMode": "view",
  "enabled": true,
  "entry": "index.html",
  "createdAt": 1786565041879
}
```

Four things follow from this that didn't before:

- **`scope: "project"` is what marks the directory as ours.** A repo may perfectly well ship a regular DeepSteve Mod under `.deepsteve/mods/`; without the marker the daemon skips it rather than adopting it, and never writes to it.
- **`.deepsteve/` is never gitignored.** Committing it is the entire point, so don't add it to a `.gitignore` — not this repo's, not a template, not an install script. `test/unit/project-mods-repo-storage.test.js` is the guard. The corollary is that an *uncommitted* mod leaves the working tree dirty, which is enough to make `merge_worktree` refuse a merge into that checkout — the same trap `.claude/` has in [sessions.md](sessions.md), with the opposite fix: commit the mod. `create_project_mod` returns a `commitReminder` saying so.
- **There is no id and no registry on disk.** A mod's id is derived as `sha1(repoRoot + "\0" + dirname).slice(0,8)` at scan time, which keeps it stable across restarts (the browser persists it in a pinned tab's session entry) while two checkouts of the same repo still get distinct ids. `updatedAt` is derived too — the newest mtime in the mod's directory — so a page you edit *as a file* reloads an open tab exactly like one written through `update_project_mod`.
- **`enabled` is committed**, because it is in the manifest. Disabling a mod is a change to the project, not a per-user preference.

Unlike `display-tabs/`, these are **not** swept for staleness, and nothing outside a mod's own directory is ever deleted.

### Discovery

The daemon does not walk your disk. It looks in exactly the repos named by your **registered projects** (`contexts.json`) — for each project dir, its git root, then that root's `.deepsteve/mods/`. The scan is re-run behind a short TTL, but a TTL only decides what a *read* returns: an open window refetches the list when it is pinged, and nothing watches the disk. These are what ping it (#703):

- the create / update / edit / delete tools and the `PUT` / `DELETE` routes;
- **`refresh_project_mods`**, for a change made any other way;
- **a merge that lands** — every merge path, since a mod an agent wrote as files in its worktree first reaches the main checkout at merge time;
- **a project's folders changing** — the client refetches on the `contexts` broadcast, and the server rescans whenever the set of repos differs from the one its cache was built from, rather than waiting out the TTL.

A `git pull` or checkout you run by hand in a terminal is the one path none of these see: reload the page, or have an agent call `refresh_project_mods`.

[Project views](#project-views-726) — `.deepsteve/views/*.json` beside `.deepsteve/mods/` — ride the same scan, the same cache and the same pings.

Two consequences worth knowing:

- A fresh clone lights up as soon as the repo is part of a project. Nothing has to be re-registered.
- `create_project_mod` **refuses** a repo that isn't part of a registered project, rather than writing a directory nobody would ever scan.

### Trust

A project mod's page is HTML served same-origin, in an iframe with `allow-same-origin` (required for the bridge), so its scripts have the host's full authority: they can open a terminal and type into it. The server-authoritative kill switch is the `projectModsEnabled` setting: off hides every surface and refuses every write (MCP `isError`, REST 403), while reads stay open so existing mods remain inspectable.

**A mod's code runs only in a version this machine vouched for** (`mods/project-mods/provenance.js`). Storing mods in the repo (#638) means they arrive with a clone, a pull or a branch switch, and before this gate any such mod ran the moment its project was in view. Now a *version*, a SHA-256 over the mod's code files, is served only if one of two things vouched for it:

- an agent wrote it through `create_project_mod`, `update_project_mod` or `edit_project_mod`, the only agent writes the daemon can see; or
- the user approved it, on the page the server serves in the mod's place.

Anything else is unapproved: a pull, a checkout, a script, and an agent's own Edit or Write tool, which the daemon cannot tell apart from a pull. The page route then answers 403 with an approval page (name, folder, the files the approval covers, the entry page's source, and an **Approve and run** button); every sibling asset answers 403; and the client does not auto-open a pinned tab (`approved: false` on the wire; the launcher is dimmed and titled "(needs approval)"). The rules that make it hold:

- **The tools only carry approval forward.** An edit through them re-vouches only if the version it started from was approved, so editing an unapproved mod through the tools does not launder the bytes it didn't write. A metadata edit from the UI (`PUT`) follows the same rule.
- **Approval is a person on our page.** `POST /api/project-mods/:id/approve` refuses the bearer token every agent holds, requires an allowlisted `Origin`, and takes the hash of the version the page showed: if the files changed while it was open, nothing is approved and the page is redrawn.
- **An approval is for one mod in one place.** The record is keyed on the repo, the directory and the hash, so approving a mod does not approve the same bytes in another repo, beside that repo's data.
- **What the hash covers.** Every file the browser could run, which is everything except data (`.json`, text, images, audio, video, fonts; `DATA_EXTS`). The entry page and `mod.json` are always covered. Data files change freely without asking again, and the asset route serves them with `nosniff`. Approved code that turns data into markup is that code's bug. Dotfiles are skipped (never served). Symlinks are followed only while they stay inside the repo, and the link target is part of the hash; one that leaves the repo makes the mod unapprovable.
- **The record lives in the state dir** (`~/.deepsteve/project-mod-provenance.json`), never the repo: a repo that could ship its own approval would make the check decorative. A missing or corrupt record approves nothing.

Mods that existed before this gate are unapproved until opened and approved once, because nothing recorded who wrote them.

A pulled `.deepsteve/pipeline.json` (#717) is the one `.deepsteve/` file that is trusted *less* than its author. It shapes every issue session in that repo, so it is allowed only to tighten: it may add stage instructions, turn the review gate on, turn the merge off, and switch plan mode. It can never turn the merge on or the review gate off — an entry that tries is clamped and logged. Its instructions are still prompt text an agent will follow, so read them like a `CLAUDE.md`. See [sessions.md](sessions.md) (the issue pipeline).

The same goes for a pulled `.deepsteve/scheduled/CONTEXT.md` (#708). It is not code, but it is read into every unattended scheduled run of that repo, and those runs have the project's MCP servers and nobody watching them. It grants nothing a `CLAUDE.md` in the same repo doesn't already, and it is just as easy to skim past. See [scheduled-tasks.md](scheduled-tasks.md).

### Implementation notes (#618, #628)

Everything above is what a project mod *is*; this is what you need before changing how it
works.

- **Naming:** the rail this hangs off is **Projects**, not Contexts — user-facing strings only (`renderRail`'s header, `+ New project`, the editor, the ⌘? descriptions, the settings section). Every internal identifier is unchanged: `contextViewsEnabled`, `/api/contexts`, `contexts.json`, `{type:'contexts'}`, `.context-*` CSS and `window.deepsteve.onContextsChanged` — so no settings/disk migration and no broken third-party mods. The **Scheduled Tasks panel** had the collision (it called contexts "Groups" and a single repo root "Project"); its vocabulary was fixed *inside the panel* — groups→**Projects**, repo root→**Repo** — with no REST/MCP field renamed. Rail header text is duplicated in `autoSizeRail`'s measurement list (`context-views.js`) — change both or double-click-to-auto-fit sizes against the wrong string.
- **Storage is a scan, not a registry (#638).** There is no file of our own anywhere: `scan()` walks `scanRoots()` — the git roots of every registered project's dirs — reads each `.deepsteve/mods/*/mod.json`, keeps only `scope: "project"`, and rebuilds the whole in-memory list. Total, so a renamed or deleted directory needs no bookkeeping. Cached behind a ~2s TTL, force-rescanned after every write, and rescanned on any read whose `scanRoots()` differs from the roots the cache was built from — without that last rule the client's refetch on a `contexts` broadcast lands inside the TTL and serves the old repos' list (#703). `scan()` **no-ops until `init()` supplies a context**: with no way to ask which projects are registered, an empty result is not a fact and caching it would hide the first real one. The repo path is built by `projectModsDir()` in root `paths.js`, never inline — `test/unit/paths.test.js`'s `GUARDED` list covers every `mods/*/tools.js`.
- **Canonicalize both sides of "which repo is this".** `resolveProject()` now runs the *session* branch through `findGitRoot` too, not just the explicit-path branch. `findGitRoot` realpaths, and the resolved project is compared against `scanRoots()` for membership — so without this a repo reached through a symlink (`/var/…` → `/private/var/…` on macOS) never matches the same repo registered as a project, and every create is refused. `canonicalRoot()` is the one helper both sides call.
- **Server:** `mods/project-mods/tools.js` — `create/update/edit/list/delete_project_mod` and `refresh_project_mods` plus `GET /api/project-mods`, `GET /api/project-mods/:id/page`, `GET /api/project-mods/:id/*` (sibling assets), `POST /api/project-mods/:id/approve` (see Trust; the hashing and the record are `provenance.js`, the page is `approval-page.js`), `PUT`/`DELETE /api/project-mods/:id`, and the `project-mod` link provider behind `/v1/project-mod/:id` (registered in `init()`, guarded for a ctx with no link registry). The project is resolved as a scheduled task's is (explicit path → `findGitRoot`, else the caller's `sessionPaths().repoRoot`); unlike a task there is **no homedir fallback** — a project mod with no project is meaningless — and unlike #618 there is a second refusal, for a repo outside every registered project, because writing there would produce a mod nothing could ever find. `resolveHtml()` (html | file_path | replacements) lives in root `html-source.js` and is shared with display-tab.
- **Two containment checks, and both are load-bearing** now that these are paths inside a user's repo. The `:id` is never concatenated into a path before it has matched a *scanned* mod, so the directory is always one we found rather than one the request named. On top of that, `resolveInMod()` resolves the asset route's wildcard against the mod directory and requires the result to still be under it — a resolved-prefix test, so `..%2f`, `a/../../b` and an absolute path all collapse before it compares. `removeMod()` re-derives the directory from the repo root and dirname and refuses anything outside, because a recursive delete is the wrong place to trust a cached row; it then prunes empty parents with `rmdir`, whose failure on a non-empty directory is exactly the guard wanted.
- **The asset route is declared after `/page`**, which must keep winning the match. An extensionless or unknown file falls back to `application/octet-stream` via `sendFile`.
- **Client:** `public/js/project-mods.js` owns the three surfaces, all of which are host chrome no mod iframe can reach. The rail row is drawn by `context-views.js`'s `renderRail` (the one-way import); the square button is inserted into `#tabs` before `#tabs-list-wrapper`, with `.nav-btn.is-glyph` supplying the shape and the collapsed-rail treatment.
- **`openMode` and `surfaces` are cross-validated in ONE place**, `cleanPlacement()` (called from create/update/REST-PUT, with `applyPlacement()` sharing the partial-update rule between the last two): `'view'` and the `'tab'` surface can't both be in force, and **a deliberate `openMode` write wins** — it drops the pin. A **surfaces-only** write resolves nothing (#645): the pin overrides the stored mode via `effectiveOpenMode()`, which is what `serialize()` ships as `openMode`, so un-ticking the pin restores the view with nothing to undo. That is also why `normalize()` reads the two fields separately instead of through `cleanPlacement()` — a pinned view is a legal thing to find on disk now, and resolving it on load would wipe the override on the very next scan. That separation is also what makes the `'view'` default safe on old manifests: `normalize()` cleans an absent `openMode` to `'view'`, but a manifest that also carries the `'tab'` surface still opens as a tab because the pin wins. There is no migration step; there never was one.
- **The pinned tab carries its own origin.** `autoOpenPinned()` is the only caller that passes `{background: true, pinned: true}`, and `createProjectModTab()` stamps `pinned` onto both the session record and the entry it persists through `SessionStores.add`. That flag is the whole basis for un-pinning being undoable (#645): `syncOpenTabs()`'s `closePinnedModTab` branch closes only what the pin opened, so a tab you opened by clicking a `openMode:'tab'` mod survives, and `ensureProjectModTab()`'s already-open branch deliberately does **not** stamp it later. It has to be persisted because the restore path is the only thing that survives a reload — which is where the second half lives: the entry is rejected only once the registry has landed (`known && !known.surfaces.includes('tab')`), because rejecting mid-flight would drop legitimate tabs, and `syncOpenTabs()` is the backstop for that window. Don't "simplify" that ordering.
- **One takeover mechanism, not two.** `mod-manager.js`'s single fullscreen slot was generalized from a bare mod id (`activeViewId`) to a descriptor (`activeView = {id, name, src, sandbox, allow, persist, dismissOnLeave}`) with `showView`/`hideView`/`getActiveViewId`; `_showMod()` is now just its first caller. A project-mod view occupies that slot under the id **`project-mod:<modId>`** — the same string its bridge is already injected under, which is precisely what makes `_hideMod()`'s per-view callback sweeps, the toolbar `.active` sweep and `handleModChanged()`'s cache-bust correct for it, while every DeepSteve-mod comparison (`activeView?.id === modId`) correctly never matches. A second container would have raced `switchTo()`'s `isModViewVisible()` delegation (`app.js`) and `_showPanel()`'s `!modViewVisible` guard. The takeover is a flex-sibling `display` swap, not an overlay, so `activeId` / `.terminal-container.active` are never touched and "back to where you were" is free. **The one selection the slot does own is the tab strip's** (#639): a tab is styled selected because its terminal is what you are looking at, so while the slot is up none may be, and when it comes down the active session's tab is again. Every write to `modViewVisible` goes through `_setModViewVisible()`, which flips `TabManager.setActive()` with it — that funnel is what stops the strip and the screen drifting apart, and it is why entering the slot no longer leaves the outgoing tab marked. Two deliberate differences from a DeepSteve Mod view: **`dismissOnLeave`** — clicking a tab tears a project-mod view down rather than parking it behind a `←` button, because its launcher is already in the strip and a back button would be the second thing representing one mod; and **`persist: false`** — it is not restored across a page reload, which could only ever be racy (`restoreSessions()`'s trailing `focusTab()` goes through `switchTo()`, which leaves any front view). While in there, `_forgetViewCallbacks()` fixed a pre-existing leak: switching straight from one view to another destroyed the iframe but swept none of its callbacks.
- **Reconciliation is one rule**, `syncModView()`: the slot may only hold a mod that `visibleMods()` still returns *in view mode*. Deleted, disabled, `projectModsEnabled` off, flipped back to `'tab'`, and "you switched project" all collapse into it — so a view can never outlive the chrome that opens it. It must stay **idempotent**, because hiding fires `onViewChanged` → `render()` and only the existing re-entrancy guard plus an immediate second-pass return makes that terminate. **There is no Escape binding**: `showModView()` focuses the iframe, so a host-level keydown would fire only when chrome happens to hold focus — unpredictable is worse than absent, and injecting into the same-origin iframe would steal Escape from the page. Hence `test/unit/shortcuts-registry.test.js`'s exact-id set is untouched.
- **Two invariants the first build got wrong, both now pinned by tests.** (1) **`render()` must never call back into the rail.** `cb.renderRail()` runs `applyFilter()`, whose `onContextViewApplied` hook calls `render()` — so only `refresh()` may call it, and `render()` additionally carries a re-entrancy guard, because opening a pinned tab runs `notifyTabsChanged()` → `applyFilter()` → `render()`. Without both, the first pinned mod recursed ~1600 deep and no surface finished rendering. `renameProjectModTab` notifies **only when a name actually changed** for the same reason. (2) **The tab id is derived, not minted** — `tabIdFor(modId)` = `pm-<modId>`. A pinned mod is opened from three directions (restore, auto-open, click) and with random ids each was a separate tab that accumulated across reloads; deriving makes a duplicate impossible by construction. `viewIdFor(modId)` = `project-mod:<modId>` follows the same rule for the view slot. `tabNameFor(mod)` prefixes the icon into the **label** because `tabIcon()` reads the chip off the label — otherwise a 📊 mod is a "B" in the vertical rail, where the chip is the whole tab; it is idempotent for the icon-less stub the restore path passes.
- **The client did not change for #638.** The wire shape is identical (`serialize()` keeps `root`/`dirname`/`dir`/`entry` off it, which is what that function was always for) and `/api/project-mods/:id/page` kept its URL, so `app.js`, `project-mods.js` and `context-views.js` are untouched — which is the check that the storage move really is only a storage move.
- **A ping for a change nobody told us about is `refresh()`**, exported from `tools.js` (#703): force a rescan, ping, no "did the list change" gate — a window that loaded through a TTL read can hold a list that was never broadcast, so "unchanged since the last ping" is not "unchanged for every window". `refresh_project_mods` calls it, and so do the two merge funnels: `mergeSession()` in `mods/deepsteve-core/session-merge.js` (which is `issue_complete`, `merge_session`, the tab-menu Merge and Inbox's merge) and the `merge_worktree` handler, which doesn't compose on that routine. Both `require('../project-mods/tools.js')`, which is the same module instance `mcp-server.js` loaded; before `init()` it is a no-op, which is what keeps `session-merge.js`'s injected-runner tests daemon-free. It runs only on `status === 'merged'` — every other status left the target checkout untouched — and before the issue close, so the rail doesn't wait on GitHub.
- Tests: `test/unit/project-mods.test.js` (the scan, derived ids, the `scope` filter, tools, REST, assets and traversal, the gate, the `cleanPlacement` truth table, `refresh_project_mods` and the root-set rescan), `test/unit/project-mods-repo-storage.test.js` (`.deepsteve` is never gitignored and no script writes a repo-relative one), `test/unit/project-mod-links.test.js` (the `/v1/project-mod` provider through a real link registry: `url` on the agent payloads only, the redirect, a deleted mod's explanation, id ownership disjoint from Inbox's) and `test/unit/project-mods-client.test.js` (scoping, the three surfaces, derived identity, the re-entrancy invariant, view mode — whose `setup()` carries a **simulated view slot** rather than bare recorders, because `openMod`'s toggle and `syncModView` both read the slot back — plus the un-pin teardown, the right-click menu's paused-view item, and a source guard that both `contexts` handlers in `app.js` call `ProjectMods.refresh()`). The merge ping is pinned twice: `test/unit/session-merge.test.js` (a landed merge pings before the issue close; a conflict, a dirty target and the non-worktree push don't) and `test/unit/merge-auto-close.test.js` (a real repo, where a mod committed in the worktree is listed after `merge_worktree` and `merge_session` alike).

## Project views (#726)

A **project view** is a named view of a project's tabs — **Marketing** (the tabs spawned to do marketing work), **Analytics** (the ones answering analytics questions). Picking one narrows the strip to its tabs; the built-in **All**, the default, shows the whole project. Like a project mod, a view is defined **in the repo** and committed, so it travels with the checkout; unlike one, it is inert JSON with no page, which is why `projectModsEnabled` does not gate it.

### Where they show

Only while a project is selected in the rail. The rail's **All** (or Projects turned off) means no views chrome and no view filter; Decision Tab mode sets views aside the way it sets the project filter aside.

- **Collapsed (the default):** one toggle, `#views-toggle`, naming the current view — immediately before the first tab: above it in vertical layout, left of it in horizontal. It shows for any selected project, views or not, because it is how you reach "+ New view" for the first one.
- **Expanded:** `#views-bar`, a row of folder-tab buttons — `[All] [📣 Marketing] [Analytics] [+ New view]` — across the **full width of the monitor**, above the tab strip in horizontal layout and above both the sidebar and the terminal in vertical. That is why `#app-main` is a column `[#views-bar, #app-body, #view-footer]` and the tab-layout switch moved to `#app-body`.

Expanded/collapsed is a browser-wide preference; the selected view is per window and per project ([frontend.md](frontend.md#client-side-storage)).

### Disk layout

```jsonc
// <repoRoot>/.deepsteve/views/marketing.json — the filename is the view's slug
{
  "name": "Marketing",
  "icon": "📣",          // optional
  "order": 10,           // optional; buttons sort by order, then name
  "match": [             // optional; ANY rule matches (OR)…
    { "names": ["marketing", "seo"] },                  // …and within a rule, EVERY field must (AND)
    { "kinds": ["display-tab"], "paths": ["site"] }
  ]
}
```

- **The slug is the identity.** Lowercase letters, digits and dashes; `all` is reserved. A tab's filings, the selected view and the spawn tools' `view` param all name it, so a rename changes `name` and never the slug. A project spanning several repos that each define `marketing` has **one** Marketing view: the client merges them (name and icon from the first by order, rules unioned).
- **`names`**: case-insensitive substrings of the tab's name. **`paths`**: folders relative to the view's repo (`"."` is the whole repo); the tab's cwd must be inside one, and a worktree under `.claude/worktrees/<name>/` counts as its repo. A path outside the repo is dropped — and a rule that loses a field it stated is dropped *whole*, so a bad path never widens a rule. **`kinds`**: `agent`, `terminal`, `display-tab`, `project-mod`, `mod-tab`. **`worktree`**: `true` for a tab working in a worktree (a worktree session, or a tab whose cwd is inside `.claude/worktrees/<name>/`), `false` for one that isn't. **`autonomous`**: `true` for a tab marked `#autonomous` that has not stopped since, `false` for any other ([sessions.md](sessions.md#autonomous)).
- **No `match` at all is a manual view**: it holds exactly the tabs filed into it.

### DeepSteve-wide views, footers and headers

A view file in the install's own state dir — **`~/.deepsteve/views/<slug>.json`** (`globalViewsDir()`) — is **DeepSteve-wide**: it belongs to no repo, is never committed, and is in **every** project's list, merged by slug with any repo view of the same name. That makes it the place for a view that is about *how you work* rather than about one project. Its rules can't use `paths` (there is no repo for them to be relative to; such a rule is dropped whole). Nothing writes one — the tools and the REST routes edit repo views only (a REST write answers 409 and names the file), and its button's right-click says where to edit it — so change the file, then reload the page or call `refresh_project_mods`.

Any view may also name a **`footer`**: fields drawn in `#view-footer`, a row along the bottom of the monitor (the views bar's mirror), for the tab you are looking at **whenever that tab is in the view — whichever view is selected**. A footer follows the tab, not the selection; with two footer views holding one tab, the first by `order` wins.

**`"additive": true`** makes a view one you switch *on* rather than one you look *at*. It never filters the strip (except [a slot](#the-orchestrator-slot) and [`hideAutonomous`](#hiding-autonomous-tabs)) and is never the selected view; it stacks with whichever view is. In the bar it is a push button marked ●/○ after the folder tabs, any number can be on at once, and what it adds is its footer (or [a slot](#the-orchestrator-slot)) — so Marketing selected with GitHub on shows the Marketing tabs, with the GitHub row under the worktree ones. Additive views are **on by default**; the ones switched off are a browser-wide `localStorage` preference (`deepsteve-project-views-off`, by slug). A tab an agent opens does not inherit its opener's additive views — they decorate by the tab's own rules — though a spawn tool's explicit `view` still files it.

```jsonc
// ~/.deepsteve/views/github.json
{
  "name": "GitHub",
  "additive": true,
  "match": [{ "worktree": true }],
  "footer": ["repo", "issue", "date", "title"]   // drawn in this order
}
```

| Field | Shows |
|---|---|
| `repo` | `owner/name`, linked — from the session's issue URL, else the checkout's `origin` remote (the folder name when that isn't GitHub) |
| `issue` | `#n`, linked — the session's issue stamp, else a `github-issue-<n>` worktree name |
| `date` | when the issue was opened |
| `title` | the issue title, then the start of its body as plain prose — title and excerpt capped at 100 words together, and clamped to the row's two lines with an ellipsis |

The facts come from `GET /api/project-views/footer/:sessionId` (`mods/project-mods/view-footer.js`): the repo and number are read locally, and only the title, body and date cost a `gh issue view`, cached per issue for 10 minutes (a failed lookup for one). A field with nothing to say is left out, and a tab the lookup knows nothing about (a display tab is not a session) gets no row. The row has a fixed height whatever has arrived, and `switchTo()` renders it **before** it fits the incoming terminal, so the fit sees the row in place and a late answer never resizes the terminal a second time. It is hidden while the fullscreen view slot is up, and while the active tab is one the strip hides: a project or view with no tab of its own leaves the tab you came from active behind its empty state, and the empty decision inbox does the same.

A view may name a **`header`** the same way: a row **on top of the terminal** (`#view-header`, the first child of `#terminals`), chosen by the same rules as the footer (`headerFor()`), hidden by the same conditions, and rendered in the same place in `switchTo()` (`renderViewRows()` draws both). Its one field is `prompt`: what the conversation was started for. It comes from the cards superview's `GET /api/project-views/cards`, which answers the tab's first prompt and Claude Code's own title for the conversation (the `ai-title` record it writes into the transcript during the first reply), so it is Claude-only. A fork has no transcript of its own until its first prompt (Claude Code writes the file then), so until it has a prompt or a title of its own it answers with the conversation it forked, read off its `forkParent` transcript. Another agent, or a tab that is no session, gets no row. A session asked nothing yet shows "No prompt yet", and a session missing either the prompt or the title is asked again every 5s while it is on screen.

```jsonc
// ~/.deepsteve/views/prompt.json
{ "name": "Prompt", "additive": true, "match": [{ "kinds": ["agent"] }], "header": ["prompt"] }
```

- **The modes.** The toggle at the row's top-left steps through them, and its label names the one shown: **Custom Label** (only for a tab that has one, below), **Summary** (the default: Claude Code's title, one line), **First line** (the first prompt on one line, cut off with an ellipsis) and **First prompt** (the whole of it, three lines, scrolled when longer). A session with no title yet shows its first line in place of the summary, and the toggle skips Summary until one arrives. The button draws every label in one grid cell and shows only the current one, so it is the same width in every mode and never moves out from under the pointer. Its hover text names the control ("Header mode") rather than describing a click. Which of Summary, First line and First prompt is a browser-wide preference (`localStorage` `deepsteve-view-header-mode`). Turning the view's push button off removes the row entirely.
- **The Custom Label.** Right-clicking the row opens a menu that sets, edits or clears the tab's Custom Label. It is kept on the shell entry as `customLabel` (`PUT /api/project-views/custom-label/:sessionId`, one line, at most 200 characters), so `state.json` keeps it through a restart and a restore, and the cards route answers it with the prompt and title. A tab that has one shows it every time you arrive at the tab, whatever the preference says; the toggle moves off it for that visit only. Each change pings every window (`{ type: 'custom-label', id, customLabel }`). **Only a person sets one**: the route refuses the bearer token every agent holds and requires Deep Steve's own Origin, the rule the project-mod approve route follows. The label is the first thing an agent reads as a tab's `summary` (below), so an agent that could write one could put words into another session's idea of what it is for.
- **Agents read the same words.** `get_session_info` returns the tab's `summary` (its one-liner) with `customLabel`, `title` and `firstPrompt` apart, and every `list_sessions` row carries `summary`, cut to 200 characters. Both look it up through `sessionFacts()` in `mods/project-mods/tools.js`, the cards route's own lookup and cache, and `summaryOf()` in `view-cards.js` is the server twin of the browser's `oneLiner()` — `test/unit/view-cards.test.js` pins the two to the same words.
- **The title, 10s after the first prompt.** The poll should bring the title within one round, but a row was seen sitting on the first line until its tab was switched away and back. So 10s after the row first shows a tab's prompt, it asks once more on a timer that no render pass can clear, and writes a `view-header` line to the daemon log if the poll had brought no answer by then.
- **The title** is read in the same pass as the prompt (`mods/project-mods/view-cards.js`). It usually sits a few hundred KB into the transcript, behind the first turn's request records, so until both are found the server keeps a read cursor per transcript and each ask reads on from it, at most 4 × 512 KB at a time. Claude Code appends it again now and then, but it has not been seen to change, so the first one is kept.
- **The layout.** The row is absolutely placed in `#terminals`, and every `.terminal-container` starts below it. `view-header.js` only toggles `.view-header-open` / `.view-header-collapsed` on `#terminals`. `styles.css` derives `--ds-view-header-h` from them, once, and so does the probe `measureTerminalSize()` sizes a new tab with. The heights are fixed whatever has arrived. Overview mode tiles every tab, so the row stands down there.
- Code: `public/js/view-header.js`, which imports neither views module (`app.js` injects `headerFor` and shares the footer's hooks). Tests: `test/unit/view-header.test.js`, plus a `headerFor` case in `project-views-client.test.js`.

### The orchestrator slot

An additive view can also carry **`"slot": "orchestrator"`**, which reserves a place at the head of the project's tab strip for the tab overseeing the project. `orchestrator` is the only role; a `slot` on a view that isn't additive, or with any other value, is dropped on read.

```jsonc
// ~/.deepsteve/views/orchestrator.json
{ "name": "Orchestrator", "additive": true, "slot": "orchestrator" }
```

- **Empty**, it is `#tab-slot`: a dashed outline the size of a tab, between `#views-toggle` and the first tab. Its right-click menu has one item, **Open orchestrator**.
- **Opening** is `POST /api/project-views/slot` (`{contextId, slot, windowId}`). The server keeps one holder per project: a live one is answered with its id (focused here, or a toast naming another window), otherwise it starts an ordinary agent tab — claude, or codex when that is the default agent — named Orchestrator, in the project's first folder, with no prompt. The tab arrives as an `open-session`, like a tab an agent opens.
- **Filled**, the dashed outline goes and the holder's own tab takes its place: moved first in `#tabs-list` (persisted like a drag), marked `.slot-tab`, sticky so a long strip never scrolls it away, and kept in **every** view while the slot is on. It stays a plain tab, with the plain tab menu; the slot only gives it its place. Rules for what an orchestrator does come later.
- **The marker** is `slot: {contextId, role}` on the shell entry. It is persisted, sent on the `session` message, and spread back by the tmux reattach. Closing the tab empties the slot. A closed holder restored after a new one has started comes back as an ordinary tab (`restoreSlot()`), so a project never has two.
- Switching the push button off makes the holder an ordinary tab, filtered like any other. Unlike a footer, a slot changes what the strip shows, so `setAdditive()` asks for a filter pass for a view with one.
- Code: `slotFor()` / `holdsSlot()` in `project-views.js`, the chrome in `public/js/tab-slot.js` (which imports neither views module; `app.js` injects the holder lookup and the pin, `TabManager.moveToFront()`), and the route in `mods/project-mods/tools.js`. Tests: `test/unit/tab-slot.test.js`, plus slot cases in `project-views.test.js` and `project-views-client.test.js`.

### Hiding autonomous tabs

```jsonc
// ~/.deepsteve/views/autonomous.json
{ "name": "Autonomous", "additive": true, "hideAutonomous": true }
```

- **`hideAutonomous: true`** is kept only on an additive view, so it is a switch that stacks with whichever view is selected, not a view you pick. While it is on, every autonomous tab ([sessions.md](sessions.md#autonomous)) is out of the strip in **every** view, All included (`tabInView()`). On and off is the additive views' own browser-wide preference, so one switch holds in every project.
- **It hides by the flag, not by a rule**, filed or not. A tab opened while a view is selected is filed into it and a filing beats the rules, so an `autonomous: false` rule would hide none of the tabs you opened in the view you work in.
- **While the project has any autonomous tabs**, `#view-autonomous-tab` sits at the head of the strip: a tab-shaped button (`project-views.js` draws it, outside `#tabs-list` like the cards tab), marked ◌, labelled **Autonomous**, with their number in this window. Pressing it switches the view off (the button reads pressed, `.pressed` — never `.active`, which `TabManager.setActive()` clears off every `.tab`), and pressing again switches it on. With none, that counter is not drawn. The view's ●/○ push button is in the bar always, like any additive view's.
- Being sent to a hidden autonomous tab (`revealTabView()`) switches the view off, as being sent to a hidden project agent shows the project agents.

### Launchers and superviews

Three flags belong to the view you look **at**, so they are dropped from an additive view, and each shows **only while its view is the selected one**:

```jsonc
// ~/.deepsteve/views/analytics.json — no `match`, so a tab is in it only if it opted in
{ "name": "Analytics", "icon": "📈", "launcher": true, "cards": true }
```

- **`launcher: true`** shows `#view-launch-btn`, **New Analytics tab**, beside the + (`index.html`; `project-views.js` draws it). It is the +'s own path (`quickNewSession`) with the filing passed by name, `views: {analytics: true}`, rather than read off the selection: the default agent, in the project's folder (the chooser for a multi-folder project), never a worktree.
- **`cards: true`** puts a **superview** at the head of the strip: `#view-cards-tab`, in `#tabs-list-wrapper` after `#views-toggle` and before `#tab-slot`, with the ▦ mark, the view's name and a count. Pressing it raises `#view-cards` over `#terminals`, a grid with one card per **agent** tab in the view (the strip as filtered, members only, so a slot holder kept in every view is not a card unless it was filed). Each card shows the tab's name and its **first prompt**. Clicking a card opens that tab the way clicking the tab would. While the grid is up no real tab reads as active, the terminal under it has lost focus, and the view footer is hidden. Switching to any tab, or selecting another view or project, takes the grid down. A reload starts with it down.
- **The first prompt** is `GET /api/project-views/cards?ids=a,b` → `{prompts: {[id]: {prompt, supported}}}` (`mods/project-mods/view-cards.js`). It is the first user text in the session's Claude Code transcript that `transcript-view.js` does not flag as meta, which rules out slash commands such as an inherited `/rc`, caveats, hook output, sidechains and compaction summaries. Only the head is read (four 512 KB windows at most). A found prompt is cached for good, keyed by transcript file. A tab with no prompt yet is asked about again every 5s while the grid is up. Claude-only: any other agent answers `supported: false`, and its card says so.
- Code: `launcherFor()` / `cardsFor()` / `isMember()` in `project-views.js`. The superview is `public/js/view-cards.js`, which imports neither views module (`app.js` injects the card list and `switchTo()` calls `dismiss()`). Tests: `test/unit/view-cards.test.js`, plus launcher cases in `project-views-client.test.js`.

### Task boards

```jsonc
// ~/.deepsteve/views/tasks.json — every running agent in the project, one card each
{ "name": "Tasks", "match": [{ "kinds": ["agent"] }], "tasks": true }
```

- **`tasks: true`** gives the view the other kind of superview: `#view-tasks-tab`, in the cards superview's place, with the ▥ mark, the view's name and the number of cards on the board. Pressing it raises `#view-tasks` over `#terminals`: a board of the project's **tasks**, drawn from the view's agent tabs (the same list the cards grid draws: the strip as filtered, agents, members). A view is a grid or a board, never both, so `tasks` drops `cards`, in one file or across two that share a slug. While the board is up it behaves like the grid: no real tab reads as active, the terminal has lost focus, the footer is hidden, and switching to any tab or another view or project takes it down.
- **Every tab is a card without being put there.** A tab in no group is a card of its own, titled with its **one-liner**: the header row's default chain, its Custom Label, else Claude Code's Summary, else the first line of its first prompt (`oneLiner()` in `public/js/one-liners.js`). These come from the cards superview's `GET /api/project-views/cards`; while the board is up, a tab missing its prompt or its title is asked about again every 5s, and one with both every 5 minutes (a `/clear` starts another conversation). **Overview mode** (⌘O) labels each tile's bar with the same one-liner, whether or not any view has a board, falling back to the tab's name for a tab with none (a plain terminal, a session not yet prompted); `app.js` keeps a second `createOneLiners()` cache for it, asked about as tabs are tiled and every 5s while the grid is up. Clicking the title renames the card, which **is** setting the tab's Custom Label (`PUT /api/project-views/custom-label/:id`), so the board and the header row always agree; emptying the field clears it. The `custom-label` ping updates every window's board.
- **Groups.** A group is a card with a name of its own over several tabs, a row per tab showing its one-liner. Dragging a card onto **another tab's card** makes one holding both, named with the target's one-liner and opened for editing. A tab is in **at most one** group, so a drop *moves* it: onto a group files it there, and onto **"Drop here to take it out of its group"**, the dashed card shown at the end of the board only while a grouped tab is dragged, gives it its own card again. A group a move empties is deleted (the store's rule, mirrored client-side by `applyMove()`). A group's title renames it on click (Enter or leaving the field saves, Escape cancels), and its × ungroups it, doing nothing else to its tabs.
- **Order and gestures.** The cards follow the strip's order, a group in its first tab's place; a group with none of its tabs here comes last. A tab's name is not drawn — the one-liner says what it is for — except as the hover text of its **Open** button, which opens it as clicking it in the strip would. A lone tab's whole card is what you drag and select; in a group, each row is. ⌘/Ctrl-click toggles a tab into the selection, ⇧-click extends it within one list (the lone tabs are one list, each group another), and a plain click lets go of it. Dragging any selected tab drags the whole selection. A title wraps to three lines rather than being cut off. Only our own drags are taken, so a dropped file still reaches file-drop.
- **The groups are the daemon's**, per project, in `~/.deepsteve/view-tasks.json` (`mods/project-mods/view-tasks.js`); a lone tab is stored nowhere. A session id means nothing on another machine, so they are never committed, and every window should see one board, so they are not client-side. Routes, all scoped by context id: `GET /api/project-views/tasks/:contextId`, `POST` there to create (`{title?, sessions?}`), `POST …/move` (`{sessions, to}`, where `to: null` means no group), and `PUT` / `DELETE …/:taskId`. Every write answers the project's whole list and pings `{type:'view-tasks', contextId}` on both channels; a window holding that board refetches. The board draws a write at once, then takes the daemon's answer; a failed write toasts and refetches.
- **Closed and other-window tabs.** A group keeps a session's id after its tab closes, so a reopened tab is back in it. The id is dropped only once the daemon has no record of the session at all (the retention sweep purged its tombstone), and only on a write, so a read never shrinks a board. Each id goes out marked `live`. The board draws only this window's tabs; a task's live tabs in another window are counted on its card ("+1 tab in another window"), and closed ones are not shown.
- Unrelated to the Tasks mod (`mods/tasks/`), which is a to-do list.
- Code: `tasksFor()` in `project-views.js`; the board is `public/js/view-tasks.js`, which imports neither views module (`app.js` injects the tab list, `hasTab`, `showToast`; `switchTo()` calls `dismiss()`). Tests: `test/unit/view-tasks.test.js` (the flag, the store, the routes, the board), plus a `tasksFor` case in `project-views-client.test.js`.

### Membership: rules plus filings

A tab is in a view when one of its rules matches, **or** when the tab has been filed there. A filing lives with the tab in the client session stores (`views: {slug: true | false}`, never committed); `false` takes a tab *out* of a view whose rules would otherwise include it, which is what lets "remove" mean something for a rule-matched tab. Ways a tab gets filed:

- **Opened in a view.** Every tab you open in a window while a view is selected — the + button, ⌘T, the issue picker, the empty state's "+ New" — joins it (`createSession(isNew)` and the other create paths call `activeJoins()`). Pinned background mod tabs don't: they are the project's, not yours.
- **By hand — the manual mode.** A tab's right-click **Views ▸** is a checklist of the project's views; ticking files it in, unticking takes it out, and **New view…** creates one and files the tab into it. The bar's **+ New view** creates a rule-less view; a view button's own right-click offers Rename and Delete. A view made in the UI is written to the repo of the tab you are looking at (else the project's first folder), with a toast saying to commit it.
- **By the agent that opened it.** `open_terminal`, `start_issue` and `create_display_tab` take an optional `view`: a slug files the new tab there, `"all"` files it nowhere. Without it, the new tab is filed into **every view its opener is in at that moment** — by filing or by rule — so an analytics agent's charts land in Analytics beside it. Exclusions are not inherited. `run_in_terminal`'s brief tab inherits too. The server only carries `openerId` and `view` on the `open-session` / `open-display-tab` message; the browser decides, because the opener's filings live there.

A tab focused while the selected view hides it (an agent's new tab, a jump, a rename that stops a name rule matching) moves the **view** — to the first one holding it, else All, with a toast — rather than snapping away from it. An empty view shows the ordinary empty-state screen.

### Agent surface

`create_project_view` (`name`, `slug?`, `icon?`, `order?`, `match?`, scoped like `create_project_mod` by `session_id` / `project`), `update_project_view` (`view` = the slug; `match` replaces the whole list), `delete_project_view`, `list_project_views` (`scope: "project" | "all"`). Writing `.deepsteve/views/<slug>.json` with your own tools works too; then call `refresh_project_mods`, which rescans views and now returns them as well. A landed merge refreshes on its own.

The same worktree trap as `create_project_mod`: from a worktree session the project resolves to the **main checkout**, so the tool writes there and the result carries a `worktreeNote` — that checkout is now dirty and `merge_worktree` will refuse it until the file is committed. To ship a view with your branch instead, write the file inside your worktree and commit it; it appears when the merge lands.

### Implementation notes

- **Server:** a "Project views" section of `mods/project-mods/tools.js`, not a sibling module — it shares `scan()`, `ensureScanned()`, `commit()` and `refresh()`, so `refresh_project_mods`, both merge funnels and the root-set rescan cover views with no wiring of their own, and the browser ping stays `{type:'project-mods'}`. The repo path is `projectViewsDir()` in `paths.js`. Routes: `GET /api/project-views` (every repo's, the client scopes), and for the manual mode `POST /api/project-views` (`{contextId, name, cwd?}` → a rule-less view), `PUT`/`DELETE /api/project-views/:id`. A view's id is derived like a mod's (`sha1(root, slug)`), but only the REST routes use it.
- **Client:** `public/js/project-views.js` owns the selection, membership, the toggle, the bar and the menus; like `project-mods.js` it never imports `context-views.js`. The filter itself stays in `applyFilter()`, which ANDs `cb.tabInView(id, ctx)` with the project match and reuses `.context-hidden`, so navigation, the arrows, timelapse and overview see one answer. **`render()` never applies the filter** — it is called *from* `onContextViewApplied` — only `refresh()`, `selectView()` and `setMembership()` ask for a pass. `revealTabContext()` settles the destination's view *before* `selectContext()` filters, or a remembered view that lacks the tab would snap away from it. Overview mode is keyed per project-and-view.
- **DeepSteve-wide views and footers:** `scan()` reads `globalViewsDir()` alongside the repos (`root`/`project` null, `global: true`, ids derived from a NUL-prefixed key so they can't collide with a repo's). The client's `mergeViews()` keeps only repo ids in `ids`, which is what Rename/Delete write. Everything that selects or filters reads `selectableViews()` — the list without the additive views — and `footerFor()` skips an additive view that is switched off. `footerFor(id)` in `project-views.js` answers from the views of the projects holding the tab (global ones included, by order), else the global ones alone for a tab in no project; `public/js/view-footer.js` draws the row and never imports `project-views.js` — `app.js` injects `footerFor`. Tests: `test/unit/view-footer.test.js`, plus global-view cases in `project-views-client.test.js`.
- **Not yet:** key bindings, tab counts on view buttons, views on `list_sessions` / `window.deepsteve`, and filings through "Reopen closed tab" or the restore modal (neither server record carries them).
- **Tests:** `test/unit/project-views.test.js` (validation, scan, tools, REST, the gate exemption), `test/unit/project-views-client.test.js` (scoping and merging, the membership truth table, storage, the chrome, filing, the re-entrancy rule), plus view cases in `context-views.test.js`, `session-stores.test.js`, `terminal-run-tool.test.js`, `display-tab-decision.test.js` and `theme-pane-parity.test.js`.

## Display tabs

A **display tab** is a one-shot agent-authored page that lives for the session — the throwaway
sibling of a project mod. `create_display_tab` / `update_display_tab` build one.

**They take `file_path`, not just inline HTML (#599).** The tools accept **exactly one** of `html` or `file_path` (both or neither → `isError`). `file_path` must be absolute (a leading `~/` is expanded), ≤5MB, and is read **once, as a snapshot** — the HTML is copied into `~/.deepsteve/display-tabs/<id>.html` exactly as an inline string would be, so later edits to the source file need another `update_display_tab`. Prefer it whenever the page already exists on disk: the model emits ~15 tokens instead of the whole document. An optional `replacements` map (`{"%%CHANNEL%%": "slot-ab3f9c12"}`) is applied server-side as **literal** find→replace (split/join, longest key first — `$&` in a value stays literal), so a file on disk can stay a reusable template. Display tabs are served same-origin (`GET /api/display-tab/:id`), so pages call back into deepsteve via `window.location.origin` or a relative `/api/...` URL — **never** a hard-coded port, and no port substitution is needed. Shared resolver: `resolveHtml()` in **`html-source.js`** (repo root, so it ships automatically); tests in `test/unit/display-tab-source.test.js`.

### Closing, locking and reopening (#715)

Closing a display tab asks nothing: a close is undoable, and a lock is how a page is kept. The
store is **`display-tab-registry.js`** (repo root; `test/unit/display-tab-registry.test.js`), and
server.js's `displayTabs` is its map.

- **On disk.** `display-tabs/<id>.html` holds open tabs, `display-tabs/closed/<id>.html` holds
  closed ones, and `display-tabs/index.json` holds each open tab's `{name, cwd, locked}` plus the
  closed stack.
- **Every close goes on the stack**: the user's ✕ (`DELETE /api/display-tab/:id`, which sends the
  tab's current name so a rename survives), an agent's `close_display_tab`, and a decision tab
  closing itself. The stack keeps the newest 20 for 7 days and survives a restart.
- **Reopen.** "Reopen closed tab" in the tab bar's right-click menu (and at the foot of every
  tab's menu) calls `POST /api/display-tabs/reopen`. It brings an entry back open **under the
  same id**, so the agent's `tab_id` works again.
  - With no body it reopens the newest entry. With `{id}` it reopens that entry, which is what each
    row of the item's submenu sends (#723).
  - The body is JSON, so the request needs `Content-Type: application/json`. Without it the global
    parser skips the body, and the newest tab comes back instead of the chosen one.
  - A non-string `id` is a 400.
  - The tab comes back in the response, never as an `open-display-tab` broadcast, because a window
    whose control socket isn't registered would drop the broadcast.
  - An empty stack, or an id no longer on it (another window reopened it, or it expired), answers
    200 `{id: null}`.
  - The registry only ever builds a path from an id it finds on the stack.
- **A reopened decision tab has no buttons.** `onDelete` forgot its record, and its
  `await_decision` already returned (the choice, or "closed" with none). Re-arm it with
  `update_display_tab` + `decision`.
- **Locks.** A plain boolean that anyone can toggle:
  - the user, from the tab's right-click menu (`POST /api/display-tab/:id/lock`);
  - an agent, through `locked` on `create_display_tab` / `update_display_tab` (lock-only with no
    page).
  - `deleteDisplayTab` refuses a locked tab, so every close path inherits it: the DELETE answers
    409, `close_display_tab` is an isError, and a decision tab's `close_on_decision` gives way.
  - A locked tab is exempt from the boot-time 7-day sweep, so one whose window is gone for good
    stays on disk until someone unlocks it.
  - It is protection against accidents, not a security boundary. Any same-origin page can call
    the route.
- **State reaches the browser as full state**: `{type:'display-tab-state', locked, closed}`.
  - `closed` is the stack itself, `[{id, name, closedAt}]` newest first, which the submenu lists.
    It was a count before #723.
  - It is sent on connect (ahead of the mods' `onConnect` and the pending-opens flush) and on every
    change. Every reopen call sends it, hit or miss, so a reopened tab leaves every window's list.
  - `setDisplayTabLocked` sends it synchronously, so a locked create has it on the wire ahead of
    its open.
- **No echo DELETE.** The browser's `close-display-tab` handler calls
  `killSession(id, { serverClosed: true })`, which skips both the lock check and the DELETE. The
  server already closed the tab, and an echo DELETE from each window could land after a reopen and
  close the tab again.

### Decision tabs (#716)

A display tab created or updated with a `decision` param gets a row of buttons along the bottom
whose click answers the **owning session** — as the result of its own `await_decision` call
wherever possible, typed in as a new prompt otherwise. The skill is
`skills/decision-tab.md`; the code is `mods/display-tab/` — `decision.js` (config normalizer,
prompt text, and a store at `statePath('display-tab-decisions.json')`), `tools.js` (the tools and
routes), and `decision-bar.js` (the in-page bar).

- **Inline by default.** A decision created without `separate_tab: true` is recorded `inline`
  and opens no tab: the server sends no `open-display-tab`, and the browser draws the page in a
  pane below the owner's terminal (`public/js/inline-decisions.js`). It is still a display tab
  underneath — the same page, injected bar, routes, close stack and `await_decision` — so only
  the browser's placement differs. `update_display_tab`'s re-arm keeps `inline`; a decision
  added to a plain tab, or to one reopened from the close stack, stays a tab. Every
  `decision-tabs` message carries `inline`: each inline record whose page still exists, answered
  or not, so an answered pane with `close_on_decision: false` can keep saying what was sent.
  - **Layout.** The pane is a child of the owner's `.terminal-container`, like Super view,
    so it hides with the tab. `.has-inline-decision` moves the container's `bottom` up and the
    pane hangs below it at `top: 100%`, so FitAddon (which measures the xterm element's parent)
    fits the terminal to the space left and the container's ResizeObserver refits on every
    change. The split is one fraction, `--ds-inline-decision-f` on `#terminals`, dragged from
    the pane's top edge and kept in localStorage. Overview mode hides the pane.
  - **Iframes are kept.** A later list adds and drops iframes but never reloads one it has, so
    picks the user made in the page survive. Only `update-display-tab` reloads it.
  - **The pane's ✕ is a tab's ✕**: the same `DELETE /api/display-tab/:id`, so it goes on the
    close stack and reopens as a tab with no buttons.
- **The owner is asking while a decision is open.** `syncOwnerAsking()` runs with every
  `decision-tabs` broadcast and as a browser connects, and calls the context's
  `setModAsking(owner, { kind: 'decision', text: prompt || name, fp })` for each session's newest
  open decision (null once none is left). Its tab gets the `?` and the "is asking" notification
  even while the agent sits inside `await_decision`, which reads as working. See
  [Asking](sessions.md#asking).
- **Owner.** `create_display_tab`'s `session_id` is recorded as the owner, and a decision is
  refused when it is not a live shell. `update_display_tab` with a `decision` replaces the buttons
  and re-arms the tab (`status: 'open'`) — the follow-up path; it needs `session_id` only to turn
  a plain tab into a decision tab.
- **The bar is injected at serve time**, through `registerDisplayTabHooks(name, { inject,
  onDelete, onConnect })` in `server.js`: `inject` rewrites the HTML on `GET /api/display-tab/:id`
  (after the audio detector), so `edit_display_tab` can never strip it; `onDelete` fires from
  `deleteDisplayTab`, which is how a user's ✕ (`DELETE /api/display-tab/:id`, owned by no mod)
  drops the record; `onConnect` returns a message for each control socket as it connects, sent
  **before** the pending-opens flush.
- **Every click carries the page's state (#721).** The bar sends `state` with every button,
  whatever `allow_note` says: `window.decisionState()` if the page defines one (a string, or
  anything JSON can carry); otherwise each localStorage key the page read or wrote and each
  filled form control outside the bar. The keys come from a `Storage.prototype` tracker that
  `injectDecisionBar` puts first in `<head>`, because the bar loads at the end of `<body>` and
  would miss the page reading its saved picks on load. `/decide` caps `state` at `MAX_STATE`
  (64 000 chars); `decidePrompt` prints it under "The page when they clicked:", apart from the
  typed note, and the log records only its length.
- **Routes.** `GET /api/display-tab/:id/decision` (read-only: config, status, `ownerAlive`),
  `POST /api/display-tab/:id/decide {index, note?, state?}` (behind `requireAllowedOrigin`), and
  `GET /api/decision-tabs` — deliberately not under `/api/display-tab/`, where server.js's `:id`
  route would take the word for an id.
- **A session's decisions are read from its conversation.** `GET /api/decision-tabs/session/:id`
  lists every decision the session asked, with its buttons and what was chosen: what Super
  view's Decisions button shows ([frontend.md](frontend.md#super-view-publicjssession-historyjs-672)). The store cannot
  answer that, because a decision's record goes when its tab closes and most close themselves on
  the click. `decision-history.js` reads both halves out of the transcript instead: the
  `create_display_tab` / `update_display_tab` call that asked, and the answer, which
  `parseDecidePrompt` (beside `decidePrompt`, so the two change together) reads back.
  - An answer is taken only from where one arrives (an `await_decision` result, a task
    notification, a typed prompt) and only for a tab a call in that file created. This repo's
    own docs and grep output quote the answer text.
  - Only `assistant` and `user` records are read. Claude Code also writes `api-request-blob`
    records that replay both, and reading those asks every question twice.
  - Asking again in a tab before an answer is the same question revised, not a second one.
  - A transcript is scanned once and then only for what was appended, in chunks with an await
    between them.
  - The daemon adds what the file cannot say yet about the newest question in a tab: that it is
    still `waiting`, and the last choice made there (`recentChoices`, in memory), since a typed
    answer reaches the conversation seconds after the click.
- **A tool result first.** Typing into Claude Code's composer means reading its screen to know
  when that is safe, and every new screen state it drew (a suggested prompt, a queued-messages
  hint, a draft) held a click until the person sent a message themselves. So the agent calls
  `await_decision(tab_id)` after creating the tab, and the click becomes that call's result.
  The limits a held call runs into, and what the config and `mcp-server.js` do about them, are
  in [agents.md](agents.md#claude-code-claude) under MCP. After 120 s Claude Code moves the call to
  the background and the turn ends; the click then wakes the idle session through Claude
  Code's own task notification, and the person can talk to the agent in the meantime. Held
  calls are Claude-only: any other agent is told to end its turn and gets the typed path.
- **Nothing is trusted to the transport.** `waiters` holds at most one call per tab: a second
  call replaces the first, because the model calls again after a dropped transport and the
  old request may be dead without a word. An answer handed to a call must then show up in the
  transcript (`answerInTranscript`: the `(tab id)] The user chose:` marker in a `tool_result` or
  a background `queue-operation`, stamped after the click) within 30 s, or it is typed instead.
  A click with no call holding goes into `unclaimed` for 10 s (Claude sessions only), where an
  `await_decision` arriving late, or calling again, claims it; a claim wins until the typing
  actually starts (`skipIf`), and `delivered` lets a later call say where the choice went.
- **Typed delivery** goes through `deliverPromptWhenReady` with `source: 'decision-tab'`, never
  `submitToShell`. `decide` refuses first, as Inbox's chat endpoint does: 409 `session-gone`
  (the FIFO drops a missing shell silently), 409 `session-blocked` when Inbox's `detectDialog`
  sees a modal and no call is holding (the choice would be typed into it), 409
  `already-decided`. The bar renders each state; an unanswered tab whose session ended stays
  open and says so — close paths are untouched.
- **Typed mid-turn** (`midTurn: true` on the FIFO). Every other prompt waits for the turn to
  end, and for a click that meant 26 s to 4½ min of latency behind a busy agent. Claude Code
  accepts a message entered while it works, queues it, and absorbs it at the next tool boundary
  with full user standing (recorded as a `queued_command` attachment, not a `user` record). So a
  `midTurn` delivery is gated on the **composer** instead: `servePendingDelivery` types only into
  one `readComposerDraft` reads as `''`, working or idle. A person's draft is **stashed**, not
  waited on (holding until they sent it left every click stuck behind the box): Claude Code's
  `chat:stash` (ctrl+s) empties the composer and restores the draft verbatim once our message
  submits. Once per delivery, and only into an empty slot (`hasStashedDraft`, the `› stashed`
  indicator) — a second stash replaces the first. A draft with the slot taken, a stash that did
  not empty the box, and `null` (a dialog, whose cursor would take the keystrokes) all hold, with
  no deadline. The draft is read with `linesSync(n, { skipDim: true })`: after a turn Claude Code
  draws a suggested next prompt in the empty composer in faint text, which as plain text is
  indistinguishable from a typed draft (typed text and paste markers are never faint). The queued-messages hint Claude Code shows in an emptied composer counts as empty,
  or back-to-back answers would stall on each other.
- **Why not a Claude Code channel.** `notifications/claude/channel` from our MCP server does
  reach a session mid-turn, including an HTTP server from `--mcp-config` — measured on 2.1.283.
  But the model treats a `<channel>` message as untrusted third-party content and declined to act
  on one, while it obeyed the same text typed. It also needs
  `--dangerously-load-development-channels`, whose confirmation dialog appears on every launch.
- **Decision Tab mode** (`public/js/decision-mode.js`). The server pushes `{type:'decision-tabs',
  tabs}` — tabs still waiting on an answer — on connect and on every change; `create_display_tab`
  sends it **before** the open, so a window already in the mode sees the new tab as a decision.
  `#decision-mode-btn` shows only while this window has one open. The mode marks every other tab
  `.decision-hidden` (which `getVisibleTabIds()` skips, so the strip's arrows and the ⌘-hold
  switcher step through decisions only; an inline decision counts as its owner's terminal tab), suspends the context filter via
  `isFilterSuspended`, and shows `#decision-inbox-empty` when none are left. Focus moving to a tab
  that is not a decision (a new terminal, a jump from a panel) leaves the mode, so nothing the
  user opened is ever hidden.
- **Not a human-approval gate.** Anything that can reach the daemon can POST a decision. Never
  gate a merge on one — that is `resultApprovedAt`'s job.
