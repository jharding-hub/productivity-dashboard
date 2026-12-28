import { useCallback, useEffect, useState } from 'react';

// The full Personal Wellness page, opened by the arrow on the small panel
// (docs/plans/fitness-dashboard.md). Read-only. The sums are pure functions in
// public/sync-merge.js, so the page and the panel read workouts the same way.

const NA = 'n/a';
const LIFT_DAYS = 3;   // lifting days a week in WO_DAYS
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
// chosen on the Workout screen: { type, name }.
function plannedDay(index) {
  const day = window.WO_DAYS[index];
  if (day.type === 'walk') return { type: 'walk', name: 'Active recovery' };
  if (day.type !== 'lift') return { type: 'rest', name: 'Rest day' };
  const chosen = (window.state.workoutTracks || {})['ABC'[day.prog]];
  const track = window.WO_TRACKS[chosen] || window.WO_TRACKS.primary;
  return { type: 'lift', name: track.program[day.prog].name.replace(/ \(.*\)$/, '') };
}

// The headline, and which day its button opens (none when nothing is planned).
function readPlan(today, sessions) {
  if (!window.WO_DAYS || !window.WO_TRACKS || !window.state) return null;
  const p = today.split('-');
  const index = (new Date(+p[0], +p[1] - 1, +p[2]).getDay() + 6) % 7;
  const next = (index + 1) % 7;
  const now = plannedDay(index), then = plannedDay(next);
  // Logged sets with no "Workout Completed" tick have no name. That workout may
  // still be going, so it stays today's.
  const done = sessions.some(w => w.date === today
    && (now.type === 'lift' ? w.type === 'lift' && w.name : now.type === 'walk' && w.type !== 'lift'));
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

export default function FitnessDashboard({ open, onClose }) {
  const [_tick, setTick] = useState(0); // only forces a redraw
  const refresh = useCallback(() => setTick(t => t + 1), []);

  // The small panel redraws whenever workouts change, including a sync from
  // another device, and that path doesn't send centerpost-state-change. So watch
  // the panel too, or this page would go stale while it is open. The Workout
  // screen's class changes when it closes, which picks up a new workout style.
  useEffect(() => {
    if (!open) return;
    window.addEventListener('centerpost-state-change', refresh);
    const observer = new MutationObserver(refresh);
    const panel = document.getElementById('fitnessResults');
    if (panel) observer.observe(panel, { childList: true });
    const workout = document.getElementById('workoutModal');
    if (workout) observer.observe(workout, { attributes: true, attributeFilter: ['class'] });
    return () => {
      window.removeEventListener('centerpost-state-change', refresh);
      observer.disconnect();
    };
  }, [open, refresh]);

  useEffect(() => {
    if (!open) return;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = ''; };
  }, [open]);

  if (!open) return null;

  return (
    <div className="fd-page" role="dialog" aria-modal="true" aria-label="Personal Wellness">
      <div className="fd-header pd-topbar">
        <button type="button" className="fd-back" onClick={onClose}>
          <span aria-hidden="true">←</span> Dashboard
        </button>
        <h1 className="fd-title">Personal Wellness</h1>
      </div>
      <div className="fd-body"><div className="fd-inner"><TodayTab /></div></div>
    </div>
  );
}
