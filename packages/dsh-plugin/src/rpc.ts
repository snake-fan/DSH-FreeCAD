import { clientRequestSchema, type ConnectionRpcHandler, type ConnectionRpcHandlerResult, type HostConnectionHandle } from '@deepseek-ai/dsh-client-connection';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { DrawingFormat, DrawingRecord, EnvironmentStatus, ExportModelInput, ModelCapabilities, ModelExport, ModelVersion, PreviewScene } from '../../contracts/src/index.js';
import { drawingFormat } from '../../core/src/drawing.js';
import type { EditorRecord, JobRecord, ModelEvent } from '../../core/src/store.js';

export interface FreeCadReadService {
  status(): EnvironmentStatus | Promise<EnvironmentStatus>;
  listVersions(sessionId: string): ModelVersion[] | Promise<ModelVersion[]>;
  getVersion(sessionId: string, versionId: string): ModelVersion | Promise<ModelVersion>;
  getPreview(sessionId: string, versionId: string): PreviewScene | Promise<PreviewScene>;
}

export interface FreeCadWorkspaceService extends FreeCadReadService {
  openEditor(sessionId: string, versionId: string): Promise<EditorRecord>;
  listEditors(sessionId: string): EditorRecord[] | Promise<EditorRecord[]>;
  listJobs(sessionId: string): JobRecord[] | Promise<JobRecord[]>;
  listEvents(sessionId: string, afterSequence?: number): ModelEvent[] | Promise<ModelEvent[]>;
  cancelJob(sessionId: string, jobId: string): unknown | Promise<unknown>;
  selectCurrent(sessionId: string, versionId: string, expectedCurrentVersionId: string | null, expectedEditorRevision?: number): ModelVersion | Promise<ModelVersion>;
}

export interface FreeCadExportService {
  capabilities(signal?: AbortSignal): Promise<ModelCapabilities>;
  exportModel(input: ExportModelInput): Promise<ModelExport>;
  getExportFile(sessionId: string, exportId: string): Promise<{ path: string; fileName: string; mimeType: string }>;
  getExportChunk(sessionId: string, exportId: string, offset: number): Promise<{
    data: string; offset: number; total: number; eof: boolean; fileName: string; mimeType: string; sha256?: string;
  }>;
}

export interface FreeCadDrawingService {
  listDrawings(sessionId: string): Promise<DrawingRecord[]>;
  getDrawing(sessionId: string, drawingId: string): Promise<DrawingRecord>;
  getDrawingFile(sessionId: string, drawingId: string, format: DrawingFormat): Promise<{ path: string; fileName: string; mimeType: string; sha256: string }>;
  getDrawingChunk(sessionId: string, drawingId: string, format: DrawingFormat, offset: number): Promise<{
    data: string; offset: number; total: number; eof: boolean; fileName: string; mimeType: string; sha256: string;
  }>;
}

export function drawingDownloadUrl(sessionId: string, drawingId: string, format: DrawingFormat): string {
  return `/api/freecad/drawing-file?${new URLSearchParams({ sessionId, drawingId, format })}`;
}

export function exportDownloadUrl(sessionId: string, exportId: string): string {
  return `/api/freecad/export-file?${new URLSearchParams({ sessionId, exportId })}`;
}

function failure(code: string, message: string): ConnectionRpcHandlerResult {
  return { ok: false, error: { code, message, details: {} } };
}

function readId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 256) {
    throw new Error(`${field} must be a non-empty string of at most 256 characters.`);
  }
  return value;
}

const endpoints = ['freecad/status', 'freecad/list', 'freecad/preview', 'freecad/editors', 'freecad/jobs',
  'freecad/events', 'freecad/open-editor', 'freecad/cancel-job', 'freecad/select-current', 'freecad/formats', 'freecad/export', 'freecad/export-chunk',
  'freecad/drawings', 'freecad/drawing', 'freecad/drawing-chunk'];

/** Connection authenticates the peer; every operation also carries its exact session. */
export function createReadHandler(service: FreeCadReadService & Partial<FreeCadWorkspaceService & FreeCadExportService & FreeCadDrawingService>): ConnectionRpcHandler {
  return async (endpoint, payload, signal, peer) => {
    if (peer.principal.kind !== 'owner') return failure('FORBIDDEN', 'Only the local DSH owner can access FreeCAD models.');
    try {
      signal.throwIfAborted();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return failure('INVALID_PARAMS', 'FreeCAD RPC payload must be an object.');
      }
      const args = payload as Record<string, unknown>;
      let value: unknown;
      if (endpoint === 'freecad/status') {
        value = await service.status();
      } else if (endpoint === 'freecad/formats' && service.capabilities) {
        value = await service.capabilities(signal);
      } else if (endpoint === 'freecad/list') {
        value = await service.listVersions(readId(args.sessionId, 'sessionId'));
      } else if (endpoint === 'freecad/preview') {
        value = await service.getPreview(readId(args.sessionId, 'sessionId'), readId(args.versionId, 'versionId'));
      } else if (endpoint === 'freecad/editors' && service.listEditors) {
        value = await service.listEditors(readId(args.sessionId, 'sessionId'));
      } else if (endpoint === 'freecad/jobs' && service.listJobs) {
        value = await service.listJobs(readId(args.sessionId, 'sessionId'));
      } else if (endpoint === 'freecad/events' && service.listEvents) {
        const after = args.afterSequence ?? 0;
        if (!Number.isSafeInteger(after) || Number(after) < 0) throw new Error('afterSequence must be a non-negative integer.');
        value = await service.listEvents(readId(args.sessionId, 'sessionId'), Number(after));
      } else if (endpoint === 'freecad/open-editor' && service.openEditor) {
        value = await service.openEditor(readId(args.sessionId, 'sessionId'), readId(args.versionId, 'versionId'));
      } else if (endpoint === 'freecad/cancel-job' && service.cancelJob) {
        value = await service.cancelJob(readId(args.sessionId, 'sessionId'), readId(args.jobId, 'jobId'));
      } else if (endpoint === 'freecad/select-current' && service.selectCurrent) {
        // The client must explicitly submit the baseline it showed to the user.
        // Missing or stale baselines cannot silently overwrite a newer choice.
        const expected = args.expectedCurrentVersionId === null ? null : readId(args.expectedCurrentVersionId, 'expectedCurrentVersionId');
        const revision = args.expectedEditorRevision;
        if (revision !== undefined && (!Number.isSafeInteger(revision) || Number(revision) < 0)) throw new Error('expectedEditorRevision must be a non-negative integer.');
        value = await service.selectCurrent(readId(args.sessionId, 'sessionId'), readId(args.versionId, 'versionId'), expected, revision as number | undefined);
      } else if (endpoint === 'freecad/export' && service.exportModel) {
        const exported = await service.exportModel({ sessionId: readId(args.sessionId, 'sessionId'),
          versionId: readId(args.versionId, 'versionId'), format: readId(args.format, 'format'), signal });
        value = { ...exported, downloadUrl: exportDownloadUrl(exported.sessionId, exported.exportId) };
      } else if (endpoint === 'freecad/export-chunk' && service.getExportChunk) {
        if (!Number.isSafeInteger(args.offset) || Number(args.offset) < 0) throw new Error('offset must be a non-negative integer.');
        value = await service.getExportChunk(readId(args.sessionId, 'sessionId'), readId(args.exportId, 'exportId'), Number(args.offset));
      } else if (endpoint === 'freecad/drawings' && service.listDrawings) {
        value = await service.listDrawings(readId(args.sessionId, 'sessionId'));
      } else if (endpoint === 'freecad/drawing' && service.getDrawing) {
        value = await service.getDrawing(readId(args.sessionId, 'sessionId'), readId(args.drawingId, 'drawingId'));
      } else if (endpoint === 'freecad/drawing-chunk' && service.getDrawingChunk) {
        if (!Number.isSafeInteger(args.offset) || Number(args.offset) < 0) throw new Error('offset must be a non-negative integer.');
        value = await service.getDrawingChunk(readId(args.sessionId, 'sessionId'), readId(args.drawingId, 'drawingId'), drawingFormat(args.format), Number(args.offset));
      } else {
        return failure('METHOD_NOT_FOUND', `Unknown FreeCAD endpoint: ${endpoint}`);
      }
      signal.throwIfAborted();
      return { ok: true, value: value ?? null };
    } catch (error) {
      return failure(signal.aborted ? 'ABORTED' : 'FREECAD_REQUEST_FAILED', error instanceof Error ? error.message : 'FreeCAD request failed.');
    }
  };
}

/** Exact routes coexist with Typert's singleton /api interceptor. All use RPC POST envelopes. */
export function installReadRoutes(connection: HostConnectionHandle, service: FreeCadReadService & Partial<FreeCadWorkspaceService & FreeCadExportService & FreeCadDrawingService>): void {
  const handler = createReadHandler(service);
  for (const endpoint of endpoints) {
    connection.fetch.register({
      path: `/api/${endpoint}`, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
          return new Response('content type must be application/json', { status: 415 });
        }
        const body = await request.json().catch(() => null);
        const envelope = clientRequestSchema.safeParse(body);
        if (!envelope.success || envelope.data.method !== endpoint) return new Response('invalid RPC envelope', { status: 400 });
        // HostConnection's exact-route dispatcher admits owner peers only.
        const result = await handler(endpoint, envelope.data.payload, request.signal, connection.browserPeer);
        return Response.json({ type: 'server-response', rpcId: envelope.data.rpcId, result });
      },
    });
  }
  if (service.getExportFile) {
    connection.fetch.register({
      path: '/api/freecad/export-file', methods: ['GET'], requestBody: 'buffered',
      async fetch(request) {
        try {
          const params = new URL(request.url).searchParams;
          const file = await service.getExportFile!(readId(params.get('sessionId'), 'sessionId'), readId(params.get('exportId'), 'exportId'));
          request.signal.throwIfAborted();
          const info = await stat(file.path);
          const stream = Readable.toWeb(createReadStream(file.path, { signal: request.signal }));
          return new Response(stream as ReadableStream<Uint8Array>, { headers: {
            'Content-Type': file.mimeType,
            'Content-Length': String(info.size),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
          } });
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : 'Export file is not available.' }, { status: 404 });
        }
      },
    });
  }
  if (service.getDrawingFile) {
    connection.fetch.register({ path: '/api/freecad/drawing-file', methods: ['GET'], requestBody: 'buffered',
      async fetch(request) {
        try {
          const params = new URL(request.url).searchParams;
          const file = await service.getDrawingFile!(readId(params.get('sessionId'), 'sessionId'), readId(params.get('drawingId'), 'drawingId'), drawingFormat(params.get('format')));
          request.signal.throwIfAborted();
          const info = await stat(file.path);
          return new Response(Readable.toWeb(createReadStream(file.path, { signal: request.signal })) as ReadableStream<Uint8Array>, { headers: {
            'Content-Type': file.mimeType, 'Content-Length': String(info.size),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`,
            'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
          } });
        } catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'Drawing file is not available.' }, { status: 404 }); }
      },
    });
  }
}
