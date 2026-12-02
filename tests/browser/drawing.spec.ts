import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { drawingFcstd, drawingSvg } from '../fixtures/drawing.js';
import type { DrawingRecord } from '../../packages/contracts/src/index.js';

test('drawing card pans and zooms its white paper, links its fixed source and downloads both artifacts', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?drawing');
  const paper = page.locator('.fc-drawing-paper'), viewport = page.locator('.fc-drawing-viewport');
  await expect(paper.locator('img')).toBeVisible();
  await expect(page.locator('canvas')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '面', exact: true })).toHaveCount(0);
  const initial = (await paper.boundingBox())!;
  await page.getByRole('button', { name: '放大图纸比例', exact: true }).click();
  await expect(page.getByLabel('图纸缩放比例', { exact: true })).toHaveText('125%');
  expect((await paper.boundingBox())!.width).toBeGreaterThan(initial.width);
  const rect = (await viewport.boundingBox())!;
  const beforePan = (await paper.boundingBox())!;
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2); await page.mouse.down();
  await page.mouse.move(rect.x + rect.width / 2 + 60, rect.y + rect.height / 2 + 35); await page.mouse.up();
  expect((await paper.boundingBox())!.x - beforePan.x).toBeCloseTo(60, 0);
  await page.mouse.wheel(0, -100);
  await expect(page.getByLabel('图纸缩放比例', { exact: true })).not.toHaveText('125%');
  await page.getByRole('button', { name: '适合纸面', exact: true }).click();
  await expect(page.getByLabel('图纸缩放比例', { exact: true })).toHaveText('100%');
  expect((await paper.boundingBox())!.x).toBeCloseTo(initial.x, 0);
  await viewport.focus(); await page.keyboard.press('+'); await page.keyboard.press('0');
  await expect(page.getByLabel('图纸缩放比例', { exact: true })).toHaveText('100%');
  await page.getByRole('button', { name: '查看源模型', exact: true }).click();
  await expect(page.getByTestId('drawing-navigation')).toHaveText('model:version-hole-5mm');
  for (const [format, expected] of [['svg', drawingSvg], ['fcstd', drawingFcstd]]) {
    await page.getByRole('button', { name: '导出', exact: true }).click();
    await page.getByLabel('图纸导出格式', { exact: true }).selectOption(format);
    const download = page.waitForEvent('download'); await page.getByRole('button', { name: '下载文件', exact: true }).click();
    expect(await readFile((await (await download).path())!, 'utf8')).toBe(expected);
  }
  await page.locator('.fc-drawing-card').screenshot({ path: '.test-output/browser-results/drawing-light.png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(paper).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await page.locator('.fc-drawing-card').screenshot({ path: '.test-output/browser-results/drawing-dark.png' });
  await page.setViewportSize({ width: 390, height: 850 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.locator('.fc-drawing-card').screenshot({ path: '.test-output/browser-results/drawing-narrow.png' });
  await page.getByRole('button', { name: '放大图纸', exact: true }).click();
  await expect(page.getByTestId('drawing-navigation')).toHaveText('drawing:drawing-fixed-5mm');
  await expect(page.locator('.fc-drawing-card')).toHaveAttribute('data-expanded', 'true');
  expect(errors).toEqual([]);
});

test('SVG preview remains an inert image without script execution or external requests', async ({ page }) => {
  const requests: string[] = []; page.on('request', request => { if (request.url().includes('drawing-external-resource')) requests.push(request.url()); });
  await page.goto('/?drawing&unsafe');
  const img = page.locator('.fc-drawing-paper img'); await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate(element => (element as HTMLImageElement).complete)).toBe(true);
  expect(await img.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as unknown as { __drawingExecuted?: boolean }).__drawingExecuted)).toBeUndefined();
  expect(requests).toEqual([]);
  await expect(page.locator('.fc-drawing-viewport script, .fc-drawing-viewport svg, .fc-drawing-viewport iframe, .fc-drawing-viewport object')).toHaveCount(0);
});

test('real native TechDraw SVG and FCStd retain their source identity and file digests', async ({ page, request }) => {
  const response = await request.get('/native-drawing.json');
  test.skip(!response.ok(), 'Run stage7 integration to provide native TechDraw artifacts');
  const drawing = await response.json() as DrawingRecord;
  await page.goto('/?nativeDrawing');
  await expect(page.locator('.fc-drawing-paper img')).toBeVisible();
  await expect.poll(() => page.locator('.fc-drawing-paper img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(page.locator('.fc-version')).toHaveText(drawing.sourceVersionId.slice(0, 8));
  await page.getByRole('button', { name: '查看源模型', exact: true }).click();
  await expect(page.getByTestId('drawing-navigation')).toHaveText(`model:${drawing.sourceVersionId}`);
  for (const format of ['svg', 'fcstd'] as const) {
    await page.getByRole('button', { name: '导出', exact: true }).click(); await page.getByLabel('图纸导出格式', { exact: true }).selectOption(format);
    const download = page.waitForEvent('download'); await page.getByRole('button', { name: '下载文件', exact: true }).click();
    const result = await download;
    expect(result.suggestedFilename()).toBe(drawing.artifacts[format].fileName);
    expect(createHash('sha256').update(await readFile((await result.path())!)).digest('hex')).toBe(drawing.artifacts[format].sha256);
  }
  await page.locator('.fc-drawing-card').screenshot({ path: '.test-output/browser-results/native-drawing.png' });
});

for (const variant of ['original', 'edited', 'historical', 'assembly', 'parts-plate', 'parts-enclosure'] as const) {
  test(`native ${variant} drawing keeps dimensions and title block readable inside A4`, async ({ page, request }) => {
    const response = await request.get(`/native-drawing-layout/${variant}.json`);
    const reportName = variant.startsWith('parts-') ? 'parts-integration-latest.json' : 'stage7-integration-latest.json';
    test.skip(!response.ok() && (await response.text()).includes('ENOENT') && (await response.text()).includes(reportName), 'Run native integration to provide TechDraw artifacts');
    expect(response.ok(), await response.text()).toBeTruthy();
    const drawing = await response.json() as DrawingRecord;
    await page.goto(`/native-drawing-layout/${variant}.svg`);
    await page.evaluate(() => document.fonts.ready);
    const layout = await page.evaluate(() => {
      const root = document.documentElement as unknown as SVGSVGElement;
      const box = root.viewBox.baseVal, inverse = root.getScreenCTM()!.inverse();
      const visible = (element: Element) => {
        if (element.closest('defs,clipPath,mask,symbol')) return false;
        for (let current: Element | null = element; current; current = current.parentElement) {
          const style = getComputedStyle(current);
          if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false;
        }
        const style = getComputedStyle(element);
        return style.fill !== 'none' || (style.stroke !== 'none' && Number.parseFloat(style.strokeWidth) > 0);
      };
      const items = [...root.querySelectorAll<SVGGraphicsElement>('text,path,line,rect,circle,ellipse,polyline,polygon')].filter(visible).flatMap(element => {
        const local = element.getBBox(), screen = element.getScreenCTM();
        if (!screen || (!local.width && !local.height)) return [];
        const transform = inverse.multiply(screen);
        const corners = [[local.x, local.y], [local.x + local.width, local.y], [local.x, local.y + local.height], [local.x + local.width, local.y + local.height]].map(([x, y]) => new DOMPoint(x, y).matrixTransform(transform));
        return [{ tag: element.localName, text: element.localName === 'text' ? element.textContent?.trim() ?? '' : '',
          x: Math.min(...corners.map(point => point.x)), y: Math.min(...corners.map(point => point.y)),
          right: Math.max(...corners.map(point => point.x)), bottom: Math.max(...corners.map(point => point.y)),
          native: Boolean(element.closest('[id="DrawingContent"]')) }];
      });
      return { box: { x: box.x, y: box.y, width: box.width, height: box.height }, items };
    });

    // Inspect the same artifact through the production card, with actual SVG
    // image rendering and its expanded paper surface, before layout assertions.
    await page.route('**/native-drawing.*', route => route.continue({ url: route.request().url().replace(/native-drawing\.(json|svg|FCStd)$/, `native-drawing-layout/${variant}.$1`) }));
    await page.goto('/?nativeDrawing');
    await expect(page.locator('.fc-drawing-paper img')).toBeVisible();
    await expect.poll(() => page.locator('.fc-drawing-paper img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await page.getByRole('button', { name: '放大图纸', exact: true }).click();
    await expect(page.locator('.fc-drawing-card')).toHaveAttribute('data-expanded', 'true');
    await page.locator('.fc-drawing-card').screenshot({ path: `.test-output/browser-results/native-drawing-${variant}-card.png` });

    const unitsPerMm = layout.box.width / drawing.inspection.page.width;
    expect(layout.box.height / unitsPerMm).toBeCloseTo(drawing.inspection.page.height, 3);
    const outside = layout.items.filter(item => item.x < layout.box.x - 0.1 || item.y < layout.box.y - 0.1
      || item.right > layout.box.x + layout.box.width + 0.1 || item.bottom > layout.box.y + layout.box.height + 0.1);
    expect(outside, `Native SVG ink exceeds A4: ${JSON.stringify(outside)}`).toEqual([]);

    const texts = layout.items.filter(item => item.tag === 'text' && item.text);
    const actualDimensions = texts.filter(item => item.native).map(item => item.text).sort();
    const expectedDimensions = drawing.inspection.dimensions.map(item => `${item.kind === 'diameter' ? '⌀' : ''}${item.value.toFixed(2)}`).sort();
    expect(actualDimensions, 'All three axis labels and the exact hole diameter must be visible').toEqual(expectedDimensions);
    for (const title of [drawing.title, 'THIRD ANGLE', 'SCALE', 'DSH / FreeCAD TechDraw']) {
      const label = texts.find(item => !item.native && item.text.includes(title));
      expect(label, `Missing visible title-block text: ${title}`).toBeDefined();
      expect(label!.y / unitsPerMm, `${title} must appear in the title block`).toBeGreaterThan(180);
      expect(label!.bottom / unitsPerMm).toBeLessThanOrEqual(202);
    }
    const overlaps: { first: string; second: string }[] = [];
    for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i], b = texts[j];
      if (Math.min(a.right, b.right) - Math.max(a.x, b.x) > 0.1 * unitsPerMm
        && Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 0.1 * unitsPerMm) overlaps.push({ first: a.text, second: b.text });
    }
    expect(overlaps, 'Dimension, view and title-block labels must not overlap').toEqual([]);
    if (variant === 'original') {
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('.fc-drawing-paper')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      await page.locator('.fc-drawing-card').screenshot({ path: '.test-output/browser-results/native-drawing-dark-card.png' });
      await page.setViewportSize({ width: 390, height: 850 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.locator('.fc-drawing-card').screenshot({ path: '.test-output/browser-results/native-drawing-narrow-card.png' });
    }
  });
}
