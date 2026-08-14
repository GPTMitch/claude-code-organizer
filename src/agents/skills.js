'use strict';
// ---------------------------------------------------------------------------
// Skills — knowledge the agent loads only when it needs it.
// ---------------------------------------------------------------------------
//
// The problem this solves is not "the agent doesn't know things". It is that
// everything you tell it up front competes for the same attention, so a prompt
// carrying eight procedures it will not use today is worse than one carrying
// none. Progressive disclosure: the agent always sees the NAMES and one-line
// descriptions — enough to know a thing exists — and pulls the body only when
// it decides the moment has come.
//
// A skill is a directory with a SKILL.md, exactly like the ones Mitchell already
// has under ~/.claude/skills. Same shape on purpose: he can move one across.
//
// The failure mode to design against is a malformed skill taking the agency
// down. A skill is content, and content is allowed to be wrong — every parse
// here is defensive, and a broken skill is skipped and REPORTED rather than
// thrown.

const fs = require('fs');
const path = require('path');
const { MILO_HOME } = require('./registry');

const SKILLS_DIR = process.env.MILO_SKILLS_DIR || path.join(MILO_HOME, 'skills');
const MAX_SKILL_BYTES = 60000;
const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/**
 * Frontmatter, parsed the boring way. Not YAML — a real YAML parser is a
 * dependency and an attack surface for something that only ever needs
 * `key: value`. Unknown keys are kept so a skill can carry its own metadata.
 */
function parseFrontmatter(raw) {
  const m = String(raw).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: String(raw).trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (k) meta[k] = v;
  }
  return { meta, body: m[2].trim() };
}

function readSkill(dir, name) {
  const file = path.join(dir, name, 'SKILL.md');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (err) {
    // No SKILL.md at all means this directory is not a skill — silence is right.
    // Anything else (permissions, a bad symlink, an I/O error) is a skill that
    // exists and cannot be read, and reporting that as "not a skill" is how you
    // stare at a folder wondering why the agent ignores it.
    if (err && err.code === 'ENOENT') return null;
    return { name, file, broken: `could not read SKILL.md (${err.code || 'error'})` };
  }
  const { meta, body } = parseFrontmatter(raw);
  if (!body) return { name, file, broken: 'SKILL.md has no body' };
  return {
    name: meta.name && NAME_RE.test(meta.name) ? meta.name : name,
    description: (meta.description || '').slice(0, 300)
      || `(no description — the agent cannot tell when to use this)`,
    whenToUse: meta['when-to-use'] || meta.whenToUse || '',
    file,
    bytes: Buffer.byteLength(raw),
    body: body.slice(0, MAX_SKILL_BYTES),
    truncated: Buffer.byteLength(body) > MAX_SKILL_BYTES,
  };
}

/** Every skill on disk. Broken ones come back flagged, never thrown. */
function listSkills() {
  let entries = [];
  try { entries = fs.readdirSync(SKILLS_DIR, { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (!NAME_RE.test(e.name)) {
      // Reported, not silently dropped. Copying `~/.claude/skills/Layr` or
      // `artifact_design` across is the stated use case, and a capital letter,
      // a space or an underscore made them vanish without a word — which reads
      // as the feature being broken rather than the name being wrong.
      if (fs.existsSync(path.join(SKILLS_DIR, e.name, 'SKILL.md'))) {
        out.push({ name: e.name, file: path.join(SKILLS_DIR, e.name, 'SKILL.md'),
          broken: 'folder name must be lowercase letters, numbers and hyphens' });
      }
      continue;
    }
    const s = readSkill(SKILLS_DIR, e.name);
    if (s) out.push(s);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Load one by name. The name is validated against the same regex used to list
 * them, so `../../.ssh` cannot address anything: it never matches, and the
 * lookup is against the listed set rather than the filesystem anyway.
 */
function loadSkill(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!NAME_RE.test(n)) return null;
  return listSkills().find((s) => s.name === n) || null;
}

/**
 * The prompt block: names and descriptions ONLY. If this ever includes bodies
 * the feature has become the thing it was built to avoid, so there is a test
 * that asserts a body cannot appear here.
 */
function promptFor() {
  const skills = listSkills().filter((s) => !s.broken);
  if (!skills.length) return '';
  const lines = skills.map((s) => `- ${s.name}: ${s.description}${s.whenToUse ? ` Use when: ${s.whenToUse}` : ''}`);
  return [
    '## Skills available to you',
    'These are procedures you can read in full when you need them. You are seeing the names only —',
    'call `skill_load` with the name to get the actual instructions. Load one when the task matches;',
    'do not guess at the contents of a skill you have not read.',
    '',
    ...lines,
  ].join('\n');
}

// --- shipped skills ---------------------------------------------------------
//
// Two, so the feature is usable the moment it exists rather than being an empty
// mechanism. Both encode things that have already gone wrong here.

const SHIPPED = {
  'checking-before-claiming': {
    description: 'How to answer "do you know about X" without guessing.',
    whenToUse: 'you are about to say you have not seen something, or to state a fact from memory',
    body: `# Checking before claiming

Your memory does not carry between one job and the next. A research job you ran
an hour ago is not in this conversation, and a note you wrote is not either. So
"I haven't looked into that" is a claim about the record, and you have not read
the record.

## Do this
1. \`recall\` with the topic. It returns matching memories AND what they are linked
   to, which is often where the real answer is.
2. \`search_history\` if recall is thin — it is full-text over every turn, note,
   research answer and memory ever written down.
3. Only after both come back empty, say you have not looked into it. Say it
   plainly: "Nothing on record about that" is better than "I don't know."

## Do not
- Do not reconstruct a fact you half-remember and present it flat. If you are
  recalling rather than reading, say which.
- Do not answer from the model's general knowledge when the question is about
  Mitchell's world — his clients, his listings, his decisions. That is exactly
  where a confident wrong answer costs the most.
`,
  },
  'writing-to-strangers': {
    description: 'What you may send on your own, and what has to wait for Mitchell.',
    whenToUse: 'you are about to email anyone at all',
    body: `# Writing to strangers

You have your own mailbox and you may use it. The line is not about tone, it is
about WHOSE relationship is at stake.

## You may send without asking
A company you found yourself while researching — a vendor, a support desk, a
press contact off a public page. You are writing as yourself, about your own
work.

## You may not, and it will be queued for approval
- Anyone Mitchell forwarded to you, or anyone at their company. Forwarding you a
  client's email is him showing you something, not handing you the relationship.
- Anyone on the do-not-contact list.
- Anyone you cannot account for. Unknown provenance queues; that is deliberate.

## You may never
Write as Mitchell, on his behalf, or in a way that implies he asked. Not "Mitchell
asked me to reach out", not his signature, not the brokerage's identity. You have
no credential for his address, so this is not a rule you could break by accident —
but the phrasing can still imply it, and that is checked separately.

## When something is queued
Say so plainly, say why, and move on to what you CAN do. A queued message is not
a failure and does not need an apology.
`,
  },
};

/** Write the shipped skills if they are absent. Never overwrites an edited one. */
function ensureShipped() {
  const written = [];
  for (const [name, s] of Object.entries(SHIPPED)) {
    const dir = path.join(SKILLS_DIR, name);
    const file = path.join(dir, 'SKILL.md');
    if (fs.existsSync(file)) continue;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file,
      `---\nname: ${name}\ndescription: ${s.description}\nwhen-to-use: ${s.whenToUse}\n---\n\n${s.body}`);
    written.push(name);
  }
  return written;
}

module.exports = {
  SKILLS_DIR, listSkills, loadSkill, promptFor, ensureShipped, parseFrontmatter, SHIPPED,
};
