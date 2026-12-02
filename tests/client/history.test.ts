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

test('a missing tool result recovers one working model at its first durable turn', () => {
  const original = version('original', { presentationTurn: 3, createdAt: '2026-12-02T07:00:00Z' });
  const later = version('later', { presentationTurn: 4, parentVersionId: original.versionId });
  const manual = version('manual', { source: 'manual', presentationTurn: 3, parentVersionId: original.versionId });
  const conflict = version('conflict', { source: 'manual', publication: 'conflict', presentationTurn: 4 });
  const all = [manual, later, conflict, original, original];
  assert.deepEqual(ids(historyModelsForTurn(3, [], all, new Set())), ['original']);
  assert.deepEqual(historyModelsForTurn(4, [], all, new Set()), []);
});

test('manual saves and concurrent candidates never append cards beside a represented working model', () => {
  const original = version('v5', { presentationTurn: 1 });
  const changed = version('v8', { presentationTurn: 2 });
  const manual = version('v6', { source: 'manual', presentationTurn: 1 });
  const conflict = version('conflict', { publication: 'conflict', presentationTurn: 2 });
  const all = [original, changed, manual, conflict];
  assert.deepEqual(historyModelsForTurn(1, [tool(original, 1)], all, new Set()), []);
  assert.deepEqual(historyModelsForTurn(2, [], all, new Set(['v5'])), []);
  assert.deepEqual(historyModelsForTurn(1, [], all, new Set(['v8'])), []);
});

test('legacy manual branches do not create independent previews or invent a history location', () => {
  const original = version('v5');
  const models = [original,
    version('missing', { source: 'manual', parentVersionId: 'absent' }),
    version('cycle-a', { source: 'manual', parentVersionId: 'cycle-b' }),
    version('cycle-b', { source: 'manual', parentVersionId: 'cycle-a' }),
    version('manual', { source: 'manual', parentVersionId: 'v5', presentationTurn: 2 }),
  ];
  assert.deepEqual(historyModelsForTurn(1, [tool(original, 1)], models, new Set()), []);
  assert.deepEqual(historyModelsForTurn(2, [], models, new Set()), []);
});

test('recoveries retain separate model and session identities in a deterministic order', () => {
  const original = version('first', { presentationTurn: 1, createdAt: '2026-12-02T07:00:00Z' });
  const other = version('other', { modelId: 'housing', presentationTurn: 1 });
  const foreign = version('foreign', { sessionId: 'other', presentationTurn: 1 });
  assert.deepEqual(ids(historyModelsForTurn(1, [tool(original, 1)], [other, original, foreign], new Set())), ['foreign', 'other']);
  assert.deepEqual(ids(historyModelsForTurn(1, [], [other, original, foreign], new Set(['first']))), ['foreign', 'other']);
  assert.deepEqual(historyModelsForTurn(-1, [], [original], new Set()), []);
});
