'use strict';
// ---------------------------------------------------------------------------
// Scheduled work — the agency doing things while nobody is watching.
// ---------------------------------------------------------------------------
//
// This is the feature with the worst failure mode in the whole system, because
// it runs when there is no one to notice it going wrong. Two properties matter
// more than anything else it does:
//
//   1. A slot fires at most once. `claimDueSchedules` advances `next_run` inside
//      an IMMEDIATE transaction with a compare-and-swap, BEFORE any work starts,
//      so a process that dies mid-job finds the slot already moved and a second
//      runner racing for it loses cleanly. The alternative failure sends a second
//      email, and there is no undo for that.
//
//      An earlier version of this comment claimed the read and the write were
//      one statement. They were not — it was a SELECT then a loop of UPDATEs —
//      and the claim survived only because a single process could not observe
//      the gap. Two can, and two is the normal case here.
//
//   2. Autonomy is not widened by being scheduled. A scheduled run goes through
//      exactly the same MCP boundary as a chat turn, so provenance, the voice
//      check and the daily cap all still apply. "It was on a schedule" is not a
//      reason to trust a recipient more, and the code path does not offer one.
//
// It deliberately does NOT catch up on missed runs. If the Mac was asleep for
// two days, the agent should do tonight's work tonight — not eight backlogged
// digests at once, which is the classic cron mistake and reads to a recipient
// as a malfunction.

const { execFile } = require('child_process');
const registry = require('../agents/registry');
const { buildAgentLaunch } = require('./spawn');

const CLAUDE = process.env.CCO_CLAUDE_CMD || '/opt/homebrew/bin/claude';
const RUN_TIMEOUT_MS = Number(process.env.MILO_SCHEDULE_TIMEOUT_MS || 600000);
const TICK_MS = Number(process.env.MILO_SCHEDULE_TICK_MS || 60000);

/** Human phrasing for an interval, used in the UI and in the run's own brief. */
function describeEvery(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `every ${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 60);
  if (h < 24) return `every ${h} hour${h === 1 ? '' : 's'}`;
  const d = Math.round(h / 24);
  return `every ${d} day${d === 1 ? '' : 's'}`;
}

function briefFor(job) {
  return [
    `Scheduled job: ${job.title}`,
    `This runs ${describeEvery(job.every_ms)}. Nobody is watching it right now.`,
    '',
    job.body || '',
    '',
    'Because this is unattended:',
    '- Work from the record, not from recollection. `recall` and `search_history` are how you find',
    '  out what you already know; do not assume a fresh session remembers the last run.',
    '- If you learn something durable, write it down with `remember` so the next run has it.',
    '- The rules on who you may write to are unchanged by this being scheduled. Anything aimed at',
    '  Mitchell\'s people queues for his approval, and that is a normal outcome, not a failure.',
    '- If there is nothing worth doing this cycle, say so in one line and stop. A scheduled job that',
    '  manufactures work to look busy is worse than one that no-ops.',
    '',
    'Finish with a single short paragraph saying what you did. That paragraph is what Mitchell sees.',
  ].join('\n');
}

/**
 * Run one scheduled job to completion. Resolves with a result string — it never
 * rejects, because a scheduled job failing must not take the runner down with
 * it and leave every other schedule dead.
 */
function runJob(db, job, { busUrl } = {}) {
  return new Promise((resolve) => {
    const agent = registry.loadAgent(job.agent);
    if (!agent) return resolve(`skipped: no such agent "${job.agent}"`);

    const launch = buildAgentLaunch(agent, { cliKey: 'claude', busUrl, tileId: `sched_${job.id}` });
    const args = [
      '--print',
      ...launch.args.filter((a, i, arr) => {
        if (a === '--print' || a === '--verbose') return false;
        return a.startsWith('--') || (arr[i - 1] || '').startsWith('--');
      }),
      briefFor(job),
    ];

    execFile(CLAUDE, args, {
      cwd: launch.cwd,
      env: { ...process.env, ...launch.env, PATH: process.env.PATH, MILO_SCHEDULE_ID: String(job.id) },
      timeout: RUN_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      const out = String(stdout || '').trim();
      if (err && !out) return resolve(`failed: ${String(stderr || err.message).trim().slice(0, 400)}`);
      resolve(out.slice(-1500) || 'ran, but said nothing');
    });
  });
}

/**
 * The runner. One timer for the whole agency.
 *
 * `running` is a guard against overlap: a job that takes longer than the tick
 * must not have a second copy started on top of it, which is how a nightly
 * digest becomes four nightly digests.
 */
function startScheduler(db, { busUrl, onEvent } = {}) {
  const running = new Set();
  let timer = null;
  let stopped = false;

  async function tick() {
    if (stopped) return;
    let due = [];
    try { due = db.claimDueSchedules(Date.now()); }
    catch (err) {
      // A locked or corrupt database made every schedule stop indefinitely with
      // no signal anywhere — the same shape as reporting a broken search as "no
      // results". The runner must survive it, but it must also say so.
      due = [];
      if (onEvent) onEvent({ kind: 'schedule_error', error: String(err && err.message || err) });
    }
    for (const job of due) {
      if (running.has(job.id)) continue;      // still working from last time
      running.add(job.id);
      if (onEvent) onEvent({ kind: 'schedule_started', job });
      runJob(db, job, { busUrl })
        .then((result) => {
          try { db.finishSchedule(job.id, result); } catch (_) {}
          if (onEvent) onEvent({ kind: 'schedule_finished', job, result });
        })
        .finally(() => running.delete(job.id));
    }
  }

  timer = setInterval(tick, TICK_MS);
  if (timer.unref) timer.unref();           // never hold the process open
  setTimeout(tick, 3000).unref?.();          // one early tick after boot

  return {
    tick,
    running: () => [...running],
    stop() { stopped = true; if (timer) clearInterval(timer); },
  };
}

module.exports = { startScheduler, runJob, briefFor, describeEvery, TICK_MS };
