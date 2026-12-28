import { useEffect, useState } from 'react';

// Watch and food numbers for the Personal Wellness page, from the owner-only
// /fitness-data route on jarvis (docs/plans/athletedata-link.md). They live in
// memory only: never put them in window.state, localStorage or Firestore, and
// never send them to Axis. Every other account gets a 403 and keeps "n/a".

const FRESH_MS = 10 * 60 * 1000;
let cache = null; // { key, at, value }

// { data } when it worked, {} when this account has no link, { error } otherwise.
async function load(user, today) {
  const token = await user.getIdToken();
  const res = await fetch(window.JARVIS_PROXY_URL + '/fitness-data?today=' + today, {
    headers: { Authorization: 'Bearer ' + token },
  });
  // Not the owner, no route yet, or no key yet: the page stays as it was.
  if (res.status === 403 || res.status === 404 || res.status === 503) return {};
  if (!res.ok) return { error: true };
  return { data: await res.json() };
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
      if (!next.error) cache = { key, at: Date.now(), value: next };
      if (!stopped) setValue(old => (next.error ? { ...old, error: true } : next));
    });
    return () => { stopped = true; };
  }, [open]);
  return value;
}
