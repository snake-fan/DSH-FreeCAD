import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FreeCadService, launchBridge } from '../packages/core/src/index.js';
import type { LaunchOptions } from '../packages/core/src/bridge.js';
import type { DrawingFormat, DrawingInspection, DrawingRecord } from '../packages/contracts/src/index.js';

// Real TechDraw + immutable storage regression. Never opens the user's Desktop
// or a visible FreeCAD window; no LLM or manual acceptance is simulated here.
const executable = process.env.DSH_FREECAD_EXECUTABLE ?? JSON.parse(await readFile(resolve('.dsh-freecad/runtime/installation.json'), 'utf8')).executable;
const root = resolve('.test-output', `stage7-integration-${Date.now()}`);
const dataDir = join(root, 'data');
await mkdir(root, { recursive: true });
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const fileHash = async (path: string) => hash(await readFile(path));
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-5, `${a} != ${b}`);
const backgrounds: unknown[] = [];
const backgroundFailures: string[] = [];
let startedWorkers = 0, verifiedClosedWorkers = 0;
const launch = async (options: LaunchOptions) => {
  assert.notEqual(options.mode, 'manual');
  const bridge = await launchBridge(options);
  const verify = async () => {
    const hello = await bridge.call<{ executionMode: string; qtPlatform: string; mainWindowVisible: boolean }>('hello');
    assert.equal(hello.executionMode, 'task'); assert.equal(hello.qtPlatform, 'offscreen'); assert.equal(hello.mainWindowVisible, false);
    backgrounds.push(hello);
  };
  try { await verify(); } catch (error) { await bridge.close(); throw error; }
  startedWorkers++;
  return { ...bridge, close: async () => {
    try { await verify(); verifiedClosedWorkers++; }
    catch (error) { backgroundFailures.push(String(error)); throw error; }
    finally { await bridge.close(); }
  } };
};
const options = { executable, bridgeDir: resolve('python'), launch, manualPollMs: 0 };
let service = new FreeCadService({ ...options, dataDir });
const sessionId = 'stage7-drawings';
const report: Record<string, unknown> = { observedAt: new Date().toISOString(), root, dataDir, executable,
  platform: process.platform, architecture: process.arch, backgrounds, backgroundFailures, manualEditorRequested: false,
  scope: 'Real offscreen TechDraw with measured dimensions, fixed source versions and standalone FCStd; not Desktop UI or LLM acceptance' };
const validate = (drawing: DrawingRecord, diameter?: number) => {
  const inspection = drawing.inspection;
  assert.equal(inspection.kind, 'drawing');
  assert.deepEqual(inspection.source, { modelId: drawing.sourceModelId, versionId: drawing.sourceVersionId, sha256: drawing.sourceSha256 });
  assert.equal(inspection.page.projection, 'third-angle');
  assert.deepEqual(inspection.views.map(view => view.name).sort(), ['front', 'right', 'top']);
  assert.ok(inspection.views.every(view => view.sourceObjects.length > 0));
  assert.ok(inspection.checks.length > 0 && inspection.checks.every(check => check.passed));
  assert.ok(inspection.dimensions.every(dimension => dimension.unit === 'mm' && dimension.nativeReferences.length > 0 && Number.isFinite(dimension.value) && dimension.value > 0));
  if (diameter !== undefined) {
    const holes = inspection.dimensions.filter(dimension => dimension.kind === 'diameter');
    assert.ok(holes.length > 0, 'real projected hole dimension must be present');
    assert.ok(holes.some(dimension => Math.abs(dimension.value - diameter) < 1e-5));
    const width = inspection.dimensions.find(dimension => dimension.kind === 'distance' && dimension.axis === 'x');
    assert.ok(width, 'native overall width must be present'); near(width.value, 40);
  }
};
async function downloaded(drawing: DrawingRecord, format: DrawingFormat) {
  const chunks: Buffer[] = [];
  const artifact = drawing.artifacts[format];
  let offset = 0;
  while (offset < artifact.byteLength) {
    const chunk = await service.getDrawingChunk(sessionId, drawing.drawingId, format, offset);
    assert.equal(chunk.offset, offset); assert.equal(chunk.total, artifact.byteLength); assert.equal(chunk.fileName, artifact.fileName);
    const bytes = Buffer.from(chunk.data, 'base64'); assert.ok(bytes.length > 0 && bytes.length <= 65536);
    chunks.push(bytes); offset += bytes.length; assert.equal(chunk.eof, offset === artifact.byteLength);
  }
  const bytes = Buffer.concat(chunks); assert.equal(hash(bytes), artifact.sha256); return bytes;
}
try {
  console.log('Create 5 mm and 8 mm source versions, then generate native drawings');
  const original = await service.createBracket({ sessionId, title: '工程图源支架', presentationTurn: 0 });
  const edited = await service.changeHole({ sessionId, versionId: original.versionId, diameter: 8, presentationTurn: 1 });
  report.sourceOriginal = original; report.sourceEdited = edited;
  const originalPath = join(dataDir, 'versions', original.versionId, 'model.FCStd');
  const editedPath = join(dataDir, 'versions', edited.versionId, 'model.FCStd');
  const originalHash = await fileHash(originalPath), editedHash = await fileHash(editedPath);
  await assert.rejects(service.createDrawing({ sessionId: 'foreign-session', versionId: original.versionId }));
  const drawing5 = await service.createDrawing({ sessionId, versionId: original.versionId, title: '5 mm 支架工程图', presentationTurn: 2 });
  const drawing8 = await service.createDrawing({ sessionId, versionId: edited.versionId, title: '8 mm 支架工程图', presentationTurn: 3 });
  validate(drawing5, 5); validate(drawing8, 8);
  assert.equal(drawing5.sourceSha256, originalHash); assert.equal(drawing8.sourceSha256, editedHash);
  assert.notEqual(drawing5.drawingId, drawing8.drawingId);
  report.original = drawing5; report.drawing = drawing5; report.edited = drawing8;
  const svg5 = await downloaded(drawing5, 'svg'), svg8 = await downloaded(drawing8, 'svg');
  assert.match(svg5.toString(), /<svg\b/); assert.match(svg8.toString(), /<svg\b/);
  assert.notEqual(hash(svg5), hash(svg8));
  const fcstd5 = await downloaded(drawing5, 'fcstd'); assert.equal(fcstd5.subarray(0, 2).toString(), 'PK');
  await assert.rejects(service.getDrawingChunk('foreign-session', drawing5.drawingId, 'svg', 0));
  await assert.rejects(service.getDrawingFile('foreign-session', drawing5.drawingId, 'fcstd'));
  const file5 = await service.getDrawingFile(sessionId, drawing5.drawingId, 'svg');
  report.svgPath = file5.path;

  console.log('Regenerate a historical 5 mm drawing at another scale without changing model current or prior drawings');
  const anotherScale = drawing5.inspection.page.scale === 1 ? 0.5 : 1;
  const historical = await service.createDrawing({ sessionId, versionId: original.versionId, title: '历史 5 mm <图纸> & 比例', scale: anotherScale, presentationTurn: 2 });
  validate(historical, 5); near(historical.inspection.page.scale, anotherScale);
  assert.equal((await service.getVersion(sessionId, edited.versionId)).isCurrent, true);
  assert.equal((await service.getVersion(sessionId, original.versionId)).isCurrent, false);
  assert.equal(hash(await downloaded(drawing5, 'svg')), drawing5.artifacts.svg.sha256);
  assert.equal(hash(await downloaded(drawing5, 'fcstd')), drawing5.artifacts.fcstd.sha256);
  assert.equal(await fileHash(originalPath), originalHash); assert.equal(await fileHash(editedPath), editedHash);
  report.historical = historical;

  console.log('Draw a native multi-instance assembly and reject mesh-only sources');
  const assembly = await service.createAssembly({ sessionId, title: '制图装配', parts: [
    { versionId: original.versionId, objectId: original.inspection.objectId, instanceId: 'base' },
    { versionId: edited.versionId, objectId: edited.inspection.objectId, instanceId: 'repeat' },
  ], groundedInstanceId: 'base', joints: [{ jointId: 'fixed', type: 'fixed', endpointA: { instanceId: 'base' }, endpointB: { instanceId: 'repeat' },
    offsetA: { position: [60, 0, 0], rotation: [0, 0, 0, 1] } }] });
  const assemblyDrawing = await service.createDrawing({ sessionId, versionId: assembly.versionId, title: '装配工程图', presentationTurn: 4 });
  validate(assemblyDrawing);
  assert.ok(assemblyDrawing.inspection.views.every(view => new Set(view.sourceObjects.map(object => object.instancePath)).size === 2));
  for (const expected of [5, 8]) assert.ok(assemblyDrawing.inspection.dimensions.some(item => item.kind === 'diameter' && Math.abs(item.value - expected) < 1e-5));
  report.assembly = assemblyDrawing;
  const meshExport = await service.exportModel({ sessionId, versionId: original.versionId, format: 'stl' });
  const meshFile = await service.getExportFile(sessionId, meshExport.exportId);
  const mesh = await service.importModel({ sessionId, path: meshFile.path, fileName: meshFile.fileName });
  const count = (await service.listDrawings(sessionId)).length;
  await assert.rejects(service.createDrawing({ sessionId, versionId: mesh.versionId }));
  assert.equal((await service.listDrawings(sessionId)).length, count);

  await service.dispose();
  service = new FreeCadService({ ...options, dataDir });
  assert.equal((await service.listDrawings(sessionId)).length, count);
  assert.deepEqual(await service.getDrawing(sessionId, drawing5.drawingId), drawing5);
  assert.equal(hash(await downloaded(drawing5, 'svg')), drawing5.artifacts.svg.sha256);

  // Independent archive test: make the source versions, original template, and
  // all job paths unavailable. Only the downloaded native FCStd is provided.
  const standaloneDir = join(root, 'standalone'); await mkdir(standaloneDir);
  const native = join(standaloneDir, 'drawing.FCStd'); await writeFile(native, fcstd5);
  await service.dispose();
  await rename(dataDir, join(root, 'archived'));
  report.dataDir = join(root, 'archived'); report.originalDataDir = dataDir;
  report.svgPath = file5.path.replace(dataDir, join(root, 'archived'));
  report.fcstdPath = join(root, 'archived', 'drawings', drawing5.drawingId, 'drawing.FCStd');
  const bridge = await launch({ executable, bridgeDir: resolve('python'), jobDir: standaloneDir });
  try {
    await bridge.call('open_drawing', { path: native });
    const reopened = await bridge.call<DrawingInspection>('inspect_drawing');
    validate({ ...drawing5, inspection: reopened }, 5);
    const output = join(standaloneDir, 'reopened.svg');
    await bridge.call('export_drawing', { path: output, format: 'svg' });
    const svg = await readFile(output, 'utf8'); assert.match(svg, /<svg\b/); assert.ok(svg.length > 1000);
    report.standalone = { inspection: reopened, svgPath: output, nativePath: native };
  } finally { await bridge.close(); }
  // Service cleanup deliberately catches close errors, so retain and assert
  // these independent observations before reporting the background check passed.
  assert.deepEqual(backgroundFailures, []);
  assert.equal(verifiedClosedWorkers, startedWorkers);
  assert.equal(backgrounds.length, startedWorkers * 2);
  report.workers = { started: startedWorkers, verifiedClosed: verifiedClosedWorkers };
  report.checks = { true5and8Dimensions: true, fixedSourceHash: true, scaleDoesNotAlterDimension: true,
    historicalDrawingsUnchanged: true, sourceCurrentUnchanged: true, scopedDownloads: true,
    assemblyInstancesPresent: true, meshRejected: true, serviceReopen: true,
    standaloneNativeDocument: true, hiddenBeforeAndAfter: true };
  report.passed = true;
  console.log(`PASS: native TechDraw integration; ${root}`);
} catch (error) {
  report.passed = false; report.error = error instanceof Error ? error.stack : String(error);
  throw error;
} finally {
  await service.dispose();
  await writeFile(resolve('.test-output/stage7-integration-latest.json'), JSON.stringify(report, null, 2));
}
