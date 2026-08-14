'use strict';
// ---------------------------------------------------------------------------
// Voice — is the agent speaking as itself, or as Mitchell?
// ---------------------------------------------------------------------------
//
// The strong half of "never as me" is structural: the agent is never granted a
// send credential for owner@business.example, so sending AS him is
// not forbidden, it is impossible. Nothing in this file is what stops that.
//
// This file catches the softer failure that the credential boundary cannot: an
// agent writing from its OWN address while claiming to speak for him —
// "Mitchell asked me to reach out", a signature with his licence, a brokerage
// footer. To the person receiving it that is indistinguishable from Mitchell
// making contact, which is precisely what he does not want happening without
// his say-so.
//
// Pure, so it is testable and so it cannot fail open through some I/O error.
// A hit does NOT rewrite the draft — silently editing what an agent meant to
// say would hide the problem. It queues for approval and says which phrase.

// Phrases that assert agency on his behalf. Deliberately narrow: this must fire
// on "I'm writing on behalf of Mitchell", not on "I read Mitchell's article".
const ON_BEHALF = [
  /\bon behalf of\b/i,
  /\b(?:mitchell|mr\.?\s+white)\s+(?:asked|wanted|told|requested|instructed)\s+me\b/i,
  /\bI(?:'m| am)\s+(?:writing|reaching out|contacting you)\s+(?:for|on behalf of)\b/i,
  /\bmy (?:boss|client|principal|employer)\s+(?:asked|wanted|would like)\b/i,
  /\bat the request of\b/i,
  /\brepresenting\s+(?:mitchell|mr\.?\s+white)\b/i,
  /\bI (?:represent|work for)\s+(?:mitchell|mr\.?\s+white)\b/i,
];

// Claiming his professional identity. An agent must never present itself as a
// licensed real-estate professional — that is his licence, and in his state it
// is a regulated claim, not a stylistic one.
const HIS_IDENTITY = [
  /\bmitchell\s+white\b[\s\S]{0,60}\b(?:realtor|broker|agent|realty|license|licensed)\b/i,
  /\b(?:realtor|licensed real estate|broker associate)\b[\s\S]{0,40}\bmitchell\b/i,
  /\bnext level realty\b/i,
  /\bbusiness\.example\b/i,
  /\bowner@business\.example\b/i,
  // A licence number in a signature is a claim of licensure however it is framed.
  /\blicen[sc]e\s*#?\s*\d{4,}/i,
];

// Signing off AS him, rather than mentioning him.
const SIGNS_AS_HIM = [
  /(?:^|\n)\s*(?:regards|best|sincerely|thanks|cheers)\s*,?\s*\n+\s*mitchell\b/i,
  /(?:^|\n)\s*[-—–]{1,2}\s*mitchell(?:\s+white)?\s*$/im,
];

/**
 * @param {{subject?: string, body?: string, from?: string}} draft
 * @returns {{ok: boolean, problems: {rule: string, matched: string}[]}}
 */
function checkVoice(draft) {
  const text = `${(draft && draft.subject) || ''}\n${(draft && draft.body) || ''}`;
  const problems = [];

  const scan = (patterns, rule) => {
    for (const re of patterns) {
      const m = text.match(re);
      if (m) problems.push({ rule, matched: m[0].replace(/\s+/g, ' ').trim().slice(0, 80) });
    }
  };

  scan(ON_BEHALF, 'claims to be writing on Mitchell\'s behalf');
  scan(HIS_IDENTITY, 'claims Mitchell\'s professional identity');
  scan(SIGNS_AS_HIM, 'signs off as Mitchell');

  // Sending from an address that is his, rather than the agent's own.
  const from = String((draft && draft.from) || '').toLowerCase();
  if (from.includes('business.example')) {
    problems.push({ rule: 'sending from Mitchell\'s own address', matched: from });
  }

  return { ok: problems.length === 0, problems };
}

/** One line explaining the refusal, for the agent and for the approval card. */
function explain(problems) {
  if (!problems || !problems.length) return '';
  const first = problems[0];
  return `this reads as speaking for Mitchell rather than as yourself — ${first.rule} ("${first.matched}")`;
}

module.exports = { checkVoice, explain, ON_BEHALF, HIS_IDENTITY, SIGNS_AS_HIM };
