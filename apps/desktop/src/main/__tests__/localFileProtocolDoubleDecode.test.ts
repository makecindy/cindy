import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/never-used-here' },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
  },
}));

vi.mock('node:fs/promises', () => ({
  stat: vi.fn(),
  realpath: vi.fn(async (p: string) => p),
}));

vi.mock('node:fs', () => ({
  createReadStream: vi.fn(() => Readable.from([Buffer.from('FAKE_PNG')])),
  realpathSync: { native: (p: string) => p },
}));

const fs = await import('node:fs/promises');
const electron = await import('electron');
const { registerLocalFileProtocolHandler } = await import(
  '../localFileProtocol'
);

function getHandler(): (req: Request) => Promise<Response> {
  const handle = electron.protocol.handle as unknown as ReturnType<typeof vi.fn>;
  registerLocalFileProtocolHandler();
  const lastCall = handle.mock.calls[handle.mock.calls.length - 1];
  return lastCall[1] as (req: Request) => Promise<Response>;
}

function makeRequest(url: string): Request {
  return new Request(url);
}

const ABS_DIR = process.platform === 'win32' ? 'C:\\tmp\\' : '/tmp/';
function urlFor(filename: string): string {
  return `xdt-file://local/?path=${encodeURIComponent(ABS_DIR + filename)}`;
}

describe('localFileProtocol — no double-decode regression', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('serves filename containing a literal % as 200 (not 500)', async () => {
    (fs.stat as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      isFile: () => true,
      size: 8,
    });
    const handler = getHandler();
    const res = await handler(makeRequest(urlFor('100% done.png')));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
  });

  it('still serves a vanilla path (sanity baseline)', async () => {
    (fs.stat as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      isFile: () => true,
      size: 8,
    });
    const handler = getHandler();
    const res = await handler(makeRequest(urlFor('img.png')));
    expect(res.status).toBe(200);
  });

  it('ignores a cache-busting revision query and serves the original path', async () => {
    (fs.stat as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      isFile: () => true,
      size: 8,
    });
    const handler = getHandler();
    const res = await handler(makeRequest(`${urlFor('img.png')}&v=12%3A34.5`));

    expect(res.status).toBe(200);
    expect(fs.realpath).toHaveBeenCalledWith(`${ABS_DIR}img.png`);
  });
});
