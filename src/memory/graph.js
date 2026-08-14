'use strict';
// ---------------------------------------------------------------------------
// The memory graph — what it knows, and what it knows is connected.
// ---------------------------------------------------------------------------
//
// Mitchell asked to SEE memory as a network that grows. That is a display, but
// it only means anything if the links underneath are real. A map of nodes with
// edges invented at render time is a picture of nothing.
//
// So links are earned three ways, in descending order of how much they should
// be trusted:
//
//   1. `[[explicit refs]]` written in the body. Hard edges. This is deliberately
//      the same convention Mitchell already uses in his own MEMORY.md — a
//      notation he has been writing by hand for two years is a better bet than
//      one I invent tonight.
//   2. One memory naming another's title verbatim in its body. Strong, and it
//      catches the case unigram overlap gets wrong: a proper noun is one thing,
//      not three words that happen to co-occur.
//   3. Term overlap on SALIENT words. The weakest, and the one that turns a
//      graph into a hairball if you let it, so it is thresholded and capped.
//
// The third is the one to be suspicious of. Two memories that both contain
// "the" are not related; two that both contain "Beaver Dam Rd" are. That
// distinction is the whole difference between a map and a mess, and it is why
// STOPWORDS below is long and why rare terms count for more than common ones.
//
// UNIFIED NODES. Lessons live in files, research and notes live in their own
// tables, and native memories live here. Rather than copy them into a second
// store — which would drift the first time anyone edited a lesson by hand —
// they are PROJECTED into the graph on read. One store per kind of thing, one
// view over all of them.

const crypto = require('crypto');

// --- salience ---------------------------------------------------------------

// Words that carry no signal about what a memory is ABOUT. A short list makes
// a hairball; the cost of a long one is only that two memories need something
// more specific in common before they are called related, which is the error
// worth making.
const STOPWORDS = new Set(`
a about above after again against all am an and any are aren as at be because been
before being below between both but by can cannot could couldn did didn do does
doesn doing don down during each few for from further had hadn has hasn have haven
having he her here hers herself him himself his how i if in into is isn it its
itself just let me more most mustn my myself no nor not of off on once only or
other ought our ours ourselves out over own same shan she should shouldn so some
such than that the their theirs them themselves then there these they this those
through to too under until up very was wasn we were weren what when where which
while who whom why with won would wouldn you your yours yourself yourselves
also always another any anyone anything back come could day even first get give
go good great have how just keep know like look make many much need new now one
people say see seem take tell thing think time two use want way well will work
using used need needs also via per etc got does done make made
it's don't doesn't didn't can't won't i'm you're we're they're
`.trim().split(/\s+/));

const MIN_TERM_LEN = 3;

/** Salient terms of a piece of text: lowercase, de-punctuated, stopped, unique. */
function terms(text) {
  const out = new Set();
  for (const raw of String(text || '').toLowerCase().split(/[^a-z0-9'’-]+/)) {
    const w = raw.replace(/^[-']+|[-']+$/g, '');
    if (w.length < MIN_TERM_LEN) continue;
    if (STOPWORDS.has(w)) continue;
    if (/^\d+$/.test(w)) continue;          // bare numbers relate nothing
    out.add(w);
  }
  return out;
}

/** Explicit [[refs]] in a body. Returns the raw titles, trimmed. */
function refsIn(text) {
  const out = [];
  const re = /\[\[([^\]]{1,120})\]\]/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const t = m[1].trim();
    if (t) out.push(t);
  }
  return out;
}

/**
 * Similarity between two term sets, weighted so that a RARE shared term counts
 * for more than a common one.
 *
 * Plain Jaccard treats "listing" (in forty memories) the same as "Perkinston"
 * (in two), which is exactly backwards — the rare word is the one that says
 * these two memories are about the same thing. `df` is the document frequency
 * of each term across the corpus; the weight is 1/log(1+df), so a term in
 * every memory contributes almost nothing.
 */
function similarity(a, b, df, total) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  let union = 0;
  const seen = new Set();
  for (const t of a) {
    seen.add(t);
    const w = 1 / Math.log(1 + (df.get(t) || 1));
    union += w;
    if (b.has(t)) shared += w;
  }
  for (const t of b) {
    if (seen.has(t)) continue;
    union += 1 / Math.log(1 + (df.get(t) || 1));
  }
  if (!union) return 0;
  // Down-weighting a ubiquitous term is not enough — with few terms in play it
  // can still clear the threshold on its own. The rule is categorical: if every
  // term two memories share is one that nearly all of them share, they have
  // told us nothing about each other.
  const sharedTerms = [...a].filter((t) => b.has(t));
  if (!sharedTerms.length) return 0;
  const ubiquitous = (t) => (df.get(t) || 1) / Math.max(1, total) > 0.6;
  if (total >= 4 && sharedTerms.every(ubiquitous)) return 0;
  return shared / union;
}

// A pair must clear this to become an edge. Set by looking at real output: too
// low and everything connects to everything, which is the same as nothing
// connecting.
const RELATE_THRESHOLD = Number(process.env.MILO_RELATE_THRESHOLD || 0.12);
// No node may sprout more than this many inferred edges. Without a cap, one
// long memory that mentions everything becomes a hub that means nothing.
const MAX_INFERRED_PER_NODE = 6;

// --- node identity ----------------------------------------------------------

const norm = (s) => String(s || '').trim().toLowerCase();

/** Stable, human-readable node ids, so an edge survives a rebuild. */
const nodeId = {
  lesson: (agent, title) => `lesson:${agent}:${norm(title)}`,
  note: (title) => `note:${norm(title)}`,
  research: (id) => `research:${id}`,
  memory: (id) => `mem:${id}`,
};

const KIND_ORDER = ['lesson', 'memory', 'note', 'research'];

/**
 * Build the whole graph.
 *
 * Deliberately computed rather than stored. The inputs are small (thousands of
 * rows at the outside), and a derived edge table is a cache that goes stale
 * silently the first time someone edits a lesson file — the failure would be
 * invisible, because a slightly wrong graph still looks like a graph.
 *
 * @param {{memories:Array, notes:Array, research:Array, lessons:Array}} src
 */
function build(src = {}) {
  const nodes = [];
  const byId = new Map();
  const byTitle = new Map();   // normalised title -> node, for [[ref]] resolution

  const add = (n) => {
    if (byId.has(n.id)) return byId.get(n.id);
    byId.set(n.id, n);
    nodes.push(n);
    const key = norm(n.title);
    if (key && !byTitle.has(key)) byTitle.set(key, n);
    return n;
  };

  for (const l of src.lessons || []) {
    add({
      id: nodeId.lesson(l.agent, l.title),
      kind: 'lesson',
      title: l.title,
      body: l.body || '',
      agent: l.agent || '',
      weight: Number(l.weight) || 1,
      at: Date.parse(l.learned || '') || 0,
      origin: 'lessons/',
    });
  }
  for (const m of src.memories || []) {
    add({
      id: nodeId.memory(m.id),
      kind: m.kind && m.kind !== 'memory' ? m.kind : 'memory',
      title: m.title,
      body: m.body || '',
      agent: m.agent || '',
      weight: Number(m.weight) || 1,
      at: Number(m.created_at) || 0,
      uses: Number(m.uses) || 0,
      origin: m.source || '',
    });
  }
  for (const n of src.notes || []) {
    add({
      id: nodeId.note(n.title),
      kind: 'note',
      title: n.title,
      body: n.body || '',
      agent: n.author || '',
      weight: 1,
      at: Number(n.created_at) || 0,
      origin: 'notes',
    });
  }
  for (const r of src.research || []) {
    add({
      id: nodeId.research(r.id),
      kind: 'research',
      title: r.question,
      body: [r.answer || '', ...(r.sources || []).map((s) => s.note || '')].join('\n'),
      agent: r.agent || '',
      weight: 2,
      at: Number(r.created_at) || 0,
      origin: r.status || '',
      sources: (r.sources || []).length,
    });
  }

  // --- document frequency, for salience weighting ---------------------------
  const termsOf = new Map();
  const df = new Map();
  for (const n of nodes) {
    const t = terms(`${n.title} ${n.body}`);
    termsOf.set(n.id, t);
    for (const w of t) df.set(w, (df.get(w) || 0) + 1);
  }

  // --- edges ----------------------------------------------------------------
  const edges = [];
  const seenPair = new Set();
  const pairKey = (a, b) => (a < b ? `${a} ${b}` : `${b} ${a}`);

  const link = (a, b, kind, strength) => {
    if (a === b) return false;
    const k = pairKey(a, b);
    if (seenPair.has(k)) return false;          // first (strongest) wins
    seenPair.add(k);
    edges.push({ source: a, target: b, kind, strength: Math.round(strength * 100) / 100 });
    return true;
  };

  // 1a. Same title, different kind. A note called "Beaver Dam Rd" and a project
  //     called "Beaver Dam Rd" are about the same thing, and leaving them as two
  //     unconnected dots with identical labels reads as a bug in the map rather
  //     than as two records. An exact title match is at least as much evidence as
  //     a hand-written ref, so it is laid first and drawn the same weight.
  const sameTitle = new Map();
  for (const n of nodes) {
    const k = norm(n.title);
    if (!k) continue;
    if (!sameTitle.has(k)) sameTitle.set(k, []);
    sameTitle.get(k).push(n);
  }
  for (const group of sameTitle.values()) {
    if (group.length < 2) continue;
    // A CHAIN, not a clique. Linking every pair is quadratic in the group, and
    // research questions have no uniqueness constraint — a nightly job asking
    // the same question for a year would produce 66,000 solid strength-1 edges
    // and render as a black scribble presented as the strongest evidence class.
    // A chain says exactly the same thing (they are all one subject, reachable
    // from each other) in n-1 edges instead of n²/2.
    const ordered = [...group].sort((a, b) => a.at - b.at);
    for (let i = 1; i < ordered.length; i += 1) link(ordered[i - 1].id, ordered[i].id, 'same', 1);
  }

  // 1b. Explicit [[refs]] — hardest evidence, so they are laid early and can
  //    never be displaced by an inferred edge between the same pair.
  for (const n of nodes) {
    for (const ref of refsIn(n.body)) {
      const target = byTitle.get(norm(ref))
        // Tolerate a ref written as a path or with an extension, which is how
        // Mitchell actually writes them in his own notes.
        || byTitle.get(norm(String(ref).split('/').pop().replace(/\.md$/i, '')));
      if (target) link(n.id, target.id, 'refers', 1);
    }
  }

  // 2. A node's TITLE appearing verbatim in another node's body.
  //
  // Much stronger evidence than unigram overlap, and it fixes a refusal a person
  // would call obviously wrong: a memory titled "Next Level Realty office" and
  // one whose body reads "Agent at Next Level Realty" scored 0.10 against a 0.12
  // threshold and did not link, because the metric normalises by union — a short
  // memory naming a long entity is punished for its other words — and because
  // three words of a proper noun were treated as three unrelated unigrams.
  //
  // Only titles long enough to be distinctive count: "Notes" occurring in a body
  // is a coincidence, "Beaver Dam Rd" is not.
  for (const target of nodes) {
    const t = norm(target.title);
    if (t.length < 8 || t.split(/\s+/).length < 2) continue;
    for (const n of nodes) {
      if (n.id === target.id) continue;
      if (norm(n.body).includes(t)) link(n.id, target.id, 'names', 0.9);
    }
  }

  // 3. Inferred relation on salient overlap.
  const inferredCount = new Map();
  const room = (id) => (inferredCount.get(id) || 0) < MAX_INFERRED_PER_NODE;
  const bump = (id) => inferredCount.set(id, (inferredCount.get(id) || 0) + 1);

  const candidates = [];
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const s = similarity(termsOf.get(nodes[i].id), termsOf.get(nodes[j].id), df, nodes.length);
      if (s >= RELATE_THRESHOLD) candidates.push([s, nodes[i].id, nodes[j].id]);
    }
  }
  // Strongest first, so when the per-node cap bites it drops the weakest claim
  // rather than whichever happened to be compared first.
  candidates.sort((a, b) => b[0] - a[0]);
  for (const [s, a, b] of candidates) {
    if (!room(a) || !room(b)) continue;
    if (link(a, b, 'relates', s)) { bump(a); bump(b); }
  }

  // Degree drives node size in the map, so an isolated memory looks isolated.
  const degree = new Map();
  for (const e of edges) {
    degree.set(e.source, (degree.get(e.source) || 0) + 1);
    degree.set(e.target, (degree.get(e.target) || 0) + 1);
  }
  for (const n of nodes) n.degree = degree.get(n.id) || 0;

  nodes.sort((a, b) => (a.at - b.at)
    || (KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)));

  return {
    nodes,
    edges,
    stats: {
      nodes: nodes.length,
      edges: edges.length,
      explicit: edges.filter((e) => e.kind === 'refers' || e.kind === 'same' || e.kind === 'names').length,
      inferred: edges.filter((e) => e.kind === 'relates').length,
      isolated: nodes.filter((n) => !n.degree).length,
      byKind: nodes.reduce((acc, n) => { acc[n.kind] = (acc[n.kind] || 0) + 1; return acc; }, {}),
      span: nodes.length ? [nodes[0].at, nodes[nodes.length - 1].at] : [0, 0],
    },
  };
}

/**
 * What a node connects to, one hop out. This is what makes the graph useful to
 * the AGENT and not just to the eye: recalling a memory should surface what it
 * is attached to, which is most of the value of having linked it at all.
 */
function neighbours(graph, id, limit = 8) {
  const out = [];
  for (const e of graph.edges) {
    if (e.source === id) out.push({ id: e.target, kind: e.kind, strength: e.strength });
    else if (e.target === id) out.push({ id: e.source, kind: e.kind, strength: e.strength });
  }
  out.sort((a, b) => b.strength - a.strength);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return out.slice(0, limit).map((n) => ({ ...n, node: byId.get(n.id) })).filter((n) => n.node);
}

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12);

module.exports = {
  build, neighbours, terms, refsIn, similarity, nodeId, hash,
  RELATE_THRESHOLD, MAX_INFERRED_PER_NODE, STOPWORDS,
};
