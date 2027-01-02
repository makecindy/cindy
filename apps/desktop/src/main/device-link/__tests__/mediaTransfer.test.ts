import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { PassThrough, Readable, addAbortSignal } from 'node:stream';

const netFetchMock = vi.hoisted(() => vi.fn());
const undiciFetchMock = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ net: { fetch: netFetchMock } }));
vi.mock('../agentNetDeviceDirectory.js', () => ({ readCurrentDeviceDirectory: vi.fn() }));
vi.mock('../agentNetRuntime.js', () => ({
  agentNetClientForRelay: () => { throw new Error('unexpected device-management runtime'); },
  useDeviceLinkDeviceList: () => {},
}));
const ownerScopeState = vi.hoisted(() => ({ owner: 'test-owner' }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => ownerScopeState.owner,
  isAppSessionBoundaryPending: () => { throw new Error('unexpected device-management boundary read'); },
}));
vi.mock('../selfHostedRelayConfig.js', () => ({
  readRelaySecrets: () => { throw new Error('unexpected device-management secret read'); },
}));
vi.stubGlobal('fetch', undiciFetchMock);

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../../serverApiClient.desktop.js', () => ({
  serverApiFetch: apiFetch,
  ServerApiError: class extends Error {},
}));

vi.mock('../../appCapabilities.js', () => ({
  requireAppCapability: vi.fn(),
}));

vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: () => 'http://relay.test:3335',
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const statMock = vi.hoisted(() => vi.fn());
const readFileMock = vi.hoisted(() => vi.fn());
const createReadStreamMock = vi.hoisted(() => vi.fn());
const createWriteStreamMock = vi.hoisted(() => vi.fn());
const renameMock = vi.hoisted(() => vi.fn());
const rmMock = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', () => ({
  stat: statMock,
  readFile: readFileMock,
  rename: renameMock,
  rm: rmMock,
}));
vi.mock('node:fs', () => ({
  createReadStream: createReadStreamMock,
  createWriteStream: createWriteStreamMock,
}));

import {
  uploadLocalFile,
  uploadBuffer,
  downloadToFile,
  downloadToBuffer,
  openMediaStream,
  removeRemote,
  __testing,
} from '../mediaTransfer.desktop.js';
import {
  clearDesktopAgentNetMediaRoutes,
  resetDesktopAgentNetMediaRoutes,
} from '../agentNetMediaRouteStore.js';
import { setSelfHostedRelaySource } from '../selfHostedRelayRouting.js';
import { installAgentNetMediaBackend, type AgentNetMediaBackend } from '../agentNetMediaRouting.js';

const PUT_PATH = '/api/device-link/media/presign-put';
const GET_PATH = '/api/device-link/media/presign-get';
const DEL_PATH = '/api/device-link/media';
const KEY = 'cindy/device-link/user-aaa/uuid.png';

function wirePresign() {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === PUT_PATH) return { putUrl: 'https://oss.example/put', key: KEY, expiresAt: 'x' };
    if (path === GET_PATH) return { getUrl: 'https://oss.example/get', expiresAt: 'x' };
    if (path === DEL_PATH) return { deleted: true };
    throw new Error(`unexpected path ${path}`);
  });
}

function okPut() {
  undiciFetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
}

beforeEach(() => {
  vi.clearAllMocks();
  ownerScopeState.owner = 'test-owner';
  clearDesktopAgentNetMediaRoutes();
  __testing.electronNetPreferredHosts.clear();
  wirePresign();
  renameMock.mockResolvedValue(undefined);
  rmMock.mockResolvedValue(undefined);
  createWriteStreamMock.mockImplementation(() => new PassThrough());
});
afterEach(() => installAgentNetMediaBackend(null));

it('uploads through the encrypted backend and never requests a legacy object URL', async () => {
  const backend: AgentNetMediaBackend = { guard: () => () => {}, available: () => true, cacheScope: () => 'test',
    async upload(size, contentType, read) {
      expect(Buffer.from(await read(0, size))).toEqual(Buffer.from('private-attachment'));
      return { key: 'agent-net-v3/encrypted-reference', size, contentType, sha256: 'verified-hash' };
    }, open: async () => new Response('private-attachment', { headers: { 'content-type': 'image/png' } }), remove: async () => {} };
  installAgentNetMediaBackend(backend);
  const uploaded = await uploadBuffer(Buffer.from('private-attachment'), { ext: 'png' });
  expect(uploaded.key).toBe('agent-net-v3/encrypted-reference');
  expect((await downloadToBuffer(uploaded.key)).bytes.toString()).toBe('private-attachment');
  expect(apiFetch).not.toHaveBeenCalled(); expect(netFetchMock).not.toHaveBeenCalled(); expect(undiciFetchMock).not.toHaveBeenCalled();
});
it('rejects legacy media before fetching a presign when encrypted-only is required', async () => {
  installAgentNetMediaBackend({ guard: () => () => {}, available: () => false, cacheScope: () => '',
    assertLegacyAllowed() { throw new Error('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED'); },
    upload: async () => null, open: async () => new Response(), remove: async () => {} });
  await expect(uploadBuffer(Buffer.from('private-attachment'), { ext: 'png' })).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
  await expect(downloadToBuffer(KEY)).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
  expect(apiFetch).not.toHaveBeenCalled(); expect(netFetchMock).not.toHaveBeenCalled(); expect(undiciFetchMock).not.toHaveBeenCalled();
});

describe('走自建中转时的对象路由', () => {
  const relay = {
    baseUrl: 'http://192.168.1.20:47820', credential: 'relay-credential', role: 'member' as const,
    relayId: 'r', name: 'Home', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43),
  };
  const lastBaseUrl = () => {
    const baseUrl = apiFetch.mock.calls.at(-1)?.[1]?.baseUrl;
    return typeof baseUrl === 'function' ? baseUrl() : baseUrl;
  };
  beforeEach(() => {
    setSelfHostedRelaySource(() => relay);
    netFetchMock.mockResolvedValue(new Response(new Uint8Array([1]), { status: 200 }));
  });
  afterEach(() => setSelfHostedRelaySource(null));

  it('共享任务附件向官方换地址', async () => {
    await downloadToBuffer('cindy/device-link/shared-task/task-a/member/file.png');
    expect(lastBaseUrl()).toBe('http://relay.test:3335');
  });

  it('普通对象跟随当前中转', async () => {
    await downloadToBuffer('cindy/device-link/account/file.png');
    expect(lastBaseUrl()).toBe(relay.baseUrl);
  });
});

describe('uploadLocalFile — 小文件整体 PUT', () => {
  beforeEach(() => {
    statMock.mockResolvedValue({ isFile: () => true, size: 100 });
    readFileMock.mockResolvedValue(Buffer.alloc(100, 7));
    okPut();
  });

  it('presign-put 带 size/ext/contentType + relay baseUrl,PUT body 为 ArrayBuffer + Content-Length + acl:private', async () => {
    const r = await uploadLocalFile('/tmp/a.png');
    expect(apiFetch).toHaveBeenCalledWith(
      PUT_PATH,
      expect.objectContaining({
        method: 'POST',
        body: { size: 100, ext: 'png', contentType: 'image/png' },
        baseUrl: expect.any(Function),
      }),
    );
    const relayBaseUrl = apiFetch.mock.calls[0]?.[1]?.baseUrl;
    expect(typeof relayBaseUrl === 'function' ? relayBaseUrl() : relayBaseUrl).toBe(
      'http://relay.test:3335',
    );
    const [url, init] = undiciFetchMock.mock.calls[0];
    expect(url).toBe('https://oss.example/put');
    expect(init.method).toBe('PUT');
    expect(init.body).toBeInstanceOf(ArrayBuffer);
    expect(init.duplex).toBeUndefined();
    expect(init.headers['Content-Length']).toBeUndefined();
    expect(init.headers['Content-Type']).toBe('image/png');
    expect(init.headers['x-oss-object-acl']).toBe('private');
    expect(r).toEqual({
      key: KEY,
      size: 100,
      contentType: 'image/png',
      sha256: createHash('sha256').update(Buffer.alloc(100, 7)).digest('hex'),
    });
  });

  it('PUT 成功后取消响应体,及时归还底层连接', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    undiciFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      body: { cancel },
      text: async () => '',
    });

    await uploadLocalFile('/tmp/a.png');

    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('contentType 可显式覆盖', async () => {
    await uploadLocalFile('/tmp/a.bin', { contentType: 'application/x-custom' });
    expect(apiFetch).toHaveBeenCalledWith(
      PUT_PATH,
      expect.objectContaining({
        body: expect.objectContaining({ contentType: 'application/x-custom' }),
      }),
    );
  });

  it('OSS PUT 非 2xx → 抛错,且不换传输栈重试(应用层拒绝,换栈没用)', async () => {
    undiciFetchMock.mockResolvedValue({ ok: false, status: 403, text: async () => '<Error/>' });
    await expect(uploadLocalFile('/tmp/a.png')).rejects.toThrow(/OSS PUT 失败 \(403\)/);
    expect(netFetchMock).not.toHaveBeenCalled();
  });

  it.each(['stat', 'presign', 'read', 'put'])('stops a stale attachment after %s and cleans any staged object', async stage => {
    let current = true;
    const assertCurrent = () => { if (!current) throw new Error('stale attachment'); };
    if (stage === 'stat') statMock.mockImplementationOnce(async () => { current = false; return { isFile: () => true, size: 100 }; });
    if (stage === 'presign') apiFetch.mockImplementationOnce(async () => { current = false; return { putUrl: 'https://oss.example/put', key: KEY }; });
    if (stage === 'read') readFileMock.mockImplementationOnce(async () => { current = false; return Buffer.alloc(100); });
    if (stage === 'put') undiciFetchMock.mockImplementationOnce(async () => { current = false; return { ok: true, status: 200 }; });
    await expect(uploadLocalFile('/tmp/a.png', { assertCurrent })).rejects.toThrow('stale attachment');
    expect(apiFetch.mock.calls.map(([path]) => path)).toEqual(stage === 'stat' ? [] : [PUT_PATH, DEL_PATH]);
    expect(undiciFetchMock).toHaveBeenCalledTimes(stage === 'put' ? 1 : 0);
    expect(netFetchMock).not.toHaveBeenCalled();
  });

  it('取消上传 → 立刻中止 PUT,不换传输栈重试,并删除已签发的对象', async () => {
    const abort = new AbortController();
    undiciFetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
          abort.abort();
        }),
    );
    await expect(uploadLocalFile('/tmp/a.png', { signal: abort.signal })).rejects.toThrow(
      'UPLOAD_CANCELLED',
    );
    expect(undiciFetchMock).toHaveBeenCalledTimes(1);
    expect(netFetchMock).not.toHaveBeenCalled();
    expect(apiFetch.mock.calls.map(([path]) => path)).toEqual([PUT_PATH, DEL_PATH]);
    apiFetch.mockClear();
    undiciFetchMock.mockClear();
    await expect(uploadLocalFile('/tmp/a.png', { signal: abort.signal })).rejects.toThrow();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(undiciFetchMock).not.toHaveBeenCalled();
  });

  it('预签名无响应时取消 → 立即中止,不发 PUT;清理删除有期限且取消不等它', async () => {
    const abort = new AbortController();
    apiFetch.mockImplementation((path: string) =>
      path === PUT_PATH ? new Promise(() => {}) : Promise.resolve({ deleted: true }),
    );
    const upload = uploadLocalFile('/tmp/a.png', { signal: abort.signal });
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalled());
    abort.abort();
    await expect(upload).rejects.toThrow('UPLOAD_CANCELLED');
    expect(undiciFetchMock).not.toHaveBeenCalled();
    apiFetch.mockClear();
    apiFetch.mockImplementation((path: string) =>
      path === PUT_PATH
        ? Promise.resolve({ putUrl: 'https://oss.example/put', key: KEY, expiresAt: 'x' })
        : new Promise(() => {}),
    );
    const second = new AbortController();
    undiciFetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
          second.abort();
        }),
    );
    await expect(uploadLocalFile('/tmp/a.png', { signal: second.signal })).rejects.toThrow(
      'UPLOAD_CANCELLED',
    );
    const deleteCall = apiFetch.mock.calls.find(([path]) => path === DEL_PATH);
    expect(deleteCall?.[1]).toMatchObject({ method: 'DELETE', timeoutMs: 15_000 });
  });

  it('路径不是文件 → 抛错', async () => {
    statMock.mockResolvedValue({ isFile: () => false, size: 0 });
    await expect(uploadLocalFile('/tmp/dir')).rejects.toThrow();
  });

  it('超过 2GB 上限 → 抛错,不 presign 不 PUT(客户端真实大小自校)', async () => {
    statMock.mockResolvedValue({ isFile: () => true, size: __testing.MAX_MEDIA_BYTES + 1 });
    await expect(uploadLocalFile('/tmp/huge.mp4')).rejects.toThrow(/超过上限/);
    expect(apiFetch).not.toHaveBeenCalled();
    expect(undiciFetchMock).not.toHaveBeenCalled();
    expect(netFetchMock).not.toHaveBeenCalled();
  });
});

describe('uploadLocalFile — bounded snapshots', () => {
  it.each(['buffer', 'bounded-stream', 'large-stream'] as const)(
    'returns a safe access error for a pathless %s source denial', async mode => {
      const size = mode === 'large-stream' ? __testing.STREAM_THRESHOLD + 1 : 100;
      statMock.mockResolvedValue({ isFile: () => true, size });
      const denial = Object.assign(new Error('read denied'), {
        code: 'EACCES', syscall: mode === 'buffer' ? 'fstat' : 'read',
      });
      if (mode === 'buffer') readFileMock.mockRejectedValueOnce(denial);
      createReadStreamMock.mockImplementation(() => new Readable({
        read() { this.destroy(denial); },
      }));
      undiciFetchMock.mockImplementation(drainingPut);
      const failure = await uploadLocalFile('/private/source.xlsx',
        mode === 'bounded-stream' ? { maxBytes: size } : undefined).catch(error => error);
      expect(failure).toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' });
      expect(String(failure)).not.toContain('/private/');
      expect(failure).not.toHaveProperty('path');
      expect(failure).not.toHaveProperty('cause');
      expect(netFetchMock).not.toHaveBeenCalled();
      if (mode !== 'large-stream') expect(undiciFetchMock).not.toHaveBeenCalled();
      expect(apiFetch).toHaveBeenCalledWith(
        DEL_PATH, expect.objectContaining({ method: 'DELETE', body: { key: KEY } }),
      );
    },
  );

  it.each(['network', 'other-source'] as const)(
    'does not label %s permission errors as attachment access denial', async kind => {
      statMock.mockResolvedValue({ isFile: () => true, size: 100 });
      const denial = Object.assign(new Error('permission failure'), kind === 'network'
        ? { code: 'EACCES', syscall: 'connect' }
        : { code: 'EPERM', syscall: 'read', path: '/other/source' });
      readFileMock.mockResolvedValue(Buffer.alloc(100));
      if (kind === 'other-source') readFileMock.mockRejectedValueOnce(denial);
      undiciFetchMock.mockRejectedValue(denial);
      netFetchMock.mockRejectedValue(denial);
      const failure = await uploadLocalFile('/private/source.xlsx').catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.code).not.toBe('DEVICE_LINK_MEDIA_ACCESS_DENIED');
      if (kind === 'other-source') expect(failure).toBe(denial);
    },
  );

  it.each([NaN, Infinity, -1, 1.5, 99])(
    'rejects invalid or exceeded budget %s before presign',
    async (maxBytes) => {
      statMock.mockResolvedValue({ isFile: () => true, size: 100 });
      await expect(uploadLocalFile('/tmp/a.bin', { maxBytes })).rejects.toThrow();
      expect(apiFetch).not.toHaveBeenCalled();
    },
  );

  it.each([0, 100])(
    'uploads bounded small files of %s bytes without an unbounded read',
    async (size) => {
      statMock.mockResolvedValue({ isFile: () => true, size });
      createReadStreamMock.mockImplementation(() =>
        Readable.from(size ? [Buffer.alloc(size)] : []),
      );
      okPut();
      await expect(uploadLocalFile('/tmp/a.bin', { maxBytes: size })).resolves.toMatchObject({
        size,
      });
      expect(createReadStreamMock).toHaveBeenCalledWith('/tmp/a.bin', { end: size });
      expect(readFileMock).not.toHaveBeenCalled();
    },
  );

  it('rejects small-file growth before PUT and removes the presigned object', async () => {
    statMock.mockResolvedValue({ isFile: () => true, size: 100 });
    createReadStreamMock.mockImplementation(() => Readable.from([Buffer.alloc(101)]));
    await expect(uploadLocalFile('/tmp/a.bin', { maxBytes: 100 })).rejects.toThrow(
      'REMOTE_FILE_TOO_LARGE',
    );
    expect(undiciFetchMock).not.toHaveBeenCalled();
    expect(readFileMock).not.toHaveBeenCalled();
    expect(apiFetch).toHaveBeenCalledWith(DEL_PATH, expect.objectContaining({ method: 'DELETE' }));
  });

  it('rejects streaming growth before forwarding excess bytes without retrying the source failure', async () => {
    const size = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size });
    createReadStreamMock.mockImplementation(() =>
      Readable.from([Buffer.alloc(size), Buffer.alloc(1)]),
    );
    let received = 0;
    undiciFetchMock.mockImplementation(async (_url, init) => {
      for await (const chunk of init.body) received += chunk.length;
      return { ok: true, status: 200 };
    });
    await expect(uploadLocalFile('/tmp/a.bin', { maxBytes: size })).rejects.toThrow();
    expect(received).toBeLessThanOrEqual(size);
    expect(createReadStreamMock).toHaveBeenCalledWith('/tmp/a.bin', { end: size });
    expect(netFetchMock).not.toHaveBeenCalled();
    expect(apiFetch).toHaveBeenCalledWith(DEL_PATH, expect.objectContaining({ method: 'DELETE' }));
  });
});

describe('uploadLocalFile — 流式上传失败', () => {
  it.each([
    [200, /文件在上传期间发生变化/],
    [403, /OSS PUT 失败 \(403\)/],
  ] as const)('PUT 提前返回 %i 时，等源文件关闭再报告失败', async (status, reason) => {
    const size = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size });
    const source = new Readable({
      read() {},
      destroy(error, callback) { setImmediate(() => callback(error)); },
    });
    createReadStreamMock.mockReturnValueOnce(source);
    undiciFetchMock.mockResolvedValueOnce(new Response(null, { status }));
    try {
      await expect(uploadLocalFile('/fixture/early-response.bin')).rejects.toThrow(reason);
      expect(source.closed).toBe(true);
      expect(apiFetch).toHaveBeenCalledWith(DEL_PATH, expect.objectContaining({ method: 'DELETE' }));
    } finally {
      source.destroy();
    }
  });
});

describe('uploadLocalFile — 流式上传取消', () => {
  it('取消时等源文件流真正关闭后才返回(Windows 删除暂存目录前文件必须已关闭)', async () => {
    const size = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size });
    const source = new Readable({
      read() {
        this.push(Buffer.alloc(1024, 1));
      },
      destroy(error, callback) {
        setTimeout(() => callback(error), 30);
      },
    });
    createReadStreamMock.mockImplementation(() => source);
    const abort = new AbortController();
    undiciFetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
          abort.abort();
        }),
    );
    const settled = await uploadLocalFile('/tmp/big.mp4', { signal: abort.signal }).then(
      () => ({ error: '', closed: source.closed }),
      (error: Error) => ({ error: error.message, closed: source.closed }),
    );
    expect(settled).toEqual({ error: 'UPLOAD_CANCELLED', closed: true });
  });
});

describe('uploadLocalFile — 小文件预读取消', () => {
  it('预读卡在慢盘时取消 → 立即停止读取,等读流关闭后返回,不发 PUT', async () => {
    statMock.mockResolvedValue({ isFile: () => true, size: 100 });
    let source!: Readable;
    createReadStreamMock.mockImplementation((_path: string, options: { signal?: AbortSignal }) => {
      source = new Readable({
        read() {},
        destroy(error, callback) {
          setTimeout(() => callback(error), 30);
        },
      });
      return options.signal ? addAbortSignal(options.signal, source) : source;
    });
    const abort = new AbortController();
    const upload = uploadLocalFile('/tmp/a.png', { maxBytes: 100, signal: abort.signal });
    await vi.waitFor(() => expect(createReadStreamMock).toHaveBeenCalled());
    abort.abort();
    const settled = await upload.then(
      () => ({ failed: false, closed: source.closed }),
      () => ({ failed: true, closed: source.closed }),
    );
    expect(settled).toEqual({ failed: true, closed: true });
    expect(undiciFetchMock).not.toHaveBeenCalled();
  });
});

describe('uploadLocalFile — 换栈重试后取消', () => {
  it('等所有尝试打开过的源文件流都关闭后才返回', async () => {
    const size = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size });
    const slowSource = (closeMs: number) =>
      new Readable({
        read() {
          this.push(Buffer.alloc(1024, 1));
        },
        destroy(error, callback) {
          setTimeout(() => callback(error), closeMs);
        },
      });
    const sources = [slowSource(60), slowSource(10)];
    const opened: Readable[] = [];
    createReadStreamMock.mockImplementation(() => {
      const source = sources.shift()!;
      opened.push(source);
      return source;
    });
    undiciFetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const abort = new AbortController();
    netFetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
          abort.abort();
        }),
    );
    const settled = await uploadLocalFile('/tmp/big.mp4', { signal: abort.signal }).then(
      () => ({ error: '', closed: opened.map((source) => source.closed) }),
      (error: Error) => ({ error: error.message, closed: opened.map((source) => source.closed) }),
    );
    expect(settled).toEqual({ error: 'UPLOAD_CANCELLED', closed: [true, true] });
  });
});

describe('uploadLocalFile — 大文件流式 PUT', () => {
  it('超阈值 → body 为 ReadableStream + duplex half,不读进内存', async () => {
    const size = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size });
    const chunk = Buffer.alloc(1024 * 1024, 0x62);
    createReadStreamMock.mockImplementation(() =>
      Readable.from(
        (function* chunks() {
          for (let offset = 0; offset < __testing.STREAM_THRESHOLD; offset += chunk.length)
            yield chunk;
          yield Buffer.from([0x21]);
        })(),
      ),
    );
    undiciFetchMock.mockImplementation(drainingPut);
    const result = await uploadLocalFile('/tmp/big.mp4');
    expect(readFileMock).not.toHaveBeenCalled();
    const [, init] = undiciFetchMock.mock.calls[0];
    expect(init.body).toBeInstanceOf(ReadableStream);
    expect(init.duplex).toBe('half');
    expect(init.headers['Content-Type']).toBe('video/mp4');
    expect(result.size).toBe(size);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('putBytesToOss — 传输栈回退', () => {
  const SIGNED_PUT_URL =
    'https://oss-cn-hangzhou.example/bucket/obj.png?OSSAccessKeyId=AK-TEST&Signature=SECRET-SIG';

  function wireSignedPresign() {
    apiFetch.mockImplementation(async (path: string) => {
      if (path === PUT_PATH) return { putUrl: SIGNED_PUT_URL, key: KEY, expiresAt: 'x' };
      if (path === DEL_PATH) return { deleted: true };
      throw new Error(`unexpected path ${path}`);
    });
  }

  beforeEach(() => {
    statMock.mockResolvedValue({ isFile: () => true, size: 100 });
    readFileMock.mockResolvedValue(Buffer.alloc(100, 7));
  });

  it('undici 网络层失败 → 改走 Electron net 重试成功,PUT 契约不变', async () => {
    undiciFetchMock.mockRejectedValue(new TypeError('fetch failed'));
    netFetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });

    const r = await uploadLocalFile('/tmp/a.png');

    expect(r.key).toBe(KEY);
    expect(netFetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = netFetchMock.mock.calls[0];
    expect(url).toBe('https://oss.example/put');
    expect(init.method).toBe('PUT');
    expect(init.headers['x-oss-object-acl']).toBe('private');
    expect(init.body).toBeInstanceOf(ArrayBuffer);
    expect(apiFetch).not.toHaveBeenCalledWith(DEL_PATH, expect.anything());
  });

  it('两跳都失败 → 用户可见串只留可判因的 errno,host / 完整链路 / presign 签名都不外泄', async () => {
    wireSignedPresign();
    const undiciErr = new TypeError('fetch failed');
    undiciErr.cause = Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:443'), {
      code: 'ETIMEDOUT',
    });
    undiciFetchMock.mockRejectedValue(undiciErr);
    netFetchMock.mockRejectedValue(new TypeError('net::ERR_PROXY_CONNECTION_FAILED'));

    const message = await uploadLocalFile('/tmp/a.png').catch((err: Error) => err.message);

    expect(message).toContain('ETIMEDOUT');
    expect(message).toContain('net::ERR_PROXY_CONNECTION_FAILED');
    expect(message).not.toContain('oss-cn-hangzhou.example');
    expect(message).not.toContain('10.0.0.1');
    expect(message).not.toContain('SECRET-SIG');
    expect(message).not.toContain('AK-TEST');
  });

  it('happy-eyeballs 的 AggregateError → 可见串仍给出地址族的真实 errno', async () => {
    const undiciErr = new TypeError('fetch failed');
    undiciErr.cause = new AggregateError([
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect ETIMEDOUT [::1]:443'), { code: 'ETIMEDOUT' }),
    ]);
    undiciFetchMock.mockRejectedValue(undiciErr);
    netFetchMock.mockRejectedValue(new TypeError('net::ERR_PROXY_CONNECTION_FAILED'));

    const message = await uploadLocalFile('/tmp/a.png').catch((err: Error) => err.message);

    expect(message).toContain('ECONNREFUSED');
    expect(message).not.toContain('NETWORK_ERROR');
    expect(message).not.toContain('10.0.0.1');
  });

  it('换栈成功后按 host 记住,下一次直接走 Electron net,不再白等 undici 超时', async () => {
    undiciFetchMock.mockRejectedValue(new TypeError('fetch failed'));
    netFetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });

    await uploadLocalFile('/tmp/a.png');
    expect(undiciFetchMock).toHaveBeenCalledTimes(1);

    await uploadLocalFile('/tmp/b.png');
    expect(undiciFetchMock).toHaveBeenCalledTimes(1);
    expect(netFetchMock).toHaveBeenCalledTimes(2);
  });

  it('命中记忆的成功不续期,TTL 到点仍会重新探测 undici', async () => {
    undiciFetchMock.mockRejectedValue(new TypeError('fetch failed'));
    netFetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    await uploadLocalFile('/tmp/a.png');
    const firstStamp = __testing.electronNetPreferredHosts.get('oss.example');
    expect(firstStamp).toBeTypeOf('number');

    await uploadLocalFile('/tmp/b.png');
    await uploadLocalFile('/tmp/c.png');

    expect(__testing.electronNetPreferredHosts.get('oss.example')).toBe(firstStamp);
  });

  it('记忆命中的 Electron 跳被 HTTP 拒绝 → 仍回落 undici,并清掉这条记忆', async () => {
    __testing.electronNetPreferredHosts.set('oss.example', Date.now());
    netFetchMock.mockResolvedValue({ ok: false, status: 403, text: async () => '<Error/>' });
    undiciFetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });

    const r = await uploadLocalFile('/tmp/a.png');

    expect(r.key).toBe(KEY);
    expect(netFetchMock).toHaveBeenCalledTimes(1);
    expect(undiciFetchMock).toHaveBeenCalledTimes(1);
    expect(__testing.electronNetPreferredHosts.has('oss.example')).toBe(false);
  });

  it('记忆命中跳被拒 + 默认栈网络失败 → 可见串只留 errno,不混入中间态的 HTTP 码', async () => {
    __testing.electronNetPreferredHosts.set('oss.example', Date.now());
    netFetchMock.mockResolvedValue({ ok: false, status: 403, text: async () => '' });
    const undiciErr = new TypeError('fetch failed');
    undiciErr.cause = Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:443'), {
      code: 'ETIMEDOUT',
    });
    undiciFetchMock.mockRejectedValue(undiciErr);

    const message = await uploadLocalFile('/tmp/a.png').catch((err: Error) => err.message);

    expect(message).toContain('ETIMEDOUT');
    expect(message).not.toContain('403');
    expect(message).not.toContain('HTTP_');
  });

  it('两跳都被 HTTP 拒绝 → 抛默认栈的状态码结论', async () => {
    __testing.electronNetPreferredHosts.set('oss.example', Date.now());
    netFetchMock.mockResolvedValue({ ok: false, status: 403, text: async () => '' });
    undiciFetchMock.mockResolvedValue({ ok: false, status: 403, text: async () => '' });

    await expect(uploadLocalFile('/tmp/a.png')).rejects.toThrow(/OSS PUT 失败 \(403\)/);
    expect(apiFetch).toHaveBeenCalledWith(
      DEL_PATH,
      expect.objectContaining({ method: 'DELETE', body: { key: KEY } }),
    );
  });

  it.each([
    { name: '普通地址网络失败 → 加速地址成功', accelerateUrl: 'https://bucket.oss-accelerate.example/obj.png?Signature=ACC', normal: 'network', outcome: 'ok',
      calls: ['undici https://oss.example/put', 'electron-net https://oss.example/put', 'undici https://bucket.oss-accelerate.example/obj.png?Signature=ACC'] },
    { name: '普通地址被 HTTP 403 拒绝 → 不走加速', accelerateUrl: 'https://bucket.oss-accelerate.example/obj.png?Signature=ACC', normal: 'http-403', outcome: 'OSS PUT 失败 (403)',
      calls: ['undici https://oss.example/put'] },
    { name: '没有加速地址 → 两栈失败即结束', accelerateUrl: undefined, normal: 'network', outcome: 'OSS 上传失败',
      calls: ['undici https://oss.example/put', 'electron-net https://oss.example/put'] },
    { name: '加速地址无效 → 视同没有', accelerateUrl: 'javascript:alert(1)', normal: 'network', outcome: 'OSS 上传失败',
      calls: ['undici https://oss.example/put', 'electron-net https://oss.example/put'] },
    { name: 'HTTPS 地址解析失败 → 视同没有', accelerateUrl: 'https://[bad', normal: 'network', outcome: 'OSS 上传失败',
      calls: ['undici https://oss.example/put', 'electron-net https://oss.example/put'] },
  ] as const)('$name', async ({ accelerateUrl, normal, outcome, calls }) => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path === PUT_PATH) return { putUrl: 'https://oss.example/put', key: KEY, expiresAt: 'x', ...(accelerateUrl ? { accelerateUrl } : {}) };
      if (path === DEL_PATH) return { deleted: true };
      throw new Error(`unexpected path ${path}`);
    });
    const seen: string[] = [];
    const route = (transport: string) => async (url: string, init: RequestInit) => {
      seen.push(`${transport} ${url}`);
      expect((init.headers as Record<string, string>)['x-oss-object-acl']).toBe('private');
      expect(init.body).toBeInstanceOf(ArrayBuffer);
      if (url === accelerateUrl) return { ok: true, status: 200, text: async () => '' };
      if (normal === 'http-403') return { ok: false, status: 403, text: async () => '' };
      throw new TypeError('fetch failed');
    };
    undiciFetchMock.mockImplementation(route('undici'));
    netFetchMock.mockImplementation(route('electron-net'));

    const result = uploadLocalFile('/fixture/a.png');
    if (outcome === 'ok') {
      expect((await result).key).toBe(KEY);
      expect(apiFetch).not.toHaveBeenCalledWith(DEL_PATH, expect.anything());
    } else {
      await expect(result).rejects.toThrow(outcome);
      expect(apiFetch).toHaveBeenCalledWith(DEL_PATH, expect.objectContaining({ body: { key: KEY } }));
    }
    expect(seen).toEqual(calls);
  });

  it('写入记忆时顺手清掉过期条目,长跑进程不会攒下一堆一次性 host', async () => {
    __testing.electronNetPreferredHosts.set(
      'stale-1.example',
      Date.now() - __testing.TRANSPORT_PREFERENCE_TTL_MS - 1,
    );
    __testing.electronNetPreferredHosts.set('fresh.example', Date.now());
    undiciFetchMock.mockRejectedValue(new TypeError('fetch failed'));
    netFetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });

    await uploadLocalFile('/tmp/a.png');

    expect(__testing.electronNetPreferredHosts.has('stale-1.example')).toBe(false);
    expect(__testing.electronNetPreferredHosts.has('fresh.example')).toBe(true);
    expect(__testing.electronNetPreferredHosts.has('oss.example')).toBe(true);
  });

  it('记忆过期后回到 undici 主路径', async () => {
    undiciFetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    __testing.electronNetPreferredHosts.set(
      'oss.example',
      Date.now() - __testing.TRANSPORT_PREFERENCE_TTL_MS - 1,
    );

    await uploadLocalFile('/tmp/a.png');

    expect(undiciFetchMock).toHaveBeenCalledTimes(1);
    expect(netFetchMock).not.toHaveBeenCalled();
    expect(__testing.electronNetPreferredHosts.has('oss.example')).toBe(false);
  });

  it('undici 恢复可用后清掉记忆', async () => {
    __testing.electronNetPreferredHosts.set('oss.example', Date.now());
    netFetchMock.mockRejectedValue(new TypeError('net::ERR_FAILED'));
    undiciFetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });

    await uploadLocalFile('/tmp/a.png');

    expect(netFetchMock).toHaveBeenCalledTimes(1);
    expect(undiciFetchMock).toHaveBeenCalledTimes(1);
    expect(__testing.electronNetPreferredHosts.has('oss.example')).toBe(false);
  });

  it('流式 body 换栈时重新开流并关掉被放弃的那条,摘要按重传的字节算', async () => {
    const size = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size });
    const chunk = Buffer.alloc(1024 * 1024, 0x62);
    const opened: Readable[] = [];
    createReadStreamMock.mockImplementation(() => {
      const source = Readable.from(
        (function* chunks() {
          for (let offset = 0; offset < __testing.STREAM_THRESHOLD; offset += chunk.length) {
            yield chunk;
          }
          yield Buffer.from([0x21]);
        })(),
      );
      opened.push(source);
      return source;
    });
    undiciFetchMock.mockRejectedValue(new TypeError('fetch failed'));
    netFetchMock.mockImplementation(drainingPut);

    const r = await uploadLocalFile('/tmp/big.mp4');

    expect(createReadStreamMock).toHaveBeenCalledTimes(2);
    expect(opened[0].destroyed).toBe(true);
    expect(r.size).toBe(size);
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('源流异步读盘失败 → 不换栈重试,原样抛源错误(不埋进两栈汇总里)', async () => {
    const size = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size });
    createReadStreamMock.mockImplementation(
      () =>
        new Readable({
          read() {
            this.destroy(Object.assign(new Error('EIO: read failed'), { code: 'EIO' }));
          },
        }),
    );
    undiciFetchMock.mockImplementation(drainingPut);

    await expect(uploadLocalFile('/tmp/broken.mp4')).rejects.toThrow('EIO: read failed');

    expect(netFetchMock).not.toHaveBeenCalled();
    expect(createReadStreamMock).toHaveBeenCalledTimes(1);
    expect(apiFetch).toHaveBeenCalledWith(
      DEL_PATH,
      expect.objectContaining({ method: 'DELETE', body: { key: KEY } }),
    );
  });
});

describe('uploadBuffer — 内存字节(base64 附件)', () => {
  it.each(['presign', 'put'])('discards a stale in-memory attachment after %s', async stage => {
    let current = true;
    if (stage === 'presign') apiFetch.mockImplementationOnce(async () => { current = false; return { putUrl: 'https://oss.example/put', key: KEY }; });
    else undiciFetchMock.mockImplementationOnce(async () => { current = false; return { ok: true, status: 200 }; });
    await expect(uploadBuffer(Buffer.from([1]), { ext: 'png', assertCurrent: () => { if (!current) throw new Error('stale'); } })).rejects.toThrow('stale');
    expect(apiFetch.mock.calls.map(([path]) => path)).toEqual([PUT_PATH, DEL_PATH]);
    expect(undiciFetchMock).toHaveBeenCalledTimes(stage === 'put' ? 1 : 0);
  });

  it('presign-put 带 size/ext/contentType,整体 PUT,返回 key', async () => {
    okPut();
    const r = await uploadBuffer(Buffer.from([1, 2, 3, 4, 5]), {
      ext: 'png',
      contentType: 'image/png',
    });
    expect(apiFetch).toHaveBeenCalledWith(
      PUT_PATH,
      expect.objectContaining({ body: { size: 5, ext: 'png', contentType: 'image/png' } }),
    );
    const [url, init] = undiciFetchMock.mock.calls[0];
    expect(url).toBe('https://oss.example/put');
    expect(init.body).toBeInstanceOf(ArrayBuffer);
    expect(init.headers['Content-Length']).toBeUndefined();
    expect(r).toEqual({
      key: KEY,
      size: 5,
      contentType: 'image/png',
      sha256: createHash('sha256')
        .update(Buffer.from([1, 2, 3, 4, 5]))
        .digest('hex'),
    });
  });

  it('空字节 → 抛错,不上传', async () => {
    await expect(uploadBuffer(Buffer.alloc(0), { ext: 'png' })).rejects.toThrow(/空字节/);
    expect(apiFetch).not.toHaveBeenCalled();
  });
});

describe('downloadToFile — 原子完整性校验', () => {
  it.each([403, 500])('preserves a safe code and HTTP %s without publishing a file', async (status) => {
    netFetchMock.mockResolvedValue({ ok: false, status });
    await expect(downloadToFile(KEY, '/tmp/final.bin')).rejects.toMatchObject({ code: 'OSS_DOWNLOAD_FAILED', status });
    expect(createWriteStreamMock).not.toHaveBeenCalled();
    expect(renameMock).not.toHaveBeenCalled();
  });

  it('拒绝超出声明大小的流，不发布目标文件', async () => {
    netFetchMock.mockResolvedValue({ ok: true, status: 200, body: webBody(Uint8Array.from([1, 2, 3])) });
    await expect(downloadToFile(KEY, '/tmp/final.bin', { size: 1, sha256: 'a'.repeat(64) }))
      .rejects.toThrow('附件下载超出声明大小');
    expect(renameMock).not.toHaveBeenCalled();
    expect(rmMock).toHaveBeenCalledWith(expect.stringMatching(/\.part$/), { force: true });
  });
  it('大小和 SHA-256 都匹配后才发布目标文件', async () => {
    const bytes = Uint8Array.from([1, 2, 3]);
    netFetchMock.mockResolvedValue({ ok: true, status: 200, body: webBody(bytes) });
    const expected = {
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };

    await expect(downloadToFile(KEY, '/tmp/final.bin', expected)).resolves.toBeUndefined();

    expect(createWriteStreamMock.mock.calls[0]?.[0]).toMatch(/\.part$/);
    expect(renameMock).toHaveBeenCalledWith(expect.stringMatching(/\.part$/), '/tmp/final.bin');
    expect(rmMock).not.toHaveBeenCalled();
  });

  it('截断时删除 part 文件且不发布', async () => {
    const bytes = Uint8Array.from([1, 2, 3]);
    netFetchMock.mockResolvedValue({ ok: true, status: 200, body: webBody(bytes) });

    await expect(
      downloadToFile(KEY, '/tmp/final.bin', {
        size: 4,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }),
    ).rejects.toThrow(/下载不完整/);

    expect(renameMock).not.toHaveBeenCalled();
    expect(rmMock).toHaveBeenCalledWith(expect.stringMatching(/\.part$/), { force: true });
  });

  it('同长度内容损坏时由 SHA-256 发现并清理', async () => {
    const expectedBytes = Uint8Array.from([1, 2, 3]);
    const actualBytes = Uint8Array.from([1, 2, 4]);
    netFetchMock.mockResolvedValue({ ok: true, status: 200, body: webBody(actualBytes) });

    await expect(
      downloadToFile(KEY, '/tmp/final.bin', {
        size: expectedBytes.byteLength,
        sha256: createHash('sha256').update(expectedBytes).digest('hex'),
      }),
    ).rejects.toThrow(/完整性校验失败/);

    expect(renameMock).not.toHaveBeenCalled();
    expect(rmMock).toHaveBeenCalled();
  });
});

describe('downloadToFile — 无进展超时', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());
  const never = () => new Promise<never>(() => {});

  it.each([
    ['presign 无响应', 8_000, () => apiFetch.mockImplementationOnce(never)],
    ['OSS 响应头无响应', 12_000, () => netFetchMock.mockImplementationOnce(never)],
    [
      '正文传到一半停住',
      15_000,
      () =>
        netFetchMock.mockResolvedValueOnce({
          ok: true,
          status: 200,
          body: new ReadableStream({ start: (c) => c.enqueue(Uint8Array.from([1])) }),
        }),
    ],
  ])('%s → 超时报 OSS_DOWNLOAD_STALLED,不发布文件', async (_case, waitMs, stall) => {
    stall();
    const settled = expect(downloadToFile(KEY, '/tmp/final.bin')).rejects.toMatchObject({
      code: 'OSS_DOWNLOAD_STALLED',
    });
    await vi.advanceTimersByTimeAsync(waitMs);
    await settled;
    expect(renameMock).not.toHaveBeenCalled();
  });

  it.each(['响应头', '首个正文字节'])('申请地址已耗时后%s停滞,累计等待仍短于手机 15s 窗口', async (phase) => {
    apiFetch.mockImplementationOnce(() => new Promise((resolve) => {
      setTimeout(() => resolve({ getUrl: 'https://oss.example/get', expiresAt: 'x' }), 7_000);
    }));
    if (phase === '响应头') netFetchMock.mockImplementationOnce(never);
    else netFetchMock.mockImplementationOnce(() => new Promise((resolve) => {
      setTimeout(() => resolve({ ok: true, status: 200, body: new ReadableStream() }), 1_000);
    }));
    const failed = vi.fn();
    const download = downloadToFile(KEY, '/tmp/final.bin').catch(failed);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ code: 'OSS_DOWNLOAD_STALLED' }));
    await download;
    expect(renameMock).not.toHaveBeenCalled();
  });

  it('数据持续到达时总耗时超过上限也照常完成', async () => {
    const bytes = Uint8Array.from([1, 2, 3]);
    let next = 0;
    netFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: new ReadableStream({
        pull: (c) =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              if (next < bytes.length) c.enqueue(bytes.subarray(next, ++next));
              else c.close();
              resolve();
            }, 10_000),
          ),
      }),
    });
    const done = downloadToFile(KEY, '/tmp/final.bin', {
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    await vi.advanceTimersByTimeAsync(45_000);
    await expect(done).resolves.toBeUndefined();
    expect(renameMock).toHaveBeenCalledWith(expect.stringMatching(/\.part$/), '/tmp/final.bin');
  });

  it('调用方取消仍按取消结束,不报成超时', async () => {
    netFetchMock.mockImplementationOnce(never);
    const caller = new AbortController();
    const reason = new Error('cancelled by caller');
    const settled = expect(
      downloadToFile(KEY, '/tmp/final.bin', undefined, undefined, caller.signal),
    ).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    caller.abort(reason);
    await settled;
  });

  it('Agent-Net 首个解密块超过 12 秒时，密文字节进展使取件继续', async () => {
    const bytes = Uint8Array.of(10, 20, 30);
    let received: ((bytes: number) => void) | undefined;
    let body!: ReadableStreamDefaultController<Uint8Array>;
    installAgentNetMediaBackend({
      guard: () => () => {}, available: () => true, cacheScope: () => 'test',
      upload: async () => null, remove: async () => {},
      open: async (_key, _range, _signal, onByteProgress) => {
        received = onByteProgress;
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }));
      },
    });
    const written = vi.fn();
    const failed = vi.fn();
    const done = downloadToFile('agent-net-v3/encrypted-reference', '/tmp/final.bin', {
      size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'),
    }, written).catch(failed);
    await vi.advanceTimersByTimeAsync(2_000);
    received?.(221);
    await vi.advanceTimersByTimeAsync(10_000);
    received?.(65_536);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(failed).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
    body.enqueue(bytes);
    body.close();
    await done;
    expect(written).toHaveBeenCalledWith(bytes.length);
    expect(renameMock).toHaveBeenCalledWith(expect.stringMatching(/\.part$/), '/tmp/final.bin');
  });
});

describe('downloadToBuffer', () => {
  it('presign-get + GET 整文件 → Buffer + contentType', async () => {
    netFetchMock.mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }));
    const r = await downloadToBuffer(KEY);
    expect(apiFetch).toHaveBeenCalledWith(
      GET_PATH,
      expect.objectContaining({ body: { key: KEY } }),
    );
    expect(netFetchMock.mock.calls[0][0]).toBe('https://oss.example/get');
    expect([...r.bytes]).toEqual([1, 2, 3]);
    expect(r.contentType).toBe('image/png');
  });

  it('GET 失败 → 抛错', async () => {
    netFetchMock.mockResolvedValue({ ok: false, status: 404, text: async () => '' });
    await expect(downloadToBuffer(KEY)).rejects.toThrow(/OSS GET/);
  });

  it('正文为空时返回空 Buffer', async () => {
    netFetchMock.mockResolvedValue(new Response(null));
    expect((await downloadToBuffer(KEY)).bytes).toHaveLength(0);
  });
});

describe('downloadToBuffer — 无进展超时', () => {
  const ENCRYPTED = 'agent-net-v3/encrypted-reference';
  const never = () => new Promise<never>(() => {});
  const halfBody = () => new Response(new ReadableStream({ start: (c) => c.enqueue(Uint8Array.of(1)) }));
  const trickle = (bytes: Uint8Array, everyMs: number) => {
    let next = 0;
    return new Response(new ReadableStream({
      pull: (c) => new Promise<void>((resolve) => setTimeout(() => {
        if (next < bytes.length) c.enqueue(bytes.subarray(next, ++next));
        else c.close();
        resolve();
      }, everyMs)),
    }, { highWaterMark: 0 }));
  };
  const openEncryptedWith = (open: AgentNetMediaBackend['open']) => installAgentNetMediaBackend({
    guard: () => () => {}, available: () => true, cacheScope: () => 'test',
    upload: async () => null, remove: async () => {}, open,
  });
  const watch = (download: Promise<{ bytes: Buffer }>) => {
    const outcome: { bytes?: number[]; code?: unknown } = {};
    void download.then(({ bytes }) => { outcome.bytes = [...bytes]; }, (error) => { outcome.code = error.code; });
    return outcome;
  };

  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it.each([
    ['取下载链接不返回', KEY, 8_000, () => apiFetch.mockImplementationOnce(never)],
    ['没有响应头', KEY, 12_000, () => netFetchMock.mockImplementationOnce(never)],
    ['正文停在一半', KEY, 15_000, () => netFetchMock.mockResolvedValueOnce(halfBody())],
    ['加密媒体没有响应', ENCRYPTED, 12_000, () => openEncryptedWith(never)],
    ['加密媒体正文停在一半', ENCRYPTED, 15_000, () => openEncryptedWith(async () => halfBody())],
  ])('%s → 到时结束并报 OSS_DOWNLOAD_STALLED', async (_case, key, waitMs, stall) => {
    stall();
    const outcome = watch(downloadToBuffer(key));
    await vi.advanceTimersByTimeAsync(waitMs - 1);
    expect(outcome).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual({ code: 'OSS_DOWNLOAD_STALLED' });
  });

  it.each([
    ['普通对象', KEY, (response: Response) => netFetchMock.mockResolvedValueOnce(response)],
    ['加密媒体', ENCRYPTED, (response: Response) => openEncryptedWith(async () => response)],
  ])('%s慢但持续有数据时，总时长超过停滞时长也能下完', async (_case, key, answer) => {
    answer(trickle(Uint8Array.of(1, 2, 3), 10_000));
    const outcome = watch(downloadToBuffer(key));
    await vi.advanceTimersByTimeAsync(39_999);
    expect(outcome).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual({ bytes: [1, 2, 3] });
  });

  it('加密媒体首块解密前，收到的密文也算进展', async () => {
    let received: ((bytes: number) => void) | undefined;
    openEncryptedWith((_key, _range, _signal, onByteProgress) => {
      received = onByteProgress;
      return new Promise((resolve) => setTimeout(() => resolve(new Response(Uint8Array.of(7))), 20_000));
    });
    const outcome = watch(downloadToBuffer(ENCRYPTED));
    await vi.advanceTimersByTimeAsync(10_000);
    received?.(65_536);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(outcome).toEqual({ bytes: [7] });
  });

  it('停滞后取消请求，不再占用连接', async () => {
    netFetchMock.mockImplementationOnce(never);
    const outcome = watch(downloadToBuffer(KEY));
    await vi.advanceTimersByTimeAsync(12_000);
    expect(outcome.code).toBe('OSS_DOWNLOAD_STALLED');
    expect((netFetchMock.mock.calls[0]![1] as RequestInit).signal?.aborted).toBe(true);
  });
});

describe('openMediaStream — range 流式', () => {
  it('带 Range → 转发 Range 头,返回原始 206 Response(不 buffer)', async () => {
    const resp = { ok: true, status: 206, headers: { get: () => null } };
    netFetchMock.mockResolvedValue(resp);
    const out = await openMediaStream(KEY, 'bytes=0-1023');
    const [url, init] = netFetchMock.mock.calls[0];
    expect(url).toBe('https://oss.example/get');
    expect(init.headers['Range']).toBe('bytes=0-1023');
    expect(out).toBe(resp);
  });

  it('无 Range → 整文件 GET,不带 Range 头', async () => {
    netFetchMock.mockResolvedValue({ ok: true, status: 200, headers: { get: () => null } });
    await openMediaStream(KEY);
    const [, init] = netFetchMock.mock.calls[0];
    expect(init.headers['Range']).toBeUndefined();
  });

  it('非 2xx/206 → 抛错', async () => {
    netFetchMock.mockResolvedValue({ ok: false, status: 500, headers: { get: () => null } });
    await expect(openMediaStream(KEY, 'bytes=0-1')).rejects.toThrow(/OSS GET/);
  });
});

describe('removeRemote — best-effort', () => {
  it('成功 → DELETE 带 key', async () => {
    await removeRemote(KEY);
    expect(apiFetch).toHaveBeenCalledWith(
      DEL_PATH,
      expect.objectContaining({ method: 'DELETE', body: { key: KEY } }),
    );
  });

  it('server 报错 → 吞掉不抛(清理失败不阻断主流程)', async () => {
    apiFetch.mockRejectedValue(new Error('boom'));
    await expect(removeRemote(KEY)).resolves.toBeUndefined();
  });
});

describe('__testing.extOf / mimeOf', () => {
  it('extOf:取小写裸扩展名,无扩展名 → bin', () => {
    expect(__testing.extOf('/tmp/A.PNG')).toBe('png');
    expect(__testing.extOf('/tmp/clip.MP4')).toBe('mp4');
    expect(__testing.extOf('/tmp/noext')).toBe('bin');
  });
  it('mimeOf:已知映射 / 未知回落 octet-stream', () => {
    expect(__testing.mimeOf('mp4')).toBe('video/mp4');
    expect(__testing.mimeOf('png')).toBe('image/png');
    expect(__testing.mimeOf('xyz')).toBe('application/octet-stream');
  });
});

describe('integrity regression coverage', () => {
  it('deletes the OSS object when streamed bytes no longer match the presigned size', async () => {
    const actualSize = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size: actualSize + 1 });
    const chunk = Buffer.alloc(1024 * 1024, 0x62);
    createReadStreamMock.mockImplementation(() =>
      Readable.from(
        (function* chunks() {
          for (let offset = 0; offset < __testing.STREAM_THRESHOLD; offset += chunk.length) {
            yield chunk;
          }
          yield Buffer.from([0x21]);
        })(),
      ),
    );
    undiciFetchMock.mockImplementation(drainingPut);

    await expect(uploadLocalFile('/tmp/changed.mp4')).rejects.toThrow();
    expect(apiFetch).toHaveBeenCalledWith(
      DEL_PATH,
      expect.objectContaining({ method: 'DELETE', body: { key: KEY } }),
    );
  });

  it('deletes the OSS object when a streamed PUT fails on both transports', async () => {
    const size = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size });
    createReadStreamMock.mockImplementation(() => Readable.from([Buffer.alloc(1024, 0x62)]));
    undiciFetchMock.mockRejectedValue(
      Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
    );
    netFetchMock.mockRejectedValue(new TypeError('net::ERR_CONNECTION_RESET'));

    await expect(uploadLocalFile('/tmp/interrupted.mp4')).rejects.toThrow(
      /ECONNRESET.*net::ERR_CONNECTION_RESET/,
    );
    expect(apiFetch).toHaveBeenCalledWith(
      DEL_PATH,
      expect.objectContaining({ method: 'DELETE', body: { key: KEY } }),
    );
  });

  it('deletes the OSS object when the source stream errors while being read', async () => {
    const size = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size });
    createReadStreamMock.mockImplementation(() => {
      throw new Error('source read failed');
    });

    await expect(uploadLocalFile('/tmp/source-error.mp4')).rejects.toThrow('source read failed');
    expect(netFetchMock).not.toHaveBeenCalled();
    expect(apiFetch).toHaveBeenCalledWith(
      DEL_PATH,
      expect.objectContaining({ method: 'DELETE', body: { key: KEY } }),
    );
  });

  it('reports progress while bytes are written to the random part file', async () => {
    const bytes = Uint8Array.from([1, 2, 3]);
    netFetchMock.mockResolvedValue({ ok: true, status: 200, body: webBody(bytes) });
    const onProgress = vi.fn();

    await downloadToFile(KEY, '/tmp/final.bin', undefined, onProgress);

    expect(onProgress).toHaveBeenCalledWith(bytes.byteLength);
  });
});

describe('putPresignedToOss — 慢速探测与 30 分钟加速路由记忆', () => {
  const PRIMARY_URL = 'https://oss.example/put';
  const ACCELERATE_URL = 'https://bucket.oss-accelerate.example/put?Signature=ACC';

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    clearDesktopAgentNetMediaRoutes();
    statMock.mockResolvedValue({ isFile: () => true, size: 100 });
    readFileMock.mockResolvedValue(Buffer.alloc(100, 7));
    apiFetch.mockImplementation(async (path: string) => {
      if (path === PUT_PATH) {
        return { putUrl: PRIMARY_URL, accelerateUrl: ACCELERATE_URL, key: KEY, expiresAt: 'x' };
      }
      if (path === DEL_PATH) return { deleted: true };
      throw new Error(`unexpected path ${path}`);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('主路慢速超过阈值后切加速地址并记忆 30 分钟，到期或切号/切网后恢复探测主路', async () => {
    const calledUrls: string[] = [];
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });

    const first = uploadLocalFile('/fixture/slow-1.png');
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL]));
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await expect(first).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([PRIMARY_URL, ACCELERATE_URL]);

    calledUrls.length = 0;
    await expect(uploadLocalFile('/fixture/second.png')).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([ACCELERATE_URL]);

    resetDesktopAgentNetMediaRoutes();
    calledUrls.length = 0;
    undiciFetchMock.mockImplementation(async (url: string) => {
      calledUrls.push(url);
      return { ok: true, status: 200, text: async () => '' };
    });
    await expect(uploadLocalFile('/fixture/after-net-reset.png')).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([PRIMARY_URL]);

    calledUrls.length = 0;
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });
    const slowAgain = uploadLocalFile('/fixture/slow-2.png');
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL]));
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await expect(slowAgain).resolves.toMatchObject({ key: KEY });

    ownerScopeState.owner = 'owner-b';
    calledUrls.length = 0;
    undiciFetchMock.mockImplementation(async (url: string) => {
      calledUrls.push(url);
      return { ok: true, status: 200, text: async () => '' };
    });
    await expect(uploadLocalFile('/fixture/owner-b.png')).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([PRIMARY_URL]);

    calledUrls.length = 0;
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });
    const thirdSlow = uploadLocalFile('/fixture/slow-3.png');
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL]));
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await expect(thirdSlow).resolves.toMatchObject({ key: KEY });

    await vi.advanceTimersByTimeAsync(30 * 60_000 + 1);
    calledUrls.length = 0;
    undiciFetchMock.mockImplementation(async (url: string) => {
      calledUrls.push(url);
      return { ok: true, status: 200, text: async () => '' };
    });
    await expect(uploadLocalFile('/fixture/after-ttl.png')).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([PRIMARY_URL]);
  });

  it('记忆走加速时遇到 4xx 拒绝 → 清偏好并回退主路成功，后续不再优先走加速', async () => {
    const calledUrls: string[] = [];
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });
    const warmup = uploadLocalFile('/fixture/warmup.png');
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL]));
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await warmup;

    calledUrls.length = 0;
    undiciFetchMock.mockImplementation(async (url: string) => {
      calledUrls.push(url);
      if (url === ACCELERATE_URL) return { ok: false, status: 403, text: async () => '<Error/>' };
      return { ok: true, status: 200, text: async () => '' };
    });
    await expect(uploadLocalFile('/fixture/fallback.png')).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([ACCELERATE_URL, PRIMARY_URL]);

    calledUrls.length = 0;
    await expect(uploadLocalFile('/fixture/next.png')).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([PRIMARY_URL]);
  });

  it('主路慢速探测中止后若加速地址失败，仍无超时回退主路完成上传', async () => {
    let primaryAttempts = 0;
    const calledUrls: string[] = [];
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        primaryAttempts += 1;
        if (primaryAttempts === 1) {
          return new Promise((_, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          });
        }
        return Promise.resolve({ ok: true, status: 200, text: async () => '' });
      }
      return Promise.resolve({ ok: false, status: 403, text: async () => '' });
    });

    const upload = uploadLocalFile('/fixture/slow-then-acc-fail.png');
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await expect(upload).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([PRIMARY_URL, ACCELERATE_URL, PRIMARY_URL]);
  });

  it('无路由记忆时主路较慢（8 秒）且加速挂起，加速超时后回退主路按完整预算完成上传', async () => {
    const calledUrls: string[] = [];
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve({ ok: true, status: 200, text: async () => '' });
          }, 8_000);
          init.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('aborted', 'AbortError'));
          }, { once: true });
        });
      }
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    });

    const upload = uploadLocalFile('/fixture/slow-primary-stalled-acc.png');
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL, ACCELERATE_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL, ACCELERATE_URL, PRIMARY_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(upload).resolves.toMatchObject({ key: KEY });
  });

  it('超 64 MiB 流式上传在 6 秒慢速探测后切加速并销毁主路流，不将大文件整包读入内存', async () => {
    const size = __testing.STREAM_THRESHOLD + 1;
    statMock.mockResolvedValue({ isFile: () => true, size });
    const chunk = Buffer.alloc(1024 * 1024, 0x33);
    const opened: Readable[] = [];
    let attempt = 0;
    createReadStreamMock.mockImplementation(() => {
      attempt += 1;
      const source = attempt === 1
        ? new Readable({
          read() {
            this.push(Buffer.alloc(1024, 0x33));
          },
        })
        : Readable.from(
          (function* chunks() {
            for (let offset = 0; offset < __testing.STREAM_THRESHOLD; offset += chunk.length) {
              yield chunk;
            }
            yield Buffer.from([0x44]);
          })(),
        );
      opened.push(source);
      return source;
    });

    const calledUrls: string[] = [];
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return drainingPut(url, init);
    });

    const upload = uploadLocalFile('/fixture/slow-stream.mp4');
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(upload).resolves.toMatchObject({ key: KEY, size });
    expect(calledUrls).toEqual([PRIMARY_URL, ACCELERATE_URL]);
    expect(readFileMock).not.toHaveBeenCalled();
    expect(opened).toHaveLength(2);
    expect(opened[0]!.destroyed).toBe(true);
  });

  it('已记住加速路由时加速 PUT 持续挂起 → 超时清偏好并回退主路成功，用户取消仍直接中止', async () => {
    const calledUrls: string[] = [];
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });
    const warmup = uploadLocalFile('/fixture/warmup-acc.png');
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await warmup;

    calledUrls.length = 0;
    const userAbort = new AbortController();
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    });
    const cancelled = uploadLocalFile('/fixture/user-cancel-acc.png', { signal: userAbort.signal });
    await vi.waitFor(() => expect(calledUrls).toEqual([ACCELERATE_URL]), { interval: 1 });
    userAbort.abort();
    await expect(cancelled).rejects.toThrow('UPLOAD_CANCELLED');
    expect(calledUrls).toEqual([ACCELERATE_URL]);

    calledUrls.length = 0;
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === ACCELERATE_URL) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });
    const stalled = uploadLocalFile('/fixture/stalled-acc.png');
    await vi.waitFor(() => expect(calledUrls).toEqual([ACCELERATE_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await expect(stalled).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([ACCELERATE_URL, PRIMARY_URL]);

    calledUrls.length = 0;
    await expect(uploadLocalFile('/fixture/after-acc-stall.png')).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([PRIMARY_URL]);
  });

  it('同批并发时早启晚完的主路 PUT 不会覆盖后续探测刚写入的加速偏好', async () => {
    const primaryA = Promise.withResolvers<{ ok: boolean; status: number; text: () => Promise<string> }>();
    let primaryCallCount = 0;
    const calledUrls: string[] = [];
    undiciFetchMock.mockImplementation((url: string) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        primaryCallCount += 1;
        if (primaryCallCount === 1) return primaryA.promise;
        return Promise.reject(new TypeError('fetch failed'));
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });
    netFetchMock.mockImplementation((url: string) => {
      if (url === PRIMARY_URL) return Promise.reject(new TypeError('fetch failed'));
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });

    const uploadA = uploadLocalFile('/fixture/concurrent-a.png');
    await vi.waitFor(() => expect(primaryCallCount).toBe(1), { interval: 1 });

    const uploadB = uploadLocalFile('/fixture/concurrent-b.png');
    await expect(uploadB).resolves.toMatchObject({ key: KEY });

    primaryA.resolve({ ok: true, status: 200, text: async () => '' });
    await expect(uploadA).resolves.toMatchObject({ key: KEY });

    calledUrls.length = 0;
    await expect(uploadLocalFile('/fixture/concurrent-c.png')).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([ACCELERATE_URL]);
  });

  it('首选加速较慢但能完成（16 MiB / 164 秒）且主路双栈不可达时，给加速路由完整上传预算并成功完成', async () => {
    const calledUrls: string[] = [];
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });
    const warmup = uploadLocalFile('/fixture/warmup-slow-acc.png');
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await warmup;

    const size = 16 * 1024 * 1024;
    statMock.mockResolvedValue({ isFile: () => true, size });
    readFileMock.mockResolvedValue(Buffer.alloc(size, 0x2a));
    calledUrls.length = 0;
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) return Promise.reject(new TypeError('fetch failed'));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({ ok: true, status: 200, text: async () => '' });
        }, 164_000);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    });
    netFetchMock.mockImplementation((url: string) => {
      calledUrls.push(`net:${url}`);
      if (url === PRIMARY_URL) return Promise.reject(new TypeError('net::ERR_CONNECTION_REFUSED'));
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });

    const upload = uploadLocalFile('/fixture/slow-16m.bin');
    await vi.waitFor(() => expect(calledUrls).toEqual([ACCELERATE_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.waitFor(() => expect(calledUrls).toEqual([
      ACCELERATE_URL,
      PRIMARY_URL,
      `net:${PRIMARY_URL}`,
      ACCELERATE_URL,
    ]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(164_000);
    await expect(upload).resolves.toMatchObject({ key: KEY, size });

    statMock.mockResolvedValue({ isFile: () => true, size: 100 });
    readFileMock.mockResolvedValue(Buffer.alloc(100, 7));
    calledUrls.length = 0;
    undiciFetchMock.mockImplementation(async (url: string) => {
      calledUrls.push(url);
      return { ok: true, status: 200, text: async () => '' };
    });
    await expect(uploadLocalFile('/fixture/after-16m.png')).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([ACCELERATE_URL]);
  });

  it('最后一次加速重试再次挂起时在 600 秒完整上传预算到期后按时失败并清理远端对象', async () => {
    const calledUrls: string[] = [];
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) {
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });
    const warmup = uploadLocalFile('/fixture/warmup-retry-timeout.png');
    await vi.waitFor(() => expect(calledUrls).toEqual([PRIMARY_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(__testing.primaryUploadCutoffMs(100, false));
    await warmup;

    const size = 16 * 1024 * 1024;
    statMock.mockResolvedValue({ isFile: () => true, size });
    readFileMock.mockResolvedValue(Buffer.alloc(size, 0x2b));
    calledUrls.length = 0;
    undiciFetchMock.mockImplementation((url: string, init: RequestInit) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) return Promise.reject(new TypeError('fetch failed'));
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    });
    netFetchMock.mockImplementation((url: string) => {
      calledUrls.push(`net:${url}`);
      if (url === PRIMARY_URL) return Promise.reject(new TypeError('net::ERR_CONNECTION_REFUSED'));
      return Promise.reject(new TypeError('net::ERR_CONNECTION_TIMED_OUT'));
    });

    const upload = uploadLocalFile('/fixture/stalled-16m-twice.bin');
    const rejection = expect(upload).rejects.toThrow(/ETIMEDOUT/);
    await vi.waitFor(() => expect(calledUrls).toEqual([ACCELERATE_URL]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.waitFor(() => expect(calledUrls).toEqual([
      ACCELERATE_URL,
      PRIMARY_URL,
      `net:${PRIMARY_URL}`,
      ACCELERATE_URL,
    ]), { interval: 1 });
    await vi.advanceTimersByTimeAsync(600_000);
    await rejection;
    expect(apiFetch).toHaveBeenCalledWith(
      DEL_PATH,
      expect.objectContaining({ method: 'DELETE', body: { key: KEY } }),
    );
  });

  it('同批 A/B 主路不可达走加速时，A 的单次 403 不会抑制或阻断 B 随后写入加速偏好', async () => {
    const accA = Promise.withResolvers<{ ok: boolean; status: number; text: () => Promise<string> }>();
    const accB = Promise.withResolvers<{ ok: boolean; status: number; text: () => Promise<string> }>();
    let accCalls = 0;
    const calledUrls: string[] = [];
    undiciFetchMock.mockImplementation((url: string) => {
      calledUrls.push(url);
      if (url === PRIMARY_URL) return Promise.reject(new TypeError('fetch failed'));
      accCalls += 1;
      if (accCalls === 1) return accA.promise;
      if (accCalls === 2) return accB.promise;
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });
    netFetchMock.mockImplementation((url: string) => {
      if (url === PRIMARY_URL) return Promise.reject(new TypeError('net::ERR_CONNECTION_REFUSED'));
      return Promise.resolve({ ok: true, status: 200, text: async () => '' });
    });

    const uploadA = uploadLocalFile('/fixture/acc-403-a.png');
    const uploadB = uploadLocalFile('/fixture/acc-ok-b.png');
    await vi.waitFor(() => expect(accCalls).toBe(2), { interval: 1 });

    accA.resolve({ ok: false, status: 403, text: async () => '<Error/>' });
    await expect(uploadA).rejects.toThrow(/OSS PUT 失败 \(403\)/);

    accB.resolve({ ok: true, status: 200, text: async () => '' });
    await expect(uploadB).resolves.toMatchObject({ key: KEY });

    calledUrls.length = 0;
    await expect(uploadLocalFile('/fixture/acc-next-c.png')).resolves.toMatchObject({ key: KEY });
    expect(calledUrls).toEqual([ACCELERATE_URL]);
  });

  it('无路由记忆时主路慢失败（15 秒）且加速慢成功（8 秒）：全预算主路不可达后给加速一次完整预算并记住加速', async () => {
    vi.useFakeTimers();
    try {
      const calledUrls: string[] = [];
      let secondUpload = false;
      const rejectAfter = (ms: number, signal: AbortSignal | null | undefined, err: Error) =>
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(err), ms);
          const onAbort = () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        });
      const resolveAfter = (ms: number, signal: AbortSignal | null | undefined) =>
        new Promise<{ ok: boolean; status: number; text: () => Promise<string> }>((resolve, reject) => {
          const timer = setTimeout(() => resolve({ ok: true, status: 200, text: async () => '' }), ms);
          const onAbort = () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        });

      undiciFetchMock.mockImplementation((url: string, init?: RequestInit) => {
        calledUrls.push(url);
        if (secondUpload) return Promise.resolve({ ok: true, status: 200, text: async () => '' });
        if (url === PRIMARY_URL) {
          return rejectAfter(15_000, init?.signal, Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }));
        }
        return resolveAfter(8_000, init?.signal);
      });
      netFetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (url === PRIMARY_URL) {
          return rejectAfter(15_000, init?.signal, new TypeError('net::ERR_CONNECTION_REFUSED'));
        }
        return resolveAfter(8_000, init?.signal);
      });

      const pending = uploadLocalFile('/fixture/cold-cache-slow-acc.png');
      const outcome = pending.then(
        (res) => ({ ok: true as const, res }),
        (err) => ({ ok: false as const, err }),
      );
      await vi.advanceTimersByTimeAsync(6_000);
      await vi.advanceTimersByTimeAsync(6_000);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(8_000);

      const settled = await outcome;
      expect(settled.ok).toBe(true);
      if (settled.ok) expect(settled.res).toMatchObject({ key: KEY });
      expect(calledUrls).toEqual([PRIMARY_URL, ACCELERATE_URL, PRIMARY_URL, ACCELERATE_URL]);

      calledUrls.length = 0;
      secondUpload = true;
      await expect(uploadLocalFile('/fixture/cold-cache-next.png')).resolves.toMatchObject({ key: KEY });
      expect(calledUrls).toEqual([ACCELERATE_URL]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('加速不可达回退主路成功后，在 30 分钟抑制窗口内后续慢速主路上传直接按完整预算完成，不重复探测与重打加速', async () => {
    vi.useFakeTimers();
    try {
      const calledUrls: string[] = [];
      const resolveAfter = (ms: number, signal: AbortSignal | null | undefined) =>
        new Promise<{ ok: boolean; status: number; text: () => Promise<string> }>((resolve, reject) => {
          const timer = setTimeout(() => resolve({ ok: true, status: 200, text: async () => '' }), ms);
          const onAbort = () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        });

      undiciFetchMock.mockImplementation((url: string, init?: RequestInit) => {
        calledUrls.push(url);
        if (url === ACCELERATE_URL) {
          return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
        }
        return resolveAfter(8_000, init?.signal);
      });
      netFetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (url === ACCELERATE_URL) {
          return Promise.reject(new TypeError('net::ERR_CONNECTION_REFUSED'));
        }
        return resolveAfter(8_000, init?.signal);
      });

      const firstPending = uploadLocalFile('/fixture/suppress-first.png');
      const firstOutcome = firstPending.then(
        (res) => ({ ok: true as const, res }),
        (err) => ({ ok: false as const, err }),
      );
      await vi.advanceTimersByTimeAsync(6_000);
      await vi.advanceTimersByTimeAsync(8_000);
      const firstSettled = await firstOutcome;
      expect(firstSettled.ok).toBe(true);
      expect(calledUrls).toEqual([PRIMARY_URL, ACCELERATE_URL, PRIMARY_URL]);

      calledUrls.length = 0;
      const secondPending = uploadLocalFile('/fixture/suppress-second.png');
      const secondOutcome = secondPending.then(
        (res) => ({ ok: true as const, res }),
        (err) => ({ ok: false as const, err }),
      );
      await vi.advanceTimersByTimeAsync(8_000);
      const secondSettled = await secondOutcome;
      expect(secondSettled.ok).toBe(true);
      expect(calledUrls).toEqual([PRIMARY_URL]);

      await vi.advanceTimersByTimeAsync(31 * 60_000);
      calledUrls.length = 0;
      const thirdPending = uploadLocalFile('/fixture/suppress-expired.png');
      const thirdOutcome = thirdPending.then(
        (res) => ({ ok: true as const, res }),
        (err) => ({ ok: false as const, err }),
      );
      await vi.advanceTimersByTimeAsync(6_000);
      await vi.advanceTimersByTimeAsync(8_000);
      const thirdSettled = await thirdOutcome;
      expect(thirdSettled.ok).toBe(true);
      expect(calledUrls).toEqual([PRIMARY_URL, ACCELERATE_URL, PRIMARY_URL]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('uploadLocalFile — presignPut 与本地读盘并行及 exactArrayBuffer 零拷贝', () => {
  it('<= 64 MiB 本地文件在 presignPut 返回前即开始读盘，presign 失败时中止并关闭有界读流', async () => {
    statMock.mockResolvedValue({ isFile: () => true, size: 100 });
    const presignGate = Promise.withResolvers<{ putUrl: string; key: string; expiresAt: string }>();
    apiFetch.mockImplementation(async (path: string) => {
      if (path === PUT_PATH) return presignGate.promise;
      if (path === DEL_PATH) return { deleted: true };
      throw new Error(`unexpected path ${path}`);
    });
    const readStarted = Promise.withResolvers<void>();
    readFileMock.mockImplementation(async () => {
      readStarted.resolve();
      return Buffer.alloc(100, 9);
    });
    okPut();

    const upload = uploadLocalFile('/fixture/parallel.png');
    await readStarted.promise;
    expect(readFileMock).toHaveBeenCalledTimes(1);
    presignGate.resolve({ putUrl: 'https://oss.example/put', key: KEY, expiresAt: 'x' });
    await expect(upload).resolves.toMatchObject({
      key: KEY,
      size: 100,
      sha256: createHash('sha256').update(Buffer.alloc(100, 9)).digest('hex'),
    });

    const failPresign = Promise.withResolvers<{ putUrl: string; key: string; expiresAt: string }>();
    apiFetch.mockImplementation(async (path: string) => {
      if (path === PUT_PATH) return failPresign.promise;
      return { deleted: true };
    });
    let slowSource!: Readable;
    createReadStreamMock.mockImplementation(() => {
      slowSource = new Readable({ read() {} });
      return slowSource;
    });
    const failing = uploadLocalFile('/fixture/abort-read.bin', { maxBytes: 100 });
    await vi.waitFor(() => expect(createReadStreamMock).toHaveBeenCalledTimes(1));
    failPresign.reject(new Error('presign down'));
    await expect(failing).rejects.toThrow('presign down');
    expect(slowSource.closed || slowSource.destroyed).toBe(true);
  });

  it('无 maxBytes 时 presign 失败会等待进行中的 readFile 结束再返回', async () => {
    statMock.mockResolvedValue({ isFile: () => true, size: 100 });
    const failPresign = Promise.withResolvers<{ putUrl: string; key: string; expiresAt: string }>();
    apiFetch.mockImplementation(async (path: string) => {
      if (path === PUT_PATH) return failPresign.promise;
      return { deleted: true };
    });

    const readStarted = Promise.withResolvers<void>();
    const readAborted = Promise.withResolvers<void>();
    const allowReadClose = Promise.withResolvers<void>();
    let readClosed = false;
    readFileMock.mockImplementationOnce(async (_path: string, options?: { signal?: AbortSignal }) => {
      readStarted.resolve();
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve();
        else options?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      readAborted.resolve();
      await allowReadClose.promise;
      readClosed = true;
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });

    let uploadSettled = false;
    const outcome = uploadLocalFile('/fixture/abort-readfile.png').then(
      () => {
        uploadSettled = true;
        return { ok: true as const };
      },
      (err) => {
        uploadSettled = true;
        return { ok: false as const, err };
      },
    );

    await readStarted.promise;
    failPresign.reject(new Error('presign down'));
    await readAborted.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(uploadSettled).toBe(false);
    expect(readClosed).toBe(false);

    allowReadClose.resolve();
    const result = await outcome;
    expect(readClosed).toBe(true);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(String(result.err)).toContain('presign down');
  });

  it('exactArrayBuffer 对完整独占 Buffer 零拷贝直返，对切片视图安全拷贝', () => {
    const owned = Buffer.alloc(32, 0x5a);
    expect(__testing.exactArrayBuffer(owned)).toBe(owned.buffer);

    const backing = Buffer.alloc(32, 0x11);
    backing.fill(0x22, 8, 20);
    const slice = backing.subarray(8, 20);
    const copied = __testing.exactArrayBuffer(slice);
    expect(copied).not.toBe(backing.buffer);
    expect(copied.byteLength).toBe(12);
    expect(Buffer.from(copied)).toEqual(Buffer.alloc(12, 0x22));
  });
});

async function drainingPut(_url: string, init: RequestInit) {
  if (init.body instanceof ReadableStream) {
    const reader = init.body.getReader();
    while (!(await reader.read()).done) {
    }
  }
  return { ok: true, status: 200, text: async () => '' };
}

function webBody(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}
