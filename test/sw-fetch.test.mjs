// Locks in how public/sw.js answers fetches.
// Run: npm run test:sw
//
// WHY THIS EXISTS (2026-12-20): two service-worker bugs showed up in the
// Firebase 12 browser test.
//   1. staleWhileRevalidate handed respondWith() `undefined` when the network
//      failed and nothing was cached, so Chrome logged "Failed to convert
//      value to 'Response'" for every offline miss.
//   2. The Centerpost Workers (*.workers.dev) were not pass-through, so their
//      GET replies (fetched with a sign-in token) were cached and ops.html was
//      served the previous load's numbers first.
//
// How it works: load the real sw.js into a node:vm context with a fake `self`,
// a fake Cache Storage and a fake `fetch`, then dispatch fetch events to the
// handler sw.js registers. No browser and no network.

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SW_SOURCE = readFileSync(join(root, 'public', 'sw.js'), 'utf8');
const ORIGIN = 'https://centerpost.app';

// Load sw.js. `network` decides what fetch() does: a function returning a
// Response, or 'offline' to make every fetch reject.
function loadSW({ network = 'offline', cached = {} } = {}) {
  const handlers = {};
  const store = new Map(Object.entries(cached));
  const fetchCalls = [];
  const cache = {
    match: async (req) => {
      const r = store.get(typeof req === 'string' ? req : req.url);
      return r ? r.clone() : undefined;
    },
    put: async (req, resp) => { store.set(typeof req === 'string' ? req : req.url, resp); },
    delete: async (req) => store.delete(typeof req === 'string' ? req : req.url),
  };
  const ctx = {
    self: {
      addEventListener: (type, fn) => { handlers[type] = fn; },
      location: { origin: ORIGIN },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
    },
    caches: { open: async () => cache, keys: async () => [], delete: async () => true },
    fetch: async (req) => {
      fetchCalls.push(typeof req === 'string' ? req : req.url);
      if (network === 'offline') throw new TypeError('Failed to fetch');
      return network(req);
    },
    URL, Response, Headers, Promise, setTimeout, clearTimeout, console,
  };
  vm.runInNewContext(SW_SOURCE, ctx, { filename: 'sw.js' });
  return { handlers, store, fetchCalls };
}

// Dispatch one GET fetch event. Returns { handled, response }: handled is false
// when sw.js left the request alone (it goes straight to the network).
async function dispatch(sw, url, destination = 'script') {
  let responded = null;
  const event = {
    request: { method: 'GET', url, mode: 'cors', destination },
    respondWith: (p) => { responded = p; },
  };
  sw.handlers.fetch(event);
  if (!responded) return { handled: false };
  return { handled: true, response: await responded };
}

const WORKER_GET = 'https://centerpost-pulse.example.workers.dev/data';
const FONT = 'https://fonts.gstatic.com/s/dmsans/v1/font.woff2';

test('a GET to a Centerpost Worker is not intercepted', async () => {
  const sw = loadSW({ network: () => new Response('{}') });
  const r = await dispatch(sw, WORKER_GET, '');
  assert.equal(r.handled, false, 'workers.dev must be pass-through');
  assert.equal(sw.store.size, 0, 'nothing from a Worker is cached');
});

test('a GET to api.centerpost.app is not intercepted', async () => {
  const sw = loadSW({ network: () => new Response('{}') });
  const r = await dispatch(sw, 'https://api.centerpost.app/ops-analytics', '');
  assert.equal(r.handled, false, 'api.centerpost.app must be pass-through');
  assert.equal(sw.store.size, 0, 'nothing from jarvis is cached');
});

test('Firebase hosts are still not intercepted', async () => {
  const sw = loadSW();
  const r = await dispatch(sw, 'https://firestore.googleapis.com/v1/projects/x', '');
  assert.equal(r.handled, false);
});

test('offline with nothing cached: a network-error Response, not undefined', async () => {
  const sw = loadSW({ network: 'offline' });
  const r = await dispatch(sw, FONT, 'font');
  assert.equal(r.handled, true);
  assert.ok(r.response instanceof Response, 'respondWith got a real Response');
  assert.equal(r.response.type, 'error');
});

test('offline with a cached copy: the cached copy is served', async () => {
  const sw = loadSW({
    network: 'offline',
    cached: { [FONT]: new Response('cached-font', { headers: { 'content-type': 'font/woff2' } }) },
  });
  const r = await dispatch(sw, FONT, 'font');
  assert.equal(await r.response.text(), 'cached-font');
});

test('online with nothing cached: the fresh reply is served and cached', async () => {
  const sw = loadSW({
    network: () => new Response('fresh-font', { headers: { 'content-type': 'font/woff2' } }),
  });
  const r = await dispatch(sw, FONT, 'font');
  assert.equal(await r.response.text(), 'fresh-font');
  await new Promise((res) => setTimeout(res, 0)); // let the background cache.put land
  assert.ok(sw.store.has(FONT), 'fresh reply was cached for next time');
});

test('online with a cached copy: the cached copy is served first (stale-while-revalidate)', async () => {
  const sw = loadSW({
    network: () => new Response('fresh-font', { headers: { 'content-type': 'font/woff2' } }),
    cached: { [FONT]: new Response('cached-font', { headers: { 'content-type': 'font/woff2' } }) },
  });
  const r = await dispatch(sw, FONT, 'font');
  assert.equal(await r.response.text(), 'cached-font');
  assert.deepEqual(sw.fetchCalls, [FONT], 'and the network is still asked, for next time');
});
