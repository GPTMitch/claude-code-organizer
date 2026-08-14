#!/usr/bin/env node
'use strict';

/**
 * Claude Code Organizer — backend
 *
 * Spawns `claude` CLI instances in real PTYs, streams them to the browser over
 * WebSocket, and tracks a per-session status used to color each tile's frame.
 *
 * Status signal sources (in priority order):
 *   1. Claude Code HTTP hooks  -> POST /hook  (precise; opt-in via `npm run install-hooks`)
 *   2. PTY output heuristic     -> always on  (good enough to glance "is it busy / does it want me")
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync, execFile } = require('child_process');

// node-pty ships a `spawn-helper` binary that must be executable. Some installers
// (e.g. allow-scripts policies) skip node-pty's post-install chmod, which makes
// every spawn fail with "posix_spawnp failed". Self-heal before requiring it.
(function ensureSpawnHelperExecutable() {
  const base = path.join(__dirname, 'node_modules', 'node-pty', 'prebuilds');
  try {
    for (const dir of fs.readdirSync(base)) {
      const helper = path.join(base, dir, 'spawn-helper');
      try { fs.chmodSync(helper, 0o755); } catch (_) {}
    }
  } catch (_) {}
})();

const pty = require('node-pty');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.CCO_PORT || 4317);
const PUBLIC_DIR = path.join(__dirname, 'public');

// Optional: a shell command run when a tile flips to "needs you" / error, so the
// user can wire an iMessage/Slack/desktop ping. Off unless CCO_NOTIFY_CMD is set.
// The command receives CCO_TILE_NAME / CCO_TILE_STATUS / CCO_TILE_ID / CCO_TILE_CWD.
const NOTIFY_CMD = process.env.CCO_NOTIFY_CMD || '';

// Last-known wall layout (names + cwds of live tiles), so a fresh server can
// offer "restore last layout" after a restart. Written on every create/remove.
const LAYOUT_FILE = path.join(os.homedir(), '.claude', 'cco-layout.json');

// Common locations where CLIs live, so the PTY children can find git/node/etc.
const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')];
const CHILD_PATH = Array.from(new Set([...(process.env.PATH || '').split(':'), ...EXTRA_PATH].filter(Boolean))).join(':');

// node-pty's posix_spawnp uses the server process's (often minimal) PATH, so
// resolve a CLI command to an absolute path up front. Returns '' if not found,
// which is how we tell whether a given CLI is actually installed on this Mac.
function resolveCmd(cmd) {
  if (!cmd) return '';
  if (cmd.includes('/')) return fs.existsSync(cmd) ? cmd : '';
  try {
    const found = execSync(`command -v ${cmd}`, { encoding: 'utf8', env: { ...process.env, PATH: CHILD_PATH } }).trim();
    if (found) return found;
  } catch (_) {}
  for (const dir of EXTRA_PATH) {
    const p = path.join(dir, cmd);
    if (fs.existsSync(p)) return p;
  }
  return '';
}

// The CLIs a tile can launch. Each tile spawns one of these in its own PTY. To
// add another coding CLI, append it here (optionally overriding its binary via
// env); it appears in the New-session picker automatically once it's on PATH.
//   hooks: true  -> emits Claude Code HTTP status hooks (precise tile status);
//                   others fall back to the client-side screen heuristic.
//   defaultArgs  -> args always passed to that CLI.
//   autoArgs     -> args that put the CLI in "auto mode" (no permission prompts).
//                   Applied to every new session unless CCO_AUTO_MODE=0. Only
//                   set for CLIs whose auto flag we know, so we never spawn a
//                   binary with a flag it doesn't understand. NOTE: an explicit
//                   --permission-mode flag OVERRIDES ~/.claude/settings.json's
//                   permissions.defaultMode, so passing acceptEdits here would
//                   silently downgrade the bypassPermissions default.
const AUTO_MODE = process.env.CCO_AUTO_MODE !== '0';
const CLI_DEFS = [
  { key: 'claude', label: 'Claude Code', cmd: process.env.CCO_CLAUDE_CMD || 'claude', hooks: true,  defaultArgs: [], autoArgs: ['--dangerously-skip-permissions'] },
  { key: 'codex',  label: 'Codex',       cmd: process.env.CCO_CODEX_CMD  || 'codex',  hooks: false, defaultArgs: [], autoArgs: [] },
  { key: 'gemini', label: 'Gemini CLI',  cmd: process.env.CCO_GEMINI_CMD || 'gemini', hooks: false, defaultArgs: [], autoArgs: [] },
];

// Resolve each CLI's binary once at startup and remember which are present.
const CLIS = CLI_DEFS.map((c) => ({ ...c, bin: resolveCmd(c.cmd) }));
const CLI_BY_KEY = new Map(CLIS.map((c) => [c.key, c]));
const DEFAULT_CLI = (CLI_BY_KEY.get('claude') && CLI_BY_KEY.get('claude').bin)
  ? 'claude'
  : (CLIS.find((c) => c.bin) || {}).key || 'claude';
// Resolve a requested CLI key to an installed def, falling back to the default.
function resolveCli(key) {
  const want = CLI_BY_KEY.get(key);
  if (want && want.bin) return want;
  const def = CLI_BY_KEY.get(DEFAULT_CLI);
  return def && def.bin ? def : null;
}
const COLS = Number(process.env.CCO_COLS || 110);
const ROWS = Number(process.env.CCO_ROWS || 32);
const SCROLLBACK_LIMIT = 200 * 1024; // bytes of recent output kept per session for replay

// The Organizer is typically launched from inside a Claude Code session, so
// process.env carries that session's nesting markers. Passed through to a
// spawned `claude`, they make it flag itself a *child* session — which
// suppresses the top-level ~/.claude/projects transcript (and everything that
// keys off it). Strip them so each tile boots as a genuine top-level CLI
// session that writes its own transcript and renders its own status line.
const CC_NESTING_VARS = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SESSION_ID'];

// The agency layer: durable agent identity, the shared bus, and the guard that
// keeps this 8 GB machine out of swap.
const agentRegistry = require('./src/agents/registry');
const agencyDb = require('./src/bus/db');
const { buildAgentLaunch, checkCapacity } = require('./src/agency/spawn');

/** @type {Map<string, Session>} */
const sessions = new Map();
/** @type {Set<import('ws').WebSocket>} */
const clients = new Set();

let idCounter = 1;
const newId = () => `s${idCounter++}_${Date.now().toString(36)}`;

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

function createSession({ name, cwd, args, cli, agent: agentSlug }) {
  const id = newId();
  const home = os.homedir();

  // An agent-backed tile takes its model, prompt, workspace and MCP wiring from
  // the manifest — the durable identity — rather than from whatever was typed
  // into the New-session dialog.
  let agent = null;
  let launch = null;
  if (agentSlug) {
    agent = agentRegistry.loadAgent(agentSlug);
    if (!agent) {
      broadcast({ t: 'spawn_error', message: `Unknown agent "${agentSlug}".` });
      return null;
    }
    const live = [...sessions.values()].filter((s) => s.agent && !s.exited).length;
    const capacity = checkCapacity(live);
    if (!capacity.ok) {
      broadcast({ t: 'spawn_error', message: `Cannot start ${agent.name}: ${capacity.reason}` });
      return null;
    }
  }

  let workdir = (agent && agent.workspace) || (cwd && cwd.trim()) || home;
  workdir = workdir.replace(/^~(?=$|\/)/, home);
  if (!fs.existsSync(workdir)) workdir = home;

  const def = resolveCli((agent && agent.cli) || cli);
  if (!def) {
    broadcast({ t: 'spawn_error', message: `CLI "${cli || DEFAULT_CLI}" is not installed or not on PATH.` });
    return null;
  }

  if (agent) {
    launch = buildAgentLaunch(agent, { cliKey: def.key, busUrl: `http://127.0.0.1:${PORT}`, tileId: id });
    for (const w of launch.warnings) broadcast({ t: 'spawn_error', message: `${agent.name}: ${w}` });
  }

  const env = Object.assign({}, process.env, {
    PATH: CHILD_PATH,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    CCO_TILE_ID: id,
    CCO_HOOK_URL: `http://127.0.0.1:${PORT}/hook`,
    FORCE_COLOR: '3',
  }, (launch && launch.env) || {});
  // Boot as a real top-level CLI session, not a nested child (see CC_NESTING_VARS).
  for (const k of CC_NESTING_VARS) delete env[k];

  const extraArgs = [
    ...(def.defaultArgs || []),
    // An agent's permission posture comes from its manifest, so AUTO_MODE's
    // blanket --dangerously-skip-permissions must not be layered on top of it.
    ...(AUTO_MODE && !agent ? (def.autoArgs || []) : []),
    ...((launch && launch.args) || []),
    ...(Array.isArray(args) ? args : []),
  ];
  let term;
  try {
    term = pty.spawn(def.bin, extraArgs, {
      name: 'xterm-256color',
      cols: COLS,
      rows: ROWS,
      cwd: workdir,
      env,
    });
  } catch (err) {
    broadcast({ t: 'spawn_error', message: `Could not start "${def.bin}" in ${workdir}: ${err.message}` });
    return null;
  }

  const session = {
    id,
    name: name && name.trim() ? name.trim() : (agent ? agent.name : `Session ${idCounter - 1}`),
    cwd: workdir,
    cli: def.key,
    agent: agent ? agent.slug : null,
    pty: term,
    status: 'starting',
    statusFromHook: false,
    didWork: false,
    scrollback: [],
    scrollbackBytes: 0,
    recentText: '',
    lastBusyTs: 0,
    cols: COLS,
    rows: ROWS,
    exited: false,
  };
  sessions.set(id, session);

  term.onData((data) => {
    appendScrollback(session, data);
    broadcast({ t: 'data', id, data });
  });

  term.onExit(({ exitCode }) => {
    session.exited = true;
    setStatus(session, 'exited');
    broadcast({ t: 'exit', id, code: exitCode });
    saveLayout();
  });

  broadcast({ t: 'created', session: publicSession(session), scrollback: '' });
  saveLayout();
  return session;
}

/**
 * Tell a freshly spawned worker which task it owns.
 *
 * Without this the loop has a hole that looks like success: the dispatcher
 * creates the task, the worker process really starts, the bus records the
 * spawn — and the task sits `open` forever, because the tile boots to an empty
 * prompt and nobody ever told it what to do. Spawning an agent and assigning it
 * work are two different things.
 *
 * The CLI needs a moment before it will accept input, so wait for it to produce
 * output (it has drawn its prompt) and then settle briefly. Fires at most once.
 */
function handOffTask(session, taskId) {
  let sent = false;
  const deliver = () => {
    if (sent || session.exited) return;
    sent = true;
    session.pty.write(
      `Your task is #${taskId}. Claim it with task_claim, read the brief it returns, `
      + `do the work, then report the result with task_complete. `
      + `Post anything the other agents need to #dispatch as you go.`
    );
    // Enter goes in a SEPARATE write. A single burst ending in \r is handled as
    // a paste by the CLI's input widget, so the newline lands inside the text
    // box and the instruction sits there unsubmitted — the tile looks like it
    // received the work and silently never starts it.
    setTimeout(() => { if (!session.exited) session.pty.write('\r'); }, 600);
  };
  const sub = session.pty.onData(() => {
    if (sub && sub.dispose) sub.dispose();
    setTimeout(deliver, 2500);
  });
  // Backstop: if the CLI prints nothing at all, still hand off rather than
  // leaving a worker idling next to a task that will never be claimed.
  setTimeout(deliver, 15000);
}

// An agent session went idle while still holding a claimed task. Record it on
// the bus; never fabricate a completion. Best-effort — a bus failure must not
// disturb the wall.
function noteStalledTask(session) {
  if (!session.agent) return;
  try {
    const task = agencyDb.taskForSession(session.id);
    if (!task) return;
    const event = agencyDb.appendEvent({
      channel: task.channel, author: session.agent, kind: 'task_stalled',
      body: { taskId: task.id, title: task.title, note: 'agent went idle without reporting this task complete' },
      ref: String(task.id),
    });
    broadcast({ t: 'bus', event });
  } catch (_) { /* ignore */ }
}

// Persist the current live tiles (name + cwd) so the wall can be rebuilt after
// a restart. Best-effort: failures here must never disrupt a session.
function saveLayout() {
  try {
    const list = [];
    for (const s of sessions.values()) if (!s.exited) list.push({ name: s.name, cwd: s.cwd, cli: s.cli, agent: s.agent || null });
    fs.mkdirSync(path.dirname(LAYOUT_FILE), { recursive: true });
    fs.writeFileSync(LAYOUT_FILE, JSON.stringify({ savedAt: new Date().toISOString(), sessions: list }, null, 2));
  } catch (_) {}
}

// Fire the optional external notifier (CCO_NOTIFY_CMD) on an attention/error flip.
function notifyExternal(session, status) {
  if (!NOTIFY_CMD) return;
  try {
    execFile('/bin/sh', ['-c', NOTIFY_CMD], {
      timeout: 10000,
      env: Object.assign({}, process.env, {
        CCO_TILE_NAME: session.name,
        CCO_TILE_STATUS: status,
        CCO_TILE_ID: session.id,
        CCO_TILE_CWD: session.cwd,
      }),
    }, () => {});
  } catch (_) {}
}

function appendScrollback(session, data) {
  session.scrollback.push(data);
  session.scrollbackBytes += Buffer.byteLength(data);
  while (session.scrollbackBytes > SCROLLBACK_LIMIT && session.scrollback.length > 1) {
    const removed = session.scrollback.shift();
    session.scrollbackBytes -= Buffer.byteLength(removed);
  }
}

function killSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  try { s.pty.kill(); } catch (_) {}
  sessions.delete(id);
  broadcast({ t: 'removed', id });
  saveLayout();
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

// 'review' = idle, but the session just *finished work* and has fresh output to
// read — distinct from a session that's idle because it never started.
const VALID_STATUS = new Set(['starting', 'working', 'idle', 'attention', 'error', 'exited', 'review']);

function setStatus(session, status, fromHook) {
  if (!VALID_STATUS.has(status)) return;
  if (fromHook) session.statusFromHook = true;
  if (session.exited && status !== 'exited') return;
  if (status === 'working') session.didWork = true;
  if (session.status === status) return;
  session.status = status;
  broadcast({ t: 'status', id: session.id, status });
  if (status === 'attention' || status === 'error') notifyExternal(session, status);
}

// Status is computed two ways:
//   - Client-side from the live xterm screen (default; see public/index.html).
//   - Server-side from Claude Code HTTP hooks (precise; opt-in). Hook events
//     arrive at POST /hook and override the client heuristic for that tile.
// Map a Claude Code hook event -> tile status.
function statusFromHookEvent(event) {
  switch (event) {
    case 'Notification':
    case 'PermissionRequest':
    case 'Elicitation':
      return 'attention';
    case 'Stop':
    case 'SessionEnd':
      return 'idle';
    case 'StopFailure':
    case 'PostToolUseFailure':
      return 'error';
    case 'UserPromptSubmit':
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolBatch':
    case 'MessageDisplay':
    case 'SubagentStart':
    case 'SubagentStop':
    case 'SessionStart':
      return 'working';
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Serialization / transport
// ---------------------------------------------------------------------------

function publicSession(s) {
  return { id: s.id, name: s.name, cwd: s.cwd, cli: s.cli, agent: s.agent || null, status: s.status, cols: s.cols, rows: s.rows, exited: s.exited };
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function broadcast(obj) {
  const msg = JSON.stringify(obj);
  for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(msg);
}

// ---------------------------------------------------------------------------
// Slash-command discovery
// ---------------------------------------------------------------------------
//
// Mirrors how Claude Code resolves `/commands`: built-ins, user + project
// `.claude/commands/*.md`, user skills, and enabled plugin commands. Rescanned
// on each /commands request, so the dashboard's list self-updates without a
// restart whenever the user edits any of these on disk.

// Built-in slash commands ship inside the CLI (not on disk), so they're listed
// statically. Kept short and stable — the dynamic value is the on-disk sources.
const BUILTIN_COMMANDS = [
  ['/help', 'List available commands and usage'],
  ['/clear', 'Clear the conversation history'],
  ['/compact', 'Summarize and compact the conversation'],
  ['/config', 'Open the settings / config panel'],
  ['/model', 'Switch the active model'],
  ['/agents', 'Manage custom subagents'],
  ['/mcp', 'Manage MCP server connections'],
  ['/memory', 'Edit CLAUDE.md memory files'],
  ['/permissions', 'View and edit tool permissions'],
  ['/hooks', 'Configure lifecycle hooks'],
  ['/init', 'Generate a CLAUDE.md for this project'],
  ['/review', 'Review a pull request'],
  ['/resume', 'Resume a previous session'],
  ['/cost', 'Show token usage and cost'],
  ['/status', 'Show session and account status'],
  ['/doctor', 'Diagnose the installation'],
  ['/login', 'Log in to your account'],
  ['/logout', 'Log out'],
  ['/add-dir', 'Add a working directory'],
  ['/vim', 'Toggle vim editing mode'],
  ['/context', 'Visualize current context usage'],
  ['/usage', 'Show plan usage and rate limits'],
  ['/export', 'Export the conversation to a file or clipboard'],
  ['/rewind', 'Rewind the conversation to an earlier point'],
  ['/todos', 'List the current to-do items'],
  ['/bug', 'Report a bug to Anthropic'],
  ['/pr-comments', 'Fetch and view pull request comments'],
  ['/release-notes', 'Show Claude Code release notes'],
  ['/output-style', 'Switch the output style'],
  ['/statusline', 'Configure the status line'],
  ['/terminal-setup', 'Install terminal key bindings'],
  ['/ide', 'Connect to an IDE integration'],
  ['/privacy-settings', 'View and edit privacy settings'],
  ['/upgrade', 'Upgrade to a higher plan'],
  ['/fast', 'Toggle fast mode (Opus with faster output)'],
];

// Minimal frontmatter reader: pulls top-of-file `key: value` pairs from a
// `---`-fenced block, handling folded (`>`)/literal (`|`) multi-line scalars
// well enough for command and SKILL.md headers.
function parseFrontmatter(text) {
  const out = {};
  if (!text.startsWith('---')) return out;
  const end = text.indexOf('\n---', 3);
  if (end === -1) return out;
  const lines = text.slice(text.indexOf('\n') + 1, end).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z0-9_-]+):\s?(.*)$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (val === '>' || val === '|' || val === '>-' || val === '|-') {
      const parts = [];
      while (i + 1 < lines.length && (lines[i + 1].trim() === '' || /^\s+\S/.test(lines[i + 1]))) {
        parts.push(lines[++i].trim());
      }
      val = parts.join(' ').trim();
    }
    out[key] = val.replace(/^["']|["']$/g, '');
  }
  return out;
}

// Read a command markdown file -> { description, argHint }.
function readCommandMeta(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return { description: '', argHint: '' }; }
  const fm = parseFrontmatter(text);
  let description = fm.description || '';
  if (!description) {
    // Fall back to the first non-heading, non-frontmatter line of prose.
    const body = text.startsWith('---') ? text.slice(text.indexOf('\n---', 3) + 4) : text;
    const line = body.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#') && !l.startsWith('---'));
    description = line || '';
  }
  if (description.length > 160) description = description.slice(0, 157) + '…';
  return { description, argHint: fm['argument-hint'] || '' };
}

// Read the full "profile" of a command markdown file -> { body, frontmatter,
// description, argHint }. Unlike readCommandMeta this keeps the whole prose body
// and an untruncated description, for the detail/profile view in the drawer.
function readCommandDetail(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  const fm = parseFrontmatter(text);
  let body = text;
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end !== -1) body = text.slice(end + 4);
  }
  return {
    frontmatter: fm,
    body: body.trim(),
    description: fm.description || '',
    argHint: fm['argument-hint'] || '',
  };
}

// Some of these trees are symlinked (e.g. skills/memory into an Obsidian vault),
// so resolve through symlinks rather than trusting Dirent.isDirectory().
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } }

// Walk a commands dir, mapping nested files to `/dir:name` namespacing like the CLI.
function scanCommandDir(dir, prefix) {
  const cmds = [];
  let stack = [{ abs: dir, ns: '' }];
  while (stack.length) {
    const { abs, ns } = stack.pop();
    let dirents = [];
    try { dirents = fs.readdirSync(abs, { withFileTypes: true }); } catch (_) { continue; }
    for (const d of dirents) {
      const full = path.join(abs, d.name);
      if (d.isDirectory() || (d.isSymbolicLink() && isDir(full))) { stack.push({ abs: full, ns: ns ? ns + ':' + d.name : d.name }); continue; }
      if (!d.name.endsWith('.md')) continue;
      const base = d.name.slice(0, -3);
      const name = '/' + (ns ? ns + ':' + base : base);
      const meta = readCommandMeta(full);
      cmds.push({ name: prefix ? prefix + name : name, description: meta.description, argHint: meta.argHint, file: full });
    }
  }
  return cmds.sort((a, b) => a.name.localeCompare(b.name));
}

// Scan a skills dir (each subdir holding a SKILL.md) -> command-style entries.
// Used for both ~/.claude/skills and each plugin's own skills/ dir.
function scanSkillsDir(dir) {
  const cmds = [];
  let dirents = [];
  try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return cmds; }
  for (const d of dirents) {
    const full = path.join(dir, d.name);
    if (!(d.isDirectory() || (d.isSymbolicLink() && isDir(full)))) continue;
    const skillFile = path.join(full, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    let fm = {};
    try { fm = parseFrontmatter(fs.readFileSync(skillFile, 'utf8')); } catch (_) {}
    let description = fm.description || '';
    if (description.length > 160) description = description.slice(0, 157) + '…';
    cmds.push({ name: '/' + (fm.name || d.name), description, argHint: '', file: skillFile });
  }
  return cmds.sort((a, b) => a.name.localeCompare(b.name));
}

// Enumerate every installed plugin across all marketplaces -> { name, dir }.
// We list them all rather than only `enabledPlugins`, since the dashboard is a
// reference of what's available on disk, not what a given session has enabled.
function listInstalledPlugins() {
  const out = [];
  const mktRoot = path.join(os.homedir(), '.claude', 'plugins', 'marketplaces');
  let mkts = [];
  try { mkts = fs.readdirSync(mktRoot); } catch (_) { return out; }
  for (const m of mkts) {
    for (const sub of ['plugins', 'external_plugins']) {
      const base = path.join(mktRoot, m, sub);
      let plugins = [];
      try { plugins = fs.readdirSync(base, { withFileTypes: true }); } catch (_) { continue; }
      for (const p of plugins) {
        const full = path.join(base, p.name);
        if (!(p.isDirectory() || (p.isSymbolicLink() && isDir(full)))) continue;
        out.push({ name: p.name, dir: full });
      }
    }
  }
  return out;
}

// Both plugin commands (commands/*.md) and plugin skills (skills/*/SKILL.md).
function scanPluginCommands() {
  const groups = [];
  for (const plugin of listInstalledPlugins()) {
    const cmds = scanCommandDir(path.join(plugin.dir, 'commands'), '');
    if (cmds.length) groups.push({ source: 'plugin: ' + plugin.name, commands: cmds });
    const skills = scanSkillsDir(path.join(plugin.dir, 'skills'));
    if (skills.length) groups.push({ source: 'plugin skills: ' + plugin.name, commands: skills });
  }
  return groups;
}

// Read the first `bytes` of a file without slurping the whole thing — session
// transcripts can be many MB and we only need the early `cwd` record.
function readHead(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.slice(0, n).toString('utf8');
  } catch (_) {
    return '';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

// Every project Claude Code has session history for. The ~/.claude/projects dir
// names are lossy (both `/` and `-` encode to `-`), so recover the true cwd from
// the `cwd` recorded inside a session transcript.
function knownProjectCwds() {
  const out = [];
  const root = path.join(os.homedir(), '.claude', 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return out; }
  for (const d of dirs) {
    if (!(d.isDirectory() || (d.isSymbolicLink() && isDir(path.join(root, d.name))))) continue;
    const pdir = path.join(root, d.name);
    let files = [];
    try { files = fs.readdirSync(pdir).filter((f) => f.endsWith('.jsonl')); } catch (_) { continue; }
    for (const f of files) {
      const head = readHead(path.join(pdir, f), 32768);
      const line = head.split('\n').find((l) => l.includes('"cwd"'));
      if (!line) continue;
      try { const o = JSON.parse(line); if (o.cwd) { out.push(o.cwd); break; } } catch (_) {}
    }
  }
  return out;
}

// Build the grouped command catalog. Project commands cover currently-live tiles
// first, then every other project with session history, so the list is a
// comprehensive reference rather than only what's reachable this instant.
function scanCommands() {
  const groups = [];

  const userCmds = scanCommandDir(path.join(os.homedir(), '.claude', 'commands'), '');
  if (userCmds.length) groups.push({ source: 'user', commands: userCmds });

  const seenCwd = new Set();
  const addProject = (cwd, live) => {
    if (!cwd || seenCwd.has(cwd)) return;
    seenCwd.add(cwd);
    const cmds = scanCommandDir(path.join(cwd, '.claude', 'commands'), '');
    if (cmds.length) groups.push({ source: 'project: ' + path.basename(cwd) + (live ? ' (live)' : ''), commands: cmds });
  };
  for (const s of sessions.values()) { if (!s.exited) addProject(s.cwd, true); }
  for (const cwd of knownProjectCwds()) addProject(cwd, false);

  const skills = scanSkillsDir(path.join(os.homedir(), '.claude', 'skills'));
  if (skills.length) groups.push({ source: 'skills', commands: skills });

  groups.push(...scanPluginCommands());

  groups.push({ source: 'built-in', commands: BUILTIN_COMMANDS.map(([name, description]) => ({ name, description, argHint: '' })) });

  return groups;
}

// ---------------------------------------------------------------------------
// Usage gauges — % of the rolling 5-hour limit used, per CLI account.
//   • Claude: the same number `/usage` shows, from the OAuth usage endpoint
//     (token read from the macOS Keychain).  five_hour.utilization is a percent.
//   • Codex:  recorded straight into its session logs — the newest rollout's
//     last `rate_limits.primary.used_percent` (window_minutes 300 = 5h).
// Both are account-wide (shared by every session of that CLI), so this is one
// gauge per CLI, not per tile. Cached briefly so polling is cheap.
// ---------------------------------------------------------------------------

const https = require('https');

let _usageCache = { at: 0, data: null };
const USAGE_TTL_MS = 20000;

function readClaudeToken() {
  try {
    const blob = execFileSyncSafe('security', [
      'find-generic-password', '-s', 'Claude Code-credentials', '-w',
    ]);
    if (!blob) return null;
    const d = JSON.parse(blob);
    const c = d.claudeAiOauth || d;
    return c.accessToken || null;
  } catch (_) { return null; }
}

function execFileSyncSafe(cmd, args) {
  try { return execSync([cmd, ...args.map((a) => `'${String(a).replace(/'/g, "'\\''")}'`)].join(' '), { encoding: 'utf8' }); }
  catch (_) { return ''; }
}

function fetchClaudeUsage() {
  return new Promise((resolve) => {
    const token = readClaudeToken();
    if (!token) return resolve(null);
    const req = https.request('https://api.anthropic.com/api/oauth/usage', {
      method: 'GET',
      headers: {
        authorization: 'Bearer ' + token,
        'anthropic-beta': 'oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
        'user-agent': 'claude-cli/cco',
      },
      timeout: 8000,
    }, (r) => {
      let body = '';
      r.on('data', (c) => { body += c; });
      r.on('end', () => {
        try {
          const j = JSON.parse(body);
          const win = (w) => (w && typeof w.utilization === 'number')
            ? { pct: Math.round(w.utilization), resetsAt: w.resets_at || null } : null;
          const fiveHour = win(j.five_hour);
          if (!fiveHour) return resolve(null);
          resolve({ fiveHour, weekly: win(j.seven_day) });
        } catch (_) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

function fetchCodexUsage() {
  try {
    const root = path.join(os.homedir(), '.codex', 'sessions');
    let newest = null, newestM = 0;
    (function walk(dir) {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) {
          const m = fs.statSync(p).mtimeMs;
          if (m > newestM) { newestM = m; newest = p; }
        }
      }
    })(root);
    if (!newest) return null;
    // Scan the tail — rate_limits events are sprinkled throughout; the last wins.
    const fd = fs.openSync(newest, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const text = buf.toString('utf8');
    // Match the whole rate_limits object (one level of nested {…} for the windows).
    const matches = text.match(/"rate_limits":\{(?:[^{}]|\{[^{}]*\})*\}/g);
    if (!matches || !matches.length) return null;
    const last = matches[matches.length - 1];
    const win = (key) => {
      const m = last.match(new RegExp('"' + key + '":\\{([^}]*)\\}'));
      if (!m) return null;
      const pct = m[1].match(/"used_percent":([0-9.]+)/);
      if (!pct) return null;
      const reset = m[1].match(/"resets_at":([0-9]+)/);
      const resetMs = reset ? Number(reset[1]) * 1000 : null;
      // The log only updates when Codex is actively used, so the newest snapshot
      // can outlive its window. If resets_at is in the past, that window has
      // rolled over and is back to 0% used — don't report the frozen value.
      const stale = resetMs != null && Date.now() >= resetMs;
      return {
        pct: stale ? 0 : Math.round(Number(pct[1])),
        resetsAt: resetMs ? new Date(resetMs).toISOString() : null,
      };
    };
    const fiveHour = win('primary');   // window_minutes 300
    if (!fiveHour) return null;
    return { fiveHour, weekly: win('secondary') }; // secondary = window_minutes 10080 (7d)
  } catch (_) { return null; }
}

// Last successful reading per source, so a failed poll (API timeout, locked
// keychain, no fresh Codex log) keeps showing the last known value instead of
// blanking to "no data".
let _usageLast = { claude: null, codex: null };

async function getUsage() {
  if (_usageCache.data && Date.now() - _usageCache.at < USAGE_TTL_MS) return _usageCache.data;
  const [claude, codex] = await Promise.all([fetchClaudeUsage(), Promise.resolve(fetchCodexUsage())]);
  if (claude) _usageLast.claude = claude;
  if (codex) _usageLast.codex = codex;
  const data = { claude: claude || _usageLast.claude, codex: codex || _usageLast.codex };
  _usageCache = { at: Date.now(), data };
  return data;
}

// ---------------------------------------------------------------------------
// Tools & Keys — Claude Code's local config surface (viewable + editable)
//
//   • MCP servers ("tools"): read via `claude mcp list`, so the panel shows
//     EVERYTHING a session can actually use — the account-managed claude.ai
//     connectors (Gmail, Drive, Supabase…) AND locally-configured servers —
//     each with its live connection status. Add/remove go through `claude mcp
//     add|remove` (the same path Claude Code manages). Account connectors are
//     marked "managed" and can only be added/removed at claude.ai.
//   • Environment keys:      ~/.claude/settings.json  ->  `env`. Key/value pairs
//     handed to every session and its tools (e.g. an API key an MCP server reads).
//
// Env edits are read-modify-write: reparse fresh, change only that section, back
// up once (`<file>.cco-bak`), then write atomically (temp + rename) so a crash
// mid-write can never truncate your real config.
// ---------------------------------------------------------------------------

const SETTINGS_JSON = path.join(os.homedir(), '.claude', 'settings.json');

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return {}; }
}

// Reparse `file` fresh, let `fn` mutate the object in place, then persist it
// safely — preserving every other key untouched. Throws on write failure.
function mutateJsonFile(file, fn) {
  const obj = readJsonSafe(file);
  fn(obj);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { if (fs.existsSync(file)) fs.copyFileSync(file, file + '.cco-bak'); } catch (_) {}
  const tmp = file + '.cco-tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
  return obj;
}

// A key/value pair is treated as sensitive (masked in the UI by default) when
// its NAME reads like a credential. Value-only secrets stay visible.
function looksSecret(key) { return /key|token|secret|pass|auth|credential/i.test(key || ''); }

// Resolve the `claude` binary (reusing the startup CLI resolution).
function claudeBin() {
  const c = CLI_BY_KEY.get('claude');
  return (c && c.bin) || resolveCmd('claude');
}

// Run `claude <args...>`, resolving { code, stdout, stderr }. Never rejects, so
// a missing binary or a timeout surfaces as an error string, not a crash.
function runClaude(args, timeoutMs) {
  return new Promise((resolve) => {
    const bin = claudeBin();
    if (!bin) return resolve({ code: -1, stdout: '', stderr: 'The claude CLI was not found on PATH.' });
    execFile(bin, args, { timeout: timeoutMs || 20000, env: Object.assign({}, process.env, { PATH: CHILD_PATH }), maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        stderr: (stderr || '') + (err && err.killed ? ' (timed out)' : ''),
      }));
  });
}

// Parse `claude mcp list` output into structured rows. Each line looks like
//   claude.ai Gmail: https://…/mcp/v1 - ✔ Connected        (managed connector)
//   robinhood-trading: https://… (HTTP) - ✔ Connected      (locally configured)
// The "claude.ai " prefix marks an account-managed connector (added/removed at
// claude.ai), vs a local server we can edit here.
function parseMcpList(text) {
  const re = /^(claude\.ai\s+)?(.+?):\s+(.+?)(?:\s+\((\w+)\))?\s+-\s+(.+?)\s*$/;
  const out = [];
  for (const line of String(text).split('\n')) {
    if (!line.includes(': ') || !line.includes(' - ')) continue;
    const m = line.match(re);
    if (!m) continue;
    const managed = !!m[1];
    const status = m[5].replace(/^[^A-Za-z0-9]+\s*/, '').trim(); // drop leading ✔ / ! / ✘ / ⏸ glyph
    let state = 'unknown';
    if (/connected/i.test(status)) state = 'connected';
    else if (/auth|need/i.test(status)) state = 'needs-auth';
    else if (/pending|approval/i.test(status)) state = 'pending';
    else if (/fail|error|refus|unreach/i.test(status)) state = 'error';
    out.push({
      name: m[2].trim(), endpoint: m[3].trim(),
      transport: (m[4] || (managed ? 'claude.ai' : '')).toLowerCase(),
      status, state, managed,
    });
  }
  return out;
}

// Snapshot of the editable config for the Tools & Keys panel. MCP servers come
// from `claude mcp list` (so account connectors show up, not just on-disk ones);
// env keys come from settings.json.
async function buildConfigTools() {
  const settings = readJsonSafe(SETTINGS_JSON);
  const r = await runClaude(['mcp', 'list'], 20000);
  const mcpServers = parseMcpList(r.stdout);
  const mcpError = (r.code !== 0 && !mcpServers.length) ? (r.stderr.trim().split('\n')[0] || 'Could not list MCP servers.') : '';

  const envObj = settings.env || {};
  const env = Object.entries(envObj).map(([key, value]) => ({
    key, value: String(value), secret: looksSecret(key),
  })).sort((a, b) => a.key.localeCompare(b.key));

  return { mcpServers, mcpError, env };
}

// Validate + apply one mutation from the panel. Async because MCP add/remove
// go through the `claude mcp` CLI (correct scoping + it's what Claude Code reads).
// Returns { ok, error }.
async function applyConfigAction(body) {
  const action = body && body.action;
  try {
    if (action === 'add-mcp') {
      const name = String(body.name || '').trim();
      if (!/^[A-Za-z0-9_.-]+$/.test(name)) return { ok: false, error: 'Invalid server name (use letters, numbers, . _ -).' };
      const transport = body.transport === 'stdio' ? 'stdio' : (body.transport === 'sse' ? 'sse' : 'http');
      let args;
      if (transport === 'stdio') {
        const command = String(body.command || '').trim();
        if (!command) return { ok: false, error: 'A stdio server needs a command.' };
        const extra = String(body.args || '').trim();
        args = ['mcp', 'add', '-s', 'user', name, '--', command, ...(extra ? extra.split(/\s+/) : [])];
      } else {
        const url = String(body.url || '').trim();
        if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'Enter a valid http(s) URL.' };
        args = ['mcp', 'add', '-s', 'user', '-t', transport, name, url];
      }
      const r = await runClaude(args, 15000);
      if (r.code !== 0) return { ok: false, error: (r.stderr || r.stdout || 'claude mcp add failed.').trim().split('\n')[0] };
      return { ok: true };
    }
    if (action === 'remove-mcp') {
      const name = String(body.name || '').trim();
      if (!name) return { ok: false, error: 'Missing server name.' };
      const r = await runClaude(['mcp', 'remove', name], 15000);
      if (r.code !== 0) return { ok: false, error: (r.stderr || r.stdout || 'claude mcp remove failed.').trim().split('\n')[0] };
      return { ok: true };
    }
    if (action === 'set-env') {
      const key = String(body.key || '').trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return { ok: false, error: 'Invalid variable name.' };
      const value = String(body.value ?? '');
      mutateJsonFile(SETTINGS_JSON, (o) => { o.env = o.env || {}; o.env[key] = value; });
      return { ok: true };
    }
    if (action === 'remove-env') {
      const key = String(body.key || '');
      mutateJsonFile(SETTINGS_JSON, (o) => { if (o.env) delete o.env[key]; });
      return { ok: true };
    }
    return { ok: false, error: 'Unknown action.' };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
}

// ---------------------------------------------------------------------------
// HTTP server (static assets + hook endpoint)
// ---------------------------------------------------------------------------

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

// The agency layer (agents, bus, tasks, approvals, credential broker) owns its
// own routes. It gets the session map and the wall's status/broadcast functions
// so a pending approval flips the agent's tile red through the SAME path as any
// other attention state — including the CCO_NOTIFY_CMD iMessage hook.
const { createAgencyRoutes } = require('./src/agency/routes');
const handleAgency = createAgencyRoutes({
  sessions, setStatus, broadcast, notifyExternal,
  // Spawning is the Organizer's job, not the agency module's — it owns the PTY
  // table and the capacity guard. Passed in so an agent can start a worker.
  spawnAgent: (slug, name, taskId) => {
    const s = createSession({ agent: slug, name });
    if (s && taskId) handOffTask(s, taskId);
    return s ? publicSession(s) : null;
  },
});

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // Returns true when it handled the request; anything else falls through.
  if (/^\/(agents|bus|broker|approvals|audit|channels|browser)(\/|$)/.test(url.pathname)) {
    handleAgency(req, res, url).catch((err) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(err.message || err) }));
    });
    return;
  }

  // Native macOS folder picker. The browser can't hand JS an absolute path, so
  // we pop a real Finder "choose folder" dialog on the machine running the server
  // (same Mac as the user) and return the POSIX path it yields.
  if (req.method === 'GET' && url.pathname === '/pick-folder') {
    const start = url.searchParams.get('start') || os.homedir();
    const safeStart = start.replace(/^~(?=$|\/)/, os.homedir());
    const script = [
      'set startFolder to (POSIX file "' + safeStart.replace(/"/g, '\\"') + '")',
      'try',
      '  set f to choose folder with prompt "Select a working directory for the Claude session" default location startFolder',
      'on error number -128',
      '  return ""', // user cancelled
      'end try',
      'return POSIX path of f',
    ].join('\n');
    execFile('osascript', ['-e', script], { timeout: 120000 }, (err, stdout) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (err) { res.end(JSON.stringify({ path: '', error: String(err.message || err) })); return; }
      res.end(JSON.stringify({ path: (stdout || '').trim() }));
    });
    return;
  }

  // The CLIs this Mac can launch (only ones actually installed), plus the
  // default. Powers the New-session picker so it never offers a missing binary.
  if (req.method === 'GET' && url.pathname === '/clis') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      default: DEFAULT_CLI,
      clis: CLIS.filter((c) => c.bin).map((c) => ({ key: c.key, label: c.label })),
    }));
    return;
  }

  // Last saved wall layout, so the client can offer "restore last layout".
  if (req.method === 'GET' && url.pathname === '/layout') {
    let data = { sessions: [] };
    try { data = JSON.parse(fs.readFileSync(LAYOUT_FILE, 'utf8')); } catch (_) {}
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
    return;
  }

  // Live list of available slash commands, rescanned from disk on every request
  // so it stays current as the user adds/removes commands, skills, and plugins.
  if (req.method === 'GET' && url.pathname === '/commands') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ scannedAt: new Date().toISOString(), groups: scanCommands() }));
    return;
  }

  // Full "profile" for a single slash command: its prose body, usage hint, and
  // source. We re-scan and match by name (+ optional source to disambiguate the
  // same name appearing in several places), so we only ever read files we've
  // already enumerated — no arbitrary path is read from the query string.
  if (req.method === 'GET' && url.pathname === '/command-detail') {
    const name = url.searchParams.get('name') || '';
    const source = url.searchParams.get('source') || '';
    const groups = scanCommands();
    let found = null;
    for (const g of groups) {
      if (source && g.source !== source) continue;
      const c = g.commands.find((c) => c.name === name);
      if (c) { found = { ...c, source: g.source }; break; }
    }
    if (!found) { // retry ignoring source, in case the source label drifted
      for (const g of groups) {
        const c = g.commands.find((c) => c.name === name);
        if (c) { found = { ...c, source: g.source }; break; }
      }
    }
    let detail = null;
    if (found && found.file) detail = readCommandDetail(found.file);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      name,
      found: !!found,
      source: found ? found.source : source,
      argHint: detail ? (detail.argHint || (found && found.argHint) || '') : (found ? found.argHint || '' : ''),
      description: detail && detail.description ? detail.description : (found ? found.description || '' : ''),
      body: detail ? detail.body : '',
      file: found ? found.file || null : null,
    }));
    return;
  }

  // Rolling 5-hour usage per CLI account (Claude + Codex), as a percent used.
  if (req.method === 'GET' && url.pathname === '/usage') {
    getUsage().then((data) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    });
    return;
  }

  // Tools & Keys panel — MCP servers (via `claude mcp list`) + env keys.
  if (req.method === 'GET' && url.pathname === '/config-tools') {
    buildConfigTools().then((data) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    }).catch((err) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mcpServers: [], env: [], mcpError: String(err && err.message || err) }));
    });
    return;
  }

  // Add/remove an MCP server or env key from the panel.
  if (req.method === 'POST' && url.pathname === '/config-tools') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch (_) {}
      const result = await applyConfigAction(payload);
      let extra = {};
      if (result.ok) { try { extra = await buildConfigTools(); } catch (_) {} }
      res.writeHead(result.ok ? 200 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Object.assign({}, result, extra)));
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/hook') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      const tileId = req.headers['x-cco-tile'];
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch (_) {}
      const event = payload.hook_event_name;
      const s = tileId && sessions.get(tileId);
      if (s && event) {
        let status = statusFromHookEvent(event);
        // A Stop after real work means "done — review me", not plain idle.
        if (status === 'idle' && event === 'Stop' && s.didWork) { status = 'review'; s.didWork = false; }
        if (status) setStatus(s, status, true);
        // The join: an agent that goes idle still holding a claimed task has
        // stopped without reporting. Say so on the bus — but do NOT mark the
        // task done. Inventing a result for work nobody reported is exactly the
        // failure this whole design exists to avoid; leave it claimed so the
        // requesting agent (and Mitchell) can see it stalled.
        if (status === 'review' || status === 'idle') noteStalledTask(s);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"continue":true}');
    });
    return;
  }

  // Static files
  let pathname = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = path.join(PUBLIC_DIR, path.normalize(pathname));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---------------------------------------------------------------------------
// WebSocket server
// ---------------------------------------------------------------------------

// Chrome flushes cookies to disk lazily, so a hard kill can lose a login that
// took a human to perform. Ask the agent browsers to shut down properly.
let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (shuttingDown) process.exit(0);
    shuttingDown = true;
    Promise.resolve(handleAgency.closeBrowsers())
      .catch(() => {})
      .finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  clients.add(ws);
  // Send current sessions WITH scrollback before subscribing to live data, so
  // the new client renders existing terminals fully then streams live with no gap.
  for (const s of sessions.values()) {
    send(ws, { t: 'created', session: publicSession(s), scrollback: s.scrollback.join('') });
  }
  send(ws, { t: 'ready' });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
    const s = msg.id ? sessions.get(msg.id) : null;
    switch (msg.t) {
      case 'create':
        createSession({ name: msg.name, cwd: msg.cwd, args: msg.args, cli: msg.cli, agent: msg.agent });
        break;
      case 'input':
        if (s && !s.exited) s.pty.write(msg.data);
        break;
      case 'resize':
        if (s && !s.exited && msg.cols > 0 && msg.rows > 0) {
          try { s.pty.resize(msg.cols, msg.rows); s.cols = msg.cols; s.rows = msg.rows; } catch (_) {}
        }
        break;
      case 'rename':
        if (s && msg.name && msg.name.trim()) { s.name = msg.name.trim(); broadcast({ t: 'renamed', id: s.id, name: s.name }); saveLayout(); }
        break;
      case 'kill':
        if (msg.id) killSession(msg.id);
        break;
      default:
        break;
    }
  });

  ws.on('close', () => clients.delete(ws));
});

// A single misbehaving session must never take down the whole wall.
process.on('uncaughtException', (err) => console.error('[cco] uncaught:', err && err.stack || err));
process.on('unhandledRejection', (err) => console.error('[cco] rejection:', err));

server.listen(PORT, () => {
  console.log(`\n  Claude Code Organizer running:  http://localhost:${PORT}`);
  const avail = CLIS.filter((c) => c.bin);
  if (avail.length) {
    console.log(`  CLIs available (default: ${DEFAULT_CLI}):`);
    for (const c of avail) console.log(`    • ${c.label.padEnd(12)} ${c.bin}`);
    const missing = CLIS.filter((c) => !c.bin).map((c) => c.key);
    if (missing.length) console.log(`  Not installed: ${missing.join(', ')}`);
    console.log('');
  } else {
    console.warn('  ⚠  No supported CLI found on PATH (claude/codex/gemini).\n');
  }
  // Heads-up if the server itself was launched from inside a Claude Code
  // session. Tiles are still fine (CC_NESTING_VARS are stripped per-spawn),
  // but a clean parent is tidier — relaunch from a plain terminal (or via
  // ./restart-clean.sh) to clear it.
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_CHILD_SESSION) {
    console.warn('  ⚠  Launched from inside a Claude Code session (CLAUDECODE set).');
    console.warn('     Tiles boot clean regardless, but for a clean parent run');
    console.warn('     ./restart-clean.sh from a plain terminal.\n');
  }
});
