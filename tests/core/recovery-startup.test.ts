import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FreeCadService } from '../../packages/core/src/index.js';

test('an inaccessible publication directory is reported without crashing the Host before its first request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'freecad-recovery-startup-'));
  await writeFile(join(directory, 'versions'), 'unexpected existing file, preserve for diagnosis');
  const service = new FreeCadService({ dataDir: directory, manualPollMs: 0 });
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
    const status = await service.status();
    assert.ok(status.recoveryWarnings?.some(warning => warning.includes('recovery could not start')));
    assert.deepEqual(await service.listVersions('chat'), []);
  } finally { await service.dispose(); await rm(directory, { recursive: true, force: true }); }
});
