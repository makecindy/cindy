import { gzipSync } from 'node:zlib';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createPreviewTransfer, type PreviewReader } from '../plugins/pluginPreviewTransfer';
import { afterEach, describe, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({
  listener: undefined as
    ((event: { token: string; id: string; path: string }) => void) | undefined,
  startOnDemand: vi.fn(async (_root: string, _entry: string, _token: string, _csp: string) => "http://127.0.0.1:8080/__cindy/preview"),
  resolveRequest: vi.fn(
    async (_token: string, _id: string, _path: string | null) => true,
  ),
  stop: vi.fn(async () => {}),
  addListener: vi.fn((event, listener) => {
    if (event === "resourceRequest") native.listener = listener;
    return { remove: vi.fn() };
  }),
}));
const disk = vi.hoisted(() => ({
  files: new Map<string, string | Uint8Array>(),
  removed: [] as string[],
}));
vi.mock("../../modules/cindy-html-preview/src/CindyHtmlPreviewModule", () => ({
  default: native,
}));
vi.mock("expo-crypto", () => ({
  getRandomBytes: (size: number) => new Uint8Array(size).fill(1),
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  Directory: class {
    uri: string;
    exists = false;
    constructor(...parts: string[]) {
      this.uri = parts.join("/");
    }
    create() {
      this.exists = true;
    }
    delete() {
      this.exists = false;
      disk.removed.push(this.uri);
    }
  },
  File: class {
    name: string;
    exists = false;
    constructor(_: unknown, name: string) {
      this.name = name;
    }
    create() {
      this.exists = true;
    }
    writeSync(value: string | Uint8Array) {
      disk.files.set(this.name, value);
    }
    delete() {
      this.exists = false;
      disk.files.delete(this.name);
    }
  },
}));
import { preparePluginLocalPreview } from "../plugins/pluginLocalPreview";
describe("computer preview on the existing native resource viewer", () => {
  it("binds resources to the source computer, reconstructs chunks and cleans only its own temporary directory", async () => {
    native.resolveRequest.mockClear();
    disk.files.clear();
    disk.removed.length = 0;
    const source = "http://localhost:1234/course/?topic=music",
      content =
        '<html><script src="http://localhost:1234/course/app.js"></script><p>' +
        "a".repeat(60000) +
        "</p></html>";
    const bytes = Buffer.from(content),
      controller = new AbortController();
    const read = vi.fn(async (_url: string, offset: number) => ({
      status: 200,
      mime: "text/html",
      revision: "revision",
      base64: bytes.subarray(offset, offset + 49152).toString("base64"),
      ...(offset + 49152 < bytes.length ? { nextOffset: offset + 49152 } : {}),
    }));
    const preview = await preparePluginLocalPreview(
      source,
      read,
      controller.signal,
    );
    const token = native.startOnDemand.mock.calls[0][2] as string;
    native.listener!({
      token: "another-preview",
      id: "foreign",
      path: "secret",
    });
    expect(read).not.toHaveBeenCalled();
    native.listener!({ token, id: "entry", path: "course/index.html" });
    await vi.waitFor(() =>
      expect(native.resolveRequest).toHaveBeenCalledWith(
        token,
        "entry",
        "0",
        "text/html",
        200,
      ),
    );
    expect(read.mock.calls[0]).toEqual([source, 0, undefined, { revalidate: true, acceptGzip: true }, expect.any(AbortSignal)]);
    expect(read.mock.calls[1]).toEqual([source, 49152, "revision", undefined, expect.any(AbortSignal)]);
    const html = disk.files.get("0") as string;
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("http://127.0.0.1:8080/course/app.js");
    expect(html).toContain("__cindy_plugin_query");
    await preview.close();
    expect(native.stop).toHaveBeenCalledWith(token);
    expect(disk.removed).toEqual([`file:///cache/html-previews/${token}`]);
  });
});

describe('remote preview transfer', () => {
  const url = 'http://localhost:7321/game.js';
  const scope = { deviceId: 'computer', pluginId: 'studio' };
  const part = (text: string) => ({
    base64: Buffer.from(text).toString('base64'), status: 200, mime: 'application/javascript', revision: 'v1',
  });
  afterEach(() => { vi.useRealTimers(); setMobileAuthOwner(null); });

  it('only loads a same-directory cover for a game and ignores oversized posters', async () => {
    const onPoster = vi.fn();
    const read = vi.fn<PreviewReader>().mockResolvedValue({ ...part('image'), mime: 'image/webp' });
    const start = (query: string) => preparePluginLocalPreview(
      'http://localhost:7321/game/index.html?' + query, read, new AbortController().signal, { ...scope, onPoster },
    );
    for (const query of ['cindyPoster=cover.webp', 'cindyView=immersive&cindyPoster=..%2Fcover.webp']) {
      const preview = await start(query);
      await preview.close();
    }
    expect(read).not.toHaveBeenCalled();
    const game = await start('cindyView=immersive&cindyPoster=cover.webp');
    await vi.waitFor(() => expect(onPoster).toHaveBeenCalledWith('data:image/webp;base64,' + btoa('image')));
    expect(read.mock.calls[0][0]).toBe('http://localhost:7321/game/cover.webp');
    await game.close();
    read.mockResolvedValueOnce({ ...part('large'), mime: 'image/webp', transferSize: 307201 });
    const oversized = await start('cindyView=immersive&cindyPoster=cover.webp');
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await oversized.close();
    expect(onPoster).toHaveBeenCalledOnce();
  });

  it('revalidates compressed bytes on reopen and never reuses them after switching computers or accounts', async () => {
    setMobileAuthOwner('one');
    const sha256 = 'ab'.repeat(32);
    const read = vi.fn<PreviewReader>()
      .mockResolvedValueOnce({ ...part(''), sha256, encoding: 'gzip', base64: gzipSync('play()').toString('base64') })
      .mockResolvedValueOnce({ ...part(''), sha256, notModified: true })
      .mockResolvedValueOnce({ ...part('updated()'), sha256: 'cd'.repeat(32) })
      .mockResolvedValue(part('other()'));
    const fetch = (deviceId = scope.deviceId) => createPreviewTransfer(read, { ...scope, deviceId })(url, new AbortController().signal);
    expect(new TextDecoder().decode((await fetch()).bytes)).toBe('play()');
    expect(new TextDecoder().decode((await fetch()).bytes)).toBe('play()');
    expect(read.mock.calls[1][3]?.ifSha256).toBe(sha256);
    expect(new TextDecoder().decode((await fetch()).bytes)).toBe('updated()');
    await fetch('another');
    setMobileAuthOwner('two');
    await fetch();
    expect(read.mock.calls[3][3]?.ifSha256).toBeUndefined();
    expect(read.mock.calls[4][3]?.ifSha256).toBeUndefined();
  });

  it('reuses every module of a large game on reload and loads one file past the former limit', async () => {
    setMobileAuthOwner('large-game');
    const sha256 = 'ef'.repeat(32);
    const read = vi.fn<PreviewReader>(async (_, _offset, _revision, options) => options?.ifSha256
      ? { ...part(''), sha256, notModified: true } : { ...part('run()'), sha256 });
    const load = async () => {
      const transfer = createPreviewTransfer(read, scope);
      const files = await Promise.all(Array.from({ length: 200 }, (_, index) =>
        transfer(`http://localhost:7321/${index}.js`, new AbortController().signal)));
      return files.filter(file => file.route === 'cache').length;
    };
    expect(await load()).toBe(0);
    expect(await load()).toBe(200);
    const data = Buffer.alloc(9 * 1024 * 1024, 7);
    const large = createPreviewTransfer(async (_, offset) => ({
      ...part(''), base64: data.subarray(offset, offset + 49152).toString('base64'),
      transferSize: data.length, nextOffset: offset + 49152 < data.length ? offset + 49152 : undefined,
    }));
    expect((await large(url, new AbortController().signal)).bytes.length).toBe(data.length);
  });

  it('limits concurrent chunks across resources and assembles out-of-order replies by offset', async () => {
    const stride = 49152;
    const data = Buffer.concat([1, 2, 3, 4, 5].map(value => Buffer.alloc(stride, value)));
    let active = 0, peak = 0;
    const gates = new Map<number, () => void>();
    const read = vi.fn<PreviewReader>(async (_, offset) => {
      peak = Math.max(peak, ++active);
      if (offset > 0 && offset < stride * 4) await new Promise<void>(resolve => gates.set(offset, resolve));
      active--;
      return { ...part(''), base64: data.subarray(offset, offset + stride).toString('base64'),
        transferSize: data.length, nextOffset: offset + stride < data.length ? offset + stride : undefined };
    });
    const transfer = createPreviewTransfer(read);
    const result = transfer(url, new AbortController().signal);
    await vi.waitFor(() => expect(gates.size).toBe(3));
    const other = transfer(url + '?second', new AbortController().signal);
    for (const resolve of [...gates.values()].reverse()) resolve();
    expect(Buffer.compare(Buffer.from((await result).bytes), data)).toBe(0);
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThanOrEqual(9));
    for (const resolve of gates.values()) resolve();
    await other;
    expect(peak).toBe(3);
  });

  it('retries a transient read once but never accepts a changed chunk, truncated gzip or unbacked cache hit', async () => {
    vi.useFakeTimers();
    const read = vi.fn<PreviewReader>().mockRejectedValueOnce(new Error('DEVICE_LINK_TIMEOUT'))
      .mockResolvedValueOnce(part('ok')).mockResolvedValueOnce({ ...part('a'), nextOffset: 1 })
      .mockResolvedValueOnce({ ...part('b'), revision: 'v2' })
      .mockResolvedValueOnce({ ...part(''), encoding: 'gzip', base64: gzipSync('abc').subarray(0, -6).toString('base64') })
      .mockResolvedValueOnce({ ...part(''), notModified: true });
    const fetch = () => createPreviewTransfer(read)(url, new AbortController().signal);
    const pending = fetch();
    await vi.runAllTimersAsync();
    expect(new TextDecoder().decode((await pending).bytes)).toBe('ok');
    for (let i = 0; i < 3; i++) await expect(fetch()).rejects.toThrow('INVALID_PREVIEW_RESPONSE');
    expect(read).toHaveBeenCalledTimes(6);
  });

  it('reports speed and share of the announced game size, counting files already on the phone', async () => {
    vi.useFakeTimers();
    setMobileAuthOwner('progress');
    const stride = 49152;
    const data = Buffer.alloc(stride * 4, 1);
    const sha256 = '12'.repeat(32);
    const read = vi.fn<PreviewReader>(async (path, offset, _revision, options) => {
      if (options?.ifSha256) return { ...part(''), sha256, notModified: true };
      await new Promise(resolve => setTimeout(resolve, 1000));
      return { ...part(''), sha256, base64: data.subarray(offset, offset + stride).toString('base64'),
        transferSize: data.length, nextOffset: offset + stride < data.length ? offset + stride : undefined };
    });
    const load = async (query: string) => {
      native.resolveRequest.mockClear();
      const onProgress = vi.fn();
      const preview = await preparePluginLocalPreview('http://localhost:7321/_m/index.html' + query, read,
        new AbortController().signal, { ...scope, onProgress });
      native.listener!({ token: native.startOnDemand.mock.calls.at(-1)![2], id: '1', path: '_m/game.js' });
      await vi.advanceTimersByTimeAsync(5000);
      expect(native.resolveRequest).toHaveBeenCalledOnce();
      await preview.close();
      return onProgress.mock.calls.map(([progress]) => progress);
    };
    const announced = await load('?cindyBytes=' + data.length * 2);
    expect(announced.every(progress => progress.total === data.length * 2)).toBe(true);
    expect(announced.some(progress => progress.bytesPerSecond > 0)).toBe(true);
    expect(announced.at(-1).loaded).toBeGreaterThan(stride);
    expect((await load('?cindyBytes=' + data.length * 2)).at(-1)).toEqual({ name: '', loaded: data.length,
      total: data.length * 2, bytesPerSecond: null, download: { received: 0, total: 0, active: 0 } });
    expect((await load('?cindyBytes=1')).at(-1).total).toBe(data.length);
    expect((await load('?cindyBytes=nope')).at(-1).total).toBe(0);
  });

  it('keeps reporting speed and remaining bytes on a link slower than one chunk every three seconds', async () => {
    vi.useFakeTimers();
    setMobileAuthOwner('progress-slow');
    const stride = 49152;
    const data = Buffer.alloc(stride * 4, 1);
    let free = Date.now();
    const read = vi.fn<PreviewReader>(async (_path, offset) => {
      free = Math.max(free, Date.now()) + 4000;
      await new Promise(resolve => setTimeout(resolve, free - Date.now()));
      return { ...part(''), base64: data.subarray(offset, offset + stride).toString('base64'), transferSize: data.length,
        nextOffset: offset + stride < data.length ? offset + stride : undefined };
    });
    const onProgress = vi.fn();
    const preview = await preparePluginLocalPreview('http://localhost:7321/_m/index.html', read,
      new AbortController().signal, { ...scope, onProgress });
    native.listener!({ token: native.startOnDemand.mock.calls.at(-1)![2], id: '1', path: '_m/game.bin' });
    const seen = [];
    for (let chunk = 0; chunk < 4; chunk++) {
      await vi.advanceTimersByTimeAsync(4200);
      seen.push(onProgress.mock.calls.at(-1)![0]);
    }
    expect(seen.map(({ download }) => download)).toEqual([1, 2, 3, 4].map(count => (
      { received: stride * count, total: data.length, active: count < 4 ? 1 : 0 })));
    for (const { bytesPerSecond } of seen) {
      expect(bytesPerSecond).toBeGreaterThan(stride / 5);
      expect(bytesPerSecond).toBeLessThan(stride / 3);
    }
    await preview.close();
  });

  it('continues a game file from the same chunk after the connection comes back, until the preview closes', async () => {
    vi.useFakeTimers();
    let offline = false;
    const read = vi.fn<PreviewReader>(async (_path, offset) => {
      if (offline) throw new Error('DEVICE_OFFLINE');
      if (offset === 0) offline = true;
      return { ...part(offset ? 'b' : 'a'), nextOffset: offset ? undefined : 1 };
    });
    const controller = new AbortController();
    const loading = createPreviewTransfer(read, { ...scope, keepTrying: true })(url, controller.signal);
    await vi.advanceTimersByTimeAsync(60_000);
    offline = false;
    await vi.advanceTimersByTimeAsync(3000);
    expect(new TextDecoder().decode((await loading).bytes)).toBe('ab');
    expect(read.mock.calls.filter(([, offset]) => offset === 0)).toHaveLength(1);
    offline = true;
    const closed = createPreviewTransfer(read, { ...scope, keepTrying: true })(url, controller.signal);
    const rejected = expect(closed).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(3000);
    await rejected;
    const calls = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(calls);
  });

  it('stops waiting for an unreachable cover after a bounded number of tries while game files keep trying', async () => {
    vi.useFakeTimers();
    const read = vi.fn<PreviewReader>(async () => { throw new Error('DEVICE_OFFLINE'); });
    const onPoster = vi.fn();
    let settled = false;
    const loading = preparePluginLocalPreview(
      'http://localhost:7321/game/index.html?cindyView=immersive&cindyPoster=cover.webp', read, new AbortController().signal,
      { ...scope, onPoster, waitForPoster: true, keepTrying: true },
    ).then(preview => { settled = true; return preview; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(true);
    expect(onPoster).not.toHaveBeenCalled();
    expect(read.mock.calls.length).toBeLessThanOrEqual(2);
    await (await loading).close();
  });

  it('publishes the final byte count even when chunks arrive faster than the progress interval', async () => {
    vi.useFakeTimers();
    setMobileAuthOwner('progress-burst');
    const stride = 49152;
    const data = Buffer.alloc(stride * 4, 1);
    const read = vi.fn<PreviewReader>(async (_path, offset) => ({ ...part(''), sha256: '34'.repeat(32),
      base64: data.subarray(offset, offset + stride).toString('base64'), transferSize: data.length,
      nextOffset: offset + stride < data.length ? offset + stride : undefined }));
    const onProgress = vi.fn();
    const preview = await preparePluginLocalPreview('http://localhost:7321/_m/index.html?cindyBytes=' + data.length, read,
      new AbortController().signal, { ...scope, onProgress });
    native.listener!({ token: native.startOnDemand.mock.calls.at(-1)![2], id: '1', path: '_m/game.js' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(onProgress.mock.calls.at(-1)![0]).toMatchObject({ loaded: data.length, total: data.length });
    await preview.close();
  });

  it('counts compressed game files by their real size against the announced game size', async () => {
    vi.useFakeTimers();
    setMobileAuthOwner('progress-gzip');
    const stride = 49152;
    const noise = Buffer.alloc(60000);
    let seed = 0x12345678;
    for (let index = 0; index < noise.length; index++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      noise[index] = seed & 0xff;
    }
    const original = Buffer.concat([noise, Buffer.from('const video = 1;'.repeat(60000))]);
    const compressed = gzipSync(original, { level: 3 });
    expect(compressed.length).toBeGreaterThan(stride);
    const sha256 = '9a'.repeat(32);
    const read = vi.fn<PreviewReader>(async (_path, offset, _revision, options) => {
      if (options?.ifSha256) return { ...part(''), sha256, notModified: true };
      await new Promise(resolve => setTimeout(resolve, 1000));
      return { ...part(''), mime: 'text/javascript', encoding: 'gzip', sha256,
        base64: compressed.subarray(offset, offset + stride).toString('base64'), transferSize: compressed.length,
        nextOffset: offset + stride < compressed.length ? offset + stride : undefined };
    });
    const load = async () => {
      native.resolveRequest.mockClear();
      const onProgress = vi.fn();
      const preview = await preparePluginLocalPreview('http://localhost:7321/_m/index.html?cindyBytes=' + original.length, read,
        new AbortController().signal, { ...scope, onProgress });
      native.listener!({ token: native.startOnDemand.mock.calls.at(-1)![2], id: '1', path: '_m/game.js' });
      await vi.advanceTimersByTimeAsync(5000);
      expect(native.resolveRequest).toHaveBeenCalledOnce();
      await preview.close();
      return onProgress.mock.calls.map(([progress]) => progress);
    };
    const fresh = await load();
    expect(fresh.at(-1)).toMatchObject({ loaded: original.length, total: original.length });
    expect(fresh.at(-1).bytesPerSecond).toBeGreaterThan(0);
    expect(fresh.at(-1).bytesPerSecond).toBeLessThan(compressed.length);
    expect(fresh.at(-1).download).toEqual({ received: compressed.length, total: compressed.length, active: 0 });
    expect((await load()).at(-1)).toEqual({ name: '', loaded: original.length, total: original.length, bytesPerSecond: null,
      download: { received: 0, total: 0, active: 0 } });
  });

  it('deduplicates overlapping requests and reports a missing startup module without disclosing a URL', async () => {
    native.resolveRequest.mockClear();
    const onFailure = vi.fn();
    const read = vi.fn<PreviewReader>(async path => path.endsWith('missing.js') ? { ...part(''), status: 403 } : part('run()'));
    const preview = await preparePluginLocalPreview(url, read, new AbortController().signal, { ...scope, onFailure });
    const token = native.startOnDemand.mock.calls.at(-1)![2];
    native.listener!({ token, id: '1', path: 'app.js' });
    native.listener!({ token, id: '2', path: 'app.js' });
    native.listener!({ token, id: '3', path: 'private/missing.js' });
    await vi.waitFor(() => expect(native.resolveRequest).toHaveBeenCalledTimes(3));
    expect(read).toHaveBeenCalledTimes(2);
    expect(onFailure).toHaveBeenCalledWith('missing.js', false);
    await preview.close();
  });
});
