import fs from 'node:fs';
import fsp, { type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { markMediaReload } from '../../shared/mediaReload';

const h = vi.hoisted(() => ({ dir: '', handle: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => h.dir },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: h.handle,
  },
}));

const { parseRangeHeader, registerVideoProtocolHandler } = await import('../videoProtocol');
const { resolveSafe } = await import('../videoCacheStore');

describe('local video playback', () => {
  const url = 'xdt-video://lizi-art-media-videos/clip.mp4';
  let filePath: string;
  let handler: (request: Request) => Promise<Response>;
  let files: FileHandle[];
  let streams: fs.ReadStream[];

  beforeEach(() => {
    h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-range-'));
    filePath = resolveSafe(url).absPath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '0123456789');
    files = [];
    streams = [];
    const open = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
      const file = await open(...args);
      files.push(file);
      const create = file.createReadStream.bind(file);
      vi.spyOn(file, 'createReadStream').mockImplementation(options => {
        const stream = create(options);
        streams.push(stream);
        return stream;
      });
      return file;
    });
    h.handle.mockClear();
    registerVideoProtocolHandler();
    handler = h.handle.mock.calls[0][1];
  });

  afterEach(async () => {
    for (const stream of streams) stream.destroy();
    for (const file of files) await file.close();
    vi.restoreAllMocks();
    fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it('reads only the requested bytes of a large video', async () => {
    fs.truncateSync(filePath, 16 * 1024 * 1024);
    const read = vi.spyOn(fsp, 'readFile');
    const response = await handler(new Request(url, { headers: { Range: 'bytes=3-6' } }));
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 3-6/16777216');
    expect(await response.text()).toBe('3456');
    expect(read.mock.calls.some(([file]) => file === filePath)).toBe(false);
    expect(streams[0].bytesRead).toBe(4);
    await vi.waitFor(() => expect(files[0].fd).toBe(-1));
  });

  it('reads a video again when the address carries a reload mark', async () => {
    const response = await handler(new Request(markMediaReload(url)));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('0123456789');
    expect((await handler(new Request(`${url}#other`))).status).toBe(403);
  });

  it.each([
    [null, 200, '0123456789', null],
    ['bytes=8-99', 206, '89', 'bytes 8-9/10'],
    ['bytes=-3', 206, '789', 'bytes 7-9/10'],
    ['bytes=10-', 416, '', 'bytes */10'],
    ['not a range', 200, '0123456789', null],
  ] as const)('serves %s with the original MIME and cache policy', async (range, status, body, contentRange) => {
    const response = await handler(new Request(url, { headers: range ? { Range: range } : {} }));
    expect(response.status).toBe(status);
    expect(response.headers.get('Content-Type')).toBe('video/mp4');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(response.headers.get('Content-Range')).toBe(contentRange);
    if (status !== 416) expect(response.headers.get('Content-Length')).toBe(String(body.length));
    expect(await response.text()).toBe(body);
    if (status === 416) expect(streams).toHaveLength(0);
    expect(files.length).toBe(1);
    await vi.waitFor(() => expect(files[0].fd).toBe(-1));
  });

  it.each([null, 'bytes=3-6', 'bytes=100-'])('answers a HEAD probe without starting a file stream (%s)', async range => {
    const response = await handler(new Request(url, {
      method: 'HEAD',
      headers: range ? { Range: range } : {},
    }));
    expect(streams).toHaveLength(0);
    expect(files[0].fd).toBe(-1);
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get('Content-Type')).toBe('video/mp4');
    expect(response.headers.get('Content-Length')).toBe('10');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(response.headers.has('Content-Range')).toBe(false);
  });

  it('stops reading on cancellation of an open-ended seek', async () => {
    fs.truncateSync(filePath, 16 * 1024 * 1024);
    const controller = new AbortController();
    const response = await handler(new Request(url, { signal: controller.signal, headers: { Range: 'bytes=2-' } }));
    expect(response.status).toBe(206);
    controller.abort();
    await expect(response.arrayBuffer().then(bytes => bytes.byteLength)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(files[0].fd).toBe(-1));
    expect(streams[0].bytesRead).toBeLessThan(16 * 1024 * 1024 - 2);
  });

  it('closes an empty video without starting a stream and keeps missing files at 404', async () => {
    fs.truncateSync(filePath, 0);
    const response = await handler(new Request(url));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Length')).toBe('0');
    expect(await response.text()).toBe('');
    expect(files[0].fd).toBe(-1);
    expect(streams).toHaveLength(0);
    const missing = await handler(new Request(url.replace('clip.mp4', 'missing.mp4')));
    expect(missing.status).toBe(404);
  });
});

describe('parseRangeHeader', () => {
  it('returns null when header is absent', () => {
    expect(parseRangeHeader(null, 1000)).toBeNull();
  });

  it('parses bytes=0- (chromium <video> initial fetch) → full file', () => {
    expect(parseRangeHeader('bytes=0-', 1000)).toEqual({ start: 0, end: 999 });
  });

  it('parses an explicit closed range', () => {
    expect(parseRangeHeader('bytes=100-199', 1000)).toEqual({
      start: 100,
      end: 199,
    });
  });

  it('parses a suffix range (last N bytes)', () => {
    expect(parseRangeHeader('bytes=-256', 1000)).toEqual({
      start: 744,
      end: 999,
    });
  });

  it('rejects out-of-range end', () => {
    expect(parseRangeHeader('bytes=0-9999', 1000)).toBeNull();
  });

  it('rejects start > end', () => {
    expect(parseRangeHeader('bytes=500-100', 1000)).toBeNull();
  });

  it('rejects malformed header', () => {
    expect(parseRangeHeader('blocks=0-100', 1000)).toBeNull();
    expect(parseRangeHeader('bytes=abc', 1000)).toBeNull();
    expect(parseRangeHeader('', 1000)).toBeNull();
  });

  it('handles whitespace around the value', () => {
    expect(parseRangeHeader('  bytes=0-9  ', 1000)).toEqual({
      start: 0,
      end: 9,
    });
  });
});
