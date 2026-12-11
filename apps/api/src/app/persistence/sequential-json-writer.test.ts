import { describe, test, expect, afterEach, spyOn } from 'bun:test';
import { SequentialJsonWriter } from './sequential-json-writer';
import { readdirSync, readFileSync, unlinkSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';

describe('SequentialJsonWriter', () => {
  const testFile = join(tmpdir(), `sjw-test-${process.pid}-${Date.now()}.json`);

  afterEach(() => {
    try {
      if (existsSync(testFile)) unlinkSync(testFile);
    } catch {
      /* ignore */
    }
  });

  test('writes snapshot to file as JSON', async () => {
    const data = { count: 0 };
    const writer = new SequentialJsonWriter(testFile, () => data);
    writer.schedule();
    await writer.flush();

    const content = readFileSync(testFile, 'utf8');
    expect(JSON.parse(content)).toEqual({ count: 0 });
  });

  test('schedule() returns void (not a promise)', async () => {
    const writer = new SequentialJsonWriter(testFile, () => ({}));
    const result = writer.schedule();
    expect(result).toBeUndefined();
    await writer.flush(true);
  });

  test('serializes rapid concurrent writes in order', async () => {
    let counter = 0;
    const writer = new SequentialJsonWriter(testFile, () => ({
      value: counter,
    }));

    counter = 1;
    writer.schedule();
    counter = 2;
    writer.schedule();
    counter = 3;
    writer.schedule();

    await writer.flush();

    const content = readFileSync(testFile, 'utf8');
    expect(JSON.parse(content)).toEqual({ value: 3 });
  });

  test('independent writers to the same file never collide at the same clock instant', async () => {
    const clock = spyOn(Date, 'now').mockReturnValue(1790805774869);
    try {
      const first = new SequentialJsonWriter(testFile, () => ({ writer: 'first' }));
      const second = new SequentialJsonWriter(testFile, () => ({ writer: 'second' }));
      first.schedule();
      second.schedule();

      const results = await Promise.allSettled([first.flush(true), second.flush(true)]);

      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(['first', 'second']).toContain(JSON.parse(readFileSync(testFile, 'utf8')).writer);
      expect(readdirSync(tmpdir()).filter((name) => name.startsWith(`.${basename(testFile)}.`) && name.endsWith('.tmp'))).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  test('catches write errors without breaking the chain', async () => {
    const badPath = '/nonexistent/dir/file.json';
    const writer = new SequentialJsonWriter(badPath, () => ({ data: true }));

    writer.schedule();
    await writer.flush();

    const goodFile = testFile;
    const writer2 = new SequentialJsonWriter(goodFile, () => ({
      recovered: true,
    }));
    writer2.schedule();
    await writer2.flush();

    const content = readFileSync(goodFile, 'utf8');
    expect(JSON.parse(content)).toEqual({ recovered: true });
  });

  test('strict flush rejects failed persistence and recovers after a later successful write', async () => {
    let fail = true;
    const writer = new SequentialJsonWriter(testFile, () => {
      if (fail) throw new Error('receipt disk unavailable');
      return { receipt: 'persisted' };
    });
    writer.schedule();
    await expect(writer.flush(true)).rejects.toThrow('receipt disk unavailable');
    fail = false;
    writer.schedule();
    await writer.flush(true);
    expect(JSON.parse(readFileSync(testFile, 'utf8'))).toEqual({ receipt: 'persisted' });
  });

  test('keeps a replacement uncommitted through a paused and failed checkpoint', async () => {
    let receipt = { state: 'running' };
    const writer = new SequentialJsonWriter(testFile, () => receipt, undefined, 0, true);
    const otherWriter = new SequentialJsonWriter(testFile, () => undefined, undefined, 0, true);
    writer.schedule();
    await writer.flush(true);

    const renamed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const writeAtomically = writer['writeAtomically'].bind(writer);
    const write = spyOn(writer as unknown as { writeAtomically(data: string): Promise<void> }, 'writeAtomically')
      .mockImplementationOnce(async (data) => {
        await writeAtomically(data);
        renamed.resolve();
        await resume.promise;
        throw new Error('checkpoint failed');
      });
    writer.scheduleCheckpoint(() => {
      const previous = receipt;
      receipt = { state: 'completed' };
      return () => { receipt = previous; };
    });
    const failed = writer.flush(true).catch((error: unknown) => error);
    try {
      await renamed.promise;
      expect(JSON.parse(readFileSync(testFile, 'utf8'))).toEqual({ state: 'completed' });
      expect(JSON.parse(otherWriter.readCommittedContents()!)).toEqual({ state: 'running' });
    } finally {
      resume.resolve();
      write.mockRestore();
    }
    expect(await failed).toMatchObject({ message: 'checkpoint failed' });
    expect(receipt).toEqual({ state: 'running' });
    expect(JSON.parse(writer.readCommittedContents()!)).toEqual({ state: 'running' });

    writer.scheduleCheckpoint(() => {
      receipt = { state: 'failed' };
      return undefined;
    });
    await writer.flush(true);
    expect(JSON.parse(otherWriter.readCommittedContents()!)).toEqual({ state: 'failed' });
  });

  test('a queued snapshot cannot publish a failed checkpoint mutation', async () => {
    const snapshot = { state: 'running' };
    const writer = new SequentialJsonWriter(testFile, () => snapshot, undefined, 0, true);
    writer.schedule();
    await writer.flush(true);

    const write = spyOn(writer as unknown as { writeAtomically(data: string): Promise<void> }, 'writeAtomically')
      .mockRejectedValueOnce(new Error('checkpoint failed'));
    try {
      writer.scheduleCheckpoint(() => {
        snapshot.state = 'completed';
        return () => { snapshot.state = 'running'; };
      });
      const failed = writer.flush(true);
      writer.schedule();
      const results = await Promise.allSettled([failed, writer.flush(true)]);
      expect(results).toEqual([
        { status: 'rejected', reason: new Error('checkpoint failed') },
        { status: 'fulfilled', value: undefined },
      ]);
      expect(JSON.parse(writer.readCommittedContents()!)).toEqual({ state: 'running' });
    } finally {
      write.mockRestore();
    }
  });

  test('writes encrypted data when encryption key is provided', async () => {
    const writer = new SequentialJsonWriter(
      testFile,
      () => ({ secret: 'value' }),
      'my-key',
    );
    writer.schedule();
    await writer.flush();

    const content = readFileSync(testFile, 'utf8');
    expect(content.startsWith('ENC:')).toBe(true);
    expect(content).not.toContain('secret');
  });

  test('handles snapshot function that throws', async () => {
    const writer = new SequentialJsonWriter(testFile, () => {
      throw new Error('snapshot failed');
    });

    writer.schedule();
    await writer.flush();

    // Should not crash the process; file should not be created
    expect(existsSync(testFile)).toBe(false);
  });

  test('chain recovers after a snapshot failure', async () => {
    let shouldFail = true;
    const writer = new SequentialJsonWriter(testFile, () => {
      if (shouldFail) {
        throw new Error('snapshot failed');
      }
      return { attempt: 'recovered' };
    });

    writer.schedule();
    await writer.flush();
    expect(existsSync(testFile)).toBe(false);

    shouldFail = false;
    writer.schedule();
    await writer.flush();

    const content = readFileSync(testFile, 'utf8');
    expect(JSON.parse(content)).toEqual({ attempt: 'recovered' });
  });

  test('handles very large data without corruption', async () => {
    const largeArray = Array.from({ length: 1000 }, (_, i) => ({
      id: i,
      data: 'x'.repeat(100),
    }));
    const writer = new SequentialJsonWriter(testFile, () => largeArray);
    writer.schedule();
    await writer.flush();

    const content = readFileSync(testFile, 'utf8');
    const parsed = JSON.parse(content);
    expect(parsed.length).toBe(1000);
    expect(parsed[999].id).toBe(999);
  });

  test('atomic writes do not leave temporary files after success', async () => {
    const writer = new SequentialJsonWriter(testFile, () => ({ ok: true }));
    writer.schedule();
    await writer.flush();

    const tempPrefix = `.${basename(testFile)}.`;
    const leftovers = readdirSync(tmpdir()).filter(
      (name) => name.startsWith(tempPrefix) && name.endsWith('.tmp'),
    );
    expect(leftovers).toEqual([]);
  });

  test('failed write leaves previous file content intact', async () => {
    const goodWriter = new SequentialJsonWriter(testFile, () => ({
      version: 'old',
    }));
    goodWriter.schedule();
    await goodWriter.flush();

    const failingWriter = new SequentialJsonWriter(testFile, () => {
      throw new Error('snapshot failed');
    });
    failingWriter.schedule();
    await failingWriter.flush();

    const content = readFileSync(testFile, 'utf8');
    expect(JSON.parse(content)).toEqual({ version: 'old' });
  });
});

describe('SequentialJsonWriter: debounce mode', () => {
  const testFile = join(
    tmpdir(),
    `sjw-debounce-${process.pid}-${Date.now()}.json`,
  );

  afterEach(() => {
    try {
      if (existsSync(testFile)) unlinkSync(testFile);
    } catch {
      /* ignore */
    }
  });

  test('rapid schedule() calls coalesce into a single write', async () => {
    let writeCount = 0;
    let value = 0;
    const writer = new SequentialJsonWriter(
      testFile,
      () => {
        writeCount++;
        return { value };
      },
      undefined,
      50,
    );

    value = 1;
    writer.schedule();
    value = 2;
    writer.schedule();
    value = 3;
    writer.schedule();

    await writer.flush();

    const content = readFileSync(testFile, 'utf8');
    expect(JSON.parse(content)).toEqual({ value: 3 });
    expect(writeCount).toBe(1);
  });

  test('flush() cancels pending debounce and writes immediately', async () => {
    const writer = new SequentialJsonWriter(
      testFile,
      () => ({ flushed: true }),
      undefined,
      5000,
    );

    writer.schedule(); // would fire in 5 s
    await writer.flush(); // must complete immediately

    const content = readFileSync(testFile, 'utf8');
    expect(JSON.parse(content)).toEqual({ flushed: true });
  });

  test('destroy() cancels pending debounce: no file created', async () => {
    const writer = new SequentialJsonWriter(
      testFile,
      () => ({ written: true }),
      undefined,
      5000,
    );

    writer.schedule(); // would fire in 5 s
    writer.destroy();

    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(testFile)).toBe(false);
  });

  test('two separate debounce windows produce two writes', async () => {
    let counter = 0;
    const writer = new SequentialJsonWriter(
      testFile,
      () => ({ v: counter }),
      undefined,
      30,
    );

    counter = 1;
    writer.schedule();
    await writer.flush();

    counter = 2;
    writer.schedule();
    await writer.flush();

    const content = readFileSync(testFile, 'utf8');
    expect(JSON.parse(content)).toEqual({ v: 2 });
  });
});
