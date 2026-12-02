import { useEffect, useState, type ComponentProps } from 'react';
import { ModelCard } from '../../packages/client/src/index.js';
import { WorkspaceState } from '../../packages/client/src/workspace.js';
import { DrawingClient } from '../../packages/client/src/drawings.js';
import { modelAddress, serializeReference } from '../../packages/client/src/references.js';
import { workingModelAddress } from '../../packages/client/src/working-model.js';
import type { EditorRecord } from '../../packages/core/src/store.js';
import type { ModelVersion, PreviewScene } from '../../packages/contracts/src/index.js';

type CardProps = ComponentProps<typeof ModelCard>;
interface Fixture {
  props: CardProps;
  save(): Promise<void>;
  conflict(): Promise<void>;
  automatic(): Promise<void>;
  changeEditor(): Promise<void>;
  acknowledge(): void;
}

/** UI-only publication controls, rendering real saved FreeCAD meshes. No visible editor is launched. */
export function WorkingModel() {
  const [fixture, setFixture] = useState<Fixture | null>(null);
  const [mount, setMount] = useState(0);
  const [opened, setOpened] = useState('');
  const [submitted, setSubmitted] = useState('');
  useEffect(() => {
    let workspace: WorkspaceState | undefined, drawings: DrawingClient | undefined;
    let disposed = false;
    void fetch('/working-model-fixture.json').then(response => response.json()).then((variants: { version: ModelVersion; scene: PreviewScene }[]) => {
      if (disposed) return;
      const [original, manual, agent] = variants.map(item => item.version) as [ModelVersion, ModelVersion, ModelVersion];
      let versions = [{ ...original, isCurrent: true }];
      let editor: EditorRecord = { editId: 'fixture-editor', sessionId: original.sessionId, modelId: original.modelId,
        baseVersionId: original.versionId, loadedVersionId: original.versionId, expectedCurrentVersionId: original.versionId,
        advance: true, workspace: '/ui-only', createdAt: original.createdAt, state: 'open', revision: 3, dirty: false };
      let acknowledge = () => {};
      workspace = new WorkspaceState(original.sessionId, async endpoint => endpoint === 'freecad/list' ? versions : [editor]);
      drawings = new DrawingClient(original.sessionId, async () => [], () => {}, () => {});
      const workspaceState = workspace;
      const scene = variants[0]!.scene;
      const input = { phase: 'plain', draftRev: 0, occurrences: [{ source: 'freecad', ref: serializeReference({
        modelId: original.modelId, versionId: original.versionId, objectId: scene.meshes[0]!.objectId,
        elementType: 'face', elementKey: 'Face6',
      }) }] };
      setFixture({
        props: { model: original, cad: { id: original.sessionId, workspace, drawings,
          preview: async versionId => variants.find(item => item.version.versionId === versionId)!.scene,
          open: (versionId, working) => setOpened(working ? workingModelAddress(original.sessionId, original.modelId) : modelAddress(original.sessionId, versionId)),
          edit: async () => {}, formats: async () => ({ operations: [], importFormats: [], exportFormats: ['fcstd'] }), export: async () => {}, insert: () => false,
          updateSelection: async () => ({ ok: false }),
          select: async (version, expected, revision) => {
            setSubmitted(JSON.stringify({ versionId: version.versionId, expected, revision }));
            if (revision !== editor.revision) throw new Error('FreeCAD 中的修改已变化，请重新选择要保存的结果。');
            editor = { ...editor, pendingSync: { commandId: 'ui-only', versionId: version.versionId,
              expectedCurrentVersionId: expected, expectedRevision: revision!, automatic: false, expiresAt: new Date(Date.now() + 30000).toISOString() } };
            await workspaceState.refresh();
            await new Promise<void>(resolve => { acknowledge = resolve; });
            versions = versions.map(item => ({ ...item, isCurrent: item.versionId === version.versionId, conflictResolved: true }));
            editor = { ...editor, loadedVersionId: version.versionId, baseVersionId: version.versionId, dirty: false,
              expectedCurrentVersionId: version.versionId, revision: revision! + 1, pendingSync: undefined };
            await workspaceState.refresh();
          },
        },
        useInput: ((selector: (value: unknown) => unknown) => selector(input)) as CardProps['useInput'],
        inputActions: { captureInsertion: () => ({ start: 0, end: 0 }), persistDraft: () => {} } as unknown as CardProps['inputActions'] },
        async save() {
          versions = [{ ...original, isCurrent: false }, { ...manual, isCurrent: true, source: 'manual', publication: 'current' }];
          editor = { ...editor, baseVersionId: manual.versionId, revision: editor.revision! + 1, dirty: false };
          await workspaceState.refresh();
        },
        async conflict() {
          const baseline = new URLSearchParams(window.location.search).has('agentBaseline') ? original : manual;
          versions = [{ ...original, isCurrent: baseline === original }, { ...manual, isCurrent: baseline === manual, source: 'manual', publication: 'current' },
            { ...agent, isCurrent: false, source: 'agent', publication: 'conflict', conflictResolved: false }];
          editor = { ...editor, baseVersionId: baseline.versionId, revision: 4 };
          await workspaceState.refresh();
        },
        async automatic() {
          versions = [{ ...original, isCurrent: true }, { ...agent, isCurrent: false, source: 'agent', publication: 'conflict', conflictResolved: false }];
          editor = { ...editor, pendingSync: { commandId: 'ui-auto', versionId: agent.versionId,
            expectedCurrentVersionId: original.versionId, expectedRevision: editor.revision!, automatic: true, expiresAt: new Date(Date.now() + 30000).toISOString() } };
          acknowledge = () => {
            versions = versions.map(item => ({ ...item, isCurrent: item.versionId === agent.versionId, conflictResolved: true }));
            editor = { ...editor, baseVersionId: agent.versionId, loadedVersionId: agent.versionId, pendingSync: undefined };
            void workspaceState.refresh();
          };
          await workspaceState.refresh();
        },
        async changeEditor() { editor = { ...editor, revision: editor.revision! + 1, dirty: true }; await workspaceState.refresh(); },
        acknowledge() { acknowledge(); },
      });
    });
    return () => { disposed = true; workspace?.dispose(); drawings?.dispose(); };
  }, []);
  return <main style={{ width: 'min(720px, calc(100% - 32px))', margin: '24px auto', fontFamily: 'system-ui' }}>
    <div aria-label="UI fixture controls">
      <button onClick={() => void fixture?.save()}>模拟手动保存</button>
      <button onClick={() => void fixture?.conflict()}>模拟并发修改</button>
      <button onClick={() => void fixture?.automatic()}>模拟自动同步</button>
      <button onClick={() => void fixture?.changeEditor()}>模拟未保存修改</button>
      <button onClick={() => fixture?.acknowledge()}>确认同步回执</button>
      <button onClick={() => setMount(value => value + 1)}>重新挂载模型卡</button>
    </div>
    {fixture && <ModelCard key={mount} {...fixture.props} />}
    <output data-testid="opened-address" style={{ overflowWrap: 'anywhere' }}>{opened}</output>
    <output data-testid="submitted-choice" style={{ display: 'block', overflowWrap: 'anywhere' }}>{submitted}</output>
  </main>;
}
