import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Context } from '@deepseek-ai/cordis';
import { AttachmentId } from '@deepseek-ai/dsh-attachment';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SystemPrompt, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import * as nativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { AgentRegistry, assembleContextFor, agentEvents } from '@deepseek-ai/dsh-agent';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { HostConnectionService, type PeerScope } from '@deepseek-ai/dsh-client-connection';
import { installHost, type FreeCadHostService } from '../../packages/dsh-plugin/src/index.js';
import { createReadHandler } from '../../packages/dsh-plugin/src/rpc.js';
import type { DrawingRecord, ModelVersion, PreviewScene } from '../../packages/contracts/src/index.js';
import { enclosureDesign, plateDesign } from '../fixtures/parts.js';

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
const drawing: DrawingRecord = {
  drawingId: 'drawing-one', sessionId: version.sessionId, sourceModelId: version.modelId, sourceVersionId: version.versionId,
  sourceSha256: 'a'.repeat(64), title: 'Bracket drawing', createdAt: version.createdAt, presentationTurn: 1,
  inspection: { kind: 'drawing', source: { modelId: version.modelId, versionId: version.versionId, sha256: 'a'.repeat(64) },
    sourceGeometry: { bounds: version.inspection.geometry.bounds, volume: 8000, solidCount: 1 },
    page: { objectId: 'Page', width: 297, height: 210, projection: 'third-angle', scale: 1 }, views: [], dimensions: [], checks: [] },
  artifacts: { svg: { fileName: 'drawing.svg', mimeType: 'image/svg+xml', sha256: 'b'.repeat(64), byteLength: 6 },
    fcstd: { fileName: 'drawing.FCStd', mimeType: 'application/octet-stream', sha256: 'c'.repeat(64), byteLength: 12 } },
};

function fakeService(overrides: Partial<FreeCadHostService> = {}): FreeCadHostService {
  return {
    status: async () => ({ available: true, executable: '/test/FreeCAD', platform: 'test', architecture: 'test', protocolVersion: 1, activeJobs: 0, message: 'Test executable only.' }),
    createBracket: async () => structuredClone(version),
    createPart: async () => structuredClone(version),
    changeHole: async () => structuredClone(version),
    importModel: async () => ({ ...structuredClone(version), source: 'import' }),
    editModel: async () => structuredClone(version),
    createAssembly: async () => structuredClone(version),
    editAssembly: async () => structuredClone(version),
    createDrawing: async () => structuredClone(drawing),
    listDrawings: async () => [structuredClone(drawing)],
    getDrawing: async () => structuredClone(drawing),
    getDrawingFile: async () => ({ path: '/test/drawing.svg', fileName: 'drawing.svg', mimeType: 'image/svg+xml', sha256: 'b'.repeat(64) }),
    getDrawingChunk: async (_session, _drawing, _format, offset) => ({ data: Buffer.from('<svg/>').toString('base64'), offset, total: 6, eof: true, fileName: 'drawing.svg', mimeType: 'image/svg+xml', sha256: 'b'.repeat(64) }),
    capabilities: async () => ({ importFormats: ['FCStd', 'STEP'], exportFormats: ['FCStd', 'STEP', 'STL'], operations: ['set-property', 'translate', 'cut-cylinder', 'scale-mesh'] }),
    exportModel: async ({ sessionId, versionId, format }) => ({ exportId: 'export-one', sessionId, modelId: 'model-one', versionId, format, fileName: 'model.step', sha256: 'digest', byteLength: 12 }),
    getExportFile: async () => ({ path: '/test/model.step', fileName: 'model.step', mimeType: 'application/octet-stream' }),
    getExportChunk: async (_sessionId, _exportId, offset) => ({ data: Buffer.from('file').toString('base64'), offset, total: 4, eof: true, fileName: 'model.step', mimeType: 'application/octet-stream' }),
    listVersions: async () => [structuredClone(version)],
    getVersion: async () => structuredClone(version),
    getPreview: async () => structuredClone(preview),
    openEditor: async (sessionId, versionId) => ({ editId: 'edit-one', sessionId, modelId: version.modelId, baseVersionId: versionId, expectedCurrentVersionId: versionId, advance: true, workspace: '/test/editor', createdAt: '2026-12-02T00:00:00.000Z', state: 'open' }),
    listEditors: async () => [],
    listJobs: async () => [],
    listEvents: async () => [],
    cancelJob: async () => ({ cancelled: true }),
    selectCurrent: async () => structuredClone(version),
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
  const agent = { session, ctx } as Agent;
  return { ctx, session, agent };
}

test('real Cordis/native tool pipeline persists a fixed-version preview on success', async (t) => {
  let receivedSession: string | undefined;
  const { ctx, session, agent } = await mount(fakeService({
    createBracket: async (input) => {
      receivedSession = input.sessionId;
      assert.ok(input.signal instanceof AbortSignal);
      assert.equal(input.presentationTurn, 1, 'save the real tool turn before the model is published');
      return structuredClone(version);
    },
  }));
  t.after(() => ctx.fiber.dispose());
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name).sort(), [
    'freecad_cancel_job', 'freecad_change_hole', 'freecad_create_assembly', 'freecad_create_bracket', 'freecad_create_drawing', 'freecad_create_part', 'freecad_edit_assembly', 'freecad_edit_model', 'freecad_export_model', 'freecad_files', 'freecad_formats', 'freecad_import_model', 'freecad_inspect', 'freecad_inspect_drawing', 'freecad_jobs', 'freecad_list_versions', 'freecad_open_editor', 'freecad_status',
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

test('official parametric tool preserves nested expressions, active session and native presentation metadata', async t => {
  let calls = 0;
  const { ctx, agent, session } = await mount(fakeService({ createPart: async input => {
    calls++; assert.equal(input.sessionId, version.sessionId); assert.equal(input.presentationTurn, 1);
    assert.equal(input.title, '带盖外壳'); assert.deepEqual(input.design, enclosureDesign); assert.ok(input.signal instanceof AbortSignal);
    return { ...structuredClone(version), title: '带盖外壳' };
  } }));
  t.after(() => ctx.fiber.dispose());
  const run = async (id: string, args: unknown) => (await ctx.tools.execute({ agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId(id), name: 'freecad_create_part', arguments: JSON.stringify(args) }] })).results[0]!.result;
  const result = await run('parametric-create', { title: '带盖外壳', design: enclosureDesign });
  assert.equal(result.isError, false);
  assert.deepEqual(result.meta, { freecad: { schemaVersion: 1, sessionId: version.sessionId, modelId: version.modelId,
    versionId: version.versionId, title: '带盖外壳', turn: 1 } });
  const malformed = structuredClone(plateDesign) as unknown as { bodies: { features: { length: unknown }[] }[] };
  malformed.bodies[0].features[0].length = 3;
  const rejected = await run('parametric-malformed', { design: malformed });
  assert.equal(rejected.isError, true); assert.equal(rejected.meta, undefined); assert.equal(calls, 1);
  assert.equal(session.snapshotEvents().filter(event => event.type === 'tool/result' && event.data.meta).length, 1);
});

test('parametric creation failure, missing conversation and cancellation cannot publish a result', async t => {
  let calls = 0;
  const { ctx, agent } = await mount(fakeService({ createPart: async () => { calls++; throw new Error('Pocket has no valid solid'); } }));
  t.after(() => ctx.fiber.dispose());
  const execute = async (id: string, active: Agent | undefined, signal: AbortSignal) => (await ctx.tools.execute({ agent: active, signal,
    calls: [{ type: 'tool-call', id: ToolCallId(id), name: 'freecad_create_part', arguments: JSON.stringify({ design: plateDesign }) }] })).results[0]!.result;
  const failure = await execute('parametric-failed', agent, new AbortController().signal);
  assert.equal(failure.isError, true); assert.equal(failure.meta, undefined);
  assert.equal((await execute('parametric-no-session', undefined, new AbortController().signal)).isError, true);
  assert.equal((await execute('parametric-cancelled', agent, AbortSignal.abort())).isError, true);
  assert.equal(calls, 1);
});

test('official feature and edge edit schemas retain exact expressions and user references', async t => {
  const feature = { id: 'CenterBoss', kind: 'pad', z: 'Thickness', length: 'Thickness * 2', profiles: [{ kind: 'circle', x: 'Width / 2', y: 'Depth / 2', diameter: 'HoleDiameter * 2' }] };
  const selection = { modelId: version.modelId, versionId: version.versionId, objectId: 'MountingHoles', elementType: 'edge', elementKey: 'Edge4' };
  const received: unknown[] = [];
  const { ctx, agent } = await mount(fakeService({ editModel: async input => {
    assert.equal(input.sessionId, version.sessionId); assert.equal(input.presentationTurn, 1);
    assert.deepEqual(input.selection, selection); received.push(input.operation); return version;
  } }));
  t.after(() => ctx.fiber.dispose());
  const operations = [{ kind: 'add-feature', objectId: selection.objectId, feature }, { kind: 'fillet', objectId: selection.objectId, edges: ['Edge4'], size: 1 }];
  for (const [index, operation] of operations.entries()) {
    const result = (await ctx.tools.execute({ agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: ToolCallId(`parametric-edit-${index}`), name: 'freecad_edit_model', arguments: JSON.stringify({ versionId: version.versionId, operation, selection }) }] })).results[0]!.result;
    assert.equal(result.isError, false); assert.ok(result.meta);
  }
  assert.deepEqual(received, operations);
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
  const request = (endpoint: string, payload: Record<string, unknown> = {}) => new Request(`http://127.0.0.1/api/${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'route-check', method: endpoint, payload }),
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
  const openRequest = () => request('freecad/open-editor', { sessionId: 'session-one', versionId: 'version-one' });
  assert.equal((await shared.fetch(openRequest(), guest)).status, 403);
  const opened = await shared.fetch(openRequest(), ctx.connection.browserPeer);
  assert.equal(opened.status, 200);
  assert.equal((await opened.json() as { result: { value: { editId: string } } }).result.value.editId, 'edit-one');
  const wrongMethod = new Request('http://127.0.0.1/api/freecad/open-editor', { method: 'GET' });
  assert.notEqual((await shared.fetch(wrongMethod, ctx.connection.browserPeer)).status, 200);
  const invalid = new Request('http://127.0.0.1/api/freecad/status', { method:'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({type:'client-request',rpcId:'bad',method:'freecad/preview',payload:{}}) });
  assert.equal((await shared.fetch(invalid, ctx.connection.browserPeer)).status, 400);
  assert.equal(ctx.tools.schemas().length, 18, 'host plugin was not unloaded by an interceptor collision');
});


test('workspace mutations enforce owner authentication, exact session and explicit current baseline', async () => {
  const seen: unknown[] = [];
  const handler = createReadHandler(fakeService({
    openEditor: async (sessionId, versionId) => { seen.push(['edit', sessionId, versionId]); return { editId: 'e', sessionId, modelId: 'm', baseVersionId: versionId, expectedCurrentVersionId: versionId, advance: true, workspace: '/test', createdAt: 'now', state: 'open' }; },
    cancelJob: async (sessionId, jobId) => { seen.push(['cancel', sessionId, jobId]); return { cancelled: true }; },
    selectCurrent: async (sessionId, versionId, expected, revision) => {
      seen.push(['select', sessionId, versionId, expected, revision]);
      if (expected !== 'version-current') throw new Error('Current version changed. Refresh before choosing.');
      return version;
    },
  }));
  const signal = new AbortController().signal;
  const owner = { principal: { kind: 'owner' } } as PeerScope;
  const guest = { principal: { kind: 'guest' } } as unknown as PeerScope;
  for (const endpoint of ['freecad/open-editor', 'freecad/cancel-job', 'freecad/select-current']) {
    assert.equal((await handler(endpoint, { sessionId: 's', versionId: 'v', jobId: 'j', expectedCurrentVersionId: null }, signal, guest)).ok, false);
  }
  assert.deepEqual(seen, []);
  assert.equal((await handler('freecad/open-editor', { sessionId: 's', versionId: 'v' }, signal, owner)).ok, true);
  assert.equal((await handler('freecad/cancel-job', { sessionId: 's', jobId: 'j' }, signal, owner)).ok, true);
  assert.equal((await handler('freecad/select-current', { sessionId: 's', versionId: 'v' }, signal, owner)).ok, false);
  assert.equal((await handler('freecad/select-current', { sessionId: 's', versionId: 'v', expectedCurrentVersionId: 'stale' }, signal, owner)).ok, false);
  assert.equal((await handler('freecad/select-current', { sessionId: 's', versionId: 'v', expectedCurrentVersionId: 'version-current' }, signal, owner)).ok, true);
  for (const revision of [-1, 1.5, '2', null]) {
    assert.equal((await handler('freecad/select-current', { sessionId: 's', versionId: 'v', expectedCurrentVersionId: 'version-current', expectedEditorRevision: revision }, signal, owner)).ok, false);
  }
  assert.equal((await handler('freecad/select-current', { sessionId: 's', versionId: 'v', expectedCurrentVersionId: 'version-current', expectedEditorRevision: 7 }, signal, owner)).ok, true);
  assert.deepEqual(seen, [['edit', 's', 'v'], ['cancel', 's', 'j'], ['select', 's', 'v', 'stale', undefined],
    ['select', 's', 'v', 'version-current', undefined], ['select', 's', 'v', 'version-current', 7]]);
});

test('workspace read events validate cursors and preserve session scoping', async () => {
  const seen: unknown[] = [];
  const handler = createReadHandler(fakeService({ listEvents: async (sessionId, cursor) => { seen.push([sessionId, cursor]); return []; } }));
  const owner = { principal: { kind: 'owner' } } as PeerScope;
  const signal = new AbortController().signal;
  assert.equal((await handler('freecad/events', { sessionId: 's', afterSequence: -1 }, signal, owner)).ok, false);
  assert.equal((await handler('freecad/events', { sessionId: 's', afterSequence: 0.5 }, signal, owner)).ok, false);
  assert.deepEqual(seen, []);
  assert.equal((await handler('freecad/events', { sessionId: 's', afterSequence: 2 }, signal, owner)).ok, true);
  assert.deepEqual(seen, [['s', 2]]);
});

test('manual editor tool obtains session from Agent and never publishes a duplicate model card', async (t) => {
  const seen: unknown[] = [];
  const base = fakeService();
  const { ctx, agent } = await mount(fakeService({ openEditor: async (sessionId, versionId) => { seen.push([sessionId, versionId]); return base.openEditor(sessionId, versionId); } }));
  t.after(() => ctx.fiber.dispose());
  const result = await ctx.tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId('manual-open'), name: 'freecad_open_editor', arguments: '{"versionId":"version-one"}' }],
  });
  assert.equal(result.results[0]!.result.isError, false);
  assert.equal(result.results[0]!.result.meta, undefined);
  assert.deepEqual(seen, [['session-one', 'version-one']]);
});


test('each model step receives current manual saves and unresolved conflicts through official runtime context', async (t) => {
  let savedVersions = [structuredClone(version)];
  const { ctx, agent } = await mount(fakeService({ listVersions: async (id) => id === 'session-one' ? savedVersions : [] }));
  t.after(() => ctx.fiber.dispose());
  const initial = renderContextSnapshot(await ctx.systemPrompt.assemble(assembleContextFor(agent)));
  assert.match(initial, /version-one/);
  const manual = { ...structuredClone(version), versionId: 'manual-six', source: 'manual' as const, title: 'Bracket {{literal-title}}', inspection: { ...version.inspection, parameters: { ...version.inspection.parameters!, holeDiameter: 6 } } };
  savedVersions = [{ ...version, isCurrent: false }, manual, { ...version, versionId: 'agent-eight-conflict', isCurrent: false, publication: 'conflict' }];
  const suppress = ctx.systemPrompt.suppressRuntimeContext();
  const updated = await ctx.systemPrompt.assemble(assembleContextFor(agent));
  const text = renderContextSnapshot(updated);
  assert.match(text, /manual-six/);
  assert.match(text, /manual/);
  assert.match(text, /agent-eight-conflict/);
  assert.match(text, /unresolved-conflict/);
  assert.match(text, /Bracket \{\{literal-title\}\}/);
  assert.doesNotMatch(text, /"versionId":"version-one"/);
  assert.match(text, /explicit fixed-version geometry reference/);
  assert.match(text, /Never automatically select a conflict winner/);
  savedVersions = [{ ...manual, versionId: 'manual-seven' }];
  await agentEvents(ctx, agent).waterfall('agent/pre-step', { messages: [], turn: 2, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'fixture', model: 'no-llm' } }, async () => ({ kind: 'enter', messages: [] }));
  const admitted = renderContextSnapshot(ctx.systemPrompt.refreshContext(updated, assembleContextFor(agent)));
  assert.match(admitted, /manual-seven/);
  assert.doesNotMatch(admitted, /manual-six/);
  suppress();
  const otherAgent = { session: Session.create(SessionId('other-session')) } as Agent;
  assert.equal(renderContextSnapshot(await ctx.systemPrompt.assemble(assembleContextFor(otherAgent))), '');
  assert.equal(renderContextSnapshot(await ctx.systemPrompt.assemble()), '');
});

test('native import binds a verified attachment to its user conversation and preserves fixed-turn metadata', async (t) => {
  const bytes = Buffer.from('ISO-10303-21;\nEND-ISO-10303-21;');
  const ref = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'imported model.step', bytes: bytes.length };
  let imports = 0;
  let stagedPath = '';
  const { ctx, session, agent } = await mount(fakeService({ importModel: async input => {
    imports++;
    stagedPath = input.path;
    assert.deepEqual(await readFile(input.path), bytes);
    assert.equal(input.fileName, ref.name);
    assert.equal(input.sessionId, 'session-one');
    assert.equal(input.presentationTurn, 1);
    return { ...version, source: 'import' };
  } }));
  t.after(() => ctx.fiber.dispose());
  let reads = 0;
  ctx.provide('attachments', {
    fileHostPath: () => '/readonly/attached.step',
    async *readFileStream(actual: unknown, signal: AbortSignal) {
      reads++; assert.deepEqual(actual, ref); signal.throwIfAborted();
      yield bytes.subarray(0, 8); yield bytes.subarray(8);
    },
  });
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] }), { surfaceOp: 'append' });
  const execute = async (name: string, args: object) => (await ctx.tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId(`attachment-${imports}-${reads}-${name}`), name, arguments: JSON.stringify(args) }],
  })).results[0]!.result;
  const files = await execute('freecad_files', {});
  assert.equal(files.isError, false);
  if (!files.isError) assert.deepEqual(files.value, [{ kind: 'attachment', attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes, path: '/readonly/attached.step' }]);
  const imported = await execute('freecad_import_model', { attachmentId: ref.attachmentId });
  assert.equal(imported.isError, false);
  assert.equal(imported.meta && (imported.meta as { freecad: { turn: number } }).freecad.turn, 1);
  assert.equal(imports, 1);
  await assert.rejects(readFile(stagedPath), { code: 'ENOENT' }, 'temporary attachment copy is cleaned after core snapshots it');
  const guessed = await execute('freecad_import_model', { attachmentId: `sha256:${'b'.repeat(64)}` });
  assert.equal(guessed.isError, true);
  const otherAgent = { session: Session.create(SessionId('other-session')), ctx } as Agent;
  const cross = await ctx.tools.execute({ agent: otherAgent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId('cross-session-attachment'), name: 'freecad_import_model', arguments: JSON.stringify({ attachmentId: ref.attachmentId }) }],
  });
  assert.equal(cross.results[0]!.result.isError, true);
  assert.equal(imports, 1);
  assert.equal(reads, 1, 'unknown or foreign attachment never reaches storage');
});

test('Desktop @path import reads through the scoped filesystem and rejects unreferenced paths', async (t) => {
  const path = '/models/part with spaces.FCStd';
  const bytes = Buffer.from('FCStd fixture');
  const seen: unknown[] = [];
  const { ctx, session, agent } = await mount(fakeService({ importModel: async input => {
    assert.deepEqual(await readFile(input.path), bytes);
    assert.equal(input.fileName, 'part with spaces.FCStd');
    return { ...version, source: 'import' };
  } }));
  t.after(() => ctx.fiber.dispose());
  ctx.provide('fs', {
    resolve: async (input: string, options: { signal: AbortSignal }) => { seen.push(input); options.signal.throwIfAborted(); return { targetKey: 'scoped-target', displayPath: path }; },
    stat: async () => ({ type: 'file', size: bytes.length }),
    readBytes: async (target: unknown, signal: AbortSignal, maxBytes: number) => {
      seen.push(target); signal.throwIfAborted(); assert.equal(maxBytes, 128 * 1024 * 1024); return bytes;
    },
  });
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `请修改 @"${path}"` }] }), { surfaceOp: 'append' });
  const execute = async (requested: string) => (await ctx.tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId(`path-${seen.length}`), name: 'freecad_import_model', arguments: JSON.stringify({ path: requested }) }],
  })).results[0]!.result;
  assert.equal((await execute('/private/not-attached.FCStd')).isError, true);
  assert.deepEqual(seen, []);
  assert.equal((await execute(path)).isError, false);
  assert.deepEqual(seen, [path, { targetKey: 'scoped-target', displayPath: path }]);
});

test('attachment verification or cancellation failure never reaches the CAD importer', async (t) => {
  let imports = 0;
  const { ctx, session, agent } = await mount(fakeService({ importModel: async () => { imports++; return version; } }));
  t.after(() => ctx.fiber.dispose());
  const ref = { attachmentId: AttachmentId(`sha256:${'c'.repeat(64)}`), name: 'damaged.step', bytes: 4 };
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] }), { surfaceOp: 'append' });
  ctx.provide('attachments', { fileHostPath: () => undefined, async *readFileStream() { yield Buffer.from('bad!'); throw new Error('Attachment digest mismatch'); } });
  const failed = await ctx.tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId('damaged-attachment'), name: 'freecad_import_model', arguments: JSON.stringify({ attachmentId: ref.attachmentId }) }],
  });
  assert.equal(failed.results[0]!.result.isError, true);
  const aborted = new AbortController(); aborted.abort();
  const cancelled = await ctx.tools.execute({ agent, signal: aborted.signal,
    calls: [{ type: 'tool-call', id: ToolCallId('cancelled-attachment'), name: 'freecad_import_model', arguments: JSON.stringify({ attachmentId: ref.attachmentId }) }],
  });
  assert.equal(cancelled.results[0]!.result.isError, true);
  assert.equal(imports, 0);
});

test('native edit preserves exact geometry reference and export does not republish a model card', async (t) => {
  const selection = { modelId: 'model-one', versionId: 'version-one', objectId: 'Body', elementType: 'face' as const, elementKey: 'Face6' };
  const operation = { kind: 'cut-cylinder' as const, objectId: 'Body', diameter: 8, depth: 4, position: [20, 17, 0] as [number, number, number], direction: [0, 0, 1] as [number, number, number] };
  const { ctx, agent } = await mount(fakeService({ editModel: async input => {
    assert.deepEqual(input.operation, operation); assert.deepEqual(input.selection, selection);
    assert.equal(input.sessionId, 'session-one'); assert.equal(input.presentationTurn, 1);
    return version;
  } }));
  t.after(() => ctx.fiber.dispose());
  const edit = await ctx.tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId('edit-import'), name: 'freecad_edit_model', arguments: JSON.stringify({ versionId: 'version-one', operation, selection }) }],
  });
  assert.equal(edit.results[0]!.result.isError, false);
  assert.ok(edit.results[0]!.result.meta);
  const exported = (await ctx.tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId('export-import'), name: 'freecad_export_model', arguments: JSON.stringify({ versionId: 'version-one', format: 'STEP' }) }],
  })).results[0]!.result;
  assert.equal(exported.isError, false);
  assert.equal(exported.meta, undefined);
  if (!exported.isError) assert.equal((exported.value as { downloadUrl: string }).downloadUrl, '/api/freecad/export-file?sessionId=session-one&exportId=export-one');
});

test('official assembly tools preserve nested constraints, owning turn and exact instance reference', async t => {
  const offsetB = { position: [0, 0, 8], rotation: [0, 0, 0, 1] };
  const parts = [{ versionId: 'version-one', objectId: 'Body', instanceId: 'Base' }, { versionId: 'version-one', objectId: 'Body', instanceId: 'Bolt' }];
  const joints = [{ jointId: 'Joint1', type: 'fixed', endpointA: { instanceId: 'Base', elementKey: 'Face1' }, endpointB: { instanceId: 'Bolt' }, offsetB }];
  const selection = { modelId: 'model-one', versionId: 'version-one', objectId: 'Body', instancePath: 'Assembly/Bolt', elementType: 'face', elementKey: 'Face6' };
  let edits = 0;
  const { ctx, agent, session } = await mount(fakeService({
    createAssembly: async input => {
      assert.equal(input.sessionId, 'session-one'); assert.equal(input.presentationTurn, 1); assert.ok(input.signal instanceof AbortSignal);
      assert.deepEqual(input.parts, parts); assert.deepEqual(input.joints, joints); return version;
    },
    editAssembly: async input => {
      edits++; assert.equal(input.sessionId, 'session-one'); assert.equal(input.presentationTurn, 1);
      assert.equal(input.jointId, 'Joint1'); assert.deepEqual(input.offsetB, offsetB); assert.deepEqual(input.selection, selection); return version;
    },
  }));
  t.after(() => ctx.fiber.dispose());
  const run = async (id: string, name: string, args: unknown) => (await ctx.tools.execute({ agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId(id), name, arguments: JSON.stringify(args) }] })).results[0]!.result;
  const created = await run('assembly-create', 'freecad_create_assembly', { parts, joints, groundedInstanceId: 'Base' });
  assert.equal(created.isError, false); assert.ok(created.meta);
  const edited = await run('assembly-edit', 'freecad_edit_assembly', { versionId: 'version-one', jointId: 'Joint1', offsetB, selection });
  assert.equal(edited.isError, false); assert.deepEqual(edited.meta, created.meta);
  const malformed = await run('assembly-edit-missing-instance', 'freecad_edit_assembly', {
    versionId: 'version-one', jointId: 'Joint1', offsetB, selection: { ...selection, instancePath: undefined },
  });
  assert.equal(malformed.isError, true); assert.equal(edits, 1, 'the official schema rejects a missing instance before invoking the service');
  assert.equal(session.snapshotEvents().filter(event => event.type === 'tool/result' && event.data.meta).length, 2);
});

test('drawing tools persist distinct native metadata with source identity and never publish model metadata on failure', async t => {
  let fail = false;
  const { ctx, agent, session } = await mount(fakeService({ createDrawing: async input => {
    assert.equal(input.sessionId, version.sessionId); assert.equal(input.versionId, version.versionId);
    assert.equal(input.presentationTurn, 1); assert.equal(input.scale, 0.5); assert.equal(input.dimensions, 'auto');
    assert.ok(input.signal instanceof AbortSignal);
    if (fail) throw new Error('Native dimensions disagree with the source');
    return { ...drawing, presentationTurn: input.presentationTurn };
  } }));
  t.after(() => ctx.fiber.dispose());
  const run = async (id: string, name: string, args: unknown) => (await ctx.tools.execute({ agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId(id), name, arguments: JSON.stringify(args) }] })).results[0]!.result;
  const result = await run('drawing-create', 'freecad_create_drawing', { versionId: version.versionId, scale: 0.5, dimensions: 'auto' });
  assert.equal(result.isError, false);
  assert.deepEqual(result.meta, { freecadDrawing: { schemaVersion: 1, kind: 'drawing', sessionId: version.sessionId, drawingId: drawing.drawingId,
    sourceModelId: version.modelId, sourceVersionId: version.versionId, title: drawing.title, turn: 1 } });
  assert.ok(!('freecad' in result.meta!));
  const inspected = await run('drawing-inspect', 'freecad_inspect_drawing', { drawingId: drawing.drawingId });
  assert.equal(inspected.isError, false); assert.equal(inspected.meta, undefined);
  if (!inspected.isError) assert.match((inspected.value as unknown as { downloadUrls: { svg: string } }).downloadUrls.svg, /drawing-file\?sessionId=session-one&drawingId=drawing-one&format=svg/);
  fail = true;
  const failed = await run('drawing-failed', 'freecad_create_drawing', { versionId: version.versionId, scale: 0.5, dimensions: 'auto' });
  assert.equal(failed.isError, true); assert.equal(failed.meta, undefined);
  assert.equal(session.snapshotEvents().filter(event => event.type === 'tool/result' && event.data.meta).length, 1);
});

test('drawing routes authenticate owner, preserve session identity and restrict immutable artifact formats', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'freecad-host-drawing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'page.svg'), bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(path, bytes);
  let reads = 0;
  const { ctx } = await mount(fakeService({
    getDrawing: async (sessionId, drawingId) => { if (sessionId !== version.sessionId || drawingId !== drawing.drawingId) throw new Error('Drawing not in this session'); return drawing; },
    getDrawingFile: async (sessionId, drawingId, format) => {
      reads++; if (sessionId !== version.sessionId || drawingId !== drawing.drawingId || format !== 'svg') throw new Error('Drawing not in this session');
      return { path, fileName: '中文图纸.svg', mimeType: 'image/svg+xml', sha256: drawing.artifacts.svg.sha256 };
    },
  }));
  t.after(() => ctx.fiber.dispose());
  const auth = { isAuthenticated: () => true } as unknown as ConstructorParameters<typeof HostConnectionService>[2];
  await ctx.plugin({ name: 'test-drawing-connection', apply(owned: Context) { new HostConnectionService(owned, [], auth); } });
  const shared = ctx.connection.createSharedFetchHandler('/api'), owner = ctx.connection.browserPeer;
  const guest = { principal: { kind: 'guest' } } as unknown as PeerScope;
  const request = (sessionId = version.sessionId, format = 'svg') => new Request(`http://127.0.0.1/api/freecad/drawing-file?${new URLSearchParams({ sessionId, drawingId: drawing.drawingId, format })}`);
  assert.equal((await shared.fetch(request(), guest)).status, 403); assert.equal(reads, 0);
  const response = await shared.fetch(request(), owner);
  assert.equal(response.status, 200); assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.match(response.headers.get('content-disposition')!, /filename\*=UTF-8''%/);
  assert.equal((await shared.fetch(request('other'), owner)).status, 404);
  const before = reads; assert.equal((await shared.fetch(request(version.sessionId, 'pdf'), owner)).status, 404); assert.equal(reads, before);
  const handler = createReadHandler(fakeService());
  const payload = { sessionId: version.sessionId, drawingId: drawing.drawingId, format: 'svg', offset: 0 };
  for (const endpoint of ['freecad/drawings', 'freecad/drawing', 'freecad/drawing-chunk']) assert.equal((await handler(endpoint, payload, new AbortController().signal, guest)).ok, false);
  assert.equal((await handler('freecad/drawing-chunk', { ...payload, format: '../../model.FCStd' }, new AbortController().signal, owner)).ok, false);
  assert.equal((await handler('freecad/drawing-chunk', { ...payload, offset: -1 }, new AbortController().signal, owner)).ok, false);
  assert.equal((await handler('freecad/drawing-chunk', payload, new AbortController().signal, owner)).ok, true);
});

test('official export GET and bounded RPC downloads reject guest and cross-session access', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'freecad-host-export-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.from('ISO-10303-21;\nEND-ISO-10303-21;');
  const path = join(directory, 'model.step'); await writeFile(path, bytes);
  const seen: unknown[] = [];
  const { ctx } = await mount(fakeService({
    getExportFile: async (sessionId, exportId) => {
      seen.push(['file', sessionId, exportId]);
      if (sessionId !== 'session-one' || exportId !== 'export-one') throw new Error('Export does not belong to this session');
      return { path, fileName: '中文模型.step', mimeType: 'application/octet-stream' };
    },
    getExportChunk: async (sessionId, exportId, offset) => {
      seen.push(['chunk', sessionId, exportId, offset]);
      if (sessionId !== 'session-one' || exportId !== 'export-one') throw new Error('Export does not belong to this session');
      return { data: bytes.subarray(offset).toString('base64'), offset, total: bytes.length, eof: true, fileName: 'model.step', mimeType: 'application/octet-stream' };
    },
  }));
  t.after(() => ctx.fiber.dispose());
  const auth = { isAuthenticated: () => true } as unknown as ConstructorParameters<typeof HostConnectionService>[2];
  await ctx.plugin({ name: 'test-export-connection', apply(owned: Context) { new HostConnectionService(owned, [], auth); } });
  const shared = ctx.connection.createSharedFetchHandler('/api');
  const owner = ctx.connection.browserPeer;
  const guest = { principal: { kind: 'guest' } } as unknown as PeerScope;
  const request = (sessionId = 'session-one') => new Request(`http://127.0.0.1/api/freecad/export-file?sessionId=${sessionId}&exportId=export-one`);
  assert.equal((await shared.fetch(request(), guest)).status, 403);
  assert.deepEqual(seen, []);
  const response = await shared.fetch(request(), owner);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition')!, /filename\*=UTF-8''%/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal((await shared.fetch(request('other-session'), owner)).status, 404);
  const handler = createReadHandler(fakeService({ getExportChunk: async (sessionId, exportId, offset) => {
    assert.equal(sessionId, 'session-one'); assert.equal(exportId, 'export-one'); assert.equal(offset, 0);
    return { data: bytes.toString('base64'), offset, total: bytes.length, eof: true, fileName: 'model.step', mimeType: 'application/octet-stream' };
  } }));
  const payload = { sessionId: 'session-one', exportId: 'export-one', offset: 0 };
  assert.equal((await handler('freecad/export-chunk', payload, new AbortController().signal, guest)).ok, false);
  assert.equal((await handler('freecad/export-chunk', { ...payload, offset: -1 }, new AbortController().signal, owner)).ok, false);
  assert.equal((await handler('freecad/export-chunk', payload, new AbortController().signal, owner)).ok, true);
});
