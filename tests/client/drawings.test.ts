import test from 'node:test';
import assert from 'node:assert/strict';
import { DrawingClient } from '../../packages/client/src/drawings.js';
import { drawingAddress, drawingEvent, drawingTurnDefinition, historyDrawingsForTurn, parseDrawingAddress, publishedDrawingFromMeta } from '../../packages/client/src/turn-drawings.js';
import { publishedModelFromMeta } from '../../packages/client/src/turn-models.js';
import { drawingChunk, drawingFixture, drawingSvg } from '../fixtures/drawing.js';

const published = { schemaVersion: 1 as const, kind: 'drawing' as const, sessionId: 'chat', drawingId: 'd1', sourceModelId: 'bracket', sourceVersionId: 'v5', title: 'Drawing', turn: 3 };
test('drawing metadata is independent of model results and pins the source through native/PTC replay', () => {
  const meta = { freecadDrawing: published };
  assert.equal(publishedModelFromMeta(meta), null);
  assert.deepEqual(publishedDrawingFromMeta(meta), published);
  assert.equal(drawingEvent('tool/result', { turn: 3, message: {}, meta })?.drawing.sourceVersionId, 'v5');
  assert.equal(drawingEvent('tool/ptc-dispatch', { isError: false, meta })?.turn, 3);
  assert.equal(drawingEvent('tool/result', { turn: 3, message: { isError: true }, meta }), null);
  assert.equal(drawingEvent('tool/ptc-dispatch', { isError: false, meta: { freecadDrawing: { ...published, turn: undefined } } }), null);
  assert.equal(publishedDrawingFromMeta({ freecadDrawing: { ...published, sourceVersionId: '' } }), null);
});
test('drawing Location owns its distinct data key and preserves snapshot identity', () => {
  const context: Parameters<NonNullable<typeof drawingTurnDefinition.buildLocationData>>[0] = {
    key: 'freecadDrawing:3', kind: drawingTurnDefinition.kind, id: '3', matches: [], start: undefined, current: new Map(), state: { turn: 3, drawings: [published] },
  };
  const location = drawingTurnDefinition.buildLocationData!(context, 'turn', null);
  assert.equal(location?.key, drawingTurnDefinition.kind);
  assert.equal(location?.key, 'freecadDrawing');
  assert.equal(drawingTurnDefinition.buildLocationData!(context, 'turn', location), location);
  assert.equal(drawingTurnDefinition.buildLocationData!(context, 'step', null), null);
});
test('drawing history restores only its saved turn without duplicating native metadata or changing source versions', async () => {
  const base = await drawingFixture();
  const records = [base, base, { ...base, drawingId: 'other', presentationTurn: 4 }, { ...base, drawingId: 'unowned', presentationTurn: undefined }];
  assert.deepEqual(historyDrawingsForTurn(3, [], records, new Set()), [base]);
  assert.deepEqual(historyDrawingsForTurn(3, [{ drawingId: base.drawingId }], records, new Set()), []);
  assert.deepEqual(historyDrawingsForTurn(3, [], records, new Set([base.drawingId])), []);
  assert.equal(historyDrawingsForTurn(3, [], records, new Set())[0].sourceVersionId, 'version-hole-5mm');
  const address = drawingAddress('chat/中文', 'drawing one');
  assert.deepEqual(parseDrawingAddress(address), { sessionId: 'chat/中文', drawingId: 'drawing one' });
  assert.equal(parseDrawingAddress('dsh-resource://freecad/session/chat/version'), null);
  assert.equal(parseDrawingAddress('dsh-resource://freecad/drawing/%XX/x'), null);
});
test('drawing history rejects foreign sessions and retains the last validated record', async () => {
  const drawing = await drawingFixture(); let foreign = false;
  const client = new DrawingClient(drawing.sessionId, async () => [{ ...drawing, sessionId: foreign ? 'foreign' : drawing.sessionId }, drawing], () => {}, () => {});
  await client.refresh(); assert.equal(client.getSnapshot().records.length, 1);
  client.markRepresented([drawing.drawingId]); foreign = true; await client.refresh();
  assert.match(client.getSnapshot().error!, /会话/); assert.equal(client.getSnapshot().records[0].sessionId, drawing.sessionId);
  assert.ok(client.getSnapshot().represented.has(drawing.drawingId)); client.dispose();
});
test('drawing chunks preserve fixed file identity, order and hash across multiple reads', async () => {
  const svg = drawingSvg.replace('</svg>', `<!--${'x'.repeat(70000)}--></svg>`); const drawing = await drawingFixture(svg);
  const offsets: number[] = [];
  const client = new DrawingClient(drawing.sessionId, async (endpoint, payload) => {
    if (endpoint === 'freecad/drawing') return drawing;
    offsets.push(Number(payload.offset)); return drawingChunk(drawing, svg, Number(payload.offset));
  }, () => {}, () => {});
  assert.equal((await client.load(drawing.drawingId)).svg, svg); assert.deepEqual(offsets, [0, 65536]); client.dispose();
  const badIdentity = new DrawingClient(drawing.sessionId, async () => ({ ...drawingChunk(drawing, svg, 0), sha256: 'b'.repeat(64) }), () => {}, () => {});
  await assert.rejects(badIdentity.file(drawing, 'svg'), /身份/); badIdentity.dispose();
  const short = await drawingFixture();
  const badBytes = new DrawingClient(short.sessionId, async () => drawingChunk(short, drawingSvg.replace('white', 'black'), 0), () => {}, () => {});
  await assert.rejects(badBytes.file(short, 'svg'), /校验/); badBytes.dispose();
});
