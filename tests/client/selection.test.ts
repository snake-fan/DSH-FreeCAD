import assert from 'node:assert/strict';
import test from 'node:test';
import type { GeometryReference, PreviewMesh, PreviewScene } from '../../packages/contracts/src/index.js';
import { faceAtTriangle, geometryReference, nextSelection, referenceKey } from '../../packages/viewer/src/selection.js';

const face: GeometryReference = { modelId: 'm1', versionId: 'v1', objectId: 'Body', elementType: 'face', elementKey: 'Face1' };
const other = { ...face, elementKey: 'Face2' };
test('selection adds, removes and clears without duplicate faces', () => {
  assert.deepEqual(nextSelection([face], other, { shiftKey: true, ctrlKey: false }), [face, other]);
  assert.deepEqual(nextSelection([face], face, { shiftKey: true, ctrlKey: false }), [face]);
  assert.deepEqual(nextSelection([face, other], face, { shiftKey: true, ctrlKey: true }), [other]);
  assert.deepEqual(nextSelection([face, other], null, { shiftKey: false, ctrlKey: false }), []);
});
test('a new version replaces the old selection even with Shift held', () => {
  const historical = { ...other, versionId: 'old' };
  assert.deepEqual(nextSelection([face], historical, { shiftKey: true, ctrlKey: false }), [historical]);
  assert.notEqual(referenceKey(face), referenceKey({ ...face, instancePath: 'assembly/second' }));
});
test('triangle mapping respects CAD face ranges and rejects out of range', () => {
  const mesh: PreviewMesh = { objectId: 'Body', label: 'Body', positions: [], indices: [], edges: [], faces: [
    { elementKey: 'Face3', start: 0, count: 4 }, { elementKey: 'Face8', start: 4, count: 12 },
  ] };
  assert.equal(faceAtTriangle(mesh, 3), 'Face3');
  assert.equal(faceAtTriangle(mesh, 4), 'Face8');
  assert.equal(faceAtTriangle(mesh, 16), undefined);
});
test('mesh references stay bound to the complete object in every selection mode', () => {
  const mesh: PreviewMesh = { objectId: 'ImportedMesh', label: 'Imported mesh', geometryKind: 'mesh',
    positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], faces: [], edges: [] };
  const scene: PreviewScene = { schemaVersion: 1, modelId: 'm1', versionId: 'v1', units: 'mm',
    bounds: { min: [0, 0, 0], max: [1, 1, 0] }, meshes: [mesh] };
  for (const mode of ['face', 'edge', 'object'] as const) {
    assert.deepEqual(geometryReference(scene, mesh, mode, 'Face1'), {
      modelId: 'm1', versionId: 'v1', objectId: 'ImportedMesh', elementType: 'object', elementKey: 'ImportedMesh',
    });
  }
  assert.equal(faceAtTriangle(mesh, 0), undefined);
});

test('repeated part instances keep separate face and object identities', () => {
  const left = { ...face, instancePath: 'Assembly/Left' };
  const right = { ...face, instancePath: 'Assembly/Right' };
  assert.notEqual(referenceKey(left), referenceKey(right));
  assert.deepEqual(nextSelection([left], right, { shiftKey: true, ctrlKey: false }), [left, right]);
  assert.deepEqual(nextSelection([left, right], left, { shiftKey: false, ctrlKey: true }), [right]);
  const mesh: PreviewMesh = { objectId: 'Body', label: 'Repeated body', instancePath: 'Assembly/Right', positions: [], indices: [], faces: [], edges: [] };
  const scene: PreviewScene = { schemaVersion: 1, modelId: 'm1', versionId: 'v1', units: 'mm', bounds: { min: [0, 0, 0], max: [1, 1, 1] }, meshes: [mesh] };
  assert.deepEqual(geometryReference(scene, mesh, 'object', 'Face1'), { ...right, elementType: 'object', elementKey: 'Body' });
});
