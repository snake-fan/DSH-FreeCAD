import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Context } from '@deepseek-ai/cordis';
import type { AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { FileSystem } from '@deepseek-ai/dsh-fs';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';

/** Initial local-CAD memory bound; large-model streaming is a separate milestone. */
export const MAX_IMPORT_BYTES = 128 * 1024 * 1024;

interface ConversationFile {
  kind: 'attachment' | 'path';
  name: string;
  attachmentId?: string;
  path?: string;
  bytes?: number;
}

function userSources(exec: ToolRunContext): { attachments: FileAttachmentRef[]; paths: string[] } {
  if (!exec.agent) throw new Error('Model files require an active DSH conversation.');
  const attachments = new Map<string, FileAttachmentRef>();
  const paths = new Set<string>();
  // The append-only current session is the authority. Tool output, recalled
  // text and plugin-injected user-role context must not grant file access.
  for (const event of exec.agent.session.snapshotEvents()) {
    if (event.type !== 'user/message' || event.data.source.kind !== 'user') continue;
    for (const part of event.data.content) {
      if (part.type === 'file') attachments.set(String(part.attachment.attachmentId), part.attachment);
      if (part.type !== 'text') continue;
      // DSH ui-reference's official model serialization is @path or @"path".
      // Closed quoted paths match the Desktop file-picker/drag-and-drop form.
      for (const match of part.text.matchAll(/(?:^|\s)@(?:"([^"\r\n]+)"(?=\s|$)|([^\s"<>]+))/gu)) {
        const path = match[1] ?? match[2];
        if (path && !path.includes('\0')) paths.add(path);
      }
    }
  }
  return { attachments: [...attachments.values()], paths: [...paths] };
}

function attachmentsFor(ctx: Context, exec: ToolRunContext): AttachmentStore | undefined {
  return (exec.agent?.ctx ?? ctx).get('attachments');
}

export function conversationFiles(ctx: Context, exec: ToolRunContext): ConversationFile[] {
  const sources = userSources(exec);
  const store = attachmentsFor(ctx, exec);
  return [
    ...sources.attachments.map(ref => ({ kind: 'attachment' as const, attachmentId: String(ref.attachmentId),
      name: ref.name, bytes: ref.bytes, ...(store?.fileHostPath(ref) ? { path: store.fileHostPath(ref) } : {}) })),
    ...sources.paths.map(path => ({ kind: 'path' as const, path, name: basename(path) })),
  ];
}

/** Snapshot only a file the user attached/referenced in this exact conversation. */
export async function withConversationFile<T>(ctx: Context, exec: ToolRunContext,
  args: { attachmentId?: string; path?: string }, use: (file: { path: string; fileName: string }) => Promise<T>): Promise<T> {
  exec.signal.throwIfAborted();
  if ((args.attachmentId === undefined) === (args.path === undefined)) {
    throw new Error('Supply exactly one attachmentId or path from freecad_files.');
  }
  const sources = userSources(exec);
  const store = attachmentsFor(ctx, exec);
  const attachment = args.attachmentId !== undefined
    ? sources.attachments.find(ref => String(ref.attachmentId) === args.attachmentId)
    : sources.attachments.find(ref => store?.fileHostPath(ref) === args.path);
  if (!attachment && (args.attachmentId !== undefined || !sources.paths.includes(args.path!))) {
    throw new Error('This file is not attached or @referenced by the user in the current conversation. Add it through DSH’s file picker or @path first.');
  }
  const directory = await mkdtemp(join(tmpdir(), 'dsh-freecad-import-'));
  const fileName = attachment?.name ?? basename(args.path!);
  const path = join(directory, 'input');
  try {
    if (attachment) {
      if (!store) throw new Error('The DSH attachment storage provider is not available.');
      if (attachment.bytes > MAX_IMPORT_BYTES) throw new Error('This prototype supports model attachments up to 128 MiB.');
      const file = await open(path, 'wx', 0o600);
      try {
        let count = 0;
        for await (const chunk of store.readFileStream(attachment, exec.signal)) {
          exec.signal.throwIfAborted();
          count += chunk.byteLength;
          if (count > MAX_IMPORT_BYTES) throw new Error('Model attachment exceeds 128 MiB.');
          let offset = 0;
          while (offset < chunk.byteLength) offset += (await file.write(chunk, offset)).bytesWritten;
        }
        if (count !== attachment.bytes) throw new Error('Attachment size changed while reading.');
      } finally { await file.close(); }
    } else {
      const fs: FileSystem | undefined = (exec.agent?.ctx ?? ctx).get('fs');
      if (!fs) throw new Error('The DSH filesystem provider is not available.');
      const target = await fs.resolve(args.path!, { cwd: exec.agent!.session.header.cwd, signal: exec.signal });
      const info = await fs.stat(target, exec.signal);
      if (info?.type !== 'file') throw new Error('The referenced model must be a regular file.');
      const bytes = await fs.readBytes(target, exec.signal, MAX_IMPORT_BYTES);
      exec.signal.throwIfAborted();
      await writeFile(path, bytes, { mode: 0o600, flag: 'wx', signal: exec.signal });
    }
    exec.signal.throwIfAborted();
    return await use({ path, fileName });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
