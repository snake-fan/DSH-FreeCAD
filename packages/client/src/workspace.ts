import type { ModelVersion } from '../../contracts/src/index.js';
import type { EditorRecord } from '../../core/src/store.js';

export interface WorkspaceSnapshot {
  versions: readonly ModelVersion[];
  editors: readonly EditorRecord[];
  representedVersions: ReadonlySet<string>;
  loading: boolean;
  error: string | null;
}

export type WorkspaceRequest = (endpoint: string, payload: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function sessionRows<T>(value: unknown, sessionId: string, key: string): T[] {
  if (!Array.isArray(value)) throw new Error('FreeCAD 模型历史格式无效');
  const unique = new Map<string, T>();
  for (const row of value) {
    if (!record(row) || row.sessionId !== sessionId || typeof row[key] !== 'string') throw new Error('FreeCAD 模型历史与当前会话不匹配');
    unique.set(row[key], row as T);
  }
  return [...unique.values()];
}

/** Session-owned polling; UI contributions share one request stream and stable snapshot. */
export class WorkspaceState {
  private snapshot: WorkspaceSnapshot = { versions: [], editors: [], representedVersions: new Set(), loading: true, error: null };
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  private pending: Promise<void> | undefined;
  private disposed = false;

  constructor(private readonly sessionId: string, private readonly request: WorkspaceRequest, private readonly interval = 2000) {}

  getSnapshot = (): WorkspaceSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    if (this.listeners.size === 1) void this.refresh();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) { clearTimeout(this.timer); this.timer = undefined; this.controller?.abort(); }
    };
  };

  private publish(update: Partial<WorkspaceSnapshot>): void {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...update };
    for (const listener of this.listeners) listener();
  }

  /** Retain known transcript versions across virtualized turn unmounts. */
  markRepresented(versionIds: readonly string[]): void {
    const represented = new Set(this.snapshot.representedVersions);
    for (const id of versionIds) represented.add(id);
    if (represented.size !== this.snapshot.representedVersions.size) this.publish({ representedVersions: represented });
  }

  refresh = (): Promise<void> => {
    if (this.disposed) return Promise.resolve();
    if (this.pending) return this.pending;
    clearTimeout(this.timer);
    const controller = new AbortController();
    this.controller = controller;
    const read = (endpoint: string) => this.request(endpoint, { sessionId: this.sessionId }, controller.signal);
    this.pending = Promise.all([read('freecad/list'), read('freecad/editors')]).then(([versions, editors]) => {
      if (controller.signal.aborted) return;
      this.publish({ versions: sessionRows<ModelVersion>(versions, this.sessionId, 'versionId'), editors: sessionRows<EditorRecord>(editors, this.sessionId, 'editId'), loading: false, error: null });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) this.publish({ loading: false, error: error instanceof Error ? error.message : 'FreeCAD 模型历史加载失败' });
    }).finally(() => {
      this.pending = undefined;
      if (this.controller === controller) this.controller = undefined;
      if (!this.disposed && this.listeners.size) this.timer = setTimeout(() => { void this.refresh(); }, this.interval);
    });
    return this.pending;
  };

  dispose(): void {
    this.disposed = true; clearTimeout(this.timer); this.controller?.abort(); this.listeners.clear();
  }
}
