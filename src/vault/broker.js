'use strict';
// ---------------------------------------------------------------------------
// Credential broker — the thing that stands between an agent and your accounts.
// ---------------------------------------------------------------------------
//
// Contract, in order of importance:
//
//   1. An agent never receives a secret value. It names a *handle*. Values are
//      resolved in this process, handed to the code performing the action, and
//      never returned across the MCP boundary, written to a bus event, or put
//      in an audit row. The model cannot leak what it was never shown.
//   2. A handle the manifest does not list is refused. RLS-style: the agent's
//      declared grants are the authority, not what it asks for.
//   3. Reads run. Writes stop and wait for a human.
//   4. Every attempt is audited — allowed, denied, or pending alike. A denial
//      is the more interesting log line.

const EventEmitter = require('events');
const { classify, isHighRiskOrigin, grantKey, isGranted, GRANT_TTL_MS } = require('./classify');
const defaultVault = require('./keychain');

const DECISION_TIMEOUT_MS = 10 * 60 * 1000;

// `vault` is injectable so tests exercise the ACL and escalation paths without
// writing to the real login Keychain — the guards are what is under test, not
// macOS.
function createBroker({ db, registry, notify, vault = defaultVault }) {
  const keychain = vault;
  const bus = new EventEmitter();
  bus.setMaxListeners(0);

  // agent slug -> [{ origin, expiresAt }]. Deliberately in memory: a restart
  // revokes every standing interaction grant, which is the safe direction.
  const grants = new Map();

  const liveGrants = (slug) => {
    const now = Date.now();
    const kept = (grants.get(slug) || []).filter((g) => g.expiresAt > now);
    grants.set(slug, kept);
    return kept;
  };

  function addGrant(slug, url) {
    const origin = grantKey(url);
    if (!origin || isHighRiskOrigin(url)) return null;
    const g = { origin, expiresAt: Date.now() + GRANT_TTL_MS };
    grants.set(slug, [...liveGrants(slug).filter((x) => x.origin !== origin), g]);
    return g;
  }

  function audit(agent, credential, action, outcome, detail) {
    // `detail` is written to disk and shown in the UI, so it carries the shape
    // of a request and never its secrets.
    db.appendAudit({ agent, credential, action, mode: 'act', outcome, detail: detail || {} });
  }

  /**
   * Decide whether an agent may perform an action.
   * @returns {{outcome:'allowed'|'denied'|'pending', reason?:string, approvalId?:number}}
   */
  function request({ agent: slug, action, credential, detail = {}, sessionId }) {
    const agent = registry.loadAgent(slug);
    if (!agent) {
      audit(String(slug), credential, String(action), 'denied', { reason: 'unknown agent' });
      return { outcome: 'denied', reason: `unknown agent: ${slug}` };
    }

    // --- ACL ---------------------------------------------------------------
    if (credential && !agent.credentials.includes(credential)) {
      audit(agent.slug, credential, action, 'denied', { reason: 'credential not granted', detail });
      return { outcome: 'denied', reason: `agent "${agent.slug}" is not granted ${credential}` };
    }
    if (credential && !keychain.has(credential)) {
      audit(agent.slug, credential, action, 'denied', { reason: 'credential not in vault' });
      return { outcome: 'denied', reason: `${credential} is not in the vault` };
    }

    // --- capability --------------------------------------------------------
    const needed = capabilityFor(action);
    if (needed && !agent.capabilities.includes(needed)) {
      audit(agent.slug, credential, action, 'denied', { reason: `missing capability ${needed}` });
      return { outcome: 'denied', reason: `agent "${agent.slug}" lacks capability "${needed}"` };
    }

    // --- read / write ------------------------------------------------------
    const kind = classify(action);

    // A standing interaction grant covers clicking and typing on one origin for
    // a window. It can never cover a high-risk origin (isGranted enforces that),
    // so money and identity pages re-approve every time.
    if (kind === 'write' && action === 'browser.interact'
        && isGranted(liveGrants(agent.slug), detail.url)) {
      audit(agent.slug, credential, action, 'allowed', { via: 'origin grant', url: detail.url });
      return { outcome: 'allowed', reason: 'covered by an active origin grant' };
    }

    if (kind === 'read' && agent.autonomy !== 'approve_everything') {
      audit(agent.slug, credential, action, 'allowed', detail);
      return { outcome: 'allowed' };
    }

    if (kind === 'write' && agent.autonomy === 'full_in_budget') {
      audit(agent.slug, credential, action, 'allowed', { ...detail, via: 'full_in_budget' });
      return { outcome: 'allowed' };
    }

    // --- escalate ----------------------------------------------------------
    const approval = db.createApproval({ agent: agent.slug, credential, action, detail, sessionId });
    audit(agent.slug, credential, action, 'pending', { approvalId: approval.id, ...detail });
    if (typeof notify === 'function') {
      try { notify(approval, agent); } catch (_) { /* notification must never block a decision */ }
    }
    return { outcome: 'pending', approvalId: approval.id };
  }

  /** Record a human decision and wake anything blocked on it. */
  function decide(approvalId, status, opts = {}) {
    const row = db.decideApproval(approvalId, status, opts);
    if (!row) return null;
    if (status === 'approved' && row.action === 'browser.interact' && row.detail && row.detail.url) {
      addGrant(row.agent, row.detail.url);
    }
    audit(row.agent, row.credential, row.action, status, { approvalId: row.id });
    bus.emit(`decision:${row.id}`, row);
    return row;
  }

  /**
   * Block until a pending approval is decided. Used by the agent-facing tool so
   * the agent simply waits rather than polling. Resolves to the row, or to a
   * synthetic `expired` when the window passes — an approval that is never
   * answered must not hang a session forever.
   */
  function awaitDecision(approvalId, timeoutMs = DECISION_TIMEOUT_MS) {
    const existing = db.getApproval(approvalId);
    if (!existing) return Promise.resolve(null);
    if (existing.status !== 'pending') return Promise.resolve(existing);

    return new Promise((resolve) => {
      const key = `decision:${approvalId}`;
      const timer = setTimeout(() => {
        bus.off(key, onDecision);
        resolve(db.decideApproval(approvalId, 'expired', { decidedBy: 'timeout' })
          || db.getApproval(approvalId));
      }, timeoutMs);
      function onDecision(row) { clearTimeout(timer); resolve(row); }
      bus.once(key, onDecision);
    });
  }

  /**
   * Resolve a secret for in-process use. IN-PROCESS ONLY — the return value of
   * this function must never reach an MCP tool result, a bus event, or a log.
   * Callers pass a function so the value stays scoped to the operation.
   */
  async function withSecret(slug, handle, fn) {
    const agent = registry.loadAgent(slug);
    if (!agent) throw new Error(`unknown agent: ${slug}`);
    if (!agent.credentials.includes(handle)) throw new Error(`agent "${slug}" is not granted ${handle}`);
    const value = keychain.get(handle);
    if (value == null) throw new Error(`${handle} is not in the vault`);
    return fn(value);
  }

  /** Handles an agent may use — names only, and only ones actually in the vault. */
  function handlesFor(slug) {
    const agent = registry.loadAgent(slug);
    if (!agent) return [];
    return agent.credentials.map((h) => ({ handle: h, present: keychain.has(h) }));
  }

  return {
    request, decide, awaitDecision, withSecret, handlesFor,
    grantsFor: liveGrants, addGrant,
    events: bus,
  };
}

/** Which manifest capability an action needs, or null when it needs none. */
function capabilityFor(action) {
  const a = String(action || '').toLowerCase();
  if (a.startsWith('browser.')) return 'browser';
  if (a.startsWith('shell.')) return 'shell';
  if (a === 'email.read' || a === 'email.search' || a === 'email.await') return 'email:read';
  if (a.startsWith('email.')) return 'email:write';
  return null;
}

module.exports = { createBroker, capabilityFor, DECISION_TIMEOUT_MS };
