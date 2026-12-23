// Keeps every page on ONE Firebase version.
// Run: npm run test:firebase-version
//
// WHY THIS EXISTS (docs/plans/vite-bundling.md, Step 4): the app page
// (index.html) bundles Firebase from npm, while kids.html, ops.html and
// panels.html still load it from Google's CDN. They all share one stored
// sign-in on the same origin, and the plan's answer to question 3 is that the
// CDN version must equal the exact npm version. A routine `npm update` would
// otherwise move the app alone, silently.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
const CDN = /https:\/\/www\.gstatic\.com\/firebasejs\/([^/]+)\//g;

const pinned = pkg.dependencies && pkg.dependencies.firebase;

test('firebase is pinned to one exact version in package.json dependencies', () => {
  assert.ok(pinned, 'firebase must be in "dependencies" (it ships inside the app)');
  assert.match(pinned, /^\d+\.\d+\.\d+$/, `pin an exact version, not a range (got "${pinned}")`);
  assert.equal(pkg.devDependencies && pkg.devDependencies.firebase, undefined, 'not listed twice');
});

test('the lock file and node_modules hold that same version', () => {
  assert.equal(lock.packages['node_modules/firebase'].version, pinned);
  assert.equal(JSON.parse(read('node_modules/firebase/package.json')).version, pinned);
});

test('the app page loads no Firebase from the CDN', () => {
  assert.deepEqual([...read('index.html').matchAll(CDN)].map((m) => m[0]), []);
  assert.ok(!read('index.html').includes('preconnect" href="https://www.gstatic.com'), 'gstatic preconnect removed');
});

test('main.jsx imports firebase-global.js first, and it sets window.firebase', () => {
  const firstImport = read('src/main.jsx').match(/^import\s+[^;]+;/m);
  assert.ok(firstImport, 'main.jsx has an import');
  assert.match(firstImport[0], /['"]\.\/firebase-global\.js['"]/);
  const g = read('src/firebase-global.js');
  for (const mod of ['firebase/compat/app', 'firebase/compat/auth', 'firebase/compat/firestore']) {
    assert.ok(g.includes(`'${mod}'`), `firebase-global.js imports ${mod}`);
  }
  assert.match(g, /window\.firebase\s*=\s*firebase/);
});

test('every Firebase CDN address in public/ uses the npm version', () => {
  const files = readdirSync(join(root, 'public'))
    .filter((f) => f.endsWith('.html') || f === 'sw.js')
    .map((f) => `public/${f}`);
  const found = [];
  for (const f of files) {
    for (const m of read(f).matchAll(CDN)) found.push(`${f}: ${m[1]}`);
  }
  assert.ok(found.length > 0, 'expected kids/ops/panels and sw.js to still use the CDN');
  const wrong = found.filter((s) => !s.endsWith(`: ${pinned}`));
  assert.deepEqual(wrong, [], `CDN version must be ${pinned}`);
});
