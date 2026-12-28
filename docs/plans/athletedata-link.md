# athletedata link

Status: built 2026-12-28, not yet proven with the real key. Joe adds the key and
deploys jarvis. The iPhone app needs its own TestFlight build.

This repo is public. Never put a real health number in this file, code, tests or commits.

## What it does
The full Personal Wellness page asks jarvis for the owner's watch and food numbers.
jarvis reads them from athletedata and passes them through.

- Route: `GET /fitness-data?today=YYYY-MM-DD` on jarvis, owner only. Code:
  `jarvis/routes/fitness.js` and `jarvis/lib/athletedata.js` in the Workers repo.
- Key: `ATHLETEDATA_KEY`, a Cloudflare secret on jarvis. Never in the app or a repo.
- Page: `src/watchData.js` loads the numbers, `FitnessDashboard.jsx` shows them.

## Rules
- Read only. The key may be able to change records, so `READ_TOOLS` in
  `athletedata.js` lists the only requests jarvis can make. Add only tools that read.
- Nothing is saved: not in KV, D1, Firestore, `window.state` or localStorage. The page
  keeps the numbers in memory for up to 10 minutes. They never go to Axis or a log.
- Every other account gets a 403 and keeps "n/a". So does the owner's while the
  key is missing.
- "Not synced" means the link works but athletedata has no number for that day.
- A workout gets a heart rate only when it is the one lifting (or the one other)
  workout that day in Centerpost and on the watch (`workoutHeart` in `sync-merge.js`).

## Things to know
- Apple Health reaches athletedata when the iPhone sends it, sometimes hours late.
  Opening the athletedata app sends it sooner.
- Weight arrives in kg and is shown in lb.
- athletedata has no REST API, so jarvis speaks MCP to it. If they change a reply's
  shape, that part shows "n/a" and jarvis logs `[fitness-data]` with the part's name.
- Section 3.10 of the privacy policy and section 2 of the health privacy page say
  this exists for the owner's account only. Change both before any other account gets it.
