import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BracketParameters, ChangeHoleInput, CreateBracketInput, EnvironmentStatus, ModelInspection,
  ModelVersion, PreviewScene } from '../../contracts/src/index.js';
import { findFreeCad, launchBridge, type Bridge, type LaunchOptions } from './bridge.js';
import { VersionStore, type StoredVersion } from './store.js';
import { installFreeCad } from './install.js';
import { durableWrite, syncDirectory } from './files.js';

export { VersionStore } from './store.js';
export { launchBridge, findFreeCad } from './bridge.js';

export interface ServiceOptions {
  dataDir: string;
  executable?: string;
  bridgeDir?: string;
  /** Injection point for protocol tests, never enabled by the DSH plugin config. */
  launch?: (options: LaunchOptions) => Promise<Bridge>;
}

const defaults: BracketParameters = { width: 40, depth: 30, height: 30, thickness: 4, holeDiameter: 5 };

export function validateParameters(input: Partial<BracketParameters>): BracketParameters {
  const value = { ...defaults, ...input };
  for (const [key, number] of Object.entries(value)) {
    if (typeof number !== 'number' || !Number.isFinite(number) || number <= 0 || number > 10000) {
      throw new Error(`${key} must be a finite dimension between 0 and 10000 mm`);
    }
  }
  if (value.thickness >= Math.min(value.width / 2, value.depth / 2, value.height)) throw new Error('Thickness is too large for this bracket');
  if (value.holeDiameter >= Math.min(value.width, value.depth - value.thickness) * 0.95) throw new Error('Hole would leave insufficient material around the bracket');
  return value;
}

export class FreeCadService {
  private readonly store: VersionStore;
  private readonly dataDir: string;
  private readonly bridgeDir: string;
  private readonly active = new Map<string, AbortController>();
  private readonly modelLocks = new Set<string>();
  private readonly pending = new Set<Promise<ModelVersion>>();
  private disposed = false;
  private installation: Promise<string> | undefined;

  constructor(private readonly options: ServiceOptions) {
    this.dataDir = resolve(options.dataDir);
    this.store = new VersionStore(this.dataDir);
    // Bundled host lives in dist/, development source lives in packages/core/src/.
    const ownDir = dirname(fileURLToPath(import.meta.url));
    this.bridgeDir = resolve(options.bridgeDir ?? join(ownDir, ownDir.endsWith(`${process.platform === 'win32' ? '\\' : '/'}dist`) ? '../python' : '../../../python'));
  }

  async status(): Promise<EnvironmentStatus> {
    const executable = await this.findExecutable();
    return { available: Boolean(executable), executable, platform: process.platform, architecture: process.arch,
      protocolVersion: 1, activeJobs: this.active.size,
      message: executable ? 'FreeCAD executable found; version and bridge are checked when a task starts.'
        : 'FreeCAD not found. The first modeling task will prepare the pinned managed release; you can also configure an existing executable.' };
  }

  private async findExecutable(): Promise<string | null> {
    const installed = await findFreeCad(this.options.executable);
    if (installed) return installed;
    try {
      const managed = JSON.parse(await readFile(join(this.dataDir, 'runtime', 'installation.json'), 'utf8')) as { executable: string };
      return findFreeCad(managed.executable);
    } catch { return null; }
  }

  async createBracket(input: CreateBracketInput): Promise<ModelVersion> {
    this.assertSession(input.sessionId);
    const parameters = validateParameters(Object.fromEntries(Object.keys(defaults)
      .filter(key => input[key as keyof BracketParameters] !== undefined)
      .map(key => [key, input[key as keyof BracketParameters]])));
    const modelId = randomUUID();
    return this.run({ sessionId: input.sessionId, modelId, title: input.title ?? '参数化安装支架',
      parameters, parent: null, signal: input.signal });
  }

  async changeHole(input: ChangeHoleInput): Promise<ModelVersion> {
    this.assertSession(input.sessionId);
    const parent = this.store.get(input.sessionId, input.versionId);
    if (input.selection) {
      const ref = input.selection;
      if (ref.modelId !== parent.modelId || ref.versionId !== parent.versionId || ref.objectId !== parent.inspection.objectId) {
        throw new Error('Selection does not belong to the requested model version');
      }
      if (ref.instancePath) throw new Error('Assembly instance editing is not available in this prototype');
      if (ref.elementType !== 'face' || !parent.inspection.geometry.cylinderFaces.some(face => face.elementKey === ref.elementKey)) {
        throw new Error('Select the cylindrical inner face of the mounting hole to change its diameter');
      }
    }
    const parameters = validateParameters({ ...parent.inspection.parameters, holeDiameter: input.diameter });
    return this.run({ sessionId: input.sessionId, modelId: parent.modelId, title: parent.title,
      parameters, parent, signal: input.signal });
  }

  async listVersions(sessionId: string): Promise<ModelVersion[]> {
    this.assertSession(sessionId); return this.store.list(sessionId);
  }

  async getVersion(sessionId: string, versionId: string): Promise<ModelVersion> {
    this.assertSession(sessionId); return this.store.publicVersion(this.store.get(sessionId, versionId));
  }

  async getPreview(sessionId: string, versionId: string): Promise<PreviewScene> {
    this.assertSession(sessionId);
    const version = this.store.get(sessionId, versionId);
    return JSON.parse(await readFile(version.previewPath, 'utf8')) as PreviewScene;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const controller of this.active.values()) controller.abort();
    await Promise.allSettled([...this.pending]);
    this.store.close();
  }

  private assertSession(sessionId: string): void {
    if (this.disposed) throw new Error('FreeCAD service has been disposed');
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 512) throw new Error('A valid session is required');
  }

  private async run(input: {
    sessionId: string; modelId: string; title: string; parameters: BracketParameters;
    parent: StoredVersion | null; signal?: AbortSignal;
  }): Promise<ModelVersion> {
    if (this.modelLocks.has(input.modelId)) throw new Error('A task is already running for this model. Wait for it to finish.');
    this.modelLocks.add(input.modelId);
    const operation = this.execute(input);
    this.pending.add(operation);
    try { return await operation; }
    finally { this.modelLocks.delete(input.modelId); this.pending.delete(operation); }
  }

  private async execute(input: {
    sessionId: string; modelId: string; title: string; parameters: BracketParameters;
    parent: StoredVersion | null; signal?: AbortSignal;
  }): Promise<ModelVersion> {
    const jobId = randomUUID();
    const versionId = randomUUID();
    const jobDir = join(this.dataDir, 'jobs', jobId);
    const controller = new AbortController();
    const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
    signal.throwIfAborted();
    const expectedCurrent = this.store.current(input.sessionId, input.modelId);
    const advance = !input.parent || expectedCurrent === input.parent.versionId;
    this.active.set(jobId, controller);
    this.store.startJob(jobId, input.sessionId);
    let bridge: Bridge | undefined;
    let committed = false;
    try {
      let executable = await this.findExecutable();
      if (!executable && !this.options.launch) {
        this.installation ??= installFreeCad(this.dataDir, { signal }).finally(() => { this.installation = undefined; });
        executable = await this.installation;
      }
      signal.throwIfAborted();
      await mkdir(jobDir, { recursive: true });
      const modelPath = join(jobDir, 'model.FCStd');
      bridge = await (this.options.launch ?? launchBridge)({ executable: executable ?? 'test-freecad',
        bridgeDir: this.bridgeDir, jobDir, signal });
      if (input.parent) {
        const sourceBytes = await readFile(input.parent.modelPath);
        if (createHash('sha256').update(sourceBytes).digest('hex') !== input.parent.modelSha256) throw new Error('Source version failed its integrity check');
        await copyFile(input.parent.modelPath, modelPath);
        await bridge.call('open_document', { path: modelPath });
        await bridge.call('set_hole_diameter', { diameter: input.parameters.holeDiameter });
      } else {
        await bridge.call('create_bracket', { ...input.parameters, outputPath: modelPath });
      }
      signal.throwIfAborted();
      await bridge.call('save', { path: modelPath });
      // Reopen the saved result: validate persisted state rather than only in-memory state.
      await bridge.call('close_document');
      await bridge.call('open_document', { path: modelPath });
      const inspection = await bridge.call<ModelInspection>('inspect');
      assertInspection(inspection, input.parameters);
      const preview = await bridge.call<PreviewScene>('preview', { modelId: input.modelId, versionId });
      assertPreview(preview, input.modelId, versionId, inspection);
      signal.throwIfAborted();
      const stage = join(jobDir, 'publish');
      const destination = join(this.dataDir, 'versions', versionId);
      await mkdir(stage, { recursive: true });
      const modelBytes = await readFile(modelPath);
      await durableWrite(join(stage, 'model.FCStd'), modelBytes);
      await durableWrite(join(stage, 'preview.json'), JSON.stringify(preview));
      await durableWrite(join(stage, 'inspection.json'), JSON.stringify(inspection));
      await syncDirectory(stage);
      await mkdir(dirname(destination), { recursive: true });
      signal.throwIfAborted();
      await rename(stage, destination);
      await syncDirectory(dirname(destination));
      await syncDirectory(this.dataDir);
      // No cancellation checks inside the commit boundary: the outcome is now unambiguous.
      const version = this.store.publish({ modelId: input.modelId, versionId, sessionId: input.sessionId,
        parentVersionId: input.parent?.versionId ?? null, title: input.title, createdAt: new Date().toISOString(),
        source: 'agent', inspection, modelPath: join(destination, 'model.FCStd'),
        previewPath: join(destination, 'preview.json'), modelSha256: createHash('sha256').update(modelBytes).digest('hex'),
      }, expectedCurrent, advance);
      committed = true;
      this.store.finishJob(jobId, 'completed');
      return version;
    } catch (error) {
      if (!committed) this.store.finishJob(jobId, signal.aborted ? 'cancelled' : 'failed', error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      await bridge?.close().catch(() => undefined);
      this.active.delete(jobId);
      // Keep logs and isolated failed work for diagnosis. Published resources live elsewhere.
      if (committed) await rm(join(jobDir, 'model.FCStd'), { force: true }).catch(() => undefined);
    }
  }
}

export function assertInspection(value: ModelInspection, expected: BracketParameters): void {
  if (!value?.geometry?.valid || value.geometry.solidCount !== 1 || !Number.isFinite(value.geometry.volume) || value.geometry.volume <= 0) {
    throw new Error('Result is not a valid single solid');
  }
  if (!value.checks?.length || value.checks.some(check => !check.passed)) throw new Error('FreeCAD geometry checks failed');
  for (const key of Object.keys(expected) as (keyof BracketParameters)[]) {
    if (!Number.isFinite(value.parameters[key]) || Math.abs(value.parameters[key] - expected[key]) > 1e-6) throw new Error(`Unexpected parameter change: ${key}`);
  }
  if (!Number.isFinite(value.geometry.holeDiameter) || Math.abs(value.geometry.holeDiameter - expected.holeDiameter) > 1e-6) throw new Error('Measured hole diameter differs from the request');
}

export function assertPreview(scene: PreviewScene, modelId: string, versionId: string, inspection: ModelInspection): void {
  if (scene?.schemaVersion !== 1 || scene.modelId !== modelId || scene.versionId !== versionId || scene.units !== 'mm' || !scene.meshes?.length) {
    throw new Error('Preview identity or geometry is missing');
  }
  for (const mesh of scene.meshes) {
    if (mesh.positions.length % 3 || mesh.indices.length % 3 || !mesh.indices.length || !mesh.positions.every(Number.isFinite)) throw new Error('Invalid preview mesh');
    if (mesh.indices.some(index => !Number.isInteger(index) || index < 0 || index >= mesh.positions.length / 3)) throw new Error('Preview index out of bounds');
    let end = 0;
    for (const face of mesh.faces) {
      if (face.start !== end || !Number.isInteger(face.count) || face.count <= 0) throw new Error('Incomplete face picking map');
      end += face.count;
    }
    if (end !== mesh.indices.length / 3) throw new Error('Face picking map does not cover the mesh');
  }
  const body = scene.meshes.find(mesh => mesh.objectId === inspection.objectId);
  if (!body || !inspection.geometry.cylinderFaces.every(face => body.faces.some(map => map.elementKey === face.elementKey))) {
    throw new Error('Mounting hole is missing from the picking map');
  }
}
