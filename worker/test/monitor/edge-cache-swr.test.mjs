import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

function createMemoryCaches(clock) {
  const store = new Map();
  return {
    default: {
      async match(request) {
        const key = typeof request === 'string' ? request : request.url;
        const entry = store.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt <= clock.now) {
          store.delete(key);
          return undefined;
        }
        return entry.response.clone();
      },
      async put(request, response) {
        const key = typeof request === 'string' ? request : request.url;
        const cc = response.headers.get('Cache-Control') || '';
        const match = cc.match(/s-maxage=(\d+)/i) || cc.match(/max-age=(\d+)/i);
        const ttlSec = match ? Number(match[1]) : 0;
        store.set(key, {
          response: response.clone(),
          expiresAt: clock.now + ttlSec * 1000,
        });
      },
    },
  };
}

test('anon edge cache serves stale response and revalidates in background', async () => {
  const clock = { now: 1_000_000 };
  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [clock.now] : args));
    }
    static now() {
      return clock.now;
    }
  }

  const caches = createMemoryCaches(clock);
  const loader = createWorkerLoader({
    db: null,
    globals: { caches, Date: FakeDate },
  });
  const { createAnonEdgeCache } = loader.load('worker/src/monitor/cache/edge-cache.ts');

  const edgeCache = createAnonEdgeCache({
    seconds: 10,
    staleWhileRevalidateSeconds: 20,
    header: 'X-Test-Cache',
    cachedAtHeader: 'X-Test-Cached-At',
  });

  const req = new Request('https://example.com/api/nodes/1/metrics?hours=1&step=60&series=');
  const initial = new Response(JSON.stringify({ v: 1 }), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=10' },
  });
  edgeCache.put(undefined, req, initial);
  assert.equal(initial.headers.get('X-Test-Cache'), 'miss');

  // Fresh hit at t + 5s
  clock.now += 5_000;
  const hit = await edgeCache.get(req);
  assert.ok(hit);
  assert.equal(hit.headers.get('X-Test-Cache'), 'hit');
  assert.equal(hit.headers.get('Server-Timing'), null);

  const hitWithTiming = await edgeCache.get(req, { serverTiming: true });
  assert.ok(hitWithTiming);
  assert.equal(hitWithTiming.headers.get('Server-Timing'), 'edge-cache;desc="hit";dur=0');
  assert.deepEqual(await hit.json(), { v: 1 });

  // Stale hit at t + 15s -> returns v:1 immediately and triggers revalidate -> updates to v:2
  clock.now += 10_000;
  const tasks = [];
  let revalidateCalls = 0;
  const stale = await edgeCache.get(req, {
    waitUntil: (p) => tasks.push(p),
    serverTiming: true,
    revalidate: async () => {
      revalidateCalls += 1;
      return new Response(JSON.stringify({ v: 2 }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=10' },
      });
    },
  });
  assert.ok(stale);
  assert.equal(stale.headers.get('X-Test-Cache'), 'stale');
  assert.equal(stale.headers.get('Server-Timing'), 'edge-cache;desc="stale";dur=0');
  assert.deepEqual(await stale.json(), { v: 1 });
  assert.equal(revalidateCalls, 1);

  await Promise.all(tasks);
  const refreshed = await edgeCache.get(req);
  assert.ok(refreshed);
  assert.equal(refreshed.headers.get('X-Test-Cache'), 'hit');
  assert.deepEqual(await refreshed.json(), { v: 2 });

  // Beyond seconds + swrSeconds -> expired miss
  clock.now += 35_000;
  const expired = await edgeCache.get(req);
  assert.equal(expired, null);
});
