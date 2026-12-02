import type { PreviewScene } from '../../contracts/src/index.js';
import { validatePreview } from './preview.js';

export interface PreviewCacheOptions {
  /** Budget for retained parsed scenes, estimated from their arrays and metadata. */
  maxBytes?: number;
  maxEntries?: number;
  idleMs?: number;
  /** Test clock; production uses wall time only for idle expiration. */
  now?: () => number;
}
export interface PreviewCacheStats {
  requests: number;
  cacheHits: number;
  coalesced: number;
  loads: number;
  aborts: number;
  failures: number;
  evictions: number;
  expirations: number;
  oversized: number;
  entries: number;
  bytes: number;
  inflight: number;
  consumers: number;
}
type Loader = (signal: AbortSignal) => Promise<unknown>;
interface CachedScene { sessionId: string; scene: PreviewScene; bytes: number; expiresAt: number; invalidated?: boolean }
interface Consumer {
  resolve(scene: PreviewScene): void;
  reject(error: unknown): void;
  detach(): void;
}
interface Flight {
  key: string;
  sessionId: string;
  versionId: string;
  controller: AbortController;
  consumers: Set<Consumer>;
}

const cancelled = (reason?: unknown) => reason instanceof Error ? reason : new DOMException('模型预览加载已取消', 'AbortError');
const boundedInteger = (value: number | undefined, fallback: number, name: string) => {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) throw new Error(`${name} must be a non-negative safe integer`);
  return resolved;
};

/**
 * A conservative structural weight for parsed JSON. This is a cache budget,
 * not a claim about a JavaScript engine's measured heap or Three.js GPU memory.
 * Count numbers at eight bytes and include nested array/object/string overhead
 * without serializing a second copy of a potentially large mesh.
 */
export function estimatePreviewBytes(scene: PreviewScene): number {
  const stringBytes = (value: string | undefined) => typeof value === 'string' ? 24 + value.length * 2 : 0;
  let bytes = 320 + stringBytes(scene.modelId) + stringBytes(scene.versionId);
  for (const mesh of scene.meshes) {
    bytes += 256 + stringBytes(mesh.objectId) + stringBytes(mesh.label) + stringBytes(mesh.instancePath)
      + stringBytes(mesh.color) + stringBytes(mesh.geometryKind) + (mesh.positions.length + mesh.indices.length) * 8;
    for (const face of mesh.faces) bytes += 80 + stringBytes(face.elementKey);
    for (const edge of mesh.edges) bytes += 96 + stringBytes(edge.elementKey) + edge.points.length * 64;
  }
  return bytes;
}

/**
 * One cache per plugin, shared across cards and the expanded preview. Keys
 * include the session so a cached scene cannot bypass another session's RPC.
 * Scenes represent immutable saved versions and consumers must not mutate them.
 */
export class PreviewCache {
  private readonly ready = new Map<string, CachedScene>();
  private readonly flights = new Map<string, Flight>();
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly idleMs: number;
  private readonly now: () => number;
  private bytes = 0;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private counters = { requests: 0, cacheHits: 0, coalesced: 0, loads: 0, aborts: 0, failures: 0,
    evictions: 0, expirations: 0, oversized: 0 };

  constructor(options: PreviewCacheOptions = {}) {
    this.maxBytes = boundedInteger(options.maxBytes, 64 * 1024 * 1024, 'maxBytes');
    this.maxEntries = boundedInteger(options.maxEntries, 12, 'maxEntries');
    this.idleMs = boundedInteger(options.idleMs, 60_000, 'idleMs');
    this.now = options.now ?? Date.now;
  }

  get(sessionId: string, versionId: string, loader: Loader, signal?: AbortSignal): Promise<PreviewScene> {
    if (this.disposed) return Promise.reject(cancelled());
    if (signal?.aborted) return Promise.reject(cancelled(signal.reason));
    this.counters.requests++;
    this.expire();
    const key = JSON.stringify([sessionId, versionId]);
    const cached = this.ready.get(key);
    if (cached) {
      this.counters.cacheHits++;
      cached.expiresAt = this.now() + this.idleMs;
      this.ready.delete(key); this.ready.set(key, cached);
      this.scheduleExpiration();
      return Promise.resolve().then(() => {
        if (this.disposed || cached.invalidated || signal?.aborted) throw cancelled(signal?.reason);
        return cached.scene;
      });
    }
    let flight = this.flights.get(key);
    if (flight) this.counters.coalesced++;
    else {
      flight = { key, sessionId, versionId, controller: new AbortController(), consumers: new Set() };
      this.flights.set(key, flight);
      const pending = flight;
      // Register the first consumer before executing a loader that may throw.
      // Consumers cancelled in this turn also avoid starting unnecessary work.
      void Promise.resolve().then(async () => {
        if (this.flights.get(key) !== pending) return;
        this.counters.loads++;
        try {
          const value = await loader(pending.controller.signal);
          if (this.disposed || this.flights.get(key) !== pending) return;
          const scene = validatePreview(value, versionId);
          this.retain(key, sessionId, scene);
          this.flights.delete(key);
          for (const consumer of pending.consumers) { consumer.detach(); consumer.resolve(scene); }
          pending.consumers.clear();
        } catch (error) {
          if (this.flights.get(key) !== pending) return;
          this.flights.delete(key);
          this.counters.failures++;
          for (const consumer of pending.consumers) { consumer.detach(); consumer.reject(error); }
          pending.consumers.clear();
        }
      });
    }
    const pending = flight;
    return new Promise<PreviewScene>((resolve, reject) => {
      const consumer: Consumer = { resolve, reject, detach: () => signal?.removeEventListener('abort', abort) };
      const abort = () => {
        if (!pending.consumers.delete(consumer)) return;
        consumer.detach(); reject(cancelled(signal?.reason));
        if (!pending.consumers.size) this.cancelFlight(pending);
      };
      pending.consumers.add(consumer);
      signal?.addEventListener('abort', abort, { once: true });
      // Covers custom AbortSignal implementations that abort during subscription.
      if (signal?.aborted) abort();
    });
  }

  stats(): Readonly<PreviewCacheStats> {
    return Object.freeze({ ...this.counters, entries: this.ready.size, bytes: this.bytes, inflight: this.flights.size,
      consumers: [...this.flights.values()].reduce((total, flight) => total + flight.consumers.size, 0) });
  }

  clearSession(sessionId: string): void {
    for (const [key, cached] of this.ready) if (cached.sessionId === sessionId) { cached.invalidated = true; this.remove(key); }
    for (const flight of this.flights.values()) if (flight.sessionId === sessionId) this.cancelFlight(flight);
    this.scheduleExpiration();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.timer); this.timer = undefined;
    this.ready.clear(); this.bytes = 0;
    for (const flight of this.flights.values()) this.cancelFlight(flight);
  }

  private cancelFlight(flight: Flight): void {
    if (this.flights.get(flight.key) !== flight) return;
    this.flights.delete(flight.key);
    this.counters.aborts++;
    for (const consumer of flight.consumers) { consumer.detach(); consumer.reject(cancelled()); }
    flight.consumers.clear();
    flight.controller.abort(cancelled());
  }

  private retain(key: string, sessionId: string, scene: PreviewScene): void {
    const bytes = estimatePreviewBytes(scene);
    if (bytes > this.maxBytes || !this.maxEntries || !this.idleMs) { this.counters.oversized++; return; }
    this.expire();
    while (this.ready.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      const oldest = this.ready.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest); this.counters.evictions++;
    }
    this.ready.set(key, { sessionId, scene, bytes, expiresAt: this.now() + this.idleMs });
    this.bytes += bytes;
    this.scheduleExpiration();
  }

  private remove(key: string): void {
    const cached = this.ready.get(key);
    if (cached) { this.bytes -= cached.bytes; this.ready.delete(key); }
  }

  private expire(): void {
    const now = this.now();
    for (const [key, cached] of this.ready) {
      if (cached.expiresAt <= now) { this.remove(key); this.counters.expirations++; }
    }
  }

  private scheduleExpiration(): void {
    clearTimeout(this.timer); this.timer = undefined;
    if (this.disposed || !this.ready.size) return;
    const next = Math.min(...[...this.ready.values()].map(cached => cached.expiresAt));
    this.timer = setTimeout(() => { this.timer = undefined; this.expire(); this.scheduleExpiration(); }, Math.max(1, next - this.now()));
    // The same module is exercised in Node; retained previews must not keep a
    // CLI or test process alive. Browser timer handles have no unref method.
    this.timer.unref?.();
  }
}
