'use strict';
// ---------------------------------------------------------------------------
// Calendar — read only, and it says so when it cannot.
// ---------------------------------------------------------------------------
//
// Read-only by scope, not by convention: the token itself cannot create or move
// an event, so an agent proposing to "just move that meeting" is impossible
// rather than discouraged.
//
// A credential granted before calendar.readonly existed will fail here with a
// Google insufficient-scope error. That is reported as what it is — "reconnect
// to grant calendar" — because "403" tells nobody what to do about it.

const oauth = require('./google-oauth');

const API = 'https://www.googleapis.com/calendar/v3';

function explain(res, json, what) {
  const msg = (json.error && json.error.message) || `${what} ${res.status}`;
  if (/insufficient|scope|permission/i.test(msg)) {
    throw new Error('this credential predates calendar access — run connect-gmail.js again to grant it');
  }
  if (/has not been used in project|is disabled/i.test(msg)) {
    throw new Error('the Google Calendar API is not enabled on this Cloud project — enable it, then retry');
  }
  throw new Error(msg);
}

/** Every calendar this account can see, not just its own. */
async function calendars(token) {
  const res = await fetch(`${API}/users/me/calendarList?minAccessRole=reader&maxResults=250`,
    { headers: { authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) explain(res, json, 'calendarList');
  return (json.items || []).filter((c) => !c.deleted);
}

const shape = (e, calId, calName) => ({
  id: e.id,
  summary: e.summary || '(no title)',
  // All-day events carry `date`; timed ones carry `dateTime`. Treating them
  // the same makes an all-day event look like midnight.
  start: e.start && (e.start.dateTime || e.start.date),
  end: e.end && (e.end.dateTime || e.end.date),
  allDay: !!(e.start && e.start.date && !e.start.dateTime),
  location: e.location || '',
  attendees: (e.attendees || []).map((a) => a.email).filter(Boolean),
  calendar: calName || calId,
});

/**
 * What is coming up, across EVERY calendar the account can read.
 *
 * It used to ask only for `primary`, which is a real trap when the account is an
 * agent's rather than a person's: agent's own calendar is empty, while the
 * eight calendars actually shared with it — Realtor, Mitchell's transactions,
 * and the rest — hold everything worth knowing. So it answered "nothing on the
 * calendar" while looking straight at a full one: confident, plausible, silent.
 *
 * A calendar that fails on its own is REPORTED rather than dropped, for the same
 * reason — one unreadable calendar must not quietly become a lighter day.
 */
async function upcoming({ handle, client, days = 7, max = 25, calendarId } = {}) {
  const token = await oauth.accessTokenFor(handle, { clientId: client.client_id, clientSecret: client.client_secret });
  const now = new Date();
  const until = new Date(now.getTime() + Math.max(1, Number(days) || 7) * 86400000);

  const wanted = calendarId ? [{ id: calendarId, summary: calendarId }] : await calendars(token);

  const fetchOne = async (cal) => {
    const url = new URL(`${API}/calendars/${encodeURIComponent(cal.id)}/events`);
    url.searchParams.set('timeMin', now.toISOString());
    url.searchParams.set('timeMax', until.toISOString());
    url.searchParams.set('singleEvents', 'true');      // expand recurring, or a weekly
    url.searchParams.set('orderBy', 'startTime');      // meeting shows once and looks free
    url.searchParams.set('maxResults', String(Math.min(max, 100)));
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (wanted.length === 1) explain(res, json, 'calendar');
      return { failed: `${cal.summary || cal.id}: ${(json.error && json.error.message) || res.status}` };
    }
    return { events: (json.items || []).map((e) => shape(e, cal.id, cal.summary)) };
  };

  const results = await Promise.all(wanted.map(fetchOne));
  const events = results.flatMap((r) => r.events || [])
    .sort((a, b) => String(a.start).localeCompare(String(b.start)))
    .slice(0, Math.min(max, 100));
  const unreadable = results.map((r) => r.failed).filter(Boolean);
  return unreadable.length ? Object.assign(events, { unreadable }) : events;
}

module.exports = { upcoming, calendars };
