import { useEffect, useState } from 'react';
import type { DrawingRecord } from '../../packages/contracts/src/index.js';
import { DrawingCard } from '../../packages/client/src/DrawingCard.js';
import { DrawingClient } from '../../packages/client/src/drawings.js';
import { drawingFcstd, drawingFixture, drawingSvg } from '../fixtures/drawing.js';

export function DrawingAppearance() {
  const [value, setValue] = useState<{ client: DrawingClient; drawing: DrawingRecord }>();
  const [navigation, setNavigation] = useState(''); const [expanded, setExpanded] = useState(false);
  const [failure, setFailure] = useState<string>();
  useEffect(() => {
    let client: DrawingClient | undefined, disposed = false;
    void (async () => {
      const query = new URLSearchParams(window.location.search);
      let svg = drawingSvg;
      if (query.has('unsafe')) svg = svg.replace('</svg>', '<script>window.__drawingExecuted=true</script><image href="/drawing-external-resource" width="1" height="1"/></svg>').replace('<svg ', '<svg onload="window.__drawingExecuted=true" ');
      const native = query.has('nativeDrawing');
      const drawing = native ? await fetch('/native-drawing.json').then(r => r.json()) as DrawingRecord : await drawingFixture(svg);
      const bytes = native ? {
        svg: new Uint8Array(await (await fetch('/native-drawing.svg')).arrayBuffer()),
        fcstd: new Uint8Array(await (await fetch('/native-drawing.FCStd')).arrayBuffer()),
      } : { svg: new TextEncoder().encode(svg), fcstd: new TextEncoder().encode(drawingFcstd) };
      if (disposed) return;
      client = new DrawingClient(drawing.sessionId, async (endpoint, payload) => {
        if (endpoint === 'freecad/drawing') return drawing;
        if (endpoint === 'freecad/drawings') return [drawing];
        const format = payload.format as 'svg' | 'fcstd', offset = Number(payload.offset), data = bytes[format];
        const chunk = data.slice(offset, offset + 65536);
        return { ...drawing.artifacts[format], data: btoa(String.fromCharCode(...chunk)), offset, total: data.length, eof: offset + chunk.length === data.length };
      }, id => { setNavigation(`drawing:${id}`); setExpanded(true); }, id => setNavigation(`model:${id}`));
      setValue({ client, drawing });
    })().catch(error => setFailure(String(error)));
    return () => { disposed = true; client?.dispose(); };
  }, []);
  return <main style={{ width: expanded ? 'min(1100px, calc(100% - 24px))' : 'min(720px, calc(100% - 32px))', margin: '24px auto', fontFamily: 'system-ui' }}>
    {failure && <p role="alert">{failure}</p>}
    {value && <DrawingCard drawings={value.client} drawing={value.drawing} expanded={expanded} />}
    <output data-testid="drawing-navigation">{navigation}</output>
  </main>;
}
