/** Isolated host fixture: replay measured TechDraw artifacts, never call an LLM. */
import { readFile, writeFile } from 'node:fs/promises';
export const name = 'freecad-drawing-web-fixture';
export const inject = ['sessions', 'tools', 'sessionController'];
export async function apply(ctx) {
  const config = JSON.parse(await readFile(process.env.DSH_FREECAD_UI_FIXTURE, 'utf8'));
  const report = JSON.parse(await readFile(config.reportPath, 'utf8'));
  let found = await ctx.sessionController.resolveAgent(config.sessionId);
  if ('error' in found) {
    await ctx.sessionController.create({ sessionId: config.sessionId, cwd: config.cwd });
    found = await ctx.sessionController.resolveAgent(config.sessionId);
  }
  if ('error' in found) throw found.error;
  const session = found.agent.session;
  if (!session.snapshotEvents().some(event => event.type === 'tool/result')) {
    for (const [index, source] of [report.original, report.edited].entries()) {
      const turn = index + 1;
      const drawing = { ...source, sessionId: session.id, presentationTurn: turn };
      const name = 'freecad_create_drawing', callId = `drawing-fixture-${turn}`;
      const args = JSON.stringify({ versionId: drawing.sourceVersionId, title: drawing.title });
      const assistant = (id, content) => ({ id, role: 'assistant', source: { kind: 'model', provider: 'local-fixture', model: 'no-llm' }, content });
      session.append('turn/start', { turn });
      session.append('user/message', { id: `drawing-user-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `UI fixture（未调用 LLM）：查看真实 TechDraw 生成的 ${index ? 8 : 5} mm 孔支架图纸。` }] }, { surfaceOp: 'append' });
      session.append('step/start', { turn, step: 1 });
      session.append('assistant/message', { turn, step: 1, message: assistant(`drawing-call-${turn}`, [{ type: 'tool-call', id: callId, name, arguments: args }]), stream: [] }, { surfaceOp: 'append' });
      session.append('tool/call', { turn, step: 1, callId, name, arguments: args });
      session.append('tool/result', { turn, step: 1, message: { id: `drawing-result-${turn}`, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: JSON.stringify(drawing) }] },
        meta: { freecadDrawing: { schemaVersion: 1, kind: 'drawing', sessionId: session.id, drawingId: drawing.drawingId,
          sourceModelId: drawing.sourceModelId, sourceVersionId: drawing.sourceVersionId, title: drawing.title, turn } } }, { surfaceOp: 'append' });
      session.append('assistant/message', { turn, step: 1, message: assistant(`drawing-answer-${turn}`, [{ type: 'text', text: `已回放真实工程图，固定来源版本 ${drawing.sourceVersionId.slice(0, 8)}。` }]), stream: [] }, { surfaceOp: 'append' });
      session.append('step/end', { turn, step: 1 });
      session.append('turn/end', { turn, reason: { kind: 'completed' } });
    }
    await ctx.sessionController.rename({ sessionId: session.id, title: config.title });
  }
  const flushed = await ctx.sessions.flush(session);
  await writeFile(config.fixtureResult, JSON.stringify({ sessionId: session.id, flushed, events: session.snapshotEvents().length,
    toolSchemas: ctx.tools.schemas().filter(tool => tool.name.startsWith('freecad_')) }, null, 2));
}
