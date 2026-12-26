import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logger.js')>()),
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }),
}));

const { createSvgPreviewResponder } = await import('../svgPreviewResponse.js');

const PNG = Buffer.from([1, 2, 3]);
const SHOWN = new AbortController().signal;

async function bytesOf(response: Response): Promise<number[]> {
  return [...new Uint8Array(await response.arrayBuffer())];
}

function gate<T>() {
  let open!: (value: T) => void;
  const opened = new Promise<T>((resolve) => { open = resolve; });
  return { opened, open };
}

beforeEach(() => { warn.mockClear(); });
afterEach(() => { vi.useRealTimers(); });

describe('SVG preview of a local file', () => {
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

  it('never answers with the original when nothing can be drawn, and waits before trying again', async () => {
    vi.useFakeTimers();
    const render = vi.fn(async () => null);
    const responder = createSvgPreviewResponder(render);
    const response = await responder.fromFile('/work/bad.svg', '1');
    expect(response.status).toBe(422);
    expect(response.body).toBeNull();
    await responder.fromFile('/work/bad.svg', '1');
    expect(render).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(11 * 60_000);
    await responder.fromFile('/work/bad.svg', '1');
    expect(render).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reports a broken renderer without repeating itself, and tries again next time', async () => {
    vi.useFakeTimers();
    const render = vi.fn<(absPath: string) => Promise<Buffer | null>>()
      .mockRejectedValue(Object.assign(new Error(`no space left, write '${tmpdir()}/x/source.svg'`), { code: 'ENOSPC' }));
    const responder = createSvgPreviewResponder(render);
    expect((await responder.fromFile('/work/logo.svg', '1')).status).toBe(422);
    expect((await responder.fromFile('/work/logo.svg', '1')).status).toBe(422);
    expect(warn).toHaveBeenCalledExactlyOnceWith('SVG preview unavailable', {
      stage: 'render', error: "no space left, write '<tmp>/x/source.svg' (ENOSPC)",
    });
    vi.advanceTimersByTime(61_000);
    await responder.fromFile('/work/logo.svg', '1');
    expect(warn).toHaveBeenCalledTimes(2);
    render.mockResolvedValue(PNG);
    expect((await responder.fromFile('/work/logo.svg', '1')).status).toBe(200);
  });

  it('renders at most two files at a time', async () => {
    const gates = Array.from({ length: 4 }, () => gate<Buffer>());
    const render = vi.fn((absPath: string) => gates['abcd'.indexOf(absPath[6])].opened);
    const responder = createSvgPreviewResponder(render);
    const responses = ['a', 'b', 'c', 'd'].map((name) => responder.fromFile(`/work/${name}.svg`, '1'));
    expect(render).toHaveBeenCalledTimes(2);
    gates[0].open(PNG);
    await responses[0];
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(3));
    gates.forEach(({ open }) => open(PNG));
    expect((await Promise.all(responses)).map((response) => response.status)).toEqual([200, 200, 200, 200]);
  });
});

describe('SVG preview of a download', () => {
  it('renders the received bytes from a temporary file and removes it', async () => {
    const seen: Array<{ absPath: string; text: string }> = [];
    const responder = createSvgPreviewResponder(async (absPath) => {
      seen.push({ absPath, text: fs.readFileSync(absPath, 'utf8') });
      return PNG;
    });
    const download = async () => new Response('<svg/>');
    expect((await responder.fromDownload(download, SHOWN)).status).toBe(200);
    expect(await bytesOf(await responder.fromDownload(download, SHOWN))).toEqual([...PNG]);
    expect(seen).toEqual([{ absPath: expect.stringMatching(/\.svg$/), text: '<svg/>' }]);
    expect(fs.existsSync(seen[0].absPath)).toBe(false);
  });

  it('holds at most two sources: the next one is fetched only after a preview is finished', async () => {
    const gates: Record<string, ReturnType<typeof gate<Buffer>>> = { a: gate(), b: gate() };
    const started: string[] = [];
    const responder = createSvgPreviewResponder((absPath) => {
      const name = fs.readFileSync(absPath, 'utf8');
      started.push(name);
      return gates[name]?.opened ?? Promise.resolve(PNG);
    });
    const fetched: string[] = [];
    const leaving = new AbortController();
    const open = (name: string, signal = SHOWN) =>
      responder.fromDownload(async () => { fetched.push(name); return new Response(name); }, signal);
    const a = open('a');
    const b = open('b');
    const left = open('left', leaving.signal);
    const c = open('c');
    leaving.abort();
    await vi.waitFor(() => expect(started.toSorted()).toEqual(['a', 'b']));
    expect(fetched).toEqual(['a', 'b']);
    gates.a.open(PNG);
    expect((await a).status).toBe(200);
    expect((await left).status).toBe(422);
    expect((await c).status).toBe(200);
    expect(fetched).toEqual(['a', 'b', 'c']);
    gates.b.open(PNG);
    expect((await b).status).toBe(200);
  });

  it('passes a failed download on without rendering', async () => {
    const render = vi.fn(async () => PNG);
    const missing = new Response(null, { status: 404 });
    expect(await createSvgPreviewResponder(render).fromDownload(async () => missing, SHOWN)).toBe(missing);
    expect(render).not.toHaveBeenCalled();
  });

  it('gives up on a source that is too large and stops reading it', async () => {
    const render = vi.fn(async () => PNG);
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController) => { controller.enqueue(new Uint8Array(4 * 1024 * 1024)); });
    const endless = new ReadableStream({ pull, cancel });
    const response = await createSvgPreviewResponder(render).fromDownload(async () => new Response(endless), SHOWN);
    expect(response.status).toBe(422);
    expect(cancel).toHaveBeenCalled();
    expect(pull.mock.calls.length).toBeLessThanOrEqual(6);
    expect(render).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith('SVG preview unavailable', { stage: 'download', error: expect.any(String) });
  });
});
