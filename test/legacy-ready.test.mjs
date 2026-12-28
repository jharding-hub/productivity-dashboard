// Tests src/legacyReady.js: a landing-page Sign In / Sign Up click made before
// legacy.js has loaded must still open the panel (Sentry, 2026-12-23:
// "window.showSigninPanel is not a function").
// Run: npm run test:legacy-ready
//
// The fake page below copies the order of the real one: legacy.js registers
// its auth listener as it loads, and that listener closes the panel (hideApp)
// when Firebase first reports that nobody is signed in.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/legacyReady.js', import.meta.url), 'utf8');
const tick = () => new Promise(r => setTimeout(r, 20));
let copy = 0;

async function setup({ user = null } = {}) {
  // A data: URL loads the file as a module; the comment makes each copy fresh.
  const mod = await import('data:text/javascript,' + encodeURIComponent(`${source}\n// ${copy++}`));
  const page = { open: false, opens: 0, listeners: 0 };
  const auth = {
    onAuthStateChanged(cb) {
      page.listeners++;
      let live = true;
      setTimeout(() => live && cb(user), 5);
      return () => { live = false; page.listeners--; };
    },
  };
  globalThis.window = { firebase: { auth: () => auth } };
  const loadLegacy = () => {
    window.showSigninPanel = () => { page.open = true; page.opens++; };
    auth.onAuthStateChanged(u => { if (!u) page.open = false; });
    mod.markLegacyLoaded();
  };
  return { ...mod, page, loadLegacy };
}

test('a click before legacy.js loads opens the panel, and it stays open', async () => {
  const { callLegacy, loadLegacy, page } = await setup();
  assert.doesNotThrow(() => callLegacy('showSigninPanel'));
  assert.equal(page.open, false);
  loadLegacy();
  await tick();
  assert.equal(page.open, true);
  assert.equal(page.listeners, 1, 'only the legacy.js auth listener is left');
});

test('a click after legacy.js loads opens the panel at once', async () => {
  const { callLegacy, loadLegacy, page } = await setup();
  loadLegacy();
  await tick();
  callLegacy('showSigninPanel');
  assert.equal(page.open, true);
  assert.equal(page.opens, 1);
});

test('an early click does not open the panel when already signed in', async () => {
  const { callLegacy, loadLegacy, page } = await setup({ user: { uid: 'test' } });
  callLegacy('showSigninPanel');
  loadLegacy();
  await tick();
  assert.equal(page.opens, 0);
});

test('an early click is logged, not thrown, when legacy.js fails to load', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const { callLegacy, markLegacyFailed, page } = await setup();
  callLegacy('showSigninPanel');
  markLegacyFailed(new Error('no file'));
  await tick();
  assert.equal(page.opens, 0);
  assert.equal(logged.mock.callCount(), 1);
});

test('the landing page never calls the two panels directly', () => {
  const jsx = readFileSync(new URL('../src/components/LandingLogin.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(jsx, /window\.showSign(in|up)Panel/);
});
