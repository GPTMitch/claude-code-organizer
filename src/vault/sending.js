'use strict';
// ---------------------------------------------------------------------------
// May this email go out right now, without asking?
// ---------------------------------------------------------------------------
//
// One function, three gates, all of which must pass. Anything else queues for
// approval WITH THE REASON — a refusal an agent cannot understand is one it
// will try to route around.
//
//   1. Voice      — is it speaking as itself, not as/for Mitchell?
//   2. Recipient  — is this the agent's own contact, or one of his?
//   3. Volume     — is it under the daily cap on unattended sends?
//
// The third gate is the one Mitchell did not ask for. A research loop that
// mails four hundred companies from an address bearing his name is a
// reputational event, and it is the shape of failure that looks like progress
// the entire time it is running. Over the cap, everything queues; nothing is
// lost, it just needs a human.

const { checkVoice, explain } = require('./voice');

const DAILY_CAP = Number(process.env.MILO_AUTONOMOUS_SEND_CAP || 5);

/** Sends this agent has already made unattended today (its local day). */
function sentToday(db, agent) {
  const since = new Date();
  since.setHours(0, 0, 0, 0);
  const row = db.open().prepare(
    `select count(*) as n from audit
      where agent = ? and action = 'email.send' and outcome = 'allowed' and ts >= ?`
  ).get(String(agent), since.getTime());
  return row ? row.n : 0;
}

/**
 * @returns {{allowed: boolean, reason: string, gate?: string, recipients?: object[]}}
 */
function maySendNow({ db, ledger, agent, draft }) {
  const to = []
    .concat(draft.to || [], draft.cc || [], draft.bcc || [])
    .flatMap((x) => String(x).split(/[,;]/))
    .map((s) => s.trim())
    .filter(Boolean);

  if (!to.length) return { allowed: false, gate: 'recipient', reason: 'no recipient' };

  // --- gate 1: voice -------------------------------------------------------
  const voice = checkVoice(draft);
  if (!voice.ok) {
    return { allowed: false, gate: 'voice', reason: explain(voice.problems), problems: voice.problems };
  }

  // --- gate 2: recipients --------------------------------------------------
  // EVERY recipient must clear. One client on the cc line is enough to make the
  // whole message a contact with Mitchell's world.
  const verdicts = to.map((address) => ({ address, ...ledger.classifyRecipient(address) }));
  const blocked = verdicts.find((v) => !v.autonomousAllowed);
  if (blocked) {
    return { allowed: false, gate: 'recipient', reason: blocked.reason, recipients: verdicts };
  }

  // --- gate 3: volume ------------------------------------------------------
  const already = sentToday(db, agent);
  if (already >= DAILY_CAP) {
    return {
      allowed: false, gate: 'volume', recipients: verdicts,
      reason: `you have already sent ${already} emails unattended today (cap ${DAILY_CAP}) — this one needs Mitchell`,
    };
  }

  return {
    allowed: true, recipients: verdicts,
    reason: `${verdicts.map((v) => v.reason).join('; ')} (${already + 1} of ${DAILY_CAP} today)`,
  };
}

module.exports = { maySendNow, sentToday, DAILY_CAP };
