/** Real DSH renderer + native part versions in a disposable, isolated Web profile. */
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp, copyFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { plateDesign, enclosureDesign } from '../tests/fixtures/parts.ts';

const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagePath = process.argv[2] && resolve(process.argv[2]);
if (!packagePath) throw new Error('Usage: node scripts/parts-ui.mjs <package.tgz> [parts-report.json]');
const reportPath = resolve(process.argv[3] ?? join(cwd, '.test-output/parts-integration-latest.json'));
const report = JSON.parse(await readFile(reportPath, 'utf8')); assert.equal(report.passed, true);
const keys = ['plate', 'edited', 'enclosure', 'enclosureEdited'];
const versions = keys.map(key => report[key]);
for (const version of versions) assert.ok(version?.inspection?.partDesign);
const runDir = join(cwd, '.runtime', `parts-ui-${Date.now()}`);
const home = join(runDir, 'home'), dataDir = join(runDir, 'models');
await mkdir(dataDir, { recursive: true });
const original = new DatabaseSync(join(report.dataDir, 'models.sqlite'), { readOnly: true });
assert.equal(original.prepare('SELECT COUNT(*) AS count FROM active_owner').get().count, 0, 'stop the native CAD service before copying the test store');
assert.equal(original.prepare('SELECT COUNT(*) AS count FROM editors').get().count, 0, 'this fixture expects no manual editors');
original.close();
await cp(join(report.dataDir, 'versions'), join(dataDir, 'versions'), { recursive: true });
await cp(join(report.dataDir, 'drawings'), join(dataDir, 'drawings'), { recursive: true });
await copyFile(join(report.dataDir, 'models.sqlite'), join(dataDir, 'models.sqlite'));
const sessionId = 'freecad-parts-ui-fixture';
const turns = new Map(versions.map((version, index) => [version.versionId, index + 1]));
const db = new DatabaseSync(join(dataDir, 'models.sqlite'));
db.prepare('UPDATE models SET session_id=?').run(sessionId);
db.prepare('UPDATE jobs SET session_id=?').run(sessionId);
db.prepare('UPDATE model_events SET session_id=?').run(sessionId);
for (const row of db.prepare('SELECT id,payload FROM versions').all()) {
  const value = JSON.parse(row.payload); value.sessionId = sessionId;
  value.modelPath = join(dataDir, 'versions', row.id, 'model.FCStd');
  value.previewPath = join(dataDir, 'versions', row.id, 'preview.json');
  value.presentationTurn = turns.get(row.id) ?? 99;
  db.prepare('UPDATE versions SET payload=? WHERE id=?').run(JSON.stringify(value), row.id);
  const path = join(dataDir, 'versions', row.id, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')); manifest.version = value;
  await writeFile(path, JSON.stringify(manifest));
}
for (const row of db.prepare('SELECT id,payload FROM drawings').all()) {
  const value = JSON.parse(row.payload); value.sessionId = sessionId; value.presentationTurn = 99;
  value.fcstdPath = join(dataDir, 'drawings', row.id, 'drawing.FCStd');
  value.svgPath = join(dataDir, 'drawings', row.id, 'page.svg');
  value.inspectionPath = join(dataDir, 'drawings', row.id, 'inspection.json');
  db.prepare('UPDATE drawings SET session_id=?,payload=? WHERE id=?').run(sessionId, JSON.stringify(value), row.id);
  const path = join(dataDir, 'drawings', row.id, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')); manifest.drawing = value;
  await writeFile(path, JSON.stringify(manifest));
}
db.close();
const title = 'FreeCAD parts UI fixture', fixtureResult = join(runDir, 'fixture-result.json');
const configPath = join(runDir, 'fixture.json');
await writeFile(configPath, JSON.stringify({ cwd, reportPath, sessionId, title, fixtureResult, designs: { plate: plateDesign, enclosure: enclosureDesign } }));
const env = { ...process.env, DSH_HOME: home, DSH_FREECAD_DATA_DIR: dataDir,
  DSH_FREECAD_EXECUTABLE: report.executable, DSH_FREECAD_UI_FIXTURE: configPath };
assert.equal(typeof report.executable, 'string');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const sourcePath = join(dataDir, 'versions', report.plate.versionId, 'model.FCStd');
const sourceHash = sha256(await readFile(sourcePath));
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
  { insert: [{ id: 'freecad-parts-fixture', name: join(cwd, 'tests/dsh-plugin/parts-web-fixture.mjs') }] },
]));
let server, browser, page;
const errors = [], previews = [], exports = [];
const result = { runDir, packagePath, reportPath, sessionId, expectedVersions: versions.map(version => version.versionId),
  fixture: 'Real native parametric part records replayed without LLM or user Desktop changes; download uses real background CAD in this isolated profile' };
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
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : process.platform === 'darwin' ? { executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' } : {}) });
  page = await browser.newPage({ viewport: { width: 1560, height: 1150 } });
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', async response => {
    const path = new URL(response.url()).pathname;
    if (path === '/api/freecad/preview') {
      const body = await response.json().catch(() => null); if (body?.result?.ok) previews.push(body.result.value.versionId);
    }
    if (path === '/api/freecad/export') {
      const body = await response.json().catch(() => null);
      const request = response.request().postDataJSON();
      exports.push({ request: request?.payload, response: body?.result });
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
  const inline = page.locator('.fc-card[data-expanded="false"]').filter({ has: page.locator('canvas') });
  const card = version => inline.filter({ has: page.locator('.fc-version', { hasText: version.versionId.slice(0, 8) }) });
  const noDock = async () => {
    await expect(page.getByRole('region', { name: 'FreeCAD 工作记录', exact: true })).toHaveCount(0);
    await expect(page.getByText(/FreeCAD · \d+ 个版本/)).toHaveCount(0);
    await expect(page.getByText('FreeCAD 任务 · 已完成', { exact: true })).toHaveCount(0);
    await expect(page.locator('.fc-drawing-card')).toHaveCount(0);
    await expect(page.locator('.fc-card[data-expanded="false"]')).toHaveCount(4);
  };
  const width = async (target, expected) => {
    const parameters = target.getByLabel('此版本的尺寸参数');
    const value = parameters.getByText('Width', { exact: true }).locator('..').locator('dd');
    await expect(value).toHaveText(`${expected} mm`);
  };
  await expect(inline).toHaveCount(4, { timeout: 20000 }); await noDock();
  const expectedWidths = [100, 120, 80, 96];
  for (const [index, version] of versions.entries()) {
    const target = card(version);
    await expect(target).toHaveCount(1);
    await expect(target.locator('.fc-part-details')).not.toHaveAttribute('open');
    await target.locator('.fc-part-details summary').click(); await width(target, expectedWidths[index]);
    await expect(target.locator('.fc-feature-body')).toHaveCount(index < 2 ? 1 : 2);
    for (const body of version.inspection.partDesign.bodies) {
      const tree = target.locator('.fc-feature-body').filter({ has: page.getByText(body.label, { exact: true }) });
      await expect(tree.locator('li')).toHaveCount(body.features.length);
    }
  }
  result.fixedVersionWidths = expectedWidths;
  result.parameterDetailsAndBodyFeatures = true;
  const historical = card(report.plate);
  await historical.getByRole('button', { name: '放大预览', exact: true }).click();
  const expanded = page.locator('.fc-card[data-expanded="true"]');
  await expect(expanded.locator('canvas')).toHaveCount(1);
  await expect(expanded.locator('.fc-version')).toHaveText(report.plate.versionId.slice(0, 8));
  await expect(expanded.locator('.fc-title')).toHaveText(report.plate.title);
  await expect(expanded.locator('.fc-part-details')).not.toHaveAttribute('open');
  await expanded.locator('.fc-part-details summary').click(); await width(expanded, 100);
  await page.screenshot({ path: join(runDir, 'parts-expanded.png'), fullPage: true });
  result.fixedHistoricalExpansion = true;
  await expanded.getByRole('button', { name: '零件', exact: true }).click();
  const canvas = expanded.locator('canvas'); const box = (await canvas.boundingBox()); assert.ok(box);
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect(expanded.getByText('已引用 1 个几何对象。输入修改要求后发送。', { exact: true })).toBeVisible();
  const editor = page.locator('[contenteditable="true"]').first();
  await expect(editor).toContainText('MountingHoles');
  result.selectedReference = await editor.innerText();
  await page.screenshot({ path: join(runDir, 'parts-reference.png'), fullPage: true });
  await historical.getByRole('button', { name: '导出', exact: true }).click();
  await historical.getByLabel('导出格式', { exact: true }).selectOption('fcstd');
  const downloadEvent = page.waitForEvent('download', { timeout: 60000 });
  await historical.getByRole('button', { name: '下载文件', exact: true }).click();
  const download = await downloadEvent, downloadPath = join(runDir, download.suggestedFilename());
  await download.saveAs(downloadPath);
  const bytes = await readFile(downloadPath);
  assert.equal(bytes.subarray(0, 2).toString(), 'PK');
  await expect.poll(() => exports.length).toBe(1);
  assert.equal(exports[0].request.versionId, report.plate.versionId);
  assert.equal(exports[0].request.sessionId, sessionId);
  assert.equal(exports[0].response.ok, true);
  const exported = exports[0].response.value;
  assert.equal(exported.versionId, report.plate.versionId);
  assert.equal(download.suggestedFilename(), exported.fileName);
  assert.equal(bytes.length, exported.byteLength); assert.equal(sha256(bytes), exported.sha256);
  assert.equal(sha256(await readFile(sourcePath)), sourceHash);
  result.fixedHistoricalDownload = { versionId: exported.versionId, fileName: exported.fileName, sha256: exported.sha256, byteLength: exported.byteLength };
  await page.reload({ waitUntil: 'networkidle' });
  await expect(inline).toHaveCount(4, { timeout: 20000 }); await noDock();
  await card(report.plate).locator('.fc-part-details summary').click(); await width(card(report.plate), 100);
  await page.getByRole('button', { name: /新(建)?会话/ }).first().click();
  await page.getByText(title, { exact: true }).first().click();
  await expect(inline).toHaveCount(4, { timeout: 20000 }); await noDock();
  assert.deepEqual(await inline.locator('.fc-version').allTextContents(), versions.map(version => version.versionId.slice(0, 8)));
  result.persistedHistoryWithoutDuplicates = true;
  const fixture = JSON.parse(await readFile(fixtureResult, 'utf8')); assert.equal(fixture.toolSchemas.length, 18);
  result.registeredTools = fixture.toolSchemas.length;
  const status = await page.evaluate(async sessionId => {
    const response = await fetch('/api/freecad/status', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'parts-ui-status', method: 'freecad/status', payload: { sessionId } }) });
    return response.json();
  }, sessionId);
  assert.equal(status.result.ok, true); assert.deepEqual(status.result.value.recoveryWarnings, []);
  for (const version of versions) assert.ok(previews.includes(version.versionId));
  assert.deepEqual(errors, []); result.passed = true;
} catch (error) {
  result.passed = false; result.failure = error.stack || String(error);
  if (page) await page.screenshot({ path: join(runDir, 'failure.png'), fullPage: true }).catch(() => {});
  throw error;
} finally {
  result.errors = errors; result.previews = previews; result.exports = exports;
  await writeFile(join(runDir, 'result.json'), JSON.stringify(result, null, 2));
  await writeFile(join(cwd, '.test-output/parts-ui-latest.json'), JSON.stringify(result, null, 2));
  await browser?.close();
  if (server && server.exitCode === null) {
    const exited = once(server, 'exit'); server.kill('SIGTERM');
    const escalation = setTimeout(() => server.kill('SIGKILL'), 5000); await exited; clearTimeout(escalation);
  }
  console.log(`Evidence: ${join(runDir, 'result.json')}`);
}
