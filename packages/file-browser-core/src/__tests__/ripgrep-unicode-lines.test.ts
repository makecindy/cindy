import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SearchEvent } from '../search/types.js';

vi.mock('node:readline', () => ({
  createInterface: ({ input }: { input: PassThrough }) => {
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
  },
}));

type SpawnHandler = () => ChildProcessWithoutNullStreams;
let spawnHandler: SpawnHandler = () => {
  throw new Error('spawnHandler not set');
};

vi.mock('node:child_process', () => ({
  spawn: () => spawnHandler(),
}));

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

function matchEvent(pathText: string, lineText: string, lineNumber: number): string {
  return JSON.stringify({
    type: 'match',
    data: {
      path: { text: pathText },
      lines: { text: `${lineText}\n` },
      line_number: lineNumber,
      submatches: [{ match: { text: 'needle' }, start: 0, end: 6 }],
    },
  });
}

function waitForEnd(
  searcher: InstanceType<typeof import('../search/RipgrepSearcher.js').RipgrepSearcher>,
  searchId: string,
): Promise<void> {
  return new Promise((resolve) => {
    const handler = (event: any) => {
      if (event.searchId === searchId && event.type === 'end') {
        searcher.removeListener('event', handler);
        resolve();
      }
    };
    searcher.on('event', handler);
  });
}

describe('RipgrepSearcher Unicode line separators', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps matches when readline treats U+2028 and U+2029 as line breaks', async () => {
    const lineText = 'needle\u2028middle\u2029tail';
    const payload = Buffer.from(
      `${matchEvent('/tmp/work/a.txt', lineText, 1)}\n${matchEvent('/tmp/work/b.txt', 'needle plain', 2)}\n`,
      'utf8',
    );
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < payload.length; offset += 7) {
      chunks.push(payload.subarray(offset, offset + 7));
    }
    spawnHandler = () => createFakeChild(chunks);

    const { RipgrepSearcher } = await import('../search/RipgrepSearcher.js');
    const searcher = new RipgrepSearcher({
      rgPath: '/fake/rg',
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });
    const events: SearchEvent[] = [];
    searcher.on('event', (event: SearchEvent) => events.push(event));
    const id = searcher.start({ query: 'needle', workdir: '/tmp/work', caseSensitive: true, maxMatches: 100 });
    await waitForEnd(searcher, id);

    expect(events).toEqual([
      expect.objectContaining({ type: 'match', searchId: id, relPath: 'a.txt', lineNumber: 1, lineText }),
      expect.objectContaining({ type: 'match', searchId: id, relPath: 'b.txt', lineNumber: 2, lineText: 'needle plain' }),
      expect.objectContaining({ type: 'end', searchId: id, totalMatches: 2 }),
    ]);
  });
});
