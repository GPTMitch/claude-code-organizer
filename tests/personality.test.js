'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-pers-'));
process.env.MILO_HOME = TMP;

const test = require('node:test');
const assert = require('node:assert');
const registry = require('../src/agents/registry');
const p = require('../src/agents/personality');

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const agent = registry.saveAgent({ slug: 'scout', name: 'Scout', role: 'Research worker', workspace: path.join(TMP, 'ws') });

test('a new agent is someone, not no one', () => {
  const prompt = p.promptFor(agent);
  assert.match(prompt, /# Scout/);
  assert.match(prompt, /Voice/, 'has a voice, not just a job title');
  assert.match(prompt, /When I am wrong/, 'and a stated way of handling error');
});

test('a lesson the agent writes reaches its next prompt', () => {
  p.remember('scout', { title: 'Check the measure before the fix', body: 'os.freemem lied. Verify what a number means.', weight: 5 });
  assert.match(p.promptFor(agent), /Check the measure before the fix/);
  assert.match(p.promptFor(agent), /os\.freemem lied/);
});

test('rewriting a title revises that lesson instead of duplicating it', () => {
  p.remember('scout', { title: 'Same lesson', body: 'first version' });
  p.remember('scout', { title: 'Same lesson', body: 'second version' });
  const hits = p.listLessons('scout').filter((l) => l.title === 'Same lesson');
  assert.equal(hits.length, 1, 'the junk drawer starts as five versions of one idea');
  assert.match(hits[0].body, /second version/);
});

test('weight, not recency, decides what survives the cap', () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-pers2-'));
  process.env.MILO_HOME = fresh;
  delete require.cache[require.resolve('../src/agents/registry')];
  delete require.cache[require.resolve('../src/agents/personality')];
  const reg2 = require('../src/agents/registry');
  const p2 = require('../src/agents/personality');
  const a2 = reg2.saveAgent({ slug: 'scout', name: 'Scout', workspace: path.join(fresh, 'ws') });

  p2.remember('scout', { title: 'Hard-won', body: 'took a real failure to learn', weight: 5 });
  for (let i = 0; i < p2.MAX_LESSONS_IN_PROMPT + 4; i++) {
    p2.remember('scout', { title: `Trivial ${i}`, body: 'a passing observation', weight: 1 });
  }
  const prompt = p2.promptFor(a2);
  assert.match(prompt, /Hard-won/, 'the important lesson must not be pushed out by newer trivia');
  assert.match(prompt, /not shown/, 'and truncation is reported, never silent');

  process.env.MILO_HOME = TMP;
  fs.rmSync(fresh, { recursive: true, force: true });
});

test('the agent can prune its own lessons', () => {
  p.remember('scout', { title: 'Wrong idea', body: 'turned out false' });
  assert.equal(p.forget('scout', 'Wrong idea'), true);
  assert.ok(!p.promptFor(agent).includes('Wrong idea'));
  assert.equal(p.forget('scout', 'never existed'), false);
});

test('a hand-written character overrides the default and is never rewritten by the agent', () => {
  fs.writeFileSync(p.characterPath('scout'), '# Scout\n\nI am blunt and I like maps.\n');
  const prompt = p.promptFor(agent);
  assert.match(prompt, /blunt and I like maps/);
  assert.ok(!prompt.includes('Prefer a short sentence'), 'the default is gone, not merged');
});

test('character comes before the operating rules in the spawn prompt', () => {
  const { buildAgentLaunch } = require('../src/agency/spawn');
  const { args } = buildAgentLaunch(agent, { cliKey: 'claude', busUrl: 'http://x', tileId: 't' });
  const prompt = args[args.indexOf('--append-system-prompt') + 1];
  // An agent that reads its character after a wall of policy has already been
  // told it is a policy engine.
  assert.ok(prompt.indexOf('blunt and I like maps') < prompt.indexOf('You are not alone'));
});
