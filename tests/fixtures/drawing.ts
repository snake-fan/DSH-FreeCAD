import type { DrawingRecord } from '../../packages/contracts/src/index.js';

/** UI/transport fixture only; this is not evidence of native TechDraw generation. */
export const drawingSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="297mm" height="210mm" viewBox="0 0 297 210">
<rect width="297" height="210" fill="white"/><g fill="none" stroke="#17212d" stroke-width=".35"><rect x="10" y="10" width="277" height="190"/>
<path d="M52 110h80v-60h-8v52H52zM52 30h80v12H52zM173 110h60v-60h-8v52h-52z"/><circle cx="89" cy="36" r="5"/>
<path d="M52 116v12m80-12v12M52 124h80m-80 0 3-1.5m-3 1.5 3 1.5m77-1.5-3-1.5m3 1.5-3 1.5M139 50h12m-12 60h12m-4-60v60"/>
<path d="M172 177h115m-115 12h115m-70-12v23"/></g><g font-family="Arial,sans-serif" fill="#17212d" font-size="4"><text x="86" y="122">40</text><text x="149" y="82">30</text><text x="80" y="24">TOP</text><text x="77" y="140">FRONT</text><text x="191" y="140">RIGHT</text><text x="176" y="185">MOUNTING BRACKET</text><text x="176" y="196">SCALE 2:1</text><text x="223" y="196">A4 · mm</text></g></svg>`;
export const drawingFcstd = 'UI fixture: native FCStd validity is tested in FreeCAD integration';
export async function drawingFixture(svg = drawingSvg): Promise<DrawingRecord> {
  const artifact = async (value: string, fileName: string, mimeType: string) => {
    const bytes = new TextEncoder().encode(value);
    const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return { fileName, mimeType, byteLength: bytes.length, sha256 };
  };
  return { drawingId: 'drawing-fixed-5mm', sessionId: 'drawing-chat', sourceModelId: 'bracket', sourceVersionId: 'version-hole-5mm', sourceSha256: 'a'.repeat(64), title: '安装支架 · 三视图', createdAt: '2026-12-02T12:00:00.000Z', presentationTurn: 3,
    inspection: { kind: 'drawing', source: { modelId: 'bracket', versionId: 'version-hole-5mm', sha256: 'a'.repeat(64) },
      sourceGeometry: { bounds: { min: [0, 0, 0], max: [40, 30, 30] }, volume: 8881, solidCount: 1 },
      page: { objectId: 'Page', width: 297, height: 210, projection: 'third-angle', scale: 2 }, views: [], dimensions: [], checks: [] },
    artifacts: { svg: await artifact(svg, 'mounting-bracket.svg', 'image/svg+xml'), fcstd: await artifact(drawingFcstd, 'mounting-bracket.FCStd', 'application/octet-stream') } };
}
export function drawingChunk(drawing: DrawingRecord, text: string, offset: number, format: 'svg' | 'fcstd' = 'svg') {
  const bytes = new TextEncoder().encode(text); const chunk = bytes.slice(offset, offset + 65536);
  return { ...drawing.artifacts[format], data: btoa(String.fromCharCode(...chunk)), offset, total: bytes.length, eof: offset + chunk.length === bytes.length };
}
