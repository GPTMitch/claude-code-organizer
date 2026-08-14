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

async function upcoming({ handle, client, days = 7, max = 25 }) {
  const token = await oauth.accessTokenFor(handle, { clientId: client.client_id, clientSecret: client.client_secret });
  const now = new Date();
  const until = new Date(now.getTime() + Math.max(1, Number(days) || 7) * 86400000);

  const url = new URL(`${API}/calendars/primary/events`);
  url.searchParams.set('timeMin', now.toISOString());
  url.searchParams.set('timeMax', until.toISOString());
  url.searchParams.set('singleEvents', 'true');      // expand recurring, or a weekly
  url.searchParams.set('orderBy', 'startTime');      // meeting shows once and looks free
  url.searchParams.set('maxResults', String(Math.min(max, 100)));

  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (json.error && json.error.message) || `calendar ${res.status}`;
    if (/insufficient|scope|permission/i.test(msg)) {
      throw new Error('this credential predates calendar access — run connect-gmail.js again to grant it');
    }
    throw new Error(msg);
  }

  return (json.items || []).map((e) => ({
    id: e.id,
    summary: e.summary || '(no title)',
    // All-day events carry `date`; timed ones carry `dateTime`. Treating them
    // the same makes an all-day event look like midnight.
    start: e.start && (e.start.dateTime || e.start.date),
    end: e.end && (e.end.dateTime || e.end.date),
    allDay: !!(e.start && e.start.date && !e.start.dateTime),
    location: e.location || '',
    attendees: (e.attendees || []).map((a) => a.email).filter(Boolean),
  }));
}

module.exports = { upcoming };
