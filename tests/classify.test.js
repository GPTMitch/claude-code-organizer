'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {
  classify, needsApproval, READ_ACTIONS, ALWAYS_WRITE,
  isHighRiskOrigin, isGranted, grantKey, GRANT_TTL_MS,
} = require('../src/vault/classify');

// ---------------------------------------------------------------------------
// The guard: unknown actions must be treated as writes.
//
// This is the one that matters. If `classify` ever returns 'read' by default,
// every tool added later ships unguarded and the first sign of it is an email
// that went out. Flip the final `return 'write'` to 'read' and these fail.
// ---------------------------------------------------------------------------

test('an unknown action is a write, not a read', () => {
  assert.equal(classify('some.tool.we.have.not.written.yet'), 'write');
  assert.equal(classify('email.sendLater'), 'write');
  assert.equal(classify('wire.transfer'), 'write');
  assert.equal(needsApproval('anything.new'), true);
});

test('an empty or non-string action is a write', () => {
  for (const bad of ['', '   ', null, undefined, 42, {}, []]) {
    assert.equal(classify(bad), 'write', `classify(${JSON.stringify(bad)}) must be write`);
  }
});

test('every ALWAYS_WRITE action classifies as a write', () => {
  for (const a of ALWAYS_WRITE) {
    assert.equal(classify(a), 'write', `${a} must require approval`);
  }
});

test('sending, posting, buying and account creation are never reads', () => {
  for (const a of ['email.send', 'social.post', 'payment.charge', 'account.create',
                   'sms.send', 'api.post', 'file.delete', 'shell.exec']) {
    assert.equal(classify(a), 'write', `${a} must require approval`);
  }
});

test('declared read actions run without approval', () => {
  for (const a of READ_ACTIONS) {
    assert.equal(classify(a), 'read', `${a} should not need approval`);
    assert.equal(needsApproval(a), false);
  }
});

test('classification ignores case and surrounding whitespace', () => {
  assert.equal(classify('  EMAIL.SEND '), 'write');
  assert.equal(classify('  Email.Read '), 'read');
});

test('the two lists never overlap', () => {
  for (const a of ALWAYS_WRITE) {
    assert.ok(!READ_ACTIONS.has(a), `${a} appears in both lists — the read list would win`);
  }
});

// ---------------------------------------------------------------------------
// Origins
// ---------------------------------------------------------------------------

test('a URL that cannot be parsed is treated as high risk', () => {
  for (const bad of ['', 'not a url', null, undefined, 'javascript:alert(1)']) {
    assert.equal(isHighRiskOrigin(bad), true, `${JSON.stringify(bad)} must be high risk`);
  }
});

test('payment and identity hosts are high risk, including subdomains', () => {
  for (const u of ['https://paypal.com/x', 'https://www.paypal.com/x',
                   'https://accounts.google.com/signin', 'https://checkout.shop.com/pay',
                   'https://api.stripe.com/v1']) {
    assert.equal(isHighRiskOrigin(u), true, `${u} must be high risk`);
  }
});

test('an ordinary site is not high risk', () => {
  for (const u of ['https://example.com/signup', 'https://news.ycombinator.com']) {
    assert.equal(isHighRiskOrigin(u), false, `${u} should be ordinary`);
  }
});

test('a lookalike host does not pass as a payment host', () => {
  // "paypal.com.evil.tld" and "notpaypal.com" must not match the real one, and
  // must not be waved through as ordinary either way.
  assert.equal(isHighRiskOrigin('https://paypal.com.evil.tld/pay'), false);
  assert.equal(isHighRiskOrigin('https://notpaypal.com/pay'), false);
  // The anchored pattern is what makes the real host match:
  assert.equal(isHighRiskOrigin('https://secure.paypal.com/pay'), true);
});

// ---------------------------------------------------------------------------
// Origin grants
// ---------------------------------------------------------------------------

test('a live grant covers its own origin only', () => {
  const now = 1_000_000;
  const grants = [{ origin: 'https://example.com', expiresAt: now + GRANT_TTL_MS }];
  assert.equal(isGranted(grants, 'https://example.com/a/b', now), true);
  assert.equal(isGranted(grants, 'https://other.com/a', now), false);
  // Different port or scheme is a different origin.
  assert.equal(isGranted(grants, 'http://example.com/a', now), false);
  assert.equal(isGranted(grants, 'https://example.com:8443/a', now), false);
});

test('an expired grant covers nothing', () => {
  const now = 1_000_000;
  const grants = [{ origin: 'https://example.com', expiresAt: now - 1 }];
  assert.equal(isGranted(grants, 'https://example.com/a', now), false);
});

test('a grant can never cover a high-risk origin', () => {
  const now = 1_000_000;
  // Even with an explicit, unexpired grant naming the origin exactly.
  const grants = [{ origin: 'https://paypal.com', expiresAt: now + GRANT_TTL_MS }];
  assert.equal(isGranted(grants, 'https://paypal.com/checkout', now), false);
});

test('grantKey is origin-only and drops path, query and fragment', () => {
  assert.equal(grantKey('https://example.com/a/b?c=1#d'), 'https://example.com');
  assert.equal(grantKey('nonsense'), '');
});
