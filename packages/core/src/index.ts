import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, realpath, stat, open } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BracketParameters, ChangeHoleInput, CreateBracketInput, EnvironmentStatus, ModelInspection,
  ModelVersion, PreviewScene, ImportModelInput, EditModelInput, ExportModelInput, ModelExport, ModelCapabilities, ModelOperation,
  CreateAssemblyInput, EditAssemblyInput, AssemblyInstance, AssemblyJoint, CreateDrawingInput, DrawingRecord, DrawingFormat,
  CreatePartInput, PartDesignDefinition } from '../../contracts/src/index.js';
import { findFreeCad, launchBridge, BridgeRpcError, type Bridge, type LaunchOptions } from './bridge.js';
import { VersionStore, type StoredVersion, type EditorRecord, type JobRecord, type ModelEvent } from './store.js';
import { installFreeCad } from './install.js';
import { durableWrite, syncDirectory } from './files.js';
import { assemblyDefinition, assemblyId, assemblyPlacement, assertAssembly, assertAssemblyResult, assertGeometryReference } from './assembly.js';
import { assertDrawingInspection, drawingFile, drawingFormat, DrawingPublicationDeferredError, executeDrawing, recoverDrawings, validateDrawingInput } from './drawing.js';
import { assertPartDesignInspection, evaluateDimension, validateAdditionalFeature, validatePartDesign } from './part-design.js';
import { readEditorState, readEditorReceipt, sendEditorReplacement, synchronizationIntent, waitEditorReceipt, type EditorReceipt } from './editor-sync.js';

export { VersionStore } from './store.js';
export type { EditorRecord, JobRecord, ModelEvent } from './store.js';
export { launchBridge, findFreeCad } from './bridge.js';
export { assertAssembly, assertAssemblyResult } from './assembly.js';
export { assertDrawingInspection } from './drawing.js';
export { assertPartDesignInspection, validatePartDesign, evaluateDimension } from './part-design.js';

export interface ServiceOptions {
  dataDir: string;
  executable?: string;
  bridgeDir?: string;
  /** Injection points for tests, never exposed by the plugin config. */
  launch?: (options: LaunchOptions) => Promise<Bridge>;
  manualPollMs?: number;
  editorSyncTimeoutMs?: number;
}
const defaults: BracketParameters = { width: 40, depth: 30, height: 30, thickness: 4, holeDiameter: 5 };
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const formats: Record<string, string> = { fcstd: 'fcstd', step: 'step', stp: 'step', iges: 'iges', igs: 'iges', brep: 'brep', brp: 'brep', stl: 'stl', obj: 'obj', '3mf': '3mf' };
const extensions: Record<string, string> = { fcstd: 'FCStd', step: 'step', iges: 'iges', brep: 'brep', stl: 'stl', obj: 'obj', '3mf': '3mf' };
const mimeTypes: Record<string, string> = { step: 'model/step', stl: 'model/stl', obj: 'model/obj', '3mf': 'model/3mf' };
const maxImportBytes = 128 * 1024 * 1024;
export function modelFormat(value: string): string {
  const key = String(value).toLowerCase().replace(/^\./, '');
  if (!Object.hasOwn(formats, key)) throw new Error('Unsupported model format. Use FCStd, STEP, IGES, BREP, STL, OBJ or 3MF.');
  return formats[key];
}
interface TaskInput {
  sessionId: string; modelId: string; title: string; parameters?: BracketParameters;
  operation?: ModelOperation;
  partDesign?: PartDesignDefinition;
  importedFrom?: ModelVersion['importedFrom'];
  importBytes?: Buffer;
  assembly?: { parts: (Omit<AssemblyInstance, 'linkObjectId'> & { bytes: Buffer; label?: string })[]; groundedInstanceId: string; joints: AssemblyJoint[] };
  assemblyEdit?: Pick<EditAssemblyInput, 'jointId' | 'offsetB' | 'selection'>;
  presentationTurn?: number;
  parent: StoredVersion | null; signal?: AbortSignal;
}
interface Publication {
  schemaVersion: 1; version: StoredVersion; expectedCurrent: string | null; advance: boolean;
  previewSha256: string; inspectionSha256: string;
  context: { jobId: string; eventKind: 'agent' | 'manual' | 'import'; editId?: string; saveId?: string;
    forceConflict?: boolean; staleEditorSave?: boolean };
}
interface SavedSnapshot { schemaVersion: 1; saveId: string; createdAt: string; modelSha256: string; baseVersionId?: string; revision?: number }
class PublicationDeferredError extends Error {
  constructor(cause: unknown) { super(`Validated result is saved and will be recovered after restarting DSH: ${message(cause)}`, { cause }); }
}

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
  private readonly editorLocks = new Set<string>();
  private readonly deferredSaves = new Set<string>();
  private readonly deferredEditors = new Set<string>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly ready: Promise<void>;
  private pollTimer?: NodeJS.Timeout;
  private scanning?: Promise<void>;
  private disposed = false;
  private installation?: Promise<string>;
  private readonly installationController = new AbortController();
  private recoveryWarnings: string[] = [];
  private verifiedExports = new Map<string, { path: string; fileName: string; mimeType: string; size: number; mtimeMs: number; ctimeMs: number }>();
  private verifiedDrawings = new Map<string, { path: string; fileName: string; mimeType: string; sha256: string; size: number; mtimeMs: number; ctimeMs: number }>();

  constructor(private readonly options: ServiceOptions) {
    this.dataDir = resolve(options.dataDir);
    this.store = new VersionStore(this.dataDir);
    const ownDir = dirname(fileURLToPath(import.meta.url));
    this.bridgeDir = resolve(options.bridgeDir ?? join(ownDir, ownDir.endsWith(`${process.platform === 'win32' ? '\\' : '/'}dist`) ? '../python' : '../../../python'));
    this.ready = this.recoverPublications().then(async () => {
      this.recoveryWarnings.push(...await recoverDrawings(this.dataDir, this.store));
    }).catch(error => {
      // Startup may precede the first RPC caller. Retain a diagnosable warning
      // instead of letting a filesystem recovery error become an unhandled rejection.
      this.recoveryWarnings.push(`Publication recovery could not start: ${message(error)}`);
    });
    if (options.manualPollMs !== 0) {
      this.pollTimer = setInterval(() => {
        void this.syncEditors().catch(error => { this.recoveryWarnings = [message(error)]; });
      }, options.manualPollMs ?? 1500);
      this.pollTimer.unref();
    }
  }

  async status(): Promise<EnvironmentStatus> {
    await this.ready;
    const executable = await this.findExecutable();
    return { available: Boolean(executable), executable, platform: process.platform, architecture: process.arch,
      protocolVersion: 1, activeJobs: this.active.size, recoveryWarnings: [...this.recoveryWarnings],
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

  private async executable(signal?: AbortSignal): Promise<string> {
    const found = await this.findExecutable();
    if (found) return found;
    if (this.options.launch) return 'test-freecad';
    // Installation is shared: cancelling one task must not cancel another task's preparation.
    this.installation ??= installFreeCad(this.dataDir, { signal: this.installationController.signal }).finally(() => { this.installation = undefined; });
    if (!signal) return this.installation;
    signal.throwIfAborted();
    return new Promise<string>((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      this.installation!.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }

  async createBracket(input: CreateBracketInput): Promise<ModelVersion> {
    await this.admit(input.sessionId);
    this.assertTurn(input.presentationTurn);
    const parameters = validateParameters(Object.fromEntries(Object.keys(defaults)
      .filter(key => input[key as keyof BracketParameters] !== undefined)
      .map(key => [key, input[key as keyof BracketParameters]])));
    return this.run({ sessionId: input.sessionId, modelId: randomUUID(), title: input.title ?? '参数化安装支架',
      parameters, parent: null, signal: input.signal, presentationTurn: input.presentationTurn });
  }

  async createPart(input: CreatePartInput): Promise<ModelVersion> {
    await this.admit(input.sessionId);
    this.assertTurn(input.presentationTurn);
    const partDesign = validatePartDesign(input.design);
    return this.run({ sessionId: input.sessionId, modelId: randomUUID(), title: input.title ?? '参数化零件',
      partDesign, parent: null, signal: input.signal, presentationTurn: input.presentationTurn });
  }

  async changeHole(input: ChangeHoleInput): Promise<ModelVersion> {
    await this.admit(input.sessionId);
    this.assertTurn(input.presentationTurn);
    const parent = this.store.get(input.sessionId, input.versionId);
    if (!parent.inspection.parameters || parent.inspection.kind === 'document') throw new Error('This is not a parameterized bracket. Inspect the model and use freecad_edit_model with an applicable operation.');
    if (input.selection) {
      const ref = input.selection;
      if (ref.modelId !== parent.modelId || ref.versionId !== parent.versionId || ref.objectId !== parent.inspection.objectId) throw new Error('Selection does not belong to the requested model version');
      if (ref.instancePath) throw new Error('Assembly instance editing is not available in this prototype');
      if (ref.elementType !== 'face' || !parent.inspection.geometry.cylinderFaces.some(face => face.elementKey === ref.elementKey)) throw new Error('Select the cylindrical inner face of the mounting hole to change its diameter');
    }
    return this.run({ sessionId: input.sessionId, modelId: parent.modelId, title: parent.title,
      parameters: validateParameters({ ...parent.inspection.parameters, holeDiameter: input.diameter }), parent, signal: input.signal,
      presentationTurn: input.presentationTurn });
  }

  async capabilities(upstream?: AbortSignal): Promise<ModelCapabilities> {
    if (this.disposed) throw new Error('FreeCAD service has been disposed');
    return this.track((async () => {
      const id = randomUUID();
      const controller = new AbortController();
      const signal = upstream ? AbortSignal.any([controller.signal, upstream]) : controller.signal;
      signal.throwIfAborted();
      this.active.set(id, controller);
      let bridge: Bridge | undefined;
      try {
        bridge = await (this.options.launch ?? launchBridge)({ executable: await this.executable(signal),
          bridgeDir: this.bridgeDir, jobDir: join(this.dataDir, 'probes', id), signal });
        return await bridge.call<ModelCapabilities>('capabilities');
      } finally { await bridge?.close().catch(() => undefined); this.active.delete(id); }
    })());
  }

  async importModel(input: ImportModelInput): Promise<ModelVersion> {
    await this.admit(input.sessionId);
    this.assertTurn(input.presentationTurn);
    return this.track(this.prepareImport(input));
  }

  private async prepareImport(input: ImportModelInput): Promise<ModelVersion> {
    input.signal?.throwIfAborted();
    const fileName = basename(input.fileName ?? input.path);
    const format = modelFormat(extname(fileName));
    const info = await stat(input.path);
    if (!info.isFile() || info.size === 0 || info.size > maxImportBytes) throw new Error('Model attachment must be a nonempty file no larger than 128 MiB');
    const bytes = await readFile(input.path, { signal: input.signal });
    if (bytes.length === 0 || bytes.length > maxImportBytes) throw new Error('Model attachment exceeds the 128 MiB limit');
    input.signal?.throwIfAborted();
    const sourceId = randomUUID();
    const importedFrom = { sourceId, fileName, format, sha256: digest(bytes), byteLength: bytes.length };
    // Freeze the original attachment before CAD touches it. Later edits never reopen the external path.
    const archive = join(this.dataDir, 'imports', sourceId);
    await mkdir(archive, { recursive: true });
    await durableWrite(join(archive, `source.${extensions[format]}`), bytes);
    await durableWrite(join(archive, 'manifest.json'), JSON.stringify({ ...importedFrom, sessionId: input.sessionId }));
    await syncDirectory(archive);
    return this.run({ sessionId: input.sessionId, modelId: randomUUID(), title: input.title ?? basename(fileName, extname(fileName)),
      parent: null, importedFrom, importBytes: bytes, presentationTurn: input.presentationTurn, signal: input.signal });
  }

  async editModel(input: EditModelInput): Promise<ModelVersion> {
    await this.admit(input.sessionId);
    this.assertTurn(input.presentationTurn);
    validateOperation(input.operation);
    const parent = this.store.get(input.sessionId, input.versionId);
    if (parent.inspection.kind === 'assembly') throw new Error('Use editAssembly with an exact instance selection; direct geometry edits would bypass native assembly constraints');
    if (input.operation.kind === 'add-feature') validateAdditionalFeature(parent.inspection, input.operation.objectId, input.operation.feature);
    if (input.operation.kind === 'fillet' || input.operation.kind === 'chamfer') {
      const operation = input.operation;
      const object = parent.inspection.objects?.find(object => object.objectId === operation.objectId);
      if (!object || object.kind !== 'shape' || object.solidCount !== 1) throw new Error('Fillet and chamfer require an exact visible single-solid PartDesign body tip');
      if (parent.inspection.partDesign && !parent.inspection.partDesign.bodies.some(body => body.tipObjectId === operation.objectId)) throw new Error('Select the current PartDesign body tip');
      const scene = await this.getPreview(input.sessionId, parent.versionId);
      const mesh = scene.meshes.find(mesh => mesh.objectId === operation.objectId && !mesh.instancePath && mesh.geometryKind !== 'mesh');
      if (!mesh || operation.edges.some(edge => !mesh.edges.some(candidate => candidate.elementKey === edge))) throw new Error('A fillet or chamfer edge does not exist in the exact source version');
      if (input.selection && (input.selection.elementType !== 'edge' || !operation.edges.includes(input.selection.elementKey))) throw new Error('The selected edge must be included in the requested fillet or chamfer');
    }
    if (input.selection) {
      const ref = input.selection;
      const parameterSource = input.operation.kind === 'set-property'
        && parent.inspection.objects?.some(object => object.objectId === ref.objectId && object.dependencies?.includes(input.operation.objectId))
        && parent.inspection.editableProperties?.some(property => property.objectId === input.operation.objectId && property.name === (input.operation as { property: string }).property);
      if (ref.modelId !== parent.modelId || ref.versionId !== parent.versionId || (ref.objectId !== input.operation.objectId && !parameterSource) || ref.instancePath) {
        throw new Error('Selection must identify the target object in the exact source version');
      }
      const preview = await this.getPreview(input.sessionId, parent.versionId);
      const mesh = preview.meshes.find(mesh => mesh.objectId === ref.objectId);
      if (!mesh || (ref.elementType === 'face' && !mesh.faces.some(face => face.elementKey === ref.elementKey))
        || (ref.elementType === 'edge' && !mesh.edges.some(edge => edge.elementKey === ref.elementKey))
        || (ref.elementType === 'object' && ref.elementKey !== ref.objectId)
        || !['object', 'face', 'edge'].includes(ref.elementType)) throw new Error('Selection element does not exist in the source version');
    }
    return this.run({ sessionId: input.sessionId, modelId: parent.modelId, title: parent.title,
      parent, operation: input.operation, presentationTurn: input.presentationTurn, signal: input.signal });
  }

  async createAssembly(input: CreateAssemblyInput): Promise<ModelVersion> {
    await this.admit(input.sessionId);
    this.assertTurn(input.presentationTurn);
    const definition = assemblyDefinition(input);
    return this.track(this.prepareAssembly(input, definition));
  }

  private async prepareAssembly(input: CreateAssemblyInput, definition: ReturnType<typeof assemblyDefinition>): Promise<ModelVersion> {
    const sources = new Map<string, { version: StoredVersion; bytes: Buffer; preview: PreviewScene }>();
    let total = 0;
    // Resolve every version through the owning session before any CAD execution.
    for (const part of definition.parts) {
      this.assertSession(input.sessionId);
      input.signal?.throwIfAborted();
      if (sources.has(part.versionId)) continue;
      const version = this.store.get(input.sessionId, part.versionId);
      if (version.inspection.kind === 'assembly') throw new Error('Nested assemblies are not yet supported; choose a source part version');
      const bytes = await this.sourceBytes(version);
      total += bytes.length;
      if (total > 256 * 1024 * 1024) throw new Error('Assembly source snapshots exceed 256 MiB');
      sources.set(part.versionId, { version, bytes, preview: await this.getPreview(input.sessionId, part.versionId) });
    }
    const parts = definition.parts.map(part => {
      const source = sources.get(part.versionId)!;
      const mesh = source.preview.meshes.find(mesh => mesh.objectId === part.objectId && !mesh.instancePath);
      if (!mesh || mesh.geometryKind === 'mesh') throw new Error('Assembly source object must be an exact CAD shape in its saved version');
      for (const joint of definition.joints) for (const endpoint of [joint.endpointA, joint.endpointB]) {
        if (endpoint.instanceId !== part.instanceId || !endpoint.elementKey) continue;
        const exists = endpoint.elementKey.startsWith('Face') ? mesh.faces.some(face => face.elementKey === endpoint.elementKey)
          : mesh.edges.some(edge => edge.elementKey === endpoint.elementKey);
        if (!exists) throw new Error('Joint endpoint element does not exist in its exact source object');
      }
      return { instanceId: part.instanceId, instancePath: `Assembly/${part.instanceId}`, objectId: part.objectId,
        sourceModelId: source.version.modelId, sourceVersionId: source.version.versionId, sourceSha256: source.version.modelSha256,
        placement: part.placement, bytes: source.bytes, ...(part.label === undefined ? {} : { label: part.label }) };
    });
    // Retain originals by content identity independently of native embedded copies.
    const archived = new Set<string>();
    for (const part of parts) {
      this.assertSession(input.sessionId);
      input.signal?.throwIfAborted();
      if (archived.has(part.sourceSha256)) continue;
      await this.archiveAssemblySource(part.sourceSha256, part.bytes);
      archived.add(part.sourceSha256);
    }
    this.assertSession(input.sessionId);
    input.signal?.throwIfAborted();
    return this.run({ sessionId: input.sessionId, modelId: randomUUID(), title: input.title ?? 'Assembly', parent: null,
      assembly: { parts, groundedInstanceId: definition.groundedInstanceId, joints: definition.joints },
      presentationTurn: input.presentationTurn, signal: input.signal });
  }

  private async archiveAssemblySource(sha256: string, bytes: Buffer): Promise<void> {
    const directory = join(this.dataDir, 'assembly-sources');
    const destination = join(directory, `${sha256}.FCStd`);
    await mkdir(directory, { recursive: true });
    try {
      if (digest(await readFile(destination)) !== sha256) throw new Error('Archived assembly source failed its integrity check');
      return;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = join(directory, `${sha256}.${randomUUID()}.tmp`);
    try {
      await durableWrite(temporary, bytes);
      await rename(temporary, destination);
      await syncDirectory(directory);
    } finally { await rm(temporary, { force: true }).catch(() => undefined); }
  }

  async editAssembly(input: EditAssemblyInput): Promise<ModelVersion> {
    await this.admit(input.sessionId);
    this.assertTurn(input.presentationTurn);
    assemblyId(input.jointId, 'jointId');
    if (!input.offsetB) throw new Error('The new joint offsetB placement is required');
    const offsetB = assemblyPlacement(input.offsetB);
    const parent = this.store.get(input.sessionId, input.versionId);
    assertAssembly(parent.inspection);
    const joint = parent.inspection.assembly.joints.find(joint => joint.jointId === input.jointId);
    if (!joint) throw new Error('Joint does not exist in the exact assembly version');
    const ref = input.selection;
    if (!ref?.instancePath) throw new Error('An exact assembly instance selection is required');
    assertGeometryReference(await this.getPreview(input.sessionId, input.versionId), ref);
    const instance = parent.inspection.assembly.instances.find(instance => instance.instancePath === ref.instancePath && instance.objectId === ref.objectId);
    if (!instance || ![joint.endpointA.instanceId, joint.endpointB.instanceId].includes(instance.instanceId)) throw new Error('Selection must identify an endpoint instance of the requested joint');
    return this.run({ sessionId: input.sessionId, modelId: parent.modelId, title: parent.title, parent,
      assemblyEdit: { jointId: input.jointId, offsetB, selection: ref }, presentationTurn: input.presentationTurn, signal: input.signal });
  }

  async exportModel(input: ExportModelInput): Promise<ModelExport> {
    await this.admit(input.sessionId);
    const parent = this.store.get(input.sessionId, input.versionId);
    const format = modelFormat(input.format);
    return this.track(this.executeExport(parent, format, input.signal));
  }

  private async executeExport(parent: StoredVersion, format: string, upstream?: AbortSignal): Promise<ModelExport> {
    const exportId = randomUUID();
    const jobDir = join(this.dataDir, 'jobs', exportId);
    const controller = new AbortController();
    const signal = upstream ? AbortSignal.any([controller.signal, upstream]) : controller.signal;
    signal.throwIfAborted();
    this.active.set(exportId, controller);
    this.store.startJob(exportId, parent.sessionId, { modelId: parent.modelId, baseVersionId: parent.versionId, operation: 'export' });
    let bridge: Bridge | undefined;
    try {
      await mkdir(jobDir, { recursive: true });
      const source = join(jobDir, 'model.FCStd');
      await durableWrite(source, await this.sourceBytes(parent));
      bridge = await (this.options.launch ?? launchBridge)({ executable: await this.executable(signal), bridgeDir: this.bridgeDir, jobDir, signal });
      await bridge.call('open_document', { path: source });
      const name = `${(parent.title.replace(/[^\p{L}\p{N}_.-]/gu, '_').slice(0, 80) || 'model')}-${parent.versionId.slice(0, 8)}.${extensions[format]}`;
      const path = join(jobDir, name);
      this.store.updateJob(exportId, { phase: 'exporting' });
      await bridge.call('export_model', { path, format });
      const bytes = await readFile(path);
      if (!bytes.length) throw new Error('FreeCAD produced an empty export');
      signal.throwIfAborted();
      const result: ModelExport = { exportId, sessionId: parent.sessionId, modelId: parent.modelId, versionId: parent.versionId,
        format, fileName: name, sha256: digest(bytes), byteLength: bytes.length };
      const stage = join(jobDir, 'export');
      const directory = join(this.dataDir, 'exports', exportId);
      await mkdir(stage, { recursive: true });
      await durableWrite(join(stage, name), bytes);
      await durableWrite(join(stage, 'manifest.json'), JSON.stringify(result));
      await syncDirectory(stage);
      await mkdir(dirname(directory), { recursive: true });
      signal.throwIfAborted();
      await rename(stage, directory);
      await syncDirectory(dirname(directory));
      this.store.finishJob(exportId, 'completed');
      return result;
    } catch (error) {
      this.store.finishJob(exportId, signal.aborted ? 'cancelled' : 'failed', message(error));
      throw error;
    } finally { await bridge?.close().catch(() => undefined); this.active.delete(exportId); }
  }

  async getExportFile(sessionId: string, exportId: string): Promise<{ path: string; fileName: string; mimeType: string }> {
    await this.admit(sessionId);
    if (!uuidPattern.test(exportId)) throw new Error('Invalid export identity');
    const directory = join(this.dataDir, 'exports', exportId);
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as ModelExport;
    if (manifest.sessionId !== sessionId || manifest.exportId !== exportId || basename(manifest.fileName) !== manifest.fileName) throw new Error('Export not found in this session');
    this.store.get(sessionId, manifest.versionId);
    const path = join(directory, manifest.fileName);
    if (await realpath(path) !== join(await realpath(this.dataDir), 'exports', exportId, manifest.fileName)
      || digest(await readFile(path)) !== manifest.sha256) throw new Error('Export failed its integrity check');
    return { path, fileName: manifest.fileName, mimeType: mimeTypes[manifest.format] ?? 'application/octet-stream' };
  }

  async getExportChunk(sessionId: string, exportId: string, offset: number): Promise<{ data: string; offset: number; total: number; eof: boolean; fileName: string; mimeType: string }> {
    await this.admit(sessionId);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid export chunk offset');
    const key = JSON.stringify([sessionId, exportId]);
    let verified = this.verifiedExports.get(key);
    if (!verified) {
      const file = await this.getExportFile(sessionId, exportId);
      const info = await stat(file.path);
      verified = { ...file, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
      // Retain only file identities, never complete exports in memory.
      if (this.verifiedExports.size >= 32) this.verifiedExports.delete(this.verifiedExports.keys().next().value!);
      this.verifiedExports.set(key, verified);
    }
    const handle = await open(verified.path, 'r');
    try {
      const info = await handle.stat();
      if (info.size !== verified.size || info.mtimeMs !== verified.mtimeMs || info.ctimeMs !== verified.ctimeMs) {
        this.verifiedExports.delete(key);
        throw new Error('Export changed after verification; download it again');
      }
      if (offset > info.size) throw new Error('Export chunk is beyond the end of the file');
      const bytes = Buffer.alloc(Math.min(64 * 1024, info.size - offset));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
      if (bytesRead !== bytes.length) throw new Error('Export file was truncated while downloading');
      return { data: bytes.toString('base64'), offset, total: info.size, eof: offset + bytesRead === info.size, fileName: verified.fileName, mimeType: verified.mimeType };
    } finally { await handle.close(); }
  }

  async listVersions(sessionId: string): Promise<ModelVersion[]> {
    await this.admit(sessionId); return this.store.list(sessionId);
  }
  async createDrawing(input: CreateDrawingInput): Promise<DrawingRecord> {
    await this.admit(input.sessionId);
    this.assertTurn(input.presentationTurn);
    validateDrawingInput(input);
    const source = this.store.get(input.sessionId, input.versionId);
    const preview = await this.getPreview(input.sessionId, input.versionId);
    if (!preview.meshes.length || preview.meshes.some(mesh => mesh.geometryKind === 'mesh')) throw new Error('TechDraw requires CAD geometry; mesh drawing is unsupported');
    this.assertSession(input.sessionId);
    const jobId = randomUUID(), controller = new AbortController();
    const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
    signal.throwIfAborted();
    this.active.set(jobId, controller);
    return this.track((async () => {
      try {
        return await executeDrawing({ dataDir: this.dataDir, store: this.store, source, preview, input, jobId, signal,
          launch: async (jobDir, signal) => (this.options.launch ?? launchBridge)({ executable: await this.executable(signal), bridgeDir: this.bridgeDir, jobDir, signal }) });
      } catch (error) {
        if (error instanceof DrawingPublicationDeferredError) this.recoveryWarnings.push(error.message);
        throw error;
      } finally { this.active.delete(jobId); }
    })());
  }
  async listDrawings(sessionId: string): Promise<DrawingRecord[]> {
    await this.admit(sessionId); return this.store.listDrawings(sessionId);
  }
  async getDrawing(sessionId: string, drawingId: string): Promise<DrawingRecord> {
    await this.admit(sessionId); return this.store.publicDrawing(this.store.getDrawing(sessionId, drawingId));
  }
  async getDrawingFile(sessionId: string, drawingId: string, format: DrawingFormat): Promise<{ path: string; fileName: string; mimeType: string; sha256: string }> {
    await this.admit(sessionId); return drawingFile(this.dataDir, this.store, sessionId, drawingId, format);
  }
  async getDrawingChunk(sessionId: string, drawingId: string, format: DrawingFormat, offset: number): Promise<{
    data: string; offset: number; total: number; eof: boolean; fileName: string; mimeType: string; sha256: string;
  }> {
    await this.admit(sessionId); drawingFormat(format);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid drawing chunk offset');
    const key = JSON.stringify([sessionId, drawingId, format]);
    let verified = this.verifiedDrawings.get(key);
    if (!verified) {
      const file = await this.getDrawingFile(sessionId, drawingId, format), info = await stat(file.path);
      verified = { ...file, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
      if (this.verifiedDrawings.size >= 32) this.verifiedDrawings.delete(this.verifiedDrawings.keys().next().value!);
      this.verifiedDrawings.set(key, verified);
    }
    const handle = await open(verified.path, 'r');
    try {
      const info = await handle.stat();
      if (info.size !== verified.size || info.mtimeMs !== verified.mtimeMs || info.ctimeMs !== verified.ctimeMs) {
        this.verifiedDrawings.delete(key); throw new Error('Drawing changed after verification; download it again');
      }
      if (offset > info.size) throw new Error('Drawing chunk is beyond the end of the file');
      const bytes = Buffer.alloc(Math.min(64 * 1024, info.size - offset));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
      if (bytesRead !== bytes.length) throw new Error('Drawing was truncated while downloading');
      return { data: bytes.toString('base64'), offset, total: info.size, eof: offset + bytesRead === info.size,
        fileName: verified.fileName, mimeType: verified.mimeType, sha256: verified.sha256 };
    } finally { await handle.close(); }
  }
  async getVersion(sessionId: string, versionId: string): Promise<ModelVersion> {
    await this.admit(sessionId); return this.store.publicVersion(this.store.get(sessionId, versionId));
  }
  async getPreview(sessionId: string, versionId: string): Promise<PreviewScene> {
    await this.admit(sessionId);
    return JSON.parse(await readFile(this.store.get(sessionId, versionId).previewPath, 'utf8')) as PreviewScene;
  }
  async listEditors(sessionId: string): Promise<EditorRecord[]> {
    await this.admit(sessionId);
    for (const editor of this.store.listEditors(sessionId)) {
      try { await this.refreshEditor(editor); }
      catch (error) { this.store.updateEditor(sessionId, editor.editId, { lastError: message(error) }); }
    }
    return this.store.listEditors(sessionId);
  }
  async listJobs(sessionId: string): Promise<JobRecord[]> {
    await this.admit(sessionId); return this.store.listJobs(sessionId);
  }
  async listEvents(sessionId: string, afterSequence = 0): Promise<ModelEvent[]> {
    await this.admit(sessionId); return this.store.listEvents(sessionId, afterSequence);
  }
  async cancelJob(sessionId: string, jobId: string): Promise<JobRecord> {
    await this.admit(sessionId);
    const job = this.store.getJob(sessionId, jobId);
    if (job.state === 'running' && job.operation === 'open-editor') throw new Error('人工编辑窗口不能作为建模任务终止，请在 FreeCAD 中自行关闭窗口。');
    this.active.get(job.jobId)?.abort(new Error('Task cancelled by user'));
    return this.store.getJob(sessionId, jobId);
  }
  async selectCurrent(sessionId: string, versionId: string, expectedCurrentVersionId: string | null, expectedEditorRevision?: number): Promise<ModelVersion> {
    await this.admit(sessionId);
    await this.syncEditors();
    const version = this.store.get(sessionId, versionId);
    if (this.modelLocks.has(version.modelId) || this.editorLocks.has(version.modelId)) throw new Error('模型正在处理，请等待完成后再选择保存的结果。');
    this.editorLocks.add(version.modelId);
    try {
      if (this.store.current(sessionId, version.modelId) !== expectedCurrentVersionId) throw new Error('Current version changed; refresh before choosing a version');
      if (this.store.listEditors(sessionId).some(editor => editor.modelId === version.modelId && editor.pendingSync)) {
        throw new Error('FreeCAD 正在同步之前选择的结果，请稍后再试。');
      }
      const editor = this.activeEditor(sessionId, version.modelId);
      if (editor) {
        if (expectedEditorRevision === undefined) throw new Error('请刷新 FreeCAD 编辑状态后再选择结果，避免覆盖新的手动修改。');
        return await this.track(this.replaceEditor(editor, version, expectedCurrentVersionId, expectedEditorRevision, false));
      }
      const selected = this.store.selectCurrent(sessionId, versionId, expectedCurrentVersionId);
      return selected;
    } finally { this.editorLocks.delete(version.modelId); }
  }

  async openEditor(sessionId: string, versionId: string): Promise<EditorRecord> {
    await this.admit(sessionId);
    await this.syncEditors();
    const parent = this.store.get(sessionId, versionId);
    if (this.editorLocks.has(parent.modelId)) throw new Error('An editor is already opening for this model');
    if (this.modelLocks.has(parent.modelId)) throw new Error('模型正在处理，请完成后再打开 FreeCAD。');
    const existing = this.activeEditor(sessionId, parent.modelId)
      ?? this.store.listEditors(sessionId).filter(editor => editor.modelId === parent.modelId).at(-1);
    if (existing?.pendingSync) throw new Error('FreeCAD 上一次同步尚未确认，请等待结果恢复后再打开。');
    if (existing && existing.state !== 'closed') return existing;
    const currentId = this.store.current(sessionId, parent.modelId);
    if (currentId !== versionId) throw new Error('请先将此历史版本设为当前模型，再打开 FreeCAD 编辑。');
    this.editorLocks.add(parent.modelId);
    const operation = this.launchEditor(parent, existing);
    return this.track(operation).finally(() => this.editorLocks.delete(parent.modelId));
  }

  private async launchEditor(parent: StoredVersion, existing?: EditorRecord): Promise<EditorRecord> {
    const editId = existing?.editId ?? randomUUID();
    const workspace = existing?.workspace ?? join(this.dataDir, 'editors', editId);
    const expectedCurrentVersionId = this.store.current(parent.sessionId, parent.modelId);
    const record: EditorRecord = { editId, sessionId: parent.sessionId, modelId: parent.modelId,
      baseVersionId: parent.versionId, expectedCurrentVersionId, advance: expectedCurrentVersionId === parent.versionId,
      workspace, createdAt: existing?.createdAt ?? new Date().toISOString(), state: 'opening',
      loadedVersionId: parent.versionId, modelSha256: parent.modelSha256 };
    const jobId = randomUUID();
    const controller = new AbortController();
    this.store.startJob(jobId, parent.sessionId, { modelId: parent.modelId, baseVersionId: parent.versionId, operation: 'open-editor' });
    if (existing) this.store.updateEditor(parent.sessionId, editId, { ...record, revision: undefined, dirty: undefined,
      pendingSync: undefined, lastError: undefined });
    else this.store.putEditor(record);
    let bridge: Bridge | undefined;
    let handedOff = false;
    try {
      const bytes = await this.sourceBytes(parent);
      await mkdir(workspace, { recursive: true });
      const path = join(workspace, 'model.FCStd');
      const stagedPath = join(workspace, `${randomUUID()}.FCStd`);
      await durableWrite(stagedPath, bytes);
      await rename(stagedPath, path);
      await syncDirectory(workspace);
      bridge = await (this.options.launch ?? launchBridge)({ executable: await this.executable(controller.signal),
        bridgeDir: this.bridgeDir, jobDir: workspace, mode: 'manual' });
      handedOff = true;
      if (!bridge.detach) throw new Error('FreeCAD bridge does not support independent manual editors');
      await bridge.call('open_document', { path });
      await bridge.call('start_manual_watch', { baseVersionId: parent.versionId });
      // Once the observer is installed this is a user-owned editing session.
      // Detach removes cancellation hooks; neither disposal nor a later task may kill it.
      await bridge.detach();
      this.store.updateEditor(parent.sessionId, editId, { state: 'open' });
      await this.refreshEditor(this.store.getEditor(parent.sessionId, editId));
      this.store.finishJob(jobId, 'completed');
      return this.store.getEditor(parent.sessionId, editId);
    } catch (error) {
      this.store.updateEditor(parent.sessionId, editId, { state: 'error', lastError: message(error) });
      this.store.finishJob(jobId, controller.signal.aborted ? 'cancelled' : 'failed', message(error));
      throw error;
    } finally {
      if (handedOff) await bridge?.detach?.().catch(() => undefined);
      else await bridge?.close().catch(() => undefined);
    }
  }

  private activeEditor(sessionId: string, modelId: string): EditorRecord | undefined {
    const editors = this.store.listEditors(sessionId).filter(editor => editor.modelId === modelId && editor.state !== 'closed');
    if (editors.length > 1) throw new Error('此模型有多个旧版 FreeCAD 窗口，请先保存并关闭多余窗口，再继续同步。');
    return editors[0];
  }

  private async refreshEditor(editor: EditorRecord): Promise<EditorRecord> {
    const state = await readEditorState(editor);
    if (!state) return editor;
    return this.store.updateEditor(editor.sessionId, editor.editId, { state: state.state,
      ...(state.revision === undefined ? {} : { revision: state.revision }),
      ...(state.dirty === undefined ? {} : { dirty: state.dirty }),
      ...(state.modelSha256 === undefined ? {} : { modelSha256: state.modelSha256 }),
      ...(state.error ? { lastError: state.error } : {}) });
  }

  private async finishEditorSync(editor: EditorRecord, receipt: EditorReceipt): Promise<ModelVersion | null> {
    const pending = editor.pendingSync!;
    if (receipt.status !== 'applied') {
      this.store.updateEditor(editor.sessionId, editor.editId, { pendingSync: undefined,
        lastError: receipt.error ?? 'FreeCAD 中的手动内容已变化，请查看冲突并重新选择要保存的结果。' });
      await this.refreshEditor(this.store.getEditor(editor.sessionId, editor.editId));
      return null;
    }
    if ((receipt.versionId ?? receipt.baseVersionId) !== pending.versionId || receipt.revision === undefined || receipt.modelSha256 === undefined) {
      throw new Error('FreeCAD synchronization receipt is missing the saved model identity');
    }
    const version = this.store.get(editor.sessionId, pending.versionId);
    if (receipt.modelSha256 !== version.modelSha256 || !Number.isSafeInteger(receipt.revision) || receipt.revision <= pending.expectedRevision) {
      throw new Error('FreeCAD synchronization receipt does not match the saved model');
    }
    const current = this.store.current(editor.sessionId, editor.modelId);
    if (current !== pending.expectedCurrentVersionId) {
      // A recovered GUI receipt is evidence of what is open, never permission to overwrite a newer head.
      // Release the old intent so a fresh user choice can reconcile both sides using the latest CAS values.
      this.store.updateEditor(editor.sessionId, editor.editId, { loadedVersionId: version.versionId, baseVersionId: version.versionId,
        revision: receipt.revision, modelSha256: receipt.modelSha256, dirty: false, advance: false,
        expectedCurrentVersionId: current, pendingSync: undefined,
        lastError: 'FreeCAD 已加载结果，但当前模型在同步期间发生变化；请重新选择要保留的结果。' });
      await this.refreshEditor(this.store.getEditor(editor.sessionId, editor.editId));
      return null;
    }
    const selected = this.store.completeEditorSync(editor.sessionId, editor.editId, pending.commandId, receipt.revision, receipt.modelSha256);
    await this.refreshEditor(this.store.getEditor(editor.sessionId, editor.editId));
    return selected;
  }

  private async replaceEditor(initial: EditorRecord, version: StoredVersion, expectedCurrentVersionId: string | null,
    expectedRevision: number, automatic: boolean): Promise<ModelVersion> {
    const editor = await this.refreshEditor(initial);
    if (editor.pendingSync) throw new Error('FreeCAD 上一次同步尚未确认，请等待同步完成。');
    if (editor.state !== 'open' || editor.revision === undefined || editor.dirty === undefined || !editor.modelSha256) {
      throw new Error('FreeCAD 编辑窗口尚未支持同步。请保存并关闭该窗口，再从模型预览重新打开。');
    }
    if (editor.revision !== expectedRevision) throw new Error('FreeCAD 中的手动内容已变化，请刷新后重新选择要保存的结果。');
    if (!automatic && editor.dirty && version.versionId === expectedCurrentVersionId) {
      throw new Error('FreeCAD 还有未保存的手动修改。请先在 FreeCAD 保存，待预览更新后再选择保留手动结果。');
    }
    if (automatic && (editor.dirty || editor.baseVersionId !== expectedCurrentVersionId
      || editor.modelSha256 !== this.store.get(editor.sessionId, editor.baseVersionId).modelSha256)) {
      throw new Error('检测到手动修改与 Agent 结果冲突，请选择保留手动结果或 Agent 结果。');
    }
    if (this.store.current(editor.sessionId, editor.modelId) !== expectedCurrentVersionId) throw new Error('Current version changed; refresh before choosing a version');
    const bytes = await this.sourceBytes(version);
    const pendingSync = synchronizationIntent(version.versionId, expectedCurrentVersionId, expectedRevision,
      automatic, this.options.editorSyncTimeoutMs ?? 8000);
    const pending = this.store.updateEditor(editor.sessionId, editor.editId, { pendingSync });
    // Persist intent before publishing a command: an applied GUI replacement remains recoverable even if DSH exits before SQLite commits.
    await sendEditorReplacement(pending, bytes, version.modelSha256);
    const receipt = await waitEditorReceipt(pending);
    if (!receipt) {
      const error = 'FreeCAD 尚未确认同步，结果已保留；请等待编辑窗口响应后重试。';
      this.store.updateEditor(editor.sessionId, editor.editId, { lastError: error });
      throw new Error(error);
    }
    const selected = await this.finishEditorSync(pending, receipt);
    if (!selected) throw new Error(this.store.getEditor(editor.sessionId, editor.editId).lastError);
    return selected;
  }

  private async recoverEditorSync(editor: EditorRecord): Promise<boolean> {
    if (!editor.pendingSync) return true;
    const receipt = await readEditorReceipt(editor);
    if (receipt) {
      await this.finishEditorSync(editor, receipt);
      return true;
    }
    // A crash before command publication cannot have changed the GUI. An expired command is left for the GUI to reject and acknowledge.
    if (Date.now() > Date.parse(editor.pendingSync.expiresAt)) {
      const commandPath = join(editor.workspace, 'commands', `${editor.pendingSync.commandId}.json`);
      if (editor.state === 'closed') {
        // A closed observer cannot apply a late command; retain its file for diagnostics but exclude it from future launches.
        await rename(commandPath, `${commandPath}.expired`).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
        this.store.updateEditor(editor.sessionId, editor.editId, { pendingSync: undefined,
          lastError: 'FreeCAD 在确认同步前已关闭，结果已保留，请重新选择要保存的版本。' });
        return true;
      }
      try { await stat(commandPath); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        this.store.updateEditor(editor.sessionId, editor.editId, { pendingSync: undefined, lastError: '上一次同步在发出前中断，模型结果已保留，请重新选择。' });
        return true;
      }
    }
    return false;
  }

  /** Saved snapshots are durable even while DSH is stopped. Only these bytes are imported. */
  async syncEditors(): Promise<void> {
    if (this.disposed) return;
    await this.ready;
    if (this.disposed) return;
    if (this.scanning) return this.scanning;
    this.scanning = this.scanEditors().finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  private async scanEditors(): Promise<void> {
    for (const editor of this.store.listEditors()) {
      if (this.disposed) break;
      if (this.deferredEditors.has(editor.editId) || this.editorLocks.has(editor.modelId)) continue;
      try {
        await this.refreshEditor(editor);
        if (!await this.recoverEditorSync(this.store.getEditor(editor.sessionId, editor.editId))) continue;
        let entries: string[];
        try { entries = await readdir(join(editor.workspace, 'saves')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        const saves: SavedSnapshot[] = [];
        for (const saveId of entries.filter(name => uuidPattern.test(name))) {
          if (this.store.getSaveResult(editor.editId, saveId) || this.deferredSaves.has(`${editor.editId}/${saveId}`)) continue;
          try {
            const snapshot = JSON.parse(await readFile(join(editor.workspace, 'saves', saveId, 'snapshot.json'), 'utf8')) as SavedSnapshot;
            if (snapshot.schemaVersion !== 1 || snapshot.saveId !== saveId || !/^[a-f0-9]{64}$/.test(snapshot.modelSha256) || !Number.isFinite(Date.parse(snapshot.createdAt))
              || (snapshot.baseVersionId !== undefined && !uuidPattern.test(snapshot.baseVersionId))
              || (snapshot.revision !== undefined && (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0))) throw new Error('Invalid manual save manifest');
            saves.push(snapshot);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              this.store.markSaveFailed(editor.editId, saveId, message(error));
              this.store.updateEditor(editor.sessionId, editor.editId, { lastError: message(error) });
            }
          }
        }
        saves.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.saveId.localeCompare(b.saveId));
        for (const save of saves) {
          if (this.disposed) break;
          await this.importManualSave(this.store.getEditor(editor.sessionId, editor.editId), save);
          if (this.deferredEditors.has(editor.editId)) break;
        }
      } catch (error) { this.store.updateEditor(editor.sessionId, editor.editId, { lastError: message(error) }); }
    }
  }

  private async importManualSave(editor: EditorRecord, save: SavedSnapshot): Promise<void> {
    const staleEditorSave = save.baseVersionId !== undefined && save.baseVersionId !== (editor.loadedVersionId ?? editor.baseVersionId);
    const baseVersionId = staleEditorSave ? save.baseVersionId! : editor.baseVersionId;
    const jobId = randomUUID();
    const jobDir = join(this.dataDir, 'jobs', jobId);
    const versionId = randomUUID();
    const controller = new AbortController();
    this.active.set(jobId, controller);
    this.store.startJob(jobId, editor.sessionId, { modelId: editor.modelId, baseVersionId, operation: 'manual-save' });
    let bridge: Bridge | undefined;
    let published = false;
    try {
      const source = join(editor.workspace, 'saves', save.saveId, 'model.FCStd');
      if (await realpath(source) !== join(await realpath(this.dataDir), 'editors', editor.editId, 'saves', save.saveId, 'model.FCStd')) throw new Error('Manual snapshots cannot be symbolic links');
      const bytes = await readFile(source);
      if (digest(bytes) !== save.modelSha256) throw new Error('Manual save failed its integrity check');
      await mkdir(jobDir, { recursive: true });
      const path = join(jobDir, 'model.FCStd');
      await durableWrite(path, bytes);
      bridge = await (this.options.launch ?? launchBridge)({ executable: await this.executable(controller.signal), bridgeDir: this.bridgeDir, jobDir, signal: controller.signal });
      this.store.updateJob(jobId, { phase: 'checking' });
      await bridge.call('open_document', { path });
      const inspection = await bridge.call<ModelInspection>('inspect');
      assertInspection(inspection);
      const preview = await bridge.call<PreviewScene>('preview', { modelId: editor.modelId, versionId });
      assertPreview(preview, editor.modelId, versionId, inspection);
      controller.signal.throwIfAborted();
      const parent = this.store.get(editor.sessionId, baseVersionId);
      if (parent.modelId !== editor.modelId) throw new Error('Manual save base belongs to another model');
      await this.publishFiles({ modelId: editor.modelId, versionId, sessionId: editor.sessionId,
        parentVersionId: baseVersionId, title: parent.title, source: 'manual', createdAt: save.createdAt, inspection,
        ...(parent.presentationTurn === undefined ? {} : { presentationTurn: parent.presentationTurn }) },
        bytes, preview, jobDir, editor.expectedCurrentVersionId, editor.advance,
        { jobId, eventKind: 'manual', editId: editor.editId, saveId: save.saveId,
          ...(staleEditorSave ? { staleEditorSave: true } : {}),
          ...((staleEditorSave || !editor.advance) ? { forceConflict: true } : {}) }, controller.signal);
      published = true;
    } catch (error) {
      if (!published && !(error instanceof PublicationDeferredError)) {
        this.store.finishJob(jobId, controller.signal.aborted ? 'cancelled' : 'failed', message(error));
        // Host shutdown is recoverable. An explicit cancellation or invalid save is not replayed.
        if (!this.disposed) this.store.markSaveFailed(editor.editId, save.saveId, message(error));
        this.store.updateEditor(editor.sessionId, editor.editId, { lastError: message(error) });
      } else if (error instanceof PublicationDeferredError) {
        this.deferredSaves.add(`${editor.editId}/${save.saveId}`);
        this.deferredEditors.add(editor.editId);
        this.recoveryWarnings.push(message(error));
        this.store.updateEditor(editor.sessionId, editor.editId, { lastError: message(error) });
      }
    } finally {
      await bridge?.close().catch(() => undefined);
      this.active.delete(jobId);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.installationController.abort();
    for (const controller of this.active.values()) controller.abort(new Error('FreeCAD host is stopping'));
    await Promise.allSettled([this.ready, ...this.pending, ...(this.scanning ? [this.scanning] : []), ...(this.installation ? [this.installation] : [])]);
    this.store.close();
  }

  private async admit(sessionId: string): Promise<void> {
    this.assertSession(sessionId);
    await this.ready;
    this.assertSession(sessionId);
  }

  private assertSession(sessionId: string): void {
    if (this.disposed) throw new Error('FreeCAD service has been disposed');
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 512) throw new Error('A valid session is required');
  }
  private assertTurn(turn: number | undefined): void {
    if (turn !== undefined && (!Number.isSafeInteger(turn) || turn < 0)) throw new Error('A valid conversation turn is required');
  }
  private async track<T>(operation: Promise<T>): Promise<T> {
    this.pending.add(operation);
    try { return await operation; } finally { this.pending.delete(operation); }
  }
  private async run(input: TaskInput): Promise<ModelVersion> {
    if (this.modelLocks.has(input.modelId)) throw new Error('A task is already running for this model. Wait for it to finish.');
    this.modelLocks.add(input.modelId);
    try { return await this.track(this.execute(input)); }
    finally { this.modelLocks.delete(input.modelId); }
  }
  private async sourceBytes(parent: StoredVersion): Promise<Buffer> {
    const bytes = await readFile(parent.modelPath);
    if (digest(bytes) !== parent.modelSha256) throw new Error('Source version failed its integrity check');
    return bytes;
  }

  private async execute(input: TaskInput): Promise<ModelVersion> {
    const jobId = randomUUID();
    const versionId = randomUUID();
    const jobDir = join(this.dataDir, 'jobs', jobId);
    const controller = new AbortController();
    const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
    signal.throwIfAborted();
    const expectedCurrent = this.store.current(input.sessionId, input.modelId);
    const advance = !input.parent || expectedCurrent === input.parent.versionId;
    this.active.set(jobId, controller);
    this.store.startJob(jobId, input.sessionId, { modelId: input.modelId, baseVersionId: input.parent?.versionId ?? null,
      operation: input.partDesign ? 'create-part' : input.assembly ? 'create-assembly' : input.assemblyEdit ? 'edit-assembly' : input.importedFrom ? 'import' : input.operation ? input.operation.kind : input.parent ? 'change-hole' : 'create-bracket' });
    let bridge: Bridge | undefined;
    let committed = false;
    let ownsEditorLock = false;
    try {
      const source = input.parent ? await this.sourceBytes(input.parent) : undefined;
      const executable = await this.executable(signal);
      let modelPath = '';
      let attemptDirectory = '';
      await mkdir(jobDir, { recursive: true });
      const start = async (attempt: number) => {
        signal.throwIfAborted();
        attemptDirectory = join(jobDir, `attempt-${attempt}`);
        await mkdir(attemptDirectory, { recursive: true });
        modelPath = join(attemptDirectory, 'model.FCStd');
        bridge = await (this.options.launch ?? launchBridge)({ executable, bridgeDir: this.bridgeDir, jobDir: attemptDirectory, signal });
        this.store.updateJob(jobId, { phase: 'modeling' });
        if (source) {
          await durableWrite(modelPath, source);
          await bridge.call('open_document', { path: modelPath });
          if (input.assemblyEdit) await bridge.call('edit_assembly', input.assemblyEdit);
          else if (input.operation) await bridge.call('edit_model', { operation: input.operation });
          else await bridge.call('set_hole_diameter', { diameter: input.parameters!.holeDiameter });
        } else if (input.partDesign) {
          await bridge.call('create_part', { design: input.partDesign, label: input.title, outputPath: modelPath });
        } else if (input.assembly) {
          const sourceDirectory = join(attemptDirectory, 'parts');
          await mkdir(sourceDirectory, { recursive: true });
          const paths = new Map<string, string>();
          const parts = [];
          for (const part of input.assembly.parts) {
            signal.throwIfAborted();
            let path = paths.get(part.sourceSha256);
            if (!path) {
              path = join(sourceDirectory, `${part.sourceSha256}.FCStd`);
              await durableWrite(path, part.bytes); paths.set(part.sourceSha256, path);
            }
            const { bytes: _bytes, ...metadata } = part;
            parts.push({ ...metadata, path });
          }
          await bridge.call('create_assembly', { parts, groundedInstanceId: input.assembly.groundedInstanceId,
            joints: input.assembly.joints, output: modelPath });
        } else if (input.importedFrom && input.importBytes) {
          const importPath = join(attemptDirectory, `source.${extensions[input.importedFrom.format]}`);
          await durableWrite(importPath, input.importBytes);
          await bridge.call('import_model', { path: importPath, format: input.importedFrom.format, label: input.title, output: modelPath });
        } else await bridge.call('create_bracket', { ...input.parameters, outputPath: modelPath });
      };
      const inspectSaved = async () => {
        signal.throwIfAborted();
        this.store.updateJob(jobId, { phase: 'checking' });
        await bridge!.call('save', { path: modelPath });
        await bridge!.call('close_document');
        await bridge!.call('open_document', { path: modelPath });
        const report = await bridge!.call<ModelInspection>('inspect');
        assertInspection(report, input.parameters);
        if (input.partDesign) assertPartDesignInspection(report, input.partDesign);
        if (input.operation && input.parent) assertOperationResult(input.parent.inspection, report, input.operation);
        if (input.assembly) assertAssemblyResult(report, { groundedInstanceId: input.assembly.groundedInstanceId,
          instances: input.assembly.parts, joints: input.assembly.joints });
        if (input.assemblyEdit && input.parent?.inspection.assembly) {
          const expected = input.parent.inspection.assembly;
          assertAssemblyResult(report, { ...expected, joints: expected.joints.map(joint => joint.jointId === input.assemblyEdit!.jointId
            ? { ...joint, offsetB: input.assemblyEdit!.offsetB } : joint) });
        }
        return report;
      };
      let inspection: ModelInspection | undefined;
      // Two bounded repairs: recompute the current document, then rebuild from the immutable source.
      // Authentication/protocol/path errors and cancellation are never retried.
      for (let attempt = 1; attempt <= 3; attempt++) {
        this.store.updateJob(jobId, { attempt, phase: attempt === 1 ? 'preparing' : 'repairing' });
        try {
          if (attempt === 1) await start(attempt);
          else if (attempt === 2 && bridge) await bridge.call('recompute_document');
          else { await bridge?.close().catch(() => undefined); bridge = undefined; await start(attempt); }
          inspection = await inspectSaved();
          break;
        } catch (error) {
          signal.throwIfAborted();
          const recoverable = error instanceof BridgeRpcError ? [-32000, -32014, -32015].includes(error.code)
            : /geometry|recompute|valid single solid|Unexpected parameter|Measured hole/i.test(message(error));
          const canRebuild = attempt === 2 && error instanceof BridgeRpcError && [-32010, -32601].includes(error.code);
          // Imported documents and arbitrary edits never receive bracket-specific repairs.
          if (!input.parameters || attempt === 3 || (!recoverable && !canRebuild)) throw error;
          this.store.updateJob(jobId, { phase: 'repairing', error: message(error) });
        }
      }
      if (!inspection) throw new Error('Model inspection did not complete');
      const preview = await bridge!.call<PreviewScene>('preview', { modelId: input.modelId, versionId });
      assertPreview(preview, input.modelId, versionId, inspection);
      signal.throwIfAborted();
      await this.syncEditors();
      const editors = this.store.listEditors(input.sessionId).filter(editor => editor.modelId === input.modelId && editor.state !== 'closed');
      const editor = editors[0];
      const hadConflict = this.store.hasUnresolvedConflict(input.modelId);
      if (editor && !this.editorLocks.has(input.modelId)) { this.editorLocks.add(input.modelId); ownsEditorLock = true; }
      let version = await this.publishFiles({ modelId: input.modelId, versionId, sessionId: input.sessionId,
        parentVersionId: input.parent?.versionId ?? null, title: input.title, createdAt: new Date().toISOString(),
        source: input.importedFrom ? 'import' : 'agent', inspection,
        ...(input.importedFrom ? { importedFrom: input.importedFrom } : {}),
        ...(input.presentationTurn === undefined ? {} : { presentationTurn: input.presentationTurn }) }, await readFile(modelPath), preview, jobDir, expectedCurrent, advance,
        { jobId, eventKind: input.importedFrom ? 'import' : 'agent', ...(editor ? { forceConflict: true } : {}) }, signal);
      committed = true;
      if (editor && ownsEditorLock && editors.length === 1 && !hadConflict && advance
        && this.store.current(input.sessionId, input.modelId) === expectedCurrent) {
        try {
          const live = await this.refreshEditor(editor);
          if (live.revision === undefined) throw new Error('请保存并关闭旧版 FreeCAD 编辑窗口，再从当前模型重新打开以启用同步。');
          version = await this.replaceEditor(live, this.store.get(input.sessionId, versionId), expectedCurrent, live.revision, true);
        } catch (error) {
          this.store.updateEditor(editor.sessionId, editor.editId, { lastError: message(error) });
          // Valid Agent output is retained as a pending choice. Never report the old editor as synchronized.
          version = this.store.publicVersion(this.store.get(input.sessionId, versionId));
        }
      }
      return version;
    } catch (error) {
      if (!committed && !(error instanceof PublicationDeferredError)) this.store.finishJob(jobId, signal.aborted ? 'cancelled' : 'failed', message(error));
      if (error instanceof PublicationDeferredError) this.recoveryWarnings.push(message(error));
      throw error;
    } finally {
      await bridge?.close().catch(() => undefined);
      this.active.delete(jobId);
      if (ownsEditorLock) this.editorLocks.delete(input.modelId);
      if (committed) await rm(join(jobDir, 'model.FCStd'), { force: true }).catch(() => undefined);
    }
  }

  private async publishFiles(version: Omit<StoredVersion, 'modelPath' | 'previewPath' | 'modelSha256'>,
    bytes: Buffer, preview: PreviewScene, jobDir: string, expectedCurrent: string | null, advance: boolean,
    context: Publication['context'], signal: AbortSignal): Promise<ModelVersion> {
    const stage = join(jobDir, 'publish');
    const destination = join(this.dataDir, 'versions', version.versionId);
    const stored: StoredVersion = { ...version, modelPath: join(destination, 'model.FCStd'),
      previewPath: join(destination, 'preview.json'), modelSha256: digest(bytes) };
    const previewBytes = Buffer.from(JSON.stringify(preview));
    const inspectionBytes = Buffer.from(JSON.stringify(version.inspection));
    const manifest: Publication = { schemaVersion: 1, version: stored, expectedCurrent, advance, context,
      previewSha256: digest(previewBytes), inspectionSha256: digest(inspectionBytes) };
    this.store.updateJob(context.jobId, { phase: 'publishing' });
    await mkdir(stage, { recursive: true });
    await durableWrite(join(stage, 'model.FCStd'), bytes);
    await durableWrite(join(stage, 'preview.json'), previewBytes);
    await durableWrite(join(stage, 'inspection.json'), inspectionBytes);
    await durableWrite(join(stage, 'manifest.json'), JSON.stringify(manifest));
    await syncDirectory(stage);
    await mkdir(dirname(destination), { recursive: true });
    signal.throwIfAborted();
    // The directory rename is the durable decision to publish. Recovery only replays
    // validated publications past this boundary, never CAD execution or partial work.
    await rename(stage, destination);
    try {
      await syncDirectory(dirname(destination));
      await syncDirectory(this.dataDir);
      return this.store.publish(stored, expectedCurrent, advance, context);
    } catch (error) { throw new PublicationDeferredError(error); }
  }

  private async recoverPublications(): Promise<void> {
    let entries: string[];
    try { entries = await readdir(join(this.dataDir, 'versions')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const pending = new Map<string, Publication>();
    for (const id of entries.filter(name => uuidPattern.test(name))) {
      const directory = join(this.dataDir, 'versions', id);
      try {
        let manifest: Publication;
        try { manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as Publication; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        const v = manifest.version;
        if (manifest.schemaVersion !== 1 || v.versionId !== id || v.modelPath !== join(directory, 'model.FCStd') || v.previewPath !== join(directory, 'preview.json')) throw new Error('Invalid publication recovery manifest');
        try { this.store.get(v.sessionId, id); continue; } catch { /* not committed */ }
        const job = this.store.getJob(v.sessionId, manifest.context.jobId);
        if (job.state !== 'interrupted') continue;
        if (await realpath(v.modelPath) !== join(await realpath(this.dataDir), 'versions', id, 'model.FCStd') || digest(await readFile(v.modelPath)) !== v.modelSha256) throw new Error('Recovered publication failed its integrity check');
        const preview = await readFile(v.previewPath);
        const inspection = await readFile(join(directory, 'inspection.json'));
        if (digest(preview) !== manifest.previewSha256 || digest(inspection) !== manifest.inspectionSha256 || digest(Buffer.from(JSON.stringify(v.inspection))) !== manifest.inspectionSha256) throw new Error('Recovered preview or inspection failed its integrity check');
        assertInspection(v.inspection);
        assertPreview(JSON.parse(preview.toString('utf8')) as PreviewScene, v.modelId, id, v.inspection);
        pending.set(id, manifest);
      } catch (error) {
        this.recoveryWarnings.push(`Publication ${id}: ${message(error)}`);
      }
    }
    // A publication may depend on another recovered version. UUID directory
    // order does not encode lineage, so drain ready parents before children.
    while (pending.size) {
      let progressed = false;
      for (const [id, manifest] of pending) {
        const parent = manifest.version.parentVersionId;
        if (parent && pending.has(parent)) continue;
        try { this.store.publish(manifest.version, manifest.expectedCurrent, manifest.advance, { ...manifest.context, recovery: true }); }
        catch (error) { this.recoveryWarnings.push(`Publication ${id}: ${message(error)}`); }
        pending.delete(id); progressed = true;
      }
      if (!progressed) {
        this.recoveryWarnings.push('Publication recovery contains an unresolved version dependency');
        break;
      }
    }
  }
}

export function validateOperation(value: ModelOperation): void {
  if (!value || typeof value !== 'object' || typeof value.objectId !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.objectId)) throw new Error('A valid target objectId is required');
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1e7;
  const vector = (v: unknown): v is number[] => Array.isArray(v) && v.length === 3 && v.every(finite);
  if (value.kind === 'set-property') {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.property) || !finite(value.value)) throw new Error('A numeric property name and finite value are required');
  } else if (value.kind === 'translate') {
    if (!vector(value.vector)) throw new Error('Translation requires three finite millimeter coordinates');
  } else if (value.kind === 'cut-cylinder') {
    if (!finite(value.diameter) || value.diameter <= 0 || !finite(value.depth) || value.depth <= 0 || !vector(value.position) || !vector(value.direction) || Math.hypot(...value.direction) < 1e-9) throw new Error('Cylinder dimensions and direction must be positive and nonzero');
  } else if (value.kind === 'scale-mesh') {
    if (!finite(value.factor) || value.factor <= 0 || value.factor > 1000) throw new Error('Mesh scale must be greater than zero and no larger than 1000');
  } else if (value.kind === 'fillet' || value.kind === 'chamfer') {
    if (!finite(value.size) || value.size <= 0 || value.size > 10000 || !Array.isArray(value.edges) || value.edges.length < 1 || value.edges.length > 64
      || value.edges.some(edge => typeof edge !== 'string' || !/^Edge[1-9]\d*$/.test(edge)) || new Set(value.edges).size !== value.edges.length) throw new Error('Fillet and chamfer require a positive size and 1–64 distinct exact EdgeN identities');
  } else if (value.kind === 'add-feature') {
    if (!value.feature || !['pad', 'pocket'].includes(value.feature.kind)) throw new Error('Additional features must be a structured pad or pocket');
  } else throw new Error('Unsupported model operation');
}

export function assertOperationResult(before: ModelInspection, after: ModelInspection, operation: ModelOperation): void {
  const close = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-5 * Math.max(1, Math.abs(b));
  if (before.partDesign) {
    const next = after.partDesign;
    if (!next || next.parameters.length !== before.partDesign.parameters.length || next.bodies.length !== before.partDesign.bodies.length) throw new Error('Editing lost the native parametric feature tree');
    for (const parameter of before.partDesign.parameters) {
      const current = next.parameters.find(candidate => candidate.objectId === parameter.objectId && candidate.name === parameter.name);
      const expected = operation.kind === 'set-property' && operation.objectId === parameter.objectId && operation.property === parameter.name ? operation.value : parameter.value;
      if (!current || !close(current.value, expected)) throw new Error('An unrelated design parameter changed during the edit');
    }
    for (const body of before.partDesign.bodies) {
      const current = next.bodies.find(candidate => candidate.objectId === body.objectId);
      const appending = (operation.kind === 'fillet' || operation.kind === 'chamfer' || operation.kind === 'add-feature') && body.tipObjectId === operation.objectId;
      const newType = operation.kind === 'add-feature' ? (operation.feature.kind === 'pad' ? 'PartDesign::Pad' : 'PartDesign::Pocket')
        : operation.kind === 'fillet' ? 'PartDesign::Fillet' : 'PartDesign::Chamfer';
      if (!current || current.features.length !== body.features.length + (appending ? 1 : 0)
        || body.features.some((feature, index) => feature.objectId !== current.features[index].objectId || feature.typeId !== current.features[index].typeId)
        || (!appending && current.tipObjectId !== body.tipObjectId)
        || (appending && current.features.at(-1)!.typeId !== newType)) throw new Error('Editing changed an unrelated native feature or body');
    }
  }
  const oldObject = before.objects?.find(object => object.objectId === operation.objectId);
  const newObject = after.objects?.find(object => object.objectId === operation.objectId);
  if (operation.kind === 'set-property') {
    const property = after.editableProperties?.find(property => property.objectId === operation.objectId && property.name === operation.property);
    if (!property || !close(property.value, operation.value)) throw new Error('Saved parameter differs from the requested value');
  } else if (operation.kind === 'cut-cylinder') {
    if (!(after.geometry.volume < before.geometry.volume - 1e-7)) throw new Error('The cylinder did not remove material from the model');
  } else if (operation.kind === 'fillet' || operation.kind === 'chamfer') {
    const check = after.checks.find(check => check.name === `requested-${operation.kind}` && check.passed
      && (check.actual as { baseObjectId?: string } | undefined)?.baseObjectId === operation.objectId);
    const result = check?.actual as { objectId?: string; baseObjectId?: string; edges?: string[]; size?: number } | undefined;
    if (!result || result.baseObjectId !== operation.objectId || !Array.isArray(result.edges) || result.edges.length !== operation.edges.length
      || result.edges.some((edge, index) => edge !== operation.edges[index]) || typeof result.size !== 'number' || !close(result.size, operation.size)) throw new Error('Saved native edge treatment differs from the request');
    const replacement = after.objects?.find(object => object.objectId === result.objectId);
    if (!replacement || replacement.kind !== 'shape' || replacement.solidCount !== 1 || !replacement.dependencies?.includes(operation.objectId)
      || after.geometry.solidCount !== before.geometry.solidCount || Math.abs(after.geometry.volume - before.geometry.volume) <= 1e-7) throw new Error('Native edge treatment did not preserve the solid and source dependency');
  } else if (operation.kind === 'add-feature') {
    const check = after.checks.find(check => check.name === 'requested-add-feature' && check.passed
      && (check.actual as { baseObjectId?: string } | undefined)?.baseObjectId === operation.objectId);
    const result = check?.actual as { objectId?: string; baseObjectId?: string; kind?: string; length?: number; z?: number } | undefined;
    const parameters = new Map(before.partDesign?.parameters.map(parameter => [parameter.name, parameter.value]));
    if (!result || result.objectId !== operation.feature.id || result.kind !== operation.feature.kind
      || typeof result.length !== 'number' || !close(result.length, evaluateDimension(operation.feature.length, parameters))
      || typeof result.z !== 'number' || !close(result.z, evaluateDimension(operation.feature.z, parameters))) throw new Error('Saved native feature dimensions differ from the request');
    const replacement = after.objects?.find(object => object.objectId === operation.feature.id);
    const materialDelta = after.geometry.volume - before.geometry.volume;
    if (!replacement || replacement.kind !== 'shape' || replacement.solidCount !== 1 || !replacement.dependencies?.includes(operation.objectId)
      || after.geometry.solidCount !== before.geometry.solidCount
      || (operation.feature.kind === 'pad' ? materialDelta <= 1e-7 : materialDelta >= -1e-7)) throw new Error('Additional feature did not change material or preserve the source solid as requested');
  } else {
    if (!oldObject?.bounds || !newObject?.bounds) throw new Error('Edited object has no measurable bounds');
    for (let axis = 0; axis < 3; axis++) {
      if (operation.kind === 'translate') {
        if (!(['min', 'max'] as const).every(end => close(newObject.bounds![end][axis], oldObject.bounds![end][axis] + operation.vector[axis]))) throw new Error('Saved object was not translated as requested');
      } else if (operation.kind === 'scale-mesh' && !close(newObject.bounds.max[axis] - newObject.bounds.min[axis], (oldObject.bounds.max[axis] - oldObject.bounds.min[axis]) * operation.factor)) throw new Error('Saved mesh was not scaled as requested');
    }
  }
  if (operation.kind !== 'set-property') {
    for (const object of before.objects ?? []) {
      if (object.objectId === operation.objectId) continue;
      const current = after.objects?.find(candidate => candidate.objectId === object.objectId);
      if (!current || (object.volume !== undefined && (current.volume === undefined || !close(current.volume, object.volume)))
        || (object.bounds && (!current.bounds || !(['min', 'max'] as const).every(end => object.bounds![end].every((n, axis) => close(n, current.bounds![end][axis])))))) {
        throw new Error('An unrelated object changed during the edit');
      }
    }
  }
}

export function assertInspection(value: ModelInspection, expected?: BracketParameters): void {
  if (!value?.geometry?.valid || !value.checks?.length || value.checks.some(check => !check.passed)) throw new Error('FreeCAD geometry checks failed');
  if (value.kind === 'document' || value.kind === 'assembly') {
    const box = value.geometry.bounds;
    if (!value.objects?.length || !Number.isFinite(value.geometry.volume) || value.geometry.volume < 0
      || !box || ![box.min, box.max].every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite))
      || box.min.some((n, axis) => n > box.max[axis])) throw new Error('Document geometry or bounds are invalid');
    if (expected) throw new Error('Bracket operation returned an incompatible document');
    if (value.kind === 'assembly') assertAssembly(value);
    if (value.partDesign) assertPartDesignInspection(value);
    return;
  }
  expected ??= value.parameters ? validateParameters(value.parameters) : undefined;
  if (!expected || !value.parameters) throw new Error('Model inspection lacks supported geometry');
  if (!value?.geometry?.valid || value.geometry.solidCount !== 1 || !Number.isFinite(value.geometry.volume) || value.geometry.volume <= 0) {
    throw new Error('Result is not a valid single solid');
  }
  if (!value.checks?.length || value.checks.some(check => !check.passed)) throw new Error('FreeCAD geometry checks failed');
  for (const key of Object.keys(expected) as (keyof BracketParameters)[]) {
    if (!Number.isFinite(value.parameters[key]) || Math.abs(value.parameters[key] - expected[key]) > 1e-6) throw new Error(`Unexpected parameter change: ${key}`);
  }
  if (value.geometry.holeDiameter === null || !Number.isFinite(value.geometry.holeDiameter) || Math.abs(value.geometry.holeDiameter - expected.holeDiameter) > 1e-6) throw new Error('Measured hole diameter differs from the request');
}

export function assertPreview(scene: PreviewScene, modelId: string, versionId: string, inspection: ModelInspection): void {
  if (scene?.schemaVersion !== 1 || scene.modelId !== modelId || scene.versionId !== versionId || scene.units !== 'mm' || !scene.meshes?.length) {
    throw new Error('Preview identity or geometry is missing');
  }
  const identities = new Set<string>();
  for (const mesh of scene.meshes) {
    const identity = JSON.stringify([mesh.objectId, mesh.instancePath ?? null]);
    if (identities.has(identity)) throw new Error('Preview has duplicate object/instance identity');
    identities.add(identity);
    if (mesh.positions.length % 3 || mesh.indices.length % 3 || !mesh.indices.length || !mesh.positions.every(Number.isFinite)) throw new Error('Invalid preview mesh');
    if (mesh.indices.some(index => !Number.isInteger(index) || index < 0 || index >= mesh.positions.length / 3)) throw new Error('Preview index out of bounds');
    let end = 0;
    for (const face of mesh.faces) {
      if (face.start !== end || !Number.isInteger(face.count) || face.count <= 0) throw new Error('Incomplete face picking map');
      end += face.count;
    }
    if (mesh.geometryKind === 'mesh') {
      if (mesh.faces.length || mesh.edges.length) throw new Error('Mesh preview must not invent CAD face or edge references');
    } else if (end !== mesh.indices.length / 3) throw new Error('Face picking map does not cover the mesh');
  }
  if (inspection.kind === 'document' || inspection.kind === 'assembly') {
    if (!inspection.objects?.every(object => scene.meshes.some(mesh => mesh.objectId === object.objectId && mesh.instancePath === object.instancePath))) throw new Error('A document object or assembly instance is missing from its preview');
    if (inspection.kind === 'assembly' && (!inspection.assembly?.instances.every(instance => scene.meshes.some(mesh => mesh.objectId === instance.objectId && mesh.instancePath === instance.instancePath))
      || scene.meshes.some(mesh => !inspection.assembly?.instances.some(instance => instance.objectId === mesh.objectId && instance.instancePath === mesh.instancePath)))) throw new Error('Assembly preview contains an unrecognized or missing instance');
    return;
  }
  const body = scene.meshes.find(mesh => mesh.objectId === inspection.objectId);
  if (!body || !inspection.geometry.cylinderFaces.every(face => body.faces.some(map => map.elementKey === face.elementKey))) {
    throw new Error('Mounting hole is missing from the picking map');
  }
}
