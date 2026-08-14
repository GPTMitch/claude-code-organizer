'use strict';
// ---------------------------------------------------------------------------
// Chrome per agent, driven over the DevTools Protocol.
// ---------------------------------------------------------------------------
//
// This is the piece that unblocks computer use for a HEADLESS agent, which the
// Claude-in-Chrome extension cannot do — it needs an interactive Claude session
// attached to the browser. That requirement is why the recruiting loop has done
// nothing since 2026-07-16.
//
// Two properties make this work instead:
//
//   1. A dedicated --user-data-dir per agent. The instance runs ALONGSIDE
//      Mitchell's own Chrome without touching it, and the profile is where a
//      one-time manual Google login persists. Log in once; every later run —
//      including a 3am cron — is already authenticated.
//   2. CDP dispatches input into the renderer, not through the window server.
//      So unlike AppleScript or synthetic CGEvents, the window does not need
//      focus and the screen may be locked. The Mac still has to be awake and
//      logged in (com.milo.agency-awake already handles that).
//
// The whole driver sits behind a host + port, so moving Chrome to a Linux box
// later is a config change rather than a rewrite.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const CHROME = process.env.MILO_CHROME_BIN
  || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const HOST = process.env.MILO_CDP_HOST || '127.0.0.1';
const BASE_PORT = Number(process.env.MILO_CDP_BASE_PORT || 9333);

/**
 * A stable per-agent debugging port. Derived from the slug so an agent always
 * gets the same port across restarts, and 9222 is deliberately avoided — that
 * is the conventional default a human might already be using.
 */
function portFor(slug) {
  let h = 0;
  for (const ch of String(slug)) h = (h * 31 + ch.charCodeAt(0)) % 400;
  return BASE_PORT + h;
}

const profileDir = (agent) => path.join(agent.dir, 'chrome');

async function httpJson(url, timeoutMs = 2000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

/** Is a Chrome already listening for this agent? */
async function isUp(port) {
  try { await httpJson(`http://${HOST}:${port}/json/version`); return true; }
  catch (_) { return false; }
}

/**
 * Start (or reuse) this agent's Chrome. Idempotent: a second call attaches to
 * the running instance rather than starting a rival one, which matters because
 * two Chromes sharing a --user-data-dir corrupt the profile.
 */
async function ensureChrome(agent, { headless = false } = {}) {
  const port = portFor(agent.slug);
  if (await isUp(port)) return { port, started: false };

  if (!fs.existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}`);
  const dir = profileDir(agent);
  fs.mkdirSync(dir, { recursive: true });

  const args = [
    `--user-data-dir=${dir}`,
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    // Keep this instance out of the way of the human's own Chrome.
    '--disable-features=Translate,MediaRouter',
    'about:blank',
  ];
  if (headless) args.unshift('--headless=new');

  const child = spawn(CHROME, args, { detached: true, stdio: 'ignore' });
  child.unref();

  // Chrome writes the port file before it accepts connections, so poll.
  for (let i = 0; i < 60; i++) {
    if (await isUp(port)) return { port, started: true };
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Chrome for ${agent.slug} did not open a debugging port on ${port} within 15s`);
}

// --- a single page session --------------------------------------------------

class Page {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }

  static async attach(port) {
    const targets = await httpJson(`http://${HOST}:${port}/json/list`);
    let page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!page) {
      await httpJson(`http://${HOST}:${port}/json/new?about:blank`, 5000);
      page = (await httpJson(`http://${HOST}:${port}/json/list`))
        .find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    }
    if (!page) throw new Error('no attachable page target');

    const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const p = new Page(ws);
    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch (_) { return; }
      const waiter = p.pending.get(msg.id);
      if (!waiter) return;
      p.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || 'CDP error'));
      else waiter.resolve(msg.result);
    });
    return p;
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluate JS in the page and return the value. */
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'page script threw');
    return r.result.value;
  }

  close() { try { this.ws.close(); } catch (_) {} }
}

// --- what agents actually do ------------------------------------------------

// Tags every interactive element with a stable ref and reports it. This is the
// agent's map of the page: a screenshot alone gives a model pixels it must
// guess coordinates from, whereas refs let it act on a named thing.
const SNAPSHOT_JS = `(() => {
  const sel = 'a[href],button,input,textarea,select,[role=button],[role=link],[role=textbox],[contenteditable=true]';
  const out = [];
  let n = 0;
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;                       // not rendered
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    const ref = 'e' + (++n);
    el.setAttribute('data-milo-ref', ref);
    const label = (el.getAttribute('aria-label') || el.getAttribute('placeholder')
      || el.getAttribute('name') || el.value || el.innerText || el.getAttribute('title') || '')
      .replace(/\\s+/g, ' ').trim().slice(0, 80);
    out.push({
      ref, tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || '',
      label, disabled: !!el.disabled,
      x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
    });
    if (n >= 200) break;
  }
  return {
    url: location.href,
    title: document.title,
    text: (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 6000),
    elements: out,
  };
})()`;

async function snapshot(page) { return page.eval(SNAPSHOT_JS); }

async function locate(page, ref) {
  const box = await page.eval(`(() => {
    const el = document.querySelector('[data-milo-ref="${String(ref).replace(/"/g, '')}"]');
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  if (!box) throw new Error(`element ${ref} is not on the page — take a fresh snapshot`);
  return box;
}

/**
 * Click with real input events rather than element.click(). Plenty of sites
 * ignore a synthetic click, and the whole point of driving a real browser is
 * that the page cannot tell the difference.
 */
async function click(page, ref) {
  const { x, y } = await locate(page, ref);
  const base = { x, y, button: 'left', clickCount: 1 };
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
  return { clicked: ref, x, y };
}

async function type(page, ref, value, { submit = false } = {}) {
  await click(page, ref);
  await page.eval(`(() => {
    const el = document.querySelector('[data-milo-ref="${String(ref).replace(/"/g, '')}"]');
    if (el) { el.focus(); if ('value' in el) el.value = ''; }
  })()`);
  await page.send('Input.insertText', { text: String(value) });
  // Fire the events frameworks listen for; insertText alone leaves React state stale.
  await page.eval(`(() => {
    const el = document.querySelector('[data-milo-ref="${String(ref).replace(/"/g, '')}"]');
    if (el) { el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); }
  })()`);
  if (submit) {
    for (const type of ['keyDown', 'keyUp']) {
      await page.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    }
  }
  return { typed: ref, submitted: submit };
}

async function navigate(page, url) {
  await page.send('Page.enable');
  await page.send('Page.navigate', { url });
  // Wait for the document to settle rather than a fixed sleep.
  for (let i = 0; i < 60; i++) {
    const state = await page.eval('document.readyState').catch(() => null);
    if (state === 'complete') break;
    await new Promise((r) => setTimeout(r, 250));
  }
  return page.eval('({ url: location.href, title: document.title })');
}

async function screenshot(page) {
  const r = await page.send('Page.captureScreenshot', { format: 'png' });
  return r.data;
}

module.exports = {
  CHROME, HOST, BASE_PORT,
  portFor, profileDir, isUp, ensureChrome,
  Page, snapshot, locate, click, type, navigate, screenshot,
};
