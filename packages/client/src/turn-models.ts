import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client';

export interface PublishedModel {
  schemaVersion: 1;
  sessionId: string;
  modelId: string;
  versionId: string;
  title: string;
  /** Explicit parent turn for nested PTC results, whose event has no turn field. */
  turn?: number;
}

export interface ModelTurnData { models: readonly PublishedModel[] }
interface ModelTurnState extends ModelTurnData { turn: number }
export const MODEL_TURN_KIND = 'freecad' as const;

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap { freecad: ModelTurnData }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function publishedModelFromMeta(meta: unknown): PublishedModel | null {
  if (!record(meta) || !record(meta.freecad)) return null;
  const model = meta.freecad;
  if (model.schemaVersion !== 1) return null;
  if (!['sessionId', 'modelId', 'versionId', 'title'].every((key) => typeof model[key] === 'string' && model[key].length > 0)) return null;
  if (model.turn !== undefined && (!Number.isInteger(model.turn) || Number(model.turn) < 0)) return null;
  return { schemaVersion: 1, sessionId: model.sessionId as string, modelId: model.modelId as string, versionId: model.versionId as string, title: model.title as string, ...(model.turn === undefined ? {} : { turn: Number(model.turn) }) };
}

export function modelEvent(type: string, data: unknown): { turn: number; model: PublishedModel } | null {
  if (!record(data)) return null;
  if (type === 'tool/result') {
    if (!record(data.message) || data.message.isError === true || !Number.isInteger(data.turn)) return null;
  } else if (type === 'tool/ptc-dispatch') {
    if (data.isError !== false) return null;
  } else return null;
  const model = publishedModelFromMeta(data.meta);
  const turn = type === 'tool/result' ? data.turn : model?.turn;
  if (!model || !Number.isInteger(turn) || Number(turn) < 0) return null;
  return { turn: Number(turn), model };
}

/** Durable successful tool results own their exact versions; no "latest" lookup enters the transcript. */
export const modelTurnDefinition: ConversationNodeDefinition<ModelTurnState> = {
  // DSH requires a definition's Location data key to equal its owned kind.
  kind: MODEL_TURN_KIND,
  match(event) {
    if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' };
    const result = modelEvent(event.type, event.data);
    return result ? { id: String(result.turn), role: 'start' } : null;
  },
  start(_context, match) {
    if (match.event.type === 'turn/start') return { turn: match.event.data.turn, models: [] };
    const result = modelEvent(match.event.type, match.event.data);
    if (!result) throw new Error('FreeCAD result cannot initialize a turn without valid version metadata');
    return { turn: result.turn, models: [result.model] };
  },
  update(context, match) {
    const result = modelEvent(match.event.type, match.event.data);
    if (!result || result.turn !== context.state.turn) return context.state;
    const { model } = result;
    if (context.state.models.some((item) => item.versionId === model.versionId)) return context.state;
    return { ...context.state, models: [...context.state.models, model] };
  },
  buildLocationData(context, scope, previous) {
    if (scope !== 'turn' || !context.state) return null;
    if (previous?.kind === 'turn' && previous.key === MODEL_TURN_KIND && previous.turn === context.state.turn && previous.value.models === context.state.models) return previous;
    return { kind: 'turn', key: MODEL_TURN_KIND, turn: context.state.turn, value: { models: context.state.models } };
  },
};
