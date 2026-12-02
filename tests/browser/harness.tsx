import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { GeometryReference, PreviewScene } from '../../packages/contracts/src/index.js';
import { ModelViewer } from '../../packages/viewer/src/ModelViewer.js';
import { validatePreview } from '../../packages/client/src/preview.js';
import { CardAppearance } from './CardAppearance.js';
import { DrawingAppearance } from './DrawingAppearance.js';
import { WorkingModel } from './WorkingModel.js';
import { PreviewBenchmark } from './PreviewBenchmark.js';

function Harness() {
  const [scene, setScene] = useState<PreviewScene | null>(null);
  const [selection, setSelection] = useState<GeometryReference[]>([]);
  const [mounted, setMounted] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const nativePart = query.get('nativePart');
    const resource = nativePart ? `/native-part/${encodeURIComponent(nativePart)}-preview.json` : query.has('nativeAssembly') ? '/native-assembly-preview.json' : query.has('assembly') ? '/assembly-preview.json' : query.has('mesh') ? '/mesh-preview.json' : '/preview.json';
    void fetch(resource).then(async (response) => {
      if (!response.ok) throw new Error(await response.text());
      const value = await response.json() as PreviewScene;
      setScene(validatePreview(value, value.versionId));
    }).catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)));
  }, []);
  return <main style={{ width: 'min(100%, 1000px)', margin: '20px auto', fontFamily: 'system-ui' }}>
    <h1 style={{ fontSize: 20 }}>FreeCAD 真实模型预览验证</h1>
    <p>数据来自本机 FreeCAD 集成测试；本页用于验证预览组件，不代表 DSH 宿主验收。</p>
    <button type="button" onClick={() => setMounted((value) => !value)}>{mounted ? '卸载预览' : '重新挂载'}</button>
    {failure && <p role="alert">{failure}</p>}
    {scene && <div data-testid="scene" data-version={scene.versionId} data-model={scene.modelId}>
      {mounted && <ModelViewer scene={scene} selection={selection} onSelectionChange={setSelection} height={480} />}
      <pre data-testid="selection" style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(selection)}</pre>
      <p data-testid="geometry-summary">{scene.meshes.length} 个对象，{scene.meshes.reduce((count, mesh) => count + mesh.faces.length, 0)} 个 CAD 面</p>
    </div>}
  </main>;
}

const query = new URLSearchParams(window.location.search);
createRoot(document.getElementById('root')!).render(query.has('previewBenchmark') ? <PreviewBenchmark /> : query.has('workingModel') ? <WorkingModel /> : query.has('drawing') || query.has('nativeDrawing') ? <DrawingAppearance /> : query.has('card') ? <CardAppearance /> : <Harness />);
