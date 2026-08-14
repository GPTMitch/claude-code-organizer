'use strict';
// ---------------------------------------------------------------------------
// Chat — talking to an agent, not watching one.
// ---------------------------------------------------------------------------
//
// The dashboard showed what agents were doing. Mitchell's complaint was that it
// "looks like a webpage": there was nothing to talk TO. This is that.
//
// A chat turn is a real Claude Code session in the agent's own workspace, with
// its character, its lessons, its MCP tools and its credentials — the same
// agent that does unattended work, not a different one wearing its name. So
// asking it something in chat and letting it work on a task are the same
// entity, and a lesson it learns in one shows up in the other.
//
// Continuity comes from --session-id / --resume, verified: turn 1 remembers a
// number, turn 2 recalls it. The id is kept per agent so a conversation
// survives restarts of the app.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const registry = require('../agents/registry');
const { buildAgentLaunch } = require('./spawn');

const CLAUDE = process.env.CCO_CLAUDE_CMD || '/opt/homebrew/bin/claude';
const TURN_TIMEOUT_MS = Number(process.env.MILO_CHAT_TIMEOUT_MS || 300000);

const threadFile = (slug) => path.join(registry.agentDir(slug), 'chat-session');
const historyFile = (slug) => path.join(registry.agentDir(slug), 'chat-history.jsonl');

function threadId(slug) {
  try { return fs.readFileSync(threadFile(slug), 'utf8').trim() || null; } catch (_) { return null; }
}

function setThreadId(slug, id) {
  fs.mkdirSync(registry.agentDir(slug), { recursive: true });
  fs.writeFileSync(threadFile(slug), String(id));
}

/** Start a fresh conversation, keeping the transcript on disk. */
function resetThread(slug) {
  try { fs.rmSync(threadFile(slug)); } catch (_) {}
  return true;
}

function appendHistory(slug, entry) {
  try {
    fs.mkdirSync(registry.agentDir(slug), { recursive: true });
    fs.appendFileSync(historyFile(slug), JSON.stringify({ at: Date.now(), ...entry }) + '\n');
  } catch (_) { /* history is a convenience, never a blocker */ }
}

function history(slug, limit = 200) {
  let raw = '';
  try { raw = fs.readFileSync(historyFile(slug), 'utf8'); } catch (_) { return []; }
  return raw.split('\n').filter(Boolean).slice(-limit)
    .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } })
    .filter(Boolean);
}

/**
 * Send one message and get the reply.
 *
 * Runs headless (`--print`) rather than through a PTY: a chat window wants the
 * text, not a terminal UI to scrape. The agent still has every tool it would
 * have in a tile, so it can browse, read mail, and send — and the sending rule
 * applies identically, because it lives on the other side of the MCP boundary.
 */
function say({ slug, message, busUrl, db, depth }) {
  const agent = registry.loadAgent(slug);
  if (!agent) return Promise.reject(new Error(`unknown agent: ${slug}`));

  // The JSONL history is what the chat window renders; the turns table is what
  // makes an exchange FINDABLE — by this agent, by another one, weeks later,
  // alongside notes and research. Both, because they answer different
  // questions, and neither may break a turn: a recording failure that lost the
  // reply would be a far worse bug than a turn that went unindexed.
  //
  // The db handle is passed in rather than required here on purpose. The
  // Organizer process is the single writer of the SQLite file; a second
  // connection opened from this module would quietly make that untrue.
  const record = (role, text) => {
    try { if (db && typeof db.recordTurn === 'function') db.recordTurn({ agent: slug, surface: 'chat', role, text }); }
    catch (_) { /* capture is bookkeeping, never a blocker */ }
  };

  const launch = buildAgentLaunch(agent, { cliKey: 'claude', busUrl, tileId: `chat_${slug}` });
  const existing = threadId(slug);
  const id = existing || crypto.randomUUID();

  const args = [
    '--print', '--output-format', 'json',
    ...(existing ? ['--resume', id] : ['--session-id', id]),
    ...launch.args.filter((a, i, arr) => {
      // Reuse the model / MCP / permission flags, but drop --print and any
      // positional task prompt the launcher adds for spawned workers.
      if (a === '--print' || a === '--verbose') return false;
      return a.startsWith('--') || (arr[i - 1] || '').startsWith('--');
    }),
    message,
  ];

  appendHistory(slug, { role: 'user', text: message });
  record('user', message);

  return new Promise((resolve, reject) => {
    execFile(CLAUDE, args, {
      cwd: launch.cwd,
      // The depth travels in the environment so the MCP server the child launches
      // sees it too — the guard has to live where the TOOL runs, not only where
      // the route runs, or an agent could delegate onward through its own tools.
      env: { ...process.env, ...launch.env, PATH: process.env.PATH,
        MILO_DELEGATION_DEPTH: String(Number(depth) || 0) },
      timeout: TURN_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err && !stdout) return reject(new Error(String(stderr || err.message).slice(0, 500)));
      let out;
      try { out = JSON.parse(stdout); } catch (_) {
        return reject(new Error(`could not parse the reply: ${String(stdout).slice(0, 200)}`));
      }
      // Pin the thread on the FIRST successful turn only. Writing it eagerly
      // would strand the conversation on an id that never got created if the
      // turn failed.
      if (!existing && out.session_id) setThreadId(slug, out.session_id);

      const reply = out.result || '';
      appendHistory(slug, { role: 'agent', text: reply, cost: out.total_cost_usd, ms: out.duration_ms });
      record('agent', reply);
      resolve({
        reply,
        threadId: out.session_id || id,
        isError: !!out.is_error,
        durationMs: out.duration_ms,
        costUsd: out.total_cost_usd,
      });
    });
  });
}

module.exports = { say, history, threadId, resetThread, historyFile };
