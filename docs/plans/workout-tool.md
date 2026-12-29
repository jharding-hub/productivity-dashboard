# Workout tool and Personal Wellness panel

Status: all 10 steps built (2026-12-27). Next: the larger dashboard, as its own plan (step 10).
Still to check: start and end times at Joe's next real lifting workout (step 7),
and Start and Finish at the next real cardio session (step 8).
Still to check after the next web workout: an export should show it in
`workoutHistory.workouts`.

This repo is public. Never put logged weights, reps, workout dates, health
data, backups or keys in this file, in tests or in commits. Use made-up numbers.

## How to work on this
- One step at a time. Explain the step in plain English and wait for Joe's "go"
  before editing.
- One small commit per step. Joe pushes, and Joe ships the iPhone build.
- Surgical edits only. Run the tests before each commit.
- Anything called from an inline `onclick` / `oninput` must be global, not
  inside `initApp()`.
- The service worker version is stamped at build time. Never bump it by hand.
- Bash commands that name `public/legacy.js` have been refused by the
  cc-plugin-privacy plugin (likely because the waitlist contact email is in that
  file). Use the Read and Edit tools for the file. Joe runs the syntax check:
  `cd /Users/josephharding/dev/productivity-dashboard && node --check public/legacy.js && echo "syntax OK"`

## Steps

| Step | What | Model, effort | Status |
|---|---|---|---|
| 1 | Back up with Settings > Account & data > Export my data | Opus 5.6, low | Done |
| 2 | Stop sync wiping completed workouts | Opus 5.6, medium | Done, `dee5067`, live on web |
| 3 | Merge workout logs safely and keep every workout | Opus 5.6, high | Done, live on web |
| 4 | Split the combined names | Sonnet 5.6, medium | Done |
| 5 | Put the four sets of numbers under the right names | Opus 5.6, high | Done, `9053ba7` |
| 6 | Equipment labels, "lb of help", "sec" | Sonnet 5.6, medium | Done |
| 7 | Done button per set, start and end times | Opus 5.6, medium | Built |
| 8 | Cardio entry | Opus 5.6, medium | Built |
| 9 | Add the Personal Wellness panel with its Workout button | Opus 5.6, medium | Built |
| 10 | Fill the panel with results | Opus 5.6, high | Built |

Still owed on step 2: after Joe's next workout on the web app, read a new export
and confirm `completedWorkouts` holds that record.

## Decisions
- Tool Kit > Workout keeps opening the workout entry screen. All logging stays
  there. Personal Wellness is a separate panel that shows results and has a
  button that opens Workout.
- The entry screen keeps its format: day picker, style buttons, dropdown, dice,
  How-to, "Last time" line, "= last" button, set rows (three or more, step 7c), "Workout Completed".
- Each exercise shows one name with its equipment label. Each set row gains a
  Done button at the end.
- Lifting days get no start/end buttons: the first Done tap saves the start and
  "Workout Completed" saves the end.

## What the code does today
Line numbers are from 2026-12-27. Re-check them with `docs/legacy-map.md`.
- `WO_EXERCISES` (about 14338) is the exercise list. The programs and
  `WO_TRACKS` follow, up to about 15134.
- `state.workoutLog[exId]` = `{cur:[{w,r}x3], curDate, prev:[...], prevDate}`.
  Only two sessions are kept. `_woEntry()` rolls `cur` into `prev` the first
  time an entry is touched or rendered on a later day, and the older `prev` is
  lost.
- Some entries also carry an older single row, `{weight, reps, sets}`.
  `_woEntry()` turns it into an undated `prev` when there is no newer data.
- `incline_walk_a` / `incline_walk_b` are warm-up logs with `minutes` and
  `incline`. They use `woLog()`, not set rows.
- `workoutLog` is merged by `mergeWorkoutLog()` in `public/sync-merge.js` since
  step 3a: sessions match by date, and the newer change to each set wins (`u`,
  stamped by the logging code). Before that, the newer save replaced the log.
- `completedWorkouts` is merged by id (`SYNC_UNION_ARRAYS`) and capped at 100.
  Before step 2 its records had no id, so every sync emptied the list.
  `workoutLifetimeCount` is separate and was not affected. The iPhone app
  still writes records with no id until its next TestFlight build.
- `completeWorkout()` counted a workout on unticking too, and saved the UTC day
  as `date`. Both fixed in 7b.
- `_renderExercise()` shows the exercise's own `name`. Until step 4 it added the
  first alternative's name to it.
- Searched 2026-12-27: only the workout section and startup defaults use
  `workoutLog`.

## Step 3: merge safely and keep every workout
Goal: sets and times logged on two devices both survive, and no past session is
overwritten again.
- Agreed with Joe: history lives in its own Firestore doc, `workoutHistory`.
  Unlike the other own-docs, each save must read, merge, then write, because two
  open devices would overwrite each other. Give each record the id
  `exId|date` so every device makes the same one. Warn before the 1 MiB limit.
- Parts, one commit each: 3a merge sets (live), 3b account deletion in the
  Worker (live), 3c the history doc (live, checked against an export), 3d
  recover sessions from older exports (live, checked against an export).
- 3d as built: "Add workouts from an old export" in Your data & backups. The
  file is read on the device. `workoutHistoryImportable()` in
  `public/sync-merge.js` offers only dated sessions the history does not have.
  It keeps only `w`, `r` and `u` per set, so step 7 must add its set times there.
- 3c as built: pure rules in `public/sync-merge.js` (`workoutHistoryFromLog`,
  `mergeWorkoutHistory`), saving in `_syncWorkoutHistory()` in `legacy.js`. It
  runs at launch and 2 seconds after a log, and copies whatever `workoutLog`
  holds, so logs from an old iPhone build are picked up too. A local mirror
  covers offline use. A toast warns at 700 KB.
- Incline walk entries now save a `date` (the day they were last logged).
- A new doc also needs: its local key in `UID_SCOPED_LS_PREFIXES` (legacy.js),
  its name in `USER_DATA_DOCS` in centerpost-workers `jarvis/routes/account.js`
  so account deletion removes it (a Worker deploy, by Joe), and
  `docs/architecture.html` updated. The Firestore rules already cover
  `users/{uid}/data/{doc}`.
- New merge rules need cases in `test/sync-merge.test.mjs`.
- Seed the history with the sessions already in `cur` and `prev`.
- Ask Joe: older exports in Downloads may hold sessions that have since been
  overwritten. They have not been opened.

## Step 4: split the names
Every entry becomes one exercise. The other exercise of each pair stays in the
dropdown as its own choice. Keep the exercises, order, sets and rep ranges.

These keep their numbers and only need a new label:

| Today | New name | Equipment |
|---|---|---|
| Goblet Squat / DB Front Squat | Goblet squat | Dumbbell |
| Chest-Supported DB Row / Seated Cable Row | Chest-supported row | Dumbbell |
| DB Tricep Extension (Overhead) / Cable Pushdown (Rope) | Overhead triceps extension | Dumbbell |
| Standing Calf Raise / Seated Calf Raise | Standing calf raise | Weight machine |
| Plank / Side Plank | Plank | Bodyweight |
| Kettlebell Swing / Romanian Deadlift (DB) | Kettlebell swing | Kettlebell |
| Trap Bar Deadlift / Romanian Deadlift (DB) | Trap bar deadlift | Barbell |
| Reverse Lunge (DB) / Weighted Step-Ups | Reverse lunge | Dumbbell |
| Face Pull / Rear Delt Fly (DB) | Face pull | Cable machine |
| DB Bicep Curl / Hammer Curl | Biceps curl | Dumbbell |
| Dead Bug / Plank | Dead bug | Bodyweight |
| KB Halo / Face Pull | Halo | Kettlebell |
| KB Turkish Get-Up / KB Windmill | Turkish get-up | Kettlebell |
| KB Clean & Press / DB Shoulder Press | Clean and press | Kettlebell |
| KB Renegade Row / Single-Arm DB Row | Renegade row | Kettlebell |
| KB Windmill / Lateral Lunge (DB) | Windmill | Kettlebell |
| KB Gladiator / KB Turkish Get-Up | Gladiator | Kettlebell |
| Farmer Carry / Suitcase Carry | Farmer carry | Dumbbell |

27 more default exercises are not in these tables and most also show two names.
Each gets its own name too.

Shared entries: 23 of the 49 defaults appear on more than one day or style, so a
label change shows everywhere. Reverse lunge and Standing calf raise are also in
Bodyweight + HIIT, where "Dumbbell" and "Weight machine" would be wrong. Ask Joe
at step 6, when the labels are added.

## Step 5: put the four sets of numbers under the right names
As built: no numbers were moved. The numbers under four ids always belonged to
another exercise, so the ids were relabeled and the data was left alone. History
records, old exports and logs from an old iPhone build all line up by themselves.

| Id (never rename it) | Name now | Equipment | New, empty choice |
|---|---|---|---|
| `db_bench` | Barbell bench press | Barbell | `dumbbell_bench` |
| `db_shoulder_press` | Standing barbell shoulder press | Barbell | `dumbbell_shoulder_press` |
| `pullups` | Assisted pull-up | Weight machine | `pullup` |
| `db_incline` | Incline press machine (log both arms added) | Weight machine | `dumbbell_incline` |

- The four stay the defaults in their slots. Every dropdown that offers one also
  offers its new counterpart.
- `smith_bench` stays Smith Machine Bench and keeps its older, undated set.
- The id `assisted_pullup` is retired. Don't reuse it: iPhone builds from before
  this change still offer it. On those, log assisted pull-ups under "Pull-Ups".
- Tests: "exercises 1" and "exercises 2" in `test/sync-merge.test.mjs`.

## Step 6: equipment labels
Three parts, one commit each: 6a labels (done, checked on web), 6b "lb of help"
(done), 6c "sec" (done).
- 6c as built: `timed:true` in `WO_EXERCISES` marks ten holds and carries; the
  second box is seconds, still saved as `r`. New exercise `overhand_hang` takes
  Bear Crawl's slot in Bodyweight + HIIT day C (Bear Crawl stays in its
  dropdown). Old plank entries were not moved or reinterpreted.
- 6b as built: `help:true` on `pullups` in `WO_EXERCISES` marks the weight as
  assistance; step 10 must read it (lower is better). The "less help" line uses
  last session's 3 sets and the slot's top rep (`_woRepTop`; none for "max").
- 6a as built: `WO_EQUIPMENT` in `legacy.js` lists every exercise id under one
  label; add new exercises there too. Joe agreed to a seventh label, Cardio (step
  mill, low-impact intervals). In Bodyweight + HIIT, four program slots carry
  `eq:'Bodyweight'`; their logs are still shared with the gym styles.
- Six labels: Barbell, Dumbbell, Weight machine, Cable machine, Kettlebell,
  Bodyweight. Show the label on each exercise and group the dropdown by it.
- Label every exercise in the dropdowns. List the unsure ones for Joe.
- Assisted pull-up runs backward: the weight is help, so lower is better. Label
  the field "lb of help". When every set reaches the top of the rep range,
  suggest less help. Trends and bests must treat lower as better.
- Plank and farmer carry are timed: the second field says "sec", not "reps".
- Plank times have been logged in the weight box. Ask Joe before moving them.

## Step 7: set times
Three parts, one commit each: 7a Done button (built), 7b workout start and end (built),
7c extra set rows (built, Joe agreed).
- 7a as built: `woSetDone()` saves `t` on the set, local time with its offset.
  A set with only `t` counts as logged (`_woSetHasData`, `_woSetFilled`). "= last"
  keeps today's times and never copies old ones. Old exports keep a valid `t`.
  An iPhone build from before 7a drops the times when "= last" is tapped.
- 7c as built: `_woRows()` reads the set count from the slot ('4×6–8' is 4), never
  fewer than 3, and the log block carries it as `data-rows`. So `cur` and `prev`
  can hold more than 3 sets. A logged extra set stays visible in a 3-set slot.
  An older iPhone build shows 3 rows and drops the extra set on "= last".
- 7b as built: a lifting record in `completedWorkouts` gets `end`, and `start`
  from `_woWorkoutStart()`: the earliest `t` today that is later than the last
  lifting workout finished today. No Done taps means no `start`. The checkbox
  locks once ticked, and `date` is the local day. Records made before this keep
  their UTC `date`.
- A Done button on each set saves the date and time in a standard format with
  the time zone. Tapping again clears it.
- Save the workout start and end (see Decisions).
- Older sets have no times. Leave them blank. Never fill in a guess.

## Step 8: cardio entry
Two parts, one commit each: 8a Cardio tab and fields (built), 8b Start and
Finish (built).
- 8a as built: `WO_CARDIO` in `legacy.js` lists the types and fields. Last
  numbers are saved by `woLog()` in `workoutLog` under `cardio_<type>`. The keys
  are `min`, `inc`, `mph` and so on, never `minutes` / `incline`: the history code
  would file those as a finished workout. Hike, Yoga / Mobility and 15-Min
  Mobility stay, with their checkbox. Walk and Indoor Cardio are gone. Cardio
  opens first on both days.
- 8b as built: `woCardioFinish()` saves a `completedWorkouts` record with
  `type:'cardio'`, `end`, `start` if it was tapped, and the numbers in
  `cardio:{type, min, ...}`. Step 10 reads those. The id is built from the start
  time (or the day), so two devices finishing one session make one record. The
  running start lives on the `workoutLog` entry and expires after 12 hours.
  Finish needs minutes. Editing a number after Finish that day corrects the
  record. A second session of the same type that day needs Start.
On Tuesday and Saturday, a Cardio type dropdown and fields replace the "Recovery
Completed" checkbox:

| Type | Fields |
|---|---|
| Treadmill incline walk (starts at 30, 12, 3) | Minutes, incline %, speed mph |
| Weighted walk | Minutes, pack lb, distance mi |
| Running | Minutes, distance mi, incline % |
| Elliptical | Minutes, resistance, incline |
| Step mill | Minutes, level, floors |
| Spin bike | Minutes, resistance, cadence rpm |
| Treadmill intervals (added 2026-12-29) | Total minutes, speed mph, low incline %, high incline %, minutes per incline |

Treadmill intervals is the one cardio type with a suggestion, on the Next 2 weeks
tab. The rule is `workoutIntervals()` in `public/sync-merge.js`. Accept saves the
speed as `goal` on its `workoutLog` entry, and the Workout screen shows it.

Edit and Remove (added 2026-12-29) are on the Log tab of Personal Wellness, for
cardio only: `woCardioEdit()` and `woCardioRemove()`. Remove records the id in
`_archiveTombstones`. `mergeWorkoutHistory()` takes that map as its fourth argument
and drops those workouts, so pass it at every call that has `state`. An iPhone build
from before this still shows a removed workout that its own history copy holds.
`workoutLifetimeCount` never goes down.

- Start and Finish buttons save the times. Finishing counts as one completed
  workout, so the counter keeps working.
- After the first entry, each type fills in with the last numbers.

## Step 9: Personal Wellness panel
Two parts, one commit each: 9a the panel (built), 9b the privacy page wording
(built, Joe approved the text; no attorney has reviewed it).
- 9b as built: edit `docs/legal/*.md`, then run `node scripts/render-legal-docs.js`,
  which writes the pages in `public/`. Never edit those pages by hand. The main
  privacy policy (3.2) still says "workout selections".
- 9a as built: panel id `fitness`, in `ALL_PANELS`, `MOBILE_PANELS`,
  `PAGER_PANELS` and `src/app-body.html`, right after Notes. Step 10 fills
  `#fitnessResults`. The phone rail label is "Wellness". `initPanelVisibility()`
  now treats a panel as new only if it was never switched on or off: an older
  iPhone build rewrites `knownPanels` and would have hidden it again.
- A new panel beside Projects, Tasks and Notes, on desktop and phone, with a
  button that opens Workout.
- Add it to `ALL_PANELS` and `MOBILE_PANELS` in legacy.js, and to
  `src/app-body.html`. Check the phone pager rail too.
- The panel id `wellness` is taken by the hidden Grounding Session, and there is
  a separate Wellness Wheel. Use a different id.
- New panels start hidden. Joe turns it on in Settings.

## Step 10: fill the panel
Three parts, one commit each: 10a this week and last workout (built), 10b
strength trends (built), 10c cardio totals (built).
- 10a as built: `workoutSummary()` in `public/sync-merge.js` does the counting and
  `renderFitness()` in `legacy.js` draws it. The week is Monday to Sunday. A day
  with logged sets counts as one lifting workout even if the box was never
  ticked. The incline warm-up alone does not count. Length shows only when it was
  saved. It reads the history and saves nothing new.
- 10b as built: `workoutTrends()` in `public/sync-merge.js` compares the best set of
  the last session with the best set of the one before: most weight, then most
  reps or seconds. Assisted pull-up is reversed. Sets with no reps and undated
  sessions are left out. Today's sets wait for "Workout Completed" or the next day.
- 10c as built: `workoutCardio()` in `public/sync-merge.js` adds up finished cardio
  sessions for this week and the last 4 weeks, split by type. Miles are only the
  ones typed. The incline warm-up and Hike, Yoga and Mobility are left out. Still to
  check with Joe's first real cardio session.
- After step 10 (Joe, 2026-12-27): a separate project builds the larger five-tab
  dashboard Joe designed in Claude, "Centerpost fitness panel options". Its sleep,
  heart rate, steps and food tiles need data Centerpost does not read today, and
  the privacy policy says it reads nothing from Apple Health.

## Done when
- Every exercise shows its own name, equipment and "Last time" numbers, matching
  the backup.
- The four relabeled exercises show their numbers, and the dumbbell and
  unassisted versions start empty.
- A set marked done on the phone shows the same time on the computer after
  syncing.
- A cardio entry saves, reloads and counts once.
- The Personal Wellness panel shows results and opens Workout.
- The iPhone app has the changes through its own TestFlight build.
