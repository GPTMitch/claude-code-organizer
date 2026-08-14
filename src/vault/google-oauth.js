'use strict';
// ---------------------------------------------------------------------------
// Google OAuth — getting a durable Gmail credential into the vault.
// ---------------------------------------------------------------------------
//
// The agent needs a mailbox it can read, because that is how a signup
// confirmation comes back. Google will not let software create an account or
// grant itself access, so exactly one step is human: Mitchell clicks Allow.
// Everything after that is automatic and survives restarts.
//
// What is stored is the REFRESH token, not an access token. Access tokens last
// an hour; a refresh token keeps working until it is revoked, which is what
// makes an unattended 3am run possible. It lands in the Keychain like any other
// secret, so the same ACL and audit apply — an agent names `google:<address>`
// and never sees the value.
//
// Loopback redirect (127.0.0.1 on an ephemeral port) is Google's documented
// flow for installed apps: no public callback URL, and the code never leaves
// this machine.

const http = require('http');
const crypto = require('crypto');
const keychain = require('./keychain');

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

// What the agent's Google account is allowed to reach.
//
// Two things are worth being precise about, because they are easy to conflate
// and the difference decides whether any of this works:
//
//   Enabling an API in the Cloud project makes the endpoint EXIST for the
//   project. It grants the agent nothing. Access is decided entirely by the
//   scopes on the token below — with 53 APIs enabled and these scopes absent,
//   Drive answered "insufficient authentication scopes", which is correct.
//
//   Holding a write scope is still not permission to write. Every write goes
//   through the broker and stops for Mitchell's approval (src/vault/classify.js).
//   The scope is what makes an approval able to DO anything; the broker is what
//   makes it wait. Granting only readonly scopes would mean "approve" could
//   never actually send, file or schedule.
//
// This is the agent's OWN Google account, not Mitchell's — his working mailbox
// and calendar live on owner@business.example and are not reachable
// from here at all.
//
// Two deliberate omissions, both because the scope buys nothing an agent needs
// and costs something it should never have:
//   - `https://mail.google.com/` — includes permanent deletion.
//   - `calendar` read/write — nothing should be moving anyone's meetings.
const SCOPES = [
  // identity
  'https://www.googleapis.com/auth/userinfo.email',

  // mail — read makes confirmation emails usable; send is broker-gated
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.labels',

  // calendar — read only, on purpose
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly',

  // files it can actually produce work in
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/documents',
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/presentations',
  'https://www.googleapis.com/auth/forms.body',
  'https://www.googleapis.com/auth/drive.activity.readonly',

  // its own work tracking and address book
  'https://www.googleapis.com/auth/tasks',
  'https://www.googleapis.com/auth/contacts',
  'https://www.googleapis.com/auth/directory.readonly',

  // research and publishing surfaces
  // NOT photoslibrary.readonly. Google removed that scope on 31 March 2025 —
  // and it still appears on the consent screen and is still granted, so the
  // token looks correct and every call returns 403 PERMISSION_DENIED with
  // "insufficient authentication scopes". A granted scope is not a working one.
  // What survives is app-created data only; browsing his library needs the
  // Picker API and a human choosing the photos, which is the right shape anyway.
  'https://www.googleapis.com/auth/photoslibrary.appendonly',
  'https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata',
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/blogger',
  'https://www.googleapis.com/auth/books',
  'https://www.googleapis.com/auth/analytics.readonly',
  'https://www.googleapis.com/auth/webmasters.readonly',

  // the Cloud APIs enabled on the project (Vision, Storage, Vertex, Places…)
  'https://www.googleapis.com/auth/cloud-platform',
];

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** PKCE pair. Required for installed apps, and it makes an intercepted code useless. */
function pkce() {
  const verifier = b64url(crypto.randomBytes(64));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/**
 * The consent URL. Pure, so the exact request can be asserted in a test.
 *
 * `access_type=offline` + `prompt=consent` together are what guarantee a
 * refresh token comes back. Without them Google returns only an access token on
 * a re-authorisation, and the credential silently stops working an hour later.
 */
function authUrl({ clientId, redirectUri, challenge, state, loginHint }) {
  const p = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  if (loginHint) p.set('login_hint', loginHint);
  return `${AUTH_ENDPOINT}?${p.toString()}`;
}

const PAGE = (title, body, ok) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:15px/1.6 -apple-system,system-ui,sans-serif;background:#0b0d10;color:#e6edf3;
display:grid;place-items:center;height:100vh;margin:0;text-align:center">
<div><div style="font-size:40px">${ok ? '&#10003;' : '&#10007;'}</div>
<h1 style="font-size:18px;font-weight:600">${title}</h1>
<p style="color:#8b98a5;max-width:34rem">${body}</p></div>`;

/**
 * Run the whole flow: start a loopback listener, hand back the consent URL, and
 * resolve once Google redirects back.
 *
 * @returns {Promise<{url: string, done: Promise<object>, cancel: Function}>}
 */
async function startFlow({ clientId, clientSecret, loginHint, timeoutMs = 5 * 60 * 1000 }) {
  if (!clientId) throw new Error('no Google client id — create an OAuth client first');
  const { verifier, challenge } = pkce();
  const state = b64url(crypto.randomBytes(24));

  let resolve, reject;
  const done = new Promise((res, rej) => { resolve = res; reject = rej; });

  // Declared before the server so the request handler closes over a binding
  // that plainly exists, rather than one that only happens to be assigned by
  // the time a request arrives.
  let redirect = '';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/callback') { res.writeHead(404); return res.end(); }

    const send = (code, html) => { res.writeHead(code, { 'content-type': 'text/html' }); res.end(html); };
    const fail = (msg) => {
      send(400, PAGE('Not connected', msg, false));
      server.close();
      reject(new Error(msg));
    };

    if (url.searchParams.get('error')) return fail(`Google returned: ${url.searchParams.get('error')}`);
    // The state check is what stops another page on this machine from feeding
    // us a code for an account nobody asked for.
    if (url.searchParams.get('state') !== state) return fail('state mismatch — ignoring this callback');
    const code = url.searchParams.get('code');
    if (!code) return fail('no authorization code came back');

    try {
      const tokens = await exchangeCode({ code, clientId, clientSecret, verifier, redirectUri: redirect });
      send(200, PAGE('Connected', `${tokens.email || 'This account'} is saved. You can close this tab and go back to the terminal.`, true));
      server.close();
      resolve(tokens);
    } catch (err) {
      fail(err.message);
    }
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  redirect = `http://127.0.0.1:${port}/callback`;

  const timer = setTimeout(() => {
    server.close();
    reject(new Error('timed out waiting for consent'));
  }, timeoutMs);
  done.finally(() => clearTimeout(timer)).catch(() => {});

  return {
    url: authUrl({ clientId, redirectUri: redirect, challenge, state, loginHint }),
    redirect,
    done,
    cancel: () => { clearTimeout(timer); server.close(); },
  };
}

async function exchangeCode({ code, clientId, clientSecret, verifier, redirectUri }) {
  const body = new URLSearchParams({
    code, client_id: clientId, redirect_uri: redirectUri,
    grant_type: 'authorization_code', code_verifier: verifier,
  });
  if (clientSecret) body.set('client_secret', clientSecret);

  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error_description || json.error || `token exchange failed (${res.status})`);
  if (!json.refresh_token) {
    // Worth naming precisely: this is the failure that looks like success and
    // then breaks in an hour.
    throw new Error('Google returned no refresh token — the credential would expire in an hour. '
      + 'This usually means the account has already granted access; revoke it at '
      + 'myaccount.google.com/permissions and try again.');
  }

  let email = null;
  try {
    const me = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { authorization: `Bearer ${json.access_token}` },
    });
    if (me.ok) email = (await me.json()).email || null;
  } catch (_) { /* the address is a nicety, not a requirement */ }

  return { refreshToken: json.refresh_token, accessToken: json.access_token, scope: json.scope, email };
}

/** Trade the stored refresh token for a live access token. */
async function accessTokenFor(handle, { clientId, clientSecret }) {
  const refreshToken = keychain.get(handle);
  if (!refreshToken) throw new Error(`${handle} is not in the vault`);
  const body = new URLSearchParams({ client_id: clientId, refresh_token: refreshToken, grant_type: 'refresh_token' });
  if (clientSecret) body.set('client_secret', clientSecret);
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error_description || json.error || `refresh failed (${res.status})`);
  return json.access_token;
}

/** Store the refresh token under a handle agents can be granted. */
async function save(email, refreshToken) {
  const handle = `google:${String(email).split('@')[0].toLowerCase()}`;
  await keychain.set(handle, refreshToken);
  return handle;
}

module.exports = {
  SCOPES, AUTH_ENDPOINT, TOKEN_ENDPOINT,
  pkce, authUrl, startFlow, exchangeCode, accessTokenFor, save,
};
