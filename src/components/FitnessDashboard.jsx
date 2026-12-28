import { useCallback, useEffect, useState } from 'react';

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

// The headline, and which day its button opens (none when nothing is planned).
function readPlan(today, sessions) {
  if (!window.WO_DAYS || !window.WO_TRACKS || !window.state) return null;
  const index = dayIndex(today);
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

// The planned week and the sets it gives each muscle. These are the plan's sets, not
// logged ones. An exercise swapped on the Workout screen isn't saved, so it can't count.
function WeekTab() {
  // An older cached sync-merge.js can lack workoutPlanSets.
  const ready = window.WO_DAYS && window.WO_TRACKS && window.WO_MUSCLES && window.state
    && typeof window.workoutPlanSets === 'function';
  if (!ready) return <p className="fit-empty">Your week will show here. Reload the page if it doesn't.</p>;
  const dates = window.workoutCoachWeek(window._woLocalDayKey());
  const days = dates.map((date, i) => ({ date, ...plannedDay(i) }));
  const muscles = window.workoutPlanSets(days.flatMap(d => d.exercises), window.WO_MUSCLES);
  const long = { month: 'long', day: 'numeric' };

  return (
    <>
      <div className="fd-heading">
        <h2>Week coach</h2>
        <span className="fd-note">{dayLabel(dates[0], long)} to {dayLabel(dates[6], long)}</span>
      </div>
      <ul className="fd-week">
        {days.map(d => (
          <li key={d.date} className="fd-card fd-day">
            <span className="fd-note">{dayLabel(d.date, { weekday: 'short' })} {dayLabel(d.date, { day: 'numeric' })}</span>
            <span className="fd-day-plan">{d.name}</span>
          </li>
        ))}
      </ul>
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
                <span className="fd-note">{m.sets} of {SET_TARGET} sets</span>
              </div>
              <div className="fd-bar" aria-hidden="true">
                <div style={{ width: Math.min(100, m.sets / SET_TARGET * 100) + '%' }} />
              </div>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

// A tab is listed only once it is built.
const TABS = [['today', 'Today', TodayTab], ['log', 'Log', LogTab], ['week', 'Week coach', WeekTab]];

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
          <Current />
        </div>
      </div>
    </div>
  );
}
