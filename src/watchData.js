import { useCallback, useEffect, useRef, useState } from 'react';

// Watch and food numbers for the Personal Wellness page, from the owner-only
// /fitness-data route on jarvis (docs/plans/athletedata-link.md). They live in
// memory only: never put them in window.state, localStorage or Firestore, and
// never send them to Axis. Every other account gets a 403 and keeps "n/a".

const FRESH_MS = 10 * 60 * 1000;
const BACK_MS = 2 * 60 * 1000;
const LIMIT_MS = 45 * 1000;
let cache = null;   // { key, at, value }, the last good answer
let pending = null; // { key, promise }, the request now running
const adopters = new Set(); // every open user of the hook, told of each new answer

async function ask(user, path) {
  const token = await user.getIdToken();
  return fetch(window.JARVIS_PROXY_URL + path, { headers: { Authorization: 'Bearer ' + token } });
}

// { data } when it worked, { connect } when the owner has to connect athletedata,
// {} when this account has no link, { error } otherwise.
async function load(user, today) {
  const res = await ask(user, '/fitness-data?today=' + today);
  // Only the owner gets a 503: every other account is refused before that check.
  if (res.status === 503) return { connect: true };
  // Not the owner, or no route yet: the page stays as it was.
  if (res.status === 403 || res.status === 404) return {};
  if (!res.ok) return { error: true };
  return { data: await res.json() };
}

// Leaves for athletedata's page, where the owner approves read-only access.
// Resolves to false if that couldn't start.
export async function connectWatch() {
  try {
    const res = await ask(window.firebase.auth().currentUser, '/fitness-connect');
    const url = res.ok && (await res.json()).url;
    if (!url || !url.startsWith('https://www.athletedata.health/')) return false;
    window.location.assign(url);
    return true;
  } catch {
    return false;
  }
}

// One request at a time: a second ask while one is running shares its answer.
// Gives up after LIMIT_MS, so a request lost while the phone slept can't block
// every later one.
function fetchOnce(user, today, key) {
  if (pending && pending.key === key) return pending.promise;
  const mine = { key };
  const limit = new Promise((_ok, no) => { setTimeout(no, LIMIT_MS, new Error('timeout')); });
  mine.promise = Promise.race([load(user, today), limit]).catch(() => ({ error: true })).then(next => {
    // A failed refresh is not kept, so the next check tries again.
    if (!next.error && !next.connect) {
      cache = { key, at: Date.now(), value: next };
      adopters.forEach(adopt => adopt());
    }
    if (pending === mine) pending = null;
    return next;
  });
  pending = mine;
  return mine.promise;
}

// { data, connect, error, at, busy, reload }. While the page is open and on
// screen the numbers reload every FRESH_MS, and on coming back to the app when
// they are older than BACK_MS. reload() asks right away. The old numbers stay up
// during a reload and after a failed one.
//
// quietMs is for a surface that can stay open all day (the Today view card). Each
// request costs Cloudflare KV writes, so it doesn't ask on a timer: only on opening,
// on a new day, and on coming back when the numbers are older than quietMs. It still
// shows whatever the full page loads.
export function useWatchData(open, quietMs) {
  const [state, setState] = useState({});
  const checkRef = useRef(null);
  useEffect(() => {
    if (!open) return;
    let stopped = false;
    let shown = null; // the account and day on screen
    let lastTry = 0;  // so that a failure is not retried every minute

    const check = async (minAge, auto) => {
      const user = window.firebase && window.firebase.auth().currentUser;
      if (!user || user.isAnonymous || !window.JARVIS_PROXY_URL) { shown = null; setState({}); return; }
      const today = window._woLocalDayKey();
      const key = user.uid + '|' + today;
      const kept = cache && cache.key === key ? cache : null;
      const isNew = key !== shown;
      if (isNew) {
        // First look, a new day or another account: never show the old numbers.
        shown = key;
        lastTry = 0;
        setState(kept ? { ...kept.value, at: kept.at } : {});
      }
      if (auto && kept && !kept.value.data) return; // this account has no link
      const limit = isNew && quietMs ? quietMs : minAge;
      if (Date.now() - Math.max(kept ? kept.at : 0, lastTry) < limit) return;
      lastTry = Date.now();
      setState(old => ({ ...old, busy: true }));
      const next = await fetchOnce(user, today, key);
      if (stopped || key !== shown) return;
      setState(old => (next.error ? { ...old, busy: false, error: true } : { ...next, at: Date.now() }));
    };

    const adopt = () => { if (!stopped && cache && cache.key === shown) setState({ ...cache.value, at: cache.at }); };
    adopters.add(adopt);
    checkRef.current = () => check(0);
    check(quietMs || FRESH_MS);
    // With quietMs the tick only acts on a new day.
    const tick = setInterval(() => { if (!document.hidden) check(quietMs ? Infinity : FRESH_MS, true); }, 60 * 1000);
    const back = () => { if (!document.hidden) check(quietMs || BACK_MS, true); };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    return () => {
      stopped = true;
      checkRef.current = null;
      adopters.delete(adopt);
      clearInterval(tick);
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('focus', back);
    };
  }, [open, quietMs]);
  const reload = useCallback(() => { if (checkRef.current) checkRef.current(); }, []);
  return { ...state, reload };
}
