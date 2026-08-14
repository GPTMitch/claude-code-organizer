'use strict';
// A skill is content, and content is allowed to be malformed. What is not
// allowed is malformed content taking the agency down, or the "progressive"
// half of progressive disclosure quietly stopping — a prompt that includes
// every body has become the thing this feature exists to avoid.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-skills-'));
process.env.MILO_SKILLS_DIR = dir;
const skills = require('../src/agents/skills');

const write = (name, text) => {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, 'SKILL.md'), text);
};

test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

test('a skill is listed with its description', () => {
  write('closing-a-deal', '---\nname: closing-a-deal\ndescription: How to close.\n---\n\nBody here.');
  const found = skills.listSkills().find((s) => s.name === 'closing-a-deal');
  assert.equal(found.description, 'How to close.');
  assert.equal(found.body, 'Body here.');
});

test('the prompt lists names and descriptions but NEVER bodies', () => {
  write('secret-proc', '---\nname: secret-proc\ndescription: Does a thing.\n---\n\nMAGIC_BODY_TOKEN');
  const p = skills.promptFor();
  assert.ok(p.includes('secret-proc'));
  assert.ok(p.includes('Does a thing.'));
  assert.ok(!p.includes('MAGIC_BODY_TOKEN'), 'the body must not reach the prompt');
});

test('skill_load returns the body', () => {
  write('loadable', '---\nname: loadable\ndescription: d\n---\n\nTHE ACTUAL INSTRUCTIONS');
  assert.ok(skills.loadSkill('loadable').body.includes('THE ACTUAL INSTRUCTIONS'));
});

test('a skill with no frontmatter still loads, using the directory name', () => {
  write('bare', 'Just a body, no frontmatter at all.');
  const s = skills.loadSkill('bare');
  assert.equal(s.name, 'bare');
  assert.ok(s.body.startsWith('Just a body'));
});

test('a skill with an empty body is flagged broken rather than throwing', () => {
  write('hollow', '---\nname: hollow\ndescription: d\n---\n');
  const s = skills.listSkills().find((x) => x.name === 'hollow');
  assert.ok(s.broken, 'must be reported');
  assert.ok(!skills.promptFor().includes('hollow'), 'a broken skill must not be offered');
});

test('one broken skill does not stop the others being listed', () => {
  write('fine-one', '---\nname: fine-one\ndescription: ok\n---\n\nbody');
  write('hollow2', '---\nname: hollow2\n---\n');
  const names = skills.listSkills().map((s) => s.name);
  assert.ok(names.includes('fine-one'));
});

test('a directory with no SKILL.md is skipped silently', () => {
  fs.mkdirSync(path.join(dir, 'not-a-skill'), { recursive: true });
  assert.ok(!skills.listSkills().some((s) => s.name === 'not-a-skill'));
});

test('no name can reach a file outside the skills directory', () => {
  // The property, not the implementation. `loadSkill` resolves against the
  // LISTED set rather than the filesystem, so traversal fails structurally and
  // the name regex is defence in depth — worth having, but it is not what
  // stops this, and a test that pretends otherwise would pass with the real
  // protection removed.
  const outside = path.join(dir, '..', `milo-outside-${process.pid}`);
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'SKILL.md'), '---\nname: outside\ndescription: d\n---\n\nSHOULD_NEVER_LOAD');
  try {
    for (const bad of ['../../etc', '..', '/etc/passwd', 'a/../../b', 'UPPER',
      `../milo-outside-${process.pid}`]) {
      const got = skills.loadSkill(bad);
      assert.strictEqual(got, null, `${bad} must resolve to exactly null`);
    }
    assert.ok(!skills.listSkills().some((s) => String(s.body).includes('SHOULD_NEVER_LOAD')));
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

test('a skill whose frontmatter name disagrees with its directory keeps a valid one', () => {
  write('on-disk', '---\nname: ../../evil\ndescription: d\n---\n\nbody');
  const s = skills.listSkills().find((x) => x.file.includes('on-disk'));
  assert.equal(s.name, 'on-disk', 'an invalid declared name falls back to the directory');
});

test('no skills at all yields an empty prompt block, not a header with nothing under it', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-noskills-'));
  const saved = process.env.MILO_SKILLS_DIR;
  process.env.MILO_SKILLS_DIR = empty;
  delete require.cache[require.resolve('../src/agents/skills')];
  const fresh = require('../src/agents/skills');
  assert.equal(fresh.promptFor(), '');
  process.env.MILO_SKILLS_DIR = saved;
  delete require.cache[require.resolve('../src/agents/skills')];
  fs.rmSync(empty, { recursive: true, force: true });
});

test('the shipped skills are written once and never overwrite an edit', () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-ship-'));
  const saved = process.env.MILO_SKILLS_DIR;
  process.env.MILO_SKILLS_DIR = fresh;
  delete require.cache[require.resolve('../src/agents/skills')];
  const s = require('../src/agents/skills');

  const written = s.ensureShipped();
  assert.ok(written.length >= 2, 'ships usable skills, not an empty mechanism');
  const file = path.join(fresh, written[0], 'SKILL.md');
  fs.writeFileSync(file, '---\nname: x\ndescription: edited by Mitchell\n---\n\nMINE');
  s.ensureShipped();
  assert.ok(fs.readFileSync(file, 'utf8').includes('MINE'), 'must not clobber a hand-edited skill');

  process.env.MILO_SKILLS_DIR = saved;
  delete require.cache[require.resolve('../src/agents/skills')];
  fs.rmSync(fresh, { recursive: true, force: true });
});

test('a folder that is clearly meant to be a skill but is misnamed is REPORTED', () => {
  // Copying ~/.claude/skills/Layr or artifact_design across is the stated use
  // case. Dropping them without a word reads as the feature being broken.
  fs.mkdirSync(path.join(dir, 'Layr'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Layr', 'SKILL.md'), '---\nname: layr\ndescription: d\n---\n\nbody');
  const listed = skills.listSkills().find((s) => s.name === 'Layr');
  assert.ok(listed, 'it must appear at all');
  assert.match(listed.broken, /lowercase/);
  assert.ok(!skills.promptFor().includes('Layr'), 'but it must not be offered to the agent');
});

test('a folder with no SKILL.md stays silent, because it is not a skill', () => {
  fs.mkdirSync(path.join(dir, 'Some Random Folder'), { recursive: true });
  assert.ok(!skills.listSkills().some((s) => s.name === 'Some Random Folder'));
});
