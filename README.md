# Claude Code Organizer

A **TV-wall dashboard for running many coding-CLI sessions at once.** Every
session is a real CLI process (Claude Code, Codex, Gemini CLI, …) in a real
terminal, shown as a tile in a grid.
Click a tile to **zoom** into it full-screen and use it; press **Esc Esc** (or the
Back button) to pop back to the wall. Each tile has a **big name overlay** and a
**frame colored by status**, so a glance across the wall tells you which sessions
are working, which need you, and which are ready.

## Status colors

| Frame | Meaning |
|-------|---------|
| 🟡 yellow (pulsing) | **working** — a turn is running |
| 🔴 red (pulsing) | **needs you** — a permission / trust / confirmation prompt is waiting |
| 🔵 cyan (pulsing) | **done · review** — finished a turn; has fresh output to read |
| 🟢 green | **ready** — idle, never started (or cleared) |
| 🟥 dark red | **error** |
| ⚪ grey | starting / exited |

"Ready" vs "review" is the useful distinction: green means *idle and untouched*,
cyan means *it just finished work and is waiting for you to look*. (Review requires
hooks — see below — since only the `Stop` event marks "work just completed".)

## Run it

```bash
npm install        # one-time
npm start          # then open http://localhost:4317
```

Click **+ New Session**, pick a **CLI**, give it a name and a working directory,
and that CLI starts there as a real process. Open the page in any browser;
refresh anytime — running sessions reattach with their scrollback.

### Multiple CLIs

The picker in the New-session dialog lists every supported CLI that's actually
installed on your Mac — currently **Claude Code**, **Codex**, and **Gemini CLI**.
Each tile shows a corner badge (`CLAUDE CODE` / `CODEX` / …) so you can tell them
apart at a glance, and the choice is remembered through Duplicate and Restore.

CLIs that aren't on your `PATH` are hidden automatically. To register another
tool, add it to `CLI_DEFS` in `server.js`. Override any binary via env:

- Change the port: `CCO_PORT=5000 npm start`
- Point at specific binaries: `CCO_CLAUDE_CMD=/path/to/claude`,
  `CCO_CODEX_CMD=/path/to/codex`, `CCO_GEMINI_CMD=/path/to/gemini`
- Auto mode: new Claude sessions launch with `--permission-mode acceptEdits`
  (edits apply automatically; it still pauses for risky shell commands). Opt out
  with `CCO_AUTO_MODE=0 npm start`.

**Slash-command suggestions.** Type `/` in the batch command bar (select tiles to
open it) or while a session is zoomed, and a row of command chips filters live to
match — click one to insert it. The catalog is the same self-updating list behind
the **/ Commands** drawer (your user/project commands, skills, and plugins).

> Precise hook-based status (below) is Claude Code only; Codex/Gemini tiles use
> the always-on screen heuristic, so they still color blue/amber/green by output.

## Working the wall

The wall is built for monitoring many sessions and acting only when one needs you.

**Alerts (so you don't have to stare).** The 🔔 button in the top bar toggles
sound + desktop notifications (remembered per browser). When a tile flips to
**needs you**, you get a beep, a desktop notification, and a **browser-tab badge**
(`(2) ⚠ …`). First time you enable it, your browser will ask to allow
notifications.

**Filter chips / legend.** The chips along the top are both the legend and live
filters with counts — click **needs you** to show only tiles waiting on you,
**review** to show only just-finished ones, **All** to clear. Tiles also
**auto-sort** so the ones needing attention float to the top-left.

**Keyboard navigation.**

| Key | Action |
|-----|--------|
| `Alt`+`1`…`9` | Zoom the Nth tile (in on-screen order) |
| `Alt`+`0` | Pop back to the wall |
| `Alt`+`A` | Jump to the next tile needing attention (cycles) |
| `Esc Esc` | Pop back to the wall (single `Esc` still goes to `claude`) |

**Activity timers.** Each tile shows how long it's held its current state
("working · 12s", "ready · 3m").

**Duplicate.** The ⧉ button on a tile (hover to reveal) opens a new session in the
**same working directory**, named `… (2)`, `… (3)`, … — handy for running a second
agent on the same project.

**Batch actions.** `Alt`+click tiles (or the ▣ button) to select several, then use
the bottom command bar to **send a message to all**, **Approve** (a bare Enter to
clear pending prompts), or **Close** them — each guarded by a confirmation.

**Slash-command reference.** The **/ Commands** button in the top bar opens a
drawer listing every slash command available to you — your `~/.claude/commands`,
each live tile's project `.claude/commands`, your skills, enabled plugin commands,
and the CLI built-ins. It's **self-updating**: the server rescans disk on every
request and the drawer refetches while open, so commands you add show up without a
restart. Type to filter; click a command to **insert it into the zoomed session**
(it stops before the args so you can finish typing), or — with nothing zoomed —
copy it to the clipboard.

**Restore layout.** The server saves your live tiles' names + working directories
to `~/.claude/cco-layout.json` on every change. After a restart, click **↻ Restore**
to recreate them all.

**External notifier (e.g. iMessage).** Set `CCO_NOTIFY_CMD` to a shell command and
the server runs it whenever a tile flips to **needs you** or **error**, with
`CCO_TILE_NAME`, `CCO_TILE_STATUS`, `CCO_TILE_ID`, `CCO_TILE_CWD` in its environment.
Off unless set. Example (text yourself via Messages):

```bash
CCO_NOTIFY_CMD='osascript -e "tell application \"Messages\" to send \"🔴 $CCO_TILE_NAME needs you\" to buddy \"+15555550123\" of service 1"' npm start
```

## How status is detected

By default the dashboard reads each session's **live terminal screen** in the
browser and infers status (the live `(Ns · … tokens)` counter or "esc to interrupt"
→ working; a permission or trust prompt → needs you; otherwise → ready). This needs
zero configuration, but it's a 500 ms snapshot heuristic — it can lag a frame and
can't produce the **review** state. For accuracy, use hooks.

For **precise, instant** status, opt into Claude Code hooks:

```bash
npm run install-hooks      # adds HTTP hooks to ~/.claude/settings.json
npm run uninstall-hooks    # removes them again
```

The hooks POST lifecycle events (PreToolUse, Stop, Notification, …) to the local
dashboard, tagged per-tile via the `CCO_TILE_ID` env var the dashboard sets when it
launches a session. They are **safe for your normal `claude` usage**: sessions not
launched by the dashboard send no tile id and are ignored, and if the dashboard
isn't running the POST is a harmless non-blocking error. A backup of your settings
is written to `~/.claude/settings.json.cco-backup` on first install. When hooks are
present they override the screen heuristic for dashboard sessions, and a `Stop`
after real work resolves to the **review** (cyan) state rather than plain ready.

## How it works

- `server.js` — Node HTTP + WebSocket server. Spawns each chosen CLI in a PTY
  (`node-pty`), streams output to the browser, keeps ~200 KB of scrollback per
  session for instant replay, accepts hook events at `POST /hook`, persists the
  live layout to `~/.claude/cco-layout.json` (served at `GET /layout`), serves the
  live slash-command catalog at `GET /commands` (rescanned from disk each request),
  and runs the optional `CCO_NOTIFY_CMD` on attention/error flips.
- `public/index.html` — the UI. One `xterm.js` terminal per session in a CSS grid;
  tiles are scaled down to fit and scaled up on zoom (no reflow). Status is computed
  from the xterm screen buffer, or driven by server hook events when installed.
  Also handles alerts, filtering/auto-sort, keyboard nav, activity timers, and the
  batch command bar.
- `install-hooks.js` — idempotent, reversible hook installer.

### Notes / limits

- Sessions are children of the server process; stopping the server stops the
  sessions. The browser can reconnect freely while the server runs.
- `node-pty` ships a `spawn-helper` binary that must be executable; the server
  `chmod +x`'s it on startup in case an installer's allow-scripts policy skipped
  node-pty's post-install step.
