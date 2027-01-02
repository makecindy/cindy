import type { ProviderView } from '@cindy/model-providers';
import { describe, expect, it, vi } from 'vitest';

import type { ProviderShareCustodyItem } from '../../../shared/providerShareCustody';
import type { ProviderShareQuotaAccount } from '../../../shared/providerShareInsights';
import { ServerApiError } from '../../serverApiClient';
import {
  buildCustodyQuotaSnapshot,
  createProviderShareCustodyService,
  CUSTODY_QUOTA_MAX_BYTES,
  CUSTODY_QUOTA_MAX_WINDOWS,
  CUSTODY_REFRESH_MAX_ATTEMPTS,
  CUSTODY_STARTUP_RETRY_BASE_MS,
  CUSTODY_STARTUP_RETRY_MAX_ATTEMPTS,
  CUSTODY_STARTUP_RETRY_MAX_DELAY_MS,
  executeProviderShareCustodyCommand,
  isCustodyStoppedError,
  mapCustodyServerError,
  parseCustodyListResponse,
  parseProviderShareCustodyCommand,
  sanitizeCustodyQuotaWindowLabel,
  type ProviderShareCustodyPorts,
} from '../providerShareCustodyCore';
import {
  assertProviderShareHostReady,
  createProviderShareLink,
  type ProviderShareCreateLinkPorts,
  type ProviderShareHostReadinessPorts,
} from '../providerShareOwnerWriteCore';

function makeItem(overrides: Partial<ProviderShareCustodyItem> = {}): ProviderShareCustodyItem {
  return {
    custodyId: 'custody-1',
    providerId: 'anthropic',
    providerLabel: 'Claude',
    deviceLinkShareId: 'share-1',
    status: 'active',
    everHosted: true,
    collaboratorsCount: 2,
    collaboratorPreview: [
      { membershipId: 'mem-1', displayName: 'Chen Yu', departmentName: 'Engineering' },
    ],
    updatedAt: '2026-12-28T00:00:00.000Z',
    ...overrides,
  };
}

function makeReadinessPorts(overrides: Partial<ProviderShareHostReadinessPorts> = {}): ProviderShareHostReadinessPorts {
  return {
    requireRunning: vi.fn(),
    remoteControlEnabled: () => true,
    remoteInvocationAllowed: () => true,
    pluginEngineOffered: () => true,
    pluginEngineView: () => ({
      name: 'Antigravity · alice@example.com',
      availability: { state: 'ready' },
      remoteUse: { shareSupported: true },
    }),
    listProviders: async () => [
      {
        id: 'anthropic',
        name: 'Claude · alice@example.com',
        connected: true,
        agents: ['claude-code'],
        subscriptionAccount: { identity: 'alice@example.com' },
      } as unknown as ProviderView,
    ],
    deviceId: () => 'dev-host-1',
    ...overrides,
  };
}

function makeCustodyPorts(overrides: Partial<ProviderShareCustodyPorts> = {}) {
  const timers = new Map<number, { fn: () => void; delayMs: number; cancelled: boolean }>();
  const serverItems = new Map<string, ProviderShareCustodyItem>();
  let nextTimerId = 1;
  const ports: ProviderShareCustodyPorts = {
    isOrgMember: () => true,
    scopeKey: () => 'org:user-1:dev-host-1',
    readiness: makeReadinessPorts(),
    deviceName: () => 'Magi Studio',
    fetchCustodyList: vi.fn(async () => ({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [...serverItems.values()],
    })),
    putCustody: vi.fn(async (body) => {
      const item = makeItem({
        providerId: body.providerId,
        providerLabel: body.providerLabel ?? 'Claude',
        status: body.enabled ? 'active' : 'stopped',
      });
      serverItems.set(body.providerId, item);
      return { item };
    }),
    putQuota: vi.fn(async () => ({ ok: true, status: 'active' })),
    readLocalQuotaAccounts: vi.fn(async (): Promise<ProviderShareQuotaAccount[]> => [
      {
        state: 'ready',
        updatedAt: 1_700_000_000_000,
        windows: [
          {
            kind: 'session',
            label: '5h · alice@example.com',
            remainingPercent: 80,
            resetsAt: 1_700_003_600_000,
            windowMinutes: 300,
            models: ['claude-sonnet-4'],
          },
        ],
        balance: null,
        routing: { models: ['claude-sonnet-4'], coolingScopes: {} },
      },
    ]),
    isProviderGroup: () => false,
    resolveConsoleUrl: vi.fn(async (p) => `https://auth.example.test/console${p}`),
    markShareHostActive: vi.fn(),
    refreshShareHost: vi.fn(async () => undefined),
    ownedChanged: vi.fn(),
    random: () => 0.5,
    scheduleTimer: (fn, delayMs) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delayMs, cancelled: false });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimer: (handle) => {
      const entry = timers.get(handle as unknown as number);
      if (entry) entry.cancelled = true;
    },
    logWarn: vi.fn(),
    ...overrides,
  };
  return { ports, timers };
}

describe('providerShareCustodyCore', () => {
  it('parses valid custody commands and rejects malformed input', () => {
    expect(parseProviderShareCustodyCommand({ action: 'get-custody', providerId: 'anthropic' }))
      .toEqual({ action: 'get-custody', providerId: 'anthropic' });
    expect(parseProviderShareCustodyCommand({ action: 'set-custody', providerId: 'acp-plugin:ag:main', enabled: true }))
      .toEqual({ action: 'set-custody', providerId: 'acp-plugin:ag:main', enabled: true });

    expect(() => parseProviderShareCustodyCommand({ action: 'get-custody', providerId: '' })).toThrow('Invalid providerId');
    expect(() => parseProviderShareCustodyCommand({ action: 'set-custody', providerId: 'anthropic', enabled: 'true' })).toThrow('Invalid enabled flag');
    expect(() => parseProviderShareCustodyCommand({ action: 'other', providerId: 'anthropic' })).toThrow('Unknown command');
  });

  it('enforces shared host readiness validation for both standard providers and plugin engines', async () => {
    await expect(assertProviderShareHostReady('anthropic', makeReadinessPorts({ remoteControlEnabled: () => false })))
      .rejects.toThrow('Remote control is off');
    await expect(assertProviderShareHostReady('anthropic', makeReadinessPorts({ remoteInvocationAllowed: () => false })))
      .rejects.toThrow('Remote invocation is off');
    await expect(assertProviderShareHostReady('anthropic', makeReadinessPorts({ deviceId: () => null })))
      .rejects.toThrow('Device is not registered');
    await expect(assertProviderShareHostReady('acp-plugin:ag:main', makeReadinessPorts({ pluginEngineOffered: () => false })))
      .rejects.toThrow('Plugin engine is not available for sharing');
    await expect(assertProviderShareHostReady('acp-plugin:ag:main', makeReadinessPorts({
      pluginEngineView: () => ({ name: 'Antigravity', availability: { state: 'ready' }, remoteUse: { shareSupported: false } }),
    }))).rejects.toThrow('Plugin engine is not available for sharing');

    const standard = await assertProviderShareHostReady('anthropic', makeReadinessPorts());
    expect(standard.providerLabel).toBe('Claude');
    expect(standard.deviceId).toBe('dev-host-1');

    const plugin = await assertProviderShareHostReady('acp-plugin:ag:main', makeReadinessPorts());
    expect(plugin.providerLabel).toBe('Antigravity');
  });

  it('locks createProviderShareLink to V1 when forceV1ForProvider returns true', async () => {
    const createLink = vi.fn(async () => ({ invitation: 'inv-1', expiresAt: '2026-12-29T00:00:00.000Z', linkId: 'a'.repeat(64) }));
    const ports: ProviderShareCreateLinkPorts = {
      ...makeReadinessPorts(),
      forceV1ForProvider: () => true,
      createLink,
      markActive: vi.fn(),
      refresh: vi.fn(async () => undefined),
      linkFor: (inv) => `https://cindy.app/share/${inv}`,
    };
    const result = await createProviderShareLink('anthropic', ports);
    expect(result.link).toBe('https://cindy.app/share/inv-1');
    expect(createLink).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'anthropic', providerLabel: 'Claude', forceLegacy: true }),
      expect.any(Function),
    );
  });

  it('sanitizes window labels without stripping after middle dot and strips routing/models/pools', () => {
    expect(sanitizeCustodyQuotaWindowLabel('5h · user@example.com\u0007\nPro')).toBe('5h · Pro');
    expect(sanitizeCustodyQuotaWindowLabel('only-email@example.com')).toBeNull();
    expect(sanitizeCustodyQuotaWindowLabel('a'.repeat(80))).toHaveLength(64);

    const manyWindows = Array.from({ length: 30 }, (_, index) => ({
      kind: 'scoped' as const,
      label: `Model ${index} · owner@corp.test`,
      remainingPercent: 75,
      resetsAt: 1_700_000_000_000,
      windowMinutes: 300,
      models: ['claude-sonnet-4'],
    }));
    const raw: ProviderShareQuotaAccount = {
      state: 'ready',
      updatedAt: 1_700_000_000_000,
      capacityTier: 'max',
      routing: { models: ['claude-sonnet-4'], coolingScopes: { '': 1_700_000_500_000 } },
      windows: manyWindows,
      balance: {
        remaining: 12.5,
        total: 50,
        currency: 'USD',
        resetsAt: null,
        pools: [{ kind: 'plan', remaining: 12.5, total: 50 }],
      },
    };
    const snapshot = buildCustodyQuotaSnapshot([raw], { group: false });
    expect(snapshot.version).toBe(1);
    expect(snapshot.group).toBe(false);
    expect(snapshot.partial).toBe(false);
    expect(snapshot.totalAccounts).toBe(1);
    expect(snapshot.accounts[0].windows).toHaveLength(CUSTODY_QUOTA_MAX_WINDOWS);
    expect(snapshot.accounts[0].windows[0].label).toBe('Model 0 ·');
    expect('models' in snapshot.accounts[0].windows[0]).toBe(false);
    expect('routing' in snapshot.accounts[0]).toBe(false);
    expect('capacityTier' in snapshot.accounts[0]).toBe(false);
    expect(snapshot.accounts[0].balance).toEqual({ remaining: 12.5, total: 50, currency: 'USD', resetsAt: null });
  });

  it('truncates whole accounts from the end when serialized JSON exceeds 32KB', () => {
    const heavyAccount = (index: number): ProviderShareQuotaAccount => ({
      state: 'ready',
      updatedAt: 1_700_000_000_000 + index,
      windows: Array.from({ length: 24 }, (_, w) => ({
        kind: 'scoped',
        label: `Window-${index}-${w}-${'x'.repeat(45)}`,
        remainingPercent: 50,
        resetsAt: 1_700_003_600_000,
        windowMinutes: 300,
      })),
      balance: null,
    });
    const list = Array.from({ length: 25 }, (_, i) => heavyAccount(i));
    const snapshot = buildCustodyQuotaSnapshot(list, { group: false });
    expect(Buffer.byteLength(JSON.stringify(snapshot), 'utf8')).toBeLessThanOrEqual(CUSTODY_QUOTA_MAX_BYTES);
    expect(snapshot.partial).toBe(true);
    expect(snapshot.totalAccounts).toBe(25);
    expect(snapshot.accounts.length).toBeLessThan(25);
    expect(snapshot.accounts.length).toBeGreaterThan(0);
    expect(snapshot.accounts[0].updatedAt).toBe(1_700_000_000_000);
  });

  it('fetches read-only state on start, never auto-re-enables, and preserves everHosted for stopped items', async () => {
    const { ports } = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => ({
        enabled: true,
        consoleUrlPath: '/personal/provider-shares',
        items: [makeItem({ providerId: 'anthropic', status: 'stopped' })],
      })),
    });
    const service = createProviderShareCustodyService(ports);
    service.start();
    await service.ensureLoaded();
    expect(ports.fetchCustodyList).toHaveBeenCalledTimes(1);
    expect(ports.putCustody).not.toHaveBeenCalled();
    expect(service.isEverHosted('anthropic')).toBe(true);
    expect(service.isEverHosted('openai')).toBe(false);
  });

  it('makes zero network calls for non-org accounts', async () => {
    const { ports } = makeCustodyPorts({ isOrgMember: () => false });
    const service = createProviderShareCustodyService(ports);
    service.start();
    const view = await executeProviderShareCustodyCommand({ action: 'get-custody', providerId: 'anthropic' }, service, () => undefined);
    expect(view).toEqual({
      enabled: false,
      legacyAllowed: true,
      consoleUrl: null,
      consoleUrlPath: '/personal/provider-shares',
      item: null,
    });
    expect(ports.fetchCustodyList).not.toHaveBeenCalled();
    await expect(service.setCustody('anthropic', true)).rejects.toThrow('Enterprise custody requires an organization account');
  });

  it('uses cacheOnly when idle, active read after activity, marks provider groups partial, and stops on 409 CUSTODY_STOPPED', async () => {
    const { ports, timers } = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => ({
        enabled: true,
        consoleUrlPath: '/personal/provider-shares',
        items: [makeItem({ providerId: 'acp-plugin:ag:main', status: 'active' })],
      })),
      isProviderGroup: () => true,
    });
    const service = createProviderShareCustodyService(ports);
    service.start();
    await service.ensureLoaded();
    expect(timers.size).toBe(1);

    await service.reportQuotaNow('acp-plugin:ag:main');
    expect(ports.readLocalQuotaAccounts).toHaveBeenLastCalledWith('acp-plugin:ag:main', { cacheOnly: true });
    expect(ports.putQuota).toHaveBeenLastCalledWith(
      'custody-1',
      expect.objectContaining({ group: true, partial: true, totalAccounts: 1 }),
    );

    service.recordActivity('ag:main');
    await service.reportQuotaNow('acp-plugin:ag:main');
    expect(ports.readLocalQuotaAccounts).toHaveBeenLastCalledWith('acp-plugin:ag:main', { cacheOnly: false });

    await service.reportQuotaNow('acp-plugin:ag:main');
    expect(ports.readLocalQuotaAccounts).toHaveBeenLastCalledWith('acp-plugin:ag:main', { cacheOnly: true });

    const stoppedError = Object.assign(new Error('CUSTODY_STOPPED'), { status: 409, code: 'CUSTODY_STOPPED' });
    expect(isCustodyStoppedError(stoppedError)).toBe(true);
    vi.mocked(ports.putQuota).mockRejectedValueOnce(stoppedError);

    const ok = await service.reportQuotaNow('acp-plugin:ag:main');
    expect(ok).toBe(false);
    expect(service.isEverHosted('acp-plugin:ag:main')).toBe(true);
    expect([...timers.values()].every((t) => t.cancelled)).toBe(true);
    expect(ports.ownedChanged).toHaveBeenCalled();
  });

  it('enables and disables custody explicitly and refreshes share host on enable', async () => {
    const { ports, timers } = makeCustodyPorts();
    const service = createProviderShareCustodyService(ports);
    const enabledView = await service.setCustody('anthropic', true);
    expect(enabledView.enabled).toBe(true);
    expect(enabledView.item?.status).toBe('active');
    expect(enabledView.consoleUrl).toBe('https://auth.example.test/console/personal/provider-shares');
    expect(ports.putCustody).toHaveBeenCalledWith({
      providerId: 'anthropic',
      enabled: true,
      providerLabel: 'Claude',
      deviceName: 'Magi Studio',
    });
    expect(ports.markShareHostActive).toHaveBeenCalled();
    expect(ports.refreshShareHost).toHaveBeenCalledWith('custody');
    expect(service.isEverHosted('anthropic')).toBe(true);

    const disabledView = await service.setCustody('anthropic', false);
    expect(disabledView.item?.status).toBe('stopped');
    expect(service.isEverHosted('anthropic')).toBe(true);
    expect([...timers.values()].every((t) => t.cancelled)).toBe(true);
  });

  it('fails closed on network/429/5xx/invalid GET, resets loaded on PUT failure, guards boundary, and prevents stale GET overwrite', async () => {
    const netFailure = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => {
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      }),
    });
    const svcNet = createProviderShareCustodyService(netFailure.ports);
    await expect(svcNet.shouldForceV1('anthropic')).rejects.toMatchObject({ code: 'SHARE_READ_FAILED' });

    const invalidPayload = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => ({ items: [] })),
    });
    const svcInvalid = createProviderShareCustodyService(invalidPayload.ports);
    expect(() => parseCustodyListResponse({ items: [] })).toThrow('INVALID_CUSTODY_RESPONSE');
    expect(() => parseCustodyListResponse({ enabled: true, items: null })).toThrow('INVALID_CUSTODY_RESPONSE');
    expect(parseCustodyListResponse({ enabled: false })).toEqual({
      enabled: false,
      consoleUrlPath: '/personal/provider-shares',
      items: [],
    });
    await expect(svcInvalid.shouldForceV1('anthropic')).rejects.toMatchObject({ code: 'SHARE_READ_FAILED' });

    let boundary = true;
    const boundaryPorts = makeCustodyPorts({
      isBoundaryPending: () => boundary,
    });
    const svcBoundary = createProviderShareCustodyService(boundaryPorts.ports);
    await expect(svcBoundary.shouldForceV1('anthropic')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    boundary = false;
    expect(await svcBoundary.shouldForceV1('anthropic')).toBe(false);
    expect(boundaryPorts.ports.fetchCustodyList).toHaveBeenCalledTimes(1);

    const putFailPorts = makeCustodyPorts({
      putCustody: vi.fn(async () => {
        throw Object.assign(new Error('server error'), { statusCode: 500 });
      }),
    });
    const svcPutFail = createProviderShareCustodyService(putFailPorts.ports);
    expect(await svcPutFail.shouldForceV1('anthropic')).toBe(false);
    expect(putFailPorts.ports.fetchCustodyList).toHaveBeenCalledTimes(1);
    await expect(svcPutFail.setCustody('anthropic', true)).rejects.toMatchObject({ code: 'SHARE_READ_FAILED' });
    await svcPutFail.shouldForceV1('anthropic');
    expect(putFailPorts.ports.fetchCustodyList).toHaveBeenCalledTimes(2);

    const staleDeferred = Promise.withResolvers<unknown>();
    let fetchCount = 0;
    const racePorts = makeCustodyPorts({
      fetchCustodyList: vi.fn(() => {
        fetchCount += 1;
        if (fetchCount === 1) return staleDeferred.promise;
        return Promise.resolve({
          enabled: true,
          consoleUrlPath: '/personal/provider-shares',
          items: [makeItem({ providerId: 'anthropic', status: 'active' })],
        });
      }),
    });
    const svcRace = createProviderShareCustodyService(racePorts.ports);
    const getPromise = svcRace.getCustody('anthropic');
    await svcRace.setCustody('anthropic', true);
    staleDeferred.resolve({ enabled: true, consoleUrlPath: '/personal/provider-shares', items: [] });
    const afterRace = await getPromise;
    expect(fetchCount).toBe(2);
    expect(afterRace.item?.status).toBe('active');
    expect(svcRace.isEverHosted('anthropic')).toBe(true);
  });

  it('keeps concurrent shouldForceV1 and getCustody waiters attached across write-invalidated refetches and 404 degradation', async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    const fetch1 = Promise.withResolvers<unknown>();
    const fetch2 = Promise.withResolvers<unknown>();
    const putEntered = Promise.withResolvers<void>();
    const putDeferred = Promise.withResolvers<unknown>();
    let fetchCalls = 0;
    const { ports } = makeCustodyPorts({
      readiness: makeReadinessPorts({
        listProviders: async () => [
          {
            id: 'anthropic',
            name: 'Claude · alice@example.com',
            connected: true,
            agents: ['claude-code'],
          } as unknown as ProviderView,
          {
            id: 'openai',
            name: 'OpenAI · alice@example.com',
            connected: true,
            agents: ['codex'],
          } as unknown as ProviderView,
        ],
      }),
      fetchCustodyList: vi.fn(() => {
        fetchCalls += 1;
        return fetchCalls === 1 ? fetch1.promise : fetch2.promise;
      }),
      putCustody: vi.fn(() => {
        putEntered.resolve();
        return putDeferred.promise;
      }),
    });
    const service = createProviderShareCustodyService(ports);

    let b1Settled = false;
    let b2Settled = false;
    const callerA = service.getCustody('anthropic');
    const callerB1 = service.shouldForceV1('anthropic').finally(() => { b1Settled = true; });
    const callerB2 = service.getCustody('anthropic').finally(() => { b2Settled = true; });
    const callerC = service.setCustody('openai', true);

    await putEntered.promise;
    fetch1.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [makeItem({ providerId: 'anthropic', status: 'active' })],
    });
    await flushMicrotasks();

    expect(fetchCalls).toBe(2);
    expect(b1Settled).toBe(false);
    expect(b2Settled).toBe(false);

    const openaiItem = makeItem({
      custodyId: 'custody-2',
      providerId: 'openai',
      providerLabel: 'OpenAI',
      deviceLinkShareId: 'share-2',
      status: 'active',
    });
    fetch2.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [makeItem({ providerId: 'anthropic', status: 'active' }), openaiItem],
    });
    putDeferred.resolve({ item: openaiItem });

    const [aView, b1ForceV1, b2View] = await Promise.all([callerA, callerB1, callerB2, callerC]);
    expect(b1ForceV1).toBe(true);
    expect(aView.enabled).toBe(true);
    expect(aView.item?.status).toBe('active');
    expect(b2View.enabled).toBe(true);
    expect(b2View.item?.status).toBe('active');
    expect(fetchCalls).toBe(2);

    const fetch404First = Promise.withResolvers<unknown>();
    const fetch404Second = Promise.withResolvers<unknown>();
    const put404Deferred = Promise.withResolvers<unknown>();
    let fetch404Calls = 0;
    const notFoundPorts = makeCustodyPorts({
      fetchCustodyList: vi.fn(() => {
        fetch404Calls += 1;
        return fetch404Calls === 1 ? fetch404First.promise : fetch404Second.promise;
      }),
      putCustody: vi.fn(() => put404Deferred.promise),
    });
    const notFoundService = createProviderShareCustodyService(notFoundPorts.ports);

    let b1NotFoundSettled = false;
    let b2NotFoundSettled = false;
    const a404 = notFoundService.getCustody('anthropic');
    const b1404 = notFoundService.shouldForceV1('anthropic').finally(() => { b1NotFoundSettled = true; });
    const b2404 = notFoundService.getCustody('anthropic').finally(() => { b2NotFoundSettled = true; });
    const c404 = notFoundService.setCustody('openai', false).catch(() => undefined);

    fetch404First.reject(new ServerApiError('HTTP_404', 404, 'Not Found'));
    await flushMicrotasks();

    expect(fetch404Calls).toBe(2);
    expect(b1NotFoundSettled).toBe(false);
    expect(b2NotFoundSettled).toBe(false);

    fetch404Second.reject(new ServerApiError('HTTP_404', 404, 'Not Found'));

    const [a404View, b1404ForceV1, b2404View] = await Promise.all([a404, b1404, b2404]);
    put404Deferred.reject(new ServerApiError('HTTP_404', 404, 'Not Found'));
    await c404;
    expect(b1404ForceV1).toBe(false);
    expect(a404View).toEqual({
      enabled: false,
      legacyAllowed: true,
      consoleUrl: null,
      consoleUrlPath: '/personal/provider-shares',
      item: null,
    });
    expect(b2404View).toEqual(a404View);
    expect(fetch404Calls).toBe(2);
  });

  it('aborts stale refresh without refetching or clearing a new scope loadFlight on account switch, stop, or boundary', async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    let currentScope = 'org:user-a:dev-1';
    const fetchA1 = Promise.withResolvers<unknown>();
    const fetchB1 = Promise.withResolvers<unknown>();
    const putA = Promise.withResolvers<unknown>();
    let fetchCalls = 0;
    const { ports } = makeCustodyPorts({
      scopeKey: () => currentScope,
      fetchCustodyList: vi.fn(() => {
        fetchCalls += 1;
        return fetchCalls === 1 ? fetchA1.promise : fetchB1.promise;
      }),
      putCustody: vi.fn(() => putA.promise),
    });
    const service = createProviderShareCustodyService(ports);

    const aGet = service.getCustody('anthropic');
    const aForce = service.shouldForceV1('anthropic');
    const aWrite = service.setCustody('openai', false);

    currentScope = 'org:user-b:dev-1';
    const bGet1 = service.getCustody('anthropic');
    const bForce = service.shouldForceV1('anthropic');
    expect(fetchCalls).toBe(2);

    fetchA1.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [makeItem({ custodyId: 'custody-a', providerId: 'anthropic', status: 'active' })],
    });
    putA.resolve({ item: makeItem({ custodyId: 'custody-a-2', providerId: 'openai', status: 'stopped' }) });
    await flushMicrotasks();

    await expect(aForce).rejects.toMatchObject({ code: 'SHARE_READ_FAILED' });
    await expect(aWrite).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await aGet;

    const bGet2 = service.getCustody('anthropic');
    expect(fetchCalls).toBe(2);

    fetchB1.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [makeItem({ custodyId: 'custody-b', providerId: 'anthropic', status: 'active' })],
    });
    const [bView1, bForceResult, bView2] = await Promise.all([bGet1, bForce, bGet2]);
    expect(bForceResult).toBe(true);
    expect(bView1.item?.custodyId).toBe('custody-b');
    expect(bView2.item?.custodyId).toBe('custody-b');
    expect(fetchCalls).toBe(2);

    let boundary = false;
    const stopFetch = Promise.withResolvers<unknown>();
    const stopPut = Promise.withResolvers<unknown>();
    let stopFetchCalls = 0;
    const boundaryCase = makeCustodyPorts({
      isBoundaryPending: () => boundary,
      fetchCustodyList: vi.fn(() => {
        stopFetchCalls += 1;
        return stopFetch.promise;
      }),
      putCustody: vi.fn(() => stopPut.promise),
    });
    const boundarySvc = createProviderShareCustodyService(boundaryCase.ports);
    const pendingGet = boundarySvc.getCustody('anthropic');
    const pendingWrite = boundarySvc.setCustody('openai', false).catch(() => undefined);
    boundary = true;
    stopFetch.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [makeItem({ providerId: 'anthropic', status: 'active' })],
    });
    stopPut.reject(new ServerApiError('HTTP_500', 500, 'err'));
    await Promise.all([pendingGet, pendingWrite]);
    expect(stopFetchCalls).toBe(1);
  });

  it('propagates the same refetch error to all concurrent waiters and clears loadFlight for the next call', async () => {
    const fetch1 = Promise.withResolvers<unknown>();
    const fetch2 = Promise.withResolvers<unknown>();
    const fetch3 = Promise.withResolvers<unknown>();
    const putDeferred = Promise.withResolvers<unknown>();
    let fetchCalls = 0;
    const { ports } = makeCustodyPorts({
      fetchCustodyList: vi.fn(() => {
        fetchCalls += 1;
        if (fetchCalls === 1) return fetch1.promise;
        if (fetchCalls === 2) return fetch2.promise;
        return fetch3.promise;
      }),
      putCustody: vi.fn(() => putDeferred.promise),
    });
    const service = createProviderShareCustodyService(ports);

    const captureError = async (promise: Promise<unknown>): Promise<unknown> => {
      try {
        await promise;
        return null;
      } catch (error) {
        return error;
      }
    };

    const errA = captureError(service.getCustody('anthropic'));
    const errB1 = captureError(service.shouldForceV1('anthropic'));
    const errB2 = captureError(service.getCustody('anthropic'));
    const writePromise = service.setCustody('openai', false).catch(() => undefined);

    fetch1.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [makeItem({ providerId: 'anthropic', status: 'active' })],
    });
    fetch2.reject(new ServerApiError('HTTP_503', 503, 'unavailable'));

    const [aError, b1Error, b2Error] = await Promise.all([errA, errB1, errB2]);
    expect(aError).toMatchObject({
      code: 'SHARE_READ_FAILED',
      message: expect.stringContaining('CUSTODY_UNAVAILABLE'),
    });
    expect(b1Error).toBe(aError);
    expect(b2Error).toBe(aError);
    expect(fetchCalls).toBe(2);

    putDeferred.reject(new ServerApiError('HTTP_503', 503, 'unavailable'));
    await writePromise;

    const retryForce = service.shouldForceV1('anthropic');
    const retryGet = service.getCustody('anthropic');
    fetch3.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [makeItem({ providerId: 'anthropic', status: 'active' })],
    });
    const [forceResult, viewResult] = await Promise.all([retryForce, retryGet]);
    expect(fetchCalls).toBe(3);
    expect(forceResult).toBe(true);
    expect(viewResult.enabled).toBe(true);
    expect(viewResult.item?.status).toBe('active');
  });

  it('bounds refetches under continuous concurrent writes and allows subsequent refresh once writes stop', async () => {
    let continuousWrites = true;
    let fetchCalls = 0;
    const pendingWrites: Array<Promise<unknown>> = [];
    let serviceRef: ReturnType<typeof createProviderShareCustodyService> | null = null;
    const { ports } = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => {
        fetchCalls += 1;
        if (continuousWrites && serviceRef) {
          pendingWrites.push(serviceRef.setCustody('openai', false).catch(() => undefined));
        }
        return {
          enabled: true,
          consoleUrlPath: '/personal/provider-shares',
          items: [makeItem({ providerId: 'anthropic', status: 'active' })],
        };
      }),
      putCustody: vi.fn(async () => {
        throw new ServerApiError('HTTP_500', 500, 'err');
      }),
    });
    const service = createProviderShareCustodyService(ports);
    serviceRef = service;

    const captureError = async (promise: Promise<unknown>): Promise<unknown> => {
      try {
        await promise;
        return null;
      } catch (error) {
        return error;
      }
    };

    const [getErr, forceErr] = await Promise.all([
      captureError(service.getCustody('anthropic')),
      captureError(service.shouldForceV1('anthropic')),
    ]);
    expect(fetchCalls).toBe(CUSTODY_REFRESH_MAX_ATTEMPTS);
    expect(getErr).toMatchObject({
      code: 'SHARE_READ_FAILED',
      message: expect.stringContaining('CUSTODY_UNAVAILABLE'),
    });
    expect(forceErr).toBe(getErr);

    continuousWrites = false;
    await Promise.all(pendingWrites);

    expect(await service.shouldForceV1('anthropic')).toBe(true);
    expect(fetchCalls).toBe(CUSTODY_REFRESH_MAX_ATTEMPTS + 1);
  });

  it('invalidates loaded without clearing items when successful writes exhaust refresh attempts, keeps startup retries running, and isolates account switches', async () => {
    const drainMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const openaiItem = makeItem({
      custodyId: 'custody-openai',
      providerId: 'openai',
      providerLabel: 'OpenAI',
      deviceLinkShareId: 'share-openai',
      status: 'active',
    });
    const dualProvidersReadiness = () => makeReadinessPorts({
      listProviders: async () => [
        {
          id: 'anthropic',
          name: 'Claude · alice@example.com',
          connected: true,
          agents: ['claude-code'],
        } as unknown as ProviderView,
        {
          id: 'openai',
          name: 'OpenAI · alice@example.com',
          connected: true,
          agents: ['codex'],
        } as unknown as ProviderView,
      ],
    });

    let continuousWritesA = true;
    let fetchCallsA = 0;
    let serviceRefA: ReturnType<typeof createProviderShareCustodyService> | null = null;
    const caseA = makeCustodyPorts({
      readiness: dualProvidersReadiness(),
      fetchCustodyList: vi.fn(async () => {
        fetchCallsA += 1;
        if (continuousWritesA && serviceRefA) {
          await serviceRefA.setCustody('openai', true);
        }
        return {
          enabled: true,
          consoleUrlPath: '/personal/provider-shares',
          items: [makeItem({ providerId: 'anthropic', status: 'active' }), openaiItem],
        };
      }),
      putCustody: vi.fn(async () => ({ item: openaiItem })),
    });
    const serviceA = createProviderShareCustodyService(caseA.ports);
    serviceRefA = serviceA;

    serviceA.start();
    await drainMicrotasks();
    expect(fetchCallsA).toBe(CUSTODY_REFRESH_MAX_ATTEMPTS);

    const startupRetryA = [...caseA.timers.values()].find(
      (entry) => !entry.cancelled && entry.delayMs === CUSTODY_STARTUP_RETRY_BASE_MS,
    );
    expect(startupRetryA).toBeDefined();

    continuousWritesA = false;
    expect(await serviceA.reportQuotaNow('openai', { forceActive: true })).toBe(true);
    expect(await serviceA.shouldForceV1('anthropic')).toBe(true);
    expect(fetchCallsA).toBe(CUSTODY_REFRESH_MAX_ATTEMPTS + 1);
    expect(startupRetryA!.cancelled).toBe(true);
    serviceA.stop();

    let continuousWritesB = true;
    let fetchCallsB = 0;
    let serviceRefB: ReturnType<typeof createProviderShareCustodyService> | null = null;
    const caseB = makeCustodyPorts({
      readiness: dualProvidersReadiness(),
      fetchCustodyList: vi.fn(async () => {
        fetchCallsB += 1;
        if (continuousWritesB && serviceRefB) {
          await serviceRefB.setCustody('openai', true);
        }
        return {
          enabled: true,
          consoleUrlPath: '/personal/provider-shares',
          items: [makeItem({ providerId: 'anthropic', status: 'active' }), openaiItem],
        };
      }),
      putCustody: vi.fn(async () => ({ item: openaiItem })),
    });
    const serviceB = createProviderShareCustodyService(caseB.ports);
    serviceRefB = serviceB;

    serviceB.start();
    await drainMicrotasks();
    expect(fetchCallsB).toBe(CUSTODY_REFRESH_MAX_ATTEMPTS);

    const startupRetryB = [...caseB.timers.values()].find(
      (entry) => !entry.cancelled && entry.delayMs === CUSTODY_STARTUP_RETRY_BASE_MS,
    );
    expect(startupRetryB).toBeDefined();

    continuousWritesB = false;
    startupRetryB!.fn();
    await drainMicrotasks();
    expect(fetchCallsB).toBe(CUSTODY_REFRESH_MAX_ATTEMPTS + 1);
    expect(serviceB.isEverHosted('anthropic')).toBe(true);
    expect(await serviceB.shouldForceV1('anthropic')).toBe(true);
    expect(fetchCallsB).toBe(CUSTODY_REFRESH_MAX_ATTEMPTS + 1);
    serviceB.stop();

    let currentScope = 'org:user-a:dev-1';
    let fetchCallsC = 0;
    const sixthFetchA = Promise.withResolvers<unknown>();
    let serviceRefC: ReturnType<typeof createProviderShareCustodyService> | null = null;
    const caseC = makeCustodyPorts({
      scopeKey: () => currentScope,
      readiness: dualProvidersReadiness(),
      fetchCustodyList: vi.fn(async () => {
        fetchCallsC += 1;
        if (currentScope === 'org:user-a:dev-1') {
          if (fetchCallsC < CUSTODY_REFRESH_MAX_ATTEMPTS && serviceRefC) {
            await serviceRefC.setCustody('openai', true);
            return {
              enabled: true,
              consoleUrlPath: '/personal/provider-shares',
              items: [makeItem({ providerId: 'anthropic', status: 'active' })],
            };
          }
          if (serviceRefC) {
            await serviceRefC.setCustody('openai', true);
          }
          return sixthFetchA.promise;
        }
        return {
          enabled: true,
          consoleUrlPath: '/personal/provider-shares',
          items: [makeItem({ custodyId: 'custody-b', providerId: 'anthropic', status: 'active' })],
        };
      }),
      putCustody: vi.fn(async () => ({ item: openaiItem })),
    });
    const serviceC = createProviderShareCustodyService(caseC.ports);
    serviceRefC = serviceC;

    const oldGet = serviceC.getCustody('anthropic').catch(() => undefined);
    await drainMicrotasks();
    expect(fetchCallsC).toBe(CUSTODY_REFRESH_MAX_ATTEMPTS);

    currentScope = 'org:user-b:dev-1';
    expect(await serviceC.shouldForceV1('anthropic')).toBe(true);
    expect(fetchCallsC).toBe(CUSTODY_REFRESH_MAX_ATTEMPTS + 1);

    sixthFetchA.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [makeItem({ providerId: 'anthropic', status: 'active' })],
    });
    await oldGet;

    expect(await serviceC.shouldForceV1('anthropic')).toBe(true);
    expect(fetchCallsC).toBe(CUSTODY_REFRESH_MAX_ATTEMPTS + 1);
    serviceC.stop();
  });

  it('blocks enabling custody when legacyAllowed is false while still allowing disable', async () => {
    let allowLegacy = false;
    const { ports } = makeCustodyPorts({
      legacyAllowed: () => allowLegacy,
      fetchCustodyList: vi.fn(async () => ({
        enabled: true,
        consoleUrlPath: '/personal/provider-shares',
        items: [makeItem({ providerId: 'anthropic', status: 'active' })],
      })),
    });
    const service = createProviderShareCustodyService(ports);
    const view = await service.getCustody('anthropic');
    expect(view.legacyAllowed).toBe(false);
    await expect(service.setCustody('anthropic', true)).rejects.toMatchObject({
      code: 'REMOTE_AGENT_SHARE_LEGACY_DISABLED',
    });
    const stoppedView = await service.setCustody('anthropic', false);
    expect(stoppedView.item?.status).toBe('stopped');
    allowLegacy = true;
    expect((await service.getCustody('anthropic')).legacyAllowed).toBe(true);
  });

  it('strips zero-width, BiDi, control chars, full-width emails and truncates by code points without splitting emoji', () => {
    expect(sanitizeCustodyQuotaWindowLabel('GPT-5\t·\n5h\u200B\u202E\uFEFF alice＠corp．example')).toBe('GPT-5 · 5h');
    expect(sanitizeCustodyQuotaWindowLabel('user@example.com')).toBeNull();
    const emojiLabel = `${'a'.repeat(63)}🚀extra`;
    const sanitized = sanitizeCustodyQuotaWindowLabel(emojiLabel);
    expect(sanitized).toBe(`${'a'.repeat(63)}🚀`);
    expect(Array.from(sanitized!)).toHaveLength(64);
    expect(JSON.stringify(sanitized)).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);

    const boundaryEmoji = `${'b'.repeat(64)}🚀`;
    expect(sanitizeCustodyQuotaWindowLabel(boundaryEmoji)).toBe('b'.repeat(64));
  });

  it('handles long repeated percent strings in linear time without regex backtracking', () => {
    const adversarial = `${'%'.repeat(50_000)}@${'a'.repeat(50_000)}`;
    const started = performance.now();
    const sanitized = sanitizeCustodyQuotaWindowLabel(adversarial);
    const elapsedMs = performance.now() - started;

    expect(sanitized).toBe('%'.repeat(64));
    expect(elapsedMs).toBeLessThan(200);
    expect(sanitizeCustodyQuotaWindowLabel(`${'%'.repeat(50_000)} real.user@corp.example`)).toBe('%'.repeat(64));
    expect(sanitizeCustodyQuotaWindowLabel('foo@bar-baz@real.example')).toBe('foo@');
    expect(sanitizeCustodyQuotaWindowLabel('keep user@sub.example.com.')).toBe('keep .');
    expect(sanitizeCustodyQuotaWindowLabel('keep user@.com')).toBe('keep user@.com');
  });

  it('skips overwriting server snapshot when idle cacheOnly read returns only unavailable accounts', async () => {
    const { ports } = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => ({
        enabled: true,
        consoleUrlPath: '/personal/provider-shares',
        items: [makeItem({ providerId: 'openai', status: 'active' })],
      })),
      readLocalQuotaAccounts: vi.fn(async (): Promise<ProviderShareQuotaAccount[]> => [
        { state: 'unavailable', updatedAt: null, windows: [], balance: null },
      ]),
    });
    const service = createProviderShareCustodyService(ports);
    await service.ensureLoaded();
    expect(await service.reportQuotaNow('openai')).toBe(false);
    expect(ports.putQuota).not.toHaveBeenCalled();

    expect(await service.reportQuotaNow('openai', { forceActive: true })).toBe(true);
    expect(ports.putQuota).toHaveBeenCalledTimes(1);
  });

  it('merges all local members for a provider group without touching remote members', async () => {
    const { ports } = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => ({
        enabled: true,
        consoleUrlPath: '/personal/provider-shares',
        items: [makeItem({ providerId: 'openai', status: 'active' })],
      })),
      readLocalGroupMemberProviderIds: (providerId) => (providerId === 'openai' ? ['openai', 'openai-2'] : null),
      readLocalQuotaAccounts: vi.fn(async (providerId): Promise<ProviderShareQuotaAccount[]> => [
        {
          state: 'ready',
          updatedAt: providerId === 'openai' ? 1_000 : 2_000,
          windows: [{ kind: 'session', label: `${providerId} · 5h`, remainingPercent: 90, resetsAt: null, windowMinutes: 300 }],
          balance: null,
        },
      ]),
    });
    const service = createProviderShareCustodyService(ports);
    await service.ensureLoaded();
    expect(await service.reportQuotaNow('openai')).toBe(true);
    expect(ports.readLocalQuotaAccounts).toHaveBeenCalledWith('openai', { cacheOnly: true });
    expect(ports.readLocalQuotaAccounts).toHaveBeenCalledWith('openai-2', { cacheOnly: true });
    expect(ports.putQuota).toHaveBeenCalledWith(
      'custody-1',
      expect.objectContaining({
        group: true,
        partial: true,
        totalAccounts: 2,
        accounts: [
          expect.objectContaining({ updatedAt: 1_000 }),
          expect.objectContaining({ updatedAt: 2_000 }),
        ],
      }),
    );
  });

  it('maps ServerApiError status and business codes to actionable IPC errors and stops rescheduling after stop()', async () => {
    expect(mapCustodyServerError(new ServerApiError('DESKTOP_DEVICE_REQUIRED', 403, 'desktop required'))).toMatchObject({
      code: 'PROVIDER_SHARE_NOT_HOST_DEVICE',
    });
    expect(mapCustodyServerError(new ServerApiError('FEATURE_DISABLED', 503, 'disabled'))).toMatchObject({
      code: 'SHARE_UNAVAILABLE',
    });
    expect(mapCustodyServerError(new ServerApiError('HTTP_503', 503, 'overload'))).toMatchObject({
      code: 'SHARE_READ_FAILED',
      message: expect.stringContaining('CUSTODY_UNAVAILABLE'),
    });
    expect(mapCustodyServerError(new ServerApiError('RATE_LIMITED', 429, 'too many requests', 12345))).toMatchObject({
      code: 'PRECONDITION_FAILED',
      statusCode: 429,
      retryAt: 12345,
      message: expect.stringContaining('RATE_LIMITED'),
    });
    expect(mapCustodyServerError(new ServerApiError('FORBIDDEN', 403, 'forbidden'))).toMatchObject({
      code: 'PERMISSION_DENIED',
    });

    const pendingRead = Promise.withResolvers<ProviderShareQuotaAccount[]>();
    const { ports, timers } = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => ({
        enabled: true,
        consoleUrlPath: '/personal/provider-shares',
        items: [makeItem({ providerId: 'anthropic', status: 'active' })],
      })),
      readLocalQuotaAccounts: vi.fn(() => pendingRead.promise),
    });
    const service = createProviderShareCustodyService(ports);
    service.start();
    await service.ensureLoaded();
    const initialTimer = [...timers.values()][0];
    initialTimer.fn();
    service.stop();
    pendingRead.resolve([{ state: 'ready', updatedAt: 1, windows: [], balance: null }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(ports.putQuota).not.toHaveBeenCalled();
    expect(timers.size).toBe(1);
  });

  it('degrades HTTP 404 from older auth-server to disabled without blocking link creation and tolerates unknown future status', async () => {
    const oldServerPorts = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => {
        throw new ServerApiError('HTTP_404', 404, 'Not Found');
      }),
    });
    const svc404 = createProviderShareCustodyService(oldServerPorts.ports);
    expect(await svc404.shouldForceV1('anthropic')).toBe(false);
    expect(await svc404.getCustody('anthropic')).toEqual({
      enabled: false,
      legacyAllowed: true,
      consoleUrl: null,
      consoleUrlPath: '/personal/provider-shares',
      item: null,
    });

    const futureParsed = parseCustodyListResponse({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [
        {
          custodyId: 'c-future',
          providerId: 'openai',
          providerLabel: 'OpenAI',
          deviceLinkShareId: 'share-future',
          status: 'suspended_v2',
          collaboratorsCount: 0,
          collaboratorPreview: [],
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      ],
    });
    expect(futureParsed.items).toHaveLength(1);
    expect(futureParsed.items[0]).toMatchObject({
      providerId: 'openai',
      status: 'stopped',
      everHosted: true,
    });
  });

  it('retries startup discovery after transient failures, recovers quota scheduling, and bounds attempts', async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    let calls = 0;
    const { ports, timers } = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new ServerApiError('NETWORK_ERROR', 0, 'offline');
        if (calls === 2) throw new ServerApiError('HTTP_503', 503, 'unavailable');
        return {
          enabled: true,
          consoleUrlPath: '/personal/provider-shares',
          items: [makeItem({ providerId: 'anthropic', status: 'active' })],
        };
      }),
    });
    const service = createProviderShareCustodyService(ports);
    service.start();
    await flushMicrotasks();
    expect(ports.fetchCustodyList).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(1);
    const retry1 = timers.get(1)!;
    expect(retry1.delayMs).toBe(CUSTODY_STARTUP_RETRY_BASE_MS);
    expect(retry1.cancelled).toBe(false);

    retry1.fn();
    await flushMicrotasks();
    expect(ports.fetchCustodyList).toHaveBeenCalledTimes(2);
    expect(timers.size).toBe(2);
    const retry2 = timers.get(2)!;
    expect(retry2.delayMs).toBe(CUSTODY_STARTUP_RETRY_BASE_MS * 2);

    retry2.fn();
    await flushMicrotasks();
    expect(ports.fetchCustodyList).toHaveBeenCalledTimes(3);
    expect(service.isEverHosted('anthropic')).toBe(true);
    expect(timers.size).toBe(3);
    const quotaTimer = timers.get(3)!;
    quotaTimer.fn();
    await flushMicrotasks();
    expect(ports.putQuota).toHaveBeenCalledTimes(1);
    service.stop();

    const bounded = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => {
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      }),
    });
    const boundedSvc = createProviderShareCustodyService(bounded.ports);
    boundedSvc.start();
    await flushMicrotasks();
    for (let attempt = 1; attempt <= CUSTODY_STARTUP_RETRY_MAX_ATTEMPTS; attempt += 1) {
      const entry = bounded.timers.get(attempt)!;
      expect(entry).toBeDefined();
      expect(entry.delayMs).toBeLessThanOrEqual(CUSTODY_STARTUP_RETRY_MAX_DELAY_MS);
      entry.fn();
      await flushMicrotasks();
    }
    expect(bounded.ports.fetchCustodyList).toHaveBeenCalledTimes(CUSTODY_STARTUP_RETRY_MAX_ATTEMPTS + 1);
    expect(bounded.timers.size).toBe(CUSTODY_STARTUP_RETRY_MAX_ATTEMPTS);
    boundedSvc.stop();
  });

  it('cancels startup discovery retries on stop, scope change, manual recovery, and skips non-transient errors', async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    const stopCase = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => {
        throw new ServerApiError('HTTP_503', 503, 'unavailable');
      }),
    });
    const stopSvc = createProviderShareCustodyService(stopCase.ports);
    stopSvc.start();
    await flushMicrotasks();
    expect(stopCase.timers.size).toBe(1);
    stopSvc.stop();
    expect(stopCase.timers.get(1)!.cancelled).toBe(true);
    stopCase.timers.get(1)!.fn();
    await flushMicrotasks();
    expect(stopCase.ports.fetchCustodyList).toHaveBeenCalledTimes(1);

    let scope = 'org:user-a:dev-1';
    const scopeCase = makeCustodyPorts({
      scopeKey: () => scope,
      fetchCustodyList: vi.fn(async () => {
        throw new ServerApiError('HTTP_503', 503, 'unavailable');
      }),
    });
    const scopeSvc = createProviderShareCustodyService(scopeCase.ports);
    scopeSvc.start();
    await flushMicrotasks();
    expect(scopeCase.timers.size).toBe(1);
    scope = 'org:user-b:dev-1';
    scopeCase.timers.get(1)!.fn();
    await flushMicrotasks();
    expect(scopeCase.ports.fetchCustodyList).toHaveBeenCalledTimes(1);
    scopeSvc.stop();

    let recovered = false;
    const manualCase = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => {
        if (!recovered) throw new ServerApiError('HTTP_503', 503, 'unavailable');
        return { enabled: true, consoleUrlPath: '/personal/provider-shares', items: [] };
      }),
    });
    const manualSvc = createProviderShareCustodyService(manualCase.ports);
    manualSvc.start();
    await flushMicrotasks();
    expect(manualCase.timers.size).toBe(1);
    recovered = true;
    await manualSvc.getCustody('anthropic');
    expect(manualCase.timers.get(1)!.cancelled).toBe(true);
    manualSvc.stop();

    const forbiddenCase = makeCustodyPorts({
      fetchCustodyList: vi.fn(async () => {
        throw new ServerApiError('FORBIDDEN', 403, 'forbidden');
      }),
    });
    const forbiddenSvc = createProviderShareCustodyService(forbiddenCase.ports);
    forbiddenSvc.start();
    await flushMicrotasks();
    expect(forbiddenCase.timers.size).toBe(0);
    forbiddenSvc.stop();
  });

  it('keeps loaded false and backfills full custody list and quota scheduling after setCustody(true) when startup fetch failed', async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };
    const backfillDeferred = Promise.withResolvers<unknown>();
    let fetchCalls = 0;
    const { ports, timers } = makeCustodyPorts({
      readiness: makeReadinessPorts({
        listProviders: async () => [
          {
            id: 'anthropic',
            name: 'Claude',
            connected: true,
            agents: ['claude-code'],
          } as unknown as ProviderView,
          {
            id: 'openai',
            name: 'OpenAI',
            connected: true,
            agents: ['codex'],
          } as unknown as ProviderView,
        ],
      }),
      fetchCustodyList: vi.fn(() => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          return Promise.reject(new ServerApiError('HTTP_503', 503, 'unavailable'));
        }
        return backfillDeferred.promise;
      }),
      putCustody: vi.fn(async (body) => ({
        item: makeItem({
          custodyId: `custody-${body.providerId}`,
          providerId: body.providerId,
          providerLabel: body.providerLabel ?? body.providerId,
          status: body.enabled ? 'active' : 'stopped',
        }),
      })),
    });

    const service = createProviderShareCustodyService(ports);
    service.start();
    await flushMicrotasks();
    expect(fetchCalls).toBe(1);

    const enabledView = await service.setCustody('openai', true);
    expect(enabledView.enabled).toBe(true);
    expect(enabledView.item?.providerId).toBe('openai');
    expect(enabledView.item?.status).toBe('active');
    expect(service.isEverHosted('openai')).toBe(true);
    expect(fetchCalls).toBe(2);

    const forceV1Promise = service.shouldForceV1('anthropic');
    backfillDeferred.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [
        makeItem({ custodyId: 'custody-anthropic', providerId: 'anthropic', status: 'active' }),
        makeItem({ custodyId: 'custody-openai', providerId: 'openai', status: 'active' }),
      ],
    });
    expect(await forceV1Promise).toBe(true);
    expect(service.isEverHosted('anthropic')).toBe(true);
    expect(fetchCalls).toBe(2);

    const activeTimers = [...timers.values()].filter((t) => !t.cancelled);
    expect(activeTimers.length).toBe(2);
    for (const timer of activeTimers) {
      timer.fn();
    }
    await flushMicrotasks();
    expect(ports.putQuota).toHaveBeenCalledWith('custody-anthropic', expect.anything());
    service.stop();
  });

  it('sets featureEnabled on valid setCustody(false) without marking list loaded and backfills other hosted providers', async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };
    const backfillDeferred = Promise.withResolvers<unknown>();
    let fetchCalls = 0;
    const { ports, timers } = makeCustodyPorts({
      fetchCustodyList: vi.fn(() => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          return Promise.reject(new ServerApiError('HTTP_503', 503, 'unavailable'));
        }
        return backfillDeferred.promise;
      }),
      putCustody: vi.fn(async (body) => ({
        item: makeItem({
          custodyId: `custody-${body.providerId}`,
          providerId: body.providerId,
          status: body.enabled ? 'active' : 'stopped',
        }),
      })),
    });

    const service = createProviderShareCustodyService(ports);
    service.start();
    await flushMicrotasks();
    expect(fetchCalls).toBe(1);

    const disabledView = await service.setCustody('openai', false);
    expect(disabledView.enabled).toBe(true);
    expect(disabledView.item?.providerId).toBe('openai');
    expect(disabledView.item?.status).toBe('stopped');
    expect(service.isEverHosted('openai')).toBe(true);
    expect(fetchCalls).toBe(2);

    const forceV1Promise = service.shouldForceV1('anthropic');
    backfillDeferred.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [
        makeItem({ custodyId: 'custody-anthropic', providerId: 'anthropic', status: 'active' }),
        makeItem({ custodyId: 'custody-openai', providerId: 'openai', status: 'stopped' }),
      ],
    });
    expect(await forceV1Promise).toBe(true);
    expect(service.isEverHosted('anthropic')).toBe(true);
    expect(service.isEverHosted('openai')).toBe(true);

    const activeTimers = [...timers.values()].filter((t) => !t.cancelled);
    expect(activeTimers.length).toBe(1);
    activeTimers[0].fn();
    await flushMicrotasks();
    expect(ports.putQuota).toHaveBeenCalledWith('custody-anthropic', expect.anything());
    service.stop();

    const invalidDisableBackfill = Promise.withResolvers<unknown>();
    let invalidDisableFetches = 0;
    const invalidDisableCase = makeCustodyPorts({
      fetchCustodyList: vi.fn(() => {
        invalidDisableFetches += 1;
        if (invalidDisableFetches === 1) {
          return Promise.reject(new ServerApiError('HTTP_503', 503, 'unavailable'));
        }
        return invalidDisableBackfill.promise;
      }),
      putCustody: vi.fn(async () => ({ item: null })),
    });
    const invalidDisableSvc = createProviderShareCustodyService(invalidDisableCase.ports);
    invalidDisableSvc.start();
    await flushMicrotasks();
    const invalidDisableView = await invalidDisableSvc.setCustody('openai', false);
    expect(invalidDisableView.enabled).toBe(false);
    expect(invalidDisableView.item).toBeNull();
    expect(invalidDisableFetches).toBe(2);
    invalidDisableBackfill.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [makeItem({ custodyId: 'custody-anthropic', providerId: 'anthropic', status: 'active' })],
    });
    expect(await invalidDisableSvc.shouldForceV1('anthropic')).toBe(true);
    invalidDisableSvc.stop();
  });

  it('retries failed backfill with startup backoff, avoids extra fetch when already loaded, and isolates account switches', async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };
    const twoProvidersReadiness = makeReadinessPorts({
      listProviders: async () => [
        {
          id: 'anthropic',
          name: 'Claude',
          connected: true,
          agents: ['claude-code'],
        } as unknown as ProviderView,
        {
          id: 'openai',
          name: 'OpenAI',
          connected: true,
          agents: ['codex'],
        } as unknown as ProviderView,
      ],
    });

    let retryFetchCalls = 0;
    const retryCase = makeCustodyPorts({
      readiness: twoProvidersReadiness,
      fetchCustodyList: vi.fn(async () => {
        retryFetchCalls += 1;
        if (retryFetchCalls <= 3) {
          throw new ServerApiError('HTTP_503', 503, 'unavailable');
        }
        return {
          enabled: true,
          consoleUrlPath: '/personal/provider-shares',
          items: [
            makeItem({ custodyId: 'custody-anthropic', providerId: 'anthropic', status: 'active' }),
            makeItem({ custodyId: 'custody-openai', providerId: 'openai', status: 'active' }),
          ],
        };
      }),
    });
    const retrySvc = createProviderShareCustodyService(retryCase.ports);
    retrySvc.start();
    await flushMicrotasks();
    expect(retryFetchCalls).toBe(1);
    const initialRetryTimer = retryCase.timers.get(1)!;
    expect(initialRetryTimer.cancelled).toBe(false);

    await retrySvc.setCustody('openai', true);
    await flushMicrotasks();
    expect(retryFetchCalls).toBe(2);
    expect(initialRetryTimer.cancelled).toBe(true);
    expect(await retrySvc.shouldForceV1('openai')).toBe(true);
    expect(retryFetchCalls).toBe(2);
    await expect(retrySvc.shouldForceV1('anthropic')).rejects.toMatchObject({ code: 'SHARE_READ_FAILED' });
    expect(retryFetchCalls).toBe(3);
    const retryAfterSetTimer = [...retryCase.timers.values()].find(
      (t) => !t.cancelled && t.delayMs === CUSTODY_STARTUP_RETRY_BASE_MS,
    );
    expect(retryAfterSetTimer).toBeDefined();
    retryAfterSetTimer!.fn();
    await flushMicrotasks();
    expect(retryFetchCalls).toBe(4);
    expect(await retrySvc.shouldForceV1('anthropic')).toBe(true);
    expect(retrySvc.isEverHosted('anthropic')).toBe(true);
    retrySvc.stop();

    const loadedCase = makeCustodyPorts({
      readiness: twoProvidersReadiness,
      fetchCustodyList: vi.fn(async () => ({
        enabled: true,
        consoleUrlPath: '/personal/provider-shares',
        items: [makeItem({ custodyId: 'custody-anthropic', providerId: 'anthropic', status: 'active' })],
      })),
    });
    const loadedSvc = createProviderShareCustodyService(loadedCase.ports);
    loadedSvc.start();
    await loadedSvc.ensureLoaded();
    expect(loadedCase.ports.fetchCustodyList).toHaveBeenCalledTimes(1);
    await loadedSvc.setCustody('openai', true);
    await loadedSvc.setCustody('openai', false);
    await flushMicrotasks();
    expect(loadedCase.ports.fetchCustodyList).toHaveBeenCalledTimes(1);
    loadedSvc.stop();

    let scope = 'org:user-a:dev-1';
    const accountSwitchBackfill = Promise.withResolvers<unknown>();
    let switchFetchCalls = 0;
    const switchCase = makeCustodyPorts({
      scopeKey: () => scope,
      readiness: twoProvidersReadiness,
      fetchCustodyList: vi.fn(() => {
        switchFetchCalls += 1;
        if (switchFetchCalls === 1) {
          return Promise.reject(new ServerApiError('HTTP_503', 503, 'unavailable'));
        }
        if (switchFetchCalls === 2) {
          return accountSwitchBackfill.promise;
        }
        return Promise.resolve({
          enabled: true,
          consoleUrlPath: '/personal/provider-shares',
          items: [],
        });
      }),
    });
    const switchSvc = createProviderShareCustodyService(switchCase.ports);
    switchSvc.start();
    await flushMicrotasks();
    await switchSvc.setCustody('openai', true);
    expect(switchFetchCalls).toBe(2);

    scope = 'org:user-b:dev-1';
    accountSwitchBackfill.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [
        makeItem({ custodyId: 'custody-anthropic', providerId: 'anthropic', status: 'active' }),
        makeItem({ custodyId: 'custody-openai', providerId: 'openai', status: 'active' }),
      ],
    });
    await flushMicrotasks();
    expect(switchSvc.isEverHosted('openai')).toBe(false);
    expect(switchSvc.isEverHosted('anthropic')).toBe(false);
    expect(await switchSvc.shouldForceV1('anthropic')).toBe(false);
    expect(switchFetchCalls).toBe(3);
    switchSvc.stop();

    const staleStartFetch = Promise.withResolvers<unknown>();
    let raceCalls = 0;
    const writeRaceCase = makeCustodyPorts({
      readiness: twoProvidersReadiness,
      fetchCustodyList: vi.fn(() => {
        raceCalls += 1;
        if (raceCalls === 1) return staleStartFetch.promise;
        return Promise.resolve({
          enabled: true,
          consoleUrlPath: '/personal/provider-shares',
          items: [
            makeItem({ custodyId: 'custody-anthropic', providerId: 'anthropic', status: 'active' }),
            makeItem({ custodyId: 'custody-openai', providerId: 'openai', status: 'active' }),
          ],
        });
      }),
    });
    const writeRaceSvc = createProviderShareCustodyService(writeRaceCase.ports);
    writeRaceSvc.start();
    expect(raceCalls).toBe(1);
    const raceEnabledView = await writeRaceSvc.setCustody('openai', true);
    expect(raceEnabledView.item?.status).toBe('active');
    expect(writeRaceSvc.isEverHosted('openai')).toBe(true);
    staleStartFetch.resolve({
      enabled: true,
      consoleUrlPath: '/personal/provider-shares',
      items: [makeItem({ custodyId: 'custody-anthropic', providerId: 'anthropic', status: 'active' })],
    });
    await flushMicrotasks();
    expect(raceCalls).toBe(2);
    expect(writeRaceSvc.isEverHosted('openai')).toBe(true);
    expect(writeRaceSvc.isEverHosted('anthropic')).toBe(true);
    writeRaceSvc.stop();
  });
});
