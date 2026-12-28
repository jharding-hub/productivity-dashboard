import { useCallback, useEffect, useRef, useState } from 'react';

// The full Personal Wellness page, opened by the arrow on the small panel
// (docs/plans/fitness-dashboard.md). Read-only. The sums are pure functions in
// public/sync-merge.js, so the page and the panel read workouts the same way.

const NA = 'n/a';
const LIFT_DAYS = 3;   // lifting days a week in WO_DAYS
const SET_TARGET = 10; // sets a week for each muscle
const ENERGY = { high: 'High', good: 'Good', low: 'Low', crashed: 'Crash' };   // as in EnergyMoodModal

// { sessions, days } or null while this account's workouts aren't loaded.
function readWorkouts(today) {
  // An older cached sync-merge.js can lack workoutLiftDays.
  if (typeof window.workoutLiftDays !== 'function' || typeof window._woHistoryCapture !== 'function') return null;
  // Brings the history up to date first. False = state isn't this account's yet.
  if (!window._woHistoryCapture()) return null;
  return {
    sessions: window.workoutSessions(window._woHist).filter(w => w.date <= today),
    days: window.workoutLiftDays(window._woHist, today),
  };
}

function dayLabel(ymd, opts = { weekday: 'short', month: 'short', day: 'numeric' }) {
  const p = ymd.split('-');
  return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString(undefined, opts);
}

// One planned day by its place in WO_DAYS (0 = Monday), named for the style
// chosen on the Workout screen: { type, name, exercises }.
function plannedDay(index) {
  const day = window.WO_DAYS[index];
  if (day.type === 'walk') return { type: 'walk', name: 'Active recovery', exercises: [] };
  if (day.type !== 'lift') return { type: 'rest', name: 'Rest day', exercises: [] };
  const chosen = (window.state.workoutTracks || {})['ABC'[day.prog]];
  const track = window.WO_TRACKS[chosen] || window.WO_TRACKS.primary;
  const program = track.program[day.prog];
  return { type: 'lift', name: program.name.replace(/ \(.*\)$/, ''), exercises: program.exercises };
}

// Today's place in WO_DAYS (0 = Monday).
function dayIndex(ymd) {
  const p = ymd.split('-');
  return (new Date(+p[0], +p[1] - 1, +p[2]).getDay() + 6) % 7;
}

// Logged sets with no "Workout Completed" tick have no name. That workout may
// still be going, so it isn't done.
function liftDone(sessions, date) {
  return sessions.some(w => w.date === date && w.type === 'lift' && w.name);
}

// The headline, and which day its button opens (none when nothing is planned).
function readPlan(today, sessions) {
  if (!window.WO_DAYS || !window.WO_TRACKS || !window.state) return null;
  const index = dayIndex(today);
  const next = (index + 1) % 7;
  const now = plannedDay(index), then = plannedDay(next);
  const done = now.type === 'lift' ? liftDone(sessions, today) : now.type === 'walk' && sessions.some(w => w.date === today && w.type !== 'lift');
  const first = now.type === 'rest' ? 'Rest day.' : now.name + (done ? ' done.' : ' today.');
  const open = now.type !== 'rest' && !done ? { index, text: "See today's workout" }
    : then.type !== 'rest' ? { index: next, text: "See tomorrow's workout" } : null;
  return { headline: first + ' ' + then.name + ' tomorrow.', open };
}

function openWorkout(index) {
  window.woSetDay(index);
  window.openWorkoutModal();
}

function sessionName(w) {
  if (w.type === 'lift') return 'lifting';
  if (w.type === 'recovery') return 'active recovery';
  return w.name.replace(/^Cardio: /, '').toLowerCase() || 'cardio';
}

function Tile({ name, value = NA, note }) {
  return (
    <div className="fd-card fd-tile">
      <h3 className="fd-tile-name">{name}</h3>
      <div className={'fd-tile-value' + (value === NA ? ' is-na' : '')}>{value}</div>
      {note && <div className="fd-note">{note}</div>}
    </div>
  );
}

function TodayTab() {
  const today = window._woLocalDayKey();
  const workouts = readWorkouts(today);
  const sessions = workouts ? workouts.sessions : [];
  const plan = readPlan(today, sessions);
  // Check-ins are saved under todayStr(), so look them up the same way.
  const checkin = ((window.state && window.state.moodLog) || []).find(e => e.date === window.todayStr());
  const energy = checkin && ENERGY[checkin.energy];

  return (
    <>
      <div className="fd-heading">
        <h2>Today</h2>
        <span className="fd-note">{dayLabel(today, { weekday: 'long', month: 'long', day: 'numeric' })}</span>
      </div>
      {plan && (
        <div className="fd-card fd-hero">
          <div className="fd-headline">{plan.headline}</div>
          {plan.open && (
            <button type="button" className="btn btn-accent fd-hero-btn" onClick={() => openWorkout(plan.open.index)}>
              {plan.open.text}
            </button>
          )}
        </div>
      )}
      <div className="fd-tiles">
        <Tile name="Sleep" />
        <Tile name="HRV" />
        <Tile name="Resting heart rate" />
        <Tile name="Energy check-in" value={energy || 'Not logged today'} />
        <Tile name="Steps" />
        <Tile name="Active calories" />
        <Tile
          name="Lifting workouts this week"
          value={workouts ? workouts.days.week + ' of ' + LIFT_DAYS : NA}
          note={workouts && 'Last week: ' + workouts.days.last + ' of ' + LIFT_DAYS}
        />
        <Tile name="Weight" />
      </div>
      <div className="fd-pair">
        <section className="fd-card">
          <h3 className="fd-card-title">Food today</h3>
          <div className="fd-tile-value is-na">{NA}</div>
        </section>
        <section className="fd-card">
          <h3 className="fd-card-title">Last three workouts</h3>
          {sessions.length ? (
            <ul className="fd-list">
              {sessions.slice(0, 3).map((w, i) => (
                <li key={w.date + w.type + i}>
                  <span>{dayLabel(w.date)}, {sessionName(w)}</span>
                  <span className="fd-note">{w.min ? w.min + ' min' : 'No length'}, average heart rate {NA}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="fit-empty">Your workouts will show here.</p>
          )}
        </section>
      </div>
    </>
  );
}

// Incline and speed as typed. A dash when this cardio type records neither.
function inclineAndSpeed(cardio) {
  const type = cardio && window.WO_CARDIO && window.WO_CARDIO[cardio.type];
  if (!type || !type.fields.some(f => f[0] === 'inc' || f[0] === 'mph')) return '—';
  const out = [];
  // The elliptical's incline is a machine setting, not a percentage.
  if (cardio.inc) out.push(cardio.type === 'cardio_elliptical' ? 'incline ' + cardio.inc : cardio.inc + '%');
  if (cardio.mph) out.push(cardio.mph + ' mph');
  return out.join(', ') || 'Not logged';
}

function LogTab() {
  const today = window._woLocalDayKey();
  const workouts = readWorkouts(today);
  const recent = (workouts ? workouts.sessions : []).filter(w => w.type === 'cardio').slice(0, 4);

  return (
    <>
      <div className="fd-heading">
        <h2>Log</h2>
        <span className="fd-note">Lifting and cardio are logged on the Workout screen.</span>
      </div>
      {window.WO_DAYS && (
        <button type="button" className="btn btn-accent fd-hero-btn fd-log-btn" onClick={() => openWorkout(dayIndex(today))}>
          Open Workout
        </button>
      )}
      <section className="fd-card">
        <h3 className="fd-card-title">Average heart rate</h3>
        <div className="fd-tile-value is-na">{NA}</div>
      </section>
      <section className="fd-card">
        <h3 className="fd-card-title">Recent cardio</h3>
        {recent.length ? (
          <div className="fd-scroll">
            <table className="fd-table">
              <thead>
                <tr>
                  <th scope="col">Day</th>
                  <th scope="col">Type</th>
                  <th scope="col">Length</th>
                  <th scope="col">Average heart rate</th>
                  <th scope="col">Peak</th>
                  <th scope="col">Incline and speed</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((w, i) => (
                  <tr key={w.date + w.name + i}>
                    <th scope="row">{dayLabel(w.date)}</th>
                    <td>{w.name.replace(/^Cardio: /, '') || 'Cardio'}</td>
                    <td>{w.min ? w.min + ' min' : 'No length'}</td>
                    <td className="fd-note">{NA}</td>
                    <td className="fd-note">{NA}</td>
                    <td>{inclineAndSpeed(w.cardio)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="fit-empty">Your cardio sessions will show here.</p>
        )}
      </section>
    </>
  );
}

const setCount = n => n + (n === 1 ? ' more set' : ' more sets');

// The planned week, the sets it gives each muscle, and extra sets to add. These are
// the plan's sets, not logged ones. An exercise swapped on the Workout screen isn't
// saved, so it can't count.
function WeekTab({ refresh }) {
  // An older cached sync-merge.js can lack workoutCoach.
  const ready = window.WO_DAYS && window.WO_TRACKS && window.WO_MUSCLES && window.state
    && typeof window.workoutCoach === 'function';
  if (!ready) return <p className="fit-empty">Your week will show here. Reload the page if it doesn't.</p>;
  const today = window._woLocalDayKey();
  const dates = window.workoutCoachWeek(today);
  const workouts = readWorkouts(today);
  const sessions = workouts ? workouts.sessions : [];
  const days = dates.map((date, i) => ({ date, done: liftDone(sessions, date), ...plannedDay(i) }));
  const { muscles, tags, ideas } = window.workoutCoach(days, window.WO_MUSCLES, window.state.workoutAdds, today, SET_TARGET);
  const exName = id => window.WO_EXERCISES[id].name;
  const toggle = idea => {
    window.woSetAdd(idea.date, idea.ex, idea.on ? 0 : idea.n);
    refresh();
  };
  const long = { month: 'long', day: 'numeric' };

  return (
    <>
      <div className="fd-heading">
        <h2>Week coach</h2>
        <span className="fd-note">{dayLabel(dates[0], long)} to {dayLabel(dates[6], long)}</span>
      </div>
      <ul className="fd-week">
        {days.map(d => (
          <li key={d.date} className={'fd-card fd-day' + (tags.some(t => t.date === d.date) ? ' has-adds' : '')}>
            <span className="fd-note">{dayLabel(d.date, { weekday: 'short' })} {dayLabel(d.date, { day: 'numeric' })}</span>
            <span className="fd-day-plan">{d.name}</span>
            {tags.filter(t => t.date === d.date).map(t => (
              <span key={t.ex} className="fd-day-tag">{exName(t.ex)}, {setCount(t.n)}</span>
            ))}
          </li>
        ))}
      </ul>
      <div className="fd-pair">
        <section className="fd-card">
          <h3 className="fd-card-title">Sets your current plan gives each muscle</h3>
          <p className="fd-note fd-sets-note">
            Sets a week, against a target of {SET_TARGET}. Each exercise counts toward one muscle. Core, carries and cardio aren't counted.
          </p>
          <ul className="fd-sets">
            {muscles.map(m => (
              <li key={m.name}>
                <div className="fd-sets-row">
                  <span>{m.name}</span>
                  <span className="fd-note">{m.sets + m.added} of {SET_TARGET} sets{m.added > 0 && ', ' + m.added + ' added'}</span>
                </div>
                <div className="fd-bar" aria-hidden="true">
                  <div style={{ width: Math.min(100, m.sets / SET_TARGET * 100) + '%' }} />
                  <div className="is-added" style={{ width: Math.min(m.added, Math.max(0, SET_TARGET - m.sets)) / SET_TARGET * 100 + '%' }} />
                </div>
              </li>
            ))}
          </ul>
        </section>
        <section className="fd-card">
          <h3 className="fd-card-title">Optional additions</h3>
          <p className="fd-note fd-sets-note">
            Your workouts stay as they are unless you add one. Each one is for that day only.
          </p>
          {ideas.length ? (
            <ul className="fd-list">
              {ideas.map(i => (
                <li key={i.date + i.ex} className="fd-idea">
                  <div>
                    <div className="fd-idea-title">{exName(i.ex)}, {setCount(i.n)}</div>
                    <div className="fd-note">
                      {dayLabel(i.date, { weekday: 'long' })}. Takes {i.muscle.toLowerCase()} from {i.from} sets to {i.from + i.n}.
                    </div>
                  </div>
                  <button
                    type="button"
                    className={'fd-add' + (i.on ? ' is-on' : '')}
                    aria-pressed={i.on}
                    aria-label={'Add ' + exName(i.ex) + ', ' + setCount(i.n) + ', ' + dayLabel(i.date, { weekday: 'long' })}
                    title={i.on ? 'Tap to take it off' : undefined}
                    onClick={() => toggle(i)}
                  >
                    {i.on ? '✓ Added' : 'Add'}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="fit-empty">Nothing to add for the rest of this week.</p>
          )}
        </section>
      </div>
    </>
  );
}

const STATUS = { short: 'Short', track: 'On track', ready: 'Ready' };

// The last sets as on the Workout screen: "100 × 8, 8, 7", or "90 × 8, 100 × 6"
// when the weight changed (each set stays on one line). No weight typed: just the
// reps, or seconds for a hold.
function setsText({ sets, help, timed }) {
  const unit = help ? ' lb of help' : '';
  const reps = sets.map(s => s.r).join(', ');
  if (sets.every(s => s.w === null)) return reps + (timed ? ' sec' : ' reps');
  const text = sets.every(s => s.w === sets[0].w)
    ? sets[0].w + unit + ' × ' + reps
    : sets.map(s => (s.w === null ? '?' : s.w) + unit + '\u00a0×\u00a0' + s.r).join(', ');
  return text + (timed ? ' sec' : '');
}

function rangeText({ range, timed }) {
  if (!range) return '—';
  return (range.lo === range.hi ? range.lo : range.lo + ' to ' + range.hi) + (timed ? ' sec' : '');
}

// The step codes from workoutLifts, in words.
function stepText({ step, eq, help, timed }) {
  const { w, r } = step;
  const lb = w + (help ? ' lb of help' : '');
  const goal = timed ? 'reach ' + r + ' sec' : 'get ' + r;
  switch (step.do) {
    case 'stay': return w === null ? 'Stay with it until you ' + goal : 'Stay at ' + lb + ' until you ' + goal;
    case 'lighter':
      if (w !== null) return (help ? 'Go up to ' : 'Drop to ') + lb;
      if (eq === 'Kettlebell') return 'Go down one kettlebell';
      return help ? 'Use about 10% more help' : 'Go about 10% lighter';
    case 'aim': return 'Aim for ' + r + (timed ? ' sec' : '') + ' on every set';
    case 'allSets': return 'Do all ' + r + ' sets';
    case 'heavier':
      if (w !== null) return 'Go up to ' + lb;
      return eq === 'Kettlebell' ? 'Go up one kettlebell' : 'Go up a little in weight';
    case 'lessHelp':
      if (w === null) return 'Use 5 lb less help';
      return w ? 'Drop to ' + lb : 'Try it with no help';
    case 'longer': return 'Go for longer';
    default: return 'Try a harder version';
  }
}

// "A", "A and B", "A, B and C".
function joinNames(names) {
  return names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
}

// Which lifts are ready, then how many fell short.
function LiftsHeadline({ lifts }) {
  const rated = lifts.filter(l => l.status);
  if (!rated.length) return null;
  const ready = rated.filter(l => l.status === 'ready');
  const short = rated.filter(l => l.status === 'short').length;
  // Bodyweight moves, holds and assisted pull-ups step up without adding weight.
  const what = ready.every(l => l.step.do === 'heavier') ? 'for more weight' : 'to step up';
  const names = joinNames(ready.map((l, i) => {
    const name = window.WO_EXERCISES[l.ex].name;
    return i ? name.charAt(0).toLowerCase() + name.slice(1) : name;
  }));
  return (
    <div className="fd-card">
      <div className="fd-headline">
        {ready.length ? names + (ready.length === 1 ? ' is' : ' are') + ' ready ' + what + '.' : 'No lift is ready to step up yet.'}
      </div>
      {short > 0 && (
        <p className="fd-note fd-headline-note">
          {short} of your {rated.length} {rated.length === 1 ? 'lift' : 'lifts'} fell short of the rep range on the last set.
          For those, get the reps before you add weight.
          {rated.some(l => l.help) && ' On assisted pull-ups, a lower number means progress.'}
        </p>
      )}
    </div>
  );
}

const DAY_COUNT = 10;
const DAY_KIND = { lift: 'Lift', cardio: 'Cardio', recovery: 'Recovery' };
const NA_LANES = ['Steps', 'Resting heart rate', 'HRV']; // Centerpost can't read these yet

// The last ten days. history is null until this account's workouts are loaded.
function DayStrip({ today }) {
  const scroller = useRef(null);
  // On a narrow screen, open on the newest days.
  useEffect(() => {
    if (scroller.current) scroller.current.scrollLeft = scroller.current.scrollWidth;
  }, []);
  const days = window.workoutDayStrip(window._woHist, today, DAY_COUNT);
  const month = { month: 'long', day: 'numeric' };
  return (
    <section className="fd-card">
      <h3 className="fd-card-title">{dayLabel(days[0].date, month) + ' to ' + dayLabel(today, month)}</h3>
      <div className="fd-scroll" ref={scroller}>
        <table className="fd-strip">
          <thead>
            <tr>
              <td />
              {days.map(d => <th key={d.date} scope="col">{dayLabel(d.date, { weekday: 'short', day: 'numeric' })}</th>)}
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Workout</th>
              {days.map(d => <td key={d.date} className={d.type ? 'is-on' : undefined}>{DAY_KIND[d.type]}</td>)}
            </tr>
            {NA_LANES.map(name => (
              <tr key={name}>
                <th scope="row">{name}</th>
                <td colSpan={DAY_COUNT}>{NA}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// Where each lift stands after its last session. The rules are in workoutLifts.
function PatternsTab() {
  // An older cached sync-merge.js can lack workoutLifts.
  const ready = window.WO_DAYS && window.WO_TRACKS && window.WO_EXERCISES && window.state
    && typeof window.workoutLifts === 'function' && typeof window._woEquip === 'function';
  const today = ready && window._woLocalDayKey();
  const loaded = ready && readWorkouts(today);
  const days = ready ? window.WO_DAYS.map((_, i) => plannedDay(i)) : [];
  const lifts = loaded ? window.workoutLifts(window._woHist, today, days, window.WO_EXERCISES, window._woEquip) : [];
  const planned = ex => days.some(d => d.exercises.some(e => e.id === ex));

  return (
    <>
      <div className="fd-heading">
        <h2>Patterns</h2>
        <span className="fd-note">Your last logged workouts</span>
      </div>
      <LiftsHeadline lifts={lifts} />
      <section className="fd-card">
        <h3 className="fd-card-title">Where each lift stands</h3>
        {lifts.length ? (
          <table className="fd-table fd-lifts">
            <thead>
              <tr>
                <th scope="col">Exercise</th>
                <th scope="col">Equipment</th>
                <th scope="col">Last time, lb and reps</th>
                <th scope="col">Rep range</th>
                <th scope="col">Next step</th>
              </tr>
            </thead>
            <tbody>
              {lifts.map(l => (
                <tr key={l.ex}>
                  <th scope="row">{window.WO_EXERCISES[l.ex].name}</th>
                  <td className="fd-lift-eq">{l.eq}</td>
                  <td className="fd-lift-sets">
                    {setsText(l)}
                    <div className="fd-note">{dayLabel(l.date, { month: 'short', day: 'numeric' })}</div>
                  </td>
                  <td className="fd-lift-range">{rangeText(l)}</td>
                  <td className="fd-lift-next">
                    {l.status ? (
                      <>
                        <div className={'fd-status is-' + l.status}>{STATUS[l.status]}</div>
                        {stepText(l)}
                      </>
                    ) : (
                      <span className="fd-note">{planned(l.ex) ? 'No rep range in your plan' : 'Not in your current plan'}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="fit-empty">
            {loaded ? 'Log sets on the Workout screen and each lift will show here.' : "Your lifts will show here. Reload the page if they don't."}
          </p>
        )}
      </section>
      {loaded && typeof window.workoutDayStrip === 'function' && <DayStrip today={today} />}
    </>
  );
}

// A tab is listed only once it is built.
const TABS = [['today', 'Today', TodayTab], ['log', 'Log', LogTab], ['week', 'Week coach', WeekTab], ['patterns', 'Patterns', PatternsTab]];

export default function FitnessDashboard({ open, onClose }) {
  const [_tick, setTick] = useState(0); // only forces a redraw
  const [tab, setTab] = useState('today');
  const refresh = useCallback(() => setTick(t => t + 1), []);

  // The small panel redraws whenever workouts change, including a sync from
  // another device, and that path doesn't send centerpost-state-change. So watch
  // the panel too, or this page would go stale while it is open. The Workout
  // screen's class changes when it closes, which picks up a new workout style.
  useEffect(() => {
    if (!open) return;
    window.addEventListener('centerpost-state-change', refresh);
    window.addEventListener('centerpost-workout-sync', refresh);
    const observer = new MutationObserver(refresh);
    const panel = document.getElementById('fitnessResults');
    if (panel) observer.observe(panel, { childList: true });
    const workout = document.getElementById('workoutModal');
    if (workout) observer.observe(workout, { attributes: true, attributeFilter: ['class'] });
    return () => {
      window.removeEventListener('centerpost-state-change', refresh);
      window.removeEventListener('centerpost-workout-sync', refresh);
      observer.disconnect();
    };
  }, [open, refresh]);

  useEffect(() => {
    if (!open) return;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = ''; };
  }, [open]);

  if (!open) return null;

  const Current = TABS.find(t => t[0] === tab)[2];
  // The arrow always opens on Today.
  const close = () => { setTab('today'); onClose(); };

  return (
    <div className="fd-page" role="dialog" aria-modal="true" aria-label="Personal Wellness">
      <div className="fd-header pd-topbar">
        <button type="button" className="fd-back" onClick={close}>
          <span aria-hidden="true">←</span> Dashboard
        </button>
        <h1 className="fd-title">Personal Wellness</h1>
      </div>
      <div className="fd-body">
        <div className="fd-inner">
          <nav className="fd-tabs" aria-label="Personal Wellness sections">
            {TABS.map(([id, label]) => (
              <button type="button" key={id} className="fd-tab" aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </nav>
          <Current refresh={refresh} />
        </div>
      </div>
    </div>
  );
}
