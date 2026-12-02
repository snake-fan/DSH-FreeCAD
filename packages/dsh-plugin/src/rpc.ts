import { clientRequestSchema, type ConnectionRpcHandler, type ConnectionRpcHandlerResult, type HostConnectionHandle } from '@deepseek-ai/dsh-client-connection';
import type { EnvironmentStatus, ModelVersion, PreviewScene } from '../../contracts/src/index.js';

export interface FreeCadReadService {
  status(): EnvironmentStatus | Promise<EnvironmentStatus>;
  listVersions(sessionId: string): ModelVersion[] | Promise<ModelVersion[]>;
  getVersion(sessionId: string, versionId: string): ModelVersion | Promise<ModelVersion>;
  getPreview(sessionId: string, versionId: string): PreviewScene | Promise<PreviewScene>;
}

function failure(code: string, message: string): ConnectionRpcHandlerResult {
  return { ok: false, error: { code, message, details: {} } };
}

function readId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw new Error(`${field} must be a non-empty string of at most 256 characters.`);
  }
  return value;
}

/** Read-only endpoints. Connection owns authentication; only the local owner is admitted. */
export function createReadHandler(service: FreeCadReadService): ConnectionRpcHandler {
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
      } else if (endpoint === 'freecad/list') {
        value = await service.listVersions(readId(args.sessionId, 'sessionId'));
      } else if (endpoint === 'freecad/preview') {
        value = await service.getPreview(readId(args.sessionId, 'sessionId'), readId(args.versionId, 'versionId'));
      } else {
        return failure('METHOD_NOT_FOUND', `Unknown FreeCAD endpoint: ${endpoint}`);
      }
      signal.throwIfAborted();
      return { ok: true, value };
    } catch (error) {
      return failure(signal.aborted ? 'ABORTED' : 'FREECAD_REQUEST_FAILED', error instanceof Error ? error.message : 'FreeCAD request failed.');
    }
  };
}

/** Exact routes coexist with Typert's singleton /api interceptor. */
export function installReadRoutes(connection: HostConnectionHandle, service: FreeCadReadService): void {
  const handler = createReadHandler(service);
  for (const endpoint of ['freecad/status', 'freecad/list', 'freecad/preview']) {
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
}
