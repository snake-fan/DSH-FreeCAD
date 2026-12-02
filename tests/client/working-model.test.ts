import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelVersion } from '../../packages/contracts/src/index.js';
import type { PublishedModel } from '../../packages/client/src/turn-models.js';
import { displayedVersion, parseWorkingModelAddress, workingModelAddress, workingModelsForTurn } from '../../packages/client/src/working-model.js';
import { modelAddress } from '../../packages/client/src/references.js';

const version = (versionId: string, values: Partial<ModelVersion> = {}) => ({
  versionId, sessionId: 'session', modelId: 'model', isCurrent: false, ...values,
} as ModelVersion);

test('working previews follow the saved head while history snapshots keep their original identity', () => {
  const original = version('old');
  const current = version('saved', { isCurrent: true, source: 'manual' });
  const conflict = version('conflict', { publication: 'conflict' });
  assert.equal(displayedVersion(original, [original, current, conflict]), current);
  assert.equal(displayedVersion(original, [original, current, conflict], true), original);
  assert.equal(displayedVersion(original, [original, conflict]), original);
  assert.equal(displayedVersion({ versionId: 'missing', modelId: 'model' }, [current]), current);
  assert.equal(displayedVersion({ versionId: 'missing', modelId: 'model' }, [current], true), undefined);
  assert.equal(displayedVersion(version('other', { modelId: 'other' }), [original, current]), undefined);
});

test('one response renders one card per model without changing stored historical tool identities', () => {
  const models = [version('first'), version('second'), version('other', { modelId: 'other' })] as unknown as PublishedModel[];
  assert.deepEqual(workingModelsForTurn(models).map(model => model.versionId), ['second', 'other']);
  assert.deepEqual(models.map(model => model.versionId), ['first', 'second', 'other']);
});

test('working resource addresses are stable across revisions and distinct from fixed references', () => {
  const address = workingModelAddress('会话/a', 'part/1');
  assert.deepEqual(parseWorkingModelAddress(address), { sessionId: '会话/a', modelId: 'part/1' });
  assert.equal(parseWorkingModelAddress(modelAddress('session', 'version')), null);
  assert.equal(parseWorkingModelAddress(address + '?version=old'), null);
  assert.equal(parseWorkingModelAddress('dsh-resource://freecad/session/%ZZ/model/one'), null);
});
