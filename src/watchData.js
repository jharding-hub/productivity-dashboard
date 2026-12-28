import { useEffect, useState } from 'react';

// Watch and food numbers for the Personal Wellness page, from the owner-only
// /fitness-data route on jarvis (docs/plans/athletedata-link.md). They live in
// memory only: never put them in window.state, localStorage or Firestore, and
// never send them to Axis. Every other account gets a 403 and keeps "n/a".

const FRESH_MS = 10 * 60 * 1000;
let cache = null; // { key, at, value }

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

export function useWatchData(open) {
  const [value, setValue] = useState({});
  useEffect(() => {
    if (!open) return;
    const user = window.firebase && window.firebase.auth().currentUser;
    if (!user || user.isAnonymous || !window.JARVIS_PROXY_URL) { setValue({}); return; }
    const today = window._woLocalDayKey();
    const key = user.uid + '|' + today;
    if (cache && cache.key === key) {
      setValue(cache.value); // shown at once, even while a newer copy loads
      if (Date.now() - cache.at < FRESH_MS) return;
    } else {
      setValue({});
    }
    let stopped = false;
    load(user, today).catch(() => ({ error: true })).then(next => {
      // A failed refresh is not kept, so the next open tries again.
      if (!next.error && !next.connect) cache = { key, at: Date.now(), value: next };
      if (!stopped) setValue(old => (next.error ? { ...old, error: true } : next));
    });
    return () => { stopped = true; };
  }, [open]);
  return value;
}
