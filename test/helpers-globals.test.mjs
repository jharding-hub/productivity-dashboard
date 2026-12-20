// Locks in the globals the helper scripts hand to legacy.js.
// Run: npm run test:helpers
//
// WHY THIS EXISTS (docs/plans/vite-bundling.md, Step 1): the 9 helper scripts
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

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const indexHtml = readFileSync(join(root, 'index.html'), 'utf8');

// The 9 helpers, in page order. config.js is not a helper; Firebase is a CDN
// script; /src/ and /assets/ are Vite files.
function helperPaths(html) {
  const out = [];
  for (const m of html.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)) {
    const p = m[1];
    if (/^https?:/.test(p)) continue;
    if (p.startsWith('/src/') || p.startsWith('/assets/')) continue;
    if (p === '/config.js') continue;
    out.push(p);
  }
  return out;
}

const HELPERS = helperPaths(indexHtml);

// Fresh window, helpers loaded in order. Returns the jsdom window.
function loadHelpers() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  for (const p of HELPERS) {
    dom.window.eval(readFileSync(join(root, 'public', p), 'utf8'));
  }
  return dom.window;
}

// Globals legacy.js relies on, by the file that defines them.
const EXPECTED = {
  '/argon2.min.js': { window: ['hashwasm'] },
  '/journal-crypto.js': { window: ['JournalCrypto'] },
  '/quick-add-parser.js': { window: ['parseQuickAdd'] },
  '/recurrence-engine.js': { window: ['_nextRecurrenceDate', '_nextOccurrenceOnOrAfter', '_missedRepeatCopy'] },
  '/sync-merge.js': { bare: ['reconcileSync', 'mergeById', 'mergeTombstones', 'SYNC_VERSION'] },
  '/date-utils.js': { bare: ['todayStr', 'fmtDate', 'setDayAnchorMinutes'] },
  '/day-progress.js': { bare: ['bannerWindow', 'bannerPhase'] },
  '/csv-export.js': { bare: ['downloadCSV'] },
  '/inline-edit.js': { bare: ['makeEditable', 'makeDateClickable', 'refreshEditables'] },
};

test('index.html lists exactly the 9 helpers, in the expected order', () => {
  assert.deepEqual(HELPERS, [
    '/argon2.min.js', '/journal-crypto.js', '/quick-add-parser.js',
    '/recurrence-engine.js', '/sync-merge.js', '/date-utils.js',
    '/day-progress.js', '/csv-export.js', '/inline-edit.js',
  ]);
});

test('every helper hands legacy.js the names it relies on', () => {
  const w = loadHelpers();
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

test('every name in EXPECTED belongs to a helper that index.html loads', () => {
  assert.deepEqual(Object.keys(EXPECTED).sort(), [...HELPERS].sort());
});

test('_dateEditActive is a live bare global (legacy.js reads it directly)', () => {
  const w = loadHelpers();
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

test('a later script can also WRITE _dateEditActive and the helper sees it', () => {
  const w = loadHelpers();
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
