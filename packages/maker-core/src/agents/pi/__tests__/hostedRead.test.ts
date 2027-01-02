import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { CINDY_BRIDGE_EXTENSION_SOURCE } from '../cindy-bridge-source.js';

type ReadInput = { path: string; offset?: number; limit?: number };
type ReadOps = { readFile(path: string): Promise<Buffer> };

function bridge(piReadRanges: boolean) {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('function cindyHostedReadOps(');
  const end = source.indexOf('function cindyHostedExists(', start);
  const compiled = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const call = vi.fn(async (_op: string, { path, offset, limit }: ReadInput) => {
    const text = path === 'large' ? 'a\n' + 'x'.repeat(600000) + '\nlast' : 'a\nb\nc';
    const first = (offset ?? 1) - 1;
    const page = text.split('\n').slice(first, limit ? first + limit : undefined).join('\n');
    if (page.length > 524288) throw new Error('file too large');
    return { data: Buffer.from(page).toString('base64') };
  });
  const factory = (_cwd: string, { operations }: { operations: ReadOps }) => ({
    async execute(_id: string, { path, offset, limit }: ReadInput) {
      const lines = (await operations.readFile(path)).toString().split('\n');
      const first = (offset ?? 1) - 1;
      const page = lines.slice(first, limit ? first + limit : undefined);
      const text = page.slice(0, 1).join('\n');
      const truncation = page.length > 1 ? { truncated: true, content: text, outputLines: 1 } : undefined;
      return { content: [{ type: 'text', text }], details: { truncation } };
    },
  });
  const { read, edit } = runInNewContext(compiled + '\n({ read: cindyHostedReadTool(factory, "/work"), edit: cindyHostedEditOps() })', {
    Buffer, CINDY_HOSTED: { piReadRanges }, cindyHostedCall: call, factory, piCodingAgent: { DEFAULT_MAX_LINES: 1 },
  }) as { read: ReturnType<typeof factory>; edit: ReadOps };
  return { call, read, edit };
}

describe('Pi hosted read', () => {
  it('ranges concurrent shared reads exactly once and keeps edits on full files', async () => {
    const { call, read, edit } = bridge(true);
    const pages = await Promise.all([3, 1].map(offset => read.execute('id', { path: 'large', offset, limit: 1 })));
    expect(pages.map(page => page.content[0].text)).toEqual(['last', 'a']);
    expect(call.mock.calls.map(([, input]) => input)).toEqual([
      { path: 'large', offset: 3, limit: 1 }, { path: 'large', offset: 1, limit: 1 },
    ]);
    await expect(edit.readFile('large')).rejects.toThrow('file too large');
    expect(call.mock.calls.at(-1)?.[1]).toEqual({ path: 'large' });
  });

  it('keeps continuation offsets relative to the original shared file', async () => {
    const { read, call } = bridge(true);
    const page = await read.execute('id', { path: 'small', offset: 2 });
    expect(page.content[0].text).toContain('b\n\n[Showing lines 2-2. Use offset=3 to continue.]');
    expect(call.mock.calls[0][1]).toEqual({ path: 'small', offset: 2, limit: 2 });
  });

  it('leaves ordinary hosted reads and native range handling unchanged', async () => {
    const { call, read } = bridge(false);
    const result = await read.execute('id', { path: 'small', offset: 2, limit: 1 });
    expect(result.content[0].text).toBe('b');
    expect(call.mock.calls[0][1]).toEqual({ path: 'small' });
  });
});
