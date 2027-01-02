import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { PROVIDER_GROUP_IPC } from '../../../shared/providerGroup.js';
import {
  CONTROLLED_MODEL_CATALOG_CHANNEL,
  CONTROLLED_MODEL_CATALOG_CHANGED,
  CONTROLLED_MODEL_CATALOG_RETRY_SHARE,
  modelCatalogKey,
} from '../../../shared/controlledModelCatalog.js';
import {
  REMOTE_AGENT_CHANNEL,
  PROVIDER_GROUP_REMOTE_CHANNEL,
  PROVIDER_SHARE_GROUP_STATUS_REQUEST,
  REMOTE_CATALOG_FRESH_MS,
  providerShareHostPeer,
  type Envelope,
  type InvokeResultPayload,
} from '@cindy/device-link';
const identity = vi.hoisted(() => ({ owner: 'owner-a:1', endpoint: 'https://a.invalid', pending: false }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => identity.owner, isAppSessionBoundaryPending: () => identity.pending }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => identity.endpoint }));
vi.mock('@cindy/device-link', async () => {
  const [metadata, group, remoteAgent, protocol, shareCatalog] = await Promise.all([
    import('../../../../../../packages/device-link/src/metadataContinuity.js'),
    import('../../../../../../packages/device-link/src/providerGroup.js'),
    import('../../../../../../packages/device-link/src/remoteAgent.js'),
    import('../../../../../../packages/device-link/src/protocol.js'),
    import('../../../../../../packages/device-link/src/providerShareCatalog.js'),
  ]);
  return {
    CATALOG_SOURCE_PUSH_CHANNELS: metadata.CATALOG_SOURCE_PUSH_CHANNELS,
    MetadataContinuityReader: metadata.MetadataContinuityReader,
    readProviderMetadataContinuity: metadata.readProviderMetadataContinuity,
    isProviderAccessDeniedError: metadata.isProviderAccessDeniedError,
    PROVIDER_METADATA_TRUST_MS: metadata.PROVIDER_METADATA_TRUST_MS,
    REMOTE_CATALOG_FRESH_MS: metadata.REMOTE_CATALOG_FRESH_MS,
    PROVIDER_GROUP_REMOTE_CHANNEL: group.PROVIDER_GROUP_REMOTE_CHANNEL,
    REMOTE_AGENT_CHANNEL: remoteAgent.REMOTE_AGENT_CHANNEL,
    parseProviderSharePeer: protocol.parseProviderSharePeer,
    providerShareHostPeer: protocol.providerShareHostPeer,
    PROVIDER_SHARE_GROUP_STATUS_REQUEST: shareCatalog.PROVIDER_SHARE_GROUP_STATUS_REQUEST,
  };
});
import { invokeProviderMetadataContinuity as read, invalidateProviderMetadataContinuity as invalidate,
  invalidateProviderDirectoryContinuity, isTemporaryProviderMetadataFailure,
  readProviderDirectoryContinuity, captureProviderMetadataContinuityScope, onProviderDirectoryDenied, onProviderMetadataDenied,
  providerDirectoryGeneration, handleProviderMetadataSourcePush, expireProviderMetadataFreshness } from '../providerMetadataContinuity.js';
import { replacePoolTargets, type PoolTarget } from '../agentNetPoolTarget.js';
import { metadataScopeChangeOf } from '../metadataScopeChange.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  identity.owner = 'owner-a:1'; identity.endpoint = 'https://a.invalid'; identity.pending = false; invalidate();
});
afterEach(() => vi.useRealTimers());
const failure = (code = 'NOT_CONNECTED') => Object.assign(new Error(`[${code}] unavailable`), { code });
const catalog = () => Promise.resolve({ ok: true as const, result: {
  providers: [{ id: 'a' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 },
} });
const oldHostCatalog = () => Promise.resolve({ ok: true as const, result: { providers: [{ id: 'a' }] } });
const emptyCatalog = () => Promise.resolve({ ok: true as const, result: { providers: [], providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } });
const hexTarget = (label: string): string => createHash('sha256').update(label).digest('hex');
const pastFreshWindow = () => vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS);

describe('source refresh during metadata admission', () => {
  const push = (): Envelope => ({ v: 1, kind: 'push', src: 'A', payload: { channel: 'maker:provider:changed' } });
  it.each(['maker:provider:list', 'maker:get-capabilities'])('rereads %s once after a source change', async (channel) => {
    let finish!: (value: InvokeResultPayload) => void;
    const request = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockImplementationOnce(emptyCatalog);
    const pending = read('A', channel, [], request);
    handleProviderMetadataSourcePush(push());
    finish(await catalog());
    await expect(pending).resolves.toMatchObject({ ok: true, result: { providers: [] } });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(['owner', 'permission', 'denial', 'endpoint', 'retirement'])('does not retry a source refresh across %s changes', async (boundary) => {
    let finish!: (value: InvokeResultPayload) => void;
    const request = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { finish = resolve; }));
    let allowed = true;
    const pending = read('A', 'maker:provider:list', [], request, () => allowed);
    handleProviderMetadataSourcePush(push());
    if (boundary === 'owner') identity.owner = 'owner-b:1';
    if (boundary === 'endpoint') identity.endpoint = 'https://b.invalid';
    if (boundary === 'permission') allowed = false;
    if (boundary === 'denial') invalidate('A');
    if (boundary === 'retirement') handleProviderMetadataSourcePush({ ...push(),
      payload: { channel: 'maker:provider:changed', payload: { providerContinuity: { stale: true, remainingMs: 0 } } } });
    finish(await catalog());
    await expect(pending).rejects.toThrow('Metadata scope changed');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('bounds repeated source changes to one replacement read', async () => {
    const request = vi.fn(async () => {
      handleProviderMetadataSourcePush(push());
      return catalog();
    });
    await expect(read('A', 'maker:provider:list', [], request)).rejects.toThrow('Metadata scope changed');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['SOURCE', () => {}],
    ['OWNER', () => { identity.owner = 'owner-b:1'; }],
    ['ENDPOINT', () => { identity.endpoint = 'https://b.invalid'; }],
    ['SESSION_BOUNDARY', () => { identity.pending = true; }],
    ['TARGET_FENCE', () => invalidate('A')],
    ['ALL_TARGETS', () => invalidate()],
    ['LOCAL_PRECONDITION', (deny: () => void) => deny()],
  ] as const)('labels every fenced read with %s even when the debug line is rate limited', async (change, apply) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      identity.owner = 'owner-a:1'; identity.endpoint = 'https://a.invalid'; identity.pending = false;
      let allowed = true;
      const error = await read('A', 'maker:get-capabilities', [], async () => {
        handleProviderMetadataSourcePush(push());
        apply(() => { allowed = false; });
        return catalog();
      }, () => allowed).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ message: 'Metadata scope changed' });
      expect(metadataScopeChangeOf(error)).toBe(change);
    }
  });

  it('keeps the concrete change when a joined waiter sees none', async () => {
    let finish!: (value: InvokeResultPayload) => void;
    const request = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { finish = resolve; }));
    let allowed = true;
    const denied = read('A', 'maker:get-capabilities', [], request, () => allowed).catch((reason: unknown) => reason);
    const joined = read('A', 'maker:get-capabilities', [], request).catch((reason: unknown) => reason);
    allowed = false;
    finish(await catalog());
    const [error, joinedError] = await Promise.all([denied, joined]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ message: 'Metadata scope changed' });
    expect(joinedError).toBe(error);
    expect(metadataScopeChangeOf(error)).toBe('LOCAL_PRECONDITION');
  });

  it('records the concrete change even when a joined waiter settles before the denied initiator', async () => {
    await read('A', 'maker:get-capabilities', [], catalog);
    await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS);
    let finish!: (value: InvokeResultPayload) => void;
    const request = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { finish = resolve; }));
    let allowed = true;
    const settledOrder: string[] = [];
    const denied = read('A', 'maker:get-capabilities', [], request, () => allowed).catch((reason: unknown) => {
      settledOrder.push('denied');
      return { reason, change: metadataScopeChangeOf(reason) };
    });
    const joined = read('A', 'maker:get-capabilities', [], request, () => true, { waitForRefresh: true }).catch((reason: unknown) => {
      settledOrder.push('joined');
      return { reason, change: metadataScopeChangeOf(reason) };
    });
    allowed = false;
    finish(await catalog());
    const [deniedOutcome, joinedOutcome] = await Promise.all([denied, joined]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(settledOrder).toEqual(['joined', 'denied']);
    expect(deniedOutcome).toMatchObject({ reason: { message: 'Metadata scope changed' }, change: 'LOCAL_PRECONDITION' });
    expect(joinedOutcome).toEqual({ reason: (deniedOutcome as { reason: unknown }).reason, change: 'LOCAL_PRECONDITION' });
  });
});

describe('shared catalog fresh window', () => {
  it('serves every consumer of one catalog from one physical read until the window ends or the source changes', async () => {
    const request = vi.fn(catalog);
    for (let i = 0; i < 4; i++) await read('S', 'maker:provider:list', [], request);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS - 1);
    expect(await read('S', 'maker:provider:list', [], request)).toMatchObject({ ok: true,
      result: { providerContinuity: { stale: false, remainingMs: 30 * 60_000 - REMOTE_CATALOG_FRESH_MS + 1 } } });
    expect(request).toHaveBeenCalledTimes(1);
    handleProviderMetadataSourcePush({ v: 1, kind: 'push', src: 'S', payload: { channel: 'maker:provider:changed' } });
    await read('S', 'maker:provider:list', [], request);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS);
    await read('S', 'maker:provider:list', [], request);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each([
    { target: 'S', refreshed: ['S', 'S on host'] },
    { target: 'host', refreshed: ['S on host'] },
    { target: undefined, refreshed: ['S', 'S on host', 'other'] },
  ])('rereads inside the fresh window after a reconnect of $target', async ({ target, refreshed }) => {
    const reads: string[] = [];
    const routed = [{ op: 'read', agentDeviceId: 'S', channel: 'maker:provider:list', args: [] }];
    const readAll = async () => {
      await read('S', 'maker:provider:list', [], () => { reads.push('S'); return catalog(); });
      await read('host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed, () => { reads.push('S on host'); return catalog(); });
      await read('other', 'maker:provider:list', [], () => { reads.push('other'); return catalog(); });
    };
    await readAll();
    await readAll();
    expect(reads).toEqual(['S', 'S on host', 'other']);
    reads.length = 0;
    expireProviderMetadataFreshness(target);
    await readAll();
    expect(reads).toEqual(refreshed);
  });

  it('replaces a read that was pending across a reconnect', async () => {
    let finish!: (value: InvokeResultPayload) => void;
    const request = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockImplementationOnce(emptyCatalog);
    const pending = read('S', 'maker:provider:list', [], request);
    expireProviderMetadataFreshness('S');
    finish(await catalog());
    await expect(pending).resolves.toMatchObject({ ok: true, result: { providers: [] } });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps replacing a pending read while the connection flaps', async () => {
    const finish: Array<(value: InvokeResultPayload) => void> = [];
    const request = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { finish.push(resolve); }));
    const pending = read('S', 'maker:provider:list', [], request);
    for (let i = 0; i < 4; i++) {
      expireProviderMetadataFreshness('S');
      finish[i]!(await catalog());
      await vi.advanceTimersByTimeAsync(0);
    }
    finish[4]!(await emptyCatalog());
    await expect(pending).resolves.toMatchObject({ ok: true, result: { providers: [] } });
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('does not disturb reads whose task computer stays on a direct path', async () => {
    let finish!: (value: InvokeResultPayload) => void;
    const routed = [{ op: 'read', agentDeviceId: 'S', channel: 'maker:provider:list', args: [] }];
    const request = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { finish = resolve; }));
    for (const [target, channel, args] of [
      ['host', 'maker:provider:list', []], ['host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed],
    ] as const) {
      request.mockClear();
      const pending = read(target, channel, [...args], request);
      expireProviderMetadataFreshness(undefined, ['host']);
      expireProviderMetadataFreshness(undefined, ['host']);
      finish(await catalog());
      await expect(pending).resolves.toMatchObject({ ok: true, result: { providers: [{ id: 'a' }] } });
      expect(request).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['maker:provider:list', 'maker:agent:status'])(
    'falls back to the unexpired %s when the read after a reconnect fails temporarily', async channel => {
      await read('S', channel, [], catalog);
      await vi.advanceTimersByTimeAsync(1_000);
      expireProviderMetadataFreshness('S');
      const failed = vi.fn(async () => { throw failure(); });
      const kept = { ok: true, result: { providers: [{ id: 'a' }],
        providerContinuity: { stale: true, remainingMs: 30 * 60_000 - 1_000 } } };
      await expect(read('S', channel, [], failed)).resolves.toMatchObject(kept);
      await expect(read('S', channel, [], failed)).resolves.toMatchObject(kept);
      expect(failed).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await expect(read('S', channel, [], failed)).rejects.toThrow('unavailable');
    });

  describe('an older success that arrives after a reconnect and before the new check', () => {
    const list = 'maker:provider:list';
    const routed = [{ op: 'read', agentDeviceId: 'S', channel: list, args: [] }];
    const answer = (id: string, remainingMs = 30 * 60_000) => ({ ok: true as const, result: {
      providers: [{ id }], providerContinuity: { stale: false, remainingMs } } });
    const offline = async () => { throw failure(); };
    const start = async (next: () => Promise<InvokeResultPayload>, target = 'S', channel: string = list,
      args: readonly unknown[] = [], allowed: () => boolean = () => true) => {
      await read(target, channel, [...args], async () => answer('kept'), allowed);
      await pastFreshWindow();
      let finish!: (value: InvokeResultPayload) => void;
      const request = vi.fn(next).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const outcome = read(target, channel, [...args], request, allowed).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      return { request, settle: (value: InvokeResultPayload) => { finish(value); return outcome; } };
    };

    it.each([
      ['S', 'S', list, []], ['host', 'host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed],
      ['S', 'host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed],
    ] as const)('keeps the unexpired catalog when %s reconnects and the check of %s %s fails', async (reconnected, target, channel, args) => {
      const { request, settle } = await start(offline, target, channel, args);
      expireProviderMetadataFreshness(reconnected);
      const kept = { ok: true, result: { providers: [{ id: 'kept' }],
        providerContinuity: { stale: true, remainingMs: 30 * 60_000 - REMOTE_CATALOG_FRESH_MS } } };
      expect(await settle(answer('late'))).toMatchObject(kept);
      expect(request).toHaveBeenCalledTimes(2);
      expect(await read(target, channel, [...args], offline)).toMatchObject(kept);
      await vi.advanceTimersByTimeAsync(30 * 60_000 - REMOTE_CATALOG_FRESH_MS - 1);
      expect(await read(target, channel, [...args], offline)).toMatchObject({ ok: true, result: { providerContinuity: { remainingMs: 1 } } });
      await vi.advanceTimersByTimeAsync(1);
      await expect(read(target, channel, [...args], offline)).rejects.toThrow('unavailable');
    });

    it('still checks again when every retained slot is busy', async () => {
      for (let i = 0; i < 256; i++) void read('N', list, [{ slot: i }], () => new Promise(() => undefined));
      let finish!: (value: InvokeResultPayload) => void;
      const request = vi.fn(async (): Promise<InvokeResultPayload> => answer('renewed'))
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const pending = read('S', list, [], request);
      await vi.advanceTimersByTimeAsync(0);
      expireProviderMetadataFreshness('S');
      finish(answer('late'));
      await expect(pending).resolves.toMatchObject({ ok: true, result: { providers: [{ id: 'renewed' }] } });
      expect(request).toHaveBeenCalledTimes(2);
    });

    it('replaces the kept catalog once the new check succeeds', async () => {
      const { request, settle } = await start(async () => answer('renewed'));
      expireProviderMetadataFreshness('S');
      const renewed = { ok: true, result: { providers: [{ id: 'renewed' }] } };
      expect(await settle(answer('late'))).toMatchObject(renewed);
      expect(request).toHaveBeenCalledTimes(2);
      await pastFreshWindow();
      expect(await read('S', list, [], offline)).toMatchObject(renewed);
    });

    it('drops the kept catalog when the new check is refused', async () => {
      const { settle } = await start(async () => { throw failure('ACCESS_REVOKED'); });
      expireProviderMetadataFreshness('S');
      expect(await settle(answer('late'))).toMatchObject({ code: 'ACCESS_REVOKED' });
      await expect(read('S', list, [], offline)).rejects.toThrow('unavailable');
    });

    it.each(['refused', 'expired', 'unstamped'] as const)('drops the catalog when the late answer is %s', async kind => {
      const { settle } = await start(offline);
      expireProviderMetadataFreshness('S');
      await settle(kind === 'refused' ? { ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } }
        : kind === 'expired' ? answer('late', 0) : await oldHostCatalog());
      await expect(read('S', list, [], offline)).rejects.toThrow('unavailable');
    });

    it.each(['permission', 'session', 'account', 'endpoint', 'grant', 'source', 'retirement'] as const)(
      'does not bring the catalog back when the %s changed as well, even if it is restored', async change => {
        let permitted = true;
        const allowed = () => permitted;
        const { settle } = await start(offline, 'S', list, [], allowed);
        expireProviderMetadataFreshness('S');
        if (change === 'permission') permitted = false;
        if (change === 'session') identity.pending = true;
        if (change === 'account') identity.owner = 'owner-b:2';
        if (change === 'endpoint') identity.endpoint = 'https://b.invalid';
        if (change === 'grant') invalidate('S');
        if (change === 'source' || change === 'retirement') handleProviderMetadataSourcePush({ v: 1, kind: 'push', src: 'S',
          payload: { channel: 'maker:provider:changed',
            ...(change === 'retirement' ? { payload: { providerContinuity: { stale: true, remainingMs: 0 } } } : {}) } });
        expect(await settle(answer('late'))).toBeInstanceOf(Error);
        permitted = true;
        identity.pending = false; identity.owner = 'owner-a:1'; identity.endpoint = 'https://a.invalid';
        await expect(read('S', list, [], offline, allowed)).rejects.toThrow('unavailable');
      });
  });

  it('waits for a slow catalog after a reconnect instead of presenting the old one as checked', async () => {
    await read('S', 'maker:provider:list', [], catalog);
    expireProviderMetadataFreshness('S');
    let finish!: (value: InvokeResultPayload) => void;
    const settled = vi.fn();
    const pending = read('S', 'maker:provider:list', [], () => new Promise(resolve => { finish = resolve; }));
    void pending.then(settled);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).not.toHaveBeenCalled();
    finish(await emptyCatalog());
    await expect(pending).resolves.toMatchObject({ ok: true, result: { providers: [], providerContinuity: { stale: false } } });
  });

  it.each(['notice', 'denial', 'retirement', 'account'] as const)(
    'never falls back to a catalog withdrawn by a %s before a reconnect', async withdrawal => {
      await read('S', 'maker:provider:list', [], catalog);
      const push = (payload?: unknown) => handleProviderMetadataSourcePush({ v: 1, kind: 'push', src: 'S',
        payload: { channel: 'maker:provider:changed', payload } });
      if (withdrawal === 'notice') push();
      if (withdrawal === 'retirement') push({ providerContinuity: { stale: true, remainingMs: 0 } });
      if (withdrawal === 'account') identity.owner = 'owner-b:1';
      if (withdrawal === 'denial') {
        await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_FRESH_MS);
        await expect(read('S', 'maker:provider:list', [], async () => { throw failure('ACCESS_REVOKED'); })).rejects.toThrow();
      }
      expireProviderMetadataFreshness();
      await expect(read('S', 'maker:provider:list', [], async () => { throw failure(); })).rejects.toThrow('unavailable');
    });

  it('drops the unexpired catalog when the read after a reconnect is refused', async () => {
    await read('S', 'maker:provider:list', [], catalog);
    expireProviderMetadataFreshness('S');
    await expect(read('S', 'maker:provider:list', [], async () => { throw failure('ACCESS_REVOKED'); })).rejects.toThrow();
    await expect(read('S', 'maker:provider:list', [], async () => { throw failure(); })).rejects.toThrow('unavailable');
  });

  describe('a refusal that arrives after a reconnect', () => {
    const list = 'maker:provider:list';
    const renewed = () => Promise.resolve({ ok: true as const, result: {
      providers: [{ id: 'renewed' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 },
    } });
    const offline = async () => { throw failure(); };
    const routed = [{ op: 'read', agentDeviceId: 'S', channel: list, args: [] }];
    const targetKey = (target: string) => target === 'host' ? modelCatalogKey('S', 'host') : target;
    let notified: ReturnType<typeof vi.fn<(target: string) => void>>;
    let off: () => void;
    beforeEach(() => { notified = vi.fn(); off = onProviderMetadataDenied(notified); });
    afterEach(() => off());

    const hold = async (target = 'S', channel: string = list, args: unknown[] = []) => {
      let refuse!: (form?: 'envelope' | 'rejection') => void;
      const outcome = read(target, channel, args, () => new Promise((resolve, reject) => {
        refuse = form => form === 'rejection' ? reject(failure('ACCESS_REVOKED'))
          : resolve({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } });
      })).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      return async (form?: 'envelope' | 'rejection') => {
        refuse(form);
        await vi.advanceTimersByTimeAsync(0);
        return outcome;
      };
    };

    it.each(['envelope', 'rejection'] as const)('retires the old catalog on a late %s while the new check is still waiting', async form => {
      await read('S', list, [], catalog);
      await read('S', 'maker:get-capabilities', [], catalog);
      await read('N', list, [], catalog);
      await pastFreshWindow();
      const refuse = await hold();
      expireProviderMetadataFreshness();
      let fail!: (error: Error) => void;
      const check = read('S', list, [], () => new Promise((_resolve, reject) => { fail = reject; }));
      void check.catch(() => undefined);
      await refuse(form);
      expect(notified).toHaveBeenCalledExactlyOnceWith('S');
      fail(failure());
      await expect(check).rejects.toThrow();
      for (const channel of [list, 'maker:get-capabilities']) await expect(read('S', channel, [], offline)).rejects.toThrow('unavailable');
      expect(await read('N', list, [], offline)).toMatchObject({ ok: true, result: { providers: [{ id: 'a' }] } });
      expect(await read('S', list, [], renewed)).toMatchObject({ ok: true, result: { providers: [{ id: 'renewed' }] } });
    });

    it.each([
      ['S', list, []], ['host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed],
    ] as const)('retires the old catalog of %s even after the new check already fell back to it', async (target, channel, args) => {
      await read(target, channel, [...args], catalog);
      await pastFreshWindow();
      const refuse = await hold(target, channel, [...args]);
      expireProviderMetadataFreshness(target);
      expect(await read(target, channel, [...args], offline)).toMatchObject({ ok: true, result: { providerContinuity: { stale: true } } });
      await refuse();
      expect(notified).toHaveBeenCalledTimes(1);
      await expect(read(target, channel, [...args], offline)).rejects.toThrow('unavailable');
    });

    it('retires only the refused route when the task computer reconnected', async () => {
      await read('host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed, catalog);
      await read('host', list, [], catalog);
      await pastFreshWindow();
      const refuse = await hold('host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed);
      expireProviderMetadataFreshness('host');
      await refuse();
      expect(notified).toHaveBeenCalledExactlyOnceWith(modelCatalogKey('S', 'host'));
      await expect(read('host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed, offline)).rejects.toThrow('unavailable');
      expect(await read('host', list, [], offline)).toMatchObject({ ok: true });
    });

    it.each([
      ['S', list, []], ['host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed],
    ] as const)('retires a catalog that %s returned before the refusal arrived, until it is read again', async (target, channel, args) => {
      await read(target, channel, [...args], catalog);
      await pastFreshWindow();
      const refuse = await hold(target, channel, [...args]);
      expireProviderMetadataFreshness(target);
      const request = vi.fn(renewed);
      await read(target, channel, [...args], request);
      await refuse();
      expect(notified).toHaveBeenCalledExactlyOnceWith(targetKey(target));
      await expect(read(target, channel, [...args], offline)).rejects.toThrow('unavailable');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(request).toHaveBeenCalledTimes(1);
      expect(await read(target, channel, [...args], request)).toMatchObject({ ok: true, result: { providers: [{ id: 'renewed' }] } });
      await pastFreshWindow();
      expect(await read(target, channel, [...args], offline))
        .toMatchObject({ ok: true, result: { providers: [{ id: 'renewed' }], providerContinuity: { stale: true } } });
      expect(request).toHaveBeenCalledTimes(2);
      expect(notified).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['S', list, []], ['host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed],
    ] as const)('announces a repeated refusal of %s again when it crossed a reconnect', async (target, channel, args) => {
      const denial = async () => ({ ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } });
      await read(target, channel, [...args], denial);
      await read(target, channel, [...args], async () => ({ ok: true, result: {
        providers: [{ id: 'a' }], providerContinuity: { stale: true, remainingMs: 60_000 } } }));
      await pastFreshWindow();
      const refuse = await hold(target, channel, [...args]);
      const refuseOther = await hold(target, 'maker:get-capabilities');
      const refuseSibling = await hold(target, channel, args.length ? [{ ...routed[0], channel: 'maker:get-capabilities' }] : [{ other: true }]);
      expireProviderMetadataFreshness(target);
      expect(await read(target, channel, [...args], offline)).toMatchObject({ ok: true, result: { providerContinuity: { stale: true } } });
      notified.mockClear();
      await refuse();
      expect(notified).toHaveBeenCalledExactlyOnceWith(targetKey(target));
      await expect(read(target, channel, [...args], offline)).rejects.toThrow('unavailable');
      await refuseSibling();
      if (target === 'S') await refuseOther();
      for (let i = 0; i < 3; i++) await read(target, channel, [...args], denial);
      expect(notified).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['S', list, []], ['host', CONTROLLED_MODEL_CATALOG_CHANNEL, routed],
    ] as const)('does not revive or reread %s when an older success follows the refusal', async (target, channel, args) => {
      await read(target, channel, [...args], catalog);
      await pastFreshWindow();
      let finish!: (value: InvokeResultPayload) => void;
      const request = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { finish = resolve; }));
      const older = read(target, channel, [...args], request).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expireProviderMetadataFreshness(target);
      const refuse = await hold(target, channel, [...args]);
      expireProviderMetadataFreshness(target);
      await read(target, channel, [...args], renewed);
      await refuse();
      finish(await catalog());
      expect(await older).toMatchObject({ message: 'Metadata scope changed' });
      expect(request).toHaveBeenCalledTimes(1);
      expect(notified).toHaveBeenCalledTimes(1);
      await expect(read(target, channel, [...args], offline)).rejects.toThrow('unavailable');
    });

    it.each(['account', 'grant'] as const)('keeps a repeated refusal away from the catalog read after the %s changed', async change => {
      await expect(read('S', list, [], async () => { throw failure('ACCESS_REVOKED'); })).rejects.toThrow();
      const refuse = await hold();
      expireProviderMetadataFreshness('S');
      if (change === 'account') identity.owner = 'owner-b:2';
      else invalidate('S');
      await read('S', list, [], renewed);
      notified.mockClear();
      await refuse();
      expect(notified).not.toHaveBeenCalled();
      expect(await read('S', list, [], offline)).toMatchObject({ ok: true, result: { providers: [{ id: 'renewed' }] } });
    });

    it.each(['remembered catalog', 'capabilities'] as const)('does not take a new %s as proof that access returned', async kind => {
      await read('S', list, [], catalog);
      await pastFreshWindow();
      const refuse = await hold();
      expireProviderMetadataFreshness('S');
      if (kind === 'capabilities') await read('S', 'maker:get-capabilities', [], renewed);
      else await read('S', list, [], async () => ({ ok: true, result: {
        providers: [{ id: 'a' }], providerContinuity: { stale: true, remainingMs: 60_000 } } }));
      await refuse();
      expect(notified).toHaveBeenCalledExactlyOnceWith('S');
      await expect(read('S', list, [], offline)).rejects.toThrow('unavailable');
    });

    it('retires a catalog confirmed after one reconnect when a later request is refused across the next one', async () => {
      await read('S', list, [], catalog);
      expireProviderMetadataFreshness('S');
      await read('S', list, [], renewed);
      await pastFreshWindow();
      const refuse = await hold();
      expireProviderMetadataFreshness('S');
      await refuse();
      expect(notified).toHaveBeenCalledExactlyOnceWith('S');
      await expect(read('S', list, [], offline)).rejects.toThrow('unavailable');
    });

    it.each(['account', 'grant', 'source'] as const)('ignores the refusal once the %s changed', async change => {
      await read('S', list, [], catalog);
      await pastFreshWindow();
      const refuse = await hold();
      if (change === 'account') identity.owner = 'owner-b:2';
      if (change === 'grant') invalidate('S');
      if (change === 'source') handleProviderMetadataSourcePush({ v: 1, kind: 'push', src: 'S', payload: { channel: 'maker:provider:changed' } });
      await read('S', list, [], renewed);
      expireProviderMetadataFreshness();
      await refuse();
      expect(notified).not.toHaveBeenCalled();
      expect(await read('S', list, [], offline)).toMatchObject({ ok: true, result: { providers: [{ id: 'renewed' }] } });
    });
  });

  it('keeps captured group continuity across a reconnect but not across a source change', async () => {
    const current = captureProviderMetadataContinuityScope('S');
    expireProviderMetadataFreshness();
    expect(current()).toBe(true);
    handleProviderMetadataSourcePush({ v: 1, kind: 'push', src: 'S', payload: { channel: 'maker:provider:changed' } });
    expect(current()).toBe(false);
  });

  it.each(['available', 'removed', 'offline', 'revoked', 'invalidated'] as const)(
    'waits for the pending catalog during admission when the slow refresh is %s', async outcome => {
      const channel = 'maker:provider:list';
      await read('B', channel, [], catalog);
      let finish!: (value: InvokeResultPayload) => void;
      const request = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { finish = resolve; }));
      const admission = read('B', channel, [], request, undefined, { waitForRefresh: true });
      const display = read('B', channel, [], request, undefined, { ownFreshness: true });
      await vi.advanceTimersByTimeAsync(2001);
      expect(await display).toMatchObject({ ok: true, result: { providerContinuity: { stale: true } } });
      expect(request).toHaveBeenCalledTimes(1);
      if (outcome === 'invalidated') invalidate('B');
      if (outcome === 'revoked' || outcome === 'offline') {
        finish({ ok: false, error: { code: outcome === 'revoked' ? 'ACCESS_REVOKED' : 'NOT_CONNECTED', message: outcome } });
      } else {
        finish(await (outcome === 'removed' ? emptyCatalog() : catalog()));
      }
      if (outcome === 'invalidated') await expect(admission).rejects.toThrow('Metadata scope changed');
      else if (outcome === 'revoked') await expect(admission).resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
      else await expect(admission).resolves.toMatchObject({ ok: true, result: {
        providers: outcome === 'removed' ? [] : [{ id: 'a' }], providerContinuity: { stale: outcome === 'offline' },
      } });
    },
  );

  it('keeps Agent run status live inside the window', async () => {
    const request = vi.fn(async () => ({ ok: true as const, result: { running: true,
      providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } }));
    await read('S', 'maker:agent:status', ['codex'], request);
    await read('S', 'maker:agent:status', ['codex'], request);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe('Main provider metadata continuity', () => {
  it('retains a catalog for a short outage and bounds both forwarding and a hung refresh', async () => {
    await read('M', 'maker:provider:list', [], catalog);
    await pastFreshWindow();
    const request = vi.fn(() => new Promise<never>(() => {}));
    const result = read('M', 'maker:provider:list', [], request);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toMatchObject({ ok: true, result: { providers: [{ id: 'a' }], providerContinuity: { stale: true } } });
    const sibling = read('M', 'maker:provider:list', [], request);
    await vi.advanceTimersByTimeAsync(2000); await sibling;
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([REMOTE_AGENT_CHANNEL, PROVIDER_GROUP_REMOTE_CHANNEL])('never caches authorization, Agent caps or group picks through %s', async channel => {
    const args = channel === REMOTE_AGENT_CHANNEL ? [{ op: 'caps' }] : [{ action: 'pick' }];
    const request = vi.fn(catalog);
    await read('M', channel, args, request); request.mockRejectedValueOnce(failure());
    await expect(read('M', channel, args, request)).rejects.toThrow('NOT_CONNECTED');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps failure envelopes and erases the target on an authoritative denial without erasing another target', async () => {
    await read('M', 'maker:provider:list', [], catalog); await read('N', 'maker:provider:list', [], catalog);
    await pastFreshWindow();
    const denial = { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } };
    expect(await read('M', 'maker:provider:list', [], async () => denial)).toBe(denial);
    await expect(read('M', 'maker:provider:list', [], async () => { throw failure(); })).rejects.toThrow('NOT_CONNECTED');
    expect(await read('N', 'maker:provider:list', [], async () => { throw failure(); })).toMatchObject({ ok: true });
  });

  it('rejects owner/realm transitions, explicit closes and local permission loss instead of using an old catalog', async () => {
    await read('M', 'maker:provider:list', [], catalog);
    identity.owner = 'owner-b:2';
    await expect(read('M', 'maker:provider:list', [], async () => { throw failure(); })).rejects.toThrow('NOT_CONNECTED');
    identity.owner = 'owner-a:1'; identity.endpoint = 'https://b.invalid';
    await expect(read('M', 'maker:provider:list', [], async () => { throw failure(); })).rejects.toThrow('NOT_CONNECTED');
    identity.endpoint = 'https://a.invalid'; invalidate('M');
    await expect(read('M', 'maker:provider:list', [], async () => { throw failure(); })).rejects.toThrow('NOT_CONNECTED');
    await read('M', 'maker:provider:list', [], catalog);
    const request = vi.fn(catalog);
    await expect(read('M', 'maker:provider:list', [], request, () => false)).rejects.toThrow('scope changed');
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['envelope', 'rejection', 'http403'])('retires the whole current target after a late %s denial without retiring another target', async form => {
    const notified = vi.fn(); const off = onProviderMetadataDenied(notified);
    try {
      await read('M', 'maker:provider:list', [], catalog);
      await read('M', 'maker:get-capabilities', [], catalog);
      await read('N', 'maker:provider:list', [], catalog);
      await pastFreshWindow();
      const current = captureProviderMetadataContinuityScope('M');
      let settle!: () => void;
      const refresh = read('M', 'maker:provider:list', [], () => new Promise((resolve, reject) => {
        settle = () => form === 'envelope' ? resolve({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } })
          : reject(form === 'http403' ? Object.assign(new Error('denied'), { statusCode: 403 }) : failure('ACCESS_REVOKED'));
      }));
      await vi.advanceTimersByTimeAsync(2000);
      expect(await refresh).toMatchObject({ ok: true });
      settle(); await vi.advanceTimersByTimeAsync(0);
      expect(current()).toBe(false);
      expect(notified).toHaveBeenCalledExactlyOnceWith('M');
      await expect(read('M', 'maker:get-capabilities', [], async () => { throw failure(); })).rejects.toThrow('NOT_CONNECTED');
      expect(await read('N', 'maker:provider:list', [], async () => { throw failure(); })).toMatchObject({ ok: true });
    } finally { off(); }
  });

  it.each(['REMOTE_AGENT_SHARE_UNAVAILABLE', 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED'])(
    'treats explicit %s as a target denial without clearing a neighbour',
    async (code) => {
      const notified = vi.fn();
      const off = onProviderMetadataDenied(notified);
      try {
        await read('M', 'maker:provider:list', [], catalog);
        await read('N', 'maker:provider:list', [], catalog);
        await pastFreshWindow();
        await expect(read('M', 'maker:provider:list', [], async () => {
          throw Object.assign(new Error(`[${code}] refused`), { code: 'IPC_ERROR' });
        })).rejects.toThrow(code);
        expect(notified).toHaveBeenCalledExactlyOnceWith('M');
        expect(await read('N', 'maker:provider:list', [], async () => { throw failure(); }))
          .toMatchObject({ ok: true });
      } finally { off(); }
    },
  );

  it('does not notify or invalidate the new owner when the old owner receives a late denial', async () => {
    await read('M', 'maker:provider:list', [], catalog);
    await pastFreshWindow();
    let deny!: () => void;
    const old = read('M', 'maker:provider:list', [], () => new Promise((_resolve, reject) => { deny = () => reject(failure('ACCESS_REVOKED')); }));
    await vi.advanceTimersByTimeAsync(2000); await old;
    identity.owner = 'owner-b:2'; await read('M', 'maker:provider:list', [], catalog);
    const current = captureProviderMetadataContinuityScope('M'), notified = vi.fn(); const off = onProviderMetadataDenied(notified);
    try {
      deny(); await vi.advanceTimersByTimeAsync(0);
      expect(current()).toBe(true); expect(notified).not.toHaveBeenCalled();
      expect(await read('M', 'maker:provider:list', [], async () => { throw failure(); })).toMatchObject({ ok: true });
    } finally { off(); }
  });

  it('does not reset the 30-minute budget when another computer returns a stale directory', async () => {
    await read('M', 'maker:provider:list', [], async () => ({ ok: true, result: {
      providers: [{ id: 'a' }], providerContinuity: { stale: true, remainingMs: 1000 },
    } }));
    await vi.advanceTimersByTimeAsync(1001);
    await expect(read('M', 'maker:provider:list', [], async () => { throw failure(); })).rejects.toThrow('NOT_CONNECTED');
  });

  it('retires only the directory snapshot when a device is renamed or deleted', async () => {
    await readProviderDirectoryContinuity(async () => ({ devices: ['M'] }));
    await read('M', 'maker:provider:list', [], catalog);
    invalidateProviderDirectoryContinuity();
    await expect(readProviderDirectoryContinuity(async () => { throw Object.assign(new Error('down'), { statusCode: 503 }); }))
      .rejects.toMatchObject({ statusCode: 503 });
    expect(await read('M', 'maker:provider:list', [], async () => { throw failure(); }))
      .toMatchObject({ ok: true });
  });

  it('fences an in-flight directory response after a rename/delete mutation', async () => {
    let resolve!: (value: { devices: string[] }) => void;
    const pending = readProviderDirectoryContinuity(() => new Promise<{ devices: string[] }>(yes => { resolve = yes; }));
    invalidateProviderDirectoryContinuity();
    resolve({ devices: ['old'] });
    await expect(pending).rejects.toThrow('scope changed');
  });

  it('does not resurrect an older directory fallback from a concurrent refresh after a late 403', async () => {
    await read('N', 'maker:provider:list', [], catalog);
    await readProviderDirectoryContinuity(async () => ({ devices: ['old'] }));
    let rejectFirst!: (error: unknown) => void;
    const first = readProviderDirectoryContinuity(() => new Promise((_, reject) => { rejectFirst = reject; }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await first).toMatchObject({ stale: true });
    let resolveSecond!: (value: { devices: string[] }) => void;
    const presented: string[][] = [];
    const second = readProviderDirectoryContinuity(() => new Promise<{ devices: string[] }>(resolve => { resolveSecond = resolve; }))
      .then(value => { presented.push(value.value.devices); return { value }; }, error => ({ error }));
    rejectFirst(Object.assign(new Error('directory denied'), { statusCode: 403 }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(presented).not.toContainEqual(['old']);
    resolveSecond({ devices: ['fresh'] });
    await vi.advanceTimersByTimeAsync(0);
    const outcome = await second;
    if ('value' in outcome) expect(outcome.value).toMatchObject({ value: { devices: ['fresh'] }, stale: false });
    const later = await readProviderDirectoryContinuity<{ devices: string[] }>(async () => { throw failure(); })
      .then(value => value.value.devices, () => null);
    expect(later).not.toEqual(['old']);
    expect(await read('N', 'maker:provider:list', [], async () => { throw failure(); })).toMatchObject({ ok: true });
  });

  it('serves a live read without a continuity stamp when a brand-new target crosses the registry capacity', async () => {
    await read('neighbour', 'maker:provider:list', [], catalog);
    const current = captureProviderMetadataContinuityScope('neighbour');
    for (let i = 0; i < 1024; i++) {
      captureProviderMetadataContinuityScope(`capacity-target-${i}`);
      invalidate(`capacity-target-${i}`);
    }
    invalidate('brand-new-target');
    const request = vi.fn(oldHostCatalog);
    const result = await read('brand-new-target', 'maker:provider:list', [], request);
    expect(request).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: true, result: { providers: [{ id: 'a' }] } });
    expect((result as { result?: Record<string, unknown> }).result).not.toHaveProperty('providerContinuity');
    expect(captureProviderMetadataContinuityScope('brand-new-target')()).toBe(false);
    const deniedRequest = vi.fn(catalog);
    await expect(read('another-new-target', 'maker:provider:list', [], deniedRequest, () => false))
      .rejects.toThrow('Metadata scope changed');
    expect(deniedRequest).not.toHaveBeenCalled();
    const expired = vi.fn(async () => ({ ok: true as const, result: {
      providers: [], providerContinuity: { stale: true, remainingMs: 0 },
    } }));
    await expect(read('expired-new-target', 'maker:provider:list', [], expired))
      .rejects.toThrow('MODEL_VISIBILITY_NOT_READY');
    expect(current()).toBe(true);
    expect(await read('neighbour', 'maker:provider:list', [], async () => { throw failure(); }))
      .toMatchObject({ ok: true });
  });

  async function fillCapacity(): Promise<void> {
    await read('neighbour', 'maker:provider:list', [], catalog);
    for (let i = 0; i < 1024; i++) captureProviderMetadataContinuityScope(`capacity-${i}`);
  }

  it.each(['allowed', 'owner', 'endpoint'] as const)(
    'fences an in-flight live capacity read when %s changes before it resolves',
    async boundary => {
      await fillCapacity();
      let allowed = true;
      let resolveRequest!: (value: InvokeResultPayload) => void;
      const request = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { resolveRequest = resolve; }));
      const pending = read('new-target', 'maker:provider:list', [], request, () => allowed);
      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenCalledTimes(1);
      if (boundary === 'allowed') allowed = false;
      if (boundary === 'owner') identity.owner = 'owner-b:2';
      if (boundary === 'endpoint') identity.endpoint = 'https://b.invalid';
      resolveRequest({ ok: true, result: { providers: [{ id: 'old' }] } });
      await expect(pending).rejects.toThrow('Metadata scope changed');
    },
  );

  it('fences a sibling live capacity read after one explicit refusal', async () => {
    await fillCapacity();
    const denied = vi.fn(); const off = onProviderMetadataDenied(denied);
    try {
      let resolveDenied!: (value: InvokeResultPayload) => void;
      let resolveLate!: (value: InvokeResultPayload) => void;
      const deniedRequest = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { resolveDenied = resolve; }));
      const lateRequest = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { resolveLate = resolve; }));
      const first = read('race-target', 'maker:provider:list', [], deniedRequest);
      const second = read('race-target', 'maker:provider:list', [], lateRequest);
      await vi.advanceTimersByTimeAsync(0);
      expect(deniedRequest).toHaveBeenCalledTimes(1);
      expect(lateRequest).toHaveBeenCalledTimes(1);
      resolveDenied({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } });
      await expect(first).resolves.toMatchObject({ ok: false });
      expect(denied).toHaveBeenCalledExactlyOnceWith('race-target');
      resolveLate({ ok: true, result: { providers: [{ id: 'old' }] } });
      await expect(second).rejects.toThrow('Metadata scope changed');
      const after = vi.fn(catalog);
      await expect(read('race-target', 'maker:provider:list', [], after)).resolves.toMatchObject({ ok: true });
      expect(after).toHaveBeenCalledTimes(1);
      await expect(read('neighbour', 'maker:provider:list', [], async () => { throw failure(); }))
        .resolves.toMatchObject({ ok: true });
    } finally { off(); }
  });

  it('fences all in-flight live reads of one unregistered target on explicit invalidation', async () => {
    await fillCapacity();
    const denied = vi.fn(); const off = onProviderMetadataDenied(denied);
    try {
      let resolveA!: (value: InvokeResultPayload) => void;
      let resolveB!: (value: InvokeResultPayload) => void;
      const requestA = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { resolveA = resolve; }));
      const requestB = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { resolveB = resolve; }));
      const first = read('invalidate-target', 'maker:provider:list', [], requestA);
      const second = read('invalidate-target', 'maker:provider:list', [], requestB);
      await vi.advanceTimersByTimeAsync(0);
      invalidate('invalidate-target');
      resolveA({ ok: true, result: { providers: [{ id: 'old-a' }] } });
      resolveB({ ok: true, result: { providers: [{ id: 'old-b' }] } });
      const outcomes = await Promise.allSettled([first, second]);
      expect(outcomes.every(outcome => outcome.status === 'rejected')).toBe(true);
      expect(denied).not.toHaveBeenCalled();
      const after = vi.fn(catalog);
      await expect(read('invalidate-target', 'maker:provider:list', [], after)).resolves.toMatchObject({ ok: true });
      expect(after).toHaveBeenCalledTimes(1);
    } finally { off(); }
  });

  it('notifies and fences siblings after a thrown explicit live-read denial', async () => {
    await fillCapacity();
    const denied = vi.fn(); const off = onProviderMetadataDenied(denied);
    try {
      let resolveLate!: (value: InvokeResultPayload) => void;
      const late = read('throw-target', 'maker:provider:list', [], () => new Promise<InvokeResultPayload>(resolve => { resolveLate = resolve; }));
      const thrown = read('throw-target', 'maker:provider:list', [], async () => {
        throw Object.assign(new Error('[ACCESS_REVOKED] revoked'), { code: 'ACCESS_REVOKED' });
      });
      await expect(thrown).rejects.toThrow('ACCESS_REVOKED');
      expect(denied).toHaveBeenCalledExactlyOnceWith('throw-target');
      resolveLate({ ok: true, result: { providers: [{ id: 'old' }] } });
      await expect(late).rejects.toThrow('Metadata scope changed');
    } finally { off(); }
  });

  it('returns a transient live-read failure without fencing a successful sibling', async () => {
    await fillCapacity();
    const denied = vi.fn(); const off = onProviderMetadataDenied(denied);
    try {
      let resolveSuccess!: (value: InvokeResultPayload) => void;
      const success = read('transient-target', 'maker:provider:list', [], () => new Promise<InvokeResultPayload>(resolve => { resolveSuccess = resolve; }));
      const failed = read('transient-target', 'maker:provider:list', [], async () => ({ ok: false, error: { code: 'NOT_CONNECTED', message: 'down' } }));
      await expect(failed).resolves.toMatchObject({ ok: false });
      expect(denied).not.toHaveBeenCalled();
     resolveSuccess({ ok: true, result: { providers: [{ id: 'ok' }] } });
     await expect(success).resolves.toMatchObject({ ok: true });
   } finally { off(); }
 });

  it.each([
    ['envelope', { ok: false as const, error: { code: 'CHANNEL_NOT_ALLOWED' as const, message: "channel 'maker:agent:status' not allowed remotely" } }],
    ['ipc', { ok: false as const, error: { code: 'IPC_ERROR' as const, message: '[INVALID_PARAMS] Invalid account command' } }],
  ])('does not fence sibling reads when the target refuses one read as unsupported (%s)', async (_form, refusal) => {
    const denied = vi.fn(); const off = onProviderMetadataDenied(denied);
    try {
      await read('M', 'maker:provider:list', [], catalog);
      await pastFreshWindow();
      let resolveSibling!: (value: InvokeResultPayload) => void;
      const sibling = read('M', 'maker:provider:list', [], () => new Promise<InvokeResultPayload>(resolve => { resolveSibling = resolve; }));
      await vi.advanceTimersByTimeAsync(0);
      await expect(read('M', 'maker:agent:status', [], async () => refusal)).resolves.toBe(refusal);
      resolveSibling({ ok: true, result: { providers: [{ id: 'fresh' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } });
      await expect(sibling).resolves.toMatchObject({ ok: true, result: { providers: [{ id: 'fresh' }] } });
      expect(denied).not.toHaveBeenCalled();
      expect(captureProviderMetadataContinuityScope('M')()).toBe(true);
    } finally { off(); }
  });

  it('fences siblings after a non-temporary live-read failure', async () => {
    await fillCapacity();
    const denied = vi.fn(); const off = onProviderMetadataDenied(denied);
    try {
      let resolveLate!: (value: InvokeResultPayload) => void;
      const late = read('expired-target', 'maker:provider:list', [], () => new Promise<InvokeResultPayload>(resolve => { resolveLate = resolve; }));
      const expired = read('expired-target', 'maker:provider:list', [], async () => ({ ok: true, result: {
        providers: [], providerContinuity: { stale: true, remainingMs: 0 },
      } }));
      await expect(expired).rejects.toThrow('MODEL_VISIBILITY_NOT_READY');
      expect(denied).not.toHaveBeenCalled();
      resolveLate({ ok: true, result: { providers: [{ id: 'old' }] } });
      await expect(late).rejects.toThrow('Metadata scope changed');
    } finally { off(); }
  });

 it('bounds the live-read fence and cleans it after all requests settle', async () => {
    await fillCapacity();
    const resolvers: Array<(value: InvokeResultPayload) => void> = [];
    const requests = Array.from({ length: 256 }, (_, index) => vi.fn(() =>
      new Promise<InvokeResultPayload>(resolve => { resolvers[index] = resolve; })));
    const pending = requests.map((request, index) => read(`flood-${index}`, 'maker:provider:list', [], request));
    await vi.advanceTimersByTimeAsync(0);
    await expect(read('flood-overflow', 'maker:provider:list', [], catalog)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    for (const resolve of resolvers) resolve({ ok: true, result: { providers: [] } });
    await Promise.all(pending);
    const after = vi.fn(catalog);
    await expect(read('flood-after', 'maker:provider:list', [], after)).resolves.toMatchObject({ ok: true });
  });

  it.each(['wall', 'mono'] as const)(
    'does not bypass a positive upstream budget when the %s clock expires first',
    async boundary => {
      vi.useRealTimers();
      const wallBase = 1_000_000, monoBase = 2_000_000;
      const wallNow = vi.spyOn(Date, 'now').mockReturnValue(wallBase);
      const monoNow = vi.spyOn(performance, 'now').mockReturnValue(monoBase);
      try {
        await fillCapacity();
        let resolveRequest!: (value: InvokeResultPayload) => void;
        const request = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { resolveRequest = resolve; }));
        const pending = read('budget-expired', 'maker:provider:list', [], request);
        if (boundary === 'wall') wallNow.mockReturnValue(wallBase + 1_001);
        else monoNow.mockReturnValue(monoBase + 1_001);
        resolveRequest({ ok: true, result: { providers: [], providerContinuity: {
          stale: true, remainingMs: 1_000,
        } } });
        await expect(pending).rejects.toThrow('MODEL_VISIBILITY_NOT_READY');
      } finally {
        wallNow.mockRestore(); monoNow.mockRestore(); vi.useRealTimers();
      }
    },
  );

  it('decrements an existing positive stamp and preserves stale; an unstamped result stays raw', async () => {
    vi.useRealTimers();
    const wallBase = 1_000_000, monoBase = 2_000_000;
    const wallNow = vi.spyOn(Date, 'now').mockReturnValue(wallBase);
    const monoNow = vi.spyOn(performance, 'now').mockReturnValue(monoBase);
    try {
      await fillCapacity();
      let resolveRequest!: (value: InvokeResultPayload) => void;
      const request = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { resolveRequest = resolve; }));
      const pending = read('budget-unexpired', 'maker:provider:list', [], request);
      wallNow.mockReturnValue(wallBase + 400);
      monoNow.mockReturnValue(monoBase + 200);
      resolveRequest({ ok: true, result: { providers: [], providerContinuity: {
        stale: true, remainingMs: 1_000,
      } } });
      const result = await pending;
      expect(result).toMatchObject({ ok: true, result: { providers: [],
        providerContinuity: { stale: true, remainingMs: 600 } } });
      const noStamp = await read('budget-no-stamp', 'maker:provider:list', [], async () => ({
        ok: true, result: { providers: [] },
      }));
      expect(noStamp).toMatchObject({ ok: true, result: { providers: [] } });
      expect((noStamp as { result?: Record<string, unknown> }).result).not.toHaveProperty('providerContinuity');
    } finally {
      wallNow.mockRestore(); monoNow.mockRestore(); vi.useRealTimers();
    }
  });

  it('does not register never-read targets from invalidation at capacity', async () => {
    invalidate();
    const neighbour = captureProviderMetadataContinuityScope('neighbour');
    await read('neighbour', 'maker:provider:list', [], catalog);
    for (let index = 0; index < 1024; index += 1) invalidate('unregistered-' + index);
    expect(await read('brand-new-target', 'maker:provider:list', [], catalog)).toMatchObject({ ok: true });
    expect(neighbour()).toBe(true);
    expect(await read('neighbour', 'maker:provider:list', [], async () => { throw failure(); })).toMatchObject({ ok: true });
  });


  it('passes an old-host object through without synthesizing a stamp and does not cache it', async () => {
    const old = { ok: true as const, result: { providers: [{ id: 'old' }] } };
    expect(await read('old-host', 'maker:provider:list', [], async () => old)).toEqual(old);
    await expect(read('old-host', 'maker:provider:list', [], async () => { throw failure(); }))
      .rejects.toThrow('NOT_CONNECTED');
  });

  it('does not resurrect a prior stamped snapshot when the next old-host reply has no stamp', async () => {
    await read('downgrade', 'maker:provider:list', [], catalog);
    await pastFreshWindow();
    const old = await read('downgrade', 'maker:provider:list', [], oldHostCatalog);
    expect(old).toEqual({ ok: true, result: { providers: [{ id: 'a' }] } });
    await expect(read('downgrade', 'maker:provider:list', [], async () => { throw failure(); }))
      .rejects.toThrow('NOT_CONNECTED');
  });

  it('notifies once per denial episode and re-arms only on fresh same-resource success or permission change', async () => {
    const notified = vi.fn();
    const off = onProviderMetadataDenied(notified);
    try {
      const denial = { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } };
      await read('M', 'maker:provider:list', [], async () => denial);
      await read('M', 'maker:provider:list', [], async () => denial);
      expect(notified).toHaveBeenCalledTimes(1);
      invalidate('M', { keepDenialNotifications: true });
      await read('M', 'maker:provider:list', [], async () => denial);
      expect(notified).toHaveBeenCalledTimes(1);
      await read('M', 'maker:get-capabilities', [], async () => ({ ok: true as const, result: {} }));
      await read('M', 'maker:provider:list', [], async () => denial);
      expect(notified).toHaveBeenCalledTimes(1);
      invalidate('M');
      await read('M', 'maker:provider:list', [], async () => denial);
      expect(notified).toHaveBeenCalledTimes(2);
      await read('M', 'maker:provider:list', [], catalog);
      await pastFreshWindow();
      await read('M', 'maker:provider:list', [], async () => denial);
      expect(notified).toHaveBeenCalledTimes(3);
    } finally {
      off();
    }
  });

  it('does not re-arm a denial episode from a stale forwarded snapshot', async () => {
    const notified = vi.fn();
    const off = onProviderMetadataDenied(notified);
    try {
      const denial = { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } };
      await read('M', 'maker:provider:list', [], async () => denial);
      expect(notified).toHaveBeenCalledTimes(1);
      await read('M', 'maker:provider:list', [], async () => ({ ok: true as const, result: {
        providers: [{ id: 'a' }], providerContinuity: { stale: true, remainingMs: 60_000 },
      } }));
      await pastFreshWindow();
      await read('M', 'maker:provider:list', [], async () => denial);
      expect(notified).toHaveBeenCalledTimes(1);
      await read('M', 'maker:provider:list', [], catalog);
      await pastFreshWindow();
      await read('M', 'maker:provider:list', [], async () => denial);
      expect(notified).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });
  it('propagates a registered neighbour first denial after many live-only target episodes', async () => {
    const b = hexTarget('registered-b');
    const cId = hexTarget('registered-c');
    await read(b, 'maker:provider:list', [], catalog);
    await read(cId, 'maker:provider:list', [], catalog);
    await fillCapacity();
    const notified: string[] = [];
    const off = onProviderMetadataDenied(target => notified.push(target));
    try {
      const denial = { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } };
      const liveExtra = hexTarget('live-extra');
      for (let i = 0; i < 1280; i++) {
        await read(hexTarget('live-denied-' + i), 'maker:provider:list', [], async () => denial);
      }
      expect(notified.filter(target => target === b)).toHaveLength(0);
      await read(b, 'maker:agent:status', ['codex'], async () => denial);
      expect(notified.filter(target => target === b)).toHaveLength(1);
      await expect(read(b, 'maker:provider:list', [], async () => { throw failure(); }))
        .rejects.toThrow('NOT_CONNECTED');
      await read(b, 'maker:agent:status', ['codex'], async () => denial);
      expect(notified.filter(target => target === b)).toHaveLength(1);
      expect(await read(cId, 'maker:provider:list', [], async () => { throw failure(); }))
        .toMatchObject({ ok: true });
      await read(liveExtra, 'maker:provider:list', [], async () => denial);
      expect(notified.filter(target => target === liveExtra)).toHaveLength(1);
      await read(liveExtra, 'maker:provider:list', [], async () => denial);
      expect(notified.filter(target => target === liveExtra)).toHaveLength(1);
    } finally {
      off();
    }
  });
  it.each([false, true])('does not rearm overflow denials from an unrelated fresh success (liveOnly=%s)', async liveOnly => {
    if (liveOnly) await fillCapacity();
    const targetId = liveOnly ? 'overflow-live' : 'overflow-registered';
    const notifications: string[] = [];
    const off = onProviderMetadataDenied(target => notifications.push(target));
    try {
      const denial = { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } };
      for (let i = 0; i < 64; i++) {
        await read(targetId, PROVIDER_GROUP_REMOTE_CHANNEL,
          [{ action: 'view', providerId: 'openai', model: 'm' + i }], async () => denial);
      }
      await read(targetId, 'maker:get-capabilities', ['codex'], async () => denial);
      const afterFirst = notifications.filter(target => target === targetId).length;
      expect(afterFirst).toBe(65);
      for (let i = 0; i < 4; i++) {
        await read(targetId, 'maker:provider:list', [], emptyCatalog);
        await read(targetId, 'maker:get-capabilities', ['codex'], async () => denial);
      }
      expect(notifications.filter(target => target === targetId)).toHaveLength(afterFirst);
      await read(targetId, 'maker:get-capabilities', ['codex'], catalog);
      await pastFreshWindow();
      await read(targetId, 'maker:get-capabilities', ['codex'], async () => denial);
      expect(notifications.filter(target => target === targetId)).toHaveLength(afterFirst + 1);
    } finally {
      off();
    }
  });
  it.each([false, true])('keeps a fresh provider-list rearm across unrelated group-view successes (liveOnly=%s)', async liveOnly => {
    if (liveOnly) await fillCapacity();
    const targetId = liveOnly ? 'rearm-live' : 'rearm-registered';
    const notifications: string[] = [];
    const off = onProviderMetadataDenied(target => notifications.push(target));
    try {
      const denial = { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } };
      for (let i = 0; i < 64; i++) {
        await read(targetId, PROVIDER_GROUP_REMOTE_CHANNEL,
          [{ action: 'view', providerId: 'openai', model: 'denied-' + i }], async () => denial);
      }
      await read(targetId, 'maker:get-capabilities', ['codex'], async () => denial);
      expect(notifications.filter(target => target === targetId)).toHaveLength(65);
      expect(await read(targetId, 'maker:provider:list', [], catalog)).toMatchObject({ ok: true });
      const groupSuccess = async () => ({ ok: true as const, result: {
        members: [], providerContinuity: { stale: false, remainingMs: 60_000 },
      } });
      for (let i = 0; i < 64; i++) {
        await read(targetId, PROVIDER_GROUP_REMOTE_CHANNEL,
          [{ action: 'view', providerId: 'openai', model: 'fresh-' + i }], groupSuccess);
      }
      const before = notifications.filter(target => target === targetId).length;
      await pastFreshWindow();
      await read(targetId, 'maker:provider:list', [], async () => denial);
      expect(notifications.filter(target => target === targetId)).toHaveLength(before + 1);
      await read(targetId, PROVIDER_GROUP_REMOTE_CHANNEL,
        [{ action: 'view', providerId: 'openai', model: 'fresh-0' }], async () => denial);
      expect(notifications.filter(target => target === targetId)).toHaveLength(before + 2);
      await read(targetId, PROVIDER_GROUP_REMOTE_CHANNEL,
        [{ action: 'view', providerId: 'openai', model: 'fresh-0' }], async () => denial);
      expect(notifications.filter(target => target === targetId)).toHaveLength(before + 2);
    } finally {
      off();
    }
  });
  it.each([false, true])('retires a visible target after more group successes than the dedup budget (liveOnly=%s)', async liveOnly => {
    if (liveOnly) await fillCapacity();
    const targetId = liveOnly ? 'visible-live' : 'visible-registered';
    const notifications: string[] = [];
    const off = onProviderMetadataDenied(target => notifications.push(target));
    try {
      const denial = { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } };
      for (let i = 0; i < 64; i++) {
        await read(targetId, PROVIDER_GROUP_REMOTE_CHANNEL,
          [{ action: 'view', providerId: 'openai', model: 'denied-' + i }], async () => denial);
      }
      await read(targetId, 'maker:get-capabilities', ['codex'], async () => denial);
      await read(targetId, 'maker:provider:list', [], catalog);
      const groupSuccess = async () => ({ ok: true as const, result: {
        members: [], providerContinuity: { stale: false, remainingMs: 60_000 },
      } });
      for (let i = 0; i < 65; i++) {
        await read(targetId, PROVIDER_GROUP_REMOTE_CHANNEL,
          [{ action: 'view', providerId: 'openai', model: 'fresh-' + i }], groupSuccess);
      }
      const before = notifications.filter(target => target === targetId).length;
      await read(targetId, PROVIDER_GROUP_REMOTE_CHANNEL,
        [{ action: 'view', providerId: 'openai', model: 'fresh-0' }], async () => denial);
      expect(notifications.filter(target => target === targetId)).toHaveLength(before + 1);
    } finally {
      off();
    }
  });
  it('does not let one target resource flood suppress a neighbour first denial', async () => {
    const notified: string[] = [];
    const off = onProviderMetadataDenied(target => notified.push(target));
    try {
      await read('healthy-b', 'maker:provider:list', [], catalog);
      await read('healthy-c', 'maker:provider:list', [], catalog);
      const denial = { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } };
      for (let i = 0; i < 16_384; i++) {
        await read('flood-a', PROVIDER_GROUP_REMOTE_CHANNEL,
          [{ action: 'view', providerId: 'p', model: `m${i}` }], async () => denial);
      }
      expect(notified.filter(target => target === 'healthy-b')).toHaveLength(0);
      await read('healthy-b', 'maker:agent:status', ['codex'], async () => denial);
      expect(notified.filter(target => target === 'healthy-b')).toHaveLength(1);
      await expect(read('healthy-b', 'maker:provider:list', [], async () => { throw failure(); }))
        .rejects.toThrow('NOT_CONNECTED');
      await read('healthy-b', 'maker:agent:status', ['codex'], async () => denial);
      expect(notified.filter(target => target === 'healthy-b')).toHaveLength(1);
      expect(await read('healthy-c', 'maker:provider:list', [], async () => { throw failure(); }))
        .toMatchObject({ ok: true });
      await fillCapacity();
      await read('live-healthy-b', 'maker:provider:list', [], async () => denial);
      expect(notified.filter(target => target === 'live-healthy-b')).toHaveLength(1);
      await read('live-healthy-b', 'maker:provider:list', [], async () => denial);
      expect(notified.filter(target => target === 'live-healthy-b')).toHaveLength(1);
      expect(await read('neighbour', 'maker:provider:list', [], async () => { throw failure(); }))
        .toMatchObject({ ok: true });
    } finally {
      off();
    }
  });
  it('fences live capacity denials without a repeat notification loop and re-arms after success', async () => {
    await fillCapacity();
    const notified = vi.fn();
    const off = onProviderMetadataDenied(notified);
    try {
      const denial = { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } };
      await read('live-target', 'maker:provider:list', [], async () => denial);
      await read('live-target', 'maker:provider:list', [], async () => denial);
      expect(notified).toHaveBeenCalledTimes(1);
      await read('live-target', 'maker:provider:list', [], catalog);
      await read('live-target', 'maker:provider:list', [], async () => denial);
      expect(notified).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });




  it('keeps production Fast-policy failures terminal while treating group-handler UNAVAILABLE as temporary', () => {
    expect(isTemporaryProviderMetadataFailure(Object.assign(
      new Error('[REMOTE_AGENT_UNAVAILABLE] Subscription Fast policy executor is unreachable'),
      { code: 'IPC_ERROR' },
    ))).toBe(false);
    expect(isTemporaryProviderMetadataFailure(Object.assign(
      new Error('[UNAVAILABLE] provider groups are not ready yet'),
      { code: 'IPC_ERROR' },
    ))).toBe(true);
  });

  it('keeps array-form allowed reads raw and uncached', async () => {
    const agents = ['claude-code', 'codex'];
    expect(await read('A', 'maker:list-available-agents', [], async () => ({ ok: true, result: agents })))
      .toEqual({ ok: true, result: agents });
    await expect(read('A', 'maker:list-available-agents', [], async () => { throw failure(); }))
      .rejects.toThrow('NOT_CONNECTED');
  });

  it('treats the dispatch group-handler startup [UNAVAILABLE] as temporary without clearing the target', async () => {
    const groupView = { providerId: 'openai', config: null, members: [],
      providerContinuity: { stale: false, remainingMs: 30 * 60_000 } };
    const notReady = { ok: false as const, error: { code: 'IPC_ERROR' as const,
      message: '[UNAVAILABLE] provider groups are not ready yet' } };
    await read('M', 'maker:provider:list', [], catalog);
    await expect(read('M', PROVIDER_GROUP_REMOTE_CHANNEL,
      [{ action: 'view', providerId: 'openai' }], async () => notReady)).resolves.toBe(notReady);
    expect(await read('M', 'maker:provider:list', [], async () => { throw failure(); }))
      .toMatchObject({ ok: true, result: { providers: [{ id: 'a' }] } });
    await read('M', PROVIDER_GROUP_REMOTE_CHANNEL,
      [{ action: 'view', providerId: 'openai' }], async () => ({ ok: true, result: groupView }));
    expect(await read('M', PROVIDER_GROUP_REMOTE_CHANNEL,
      [{ action: 'view', providerId: 'openai' }], async () => notReady))
      .toMatchObject({ ok: true, result: { providerContinuity: { stale: true } } });
  });

  it('notifies mounted directory consumers only for an authoritative late 403', async () => {
    const directoryEpoch = providerDirectoryGeneration();
    const denied = vi.fn();
    const off = onProviderDirectoryDenied(denied);
    try {
      await readProviderDirectoryContinuity(async () => ({ devices: [{ deviceId: 'M' }] }));
      let reject!: (error: unknown) => void;
      const pending = readProviderDirectoryContinuity(() => new Promise((_, fail) => { reject = fail; }));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await pending).toMatchObject({ stale: true });
      reject(Object.assign(new Error('denied'), { statusCode: 403 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(denied).toHaveBeenCalledTimes(1);
      expect(providerDirectoryGeneration()).toBe(directoryEpoch);

      await readProviderDirectoryContinuity(async () => ({ devices: [{ deviceId: 'M' }] }));
      const transient = readProviderDirectoryContinuity(() => new Promise((_, fail) => { reject = fail; }));
      await vi.advanceTimersByTimeAsync(2_000);
      await transient;
      reject(Object.assign(new Error('busy'), { statusCode: 503 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(denied).toHaveBeenCalledTimes(1);
      expect(providerDirectoryGeneration()).toBe(directoryEpoch);
    } finally { off(); }
  });

  it('does not notify the new owner for an old-owner directory denial', async () => {
    const denied = vi.fn();
    const off = onProviderDirectoryDenied(denied);
    try {
      await readProviderDirectoryContinuity(async () => ({ devices: ['old-owner'] }));
      let reject!: (error: unknown) => void;
      const pending = readProviderDirectoryContinuity(() => new Promise((_, fail) => { reject = fail; }));
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;
      identity.owner = 'owner-b:2';
      reject(Object.assign(new Error('denied'), { statusCode: 403 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(denied).not.toHaveBeenCalled();
    } finally { off(); }
  });

  it('retains a device directory on actual HTTP 503/429 errors, but never on 403', async () => {
    await readProviderDirectoryContinuity(async () => ({ devices: ['M'] }));
    for (const statusCode of [503, 429]) {
      expect(await readProviderDirectoryContinuity(async () => { throw { statusCode, code: 'SERVER_ERROR' }; }))
        .toMatchObject({ value: { devices: ['M'] }, stale: true });
    }
    await expect(readProviderDirectoryContinuity(async () => { throw { statusCode: 403, code: 'PERMISSION_DENIED' }; }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(readProviderDirectoryContinuity(async () => { throw { statusCode: 503 }; })).rejects.toMatchObject({ statusCode: 503 });
  });
  it('retires only the agent-status target on a real agents-changed push and keeps a healthy neighbour', async () => {
    const handlers: Array<(env: Envelope) => void> = [];
    const handledResults: boolean[] = [];
    const transport = { onFrame: (callback: (env: Envelope) => void) => { handlers.push(callback); return () => undefined; } };
    transport.onFrame((env) => { handledResults.push(handleProviderMetadataSourcePush(env)); });
    const deliver = (env: Envelope): boolean => {
      const start = handledResults.length;
      for (const callback of handlers) callback(env);
      return handledResults[start] ?? false;
    };
    const agentStatus = (binaryReady: boolean, remainingMs: number): InvokeResultPayload => ({
      ok: true, result: { binaryReady, authReady: true, providerContinuity: { stale: false, remainingMs } },
    });
    const push = (src: string, channel: string): Envelope => ({ v: 1, kind: 'push', src, payload: { channel } });

    await read('A', 'maker:agent:status', ['codex'], async () => agentStatus(false, 20 * 60_000));
    await read('B', 'maker:agent:status', ['codex'], async () => agentStatus(true, 10 * 60_000));
    const bScope = captureProviderMetadataContinuityScope('B');
    const aScope = captureProviderMetadataContinuityScope('A');
    const bBefore = await read('B', 'maker:agent:status', ['codex'], async () => { throw failure(); });
    expect(bBefore).toMatchObject({ ok: true, result: { binaryReady: true, providerContinuity: { stale: true } } });

    let resolveLate!: (value: InvokeResultPayload) => void;
    const lateRequest = vi.fn().mockImplementationOnce(() => new Promise<InvokeResultPayload>(resolve => { resolveLate = resolve; }))
      .mockRejectedValue(failure());
    const late = read('A', 'maker:agent:status', ['codex'], lateRequest);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver(push('A', 'maker:agents:changed'))).toBe(true);
    expect(aScope()).toBe(false);
    resolveLate(agentStatus(false, 20 * 60_000));
    await expect(late).rejects.toThrow('NOT_CONNECTED');
    expect(lateRequest).toHaveBeenCalledTimes(2);

    await expect(read('A', 'maker:agent:status', ['codex'], async () => { throw failure(); }))
      .rejects.toThrow('NOT_CONNECTED');
    const bAfter = await read('B', 'maker:agent:status', ['codex'], async () => { throw failure(); });
    expect(bAfter).toMatchObject({ ok: true, result: { binaryReady: true, providerContinuity: { stale: true } } });
    expect(bScope()).toBe(true);
    const bBeforeRemaining = (bBefore as { result?: { providerContinuity?: { remainingMs?: number } } }).result?.providerContinuity?.remainingMs ?? 0;
    const bAfterRemaining = (bAfter as { result?: { providerContinuity?: { remainingMs?: number } } }).result?.providerContinuity?.remainingMs ?? 0;
    expect(bAfterRemaining).toBeLessThanOrEqual(bBeforeRemaining);

    const fresh = await read('A', 'maker:agent:status', ['codex'], async () => agentStatus(true, 20 * 60_000));
    expect(fresh).toMatchObject({ ok: true, result: { binaryReady: true, providerContinuity: { stale: false } } });
    expect(handleProviderMetadataSourcePush(push('A', 'maker:agent:status'))).toBe(false);
    expect(await read('A', 'maker:agent:status', ['codex'], async () => { throw failure(); }))
      .toMatchObject({ ok: true, result: { binaryReady: true, providerContinuity: { stale: true } } });

    await read('A', 'maker:agent:status', ['codex'], async () => agentStatus(true, 20 * 60_000));
    expect(handleProviderMetadataSourcePush(push('A', 'maker:provider:changed'))).toBe(true);
    await expect(read('A', 'maker:agent:status', ['codex'], async () => { throw failure(); }))
      .rejects.toThrow('NOT_CONNECTED');

    await read('A', 'maker:agent:status', ['codex'], async () => agentStatus(true, 20 * 60_000));
    expect(handleProviderMetadataSourcePush(push('A', PROVIDER_GROUP_IPC.CHANGED))).toBe(true);
    await expect(read('A', 'maker:agent:status', ['codex'], async () => { throw failure(); }))
      .rejects.toThrow('NOT_CONNECTED');

    await read('A', 'maker:agent:status', ['codex'], async () => agentStatus(true, 20 * 60_000));
    const rpcScope = captureProviderMetadataContinuityScope('A');
    expect(handleProviderMetadataSourcePush(push('A', PROVIDER_GROUP_REMOTE_CHANNEL))).toBe(false);
    expect(rpcScope()).toBe(true);
    expect(await read('A', 'maker:agent:status', ['codex'], async () => { throw failure(); }))
      .toMatchObject({ ok: true, result: { binaryReady: true, providerContinuity: { stale: true } } });
  });
});

describe('controlled routed catalog continuity', () => {
  const routedRead = (agentDeviceId: string, channel = 'maker:provider:list', args: unknown[] = []) => [
    { op: 'read', agentDeviceId, channel, args },
  ];

  it('reuses one routed catalog read within the fresh window and invalidates only routed entries on controlled push', async () => {
    const directRequest = vi.fn(catalog);
    const routedRequest = vi.fn(catalog);
    await read('B', 'maker:provider:list', [], directRequest);
    await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), routedRequest);
    await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), routedRequest);
    expect(routedRequest).toHaveBeenCalledTimes(1);

    expect(handleProviderMetadataSourcePush({
      v: 1, kind: 'push', src: 'B', payload: { channel: CONTROLLED_MODEL_CATALOG_CHANGED },
    })).toBe(true);
    await read('B', 'maker:provider:list', [], directRequest);
    expect(directRequest).toHaveBeenCalledTimes(1);
    await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), routedRequest);
    expect(routedRequest).toHaveBeenCalledTimes(2);

    expect(handleProviderMetadataSourcePush({
      v: 1, kind: 'push', src: providerShareHostPeer('a', 'owner-host'),
      payload: { channel: 'maker:provider:changed' },
    })).toBe(true);
    await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), routedRequest);
    expect(routedRequest).toHaveBeenCalledTimes(3);
  });

  it('isolates a single routed source denial from the task host and healthy sibling routes', async () => {
    const notified = vi.fn();
    const off = onProviderMetadataDenied(notified);
    try {
      await read('B', 'maker:provider:list', [], catalog);
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), catalog);
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:b'), catalog);
      await pastFreshWindow();

      const denied: InvokeResultPayload = {
        ok: false,
        error: { code: 'IPC_ERROR', message: '[REMOTE_AGENT_SHARE_UNAVAILABLE] denied' },
      };
      expect(await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), async () => denied)).toBe(denied);
      expect(notified).toHaveBeenCalledExactlyOnceWith(modelCatalogKey('share:a', 'B'));

      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), async () => { throw failure(); }))
        .rejects.toThrow('NOT_CONNECTED');
      expect(await read('B', 'maker:provider:list', [], async () => { throw failure(); }))
        .toMatchObject({ ok: true, result: { providerContinuity: { stale: true } } });
      expect(await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:b'), async () => { throw failure(); }))
        .toMatchObject({ ok: true, result: { providerContinuity: { stale: true } } });

      invalidate('B');
      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:b'), async () => { throw failure(); }))
        .rejects.toThrow('NOT_CONNECTED');
    } finally { off(); }
  });

  it('keeps locations, share-directory retry, agent status and live shared-group status uncached in the fresh window', async () => {
    const liveCases: Array<{ label: string; channel: string; args: unknown[]; result: InvokeResultPayload }> = [
      {
        label: 'locations',
        channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
        args: [{ op: 'locations' }],
        result: { ok: true, result: { status: 'complete', locations: [{ agentDeviceId: 'share:a', name: 'A' }] } },
      },
      {
        label: 'retry-share-directory',
        channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
        args: [{ op: CONTROLLED_MODEL_CATALOG_RETRY_SHARE, agentDeviceId: 'share:a' }],
        result: { ok: true, result: { ok: true, receivedChangeSequence: 1 } },
      },
      {
        label: 'routed agent status',
        channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
        args: routedRead('share:a', 'maker:agent:status', ['codex']),
        result: { ok: true, result: { running: true, providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } },
      },
      {
        label: 'routed live group status',
        channel: CONTROLLED_MODEL_CATALOG_CHANNEL,
        args: routedRead('share:a', 'maker:provider:list', [{ [PROVIDER_SHARE_GROUP_STATUS_REQUEST]: true }]),
        result: { ok: true, result: { providers: [{ id: 'a' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } },
      },
      {
        label: 'direct live group status',
        channel: 'maker:provider:list',
        args: [{ [PROVIDER_SHARE_GROUP_STATUS_REQUEST]: true }],
        result: { ok: true, result: { providers: [{ id: 'a' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } },
      },
    ];
    for (const item of liveCases) {
      const request = vi.fn(async () => item.result);
      await read('B', item.channel, item.args, request);
      await read('B', item.channel, item.args, request);
      expect(request, item.label).toHaveBeenCalledTimes(2);
    }
  });

  it('does not return a cached owner catalog for an explicit routed live share read', async () => {
    const args = routedRead('share:a', 'maker:provider:list', [{ liveShareCatalog: true }]);
    const request = vi.fn(catalog);
    await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, args, request);
    request.mockRejectedValueOnce(failure());
    await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, args, request)).rejects.toThrow('NOT_CONNECTED');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('retries a routed read once when controlled catalog changes arrive mid-flight', async () => {
    let finish!: (value: InvokeResultPayload) => void;
    const request = vi.fn()
      .mockImplementationOnce(() => new Promise<InvokeResultPayload>(resolve => { finish = resolve; }))
      .mockImplementationOnce(emptyCatalog);
    const pending = read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), request);
    handleProviderMetadataSourcePush({
      v: 1, kind: 'push', src: 'B', payload: { channel: CONTROLLED_MODEL_CATALOG_CHANGED },
    });
    finish(await catalog());
    await expect(pending).resolves.toMatchObject({ ok: true, result: { providers: [] } });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not fence a concurrent sibling read into Metadata scope changed after a non-denial PRECONDITION_FAILED', async () => {
    const notified = vi.fn();
    const off = onProviderMetadataDenied(notified);
    try {
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a', 'maker:provider:list'), catalog);
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a', 'maker:get-capabilities', ['codex']), catalog);
      await pastFreshWindow();

      let resolveSibling!: (value: InvokeResultPayload) => void;
      const sibling = read(
        'B',
        CONTROLLED_MODEL_CATALOG_CHANNEL,
        routedRead('share:a', 'maker:get-capabilities', ['codex']),
        () => new Promise<InvokeResultPayload>(resolve => { resolveSibling = resolve; }),
      );
      await vi.advanceTimersByTimeAsync(0);

      const precondition: InvokeResultPayload = {
        ok: false,
        error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] Model source is unavailable on the task computer' },
      };
      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a', 'maker:provider:list'), async () => precondition))
        .resolves.toBe(precondition);
      expect(notified).not.toHaveBeenCalled();

      resolveSibling({ ok: true, result: { availableModels: [{ id: 'fresh' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } });
      await expect(sibling).resolves.toMatchObject({ ok: true, result: { availableModels: [{ id: 'fresh' }] } });

      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a', 'maker:provider:list'), async () => { throw failure(); }))
        .rejects.toThrow('NOT_CONNECTED');
      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a', 'maker:get-capabilities', ['codex']), async () => { throw failure(); }))
        .rejects.toThrow('NOT_CONNECTED');
    } finally {
      off();
    }
  });

  it('keeps sibling reads and cached sibling resources intact on remote MODEL_VISIBILITY_NOT_READY without serving stale cache', async () => {
    const notified = vi.fn();
    const off = onProviderMetadataDenied(notified);
    try {
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a', 'maker:provider:list'), catalog);
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a', 'maker:get-capabilities', ['codex']), catalog);
      await pastFreshWindow();

      let resolveSibling!: (value: InvokeResultPayload) => void;
      const sibling = read(
        'B',
        CONTROLLED_MODEL_CATALOG_CHANNEL,
        routedRead('share:a', 'maker:get-capabilities', ['codex']),
        () => new Promise<InvokeResultPayload>(resolve => { resolveSibling = resolve; }),
      );
      await vi.advanceTimersByTimeAsync(0);

      const notReady: InvokeResultPayload = {
        ok: false,
        error: { code: 'IPC_ERROR', message: '[MODEL_VISIBILITY_NOT_READY] Model source directory is temporarily unavailable' },
      };
      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a', 'maker:provider:list'), async () => notReady))
        .resolves.toBe(notReady);
      expect(notified).not.toHaveBeenCalled();

      resolveSibling({ ok: true, result: { availableModels: [{ id: 'live' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } });
      await expect(sibling).resolves.toMatchObject({ ok: true, result: { availableModels: [{ id: 'live' }] } });

      await pastFreshWindow();
      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a', 'maker:get-capabilities', ['codex']), async () => { throw failure(); }))
        .resolves.toMatchObject({ ok: true, result: { availableModels: [{ id: 'live' }], providerContinuity: { stale: true } } });
      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a', 'maker:provider:list'), async () => { throw failure(); }))
        .rejects.toThrow('NOT_CONNECTED');
    } finally {
      off();
    }
  });

  it('returns the failure envelope symmetrically to coalesced callers and still fences concurrent siblings on true denial', async () => {
    const notified = vi.fn();
    const off = onProviderMetadataDenied(notified);
    try {
      let finishCoalesced!: (value: InvokeResultPayload) => void;
      const coalescedRequest = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { finishCoalesced = resolve; }));
      const first = read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:coalesce', 'maker:provider:list'), coalescedRequest);
      const follower = read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:coalesce', 'maker:provider:list'), coalescedRequest);
      await vi.advanceTimersByTimeAsync(0);
      expect(coalescedRequest).toHaveBeenCalledTimes(1);
      const refused: InvokeResultPayload = {
        ok: false,
        error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] Model source is unavailable on the task computer' },
      };
      finishCoalesced(refused);
      await expect(first).resolves.toEqual(refused);
      await expect(follower).resolves.toEqual(refused);

      let resolveLate!: (value: InvokeResultPayload) => void;
      const late = read(
        'B',
        CONTROLLED_MODEL_CATALOG_CHANNEL,
        routedRead('share:revoked', 'maker:get-capabilities', ['codex']),
        () => new Promise<InvokeResultPayload>(resolve => { resolveLate = resolve; }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const denied: InvokeResultPayload = {
        ok: false,
        error: { code: 'IPC_ERROR', message: '[REMOTE_AGENT_SHARE_REMOVED] removed' },
      };
      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:revoked', 'maker:provider:list'), async () => denied))
        .resolves.toBe(denied);
      expect(notified).toHaveBeenCalledWith(modelCatalogKey('share:revoked', 'B'));
      resolveLate({ ok: true, result: { availableModels: [{ id: 'stale' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } });
      await expect(late).rejects.toThrow('Metadata scope changed');
    } finally {
      off();
    }
  });

  it('drops stale cache on forwarded snapshot-expired without fencing a live sibling and keeps liveOnly PRECONDITION_FAILED non-fencing', async () => {
    await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:exp', 'maker:provider:list'), catalog);
    await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:exp', 'maker:get-capabilities', ['codex']), catalog);
    await pastFreshWindow();

    let resolveSibling!: (value: InvokeResultPayload) => void;
    const sibling = read(
      'B',
      CONTROLLED_MODEL_CATALOG_CHANNEL,
      routedRead('share:exp', 'maker:get-capabilities', ['codex']),
      () => new Promise<InvokeResultPayload>(resolve => { resolveSibling = resolve; }),
    );
    await vi.advanceTimersByTimeAsync(0);

    const forwardedExpired: InvokeResultPayload = {
      ok: false,
      error: { code: 'IPC_ERROR', message: '[MODEL_VISIBILITY_NOT_READY] Provider directory snapshot expired' },
    };
    await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:exp', 'maker:provider:list'), async () => forwardedExpired))
      .resolves.toBe(forwardedExpired);

    resolveSibling({ ok: true, result: { availableModels: [{ id: 'ok' }], providerContinuity: { stale: false, remainingMs: 30 * 60_000 } } });
    await expect(sibling).resolves.toMatchObject({ ok: true, result: { availableModels: [{ id: 'ok' }] } });

    await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:exp', 'maker:get-capabilities', ['codex']), async () => { throw failure(); }))
      .rejects.toThrow('NOT_CONNECTED');

    for (let i = 0; i < 1024; i++) captureProviderMetadataContinuityScope(`cap-fill-${i}`);
    let resolveLiveSibling!: (value: InvokeResultPayload) => void;
    const liveSibling = read(
      'live-precondition-target',
      'maker:get-capabilities',
      ['codex'],
      () => new Promise<InvokeResultPayload>(resolve => { resolveLiveSibling = resolve; }),
    );
    await vi.advanceTimersByTimeAsync(0);
    const livePrecondition: InvokeResultPayload = {
      ok: false,
      error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] Model source is unavailable on the task computer' },
    };
    await expect(read('live-precondition-target', 'maker:provider:list', [], async () => livePrecondition))
      .resolves.toBe(livePrecondition);
    resolveLiveSibling({ ok: true, result: { availableModels: [{ id: 'live-ok' }] } });
    await expect(liveSibling).resolves.toMatchObject({ ok: true, result: { availableModels: [{ id: 'live-ok' }] } });
  });

  it('invalidates and expires routed share entries on pushes and reconnects from mapped pool peers without affecting siblings', async () => {
    const poolTarget: PoolTarget = {
      pin: { certificate: {} as PoolTarget['pin']['certificate'], signature: 'test-sig' },
      resourceId: 'pool-44444444-4444-4444-8444-444444444444',
      networkId: 'account:pool',
      rootPublicKey: 'A'.repeat(43),
      hostDeviceId: 'pool-host',
      memberId: 'member-1',
      providerId: 'openai',
      hostDeviceOnline: true,
    };
    const poolPeer = providerShareHostPeer(poolTarget.resourceId, poolTarget.hostDeviceId);
    replacePoolTargets(new Map([['a', poolTarget]]));
    try {
      const shareARequest = vi.fn(catalog);
      const shareBRequest = vi.fn(catalog);
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), shareARequest);
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:b'), shareBRequest);
      expect(shareARequest).toHaveBeenCalledTimes(1);
      expect(shareBRequest).toHaveBeenCalledTimes(1);

      expect(handleProviderMetadataSourcePush({
        v: 1,
        kind: 'push',
        src: poolPeer,
        payload: { channel: 'maker:provider:changed' },
      })).toBe(true);
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), shareARequest);
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:b'), shareBRequest);
      expect(shareARequest).toHaveBeenCalledTimes(2);
      expect(shareBRequest).toHaveBeenCalledTimes(1);

      expireProviderMetadataFreshness(poolPeer);
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), shareARequest);
      await read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:b'), shareBRequest);
      expect(shareARequest).toHaveBeenCalledTimes(3);
      expect(shareBRequest).toHaveBeenCalledTimes(1);

      expect(handleProviderMetadataSourcePush({
        v: 1,
        kind: 'push',
        src: poolPeer,
        payload: { channel: 'maker:provider:changed', payload: { providerContinuity: { stale: true, remainingMs: 0 } } },
      })).toBe(true);
      await pastFreshWindow();
      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:a'), async () => { throw failure(); }))
        .rejects.toThrow('NOT_CONNECTED');
      await expect(read('B', CONTROLLED_MODEL_CATALOG_CHANNEL, routedRead('share:b'), async () => { throw failure(); }))
        .resolves.toMatchObject({ ok: true, result: { providerContinuity: { stale: true } } });
    } finally {
      replacePoolTargets(new Map());
    }
  });
});
