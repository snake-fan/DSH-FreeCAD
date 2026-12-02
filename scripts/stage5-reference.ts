import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FreeCadService } from '../packages/core/src/index.js';
import type { ModelVersion } from '../packages/contracts/src/index.js';

const report = JSON.parse(await readFile(resolve('.test-output/stage5-integration-latest.json'), 'utf8')) as { dataDir: string; source: ModelVersion };
const executable = process.env.DSH_FREECAD_EXECUTABLE ?? JSON.parse(await readFile(resolve('.dsh-freecad/runtime/installation.json'), 'utf8')).executable;
const dataDir = resolve('.test-output', `stage5-reference-${Date.now()}`);
const service = new FreeCadService({ executable, dataDir, bridgeDir: resolve('python'), manualPollMs: 0 });
try {
  const model = await service.importModel({ sessionId: 'reference-check', path: join(report.dataDir, 'versions', report.source.versionId, 'model.FCStd') });
  const object = model.inspection.objects!.find(item => item.objectId === 'MountingHole')!;
  assert.ok(object.dependencies?.includes('Parameters'), 'inspected geometric target must depend on the editable parameter object');
  const face = model.inspection.geometry.cylinderFaces.find(face => Math.abs(face.radius - 2.5) < 1e-6)!;
  const selection = { modelId: model.modelId, versionId: model.versionId, objectId: object.objectId, elementType: 'face' as const, elementKey: face.elementKey };
  const edited = await service.editModel({ sessionId: model.sessionId, versionId: model.versionId, selection,
    operation: { kind: 'set-property', objectId: 'Parameters', property: 'HoleDiameter', value: 8 } });
  assert.ok(edited.inspection.geometry.cylinderFaces.some(face => Math.abs(face.radius - 4) < 1e-6));
  await assert.rejects(service.editModel({ sessionId: model.sessionId, versionId: model.versionId,
    selection: { ...selection, elementKey: 'Face9999' }, operation: { kind: 'set-property', objectId: 'Parameters', property: 'HoleDiameter', value: 8 } }), /does not exist/);
  await writeFile(resolve('.test-output/stage5-reference-latest.json'), JSON.stringify({ passed: true, dataDir, model, selection, edited }, null, 2));
  console.log('PASS: imported face reference resolves to its inspected parameter dependency, stale/unknown faces rejected');
} finally { await service.dispose(); }
