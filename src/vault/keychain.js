'use strict';
// ---------------------------------------------------------------------------
// Vault — macOS Keychain.
// ---------------------------------------------------------------------------
//
// Native, OS-encrypted, unlocked by your login, and no new dependency (`op` and
// `age` are not installed on this machine). Secrets are stored under one
// service name so `security dump-keychain -s milo-agency` shows the whole
// blast radius in one command.
//
// Two rules this module exists to enforce:
//
//   1. Secret VALUES are only ever returned to the broker, in-process. They are
//      never serialized into a bus event, an audit row, a log line, or an MCP
//      tool result. `list()` returns handles only.
//   2. Values are passed to `security` via stdin and read back from stdout —
//      never as an argv element, which would put the secret in `ps` output for
//      every process on the machine to read.

const { execFile, execFileSync } = require('child_process');

const SERVICE = process.env.MILO_KEYCHAIN_SERVICE || 'milo-agency';
const HANDLE_RE = /^[a-z0-9_.-]+:[a-z0-9_.@+-]+$/i;

const isValidHandle = (h) => typeof h === 'string' && HANDLE_RE.test(h);

function assertHandle(handle) {
  if (!isValidHandle(handle)) throw new Error(`invalid credential handle: ${JSON.stringify(handle)}`);
  return handle;
}

// `security`'s stdin prompt reads a single line, so a secret containing a
// newline (a PEM key, say) cannot travel that way intact. Those are stored
// base64 behind this marker and decoded on read. Single-line secrets — the
// common case — are stored verbatim, so `security find-generic-password -w`
// still shows you something readable when inspecting by hand.
const B64_PREFIX = 'b64:';

/**
 * Read a secret. Returns null when absent rather than throwing, so a missing
 * credential is a decision the broker makes, not a crash.
 * @returns {string|null}
 */
function get(handle) {
  assertHandle(handle);
  let out;
  try {
    out = execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', SERVICE, '-a', handle, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
  } catch (_) {
    return null;
  }
  // -w prints the value plus a trailing newline. Only that newline is ours to
  // strip; trimming more could silently corrupt a secret with real whitespace.
  const raw = out.replace(/\n$/, '');
  return raw.startsWith(B64_PREFIX)
    ? Buffer.from(raw.slice(B64_PREFIX.length), 'base64').toString('utf8')
    : raw;
}

const has = (handle) => get(handle) !== null;

/**
 * Store a secret, replacing any existing value for the handle.
 * `-U` updates in place; without it `security` errors on a duplicate.
 *
 * The value is written to stdin, NOT passed as an argv element. On macOS a
 * process can read the argv of any process running as the same user — and
 * every agent runs as this user — so `-w <secret>` would publish the secret to
 * exactly the things it is meant to be kept from. `security` prompts for the
 * value and then a confirmation, so it goes down the pipe twice.
 */
function set(handle, value) {
  assertHandle(handle);
  if (typeof value !== 'string' || !value) throw new Error('secret value must be a non-empty string');
  const stored = /[\r\n]/.test(value)
    ? B64_PREFIX + Buffer.from(value, 'utf8').toString('base64')
    : value;
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/security',
      ['add-generic-password', '-s', SERVICE, '-a', handle, '-U', '-w'],
      (err, _stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || err.message).trim()));
        // Confirm the round trip. A silent mismatch here is how a credential
        // ends up stored empty and only fails much later, at first real use.
        if (get(handle) !== value) return reject(new Error(`stored value for ${handle} did not read back`));
        resolve(true);
      }
    );
    child.stdin.end(`${stored}\n${stored}\n`);
  });
}

function remove(handle) {
  assertHandle(handle);
  try {
    execFileSync('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', handle],
      { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Every handle in the vault — names only, never values. This is what the UI and
 * any agent-facing surface is allowed to see.
 * @returns {string[]}
 */
function list() {
  let out = '';
  try {
    out = execFileSync('/usr/bin/security', ['dump-keychain'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 });
  } catch (_) {
    return [];
  }
  // dump-keychain emits blocks; the account ("acct") and service ("svce")
  // attributes are what identify ours. Pair them per block rather than
  // collecting all accounts, or every login item on the machine comes back.
  const handles = new Set();
  for (const block of out.split(/\nkeychain: /)) {
    if (!new RegExp(`"svce"<blob>="${SERVICE}"`).test(block)) continue;
    const m = block.match(/"acct"<blob>="([^"]+)"/);
    if (m && isValidHandle(m[1])) handles.add(m[1]);
  }
  return [...handles].sort();
}

module.exports = { SERVICE, isValidHandle, assertHandle, get, has, set, remove, list };
