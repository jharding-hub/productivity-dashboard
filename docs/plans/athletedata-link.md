# athletedata link

Status: built 2026-12-28 and live on the web. Joe connected it that day and the numbers
show. The iPhone app needs its own TestFlight build.

This repo is public. Never put a real health number in this file, code, tests or commits.

## What it does
The full Personal Wellness page asks jarvis for the owner's watch and food numbers.
jarvis reads them from athletedata and passes them through.

- Route: `GET /fitness-data?today=YYYY-MM-DD` on jarvis, owner only. Code:
  `jarvis/routes/fitness.js` and `jarvis/lib/athletedata.js` in the Workers repo.
- Sign-in: OAuth with the read-only scope `mcp:read`, in `jarvis/lib/athletedata-login.js`.
  Joe could not find an API key on athletedata's MCP page, and a key's docs don't say it
  can be read-only. The Connect button calls `/fitness-connect`; athletedata sends the
  browser back to `/fitness-callback`. One row in D1 holds the tokens. There is no secret.
- Page: `src/watchData.js` loads the numbers, `FitnessDashboard.jsx` shows them.

## Rules
- Read only. The sign-in asks for read access only, and `READ_TOOLS` in
  `athletedata.js` lists the only requests jarvis can make. Add only tools that read.
- Nothing is saved: not in KV, D1, Firestore, `window.state` or localStorage. The page
  keeps the numbers in memory only. They never go to Axis or a log.
- Every other account gets a 403 and keeps "n/a". The owner sees "n/a" and a Connect
  button until athletedata is connected, or when its access ends.
- To end it: Settings, Connected apps on athletedata. It is listed as "Personal dashboard".
- "Not synced" means the link works but athletedata has no number for that day.
- A workout gets a heart rate only when it is the one lifting (or the one other)
  workout that day in Centerpost and on the watch (`workoutHeart` in `sync-merge.js`).
- While the page is open and on screen it asks again every 10 minutes, and on coming
  back to the app when the numbers are over 2 minutes old. The Refresh button asks right
  away. The old numbers stay up during a check and after a failed one.

## Things to know
- Food can reach athletedata from MyFitnessPal directly, checked about once an hour, or
  through Apple Health. It counts one source a day. Since 2026-12-28 Joe's athletedata
  account counts Apple Health first. If a meal is missing, compare the two there first.
- Apple Health reaches athletedata when the iPhone sends it, sometimes hours late.
  Opening the athletedata app sends it sooner.
- Weight arrives in kg and is shown in lb.
- athletedata has no REST API, so jarvis speaks MCP to it. If they change a reply's
  shape, that part shows "n/a" and jarvis logs `[fitness-data]` with the part's name.
- Section 3.10 of the privacy policy and section 2 of the health privacy page say
  this exists for the owner's account only. Change both before any other account gets it.
