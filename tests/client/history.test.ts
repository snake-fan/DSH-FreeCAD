import test from 'node:test';
import assert from 'node:assert/strict';
import { historyModelsForTurn } from '../../packages/client/src/history.js';
import type { PublishedModel } from '../../packages/client/src/turn-models.js';
import type { ModelVersion } from '../../packages/contracts/src/index.js';

const version = (versionId: string, values: Partial<ModelVersion> = {}): ModelVersion => ({
  modelId: 'bracket', sessionId: 'chat', versionId, parentVersionId: null,
  source: 'agent', title: 'Bracket', createdAt: '2026-12-02T08:00:00.000Z',
  isCurrent: false, ...values,
} as ModelVersion);
const tool = (model: ModelVersion, turn: number): PublishedModel => ({
  schemaVersion: 1, modelId: model.modelId, sessionId: model.sessionId,
  versionId: model.versionId, title: model.title, turn,
});
const ids = (models: ModelVersion[]) => models.map(model => model.versionId);

test('persisted turns restore manual and recovered results even when a Turn has no tool card', () => {
  const models = [
    version('manual', { source: 'manual', presentationTurn: 3 }),
    version('recovered-agent', { presentationTurn: 3 }),
    version('another-turn', { source: 'manual', presentationTurn: 4 }),
  ];
  assert.deepEqual(ids(historyModelsForTurn(3, [], models, new Set())), ['manual', 'recovered-agent']);
});

test('durable tool cards remain authoritative and never acquire a duplicate recovery card', () => {
  const original = version('v5', { presentationTurn: 1 });
  const changed = version('v8', { presentationTurn: 1 });
  const manual = version('v6', { source: 'manual', presentationTurn: 1 });
  assert.deepEqual(ids(historyModelsForTurn(1, [tool(original, 1)], [original, changed, manual, manual], new Set(['v8']))), ['v6']);
});

test('legacy saves attach to the nearest Agent parent, not an earlier creation Turn', () => {
  const original = version('v5');
  const changed = version('v8', { parentVersionId: 'v5' });
  const manual = version('v6', { source: 'manual', parentVersionId: 'v8' });
  const continued = version('v7', { source: 'manual', parentVersionId: 'v6' });
  const all = [original, changed, manual, continued];
  assert.deepEqual(historyModelsForTurn(1, [tool(original, 1)], all, new Set()), []);
  assert.deepEqual(ids(historyModelsForTurn(2, [tool(changed, 2)], all, new Set())), ['v6', 'v7']);
});

test('an explicit later Turn takes precedence over a visible legacy ancestor', () => {
  const original = version('v5');
  const saved = version('manual', { source: 'manual', parentVersionId: 'v5', presentationTurn: 7 });
  assert.deepEqual(historyModelsForTurn(1, [tool(original, 1)], [original, saved], new Set()), []);
  assert.deepEqual(ids(historyModelsForTurn(7, [], [original, saved], new Set())), ['manual']);
});

test('history branches belong to their own Agent result rather than copying into the ancestor Turn', () => {
  const original = version('v5');
  const branch = version('branch', { parentVersionId: 'v5' });
  const branchSave = version('branch-save', { source: 'manual', parentVersionId: 'branch' });
  const sameTurnOther = version('other-object', { modelId: 'housing' });
  const otherSave = version('housing-save', { source: 'manual', modelId: 'housing', parentVersionId: 'other-object' });
  const all = [branchSave, otherSave, original, branch, sameTurnOther];
  assert.deepEqual(ids(historyModelsForTurn(1, [tool(original, 1), tool(sameTurnOther, 1)], all, new Set())), ['housing-save']);
  assert.deepEqual(ids(historyModelsForTurn(4, [tool(branch, 4)], all, new Set())), ['branch-save']);
});

test('missing, cyclic and foreign ancestry never invents a historical location', () => {
  const original = version('v5');
  const models = [original,
    version('missing', { source: 'manual', parentVersionId: 'absent' }),
    version('cycle-a', { source: 'manual', parentVersionId: 'cycle-b' }),
    version('cycle-b', { source: 'manual', parentVersionId: 'cycle-a' }),
    version('other-model', { source: 'manual', modelId: 'another', parentVersionId: 'v5' }),
    version('other-session', { source: 'manual', sessionId: 'another', parentVersionId: 'v5' }),
    version('legacy-agent', { parentVersionId: 'v5' }),
  ];
  assert.deepEqual(historyModelsForTurn(1, [tool(original, 1)], models, new Set()), []);
});

test('additional history cards are deduplicated and ordered by save time then immutable ID', () => {
  const early = version('early', { source: 'manual', presentationTurn: 1, createdAt: '2026-12-02T07:59:00.000Z' });
  const a = version('a', { source: 'manual', presentationTurn: 1 });
  const b = version('b', { source: 'manual', presentationTurn: 1 });
  assert.deepEqual(ids(historyModelsForTurn(1, [], [b, early, a, b], new Set())), ['early', 'a', 'b']);
  assert.deepEqual(ids(historyModelsForTurn(1, [], [a, b, early], new Set())), ['early', 'a', 'b']);
  assert.deepEqual(historyModelsForTurn(-1, [], [a], new Set()), []);
});
