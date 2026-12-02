import type { DrawingRecord } from '../../contracts/src/index.js';
import type { WorkspaceRequest } from './workspace.js';

export interface DrawingSnapshot {
  records: readonly DrawingRecord[];
  represented: ReadonlySet<string>;
  error: string | null;
}
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function validateDrawing(value: unknown, sessionId: string, drawingId?: string): DrawingRecord {
  if (!record(value) || value.sessionId !== sessionId || typeof value.drawingId !== 'string' || !value.drawingId
    || (drawingId !== undefined && value.drawingId !== drawingId)
    || !['sourceModelId', 'sourceVersionId', 'title', 'createdAt'].every(key => typeof value[key] === 'string' && value[key])) throw new Error('工程图身份与当前会话不匹配');
  if (!record(value.inspection) || !record(value.inspection.page) || ![value.inspection.page.width, value.inspection.page.height].every(size => typeof size === 'number' && Number.isFinite(size) && size > 0)) throw new Error('工程图纸面尺寸无效');
  if (!record(value.artifacts)) throw new Error('工程图文件记录不完整');
  for (const format of ['svg', 'fcstd']) {
    const artifact = value.artifacts[format];
    if (!record(artifact) || typeof artifact.fileName !== 'string' || !artifact.fileName || typeof artifact.mimeType !== 'string'
      || typeof artifact.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(artifact.sha256)
      || !Number.isSafeInteger(artifact.byteLength) || Number(artifact.byteLength) <= 0) throw new Error('工程图文件记录无效');
  }
  return value as unknown as DrawingRecord;
}

/** A session's independent drawing feed cannot break model history when unavailable. */
export class DrawingClient {
  private snapshot: DrawingSnapshot = { records: [], represented: new Set(), error: null };
  private listeners = new Set<() => void>();
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private disposed = false;
  constructor(readonly sessionId: string, private request: WorkspaceRequest,
    readonly open: (drawingId: string) => void, readonly openSource: (versionId: string) => void, private interval = 2000) {}
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    if (this.disposed) return () => {};
    this.listeners.add(listener); if (this.listeners.size === 1) void this.refresh();
    return () => { this.listeners.delete(listener); if (!this.listeners.size) { clearTimeout(this.timer); this.controller?.abort(); } };
  };
  private publish(update: Partial<DrawingSnapshot>) {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...update }; for (const listener of this.listeners) listener();
  }
  markRepresented(ids: readonly string[]) {
    const represented = new Set([...this.snapshot.represented, ...ids]);
    if (represented.size !== this.snapshot.represented.size) this.publish({ represented });
  }
  refresh = (): Promise<void> => {
    if (this.disposed) return Promise.resolve();
    if (this.pending) return this.pending;
    clearTimeout(this.timer); const controller = new AbortController(); this.controller = controller;
    this.pending = this.request('freecad/drawings', { sessionId: this.sessionId }, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(value)) throw new Error('工程图历史格式无效');
      const records = value.map(item => validateDrawing(item, this.sessionId));
      this.publish({ records: [...new Map(records.map(item => [item.drawingId, item])).values()], error: null });
    }).catch((error: unknown) => { if (!controller.signal.aborted) this.publish({ error: error instanceof Error ? error.message : '工程图历史加载失败' }); })
      .finally(() => { this.pending = undefined; if (this.controller === controller) this.controller = undefined; if (!this.disposed && this.listeners.size) this.timer = setTimeout(() => { void this.refresh(); }, this.interval); });
    return this.pending;
  };
  async load(drawingId: string, signal?: AbortSignal): Promise<{ record: DrawingRecord; svg: string }> {
    const drawing = validateDrawing(await this.request('freecad/drawing', { sessionId: this.sessionId, drawingId }, signal), this.sessionId, drawingId);
    const blob = await this.file(drawing, 'svg', signal);
    return { record: drawing, svg: await blob.text() };
  }
  async file(drawing: DrawingRecord, format: 'svg' | 'fcstd', signal?: AbortSignal): Promise<Blob> {
    validateDrawing(drawing, this.sessionId);
    const artifact = drawing.artifacts[format];
    const chunks: Uint8Array<ArrayBuffer>[] = []; let offset = 0;
    while (offset < artifact.byteLength) {
      const value = await this.request('freecad/drawing-chunk', { sessionId: this.sessionId, drawingId: drawing.drawingId, format, offset }, signal);
      if (!record(value) || value.offset !== offset || value.total !== artifact.byteLength || value.sha256 !== artifact.sha256
        || value.fileName !== artifact.fileName || value.mimeType !== artifact.mimeType || typeof value.data !== 'string') throw new Error('工程图文件身份发生变化，请重新加载');
      const bytes = Uint8Array.from(atob(value.data), character => character.charCodeAt(0));
      if (!bytes.length || bytes.length > 65536 || offset + bytes.length > artifact.byteLength) throw new Error('工程图文件数据不完整');
      chunks.push(bytes); offset += bytes.length;
      if (value.eof !== (offset === artifact.byteLength)) throw new Error('工程图文件长度不一致');
    }
    const blob = new Blob(chunks, { type: artifact.mimeType });
    if (globalThis.crypto?.subtle) {
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(byte => byte.toString(16).padStart(2, '0')).join('');
      if (digest !== artifact.sha256.toLowerCase()) throw new Error('工程图文件校验失败');
    }
    return blob;
  }
  async download(drawing: DrawingRecord, format: 'svg' | 'fcstd') {
    const url = URL.createObjectURL(await this.file(drawing, format));
    const link = document.createElement('a'); link.href = url; link.download = drawing.artifacts[format].fileName;
    document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  dispose() { this.disposed = true; clearTimeout(this.timer); this.controller?.abort(); this.listeners.clear(); }
}
