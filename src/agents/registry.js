'use strict';
// ---------------------------------------------------------------------------
// Agent registry — durable identity for the wall.
// ---------------------------------------------------------------------------
//
// A *tile* is an incarnation of an agent, not the agent itself. The agent is
// this manifest plus its keypair, workspace and history; tiles come and go.
//
// Everything here is defensive on the way in. A manifest is a file a human (or
// an agent) edits by hand, so `coerceAgent` never throws on bad input — it
// repairs to a safe default and reports what it changed. Same contract as
// coerceLayoutSpec/coerceFunnelContent in realtor-saas: a malformed record must
// degrade, never take the process down.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const MILO_HOME = process.env.MILO_HOME || path.join(os.homedir(), '.milo');
const AGENTS_DIR = path.join(MILO_HOME, 'agents');

// A slug becomes a path component, an env var value and a bus author id. Keep
// it boring: lowercase, no dots, no slashes. This is the path-traversal guard —
// `..` and `a/b` both fail it, so no manifest can ever address a file outside
// its own directory.
// Must start and end alphanumeric: no leading/trailing hyphen, so a slug is
// always a clean directory name and two agents cannot differ only by punctuation.
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const isValidSlug = (s) => typeof s === 'string' && SLUG_RE.test(s);

const CLIS = new Set(['claude', 'codex', 'goose', 'gemini']);
const AUTONOMY = new Set(['read_free_write_approve', 'full_in_budget', 'approve_everything']);
const CAPABILITIES = new Set(['bus', 'browser', 'email:read', 'email:write', 'shell', 'web']);

const DEFAULTS = {
  cli: 'claude',
  model: '',
  autonomy: 'read_free_write_approve',
  capabilities: ['bus'],
  credentials: [],
  permissionMode: 'acceptEdits',
};

// --- small coercion helpers -------------------------------------------------

const str = (v, fallback = '') => (typeof v === 'string' && v.trim() ? v.trim() : fallback);

function strList(v, allowed) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const item of v) {
    const s = str(item);
    if (!s) continue;
    if (allowed && !allowed.has(s)) continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

function expandHome(p) {
  const s = str(p);
  if (!s) return '';
  return s.replace(/^~(?=$|\/)/, os.homedir());
}

/**
 * Turn arbitrary parsed JSON into a valid agent manifest.
 * Returns { agent, problems } — `agent` is null only when the slug itself is
 * unusable, because without a slug there is nowhere to put anything.
 */
function coerceAgent(raw, slugHint) {
  const problems = [];
  const input = raw && typeof raw === 'object' ? raw : {};

  const slug = str(input.slug, str(slugHint));
  if (!isValidSlug(slug)) {
    problems.push(`invalid slug ${JSON.stringify(slug)} (need ${SLUG_RE})`);
    return { agent: null, problems };
  }

  const dir = path.join(AGENTS_DIR, slug);

  let cli = str(input.cli, DEFAULTS.cli);
  if (!CLIS.has(cli)) {
    problems.push(`unknown cli ${JSON.stringify(cli)} — using ${DEFAULTS.cli}`);
    cli = DEFAULTS.cli;
  }

  let autonomy = str(input.autonomy, DEFAULTS.autonomy);
  if (!AUTONOMY.has(autonomy)) {
    problems.push(`unknown autonomy ${JSON.stringify(autonomy)} — using ${DEFAULTS.autonomy}`);
    autonomy = DEFAULTS.autonomy;
  }

  // Report unknown capabilities rather than dropping them quietly — a typo'd
  // "email.read" would otherwise leave the agent silently unable to read mail,
  // and the manifest would look correct.
  for (const c of strList(input.capabilities)) {
    if (!CAPABILITIES.has(c)) problems.push(`unknown capability ${JSON.stringify(c)} — dropped`);
  }
  const capabilities = strList(input.capabilities, CAPABILITIES);
  if (!capabilities.includes('bus')) capabilities.unshift('bus'); // an agent that
  // cannot reach the bus cannot report, be joined on, or escalate — it is not
  // part of the system. Always granted.

  // Credentials are *handles*, never values. Anything that looks like it holds
  // a secret rather than naming one is dropped loudly.
  const credentials = [];
  for (const h of strList(input.credentials)) {
    if (!/^[a-z0-9_.-]+:[a-z0-9_.@+-]+$/i.test(h)) {
      problems.push(`credential ${JSON.stringify(h)} is not a handle (want "service:account") — dropped`);
      continue;
    }
    credentials.push(h);
  }

  const workspace = expandHome(input.workspace) || path.join(dir, 'workspace');

  // Only ever resolved *inside* the agent's own directory, so a manifest cannot
  // point the prompt at an arbitrary file on disk.
  const promptRel = str(input.prompt);
  let promptFile = '';
  if (promptRel) {
    const abs = path.resolve(dir, promptRel);
    if (abs === dir || abs.startsWith(dir + path.sep)) promptFile = abs;
    else problems.push(`prompt ${JSON.stringify(promptRel)} escapes the agent directory — ignored`);
  }

  const agent = {
    slug,
    name: str(input.name, slug),
    role: str(input.role),
    cli,
    model: str(input.model, DEFAULTS.model),
    prompt: promptFile,
    workspace,
    email: str(input.email),
    browserProfile: isValidSlug(str(input.browser_profile)) ? str(input.browser_profile) : slug,
    credentials,
    capabilities,
    autonomy,
    // Per plan risk #6: agent-backed sessions do NOT inherit the wall's
    // AUTO_MODE --dangerously-skip-permissions. A manifest must opt in
    // explicitly, per agent, and that choice is visible in one place.
    permissionMode: input.permission_mode === 'skip' ? 'skip' : DEFAULTS.permissionMode,
    dir,
  };

  return { agent, problems };
}

// --- disk -------------------------------------------------------------------

function agentDir(slug) {
  if (!isValidSlug(slug)) throw new Error(`invalid agent slug: ${slug}`);
  return path.join(AGENTS_DIR, slug);
}

function manifestPath(slug) { return path.join(agentDir(slug), 'agent.json'); }

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

/** Load one agent. Returns null if it does not exist or cannot be repaired. */
function loadAgent(slug) {
  if (!isValidSlug(slug)) return null;
  const raw = readJsonSafe(manifestPath(slug));
  if (!raw) return null;
  const { agent, problems } = coerceAgent(raw, slug);
  if (agent) agent.problems = problems;
  return agent;
}

/** Load every agent on disk, skipping unreadable ones. */
function listAgents() {
  let entries = [];
  try { entries = fs.readdirSync(AGENTS_DIR, { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || !isValidSlug(e.name)) continue;
    const a = loadAgent(e.name);
    if (a) out.push(a);
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

// --- identity ---------------------------------------------------------------
//
// Every bus event is signed with the agent's key. Anything on this machine can
// POST to a localhost endpoint, so without a signature "Atlas said X" is a
// claim, not a fact. ed25519 via node:crypto — no dependency.

function keyPaths(slug) {
  const dir = path.join(agentDir(slug), 'keys');
  return { dir, priv: path.join(dir, 'ed25519.key'), pub: path.join(dir, 'ed25519.pub') };
}

/** Create the keypair if absent. Idempotent — returns the public key PEM. */
function ensureKeypair(slug) {
  const { dir, priv, pub } = keyPaths(slug);
  if (fs.existsSync(priv) && fs.existsSync(pub)) return fs.readFileSync(pub, 'utf8');

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  fs.writeFileSync(priv, privPem, { mode: 0o600 });
  fs.writeFileSync(pub, pubPem, { mode: 0o644 });
  return pubPem;
}

function signEvent(slug, payload) {
  const { priv } = keyPaths(slug);
  const key = crypto.createPrivateKey(fs.readFileSync(priv, 'utf8'));
  return crypto.sign(null, Buffer.from(canonical(payload)), key).toString('base64');
}

function verifyEvent(slug, payload, sig) {
  try {
    const { pub } = keyPaths(slug);
    const key = crypto.createPublicKey(fs.readFileSync(pub, 'utf8'));
    return crypto.verify(null, Buffer.from(canonical(payload)), key, Buffer.from(String(sig), 'base64'));
  } catch (_) {
    return false;
  }
}

/**
 * Stable serialization for signing. JSON.stringify key order follows insertion,
 * so the same logical event built two ways would otherwise produce two
 * different signatures — and verification would fail for no visible reason.
 */
function canonical(payload) {
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = walk(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(walk(payload));
}

// --- creation ---------------------------------------------------------------

/** Create (or repair) an agent on disk. Returns the loaded agent. */
function saveAgent(raw) {
  const { agent, problems } = coerceAgent(raw);
  if (!agent) throw new Error(`cannot save agent: ${problems.join('; ')}`);

  fs.mkdirSync(agent.dir, { recursive: true });
  fs.mkdirSync(agent.workspace, { recursive: true });
  ensureKeypair(agent.slug);

  // Persist the coerced form, not the raw input, so what is on disk is always
  // what the runtime will actually do.
  const onDisk = {
    slug: agent.slug,
    name: agent.name,
    role: agent.role,
    cli: agent.cli,
    model: agent.model,
    prompt: agent.prompt ? path.relative(agent.dir, agent.prompt) : '',
    workspace: agent.workspace,
    email: agent.email,
    browser_profile: agent.browserProfile,
    credentials: agent.credentials,
    capabilities: agent.capabilities,
    autonomy: agent.autonomy,
    permission_mode: agent.permissionMode,
  };
  fs.writeFileSync(manifestPath(agent.slug), JSON.stringify(onDisk, null, 2) + '\n');
  agent.problems = problems;
  return agent;
}

function ensureMiloHome() {
  fs.mkdirSync(AGENTS_DIR, { recursive: true });
  return MILO_HOME;
}

module.exports = {
  MILO_HOME, AGENTS_DIR,
  SLUG_RE, isValidSlug,
  CLIS, AUTONOMY, CAPABILITIES, DEFAULTS,
  coerceAgent, loadAgent, listAgents, saveAgent,
  agentDir, manifestPath, ensureMiloHome,
  keyPaths, ensureKeypair, signEvent, verifyEvent, canonical,
};
