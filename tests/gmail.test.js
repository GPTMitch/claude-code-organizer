'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { linksIn, decode } = require('../src/vault/gmail');
const oauth = require('../src/vault/google-oauth');

// ---------------------------------------------------------------------------
// Link ordering. A confirmation email carries an unsubscribe link, a privacy
// link and social links alongside the one that matters. An agent that clicks
// the first href it finds unsubscribes itself and reports success.
// ---------------------------------------------------------------------------

const SIGNUP_MAIL = `
  <a href="https://example.com/unsubscribe?u=abc">Unsubscribe</a>
  <a href="https://example.com/privacy">Privacy Policy</a>
  <a href="https://twitter.com/example">Follow us</a>
  <a href="https://example.com/confirm?token=xyz789">Confirm your email</a>
  <img src="https://cdn.example.com/logo.png">
`;

test('the confirmation link is ranked above the noise', () => {
  const links = linksIn('', SIGNUP_MAIL);
  assert.match(links[0], /confirm\?token=xyz789/, `got ${links[0]}`);
});

test('unsubscribe is ranked last, not first', () => {
  const links = linksIn('', SIGNUP_MAIL);
  const unsub = links.findIndex((l) => /unsubscribe/.test(l));
  const confirm = links.findIndex((l) => /confirm/.test(l));
  assert.ok(confirm < unsub, 'confirm must outrank unsubscribe');
});

test('verify / activate / magic-link wording all rank as confirmations', () => {
  for (const word of ['verify', 'activate', 'validate', 'magic', 'invite']) {
    const html = `<a href="https://x.test/unsubscribe">u</a><a href="https://x.test/${word}?t=1">go</a>`;
    assert.match(linksIn('', html)[0], new RegExp(word), `${word} should rank first`);
  }
});

test('links are found in plain text too, not only HTML', () => {
  const links = linksIn('Please confirm: https://example.com/confirm?t=1 — thanks', '');
  assert.equal(links[0], 'https://example.com/confirm?t=1');
});

test('trailing punctuation is not swallowed into the URL', () => {
  // "(see https://x.test/confirm?t=1)." would otherwise yield a 404 link.
  assert.equal(linksIn('see https://x.test/confirm?t=1).', '')[0], 'https://x.test/confirm?t=1');
  assert.equal(linksIn('go to https://x.test/a, then', '')[0], 'https://x.test/a');
});

test('duplicates collapse and non-http schemes are ignored', () => {
  const links = linksIn('', '<a href="https://x.test/a">1</a><a href="https://x.test/a">2</a><a href="mailto:me@x.test">3</a><a href="javascript:void(0)">4</a>');
  assert.deepEqual(links, ['https://x.test/a']);
});

test('an email with no links reports none rather than throwing', () => {
  assert.deepEqual(linksIn('just text', ''), []);
  assert.deepEqual(linksIn(null, undefined), []);
});

// ---------------------------------------------------------------------------
// Gmail's base64 is URL-safe — decoding it as standard base64 corrupts silently
// ---------------------------------------------------------------------------

test('gmail base64url decodes without corruption', () => {
  const original = 'confirm?token=a-b_c/d+e';
  const gmailStyle = Buffer.from(original).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
  assert.equal(decode(gmailStyle), original);
  assert.equal(decode(''), '');
  assert.equal(decode(null), '');
});

// ---------------------------------------------------------------------------
// The OAuth request itself
// ---------------------------------------------------------------------------

test('the consent request asks for a refresh token, not just an access token', () => {
  const url = oauth.authUrl({ clientId: 'cid', redirectUri: 'http://127.0.0.1:1/callback', challenge: 'ch', state: 'st' });
  const p = new URL(url).searchParams;
  // Without BOTH of these, Google returns only an access token on a repeat
  // authorisation and the credential silently dies an hour later.
  assert.equal(p.get('access_type'), 'offline');
  assert.equal(p.get('prompt'), 'consent');
  assert.equal(p.get('code_challenge_method'), 'S256', 'PKCE, so an intercepted code is useless');
});

test('the scopes are read and send — never full mail access', () => {
  const scopes = oauth.SCOPES.join(' ');
  assert.match(scopes, /gmail\.readonly/);
  assert.match(scopes, /gmail\.send/);
  // https://mail.google.com/ grants permanent deletion. No agent needs it.
  assert.ok(!scopes.includes('https://mail.google.com/'), 'must not request full mailbox control');
  assert.ok(!/gmail\.modify/.test(scopes), 'modify is broader than this needs');
});

test('a login hint is passed so the right account is offered', () => {
  const url = oauth.authUrl({ clientId: 'c', redirectUri: 'http://127.0.0.1:1/cb', challenge: 'x', state: 's', loginHint: 'agent@agent.example' });
  assert.equal(new URL(url).searchParams.get('login_hint'), 'agent@agent.example');
});
