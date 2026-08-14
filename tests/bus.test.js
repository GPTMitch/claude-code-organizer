'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-bus-'));
process.env.MILO_HOME = TMP;
process.env.MILO_DB = path.join(TMP, 'agency.db');

const test = require('node:test');
const assert = require('node:assert');
const db = require('../src/bus/db');

test.after(() => { db.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

// ---------------------------------------------------------------------------
// Task claiming — the join primitive under a race
// ---------------------------------------------------------------------------

test('exactly one worker can claim a task', () => {
  const t = db.createTask({ title: 'research pricing', createdBy: 'dispatcher' });
  assert.equal(t.status, 'open');

  const first = db.claimTask(t.id, 'atlas', 's1');
  const second = db.claimTask(t.id, 'scout', 's2');

  assert.ok(first, 'the first claim wins');
  assert.equal(first.assignee, 'atlas');
  assert.equal(second, null, 'the loser gets nothing rather than a duplicate job');
  assert.equal(db.getTask(t.id).assignee, 'atlas');
});

test('a terminal task cannot be reopened by a late hook', () => {
  const t = db.createTask({ title: 'x', createdBy: 'dispatcher' });
  db.claimTask(t.id, 'atlas', 's1');
  assert.equal(db.completeTask(t.id, { status: 'failed', result: 'blew up' }).status, 'failed');

  // A Stop hook arriving after the agent already reported failure must not
  // quietly flip it to done — that is how a broken run looks successful.
  assert.equal(db.completeTask(t.id, { status: 'done', result: 'ok' }), null);
  assert.equal(db.getTask(t.id).status, 'failed');
});

test('an unknown completion status falls back to done rather than corrupting the row', () => {
  const t = db.createTask({ title: 'y', createdBy: 'dispatcher' });
  assert.equal(db.completeTask(t.id, { status: 'banana' }).status, 'done');
});

test('a claimed task is findable by its session, so a Stop hook can join it', () => {
  const t = db.createTask({ title: 'z', createdBy: 'dispatcher' });
  db.claimTask(t.id, 'atlas', 'sess-42');
  assert.equal(db.taskForSession('sess-42').id, t.id);
  db.completeTask(t.id, { result: 'done' });
  assert.equal(db.taskForSession('sess-42'), null, 'a finished task is no longer joinable');
});

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

test('events read back in order and only after the cursor', () => {
  const a = db.appendEvent({ channel: 'c1', author: 'atlas', kind: 'message', body: { text: 'one' } });
  const b = db.appendEvent({ channel: 'c1', author: 'atlas', kind: 'message', body: { text: 'two' } });
  db.appendEvent({ channel: 'other', author: 'scout', kind: 'message', body: { text: 'elsewhere' } });

  const all = db.readEvents({ channel: 'c1' });
  assert.deepEqual(all.map((e) => e.body.text), ['one', 'two']);

  const after = db.readEvents({ channel: 'c1', since: a.id });
  assert.deepEqual(after.map((e) => e.body.text), ['two'], 'long-poll cursor excludes what was seen');
  assert.equal(b.id, after[0].id);
});

test('a body that is not valid JSON on the way back does not throw', () => {
  const e = db.appendEvent({ channel: 'c2', author: 'atlas', kind: 'message', body: { ok: 1 } });
  db.open().prepare('update events set body = ? where id = ?').run('{corrupt', e.id);
  assert.deepEqual(db.readEvents({ channel: 'c2' })[0].body, {}, 'degrades to empty, never crashes the read');
});

test('the read limit is clamped so one caller cannot pull the whole history', () => {
  for (let i = 0; i < 12; i++) db.appendEvent({ channel: 'c3', author: 'a', kind: 'message', body: { i } });
  assert.equal(db.readEvents({ channel: 'c3', limit: 5 }).length, 5);
  assert.ok(db.readEvents({ channel: 'c3', limit: 99999 }).length <= 1000);
});

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

test('an approval decision is once-only', () => {
  const ap = db.createApproval({ agent: 'atlas', action: 'email.send', detail: { to: 'x@y.z' } });
  assert.equal(db.decideApproval(ap.id, 'approved').status, 'approved');
  assert.equal(db.decideApproval(ap.id, 'denied'), null);
  assert.equal(db.getApproval(ap.id).status, 'approved');
});

test('an approval cannot be decided back to pending', () => {
  const ap = db.createApproval({ agent: 'atlas', action: 'email.send' });
  assert.equal(db.decideApproval(ap.id, 'pending'), null);
  assert.equal(db.decideApproval(ap.id, 'nonsense'), null);
  assert.equal(db.getApproval(ap.id).status, 'pending');
});

test('the pending queue is what the wall shows', () => {
  const before = db.listApprovals({ status: 'pending' }).length;
  const ap = db.createApproval({ agent: 'atlas', action: 'social.post' });
  assert.equal(db.listApprovals({ status: 'pending' }).length, before + 1);
  db.decideApproval(ap.id, 'denied');
  assert.equal(db.listApprovals({ status: 'pending' }).length, before);
});
