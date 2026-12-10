import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { installVirtualStdin } from '../nodeRuntimeVirtualStdin';

type ProcessLike = Pick<NodeJS.Process, 'stdin'>;

async function collectUntilEnd(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  await new Promise<void>((resolve) => stream.on('end', resolve));
  return Buffer.concat(chunks);
}

describe('installVirtualStdin', () => {
  it('stdin 可配置时整体替换,喂入的字节按序可读', async () => {
    const proc = {} as ProcessLike;
    const sink = installVirtualStdin(proc);
    const stream = proc.stdin as unknown as Readable;
    expect(stream).toBeInstanceOf(Readable);

    const done = collectUntilEnd(stream);
    sink.feed('{"jsonrpc":"2.0"}\n');
    sink.feed(Buffer.from('第二行\n', 'utf8'));
    sink.end();
    expect((await done).toString('utf8')).toBe('{"jsonrpc":"2.0"}\n第二行\n');
  });

  it('revives Win32 Electron stdin and preserves UTF-8 across chunks', async () => {
    const stub = new Readable();
    stub.push(null);
    await new Promise((resolve) => setImmediate(resolve));

    const proc = {} as ProcessLike;
    Object.defineProperty(proc, 'stdin', {
      configurable: false,
      enumerable: true,
      get: () => stub,
    });

    const sink = installVirtualStdin(proc);
    expect(proc.stdin as unknown).toBe(stub);

    const frame = JSON.stringify({ jsonrpc: '2.0', params: { text: '中文：😀' } }) + '\n';
    const bytes = Buffer.from(frame, 'utf8');
    const emojiStart = bytes.indexOf(Buffer.from('😀', 'utf8'));
    const done = collectUntilEnd(stub);
    sink.feed(frame.slice(0, frame.indexOf('😀')));
    sink.feed(bytes.subarray(emojiStart, emojiStart + 1));
    sink.feed(bytes.subarray(emojiStart + 1));
    sink.end();
    expect(await done).toEqual(bytes);
  });

  it('stdin 不可重定义且形状不符时抛错,不让插件读到静默 EOF', () => {
    const proc = {} as ProcessLike;
    Object.defineProperty(proc, 'stdin', {
      configurable: false,
      enumerable: true,
      get: () => 42,
    });
    expect(() => installVirtualStdin(proc)).toThrow(/stdin/);
  });
});
