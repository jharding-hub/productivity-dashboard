# Centerpost — project context for Claude Code

## What this is
Personal productivity + wellness PWA at centerpost.app. Solo-founder project.
Two repos:
- Front end (this repo): ~/dev/productivity-dashboard
- Private backend Workers:  ~/dev/centerpost-workers

## Architecture — read this before assuming anything
- Before reading public/legacy.js, read docs/legacy-map.md and jump to the section; run `npm run map` after large edits.
- Modular Vite/React build, BUT there are also standalone static HTML pages:
  kids.html, howto.html, ops.html. These are NOT part of the
  React app and CANNOT read import.meta.env.
- Shared config lives in a committed config.js holding PUBLIC keys only.
  Do NOT introduce .env / import.meta.env for shared config — the static
  pages can't access it. config.js is the correct pattern for this setup.
- public/config.js is the ONLY config.js — canonical for both `vite dev`
  (served from publicDir) and the production build (copied to dist/).
  A duplicate root-level config.js was removed 2026-07-01; don't recreate it.
  config.example.js at the root is just the template for new checkouts.
- Backend = four Cloudflare Workers (in the separate centerpost-workers repo):
  - centerpost-jarvis  — proxies the Claude API for the in-app assistant
    (Axis/Jarvis). Verifies Firebase ID tokens via Google JWKs.
    KV per-UID rate limit: 20 requests / 60s rolling window.
  - centerpost-guardian — daily behavioral-monitoring cron (10:15 UTC),
    email alerts via SendGrid. Endpoints: /security-sweep (sends email),
    /security-sweep-data (returns JSON, no email).
  - centerpost-sentinel — uptime monitoring, Twilio SMS alerts.
  - centerpost-pulse    — daily briefing emails via SendGrid.
- Auth + data: Firebase Auth + Firestore.
- docs/architecture.html is a self-contained interactive map of the whole
  system (front end, hosting, Workers, data, security practices, deploy
  pipeline). It is NOT on the website (not served, not in dist/); open it
  locally with `npm run arch`. When a change here adds,
  removes, or repurposes a structural component (a new Worker, a hosting
  move, a new external service, a changed data store, a new security
  control), update the matching card's what/why/info in that file's
  nodeData object in the same PR. Skip it for routine feature work that
  doesn't change the shape of the system.

## Build / test / deploy
- Dev server (Vite + HMR):  make dev     -> npx vite
- Production build:          make build   -> npm run build (vite build, then
  esbuild-minify dist/legacy.js and the two hashed files below, then
  scripts/stamp-sw.js stamps the SW version from the git short hash; outputs
  to dist/)
- scripts/vite-helpers-plugin.mjs (build only) joins the 9 helper scripts
  into assets/helpers-<hash>.js and emits public/legacy.js as
  assets/legacy-<hash>.js. The built index.html names that file in
  `<meta name="centerpost-legacy-src">`; src/App.jsx loads it from there and
  falls back to /legacy.js in `make dev`. Edit public/legacy.js as before.
- Firebase (compat API) comes from npm for the app page
  (src/firebase-global.js, pinned exactly in package.json). kids, ops and
  panels still load it from the CDN at that same version;
  test/firebase-version.test.mjs fails if they drift.
  package.json "overrides" forces @grpc/grpc-js 1.14.7 under
  @firebase/firestore (two high-sev advisories in 1.9.x, which broke the CI
  npm audit). gRPC is Node-only, never in the browser bundle. Remove the
  override when Firebase moves to 13.5.1 or later.
- Deploy to production:      git push origin main. Cloudflare Pages is
  git-integrated — every push to main auto-builds (npm run build: vite build,
  esbuild-minify the legacy and helpers files, then scripts/stamp-sw.js stamps the SW version
  from the git short hash, which resolves in CF's build env) and publishes.
  There is NO separate deploy command. Production host = Cloudflare Pages (cut
  over from GitHub Pages 2026-07), custom domain centerpost.app. public/_headers
  (security + caching headers) is served by CF Pages from the build output
  root (dist/) — GitHub Pages couldn't send custom headers, which is why the
  app moved.
- RETIRED, still present: `npm run deploy` / `make deploy` (the old gh-pages
  push), the gh-pages branch, and CNAME. Do NOT deploy with them — their
  "GitHub Pages" wording is stale. They survive only so gh-pages can still
  serve the www->apex 301 redirect, until a Cloudflare Redirect Rule replaces
  it (then the branch + CNAME + npm script get deleted).
- Clean build artifacts:     make clean   -> rm -rf dist node_modules/.cache
- vite.config.js `base` must stay correct or the deployed page renders blank
  (React never mounts). This has bitten me before.
- Tests: 19 `npm run test:*` scripts. For anything without a test, also verify
  in the browser with `make dev`. Area each one covers:
  - test:sync — MANDATORY for any merge/tombstone change
  - test:sync-e2e — two-client sync (needs Firestore emulator)
  - test:rules — Firestore security rules (needs emulator)
  - test:inline — inline editing
  - test:parser — quick-add parser
  - test:recurrence — recurrence engine
  - test:parity — parity check (test/parity/run.sh)
  - test:palette — project colour palette
  - test:sky — sky banner
  - test:window — banner window
  - test:banner-done — banner done state
  - test:journal — journal encryption
  - test:undef — undefined setters
  - test:sw-script — every same-origin script in index.html is network-first in sw.js
  - test:helpers — helper globals, separate and joined (build plugin)
  - test:sw — service worker fetch handling (pass-through, offline misses)
  - test:firebase-version — npm Firebase pin matches every CDN address
  - test:legacy-hash — hashed legacy.js name and its meta tag
  - test:boot-guard — one reload when a build file fails mid-deploy

## Sync invariants — read before touching delete/complete or the merge
- Deletion and completion are durable, SYNCED FACTS, never the mere absence of
  an item from an array. The whole dashboard is one JSON blob in a single
  Firestore doc (users/{uid}/data/dashboard), so every save() overwrites the
  whole field — a stale client that still holds a pre-delete array will clobber.
- Every genuine delete/complete calls `_tombstone(id)` (legacy.js), which records
  the id in the grow-only map `state._tombstones` = { id: deletedAtISO }.
- A MOVE between arrays (task <-> subtask, project -> project) must NEVER reuse
  the id. The merge unions by id with no notion of location, so a reused id is
  restored at its OLD location by any stale copy — the item then exists twice
  under one id, and deleting either copy tombstones both (2026-09-23). A move
  is a new id + `_tombstone(oldId)`, carrying the whole item and re-pointing
  linked tlBlocks (see editTaskProject).
- Reconciliation lives in the pure module public/sync-merge.js (reconcileSync),
  called from both load() and the onSnapshot listener. It unions item arrays by
  id (so concurrent adds on two devices both survive) and drops any id in the
  merged tombstone map. It REPLACED the old "keep whichever array is longer"
  heuristic, which structurally could not represent a deletion (a shorter
  post-delete array always lost) and resurrected dismissed reminders /
  un-completed tasks across the web and native builds.
- Tested by test/sync-merge.test.mjs (`npm run test:sync`, pure node --test).
  Add a case there for any new synced array or merge rule.
- Tombstones are pruned after 90 days, INSIDE reconcileSync (not by a Worker —
  devices would union the old entries straight back). Plan + reasoning:
  docs/plans/tombstone-pruning.md. The rules:
  - The cutoff uses SERVER time only (opts.serverNow, the dashboard doc's
    `updated`). Never prune on the device clock; with no serverNow, nothing prunes.
  - Pruning raises the synced `state._tombstoneFloor`. A device whose last server
    sync is earlier than floor + 7 days is STALE: its device-only items are not
    merged back, they go to `prodDash_parked_<uid>` and the user reviews them in
    Your data (Restore re-adds under a NEW id, never the old one).
  - GATE: prune only if every entry in `_devices` reports `sv >= SYNC_VERSION`,
    except an entry with no `sv` idle more than DEVICE_IGNORE_STALE_DAYS (14).
    Raising SYNC_VERSION blocks pruning until every device has the new build.
  - Items are filtered with the FULL tombstone map first and the map is pruned
    last, so an item deleted 95 days ago still goes in the merge that forgets it.
  - `_tombstone()` stamps max(device clock, last server sync) so a slow clock
    can't write a tombstone that is already prunable.
  - `_archiveTombstones` is NOT pruned yet (follow-up).
  - Any change here needs cases in test/sync-merge.test.mjs ("stale rule", "prune",
    "gate"). The iPhone bundles its own sync-merge.js: it only gets a change via
    centerpost-sync.command, Xcode Archive and TestFlight.
- Dates: store instants (with a time) as UTC ISO; store calendar days as local
  YYYY-MM-DD via todayStr(). Never use `new Date('YYYY-MM-DD')` or
  `new Date().toISOString().split('T')[0]` for a local day — both introduce a
  one-day offset for western-hemisphere users. Use date-utils.js helpers.

## Known recurring bug classes — re-check when touching these areas
1. **Duplicate DOM ids.** `_taskRowHTML` renders in BOTH the Today and
   Everything views. Any DOM wiring must be container-scoped or inline task
   editing silently breaks. This has regressed after being fixed.
2. **onSnapshot inline-edit clobber.** A Firestore snapshot arriving mid-edit
   wipes the field the user is typing in. This is distinct from the sync-merge
   problem above: reconcileSync handles WHICH data wins, this handles the
   in-flight edit being overwritten while it's still uncommitted. Any new
   editable field needs the same guard the other panels already use — copy it,
   don't reinvent it.

## Service Worker
- The SW version is AUTO-GENERATED at build time from the git short hash.
  NEVER bump it by hand.
- Why it exists: cache invalidation for non-hashed files (the standalone HTML
  pages, manifest, icons). Vite-hashed JS/CSS busts its own cache.
- public/boot-guard.js loads first on index.html (outside the helpers
  markers, fixed name) and reloads the page ONCE (max one per 60 s, via
  sessionStorage) if a same-origin /assets/ file fails to load. Mid-deploy,
  Cloudflare can pair an old page with the new build, and a missing asset
  comes back as the HTML fallback, leaving a blank page.

## Security — prior API-key exposure, so be strict here
- NEVER commit secrets. Only PUBLIC keys belong in config.js.
  Worker secrets live in Cloudflare, never in the repo.
- Before any commit, scan for hardcoded keys, tokens, or credentials.
- Flag anything that would log user input, tokens, or PII.

## Repo etiquette
- GitHub: jharding-hub
- Branch: commit to main (solo project, no PR flow).
- Commit messages: single line, capitalized imperative verb, specific about
  what changed. Name the file/component when relevant. No prefixes, no
  trailing period.
  Examples: "Add security scanning workflow", "Enhance galaxy theme styles
  in kids.html", "Update Service Worker version to v15".
