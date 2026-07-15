#!/usr/bin/env node
'use strict';

/**
 * Opt-in: register Claude Code HTTP hooks so the Organizer gets precise
 * per-session status (working / needs-you / ready) instead of the output heuristic.
 *
 *   node install-hooks.js            # install
 *   node install-hooks.js --uninstall
 *
 * Hooks are added to ~/.claude/settings.json. They POST to the local Organizer.
 * Each hook tags itself with the per-process env var CCO_TILE_ID (set only by
 * the Organizer), so your normal `claude` sessions are unaffected: their POSTs
 * carry no tile id and are ignored, and if the Organizer isn't running the POST
 * is a harmless non-blocking connection error.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = Number(process.env.CCO_PORT || 4317);
const URL = `http://127.0.0.1:${PORT}/hook?src=cco`;
const SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');
const EVENTS = [
  'SessionStart', 'SessionEnd', 'UserPromptSubmit',
  'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
  'Stop', 'StopFailure', 'Notification', 'PermissionRequest',
  'SubagentStart', 'SubagentStop',
];

const isOurHook = (h) => h && h.type === 'http' && typeof h.url === 'string' && h.url.includes('src=cco');

function load() {
  try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); }
  catch (_) { return {}; }
}

function stripOurs(hooksObj) {
  for (const ev of Object.keys(hooksObj || {})) {
    if (!Array.isArray(hooksObj[ev])) continue;
    hooksObj[ev] = hooksObj[ev]
      .map((group) => ({ ...group, hooks: (group.hooks || []).filter((h) => !isOurHook(h)) }))
      .filter((group) => (group.hooks || []).length > 0);
    if (hooksObj[ev].length === 0) delete hooksObj[ev];
  }
}

function main() {
  const uninstall = process.argv.includes('--uninstall');
  const settings = load();
  settings.hooks = settings.hooks || {};

  // Always remove any prior version of our hooks first (idempotent).
  stripOurs(settings.hooks);

  if (!uninstall) {
    const handler = { type: 'http', url: URL, headers: { 'X-CCO-Tile': '$CCO_TILE_ID' }, allowedEnvVars: ['CCO_TILE_ID'] };
    for (const ev of EVENTS) {
      settings.hooks[ev] = settings.hooks[ev] || [];
      settings.hooks[ev].push({ matcher: '*', hooks: [handler] });
    }
  }

  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
  if (fs.existsSync(SETTINGS)) {
    const backup = SETTINGS + '.cco-backup';
    if (!fs.existsSync(backup)) fs.copyFileSync(SETTINGS, backup);
  }
  fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2) + '\n');

  console.log(uninstall
    ? `Removed Organizer hooks from ${SETTINGS}`
    : `Installed Organizer hooks (${EVENTS.length} events) into ${SETTINGS}\nStatus will now be hook-driven for sessions launched by the Organizer.`);
}

main();
