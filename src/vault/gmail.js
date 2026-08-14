'use strict';
// ---------------------------------------------------------------------------
// Gmail — the half of a signup that happens outside the browser.
// ---------------------------------------------------------------------------
//
// An agent can fill in a form and click submit. What it cannot do without this
// is finish: almost every service replies with "click the link we emailed you",
// and until the agent can read that mail the loop stops one step from done.
//
// Reading is a `read` action, so it runs without asking. The access token is
// minted here from the stored refresh token and never leaves this process — the
// agent gets extracted text and links, never a credential.

const oauth = require('./google-oauth');

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

/** Gmail base64url — not standard base64, and the difference silently corrupts. */
function decode(data) {
  if (!data) return '';
  return Buffer.from(String(data).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

async function api(path, token, params) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params || {})) if (v != null) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json.error && json.error.message) || `gmail ${res.status}`);
  return json;
}

/** Walk the MIME tree and pull out readable text. */
function bodyOf(payload) {
  if (!payload) return '';
  const parts = [];
  (function walk(p) {
    if (!p) return;
    if (p.body && p.body.data && /^text\/(plain|html)/.test(p.mimeType || '')) {
      parts.push({ type: p.mimeType, text: decode(p.body.data) });
    }
    (p.parts || []).forEach(walk);
  })(payload);
  // Prefer plain text: HTML mail is mostly markup an agent has to wade through.
  const plain = parts.find((p) => p.type.startsWith('text/plain'));
  if (plain) return plain.text;
  const html = parts.find((p) => p.type.startsWith('text/html'));
  return html ? html.text.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') : '';
}

/**
 * Links, most-likely-confirmation first.
 *
 * The ordering is the useful part: a confirmation mail also carries unsubscribe,
 * privacy-policy and social links, and an agent that clicks the first href it
 * sees unsubscribes itself instead of confirming.
 */
function linksIn(text, html) {
  const seen = new Set();
  const out = [];
  const push = (u) => {
    const clean = u.replace(/[).,;'"<>\]]+$/, '');
    if (!/^https?:\/\//i.test(clean) || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const m of String(html || '').matchAll(/href=["']([^"']+)["']/gi)) push(m[1]);
  for (const m of String(text || '').matchAll(/https?:\/\/[^\s<>"')]+/gi)) push(m[0]);

  const junk = /unsubscribe|privacy|terms|help|support|twitter|facebook|linkedin|instagram|\.png|\.jpg|\.gif/i;
  const good = /confirm|verify|activate|validate|signup|sign-up|register|magic|token|invite|reset/i;
  return out.sort((a, b) => {
    const score = (u) => (junk.test(u) ? -1 : 0) + (good.test(u) ? 2 : 0);
    return score(b) - score(a);
  });
}

function headers(msg) {
  const h = {};
  for (const { name, value } of (msg.payload && msg.payload.headers) || []) h[name.toLowerCase()] = value;
  return h;
}

async function tokenFor(handle, client) {
  return oauth.accessTokenFor(handle, { clientId: client.client_id, clientSecret: client.client_secret });
}

/** Search the mailbox. `query` is Gmail search syntax. */
async function search({ handle, client, query, limit = 5 }) {
  const token = await tokenFor(handle, client);
  const list = await api('/messages', token, { q: query, maxResults: Math.min(limit, 20) });
  const out = [];
  for (const { id } of list.messages || []) {
    const msg = await api(`/messages/${id}`, token, { format: 'full' });
    const h = headers(msg);
    const text = bodyOf(msg.payload);
    out.push({
      id, from: h.from, subject: h.subject, date: h.date,
      snippet: msg.snippet, text: text.slice(0, 4000),
      links: linksIn(text, text),
    });
  }
  return out;
}

/**
 * Wait for a message to arrive.
 *
 * Polls rather than streams: Gmail push needs a public webhook, which this
 * machine does not have and should not need for one mailbox. The `after:`
 * clause is what stops an OLD matching email being mistaken for the new one —
 * without it, a second signup at the same service happily returns last month's
 * confirmation link and the agent reports success having confirmed nothing.
 */
async function awaitMessage({ handle, client, query, timeoutMs = 180000, intervalMs = 5000 }) {
  const startedAt = Math.floor(Date.now() / 1000);
  const scoped = `${query} after:${startedAt}`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const hits = await search({ handle, client, query: scoped, limit: 3 });
    if (hits.length) return hits[0];
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

/** RFC 2047 encode a header so a non-ASCII subject does not arrive as mojibake. */
const encodeHeader = (s) => (/^[\x20-\x7E]*$/.test(String(s || ''))
  ? String(s || '')
  : `=?UTF-8?B?${Buffer.from(String(s), 'utf8').toString('base64')}?=`);

/**
 * Send a message.
 *
 * Nothing here decides WHETHER a message may go — that is settled before this
 * is called, by the voice/recipient/volume gates in sending.js. This function
 * only knows how to hand a message to Gmail, which keeps the policy in one
 * place rather than smeared across the transport.
 */
async function send({ handle, client, from, to, cc, subject, body, replyTo }) {
  const token = await tokenFor(handle, client);
  const list = (v) => (Array.isArray(v) ? v.join(', ') : v || '');

  const headers = [
    `From: ${from}`,
    `To: ${list(to)}`,
    cc ? `Cc: ${list(cc)}` : null,
    replyTo ? `In-Reply-To: ${replyTo}\r\nReferences: ${replyTo}` : null,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
  ].filter(Boolean).join('\r\n');

  const raw = Buffer.from(`${headers}\r\n\r\n${body}`, 'utf8')
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const res = await fetch(`${API}/messages/send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ raw }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json.error && json.error.message) || `gmail send ${res.status}`);
  return { id: json.id, threadId: json.threadId };
}

/** The address this mailbox actually sends from — used as the From header. */
async function addressOf(handle, client) {
  const token = await tokenFor(handle, client);
  const p = await api('/profile', token, {});
  return p.emailAddress;
}

module.exports = { search, awaitMessage, send, addressOf, linksIn, bodyOf, decode, encodeHeader };
