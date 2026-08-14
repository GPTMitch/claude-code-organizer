'use strict';
// ---------------------------------------------------------------------------
// Deep research — go away, find out, come back with something checkable.
// ---------------------------------------------------------------------------
//
// The difference between this and asking a model a question is that the answer
// has to be traceable. Every claim should have a source row behind it, recorded
// AS THE AGENT READS, not reconstructed at the end — a bibliography assembled
// after the fact is a plausible-looking list, not evidence.
//
// So the agent notes findings as it goes (`research_note`), and the final
// answer is written separately (`research_finish`). If it dies halfway, the
// notes it already took survive and are still useful, which is not true of a
// design that only writes at the end.
//
// It runs with the agent's own browser and mailbox, so "research" can mean
// reading a site AND writing to a company to ask — and the sending rule applies
// unchanged, which is precisely why an address it discovers while researching
// is one it may write to.

const { execFile } = require('child_process');
const registry = require('../agents/registry');
const { buildAgentLaunch } = require('./spawn');

const CLAUDE = process.env.CCO_CLAUDE_CMD || '/opt/homebrew/bin/claude';
const RESEARCH_TIMEOUT_MS = Number(process.env.MILO_RESEARCH_TIMEOUT_MS || 900000); // 15 min

function briefFor(id, question) {
  return [
    `Research question: ${question}`,
    '',
    `This is research job #${id}. Work it properly rather than answering from memory.`,
    '',
    'How to work:',
    `1. Search the web with your browser (browser_open a search engine, then browser_snapshot to read).`,
    '2. Open the promising results and actually read them. A search-results page is not a source.',
    `3. Call research_note(${id}, ...) for each real finding, WITH the url you found it on. Note as you`,
    '   go — do not save it all for the end. If you stop early, the notes you took still have value.',
    '4. Prefer primary sources. Where sources disagree, note the disagreement rather than picking one',
    '   silently.',
    '5. If a question can only be settled by asking someone, you may email a company you found while',
    '   researching. You may not write to anyone in Mitchell\'s world — that needs his approval.',
    '',
    `When you are done, call research_finish(${id}, answer) with a written answer:`,
    '- Lead with the answer, not the process.',
    '- Say plainly what you could NOT establish. An unanswered part named is worth more than a',
    '  confident guess.',
    '- Do not repeat the source list in the answer; the sources are already recorded.',
    '',
    'Do not ask clarifying questions — nobody is watching. Make a reasonable interpretation, say which',
    'one you made, and proceed.',
  ].join('\n');
}

/**
 * Start a research job. Returns as soon as it is running — the caller polls,
 * because the whole point is that this takes minutes and nobody waits.
 */
function start({ db, slug, question, busUrl, onDone }) {
  const agent = registry.loadAgent(slug);
  if (!agent) throw new Error(`unknown agent: ${slug}`);

  const job = db.createResearch({ question, agent: agent.slug });
  const launch = buildAgentLaunch(agent, { cliKey: 'claude', busUrl, tileId: `research_${job.id}` });

  const args = [
    '--print',
    ...launch.args.filter((a, i, arr) => {
      if (a === '--print' || a === '--verbose') return false;
      return a.startsWith('--') || (arr[i - 1] || '').startsWith('--');
    }),
    briefFor(job.id, question),
  ];

  const child = execFile(CLAUDE, args, {
    cwd: launch.cwd,
    env: { ...process.env, ...launch.env, PATH: process.env.PATH, MILO_RESEARCH_ID: String(job.id) },
    timeout: RESEARCH_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  }, (err, stdout, stderr) => {
    // If the agent never called research_finish — it crashed, timed out, or
    // simply stopped — close the job rather than leaving it "running" forever.
    // Its notes are preserved either way.
    const current = db.getResearch(job.id);
    if (current && current.status === 'running') {
      const tail = String(stdout || stderr || '').trim().slice(-4000);
      db.finishResearch(job.id, {
        status: err ? 'failed' : 'done',
        answer: tail || (err ? `stopped: ${String(err.message).slice(0, 300)}` : 'finished without writing an answer'),
      });
    }
    if (typeof onDone === 'function') onDone(db.getResearch(job.id));
  });

  db.setResearchSession(job.id, String(child.pid || ''));
  return job;
}

module.exports = { start, briefFor };
