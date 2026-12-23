// Locks in how the built page names legacy.js.
// Run: npm run test:legacy-hash
//
// WHY THIS EXISTS (docs/plans/vite-bundling.md, Step 6): legacy.js was the
// last unhashed app script, fetched on its own, so a fresh page could still
// run an old copy (the cc0eee5 kind of version mix). The build now emits it as
// assets/legacy-<hash>.js and writes that name into a <meta> tag in the built
// index.html; src/App.jsx loads whatever the tag names, and falls back to
// /legacy.js in `vite dev`, where there is no tag.
//
// This test never reads public/legacy.js itself: the plugin's functions are
// pure and are checked with stand-in source text.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { hashedName, addLegacyMeta, replaceHelperTags, LEGACY_META } from '../scripts/vite-helpers-plugin.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('hashedName: assets/<prefix>-<8 hex>.js, stable for the same text', () => {
  const a = hashedName('legacy', 'var x = 1;');
  assert.match(a, /^assets\/legacy-[0-9a-f]{8}\.js$/);
  assert.equal(hashedName('legacy', 'var x = 1;'), a);
});

test('hashedName: any change to legacy.js gives a new file name', () => {
  assert.notEqual(hashedName('legacy', 'var x = 1;'), hashedName('legacy', 'var x = 2;'));
});

test('addLegacyMeta: one tag, inside <head>, naming the file', () => {
  const out = addLegacyMeta('<html><head><title>t</title></head><body></body></html>', '/assets/legacy-abc12345.js');
  const tags = out.match(new RegExp(`<meta name="${LEGACY_META}" content="([^"]+)">`, 'g')) || [];
  assert.equal(tags.length, 1);
  assert.match(tags[0], /content="\/assets\/legacy-abc12345\.js"/);
  assert.ok(out.indexOf(tags[0]) < out.indexOf('</head>'), 'meta is inside <head>');
});

test('addLegacyMeta: refuses a page that already has the tag, or has no </head>', () => {
  const once = addLegacyMeta('<head></head>', '/assets/legacy-abc12345.js');
  assert.throws(() => addLegacyMeta(once, '/assets/legacy-abc12345.js'), /already/);
  assert.throws(() => addLegacyMeta('<body></body>', '/x.js'), /<\/head>/);
});

test('the real index.html, as built: helpers tag plus the legacy meta tag', () => {
  const built = addLegacyMeta(replaceHelperTags(read('index.html'), '/assets/helpers-abc12345.js'), '/assets/legacy-def67890.js');
  assert.match(built, new RegExp(`<meta name="${LEGACY_META}" content="/assets/legacy-def67890\\.js">`));
  assert.ok(!/<script[^>]+src="\/legacy\.js"/.test(built), 'the page never names /legacy.js directly');
});

test('App.jsx reads the same meta name and keeps the /legacy.js fallback', () => {
  const app = read('src/App.jsx');
  assert.ok(app.includes(`meta[name="${LEGACY_META}"]`), `App.jsx looks up meta[name="${LEGACY_META}"]`);
  assert.match(app, /script\.src\s*=\s*\(legacyMeta && legacyMeta\.content\)\s*\|\|\s*'\/legacy\.js'/);
});

test('the build minifies the hashed legacy file', () => {
  const build = JSON.parse(read('package.json')).scripts.build;
  assert.match(build, /esbuild dist\/assets\/legacy-\*\.js --minify/);
});
