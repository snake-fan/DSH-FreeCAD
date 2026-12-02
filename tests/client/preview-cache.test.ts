import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { PreviewCache, estimatePreviewBytes } from '../../packages/client/src/preview-cache.js';
import type { PreviewScene } from '../../packages/contracts/src/index.js';

const preview = (versionId = 'v1', modelId = 'model'): PreviewScene => ({
  schemaVersion: 1, versionId, modelId, units: 'mm', bounds: { min: [0, 0, 0], max: [1, 1, 0] },
  meshes: [{ objectId: 'Pad', label: 'Native plate', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2],
    faces: [{ elementKey: 'Face7', start: 0, count: 1 }], edges: [{ elementKey: 'Edge3', points: [[0, 0, 0], [1, 0, 0]] }] }],
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('cards and expanded preview share one load and validated scene without changing topology identities', async t => {
  const cache = new PreviewCache(); t.after(() => cache.dispose());
  const pending = deferred<unknown>(), scene = preview(); let calls = 0;
  const loader = async () => { calls++; return pending.promise; };
  const card = cache.get('session', 'v1', loader), sidebar = cache.get('session', 'v1', loader);
  await Promise.resolve(); assert.equal(calls, 1);
  assert.equal(cache.stats().consumers, 2);
  pending.resolve(scene);
  const [first, second] = await Promise.all([card, sidebar]);
  assert.equal(first, second); assert.equal(first, scene);
  assert.equal(first.meshes[0].faces[0].elementKey, 'Face7');
  assert.equal(first.meshes[0].edges[0].elementKey, 'Edge3');
  assert.equal(await cache.get('session', 'v1', loader), scene);
  assert.equal(calls, 1);
  assert.deepEqual({ loads: cache.stats().loads, coalesced: cache.stats().coalesced, hits: cache.stats().cacheHits }, { loads: 1, coalesced: 1, hits: 1 });
});

test('a card leaving the viewport does not abort the expanded preview subscriber', async t => {
  const cache = new PreviewCache(); t.after(() => cache.dispose());
  const pending = deferred<unknown>(), cardAbort = new AbortController(); let underlying!: AbortSignal;
  const loader = async (signal: AbortSignal) => { underlying = signal; return pending.promise; };
  const card = cache.get('s', 'v1', loader, cardAbort.signal);
  const sidebar = cache.get('s', 'v1', loader);
  const cancelled = assert.rejects(card, { name: 'AbortError' });
  await Promise.resolve(); cardAbort.abort(); await cancelled;
  assert.equal(underlying.aborted, false); assert.equal(cache.stats().consumers, 1);
  pending.resolve(preview()); assert.equal((await sidebar).versionId, 'v1');
  assert.equal(cache.stats().entries, 1); assert.equal(cache.stats().aborts, 0);
});

test('last cancellation aborts the transport and late data cannot replace a newly loaded scene', async t => {
  const cache = new PreviewCache(); t.after(() => cache.dispose());
  const old = deferred<unknown>(), abort = new AbortController(); let transport!: AbortSignal;
  const first = cache.get('s', 'v1', async signal => { transport = signal; return old.promise; }, abort.signal);
  const rejection = assert.rejects(first, { name: 'AbortError' });
  await Promise.resolve(); abort.abort(); await rejection;
  assert.equal(transport.aborted, true); assert.equal(cache.stats().inflight, 0);
  const fresh = preview('v1', 'fresh');
  assert.equal(await cache.get('s', 'v1', async () => fresh), fresh);
  old.resolve(preview('v1', 'late')); await delay(0);
  assert.equal(await cache.get('s', 'v1', async () => assert.fail('fresh cache was lost')), fresh);
  assert.equal(cache.stats().loads, 2); assert.equal(cache.stats().entries, 1);
});

test('session and version identities isolate results, even when IDs contain separators', async t => {
  const cache = new PreviewCache(); t.after(() => cache.dispose());
  const a = preview('b/c', 'a'), b = preview('c', 'a/b'), next = preview('next');
  assert.equal(await cache.get('a', 'b/c', async () => a), a);
  assert.equal(await cache.get('a/b', 'c', async () => b), b);
  assert.equal(await cache.get('a', 'next', async () => next), next);
  assert.equal(cache.stats().loads, 3); assert.equal(cache.stats().entries, 3);
  cache.clearSession('a');
  assert.equal(cache.stats().entries, 1);
  assert.equal(await cache.get('a/b', 'c', async () => assert.fail('other session was cleared')), b);
});

test('transport or topology validation failures are shared and retryable instead of cached', async t => {
  const cache = new PreviewCache(); t.after(() => cache.dispose());
  const pending = deferred<unknown>();
  const a = cache.get('s', 'v1', async () => pending.promise), b = cache.get('s', 'v1', async () => assert.fail('duplicate request'));
  const both = Promise.all([assert.rejects(a, /offline/), assert.rejects(b, /offline/)]);
  pending.reject(new Error('offline')); await both;
  const invalid = preview(); invalid.meshes[0].faces[0].count = 2;
  await assert.rejects(cache.get('s', 'v1', async () => invalid), /面映射/);
  await assert.rejects(cache.get('s', 'v1', async () => preview('wrong')), /版本/);
  assert.equal(cache.stats().entries, 0);
  assert.equal((await cache.get('s', 'v1', async () => preview())).versionId, 'v1');
  assert.equal(cache.stats().failures, 3); assert.equal(cache.stats().loads, 4);
});

test('LRU retention obeys both entry count and estimated parsed-data budget', async t => {
  const unitBytes = estimatePreviewBytes(preview());
  const cache = new PreviewCache({ maxEntries: 2, maxBytes: unitBytes * 2 }); t.after(() => cache.dispose());
  const a = preview('v1'), b = preview('v2'), c = preview('v3');
  await cache.get('s', 'v1', async () => a); await cache.get('s', 'v2', async () => b);
  await cache.get('s', 'v1', async () => assert.fail('recent entry missing'));
  await cache.get('s', 'v3', async () => c);
  assert.equal(cache.stats().entries, 2); assert.equal(cache.stats().bytes, unitBytes * 2);
  assert.equal(await cache.get('s', 'v1', async () => assert.fail('MRU entry was evicted')), a);
  let reloaded = false;
  await cache.get('s', 'v2', async () => { reloaded = true; return b; });
  assert.equal(reloaded, true); assert.equal(cache.stats().evictions, 2);
  const memory = new PreviewCache({ maxEntries: 12, maxBytes: unitBytes + 1 }); t.after(() => memory.dispose());
  await memory.get('s', 'v1', async () => a); await memory.get('s', 'v2', async () => b);
  assert.equal(memory.stats().entries, 1); assert.ok(memory.stats().bytes <= unitBytes + 1);
});

test('an oversized scene is shared while loading but is not retained between visits', async t => {
  const cache = new PreviewCache({ maxBytes: 1 }); t.after(() => cache.dispose());
  const scene = preview(); let calls = 0;
  const loader = async () => { calls++; return scene; };
  assert.deepEqual(await Promise.all([cache.get('s', 'v1', loader), cache.get('s', 'v1', loader)]), [scene, scene]);
  assert.equal(calls, 1); assert.equal(cache.stats().entries, 0); assert.equal(cache.stats().bytes, 0);
  await cache.get('s', 'v1', loader); assert.equal(calls, 2); assert.equal(cache.stats().oversized, 2);
});

test('idle expiration releases retained data and cache hits extend the idle lifetime', async t => {
  let now = 0;
  const cache = new PreviewCache({ idleMs: 100, now: () => now }); t.after(() => cache.dispose());
  let calls = 0; const loader = async () => { calls++; return preview(); };
  await cache.get('s', 'v1', loader); now = 90;
  await cache.get('s', 'v1', loader); now = 110;
  await cache.get('s', 'v1', loader); assert.equal(calls, 1);
  now = 211; await cache.get('s', 'v1', loader);
  assert.equal(calls, 2); assert.equal(cache.stats().expirations, 1);
  const timed = new PreviewCache({ idleMs: 5 }); t.after(() => timed.dispose());
  await timed.get('s', 'v1', loader); await delay(30);
  assert.equal(timed.stats().entries, 0); assert.equal(timed.stats().bytes, 0);
});

test('session clearing and disposal reject waiters, release memory and ignore late completions', async () => {
  const cache = new PreviewCache();
  const a = deferred<unknown>(), b = deferred<unknown>();
  const first = cache.get('a', 'v1', async () => a.promise), second = cache.get('b', 'v1', async () => b.promise);
  const firstCancelled = assert.rejects(first, { name: 'AbortError' });
  const secondCancelled = assert.rejects(second, { name: 'AbortError' });
  await Promise.resolve(); cache.clearSession('a'); await firstCancelled;
  assert.equal(cache.stats().inflight, 1); cache.dispose(); await secondCancelled;
  a.resolve(preview()); b.resolve(preview()); await delay(0);
  assert.deepEqual({ entries: cache.stats().entries, bytes: cache.stats().bytes, inflight: cache.stats().inflight, consumers: cache.stats().consumers },
    { entries: 0, bytes: 0, inflight: 0, consumers: 0 });
  await assert.rejects(cache.get('c', 'v1', async () => assert.fail('disposed loader executed')), { name: 'AbortError' });
});

test('already-aborted requests and same-turn unmounts never start the loader', async t => {
  const cache = new PreviewCache(); t.after(() => cache.dispose());
  const abort = new AbortController(); abort.abort();
  await assert.rejects(cache.get('s', 'v1', async () => assert.fail('aborted load executed'), abort.signal), { name: 'AbortError' });
  const quick = new AbortController();
  const request = cache.get('s', 'v1', async () => assert.fail('unmounted load executed'), quick.signal);
  const cancelled = assert.rejects(request, { name: 'AbortError' }); quick.abort(); await cancelled;
  assert.equal(cache.stats().loads, 0);
});

test('clearing a session also cancels a cache hit not yet delivered to its subscriber', async t => {
  const cache = new PreviewCache(); t.after(() => cache.dispose());
  await cache.get('s', 'v1', async () => preview());
  const hit = cache.get('s', 'v1', async () => assert.fail('cache hit requested transport'));
  const rejected = assert.rejects(hit, { name: 'AbortError' });
  cache.clearSession('s'); await rejected;
  assert.equal(cache.stats().entries, 0);
});
