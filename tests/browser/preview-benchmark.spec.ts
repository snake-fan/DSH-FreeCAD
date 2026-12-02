import { expect, test, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import type { GeometryReference, PreviewScene } from '../../packages/contracts/src/index.js';

const output = '.test-output/preview-performance';
const state = (page: Page) => page.evaluate(() => window.__previewBenchmark!.state());
async function writeReport(name: string, value: unknown) {
  await mkdir(output, { recursive: true });
  await writeFile(`${output}/${name}.json`, JSON.stringify(value, null, 2));
}
async function pickFace(page: Page): Promise<{ reference: GeometryReference; point: { x: number; y: number } }> {
  const canvas = page.locator('canvas').first(), rect = (await canvas.boundingBox())!;
  for (const row of [0.5, 0.4, 0.6, 0.3, 0.7]) for (const col of [0.5, 0.4, 0.6, 0.3, 0.7]) {
    const point = { x: rect.x + rect.width * col, y: rect.y + rect.height * row };
    await page.mouse.click(point.x, point.y);
    const current = await state(page);
    if (current.selection.length) return { reference: current.selection[0], point };
  }
  throw new Error('No native face could be picked in the benchmark view');
}
function assertReference(scene: PreviewScene, reference: GeometryReference) {
  expect(reference.versionId).toBe(scene.versionId); expect(reference.modelId).toBe(scene.modelId);
  const mesh = scene.meshes.find(item => item.objectId === reference.objectId && item.instancePath === reference.instancePath);
  expect(mesh).toBeDefined(); expect(mesh!.faces.some(face => face.elementKey === reference.elementKey)).toBeTruthy();
}

for (const tier of ['small', 'medium', 'large']) test(`native ${tier} preview records interaction and bounded shared loading`, async ({ page, browser, request }) => {
  test.setTimeout(120000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const scene = await (await request.get(`/preview-benchmark/${tier}.json`)).json() as PreviewScene;
  const cdp = await page.context().newCDPSession(page);
  await page.goto(`/?previewBenchmark=${tier}&cards=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.__previewBenchmark?.state().firstInteractiveMs === 'number');
  await expect(page.locator('canvas')).toHaveCount(1);
  const ready = await state(page);
  await cdp.send('HeapProfiler.collectGarbage');
  const heapReady = await cdp.send('Runtime.getHeapUsage');
  const { reference: selected, point } = await pickFace(page); assertReference(scene, selected);
  await expect.poll(async () => (await state(page)).selectionSamplesMs.length).toBeGreaterThan(0);
  const rect = (await page.locator('canvas').first().boundingBox())!;
  for (let repeat = 1; repeat < 5; repeat++) {
    await page.mouse.click(rect.x + 3, rect.y + 3);
    await expect.poll(async () => (await state(page)).selection.length).toBe(0);
    await page.mouse.click(point.x, point.y);
    await expect.poll(async () => (await state(page)).selectionSamplesMs.length).toBe(repeat + 1);
    assertReference(scene, (await state(page)).selection[0]);
  }
  const interaction = await state(page);
  const sortedPicking = [...interaction.selectionSamplesMs].sort((a, b) => a - b);
  const picking = { samplesMs: interaction.selectionSamplesMs, medianMs: sortedPicking[Math.floor(sortedPicking.length / 2)], maxMs: Math.max(...sortedPicking) };
  await page.waitForTimeout(500);
  const idleStart = (await state(page)).viewer.renderCalls;
  await page.waitForTimeout(400);
  const idleRenders = (await state(page)).viewer.renderCalls - idleStart;
  expect(idleRenders).toBe(0);
  const sharing = await page.evaluate(() => window.__previewBenchmark!.compareRequests(4)) as {
    unshared: { requests: number }; shared: { requests: number; sharedIdentity: boolean };
  };
  expect(sharing.unshared.requests).toBe(4); expect(sharing.shared.requests).toBe(1); expect(sharing.shared.sharedIdentity).toBe(true);
  await page.evaluate(() => { window.__previewBenchmark!.unmount(); window.__previewBenchmark!.clearCache(); });
  await expect(page.locator('canvas')).toHaveCount(0);
  await expect.poll(async () => (await state(page)).viewer.activeViewers).toBe(0);
  const released = await state(page);
  expect(released.viewer.activeGeometries).toBe(0); expect(released.viewer.activeMaterials).toBe(0);
  expect(released.viewer.activeGeometryBytes).toBe(0); expect(released.cache.entries).toBe(0);
  await cdp.send('HeapProfiler.collectGarbage');
  const heapReleased = await cdp.send('Runtime.getHeapUsage');
  expect(errors).toEqual([]);
  await writeReport(tier, { observedAt: new Date().toISOString(), tier, browserVersion: browser.version(),
    scope: 'Isolated component fixture with native CAD geometry; headless Chrome SwiftShader, not Desktop latency or GPU memory. First interactive records the first submitted WebGL draw, not physical display presentation. Successful picking latency includes two animation frames. Heap is V8 reported size after forced collection.',
    ready, interaction, picking, selected, idleRenders, sharing, released, heapReady, heapReleased, errors });
});

test('a long conversation releases offscreen WebGL resources without repeating preview downloads', async ({ page, browser }) => {
  test.setTimeout(120000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const cdp = await page.context().newCDPSession(page);
  await page.goto('/?previewBenchmark=medium&cards=30', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.__previewBenchmark?.state().firstInteractiveMs === 'number');
  await cdp.send('HeapProfiler.collectGarbage');
  const first = await state(page), heapBefore = await cdp.send('Runtime.getHeapUsage');
  expect(first.requests).toBe(1);
  const samples = [];
  for (const index of [3, 9, 15, 23, 29, 20, 12, 4, 0]) {
    await page.getByTestId(`benchmark-card-${index}`).scrollIntoViewIfNeeded();
    await expect(page.getByTestId(`benchmark-card-${index}`).locator('canvas')).toHaveCount(1);
    samples.push({ index, ...(await state(page)) });
    expect(samples.at(-1)!.viewer.activeViewers).toBeLessThanOrEqual(3);
  }
  const afterScroll = await state(page);
  expect(afterScroll.requests).toBe(1); expect(afterScroll.viewer.disposedViewers).toBeGreaterThan(0);
  expect(afterScroll.peakViewers).toBeLessThanOrEqual(4);
  // A sidebar shares the same immutable scene, but owns its own GPU lifecycle.
  await page.getByTestId('benchmark-card-0').getByRole('button', { name: '放大预览', exact: true }).click();
  await expect(page.getByRole('button', { name: '关闭放大预览', exact: true })).toBeVisible();
  await expect.poll(async () => (await state(page)).viewer.activeViewers).toBeGreaterThan(1);
  expect((await state(page)).requests).toBe(1);
  await page.getByRole('button', { name: '关闭放大预览', exact: true }).click();
  await page.evaluate(() => { window.__previewBenchmark!.unmount(); window.__previewBenchmark!.clearCache(); });
  await expect(page.locator('canvas')).toHaveCount(0);
  await expect.poll(async () => (await state(page)).viewer.activeGeometryBytes).toBe(0);
  await cdp.send('HeapProfiler.collectGarbage');
  const released = await state(page), heapAfter = await cdp.send('Runtime.getHeapUsage');
  expect(released.cache.entries).toBe(0); expect(released.viewer.activeViewers).toBe(0);
  expect(errors).toEqual([]);
  await writeReport('long-conversation', { observedAt: new Date().toISOString(), browserVersion: browser.version(),
    scope: '30 fixture conversation cards, real 36-hole native plate, viewport scrolling plus shared sidebar. Not a human DSH session.',
    first, samples, afterScroll, released, heapBefore, heapAfter, errors });
});
