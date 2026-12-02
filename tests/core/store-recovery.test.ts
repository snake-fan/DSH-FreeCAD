import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { VersionStore, type EditorRecord, type StoredVersion } from '../../packages/core/src/store.js';

function version(id: string, parent: string | null = null, source: StoredVersion['source'] = 'agent'): StoredVersion {
  return {
    modelId: 'model', versionId: id, sessionId: 'chat', parentVersionId: parent,
    title: 'Test bracket', createdAt: new Date().toISOString(), source,
    modelPath: `/fixture/${id}.FCStd`, previewPath: `/fixture/${id}.json`, modelSha256: id,
    inspection: {
      documentName: 'Bracket', label: 'Bracket', objectId: 'MountingHole',
      parameters: { width: 40, depth: 30, height: 30, thickness: 4, holeDiameter: 5 },
      geometry: { valid: true, solidCount: 1, volume: 8881.46, bounds: { min: [0, 0, 0], max: [40, 30, 30] }, holeDiameter: 5,
        cylinderFaces: [{ elementKey: 'Face6', radius: 2.5, center: [20, 17, 4], axis: [0, 0, 1] }] },
      checks: [{ name: 'valid-solid', passed: true }],
    },
  };
}

function editor(baseVersionId = 'v1'): EditorRecord {
  return { editId: 'editor', sessionId: 'chat', modelId: 'model', baseVersionId,
    expectedCurrentVersionId: baseVersionId, advance: true, workspace: '/fixture/editor',
    createdAt: new Date().toISOString(), state: 'open' };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-freecad-stage4-store-'));
  let store = new VersionStore(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, get store() { return store; }, reopen() { store.close(); store = new VersionStore(directory); return store; } };
}

test('legacy database migrates in place; recovery preserves completed tasks and interrupts unfinished tasks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-freecad-legacy-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const old = new DatabaseSync(join(directory, 'models.sqlite'));
  old.exec(`CREATE TABLE models (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, current_version_id TEXT);
    CREATE TABLE versions (id TEXT PRIMARY KEY, model_id TEXT NOT NULL REFERENCES models(id), payload TEXT NOT NULL);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, error TEXT);
    INSERT INTO models VALUES ('model', 'chat', 'v1');
    INSERT INTO jobs VALUES ('done', 'chat', 'completed', '2026-12-01T00:00:00Z', NULL);
    INSERT INTO jobs VALUES ('unfinished', 'chat', 'running', '2026-12-01T00:00:01Z', NULL);`);
  old.prepare('INSERT INTO versions VALUES (?, ?, ?)').run('v1', 'model', JSON.stringify(version('v1')));
  old.close();
  const store = new VersionStore(directory);
  try {
    assert.equal(store.getJob('chat', 'done').state, 'completed');
    assert.equal(store.getJob('chat', 'done').updatedAt, '2026-12-01T00:00:00Z');
    assert.equal(store.getJob('chat', 'unfinished').state, 'interrupted');
    assert.equal(store.get('chat', 'v1').modelSha256, 'v1');
    assert.equal(store.current('chat', 'model'), 'v1');
    store.startJob('new', 'chat', { operation: 'change_hole', modelId: 'model', baseVersionId: 'v1' });
    store.updateJob('new', { phase: 'repairing', attempt: 2, error: 'Validation failed' });
    assert.deepEqual(Object.fromEntries(['phase', 'attempt', 'error'].map(key => [key, store.getJob('chat', 'new')[key as keyof ReturnType<typeof store.getJob>]])),
      { phase: 'repairing', attempt: 2, error: 'Validation failed' });
  } finally { store.close(); }
});

test('publication durably commits version, completed job and replay event before return', async t => {
  const f = await fixture(t);
  f.store.startJob('create', 'chat', { operation: 'create_bracket', modelId: 'model' });
  const published = f.store.publish(version('v1'), null, true, { jobId: 'create', eventKind: 'agent' });
  assert.equal(published.isCurrent, true);
  assert.equal(f.store.get('chat', 'v1').publication, 'current');
  // No finishJob call: this is the crash window between core commit and delivering the tool response.
  const reopened = f.reopen();
  assert.equal(reopened.getJob('chat', 'create').state, 'completed');
  assert.equal(reopened.getJob('chat', 'create').versionId, 'v1');
  assert.equal(reopened.current('chat', 'model'), 'v1');
  const events = reopened.listEvents('chat');
  assert.equal(events.length, 1);
  assert.equal(events[0].eventId, 'version:v1');
  assert.equal(events[0].versionId, 'v1');
  assert.deepEqual(reopened.listEvents('chat', events[0].sequence), []);
  assert.deepEqual(reopened.listEvents('other'), []);
  reopened.finishJob('create', 'failed', 'cleanup failed after commit');
  assert.equal(reopened.getJob('chat', 'create').state, 'completed');
  assert.equal(reopened.getJob('chat', 'create').error, undefined);
});

test('a failed event insert rolls back publication, current pointer and completion atomically', async t => {
  const f = await fixture(t);
  f.store.publish(version('v1'), null, true);
  f.store.startJob('edit', 'chat', { modelId: 'model', baseVersionId: 'v1' });
  f.store.db.exec("CREATE TRIGGER fail_event BEFORE INSERT ON model_events BEGIN SELECT RAISE(ABORT, 'simulated event failure'); END");
  assert.throws(() => f.store.publish(version('v2', 'v1'), 'v1', true, { jobId: 'edit' }), /simulated event failure/);
  assert.equal(f.store.current('chat', 'model'), 'v1');
  assert.equal(f.store.list('chat').length, 1);
  assert.equal(f.store.listEvents('chat').length, 1);
  assert.equal(f.store.getJob('chat', 'edit').state, 'running');
  assert.equal(f.reopen().getJob('chat', 'edit').state, 'interrupted');
});

test('only an interrupted publishing job can use the internal recovery commit', async t => {
  const f = await fixture(t);
  f.store.publish(version('v1'), null, true);
  f.store.startJob('ready', 'chat', { modelId: 'model', baseVersionId: 'v1', phase: 'publishing' });
  f.store.startJob('still-checking', 'chat', { modelId: 'model', baseVersionId: 'v1', phase: 'checking' });
  f.store.startJob('cancelled', 'chat', { modelId: 'model', baseVersionId: 'v1', phase: 'publishing' });
  f.store.finishJob('cancelled', 'cancelled');
  f.reopen();
  assert.equal(f.store.getJob('chat', 'ready').phase, 'publishing');
  assert.throws(() => f.store.publish(version('without-recovery', 'v1'), 'v1', true, { jobId: 'ready' }), /finished job/);
  assert.throws(() => f.store.publish(version('unchecked', 'v1'), 'v1', true, { jobId: 'still-checking', recovery: true }), /finished job/);
  assert.throws(() => f.store.publish(version('after-cancel', 'v1'), 'v1', true, { jobId: 'cancelled', recovery: true }), /finished job/);
  const restored = f.store.publish(version('restored', 'v1'), 'v1', true, { jobId: 'ready', recovery: true });
  assert.equal(restored.isCurrent, true);
  assert.equal(f.store.getJob('chat', 'ready').state, 'completed');
  assert.equal(f.store.getJob('chat', 'ready').versionId, 'restored');
  assert.equal(f.store.listEvents('chat').length, 2);
});

test('concurrent edits preserve both results and require a fresh explicit choice of current version', async t => {
  const f = await fixture(t);
  f.store.publish(version('v1'), null, true);
  f.store.publish(version('manual6', 'v1', 'manual'), 'v1', true);
  const agent = f.store.publish(version('agent8', 'v1'), 'v1', true);
  const branch = f.store.publish(version('history7', 'v1'), 'v1', false);
  assert.equal(f.store.get('chat', agent.versionId).publication, 'conflict');
  assert.equal(f.store.publicVersion(f.store.get('chat', agent.versionId)).conflictResolved, false);
  assert.equal(f.store.get('chat', branch.versionId).publication, 'branch');
  assert.equal(f.store.current('chat', 'model'), 'manual6');
  assert.throws(() => f.store.selectCurrent('chat', 'agent8', 'v1'), /Current version changed/);
  assert.equal(f.store.current('chat', 'model'), 'manual6');
  const chosen = f.store.selectCurrent('chat', 'agent8', 'manual6');
  assert.equal(chosen.isCurrent, true);
  assert.equal(chosen.conflictResolved, true);
  assert.equal(f.store.get('chat', 'agent8').publication, 'conflict', 'publication outcome remains historical');
  assert.equal(f.store.publicVersion(f.store.get('chat', 'manual6')).isCurrent, false);
  const events = f.store.listEvents('chat');
  assert.equal(events.length, 5);
  assert.equal(events[4].kind, 'current');
  assert.equal(events[4].versionId, 'agent8');
  f.store.selectCurrent('chat', 'agent8', 'agent8');
  assert.equal(f.store.listEvents('chat').length, 5, 'selecting current version again creates no duplicate event');
  assert.equal(f.reopen().current('chat', 'model'), 'agent8');
});

test('choosing another version or explicitly keeping current resolves previous conflicts only', async t => {
  const f = await fixture(t);
  f.store.publish(version('v1'), null, true);
  f.store.publish(version('manual6', 'v1', 'manual'), 'v1', true);
  f.store.publish(version('agent8', 'v1'), 'v1', true);
  f.store.selectCurrent('chat', 'manual6', 'manual6');
  assert.equal(f.store.current('chat', 'model'), 'manual6');
  assert.equal(f.store.publicVersion(f.store.get('chat', 'agent8')).conflictResolved, true);
  assert.equal(f.store.get('chat', 'agent8').publication, 'conflict');
  const events = f.store.listEvents('chat');
  assert.equal(events.at(-1)?.kind, 'current');
  assert.equal(events.at(-1)?.versionId, 'manual6');
  f.store.selectCurrent('chat', 'manual6', 'manual6');
  assert.equal(f.store.listEvents('chat').length, events.length);
  f.store.publish(version('later-conflict', 'v1'), 'v1', true);
  assert.equal(f.store.publicVersion(f.store.get('chat', 'later-conflict')).conflictResolved, false);
  f.store.selectCurrent('chat', 'v1', 'manual6');
  assert.equal(f.store.publicVersion(f.store.get('chat', 'later-conflict')).conflictResolved, true);
  assert.equal(f.reopen().publicVersion(f.store.get('chat', 'agent8')).conflictResolved, true);
});

test('manual snapshot deduplication and editor lineage commit with the version and survive restart', async t => {
  const f = await fixture(t);
  f.store.publish(version('v1'), null, true);
  f.store.putEditor(editor());
  f.store.startJob('save-job', 'chat', { modelId: 'model', baseVersionId: 'v1', operation: 'manual_save' });
  f.store.publish(version('manual6', 'v1', 'manual'), 'v1', true,
    { jobId: 'save-job', eventKind: 'manual', editId: 'editor', saveId: 'save1' });
  assert.equal(f.store.getEditor('chat', 'editor').baseVersionId, 'manual6');
  assert.equal(f.store.getEditor('chat', 'editor').expectedCurrentVersionId, 'manual6');
  assert.equal(f.store.getEditor('chat', 'editor').lastSaveId, 'save1');
  assert.deepEqual(f.store.getSaveResult('editor', 'save1'), { versionId: 'manual6', error: null });
  assert.equal(f.store.findSavedVersion('editor', 'save1')?.versionId, 'manual6');
  f.reopen();
  f.store.startJob('redelivery', 'chat', { modelId: 'model', operation: 'manual_save' });
  const repeated = f.store.publish(version('never-created', 'v1', 'manual'), 'v1', true,
    { editId: 'editor', saveId: 'save1', jobId: 'redelivery' });
  assert.equal(repeated.versionId, 'manual6');
  assert.equal(f.store.getJob('chat', 'redelivery').versionId, 'manual6');
  assert.equal(f.store.getJob('chat', 'redelivery').state, 'completed');
  assert.equal(f.store.list('chat').length, 2);
  assert.equal(f.store.listEvents('chat').length, 2);
  assert.equal(f.store.getEditor('chat', 'editor').baseVersionId, 'manual6');
});

test('failed manual snapshots are recorded once, keep the base intact, and do not block later valid saves', async t => {
  const f = await fixture(t);
  f.store.publish(version('v1'), null, true);
  f.store.putEditor(editor());
  f.store.markSaveFailed('editor', 'bad-save', 'Invalid solid');
  f.store.markSaveFailed('editor', 'bad-save', 'Repeated notification');
  assert.deepEqual(f.store.getSaveResult('editor', 'bad-save'), { versionId: null, error: 'Invalid solid' });
  assert.equal(f.store.findSavedVersion('editor', 'bad-save'), null);
  assert.equal(f.store.getEditor('chat', 'editor').state, 'error');
  assert.equal(f.store.getEditor('chat', 'editor').baseVersionId, 'v1');
  assert.equal(f.store.getEditor('chat', 'editor').lastError, 'Invalid solid');
  assert.equal(f.store.listEvents('chat').length, 1);
  assert.throws(() => f.store.publish(version('bad', 'v1', 'manual'), 'v1', true,
    { editId: 'editor', saveId: 'bad-save' }), /already processed as a failure/);
  f.reopen();
  f.store.publish(version('fixed', 'v1', 'manual'), 'v1', true, { editId: 'editor', saveId: 'fixed-save' });
  assert.equal(f.store.getEditor('chat', 'editor').baseVersionId, 'fixed');
  assert.equal(f.store.getEditor('chat', 'editor').state, 'open');
  assert.equal(f.store.getEditor('chat', 'editor').lastError, undefined);
  f.store.markSaveFailed('editor', 'fixed-save', 'late failure');
  assert.equal(f.store.getEditor('chat', 'editor').state, 'open');
  assert.equal(f.store.findSavedVersion('editor', 'fixed-save')?.versionId, 'fixed');
});

test('manual publication rolls back editor lineage and save receipt if job completion cannot commit', async t => {
  const f = await fixture(t);
  f.store.publish(version('v1'), null, true);
  f.store.putEditor(editor());
  f.store.startJob('manual-job', 'chat', { modelId: 'model', baseVersionId: 'v1' });
  f.store.db.exec(`CREATE TRIGGER fail_completion BEFORE UPDATE ON jobs
    WHEN NEW.state='completed' BEGIN SELECT RAISE(ABORT, 'simulated completion failure'); END`);
  assert.throws(() => f.store.publish(version('manual6', 'v1', 'manual'), 'v1', true,
    { editId: 'editor', saveId: 'save1', jobId: 'manual-job' }), /simulated completion failure/);
  assert.equal(f.store.current('chat', 'model'), 'v1');
  assert.equal(f.store.getEditor('chat', 'editor').baseVersionId, 'v1');
  assert.equal(f.store.getEditor('chat', 'editor').lastSaveId, undefined);
  assert.equal(f.store.getSaveResult('editor', 'save1'), null);
  assert.equal(f.store.list('chat').length, 1);
  assert.equal(f.store.listEvents('chat').length, 1);
  assert.equal(f.store.getJob('chat', 'manual-job').state, 'running');
});

test('manual conflict retains its branch base without silently moving the expected current pointer', async t => {
  const f = await fixture(t);
  f.store.publish(version('v1'), null, true);
  f.store.putEditor(editor());
  f.store.publish(version('agent8', 'v1'), 'v1', true);
  f.store.publish(version('manual6', 'v1', 'manual'), 'v1', true, { editId: 'editor', saveId: 'save1' });
  assert.equal(f.store.getEditor('chat', 'editor').baseVersionId, 'manual6');
  assert.equal(f.store.getEditor('chat', 'editor').expectedCurrentVersionId, 'v1');
  assert.equal(f.store.current('chat', 'model'), 'agent8');
  assert.equal(f.store.get('chat', 'manual6').publication, 'conflict');
  assert.throws(() => f.store.publish(version('stale', 'v1', 'manual'), 'v1', true,
    { editId: 'editor', saveId: 'save2' }), /base version changed/);
  assert.equal(f.store.getSaveResult('editor', 'save2'), null);
  f.store.publish(version('manual7', 'manual6', 'manual'), 'v1', true, { editId: 'editor', saveId: 'save2' });
  assert.equal(f.store.getEditor('chat', 'editor').baseVersionId, 'manual7');
  assert.equal(f.store.current('chat', 'model'), 'agent8');
});

test('job, editor, event and selection access cannot cross session or model identity', async t => {
  const f = await fixture(t);
  f.store.publish(version('v1'), null, true);
  f.store.putEditor(editor());
  f.store.startJob('job', 'chat', { modelId: 'model', baseVersionId: 'v1' });
  assert.throws(() => f.store.getJob('other', 'job'), /not found in this session/);
  assert.deepEqual(f.store.listJobs('other'), []);
  assert.throws(() => f.store.getEditor('other', 'editor'), /not found in this session/);
  assert.throws(() => f.store.updateEditor('other', 'editor', { state: 'closed' }), /not found in this session/);
  assert.deepEqual(f.store.listEditors('other'), []);
  assert.deepEqual(f.store.listEvents('other'), []);
  assert.throws(() => f.store.selectCurrent('other', 'v1', 'v1'), /not found in this session/);
  assert.throws(() => f.store.startJob('wrong', 'other', { modelId: 'model' }), /another session/);
  assert.throws(() => f.store.putEditor({ ...editor(), editId: 'wrong', sessionId: 'other' }), /not found in this session/);
  assert.throws(() => f.store.publish({ ...version('wrong', 'v1'), sessionId: 'other' }, 'v1', true), /another session/);
  f.store.publish({ ...version('second'), modelId: 'second-model' }, null, true);
  assert.throws(() => f.store.publish(version('wrong-parent', 'second'), 'v1', true), /another model/);
  assert.throws(() => f.store.updateEditor('chat', 'editor', { expectedCurrentVersionId: 'second' }), /another model/);
  f.store.startJob('wrong-model-job', 'chat', { modelId: 'second-model' });
  assert.throws(() => f.store.publish(version('wrong-job', 'v1'), 'v1', true, { jobId: 'wrong-model-job' }), /another model/);
  assert.equal(f.store.getJob('chat', 'wrong-model-job').state, 'running');
  assert.equal(f.store.current('chat', 'model'), 'v1');
});
