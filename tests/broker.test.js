'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-broker-'));
process.env.MILO_HOME = TMP;
process.env.MILO_DB = path.join(TMP, 'agency.db');

const test = require('node:test');
const assert = require('node:assert');
const registry = require('../src/agents/registry');
const db = require('../src/bus/db');
const { createBroker } = require('../src/vault/broker');
const { GRANT_TTL_MS } = require('../src/vault/classify');

test.after(() => { db.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

// A stand-in vault, so these tests exercise the guards without touching the
// real login Keychain.
const vault = {
  store: new Map([['google:agent', 'token-abc'], ['github:milo', 'ghp_xyz']]),
  get(h) { return this.store.has(h) ? this.store.get(h) : null; },
  has(h) { return this.store.has(h); },
};

registry.saveAgent({
  slug: 'atlas', name: 'Atlas', workspace: path.join(TMP, 'ws-atlas'),
  credentials: ['google:agent'],
  capabilities: ['browser', 'email:read', 'email:write'],
});
// Scout holds the email:read *capability* but no credentials. That separation
// is deliberate: it makes the ACL the only thing that can stop it, so the test
// below cannot pass because some earlier check happened to fire first.
registry.saveAgent({
  slug: 'scout', name: 'Scout', workspace: path.join(TMP, 'ws-scout'),
  credentials: [], capabilities: ['bus', 'email:read'],
});

const broker = createBroker({ db, registry, vault });

// ---------------------------------------------------------------------------
// The guard: an agent may only use credentials its manifest grants.
//
// Delete the `agent.credentials.includes(credential)` check in broker.js and
// these fail. The manifest is the authority — not what the agent asks for.
// ---------------------------------------------------------------------------

test('an agent cannot use a credential it was not granted', () => {
  const r = broker.request({ agent: 'atlas', action: 'email.read', credential: 'github:milo' });
  assert.equal(r.outcome, 'denied');
  assert.match(r.reason, /not granted/);
});

test('an agent with no credentials cannot borrow another agent\'s', () => {
  const r = broker.request({ agent: 'scout', action: 'email.read', credential: 'google:agent' });
  assert.equal(r.outcome, 'denied');
  // Assert *which* guard refused it. Without this the test would still pass if
  // the ACL were removed, because the capability check would fire first — and
  // it would look like coverage it does not have.
  assert.match(r.reason, /is not granted google:agent/);
});

test('an unknown agent is refused outright', () => {
  const r = broker.request({ agent: 'ghost', action: 'email.read', credential: 'google:agent' });
  assert.equal(r.outcome, 'denied');
  assert.match(r.reason, /unknown agent/);
});

test('a granted handle that is not in the vault is refused, not guessed at', () => {
  registry.saveAgent({
    slug: 'atlas', workspace: path.join(TMP, 'ws-atlas'),
    credentials: ['google:agent', 'stripe:missing'],
    capabilities: ['browser', 'email:read', 'email:write'],
  });
  const r = broker.request({ agent: 'atlas', action: 'email.read', credential: 'stripe:missing' });
  assert.equal(r.outcome, 'denied');
  assert.match(r.reason, /not in the vault/);
});

test('withSecret refuses an ungranted handle and never returns the value', async () => {
  await assert.rejects(
    () => broker.withSecret('atlas', 'github:milo', (v) => v),
    /not granted/
  );
  // And the granted one resolves in-process only, via the callback.
  const seen = await broker.withSecret('atlas', 'google:agent', (v) => v.length);
  assert.equal(seen, 'token-abc'.length);
});

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

test('an agent without the browser capability cannot drive a browser', () => {
  const r = broker.request({ agent: 'scout', action: 'browser.navigate', detail: { url: 'https://example.com' } });
  assert.equal(r.outcome, 'denied');
  assert.match(r.reason, /capability "browser"/);
});

// ---------------------------------------------------------------------------
// Read runs, write waits
// ---------------------------------------------------------------------------

test('a read runs immediately', () => {
  const r = broker.request({ agent: 'atlas', action: 'email.read', credential: 'google:agent' });
  assert.equal(r.outcome, 'allowed');
});

test('a write is held for approval and never silently performed', () => {
  const r = broker.request({
    agent: 'atlas', action: 'email.send', credential: 'google:agent',
    detail: { to: 'someone@example.com', subject: 'hi' },
  });
  assert.equal(r.outcome, 'pending');
  assert.ok(r.approvalId);
  const row = db.getApproval(r.approvalId);
  assert.equal(row.status, 'pending');
  assert.equal(row.detail.to, 'someone@example.com', 'the queue shows what would be sent');
});

test('an action nobody has classified is held, not run', () => {
  const r = broker.request({ agent: 'atlas', action: 'wire.transfer', detail: { amount: 5000 } });
  assert.equal(r.outcome, 'pending');
});

test('approving wakes the waiting agent', async () => {
  const r = broker.request({ agent: 'atlas', action: 'email.send', credential: 'google:agent' });
  const waiting = broker.awaitDecision(r.approvalId, 5000);
  const decided = broker.decide(r.approvalId, 'approved');
  assert.equal(decided.status, 'approved');
  assert.equal((await waiting).status, 'approved');
});

test('a decision cannot be flipped after the fact', () => {
  const r = broker.request({ agent: 'atlas', action: 'email.send', credential: 'google:agent' });
  assert.equal(broker.decide(r.approvalId, 'approved').status, 'approved');
  assert.equal(broker.decide(r.approvalId, 'denied'), null, 'a second decision must not take');
});

// ---------------------------------------------------------------------------
// Browser origin grants
// ---------------------------------------------------------------------------

test('approving interaction on an origin covers that origin only, for a window', () => {
  const url = 'https://example.com/signup';
  const first = broker.request({ agent: 'atlas', action: 'browser.interact', detail: { url } });
  assert.equal(first.outcome, 'pending', 'the first click on a new origin asks');

  broker.decide(first.approvalId, 'approved');

  const second = broker.request({ agent: 'atlas', action: 'browser.interact', detail: { url: 'https://example.com/step2' } });
  assert.equal(second.outcome, 'allowed', 'same origin is covered');

  const other = broker.request({ agent: 'atlas', action: 'browser.interact', detail: { url: 'https://elsewhere.com/x' } });
  assert.equal(other.outcome, 'pending', 'a different origin is not covered');

  const grants = broker.grantsFor('atlas');
  assert.equal(grants.length, 1);
  assert.ok(grants[0].expiresAt - Date.now() <= GRANT_TTL_MS);
});

test('a payment origin is never covered by a grant, even after approval', () => {
  const url = 'https://paypal.com/checkout';
  const first = broker.request({ agent: 'atlas', action: 'browser.interact', detail: { url } });
  assert.equal(first.outcome, 'pending');
  broker.decide(first.approvalId, 'approved');

  const second = broker.request({ agent: 'atlas', action: 'browser.interact', detail: { url } });
  assert.equal(second.outcome, 'pending', 'every payment interaction re-asks');
  assert.equal(broker.grantsFor('atlas').filter((g) => g.origin.includes('paypal')).length, 0);
});

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

test('denials are audited, not just successes', () => {
  broker.request({ agent: 'atlas', action: 'email.read', credential: 'github:milo' });
  const denied = db.readAudit({ agent: 'atlas' }).filter((r) => r.outcome === 'denied');
  assert.ok(denied.length > 0, 'a refused request is the more interesting log line');
});

test('an audit row never carries a secret value', () => {
  broker.request({ agent: 'atlas', action: 'email.read', credential: 'google:agent' });
  const dump = JSON.stringify(db.readAudit({}));
  for (const secret of vault.store.values()) {
    assert.ok(!dump.includes(secret), 'secret values must never reach the audit log');
  }
});
