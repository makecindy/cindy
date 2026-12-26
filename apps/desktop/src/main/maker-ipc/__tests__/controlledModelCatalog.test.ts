import { describe, expect, it, vi } from 'vitest';
import { CONTROLLED_SOURCE_ADMISSION_REUSE_MS, CONTROLLED_SOURCE_READ_TIMEOUT_MS, createControlledModelCatalogReader, type ControlledModelCatalogDeps } from '../controlledModelCatalog.js';
import { isDeviceUnresponsiveRemoteError, isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { REMOTE_AGENT_INVOKE_TIMEOUT_MS } from '@cindy/device-link';
import { invokeModelCatalog } from '../../../renderer/lib/invokeModelCatalog';
import { CONTROLLED_MODEL_CATALOG_RETRY_SHARE, modelCatalogKey } from '../../../shared/controlledModelCatalog';
import { extractIpcError } from '../../../shared/ipcError';

function fixture(assertReceivedShareNotRemoved: ControlledModelCatalogDeps['assertReceivedShareNotRemoved'] = null) {
  const locations = vi.fn<ControlledModelCatalogDeps['locations']>(async () => ({ status: 'complete', locations: [
    { agentDeviceId: 'device-a', name: 'A' },
    { agentDeviceId: 'share:b-only', name: 'Provider · Owner' },
  ] }));
  const invoke = vi.fn<ControlledModelCatalogDeps['invoke']>().mockResolvedValue({ ok: true, result: { providers: [{ id: 'a-provider' }] } });
  const assertOwner = vi.fn();
  const assertCaller = vi.fn();
  const isAccessRevokedByPeer = vi.fn((_id: string) => false);
  const retryShareDirectory = vi.fn<ControlledModelCatalogDeps['retryShareDirectory']>(async () => ({ receivedChangeSequence: 4 }));
  return { locations, invoke, assertOwner, assertCaller, isAccessRevokedByPeer, retryShareDirectory,
    read: createControlledModelCatalogReader({ assertReceivedShareNotRemoved, locations, invoke, retryShareDirectory, assertCaller, isAccessRevokedByPeer, captureOwner: () => assertOwner }) };
}
const request = (agentDeviceId = 'device-a') => ({
  op: 'read', agentDeviceId, channel: 'maker:provider:list', args: [],
});

describe('controlled model catalogs', () => {
  it.each(['REMOTE_AGENT_SHARE_PAUSED', 'REMOTE_AGENT_SHARE_REMOVED', 'REMOTE_AGENT_SHARE_UNAVAILABLE'])(
    'checks the saved plugin route before forwarding and before publishing after %s', async code => {
      let active = false;
      const share = 'share:b-only';
      const check = vi.fn((id: string, pluginDevice?: string) => {
        if (!active && id === 'b-only' && pluginDevice === share) throw new Error(`[${code}] unavailable`);
      });
      const f = fixture(check);
      const list = { ...request(share), channel: 'maker:list-plugin-engines' };
      f.locations.mockResolvedValueOnce({ status: 'complete', locations: [] });
      await expect(f.read(list)).rejects.toThrow(code);
      expect(f.invoke).not.toHaveBeenCalled();
      active = true;
      f.invoke.mockImplementationOnce(async () => {
        active = false;
        return { ok: true, result: [] };
      });
      await expect(f.read(list)).rejects.toThrow(code);
      expect(f.invoke).toHaveBeenCalledOnce();
      await f.read(request(share));
      expect(check).toHaveBeenLastCalledWith('b-only');
      active = true;
      f.invoke.mockResolvedValue({ ok: true, result: [] });
      await expect(f.read(list)).resolves.toEqual([]);
    },
  );
  it('rejects a revoked device despite cached admission, keeps shares and accepts renewed access', async () => {
    const f = fixture();
    await f.read({ op: 'locations' });
    f.isAccessRevokedByPeer.mockImplementation(id => id === 'device-a');
    await expect(f.read(request())).rejects.toThrow('DEVICE_LINK_ACCESS_REVOKED');
    expect(f.invoke).not.toHaveBeenCalled();
    await expect(f.read(request('share:b-only'))).resolves.toHaveProperty('providers');
    f.isAccessRevokedByPeer.mockReturnValue(false);
    await expect(f.read(request())).resolves.toHaveProperty('providers');
    f.invoke.mockImplementationOnce(async () => {
      f.isAccessRevokedByPeer.mockReturnValue(true);
      return { ok: true, result: { providers: [] } };
    });
    await expect(f.read(request())).rejects.toThrow('DEVICE_LINK_ACCESS_REVOKED');
  });
  it('recovers a task-host share before ordinary discovery without forwarding extra calls', async () => {
    const f = fixture();
    f.locations.mockResolvedValue({ status: 'degraded', locations: [] });
    const retry = { op: CONTROLLED_MODEL_CATALOG_RETRY_SHARE, agentDeviceId: 'share:b-only' };
    await expect(f.read({ ...retry, agentDeviceId: 'device-a' })).rejects.toThrow('INVALID_PARAMS');
    f.assertCaller.mockImplementationOnce(() => { throw new Error('guest denied'); });
    await expect(f.read(retry)).rejects.toThrow('guest denied');
    expect(f.retryShareDirectory).not.toHaveBeenCalled();

    await expect(f.read(retry)).resolves.toEqual({ ok: true, receivedChangeSequence: 4 });
    expect(f.retryShareDirectory).toHaveBeenCalledExactlyOnceWith('share:b-only');
    expect(f.locations).not.toHaveBeenCalled();
    expect(f.invoke).not.toHaveBeenCalled();

    f.retryShareDirectory.mockImplementationOnce(async () => {
      f.assertOwner.mockImplementation(() => { throw new Error('account changed'); });
      return {};
    });
    await expect(f.read(retry)).rejects.toThrow('account changed');
  });

  it.each(['before read', 'after read'] as const)('keeps a degraded directory retryable %s', async phase => {
    const f = fixture();
    if (phase === 'before read') f.locations.mockResolvedValue({ status: 'degraded', locations: [] });
    else f.invoke.mockImplementation(async () => {
      f.locations.mockResolvedValue({ status: 'degraded', locations: [] });
      return { ok: true, result: { providers: [{ id: 'a-provider' }] } };
    });
    await expect(f.read(request())).rejects.toThrow('MODEL_VISIBILITY_NOT_READY');
    expect(f.invoke).toHaveBeenCalledTimes(phase === 'before read' ? 0 : 1);
    f.locations.mockResolvedValue({ status: 'complete', locations: [{ agentDeviceId: 'device-a', name: 'A' }] });
    f.invoke.mockResolvedValue({ ok: true, result: { providers: [{ id: 'a-provider' }] } });
    await expect(f.read(request())).resolves.toEqual({ providers: [{ id: 'a-provider' }] });
  });
  it('still reads an explicitly confirmed share during a degraded device lookup', async () => {
    const f = fixture();
    f.locations.mockResolvedValue({ status: 'degraded', locations: [{ agentDeviceId: 'share:b-only', name: 'Share' }] });
    await expect(f.read(request('share:b-only'))).resolves.toEqual({ providers: [{ id: 'a-provider' }] });
  });
  it.each([
    { code: 'IPC_ERROR', message: '[MODEL_VISIBILITY_NOT_READY] preparing', expected: 'MODEL_VISIBILITY_NOT_READY' },
    { code: 'MODEL_VISIBILITY_NOT_READY', message: 'preparing', expected: 'MODEL_VISIBILITY_NOT_READY' },
    { code: 'CHANNEL_NOT_ALLOWED', message: 'old source', expected: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' },
  ] as const)('preserves $expected across the task host', async ({ code, message, expected }) => {
    const f = fixture();
    f.invoke.mockResolvedValue({ ok: false, error: { code: code as never, message } });
    const error = await f.read(request()).catch(error => error);
    expect(extractIpcError(error)?.code).toBe(expected);
  });
  it.each([
    { channel: 'maker:get-capabilities', args: ['pi'], value: { availableModels: [{ id: 'custom', contextWindow: 128000 }], effortLevels: ['high'] } },
    { channel: 'maker:list-available-agents', args: [], value: ['pi', 'codex'] },
  ])('preserves the source response for $channel through the renderer and host readers', async ({ channel, args, value }) => {
    const f = fixture();
    f.invoke.mockResolvedValue({ ok: true, result: value });
    const link = { invoke: vi.fn(async (host: string, endpoint: string, payload: unknown[]) => {
      if (host !== 'device-b' || endpoint !== 'maker:model-catalog:read') throw new Error('wrong task host');
      return f.read(payload[0]);
    }) };
    await expect(invokeModelCatalog(link, modelCatalogKey('device-a', 'device-b')!, channel, args)).resolves.toEqual(value);
    expect(f.invoke).toHaveBeenCalledWith('device-a', channel, args, f.assertOwner);
  });

  it.each([
    { channel: 'maker:model-catalog:read', args: [{ op: 'locations' }] },
    { channel: 'maker:agent:status', args: ['cc'] },
    { channel: 'maker:get-capabilities', args: ['pi', { sessionId: 'other-task' }] },
    { channel: 'maker:list-available-agents', args: [{ deviceId: 'other-account' }] },
  ])('refuses recursive forwarding or unexpected arguments for $channel', async ({ channel, args }) => {
    const f = fixture();
    await expect(f.read({ ...request(), channel, args })).rejects.toThrow('INVALID_PARAMS');
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.locations).not.toHaveBeenCalled();
  });

  it('lists B sources including the controller and shares not received on A', async () => {
    const f = fixture();
    expect(await f.read({ op: 'locations' })).toEqual(await f.locations());
  });
  it.each(['device-a', 'share:b-only'])('reads %s through B without changing the execution identity', async id => {
    const f = fixture();
    expect(await f.read(request(id))).toEqual({ providers: [{ id: 'a-provider' }] });
    expect(f.invoke).toHaveBeenCalledWith(id, 'maker:provider:list', [], f.assertOwner);
  });
  it.each([
    ['share:b-only', true],
    ['device-a', false],
  ] as const)('projects a shared group read through B for %s', async (id, connected) => {
    const f = fixture();
    f.invoke.mockResolvedValue({ ok: true, result: { providers: [{ id: 'anthropic', connected: false, groupSize: 3 }] } });
    expect(await f.read(request(id))).toEqual({ providers: [{ id: 'anthropic', connected, groupSize: 3 }] });
  });
  it('rejects mutations and unknown sources without forwarding', async () => {
    const f = fixture();
    await expect(f.read({ ...request(), channel: 'maker:send' })).rejects.toThrow('INVALID_PARAMS');
    await expect(f.read({ ...request(), args: [{ remoteInvocationEnabled: true }] })).rejects.toThrow('INVALID_PARAMS');
    await expect(f.read(request('unknown'))).rejects.toThrow('PRECONDITION_FAILED');
    expect(f.invoke).not.toHaveBeenCalled();
  });
  it('preserves provider capability negotiation through the read-only gateway', async () => {
    const f = fixture();
    const args = [{ capabilities: ['provider-logo-kinds-v2'] }];
    await f.read({ ...request(), args });
    expect(f.invoke).toHaveBeenCalledWith('device-a', 'maker:provider:list', args, f.assertOwner);
  });
  it('forwards a live catalog check only for an authorized shared source', async () => {
    const f = fixture();
    const args = [{ liveShareCatalog: true }];
    await expect(f.read({ ...request(), args })).rejects.toThrow('INVALID_PARAMS');
    await expect(f.read({ ...request('share:missing'), args })).rejects.toThrow('PRECONDITION_FAILED');
    expect(f.invoke).not.toHaveBeenCalled();
    await expect(f.read({ ...request('share:b-only'), args })).resolves.toEqual({ providers: [{ id: 'a-provider' }] });
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith('share:b-only', 'maker:provider:list', args, f.assertOwner);
  });
  it('forwards anonymous group status only for an authorized share', async () => {
    const f = fixture();
    const args = [{ includeSharedGroupStatus: true }];
    f.invoke.mockResolvedValue({ ok: true, result: { providers: [{ id: 'anthropic', groupSize: 2,
      groupStatus: ['available', 'cooling'], runningTurns: 4 }] } });
    await expect(f.read({ ...request(), args })).rejects.toThrow('INVALID_PARAMS');
    expect(f.invoke).not.toHaveBeenCalled();
    await expect(f.read({ ...request('share:b-only'), args })).resolves.toEqual({ providers: [{
      id: 'anthropic', groupSize: 2, groupStatus: ['available', 'cooling'],
    }] });
    expect(f.invoke).toHaveBeenCalledWith('share:b-only', 'maker:provider:list', args, f.assertOwner);
  });
  it.each([
    { source: 'device-a', providers: ['acp-plugin:dsh:dsh', 'acp-plugin:agy:agy'] },
    { source: 'share:plugin', providers: ['acp-plugin:dsh:dsh'] },
    { source: 'share:builtin', providers: [], forwarded: false },
  ])('reads the plugin engines $source offers through B', async ({ source, providers, forwarded = true }) => {
    const f = fixture();
    f.locations.mockResolvedValue({ status: 'complete', locations: [
      { agentDeviceId: 'device-a', name: 'A' },
      { agentDeviceId: 'share:plugin', name: 'DSH · Owner', favoriteSource: {
        shareId: 'plugin', memberId: 'm1', providerId: 'acp-plugin:dsh:dsh', owner: { region: 'cn' } } },
      { agentDeviceId: 'share:builtin', name: 'Anthropic · Owner', favoriteSource: {
        shareId: 'builtin', memberId: 'm2', providerId: 'anthropic', owner: { region: 'cn' } } },
    ] });
    const engineView = (key: string) => ({
      key, providerId: `acp-plugin:${key}`, name: key, models: [{ id: 'm', displayName: 'M' }],
      availability: { state: 'available' }, remoteUse: { supported: true, shareSupported: true, enabled: true },
      ...(key === 'dsh:dsh' ? { hostToolsOnly: true } : {}),
      permissionModes: [], defaultPermissionMode: 'ask', reportsUsage: true,
    });
    f.invoke.mockResolvedValue({ ok: true, result: [engineView('dsh:dsh'), engineView('agy:agy'), { key: 'broken' }] });
    const link = { invoke: vi.fn(async (_host: string, _endpoint: string, payload: unknown[]) => f.read(payload[0])) };
    const engines = await invokeModelCatalog(link, modelCatalogKey(source, 'device-b')!, 'maker:list-plugin-engines', []) as Array<Record<string, unknown>>;
    expect(engines.map(engine => engine.providerId)).toEqual(providers);
    expect(engines.filter(engine => engine.hostToolsOnly === true).map(engine => engine.providerId))
      .toEqual(providers.filter(provider => provider === 'acp-plugin:dsh:dsh'));
    expect(engines.some(engine => 'reportsUsage' in engine)).toBe(false);
    expect(f.invoke).toHaveBeenCalledTimes(forwarded ? 1 : 0);
    await expect(f.read({ ...request(source), channel: 'maker:list-plugin-engines', args: [{}] })).rejects.toThrow('INVALID_PARAMS');
  });
  it('scrubs separate plugin engine account suffixes for shared sources while keeping own-device names intact', async () => {
    const f = fixture();
    const separateId = 'acp-plugin:agy:agy~abcd1234';
    f.locations.mockResolvedValue({ status: 'complete', locations: [
      { agentDeviceId: 'device-a', name: 'A' },
      { agentDeviceId: 'share:plugin-sep', name: 'Gemini', favoriteSource: {
        shareId: 'plugin-sep', memberId: 'm1', providerId: separateId, owner: { region: 'cn' } } },
    ] });
    f.invoke.mockResolvedValue({ ok: true, result: [{
      key: 'agy:agy~abcd1234', providerId: separateId, accountProviderOf: 'agy:agy',
      name: 'Google Gemini · Alice Smith', models: [{ id: 'm', displayName: 'M' }],
      availability: { state: 'available' }, remoteUse: { supported: true, shareSupported: true, enabled: true },
      permissionModes: [], defaultPermissionMode: 'ask',
    }] });
    const link = { invoke: vi.fn(async (_host: string, _endpoint: string, payload: unknown[]) => f.read(payload[0])) };
    const shared = await invokeModelCatalog(link, modelCatalogKey('share:plugin-sep', 'device-b')!, 'maker:list-plugin-engines', []) as Array<Record<string, unknown>>;
    expect(shared).toMatchObject([{ providerId: separateId, name: 'Google Gemini' }]);
    const own = await invokeModelCatalog(link, modelCatalogKey('device-a', 'device-b')!, 'maker:list-plugin-engines', []) as Array<Record<string, unknown>>;
    expect(own).toMatchObject([{ providerId: separateId, name: 'Google Gemini · Alice Smith' }]);
  });
  it('discards results after source revocation', async () => {
    const f = fixture();
    f.invoke.mockImplementation(async () => {
      f.locations.mockResolvedValue({ status: 'complete', locations: [] });
      return { ok: true, result: { providers: [{ id: 'a-provider' }] } };
    });
    await expect(f.read(request())).rejects.toThrow('PRECONDITION_FAILED');
  });
  it('discards results after account change and rejects guest callers', async () => {
    const f = fixture();
    f.invoke.mockImplementation(async () => {
      f.assertOwner.mockImplementation(() => { throw new Error('account changed'); });
      return { ok: true, result: { providers: [{ id: 'a-provider' }] } };
    });
    await expect(f.read(request())).rejects.toThrow('account changed');
    f.assertCaller.mockImplementation(() => { throw new Error('guest denied'); });
    await expect(f.read({ op: 'locations' })).rejects.toThrow('guest denied');
  });

  it.each([
    ['envelope timeout', { ok: false as const, error: { code: 'INVOKE_TIMEOUT' as const, message: 'no reply' } }, 'DEVICE_LINK_TIMEOUT'],
    ['envelope offline', { ok: false as const, error: { code: 'DEVICE_OFFLINE' as const, message: 'offline' } }, 'DEVICE_LINK_DEVICE_OFFLINE'],
    ['thrown link closed', Object.assign(new Error('[LINK_CLOSED] closed'), { code: 'LINK_CLOSED' }), 'DEVICE_LINK_NOT_CONNECTED'],
  ] as const)('keeps a %s from the source temporary for the controller', async (_label, failure, code) => {
    const f = fixture();
    if (failure instanceof Error) f.invoke.mockRejectedValue(failure);
    else f.invoke.mockResolvedValue(failure);
    const error = await f.read(request('share:b-only')).catch((caught: unknown) => caught);
    expect(extractIpcError(error)?.code).toBe(code);
    expect(isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error)).toBe(true);
  });

  it('still reports a refused source as unavailable', async () => {
    const f = fixture();
    f.invoke.mockResolvedValue({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } });
    await expect(f.read(request('share:b-only'))).rejects.toThrow('[PRECONDITION_FAILED] Model source refused access on the task computer');
    f.invoke.mockResolvedValue({ ok: false, error: { code: 'REMOTE_DISABLED', message: 'disabled' } });
    await expect(f.read(request('share:b-only'))).rejects.toThrow('[PRECONDITION_FAILED] Model source refused access on the task computer');
  });

  it.each([
    ['CINDY_APP_UPGRADING', 'DEVICE_LINK_NOT_CONNECTED'],
    ['CINDY_UPSTREAM_DISCONNECTED', 'DEVICE_LINK_NOT_CONNECTED'],
    ['REMOTE_DAEMON_STOPPED', 'DEVICE_LINK_NOT_CONNECTED'],
    ['UPSTREAM_INVOKE_TIMEOUT', 'DEVICE_LINK_TIMEOUT'],
    ['REQUEST_TIMEOUT', 'DEVICE_LINK_TIMEOUT'],
  ] as const)('classifies bare upstream marker %s as temporary %s instead of PRECONDITION_FAILED', async (marker, expected) => {
    const f = fixture();
    f.invoke.mockResolvedValue({ ok: false, error: { code: 'IPC_ERROR', message: marker } });
    const error = await f.read(request('share:b-only')).catch((caught: unknown) => caught);
    expect(extractIpcError(error)?.code).toBe(expected);
  });

  it('answers a hung source read before the controller request times out', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.invoke.mockImplementation(() => new Promise(() => {}));
      const pending = f.read(request('share:b-only')).catch((caught: unknown) => caught);
      await vi.advanceTimersByTimeAsync(CONTROLLED_SOURCE_READ_TIMEOUT_MS);
      expect(extractIpcError(await pending)?.code).toBe('DEVICE_LINK_TIMEOUT');
      expect(CONTROLLED_SOURCE_READ_TIMEOUT_MS).toBeLessThan(REMOTE_AGENT_INVOKE_TIMEOUT_MS);
    } finally { vi.useRealTimers(); }
  });

  it('admits a burst from the directory the previous burst just read', async () => {
    vi.useFakeTimers();
    try {
      let directoryReads = 0;
      let inFlight: Promise<Awaited<ReturnType<ControlledModelCatalogDeps['locations']>>> | undefined;
      const locations = vi.fn<ControlledModelCatalogDeps['locations']>(() => {
        inFlight ??= new Promise<Awaited<ReturnType<ControlledModelCatalogDeps['locations']>>>((resolve) => {
          directoryReads += 1;
          setTimeout(() => resolve({ status: 'complete', locations: [{ agentDeviceId: 'device-a', name: 'A' }] }), 400);
        }).finally(() => { inFlight = undefined; });
        return inFlight;
      });
      const invoke = vi.fn<ControlledModelCatalogDeps['invoke']>(() =>
        new Promise((resolve) => setTimeout(() => resolve({ ok: true, result: { providers: [] } }), 100)));
      const read = createControlledModelCatalogReader({
        assertReceivedShareNotRemoved: null,
        locations, invoke, retryShareDirectory: vi.fn(), assertCaller: vi.fn(), captureOwner: () => vi.fn(),
      });
      const timed = async (size: number) => {
        const startedAt = Date.now();
        let settledAt = 0;
        const reads = Array.from({ length: size }, () => read(request()).then(() => { settledAt = Math.max(settledAt, Date.now()); }));
        await vi.advanceTimersByTimeAsync(2_000);
        await Promise.all(reads);
        return settledAt - startedAt;
      };
      expect(await timed(6)).toBe(900);
      expect(directoryReads).toBe(2);
      directoryReads = 0;
      expect(await timed(7)).toBe(500);
      expect(directoryReads).toBe(1);
      expect(invoke).toHaveBeenCalledTimes(13);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    { change: 'revoked source', reads: 1, forwarded: 1, result: 'PRECONDITION_FAILED' },
    { change: 'new source', reads: 2, forwarded: 1, result: 'ok', source: 'device-new' },
    { change: 'expired directory', reads: 2, forwarded: 1, result: 'ok', waitMs: CONTROLLED_SOURCE_ADMISSION_REUSE_MS + 1 },
    { change: 'account switch', reads: 2, forwarded: 1, result: 'ok', switchAccount: true },
    { change: 'share retry', reads: 2, forwarded: 1, result: 'ok', retry: true },
    { change: 'nothing', reads: 1, forwarded: 1, result: 'ok' },
  ])('re-checks every published catalog after a $change', async ({ change, reads, forwarded, result, source = 'device-a', waitMs = 0, switchAccount, retry }) => {
    vi.useFakeTimers();
    try {
      let current = [{ agentDeviceId: 'device-a', name: 'A' }, { agentDeviceId: 'share:b-only', name: 'S' }];
      const locations = vi.fn<ControlledModelCatalogDeps['locations']>(async () => ({ status: 'complete', locations: current }));
      const invoke = vi.fn<ControlledModelCatalogDeps['invoke']>().mockResolvedValue({ ok: true, result: { providers: [] } });
      let account = 1;
      const read = createControlledModelCatalogReader({
        assertReceivedShareNotRemoved: null,
        locations, invoke, assertCaller: vi.fn(),
        retryShareDirectory: vi.fn(async () => ({})),
        captureOwner: () => {
          const owner = account;
          return () => { if (account !== owner) throw new Error('account changed'); };
        },
      });
      await read(request());
      locations.mockClear();
      invoke.mockClear();
      if (change === 'revoked source') current = [];
      if (change === 'new source') current = [...current, { agentDeviceId: 'device-new', name: 'N' }];
      if (switchAccount) account = 2;
      if (retry) await read({ op: CONTROLLED_MODEL_CATALOG_RETRY_SHARE, agentDeviceId: 'share:b-only' });
      vi.advanceTimersByTime(waitMs);
      const outcome = await read(request(source)).then(() => 'ok', (error: unknown) => extractIpcError(error)?.code);
      expect(outcome).toBe(result);
      expect(locations).toHaveBeenCalledTimes(reads);
      expect(invoke).toHaveBeenCalledTimes(forwarded);
    } finally { vi.useRealTimers(); }
  });

  it('forces a fresh directory for a missing source and for the post-invoke recheck', async () => {
    let current = [{ agentDeviceId: 'device-a', name: 'A' }];
    const locations = vi.fn<ControlledModelCatalogDeps['locations']>(async () => ({ status: 'complete', locations: current }));
    const invoke = vi.fn<ControlledModelCatalogDeps['invoke']>().mockResolvedValue({ ok: true, result: { providers: [] } });
    const read = createControlledModelCatalogReader({
      assertReceivedShareNotRemoved: null,
      locations,
      invoke,
      assertCaller: vi.fn(),
      retryShareDirectory: vi.fn(async () => ({})),
      captureOwner: () => vi.fn(),
    });

    await read({ op: 'locations' });
    current = [{ agentDeviceId: 'device-b', name: 'B' }];
    await expect(read(request('device-b'))).resolves.toEqual({ providers: [] });

    expect(locations.mock.calls).toEqual([
      [undefined],
      [{ forceRefresh: true }],
      [{ forceRefresh: true }],
    ]);
  });

  it('coalesces concurrent op=locations reads into one directory lookup', async () => {
    let release!: (value: Awaited<ReturnType<ControlledModelCatalogDeps['locations']>>) => void;
    const f = fixture();
    f.locations.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const a = f.read({ op: 'locations' });
    const b = f.read({ op: 'locations' });
    const c = f.read({ op: 'locations' });
    expect(f.locations).toHaveBeenCalledTimes(1);
    release({ status: 'complete', locations: [{ agentDeviceId: 'device-a', name: 'A' }] });
    await expect(Promise.all([a, b, c])).resolves.toEqual([
      { status: 'complete', locations: [{ agentDeviceId: 'device-a', name: 'A' }] },
      { status: 'complete', locations: [{ agentDeviceId: 'device-a', name: 'A' }] },
      { status: 'complete', locations: [{ agentDeviceId: 'device-a', name: 'A' }] },
    ]);
  });

  it('does not coalesce in-flight op=locations reads across account switches', async () => {
    let releaseA!: (value: Awaited<ReturnType<ControlledModelCatalogDeps['locations']>>) => void;
    let releaseB!: (value: Awaited<ReturnType<ControlledModelCatalogDeps['locations']>>) => void;
    const locations = vi
      .fn<ControlledModelCatalogDeps['locations']>(async () => ({
        status: 'complete',
        locations: [{ agentDeviceId: 'device-account-b', name: 'Account B' }],
      }))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseA = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseB = resolve; }));
    const invoke = vi.fn<ControlledModelCatalogDeps['invoke']>().mockResolvedValue({ ok: true, result: { providers: [] } });
    let account = 1;
    const read = createControlledModelCatalogReader({
      assertReceivedShareNotRemoved: null,
      locations,
      invoke,
      assertCaller: vi.fn(),
      retryShareDirectory: vi.fn(async () => ({})),
      captureOwner: () => {
        const owner = account;
        return () => { if (account !== owner) throw new Error('account changed'); };
      },
    });

    const readA = read({ op: 'locations' });
    account = 2;
    const readB1 = read({ op: 'locations' });
    const readB2 = read({ op: 'locations' });
    expect(locations).toHaveBeenCalledTimes(2);

    releaseA({ status: 'complete', locations: [{ agentDeviceId: 'device-account-a', name: 'Account A' }] });
    await expect(readA).rejects.toThrow('account changed');

    releaseB({ status: 'complete', locations: [{ agentDeviceId: 'device-account-b', name: 'Account B' }] });
    await expect(Promise.all([readB1, readB2])).resolves.toEqual([
      { status: 'complete', locations: [{ agentDeviceId: 'device-account-b', name: 'Account B' }] },
      { status: 'complete', locations: [{ agentDeviceId: 'device-account-b', name: 'Account B' }] },
    ]);

    await expect(read(request('device-account-a'))).rejects.toThrow('PRECONDITION_FAILED');
    expect(invoke).not.toHaveBeenCalled();
  });
});
