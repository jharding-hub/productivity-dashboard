// legacy.js is injected by App.jsx only after React mounts, so for the first
// moments on the page (longer on a slow connection) its window.* functions do
// not exist yet. A landing-page Sign In click in that gap threw
// "window.showSigninPanel is not a function" (Sentry, 2026-12-02).
// callLegacy() runs the function now if legacy.js is loaded, otherwise once it
// finishes loading, so an early click still opens the panel.

let resolveReady;
let rejectReady;
const legacyReady = new Promise((resolve, reject) => {
  resolveReady = resolve;
  rejectReady = reject;
});
// Nobody may be waiting when a load fails; don't report it as unhandled.
legacyReady.catch(() => {});

export function markLegacyLoaded() {
  resolveReady();
}

export function markLegacyFailed(err) {
  rejectReady(err);
}

export function callLegacy(name, ...args) {
  if (typeof window[name] === 'function') return window[name](...args);
  legacyReady
    .then(firstAuthResult)
    .then(user => {
      if (user) return; // already signed in, the app is showing
      if (typeof window[name] === 'function') window[name](...args);
      else console.error(`legacy.js loaded without ${name}`);
    })
    .catch(err => console.error('legacy.js failed to load', err));
}

// legacy.js closes both panels (hideApp) when Firebase first reports that
// nobody is signed in, a few ms after it loads. Opening a panel before that
// just gets it closed again, so wait for the same report. legacy.js
// registered its listener first, so it has already run when this one fires.
function firstAuthResult() {
  return new Promise(resolve => {
    const stop = window.firebase.auth().onAuthStateChanged(user => {
      resolve(user);
      setTimeout(() => stop(), 0);
    });
  });
}
