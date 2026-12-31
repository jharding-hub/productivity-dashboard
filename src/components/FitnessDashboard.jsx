import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { connectWatch, useWatchData } from '../watchData';

// The full Personal Wellness page, opened by the arrow on the small panel
// (docs/plans/fitness-dashboard.md). Read-only. The sums are pure functions in
// public/sync-merge.js, so the page and the panel read workouts the same way.

const NA = 'n/a';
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

// What is planned on a date (YYYY-MM-DD), with the user's own choice for that day,
// named for the style chosen on the Workout screen: { type, name, exercises }.
function plannedDay(date) {
  // An older cached legacy.js can lack _woDayPlan.
  return dayPlan(window._woDayPlan ? window._woDayPlan(date) : window.WO_DAYS[dayIndex(date)]);
}
// day = { type, prog }
function dayPlan(day) {
  if (day.type === 'walk') return { type: 'walk', name: 'Movement', exercises: [] };
  if (day.type !== 'lift') return { type: 'rest', name: 'Rest day', exercises: [] };
  const chosen = (window.state.workoutTracks || {})['ABC'[day.prog]];
  const track = window.WO_TRACKS[chosen] || window.WO_TRACKS.primary;
  const program = track.program[day.prog];
  return { type: 'lift', name: program.name.replace(/ \(.*\)$/, ''), exercises: program.exercises };
}

// Every lift of a week's plan. The standard week comes last, so a workout taken off
// this week still has its rep ranges.
const liftPlan = days => days.concat(window.WO_DAYS.map(dayPlan));

// The date a number of days after another.
function addDays(ymd, n) {
  const p = ymd.split('-');
  return window._woLocalDayKey(new Date(+p[0], +p[1] - 1, +p[2] + n));
}

// Lifting days planned from one date up to, not including, another.
function liftDays(from, to) {
  let n = 0;
  for (let d = from; d < to; d = addDays(d, 1)) if (plannedDay(d).type === 'lift') n++;
  return n;
}

// "1 of 3" for this week, or for the one before: lifting days done, of those planned.
function liftCount(workouts, today, last) {
  const monday = addDays(today, -dayIndex(today) - (last ? 7 : 0));
  const done = last ? workouts.days.last : workouts.days.week;
  return done + ' of ' + Math.max(done, liftDays(monday, addDays(monday, 7)));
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
  const now = plannedDay(today), then = plannedDay(addDays(today, 1));
  const done = now.type === 'lift' ? liftDone(sessions, today) : now.type === 'walk' && sessions.some(w => w.date === today && w.type !== 'lift');
  const first = now.type === 'rest' ? 'Rest day.' : now.name + (done ? ' done.' : ' today.');
  const open = now.type !== 'rest' && !done ? { index, text: "See today's workout" }
    : then.type !== 'rest' ? { index: next, text: "See tomorrow's workout" } : null;
  return { headline: first + ' ' + then.name + ' tomorrow.', open, done };
}

function openWorkout(index) {
  window.woSetDay(index);
  window.openWorkoutModal();
}

function sessionName(w) {
  if (w.type === 'lift') return 'lifting';
  if (w.type === 'recovery') return 'movement';
  return w.name.replace(/^Cardio: /, '').toLowerCase() || 'cardio';
}

// ── Watch and food numbers ──
// watch.data is undefined until they load, and always for accounts with no link:
// then everything shows "n/a". A part that failed is null and named in `failed`.
const DATE = { month: 'short', day: 'numeric' };

// Copper, blue and gray say the type of day (see app.css). A walk is cardio.
const dayClass = type => 'day-' + (type === 'lift' ? 'lift' : type === 'rest' ? 'rest' : 'cardio');

// ── Status colors ──
// The rules are in public/workout-status.js. An older cached copy has none.
const rate = (name, ...args) => (window.wellnessStatus ? window.wellnessStatus[name](...args) : '');
// The outline of a rated box, or a dashed one when there is nothing to rate.
const outline = st => ' fd-rated ' + (st ? 'status-' + st : 'is-unrated');

// The Workout screen's icons and screen reader labels (WO_STATUS in legacy.js).
function StatusIcon({ st }) {
  const info = window.WO_STATUS && window.WO_STATUS[st];
  if (!info) return null;
  return (
    <svg className="status-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"
      strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={info[0]}>
      <path d={info[1]} />
    </svg>
  );
}

// A small square with the icon alone. Nothing when there is no rating.
function Mark({ st }) {
  return st ? <span className={'status-label fd-mark status-' + st}><StatusIcon st={st} /></span> : null;
}

// A page's main message with its icon. The card around it takes the outline.
function Verdict({ st, children }) {
  return (
    <div className="fd-verdict">
      <Mark st={st} />
      <div className="fd-verdict-text">{children}</div>
    </div>
  );
}
const hours = min => Math.floor(min / 60) + 'h ' + (min % 60) + 'm';
const count = n => n.toLocaleString();

function when(ymd, today) {
  if (ymd === today) return 'Today';
  const p = today.split('-');
  const y = new Date(+p[0], +p[1] - 1, +p[2] - 1);
  const yesterday = y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0') + '-' + String(y.getDate()).padStart(2, '0');
  return ymd === yesterday ? 'Yesterday' : dayLabel(ymd, DATE);
}

// The newest reading of one number, with its day and the 30-day average.
function latestTile(days, field, unit, today) {
  if (!days) return {};
  const have = days.filter(d => d[field] !== null);
  if (!have.length) return { value: 'Not synced' };
  const last = have[have.length - 1];
  const avg = Math.round(have.reduce((sum, d) => sum + d[field], 0) / have.length);
  const day = when(last.date, today);
  return { value: last[field] + ' ' + unit, day, note: day + '. 30-day average is ' + avg };
}

// A number that only means something for today, or the last day that has one.
function todayTile(days, field, text, today, note) {
  if (!days) return {};
  const have = days.filter(d => d[field] !== null);
  const last = have[have.length - 1];
  if (last && last.date === today) return { value: text(last[field]), note };
  return { value: 'Not synced', note: last && 'Last: ' + text(last[field]) + ', ' + dayLabel(last.date, DATE) };
}

// Minutes of the workouts the watch recorded today, or the last day that has some.
function workoutMinTile(data, today) {
  const byDate = laneByDate(data, 'workoutMin');
  if (!byDate) return {};
  if (byDate[today]) return { value: byDate[today] + ' min', note: 'So far today' };
  const last = Object.keys(byDate).filter(d => d < today).sort().pop();
  return { value: 'None yet today', note: last && 'Last: ' + byDate[last] + ' min, ' + dayLabel(last, DATE) };
}

function Food({ data, target }) {
  if (!data || data.failed.includes('food')) return <div className="fd-tile-value is-na">{NA}</div>;
  const f = data.food;
  if (!f || f.calories === null) {
    return (
      <>
        <div className="fd-tile-value">Nothing logged yet</div>
        <p className="fd-note fd-food-note">Calories, protein, carbs and fat fill in here once you log in MyFitnessPal.</p>
      </>
    );
  }
  const grams = [['Protein', f.protein], ['carbs', f.carbs], ['fat', f.fat]].filter(g => g[1] !== null);
  const st = rate('protein', f.protein, target);
  return (
    <>
      <div className="fd-tile-value">{count(f.calories)} calories</div>
      <p className="fd-note fd-food-note">
        {grams.map(([name, g], i) => (
          <Fragment key={name}>
            {i > 0 && ', '}
            {name === 'Protein' && st
              ? <span className={'status-label status-' + st}>{name} {g} g<StatusIcon st={st} /></span>
              : name + ' ' + g + ' g'}
          </Fragment>
        ))}
      </p>
    </>
  );
}

// Heart rate for each session, in the same order.
function readHeart(sessions, watch) {
  // An older cached sync-merge.js can lack workoutHeart.
  if (!watch.data || typeof window.workoutHeart !== 'function') return sessions.map(() => null);
  return window.workoutHeart(sessions, watch.data.workouts);
}

// Why each session has no heart rate, in the same order. '' when it has one, or
// when the watch numbers aren't here to say.
const WATCH_DAYS = 60;   // how far back jarvis asks (WORKOUT_DAYS)
function readHeartGaps(sessions, watch, today) {
  if (!watch.data || !watch.data.workouts || typeof window.workoutWatchMatch !== 'function') return sessions.map(() => '');
  const p = today.split('-');
  const first = window._woLocalDayKey(new Date(+p[0], +p[1] - 1, +p[2] - WATCH_DAYS + 1));
  return window.workoutWatchMatch(sessions, watch.data.workouts).map((m, i) => {
    if (sessions[i].date < first) return 'Over ' + WATCH_DAYS + ' days ago';
    if (!m.worn) return 'No watch workout found';
    if (m.logged !== m.worn) return m.logged + (m.logged === 1 ? ' entry, ' : ' entries, ') + m.worn + ' watch workout' + (m.worn === 1 ? '' : 's');
    return m.match.avgHr ? '' : 'Not recorded';
  });
}

// Shown to the owner only, while athletedata isn't connected.
function ConnectCard() {
  const [status, setStatus] = useState(''); // '' | 'busy' | 'failed'
  const go = async () => {
    setStatus('busy');
    if (!(await connectWatch())) setStatus('failed');
  };
  return (
    <div className="fd-card fd-hero">
      <div className="fd-connect-text">
        <h3 className="fd-card-title">Connect athletedata</h3>
        <div className="fd-note" role="status">
          {status === 'failed' ? "Couldn't reach athletedata. Try again in a minute."
            : 'Fills in your watch and food numbers. Centerpost can only read them.'}
        </div>
      </div>
      <button type="button" className="btn btn-accent fd-hero-btn" disabled={status === 'busy'} onClick={go}>
        {status === 'busy' ? 'Opening…' : 'Connect'}
      </button>
    </div>
  );
}

const clock = at => new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

// How old the watch and food numbers are, and a button to ask again. "Watch data
// from" is when the phone last sent data; "Checked" is when this page last asked.
function WatchNote({ watch }) {
  if (!watch.data && !watch.error) return null; // still loading, or no link
  const asOf = watch.data && watch.data.asOf && new Date(watch.data.asOf);
  const sameDay = asOf && asOf.toDateString() === new Date().toDateString();
  return (
    <span className="fd-watch">
      {watch.error ? (
        <span className="fd-note" role="status">
          {watch.data ? "Couldn't update. These numbers are from " + clock(watch.at) + '.' : "Watch and food numbers couldn't load."}
        </span>
      ) : (
        <span className="fd-note">
          {asOf && 'Watch data from ' + (sameDay ? '' : asOf.toLocaleDateString(undefined, DATE) + ', ') + clock(asOf) + '. '}
          Checked {clock(watch.at)}
        </span>
      )}
      <button type="button" className="btn fd-refresh" aria-busy={!!watch.busy} onClick={watch.reload}>
        {watch.busy ? 'Checking…' : 'Refresh'}
      </button>
    </span>
  );
}

function Tile({ name, value = NA, note, status }) {
  return (
    <div className={'fd-card fd-tile' + outline(status)}>
      <h3 className="color-bar fd-tile-name">{name}<StatusIcon st={status} /></h3>
      <div className={'fd-tile-value' + (value === NA ? ' is-na' : '')}>{value}</div>
      {note && <div className="fd-note">{note}</div>}
    </div>
  );
}

// One field's readings from the watch on every day but `date`.
const readingsBut = (days, field, date) => days.filter(d => d.date !== date).map(d => d[field]);

// The status of each Today box. A box with nothing to rate gets ''.
function todayStatus(days, today, workouts, energy) {
  const now = (days && days.find(d => d.date === today)) || {};
  // The newest reading, against every other day's.
  const usual = (field, lowerIsBetter) => {
    const last = days && days.filter(d => d[field] !== null).pop();
    return last ? rate('usual', last[field], readingsBut(days, field, last.date), lowerIsBetter) : '';
  };
  const due = window.WO_DAYS ? liftDays(addDays(today, -dayIndex(today)), today) : 0;
  return {
    sleep: rate('sleep', now.sleepMin),
    hrv: usual('hrv', false),
    restingHr: usual('restingHr', true),
    energy: rate('energy', energy),
    steps: rate('steps', now.steps),
    week: workouts ? rate('week', workouts.days.week, due) : '',
  };
}

function TodayTab({ watch }) {
  const today = window._woLocalDayKey();
  const workouts = readWorkouts(today);
  const sessions = workouts ? workouts.sessions : [];
  const plan = readPlan(today, sessions);
  // Check-ins are saved under todayStr(), so look them up the same way.
  const checkin = ((window.state && window.state.moodLog) || []).find(e => e.date === window.todayStr());
  const energy = checkin && ENERGY[checkin.energy];
  const days = watch.data && watch.data.days;
  const heart = readHeart(sessions, watch);
  const gaps = readHeartGaps(sessions, watch, today);
  const st = todayStatus(days, today, workouts, checkin && checkin.energy);
  const cards = watch.data && typeof window.workoutWatchCards === 'function' ? window.workoutWatchCards(watch.data, today) : {};

  return (
    <>
      <div className="fd-heading">
        <h2>Today</h2>
        <span className="fd-note">{dayLabel(today, { weekday: 'long', month: 'long', day: 'numeric' })}</span>
        <WatchNote watch={watch} />
      </div>
      {watch.connect && <ConnectCard />}
      {plan && (
        <div className={'fd-card fd-hero' + outline(plan.done ? 'good' : '')}>
          <Verdict st={plan.done ? 'good' : ''}>
            <div className="fd-headline">{plan.headline}</div>
          </Verdict>
          {plan.open && (
            <button type="button" className="btn btn-accent fd-hero-btn" onClick={() => openWorkout(plan.open.index)}>
              {plan.open.text}
            </button>
          )}
        </div>
      )}
      <div className="fd-tiles">
        <Tile name="Sleep" status={st.sleep} {...todayTile(days, 'sleepMin', hours, today, 'Last night')} />
        <Tile name="Resting heart rate" status={st.restingHr} {...latestTile(days, 'restingHr', 'bpm', today)} />
        <Tile name="Energy check-in" status={st.energy} value={energy || 'Not logged today'} />
        <Tile name="Steps" status={st.steps} {...todayTile(days, 'steps', count, today, 'So far today')} />
        <Tile name="Workout minutes" {...workoutMinTile(watch.data, today)} />
        <Tile
          status={st.week}
          name="Lifting workouts this week"
          value={workouts ? liftCount(workouts, today) : NA}
          note={workouts && 'Last week: ' + liftCount(workouts, today, true)}
        />
      </div>
      <div className="fd-pair">
        <section className="fd-card">
          <h3 className="fd-card-title">Food today</h3>
          <Food data={watch.data} target={cards.protein && cards.protein.grams} />
        </section>
        <section className="fd-card">
          <h3 className="fd-card-title">Last three workouts</h3>
          {sessions.length ? (
            <ul className="fd-list">
              {sessions.slice(0, 3).map((w, i) => (
                <li key={w.date + w.type + i}>
                  <span><span className={'fd-square ' + dayClass(w.type)} aria-hidden="true" />{dayLabel(w.date)}, {sessionName(w)}</span>
                  <span className="fd-note">{w.min ? w.min + ' min' : 'No length'}, average heart rate {heart[i] ? heart[i].avg : NA}{gaps[i] && ' (' + gaps[i] + ')'}</span>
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
  if (cardio.lo && cardio.hi) out.push(cardio.lo + '% and ' + cardio.hi + '%');
  if (cardio.mph) out.push(cardio.mph + ' mph');
  return out.join(', ') || 'Not logged';
}

// Average heart rate on the last nine indoor walks of 30 minutes or more, as in
// the design. One line, a label on every point, and the same numbers for a
// screen reader. The scale is cut to the walks shown, so it has no zero line.
function WalkChart({ walks }) {
  const values = walks.map(w => w.avgHr);
  const low = Math.min(...values), span = Math.max(Math.max(...values) - low, 10);
  const x = i => (walks.length === 1 ? 310 : 50 + i * (520 / (walks.length - 1)));
  const y = v => 150 - ((v - low) / span) * 100;
  const day = w => dayLabel(w.date, DATE);
  return (
    <div className="fd-scroll">
      <svg className="fd-chart" viewBox="0 0 620 215" role="img"
        aria-label={'Average heart rate on your last indoor walks: ' + walks.map(w => day(w) + ', ' + w.avgHr).join('; ')}>
        <line x1="40" y1="182" x2="590" y2="182" className="fd-chart-axis" />
        <polyline points={walks.map((w, i) => x(i) + ',' + y(w.avgHr)).join(' ')} className="fd-chart-line" />
        {walks.map((w, i) => (
          <g key={w.date + i}>
            <title>{day(w) + ': average ' + w.avgHr + ' bpm, ' + w.min + ' min'}</title>
            <circle cx={x(i)} cy={y(w.avgHr)} r="18" fill="transparent" />
            <circle cx={x(i)} cy={y(w.avgHr)} r="5" className="fd-chart-dot" />
            <text x={x(i)} y={y(w.avgHr) - 13} className="fd-chart-value">{w.avgHr}</text>
            <text x={x(i)} y="203" className="fd-chart-day">{day(w)}</text>
          </g>
        ))}
      </svg>
    </div>
  );
}

function WalkCard({ watch }) {
  const all = watch.data && watch.data.workouts;
  const walks = (all || []).filter(w => w.type === 'Walking' && w.indoor && w.min >= 30 && w.avgHr)
    .sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-9);
  return (
    <section className="fd-card">
      <h3 className="fd-card-title">Average heart rate, indoor walks of 30 minutes or more</h3>
      {!all ? <div className="fd-tile-value is-na">{NA}</div>
        : walks.length ? <WalkChart walks={walks} />
        : <p className="fit-empty">Indoor walks from your watch will show here.</p>}
    </section>
  );
}

// Changes one finished cardio session. What is typed lives here, so a sync that
// redraws the page can't wipe it. A new type keeps the numbers both types have.
function CardioEdit({ session, onSave, onCancel }) {
  const [type, setType] = useState(session.cardio.type);
  const [numbers, setNumbers] = useState(session.cardio);
  const [error, setError] = useState('');
  const save = e => {
    e.preventDefault();
    if (!(+numbers.min > 0)) { setError('Type your minutes first.'); return; }
    onSave(type, numbers);
  };
  return (
    <form className="fd-edit" onSubmit={save}>
      <label className="wo-cardio-row">
        <span>Cardio type</span>
        <select className="wo-ex-select" value={type} onChange={e => setType(e.target.value)}>
          {Object.keys(window.WO_CARDIO).map(id => <option key={id} value={id}>{window.WO_CARDIO[id].name}</option>)}
        </select>
      </label>
      {window.WO_CARDIO[type].fields.map(([key, label]) => (
        <label key={key} className="wo-cardio-row">
          <span>{label}</span>
          <input className="wo-log-input" type="number" min="0" step="any" inputMode="decimal"
            value={numbers[key] ?? ''} onChange={e => setNumbers({ ...numbers, [key]: e.target.value })} />
        </label>
      ))}
      {error && <p className="fd-edit-error" role="alert">{error}</p>}
      <div className="fd-edit-actions">
        <button type="submit" className="btn btn-accent">Save</button>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

const RECENT = 4;   // cardio sessions listed before Show all

function LogTab({ watch, refresh }) {
  const [editing, setEditing] = useState(null);   // the id of the session being edited
  const [all, setAll] = useState(false);
  const today = window._woLocalDayKey();
  const workouts = readWorkouts(today);
  const sessions = workouts ? workouts.sessions : [];
  // Matched against every session, so a second workout that day isn't missed.
  const heart = readHeart(sessions, watch);
  const gaps = readHeartGaps(sessions, watch, today);
  const cardio = sessions.map((w, i) => ({ ...w, heart: heart[i], gap: gaps[i] })).filter(w => w.type === 'cardio');
  const recent = all ? cardio : cardio.slice(0, RECENT);
  // An older cached legacy.js can lack these.
  const canChange = typeof window.woCardioRemove === 'function' && typeof window.woCardioEdit === 'function';
  const label = w => (w.name.replace(/^Cardio: /, '') || 'Cardio') + ', ' + dayLabel(w.date);
  const remove = w => window._confirm('Remove ' + label(w) + '? This can\'t be undone.', () => {
    window.woCardioRemove(w.id);
    if (editing === w.id) setEditing(null);
    refresh();
  }, { destructive: true, confirmText: 'Remove' });
  const save = (w, type, numbers) => {
    window.woCardioEdit(w.id, type, numbers);
    setEditing(null);
    refresh();
  };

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
      <WalkCard watch={watch} />
      <section className="fd-card">
        <h3 className="fd-card-title">Recent cardio</h3>
        {recent.length ? (
          <div className="fd-scroll">
            <table className="fd-table fd-log">
              <thead>
                <tr>
                  <th scope="col">Day</th>
                  <th scope="col">Type</th>
                  <th scope="col">Length</th>
                  <th scope="col">Average heart rate</th>
                  <th scope="col">Peak</th>
                  <th scope="col">Incline and speed</th>
                  {canChange && <th scope="col" className="fd-row-actions"><span className="sr-only">Edit or remove</span></th>}
                </tr>
              </thead>
              <tbody>
                {recent.map((w, i) => (
                  <Fragment key={w.id || w.date + w.name + i}>
                  <tr>
                    <th scope="row" data-label="Day">{dayLabel(w.date)}</th>
                    <td data-label="Type">{w.name.replace(/^Cardio: /, '') || 'Cardio'}</td>
                    <td data-label="Length">{w.min ? w.min + ' min' : 'No length'}</td>
                    <td data-label="Average heart rate" className={w.heart ? undefined : 'fd-note'}>{w.heart ? w.heart.avg : w.gap || NA}</td>
                    <td data-label="Peak" className={w.heart && w.heart.max ? undefined : 'fd-note'}>{(w.heart && w.heart.max) || NA}</td>
                    <td data-label="Incline and speed">{inclineAndSpeed(w.cardio)}</td>
                    {canChange && (
                      <td className="fd-row-actions">
                        {w.id && (
                          <div>
                            {w.cardio && window.WO_CARDIO[w.cardio.type] && (
                              <button type="button" className="btn" aria-label={'Edit ' + label(w)} aria-expanded={editing === w.id}
                                onClick={() => setEditing(editing === w.id ? null : w.id)}>Edit</button>
                            )}
                            <button type="button" className="btn" aria-label={'Remove ' + label(w)} onClick={() => remove(w)}>Remove</button>
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                  {editing === w.id && w.id && (
                    <tr className="fd-edit-row">
                      <td colSpan={7}>
                        <CardioEdit session={w} onSave={(type, numbers) => save(w, type, numbers)} onCancel={() => setEditing(null)} />
                      </td>
                    </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="fit-empty">Your cardio sessions will show here.</p>
        )}
        {cardio.length > RECENT && (
          <button type="button" className="btn fit-more-btn" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : 'Show all ' + cardio.length}
          </button>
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
  const days = dates.map(date => ({ date, done: liftDone(sessions, date), ...plannedDay(date) }));
  const { muscles, tags, ideas } = window.workoutCoach(days, window.WO_MUSCLES, window.state.workoutAdds, today, SET_TARGET);
  const exName = id => window.WO_EXERCISES[id].name;
  // Rated on the number its row shows: the plan's sets plus any added.
  const muscleStatus = name => {
    const m = muscles.find(x => x.name === name);
    return m ? rate('sets', m.sets + m.added, SET_TARGET) : '';
  };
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
            <span className={'color-bar fd-day-bar ' + dayClass(d.type)}>{dayLabel(d.date, { weekday: 'short' })} {dayLabel(d.date, { day: 'numeric' })}</span>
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
              <li key={m.name} className={muscleStatus(m.name) ? 'status-' + muscleStatus(m.name) : undefined}>
                <div className="fd-sets-row">
                  <span>{m.name}</span>
                  <span className="fd-sets-count">
                    <span className="fd-note">{m.sets + m.added} of {SET_TARGET} sets{m.added > 0 && ', ' + m.added + ' added'}</span>
                    <Mark st={muscleStatus(m.name)} />
                  </span>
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
                    <div className="fd-idea-title"><Mark st={muscleStatus(i.muscle)} />{exName(i.ex)}, {setCount(i.n)}</div>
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
const LIFT_COLOR = { short: 'help', track: 'keep', ready: 'good' };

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
    <div className={'fd-card' + outline(ready.length ? 'good' : '')}>
      <Verdict st={ready.length ? 'good' : ''}>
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
      </Verdict>
    </div>
  );
}

const DAY_COUNT = 10;
const DAY_KIND = { lift: 'Lift', cardio: 'Cardio', recovery: 'Movement' };
// Watch rows: name, unit, field, how a value reads in its box, and its status
// (the same rules as the Today boxes). Workout minutes have no rule, so no status.
const WATCH_LANES = [
  ['Steps', 'Thousands', 'steps', v => (v / 1000).toFixed(1), v => rate('steps', v)],
  ['Resting heart rate', 'Beats a minute', 'restingHr', String, (v, others) => rate('usual', v, others, true)],
  ['HRV', 'Milliseconds', 'hrv', String, (v, others) => rate('usual', v, others, false)],
  ['Workout minutes', 'Recorded by your watch', 'workoutMin', String, () => ''],
];

// One row's numbers by date, or null while they aren't loaded.
function laneByDate(data, field) {
  if (field === 'workoutMin') {
    // An older cached sync-merge.js can lack workoutWatchMinutes.
    return data && data.workouts && window.workoutWatchMinutes ? window.workoutWatchMinutes(data.workouts) : null;
  }
  return data && data.days ? Object.fromEntries(data.days.map(d => [d.date, d[field]])) : null;
}

// The last ten days. history is null until this account's workouts are loaded.
function DayStrip({ today, watch }) {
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
              {days.map(d => <td key={d.date} className={d.type ? 'is-on ' + dayClass(d.type) : undefined}>{DAY_KIND[d.type]}</td>)}
            </tr>
            {WATCH_LANES.map(([name, unit, field, text, status]) => {
              const byDate = laneByDate(watch.data, field);
              if (!byDate) {
                return (
                  <tr key={name}>
                    <th scope="row">{name}</th>
                    <td colSpan={DAY_COUNT}>{NA}</td>
                  </tr>
                );
              }
              const values = days.map(d => byDate[d.date] ?? null);
              const top = Math.max(...values);
              return (
                <tr key={name} className="fd-lane">
                  <th scope="row">{name}<div className="fd-note">{unit}</div></th>
                  {values.map((v, i) => {
                    const st = v === null ? '' : status(v, readingsBut(watch.data.days || [], field, days[i].date));
                    return (
                      <td key={days[i].date}>
                        {v === null ? <div className="fd-lane-none">None</div> : (
                          <div className={'fd-lane-bar' + outline(st)} style={{ height: Math.max(28, Math.round((v / top) * 70)) }}>
                            {text(v)}<StatusIcon st={st} />
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// Where each lift stands after its last session. The rules are in workoutLifts.
function PatternsTab({ watch }) {
  // An older cached sync-merge.js can lack workoutLifts.
  const ready = window.WO_DAYS && window.WO_TRACKS && window.WO_EXERCISES && window.state
    && typeof window.workoutLifts === 'function' && typeof window._woEquip === 'function';
  const today = ready && window._woLocalDayKey();
  const loaded = ready && readWorkouts(today);
  const days = ready ? liftPlan(window.workoutCoachWeek(today).map(plannedDay)) : [];
  const lifts = loaded
    ? window.workoutLifts(window._woHist, today, days, window.WO_EXERCISES, window._woEquip, d => plannedDay(d).exercises) : [];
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
                        <div><span className={'status-label status-' + LIFT_COLOR[l.status]}><StatusIcon st={LIFT_COLOR[l.status]} />{STATUS[l.status]}</span></div>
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
      {loaded && typeof window.workoutDayStrip === 'function' && <DayStrip today={today} watch={watch} />}
    </>
  );
}

// ── Next 2 weeks ──
// Each line was checked against the study's abstract on 2026-12-28. Say what it
// tested, and don't stretch it.
const CHAVES = { by: 'Chaves, 2024', url: 'https://pubmed.ncbi.nlm.nih.gov/38286426/' };
const RESEARCH = {
  lighter: { ...CHAVES, text: "Adding reps built as much strength and size as adding weight over 10 weeks. It tested the legs of untrained young adults, and it didn't test dropping the weight first." },
  heavier: { ...CHAVES, text: 'Adding weight and adding reps both built strength and size over 10 weeks, with no clear difference. It tested the legs of untrained young adults.' },
  protein: { by: 'Morton, 2018', url: 'https://pubmed.ncbi.nlm.nih.gov/28698222/', text: 'For people who lift and take protein supplements, muscle gains leveled off at about 1.6 g of protein per kg of body weight a day.' },
  sleep: { by: 'Watson, 2015', url: 'https://pubmed.ncbi.nlm.nih.gov/26039963/', text: 'Two sleep medicine groups recommend 7 or more hours a night for adults.' },
  hrv: { by: 'Düking, 2021', url: 'https://pubmed.ncbi.nlm.nih.gov/34489178/', text: 'Training guided by HRV showed no clear gain in performance, and only endurance training was studied.' },
  sets: { by: 'Pelland, 2026', url: 'https://pubmed.ncbi.nlm.nih.gov/41343037/', text: 'More weekly sets build more muscle, with smaller returns as you add more.' },
};

function cardKind({ step, lift }) {
  if (!step) return 'Add sets';
  if (step.do === 'lessHelp') return 'Use less help';
  if (step.do === 'lighter') return lift.help ? 'Use more help' : 'Drop the weight';
  return 'Go up in weight';
}

// "Mondays" when a weekday is in both weeks, "Mon, Jan 4" when it is in one.
function daysText(dates) {
  const by = {};
  dates.forEach(d => { (by[dayIndex(d)] = by[dayIndex(d)] || []).push(d); });
  return joinNames(Object.values(by).map(list => (list.length > 1 ? dayLabel(list[0], { weekday: 'long' }) + 's' : dayLabel(list[0]))));
}

function NextCard({ card, sets, onToggle }) {
  const { ex, on, step, lift, n, muscle, from, dates } = card;
  const name = window.WO_EXERCISES[ex].name;
  const title = name + ': ' + (step ? window.workoutTargetText(step, lift.help, lift.eq, sets) : setCount(n));
  const research = RESEARCH[!step ? 'sets' : step.do === 'lighter' ? 'lighter' : 'heavier'];
  // How pressing: an easier weight needs help, a harder one is good news, and
  // extra sets are rated on how far the muscle is from its target.
  const st = !step ? rate('sets', from, SET_TARGET) : step.do === 'lighter' ? 'help' : 'good';
  return (
    <li className={'fd-card fd-next' + (on ? ' has-adds' : '')}>
      <NextTop st={st} kind={cardKind(card)} when={daysText(dates)} />
      <h4 className="fd-next-title">{title}</h4>
      <CardText
        data={step
          ? dayLabel(lift.date, DATE) + ': ' + setsText(lift) + '.' + (lift.range ? ' Your range is ' + rangeText(lift) + '.' : '')
          : 'Your plan gives ' + muscle.toLowerCase() + ' ' + from + ' sets a week, against a target of ' + SET_TARGET + '.'}
        research={research}
      />
      <button
        type="button"
        className={'fd-add' + (on ? ' is-on' : '')}
        aria-pressed={on}
        aria-label={'Accept ' + title + ', ' + daysText(dates)}
        title={on ? 'Tap to take it off' : undefined}
        onClick={() => onToggle(card)}
      >
        {on ? '✓ Accepted' : 'Accept'}
      </button>
    </li>
  );
}

// The top bar of a suggestion card.
function NextTop({ st, kind, when }) {
  return (
    <div className={'color-bar fd-next-bar' + (st ? ' status-' + st : '')}>
      <StatusIcon st={st} /><span>{kind}</span><span>{when}</span>
    </div>
  );
}

function CardText({ data, research }) {
  return (
    <>
      <p className="fd-next-text"><strong>Your data</strong>{data}</p>
      {research && (
        <p className="fd-next-text">
          <strong>Research</strong>
          {research.text} <a href={research.url} target="_blank" rel="noopener noreferrer">{research.by}</a>
        </p>
      )}
    </>
  );
}

// What each card says: { title, data }. Title "n/a" when there is nothing to go on.
function proteinCard(p, data) {
  if (!p) return { title: NA, data: data && !data.failed.includes('weight') ? 'No weigh-in in the last 30 days, so there is no target.' : NA };
  const eaten = data.food && data.food.protein;
  return {
    title: 'Aim for about ' + p.grams + ' g of protein',
    data: 'You weighed ' + p.lb + ' lb on ' + dayLabel(p.date, DATE) + '.' + (eaten ? ' ' + eaten + ' g logged so far today.' : ''),
  };
}

function sleepCard(s) {
  if (!s) return { title: NA, data: NA };
  if (!s.nights) return { title: 'No sleep data yet', data: 'Your watch has no sleep from the last 14 nights.', quiet: true };
  return {
    title: 'You average ' + hours(s.avg) + ' a night',
    data: 'High ' + hours(s.high) + ', low ' + hours(s.low) + '. From the ' + (s.nights === 1 ? '1 night' : s.nights + ' nights') + ' you wore your watch in the last 14.',
  };
}

function hrvCard(h) {
  if (!h) return { title: NA, data: NA };
  // No h.last = an older cached sync-merge.js.
  if (h.avg === null || !h.last) return { title: 'Not enough readings yet', data: 'This needs 5 HRV readings in the last 10 days.' };
  const lows = h.last.filter(r => r.low).length;
  const which = 'your last two readings, ' + h.last.map(r => dayLabel(r.date, DATE)).join(' and ') + ',';
  return {
    title: lows === 2 ? 'Two low readings: try one less set of each lift' : 'No change needed',
    data: 'Your 10-day average is ' + h.avg + ' ms. Low means at least 20% under it. '
      + (lows === 2 ? 'Both of ' + which + ' were low.' : lows ? 'One of ' + which + ' was low.' : 'Neither of ' + which + ' was low.'),
  };
}

function WatchCards({ watch, today }) {
  const data = watch.data;
  // An older cached sync-merge.js can lack workoutWatchCards.
  const c = data && typeof window.workoutWatchCards === 'function' ? window.workoutWatchCards(data, today) : {};
  // The HRV card is colored by its own two readings, so it never disagrees with its text.
  const h = c.hrv;
  const cards = [
    ['Protein', 'Every day', proteinCard(c.protein, data), RESEARCH.protein,
      rate('protein', data && data.food && data.food.protein, c.protein && c.protein.grams)],
    ['Sleep', 'Every night', sleepCard(c.sleep), RESEARCH.sleep, rate('sleep', c.sleep && c.sleep.avg)],
    ['HRV', 'Lifting days', hrvCard(h), RESEARCH.hrv,
      h && h.avg !== null && h.last ? ['good', 'keep', 'help'][h.last.filter(r => r.low).length] : ''],
  ];
  return (
    <div>
      <h3 className="fd-card-title">Protein, sleep and HRV</h3>
      <p className="fd-note fd-sets-note">For your information. Nothing here changes your workouts.</p>
      {watch.connect && <ConnectCard />}
      <ul className="fd-nexts">
        {cards.map(([kind, when, { title, data: text, quiet }, research, st]) => (
          <li key={kind} className={'fd-card fd-next' + (st ? '' : ' fd-rated is-unrated')}>
            <NextTop st={st} kind={kind} when={when} />
            <h4 className={'fd-next-title' + (title === NA ? ' is-na' : '')}>{title}</h4>
            {text !== NA && <CardText data={text} research={!quiet && research} />}
          </li>
        ))}
      </ul>
    </div>
  );
}

// The one cardio suggestion. The rule is in workoutIntervals.
function IntervalCard({ card, on, onToggle }) {
  const { step, mph, lo, hi, every, n, was, now, next, date } = card;
  const title = 'Treadmill intervals: ' + (next
    ? 'try ' + next + ' mph' + (step === 'feel' ? ' if it felt manageable' : '')
    : 'stay at ' + mph + ' mph');
  const why = {
    wait: n + ' of 3 sessions at these settings. A suggestion comes after the third.',
    faster: 'Average heart rate went from ' + was + ' to ' + now + ' over your last 3 sessions at these settings. A drop of 3 or more means go faster.',
    stay: 'Average heart rate went from ' + was + ' to ' + now + ' over your last 3 sessions at these settings. It needs to drop 3 or more before you go faster.',
    feel: 'You have 3 sessions at these settings, with no heart rate to compare.',
  }[step];
  const st = step === 'faster' ? 'good' : step === 'stay' ? 'keep' : '';
  return (
    <li className={'fd-card fd-next' + (on ? ' has-adds' : '')}>
      <NextTop st={st} kind={next ? 'Go faster' : 'Keep your speed'} when="Cardio days" />
      <h4 className="fd-next-title">{title}</h4>
      <CardText data={dayLabel(date, DATE) + ': ' + mph + ' mph, ' + lo + '% and ' + hi + '% incline, ' + every + ' minutes each. ' + why} />
      {next && (
        <button
          type="button"
          className={'fd-add' + (on ? ' is-on' : '')}
          aria-pressed={on}
          aria-label={'Accept ' + title}
          title={on ? 'Tap to take it off' : undefined}
          onClick={onToggle}
        >
          {on ? '✓ Accepted' : 'Accept'}
        </button>
      )}
    </li>
  );
}

function NextTab({ refresh, watch }) {
  // An older cached sync-merge.js can lack workoutNext.
  const ready = window.WO_DAYS && window.WO_TRACKS && window.WO_MUSCLES && window.WO_EXERCISES && window.state
    && typeof window.workoutNext === 'function' && typeof window.woSetTarget === 'function';
  const today = ready && window._woLocalDayKey();
  const workouts = ready && readWorkouts(today);
  if (!workouts) return <p className="fit-empty">Your next 2 weeks will show here. Reload the page if they don&apos;t.</p>;

  const dates = window.workoutCoachWeek(today, 2);
  const days = dates.map(date => ({ date, done: liftDone(workouts.sessions, date), ...plannedDay(date) }));
  const lifts = window.workoutLifts(
    window._woHist, today, liftPlan(days.slice(0, 7)), window.WO_EXERCISES, window._woEquip, d => plannedDay(d).exercises);
  const { tags, cards } = window.workoutNext(
    days, lifts, window.WO_MUSCLES, window.state.workoutTargets, window.state.workoutAdds, today, SET_TARGET);
  // An older cached sync-merge.js or legacy.js can lack these.
  const intervals = typeof window.workoutIntervals === 'function' && typeof window.woSetCardioGoal === 'function'
    ? window.workoutIntervals(workouts.sessions, readHeart(workouts.sessions, watch)) : null;
  const goal = ((window.state.workoutLog || {}).cardio_treadmill_intervals || {}).goal;
  const intervalsOn = !!(intervals && intervals.next) && +goal === intervals.next;
  const toggleIntervals = () => {
    window.woSetCardioGoal(intervalsOn ? '' : String(intervals.next));
    refresh();
  };
  const accepted = cards.filter(c => c.on).length + (intervalsOn ? 1 : 0);
  const slotSets = card => days.find(d => d.date === card.dates[0]).exercises.find(e => e.id === card.ex).sets;
  const tagText = ({ ex, n, step }) => window.WO_EXERCISES[ex].name + ', '
    + (step ? window.workoutTargetText(step, !!window.WO_EXERCISES[ex].help, window._woEquip(ex)) : setCount(n));
  const toggle = card => {
    if (card.step) window.woSetTarget(card.dates, card.ex, card.on ? null : card.step);
    else window.woSetAdd(card.dates, card.ex, card.on ? 0 : card.n);
    refresh();
  };
  const long = { month: 'long', day: 'numeric' };

  return (
    <>
      <div className="fd-heading">
        <h2>Next 2 weeks</h2>
        <span className="fd-note">{dayLabel(dates[0], long)} to {dayLabel(dates[13], long)}</span>
        <WatchNote watch={watch} />
      </div>
      <div className="fd-scroll" tabIndex={0} role="region" aria-label="Next 2 weeks calendar">
        <ul className="fd-week fd-fortnight">
          {days.map(d => {
            const mine = tags.filter(t => t.date === d.date);
            return (
              <li key={d.date} className={'fd-card fd-day' + (mine.length ? ' has-adds' : '')}>
                <span className={'color-bar fd-day-bar ' + dayClass(d.type)}>{dayLabel(d.date, { weekday: 'short' })} {dayLabel(d.date, { day: 'numeric' })}{d.date === today && ', today'}</span>
                <span className="fd-day-plan">{d.name}</span>
                {mine.map(t => <span key={t.ex + (t.n ? '+' : '')} className="fd-day-tag">{tagText(t)}</span>)}
              </li>
            );
          })}
        </ul>
      </div>
      <div>
        <div className="fd-next-top">
          <h3 className="fd-card-title">Suggested changes</h3>
          <span className="fd-note" aria-live="polite">{accepted ? accepted + ' accepted' : 'None accepted'}</span>
        </div>
        <p className="fd-note fd-sets-note">
          Your workouts stay as they are unless you accept one. It then shows on the Workout screen on those days.
        </p>
        {cards.length || intervals ? (
          <ul className="fd-nexts">
            {intervals && <IntervalCard card={intervals} on={intervalsOn} onToggle={toggleIntervals} />}
            {cards.map(c => (
              <NextCard
                key={c.ex + (c.step ? c.step.do + c.step.w : '+' + c.n + c.dates[c.dates.length - 1])}
                card={c}
                sets={slotSets(c)}
                onToggle={toggle}
              />
            ))}
          </ul>
        ) : (
          <p className="fit-empty">Nothing to change right now. Suggestions come from the sets you log.</p>
        )}
      </div>
      <WatchCards watch={watch} today={today} />
    </>
  );
}

// A tab is listed only once it is built.
const TABS = [['today', 'Today', TodayTab], ['log', 'Log', LogTab], ['week', 'Week coach', WeekTab], ['patterns', 'Patterns', PatternsTab], ['next', 'Next 2 weeks', NextTab]];

// Redraws while open. The small panel redraws whenever workouts change, including a
// sync from another device, and that path doesn't send centerpost-state-change. So
// watch the panel too, or the numbers would go stale while they are on screen. The
// Workout screen's class changes when it closes, which picks up a new workout style.
function useWorkoutRefresh(open, refresh) {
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
}

// ── Today view card ──
// A short version of the Today tab on the dashboard's Today view. App.jsx draws it
// into a box of its own, which renderTodayView() in legacy.js puts back on the page
// after each redraw. Same sums and rules as the tab, so the two agree.
const CARD_WATCH_MS = 30 * 60 * 1000;

export function TodayWorkoutCard() {
  const [_tick, setTick] = useState(0); // only forces a redraw
  const refresh = useCallback(() => setTick(t => t + 1), []);
  // legacy.js sends this when the Today view is drawn or left, and when a panel is
  // switched on or off.
  useEffect(() => {
    window.addEventListener('centerpost-today-view', refresh);
    return () => window.removeEventListener('centerpost-today-view', refresh);
  }, [refresh]);
  const s = window.state;
  const shown = !!s && s.viewMode === 'today' && !!s.visiblePanels && s.visiblePanels.fitness === true;
  const user = shown && window.firebase && window.firebase.auth().currentUser;
  useWorkoutRefresh(shown, refresh);
  // The account, not just true: the card can be drawn before sign-in finishes.
  const watch = useWatchData(user ? user.uid : '', CARD_WATCH_MS);
  if (!shown) return null;

  const today = window._woLocalDayKey();
  const workouts = readWorkouts(today);
  const plan = readPlan(today, workouts ? workouts.sessions : []);
  if (!plan) return null;
  const days = watch.data && watch.data.days;
  const st = todayStatus(days, today, workouts);
  const latest = (field, unit) => {
    const { value, day } = latestTile(days, field, unit, today);
    return { value, note: day };
  };
  return (
    <section className="today-section" aria-label="Workout">
      <div className="today-section-title">Workout</div>
      <div className={'fd-card tw-card' + outline(plan.done ? 'good' : '')}>
        <Verdict st={plan.done ? 'good' : ''}>
          <div className="tw-headline">{plan.headline}</div>
        </Verdict>
        <div className="tw-tiles">
          {days && <Tile name="Sleep" status={st.sleep} {...todayTile(days, 'sleepMin', hours, today, 'Last night')} />}
          {days && <Tile name="HRV" status={st.hrv} {...latest('hrv', 'ms')} />}
          {days && <Tile name="Resting heart rate" status={st.restingHr} {...latest('restingHr', 'bpm')} />}
          <Tile name="Lifting this week" status={st.week} value={workouts ? liftCount(workouts, today) : NA} />
        </div>
        <div className="tw-actions">
          {plan.open && (
            <button type="button" className="btn btn-accent" onClick={() => openWorkout(plan.open.index)}>{plan.open.text}</button>
          )}
          <button type="button" className="btn" onClick={() => window.openPanelOverlay('fitness')}>Open Personal Wellness</button>
        </div>
      </div>
    </section>
  );
}

export default function FitnessDashboard({ open, onClose }) {
  const [_tick, setTick] = useState(0); // only forces a redraw
  const [tab, setTab] = useState('today');
  const refresh = useCallback(() => setTick(t => t + 1), []);
  const watch = useWatchData(open);
  useWorkoutRefresh(open, refresh);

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
          <Current refresh={refresh} watch={watch} />
        </div>
      </div>
    </div>
  );
}
