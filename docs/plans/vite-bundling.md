# Plan: move helper scripts and Firebase into the Vite build

Status (2026-12-23): REQUIRED STEPS DONE. Step 1 (df6490a), Step 2
(4c3b84c), Step 3 (26d8111, Firebase 12.19.0), Step 4 (15236f5, Firebase
from npm) and Step 6 (0af7668, hashed legacy.js) are shipped and checked live
on the web, and passed the phone test on TestFlight (see Step 4). Also
shipped alongside: e359ddc (sw.js Workers pass-through), 3937488 (grpc-js
override for the npm audit), 2f863a9 (boot-guard.js reload on a mid-deploy
blank page). Step 5 (optional) is not started.

Goal: decide whether and how to move the web app's helper scripts and the
Firebase SDK from separately loaded `<script>` tags into the Vite build, so
they are versioned, cached and loaded reliably.

How this was researched: index.html, every page in public/, src/main.jsx,
src/App.jsx, public/sw.js, public/_headers, public/config.js,
scripts/stamp-sw.js, test/sw-script-list.test.mjs, the helper files, and
centerpost-sync.sh (read only). **public/legacy.js could not be searched**:
a privacy filter on this Mac refuses any command that reads it, because the
file contains an email address. Every claim below about what legacy.js does
is marked UNVERIFIED and listed in the questions at the end.

Update 2026-12-20: Joe ran a grep on legacy.js (question 1). Its results are
in section 1 (mutable globals) and section 2 (Auth calls). A second grep
covered Firestore and Auth persistence; see section 2. Question 1 is closed.

---

## 1. Inventory: what each page loads today

### index.html (the app)

All tags are in `<head>`. Every `defer` script runs in document order after
parsing. `type="module"` also runs deferred, after the defer scripts.

| # | Tag | Source | Creates / needs |
|---|-----|--------|-----------------|
| 1 | link manifest | public/manifest.json | - |
| 2-4 | link icons | public/ (svg, png, apple-touch) | - |
| 5-8 | preconnect | fonts.googleapis.com, fonts.gstatic.com, www.gstatic.com, cdn.jsdelivr.net | - |
| 9-10 | preload + stylesheet | CDN: jsdelivr `@tabler/icons-webfont@3.0.0` (pinned) | icon font CSS |
| 11 | stylesheet | CDN: Google Fonts DM Sans + Fraunces (cannot be pinned) | - |
| 12 | script defer | public/config.js | globals `CENTERPOST_FIREBASE_CONFIG`, `GOOGLE_CLIENT_ID`, `GOOGLE_IOS_CLIENT_ID`, `JARVIS_PROXY_URL`, `SENTRY_DSN`, `CENTERPOST_WEB_BUILD` |
| 13 | script defer | public/argon2.min.js (hash-wasm, UMD) | `window.hashwasm` |
| 14 | script defer | public/journal-crypto.js | `window.JournalCrypto` (needs `window.hashwasm`) |
| 15 | script defer | public/quick-add-parser.js | `window.parseQuickAdd` |
| 16 | script defer | public/recurrence-engine.js | `window._nextRecurrenceDate`, `_nextOccurrenceOnOrAfter`, `_missedRepeatCopy` |
| 17 | script defer | public/sync-merge.js | top-level globals: `reconcileSync`, `mergeById`, `mergeTombstones`, `SYNC_VERSION`, `SYNC_ACTIVE_ARRAYS`, ... |
| 18 | script defer | public/date-utils.js | top-level globals: `todayStr`, `fmtDate`, `_dayKey`, `setDayAnchorMinutes`, and the mutable `_dayAnchorMin` |
| 19 | script defer | public/day-progress.js | top-level globals: `bannerWindow`, `bannerPhase`, `TL_START_H`, ... |
| 20 | script defer | public/csv-export.js | top-level globals: `downloadCSV`, `_csvRows`, ... |
| 21 | script defer | public/inline-edit.js | top-level globals: `makeEditable`, `refreshEditables`, and the mutable `_dateEditActive`, `_panelRenderPending`, `_PANEL_RENDER_FNS` |
| 22 | script defer | CDN: www.gstatic.com firebasejs **10.12.0** app-compat | `window.firebase` |
| 23 | script defer | CDN: same, auth-compat | `firebase.auth` |
| 24 | script defer | CDN: same, firestore-compat | `firebase.firestore` |
| 25 | script module | /src/main.jsx → Vite bundle `assets/index-<hash>.js` | Sentry init (reads `window.SENTRY_DSN`), React app |
| 26 | (dynamic) | /legacy.js, added by src/App.jsx after React mounts | needs all of the above as bare globals; defines `window.*` handlers React calls (`save`, `todayStr`, `renderTimeline`, ...) |

Notes:
- Helpers 14-21 are **classic scripts**. They share one global scope, and
  legacy.js calls their functions by bare name. They also export with
  `module.exports` so the node tests can `require()` them. Nothing in them
  touches Firebase, and none starts with `"use strict"`.
- Three helpers hold **mutable** top-level state (`_dayAnchorMin`,
  `_dateEditActive`, `_panelRenderPending`, `_PANEL_RENDER_FNS`).
  **Confirmed: legacy.js uses `_dateEditActive` directly, 8 times.** The other
  three names do not appear in legacy.js. Turning inline-edit.js into an ES
  module would therefore break inline date editing. Copying the value onto
  `window` copies it once and does not keep it in step.
- React components in src/ use about 100 `window.*` names, all defined by
  legacy.js or the helpers. src/ never imports Firebase.

### Other pages in public/

| Page | Scripts / links | Firebase use | In native app? |
|------|-----------------|--------------|----------------|
| kids.html | config.js, gstatic 10.12.0 app-compat + auth-compat (blocking, not defer), Google Fonts, 2 inline scripts | `initializeApp`, `auth().onAuthStateChanged` (needs the sign-in the main app left behind) | No, removed by sync |
| ops.html | config.js, gstatic 10.12.0 app-compat + auth-compat, Google Fonts, 1 inline script | `initializeApp`, `auth()` sign in with email and password, `signOut`, `currentUser`, `onAuthStateChanged`; calls `JARVIS_PROXY_URL` | No, removed by sync |
| panels.html | config.js, gstatic 10.12.0 app-compat + auth-compat, 1 inline script | `initializeApp`, `auth()` sign in with email and password, `signOut`, `onAuthStateChanged` | No, removed by sync |
| howto.html | Google Fonts, 1 inline script | none | Yes |
| privacy, terms, health-privacy, disclaimer, ai | no external scripts or links | none | Yes |

These pages are copied as-is from public/ into dist/. **Vite does not build
them**, so they cannot `import` anything from npm.

---

## 2. Firebase today

- Version **10.12.0**, **compat** API (`firebase.auth()`,
  `firebase.firestore()`), loaded from www.gstatic.com on 4 pages.
- index.html: app + auth + firestore. kids, ops, panels: app + auth only.
- The npm package in devDependencies is **firebase 12.19.0**. Only the tests
  use it (`firebase/firestore` modular in test/sync-two-client.test.mjs).
  `@firebase/rules-unit-testing` requires firebase ^12, so npm cannot simply
  be pinned back to 10.
- Raw file sizes of the npm 12.19 compat builds: app 32 KB, auth 141 KB,
  firestore 548 KB (about 720 KB before gzip). The gzip size and the CDN 10.12
  sizes were not measured. Measure them before step 4 below.
- **Auth calls in legacy.js (confirmed by grep):** `currentUser` (1),
  `onAuthStateChanged` (1), `sendPasswordResetEmail` (2), `setPersistence`
  (1), `signInWithCustomToken` (1), `signInWithEmailAndPassword` (2),
  `signOut` (3). All 7 are standard compat Auth calls. Confirm each still
  works on 12.x in step 3.
- **Auth persistence (confirmed):**
  `setPersistence(firebase.auth.Auth.Persistence.LOCAL)`. The sign-in is
  stored in the browser and survives restarts. kids.html reads that stored
  sign-in, so step 3 must test that a sign-in made by one Firebase version is
  seen by the other version.
- **Firestore in legacy.js (confirmed by a second grep):**
  - `firebase.firestore()`: called once, so there is one database instance.
  - `firebase.firestore.FieldValue.serverTimestamp()`: 14 uses.
  - `firebase.firestore.FieldValue.delete()`: 1 use.
  - `onSnapshot`: 10 uses.
  - No `settings()`, `enablePersistence`, `enableIndexedDbPersistence` or
    `persistentLocalCache` anywhere. Firestore runs with the default
    memory-only cache, in 10.12 and in 12.x alike, so the version jump does
    not change how Firestore caches. Web offline data therefore comes from
    legacy.js's own storage, not from Firestore.
  - Every call above is part of the compat API in 12.x. Step 3 still has to
    prove it on the dev account.
  - Side note: the Sentry filter comment in src/main.jsx mentions
    "Firestore's IDB persistence". The grep found no call that turns it on.
    The comment may be out of date. Nothing in this plan depends on it.

---

## 3. What depends on how scripts load today

**public/sw.js**
- `APP_SCRIPT_PATH` sends the unhashed first-party scripts network-first
  (legacy, config and the 9 helpers), so a deploy reaches them on the next
  load. Each file is fetched on its own with its own 4-second timeout, so one
  slow file can still give a mix of old and new versions. That mix is what
  caused the cc0eee5 crash.
- `PRECACHE_ASSETS` lists the 3 Firebase 10.12.0 URLs, the Tabler CSS, the
  Google Fonts CSS, `./`, `./index.html`, `./manifest.json`, `./ops` and
  `./howto`. The helpers are not precached. They get cached on first use.
- `/assets/*` (Vite hashed files) use stale-while-revalidate, with the
  `isPoisonedHTML` guard against the Cloudflare Pages SPA fallback.
- `CACHE_VERSION` is stamped from the git hash at build time. Each new SW
  deletes every old cache when it activates.

**test/sw-script-list.test.mjs** reads the **source** index.html. Every
same-origin `<script>` there must match `APP_SCRIPT_PATH`. It skips CDN
scripts, `/assets/` and `/src/`.

**public/_headers** (Report-Only CSP, applies to every page)
- `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://www.gstatic.com ...`
  allows gstatic because of the Firebase CDN.
- `connect-src` also lists www.gstatic.com, the font hosts and
  cdn.jsdelivr.net, because the SW precaches them with `fetch()`.
- `/legacy.js`, `/config.js`, `/sw.js` and every HTML path are `no-store`.
  `/assets/*` is `public, no-cache`. The helper files have no rule of their
  own.

**config.js and CENTERPOST_WEB_BUILD**: scripts/stamp-sw.js stamps
`dist/config.js` and `dist/sw.js` at build time. config.js must stay a
separate, unhashed file at `/config.js`. kids, ops and panels load it, the
stamp step edits it in place, and Settings reads `CENTERPOST_WEB_BUILD` from
it. **No option below moves config.js.**

**centerpost-sync.sh (native)** runs `npm run build` and mirrors `dist/`
into the iOS `WWW/` folder with rsync. It deletes kids, ops, panels and other
owner-only files. It then injects an **enforcing** CSP `<meta>` into
`index.html`, right after `<meta charset="UTF-8">`. That CSP also allows
www.gstatic.com in script-src. Whatever ends up in dist/ ships in the next
native build.

**Offline**
- Web: the SDK is precached, the helpers are cached after first use, and
  HTML falls back to the cache.
- Native: the app runs from `capacitor://localhost`. Service workers very
  likely do not run there (native config checked; see question 5; not yet
  tested on a phone). So the Firebase SDK on a cold, offline launch comes
  only from the WebView's HTTP cache, and may not load. Moving Firebase into
  the bundle (option C) would put it inside the app.

---

## 4. Options

### A. Leave as is: pin CDN versions and add integrity hashes

- What: Firebase (10.12.0) and Tabler (3.0.0) are **already pinned**. Google
  Fonts CSS changes per browser, so it cannot take a hash. A therefore comes
  down to adding `integrity="sha384-..."` plus `crossorigin="anonymous"` to the
  Firebase tags on 4 pages and to the Tabler link.
- Benefits: smallest change. It protects against a tampered CDN file.
- Risks:
  - **First load after the deploy can block Firebase.** Today the page
    requests the SDK without CORS, so the SW's stale-while-revalidate stores
    an *opaque* copy. The old SW is still in control on that first load. If
    it hands an opaque copy to a tag that now has `integrity`, the browser
    refuses to run it, and the app cannot sign in until the next load. This
    is reasoned, not tested. To avoid it, change the URL in the same step
    (for example, a version bump) so no cached copy matches.
  - Integrity needs CORS headers from gstatic and jsdelivr (UNVERIFIED).
  - The helpers are still 9 separate network-first fetches, so the
    mixed-version risk stays.
- Size of work: small. One commit, 5 HTML files.
- Undo: `git revert` the commit, then push.

### B. Bundle the helper scripts through Vite, keep Firebase on the CDN

Two ways to do it:

- **B1 (recommended): build-time join.** A small Vite plugin, used in
  `vite build` only, reads the 9 helper files in their current order, joins
  them into one classic script, emits it as `assets/helpers-<hash>.js`, and
  replaces the 9 tags in the **built** index.html with one
  `<script src="/assets/helpers-<hash>.js" defer>`. The source files, the
  source index.html, `vite dev`, the node tests and sw-script-list all stay
  exactly as they are. A joined classic script keeps the shared global scope,
  so every bare name and every mutable variable works as it does today.
- **B2 (not recommended now): real ES imports.** Move the helpers into src/,
  `import` them from main.jsx and copy every name onto `window`. This breaks
  `_dateEditActive`, which legacy.js uses directly (confirmed), and the
  `require()` tests would have to change. Only worth doing after legacy.js stops using bare globals.

B1 in detail:
- Benefits: one request instead of 9. The file name changes whenever the
  content changes, and index.html (network-first) names it, so the helpers
  always match the HTML. That removes the cc0eee5 class of crash for the
  helpers. The joined file can also be minified (esbuild, like legacy.js).
- Risks: getting the join order wrong (a test catches this). The production
  build differs from dev, so test with `vite preview`. legacy.js stays
  unhashed and network-first, so a legacy.js/helpers mismatch is still
  possible when legacy.js times out but the HTML does not.
- SW: nothing has to change. `/assets/*` is already handled.
  `APP_SCRIPT_PATH` keeps the helper names (dev and stray old tabs still use
  them). Removing them is an optional later cleanup.
- Size of work: medium. One plugin of about 60 lines, a marker comment pair
  in index.html, one new test.
- Undo: `git revert`. The source files never move, so the revert is clean.

### C. Also move Firebase to the npm package (compat first, modular later)

- What: in index.html only, drop the 3 gstatic tags. Add
  `src/firebase-global.js`, which imports `firebase/compat/app`, `/auth` and
  `/firestore` and sets `window.firebase`. main.jsx imports it first, so
  `window.firebase` exists before React mounts and before legacy.js loads.
  Put it in its own chunk (`build.rollupOptions.output.manualChunks`) so a
  React-only change does not re-download Firebase.
- kids, ops and panels are not built by Vite. They stay on the CDN unless
  they become Vite pages (a separate, larger job).
- **Version jump:** npm has 12.x and the tests require 12. Option C means
  moving index.html from 10.12 to 12.x. Do that as its own step first, on the
  CDN (12.x compat on gstatic, UNVERIFIED that the exact version exists), so
  a version problem and a loading problem never arrive in the same commit.
- Benefits: Firebase is versioned with the app, served from our own origin,
  and shipped **inside the iPhone app** (offline cold start). It also removes
  a third-party script origin from index.html. On the web there is no
  shared-CDN cache benefit to lose, because browsers keep a separate cache per
  site.
- Risks:
  - Behaviour changes between 10 and 12 (Auth persistence, Firestore offline
    cache settings) are UNVERIFIED until legacy.js's Firebase calls are known.
  - Two Firebase versions on one origin (12 in the app, 10 on kids/ops/panels)
    must share the same stored sign-in. kids.html depends on that. UNVERIFIED.
    Test it, or move those pages to 12 on the CDN in the same version step.
  - The main bundle grows by roughly 720 KB raw (gzip unknown).
- **Modular later:** this means rewriting every `firebase.*` call in
  legacy.js. That is large, mostly mechanical and risky to sync. It is not
  recommended in this plan. It is listed only so the compat step leaves room
  for it.
- Size of work: compat on index.html only is medium. Modular is large.
- Undo: `git revert` the commit. Then push for web, and ship a new TestFlight
  build for native.

---

## 5. Recommendation

Do **B1 now**, then **C (compat, index.html only)** after a separate version
step. Skip A for Firebase. Option C removes the CDN script from the app
anyway, and adding integrity first risks the first-load problem described in
A. Each step below is one commit. You push it by hand and check it before
the next step starts.

Model notes: "Sonnet 5.5 / medium" suits mechanical edits with a clear spec.
"Opus 5.5 / high" suits steps that touch load order or Firebase.

**Step 1: lock today's globals in a test (no behaviour change)**
- Model: Sonnet 5.5, effort medium.
- Files: new `test/helpers-globals.test.mjs`. Add an `npm run test:helpers`
  script in package.json.
- What: load the 9 helpers, in index.html order, into one `node:vm` context
  as classic scripts. Assert that the globals legacy.js relies on exist (the
  list in section 1). Also assert that `_dateEditActive` can be read as a
  bare global from a later script, and that it shows a change made inside
  inline-edit.js. The join step reuses this test.
- Test: `npm run test:helpers`. Then `npm test 2>&1 | tail -n 30`.
- Roll back: `git revert` the commit (test only).

**Step 2: B1, join the helpers at build time**
- Model: Opus 5.5, effort high.
- Files: `vite.config.js` (plugin, or `scripts/vite-helpers-plugin.mjs`),
  `index.html` (a `<!-- helpers:start -->` / `<!-- helpers:end -->` comment
  pair around the 9 tags only), `package.json` (minify the joined file in
  `build`), `test/helpers-globals.test.mjs` (also run the plugin's join
  function and check that the output order matches index.html).
- Test:
  1. `npm run build 2>&1 | tail -n 30`.
  2. Check that `dist/index.html` has one `assets/helpers-` tag and none of
     the 9 old tags.
  3. Run all tests.
  4. Run `npx vite preview` and sign in **with your dev account** (never the
     main account). Add a task, add a quick-add with a date, edit a task
     inline in both Today and Everything, open the journal and unlock it
     (Argon2), export a CSV, and check the day banner.
  5. In Chrome DevTools, set the Network tab to Offline and reload: the app
     still opens.
  6. Check the console for no errors.
- Roll back: `git revert` the commit, then push. The source files never move.
- Native: ships with the next centerpost-sync run. Nothing in the sync
  script changes.

**Step 3: move Firebase 10.12.0 to 12.x on the CDN (version only)**
- Model: Opus 5.5, effort high. First a read-only look at legacy.js's
  Firebase calls, run by you if the privacy filter still blocks me.
- Files: `index.html`, `public/kids.html`, `public/ops.html`,
  `public/panels.html` (URL version only), `public/sw.js` (`PRECACHE_ASSETS`
  URLs).
- Test: dev account only.
  1. Sign in on the app.
  2. Edit on two tabs and check that changes sync.
  3. Reload offline.
  4. Sign in to ops.html and panels.html.
  5. Open kids.html while signed in to the app.
  6. Run `npm run test:sync-e2e` and `npm run test:rules`.
- Roll back: `git revert`, then push. The URL changes back, and the next SW
  install recaches the 10.12.0 files.

**Step 4: C, Firebase compat from npm for index.html only**
- Model: Opus 5.5, effort high.
- Files: new `src/firebase-global.js`, `src/main.jsx` (one import line at the
  top), `index.html` (remove 3 tags and the gstatic preconnect),
  `vite.config.js` (a `firebase` group for Firebase), `public/sw.js` (drop the
  firestore-compat URL from `PRECACHE_ASSETS`; keep app and auth, which ops
  still uses).
  - Vite 8 note (2026-12-23): Vite 8 builds with Rolldown, where
    `rollupOptions` and `manualChunks` are deprecated. The setting is
    `build.rolldownOptions.output.codeSplitting.groups`.
  - Also (2026-12-23): firebase moves to `dependencies`, pinned to the exact
    version (12.19.0), and `test/firebase-version.test.mjs` checks that every
    CDN address in kids, ops, panels and sw.js uses that same version
    (question 3's follow-on).
- Test: the same smoke list as step 2, dev account only. Also confirm in the
  Network tab that nothing loads from www.gstatic.com on the app page. Record
  the gzip size of the Firebase chunk.
- First-paint check (question 7, limit 300 ms):
  1. BEFORE this step: run `npx vite preview` and sign in with your dev
     account. In Chrome DevTools, open the Performance tab, set Network to
     "Fast 4G", and record a reload. Note when the app first appears.
     Repeat 3 times and use the middle number.
     Measured 2026-12-23 (FCP, Fast 4G, build e359ddc): 324.96, 128.50,
     174.28 ms. BEFORE = 174.28 ms, so AFTER may be at most 474.28 ms. Run 1
     was a first load; do one plain reload before the 3 AFTER runs.
  2. AFTER this step: the same, on the same Mac and network.
     Measured 2026-12-23 (FCP, Fast 4G, Step 4 build): 286.16, 96.78,
     99.05 ms. AFTER = 99.05 ms, 75.23 ms FASTER than BEFORE: passes. Both
     sets were repeat loads (files already in the service worker cache), so
     they compare like with like but do not measure a phone's first visit.
     Firebase chunk: 732.32 kB raw, 215.68 kB gzip (the 3 CDN files were
     213.4 kB gzip together).
  3. If AFTER is at most 300 ms later than BEFORE, the step passes.
  4. If it is more than 300 ms later, add `<link rel="modulepreload">` for
     the Firebase chunk and measure again.
  5. If it is still more than 300 ms later, revert this step.
- Phone test (question 5). Run it twice: once on the current TestFlight
  build BEFORE this step (the baseline), and once on the first TestFlight
  build that includes this step. Write down what you see each time.
  1. Open Centerpost on the iPhone with signal, already signed in. Wait
     until your tasks show. (This test never signs in and changes no data;
     it only opens the app.)
  2. Swipe up from the bottom and swipe Centerpost away to force-quit it.
  3. Turn on Airplane Mode in Control Center. Check that Wi-Fi is off too
     (tap it if it stays blue).
  4. Open Centerpost.
  5. Note what you see: your tasks, a blank or stuck screen, a sign-in
     screen, or an error.
  6. Turn Airplane Mode off. Wait 10 seconds, then note whether the app
     recovers without a restart.
  Expected: the baseline may fail at step 5 (Firebase not loaded). After
  this step, the app should get past loading Firebase. Whether your tasks
  then show offline depends on legacy.js's own storage, which this plan does
  not change.
  - RESULT (2026-12-23, Joe): both runs PASSED. Run 1, the TestFlight build
    before Step 4: everything stayed on screen offline, no problems. Run 2,
    the first TestFlight build with Steps 2 to 6 and boot-guard.js (synced
    from 2f863a9): the same offline result, and with signal, add task,
    quick-add with a date, inline edit in Today and Everything, journal
    unlock and the day banner all worked. The baseline did NOT fail, so the
    old build already survived an offline cold start; this test does not
    show whether a service worker runs in the app.
- Roll back: `git revert`, then push. Native: a new TestFlight build.

**Step 5 (optional): integrity hashes for what stays on a CDN**
- Model: Sonnet 5.5, effort medium.
- Files: kids, ops, panels (Firebase tags), index.html (Tabler link).
- Only together with a URL change (the step 3 bump, or a Tabler version
  bump), for the reason given in option A.
- Roll back: `git revert`.

**Step 6: give legacy.js a hashed file name (added 2026-12-20, question 4)**
- Start only after Steps 1 to 4 have shipped and been checked.
- Model: Opus 5.5, effort high.
- Why: legacy.js (about 1 MB) is the last unhashed app script. It is fetched
  on its own, network-first, with its own 4-second timeout, so a fresh page
  can still run an old legacy.js. That is the cc0eee5 kind of version mix.
- What: keep the file at `public/legacy.js`, so `npm run map`,
  docs/legacy-map.md and every path in CLAUDE.md stay correct. Extend the
  Step 2 build plugin to minify it and emit it as `assets/legacy-<hash>.js`.
  The plugin writes that URL into the built index.html, for example as
  `window.__LEGACY_SRC`. `src/App.jsx` loads `window.__LEGACY_SRC` and falls
  back to `/legacy.js` when it is missing (in `vite dev`).
  - As built (2026-12-23): a `<meta name="centerpost-legacy-src">` tag
    instead of an inline `window.__LEGACY_SRC` script, so it keeps working
    if 'unsafe-inline' is ever dropped from script-src. The separate minify
    of `dist/legacy.js` is KEPT (old open tabs still load /legacy.js by
    name); the hashed copy gets its own minify line. A search of legacy.js
    found no code that refers to its own path (all 10 hits are comments).
- Files: the Step 2 plugin file, `src/App.jsx` (the one `script.src` line),
  `package.json` (drop the separate esbuild minify of `dist/legacy.js` from
  `build`), and a test that the built index.html names an existing
  `assets/legacy-` file.
- Unchanged: `public/sw.js` keeps `legacy` in `APP_SCRIPT_PATH` for dev and
  for old open tabs, and `_headers` keeps the `/legacy.js` rule. Both can be
  cleaned up later.
- Unverified until built: whether Vite's `?url` import would be simpler than
  the plugin. It needs the file inside src/, which would break the paths
  above, so the plugin is the default.
- Test:
  1. `npm run build 2>&1 | tail -n 30`.
  2. Check that `dist/assets/legacy-*.js` exists and that the built
     index.html names it.
  3. Run all tests.
  4. Run `npx vite preview` with the Network tab open: the app loads
     `assets/legacy-<hash>.js`, not `/legacy.js`.
  5. Run the Step 2 smoke list, dev account only.
  6. In Chrome DevTools, set the Network tab to Offline and reload: the app
     still opens.
  7. On a preview or branch deploy (Sentry is silent on localhost), confirm
     an error thrown in legacy.js still reaches Sentry, now under the
     `legacy-<hash>.js` file name.
     Replaced 2026-12-23 (Joe, option A): there is no branch deploy (main
     only), so after the push Joe checks that the next real legacy.js error
     in Sentry shows the `legacy-<hash>.js` file name.
- Roll back: `git revert`, then push. Native: a new TestFlight build.

Not planned: Firebase modular, and building kids/ops/panels with Vite. See
the questions.

---

## 6. Effects

- **Bundle size and first load:**
  - B1 sends the same bytes (about 150 KB raw, less after minifying) in 1
    request instead of 9.
  - C moves about 720 KB raw (gzip unknown) of Firebase from gstatic into a
    same-origin chunk. That saves one cross-origin connection.
  - Corrected 2026-12-20: React already waits for Firebase today. The
    browser runs `defer` scripts and the module script in page order, and
    main.jsx comes after the three Firebase tags. Step 4 does not add a new
    wait. What can change is where the bytes come from (our own site instead
    of gstatic) and their size (12.x instead of 10.12).
  - Limit (question 7): the app may appear at most **300 ms** later than
    before Step 4. Step 4's test has the measurement and what to do if the
    limit is missed.
- **Service worker updates:**
  - Hashed files make the helpers (B1) and Firebase (C) change together with
    the HTML, which is stronger than today's per-file network-first.
  - No change to `CACHE_VERSION` stamping.
  - Old SWs keep working, because they treat `/assets/*` as
    stale-while-revalidate.
- **Security policy:**
  - B1 needs no CSP change (`'self'`).
  - After C, index.html loads no script from gstatic, but kids, ops and
    panels still do, and `_headers` has one policy for all pages. So
    www.gstatic.com stays in script-src and connect-src until those pages
    move too.
  - The native injected CSP could drop gstatic from script-src after step 4,
    because those pages are not in the native app. That edit belongs to
    centerpost-sync.sh in the other repo and is not planned here.
- **iPhone app:** every step reaches the iPhone only through
  centerpost-sync.command, then Xcode Archive, then TestFlight. A web push
  does not update it. After step 4, Firebase is inside the app instead of
  fetched at launch, which should help an offline cold start (UNVERIFIED,
  needs a device test). A rollback on native means a new TestFlight build.

---

## 7. Questions for Joe

1. ANSWERED (2026-12-20). Both greps are in sections 1 and 2.
2. ANSWERED (2026-12-20): yes, upgrade to 12. Step 3 goes ahead as a
   CDN version-only change.
3. ANSWERED (2026-12-20): move all to 12. Step 3 upgrades index.html,
   kids.html, ops.html and panels.html together, so every page runs one
   Firebase version and the stored sign-in is shared within one version.
   Follow-on for step 4: the app then takes Firebase from npm while the
   other three pages stay on the CDN, so the CDN version on those pages must
   equal the exact npm version in package-lock.json.
4. ANSWERED (2026-12-20): yes. Added as Step 6, after Steps 1 to 4 have
   shipped and been checked.
5. ANSWERED (2026-12-20, from the native config, read only): very likely
   NOT. The app runs from `capacitor://localhost` (capacitor.config.json sets
   no other scheme). Info.plist has no `WKAppBoundDomains`, and the app does
   not limit navigation to app-bound domains. WKWebView runs service workers
   only under that setup. The native copy of legacy.js does contain service
   worker code, so the app tries to register one. Its failure handling could
   not be read. Confirm on the phone with the Step 4 phone test.
   Phone test 2026-12-23: offline cold start worked on both the old and new
   builds, so the question stays open but no longer blocks anything.
6. ANSWERED (2026-12-20): sign-in tests say "your dev account". No address
   is written into any file.
7. ANSWERED (2026-12-20): at most 300 ms later. See the Step 4 first-paint
   check and the corrected note in section 6.
8. ANSWERED (2026-12-20): out of scope. Firebase stays on the compat API.
   Revisit modular only if the Step 4 first-paint check shows that Firebase's
   size is the problem.

All 8 questions are answered. The plan is ready for Step 1.
