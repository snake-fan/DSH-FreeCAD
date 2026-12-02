import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { FreeCadDrawingPublished } from '../../contracts/src/index.js';

export type PublishedDrawing = FreeCadDrawingPublished;
export interface DrawingTurnData { drawings: readonly PublishedDrawing[] }
interface DrawingTurnState extends DrawingTurnData { turn: number }
export const DRAWING_TURN_KIND = 'freecadDrawing' as const;

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap { freecadDrawing: DrawingTurnData }
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export function publishedDrawingFromMeta(meta: unknown): PublishedDrawing | null {
  if (!record(meta) || !record(meta.freecadDrawing)) return null;
  const drawing = meta.freecadDrawing;
  if (drawing.schemaVersion !== 1 || drawing.kind !== 'drawing') return null;
  if (!['sessionId', 'drawingId', 'sourceModelId', 'sourceVersionId', 'title'].every(key => typeof drawing[key] === 'string' && drawing[key].length > 0)) return null;
  if (drawing.turn !== undefined && (!Number.isSafeInteger(drawing.turn) || Number(drawing.turn) < 0)) return null;
  return { schemaVersion: 1, kind: 'drawing', sessionId: drawing.sessionId as string, drawingId: drawing.drawingId as string,
    sourceModelId: drawing.sourceModelId as string, sourceVersionId: drawing.sourceVersionId as string, title: drawing.title as string,
    ...(drawing.turn === undefined ? {} : { turn: Number(drawing.turn) }) };
}

export function drawingEvent(type: string, data: unknown): { turn: number; drawing: PublishedDrawing } | null {
  if (!record(data)) return null;
  if (type === 'tool/result') {
    if (!record(data.message) || data.message.isError === true || !Number.isSafeInteger(data.turn)) return null;
  } else if (type === 'tool/ptc-dispatch') {
    if (data.isError !== false) return null;
  } else return null;
  const drawing = publishedDrawingFromMeta(data.meta);
  const turn = type === 'tool/result' ? data.turn : drawing?.turn;
  if (!drawing || !Number.isSafeInteger(turn) || Number(turn) < 0) return null;
  return { turn: Number(turn), drawing };
}

export const drawingTurnDefinition: ConversationNodeDefinition<DrawingTurnState> = {
  kind: DRAWING_TURN_KIND,
  match(event) {
    if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' };
    const result = drawingEvent(event.type, event.data);
    return result ? { id: String(result.turn), role: 'start' } : null;
  },
  start(_context, match) {
    if (match.event.type === 'turn/start') return { turn: match.event.data.turn, drawings: [] };
    const result = drawingEvent(match.event.type, match.event.data);
    if (!result) throw new Error('Engineering drawing requires fixed source metadata');
    return { turn: result.turn, drawings: [result.drawing] };
  },
  update(context, match) {
    const result = drawingEvent(match.event.type, match.event.data);
    if (!result || result.turn !== context.state.turn || context.state.drawings.some(item => item.drawingId === result.drawing.drawingId)) return context.state;
    return { ...context.state, drawings: [...context.state.drawings, result.drawing] };
  },
  buildLocationData(context, scope, previous) {
    if (scope !== 'turn' || !context.state) return null;
    if (previous?.kind === 'turn' && previous.key === DRAWING_TURN_KIND && previous.turn === context.state.turn && previous.value.drawings === context.state.drawings) return previous;
    return { kind: 'turn', key: DRAWING_TURN_KIND, turn: context.state.turn, value: { drawings: context.state.drawings } };
  },
};

export function drawingAddress(sessionId: string, drawingId: string): string {
  return `dsh-resource://freecad/drawing/${encodeURIComponent(sessionId)}/${encodeURIComponent(drawingId)}`;
}

export function parseDrawingAddress(address: string): { sessionId: string; drawingId: string } | null {
  try {
    const match = /^dsh-resource:\/\/freecad\/drawing\/([^/]+)\/([^/?#]+)$/.exec(address);
    return match ? { sessionId: decodeURIComponent(match[1]), drawingId: decodeURIComponent(match[2]) } : null;
  } catch { return null; }
}

/** Recovery has no "latest model" fallback: each record owns one explicit turn. */
export function historyDrawingsForTurn<T extends { drawingId: string; presentationTurn?: number; createdAt: string }>(
  turn: number, toolDrawings: readonly Pick<PublishedDrawing, 'drawingId'>[], records: readonly T[], represented: ReadonlySet<string>,
): T[] {
  if (!Number.isSafeInteger(turn) || turn < 0) return [];
  const excluded = new Set([...represented, ...toolDrawings.map(drawing => drawing.drawingId)]);
  return [...new Map(records.map(drawing => [drawing.drawingId, drawing])).values()]
    .filter(drawing => !excluded.has(drawing.drawingId) && drawing.presentationTurn === turn)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.drawingId.localeCompare(b.drawingId));
}
