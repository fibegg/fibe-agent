import { describe, test, expect } from 'bun:test';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import type { ArgumentsHost } from '@nestjs/common';
import { GlobalHttpExceptionFilter } from '../http-exception.filter';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UploadsController } from './uploads.controller';
import { UploadsService } from './uploads.service';

// Exercise the same parser limit as the application with the real upload handler.
describe('mobile upload HTTP policy', () => {
  test('retains metadata, blocks executable types, and rejects files over 20 MiB', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mobile-upload-'));
    const uploads = new UploadsService({ getConversationDataDir: () => dir } as never);
    const controller = new UploadsController(uploads);
    const server = Fastify();
    const filter = new GlobalHttpExceptionFilter();
    server.setErrorHandler((error, _request, reply) => {
      filter.catch(error, { switchToHttp: () => ({ getResponse: () => reply }) } as unknown as ArgumentsHost);
    });
    await server.register(multipart, { limits: { fileSize: 20 * 1024 * 1024 } });
    server.post('/api/uploads', request => controller.uploadFile(request, 'default'));
    server.get('/api/uploads/:filename', (request, reply) => controller.getFile((request.params as { filename: string }).filename, 'default', reply));
    const upload = (mime: string, content: Buffer) => server.inject({
      method: 'POST', url: '/api/uploads', headers: { 'content-type': 'multipart/form-data; boundary=mobile-test' },
      payload: Buffer.concat([Buffer.from(`--mobile-test\r\nContent-Disposition: form-data; name="file"; filename="My report.pdf"\r\nContent-Type: ${mime}\r\n\r\n`), content, Buffer.from('\r\n--mobile-test--\r\n')]),
    });
    try {
      const accepted = await upload('application/pdf', Buffer.from('example'));
      expect(accepted.statusCode).toBe(200);
      const download = await server.inject({ method: 'GET', url: `/api/uploads/${accepted.json().filename}` });
      expect(download.headers['content-disposition']).toBe(`inline; filename="${accepted.json().filename}"`);
      expect(accepted.json()).toMatchObject({ originalFilename: 'My report.pdf', mediaType: 'application/pdf', size: 7, kind: 'document' });
      expect(new UploadsService({ getConversationDataDir: () => dir } as never).getAttachmentMetadata(accepted.json().filename).originalFilename).toBe('My report.pdf');
      const blocked = await upload('application/x-executable', Buffer.from('fake'));
      expect(blocked.statusCode).toBe(400);
      const tooLarge = await upload('application/pdf', Buffer.alloc(20 * 1024 * 1024 + 1));
      expect(tooLarge.statusCode).toBe(413);
      expect(tooLarge.json()).toEqual({ statusCode: 413, message: 'FST_REQ_FILE_TOO_LARGE', error: 'PayloadTooLargeException' });
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
