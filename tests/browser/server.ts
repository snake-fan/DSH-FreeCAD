import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { repeatedPartPreview } from './assembly-fixture.js';

const root = process.cwd();
const drawingReport = resolve(root, process.env.DSH_DRAWING_REPORT ?? '.test-output/stage7-integration-latest.json');
const partsReport = resolve(root, process.env.DSH_PARTS_REPORT ?? '.test-output/parts-integration-latest.json');
const server = createServer(async (request, response) => {
  try {
    const benchmark = /^\/preview-benchmark(?:\/(small|medium|large))?\.json$/.exec(request.url ?? '');
    if (benchmark) {
      const report = JSON.parse(await readFile(resolve(root, '.test-output/preview-benchmark-latest.json'), 'utf8'));
      if (report.passed !== true) throw new Error('请先运行真实 FreeCAD 预览性能基准');
      const variant = benchmark[1] ? report.variants.find((item: { key: string }) => item.key === benchmark[1]) : undefined;
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(variant ? await readFile(variant.previewPath) : JSON.stringify({ machine: report.machine,
        variants: report.variants.map(({ key, label, version, metrics }: Record<string, unknown>) => ({ key, label, version, metrics })) }));
      return;
    }
    if (request.url === '/working-model-fixture.json') {
      const report = JSON.parse(await readFile(resolve(root, '.test-output/stage4-integration-latest.json'), 'utf8'));
      const variants = await Promise.all(['original', 'manual', 'agent'].map(async key => ({
        version: report[key], scene: JSON.parse(await readFile(resolve(report.dataDir, 'versions', report[key].versionId, 'preview.json'), 'utf8')),
      })));
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(variants)); return;
    }
    const part = /^\/native-part\/(plate|edited|enclosure|enclosureEdited)(-preview)?\.json$/.exec(request.url ?? '');
    if (part) {
      const latest = JSON.parse(await readFile(partsReport, 'utf8'));
      const variant = latest.variants?.[part[1]];
      if (latest.passed !== true || !variant?.version?.inspection?.partDesign || typeof variant.previewPath !== 'string') throw new Error('参数化零件测试缺少已通过的原生结果');
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(part[2] ? await readFile(resolve(root, variant.previewPath)) : JSON.stringify(variant.version));
      return;
    }
    // Test-only raw documents let the browser measure native SVG geometry.
    // Production previews continue to use an inert image blob.
    const layout = /^\/native-drawing-layout\/(original|edited|historical|assembly|parts-plate|parts-enclosure)\.(json|svg|FCStd)$/.exec(request.url ?? '');
    if (layout) {
      const partDrawing = layout[1].startsWith('parts-');
      const latest = JSON.parse(await readFile(partDrawing ? partsReport : drawingReport, 'utf8'));
      const key = layout[1] === 'parts-plate' ? 'plateDrawing' : layout[1] === 'parts-enclosure' ? 'enclosureDrawing' : layout[1];
      const drawing = latest[key];
      if (partDrawing && latest.passed !== true) throw new Error('参数化零件制图测试缺少已通过的原生结果');
      if (!drawing?.drawingId || typeof latest.dataDir !== 'string') throw new Error('工程图布局测试缺少原生图纸记录');
      response.writeHead(200, { 'Content-Type': layout[2] === 'json' ? 'application/json' : layout[2] === 'svg' ? 'image/svg+xml' : 'application/octet-stream', 'Cache-Control': 'no-store' });
      response.end(layout[2] === 'json' ? JSON.stringify(drawing) : await readFile(resolve(latest.dataDir, 'drawings', drawing.drawingId, layout[2] === 'svg' ? 'page.svg' : 'drawing.FCStd')));
      return;
    }
    if (request.url?.startsWith('/native-drawing.')) {
      const latest = JSON.parse(await readFile(drawingReport, 'utf8'));
      if (request.url === '/native-drawing.json') {
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(latest.drawing ?? latest.original)); return;
      }
      const path = request.url === '/native-drawing.svg' ? latest.svgPath : request.url === '/native-drawing.FCStd' ? latest.fcstdPath : null;
      if (typeof path !== 'string') throw new Error('工程图集成报告缺少文件路径');
      response.writeHead(200, { 'Content-Type': request.url.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream', 'Cache-Control': 'no-store' });
      response.end(await readFile(resolve(root, path))); return;
    }
    if (request.url === '/model-version.json' || request.url === '/native-assembly-version.json') {
      const latest = JSON.parse(await readFile(resolve(root, request.url === '/native-assembly-version.json' ? '.test-output/stage6-integration-latest.json' : '.test-output/integration-latest.json'), 'utf8'));
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(latest.original));
      return;
    }
    if (request.url === '/preview.json' || request.url === '/mesh-preview.json' || request.url === '/assembly-preview.json' || request.url === '/native-assembly-preview.json') {
      const mesh = request.url === '/mesh-preview.json';
      const reportPath = request.url === '/native-assembly-preview.json' ? '.test-output/stage6-integration-latest.json' : mesh ? '.test-output/stage5-integration-latest.json' : '.test-output/integration-latest.json';
      const latest = JSON.parse(await readFile(resolve(root, reportPath), 'utf8')) as { previewPath?: string; meshPreviewPath?: string };
      const previewPath = mesh ? latest.meshPreviewPath : latest.previewPath;
      if (typeof previewPath !== 'string') throw new Error('集成测试记录缺少预览路径，请先运行对应的真实 FreeCAD 集成测试');
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      const bytes = await readFile(resolve(root, previewPath));
      response.end(request.url === '/assembly-preview.json' ? JSON.stringify(repeatedPartPreview(JSON.parse(bytes.toString()))) : bytes);
      return;
    }
    const routes: Record<string, [string, string]> = {
      '/': ['tests/browser/index.html', 'text/html; charset=utf-8'],
      '/harness.js': ['.test-output/browser-harness/harness.js', 'text/javascript; charset=utf-8'],
      '/harness.js.map': ['.test-output/browser-harness/harness.js.map', 'application/json'],
    };
    const route = routes[(request.url ?? '').split('?')[0]];
    if (!route) { response.writeHead(404); response.end('Not found'); return; }
    response.writeHead(200, { 'Content-Type': route[1], 'Cache-Control': 'no-store' });
    response.end(await readFile(resolve(root, route[0])));
  } catch (error) {
    if (!response.headersSent) response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(error instanceof Error ? error.message : String(error));
  }
});
server.listen(43187, '127.0.0.1');
process.on('SIGTERM', () => server.close());
