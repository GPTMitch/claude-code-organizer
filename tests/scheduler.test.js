'use strict';
// Scheduled work has the worst failure mode in the system, because it runs when
// nobody is watching. The property that matters most is that a slot fires AT
// MOST once: the alternative failure sends a second email, and there is no undo
// for that. Everything here is aimed at that claim.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'milo-sched-')), 'agency.db');
process.env.MILO_DB = dbFile;
const db = require('../src/bus/db');
const sched = require('../src/agency/scheduler');

test.after(() => { try { db.close(); fs.rmSync(path.dirname(dbFile), { recursive: true, force: true }); } catch (_) {} });

const HOUR = 3600000;

test('a due schedule is claimed exactly once, even if the claim is repeated', () => {
  const job = db.createSchedule({ agent: 'scout', title: 'nightly', everyMs: HOUR, firstRunAt: 1000 });
  const first = db.claimDueSchedules(2000);
  assert.equal(first.filter((s) => s.id === job.id).length, 1);
  // This is the crash-retry case: the runner died after claiming, something
  // re-reads due rows. It must NOT come back.
  const second = db.claimDueSchedules(2000);
  assert.equal(second.filter((s) => s.id === job.id).length, 0, 'a claimed slot must not re-fire');
});

test('next_run moves forward BEFORE the work runs, not after it succeeds', () => {
  const job = db.createSchedule({ agent: 'scout', title: 'ordering', everyMs: HOUR, firstRunAt: 1000 });
  db.claimDueSchedules(2000);
  const after = db.getSchedule(job.id);
  assert.equal(after.next_run, 2000 + HOUR);
  assert.equal(after.runs, 1);
  // Nothing has reported a result yet — the slot moved anyway. That is the point.
  assert.equal(after.last_result, null);
});

test('a disabled schedule is never claimed', () => {
  const job = db.createSchedule({ agent: 'scout', title: 'paused', everyMs: HOUR, firstRunAt: 1000 });
  db.setScheduleEnabled(job.id, false);
  assert.equal(db.claimDueSchedules(9e12).filter((s) => s.id === job.id).length, 0);
  db.setScheduleEnabled(job.id, true);
  assert.equal(db.claimDueSchedules(9e12).filter((s) => s.id === job.id).length, 1);
});

test('a schedule not yet due is not claimed', () => {
  const job = db.createSchedule({ agent: 'scout', title: 'later', everyMs: HOUR, firstRunAt: 5000 });
  assert.equal(db.claimDueSchedules(4999).filter((s) => s.id === job.id).length, 0);
  assert.equal(db.claimDueSchedules(5000).filter((s) => s.id === job.id).length, 1);
});

test('a long sleep does not produce a backlog of catch-up runs', () => {
  // The Mac was asleep for a week. The agent should do tonight's work tonight,
  // not send eight backlogged digests, which reads to a recipient as a fault.
  const job = db.createSchedule({ agent: 'scout', title: 'daily', everyMs: 24 * HOUR, firstRunAt: 1000 });
  const woke = 1000 + 8 * 24 * HOUR;
  const claimed = db.claimDueSchedules(woke).filter((s) => s.id === job.id);
  assert.equal(claimed.length, 1, 'one run, not eight');
  assert.equal(db.getSchedule(job.id).next_run, woke + 24 * HOUR, 'next slot is measured from now');
});

test('the interval has a floor, so a typo cannot make a hot loop', () => {
  const job = db.createSchedule({ agent: 'scout', title: 'oops', everyMs: 1 });
  assert.ok(db.getSchedule(job.id).every_ms >= 60000);
});

test('deleting a schedule stops it being claimed', () => {
  const job = db.createSchedule({ agent: 'scout', title: 'gone', everyMs: HOUR, firstRunAt: 1000 });
  assert.ok(db.deleteSchedule(job.id));
  assert.equal(db.claimDueSchedules(9e12).filter((s) => s.id === job.id).length, 0);
  assert.equal(db.deleteSchedule(job.id), false, 'deleting twice is not an error, just false');
});

test('an unknown agent is skipped with a reason rather than crashing the runner', async () => {
  const job = db.createSchedule({ agent: 'nobody-here', title: 'orphan', everyMs: HOUR });
  const result = await sched.runJob(db, db.getSchedule(job.id));
  assert.match(result, /skipped/);
});

test('a job whose command cannot run resolves with a failure, it does not reject', async () => {
  const saved = process.env.CCO_CLAUDE_CMD;
  process.env.CCO_CLAUDE_CMD = '/nonexistent/claude';
  delete require.cache[require.resolve('../src/agency/scheduler')];
  const fresh = require('../src/agency/scheduler');
  const registry = require('../src/agents/registry');
  const job = { id: 99, agent: (registry.listAgents()[0] || {}).slug, title: 't', body: '', every_ms: HOUR };
  if (!job.agent) return;                       // no agents registered in this env
  const result = await fresh.runJob(db, job);   // must not throw
  assert.match(result, /failed|skipped/);
  process.env.CCO_CLAUDE_CMD = saved;
  delete require.cache[require.resolve('../src/agency/scheduler')];
});

test('the brief tells an unattended run that queued messages are a normal outcome', () => {
  const b = sched.briefFor({ id: 1, title: 'x', body: '', every_ms: 24 * HOUR });
  assert.match(b, /nobody is watching/i);
  assert.match(b, /approval/i, 'it must know queuing is expected, not a failure');
  assert.match(b, /recall|search_history/, 'it must be told to read the record, not recollect');
});

test('intervals are described in units a person uses', () => {
  assert.equal(sched.describeEvery(15 * 60000), 'every 15 minutes');
  assert.equal(sched.describeEvery(60 * 60000), 'every 1 hour');
  assert.equal(sched.describeEvery(4 * HOUR), 'every 4 hours');
  assert.equal(sched.describeEvery(24 * HOUR), 'every 1 day');
  assert.equal(sched.describeEvery(72 * HOUR), 'every 3 days');
});

test('the runner never starts a second copy of a job still running', async () => {
  // Overlap is how a nightly digest becomes four nightly digests.
  const fake = {
    claimDueSchedules: () => [{ id: 7, agent: 'x', title: 'slow', body: '', every_ms: HOUR }],
    finishSchedule: () => {},
  };
  let starts = 0;
  const saved = sched.runJob;
  // The guard lives in startScheduler, so drive it through its own tick.
  const runner = sched.startScheduler(fake, {
    onEvent: (e) => { if (e.kind === 'schedule_started') starts += 1; },
  });
  await runner.tick();
  await runner.tick();
  runner.stop();
  assert.equal(starts, 1, 'the second tick must not start it again');
  assert.equal(saved, sched.runJob);
});

test('two processes racing for one slot: it fires once, and the loser does not throw', async () => {
  // The claim is "at most once". Inside one process that is trivially true, so
  // testing it there proves nothing about the case that matters. try-agency.sh
  // defaults to the same MILO_HOME as a running Organizer, so two writers is the
  // documented way to try this system, not an exotic scenario.
  const { execFileSync } = require('node:child_process');
  const raceDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'milo-race-')), 'r.db');
  const dbPath = require.resolve('../src/bus/db');
  const seed = `require(${JSON.stringify(dbPath)}).createSchedule({agent:'scout',title:'digest',everyMs:3600000,firstRunAt:1000})`;
  execFileSync(process.execPath, ['-e', seed], { env: { ...process.env, MILO_DB: raceDb } });

  const worker = `try{console.log(JSON.stringify(require(${JSON.stringify(dbPath)}).claimDueSchedules(5000).map(s=>s.id)))}catch(e){console.log('THREW:'+e.message)}`;
  const run = () => new Promise((resolve) => {
    require('node:child_process').execFile(process.execPath, ['-e', worker],
      { env: { ...process.env, MILO_DB: raceDb } },
      (err, stdout) => resolve(String(stdout).trim()));
  });
  const [a, b] = await Promise.all([run(), run()]);

  assert.ok(!a.includes('THREW') && !b.includes('THREW'),
    `losing a claim must not throw — a thrown lock is caught by the runner as "nothing due", which stops every schedule forever: ${a} / ${b}`);
  const claimedTotal = JSON.parse(a).length + JSON.parse(b).length;
  assert.equal(claimedTotal, 1, 'exactly one process may claim the slot');

  const runs = execFileSync(process.execPath,
    // String(): console.log of a NUMBER goes through util.inspect and comes back
    // wrapped in ANSI colour codes, which no string comparison will ever match.
    ['-e', `console.log(String(require(${JSON.stringify(dbPath)}).listSchedules()[0].runs))`],
    { env: { ...process.env, MILO_DB: raceDb }, encoding: 'utf8' }).trim();
  assert.equal(runs, '1', `the slot advanced exactly once (got ${JSON.stringify(runs)}; claims were ${a} / ${b})`);
  fs.rmSync(path.dirname(raceDb), { recursive: true, force: true });
});

test('a database failure is reported, not silently read as "nothing due"', () => {
  // Swallowing this made every schedule stop forever with no signal anywhere.
  const broken = { claimDueSchedules() { throw new Error('database is locked'); } };
  const seen = [];
  const runner = sched.startScheduler(broken, { onEvent: (e) => seen.push(e) });
  runner.tick();
  runner.stop();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, 'schedule_error');
  assert.match(seen[0].error, /locked/);
});
