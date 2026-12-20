import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWecomRegistration, type WecomRegistrationPorts } from '../botImWecomRegistrationCore';

const lizi = vi.hoisted(() => ({
  request: vi.fn(),
  poll: vi.fn(),
  creds: null as unknown,
  order: [] as string[],
  sdkLoaded: {} as Record<string, unknown> | undefined,
  sdkGate: null as { promise: Promise<unknown>; resolve: (value: unknown) => void } | null,
  loadSdk: vi.fn(async () => {
    if (lizi.sdkGate) await lizi.sdkGate.promise;
    lizi.sdkLoaded = {};
    return lizi.sdkLoaded;
  }),
  writeCredentials: vi.fn((creds: unknown) => { lizi.creds = creds; return true; }),
  clearAll: vi.fn(() => { lizi.order.push('storage.clearAll'); lizi.creds = null; }),
  clearOwner: vi.fn(() => { lizi.order.push('ownerGuard.clear'); }),
  emitRendererStatus: vi.fn(() => { lizi.order.push('emitRendererStatus'); }),
  onStop: (_reason?: string) => {},
  cancelStops: [] as unknown[],
  start: vi.fn(async () => 'connected' as const),
}));
vi.mock('../../../../../../../packages/lizi-im/src/feishu/sdk.js', () => ({
  getFeishuSdk: () => lizi.sdkLoaded,
  loadFeishuSdk: lizi.loadSdk,
}));
vi.mock('../../../../../../../packages/lizi-im/src/feishu/wsClient.js', () => ({
  getCurrentStatus: () => 'idle', getCurrentError: () => undefined, getLifecycleGeneration: () => 0, start: lizi.start,
  stop: async (options?: { reason?: string; beforeTeardown?: () => void; afterTeardown?: () => void }) => {
    if (options?.reason === 'registration-cancelled') {
      lizi.cancelStops.push(options);
      lizi.order.push('stop:registration-cancelled');
    }
    lizi.onStop(options?.reason);
    options?.beforeTeardown?.();
    options?.afterTeardown?.();
  },
  emitRendererStatus: lizi.emitRendererStatus, setLifecycleAnnouncement: vi.fn(), clearOrphanRetriesForCredentialClear: vi.fn(),
}));
vi.mock('../../../../../../../packages/lizi-im/src/feishu/storage.js', () => ({
  readCredentials: () => lizi.creds, readOwnerOpenId: () => null, readLifecycleAnnouncement: () => true,
  writeCredentials: lizi.writeCredentials, writeOwnerOpenId: () => true, clearAll: lizi.clearAll, writeLifecycleAnnouncement: vi.fn(),
}));
vi.mock('../../../../../../../packages/lizi-im/src/feishu/ownerGuard.js', () => ({ loadFromDisk: vi.fn(), firstAllowed: () => null, clear: lizi.clearOwner }));
vi.mock('../../../../../../../packages/lizi-im/src/feishu/appRegistration.js', () => ({
  requestAppRegistration: lizi.request, pollAppRegistration: lizi.poll,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(done => { resolve = done; }), resolve };
}

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); lizi.creds = null; lizi.order = []; lizi.sdkLoaded = {}; lizi.sdkGate = null; lizi.onStop = () => {}; lizi.cancelStops = []; });
afterEach(() => { vi.useRealTimers(); });

describe('WeCom registration landing (T3)', () => {
  function fixture() {
    const f = { owner: 'owner-a', writable: true, requests: 0, beforeStatus: () => {}, added: [] as unknown[], statuses: [] as Array<[string, string]>, polls: [] as Array<ReturnType<typeof deferred<unknown>>> };
    const ports: WecomRegistrationPorts = {
      readBotStatus: async () => { f.beforeStatus(); return 'active'; },
      ownerKey: () => f.owner,
      isOwnerBoundaryPending: () => false,
      assertWritable: () => { if (!f.writable) throw new Error('lease revoked'); },
      request: async () => { f.requests += 1; return { scode: 'sc', verificationUrl: 'u', qrPageUrl: 'q', expiresIn: 600, interval: 1 } as never; },
      poll: () => { const next = deferred<unknown>(); f.polls.push(next); return next.promise as never; },
      addConnection: async (input, options) => { f.added.push([input, options.shouldProceed()]); return { connection: { id: 'bic_wecom' } }; },
      removeConnection: async () => undefined,
      onStatus: (owner, status) => { f.statuses.push([owner, status.status]); },
      log: { warn: vi.fn() },
    };
    return { f, ports, core: createWecomRegistration(ports) };
  }
  const success = { status: 'success', result: { botId: 'wb-1', secret: 's-1' } };
  const land = async (f: ReturnType<typeof fixture>['f'], before: () => void) => {
    await vi.advanceTimersByTimeAsync(1000);
    before();
    f.polls.at(-1)!.resolve(success);
    await vi.advanceTimersByTimeAsync(0);
  };

  it('adds nothing when the success arrives after the account switches to B', async () => {
    const { f, core } = fixture();
    await core.begin({ botId: 'bot-1' });
    await land(f, () => { f.owner = 'owner-b'; });
    expect(f.added).toHaveLength(0);
    expect(f.statuses.every(([owner]) => owner === 'owner-a')).toBe(true);
  });

  it('starts no background run when the owner switches or the lease is revoked while the bot status is read', async () => {
    for (const flip of [(f: ReturnType<typeof fixture>['f']) => { f.owner = 'owner-b'; }, (f: ReturnType<typeof fixture>['f']) => { f.writable = false; }]) {
      const { f, core } = fixture();
      f.beforeStatus = () => flip(f);
      await expect(core.begin({ botId: 'bot-1' })).rejects.toThrow(/OWNER_SCOPE_CHANGED|lease revoked/);
      expect(f.requests).toBe(0);
    }
  });

  it('adds nothing when the write lease is revoked before the success arrives', async () => {
    const { f, core } = fixture();
    await core.begin({ botId: 'bot-1' });
    await land(f, () => { f.writable = false; });
    expect(f.added).toHaveLength(0);
  });

  it('retires polling cleanly without unhandled rejection if ownership ports throw', async () => {
    const { f, ports, core } = fixture();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    try {
      await core.begin({ botId: 'bot-1' });
      ports.isOwnerBoundaryPending = () => { throw new Error('[UNSUPPORTED_CAPABILITY] closed'); };
      ports.ownerKey = () => { throw new Error('[UNSUPPORTED_CAPABILITY] closed'); };
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.polls).toHaveLength(0);
      expect(f.added).toHaveLength(0);
      expect(rejections).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('keeps a new run cancellable when an old run is cancelled before the new QR arrives', async () => {
    const { f, ports, core } = fixture();
    const first = await core.begin({ botId: 'bot-1' });
    const request = ports.request;
    const pending = deferred<Awaited<ReturnType<typeof request>>>();
    ports.request = () => pending.promise;
    const next = core.begin({ botId: 'bot-1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.statuses).toEqual([['owner-a', 'cancelled']]);
    core.cancel({ runId: first.runId });
    pending.resolve(await request());
    const second = await next;
    await land(f, () => core.cancel({ runId: second.runId }));
    expect(f.statuses).toEqual([['owner-a', 'cancelled'], ['owner-a', 'cancelled']]);
    expect(f.added).toHaveLength(0);
  });

  it('ignores a cancel from B and lets a newer begin of the same owner replace the old run', async () => {
    const { f, core } = fixture();
    const first = await core.begin({ botId: 'bot-1' });
    f.owner = 'owner-b';
    core.cancel({ runId: first.runId });
    f.owner = 'owner-a';
    await land(f, () => {});
    expect(f.added).toEqual([[expect.objectContaining({ wecomBotId: 'wb-1' }), true]]);
    await core.begin({ botId: 'bot-1' });
    await core.begin({ botId: 'bot-1' });
    expect(f.statuses).toContainEqual(['owner-a', 'cancelled']);
    await land(f, () => {});
    expect(f.added).toHaveLength(2);
  });
});

describe('Feishu personal registration landing (T3)', () => {
  const handlers = new Map<string, (payload?: unknown) => unknown>();
  const broadcasts = vi.fn();
  let token = 1;

  async function begin(extra: Record<string, unknown> = {}) {
    const { FeishuIM } = await import('../../../../../../../packages/lizi-im/src/feishu/index.js');
    if (!handlers.size) {
      new FeishuIM({
        paths: { feishuMediaDir: '/tmp/cindy-feishu-6b6' },
        secrets: { isAvailable: () => false, write: () => false, read: () => null, remove: () => {} },
        ipc: { throwIpcError: (code: string, message: string) => { throw new Error(`[${code}] ${message}`); },
          handle: (channel: string, handler: (payload?: unknown) => unknown) => handlers.set(channel, handler), broadcast: broadcasts },
        accountScope: { capture: () => token, isCurrent: (value: unknown) => value === token, run: (_value: unknown, op: () => Promise<unknown>) => op() },
        httpPostForm: async () => ({ status: 200, body: {} }),
        createLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() }),
      } as never).registerIpc();
    }
    lizi.request.mockResolvedValue({ deviceCode: 'd', userCode: 'u', verificationUri: 'https://example.test', interval: 1, expiresIn: 600 });
    const poll = deferred<unknown>();
    lizi.poll.mockReturnValue(poll.promise);
    const started = await handlers.get('feishuBot:registration-begin')!({ service: 'feishu', ...extra }) as { runId: number };
    await vi.advanceTimersByTimeAsync(1000);
    return { runId: started.runId, land: async () => {
      poll.resolve({ status: 'success', result: { clientId: 'cli_x', clientSecret: 'sec', tenantBrand: 'feishu', ownerOpenId: 'ou_a' } });
      await vi.advanceTimersByTimeAsync(0);
    } };
  }

  it('writes no credentials and restarts no WS when the success arrives after switching to B', async () => {
    const run = await begin();
    token += 1;
    await run.land();
    expect(lizi.writeCredentials).not.toHaveBeenCalled();
    expect(lizi.start).not.toHaveBeenCalled();
  });

  it('writes no credentials while the lease is revoked during the scan and connects once while it is held', async () => {
    let leased = true;
    const revoked = await begin({ assertWritable: () => { if (!leased) throw new Error('lease revoked'); } });
    leased = false;
    await revoked.land();
    expect(lizi.writeCredentials).not.toHaveBeenCalled();
    expect(lizi.start).not.toHaveBeenCalled();
    const held = await begin({ assertWritable: () => {} });
    await held.land();
    expect(lizi.writeCredentials).toHaveBeenCalledTimes(1);
    expect(lizi.start).toHaveBeenCalledTimes(1);
  });

  it('prevents late credential writes when cold SDK loading is suspended across cancel or lease revocation', async () => {
    lizi.sdkLoaded = undefined;
    lizi.sdkGate = deferred<unknown>();
    const cancelled = await begin({ assertWritable: () => {} });
    await cancelled.land();
    expect(lizi.loadSdk).toHaveBeenCalledTimes(1);
    expect(lizi.writeCredentials).not.toHaveBeenCalled();
    await handlers.get('feishuBot:registration-cancel')!({ runId: cancelled.runId });
    lizi.sdkGate.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(lizi.writeCredentials).not.toHaveBeenCalled();
    expect(lizi.start).not.toHaveBeenCalled();
    expect(lizi.clearOwner).not.toHaveBeenCalled();
    expect(lizi.clearAll).not.toHaveBeenCalled();

    lizi.sdkLoaded = undefined;
    lizi.sdkGate = deferred<unknown>();
    let leased = true;
    const revoked = await begin({ assertWritable: () => { if (!leased) throw new Error('lease revoked'); } });
    await revoked.land();
    expect(lizi.loadSdk).toHaveBeenCalledTimes(2);
    expect(lizi.writeCredentials).not.toHaveBeenCalled();
    leased = false;
    lizi.sdkGate.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(lizi.writeCredentials).not.toHaveBeenCalled();
    expect(lizi.start).not.toHaveBeenCalled();
    expect(lizi.clearOwner).not.toHaveBeenCalled();
    expect(lizi.clearAll).not.toHaveBeenCalled();

    lizi.sdkLoaded = undefined;
    lizi.sdkGate = deferred<unknown>();
    const allowed = await begin({ assertWritable: () => {} });
    await allowed.land();
    expect(lizi.loadSdk).toHaveBeenCalledTimes(3);
    expect(lizi.writeCredentials).not.toHaveBeenCalled();
    lizi.sdkGate.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(lizi.writeCredentials).toHaveBeenCalledTimes(1);
    expect(lizi.start).toHaveBeenCalledTimes(1);
  });

  it('clears only its own login attempt when a cancelled registration is rolled back', async () => {
    const { saveAndConnect } = await import('../../../../../../../packages/lizi-im/src/feishu/ipc.js');
    const cancelDuringSave = (run: { runId: number }, after = () => {}) => lizi.start.mockImplementationOnce(async () => {
      await handlers.get('feishuBot:registration-cancel')!({ runId: run.runId });
      after();
      return 'connected';
    });
    const relogin = await begin();
    cancelDuringSave(relogin);
    lizi.onStop = reason => { if (reason === 'registration-cancelled') { lizi.onStop = () => {}; void saveAndConnect('cli_x', 'sec', 'feishu'); } };
    await relogin.land();
    expect(lizi.cancelStops).toEqual([expect.objectContaining({ announceOffline: false, clearOwnerBeforeIdle: false })]);
    expect(lizi.clearOwner).not.toHaveBeenCalled();
    expect(lizi.clearAll).not.toHaveBeenCalled();
    lizi.cancelStops = [];
    let leased = true;
    const revoked = await begin({ assertWritable: () => { if (!leased) throw new Error('lease revoked'); } });
    cancelDuringSave(revoked);
    lizi.onStop = reason => { if (reason === 'registration-cancelled') leased = false; };
    await revoked.land();
    expect(lizi.cancelStops).toEqual([expect.objectContaining({ announceOffline: false, clearOwnerBeforeIdle: false })]);
    expect(lizi.clearOwner).not.toHaveBeenCalled();
    expect(lizi.clearAll).not.toHaveBeenCalled();
    lizi.onStop = () => {};
    lizi.cancelStops = [];
    const switchedDuringStop = await begin();
    cancelDuringSave(switchedDuringStop);
    lizi.onStop = reason => { if (reason === 'registration-cancelled') token += 1; };
    await switchedDuringStop.land();
    expect(lizi.cancelStops).toEqual([expect.objectContaining({ announceOffline: false, clearOwnerBeforeIdle: false })]);
    expect(lizi.clearOwner).not.toHaveBeenCalled();
    expect(lizi.clearAll).not.toHaveBeenCalled();
    lizi.onStop = () => {};
    lizi.cancelStops = [];
    const switchedBeforeRollback = await begin();
    cancelDuringSave(switchedBeforeRollback, () => { token += 1; });
    await switchedBeforeRollback.land();
    expect(lizi.cancelStops).toEqual([]);
    expect(lizi.clearOwner).not.toHaveBeenCalled();
    expect(lizi.clearAll).not.toHaveBeenCalled();
    const successor = await begin();
    cancelDuringSave(successor, () => { void saveAndConnect('cli_x', 'sec', 'feishu'); });
    await successor.land();
    expect(lizi.cancelStops).toEqual([]);
    expect(lizi.clearOwner).not.toHaveBeenCalled();
    expect(lizi.clearAll).not.toHaveBeenCalled();
    leased = true;
    const lost = await begin({ assertWritable: () => { if (!leased) throw new Error('lease revoked'); } });
    cancelDuringSave(lost, () => { leased = false; });
    await lost.land();
    expect(lizi.cancelStops).toEqual([expect.objectContaining({ announceOffline: false, clearOwnerBeforeIdle: false })]);
    expect(lizi.clearOwner).not.toHaveBeenCalled();
    expect(lizi.clearAll).not.toHaveBeenCalled();
    lizi.cancelStops = [];
    lizi.order = [];
    lizi.creds = null;
    const own = await begin();
    cancelDuringSave(own);
    await own.land();
    expect(lizi.cancelStops).toEqual([expect.objectContaining({ announceOffline: false, clearOwnerBeforeIdle: false, discardPendingTopicLeases: true })]);
    expect(lizi.clearOwner).toHaveBeenCalledTimes(1);
    expect(lizi.clearAll).toHaveBeenCalledTimes(1);
    expect(lizi.order).toEqual(['stop:registration-cancelled', 'ownerGuard.clear', 'storage.clearAll', 'emitRendererStatus']);
  });

  it('keeps the run of A alive when B cancels it', async () => {
    const run = await begin();
    const ownerA = token;
    token += 1;
    await handlers.get('feishuBot:registration-cancel')!({ runId: run.runId });
    token = ownerA;
    await run.land();
    expect(lizi.writeCredentials).toHaveBeenCalledTimes(1);
    expect(broadcasts).not.toHaveBeenCalledWith('feishuBot:registration-status', expect.objectContaining({ status: 'cancelled' }));
  });
});
