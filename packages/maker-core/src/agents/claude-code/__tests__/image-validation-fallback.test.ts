import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const decoder = vi.hoisted(() => ({ mode: 'unavailable' }));

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: (filename: string | URL) => {
      const require = actual.createRequire(filename);
      return (id: string) => {
        if (id !== 'sharp') return require(id);
        if (decoder.mode === 'unavailable') throw new Error('optional decoder unavailable');
        if (decoder.mode === 'timeout') {
          return () => {
            const pipeline = {
              rotate: () => pipeline,
              resize: () => pipeline,
              toBuffer: () => new Promise<Buffer>(() => {}),
            };
            return pipeline;
          };
        }
        return require(id);
      };
    },
  };
});

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  createSdkMcpServer: (config: unknown) => config,
  tool: vi.fn(),
  forkSession: vi.fn(),
  query: vi.fn(),
}));

const roots: string[] = [];
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe('Claude image validation fallback', () => {
  it.each(['unavailable', 'timeout'])('retains native and managed references when the decoder is %s', async mode => {
    decoder.mode = mode;
    // reset-modules: restart the cached optional sharp loader with the selected decoder availability
    vi.resetModules();
    const { ImageResizer } = await import('../../shared/image-resizer.js');
    const { toClaudeSdkContent } = await import('../index.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-validation-'));
    roots.push(root);
    const imagePath = path.join(root, 'healthy.png');
    await fs.writeFile(imagePath, png);
    const resizer = new ImageResizer({ cacheDir: path.join(root, 'cache'), timeoutMs: 5 });
    const notice = vi.fn();
    const content = await toClaudeSdkContent([
      { type: 'text', text: 'FIRST_TEXT keep this request' },
      { type: 'image', path: imagePath, mimeType: 'image/png', managedUrl: 'cindy-media://blobs/healthy.png' },
    ], { process: async input => input, validateBuffer: data => resizer.validateBuffer(data) }, true, notice);
    expect(content).toEqual(expect.stringContaining(`@"${imagePath}"`));
    expect(content).toEqual(expect.stringContaining('cindy-media://blobs/healthy.png'));
    expect(content).toEqual(expect.stringContaining('FIRST_TEXT keep this request'));
    expect(content).not.toContain('omitted');
    expect(notice).not.toHaveBeenCalled();
    await expect(resizer.validate(imagePath)).resolves.toBe(false);
  });

  it('still inlines healthy pixels and visibly omits confirmed corrupt pixels', async () => {
    decoder.mode = 'real';
    // reset-modules: restart the cached optional sharp loader with the installed real decoder
    vi.resetModules();
    const { ImageResizer } = await import('../../shared/image-resizer.js');
    const { toClaudeSdkContent } = await import('../index.js');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-validation-'));
    roots.push(root);
    const imagePath = path.join(root, 'sample.png');
    const resizer = new ImageResizer({ cacheDir: path.join(root, 'cache') });
    const input = [
      { type: 'text' as const, text: 'FIRST_TEXT keep this request' },
      { type: 'image' as const, path: imagePath, mimeType: 'image/png', managedUrl: 'cindy-media://blobs/sample.png' },
    ];
    const notice = vi.fn();
    await fs.writeFile(imagePath, png);
    expect(await toClaudeSdkContent(input, resizer, true, notice)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'image', source: expect.objectContaining({ data: png.toString('base64') }) }),
    ]));
    expect(notice).not.toHaveBeenCalled();
    await fs.writeFile(imagePath, png.subarray(0, 8));
    const corrupt = await toClaudeSdkContent(input, resizer, true, notice);
    expect(corrupt).toEqual(expect.stringContaining('FIRST_TEXT keep this request'));
    expect(corrupt).toEqual(expect.stringContaining('failed image validation'));
    expect(corrupt).not.toContain('@');
    expect(corrupt).not.toContain('cindy-media:');
    expect(notice).toHaveBeenCalledOnce();
  });
});
