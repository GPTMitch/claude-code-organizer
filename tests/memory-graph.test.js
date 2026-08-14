'use strict';
// The graph's value is entirely in which edges it REFUSES to draw. A linker
// that connects everything is indistinguishable from one that connects nothing,
// so most of these tests assert absence.

const test = require('node:test');
const assert = require('node:assert');
const graph = require('../src/memory/graph');

const mem = (id, title, body, extra = {}) => ({ id, title, body, agent: 'scout', kind: 'fact', created_at: 1000 + id, ...extra });
const build = (memories) => graph.build({ memories });
const linked = (g, a, b) => g.edges.some((e) =>
  (e.source === a && e.target === b) || (e.source === b && e.target === a));

test('explicit [[refs]] become edges', () => {
  const g = build([
    mem(1, 'Summer Newman', 'Works the [[Beaver Dam Rd]] listing.'),
    mem(2, 'Beaver Dam Rd', 'A house in McHenry.'),
  ]);
  assert.ok(linked(g, 'mem:1', 'mem:2'));
  assert.equal(g.edges.find((e) => e.kind === 'refers').strength, 1);
});

test('a ref to something that does not exist does not invent a node', () => {
  const g = build([mem(1, 'A', 'See [[Nothing At All]].')]);
  assert.equal(g.nodes.length, 1);
  assert.equal(g.edges.length, 0);
});

test('refs tolerate a path or a .md extension, which is how Mitchell writes them', () => {
  const g = build([
    mem(1, 'A', 'See [[Claude/Knowledgebase/Milo/memory/beaver-dam.md]].'),
    mem(2, 'beaver-dam', 'the house'),
  ]);
  assert.ok(linked(g, 'mem:1', 'mem:2'));
});

test('two memories sharing only stopwords are NOT related', () => {
  const g = build([
    mem(1, 'One', 'This is the thing that we should do when we can, because it is good.'),
    mem(2, 'Two', 'That is the thing they would take, so it can be done well and it is good.'),
  ]);
  assert.equal(g.edges.length, 0, 'common words must not create a link');
  assert.equal(g.stats.isolated, 2);
});

test('two memories sharing a distinctive term ARE related', () => {
  const g = build([
    mem(1, 'Closing', 'Perkinston closing scheduled with the credit union.'),
    mem(2, 'Payoff', 'Perkinston payoff figure requested from the credit union.'),
  ]);
  assert.ok(linked(g, 'mem:1', 'mem:2'));
  assert.equal(g.edges[0].kind, 'relates');
});

test('a term present in almost every memory stops being evidence', () => {
  // "listing" in all six. Only the pair that ALSO shares something rare links.
  const rows = [];
  for (let i = 1; i <= 6; i += 1) rows.push(mem(i, `L${i}`, `listing listing listing item${i}`));
  rows.push(mem(7, 'L7', 'listing Perkinston'));
  rows.push(mem(8, 'L8', 'listing Perkinston'));
  const g = build(rows);
  assert.ok(linked(g, 'mem:7', 'mem:8'));
  assert.ok(!linked(g, 'mem:1', 'mem:2'), 'the ubiquitous term must not link everything');
});

test('no node exceeds the inferred-edge cap', () => {
  // Twenty memories about the same thing, so every one of them is a candidate
  // link for the other nineteen. Two details make this actually exercise the
  // cap rather than passing vacuously: the bodies are SHORT (a long body
  // dilutes similarity below the threshold on its own, so the cap would never
  // be reached), and twenty-one unrelated memories pad the corpus so "survey"
  // stays below the ubiquity ceiling instead of being dismissed as noise.
  const rows = [];
  for (let i = 1; i <= 20; i += 1) rows.push(mem(i, `S${i}`, 'perkinston survey'));
  for (let i = 21; i <= 41; i += 1) rows.push(mem(i, `F${i}`, `filler${i} unrelated${i}`));
  const g = build(rows);
  const hubInferred = g.edges.filter((e) =>
    e.kind === 'relates' && (e.source === 'mem:1' || e.target === 'mem:1')).length;
  assert.ok(hubInferred > 0, 'the hub must actually attract edges, or the cap is untested');
  assert.ok(g.edges.length < 20 * 19 / 2, 'without a cap this would be the complete graph');
  for (const n of g.nodes) {
    const inferred = g.edges.filter((e) =>
      e.kind === 'relates' && (e.source === n.id || e.target === n.id)).length;
    assert.ok(inferred <= graph.MAX_INFERRED_PER_NODE, `${n.id} has ${inferred}`);
  }
});

test('an explicit ref is never downgraded to an inferred edge', () => {
  const g = build([
    mem(1, 'Perkinston A', 'Perkinston closing. See [[Perkinston B]].'),
    mem(2, 'Perkinston B', 'Perkinston closing.'),
  ]);
  const e = g.edges.filter((x) =>
    (x.source === 'mem:1' && x.target === 'mem:2') || (x.source === 'mem:2' && x.target === 'mem:1'));
  assert.equal(e.length, 1, 'exactly one edge per pair');
  assert.equal(e[0].kind, 'refers');
});

test('nodes of every kind land in one graph and keep their kind', () => {
  const g = graph.build({
    memories: [mem(1, 'M', 'Perkinston')],
    notes: [{ title: 'N', body: 'Perkinston', author: 'mitchell', created_at: 5 }],
    research: [{ id: 3, question: 'Q', answer: 'Perkinston', agent: 'scout', created_at: 6, status: 'done', sources: [{ note: 'x' }] }],
    lessons: [{ agent: 'scout', title: 'L', body: 'Perkinston', weight: 3, learned: '2026-01-01T00:00:00Z' }],
  });
  assert.deepEqual(new Set(g.nodes.map((n) => n.kind)), new Set(['fact', 'note', 'research', 'lesson']));
  assert.equal(g.nodes.length, 4);
});

test('nodes come back oldest first, so the map can replay growth', () => {
  const g = build([mem(3, 'C', 'x'), mem(1, 'A', 'y'), mem(2, 'B', 'z')]);
  const times = g.nodes.map((n) => n.at);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test('degree is reported, so an isolated memory looks isolated', () => {
  const g = build([
    mem(1, 'A', 'Perkinston'), mem(2, 'B', 'Perkinston'), mem(3, 'C', 'unrelated entirely'),
  ]);
  assert.equal(g.nodes.find((n) => n.id === 'mem:3').degree, 0);
  assert.ok(g.nodes.find((n) => n.id === 'mem:1').degree > 0);
});

test('neighbours returns the strongest links first, with the nodes attached', () => {
  const g = build([
    mem(1, 'A', 'Perkinston. See [[B]].'),
    mem(2, 'B', 'Perkinston'),
    mem(3, 'C', 'Perkinston'),
  ]);
  const n = graph.neighbours(g, 'mem:1');
  assert.ok(n.length >= 1);
  assert.equal(n[0].kind, 'refers');
  assert.ok(n[0].node.title);
  assert.deepEqual(n.map((x) => x.strength), [...n.map((x) => x.strength)].sort((a, b) => b - a));
});

test('a memory linking to itself is impossible', () => {
  const g = build([mem(1, 'Self', 'See [[Self]].')]);
  assert.equal(g.edges.length, 0);
});

test('two records with the same title are linked as the same subject', () => {
  // A note and a project both called "Beaver Dam Rd" are one thing seen twice.
  // Left unlinked they render as two identical dots, which reads as a bug in
  // the map rather than as two records.
  const g = graph.build({
    memories: [mem(1, 'Beaver Dam Rd', 'Seller side, closing November.')],
    notes: [{ title: 'Beaver Dam Rd', body: 'Buyer wants a November close.', author: 'mitchell', created_at: 9 }],
  });
  const e = g.edges.find((x) => x.kind === 'same');
  assert.ok(e, 'an exact title match must link');
  assert.equal(e.strength, 1);
  assert.equal(g.stats.isolated, 0);
});

test('a same-subject link counts as written down, not inferred', () => {
  const g = graph.build({
    memories: [mem(1, 'Beaver Dam Rd', 'x')],
    notes: [{ title: 'Beaver Dam Rd', body: 'y', author: 'm', created_at: 9 }],
  });
  assert.equal(g.stats.explicit, 1);
  assert.equal(g.stats.inferred, 0);
});

test('same-title matching is case and whitespace insensitive but not fuzzy', () => {
  const g = graph.build({
    memories: [mem(1, 'Beaver Dam Rd', 'x'), mem(2, '  beaver dam rd  ', 'y'), mem(3, 'Beaver Dam Road', 'z')],
  });
  assert.ok(g.edges.some((e) => e.kind === 'same' && [e.source, e.target].includes('mem:2')));
  assert.ok(!g.edges.some((e) => e.kind === 'same' && [e.source, e.target].includes('mem:3')),
    '"Road" is a different string; guessing at near-misses is how a map fills with wrong links');
});

test('a memory naming another memory by title links to it', () => {
  // The refusal a person would call obviously wrong. Unigram overlap scored this
  // 0.10 against a 0.12 threshold: the metric normalises by union, so a short
  // memory naming a long entity is punished for its other words, and a
  // three-word proper noun was treated as three unrelated words.
  const g = build([
    mem(1, 'Next Level Realty', 'The brokerage on Pass Road.'),
    mem(2, 'Summer Newman', 'Agent at Next Level Realty. Prefers email.'),
  ]);
  assert.ok(linked(g, 'mem:1', 'mem:2'), 'naming a title verbatim must link');
  assert.equal(g.edges.find((e) => e.kind === 'names').strength, 0.9);
});

test('naming is verbatim, not fuzzy — a title with an extra word is a different title', () => {
  // The limit of this rule, stated rather than glossed over. "Next Level Realty
  // office" is not what the body says, and guessing that it meant the same thing
  // is how a graph fills with links nobody wrote. Term overlap still gets a vote.
  const g = build([
    mem(1, 'Next Level Realty office', 'The brokerage on Pass Road.'),
    mem(2, 'Summer Newman', 'Agent at Next Level Realty. Prefers email.'),
  ]);
  assert.ok(!g.edges.some((e) => e.kind === 'names'));
});

test('a short or single-word title occurring in a body is NOT treated as a reference', () => {
  // "Notes" appearing in a sentence is a coincidence; treating it as evidence is
  // how a graph fills with links nobody meant.
  const g = build([
    mem(1, 'Notes', 'a place for things'),
    mem(2, 'Closing', 'I left some notes about the survey.'),
  ]);
  assert.ok(!g.edges.some((e) => e.kind === 'names'));
});

test('many records sharing one title link as a chain, not a clique', () => {
  // A nightly research job asks the same question every night. Linking every
  // pair is quadratic: a year would be 66,000 solid edges rendered as the
  // strongest evidence class — a black scribble. A chain says the same thing.
  const rows = [];
  for (let i = 1; i <= 40; i += 1) rows.push(mem(i, 'Nightly market check', `run ${i}`));
  const g = build(rows);
  const same = g.edges.filter((e) => e.kind === 'same');
  assert.equal(same.length, 39, 'n-1 edges, not n(n-1)/2');
  for (const n of g.nodes) {
    const deg = same.filter((e) => e.source === n.id || e.target === n.id).length;
    assert.ok(deg <= 2, `${n.id} has ${deg} same-edges; a chain gives at most 2`);
  }
});

test('rare terms outweigh common ones — plain Jaccard is not good enough', () => {
  // The stated justification for the IDF weighting, and it needs care to test:
  // if the common term is common ENOUGH the categorical ubiquity rule zeroes the
  // pair and the weighting is never consulted — which is how an earlier version
  // of this test passed with the weighting replaced by 1.
  //
  // So "listing" is in exactly half the corpus: common, but under the ubiquity
  // ceiling. A and B share only that; A and C share "perkinston", which two
  // memories have. Under plain Jaccard both pairs score 1/3 and are
  // indistinguishable. Only the weighting separates them.
  const rows = [
    mem(1, 'A', 'listing perkinston'),
    mem(2, 'B', 'listing rooftop'),
    mem(3, 'C', 'perkinston skylight'),
    mem(4, 'D', 'listing awning'),
    mem(5, 'E', 'listing gazebo'),
  ];
  for (let i = 6; i <= 10; i += 1) rows.push(mem(i, `Pad${i}`, `filler${i} junk${i}`));
  const g = build(rows);
  const strength = (a, b) => {
    const e = g.edges.find((x) => (x.source === a && x.target === b) || (x.source === b && x.target === a));
    return e ? e.strength : 0;
  };
  assert.ok(strength('mem:1', 'mem:3') > 0, 'the rare-term pair must link at all');
  assert.ok(strength('mem:1', 'mem:3') > strength('mem:1', 'mem:2'),
    `the rare shared term must produce the stronger link (rare ${strength('mem:1', 'mem:3')} vs common ${strength('mem:1', 'mem:2')})`);
});

