import { afterEach, describe, expect, it, vi } from 'vitest';

type InvokeMock = ReturnType<typeof vi.fn>;

let invokeMock: InvokeMock;
let transport: typeof import('../lib/fileBrowserTransport');
let presenceCallbacks: Array<(snapshot: { deviceId: string; online: boolean }) => void>;
let statusCallbacks: Array<(payload: { status: string }) => void>;

async function freshTransport(): Promise<void> {
  // reset-modules: 按用例隔离模块级重连代次、订阅标志与探测缓存
  vi.resetModules();
  invokeMock = vi.fn();
  presenceCallbacks = [];
  statusCallbacks = [];
  vi.stubGlobal('window', {
    electronAPI: {
      deviceLink: {
        invoke: invokeMock,
        subscribe: vi.fn(async () => ({ ok: true })),
        unsubscribe: vi.fn(async () => ({ ok: true })),
        onPresenceChanged: (cb: (snapshot: { deviceId: string; online: boolean }) => void) => {
          presenceCallbacks.push(cb);
          return () => {
            const index = presenceCallbacks.indexOf(cb);
            if (index >= 0) presenceCallbacks.splice(index, 1);
          };
        },
        onStatusChanged: (cb: (payload: { status: string }) => void) => {
          statusCallbacks.push(cb);
          return () => {
            const index = statusCallbacks.indexOf(cb);
            if (index >= 0) statusCallbacks.splice(index, 1);
          };
        },
      },
    },
  });
  transport = await import('../lib/fileBrowserTransport');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

let seq = 0;
const freshDevice = () => `reveal-${Date.now().toString(36)}-${seq++}`;

describe('deviceSupportsRevealIgnoredDirs', () => {
  it('新被控端:true,并缓存(不重复探测)', async () => {
    await freshTransport();
    const deviceId = freshDevice();
    invokeMock.mockResolvedValue({ ok: true, gzip: true, showIgnoredDirs: true });

    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(true);
    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0][2][0]).toMatchObject({ op: 'caps' });
  });

  it('老被控端(caps 返回 unknown op):false,且不缓存(升级后重连能自愈)', async () => {
    await freshTransport();
    const deviceId = freshDevice();
    invokeMock.mockResolvedValue({ ok: false, message: 'unknown op: caps' });

    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(false);
    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(false);
    expect(invokeMock).toHaveBeenCalledTimes(2);

    invokeMock.mockResolvedValue({ ok: true, showIgnoredDirs: true });
    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });

  it('caps 有响应但没带能力位(中间版本):false', async () => {
    await freshTransport();
    const deviceId = freshDevice();
    invokeMock.mockResolvedValue({ ok: true, gzip: true });

    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(false);
  });

  it('老端无 remote-op channel(CHANNEL_NOT_ALLOWED):确定性 false', async () => {
    await freshTransport();
    const deviceId = freshDevice();
    invokeMock.mockRejectedValue(new Error('DEVICE_LINK_CHANNEL_NOT_ALLOWED'));

    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(false);
  });

  it('瞬态失败:返回 null(不是 false),不缓存,恢复后重探拿到真结论', async () => {
    await freshTransport();
    const deviceId = freshDevice();
    invokeMock.mockRejectedValueOnce(new Error('device link tunnel is not connected'));

    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(null);

    invokeMock.mockResolvedValue({ ok: true, showIgnoredDirs: true });
    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('重连(即使没有任何 hook 观察)作废肯定结论缓存', async () => {
    await freshTransport();
    const deviceId = freshDevice();
    invokeMock.mockResolvedValue({ ok: true, showIgnoredDirs: true });

    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(true);
    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(presenceCallbacks.length).toBe(1);

    invokeMock.mockResolvedValue({ ok: true, gzip: true });
    presenceCallbacks[0]({ deviceId, online: true });

    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(false);
    expect(invokeMock).toHaveBeenCalledTimes(2);

    invokeMock.mockResolvedValue({ ok: true, showIgnoredDirs: true });
    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });

  it('startWatchFor fails fast for revoked ordinary peers and allows scoped peers', async () => {
    await freshTransport();
    const { sharedTaskHostPeer } = await import('@cindy/device-link');
    const { revokedDevicesStore } = await import('../features/device-link/revokedDevicesStore');
    const deviceId = freshDevice();
    const scopedId = sharedTaskHostPeer('share-1', deviceId);
    revokedDevicesStore.markRevoked(deviceId);
    revokedDevicesStore.markRevoked(scopedId);
    try {
      await expect(transport.startWatchFor(deviceId, { workdir: '/repo' }))
        .rejects.toThrow('DEVICE_LINK_ACCESS_REVOKED');
      expect(window.electronAPI.deviceLink.subscribe).not.toHaveBeenCalled();
      await expect(transport.startWatchFor(scopedId, { workdir: '/repo' })).resolves.toBeUndefined();
      expect(window.electronAPI.deviceLink.subscribe).toHaveBeenCalledExactlyOnceWith(scopedId, ['fs-watch:/repo']);
    } finally {
      revokedDevicesStore.clearRevoked(deviceId);
      revokedDevicesStore.clearRevoked(scopedId);
    }
  });

  it('relay 恢复 online 同样作废缓存', async () => {
    await freshTransport();
    const deviceId = freshDevice();
    invokeMock.mockResolvedValue({ ok: true, showIgnoredDirs: true });
    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(statusCallbacks.length).toBe(1);

    invokeMock.mockResolvedValue({ ok: true, gzip: true });
    statusCallbacks[0]({ status: 'online' });

    await expect(transport.deviceSupportsRevealIgnoredDirs(deviceId, '/repo')).resolves.toBe(false);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });
});
