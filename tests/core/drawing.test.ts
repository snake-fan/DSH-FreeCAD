import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { FreeCadService } from '../../packages/core/src/index.js';
import type { Bridge, LaunchOptions } from '../../packages/core/src/bridge.js';
import type { DrawingInspection, ModelInspection, ModelVersion } from '../../packages/contracts/src/index.js';

const model = (hole = 5): ModelInspection => ({ kind: 'document', documentName: 'Fixture', label: 'Fixture', objectId: 'Part',
  parameters: { width: 40, depth: 32, height: 26, thickness: 4, holeDiameter: hole },
  objects: [{ objectId: 'Part', label: 'Part', kind: 'shape', volume: 1000 - hole, bounds: { min: [0, 0, 0], max: [40, 32, 26] } }],
  editableProperties: [{ objectId: 'Part', name: 'HoleDiameter', value: hole }],
  geometry: { valid: true, solidCount: 1, volume: 1000 - hole, bounds: { min: [0, 0, 0], max: [40, 32, 26] }, holeDiameter: hole,
    cylinderFaces: [{ objectId: 'Part', elementKey: 'Face1', radius: hole / 2, center: [20, 16, 0], axis: [0, 0, 1] }] }, checks: [{ name: 'shape', passed: true }] });

/** Synthetic native reports isolate persistence/authentication/crash semantics.
 * Actual TechDraw dimensions and self-contained files require the real integration. */
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-freecad-drawing-'));
  let launches = 0;
  let corruption: 'dimension' | 'source' | 'reference' | 'scale' | 'instance' | 'direction' | 'page' | 'diameter' | undefined;
  let block = false;
  let started!: () => void;
  const drawingStarted = new Promise<void>(resolve => { started = resolve; });
  const launch = async (options: LaunchOptions): Promise<Bridge> => {
    launches++;
    let state = model(), drawing: DrawingInspection | undefined;
    return { close: async () => {}, call: async <T>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
      options.signal?.throwIfAborted();
      let result: unknown;
      if (method === 'import_model') state = model();
      else if (method === 'save') await writeFile(String(args.path), JSON.stringify(state));
      else if (method === 'open_document') state = JSON.parse(await readFile(String(args.path), 'utf8'));
      else if (method === 'edit_model') state = model(Number((args.operation as { value: number }).value));
      else if (method === 'inspect') result = state;
      else if (method === 'preview') result = { schemaVersion: 1, modelId: args.modelId, versionId: args.versionId, units: 'mm', bounds: state.geometry.bounds,
        meshes: [{ objectId: 'Part', label: 'Part', geometryKind: 'shape', positions: [0, 0, 0, 40, 0, 0, 0, 32, 0], indices: [0, 1, 2],
          faces: [{ elementKey: 'Face1', start: 0, count: 1 }], edges: [] }] };
      else if (method === 'create_drawing') {
        if (block) { started(); await new Promise((_resolve, reject) => { options.signal!.throwIfAborted(); options.signal!.addEventListener('abort', () => reject(options.signal!.reason), { once: true }); }); }
        state = JSON.parse(await readFile(String(args.path), 'utf8'));
        drawing = { kind: 'drawing', source: { modelId: String(args.sourceModelId), versionId: String(args.sourceVersionId), sha256: String(args.sourceSha256) },
          sourceGeometry: { bounds: state.geometry.bounds, volume: state.geometry.volume, solidCount: 1 },
          page: { objectId: 'Page', width: 297, height: 210, projection: 'third-angle', scale: Number(args.scale ?? 1) },
          views: [{ objectId: 'Front', name: 'front', direction: [0, -1, 0], sourceObjects: [{ objectId: 'Part' }] },
            { objectId: 'Top', name: 'top', direction: [0, 0, 1], sourceObjects: [{ objectId: 'Part' }] },
            { objectId: 'Right', name: 'right', direction: [1, 0, 0], sourceObjects: [{ objectId: 'Part' }] }],
          dimensions: args.dimensions === 'none' ? [] : [
            ...(['x', 'y', 'z'] as const).map((axis, index) => ({ objectId: `Dim${index}`, kind: 'distance' as const, axis, viewId: axis === 'y' ? 'Right' : 'Front',
              value: state.geometry.bounds.max[index], unit: 'mm' as const, nativeType: axis === 'z' ? 'DistanceY' : 'DistanceX',
              nativeReferences: [{ objectId: axis === 'y' ? 'Right' : 'Front', elementKeys: ['Vertex0', 'Vertex1'] }] })),
            { objectId: 'Hole', kind: 'diameter', viewId: 'Top', source: { objectId: 'Part', elementKey: 'Face1' }, value: state.geometry.holeDiameter!,
              unit: 'mm', nativeType: 'Diameter', nativeReferences: [{ objectId: 'Top', elementKeys: ['Edge0'] }] }],
          checks: [{ name: 'native-dimensions', passed: true }, { name: 'embedded-template', passed: true }] };
        await writeFile(String(args.outputPath), JSON.stringify(drawing));
      } else if (method === 'open_drawing') {
        drawing = JSON.parse(await readFile(String(args.path), 'utf8'));
        if (corruption === 'dimension') drawing!.dimensions[0].value = 999;
        if (corruption === 'source') drawing!.source.versionId = 'forged';
        if (corruption === 'reference') drawing!.dimensions[0].nativeReferences = [];
        if (corruption === 'scale') drawing!.page.scale = 999;
        if (corruption === 'instance') drawing!.views[0].sourceObjects[0].instancePath = 'Assembly/Forged';
        if (corruption === 'direction') [drawing!.views[0].direction, drawing!.views[1].direction] = [drawing!.views[1].direction, drawing!.views[0].direction];
        if (corruption === 'page') drawing!.page.width = 210;
        if (corruption === 'diameter') drawing!.dimensions = drawing!.dimensions.filter(dimension => dimension.kind !== 'diameter');
      } else if (method === 'inspect_drawing') result = drawing;
      else if (method === 'export_drawing') await writeFile(String(args.path), `<svg xmlns="http://www.w3.org/2000/svg"><text>${drawing!.dimensions.map(d => d.value).join(' ')}</text><!--${'x'.repeat(80000)}--></svg>`);
      return result as T;
    } };
  };
  const dataDir = join(directory, 'data');
  let service = new FreeCadService({ dataDir, launch, manualPollMs: 0 });
  t.after(async () => { await service.dispose(); await rm(directory, { recursive: true, force: true }); });
  const file = join(directory, 'source.brep'); await writeFile(file, 'SOURCE');
  const original = await service.importModel({ sessionId: 'chat', path: file });
  const edited = await service.editModel({ sessionId: 'chat', versionId: original.versionId, operation: { kind: 'set-property', objectId: 'Part', property: 'HoleDiameter', value: 8 } });
  return { dataDir, original, edited, get service() { return service; }, launches: () => launches,
    corrupt: (value: typeof corruption) => { corruption = value; }, block: () => { block = true; }, drawingStarted,
    restart: async () => { await service.dispose(); service = new FreeCadService({ dataDir, launch, manualPollMs: 0 }); return service; },
    bytes: (version: ModelVersion) => readFile(join(dataDir, 'versions', version.versionId, 'model.FCStd')) };
}

test('drawings preserve fixed source, native dimensions, model current pointer and independent history after restart', async t => {
  const f = await fixture(t), originalBytes = await f.bytes(f.original), editedBytes = await f.bytes(f.edited);
  const a = await f.service.createDrawing({ sessionId: 'chat', versionId: f.original.versionId, title: '5 mm 历史图纸', presentationTurn: 2 });
  const b = await f.service.createDrawing({ sessionId: 'chat', versionId: f.edited.versionId, title: '8 mm 图纸', presentationTurn: 3 });
  const c = await f.service.createDrawing({ sessionId: 'chat', versionId: f.original.versionId, scale: 0.5, dimensions: 'none', presentationTurn: 4 });
  assert.equal(a.inspection.dimensions.find(d => d.kind === 'diameter')!.value, 5);
  assert.equal(b.inspection.dimensions.find(d => d.kind === 'diameter')!.value, 8);
  assert.equal(c.inspection.dimensions.length, 0); assert.equal(c.inspection.page.scale, 0.5);
  assert.equal((await f.service.getVersion('chat', f.edited.versionId)).isCurrent, true);
  assert.deepEqual(await f.bytes(f.original), originalBytes); assert.deepEqual(await f.bytes(f.edited), editedBytes);
  assert.equal((await f.service.listVersions('chat')).length, 2, 'drawings are not model versions');
  assert.notEqual(a.artifacts.svg.fileName, b.artifacts.svg.fileName);
  const before = f.launches(); await f.restart();
  assert.deepEqual((await f.service.listDrawings('chat')).map(d => d.drawingId), [a.drawingId, b.drawingId, c.drawingId]);
  assert.deepEqual(await f.service.getDrawing('chat', a.drawingId), a); assert.equal(f.launches(), before);
  assert.ok((await f.service.listJobs('chat')).filter(job => job.operation === 'create-drawing').every(job => job.state === 'completed' && job.drawingId && !job.versionId));
});

test('drawing artifacts are restricted, authenticated by session, chunked and integrity checked', async t => {
  const f = await fixture(t); const before = f.launches();
  await assert.rejects(f.service.createDrawing({ sessionId: 'other', versionId: f.original.versionId }), /not found/);
  assert.equal(f.launches(), before);
  const drawing = await f.service.createDrawing({ sessionId: 'chat', versionId: f.original.versionId });
  await assert.rejects(f.service.getDrawing('other', drawing.drawingId), /not found/);
  await assert.rejects(f.service.getDrawingChunk('other', drawing.drawingId, 'svg', 0), /not found/);
  await assert.rejects(f.service.getDrawingFile('chat', '../source', 'svg'), /identity/);
  await assert.rejects(f.service.getDrawingChunk('chat', drawing.drawingId, 'pdf' as 'svg', 0), /only svg or fcstd/);
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < drawing.artifacts.svg.byteLength;) {
    const chunk = await f.service.getDrawingChunk('chat', drawing.drawingId, 'svg', offset), bytes = Buffer.from(chunk.data, 'base64');
    assert.equal(chunk.sha256, drawing.artifacts.svg.sha256); assert.equal(chunk.fileName, drawing.artifacts.svg.fileName);
    assert.ok(bytes.length <= 65536); chunks.push(bytes); offset += bytes.length;
  }
  const file = await f.service.getDrawingFile('chat', drawing.drawingId, 'svg');
  assert.deepEqual(Buffer.concat(chunks), await readFile(file.path)); await writeFile(file.path, '<svg/>');
  await assert.rejects(f.service.getDrawingChunk('chat', drawing.drawingId, 'svg', 0), /changed/);
  await assert.rejects(f.service.getDrawingFile('chat', drawing.drawingId, 'svg'), /integrity/);
});

test('native dimension/source/reference/scale/instance failures and cancellation publish no drawing', async t => {
  const f = await fixture(t);
  for (const failure of ['dimension', 'source', 'reference', 'scale', 'instance', 'direction', 'page', 'diameter'] as const) {
    f.corrupt(failure);
    await assert.rejects(f.service.createDrawing({ sessionId: 'chat', versionId: f.original.versionId, scale: 1 }));
  }
  assert.deepEqual(await f.service.listDrawings('chat'), []);
  f.corrupt(undefined); f.block();
  const task = f.service.createDrawing({ sessionId: 'chat', versionId: f.original.versionId });
  const rejected = assert.rejects(task, /cancelled/);
  await f.drawingStarted;
  // Wait until the new job exists; prior failed jobs are deliberately retained.
  let running = (await f.service.listJobs('chat')).find(job => job.state === 'running');
  while (!running) { await new Promise(resolve => setTimeout(resolve, 1)); running = (await f.service.listJobs('chat')).find(job => job.state === 'running'); }
  await f.service.cancelJob('chat', running.jobId); await rejected;
  assert.deepEqual(await f.service.listDrawings('chat'), []);
  assert.equal((await f.service.getVersion('chat', f.edited.versionId)).isCurrent, true);
});

test('a renamed drawing recovers once after a database failure without rerunning CAD or advancing model current', async t => {
  const f = await fixture(t);
  const db = new DatabaseSync(join(f.dataDir, 'models.sqlite'));
  db.exec("CREATE TRIGGER drawing_publication_failure BEFORE INSERT ON drawings BEGIN SELECT RAISE(ABORT, 'simulated drawing db failure'); END");
  await assert.rejects(f.service.createDrawing({ sessionId: 'chat', versionId: f.original.versionId, presentationTurn: 9 }), /will be recovered/);
  assert.deepEqual(await f.service.listDrawings('chat'), []);
  assert.equal((await readdir(join(f.dataDir, 'drawings'))).length, 1);
  db.exec('DROP TRIGGER drawing_publication_failure'); db.close();
  const before = f.launches(); await f.restart();
  const recovered = await f.service.listDrawings('chat'); assert.equal(recovered.length, 1); assert.equal(recovered[0].presentationTurn, 9);
  assert.equal((await f.service.getVersion('chat', f.edited.versionId)).isCurrent, true); assert.equal(f.launches(), before);
  await f.restart(); assert.equal((await f.service.listDrawings('chat')).length, 1); assert.equal(f.launches(), before);
});
