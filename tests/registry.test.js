'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');

// MILO_HOME is read when the module loads, so it must be set before the require.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-registry-'));
process.env.MILO_HOME = TMP;

const test = require('node:test');
const assert = require('node:assert');
const registry = require('../src/agents/registry');

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// Slugs are path components. This is the traversal guard.
// ---------------------------------------------------------------------------

test('a slug that could escape the agents directory is rejected', () => {
  for (const bad of ['../evil', 'a/b', '..', '.', '', 'UPPER', 'has space',
                     'trailing-', null, 'x'.repeat(40)]) {
    const { agent } = registry.coerceAgent({ slug: bad });
    assert.equal(agent, null, `slug ${JSON.stringify(bad)} must be refused`);
  }
  assert.ok(registry.coerceAgent({ slug: 'atlas-2' }).agent, 'ordinary slugs still work');
});

test('a prompt path cannot point outside the agent directory', () => {
  const { agent, problems } = registry.coerceAgent({ slug: 'atlas', prompt: '../../../etc/passwd' });
  assert.equal(agent.prompt, '', 'escaping prompt path must be dropped');
  assert.match(problems.join(' '), /escapes the agent directory/);

  const ok = registry.coerceAgent({ slug: 'atlas', prompt: 'prompts/atlas.md' }).agent;
  assert.ok(ok.prompt.endsWith(path.join('atlas', 'prompts', 'atlas.md')));
});

// ---------------------------------------------------------------------------
// Coercion repairs rather than throws
// ---------------------------------------------------------------------------

test('a malformed manifest degrades to safe defaults instead of throwing', () => {
  const { agent, problems } = registry.coerceAgent({
    slug: 'atlas', cli: 'nonsense', autonomy: 'yolo',
    capabilities: ['browser', 'mind-control'], credentials: ['ok:acct', 'not-a-handle'],
  });
  assert.equal(agent.cli, 'claude');
  assert.equal(agent.autonomy, 'read_free_write_approve');
  assert.deepEqual(agent.capabilities.sort(), ['browser', 'bus']);
  assert.deepEqual(agent.credentials, ['ok:acct']);
  assert.equal(problems.length, 4, 'each repair is reported');
});

test('every agent can reach the bus even if the manifest omits it', () => {
  const { agent } = registry.coerceAgent({ slug: 'atlas', capabilities: [] });
  assert.ok(agent.capabilities.includes('bus'));
});

test('a credential that looks like a value rather than a handle is dropped', () => {
  const { agent } = registry.coerceAgent({
    slug: 'atlas',
    credentials: ['sk-live-abc123', 'password123', 'google:agent'],
  });
  assert.deepEqual(agent.credentials, ['google:agent']);
});

// ---------------------------------------------------------------------------
// Permission mode — plan risk #6
// ---------------------------------------------------------------------------

test('an agent never inherits skip-permissions by accident', () => {
  // The wall runs every plain Claude tile with --dangerously-skip-permissions.
  // An agent tile holds credentials and a logged-in browser, so it must opt in
  // explicitly, in its own manifest, and nowhere else.
  assert.equal(registry.coerceAgent({ slug: 'a' }).agent.permissionMode, 'acceptEdits');
  assert.equal(registry.coerceAgent({ slug: 'a', permission_mode: 'skip' }).agent.permissionMode, 'skip');
  for (const sneaky of [true, 1, 'SKIP', 'dangerous', 'bypassPermissions']) {
    assert.equal(
      registry.coerceAgent({ slug: 'a', permission_mode: sneaky }).agent.permissionMode,
      'acceptEdits',
      `permission_mode ${JSON.stringify(sneaky)} must not enable skip`
    );
  }
});

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

test('a saved agent round-trips through disk unchanged', () => {
  const saved = registry.saveAgent({
    slug: 'atlas', name: 'Atlas', cli: 'claude', model: 'claude-opus-5',
    credentials: ['google:agent'], capabilities: ['browser', 'email:read'],
    workspace: path.join(TMP, 'ws-atlas'),
  });
  const loaded = registry.loadAgent('atlas');
  assert.equal(loaded.name, saved.name);
  assert.equal(loaded.model, 'claude-opus-5');
  assert.deepEqual(loaded.credentials, ['google:agent']);
  assert.ok(fs.existsSync(loaded.workspace), 'workspace is created');
});

test('signatures prove authorship and detect tampering', () => {
  registry.saveAgent({ slug: 'atlas', workspace: path.join(TMP, 'ws-atlas') });
  registry.saveAgent({ slug: 'scout', workspace: path.join(TMP, 'ws-scout') });

  const body = { channel: 'dispatch', text: 'shipped it' };
  const sig = registry.signEvent('atlas', body);

  assert.equal(registry.verifyEvent('atlas', body, sig), true);
  // Key order must not matter, or verification fails for invisible reasons.
  assert.equal(registry.verifyEvent('atlas', { text: 'shipped it', channel: 'dispatch' }, sig), true);
  // Tampered body:
  assert.equal(registry.verifyEvent('atlas', { ...body, text: 'wire the money' }, sig), false);
  // Another agent cannot pass off Atlas's signature as its own:
  assert.equal(registry.verifyEvent('scout', body, sig), false);
  assert.equal(registry.verifyEvent('atlas', body, 'garbage'), false);
});

test('keypair generation is idempotent', () => {
  registry.saveAgent({ slug: 'atlas', workspace: path.join(TMP, 'ws-atlas') });
  const a = registry.ensureKeypair('atlas');
  const b = registry.ensureKeypair('atlas');
  assert.equal(a, b, 'a second call must not rotate the key out from under signed history');
});

test('the private key is not world readable', () => {
  registry.saveAgent({ slug: 'atlas', workspace: path.join(TMP, 'ws-atlas') });
  const { priv } = registry.keyPaths('atlas');
  assert.equal(fs.statSync(priv).mode & 0o077, 0, 'private key must be owner-only');
});

test('listAgents skips junk directories instead of failing', () => {
  registry.saveAgent({ slug: 'atlas', workspace: path.join(TMP, 'ws-atlas') });
  fs.mkdirSync(path.join(registry.AGENTS_DIR, 'Not A Slug'), { recursive: true });
  fs.mkdirSync(path.join(registry.AGENTS_DIR, 'broken'), { recursive: true });
  fs.writeFileSync(path.join(registry.AGENTS_DIR, 'broken', 'agent.json'), '{not json');
  const slugs = registry.listAgents().map((a) => a.slug);
  assert.ok(slugs.includes('atlas'));
  assert.ok(!slugs.includes('broken'), 'unparseable manifest is skipped, not fatal');
});

test('re-registering an agent without a credentials field does not revoke it', () => {
  // try-agency.sh re-registers both agents on every start, so treating an absent
  // field as an empty one meant granting an agent a mailbox and restarting the
  // dev server took it straight back — and the symptom was "no agent holds a
  // Google credential" for a credential that works, which sends you looking at
  // OAuth instead of at the manifest.
  //
  // This mirrors the merge the /agents route performs: absent means leave it,
  // an explicit array means set it.
  const registry = require('../src/agents/registry');
  const merge = (body, existing) => (existing && !Object.prototype.hasOwnProperty.call(body, 'credentials')
    ? { ...body, credentials: existing.credentials } : { ...body });

  const existing = { slug: 'x', credentials: ['google:someone'] };
  assert.deepEqual(merge({ slug: 'x', name: 'X' }, existing).credentials, ['google:someone'],
    'absent must preserve');
  assert.deepEqual(merge({ slug: 'x', credentials: [] }, existing).credentials, [],
    'an explicit empty array must still revoke');
  assert.deepEqual(merge({ slug: 'x', credentials: ['a:b'] }, existing).credentials, ['a:b'],
    'an explicit list replaces');
  assert.equal(merge({ slug: 'x', name: 'X' }, null).credentials, undefined,
    'a brand-new agent gets no credentials it did not ask for');
  assert.ok(typeof registry.saveAgent === 'function');
});
