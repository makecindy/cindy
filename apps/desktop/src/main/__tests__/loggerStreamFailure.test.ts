import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => 'test', getPath: () => '' },
}));

import { RECORD_FORMAT_SENTINEL_MSG } from '../../shared/mainLogRecordFormat';

const stderr: string[] = [];

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-log-failure-'));
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it('surfaces why the daily log stopped writing and recovers on the next retry', async () => {
  stderr.length = 0;
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
  const mainWritten: string[] = [];
  let failing = true;
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    const isMain = String(file).endsWith('.log');
    const stream = new Writable({
      write(chunk, _encoding, done) {
        if (isMain && failing) {
          done(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
          return;
        }
        if (isMain) mainWritten.push(String(chunk));
        done();
      },
    });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  try {
    const { createLogger, getLogStreamHealth, initLogger } = await import('../logger.js');
    initLogger({ isDev: false, level: 'trace', logDir: root });
    await vi.waitFor(() => expect(getLogStreamHealth().main.lastFailure?.code).toBe('ENOSPC'));

    expect(stderr.join('')).toContain('ENOSPC');
    expect(getLogStreamHealth().main.active).toBe(false);

    const opensAfterFailure = open.mock.calls.length;
    for (let i = 0; i < 5; i++) createLogger('probe').info(`dropped ${i}`);
    expect(open.mock.calls.length).toBe(opensAfterFailure);

    failing = false;
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(1_100);
      createLogger('probe').info('after recovery');
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
    expect(open.mock.calls.length).toBe(opensAfterFailure + 1);
    expect(getLogStreamHealth().main.active).toBe(true);
    expect(getLogStreamHealth().main.lastFailure).toBeNull();
    expect(mainWritten[0]).toContain(RECORD_FORMAT_SENTINEL_MSG);
    expect(mainWritten.some((line) => line.includes('after recovery'))).toBe(true);
  } finally {
    open.mockRestore();
  }
});

it('lets a record that carries an old timestamp past the retry window', async () => {
  const SESSION = 's-stale-ts';
  stderr.length = 0;
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
  const written: string[] = [];
  let failing = true;
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    const stream = new Writable({
      write(chunk, _encoding, done) {
        if (String(file).endsWith('.ndjson') && failing) {
          done(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
          return;
        }
        written.push(String(chunk));
        done();
      },
    });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  try {
    const { writeCcDebugLine } = await import('../logger.js');

    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const staleLine = `${midnight.toISOString()} [debug] [cc] stale line\n`;

    writeCcDebugLine(staleLine, SESSION);
    await vi.waitFor(() => expect(stderr.join('')).toContain('ENOSPC'));
    const opensAfterFailure = open.mock.calls.length;
    expect(written.join('')).not.toContain('stale line');

    failing = false;
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(1_100);
      writeCcDebugLine(staleLine, SESSION);
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
    expect(open.mock.calls.length).toBe(opensAfterFailure + 1);
    expect(written.join('')).toContain('stale line');
  } finally {
    open.mockRestore();
  }
});

it('keeps growing the backoff and reports a persistent failure only once', async () => {
  const SESSION = 's-backoff';
  stderr.length = 0;
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
  const written: string[] = [];
  const open = vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => {
    const stream = new Writable({
      write(_chunk, _encoding, done) {
        if (String(file).endsWith('.ndjson')) {
          done(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
          return;
        }
        done();
      },
    });
    process.nextTick(() => stream.emit('open'));
    return stream as fs.WriteStream;
  });
  try {
    const { writeCcDebugLine } = await import('../logger.js');
    const round = async (text: string): Promise<void> => {
      writeCcDebugLine(text, SESSION);
      await vi.advanceTimersByTimeAsync(0);
    };

    const line = `${new Date().toISOString()} [debug] [cc] never lands\n`;
    writeCcDebugLine(line, SESSION);
    await vi.waitFor(() => expect(stderr.join('')).toContain('ENOSPC'));
    const opensAfterFirst = open.mock.calls.length;
    expect(written.join('')).not.toContain('never lands');

    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(1_100);
      await round(line);
      expect(open.mock.calls.length).toBe(opensAfterFirst + 1);

      await vi.advanceTimersByTimeAsync(1_500);
      await round(line);
      expect(open.mock.calls.length).toBe(opensAfterFirst + 1);

      await vi.advanceTimersByTimeAsync(600);
      await round(line);
      expect(open.mock.calls.length).toBe(opensAfterFirst + 2);
    } finally {
      vi.useRealTimers();
    }

    expect(open.mock.calls.length).toBe(opensAfterFirst + 2);
    expect(stderr.join('').match(/ENOSPC/g)?.length ?? 0).toBe(2);
  } finally {
    open.mockRestore();
  }
});
