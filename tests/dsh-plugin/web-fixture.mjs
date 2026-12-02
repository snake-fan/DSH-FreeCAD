/** Host-only test fixture: replays real CAD versions, never calls an LLM. */
import { readFile, writeFile } from 'node:fs/promises';
export const name = 'freecad-web-fixture';
export const inject = ['sessions', 'tools', 'sessionController'];
export async function apply(ctx) {
  const config = JSON.parse(await readFile(process.env.DSH_FREECAD_UI_FIXTURE, 'utf8'));
  const report = JSON.parse(await readFile(config.reportPath, 'utf8'));
  let found = await ctx.sessionController.resolveAgent(config.sessionId);
  if ('error' in found) {
    const created = await ctx.sessionController.create({ sessionId: config.sessionId, cwd: config.cwd });
    found = await ctx.sessionController.resolveAgent(created.sessionId);
  }
  if ('error' in found) throw found.error;
  const session = found.agent.session;
  if (!session.snapshotEvents().some(event => event.type === 'tool/result')) {
    for (const [index, source] of [report.original, report.edited].entries()) {
      const model = { ...source, sessionId: session.id };
      const turn = index + 1, callId = `fixture-freecad-${turn}`;
      const name = index === 0 ? 'freecad_create_bracket' : 'freecad_change_hole';
      const args = JSON.stringify(index === 0 ? { holeDiameter: 5 } : { versionId: report.original.versionId, diameter: 8 });
      const assistant = (id, content) => ({ id, role: 'assistant', source: { kind: 'model', provider: 'local-fixture', model: 'no-llm' }, content });
      session.append('turn/start', { turn });
      session.append('user/message', { id: `fixture-user-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `UI fixture replay（未调用 LLM）：查看真实 FreeCAD 生成的 ${model.inspection.parameters.holeDiameter} mm 孔安装支架。` }] }, { surfaceOp: 'append' });
      session.append('step/start', { turn, step: 1 });
      // The durable reader requires a model-advertised call before call/result.
      session.append('assistant/message', { turn, step: 1, message: assistant(`fixture-call-${turn}`, [{ type: 'tool-call', id: callId, name, arguments: args }]), stream: [] }, { surfaceOp: 'append' });
      session.append('tool/call', { turn, step: 1, callId, name, arguments: args });
      session.append('tool/result', { turn, step: 1, message: { id: `fixture-result-${turn}`, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: JSON.stringify(model) }] }, meta: { freecad: { schemaVersion: 1, sessionId: session.id, modelId: model.modelId, versionId: model.versionId, title: model.title, turn } } }, { surfaceOp: 'append' });
      session.append('assistant/message', { turn, step: 1, message: assistant(`fixture-answer-${turn}`, [{ type: 'text', text: `已回放真实 CAD 结果：孔径 ${model.inspection.parameters.holeDiameter} mm。下方为固定版本预览。` }]), stream: [] }, { surfaceOp: 'append' });
      session.append('step/end', { turn, step: 1 });
      session.append('turn/end', { turn, reason: { kind: 'completed' } });
    }
    await ctx.sessionController.rename({ sessionId: session.id, title: config.title });
  }
  const flushed = await ctx.sessions.flush(session);
  await writeFile(config.fixtureResult, JSON.stringify({ sessionId: session.id, flushed, events: session.snapshotEvents().length, toolSchemas: ctx.tools.schemas().filter(tool => tool.name.startsWith('freecad_')) }, null, 2));
}
