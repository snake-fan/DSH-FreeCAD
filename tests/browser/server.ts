import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = process.cwd();
const server = createServer(async (request, response) => {
  try {
    if (request.url === '/preview.json') {
      const latest = JSON.parse(await readFile(resolve(root, '.test-output/integration-latest.json'), 'utf8')) as { previewPath: string };
      if (typeof latest.previewPath !== 'string') throw new Error('集成测试记录缺少 previewPath');
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(await readFile(resolve(root, latest.previewPath)));
      return;
    }
    const routes: Record<string, [string, string]> = {
      '/': ['tests/browser/index.html', 'text/html; charset=utf-8'],
      '/harness.js': ['.test-output/browser-harness/harness.js', 'text/javascript; charset=utf-8'],
      '/harness.js.map': ['.test-output/browser-harness/harness.js.map', 'application/json'],
    };
    const route = routes[request.url ?? ''];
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
