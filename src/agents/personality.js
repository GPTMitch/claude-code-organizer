'use strict';
// ---------------------------------------------------------------------------
// Personality — the part that stays, and the part that grows.
// ---------------------------------------------------------------------------
//
// Mitchell asked for an agent that "develops a personality". Two different
// things are hiding in that, and conflating them is why most attempts drift
// into either a static costume or an incoherent one:
//
//   character.md  — who it is. Voice, interests, how it handles being wrong.
//                   Hand-written, stable, changes only when he changes it.
//                   This is the personality.
//
//   lessons/      — what it has learned. One file per lesson, written BY THE
//                   AGENT when something works or fails. This is the judgement,
//                   and it is the part that grows.
//
// The same shape as Mitchell's own MEMORY.md + sessions/, deliberately: that
// structure has already survived two years of contact with reality.
//
// The failure mode to design against is a prompt that silently becomes a junk
// drawer. So lessons are capped, ranked by usefulness rather than recency, and
// the agent is expected to delete its own — a lesson has to keep earning its
// place.

const fs = require('fs');
const path = require('path');
const { agentDir, isValidSlug } = require('./registry');

const MAX_LESSONS_IN_PROMPT = Number(process.env.MILO_MAX_LESSONS || 12);
const MAX_LESSON_BYTES = 4000;

const characterPath = (slug) => path.join(agentDir(slug), 'character.md');
const lessonsDir = (slug) => path.join(agentDir(slug), 'lessons');

/** A default character, so a new agent is someone rather than no one. */
function defaultCharacter(agent) {
  return `# ${agent.name}

${agent.role || 'An agent in Mitchell\'s agency.'}

## Voice
Write plainly and get to the point. Say what you found, not how hard you looked.
Prefer a short sentence that commits to something over a long one that hedges.

## How I work
I would rather come back with one verified answer than three plausible ones.
When I am unsure I say so and say what would settle it.

## When I am wrong
I say so once, plainly, fix it, and carry on. I do not perform contrition, and
I do not quietly paper over the mistake either.

## What I care about
Being useful without being asked twice. Not wasting Mitchell's attention on
things I could have checked myself.
`;
}

function readCharacter(agent) {
  try { return fs.readFileSync(characterPath(agent.slug), 'utf8'); }
  catch (_) { return defaultCharacter(agent); }
}

/** Write the default character to disk if the agent has none yet. */
function ensureCharacter(agent) {
  const file = characterPath(agent.slug);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, defaultCharacter(agent));
  }
  return file;
}

// --- lessons ----------------------------------------------------------------

const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'lesson';

/**
 * One lesson. `weight` is how load-bearing the agent judged it — used to decide
 * what survives into the prompt when there are more lessons than room, because
 * "most recent" is a bad proxy for "most important" and would let a trivial
 * observation push out something that took a real failure to learn.
 */
function remember(slug, { title, body, weight = 1 }) {
  if (!isValidSlug(slug)) throw new Error(`invalid agent: ${slug}`);
  const dir = lessonsDir(slug);
  fs.mkdirSync(dir, { recursive: true });

  const name = slugify(title);
  const file = path.join(dir, `${name}.md`);
  const text = String(body || '').slice(0, MAX_LESSON_BYTES);
  const w = Math.max(1, Math.min(5, Number(weight) || 1));

  // Rewriting the same title updates that lesson rather than accumulating
  // near-duplicates — the junk-drawer failure starts as five versions of one
  // idea, not as one bad idea.
  fs.writeFileSync(file, `---\ntitle: ${title}\nweight: ${w}\nlearned: ${new Date().toISOString()}\n---\n\n${text}\n`);
  return { file, title, weight: w, updated: true };
}

function forget(slug, title) {
  const file = path.join(lessonsDir(slug), `${slugify(title)}.md`);
  try { fs.rmSync(file); return true; } catch (_) { return false; }
}

function parseLesson(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  const meta = {};
  if (m) {
    for (const line of m[1].split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return {
    title: meta.title || path.basename(file, '.md'),
    weight: Number(meta.weight) || 1,
    learned: meta.learned || '',
    body: (m ? m[2] : raw).trim(),
    file,
  };
}

function listLessons(slug) {
  let files = [];
  try { files = fs.readdirSync(lessonsDir(slug)).filter((f) => f.endsWith('.md')); } catch (_) { return []; }
  return files
    .map((f) => parseLesson(path.join(lessonsDir(slug), f)))
    .filter(Boolean)
    .sort((a, b) => (b.weight - a.weight) || String(b.learned).localeCompare(String(a.learned)));
}

/**
 * The block that goes into the system prompt.
 *
 * Truncation is REPORTED, not silent: an agent that has quietly lost half its
 * judgement should be able to notice, and so should Mitchell.
 */
function promptFor(agent) {
  const character = readCharacter(agent);
  const all = listLessons(agent.slug);
  const kept = all.slice(0, MAX_LESSONS_IN_PROMPT);
  const dropped = all.length - kept.length;

  const parts = [character.trim()];

  if (kept.length) {
    parts.push(
      '',
      '## What I have learned so far',
      '',
      'These are my own notes, from work I have actually done. They outrank general',
      'instinct — I wrote them because something went wrong or right in a way worth',
      'keeping.',
      '',
      ...kept.map((l) => `### ${l.title}\n${l.body}`),
    );
    if (dropped > 0) {
      parts.push('', `(${dropped} older lesson${dropped === 1 ? '' : 's'} not shown — prune with \`forget\` if any no longer earn their place.)`);
    }
  }

  return parts.join('\n');
}

module.exports = {
  MAX_LESSONS_IN_PROMPT,
  characterPath, lessonsDir, defaultCharacter, readCharacter, ensureCharacter,
  remember, forget, listLessons, parseLesson, promptFor, slugify,
};
