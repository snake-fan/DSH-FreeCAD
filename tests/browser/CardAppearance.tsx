import { useEffect, useState, type ComponentProps } from 'react';
import { ModelCard } from '../../packages/client/src/index.js';
import { WorkspaceState } from '../../packages/client/src/workspace.js';
import { DrawingClient } from '../../packages/client/src/drawings.js';
import type { ModelVersion, PreviewScene } from '../../packages/contracts/src/index.js';

/** Real CAD data, isolated UI fixture: no Host, modeling process or download. */
export function CardAppearance() {
  const [props, setProps] = useState<ComponentProps<typeof ModelCard> | null>(null);
  useEffect(() => {
    let workspace: WorkspaceState | undefined;
    let drawings: DrawingClient | undefined;
    let disposed = false;
    const query = new URLSearchParams(window.location.search);
    const nativeAssembly = query.has('nativeAssembly');
    const nativePart = query.get('nativePart');
    const versionUrl = nativePart ? `/native-part/${encodeURIComponent(nativePart)}.json` : nativeAssembly ? '/native-assembly-version.json' : '/model-version.json';
    const previewUrl = nativePart ? `/native-part/${encodeURIComponent(nativePart)}-preview.json` : nativeAssembly ? '/native-assembly-preview.json' : '/preview.json';
    void Promise.all([fetch(versionUrl).then(r => r.json()), fetch(previewUrl).then(r => r.json())]).then(([version, scene]: [ModelVersion, PreviewScene]) => {
      if (disposed) return;
      version = { ...version, inspection: { ...version.inspection, capabilities: { operations: [], exportFormats: ['fcstd', 'step', 'stl'] } } };
      workspace = new WorkspaceState(version.sessionId, async endpoint => endpoint === 'freecad/list' ? [version] : []);
      drawings = new DrawingClient(version.sessionId, async () => [], () => {}, () => {});
      const input = { phase: 'plain', draftRev: 0, occurrences: [] };
      let previewAttempts = 0;
      setProps({ model: { versionId: version.versionId, title: version.title },
        cad: { id: version.sessionId, workspace, drawings, preview: async () => {
          if (query.has('previewFailure') && previewAttempts++ === 0) throw new Error('测试：预览暂时不可用');
          return scene;
        }, open: () => {}, edit: async () => {}, select: async () => {},
          formats: async () => ({ importFormats: [], exportFormats: ['fcstd', 'step', 'stl'], operations: [] }), export: async () => {}, insert: () => false, updateSelection: async () => ({ ok: false }) },
        useInput: ((selector: (value: unknown) => unknown) => selector(input)) as ComponentProps<typeof ModelCard>['useInput'],
        inputActions: { captureInsertion: () => ({ start: 0, end: 0 }), persistDraft: () => {} } as unknown as ComponentProps<typeof ModelCard>['inputActions'],
      });
    });
    return () => { disposed = true; workspace?.dispose(); drawings?.dispose(); };
  }, []);
  return <main style={{ width: 'min(720px, calc(100% - 32px))', margin: new URLSearchParams(window.location.search).has('offscreen') ? '2400px auto 36px' : '36px auto', fontFamily: 'system-ui' }}>{props && <ModelCard {...props} />}</main>;
}
