import { useCallback, useEffect, useState } from 'react';

// The full Personal Wellness page, opened by the arrow on the small panel
// (docs/plans/fitness-dashboard.md). Read-only. The sums are pure functions in
// public/sync-merge.js, the same ones renderFitness() in legacy.js uses, so the
// page and the panel always agree.

function readSummary() {
  if (typeof window.workoutSummary !== 'function' || typeof window._woHistoryCapture !== 'function') return null;
  // Brings the history up to date first. False = this account isn't loaded yet.
  if (!window._woHistoryCapture()) return null;
  return window.workoutSummary(window._woHist, window._woLocalDayKey());
}

function dayLabel(ymd) {
  const p = ymd.split('-');
  return new Date(+p[0], +p[1] - 1, +p[2])
    .toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function Card({ label, value, note }) {
  return (
    <section className="fd-card">
      <h2 className="fit-label">{label}</h2>
      <div className="fit-value">{value}</div>
      {note && <div className="fit-note">{note}</div>}
    </section>
  );
}

export default function FitnessDashboard({ open, onClose }) {
  const [_tick, setTick] = useState(0); // only forces a redraw
  const refresh = useCallback(() => setTick(t => t + 1), []);

  // The small panel redraws whenever workouts change, including a sync from
  // another device, and that path doesn't send centerpost-state-change. So watch
  // the panel too, or this page would go stale while it is open.
  useEffect(() => {
    if (!open) return;
    window.addEventListener('centerpost-state-change', refresh);
    const panel = document.getElementById('fitnessResults');
    const observer = new MutationObserver(refresh);
    if (panel) observer.observe(panel, { childList: true });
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

  const summary = readSummary();
  const last = summary && summary.last;
  const week = summary && summary.week;
  const split = week
    ? [[week.lift, 'lifting'], [week.cardio, 'cardio'], [week.recovery, 'recovery']]
        .filter(x => x[0]).map(x => x[0] + ' ' + x[1]).join(', ')
    : '';

  return (
    <div className="fd-page" role="dialog" aria-modal="true" aria-label="Personal Wellness">
      <div className="fd-header pd-topbar">
        <button type="button" className="fd-back" onClick={onClose}>
          <span aria-hidden="true">←</span> Dashboard
        </button>
        <h1 className="fd-title">Personal Wellness</h1>
      </div>
      <div className="fd-body">
        {last ? (
          <div className="fd-grid">
            <Card
              label="This week"
              value={week.total ? week.total + ' workout' + (week.total === 1 ? '' : 's') : 'No workouts yet'}
              note={split}
            />
            <Card
              label="Last workout"
              value={last.name.replace(' -- ', ', ') || 'Lifting'}
              note={dayLabel(last.date) + (last.min ? ', ' + last.min + ' min' : '')}
            />
          </div>
        ) : (
          <p className="fit-empty">Your workout results will show here.</p>
        )}
      </div>
    </div>
  );
}
