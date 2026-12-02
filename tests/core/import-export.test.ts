import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FreeCadService, assertInspection, assertOperationResult, assertPreview, modelFormat } from '../../packages/core/src/index.js';
import type { Bridge, LaunchOptions } from '../../packages/core/src/bridge.js';
import type { ModelInspection, PreviewScene, Vector3Tuple } from '../../packages/contracts/src/index.js';

// Synthetic documents verify ownership/publication. Real format and geometry
// evidence is produced separately by scripts/stage5-integration.ts.
const report = (offset = 0): ModelInspection => ({
  kind: 'document', documentName: 'Imported', label: 'Imported', objectId: 'Part', parameters: null,
  objects: [{ objectId: 'Part', label: 'Part', kind: 'mesh', bounds: { min: [offset, 0, 0], max: [offset + 10, 10, 10] }, volume: 0, facetCount: 1 }],
  geometry: { valid: true, solidCount: 0, volume: 0, bounds: { min: [offset, 0, 0], max: [offset + 10, 10, 10] }, holeDiameter: null, cylinderFaces: [] },
  checks: [{ name: 'finite-mesh', passed: true }],
});
const preview = (modelId: string, versionId: string): PreviewScene => ({ schemaVersion: 1, modelId, versionId, units: 'mm', bounds: report().geometry.bounds,
  meshes: [{ geometryKind: 'mesh', objectId: 'Part', label: 'Part', positions: [0, 0, 0, 10, 0, 0, 0, 10, 0], indices: [0, 1, 2], faces: [], edges: [] }] });

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-freecad-import-'));
  let captured: Buffer | undefined;
  let failPreview = false;
  const launch = async (_options: LaunchOptions): Promise<Bridge> => {
    let state = report();
    return { close: async () => {}, call: async <T>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
      let result: unknown;
      if (method === 'import_model') captured = await readFile(String(args.path));
      else if (method === 'save' || method === 'export_model') await writeFile(String(args.path), method === 'save' ? JSON.stringify(state) : Buffer.alloc(150000, 7));
      else if (method === 'open_document') state = JSON.parse(await readFile(String(args.path), 'utf8'));
      else if (method === 'inspect') result = state;
      else if (method === 'preview') { if (failPreview) throw new Error('preview failed'); result = preview(String(args.modelId), String(args.versionId)); }
      else if (method === 'edit_model') state = report((args.operation as { vector: Vector3Tuple }).vector[0]);
      return result as T;
    } };
  };
  const service = new FreeCadService({ dataDir: join(directory, 'data'), launch, manualPollMs: 0 });
  const source = join(directory, 'source.stl');
  await writeFile(source, 'ORIGINAL ATTACHMENT');
  t.after(async () => { await service.dispose(); await rm(directory, { recursive: true, force: true }); });
  return { service, directory, source, captured: () => captured, fail: () => { failPreview = true; } };
}

test('attachment bytes are archived independently; imported and edited versions retain session and history', async t => {
  const f = await fixture(t);
  const imported = await f.service.importModel({ sessionId: 'chat', path: f.source, presentationTurn: 4 });
  assert.equal(imported.source, 'import'); assert.equal(imported.presentationTurn, 4);
  assert.equal(f.captured()?.toString(), 'ORIGINAL ATTACHMENT');
  await writeFile(f.source, 'EXTERNAL FILE CHANGED');
  assert.equal((await readFile(join(f.directory, 'data/imports', imported.importedFrom!.sourceId, 'source.stl'))).toString(), 'ORIGINAL ATTACHMENT');
  const edited = await f.service.editModel({ sessionId: 'chat', versionId: imported.versionId, operation: { kind: 'translate', objectId: 'Part', vector: [5, 0, 0] } });
  assert.equal(edited.parentVersionId, imported.versionId);
  assert.equal((await f.service.getVersion('chat', imported.versionId)).inspection.geometry.bounds.min[0], 0);
  assert.equal(edited.inspection.geometry.bounds.min[0], 5);
  await assert.rejects(f.service.editModel({ sessionId: 'other', versionId: imported.versionId, operation: { kind: 'translate', objectId: 'Part', vector: [1, 0, 0] } }), /not found/i);
  await assert.rejects(f.service.changeHole({ sessionId: 'chat', versionId: imported.versionId, diameter: 8 }), /not a parameterized bracket/);
});

test('export download is session bound, chunked and rejects tampering', async t => {
  const f = await fixture(t);
  const model = await f.service.importModel({ sessionId: 'chat', path: f.source });
  const exported = await f.service.exportModel({ sessionId: 'chat', versionId: model.versionId, format: 'stl' });
  const file = await f.service.getExportFile('chat', exported.exportId);
  assert.equal(exported.byteLength, 150000);
  await assert.rejects(f.service.getExportFile('other', exported.exportId), /not found/i);
  await assert.rejects(f.service.getExportFile('chat', '../source'), /identity/i);
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < exported.byteLength;) {
    const chunk = await f.service.getExportChunk('chat', exported.exportId, offset);
    const bytes = Buffer.from(chunk.data, 'base64'); chunks.push(bytes); offset += bytes.length;
    assert.ok(bytes.length <= 65536); assert.equal(chunk.eof, offset === exported.byteLength);
  }
  assert.deepEqual(Buffer.concat(chunks), await readFile(file.path));
  await writeFile(file.path, 'CORRUPT');
  await assert.rejects(f.service.getExportChunk('chat', exported.exportId, 0), /changed/);
  await assert.rejects(f.service.getExportFile('chat', exported.exportId), /integrity/);
});

test('failed import preserves original snapshot without publishing a model', async t => {
  const f = await fixture(t); f.fail();
  await assert.rejects(f.service.importModel({ sessionId: 'chat', path: f.source }), /preview failed/);
  assert.deepEqual(await f.service.listVersions('chat'), []);
  assert.equal((await f.service.listJobs('chat'))[0].state, 'failed');
  assert.equal((await readdir(join(f.directory, 'data/imports'))).length, 1);
  assert.equal(await readFile(f.source, 'utf8'), 'ORIGINAL ATTACHMENT');
});

test('generic checks reject invented mesh topology and a wrong saved edit result', () => {
  for (const format of ['__proto__', 'constructor', 'toString', 'exe']) assert.throws(() => modelFormat(format), /Unsupported/);
  assert.doesNotThrow(() => assertInspection(report()));
  const scene = preview('m', 'v');
  assert.doesNotThrow(() => assertPreview(scene, 'm', 'v', report()));
  scene.meshes[0].faces = [{ elementKey: 'Face1', start: 0, count: 1 }];
  assert.throws(() => assertPreview(scene, 'm', 'v', report()), /invent CAD/);
  assert.throws(() => assertOperationResult(report(), report(2), { kind: 'translate', objectId: 'Part', vector: [5, 0, 0] }), /not translated/);
});
