import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import type {} from '@deepseek-ai/dsh-client-connection';
import type {} from '@deepseek-ai/dsh-agent';
import { FreeCadService } from '../../core/src/index.js';
import type { GeometryReference, ModelVersion } from '../../contracts/src/index.js';
import { installReadRoutes, type FreeCadReadService } from './rpc.js';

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
export interface FreeCadHostService extends FreeCadReadService {
  createBracket(input: Parameters<FreeCadService['createBracket']>[0]): Promise<ModelVersion>;
  changeHole(input: Parameters<FreeCadService['changeHole']>[0]): Promise<ModelVersion>;
  dispose(): void | Promise<void>;
}

const jsonOutput = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: JsonValue) => [{ type: 'text' as const, text: JSON.stringify(value) }],
};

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

function activeTurn(ctx: Context, exec: ToolRunContext): number | undefined {
  if (!exec.agent) return undefined;
  const boundary = ctx.agents.turnBoundaryOf(exec.agent.session);
  return boundary.openTurnStartSeq === null ? undefined : boundary.lastTurn;
}

function presentedVersion(version: ModelVersion, turn: number | undefined): JsonValue {
  return { ...version, ...(turn === undefined ? {} : { presentationTurn: turn }) } as unknown as JsonValue;
}

/** Register actual DSH tools and authenticated read endpoints, owned by this fiber. */
export function installHost(ctx: Context, service: FreeCadHostService): void {
  ctx.effect(() => () => service.dispose());

  ctx.tools.register(defineTool({
    name: 'freecad_status',
    description: 'Check whether a local FreeCAD GUI executable was found. This does not install FreeCAD or prove bridge compatibility. The current plugin implements a parameterized bracket and hole-diameter edits.',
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
    description: 'Create a real editable L-bracket in local FreeCAD, check the geometry, save an immutable FCStd version, and show an interactive model in this conversation. Dimensions are millimeters. Only this bracket primitive is implemented in this prototype.',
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
      const version = await service.createBracket({ ...args, sessionId: id, signal: exec.signal });
      return presentedVersion(version, turn);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'freecad_change_hole',
    description: 'Change the mounting-hole diameter of a plugin-created bracket from one exact model version. Preserve the input version and all historical previews. If a geometry reference is supplied, it must identify this bracket’s hole; never substitute another version or guessed face.',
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
        sessionId: id, versionId: args.versionId, diameter: args.diameter,
        ...(args.selection ? { selection: args.selection as GeometryReference } : {}),
        signal: exec.signal,
      });
      return presentedVersion(version, turn);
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

  // Tools also work in a CLI-only profile. Mount the read API whenever the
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
