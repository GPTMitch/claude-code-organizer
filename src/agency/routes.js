'use strict';

// The set of URL prefixes the agency owns. Exported and used by BOTH the module
// and server.js, because it was duplicated verbatim in the two files and adding
// a route family to only one produced a plain-text "not found" from the static
// handler — with nothing to distinguish "route missing" from "prefix missing".
// A second copy of a routing table is a trap that springs later, quietly.
const AGENCY_PREFIX = /^\/(agents|bus|broker|approvals|audit|channels|browser|email|addresses|personality|chat|research|notes|calendar|memory|skills|schedules)(\/|$)/;

// ---------------------------------------------------------------------------
// Agency HTTP surface — everything agents and the wall UI talk to.
// ---------------------------------------------------------------------------
//
// One handler, mounted ahead of the Organizer's static-file fallback. Returns
// true when it handled the request so server.js needs a single line.
//
// ON SIGNATURES, honestly: every event is signed with the author agent's key,
// which makes the log TAMPER-EVIDENT — a row edited after the fact fails
// verification. It does NOT prevent one agent impersonating another: on this
// Mac every agent runs as the same uid and can read any key file. That property
// only becomes real when agents move to separate users or hosts, which the
// design allows. Do not describe this as isolation.

const registry = require('../agents/registry');
const db = require('../bus/db');
const { createBroker } = require('../vault/broker');
const keychain = require('../vault/keychain');
const cdp = require('../browser/cdp');
const gmail = require('../vault/gmail');
const addr = require('../vault/addresses');
const skills = require('../agents/skills');
const scheduler = require('./scheduler');
const { maySendNow } = require('../vault/sending');
const personality = require('../agents/personality');
const memgraph = require('../memory/graph');
const chat = require('./chat');
const research = require('./research');
const reflect = require('./reflect');
const calendar = require('../vault/calendar');
const fs = require('fs');
const path = require('path');

/**
 * The Google OAuth client, read fresh each call so reconnecting an account
 * takes effect without restarting the Organizer.
 */
function googleClient() {
  try {
    const file = path.join(registry.MILO_HOME, 'google-client.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const c = raw.installed || raw.web || raw;
    return c.client_id ? c : null;
  } catch (_) { return null; }
}

function createAgencyRoutes({ sessions, setStatus, broadcast, notifyExternal, spawnAgent, port }) {
  const PORT_HINT = port || 4317;
  registry.ensureMiloHome();
  db.open();

  // A pending approval turns the agent's tile red, which reuses the wall's
  // existing attention path — including Mitchell's CCO_NOTIFY_CMD iMessage
  // hook — instead of inventing a second notification system.
  function notify(approval, agent) {
    broadcast({ t: 'approval', approval });
    const s = approval.session_id && sessions.get(approval.session_id);
    if (s) setStatus(s, 'attention', true);
    else if (typeof notifyExternal === 'function') {
      notifyExternal({ id: approval.agent, name: agent.name, cwd: agent.workspace }, 'attention');
    }
  }

  const broker = createBroker({ db, registry, notify });
  const ledger = addr.createLedger(db);

  // Write the shipped skills if the user has none. Two exist so the feature is
  // usable the moment it arrives rather than being an empty mechanism, and an
  // edited skill is never overwritten.
  try { skills.ensureShipped(); } catch (_) { /* skills are content; never fatal */ }

  // Start the runner. Without this the schedules table is a list of intentions:
  // rows accumulate, next_run passes, and nothing ever fires — while the UI says
  // the job "will run whether or not you are here". A feature that is only
  // described is worse than one that is absent.
  const runner = scheduler.startScheduler(db, {
    busUrl: `http://127.0.0.1:${PORT_HINT}`,
    onEvent: (e) => {
      broadcast({ t: 'schedules_changed', ...e });
      if (e.kind === 'schedule_error' && typeof notifyExternal === 'function') {
        notifyExternal({ id: 'scheduler', name: 'Scheduled work' }, 'attention');
      }
    },
  });

  // --- helpers --------------------------------------------------------------

  // Returns true so every route can `return json(...)` — the handler's contract
  // is "true means handled", and a route that forgets it falls through to the
  // static-file handler and 404s instead of erroring visibly.
  const json = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    return true;
  };

  function readBody(req) {
    return new Promise((resolve) => {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 4e6) req.destroy(); });
      req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (_) { resolve({}); } });
    });
  }

  /** Sign an event body so the log is tamper-evident. Never fatal. */
  function sign(slug, payload) {
    try {
      registry.ensureKeypair(slug);
      return registry.signEvent(slug, payload);
    } catch (_) { return null; }
  }

  // --- browser sessions -----------------------------------------------------
  //
  // One live CDP page per agent, reused across calls so a login, a cookie
  // banner and a multi-step form all happen in the same tab — which is the
  // whole point of a persistent profile.
  const pages = new Map();      // slug -> Page
  const sessionUrl = new Map(); // slug -> last known URL, so an interaction is
                                // judged against the origin it actually targets

  async function pageFor(agent) {
    const existing = pages.get(agent.slug);
    if (existing && existing.ws.readyState === 1) return existing;
    const { port } = await cdp.ensureChrome(agent);
    const page = await cdp.Page.attach(port);
    page.ws.on('close', () => { if (pages.get(agent.slug) === page) pages.delete(agent.slug); });
    pages.set(agent.slug, page);
    return page;
  }

  async function runBrowser(agent, verb, body) {
    const page = await pageFor(agent);
    switch (verb) {
      case 'open':       return cdp.navigate(page, body.url);
      case 'snapshot': {
        const snap = await cdp.snapshot(page);
        // Harvest at the moment of reading. This is what gives a research
        // contact its provenance without the agent having to claim anything.
        try {
          const found = addr.extract(`${snap.text || ''} ${JSON.stringify(snap.elements || [])}`);
          if (found.length) ledger.recordAll(found, 'discovered', snap.url);
        } catch (_) { /* harvesting must never break browsing */ }
        return snap;
      }
      case 'screenshot': return { png: await cdp.screenshot(page) };
      case 'click':      return cdp.click(page, body.ref);
      case 'type':       return cdp.type(page, body.ref, body.value, { submit: !!body.submit });
      default: throw new Error(`unknown browser verb: ${verb}`);
    }
  }

  /**
   * Close every agent browser gracefully.
   *
   * Chrome writes cookies to SQLite lazily. A force-kill shortly after a login
   * loses it — verified: a SIGTERM'd instance came back with no cookie, while a
   * Browser.close survived a full restart. Since a manual Google login is a
   * once-ever human step, losing it to an unclean shutdown is expensive, so the
   * Organizer asks Chrome to shut down properly on its way out.
   */
  async function closeBrowsers() {
    for (const [slug, page] of pages) {
      try { await page.send('Browser.close', {}, 3000); } catch (_) { /* already gone */ }
      try { page.close(); } catch (_) {}
      pages.delete(slug);
    }
  }

  /**
   * Assemble the memory graph from every store that holds something worth
   * linking.
   *
   * Research rows are re-read one at a time because `listResearch` deliberately
   * omits sources — and a research answer without the notes underneath it is
   * the half that contains all the specifics, which is exactly what the linker
   * needs to relate it to anything.
   *
   * `since` filters AFTER the build rather than before it, so an older memory
   * still contributes its edges to a newer one; filtering the inputs would show
   * a recent node as isolated when it is not.
   */
  function memoryGraph({ agent, since = 0 } = {}) {
    const memories = db.listMemories(agent || undefined);
    const notes = db.listNotes(500).filter((n) => !agent || n.author === agent);
    const research = db.listResearch(200)
      .filter((r) => !agent || r.agent === agent)
      .map((r) => db.getResearch(r.id) || r);

    const lessons = [];
    for (const a of registry.listAgents()) {
      if (agent && a.slug !== agent) continue;
      for (const l of personality.listLessons(a.slug)) lessons.push({ ...l, agent: a.slug });
    }

    const g = memgraph.build({ memories, notes, research, lessons });
    if (!since) return g;

    const keep = new Set(g.nodes.filter((n) => n.at >= since).map((n) => n.id));
    const nodes = g.nodes.filter((n) => keep.has(n.id));
    const edges = g.edges.filter((e) => keep.has(e.source) && keep.has(e.target));
    return {
      nodes,
      edges,
      stats: {
        ...g.stats,
        nodes: nodes.length,
        edges: edges.length,
        explicit: edges.filter((e) => e.kind === 'refers').length,
        inferred: edges.filter((e) => e.kind === 'relates').length,
        isolated: nodes.filter((n) => !edges.some((e) => e.source === n.id || e.target === n.id)).length,
        byKind: nodes.reduce((acc, n) => { acc[n.kind] = (acc[n.kind] || 0) + 1; return acc; }, {}),
        span: nodes.length ? [nodes[0].at, nodes[nodes.length - 1].at] : [0, 0],
        since,
      },
    };
  }

  function postEvent({ channel, author, kind, body, ref }) {
    const payload = { channel, author, kind, body };
    const event = db.appendEvent({ ...payload, ref, sig: sign(author, payload) });
    broadcast({ t: 'bus', event });
    return event;
  }

  // --- routes ---------------------------------------------------------------

  const handleAgency = async function handleAgency(req, res, url) {
    const p = url.pathname;
    if (!AGENCY_PREFIX.test(p)) return false;

    const GET = req.method === 'GET';
    const POST = req.method === 'POST';
    const body = POST ? await readBody(req) : {};
    const q = (k) => url.searchParams.get(k) || undefined;

    try {
      // --- agents -----------------------------------------------------------
      if (GET && p === '/agents') {
        return json(res, 200, {
          agents: registry.listAgents().map((a) => ({
            ...a,
            credentials: a.credentials.map((h) => ({ handle: h, present: keychain.has(h) })),
            live: [...sessions.values()].some((s) => s.agent === a.slug && !s.exited),
          })),
        });
      }

      if (GET && p.startsWith('/agents/')) {
        const agent = registry.loadAgent(decodeURIComponent(p.slice('/agents/'.length)));
        if (!agent) return json(res, 404, { error: 'unknown agent' });
        return json(res, 200, { agent: { ...agent, credentials: broker.handlesFor(agent.slug) } });
      }

      if (POST && p === '/agents') {
        // ABSENT IS NOT EMPTY.
        //
        // Re-registering an agent without a `credentials` field used to coerce
        // to [] and persist that, silently revoking everything it held — and
        // try-agency.sh re-registers both agents on every start, so granting an
        // agent access to a mailbox and then restarting the dev server took it
        // straight back. The symptom is a feature reporting "no agent holds a
        // Google credential" for a credential that works, which sends you
        // looking at OAuth rather than at the manifest.
        //
        // Omitting the field now means "leave it alone"; passing an explicit
        // array — including [] — still sets it, so revoking is possible and
        // deliberate.
        const existing = registry.loadAgent(body && body.slug);
        const patch = { ...body };
        if (existing && !Object.prototype.hasOwnProperty.call(body || {}, 'credentials')) {
          patch.credentials = existing.credentials;
        }
        const agent = registry.saveAgent(patch);
        broadcast({ t: 'agents_changed' });
        return json(res, 200, { agent });
      }

      // Start a worker. The capacity guard lives in the Organizer, so a refusal
      // here means the machine said no — the caller must not retry in a loop.
      if (POST && p === '/agents/spawn') {
        if (typeof spawnAgent !== 'function') return json(res, 501, { error: 'spawning is not wired up' });
        const target = registry.loadAgent(body.slug);
        if (!target) return json(res, 400, { error: `unknown agent: ${body.slug}` });
        const session = spawnAgent(target.slug, body.name || target.name, body.taskId);
        if (!session) return json(res, 429, { error: 'refused — capacity limit or spawn failure (see the wall for the reason)' });
        if (body.taskId) {
          postEvent({
            channel: 'dispatch', author: body.agent || 'system', kind: 'agent_spawned',
            body: { slug: target.slug, sessionId: session.id, taskId: body.taskId }, ref: String(body.taskId),
          });
        }
        return json(res, 200, { session });
      }

      // --- bus --------------------------------------------------------------
      if (POST && p === '/bus/post') {
        if (!body.agent) return json(res, 400, { error: 'agent is required' });
        const event = postEvent({
          channel: body.channel || 'dispatch', author: body.agent,
          kind: body.kind || 'message', body: body.body || {},
        });
        return json(res, 200, { event });
      }

      if (GET && p === '/bus/read') {
        return json(res, 200, {
          events: db.readEvents({ channel: q('channel'), since: Number(q('since') || 0), limit: Number(q('limit') || 50) }),
        });
      }

      if (GET && p === '/channels') return json(res, 200, { channels: db.listChannels() });

      if (POST && p === '/bus/task') {
        const task = db.createTask({
          channel: body.channel, title: body.title, brief: body.brief,
          assignee: body.assignee, createdBy: body.agent || 'system',
        });
        postEvent({ channel: task.channel, author: body.agent || 'system', kind: 'task_created', body: { taskId: task.id, title: task.title }, ref: String(task.id) });
        broadcast({ t: 'tasks_changed' });
        return json(res, 200, { task });
      }

      if (GET && p === '/bus/tasks') {
        return json(res, 200, { tasks: db.listTasks({ status: q('status'), assignee: q('assignee'), channel: q('channel') }) });
      }

      if (POST && p === '/bus/claim') {
        const task = db.claimTask(body.taskId, body.agent, body.sessionId);
        if (task) {
          postEvent({ channel: task.channel, author: body.agent, kind: 'task_claimed', body: { taskId: task.id }, ref: String(task.id) });
          broadcast({ t: 'tasks_changed' });
        }
        return json(res, 200, { task });
      }

      if (POST && p === '/bus/complete') {
        const task = db.completeTask(body.taskId, { status: body.status, result: body.result });
        if (task) {
          postEvent({ channel: task.channel, author: body.agent || 'system', kind: 'task_done', body: { taskId: task.id, status: task.status, result: task.result }, ref: String(task.id) });
          broadcast({ t: 'tasks_changed' });
        }
        return json(res, 200, { task });
      }

      // --- broker -----------------------------------------------------------
      if (POST && p === '/broker/request') {
        const decision = broker.request({
          agent: body.agent, action: body.action, credential: body.credential,
          detail: body.detail || {}, sessionId: body.sessionId,
        });
        if (decision.outcome !== 'pending') return json(res, 200, decision);

        // Hold the connection until Mitchell decides. The agent's tool call
        // simply blocks, which is what makes "write on approval" usable rather
        // than a polling loop the model has to be told to run.
        const row = await broker.awaitDecision(decision.approvalId);
        broadcast({ t: 'approvals_changed' });
        return json(res, 200, {
          outcome: row && row.status === 'approved' ? 'approved'
            : row && row.status === 'expired' ? 'expired' : 'denied',
          reason: row && row.reason,
          approvalId: decision.approvalId,
        });
      }

      if (POST && p === '/broker/ask') {
        // A question is not a credential action, so it skips the ACL and goes
        // straight to the queue — but it uses the same approval row, so it
        // shows up in one place with everything else waiting on him.
        const agent = registry.loadAgent(body.agent);
        if (!agent) return json(res, 400, { error: 'unknown agent' });
        const approval = db.createApproval({
          agent: agent.slug, action: 'human.question',
          detail: { question: body.question, detail: body.detail }, sessionId: body.sessionId,
        });
        notify(approval, agent);
        const row = await broker.awaitDecision(approval.id);
        broadcast({ t: 'approvals_changed' });
        return json(res, 200, { status: row ? row.status : 'expired', reason: row && row.reason });
      }

      // --- browser ----------------------------------------------------------
      //
      // Every browser call goes through the broker first, so navigation is a
      // read that runs, and interaction is a write that asks — scoped to one
      // origin for a window, because confirming every keystroke is a model
      // nobody would actually use.
      if (POST && p.startsWith('/browser/')) {
        const verb = p.slice('/browser/'.length);
        const agent = registry.loadAgent(body.agent);
        if (!agent) return json(res, 400, { error: 'unknown agent' });

        const READ_VERBS = { open: 'browser.navigate', snapshot: 'browser.snapshot', screenshot: 'browser.screenshot' };
        const action = READ_VERBS[verb] || 'browser.interact';
        const decision = broker.request({
          agent: agent.slug, action,
          detail: { url: body.url || sessionUrl.get(agent.slug) || '', ref: body.ref, verb },
          sessionId: body.sessionId,
        });
        if (decision.outcome === 'denied') return json(res, 403, { error: decision.reason });
        if (decision.outcome === 'pending') {
          const row = await broker.awaitDecision(decision.approvalId);
          broadcast({ t: 'approvals_changed' });
          if (!row || row.status !== 'approved') {
            return json(res, 403, { error: row && row.status === 'expired' ? 'no decision within the approval window' : `declined${row && row.reason ? `: ${row.reason}` : ''}` });
          }
        }

        try {
          const result = await runBrowser(agent, verb, body);
          if (result && result.url) sessionUrl.set(agent.slug, result.url);
          return json(res, 200, result);
        } catch (err) {
          return json(res, 500, { error: String(err.message || err) });
        }
      }

      // --- sending ----------------------------------------------------------
      //
      // The whole autonomy rule lands here. maySendNow answers "may this go
      // now"; if not, it queues WITH THE REASON and the send happens only after
      // Mitchell approves. Either way the message itself is identical — what
      // differs is whether a human had to look at it.
      if (POST && p === '/email/send') {
        const agent = registry.loadAgent(body.agent);
        if (!agent) return json(res, 400, { error: 'unknown agent' });
        const client = googleClient();
        if (!client) return json(res, 400, { error: 'no Google client configured' });

        const draft = {
          to: body.to, cc: body.cc, subject: body.subject || '',
          body: body.body || '', from: agent.email || '',
        };

        const verdict = maySendNow({ db, ledger, agent: agent.slug, draft });

        if (!verdict.allowed) {
          // Not a refusal — a referral. The message still goes if he says so.
          const decision = broker.request({
            agent: agent.slug, action: 'email.send', credential: body.credential,
            detail: { ...draft, blockedBy: verdict.gate, why: verdict.reason },
            sessionId: body.sessionId,
          });
          if (decision.outcome === 'denied') return json(res, 403, { error: decision.reason });
          if (decision.outcome === 'pending') {
            const row = await broker.awaitDecision(decision.approvalId);
            broadcast({ t: 'approvals_changed' });
            if (!row || row.status !== 'approved') {
              return json(res, 200, { sent: false, reason: verdict.reason, gate: verdict.gate, decision: row && row.status });
            }
          }
        } else {
          // Unattended, but never invisible: the audit row is what the daily
          // cap counts and what he reviews afterwards.
          db.appendAudit({
            agent: agent.slug, credential: body.credential, action: 'email.send',
            outcome: 'allowed', detail: { to: draft.to, subject: draft.subject, why: verdict.reason },
          });
        }

        try {
          const from = agent.email || await broker.withSecret(agent.slug, body.credential, () => gmail.addressOf(body.credential, client));
          const sent = await broker.withSecret(agent.slug, body.credential, () => (
            gmail.send({ handle: body.credential, client, ...draft, from })
          ));
          postEvent({
            channel: 'dispatch', author: agent.slug, kind: 'email_sent',
            body: { to: draft.to, subject: draft.subject, unattended: verdict.allowed, why: verdict.reason },
          });
          return json(res, 200, { sent: true, id: sent.id, unattended: verdict.allowed, why: verdict.reason });
        } catch (err) {
          return json(res, 500, { error: String(err.message || err) });
        }
      }

      // Provenance, recorded by whoever saw the address first. The agent is
      // never asked to declare where an address came from — it is written down
      // at the moment it arrives, which is what makes the rule unfoolable.
      if (POST && p === '/addresses/record') {
        const origin = body.origin === 'mitchell' ? 'mitchell' : body.origin === 'blocked' ? 'blocked' : 'discovered';
        const found = addr.extract(body.text || '').concat(body.addresses || []);
        return json(res, 200, { recorded: ledger.recordAll(found, origin, body.source) });
      }

      if (GET && p === '/addresses') return json(res, 200, { addresses: ledger.list(q('origin')) });

      // --- chat -------------------------------------------------------------
      if (POST && p === '/chat/say') {
        try {
          const busUrl = `http://127.0.0.1:${PORT_HINT}`;
          const r = await chat.say({ db, slug: body.agent, message: body.message, busUrl });
          broadcast({ t: 'chat', agent: body.agent });
          // Self-improvement runs AFTER the reply has gone back, never before,
          // and its result is not part of this response. Scheduled rather than
          // awaited so a slow review cannot make chat feel slow.
          setImmediate(() => {
            reflect.reflect({ db, slug: body.agent, userText: body.message, replyText: r.reply, busUrl })
              .then((out) => { if (out && out.saved && out.saved.length) broadcast({ t: 'memory_changed' }); })
              .catch(() => { /* reflection can never fail a turn */ });
          });
          return json(res, 200, r);
        } catch (err) {
          return json(res, 500, { error: String(err.message || err) });
        }
      }
      // --- delegation -------------------------------------------------------
      //
      // One agent asking another and waiting for the answer. This is what makes
      // Milo an orchestrator rather than a third chat window: he can hold the
      // conversation with Mitchell while the work happens somewhere else.
      //
      // The depth guard is the whole safety story. Without it Milo asks Scout,
      // Scout asks Milo, and two model sessions bill each other in a circle with
      // nobody watching — the failure costs money and looks like a hang. A
      // delegated agent may not delegate again, and nobody may ask themselves.
      if (POST && p === '/agents/ask') {
        const from = String(body.from || '').toLowerCase();
        const to = String(body.to || '').toLowerCase();
        const target = registry.loadAgent(to);
        if (!target) return json(res, 400, { error: `unknown agent: ${body.to}` });
        if (from && from === to) return json(res, 400, { error: 'an agent cannot ask itself' });
        if (Number(body.depth) >= 1) {
          return json(res, 400, {
            error: 'already working on a delegated request — answer it yourself or report what is missing',
          });
        }
        if (!String(body.question || '').trim()) return json(res, 400, { error: 'question is required' });

        const busUrl = `http://127.0.0.1:${PORT_HINT}`;
        postEvent({ channel: 'dispatch', author: from || 'mitchell', kind: 'delegated',
          body: { to, question: String(body.question).slice(0, 400) } });
        try {
          const r = await chat.say({
            db, slug: to, busUrl,
            message: `${from ? `${from} is asking you` : 'You are asked'}, on Mitchell's behalf:\n\n`
              + `${body.question}\n\nAnswer directly and briefly. You are being asked because this is your `
              + `job — do the work, do not hand it back. If you cannot answer, say exactly what is missing.`,
            // Marks the reply as delegated so the receiving agent's own tools
            // refuse a further hop; see MILO_DELEGATION_DEPTH in spawn.
            depth: 1,
          });
          postEvent({ channel: 'dispatch', author: to, kind: 'delegated_reply',
            body: { to: from || 'mitchell', text: String(r.reply || '').slice(0, 400) } });
          broadcast({ t: 'channels_changed', channel: 'dispatch' });
          return json(res, 200, { from: to, reply: r.reply, durationMs: r.durationMs });
        } catch (err) {
          return json(res, 500, { error: String(err.message || err) });
        }
      }

      if (GET && p.startsWith('/chat/')) {
        const slug = decodeURIComponent(p.slice('/chat/'.length));
        return json(res, 200, { history: chat.history(slug), threadId: chat.threadId(slug) });
      }
      if (POST && p === '/chat/reset') return json(res, 200, { reset: chat.resetThread(body.agent) });

      // --- research ---------------------------------------------------------
      if (POST && p === '/research/start') {
        try {
          const job = research.start({
            db, slug: body.agent || 'scout', question: body.question,
            busUrl: `http://127.0.0.1:${PORT_HINT}`,
            onDone: (r) => broadcast({ t: 'research_changed', id: r && r.id }),
          });
          postEvent({ channel: 'dispatch', author: job.agent, kind: 'research_started', body: { id: job.id, question: job.question } });
          broadcast({ t: 'research_changed', id: job.id });
          return json(res, 200, { research: job });
        } catch (err) { return json(res, 400, { error: String(err.message || err) }); }
      }
      if (POST && p === '/research/note') {
        db.addSource({ researchId: body.id, url: body.url, title: body.title, note: body.note });
        broadcast({ t: 'research_changed', id: body.id });
        return json(res, 200, { ok: true });
      }
      if (POST && p === '/research/finish') {
        const r = db.finishResearch(body.id, { status: body.status, answer: body.answer });
        if (r) postEvent({ channel: 'dispatch', author: r.agent, kind: 'research_done', body: { id: r.id, question: r.question } });
        broadcast({ t: 'research_changed', id: body.id });
        return json(res, 200, { research: r });
      }
      if (GET && p === '/research') return json(res, 200, { research: db.listResearch() });
      if (GET && p.startsWith('/research/')) {
        const r = db.getResearch(p.slice('/research/'.length));
        return r ? json(res, 200, { research: r }) : json(res, 404, { error: 'no such research' });
      }

      // --- calendar ---------------------------------------------------------
      if (POST && p === '/calendar/upcoming') {
        const decision = broker.request({
          agent: body.agent, action: 'calendar.read', credential: body.credential,
          detail: { days: body.days }, sessionId: body.sessionId,
        });
        if (decision.outcome === 'denied') return json(res, 403, { error: decision.reason });
        const client = googleClient();
        if (!client) return json(res, 400, { error: 'no Google client configured' });
        try {
          const events = await broker.withSecret(body.agent, body.credential, () => (
            calendar.upcoming({ handle: body.credential, client, days: body.days })
          ));
          return json(res, 200, { events });
        } catch (err) { return json(res, 200, { error: String(err.message || err), events: [] }); }
      }

      // --- notes ------------------------------------------------------------
      if (POST && p === '/notes/write') {
        const note = db.writeNote({ title: body.title, body: body.body, author: body.agent || 'mitchell' });
        broadcast({ t: 'notes_changed' });
        return json(res, 200, { note });
      }
      if (POST && p === '/notes/delete') {
        const gone = db.deleteNote(body.title);
        broadcast({ t: 'notes_changed' });
        return json(res, 200, { deleted: gone });
      }
      if (GET && p === '/notes') return json(res, 200, { notes: db.listNotes() });
      if (GET && p.startsWith('/notes/')) {
        const n = db.getNote(decodeURIComponent(p.slice('/notes/'.length)));
        return n ? json(res, 200, { note: n }) : json(res, 404, { error: 'no such note' });
      }

      // --- scheduled work ---------------------------------------------------
      //
      // Being on a schedule does not widen what an agent may do: a scheduled run
      // goes through the same MCP boundary as a chat turn, so provenance, the
      // voice check and the daily send cap all still apply.
      if (GET && p === '/schedules') {
        return json(res, 200, {
          schedules: db.listSchedules().map((s) => ({ ...s, every: scheduler.describeEvery(s.every_ms) })),
          agents: registry.listAgents().map((a) => ({ slug: a.slug, name: a.name })),
          running: runner ? runner.running() : [],
        });
      }
      if (POST && p === '/schedules/create') {
        if (!String(body.title || '').trim()) return json(res, 400, { error: 'title is required' });
        if (!registry.loadAgent(body.agent)) return json(res, 400, { error: 'unknown agent' });
        const s = db.createSchedule({
          agent: body.agent, title: body.title, body: body.body,
          everyMs: body.everyMs, firstRunAt: body.firstRunAt,
        });
        broadcast({ t: 'schedules_changed' });
        return json(res, 200, { schedule: { ...s, every: scheduler.describeEvery(s.every_ms) } });
      }
      if (POST && p === '/schedules/enable') {
        const ok = db.setScheduleEnabled(body.id, !!body.on);
        broadcast({ t: 'schedules_changed' });
        return json(res, 200, { updated: ok });
      }
      if (POST && p === '/schedules/delete') {
        const gone = db.deleteSchedule(body.id);
        broadcast({ t: 'schedules_changed' });
        return json(res, 200, { deleted: gone });
      }
      // Run one now, without waiting for its slot. The claim path is untouched:
      // this does not advance next_run, so the scheduled run still happens.
      if (POST && p === '/schedules/run') {
        const job = db.getSchedule(body.id);
        if (!job) return json(res, 404, { error: 'no such schedule' });
        scheduler.runJob(db, job, { busUrl: `http://127.0.0.1:${PORT_HINT}` }).then((result) => {
          db.finishSchedule(job.id, result);
          broadcast({ t: 'schedules_changed' });
        });
        return json(res, 200, { started: true });
      }

      // --- skills -----------------------------------------------------------
      if (GET && p === '/skills') return json(res, 200, { skills: skills.listSkills(), dir: skills.SKILLS_DIR });
      if (GET && p.startsWith('/skills/')) {
        const s = skills.loadSkill(decodeURIComponent(p.slice('/skills/'.length)));
        return s ? json(res, 200, { skill: s }) : json(res, 404, { error: 'no such skill' });
      }

      // --- memory -----------------------------------------------------------
      //
      // One view over four stores. Nothing is copied into a second table: the
      // graph is PROJECTED on read from memories, notes, research and the
      // lesson files, so editing a lesson by hand can never leave a stale
      // duplicate behind that still looks correct.
      if (GET && p === '/memory/graph') {
        return json(res, 200, { graph: memoryGraph({ agent: q('agent'), since: Number(q('since') || 0) }) });
      }

      if (POST && p === '/memory/write') {
        if (!body.title) return json(res, 400, { error: 'title is required' });
        const memory = db.writeMemory({
          agent: body.agent || 'mitchell', kind: body.kind, title: body.title,
          body: body.body, weight: body.weight, source: body.source,
        });
        broadcast({ t: 'memory_changed' });
        return json(res, 200, { memory });
      }

      if (POST && p === '/memory/forget') {
        const forgotten = db.forgetMemory(body.agent || 'mitchell', body.title);
        broadcast({ t: 'memory_changed' });
        return json(res, 200, { forgotten });
      }

      if (GET && p === '/memory/search') {
        return json(res, 200, {
          results: db.searchAll(q('q'), { kind: q('kind'), agent: q('agent'), limit: Number(q('limit') || 25) }),
        });
      }

      // A single node plus what it is attached to. Recall REINFORCES: reading a
      // memory bumps its use count, which is the only honest measure of whether
      // it earns its place — age is not.
      if (GET && p.startsWith('/memory/node/')) {
        const id = decodeURIComponent(p.slice('/memory/node/'.length));
        const g = memoryGraph({});
        const node = g.nodes.find((n) => n.id === id);
        if (!node) return json(res, 404, { error: 'no such node' });
        if (id.startsWith('mem:')) {
          const memId = Number(id.slice('mem:'.length));
          if (memId) { try { db.usedMemory(memId); } catch (_) { /* recall must not fail on bookkeeping */ } }
        }
        return json(res, 200, { node, neighbours: memgraph.neighbours(g, id) });
      }

      // --- channel membership + addressing an agent in a channel ------------
      if (POST && p === '/channels/join') {
        db.joinChannel(body.channel, body.slug || body.agent);
        postEvent({ channel: body.channel, author: 'system', kind: 'joined', body: { agent: body.slug || body.agent } });
        broadcast({ t: 'channels_changed' });
        return json(res, 200, { members: db.channelMembers(body.channel) });
      }
      if (POST && p === '/channels/leave') {
        db.leaveChannel(body.channel, body.slug || body.agent);
        broadcast({ t: 'channels_changed' });
        return json(res, 200, { members: db.channelMembers(body.channel) });
      }
      if (GET && p.startsWith('/channels/')) {
        const ch = decodeURIComponent(p.slice('/channels/'.length));
        return json(res, 200, { channel: ch, members: db.channelMembers(ch), events: db.readEvents({ channel: ch, limit: 200 }) });
      }

      // Mitchell speaking in a channel. Any agent @mentioned — or, if he
      // mentions nobody, every member — gets the message and replies IN the
      // channel. That is what makes an agent a member rather than a process:
      // it is addressable by name, and its answer is visible to the others.
      if (POST && p === '/channels/say') {
        const channel = body.channel || 'dispatch';
        postEvent({ channel, author: 'mitchell', kind: 'message', body: { text: body.text } });
        const members = db.channelMembers(channel).map((m) => m.agent);
        const mentioned = (String(body.text || '').match(/@([a-z0-9-]+)/gi) || [])
          .map((m) => m.slice(1).toLowerCase()).filter((m) => members.includes(m));
        const targets = mentioned.length ? mentioned : members;

        // IN TURN, not all at once.
        //
        // They used to be fired in parallel, each handed only Mitchell's line, so
        // three agents answered the same question three times and none of them
        // could see the others. That is a room where everybody talks over each
        // other — parallel, not coordinating, which is not what a channel is for.
        //
        // Now each one is given what has already been said this round, including
        // by the other agents, so the second can build on the first, disagree
        // with it, or say it has nothing to add. It costs wall-clock: the round
        // takes as long as the members' replies added together. That is the
        // honest price of them actually hearing each other.
        //
        // Still fire-and-forget from the caller's side — the HTTP response
        // returns immediately and each reply is posted as it lands, so the
        // channel fills in visibly rather than arriving in one silent block.
        (async () => {
          const said = [];
          for (const slug of targets) {
            const heard = said.length
              ? `\n\nAlready said in the channel since:\n${said.map((x) => `${x.who}: ${x.text}`).join('\n\n')}`
                + `\n\nDo not repeat what has been covered. Add what you know that they did not, `
                + `say so plainly if you disagree, or say you have nothing to add.`
              : '';
            try {
              const r = await chat.say({
                db,
                slug,
                message: `In channel #${channel}, Mitchell said: "${body.text}"${heard}\n\n`
                  + `Reply briefly, as yourself, for the whole channel to read.\n\n`
                  // Without this the agent helpfully posts its own answer with
                  // bus_post AND the reply is posted here, so the channel shows
                  // the same thing twice under the same name — which reads as a
                  // bug in the app rather than as the agent being thorough.
                  + `Just write the reply. It is posted to #${channel} for you — do not call bus_post, `
                  + `and do not address it to anyone; everyone in the channel sees it.`,
                busUrl: `http://127.0.0.1:${PORT_HINT}`,
              });
              said.push({ who: slug, text: String(r.reply || '').slice(0, 1200) });
              postEvent({ channel, author: slug, kind: 'message', body: { text: r.reply } });
            } catch (err) {
              postEvent({ channel, author: slug, kind: 'error', body: { text: `could not reply: ${err.message}` } });
            }
            broadcast({ t: 'channels_changed', channel });
          }
        })();

        return json(res, 200, { asked: targets, inTurn: true });
      }

      // --- personality ------------------------------------------------------
      if (POST && p === '/personality/remember') {
        if (!registry.loadAgent(body.agent)) return json(res, 400, { error: 'unknown agent' });
        return json(res, 200, { lesson: personality.remember(body.agent, body) });
      }
      if (POST && p === '/personality/forget') {
        return json(res, 200, { forgotten: personality.forget(body.agent, body.title) });
      }
      if (GET && p.startsWith('/personality/')) {
        const slug = decodeURIComponent(p.slice('/personality/'.length));
        const agent = registry.loadAgent(slug);
        if (!agent) return json(res, 404, { error: 'unknown agent' });
        return json(res, 200, { character: personality.readCharacter(agent), lessons: personality.listLessons(slug) });
      }

      // --- email ------------------------------------------------------------
      //
      // Reading is a read, so it runs. The access token is minted inside the
      // broker's withSecret callback and never crosses back to the agent.
      if (POST && p.startsWith('/email/')) {
        const verb = p.slice('/email/'.length);
        const action = verb === 'search' ? 'email.search' : verb === 'await' ? 'email.await' : `email.${verb}`;
        const decision = broker.request({
          agent: body.agent, action, credential: body.credential,
          detail: { query: body.query }, sessionId: body.sessionId,
        });
        if (decision.outcome === 'denied') return json(res, 403, { error: decision.reason });
        if (decision.outcome === 'pending') {
          const row = await broker.awaitDecision(decision.approvalId);
          broadcast({ t: 'approvals_changed' });
          if (!row || row.status !== 'approved') return json(res, 403, { error: 'not approved' });
        }

        try {
          const client = googleClient();
          if (!client) return json(res, 400, { error: 'no Google client configured — run connect-gmail.js' });
          const result = await broker.withSecret(body.agent, body.credential, async () => (
            verb === 'await'
              ? gmail.awaitMessage({ handle: body.credential, client, query: body.query, timeoutMs: Number(body.timeoutMs) || 180000 })
              : gmail.search({ handle: body.credential, client, query: body.query, limit: Number(body.limit) || 5 })
          ));
          // If MITCHELL sent or forwarded it, everyone named inside is his
          // relationship — that is his own stated rule, applied at the moment
          // the mail is read. Mail from anyone else (a signup confirmation,
          // say) must NOT have that effect, or the agent could never write to
          // a company that had replied to it.
          for (const m of [].concat(result || [])) {
            if (!m || !addr.isOwner(m.from)) continue;
            const inside = addr.extract(`${m.from} ${m.subject} ${m.text || m.snippet || ''}`)
              .filter((a) => !addr.isOwner(a));
            if (inside.length) ledger.recordAll(inside, 'mitchell', 'forwarded by Mitchell');
          }
          return json(res, 200, { result });
        } catch (err) {
          return json(res, 500, { error: String(err.message || err) });
        }
      }

      // --- approvals --------------------------------------------------------
      if (GET && p === '/approvals') {
        return json(res, 200, { approvals: db.listApprovals({ status: q('status') || 'pending' }) });
      }

      if (POST && p === '/approvals/decide') {
        const row = broker.decide(body.id, body.approve ? 'approved' : 'denied', {
          decidedBy: 'mitchell', reason: body.reason || '',
        });
        if (!row) return json(res, 409, { error: 'already decided' });
        const s = row.session_id && sessions.get(row.session_id);
        if (s && s.status === 'attention') setStatus(s, 'working', true);
        broadcast({ t: 'approvals_changed' });
        return json(res, 200, { approval: row });
      }

      // --- audit ------------------------------------------------------------
      if (GET && p === '/audit') {
        return json(res, 200, { audit: db.readAudit({ agent: q('agent'), limit: Number(q('limit') || 200) }) });
      }

      return json(res, 404, { error: 'not found' });
    } catch (err) {
      return json(res, 500, { error: String(err.message || err) });
    }
  };

  handleAgency.closeBrowsers = closeBrowsers;
  return handleAgency;
}

module.exports = { AGENCY_PREFIX, createAgencyRoutes };
