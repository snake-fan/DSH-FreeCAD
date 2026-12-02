import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { FreeCadService, launchBridge } from '../packages/core/src/index.js';
import type { LaunchOptions } from '../packages/core/src/bridge.js';
import type { AssemblyPlacement, ModelVersion, PartDesignDefinition, PartFeature, PreviewScene } from '../packages/contracts/src/index.js';
import { validatePreview } from '../packages/client/src/preview.js';

// Reproducible native fixtures, not repeated meshes synthesized in JavaScript.
// This benchmark owns every process and file and always uses Qt offscreen.
const executable = process.env.DSH_FREECAD_EXECUTABLE ?? JSON.parse(await readFile(resolve('.dsh-freecad/runtime/installation.json'), 'utf8')).executable;
const root = resolve('.test-output', `preview-benchmark-${Date.now()}`), dataDir = join(root, 'data');
await mkdir(root, { recursive: true });
const sessionId = 'preview-performance';
const backgrounds: unknown[] = [], failures: string[] = [];
const launch = async (options: LaunchOptions) => {
  assert.notEqual(options.mode, 'manual');
  const bridge = await launchBridge({ ...options, mode: 'task' });
  const verify = async () => {
    const state = await bridge.call<{ executionMode: string; qtPlatform: string; mainWindowVisible: boolean }>('hello');
    assert.equal(state.executionMode, 'task'); assert.equal(state.qtPlatform, 'offscreen'); assert.equal(state.mainWindowVisible, false);
    backgrounds.push(state);
  };
  try { await verify(); } catch (error) { await bridge.close(); throw error; }
  return { ...bridge, close: async () => {
    try { await verify(); } catch (error) { failures.push(String(error)); }
    finally { await bridge.close(); }
  } };
};
const service = new FreeCadService({ dataDir, executable, bridgeDir: resolve('python'), launch, manualPollMs: 0 });
const variants: Array<{ key: string; label: string; version: ModelVersion; previewPath: string; metrics: Record<string, unknown> }> = [];
const frame = (x = 0, y = 0): AssemblyPlacement => ({ position: [x, y, 0], rotation: [0, 0, 0, 1] });
function plate(side: number): PartDesignDefinition {
  const profiles = Array.from({ length: side * side }, (_, index) => ({ kind: 'circle' as const,
    x: String(10 + 15 * (index % side)), y: String(10 + 15 * Math.floor(index / side)), diameter: 'HoleDiameter' }));
  const pockets: PartFeature[] = [];
  for (let offset = 0; offset < profiles.length; offset += 12) pockets.push({ id: `Holes${offset / 12 + 1}`, kind: 'pocket',
    z: 'Thickness', length: 'Thickness', profiles: profiles.slice(offset, offset + 12) });
  return { parameters: [{ name: 'Width', value: 20 + 15 * (side - 1) }, { name: 'Depth', value: 20 + 15 * (side - 1) },
    { name: 'Thickness', value: 5 }, { name: 'HoleDiameter', value: 6 }], bodies: [{ id: 'Plate', features: [
      { id: 'PlatePad', kind: 'pad', z: '0', length: 'Thickness', profiles: [{ kind: 'rectangle', x: '0', y: '0', width: 'Width', height: 'Depth' }] }, ...pockets,
    ] }] };
}
const samples = (values: number[]) => ({ samplesMs: values, medianMs: [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)], maxMs: Math.max(...values) });
async function record(key: string, label: string, create: () => Promise<ModelVersion>) {
  const start = performance.now(), version = await create(), generationMs = performance.now() - start;
  assert.ok(version.inspection.geometry.valid && version.inspection.checks.every(check => check.passed));
  const previewPath = join(dataDir, 'versions', version.versionId, 'preview.json');
  const reads: number[] = [], parses: number[] = [], validations: number[] = [];
  let bytes = Buffer.alloc(0), scene!: PreviewScene;
  for (let repeat = 0; repeat < 5; repeat++) {
    const readStart = performance.now(); bytes = await readFile(previewPath); reads.push(performance.now() - readStart);
    const parseStart = performance.now(); const value = JSON.parse(bytes.toString('utf8')); parses.push(performance.now() - parseStart);
    const validationStart = performance.now(); scene = validatePreview(value, version.versionId); validations.push(performance.now() - validationStart);
  }
  const metrics = { nativeCreateSaveReopenPublishMs: generationMs, previewBytes: bytes.byteLength,
    previewSha256: createHash('sha256').update(bytes).digest('hex'), meshes: scene.meshes.length,
    vertices: scene.meshes.reduce((sum, mesh) => sum + mesh.positions.length / 3, 0),
    triangles: scene.meshes.reduce((sum, mesh) => sum + mesh.indices.length / 3, 0),
    faces: scene.meshes.reduce((sum, mesh) => sum + mesh.faces.length, 0),
    edges: scene.meshes.reduce((sum, mesh) => sum + mesh.edges.length, 0),
    // Pure accounting of the previous renderer, not a measured heap/GPU size:
    // one shared position buffer plus a full-object normal buffer per face.
    previousRendererAttributeBytes: scene.meshes.reduce((sum, mesh) => sum + mesh.positions.length * 4 * (mesh.faces.length + 1)
      + mesh.faces.reduce((total, face) => total + face.count * 3 * (mesh.indices.slice(face.start * 3, (face.start + face.count) * 3).some(index => index > 65535) ? 4 : 2), 0)
      + mesh.edges.reduce((total, edge) => total + edge.points.length * 3 * 4, 0), 0),
    fileRead: samples(reads), jsonParse: samples(parses), validate: samples(validations) };
  variants.push({ key, label, version, previewPath, metrics });
  console.log(`${key}: ${metrics.meshes} meshes, ${metrics.triangles} triangles, ${metrics.previewBytes} JSON bytes; native ${Math.round(generationMs)} ms`);
  return version;
}
let passed = false;
try {
  await record('small', '4 孔参数底板', () => service.createPart({ sessionId, title: '4 孔基准底板', design: plate(2) }));
  const medium = await record('medium', '36 孔参数底板', () => service.createPart({ sessionId, title: '36 孔基准底板', design: plate(6) }));
  assert.equal(medium.inspection.geometry.cylinderFaces.length, 36);
  const count = 16;
  const parts = Array.from({ length: count }, (_, index) => ({ versionId: medium.versionId, objectId: medium.inspection.objectId,
    instanceId: `Plate${index + 1}`, placement: frame(110 * (index % 4), 110 * Math.floor(index / 4)) }));
  const assembly = await record('large', '16 实例原生装配 / 576 孔', () => service.createAssembly({ sessionId, title: '16 实例性能基准装配',
    parts, groundedInstanceId: 'Plate1', joints: parts.slice(1).map(part => ({ jointId: `Fix${part.instanceId}`, type: 'fixed',
      endpointA: { instanceId: 'Plate1' }, endpointB: { instanceId: part.instanceId }, offsetA: part.placement, offsetB: frame() })) }));
  assert.equal(assembly.inspection.assembly?.instances.length, count);
  assert.equal(assembly.inspection.geometry.solidCount, count);
  passed = true;
} finally {
  await service.dispose();
  const report = { schemaVersion: 1, observedAt: new Date().toISOString(), passed: passed && !failures.length, root, dataDir,
    machine: { platform: platform(), architecture: arch(), osRelease: release(), cpu: cpus()[0]?.model, logicalCpus: cpus().length,
      physicalMemoryBytes: totalmem(), node: process.version },
    scope: 'Native FreeCAD geometry in isolated offscreen processes; timings include startup/checks/publication. File reads may use OS cache. No human Desktop or universal performance guarantee.',
    variants, backgrounds, failures };
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2));
  if (report.passed) await writeFile(resolve('.test-output/preview-benchmark-latest.json'), JSON.stringify(report, null, 2));
}
assert.deepEqual(failures, []);
console.log(`PASS: native preview performance fixtures; ${root}`);
