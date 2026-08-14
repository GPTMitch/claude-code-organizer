'use strict';
// Delegation is the one feature here whose failure mode is a runaway cost.
// Milo asks Scout, Scout asks Milo, and two model sessions bill each other in a
// circle with nobody watching — which does not look like a bug, it looks like a
// hang. These tests are about the guard, not the feature.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const routes = fs.readFileSync(path.join(__dirname, '..', 'src', 'agency', 'routes.js'), 'utf8');
const mcp = fs.readFileSync(path.join(__dirname, '..', 'src', 'mcp', 'server.js'), 'utf8');
const chat = fs.readFileSync(path.join(__dirname, '..', 'src', 'agency', 'chat.js'), 'utf8');
const spawn = require('../src/agency/spawn');

// The rule the route implements, extracted so it can be exercised directly.
// Kept in step with the source by the tripwire test at the bottom.
function mayDelegate({ from, to, depth, question }) {
  if (!to) return 'unknown agent';
  if (from && from === to) return 'an agent cannot ask itself';
  if (Number(depth) >= 1) return 'already working on a delegated request';
  if (!String(question || '').trim()) return 'question is required';
  return null;
}

test('a delegated agent cannot delegate onward', () => {
  assert.match(mayDelegate({ from: 'scout', to: 'milo', depth: 1, question: 'x' }),
    /already working on a delegated request/);
  assert.equal(mayDelegate({ from: 'milo', to: 'scout', depth: 0, question: 'x' }), null);
});

test('an agent cannot ask itself', () => {
  assert.match(mayDelegate({ from: 'milo', to: 'milo', depth: 0, question: 'x' }), /cannot ask itself/);
});

test('an empty question is refused before a session is ever started', () => {
  assert.match(mayDelegate({ from: 'milo', to: 'scout', depth: 0, question: '   ' }), /question is required/);
});

test('the two-hop cycle that would bill forever is closed', () => {
  // Milo -> Scout is allowed and arrives at depth 1. Scout -> Milo from there
  // must be refused, which is the whole point: one hop out, one answer back.
  assert.equal(mayDelegate({ from: 'milo', to: 'scout', depth: 0, question: 'find x' }), null);
  assert.ok(mayDelegate({ from: 'scout', to: 'milo', depth: 1, question: 'what is x' }));
});

test('the route enforces the depth limit, not just this test file', () => {
  assert.match(routes, /Number\(body\.depth\) >= 1/,
    'the depth guard must exist in the route');
  assert.match(routes, /an agent cannot ask itself/);
});

test('the guard also lives where the TOOL runs, not only in the route', () => {
  // An agent reaches delegation through its MCP tool. A guard that exists only
  // in the HTTP route would be bypassed by anything that already holds a
  // session, so the tool checks the depth it was launched with too.
  assert.match(mcp, /MILO_DELEGATION_DEPTH/);
  assert.match(mcp, /depth >= 1/);
});

test('depth actually reaches the child process', () => {
  // Without this the guard is decorative: the tool would read 0 forever.
  assert.match(chat, /MILO_DELEGATION_DEPTH: String\(Number\(depth\) \|\| 0\)/);
});

test('ask_agent is pre-allowed, or the tool exists and can never be called', () => {
  // The list is stored already namespaced for --allowedTools, so the bare name
  // never appears in it. Asserting the bare name looks right and passes for the
  // wrong reason the moment anyone drops the prefix.
  assert.ok(spawn.AGENCY_TOOLS.includes('mcp__milo-agency__ask_agent'),
    `not pre-allowed: ${spawn.AGENCY_TOOLS.slice(-4).join(', ')}`);
});

test('the delegation prompt tells the receiver to do the work, not bounce it back', () => {
  assert.match(routes, /do the work, do not hand it back/i);
});

test('channel replies run in turn and each agent is shown what was already said', () => {
  // The earlier version fired every member in parallel with only Mitchell's
  // line, so they answered the same question independently and never saw each
  // other — parallel, not coordinating.
  assert.match(routes, /Already said in the channel since/);
  assert.match(routes, /for \(const slug of targets\)/,
    'a sequential loop, not a parallel map');
  assert.ok(!/targets\.map\([^)]*chat\.say/.test(routes),
    'members must not be fired all at once');
});
