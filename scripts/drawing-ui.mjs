/** Real DSH renderer + real TechDraw artifacts in an isolated Web profile. */
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp, copyFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chromium, expect } from '@playwright/test';

const cwd = process.cwd();
const packagePath = process.argv[2] && resolve(process.argv[2]);
if (!packagePath) throw new Error('Usage: node scripts/drawing-ui.mjs <package.tgz>');
const reportPath = resolve('.test-output/stage7-integration-latest.json');
const report = JSON.parse(await readFile(reportPath, 'utf8')); assert.equal(report.passed, true);
const runDir = resolve('.runtime', `drawing-ui-${Date.now()}`);
const home = join(runDir, 'home'), dataDir = join(runDir, 'models');
await mkdir(dataDir, { recursive: true });
const original = new DatabaseSync(join(report.dataDir, 'models.sqlite'), { readOnly: true });
assert.equal(original.prepare('SELECT COUNT(*) AS count FROM active_owner').get().count, 0); original.close();
await cp(join(report.dataDir, 'versions'), join(dataDir, 'versions'), { recursive: true });
await cp(join(report.dataDir, 'drawings'), join(dataDir, 'drawings'), { recursive: true });
await copyFile(join(report.dataDir, 'models.sqlite'), join(dataDir, 'models.sqlite'));
const sessionId = 'freecad-drawing-ui-fixture';
const db = new DatabaseSync(join(dataDir, 'models.sqlite'));
db.prepare('UPDATE models SET session_id=?').run(sessionId);
db.prepare('UPDATE jobs SET session_id=?').run(sessionId);
for (const row of db.prepare('SELECT id,payload FROM versions').all()) {
  const value = JSON.parse(row.payload); value.sessionId = sessionId;
  value.modelPath = join(dataDir, 'versions', row.id, 'model.FCStd'); value.previewPath = join(dataDir, 'versions', row.id, 'preview.json');
  // Only drawing cards belong to this fixture's turns; source models remain
  // available through the fixed source-model action and authenticated preview.
  delete value.presentationTurn;
  db.prepare('UPDATE versions SET payload=? WHERE id=?').run(JSON.stringify(value), row.id);
  const path = join(dataDir, 'versions', row.id, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')); manifest.version = value;
  await writeFile(path, JSON.stringify(manifest));
}
const displayedIds = new Set([report.original.drawingId, report.edited.drawingId, report.historical.drawingId]);
for (const row of db.prepare('SELECT id,payload FROM drawings').all()) {
  const value = JSON.parse(row.payload); value.sessionId = sessionId;
  value.presentationTurn = row.id === report.edited.drawingId ? 2 : displayedIds.has(row.id) ? 1 : 99;
  value.fcstdPath = join(dataDir, 'drawings', row.id, 'drawing.FCStd');
  value.svgPath = join(dataDir, 'drawings', row.id, 'page.svg'); value.inspectionPath = join(dataDir, 'drawings', row.id, 'inspection.json');
  db.prepare('UPDATE drawings SET session_id=?,payload=? WHERE id=?').run(sessionId, JSON.stringify(value), row.id);
  const path = join(dataDir, 'drawings', row.id, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')); manifest.drawing = value;
  await writeFile(path, JSON.stringify(manifest));
}
db.close();
const title = 'FreeCAD drawing UI fixture', fixtureResult = join(runDir, 'fixture-result.json');
const configPath = join(runDir, 'fixture.json');
await writeFile(configPath, JSON.stringify({ cwd, reportPath, sessionId, title, fixtureResult }));
const env = { ...process.env, DSH_HOME: home, DSH_FREECAD_DATA_DIR: dataDir, DSH_FREECAD_UI_FIXTURE: configPath };
async function command(args, filename) {
  const log = createWriteStream(join(runDir, filename));
  const child = spawn('dsh', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  const [code] = await once(child, 'exit'); log.end(); assert.equal(code, 0, `dsh command failed: ${filename}`);
}
console.log(`Isolated run: ${runDir}`);
await command(['--profile', 'web', '--help'], 'help.log');
await command(['plugin', '--profile', 'web', 'add', packagePath], 'install.log');
await writeFile(join(home, 'profiles/web/cordis.patch.yml'), JSON.stringify([
  { id: 'ui-settings-models', config: { credentialOnboarding: false } },
  { insert: [{ id: 'freecad-drawing-fixture', name: join(cwd, 'tests/dsh-plugin/drawing-web-fixture.mjs') }] },
]));
let server, browser, page;
const errors = [], previews = [];
const result = { runDir, packagePath, sessionId, fixture: 'Real TechDraw records replayed without LLM or user Desktop changes; one additional persisted drawing has no tool result' };
try {
  const log = createWriteStream(join(runDir, 'server.log'));
  server = spawn('dsh', ['--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [server.stdout, server.stderr]) { stream.pipe(log, { end: false }); stream.on('data', data => { output += data.toString(); }); }
  server.once('exit', () => log.end());
  let launchUrl;
  for (let count = 0; count < 300; count++) {
    launchUrl = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)?.[0];
    if (launchUrl) break;
    if (server.exitCode !== null) throw new Error('DSH exited; inspect private server.log');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(launchUrl);
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' } : {}) });
  page = await browser.newPage({ viewport: { width: 1560, height: 1150 } });
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', async response => {
    if (new URL(response.url()).pathname === '/api/freecad/preview') {
      const body = await response.json().catch(() => null); if (body?.result?.ok) previews.push(body.result.value.versionId);
    }
  });
  await page.goto(launchUrl, { waitUntil: 'networkidle' });
  if (await page.getByRole('button', { name: '继续', exact: true }).isVisible()) {
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('button', { name: '继续', exact: true }).waitFor({ state: 'hidden' });
  }
  await page.keyboard.press('Escape');
  if (!await page.getByText(title, { exact: true }).isVisible()) await page.getByText('未分组', { exact: true }).click();
  await page.getByText(title, { exact: true }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.fc-drawing-card img').length === 3, undefined, { timeout: 20000 });
  assert.equal(await page.locator('.fc-drawing-card').count(), 3);
  assert.equal(await page.getByRole('region', { name: 'FreeCAD 工作记录', exact: true }).count(), 0);
  const card = record => page.locator('.fc-drawing-card').filter({ has: page.getByText(record.title, { exact: true }) }).first();
  const historical = card(report.original);
  assert.match(await historical.innerText(), new RegExp(report.original.sourceVersionId.slice(0, 8)));
  for (const record of [report.original, report.edited, report.historical]) {
    const image = card(record).locator('img');
    await expect.poll(() => image.evaluate(element => element.complete && element.naturalWidth > 0)).toBe(true);
  }
  for (const format of ['svg', 'fcstd']) {
    await historical.getByRole('button', { name: '导出', exact: true }).click();
    await historical.getByLabel('图纸导出格式', { exact: true }).selectOption(format);
    const event = page.waitForEvent('download');
    await historical.getByRole('button', { name: '下载文件', exact: true }).click();
    const download = await event; const path = join(runDir, download.suggestedFilename()); await download.saveAs(path);
    assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'), report.original.artifacts[format].sha256);
  }
  result.fixedHistoricalDownloads = true;
  await historical.getByRole('button', { name: '放大图纸', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.fc-drawing-card').length === 4);
  const expanded = page.locator('.fc-drawing-card').last();
  await expect(expanded.locator('.fc-version')).toHaveText(report.original.sourceVersionId.slice(0, 8));
  await expect.poll(() => expanded.locator('img').evaluate(element => element.complete && element.naturalWidth > 0)).toBe(true);
  await expanded.getByRole('button', { name: '放大图纸比例', exact: true }).click();
  assert.equal(await expanded.getByLabel('图纸缩放比例').innerText(), '125%');
  await expanded.getByRole('button', { name: '适合纸面', exact: true }).click();
  assert.equal(await expanded.getByLabel('图纸缩放比例').innerText(), '100%');
  await page.screenshot({ path: join(runDir, 'drawing-expanded.png'), fullPage: true });
  result.enlargedFixedDrawing = true;
  await expanded.getByRole('button', { name: '查看源模型', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('canvas').length > 0);
  await expect.poll(() => previews.includes(report.original.sourceVersionId)).toBe(true); result.fixedSourceModelOpened = true;
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelectorAll('.fc-drawing-card').length === 3);
  await page.getByRole('button', { name: /新(建)?会话/ }).first().click();
  await page.getByText(title, { exact: true }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.fc-drawing-card img').length === 3);
  result.persistedHistoryRecoveredWithoutDuplicates = true;
  const fixture = JSON.parse(await readFile(fixtureResult, 'utf8')); assert.equal(fixture.toolSchemas.length, 18);
  assert.deepEqual(errors, []); result.passed = true;
} catch (error) {
  result.passed = false; result.failure = error.stack || String(error);
  if (page) await page.screenshot({ path: join(runDir, 'failure.png'), fullPage: true }).catch(() => {});
  throw error;
} finally {
  result.errors = errors; result.previews = previews;
  await writeFile(join(runDir, 'result.json'), JSON.stringify(result, null, 2));
  await writeFile(resolve('.test-output/drawing-ui-latest.json'), JSON.stringify(result, null, 2));
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = once(server, 'exit'); server.kill('SIGTERM');
    const escalation = setTimeout(() => server.kill('SIGKILL'), 5000); await exited; clearTimeout(escalation);
  }
  console.log(`Evidence: ${join(runDir, 'result.json')}`);
}
