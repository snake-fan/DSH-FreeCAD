import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createRequire, registerHooks } from 'node:module';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

assert.ok(process.versions.electron, 'Run through tests/desktop/run.mjs to use the installed Electron runtime');
const runtime = process.argv[2];
assert.ok(runtime, 'The installed app runtime is required');
const project = fileURLToPath(new URL('../../', import.meta.url));
const hostRequire = createRequire(join(runtime, 'node_modules/@deepseek-ai/dsh/package.json'));
const hostAnchor = pathToFileURL(join(runtime, 'node_modules/@deepseek-ai/dsh/package.json')).href;
// The plugin must share the installed Host SDK singleton identities. No SDK package is copied or installed.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier, specifier.startsWith('@deepseek-ai/') ? { ...context, parentURL: hostAnchor } : context);
  },
});
const { Context } = await import('@deepseek-ai/cordis');
const { SystemPrompt, renderContextSnapshot } = await import('@deepseek-ai/dsh-system-prompt');
const { ToolsService } = await import('@deepseek-ai/dsh-tools');
const nativeExecutor = await import('@deepseek-ai/dsh-tool-executor-native');
const { Session, SessionId } = await import('@deepseek-ai/dsh-session');
const { AgentRegistry, assembleContextFor } = await import('@deepseek-ai/dsh-agent');
const { SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection');
const { ToolCallId } = await import('@deepseek-ai/dsh-llm/brand');
const { createUserMessage } = await import('@deepseek-ai/dsh-llm');
const { AttachmentId } = await import('@deepseek-ai/dsh-attachment');
const { HostConnectionService } = await import('@deepseek-ai/dsh-client-connection');
const { evaluatePluginCompatibility, getDshRuntimeVersion } = await import('@deepseek-ai/dsh-app-boot');
const { installHost } = await import(pathToFileURL(join(project, 'dist/index.mjs')));
const manifest = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'));
const checks = [];
async function check(name, run) {
  await run();
  checks.push(name);
  console.log(`PASS: ${name}`);
}

await check('official installed-runtime compatibility evaluation admits the package without exemptions', () => {
  assert.equal(getDshRuntimeVersion(), '0.2.2-rc.5', 'This probe is pinned to the inspected Desktop release');
  assert.equal(evaluatePluginCompatibility(manifest), undefined);
  assert.ok(evaluatePluginCompatibility({ ...manifest, engines: { dsh: '0.2.2-rc.1' } }));
  assert.ok(evaluatePluginCompatibility(manifest, {}, '0.3.0'));
  assert.equal(manifest.dsh.client.platform, 'web', 'Desktop uses the shared Web renderer');
  for (const name of manifest.dsh.client.inject) hostRequire.resolve(`${name}/client`);
});

await check('actual Electron node:sqlite commits and reopens a disk database', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-freecad-desktop-sqlite-'));
  try {
    const filename = join(temporary, 'test.sqlite');
    const db = new DatabaseSync(filename);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE probe (value INTEGER); BEGIN; INSERT INTO probe VALUES (42); COMMIT;');
    db.close();
    const reopened = new DatabaseSync(filename);
    try { assert.equal(reopened.prepare('SELECT value FROM probe').get().value, 42); }
    finally { reopened.close(); }
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

const version = { sessionId: 'desktop-probe', modelId: 'model-one', versionId: 'version-one', title: 'Bracket 5 mm' };
const preview = { schemaVersion: 1, modelId: version.modelId, versionId: version.versionId, units: 'mm', meshes: [] };
let receivedSession;
let receivedPart;
let disposeCalls = 0;
const service = {
  status: async () => ({ available: true, message: 'Contract probe: fake CAD service, no FreeCAD process.' }),
  createBracket: async (input) => { receivedSession = input.sessionId; return structuredClone(version); },
  createPart: async (input) => { receivedSession = input.sessionId; receivedPart = input; return structuredClone(version); },
  changeHole: async () => structuredClone(version),
  importModel: async (input) => {
    assert.equal(input.sessionId, version.sessionId);
    assert.equal(input.fileName, 'model.step');
    assert.equal(await readFile(input.path, 'utf8'), 'STEP fixture');
    return { ...structuredClone(version), source: 'import' };
  },
  editModel: async () => structuredClone(version),
  capabilities: async () => ({ importFormats: ['FCStd', 'STEP'], exportFormats: ['FCStd', 'STEP'], operations: ['translate'] }),
  exportModel: async (input) => ({ exportId: 'export-contract', sessionId: input.sessionId, modelId: version.modelId, versionId: input.versionId, format: input.format, fileName: 'model.step', sha256: 'fixture', byteLength: 12 }),
  getExportChunk: async (sessionId, exportId, offset) => {
    assert.equal(sessionId, version.sessionId); assert.equal(exportId, 'export-contract'); assert.equal(offset, 0);
    return { data: Buffer.from('STEP fixture').toString('base64'), offset, total: 12, eof: true, fileName: 'model.step', mimeType: 'application/octet-stream' };
  },
  getVersion: async () => structuredClone(version),
  getPreview: async (sessionId, versionId) => {
    assert.equal(sessionId, version.sessionId);
    assert.equal(versionId, version.versionId);
    return structuredClone(preview);
  },
  listVersions: async () => [{ ...structuredClone(version), isCurrent: true, source: 'manual', inspection: { parameters: { holeDiameter: 6 } } }],
  openEditor: async (sessionId, versionId) => ({ editId: 'editor-contract', sessionId, baseVersionId: versionId, state: 'open' }),
  listEditors: async () => [],
  listJobs: async () => [],
  listEvents: async () => [],
  cancelJob: async () => ({ state: 'cancelled' }),
  selectCurrent: async () => structuredClone(version),
  dispose: () => { disposeCalls++; },
};
const ctx = new Context();
try {
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(ToolsService);
  await ctx.plugin(nativeExecutor);
  await ctx.plugin({ name: 'desktop-contract-freecad', inject: ['tools', 'agents'], apply: (owned) => installHost(owned, service) });
  await check('installed Cordis and native executor persist plugin fixed-version metadata', async () => {
    assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name).sort(), ['freecad_cancel_job', 'freecad_change_hole', 'freecad_create_assembly', 'freecad_create_bracket', 'freecad_create_drawing', 'freecad_create_part', 'freecad_edit_assembly', 'freecad_edit_model', 'freecad_export_model', 'freecad_files', 'freecad_formats', 'freecad_import_model', 'freecad_inspect', 'freecad_inspect_drawing', 'freecad_jobs', 'freecad_list_versions', 'freecad_open_editor', 'freecad_status']);
    const session = Session.create(SessionId(version.sessionId));
    session.append('turn/start', { turn: 1 });
    const result = await ctx.tools.execute({
      agent: { session }, log: { turn: 1, step: 1 }, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: ToolCallId('desktop-call'), name: 'freecad_create_bracket', arguments: '{"holeDiameter":5}' }],
    });
    assert.equal(receivedSession, version.sessionId);
    assert.equal(result.results[0].result.isError, false);
    const metadata = { freecad: { schemaVersion: 1, ...version, turn: 1 } };
    assert.deepEqual(result.results[0].result.meta, metadata);
    assert.deepEqual(session.snapshotEvents().find((event) => event.type === 'tool/result').data.meta, metadata);
  });
  await check('installed native executor preserves nested parametric design expressions and result metadata', async () => {
    const session = Session.create(SessionId(version.sessionId)); session.append('turn/start', { turn: 1 });
    const design = { parameters: [{ name: 'Width', value: 80 }, { name: 'Wall', value: 3 }],
      bodies: [{ id: 'CaseBody', features: [{ id: 'BasePad', kind: 'pad', z: '0', length: 'Wall',
        profiles: [{ kind: 'rectangle', x: 'Wall + 5', y: '0', width: 'Width - 2 * Wall', height: '50' }] }] }] };
    const result = await ctx.tools.execute({ agent: { session }, log: { turn: 1, step: 1 }, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: ToolCallId('desktop-part'), name: 'freecad_create_part', arguments: JSON.stringify({ design }) }] });
    assert.equal(result.results[0].result.isError, false);
    assert.deepEqual(receivedPart.design, design); assert.equal(receivedPart.sessionId, version.sessionId);
    assert.deepEqual(result.results[0].result.meta, { freecad: { schemaVersion: 1, ...version, turn: 1 } });
  });
  await check('installed attachment service contract admits only current-session files to native import', async () => {
    const session = Session.create(SessionId(version.sessionId));
    session.append('turn/start', { turn: 1 });
    const ref = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'model.step', bytes: 12 };
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'file', attachment: ref }] }), { surfaceOp: 'append' });
    ctx.provide('attachments', { fileHostPath: () => undefined, async *readFileStream(actual) { assert.deepEqual(actual, ref); yield Buffer.from('STEP fixture'); } });
    const imported = await ctx.tools.execute({ agent: { session, ctx }, signal: new AbortController().signal, calls: [{ type: 'tool-call', id: ToolCallId('desktop-import'), name: 'freecad_import_model', arguments: JSON.stringify({ attachmentId: ref.attachmentId }) }] });
    assert.equal(imported.results[0].result.isError, false);
    assert.equal(imported.results[0].result.meta.freecad.turn, 1);
    const denied = await ctx.tools.execute({ agent: { session, ctx }, signal: new AbortController().signal, calls: [{ type: 'tool-call', id: ToolCallId('desktop-import-denied'), name: 'freecad_import_model', arguments: JSON.stringify({ path: '/unreferenced/model.step' }) }] });
    assert.equal(denied.results[0].result.isError, true);
  });
  await check('installed SystemPrompt receives current manual model state through official runtime context', async () => {
    const session = Session.create(SessionId(version.sessionId));
    const assembly = await ctx.systemPrompt.assemble(assembleContextFor({ session }));
    const text = renderContextSnapshot(assembly);
    assert.match(text, /freecad|FreeCAD/);
    assert.match(text, /version-one/);
    assert.match(text, /manual/);
    assert.match(text, /explicit fixed-version geometry reference/);
  });
  await check('installed Connection authenticates exact FreeCAD routes beside the shared API', async () => {
    await ctx.plugin({ name: 'desktop-contract-connection', apply(owned) { new HostConnectionService(owned, [], { isAuthenticated: () => true }); } });
    ctx.connection.rpc.intercept('/api', (endpoint) => endpoint === 'desktop/fixture', async () => ({ ok: true, value: 'host API' }));
    const shared = ctx.connection.createSharedFetchHandler('/api');
    const request = (endpoint, payload = {}) => new Request(`http://127.0.0.1/api/${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'desktop-rpc', method: endpoint, payload }),
    });
    const existing = await shared.fetch(request('desktop/fixture'), ctx.connection.browserPeer);
    assert.deepEqual((await existing.json()).result, { ok: true, value: 'host API' });
    const response = await shared.fetch(request('freecad/preview', { sessionId: version.sessionId, versionId: version.versionId }), ctx.connection.browserPeer);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).result, { ok: true, value: preview });
    const denied = await shared.fetch(request('freecad/status'), { principal: { kind: 'guest' } });
    assert.equal(denied.status, 403);
    const opened = await shared.fetch(request('freecad/open-editor', { sessionId: version.sessionId, versionId: version.versionId }), ctx.connection.browserPeer);
    assert.equal((await opened.json()).result.value.editId, 'editor-contract');
    const deniedEdit = await shared.fetch(request('freecad/open-editor', { sessionId: version.sessionId, versionId: version.versionId }), { principal: { kind: 'guest' } });
    assert.equal(deniedEdit.status, 403);
    const missingBaseline = await shared.fetch(request('freecad/select-current', { sessionId: version.sessionId, versionId: version.versionId }), ctx.connection.browserPeer);
    assert.equal((await missingBaseline.json()).result.ok, false);
    const exported = await shared.fetch(request('freecad/export', { sessionId: version.sessionId, versionId: version.versionId, format: 'STEP' }), ctx.connection.browserPeer);
    assert.equal((await exported.json()).result.value.exportId, 'export-contract');
    const chunkPayload = { sessionId: version.sessionId, exportId: 'export-contract', offset: 0 };
    const chunk = await shared.fetch(request('freecad/export-chunk', chunkPayload), ctx.connection.browserPeer);
    assert.equal(Buffer.from((await chunk.json()).result.value.data, 'base64').toString(), 'STEP fixture');
    assert.equal((await shared.fetch(request('freecad/export-chunk', chunkPayload), { principal: { kind: 'guest' } })).status, 403);
    assert.equal(ctx.tools.schemas().length, 18);
  });
} finally { await ctx.fiber.dispose(); }
assert.equal(disposeCalls, 1);
hooks.deregister();
const result = {
  passed: true, runtimeVersion: getDshRuntimeVersion(), node: process.versions.node,
  electron: process.versions.electron, checks,
  scope: 'Installed runtime contracts only; no Desktop UI, LLM, user profile or FreeCAD modeling was exercised.',
};
await mkdir(join(project, '.test-output'), { recursive: true });
await writeFile(join(project, '.test-output/desktop-contract-latest.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
