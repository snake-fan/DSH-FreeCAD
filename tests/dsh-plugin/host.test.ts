import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import * as nativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { AgentRegistry } from '@deepseek-ai/dsh-agent';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { HostConnectionService, type PeerScope } from '@deepseek-ai/dsh-client-connection';
import { installHost, type FreeCadHostService } from '../../packages/dsh-plugin/src/index.js';
import { createReadHandler } from '../../packages/dsh-plugin/src/rpc.js';
import type { ModelVersion, PreviewScene } from '../../packages/contracts/src/index.js';

const version: ModelVersion = {
  modelId: 'model-one', versionId: 'version-one', sessionId: 'session-one',
  parentVersionId: null, title: 'Bracket 5 mm', createdAt: '2026-12-02T00:00:00.000Z',
  source: 'agent', isCurrent: true,
  inspection: {
    documentName: 'Bracket', label: 'Bracket', objectId: 'Body',
    parameters: { width: 40, depth: 30, height: 30, thickness: 4, holeDiameter: 5 },
    geometry: { valid: true, solidCount: 1, volume: 8000, bounds: { min: [0, 0, 0], max: [40, 30, 30] }, holeDiameter: 5, cylinderFaces: [] },
    checks: [{ name: 'solid', passed: true }],
  },
};

const preview: PreviewScene = {
  schemaVersion: 1, modelId: version.modelId, versionId: version.versionId, units: 'mm',
  bounds: version.inspection.geometry.bounds, meshes: [],
};

function fakeService(overrides: Partial<FreeCadHostService> = {}): FreeCadHostService {
  return {
    status: async () => ({ available: true, executable: '/test/FreeCAD', platform: 'test', architecture: 'test', protocolVersion: 1, activeJobs: 0, message: 'Test executable only.' }),
    createBracket: async () => structuredClone(version),
    changeHole: async () => structuredClone(version),
    listVersions: async () => [structuredClone(version)],
    getVersion: async () => structuredClone(version),
    getPreview: async () => structuredClone(preview),
    dispose: () => {},
    ...overrides,
  };
}

async function mount(service: FreeCadHostService) {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(ToolsService);
  await ctx.plugin(nativeExecutor);
  await ctx.plugin({ name: 'freecad-test', inject: ['tools', 'agents'], apply: (owned: Context) => installHost(owned, service) });
  const session = Session.create(SessionId('session-one'));
  session.append('turn/start', { turn: 1 });
  // The real tool pipeline only needs identity plus Session for this fixture.
  const agent = { session } as Agent;
  return { ctx, session, agent };
}

test('real Cordis/native tool pipeline persists a fixed-version preview on success', async (t) => {
  let receivedSession: string | undefined;
  const { ctx, session, agent } = await mount(fakeService({
    createBracket: async (input) => {
      receivedSession = input.sessionId;
      assert.ok(input.signal instanceof AbortSignal);
      return structuredClone(version);
    },
  }));
  t.after(() => ctx.fiber.dispose());
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name).sort(), [
    'freecad_change_hole', 'freecad_create_bracket', 'freecad_inspect', 'freecad_status',
  ]);
  const result = await ctx.tools.execute({
    agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId('call-one'), name: 'freecad_create_bracket', arguments: '{"holeDiameter":5}' }],
  });
  assert.equal(receivedSession, 'session-one');
  const outcome = result.results[0]!.result;
  assert.equal(outcome.isError, false);
  assert.deepEqual(outcome.meta, {
    freecad: { schemaVersion: 1, sessionId: 'session-one', modelId: 'model-one', versionId: 'version-one', title: 'Bracket 5 mm', turn: 1 },
  });
  const persisted = session.snapshotEvents().find((event) => event.type === 'tool/result');
  assert.ok(persisted && persisted.type === 'tool/result');
  assert.deepEqual(persisted.data.meta, outcome.meta);
  const restored = Session.create(SessionId('session-one'), session.snapshotEvents());
  // Seeding a detached Session adds its own end-of-seed marker; the original
  // result remains byte-equivalent, with its fixed version identity intact.
  assert.deepEqual(restored.snapshotEvents().slice(0, session.seq), session.snapshotEvents());
});

test('failed geometry cannot publish model metadata', async (t) => {
  const { ctx, agent } = await mount(fakeService({ createBracket: async () => { throw new Error('Invalid solid'); } }));
  t.after(() => ctx.fiber.dispose());
  const result = await ctx.tools.execute({
    agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId('failed-call'), name: 'freecad_create_bracket', arguments: '{}' }],
  });
  assert.equal(result.results[0]!.result.isError, true);
  assert.equal(result.results[0]!.result.meta, undefined);
});

test('model tools do not accept a caller-selected conversation or dispatch after cancellation', async (t) => {
  let dispatches = 0;
  const { ctx, agent } = await mount(fakeService({ createBracket: async () => { dispatches++; return version; } }));
  t.after(() => ctx.fiber.dispose());
  const result = await ctx.tools.execute({
    signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId('no-agent'), name: 'freecad_create_bracket', arguments: '{"sessionId":"other"}' }],
  });
  assert.equal(result.results[0]!.result.isError, true);
  const controller = new AbortController();
  controller.abort();
  const cancelled = await ctx.tools.execute({
    agent, signal: controller.signal,
    calls: [{ type: 'tool-call', id: ToolCallId('aborted'), name: 'freecad_create_bracket', arguments: '{}' }],
  });
  assert.equal(cancelled.results[0]!.result.isError, true);
  assert.equal(dispatches, 0);
});

test('read RPC rejects non-owner peers and binds preview reads to session and version', async () => {
  let requested: string[] = [];
  const handler = createReadHandler(fakeService({ getPreview: async (sessionId, versionId) => { requested = [sessionId, versionId]; return preview; } }));
  const signal = new AbortController().signal;
  const guest = { principal: { kind: 'guest' } } as unknown as PeerScope;
  assert.equal((await handler('freecad/preview', {}, signal, guest)).ok, false);
  assert.deepEqual(requested, []);
  const owner = { principal: { kind: 'owner' } } as PeerScope;
  assert.equal((await handler('freecad/preview', { sessionId: 's', versionId: 'v' }, signal, owner)).ok, true);
  assert.deepEqual(requested, ['s', 'v']);
  assert.equal((await handler('freecad/preview', { sessionId: 's' }, signal, owner)).ok, false);
  assert.equal((await handler('freecad/write', {}, signal, owner)).ok, false);
});

test('exact FreeCAD routes coexist with the real Connection shared API interceptor', async (t) => {
  const { ctx } = await mount(fakeService());
  t.after(() => ctx.fiber.dispose());
  const auth = { isAuthenticated: () => true } as unknown as ConstructorParameters<typeof HostConnectionService>[2];
  await ctx.plugin({ name: 'test-connection', apply(owned: Context) { new HostConnectionService(owned, [], auth); } });
  ctx.connection.rpc.intercept('/api', (endpoint) => endpoint === 'session/fixture', async () => ({ ok: true, value: 'host session API' }));
  const shared = ctx.connection.createSharedFetchHandler('/api');
  const request = (endpoint: string) => new Request(`http://127.0.0.1/api/${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'route-check', method: endpoint, payload: {} }),
  });
  const hostResult = await shared.fetch(request('session/fixture'), ctx.connection.browserPeer);
  assert.deepEqual((await hostResult.json() as { result: unknown }).result, { ok: true, value: 'host session API' });
  const response = await shared.fetch(request('freecad/status'), ctx.connection.browserPeer);
  assert.equal(response.status, 200);
  const result = await response.json() as { result: { ok: boolean; value: { available: boolean } } };
  assert.equal(result.result.ok, true);
  assert.equal(result.result.value.available, true);
  const guest = { principal: { kind: 'guest' } } as unknown as PeerScope;
  assert.equal((await shared.fetch(request('freecad/status'), guest)).status, 403);
  const invalid = new Request('http://127.0.0.1/api/freecad/status', { method:'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({type:'client-request',rpcId:'bad',method:'freecad/preview',payload:{}}) });
  assert.equal((await shared.fetch(invalid, ctx.connection.browserPeer)).status, 400);
  assert.equal(ctx.tools.schemas().length, 4, 'host plugin was not unloaded by an interceptor collision');
});
