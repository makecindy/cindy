import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GhostHarnessAccountStatus, GhostHarnessUsage } from '@cindy/plugin-protocol';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTIVE_QUOTA_TIERS } from '../../usage/adaptiveQuotaRefresh.js';

const h = vi.hoisted(() => ({
  root: '',
  files: new Map<string, unknown>(),
  cooling: {} as Record<string, Record<string, unknown>>,
  status: new Map<string, GhostHarnessAccountStatus | null>(),
  usage: new Map<string, GhostHarnessUsage | null>(),
  harnesses: [] as Array<Record<string, unknown>>,
  ownerKey: 'owner-bg:1',
  workerRunningUntil: -1,
  workerStarts: 0,
}));

vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => 'owner',
  activeOwnerScopeKey: () => h.ownerKey,
  getDataOwnerLifetime: () => 1,
  isAppSessionBoundaryPending: () => false,
  getActiveAppSession: () => ({ dataOwnerId: 'owner-bg' }),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, ...parts),
}));
vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => 'owner-bg',
  ownerScopedPath: (...parts: string[]) => path.join(h.root, ...parts),
}));
vi.mock('../../maker-host/logger-adapter.js', () => {
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
  return { desktopMakerLogger: logger, createMakerLogger: () => logger };
});
vi.mock('../../maker-host/override-settings-file.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../maker-host/override-settings-file.js')>(),
  createOverrideSettingsFile: <T,>(options: { filePath: () => string; defaults: T | (() => T); normalize: (raw: unknown) => T }) => {
    const readDefault = (): T => (typeof options.defaults === 'function' ? (options.defaults as () => T)() : options.defaults);
    const read = (): T => options.normalize(h.files.get(options.filePath()) ?? structuredClone(readDefault()));
    return {
      read,
      invalidateIfChanged() {},
      onChanged: () => () => {},
      writePatch(patch: Partial<T>) {
        h.files.set(options.filePath(), options.normalize({ ...read(), ...patch }));
      },
      async updateAtomic(updater: (state: { value: T }) => Partial<T> | null) {
        const value = read();
        const patch = updater({ value });
        if (patch) h.files.set(options.filePath(), options.normalize({ ...value, ...patch }));
        return read();
      },
    };
  },
}));
vi.mock('../../provider-group/coolingStore.js', () => ({
  readPluginEngineAccountCooling: () => h.cooling,
  writePluginEngineAccountCooling: async (next: Record<string, Record<string, unknown>>) => {
    for (const [engine, members] of Object.entries(next)) h.cooling[engine] = { ...h.cooling[engine], ...members };
  },
  clearPluginEngineAccountCooling: async () => undefined,
}));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({
  getPluginHarnessRegistry: () => ({ list: () => h.harnesses, onChange: () => () => {} }),
  readPluginHarnessAccountStatus: vi.fn(async (_key: string, dir?: string) => {
    const now = Date.now();
    if (now > h.workerRunningUntil) h.workerStarts += 1;
    h.workerRunningUntil = now + 30_000;
    return h.status.get(dir ? path.basename(dir) : 'default') ?? null;
  }),
  readPluginHarnessUsage: vi.fn(async (_key: string, dir?: string) => h.usage.get(dir ? path.basename(dir) : 'default') ?? null),
  invalidatePluginHarnessUsage: vi.fn(),
  loginPluginHarnessAccount: vi.fn(async () => ({ ok: true as const })),
  cancelPluginHarnessAccountLogin: async () => undefined,
}));

const pluginHarnesses = await import('../../cindy-brain/pluginHarnesses.js');
const {
  acquirePluginEngineAccount,
  checkBoundPluginAccountForNetworkRecovery,
  listPluginEnginePoolSources,
  probeLocalPluginEngineCandidateAvailable,
  readPluginEnginePoolAccountUsages,
  readPluginEnginePoolModels,
  readPluginEnginePoolView,
  resetPluginEngineAccountsRuntimeForTests,
  runPluginEngineAccountCommand,
  warmPluginEnginePoolAccounts,
} = await import('../runtime.js');
const { pluginGroupQuotaFromPool, pluginGroupUsageState } = await import('../../provider-group/pluginGroupRoutingFacts.js');
const { rememberPluginHarnessModels } = await import('../../maker-host/pluginEngineModelCache.js');
const { newPluginEngineAccountId } = await import('../paths.js');
const { updatePluginEnginePool, writePluginEngineBindings } = await import('../store.js');

const ENGINE = '_root__cindy-antigravity-acp:agy';
const PROVIDER = `acp-plugin:${ENGINE}`;
let pausedId = '';

beforeEach(async () => {
  if (!h.root) h.root = mkdtempSync(path.join(tmpdir(), 'cindy-plugin-bg-cadence-'));
  h.files.clear();
  h.cooling = {};
  h.status.clear();
  h.usage.clear();
  h.workerRunningUntil = -1;
  h.workerStarts = 0;
  h.harnesses = [{
    key: ENGINE,
    ghostId: '_root__cindy-antigravity-acp',
    harnessId: 'agy',
    name: 'Antigravity',
    protocol: 'acp',
    availability: { state: 'available' },
    reportsUsage: true,
    accounts: { methods: [{ id: 'oauth-personal', label: 'Google', kind: 'browser' }] },
  }];
  h.status.set('default', {
    state: 'signed-in',
    identity: { email: 'user@example.test' },
    fingerprint: 'fp-default',
    models: ['gemini-4-neon'],
  });
  pausedId = newPluginEngineAccountId();
  h.status.set(pausedId, {
    state: 'signed-in',
    identity: { email: 'paused@example.test' },
    fingerprint: 'fp-paused',
    models: ['gemini-4-neon'],
  });
  h.usage.set('default', {
    updatedAt: Date.now(),
    windows: [{ label: '5h', remainingPercent: 80, windowMinutes: 300, resetsAt: Date.now() + 3_600_000 }],
  });
  vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mockClear();
  vi.mocked(pluginHarnesses.readPluginHarnessUsage).mockClear();
  resetPluginEngineAccountsRuntimeForTests();
  await updatePluginEnginePool(ENGINE, () => ({
    strategy: 'order',
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: pausedId, paused: true, limit: 4, weight: 1 },
    ],
  }));
  rememberPluginHarnessModels(ENGINE, [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }]);
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  if (h.root) rmSync(h.root, { recursive: true, force: true });
});

describe('plugin engine account background status cadence', () => {
  it('throttles idle background status probes across all passive entry points over 1 hour and reads paused accounts only once on cold start', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-29T03:00:00.000Z').getTime();
    vi.setSystemTime(t0);
    const readStatusSpy = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);

    const coldView = await readPluginEnginePoolView(PROVIDER, undefined, { background: true });
    expect(readStatusSpy).toHaveBeenCalledTimes(2);
    expect(coldView.accounts.find(account => account.id === pausedId)).toMatchObject({
      paused: true,
      identity: 'paused@example.test',
      accountKey: expect.stringMatching(/^plugin:/),
    });
    expect(h.workerStarts).toBe(1);

    const seedLease = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', [], { routedAccountId: 'default' });
    seedLease!.observeModels([{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }]);
    seedLease!.release();
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    readStatusSpy.mockClear();
    h.workerStarts = 0;
    h.workerRunningUntil = t0 + 30_000;

    for (let minute = 1; minute <= 59; minute += 1) {
      vi.setSystemTime(t0 + minute * 60_000);
      readPluginEnginePoolModels(PROVIDER, undefined, { allowStale: true });
      await readPluginEnginePoolAccountUsages(PROVIDER);
      if (minute % 5 === 0) {
        await readPluginEnginePoolView(PROVIDER, undefined, minute % 10 === 0 ? 'background' : { background: true });
        await warmPluginEnginePoolAccounts(PROVIDER, { background: true });
      }
      await Promise.resolve();
    }

    expect(readStatusSpy).toHaveBeenCalledTimes(1);
    expect(h.workerStarts).toBe(1);
    expect(readStatusSpy.mock.calls.every(([, dir]) => dir === undefined)).toBe(true);
    expect(readPluginEnginePoolModels(PROVIDER, undefined, { allowStale: true }).map(model => model.id)).toEqual(['gemini-4-neon']);

    await readPluginEnginePoolView(PROVIDER, undefined, true);
    readStatusSpy.mockClear();
    const swrStart = t0 + 60 * 60_000;
    vi.setSystemTime(swrStart);
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    readStatusSpy.mockClear();
    for (let minute = 1; minute <= 59; minute += 1) {
      vi.setSystemTime(swrStart + minute * 60_000);
      await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER }, { staleWhileRevalidate: true });
      await Promise.resolve();
    }
    expect(readStatusSpy).toHaveBeenCalledTimes(5);
    expect(readStatusSpy.mock.calls.every(([, dir]) => dir === undefined)).toBe(true);
  });

  it('uses the 3-minute active cadence while an account is running or had recent task activity', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-29T04:00:00.000Z').getTime();
    vi.setSystemTime(t0);
    const readStatusSpy = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);

    const lease = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['task:active-cadence']);
    expect(lease).not.toBeNull();
    lease!.running(true, 'gemini-4-neon');
    expect(readStatusSpy).toHaveBeenCalledTimes(1);

    vi.setSystemTime(t0 + 2 * 60_000);
    await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(readStatusSpy).toHaveBeenCalledTimes(1);

    vi.setSystemTime(t0 + ADAPTIVE_QUOTA_TIERS.pluginHarness.activeThrottleMs);
    await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(readStatusSpy).toHaveBeenCalledTimes(2);

    lease!.running(false);
    lease!.release();

    vi.setSystemTime(t0 + ADAPTIVE_QUOTA_TIERS.pluginHarness.activeThrottleMs + 5 * 60_000);
    await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(readStatusSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps manual refresh, interactive settings reads, foreground selection, auth failures, and network recovery immediate', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-29T05:00:00.000Z').getTime();
    vi.setSystemTime(t0);
    const readStatusSpy = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);

    await readPluginEnginePoolView(PROVIDER, undefined, { background: true });
    expect(readStatusSpy).toHaveBeenCalledTimes(2);

    vi.setSystemTime(t0 + 10_000);
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, forceRefresh: true });
    expect(readStatusSpy).toHaveBeenCalledTimes(4);

    vi.setSystemTime(t0 + 71_000);
    await readPluginEnginePoolView(PROVIDER);
    expect(readStatusSpy).toHaveBeenCalledTimes(6);

    vi.setSystemTime(t0 + 132_000);
    const probe = await probeLocalPluginEngineCandidateAvailable(PROVIDER, 'gemini-4-neon', 'default');
    expect(probe.available).toBe(true);
    expect(readStatusSpy).toHaveBeenCalledTimes(7);

    const lease = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['task:auth-fail']);
    const authError = Object.assign(new Error('auth required'), { name: 'AcpAuthRequiredError' });
    expect(lease!.observeFailure(authError, 'gemini-4-neon', 'run')).toBe(true);
    lease!.release();

    await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(readStatusSpy).toHaveBeenCalledTimes(8);

    vi.setSystemTime(t0 + 10 * 60_000);
    await writePluginEngineBindings(ENGINE, ['task:net-recover'], 'default', PROVIDER);
    h.status.set('default', { state: 'signed-out' });
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    const beforeRecovery = readStatusSpy.mock.calls.length;
    h.status.set('default', { state: 'signed-in', identity: { email: 'user@example.test' }, fingerprint: 'fp-default' });
    const recovered = await checkBoundPluginAccountForNetworkRecovery(
      'net-recover',
      { providerId: PROVIDER, model: 'gemini-4-neon' },
      Date.now() + 1,
    );
    expect(recovered).toBe(true);
    expect(readStatusSpy.mock.calls.length).toBe(beforeRecovery + 1);
  });

  it('recovers immediately after a single transient failure or foreground failure burst while backing off persistent background outages', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-29T06:00:00.000Z').getTime();
    vi.setSystemTime(t0);
    const readStatusSpy = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
    const secondId = newPluginEngineAccountId();
    const secondSignedIn: GhostHarnessAccountStatus = {
      state: 'signed-in',
      identity: { email: 'second@example.test' },
      fingerprint: 'fp-second',
      models: ['gemini-4-neon'],
    };
    h.status.set(secondId, secondSignedIn);
    await updatePluginEnginePool(ENGINE, () => ({
      strategy: 'order',
      accounts: [
        { id: 'default', paused: false, limit: 4, weight: 1 },
        { id: secondId, paused: false, limit: 4, weight: 1 },
      ],
    }));

    h.status.set(secondId, null);
    const failedUsages = await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(Array.isArray(failedUsages) ? failedUsages : []).toHaveLength(1);

    h.status.set(secondId, secondSignedIn);
    vi.setSystemTime(t0 + 10_000);
    const recoveredUsages = await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(Array.isArray(recoveredUsages) ? recoveredUsages : []).toHaveLength(2);
    const recoveredView = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER }, { staleWhileRevalidate: true });
    expect(recoveredView.accounts.find(account => account.id === secondId)?.status).toBe('ready');

    h.status.set(secondId, null);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      vi.setSystemTime(t0 + 20_000 + attempt * 6_000);
      await readPluginEnginePoolView(PROVIDER);
    }
    h.status.set(secondId, secondSignedIn);
    vi.setSystemTime(t0 + 50_000);
    const afterFgBurst = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER }, { staleWhileRevalidate: true });
    expect(afterFgBurst.accounts.find(account => account.id === secondId)?.status).toBe('ready');

    const tFail = t0 + 40 * 60_000;
    vi.setSystemTime(tFail);
    readStatusSpy.mockClear();
    h.status.set('default', null);
    await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(readStatusSpy.mock.calls.filter(([, dir]) => dir === undefined)).toHaveLength(1);

    vi.setSystemTime(tFail + 10_000);
    await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(readStatusSpy.mock.calls.filter(([, dir]) => dir === undefined)).toHaveLength(2);

    vi.setSystemTime(tFail + 70_000);
    await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(readStatusSpy.mock.calls.filter(([, dir]) => dir === undefined)).toHaveLength(2);

    vi.setSystemTime(tFail + 10_000 + 5 * 60_000);
    await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(readStatusSpy.mock.calls.filter(([, dir]) => dir === undefined)).toHaveLength(3);

    vi.setSystemTime(tFail + 10_000 + 14 * 60_000);
    await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(readStatusSpy.mock.calls.filter(([, dir]) => dir === undefined)).toHaveLength(3);

    vi.setSystemTime(tFail + 10_000 + 15 * 60_000);
    const staleFailure = Promise.withResolvers<GhostHarnessAccountStatus | null>();
    readStatusSpy.mockImplementationOnce((_key, dir) => dir === undefined ? staleFailure.promise : Promise.resolve(secondSignedIn));
    const staleRead = readPluginEnginePoolAccountUsages(PROVIDER);

    h.status.set('default', { state: 'signed-in', identity: { email: 'user@example.test' }, fingerprint: 'fp-default' });
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    const callsAfterForce = readStatusSpy.mock.calls.length;

    staleFailure.resolve(null);
    await staleRead;

    vi.setSystemTime(tFail + 10_000 + 16 * 60_000);
    const view = await readPluginEnginePoolView(PROVIDER, undefined, { background: true });
    expect(view.accounts.find(account => account.id === 'default')?.status).toBe('ready');
    expect(readStatusSpy).toHaveBeenCalledTimes(callsAfterForce);
  });

  it('throttles background warmPluginEnginePoolAccounts even when an untouched default account is signed out', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-29T07:00:00.000Z').getTime();
    vi.setSystemTime(t0);
    const readStatusSpy = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
    const secondId = newPluginEngineAccountId();
    h.status.set('default', { state: 'signed-out' });
    h.status.set(secondId, {
      state: 'signed-in',
      identity: { email: 'second@example.test' },
      fingerprint: 'fp-second',
      models: ['gemini-4-neon'],
    });
    await updatePluginEnginePool(ENGINE, () => ({
      strategy: 'order',
      accounts: [
        { id: 'default', paused: false, limit: 4, weight: 1 },
        { id: secondId, paused: false, limit: 4, weight: 1 },
      ],
    }));

    for (let minute = 0; minute < 60; minute += 5) {
      vi.setSystemTime(t0 + minute * 60_000);
      await warmPluginEnginePoolAccounts(PROVIDER, { background: true });
    }

    expect(readStatusSpy.mock.calls.filter(([, dir]) => dir === undefined)).toHaveLength(2);
    expect(readStatusSpy.mock.calls.filter(([, dir]) => dir !== undefined)).toHaveLength(2);
  });

  it('keeps provider-group per-account model restrictions accurate past 60s via foreground pool reads', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-29T08:00:00.000Z').getTime();
    vi.setSystemTime(t0);
    const secondId = newPluginEngineAccountId();
    h.status.set('default', {
      state: 'signed-in',
      identity: { email: 'a@example.test' },
      fingerprint: 'fp-a',
      models: ['model-x'],
    });
    h.status.set(secondId, {
      state: 'signed-in',
      identity: { email: 'b@example.test' },
      fingerprint: 'fp-b',
      models: ['model-y'],
    });
    h.usage.set('default', {
      updatedAt: t0,
      windows: [{ label: '5h', remainingPercent: 0, windowMinutes: 300, resetsAt: t0 + 3_600_000 }],
    });
    h.usage.set(secondId, {
      updatedAt: t0,
      windows: [{ label: '5h', remainingPercent: 100, windowMinutes: 300, resetsAt: t0 + 3_600_000 }],
    });
    await updatePluginEnginePool(ENGINE, () => ({
      strategy: 'order',
      accounts: [
        { id: 'default', paused: false, limit: 4, weight: 1 },
        { id: secondId, paused: false, limit: 4, weight: 1 },
      ],
    }));

    const readRoutingFacts = async () => {
      const pool = await readPluginEnginePoolView(PROVIDER);
      const facts = pluginGroupQuotaFromPool(pool);
      const sources = new Map(listPluginEnginePoolSources(PROVIDER)?.map(source => [source.id, source]) ?? []);
      return facts?.map((fact, index) => {
        const source = sources.get(pool.accounts[index]!.id);
        return { ...fact, eligible: fact.eligible && source?.admissible !== false, models: source?.supportedModelIds };
      }) ?? null;
    };

    const atZero = await readRoutingFacts();
    expect(pluginGroupUsageState(atZero, 'model-x', t0).limited).toBe(true);

    vi.setSystemTime(t0 + 61_000);
    const atSixtyOne = await readRoutingFacts();
    expect(atSixtyOne?.map(item => item.models ? [...item.models] : null)).toEqual([['model-x'], ['model-y']]);
    expect(pluginGroupUsageState(atSixtyOne, 'model-x', t0 + 61_000).limited).toBe(true);
  });

  it('recovers a paused account after a cold-start failure and refreshes paused account usage on SWR reads', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-29T09:00:00.000Z').getTime();
    vi.setSystemTime(t0);
    const readStatusSpy = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
    const pausedSignedIn: GhostHarnessAccountStatus = {
      state: 'signed-in',
      identity: { email: 'paused@example.test' },
      fingerprint: 'fp-paused',
      models: ['gemini-4-neon'],
    };
    h.status.set(pausedId, null);
    h.usage.set(pausedId, {
      updatedAt: t0,
      windows: [{ label: '5h', remainingPercent: 5, windowMinutes: 300, resetsAt: t0 + 3_600_000 }],
    });

    const failedCold = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER }, { staleWhileRevalidate: true });
    expect(failedCold.accounts.find(account => account.id === pausedId)?.status).toBe('unavailable');

    h.status.set(pausedId, pausedSignedIn);
    vi.setSystemTime(t0 + 10_000);
    const recovered = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER }, { staleWhileRevalidate: true });
    expect(recovered.accounts.find(account => account.id === pausedId)).toMatchObject({
      status: 'ready',
      identity: 'paused@example.test',
      accountKey: expect.stringMatching(/^plugin:/),
    });
    expect(recovered.accounts.find(account => account.id === pausedId)?.usage?.plugin?.windows?.[0]?.remainingPercent).toBe(5);

    const statusCallsAfterRecovery = readStatusSpy.mock.calls.filter(([, dir]) => dir !== undefined).length;
    h.usage.set(pausedId, {
      updatedAt: t0 + 120_000,
      windows: [{ label: '5h', remainingPercent: 90, windowMinutes: 300, resetsAt: t0 + 3_600_000 }],
    });

    vi.setSystemTime(t0 + 120_000);
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER }, { staleWhileRevalidate: true });
    await Promise.resolve();
    const updated = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER }, { staleWhileRevalidate: true });
    expect(updated.accounts.find(account => account.id === pausedId)?.usage?.plugin?.windows?.[0]?.remainingPercent).toBe(90);
    expect(readStatusSpy.mock.calls.filter(([, dir]) => dir !== undefined)).toHaveLength(statusCallsAfterRecovery);
  });
});
