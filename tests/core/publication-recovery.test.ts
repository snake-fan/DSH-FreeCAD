import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FreeCadService, VersionStore } from '../../packages/core/src/index.js';
import { BridgeRpcError, type Bridge, type LaunchOptions } from '../../packages/core/src/bridge.js';
import type { StoredVersion } from '../../packages/core/src/store.js';
import type { BracketParameters, ModelInspection, PreviewScene } from '../../packages/contracts/src/index.js';

// These fixtures exercise disk/SQLite crash boundaries with synthetic CAD bytes.
// They are deliberately separate from real FreeCAD geometry acceptance.
const parameters: BracketParameters = { width: 40, depth: 30, height: 30, thickness: 4, holeDiameter: 5 };
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const encode = (p: BracketParameters) => Buffer.from(JSON.stringify(p));
function inspection(p = parameters): ModelInspection {
  return {
    documentName: 'Fixture', label: 'Fixture', objectId: 'MountingHole', parameters: { ...p },
    geometry: { valid: true, solidCount: 1, volume: p.width * p.thickness * (p.depth + p.height - p.thickness) - Math.PI * (p.holeDiameter / 2) ** 2 * p.thickness,
      bounds: { min: [0, 0, 0], max: [p.width, p.depth, p.height] }, holeDiameter: p.holeDiameter,
      cylinderFaces: [{ elementKey: 'Face6', radius: p.holeDiameter / 2, center: [20, 17, 4], axis: [0, 0, 1] }] },
    checks: [{ name: 'fixture-validity', passed: true }],
  };
}
function preview(modelId: string, versionId: string, p = parameters): PreviewScene {
  return { schemaVersion: 1, modelId, versionId, units: 'mm', bounds: inspection(p).geometry.bounds,
    meshes: [{ objectId: 'MountingHole', label: 'Synthetic geometry', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
      indices: [0, 1, 2], faces: [{ elementKey: 'Face6', start: 0, count: 1 }],
      edges: [{ elementKey: 'Edge1', points: [[0, 0, 0], [1, 0, 0]] }] }] };
}

class SyntheticCad {
  launches: string[] = [];
  closes = 0;
  methods: string[] = [];
  beforeCall?: (method: string) => void | Promise<void>;
  launch = async (options: LaunchOptions): Promise<Bridge> => {
    this.launches.push(options.jobDir);
    let state: BracketParameters | null = null;
    const active = () => { if (!state) throw new BridgeRpcError('No model', -32010); return state; };
    return {
      call: async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        this.methods.push(method);
        await this.beforeCall?.(method);
        options.signal?.throwIfAborted();
        let result: unknown;
        switch (method) {
          case 'create_bracket': state = { ...parameters, ...Object.fromEntries(Object.keys(parameters).map(key => [key, Number(params[key])])) }; result = inspection(active()); break;
          case 'open_document': state = JSON.parse(await readFile(String(params.path), 'utf8')) as BracketParameters; result = inspection(active()); break;
          case 'set_hole_diameter': state = { ...active(), holeDiameter: Number(params.diameter) }; result = inspection(active()); break;
          case 'save': await writeFile(String(params.path), encode(active())); result = inspection(active()); break;
          case 'close_document': state = null; result = { closed: true }; break;
          case 'inspect': case 'recompute_document': result = inspection(active()); break;
          case 'preview': result = preview(String(params.modelId), String(params.versionId), active()); break;
          default: throw new BridgeRpcError(`Unknown method ${method}`, -32601);
        }
        return result as T;
      },
      close: async () => { this.closes++; },
    };
  };
}

async function temporary(t: TestContext): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'dsh-freecad-publication-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function diskVersion(directory: string, modelId: string, parentVersionId: string | null = null, diameter = 5): Promise<StoredVersion> {
  const versionId = randomUUID();
  const versionDir = join(directory, 'versions', versionId);
  const p = { ...parameters, holeDiameter: diameter };
  const bytes = encode(p);
  await mkdir(versionDir, { recursive: true });
  await writeFile(join(versionDir, 'model.FCStd'), bytes);
  await writeFile(join(versionDir, 'preview.json'), JSON.stringify(preview(modelId, versionId, p)));
  await writeFile(join(versionDir, 'inspection.json'), JSON.stringify(inspection(p)));
  return { modelId, versionId, parentVersionId, sessionId: 'chat', title: 'Recovery fixture', source: 'agent',
    createdAt: new Date().toISOString(), inspection: inspection(p), modelPath: join(versionDir, 'model.FCStd'),
    previewPath: join(versionDir, 'preview.json'), modelSha256: sha256(bytes) };
}

/** Reproduce exactly the post-rename, pre-SQLite boundary; do not invoke CAD. */
async function readyPublication(directory: string, store: VersionStore, modelId: string,
  parent: StoredVersion | null, expectedCurrent: string | null, advance: boolean) {
  const jobId = randomUUID();
  const versionId = randomUUID();
  const staged = join(directory, 'jobs', jobId, 'publish');
  const destination = join(directory, 'versions', versionId);
  const p = { ...parameters, holeDiameter: 8 };
  const bytes = encode(p);
  const version: StoredVersion = { modelId, versionId, parentVersionId: parent?.versionId ?? null,
    sessionId: 'chat', title: 'Recovered fixture', source: 'agent', createdAt: new Date().toISOString(),
    inspection: inspection(p), modelPath: join(destination, 'model.FCStd'), previewPath: join(destination, 'preview.json'), modelSha256: sha256(bytes) };
  const previewBytes = Buffer.from(JSON.stringify(preview(modelId, versionId, p)));
  const inspectionBytes = Buffer.from(JSON.stringify(version.inspection));
  const manifest = { schemaVersion: 1, version, expectedCurrent, advance, context: { jobId, eventKind: 'agent' },
    previewSha256: sha256(previewBytes), inspectionSha256: sha256(inspectionBytes) };
  store.startJob(jobId, 'chat', { modelId, baseVersionId: parent?.versionId, operation: parent ? 'change-hole' : 'create-bracket', phase: 'publishing' });
  await mkdir(staged, { recursive: true });
  await mkdir(join(directory, 'versions'), { recursive: true });
  await writeFile(join(staged, 'model.FCStd'), bytes);
  await writeFile(join(staged, 'preview.json'), previewBytes);
  await writeFile(join(staged, 'inspection.json'), inspectionBytes);
  await writeFile(join(staged, 'manifest.json'), JSON.stringify(manifest));
  await rename(staged, destination);
  return { version, jobId, destination };
}

test('service restart publishes intact renamed files without CAD and replays the result only once', async t => {
  const directory = await temporary(t);
  const modelId = randomUUID();
  const store = new VersionStore(directory);
  const original = await diskVersion(directory, modelId);
  store.publish(original, null, true);
  const ready = await readyPublication(directory, store, modelId, original, original.versionId, true);
  store.close();
  let launches = 0;
  const launch = async (): Promise<Bridge> => { launches++; throw new Error('Recovery must not rerun CAD'); };
  let service = new FreeCadService({ dataDir: directory, launch, manualPollMs: 0 });
  try {
    const versions = await service.listVersions('chat');
    assert.equal(versions.length, 2);
    assert.equal((await service.getVersion('chat', ready.version.versionId)).isCurrent, true);
    assert.equal((await service.listJobs('chat')).find(job => job.jobId === ready.jobId)?.state, 'completed');
    assert.equal((await service.getPreview('chat', ready.version.versionId)).versionId, ready.version.versionId);
    assert.deepEqual((await service.status()).recoveryWarnings, []);
    const events = await service.listEvents('chat');
    assert.equal(events.length, 2);
    assert.equal(events.filter(event => event.versionId === ready.version.versionId).length, 1);
    await service.dispose();
    service = new FreeCadService({ dataDir: directory, launch, manualPollMs: 0 });
    assert.deepEqual(await service.listEvents('chat'), events);
    assert.equal((await service.listVersions('chat')).length, 2);
    assert.equal(launches, 0);
  } finally { await service.dispose(); }
});

test('recovery rejects corrupt model bytes and invalid preview topology without advancing current', async t => {
  const directory = await temporary(t);
  const modelId = randomUUID();
  const store = new VersionStore(directory);
  const original = await diskVersion(directory, modelId);
  store.publish(original, null, true);
  const corrupt = await readyPublication(directory, store, modelId, original, original.versionId, true);
  const badPreview = await readyPublication(directory, store, modelId, original, original.versionId, true);
  await writeFile(corrupt.version.modelPath, 'truncated-model');
  const scene = preview(modelId, badPreview.version.versionId, { ...parameters, holeDiameter: 8 });
  scene.meshes[0].indices[0] = 99;
  await writeFile(badPreview.version.previewPath, JSON.stringify(scene));
  store.close();
  const service = new FreeCadService({ dataDir: directory, manualPollMs: 0,
    launch: async () => { throw new Error('Recovery must not start CAD'); } });
  try {
    assert.equal((await service.listVersions('chat')).length, 1);
    assert.equal((await service.getVersion('chat', original.versionId)).isCurrent, true);
    const warnings = (await service.status()).recoveryWarnings ?? [];
    assert.equal(warnings.length, 2);
    assert.ok(warnings.some(value => /integrity check/.test(value)));
    assert.ok(warnings.some(value => /Preview index out of bounds|integrity check/.test(value)));
    assert.ok((await service.listJobs('chat')).every(job => job.state === 'interrupted'));
    assert.equal((await service.listEvents('chat')).length, 1);
  } finally { await service.dispose(); }
});

test('recovered stale and historical results preserve a newer current version and original files', async t => {
  const directory = await temporary(t);
  const modelId = randomUUID();
  const store = new VersionStore(directory);
  const original = await diskVersion(directory, modelId);
  store.publish(original, null, true);
  const stale = await readyPublication(directory, store, modelId, original, original.versionId, true);
  const manual = { ...await diskVersion(directory, modelId, original.versionId, 6), source: 'manual' as const };
  store.publish(manual, original.versionId, true);
  const branch = await readyPublication(directory, store, modelId, original, manual.versionId, false);
  const hashes = await Promise.all([original, manual].map(async v => sha256(await readFile(v.modelPath))));
  store.close();
  const service = new FreeCadService({ dataDir: directory, manualPollMs: 0,
    launch: async () => { throw new Error('Recovery must not start CAD'); } });
  try {
    assert.equal((await service.listVersions('chat')).length, 4);
    assert.equal((await service.getVersion('chat', manual.versionId)).isCurrent, true);
    assert.equal((await service.getVersion('chat', stale.version.versionId)).publication, 'conflict');
    assert.equal((await service.getVersion('chat', branch.version.versionId)).publication, 'branch');
    assert.equal((await service.getVersion('chat', stale.version.versionId)).parentVersionId, original.versionId);
    assert.deepEqual(await Promise.all([original, manual].map(async v => sha256(await readFile(v.modelPath)))), hashes);
    assert.deepEqual((await service.status()).recoveryWarnings, []);
  } finally { await service.dispose(); }
});

test('a post-rename database failure remains recoverable after service restart', async t => {
  const directory = await temporary(t);
  const cad = new SyntheticCad();
  let service = new FreeCadService({ dataDir: directory, launch: cad.launch, manualPollMs: 0 });
  try {
    await service.listVersions('chat');
    const db = new DatabaseSync(join(directory, 'models.sqlite'));
    db.exec("CREATE TRIGGER fail_publish BEFORE INSERT ON versions BEGIN SELECT RAISE(ABORT, 'simulated commit failure'); END");
    await assert.rejects(service.createBracket({ sessionId: 'chat' }), /simulated commit failure|publication|recover/i);
    const ids = await readdir(join(directory, 'versions'));
    assert.equal(ids.length, 1, 'validated artifacts passed the durable rename boundary');
    assert.equal((await service.listVersions('chat')).length, 0);
    const launches = cad.launches.length;
    db.exec('DROP TRIGGER fail_publish');
    db.close();
    await service.dispose();
    service = new FreeCadService({ dataDir: directory, launch: cad.launch, manualPollMs: 0 });
    assert.equal((await service.listVersions('chat')).length, 1);
    assert.equal((await service.listJobs('chat'))[0].state, 'completed');
    assert.equal((await service.listEvents('chat')).length, 1);
    assert.equal(cad.launches.length, launches, 'recovery publishes stored artifacts without redoing modeling');
  } finally { await service.dispose(); }
});

test('a deferred manual publication holds later saves until recovery preserves their lineage', async t => {
  const directory = await temporary(t);
  const modelId = randomUUID();
  const editId = randomUUID();
  const workspace = join(directory, 'editors', editId);
  const seed = new VersionStore(directory);
  const original = await diskVersion(directory, modelId);
  seed.publish(original, null, true);
  seed.putEditor({ editId, sessionId: 'chat', modelId, baseVersionId: original.versionId,
    expectedCurrentVersionId: original.versionId, advance: true, workspace,
    createdAt: new Date().toISOString(), state: 'open' });
  for (const [index, diameter] of [6, 7].entries()) {
    const saveId = randomUUID();
    const destination = join(workspace, 'saves', saveId);
    const bytes = encode({ ...parameters, holeDiameter: diameter });
    await mkdir(destination, { recursive: true });
    await writeFile(join(destination, 'model.FCStd'), bytes);
    await writeFile(join(destination, 'snapshot.json'), JSON.stringify({ schemaVersion: 1, saveId,
      createdAt: `2026-12-02T12:00:0${index}.000Z`, modelSha256: sha256(bytes) }));
  }
  seed.close();
  const cad = new SyntheticCad();
  let service = new FreeCadService({ dataDir: directory, launch: cad.launch, manualPollMs: 0 });
  try {
    await service.listVersions('chat');
    const db = new DatabaseSync(join(directory, 'models.sqlite'));
    try {
      db.exec("CREATE TRIGGER fail_manual_publish BEFORE INSERT ON versions BEGIN SELECT RAISE(ABORT, 'simulated manual commit failure'); END");
      await service.syncEditors();
      assert.equal(cad.launches.length, 1, 'later saves wait behind the deferred publication');
      assert.equal((await service.listVersions('chat')).length, 1);
      db.exec('DROP TRIGGER fail_manual_publish');
      await service.syncEditors();
      assert.equal(cad.launches.length, 1, 'same-process rescans cannot bypass the deferred predecessor');
    } finally { db.close(); }
    await service.dispose();
    service = new FreeCadService({ dataDir: directory, launch: cad.launch, manualPollMs: 0 });
    assert.equal((await service.listVersions('chat')).length, 2, 'restart publishes the first saved result without CAD');
    assert.equal(cad.launches.length, 1);
    await service.syncEditors();
    const versions = await service.listVersions('chat');
    assert.equal(versions.length, 3);
    const six = versions.find(v => v.inspection.parameters?.holeDiameter === 6)!;
    const seven = versions.find(v => v.inspection.parameters?.holeDiameter === 7)!;
    assert.equal(six.parentVersionId, original.versionId);
    assert.equal(seven.parentVersionId, six.versionId);
    assert.equal(seven.isCurrent, true);
    assert.equal((await service.listEvents('chat')).length, 3);
    assert.equal(cad.launches.length, 2);
  } finally { await service.dispose(); }
});

test('geometry failures get at most two repairs and cannot publish a partial model', async t => {
  const directory = await temporary(t);
  const cad = new SyntheticCad();
  cad.beforeCall = method => { if (method === 'inspect') throw new BridgeRpcError('Geometry validation failed', -32015); };
  const service = new FreeCadService({ dataDir: directory, launch: cad.launch, manualPollMs: 0 });
  try {
    await assert.rejects(service.createBracket({ sessionId: 'chat' }), /Geometry validation failed/);
    assert.equal(cad.methods.filter(method => method === 'inspect').length, 3);
    assert.equal(cad.methods.filter(method => method === 'recompute_document').length, 1);
    assert.equal(cad.launches.length, 2, 'initial attempt and final rebuild use separate processes');
    assert.notEqual(cad.launches[0], cad.launches[1], 'rebuild has a fresh work directory');
    assert.equal(cad.closes, 2);
    assert.equal((await service.listJobs('chat'))[0].attempt, 3);
    assert.equal((await service.listJobs('chat'))[0].state, 'failed');
    assert.deepEqual(await service.listVersions('chat'), []);
    assert.deepEqual(await service.listEvents('chat'), []);
  } finally { await service.dispose(); }
});

test('a successful first repair publishes one checked version without a needless third attempt', async t => {
  const directory = await temporary(t);
  const cad = new SyntheticCad();
  let checks = 0;
  cad.beforeCall = method => { if (method === 'inspect' && ++checks === 1) throw new BridgeRpcError('Geometry validation failed', -32015); };
  const service = new FreeCadService({ dataDir: directory, launch: cad.launch, manualPollMs: 0 });
  try {
    const result = await service.createBracket({ sessionId: 'chat' });
    assert.equal(result.isCurrent, true);
    assert.equal(checks, 2);
    assert.equal(cad.launches.length, 1);
    assert.equal(cad.closes, 1);
    assert.equal((await service.listJobs('chat'))[0].attempt, 2);
    assert.equal((await service.listJobs('chat'))[0].state, 'completed');
    assert.equal((await service.listEvents('chat')).length, 1);
  } finally { await service.dispose(); }
});

for (const code of [-32001, -32600, -32602]) {
  test(`a non-repairable RPC error ${code} during repair stops without rebuilding`, async t => {
    const directory = await temporary(t);
    const cad = new SyntheticCad();
    cad.beforeCall = method => {
      if (method === 'inspect') throw new BridgeRpcError('Geometry validation failed', -32015);
      if (method === 'recompute_document') throw new BridgeRpcError('Access or protocol violation', code);
    };
    const service = new FreeCadService({ dataDir: directory, launch: cad.launch, manualPollMs: 0 });
    try {
      await assert.rejects(service.createBracket({ sessionId: 'chat' }), error => error instanceof BridgeRpcError && error.code === code);
      assert.equal(cad.launches.length, 1);
      assert.equal(cad.methods.filter(method => method === 'inspect').length, 1);
      assert.equal((await service.listJobs('chat'))[0].attempt, 2);
      assert.equal((await service.listJobs('chat'))[0].state, 'failed');
      assert.deepEqual(await service.listVersions('chat'), []);
    } finally { await service.dispose(); }
  });
}
