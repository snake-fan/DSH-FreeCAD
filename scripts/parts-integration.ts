import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FreeCadService, launchBridge } from '../packages/core/src/index.js';
import type { LaunchOptions } from '../packages/core/src/bridge.js';
import type { GeometryReference, ModelInspection, ModelVersion } from '../packages/contracts/src/index.js';
import { plateDesign, enclosureDesign } from '../tests/fixtures/parts.js';

// Native CAD checks only. This never launches a visible editor or accesses the
// user's Desktop profile. All source/derived files are owned by this test run.
const executable = process.env.DSH_FREECAD_EXECUTABLE ?? JSON.parse(await readFile(resolve('.dsh-freecad/runtime/installation.json'), 'utf8')).executable;
const root = resolve('.test-output', `parts-integration-${Date.now()}`), dataDir = join(root, 'data');
await mkdir(root, { recursive: true });
const sessionId = 'parametric-parts';
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) <= 1e-5 * Math.max(1, Math.abs(expected)), `${actual} != ${expected}`);
const hash = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
const modelPath = (id: string) => join(dataDir, 'versions', id, 'model.FCStd');
const backgrounds: unknown[] = [], backgroundFailures: string[] = [];
let started = 0, verifiedClosed = 0;
const launch = async (options: LaunchOptions) => {
  assert.notEqual(options.mode, 'manual');
  const bridge = await launchBridge(options);
  const verify = async () => {
    const hello = await bridge.call<{ executionMode: string; qtPlatform: string; mainWindowVisible: boolean }>('hello');
    assert.equal(hello.executionMode, 'task'); assert.equal(hello.qtPlatform, 'offscreen'); assert.equal(hello.mainWindowVisible, false);
    backgrounds.push(hello);
  };
  try { await verify(); } catch (error) { await bridge.close(); throw error; }
  started++;
  return { ...bridge, close: async () => {
    try { await verify(); verifiedClosed++; } catch (error) { backgroundFailures.push(String(error)); throw error; }
    finally { await bridge.close(); }
  } };
};
const serviceOptions = { dataDir, executable, bridgeDir: resolve('python'), launch, manualPollMs: 0 };
let service = new FreeCadService(serviceOptions);
const report: Record<string, unknown> = { observedAt: new Date().toISOString(), root, dataDir, executable,
  platform: process.platform, architecture: process.arch, backgrounds, backgroundFailures,
  manualEditorRequested: false, scope: 'Native parameterized sketches, pads, pockets, edge features and standalone files; not Desktop Agent or human acceptance' };
function parameter(inspection: ModelInspection, name: string) {
  const value = inspection.partDesign?.parameters.find(item => item.name === name);
  assert.ok(value, `Missing editable design parameter ${name}`);
  assert.ok(inspection.editableProperties?.some(item => item.objectId === value.objectId && item.name === name));
  return value;
}
function checkPlate(inspection: ModelInspection, width = 100, holeDiameter = 6, thickness = 6) {
  assert.equal(inspection.kind, 'document'); assert.equal(inspection.geometry.solidCount, 1);
  assert.ok(inspection.geometry.valid && inspection.checks.every(check => check.passed));
  near(parameter(inspection, 'Width').value, width); near(parameter(inspection, 'HoleDiameter').value, holeDiameter);
  near(inspection.geometry.volume, width * 60 * thickness - 4 * Math.PI * (holeDiameter / 2) ** 2 * thickness);
  [width, 60, thickness].forEach((value, axis) => {
    near(inspection.geometry.bounds.min[axis], 0); near(inspection.geometry.bounds.max[axis], value);
  });
  assert.equal(inspection.geometry.cylinderFaces.length, 4);
  for (const face of inspection.geometry.cylinderFaces) near(face.radius, holeDiameter / 2);
  const centers = inspection.geometry.cylinderFaces.map(face => face.center.slice(0, 2).map(value => Math.round(value * 1000) / 1000).join(','));
  assert.deepEqual(centers.sort(), [[12, 12], [12, 48], [width - 12, 12], [width - 12, 48]].map(point => point.join(',')).sort());
  assert.equal(inspection.partDesign?.bodies.length, 1);
  assert.ok(inspection.partDesign?.bodies[0].features.some(feature => feature.typeId === 'PartDesign::Pad'));
  assert.ok(inspection.partDesign?.bodies[0].features.some(feature => feature.typeId === 'PartDesign::Pocket'));
}
function checkEnclosure(inspection: ModelInspection, width = 80) {
  assert.equal(inspection.geometry.solidCount, 2); assert.equal(inspection.partDesign?.bodies.length, 2);
  assert.ok(inspection.geometry.valid && inspection.checks.every(check => check.passed));
  near(parameter(inspection, 'Width').value, width);
  const caseVolume = width * 50 * 30 - (width - 6) * 44 * 27;
  const lidVolume = width * 50 * 3 + (width - 6.5) * 43.5 * 2;
  near(inspection.geometry.volume, caseVolume + lidVolume);
  [width, 50, 41].forEach((value, axis) => near(inspection.geometry.bounds.max[axis], value));
  assert.equal(inspection.objects?.length, 2);
  const shell = inspection.objects?.find(object => object.objectId === 'Cavity');
  const lid = inspection.objects?.find(object => object.objectId === 'LidPad');
  assert.ok(shell?.volume && lid?.volume); near(shell.volume, caseVolume); near(lid.volume, lidVolume);
}
async function setParameter(version: ModelVersion, name: string, value: number, selection?: GeometryReference) {
  const target = parameter(version.inspection, name);
  return service.editModel({ sessionId: version.sessionId, versionId: version.versionId, presentationTurn: 2,
    operation: { kind: 'set-property', objectId: target.objectId, property: name, value }, selection });
}
try {
  console.log('Create a four-hole native parametric plate and edit shared dimensions');
  const plate = await service.createPart({ sessionId, title: '四孔安装底板', design: plateDesign, presentationTurn: 0 });
  checkPlate(plate.inspection); report.plate = plate;
  const plateHash = await hash(modelPath(plate.versionId));
  const preview = await service.getPreview(sessionId, plate.versionId);
  const mesh = preview.meshes.find(item => item.objectId === plate.inspection.objectId); assert.ok(mesh);
  const hole = plate.inspection.geometry.cylinderFaces[0];
  const faceSelection: GeometryReference = { modelId: plate.modelId, versionId: plate.versionId, objectId: mesh.objectId,
    elementType: 'face', elementKey: hole.elementKey };
  const edited = await setParameter(plate, 'Width', 120, faceSelection); checkPlate(edited.inspection, 120); report.edited = edited;
  assert.equal(edited.parentVersionId, plate.versionId);
  const historical = await setParameter(plate, 'HoleDiameter', 8, faceSelection); checkPlate(historical.inspection, 100, 8);
  report.historical = historical;
  assert.equal((await service.getVersion(sessionId, edited.versionId)).isCurrent, true);
  assert.equal((await service.getVersion(sessionId, historical.versionId)).isCurrent, false);
  await assert.rejects(setParameter(edited, 'Thickness', -1));
  await assert.rejects(setParameter(edited, 'HoleDiameter', 1000));
  assert.equal((await service.getVersion(sessionId, edited.versionId)).isCurrent, true);
  await assert.rejects(service.editModel({ sessionId: 'foreign-session', versionId: plate.versionId,
    operation: { kind: 'set-property', objectId: 'Parameters', property: 'Width', value: 90 } }));

  console.log('Apply native fillet and chamfer to an exact saved outer edge');
  const edge = mesh.edges.find(item => item.points.length >= 2 && item.points.every(point => Math.abs(point[1]) < 1e-5 && Math.abs(point[2] - 6) < 1e-5)
    && Math.abs(item.points[0][0] - item.points.at(-1)![0]) > 99);
  assert.ok(edge, 'The plate must expose an exact outer top edge');
  const edgeSelection: GeometryReference = { ...faceSelection, elementType: 'edge', elementKey: edge.elementKey };
  for (const kind of ['fillet', 'chamfer'] as const) {
    const result = await service.editModel({ sessionId, versionId: plate.versionId, selection: edgeSelection,
      operation: { kind, objectId: mesh.objectId, edges: [edge.elementKey], size: 1.5 }, presentationTurn: 3 });
    assert.ok(result.inspection.geometry.volume < plate.inspection.geometry.volume - 1);
    assert.equal(result.inspection.geometry.solidCount, 1);
    assert.ok(result.inspection.partDesign?.bodies[0].features.some(feature => feature.typeId === `PartDesign::${kind === 'fillet' ? 'Fillet' : 'Chamfer'}`));
    const changed = await setParameter(result, 'Thickness', 7);
    near(changed.inspection.geometry.bounds.max[2], 7);
    assert.ok(changed.inspection.geometry.volume > result.inspection.geometry.volume);
    assert.ok(changed.inspection.partDesign?.bodies[0].features.some(feature => feature.typeId === `PartDesign::${kind === 'fillet' ? 'Fillet' : 'Chamfer'}`));
    report[kind] = result; report[`${kind}Edited`] = changed;
    if (kind === 'fillet') {
      const objectId = changed.inspection.partDesign!.bodies[0].tipObjectId;
      const withBoss = await service.editModel({ sessionId, versionId: changed.versionId,
        selection: { modelId: changed.modelId, versionId: changed.versionId, objectId, elementType: 'object', elementKey: objectId },
        operation: { kind: 'add-feature', objectId, feature: { id: 'CentralBoss', kind: 'pad', z: 'Thickness', length: '2',
          profiles: [{ kind: 'circle', x: 'Width / 2', y: 'Depth / 2', diameter: '6' }] } } });
      near(withBoss.inspection.geometry.volume, changed.inspection.geometry.volume + Math.PI * 9 * 2);
      assert.ok(withBoss.inspection.partDesign?.bodies[0].features.some(feature => feature.typeId === 'PartDesign::Fillet'));
      report.filletWithBoss = withBoss;
    }
  }
  await assert.rejects(service.editModel({ sessionId, versionId: plate.versionId, selection: edgeSelection,
    operation: { kind: 'fillet', objectId: mesh.objectId, edges: [edge.elementKey], size: 1000 } }));

  console.log('Build an enclosure and a fitted lid from the same editable dimensions');
  const enclosure = await service.createPart({ sessionId, title: '带止口上盖的外壳', design: enclosureDesign, presentationTurn: 4 });
  checkEnclosure(enclosure.inspection); report.enclosure = enclosure;
  const enclosureHash = await hash(modelPath(enclosure.versionId));
  const enclosureEdited = await setParameter(enclosure, 'Width', 96); checkEnclosure(enclosureEdited.inspection, 96);
  report.enclosureEdited = enclosureEdited;
  const enclosurePreview = await service.getPreview(sessionId, enclosureEdited.versionId);
  assert.equal(enclosurePreview.meshes.length, 2); assert.equal(new Set(enclosurePreview.meshes.map(item => item.objectId)).size, 2);

  console.log('Continue an existing enclosure with a mounting post and a blind hole');
  const withPost = await service.editModel({ sessionId, versionId: enclosure.versionId,
    selection: { modelId: enclosure.modelId, versionId: enclosure.versionId, objectId: 'Cavity', elementType: 'object', elementKey: 'Cavity' },
    operation: { kind: 'add-feature', objectId: 'Cavity', feature: { id: 'MountingPost', kind: 'pad', z: 'BaseThickness', length: '8',
      profiles: [{ kind: 'circle', x: 'Wall + 5', y: 'Wall + 5', diameter: '8' }] } } });
  near(withPost.inspection.geometry.volume, enclosure.inspection.geometry.volume + Math.PI * 16 * 8);
  const withPostHole = await service.editModel({ sessionId, versionId: withPost.versionId,
    operation: { kind: 'add-feature', objectId: 'MountingPost', feature: { id: 'PostHole', kind: 'pocket', z: 'BaseThickness + 8', length: '8',
      profiles: [{ kind: 'circle', x: 'Wall + 5', y: 'Wall + 5', diameter: '3' }] } } });
  near(withPostHole.inspection.geometry.volume, withPost.inspection.geometry.volume - Math.PI * 2.25 * 8);
  assert.equal(withPostHole.inspection.geometry.solidCount, 2);
  const oldLid = enclosure.inspection.objects!.find(item => item.objectId === 'LidPad')!;
  const newLid = withPostHole.inspection.objects!.find(item => item.objectId === 'LidPad')!;
  assert.deepEqual(newLid.bounds, oldLid.bounds); near(newLid.volume!, oldLid.volume!);
  assert.equal((await service.getVersion(sessionId, enclosureEdited.versionId)).isCurrent, true);
  report.enclosureWithPost = withPost; report.enclosureWithPostHole = withPostHole;

  console.log('Generate fixed-source native drawings and round-trip editable FCStd and STEP');
  report.plateDrawing = await service.createDrawing({ sessionId, versionId: plate.versionId, title: '四孔底板工程图', presentationTurn: 5 });
  report.enclosureDrawing = await service.createDrawing({ sessionId, versionId: enclosure.versionId, title: '外壳与上盖工程图', presentationTurn: 6 });
  const exports: unknown[] = [];
  let independentBytes: Buffer | undefined;
  for (const format of ['fcstd', 'step']) {
    const exported = await service.exportModel({ sessionId, versionId: enclosure.versionId, format });
    const file = await service.getExportFile(sessionId, exported.exportId);
    assert.equal(await hash(file.path), exported.sha256);
    const imported = await service.importModel({ sessionId: `parts-roundtrip-${format}`, path: file.path, fileName: file.fileName });
    near(imported.inspection.geometry.volume, enclosure.inspection.geometry.volume); assert.equal(imported.inspection.geometry.solidCount, 2);
    if (format === 'fcstd') {
      independentBytes = await readFile(file.path); checkEnclosure(imported.inspection);
      const changed = await setParameter(imported, 'Width', 90); checkEnclosure(changed.inspection, 90);
    }
    exports.push({ exported, imported });
  }
  report.exports = exports;
  assert.equal(await hash(modelPath(plate.versionId)), plateHash); assert.equal(await hash(modelPath(enclosure.versionId)), enclosureHash);
  await service.dispose(); service = new FreeCadService(serviceOptions);
  checkPlate((await service.getVersion(sessionId, plate.versionId)).inspection);
  assert.equal((await service.getVersion(sessionId, edited.versionId)).isCurrent, true);
  checkEnclosure((await service.getVersion(sessionId, enclosureEdited.versionId)).inspection, 96);
  await service.dispose();
  const archived = join(root, 'archived'); await rename(dataDir, archived); report.dataDir = archived;
  report.variants = Object.fromEntries(Object.entries({ plate, edited, enclosure, enclosureEdited }).map(([key, version]) =>
    [key, { version, previewPath: join(archived, 'versions', version.versionId, 'preview.json') }]));
  const standalone = join(root, 'standalone'); await mkdir(standalone);
  assert.ok(independentBytes); const nativePath = join(standalone, 'enclosure.FCStd'); await writeFile(nativePath, independentBytes);
  const bridge = await launch({ executable, bridgeDir: resolve('python'), jobDir: standalone });
  try {
    await bridge.call('open_document', { path: nativePath });
    checkEnclosure(await bridge.call<ModelInspection>('inspect'));
    await bridge.call('edit_model', { operation: { kind: 'set-property', objectId: 'Parameters', property: 'Width', value: 88 } });
    const path = join(standalone, 'edited.FCStd'); await bridge.call('save', { path }); await bridge.call('close_document');
    await bridge.call('open_document', { path }); checkEnclosure(await bridge.call<ModelInspection>('inspect'), 88);
    report.standalone = { nativePath, editedPath: path, passed: true };
  } finally { await bridge.close(); }
  assert.deepEqual(backgroundFailures, []); assert.equal(started, verifiedClosed); assert.equal(backgrounds.length, started * 2);
  report.workers = { started, verifiedClosed };
  report.checks = { nativeFeatures: true, measuredGeometry: true, selectedParameterEdit: true, filletAndChamfer: true, appendFeatures: true,
    preservedFeatureTree: true, historicalBranch: true, invalidEditsNotPublished: true, originalHashesUnchanged: true,
    independentBodyPicking: true, fixedSourceDrawings: true, exportedFilesRoundTrip: true, standaloneNativeEdit: true,
    serviceReopen: true, backgroundOnly: true };
  report.passed = true;
  console.log(`PASS: real parametric parts; ${root}`);
} catch (error) {
  report.passed = false; report.error = error instanceof Error ? error.stack : String(error); throw error;
} finally {
  await service.dispose();
  await writeFile(resolve('.test-output/parts-integration-latest.json'), JSON.stringify(report, null, 2));
}
