import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FreeCadService } from '../../packages/core/src/index.js';
import type { Bridge, LaunchOptions } from '../../packages/core/src/bridge.js';
import type { AssemblyJoint, AssemblyPlacement, CreateAssemblyInput, GeometryReference, ModelInspection, ModelVersion, PreviewScene } from '../../packages/contracts/src/index.js';

const placement = (x = 0): AssemblyPlacement => ({ position: [x, 0, 0], rotation: [0, 0, 0, 1] });
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sourceReport = (): ModelInspection => ({ kind: 'document', documentName: 'Part', label: 'Part', objectId: 'Part', parameters: null,
  objects: [{ objectId: 'Part', label: 'Part', kind: 'shape', volume: 1000, bounds: { min: [0, 0, 0], max: [10, 10, 10] } }],
  geometry: { valid: true, solidCount: 1, volume: 1000, bounds: { min: [0, 0, 0], max: [10, 10, 10] }, holeDiameter: null, cylinderFaces: [] },
  checks: [{ name: 'geometry', passed: true }] });

/** Synthetic solver results exercise host ownership and publication. Native
 * constraint solving is covered separately by stage6-integration.ts. */
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-freecad-assembly-'));
  let launches = 0;
  let corruption: 'solver' | 'instance' | 'joint' | 'preview' | 'residual' | 'provenance' | 'grounded' | undefined;
  let partsReceived: Record<string, unknown>[] = [];
  const launch = async (_options: LaunchOptions): Promise<Bridge> => {
    launches++;
    let report = sourceReport();
    return { close: async () => {}, call: async <T>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
      let result: unknown;
      if (method === 'import_model') report = sourceReport();
      else if (method === 'create_assembly') {
        partsReceived = args.parts as Record<string, unknown>[];
        for (const part of partsReceived) assert.equal(hash(await readFile(String(part.path))), part.sourceSha256, 'CAD receives the verified source snapshot');
        const instances = partsReceived.map((part, i) => ({ ...part, objectId: String(part.objectId), instancePath: String(part.instancePath), linkObjectId: `Link${i + 1}` }));
        report = { ...sourceReport(), kind: 'assembly', objectId: 'Assembly',
          objects: instances.map(instance => ({ ...sourceReport().objects![0], objectId: String(instance.objectId), instancePath: String(instance.instancePath) })),
          assembly: { objectId: 'Assembly', groundedInstanceId: String(args.groundedInstanceId), selfContained: true,
            solver: { status: 'solved', code: 0, engine: 'Fixture native solver' },
            instances: instances as unknown as NonNullable<ModelInspection['assembly']>['instances'],
            joints: (args.joints as AssemblyJoint[]).map(joint => ({ ...joint, residual: { position: 0, axis: 0, rotation: 0, passed: true } })) } };
      } else if (method === 'edit_assembly') {
        const joint = report.assembly!.joints.find(joint => joint.jointId === args.jointId)!;
        joint.offsetB = args.offsetB as AssemblyPlacement;
      } else if (method === 'save') await writeFile(String(args.path), JSON.stringify(report));
      else if (method === 'open_document') {
        report = JSON.parse(await readFile(String(args.path), 'utf8'));
        if (report.assembly && corruption) {
          if (corruption === 'solver') report.assembly.solver.code = -1;
          if (corruption === 'instance') { report.assembly.instances.pop(); report.objects!.pop(); }
          if (corruption === 'joint') report.assembly.joints[0].offsetB = placement(99);
          if (corruption === 'residual') report.assembly.joints[0].residual.rotation = 0.1;
          if (corruption === 'provenance') report.assembly.instances[0].sourceSha256 = 'a'.repeat(64);
          if (corruption === 'grounded') report.assembly.instances[0].placement = placement(100);
        }
      } else if (method === 'inspect') result = report;
      else if (method === 'preview') {
        const objects = corruption === 'preview' && report.assembly ? report.objects!.slice(0, -1) : report.objects!;
        result = { schemaVersion: 1, modelId: args.modelId, versionId: args.versionId, units: 'mm', bounds: report.geometry.bounds,
          meshes: objects.map(object => ({ objectId: object.objectId, label: object.label, ...(object.instancePath ? { instancePath: object.instancePath } : {}),
            geometryKind: 'shape', positions: [0, 0, 0, 10, 0, 0, 0, 10, 0], indices: [0, 1, 2],
            faces: [{ elementKey: 'Face1', start: 0, count: 1 }], edges: [{ elementKey: 'Edge1', points: [[0, 0, 0], [10, 0, 0]] }] })) };
      }
      return result as T;
    } };
  };
  const dataDir = join(directory, 'data');
  const service = new FreeCadService({ dataDir, launch, manualPollMs: 0 });
  t.after(async () => { await service.dispose(); await rm(directory, { recursive: true, force: true }); });
  const sourceFile = join(directory, 'source.brep');
  await writeFile(sourceFile, 'SOURCE FIXTURE');
  const source = await service.importModel({ sessionId: 'chat', path: sourceFile });
  const foreign = await service.importModel({ sessionId: 'other', path: sourceFile });
  const input = (): CreateAssemblyInput => ({ sessionId: 'chat', title: 'Fixture assembly', presentationTurn: 4,
    parts: ['Base', 'Bolt', 'Bolt2'].map(instanceId => ({ versionId: source.versionId, objectId: 'Part', instanceId })),
    groundedInstanceId: 'Base', joints: ['Bolt', 'Bolt2'].map((instanceId, i) => ({ jointId: `Joint${i + 1}`, type: 'fixed',
      endpointA: { instanceId: 'Base' }, endpointB: { instanceId }, offsetB: placement(20 + 20 * i) })) });
  return { service, dataDir, source, foreign, input, launches: () => launches, parts: () => partsReceived,
    corrupt: (value: typeof corruption) => { corruption = value; },
    bytes: (version: ModelVersion) => readFile(join(dataDir, 'versions', version.versionId, 'model.FCStd')) };
}

function selection(version: ModelVersion, instance = 'Bolt'): GeometryReference {
  return { modelId: version.modelId, versionId: version.versionId, objectId: 'Part', instancePath: `Assembly/${instance}`, elementType: 'face', elementKey: 'Face1' };
}

test('assembly snapshots are deduplicated, instance identity persists, and joint edits preserve history and sources', async t => {
  const f = await fixture(t);
  const sourceBytes = await f.bytes(f.source);
  const original = await f.service.createAssembly(f.input());
  assert.equal(original.inspection.kind, 'assembly'); assert.equal(original.presentationTurn, 4);
  assert.equal(new Set(f.parts().map(part => part.path)).size, 1);
  assert.equal((await readdir(join(f.dataDir, 'assembly-sources'))).length, 1);
  const meshes = (await f.service.getPreview('chat', original.versionId)).meshes;
  assert.equal(new Set(meshes.map(mesh => mesh.objectId)).size, 1);
  assert.equal(new Set(meshes.map(mesh => mesh.instancePath)).size, 3);
  const originalBytes = await f.bytes(original);
  const current = await f.service.editAssembly({ sessionId: 'chat', versionId: original.versionId, jointId: 'Joint1', offsetB: placement(25), selection: selection(original), presentationTurn: 5 });
  assert.equal(current.parentVersionId, original.versionId); assert.equal(current.isCurrent, true);
  assert.equal(current.inspection.assembly!.joints[0].offsetB!.position[0], 25);
  const branch = await f.service.editAssembly({ sessionId: 'chat', versionId: original.versionId, jointId: 'Joint1', offsetB: placement(30), selection: selection(original) });
  assert.equal(branch.isCurrent, false); assert.equal((await f.service.getVersion('chat', current.versionId)).isCurrent, true);
  assert.deepEqual(await f.bytes(original), originalBytes); assert.deepEqual(await f.bytes(f.source), sourceBytes);
});

test('cross-session sources, bad endpoints and ambiguous duplicate instance ids are rejected before CAD launch', async t => {
  const f = await fixture(t); const before = f.launches();
  const foreign = f.input(); foreign.parts[1].versionId = f.foreign.versionId;
  await assert.rejects(f.service.createAssembly(foreign), /not found in this session/);
  const duplicate = f.input(); duplicate.parts[1].instanceId = 'Base';
  await assert.rejects(f.service.createAssembly(duplicate), /unique/);
  const missing = f.input(); missing.joints[0].endpointB.elementKey = 'Face99';
  await assert.rejects(f.service.createAssembly(missing), /does not exist/);
  const wrong = f.input(); wrong.parts[0].objectId = 'Wrong';
  await assert.rejects(f.service.createAssembly(wrong), /exact CAD shape/);
  const disconnected = f.input(); disconnected.joints.pop();
  await assert.rejects(f.service.createAssembly(disconnected), /connected/);
  assert.equal(f.launches(), before);
});

test('assembly editing rejects missing, foreign, historical and wrong-instance references before dispatch', async t => {
  const f = await fixture(t); const version = await f.service.createAssembly(f.input()); const before = f.launches();
  const refs = [ { ...selection(version), instancePath: undefined }, { ...selection(version), versionId: f.source.versionId },
    { ...selection(version), modelId: 'forged' }, selection(version, 'Bolt2'), { ...selection(version), elementKey: 'Face99' },
    { ...selection(version), objectId: 'Other' } ];
  for (const ref of refs) await assert.rejects(f.service.editAssembly({ sessionId: 'chat', versionId: version.versionId, jointId: 'Joint1', offsetB: placement(10), selection: ref }));
  await assert.rejects(f.service.editAssembly({ sessionId: 'other', versionId: version.versionId, jointId: 'Joint1', offsetB: placement(), selection: selection(version) }), /not found/);
  await assert.rejects(f.service.editModel({ sessionId: 'chat', versionId: version.versionId, operation: { kind: 'translate', objectId: 'Part', vector: [1, 0, 0] } }), /bypass/);
  assert.equal(f.launches(), before);
});

test('saved solver or residual errors, changed provenance/grounding, lost constraints, and incomplete instance previews cannot publish', async t => {
  const f = await fixture(t);
  for (const corruption of ['solver', 'instance', 'joint', 'preview', 'residual', 'provenance', 'grounded'] as const) {
    f.corrupt(corruption);
    await assert.rejects(f.service.createAssembly(f.input()));
    assert.equal((await f.service.listVersions('chat')).length, 1);
  }
  assert.ok((await f.service.listJobs('chat')).filter(job => job.operation === 'create-assembly').every(job => job.state === 'failed'));
});
