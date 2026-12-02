import { expect, test } from '@playwright/test';

test('offscreen cards release their canvas and resume the same version and selection mode', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?card&offscreen');
  const slot = page.locator('.fc-preview-slot');
  await expect(slot).toHaveAttribute('data-preview-state', 'paused');
  await expect(page.locator('canvas')).toHaveCount(0);
  await slot.scrollIntoViewIfNeeded();
  await expect(slot).toHaveAttribute('data-preview-state', 'ready');
  await expect(page.locator('canvas')).toHaveCount(1);
  await page.getByRole('button', { name: '边', exact: true }).click();
  const version = await page.locator('.fc-version').innerText();
  const height = (await slot.boundingBox())!.height;
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(slot).toHaveAttribute('data-preview-state', 'paused');
  await expect(page.locator('canvas')).toHaveCount(0);
  expect(Math.abs((await slot.boundingBox())!.height - height)).toBeLessThan(1);
  await slot.scrollIntoViewIfNeeded();
  await expect(page.locator('canvas')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '边', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.fc-version')).toHaveText(version);
  expect(errors).toEqual([]);
});

test('stationary models stop requesting frames and resume smoothly on camera input', async ({ page }) => {
  await page.addInitScript(() => {
    const original = window.requestAnimationFrame.bind(window);
    (window as unknown as { requestedFrames: number }).requestedFrames = 0;
    window.requestAnimationFrame = callback => {
      (window as unknown as { requestedFrames: number }).requestedFrames++;
      return original(callback);
    };
  });
  const frames = () => page.evaluate(() => (window as unknown as { requestedFrames: number }).requestedFrames);
  await page.goto('/?card');
  await expect(page.locator('canvas')).toHaveCount(1);
  await page.waitForTimeout(200);
  const idle = await frames();
  // The fixture's real WorkspaceState polls every two seconds. Identical
  // selections from those updates must not wake the renderer.
  await page.waitForTimeout(2200);
  expect(await frames()).toBe(idle);
  const canvas = (await page.locator('canvas').boundingBox())!;
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width / 2 + 90, canvas.y + canvas.height / 2 + 25, { steps: 5 });
  await page.mouse.up();
  await expect.poll(frames).toBeGreaterThan(idle + 3);
  await page.waitForTimeout(1500);
  const settled = await frames();
  await page.waitForTimeout(300);
  expect(await frames()).toBe(settled);
});

test('a lost WebGL context can be reloaded inside the card without changing its version', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?card');
  await expect(page.locator('canvas')).toHaveCount(1);
  const version = await page.locator('.fc-version').innerText();
  await page.locator('canvas').evaluate(canvas => {
    const context = (canvas as HTMLCanvasElement).getContext('webgl2');
    const extension = context?.getExtension('WEBGL_lose_context');
    if (!extension) throw new Error('Browser cannot exercise context loss');
    extension.loseContext();
  });
  await expect(page.getByRole('alert')).toContainText('三维显示连接已中断');
  await expect(page.locator('canvas')).toHaveCount(0);
  await page.getByRole('button', { name: '重新加载预览', exact: true }).click();
  await expect(page.locator('canvas')).toHaveCount(1);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.locator('.fc-version')).toHaveText(version);
  expect(errors).toEqual([]);
});
