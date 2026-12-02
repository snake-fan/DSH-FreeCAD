import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DrawingRecord, ModelVersion } from '../../contracts/src/index.js';

export interface StoredVersion extends Omit<ModelVersion, 'isCurrent'> {
  modelPath: string;
  previewPath: string;
  modelSha256: string;
  /** Outcome at publication time; isCurrent is always computed from the pointer. */
  publication?: 'current' | 'branch' | 'conflict';
}

export interface StoredDrawing extends DrawingRecord {
  fcstdPath: string;
  svgPath: string;
  inspectionPath: string;
}

export interface JobRecord {
  jobId: string;
  sessionId: string;
  state: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  createdAt: string;
  updatedAt: string;
  error?: string;
  modelId?: string;
  baseVersionId?: string;
  operation?: string;
  phase?: string;
  attempt: number;
  versionId?: string;
  drawingId?: string;
}

export interface EditorRecord {
  editId: string;
  sessionId: string;
  modelId: string;
  baseVersionId: string;
  expectedCurrentVersionId: string | null;
  advance: boolean;
  workspace: string;
  createdAt: string;
  state: 'opening' | 'open' | 'closed' | 'error';
  lastError?: string;
  lastSaveId?: string;
  /** Version last loaded into the live GUI; manual snapshot lineage may advance independently. */
  loadedVersionId?: string;
  revision?: number;
  dirty?: boolean;
  modelSha256?: string;
  pendingSync?: {
    commandId: string; versionId: string; expectedCurrentVersionId: string | null;
    expectedRevision: number; automatic: boolean; expiresAt: string;
  };
}

export interface ModelEvent {
  sequence: number;
  eventId: string;
  kind: 'version' | 'current';
  sessionId: string;
  modelId: string;
  versionId: string;
  createdAt: string;
}

export interface PublishContext {
  jobId?: string;
  eventKind?: 'agent' | 'manual' | 'import';
  editId?: string;
  saveId?: string;
  /** Internal replay of an intact, durably renamed publication; never a caller retry. */
  recovery?: boolean;
  /** Keep the result pending until the user-owned editor has acknowledged it. */
  forceConflict?: boolean;
  /** An older GUI snapshot can survive a later reload; retain it without moving the live editor base. */
  staleEditorSave?: boolean;
}

export interface SaveResult {
  versionId: string | null;
  error: string | null;
}

type JobDetails = Pick<JobRecord, 'modelId' | 'operation' | 'phase'> & { baseVersionId?: string | null; attempt?: number };
type EditorPatch = Partial<Pick<EditorRecord, 'baseVersionId' | 'expectedCurrentVersionId' | 'advance' | 'state' | 'lastError' | 'lastSaveId'
  | 'loadedVersionId' | 'revision' | 'dirty' | 'modelSha256' | 'pendingSync'>>;

export class VersionStore {
  readonly db: DatabaseSync;
  private readonly ownerToken = randomUUID();
  private closed = false;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, 'models.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS active_owner (
        singleton INTEGER PRIMARY KEY CHECK (singleton=1), pid INTEGER NOT NULL, token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS models (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, current_version_id TEXT
      );
      CREATE TABLE IF NOT EXISTS versions (
        id TEXT PRIMARY KEY, model_id TEXT NOT NULL REFERENCES models(id), payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, state TEXT NOT NULL,
        created_at TEXT NOT NULL, error TEXT
      );
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const owner = this.db.prepare('SELECT pid FROM active_owner WHERE singleton=1').get() as { pid: number } | undefined;
      if (owner) {
        let alive = true;
        try { process.kill(owner.pid, 0); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false; }
        if (alive) throw new Error('This FreeCAD data directory is already owned by a running service');
      }
      this.db.prepare('INSERT OR REPLACE INTO active_owner VALUES (1, ?, ?)').run(process.pid, this.ownerToken);
      this.migrate();
      const now = new Date().toISOString();
      // Publication and completed are committed together, so only genuinely unfinished jobs recover here.
      this.db.prepare("UPDATE jobs SET state='interrupted', phase=CASE WHEN phase='publishing' THEN phase ELSE 'interrupted' END, updated_at=?, error=COALESCE(error, 'Host stopped before the task committed') WHERE state='running'").run(now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK'); this.db.close(); throw error;
    }
  }

  private migrate(): void {
    const columns = new Set((this.db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(row => row.name));
    const additions = {
      updated_at: "TEXT NOT NULL DEFAULT ''", model_id: 'TEXT', base_version_id: 'TEXT', operation: 'TEXT',
      phase: 'TEXT', attempt: 'INTEGER NOT NULL DEFAULT 1', version_id: 'TEXT', drawing_id: 'TEXT',
    };
    for (const [column, definition] of Object.entries(additions)) {
      if (!columns.has(column)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${column} ${definition}`);
    }
    this.db.exec(`
      UPDATE jobs SET updated_at=created_at WHERE updated_at='';
      CREATE TABLE IF NOT EXISTS editors (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, model_id TEXT NOT NULL REFERENCES models(id), payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processed_saves (
        edit_id TEXT NOT NULL REFERENCES editors(id), save_id TEXT NOT NULL,
        version_id TEXT REFERENCES versions(id), error TEXT, PRIMARY KEY(edit_id, save_id),
        CHECK ((version_id IS NOT NULL AND error IS NULL) OR (version_id IS NULL AND error IS NOT NULL))
      );
      CREATE TABLE IF NOT EXISTS model_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL, session_id TEXT NOT NULL, model_id TEXT NOT NULL REFERENCES models(id),
        version_id TEXT NOT NULL REFERENCES versions(id), created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS model_events_session_sequence ON model_events(session_id, sequence);
      CREATE INDEX IF NOT EXISTS jobs_session ON jobs(session_id);
      CREATE INDEX IF NOT EXISTS editors_session ON editors(session_id);
      CREATE TABLE IF NOT EXISTS drawings (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, source_version_id TEXT NOT NULL REFERENCES versions(id), payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS drawings_session ON drawings(session_id);
    `);
  }

  startJob(id: string, sessionId: string, details: JobDetails = {}): void {
    if (details.baseVersionId) {
      const base = this.get(sessionId, details.baseVersionId);
      if (details.modelId && base.modelId !== details.modelId) throw new Error('Job base belongs to another model');
    }
    if (details.modelId) this.assertModelSession(sessionId, details.modelId, true);
    const attempt = details.attempt ?? 1;
    this.assertAttempt(attempt);
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO jobs (id, session_id, state, created_at, updated_at, model_id, base_version_id, operation, phase, attempt)
      VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, sessionId, now, now, details.modelId ?? null, details.baseVersionId ?? null, details.operation ?? null, details.phase ?? 'starting', attempt);
  }

  updateJob(id: string, patch: { phase?: string; attempt?: number; error?: string }): void {
    const row = this.jobById(id);
    if (row.state !== 'running') throw new Error('Cannot update a finished job');
    if (patch.attempt !== undefined) this.assertAttempt(patch.attempt);
    this.db.prepare('UPDATE jobs SET phase=?, attempt=?, error=?, updated_at=? WHERE id=?')
      .run(patch.phase ?? row.phase ?? null, patch.attempt ?? row.attempt,
        Object.hasOwn(patch, 'error') ? patch.error ?? null : row.error ?? null, new Date().toISOString(), id);
  }

  finishJob(id: string, state: 'completed' | 'failed' | 'cancelled', error?: string): void {
    const existing = this.jobById(id);
    // Once publication committed, a later cleanup/reporting failure must not turn a durable result into a failed task.
    if (existing.state === 'completed') return;
    if (existing.state !== 'running' && existing.state !== state) throw new Error('Cannot change a finished job outcome');
    this.db.prepare('UPDATE jobs SET state=?, phase=?, error=?, updated_at=? WHERE id=?')
      .run(state, state, error ?? null, new Date().toISOString(), id);
  }

  getJob(sessionId: string, jobId: string): JobRecord {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id=? AND session_id=?').get(jobId, sessionId);
    if (!row) throw new Error('Job not found in this session');
    return this.readJob(row);
  }

  listJobs(sessionId: string): JobRecord[] {
    return this.db.prepare('SELECT * FROM jobs WHERE session_id=? ORDER BY rowid DESC').all(sessionId).map(row => this.readJob(row));
  }

  private jobById(jobId: string): JobRecord {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
    if (!row) throw new Error('Job not found');
    return this.readJob(row);
  }

  private readJob(row: Record<string, unknown>): JobRecord {
    const result: JobRecord = {
      jobId: String(row.id), sessionId: String(row.session_id), state: row.state as JobRecord['state'],
      createdAt: String(row.created_at), updatedAt: String(row.updated_at), attempt: Number(row.attempt),
    };
    const fields = { error: 'error', modelId: 'model_id', baseVersionId: 'base_version_id', operation: 'operation', phase: 'phase', versionId: 'version_id', drawingId: 'drawing_id' } as const;
    for (const [field, column] of Object.entries(fields)) {
      if (row[column] !== null && row[column] !== undefined) (result as unknown as Record<string, unknown>)[field] = String(row[column]);
    }
    return result;
  }

  private assertAttempt(attempt: number): void {
    if (!Number.isSafeInteger(attempt) || attempt < 0) throw new Error('Job attempt must be a nonnegative integer');
  }

  current(sessionId: string, modelId: string): string | null {
    const row = this.db.prepare('SELECT current_version_id FROM models WHERE id=? AND session_id=?')
      .get(modelId, sessionId) as { current_version_id: string | null } | undefined;
    return row?.current_version_id ?? null;
  }

  getDrawing(sessionId: string, drawingId: string): StoredDrawing {
    const row = this.db.prepare('SELECT payload FROM drawings WHERE id=? AND session_id=?').get(drawingId, sessionId) as { payload: string } | undefined;
    if (!row) throw new Error('Drawing not found in this session');
    return JSON.parse(row.payload) as StoredDrawing;
  }

  listDrawings(sessionId: string): DrawingRecord[] {
    return this.db.prepare('SELECT payload FROM drawings WHERE session_id=? ORDER BY rowid').all(sessionId)
      .map(row => this.publicDrawing(JSON.parse(String(row.payload)) as StoredDrawing));
  }

  publicDrawing(drawing: StoredDrawing): DrawingRecord {
    const { fcstdPath: _fcstd, svgPath: _svg, inspectionPath: _inspection, ...record } = drawing;
    return record;
  }

  publishDrawing(drawing: StoredDrawing, jobId: string, recovery = false): DrawingRecord {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const source = this.get(drawing.sessionId, drawing.sourceVersionId);
      if (source.modelId !== drawing.sourceModelId || source.modelSha256 !== drawing.sourceSha256) throw new Error('Drawing source identity or checksum differs from its immutable version');
      const job = this.getJob(drawing.sessionId, jobId);
      if (job.operation !== 'create-drawing' || job.modelId !== source.modelId || job.baseVersionId !== source.versionId) throw new Error('Drawing job belongs to another source');
      const existing = this.db.prepare('SELECT payload FROM drawings WHERE id=?').get(drawing.drawingId) as { payload: string } | undefined;
      if (existing) {
        if (existing.payload !== JSON.stringify(drawing) || job.state !== 'completed' || job.drawingId !== drawing.drawingId) throw new Error('Drawing identity was already published with another result');
        this.db.exec('COMMIT'); return this.publicDrawing(drawing);
      }
      if (job.state !== 'running' && !(recovery && job.state === 'interrupted' && job.phase === 'publishing')) throw new Error('Cannot publish a finished drawing job');
      this.db.prepare('INSERT INTO drawings (id,session_id,source_version_id,payload) VALUES (?,?,?,?)')
        .run(drawing.drawingId, drawing.sessionId, drawing.sourceVersionId, JSON.stringify(drawing));
      this.db.prepare("UPDATE jobs SET state='completed',phase='completed',error=NULL,drawing_id=?,updated_at=? WHERE id=?")
        .run(drawing.drawingId, new Date().toISOString(), jobId);
      this.db.exec('COMMIT');
      return this.publicDrawing(drawing);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private assertModelSession(sessionId: string, modelId: string, allowMissing = false): void {
    const row = this.db.prepare('SELECT session_id FROM models WHERE id=?').get(modelId) as { session_id: string } | undefined;
    if (row && row.session_id !== sessionId) throw new Error('Model belongs to another session');
    if (!row && !allowMissing) throw new Error('Model not found in this session');
  }

  /** Files must be durably saved before the transaction makes this version visible. */
  publish(version: StoredVersion, expectedCurrent: string | null, advance: boolean, context: PublishContext = {}): ModelVersion {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.assertModelSession(version.sessionId, version.modelId, true);
      if (version.parentVersionId) {
        const parent = this.get(version.sessionId, version.parentVersionId);
        if (parent.modelId !== version.modelId) throw new Error('Parent version belongs to another model');
      }
      if (context.eventKind && context.eventKind !== version.source) throw new Error('Publication source does not match its context');
      if (Boolean(context.editId) !== Boolean(context.saveId)) throw new Error('Manual publication requires both editId and saveId');
      let editor: EditorRecord | undefined;
      if (context.editId && context.saveId) {
        editor = this.getEditor(version.sessionId, context.editId);
        if (editor.modelId !== version.modelId || version.source !== 'manual') throw new Error('Save does not belong to this manual model');
        const saved = this.getSaveResult(context.editId, context.saveId);
        if (saved) {
          if (!saved.versionId) throw new Error('This manual save was already processed as a failure');
          const existing = this.get(version.sessionId, saved.versionId);
          this.completePublishedJob(context.jobId, existing, context.recovery);
          this.db.exec('COMMIT');
          return this.publicVersion(existing);
        }
        if (!context.staleEditorSave && editor.baseVersionId !== version.parentVersionId) throw new Error('Manual save base version changed before publication');
      }
      if (context.jobId) this.assertPublishJob(context.jobId, version, context.recovery);
      this.db.prepare('INSERT OR IGNORE INTO models VALUES (?, ?, NULL)').run(version.modelId, version.sessionId);
      let publication: StoredVersion['publication'] = context.forceConflict ? 'conflict' : 'branch';
      if (advance && !context.forceConflict) {
        const result = this.db.prepare('UPDATE models SET current_version_id=? WHERE id=? AND session_id=? AND current_version_id IS ?')
          .run(version.versionId, version.modelId, version.sessionId, expectedCurrent);
        publication = result.changes === 1 ? 'current' : 'conflict';
      }
      const published = { ...version, publication };
      this.db.prepare('INSERT INTO versions VALUES (?, ?, ?)').run(version.versionId, version.modelId, JSON.stringify(published));
      this.addEvent('version', published, `version:${version.versionId}`);
      if (editor && context.saveId) {
        this.db.prepare('INSERT INTO processed_saves (edit_id, save_id, version_id, error) VALUES (?, ?, ?, NULL)')
          .run(editor.editId, context.saveId, version.versionId);
        this.updateEditor(version.sessionId, editor.editId, {
          ...(!context.staleEditorSave ? { baseVersionId: version.versionId } : {}), lastSaveId: context.saveId, lastError: undefined,
          expectedCurrentVersionId: publication === 'current' ? version.versionId : editor.expectedCurrentVersionId,
          state: editor.state === 'closed' ? 'closed' : 'open',
        });
      }
      this.completePublishedJob(context.jobId, published, context.recovery);
      this.db.exec('COMMIT');
      return this.publicVersion(published);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private assertPublishJob(jobId: string, version: StoredVersion, recovery = false): void {
    const job = this.getJob(version.sessionId, jobId);
    if (job.modelId && job.modelId !== version.modelId) throw new Error('Publication job belongs to another model');
    if (job.baseVersionId && job.baseVersionId !== version.parentVersionId) throw new Error('Publication parent differs from the job base');
    if (job.state !== 'running' && !(recovery && job.state === 'interrupted' && job.phase === 'publishing')) {
      throw new Error('Cannot publish a finished job');
    }
  }

  private completePublishedJob(jobId: string | undefined, version: StoredVersion, recovery = false): void {
    if (!jobId) return;
    const job = this.getJob(version.sessionId, jobId);
    if (job.state === 'completed' && job.versionId === version.versionId) return;
    this.assertPublishJob(jobId, version, recovery);
    this.db.prepare("UPDATE jobs SET state='completed', phase='completed', error=NULL, version_id=?, updated_at=? WHERE id=?")
      .run(version.versionId, new Date().toISOString(), jobId);
  }

  selectCurrent(sessionId: string, versionId: string, expectedCurrent: string | null): ModelVersion {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const version = this.get(sessionId, versionId);
      if (this.current(sessionId, version.modelId) !== expectedCurrent) throw new Error('Current version changed; refresh before choosing a version');
      if (expectedCurrent !== versionId) {
        this.db.prepare('UPDATE models SET current_version_id=? WHERE id=? AND session_id=? AND current_version_id IS ?')
          .run(versionId, version.modelId, sessionId, expectedCurrent);
        this.addEvent('current', version, randomUUID());
      } else if (this.hasUnresolvedConflict(version.modelId)) {
        // Choosing to keep the current model is also an explicit conflict resolution.
        this.addEvent('current', version, randomUUID());
      }
      this.db.exec('COMMIT');
      return this.publicVersion(version);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** Complete the file-mailbox handshake and the working-head move in one durable transaction. */
  completeEditorSync(sessionId: string, editId: string, commandId: string, revision: number, modelSha256: string): ModelVersion {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const editor = this.getEditor(sessionId, editId), pending = editor.pendingSync;
      if (!pending || pending.commandId !== commandId) throw new Error('Editor synchronization intent changed');
      const version = this.get(sessionId, pending.versionId);
      if (this.current(sessionId, version.modelId) !== pending.expectedCurrentVersionId) throw new Error('Current version changed while FreeCAD was synchronizing; resolve the saved conflict before continuing');
      if (version.modelSha256 !== modelSha256 || revision <= pending.expectedRevision) throw new Error('FreeCAD synchronization receipt does not match the saved model');
      this.db.prepare('UPDATE models SET current_version_id=? WHERE id=? AND session_id=?')
        .run(version.versionId, version.modelId, sessionId);
      this.addEvent('current', version, randomUUID());
      if (pending.automatic) {
        version.publication = 'current';
        this.db.prepare('UPDATE versions SET payload=? WHERE id=?').run(JSON.stringify(version), version.versionId);
      }
      this.updateEditor(sessionId, editId, { baseVersionId: version.versionId, loadedVersionId: version.versionId,
        expectedCurrentVersionId: version.versionId, advance: true, revision, dirty: false, modelSha256,
        pendingSync: undefined, lastError: undefined });
      this.db.exec('COMMIT');
      return this.publicVersion(version);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private addEvent(kind: ModelEvent['kind'], version: StoredVersion, eventId: string): void {
    this.db.prepare('INSERT INTO model_events (event_id, kind, session_id, model_id, version_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(eventId, kind, version.sessionId, version.modelId, version.versionId, new Date().toISOString());
  }

  listEvents(sessionId: string, afterSequence = 0): ModelEvent[] {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) throw new Error('Event cursor must be a nonnegative integer');
    const rows = this.db.prepare('SELECT * FROM model_events WHERE session_id=? AND sequence>? ORDER BY sequence')
      .all(sessionId, afterSequence) as { sequence: number; event_id: string; kind: ModelEvent['kind']; session_id: string; model_id: string; version_id: string; created_at: string }[];
    return rows.map(row => ({ sequence: row.sequence, eventId: row.event_id, kind: row.kind, sessionId: row.session_id,
      modelId: row.model_id, versionId: row.version_id, createdAt: row.created_at }));
  }

  putEditor(editor: EditorRecord): void {
    this.validateEditor(editor);
    this.db.prepare('INSERT INTO editors (id, session_id, model_id, payload) VALUES (?, ?, ?, ?)')
      .run(editor.editId, editor.sessionId, editor.modelId, JSON.stringify(editor));
  }

  getEditor(sessionId: string, editId: string): EditorRecord {
    const row = this.db.prepare('SELECT payload FROM editors WHERE id=? AND session_id=?').get(editId, sessionId) as { payload: string } | undefined;
    if (!row) throw new Error('Editor not found in this session');
    return JSON.parse(row.payload) as EditorRecord;
  }

  /** Omitting the session is reserved for the service's internal save scanner. */
  listEditors(sessionId?: string): EditorRecord[] {
    const rows = (sessionId === undefined
      ? this.db.prepare('SELECT payload FROM editors ORDER BY rowid').all()
      : this.db.prepare('SELECT payload FROM editors WHERE session_id=? ORDER BY rowid').all(sessionId)) as { payload: string }[];
    return rows.map(row => JSON.parse(row.payload) as EditorRecord);
  }

  updateEditor(sessionId: string, editId: string, patch: EditorPatch): EditorRecord {
    const current = this.getEditor(sessionId, editId);
    // Explicit allowlist: identity and workspace cannot be redirected by an untrusted patch.
    const updated = { ...current };
    const keys = ['baseVersionId', 'expectedCurrentVersionId', 'advance', 'state', 'lastError', 'lastSaveId',
      'loadedVersionId', 'revision', 'dirty', 'modelSha256', 'pendingSync'] as const;
    for (const key of keys) if (Object.hasOwn(patch, key)) Object.assign(updated, { [key]: patch[key] });
    this.validateEditor(updated);
    this.db.prepare('UPDATE editors SET payload=? WHERE id=? AND session_id=?').run(JSON.stringify(updated), editId, sessionId);
    return updated;
  }

  private validateEditor(editor: EditorRecord): void {
    const base = this.get(editor.sessionId, editor.baseVersionId);
    if (base.modelId !== editor.modelId) throw new Error('Editor base belongs to another model');
    if (editor.expectedCurrentVersionId !== null && this.get(editor.sessionId, editor.expectedCurrentVersionId).modelId !== editor.modelId) {
      throw new Error('Editor expected current belongs to another model');
    }
    if (editor.loadedVersionId !== undefined && this.get(editor.sessionId, editor.loadedVersionId).modelId !== editor.modelId) throw new Error('Loaded editor version belongs to another model');
    if (editor.revision !== undefined && (!Number.isSafeInteger(editor.revision) || editor.revision < 0)) throw new Error('Invalid editor revision');
    if (editor.dirty !== undefined && typeof editor.dirty !== 'boolean') throw new Error('Invalid editor dirty state');
    if (editor.modelSha256 !== undefined && !/^[a-f0-9]{64}$/.test(editor.modelSha256)) throw new Error('Invalid editor model digest');
    if (editor.pendingSync && (this.get(editor.sessionId, editor.pendingSync.versionId).modelId !== editor.modelId
      || !Number.isSafeInteger(editor.pendingSync.expectedRevision) || editor.pendingSync.expectedRevision < 0
      || !Number.isFinite(Date.parse(editor.pendingSync.expiresAt)))) throw new Error('Invalid pending editor synchronization');
    if (!editor.editId || !editor.workspace || !editor.createdAt || typeof editor.advance !== 'boolean'
      || !['opening', 'open', 'closed', 'error'].includes(editor.state)) throw new Error('Invalid editor record');
  }

  getSaveResult(editId: string, saveId: string): SaveResult | null {
    const row = this.db.prepare('SELECT version_id, error FROM processed_saves WHERE edit_id=? AND save_id=?')
      .get(editId, saveId) as { version_id: string | null; error: string | null } | undefined;
    return row ? { versionId: row.version_id, error: row.error } : null;
  }

  findSavedVersion(editId: string, saveId: string): StoredVersion | null {
    const row = this.db.prepare(`SELECT v.payload FROM processed_saves s JOIN versions v ON v.id=s.version_id
      WHERE s.edit_id=? AND s.save_id=?`).get(editId, saveId) as { payload: string } | undefined;
    return row ? JSON.parse(row.payload) as StoredVersion : null;
  }

  markSaveFailed(editId: string, saveId: string, error: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT session_id FROM editors WHERE id=?').get(editId) as { session_id: string } | undefined;
      if (!row) throw new Error('Editor not found');
      if (!this.getSaveResult(editId, saveId)) {
        this.db.prepare('INSERT INTO processed_saves (edit_id, save_id, version_id, error) VALUES (?, ?, NULL, ?)')
          .run(editId, saveId, error);
        this.updateEditor(row.session_id, editId, { lastSaveId: saveId, lastError: error, state: 'error' });
      }
      this.db.exec('COMMIT');
    } catch (failure) { this.db.exec('ROLLBACK'); throw failure; }
  }

  get(sessionId: string, versionId: string): StoredVersion {
    const row = this.db.prepare(`SELECT v.payload FROM versions v JOIN models m ON m.id=v.model_id
      WHERE v.id=? AND m.session_id=?`).get(versionId, sessionId) as { payload: string } | undefined;
    if (!row) throw new Error('Model version not found in this session');
    return JSON.parse(row.payload) as StoredVersion;
  }

  list(sessionId: string): ModelVersion[] {
    const rows = this.db.prepare(`SELECT v.payload FROM versions v JOIN models m ON m.id=v.model_id
      WHERE m.session_id=? ORDER BY v.rowid DESC`).all(sessionId) as { payload: string }[];
    return rows.map(row => this.publicVersion(JSON.parse(row.payload) as StoredVersion));
  }

  publicVersion(version: StoredVersion): ModelVersion {
    const { modelPath: _modelPath, previewPath: _previewPath, modelSha256: _hash, ...visible } = version;
    const resolution = version.publication === 'conflict' ? {
      conflictResolved: Boolean(this.db.prepare(`SELECT 1 FROM model_events choice JOIN model_events publication
        ON publication.version_id=? AND publication.kind='version'
        WHERE choice.model_id=? AND choice.kind='current' AND choice.sequence>publication.sequence LIMIT 1`)
        .get(version.versionId, version.modelId)),
    } : {};
    return { ...visible, ...resolution, isCurrent: this.current(version.sessionId, version.modelId) === version.versionId };
  }

  hasUnresolvedConflict(modelId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM versions v JOIN model_events e
      ON e.version_id=v.id AND e.kind='version'
      WHERE v.model_id=? AND json_extract(v.payload, '$.publication')='conflict'
        AND e.sequence>COALESCE((SELECT MAX(sequence) FROM model_events WHERE model_id=? AND kind='current'), 0)
      LIMIT 1`).get(modelId, modelId));
  }

  close(): void {
    if (this.closed) return;
    this.db.prepare('DELETE FROM active_owner WHERE token=?').run(this.ownerToken);
    this.closed = true; this.db.close();
  }
}
