import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRipgrepRunner, rawGlob } from '../files.js';
import { piGrep } from '../search.js';

vi.mock('node:readline', () => {
  const createInterface = ({ input }: { input: PassThrough }) => {
    let pending = '';
    const listeners: Array<(line: string) => void> = [];
    input.setEncoding('utf8');
    const emitLine = (line: string) => {
      for (const listener of listeners) listener(line);
    };
    const onData = (chunk: string) => {
      let line = pending;
      pending = '';
      for (let index = 0; index < chunk.length; index += 1) {
        const ch = chunk[index];
        if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
          emitLine(line);
          line = '';
        } else if (ch === '\r') {
          if (chunk[index + 1] === '\n') index += 1;
          emitLine(line);
          line = '';
        } else {
          line += ch;
        }
      }
      pending = line;
    };
    const onEnd = () => {
      if (!pending) return;
      const line = pending;
      pending = '';
      emitLine(line);
    };
    input.on('data', onData);
    input.on('end', onEnd);
    return {
      on(event: string, listener: (line: string) => void) {
        if (event === 'line') listeners.push(listener);
      },
      close() {
        input.off('data', onData);
        input.off('end', onEnd);
      },
    };
  };
  return { default: { createInterface }, createInterface };
});

type SpawnHandler = () => ChildProcessWithoutNullStreams;
let spawnHandler: SpawnHandler = () => {
  throw new Error('spawnHandler not set');
};

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: () => spawnHandler() };
});

function createFakeChild(chunks: readonly (string | Buffer)[]): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const stdout = new PassThrough();
  (child as any).stdout = stdout;
  (child as any).stderr = new PassThrough();
  (child as any).killed = false;
  (child as any).exitCode = null;
  (child as any).signalCode = null;
  child.kill = vi.fn(() => true) as any;
  process.nextTick(() => {
    stdout.once('end', () => {
      (child as any).exitCode = 0;
      child.emit('close', 0, null);
    });
    for (const chunk of chunks) stdout.write(chunk);
    stdout.end();
  });
  return child;
}

function jsonLine(value: string): string {
  return JSON.stringify({
    type: 'match',
    data: {
      path: { text: 'a.txt' },
      lines: { text: `${value}\n` },
      line_number: 1,
      submatches: [{ match: { text: 'needle' }, start: 0, end: 6 }],
    },
  });
}

describe('remote agent ripgrep line reading', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps grep matches when readline treats U+2028 and U+2029 as line breaks', async () => {
    const lineText = 'needle\u2028middle\u2029tail';
    const payload = Buffer.from(`${jsonLine(lineText)}\n`, 'utf8');
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < payload.length; offset += 5) {
      chunks.push(payload.subarray(offset, offset + 5));
    }
    spawnHandler = () => createFakeChild(chunks);

    const result = await piGrep('/fake/rg', os.tmpdir(), { pattern: 'needle', literal: true });

    expect(result.text).toContain(`a.txt:1: ${lineText}`);
  });

  it('keeps glob paths when readline treats U+2028 and U+2029 as line breaks', async () => {
    spawnHandler = () => createFakeChild([`./a\u2028b.txt\n./c.txt\n`]);

    const cwd = path.join(os.tmpdir(), 'glob-root');
    const paths = await rawGlob(createRipgrepRunner('/fake/rg'), '*.txt', cwd, 10);

    expect(paths).toEqual([
      path.resolve(cwd, 'a\u2028b.txt'),
      path.resolve(cwd, 'c.txt'),
    ]);
  });
});
