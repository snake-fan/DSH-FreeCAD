import assert from 'node:assert/strict';
import test from 'node:test';
import type { DraftInput, DraftSnapshot, InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client';
import { planReferenceEdit, updateComposerSelection } from '../../packages/client/src/composer-selection.js';
import { ComposerDraftBridge } from '../../packages/client/src/composer-draft.js';
import { serializeReference } from '../../packages/client/src/references.js';
import type { GeometryReference } from '../../packages/contracts/src/index.js';

const face: GeometryReference = { modelId: 'model', versionId: 'version', objectId: 'Body', elementType: 'face', elementKey: 'Face1' };
const otherFace = { ...face, elementKey: 'Face2' };
function fixture() {
  const quote = '> quoted first\n> quoted second';
  const a = '@FreeCAD[Body.Face1]', b = '@other-file';
  const text = `/goal ${quote}\nKeep 中文 ${a} and ${b}\n${a} tail`;
  const occurrences = [
    { occurrenceId: 1, source: 'freecad', ref: serializeReference(face), label: 'Body.Face1', offset: text.indexOf(a), length: a.length, clipboardText: a },
    { occurrenceId: 2, source: 'file', ref: '/tmp/file', label: 'file', offset: text.indexOf(b), length: b.length, clipboardText: b },
    { occurrenceId: 3, source: 'freecad', ref: serializeReference(face), label: 'Body.Face1', offset: text.lastIndexOf(a), length: a.length, clipboardText: a },
  ];
  const input: InputState = { draft: text, draftRev: 8, phase: 'claimed', claim: { name: 'goal', token: '/goal ' }, attachmentIds: ['attachment-id' as never], occurrences, queue: [] };
  const draft: DraftSnapshot = { text, command: { token: '/goal ' }, references: occurrences, quotes: [{ offset: 6, length: quote.length, text: 'quoted first\nquoted second' }] };
  return { input, draft, quote, a, b };
}
test('deletion translates quoted multiline text, command and other sources to exact detect spans', () => {
  const { input, draft } = fixture();
  const compressed = '\uFFFC \uFFFC\nKeep 中文 \uFFFC and \uFFFC\n\uFFFC tail';
  const plan = planReferenceEdit(input, draft, []);
  assert.deepEqual(plan.additions, []);
  assert.deepEqual(plan.removals, [
    { occurrenceId: 3, start: compressed.lastIndexOf('\uFFFC'), end: compressed.lastIndexOf('\uFFFC') + 1 },
    { occurrenceId: 1, start: compressed.indexOf('\uFFFC', compressed.indexOf('Keep')), end: compressed.indexOf('\uFFFC', compressed.indexOf('Keep')) + 1 },
  ]);
  assert.deepEqual(input.attachmentIds, ['attachment-id']);
  assert.equal(input.occurrences.length, 3, 'planning is pure');
});
test('adding an already present face preserves duplicate occurrences; removing it deletes every occurrence', () => {
  const { input, draft } = fixture();
  assert.deepEqual(planReferenceEdit(input, draft, [face, face, otherFace]), { removals: [], additions: [otherFace] });
  assert.equal(planReferenceEdit(input, draft, []).removals.length, 2);
});
test('D2 starts a new version selection by replacing old references without remapping their geometry', () => {
  const { input, draft } = fixture();
  const nextVersion = { ...otherFace, versionId: 'next-version' };
  const plan = planReferenceEdit(input, draft, [nextVersion]);
  assert.deepEqual(plan.removals.map(item => item.occurrenceId), [3, 1]);
  assert.deepEqual(plan.additions, [nextVersion]);
  assert.equal(JSON.parse(input.occurrences[0].ref).versionId, 'version');
  assert.equal(JSON.parse(input.occurrences[0].ref).elementKey, 'Face1');
});
test('invalid semantic snapshot, missing command or overlapping quote refuses editing', () => {
  const { input, draft } = fixture();
  for (const bad of [
    { ...draft, text: `${draft.text}edit` },
    { ...draft, references: draft.references.slice(1) },
    { ...draft, command: undefined },
    { ...draft, quotes: [{ offset: 0, length: 10, text: 'bad' }] },
    { ...draft, quotes: [{ offset: 6, length: 9999, text: 'bad' }] },
  ]) assert.throws(() => planReferenceEdit(input, bad, []), /变化/);
});
test('unrecognized references owned by FreeCAD are preserved instead of deleting opaque host content', () => {
  const { input, draft } = fixture();
  const occurrences = input.occurrences.map(item => item.occurrenceId === 1 ? { ...item, ref: 'future-schema' } : item);
  assert.deepEqual(planReferenceEdit({ ...input, occurrences }, { ...draft, references: occurrences }, []).removals.map(item => item.occurrenceId), [3]);
});
test('stale revision and frozen submission refuse before any editor mutation', async () => {
  const { input, draft } = fixture();
  let edits = 0;
  const actions = { insertText: () => { edits++; return true; } } as unknown as InputActions;
  for (const state of [{ ...input, draftRev: 9 }, { ...input, phase: 'sending' as const }]) {
    const result = await updateComposerSelection({ readInput: () => state, readDraft: async () => draft, insert: () => { edits++; return true; } }, [], 8, actions);
    assert.equal(result.ok, false);
  }
  assert.equal(edits, 0);
});
test('typing while waiting for the semantic snapshot causes a clean CAS refusal', async () => {
  const { input, draft } = fixture();
  let current = input, edits = 0;
  const result = await updateComposerSelection({
    readInput: () => current,
    readDraft: async () => { current = { ...input, draft: `${input.draft} new`, draftRev: 9 }; return draft; },
    insert: () => { edits++; return true; },
  }, [], 8, { insertText: () => { edits++; return true; } } as unknown as InputActions);
  assert.equal(result.ok, false);
  assert.equal(edits, 0);
});
test('the semantic bridge waits for the render requested after persistence, ignoring earlier commits', async () => {
  const { draft } = fixture();
  const bridge = new ComposerDraftBridge();
  let requested = 0, persisted = 0, settled = false;
  const dispose = bridge.bind('one', ticket => { requested = ticket; });
  const promise = bridge.read('one', { persistDraft: () => { persisted++; } } as InputActions).then(value => { settled = true; return value; });
  bridge.publish('one', 'stale render', requested - 1);
  await Promise.resolve();
  assert.equal(settled, false);
  bridge.publish('one', draft, requested);
  assert.equal(await promise, draft);
  assert.equal(persisted, 1);
  dispose();
});
test('unmounting or switching sessions invalidates an outstanding snapshot read', async () => {
  const bridge = new ComposerDraftBridge();
  const dispose = bridge.bind('old', () => {});
  const pending = bridge.read('old', { persistDraft() {} } as InputActions);
  dispose();
  await assert.rejects(pending, /未就绪/);
  await assert.rejects(bridge.read('new', { persistDraft() {} } as InputActions), /未就绪/);
});
