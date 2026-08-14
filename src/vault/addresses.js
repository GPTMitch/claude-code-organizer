'use strict';
// ---------------------------------------------------------------------------
// The provenance ledger — whose contact is this?
// ---------------------------------------------------------------------------
//
// Mitchell's rule: the agent may email a company about its own research on its
// own, but must never reach out to a client without approval — and
// **forwarding it a client's email does not authorise contacting that client.**
//
// That last clause is the whole design. The difference between "a company I
// found" and "a person Mitchell knows" is not something to be judged from the
// address, the wording, or the agent's own account of where it came from. It is
// a fact about HOW THE ADDRESS ARRIVED, recorded at the moment it arrived.
//
// So: every address the system ever sees is written down with its origin, at
// discovery time, automatically. The agent is never asked to declare it, and
// therefore can never be wrong or persuaded about it.
//
//   discovered — the agent read it off a page it browsed        → may write
//   mitchell   — it came from him: a forward, a paste, his mail → approval
//   blocked    — on his do-not-contact list                     → approval
//   (unknown)  — never seen                                     → approval
//
// Two rules keep it honest, and both are tested:
//   1. `mitchell` NEVER downgrades. Seen both ways, it is his — permanently.
//   2. Origin is recorded per address AND per domain, so a new person at a
//      client's company is still his relationship.

const fs = require('fs');
const path = require('path');
const { MILO_HOME } = require('../agents/registry');

const DNC_FILE = path.join(MILO_HOME, 'do-not-contact.txt');

// Ordered by authority. A higher rank never yields to a lower one.
const ORIGIN_RANK = { discovered: 1, mitchell: 2, blocked: 3 };
const stricter = (a, b) => ((ORIGIN_RANK[b] || 0) > (ORIGIN_RANK[a] || 0) ? b : a);

const EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi;

function normalize(address) {
  const s = String(address || '').trim().toLowerCase();
  const m = s.match(/<([^>]+)>/);            // "Name <a@b.c>" → a@b.c
  const bare = (m ? m[1] : s).trim();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(bare) ? bare : '';
}

const domainOf = (address) => {
  const a = normalize(address);
  return a ? a.slice(a.indexOf('@') + 1) : '';
};

/** Pull every address out of arbitrary text. Used to harvest pages and mail. */
function extract(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(EMAIL_RE)) {
    const a = normalize(m[0]);
    if (a) out.add(a);
  }
  return [...out];
}

// --- the do-not-contact list ------------------------------------------------
//
// A plain file Mitchell edits. Addresses or bare domains, one per line, `#`
// comments. Read fresh on every check so adding a line takes effect at once —
// a blocklist that needs a restart is a blocklist that is wrong when it matters.

function readDnc() {
  let raw = '';
  try { raw = fs.readFileSync(DNC_FILE, 'utf8'); } catch (_) { return { addresses: new Set(), domains: new Set() }; }
  const addresses = new Set();
  const domains = new Set();
  for (const line of raw.split('\n')) {
    const s = line.split('#')[0].trim().toLowerCase();
    if (!s) continue;
    if (s.includes('@')) { const a = normalize(s); if (a) addresses.add(a); }
    else domains.add(s.replace(/^@/, ''));
  }
  return { addresses, domains };
}

function onDncList(address) {
  const a = normalize(address);
  if (!a) return false;
  const { addresses, domains } = readDnc();
  if (addresses.has(a)) return true;
  const d = domainOf(a);
  // A blocked domain covers its subdomains too: blocking example.com should
  // not be defeated by mail.example.com.
  for (const blocked of domains) {
    if (d === blocked || d.endsWith('.' + blocked)) return true;
  }
  return false;
}

// --- who is Mitchell --------------------------------------------------------
//
// Needed to answer "did this mail come FROM him?", which is what turns the
// addresses inside it into his relationships. A confirmation email from a
// service the agent signed up for must NOT have this effect — only mail he
// himself sent or forwarded.
//
// Editable at ~/.milo/mitchell.txt, one address or domain per line.

const OWNER_FILE = path.join(MILO_HOME, 'mitchell.txt');
const OWNER_DEFAULTS = ['owner@business.example', 'owner@personal.example', 'business.example'];

function ownerIdentities() {
  let lines = [];
  try {
    lines = fs.readFileSync(OWNER_FILE, 'utf8').split('\n')
      .map((l) => l.split('#')[0].trim().toLowerCase()).filter(Boolean);
  } catch (_) { /* fall back to defaults */ }
  return new Set(lines.length ? lines : OWNER_DEFAULTS);
}

/** Is this address Mitchell himself? */
function isOwner(address) {
  const a = normalize(address);
  if (!a) return false;
  const ids = ownerIdentities();
  if (ids.has(a)) return true;
  const d = domainOf(a);
  return [...ids].some((id) => !id.includes('@') && (d === id || d.endsWith('.' + id)));
}

// --- the ledger -------------------------------------------------------------

function createLedger(db) {
  db.open().exec(`
    create table if not exists addresses (
      address    text primary key,
      domain     text not null,
      origin     text not null,
      source     text,
      first_seen integer not null,
      last_seen  integer not null
    );
    create index if not exists addresses_domain on addresses (domain);
  `);

  const d = db.open();

  /**
   * Record where an address came from.
   *
   * Upgrade-only: if we already believe an address is Mitchell's, nothing can
   * later claim it was discovered. This is the guard the whole rule rests on —
   * without it, an agent that browses to a client's public contact page would
   * relabel that client as its own and be free to write to them.
   */
  function record(address, origin, source) {
    const a = normalize(address);
    if (!a || !ORIGIN_RANK[origin]) return null;
    const now = Date.now();
    const existing = d.prepare('select origin from addresses where address = ?').get(a);
    const next = existing ? stricter(existing.origin, origin) : origin;

    if (existing) {
      d.prepare('update addresses set origin = ?, last_seen = ?, source = coalesce(source, ?) where address = ?')
        .run(next, now, source || null, a);
    } else {
      d.prepare('insert into addresses (address, domain, origin, source, first_seen, last_seen) values (?, ?, ?, ?, ?, ?)')
        .run(a, domainOf(a), next, source || null, now, now);
    }
    return { address: a, origin: next, upgraded: !!existing && next !== existing.origin };
  }

  /** Record many at once — what harvesting a page or an email amounts to. */
  function recordAll(addresses, origin, source) {
    const done = [];
    for (const a of addresses || []) {
      const r = record(a, origin, source);
      if (r) done.push(r);
    }
    return done;
  }

  const get = (address) => d.prepare('select * from addresses where address = ?').get(normalize(address)) || null;

  /**
   * Does Mitchell own any relationship at this domain?
   *
   * This is what stops a new person at a client's company being treated as a
   * stranger — the company is his relationship, not just the individual.
   */
  function domainIsHis(address) {
    const dom = domainOf(address);
    if (!dom) return false;
    const row = d.prepare("select 1 from addresses where domain = ? and origin in ('mitchell','blocked') limit 1").get(dom);
    return !!row;
  }

  /**
   * The question the send path asks.
   * @returns {{origin: string, autonomousAllowed: boolean, reason: string}}
   */
  function classifyRecipient(address) {
    const a = normalize(address);
    if (!a) {
      return { origin: 'invalid', autonomousAllowed: false, reason: `"${address}" is not a usable email address` };
    }
    if (onDncList(a)) {
      return { origin: 'blocked', autonomousAllowed: false, reason: `${a} is on your do-not-contact list` };
    }
    const row = get(a);
    if (row && row.origin === 'blocked') {
      return { origin: 'blocked', autonomousAllowed: false, reason: `${a} is blocked` };
    }
    if (row && row.origin === 'mitchell') {
      return { origin: 'mitchell', autonomousAllowed: false, reason: `${a} came from you — it is your relationship, not the agent's` };
    }
    if (domainIsHis(a)) {
      return { origin: 'mitchell', autonomousAllowed: false, reason: `${domainOf(a)} is a company you already have a relationship with` };
    }
    if (row && row.origin === 'discovered') {
      return {
        origin: 'discovered', autonomousAllowed: true,
        reason: `the agent found ${a} itself${row.source ? ` at ${row.source}` : ''}`,
      };
    }
    // Fail closed. Discovery records itself, so an address with no provenance
    // is one the agent produced from nowhere — exactly the case to stop.
    return { origin: 'unknown', autonomousAllowed: false, reason: `${a} has no recorded origin — the agent cannot show where it got this address` };
  }

  const list = (origin) => (origin
    ? d.prepare('select * from addresses where origin = ? order by last_seen desc limit 500').all(origin)
    : d.prepare('select * from addresses order by last_seen desc limit 500').all());

  return { record, recordAll, get, classifyRecipient, domainIsHis, list };
}

module.exports = {
  DNC_FILE, OWNER_FILE, ORIGIN_RANK,
  normalize, domainOf, extract, stricter, readDnc, onDncList,
  ownerIdentities, isOwner,
  createLedger,
};
