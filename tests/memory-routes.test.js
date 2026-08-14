'use strict';
// ---------------------------------------------------------------------------
// Memory: what recall returns, and what it must not lose.
// ---------------------------------------------------------------------------
//
// These test the db + graph layer directly rather than over HTTP. The routes
// are a thin projection of exactly these calls, and a test that stands up a
// server proves the socket works, not that recall surfaces the right thing.

const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-memory-'));
process.env.MILO_HOME = TMP;
process.env.MILO_DB = path.join(TMP, 'agency.db');

const test = require('node:test');
const assert = require('node:assert');
const db = require('../src/bus/db');
const graph = require('../src/memory/graph');

test.after(() => { db.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

const found = (results, ref) => results.some((r) => r.ref === ref);

// ---------------------------------------------------------------------------
// Recall — the neighbour is the point
// ---------------------------------------------------------------------------

test('recalling a memory surfaces what it is linked to', () => {
  const summer = db.writeMemory({
    agent: 'scout', title: 'Summer Newman',
    body: 'Agent at Next Level Realty. Works the [[Beaver Dam Rd]] listing.',
  });
  const house = db.writeMemory({
    agent: 'scout', title: 'Beaver Dam Rd',
    body: 'A house in McHenry, Mississippi. Closed April 2026.',
  });

  // What a search alone gives you: the one thing you asked about.
  const hits = db.searchAll('Summer Newman');
  assert.ok(found(hits, `mem:${summer.id}`), 'the memory itself is findable');

  // What recall adds: the thing it is attached to, which the query never named.
  const g = graph.build({ memories: db.listMemories('scout') });
  const near = graph.neighbours(g, `mem:${summer.id}`);
  const neighbour = near.find((n) => n.node.id === `mem:${house.id}`);
  assert.ok(neighbour, 'the [[linked]] memory comes back with it');
  assert.equal(neighbour.kind, 'refers', 'an explicit link, not an inferred one');
  assert.equal(neighbour.node.title, 'Beaver Dam Rd');
});

// ---------------------------------------------------------------------------
// Search — punctuation must not throw
// ---------------------------------------------------------------------------
//
// FTS5 treats bare punctuation as syntax, so an unquoted email address or an
// apostrophe is a *parse error*, not a miss. A search box that throws a 500
// when someone types a client's email is the failure this guards.

test('a query with punctuation returns nothing rather than throwing', () => {
  db.writeMemory({ agent: 'scout', title: 'Contact', body: 'Reach her at who@example.com — she does not answer texts.' });

  for (const q of ['who@example.com', "don't", '???', 'a@b.c "unclosed', "O'Brien & Sons, Inc.", '']) {
    let out;
    assert.doesNotThrow(() => { out = db.searchAll(q); }, `searchAll must survive ${JSON.stringify(q)}`);
    assert.ok(Array.isArray(out), 'always an array, even when the query is unusable');
  }

  // And it is not merely swallowing everything: a real address still matches.
  assert.ok(db.searchAll('who@example.com').some((r) => r.title === 'Contact'));
  assert.deepEqual(db.searchAll('???'), [], 'a query with no usable terms matches nothing');
});

// ---------------------------------------------------------------------------
// Use counting — the only honest measure of a memory's worth
// ---------------------------------------------------------------------------

test('recall reinforces: using a memory increments its use count', () => {
  const m = db.writeMemory({ agent: 'scout', title: 'Uses counter', body: 'x' });
  assert.equal(m.uses, 0);
  assert.equal(m.last_used, null);

  db.usedMemory(m.id);
  db.usedMemory(m.id);

  const after = db.getMemory('scout', 'Uses counter');
  assert.equal(after.uses, 2);
  assert.ok(after.last_used > 0, 'and records when it was last useful');
});

// ---------------------------------------------------------------------------
// Revision, not accumulation
// ---------------------------------------------------------------------------

test('writing the same title again revises that memory rather than duplicating it', () => {
  const first = db.writeMemory({ agent: 'scout', title: 'Their number', body: '228-207-5400', weight: 1 });
  const second = db.writeMemory({ agent: 'scout', title: 'Their number', body: '228-338-6300', weight: 3 });

  assert.equal(second.id, first.id, 'same row');
  assert.equal(second.body, '228-338-6300');
  assert.equal(second.weight, 3);
  assert.equal(db.listMemories('scout').filter((m) => m.title === 'Their number').length, 1);

  // The junk drawer starts as two versions of one fact, so the stale one must
  // be gone from search too, not just from the table.
  assert.equal(db.searchAll('228-207-5400').length, 0, 'the superseded body is no longer findable');
  assert.ok(db.searchAll('228-338-6300').some((r) => r.ref === `mem:${first.id}`));

  // A different agent's memory of the same title is a different memory.
  const other = db.writeMemory({ agent: 'atlas', title: 'Their number', body: 'unknown' });
  assert.notEqual(other.id, first.id);
});

// ---------------------------------------------------------------------------
// Forgetting has to reach the index
// ---------------------------------------------------------------------------
//
// Deleting the row while leaving the FTS entry behind is the worst outcome:
// search keeps returning a hit whose body can never be opened, so the system
// looks like it remembers something it has actually thrown away.

test('forgetting a memory also removes it from the search index', () => {
  const m = db.writeMemory({ agent: 'scout', title: 'Perkinston lot', body: 'Five acres off Jordan Road.' });
  assert.ok(db.searchAll('Perkinston').some((r) => r.ref === `mem:${m.id}`), 'findable before');

  assert.equal(db.forgetMemory('scout', 'Perkinston lot'), true);

  assert.equal(db.getMemory('scout', 'Perkinston lot'), null);
  assert.equal(db.searchAll('Perkinston').length, 0, 'and no longer findable after');
  assert.equal(db.forgetMemory('scout', 'Perkinston lot'), false, 'forgetting twice is not an error');
});

test('a broken search index throws rather than reporting "nothing found"', () => {
  // recall and search_history sit on this, and the shipped skill tells the agent
  // to exhaust both before saying "nothing on record". Swallowing a SQL error
  // therefore produces a confident false negative about Mitchell's own clients.
  const db = require('../src/bus/db');
  const d = db.open();
  d.exec('drop table if exists search');
  assert.throws(() => db.searchAll('anything'), /search|no such table|sql/i);
  // Put it back so the rest of the suite is unaffected.
  d.exec(`create virtual table if not exists search using fts5(
    ref unindexed, kind unindexed, agent unindexed, at unindexed, title, body)`);
});

test('punctuation in a query is still handled, not thrown', () => {
  const db = require('../src/bus/db');
  for (const q of ["who@example.com", "don't", "-- drop", "  ", "a*b"]) {
    assert.doesNotThrow(() => db.searchAll(q), `query ${JSON.stringify(q)} must not throw`);
  }
});
