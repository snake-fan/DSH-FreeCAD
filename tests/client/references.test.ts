import assert from 'node:assert/strict';
import test from 'node:test';
import type { GeometryReference, PreviewScene } from '../../packages/contracts/src/index.js';
import { modelAddress, parseModelAddress, parseReference, referenceClipboard, selectionDiff, serializeReference } from '../../packages/client/src/references.js';
import { modelEvent, publishedModelFromMeta } from '../../packages/client/src/turn-models.js';
import { validatePreview } from '../../packages/client/src/preview.js';

const reference: GeometryReference = { modelId: 'model', versionId: 'version-5mm', objectId: 'Body', elementType: 'face', elementKey: 'Face7' };
test('native reference codec preserves the exact historical geometry identity', () => {
  assert.deepEqual(parseReference(serializeReference(reference)), reference);
  assert.match(referenceClipboard(serializeReference(reference)), /version-5mm/);
  assert.equal(parseReference('{"versionId":"latest"}'), null);
  assert.equal(parseReference('not JSON'), null);
});
test('selection diff identifies stale native references before removing a canvas highlight', () => {
  const next = { ...reference, versionId: 'version-8mm' };
  assert.deepEqual(selectionDiff([reference], [next]), { remove: [reference], add: [next] });
});
test('sidebar resource roundtrip rejects other schemes and malformed percent escapes', () => {
  const address = modelAddress('session/中文', 'version 1');
  assert.deepEqual(parseModelAddress(address), { sessionId: 'session/中文', versionId: 'version 1' });
  assert.equal(parseModelAddress('https://example.com/model'), null);
  assert.equal(parseModelAddress('dsh-resource://freecad/session/%xx/v1'), null);
});
test('only structured successful-model metadata creates preview identity', () => {
  assert.equal(publishedModelFromMeta({ path: '/some/file.FCStd' }), null);
  assert.equal(publishedModelFromMeta({ freecad: { schemaVersion: 2 } }), null);
  assert.equal(publishedModelFromMeta({ freecad: { schemaVersion: 1, sessionId: 's', modelId: 'm', versionId: 'v', title: 'Bracket' } })?.versionId, 'v');
});
test('native and PTC results bind the same immutable model to an explicit turn', () => {
  const meta = { freecad: { schemaVersion: 1, sessionId: 's', modelId: 'm', versionId: 'v', title: 'Bracket', turn: 4 } };
  assert.equal(modelEvent('tool/result', { turn: 4, message: { isError: false }, meta })?.turn, 4);
  assert.equal(modelEvent('tool/ptc-dispatch', { isError: false, meta })?.turn, 4);
  assert.equal(modelEvent('tool/ptc-dispatch', { isError: true, meta }), null);
  assert.equal(modelEvent('tool/result', { turn: 4, message: { isError: true }, meta }), null);
  assert.equal(modelEvent('tool/ptc-dispatch', { isError: false, meta: { freecad: { ...meta.freecad, turn: undefined } } }), null);
});
test('preview rejects mismatched versions and corrupt triangle indices', () => {
  const scene: PreviewScene = { schemaVersion: 1, modelId: 'm', versionId: 'v', units: 'mm', bounds: { min: [0, 0, 0], max: [1, 1, 1] }, meshes: [{ objectId: 'Body', label: 'Body', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], faces: [{ elementKey: 'Face1', start: 0, count: 1 }], edges: [] }] };
  assert.equal(validatePreview(scene, 'v'), scene);
  assert.throws(() => validatePreview(scene, 'other'), /版本/);
  assert.throws(() => validatePreview({ ...scene, meshes: [{ ...scene.meshes[0], indices: [0, 1, 9] }] }, 'v'), /越界/);
});

test('preview and native references preserve distinct assembly occurrences and reject ambiguous identities', () => {
  const mesh = { objectId: 'Body', label: 'Repeated part', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], faces: [{ elementKey: 'Face1', start: 0, count: 1 }], edges: [] };
  const scene: PreviewScene = { schemaVersion: 1, modelId: 'm', versionId: 'v', units: 'mm', bounds: { min: [0, 0, 0], max: [1, 1, 1] }, meshes: [{ ...mesh, instancePath: 'Assembly/Left' }, { ...mesh, instancePath: 'Assembly/Right' }] };
  assert.equal(validatePreview(scene, 'v'), scene);
  const left = { ...reference, instancePath: 'Assembly/Left' };
  const right = { ...reference, instancePath: 'Assembly/Right' };
  assert.deepEqual(parseReference(serializeReference(right)), right);
  assert.deepEqual(selectionDiff([left], [left, right]), { remove: [], add: [right] });
  for (const instancePath of ['', ' ', 4, null]) {
    assert.equal(parseReference(JSON.stringify({ ...reference, instancePath })), null);
    assert.throws(() => validatePreview({ ...scene, meshes: [{ ...mesh, instancePath }] }, 'v'), /实例身份/);
  }
  assert.throws(() => validatePreview({ ...scene, meshes: [scene.meshes[0], scene.meshes[0]] }, 'v'), /重复/);
  assert.throws(() => validatePreview({ ...scene, meshes: [mesh, mesh] }, 'v'), /重复/);
});
