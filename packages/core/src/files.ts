import { open } from 'node:fs/promises';

export async function durableWrite(path: string, data: string | Uint8Array): Promise<void> {
  const handle = await open(path, 'wx');
  try { await handle.writeFile(data); await handle.sync(); }
  finally { await handle.close(); }
}

/** POSIX directory entries must reach storage before SQLite can publish them. */
export async function syncDirectory(path: string): Promise<void> {
  // Node does not expose a portable directory flush on Windows. Its power-loss
  // durability remains part of the Windows acceptance gate, not a claimed guarantee.
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}
