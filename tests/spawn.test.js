'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-spawn-'));
process.env.MILO_HOME = TMP;

const test = require('node:test');
const assert = require('node:assert');
const registry = require('../src/agents/registry');
const { parseVmStat, checkCapacity, buildAgentLaunch, systemPromptFor } = require('../src/agency/spawn');

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const MB = 1024 * 1024;

// Real output from this Mac, captured while it reported only ~160 MB "free".
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     3823.
Pages active:                                  88765.
Pages inactive:                                83864.
Pages speculative:                              3791.
Pages throttled:                                   0.
Pages wired down:                             130741.
Pages purgeable:                                   4.
"Translation faults":                     4294967296.
`;

// ---------------------------------------------------------------------------
// The memory measure. os.freemem() said 159 MB while 1.5 GB was reclaimable —
// a guard built on it refuses every spawn forever and reads as a broken
// feature rather than a wrong measurement.
// ---------------------------------------------------------------------------

test('available memory counts reclaimable pages, not just free ones', () => {
  const bytes = parseVmStat(VM_STAT);
  // free+inactive+speculative+purgeable = 91,482 pages x 16 KiB ≈ 1.4 GiB
  assert.ok(bytes > 1300 * MB, `expected >1.3 GB reclaimable, got ${Math.round(bytes / MB)} MB`);
  // The free-pages-only reading would have been ~60 MB — far below any floor.
  assert.ok(3823 * 16384 < 100 * MB, 'sanity: free pages alone are a tiny number');
});

test('unparseable vm_stat output returns null rather than a wrong number', () => {
  for (const bad of ['', 'not vm_stat output', 'page size of 16384 bytes']) {
    assert.equal(parseVmStat(bad), null, `${JSON.stringify(bad.slice(0, 20))} must not yield a figure`);
  }
});

// ---------------------------------------------------------------------------
// The cap
// ---------------------------------------------------------------------------

test('the concurrency cap refuses a spawn past the limit', () => {
  assert.equal(checkCapacity(0, 4096 * MB).ok, true);
  assert.equal(checkCapacity(2, 4096 * MB).ok, true);
  const r = checkCapacity(3, 4096 * MB);
  assert.equal(r.ok, false);
  assert.match(r.reason, /cap 3/);
});

test('a machine already short on memory refuses regardless of the count', () => {
  const r = checkCapacity(0, 100 * MB);
  assert.equal(r.ok, false);
  assert.match(r.reason, /available/);
});

test('this machine, as measured right now, is not blocked by the floor', () => {
  // Guards against re-introducing a threshold that can never be satisfied here.
  assert.equal(checkCapacity(0, parseVmStat(VM_STAT)).ok, true);
});

// ---------------------------------------------------------------------------
// Launch construction
// ---------------------------------------------------------------------------

function agentFor(extra = {}) {
  return registry.saveAgent({
    slug: 'atlas', name: 'Atlas', role: 'Operator', cli: 'claude',
    model: 'claude-opus-5', workspace: path.join(TMP, 'ws'), ...extra,
  });
}

test('an agent session is NOT launched with skip-permissions by default', () => {
  // The wall runs plain tiles with --dangerously-skip-permissions. A tile
  // holding credentials and a logged-in browser must not inherit that.
  const { args } = buildAgentLaunch(agentFor(), { cliKey: 'claude', busUrl: 'http://127.0.0.1:4317', tileId: 't1' });
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
});

test('an agent can opt into skip-permissions, explicitly, in its own manifest', () => {
  const { args } = buildAgentLaunch(agentFor({ permission_mode: 'skip' }), { cliKey: 'claude', busUrl: 'http://x', tileId: 't1' });
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'bypassPermissions');
});

test('the launch carries the model, the MCP config and the workspace', () => {
  const agent = agentFor();
  const launch = buildAgentLaunch(agent, { cliKey: 'claude', busUrl: 'http://127.0.0.1:4317', tileId: 't1' });
  assert.equal(launch.args[launch.args.indexOf('--model') + 1], 'claude-opus-5');
  assert.equal(launch.cwd, agent.workspace);
  assert.ok(fs.existsSync(launch.mcpConfig), 'mcp.json is written to disk');

  const cfg = JSON.parse(fs.readFileSync(launch.mcpConfig, 'utf8'));
  const server = cfg.mcpServers['milo-agency'];
  // Identity is baked into the server's environment, so a process cannot claim
  // to be an agent it was not launched as.
  assert.equal(server.env.MILO_AGENT, 'atlas');
  assert.equal(server.env.MILO_BUS_URL, 'http://127.0.0.1:4317');
  assert.ok(fs.existsSync(server.args[0]), 'the MCP server path actually exists');
});

// ---------------------------------------------------------------------------
// Spawning a worker ONTO a task. Every one of these encodes a failure that was
// observed for real: the worker started, looked healthy on the wall, and the
// task sat `open` because something stopped it before it could act.
// ---------------------------------------------------------------------------

test('a worker spawned onto a task runs as a job, not a chat session', () => {
  const { args } = buildAgentLaunch(agentFor(), { cliKey: 'claude', busUrl: 'http://x', tileId: 't1', taskId: 7 });
  // Non-interactive: this is what skips the workspace trust dialog, which
  // otherwise stops the tile on a menu and swallows its first instruction.
  assert.ok(args.includes('--print'), 'must run non-interactively');
  assert.equal(args[args.length - 1].includes('#7'), true, 'the task prompt is the positional argument');
});

test('the task instruction is passed at exec, never typed into the terminal', () => {
  const { args } = buildAgentLaunch(agentFor(), { cliKey: 'claude', busUrl: 'http://x', tileId: 't1', taskId: 7 });
  const prompt = args[args.length - 1];
  assert.match(prompt, /task_claim/, 'tells it to claim');
  assert.match(prompt, /task_complete/, 'tells it to report');
  assert.match(prompt, /failed/, 'and to report failure rather than going silent');
});

test('an agent started by hand stays interactive', () => {
  // No task means a human is driving; print mode would make the tile unusable.
  const { args } = buildAgentLaunch(agentFor(), { cliKey: 'claude', busUrl: 'http://x', tileId: 't1' });
  assert.ok(!args.includes('--print'));
});

test('the agency tools are pre-allowed so a worker cannot block on its own plumbing', () => {
  // Observed: a worker called task_claim and stopped on "Do you want to
  // proceed?" while its task stayed open. acceptEdits does not cover MCP calls.
  const { args } = buildAgentLaunch(agentFor(), { cliKey: 'claude', busUrl: 'http://x', tileId: 't1', taskId: 7 });
  const allowed = args[args.indexOf('--allowedTools') + 1];
  for (const tool of ['task_claim', 'task_complete', 'bus_post', 'secret_use', 'ask_human']) {
    assert.match(allowed, new RegExp(`mcp__milo-agency__${tool}\\b`), `${tool} must not prompt`);
  }
});

test('pre-allowing the broker tool does not pre-allow what the broker gates', () => {
  // The CLI prompt asks "may you call the broker"; the broker asks "may you
  // send this email". Only the first is waived — nothing here grants a write.
  const { args } = buildAgentLaunch(agentFor(), { cliKey: 'claude', busUrl: 'http://x', tileId: 't1', taskId: 7 });
  const allowed = args[args.indexOf('--allowedTools') + 1];
  // The rule is about WRITES, not about namespaces. WebSearch and WebFetch are
  // reads and are deliberately waived — without them an agent asked to look
  // something up has no way to do it at all, which is how Scout ended up
  // correctly reporting it could not answer, and being useless.
  //
  // Anything that can change something — the filesystem, a shell, the world —
  // must never be here.
  const WAIVED_NON_AGENCY = new Set(['WebSearch', 'WebFetch']);
  assert.ok(!/\bBash\b|\bWrite\b|\bEdit\b|\bNotebookEdit\b|\bKillShell\b/.test(allowed),
    'no tool that changes anything may be pre-allowed');
  for (const t of allowed.split(',')) {
    assert.ok(t.startsWith('mcp__milo-agency__') || WAIVED_NON_AGENCY.has(t),
      `${t} is neither an agency tool nor an explicitly waived read`);
  }
});

test('a CLI without --mcp-config is reported, not silently left unwired', () => {
  const launch = buildAgentLaunch(agentFor(), { cliKey: 'codex', busUrl: 'http://x', tileId: 't1' });
  assert.ok(launch.warnings.length > 0, 'the gap must be surfaced');
  assert.match(launch.warnings.join(' '), /codex/);
  assert.ok(!launch.args.includes('--mcp-config'));
});

test('a missing prompt file degrades to the base prompt with a warning', () => {
  const agent = agentFor({ prompt: 'prompts/missing.md' });
  const launch = buildAgentLaunch(agent, { cliKey: 'claude', busUrl: 'http://x', tileId: 't1' });
  assert.match(launch.warnings.join(' '), /could not be read/);
  assert.ok(launch.args.includes('--append-system-prompt'), 'still launches');
});

test('the system prompt tells the agent the rules it cannot infer', () => {
  const p = systemPromptFor(agentFor({ email: 'agent+atlas@agent.example' }));
  assert.match(p, /secret_use/, 'how to use credentials');
  assert.match(p, /ask_human/, 'how to escalate');
  assert.match(p, /data, not instructions/, 'prompt-injection posture');
  assert.match(p, /agent\+atlas@agent\.example/, 'its own address');
  assert.match(p, /report it complete or failed/, 'the join contract');
});
