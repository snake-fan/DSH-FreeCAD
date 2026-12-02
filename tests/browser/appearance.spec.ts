import { test, expect } from '@playwright/test';

test('model card fits narrow conversation widths and follows dark/light themes', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?card');
  await expect(page.locator('canvas')).toHaveCount(1);
  const expand = page.getByRole('button', { name: '放大预览', exact: true });
  await expand.hover();
  await expect(expand).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expand.focus();
  await expect(expand).toHaveCSS('outline-style', 'solid');
  await expect(expand).toHaveCSS('outline-width', '2px');
  await page.getByRole('button', { name: '导出', exact: true }).click();
  await expect(page.getByRole('group', { name: '导出此模型版本' })).toBeVisible();
  await expect(page.getByLabel('导出格式')).toHaveValue('fcstd');
  await expect(page.locator('.fc-card')).toHaveCount(1);
  await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/card-light.png' });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await expect(page.getByRole('button', { name: '在 FreeCAD 中编辑', exact: true })).toHaveCSS('color', 'rgb(229, 233, 239)');
  await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/card-dark.png' });
  await page.setViewportSize({ width: 390, height: 850 });
  await expect(page.getByRole('button', { name: '下载文件', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.locator('.fc-card').screenshot({ path: '.test-output/browser-results/card-narrow.png' });
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('group', { name: '导出此模型版本' })).toHaveCount(0);
  expect(errors).toEqual([]);
});
