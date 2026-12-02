import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CreateDrawingInput, DrawingFormat, DrawingInspection, DrawingRecord, PreviewScene } from '../../contracts/src/index.js';
import type { Bridge } from './bridge.js';
import { durableWrite, syncDirectory } from './files.js';
import type { StoredDrawing, StoredVersion, VersionStore } from './store.js';

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const close = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-5 * Math.max(1, Math.abs(b));
const objectKey = (object: { objectId: string; instancePath?: string }) => JSON.stringify([object.objectId, object.instancePath ?? null]);
const fileNames: Record<DrawingFormat, string> = { svg: 'page.svg', fcstd: 'drawing.FCStd' };
const mimeTypes: Record<DrawingFormat, string> = { svg: 'image/svg+xml', fcstd: 'application/octet-stream' };
const viewDirections = { front: [0, -1, 0], top: [0, 0, 1], right: [1, 0, 0] } as const;
function drawingFileName(record: Pick<DrawingRecord, 'title' | 'sourceVersionId' | 'drawingId'>, format: DrawingFormat): string {
  const title = record.title.replace(/[^\p{L}\p{N}_.-]/gu, '_').slice(0, 60) || 'drawing';
  return `${title}-${record.sourceVersionId.slice(0, 8)}-${record.drawingId.slice(0, 8)}.${format === 'svg' ? 'svg' : 'FCStd'}`;
}

export function drawingFormat(value: unknown): DrawingFormat {
  if (value !== 'svg' && value !== 'fcstd') throw new Error('Drawing downloads support only svg or fcstd');
  return value;
}
export function validateDrawingInput(input: Pick<CreateDrawingInput, 'scale' | 'dimensions'>): void {
  if (input.scale !== undefined && (!Number.isFinite(input.scale) || input.scale <= 0 || input.scale > 1000)) throw new Error('Drawing scale must be positive and at most 1000');
  if (input.dimensions !== undefined && input.dimensions !== 'auto' && input.dimensions !== 'none') throw new Error('Drawing dimensions must be auto or none');
}

export function assertDrawingInspection(inspection: DrawingInspection, source: StoredVersion, preview: PreviewScene,
  input: Pick<CreateDrawingInput, 'scale' | 'dimensions'>): void {
  const geometry = inspection?.sourceGeometry;
  const sourceGeometry = source.inspection.geometry;
  if (inspection?.kind !== 'drawing' || inspection.source?.modelId !== source.modelId
    || inspection.source.versionId !== source.versionId || inspection.source.sha256 !== source.modelSha256
    || !geometry || !close(geometry.volume, sourceGeometry.volume) || geometry.solidCount !== sourceGeometry.solidCount
    || !['min', 'max'].every(end => {
      const key = end as 'min' | 'max';
      return Array.isArray(geometry.bounds?.[key]) && geometry.bounds[key].length === 3 && geometry.bounds[key].every((n, i) => close(n, sourceGeometry.bounds[key][i]));
    })) throw new Error('Drawing source geometry or immutable version identity does not match');
  if (!preview.meshes.length || preview.meshes.some(mesh => mesh.geometryKind === 'mesh')) throw new Error('TechDraw requires CAD geometry; mesh drawing is unsupported');
  const page = inspection.page;
  if (!page || typeof page.objectId !== 'string' || !page.objectId || ![page.width, page.height, page.scale].every(n => Number.isFinite(n) && n > 0)
    || !close(page.width, 297) || !close(page.height, 210) || page.scale > 1000 || page.projection !== 'third-angle'
    || (input.scale !== undefined && !close(page.scale, input.scale))) throw new Error('Drawing page or scale differs from the request');
  const expectedObjects = new Set(preview.meshes.map(objectKey));
  if (!Array.isArray(inspection.views) || inspection.views.length !== 3 || new Set(inspection.views.map(view => view.objectId)).size !== 3
    || new Set(inspection.views.map(view => view.name)).size !== 3) throw new Error('Drawing must contain three distinct orthographic views');
  for (const view of inspection.views) {
    if (!['front', 'top', 'right'].includes(view.name) || !view.objectId || !Array.isArray(view.direction) || view.direction.length !== 3
      || !view.direction.every(Number.isFinite) || !close(Math.hypot(...view.direction), 1)
      || !view.direction.every((n, axis) => close(n, viewDirections[view.name][axis]))
      || !Array.isArray(view.sourceObjects) || view.sourceObjects.length !== expectedObjects.size
      || new Set(view.sourceObjects.map(objectKey)).size !== expectedObjects.size
      || view.sourceObjects.some(object => !expectedObjects.has(objectKey(object)))) throw new Error('Drawing view lost or changed a source object or assembly instance');
  }
  for (let i = 0; i < inspection.views.length; i++) for (let j = i + 1; j < inspection.views.length; j++) {
    if (!close(inspection.views[i].direction.reduce((sum, n, axis) => sum + n * inspection.views[j].direction[axis], 0), 0)) throw new Error('Drawing view directions are not orthogonal');
  }
  if (!Array.isArray(inspection.dimensions) || new Set(inspection.dimensions.map(dimension => dimension.objectId)).size !== inspection.dimensions.length) throw new Error('Drawing dimension identities are invalid');
  const axes = new Set<string>();
  for (const dimension of inspection.dimensions) {
    const view = inspection.views.find(view => view.objectId === dimension.viewId);
    if (!dimension.objectId || !view || dimension.unit !== 'mm' || !Number.isFinite(dimension.value) || dimension.value <= 0
      || !dimension.nativeReferences?.length || dimension.nativeReferences.some(reference => reference.objectId !== view.objectId
        || !reference.elementKeys?.length || reference.elementKeys.some(key => !/^(Edge|Vertex)[0-9]+$/.test(key)))) throw new Error('Drawing dimension lacks a valid measured native reference');
    if (dimension.kind === 'distance') {
      const axis = ['x', 'y', 'z'].indexOf(dimension.axis ?? '');
      const expectedView = dimension.axis === 'y' ? 'right' : 'front';
      const expectedType = dimension.axis === 'z' ? 'DistanceY' : 'DistanceX';
      if (axis < 0 || view.name !== expectedView || dimension.nativeType !== expectedType
        || !close(dimension.value, sourceGeometry.bounds.max[axis] - sourceGeometry.bounds.min[axis])) throw new Error('Native linear dimension differs from the actual source extent');
      axes.add(dimension.axis!);
    } else if (dimension.kind === 'diameter') {
      const reference = dimension.source;
      if (!reference || dimension.nativeType !== 'Diameter' || !/^Face[1-9][0-9]*$/.test(reference.elementKey ?? '')
        || !expectedObjects.has(objectKey(reference))) throw new Error('Native diameter lacks an exact source face');
      const cylinder = sourceGeometry.cylinderFaces.find(face => face.elementKey === reference.elementKey
        && (face.objectId ?? source.inspection.objectId) === reference.objectId && face.instancePath === reference.instancePath);
      if (!cylinder || !close(dimension.value, cylinder.radius * 2)) throw new Error('Native diameter differs from the source cylindrical face');
    } else throw new Error('Unsupported native drawing dimension');
  }
  if ((input.dimensions ?? 'auto') === 'none' ? inspection.dimensions.length !== 0 : axes.size !== 3) throw new Error('Drawing did not preserve the requested dimension set');
  if ((input.dimensions ?? 'auto') === 'auto' && source.inspection.parameters && source.inspection.parameters.holeDiameter > 0
    && !inspection.dimensions.some(dimension => dimension.kind === 'diameter' && close(dimension.value, source.inspection.parameters!.holeDiameter))) {
    throw new Error('Parametric bracket drawing is missing the measured mounting-hole diameter');
  }
  if (!inspection.checks?.length || inspection.checks.some(check => !check.passed)) throw new Error('Native drawing checks failed');
}

function assertSvg(bytes: Buffer): void {
  const text = bytes.toString('utf8');
  if (!bytes.length || bytes.length > 32 * 1024 * 1024 || !/<svg(?:\s|>)/i.test(text)
    || /<(?:script|foreignObject)\b|\son[a-z]+\s*=|<!ENTITY|@import|(?:href\s*=\s*["']\s*(?:https?:|file:|javascript:))/i.test(text)) {
    throw new Error('Drawing SVG is empty, oversized, or contains external/active content');
  }
}

interface DrawingManifest {
  schemaVersion: 1;
  drawing: StoredDrawing;
  jobId: string;
  inspectionSha256: string;
  request: Pick<CreateDrawingInput, 'scale' | 'dimensions'>;
}
export class DrawingPublicationDeferredError extends Error {
  constructor(cause: unknown) { super(`Validated drawing is saved and will be recovered after restarting DSH: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }); }
}

export async function executeDrawing(options: {
  dataDir: string; store: VersionStore; source: StoredVersion; preview: PreviewScene; input: CreateDrawingInput;
  jobId: string; signal: AbortSignal; launch: (jobDir: string, signal: AbortSignal) => Promise<Bridge>;
}): Promise<DrawingRecord> {
  const { dataDir, store, source, preview, input, jobId, signal } = options;
  const drawingId = randomUUID(), jobDir = join(dataDir, 'jobs', jobId);
  store.startJob(jobId, source.sessionId, { modelId: source.modelId, baseVersionId: source.versionId, operation: 'create-drawing' });
  let bridge: Bridge | undefined;
  try {
    signal.throwIfAborted();
    const bytes = await readFile(source.modelPath, { signal });
    if (hash(bytes) !== source.modelSha256) throw new Error('Drawing source version failed its integrity check');
    await mkdir(jobDir, { recursive: true });
    const path = join(jobDir, 'source.FCStd'), outputPath = join(jobDir, 'drawing.FCStd'), svgOutput = join(jobDir, 'page.svg');
    await durableWrite(path, bytes);
    bridge = await options.launch(jobDir, signal);
    store.updateJob(jobId, { phase: 'drawing' });
    await bridge.call('create_drawing', { path, outputPath, svgOutput, sourceModelId: source.modelId,
      sourceVersionId: source.versionId, sourceSha256: source.modelSha256, label: input.title ?? `${source.title} drawing`,
      ...(input.scale === undefined ? {} : { scale: input.scale }), dimensions: input.dimensions ?? 'auto' });
    signal.throwIfAborted();
    store.updateJob(jobId, { phase: 'checking' });
    await bridge.call('close_document');
    await bridge.call('open_drawing', { path: outputPath });
    const inspection = await bridge.call<DrawingInspection>('inspect_drawing');
    assertDrawingInspection(inspection, source, preview, input);
    await bridge.call('export_drawing', { format: 'svg', path: svgOutput });
    const fcstd = await readFile(outputPath, { signal }), svg = await readFile(svgOutput, { signal });
    assertSvg(svg);
    if (!fcstd.length || fcstd.length + svg.length > 128 * 1024 * 1024) throw new Error('Drawing artifact exceeds 128 MiB or has no native document');
    const destination = join(dataDir, 'drawings', drawingId);
    const drawing: StoredDrawing = { drawingId, sessionId: source.sessionId, sourceModelId: source.modelId, sourceVersionId: source.versionId,
      sourceSha256: source.modelSha256, title: input.title ?? `${source.title} drawing`, createdAt: new Date().toISOString(),
      ...(input.presentationTurn === undefined ? {} : { presentationTurn: input.presentationTurn }), inspection,
      artifacts: { svg: { fileName: drawingFileName({ title: input.title ?? `${source.title} drawing`, sourceVersionId: source.versionId, drawingId }, 'svg'), mimeType: mimeTypes.svg, sha256: hash(svg), byteLength: svg.length },
        fcstd: { fileName: drawingFileName({ title: input.title ?? `${source.title} drawing`, sourceVersionId: source.versionId, drawingId }, 'fcstd'), mimeType: mimeTypes.fcstd, sha256: hash(fcstd), byteLength: fcstd.length } },
      fcstdPath: join(destination, 'drawing.FCStd'), svgPath: join(destination, 'page.svg'), inspectionPath: join(destination, 'inspection.json') };
    const inspectionBytes = Buffer.from(JSON.stringify(inspection));
    const manifest: DrawingManifest = { schemaVersion: 1, drawing, jobId, inspectionSha256: hash(inspectionBytes),
      request: { ...(input.scale === undefined ? {} : { scale: input.scale }), dimensions: input.dimensions ?? 'auto' } };
    const stage = join(jobDir, 'publish-drawing');
    store.updateJob(jobId, { phase: 'publishing' });
    await mkdir(stage, { recursive: true });
    await durableWrite(join(stage, 'drawing.FCStd'), fcstd); await durableWrite(join(stage, 'page.svg'), svg);
    await durableWrite(join(stage, 'inspection.json'), inspectionBytes); await durableWrite(join(stage, 'manifest.json'), JSON.stringify(manifest));
    await syncDirectory(stage); await mkdir(dirname(destination), { recursive: true });
    signal.throwIfAborted(); await rename(stage, destination);
    try {
      await syncDirectory(dirname(destination)); await syncDirectory(dataDir);
      return store.publishDrawing(drawing, jobId);
    } catch (error) { throw new DrawingPublicationDeferredError(error); }
  } catch (error) {
    if (!(error instanceof DrawingPublicationDeferredError)) store.finishJob(jobId, signal.aborted ? 'cancelled' : 'failed', error instanceof Error ? error.message : String(error));
    throw error;
  } finally { await bridge?.close().catch(() => undefined); }
}

export async function drawingFile(dataDir: string, store: VersionStore, sessionId: string, drawingId: string, value: DrawingFormat) {
  const format = drawingFormat(value);
  if (!uuid.test(drawingId)) throw new Error('Invalid drawing identity');
  const record = store.getDrawing(sessionId, drawingId);
  const source = store.get(sessionId, record.sourceVersionId);
  if (source.modelId !== record.sourceModelId || source.modelSha256 !== record.sourceSha256) throw new Error('Drawing source identity is invalid');
  const path = format === 'svg' ? record.svgPath : record.fcstdPath;
  const expected = join(await realpath(dataDir), 'drawings', drawingId, fileNames[format]);
  const bytes = await readFile(path);
  if (await realpath(path) !== expected || record.artifacts[format].fileName !== drawingFileName(record, format)
    || bytes.length !== record.artifacts[format].byteLength || hash(bytes) !== record.artifacts[format].sha256) throw new Error('Drawing artifact failed its integrity check');
  return { path, fileName: record.artifacts[format].fileName, mimeType: mimeTypes[format], sha256: record.artifacts[format].sha256 };
}

export async function recoverDrawings(dataDir: string, store: VersionStore): Promise<string[]> {
  const warnings: string[] = [];
  let entries: string[];
  try { entries = await readdir(join(dataDir, 'drawings')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return warnings; throw error; }
  for (const id of entries.filter(id => uuid.test(id))) {
    try {
      const directory = join(dataDir, 'drawings', id);
      const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as DrawingManifest;
      const drawing = manifest.drawing;
      if (manifest.schemaVersion !== 1 || drawing.drawingId !== id || drawing.fcstdPath !== join(directory, 'drawing.FCStd')
        || drawing.svgPath !== join(directory, 'page.svg') || drawing.inspectionPath !== join(directory, 'inspection.json')) throw new Error('Invalid drawing recovery manifest');
      try { store.getDrawing(drawing.sessionId, id); continue; } catch { /* Not committed. */ }
      const job = store.getJob(drawing.sessionId, manifest.jobId);
      if (job.state !== 'interrupted' || job.phase !== 'publishing') continue;
      const source = store.get(drawing.sessionId, drawing.sourceVersionId);
      if (source.modelId !== drawing.sourceModelId || source.modelSha256 !== drawing.sourceSha256) throw new Error('Recovered drawing has another source version');
      for (const format of ['svg', 'fcstd'] as const) {
        const path = format === 'svg' ? drawing.svgPath : drawing.fcstdPath;
        if (await realpath(path) !== join(await realpath(dataDir), 'drawings', id, fileNames[format])) throw new Error('Recovered drawing artifact escaped its directory');
        const bytes = await readFile(path);
        if (hash(bytes) !== drawing.artifacts[format].sha256 || bytes.length !== drawing.artifacts[format].byteLength
          || drawing.artifacts[format].fileName !== drawingFileName(drawing, format)) throw new Error('Recovered drawing artifact failed its integrity check');
        if (format === 'svg') assertSvg(bytes);
      }
      const inspection = await readFile(drawing.inspectionPath);
      if (hash(inspection) !== manifest.inspectionSha256 || hash(Buffer.from(JSON.stringify(drawing.inspection))) !== manifest.inspectionSha256) throw new Error('Recovered drawing inspection failed its integrity check');
      const sourcePreview = JSON.parse(await readFile(source.previewPath, 'utf8')) as PreviewScene;
      validateDrawingInput(manifest.request); assertDrawingInspection(drawing.inspection, source, sourcePreview, manifest.request);
      store.publishDrawing(drawing, manifest.jobId, true);
    } catch (error) { warnings.push(`Drawing ${id}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return warnings;
}
