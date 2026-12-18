import type { AttachmentMetadata } from '@shared/types';
import { checkGlb } from '@shared/glb';
import { basename, join } from 'node:path';
import { rm } from 'node:fs/promises';
import { readTrustedFile } from '../trusted-files';
import { contentTypeFromFilename, validateUploadMimetype } from '../uploads/uploads-handler';
import type { UploadsService } from '../uploads/uploads.service';

/** Owned by one invocation of executePromptStreaming, never by the shared workspace. */
export class ReplyFiles {
  readonly files: AttachmentMetadata[] = [];
  private closed = false;
  private pending = 0;

  constructor(
    private readonly uploads: UploadsService,
    private readonly conversation: string,
    private readonly workspace: () => string | null | undefined,
    private readonly current: () => boolean,
  ) {}

  async attach(path: string, caption?: string) {
    const root = this.workspace();
    if (this.closed || !this.current() || !root) throw new Error('No active workspace reply');
    if (!path || path.length > 1024 || path.startsWith('/') || /[\\:]/.test(path) || [...path].some(ch => ch.charCodeAt(0) < 32) ||
        path.split('/').includes('..') || basename(path).length > 255 || (caption?.length ?? 0) > 500) {
      throw new Error('Expected a relative workspace path and a short caption');
    }
    const mediaType = contentTypeFromFilename(path);
    validateUploadMimetype(mediaType);
    if (mediaType === 'text/html') throw new Error('Active content is not supported');
    if (this.files.length + this.pending >= 5) throw new Error('Up to five attachments per reply');
    this.pending++;
    try {
      const bytes = await readTrustedFile({ root, trustedRoots: [], ignoredNames: ['.git', 'node_modules'] }, path);
      if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error('Expected a nonempty file up to 20 MiB');
      if (mediaType === 'model/gltf-binary') checkGlb(bytes);
      if (this.closed || !this.current()) throw new Error('Reply ended');
      const originalFilename = basename(path);
      const storedFilename = await this.uploads.saveFileFromBuffer(bytes, mediaType, this.conversation, originalFilename);
      if (this.closed || !this.current()) {
        await this.remove(storedFilename);
        throw new Error('Reply ended');
      }
      const file: AttachmentMetadata = {
        storedFilename, originalFilename, mediaType, size: bytes.length,
        kind: mediaType.startsWith('image/') ? 'image' : 'document',
        ...(caption?.trim() ? { caption: caption.trim() } : {}),
      };
      this.files.push(file);
      return { attached: originalFilename, mediaType, size: bytes.length };
    } finally {
      this.pending--;
    }
  }

  close() { this.closed = true; }

  async discard() {
    this.close();
    await Promise.all(this.files.map(file => this.remove(file.storedFilename)));
  }

  private async remove(name: string) {
    const file = join(this.uploads.getUploadsDir(this.conversation), name);
    await Promise.allSettled([rm(file, { force: true }), rm(file + '.attachment.json', { force: true })]);
  }
}
