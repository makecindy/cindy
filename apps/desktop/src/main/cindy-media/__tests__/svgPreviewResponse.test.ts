import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSvgPreviewResponder } from '../svgPreviewResponse.js';

const PNG = Buffer.from([1, 2, 3]);

async function bytesOf(response: Response): Promise<number[]> {
  return [...new Uint8Array(await response.arrayBuffer())];
}

describe('SVG preview response', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('answers with the rendered PNG and renders an unchanged file once', async () => {
    const render = vi.fn(async () => PNG);
    const responder = createSvgPreviewResponder(render);
    const [first, second] = await Promise.all([responder.fromFile('/work/logo.svg', '1'), responder.fromFile('/work/logo.svg', '1')]);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('image/png');
    expect(await bytesOf(first)).toEqual([...PNG]);
    expect(await bytesOf(second)).toEqual([...PNG]);
    await responder.fromFile('/work/logo.svg', '1');
    expect(render).toHaveBeenCalledExactlyOnceWith('/work/logo.svg');
    await responder.fromFile('/work/logo.svg', '2');
    expect(render).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['nothing can be drawn', async () => null],
    ['the renderer breaks', async () => { throw new Error('spawn failed'); }],
  ])('never answers with the original when %s, and waits before trying again', async (_label, outcome) => {
    vi.useFakeTimers();
    const render = vi.fn(outcome);
    const responder = createSvgPreviewResponder(render);
    const response = await responder.fromFile('/work/bad.svg', '1');
    expect(response.status).toBe(422);
    expect(response.body).toBeNull();
    await responder.fromFile('/work/bad.svg', '1');
    expect(render).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(11 * 60_000);
    await responder.fromFile('/work/bad.svg', '1');
    expect(render).toHaveBeenCalledTimes(2);
  });

  it('renders at most two files at a time', async () => {
    const finish: Array<() => void> = [];
    const render = vi.fn(() => new Promise<Buffer>((resolve) => { finish.push(() => resolve(PNG)); }));
    const responder = createSvgPreviewResponder(render);
    const responses = ['a', 'b', 'c', 'd'].map((name) => responder.fromFile(`/work/${name}.svg`, '1'));
    expect(render).toHaveBeenCalledTimes(2);
    finish[0]();
    await responses[0];
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(3));
    finish.slice(1).forEach((done) => done());
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(4));
    finish[3]();
    expect((await Promise.all(responses)).map((response) => response.status)).toEqual([200, 200, 200, 200]);
  });

  it('renders received bytes from a temporary file and removes it', async () => {
    const seen: Array<{ absPath: string; text: string }> = [];
    const responder = createSvgPreviewResponder(async (absPath) => {
      seen.push({ absPath, text: fs.readFileSync(absPath, 'utf8') });
      return PNG;
    });
    expect((await responder.fromBytes(Buffer.from('<svg/>'))).status).toBe(200);
    expect((await responder.fromBytes(Buffer.from('<svg/>'))).status).toBe(200);
    expect(seen).toEqual([{ absPath: expect.stringMatching(/\.svg$/), text: '<svg/>' }]);
    expect(fs.existsSync(seen[0].absPath)).toBe(false);
  });
});
