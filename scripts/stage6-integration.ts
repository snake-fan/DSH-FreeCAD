import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FreeCadService, launchBridge } from '../packages/core/src/index.js';
import type { LaunchOptions } from '../packages/core/src/bridge.js';
import type { AssemblyPlacement, GeometryReference, ModelVersion } from '../packages/contracts/src/index.js';

// Real native Assembly APIs in isolated offscreen processes. This never opens
// the user's Desktop/FreeCAD and is not a human or LLM acceptance test.
const executable = process.env.DSH_FREECAD_EXECUTABLE ?? JSON.parse(await readFile(resolve('.dsh-freecad/runtime/installation.json'), 'utf8')).executable;
const root = resolve('.test-output', `stage6-integration-${Date.now()}`);
const dataDir = join(root, 'original');
await mkdir(root, { recursive: true });
const hash = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');
const frame = (x = 0, y = 0, z = 0): AssemblyPlacement => ({ position: [x, y, z], rotation: [0, 0, 0, 1] });
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-5, `${actual} != ${expected}`);
const versionPath = (id: string) => join(dataDir, 'versions', id, 'model.FCStd');
const backgrounds: unknown[] = [];
const launch = async (options: LaunchOptions) => {
  assert.notEqual(options.mode, 'manual', 'this regression must never open a visible editor');
  const bridge = await launchBridge(options);
  try {
    const status = await bridge.call<{ executionMode: string; qtPlatform: string; mainWindowVisible: boolean }>('hello');
    assert.equal(status.executionMode, 'task'); assert.equal(status.qtPlatform, 'offscreen'); assert.equal(status.mainWindowVisible, false);
    backgrounds.push(status);
    return bridge;
  } catch (error) { await bridge.close(); throw error; }
};
const options = { executable, bridgeDir: resolve('python'), manualPollMs: 0, launch };
let service = new FreeCadService({ ...options, dataDir });
const sessionId = 'stage6-assembly';
const report: Record<string, unknown> = { observedAt: new Date().toISOString(), root, dataDir, executable,
  platform: process.platform, architecture: process.arch, backgrounds, manualEditorRequested: false,
  scope: 'Native Assembly, source snapshots, repeated instances, joints, saved reopen, versioned selection edit and independent FCStd reimport; not Desktop or LLM acceptance' };
const ref = (version: ModelVersion, instanceId: string): GeometryReference => {
  const instance = version.inspection.assembly!.instances.find(item => item.instanceId === instanceId)!;
  assert.ok(instance);
  return { modelId: version.modelId, versionId: version.versionId, objectId: instance.objectId,
    instancePath: instance.instancePath, elementType: 'object', elementKey: instance.objectId };
};
const check = (version: ModelVersion, count: number) => {
  assert.equal(version.inspection.kind, 'assembly');
  const assembly = version.inspection.assembly!;
  assert.equal(assembly.selfContained, true); assert.equal(assembly.solver.status, 'solved'); assert.equal(assembly.solver.code, 0);
  assert.equal(assembly.instances.length, count); assert.equal(new Set(assembly.instances.map(item => item.instancePath)).size, count);
  assert.ok(assembly.joints.length > 0 && assembly.joints.every(joint => joint.residual.passed));
  assert.ok(version.inspection.checks.every(item => item.passed));
};
try {
  console.log('Create two editable source parts and three distinct assembly instances');
  const source = await service.createBracket({ sessionId, title: '装配源支架', presentationTurn: 0 });
  const smaller = await service.createBracket({ sessionId, title: '连接支架', width: 24, depth: 20, height: 18, thickness: 3, holeDiameter: 4 });
  const sourceHash = await hash(versionPath(source.versionId));
  const smallerHash = await hash(versionPath(smaller.versionId));
  const parts = [
    { versionId: source.versionId, objectId: source.inspection.objectId, instanceId: 'base', label: '固定支架' },
    { versionId: source.versionId, objectId: source.inspection.objectId, instanceId: 'repeat', label: '重复支架', placement: frame(130, 20, 10) },
    { versionId: smaller.versionId, objectId: smaller.inspection.objectId, instanceId: 'connector', label: '连接支架', placement: frame(20, 150, 50) },
  ];
  const joints = [
    { jointId: 'fixed_repeat', type: 'fixed' as const, endpointA: { instanceId: 'base' }, endpointB: { instanceId: 'repeat' }, offsetA: frame(60), offsetB: frame() },
    { jointId: 'fixed_connector', type: 'fixed' as const, endpointA: { instanceId: 'base' }, endpointB: { instanceId: 'connector' }, offsetA: frame(0, 60), offsetB: frame() },
  ];
  await assert.rejects(service.createAssembly({ sessionId: 'foreign-session', parts, joints }), /session|found|access|owner/i);
  const assembly = await service.createAssembly({ sessionId, parts, joints, groundedInstanceId: 'base', title: '三实例原生装配', presentationTurn: 1 });
  check(assembly, 3);
  near(assembly.inspection.geometry.volume, source.inspection.geometry.volume * 2 + smaller.inspection.geometry.volume);
  const preview = await service.getPreview(sessionId, assembly.versionId);
  assert.equal(preview.meshes.length, 3);
  const first = preview.meshes.find(mesh => mesh.instancePath === 'Assembly/base')!;
  const repeat = preview.meshes.find(mesh => mesh.instancePath === 'Assembly/repeat')!;
  assert.ok(first && repeat); assert.equal(first.objectId, repeat.objectId); assert.notDeepEqual(first.positions, repeat.positions);
  const assemblyHash = await hash(versionPath(assembly.versionId));
  const previewHash = await hash(join(dataDir, 'versions', assembly.versionId, 'preview.json'));
  report.original = assembly;
  report.previewPath = join(root, 'archived', 'versions', assembly.versionId, 'preview.json');

  console.log('Edit a joint using an exact repeated-instance reference; preserve the historical assembly');
  const selection = ref(assembly, 'repeat');
  await assert.rejects(service.editAssembly({ sessionId, versionId: assembly.versionId, jointId: 'fixed_repeat', offsetB: frame(0, 10), selection: { ...selection, instancePath: undefined } }));
  await assert.rejects(service.editAssembly({ sessionId, versionId: assembly.versionId, jointId: 'fixed_repeat', offsetB: frame(0, 10), selection: ref(assembly, 'connector') }));
  const edited = await service.editAssembly({ sessionId, versionId: assembly.versionId, jointId: 'fixed_repeat', offsetB: frame(0, 10), selection, presentationTurn: 2 });
  check(edited, 3); assert.equal(edited.parentVersionId, assembly.versionId);
  const oldInstances = assembly.inspection.assembly!.instances;
  const newInstances = edited.inspection.assembly!.instances;
  for (const id of ['base', 'connector']) {
    const oldPlacement = oldInstances.find(item => item.instanceId === id)!.placement;
    const newPlacement = newInstances.find(item => item.instanceId === id)!.placement;
    newPlacement.position.forEach((value, axis) => near(value, oldPlacement.position[axis]));
    const sign = newPlacement.rotation.reduce((sum, value, axis) => sum + value * oldPlacement.rotation[axis], 0) < 0 ? -1 : 1;
    newPlacement.rotation.forEach((value, axis) => near(value, sign * oldPlacement.rotation[axis]));
  }
  near(newInstances.find(item => item.instanceId === 'repeat')!.placement.position[1], oldInstances.find(item => item.instanceId === 'repeat')!.placement.position[1] - 10);
  near(edited.inspection.geometry.volume, assembly.inspection.geometry.volume);
  const historical = await service.editAssembly({ sessionId, versionId: assembly.versionId, jointId: 'fixed_repeat', offsetB: frame(0, 5), selection, presentationTurn: 3 });
  check(historical, 3); assert.equal(historical.isCurrent, false);
  assert.equal((await service.getVersion(sessionId, edited.versionId)).isCurrent, true);
  assert.equal(await hash(versionPath(assembly.versionId)), assemblyHash);
  assert.equal(await hash(join(dataDir, 'versions', assembly.versionId, 'preview.json')), previewHash);
  report.edited = edited; report.historical = historical;

  console.log('Solve a native revolute joint using actual cylindrical face connectors');
  const cylinder = source.inspection.geometry.cylinderFaces[0]; assert.ok(cylinder);
  const rotatedGround: AssemblyPlacement = { position: [10, 20, 3], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] };
  const hinge = await service.createAssembly({ sessionId, title: '孔轴旋转关节', parts: [
    { ...parts[0], placement: rotatedGround }, parts[1],
  ], groundedInstanceId: 'base', joints: [
    { jointId: 'hinge', type: 'revolute', endpointA: { instanceId: 'base', elementKey: cylinder.elementKey }, endpointB: { instanceId: 'repeat', elementKey: cylinder.elementKey }, offsetA: frame(0, 0, 40) },
  ] });
  check(hinge, 2); report.revolute = hinge;
  console.log('Reject contradictory native constraints without publishing a partial assembly');
  const versionCount = (await service.listVersions(sessionId)).length;
  await assert.rejects(service.createAssembly({ sessionId, parts: parts.slice(0, 2), groundedInstanceId: 'base', joints: [
    joints[0], { ...joints[0], jointId: 'contradictory', offsetA: frame(70) },
  ] }));
  assert.equal((await service.listVersions(sessionId)).length, versionCount);
  assert.equal(await hash(versionPath(source.versionId)), sourceHash);
  assert.equal(await hash(versionPath(smaller.versionId)), smallerHash);

  const exported = await service.exportModel({ sessionId, versionId: assembly.versionId, format: 'fcstd' });
  const exportFile = await service.getExportFile(sessionId, exported.exportId);
  const independentFile = join(root, 'standalone.FCStd');
  await copyFile(exportFile.path, independentFile);
  assert.equal(await hash(independentFile), exported.sha256);
  await service.dispose();
  service = new FreeCadService({ ...options, dataDir });
  check(await service.getVersion(sessionId, assembly.versionId), 3);
  assert.equal((await service.getPreview(sessionId, assembly.versionId)).meshes.length, 3);
  await service.dispose();
  // Make every original version and job path unavailable before the independent
  // import. The exported FCStd must carry its own linked prototypes/parameters.
  await rename(dataDir, join(root, 'archived'));
  report.dataDir = join(root, 'archived');
  service = new FreeCadService({ ...options, dataDir: join(root, 'independent') });
  console.log('Import the exported assembly after removing all original paths; continue editing');
  const imported = await service.importModel({ sessionId: 'independent', path: independentFile, fileName: 'standalone.FCStd' });
  check(imported, 3);
  near(imported.inspection.geometry.volume, assembly.inspection.geometry.volume);
  const continued = await service.editAssembly({ sessionId: 'independent', versionId: imported.versionId, jointId: 'fixed_repeat', offsetB: frame(0, 12), selection: ref(imported, 'repeat') });
  check(continued, 3);
  report.imported = imported; report.continued = continued;
  report.checks = { fixedJoints: true, revoluteFaceJoint: true, repeatedInstanceIdentity: true, versionBoundReferenceEdit: true,
    nonTargetInstancesPreserved: true, sourceHashesUnchanged: true, historicalHashesUnchanged: true, historicalBranch: true,
    serviceReopen: true, standaloneReimportWithoutOriginalPaths: true, contradictoryConstraintsRejected: true, offscreenOnly: true };
  report.passed = true;
  console.log(`PASS: native assembly integration; ${root}`);
} catch (error) {
  report.passed = false; report.error = error instanceof Error ? error.stack : String(error);
  throw error;
} finally {
  await service.dispose();
  await writeFile(resolve('.test-output/stage6-integration-latest.json'), JSON.stringify(report, null, 2));
}
