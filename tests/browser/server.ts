import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { repeatedPartPreview } from './assembly-fixture.js';

const root = process.cwd();
const server = createServer(async (request, response) => {
  try {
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
