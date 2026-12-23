// Tests public/boot-guard.js: reload ONCE when one of the page's own build
// files fails to load (the mid-deploy blank page, 2026-12-23).
// Run: npm run test:boot-guard
//
// The guard runs in node:vm with a fake window, so reloads and timers can be
// counted without a browser.

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'public', 'boot-guard.js'), 'utf8');
const ORIGIN = 'https://centerpost.app';

function setup({ storage = 'ok', now = 1_000_000 } = {}) {
  const listeners = [];
  const timers = [];
  const store = new Map();
  const state = { reloads: 0, now };
  const sessionStorage = {
    getItem(k) { if (storage === 'throws') throw new Error('blocked'); return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { if (storage === 'throws') throw new Error('blocked'); store.set(k, String(v)); },
  };
  const window = {
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
  };
  const ctx = {
    window,
    location: { href: `${ORIGIN}/`, origin: ORIGIN, reload() { state.reloads++; } },
    sessionStorage,
    setTimeout(fn, ms) { timers.push({ fn, ms }); },
    Date: { now: () => state.now },
    URL,
    Number,
    String,
  };
  vm.runInNewContext(source, ctx);
  const fire = (ev) => listeners.filter((l) => l.type === 'error').forEach((l) => l.fn(ev));
  const runTimers = () => { while (timers.length) timers.shift().fn(); };
  return { state, listeners, timers, fire, runTimers, store, window };
}

const scriptFail = (src, s) => ({ target: { tagName: 'SCRIPT', src } });
const cssFail = (href) => ({ target: { tagName: 'LINK', rel: 'stylesheet', href } });
const htmlAsScript = (s, file) => ({ target: s.window, filename: file, message: "Uncaught SyntaxError: Unexpected token '<'" });

test('listens in the capture phase (load errors do not bubble)', () => {
  const s = setup();
  const l = s.listeners.find((x) => x.type === 'error');
  assert.ok(l, 'an error listener is registered');
  assert.equal(l.capture, true);
});

test('a missing /assets/ module script reloads once, after 2 seconds', () => {
  const s = setup();
  s.fire(scriptFail(`${ORIGIN}/assets/index-1TYbl0Th.js`));
  assert.equal(s.state.reloads, 0, 'not immediately');
  assert.equal(s.timers.length, 1);
  assert.equal(s.timers[0].ms, 2000);
  s.runTimers();
  assert.equal(s.state.reloads, 1);
});

test('a missing /assets/ stylesheet reloads once', () => {
  const s = setup();
  s.fire(cssFail(`${ORIGIN}/assets/index-DvnorQBQ.css`));
  s.runTimers();
  assert.equal(s.state.reloads, 1);
});

test('HTML run as a classic /assets/ script (SyntaxError) reloads once', () => {
  const s = setup();
  s.fire(htmlAsScript(s, `${ORIGIN}/assets/helpers-9e26ea5b.js`));
  s.runTimers();
  assert.equal(s.state.reloads, 1);
});

test('several failures in one load give ONE reload', () => {
  const s = setup();
  s.fire(scriptFail(`${ORIGIN}/assets/index-aaaa.js`));
  s.fire(cssFail(`${ORIGIN}/assets/index-bbbb.css`));
  s.fire(htmlAsScript(s, `${ORIGIN}/assets/legacy-cccc.js`));
  s.runTimers();
  assert.equal(s.state.reloads, 1);
});

test('ignores everything that is not a same-origin /assets/ file', () => {
  const s = setup();
  s.fire(scriptFail('https://cdn.jsdelivr.net/npm/x/assets/a.js'));
  s.fire(scriptFail('https://www.gstatic.com/firebasejs/12.19.0/firebase-app-compat.js'));
  s.fire(cssFail('https://fonts.googleapis.com/css2?family=DM+Sans'));
  s.fire(scriptFail(`${ORIGIN}/config.js`));
  s.fire({ target: { tagName: 'IMG', src: `${ORIGIN}/assets/logo.png` } });
  s.fire({ target: { tagName: 'LINK', rel: 'icon', href: `${ORIGIN}/assets/icon.png` } });
  s.fire({ target: s.window, filename: `${ORIGIN}/assets/index-x.js`, message: 'TypeError: x is undefined' });
  s.fire({ target: s.window, filename: `${ORIGIN}/legacy.js`, message: "SyntaxError: Unexpected token '<'" });
  s.runTimers();
  assert.equal(s.state.reloads, 0);
});

test('no second reload within 60 seconds (no loop)', () => {
  const s = setup();
  s.fire(scriptFail(`${ORIGIN}/assets/index-a.js`));
  s.runTimers();
  assert.equal(s.state.reloads, 1);
  // The page after the reload: same tab, so the same sessionStorage.
  const again = setup({ now: s.state.now + 30_000 });
  for (const [k, v] of s.store) again.store.set(k, v);
  again.fire(scriptFail(`${ORIGIN}/assets/index-a.js`));
  again.runTimers();
  assert.equal(again.state.reloads, 0);
});

test('may reload again once 60 seconds have passed', () => {
  const s = setup();
  s.fire(scriptFail(`${ORIGIN}/assets/index-a.js`));
  s.runTimers();
  const later = setup({ now: s.state.now + 61_000 });
  for (const [k, v] of s.store) later.store.set(k, v);
  later.fire(scriptFail(`${ORIGIN}/assets/index-b.js`));
  later.runTimers();
  assert.equal(later.state.reloads, 1);
});

test('never reloads when sessionStorage is unavailable', () => {
  const s = setup({ storage: 'throws' });
  s.fire(scriptFail(`${ORIGIN}/assets/index-a.js`));
  s.runTimers();
  assert.equal(s.state.reloads, 0);
});

test('index.html loads it first, outside the helpers markers', () => {
  const html = readFileSync(join(root, 'index.html'), 'utf8');
  const srcs = [...html.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
  assert.equal(srcs[0], '/boot-guard.js');
  const region = html.slice(html.indexOf('<!-- helpers:start -->'), html.indexOf('<!-- helpers:end -->'));
  assert.ok(!region.includes('boot-guard'), 'not inside the helpers markers');
});
