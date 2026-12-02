import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBridge } from '../../packages/core/src/bridge.js';

test('an unwritable bridge log rejects the task without an unhandled stream error or hanging child', { timeout: 5_000 }, async (t) => {
  const jobDir = await mkdtemp(join(tmpdir(), 'dsh-freecad-log-failure-'));
  t.after(() => rm(jobDir, { recursive: true, force: true }));
  // A directory at the log filename reliably fails open without depending on
  // permissions, user privileges or filling the test machine's filesystem.
  await mkdir(join(jobDir, 'freecad.log'));
  await assert.rejects(launchBridge({
    // No FreeCAD is launched. Node is an inert process substitute; the log's
    // asynchronous open error must be surfaced and its child cleaned up.
    executable: process.execPath,
    bridgeDir: jobDir,
    jobDir,
  }), (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EISDIR' || code === 'EPERM' || code === 'EACCES';
  });
});
