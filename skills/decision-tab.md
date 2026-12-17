---
name: decision-tab
description: Put a decision in front of the user as a display tab with buttons — their click comes back to you as a tool result
argument-hint: [what needs deciding]
---

Build a **decision tab**: a display tab showing whatever the user needs to look at to decide — a diff summary, two options side by side, a mockup — with a **row of buttons along the bottom**. When the user clicks one, the choice comes back to *your* session as the result of `await_decision`, and you carry on with it. The decision is `$ARGUMENTS` when provided; otherwise it is whatever you are about to ask the user.

By default it is not a tab at all: it shows **inline, in a pane below your own terminal**, so the user reads it next to what you are doing. Pass `separate_tab: true` when the page needs the whole window.

Reach for it while you work, whenever a choice is easier to make by looking than by reading a terminal question. A decision tab is ephemeral: it lives as long as the decision needs it, and by default it closes itself once answered.

## Procedure

1. **Get your session id**: Call `mcp__deepsteve__get_my_session_id`. The tab's buttons answer *this* session, so it must be yours.

2. **Write the page**: a complete document starting with `<!DOCTYPE html>` with a `<head>` and `<body>`, CSS and JS inline — the same rules as any display tab (relative `/api/...` URLs, never a hard-coded port; `alert`/`confirm` are inert). Show what the decision is *about*. **Do not draw the buttons yourself** — the server adds the bar at the bottom of the page and pads the body so it never covers your content.
   - **If the page holds picks of its own** (chips, per-item choices, edits), define `window.decisionState = () => …` returning a string or a JSON-able object. The bar sends it with every button, as its own block under the choice — whether or not `allow_note` is set. Never add a send button of your own: a second way to answer is the one that loses the picks. A page without `decisionState` still sends what it keeps — every localStorage key it read or wrote, and every filled form control — but in-memory state reaches you only through `decisionState`.

3. **Create the tab** with `mcp__deepsteve__create_display_tab`:
   - `session_id`: from step 1
   - `html` (or `file_path`), and a short `name`
   - `separate_tab`: leave it out for the usual pane below your terminal. Set `true` for a page that needs the full window, such as a large mockup or a side-by-side comparison, and it opens as its own tab.
   - `decision`:
     - `buttons`: 1–6 of `{ label, sends?, style?, confirm? }`, left to right. `label` is the button text (keep it short). `sends` is what you receive if you need more than the label — e.g. `label: "Option B"`, `sends: "Use the queue-based design (option B)"`. `style` is `"primary"`, `"danger"` or `"default"`.
     - `prompt`: optional one-line question shown above the buttons.
     - `confirm`: `true` to ask "Send …?" in the page before any button submits; a button's own `confirm` overrides it. Use it for anything destructive or hard to undo.
     - `close_on_decision`: `true` by default — the tab closes itself once a choice is sent. Set `false` when the user should keep the page after answering, or you plan a follow-up question in the same tab.
     - `allow_note`: `true` adds a free-text field whose contents arrive with the choice.

4. **Wait with `mcp__deepsteve__await_decision`.** Tell the user in one line where the decision is waiting (below your terminal, or in the tab), then call it with the `tab_id` from step 3. It returns the choice: `[Decision tab "<name>" (<id>)] The user chose: …`, followed by `sends` and any note.
   - After two minutes Claude Code moves the call to the background. When that happens, **end your turn**: the choice wakes you when it arrives, and the user can talk to you meanwhile.
   - If the call fails with a connection or transport error, **call it again** with the same `tab_id`. Nothing is lost.
   - If it tells you the choice was already typed into your session, act on that message instead.

5. **Act on the choice** when it arrives. For a follow-up in the same tab (only if it is still open — `close_on_decision: false`, or the tab is locked), call `mcp__deepsteve__update_display_tab` with the `tab_id`, the new page, and a new `decision`; that replaces the buttons and re-arms the tab. An inline decision stays inline. Then call `await_decision` again.

6. **Clean up what you no longer need.** If the question stops mattering before the user answers (you found the answer yourself, or the task changed), close the tab with `mcp__deepsteve__close_display_tab` so it does not sit in their inbox. A decided tab you kept open is yours to close once you are done with it.

## What the user sees

- An inline decision is a pane under your terminal, with the page and its buttons. The terminal shrinks to make room and gets the space back once the pane closes. The user can drag the pane's top edge to resize it, or close it with its ✕, which sends you "closed without a choice". Several at once share the pane, with one chip per decision.
- The **Decisions** button in the tab strip appears while any decision is waiting. Clicking it switches the window into Decision Tab mode: only decision tabs are shown (for an inline decision, that is your terminal's tab), across every project, with ‹ › arrows to step between them, and an empty inbox once all are answered.
- If your session ends before they answer, the tab stays open and its bar says the session that asked has ended — nothing is delivered. If nothing is waiting in `await_decision` and your session is showing a permission dialog when they click, the bar asks them to answer that first.
- A click is not proof a person made it (anything that can reach the daemon can post one). Never use a decision tab as the gate for a merge or anything else that requires human approval — Inbox's result approval exists for that.
