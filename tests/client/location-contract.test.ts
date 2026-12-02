import assert from 'node:assert/strict';
import test from 'node:test';
import { modelTurnDefinition, type PublishedModel } from '../../packages/client/src/turn-models.js';

// The packaged conversation runtime is a browser module, not a Node ESM export.
// This regression checks its public Location ownership rule directly; the real
// browser assembler is exercised by tests/dsh-plugin/web-smoke.mjs.
test('model turn data obeys the DSH definition-owned Location key contract', () => {
  const model: PublishedModel = {
    schemaVersion: 1, sessionId: 's', modelId: 'm', versionId: 'v5', title: 'Bracket', turn: 1,
  };
  const context: Parameters<NonNullable<typeof modelTurnDefinition.buildLocationData>>[0] = {
    key: 'freecad:1', kind: modelTurnDefinition.kind, id: '1', matches: [], start: undefined,
    current: new Map(), state: { turn: 1, models: [model] },
  };
  const publication = modelTurnDefinition.buildLocationData!(context, 'turn', null);
  assert.ok(publication);
  // This equality is enforced by the real DSH assembler and caused the prior failure.
  assert.equal(publication.key, modelTurnDefinition.kind);
  assert.equal(publication.kind, 'turn');
  assert.equal(publication.turn, 1);
  assert.equal(publication.key, 'freecad', 'the chat slot reads this owned data key');
  if (publication.key === 'freecad') assert.equal(publication.value.models[0].versionId, 'v5');
  assert.equal(modelTurnDefinition.buildLocationData!(context, 'turn', publication), publication);
  assert.equal(modelTurnDefinition.buildLocationData!(context, 'step', null), null);
});
