import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FreeCadService, launchBridge } from '../packages/core/src/index.js';
import type { Bridge, LaunchOptions } from '../packages/core/src/bridge.js';
import type { ModelInspection, ModelVersion } from '../packages/contracts/src/index.js';

// This script owns its files and FreeCAD processes. It exercises real CAD APIs
// and save observers, not human Desktop actions or an LLM conversation.
const executable = process.env.DSH_FREECAD_EXECUTABLE ??
  (JSON.parse(await readFile(resolve('.dsh-freecad/runtime/installation.json'), 'utf8')) as { executable: string }).executable;
const dataDir = resolve('.test-output', `stage5-integration-${Date.now()}`);
const formatArgument = process.argv.find(value => value.startsWith('--formats='));
const requestedFormats = formatArgument ? formatArgument.slice('--formats='.length).split(',') : ['fcstd', 'step', 'stl', 'iges', 'brep', 'obj', '3mf'];
const runManual = !process.argv.includes('--no-manual');
assert.ok(requestedFormats.length > 0 && requestedFormats.every(format => ['fcstd', 'step', 'stl', 'iges', 'brep', 'obj', '3mf'].includes(format)), 'Unknown format filter');
await mkdir(dataDir, { recursive: true });
const hash = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
const versionPath = (id: string) => join(dataDir, 'versions', id, 'model.FCStd');
const span = (inspection: ModelInspection) => inspection.geometry.bounds.max.map((value, index) => value - inspection.geometry.bounds.min[index]);
const near = (actual: number, expected: number, tolerance = 1e-5) => assert.ok(Math.abs(actual - expected) <= tolerance,
  `${actual} differs from ${expected} by more than ${tolerance}`);
let manualBridge: Bridge | undefined;
const launch = async (options: LaunchOptions): Promise<Bridge> => {
  const bridge = await launchBridge(options);
  if (options.mode !== 'manual') return bridge;
  manualBridge = bridge;
  // Keep this test-owned connection so saved-document events can be driven
  // deterministically. Production detach is covered by separate lifetime tests.
  return { call: bridge.call, close: bridge.close, detach: async () => {} };
};
const service = new FreeCadService({ dataDir, executable, bridgeDir: resolve('python'), manualPollMs: 0, launch });
const report: Record<string, unknown> = {
  observedAt: new Date().toISOString(), dataDir, platform: process.platform, architecture: process.arch,
  requestedFormats,
  manualEditorRequested: runManual,
  scope: 'Real FreeCAD import/edit/export/reimport and saved-event integration; not Desktop attachment UI or human acceptance',
};
const formats: Record<string, unknown> = {};
report.formats = formats;
let stepEdited: ModelVersion | undefined;
try {
  const capabilities = await service.capabilities();
  report.capabilities = capabilities;
  for (const essential of ['fcstd', 'step', 'stl'].filter(format => requestedFormats.includes(format))) {
    assert.ok(capabilities.importFormats.includes(essential), `${essential} import must be available`);
    assert.ok(capabilities.exportFormats.includes(essential), `${essential} export must be available`);
  }
  console.log('Create a real 5 mm source with editable FreeCAD parameters');
  const source = await service.createBracket({ sessionId: 'stage5-source', presentationTurn: 0 });
  report.source = source;
  const sourceHash = await hash(versionPath(source.versionId));
  report.sourceSha256 = sourceHash;

  for (const format of requestedFormats) {
    if (!capabilities.importFormats.includes(format) || !capabilities.exportFormats.includes(format)) {
      formats[format] = { status: 'unavailable', canImport: capabilities.importFormats.includes(format), canExport: capabilities.exportFormats.includes(format) };
      continue;
    }
    console.log(`Round trip ${format}: export source, import, modify, export, reimport`);
    try {
      const exported = await service.exportModel({ sessionId: source.sessionId, versionId: source.versionId, format });
      const file = await service.getExportFile(source.sessionId, exported.exportId);
      assert.equal(await hash(file.path), exported.sha256);
      await assert.rejects(service.getExportFile('foreign-session', exported.exportId), /session|found|access|owner/i);
      const imported = await service.importModel({ sessionId: `stage5-${format}`, path: file.path, fileName: file.fileName,
        title: `Imported ${format}`, presentationTurn: 2 });
      assert.equal(imported.source, 'import');
      assert.equal(imported.presentationTurn, 2);
      assert.equal(imported.parentVersionId, null);
      assert.notEqual(imported.modelId, source.modelId);
      assert.equal(imported.importedFrom?.sha256, exported.sha256);
      const importedHash = await hash(versionPath(imported.versionId));
      const preview = await service.getPreview(imported.sessionId, imported.versionId);
      assert.ok(preview.meshes.length > 0 && preview.meshes.every(mesh => mesh.indices.length > 0));
      const mesh = preview.meshes[0];
      let edited: ModelVersion;
      if (format === 'fcstd') {
        edited = await service.editModel({ sessionId: imported.sessionId, versionId: imported.versionId, presentationTurn: 3,
          operation: { kind: 'set-property', objectId: 'Parameters', property: 'HoleDiameter', value: 8 } });
        near(edited.inspection.geometry.volume, source.inspection.geometry.volume - Math.PI * (16 - 6.25) * 4);
      } else if (format === 'step') {
        const shape = imported.inspection.objects?.find(object => object.kind === 'shape');
        assert.ok(shape, 'STEP must expose its imported CAD object');
        const face = preview.meshes.find(item => item.objectId === shape.objectId)?.faces[0];
        assert.ok(face, 'STEP CAD faces must have real picking identities');
        edited = await service.editModel({ sessionId: imported.sessionId, versionId: imported.versionId, presentationTurn: 3,
          selection: { modelId: imported.modelId, versionId: imported.versionId, objectId: shape.objectId, elementType: 'face', elementKey: face.elementKey },
          operation: { kind: 'cut-cylinder', objectId: shape.objectId, diameter: 4, depth: 6, position: [10, 17, -1], direction: [0, 0, 1] } });
        near(edited.inspection.geometry.volume, imported.inspection.geometry.volume - Math.PI * 4 * 4);
        stepEdited = edited;
        report.stepPreviewPath = join(dataDir, 'versions', edited.versionId, 'preview.json');
      } else if (mesh.geometryKind === 'mesh') {
        assert.ok(preview.meshes.every(item => item.geometryKind === 'mesh' && item.faces.length === 0 && item.edges.length === 0),
          'Mesh input must not invent CAD topology');
        edited = await service.editModel({ sessionId: imported.sessionId, versionId: imported.versionId, presentationTurn: 3,
          selection: { modelId: imported.modelId, versionId: imported.versionId, objectId: mesh.objectId, elementType: 'object', elementKey: mesh.objectId },
          operation: { kind: 'scale-mesh', objectId: mesh.objectId, factor: 1.5 } });
        if (preview.meshes.length === 1) span(edited.inspection).forEach((value, axis) => near(value, span(imported.inspection)[axis] * 1.5, 1e-4));
        if (format === 'stl') report.meshPreviewPath = join(dataDir, 'versions', edited.versionId, 'preview.json');
      } else {
        edited = await service.editModel({ sessionId: imported.sessionId, versionId: imported.versionId, presentationTurn: 3,
          operation: { kind: 'translate', objectId: mesh.objectId, vector: [2, 0, 0] } });
        if (preview.meshes.length === 1) near(edited.inspection.geometry.bounds.min[0], imported.inspection.geometry.bounds.min[0] + 2);
      }
      assert.equal(edited.parentVersionId, imported.versionId);
      assert.equal(edited.isCurrent, true);
      assert.equal(await hash(versionPath(imported.versionId)), importedHash, 'Editing must leave the imported version unchanged');
      assert.equal(await hash(file.path), exported.sha256, 'Editing must leave the input attachment unchanged');
      await assert.rejects(service.editModel({ sessionId: 'foreign-session', versionId: imported.versionId,
        operation: { kind: 'translate', objectId: mesh.objectId, vector: [1, 0, 0] } }), /session|found|access|owner/i);

      const delivered = await service.exportModel({ sessionId: edited.sessionId, versionId: edited.versionId, format });
      const delivery = await service.getExportFile(edited.sessionId, delivered.exportId);
      const reused = await service.importModel({ sessionId: `stage5-reused-${format}`, path: delivery.path, fileName: delivery.fileName, presentationTurn: 0 });
      assert.notEqual(reused.modelId, edited.modelId);
      span(reused.inspection).forEach((value, axis) => near(value, span(edited.inspection)[axis], 1e-3));
      if (reused.inspection.geometry.solidCount && edited.inspection.geometry.solidCount) {
        near(reused.inspection.geometry.volume, edited.inspection.geometry.volume, 1e-3);
      }
      const reusedScene = await service.getPreview(reused.sessionId, reused.versionId);
      const continued = await service.editModel({ sessionId: reused.sessionId, versionId: reused.versionId,
        operation: format === 'fcstd'
          ? { kind: 'set-property', objectId: 'Parameters', property: 'HoleDiameter', value: 9 }
          : { kind: 'translate', objectId: reusedScene.meshes[0].objectId, vector: [1, 0, 0] } });
      assert.equal(continued.parentVersionId, reused.versionId, 'A newly attached exported model must remain editable');
      if (format === 'fcstd') {
        near(continued.inspection.geometry.volume, reused.inspection.geometry.volume - Math.PI * (20.25 - 16) * 4);
      } else if (reusedScene.meshes.length === 1) {
        near(continued.inspection.geometry.bounds.min[0], reused.inspection.geometry.bounds.min[0] + 1, 1e-4);
      }
      assert.equal((await service.getVersion(edited.sessionId, edited.versionId)).isCurrent, true);
      formats[format] = { status: 'passed', exported, imported, edited, delivered, reused, continued,
        checks: { inputUnchanged: true, historicalVersionUnchanged: true, foreignSessionRejected: true, reimportContinued: true } };
    } catch (error) {
      formats[format] = { status: 'failed', error: error instanceof Error ? error.message : String(error) };
      throw error;
    }
  }

  if (requestedFormats.includes('step')) assert.ok(stepEdited);
  if (stepEdited && runManual) {
  console.log('Save a generic STEP-derived model in an independent editor and synchronize its snapshot');
  const previousHash = await hash(versionPath(stepEdited.versionId));
  const editor = await service.openEditor(stepEdited.sessionId, stepEdited.versionId);
  assert.ok(manualBridge);
  const objectId = (await service.getPreview(stepEdited.sessionId, stepEdited.versionId)).meshes[0].objectId;
  await manualBridge.call('edit_model', { operation: { kind: 'translate', objectId, vector: [0, 0, 3] } });
  await service.syncEditors();
  assert.equal((await service.listVersions(stepEdited.sessionId)).filter(value => value.source === 'manual').length, 0);
  await manualBridge.call('save', { path: join(editor.workspace, 'model.FCStd') });
  await service.syncEditors();
  const manual = (await service.listVersions(stepEdited.sessionId)).find(value => value.source === 'manual');
  assert.ok(manual, 'A saved generic document must produce a synchronized version');
  assert.equal(manual.parentVersionId, stepEdited.versionId);
  assert.equal(manual.presentationTurn, stepEdited.presentationTurn);
  near(manual.inspection.geometry.bounds.min[2], stepEdited.inspection.geometry.bounds.min[2] + 3);
  await service.syncEditors();
  assert.equal((await service.listVersions(stepEdited.sessionId)).filter(value => value.source === 'manual').length, 1);
  assert.equal(await hash(versionPath(stepEdited.versionId)), previousHash);
  assert.equal(await hash(versionPath(source.versionId)), sourceHash);
  report.manual = manual;
  report.checks = { genericManualSaveSynced: true, unsavedChangeExcluded: true, manualSaveDeduplicated: true, sourceHashUnchanged: true };
  } else {
    assert.equal(await hash(versionPath(source.versionId)), sourceHash);
    report.checks = { sourceHashUnchanged: true, genericManualSaveSynced: runManual ? 'not run without STEP' : 'not run (--no-manual)' };
  }
  report.passed = true;
  console.log(`PASS: stage 5 real CAD integration; ${dataDir}`);
} catch (error) {
  report.passed = false;
  report.error = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  await writeFile(resolve('.test-output/stage5-integration-latest.json'), JSON.stringify(report, null, 2));
  await service.dispose();
  await manualBridge?.close();
}
