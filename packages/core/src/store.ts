import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ModelVersion } from '../../contracts/src/index.js';

export interface StoredVersion extends Omit<ModelVersion, 'isCurrent'> {
  modelPath: string;
  previewPath: string;
  modelSha256: string;
}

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
        id TEXT PRIMARY KEY, model_id TEXT NOT NULL REFERENCES models(id),
        payload TEXT NOT NULL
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
      this.db.prepare("UPDATE jobs SET state='interrupted' WHERE state='running'").run();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK'); this.db.close(); throw error;
    }
  }

  startJob(id: string, sessionId: string): void {
    this.db.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, NULL)')
      .run(id, sessionId, 'running', new Date().toISOString());
  }

  finishJob(id: string, state: 'completed' | 'failed' | 'cancelled', error?: string): void {
    this.db.prepare('UPDATE jobs SET state=?, error=? WHERE id=?').run(state, error ?? null, id);
  }

  current(sessionId: string, modelId: string): string | null {
    const row = this.db.prepare('SELECT current_version_id FROM models WHERE id=? AND session_id=?')
      .get(modelId, sessionId) as { current_version_id: string | null } | undefined;
    return row?.current_version_id ?? null;
  }

  /** Files must be durably saved before the transaction makes this version visible. */
  publish(version: StoredVersion, expectedCurrent: string | null, advance: boolean): ModelVersion {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const model = this.db.prepare('SELECT session_id FROM models WHERE id=?')
        .get(version.modelId) as { session_id: string } | undefined;
      if (model && model.session_id !== version.sessionId) throw new Error('Model belongs to another session');
      this.db.prepare('INSERT OR IGNORE INTO models VALUES (?, ?, NULL)').run(version.modelId, version.sessionId);
      this.db.prepare('INSERT INTO versions VALUES (?, ?, ?)')
        .run(version.versionId, version.modelId, JSON.stringify(version));
      if (advance) {
        // A changed pointer keeps both versions; the new result remains independent.
        this.db.prepare('UPDATE models SET current_version_id=? WHERE id=? AND current_version_id IS ?')
          .run(version.versionId, version.modelId, expectedCurrent);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.publicVersion(version);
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
    return { ...visible, isCurrent: this.current(version.sessionId, version.modelId) === version.versionId };
  }

  close(): void {
    if (this.closed) return;
    this.db.prepare('DELETE FROM active_owner WHERE token=?').run(this.ownerToken);
    this.closed = true; this.db.close();
  }
}
