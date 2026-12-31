import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/never-used-here' },
  protocol: { handle: vi.fn() },
}));

const loadVideoCover = vi.hoisted(() => vi.fn());
vi.mock('../cindy-media/videoCover.desktop', () => ({ loadVideoCover }));

const electron = await import('electron');
const { registerLocalFileProtocolHandler } = await import('../localFileProtocol');
const { svgPreviewUrl } = await import('../../shared/svgPreviewUrl');
const { videoCoverUrl } = await import('../../shared/videoCoverUrl');

describe('localFileProtocol SVG preview', () => {
  let dir: string;
  const fromFile = vi.fn(async () => new Response('png', { headers: { 'Content-Type': 'image/png' } }));
  const urlOf = (absPath: string) => `xdt-file://local/?path=${encodeURIComponent(absPath)}`;
  const open = (url: string) => {
    registerLocalFileProtocolHandler({ fromFile, fromDownload: vi.fn() });
    return vi.mocked(electron.protocol.handle).mock.lastCall![1](new Request(url) as never) as Promise<Response>;
  };

  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-svg-')));
    fs.writeFileSync(path.join(dir, 'logo 1.svg'), '<svg/>');
    fs.writeFileSync(path.join(dir, 'photo.png'), 'photo');
    fs.writeFileSync(path.join(dir, 'clip.mp4'), 'video');
  });
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  beforeEach(() => { fromFile.mockClear(); });

  it('answers a preview request with the rendered picture of the current file', async () => {
    const file = path.join(dir, 'logo 1.svg');
    const { mtimeMs, size } = fs.statSync(file);
    const response = await open(svgPreviewUrl(urlOf(file)));
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(fromFile).toHaveBeenCalledExactlyOnceWith(file, `${mtimeMs}:${size}`);
  });

  it('keeps serving the original without the preview mark, and other pictures with it', async () => {
    const svg = await open(urlOf(path.join(dir, 'logo 1.svg')));
    expect([svg.headers.get('content-type'), await svg.text()]).toEqual(['image/svg+xml', '<svg/>']);
    const png = await open(svgPreviewUrl(urlOf(path.join(dir, 'photo.png'))));
    expect([png.headers.get('content-type'), await png.text()]).toEqual(['image/png', 'photo']);
    expect(fromFile).not.toHaveBeenCalled();
  });

  it('answers a cover request with a picture of the video and other requests with the video', async () => {
    const file = path.join(dir, 'clip.mp4');
    loadVideoCover.mockResolvedValueOnce(Buffer.from('jpeg')).mockResolvedValueOnce(null);
    const cover = await open(videoCoverUrl(urlOf(file)));
    expect([cover.headers.get('content-type'), await cover.text()]).toEqual(['image/jpeg', 'jpeg']);
    expect((await open(videoCoverUrl(urlOf(file)))).status).toBe(422);
    expect(loadVideoCover.mock.calls).toEqual([[file], [file]]);
    expect(await (await open(urlOf(file))).text()).toBe('video');
    expect((await open(videoCoverUrl(urlOf(path.join(os.homedir(), '.ssh', 'key.mp4'))))).status).toBeGreaterThanOrEqual(400);
    expect(loadVideoCover).toHaveBeenCalledTimes(2);
  });

  it('does not render files outside the allowed locations or missing ones', async () => {
    expect((await open(svgPreviewUrl(urlOf(path.join(os.homedir(), '.ssh', 'key.svg'))))).status).toBeGreaterThanOrEqual(400);
    expect((await open(svgPreviewUrl(urlOf(path.join(dir, 'gone.svg'))))).status).toBe(404);
    expect(fromFile).not.toHaveBeenCalled();
  });
});
