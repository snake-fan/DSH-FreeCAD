import assert from 'node:assert/strict';
import test from 'node:test';
import type { GeometryReference, PreviewMesh } from '../../packages/contracts/src/index.js';
import { faceAtTriangle, nextSelection, referenceKey } from '../../packages/viewer/src/selection.js';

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
