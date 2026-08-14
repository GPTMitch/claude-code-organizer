#!/usr/bin/env node
'use strict';
// Connect a Gmail account to the agency vault.
//
//   node connect-gmail.js                      # uses ~/.milo/google-client.json
//   node connect-gmail.js --check              # what's connected right now
//
// One human step, once: you click Allow. After that the refresh token lives in
// the Keychain and agents reach it by handle, so an unattended run at 3am works
// without you.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const oauth = require('./src/vault/google-oauth');
const keychain = require('./src/vault/keychain');

const CLIENT_FILE = process.env.MILO_GOOGLE_CLIENT
  || path.join(process.env.MILO_HOME || path.join(os.homedir(), '.milo'), 'google-client.json');

const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const say = (s = '') => console.log(s);

function loadClient() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(CLIENT_FILE, 'utf8')); } catch (_) { return null; }
  // Google's console downloads the credential wrapped in `installed` or `web`.
  // Accept the file exactly as downloaded — asking someone to unwrap JSON by
  // hand is a step that gets done wrong.
  const c = raw.installed || raw.web || raw;
  if (!c.client_id) return null;
  return { clientId: c.client_id, clientSecret: c.client_secret || '', kind: raw.installed ? 'desktop' : raw.web ? 'web' : 'raw' };
}

function setupHelp() {
  say();
  say(bold('No Google OAuth client yet.') + ' This is the one-time setup.');
  say();
  say('1. Open ' + bold('https://console.cloud.google.com/auth/clients'));
  say('   (sign in as the account that owns the project — owner@personal.example)');
  say('2. ' + bold('Create client') + ' → Application type: ' + bold('Desktop app') + ' → name it "Milo Agency"');
  say('   ' + dim('Desktop is the right type: it allows a 127.0.0.1 callback, so nothing'));
  say('   ' + dim('public is involved and no redirect URL has to be registered.'));
  say('3. Enable Gmail: ' + bold('https://console.cloud.google.com/apis/library/gmail.googleapis.com') + ' → Enable');
  say('4. On the OAuth consent screen, add ' + bold('agent@agent.example') + ' as a Test user');
  say('   ' + dim('While the app is in Testing, only listed accounts can grant access —'));
  say('   ' + dim('consent fails with "access_denied" otherwise, which reads like a bug.'));
  say('5. Download the JSON and save it to:');
  say('   ' + bold(CLIENT_FILE));
  say();
  say('Then run this again.');
  say();
}

async function check() {
  const handles = keychain.list().filter((h) => h.startsWith('google:'));
  if (!handles.length) return say('  nothing connected yet');
  const client = loadClient();
  for (const h of handles) {
    if (!client) { say(`  ${h}  ${dim('(stored; no client file to verify it against)')}`); continue; }
    try {
      await oauth.accessTokenFor(h, client);
      say(`  ${h}  ${bold('working')}`);
    } catch (err) {
      say(`  ${h}  ${bold('BROKEN')} — ${err.message}`);
    }
  }
}

async function main() {
  if (process.argv.includes('--check')) {
    say(bold('Connected Google accounts'));
    return check();
  }

  const client = loadClient();
  if (!client) { setupHelp(); process.exit(1); }
  if (client.kind === 'web') {
    say(dim('note: this is a Web-type client. It will only work if the exact'));
    say(dim('127.0.0.1 callback below is registered on it. A Desktop client avoids that.'));
  }

  const hint = process.argv.find((a) => a.includes('@')) || 'agent@agent.example';
  const flow = await oauth.startFlow({ ...client, loginHint: hint });

  say();
  say(bold(`Opening Google so you can connect ${hint}.`));
  say(dim('Sign in as that account and click Allow. Nothing is stored until you do.'));
  say(dim(`Waiting on ${flow.redirect} — this window is listening.`));
  say();

  // Always print the URL, not only when opening fails. The consent screen has to
  // be completed in whichever window is actually signed in as that account, and
  // "a tab opened somewhere" is not something you can act on if it landed in the
  // wrong profile or behind another window.
  say(dim('If the window that opened is not signed in as that account, use this URL instead:'));
  say(flow.url);
  say();
  execFile('/usr/bin/open', [flow.url], (err) => {
    if (err) say('Could not open a browser — use the URL above.');
  });

  try {
    const tokens = await flow.done;
    const handle = await oauth.save(tokens.email || hint, tokens.refreshToken);
    say(bold('Connected.') + ` ${tokens.email || hint} is saved as ${bold(handle)}.`);
    say(dim(`scopes: ${tokens.scope}`));
    say();
    say('Grant it to an agent by adding the handle to its manifest:');
    say(dim(`  "credentials": ["${handle}"]`));
    say('The agent never sees the token — it names the handle, and the broker');
    say('runs reads immediately and stops writes for your approval.');
  } catch (err) {
    say(bold('Not connected.') + ' ' + err.message);
    process.exit(1);
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
