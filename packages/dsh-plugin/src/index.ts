import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import type {} from '@deepseek-ai/dsh-client-connection';
import type {} from '@deepseek-ai/dsh-agent';
import { FreeCadService } from '../../core/src/index.js';
import type { EditModelInput, ExportModelInput, GeometryReference, ImportModelInput, ModelCapabilities, ModelExport, ModelOperation, ModelVersion,
  CreateAssemblyInput, EditAssemblyInput, AssemblyPlacement, CreateDrawingInput, DrawingRecord, CreatePartInput, PartDesignDefinition } from '../../contracts/src/index.js';
import { installReadRoutes, drawingDownloadUrl, type FreeCadExportService, type FreeCadWorkspaceService, type FreeCadDrawingService } from './rpc.js';
import { installWorkspaceContext } from './context.js';
import { conversationFiles, withConversationFile } from './attachments.js';
import { exportDownloadUrl } from './rpc.js';

export const name = 'freecad';
export const inject = ['tools', 'agents'];

export interface Config {
  dataDir?: string;
  executable?: string;
  bridgeDir?: string;
}

export const Config: z<Config> = z.object({
  dataDir: z.string().description('Absolute directory for this plugin’s model versions and task files.'),
  executable: z.string().description('Optional path to a FreeCAD GUI executable.'),
  bridgeDir: z.string().description('Optional path to the packaged FreeCAD Python bridge.'),
});

/** The seam used by the Cordis integration test; production uses FreeCadService. */
export interface FreeCadHostService extends FreeCadWorkspaceService, FreeCadExportService, FreeCadDrawingService {
  createBracket(input: Parameters<FreeCadService['createBracket']>[0]): Promise<ModelVersion>;
  createPart(input: CreatePartInput): Promise<ModelVersion>;
  changeHole(input: Parameters<FreeCadService['changeHole']>[0]): Promise<ModelVersion>;
  importModel(input: ImportModelInput): Promise<ModelVersion>;
  editModel(input: EditModelInput): Promise<ModelVersion>;
  createAssembly(input: CreateAssemblyInput): Promise<ModelVersion>;
  editAssembly(input: EditAssemblyInput): Promise<ModelVersion>;
  createDrawing(input: CreateDrawingInput): Promise<DrawingRecord>;
  exportModel(input: ExportModelInput): Promise<ModelExport>;
  getExportFile(sessionId: string, exportId: string): Promise<{ path: string; fileName: string; mimeType: string }>;
  capabilities(signal?: AbortSignal): Promise<ModelCapabilities>;
  dispose(): void | Promise<void>;
}

const jsonOutput = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: JsonValue) => [{ type: 'text' as const, text: JSON.stringify(value) }],
};

const placementParameter = {
  type: 'object' as const, additionalProperties: false,
  description: 'Millimeter position and a unit quaternion in x/y/z/w order.',
  properties: {
    position: { type: 'array' as const, required: true, items: { type: 'number' as const } },
    rotation: { type: 'array' as const, required: true, items: { type: 'number' as const } },
  },
} as const;
const assemblyEndpointParameter = {
  type: 'object' as const, required: true, additionalProperties: false,
  properties: {
    instanceId: { type: 'string' as const, required: true },
    elementKey: { type: 'string' as const, description: 'Exact FaceN or EdgeN from the source object; omit to use the instance origin.' },
  },
} as const;

const dimensionParameter = { type: 'string', required: true,
  description: 'Millimeter expression using numeric literals, declared parameter names, + - * / and parentheses only; for example Width - 2 * Wall.' } as const;
const optionalDimensionParameter = { type: 'string', description: dimensionParameter.description } as const;
const partDesignParameter = {
  type: 'object', required: true, additionalProperties: false,
  description: 'Native editable bodies built from XY sketches. Pads extend +Z; pockets cut -Z from their sketch z elevation. Rectangles use their lower-left x/y; circles use center x/y.',
  properties: {
    parameters: { type: 'array', required: true, description: '1–32 unique ASCII names and positive millimeter values, each at most 10000.', items: {
      type: 'object', additionalProperties: false, properties: {
        name: { type: 'string', required: true }, value: { type: 'number', required: true },
      },
    } },
    bodies: { type: 'array', required: true, description: '1–8 bodies. All body, feature and generated featureIdSketch names must be globally unique ASCII identifiers.', items: {
      type: 'object', additionalProperties: false, properties: {
        id: { type: 'string', required: true }, label: { type: 'string' },
        features: { type: 'array', required: true, description: '1–32 sequential features; first must be pad. Each body must remain one connected solid.', items: {
          type: 'object', additionalProperties: false, properties: {
            id: { type: 'string', required: true }, kind: { type: 'string', required: true, enum: ['pad', 'pocket'] },
            z: dimensionParameter, length: dimensionParameter,
            profiles: { type: 'array', required: true, description: '1–16 closed profiles per feature, at most 128 total. Multiple circles in one pocket create a hole pattern.', items: {
              type: 'object', additionalProperties: false, properties: {
                kind: { type: 'string', required: true, enum: ['rectangle', 'circle'] },
                x: dimensionParameter, y: dimensionParameter,
                width: optionalDimensionParameter, height: optionalDimensionParameter,
                diameter: optionalDimensionParameter,
              },
            } },
          },
        } },
      },
    } },
  },
} as const;

function sessionId(exec: ToolRunContext): string {
  if (!exec.agent) throw new Error('FreeCAD modeling tools require an active DSH conversation.');
  exec.signal.throwIfAborted();
  return exec.agent.session.id;
}

function modelMetadata(_args: unknown, value: JsonValue): JsonValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid FreeCAD model result.');
  }
  const { sessionId, modelId, versionId, title } = value;
  if (![sessionId, modelId, versionId, title].every((part) => typeof part === 'string')) {
    throw new Error('FreeCAD model result is missing version identity.');
  }
  const turn = value.presentationTurn;
  return { freecad: { schemaVersion: 1, sessionId, modelId, versionId, title,
    ...(typeof turn === 'number' && Number.isSafeInteger(turn) && turn >= 0 ? { turn } : {}),
  } };
}

function drawingMetadata(_args: unknown, value: JsonValue): JsonValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid FreeCAD drawing result');
  const { sessionId, drawingId, sourceModelId, sourceVersionId, title, presentationTurn } = value;
  if (![sessionId, drawingId, sourceModelId, sourceVersionId, title].every(part => typeof part === 'string')) throw new Error('Drawing result lacks immutable source identity');
  return { freecadDrawing: { schemaVersion: 1, kind: 'drawing', sessionId, drawingId, sourceModelId, sourceVersionId, title,
    ...(typeof presentationTurn === 'number' && Number.isSafeInteger(presentationTurn) && presentationTurn >= 0 ? { turn: presentationTurn } : {}) } };
}

function drawingResult(record: DrawingRecord): JsonValue {
  return { ...record, downloadUrls: { svg: drawingDownloadUrl(record.sessionId, record.drawingId, 'svg'),
    fcstd: drawingDownloadUrl(record.sessionId, record.drawingId, 'fcstd') } } as unknown as JsonValue;
}

function activeTurn(ctx: Context, exec: ToolRunContext): number | undefined {
  if (!exec.agent) return undefined;
  const boundary = ctx.agents.turnBoundaryOf(exec.agent.session);
  return boundary.openTurnStartSeq === null ? undefined : boundary.lastTurn;
}

function presentedVersion(version: ModelVersion, turn: number | undefined): JsonValue {
  return { ...version, ...(turn === undefined ? {} : { presentationTurn: turn }) } as unknown as JsonValue;
}

/** Register actual DSH tools and authenticated workspace endpoints, owned by this fiber. */
export function installHost(ctx: Context, service: FreeCadHostService): void {
  ctx.effect(() => () => service.dispose());
  ctx.inject(['systemPrompt'], (promptCtx) => installWorkspaceContext(promptCtx, service));

  ctx.tools.register(defineTool({
    name: 'freecad_status',
    description: 'Check whether a local FreeCAD GUI executable was found. This does not install FreeCAD or prove bridge compatibility. Use freecad_formats for import/export capabilities, and freecad_inspect for operations supported by an exact saved model.',
    parameters: {},
    output: jsonOutput,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      exec.signal.throwIfAborted();
      return await service.status() as unknown as JsonValue;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_create_bracket',
    description: 'Create a real editable L-bracket in local FreeCAD, check the geometry, save an immutable FCStd version, and show an interactive model in this conversation. Dimensions are millimeters. For other parameterized parts such as plates or enclosures, use freecad_create_part.',
    parameters: {
      title: { type: 'string', description: 'Human-readable model title.' },
      width: { type: 'number', description: 'Bracket width in mm; default 40.' },
      depth: { type: 'number', description: 'Base depth in mm; default 30.' },
      height: { type: 'number', description: 'Overall height in mm; default 30.' },
      thickness: { type: 'number', description: 'Wall and base thickness in mm; default 4.' },
      holeDiameter: { type: 'number', description: 'Mounting-hole diameter in mm; default 5.' },
    },
    output: { ...jsonOutput, presentationMeta: modelMetadata },
    async execute(args, exec) {
      const id = sessionId(exec);
      const turn = activeTurn(ctx, exec);
      const version = await service.createBracket({ ...args, sessionId: id, signal: exec.signal, presentationTurn: turn });
      return presentedVersion(version, turn);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_create_part',
    description: 'Create editable native Sketcher/PartDesign parts from a bounded parametric recipe, then save, reopen, check and show an immutable version. Supports rectangle/circle sketches on XY planes with pad (+Z) and pocket (-Z); no arbitrary Python, sloped planes or implicit face inference. Use named positive millimeter parameters and arithmetic expression strings for every geometric value. A plate uses rectangle pad at z="0", length="Thickness", followed by circle pockets at z="Thickness". A box uses outer rectangle pad length="Height", then an inset rectangle pocket at z="Height", length="Height - Base"; a separate body can form its lid. Keep dimensions coupled through expressions. Each body must remain one connected solid. Modify saved dimensions using inspected Parameters properties in freecad_edit_model; native fillet/chamfer accept exact inspected tip edges.',
    parameters: { title: { type: 'string', description: 'Human-readable model title.' }, design: partDesignParameter },
    output: { ...jsonOutput, presentationMeta: modelMetadata },
    async execute(args, exec) {
      const id = sessionId(exec), turn = activeTurn(ctx, exec);
      const version = await service.createPart({ sessionId: id, title: args.title, design: args.design as PartDesignDefinition,
        signal: exec.signal, presentationTurn: turn });
      return presentedVersion(version, turn);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_change_hole',
    description: 'Change the mounting-hole diameter of a plugin-created bracket from one exact model version. First call freecad_list_versions to see manual saves, the current version and unresolved conflicts. For a user-supplied historical reference, keep that exact historical baseline and preserve the current version; otherwise continue from the current saved version. If multiple conflicting results need a choice, ask the user instead of choosing automatically. Manual saves are synchronized automatically and do not require reopening the editor. Preserve the input version and all historical previews. If a geometry reference is supplied, it must identify this bracket’s hole; never substitute another version or guessed face.',
    parameters: {
      versionId: { type: 'string', required: true, description: 'Exact immutable source version from a model card or inspection.' },
      diameter: { type: 'number', required: true, description: 'Requested hole diameter in millimeters.' },
      selection: {
        type: 'object', additionalProperties: false,
        description: 'Optional structured geometry reference from the user’s selection.',
        properties: {
          modelId: { type: 'string', required: true },
          versionId: { type: 'string', required: true },
          objectId: { type: 'string', required: true },
          instancePath: { type: 'string' },
          elementType: { type: 'string', enum: ['object', 'face', 'edge'], required: true },
          elementKey: { type: 'string', required: true },
        },
      },
    },
    output: { ...jsonOutput, presentationMeta: modelMetadata },
    async execute(args, exec) {
      const id = sessionId(exec);
      const turn = activeTurn(ctx, exec);
      const version = await service.changeHole({
        sessionId: id, versionId: args.versionId, diameter: args.diameter, presentationTurn: turn,
        ...(args.selection ? { selection: args.selection as GeometryReference } : {}),
        signal: exec.signal,
      });
      return presentedVersion(version, turn);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_files',
    description: 'List model file attachments and Desktop @path references supplied by the user in this conversation. Use an exact returned attachmentId or path with freecad_import_model; never guess file locations or import files cited only by tool output.',
    parameters: {}, output: jsonOutput, isConcurrencySafe: () => true,
    async execute(_args, exec) {
      sessionId(exec);
      return conversationFiles(ctx, exec) as unknown as JsonValue;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_formats',
    description: 'Probe this FreeCAD installation for available import/export formats and edit operation names. A format being available does not make it suitable for every document; inspect the exact model before editing or exporting.',
    parameters: {}, output: jsonOutput,
    async execute(_args, exec) {
      sessionId(exec);
      return await service.capabilities(exec.signal) as unknown as JsonValue;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_import_model',
    description: 'Import a user-supplied model attachment or Desktop @path reference from this conversation. Call freecad_files to find the source. Snapshot original bytes, preserve them unchanged, import an independent FreeCAD document and show its fixed-version preview. This does not reconstruct missing feature history. Supply exactly one attachmentId or path.',
    parameters: {
      attachmentId: { type: 'string', description: 'Exact attachment identity returned by freecad_files.' },
      path: { type: 'string', description: 'Exact current-conversation @path or attachment saved path returned by freecad_files.' },
      title: { type: 'string', description: 'Optional model title.' },
    },
    output: { ...jsonOutput, presentationMeta: modelMetadata },
    async execute(args, exec) {
      const id = sessionId(exec);
      const turn = activeTurn(ctx, exec);
      const version = await withConversationFile(ctx, exec, args, file => service.importModel({ ...file,
        sessionId: id, title: args.title, presentationTurn: turn, signal: exec.signal }));
      return presentedVersion(version, turn);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_edit_model',
    description: 'Modify one exact immutable model version in a separate FreeCAD work document. First inspect objects, partDesign and editableProperties. Operations: set-property for a reported numeric parameter; add-feature to append a pad/pocket to the exact visible tip of a plugin-created parametric body, referencing its existing parameters; translate (millimeter vector); cut-cylinder on a valid solid; scale-mesh (positive uniform factor); fillet or chamfer on exact EdgeN identities of a visible single-solid PartDesign body tip, with size in mm. New features and edge treatments retain native history. Preserve the user reference exactly. A cylinder or added feature requires explicit dimensions and position; a selected face does not infer a sketch plane. Never guess another object/version. Keep original versions and previews. Unsupported geometry fails without publishing a replacement.',
    parameters: {
      versionId: { type: 'string', required: true },
      operation: {
        type: 'object', required: true, additionalProperties: false,
        properties: {
          kind: { type: 'string', enum: ['set-property', 'translate', 'cut-cylinder', 'scale-mesh', 'fillet', 'chamfer', 'add-feature'], required: true },
          objectId: { type: 'string', required: true },
          property: { type: 'string' }, value: { type: 'number' },
          vector: { type: 'array', items: { type: 'number' } },
          diameter: { type: 'number' }, depth: { type: 'number' },
          position: { type: 'array', items: { type: 'number' } },
          direction: { type: 'array', items: { type: 'number' } },
          factor: { type: 'number' },
          edges: { type: 'array', items: { type: 'string' } }, size: { type: 'number' },
          feature: partDesignParameter.properties.bodies.items.properties.features.items,
        },
      },
      selection: {
        type: 'object', additionalProperties: false,
        properties: {
          modelId: { type: 'string', required: true }, versionId: { type: 'string', required: true },
          objectId: { type: 'string', required: true }, instancePath: { type: 'string' },
          elementType: { type: 'string', enum: ['object', 'face', 'edge'], required: true },
          elementKey: { type: 'string', required: true },
        },
      },
    },
    output: { ...jsonOutput, presentationMeta: modelMetadata },
    async execute(args, exec) {
      const id = sessionId(exec);
      const turn = activeTurn(ctx, exec);
      const version = await service.editModel({ sessionId: id, versionId: args.versionId,
        operation: args.operation as ModelOperation, selection: args.selection as GeometryReference | undefined,
        presentationTurn: turn, signal: exec.signal });
      return presentedVersion(version, turn);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_create_assembly',
    description: 'Create a native FreeCAD Assembly from exact CAD objects in saved versions of this conversation. Inspect each source object first. Copy immutable source dependencies into a self-contained assembly; repeated parts have distinct instanceId values. Ground one instance and connect every other instance using fixed or revolute native joints. Solve, independently check constraints, save/reopen and publish a versioned preview. No external source files are modified. Nested assemblies and mesh parts are not supported.',
    parameters: {
      title: { type: 'string' },
      parts: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        versionId: { type: 'string', required: true }, objectId: { type: 'string', required: true },
        instanceId: { type: 'string', description: 'Stable unique identifier, e.g. Base or Bolt2; default Part1, Part2, etc.' },
        label: { type: 'string' }, placement: placementParameter,
      } } },
      groundedInstanceId: { type: 'string', description: 'Fixed base instance; defaults to the first part.' },
      joints: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        jointId: { type: 'string', required: true }, type: { type: 'string', required: true, enum: ['fixed', 'revolute'] },
        endpointA: assemblyEndpointParameter, endpointB: assemblyEndpointParameter,
        offsetA: placementParameter, offsetB: placementParameter,
      } } },
    }, output: { ...jsonOutput, presentationMeta: modelMetadata },
    async execute(args, exec) {
      const turn = activeTurn(ctx, exec);
      const version = await service.createAssembly({ sessionId: sessionId(exec), title: args.title,
        parts: args.parts as CreateAssemblyInput['parts'], groundedInstanceId: args.groundedInstanceId,
        joints: args.joints as CreateAssemblyInput['joints'], presentationTurn: turn, signal: exec.signal });
      return presentedVersion(version, turn);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_edit_assembly',
    description: 'Change offsetB of one native joint in an exact immutable assembly version, solve and validate, then publish a new version. Inspect the saved joint first. The user selection is required and must retain its exact model/version/object/instancePath/element identity on an endpoint instance of this joint. offsetB always modifies the B connector, even if A was selected. Never use a direct geometry translation to bypass assembly constraints; original parts and historical assemblies remain unchanged.',
    parameters: {
      versionId: { type: 'string', required: true }, jointId: { type: 'string', required: true },
      offsetB: { ...placementParameter, required: true },
      selection: { type: 'object', required: true, additionalProperties: false, properties: {
        modelId: { type: 'string', required: true }, versionId: { type: 'string', required: true },
        objectId: { type: 'string', required: true }, instancePath: { type: 'string', required: true },
        elementType: { type: 'string', required: true, enum: ['object', 'face', 'edge'] },
        elementKey: { type: 'string', required: true },
      } },
    }, output: { ...jsonOutput, presentationMeta: modelMetadata },
    async execute(args, exec) {
      const turn = activeTurn(ctx, exec);
      const version = await service.editAssembly({ sessionId: sessionId(exec), versionId: args.versionId,
        jointId: args.jointId, offsetB: args.offsetB as AssemblyPlacement, selection: args.selection as GeometryReference,
        presentationTurn: turn, signal: exec.signal });
      return presentedVersion(version, turn);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_export_model',
    description: 'Export one exact saved version with a format supported by its inspection capabilities. Produce an immutable delivery copy using FreeCAD’s existing exporter, without replacing the editable source or history. Return a download URL for the user. Reattach a supported exported model in a new conversation to continue editing.',
    parameters: {
      versionId: { type: 'string', required: true },
      format: { type: 'string', required: true, description: 'Format from this model’s exportFormats, e.g. FCStd, STEP or STL.' },
    }, output: jsonOutput,
    async execute(args, exec) {
      const exported = await service.exportModel({ sessionId: sessionId(exec), versionId: args.versionId, format: args.format, signal: exec.signal });
      return { ...exported, downloadUrl: exportDownloadUrl(exported.sessionId, exported.exportId) } as unknown as JsonValue;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_create_drawing',
    description: 'Create an immutable native TechDraw document and SVG from one exact saved CAD solid model version in this conversation. Produce front/top/right orthographic views and, by default, measured native overall x/y/z dimensions plus visible circular diameters with unambiguous cylindrical source faces. Save/reopen and verify the source identity and actual native dimensions before publishing. Unsupported geometry fails rather than inventing annotations. The source model and its current pointer remain unchanged; drawings keep their fixed version in chat history. Mesh-only and surface-only inputs are unsupported.',
    parameters: {
      versionId: { type: 'string', required: true }, title: { type: 'string' },
      scale: { type: 'number', description: 'Optional exact positive drawing scale; omit to fit the page automatically. Dimensions still show actual millimeters.' },
      dimensions: { type: 'string', enum: ['auto', 'none'], description: 'auto (default) creates native measured dimensions; none creates the three views without dimensions.' },
    }, output: { ...jsonOutput, presentationMeta: drawingMetadata },
    async execute(args, exec) {
      return drawingResult(await service.createDrawing({ sessionId: sessionId(exec), versionId: args.versionId,
        title: args.title, scale: args.scale, dimensions: args.dimensions as CreateDrawingInput['dimensions'],
        presentationTurn: activeTurn(ctx, exec), signal: exec.signal }));
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_inspect_drawing',
    description: 'Read a saved drawing and its exact source version, native views/dimensions/checks, and SVG/FCStd download links. Omit drawingId to list drawings in this conversation. Drawing creation does not advance the model current pointer; inspect the source version separately before modeling.',
    parameters: { drawingId: { type: 'string' } }, output: jsonOutput, isConcurrencySafe: () => true,
    async execute(args, exec) {
      const id = sessionId(exec);
      return args.drawingId ? drawingResult(await service.getDrawing(id, args.drawingId))
        : (await service.listDrawings(id)).map(drawingResult);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_inspect',
    description: 'Read saved geometry checks and dimensions for an exact model version in the active conversation. Omit versionId to list its saved versions. This does not inspect unsaved edits in a separate FreeCAD window.',
    parameters: { versionId: { type: 'string', description: 'Exact immutable model version to inspect.' } },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const id = sessionId(exec);
      return await (args.versionId ? service.getVersion(id, args.versionId) : service.listVersions(id)) as unknown as JsonValue;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_open_editor',
    description: 'Open an independent editable FreeCAD window for an exact saved version when the user wants to edit manually. Saved changes are automatically validated and published as new immutable versions; unsaved changes stay in the window. Agent tasks never overwrite or close this editor. Historical versions continue on a branch. Do not open an editor just to inspect a model.',
    parameters: { versionId: { type: 'string', required: true, description: 'Exact saved version to hand over for manual editing.' } },
    output: jsonOutput,
    async execute(args, exec) {
      return await service.openEditor(sessionId(exec), args.versionId) as unknown as JsonValue;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_list_versions',
    description: 'List saved model versions in this conversation, including current, historical branches and conflicting results. Check this before continuing after a manual save. Never guess the current version or choose between conflicting versions without asking the user; the user can choose on the affected model cards in conversation history.',
    parameters: {}, output: jsonOutput, isConcurrencySafe: () => true,
    async execute(_args, exec) {
      return await service.listVersions(sessionId(exec)) as unknown as JsonValue;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_jobs',
    description: 'Read FreeCAD task status, recovery errors and manual-editor status for this conversation. This does not inspect unsaved model changes.',
    parameters: {}, output: jsonOutput, isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const id = sessionId(exec);
      const [jobs, editors] = await Promise.all([service.listJobs(id), service.listEditors(id)]);
      return { jobs, editors } as unknown as JsonValue;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_cancel_job',
    description: 'Cancel one running FreeCAD task in this conversation when requested. Cancellation affects only the managed task process and never closes a manual FreeCAD editor or deletes saved versions. A task already committed may finish successfully.',
    parameters: { jobId: { type: 'string', required: true, description: 'Exact task ID returned by freecad_jobs.' } },
    output: jsonOutput,
    async execute(args, exec) {
      return (await service.cancelJob(sessionId(exec), args.jobId) ?? null) as JsonValue;
    },
  }));

  // Tools also work in a CLI-only profile. Mount the workspace API whenever the
  // optional Connection provider exists, including when it appears later.
  ctx.inject(['connection'], (connectionCtx) => installReadRoutes(connectionCtx.connection, service));
}

export function apply(ctx: Context, config: Config = {}): void {
  const dataDir = resolve(config.dataDir || process.env.DSH_FREECAD_DATA_DIR || '.dsh-freecad');
  installHost(ctx, new FreeCadService({
    dataDir,
    ...(config.executable ? { executable: config.executable } : {}),
    ...(config.bridgeDir ? { bridgeDir: config.bridgeDir } : {}),
  }));
}
