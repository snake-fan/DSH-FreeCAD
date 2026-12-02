/** Isolated host replay of measured CAD results. No LLM or modeling calls. */
import { readFile, writeFile } from 'node:fs/promises';
export const name = 'freecad-parts-web-fixture';
export const inject = ['sessions', 'tools', 'sessionController'];
export async function apply(ctx) {
  const config = JSON.parse(await readFile(process.env.DSH_FREECAD_UI_FIXTURE, 'utf8'));
  const report = JSON.parse(await readFile(config.reportPath, 'utf8'));
  if (report.passed !== true) throw new Error('Native part integration must pass before UI replay');
  let found = await ctx.sessionController.resolveAgent(config.sessionId);
  if ('error' in found) {
    await ctx.sessionController.create({ sessionId: config.sessionId, cwd: config.cwd });
    found = await ctx.sessionController.resolveAgent(config.sessionId);
  }
  if ('error' in found) throw found.error;
  const session = found.agent.session;
  if (!session.snapshotEvents().some(event => event.type === 'tool/result')) {
    for (const [index, key] of ['plate', 'edited', 'enclosure', 'enclosureEdited'].entries()) {
      const turn = index + 1, source = report[key];
      const model = { ...source, sessionId: session.id, presentationTurn: turn };
      const width = model.inspection.partDesign.parameters.find(parameter => parameter.name === 'Width').value;
      const edited = key === 'edited' || key === 'enclosureEdited';
      const name = edited ? 'freecad_edit_model' : 'freecad_create_part', callId = `parts-fixture-${turn}`;
      const args = JSON.stringify(edited ? { versionId: report[key === 'edited' ? 'plate' : 'enclosure'].versionId,
        operation: { kind: 'set-property', objectId: 'Parameters', property: 'Width', value: width } }
        : { title: model.title, design: config.designs[key] });
      const assistant = (id, content) => ({ id, role: 'assistant', source: { kind: 'model', provider: 'local-fixture', model: 'no-llm' }, content });
      session.append('turn/start', { turn });
      session.append('user/message', { id: `parts-user-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `UI fixture（未调用 LLM）：查看真实 FreeCAD 生成的 ${model.title}，宽度 ${width} mm。` }] }, { surfaceOp: 'append' });
      session.append('step/start', { turn, step: 1 });
      session.append('assistant/message', { turn, step: 1, message: assistant(`parts-call-${turn}`, [{ type: 'tool-call', id: callId, name, arguments: args }]), stream: [] }, { surfaceOp: 'append' });
      session.append('tool/call', { turn, step: 1, callId, name, arguments: args });
      session.append('tool/result', { turn, step: 1, message: { id: `parts-result-${turn}`, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: JSON.stringify(model) }] },
        meta: { freecad: { schemaVersion: 1, sessionId: session.id, modelId: model.modelId, versionId: model.versionId, title: model.title, turn } } }, { surfaceOp: 'append' });
      session.append('assistant/message', { turn, step: 1, message: assistant(`parts-answer-${turn}`, [{ type: 'text', text: `已回放真实参数化零件，固定版本 ${model.versionId.slice(0, 8)}，宽度 ${width} mm。` }]), stream: [] }, { surfaceOp: 'append' });
      session.append('step/end', { turn, step: 1 });
      session.append('turn/end', { turn, reason: { kind: 'completed' } });
    }
    await ctx.sessionController.rename({ sessionId: session.id, title: config.title });
  }
  const flushed = await ctx.sessions.flush(session);
  await writeFile(config.fixtureResult, JSON.stringify({ sessionId: session.id, flushed, events: session.snapshotEvents().length,
    toolSchemas: ctx.tools.schemas().filter(tool => tool.name.startsWith('freecad_')) }, null, 2));
}
