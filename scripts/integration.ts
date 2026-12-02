import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { FreeCadService, launchBridge } from '../packages/core/src/index.js';
import type { GeometryReference } from '../packages/contracts/src/index.js';

const executable = process.env.DSH_FREECAD_EXECUTABLE ??
  (JSON.parse(await readFile(resolve('.dsh-freecad/runtime/installation.json'), 'utf8')) as { executable: string }).executable;
const dataDir = resolve('.test-output', `integration-${Date.now()}`);
await mkdir(dataDir, { recursive: true });
const probe = await launchBridge({ executable, bridgeDir: resolve('python'), jobDir: join(dataDir, 'probe') });
let capabilities: unknown;
try { capabilities = await probe.call('probe'); console.log('FreeCAD capability probe:', capabilities); }
finally { await probe.close(); }

const service = new FreeCadService({ dataDir, executable, bridgeDir: resolve('python') });
const sessionId = 'integration-bracket';
try {
  console.log('Creating a parameterized bracket with a 5 mm hole');
  const original = await service.createBracket({ sessionId, holeDiameter: 5 });
  const path = join(dataDir, 'versions', original.versionId, 'model.FCStd');
  const originalHash = createHash('sha256').update(await readFile(path)).digest('hex');
  const preview = await service.getPreview(sessionId, original.versionId);
  const cylinder = original.inspection.geometry.cylinderFaces.find(face => Math.abs(face.radius - 2.5) < 1e-6);
  assert.ok(cylinder, 'The actual hole cylinder must be discoverable');
  const selection: GeometryReference = { modelId: original.modelId, versionId: original.versionId,
    objectId: original.inspection.objectId, elementType: 'face', elementKey: cylinder.elementKey };
  console.log('Editing the selected cylindrical face from 5 to 8 mm');
  const edited = await service.changeHole({ sessionId, versionId: original.versionId, diameter: 8, selection });
  assert.equal(edited.inspection.geometry.holeDiameter, 8);
  assert.ok(edited.inspection.geometry.volume < original.inspection.geometry.volume);
  assert.equal(edited.parentVersionId, original.versionId);
  assert.equal(edited.isCurrent, true);
  assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'), originalHash);
  console.log('Branching the historical 5 mm version to 6 mm');
  const historical = await service.changeHole({ sessionId, versionId: original.versionId, diameter: 6, selection });
  assert.equal(historical.isCurrent, false);
  assert.equal((await service.getVersion(sessionId, edited.versionId)).isCurrent, true);
  assert.equal((await service.getVersion(sessionId, original.versionId)).inspection.geometry.holeDiameter, 5);
  assert.equal((await service.listVersions(sessionId)).length, 3);
  const result = { platform: process.platform, arch: process.arch, executable, dataDir, capabilities,
    original, edited, historical, previewMeshCount: preview.meshes.length,
    previewPath: join(dataDir, 'versions', original.versionId, 'preview.json') };
  await writeFile(resolve('.test-output/integration-latest.json'), JSON.stringify(result, null, 2));
  console.log(`PASS: real FreeCAD creation, geometric checks, saved reopen, face references, 5→8 and historical 5→6; ${dataDir}`);
} finally { await service.dispose(); }
