'use strict';
// ---------------------------------------------------------------------------
// Read/write classification — the guard the whole autonomy model rests on.
// ---------------------------------------------------------------------------
//
// Autonomy is "read freely, write on approval". That sentence is only as good
// as this file, so it is pure, has no I/O, and is mutation-tested: change
// `classify` to let a write through as a read and its tests must fail.
//
// THE DIRECTION MATTERS. This is an allowlist of read-only actions, and
// everything else — including actions that do not exist yet — is a write. A
// denylist would mean every new tool ships unguarded by default, and the first
// time anyone noticed would be after the send.

// Actions that only observe. Adding to this list is a security decision.
const READ_ACTIONS = new Set([
  // credential-backed reads
  'email.read',
  'email.search',
  'email.await',        // waits for a message to arrive; observes only
  'calendar.read',
  'drive.read',
  'api.get',
  'db.select',
  // browser observation
  'browser.navigate',   // loading a URL is a GET; see note on side effects below
  'browser.snapshot',
  'browser.screenshot',
  'browser.read',
  'browser.console',
  'browser.network',
  // local
  'file.read',
  'shell.read',
]);

// Named here for documentation and for the test that asserts they can never be
// reclassified. Behaviourally redundant — the default already catches them —
// but this is the list a human scans when asking "what needs my click?".
const ALWAYS_WRITE = new Set([
  'email.send', 'email.reply', 'email.forward', 'email.delete',
  'browser.interact', 'browser.submit', 'browser.upload',
  'account.create', 'account.delete',
  'payment.add', 'payment.charge', 'subscription.start',
  'social.post', 'sms.send',
  'api.post', 'api.put', 'api.patch', 'api.delete',
  'file.write', 'file.delete', 'shell.exec',
  'secret.write',
]);

/**
 * @param {string} action e.g. "email.send"
 * @returns {'read'|'write'}
 */
function classify(action) {
  const a = typeof action === 'string' ? action.trim().toLowerCase() : '';
  if (!a) return 'write';                 // unnamed action: assume the worst
  if (ALWAYS_WRITE.has(a)) return 'write';
  if (READ_ACTIONS.has(a)) return 'read';
  return 'write';                         // unknown action: assume the worst
}

const needsApproval = (action) => classify(action) === 'write';

// --- browser origins --------------------------------------------------------
//
// `browser.navigate` counts as a read because loading a page is a GET. That is
// true of the open web and false of "click this link to confirm" URLs, so the
// origin gets a second look: anywhere money or identity lives is re-approved
// every time, and never covered by a standing interaction grant.

const HIGH_RISK_HOST_RE = new RegExp([
  '(^|\\.)paypal\\.com$', '(^|\\.)stripe\\.com$', '(^|\\.)checkout\\.',
  '(^|\\.)venmo\\.com$', '(^|\\.)cash\\.app$', '(^|\\.)coinbase\\.com$',
  '(^|\\.)wise\\.com$', '(^|\\.)privacy\\.com$',
  '(^|\\.)accounts\\.google\\.com$', '(^|\\.)myaccount\\.google\\.com$',
  '(^|\\.)login\\.microsoftonline\\.com$',
  '(^|\\.)bankofamerica\\.com$', '(^|\\.)chase\\.com$', '(^|\\.)wellsfargo\\.com$',
  '(^|\\.)amazon\\.com$',
].join('|'), 'i');

function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase(); } catch (_) { return ''; }
}

/** Unparseable input is treated as high risk — you cannot vet what you cannot read. */
function isHighRiskOrigin(url) {
  const host = hostOf(url);
  if (!host) return true;
  return HIGH_RISK_HOST_RE.test(host);
}

/**
 * Origin for a time-boxed interaction grant. Clicking and typing on a page an
 * agent is already logged into cannot realistically confirm per keystroke — you
 * rejected that model as too slow to use. So `browser.interact` is approved once
 * per origin for a window, and every action inside it is still audited.
 *
 * Grants never cover a high-risk origin, and never cross origins: approving
 * clicks on example.com says nothing about paypal.com.
 */
function grantKey(url) {
  try {
    const u = new URL(String(url));
    return `${u.protocol}//${u.host}`;
  } catch (_) { return ''; }
}

const GRANT_TTL_MS = 15 * 60 * 1000;

/**
 * @param {{origin:string, expiresAt:number}[]} grants
 * @returns {boolean} true when this URL is already covered by a live grant
 */
function isGranted(grants, url, nowMs) {
  if (isHighRiskOrigin(url)) return false;
  const key = grantKey(url);
  if (!key) return false;
  const t = Number.isFinite(nowMs) ? nowMs : Date.now();
  return (Array.isArray(grants) ? grants : [])
    .some((g) => g && g.origin === key && Number(g.expiresAt) > t);
}

module.exports = {
  READ_ACTIONS, ALWAYS_WRITE, GRANT_TTL_MS,
  classify, needsApproval,
  isHighRiskOrigin, grantKey, isGranted, hostOf,
};
