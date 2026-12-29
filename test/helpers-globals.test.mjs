// Locks in the globals the helper scripts hand to legacy.js.
// Run: npm run test:helpers
//
// WHY THIS EXISTS (docs/plans/vite-bundling.md, Step 1): the 10 helper scripts
// in index.html are classic scripts that share one global scope, and legacy.js
// calls their functions and reads their variables by bare name (for example
// _dateEditActive, 8 uses). Step 2 joins them into one built file; this test
// proves the joined file still hands legacy.js the same names.
//
// How it works: read the helper <script> tags out of index.html (so the order
// is always the page's order), load each into one jsdom window as a classic
// script (indirect eval at global scope, same scoping as a <script> tag), then
// check the names. No app code changes. Nothing here touches Firebase.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JSDOM } from 'jsdom';
import { helperRegion, joinHelpers, replaceHelperTags } from '../scripts/vite-helpers-plugin.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const indexHtml = readFileSync(join(root, 'index.html'), 'utf8');
const readHelper = (p) => readFileSync(join(root, 'public', p), 'utf8');

// The 10 helpers, in page order. config.js is not a helper; Firebase is a CDN
// script; /src/ and /assets/ are Vite files.
function helperPaths(html) {
  const out = [];
  for (const m of html.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)) {
    const p = m[1];
    if (/^https?:/.test(p)) continue;
    if (p.startsWith('/src/') || p.startsWith('/assets/')) continue;
    if (p === '/config.js' || p === '/boot-guard.js') continue;
    out.push(p);
  }
  return out;
}

const HELPERS = helperPaths(indexHtml);

// Fresh window, helpers loaded in order. Returns the jsdom window.
//   'separate': one classic script per file, as `vite dev` loads them.
//   'joined':   the single file the Step 2 build plugin emits.
function loadHelpers(mode = 'separate') {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  if (mode === 'joined') {
    dom.window.eval(joinHelpers(helperRegion(indexHtml).paths, readHelper));
  } else {
    for (const p of HELPERS) dom.window.eval(readHelper(p));
  }
  return dom.window;
}
const MODES = ['separate', 'joined'];

// Globals legacy.js relies on, by the file that defines them.
const EXPECTED = {
  '/argon2.min.js': { window: ['hashwasm'] },
  '/journal-crypto.js': { window: ['JournalCrypto'] },
  '/quick-add-parser.js': { window: ['parseQuickAdd'] },
  '/recurrence-engine.js': { window: ['_nextRecurrenceDate', '_nextOccurrenceOnOrAfter', '_missedRepeatCopy'] },
  '/sync-merge.js': { bare: ['reconcileSync', 'mergeById', 'mergeTombstones', 'SYNC_VERSION'] },
  '/workout-status.js': { window: ['workoutRange', 'workoutStatus'] },
  '/date-utils.js': { bare: ['todayStr', 'fmtDate', 'setDayAnchorMinutes'], window: ['_anchoredNow'] },
  '/day-progress.js': { bare: ['bannerWindow', 'bannerPhase'] },
  '/csv-export.js': { bare: ['downloadCSV'] },
  '/inline-edit.js': { bare: ['makeEditable', 'makeDateClickable', 'refreshEditables'], window: ['_registerPanelRenderers'] },
};

test('index.html lists exactly the 10 helpers, in the expected order', () => {
  assert.deepEqual(HELPERS, [
    '/argon2.min.js', '/journal-crypto.js', '/quick-add-parser.js',
    '/recurrence-engine.js', '/sync-merge.js', '/workout-status.js', '/date-utils.js',
    '/day-progress.js', '/csv-export.js', '/inline-edit.js',
  ]);
});

for (const mode of MODES) {
test(`[${mode}] every helper hands legacy.js the names it relies on`, () => {
  const w = loadHelpers(mode);
  const missing = [];
  for (const [file, spec] of Object.entries(EXPECTED)) {
    for (const name of spec.window || []) {
      if (w[name] === undefined) missing.push(`${file}: window.${name}`);
    }
    for (const name of spec.bare || []) {
      // Bare lookup from a LATER script, the way legacy.js reads it.
      if (w.eval(`typeof ${name}`) === 'undefined') missing.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual(missing, [], `Missing globals: ${missing.join(', ')}`);
});

test(`[${mode}] _dateEditActive is a live bare global (legacy.js reads it directly)`, () => {
  const w = loadHelpers(mode);
  const doc = w.document;

  // Before any edit: readable, and null.
  assert.equal(w.eval('_dateEditActive'), null);

  const el = doc.createElement('span');
  doc.body.appendChild(el);
  let saved = null;
  w.eval('makeDateClickable')(el, '2026-01-01', (v) => { saved = v; });

  // Start the edit. A later script must see the element, not a stale copy.
  el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(w.eval('_dateEditActive'), el, 'later script sees the element being edited');

  // Commit. A later script must see it cleared again.
  const inp = el.querySelector('input.date-edit-input');
  assert.ok(inp, 'date input was created');
  inp.dispatchEvent(new w.FocusEvent('blur'));
  assert.equal(saved, '2026-01-01');
  assert.equal(w.eval('_dateEditActive'), null, 'later script sees it cleared after commit');
});

test(`[${mode}] a later script can also WRITE _dateEditActive and the helper sees it`, () => {
  const w = loadHelpers(mode);
  const c = w.document.createElement('div');
  c.id = 'panelX';
  const child = w.document.createElement('span');
  c.appendChild(child);
  w.document.body.appendChild(c);

  assert.equal(w.eval('_isEditingInPanel')('panelX'), false);
  w.eval('_dateEditActive = document.querySelector("#panelX span")');
  assert.equal(w.eval('_isEditingInPanel')('panelX'), true, 'helper reads the value a later script wrote');
  w.eval('_dateEditActive = null');
  assert.equal(w.eval('_isEditingInPanel')('panelX'), false);
});
}

test('every name in EXPECTED belongs to a helper that index.html loads', () => {
  assert.deepEqual(Object.keys(EXPECTED).sort(), [...HELPERS].sort());
});

// ---- Step 2: the build-time join (scripts/vite-helpers-plugin.mjs) ----

test('the helper markers wrap exactly the 10 helpers, in page order', () => {
  assert.deepEqual(helperRegion(indexHtml).paths, HELPERS);
});

test('the joined file holds every helper once, in page order', () => {
  const joined = joinHelpers(HELPERS, (p) => `/*FILE ${p}*/`);
  const seen = [...joined.matchAll(/\/\*FILE ([^*]+)\*\//g)].map((m) => m[1]);
  assert.deepEqual(seen, HELPERS);
});

test('joined and separate loading leave the same globals behind', () => {
  // A joined file hoists function declarations across all 10 files, so a name
  // declared in two helpers would resolve differently. Compare every global.
  const baseline = new Set(Object.getOwnPropertyNames(new JSDOM('', { runScripts: 'outside-only' }).window));
  const snapshot = (w) => {
    const out = {};
    for (const k of Object.getOwnPropertyNames(w)) {
      if (baseline.has(k)) continue;
      const v = w[k];
      out[k] = typeof v === 'function' ? `fn:${v.toString()}` : typeof v;
    }
    return out;
  };
  assert.deepEqual(snapshot(loadHelpers('joined')), snapshot(loadHelpers('separate')));
});

test('the built page swaps the 10 tags for one helpers tag, in the same place', () => {
  const built = replaceHelperTags(indexHtml, '/assets/helpers-abc12345.js');
  const srcs = [...built.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
  for (const p of HELPERS) assert.ok(!srcs.includes(p), `${p} tag is gone`);
  assert.equal(srcs.filter((s) => s.startsWith('/assets/helpers-')).length, 1);
  // Order kept: config.js, then helpers, then the React entry (which imports
  // Firebase first since Step 4; there are no Firebase CDN tags any more).
  const i = srcs.indexOf('/assets/helpers-abc12345.js');
  assert.equal(srcs[i - 1], '/config.js');
  assert.equal(srcs[i + 1], '/src/main.jsx');
  assert.ok(!built.includes('helpers:start') && !built.includes('helpers:end'));
  assert.match(built, /<script src="\/assets\/helpers-abc12345\.js" defer><\/script>/);
});
