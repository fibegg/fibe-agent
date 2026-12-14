import { constants } from 'node:fs';
import { copyFile, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { StoredMessage } from '../message-store/message-store.service';

// Copy only files referenced in this history, never an entire conversation
// directory (which also contains provider state and delivery receipts).
export async function forkUploads(
  source: string,
  destination: string,
  messages: StoredMessage[],
) {
  const names = new Set(
    messages.flatMap((row) => [
      ...(row.imageUrls ?? []),
      ...(row.attachmentFilenames ?? []),
      ...(row.attachments ?? []).map((item) => item.storedFilename),
    ]),
  );
  if (!names.size) return;
  const from = join(source, 'uploads');
  const to = join(destination, 'uploads');
  const stat = async (file: string) =>
    lstat(file).catch((error) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
  if (!(await stat(from))?.isDirectory()) return;
  await mkdir(to, { mode: 0o700 });
  for (const name of names) {
    if (!name || name.includes('..') || /[/\\]/.test(name)) continue;
    for (const file of [name, name + '.attachment.json']) {
      const original = join(from, file);
      if ((await stat(original))?.isFile()) {
        await copyFile(
          original,
          join(to, file),
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
      }
    }
  }
}
