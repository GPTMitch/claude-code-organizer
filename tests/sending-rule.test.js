'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-send-'));
process.env.MILO_HOME = TMP;
process.env.MILO_DB = path.join(TMP, 'agency.db');

const test = require('node:test');
const assert = require('node:assert');
const db = require('../src/bus/db');
const addr = require('../src/vault/addresses');
const { checkVoice } = require('../src/vault/voice');

const ledger = addr.createLedger(db);
test.after(() => { db.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

const allowed = (a) => ledger.classifyRecipient(a).autonomousAllowed;

// ---------------------------------------------------------------------------
// THE RULE, as Mitchell stated it:
//
//   "just because I forward it an email from a client doesnt mean it will ever
//    reach out to a client without my permission, but it can reach out to a
//    company about research it is doing on its own"
//
// Same tool, same agent, opposite outcomes. The difference is provenance.
// ---------------------------------------------------------------------------

test('a company the agent found itself: it may write, unprompted', () => {
  ledger.record('press@acme-example.test', 'discovered', 'https://acme-example.test/contact');
  const r = ledger.classifyRecipient('press@acme-example.test');
  assert.equal(r.autonomousAllowed, true);
  assert.match(r.reason, /found .* itself/);
});

test('a client Mitchell forwarded: it may NEVER write unprompted', () => {
  ledger.record('sarah@buyerfamily.test', 'mitchell', 'forwarded by Mitchell');
  const r = ledger.classifyRecipient('sarah@buyerfamily.test');
  assert.equal(r.autonomousAllowed, false);
  assert.match(r.reason, /came from you/);
});

// --- THE GUARD: origin never downgrades ------------------------------------
//
// Delete `stricter()` from record() and these fail. Without it, an agent that
// browses to a client's public contact page relabels that client as its own
// discovery and is then free to email them — the exact thing forbidden.

test('browsing to a client\'s public page does not make them the agent\'s contact', () => {
  ledger.record('sarah@buyerfamily.test', 'mitchell', 'forwarded by Mitchell');
  // The agent later finds the very same address on a website.
  ledger.record('sarah@buyerfamily.test', 'discovered', 'https://buyerfamily.test/about');
  assert.equal(ledger.get('sarah@buyerfamily.test').origin, 'mitchell', 'must not downgrade');
  assert.equal(allowed('sarah@buyerfamily.test'), false);
});

test('order does not matter — discovered first, then forwarded, is still his', () => {
  ledger.record('later@client.test', 'discovered', 'https://client.test');
  assert.equal(allowed('later@client.test'), true, 'until he forwards it');
  ledger.record('later@client.test', 'mitchell', 'forwarded');
  assert.equal(allowed('later@client.test'), false, 'now permanently his');
});

test('blocked outranks everything, including a fresh discovery', () => {
  ledger.record('x@blocked.test', 'blocked', 'dnc');
  ledger.record('x@blocked.test', 'discovered', 'https://blocked.test');
  assert.equal(ledger.get('x@blocked.test').origin, 'blocked');
  assert.equal(allowed('x@blocked.test'), false);
});

// --- domain-level -----------------------------------------------------------

test('a NEW person at a client\'s company is still his relationship', () => {
  ledger.record('sarah@buyerfamily.test', 'mitchell', 'forwarded');
  // Someone the agent has never seen, at the same company.
  const r = ledger.classifyRecipient('assistant@buyerfamily.test');
  assert.equal(r.autonomousAllowed, false, 'domain carries the relationship');
  assert.match(r.reason, /relationship/);
});

test('a different company is unaffected by that', () => {
  ledger.record('hello@othercorp.test', 'discovered', 'https://othercorp.test');
  assert.equal(allowed('hello@othercorp.test'), true);
});

// --- fail closed ------------------------------------------------------------

test('an address with no recorded origin is refused', () => {
  // Discovery records itself, so no provenance means the agent produced this
  // from nowhere — which is exactly when to stop.
  const r = ledger.classifyRecipient('someone@never-seen.test');
  assert.equal(r.autonomousAllowed, false);
  assert.match(r.reason, /no recorded origin/);
});

test('a malformed address is refused rather than guessed at', () => {
  for (const bad of ['', 'not-an-email', 'a@b', null, undefined, 'x@@y.com']) {
    assert.equal(ledger.classifyRecipient(bad).autonomousAllowed, false, `${JSON.stringify(bad)}`);
  }
});

// --- the do-not-contact list ------------------------------------------------

test('the do-not-contact list is read fresh, so a new line takes effect at once', () => {
  const a = 'ceo@sensitive.test';
  ledger.record(a, 'discovered', 'https://sensitive.test');
  assert.equal(allowed(a), true, 'allowed before he blocks it');

  fs.writeFileSync(addr.DNC_FILE, '# people to leave alone\nsensitive.test\n');
  assert.equal(allowed(a), false, 'blocked immediately, with no restart');
  fs.rmSync(addr.DNC_FILE);
});

test('blocking a domain also blocks its subdomains', () => {
  fs.writeFileSync(addr.DNC_FILE, 'client.test\n');
  assert.equal(addr.onDncList('a@client.test'), true);
  assert.equal(addr.onDncList('b@mail.client.test'), true);
  assert.equal(addr.onDncList('c@notclient.test'), false, 'and not a lookalike');
  fs.rmSync(addr.DNC_FILE);
});

// --- harvesting -------------------------------------------------------------

test('addresses are pulled out of page text and mail so provenance is automatic', () => {
  const page = 'Contact us: Press <press@found.test> or sales@found.test. Call 555-0100.';
  const found = addr.extract(page);
  assert.deepEqual(found.sort(), ['press@found.test', 'sales@found.test']);
  ledger.recordAll(found, 'discovered', 'https://found.test');
  assert.equal(allowed('press@found.test'), true);
});

test('a display-name address normalises to the bare address', () => {
  assert.equal(addr.normalize('Sarah Jones <Sarah@Client.TEST>'), 'sarah@client.test');
  assert.equal(addr.normalize('  MiXeD@Case.Test '), 'mixed@case.test');
});

// ---------------------------------------------------------------------------
// Voice — the failure the credential boundary cannot catch
// ---------------------------------------------------------------------------

test('writing as itself about its own research is fine', () => {
  const r = checkVoice({
    subject: 'Question about your pricing tiers',
    body: 'Hi — I\'m Scout, an assistant doing research on CRM pricing. Could you confirm '
      + 'whether the Pro tier includes API access? Thanks.',
    from: 'agent@agent.example',
  });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
});

test('claiming to write on his behalf is caught', () => {
  for (const body of [
    'I am writing on behalf of Mitchell White regarding your listing.',
    'Mitchell asked me to reach out about the property.',
    'I represent Mitchell White and wanted to follow up.',
    'At the request of my client, I am contacting you.',
  ]) {
    assert.equal(checkVoice({ body, from: 'agent@agent.example' }).ok, false, body);
  }
});

test('claiming his professional identity is caught', () => {
  for (const body of [
    'Mitchell White, Realtor — Next Level Realty',
    'Reach me at owner@business.example',
    'Licensed real estate professional, Mitchell White',
    'License #12345678',
  ]) {
    assert.equal(checkVoice({ body, from: 'agent@agent.example' }).ok, false, body);
  }
});

test('signing off as him is caught, but mentioning him is not', () => {
  assert.equal(checkVoice({ body: 'Thanks for your time.\n\nRegards,\nMitchell' }).ok, false);
  assert.equal(checkVoice({ body: 'I read Mitchell\'s post about MLS data and had a question.' }).ok, true);
});

test('sending from his address is caught even if the wording is clean', () => {
  const r = checkVoice({ body: 'Just a quick question about pricing.', from: 'owner@business.example' });
  assert.equal(r.ok, false);
  assert.match(r.problems[0].rule, /own address/);
});

test('the check reports WHICH phrase, so the refusal is actionable', () => {
  const r = checkVoice({ body: 'I am writing on behalf of Mitchell.' });
  assert.ok(r.problems[0].matched.length > 0);
  assert.match(require('../src/vault/voice').explain(r.problems), /on behalf of/);
});

// ---------------------------------------------------------------------------
// The three gates together
// ---------------------------------------------------------------------------

const { maySendNow, DAILY_CAP } = require('../src/vault/sending');
const ctx = (draft, agent = 'scout') => maySendNow({ db, ledger, agent, draft });

test('research outreach to a company it found goes out unattended', () => {
  ledger.record('hello@vendor.test', 'discovered', 'https://vendor.test/contact');
  const r = ctx({ to: 'hello@vendor.test', subject: 'Pricing question', body: 'Hi, I am researching CRM pricing.' });
  assert.equal(r.allowed, true, r.reason);
});

test('the same message to a forwarded client does not', () => {
  ledger.record('client@theirs.test', 'mitchell', 'forwarded by Mitchell');
  const r = ctx({ to: 'client@theirs.test', subject: 'Pricing question', body: 'Hi, I am researching CRM pricing.' });
  assert.equal(r.allowed, false);
  assert.equal(r.gate, 'recipient');
});

test('one client on the cc line blocks the whole message', () => {
  ledger.record('ok@vendor2.test', 'discovered', 'https://vendor2.test');
  ledger.record('client@theirs.test', 'mitchell', 'forwarded');
  const r = ctx({ to: 'ok@vendor2.test', cc: 'client@theirs.test', body: 'hello' });
  assert.equal(r.allowed, false, 'a permitted To must not launder a forbidden Cc');
  assert.equal(r.gate, 'recipient');
});

test('a clean recipient with on-behalf wording is still stopped', () => {
  ledger.record('fine@vendor3.test', 'discovered', 'https://vendor3.test');
  const r = ctx({ to: 'fine@vendor3.test', body: 'I am writing on behalf of Mitchell White.' });
  assert.equal(r.allowed, false);
  assert.equal(r.gate, 'voice', 'the recipient was fine — the voice was not');
});

test('the daily cap stops a runaway loop', () => {
  ledger.record('a@cap.test', 'discovered', 'https://cap.test');
  const draft = { to: 'a@cap.test', body: 'hi' };
  // Simulate the day's sends as the broker would record them.
  for (let i = 0; i < DAILY_CAP; i++) {
    db.appendAudit({ agent: 'capped', action: 'email.send', outcome: 'allowed', detail: {} });
  }
  const r = maySendNow({ db, ledger, agent: 'capped', draft });
  assert.equal(r.allowed, false);
  assert.equal(r.gate, 'volume');
  assert.match(r.reason, new RegExp(`cap ${DAILY_CAP}`));
});

test('the cap is per agent, not global', () => {
  ledger.record('a@cap.test', 'discovered', 'https://cap.test');
  const r = maySendNow({ db, ledger, agent: 'uncapped', draft: { to: 'a@cap.test', body: 'hi' } });
  assert.equal(r.allowed, true, 'one agent hitting its cap must not silence the others');
});

test('a refusal always says which gate and why', () => {
  ledger.record('client@theirs.test', 'mitchell', 'forwarded');
  const r = ctx({ to: 'client@theirs.test', body: 'hi' });
  assert.ok(r.gate && r.reason && r.reason.length > 10, 'an agent that cannot understand a refusal routes around it');
});
