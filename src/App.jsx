import { useRef, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import './app.css';
import markup from './app-body.html?raw';
import DayTimelineBanner from './components/DayTimelineBanner';
import RoutinesPanel from './components/RoutinesPanel';
import WorkoutModal from './components/WorkoutModal';
import EnergyMoodModal from './components/EnergyMoodModal';
import GroundingToolkit from './components/GroundingToolkit';
import PointsInsightsOverlay from './components/PointsInsightsOverlay';
import WeeklyReviewModal from './components/WeeklyReviewModal';
import JournalOverlay from './components/JournalOverlay';
import AxisAssistant from './components/AxisAssistant';
import QuickCaptureModal from './components/QuickCaptureModal';
import OnboardingTour from './components/OnboardingTour';
import HaltModal from './components/HaltModal';
import UrgeLogModal from './components/UrgeLogModal';
import BreathworkOverlay from './components/BreathworkOverlay';
import CalendarSyncModal from './components/CalendarSyncModal';
import ToolKitPanel from './components/ToolKitPanel';
import LandingLogin from './components/LandingLogin';
import StatusBar from './components/StatusBar';
import ProjectDashboard from './components/ProjectDashboard';
import FitnessDashboard, { TodayWorkoutCard } from './components/FitnessDashboard';
import { markLegacyLoaded, markLegacyFailed } from './legacyReady';

let legacyLoaded = false;

// legacy.js calls helper-script globals as soon as it runs (_anchoredNow from
// date-utils.js in load(), _registerPanelRenderers from inline-edit.js at the
// top of the file). The helpers are deferred <script> tags (one
// assets/helpers-<hash>.js in a build) that run before React mounts, so by
// the time this effect runs they have either run or failed to load.
// test/helpers-globals.test.mjs keeps both names on window.
function helpersLoaded() {
  return typeof window._anchoredNow === 'function'
    && typeof window._registerPanelRenderers === 'function';
}

export default function App() {
  const ref = useRef(null);
  const [mounts, setMounts] = useState({});
  const [projectDashboardOpen, setProjectDashboardOpen] = useState(false);
  // Which project the page should land on. null = open the picker with nothing
  // selected (how the Projects panel has always opened it).
  const [initialProjectId, setInitialProjectId] = useState(null);
  const [fitnessOpen, setFitnessOpen] = useState(false);

  useEffect(() => {
    if (!ref.current || legacyLoaded) return;
    legacyLoaded = true;
    ref.current.innerHTML = markup;

    // Not in the markup: renderTodayView() rebuilds the Today view's HTML, so it
    // moves this same box back in each time instead of wiping what React drew.
    window._todayWorkoutBox = document.createElement('div');

    setMounts({
      todayWorkout: window._todayWorkoutBox,
      banner: document.getElementById('day-timeline-banner-root'),
      routines: document.getElementById('routines-panel-root'),
      workout: document.getElementById('workout-modal-root'),
      energyMood: document.getElementById('energy-mood-modal-root'),
      grounding: document.getElementById('grounding-toolkit-root'),
      pointsInsights: document.getElementById('points-insights-overlay-root'),
      weeklyReview: document.getElementById('weekly-review-modal-root'),
      journal: document.getElementById('journal-overlay-root'),
      axis: document.getElementById('axis-assistant-root'),
      quickCapture: document.getElementById('quick-capture-modal-root'),
      onboardingTour: document.getElementById('onboarding-tour-root'),
      halt: document.getElementById('halt-modal-root'),
      urge: document.getElementById('urge-modal-root'),
      breathwork: document.getElementById('breathwork-overlay-root'),
      calendarSync: document.getElementById('calendar-sync-modal-root'),
      toolkit: document.getElementById('toolkit-panel-root'),
      landingLogin: document.getElementById('landing-login-root'),
      statusBar: document.getElementById('status-bar-root'),
    });

    // Right after a deploy, Cloudflare Pages can briefly answer a new
    // helpers-<hash>.js with the home page's HTML while an unchanged
    // legacy-<hash>.js still loads. boot-guard.js sees the failed helpers file
    // and reloads the page, but legacy.js would run first and throw
    // "_anchoredNow is not defined" / "_registerPanelRenderers is not
    // defined" (Sentry, 2026-12-27, one minute after 0ae8bdb). Without the
    // helpers legacy.js cannot start anyway, so leave it to the reload.
    if (!helpersLoaded()) {
      console.warn('Centerpost: helper scripts did not load, not starting legacy.js');
      markLegacyFailed(new Error('legacy.js skipped: helper scripts did not load'));
      return;
    }

    const script = document.createElement('script');
    // The built page names the hashed copy (assets/legacy-<hash>.js) in a
    // <meta> tag, written by scripts/vite-helpers-plugin.mjs, so this page
    // always runs the legacy.js built with it. `vite dev` has no tag and
    // loads /legacy.js straight from public/.
    const legacyMeta = document.querySelector('meta[name="centerpost-legacy-src"]');
    script.src = (legacyMeta && legacyMeta.content) || '/legacy.js';
    script.onload = () => {
      const origOpen = window.openPanelOverlay;
      window.openPanelOverlay = function(panelKey) {
        if (panelKey === 'projects') {
          setInitialProjectId(null);
          setProjectDashboardOpen(true);
          return;
        }
        if (panelKey === 'fitness') {
          setFitnessOpen(true);
          return;
        }
        if (origOpen) origOpen(panelKey);
      };
      // Picking a project anywhere in legacy.js (dashboard cards included)
      // lands on this same full page, opened straight to that project --
      // legacy.js calls it through openProject().
      window.openProjectPage = function(pid) {
        setInitialProjectId(pid || null);
        setProjectDashboardOpen(true);
      };
      // Runs any landing-page click that came in before legacy.js was ready.
      markLegacyLoaded();
    };
    script.onerror = () => markLegacyFailed(new Error('Could not load ' + script.src));
    document.body.appendChild(script);
  }, []);

  return (
    <>
      <div ref={ref} />
      {mounts.banner && createPortal(<DayTimelineBanner />, mounts.banner)}
      {mounts.routines && createPortal(<RoutinesPanel />, mounts.routines)}
      {mounts.workout && createPortal(<WorkoutModal />, mounts.workout)}
      {mounts.energyMood && createPortal(<EnergyMoodModal />, mounts.energyMood)}
      {mounts.grounding && createPortal(<GroundingToolkit />, mounts.grounding)}
      {mounts.pointsInsights && createPortal(<PointsInsightsOverlay />, mounts.pointsInsights)}
      {mounts.weeklyReview && createPortal(<WeeklyReviewModal />, mounts.weeklyReview)}
      {mounts.journal && createPortal(<JournalOverlay />, mounts.journal)}
      {mounts.axis && createPortal(<AxisAssistant />, mounts.axis)}
      {mounts.quickCapture && createPortal(<QuickCaptureModal />, mounts.quickCapture)}
      {mounts.onboardingTour && createPortal(<OnboardingTour />, mounts.onboardingTour)}
      {mounts.halt && createPortal(<HaltModal />, mounts.halt)}
      {mounts.urge && createPortal(<UrgeLogModal />, mounts.urge)}
      {mounts.breathwork && createPortal(<BreathworkOverlay />, mounts.breathwork)}
      {mounts.calendarSync && createPortal(<CalendarSyncModal />, mounts.calendarSync)}
      {mounts.toolkit && createPortal(<ToolKitPanel />, mounts.toolkit)}
      {mounts.landingLogin && createPortal(<LandingLogin />, mounts.landingLogin)}
      {mounts.statusBar && createPortal(<StatusBar />, mounts.statusBar)}
      <ProjectDashboard
        open={projectDashboardOpen}
        initialProjectId={initialProjectId}
        onClose={() => setProjectDashboardOpen(false)}
      />
      {mounts.todayWorkout && createPortal(<TodayWorkoutCard />, mounts.todayWorkout)}
      <FitnessDashboard open={fitnessOpen} onClose={() => setFitnessOpen(false)} />
    </>
  );
}
