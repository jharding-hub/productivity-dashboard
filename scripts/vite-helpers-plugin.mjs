// Joins the 10 helper scripts into one hashed file at build time.
// docs/plans/vite-bundling.md, Step 2 (option B1).
//
// index.html wraps the 10 helper <script> tags in
//   <!-- helpers:start --> ... <!-- helpers:end -->
// In `vite build` only, this plugin reads those files from public/ in that
// order, joins them into ONE classic script (so they still share one global
// scope and legacy.js still sees every bare name, including the mutable
// _dateEditActive), emits it as assets/helpers-<hash>.js, and swaps the 10 tags
// in the BUILT index.html for one tag. The source index.html, `vite dev`, the
// node tests and public/sw.js are unchanged. The 10 source files are still
// copied to dist/ as before (old tabs and dev still load them by name).
//
// Step 6 (same plugin): public/legacy.js is also emitted as
// assets/legacy-<hash>.js, and the BUILT index.html gets
//   <meta name="centerpost-legacy-src" content="/assets/legacy-<hash>.js">
// src/App.jsx reads that tag to load legacy.js, and falls back to /legacy.js
// when it is missing (`vite dev`). A hashed name that the network-first HTML
// points at means a fresh page can no longer run an old legacy.js (the
// cc0eee5 kind of version mix). public/legacy.js stays where it is, so
// `npm run map` and docs/legacy-map.md are unchanged, and dist/legacy.js is
// still copied for old open tabs that ask for /legacy.js by name.
// A <meta> tag, not an inline script, so it keeps working even if
// 'unsafe-inline' is ever dropped from script-src.
//
// package.json's build script minifies both emitted files afterwards, the
// same way it minifies dist/legacy.js.

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export const START = '<!-- helpers:start -->';
export const END = '<!-- helpers:end -->';
export const LEGACY_META = 'centerpost-legacy-src';

// assets/<prefix>-<first 8 hex of sha256(source)>.js
export function hashedName(prefix, source) {
  return `assets/${prefix}-${createHash('sha256').update(source).digest('hex').slice(0, 8)}.js`;
}

// The built page: one <meta> naming the hashed legacy.js, just before </head>.
export function addLegacyMeta(html, src) {
  if (html.includes(`name="${LEGACY_META}"`)) throw new Error('helpers plugin: legacy meta tag is already in index.html');
  const i = html.indexOf('</head>');
  if (i < 0) throw new Error('helpers plugin: no </head> in index.html');
  return `${html.slice(0, i)}<meta name="${LEGACY_META}" content="${src}">\n${html.slice(i)}`;
}

const TAG = /<script\b[^>]*?\ssrc\s*=\s*["']([^"']+)["'][^>]*>\s*<\/script>/gi;

// The marked region of the page: its start/end offsets and the helper paths
// in it, in page order. Throws (failing the build) if the markers are missing,
// repeated, or the region holds anything but same-origin <script src> tags.
export function helperRegion(html) {
  const s = html.indexOf(START);
  const e = html.indexOf(END);
  if (s < 0 || e < 0 || e < s) throw new Error(`helpers plugin: ${START} / ${END} not found in index.html`);
  if (html.indexOf(START, s + 1) >= 0 || html.indexOf(END, e + 1) >= 0) {
    throw new Error('helpers plugin: helper markers appear more than once in index.html');
  }
  const inner = html.slice(s + START.length, e);
  const paths = [...inner.matchAll(TAG)].map((m) => m[1]);
  const leftover = inner.replace(TAG, '').trim();
  if (leftover) throw new Error(`helpers plugin: unexpected content between the helper markers: ${leftover.slice(0, 80)}`);
  if (!paths.length) throw new Error('helpers plugin: no <script src> tags between the helper markers');
  for (const p of paths) {
    if (!p.startsWith('/') || p.startsWith('//')) throw new Error(`helpers plugin: ${p} is not a same-origin path`);
  }
  return { start: s, end: e + END.length, paths };
}

// One classic script, files in the given order. Each file ends with a newline
// and a lone `;`, so a file that ends in a line comment or without a semicolon
// cannot run into the next one.
export function joinHelpers(paths, readFile) {
  return paths.map((p) => `// ---- ${p} ----\n${readFile(p)}\n;\n`).join('');
}

// The built page: the whole marked region becomes one deferred tag.
export function replaceHelperTags(html, src) {
  const { start, end } = helperRegion(html);
  return `${html.slice(0, start)}<script src="${src}" defer></script>${html.slice(end)}`;
}

export default function helpersPlugin() {
  let root;
  let publicDir;
  let base;
  let joined = null; // { paths, source, fileName }
  let legacyFile = null; // assets/legacy-<hash>.js

  return {
    name: 'centerpost-helpers-join',
    apply: 'build',

    configResolved(config) {
      root = config.root;
      publicDir = config.publicDir;
      base = config.base;
    },

    buildStart() {
      const html = readFileSync(join(root, 'index.html'), 'utf8');
      const { paths } = helperRegion(html);
      const source = joinHelpers(paths, (p) => readFileSync(join(publicDir, p), 'utf8'));
      const fileName = hashedName('helpers', source);
      this.emitFile({ type: 'asset', fileName, source });
      joined = { paths, source, fileName };

      const legacySource = readFileSync(join(publicDir, 'legacy.js'), 'utf8');
      legacyFile = hashedName('legacy', legacySource);
      this.emitFile({ type: 'asset', fileName: legacyFile, source: legacySource });
    },

    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (!html.includes(START)) return html;
        if (!joined) throw new Error('helpers plugin: index.html was transformed before the helpers were joined');
        // The page must still name the same files, in the same order, that were joined.
        const { paths } = helperRegion(html);
        if (paths.join('\n') !== joined.paths.join('\n')) {
          throw new Error(`helpers plugin: ${ctx.filename} helper tags changed during the build`);
        }
        return addLegacyMeta(replaceHelperTags(html, `${base}${joined.fileName}`), `${base}${legacyFile}`);
      },
    },
  };
}
