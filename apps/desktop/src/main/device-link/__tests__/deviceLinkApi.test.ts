import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  netFetch: vi.fn(),
  getAccessToken: vi.fn(() => 'account-access-token'),
  refresh: vi.fn(async () => true),
  invalidateSession: vi.fn(),
  officialBase: 'https://device-link.official.invalid',
  relay: null as null | import('../selfHostedRelayRouting').ActiveSelfHostedRelay,
  hasV2: false,
  v2Active: false, onlyEncrypted: false, selection: 'route-a',
  scope: 'owner-a',
  removalClient: vi.fn(), v2Directory: vi.fn(), v2Request: vi.fn(),
  readV2Secrets: vi.fn(),
  noteRemoved: vi.fn(),
}));

vi.mock('electron', () => ({ net: { fetch: mocks.netFetch } }));
vi.mock('../../authManager', () => ({
  getAccessToken: mocks.getAccessToken,
  refresh: mocks.refresh,
  invalidateSession: mocks.invalidateSession,
}));
vi.mock('../../i18n.desktop.js', () => ({ getResolvedMainLocale: () => 'zh-CN' }));
vi.mock('../../logger', () => ({ createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }) }));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: () => mocks.officialBase,
}));
vi.mock('../index.js', () => ({ deviceLinkApiBase: () => 'http://192.168.1.20:47820', remoteBackgroundInvoke: vi.fn() }));
vi.mock('../providerShareGuest.js', () => ({ getReceivedShares: () => [] }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({ disabledControlDeviceIds: [], lastKnownDeviceNames: {} }) }));
vi.mock('../../remote-agent/controller/deviceCatalog.js', () => ({ readDeviceProviderViews: vi.fn(async () => []) }));
vi.mock('../selfHostedRelayConfig.js', () => ({ readRelaySecrets: mocks.readV2Secrets }));
vi.mock('../agentNetRuntime.js', () => ({ agentNetClientForRelay: () => ({
  rootPublicKey: 'A'.repeat(43), directory: mocks.v2Directory, request: mocks.v2Request,
}), currentAgentNetClient: () => mocks.v2Active ? { certificate: { deviceId: 'pc' }, directory: mocks.v2Directory, request: mocks.v2Request } : null,
officialDeviceRemovalClient: mocks.removalClient,
agentNetRequiresEncryption: () => mocks.onlyEncrypted, agentNetSelectionKey: () => mocks.selection,
useDeviceLinkDeviceList: () => {}, agentNetStartDeviceLinkRead: () => Date.now(), agentNetNoteDeviceLinkDevices: () => {}, agentNetDeviceAccepted: () => true,
agentNetNoteDeviceRemoved: mocks.noteRemoved }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => mocks.scope, isAppSessionBoundaryPending: () => false }));

import { deviceLinkApiFetch, officialDeviceLinkApiFetch, officialDeviceListFetch } from '../deviceLinkApi.desktop';
import { PROVIDER_METADATA_TRUST_MS } from '@cindy/device-link';
import { __resetDeviceDirectoryUnionForTests } from '../agentNetDeviceDirectory';
import { invalidateProviderDirectoryContinuity } from '../providerMetadataContinuity';
import { __resetDirectoryThrottleForTests, recordDirectoryRetryDeadline, setDirectoryThrottleOwnerSource } from '../directoryThrottle';
import { setSelfHostedRelaySource } from '../selfHostedRelayRouting';
import { remoteLocalAgentModels } from '../../local-agent/remoteCatalog.js';

setSelfHostedRelaySource(() => mocks.relay);

function lastRequest(): { url: string; authorization: string | undefined } {
  const [url, init] = mocks.netFetch.mock.calls.at(-1)!;
  return { url, authorization: (init as { headers: Record<string, string> }).headers.Authorization };
}

describe('deviceLinkApiFetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.removalClient.mockResolvedValue({ directory: mocks.v2Directory, request: mocks.v2Request });
    mocks.relay = null;
    mocks.officialBase = 'https://device-link.official.invalid';
    mocks.hasV2 = false; mocks.scope = 'owner-a';
    setDirectoryThrottleOwnerSource(() => mocks.scope);
    __resetDirectoryThrottleForTests();
    mocks.v2Active = false; mocks.onlyEncrypted = false; mocks.selection = 'route-a';
    mocks.readV2Secrets.mockReset().mockImplementation(() => mocks.hasV2 ? { agentNet: {} } : null);
    mocks.v2Directory.mockReset(); mocks.v2Request.mockReset().mockResolvedValue({});
    __resetDeviceDirectoryUnionForTests();
  });
  it('rejects a device mutation if ownership changes during lazy credential discovery', async () => {
    mocks.relay = { relayId: 'private', name: 'test', baseUrl: 'http://192.168.1.20:47820', role: 'owner',
      credential: 'relay-credential', deviceId: 'owner', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43),
      get scopeKey() { return mocks.scope; } };
    mocks.readV2Secrets.mockImplementationOnce(() => { mocks.scope = 'owner-b'; return null; });
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' })).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
    expect(mocks.netFetch).not.toHaveBeenCalled(); expect(mocks.v2Request).not.toHaveBeenCalled();
  });
  it.each(['DELETE', 'PATCH'] as const)('updates both private protocols for %s without sending an account token', async (method) => {
    mocks.relay = { baseUrl: 'http://192.168.1.20:47820', credential: 'relay-credential', role: 'owner',
      relayId: 'r', name: 'Home', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43) };
    mocks.hasV2 = true; mocks.v2Directory.mockResolvedValue([{ certificate: { deviceId: 'peer' } }]);
    mocks.netFetch.mockResolvedValue(new Response('{}', { status: 200 }));
    const body = method === 'PATCH' ? { name: 'Updated' } : undefined;
    await deviceLinkApiFetch('/api/device-link/devices/peer', { method, body });
    expect(mocks.v2Request).toHaveBeenCalledWith(method, '/devices/peer', body);
    expect(lastRequest()).toEqual({ url: 'http://192.168.1.20:47820/api/device-link/devices/peer', authorization: 'CindyRelay relay-credential' });
    expect(mocks.getAccessToken).not.toHaveBeenCalled();
  });
  it('reports an official removal to Agent-Net only after the server accepted it', async () => {
    mocks.v2Directory.mockResolvedValue([]);
    mocks.netFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404 }));
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' })).rejects.toBeTruthy();
    expect(mocks.noteRemoved).not.toHaveBeenCalled();
    mocks.netFetch.mockResolvedValueOnce(new Response(JSON.stringify({ deviceId: 'peer', deleted: true }), { status: 200 }));
    await deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' });
    expect(mocks.noteRemoved).toHaveBeenCalledWith('peer');
    expect(lastRequest()).toEqual({ url: 'https://device-link.official.invalid/api/device-link/devices/peer', authorization: 'Bearer account-access-token' });
    expect(mocks.v2Request).not.toHaveBeenCalled();
  });
  it('cancels a management mutation if the owner changes while the V2 directory is loading', async () => {
    mocks.relay = { baseUrl: 'http://192.168.1.20:47820', credential: 'relay-credential', role: 'owner',
      relayId: 'r', name: 'Home', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43) };
    mocks.hasV2 = true;
    mocks.v2Directory.mockImplementation(async () => { mocks.scope = 'owner-b'; return [{ certificate: { deviceId: 'peer' } }]; });
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' })).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
    expect(mocks.v2Request).not.toHaveBeenCalled(); expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it('applies the caller deadline to the encrypted directory read', async () => {
    mocks.v2Active = true; mocks.onlyEncrypted = true;
    let aborted = false;
    mocks.v2Directory.mockImplementation((signal?: AbortSignal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('the directory read was aborted'));
      }, { once: true });
    }));
    const controller = new AbortController();
    const pending = deviceLinkApiFetch('/api/device-link/devices', { signal: controller.signal })
      .then(() => { throw new Error('the aborted directory read must not succeed'); }, (error: unknown) => error);
    await vi.waitFor(() => expect(mocks.v2Directory).toHaveBeenCalledTimes(1));
    expect(mocks.v2Directory).toHaveBeenCalledWith(controller.signal);
    controller.abort();
    const error = await pending;
    expect(aborted).toBe(true);
    expect(String((error as Error)?.message ?? error)).toContain('aborted');
  });

  it('drops the remembered union once the directory is invalidated', async () => {
    mocks.v2Active = true; mocks.onlyEncrypted = false;
    mocks.v2Directory.mockResolvedValue([{ certificate: { deviceId: 'v2-peer' }, name: 'V2 Peer', online: true }]);
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({
      devices: [{ deviceId: 'v1-peer', name: 'V1 Peer', online: true }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const complete = await deviceLinkApiFetch<{ devices: Array<{ deviceId: string }> }>('/api/device-link/devices');
    expect(complete.devices.map((device) => device.deviceId).sort()).toEqual(['v1-peer', 'v2-peer']);
    invalidateProviderDirectoryContinuity();
    mocks.netFetch.mockImplementation((_url: string, opts: RequestInit) => new Promise((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true });
    }));
    const controller = new AbortController();
    const pending = deviceLinkApiFetch<{ devices: Array<{ deviceId: string }>; partial?: boolean }>('/api/device-link/devices', { signal: controller.signal });
    await vi.waitFor(() => expect(mocks.v2Directory).toHaveBeenCalledTimes(2));
    controller.abort(Object.assign(new Error('设备目录读取超时'), { name: 'TimeoutError' }));
    const partial = await pending;
    expect(partial.partial).toBe(true);
    expect(partial.devices.map((device) => device.deviceId)).toEqual(['v2-peer']);
  });

  it('does not downgrade a live remembered row with an offline row from the surviving leg', async () => {
    mocks.v2Active = true; mocks.onlyEncrypted = false;
    mocks.v2Directory.mockResolvedValue([{ certificate: { deviceId: 'v2-peer' }, name: 'V2 Peer', online: true }]);
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({
      devices: [{ deviceId: 'v1-peer', name: 'V1 Peer', online: true }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await deviceLinkApiFetch('/api/device-link/devices');
    mocks.v2Directory.mockResolvedValue([
      { certificate: { deviceId: 'v1-peer' }, name: 'V1 Peer', online: false },
      { certificate: { deviceId: 'v2-peer' }, name: 'V2 Peer', online: true },
    ]);
    mocks.netFetch.mockImplementation((_url: string, opts: RequestInit) => new Promise((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true });
    }));
    const controller = new AbortController();
    const pending = deviceLinkApiFetch<{ devices: Array<{ deviceId: string; online: boolean }>; partial?: boolean }>('/api/device-link/devices', { signal: controller.signal });
    await vi.waitFor(() => expect(mocks.v2Directory).toHaveBeenCalledTimes(2));
    controller.abort(Object.assign(new Error('设备目录读取超时'), { name: 'TimeoutError' }));
    const partial = await pending;
    expect(partial.partial).toBe(true);
    expect(partial.devices.find((device) => device.deviceId === 'v1-peer')?.online).toBe(true);
  });

  it('keeps the fulfilled leg when the peer leg reaches the caller deadline', async () => {
    mocks.v2Active = true; mocks.onlyEncrypted = false;
    mocks.v2Directory.mockResolvedValue([{ certificate: { deviceId: 'v2-peer' }, name: 'V2 Peer', online: true }]);
    mocks.netFetch.mockImplementation((_url: string, opts: RequestInit) => new Promise((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true });
    }));
    const controller = new AbortController();
    const pending = deviceLinkApiFetch<{ devices: Array<{ deviceId: string }>; partial?: boolean }>('/api/device-link/devices', { signal: controller.signal });
    await vi.waitFor(() => expect(mocks.v2Directory).toHaveBeenCalledTimes(1));
    controller.abort(Object.assign(new Error('设备目录读取超时'), { name: 'TimeoutError' }));
    const result = await pending;
    expect(result.devices.map((device) => device.deviceId)).toEqual(['v2-peer']);
    expect(result.partial).toBe(true);
  });

  it('keeps the last complete directory when only one leg answers', async () => {
    mocks.v2Active = true; mocks.onlyEncrypted = false;
    mocks.v2Directory.mockResolvedValue([{ certificate: { deviceId: 'v2-peer' }, name: 'V2 Peer', online: true }]);
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({
      devices: [{ deviceId: 'v1-peer', name: 'V1 Peer', online: true }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const complete = await deviceLinkApiFetch<{ devices: Array<{ deviceId: string }>; partial?: boolean }>('/api/device-link/devices');
    expect(complete.devices.map((device) => device.deviceId).sort()).toEqual(['v1-peer', 'v2-peer']);
    expect(complete.partial).toBeUndefined();
    mocks.netFetch.mockImplementation((_url: string, opts: RequestInit) => new Promise((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true });
    }));
    const controller = new AbortController();
    const pending = deviceLinkApiFetch<{ devices: Array<{ deviceId: string }>; partial?: boolean; rememberedUntilMs?: number }>('/api/device-link/devices', { signal: controller.signal });
    await vi.waitFor(() => expect(mocks.v2Directory).toHaveBeenCalledTimes(2));
    controller.abort(Object.assign(new Error('设备目录读取超时'), { name: 'TimeoutError' }));
    const partial = await pending;
    expect(partial.partial).toBe(true);
    expect(partial.devices.map((device) => device.deviceId).sort()).toEqual(['v1-peer', 'v2-peer']);
    expect(partial.rememberedUntilMs).toBeGreaterThan(Date.now());
    expect(partial.rememberedUntilMs).toBeLessThanOrEqual(Date.now() + PROVIDER_METADATA_TRUST_MS);
  });

  it('surfaces a known 403 rejection that stalled behind the caller deadline', async () => {
    mocks.v2Active = true; mocks.onlyEncrypted = false;
    mocks.v2Directory.mockResolvedValue([{ certificate: { deviceId: 'v2-peer' }, name: 'V2 Peer', online: true }]);
    mocks.netFetch.mockImplementation((_url: string, opts: RequestInit) => {
      const body = new ReadableStream({
        start(streamController) {
          opts.signal?.addEventListener('abort', () => streamController.error(opts.signal?.reason), { once: true });
        },
      });
      return Promise.resolve(new Response(body, { status: 403, headers: { 'content-type': 'application/json' } }));
    });
    const controller = new AbortController();
    const pending = deviceLinkApiFetch('/api/device-link/devices', { signal: controller.signal })
      .then(() => { throw new Error('a known rejection must not be answered with the other leg'); },
        (error: unknown) => error);
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(1));
    controller.abort(Object.assign(new Error('设备目录读取超时'), { name: 'TimeoutError' }));
    const error = await pending as { name?: string; httpStatus?: number };
    expect(mocks.v2Directory).toHaveBeenCalledTimes(1);
    expect(error.name).toBe('TimeoutError');
    expect(error.httpStatus).toBe(403);
  });

  it('uses the relay credential when the local Agent reads its remote model directory', async () => {
    mocks.relay = {
      baseUrl: 'http://192.168.1.20:47820', credential: 'relay-credential', role: 'member',
      relayId: 'r', name: 'Home', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43),
    };
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ devices: [] }), { status: 200 }));
    await expect(remoteLocalAgentModels(() => true)).resolves.toEqual([]);
    expect(lastRequest()).toEqual({ url: 'http://192.168.1.20:47820/api/device-link/devices', authorization: 'CindyRelay relay-credential' });
    expect(mocks.getAccessToken).not.toHaveBeenCalled();
  });

  it('shares the directory cooldown with every reader of the device directory', async () => {
    try {
      mocks.netFetch.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'rate limited' }), {
        status: 429,
        headers: { 'Retry-After': '60' },
      }));
      await expect(remoteLocalAgentModels(() => true)).resolves.toEqual([]);
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);

      await expect(remoteLocalAgentModels(() => true)).resolves.toEqual([]);
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
    } finally {
      __resetDirectoryThrottleForTests();
    }
  });

  it('keeps the Agent-Net device-list read inside the shared directory cooldown', async () => {
    try {
      mocks.netFetch.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'rate limited' }), {
        status: 429, headers: { 'Retry-After': '60' },
      }));
      await expect(officialDeviceListFetch({ timeoutMs: 10_000 })).rejects.toMatchObject({ statusCode: 429 });
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
      await expect(officialDeviceListFetch({ timeoutMs: 10_000 })).rejects.toMatchObject({ statusCode: 429 });
      await expect(remoteLocalAgentModels(() => true)).resolves.toEqual([]);
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
    } finally {
      __resetDirectoryThrottleForTests();
    }
  });

  it('keeps official requests on the official endpoint with the account token while a relay is active', async () => {
    mocks.relay = {
      baseUrl: 'http://192.168.1.20:47820', credential: 'relay-credential', role: 'member',
      relayId: 'r', name: 'Home', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43),
    };
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ getUrl: 'https://oss.invalid/o' }), { status: 200 }));
    await officialDeviceLinkApiFetch('/api/device-link/media/presign-get', { method: 'POST', body: { key: 'k' } });
    expect(lastRequest()).toEqual({
      url: 'https://device-link.official.invalid/api/device-link/media/presign-get',
      authorization: 'Bearer account-access-token',
    });
  });

  it('sends the relay credential, never the account token, and keeps the Cindy session on a relay 401', async () => {
    mocks.relay = {
      baseUrl: 'http://192.168.1.20:47820',
      credential: 'relay-credential',
      role: 'member',
      relayId: 'r',
      name: 'Home',
      deviceId: 'pc',
      signingSeed: 'A'.repeat(43),
      ownerPublicKey: 'A'.repeat(43),
    };
    mocks.netFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'nope' } }), { status: 401 }),
    );

    await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 401 });

    expect(mocks.netFetch).toHaveBeenCalledTimes(1);
    expect(lastRequest()).toEqual({
      url: 'http://192.168.1.20:47820/api/device-link/devices',
      authorization: 'CindyRelay relay-credential',
    });
    expect(JSON.stringify(mocks.netFetch.mock.calls)).not.toContain('account-access-token');
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.invalidateSession).not.toHaveBeenCalled();
  });

  it('keeps an official retry on official endpoints when the selected relay changes during refresh', async () => {
    mocks.netFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ devices: [] }), { status: 200 }));
    mocks.refresh.mockImplementationOnce(async () => {
      mocks.relay = {
        baseUrl: 'http://192.168.1.20:47820', credential: 'relay-credential', role: 'member',
        relayId: 'r', name: 'Home', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43),
      };
      mocks.officialBase = 'https://device-link.new-region.invalid';
      return true;
    });

    await expect(deviceLinkApiFetch('/api/device-link/devices')).resolves.toEqual({ devices: [] });

    expect(mocks.netFetch.mock.calls.map(([url, init]) => ({
      url, authorization: (init as { headers: Record<string, string> }).headers.Authorization,
    }))).toEqual([
      { url: 'https://device-link.official.invalid/api/device-link/devices', authorization: 'Bearer account-access-token' },
      { url: 'https://device-link.new-region.invalid/api/device-link/devices', authorization: 'Bearer account-access-token' },
    ]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateSession).not.toHaveBeenCalled();
  });

  it("rechecks the refreshed endpoint's directory cooldown before the retry hop", async () => {
    try {
      recordDirectoryRetryDeadline('owner-a', 'https://device-link.new-region.invalid', Date.now() + 60_000);
      mocks.netFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 }),
      );
      mocks.refresh.mockImplementationOnce(async () => {
        mocks.officialBase = 'https://device-link.new-region.invalid';
        return true;
      });

      await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 429 });

      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
      expect(mocks.invalidateSession).not.toHaveBeenCalled();
    } finally {
      __resetDirectoryThrottleForTests();
    }
  });

  it('rechecks the new account cooldown when the account changes during refresh', async () => {
    recordDirectoryRetryDeadline('owner-b', 'https://device-link.official.invalid', Date.now() + 60_000);
    mocks.netFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 }),
    );
    mocks.refresh.mockImplementationOnce(async () => {
      mocks.scope = 'owner-b';
      return true;
    });

    await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 429 });

    expect(mocks.netFetch).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateSession).not.toHaveBeenCalled();
  });

  describe('directory cooldown gate (REST 腿)', () => {
    const limited = () => new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'rate limited' } }), {
      status: 429,
      headers: { 'Retry-After': '60' },
    });

    it('窗口内不再发物理读', async () => {
      mocks.netFetch.mockResolvedValueOnce(limited());
      await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 429 });
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
      await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 429 });
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
    });

    it('换中转后不继承上一个中转的限流期限', async () => {
      mocks.relay = {
        baseUrl: 'http://relay-a.test.invalid', credential: 'relay-credential', role: 'member',
        relayId: 'r', name: 'Home', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43),
      };
      mocks.netFetch.mockResolvedValueOnce(limited()).mockResolvedValue(new Response(JSON.stringify({ devices: [] }), { status: 200 }));
      await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 429 });
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
      mocks.relay = { ...mocks.relay, baseUrl: 'http://relay-b.test.invalid' };
      await expect(deviceLinkApiFetch('/api/device-link/devices')).resolves.toEqual({ devices: [] });
      expect(mocks.netFetch).toHaveBeenCalledTimes(2);
    });

    it('中转来回切后回到原中转,原中转的限流期限仍然有效', async () => {
      const relayOf = (base: string) => ({
        baseUrl: base, credential: 'relay-credential', role: 'member' as const,
        relayId: 'r', name: 'Home', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43),
      });
      mocks.relay = relayOf('http://relay-a.test.invalid');
      mocks.netFetch.mockResolvedValueOnce(limited()).mockResolvedValueOnce(limited());
      await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 429 });
      mocks.relay = relayOf('http://relay-b.test.invalid');
      await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 429 });
      expect(mocks.netFetch).toHaveBeenCalledTimes(2);
      mocks.relay = relayOf('http://relay-a.test.invalid');
      await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 429 });
      expect(mocks.netFetch).toHaveBeenCalledTimes(2);
    });

    it('同账号只 bump 代次后,限流期限仍然拦得住', async () => {
      mocks.netFetch.mockResolvedValueOnce(limited());
      await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 429 });
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
      mocks.scope = 'owner-a:generation-2';
      await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 429 });
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the official relay on the account token', async () => {
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ devices: [] }), { status: 200 }));

    await expect(deviceLinkApiFetch('/api/device-link/devices')).resolves.toEqual({ devices: [] });

    expect(lastRequest()).toEqual({
      url: 'https://device-link.official.invalid/api/device-link/devices',
      authorization: 'Bearer account-access-token',
    });
  });

  const v2Peer = (deviceId: string, online = true, enabled = true) => ({
    certificate: { deviceId }, name: deviceId, platform: 'darwin', online,
    remoteControlEnabled: enabled,
  });
  const legacyPeer = (deviceId: string, online = false) => ({
    deviceId, name: deviceId, platform: 'darwin', online, remoteControlEnabled: online, isSelf: false,
  });

  it.each(['official', 'private'])('merges %s V2 presence with V1-only peers and preserves explicit control-off', async route => {
    mocks.v2Active = true;
    if (route === 'private') mocks.relay = {
      baseUrl: 'http://192.168.1.20:47820', credential: 'relay-credential', role: 'member',
      relayId: 'r', name: 'Home', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43),
    };
    mocks.v2Directory.mockResolvedValue([v2Peer('v2'), v2Peer('off', true, false), v2Peer('legacy', false)]);
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ devices: [
      legacyPeer('v2'), legacyPeer('off', true), legacyPeer('legacy', true), legacyPeer('neighbour'),
    ] }), { status: 200 }));
    const result = await deviceLinkApiFetch<{ devices: Array<{ deviceId: string; online: boolean; remoteControlEnabled: boolean }> }>('/api/device-link/devices');
    expect(result.devices.map(({ deviceId, online, remoteControlEnabled }) => ({ deviceId, online, remoteControlEnabled }))).toEqual([
      { deviceId: 'v2', online: true, remoteControlEnabled: true },
      { deviceId: 'off', online: true, remoteControlEnabled: false },
      { deviceId: 'legacy', online: true, remoteControlEnabled: true },
      { deviceId: 'neighbour', online: false, remoteControlEnabled: false },
    ]);
    expect(lastRequest().authorization).toBe(route === 'private' ? 'CindyRelay relay-credential' : 'Bearer account-access-token');
    if (route === 'private') expect(mocks.getAccessToken).not.toHaveBeenCalled();
  });

  it('reads encrypted-only presence without depending on a legacy directory', async () => {
    mocks.v2Active = true; mocks.onlyEncrypted = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('v2'), v2Peer('off', false, false)]);
    await expect(deviceLinkApiFetch('/api/device-link/devices')).resolves.toMatchObject({ devices: [
      { deviceId: 'v2', online: true }, { deviceId: 'off', online: false, remoteControlEnabled: false },
    ] });
    expect(mocks.netFetch).not.toHaveBeenCalled();
    mocks.v2Active = false;
    await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toThrow('AGENT_NET_ENCRYPTED_IDENTITY_REQUIRED');
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it.each(['owner', 'route', 'selection'])('discards an in-flight V2 directory after %s changes', async change => {
    mocks.v2Active = true;
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ devices: [] }), { status: 200 }));
    mocks.v2Directory.mockImplementation(async () => {
      if (change === 'owner') mocks.scope = 'owner-b';
      if (change === 'selection') mocks.selection = 'route-b';
      if (change === 'route') mocks.relay = { relayId: 'other' } as NonNullable<typeof mocks.relay>;
      return [v2Peer('old-owner-only')];
    });
    await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
  });

  it('keeps V2 discovery working through a transient V1 failure but does not mask a denial', async () => {
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('v2')]);
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE' } }), { status: 503 }));
    await expect(deviceLinkApiFetch('/api/device-link/devices')).resolves.toMatchObject({ devices: [{ deviceId: 'v2', online: true }] });
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'FORBIDDEN' } }), { status: 403 }));
    await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toMatchObject({ statusCode: 403 });
  });

  it('retains legacy discovery during a transient V2 outage but never ignores an untrusted directory', async () => {
    mocks.v2Active = true;
    mocks.netFetch.mockImplementation(async () => new Response(JSON.stringify({ devices: [legacyPeer('legacy', true)] }), { status: 200 }));
    mocks.v2Directory.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }));
    await expect(deviceLinkApiFetch('/api/device-link/devices')).resolves.toMatchObject({ devices: [{ deviceId: 'legacy', online: true }] });
    mocks.v2Directory.mockRejectedValue(new Error('UNTRUSTED_DIRECTORY'));
    await expect(deviceLinkApiFetch('/api/device-link/devices')).rejects.toThrow('UNTRUSTED_DIRECTORY');
  });
  it.each([
    ['official', true, 'after'], ['official', false, 'after'],
    ['private', true, 'after'], ['official', true, null],
  ] as const)('keeps %s rename consistent across Agent-Net toggles (online=%s, name=%s)', async (route, online, name) => {
    let legacyName = 'before', encryptedName = 'before';
    mocks.v2Active = true;
    if (route === 'private') {
      mocks.hasV2 = true;
      mocks.relay = { baseUrl: 'http://192.168.1.20:47820', credential: 'relay-credential', role: 'owner',
        relayId: 'r', name: 'Home', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43) };
    }
    mocks.v2Directory.mockImplementation(async () => [{ ...v2Peer('pc', online), name: encryptedName }]);
    mocks.v2Request.mockImplementation(async (_method, _path, body) => {
      encryptedName = body.name ?? 'system-name';
      return {};
    });
    mocks.netFetch.mockImplementation(async (_url, init) => {
      if (init.method === 'PATCH') {
        legacyName = JSON.parse(init.body).name ?? 'system-name';
        return new Response('{}', { status: 200 });
      }
      return new Response(JSON.stringify({ devices: [{ ...legacyPeer('pc', true), isSelf: true, name: legacyName }] }), { status: 200 });
    });
    await deviceLinkApiFetch('/api/device-link/devices/pc', { method: 'PATCH', body: { name } });
    const names = [];
    for (const enabled of [true, false, true]) {
      mocks.v2Active = enabled;
      const result = await deviceLinkApiFetch<{ devices: { name: string }[] }>('/api/device-link/devices');
      names.push(result.devices[0].name);
    }
    expect(names).toEqual(Array(3).fill(name ?? 'system-name'));
    expect(mocks.v2Request).toHaveBeenCalledExactlyOnceWith('PATCH', '/devices/pc', { name });
  });

  it.each(['PATCH', 'DELETE'] as const)('syncs an official %s without revoking V2 before legacy deletion succeeds', async method => {
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('peer/space')]);
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ deviceId: 'peer/space', deleted: true }), { status: 200 }));
    const body = method === 'PATCH' ? { name: 'Updated' } : undefined;
    await deviceLinkApiFetch('/api/device-link/devices/peer%2Fspace', { method, body });
    expect(mocks.v2Request).toHaveBeenCalledExactlyOnceWith(method, '/devices/peer%2Fspace', body);
    if (method === 'PATCH') expect(mocks.v2Request.mock.invocationCallOrder[0]).toBeLessThan(mocks.netFetch.mock.invocationCallOrder[0]);
    else expect(mocks.v2Request.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.netFetch.mock.invocationCallOrder[0]);
    expect(lastRequest().authorization).toBe('Bearer account-access-token');
  });

  it('revokes a member with the management identity while the local transport is disabled', async () => {
    mocks.v2Directory.mockResolvedValue([v2Peer('peer')]);
    mocks.netFetch.mockResolvedValue(Response.json({ deviceId: 'peer', deleted: true }));
    await deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' });
    expect(mocks.v2Request).toHaveBeenCalledExactlyOnceWith('DELETE', '/devices/peer', undefined);
    expect(mocks.v2Active).toBe(false);
  });

  it('keeps the legacy device when the management identity cannot be loaded', async () => {
    mocks.removalClient.mockRejectedValue(new Error('AGENT_NET_IDENTITY_UNREADABLE'));
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' })).rejects.toThrow('AGENT_NET_IDENTITY_UNREADABLE');
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'missing'] as const)('preserves legacy management when V2 is %s', async state => {
    mocks.v2Active = state === 'missing';
    mocks.v2Directory.mockResolvedValue([]);
    mocks.netFetch.mockResolvedValue(new Response('{}', { status: 200 }));
    await deviceLinkApiFetch('/api/device-link/devices/legacy-peer', { method: 'PATCH', body: { name: 'Updated' } });
    expect(mocks.v2Request).not.toHaveBeenCalled();
    expect(mocks.netFetch).toHaveBeenCalledTimes(1);
  });

  it.each(['directory', 'mutation'] as const)('does not hide an official V2 %s failure with a legacy success', async stage => {
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('peer')]);
    const failure = Object.assign(new Error('unavailable'), { status: 503 });
    (stage === 'directory' ? mocks.v2Directory : mocks.v2Request).mockRejectedValue(failure);
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'PATCH', body: { name: 'Updated' } })).rejects.toBe(failure);
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it.each(['PATCH', 'DELETE'] as const)('reports the actual V2 state when a legacy %s fails', async method => {
    let v2Name = 'before', revoked = false;
    mocks.v2Active = true;
    mocks.v2Directory.mockImplementation(async () => revoked ? [] : [{ ...v2Peer('peer', true), name: v2Name }]);
    mocks.v2Request.mockImplementation(async () => {
      if (method === 'DELETE') revoked = true;
      else v2Name = 'after';
      return {};
    });
    mocks.netFetch.mockImplementation(async (_url, init) => init.method === method
      ? new Response(JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE' } }), { status: 503 })
      : new Response(JSON.stringify({ devices: [{ ...legacyPeer('peer', true), name: 'before' }] })));
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method, body: method === 'PATCH' ? { name: 'after' } : undefined }))
      .rejects.toMatchObject({ statusCode: 503 });
    expect(mocks.v2Request).toHaveBeenCalledTimes(method === 'PATCH' ? 1 : 0);
    const result = await deviceLinkApiFetch<{ devices: { deviceId: string; name: string }[] }>('/api/device-link/devices');
    expect(result.devices).toMatchObject([{ deviceId: 'peer', name: method === 'PATCH' ? 'after' : 'before' }]);
    expect(revoked).toBe(false);
  });

  it('does not revoke V2 when the legacy service rejects an online deletion', async () => {
    let revoked = false;
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('peer')]);
    mocks.v2Request.mockImplementation(async () => { revoked = true; return {}; });
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'ALREADY_EXISTS' } }), { status: 409 }));
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(revoked).toBe(false);
    expect(mocks.v2Request).not.toHaveBeenCalled();
  });

  it.each([
    { deviceId: 'peer', deleted: false }, { deviceId: 'other', deleted: true },
  ])('does not revoke V2 without confirmation for the requested legacy target: %j', async reply => {
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('peer')]);
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify(reply)));
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' })).resolves.toEqual(reply);
    expect(mocks.v2Request).not.toHaveBeenCalled();
  });

  it('reports a V2 deletion failure after legacy deletion without hiding the remaining encrypted row', async () => {
    let legacyDeleted = false;
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('peer')]);
    mocks.v2Request.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }));
    mocks.netFetch.mockImplementation(async (_url, init) => {
      if (init.method === 'DELETE') {
        legacyDeleted = true;
        return new Response(JSON.stringify({ deviceId: 'peer', deleted: true }));
      }
      return new Response(JSON.stringify({ devices: [] }));
    });
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' })).rejects.toMatchObject({ status: 503 });
    expect(legacyDeleted).toBe(true);
    const listed = await deviceLinkApiFetch<{ devices: { deviceId: string }[] }>('/api/device-link/devices');
    expect(listed.devices).toMatchObject([{ deviceId: 'peer' }]);
  });

  it('removes an official V2-only member when legacy deletion confirms NOT_FOUND', async () => {
    let revoked = false;
    mocks.v2Active = true;
    mocks.onlyEncrypted = true;
    mocks.v2Directory.mockImplementation(async () => revoked ? [] : [v2Peer('peer')]);
    mocks.v2Request.mockImplementation(async () => { revoked = true; return { deviceId: 'peer', deleted: true }; });
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404 }));
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' }))
      .resolves.toEqual({ deviceId: 'peer', deleted: true });
    expect(mocks.v2Request).toHaveBeenCalledExactlyOnceWith('DELETE', '/devices/peer', undefined);
    expect(revoked).toBe(true);
    const listed = await deviceLinkApiFetch<{ devices: unknown[] }>('/api/device-link/devices');
    expect(listed.devices).toEqual([]);
  });

  it('preserves a V2-only member and the actual V2 failure after legacy NOT_FOUND', async () => {
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('peer')]);
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404 }));
    const failure = Object.assign(new Error('V2 unavailable'), { status: 503 });
    mocks.v2Request.mockRejectedValue(failure);
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' })).rejects.toBe(failure);
  });

  it.each([
    [404, 'NOT_FOUND', false], [404, 'OTHER_ERROR', true],
    [403, 'PERMISSION_DENIED', true], [409, 'ALREADY_EXISTS', true],
    [503, 'SERVICE_UNAVAILABLE', true],
  ] as const)('does not bypass legacy %s/%s (V2 member=%s)', async (status, code, member) => {
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue(member ? [v2Peer('peer')] : []);
    mocks.netFetch.mockResolvedValue(new Response(JSON.stringify({ error: { code } }), { status }));
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' })).rejects.toMatchObject({ statusCode: status });
    expect(mocks.v2Request).not.toHaveBeenCalled();
  });

  it('does not revoke V2 if ownership changes before a legacy NOT_FOUND reply', async () => {
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('peer')]);
    mocks.netFetch.mockImplementation(async () => {
      mocks.scope = 'owner-b';
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404 });
    });
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' })).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
    expect(mocks.v2Request).not.toHaveBeenCalled();
  });

  it('does not revoke V2 after the owner changes during legacy deletion', async () => {
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('peer')]);
    mocks.netFetch.mockImplementation(async () => {
      mocks.scope = 'owner-b';
      return new Response(JSON.stringify({ deviceId: 'peer', deleted: true }));
    });
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' })).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
    expect(mocks.v2Request).not.toHaveBeenCalled();
  });

  it.each(['PATCH', 'DELETE'] as const)('does not claim V1-only %s succeeded when V2 membership is unknown', async method => {
    mocks.v2Active = true;
    mocks.v2Directory.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }));
    mocks.netFetch.mockResolvedValue(new Response('{}'));
    await expect(deviceLinkApiFetch('/api/device-link/devices/legacy-peer', { method, body: { name: 'after' } }))
      .rejects.toMatchObject({ status: 503 });
    expect(mocks.netFetch).not.toHaveBeenCalled();
    expect(mocks.v2Request).not.toHaveBeenCalled();
  });

  it.each(['owner', 'endpoint', 'route', 'selection'] as const)('stops official management after %s changes during directory load', async change => {
    mocks.v2Active = true;
    mocks.v2Directory.mockImplementation(async () => {
      if (change === 'owner') mocks.scope = 'owner-b';
      if (change === 'endpoint') mocks.officialBase = 'https://other-region.invalid';
      if (change === 'route') mocks.relay = { relayId: 'other' } as NonNullable<typeof mocks.relay>;
      if (change === 'selection') mocks.selection = 'route-b';
      return [v2Peer('peer')];
    });
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'PATCH', body: { name: 'Updated' } })).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
    expect(mocks.v2Request).not.toHaveBeenCalled();
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it('does not start the legacy mutation after an owner change during a V2 write', async () => {
    mocks.v2Active = true;
    mocks.v2Directory.mockResolvedValue([v2Peer('peer')]);
    mocks.v2Request.mockImplementation(async () => { mocks.scope = 'owner-b'; return {}; });
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'PATCH', body: { name: 'Updated' } })).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
    expect(mocks.v2Request).toHaveBeenCalledTimes(1);
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it('requires an encrypted identity when the official encrypted-only setting has no client', async () => {
    mocks.onlyEncrypted = true;
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'PATCH', body: { name: 'Updated' } })).rejects.toThrow('AGENT_NET_ENCRYPTED_IDENTITY_REQUIRED');
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });
  it.each(['owner', 'selection'] as const)('captures the original %s before async preparation', async change => {
    const pending = deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'PATCH', body: { name: 'Updated' } });
    if (change === 'owner') mocks.scope = 'owner-b';
    else mocks.selection = 'route-b';
    await expect(pending).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
    expect(mocks.v2Request).not.toHaveBeenCalled();
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it.each(['owner', 'endpoint'] as const)('rejects a legacy retry after %s changes during token refresh', async change => {
    mocks.netFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 }));
    mocks.refresh.mockImplementationOnce(async () => {
      if (change === 'owner') mocks.scope = 'owner-b';
      else mocks.officialBase = 'https://other-region.invalid';
      return true;
    });
    await expect(deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'PATCH', body: { name: 'Updated' } })).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
    expect(mocks.netFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a V2-only shared relay management request off the legacy endpoint', async () => {
    mocks.relay = { baseUrl: 'http://192.168.1.20:47820', credential: '', role: 'member',
      relayId: 'r', name: 'Shared', deviceId: 'pc', signingSeed: 'A'.repeat(43), ownerPublicKey: 'A'.repeat(43) };
    await deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'PATCH', body: { name: null } });
    expect(mocks.v2Request).toHaveBeenCalledExactlyOnceWith('PATCH', '/devices/peer', { name: null });
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it('preserves V1 custom device names over uncustomized V2 hostnames and backfills V2 once', async () => {
    mocks.v2Active = true;
    const legacyRows = [
      { deviceId: 'pc', name: '主开发机', selfName: 'MAC-SELF', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: true },
      { deviceId: 'win-box', name: '编译机', selfName: 'WIN-HOST', platform: 'win32', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: false },
      { deviceId: 'renamed-before-online', name: '测试机', selfName: null, platform: 'linux', appVersion: '1', lastSeenAt: null, online: false, busy: false, remoteControlEnabled: false, isSelf: false },
      { deviceId: 'v2-renamed', name: '旧名', selfName: 'V2-HOST', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: false },
      { deviceId: 'default-host', name: 'OLD-HOST', selfName: 'OLD-HOST', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: false },
    ];
    const v2Rows = [
      { certificate: { deviceId: 'win-box' }, name: 'WIN-HOST', selfName: 'WIN-HOST', platform: 'win32', online: true, remoteControlEnabled: true, capabilities: [] },
      { certificate: { deviceId: 'pc' }, name: 'MAC-SELF', selfName: 'MAC-SELF', platform: 'darwin', online: true, remoteControlEnabled: true, capabilities: [] },
      { certificate: { deviceId: 'renamed-before-online' }, name: 'LINUX-HOST', selfName: 'LINUX-HOST', platform: 'linux', online: false, remoteControlEnabled: false, capabilities: [] },
      { certificate: { deviceId: 'v2-renamed' }, name: '新名', selfName: 'V2-HOST', platform: 'darwin', online: true, remoteControlEnabled: true, capabilities: [] },
      { certificate: { deviceId: 'default-host' }, name: 'NEW-HOST', selfName: 'NEW-HOST', platform: 'darwin', online: true, remoteControlEnabled: true, capabilities: [] },
    ];
    mocks.netFetch.mockImplementation(async () => new Response(JSON.stringify({ devices: legacyRows }), { status: 200 }));
    mocks.v2Directory.mockResolvedValue(v2Rows);

    const first = await deviceLinkApiFetch<{ devices: Array<{ deviceId: string; name: string; selfName?: string | null }> }>('/api/device-link/devices');
    const byId = new Map(first.devices.map(d => [d.deviceId, d]));
    expect(byId.get('pc')).toMatchObject({ name: '主开发机', selfName: 'MAC-SELF' });
    expect(byId.get('win-box')).toMatchObject({ name: '编译机', selfName: 'WIN-HOST' });
    expect(byId.get('renamed-before-online')).toMatchObject({ name: '测试机', selfName: 'LINUX-HOST' });
    expect(byId.get('v2-renamed')).toMatchObject({ name: '新名', selfName: 'V2-HOST' });
    expect(byId.get('default-host')).toMatchObject({ name: 'NEW-HOST', selfName: 'NEW-HOST' });

    await vi.waitFor(() => expect(mocks.v2Request).toHaveBeenCalledTimes(3));
    expect(mocks.v2Request.mock.calls).toEqual([
      ['PATCH', '/devices/pc', { name: '主开发机' }],
      ['PATCH', '/devices/win-box', { name: '编译机' }],
      ['PATCH', '/devices/renamed-before-online', { name: '测试机' }],
    ]);

    await deviceLinkApiFetch('/api/device-link/devices');
    await Promise.resolve();
    expect(mocks.v2Request).toHaveBeenCalledTimes(3);
  });

  it('preserves remembered custom names only for a surviving V2 leg, not over a fresh V1 partial read', async () => {
    mocks.v2Active = true;
    mocks.netFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      devices: [{ deviceId: 'win-box', name: '编译机', selfName: 'WIN-HOST', platform: 'win32', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: false }],
    }), { status: 200 }));
    mocks.v2Directory.mockResolvedValue([
      { certificate: { deviceId: 'win-box' }, name: 'WIN-HOST', selfName: 'WIN-HOST', platform: 'win32', online: true, remoteControlEnabled: true, capabilities: [] },
    ]);
    await deviceLinkApiFetch('/api/device-link/devices');

    mocks.netFetch.mockRejectedValueOnce(new TypeError('network down'));
    const partialV2 = await deviceLinkApiFetch<{ devices: Array<{ deviceId: string; name: string }>; partial?: boolean }>('/api/device-link/devices');
    expect(partialV2.partial).toBe(true);
    expect(partialV2.devices).toEqual([expect.objectContaining({ deviceId: 'win-box', name: '编译机' })]);

    mocks.netFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      devices: [{ deviceId: 'win-box', name: 'WIN-HOST', selfName: 'WIN-HOST', platform: 'win32', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: false }],
    }), { status: 200 }));
    mocks.v2Directory.mockRejectedValueOnce(Object.assign(new Error('relay busy'), { status: 503 }));
    const partialV1 = await deviceLinkApiFetch<{ devices: Array<{ deviceId: string; name: string }>; partial?: boolean }>('/api/device-link/devices');
    expect(partialV1.partial).toBe(true);
    expect(partialV1.devices).toEqual([expect.objectContaining({ deviceId: 'win-box', name: 'WIN-HOST' })]);
  });

  it('waits for an in-flight backfill on the same device before sending an explicit PATCH', async () => {
    mocks.v2Active = true;
    const events: string[] = [];
    let finishBackfill!: () => void;
    mocks.v2Request
      .mockImplementationOnce((_method, _path, body) => new Promise((resolve) => {
        events.push(`start:${JSON.stringify(body)}`);
        finishBackfill = () => {
          events.push(`end:${JSON.stringify(body)}`);
          resolve({});
        };
      }))
      .mockImplementationOnce(async (_method, _path, body) => {
        events.push(`start:${JSON.stringify(body)}`);
        return {};
      });
    mocks.netFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        devices: [{ deviceId: 'win-box', name: '旧自定义名', selfName: 'WIN-HOST', platform: 'win32', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: false }],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ deviceId: 'win-box', name: '新名称' }), { status: 200 }));
    mocks.v2Directory.mockResolvedValue([
      { certificate: { deviceId: 'win-box' }, name: 'WIN-HOST', selfName: 'WIN-HOST', platform: 'win32', online: true, remoteControlEnabled: true, capabilities: [] },
    ]);

    await deviceLinkApiFetch('/api/device-link/devices');
    await vi.waitFor(() => expect(events).toEqual(['start:{"name":"旧自定义名"}']));

    const explicitRename = deviceLinkApiFetch('/api/device-link/devices/win-box', { method: 'PATCH', body: { name: '新名称' } });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['start:{"name":"旧自定义名"}']);

    finishBackfill();
    await explicitRename;
    expect(events).toEqual([
      'start:{"name":"旧自定义名"}',
      'end:{"name":"旧自定义名"}',
      'start:{"name":"新名称"}',
    ]);
  });

  it('does not backfill a stale V1 custom name after a concurrent rename/clear starts', async () => {
    mocks.v2Active = true;
    let resolveLegacy!: (response: Response) => void;
    mocks.netFetch
      .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveLegacy = resolve; }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ deviceId: 'win-box', name: 'WIN-HOST', manualName: null }), { status: 200 }));
    mocks.v2Directory.mockResolvedValue([
      { certificate: { deviceId: 'win-box' }, name: 'WIN-HOST', selfName: 'WIN-HOST', platform: 'win32', online: true, remoteControlEnabled: true, capabilities: [] },
    ]);

    const inflightRead = deviceLinkApiFetch('/api/device-link/devices');
    await Promise.resolve();
    await deviceLinkApiFetch('/api/device-link/devices/win-box', { method: 'PATCH', body: { name: null } });
    expect(mocks.v2Request).toHaveBeenCalledExactlyOnceWith('PATCH', '/devices/win-box', { name: null });

    resolveLegacy(new Response(JSON.stringify({
      devices: [{ deviceId: 'win-box', name: '旧自定义名', selfName: 'WIN-HOST', platform: 'win32', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, isSelf: false }],
    }), { status: 200 }));
    await inflightRead;
    await Promise.resolve();
    expect(mocks.v2Request).toHaveBeenCalledTimes(1);
  });

});
