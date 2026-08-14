'use strict';
// ---------------------------------------------------------------------------
// The bus — the shared workspace agents talk through.
// ---------------------------------------------------------------------------
//
// SQLite via node:sqlite, built into Node 26, so the dependency list stays
// node-pty + ws.
//
// Single-writer by design: only the Organizer process opens this file. Agents
// (and their MCP servers, which are separate processes) reach it over HTTP.
// That removes cross-process lock contention entirely rather than managing it.
//
// `events` is append-only. Nothing in this module updates or deletes a row in
// it — the history of what agents did to your accounts is the one thing that
// must not be rewritable, including by the agents themselves.

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { MILO_HOME } = require('../agents/registry');

const DB_FILE = process.env.MILO_DB || path.join(MILO_HOME, 'agency.db');

const SCHEMA = `
pragma journal_mode = wal;
pragma foreign_keys = on;

create table if not exists events (
  id       integer primary key autoincrement,
  ts       integer not null,
  channel  text    not null,
  author   text    not null,
  kind     text    not null,
  body     text    not null default '{}',
  ref      text,
  sig      text
);
create index if not exists events_channel_id on events (channel, id);
create index if not exists events_ref        on events (ref);

create table if not exists tasks (
  id         integer primary key autoincrement,
  channel    text    not null default 'dispatch',
  title      text    not null,
  brief      text    not null default '',
  assignee   text,
  status     text    not null default 'open',
  parent     integer references tasks(id),
  created_by text    not null,
  result     text,
  session_id text,
  created_at integer not null,
  updated_at integer not null
);
create index if not exists tasks_status   on tasks (status);
create index if not exists tasks_assignee on tasks (assignee, status);
create index if not exists tasks_session  on tasks (session_id);

create table if not exists approvals (
  id         integer primary key autoincrement,
  agent      text    not null,
  credential text,
  action     text    not null,
  detail     text    not null default '{}',
  status     text    not null default 'pending',
  session_id text,
  created_at integer not null,
  decided_at integer,
  decided_by text,
  reason     text
);
create index if not exists approvals_status on approvals (status);

create table if not exists audit (
  id         integer primary key autoincrement,
  ts         integer not null,
  agent      text    not null,
  credential text,
  action     text    not null,
  mode       text    not null default 'act',
  outcome    text    not null,
  detail     text    not null default '{}'
);
create index if not exists audit_agent on audit (agent, id);
`;

const TASK_STATUS = new Set(['open', 'claimed', 'done', 'failed', 'cancelled']);
const APPROVAL_STATUS = new Set(['pending', 'approved', 'denied', 'expired']);

let db = null;

function open() {
  if (db) return db;
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  db = new DatabaseSync(DB_FILE);
  db.exec(SCHEMA);
  return db;
}

const now = () => Date.now();
const json = (v) => JSON.stringify(v === undefined ? {} : v);
// A row's JSON columns are written by us but read back after a process restart,
// so parse defensively rather than trusting our own past self.
const unjson = (s) => { try { return JSON.parse(s); } catch (_) { return {}; } };

// --- events -----------------------------------------------------------------

function appendEvent({ channel, author, kind, body, ref, sig }) {
  const d = open();
  const row = {
    ts: now(),
    channel: String(channel || 'dispatch'),
    author: String(author || 'system'),
    kind: String(kind || 'message'),
    body: json(body),
    ref: ref == null ? null : String(ref),
    sig: sig == null ? null : String(sig),
  };
  const info = d.prepare(
    'insert into events (ts, channel, author, kind, body, ref, sig) values (?, ?, ?, ?, ?, ?, ?)'
  ).run(row.ts, row.channel, row.author, row.kind, row.body, row.ref, row.sig);
  return { id: Number(info.lastInsertRowid), ...row, body: unjson(row.body) };
}

function readEvents({ channel, since = 0, limit = 200 } = {}) {
  const d = open();
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const rows = channel
    ? d.prepare('select * from events where channel = ? and id > ? order by id asc limit ?')
       .all(String(channel), Number(since) || 0, lim)
    : d.prepare('select * from events where id > ? order by id asc limit ?')
       .all(Number(since) || 0, lim);
  return rows.map((r) => ({ ...r, body: unjson(r.body) }));
}

function listChannels() {
  return open().prepare(
    'select channel, count(*) as events, max(id) as last_id from events group by channel order by last_id desc'
  ).all();
}

// --- tasks ------------------------------------------------------------------

function createTask({ channel, title, brief, assignee, parent, createdBy }) {
  const d = open();
  const ts = now();
  const info = d.prepare(
    `insert into tasks (channel, title, brief, assignee, status, parent, created_by, created_at, updated_at)
     values (?, ?, ?, ?, 'open', ?, ?, ?, ?)`
  ).run(
    String(channel || 'dispatch'), String(title || 'untitled'), String(brief || ''),
    assignee ? String(assignee) : null, parent ? Number(parent) : null,
    String(createdBy || 'system'), ts, ts
  );
  return getTask(Number(info.lastInsertRowid));
}

function getTask(id) {
  return open().prepare('select * from tasks where id = ?').get(Number(id)) || null;
}

/**
 * Claim a task atomically. The `status = 'open'` in the WHERE clause is the
 * whole point: two workers racing for the same task means exactly one UPDATE
 * matches a row, and the loser gets null rather than a duplicated job.
 */
function claimTask(id, assignee, sessionId) {
  const d = open();
  const info = d.prepare(
    `update tasks set status = 'claimed', assignee = ?, session_id = ?, updated_at = ?
     where id = ? and status = 'open'`
  ).run(String(assignee), sessionId ? String(sessionId) : null, now(), Number(id));
  return info.changes === 1 ? getTask(id) : null;
}

function completeTask(id, { status = 'done', result = '' } = {}) {
  if (!TASK_STATUS.has(status)) status = 'done';
  const d = open();
  // Terminal states are final. Without this guard a late `Stop` hook from a
  // session that already reported failure would silently flip it to done.
  const info = d.prepare(
    `update tasks set status = ?, result = ?, updated_at = ?
     where id = ? and status not in ('done', 'failed', 'cancelled')`
  ).run(status, String(result || ''), now(), Number(id));
  return info.changes === 1 ? getTask(id) : null;
}

function listTasks({ status, assignee, channel, limit = 200 } = {}) {
  const d = open();
  const where = [];
  const args = [];
  if (status) { where.push('status = ?'); args.push(String(status)); }
  if (assignee) { where.push('assignee = ?'); args.push(String(assignee)); }
  if (channel) { where.push('channel = ?'); args.push(String(channel)); }
  const sql = `select * from tasks ${where.length ? 'where ' + where.join(' and ') : ''}
               order by id desc limit ?`;
  return d.prepare(sql).all(...args, Math.min(Number(limit) || 200, 1000));
}

function taskForSession(sessionId) {
  return open().prepare(
    `select * from tasks where session_id = ? and status = 'claimed' order by id desc limit 1`
  ).get(String(sessionId)) || null;
}

// --- approvals --------------------------------------------------------------

function createApproval({ agent, credential, action, detail, sessionId }) {
  const d = open();
  const info = d.prepare(
    `insert into approvals (agent, credential, action, detail, status, session_id, created_at)
     values (?, ?, ?, ?, 'pending', ?, ?)`
  ).run(
    String(agent), credential ? String(credential) : null, String(action),
    json(detail), sessionId ? String(sessionId) : null, now()
  );
  return getApproval(Number(info.lastInsertRowid));
}

function getApproval(id) {
  const row = open().prepare('select * from approvals where id = ?').get(Number(id));
  return row ? { ...row, detail: unjson(row.detail) } : null;
}

/** Decide a pending approval. Guarded so a second click cannot flip a decision. */
function decideApproval(id, status, { decidedBy = 'mitchell', reason = '' } = {}) {
  if (!APPROVAL_STATUS.has(status) || status === 'pending') return null;
  const info = open().prepare(
    `update approvals set status = ?, decided_at = ?, decided_by = ?, reason = ?
     where id = ? and status = 'pending'`
  ).run(status, now(), String(decidedBy), String(reason || ''), Number(id));
  return info.changes === 1 ? getApproval(id) : null;
}

function listApprovals({ status = 'pending', limit = 100 } = {}) {
  const rows = status
    ? open().prepare('select * from approvals where status = ? order by id desc limit ?')
        .all(String(status), Math.min(Number(limit) || 100, 500))
    : open().prepare('select * from approvals order by id desc limit ?')
        .all(Math.min(Number(limit) || 100, 500));
  return rows.map((r) => ({ ...r, detail: unjson(r.detail) }));
}

// --- audit ------------------------------------------------------------------

function appendAudit({ agent, credential, action, mode, outcome, detail }) {
  const info = open().prepare(
    'insert into audit (ts, agent, credential, action, mode, outcome, detail) values (?, ?, ?, ?, ?, ?, ?)'
  ).run(
    now(), String(agent), credential ? String(credential) : null,
    String(action), String(mode || 'act'), String(outcome), json(detail)
  );
  return Number(info.lastInsertRowid);
}

function readAudit({ agent, limit = 200 } = {}) {
  const rows = agent
    ? open().prepare('select * from audit where agent = ? order by id desc limit ?')
        .all(String(agent), Math.min(Number(limit) || 200, 1000))
    : open().prepare('select * from audit order by id desc limit ?')
        .all(Math.min(Number(limit) || 200, 1000));
  return rows.map((r) => ({ ...r, detail: unjson(r.detail) }));
}

function close() { if (db) { db.close(); db = null; } }

module.exports = {
  DB_FILE, TASK_STATUS, APPROVAL_STATUS,
  open, close,
  appendEvent, readEvents, listChannels,
  createTask, getTask, claimTask, completeTask, listTasks, taskForSession,
  createApproval, getApproval, decideApproval, listApprovals,
  appendAudit, readAudit,
};
