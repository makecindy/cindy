import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import * as os from 'node:os';
import * as path from 'node:path';
import { normalizeMarkdownImageSrc } from '../../renderer/lib/localPathResolver';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/never-used-here' },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
  },
}));

vi.mock('node:fs/promises', () => ({
  stat: vi.fn(),
  realpath: vi.fn(),
}));

vi.mock('node:fs', () => ({
  createReadStream: vi.fn(() => Readable.from([Buffer.from('FAKE_BYTES')])),
  realpathSync: { native: (p: string) => p },
}));

const fs = await import('node:fs/promises');
const electron = await import('electron');
const { registerLocalFileProtocolHandler } = await import('../localFileProtocol');

function getHandler(): (req: Request) => Promise<Response> {
  const handle = electron.protocol.handle as unknown as ReturnType<typeof vi.fn>;
  registerLocalFileProtocolHandler();
  const lastCall = handle.mock.calls[handle.mock.calls.length - 1];
  return lastCall[1] as (req: Request) => Promise<Response>;
}

const ABS_DIR = process.platform === 'win32' ? 'C:\\tmp\\' : '/tmp/';
function urlFor(filename: string): string {
  return `xdt-file://local/?path=${encodeURIComponent(ABS_DIR + filename)}`;
}

const realpathMock = fs.realpath as unknown as ReturnType<typeof vi.fn>;
const statMock = fs.stat as unknown as ReturnType<typeof vi.fn>;

describe('localFileProtocol — sensitive-directory confinement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    statMock.mockResolvedValue({ isFile: () => true, size: 10 });
  });

  it.each(['file:////nas/share/a.png', 'file:///\\nas/share/a.png'])(
    'rejects rendered Windows shared image %s before any filesystem access', async (src) => {
      const url = normalizeMarkdownImageSrc(src, 'C:\\proj', true);
      const res = await getHandler()(new Request(url!));
      expect(res.status).toBe(403);
      expect(realpathMock).not.toHaveBeenCalled();
      expect(statMock).not.toHaveBeenCalled();
    },
  );

  it('rejects a symlink that resolves into ~/.ssh with 403', async () => {
    const sshTarget = path.join(os.homedir(), '.ssh', 'id_rsa.png');
    realpathMock.mockResolvedValue(sshTarget);
    const handler = getHandler();
    const res = await handler(new Request(urlFor('innocent.png')));
    expect(res.status).toBe(403);
  });

  it('rejects a target that resolves into a system dir (/etc) with 403', async () => {
    const sysTarget =
      process.platform === 'win32'
        ? 'C:\\Windows\\System32\\evil.png'
        : '/etc/evil.png';
    realpathMock.mockResolvedValue(sysTarget);
    const handler = getHandler();
    const res = await handler(new Request(urlFor('innocent.png')));
    expect(res.status).toBe(403);
  });

  it('rejects a sensitive lexical path whose realpath points elsewhere with 403', async () => {
    const sshRequested = path.join(os.homedir(), '.ssh', 'id_rsa.png');
    const retargeted =
      process.platform === 'win32' ? 'C:\\secrets\\id_rsa.png' : '/mnt/secrets/id_rsa.png';
    realpathMock.mockResolvedValue(retargeted);
    const handler = getHandler();
    const res = await handler(
      new Request(`xdt-file://local/?path=${encodeURIComponent(sshRequested)}`),
    );
    expect(res.status).toBe(403);
  });

  it('denies a sensitive lexical path BEFORE realpath (realpath never called)', async () => {
    const sshRequested = path.join(os.homedir(), '.ssh', 'id_rsa.png');
    realpathMock.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EPERM' }));
    const handler = getHandler();
    const res = await handler(
      new Request(`xdt-file://local/?path=${encodeURIComponent(sshRequested)}`),
    );
    expect(res.status).toBe(403);
    expect(realpathMock).not.toHaveBeenCalled();
  });

  it('maps realpath EPERM on a non-sensitive path to 403 (Windows permission denial)', async () => {
    realpathMock.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EPERM' }));
    const handler = getHandler();
    const res = await handler(new Request(urlFor('locked.png')));
    expect(res.status).toBe(403);
  });

  it('returns 404 when the target is missing / broken symlink (ENOENT)', async () => {
    realpathMock.mockRejectedValue(Object.assign(new Error('nope'), { code: 'ENOENT' }));
    const handler = getHandler();
    const res = await handler(new Request(urlFor('gone.png')));
    expect(res.status).toBe(404);
  });

  it('maps realpath ELOOP (symlink loop) to 404, not 500', async () => {
    realpathMock.mockRejectedValue(Object.assign(new Error('loop'), { code: 'ELOOP' }));
    const handler = getHandler();
    const res = await handler(new Request(urlFor('loop.png')));
    expect(res.status).toBe(404);
  });

  it('serves an innocuous target (outside every sensitive dir) as 200', async () => {
    realpathMock.mockImplementation(async (p: string) => p);
    const handler = getHandler();
    const res = await handler(new Request(urlFor('ok.png')));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
  });

  it('falls back to percent-decoded path on ENOENT for bare Markdown paths like Application%20Support', async () => {
    const encoded = path.join(ABS_DIR, 'Application%20Support', 'preview.png');
    const decoded = path.join(ABS_DIR, 'Application Support', 'preview.png');
    realpathMock.mockImplementation(async (p: string) => {
      if (p === encoded) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      if (p === decoded) return decoded;
      throw Object.assign(new Error('unexpected'), { code: 'ENOENT' });
    });
    const url = normalizeMarkdownImageSrc(encoded.split(path.sep).join('/'), ABS_DIR, true);
    const res = await getHandler()(new Request(url!));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(realpathMock).toHaveBeenNthCalledWith(1, encoded);
    expect(realpathMock).toHaveBeenNthCalledWith(2, decoded);
  });

  it('prefers an existing literal %20 filename over its decoded counterpart', async () => {
    const literal = path.join(ABS_DIR, 'report%20final.png');
    realpathMock.mockImplementation(async (p: string) => p);
    const res = await getHandler()(
      new Request(`xdt-file://local/?path=${encodeURIComponent(literal)}`),
    );
    expect(res.status).toBe(200);
    expect(realpathMock).toHaveBeenCalledExactlyOnceWith(literal);
  });

  it('blocks a sensitive path revealed by percent-decoding BEFORE calling realpath on it', async () => {
    const encodedSsh = path.join(os.homedir(), '%2essh', 'id_rsa.png');
    const decodedSsh = path.join(os.homedir(), '.ssh', 'id_rsa.png');
    realpathMock.mockImplementation(async (p: string) => {
      if (p === encodedSsh) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return p;
    });
    const res = await getHandler()(
      new Request(`xdt-file://local/?path=${encodeURIComponent(encodedSsh)}`),
    );
    expect(res.status).toBe(403);
    expect(realpathMock).toHaveBeenCalledExactlyOnceWith(encodedSsh);
    expect(realpathMock).not.toHaveBeenCalledWith(decodedSsh);
  });

  it('does not fall back on percent-encoded traversal segments', async () => {
    const traversal = path.join(ABS_DIR, 'safe', '%2e%2e', 'etc', 'evil.png');
    realpathMock.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const res = await getHandler()(
      new Request(`xdt-file://local/?path=${encodeURIComponent(traversal)}`),
    );
    expect(res.status).toBe(404);
    expect(realpathMock).toHaveBeenCalledExactlyOnceWith(traversal);
  });
});
