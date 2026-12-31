# Larger fitness dashboard

Status: plan approved by Joe (2026-12-27). Steps 1 to 7 done. Step 8a done, checked
live by Joe (2026-12-28). Step 8b done, checked
live by Joe (2026-12-28). All steps are done on the web; the iPhone app needs its own
TestFlight build.

This repo is public, and the design holds Joe's real numbers. Never put weights,
reps, workout dates or health data from the design, a backup or the app in this
file, in code, in tests or in commits. Use made-up numbers.

Design: https://claude.ai/artifact/UMT7dRnbwRFqtpeAnQC435 (private to Joe). Pages
are under `project/`: Main (Today), Workout and Cardio (Log), Week (Week coach),
Patterns, Swaps (Next 2 weeks). Relabel is already built. FitnessTest and
Experiments are parked. Its numbers and advice are typed-in samples: copy the
layout, never the values.

Joe's instruction: "I want it to open like the projects panel. when I click into
the arrow at the top right, it opens the whole page to show the metrics as planned
in the design phase."

## How to work on this
- One step at a time. Explain the step in plain English and wait for Joe's "go".
- One small commit per step. Joe pushes, and Joe ships the iPhone build.
- `docs/plans/workout-tool.md` holds the data rules already agreed. They still apply.
- Use the Read and Edit tools for `public/legacy.js`. Bash commands that name it
  have been refused by a privacy plugin.
- Mark each finished step in `public/panels.html`, in the same commit.
- A web push does not update the iPhone app. It needs its own TestFlight build.

## Decisions
Joe, 2026-12-27:
- A number Centerpost can't read yet keeps its place in the layout and shows
  "n/a" until it is connected.
- Tapping Add (Week coach) or Accept (Next 2 weeks) changes the Workout screen for
  that day. It is not only a note on the calendar.

Joe, 2026-12-28:
- The "n/a" numbers are to come from athletedata: nutrition from MyFitnessPal, and
  workouts, sleep, heart rate and HRV from Apple Watch. Plan and notes:
  `docs/plans/athletedata-link.md`.

Part of the approved plan:
- The small Personal Wellness panel stays as it is, plus the arrow.
- All logging stays on the existing Workout screen. The Log tab opens it.
- A lift that misses its rep range by 1 or 2 reps: stay at that weight. By 3 or
  more: about 10% lighter. (The design set these by hand.)
- A tab appears only once it is built, so no empty tab goes live.

## How it opens
- The Projects arrow does not use the shared pop-up (`.panel-overlay`). `src/App.jsx`
  wraps `window.openPanelOverlay` and, for `projects`, opens
  `src/components/ProjectDashboard.jsx` as a full page. Do the same for `fitness`
  with a new component, on computer and phone alike.
- Arrow markup: copy the `.expand-btn` from `data-panel="projects"` in
  `src/app-body.html`. Keep `data-tile="0"`: no tile mode for this panel.
- Closing: a "← Dashboard" button at the top left, like Projects.
- Layering: the Projects page is z-index 1200 and the Workout screen
  (`.modal-blur-overlay`) is 1100. The fitness page must sit below 1100, or Workout
  opens behind it. It must also sit above `.panel-overlay` (1000).
- Copy from ProjectDashboard: the `centerpost-state-change` refresh, the body scroll
  lock, and the notch clearance (`.pd-topbar`).
- Do not touch the 629px desktop row height.

## What each tab can show

| Tab | Centerpost's own data | "n/a" for now |
|---|---|---|
| Today | Today's and tomorrow's plan, energy check-in, workouts this week, last three workouts with length | Sleep, HRV, resting heart rate, steps, active calories, weight, food, average heart rate |
| Log | Button to Workout, recent cardio with length, incline and speed | Heart rate chart, average and peak columns |
| Week coach | 7-day plan, sets per muscle against 10, suggested additions | None |
| Patterns | Last sets, rep range, status and next step per lift, headline, 10-day workout row | Steps, resting heart rate and HRV rows |
| Next 2 weeks | 14-day calendar, lifting suggestions | Protein, sleep and HRV cards (no Accept button) |

Sources:
- Workouts and sets: the `workoutHistory` doc, held in `_woHist`. Call
  `_woHistoryCapture()` first, as `renderFitness()` does. Existing sums:
  `workoutSessions`, `workoutSummary`, `workoutTrends`, `workoutCardio` in
  `public/sync-merge.js`.
- The plan: `WO_DAYS`, `WO_TRACKS`, and `state.workoutTracks` for the style chosen
  for each lifting day.
- Energy: `state.moodLog`, matched by local day.
- New sums go in `public/sync-merge.js` as pure functions, with cases in
  `test/sync-merge.test.mjs`.

## Steps

| Step | What | Model, effort | Status |
|---|---|---|---|
| 1 | Arrow and full page, with this week and last workout | Opus 5.6, medium | Done 2026-12-27 |
| 2 | Today tab | Opus 5.6, medium | Done 2026-12-27 |
| 3 | Log tab | Sonnet 5.6, medium | Done 2026-12-27, Joe checked it live |
| 4 | Week coach: the week and sets per muscle | Opus 5.6, high | Done 2026-12-27, Joe checked it live |
| 5 | Week coach: Add buttons (5a saving and syncing, 5b the card and Workout rows) | Opus 5.6, high | Done 2026-12-28, Joe checked it live |
| 6 | Patterns: lift table (6a the rules, 6b the tab) | Opus 5.6, high | Done 2026-12-28, Joe checked it live |
| 7 | Patterns: headline and 10-day row | Sonnet 5.6, medium | Done 2026-12-28, Joe checked it live |
| 8 | Next 2 weeks | Opus 5.6, high | Not started |

### Step 1: arrow and full page
Check: the arrow opens the page and "← Dashboard" closes it, on computer and
phone. The small panel looks the same as before. Projects still opens.

As built: `src/components/FitnessDashboard.jsx`, styles `.fd-*` in `src/app.css`,
z-index 1040. No timeline banner. It redraws when the small panel redraws (it
watches `#fitnessResults`), because a workout sync sends no `centerpost-state-change`.

### Step 2: Today tab
- Headline from the plan ("Rest day. Push workout tomorrow."). Leave out the
  design's resting heart rate sentence. The button opens Workout on that day.
- Eight tiles in the design's order, "n/a" where there is no data, then Food (n/a)
  and the last three workouts.
- "Workouts this week, 1 of 3" counts lifting days against the plan's three, and
  its label says lifting. The small panel counts every workout.

Check: the count and the last three workouts match what Joe did.

As built: `TodayTab` in `FitnessDashboard.jsx`; the count is `workoutLiftDays` in
`sync-merge.js` and counts days, not records. No tab bar yet: add it in step 3.
Today's workout counts as done only once "Workout Completed" is ticked, so logged
sets alone keep the button on today. The Workout screen remembers the last day
opened until a reload, as its own day menu always has.

### Step 3: Log tab
- A button opens the Workout screen on top. Closing it returns to the page.
- Recent cardio table: day, length, incline and speed. Heart rate shows "n/a".

Check: open Workout from the tab, close it, and land back on the tab.

As built: `LogTab` in `FitnessDashboard.jsx`, with a Today/Log tab bar (add each new
tab to `TABS`). The button opens Workout on today's day. The table shows the last
four cardio sessions of every type (Joe, 2026-12-27), with a dash where a type has
no incline or speed. The arrow always opens on Today.

### Step 4: Week coach, the week and sets per muscle
- Monday to Sunday. On a Sunday, show the week that starts the next day, as the
  design does.
- Sets per muscle count the plan's sets, not logged ones, for the styles Joe has
  chosen. Target 10.
- Each exercise counts toward one muscle. That needs its own small list: the first
  word in `muscles` is not enough (trap bar deadlift counts as hamstrings and
  glutes, reverse lunge as quads, clean and press as shoulders). Show Joe the list.

Check: the days match the Workout screen.

As built: `WeekTab` in `FitnessDashboard.jsx`. The muscle list Joe approved is
`WO_MUSCLES` in `legacy.js`; a test fails if a planned exercise is missing from it.
Core, carries, cardio, halo, get-up, windmill and gladiator aren't counted.
`workoutCoachWeek` and `workoutPlanSets` in `sync-merge.js` do the sums. "Each side"
is one set. An exercise swapped on the Workout screen isn't saved, so the planned one
counts. Walk days said "Active recovery" until 2026-12-31, and now say "Movement". The "Optional additions" card comes with step 5.

### Step 5: Week coach, Add buttons
- Suggest sets for muscles under 10, using exercises already in the plan.
- Add saves the choice, tags the day and adds the set rows on the Workout screen
  for that day. Tapping again removes it, but never hides a set already logged.
- Settle first how the saved choice syncs between two devices, with a test for it.
- An older iPhone build won't show the added rows.
- Check whether `docs/legal/consumer-health-data-privacy-policy.md` needs wording
  about suggestions made from workouts. Joe approves any change.

Check: add a set, reload, and see it on the tab and on the Workout screen.

Rules Joe approved (2026-12-28):
- An added set is for that date only. It doesn't repeat the next week.
- One suggestion per muscle under 10, up to 3 extra sets. Biceps and triceps get 1,
  because presses and pulls already work them.
- Only exercises in the plan, on today or a later day that week.
- No walk suggestion: the card only counts sets.

5a as built: `woSetAdd(date, exId, n)` in `legacy.js` saves
`state.workoutAdds['YYYY-MM-DD|exId'] = { n, u }`. Taking sets off saves n 0 and never
deletes the key. `mergeWorkoutAdds` in `sync-merge.js` keeps the newer tap and the
newest 200 keys.

5b as built: `workoutCoach` in `sync-merge.js` picks the suggestions (the muscle's
planned exercise with the fewest sets, earliest first, skipping a day that is ticked).
On the Workout screen `_woAddedHere` finds a day's added sets, using the same week as
Week coach. Three things to know:
- The Workout screen always shows at least 3 rows, so 1 set added to a 2-set exercise
  (biceps, triceps) adds no row. A gold tag marks the note and each added row, because
  Joe could not see the first version's small text (2026-12-28).
- An add for an exercise the day no longer plans (another style was chosen) is ignored
  until that style is chosen again.
- `_renderLogBlock` takes the plan's rows separately, so the "Try 5 lb less help" line
  ignores added sets.

The health privacy page says workouts aren't used to infer anything about health. These
suggestions use only the plan. Step 6 uses logged sets, so look at the wording there.

### Step 6: Patterns, lift table
- Status from the last session: Short when the last set is under the rep range,
  Ready when every set is at the top of it, On track otherwise.
- Next step: Ready adds weight by the rule already in the program (5 lb upper,
  10 lb squat and hinge, one bell size for kettlebells). Short follows the rule
  under Decisions. On track aims for the top of the range.
- Assisted pull-up is reversed: lower help is better, so "lighter" means more help.
  Timed moves are in seconds.
- An exercise outside Joe's current plan has no rep range: show its last sets and
  no status.

Check: three lifts match their "Last time" lines on the Workout screen.

Rules Joe approved (2026-12-28), on top of the ones above:
- About 10% lighter is rounded down to a whole 5 lb. This gives different numbers from
  the design in places, because the design set its own by hand.
- Ready needs every planned set logged. It adds 10 lb to squats, leg press and two-leg
  deadlifts, and 5 lb to the rest, lunges and calves included.
- Assisted pull-up: Ready means 5 lb less help, as the Workout screen says, not the
  design's 10.
- Bodyweight moves get a harder version and holds a longer time. When short, they stay.
- Sets added from Week coach are shown but never change the status.
- Today's sets count once "Workout Completed" is ticked.

6a as built: `workoutLifts(history, today, days, kinds, equip)` in `sync-merge.js`. It
returns each lift's sets, range, status and a `step` code; 6b turns the code into words.
`days` is the seven planned days from Monday (`plannedDay` gives each one's exercises).
A planned lift with no logged sets is not returned. Cardio is left out.

6b as built: `PatternsTab` in `FitnessDashboard.jsx` turns the step codes into words and
shows the date under each lift's last sets. On a phone each lift stacks, so the next step
never sits off to the side. Two things to know:
- The last session counts even when it has only one set, as on the Workout screen. The
  lift then says to do all its sets.
- A third set logged for a 2-set exercise (biceps, triceps) doesn't count.

Joe approved a sentence in section 2 of the health privacy page (2026-12-28): the
suggestion is worked out on the device and never saved. Step 8 must keep that true, or
change the sentence: an accepted card would save something based on it.

### Step 7: Patterns, headline and 10-day row
- The headline names the lifts that are ready for more weight.
- Four rows as designed. Workout is filled. The other three show "n/a".

Check: the workout days are right.

As built: `LiftsHeadline` and `DayStrip` in `FitnessDashboard.jsx`; the days are
`workoutDayStrip` in `sync-merge.js` (ten ending today; lifting wins over cardio,
cardio over recovery). The headline says "ready to step up" when a ready lift is
bodyweight, a hold or assisted. On a phone the row scrolls, starting at today.

### Step 8: Next 2 weeks
- 14 days from the same Monday as Week coach. Lifting cards come from the step 6
  statuses and the step 5 additions. Accept works the way Add does.
- Protein, sleep and HRV cards keep their place and show "n/a", with no Accept.
- Check every research citation against its source before it goes live. Leave out
  any that can't be confirmed.

Check: accepting a card marks the right days and changes the Workout screen.

Rules Joe approved (2026-12-28):
- 8a is the calendar and lifting cards, 8b the protein, sleep and HRV cards. 8b shows
  real numbers from the watch link instead of "n/a", still with no Accept and nothing
  saved. Protein needs a recent weigh-in. Sleep shows the average, high and low of the
  nights the watch was worn in the last 14. It isn't worn every night, so it doesn't wait
  for all 14. HRV shows the 10-day average and whether the last two
  readings were low.
- Up to four weight cards (Short first, then Ready) and two for extra sets.
- Accept covers that exercise's planned days in both weeks, not past or ticked ones.
- The Workout screen shows the target in words. It never fills in the log boxes.
- When a later session changes the suggestion, the accepted one stays until it is taken
  off or the new one is accepted.
- The health privacy page now says a suggestion is saved only if it is accepted.

8a as built: `NextTab` in `FitnessDashboard.jsx`; `workoutNext` in `sync-merge.js` picks
the cards. `woSetTarget(dates, exId, step)` in `legacy.js` saves
`state.workoutTargets['YYYY-MM-DD|exId'] = { do, w, u }`, and taking it off saves do ''.
`mergeWorkoutTargets` follows the same rules as `mergeWorkoutAdds`. Extra sets use
`workoutAdds`, so they show as added in Week coach too. `_renderTarget` draws the gold
line on the Workout screen and hides it when another exercise is swapped in. The Workout
screen only knows this week, so second-week changes show once that week starts.

8b as built: `WatchCards` in `FitnessDashboard.jsx`; `workoutWatchCards` in
`sync-merge.js` does the sums. Protein is 1.6 g per kg of the last weigh-in, to the
nearest 5 g, and "n/a" when that is over 30 days old. HRV is low at 20% or more under
the 10-day average, and needs 5 readings. It judges the last two readings, skipping days
without one. The 20% is our own cut-off, not a study's.

Citations, checked against their abstracts on 2026-12-28:
- Chaves 2024 (PubMed 38286426) and Pelland 2026 (41343037) hold up. Chaves tested the
  legs of untrained young adults and didn't test dropping the weight; the card says so.
- Watson 2015 (26039963), adults need 7 or more hours: its abstract doesn't give the
  number, so that was confirmed on the American Academy of Sleep Medicine's own page.
- Morton 2018 (28698222) holds up, about 1.6 g of protein per kg a day. Düking
  2021 (34489178) is weaker than the design says: no clear gain in performance or
  VO2peak, and only endurance training was studied.

## Workout card on the Today view (2026-12-30)
`TodayWorkoutCard` in `FitnessDashboard.jsx` is a short version of the Today tab on the
dashboard's Today view, shown while the Personal Wellness panel is switched on.
- `renderTodayView()` rebuilds its HTML, so React draws into `window._todayWorkoutBox`
  (made in `App.jsx`) and `renderTodayView()` puts that box back each time.
- It uses the tab's own functions, so a rule changed there changes here.
- `useWatchData(open, quietMs)`: the card asks jarvis at most every 30 minutes and never
  on a timer, except once on a new day. Each request costs a KV write.

## Today tab boxes (2026-12-31)
Joe took the HRV and Weight boxes off the Today tab, and swapped Active calories for
Workout minutes (`workoutMinTile`, the same daily total as the Patterns row, no color). HRV is still on Patterns, Next 2
weeks and the dashboard's Workout card. The weigh-in still sets the protein target.

## Workout minutes on Patterns (2026-12-31)
The last row of the 10-day table: the length of the workouts the watch recorded each day,
added up (`workoutWatchMinutes`). It has no color because there is no rule for it. Joe
asked for the watch's Exercise ring. athletedata has no field for it, and the iPhone app
may not read Apple Health (the privacy documents say so), so Joe chose this instead.

## Day choices (2026-12-31)
Joe wanted to swap days by how their body feels, not by a schedule. The standard week in
`WO_DAYS` (Mon, Wed, Fri Weights; Tue, Thu, Sat Movement; Sun Rest day) is a suggestion.
- The Workout screen has three buttons for the day shown. Weights asks which of the
  three workouts. Weights again, on a lifting day, changes the workout.
- `state.workoutDays['YYYY-MM-DD'] = { t, p, u }` holds a choice, for that date only.
  Never delete a date. `mergeWorkoutDays` follows the rules of `mergeWorkoutAdds`.
- `workoutDayChange` in `sync-merge.js` has the swap rules. An unfinished workout picked
  for another day that week trades days. A finished one stays. A past day never gets one.
- Added sets and accepted weights follow their workout to its new day (`_woSaveDays`).
- Read the plan with `_woDayPlan(date)` or `plannedDay(date)`, never `WO_DAYS` alone.
- "Lifting this week" counts against the lifting days planned after the choices, so a day
  changed to rest doesn't count as missed.
- Workouts saved before keep "Active Recovery" and "MetCon" in their names. The saved
  type is still `recovery`.
- An iPhone build from before this shows the standard week.

## Watch and food data
Built 2026-12-28. See `docs/plans/athletedata-link.md`. The "n/a" column above fills in for
Joe's account once Joe connects it. Step 8's protein, sleep and HRV cards can use
the same numbers.

## Done when
- The arrow opens the page on computer and phone, and all five tabs are there.
- Every number comes from Joe's own data or shows "n/a". No design sample is left.
- An added or accepted set shows on the Workout screen on the right day.
- The iPhone app has it through its own TestFlight build.
