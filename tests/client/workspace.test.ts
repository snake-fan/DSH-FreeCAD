import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceState } from '../../packages/client/src/workspace.js';
import type { ModelVersion } from '../../packages/contracts/src/index.js';

const version = (versionId: string, source: 'agent' | 'manual' = 'agent') => ({ versionId, modelId: 'm', sessionId: 's', source, isCurrent: true, publication: 'current', title: 'Bracket', createdAt: '2026-12-02' } as ModelVersion);

test('workspace replay deduplicates versions and retains transcript ownership across refresh', async () => {
  const versions = [version('v5'), version('v8', 'manual'), version('v8', 'manual')];
  const state = new WorkspaceState('s', async (endpoint) => endpoint === 'freecad/list' ? versions : []);
  await state.refresh();
  assert.equal(state.getSnapshot().versions.length, 2);
  state.markRepresented(['v5']);
  await state.refresh();
  assert.deepEqual(state.getSnapshot().versions.filter((v) => !state.getSnapshot().representedVersions.has(v.versionId)).map((v) => v.versionId), ['v8']);
  state.dispose();
});

test('a foreign-session response never replaces the last validated workspace snapshot', async () => {
  let foreign = false;
  const state = new WorkspaceState('s', async (endpoint) => endpoint === 'freecad/list' ? [{ ...version('v5'), sessionId: foreign ? 'other' : 's' }] : []);
  await state.refresh();
  foreign = true;
  await state.refresh();
  assert.match(state.getSnapshot().error!, /当前会话/);
  assert.equal(state.getSnapshot().versions[0].sessionId, 's');
  state.dispose();
});

test('shared workspace coalesces reads and disposal aborts in-flight polling', async () => {
  let calls = 0;
  const signals: AbortSignal[] = [];
  const state = new WorkspaceState('s', async (_endpoint, _payload, signal) => {
    calls++; signals.push(signal!);
    await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
    return [];
  });
  const first = state.refresh();
  const second = state.refresh();
  assert.equal(first, second);
  assert.equal(calls, 2);
  state.dispose();
  assert.ok(signals.every((signal) => signal.aborted));
  await first;
  assert.deepEqual(state.getSnapshot().versions, []);
});
