import { hostSessionIdFor } from '../../remote-agent/host/sessionIdentity.js';
import { ADAPTIVE_QUOTA_TIERS } from '../../usage/adaptiveQuotaRefresh.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { parseGhostHarnessUsage, type GhostHarnessUsage } from '@cindy/plugin-protocol';
import { makerChatStore } from '../../../renderer/lib/makerChatStore.js';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AcpAgent,
  AcpAccountError,
  AcpActionRequiredError,
  AgentStartupCleanupPendingError,
  AgentStartupStoppedError,
  NATIVE_SUBSCRIPTION_ACCOUNT,
  openAcpSession,
  type AcpTransportClosed,
  type AgentEvent,
  type AgentSessionHandle,
  type BaseAgent,
  type Logger,
  type StartSessionOptions,
} from '@cindy/maker-core';

const h = vi.hoisted(() => ({
  root: '',
  lifetime: 0,
  ownerScope: 'owner-a:1',
  ownerId: 'owner-a',
  boundaryPending: false,
  onUpdateAtomic: null as null | (() => void | Promise<void>),
  files: new Map<string, unknown>(),
  cooling: {} as Record<string, Record<string, unknown>>,
  status: new Map<string, { state: 'signed-in' | 'signed-out'; plan?: string; identity?: { email?: string; name?: string; detail?: string }; fingerprint?: string; models?: string[]; verification?: { url: string } }>(),
  usage: new Map<string, GhostHarnessUsage | null>(),
  usageFallback: new Map<string, GhostHarnessUsage>(),
  onReadUsage: null as null | ((id: string) => Promise<void> | void),
  onReadStatus: null as null | ((id: string) => Promise<void> | void),
  warns: [] as Array<{ message: string; meta?: unknown }>,
  login: vi.fn(),
  invalidateUsage: vi.fn(),
  clearCooling: vi.fn(async () => undefined),
  harnesses: [] as Array<Record<string, unknown>>,
  persistedUsageEnabled: false,
  persistedUsage: new Map<string, { data: unknown; savedAt: number }>(),
  onUsageRead: undefined as (() => Promise<void> | void) | undefined,
}));

vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => 'owner',
  activeOwnerScopeKey: () => h.ownerScope,
  getDataOwnerLifetime: () => h.lifetime,
  isAppSessionBoundaryPending: () => h.boundaryPending,
  getActiveAppSession: () => ({ dataOwnerId: h.ownerId }),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, h.ownerId === 'owner-a' ? '' : h.ownerId, ...parts),
}));
vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => h.ownerId,
  ownerScopedPath: (...parts: string[]) => path.join(h.root, h.ownerId === 'owner-a' ? '' : h.ownerId, ...parts),
}));
vi.mock('../../maker-host/logger-adapter.js', () => {
  const logger = {
    info() {},
    warn(message: string, meta?: unknown) { h.warns.push({ message, meta }); },
    error() {},
    debug() {},
    child: () => logger,
  };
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
      refuseEditBuiltOnDefaults() {},
      writePatch(patch: Partial<T>) {
        h.files.set(options.filePath(), options.normalize({ ...read(), ...patch }));
      },
      async updateAtomic(
        updater: (state: { value: T }) => Partial<T> | null,
        writeOptions?: { assertWritable?: () => void },
      ) {
        writeOptions?.assertWritable?.();
        const value = read();
        const patch = updater({ value });
        const hook = h.onUpdateAtomic?.();
        if (hook) await hook;
        writeOptions?.assertWritable?.();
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
  clearPluginEngineAccountCooling: h.clearCooling,
}));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({
  getPluginHarnessRegistry: () => ({ list: () => h.harnesses, onChange: () => () => {} }),
  readPluginHarnessAccountStatus: vi.fn(async (_key: string, dir?: string) => {
    const id = dir ? path.basename(dir) : 'default';
    if (h.onReadStatus) await h.onReadStatus(id);
    return h.status.get(id) ?? null;
  }),
  readPluginHarnessUsage: async (_key: string, dir?: string, options?: { onProbeResult?(usage: GhostHarnessUsage | null, startedAtMs: number): void }) => {
    await h.onUsageRead?.();
    const id = dir ? path.basename(dir) : 'default';
    if (h.onReadUsage) await h.onReadUsage(id);
    const usage = h.usage.get(id);
    const fallback = h.usageFallback.get(id);
    if (usage !== undefined || !fallback) options?.onProbeResult?.(usage ?? null, Date.now());
    return usage ?? fallback ?? null;
  },
  invalidatePluginHarnessUsage: h.invalidateUsage,
  loginPluginHarnessAccount: h.login,
  cancelPluginHarnessAccountLogin: async () => undefined,
}));

const {
  acquirePluginEngineAccount,
  readPluginEngineAccountBlocked,
  canSwitchHostedPluginEngineAccount,
  checkBoundPluginAccountForNetworkRecovery,
  refreshPluginEngineAccountForSend,
  checkLocalPluginEngineCandidateAvailable,
  bindSessionPluginEngineAccount,
  pluginEngineAccountOffered,
  clearSessionPluginEngineAccount,
  isPluginEngineDefaultAccountOnBase,
  isPluginEngineQuotaCacheKeyCompatible,
  listPluginEngineAccountIdentities,
  listPluginEnginePoolSources,
  listPluginEngineSeparateProviders,
  readPluginEnginePoolModels,
  probeLocalPluginEngineCandidateAvailable,
  readLocalPluginAccountQuotaModels,
  readPluginEnginePoolAccountUsages,
  readPluginEnginePoolView,
  readPluginEngineQuotaCacheKey,
  readPluginEngineTaskUsage,
  readPluginEngineSessionAccount,
  readSessionBoundPluginEngineAccount,
  readBoundPluginEngineBelowReserve,
  readBoundPluginEngineReserveHold,
  readPluginEngineAccountReserveHold,
  runPluginEngineAccountCommand,
  resetPluginEngineAccountsRuntimeForTests,
  onPluginEngineAccountsChanged,
  onLocalPluginAccountQuotaModelsChanged,
  pluginEngineFailureCause,
  pluginUsageState,
  warmPluginEnginePoolAccounts,
} = await import('../runtime.js');
const pluginHarnesses = await import('../../cindy-brain/pluginHarnesses.js');
const { decideProviderGroupFailure } = await import('../../provider-group/failurePolicy.js');
const { parseSubscriptionAccountCommand } = await import('../../subscription-accounts/commands.js');
const { isHostedPluginEngineSessionDispatchable, withPluginEngineAccounts } = await import('../agent.js');
const { canSwitchPluginEngineTaskAccount, preparePluginEngineAccountForSend } = await import('../failover.js');
const modelGroupBindings = await import('../../model-groups/sessionBindings.js');
const { bindModelGroupSession, unbindModelGroupSession } = modelGroupBindings;
const { modelGroupCandidateKey } = await import('../../../shared/modelGroups.js');
const {
  readPendingPluginEngineRemoteRevocations,
  readPluginEngineBinding,
  readPluginEnginePool,
  updatePluginEnginePool,
  writePluginEngineBindings,
} = await import('../store.js');
const { getSubscriptionCapacityStore, pluginCapacityAccountKey, observePluginEngineCapacityQuota } = await import('../../usage/subscriptionCapacityQuota.js');

const ENGINE = 'dsh-plugin:dsh';
const PROVIDER = `acp-plugin:${ENGINE}`;
const OWNER_PREFIX = createHash('sha256').update('owner-a').digest('hex').slice(0, 12);
const A = `cindy-${OWNER_PREFIX}-00000000-0000-4000-8000-00000000000a`;
const B = `cindy-${OWNER_PREFIX}-00000000-0000-4000-8000-00000000000b`;

let suiteRoot = '';
afterAll(() => {
  if (suiteRoot) rmSync(suiteRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  if (!suiteRoot) suiteRoot = mkdtempSync(path.join(tmpdir(), 'plugin-engine-accounts-'));
  h.root = path.join(suiteRoot, String(++h.lifetime));
  h.ownerScope = 'owner-a:1';
  h.ownerId = 'owner-a';
  h.boundaryPending = false;
  h.onUpdateAtomic = null;
  h.files.clear();
  h.cooling = {};
  h.status.clear();
  h.usage.clear();
  h.usageFallback.clear();
  h.onReadUsage = null;
  h.onReadStatus = null;
  h.warns.length = 0;
  h.login.mockReset();
  h.invalidateUsage.mockReset();
  h.clearCooling.mockReset();
  h.persistedUsageEnabled = false;
  h.persistedUsage.clear();
  vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mockReset();
  h.harnesses = [{ key: ENGINE, ghostId: 'dsh-plugin', harnessId: 'dsh', name: 'DSH', protocol: 'acp',
    availability: { state: 'available' }, accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] } }];
  resetPluginEngineAccountsRuntimeForTests();
  h.status.set('default', { state: 'signed-out' });
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' } });
  h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' } });
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [...pool.accounts, { id: A, paused: false, limit: 4, weight: 1 }, { id: B, paused: false, limit: 4, weight: 1 }],
  }));
});

describe('plugin engine account pool', () => {
  it.each([
    { device: 'mobile', args: [] },
    { device: 'computer group', args: [{ includeIcons: false }] },
    { device: 'desktop', args: [{ includeIcons: false, staleWhileRevalidate: true }] },
  ])('keeps Antigravity models available without starting an account check on every list read from $device', async ({ args }) => {
    const { registerPluginEnginesIpc } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { PLUGIN_ENGINES_INVOKE } = await import('../../../shared/pluginEngines.js');
    const engine = 'antigravity:agy';
    const providerId = `acp-plugin:${engine}`;
    h.harnesses = [{ key: engine, ghostId: 'antigravity', harnessId: 'agy', name: 'Antigravity', protocol: 'acp',
      availability: { state: 'available' }, accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] } }];
    h.status.set('default', { state: 'signed-in', identity: { email: 'agy@example.test' }, models: ['gemini-test'] });
    const lease = await acquirePluginEngineAccount(providerId, undefined, []);
    expect(lease).not.toBeNull();
    lease!.observeModels([{ id: 'gemini-test', displayName: 'Gemini Test' }]);
    lease!.release();

    let list!: (...args: unknown[]) => unknown;
    const dispose = registerPluginEnginesIpc({
      handle: (channel, listener) => {
        if (channel === PLUGIN_ENGINES_INVOKE.LIST) list = (...args) => listener({} as never, ...args);
      },
      isDeviceLinkInvoke: () => true,
      assertTrusted: () => {},
      broadcast: () => {},
      remoteUse: {
        read: () => ({ supported: true, enabled: true }),
        set: async () => ({ supported: true, enabled: true }),
        onChange: () => () => {},
      },
      accountProviders: {
        list: listPluginEngineSeparateProviders, models: readPluginEnginePoolModels, onChange: () => () => {},
      },
    });
    vi.useFakeTimers();
    try {
      const offered = expect.objectContaining({ providerId, models: expect.arrayContaining([expect.objectContaining({ id: 'gemini-test' })]) });
      await expect(Promise.resolve(list(...args))).resolves.toContainEqual(offered);
      const status = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
      const checksBefore = status.mock.calls.length;
      const reads = 9;
      const replies = [];
      for (let read = 0; read < reads; read++) {
        await vi.advanceTimersByTimeAsync(61_000);
        replies.push(await list(...args));
        await vi.advanceTimersByTimeAsync(0);
      }
      await vi.advanceTimersByTimeAsync(10 * 60_000 - reads * 61_000);
      expect(status.mock.calls.length - checksBefore).toBeLessThan(reads);
      for (const reply of replies) expect(reply).toContainEqual(offered);
      const checksAfter = status.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(status.mock.calls.length).toBe(checksAfter);
    } finally {
      vi.useRealTimers();
      dispose();
    }
  });

  it('does not recheck unrelated signed-in accounts for each mobile BYOK projection', async () => {
    const { projectMobileBoundByokCatalog } = await import('../../maker-ipc/mobileBoundByok.js');
    const { registerPluginEnginesIpc } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
    lease!.observeModels([{ id: 'extra' }]);
    lease!.release();
    const dispose = registerPluginEnginesIpc({
      handle: () => {}, assertTrusted: () => {}, broadcast: () => {},
      accountProviders: {
        list: listPluginEngineSeparateProviders, models: readPluginEnginePoolModels, onChange: () => () => {},
      },
    });
    const status = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
    const before = status.mock.calls.length;
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(projectMobileBoundByokCatalog(new Set(['openai'])).routes).toEqual([]);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(status.mock.calls.length - before).toBeLessThan(5);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('reuses remote pool status and returns immediately while rechecking an expired login', async () => {
    const engine = 'antigravity:agy';
    const providerId = `acp-plugin:${engine}`;
    h.harnesses = [{ key: engine, ghostId: 'antigravity', harnessId: 'agy', name: 'Antigravity', protocol: 'acp',
      availability: { state: 'available' }, accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] } }];
    h.status.set('default', { state: 'signed-in', identity: { email: 'agy@example.test' } });
    const read = (forceRefresh = false) => runPluginEngineAccountCommand(
      { action: 'read', providerId, forceRefresh }, { staleWhileRevalidate: true },
    );
    const status = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
    vi.useFakeTimers();
    const pending = Promise.withResolvers<{ state: 'signed-out' }>();
    try {
      expect((await read()).accounts[0]?.status).toBe('ready');
      const before = status.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect((await read()).accounts[0]?.status).toBe('ready');
      expect(status.mock.calls.length).toBe(before);
      await vi.advanceTimersByTimeAsync(301_000);
      status.mockImplementationOnce(() => pending.promise);
      const displayed = vi.fn();
      const reply = read().then(view => displayed(view.accounts[0]?.status));
      await vi.advanceTimersByTimeAsync(0);
      expect(displayed).toHaveBeenCalledWith('ready');
      expect(status.mock.calls.length).toBe(before + 1);
      pending.resolve({ state: 'signed-out' });
      await reply;
      await vi.advanceTimersByTimeAsync(0);
      expect((await read()).accounts[0]?.status).not.toBe('ready');
      expect((await read(true)).accounts[0]?.status).toBe('ready');
    } finally {
      pending.resolve({ state: 'signed-out' });
      vi.useRealTimers();
    }
  });

  it('waits for expired remote account models before admission and rejects a model disabled during refresh', async () => {
    const { registerPluginEnginesIpc } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { admitPluginEngineSwitchTarget } = await import('../../maker-ipc/pluginEngineSessionAdmission.js');
    const { readRemotePluginEngines } = await import('../../remote-agent/controller/deviceCatalog.desktop.js');
    const { PLUGIN_ENGINES_INVOKE } = await import('../../../shared/pluginEngines.js');
    let list!: (...args: unknown[]) => unknown;
    let lastListArgs: unknown[] = [];
    const disabledModels = ['other'];
    const dispose = registerPluginEnginesIpc({
      handle: (channel, listener) => {
        if (channel === PLUGIN_ENGINES_INVOKE.LIST) list = (...args) => listener({} as never, ...args);
      },
      isDeviceLinkInvoke: () => true,
      assertTrusted: () => {},
      broadcast: () => {},
      remoteUse: {
        read: () => ({ supported: true, enabled: true }),
        set: async () => ({ supported: true, enabled: true }),
        onChange: () => () => {},
      },
      settings: { read: () => ({ disabledModels }), update: async () => {}, onChange: () => () => {} },
      accountProviders: {
        list: listPluginEngineSeparateProviders, models: readPluginEnginePoolModels, onChange: () => () => {},
      },
    });
    vi.doMock('../../device-link', () => ({
      remoteBackgroundInvoke: async (deviceId: string, channel: string, args: unknown[]) => {
        expect(deviceId).toBe('device-b');
        expect(channel).toBe(PLUGIN_ENGINES_INVOKE.LIST);
        lastListArgs = args;
        return { ok: true, result: await list(...args) };
      },
    }));
    try {
      const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
      lease!.observeModels([{ id: 'extra', efforts: ['high'] }]);
      lease!.release();
      const target = { providerId: PROVIDER, model: 'extra', effort: 'high' };
      const admit = async () => admitPluginEngineSwitchTarget(
        target, await readRemotePluginEngines('device-b', { forAdmission: true }),
      );
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 60_001);
      await expect(admit()).resolves.toMatchObject({ model: 'extra', effort: 'high' });
      expect(lastListArgs).toEqual([{ includeIcons: false, forceRefresh: true }]);
      vi.setSystemTime(Date.now() + 60_001);
      vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mockImplementationOnce(async () => {
        disabledModels.push('extra');
        return h.status.get(A)!;
      });
      await expect(admit()).rejects.toMatchObject({ name: 'SessionModelUnavailableError' });
    } finally {
      vi.useRealTimers();
      vi.doUnmock('../../device-link');
      dispose();
    }
  });

  it('revalidates the account catalog for task dispatch and session switches before enforcing model settings', async () => {
    const { admitLocalPluginEngineSwitchTarget } = await import('../../maker-ipc/pluginEngineLocalAdmission.js');
    const { registerPluginEnginesIpc, listPluginEngineViewsForAdmission } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { PLUGIN_ENGINES_INVOKE } = await import('../../../shared/pluginEngines.js');
    const { admitDispatchedPluginEngineTarget } = await import('../../maker-ipc/pluginEngineSessionAdmission.js');
    const { readPluginHarnessAccountStatus } = await import('../../cindy-brain/pluginHarnesses.js');
    const disabledModels: string[] = [];
    let readRemote!: () => unknown;
    const dispose = registerPluginEnginesIpc({
      handle: (channel, listener) => {
        if (channel === PLUGIN_ENGINES_INVOKE.LIST) readRemote = () => listener({} as never, { includeIcons: false });
      },
      isDeviceLinkInvoke: () => true,
      assertTrusted: () => {},
      broadcast: () => {},
      settings: { read: () => ({ disabledModels }), update: async () => {}, onChange: () => () => {} },
      accountProviders: {
        list: listPluginEngineSeparateProviders,
        models: readPluginEnginePoolModels,
        onChange: () => () => {},
      },
    });
    try {
      const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
      lease!.observeModels([{ id: 'extra', efforts: ['high'] }]);
      lease!.release();
      const target = { providerId: PROVIDER, model: 'extra', effort: 'high' };
      const admit = async () => admitDispatchedPluginEngineTarget(target, await listPluginEngineViewsForAdmission(PROVIDER));
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.mocked(readPluginHarnessAccountStatus).mockClear();
      vi.setSystemTime(Date.now() + 60_001);
      const [first, second, catalog] = await Promise.all([admit(), admit(), listPluginEngineViewsForAdmission()]);
      expect([first.effort, second.effort]).toEqual(['high', 'high']);
      expect(catalog).toMatchObject([{ models: [{ id: 'extra', efforts: ['high'] }] }]);
      expect(readPluginHarnessAccountStatus).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 60_001);
      expect(await readRemote()).toMatchObject([{ models: [{ id: 'extra', efforts: ['high'] }] }]);
      disabledModels.push('other');
      vi.setSystemTime(Date.now() + 60_001);
      await expect(admitLocalPluginEngineSwitchTarget(target)).resolves.toMatchObject({ model: 'extra', effort: 'high' });
      const { createPluginEngineLearnSession } = await import('../../learn-host/pluginEngineLearnSession.js');
      const createSession = vi.fn(async () => ({ id: 'learn' }) as never);
      const setSessionProvider = vi.fn();
      const learn = () => createPluginEngineLearnSession({
        maker: { createSession }, setSessionProvider, admitPluginEngine: admitLocalPluginEngineSwitchTarget,
        assertCurrent: () => {},
      }, { id: 'learn', workingDir: h.root, title: 'Learn' }, target, PROVIDER);
      vi.setSystemTime(Date.now() + 60_001);
      const creation = learn();
      expect(setSessionProvider).not.toHaveBeenCalled();
      await creation;
      expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ model: 'extra', effort: 'high' }));
      vi.setSystemTime(Date.now() + 60_001);
      const blocked = learn();
      disabledModels.push('extra');
      await expect(blocked).rejects.toThrow();
      expect(setSessionProvider).toHaveBeenCalledTimes(1);
      expect(createSession).toHaveBeenCalledTimes(1);
      disabledModels.pop();
      disabledModels.pop();
      vi.setSystemTime(Date.now() + 60_001);
      const pending = admit();
      disabledModels.push('extra');
      await expect(pending).rejects.toThrow('does not offer');
      disabledModels.pop();
      vi.setSystemTime(Date.now() + 60_001);
      h.status.get(A)!.models = [];
      await expect(admit()).rejects.toThrow('does not offer');
      vi.setSystemTime(Date.now() + 60_001);
      h.status.get(A)!.models = ['extra'];
      const oldOwner = admit();
      h.lifetime++;
      await expect(oldOwner).rejects.toThrow('PERMISSION_DENIED');
    } finally {
      vi.useRealTimers();
      dispose();
    }
  });

  it('revalidates expired account models before writing preferences and rejects revocation or owner changes', async () => {
    const { registerPluginEnginesIpc } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { PLUGIN_ENGINES_INVOKE } = await import('../../../shared/pluginEngines.js');
    const update = vi.fn(async () => {});
    let set!: (patch: object) => unknown;
    const dispose = registerPluginEnginesIpc({
      handle: (channel, listener) => {
        if (channel === PLUGIN_ENGINES_INVOKE.SET_PREFS) set = patch => listener({} as never, { key: ENGINE, ...patch });
      },
      assertTrusted: () => {},
      isCurrentOwner: stamp => stamp.dataOwnerId === 'owner-a' && stamp.ownerGeneration === 1,
      broadcast: () => {},
      settings: { read: () => ({}), update, onChange: () => () => {} },
      accountProviders: {
        list: listPluginEngineSeparateProviders,
        models: readPluginEnginePoolModels,
        onChange: () => () => {},
      },
    });
    try {
      const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
      lease!.observeModels([{ id: 'extra', efforts: ['high'] }]);
      lease!.release();
      vi.useFakeTimers({ toFake: ['Date'] });
      const disable = { models: { ids: ['extra'], disabled: true } };
      const effort = { modelEffort: { id: 'extra', effort: 'high' } };
      const ownerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
      vi.setSystemTime(Date.now() + 60_001);
      await set(disable);
      expect(update).toHaveBeenLastCalledWith(ENGINE, disable);
      vi.setSystemTime(Date.now() + 60_001);
      expect(readPluginEnginePoolModels(PROVIDER)).toEqual([]);
      await set({ ...effort, ownerStamp });
      expect(update).toHaveBeenLastCalledWith(ENGINE, effort);
      vi.setSystemTime(Date.now() + 60_001);
      h.status.get(A)!.models = [];
      await expect(set(disable)).rejects.toThrow('INVALID_PARAMS');
      vi.setSystemTime(Date.now() + 60_001);
      h.status.get(A)!.models = ['extra'];
      const pending = set({ ...effort, ownerStamp });
      h.lifetime++;
      await expect(pending).rejects.toThrow('PERMISSION_DENIED');
      expect(update).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      dispose();
    }
  });

  it('revalidates expired account models before setting effort on published models that omit efforts', async () => {
    const { registerPluginEnginesIpc } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { readPluginHarnessAccountStatus } = await import('../../cindy-brain/pluginHarnesses.js');
    const { PLUGIN_ENGINES_INVOKE } = await import('../../../shared/pluginEngines.js');
    h.harnesses = [{
      ...h.harnesses[0]!,
      models: [
        { id: 'fixed', name: 'Fixed', efforts: ['low'], defaultEffort: 'low' },
        { id: 'extra', name: 'Extra' },
      ],
    }];
    let prefs: { modelEfforts?: Record<string, string> } = {};
    const statusCallsBeforeUpdate: number[] = [];
    const update = vi.fn(async (_key: string, patch: { modelEffort?: { id: string; effort: string | null } }) => {
      statusCallsBeforeUpdate.push(vi.mocked(readPluginHarnessAccountStatus).mock.calls.length);
      if (patch.modelEffort?.effort) {
        prefs = { modelEfforts: { ...prefs.modelEfforts, [patch.modelEffort.id]: patch.modelEffort.effort } };
      }
    });
    let set!: (patch: object) => unknown;
    const dispose = registerPluginEnginesIpc({
      handle: (channel, listener) => {
        if (channel === PLUGIN_ENGINES_INVOKE.SET_PREFS) set = patch => listener({} as never, { key: ENGINE, ...patch });
      },
      assertTrusted: () => {},
      isCurrentOwner: stamp => stamp.dataOwnerId === 'owner-a' && stamp.ownerGeneration === 1,
      broadcast: () => {},
      settings: { read: () => prefs as never, update: update as never, onChange: () => () => {} },
      accountProviders: {
        list: listPluginEngineSeparateProviders,
        models: readPluginEnginePoolModels,
        onChange: () => () => {},
      },
    });
    try {
      const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
      lease!.observeModels([{ id: 'extra', efforts: ['high'], defaultEffort: 'high' }]);
      lease!.release();
      vi.useFakeTimers({ toFake: ['Date'] });
      const ownerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
      const effort = { modelEffort: { id: 'extra', effort: 'high' } };
      vi.setSystemTime(Date.now() + 60_001);
      vi.mocked(readPluginHarnessAccountStatus).mockClear();
      expect(readPluginEnginePoolModels(PROVIDER)).toEqual([]);
      await expect(set({ ...effort, ownerStamp })).resolves.toMatchObject({
        models: [
          { id: 'fixed', efforts: ['low'], defaultEffort: 'low' },
          { id: 'extra', efforts: ['high'], defaultEffort: 'high', declaredDefaultEffort: 'high' },
        ],
      });
      expect(readPluginHarnessAccountStatus).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenLastCalledWith(ENGINE, effort);
      vi.setSystemTime(Date.now() + 60_001);
      vi.mocked(readPluginHarnessAccountStatus).mockClear();
      h.status.get(A)!.models = [];
      await expect(set({ ...effort, ownerStamp })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      expect(readPluginHarnessAccountStatus).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledTimes(1);
      h.harnesses = [{
        ...h.harnesses[0]!,
        models: [{ id: 'fixed', name: 'Fixed', efforts: ['low'], defaultEffort: 'low' }],
      }];
      vi.setSystemTime(Date.now() + 60_001);
      vi.mocked(readPluginHarnessAccountStatus).mockClear();
      statusCallsBeforeUpdate.length = 0;
      const deferred = Promise.withResolvers<Awaited<ReturnType<typeof readPluginHarnessAccountStatus>>>();
      vi.mocked(readPluginHarnessAccountStatus).mockImplementationOnce(() => deferred.promise);
      await expect(set({ modelEffort: { id: 'fixed', effort: 'low' }, ownerStamp })).resolves.toMatchObject({
        models: [{ id: 'fixed', efforts: ['low'], defaultEffort: 'low', declaredDefaultEffort: 'low' }],
      });
      expect(statusCallsBeforeUpdate).toEqual([0]);
      deferred.resolve(h.status.get(A)!);
      await Promise.resolve();
      const clearLease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
      clearLease!.observeModels([]);
      clearLease!.release();
      vi.setSystemTime(Date.now() + 60_001);
      vi.mocked(readPluginHarnessAccountStatus).mockClear();
      await expect(set({ modelEffort: { id: 'fixed', effort: 'low' }, ownerStamp })).resolves.toMatchObject({
        models: [{ id: 'fixed', efforts: ['low'], defaultEffort: 'low', declaredDefaultEffort: 'low' }],
      });
      expect(readPluginHarnessAccountStatus).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      dispose();
    }
  });

  it('forgets anonymous account models after the first signed-out status following a restart', async () => {
    const { resetPluginHarnessModelCacheForTests } = await import('../../maker-host/pluginEngineModelCache.js');
    h.status.set(A, { state: 'signed-in' });
    const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
    lease!.observeModels([{ id: 'previous-login' }]);
    lease!.release();
    expect(readPluginEnginePoolModels(PROVIDER)).toHaveLength(1);
    resetPluginEngineAccountsRuntimeForTests();
    resetPluginHarnessModelCacheForTests();
    h.status.set(A, { state: 'signed-out' });
    await warmPluginEnginePoolAccounts(PROVIDER);
    h.status.set(A, { state: 'signed-in' });
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: A });
    expect(readPluginEnginePoolModels(PROVIDER)).toEqual([]);
  });

  it('republishes the same model list after a reader sees an expired account snapshot', async () => {
    const { registerPluginEnginesIpc } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { PLUGIN_ENGINES_INVOKE, PLUGIN_ENGINES_PUSH } = await import('../../../shared/pluginEngines.js');
    const broadcast = vi.fn();
    const notifyRemoteChanged = vi.fn();
    let remote = false;
    let list!: () => unknown;
    const dispose = registerPluginEnginesIpc({
      handle: (channel, listener) => {
        if (channel === PLUGIN_ENGINES_INVOKE.LIST) list = () => listener({} as never);
      },
      assertTrusted: () => {},
      isDeviceLinkInvoke: () => remote,
      broadcast,
      notifyRemoteChanged,
      accountProviders: {
        list: listPluginEngineSeparateProviders,
        models: readPluginEnginePoolModels,
        onChange: listener => onPluginEngineAccountsChanged((_id, change) => { if (!change) listener(); }),
      },
    });
    try {
      const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
      lease!.observeModels([{ id: 'extra' }]);
      lease!.release();
      const initial = list();
      expect(initial).toMatchObject([{ models: [{ id: 'extra' }] }]);
      expect(broadcast).toHaveBeenLastCalledWith(PLUGIN_ENGINES_PUSH.CHANGED, initial);
      broadcast.mockClear();
      notifyRemoteChanged.mockClear();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 60_001);
      expect(list()).toMatchObject([{ models: [] }]);
      remote = true;
      expect(list()).toMatchObject([{ models: [] }]);
      await warmPluginEnginePoolAccounts(PROVIDER);
      expect(broadcast).toHaveBeenCalledExactlyOnceWith(PLUGIN_ENGINES_PUSH.CHANGED, initial);
      expect(notifyRemoteChanged).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      dispose();
    }
  });

  it('rechecks a persisted catalog on restart and never reuses it under a different login', async () => {
    const { resetPluginHarnessModelCacheForTests } = await import('../../maker-host/pluginEngineModelCache.js');
    const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
    lease!.observeModels([{ id: 'extra', displayName: 'Extra', efforts: ['high'] }]);
    lease!.release();
    resetPluginEngineAccountsRuntimeForTests();
    resetPluginHarnessModelCacheForTests();
    expect(readPluginEnginePoolModels(PROVIDER)).toEqual([]);
    await warmPluginEnginePoolAccounts(PROVIDER);
    expect(readPluginEnginePoolModels(PROVIDER)).toEqual([{ id: 'extra', displayName: 'Extra', efforts: ['high'] }]);
    h.status.set(A, { state: 'signed-in', fingerprint: 'different' });
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: A });
    expect(readPluginEnginePoolModels(PROVIDER)).toEqual([]);
  });

  it.each([
    ['declares no models', undefined, []],
    ['declares a model without speeds', [{ id: 'extra', name: 'Extra', efforts: ['low', 'high'] }], [{ id: 'extra' }]],
  ])('lists engines from saved data without asking the plugin to recheck its accounts when it %s', async (_name, declared, models) => {
    const { registerPluginEnginesIpc, listPluginEngineViews } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const dispose = registerPluginEnginesIpc({
      handle: () => {}, assertTrusted: () => {}, broadcast: () => {}, notifyRemoteChanged: () => {},
      accountProviders: { list: listPluginEngineSeparateProviders, models: readPluginEnginePoolModels, onChange: () => () => {} },
    });
    if (declared) h.harnesses[0]!.models = declared;
    const checks = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
    try {
      const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
      lease!.observeModels([{ id: 'extra' }]);
      lease!.release();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
      checks.mockClear();
      expect(listPluginEngineViews({ cachedOnly: true })).toMatchObject([{ providerId: PROVIDER, models }]);
      expect(checks).not.toHaveBeenCalled();
      expect(listPluginEngineViews()).toMatchObject([{ providerId: PROVIDER, models }]);
      expect(checks).toHaveBeenCalled();
      await warmPluginEnginePoolAccounts(PROVIDER);
    } finally {
      vi.useRealTimers();
      dispose();
    }
  });

  it.each(['before', 'after'])('keeps a cold default lease report %s initial account confirmation', async order => {
    vi.useFakeTimers();
    try {
      let confirm!: (status: { state: 'signed-in'; identity: { email: string } }) => void;
      vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mockImplementationOnce(
        () => new Promise(resolve => { confirm = resolve; }),
      );
      const acquiring = acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: 'default' });
      await vi.advanceTimersByTimeAsync(2_100);
      const lease = await acquiring;
      const read = () => readPluginEnginePoolModels(PROVIDER).map(model => model.id);
      const report = () => lease!.observeModels([{ id: 'cold' }]);
      if (order === 'before') {
        lease!.observeModels([{ id: 'superseded' }]);
        report();
        expect(read()).toEqual([]);
      }
      confirm({ state: 'signed-in', identity: { email: 'first@example.com' } });
      await vi.advanceTimersByTimeAsync(0);
      if (order === 'after') report();
      expect(read()).toEqual(['cold']);
      lease!.observeModels([]);
      expect(read()).toEqual([]);
      const refresh = () => runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: 'default' });
      await refresh();
      h.status.set('default', { state: 'signed-in', identity: { email: 'first@example.com' } });
      await refresh();
      report();
      expect(read()).toEqual([]);
      lease!.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['signed-out', 'verification'])('discards an unconfirmed catalog on %s before the next login', async boundary => {
    h.status.delete('default');
    const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: 'default' });
    const refresh = () => runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: 'default' });
    lease!.observeModels([{ id: 'unconfirmed' }]);
    h.status.set('default', boundary === 'signed-out' ? { state: 'signed-out' }
      : { state: 'signed-in', verification: { url: 'https://example.com/check' } });
    await refresh();
    h.status.set('default', { state: 'signed-in' });
    await refresh();
    expect(readPluginEnginePoolModels(PROVIDER)).toEqual([]);
    lease!.observeModels([{ id: 'late' }]);
    expect(readPluginEnginePoolModels(PROVIDER)).toEqual([]);
    lease!.release();
  });

  it('retains the old single-profile catalog until the first replacement, including an empty report', async () => {
    const { rememberPluginHarnessModels } = await import('../../maker-host/pluginEngineModelCache.js');
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, accounts: [pool.accounts[0]!] }));
    h.status.set('default', { state: 'signed-in' });
    rememberPluginHarnessModels(ENGINE, [{ id: 'old' }]);
    const read = () => readPluginEnginePoolModels(PROVIDER).map(model => model.id);
    expect(read()).toEqual(['old']);
    const lease = await acquirePluginEngineAccount(PROVIDER, undefined, []);
    expect(read()).toEqual(['old']);
    lease!.observeModels([{ id: 'new' }]);
    expect(read()).toEqual(['new']);
    lease!.observeModels([]);
    expect(read()).toEqual([]);
    lease!.release();
    lease!.observeModels([{ id: 'late' }]);
    expect(read()).toEqual([]);
  });

  it.each([[A, B], [B, A]])('keeps the task and settings catalog independent of the last ACP account (%s then %s)', async (first, second) => {
    const { registerPluginEnginesIpc, listPluginEngineViews } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { admitDispatchedPluginEngineTarget } = await import('../../maker-ipc/pluginEngineSessionAdmission.js');
    const { PLUGIN_ENGINES_INVOKE } = await import('../../../shared/pluginEngines.js');
    const handlers = new Map<string, (event: unknown, input?: unknown) => unknown>();
    const disabled = new Set<string>();
    const dispose = registerPluginEnginesIpc({
      handle: (channel, listener) => { handlers.set(channel, listener as (event: unknown, input?: unknown) => unknown); },
      assertTrusted: () => {},
      broadcast: () => {},
      settings: {
        read: key => key === ENGINE ? { disabledModels: [...disabled] } : {},
        update: async (_key, patch) => { for (const id of patch.models?.ids ?? []) disabled.add(id); },
        onChange: () => () => {},
      },
      accountProviders: {
        list: listPluginEngineSeparateProviders,
        models: readPluginEnginePoolModels,
        onChange: listener => onPluginEngineAccountsChanged((_id, change) => { if (!change) listener(); }),
      },
    });
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
    const update = new Map<string, (ids: string[]) => void>();
    const agent = withPluginEngineAccounts(new AcpAgent({
      auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
      runtimeConfig: {}, binaryPath: '', logger,
      clientInfo: { name: 'cindy', version: 'test' },
      endpoints: { connect: async (_key, options) => {
        const account = path.basename(options!.accountDir!);
        const sessionId = `native-${account}`;
        const config = (ids: string[]) => ids.length ? [{
          id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: ids[0],
          options: ids.map(value => ({ value, name: value === 'extra' ? 'Extra model' : 'Shared' })),
        }] : [];
        const configOptions = config(h.status.get(account)!.models!);
        const lines = new Set<(line: string) => void>();
        const emit = (event: object) => lines.forEach(listener => listener(JSON.stringify({ jsonrpc: '2.0', ...event })));
        update.set(account, ids => emit({ method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'config_option_update', configOptions: config(ids) },
        } }));
        return {
          onLine(listener) { lines.add(listener); return () => lines.delete(listener); },
          onClose: () => () => {},
          close: async () => {},
          write(line) {
            const { id, method } = JSON.parse(line);
            if (id === undefined) return;
            const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} } : { sessionId, configOptions };
            queueMicrotask(() => emit({ id, result }));
          },
        };
      } },
    }));
    const handles: AgentSessionHandle[] = [];
    try {
      h.status.get(A)!.models = ['shared', 'extra'];
      h.status.get(B)!.models = ['shared'];
      for (const id of [first, second]) {
        await writePluginEngineBindings(ENGINE, [`task:${id}`], id, PROVIDER);
        handles.push(await agent.startSession({ providerId: PROVIDER, sessionId: id, workingDir: h.root, model: 'shared' }));
      }
      const list = () => handlers.get(PLUGIN_ENGINES_INVOKE.LIST)!({}) as ReturnType<typeof listPluginEngineViews>;
      expect(list()[0]!.models).toEqual([{ id: 'shared', displayName: 'Shared' }, { id: 'extra', displayName: 'Extra model' }]);
      const target = { providerId: PROVIDER, model: 'extra' };
      expect(admitDispatchedPluginEngineTarget(target, listPluginEngineViews()).model).toBe('extra');
      const lease = await acquirePluginEngineAccount(PROVIDER, 'extra', []);
      expect(lease?.accountId).toBe(A);
      lease?.release();
      update.get(A)!(['shared']);
      expect(list()[0]!.models.map(model => model.id)).toEqual(['shared']);
      update.get(A)!(['shared', 'extra']);
      await handlers.get(PLUGIN_ENGINES_INVOKE.SET_PREFS)!({}, { key: ENGINE, models: { ids: ['extra'], disabled: true } });
      expect(list()[0]!.disabledModels?.map(model => model.id)).toEqual(['extra']);
      expect(() => admitDispatchedPluginEngineTarget(target, listPluginEngineViews())).toThrow();
      await runPluginEngineAccountCommand({ action: 'place', providerId: PROVIDER, accountId: A, target: null });
      expect(list().map(view => view.models.map(model => model.id))).toEqual([['shared'], ['shared', 'extra']]);
      expect(list()[0]!.disabledModels).toBeUndefined();
    } finally {
      await Promise.all(handles.map(handle => handle.close()));
      dispose();
    }
  });

  it('admits published models without waiting for a stalled account refresh but waits for extra models', async () => {
    const { registerPluginEnginesIpc, refreshPluginEngineModelsForAdmission, listPluginEngineViewsForAdmission } =
      await import('../../maker-ipc/pluginEnginesIpc.js');
    const { admitLocalPluginEngineSwitchTarget } = await import('../../maker-ipc/pluginEngineLocalAdmission.js');
    const { readPluginHarnessAccountStatus } = await import('../../cindy-brain/pluginHarnesses.js');
    h.harnesses = [{ ...h.harnesses[0]!, models: [{ id: 'fixed', name: 'Fixed', efforts: ['low'] }] }];
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['fixed', 'extra'] });
    const dispose = registerPluginEnginesIpc({
      handle: () => {},
      assertTrusted: () => {},
      broadcast: () => {},
      accountProviders: {
        list: listPluginEngineSeparateProviders,
        models: readPluginEnginePoolModels,
        onChange: () => () => {},
      },
    });
    const deferred = Promise.withResolvers<Awaited<ReturnType<typeof readPluginHarnessAccountStatus>>>();
    try {
      const lease = await acquirePluginEngineAccount(PROVIDER, 'fixed', [], { routedAccountId: A });
      lease!.observeModels([{ id: 'fixed' }, { id: 'extra', efforts: ['high'] }]);
      lease!.release();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 60_001);
      vi.mocked(readPluginHarnessAccountStatus).mockClear().mockImplementationOnce(() => deferred.promise);
      const opening = refreshPluginEngineModelsForAdmission(PROVIDER, 'fixed');
      const fallback = refreshPluginEngineModelsForAdmission(PROVIDER);
      const readsBeforeListing = vi.mocked(readPluginHarnessAccountStatus).mock.calls.length;
      const fixed = admitLocalPluginEngineSwitchTarget({ providerId: PROVIDER, model: 'fixed', effort: 'low' });
      const catalog = listPluginEngineViewsForAdmission();
      const extra = admitLocalPluginEngineSwitchTarget({ providerId: PROVIDER, model: 'extra', effort: 'high' });
      const nextTurn = new Promise<void>(resolve => setImmediate(resolve));
      const beforeRefresh = await Promise.all([
        Promise.race([fixed, nextTurn]), Promise.race([catalog, nextTurn]), Promise.race([extra, nextTurn]),
      ]);
      deferred.resolve(h.status.get(A)!);
      await Promise.all([opening, fallback, fixed, catalog, extra]);
      expect(opening).toBeUndefined();
      expect(fallback).toBeUndefined();
      expect(readsBeforeListing).toBe(0);
      expect(beforeRefresh).toMatchObject([{ model: 'fixed', effort: 'low' }, [{ models: [{ id: 'fixed' }] }], undefined]);
      expect(readPluginHarnessAccountStatus).toHaveBeenCalledTimes(1);
      await expect(extra).resolves.toMatchObject({ model: 'extra', effort: 'high' });
    } finally {
      deferred.resolve(h.status.get(A)!);
      vi.useRealTimers();
      dispose();
    }
  });

  it('validates expired dynamic task models by route while rejecting unavailable models', async () => {
    let selected: unknown;
    let confirm: (id: string) => void;
    vi.doMock('../../maker-host/createDesktopProviderService.js', () => ({
      getDesktopProviderService: () => ({ listProviders: async () => [] }),
    }));
    vi.doMock('../../maker-host/index.js', () => ({ getMakerIfReady: () => null }));
    vi.doMock('../../maker-host/model-visibility-mirror.js', () => ({ waitForModelVisibilityMirror: async () => {} }));
    vi.doMock('../../maker-host/newMakerDefaultsCache.js', () => ({
      getSelectedAppDefaultRoute: () => selected,
      getSelectedAppDefaultOverlay: () => ({ modelGroupId: null, pluginModel: null }),
      subscribeNewMakerDefaults: (listener: typeof confirm) => { confirm = listener; return () => {}; },
    }));
    vi.doMock('../../model-groups/aiDiscovery.js', () => ({ buildAiModelGroupDiscovery: () => ({ customRoutes: [] }) }));
    vi.doMock('../../model-groups/store.js', () => ({ readModelGroupsConfig: () => ({ routes: [] }) }));
    const { listPluginEngineViews, registerPluginEnginesIpc } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const {
      resolveAvailableTaskModels, validateTaskModel, inspectAppDefaultModel, inspectTeammateModelChoices,
      resolveTeammateModelSelections, changeAppDefaultModel, configureAppDefaultModelSelection,
    } = await import('../../maker-ipc/appDefaultModelControl.js');
    configureAppDefaultModelSelection(({ route, requestId }) => { selected = route; confirm(requestId); });
    const { readPluginHarnessAccountStatus } = await import('../../cindy-brain/pluginHarnesses.js');
    h.harnesses = [{ ...h.harnesses[0]!, models: [{ id: 'fixed', name: 'Fixed', efforts: ['low'] }] }];
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['fixed', 'extra'] });
    const dispose = registerPluginEnginesIpc({
      handle: () => {},
      assertTrusted: () => {},
      broadcast: () => {},
      accountProviders: {
        list: listPluginEngineSeparateProviders,
        models: readPluginEnginePoolModels,
        onChange: () => () => {},
      },
    });
    const fixedRoute = { harness: 'acp' as const, providerId: PROVIDER, model: 'fixed', effort: 'low', fastMode: false as const };
    const extraRoute = { harness: 'acp' as const, providerId: PROVIDER, model: 'extra', effort: 'high', fastMode: false as const };
    const missingRoute = { harness: 'acp' as const, providerId: PROVIDER, model: 'missing', effort: 'high', fastMode: false as const };
    const badEffortRoute = { harness: 'acp' as const, providerId: PROVIDER, model: 'fixed', effort: 'high', fastMode: false as const };
    const refresh = Promise.withResolvers<Awaited<ReturnType<typeof readPluginHarnessAccountStatus>>>();
    try {
      const lease = await acquirePluginEngineAccount(PROVIDER, 'fixed', [], { routedAccountId: A });
      lease!.observeModels([{ id: 'fixed', efforts: ['low'] }, { id: 'extra', efforts: ['high'] }]);
      lease!.release();
      expect(listPluginEngineViews()[0]!.models.map(model => model.id)).toEqual(['fixed', 'extra']);
      expect(await validateTaskModel(extraRoute)).toBe(true);
      expect(await validateTaskModel(missingRoute)).toBe(false);

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 60_001);
      vi.mocked(readPluginHarnessAccountStatus).mockClear().mockImplementationOnce(() => refresh.promise);
      const batch = resolveAvailableTaskModels([fixedRoute, extraRoute, missingRoute, badEffortRoute]);
      const extraCheck = validateTaskModel(extraRoute);
      const fixedCheck = validateTaskModel(fixedRoute);
      const nextTurn = new Promise<void>(resolve => setImmediate(resolve));
      const beforeRefresh = await Promise.all([
        Promise.race([fixedCheck, nextTurn]),
        Promise.race([extraCheck, nextTurn]),
      ]);
      refresh.resolve(h.status.get(A)!);
      expect(beforeRefresh).toEqual([true, undefined]);
      expect(await batch).toEqual([fixedRoute, extraRoute, null, null]);
      expect(await extraCheck).toBe(true);
      expect(readPluginHarnessAccountStatus).toHaveBeenCalledTimes(1);

      const id = (await inspectAppDefaultModel()).available.find(item => item.route.model === 'extra')!.id;
      const teammate = () => resolveTeammateModelSelections([{ id, effort: 'high' }], { assertOwner: () => {} });
      const expire = () => vi.setSystemTime(Date.now() + 60_001);
      for (const inspect of [inspectAppDefaultModel, inspectTeammateModelChoices]) {
        expire();
        expect.soft((await inspect()).available.map(item => item.id)).toContain(id);
      }
      expire();
      expect.soft(await teammate()).toMatchObject({ ok: true, routes: [extraRoute] });
      expire();
      await expect.soft(changeAppDefaultModel(id, 'high')).resolves.toMatchObject({ current: extraRoute });
      await expect(changeAppDefaultModel(id, 'low')).rejects.toThrow('该模型或思考档不可用');

      h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['fixed'] });
      vi.setSystemTime(Date.now() + 60_001);
      expect(await validateTaskModel(extraRoute)).toBe(false);
      expect(await teammate()).toMatchObject({ ok: false, reason: 'unavailable' });
      await expect(changeAppDefaultModel(id, 'high')).rejects.toThrow('该模型或思考档不可用');
    } finally {
      configureAppDefaultModelSelection(null);
      refresh.resolve(h.status.get(A)!);
      vi.useRealTimers();
      vi.doUnmock('../../maker-host/createDesktopProviderService.js');
      vi.doUnmock('../../maker-host/index.js');
      vi.doUnmock('../../maker-host/model-visibility-mirror.js');
      vi.doUnmock('../../maker-host/newMakerDefaultsCache.js');
      vi.doUnmock('../../model-groups/aiDiscovery.js');
      vi.doUnmock('../../model-groups/store.js');
      dispose();
    }
  });

  it('refreshes expired shared model ranges on read and save without extending the selection', async () => {
    const { registerPluginEnginesIpc, readPluginEngineModelCatalog } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { executeProviderShareModelAccessCommand } = await import('../../device-link/providerShareModelAccessCore.js');
    h.harnesses = [{ ...h.harnesses[0]!, models: [{ id: 'fixed', name: 'Fixed', efforts: ['low'] }] }];
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['fixed', 'extra'] });
    h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' }, models: ['fixed'] });
    const dispose = registerPluginEnginesIpc({
      handle: () => {}, assertTrusted: () => {}, broadcast: () => {},
      accountProviders: { list: listPluginEngineSeparateProviders, models: readPluginEnginePoolModels, onChange: () => () => {} },
    });
    const save = vi.fn(async () => {});
    let current = true;
    const run = (write = false) => executeProviderShareModelAccessCommand(
      write ? { action: 'set-model-access', providerId: PROVIDER, models: ['fixed'] }
        : { action: 'get-model-access', providerId: PROVIDER },
      {
        captureOwner: () => () => {},
        pluginEngine: readPluginEngineModelCatalog,
        shareLabel: () => undefined, listProviders: async () => [],
        read: () => ({ models: ['fixed'], providerModels: ['fixed'], memberBudget: null, memberTokenLimit: null }),
        readInheritedReserve: () => 0,
        save, afterSaved: async () => {},
      },
      () => { if (!current) throw new Error('scope changed'); },
    );
    try {
      const lease = await acquirePluginEngineAccount(PROVIDER, 'fixed', [], { routedAccountId: A });
      lease!.observeModels([{ id: 'fixed' }, { id: 'extra', efforts: ['high'] }]);
      lease!.release();
      vi.useFakeTimers({ toFake: ['Date'] });
      for (const write of [false, true]) {
        vi.setSystemTime(Date.now() + 60_001);
        const view = await run(write);
        expect(view.availableModels.map(model => model.id)).toEqual(['fixed', 'extra']);
        expect(view.models).toEqual(['fixed']);
      }
      expect(save).toHaveBeenCalledWith(PROVIDER, ['fixed'], undefined, expect.any(Function), undefined, expect.any(Function));
      h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['fixed'] });
      vi.setSystemTime(Date.now() + 60_001);
      expect((await run()).availableModels.map(model => model.id)).toEqual(['fixed']);
      const pending = run(true);
      current = false;
      await expect(pending).rejects.toThrow('scope changed');
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      dispose();
    }
  });

  it('refreshes expired dynamic plugin models for custom routes without blocking static models', async () => {
    vi.doMock('../../serverApiClient.desktop.js', () => ({ ServerApiError: class ServerApiError extends Error {} }));
    vi.doMock('../../cindy-brain/customMediaConnection.js', () => ({ mediaGuideModel: () => null }));
    vi.doMock('../../model-access/mediaModels.js', () => ({
      getMediaGuide: async () => null,
      fetchMediaInvocationGuide: async () => { throw new Error('unused'); },
      localMediaGuides: { revision: () => null, save: () => { throw new Error('unused'); }, clear: () => {} },
      MediaGuideCompatibilityError: class extends Error {},
      resetExecutableMediaModelCache: () => {},
      supportsMediaCapability: () => false,
    }));
    vi.doMock('../../cindy-media/providerMediaRuntime.js', () => ({
      providerMediaGuideOfficialOnly: () => false,
      providerMediaGuideScope: () => null,
      providerMediaGuideTarget: (target: unknown) => target,
    }));
    vi.doMock('../../app-settings/preferences.js', () => ({ manageAppPreferences: async () => ({}) }));
    vi.doMock('../../app-settings/connections.js', () => ({ manageProviderConnection: async () => ({}) }));
    const { registerPluginEnginesIpc, listPluginEngineViews, listPluginEngineViewsForAdmission } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { readPluginHarnessAccountStatus } = await import('../../cindy-brain/pluginHarnesses.js');
    const { configureModelSettingsActions, manageAppModels } = await import('../../app-settings/models.js');
    const { writeModelGroupsConfig, readModelGroupsConfig } = await import('../../model-groups/store.js');
    const prevModels = h.harnesses[0]!.models;
    const prevSettings = { ...h.harnesses[0]! };
    h.harnesses = [{ ...h.harnesses[0]!, models: [{ id: 'fixed', name: 'Fixed' }] }];
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['fixed', 'extra'] });
    const pluginEngines = vi.fn((selection?: 'all' | readonly { providerId: string | null; model: string; requireEfforts?: boolean }[]) =>
      selection === 'all'
        ? listPluginEngineViewsForAdmission({ selection: 'all' })
        : selection
          ? listPluginEngineViewsForAdmission({ selection })
          : listPluginEngineViews());
    const sources = { refresh: async () => {}, pluginEngines };
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }),
      list: async () => ({ providers: [] }),
      broadcastChanged: () => {},
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
    const dispose = registerPluginEnginesIpc({
      handle: () => {},
      assertTrusted: () => {},
      broadcast: () => {},
      accountProviders: {
        list: listPluginEngineSeparateProviders,
        models: readPluginEnginePoolModels,
        onChange: () => () => {},
      },
    });
    const callRoutes = (change: Record<string, unknown>) =>
      manageAppModels(
        { operation: 'customRoutes', change } as Parameters<typeof manageAppModels>[0],
        async () => {},
        undefined,
        undefined,
        sources as Parameters<typeof manageAppModels>[4],
      ) as Promise<Record<string, any>>;
    const refresh = Promise.withResolvers<Awaited<ReturnType<typeof readPluginHarnessAccountStatus>>>();
    try {
      writeModelGroupsConfig({ routes: [] });
      const lease = await acquirePluginEngineAccount(PROVIDER, 'fixed', [], { routedAccountId: A });
      lease!.observeModels([{ id: 'fixed' }, { id: 'extra', efforts: ['high'] }]);
      lease!.release();
      expect(listPluginEngineViews()[0]!.models.map(model => model.id)).toEqual(['fixed', 'extra']);

      const createdFresh = await callRoutes({
        action: 'create',
        name: 'Extra fresh',
        candidates: [{ agent: 'acp', providerId: PROVIDER, model: 'extra' }],
      });
      expect(createdFresh).toMatchObject({ created: true, route: { available: true } });
      const extraRouteId = createdFresh.route.id as string;

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 60_001);
      vi.mocked(readPluginHarnessAccountStatus).mockClear().mockImplementationOnce(() => refresh.promise);
      const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

      const createFixedPromise = callRoutes({
        action: 'create',
        name: 'Fixed expired',
        candidates: [{ agent: 'acp', providerId: PROVIDER, model: 'fixed' }],
      });
      const createExtraPromise = callRoutes({
        action: 'create',
        name: 'Extra expired',
        candidates: [{ agent: 'acp', providerId: PROVIDER, model: 'extra' }],
      });
      const listPromise = callRoutes({ action: 'list' });
      const getPromise = callRoutes({ action: 'get', routeId: extraRouteId });
      const updateMetaPromise = callRoutes({ action: 'update', routeId: extraRouteId, name: 'Extra renamed' });

      const beforeRefresh = await Promise.all([
        Promise.race([createFixedPromise, nextTurn()]),
        Promise.race([createExtraPromise, nextTurn()]),
        Promise.race([listPromise, nextTurn()]),
        Promise.race([getPromise, nextTurn()]),
        Promise.race([updateMetaPromise, nextTurn()]),
      ]);
      refresh.resolve(h.status.get(A)!);

      expect(beforeRefresh[0]).toMatchObject({ created: true, route: { available: true } });
      expect(beforeRefresh.slice(1)).toEqual([undefined, undefined, undefined, undefined]);
      expect(await createExtraPromise).toMatchObject({ created: true, route: { available: true } });
      expect((await listPromise).routes.find((r: { id: string }) => r.id === extraRouteId)).toMatchObject({ available: true });
      expect((await getPromise).route.candidates[0]).not.toHaveProperty('available', false);
      expect((await updateMetaPromise).route).toMatchObject({ id: extraRouteId, name: 'Extra renamed', available: true });
      expect(readPluginHarnessAccountStatus).toHaveBeenCalledTimes(1);

      const callsBeforeDelete = pluginEngines.mock.calls.length;
      expect(await callRoutes({ action: 'delete', routeId: extraRouteId })).toMatchObject({ deleted: true });
      expect(pluginEngines.mock.calls.length).toBe(callsBeforeDelete);

      const savedExtra = readModelGroupsConfig().routes.find(r => r.name === 'Extra expired')!;
      h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['fixed'] });
      vi.setSystemTime(Date.now() + 60_001);
      expect(await callRoutes({
        action: 'create',
        name: 'Extra withdrawn',
        candidates: [{ agent: 'acp', providerId: PROVIDER, model: 'extra' }],
      })).toMatchObject({ ok: false, errorCode: 'MODEL_NOT_AVAILABLE' });
      expect((await callRoutes({ action: 'list' })).routes.find((r: { id: string }) => r.id === savedExtra.id)).toMatchObject({ available: false });
      expect((await callRoutes({ action: 'get', routeId: savedExtra.id })).route.candidates[0]).toMatchObject({ available: false });

      writeModelGroupsConfig({ routes: [] });
      h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['fixed', 'extra'] });
      vi.setSystemTime(Date.now() + 60_001);
      const emptyRefresh = Promise.withResolvers<Awaited<ReturnType<typeof readPluginHarnessAccountStatus>>>();
      vi.mocked(readPluginHarnessAccountStatus).mockClear().mockImplementationOnce(() => emptyRefresh.promise);
      const emptyList = await Promise.race([callRoutes({ action: 'list' }), nextTurn()]);
      emptyRefresh.resolve(h.status.get(A)!);
      expect(emptyList).toMatchObject({ scope: 'local', routes: [] });
    } finally {
      refresh.resolve(h.status.get(A)!);
      writeModelGroupsConfig({ routes: [] });
      h.harnesses = [{ ...prevSettings, ...(prevModels !== undefined ? { models: prevModels } : {}) }];
      vi.useRealTimers();
      vi.doUnmock('../../serverApiClient.desktop.js');
      vi.doUnmock('../../cindy-brain/customMediaConnection.js');
      vi.doUnmock('../../model-access/mediaModels.js');
      vi.doUnmock('../../cindy-media/providerMediaRuntime.js');
      vi.doUnmock('../../app-settings/preferences.js');
      vi.doUnmock('../../app-settings/connections.js');
      dispose();
    }
  });

  it('includes per-account discovered models missing from the published plugin catalog', async () => {
    const {
      listPluginEngineViews,
      pluginEngineDescriptors,
      pluginEngineModelsOf,
      registerPluginEnginesIpc,
    } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { PLUGIN_ENGINES_INVOKE } = await import('../../../shared/pluginEngines.js');
    h.harnesses = [{
      ...h.harnesses[0]!,
      models: [
        { id: 'gemini-helium', name: 'Gemini Helium', efforts: ['high'], defaultEffort: 'high' },
        { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['high'], defaultEffort: 'high' },
      ],
    }];
    h.status.set(A, {
      state: 'signed-in', identity: { email: 'a@example.com' },
      models: ['gemini-helium', 'gemini-4-hydrogen', 'claude-sonnet-5-5', 'gpt-oss-120b-medium'],
    });
    h.status.set(B, {
      state: 'signed-in', identity: { email: 'b@example.com' },
      models: ['gemini-helium', 'gemini-4-hydrogen'],
    });
    let remote = false;
    let list!: () => ReturnType<typeof import('../../maker-ipc/pluginEnginesIpc.js').listPluginEngineViews>;
    const dispose = registerPluginEnginesIpc({
      handle: (channel, listener) => {
        if (channel === PLUGIN_ENGINES_INVOKE.LIST) list = listener as never;
      },
      assertTrusted: () => {},
      isDeviceLinkInvoke: () => remote,
      broadcast: () => {},
      accountProviders: {
        list: listPluginEngineSeparateProviders,
        models: readPluginEnginePoolModels,
        onChange: listener => onPluginEngineAccountsChanged((_id, change) => { if (!change) listener(); }),
      },
    });
    try {
      const ultra = await acquirePluginEngineAccount(PROVIDER, 'claude-sonnet-5-5', [], { routedAccountId: A });
      ultra!.observeModels([
        { id: 'gemini-helium', displayName: 'Gemini Helium', efforts: ['high'], defaultEffort: 'high' },
        { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', efforts: ['high'], defaultEffort: 'high' },
        { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', efforts: ['high'], defaultEffort: 'high' },
        { id: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)' },
      ]);
      ultra!.release();
      const starter = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-hydrogen', [], { routedAccountId: B });
      starter!.observeModels([
        { id: 'gemini-helium', displayName: 'Gemini Helium', efforts: ['high'], defaultEffort: 'high' },
        { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', efforts: ['high'], defaultEffort: 'high' },
      ]);
      starter!.release();
      expect(list()[0]!.models).toEqual([
        { id: 'gemini-helium', displayName: 'Gemini Helium', efforts: ['high'], defaultEffort: 'high' },
        { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', efforts: ['high'], defaultEffort: 'high' },
        { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', efforts: ['high'], defaultEffort: 'high' },
        { id: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)' },
      ]);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const expectedIds = ['gemini-helium', 'gemini-4-hydrogen', 'claude-sonnet-5-5', 'gpt-oss-120b-medium'];
        vi.setSystemTime(Date.now() + 60_001);
        await vi.waitFor(() => expect(list()[0]!.models.map((model) => model.id)).toEqual(expectedIds));
        remote = true;
        vi.setSystemTime(Date.now() + 60_001);
        await vi.waitFor(() => expect(list()[0]!.models.map((model) => model.id)).toEqual(expectedIds));
        vi.setSystemTime(Date.now() + 60_001);
        await vi.waitFor(() => expect(listPluginEngineViews()[0]!.models.map((model) => model.id)).toEqual(expectedIds));
        vi.setSystemTime(Date.now() + 60_001);
        await vi.waitFor(() => expect(
          pluginEngineModelsOf(h.harnesses[0]! as unknown as Parameters<typeof pluginEngineModelsOf>[0]).map((model) => model.id),
        ).toEqual(expectedIds));
        vi.setSystemTime(Date.now() + 60_001);
        await vi.waitFor(() => expect(pluginEngineDescriptors()[0]!.models.map((model) => model.id)).toEqual([
          'default',
          ...expectedIds,
        ]));
      } finally {
        vi.useRealTimers();
      }
    } finally {
      dispose();
    }
  });

  it('refreshes account models in SET_PREFS only when disabling or setting effort on models needing dynamic metadata', async () => {
    const { listPluginEngineViews, registerPluginEnginesIpc } = await import('../../maker-ipc/pluginEnginesIpc.js');
    const { readPluginHarnessAccountStatus } = await import('../../cindy-brain/pluginHarnesses.js');
    const { PLUGIN_ENGINES_INVOKE } = await import('../../../shared/pluginEngines.js');
    h.harnesses = [{
      ...h.harnesses[0]!,
      models: [
        { id: 'fixed', name: 'Fixed', efforts: ['low'], defaultEffort: 'low' },
        { id: 'published-no-efforts', name: 'Published No Efforts' },
      ],
    }];
    h.status.set(A, {
      state: 'signed-in', identity: { email: 'a@example.com' },
      models: ['fixed', 'published-no-efforts', 'extra'],
    });
    let prefs: {
      name?: string;
      hidden?: true;
      suspended?: true;
      disabledModels?: string[];
      modelEfforts?: Record<string, string>;
    } = {};
    const statusCallsBeforeUpdate: number[] = [];
    const update = vi.fn(async (_key: string, patch: {
      name?: string | null;
      hidden?: boolean;
      suspended?: boolean;
      models?: { ids: string[]; disabled: boolean };
      modelEffort?: { id: string; effort: string | null };
    }) => {
      statusCallsBeforeUpdate.push(vi.mocked(readPluginHarnessAccountStatus).mock.calls.length);
      if (patch.name !== undefined) prefs = { ...prefs, name: patch.name ?? undefined };
      if (patch.hidden !== undefined) prefs = { ...prefs, hidden: patch.hidden ? true : undefined };
      if (patch.suspended !== undefined) prefs = { ...prefs, suspended: patch.suspended ? true : undefined };
      if (patch.models) {
        const disabled = new Set(prefs.disabledModels ?? []);
        for (const id of patch.models.ids) {
          if (patch.models.disabled) disabled.add(id);
          else disabled.delete(id);
        }
        prefs = { ...prefs, disabledModels: disabled.size ? [...disabled] : undefined };
      }
      if (patch.modelEffort) {
        const efforts = { ...(prefs.modelEfforts ?? {}) };
        if (patch.modelEffort.effort) efforts[patch.modelEffort.id] = patch.modelEffort.effort;
        else delete efforts[patch.modelEffort.id];
        prefs = { ...prefs, modelEfforts: Object.keys(efforts).length ? efforts : undefined };
      }
    });
    let set!: (patch: object) => Promise<unknown>;
    const dispose = registerPluginEnginesIpc({
      handle: (channel, listener) => {
        if (channel === PLUGIN_ENGINES_INVOKE.SET_PREFS) set = patch => Promise.resolve(listener({} as never, { key: ENGINE, ...patch }));
      },
      assertTrusted: () => {},
      isCurrentOwner: stamp => stamp.dataOwnerId === 'owner-a' && stamp.ownerGeneration === 1,
      broadcast: () => {},
      settings: { read: () => prefs as never, update: update as never, onChange: () => () => {} },
      accountProviders: {
        list: listPluginEngineSeparateProviders,
        models: readPluginEnginePoolModels,
        onChange: listener => onPluginEngineAccountsChanged((_id, change) => { if (!change) listener(); }),
      },
    });
    try {
      const lease = await acquirePluginEngineAccount(PROVIDER, 'extra', [], { routedAccountId: A });
      lease!.observeModels([
        { id: 'fixed', displayName: 'Fixed', efforts: ['low'], defaultEffort: 'low' },
        { id: 'published-no-efforts', displayName: 'Published No Efforts', efforts: ['high'], defaultEffort: 'high' },
        { id: 'extra', displayName: 'Extra', efforts: ['high'], defaultEffort: 'high' },
      ]);
      lease!.release();
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const ownerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
        const nonBlockingPatches: object[] = [
          { name: 'Renamed' },
          { hidden: true },
          { suspended: true },
          { suspended: false },
          { modelEffort: { id: 'extra', effort: null }, ownerStamp },
          { models: { ids: ['extra'], disabled: false } },
          { models: { ids: ['fixed'], disabled: true } },
          { models: { ids: ['fixed'], disabled: false } },
          { modelEffort: { id: 'fixed', effort: 'low' }, ownerStamp },
        ];
        for (const patch of nonBlockingPatches) {
          vi.setSystemTime(Date.now() + 60_001);
          vi.mocked(readPluginHarnessAccountStatus).mockClear();
          statusCallsBeforeUpdate.length = 0;
          const deferred = Promise.withResolvers<Awaited<ReturnType<typeof readPluginHarnessAccountStatus>>>();
          vi.mocked(readPluginHarnessAccountStatus).mockImplementationOnce(() => deferred.promise);
          let settled = false;
          const saving = set(patch).then(() => { settled = true; });
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
          expect(settled, JSON.stringify(patch)).toBe(true);
          expect(statusCallsBeforeUpdate, JSON.stringify(patch)).toEqual([0]);
          deferred.resolve(h.status.get(A)!);
          await saving;
          await vi.waitFor(() => expect(listPluginEngineViews()[0]!.models.map((model) => model.id)).toContain('extra'));
        }

        vi.setSystemTime(Date.now() + 60_001);
        vi.mocked(readPluginHarnessAccountStatus).mockClear();
        statusCallsBeforeUpdate.length = 0;
        await expect(set({
          models: { ids: ['fixed'], disabled: true },
          modelEffort: { id: 'extra', effort: 'high' },
          ownerStamp,
        })).resolves.toMatchObject({
          disabledModels: [{ id: 'fixed' }],
          models: [
            { id: 'published-no-efforts', efforts: ['high'], defaultEffort: 'high' },
            { id: 'extra', efforts: ['high'], defaultEffort: 'high', declaredDefaultEffort: 'high' },
          ],
        });
        expect(statusCallsBeforeUpdate).toEqual([1]);

        vi.setSystemTime(Date.now() + 60_001);
        vi.mocked(readPluginHarnessAccountStatus).mockClear();
        statusCallsBeforeUpdate.length = 0;
        await expect(set({
          models: { ids: ['fixed'], disabled: true },
          modelEffort: { id: 'published-no-efforts', effort: 'high' },
          ownerStamp,
        })).resolves.toMatchObject({
          disabledModels: [{ id: 'fixed' }],
          models: [
            { id: 'published-no-efforts', efforts: ['high'], defaultEffort: 'high', declaredDefaultEffort: 'high' },
            { id: 'extra', efforts: ['high'], defaultEffort: 'high', declaredDefaultEffort: 'high' },
          ],
        });
        expect(statusCallsBeforeUpdate).toEqual([1]);

        vi.setSystemTime(Date.now() + 60_001);
        vi.mocked(readPluginHarnessAccountStatus).mockClear();
        statusCallsBeforeUpdate.length = 0;
        await expect(set({
          models: { ids: ['extra'], disabled: true },
          modelEffort: { id: 'fixed', effort: 'low' },
          ownerStamp,
        })).resolves.toMatchObject({
          disabledModels: [{ id: 'fixed' }, { id: 'extra' }],
        });
        expect(statusCallsBeforeUpdate).toEqual([1]);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      dispose();
    }
  });

  it('removes stale, withdrawn, paused and disconnected model sources and ignores late reports from a previous login', async () => {
    const read = () => readPluginEnginePoolModels(PROVIDER).map(model => model.id);
    const refresh = () => runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: A });
    const lease = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
    const report = () => lease!.observeModels([{ id: 'shared' }, { id: 'extra' }]);
    try {
      report();
      expect(read()).toEqual(['shared', 'extra']);
      lease!.observeModels([]);
      expect(read()).toEqual([]);
      report();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 60_001);
      h.status.set(A, { ...h.status.get(A)!, models: [] });
      expect(read()).toEqual([]);
      await refresh();
      expect(read()).toEqual([]);
      h.status.set(A, { ...h.status.get(A)!, models: ['extra'] });
      await refresh();
      expect(read()).toEqual(['extra']);
      await runPluginEngineAccountCommand({ action: 'configure', providerId: PROVIDER, accountId: A, paused: true });
      expect(read()).toEqual([]);
      await runPluginEngineAccountCommand({ action: 'configure', providerId: PROVIDER, accountId: A, paused: false });
      expect(read()).toEqual(['extra']);
      h.status.set(A, { state: 'signed-out' });
      await refresh();
      h.status.set(A, { state: 'signed-in', identity: { email: 'other@example.com' } });
      await refresh();
      report();
      expect(read()).toEqual([]);
    } finally {
      vi.useRealTimers();
      lease?.release();
    }
    const other = await acquirePluginEngineAccount(PROVIDER, undefined, [], { routedAccountId: A });
    other!.observeModels([{ id: 'replacement' }]);
    other!.release();
    expect(read()).toEqual(['replacement']);
    await runPluginEngineAccountCommand({ action: 'remove', providerId: PROVIDER, accountId: A });
    expect(read()).toEqual([]);
  });

  describe('Antigravity CLI account changes', () => {
    const engine = '_root__cindy-antigravity-acp:agy';
    const providerId = `acp-plugin:${engine}`;
    const methodId = 'oauth-personal';
    const previousIdentity = 'old@example.test';
    const currentIdentity = 'new@example.test';
    const signInThroughAgy = (email: string) => h.status.set('default', { state: 'signed-in', identity: { email } });
    const read = () => runPluginEngineAccountCommand({ action: 'read', providerId });
    const expectReadyDefault = (result: Awaited<ReturnType<typeof read>>, identity: string) => {
      expect(result.accounts).toEqual([expect.objectContaining({ id: 'default', status: 'ready', identity })]);
    };

    beforeEach(() => {
      h.harnesses = [{ ...h.harnesses[0], key: engine, ghostId: '_root__cindy-antigravity-acp', harnessId: 'agy',
        accounts: { methods: [{ id: methodId, label: 'Google', kind: 'browser' }] } }];
      signInThroughAgy(previousIdentity);
    });

    it('can pick up the current CLI sign-in when signing in again from the previous default account', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        expectReadyDefault(await read(), previousIdentity);
        signInThroughAgy(currentIdentity);
        h.login.mockResolvedValue({ ok: true });
        await runPluginEngineAccountCommand({ action: 'login', providerId, accountId: 'default', loginKey: 'renew', methodId });

        const view = await read();
        const account = view.accounts.find(row => row.id === 'default');
        if (account?.authIssue === 'account-mismatch') {
          expect(account).toMatchObject({ identity: previousIdentity, signedInIdentity: currentIdentity });
          await runPluginEngineAccountCommand({ action: 'accept-sign-in', providerId, accountId: 'default',
            previousIdentity, signedInIdentity: currentIdentity });
        }
        expectReadyDefault(await read(), currentIdentity);
        expect(h.login).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ['the current CLI identity has no email', { email: previousIdentity }, { name: 'New Google user' }],
      ['the previous identity has no email', { name: 'Old Google user' }, { email: currentIdentity }],
      ['the current CLI identity is not a switchable email', { email: previousIdentity }, { email: 'not-an-email' }],
    ])('keeps the sign-in error when %s', async (_name, beforeIdentity, afterIdentity) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        h.status.set('default', { state: 'signed-in', identity: beforeIdentity });
        await read();
        h.status.set('default', { state: 'signed-in', identity: afterIdentity });
        h.login.mockResolvedValue({ ok: true });
        await expect(runPluginEngineAccountCommand({ action: 'login', providerId, accountId: 'default', loginKey: 'renew', methodId }))
          .rejects.toThrow('account_signed_in_elsewhere');
        expect(h.login).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('hands local settings login commands to the account-switch confirmation', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        expectReadyDefault(await read(), previousIdentity);
        signInThroughAgy(currentIdentity);
        h.login.mockResolvedValue({ ok: true });
        const command = parseSubscriptionAccountCommand(
          { action: 'login', providerId, accountId: 'default', loginKey: 'renew', methodId }, true);
        const view = await runPluginEngineAccountCommand(command);
        expect(view.accounts[0]).toMatchObject({
          identity: previousIdentity, signedInIdentity: currentIdentity, authIssue: 'account-mismatch',
        });
        expect(h.login).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the sign-in error for device-link callers that cannot confirm a sign-in', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        expectReadyDefault(await read(), previousIdentity);
        signInThroughAgy(currentIdentity);
        h.login.mockResolvedValue({ ok: true });
        const command = parseSubscriptionAccountCommand(
          { action: 'login', providerId, accountId: 'default', loginKey: 'renew', methodId }, false);
        await expect(runPluginEngineAccountCommand(command)).rejects.toThrow('account_signed_in_elsewhere');
        expect(h.login).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports the new CLI identity on the scheduled account refresh without starting a sign-in', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        expectReadyDefault(await read(), previousIdentity);
        signInThroughAgy(currentIdentity);
        vi.setSystemTime(Date.now() + 60_000);

        expectReadyDefault(await read(), currentIdentity);
        expect(h.login).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('does not switch or cool plugin accounts when session/new or prompt returns acp-action-required', async () => {
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, strategy: 'order' }));
    const actionError = new AcpActionRequiredError({
      kind: 'action-required',
      userMessage: 'HTTP 529 overloaded_error [SUBSCRIPTION_ACCOUNT_LIMITED] Configure plugin settings',
      action: 'open-plugin-settings',
    });
    const startupError = new AgentStartupStoppedError(actionError);
    expect(pluginEngineFailureCause(startupError)).toEqual({
      message: 'acp-action-required',
      reason: 'acp-action-required',
    });

    const start = vi.fn(async (_options: StartSessionOptions) => {
      throw startupError;
    });
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
    await expect(agent.startSession({
      providerId: PROVIDER, sessionId: 'action-required-start', model: 'dsh-v1', workingDir: '/w',
    })).rejects.toBe(startupError);
    expect(start).toHaveBeenCalledTimes(1);
    expect(path.basename(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir)).toBe(A);

    const lease = await acquirePluginEngineAccount(PROVIDER, 'dsh-v1', ['task:action-required-run']);
    expect(lease!.accountId).toBe(A);
    expect(
      lease!.observeFailure(
        {
          reason: 'acp-action-required',
          errorStatus: 429,
          message: 'HTTP 529 overloaded_error [SUBSCRIPTION_ACCOUNT_LIMITED] authentication_failed quota exceeded',
        },
        'dsh-v1',
        'run',
      ),
    ).toBe(false);
    lease!.release();

    const next = await acquirePluginEngineAccount(PROVIDER, 'dsh-v1', ['task:action-required-after']);
    expect(next!.accountId).toBe(A);
    next!.release();
  });

  describe('switch to a reviewed Antigravity sign-in', () => {
    const engine = '_root__cindy-antigravity-acp:agy';
    const providerId = `acp-plugin:${engine}`;
    const previousIdentity = 'old@example.test';
    const signedInIdentity = 'new@example.test';
    const request = { action: 'accept-sign-in', providerId, accountId: 'default', previousIdentity, signedInIdentity } as const;

    beforeEach(async () => {
      h.harnesses = [{ ...h.harnesses[0], key: engine, ghostId: '_root__cindy-antigravity-acp', harnessId: 'agy',
        accounts: { methods: [{ id: 'oauth-personal', label: 'Google', kind: 'browser' }] } }];
      h.status.set('default', { state: 'signed-in', identity: { email: signedInIdentity } });
      await updatePluginEnginePool(engine, pool => ({
        ...pool, accounts: [{ ...pool.accounts[0]!, lastConfirmedIdentity: previousIdentity, reloginIdentity: previousIdentity }],
      }));
    });

    const sessionId = 'identity-probe';
    const task = `task:${sessionId}`;
    const original = { state: 'signed-in', identity: { email: previousIdentity } } as const;
    const refresh = () => runPluginEngineAccountCommand({ action: 'read', providerId, retryStatus: 'default' });

    it.each(['timeout', 'no identity'] as const)('keeps a bound session on its original account after %s', async scenario => {
      await writePluginEngineBindings(engine, [task], 'default', providerId);
      const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
      if (scenario === 'timeout') probe.mockRejectedValueOnce(new Error('ETIMEDOUT'));
      else probe.mockResolvedValueOnce({ state: 'signed-in', plan: 'Unknown plan', fingerprint: 'unverified' });
      const view = (await refresh()).accounts[0]!;
      expect(view).toMatchObject({ status: 'unavailable', identity: previousIdentity });
      expect(view.authIssue).toBeUndefined();
      expect(view.plan).toBeUndefined();
      expect(view.accountKey).toBeUndefined();
      expect(readPluginEngineAccountBlocked(engine, 'default', undefined)).toBe(false);
      probe.mockClear().mockResolvedValueOnce(original);
      const lease = await acquirePluginEngineAccount(providerId, undefined, [task], { resuming: true });
      expect(lease?.accountId).toBe('default');
      expect(probe).toHaveBeenCalledOnce();
      lease!.assertDispatchable();
      lease!.release();
      expect(h.login).not.toHaveBeenCalled();
    });

    it('waits for identity evidence across network recovery without replacing a guarded account', async () => {
      await writePluginEngineBindings(engine, [task], 'default', providerId);
      h.status.set('default', { state: 'signed-in' });
      await refresh();
      const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
      const check = () => checkBoundPluginAccountForNetworkRecovery(sessionId, { providerId }, Date.now() + 1);
      probe.mockRejectedValueOnce(new Error('ETIMEDOUT'));
      expect(await check()).toBe(false);
      expect(await check()).toBe(false);
      await expect(acquirePluginEngineAccount(providerId, undefined, [task])).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
      h.status.set('default', original);
      expect(await check()).toBe(true);
      const lease = await acquirePluginEngineAccount(providerId, undefined, [task]);
      lease!.assertDispatchable();
      lease!.release();
      expect(readPluginEngineBinding(engine, task)?.accountId).toBe('default');
    });

    it.each(['restored', 'timeout', 'missing', 'different', 'signed-out', 'rebound', 'cancelled', 'closed'] as const)(
      'rechecks a live send before dispatch: %s', async result => {
        await writePluginEngineBindings(engine, [task], 'default', providerId);
        h.status.set('default', original);
        const send = vi.fn(async () => {});
        const agent = withPluginEngineAccounts({ kind: 'acp', startSession: async () => ({
          id: 'native-guarded', send, close: async () => {},
        }) } as unknown as BaseAgent);
        const handle = await agent.startSession({ sessionId, providerId, workingDir: '/w' } as StartSessionOptions);
        h.status.set('default', { state: 'signed-in' });
        await refresh();
        const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
        const pending = Promise.withResolvers<Awaited<ReturnType<typeof probe>>>();
        probe.mockClear().mockReturnValueOnce(pending.promise);
        const controller = new AbortController();
        const sent = handle.send({ type: 'user', content: 'hello' }, { signal: controller.signal });
        expect(send).not.toHaveBeenCalled();
        if (result === 'cancelled') controller.abort();
        if (result === 'closed') await handle.close();
        if (result === 'rebound') await updatePluginEnginePool(engine, pool => ({
          ...pool, accounts: [{ ...pool.accounts[0]!, reloginIdentity: undefined, lastConfirmedIdentity: signedInIdentity }],
        }));
        if (result === 'timeout') pending.reject(new Error('ETIMEDOUT'));
        else if (result === 'different' || result === 'rebound') pending.resolve({ state: 'signed-in', identity: { email: signedInIdentity } });
        else if (result === 'missing') pending.resolve({ state: 'signed-in' });
        else if (result === 'signed-out') pending.resolve({ state: 'signed-out' });
        else pending.resolve(original);
        if (result === 'restored') await sent;
        else if (result === 'cancelled' || result === 'closed') await expect(sent).rejects.toThrow();
        else await expect(sent).rejects.toThrow(result === 'different' || result === 'signed-out'
          ? 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' : 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
        expect(probe).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledTimes(result === 'restored' ? 1 : 0);
        expect(h.login).not.toHaveBeenCalled();
        if (result !== 'closed') await handle.close();
      },
    );

    it.each(['cancelled', 'closed'] as const)(
      'keeps the %s error when the pending recheck then fails', async result => {
        await writePluginEngineBindings(engine, [task], 'default', providerId);
        h.status.set('default', original);
        const send = vi.fn(async () => {});
        const agent = withPluginEngineAccounts({ kind: 'acp', startSession: async () => ({
          id: 'native-guarded', send, close: async () => {},
        }) } as unknown as BaseAgent);
        const handle = await agent.startSession({ sessionId, providerId, workingDir: '/w' } as StartSessionOptions);
        h.status.set('default', { state: 'signed-in' });
        await refresh();
        const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
        const pending = Promise.withResolvers<Awaited<ReturnType<typeof probe>>>();
        probe.mockClear().mockReturnValueOnce(pending.promise);
        const controller = new AbortController();
        const sent = handle.send({ type: 'user', content: 'hello' }, { signal: controller.signal });
        const rejection = expect(sent).rejects.toThrow(result === 'closed' ? 'closing' : /abort/i);
        if (result === 'cancelled') controller.abort();
        else await handle.close();
        pending.reject(new Error('ETIMEDOUT'));
        await rejection;
        expect(send).not.toHaveBeenCalled();
        if (result !== 'closed') await handle.close();
      },
    );

    it('requires local settings and two distinct identities on the Google provider', () => {
      expect(() => parseSubscriptionAccountCommand(request, false)).toThrow();
      for (const change of [{ providerId: PROVIDER }, { providerId: 'openai' },
        { signedInIdentity: previousIdentity.toUpperCase() }, { previousIdentity: '' }, { signedInIdentity: undefined }]) {
        expect(() => parseSubscriptionAccountCommand({ ...request, ...change }, true)).toThrow();
      }
    });

    it('rechecks the CLI, keeps task bindings and records the reviewed identity without another login', async () => {
      await writePluginEngineBindings(engine, ['task:kept'], 'default', providerId);
      const before = await readPluginEnginePoolView(providerId);
      expect(before.accounts[0]).toMatchObject({ identity: previousIdentity, signedInIdentity, authIssue: 'account-mismatch' });
      expect(readPluginEnginePool(engine)?.accounts[0]?.reloginIdentity).toBe(previousIdentity);
      const result = await runPluginEngineAccountCommand(parseSubscriptionAccountCommand(request, true));
      expect(result.accounts[0]).toMatchObject({ identity: signedInIdentity, status: 'ready' });
      expect(result.accounts[0]?.authIssue).toBeUndefined();
      expect(readPluginEnginePool(engine)?.accounts[0]?.lastConfirmedIdentity).toBe(signedInIdentity);
      expect(readPluginEngineBinding(engine, 'task:kept')?.accountId).toBe('default');
      expect(h.login).not.toHaveBeenCalled();
      await expect(runPluginEngineAccountCommand(request)).rejects.toThrow('Subscription accounts changed');
    });

    it('refuses stale confirmations and missing identities without clearing the original guard', async () => {
      await readPluginEnginePoolView(providerId);
      await expect(runPluginEngineAccountCommand({ ...request, previousIdentity: 'other@example.test' }))
        .rejects.toThrow('Subscription accounts changed');
      for (const email of ['changed@example.test', undefined]) {
        h.status.set('default', { state: 'signed-in', identity: { email } });
        await expect(runPluginEngineAccountCommand(request)).rejects.toThrow('Subscription accounts changed');
        expect(readPluginEnginePool(engine)?.accounts[0]?.reloginIdentity).toBe(previousIdentity);
      }
    });

    it('refuses to switch an account in use', async () => {
      h.status.set('default', { state: 'signed-in', identity: { email: previousIdentity } });
      const lease = await acquirePluginEngineAccount(providerId, undefined, ['task:running']);
      try {
        expect(lease?.accountId).toBe('default');
        h.status.set('default', { state: 'signed-in', identity: { email: signedInIdentity } });
        await expect(runPluginEngineAccountCommand(request)).rejects.toThrow('Account is in use');
      } finally {
        lease?.release();
      }
    });
  });

  it('keeps expired local Antigravity windows only for eligible catalog models', async () => {
    const { catalogQuota, pluginAccounts } = await import('../../model-groups/catalogQuota.js');
    const { pluginEngineUsageWindows } = await import('../../menubar/collect.js');
    const engine = 'antigravity:agy';
    const provider = `acp-plugin:${engine}`;
    const model = 'gemini-4-neon';
    const now = 1_800_000_000_000;
    const updatedAt = now - 60_000;
    const weeklyReset = now + 86_400_000;
    const usage = { updatedAt, windows: [
      { label: 'Gemini · 5h', models: [model], remainingPercent: 91, windowMinutes: 300, resetsAt: now },
      { label: 'Gemini · weekly', models: [model], remainingPercent: 72, windowMinutes: 10_080, resetsAt: weeklyReset },
      { label: 'Claude · 5h', models: ['claude-opus-4-7'], remainingPercent: 45, windowMinutes: 300, resetsAt: now - 1 },
    ] };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      h.harnesses = [{ ...h.harnesses[0], key: engine, ghostId: 'antigravity', harnessId: 'agy', reportsUsage: true }];
      h.status.set('default', { state: 'signed-in', models: [model] });
      h.usage.set('default', usage);
      await readPluginEnginePoolView(provider, undefined, true);
      const quota = catalogQuota([], { now, accounts: source => pluginAccounts(source, now) });
      const read = (id: string) => [...quota({ provider, device: 'local', account: 'default',
        agent: 'acp', model: id, label: id, sourceName: 'Antigravity' }).pools.values()];
      expect(pluginEngineUsageWindows(usage, now).map(w => w.kind)).toEqual(['week']);
      expect(read(model)).toMatchObject([
        { window: 'session', status: 'expired', reason: 'expired', updated_at: updatedAt, reset_at: now, remaining: null },
        { window: 'week', status: 'cached', updated_at: updatedAt, reset_at: weeklyReset, remaining: 72 },
      ]);
      expect(read('claude-opus-4-7')).toMatchObject([{ state: 'unavailable', reason: 'no_applicable_window' }]);
      await updatePluginEnginePool(engine, pool => ({ ...pool, accounts: pool.accounts.map(a => ({ ...a, paused: true })) }));
      expect(read(model)).toMatchObject([{ state: 'unavailable', reason: 'no_applicable_window' }]);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps quota rows visible when a shared probe finishes after the confirmed tier changes', async () => {
    const engine = 'antigravity:agy';
    const provider = `acp-plugin:${engine}`;
    const scope = pluginCapacityAccountKey(engine, 'default');
    const store = getSubscriptionCapacityStore();
    const status = (plan: string) => ({ state: 'signed-in' as const, identity: { email: 'qa@example.test' }, plan });
    const start = Date.now() - 1000;
    let now = start + 1000;
    const windows = ['Gemini', 'Claude & GPT'].map(name => ({ label: `${name} · weekly`, remainingPercent: 75, windowMinutes: 10_080 }));
    h.harnesses = [{ ...h.harnesses[0], key: engine, ghostId: 'antigravity', harnessId: 'agy', reportsUsage: true }];
    h.status.set('default', status('Pro'));
    h.usage.set('default', { updatedAt: start, windows });
    const refresh = () => readPluginEnginePoolView(provider, undefined, true);
    await refresh();
    const pending = Promise.withResolvers<GhostHarnessUsage>();
    const changedTier = Promise.withResolvers<void>();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    h.status.set('default', status('Ultra'));
    const unsubscribe = onPluginEngineAccountsChanged(() => changedTier.resolve());
    const probe = vi.spyOn(pluginHarnesses, 'readPluginHarnessUsage').mockImplementation(async (_engine, _dir, options) => {
      const result = await pending.promise;
      if (h.invalidateUsage.mock.calls.length) return null;
      options?.onProbeResult?.(result, start);
      return result;
    });
    try {
      const crossing = refresh();
      await changedTier.promise;
      const late = { updatedAt: ++now, windows };
      pending.resolve(late);
      const view = await crossing;
      expect(view.accounts[0]).toMatchObject({ plan: 'Ultra', usage: { plugin: late },
        capacity: [{ status: 'warming', fullUsd: null }, { status: 'warming', fullUsd: null }] });
      await refresh();
      expect(store.readPoolRecords(scope)).toEqual([]);
    } finally {
      clock.mockRestore();
      probe.mockRestore();
      unsubscribe();
      store.clearAccount(scope);
      store.flush();
    }
  });

  it('recalibrates both Google quota pools only from fresh readings after confirmed upgrades and downgrades', async () => {
    const engine = 'antigravity:agy';
    const provider = `acp-plugin:${engine}`;
    const store = getSubscriptionCapacityStore();
    const scope = pluginCapacityAccountKey(engine, A);
    const peer = pluginCapacityAccountKey(engine, B);
    let now = Date.now();
    let resetsAt = now + 7 * 86_400_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const status = (plan?: string) => ({ state: 'signed-in' as const, identity: { email: 'a@example.test' }, plan });
    const usage = (remainingPercent: number) => ({
      updatedAt: ++now,
      windows: ['Gemini', 'Claude & GPT'].map(name => ({
        label: `${name} · weekly`, remainingPercent, windowMinutes: 10_080, resetsAt,
      })),
    });
    const read = async () => {
      const view = await readPluginEnginePoolView(provider, undefined, true);
      return view.accounts.find(row => row.id === A)?.capacity?.map(row => [row.status, row.fullUsd]);
    };
    const calibrate = async (usd: number) => {
      h.usage.set(A, usage(100));
      await read();
      for (const percent of [95, 90]) {
        for (const record of store.readPoolRecords(scope)) {
          store.recordTurn({ accountScopeKey: scope, poolKey: record.poolKey, tokens: 500, usd, atMs: ++now });
        }
        h.usage.set(A, usage(percent));
        await read();
      }
    };
    try {
      h.harnesses = [{ ...h.harnesses[0], key: engine, ghostId: 'antigravity', harnessId: 'agy', reportsUsage: true }];
      await updatePluginEnginePool(engine, pool => ({ ...pool, accounts: [A, B].map(id => ({ id, paused: false, limit: 4, weight: 1 })) }));
      h.status.set(A, status('Google AI Pro'));
      h.status.set(B, { ...status('Google AI Ultra'), identity: { email: 'b@example.test' } });
      h.usage.set(B, usage(70));
      await read();
      await calibrate(5);
      const ready = [['ready', 100], ['ready', 100]];
      expect(await read()).toEqual(ready);
      h.status.set(A, status());
      expect(await read()).toEqual(ready);
      h.status.set(A, status(' PRO '));
      resetsAt += 7 * 86_400_000;
      h.usage.set(A, usage(100));
      expect(await read()).toEqual(ready);
      const otherPools = structuredClone(store.readPoolRecords(peer));
      expect(otherPools).toHaveLength(2);
      store.resetMemoryCache();
      resetPluginEngineAccountsRuntimeForTests();
      for (const [label, cost] of [['Google AI Ultra', 30], ['Google Pro', 3]] as const) {
        h.status.set(A, status(label));
        const oldUsage = h.usage.get(A)!;
        const warming = [['warming', null], ['warming', null]];
        expect(await read()).toEqual(warming);
        expect(await read()).toEqual(warming);
        expect(store.readPoolRecords(scope)).toEqual([]);
        h.usage.delete(A);
        h.usageFallback.set(A, usage(70));
        expect(await read()).toEqual(warming);
        h.usage.set(A, null);
        expect(await read()).toEqual(warming);
        observePluginEngineCapacityQuota(engine, A, usage(60), now);
        expect(store.readPoolRecords(scope)).toEqual([]);
        h.status.set(A, status());
        h.usage.set(A, usage(65));
        expect(await read()).toEqual(warming);
        expect(store.readPoolRecords(scope)).toEqual([]);
        h.status.set(A, status(label));
        h.usage.set(A, oldUsage);
        await read();
        await calibrate(cost);
        expect(await read()).toEqual([['ready', cost * 20], ['ready', cost * 20]]);
        expect(store.readPoolRecords(peer)).toEqual(otherPools);
      }
    } finally {
      clock.mockRestore();
      store.clearAccount(scope);
      store.clearAccount(peer);
      store.flush();
    }
  });

  it.each(['fast', 'slow', 'offline', 'signed-out', 'mismatch'] as const)(
    'rechecks the bound account before recovering a native session: %s', async result => {
      const sessionId = 'recover-acp';
      const nativeId = 'native-a';
      const keys = [`task:${sessionId}`, `native:${nativeId}`];
      const row = { providerId: PROVIDER, sdkSessionId: nativeId };
      await writePluginEngineBindings(ENGINE, [...keys, 'task:recover-peer'], A, PROVIDER);
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool, accounts: pool.accounts.map(account => account.id === A
          ? { ...account, reloginIdentity: 'a@example.com' } : account),
      }));
      const start = vi.fn(async (_options: StartSessionOptions) => ({ id: nativeId, close: async () => {} } as AgentSessionHandle));
      const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
      const options = { providerId: PROVIDER, sessionId, resumeSessionId: nativeId, workingDir: '/w' } as StartSessionOptions;
      const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
        h.status.set(A, { state: 'signed-out' });
        await expect(agent.startSession(options)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
        vi.advanceTimersByTime(45_000);
        const connectedAt = Date.now();
        const check = (id: string) => checkBoundPluginAccountForNetworkRecovery(id, row, connectedAt);
        probe.mockClear();
        h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' } });
        await expect(agent.startSession(options)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
        expect(probe).not.toHaveBeenCalled();
        const pending = Promise.withResolvers<Awaited<ReturnType<typeof probe>>>();
        const entered = Promise.withResolvers<void>();
        probe.mockImplementationOnce(() => { entered.resolve(); return pending.promise; });
        const checks = Promise.all([check(sessionId), check('recover-peer')]);
        await entered.promise;
        if (result === 'slow') {
          await vi.advanceTimersByTimeAsync(2_001);
          expect(start).not.toHaveBeenCalled();
        }
        if (result === 'offline') pending.reject(new Error('ETIMEDOUT'));
        else if (result === 'signed-out') pending.resolve({ state: 'signed-out' });
        else pending.resolve({ state: 'signed-in', identity: { email: result === 'mismatch' ? 'b@example.com' : 'a@example.com' } });
        expect(await checks).toEqual([result !== 'offline', result !== 'offline']);
        expect(probe).toHaveBeenCalledTimes(1);
        expect(path.basename(probe.mock.calls[0]![1]!)).toBe(A);
        if (result === 'signed-out' || result === 'mismatch') {
          await expect(agent.startSession(options)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
        } else if (result !== 'offline') {
          await (await agent.startSession(options)).close();
          expect(start).toHaveBeenCalledOnce();
          expect(path.basename(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir)).toBe(A);
        }
        expect(readPluginEngineBinding(ENGINE, keys[0]!)?.accountId).toBe(A);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('rechecks an account when a pre-reconnect probe returns signed out', async () => {
    const sessionId = 'late-offline-probe';
    const keys = [`task:${sessionId}`];
    await writePluginEngineBindings(ENGINE, keys, A, PROVIDER);
    const old = Promise.withResolvers<Awaited<ReturnType<typeof pluginHarnesses.readPluginHarnessAccountStatus>>>();
    const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      probe.mockResolvedValueOnce({ state: 'signed-out' });
      await expect(acquirePluginEngineAccount(PROVIDER, undefined, keys)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
      vi.setSystemTime(Date.now() + 61_000);
      probe.mockClear().mockReturnValueOnce(old.promise);
      const offline = refreshPluginEngineAccountForSend(ENGINE, A);
      expect(probe).toHaveBeenCalledOnce();
      vi.setSystemTime(Date.now() + 1);
      const afterReconnect = checkBoundPluginAccountForNetworkRecovery(sessionId, { providerId: PROVIDER }, Date.now());
      old.resolve({ state: 'signed-out' });
      await offline;
      expect(await afterReconnect).toBe(true);
      const lease = await acquirePluginEngineAccount(PROVIDER, undefined, keys);
      expect(lease?.accountId).toBe(A);
      lease?.release();
      expect(probe.mock.calls.map(([, dir]) => path.basename(dir!))).toEqual([A, A]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves healthy accounts and unrelated failed reads to ordinary admission', async () => {
    const sessionId = 'healthy-bound';
    await writePluginEngineBindings(ENGINE, [`task:${sessionId}`], A, PROVIDER);
    const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
    for (const status of [{ state: 'signed-in' as const }, null]) {
      probe.mockResolvedValueOnce(status);
      await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: A });
      probe.mockClear();
      expect(await checkBoundPluginAccountForNetworkRecovery(sessionId, { providerId: PROVIDER }, Date.now())).toBe(true);
      expect(probe).not.toHaveBeenCalled();
    }
  });

  it('retains only the last identified plan across failed settings reads', async () => {
    const a = { state: 'signed-in' as const, identity: { email: 'a@example.com' }, plan: 'Basic' };
    const b = { state: 'signed-in' as const, identity: { email: 'b@example.com' }, plan: 'Pro' };
    h.status.set(A, a);
    h.status.set(B, b);
    const read = async () => {
      const { accounts } = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: B });
      expect(accounts.find(row => row.id === A)?.plan).toBe('Basic');
      return accounts.find(row => row.id === B);
    };
    expect((await read())?.plan).toBe('Pro');
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(row => row.id === B ? { ...row, lastConfirmedIdentity: 'B@example.com' } : row),
    }));
    h.status.delete(B);
    expect(await read()).toMatchObject({ identity: 'B@example.com', plan: 'Pro', status: 'unavailable' });
    h.status.set(B, { ...b, plan: 'Ultra' });
    expect((await read())?.plan).toBe('Ultra');
    h.status.set(B, { state: 'signed-in', identity: { email: 'other@example.com' } });
    expect((await read())?.plan).toBeUndefined();
    h.status.delete(B);
    expect((await read())?.plan).toBeUndefined();
    h.status.set(B, { ...b, verification: { url: 'https://example.com/check' } });
    expect((await read())?.authIssue).toBe('verification-required');
    h.status.delete(B);
    expect((await read())?.plan).toBeUndefined();
    h.status.set(B, b);
    expect((await read())?.plan).toBe('Pro');
    h.status.set(B, { state: 'signed-out' });
    expect((await read())?.plan).toBeUndefined();
    h.status.delete(B);
    expect((await read())?.plan).toBeUndefined();
    h.status.set(B, { state: 'signed-in', identity: { email: 'other@example.com' } });
    expect((await read())?.plan).toBeUndefined();
  });
  it('rechecks only the requested plugin account inside the failure cache period', async () => {
    h.status.clear();
    const read = (retryStatus?: string) => runPluginEngineAccountCommand(
      parseSubscriptionAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus }, true),
    );
    const statuses = async (retryStatus?: string) =>
      (await read(retryStatus)).accounts.filter(row => row.id === A || row.id === B).map(row => row.status);

    expect(await statuses()).toEqual(['unavailable', 'unavailable']);
    h.status.set(A, { state: 'signed-in' });
    h.status.set(B, { state: 'signed-in' });
    expect(await statuses()).toEqual(['unavailable', 'unavailable']);
    expect(await statuses(B)).toEqual(['unavailable', 'ready']);
    expect(h.login).not.toHaveBeenCalled();
  });

  it('refreshes only the selected account quota from local settings', async () => {
    h.harnesses[0]!.reportsUsage = true;
    const quota = (remainingPercent: number) => ({
      updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent }],
    });
    h.usage.set(A, quota(73));
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    h.usage.set(B, quota(64));
    const request = { action: 'read', providerId: PROVIDER, refreshUsageAccountId: B };
    expect(() => parseSubscriptionAccountCommand(request, false)).toThrow();
    const read = vi.spyOn(h.usage, 'get');
    const status = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
    status.mockClear();
    try {
      const view = await runPluginEngineAccountCommand(parseSubscriptionAccountCommand(request, true));
      expect(read.mock.calls).toEqual([[B]]);
      expect(status).not.toHaveBeenCalled();
      expect([A, B].map(id => view.accounts.find(row => row.id === id)?.usage?.plugin?.windows?.[0]?.remainingPercent)).toEqual([73, 64]);
    } finally {
      read.mockRestore();
    }
  });

  it('keeps a newer registry snapshot when an account refresh fails and retries after backoff', async () => {
    const { createPluginHarnessRegistry, PLUGIN_USAGE_WORKER_FAILURE } =
      await vi.importActual<typeof pluginHarnesses>('../../cindy-brain/pluginHarnesses.js');
    const { validateGhostManifest } = await import('../../../shared/ghost.js');
    const manifest = validateGhostManifest({
      schemaVersion: 3, minCindyVersion: '0.1.61', id: 'dsh-plugin', name: 'DSH', version: '1.0.0', entry: 'main.js',
      node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
      harnesses: [{ id: 'dsh', name: 'DSH', protocol: 'acp', entry: 'engine.js' }],
    });
    if (!manifest.ok) throw new Error(manifest.reason);
    h.harnesses[0]!.reportsUsage = true;
    h.status.set('default', { state: 'signed-in' });
    const start = Date.now();
    let now = start;
    const snapshot = { updatedAt: start, windows: [{ label: 'Weekly', remainingPercent: 70 }] };
    const depleted = { updatedAt: start + 20_000, windows: [{ label: 'Weekly', remainingPercent: 0 }] };
    const worker = vi.fn().mockResolvedValueOnce(snapshot).mockResolvedValueOnce(depleted)
      .mockResolvedValueOnce(PLUGIN_USAGE_WORKER_FAILURE).mockResolvedValueOnce(snapshot);
    const registry = createPluginHarnessRegistry({
      listGhosts: () => [{ manifest: manifest.manifest, dir: '/plugins/dsh', enabled: true,
        approvedHarnesses: ['dsh'], approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' } }],
      isAvailable: () => true, uiLocale: () => 'en', spawn: vi.fn(),
      readAvailability: () => ({ harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] }),
      now: () => now, readUsage: worker,
    });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const read = vi.spyOn(pluginHarnesses, 'readPluginHarnessUsage').mockImplementation(registry.readUsage);
    try {
      const send = () => refreshPluginEngineAccountForSend(ENGINE, 'default');
      await send();
      now += 20_000;
      expect(await registry.readUsage(ENGINE, undefined, { force: true })).toEqual(depleted);
      now += 20_000;
      const view = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, refreshUsageAccountId: 'default' });
      expect(view.accounts.find(account => account.id === 'default')?.usage?.plugin).toEqual(depleted);
      now = start + 59_999;
      await send();
      expect(read).toHaveBeenCalledTimes(2);
      now++;
      await send();
      expect(read).toHaveBeenCalledTimes(3);
      now = start + 339_999;
      await send();
      expect(worker).toHaveBeenCalledTimes(3);
      now++;
      await send();
      expect(worker).toHaveBeenCalledTimes(4);
    } finally {
      read.mockRestore();
      clock.mockRestore();
    }
  });

  it('stops applying a depleted quota window at its exact reset time', () => {
    const resetsAt = 1_000_000;
    const usage = { updatedAt: resetsAt - 1000, windows: [{ label: 'Weekly', remainingPercent: 0, resetsAt }] };
    expect(pluginUsageState(usage, undefined, resetsAt - 1, ENGINE)).toMatchObject({ limited: true, resetAtMs: resetsAt });
    expect(pluginUsageState(usage, undefined, resetsAt, ENGINE)).toMatchObject({ limited: false, resetAtMs: null });
  });

  it('returns the selected quota before its model scopes and keeps the last reading on timeout', async () => {
    h.harnesses[0]!.reportsUsage = true;
    const command = { action: 'read' as const, providerId: PROVIDER };
    await runPluginEngineAccountCommand(command);
    const initial = { updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 48, models: [] }] };
    const final = { ...initial, windows: [{ ...initial.windows[0]!, models: ['fixture-model'] }] };
    let complete!: () => void;
    const catalog = new Promise<void>(resolve => { complete = resolve; });
    const probe = vi.spyOn(pluginHarnesses, 'readPluginHarnessUsage');
    try {
      probe.mockImplementationOnce(async (_key, _dir, options) => {
        const startedAtMs = Date.now();
        await Promise.resolve();
        options?.onPreview?.(initial);
        await catalog;
        options?.onProbeResult?.(final, startedAtMs);
        return final;
      });
      const selected = { ...command, refreshUsageAccountId: B };
      const account = (view: Awaited<ReturnType<typeof runPluginEngineAccountCommand>>) => view.accounts.find(row => row.id === B)!;
      expect(account(await runPluginEngineAccountCommand(selected)).usage?.plugin).toEqual(initial);
      complete();
      await vi.waitFor(async () => expect(account(await runPluginEngineAccountCommand(command)).usage?.plugin).toEqual(final));
      probe.mockImplementationOnce(async (_key, _dir, options) => { options?.onTimeout?.(); return final; });
      expect(account(await runPluginEngineAccountCommand(selected))).toMatchObject({ usageRefreshTimedOut: true, usage: { plugin: final } });
      probe.mockResolvedValueOnce(final);
      expect(account(await runPluginEngineAccountCommand(selected)).usageRefreshTimedOut).toBeUndefined();
    } finally {
      complete();
      probe.mockRestore();
    }
  });

  it('shares a pending account probe between concurrent retries', async () => {
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    const probe = vi.mocked((await import('../../cindy-brain/pluginHarnesses.js')).readPluginHarnessAccountStatus);
    probe.mockClear();
    const pending = Promise.withResolvers<null>();
    probe.mockReturnValueOnce(pending.promise);
    const retry = () => runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: A });
    const views = Promise.all([retry(), retry()]);
    pending.resolve(null);
    for (const view of await views) expect(view.accounts.find(row => row.id === A)?.status).toBe('unavailable');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('keeps a confirmed login when a pre-login probe finishes later', async () => {
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    const probe = vi.mocked((await import('../../cindy-brain/pluginHarnesses.js')).readPluginHarnessAccountStatus);
    const pending = Promise.withResolvers<null>();
    probe.mockReturnValueOnce(pending.promise);
    const beforeLogin = runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: A });
    h.login.mockResolvedValueOnce({ ok: true });
    const login = await runPluginEngineAccountCommand({ action: 'login', providerId: PROVIDER, accountId: A, loginKey: 'confirm' });
    expect(login.accounts.find(row => row.id === A)?.status).toBe('ready');
    pending.resolve(null);
    expect((await beforeLogin).accounts.find(row => row.id === A)?.status).toBe('ready');
  });

  it('rechecks the original account on explicit retry while passive reads reuse the failure', async () => {
    h.harnesses[0]!.accounts = { methods: [] };
    h.status.delete('default');
    const read = { action: 'read', providerId: PROVIDER } as const;
    expect((await runPluginEngineAccountCommand(read)).accounts[0]?.status).toBe('unavailable');
    h.status.set('default', { state: 'signed-in' });
    expect((await runPluginEngineAccountCommand(read)).accounts[0]?.status).toBe('unavailable');
    expect((await runPluginEngineAccountCommand({ ...read, retryStatus: 'default' })).accounts[0]?.status).toBe('ready');
  });

  it('reads the bound plugin account quota for host and borrowed tasks', async () => {
    h.harnesses[0]!.reportsUsage = true;
    const hosted = hostSessionIdFor('desk', 'same-id');
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => account.id === 'default' ? { ...account, paused: true } : account),
    }));
    for (const [id, remainingPercent] of [['default', 66], [A, 73], [B, 98]] as const) {
      h.usage.set(id, { updatedAt: 1234, windows: [{ label: 'Quota', remainingPercent }] });
    }
    await writePluginEngineBindings(ENGINE, ['task:same-id'], A, PROVIDER);
    await writePluginEngineBindings(ENGINE, [`task:${hosted}`], B, PROVIDER);
    const read = (id: string) => readPluginEngineTaskUsage(ENGINE, id, { fallbackToOriginal: true });
    expect(await read('same-id')).toEqual(h.usage.get(A));
    expect(await read(hosted)).toEqual(h.usage.get(B));
    expect(await read(hostSessionIdFor('other', 'same-id'))).toEqual(h.usage.get('default'));
    expect(await readPluginEngineTaskUsage(ENGINE, 'unassigned')).toBeNull();
  });

  it('marks a failed local task quota read without dropping the cached snapshot', async () => {
    h.harnesses[0]!.reportsUsage = true;
    const snapshot = { updatedAt: Date.now(), windows: [{ label: 'Quota', remainingPercent: 73 }] };
    h.usage.set(A, snapshot);
    await writePluginEngineBindings(ENGINE, ['task:worker-failure'], A, PROVIDER);
    const probe = vi.spyOn(pluginHarnesses, 'readPluginHarnessUsage');
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    try {
      expect(await readPluginEngineTaskUsage(ENGINE, 'worker-failure', { fallbackToOriginal: false })).toEqual(snapshot);
      vi.setSystemTime(start + 60_001);
      probe.mockImplementationOnce(async (_key, _dir, options) => {
        options?.onWorkerFailure?.();
        return null;
      });
      expect(await readPluginEngineTaskUsage(ENGINE, 'worker-failure', { fallbackToOriginal: false }))
        .toEqual({ ...snapshot, readFailed: true });
    } finally {
      vi.useRealTimers();
      probe.mockRestore();
    }
  });

  it('keeps a persisted snapshot when the quota worker fails after restart', async () => {
    h.harnesses[0]!.reportsUsage = true;
    const snapshot = { updatedAt: 1000, windows: [{ label: 'Quota', remainingPercent: 51 }] };
    await writePluginEngineBindings(ENGINE, ['task:persisted-failure'], A, PROVIDER);
    await refreshPluginEngineAccountForSend(ENGINE, A, false);
    const persistence = await import('../../usage/usageSnapshotPersistenceCore.js');
    const canRead = vi.spyOn(persistence, 'canReadPersistedUsageSnapshots').mockReturnValue(true);
    const readPersisted = vi.spyOn(persistence, 'readPersistedUsageSnapshot').mockResolvedValue({ data: snapshot, savedAt: Date.now() - 120_000 });
    const writePersisted = vi.spyOn(persistence, 'writePersistedUsageSnapshot').mockResolvedValue(undefined);
    const probe = vi.spyOn(pluginHarnesses, 'readPluginHarnessUsage');
    try {
      probe.mockImplementationOnce(async (_key, _dir, options) => {
        options?.onWorkerFailure?.();
        return null;
      });
      expect(await readPluginEngineTaskUsage(ENGINE, 'persisted-failure', { fallbackToOriginal: false }))
        .toEqual({ ...snapshot, readFailed: true });
      expect(readPersisted).toHaveBeenCalled();
      expect(writePersisted).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
      writePersisted.mockRestore();
      readPersisted.mockRestore();
      canRead.mockRestore();
    }
  });

  it('clears a failed forced refresh inside the fresh window', async () => {
    h.harnesses[0]!.reportsUsage = true;
    const snapshot = { updatedAt: Date.now(), windows: [{ label: 'Quota', remainingPercent: 64 }] };
    h.usage.set(A, snapshot);
    await writePluginEngineBindings(ENGINE, ['task:fresh-window'], A, PROVIDER);
    const probe = vi.spyOn(pluginHarnesses, 'readPluginHarnessUsage');
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    try {
      expect(await readPluginEngineTaskUsage(ENGINE, 'fresh-window', { fallbackToOriginal: false })).toEqual(snapshot);
      vi.setSystemTime(start + 10_000);
      probe.mockImplementationOnce(async (_key, _dir, options) => {
        options?.onWorkerFailure?.();
        return snapshot;
      });
      expect(await readPluginEngineTaskUsage(ENGINE, 'fresh-window', { fallbackToOriginal: false, forceRefresh: true }))
        .toEqual({ ...snapshot, readFailed: true });
      vi.setSystemTime(start + 15_000);
      const recovered = await readPluginEngineTaskUsage(ENGINE, 'fresh-window', { fallbackToOriginal: false });
      expect(recovered).toEqual(snapshot);
      expect(recovered).not.toHaveProperty('readFailed');
    } finally {
      vi.useRealTimers();
      probe.mockRestore();
    }
  });

  it('reads the quota again right after a sign-in instead of keeping the empty answer for a minute', async () => {
    h.harnesses[0]!.reportsUsage = true;
    h.status.set(A, { state: 'signed-out' });
    h.usage.delete(A);
    const before = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    expect(before.accounts.find(account => account.id === A)?.usage).toBeUndefined();
    const quota = { updatedAt: 1234, windows: [{ label: 'Gemini Models · weekly', remainingPercent: 34 }] };
    h.login.mockImplementationOnce(async (_key: string, dir: string) => {
      h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'a@example.com' } });
      h.usage.set(path.basename(dir), quota);
      return { ok: true };
    });
    const usageChanged = vi.fn();
    const stop = onPluginEngineAccountsChanged((_providerId, change) => { if (change === 'usage') usageChanged(); });
    try {
      await runPluginEngineAccountCommand({ action: 'login', providerId: PROVIDER, accountId: A, loginKey: 'k1', methodId: 'api-key', secret: 'sk-a' });
      await vi.waitFor(() => expect(usageChanged).toHaveBeenCalled());
      const after = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
      expect(after.accounts.find(account => account.id === A)?.usage).toEqual({ plugin: quota });
    } finally {
      stop();
    }
  });

  it('spreads new tasks over signed-in accounts, keeps a bound task on its account and stops at the limit', async () => {
    const first = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1']);
    const second = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t2']);
    expect(new Set([first!.accountId, second!.accountId])).toEqual(new Set([A, B]));
    expect(first!.accountDir).toBe(path.join(h.root, 'plugin-engine-accounts', 'dsh-plugin', 'dsh', first!.accountId));
    await first!.bind(['task:t1']);
    const again = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1'], { resuming: true });
    expect(again).toMatchObject({ accountId: first!.accountId, pinned: true });
    again!.release();

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => ({ ...account, limit: 1, limitSet: true as const })),
    }));
    await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:t3'])).rejects.toThrow('SUBSCRIPTION_ACCOUNTS_FULL');
    second!.release();
    const third = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t3']);
    expect(third!.accountId).toBe(second!.accountId);
  });

  async function startQuotaHandle(initialModel = 'claude-sonnet', taskId = 'quota-task') {
    await writePluginEngineBindings(ENGINE, [`task:${taskId}`], A, PROVIDER);
    const queue: AgentEvent[] = [];
    const capabilityListeners = new Set<() => void>();
    let effectiveModel = initialModel;
    const reportModel = (model: string) => {
      effectiveModel = model;
      for (const listener of capabilityListeners) listener();
    };
    const agent = withPluginEngineAccounts({
      kind: 'acp',
      async startSession() {
        return {
          id: `native-${taskId}`,
          get model() { return effectiveModel; },
          send: async () => undefined,
          compactSession: async (_instructions?: string, beforeDispatch?: () => Promise<void>) => {
            await beforeDispatch?.();
            await emit(
              { type: 'status', turnScope: 'background', data: { isRunning: true, manualCompact: true } },
              { type: 'account_usage', turnScope: 'background', data: {
                type: 'acp/compact_usage', usageModel: effectiveModel, usage: { outputTokens: 12 },
              } },
              { type: 'status', turnScope: 'background', data: { isRunning: false } },
            );
            return {};
          },
          setModel: async (model: string) => { reportModel(model === 'default' ? '' : model); },
          onCapabilitiesChange(listener: () => void) {
            capabilityListeners.add(listener);
            return () => capabilityListeners.delete(listener);
          },
          events: async function* () { for (const event of queue.splice(0)) yield event; },
          close: async () => undefined,
        } as unknown as AgentSessionHandle;
      },
    } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: PROVIDER, sessionId: taskId, workingDir: '/w',
      model: 'gemini-neon' } as StartSessionOptions);
    const models = (id = A, now = Date.now()) => readLocalPluginAccountQuotaModels(ENGINE, id, now);
    const emit = async (...events: AgentEvent[]) => {
      queue.push(...events);
      for await (const _ of handle.events()) { }
    };
    const publish = (usageModel: string) => emit({
      type: 'done', data: { type: 'acp/prompt_end', usageModel, usage: { outputTokens: 12 } },
    });
    return { handle, models, emit, publish, reportModel };
  }

  it('keeps running and recent quota models on the executing account, not on another login', async () => {
    const { handle, models, emit, publish } = await startQuotaHandle();
    expect(models(A)).toEqual([]);
    const changed = vi.fn();
    const stop = onLocalPluginAccountQuotaModelsChanged(changed);
    try {
      await handle.send({ type: 'user', content: 'hello' });
      expect(models(A)).toEqual(['claude-sonnet']);
      expect(models(B)).toEqual([]);
      expect(changed).toHaveBeenCalledTimes(1);
      await emit({ type: 'status', data: { isRunning: true } } as AgentEvent);
      expect(models(A)).toEqual(['claude-sonnet']);
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
    await publish('claude-sonnet');
    await handle.setModel?.('gemini-neon');
    await handle.send({ type: 'user', content: 'use Gemini' });
    expect(models(A)).toEqual(['gemini-neon']);
    await publish('gemini-neon');
    expect(models(A)).toEqual(['gemini-neon']);
    expect(models(A, Date.now() + 7 * 86_400_000)).toEqual([]);

    const compactChanged = vi.fn();
    const stopCompact = onLocalPluginAccountQuotaModelsChanged(compactChanged);
    try {
      for (let i = 0; i < 2; i++) {
        await emit({ type: 'account_usage', data: {
          type: 'acp/compact_usage', usageModel: 'claude-sonnet', usage: { outputTokens: 12 },
        } });
      }
      expect(models(A)).toEqual(['claude-sonnet']);
      expect(compactChanged).toHaveBeenCalledTimes(1);
    } finally {
      stopCompact();
    }

    await handle.setModel?.('default');
    await handle.send({ type: 'user', content: 'auto' });
    expect(models(A)).toEqual([]);
    await publish('claude-sonnet');
    expect(models(A)).toEqual(['claude-sonnet']);

    await handle.setModel?.('gemini-neon');
    await handle.send({ type: 'user', content: 'again' });
    h.status.set(A, { state: 'signed-in', identity: { email: 'replacement@example.test' } });
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(models(A)).toEqual([]);
    await publish('gemini-neon');
    expect(models(A)).toEqual([]);
    await handle.send({ type: 'user', content: 'Do not reuse a different login' });
    await publish('gemini-neon');
    expect(models(A)).toEqual([]);
    await handle.close();
  });

  it('follows the effective model of a dispatched lease without a new running status', async () => {
    const { handle, models, publish, reportModel } = await startQuotaHandle('gemini-neon');
    const changed = vi.fn();
    const stop = onLocalPluginAccountQuotaModelsChanged(changed);
    try {
      reportModel('claude-sonnet');
      expect(models()).toEqual([]);
      expect(changed).not.toHaveBeenCalled();
      await handle.send({ type: 'user', content: 'start' });
      expect(models()).toEqual(['claude-sonnet']);
      changed.mockClear();

      await handle.setModel?.('gemini-neon');
      expect(models()).toEqual(['gemini-neon']);
      reportModel('gemini-neon');
      expect(changed).toHaveBeenCalledTimes(1);
      reportModel('claude-sonnet');
      expect(models()).toEqual(['claude-sonnet']);
      reportModel('');
      expect(models()).toEqual([]);
      expect(changed).toHaveBeenCalledTimes(3);

      await publish('claude-sonnet');
      reportModel('gemini-neon');
      expect(models()).toEqual(['claude-sonnet']);
      await handle.close();
      reportModel('gemini-neon');
      expect(models()).toEqual(['claude-sonnet']);
    } finally {
      stop();
    }
  });

  it.each([
    { type: 'done', receipt: 'acp/prompt_end', usageModel: '' },
    { type: 'done', receipt: 'acp/prompt_end', usageModel: 'default' },
    { type: 'account_usage', receipt: 'acp/compact_usage', usageModel: 'unknown' },
  ] as const)('discards the previous group after $receipt reports unassigned tokens ($usageModel)', async ({
    type, receipt, usageModel,
  }) => {
    const { handle, models, emit, publish } = await startQuotaHandle('gemini-neon');
    await handle.send({ type: 'user', content: 'Gemini' });
    await publish('gemini-neon');
    await handle.setModel?.('default');
    if (type === 'done') await handle.send({ type: 'user', content: 'auto' });
    await emit({ type, data: { type: receipt, usageModel, usage: { outputTokens: 0 } } });
    expect(models()).toEqual(['gemini-neon']);

    if (type === 'done') await handle.send({ type: 'user', content: 'auto again' });
    const unassigned = { usageModel, usage: { cacheReadTokens: 12 } };
    await emit({ type, data: { type: receipt, ...(usageModel === 'default' ? { usageParts: [
      { usageModel: 'gemini-neon', usage: { outputTokens: 4 } }, unassigned,
    ] } : unassigned) } });
    expect(models()).toEqual([]);
    await publish('claude-sonnet');
    expect(models()).toEqual(['claude-sonnet']);
    await handle.close();
  });

  it.each(['send', 'compactSession'] as const)('keeps quota evidence through a failed probe but not a sign-out (%s)', async (dispatch) => {
    const signedIn = { state: 'signed-in', identity: { email: 'a@example.test' }, fingerprint: 'login-a' } as const;
    h.status.set(A, signedIn);
    const { handle, models, publish, reportModel } = await startQuotaHandle('gemini-neon');
    const refresh = () => readPluginEnginePoolView(PROVIDER, undefined, true);
    await handle.send({ type: 'user', content: 'Gemini' });
    await publish('gemini-neon');

    h.status.delete(A);
    await refresh();
    expect(models()).toEqual([]);
    h.status.set(A, signedIn);
    await refresh();
    expect(models()).toEqual(['gemini-neon']);

    reportModel('claude-sonnet');
    await handle.send({ type: 'user', content: 'Claude' });
    h.status.delete(A);
    await refresh();
    expect(models()).toEqual([]);
    reportModel('claude-sonnet-2');
    h.status.set(A, signedIn);
    await refresh();

    const other = await startQuotaHandle('gemini-neon', 'second-quota-task');
    await other.handle.send({ type: 'user', content: 'Gemini alongside Claude' });
    expect(models()).toEqual(expect.arrayContaining(['claude-sonnet-2', 'gemini-neon']));

    h.status.set(A, { state: 'signed-out' });
    await refresh();
    h.status.set(A, signedIn);
    await refresh();
    await publish('claude-sonnet-2');
    await other.publish('gemini-neon');
    expect(models()).toEqual([]);
    const afterLogin = await startQuotaHandle('gemini-neon', 'new-login-quota-task');
    await afterLogin.handle.send({ type: 'user', content: 'Gemini after sign-in' });
    if (dispatch === 'send') {
      await handle.send({ type: 'user', content: 'Resume Claude in the existing task' });
      expect(models()).toEqual(expect.arrayContaining(['gemini-neon', 'claude-sonnet-2']));
      await afterLogin.publish('gemini-neon');
      await publish('claude-sonnet-2');
    } else {
      await afterLogin.publish('gemini-neon');
      const allowed = vi.fn(async () => undefined);
      const observed: Array<readonly string[]> = [];
      const stop = onPluginEngineAccountsChanged((provider, change) => {
        if (provider === PROVIDER && change === 'load') observed.push(models());
      });
      try {
        await expect(handle.compactSession!(undefined, async () => { throw new Error('delivery cancelled'); }))
          .rejects.toThrow('delivery cancelled');
        expect(observed).toEqual([]);
        expect(models()).toEqual(['gemini-neon']);
        await handle.compactSession!(undefined, allowed);
        expect(allowed).toHaveBeenCalledOnce();
        expect(observed[0]).toEqual(['claude-sonnet-2']);
      } finally {
        stop();
      }
    }
    expect(models()).toEqual(['claude-sonnet-2']);
    await Promise.all([handle.close(), other.handle.close(), afterLogin.handle.close()]);
  });

  it('restores the surviving turn’s quota group after an auth error confirms the same login', async () => {
    h.status.set(A, { state: 'signed-in', fingerprint: 'login-a' });
    const claude = await startQuotaHandle('claude-sonnet');
    const gemini = await startQuotaHandle('gemini-neon', 'gemini-verification-task');
    await claude.handle.send({ type: 'user', content: 'Claude still running' });
    await gemini.handle.send({ type: 'user', content: 'Gemini requires verification' });
    await gemini.emit({ type: 'error', data: {
      message: 'Google account verification is still required.', reason: 'acp-auth-required', isTerminal: true,
    } });
    expect(claude.models()).toEqual([]);
    await readPluginEnginePoolView(PROVIDER);
    expect(claude.models()).toEqual(['claude-sonnet']);
    await claude.publish('claude-sonnet');
    expect(claude.models()).toEqual(['claude-sonnet']);
    await Promise.all([claude.handle.close(), gemini.handle.close()]);
  });

  it('propagates a plugin action at startup without trying the next account', async () => {
    const failure = new AgentStartupStoppedError(new AcpActionRequiredError({
      kind: 'action-required', userMessage: 'Check your quota settings', action: 'open-plugin-settings',
    }));
    const startSession = vi.fn(async () => { throw failure; });
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession } as unknown as BaseAgent);
    await expect(agent.startSession({
      providerId: PROVIDER, sessionId: 't1', workingDir: '/w',
    } as StartSessionOptions)).rejects.toBe(failure);
    expect(startSession).toHaveBeenCalledOnce();
    expect(h.cooling).toEqual({});
  });

  it('keeps the original account available for the next send after a plugin action', async () => {
    const { handle, emit } = await startQuotaHandle('gemini-neon', 't1');
    try {
      await handle.send({ type: 'user', content: 'Check this workspace' });
      await emit({
        type: 'error',
        data: { type: 'acp/prompt_end', isTerminal: true, reason: 'acp-action-required', message: 'Check quota settings' },
      });
      expect(h.cooling).toEqual({});
      const rebuild = vi.fn();
      expect(await preparePluginEngineAccountForSend('t1', {
        readSession: async () => ({
          status: 'active', providerId: PROVIDER, agentKind: 'acp', model: 'gemini-neon', sdkSessionId: handle.id,
        }),
        isRunning: () => false,
        rebuild,
      })).toBe(false);
      expect(rebuild).not.toHaveBeenCalled();
      expect(readPluginEngineBinding(ENGINE, 'task:t1')?.accountId).toBe(A);
      await handle.send({ type: 'user', content: 'Try again' });
    } finally {
      await handle.close();
    }
  });

  it('attributes a resume usage limit to the model the plugin reports instead of the newly requested model', async () => {
    const oldModel = 'claude-opus-5-5';
    const newModel = 'gemini-4-neon';
    const resetsAt = Date.now() + 3_600_000;
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, strategy: 'order' }));
    await writePluginEngineBindings(ENGINE, ['task:model-attribution', 'native:old-native'], A, PROVIDER);
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
    const agent = withPluginEngineAccounts(new AcpAgent({
      auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
      runtimeConfig: {}, binaryPath: '', logger,
      clientInfo: { name: 'cindy', version: 'test' },
      endpoints: { connect: async () => {
        const lineListeners = new Set<(line: string) => void>();
        const emit = (message: object) => {
          const line = JSON.stringify(message);
          for (const listener of [...lineListeners]) listener(line);
        };
        return {
          onLine(listener) { lineListeners.add(listener); return () => lineListeners.delete(listener); },
          onClose: () => () => {},
          close: async () => {},
          write(line: string) {
            const message = JSON.parse(line) as { id?: number; method?: string };
            if (typeof message.id !== 'number') return;
            if (message.method === 'initialize') {
              queueMicrotask(() => emit({ jsonrpc: '2.0', id: message.id, result: {
                protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [],
              } }));
            } else if (message.method === 'session/resume') {
              queueMicrotask(() => emit({ jsonrpc: '2.0', id: message.id, error: {
                code: -32603, message: 'quota', data: { _meta: { cindy: { kind: 'usage-limit', resetsAt, model: oldModel } } },
              } }));
            }
          },
        };
      } },
    }));
    const failure = await agent.startSession({
      providerId: PROVIDER, sessionId: 'model-attribution', resumeSessionId: 'old-native',
      model: newModel, workingDir: '/w',
    } as StartSessionOptions).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentStartupStoppedError);
    expect((failure as AgentStartupStoppedError).cause).toBeInstanceOf(AcpAccountError);
    expect(h.cooling[ENGINE]?.[A]).toEqual({ 'claude:opus': resetsAt });
    expect(readPluginEngineAccountBlocked(ENGINE, A, newModel)).toBe(false);
    expect(readPluginEngineAccountBlocked(ENGINE, A, oldModel)).toBe(true);
    const nextNewModel = await acquirePluginEngineAccount(PROVIDER, newModel, ['task:next-new-model']);
    expect(nextNewModel?.accountId).toBe(A);
    nextNewModel?.release();
    const nextOldModel = await acquirePluginEngineAccount(PROVIDER, oldModel, ['task:next-old-model']);
    expect(nextOldModel?.accountId).toBe(B);
    nextOldModel?.release();
  });

  it('moves a new task to the next account when its account refuses to start, and cools that account', async () => {
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, strategy: 'order' }));
    const starts: Array<string | undefined> = [];
    const agent = {
      kind: 'acp',
      async startSession(options: StartSessionOptions): Promise<AgentSessionHandle> {
        const account = options[NATIVE_SUBSCRIPTION_ACCOUNT];
        starts.push(account?.configDir);
        if (account?.configDir.endsWith(A)) {
          throw new AgentStartupStoppedError(new AcpAccountError({ kind: 'usage-limit', resetsAt: Date.now() + 3_600_000 }));
        }
        return { id: 'native-1', events: async function* () {}, close: async () => {} } as unknown as AgentSessionHandle;
      },
    } as unknown as BaseAgent;
    const handle = await withPluginEngineAccounts(agent).startSession({ providerId: PROVIDER, sessionId: 't1', workingDir: '/w' } as StartSessionOptions);
    expect(handle.id).toBe('native-1');
    expect(starts.map(dir => dir && path.basename(dir))).toEqual([A, B]);
    expect(readPluginEngineBinding(ENGINE, 'task:t1')?.accountId).toBe(B);
    expect(Object.keys(h.cooling[ENGINE] ?? {})).toEqual([A]);
    expect(listPluginEnginePoolSources(PROVIDER)).toEqual(expect.arrayContaining([expect.objectContaining({ id: A, usable: true })]));
    expect(listPluginEnginePoolSources(PROVIDER, 'default')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: A, usable: false }),
      expect.objectContaining({ id: B, usable: true }),
    ]));
    const next = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t2']);
    expect(next!.accountId).toBe(B);
  });

  it.each(['paused', 'removed'])('keeps a host-routed native session out of the pool with a %s default account', async reason => {
    h.status.set(A, { state: 'signed-out' });
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: reason === 'removed'
        ? pool.accounts.filter(account => account.id === A)
        : pool.accounts.map(account => ({ ...account, paused: true })),
    }));
    const rebuild = vi.fn();
    const readSession = async () => ({
      status: 'active', providerId: PROVIDER + '@company', agentKind: 'acp',
      model: 'gemini-4-neon', sdkSessionId: 'native-host',
    });
    const deps = { readSession, isRunning: () => false, rebuild };
    expect(await preparePluginEngineAccountForSend('host-task', deps)).toBe(false);
    expect(await canSwitchPluginEngineTaskAccount('host-task', readSession)).toBe(false);
    expect(rebuild).not.toHaveBeenCalled();
    expect(readPluginEngineBinding(ENGINE, 'task:host-task')).toBeUndefined();
  });

  it.each([false, true])('moves a new task to an account offering the chosen model before binding (hosted: %s)', async (hosted) => {
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, strategy: 'order' }));
    h.harnesses = [{ ...h.harnesses[0], models: [{ id: 'base', name: 'Base' }, { id: 'pro-model', name: 'Pro' }] }];
    const offered: Record<string, string[]> = { [A]: ['base'], [B]: ['base', 'pro-model'] };
    const closed: string[] = [];
    const agent = {
      kind: 'acp',
      async startSession(options: StartSessionOptions): Promise<AgentSessionHandle> {
        const id = path.basename(options[NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir);
        const models = offered[id]!;
        return {
          id: `native-${id}`,
          model: models.includes(options.model ?? '') ? options.model : models[0],
          negotiatedCapabilities: { availableModels: models.map(model => ({ id: model, displayName: model })) },
          events: async function* () {},
          close: async () => { closed.push(id); },
        } as unknown as AgentSessionHandle;
      },
    } as unknown as BaseAgent;
    const start = (sessionId: string, model: string) => withPluginEngineAccounts(agent)
      .startSession({
        providerId: PROVIDER, sessionId, model, workingDir: '/w',
        ...(hosted ? { deviceHosted: { guest: true } } : {}),
      } as StartSessionOptions);

    const handle = await start('pro-task', 'pro-model');
    expect(handle.id).toBe(`native-${B}`);
    expect(handle.model).toBe('pro-model');
    expect(closed).toEqual([A]);
    expect(readPluginEngineBinding(ENGINE, 'task:pro-task')?.accountId).toBe(B);
    expect(h.cooling[ENGINE]).toBeUndefined();
    await handle.close();

    closed.length = 0;
    offered[B] = ['base'];
    await expect(start('pro-task-2', 'pro-model')).rejects.toMatchObject({
      name: 'AgentStartupStoppedError', code: 'PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE',
    });
    expect(closed).toEqual([A, B]);
    expect(readPluginEngineBinding(ENGINE, 'task:pro-task-2')).toBeUndefined();

    closed.length = 0;
    const retired = await start('retired-task', 'retired-model');
    expect(retired.id).toBe(`native-${A}`);
    expect(closed).toEqual([]);
    await retired.close();
  });

  it('hands a task off before sending when its account is used up or paused, and fails when no account is left', async () => {
    const rebuild = vi.fn(async (_id: string, assertCurrent: () => void) => { assertCurrent(); });
    const deps = {
      readSession: async () => ({ status: 'active', providerId: PROVIDER, agentKind: 'acp', model: null, sdkSessionId: 'native-1' }),
      isRunning: () => false,
      rebuild,
    };
    const lease = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1']);
    await lease!.bind(['task:t1', 'native:native-1']);
    const from = lease!.accountId;
    lease!.observeFailure({ message: 'used up', usageLimit: true, usageResetAt: Date.now() + 3_600_000 }, undefined, 'run');
    lease!.release();
    expect(await preparePluginEngineAccountForSend('t1', deps)).toBe(true);
    const moved = readPluginEngineBinding(ENGINE, 'task:t1')!.accountId;
    expect(moved).not.toBe(from);
    expect(readPluginEngineBinding(ENGINE, 'native:native-1')?.accountId).toBe(from);
    expect(rebuild).toHaveBeenCalledOnce();

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => account.id === moved ? { ...account, paused: true } : account),
    }));
    await expect(preparePluginEngineAccountForSend('t1', deps)).rejects.toThrow('No subscription account is available');
  });

  it.each(['limited', 'paused'] as const)('leaves a %s routed account to Smart Routing at send and startup', async (reason) => {
    const sid = 'routed-task';
    const model = 'dsh-v1';
    const selection = { type: 'route', id: 'dsh-route' } as const;
    const choose = (accountId: string) => bindModelGroupSession(sid, selection, modelGroupCandidateKey({
      agentKind: 'acp', providerId: PROVIDER, model, accountId,
    }));
    expect(choose(A)).toBe(true);
    await writePluginEngineBindings(ENGINE, ['task:routed-task', 'native:native-a'], A, PROVIDER);
    if (reason === 'paused') {
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool, accounts: pool.accounts.map(account => account.id === A ? { ...account, paused: true } : account),
      }));
    } else {
      const lease = await acquirePluginEngineAccount(PROVIDER, model, ['task:routed-task']);
      lease!.observeFailure({ message: 'used up', usageLimit: true, usageResetAt: Date.now() + 3_600_000 }, model, 'run');
      lease!.release();
    }
    const rebuild = vi.fn();
    const readSession = async () => ({ status: 'active', providerId: PROVIDER, agentKind: 'acp', model, sdkSessionId: 'native-a' });
    expect(await preparePluginEngineAccountForSend(sid, { readSession, isRunning: () => false, rebuild })).toBe(false);
    expect(await canSwitchPluginEngineTaskAccount(sid, readSession)).toBe(false);
    expect(rebuild).not.toHaveBeenCalled();
    expect(readPluginEngineBinding(ENGINE, 'task:routed-task')?.accountId).toBe(A);

    const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'native-b' } as AgentSessionHandle));
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
    const options = { providerId: PROVIDER, sessionId: sid, model, workingDir: '/w' } as StartSessionOptions;
    await expect(agent.startSession(options)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(start).not.toHaveBeenCalled();

    expect(choose(B)).toBe(true);
    await expect(agent.startSession({ ...options, resumeSessionId: 'native-a' })).rejects.toThrow('The task subscription account changed');
    const handle = await agent.startSession(options);
    expect(path.basename(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir)).toBe(B);
    expect(readPluginEngineBinding(ENGINE, 'native:native-a')?.accountId).toBe(A);
    expect(handle.id).toBe('native-b');
    expect(unbindModelGroupSession(sid)).toBe(true);
  });

  it('starts and resumes a prebound model-group task on the routed account without account-change failure', async () => {
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, strategy: 'order' }));
    const sid = 'remote-prebound-acp';
    const model = 'dsh-v1';
    expect(bindModelGroupSession(sid, { type: 'route', id: 'dsh-route' }, modelGroupCandidateKey({
      agentKind: 'acp', providerId: PROVIDER, model, accountId: B,
    }))).toBe(true);

    const start = vi.fn(async (options: StartSessionOptions) => ({
      id: options.resumeSessionId ?? 'native-prebound-b',
      close: vi.fn(async () => undefined),
    } as unknown as AgentSessionHandle));
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
    const options = { providerId: PROVIDER, sessionId: sid, model, workingDir: '/w' } as StartSessionOptions;

    const first = await agent.startSession(options);
    expect(path.basename(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir)).toBe(B);
    expect(readSessionBoundPluginEngineAccount(sid, PROVIDER, first.id)).toBe(B);
    expect(readSessionBoundPluginEngineAccount('legacy-task', PROVIDER, 'native-legacy-default')).toBe('default');
    await first.close();

    const resumed = await agent.startSession({ ...options, resumeSessionId: first.id });
    expect(path.basename(start.mock.calls[1]![0][NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir)).toBe(B);
    expect(resumed.id).toBe(first.id);
    await resumed.close();
    expect(unbindModelGroupSession(sid)).toBe(true);
  });

  it('re-reads an idle task account before sending once its last answer is old, and moves the task when it signed out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const deps = {
        readSession: async () => ({ status: 'active', providerId: PROVIDER, agentKind: 'acp', model: null, sdkSessionId: 'native-1' }),
        isRunning: () => false,
        rebuild: async (_id: string, assertCurrent: () => void) => { assertCurrent(); },
      };
      const lease = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1']);
      await lease!.bind(['task:t1', 'native:native-1']);
      lease!.release();
      const from = lease!.accountId;
      h.status.set(from, { state: 'signed-out' });
      expect(await preparePluginEngineAccountForSend('t1', deps)).toBe(false);
      expect(readPluginEngineBinding(ENGINE, 'task:t1')?.accountId).toBe(from);
      vi.setSystemTime(Date.now() + 61_000);
      expect(await preparePluginEngineAccountForSend('t1', deps)).toBe(true);
      expect(readPluginEngineBinding(ENGINE, 'task:t1')?.accountId).not.toBe(from);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a re-signed-in account out of new tasks until the plugin shows the same identity', async () => {
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      strategy: 'order',
      accounts: pool.accounts.map(account => account.id === A ? { ...account, lastConfirmedIdentity: 'a@example.com' } : account),
    }));
    h.login.mockImplementationOnce(async (_key: string, dir: string) => {
      h.status.set(path.basename(dir), { state: 'signed-in' });
      return { ok: true };
    });
    await expect(runPluginEngineAccountCommand({ action: 'login', providerId: PROVIDER, accountId: A, loginKey: 'k1', methodId: 'api-key', secret: 'sk-a' }))
      .rejects.toMatchObject({ name: 'AccountServiceUnreachableError', message: 'plugin-unavailable' });
    expect(readPluginEnginePool(ENGINE)?.accounts.find(account => account.id === A)?.reloginIdentity).toBe('a@example.com');
    const elsewhere = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1']);
    expect(elsewhere!.accountId).toBe(B);
    elsewhere!.release();

    h.login.mockImplementationOnce(async (_key: string, dir: string) => {
      h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'A@example.com' } });
      return { ok: true };
    });
    await runPluginEngineAccountCommand({ action: 'login', providerId: PROVIDER, accountId: A, loginKey: 'k2', methodId: 'api-key', secret: 'sk-a' });
    expect((await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t2']))!.accountId).toBe(A);
  });

  it('adds an account only after the plugin signs it in, and leaves nothing behind when the sign-in fails', async () => {
    h.login.mockImplementationOnce(async (_key: string, dir: string, methodId: string, secret?: string) => {
      expect([methodId, secret]).toEqual(['api-key', 'sk-test']);
      h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'c@example.com' } });
      return { ok: true };
    });
    const added = await runPluginEngineAccountCommand({ action: 'add', providerId: PROVIDER, loginKey: 'k1', methodId: 'api-key', secret: 'sk-test' });
    expect(added.accounts.map(account => account.identity)).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
    expect(added.pluginEngine?.methods.map(method => method.id)).toEqual(['api-key']);

    const privateText = 'fixture-key person@example.invalid /home/fixture/private';
    for (const [error, reason] of [
      ['invalid-secret', 'login_invalid_secret'], ['unsupported', 'login_unsupported'],
      ['busy', 'login_in_progress'], ['timeout', 'timeout'], ['cancelled', 'login_cancelled'],
      ['failed', 'login_failed'], [privateText, 'login_failed'],
    ]) {
      h.login.mockResolvedValueOnce({ ok: false, error, message: privateText });
      await expect(runPluginEngineAccountCommand({ action: 'add', providerId: PROVIDER, loginKey: 'k2', methodId: 'api-key', secret: 'bad' }))
        .rejects.toMatchObject({ message: reason });
    }
    const after = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    expect(after.accounts).toHaveLength(3);
  });

  it.each(['add', 'create'] as const)('recovers a second browser account after one unavailable status read during %s', async action => {
    h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [{ id: 'web', label: 'Web', kind: 'browser' }] } }];
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id !== B) }));
    const first = await readPluginEnginePoolView(PROVIDER);
    expect(first.accounts.map(account => account.id)).toEqual([A]);
    const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mockClear();
    h.login.mockImplementationOnce(async (_key: string, dir: string) => {
      h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'second@example.test' } });
      probe.mockResolvedValueOnce(null);
      return { ok: true };
    });

    const view = await runPluginEngineAccountCommand({ action, providerId: PROVIDER, loginKey: 'second', methodId: 'web' });
    expect(h.login).toHaveBeenCalledTimes(1);
    const dir = h.login.mock.calls[0]![1];
    expect(path.basename(dir)).not.toBe(A);
    expect(probe.mock.calls).toEqual([[ENGINE, dir], [ENGINE, dir]]);
    expect(existsSync(dir)).toBe(true);
    const second = { id: path.basename(dir), identity: 'second@example.test', status: 'ready' };
    expect(view.accounts).toMatchObject(action === 'add' ? [first.accounts[0], second] : [second]);
    expect((await readPluginEnginePoolView(PROVIDER)).accounts[0]).toEqual(first.accounts[0]);
  });

  it.each(['unavailable', 'cancelled'] as const)('discards only the new directory if the second status check is %s', async outcome => {
    h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [{ id: 'web', label: 'Web', kind: 'browser' }] } }];
    await readPluginEnginePoolView(PROVIDER);
    const before = readPluginEnginePool(ENGINE);
    const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mockClear();
    h.login.mockImplementationOnce(async () => {
      probe.mockRejectedValueOnce(new Error('temporary failure')).mockImplementationOnce(async () => {
        if (outcome === 'unavailable') return null;
        await runPluginEngineAccountCommand({ action: 'cancel', providerId: PROVIDER, loginKey: 'second' });
        return { state: 'signed-in' };
      });
      return { ok: true };
    });
    try {
      await expect(runPluginEngineAccountCommand({ action: 'add', providerId: PROVIDER, loginKey: 'second', methodId: 'web' }))
        .rejects.toThrow(outcome === 'unavailable' ? 'plugin-unavailable' : 'login_cancelled');
      expect(h.login).toHaveBeenCalledTimes(1);
      const dir = h.login.mock.calls[0]![1];
      expect(probe.mock.calls).toEqual([[ENGINE, dir], [ENGINE, dir]]);
      expect(existsSync(dir)).toBe(false);
      expect(readPluginEnginePool(ENGINE)).toEqual(before);
    } finally {
      probe.mockRestore();
    }
  });

  it.each(['secret', 'relogin'] as const)('does not retry unavailable account status for %s', async scenario => {
    const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mockClear();
    h.login.mockResolvedValueOnce({ ok: true });
    probe.mockResolvedValueOnce(null);
    if (scenario === 'relogin') {
      h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [{ id: 'web', label: 'Web', kind: 'browser' }] } }];
    }
    const command = scenario === 'secret'
      ? { action: 'add', methodId: 'api-key', secret: 'fixture' } as const
      : { action: 'login', accountId: A, methodId: 'web' } as const;
    await expect(runPluginEngineAccountCommand({ ...command, providerId: PROVIDER, loginKey: 'once' }))
      .rejects.toThrow('plugin-unavailable');
    expect(probe).toHaveBeenCalledTimes(1);
    expect(h.login).toHaveBeenCalledTimes(1);
  });

  it.each(['login', 'confirmation'] as const)('identifies the failed browser sign-in stage without adding an account: %s', async stage => {
    h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [{ id: 'web', label: 'Web', kind: 'browser' }] } }];
    h.login.mockImplementationOnce(async (_key: string, dir: string) => {
      if (stage === 'login') return { ok: false, error: 'failed', message: 'private fixture detail' };
      h.status.set(path.basename(dir), { state: 'signed-out' });
      return { ok: true };
    });
    const before = readPluginEnginePool(ENGINE)?.accounts;
    const probe = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mockClear();
    await expect(runPluginEngineAccountCommand({ action: 'add', providerId: PROVIDER, loginKey: 'web', methodId: 'web' }))
      .rejects.toMatchObject({ message: 'login_failed', stage });
    expect(probe).toHaveBeenCalledTimes(stage === 'login' ? 0 : 1);
    expect(readPluginEnginePool(ENGINE)?.accounts).toEqual(before);
  });

  it('hides the unused signed-out default placeholder when adding the first account, while showing real or uncertain defaults', async () => {
    h.files.clear();
    h.status.clear();
    h.status.set('default', { state: 'signed-out' });
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    h.login.mockImplementationOnce(async (_key: string, dir: string) => {
      h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'first@example.com' } });
      return { ok: true };
    });

    const first = await runPluginEngineAccountCommand({
      action: 'add', providerId: PROVIDER, loginKey: 'first', methodId: 'api-key', secret: 'sk-first',
    });
    expect(first.accounts.map(account => ({ id: account.id, identity: account.identity, status: account.status }))).toEqual([
      { id: expect.stringMatching(/^cindy-/), identity: 'first@example.com', status: 'ready' },
    ]);
    expect(readPluginEnginePool(ENGINE)?.accounts.map(account => account.id)).toEqual(['default', first.accounts[0]!.id]);

    const keepCases: Array<{
      name: string;
      prepare: () => Promise<void>;
      expectedDefaultStatus: 'ready' | 'unavailable' | 'signed-out';
    }> = [
      {
        name: 'default signed in via terminal after an earlier signed-out read',
        prepare: async () => {
          h.status.set('default', { state: 'signed-out' });
          await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
          h.status.set('default', { state: 'signed-in', identity: { email: 'orig@example.com' } });
        },
        expectedDefaultStatus: 'ready',
      },
      {
        name: 'default status probe fails (unknown original login)',
        prepare: async () => {
          h.status.delete('default');
        },
        expectedDefaultStatus: 'unavailable',
      },
      {
        name: 'default was previously confirmed and then signed out',
        prepare: async () => {
          await updatePluginEnginePool(ENGINE, pool => ({
            ...pool,
            accounts: [{ id: 'default', paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'orig@example.com' }],
          }));
          h.status.set('default', { state: 'signed-out' });
        },
        expectedDefaultStatus: 'signed-out',
      },
      {
        name: 'default has an existing task binding',
        prepare: async () => {
          await writePluginEngineBindings(ENGINE, ['task:existing'], 'default', PROVIDER);
          h.status.set('default', { state: 'signed-out' });
        },
        expectedDefaultStatus: 'signed-out',
      },
      {
        name: 'default has an explicit user setting (paused)',
        prepare: async () => {
          await updatePluginEnginePool(ENGINE, pool => ({
            ...pool,
            accounts: [{ id: 'default', paused: true, limit: 4, weight: 1 }],
          }));
          h.status.set('default', { state: 'signed-out' });
        },
        expectedDefaultStatus: 'signed-out',
      },
    ];

    for (const entry of keepCases) {
      h.files.clear();
      h.status.clear();
      resetPluginEngineAccountsRuntimeForTests();
      await entry.prepare();
      h.login.mockImplementationOnce(async (_key: string, dir: string) => {
        h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'added@example.com' } });
        return { ok: true };
      });
      const view = await runPluginEngineAccountCommand({
        action: 'add', providerId: PROVIDER, loginKey: 'k-keep', methodId: 'api-key', secret: 'sk-keep',
      });
      expect(view.accounts.map(account => account.id), entry.name).toEqual(['default', expect.stringMatching(/^cindy-/)]);
      expect(view.accounts[0]?.status, entry.name).toBe(entry.expectedDefaultStatus);
    }
  });

  it.each(['task:orphan', 'native:old-native', 'native:resumed'])(
    'preserves a concurrent binding on %s instead of committing an inferred default during resume',
    async (key) => {
      h.status.set('default', { state: 'signed-in' });
      const close = vi.fn(async () => {});
      const start = vi.fn(async (_options: StartSessionOptions) => {
        if (key === 'task:orphan') {
          expect(await bindSessionPluginEngineAccount('orphan', PROVIDER, A)).toBe(true);
        } else {
          await writePluginEngineBindings(ENGINE, [key], A, PROVIDER);
        }
        return { id: 'resumed', close };
      });
      const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
      await expect(agent.startSession({
        providerId: PROVIDER, sessionId: 'orphan', resumeSessionId: 'old-native', model: 'default', workingDir: '/w',
      })).rejects.toBeInstanceOf(AgentStartupStoppedError);
      expect(start).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      for (const id of ['task:orphan', 'native:old-native', 'native:resumed']) {
        expect(readPluginEngineBinding(ENGINE, id)?.accountId).toBe(id === key ? A : undefined);
      }
    },
  );

  it('accepts the same default profile bound during an unassigned legacy resume', async () => {
    h.status.set('default', { state: 'signed-in' });
    const start = vi.fn(async (_options: StartSessionOptions) => {
      expect(await bindSessionPluginEngineAccount('orphan', PROVIDER, 'default')).toBe(true);
      return { id: 'resumed', close: vi.fn(async () => {}) };
    });
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({
      providerId: PROVIDER, sessionId: 'orphan', resumeSessionId: 'old-native', model: 'default', workingDir: '/w',
    });
    await handle.close();
    for (const id of ['task:orphan', 'native:old-native', 'native:resumed']) {
      expect(readPluginEngineBinding(ENGINE, id)?.accountId).toBe('default');
    }
  });

  it('does not persist a guessed default account when an unbound resume is rejected', async () => {
    h.status.set('default', { state: 'signed-in' });
    const error = new AgentStartupStoppedError(new Error('[PLUGIN_ENGINE_RESUME_UNAVAILABLE]'));
    const start = vi.fn(async (_options: StartSessionOptions) => { throw error; });
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
    await expect(agent.startSession({
      providerId: PROVIDER, sessionId: 'orphan', resumeSessionId: 'old-native', model: 'default', workingDir: '/w',
    })).rejects.toBe(error);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.defaultProfile).toBe(true);
    expect(readPluginEngineBinding(ENGINE, 'task:orphan')).toBeUndefined();
    expect(readPluginEngineBinding(ENGINE, 'native:old-native')).toBeUndefined();
  });

  it('keeps an unbound resume unassigned when the original profile requires login', async () => {
    const start = vi.fn();
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
    await expect(agent.startSession({
      providerId: PROVIDER, sessionId: 'orphan', resumeSessionId: 'old-native', model: 'default', workingDir: '/w',
    })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
    expect(start).not.toHaveBeenCalled();
    expect(readPluginEngineBinding(ENGINE, 'task:orphan')).toBeUndefined();
    expect(readPluginEngineBinding(ENGINE, 'native:old-native')).toBeUndefined();
  });

  it('resumes an unbound legacy native session in the original CLI profile after adding the first account', async () => {
    h.files.clear();
    h.login.mockImplementationOnce(async (_key: string, dir: string) => {
      h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'added@example.com' } });
      return { ok: true };
    });
    const added = await runPluginEngineAccountCommand({
      action: 'add', providerId: PROVIDER, loginKey: 'first', methodId: 'api-key', secret: 'sk-first',
    });
    expect(added.accounts.map(account => account.id)).toEqual([expect.stringMatching(/^cindy-/)]);
    const addedAccountId = added.accounts[0]!.id;
    await writePluginEngineBindings(ENGINE, ['task:new-task'], addedAccountId, PROVIDER);
    expect(await readPluginEngineSessionAccount(PROVIDER, { sessionId: 'new-task' })).toMatchObject({
      state: 'bound', account: { number: 1, isDefault: false },
    });

    h.status.set('default', { state: 'signed-in' });
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'legacy-native' } as AgentSessionHandle));
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
    const resumed = await agent.startSession({
      providerId: PROVIDER, sessionId: 'legacy-task', resumeSessionId: 'legacy-native', model: 'default', workingDir: '/w',
    });
    expect(resumed.id).toBe('legacy-native');
    expect(readPluginEngineBinding(ENGINE, 'task:legacy-task')?.accountId).toBe('default');
    expect(readPluginEngineBinding(ENGINE, 'native:legacy-native')?.accountId).toBe('default');
    expect(start.mock.calls[0]?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]).toMatchObject({
      id: 'plugin-engine:default', defaultProfile: true,
    });

    h.status.set('default', { state: 'signed-out' });
    const after = await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(after.accounts.map(account => account.id)).toEqual(['default', addedAccountId]);
  });

  it('shows the verification step of an account added before the provider allows it, and recovers once verified', async () => {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    const page = 'https://accounts.google.com/v3/signin/continue?plt=example';
    let added = '';
    let verified = false;
    const readQuota = h.usage.get.bind(h.usage);
    vi.spyOn(h.usage, 'get').mockImplementation((id: string) => {
      if (id !== added) return readQuota(id);
      h.status.set(id, { state: 'signed-in', identity: { email: 'c@example.com' }, ...(verified ? {} : { verification: { url: page } }) });
      return verified ? { updatedAt: 1, windows: [{ label: 'Quota', remainingPercent: 60 }] } : null;
    });
    h.login.mockImplementationOnce(async (_key: string, dir: string) => {
      added = path.basename(dir);
      h.status.set(added, { state: 'signed-in', identity: { email: 'c@example.com' } });
      return { ok: true };
    });
    await runPluginEngineAccountCommand({ action: 'add', providerId: PROVIDER, loginKey: 'k1', methodId: 'api-key', secret: 'sk-test' });
    const row = async () => (await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER })).accounts.find(account => account.id === added);
    await vi.waitFor(async () => expect(await row()).toMatchObject({
      status: 'unavailable', authIssue: 'verification-required', verificationUrl: page, identity: 'c@example.com',
    }));

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => account.id === added ? account : { ...account, paused: true }),
    }));
    await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1'])).rejects.toThrow();

    verified = true;
    h.status.set(added, { state: 'signed-in', identity: { email: 'c@example.com' } });
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: added });
    await vi.waitFor(async () => {
      const ready = await row();
      expect(ready).toMatchObject({ status: 'ready', usage: { plugin: { windows: [{ remainingPercent: 60 }] } } });
      expect(ready?.authIssue).toBeUndefined();
    });
    expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, expect.stringContaining(added));
    expect((await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1']))!.accountId).toBe(added);
  });

  it('keeps the original login identity before any account setting is saved, and checks its re-login against it', async () => {
    h.files.clear();
    h.status.set('default', { state: 'signed-in', identity: { email: 'me@example.com' } });
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    await vi.waitFor(() => expect(readPluginEnginePool(ENGINE)?.accounts.find(account => account.id === 'default')?.lastConfirmedIdentity)
      .toBe('me@example.com'));
    resetPluginEngineAccountsRuntimeForTests();
    h.login.mockImplementationOnce(async (_key: string, dir: string | undefined) => {
      h.status.set(dir ? path.basename(dir) : 'default', { state: 'signed-in', identity: { email: 'other@example.com' } });
      return { ok: true };
    });
    await expect(runPluginEngineAccountCommand({ action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'k1', methodId: 'api-key', secret: 'sk' }))
      .rejects.toThrow('account_mismatch');
  });

  it('names the expected account on a mismatch and refuses a sign-in the signed-in CLI cannot switch', async () => {
    h.files.clear();
    h.status.set('default', { state: 'signed-in', identity: { email: 'me@example.com' }, plan: 'Pro' });
    await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    await vi.waitFor(() => expect(readPluginEnginePool(ENGINE)?.accounts.find(account => account.id === 'default')?.lastConfirmedIdentity)
      .toBe('me@example.com'));
    h.login.mockImplementationOnce(async () => {
      h.status.set('default', { state: 'signed-in', identity: { email: 'other@example.com' }, plan: 'Other' });
      return { ok: true };
    });
    await expect(runPluginEngineAccountCommand({ action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'k1', methodId: 'api-key', secret: 'sk' }))
      .rejects.toThrow('account_mismatch');

    const view = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    expect(view.accounts.find(account => account.id === 'default')?.plan).toBeUndefined();
    expect(view.accounts.find(account => account.id === 'default')).toMatchObject({
      identity: 'me@example.com', signedInIdentity: 'other@example.com', authIssue: 'account-mismatch', status: 'signed-out',
    });

    h.login.mockClear();
    await expect(runPluginEngineAccountCommand({ action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'k2', methodId: 'api-key', secret: 'sk' }))
      .rejects.toThrow('account_signed_in_elsewhere');
    expect(h.login).not.toHaveBeenCalled();

    h.status.set('default', { state: 'signed-out' });
    h.login.mockImplementationOnce(async () => {
      h.status.set('default', { state: 'signed-in', identity: { email: 'me@example.com' } });
      return { ok: true };
    });
    const after = await runPluginEngineAccountCommand({ action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'k3', methodId: 'api-key', secret: 'sk' });
    expect(after.accounts.find(account => account.id === 'default')).toMatchObject({ identity: 'me@example.com', status: 'ready' });
    expect(after.accounts.find(account => account.id === 'default')?.authIssue).toBeUndefined();
    expect(after.accounts.find(account => account.id === 'default')?.plan).toBeUndefined();
  });

  it('cancels during the sign-in status pre-read without starting plugin login', async () => {
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => account.id === 'default'
        ? { ...account, lastConfirmedIdentity: 'me@example.com' } : account),
    }));
    h.status.set('default', { state: 'signed-in', identity: { email: 'me@example.com' } });
    const probe = vi.mocked((await import('../../cindy-brain/pluginHarnesses.js')).readPluginHarnessAccountStatus);
    let releaseProbe: (() => void) | undefined;
    let probeStarted: (() => void) | undefined;
    const started = new Promise<void>(resolve => { probeStarted = resolve; });
    const held = new Promise<void>(resolve => { releaseProbe = resolve; });
    probe.mockImplementationOnce(async () => {
      probeStarted?.();
      await held;
      return h.status.get('default')!;
    });
    const login = runPluginEngineAccountCommand({ action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'slow', methodId: 'api-key' });
    await started;
    const cancel = runPluginEngineAccountCommand({ action: 'cancel', providerId: PROVIDER, loginKey: 'slow' });
    releaseProbe?.();
    await expect(login).rejects.toThrow('login_cancelled');
    await cancel;
    expect(h.login).not.toHaveBeenCalled();
  });

  it('keeps a handed-off task on its new account when its taken-out provider was merged back', async () => {
    const S = `${PROVIDER}~ab12cd34`;
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, providers: { ab12cd34: { strategy: 'expiring' } }, placement: { [A]: 'ab12cd34' } }));
    const lease = await acquirePluginEngineAccount(S, undefined, ['task:t1']);
    expect(lease!.accountId).toBe(A);
    await lease!.bind(['task:t1', 'native:native-1']);
    lease!.release();
    await updatePluginEnginePool(ENGINE, pool => ({
      strategy: pool.strategy,
      accounts: pool.accounts.map(account => account.id === A ? { ...account, paused: true } : account),
    }));
    const deps = {
      readSession: async () => ({ status: 'active', providerId: S, agentKind: 'acp', model: null, sdkSessionId: 'native-1' }),
      isRunning: () => false,
      rebuild: async (_id: string, assertCurrent: () => void) => { assertCurrent(); },
    };
    expect(await preparePluginEngineAccountForSend('t1', deps)).toBe(true);
    const next = await acquirePluginEngineAccount(S, undefined, ['task:t1'], { resuming: false });
    expect(next).toMatchObject({ accountId: B, pinned: true });
  });

  it('lets the other directory of a login added twice take tasks when one is paused, and counts their load once', async () => {
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'same-login' });
    h.status.set(B, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'same-login' });
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => account.id === A ? { ...account, paused: true } : account),
    }));
    const lease = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1']);
    expect(lease!.accountId).toBe(B);
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: false, limit: 1, limitSet: true as const })),
    }));
    await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:t2'])).rejects.toThrow('SUBSCRIPTION_ACCOUNTS_FULL');
  });

  it('starts the engine default model on accounts that list their own models, and matches named models', async () => {
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['deepseek-chat'] });
    h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' }, models: ['deepseek-reasoner'] });
    const lease = await acquirePluginEngineAccount(PROVIDER, 'default', ['task:t1']);
    expect([A, B]).toContain(lease!.accountId);
    lease!.release();
    expect((await acquirePluginEngineAccount(PROVIDER, 'deepseek-reasoner', ['task:t2']))!.accountId).toBe(B);
  });

  it('reports a confirmed start rejection before starting the native plugin when every ready account excludes the model', async () => {
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['other'] });
    h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' }, models: ['another'] });
    const start = vi.fn();
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
    await expect(agent.startSession({ providerId: PROVIDER, sessionId: 'model-unavailable', model: 'missing', workingDir: '/w' }))
      .rejects.toMatchObject({ name: 'AgentStartupStoppedError', code: 'PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE', message: 'No subscription account is available' });
    expect(start).not.toHaveBeenCalled();
    expect(readPluginEngineBinding(ENGINE, 'task:model-unavailable')).toBeUndefined();
  });

  it.each(['quota with reset', 'quota without reset', 'cooling', 'login', 'verification', 'mixed', 'unknown', 'empty', 'mismatch and verification', 'login and cooling'] as const)(
    'preserves confirmed %s evidence at first plugin startup', async scenario => {
      const model = 'gemini-4-neon';
      const now = Date.now();
      const firstRetry = now + 120_000;
      h.harnesses[0]!.reportsUsage = true;
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool, accounts: pool.accounts.map(account => ({
          ...account, paused: account.id === 'default' || scenario === 'empty',
          ...(scenario === 'mismatch and verification' ? { reloginIdentity: 'expected@example.test' } : {}),
        })),
      }));
      for (const id of [A, B]) {
        const until = id === B ? firstRetry : firstRetry + 60_000;
        if (scenario.startsWith('quota')) {
          h.usage.set(id, { updatedAt: now, windows: [{ label: 'weekly', models: [model], remainingPercent: 0,
            ...(id === B || scenario === 'quota with reset' ? { resetsAt: until } : {}) }] });
        } else if (scenario === 'cooling' || scenario === 'login and cooling') {
          (h.cooling[ENGINE] ??= {})[id] = { [`model:${model}`]: until };
          if (scenario === 'login and cooling') h.status.set(id, { state: 'signed-out' });
        } else if (scenario === 'login' || (scenario === 'mixed' && id === A)) {
          h.status.set(id, { state: 'signed-out' });
        } else if (scenario === 'unknown') {
          h.status.delete(id);
        } else {
          h.status.set(id, { state: 'signed-in', identity: { email: 'actual@example.test' }, verification: { url: 'https://example.test/verify' } });
        }
      }
      resetPluginEngineAccountsRuntimeForTests();
      const start = vi.fn();
      const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
      const reason = scenario.startsWith('quota') ? 'quota' : scenario;
      let message = 'No subscription account is available';
      if (['quota', 'cooling', 'login', 'verification'].includes(reason)) {
        const reset = scenario === 'cooling' || scenario === 'quota with reset' ? `\nresetAtMs=${firstRetry}` : '';
        message = `[PLUGIN_ENGINE_POOL_UNAVAILABLE] ${reason}${reset}\nCause: Error: ${message}`;
      }
      await expect(agent.startSession({ providerId: PROVIDER, sessionId: 'first-send', model, workingDir: '/w' }))
        .rejects.toMatchObject({ name: 'AgentStartupStoppedError', message });
      expect(start).not.toHaveBeenCalled();
    });

  describe('startup reasons around the hidden signed-out default account', () => {
    const model = 'gemini-synthetic-helium';
    const generic = 'No subscription account is available';
    const arrange = async (ids: string[], reasons: Record<string, 'cooling' | 'verification' | 'quota' | 'login'>, paused: string[] = []) => {
      const until = Date.now() + 120_000;
      h.harnesses[0]!.reportsUsage = true;
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool, accounts: pool.accounts.filter(account => ids.includes(account.id))
          .map(account => ({ ...account, paused: paused.includes(account.id) })),
      }));
      for (const [id, reason] of Object.entries(reasons)) {
        h.usage.set(id, { updatedAt: Date.now(), windows: [{ label: 'weekly', models: [model], remainingPercent: reason === 'quota' ? 0 : 100, resetsAt: until }] });
        if (reason === 'cooling') (h.cooling[ENGINE] ??= {})[id] = { [`model:${model}`]: until };
        if (reason === 'login') h.status.set(id, { state: 'signed-out' });
        if (reason === 'verification') h.status.set(id, {
          state: 'signed-in', identity: { email: `${reason}@example.test` }, verification: { url: 'https://example.test/verify' },
        });
      }
      resetPluginEngineAccountsRuntimeForTests();
      const explained = (reason: string) => `[PLUGIN_ENGINE_POOL_UNAVAILABLE] ${reason}`
        + (reason === 'cooling' || reason === 'quota' ? `\nresetAtMs=${until}` : '') + `\nCause: Error: ${generic}`;
      return { explained };
    };
    const startMessage = async () => {
      const start = vi.fn();
      const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
      const error = await agent.startSession({ providerId: PROVIDER, sessionId: 'hidden-default', model, workingDir: '/w' })
        .then(() => { throw new Error('unexpected start'); }, (failure: Error) => failure);
      expect(error).toBeInstanceOf(AgentStartupStoppedError);
      expect(start).not.toHaveBeenCalled();
      expect(readPluginEngineBinding(ENGINE, 'task:hidden-default')).toBeUndefined();
      expect(error.message).not.toMatch(/example\.|https?:|cindy-|default/);
      return error.message;
    };
    const visible = async () => (await readPluginEnginePoolView(PROVIDER)).accounts.map(account => account.id);

    it.each(['cooling', 'verification', 'login'] as const)('explains %s on the only visible account', async reason => {
      const { explained } = await arrange(['default', A], { [A]: reason });
      expect(await startMessage()).toBe(explained(reason));
      expect(await visible()).toEqual([A]);
    });

    it('leaves a quota failure generic so provider groups do not cool the computer', async () => {
      await arrange(['default', A], { [A]: 'quota' });
      const message = await startMessage();
      expect(message).toBe(generic);
      expect(decideProviderGroupFailure({ message }, 'start')).toMatchObject({ action: 'switch', cool: false });
    });

    it('explains a reason shared by every visible account', async () => {
      const { explained } = await arrange(['default', A, B], { [A]: 'cooling', [B]: 'cooling' });
      expect(await startMessage()).toBe(explained('cooling'));
    });

    it('stays generic when visible accounts have different reasons', async () => {
      await arrange(['default', A, B], { [A]: 'cooling', [B]: 'verification' });
      expect(await startMessage()).toBe(generic);
      expect(await visible()).toEqual([A, B]);
    });

    it('still asks for login when the hidden account is the only candidate left', async () => {
      const { explained } = await arrange(['default', A], {}, [A]);
      expect(await startMessage()).toBe(explained('login'));
    });

    it.each(['known identity', 'task binding'] as const)('counts a signed-out default account kept visible by its %s', async evidence => {
      await arrange(['default', A], { [A]: 'cooling' });
      if (evidence === 'task binding') await writePluginEngineBindings(ENGINE, ['task:other'], 'default', PROVIDER);
      else await updatePluginEnginePool(ENGINE, pool => ({
        ...pool, accounts: pool.accounts.map(account => account.id === 'default' ? { ...account, lastConfirmedIdentity: 'old@example.test' } : account),
      }));
      expect(await startMessage()).toBe(generic);
      expect(await visible()).toEqual(['default', A]);
    });

    it('keeps the explanation without a default account', async () => {
      const { explained } = await arrange([A], { [A]: 'verification' });
      expect(await startMessage()).toBe(explained('verification'));
    });

    it('leaves a lone cooling account selectable without a default account', async () => {
      await arrange([A], { [A]: 'cooling' });
      const lease = await acquirePluginEngineAccount(PROVIDER, model, ['task:single']);
      expect(lease?.accountId).toBe(A);
      lease?.release();
    });
  });

  it('keeps the original login taking tasks when the plugin cannot report it', async () => {
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id === 'default') }));
    h.status.delete('default');
    const lease = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1']);
    expect(lease).toMatchObject({ accountId: 'default', accountDir: undefined });
  });

  it('leaves engines whose plugin does not keep accounts apart to start as before', async () => {
    h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [] } }];
    expect(await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1'])).toBeNull();
  });

  it('reads assignable signed-in account usages for shared plugin engines without leaking identity', async () => {
    const now = Date.now();
    h.usage.clear();
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    h.status.set('default', { state: 'signed-in', identity: { email: 'default@example.com' } });
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' } });
    h.status.set(B, { state: 'signed-out', identity: { email: 'b@example.com' } });
    h.usage.set('default', { updatedAt: now, windows: [{ label: 'Gemini Models · weekly', remainingPercent: 80, windowMinutes: 10_080 }] });
    h.usage.set(A, { updatedAt: now, windows: [{ label: 'Gemini Models · weekly', remainingPercent: 50, windowMinutes: 10_080 }] });
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(account => account.id === 'default' ? { ...account, paused: true } : account),
    }));

    const pooled = await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(pooled).toEqual([{ usage: h.usage.get(A), routing: { admissible: true, coolingScopes: {}, supportedModels: undefined } }]);
    expect(JSON.stringify(pooled)).not.toContain('example.com');

    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, accounts: undefined }];
    expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([]);
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(account => account.id === 'default' ? { ...account, paused: false } : account),
    }));
    expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([{ usage: h.usage.get('default') }]);

    h.harnesses = [{ ...h.harnesses[0], reportsUsage: undefined }];
    expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toBe('unsupported');
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, availability: { state: 'unavailable' } }];
    expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([]);
  });

  it('rereads an account usage at once when a turn reports its quota used up', async () => {
    const now = Date.now();
    const weekly = (remainingPercent: number) => ({
      updatedAt: now, windows: [{ label: 'Weekly', remainingPercent, windowMinutes: 10_080 }],
    });
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    h.usage.set(A, weekly(60));
    const remainingOfA = async () => {
      const readings = await readPluginEnginePoolAccountUsages(PROVIDER);
      if (!Array.isArray(readings)) throw new Error('usage unsupported');
      return readings.find(reading => reading.usage?.windows?.[0]?.label === 'Weekly')?.usage?.windows?.[0]?.remainingPercent;
    };
    expect(await remainingOfA()).toBe(60);

    h.usage.set(A, weekly(0));
    const lease = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['task:quota'], { routedAccountId: A });
    lease!.observeFailure({ message: 'used up', usageLimit: true, usageResetAt: now + 3_600_000 }, 'gemini-4-neon', 'run');
    lease!.release();

    expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, expect.stringMatching(new RegExp(`${A}$`)));
    await vi.waitFor(async () => expect(await remainingOfA()).toBe(0));
  });

  it('projects the dispatch cooldown and model catalog without exposing account identity', async () => {
    const now = Date.now();
    const gemini = 'gemini-4-neon';
    const opus = 'claude-opus-4-6-thinking';
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, strategy: 'order',
      accounts: pool.accounts.map(account => account.id === 'default' ? { ...account, paused: true } : account),
    }));
    h.status.set(A, { state: 'signed-in', models: [gemini, opus], fingerprint: 'private-a' });
    h.status.set(B, { state: 'signed-in', models: [gemini, opus], fingerprint: 'private-b' });
    for (const [id, depleted] of [[A, opus], [B, gemini]]) {
      h.usage.set(id, { updatedAt: now, windows: [gemini, opus].map(model => ({
        label: 'Weekly', remainingPercent: model === depleted ? 0 : 90, resetsAt: now + 86_400_000, models: [model],
      })) });
    }
    const until = now + 120_000;
    h.cooling = { [ENGINE]: { [B]: { '': until } } };
    resetPluginEngineAccountsRuntimeForTests();
    const readings = await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(readings).toMatchObject([
      { usage: h.usage.get(A), routing: { supportedModels: [gemini, opus], coolingScopes: {} } },
      { usage: h.usage.get(B), routing: { supportedModels: [gemini, opus], coolingScopes: { '': until } } },
    ]);
    expect(JSON.stringify(readings)).not.toMatch(/private-[ab]/);
    const geminiLease = await acquirePluginEngineAccount(PROVIDER, gemini, ['task:gemini']);
    expect(geminiLease?.accountId).toBe(A);
    geminiLease?.release();
    await expect(acquirePluginEngineAccount(PROVIDER, opus, ['task:opus'])).rejects.toThrow('No subscription account is available');

    await vi.waitFor(() => {
      expect(readPluginEnginePool(ENGINE)?.accounts.find(account => account.id === B)?.lastConfirmedAccountKey).toBeTruthy();
    });
    h.status.set(B, { state: 'signed-in', models: [gemini, opus], fingerprint: 'private-a' });
    resetPluginEngineAccountsRuntimeForTests();
    expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toHaveLength(1);
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(account => account.id === B
        ? { ...account, lastConfirmedAccountKey: undefined, reloginAccountKey: undefined } : account),
    }));
    resetPluginEngineAccountsRuntimeForTests();
    const duplicateReadings = await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(duplicateReadings).toMatchObject([
      { routing: { coolingScopes: {} } },
      { routing: { coolingScopes: {} } },
    ]);
    const opusLease = await acquirePluginEngineAccount(PROVIDER, opus, ['task:opus']);
    expect(opusLease?.accountId).toBe(B);
    opusLease?.release();
  });

  it('detects immediate switch eligibility for native-only and pre-pool default plugin engine tasks', async () => {
    await writePluginEngineBindings(ENGINE, ['native:native-only'], A, PROVIDER);
    const leaseA = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['native:native-only'], { resuming: true });
    leaseA!.observeFailure({ message: 'Individual quota reached', usageLimit: true, usageResetAt: Date.now() + 3_600_000 }, 'gemini-4-neon', 'run');
    leaseA!.release();

    const nativeOnlyRow = { status: 'active', providerId: PROVIDER, agentKind: 'acp', model: 'gemini-4-neon', sdkSessionId: 'native-only' };
    expect(await canSwitchPluginEngineTaskAccount('task-without-task-key', async () => nativeOnlyRow)).toBe(true);

    resetPluginEngineAccountsRuntimeForTests();
    h.status.set('default', { state: 'signed-in', identity: { email: 'orig@example.com' } });
    await writePluginEngineBindings(ENGINE, ['native:pre-pool-temp'], 'default', PROVIDER);
    const pinnedDefault = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['native:pre-pool-temp'], { resuming: true });
    pinnedDefault!.observeFailure({ message: 'Individual quota reached', usageLimit: true, usageResetAt: Date.now() + 3_600_000 }, 'gemini-4-neon', 'run');
    pinnedDefault!.release();
    const prePoolRow = { status: 'active', providerId: PROVIDER, agentKind: 'acp', model: 'gemini-4-neon', sdkSessionId: 'unbound-pre-pool' };
    expect(await canSwitchPluginEngineTaskAccount('pre-pool-task', async () => prePoolRow)).toBe(true);
  });

  it('hands off same-account remote Agent plugin engine tasks when blocked, paused, or removed, and degrades safely', async () => {
    await writePluginEngineBindings(ENGINE, ['native:remote-native-1'], A, PROVIDER);
    const leaseA = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['native:remote-native-1'], { resuming: true });
    leaseA!.observeFailure({ message: 'Individual quota reached', usageLimit: true, usageResetAt: Date.now() + 3_600_000 }, 'gemini-4-neon', 'run');
    leaseA!.release();

    let remoteOffered = true;
    const executorHarnesses = [...h.harnesses];
    const invokeRemote = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const query = args[0] as { providerId: string; nativeSessionId?: string; model?: string };
      const prev = h.harnesses;
      h.harnesses = executorHarnesses;
      try {
        const result = await readPluginEngineSessionAccount(query.providerId, query, {
          remote: true,
          ownComputer: true,
          isRemoteOffered: () => remoteOffered,
        });
        return { ok: true, result };
      } finally {
        h.harnesses = prev;
      }
    });

    h.harnesses = [];
    const remoteRow = {
      status: 'active',
      providerId: PROVIDER,
      agentKind: 'acp',
      model: 'gemini-4-neon',
      sdkSessionId: 'remote-native-1',
      agentDeviceId: 'own-mac-mini',
    };
    const rebuild = vi.fn(async (_id: string, assertCurrent: () => void) => { assertCurrent(); });
    const deps = { readSession: async () => remoteRow, isRunning: () => false, rebuild, invokeRemote };

    expect(await canSwitchPluginEngineTaskAccount('remote-t1', deps.readSession, invokeRemote)).toBe(true);
    const firstReply = await invokeRemote.mock.results[0].value;
    expect(JSON.stringify(firstReply.result)).not.toContain('example.com');
    expect(await preparePluginEngineAccountForSend('remote-t1', deps)).toBe(true);
    expect(rebuild).toHaveBeenCalledOnce();

    remoteOffered = false;
    expect(await canSwitchPluginEngineTaskAccount('remote-t1', deps.readSession, invokeRemote)).toBe(false);
    expect(await preparePluginEngineAccountForSend('remote-t1', deps)).toBe(false);
    expect(rebuild).toHaveBeenCalledOnce();
    remoteOffered = true;

    h.harnesses = executorHarnesses;
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts
        .filter(account => account.id !== A)
        .map(account => account.id === B ? { ...account, paused: true } : account),
    }));
    h.harnesses = [];
    expect(await canSwitchPluginEngineTaskAccount('remote-t1', deps.readSession, invokeRemote)).toBe(false);
    await expect(preparePluginEngineAccountForSend('remote-t1', deps)).rejects.toThrow('No subscription account is available');
    expect(rebuild).toHaveBeenCalledOnce();

    h.harnesses = executorHarnesses;
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(account => account.id === B ? { ...account, paused: false } : account),
    }));
    h.harnesses = [];
    expect(await preparePluginEngineAccountForSend('remote-t1', deps)).toBe(true);
    expect(rebuild).toHaveBeenCalledTimes(2);

    const guestRow = { ...remoteRow, agentDeviceId: 'share:share-1' };
    const sshRow = { ...remoteRow, agentDeviceId: null, remoteHostId: 'ssh-host' };
    expect(await preparePluginEngineAccountForSend('guest-t', { ...deps, readSession: async () => guestRow })).toBe(false);
    expect(await preparePluginEngineAccountForSend('ssh-t', { ...deps, readSession: async () => sshRow })).toBe(false);
    const oldHostInvoke = vi.fn(async () => ({ ok: false }));
    expect(await canSwitchPluginEngineTaskAccount('remote-t1', deps.readSession, oldHostInvoke)).toBe(false);
    expect(await preparePluginEngineAccountForSend('remote-t1', { ...deps, invokeRemote: oldHostInvoke })).toBe(false);
  });

  it('probes the bound account provider before a remote handoff', async () => {
    await writePluginEngineBindings(ENGINE, ['task:remote-t1'], A, PROVIDER);
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      providers: { ab12cd34: { strategy: 'order' } },
      placement: { [A]: 'ab12cd34' },
      accounts: pool.accounts.map(account => account.id === A ? { ...account, paused: true } : account),
    }));
    const keys = { sessionId: 'remote-t1', model: 'gemini-4-neon' };
    const options = { remote: true, ownComputer: true, isRemoteOffered: () => true };
    const isolated = await readPluginEngineSessionAccount(PROVIDER, keys, options);
    expect(isolated).toEqual({ providerId: PROVIDER, state: 'unavailable' });
    expect(await readPluginEngineSessionAccount(PROVIDER, keys))
      .toMatchObject({ state: 'bound', account: { paused: true, switchAvailable: false } });
    await expect(acquirePluginEngineAccount(PROVIDER, keys.model, ['task:remote-t1'], { resuming: false }))
      .rejects.toThrow('No subscription account is available');

    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, placement: { [A]: 'ab12cd34', [B]: 'ab12cd34' } }));
    expect(await readPluginEngineSessionAccount(PROVIDER, keys, options))
      .toEqual({ providerId: PROVIDER, state: 'unavailable' });

    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, placement: {} }));
    const available = await readPluginEngineSessionAccount(PROVIDER, keys, options);
    expect(available).toMatchObject({ state: 'bound', account: { paused: true, switchAvailable: true } });
    const lease = await acquirePluginEngineAccount(PROVIDER, keys.model, ['task:remote-t1'], { resuming: false });
    expect(lease?.accountId).toBe(B);
    lease?.release();
  });

  it('clears obsolete model cooldowns when fresh quota shows headroom, while keeping stale/low-headroom/account-wide cooldowns', async () => {
    const now = Date.now();
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, strategy: 'order' }));
    h.cooling = {
      [ENGINE]: {
        [A]: { 'model:gemini-4-neon': now + 86_400_000, 'claude:opus': now + 86_400_000 },
        [B]: { '': now + 120_000 },
      },
    };
    resetPluginEngineAccountsRuntimeForTests();
    const recoveredUsage = {
      updatedAt: now + 1_000,
      windows: [
        { label: 'Gemini · 5h', remainingPercent: 100, resetsAt: now + 3_600_000, models: ['gemini-4-neon'] },
        { label: 'Gemini · weekly', remainingPercent: 100, resetsAt: now + 604_800_000, models: ['gemini-4-neon'] },
        { label: 'Claude · weekly', remainingPercent: 2, resetsAt: now + 86_400_000, models: ['claude-opus-5-5'] },
      ],
    };
    h.usage.set(B, {
      updatedAt: now + 1_000,
      windows: [{ label: 'Gemini · 5h', remainingPercent: 100, resetsAt: now + 3_600_000, models: ['gemini-4-neon'] }],
    });

    const olderUsage = { ...recoveredUsage, updatedAt: now - 5_000 };
    h.usageFallback.set(A, olderUsage);
    for (const probe of [undefined, null, olderUsage]) {
      if (probe !== undefined) h.usage.set(A, probe);
      const view = await readPluginEnginePoolView(PROVIDER, undefined, true);
      expect(view.accounts.find(account => account.id === A)?.usage?.plugin).toEqual(olderUsage);
      expect(listPluginEnginePoolSources(PROVIDER, 'gemini-4-neon')).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: A, usable: false }),
      ]));
      expect(h.clearCooling).not.toHaveBeenCalled();
    }

    h.usage.set(A, recoveredUsage);
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.clearCooling).toHaveBeenCalledWith(ENGINE, A, ['model:gemini-4-neon']);
    expect(h.clearCooling).not.toHaveBeenCalledWith(ENGINE, B, expect.anything());
    expect(listPluginEnginePoolSources(PROVIDER, 'gemini-4-neon')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: A, usable: true }),
      expect.objectContaining({ id: B, usable: false }),
    ]));
    expect(listPluginEnginePoolSources(PROVIDER, 'claude-opus-5-5')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: A, usable: false }),
    ]));

    const lease = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['task:t1']);
    expect(lease?.accountId).toBe(A);
    const limitAt = Date.now();
    lease!.observeFailure({ message: 'used up', usageLimit: true, usageResetAt: limitAt + 3_600_000 }, 'gemini-4-neon', 'run');
    lease!.release();
    h.clearCooling.mockClear();
    h.usage.set(A, {
      updatedAt: limitAt - 5_000,
      windows: [{ label: 'Gemini · 5h', remainingPercent: 100, resetsAt: limitAt + 3_600_000, models: ['gemini-4-neon'] }],
    });
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.clearCooling).not.toHaveBeenCalled();
    expect(listPluginEnginePoolSources(PROVIDER, 'gemini-4-neon')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: A, usable: false }),
    ]));
    h.usage.set(A, {
      updatedAt: limitAt + 5_000,
      windows: [{ label: 'Gemini · 5h', remainingPercent: 100, resetsAt: limitAt + 3_600_000, models: ['gemini-4-neon'] }],
    });
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.clearCooling).toHaveBeenCalledWith(ENGINE, A, ['model:gemini-4-neon']);
    expect(listPluginEnginePoolSources(PROVIDER, 'gemini-4-neon')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: A, usable: true }),
    ]));
  });

  it('shows a truncated quota report but does not let it clear a cooldown', async () => {
    const now = Date.now();
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    h.cooling = { [ENGINE]: { [A]: { 'model:gemini-4-neon': now + 86_400_000 } } };
    resetPluginEngineAccountsRuntimeForTests();
    const complete = {
      updatedAt: now + 1_000,
      windows: [{ label: 'Gemini · 5h', remainingPercent: 100, resetsAt: now + 3_600_000, models: ['gemini-4-neon'] }],
    };
    const truncated = { ...complete, windowsTruncated: true as const };
    h.usage.set(A, truncated);
    const view = await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(view.accounts.find(account => account.id === A)?.usage?.plugin).toEqual(truncated);
    expect(h.clearCooling).not.toHaveBeenCalled();

    h.usage.set(A, complete);
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.clearCooling).toHaveBeenCalledWith(ENGINE, A, ['model:gemini-4-neon']);
  });

  it('invalidates cached quota on sign-out without resetting backoff on repeated signed-out reads', async () => {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Quota', remainingPercent: 80 }] });
    const before = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    expect(before.accounts.find(account => account.id === A)?.usage).toEqual({
      plugin: expect.objectContaining({ windows: [expect.objectContaining({ remainingPercent: 80 })] }),
    });
    h.invalidateUsage.mockClear();

    h.status.set(A, { state: 'signed-out' });
    const after = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: A });
    expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, expect.stringContaining(A));
    expect(after.accounts.find(account => account.id === A)).toMatchObject({ status: 'signed-out' });
    expect(after.accounts.find(account => account.id === A)?.usage).toBeUndefined();

    h.usage.set(A, null);
    h.invalidateUsage.mockClear();
    const repeated = await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(repeated.accounts.find(account => account.id === A)?.usage).toBeUndefined();
    expect(h.invalidateUsage).not.toHaveBeenCalled();
  });

  it('shows a newly discovered verification challenge even if the quota probe returns cached usage', async () => {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    const quota = { updatedAt: Date.now(), windows: [{ label: 'Quota', remainingPercent: 80 }] };
    h.usage.set(A, quota);
    h.usageFallback.set(A, quota);
    const before = await readPluginEnginePoolView(PROVIDER);
    expect(before.accounts.find(account => account.id === A)).toMatchObject({ usage: { plugin: quota } });

    const url = 'https://example.com/verify';
    const readQuota = h.usage.get.bind(h.usage);
    const usageProbe = vi.spyOn(h.usage, 'get').mockImplementation(id => {
      if (id !== A) return readQuota(id);
      h.status.set(A, { state: 'signed-in', verification: { url } });
      return null;
    });
    try {
      const after = await readPluginEnginePoolView(PROVIDER, undefined, true);
      const account = after.accounts.find(entry => entry.id === A);
      expect(account).toMatchObject({ status: 'unavailable', authIssue: 'verification-required', verificationUrl: url });
      expect(account?.usage).toBeUndefined();
      expect(listPluginEnginePoolSources(PROVIDER, 'gemini-4-neon')?.find(source => source.id === A)?.usable).toBe(false);
    } finally {
      usageProbe.mockRestore();
    }
  });

  it('does not lock out the sole unpaused plugin account with cooling when siblings are paused', async () => {
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(account => ({ ...account, paused: account.id !== A })),
    }));
    h.cooling = { [ENGINE]: { [A]: { '': Date.now() + 60_000 } } };
    const solo = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', []);
    expect(solo?.accountId).toBe(A);
    solo?.release();

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(account => account.id === B ? { ...account, paused: false } : account),
    }));
    const failover = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', []);
    expect(failover?.accountId).toBe(B);
    failover?.release();
  });

  it('distinguishes emptied pooled plugin providers from unpooled or removed providers in listPluginEnginePoolSources', async () => {
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      providers: { ab12cd34: { strategy: 'order' } },
      placement: { default: 'ab12cd34', [A]: 'ab12cd34', [B]: 'ab12cd34' },
    }));
    expect(listPluginEnginePoolSources(PROVIDER)).toEqual([]);
    expect(listPluginEnginePoolSources(`${PROVIDER}~ab12cd34`)?.map(item => item.id)).toEqual(['default', A, B]);
    expect(listPluginEnginePoolSources(`${PROVIDER}~deadbeef`)).toBeNull();

    h.harnesses = [{
      key: 'legacy:acp',
      ghostId: 'legacy',
      harnessId: 'acp',
      name: 'Legacy',
      protocol: 'acp',
      availability: { state: 'available' },
    }];
    expect(listPluginEnginePoolSources('acp-plugin:legacy:acp')).toBeNull();
  });

  it('preserves empty reported model sets, notifies on first explicit model report, and ignores order-only model diffs', async () => {
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(entry =>
        entry.id === A ? { ...entry, lastConfirmedIdentity: 'a@example.com' } : entry,
      ),
    }));
    const firstReportEvents: Array<{ providerId: string; change?: string }> = [];
    const offFirst = onPluginEngineAccountsChanged((providerId, change) => {
      firstReportEvents.push({ providerId, ...(change ? { change } : {}) });
    });
    try {
      h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: [] });
      h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' }, models: ['gemini-4-neon', 'claude-sonnet-4-6'] });
      await runPluginEngineAccountCommand(parseSubscriptionAccountCommand({ action: 'read', providerId: PROVIDER }, true));
      expect(firstReportEvents.some(item => item.providerId === PROVIDER && !item.change)).toBe(true);
    } finally {
      offFirst();
    }

    const initial = listPluginEnginePoolSources(PROVIDER, 'gemini-4-neon');
    const slotA = initial?.find(item => item.id === A);
    const slotB = initial?.find(item => item.id === B);
    expect(slotA?.supportedModelIds).toEqual(new Set());
    expect(slotA?.usable).toBe(false);
    expect(slotB?.supportedModelIds).toEqual(new Set(['gemini-4-neon', 'claude-sonnet-4-6']));
    expect(slotB?.usable).toBe(true);

    const events: Array<{ providerId: string; change?: string }> = [];
    const off = onPluginEngineAccountsChanged((providerId, change) => {
      events.push({ providerId, ...(change ? { change } : {}) });
    });
    try {
      h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' }, models: ['claude-sonnet-4-6', 'gemini-4-neon'] });
      await runPluginEngineAccountCommand(parseSubscriptionAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: B }, true));
      expect(events).toEqual([]);

      h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['gemini-4-neon'] });
      await runPluginEngineAccountCommand(parseSubscriptionAccountCommand({ action: 'read', providerId: PROVIDER, retryStatus: A }, true));
      expect(events).toEqual([{ providerId: PROVIDER }]);
      expect(listPluginEnginePoolSources(PROVIDER, 'gemini-4-neon')?.find(item => item.id === A)?.usable).toBe(true);
    } finally {
      off();
    }
  });

  it('probes cold/expired non-default plugin accounts on demand (including slow >2s reads and sole-account cooling) without waking paused siblings', async () => {
    vi.useFakeTimers();
    try {
      const readStatusSpy = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
      readStatusSpy.mockClear();

      const extractedProvider = `${PROVIDER}~ab12cd34`;
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool,
        accounts: pool.accounts.map(account => account.id === 'default' ? { ...account, paused: true } : account),
        providers: { ab12cd34: { strategy: 'order' } },
        placement: { [A]: 'ab12cd34' },
      }));
      resetPluginEngineAccountsRuntimeForTests();

      h.cooling = { [ENGINE]: { [A]: { '': Date.now() + 60_000 } } };
      let resolveSlowA!: (value: { state: 'signed-in'; identity: { email: string }; models: string[] }) => void;
      readStatusSpy.mockImplementationOnce(
        () => new Promise(resolve => { resolveSlowA = resolve; }),
      );

      await expect(probeLocalPluginEngineCandidateAvailable(extractedProvider, 'gemini-4-neon', undefined, { mode: 'cached' }))
        .resolves.toEqual({ available: false, pending: true });
      const pendingAvailable = checkLocalPluginEngineCandidateAvailable(extractedProvider, 'gemini-4-neon');
      await vi.advanceTimersByTimeAsync(2_100);
      resolveSlowA({ state: 'signed-in', identity: { email: 'a@example.com' }, models: ['gemini-4-neon'] });
      await expect(pendingAvailable).resolves.toBe(true);
      expect(readStatusSpy).toHaveBeenCalledTimes(1);
      await expect(checkLocalPluginEngineCandidateAvailable(extractedProvider, 'gemini-4-neon')).resolves.toBe(true);
      expect(listPluginEnginePoolSources(extractedProvider, 'gemini-4-neon')?.[0]?.usable).toBe(false);
      await expect(checkLocalPluginEngineCandidateAvailable(extractedProvider, 'gemini-4-neon', A)).resolves.toBe(false);
      await expect(acquirePluginEngineAccount(extractedProvider, 'gemini-4-neon', ['task:pinned-cool'], {
        routedAccountId: A,
        dryRun: true,
      })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
      await expect(acquirePluginEngineAccount(extractedProvider, 'gemini-4-neon', ['task:pool-cool'], {
        dryRun: true,
      })).resolves.toBeNull();
      expect(readStatusSpy).toHaveBeenCalledTimes(1);
      h.cooling = {};

      await expect(checkLocalPluginEngineCandidateAvailable(PROVIDER, 'gemini-4-neon', 'default')).resolves.toBe(false);
      await expect(checkLocalPluginEngineCandidateAvailable(`${PROVIDER}~deadbeef`, 'gemini-4-neon')).resolves.toBe(false);
      expect(readStatusSpy).toHaveBeenCalledTimes(1);

      h.status.set(B, { state: 'signed-out' });
      await warmPluginEnginePoolAccounts(PROVIDER);
      expect(readStatusSpy).toHaveBeenCalledTimes(2);
      await expect(checkLocalPluginEngineCandidateAvailable(PROVIDER, 'gemini-4-neon', B)).resolves.toBe(false);
      expect(readStatusSpy).toHaveBeenCalledTimes(2);

      expect(listPluginEnginePoolSources(extractedProvider)?.[0]?.supportedModelIds).toEqual(new Set(['gemini-4-neon']));
      h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' }, models: ['gemini-4-neon'] });
      await vi.advanceTimersByTimeAsync(61_000);
      expect(listPluginEnginePoolSources(extractedProvider)?.[0]?.supportedModelIds).toBeUndefined();
      await expect(checkLocalPluginEngineCandidateAvailable(PROVIDER, 'gemini-4-neon', B)).resolves.toBe(true);
      expect(readStatusSpy).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(61_000);
      let resolveSlowStalePositiveB!: (value: { state: 'signed-in'; identity: { email: string }; models: string[] }) => void;
      readStatusSpy.mockImplementationOnce(
        () => new Promise(resolve => { resolveSlowStalePositiveB = resolve; }),
      );
      const slowStalePositiveProbe = probeLocalPluginEngineCandidateAvailable(PROVIDER, 'gemini-4-neon', B, { mode: 'budget' });
      await vi.advanceTimersByTimeAsync(2_050);
      await expect(slowStalePositiveProbe).resolves.toEqual({ available: true, pending: false });
      resolveSlowStalePositiveB({ state: 'signed-in', identity: { email: 'b@example.com' }, models: ['gemini-4-neon'] });
      await Promise.resolve();

      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool,
        accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
        providers: undefined,
        placement: undefined,
      }));
      resetPluginEngineAccountsRuntimeForTests();
      let resolveSlowDefault!: (value: { state: 'signed-in'; identity: { email: string } }) => void;
      readStatusSpy.mockImplementationOnce(
        () => new Promise(resolve => { resolveSlowDefault = resolve; }),
      );
      const slowDefaultProbe = probeLocalPluginEngineCandidateAvailable(PROVIDER, 'gemini-4-neon', undefined, { mode: 'budget' });
      await vi.advanceTimersByTimeAsync(2_050);
      await expect(slowDefaultProbe).resolves.toEqual({ available: true, pending: false });
      resolveSlowDefault({ state: 'signed-in', identity: { email: 'default@example.com' } });
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['removed', 'paused', 'moved-private', 'model-unsupported', 'private-only-spare', 'no-spare'] as const)(
    'gates and probes shared guest plugin engine account handoff when bound account is %s',
    async (mode) => {
      await writePluginEngineBindings(ENGINE, ['task:guest-s1', 'native:guest-native-a'], A, PROVIDER);
      if (mode === 'removed') {
        await updatePluginEnginePool(ENGINE, pool => ({
          ...pool,
          accounts: pool.accounts.filter(account => account.id !== A),
        }));
      } else if (mode === 'paused') {
        await updatePluginEnginePool(ENGINE, pool => ({
          ...pool,
          accounts: pool.accounts.map(account => account.id === A ? { ...account, paused: true } : account),
        }));
      } else if (mode === 'moved-private') {
        await updatePluginEnginePool(ENGINE, pool => ({
          ...pool,
          providers: { priv1234: { strategy: 'rotate' } },
          placement: { [A]: 'priv1234' },
        }));
      } else if (mode === 'model-unsupported') {
        h.status.set(A, { state: 'signed-in', models: ['other-model'] });
        h.status.set(B, { state: 'signed-in', models: ['gemini-4-neon'] });
      } else if (mode === 'private-only-spare') {
        await updatePluginEnginePool(ENGINE, pool => ({
          ...pool,
          providers: { priv1234: { strategy: 'rotate' } },
          placement: { [A]: 'priv1234', [B]: 'priv1234' },
        }));
      } else {
        await updatePluginEnginePool(ENGINE, pool => ({
          ...pool,
          accounts: pool.accounts
            .filter(account => account.id !== A)
            .map(account => ({ ...account, paused: true })),
        }));
      }

      const start = vi.fn(async (options: StartSessionOptions) => ({
        id: options.resumeSessionId ?? 'guest-native-b',
      } as AgentSessionHandle));
      const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
      const guestBase = {
        providerId: PROVIDER,
        sessionId: 'guest-s1',
        model: 'gemini-4-neon',
        workingDir: '/w',
        deviceHosted: { guest: true },
      } as unknown as StartSessionOptions;

      await expect(agent.startSession({ ...guestBase, resumeSessionId: 'guest-native-a' }))
        .rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
      expect(start).not.toHaveBeenCalled();

      const hasPublicSpare = mode !== 'no-spare' && mode !== 'private-only-spare';
      const switchable = await canSwitchHostedPluginEngineAccount(PROVIDER, 'guest-s1', 'gemini-4-neon', 'guest-native-a');
      expect(switchable).toBe(hasPublicSpare);

      if (hasPublicSpare) {
        const fresh = await agent.startSession(guestBase);
        expect(fresh.id).toBe('guest-native-b');
        expect(start).toHaveBeenCalledTimes(1);
        expect(path.basename(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir)).toBe(B);
        expect(readPluginEngineBinding(ENGINE, 'task:guest-s1')?.accountId).toBe(B);
        expect(readPluginEngineBinding(ENGINE, 'native:guest-native-b')?.accountId).toBe(B);
        if (mode === 'removed') {
          await updatePluginEnginePool(ENGINE, pool => ({
            ...pool,
            accounts: pool.accounts.filter(account => account.id !== B),
          }));
          await expect(fresh.send({ type: 'user', content: 'next turn after live removal' }))
            .rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
        }
      } else if (mode === 'private-only-spare') {
        await expect(agent.startSession(guestBase)).rejects.toThrow();
        expect(start).not.toHaveBeenCalled();
      }
    },
  );

  it('creates a standalone provider directly via action=create and rejects create on an extracted suffix', async () => {
    const { parseSubscriptionAccountCommand } = await import('../../subscription-accounts/commands');
    const parsed = parseSubscriptionAccountCommand({
      action: 'create',
      providerId: PROVIDER,
      loginKey: 'create-key-1',
      methodId: 'api-key',
    });
    expect(parsed).toEqual({
      action: 'create',
      providerId: PROVIDER,
      loginKey: 'create-key-1',
      methodId: 'api-key',
    });

    h.login.mockImplementationOnce(async (_key: string, dir: string) => {
      h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'standalone@google.com' } });
      return { ok: true };
    });

    const created = await runPluginEngineAccountCommand(parsed);
    expect(created.providerId).toMatch(new RegExp(`^${PROVIDER}~[a-z0-9]{8}$`));
    expect(created.pluginEngine?.separate).toBe(true);
    expect(created.accounts).toHaveLength(1);
    expect(created.accounts[0]?.identity).toBe('standalone@google.com');

    const baseView = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    expect(baseView.accounts.some(account => account.identity === 'standalone@google.com')).toBe(false);

    await expect(runPluginEngineAccountCommand({
      action: 'create',
      providerId: created.providerId,
      loginKey: 'create-key-2',
      methodId: 'api-key',
    })).rejects.toThrow('Account not found');
  });

  it('prunes empty separate providers, invokes retirement callback, rejects add into retired suffix, and lists scoped identities', async () => {
    const retired: string[] = [];
    const onSeparateProviderRetired = vi.fn(async (providerId: string, assertCurrent: () => void) => {
      assertCurrent();
      retired.push(providerId);
    });
    const suffixA = 'aaaa1111';
    const suffixB = 'bbbb2222';
    const sepA = `${PROVIDER}~${suffixA}`;
    const sepB = `${PROVIDER}~${suffixB}`;
    const C = `cindy-${OWNER_PREFIX}-00000000-0000-4000-8000-00000000000c`;
    h.status.set(C, { state: 'signed-in', identity: { email: 'c@example.com' } });
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [
        { id: 'default', paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'default@example.com' },
        { id: A, paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'a-saved@example.com', reloginIdentity: 'a-relogin@example.com' },
        { id: B, paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'b-saved@example.com' },
        { id: C, paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'c-saved@example.com' },
      ],
      providers: {
        [suffixA]: { strategy: 'rotate' },
        [suffixB]: { strategy: 'rotate' },
      },
      placement: { [A]: suffixA, [B]: suffixA, [C]: suffixB },
    }));

    expect(new Set(listPluginEngineAccountIdentities(sepA))).toEqual(
      new Set(['a-saved@example.com', 'a-relogin@example.com', 'b-saved@example.com']),
    );
    expect(listPluginEngineAccountIdentities(`${PROVIDER}~missing1`)).toEqual([]);
    expect(listPluginEngineAccountIdentities(`${sepA}@openai`)).toEqual([]);

    const afterFirstRemove = await runPluginEngineAccountCommand(
      { action: 'remove', providerId: sepA, accountId: B },
      { onSeparateProviderRetired },
    );
    expect(afterFirstRemove.providerId).toBe(sepA);
    expect(retired).toEqual([]);
    expect(readPluginEnginePool(ENGINE)?.providers?.[suffixA]).toBeDefined();

    const afterLastRemove = await runPluginEngineAccountCommand(
      { action: 'remove', providerId: sepA, accountId: A },
      { onSeparateProviderRetired },
    );
    expect(afterLastRemove.providerId).toBe(PROVIDER);
    expect(retired).toEqual([sepA]);
    expect(readPluginEnginePool(ENGINE)?.providers?.[suffixA]).toBeUndefined();

    const movedToNew = await runPluginEngineAccountCommand(
      { action: 'place', providerId: sepB, accountId: C, target: null },
      { onSeparateProviderRetired },
    );
    expect(movedToNew.providerId).toMatch(new RegExp(`^${PROVIDER}~[a-z0-9]{8}$`));
    expect(movedToNew.providerId).not.toBe(sepB);
    expect(retired).toEqual([sepA, sepB]);
    expect(readPluginEnginePool(ENGINE)?.providers?.[suffixB]).toBeUndefined();

    const newSuffix = movedToNew.providerId.slice(PROVIDER.length + 1);
    await runPluginEngineAccountCommand(
      { action: 'merge', providerId: movedToNew.providerId, target: PROVIDER },
      { onSeparateProviderRetired },
    );
    expect(retired).toEqual([sepA, sepB, movedToNew.providerId]);
    expect(readPluginEnginePool(ENGINE)?.providers?.[newSuffix]).toBeUndefined();

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      providers: { cccc3333: { strategy: 'rotate' } },
      placement: { [C]: 'cccc3333' },
    }));
    const sepC = `${PROVIDER}~cccc3333`;
    let addedDir = '';
    h.login.mockImplementationOnce(async (_key: string, dir: string) => {
      addedDir = dir;
      mkdirSync(dir, { recursive: true });
      h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'd@example.com' } });
      await runPluginEngineAccountCommand(
        { action: 'remove-provider', providerId: sepC },
        { onSeparateProviderRetired },
      );
      return { ok: true };
    });
    await expect(runPluginEngineAccountCommand({
      action: 'add',
      providerId: sepC,
      loginKey: 'race-add',
      methodId: 'api-key',
    })).rejects.toThrow('Account not found');
    expect(existsSync(addedDir)).toBe(false);
    expect(retired).toEqual([sepA, sepB, movedToNew.providerId, sepC]);
    expect(readPluginEnginePool(ENGINE)?.providers?.cccc3333).toBeUndefined();
  });

  it('scopes hosted switching, remote session lookup, task usage, and unpooled usages strictly to each separate provider', async () => {
    const suffixA = 'aaaa1111';
    const suffixB = 'bbbb2222';
    const sepA = `${PROVIDER}~${suffixA}`;
    const sepB = `${PROVIDER}~${suffixB}`;
    const C = `cindy-${OWNER_PREFIX}-00000000-0000-4000-8000-00000000000c`;
    h.status.set(C, { state: 'signed-in', identity: { email: 'c@example.com' } });
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [
        { id: A, paused: false, limit: 4, weight: 1 },
        { id: B, paused: false, limit: 4, weight: 1 },
        { id: C, paused: false, limit: 4, weight: 1 },
      ],
      providers: {
        [suffixA]: { strategy: 'rotate' },
        [suffixB]: { strategy: 'rotate' },
      },
      placement: { [A]: suffixA, [C]: suffixB },
    }));

    await writePluginEngineBindings(ENGINE, ['native:sep-only'], A, sepA);
    expect(await canSwitchHostedPluginEngineAccount(sepA, 's-sep', undefined, 'sep-only')).toBe(false);
    expect(await canSwitchHostedPluginEngineAccount(sepA, 's-unbound', undefined, 'unbound')).toBe(false);

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      placement: { [A]: suffixA, [B]: suffixA, [C]: suffixB },
    }));
    expect(await canSwitchHostedPluginEngineAccount(sepA, 's-sep', undefined, 'sep-only')).toBe(true);
    expect(await canSwitchHostedPluginEngineAccount(sepB, 's-b', undefined, 'b-unbound')).toBe(false);

    expect(await readPluginEngineSessionAccount(sepA, { nativeSessionId: 'sep-only' }, {
      remote: true,
      ownComputer: true,
      isRemoteOffered: (id) => id === sepA,
    })).toMatchObject({ providerId: sepA, state: 'bound' });
    expect(await readPluginEngineSessionAccount(sepA, { nativeSessionId: 'sep-only' }, {
      remote: true,
      ownComputer: true,
      isRemoteOffered: (id) => id === PROVIDER,
    })).toEqual({ providerId: sepA, state: 'unavailable' });
    expect(await readPluginEngineSessionAccount(sepA, { nativeSessionId: 'unbound' }, {
      remote: true,
      ownComputer: true,
      isRemoteOffered: () => true,
    })).toEqual({ providerId: sepA, state: 'unassigned' });
    expect(await readPluginEngineSessionAccount(`${PROVIDER}~retired1`, { nativeSessionId: 'sep-only' }, {
      remote: true,
      ownComputer: true,
      isRemoteOffered: () => true,
    })).toEqual({ providerId: `${PROVIDER}~retired1`, state: 'unavailable' });

    h.usage.set('default', { updatedAt: 1, balances: [{ currency: 'USD', amount: '5.00' }] });
    expect(await readPluginEngineTaskUsage(`${ENGINE}~${suffixA}`, 'missing-session', { fallbackToOriginal: true })).toBeNull();
    expect(await readPluginEngineTaskUsage(ENGINE, 'missing-session', { fallbackToOriginal: true })).toMatchObject({
      balances: [{ currency: 'USD', amount: '5.00' }],
    });

    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, accounts: { methods: [] } }];
    expect(await readPluginEnginePoolAccountUsages(sepA)).toEqual([]);
    expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([]);
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }, ...pool.accounts],
    }));
    expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toMatchObject([{ usage: { updatedAt: 1 } }]);
  });
});

it('reads strategies an older version stored for a plugin engine pool under the unified names', async () => {
  const { normalizePluginEngineAccountsFile } = await import('../store');
  const file = normalizePluginEngineAccountsFile({
    engines: {
      'sample:engine': {
        strategy: 'round',
        accounts: [{ id: 'default', paused: false, limit: 4, weight: 3 }],
        providers: { ab12cd34: { strategy: 'weight' } },
      },
      'other:engine': { strategy: 'least', accounts: [{ id: 'default' }] },
    },
    bindings: {},
  });
  expect(file.engines['sample:engine']).toMatchObject({
    strategy: 'rotate', accounts: [{ id: 'default', weight: 3 }], providers: { ab12cd34: { strategy: 'weighted' } },
  });
  expect(file.engines['other:engine']?.strategy).toBe('expiring');
});

it('exposes only scoped digests for verified plugin engine logins, never the raw fingerprints', async () => {
  const localEngine = '_ns__local__dsh-plugin:dsh';
  const orgEngine = '_ns__acme__dsh-plugin:dsh';
  h.harnesses.push(
    { ...h.harnesses[0]!, key: localEngine, ghostId: '_ns__local__dsh-plugin', providerId: `acp-plugin:${localEngine}` },
    { ...h.harnesses[0]!, key: orgEngine, ghostId: '_ns__acme__dsh-plugin', providerId: `acp-plugin:${orgEngine}` },
  );
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1, reloginIdentity: 'expected@example.com' },
    ],
  }));
  await updatePluginEnginePool(localEngine, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
  }));
  await updatePluginEnginePool(orgEngine, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
  }));
  h.status.set(A, { state: 'signed-in', identity: { email: 'same@example.com' }, fingerprint: 'fp-123' });
  h.status.set(B, { state: 'signed-in', identity: { email: 'other@example.com' }, fingerprint: 'fp-mismatch' });

  const rootView = await readPluginEnginePoolView(PROVIDER, undefined, true);
  const localView = await readPluginEnginePoolView(`acp-plugin:${localEngine}`, undefined, true);
  const orgView = await readPluginEnginePoolView(`acp-plugin:${orgEngine}`, undefined, true);

  const rootA = rootView.accounts.find(account => account.id === A)!;
  const rootB = rootView.accounts.find(account => account.id === B)!;
  const localA = localView.accounts.find(account => account.id === A)!;
  const orgA = orgView.accounts.find(account => account.id === A)!;

  expect(rootA.accountKey).toMatch(/^plugin:[a-f0-9]{64}$/);
  expect(JSON.stringify(rootView)).not.toContain('fp-123');
  expect(localA.accountKey).toBe(rootA.accountKey);
  expect(orgA.accountKey).toMatch(/^plugin:[a-f0-9]{64}$/);
  expect(orgA.accountKey).not.toBe(rootA.accountKey);
  expect(rootB.accountKey).toBeUndefined();

  h.status.set(B, { state: 'signed-in', identity: { email: 'expected@example.com' }, fingerprint: 'fp-other' });
  const matchedView = await readPluginEnginePoolView(PROVIDER, undefined, true);
  const matchedB = matchedView.accounts.find(account => account.id === B)!;
  expect(matchedB.accountKey).toMatch(/^plugin:[a-f0-9]{64}$/);
  expect(matchedB.accountKey).not.toBe(rootA.accountKey);
});

it('tags paused and disconnected plugin engine dispatch errors with SUBSCRIPTION_ACCOUNT_UNAVAILABLE', async () => {
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
  }));
  const lease = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['task:pause-prefix'], { resuming: false });
  expect(lease?.accountId).toBe(A);
  try {
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(account => account.id === A ? { ...account, paused: true } : account),
    }));
    expect(() => lease!.assertDispatchable()).toThrow(/^\[SUBSCRIPTION_ACCOUNT_UNAVAILABLE\] The task subscription account is disabled; retry to switch accounts$/);

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.filter(account => account.id !== A),
    }));
    expect(() => lease!.assertDispatchable()).toThrow(/^\[SUBSCRIPTION_ACCOUNT_UNAVAILABLE\] Subscription account was disconnected$/);
  } finally {
    lease?.release();
  }
});

it.each([A, B, undefined])('checks the native account before reusing a task pin (%s)', async native => {
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool, accounts: [A, B].map(id => ({ id, paused: false, limit: 4, weight: 1 })),
  }));
  await writePluginEngineBindings(ENGINE, ['task:cold'], B, PROVIDER);
  if (native) await writePluginEngineBindings(ENGINE, ['native:old'], native, PROVIDER);
  const prepareChange = vi.fn(async () => false);
  expect(await bindSessionPluginEngineAccount('cold', PROVIDER, B, {
    replace: true, sdkSessionId: 'old', prepareChange,
  })).toBe(native !== A);
  expect(prepareChange).toHaveBeenCalledTimes(Number(native === A));
  expect(readPluginEngineBinding(ENGINE, 'native:old')?.accountId).toBe(native);
});

it('tells a removed account from one the task can use', async () => {
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool, accounts: [A, B].map(id => ({ id, paused: id === B, limit: 4, weight: 1 })),
  }));
  expect([A, B].map(id => pluginEngineAccountOffered(PROVIDER, id))).toEqual([true, true]);
  await updatePluginEnginePool(ENGINE, pool => ({ ...pool, accounts: pool.accounts.filter(item => item.id !== B) }));
  expect(pluginEngineAccountOffered(PROVIDER, B)).toBe(false);
});

it('keeps the previous pin if the selected account is removed during recovery', async () => {
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool, accounts: [A, B].map(id => ({ id, paused: false, limit: 4, weight: 1 })),
  }));
  await writePluginEngineBindings(ENGINE, ['task:retiring'], A, PROVIDER);
  expect(await bindSessionPluginEngineAccount('retiring', PROVIDER, B, {
    replace: true, prepareChange: async () => {
      await updatePluginEnginePool(ENGINE, pool => ({ ...pool, accounts: pool.accounts.filter(item => item.id !== B) }));
      return true;
    },
  })).toBe(false);
  expect(readSessionBoundPluginEngineAccount('retiring', PROVIDER)).toBe(A);
});

it.each(['empty', 'existing', 'superseded'])('restores the task pin only if the failed route still owns it (%s)', async mode => {
  const sessionId = 'restore-pin';
  const key = `task:${sessionId}`;
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool, accounts: [A, B].map(id => ({ id, paused: false, limit: 4, weight: 1 })),
  }));
  if (mode !== 'empty') await writePluginEngineBindings(ENGINE, [key], A, PROVIDER);
  let restore!: () => Promise<void>;
  expect(await bindSessionPluginEngineAccount(sessionId, PROVIDER, B, {
    replace: true, onReplaced: undo => { restore = undo; },
  })).toBe(true);
  expect(readSessionBoundPluginEngineAccount(sessionId, PROVIDER)).toBe(B);
  if (mode === 'superseded') await writePluginEngineBindings(ENGINE, [key], B, 'other');
  await restore();
  expect(readPluginEngineBinding(ENGINE, key)).toEqual(mode === 'empty' ? undefined :
    mode === 'superseded' ? { accountId: B, via: 'other' } : { accountId: A, via: PROVIDER });
});

it('clears a session plugin-engine account binding without affecting other tasks', async () => {
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
  }));
  expect(await bindSessionPluginEngineAccount('sched-clear-1', PROVIDER, A, { replace: true })).toBe(true);
  expect(await bindSessionPluginEngineAccount('sched-keep-2', PROVIDER, B, { replace: true })).toBe(true);
  expect(readSessionBoundPluginEngineAccount('sched-clear-1', PROVIDER)).toBe(A);
  expect(await clearSessionPluginEngineAccount('sched-clear-1', PROVIDER)).toBe(true);
  expect(readSessionBoundPluginEngineAccount('sched-clear-1', PROVIDER)).toBeUndefined();
  expect(await clearSessionPluginEngineAccount('sched-clear-1', PROVIDER)).toBe(false);
  expect(readSessionBoundPluginEngineAccount('sched-keep-2', PROVIDER)).toBe(B);
});

it.each([
  { name: 'an empty model list', kept: { label: 'Gemini · 5h', models: [] as string[] }, dropped: { label: 'Gemini · 7d', models: ['gemini-4-neon'] } },
  { name: 'only a group label', kept: { label: 'Claude and GPT models · weekly' }, dropped: { label: 'Gemini Models · weekly' } },
])('never blocks an account on a shortened report whose exhausted windows have $name', ({ kept, dropped }) => {
  const now = Date.now();
  const report = (exhausted: number) => parseGhostHarnessUsage({
    updatedAt: now,
    windows: [
      ...Array.from({ length: exhausted }, () => ({ ...kept, remainingPercent: 0 })),
      { ...dropped, remainingPercent: 80 },
    ],
  });
  const engine = 'antigravity:agy';
  expect(pluginUsageState(report(23), 'gemini-4-neon', now, engine)).toMatchObject({ limited: false, minWindowLeft: 80 });
  const shortened = pluginUsageState(report(24), 'gemini-4-neon', now, engine);
  expect(shortened.limited).toBe(false);
  expect(shortened).not.toHaveProperty('minWindowLeft');
});

it('falls back to group labels in pluginUsageState only when all window model lists are empty', () => {
  const now = 1_800_000_000_000;
  const resetsAt = now + 3_600_000;
  const unresolved: GhostHarnessUsage = {
    updatedAt: now,
    windows: [
      { label: 'Gemini models · 5h', remainingPercent: 0, resetsAt, windowMinutes: 300, models: [] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 60, resetsAt, windowMinutes: 10_080, models: [] },
      { label: 'Unused', remainingPercent: 0, resetsAt, windowMinutes: 300, models: [] },
    ],
  };
  expect(pluginUsageState(unresolved, 'gemini-4-neon', now, ENGINE)).toMatchObject({ limited: true, resetAtMs: resetsAt });
  expect(pluginUsageState(unresolved, 'claude-opus-4-7', now, ENGINE)).toMatchObject({ limited: false, resetAtMs: null });
  expect(pluginUsageState(unresolved, undefined, now, ENGINE)).toMatchObject({ limited: false, resetAtMs: null });

  const resolved: GhostHarnessUsage = {
    updatedAt: now,
    windows: [
      { label: 'Gemini models · 5h', remainingPercent: 90, resetsAt, windowMinutes: 300, models: ['gemini-4-neon'] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt, windowMinutes: 10_080, models: [] },
    ],
  };
  expect(pluginUsageState(resolved, 'claude-opus-4-7', now, ENGINE)).toMatchObject({ limited: false, resetAtMs: null });
});

it('clears model and claude cooldowns from all-empty models[] windows by group label without clearing from resolved empty windows', async () => {
  const now = Date.now();
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({ ...pool, strategy: 'order' }));
  h.cooling = {
    [ENGINE]: {
      [A]: { 'model:gemini-4-neon': now + 86_400_000, 'claude:opus': now + 86_400_000 },
    },
  };
  resetPluginEngineAccountsRuntimeForTests();
  h.usage.set(A, {
    updatedAt: now + 1_000,
    windows: [
      { label: 'Gemini models · 5h', remainingPercent: 100, resetsAt: now + 3_600_000, models: [] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 90, resetsAt: now + 86_400_000, models: [] },
      { label: 'Unused', remainingPercent: 0, resetsAt: now + 3_600_000, models: [] },
    ],
  });
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  expect(h.clearCooling).toHaveBeenCalledWith(ENGINE, A, ['model:gemini-4-neon', 'claude:opus']);

  h.clearCooling.mockClear();
  h.cooling = {
    [ENGINE]: {
      [A]: { 'claude:opus': now + 86_400_000 },
    },
  };
  resetPluginEngineAccountsRuntimeForTests();
  h.usage.set(A, {
    updatedAt: now + 2_000,
    windows: [
      { label: 'Gemini models · 5h', remainingPercent: 100, resetsAt: now + 3_600_000, models: ['gemini-4-neon'] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 100, resetsAt: now + 86_400_000, models: [] },
    ],
  });
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  expect(h.clearCooling).not.toHaveBeenCalled();
});

it('clears Antigravity model and claude cooldowns from legacy group-labeled windows without models', async () => {
  const now = Date.now();
  const AGY = '_ns__local__cindy-antigravity-acp:agy';
  const AGY_PROVIDER = `acp-plugin:${AGY}`;
  h.harnesses = [{ ...h.harnesses[0], key: AGY, ghostId: '_ns__local__cindy-antigravity-acp', harnessId: 'agy', name: 'Antigravity', reportsUsage: true }];
  await updatePluginEnginePool(AGY, pool => ({
    ...pool,
    strategy: 'order',
    accounts: [
      ...pool.accounts.filter(account => account.id === 'default').map(account => ({ ...account, paused: true })),
      ...[A, B].map(id => ({ id, paused: false, limit: 4, weight: 1 })),
    ],
  }));
  h.cooling = { [AGY]: { [A]: { 'model:gemini-4-neon': now + 86_400_000 } } };
  resetPluginEngineAccountsRuntimeForTests();
  h.usage.set(A, {
    updatedAt: now + 1_000,
    windows: [
      { label: 'Gemini Models · 5h', remainingPercent: 100, resetsAt: now + 3_600_000, windowMinutes: 300 },
      { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt: now + 86_400_000, windowMinutes: 10_080 },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 2 * 86_400_000, windowMinutes: 10_080 },
    ],
  });
  await readPluginEnginePoolView(AGY_PROVIDER, undefined, true);
  expect(h.clearCooling).toHaveBeenCalledWith(AGY, A, ['model:gemini-4-neon']);

  h.clearCooling.mockClear();
  h.cooling = { [AGY]: { [A]: { 'claude:opus': now + 86_400_000 } } };
  resetPluginEngineAccountsRuntimeForTests();
  h.usage.set(A, {
    updatedAt: now + 2_000,
    windows: [
      { label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt: now + 2 * 86_400_000, windowMinutes: 10_080 },
      { label: 'Claude and GPT models · weekly', remainingPercent: 90, resetsAt: now + 86_400_000, windowMinutes: 10_080 },
    ],
  });
  await readPluginEnginePoolView(AGY_PROVIDER, undefined, true);
  expect(h.clearCooling).toHaveBeenCalledWith(AGY, A, ['claude:opus']);
});

it.each([
  { engine: 'antigravity:agy', expected: true },
  { engine: ENGINE, expected: undefined },
])('marks a local task quota read active only for a dispatched Antigravity login ($engine)', async ({ engine, expected }) => {
  const [ghostId, harnessId] = engine.split(':');
  const provider = `acp-plugin:${engine}`;
  h.harnesses = [{ ...h.harnesses[0], key: engine, ghostId, harnessId, reportsUsage: true }];
  await updatePluginEnginePool(engine, pool => ({
    ...pool, accounts: [...pool.accounts.filter(account => account.id === 'default'),
      ...[A, B].map(id => ({ id, paused: false, limit: 4, weight: 1 }))],
  }));
  await writePluginEngineBindings(engine, ['task:active'], A, provider);
  await writePluginEngineBindings(engine, ['task:other'], B, provider);
  const reads = vi.spyOn(pluginHarnesses, 'readPluginHarnessUsage');
  vi.useFakeTimers({ toFake: ['Date'] });
  const read = async (task: string, options?: { fallbackToOriginal?: boolean }) => {
    vi.setSystemTime(Date.now() + 60_001);
    reads.mockClear();
    await readPluginEngineTaskUsage(engine, task, options);
    expect(reads).toHaveBeenCalledOnce();
    const [, dir, passed] = reads.mock.calls[0]!;
    expect(path.basename(dir!)).toBe(task === 'other' ? B : A);
    expect(passed?.force).toBe(false);
    return passed?.treatAsActive;
  };
  let lease: Awaited<ReturnType<typeof acquirePluginEngineAccount>> = null;
  try {
    await readPluginEnginePoolView(provider, undefined, true);
    lease = await acquirePluginEngineAccount(provider, undefined, ['task:active']);
    expect(await read('active')).toBeUndefined();
    lease!.prepareQuotaDispatch();
    lease!.running(true, 'default');
    expect(await read('active')).toBe(expected);
    expect(await read('other')).toBeUndefined();
    expect(await read('active', { fallbackToOriginal: true })).toBeUndefined();

    vi.setSystemTime(Date.now() + 60_001);
    reads.mockClear();
    await readPluginEnginePoolAccountUsages(provider);
    expect(reads.mock.calls.length).toBeGreaterThan(1);
    expect(reads.mock.calls.every(call => call[2]?.treatAsActive === undefined)).toBe(true);

    h.status.delete(A);
    await readPluginEnginePoolView(provider, undefined, true);
    expect(await read('active')).toBeUndefined();
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' } });
    await readPluginEnginePoolView(provider, undefined, true);
    expect(await read('active')).toBe(expected);
    h.status.set(A, { state: 'signed-in', identity: { email: 'replacement@example.com' } });
    await readPluginEnginePoolView(provider, undefined, true);
    expect(await read('active')).toBeUndefined();

    lease!.prepareQuotaDispatch();
    lease!.running(false);
    expect(await read('active')).toBeUndefined();
  } finally {
    lease?.release();
    reads.mockRestore();
    vi.useRealTimers();
  }
});

it('marks a running Antigravity task active after its account login is reported later', async () => {
  const engine = 'antigravity:agy';
  const provider = `acp-plugin:${engine}`;
  h.harnesses = [{ ...h.harnesses[0], key: engine, ghostId: 'antigravity', harnessId: 'agy', reportsUsage: true }];
  await updatePluginEnginePool(engine, pool => ({
    ...pool,
    accounts: pool.accounts.filter(account => account.id === 'default'),
  }));
  h.status.delete('default');
  resetPluginEngineAccountsRuntimeForTests();
  let lease: Awaited<ReturnType<typeof acquirePluginEngineAccount>> = null;
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    lease = await acquirePluginEngineAccount(provider, 'gemini-4-neon', ['task:delayed-login']);
    expect(lease?.accountId).toBe('default');
    await writePluginEngineBindings(engine, ['task:delayed-login'], 'default', provider);
    lease!.prepareQuotaDispatch();
    lease!.running(true, 'gemini-4-neon');

    h.status.set('default', { state: 'signed-in', identity: { email: 'default@example.com' } });
    await readPluginEnginePoolView(provider, undefined, true);
    const reads = vi.spyOn(pluginHarnesses, 'readPluginHarnessUsage');
    try {
      vi.setSystemTime(Date.now() + 60_001);
      await readPluginEngineTaskUsage(engine, 'delayed-login');
      expect(reads).toHaveBeenCalledOnce();
      expect(reads.mock.calls[0]?.[2]?.treatAsActive).toBe(true);
    } finally {
      reads.mockRestore();
    }
  } finally {
    lease?.release();
    vi.useRealTimers();
  }
});

describe('Antigravity shared Gemini cooldowns', () => {
  const engine = 'antigravity:agy';
  const first = 'gemini-4-hydrogen';
  const sibling = 'gemini-4-neon';
  const other = 'gemini-independent';

  async function hitLimit(usage: GhostHarnessUsage, resetAt: number | undefined, key = engine) {
    const provider = `acp-plugin:${key}`;
    h.harnesses = [{ ...h.harnesses[0], key, reportsUsage: true }];
    await updatePluginEnginePool(key, pool => ({
      ...pool, strategy: 'order',
      accounts: [A, B].map(id => ({ id, paused: false, limit: 4, weight: 1 })),
    }));
    h.usage.set(A, usage);
    h.usage.set(B, usage);
    const lease = await acquirePluginEngineAccount(provider, first, ['task:limited']);
    expect(lease?.accountId).toBe(A);
    lease!.observeFailure({ usageLimit: true, usageResetAt: resetAt }, first, 'run');
    lease!.release();
    expect(readPluginEngineAccountBlocked(key, A, first)).toBe(true);
    return provider;
  }

  it('routes a sibling to a healthy account until a newer reading restores the shared window', async () => {
    const now = Date.now();
    const resetsAt = now + 3_600_000;
    const shared = { label: '5h', models: [first, sibling, 'claude-opus-5'], windowMinutes: 300, resetsAt, remainingPercent: 0.2 };
    const weekly = { label: 'Weekly', models: [first, sibling, other], resetsAt: now + 86_400_000, remainingPercent: 80 };
    const provider = await hitLimit({ updatedAt: now, windows: [shared, weekly] }, resetsAt);
    expect(readPluginEngineAccountBlocked(engine, A, sibling)).toBe(true);
    expect(readPluginEngineAccountBlocked(engine, A, other)).toBe(false);
    expect(h.cooling[engine]?.[A]).toEqual({ [`model:${first}`]: resetsAt, [`model:${sibling}`]: resetsAt });
    const next = await acquirePluginEngineAccount(provider, sibling, ['task:next']);
    expect(next?.accountId).toBe(B);
    next!.release();
    h.usage.set(A, { updatedAt: Date.now() + 1_000, windows: [{ ...shared, remainingPercent: 100 }, weekly] });
    await readPluginEnginePoolView(provider, undefined, true);
    expect(readPluginEngineAccountBlocked(engine, A, first)).toBe(false);
    expect(readPluginEngineAccountBlocked(engine, A, sibling)).toBe(false);
  });

  it.each(['different reset', 'no reset', 'omitted models', 'other engine', 'ambiguous windows', 'truncated windows', 'oversized pool'])(
    'preserves per-model cooling for %s', async scenario => {
      const now = Date.now();
      const resetsAt = now + 3_600_000;
      const key = scenario === 'other engine' ? ENGINE : engine;
      const models = scenario === 'omitted models' ? undefined : [first, sibling];
      if (scenario === 'oversized pool') models!.push(...Array.from({ length: 64 }, (_, i) => `gemini-variant-${i}`));
      const windows = [{ label: 'Gemini · 5h', models, resetsAt, remainingPercent: 10 }];
      if (scenario === 'ambiguous windows') windows.push({ ...windows[0]!, models: [first, other] });
      const reset = scenario === 'no reset' ? undefined : scenario === 'different reset' ? resetsAt + 60_000 : resetsAt;
      await hitLimit({ updatedAt: now, windows, ...(scenario === 'truncated windows' ? { windowsTruncated: true as const } : {}) }, reset, key);
      expect(readPluginEngineAccountBlocked(key, A, sibling)).toBe(false);
      expect(readPluginEngineAccountBlocked(key, A, other)).toBe(false);
    },
  );
});

describe('legacy Antigravity quota pools named only by label', () => {
  const AGY = 'antigravity:agy';
  const AGY_PROVIDER = `acp-plugin:${AGY}`;
  const GEMINI = ['gemini-4-hydrogen', 'gemini-4-neon'];
  const CLAUDE_GPT = ['claude-sonnet-4-6', 'gpt-oss-120b'];
  type Windows = NonNullable<GhostHarnessUsage['windows']>;
  const legacyUsage = (now: number, resetsAt: number, extra: Windows = []): GhostHarnessUsage => ({
    updatedAt: now,
    windows: [
      { label: 'Gemini Models · 5h', remainingPercent: 93, resetsAt: now + 3_600_000, windowMinutes: 300 },
      { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt: now + 5 * 86_400_000, windowMinutes: 10_080 },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt, windowMinutes: 10_080 },
      ...extra,
    ],
  });

  it('applies omitted-model Antigravity pool labels only to the models they name', () => {
    const now = 1_800_000_000_000;
    const resetsAt = now + 86_400_000;
    const usage = legacyUsage(now, resetsAt);
    for (const model of GEMINI) expect(pluginUsageState(usage, model, now, AGY)).toMatchObject({ limited: false, resetAtMs: null });
    for (const model of CLAUDE_GPT) expect(pluginUsageState(usage, model, now, AGY)).toMatchObject({ limited: true, resetAtMs: resetsAt });
    for (const model of [undefined, 'default', 'unknown', 'MODEL_PLACEHOLDER_M37']) {
      expect(pluginUsageState(usage, model, now, AGY)).toMatchObject({ limited: true, resetAtMs: resetsAt });
    }
    expect(pluginUsageState(usage, GEMINI[0], now, ENGINE)).toMatchObject({ limited: true, resetAtMs: resetsAt });
    expect(pluginUsageState(usage, CLAUDE_GPT[0], resetsAt, AGY)).toMatchObject({ limited: false, resetAtMs: null });

    const sharedReset = now + 7_200_000;
    for (const label of ['Weekly', 'Pro plan · weekly']) {
      const shared = legacyUsage(now, resetsAt, [{ label, remainingPercent: 0, resetsAt: sharedReset, windowMinutes: 10_080 }]);
      expect(pluginUsageState(shared, GEMINI[0], now, AGY)).toMatchObject({ limited: true, resetAtMs: sharedReset });
      expect(pluginUsageState(shared, CLAUDE_GPT[0], now, AGY)).toMatchObject({ limited: true, resetAtMs: resetsAt });
    }

    const geminiSpent: GhostHarnessUsage = { updatedAt: now, windows: [
      { label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt, windowMinutes: 10_080 },
      { label: 'Claude and GPT models · weekly', remainingPercent: 70, resetsAt: now + 3 * 86_400_000, windowMinutes: 10_080 },
    ] };
    expect(pluginUsageState(geminiSpent, GEMINI[1], now, AGY)).toMatchObject({ limited: true, resetAtMs: resetsAt });
    expect(pluginUsageState(geminiSpent, CLAUDE_GPT[1], now, AGY)).toMatchObject({ limited: false, resetAtMs: null });

    const listed: GhostHarnessUsage = { updatedAt: now, windows: [
      { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt, windowMinutes: 10_080, models: [GEMINI[0]] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt, windowMinutes: 10_080, models: [...CLAUDE_GPT, GEMINI[1]] },
    ] };
    expect(pluginUsageState(listed, GEMINI[0], now, AGY)).toMatchObject({ limited: false, resetAtMs: null });
    expect(pluginUsageState(listed, GEMINI[1], now, AGY)).toMatchObject({ limited: true, resetAtMs: resetsAt });

    const mixed: GhostHarnessUsage = { updatedAt: now, windows: [
      { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt, windowMinutes: 10_080, models: GEMINI },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt, windowMinutes: 10_080 },
    ] };
    for (const model of GEMINI) expect(pluginUsageState(mixed, model, now, AGY)).toMatchObject({ limited: false, resetAtMs: null });
    expect(pluginUsageState(mixed, CLAUDE_GPT[0], now, AGY)).toMatchObject({ limited: true, resetAtMs: resetsAt });
    expect(pluginUsageState(mixed, GEMINI[0], now, ENGINE)).toMatchObject({ limited: true, resetAtMs: resetsAt });
    expect(pluginUsageState(mixed, 'MODEL_PLACEHOLDER_M37', now, AGY)).toMatchObject({ limited: true, resetAtMs: resetsAt });

    const unresolved: GhostHarnessUsage = { updatedAt: now, windows: (usage.windows ?? []).map(window => ({ ...window, models: [] })) };
    expect(pluginUsageState(unresolved, GEMINI[0], now, AGY)).toMatchObject({ limited: false, resetAtMs: null });
    expect(pluginUsageState(unresolved, CLAUDE_GPT[0], now, AGY)).toMatchObject({ limited: true, resetAtMs: resetsAt });
    expect(pluginUsageState(unresolved, undefined, now, AGY)).toMatchObject({ limited: false, resetAtMs: null });
  });

  it('starts and resumes Gemini tasks on a legacy Antigravity account while its Claude and GPT pool stays limited', async () => {
    const now = Date.now();
    const resetsAt = now + 86_400_000;
    h.harnesses = [
      { ...h.harnesses[0], reportsUsage: true },
      { ...h.harnesses[0], key: AGY, ghostId: 'antigravity', harnessId: 'agy', name: 'Antigravity', reportsUsage: true },
    ];
    await updatePluginEnginePool(AGY, pool => ({
      ...pool,
      accounts: [
        ...pool.accounts.filter(account => account.id === 'default').map(account => ({ ...account, paused: true })),
        ...[A, B].map(id => ({ id, paused: false, limit: 4, weight: 1 })),
      ],
    }));
    for (const id of [A, B]) h.usage.set(id, legacyUsage(now, resetsAt));
    resetPluginEngineAccountsRuntimeForTests();
    const start = vi.fn(async (options: StartSessionOptions) => ({ id: `native-${options.sessionId}`, close: async () => {} } as AgentSessionHandle));
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
    const quota = (reset: number) => `[PLUGIN_ENGINE_POOL_UNAVAILABLE] quota\nresetAtMs=${reset}\nCause: Error: No subscription account is available`;

    for (const model of GEMINI) {
      await agent.startSession({ providerId: AGY_PROVIDER, sessionId: `agy-${model}`, model, workingDir: '/w' });
      expect([A, B]).toContain(readPluginEngineBinding(AGY, `task:agy-${model}`)?.accountId);
      await expect(checkLocalPluginEngineCandidateAvailable(AGY_PROVIDER, model)).resolves.toBe(true);
      expect(readPluginEngineAccountBlocked(AGY, A, model)).toBe(false);
    }
    expect(start).toHaveBeenCalledTimes(GEMINI.length);
    for (const model of CLAUDE_GPT) {
      await expect(agent.startSession({ providerId: AGY_PROVIDER, sessionId: `agy-${model}`, model, workingDir: '/w' }))
        .rejects.toMatchObject({ name: 'AgentStartupStoppedError', message: quota(resetsAt) });
      await expect(checkLocalPluginEngineCandidateAvailable(AGY_PROVIDER, model)).resolves.toBe(false);
      expect(readPluginEngineAccountBlocked(AGY, A, model)).toBe(true);
    }
    expect(start).toHaveBeenCalledTimes(GEMINI.length);
    await expect(acquirePluginEngineAccount(PROVIDER, GEMINI[0], ['task:other-engine'])).rejects.toThrow('No subscription account is available');

    await writePluginEngineBindings(AGY, ['task:agy-resume'], A, AGY_PROVIDER);
    const resumed = await acquirePluginEngineAccount(AGY_PROVIDER, GEMINI[1], ['task:agy-resume'], { resuming: true, stayOnProvider: true });
    expect(resumed?.accountId).toBe(A);
    resumed?.release();
    await expect(acquirePluginEngineAccount(AGY_PROVIDER, CLAUDE_GPT[0], ['task:agy-resume'], { resuming: true, stayOnProvider: true }))
      .rejects.toThrow(`[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=${resetsAt}`);

    const until = now + 120_000;
    h.cooling = { [AGY]: { [A]: { [`model:${GEMINI[1]}`]: until }, [B]: { [`model:${GEMINI[1]}`]: until } } };
    resetPluginEngineAccountsRuntimeForTests();
    await expect(agent.startSession({ providerId: AGY_PROVIDER, sessionId: 'agy-cooling', model: GEMINI[1], workingDir: '/w' }))
      .rejects.toMatchObject({ name: 'AgentStartupStoppedError',
        message: `[PLUGIN_ENGINE_POOL_UNAVAILABLE] cooling\nresetAtMs=${until}\nCause: Error: No subscription account is available` });
    await agent.startSession({ providerId: AGY_PROVIDER, sessionId: 'agy-cooling-other', model: GEMINI[0], workingDir: '/w' });

    h.cooling = {};
    const sharedReset = now + 7_200_000;
    for (const id of [A, B]) {
      h.usage.set(id, legacyUsage(now, resetsAt, [{ label: 'Weekly', remainingPercent: 0, resetsAt: sharedReset, windowMinutes: 10_080 }]));
    }
    resetPluginEngineAccountsRuntimeForTests();
    await expect(agent.startSession({ providerId: AGY_PROVIDER, sessionId: 'agy-shared', model: GEMINI[0], workingDir: '/w' }))
      .rejects.toMatchObject({ name: 'AgentStartupStoppedError', message: quota(sharedReset) });
    expect(start).toHaveBeenCalledTimes(GEMINI.length + 1);
  });

  it('keeps omitted-model Antigravity pool limits for models that their labels cannot place in a group', async () => {
    const now = Date.now();
    const weeklyReset = now + 86_400_000;
    const claudeReset = now + 2 * 86_400_000;
    const sharedReset = now + 7_200_000;
    const OPAQUE = 'MODEL_PLACEHOLDER_M37';
    const opaqueListed = (extra: Windows = []): GhostHarnessUsage => ({ updatedAt: now, windows: [
      { label: 'Gemini Models · 5h', remainingPercent: 93, resetsAt: now + 3_600_000, windowMinutes: 300, models: [OPAQUE] },
      { label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt: weeklyReset, windowMinutes: 10_080 },
      ...extra,
    ] });
    const reviewed = opaqueListed();
    const claudeSpent = opaqueListed([{ label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080 }]);
    const shared = opaqueListed([{ label: 'Weekly', remainingPercent: 0, resetsAt: sharedReset, windowMinutes: 10_080 }]);
    const geminiListed: GhostHarnessUsage = { updatedAt: now, windows: [
      { label: 'Gemini Models · 5h', remainingPercent: 93, resetsAt: now + 3_600_000, windowMinutes: 300, models: [GEMINI[0]] },
      { label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt: weeklyReset, windowMinutes: 10_080 },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080 },
    ] };

    expect(pluginUsageState(reviewed, OPAQUE, now, AGY)).toMatchObject({ limited: true, resetAtMs: weeklyReset });
    expect(pluginUsageState(claudeSpent, OPAQUE, now, AGY)).toMatchObject({ limited: true, resetAtMs: claudeReset });
    expect(pluginUsageState(shared, OPAQUE, now, AGY)).toMatchObject({ limited: true, resetAtMs: weeklyReset });
    for (const model of [undefined, 'default']) {
      expect(pluginUsageState(reviewed, model, now, AGY)).toMatchObject({ limited: true, resetAtMs: weeklyReset });
    }
    expect(pluginUsageState(reviewed, OPAQUE, now, ENGINE)).toMatchObject({ limited: true, resetAtMs: weeklyReset });
    expect(pluginUsageState(reviewed, OPAQUE, weeklyReset, AGY)).toMatchObject({ limited: false, resetAtMs: null });
    expect(pluginUsageState(geminiListed, GEMINI[0], now, AGY)).toMatchObject({ limited: true, resetAtMs: weeklyReset });
    expect(pluginUsageState(geminiListed, CLAUDE_GPT[0], now, AGY)).toMatchObject({ limited: true, resetAtMs: claudeReset });
    const geminiShared: GhostHarnessUsage = { updatedAt: now, windows: [
      { label: 'Gemini Models · 5h', remainingPercent: 93, resetsAt: now + 3_600_000, windowMinutes: 300, models: [GEMINI[0]] },
      { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt: weeklyReset, windowMinutes: 10_080 },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080 },
      { label: 'Weekly', remainingPercent: 0, resetsAt: sharedReset, windowMinutes: 10_080 },
    ] };
    expect(pluginUsageState(geminiShared, GEMINI[0], now, AGY)).toMatchObject({ limited: true, resetAtMs: sharedReset });
    expect(pluginUsageState({ ...geminiShared, windows: geminiShared.windows!.slice(0, 3) }, GEMINI[0], now, AGY))
      .toMatchObject({ limited: false, resetAtMs: null });

    h.harnesses = [
      { ...h.harnesses[0], reportsUsage: true },
      { ...h.harnesses[0], key: AGY, ghostId: 'antigravity', harnessId: 'agy', name: 'Antigravity', reportsUsage: true },
    ];
    await updatePluginEnginePool(AGY, pool => ({
      ...pool,
      accounts: [
        ...pool.accounts.filter(account => account.id === 'default').map(account => ({ ...account, paused: true })),
        ...[A, B].map(id => ({ id, paused: false, limit: 4, weight: 1 })),
      ],
    }));
    for (const id of [A, B]) h.usage.set(id, reviewed);
    resetPluginEngineAccountsRuntimeForTests();
    const start = vi.fn(async (options: StartSessionOptions) => ({ id: `native-${options.sessionId}`, close: async () => {} } as AgentSessionHandle));
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);
    await expect(agent.startSession({ providerId: AGY_PROVIDER, sessionId: 'agy-opaque', model: OPAQUE, workingDir: '/w' }))
      .rejects.toMatchObject({ name: 'AgentStartupStoppedError',
        message: `[PLUGIN_ENGINE_POOL_UNAVAILABLE] quota\nresetAtMs=${weeklyReset}\nCause: Error: No subscription account is available` });
    await expect(checkLocalPluginEngineCandidateAvailable(AGY_PROVIDER, OPAQUE)).resolves.toBe(false);
    expect(readPluginEngineAccountBlocked(AGY, A, OPAQUE)).toBe(true);
    await writePluginEngineBindings(AGY, ['task:agy-opaque-resume'], A, AGY_PROVIDER);
    await expect(acquirePluginEngineAccount(AGY_PROVIDER, OPAQUE, ['task:agy-opaque-resume'], { resuming: true, stayOnProvider: true }))
      .rejects.toThrow(`[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=${weeklyReset}`);
    expect(start).not.toHaveBeenCalled();
  });
});

it('blocks send, steer, compactSession, setModel, and guarded setters on hosted handles after move or pause even when a sibling remains', async () => {
  const C = `cindy-${OWNER_PREFIX}-00000000-0000-4000-8000-00000000000c`;
  const sepA = `${PROVIDER}~aaaa1111`;
  const sepC = `${PROVIDER}~cccc3333`;
  h.status.set(C, { state: 'signed-in', identity: { email: 'c@example.com' } });
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    strategy: 'order',
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
      { id: C, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'order' }, cccc3333: { strategy: 'order' } },
    placement: { [A]: 'aaaa1111', [B]: 'aaaa1111', [C]: 'cccc3333' },
  }));

  const raw = {
    id: 'native-a',
    agentKind: 'acp' as const,
    model: 'gemini-4-neon',
    send: vi.fn(async () => {}),
    steer: vi.fn(async () => {}),
    compactSession: vi.fn(async () => ({})),
    setModel: vi.fn(async () => {}),
    setEffort: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    events: async function* () {},
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
  };
  const agent = withPluginEngineAccounts({
    kind: 'acp',
    startSession: vi.fn(async () => raw),
  } as unknown as BaseAgent);
  const handle = await agent.startSession({
    providerId: sepA,
    sessionId: 'hosted-move-1',
    model: 'gemini-4-neon',
    workingDir: '/w',
    deviceHosted: { guest: true },
  } as unknown as StartSessionOptions);
  expect(isHostedPluginEngineSessionDispatchable(sepA, 'hosted-move-1')).toBe(true);

  await runPluginEngineAccountCommand({ action: 'configure', providerId: sepA, accountId: A, paused: true });
  expect(isHostedPluginEngineSessionDispatchable(sepA, 'hosted-move-1')).toBe(false);
  await expect(handle.send({ type: 'user', content: 'hi' })).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  await expect(handle.steer!({ type: 'user', content: 'hi' })).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  await expect(handle.compactSession!()).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  await expect(handle.setModel!('gemini-4-neon')).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  expect(() => handle.setEffort!('high' as never)).toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');

  await runPluginEngineAccountCommand({ action: 'configure', providerId: sepA, accountId: A, paused: false });
  expect(isHostedPluginEngineSessionDispatchable(sepA, 'hosted-move-1')).toBe(true);
  await runPluginEngineAccountCommand({ action: 'place', providerId: sepA, accountId: A, target: sepC });
  expect(isHostedPluginEngineSessionDispatchable(sepA, 'hosted-move-1')).toBe(false);
  await expect(handle.send({ type: 'user', content: 'hi' })).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  await expect(handle.steer!({ type: 'user', content: 'hi' })).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  await expect(handle.compactSession!()).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  await expect(handle.setModel!('gemini-4-neon')).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  expect(() => handle.setEffort!('high' as never)).toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  expect(raw.send).not.toHaveBeenCalled();
  expect(raw.steer).not.toHaveBeenCalled();
  expect(raw.compactSession).not.toHaveBeenCalled();
  expect(raw.setModel).not.toHaveBeenCalled();
  expect(raw.setEffort).not.toHaveBeenCalled();
  await handle.close();
  expect(isHostedPluginEngineSessionDispatchable(sepA, 'hosted-move-1')).toBe(true);
});

it('rejects unbound or cross-pool same-account deviceHosted resumes without writing default', async () => {
  const C = `cindy-${OWNER_PREFIX}-00000000-0000-4000-8000-00000000000c`;
  const sepA = `${PROVIDER}~aaaa1111`;
  const sepB = `${PROVIDER}~bbbb2222`;
  h.status.set('default', { state: 'signed-in', identity: { email: 'default@example.com' } });
  h.status.set(C, { state: 'signed-in', identity: { email: 'c@example.com' } });
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    strategy: 'order',
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
      { id: C, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'order' }, bbbb2222: { strategy: 'order' } },
    placement: { [A]: 'aaaa1111', [B]: 'aaaa1111', [C]: 'bbbb2222' },
  }));
  const start = vi.fn(async (options: StartSessionOptions) => ({ id: options.resumeSessionId ?? 'n1' } as AgentSessionHandle));
  const agent = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);

  await expect(agent.startSession({
    providerId: sepA, sessionId: 'own-s1', resumeSessionId: 'unbound-sep', workingDir: '/w', deviceHosted: {},
  } as unknown as StartSessionOptions)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  expect(readPluginEngineBinding(ENGINE, 'task:own-s1')).toBeUndefined();
  expect(readPluginEngineBinding(ENGINE, 'native:unbound-sep')).toBeUndefined();

  await expect(agent.startSession({
    providerId: PROVIDER, sessionId: 'guest-base-s1', resumeSessionId: 'unbound-guest-base', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  expect(readPluginEngineBinding(ENGINE, 'native:unbound-guest-base')).toBeUndefined();

  await writePluginEngineBindings(ENGINE, ['task:own-moved', 'native:own-moved'], A, sepA);
  await runPluginEngineAccountCommand({ action: 'place', providerId: sepA, accountId: A, target: sepB });
  const statusCallsBefore = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mock.calls.length;
  await expect(agent.startSession({
    providerId: sepA, sessionId: 'own-moved', resumeSessionId: 'own-moved', workingDir: '/w', deviceHosted: {},
  } as unknown as StartSessionOptions)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  expect(vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mock.calls.length).toBe(statusCallsBefore);

  await runPluginEngineAccountCommand({ action: 'place', providerId: PROVIDER, accountId: 'default', target: sepB });
  await expect(agent.startSession({
    providerId: PROVIDER, sessionId: 'own-base-after-move', resumeSessionId: 'unbound-base', workingDir: '/w', deviceHosted: {},
  } as unknown as StartSessionOptions)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  expect(readPluginEngineBinding(ENGINE, 'native:unbound-base')).toBeUndefined();
  expect(start).not.toHaveBeenCalled();
});

it('requires allowRemoteExposure confirmation inside the access lock for place and merge into remote-enabled targets without holding lock during retirement', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  const sepB = `${PROVIDER}~bbbb2222`;
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' }, bbbb2222: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111', [B]: 'bbbb2222' },
  }));
  const remoteOpen = new Set<string>([sepA, PROVIDER]);
  let inLock = false;
  const retiredInsideLock: boolean[] = [];
  const options = {
    isTargetRemotelyAccessible: (id: string) => remoteOpen.has(id),
    withProviderAccessLock: async <T,>(_id: string, work: () => Promise<T>) => {
      inLock = true;
      try { return await work(); } finally { inLock = false; }
    },
    onSeparateProviderRetired: async () => { retiredInsideLock.push(inLock); },
  };

  await expect(runPluginEngineAccountCommand({ action: 'place', providerId: sepB, accountId: B, target: sepA }, options))
    .rejects.toThrow('target_remote_access_confirmation_required');
  await expect(runPluginEngineAccountCommand({ action: 'place', providerId: sepB, accountId: B, target: sepA, allowRemoteExposure: false }, options))
    .rejects.toThrow('target_remote_access_confirmation_required');
  await expect(runPluginEngineAccountCommand({ action: 'place', providerId: sepB, accountId: B, target: PROVIDER }, options))
    .rejects.toThrow('target_remote_access_confirmation_required');
  await expect(runPluginEngineAccountCommand({ action: 'merge', providerId: sepB, target: sepA }, options))
    .rejects.toThrow('target_remote_access_confirmation_required');

  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  remoteOpen.delete(sepA);
  const concurrentPlace = runPluginEngineAccountCommand({ action: 'place', providerId: sepB, accountId: B, target: sepA }, {
    ...options,
    withProviderAccessLock: async <T,>(_id: string, work: () => Promise<T>) => {
      await gate;
      return options.withProviderAccessLock(_id, work);
    },
  });
  await Promise.resolve();
  remoteOpen.add(sepA);
  releaseGate();
  await expect(concurrentPlace).rejects.toThrow('target_remote_access_confirmation_required');

  await runPluginEngineAccountCommand({ action: 'merge', providerId: sepB, target: sepA, allowRemoteExposure: true }, options);
  expect(readPluginEnginePool(ENGINE)?.providers?.bbbb2222).toBeUndefined();
  expect(readPluginEnginePool(ENGINE)?.placement?.[B]).toBe('aaaa1111');
  expect(retiredInsideLock).toEqual([false]);
});

it('rejects concurrent reorder and configure mutations inside the pool lock without losing accounts or mutating another pool', async () => {
  const C = `cindy-${OWNER_PREFIX}-00000000-0000-4000-8000-00000000000c`;
  const sepA = `${PROVIDER}~aaaa1111`;
  const sepB = `${PROVIDER}~bbbb2222`;
  h.status.set(C, { state: 'signed-in', identity: { email: 'c@example.com' } });
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
      { id: C, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'order' }, bbbb2222: { strategy: 'order' } },
    placement: { [A]: 'aaaa1111', [B]: 'aaaa1111', [C]: 'bbbb2222' },
  }));

  await expect(runPluginEngineAccountCommand({
    action: 'reorder', providerId: sepA, accountIds: [A, A],
  })).rejects.toThrow('Account not found');

  const origFilesSet = h.files.set.bind(h.files);
  const origFilesGet = h.files.get.bind(h.files);
  const poolPath = path.join(h.root, 'plugin-engine-accounts.json');
  let interceptReorder = true;
  let reorderIntercepted = false;
  let readCount = 0;
  h.files.get = ((key: string) => {
    const val = origFilesGet(key);
    if (key === poolPath && interceptReorder) {
      readCount += 1;
      if (readCount === 2 && val && typeof val === 'object') {
        interceptReorder = false;
        reorderIntercepted = true;
        const copy = structuredClone(val) as { engines: Record<string, { accounts: Array<{ id: string }>; placement?: Record<string, string> }> };
        copy.engines[ENGINE]!.accounts = copy.engines[ENGINE]!.accounts.filter(e => e.id !== A);
        delete copy.engines[ENGINE]!.placement?.[A];
        origFilesSet(poolPath, copy);
        return copy;
      }
    }
    return val;
  }) as typeof h.files.get;
  try {
    await expect(runPluginEngineAccountCommand({
      action: 'reorder', providerId: sepA, accountIds: [B, A],
    })).rejects.toThrow('Account not found');
    expect(reorderIntercepted).toBe(true);
    expect(readPluginEnginePool(ENGINE)?.accounts.map(e => e.id)).toEqual([B, C]);

    readCount = 0;
    let interceptConfigure = true;
    let configureIntercepted = false;
    h.files.get = ((key: string) => {
      const val = origFilesGet(key);
      if (key === poolPath && interceptConfigure) {
        readCount += 1;
        if (readCount === 2 && val && typeof val === 'object') {
          interceptConfigure = false;
          configureIntercepted = true;
          const copy = structuredClone(val) as { engines: Record<string, { placement?: Record<string, string> }> };
          copy.engines[ENGINE]!.placement = { ...copy.engines[ENGINE]!.placement, [B]: 'bbbb2222' };
          origFilesSet(poolPath, copy);
          return copy;
        }
      }
      return val;
    }) as typeof h.files.get;
    await expect(runPluginEngineAccountCommand({
      action: 'configure', providerId: sepA, accountId: B, weight: 7,
    })).rejects.toThrow('Account not found');
    expect(configureIntercepted).toBe(true);
    expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === B)?.weight).toBe(1);
  } finally {
    h.files.get = origFilesGet;
  }
});

it('rejects cross-provider remote session and task usage lookups before and after async reads while keeping local lookup', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  const sepB = `${PROVIDER}~bbbb2222`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' }, bbbb2222: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111', [B]: 'bbbb2222' },
  }));
  h.usage.set(A, { updatedAt: 11, balances: [{ currency: 'USD', amount: '1.00' }] });
  h.usage.set(B, { updatedAt: 22, balances: [{ currency: 'USD', amount: '9.00' }] });
  await writePluginEngineBindings(ENGINE, ['task:probe-b', 'native:probe-b'], B, sepB);

  expect(await readPluginEngineSessionAccount(sepA, { sessionId: 'probe-b', nativeSessionId: 'probe-b' }, {
    remote: true, ownComputer: true, isRemoteOffered: (id) => id === sepA,
  })).toEqual({ providerId: sepA, state: 'unavailable' });
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'probe-b', { requireProviderMatch: true })).toBeNull();
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'probe-b', { fallbackToOriginal: false })).toMatchObject({ updatedAt: 22 });

  await writePluginEngineBindings(ENGINE, ['task:probe-move', 'native:probe-move'], A, sepA);
  h.onReadUsage = async () => {
    await runPluginEngineAccountCommand({ action: 'place', providerId: sepA, accountId: A, target: sepB });
  };
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'probe-move', { requireProviderMatch: true })).toBeNull();
  h.onReadUsage = null;

  const C = `cindy-${OWNER_PREFIX}-00000000-0000-4000-8000-00000000000c`;
  h.status.set(C, { state: 'signed-in', identity: { email: 'c@example.com' } });
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
      { id: C, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' }, bbbb2222: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111', [C]: 'aaaa1111', [B]: 'bbbb2222' },
  }));
  resetPluginEngineAccountsRuntimeForTests();
  let statusHookRan = false;
  h.onReadStatus = async () => {
    statusHookRan = true;
    await runPluginEngineAccountCommand({ action: 'place', providerId: sepA, accountId: A, target: sepB });
  };
  expect(await readPluginEngineSessionAccount(sepA, { sessionId: 'probe-move', nativeSessionId: 'probe-move' }, {
    remote: true, ownComputer: true, isRemoteOffered: () => true,
  })).toEqual({ providerId: sepA, state: 'unavailable' });
  expect(statusHookRan).toBe(true);
});

it('logs only controlled code on failed retirement revocation, drains on next non-read command, and collects all identity fields', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.status.set(A, {
    state: 'signed-in',
    identity: { email: 'alice@example.com', name: 'Alice Smith', detail: 'Acme Org' },
  });
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: A, paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'confirmed@example.com', reloginIdentity: 'relogin@example.com' },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  await readPluginEnginePoolView(sepA, undefined, true);
  expect(listPluginEngineAccountIdentities(sepA).sort()).toEqual([
    'Acme Org', 'Alice Smith', 'alice@example.com', 'confirmed@example.com', 'relogin@example.com',
  ]);

  let failRevoke = true;
  const revoked: string[] = [];
  const onSeparateProviderRetired = vi.fn(async (providerId: string) => {
    if (failRevoke) throw new Error('EACCES /Users/secret/private-prefs.json');
    revoked.push(providerId);
  });
  await expect(runPluginEngineAccountCommand({ action: 'remove-provider', providerId: sepA }, { onSeparateProviderRetired }))
    .rejects.toThrow('remote_access_revoke_failed');
  expect(JSON.stringify(h.warns)).not.toContain('EACCES');
  expect(JSON.stringify(h.warns)).not.toContain('/Users/secret');
  expect(h.warns.at(-1)?.meta).toEqual({
    operation: 'retire_separate_provider',
    phase: 'revoke_remote_access',
    code: 'revoke_failed',
  });

  failRevoke = false;
  await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER }, { onSeparateProviderRetired });
  expect(revoked).toEqual([]);
  await runPluginEngineAccountCommand({ action: 'configure', providerId: PROVIDER, accountId: B, weight: 2 }, { onSeparateProviderRetired });
  expect(revoked).toEqual([sepA]);
});

it('rejects pool mutations after an owner switch during async drain or login without writing the new owner pool', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  await expect(runPluginEngineAccountCommand({ action: 'remove-provider', providerId: sepA }, {
    onSeparateProviderRetired: async () => { throw new Error('boom'); },
  })).rejects.toThrow('remote_access_revoke_failed');

  h.ownerScope = 'owner-b:1';
  h.ownerId = 'owner-b';
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }));
  h.ownerScope = 'owner-a:1';
  h.ownerId = 'owner-a';

  await expect(runPluginEngineAccountCommand({ action: 'configure', providerId: PROVIDER, accountId: 'default', paused: true }, {
    onSeparateProviderRetired: async () => {
      h.ownerScope = 'owner-b:1';
      h.ownerId = 'owner-b';
    },
  })).rejects.toThrow(/Subscription accounts changed/i);
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.paused).toBe(false);

  h.login.mockImplementationOnce(async () => {
    h.ownerScope = 'owner-a:1';
    h.ownerId = 'owner-a';
    return { ok: true };
  });
  await expect(runPluginEngineAccountCommand({
    action: 'add', providerId: PROVIDER, loginKey: 'k-switch', methodId: 'api-key', secret: 'sk-1',
  })).rejects.toThrow(/Subscription accounts changed/i);
  expect(readPluginEnginePool(ENGINE)?.accounts.map(e => e.id)).toEqual(['default']);
});

it('requires allowRemoteExposure for add both before login and inside the access lock after concurrent enable', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  const remoteOpen = new Set<string>([sepA, PROVIDER]);
  const options = {
    isTargetRemotelyAccessible: (id: string) => remoteOpen.has(id),
    withProviderAccessLock: async <T,>(_id: string, work: () => Promise<T>) => work(),
  };

  await expect(runPluginEngineAccountCommand({
    action: 'add', providerId: sepA, loginKey: 'k-deny-1', methodId: 'api-key', secret: 'sk-1',
  }, options)).rejects.toThrow('target_remote_access_confirmation_required');
  await expect(runPluginEngineAccountCommand({
    action: 'add', providerId: PROVIDER, loginKey: 'k-deny-2', methodId: 'api-key', secret: 'sk-1',
  }, options)).rejects.toThrow('target_remote_access_confirmation_required');
  expect(h.login).not.toHaveBeenCalled();

  remoteOpen.delete(sepA);
  h.login.mockImplementationOnce(async (_key: string, dir: string) => {
    remoteOpen.add(sepA);
    h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'race@example.com' } });
    return { ok: true };
  });
  await expect(runPluginEngineAccountCommand({
    action: 'add', providerId: sepA, loginKey: 'k-race', methodId: 'api-key', secret: 'sk-1',
  }, options)).rejects.toThrow('target_remote_access_confirmation_required');
  expect(readPluginEnginePool(ENGINE)?.accounts).toHaveLength(2);

  h.login.mockImplementationOnce(async (_key: string, dir: string) => {
    h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'ok@example.com' } });
    return { ok: true };
  });
  await runPluginEngineAccountCommand({
    action: 'add', providerId: sepA, loginKey: 'k-ok', methodId: 'api-key', secret: 'sk-1', allowRemoteExposure: true,
  }, options);
  expect(readPluginEnginePool(ENGINE)?.accounts).toHaveLength(3);
});

it('guards listPluginEngineSeparateProviders across owner switch without currentRuntime and during boundary pending', async () => {
  h.status.set('default', { state: 'signed-in', identity: { name: 'Alice Private' } });
  await readPluginEnginePoolView(PROVIDER);

  h.ownerScope = 'owner-b:1';
  h.ownerId = 'owner-b';
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
    providers: { '12345678': { strategy: 'rotate' } },
    placement: { default: '12345678' },
  }));
  expect(listPluginEngineSeparateProviders(ENGINE)).toEqual([{ suffix: '12345678' }]);

  h.boundaryPending = true;
  expect(listPluginEngineSeparateProviders(ENGINE)).toEqual([]);
});

it('requires allowRemoteExposure for unconfirmed login, pauses across lock wait, and recovers on confirmation', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'a@example.com' },
      { id: B, paused: true, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  h.status.set('default', { state: 'signed-out' });
  h.status.set(B, { state: 'signed-out' });
  const remoteOpen = new Set<string>([PROVIDER]);
  let holdLock = false;
  let failLock = false;
  let onLockEntered: (() => void) | undefined;
  let releaseLock: (() => void) | undefined;
  const options = {
    isTargetRemotelyAccessible: (id: string) => remoteOpen.has(id),
    withProviderAccessLock: async <T,>(_id: string, work: () => Promise<T>) => {
      if (holdLock) {
        onLockEntered?.();
        await new Promise<void>(resolve => { releaseLock = resolve; });
      }
      if (failLock) throw new Error('lock_timeout');
      return work();
    },
  };

  await expect(runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'l-deny', methodId: 'api-key', secret: 'sk-1',
  }, options)).rejects.toThrow('target_remote_access_confirmation_required');
  expect(h.login).not.toHaveBeenCalled();

  remoteOpen.delete(PROVIDER);
  holdLock = true;
  const lockEntered = new Promise<void>(resolve => { onLockEntered = resolve; });
  h.login.mockImplementationOnce(async () => {
    await expect(runPluginEngineAccountCommand({
      action: 'place', providerId: PROVIDER, accountId: 'default', target: sepA,
    }, options)).rejects.toThrow('Account is in use');
    remoteOpen.add(PROVIDER);
    h.status.set('default', { state: 'signed-in', identity: { email: 'new@example.com' } });
    return { ok: true };
  });
  const racePromise = runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'l-race', methodId: 'api-key', secret: 'sk-1',
  }, options);
  await lockEntered;
  await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:during-lock'], { stayOnProvider: true }))
    .rejects.toThrow('No subscription account is available');
  expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([]);
  holdLock = false;
  releaseLock?.();
  await expect(racePromise).rejects.toThrow('target_remote_access_confirmation_required');

  const pausedDefault = readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default');
  expect(pausedDefault?.paused).toBe(true);
  expect(pausedDefault?.pendingRemoteExposureConfirmation).toBe(true);
  expect(pausedDefault?.lastConfirmedIdentity).toBeUndefined();

  await readPluginEnginePoolView(PROVIDER, undefined, { retryStatus: 'default' });
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.lastConfirmedIdentity).toBeUndefined();

  h.login.mockClear();
  await expect(runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'l-still-denied', methodId: 'api-key', secret: 'sk-1',
  }, options)).rejects.toThrow('target_remote_access_confirmation_required');
  expect(h.login).not.toHaveBeenCalled();

  await expect(runPluginEngineAccountCommand({
    action: 'configure', providerId: PROVIDER, accountId: 'default', paused: false,
  }, options)).rejects.toThrow('target_remote_access_confirmation_required');

  h.login.mockImplementationOnce(async () => {
    h.status.set('default', { state: 'signed-in', identity: { email: 'confirmed@example.com' } });
    return { ok: true };
  });
  await runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'l-ok', methodId: 'api-key', secret: 'sk-1', allowRemoteExposure: true,
  }, options);
  const restoredDefault = readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default');
  expect(restoredDefault?.paused).toBe(false);
  expect(restoredDefault?.pendingRemoteExposureConfirmation).toBeUndefined();
  expect(restoredDefault?.lastConfirmedIdentity).toBe('confirmed@example.com');

  h.login.mockImplementationOnce(async (_k: string, dir: string) => {
    h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'manual@example.com' } });
    return { ok: true };
  });
  await runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: B, loginKey: 'l-manual', methodId: 'api-key', secret: 'sk-1', allowRemoteExposure: true,
  }, options);
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === B)?.paused).toBe(true);

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: pool.accounts.map(e => (e.id === 'default'
      ? { id: 'default', paused: false, limit: 4, weight: 1 } : e)),
  }));
  h.status.set('default', { state: 'signed-out' });
  remoteOpen.delete(PROVIDER);
  resetPluginEngineAccountsRuntimeForTests();
  h.login.mockResolvedValueOnce({ ok: false, error: 'cancelled' });
  await expect(runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'l-cancel', methodId: 'api-key', secret: 'sk-1',
  }, options)).rejects.toThrow('login_cancelled');
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.paused).toBe(false);
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.pendingRemoteExposureConfirmation).toBeUndefined();

  failLock = true;
  h.login.mockImplementationOnce(async () => {
    h.status.set('default', { state: 'signed-in', identity: { email: 'lockfail@example.com' } });
    return { ok: true };
  });
  await expect(runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'l-lockfail', methodId: 'api-key', secret: 'sk-1',
  }, options)).rejects.toThrow('lock_timeout');
  failLock = false;
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.paused).toBe(true);
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.pendingRemoteExposureConfirmation).toBe(true);

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: pool.accounts.map(e => (e.id === 'default'
      ? { id: 'default', paused: false, limit: 4, weight: 1 }
      : e)),
  }));
  h.status.set('default', { state: 'signed-out' });
  resetPluginEngineAccountsRuntimeForTests();
  h.login.mockImplementationOnce(async () => {
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      placement: { ...pool.placement, default: 'aaaa1111' },
    }));
    h.status.set('default', { state: 'signed-in', identity: { email: 'moved@example.com' } });
    return { ok: true };
  });
  await expect(runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'l-moved', methodId: 'api-key', secret: 'sk-1',
  }, options)).rejects.toThrow('Account not found');
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.paused).toBe(true);
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.pendingRemoteExposureConfirmation).toBe(true);

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: pool.accounts.map(e => (e.id === A ? { id: A, paused: false, limit: 4, weight: 1 } : e)),
    placement: { [A]: 'aaaa1111' },
  }));
  h.status.set(A, { state: 'signed-out' });
  resetPluginEngineAccountsRuntimeForTests();
  h.login.mockImplementationOnce(async (_k: string, dir: string) => {
    await expect(runPluginEngineAccountCommand({
      action: 'merge', providerId: sepA, target: PROVIDER,
    }, options)).rejects.toThrow('Account is in use');
    h.status.set(path.basename(dir), { state: 'signed-in', identity: { email: 'a@example.com' } });
    return { ok: true };
  });
  await runPluginEngineAccountCommand({
    action: 'login', providerId: sepA, accountId: A, loginKey: 'l-merge-block', methodId: 'api-key', secret: 'sk-1',
  }, options);

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: pool.accounts.map(e => (e.id === 'default'
      ? { id: 'default', paused: false, limit: 4, weight: 1 } : e)),
    placement: { [A]: 'aaaa1111' },
  }));
  h.status.set('default', { state: 'signed-out' });
  remoteOpen.delete(PROVIDER);
  resetPluginEngineAccountsRuntimeForTests();
  let rollbackProbeEntered: (() => void) | undefined;
  let releaseRollbackProbe: (() => void) | undefined;
  const probeEntered = new Promise<void>(resolve => { rollbackProbeEntered = resolve; });
  h.onReadStatus = async (id) => {
    if (id === 'default' && rollbackProbeEntered) {
      const notify = rollbackProbeEntered;
      rollbackProbeEntered = undefined;
      notify();
      await new Promise<void>(resolve => { releaseRollbackProbe = resolve; });
    }
  };
  h.login.mockReset().mockResolvedValueOnce({ ok: false, error: 'cancelled' });
  try {
    const first = runPluginEngineAccountCommand({
      action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'l-aba-1', methodId: 'api-key', secret: 'sk-1',
    }, options);
    await probeEntered;
    await expect(runPluginEngineAccountCommand({
      action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'l-aba-2', methodId: 'api-key', secret: 'sk-1',
    }, options)).rejects.toThrow('login_in_progress');
    expect(h.login).toHaveBeenCalledTimes(1);
    releaseRollbackProbe?.();
    await expect(first).rejects.toThrow('login_cancelled');
  } finally {
    h.onReadStatus = null;
  }
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.paused).toBe(false);
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.pendingRemoteExposureConfirmation).toBeUndefined();

  h.login.mockImplementationOnce(async () => {
    remoteOpen.add(PROVIDER);
    h.status.set('default', { state: 'signed-in', identity: { email: 'after-aba@example.com' } });
    return { ok: true };
  });
  await expect(runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'l-aba-3', methodId: 'api-key', secret: 'sk-1',
  }, options)).rejects.toThrow('target_remote_access_confirmation_required');
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.paused).toBe(true);
  expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === 'default')?.pendingRemoteExposureConfirmation).toBe(true);
});

it('re-checks remote task and pool usage after async probes and rejects deleted bindings and host-routed pool ids', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  const sampleUsage: GhostHarnessUsage = { updatedAt: 1, windows: [] };
  h.usage.set('default', sampleUsage);
  h.usage.set(A, sampleUsage);
  h.onReadUsage = async (id) => {
    if (id === 'default') {
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool,
        placement: { ...pool.placement, default: 'aaaa1111' },
      }));
    }
  };
  expect(await readPluginEngineTaskUsage(ENGINE, 'task-unbound', { fallbackToOriginal: true, requireProviderMatch: true })).toBeNull();
  h.onReadUsage = null;

  await writePluginEngineBindings(ENGINE, ['task:task-deleted'], B, sepA);
  h.usage.set(B, sampleUsage);
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'task-deleted', { requireProviderMatch: true })).toBeNull();

  expect(await readPluginEnginePoolAccountUsages(`${PROVIDER}@openai`)).toEqual([]);

  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' } });
  h.onReadUsage = () => {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, accounts: { methods: [] } }];
  };
  expect(await readPluginEnginePoolAccountUsages(sepA)).toEqual([]);
});

it('rejects cross-pool routedAccountId and deleted cross-pool bindings before probing when stayOnProvider is set', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  const readStatusSpy = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
  readStatusSpy.mockClear();

  await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:t-routed'], {
    stayOnProvider: true, routedAccountId: A,
  })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  expect(readStatusSpy).not.toHaveBeenCalled();

  await writePluginEngineBindings(ENGINE, ['task:t-del'], B, sepA);
  await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:t-del'], {
    stayOnProvider: true, resuming: true,
  })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  expect(readStatusSpy).not.toHaveBeenCalled();
});

it('guards default resume binding write with assertCurrent and releases lease when handle.close throws', async () => {
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }));
  h.onUpdateAtomic = () => { h.boundaryPending = true; };
  const fakeAgent = {
    startSession: vi.fn(),
  } as unknown as BaseAgent;
  const wrapped = withPluginEngineAccounts(fakeAgent);
  await expect(wrapped.startSession({
    providerId: PROVIDER, sessionId: 's-boundary', resumeSessionId: 'native-1', workingDir: '/tmp', model: 'm1',
  } as StartSessionOptions)).rejects.toBeInstanceOf(AgentStartupStoppedError);
  expect(readPluginEngineBinding(ENGINE, 'task:s-boundary')).toBeUndefined();

  h.onUpdateAtomic = null;
  h.boundaryPending = false;
  h.status.set('default', { state: 'signed-in', identity: { email: 'a@example.com' } });
  h.status.set(A, { state: 'signed-in', identity: { email: 'b@example.com' } });
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  const sepWrapped = withPluginEngineAccounts({
    startSession: vi.fn(async () => {
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool,
        accounts: pool.accounts.map(e => (e.id === A ? { ...e, paused: true } : e)),
      }));
      return {
        id: 'native-close-fail',
        send: async () => {},
        abort: async () => {},
        close: async () => { throw new Error('close exploded'); },
      } as unknown as AgentSessionHandle;
    }),
  } as unknown as BaseAgent);
  await expect(sepWrapped.startSession({
    providerId: `${PROVIDER}~aaaa1111`, sessionId: 's-close', workingDir: '/tmp', model: 'm1',
  } as StartSessionOptions)).rejects.toThrow('close exploded');
  await runPluginEngineAccountCommand({ action: 'remove', providerId: `${PROVIDER}~aaaa1111`, accountId: A });
  expect(readPluginEnginePool(ENGINE)?.accounts.map(e => e.id)).toEqual(['default']);
});

it('persists pendingRemoteRevocations across restarts and owner switches without blocking cancel', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  const sepB = `${PROVIDER}~bbbb2222`;
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' }, bbbb2222: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111', [B]: 'bbbb2222' },
  }));
  await expect(runPluginEngineAccountCommand({ action: 'remove-provider', providerId: sepA }, {
    onSeparateProviderRetired: async () => { throw new Error('offline'); },
  })).rejects.toThrow('remote_access_revoke_failed');
  expect(readPendingPluginEngineRemoteRevocations()).toEqual([sepA]);

  resetPluginEngineAccountsRuntimeForTests();
  const drained: string[] = [];
  await runPluginEngineAccountCommand({ action: 'cancel', providerId: PROVIDER, loginKey: 'missing' }, {
    onSeparateProviderRetired: async (id) => { drained.push(id); },
  });
  expect(drained).toEqual([]);
  expect(readPendingPluginEngineRemoteRevocations()).toEqual([sepA]);

  await runPluginEngineAccountCommand({ action: 'configure', providerId: PROVIDER, accountId: 'default', weight: 2 }, {
    onSeparateProviderRetired: async (id) => { drained.push(id); },
  });
  expect(drained).toEqual([sepA]);
  expect(readPendingPluginEngineRemoteRevocations()).toEqual([]);

  await expect(runPluginEngineAccountCommand({ action: 'remove-provider', providerId: sepB }, {
    onSeparateProviderRetired: async () => {
      h.ownerScope = 'owner-b:1';
      h.ownerId = 'owner-b';
    },
  })).rejects.toThrow(/Subscription accounts changed/i);
  h.ownerScope = 'owner-a:1';
  h.ownerId = 'owner-a';
  expect(readPendingPluginEngineRemoteRevocations()).toEqual([sepB]);
  await runPluginEngineAccountCommand({ action: 'configure', providerId: PROVIDER, accountId: 'default', weight: 3 }, {
    onSeparateProviderRetired: async (id) => { drained.push(id); },
  });
  expect(drained).toEqual([sepA, sepB]);
  expect(readPendingPluginEngineRemoteRevocations()).toEqual([]);
});

it('blocks hosted fallback and usage when accounts capability drops on a persisted pool and wraps open unpooled sessions', async () => {
  const methods = [{ id: 'api-key', label: 'API key', kind: 'secret' as const }];
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, accounts: { methods: [] } }];
  h.usage.set('default', { updatedAt: Date.now(), balances: [{ amount: '27.00', currency: 'USD' }] });
  const neverPooledStart = vi.fn(async () => ({
    id: 'n-never',
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    events: async function* () {},
  }) as unknown as AgentSessionHandle);
  const agent = withPluginEngineAccounts({ kind: 'acp', startSession: neverPooledStart } as unknown as BaseAgent);
  expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(true);
  const legacyHandle = await agent.startSession({
    providerId: PROVIDER, model: 'default', sessionId: 'hosted-legacy', workingDir: '/w',
    deviceHosted: { guest: true },
  } as unknown as StartSessionOptions);
  expect(neverPooledStart).toHaveBeenCalledTimes(1);
  expect(isHostedPluginEngineSessionDispatchable(PROVIDER, 'hosted-legacy')).toBe(true);
  await legacyHandle.close?.();

  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, accounts: { methods } }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
  }));
  h.status.set('default', { state: 'signed-in', identity: { email: 'def@example.com' } });
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' } });
  h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' } });

  const openHandle = await (async () => {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, accounts: { methods: [] } }];
    return agent.startSession({
      providerId: PROVIDER, model: 'default', sessionId: 'hosted-open-default', workingDir: '/w',
      deviceHosted: { guest: true },
    } as unknown as StartSessionOptions);
  })();
  expect(isHostedPluginEngineSessionDispatchable(PROVIDER, 'hosted-open-default')).toBe(true);

  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, accounts: { methods } }];
  await runPluginEngineAccountCommand({ action: 'place', providerId: PROVIDER, accountId: 'default', target: null });
  expect(isHostedPluginEngineSessionDispatchable(PROVIDER, 'hosted-open-default')).toBe(false);
  await expect(openHandle.send({ type: 'user', content: 'hi' } as never)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  await openHandle.close?.();

  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, accounts: { methods: [] } }];
  neverPooledStart.mockClear();
  expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(false);
  await expect(agent.startSession({
    providerId: PROVIDER, model: 'default', sessionId: 'hosted-after-drop', workingDir: '/w',
    deviceHosted: { guest: true },
  } as unknown as StartSessionOptions)).rejects.toThrow(AgentStartupStoppedError);
  expect(neverPooledStart).not.toHaveBeenCalled();
  expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([]);
});

it('rejects same-name fingerprint changes on relogin and requires confirmation for non-unique display names', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111', [B]: 'aaaa1111' },
  }));
  h.status.set(A, { state: 'signed-in', identity: { name: 'Team' }, fingerprint: 'fp-demo-one' });
  h.status.set(B, { state: 'signed-in', identity: { name: 'Team' } });
  await readPluginEnginePoolView(sepA, undefined, true);
  await vi.waitFor(() => {
    expect(readPluginEnginePool(ENGINE)?.accounts.find(row => row.id === A)?.lastConfirmedAccountKey)
      .toMatch(/^plugin:[a-f0-9]{64}$/);
  });

  const lockCalls: string[] = [];
  const options = {
    isTargetRemotelyAccessible: (id: string) => id === sepA,
    withProviderAccessLock: async <T,>(id: string, work: () => Promise<T>) => {
      lockCalls.push(id);
      return work();
    },
  };

  h.login.mockImplementationOnce(async () => {
    h.status.set(A, { state: 'signed-in', identity: { name: 'Team' }, fingerprint: 'fp-demo-two' });
    return { ok: true };
  });
  await expect(runPluginEngineAccountCommand({
    action: 'login', providerId: sepA, accountId: A, loginKey: 'fp-swap', methodId: 'api-key', secret: 'sk-2',
  }, options)).rejects.toThrow('account_mismatch');
  await expect(acquirePluginEngineAccount(sepA, undefined, ['task:fp'], { stayOnProvider: true, routedAccountId: A }))
    .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  const viewAfterSwap = await readPluginEnginePoolView(sepA, undefined, true);
  const viewA = viewAfterSwap.accounts.find(row => row.id === A);
  expect(viewA?.authIssue).toBe('account-mismatch');
  expect(viewA?.accountKey).toBeUndefined();

  await expect(runPluginEngineAccountCommand({
    action: 'login', providerId: sepA, accountId: B, loginKey: 'name-only-deny', methodId: 'api-key', secret: 'sk-3',
  }, options)).rejects.toThrow('target_remote_access_confirmation_required');

  h.login.mockImplementationOnce(async () => {
    h.status.set(B, { state: 'signed-in', identity: { name: 'Team' } });
    return { ok: true };
  });
  await runPluginEngineAccountCommand({
    action: 'login', providerId: sepA, accountId: B, loginKey: 'name-only-ok', methodId: 'api-key', secret: 'sk-3',
    allowRemoteExposure: true,
  }, options);
  expect(lockCalls).toContain(sepA);
});

it('aborts add and login commits when cancelled while waiting on the provider access lock', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1, lastConfirmedIdentity: 'a@example.com' },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  h.status.set('default', { state: 'signed-out' });

  let onEnter!: () => void;
  let release!: () => void;
  const resetGate = () => new Promise<void>(resolve => { onEnter = resolve; });
  const options = {
    isTargetRemotelyAccessible: (id: string) => id === sepA || id === PROVIDER,
    withProviderAccessLock: async <T,>(_id: string, work: () => Promise<T>) => {
      onEnter();
      await new Promise<void>(resolve => { release = resolve; });
      return work();
    },
  };

  let createdDir = '';
  const addEntered = resetGate();
  h.login.mockImplementationOnce(async (_engine, dir) => {
    createdDir = dir ?? '';
    if (createdDir) mkdirSync(createdDir, { recursive: true });
    h.status.set(path.basename(createdDir), { state: 'signed-in', identity: { email: 'cancelled@example.com' } });
    return { ok: true };
  });
  const addPromise = runPluginEngineAccountCommand({
    action: 'add', providerId: sepA, loginKey: 'cancel-add', methodId: 'api-key', secret: 'sk-1', allowRemoteExposure: true,
  }, options);
  await addEntered;
  await runPluginEngineAccountCommand({ action: 'cancel', providerId: sepA, loginKey: 'cancel-add' });
  release();
  await expect(addPromise).rejects.toThrow('login_cancelled');
  expect(readPluginEnginePool(ENGINE)?.accounts).toHaveLength(2);
  expect(createdDir && existsSync(createdDir)).toBe(false);

  const loginEntered = resetGate();
  h.login.mockImplementationOnce(async () => {
    h.status.set('default', { state: 'signed-in', identity: { email: 'cancelled-login@example.com' } });
    return { ok: true };
  });
  const loginPromise = runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'cancel-login', methodId: 'api-key', secret: 'sk-1',
    allowRemoteExposure: true,
  }, options);
  await loginEntered;
  await runPluginEngineAccountCommand({ action: 'cancel', providerId: PROVIDER, loginKey: 'cancel-login' });
  release();
  await expect(loginPromise).rejects.toThrow('login_cancelled');
  const def = readPluginEnginePool(ENGINE)?.accounts.find(entry => entry.id === 'default');
  expect(def?.paused).toBe(true);
  expect(def?.pendingRemoteExposureConfirmation).toBe(true);
  expect(def?.lastConfirmedIdentity).toBeUndefined();
});

it('hides pending remote exposure task balance from remote queries while keeping local reads', async () => {
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: true, limit: 4, weight: 1, pendingRemoteExposureConfirmation: true }],
  }));
  await writePluginEngineBindings(ENGINE, ['task:old-pending'], 'default', PROVIDER);
  const balance: GhostHarnessUsage = { updatedAt: Date.now(), balances: [{ amount: '35.00', currency: 'USD' }] };
  h.usage.set('default', balance);

  expect(await readPluginEngineTaskUsage(ENGINE, 'old-pending', { requireProviderMatch: true, fallbackToOriginal: true })).toBeNull();
  expect(await readPluginEngineTaskUsage(ENGINE, 'unbound-pending', { requireProviderMatch: true, fallbackToOriginal: true })).toBeNull();
  expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(false);
  expect(await readPluginEngineTaskUsage(ENGINE, 'old-pending')).toEqual(balance);
});

it('rejects deleted base-pool bindings before probing when resuming and rebinds for new tasks', async () => {
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: B, paused: false, limit: 4, weight: 1 }],
  }));
  h.status.set(A, { state: 'signed-in', identity: { email: 'gone@example.com' } });
  h.status.set(B, { state: 'signed-in', identity: { email: 'stay@example.com' } });
  await writePluginEngineBindings(ENGINE, ['native:old'], A, PROVIDER);
  resetPluginEngineAccountsRuntimeForTests();

  const probed: string[] = [];
  h.onReadStatus = (id) => { probed.push(`status:${id}`); };
  h.onReadUsage = (id) => { probed.push(`usage:${id}`); };
  await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['native:old'], { stayOnProvider: true, resuming: true }))
    .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  expect(probed).toEqual([]);

  const lease = await acquirePluginEngineAccount(PROVIDER, undefined, ['native:old'], { stayOnProvider: true, resuming: false });
  expect(lease?.accountId).toBe(B);
  expect(probed.some(entry => entry.endsWith(`:${A}`))).toBe(false);
  lease?.release();
});

it('changes plugin quota cache key across structural, pause, identity, and runtime reset changes while permitting cold fill', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111', [B]: 'aaaa1111' },
  }));
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a' });
  h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' }, fingerprint: 'fp-b' });

  const cold = readPluginEngineQuotaCacheKey(sepA);
  expect(cold).not.toContain('a@example.com');
  expect(cold).not.toContain('fp-a');
  await readPluginEnginePoolAccountUsages(sepA);
  const warm = readPluginEngineQuotaCacheKey(sepA);
  expect(warm).not.toBe(cold);
  expect(isPluginEngineQuotaCacheKeyCompatible(cold, warm)).toBe(true);

  await runPluginEngineAccountCommand({ action: 'configure', providerId: sepA, accountId: A, paused: true });
  const paused = readPluginEngineQuotaCacheKey(sepA);
  expect(isPluginEngineQuotaCacheKeyCompatible(warm, paused)).toBe(false);

  await runPluginEngineAccountCommand({ action: 'configure', providerId: sepA, accountId: A, paused: false });
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a2' });
  await readPluginEnginePoolView(sepA, undefined, true);
  const changedFp = readPluginEngineQuotaCacheKey(sepA);
  expect(isPluginEngineQuotaCacheKeyCompatible(warm, changedFp)).toBe(false);

  await runPluginEngineAccountCommand({ action: 'remove', providerId: sepA, accountId: A });
  const removed = readPluginEngineQuotaCacheKey(sepA);
  expect(isPluginEngineQuotaCacheKeyCompatible(changedFp, removed)).toBe(false);
});

it('passes unpooled defaultProfile assertCurrent into ACP and checks all resume bindings', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  const methods = [{ id: 'api-key', label: 'API Key', kind: 'secret' }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [] }, reportsUsage: true }];

  type NativeCapability = { defaultProfile?: boolean; configDir?: string; assertCurrent(): void };
  let firstEntered!: () => void;
  const firstEnteredPromise = new Promise<void>(resolve => { firstEntered = resolve; });
  let releaseFirst!: () => void;
  const firstClose = vi.fn(async () => undefined);
  const capabilities: Array<NativeCapability | undefined> = [];
  const start = vi.fn(async (options: StartSessionOptions) => {
    const cap = (options as unknown as Record<symbol, NativeCapability | undefined>)[NATIVE_SUBSCRIPTION_ACCOUNT];
    capabilities.push(cap);
    if (options.sessionId === 'unpooled-1') {
      firstEntered();
      await new Promise<void>(resolve => { releaseFirst = resolve; });
      return { close: firstClose, send: vi.fn(), interrupt: vi.fn(), events: (async function* () {})() } as unknown as AgentSessionHandle;
    }
    return { close: vi.fn(async () => undefined), send: vi.fn(), interrupt: vi.fn(), events: (async function* () {})() } as unknown as AgentSessionHandle;
  });
  const wrapped = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);

  const firstPromise = wrapped.startSession({
    providerId: PROVIDER, sessionId: 'unpooled-1', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions);
  await firstEnteredPromise;
  expect(capabilities[0]?.defaultProfile).toBe(true);
  expect(capabilities[0]?.configDir).toBe('');
  expect(() => capabilities[0]?.assertCurrent()).not.toThrow();

  h.harnesses = [{ ...h.harnesses[0], accounts: { methods }, reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    placement: { default: 'aaaa1111' },
  }));
  expect(() => capabilities[0]?.assertCurrent()).toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  releaseFirst();
  await expect(firstPromise).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  expect(firstClose).toHaveBeenCalledTimes(1);

  await updatePluginEnginePool(ENGINE, pool => ({ ...pool, placement: { [A]: 'aaaa1111' } }));
  h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [] }, reportsUsage: true }];
  const secondHandle = await wrapped.startSession({
    providerId: PROVIDER, sessionId: 'unpooled-2', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions);
  expect(isHostedPluginEngineSessionDispatchable(PROVIDER, 'unpooled-2')).toBe(true);
  expect(() => capabilities[1]?.assertCurrent()).not.toThrow();

  h.harnesses = [{ ...h.harnesses[0], accounts: { methods }, reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({ ...pool, placement: { default: 'aaaa1111' } }));
  expect(isHostedPluginEngineSessionDispatchable(PROVIDER, 'unpooled-2')).toBe(false);
  expect(() => capabilities[1]?.assertCurrent()).toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  await secondHandle.close?.();

  await updatePluginEnginePool(ENGINE, pool => ({ ...pool, placement: { [A]: 'aaaa1111' } }));
  h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [] }, reportsUsage: true }];
  await writePluginEngineBindings(ENGINE, ['task:prior'], 'default', PROVIDER);
  await writePluginEngineBindings(ENGINE, ['native:split'], A, sepA);
  expect(isPluginEngineDefaultAccountOnBase(ENGINE, 'prior')).toBe(true);
  start.mockClear();
  await expect(wrapped.startSession({
    providerId: PROVIDER, sessionId: 'prior', resumeSessionId: 'split', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  expect(start).not.toHaveBeenCalled();

  const okHandle = await wrapped.startSession({
    providerId: PROVIDER, sessionId: 'prior', resumeSessionId: 'unseen-native', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions);
  expect(start).toHaveBeenCalledTimes(1);
  await okHandle.close?.();
});

it('blocks external fingerprint swaps and email-to-name relogin downgrades without clearing isolation', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  const sepB = `${PROVIDER}~bbbb2222`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' }, bbbb2222: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111', [B]: 'bbbb2222' },
  }));
  h.status.set('default', { state: 'signed-in', identity: { name: 'Base' }, fingerprint: 'fp-def-1' });
  h.status.set(A, { state: 'signed-in', identity: { name: 'Team' }, fingerprint: 'fp-1' });
  h.status.set(B, { state: 'signed-in', identity: { email: 'me@example.com' } });
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  await readPluginEnginePoolView(sepA, undefined, true);
  await readPluginEnginePoolView(sepB, undefined, true);
  await vi.waitFor(() => {
    const accounts = readPluginEnginePool(ENGINE)?.accounts ?? [];
    expect(accounts.find(row => row.id === 'default')?.lastConfirmedAccountKey).toBeTruthy();
    expect(accounts.find(row => row.id === A)?.lastConfirmedAccountKey).toBeTruthy();
    expect(accounts.find(row => row.id === B)?.lastConfirmedIdentity).toBe('me@example.com');
  });

  const leaseA = await acquirePluginEngineAccount(sepA, undefined, ['task:stay-a'], { stayOnProvider: true });
  expect(() => leaseA?.assertDispatchable()).not.toThrow();

  h.status.set(A, { state: 'signed-in', identity: { name: 'Team' }, fingerprint: 'fp-2' });
  h.usage.set(A, { updatedAt: Date.now(), balances: [{ amount: '99.00', currency: 'USD' }] });
  const swappedView = await readPluginEnginePoolView(sepA, undefined, true);
  const viewA = swappedView.accounts.find(row => row.id === A);
  expect(viewA?.authIssue).toBe('account-mismatch');
  expect(viewA?.status).toBe('signed-out');
  expect(viewA?.accountKey).toBeUndefined();
  expect(viewA?.usage).toBeUndefined();
  expect(() => leaseA?.assertDispatchable()).toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
  leaseA?.release();
  await expect(acquirePluginEngineAccount(sepA, undefined, ['task:stay-a-2'], { stayOnProvider: true }))
    .rejects.toThrow('[PLUGIN_ENGINE_POOL_UNAVAILABLE] login');
  expect(await readPluginEnginePoolAccountUsages(sepA)).toEqual([]);

  h.status.set('default', { state: 'signed-in', identity: { name: 'Base' }, fingerprint: 'fp-def-2' });
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(false);

  h.status.set(B, { state: 'signed-out' });
  h.login.mockImplementationOnce(async () => {
    h.status.set(B, { state: 'signed-in', identity: { name: 'me@example.com' } });
    return { ok: true };
  });
  await expect(runPluginEngineAccountCommand({
    action: 'login', providerId: sepB, accountId: B, loginKey: 'email-downgrade', methodId: 'api-key', secret: 'sk-1',
  })).rejects.toThrow('account_mismatch');
  expect(readPluginEnginePool(ENGINE)?.accounts.find(row => row.id === B)).toMatchObject({
    reloginIdentity: 'me@example.com',
    reloginRequireEmail: true,
  });
  await expect(acquirePluginEngineAccount(sepB, undefined, ['task:b-stay'], { stayOnProvider: true }))
    .rejects.toThrow('[PLUGIN_ENGINE_POOL_UNAVAILABLE] login');
  await expect(acquirePluginEngineAccount(sepB, undefined, ['task:b-local']))
    .rejects.toThrow('[PLUGIN_ENGINE_POOL_UNAVAILABLE] login');
  expect(await readPluginEnginePoolAccountUsages(sepB)).toEqual([]);
  const downgradeView = await readPluginEnginePoolView(sepB, undefined, true);
  expect(downgradeView.accounts.find(row => row.id === B)).toMatchObject({
    authIssue: 'account-mismatch',
    status: 'signed-out',
  });
  expect(readPluginEnginePool(ENGINE)?.accounts.find(row => row.id === B)).toMatchObject({
    reloginIdentity: 'me@example.com',
    reloginRequireEmail: true,
  });
  await expect(runPluginEngineAccountCommand({
    action: 'login', providerId: sepB, accountId: B, loginKey: 'email-downgrade-retry', methodId: 'api-key', secret: 'sk-2',
  })).rejects.toThrow('account_signed_in_elsewhere');

  h.status.set(B, { state: 'signed-in', identity: { email: 'me@example.com' } });
  await readPluginEnginePoolView(sepB, undefined, true);
  await vi.waitFor(() => {
    const row = readPluginEnginePool(ENGINE)?.accounts.find(entry => entry.id === B);
    expect(row?.reloginIdentity).toBeUndefined();
    expect(row?.reloginRequireEmail).toBeUndefined();
  });
});

it('isolates cached and in-flight usage across identity switches within the freshness window', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  h.status.set(A, { state: 'signed-in', identity: { email: 'old@example.com', name: 'OldDisplay' } });
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · OldDisplay', remainingPercent: 17 }] });
  expect(await readPluginEnginePoolAccountUsages(sepA)).toMatchObject([
    { usage: { windows: [{ label: 'Weekly · OldDisplay', remainingPercent: 17 }] } },
  ]);

  h.status.set(A, { state: 'signed-in', identity: { email: 'new@example.com', name: 'NewDisplay' } });
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · NewDisplay', remainingPercent: 89 }] });
  h.invalidateUsage.mockClear();
  await readPluginEnginePoolView(sepA, undefined, { retryStatus: true });
  expect(h.invalidateUsage).toHaveBeenCalled();
  const afterSwitch = await readPluginEnginePoolAccountUsages(sepA);
  expect(afterSwitch).toMatchObject([
    { usage: { windows: [{ label: 'Weekly · NewDisplay', remainingPercent: 89 }] } },
  ]);

  let usageEntered!: () => void;
  const usageEnteredPromise = new Promise<void>(resolve => { usageEntered = resolve; });
  let releaseUsage!: () => void;
  let blockOnce = true;
  h.onReadUsage = async (id) => {
    if (id !== A || !blockOnce) return;
    blockOnce = false;
    usageEntered();
    await new Promise<void>(resolve => { releaseUsage = resolve; });
  };
  const inflightView = readPluginEnginePoolView(sepA, undefined, true);
  await usageEnteredPromise;
  h.status.set(A, { state: 'signed-in', identity: { email: 'third@example.com', name: 'ThirdDisplay' } });
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · ThirdDisplay', remainingPercent: 42 }] });
  const thirdView = readPluginEnginePoolView(sepA, undefined, true);
  await vi.waitFor(() => {
    expect(readPluginEnginePool(ENGINE)?.accounts.find(entry => entry.id === A)?.lastConfirmedIdentity).toBe('third@example.com');
  });
  expect(await readPluginEnginePoolAccountUsages(sepA)).toMatchObject([
    { usage: { windows: [{ label: 'Weekly · ThirdDisplay', remainingPercent: 42 }] } },
  ]);
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · StaleNew', remainingPercent: 89 }] });
  releaseUsage();
  await Promise.all([inflightView, thirdView]);
  expect(await readPluginEnginePoolAccountUsages(sepA)).toMatchObject([
    { usage: { windows: [{ label: 'Weekly · ThirdDisplay', remainingPercent: 42 }] } },
  ]);
});

it('pauses an unverified open slot when login is cancelled before the plugin returns credentials', async () => {
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }));
  h.status.set('default', { state: 'signed-out' });
  const options = {
    isTargetRemotelyAccessible: (id: string) => id === PROVIDER,
    withProviderAccessLock: async <T,>(_id: string, work: () => Promise<T>) => work(),
  };

  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let finishLogin!: (value: { ok: true }) => void;
  h.login.mockImplementationOnce(async () => {
    entered();
    return new Promise<{ ok: true }>(resolve => { finishLogin = resolve; });
  });
  const loginPromise = runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'early-cancel', methodId: 'api-key', secret: 'sk-1',
    allowRemoteExposure: true,
  }, options);
  await enteredPromise;
  await runPluginEngineAccountCommand({ action: 'cancel', providerId: PROVIDER, loginKey: 'early-cancel' });
  h.status.set('default', { state: 'signed-in', identity: { email: 'late@example.com' } });
  finishLogin({ ok: true });
  await expect(loginPromise).rejects.toThrow('login_cancelled');
  expect(readPluginEnginePool(ENGINE)?.accounts.find(entry => entry.id === 'default')).toMatchObject({
    paused: true,
    pendingRemoteExposureConfirmation: true,
    autoPausedForRemoteExposure: true,
  });
  await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:late'], { stayOnProvider: true }))
    .rejects.toThrow('No subscription account is available');

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }));
  h.status.set('default', { state: 'signed-out' });
  let entered2!: () => void;
  const enteredPromise2 = new Promise<void>(resolve => { entered2 = resolve; });
  let finishLogin2!: (value: { ok: false; error: 'cancelled' }) => void;
  h.login.mockImplementationOnce(async () => {
    entered2();
    return new Promise<{ ok: false; error: 'cancelled' }>(resolve => { finishLogin2 = resolve; });
  });
  const loginPromise2 = runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'early-cancel-out', methodId: 'api-key', secret: 'sk-2',
    allowRemoteExposure: true,
  }, options);
  await enteredPromise2;
  await runPluginEngineAccountCommand({ action: 'cancel', providerId: PROVIDER, loginKey: 'early-cancel-out' });
  finishLogin2({ ok: false, error: 'cancelled' });
  await expect(loginPromise2).rejects.toThrow('login_cancelled');
  const def = readPluginEnginePool(ENGINE)?.accounts.find(entry => entry.id === 'default');
  expect(def?.paused).toBe(false);
  expect(def?.pendingRemoteExposureConfirmation).toBeUndefined();
});

it('preserves committed add, create, and login results when cancelled during lock release', async () => {
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }));
  h.status.set('default', { state: 'signed-out' });

  let afterWork!: () => void;
  let releaseLock!: () => void;
  const resetGate = () => new Promise<void>(resolve => { afterWork = resolve; });
  const options = {
    isTargetRemotelyAccessible: (id: string) => id === PROVIDER,
    withProviderAccessLock: async <T,>(_id: string, work: () => Promise<T>) => {
      const result = await work();
      afterWork();
      await new Promise<void>(resolve => { releaseLock = resolve; });
      return result;
    },
  };

  let addedDir = '';
  const addCommitted = resetGate();
  h.login.mockImplementationOnce(async (_engine, dir) => {
    addedDir = dir ?? '';
    if (addedDir) mkdirSync(addedDir, { recursive: true });
    h.status.set(path.basename(addedDir), { state: 'signed-in', identity: { email: 'added@example.com' } });
    return { ok: true };
  });
  const addPromise = runPluginEngineAccountCommand({
    action: 'add', providerId: PROVIDER, loginKey: 'add-late-cancel', methodId: 'api-key', secret: 'sk-1',
    allowRemoteExposure: true,
  }, options);
  await addCommitted;
  await runPluginEngineAccountCommand({ action: 'cancel', providerId: PROVIDER, loginKey: 'add-late-cancel' });
  releaseLock();
  await expect(addPromise).resolves.toBeDefined();
  expect(readPluginEnginePool(ENGINE)?.accounts.some(entry => entry.id === path.basename(addedDir))).toBe(true);
  expect(addedDir && existsSync(addedDir)).toBe(true);

  const loginCommitted = resetGate();
  h.login.mockImplementationOnce(async () => {
    h.status.set('default', { state: 'signed-in', identity: { email: 'def@example.com' } });
    return { ok: true };
  });
  const loginPromise = runPluginEngineAccountCommand({
    action: 'login', providerId: PROVIDER, accountId: 'default', loginKey: 'login-late-cancel', methodId: 'api-key', secret: 'sk-2',
    allowRemoteExposure: true,
  }, options);
  await loginCommitted;
  await runPluginEngineAccountCommand({ action: 'cancel', providerId: PROVIDER, loginKey: 'login-late-cancel' });
  releaseLock();
  await expect(loginPromise).resolves.toBeDefined();
  expect(readPluginEnginePool(ENGINE)?.accounts.find(entry => entry.id === 'default')).toMatchObject({
    paused: false,
    lastConfirmedIdentity: 'def@example.com',
  });

  let createdDir = '';
  h.login.mockImplementationOnce(async (_engine, dir) => {
    createdDir = dir ?? '';
    if (createdDir) mkdirSync(createdDir, { recursive: true });
    h.status.set(path.basename(createdDir), { state: 'signed-in', identity: { email: 'created@example.com' } });
    h.onUpdateAtomic = () => {
      h.onUpdateAtomic = null;
      void runPluginEngineAccountCommand({ action: 'cancel', providerId: PROVIDER, loginKey: 'create-late-cancel' });
    };
    return { ok: true };
  });
  await expect(runPluginEngineAccountCommand({
    action: 'create', providerId: PROVIDER, loginKey: 'create-late-cancel', methodId: 'api-key', secret: 'sk-3',
  })).resolves.toBeDefined();
  expect(readPluginEnginePool(ENGINE)?.accounts.some(entry => entry.id === path.basename(createdDir))).toBe(true);
  expect(createdDir && existsSync(createdDir)).toBe(true);
});

it('reflects persisted identity mutations in quota cache keys when runtime status is warm', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a' });
  await readPluginEnginePoolAccountUsages(sepA);
  await vi.waitFor(() => {
    expect(readPluginEnginePool(ENGINE)?.accounts.find(entry => entry.id === A)?.lastConfirmedAccountKey).toBeTruthy();
  });
  const key1 = readPluginEngineQuotaCacheKey(sepA);
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: pool.accounts.map(entry => entry.id === A
      ? { ...entry, lastConfirmedAccountKey: `plugin:${'b'.repeat(64)}`, lastConfirmedIdentity: 'other@example.com' }
      : entry),
  }));
  const key2 = readPluginEngineQuotaCacheKey(sepA);
  expect(key2).not.toBe(key1);
  expect(isPluginEngineQuotaCacheKeyCompatible(key1, key2)).toBe(false);
});

it('keeps confirmed identity conflicts blocked across status failure, auth failure, restart, and cold budget', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  await writePluginEngineBindings(ENGINE, ['task:a-1'], A, sepA);
  h.status.set('default', { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-def-1' });
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a-1' });
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  await readPluginEnginePoolView(sepA, undefined, true);
  await vi.waitFor(() => {
    const accounts = readPluginEnginePool(ENGINE)?.accounts ?? [];
    expect(accounts.find(entry => entry.id === 'default')?.lastConfirmedAccountKey).toBeTruthy();
    expect(accounts.find(entry => entry.id === A)?.lastConfirmedAccountKey).toBeTruthy();
  });

  const leaseDef = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:def-1'], { stayOnProvider: true });
  const leaseA = await acquirePluginEngineAccount(sepA, undefined, ['task:a-1'], { stayOnProvider: true, resuming: true });
  h.status.set('default', { state: 'signed-in', identity: { name: 'BobPrivate' }, fingerprint: 'fp-def-2' });
  h.status.set(A, { state: 'signed-in', identity: { name: 'OtherA' }, fingerprint: 'fp-a-2' });
  h.usage.set('default', { updatedAt: Date.now(), windows: [{ label: 'Weekly · BobPrivate', remainingPercent: 91 }] });
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · OtherA', remainingPercent: 88 }] });
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  await readPluginEnginePoolView(sepA, undefined, true);
  expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(false);
  expect(await readPluginEngineSessionAccount(sepA, { sessionId: 'a-1' }))
    .toMatchObject({ state: 'bound', account: { blocked: true, status: 'signed-out' } });

  await vi.waitFor(() => {
    const accounts = readPluginEnginePool(ENGINE)?.accounts ?? [];
    expect(accounts.find(entry => entry.id === 'default')?.reloginAccountKey).toBeTruthy();
    expect(accounts.find(entry => entry.id === A)?.reloginAccountKey).toBeTruthy();
  });

  h.status.delete('default');
  h.status.delete(A);
  const failedDefView = await readPluginEnginePoolView(PROVIDER, undefined, true);
  const failedAView = await readPluginEnginePoolView(sepA, undefined, true);
  expect(failedDefView.accounts.find(entry => entry.id === 'default')).toMatchObject({
    authIssue: 'account-mismatch', status: 'signed-out',
  });
  expect(failedAView.accounts.find(entry => entry.id === A)).toMatchObject({
    authIssue: 'account-mismatch', status: 'signed-out',
  });
  expect(failedAView.accounts.find(entry => entry.id === A)?.usage).toBeUndefined();
  expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(false);
  expect(() => leaseDef?.assertDispatchable()).toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
  expect(() => leaseA?.assertDispatchable()).toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
  await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:def-2'], { stayOnProvider: true }))
    .rejects.toThrow('[PLUGIN_ENGINE_POOL_UNAVAILABLE] login');
  await expect(acquirePluginEngineAccount(sepA, undefined, ['task:a-1'], { stayOnProvider: true, resuming: true }))
    .rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
  expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([]);
  expect(await readPluginEngineTaskUsage(ENGINE, 'def-1', { requireProviderMatch: true })).toBeNull();
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'a-1', { requireProviderMatch: true })).toBeNull();

  const authError = Object.assign(new Error('Auth required'), { name: 'AcpAuthRequiredError' });
  expect(leaseDef?.observeFailure(authError, undefined, 'run')).toBe(true);
  expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(false);
  leaseDef?.release();
  leaseA?.release();

  resetPluginEngineAccountsRuntimeForTests();
  expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(false);
  await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:def-3'], { stayOnProvider: true }))
    .rejects.toThrow('[PLUGIN_ENGINE_POOL_UNAVAILABLE] login');
  await expect(acquirePluginEngineAccount(sepA, undefined, ['task:a-1'], { stayOnProvider: true, resuming: true }))
    .rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');

  const savedHarnesses = h.harnesses;
  h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [] }, reportsUsage: true }];
  expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([]);
  h.harnesses = savedHarnesses;

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: pool.accounts.map(entry => ({
      ...entry,
      reloginAccountKey: undefined,
      reloginIdentity: undefined,
      reloginRequireEmail: undefined,
    })),
  }));
  resetPluginEngineAccountsRuntimeForTests();
  await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:def-4'], { stayOnProvider: true }))
    .rejects.toThrow('No subscription account is available');
  await expect(acquirePluginEngineAccount(sepA, undefined, ['task:a-1'], { stayOnProvider: true, resuming: true }))
    .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
});

it('withholds shared usage and retains name and detail when default status read fails', async () => {
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }));
  h.status.set('default', {
    state: 'signed-in',
    identity: { email: 'alice@example.com', name: 'AliceSecretName', detail: 'SecretOrg' },
  });
  h.usage.set('default', {
    updatedAt: Date.now(),
    windows: [{ label: 'Weekly · AliceSecretName · SecretOrg', remainingPercent: 55 }],
  });
  expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toMatchObject([
    { usage: { windows: [{ label: 'Weekly · AliceSecretName · SecretOrg', remainingPercent: 55 }] } },
  ]);

  h.status.delete('default');
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  expect(listPluginEngineAccountIdentities(PROVIDER)).toEqual(
    expect.arrayContaining(['alice@example.com', 'AliceSecretName', 'SecretOrg']),
  );
  expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([]);

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }));
  resetPluginEngineAccountsRuntimeForTests();
  expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([{
    usage: null,
    routing: { admissible: true, supportedModels: undefined, coolingScopes: {} },
  }]);
});

it('does not share or promote unknown-identity usage reads across cold start and signed-out transitions', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  await writePluginEngineBindings(ENGINE, ['task:cold-a'], A, sepA);
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · OldUserName', remainingPercent: 17 }] });
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'cold-a')).toMatchObject({
    windows: [{ label: 'Weekly · OldUserName', remainingPercent: 17 }],
  });

  h.status.set(A, { state: 'signed-in', identity: { email: 'new@example.com', name: 'NewUserName' } });
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · NewUserName', remainingPercent: 89 }] });
  h.invalidateUsage.mockClear();
  const view = await readPluginEnginePoolView(sepA);
  expect(h.invalidateUsage).toHaveBeenCalled();
  expect(view.accounts.find(entry => entry.id === A)?.usage).toMatchObject({
    plugin: { windows: [{ label: 'Weekly · NewUserName', remainingPercent: 89 }] },
  });
  expect(await readPluginEnginePoolAccountUsages(sepA)).toMatchObject([
    { usage: { windows: [{ label: 'Weekly · NewUserName', remainingPercent: 89 }] } },
  ]);

  let usageEntered!: () => void;
  const usageEnteredPromise = new Promise<void>(resolve => { usageEntered = resolve; });
  let releaseUsage!: () => void;
  let blockOnce = true;
  h.onReadUsage = async (id) => {
    if (id !== A || !blockOnce) return;
    blockOnce = false;
    usageEntered();
    await new Promise<void>(resolve => { releaseUsage = resolve; });
  };
  resetPluginEngineAccountsRuntimeForTests();
  h.status.set(A, { state: 'signed-out' });
  await readPluginEnginePoolView(sepA, undefined, true);
  const directTaskUsage = readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'cold-a');
  await usageEnteredPromise;

  h.status.set(A, { state: 'signed-in', identity: { email: 'after@example.com', name: 'AfterOut' } });
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · AfterOut', remainingPercent: 73 }] });
  h.invalidateUsage.mockClear();
  await readPluginEnginePoolView(sepA, undefined, true);
  const guestRead = await readPluginEnginePoolAccountUsages(sepA);
  expect(h.invalidateUsage).toHaveBeenCalled();
  expect(guestRead).toMatchObject([
    { usage: { windows: [{ label: 'Weekly · AfterOut', remainingPercent: 73 }] } },
  ]);

  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · StaleBrief', remainingPercent: 23 }] });
  releaseUsage();
  expect(await directTaskUsage).toBeNull();
  expect(await readPluginEnginePoolAccountUsages(sepA)).toMatchObject([
    { usage: { windows: [{ label: 'Weekly · AfterOut', remainingPercent: 73 }] } },
  ]);
});

it('rejects mismatched cold fills, warm fingerprint additions, and same-email name changes in quota cache keys', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  const cold = readPluginEngineQuotaCacheKey(sepA);
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1, lastConfirmedAccountKey: `plugin:${'f'.repeat(64)}` }],
  }));
  const coldWithForeignPersisted = readPluginEngineQuotaCacheKey(sepA);
  expect(isPluginEngineQuotaCacheKeyCompatible(cold, coldWithForeignPersisted)).toBe(false);

  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com', name: 'Name1' }, fingerprint: 'fp-1' });
  await readPluginEnginePoolView(sepA, undefined, true);
  expect(isPluginEngineQuotaCacheKeyCompatible(cold, readPluginEngineQuotaCacheKey(sepA))).toBe(false);

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
  }));
  resetPluginEngineAccountsRuntimeForTests();
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com', name: 'Name1' } });
  await readPluginEnginePoolView(sepA, undefined, true);
  const warmNoFp = readPluginEngineQuotaCacheKey(sepA);
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com', name: 'Name2' } });
  const changed = vi.fn();
  const stop = onPluginEngineAccountsChanged(changed);
  try {
    await readPluginEnginePoolView(sepA, undefined, true);
  } finally {
    stop();
  }
  const warmRenamed = readPluginEngineQuotaCacheKey(sepA);
  expect(warmRenamed).not.toBe(warmNoFp);
  expect(isPluginEngineQuotaCacheKeyCompatible(warmNoFp, warmRenamed)).toBe(false);
  expect(changed.mock.calls.some(([, kind]) => kind === undefined)).toBe(true);

  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com', name: 'Name2' }, fingerprint: 'fp-new' });
  await readPluginEnginePoolView(sepA, undefined, true);
  expect(isPluginEngineQuotaCacheKeyCompatible(warmRenamed, readPluginEngineQuotaCacheKey(sepA))).toBe(false);
});

it('rejects remote task usage when an active binding requires relogin', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1, reloginIdentity: 'TeamExpected' }],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  await writePluginEngineBindings(ENGINE, ['task:t-rel'], A, sepA);
  h.status.set(A, { state: 'signed-in', identity: { name: 'OtherActual' } });
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · OtherActual', remainingPercent: 77 }] });
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 't-rel', { requireProviderMatch: true })).toBeNull();

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1, reloginIdentity: 'me@example.com', reloginRequireEmail: true }],
  }));
  h.status.delete(A);
  await readPluginEnginePoolView(sepA, undefined, true);
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 66 }] });
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 't-rel', { requireProviderMatch: true })).toBeNull();
});

it('invalidates in-flight and completed unknown-identity usage when failed status recovers to the same identity', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  await writePluginEngineBindings(ENGINE, ['task:local-a'], A, sepA);

  const alice = { state: 'signed-in' as const, identity: { email: 'alice@example.com', name: 'Alice' } };
  h.status.set('default', alice);
  h.usage.set('default', { updatedAt: Date.now(), windows: [{ label: 'Weekly · Alice', remainingPercent: 80 }] });
  await readPluginEnginePoolView(PROVIDER, undefined, true);

  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let blockDefault = true;
  h.onReadUsage = async (id) => {
    if (id !== 'default' || !blockDefault) return;
    blockDefault = false;
    entered();
    await new Promise<void>(resolve => { release = resolve; });
  };
  h.status.delete('default');
  h.usage.set('default', { updatedAt: Date.now(), windows: [{ label: 'Weekly · OtherSecret', remainingPercent: 11 }] });
  const failedView = readPluginEnginePoolView(PROVIDER, undefined, true);
  await enteredPromise;

  h.status.set('default', alice);
  h.usage.set('default', { updatedAt: Date.now(), windows: [{ label: 'Weekly · Alice', remainingPercent: 95 }] });
  h.invalidateUsage.mockClear();
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  expect(h.invalidateUsage).toHaveBeenCalled();
  release();
  await failedView;
  expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toMatchObject([
    { usage: { windows: [{ label: 'Weekly · Alice', remainingPercent: 95 }] } },
  ]);

  h.onReadUsage = null;
  h.status.delete('default');
  h.usage.set('default', { updatedAt: Date.now(), windows: [{ label: 'Weekly · OtherPost', remainingPercent: 13 }] });
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  h.status.set('default', alice);
  h.usage.set('default', { updatedAt: Date.now(), windows: [{ label: 'Weekly · Alice', remainingPercent: 94 }] });
  h.invalidateUsage.mockClear();
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  expect(h.invalidateUsage).toHaveBeenCalled();

  const lease = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:auth-rec']);
  expect(lease).not.toBeNull();
  let authEntered!: () => void;
  let authRelease!: () => void;
  const authEnteredPromise = new Promise<void>(resolve => { authEntered = resolve; });
  let blockAuth = true;
  h.onReadUsage = async (id) => {
    if (id !== 'default' || !blockAuth) return;
    blockAuth = false;
    authEntered();
    await new Promise<void>(resolve => { authRelease = resolve; });
  };
  const inFlightAuth = readPluginEnginePoolView(PROVIDER, undefined, { refreshUsageAccountId: 'default' });
  await authEnteredPromise;
  lease!.observeFailure(Object.assign(new Error('Auth required'), { name: 'AcpAuthRequiredError' }), undefined, 'run');
  lease!.release();
  h.status.set('default', alice);
  h.invalidateUsage.mockClear();
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  expect(h.invalidateUsage).toHaveBeenCalled();
  authRelease();
  await inFlightAuth;

  h.onReadUsage = null;
  h.status.set(A, alice);
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · Alice', remainingPercent: 80 }] });
  await readPluginEnginePoolView(sepA, undefined, true);
  let sepUsageCalls = 0;
  h.onReadUsage = (id) => { if (id === A) sepUsageCalls += 1; };
  h.status.delete(A);
  await readPluginEnginePoolView(sepA, undefined, true);
  sepUsageCalls = 0;
  await readPluginEnginePoolView(sepA, undefined, { refreshUsageAccountId: A });
  expect(sepUsageCalls).toBe(0);
  await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'local-a');
  expect(sepUsageCalls).toBe(1);
  h.status.set(A, alice);
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · Alice', remainingPercent: 92 }] });
  h.invalidateUsage.mockClear();
  await readPluginEnginePoolView(sepA, undefined, { refreshUsageAccountId: A });
  expect(h.invalidateUsage).toHaveBeenCalled();
});

it('rejects remote task usage and base fallback when bound or default slot is cold, failed, or signed out', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111', [B]: 'aaaa1111' },
  }));
  await writePluginEngineBindings(ENGINE, ['task:tb-d'], 'default', PROVIDER);
  await writePluginEngineBindings(ENGINE, ['task:tb-a'], A, sepA);
  await writePluginEngineBindings(ENGINE, ['task:tb-email'], B, sepA);
  h.status.set('default', { state: 'signed-in', identity: { email: 'd@example.com' }, fingerprint: 'fp-d' });
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a' });
  h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' } });
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  await readPluginEnginePoolView(sepA, undefined, true);

  let usageCalls = 0;
  h.onReadUsage = () => { usageCalls += 1; };
  const otherUsage = { updatedAt: Date.now(), windows: [{ label: 'Weekly · OtherPriv', remainingPercent: 33 }] };
  h.usage.set('default', otherUsage);
  h.usage.set(A, otherUsage);
  h.usage.set(B, otherUsage);

  resetPluginEngineAccountsRuntimeForTests();
  h.status.set('default', { state: 'signed-in', identity: { email: 'other@example.com' }, fingerprint: 'fp-other' });
  h.status.set(A, { state: 'signed-in', identity: { email: 'other@example.com' }, fingerprint: 'fp-other' });
  h.status.set(B, { state: 'signed-in', identity: { name: 'OtherNameOnly' } });
  usageCalls = 0;
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'tb-a', { requireProviderMatch: true })).toBeNull();
  expect(await readPluginEngineTaskUsage(ENGINE, 'tb-d', { requireProviderMatch: true })).toBeNull();
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'tb-email', { requireProviderMatch: true })).toBeNull();
  expect(await readPluginEngineTaskUsage(ENGINE, 'tb-unbound', { requireProviderMatch: true, fallbackToOriginal: true })).toBeNull();
  expect(usageCalls).toBe(0);

  resetPluginEngineAccountsRuntimeForTests();
  h.status.delete('default');
  h.status.delete(A);
  usageCalls = 0;
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'tb-a', { requireProviderMatch: true })).toBeNull();
  expect(await readPluginEngineTaskUsage(ENGINE, 'tb-d', { requireProviderMatch: true })).toBeNull();
  expect(usageCalls).toBe(0);

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: pool.accounts.map(entry => ({
      ...entry,
      reloginAccountKey: undefined,
      reloginIdentity: undefined,
      reloginRequireEmail: undefined,
    })),
  }));
  h.status.set('default', { state: 'signed-in', identity: { email: 'd@example.com' }, fingerprint: 'fp-d' });
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a' });
  resetPluginEngineAccountsRuntimeForTests();
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'tb-a', { requireProviderMatch: true })).toMatchObject(otherUsage);
  expect(await readPluginEngineTaskUsage(ENGINE, 'tb-unbound', { requireProviderMatch: true, fallbackToOriginal: true })).toMatchObject(otherUsage);

  h.status.delete(A);
  await readPluginEnginePoolView(sepA, undefined, true);
  usageCalls = 0;
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'tb-a', { requireProviderMatch: true })).toBeNull();
  expect(usageCalls).toBe(0);

  h.status.set(A, { state: 'signed-out' });
  await readPluginEnginePoolView(sepA, undefined, true);
  usageCalls = 0;
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'tb-a', { requireProviderMatch: true })).toBeNull();
  expect(usageCalls).toBe(0);

  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a' });
  await readPluginEnginePoolView(sepA, undefined, true);
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'tb-a', { requireProviderMatch: true })).toMatchObject(otherUsage);

  await readPluginEnginePoolView(PROVIDER, undefined, true);
  expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(true);
  h.status.set('default', { state: 'signed-out' });
  await readPluginEnginePoolView(PROVIDER, undefined, true);
  expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(false);
  usageCalls = 0;
  expect(await readPluginEngineTaskUsage(ENGINE, 'old-unbound', { requireProviderMatch: true, fallbackToOriginal: true })).toBeNull();
  expect(usageCalls).toBe(0);
});

it('probes default on cold start before resuming an unbound legacy hosted session', async () => {
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }));
  h.status.set('default', { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-1' });
  await readPluginEnginePoolView(PROVIDER, undefined, true);

  let statusCalls = 0;
  let usageCalls = 0;
  h.onReadStatus = (id) => { if (id === 'default') statusCalls += 1; };
  h.onReadUsage = (id) => { if (id === 'default') usageCalls += 1; };
  const start = vi.fn(async () => ({
    close: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    interrupt: vi.fn(async () => undefined),
    events: (async function* () {})(),
  } as unknown as AgentSessionHandle));
  const wrapped = withPluginEngineAccounts({ kind: 'acp', startSession: start } as unknown as BaseAgent);

  resetPluginEngineAccountsRuntimeForTests();
  const handle = await wrapped.startSession({
    providerId: PROVIDER, sessionId: 's-cold-ok', resumeSessionId: 'nat-cold-ok', workingDir: '/w', deviceHosted: {},
  } as unknown as StartSessionOptions);
  expect(statusCalls).toBeGreaterThan(0);
  expect(start).toHaveBeenCalledTimes(1);
  await handle.close?.();

  resetPluginEngineAccountsRuntimeForTests();
  usageCalls = 0;
  h.status.set('default', { state: 'signed-in', identity: { email: 'bob@example.com' }, fingerprint: 'fp-2' });
  await expect(wrapped.startSession({
    providerId: PROVIDER, sessionId: 's-cold-swap', resumeSessionId: 'nat-cold-swap', workingDir: '/w', deviceHosted: {},
  } as unknown as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  expect(usageCalls).toBe(0);
  expect(start).toHaveBeenCalledTimes(1);

  resetPluginEngineAccountsRuntimeForTests();
  usageCalls = 0;
  h.status.set('default', { state: 'signed-out' });
  await expect(wrapped.startSession({
    providerId: PROVIDER, sessionId: 's-cold-out', resumeSessionId: 'nat-cold-out', workingDir: '/w', deviceHosted: {},
  } as unknown as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  expect(usageCalls).toBe(0);
  expect(start).toHaveBeenCalledTimes(1);
});

it('rejects cold-to-switched quota cache keys for a fingerprint-less account via identityChangeSeq', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  const cold = readPluginEngineQuotaCacheKey(sepA);
  h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com', name: 'Alice' } });
  await readPluginEnginePoolView(sepA, undefined, true);
  const warmAlice = readPluginEngineQuotaCacheKey(sepA);
  expect(isPluginEngineQuotaCacheKeyCompatible(cold, warmAlice)).toBe(true);

  h.status.delete(A);
  await readPluginEnginePoolView(sepA, undefined, true);
  h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com', name: 'Alice' } });
  await readPluginEnginePoolView(sepA, undefined, true);
  expect(isPluginEngineQuotaCacheKeyCompatible(warmAlice, readPluginEngineQuotaCacheKey(sepA))).toBe(true);

  h.status.set(A, { state: 'signed-in', identity: { email: 'bob@example.com', name: 'Bob' } });
  await readPluginEnginePoolView(sepA, undefined, true);
  const warmBob = readPluginEngineQuotaCacheKey(sepA);
  expect(isPluginEngineQuotaCacheKeyCompatible(warmAlice, warmBob)).toBe(false);
  expect(isPluginEngineQuotaCacheKeyCompatible(cold, warmBob)).toBe(false);
});

it('blocks an existing hosted session from dispatching after its bound slot explicitly signs out', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: A, paused: false, limit: 4, weight: 1 },
      { id: B, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111', [B]: 'aaaa1111' },
  }));
  h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a' });
  h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' }, fingerprint: 'fp-b' });
  await readPluginEnginePoolView(sepA, undefined, true);

  const send = vi.fn(async () => undefined);
  const wrapped = withPluginEngineAccounts({
    kind: 'acp',
    startSession: vi.fn(async () => ({
      close: vi.fn(async () => undefined),
      send,
      interrupt: vi.fn(async () => undefined),
      events: (async function* () {})(),
    } as unknown as AgentSessionHandle)),
  } as unknown as BaseAgent);
  const handle = await wrapped.startSession({
    providerId: sepA, sessionId: 'guest-out', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions);
  const bound = readPluginEngineBinding(ENGINE, 'task:guest-out');
  expect(bound?.accountId).toBe(A);
  expect(isHostedPluginEngineSessionDispatchable(sepA, 'guest-out')).toBe(true);

  h.status.set(A, { state: 'signed-out' });
  await readPluginEnginePoolView(sepA, undefined, true);
  expect(isHostedPluginEngineSessionDispatchable(sepA, 'guest-out')).toBe(false);
  await expect(handle.send({ type: 'user', content: 'hi' })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
  expect(send).not.toHaveBeenCalled();
  await handle.close?.();
});

it('tracks sessionless pooled default usage reads as dirty when status is cold, failed, or default moved', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { default: 'aaaa1111' },
  }));
  h.usage.set('default', { updatedAt: Date.now(), windows: [{ label: 'Weekly · PreviousTeam', remainingPercent: 11 }] });
  expect(await readPluginEngineTaskUsage(ENGINE, '', { fallbackToOriginal: true })).toMatchObject({
    windows: [{ label: 'Weekly · PreviousTeam', remainingPercent: 11 }],
  });
  h.status.set('default', { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-a' });
  h.usage.set('default', { updatedAt: Date.now(), windows: [{ label: 'Weekly · Alice', remainingPercent: 95 }] });
  h.invalidateUsage.mockClear();
  expect(await readPluginEnginePoolAccountUsages(sepA)).toMatchObject([
    { usage: { windows: [{ label: 'Weekly · Alice', remainingPercent: 95 }] } },
  ]);
  expect(h.invalidateUsage).toHaveBeenCalled();

  const lease = await acquirePluginEngineAccount(sepA, undefined, ['task:def-auth'], { stayOnProvider: true });
  lease!.observeFailure(Object.assign(new Error('Auth required'), { name: 'AcpAuthRequiredError' }), undefined, 'run');
  lease!.release();
  await readPluginEngineTaskUsage(ENGINE, '', { fallbackToOriginal: true });
  h.invalidateUsage.mockClear();
  await readPluginEnginePoolView(sepA, undefined, true);
  expect(h.invalidateUsage).toHaveBeenCalled();
});

it('rechecks stale status before manual refresh and local bound usage while keeping fresh manual refresh zero-probe', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  let now = Date.now();
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
      providers: { aaaa1111: { strategy: 'rotate' } },
      placement: { [A]: 'aaaa1111' },
    }));
    await writePluginEngineBindings(ENGINE, ['task:bound-stale'], A, sepA);
    h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
    h.usage.set(A, { updatedAt: now, windows: [{ label: 'Weekly · Alice', remainingPercent: 95 }] });
    await readPluginEnginePoolView(sepA, undefined, true);

    let statusCalls = 0;
    let usageCalls = 0;
    h.onReadStatus = (id) => { if (id === A) statusCalls += 1; };
    h.onReadUsage = (id) => { if (id === A) usageCalls += 1; };
    await readPluginEnginePoolView(sepA, undefined, { refreshUsageAccountId: A });
    expect(statusCalls).toBe(0);
    expect(usageCalls).toBe(1);

    now += 61_000;
    statusCalls = 0;
    usageCalls = 0;
    h.status.set(A, { state: 'signed-in', identity: { email: 'bob@example.com' }, fingerprint: 'fp-bob' });
    h.usage.set(A, { updatedAt: now, windows: [{ label: 'Weekly · Bob', remainingPercent: 11 }] });
    await readPluginEnginePoolView(sepA, undefined, { refreshUsageAccountId: A });
    expect(statusCalls).toBe(1);
    expect(usageCalls).toBe(0);

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
    }));
    resetPluginEngineAccountsRuntimeForTests();
    h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
    await readPluginEnginePoolView(sepA, undefined, true);
    now += 61_000;
    statusCalls = 0;
    usageCalls = 0;
    h.status.set(A, { state: 'signed-in', identity: { email: 'bob@example.com' }, fingerprint: 'fp-bob' });
    expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'bound-stale')).toBeNull();
    expect(statusCalls).toBe(1);
    expect(usageCalls).toBe(0);

    statusCalls = 0;
    usageCalls = 0;
    await readPluginEnginePoolView(sepA);
    expect(usageCalls).toBe(0);
  } finally {
    nowSpy.mockRestore();
  }
});

it('recovers remote task usage after signed-out expires and blocks unpersisted signed-out default fallback', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  let now = Date.now();
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    h.status.set('default', { state: 'signed-out' });
    h.usage.set('default', { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent: 39 }] });
    let usageCalls = 0;
    h.onReadUsage = () => { usageCalls += 1; };
    expect(await readPluginEngineTaskUsage(ENGINE, 'unpersisted-1', { requireProviderMatch: true, fallbackToOriginal: true })).toBeNull();
    expect(isPluginEngineDefaultAccountOnBase(ENGINE)).toBe(false);
    expect(usageCalls).toBe(0);

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
      providers: { aaaa1111: { strategy: 'rotate' } },
      placement: { [A]: 'aaaa1111' },
    }));
    await writePluginEngineBindings(ENGINE, ['task:rec-a'], A, sepA);
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a' });
    await readPluginEnginePoolView(sepA, undefined, true);
    h.status.set(A, { state: 'signed-out' });
    await readPluginEnginePoolView(sepA, undefined, true);

    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a' });
    h.usage.set(A, { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent: 77 }] });
    let statusCalls = 0;
    h.onReadStatus = (id) => { if (id === A) statusCalls += 1; };
    expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'rec-a', { requireProviderMatch: true })).toBeNull();
    expect(statusCalls).toBe(0);

    now += 120_000;
    expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'rec-a', { requireProviderMatch: true })).toMatchObject({
      windows: [{ label: 'Weekly', remainingPercent: 77 }],
    });
    expect(statusCalls).toBe(1);
  } finally {
    nowSpy.mockRestore();
  }
});

it('keeps fingerprint-less hosted sessions blocked across signed-out followed by failed status', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  h.status.set(A, { state: 'signed-in', identity: { name: 'NameOnly' } });
  await readPluginEnginePoolView(sepA, undefined, true);

  const send = vi.fn(async () => undefined);
  const wrapped = withPluginEngineAccounts({
    kind: 'acp',
    startSession: vi.fn(async () => ({
      close: vi.fn(async () => undefined),
      send,
      interrupt: vi.fn(async () => undefined),
      events: (async function* () {})(),
    } as unknown as AgentSessionHandle)),
  } as unknown as BaseAgent);
  const handle = await wrapped.startSession({
    providerId: sepA, sessionId: 'guest-out-fail', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions);
  h.status.set(A, { state: 'signed-out' });
  await readPluginEnginePoolView(sepA, undefined, true);
  h.status.delete(A);
  await readPluginEnginePoolView(sepA, undefined, true);

  expect(isHostedPluginEngineSessionDispatchable(sepA, 'guest-out-fail')).toBe(false);
  await expect(handle.send({ type: 'user', content: 'hi' })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
  expect(send).not.toHaveBeenCalled();
  await handle.close?.();
  await expect(acquirePluginEngineAccount(sepA, undefined, ['task:guest-out-fail'], { stayOnProvider: true, resuming: true }))
    .rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
});

it('rejects onlyIfUnbound binding write and skips identity persistence when canWrite flips false', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [
      { id: 'default', paused: false, limit: 4, weight: 1 },
      { id: A, paused: false, limit: 4, weight: 1 },
    ],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  await writePluginEngineBindings(ENGINE, ['native:nat-lock'], A, sepA);
  await expect(writePluginEngineBindings(ENGINE, ['task:t-lock', 'native:nat-lock'], 'default', PROVIDER, { onlyIfUnbound: true }))
    .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  expect(readPluginEngineBinding(ENGINE, 'native:nat-lock')).toEqual({ accountId: A, via: sepA });
  expect(readPluginEngineBinding(ENGINE, 'task:t-lock')).toBeUndefined();

  await writePluginEngineBindings(ENGINE, ['task:ro-a'], A, sepA);
  let writable = true;
  h.onReadStatus = (id) => { if (id === A) writable = false; };
  h.status.set(A, { state: 'signed-in', identity: { email: 'ro@example.com' }, fingerprint: 'fp-ro' });
  h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent: 50 }] });
  expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'ro-a', {
    requireProviderMatch: true,
    canWrite: () => writable,
  })).toMatchObject({ windows: [{ label: 'Weekly', remainingPercent: 50 }] });
  const poolAfter = (await import('../store.js')).readPluginEnginePool(ENGINE);
  expect(poolAfter?.accounts.find(entry => entry.id === A)?.lastConfirmedAccountKey).toBeUndefined();
});

it('withholds remote and shared usage when an in-flight read crosses STATUS_FRESH_MS and status changes', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  let now = Date.now();
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [
        { id: 'default', paused: false, limit: 4, weight: 1 },
        { id: A, paused: false, limit: 4, weight: 1 },
      ],
      providers: { aaaa1111: { strategy: 'rotate' } },
      placement: { [A]: 'aaaa1111' },
    }));
    await writePluginEngineBindings(ENGINE, ['task:cross-a'], A, sepA);
    h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
    h.status.set('default', { state: 'signed-in', identity: { email: 'd@example.com' }, fingerprint: 'fp-d' });
    const warmStatusOnly = async (accountId: string) => {
      await refreshPluginEngineAccountForSend(ENGINE, accountId, false);
    };
    await warmStatusOnly(A);
    await warmStatusOnly('default');

    const runCrossing = async <T,>(
      targetId: string,
      nextStatus: { state: 'signed-in'; identity: { email: string }; fingerprint: string },
      nextUsage: { updatedAt: number; windows: Array<{ label: string; remainingPercent: number }> },
      work: () => Promise<T>,
    ): Promise<T> => {
      let entered!: () => void;
      let release!: () => void;
      const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
      let blocked = true;
      h.onReadUsage = async (id) => {
        if (id !== targetId || !blocked) return;
        blocked = false;
        entered();
        await new Promise<void>(resolve => { release = resolve; });
      };
      const pending = work();
      await enteredPromise;
      now += 1_000;
      h.status.set(targetId, nextStatus);
      h.usage.set(targetId, { ...nextUsage, updatedAt: now });
      release();
      h.onReadUsage = null;
      return pending;
    };

    now += 59_500;
    const sameResult = await runCrossing(
      A,
      { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' },
      { updatedAt: now, windows: [{ label: 'Weekly · Alice', remainingPercent: 88 }] },
      () => readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'cross-a', { requireProviderMatch: true }),
    );
    expect(sameResult).toMatchObject({ windows: [{ label: 'Weekly · Alice', remainingPercent: 88 }] });

    now += ADAPTIVE_QUOTA_TIERS.pluginHarness.idleThrottleMs - 500;
    const sharedSwap = await runCrossing(
      A,
      { state: 'signed-in', identity: { email: 'bob@example.com' }, fingerprint: 'fp-bob' },
      { updatedAt: now, windows: [{ label: 'Weekly · Bob', remainingPercent: 11 }] },
      () => readPluginEnginePoolAccountUsages(sepA),
    );
    expect(sharedSwap).toEqual([]);

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(entry => ({
        ...entry,
        reloginAccountKey: undefined,
        reloginIdentity: undefined,
        reloginRequireEmail: undefined,
      })),
    }));
    resetPluginEngineAccountsRuntimeForTests();
    h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
    h.status.set('default', { state: 'signed-in', identity: { email: 'd@example.com' }, fingerprint: 'fp-d' });
    await warmStatusOnly(A);
    await warmStatusOnly('default');

    now += 59_500;
    expect(await runCrossing(
      A,
      { state: 'signed-in', identity: { email: 'bob@example.com' }, fingerprint: 'fp-bob' },
      { updatedAt: now, windows: [{ label: 'Weekly · Bob', remainingPercent: 11 }] },
      () => readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'cross-a', { requireProviderMatch: true }),
    )).toBeNull();

    await warmStatusOnly('default');
    now += 59_500;
    expect(await runCrossing(
      'default',
      { state: 'signed-in', identity: { email: 'bob@example.com' }, fingerprint: 'fp-bob' },
      { updatedAt: now, windows: [{ label: 'Weekly · Bob', remainingPercent: 11 }] },
      () => readPluginEngineTaskUsage(ENGINE, 'cross-unbound', { requireProviderMatch: true, fallbackToOriginal: true }),
    )).toBeNull();
  } finally {
    nowSpy.mockRestore();
  }
});

it('rejects remote bound task usage on fresh failed status, paused slots, and active logins', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  let now = Date.now();
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [
        { id: 'default', paused: false, limit: 4, weight: 1 },
        { id: A, paused: false, limit: 4, weight: 1 },
      ],
      providers: { aaaa1111: { strategy: 'rotate' } },
      placement: { [A]: 'aaaa1111' },
    }));
    await writePluginEngineBindings(ENGINE, ['task:bound-fail'], A, sepA);
    await writePluginEngineBindings(ENGINE, ['task:bound-def'], 'default', PROVIDER);
    h.usage.set(A, { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent: 94 }] });
    h.usage.set('default', { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent: 95 }] });
    let usageCalls = 0;
    h.onReadUsage = () => { usageCalls += 1; };
    h.status.delete(A);

    for (const delta of [0, 1, 4_998, 2, 1]) {
      now += delta;
      expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'bound-fail', { requireProviderMatch: true })).toBeNull();
    }
    expect(usageCalls).toBe(0);

    h.status.set(A, { state: 'signed-in', identity: { name: 'OnlyName' } });
    h.status.set('default', { state: 'signed-in', identity: { name: 'DefName' } });
    await readPluginEnginePoolView(sepA, undefined, true);
    await readPluginEnginePoolView(PROVIDER, undefined, true);

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(entry => ({ ...entry, paused: true })),
    }));
    usageCalls = 0;
    expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'bound-fail', { requireProviderMatch: true })).toBeNull();
    expect(await readPluginEngineTaskUsage(ENGINE, 'bound-def', { requireProviderMatch: true })).toBeNull();
    expect(usageCalls).toBe(0);

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(entry => ({ ...entry, paused: false })),
    }));
    h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [{ id: 'oauth', label: 'OAuth', kind: 'browser' }] } }];
    let loginEntered!: () => void;
    let releaseLogin!: (value: { ok: false; error: 'cancelled' }) => void;
    const loginEnteredPromise = new Promise<void>(resolve => { loginEntered = resolve; });
    h.login.mockImplementationOnce(async () => {
      loginEntered();
      return new Promise(resolve => { releaseLogin = resolve; });
    });
    const loginPromise = runPluginEngineAccountCommand({
      action: 'login',
      providerId: sepA,
      accountId: A,
      loginKey: 'k-active-login',
      methodId: 'oauth',
      allowRemoteExposure: true,
    } as Parameters<typeof runPluginEngineAccountCommand>[0], {
      isTargetRemotelyAccessible: () => true,
    });
    await loginEnteredPromise;
    usageCalls = 0;
    expect(await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'bound-fail', { requireProviderMatch: true })).toBeNull();
    expect(usageCalls).toBe(0);
    releaseLogin({ ok: false, error: 'cancelled' });
    await expect(loginPromise).rejects.toThrow('login_cancelled');
  } finally {
    nowSpy.mockRestore();
  }
});

it('keeps fingerprint-less hosted sessions blocked across verification then failed status and skips conflicting recovery usage', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
    providers: { aaaa1111: { strategy: 'rotate' } },
    placement: { [A]: 'aaaa1111' },
  }));
  h.status.set(A, { state: 'signed-in', identity: { name: 'NameOnly' } });
  await readPluginEnginePoolView(sepA, undefined, true);
  const send = vi.fn(async () => undefined);
  const wrapped = withPluginEngineAccounts({
    kind: 'acp',
    startSession: vi.fn(async () => ({
      close: vi.fn(async () => undefined),
      send,
      interrupt: vi.fn(async () => undefined),
      events: (async function* () {})(),
    } as unknown as AgentSessionHandle)),
  } as unknown as BaseAgent);
  const handle = await wrapped.startSession({
    providerId: sepA, sessionId: 'guest-ver-fail', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions);

  h.status.set(A, { state: 'signed-in', identity: { name: 'NameOnly' }, verification: { url: 'https://example.com/v' } });
  await readPluginEnginePoolView(sepA, undefined, true);
  expect(isHostedPluginEngineSessionDispatchable(sepA, 'guest-ver-fail')).toBe(false);
  h.status.delete(A);
  await readPluginEnginePoolView(sepA, undefined, true);
  expect(isHostedPluginEngineSessionDispatchable(sepA, 'guest-ver-fail')).toBe(false);
  await expect(handle.send({ type: 'user', content: 'hi' })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  expect(send).not.toHaveBeenCalled();
  await handle.close?.();
  await expect(acquirePluginEngineAccount(sepA, undefined, ['task:guest-ver-fail'], { stayOnProvider: true, resuming: true }))
    .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');

  await updatePluginEnginePool(ENGINE, pool => ({
    ...pool,
    accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
  }));
  resetPluginEngineAccountsRuntimeForTests();
  h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
  await readPluginEnginePoolView(sepA, undefined, true);
  h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice', verification: { url: 'https://example.com/v' } });
  await readPluginEnginePoolView(sepA, undefined, true);
  let usageCalls = 0;
  h.onReadUsage = (id) => { if (id === A) usageCalls += 1; };
  h.status.set(A, { state: 'signed-in', identity: { email: 'bob@example.com' }, fingerprint: 'fp-bob' });
  await readPluginEnginePoolView(sepA, undefined, true);
  await Promise.resolve();
  expect(usageCalls).toBe(0);
});

it('forwards canWrite on command read and refreshes expired signed-out before refreshUsageAccountId', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  let now = Date.now();
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
      providers: { aaaa1111: { strategy: 'rotate' } },
      placement: { [A]: 'aaaa1111' },
    }));
    let writable = true;
    h.onReadStatus = (id) => { if (id === A) writable = false; };
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a' });
    await runPluginEngineAccountCommand({ action: 'read', providerId: sepA }, { canWrite: () => writable });
    const store = await import('../store.js');
    expect(store.readPluginEnginePool(ENGINE)?.accounts.find(entry => entry.id === A)?.lastConfirmedAccountKey).toBeUndefined();

    h.onReadStatus = null;
    h.status.set(A, { state: 'signed-out' });
    await readPluginEnginePoolView(sepA, undefined, true);
    let statusCalls = 0;
    h.onReadStatus = (id) => { if (id === A) statusCalls += 1; };
    await expect(readPluginEnginePoolView(sepA, undefined, { refreshUsageAccountId: A })).rejects.toThrow('Account not found');
    expect(statusCalls).toBe(0);

    now += 120_000;
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'fp-a' });
    h.usage.set(A, { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent: 77 }] });
    const view = await readPluginEnginePoolView(sepA, undefined, { refreshUsageAccountId: A });
    expect(statusCalls).toBe(1);
    expect(view.accounts.find(entry => entry.id === A)?.usage).toMatchObject({
      plugin: { windows: [{ label: 'Weekly', remainingPercent: 77 }] },
    });
  } finally {
    nowSpy.mockRestore();
  }
});

it('invalidates cached status, quota cache key, hosted leases, and in-flight persisted usage reads when accounts capability changes', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  const { setCurrentDbClient, clearCurrentDbClient } = await import('../../localDb/client/current.js');
  type HarnessList = ReturnType<ReturnType<typeof pluginHarnesses.getPluginHarnessRegistry>['list']>;
  const changeListeners = new Set<(list: HarnessList) => void>();
  let gen = 0;
  const regSpy = vi.spyOn(pluginHarnesses, 'getPluginHarnessRegistry').mockReturnValue({
    list: () => h.harnesses as unknown as HarnessList,
    onChange: (listener) => {
      changeListeners.add(listener);
      return () => { changeListeners.delete(listener); };
    },
    spawn: vi.fn(),
    engineGeneration: () => gen,
  });
  const bump = () => {
    gen += 1;
    for (const listener of [...changeListeners]) listener(h.harnesses as unknown as HarnessList);
  };
  const dbWrites: unknown[][] = [];
  let releaseQuery: (() => void) | null = null;
  let queryEntered!: () => void;
  const queryEnteredPromise = new Promise<void>(resolve => { queryEntered = resolve; });
  const fakeDb = {
    queryOne: async () => {
      if (releaseQuery === null) {
        queryEntered();
        await new Promise<void>(resolve => { releaseQuery = resolve; });
      }
      return undefined;
    },
    execute: async (...args: unknown[]) => {
      dbWrites.push(args);
      return { changes: 1 };
    },
  };
  try {
    resetPluginEngineAccountsRuntimeForTests();
    const methods = [{ id: 'oauth', label: 'OAuth', kind: 'browser' as const }];
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, accounts: { methods } }];
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
      providers: { aaaa1111: { strategy: 'rotate' } },
      placement: { [A]: 'aaaa1111' },
    }));
    h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
    let statusCalls = 0;
    let usageCalls = 0;
    h.onReadStatus = (id) => { if (id === A) statusCalls += 1; };
    h.onReadUsage = (id) => { if (id === A) usageCalls += 1; };
    await refreshPluginEngineAccountForSend(ENGINE, A, false);
    await vi.waitFor(() => expect(readPluginEnginePool(ENGINE)?.accounts.find(e => e.id === A)?.lastConfirmedAccountKey).toBeTruthy());
    expect(statusCalls).toBe(1);

    const startSession = vi.fn(async () => ({
      id: 'native-cycle',
      close: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
      interrupt: vi.fn(async () => undefined),
      events: (async function* () {})(),
    } as unknown as AgentSessionHandle));
    const wrapped = withPluginEngineAccounts({ kind: 'acp', startSession } as unknown as BaseAgent);
    const handle = await wrapped.startSession({
      providerId: sepA, sessionId: 'guest-cycle-1', workingDir: '/w', deviceHosted: { guest: true },
    } as unknown as StartSessionOptions);
    const keyBefore = readPluginEngineQuotaCacheKey(sepA);

    h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [] } }];
    bump();
    h.status.set(A, { state: 'signed-in', identity: { email: 'bob@example.com' }, fingerprint: 'fp-bob' });
    h.usage.set(A, { updatedAt: Date.now(), windows: [{ label: 'Weekly · Bob', remainingPercent: 22 }] });
    h.harnesses = [{ ...h.harnesses[0], accounts: { methods } }];
    bump();

    expect(isPluginEngineQuotaCacheKeyCompatible(keyBefore, readPluginEngineQuotaCacheKey(sepA))).toBe(false);
    expect(isHostedPluginEngineSessionDispatchable(sepA, 'guest-cycle-1')).toBe(false);
    await expect(handle.send({ type: 'user', content: 'hi' })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    await handle.close?.();

    statusCalls = 0;
    usageCalls = 0;
    expect(await readPluginEnginePoolAccountUsages(sepA)).toEqual([]);
    expect(statusCalls).toBe(1);
    expect(usageCalls).toBe(0);
    await expect(wrapped.startSession({
      providerId: sepA, sessionId: 'guest-cycle-2', workingDir: '/w', deviceHosted: { guest: true },
    } as unknown as StartSessionOptions)).rejects.toThrow();
    expect(startSession).toHaveBeenCalledTimes(1);

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
      providers: { aaaa1111: { strategy: 'rotate' } },
      placement: { default: 'aaaa1111' },
    }));
    await writePluginEngineBindings(ENGINE, ['task:bound-sqlite'], 'default', sepA);
    resetPluginEngineAccountsRuntimeForTests();
    h.status.set('default', { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
    await refreshPluginEngineAccountForSend(ENGINE, 'default', false);
    usageCalls = 0;
    h.onReadUsage = (id) => { if (id === 'default') usageCalls += 1; };
    setCurrentDbClient(fakeDb as unknown as Parameters<typeof setCurrentDbClient>[0], h.ownerId);
    const pendingTask = readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'bound-sqlite', { requireProviderMatch: true });
    await queryEnteredPromise;
    h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [] } }];
    bump();
    h.usage.set('default', { updatedAt: Date.now(), windows: [{ label: 'Weekly · Bob', remainingPercent: 22 }] });
    h.harnesses = [{ ...h.harnesses[0], accounts: { methods } }];
    bump();
    (releaseQuery as (() => void) | null)?.();
    expect(await pendingTask).toBeNull();
    expect(usageCalls).toBe(0);
    expect(dbWrites).toHaveLength(0);

    clearCurrentDbClient();
    const until = Date.now() + 3_600_000;
    h.cooling[ENGINE] = { default: { 'model:demo': until } };
    resetPluginEngineAccountsRuntimeForTests();
    h.status.set('default', { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
    h.usage.set('default', { updatedAt: Date.now() + 1_000, windows: [{ label: 'Weekly', remainingPercent: 94 }] });
    const canWrite = () => true;
    await readPluginEngineTaskUsage(`${ENGINE}~aaaa1111`, 'bound-sqlite', { requireProviderMatch: true, canWrite });
    expect(h.clearCooling).toHaveBeenCalledWith(ENGINE, 'default', ['model:demo'], canWrite);

    resetPluginEngineAccountsRuntimeForTests();
    h.cooling = {};
    h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [{ id: A, paused: false, limit: 4, weight: 1 }],
      providers: { aaaa1111: { strategy: 'rotate' } },
      placement: { [A]: 'aaaa1111' },
    }));
    await refreshPluginEngineAccountForSend(ENGINE, A, false);
    const closeSpy = vi.fn(async () => undefined);
    const startSpy = vi.fn(async () => ({
      id: 'new-session-1',
      close: closeSpy,
      send: vi.fn(async () => undefined),
      interrupt: vi.fn(async () => undefined),
      events: (async function* () {})(),
    } as unknown as AgentSessionHandle));
    const wrappedBind = withPluginEngineAccounts({ kind: 'acp', startSession: startSpy } as unknown as BaseAgent);
    let armed = true;
    h.onUpdateAtomic = () => {
      if (!armed) return;
      armed = false;
      h.harnesses = [{ ...h.harnesses[0], accounts: { methods: [] } }];
      bump();
      h.harnesses = [{ ...h.harnesses[0], accounts: { methods } }];
      bump();
    };
    await expect(wrappedBind.startSession({
      providerId: sepA, sessionId: 'new-task', workingDir: '/w', deviceHosted: { guest: true },
    } as unknown as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    h.onUpdateAtomic = null;
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(readPluginEngineBinding(ENGINE, 'task:new-task')).toBeUndefined();
    expect(readPluginEngineBinding(ENGINE, 'native:new-session-1')).toBeUndefined();
    expect(h.cooling[ENGINE]).toBeUndefined();
  } finally {
    h.onUpdateAtomic = null;
    clearCurrentDbClient();
    regSpy.mockRestore();
  }
});

it('stops hosted startup without retry or cooling on same-generation status changes while keeping real plugin failover', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  const setupPool = async (withBackup: boolean) => {
    resetPluginEngineAccountsRuntimeForTests();
    h.onUpdateAtomic = null;
    h.files.clear();
    h.cooling = {};
    h.status.clear();
    h.usage.clear();
    h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
    if (withBackup) {
      h.status.set(B, { state: 'signed-in', identity: { email: 'bob@example.com' }, fingerprint: 'fp-bob' });
    }
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [
        { id: A, paused: false, limit: 4, weight: 1 },
        ...(withBackup ? [{ id: B, paused: false, limit: 4, weight: 1 }] : []),
      ],
      providers: { aaaa1111: { strategy: 'order' } },
      placement: { [A]: 'aaaa1111', ...(withBackup ? { [B]: 'aaaa1111' } : {}) },
    }));
    await readPluginEnginePoolView(sepA, undefined, true);
    await vi.waitFor(() => {
      const accounts = readPluginEnginePool(ENGINE)?.accounts ?? [];
      expect(accounts.find(entry => entry.id === A)?.lastConfirmedAccountKey).toBeTruthy();
      if (withBackup) expect(accounts.find(entry => entry.id === B)?.lastConfirmedAccountKey).toBeTruthy();
    });
  };

  try {
    const cases: Array<{
      withBackup: boolean;
      nextStatus: { state: 'signed-in'; identity: { email: string }; fingerprint: string; verification?: { url: string } } | { state: 'signed-out' };
      expectedCode: string;
    }> = [
      { withBackup: false, nextStatus: { state: 'signed-in', identity: { email: 'eve@example.com' }, fingerprint: 'fp-eve' }, expectedCode: 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' },
      { withBackup: false, nextStatus: { state: 'signed-out' }, expectedCode: 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' },
      { withBackup: true, nextStatus: { state: 'signed-in', identity: { email: 'eve@example.com' }, fingerprint: 'fp-eve' }, expectedCode: 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' },
      { withBackup: true, nextStatus: { state: 'signed-out' }, expectedCode: 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' },
      { withBackup: true, nextStatus: { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice', verification: { url: 'https://example.com/verify' } }, expectedCode: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE' },
    ];
    for (const scenario of cases) {
      await setupPool(scenario.withBackup);
      let seq = 0;
      const closeSpy = vi.fn(async () => undefined);
      const startSpy = vi.fn(async () => ({
        id: `new-session-${++seq}`,
        close: closeSpy,
        send: vi.fn(async () => undefined),
        interrupt: vi.fn(async () => undefined),
        events: (async function* () {})(),
      } as unknown as AgentSessionHandle));
      const wrapped = withPluginEngineAccounts({ kind: 'acp', startSession: startSpy } as unknown as BaseAgent);
      h.onUpdateAtomic = async () => {
        h.onUpdateAtomic = null;
        h.status.set(A, scenario.nextStatus);
        await readPluginEnginePoolView(sepA, undefined, true);
      };
      await expect(wrapped.startSession({
        providerId: sepA, sessionId: 'new-task', workingDir: '/w', deviceHosted: { guest: true },
      } as unknown as StartSessionOptions)).rejects.toThrow(scenario.expectedCode);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(readPluginEngineBinding(ENGINE, 'task:new-task')).toBeUndefined();
      expect(readPluginEngineBinding(ENGINE, 'native:new-session-1')).toBeUndefined();
      expect(readPluginEngineBinding(ENGINE, 'native:new-session-2')).toBeUndefined();
      expect(h.cooling[ENGINE]).toBeUndefined();
    }

    await setupPool(true);
    const guardStart = vi.fn(async (options: StartSessionOptions) => {
      h.status.set(A, { state: 'signed-out' });
      await readPluginEnginePoolView(sepA, undefined, true);
      try {
        options[NATIVE_SUBSCRIPTION_ACCOUNT]?.assertCurrent();
      } catch (error) {
        throw new AgentStartupStoppedError(error);
      }
      throw new Error('expected guard rejection');
    });
    const guardWrapped = withPluginEngineAccounts({ kind: 'acp', startSession: guardStart } as unknown as BaseAgent);
    await expect(guardWrapped.startSession({
      providerId: sepA, sessionId: 'guard-task', workingDir: '/w', deviceHosted: { guest: true },
    } as unknown as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
    expect(guardStart).toHaveBeenCalledTimes(1);
    expect(readPluginEngineBinding(ENGINE, 'task:guard-task')).toBeUndefined();
    expect(h.cooling[ENGINE]).toBeUndefined();

    await setupPool(true);
    let capturedAssert: (() => void) | undefined;
    const sendWrapped = withPluginEngineAccounts({
      kind: 'acp',
      startSession: vi.fn(async (options: StartSessionOptions) => {
        capturedAssert = () => options[NATIVE_SUBSCRIPTION_ACCOUNT]?.assertCurrent();
        return {
          id: 'send-session-1',
          close: vi.fn(async () => undefined),
          send: async () => {
            h.status.set(A, { state: 'signed-out' });
            await readPluginEnginePoolView(sepA, undefined, true);
            capturedAssert?.();
          },
          interrupt: vi.fn(async () => undefined),
          events: (async function* () {})(),
        } as unknown as AgentSessionHandle;
      }),
    } as unknown as BaseAgent);
    const sendHandle = await sendWrapped.startSession({
      providerId: sepA, sessionId: 'send-guard-task', workingDir: '/w', deviceHosted: { guest: true },
    } as unknown as StartSessionOptions);
    await expect(sendHandle.send({ type: 'user', content: 'hi' })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
    expect(h.cooling[ENGINE]).toBeUndefined();
    await sendHandle.close?.();

    await setupPool(true);
    const failoverStart = vi.fn(async (options: StartSessionOptions) => {
      if (options[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir.endsWith(A)) {
        throw new AgentStartupStoppedError(new AcpAccountError({ kind: 'usage-limit', resetsAt: Date.now() + 3_600_000 }));
      }
      return {
        id: 'failover-session-2',
        close: vi.fn(async () => undefined),
        send: vi.fn(async () => undefined),
        interrupt: vi.fn(async () => undefined),
        events: (async function* () {})(),
      } as unknown as AgentSessionHandle;
    });
    const failoverWrapped = withPluginEngineAccounts({ kind: 'acp', startSession: failoverStart } as unknown as BaseAgent);
    const failoverHandle = await failoverWrapped.startSession({
      providerId: sepA, sessionId: 'failover-task', workingDir: '/w', deviceHosted: { guest: true },
    } as unknown as StartSessionOptions);
    expect(failoverStart).toHaveBeenCalledTimes(2);
    expect(readPluginEngineBinding(ENGINE, 'task:failover-task')?.accountId).toBe(B);
    expect(h.cooling[ENGINE]?.[A]).toBeDefined();
    await failoverHandle.close?.();
  } finally {
    h.onUpdateAtomic = null;
  }
});

it('skips cooling for hosted queued/recovery guard events, sessionless hosted sends, and releases direct raw guard rejections', async () => {
  const sepA = `${PROVIDER}~aaaa1111`;
  const setup = async () => {
    resetPluginEngineAccountsRuntimeForTests();
    h.files.clear();
    h.cooling = {};
    h.status.clear();
    h.usage.clear();
    h.status.set(A, { state: 'signed-in', identity: { email: 'alice@example.com' }, fingerprint: 'fp-alice' });
    h.status.set(B, { state: 'signed-in', identity: { email: 'bob@example.com' }, fingerprint: 'fp-bob' });
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [
        { id: A, paused: false, limit: 4, weight: 1 },
        { id: B, paused: false, limit: 4, weight: 1 },
      ],
      providers: { aaaa1111: { strategy: 'order' } },
      placement: { [A]: 'aaaa1111', [B]: 'aaaa1111' },
    }));
    await readPluginEnginePoolView(sepA, undefined, true);
    await vi.waitFor(() => {
      const accounts = readPluginEnginePool(ENGINE)?.accounts ?? [];
      expect(accounts.find(entry => entry.id === A)?.lastConfirmedAccountKey).toBeTruthy();
      expect(accounts.find(entry => entry.id === B)?.lastConfirmedAccountKey).toBeTruthy();
    });
  };

  for (const deviceHosted of [{ guest: true }, {}] as const) {
    for (const nextStatus of [
      { state: 'signed-out' as const },
      { state: 'signed-in' as const, identity: { email: 'eve@example.com' }, fingerprint: 'fp-eve' },
    ]) {
      await setup();
      const emitted: AgentEvent[] = [];
      let assertCurrent: (() => void) | undefined;
      const wrapped = withPluginEngineAccounts({
        kind: 'acp',
        startSession: vi.fn(async (options: StartSessionOptions) => {
          assertCurrent = () => options[NATIVE_SUBSCRIPTION_ACCOUNT]?.assertCurrent();
          return {
            id: 'queued-session',
            close: vi.fn(async () => undefined),
            send: vi.fn(async () => undefined),
            interrupt: vi.fn(async () => undefined),
            events: async function* () {
              h.status.set(A, nextStatus);
              await readPluginEnginePoolView(sepA, undefined, true);
              let message = '';
              try {
                assertCurrent?.();
              } catch (error) {
                message = error instanceof Error ? error.message : String(error);
              }
              yield { type: 'error', data: { message, isTerminal: true, reason: 'acp-prompt-not-sent' } } as AgentEvent;
              let recoveryMessage = '';
              try {
                assertCurrent?.();
              } catch (error) {
                recoveryMessage = error instanceof Error ? error.message : String(error);
              }
              yield { type: 'error', data: { message: recoveryMessage, isTerminal: true, reason: 'acp-request-failed' } } as AgentEvent;
            },
          } as unknown as AgentSessionHandle;
        }),
      } as unknown as BaseAgent);
      const handle = await wrapped.startSession({
        providerId: sepA, sessionId: 'queued-task', workingDir: '/w', deviceHosted,
      } as unknown as StartSessionOptions);
      await handle.send({ type: 'user', content: 'first' });
      for await (const event of handle.events()) emitted.push(event);
      expect(emitted).toHaveLength(2);
      expect(h.cooling[ENGINE]).toBeUndefined();
      expect((await readPluginEnginePoolView(sepA)).accounts.find(entry => entry.id === A)?.running).toBe(0);
      await handle.close?.();
    }
  }

  await setup();
  const realAuthWrapped = withPluginEngineAccounts({
    kind: 'acp',
    startSession: vi.fn(async () => ({
      id: 'real-auth-session',
      close: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
      interrupt: vi.fn(async () => undefined),
      events: async function* () {
        yield { type: 'error', data: { message: 'The agent needs you to sign in again.', isTerminal: true, reason: 'acp-auth-required' } } as AgentEvent;
      },
    } as unknown as AgentSessionHandle)),
  } as unknown as BaseAgent);
  const realAuthHandle = await realAuthWrapped.startSession({
    providerId: sepA, sessionId: 'real-auth-task', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions);
  for await (const _ of realAuthHandle.events()) {}
  expect(h.cooling[ENGINE]?.[A]).toBeDefined();
  await realAuthHandle.close?.();

  await setup();
  let sessionlessAssert: (() => void) | undefined;
  const sessionlessWrapped = withPluginEngineAccounts({
    kind: 'acp',
    startSession: vi.fn(async (options: StartSessionOptions) => {
      sessionlessAssert = () => options[NATIVE_SUBSCRIPTION_ACCOUNT]?.assertCurrent();
      return {
        id: 'sessionless-1',
        close: vi.fn(async () => undefined),
        send: async () => {
          h.status.set(A, { state: 'signed-out' });
          await readPluginEnginePoolView(sepA, undefined, true);
          sessionlessAssert?.();
        },
        interrupt: vi.fn(async () => undefined),
        events: (async function* () {})(),
      } as unknown as AgentSessionHandle;
    }),
  } as unknown as BaseAgent);
  const sessionlessHandle = await sessionlessWrapped.startSession({
    providerId: sepA, workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions);
  await expect(sessionlessHandle.send({ type: 'user', content: 'hi' })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
  expect(h.cooling[ENGINE]).toBeUndefined();
  await sessionlessHandle.close?.();

  await setup();
  const rawGuardWrapped = withPluginEngineAccounts({
    kind: 'acp',
    startSession: vi.fn(async (options: StartSessionOptions) => {
      h.status.set(A, { state: 'signed-out' });
      await readPluginEnginePoolView(sepA, undefined, true);
      options[NATIVE_SUBSCRIPTION_ACCOUNT]?.assertCurrent();
      throw new Error('expected raw guard rejection');
    }),
  } as unknown as BaseAgent);
  await expect(rawGuardWrapped.startSession({
    providerId: sepA, sessionId: 'raw-guard-task', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
  expect(h.cooling[ENGINE]).toBeUndefined();
  expect((await readPluginEnginePoolView(sepA)).accounts.find(entry => entry.id === A)?.running).toBe(0);

  await setup();
  const cleanup = Promise.withResolvers<void>();
  const pendingWrapped = withPluginEngineAccounts({
    kind: 'acp',
    startSession: vi.fn(async (options: StartSessionOptions) => {
      h.status.set(A, { state: 'signed-out' });
      await readPluginEnginePoolView(sepA, undefined, true);
      try {
        options[NATIVE_SUBSCRIPTION_ACCOUNT]?.assertCurrent();
      } catch (error) {
        throw new AgentStartupCleanupPendingError(error instanceof Error ? error.message : String(error), {
          cause: error,
          whenStopped: cleanup.promise,
        });
      }
      throw new Error('expected pending guard rejection');
    }),
  } as unknown as BaseAgent);
  await expect(pendingWrapped.startSession({
    providerId: sepA, sessionId: 'pending-guard-task', workingDir: '/w', deviceHosted: { guest: true },
  } as unknown as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
  expect(h.cooling[ENGINE]).toBeUndefined();
  expect((await readPluginEnginePoolView(sepA)).accounts.find(entry => entry.id === A)?.running).toBe(1);
  cleanup.resolve();
  await vi.waitFor(async () => {
    expect((await readPluginEnginePoolView(sepA)).accounts.find(entry => entry.id === A)?.running).toBe(0);
  });
});

describe('plugin engine account model snapshots', () => {
  it('keeps previously cached defaultEffort and efforts when account status resolves after a session report was buffered', async () => {
    h.status.set('default', { state: 'signed-in', identity: { email: 'default@example.com' } });
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.filter(account => account.id === 'default'),
    }));
    const models = [
      { id: 'flash', displayName: 'Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'pro', displayName: 'Pro', efforts: ['low', 'high'], defaultEffort: 'low' },
    ];
    const first = await acquirePluginEngineAccount(PROVIDER, 'flash', [], {});
    first!.observeModels(models);
    first!.release();
    expect(readPluginEnginePoolModels(PROVIDER)).toEqual(models);

    resetPluginEngineAccountsRuntimeForTests();
    let resolveStatus!: (value: unknown) => void;
    vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus).mockImplementationOnce(
      () => new Promise(resolve => { resolveStatus = resolve; }) as never,
    );
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const acquiring = acquirePluginEngineAccount(PROVIDER, 'flash', [], {});
    await vi.advanceTimersByTimeAsync(2_001);
    const lease = await acquiring;
    vi.useRealTimers();
    expect(lease).not.toBeNull();
    lease!.observeModels([
      { id: 'flash', displayName: 'Flash', efforts: ['low', 'medium', 'high'], defaultEffort: null, defaultEffortUnknown: true },
      { id: 'pro', displayName: 'Pro', efforts: [], defaultEffort: null, effortsUnknown: true },
    ]);
    lease!.release();
    const { getCachedPluginHarnessModels } = await import('../../maker-host/pluginEngineModelCache.js');
    expect(getCachedPluginHarnessModels(ENGINE)).not.toEqual([]);
    resolveStatus(h.status.get('default'));
    await vi.waitFor(() => {
      expect(getCachedPluginHarnessModels(ENGINE)).toEqual([]);
    });
    expect(readPluginEnginePoolModels(PROVIDER)).toEqual(models);
  });

  it('skips plugin engine accounts at or below reservePercent and detects bound below-reserve accounts', async () => {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, strategy: 'order' }));
    const now = Date.now();
    const future = now + 3_600_000;
    h.usage.set(A, { updatedAt: now, windows: [{ label: '5h', remainingPercent: 5, windowMinutes: 300, resetsAt: future }] });
    h.usage.set(B, { updatedAt: now, windows: [{ label: '5h', remainingPercent: 50, windowMinutes: 300, resetsAt: future }] });

    const picked = await acquirePluginEngineAccount(PROVIDER, 'flash', ['task:reserve-pick'], { reservePercent: 10 });
    expect(picked?.accountId).toBe(B);
    await picked!.bind(['task:reserve-pick']);
    picked!.release();

    await expect(readBoundPluginEngineBelowReserve(PROVIDER, 'reserve-pick', 'flash', 10)).resolves.toBe(false);

    h.usage.set(A, { updatedAt: now + 1, windows: [{ label: '5h', remainingPercent: 60, windowMinutes: 300, resetsAt: future }] });
    h.usage.set(B, { updatedAt: now + 1, windows: [{ label: '5h', remainingPercent: 50, windowMinutes: 300, resetsAt: future }] });
    resetPluginEngineAccountsRuntimeForTests();
    const initialA = await acquirePluginEngineAccount(PROVIDER, 'flash', ['task:reserve-rebind'], { reservePercent: 10 });
    expect(initialA?.accountId).toBe(A);
    await initialA!.bind(['task:reserve-rebind']);
    initialA!.release();

    h.usage.set(A, { updatedAt: now + 2, windows: [{ label: '5h', remainingPercent: 5, windowMinutes: 300, resetsAt: future }] });
    resetPluginEngineAccountsRuntimeForTests();
    const rebound = await acquirePluginEngineAccount(PROVIDER, 'flash', ['task:reserve-rebind'], { resuming: false, reservePercent: 10 });
    expect(rebound?.accountId).toBe(B);
    rebound!.release();

    h.usage.set(B, { updatedAt: now + 3, windows: [{ label: '5h', remainingPercent: 8, windowMinutes: 300, resetsAt: future }] });
    h.invalidateUsage.mockClear();
    resetPluginEngineAccountsRuntimeForTests();

    await expect(acquirePluginEngineAccount(PROVIDER, 'flash', ['task:reserve-rebind'], { resuming: false, reservePercent: 10 }))
      .rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
    await expect(acquirePluginEngineAccount(PROVIDER, 'flash', ['task:reserve-all'], { reservePercent: 10 }))
      .rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
    await expect(acquirePluginEngineAccount(PROVIDER, 'flash', [], { routedAccountId: A, reservePercent: 10 }))
      .rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
    await expect(readBoundPluginEngineBelowReserve(PROVIDER, 'reserve-pick', 'flash', 10)).resolves.toBe(true);
    await expect(readBoundPluginEngineBelowReserve(PROVIDER, 'reserve-pick', 'flash', 0)).resolves.toBe(false);
  });

  it('rejects unpooled hosted plugin startup when owner changes during the reserve probe', async () => {
    const unpooledEngine = 'unpooled-plugin:harness';
    const unpooledProvider = `acp-plugin:${unpooledEngine}`;
    h.harnesses = [{ key: unpooledEngine, ghostId: 'unpooled-plugin', harnessId: 'harness', name: 'Unpooled', protocol: 'acp', reportsUsage: true }];
    h.files.clear();
    resetPluginEngineAccountsRuntimeForTests();
    const startSession = vi.fn(async () => ({ id: 'should-not-start', close: async () => {} }));
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession } as unknown as BaseAgent);
    h.onUsageRead = () => { h.ownerScope = 'owner-b:2'; };
    try {
      await expect(agent.startSession({
        sessionId: 'unpooled-owner-race',
        providerId: unpooledProvider,
        model: 'flash',
        subscriptionReservePercent: 20,
        deviceHosted: { workingDir: '/controller' },
      } as StartSessionOptions)).rejects.toThrow('Subscription account owner changed');
      expect(startSession).not.toHaveBeenCalled();
    } finally {
      h.onUsageRead = undefined;
      h.ownerScope = 'owner-a:1';
    }
  });
});

describe('plugin model reserve on this computer', () => {
  const start = 1_800_000_000_000;
  let failing: Set<string>;
  const level = (id: string, remainingPercent: number) => h.usage.set(id, { updatedAt: Date.now(),
    windows: [{ label: '5h', remainingPercent, windowMinutes: 300, resetsAt: start + 86_400_000 }] });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    failing = new Set();
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, strategy: 'order' }));
    const read = pluginHarnesses.readPluginHarnessUsage;
    vi.spyOn(pluginHarnesses, 'readPluginHarnessUsage').mockImplementation(async (key, dir, options) => {
      if (!failing.has(dir ? path.basename(dir) : 'default')) return read(key, dir, options);
      options?.onWorkerFailure?.();
      return null;
    });
    level(A, 60);
    level(B, 50);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('separates a readable balance, a reached reserve and an unreadable quota', async () => {
    await expect(readPluginEngineAccountReserveHold(ENGINE, A, 'flash', 10)).resolves.toBeNull();
    failing.add(A);
    vi.setSystemTime(start + 5 * 60_000);
    await expect(readPluginEngineAccountReserveHold(ENGINE, A, 'flash', 10)).resolves.toBeNull();
    vi.setSystemTime(start + 11 * 60_000);
    await expect(readPluginEngineAccountReserveHold(ENGINE, A, 'flash', 10)).resolves.toBe('quotaUnreadable');
    await expect(readPluginEngineAccountReserveHold(ENGINE, A, 'flash', 0)).resolves.toBeNull();
    level(B, 10);
    await expect(readPluginEngineAccountReserveHold(ENGINE, B, 'flash', 10)).resolves.toBe('belowReserve');
    await writePluginEngineBindings(ENGINE, ['task:held'], A, PROVIDER);
    await expect(readBoundPluginEngineReserveHold(PROVIDER, 'held', 'flash', 10)).resolves.toBe('quotaUnreadable');
    await expect(readBoundPluginEngineBelowReserve(PROVIDER, 'held', 'flash', 10)).resolves.toBe(true);
  });

  it('keeps judging by the last quota for ten minutes once a plugin stops returning it', async () => {
    const hold = (percent: number) => readPluginEngineAccountReserveHold(ENGINE, A, 'flash', percent);
    await expect(hold(10)).resolves.toBeNull();
    h.usage.delete(A);
    vi.setSystemTime(start + 5 * 60_000);
    await expect(hold(10)).resolves.toBeNull();
    await expect(hold(60)).resolves.toBe('belowReserve');
    vi.setSystemTime(start + 11 * 60_000);
    await expect(hold(10)).resolves.toBe('quotaUnreadable');
    h.usage.set(A, { updatedAt: Date.now(), balances: [{ currency: 'USD', amount: '3' }] });
    vi.setSystemTime(start + 13 * 60_000);
    await expect(hold(10)).resolves.toBeNull();
  });

  it('starts on an account with a readable balance and explains when none is readable', async () => {
    for (const id of [A, B]) await readPluginEngineAccountReserveHold(ENGINE, id, 'flash', 10);
    vi.setSystemTime(start + 11 * 60_000);
    failing.add(A);
    const lease = await acquirePluginEngineAccount(PROVIDER, 'flash', [], { reservePercent: 10 });
    expect(lease?.accountId).toBe(B);
    lease?.release();
    failing.add(B);
    vi.setSystemTime(start + 22 * 60_000);
    await expect(acquirePluginEngineAccount(PROVIDER, 'flash', [], { reservePercent: 10 }))
      .rejects.toThrow('[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":["quotaUnreadable"]}');
    const unlimited = await acquirePluginEngineAccount(PROVIDER, 'flash', []);
    expect(unlimited).not.toBeNull();
    unlimited?.release();
  });

  it.each(['does not declare quota', 'never returned any quota', 'only reports a balance'] as const)('keeps a plugin usable when it %s', async mode => {
    if (mode === 'does not declare quota') h.harnesses = [{ ...h.harnesses[0], reportsUsage: undefined }];
    else if (mode === 'never returned any quota') { h.usage.clear(); failing = new Set([A, B]); }
    else for (const id of [A, B]) h.usage.set(id, { updatedAt: start, balances: [{ currency: 'USD', amount: '3' }] });
    await expect(readPluginEngineAccountReserveHold(ENGINE, A, 'flash', 10)).resolves.toBeNull();
    const lease = await acquirePluginEngineAccount(PROVIDER, 'flash', [], { reservePercent: 10 });
    expect(lease?.accountId).toBe(A);
    lease?.release();
  });

  it.each(['pooled', 'single login'] as const)('checks a directly selected plugin task before every message (%s)', async mode => {
    const id = mode === 'pooled' ? A : 'default';
    if (mode === 'pooled') {
      await updatePluginEnginePool(ENGINE, pool => ({ ...pool, accounts: pool.accounts.filter(account => account.id === A) }));
    } else {
      h.harnesses = [{ ...h.harnesses[0], accounts: undefined }];
      h.files.clear();
      resetPluginEngineAccountsRuntimeForTests();
    }
    level(id, 60);
    let reserve: number | undefined = 10;
    vi.spyOn(modelGroupBindings, 'readModelGroupReserveForDispatch').mockImplementation(async () => reserve);
    const send = vi.fn(async () => {});
    const compactSession = vi.fn(async () => {});
    const startSession = vi.fn(async () => ({ id: 'direct', send, compactSession, close: async () => {} }));
    const agent = withPluginEngineAccounts({ kind: 'acp', startSession } as unknown as BaseAgent);
    const options = { sessionId: 'direct-plugin', providerId: PROVIDER, model: 'flash', workingDir: '/w' } as StartSessionOptions;
    const handle = await agent.startSession(options);
    await handle.send({ type: 'user', content: 'first' });
    expect(send).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + 2 * 60_000);
    level(id, 9);
    await expect(handle.send({ type: 'user', content: 'blocked' })).rejects.toThrow(/belowReserve/);
    await expect(handle.compactSession!()).rejects.toThrow(/belowReserve/);
    await expect(agent.startSession({ ...options, sessionId: 'direct-plugin-2' })).rejects.toThrow(/belowReserve/);

    failing.add(id);
    vi.setSystemTime(start + 13 * 60_000);
    await expect(handle.send({ type: 'user', content: 'unreadable' })).rejects.toThrow(/quotaUnreadable/);
    expect(send).toHaveBeenCalledTimes(1);
    expect(compactSession).not.toHaveBeenCalled();
    expect(startSession).toHaveBeenCalledTimes(1);

    reserve = undefined;
    await handle.send({ type: 'user', content: 'no reserve' });
    expect(send).toHaveBeenCalledTimes(2);
    await handle.close();
  });

  it.each([
    ['moves to an account above the reserve', 10, 50, true],
    ['stays when every other account is also below it', 10, 8, false],
    ['stays when no reserve is configured', undefined, 50, false],
  ] as const)('%s before the next message', async (_name, reserve, other, moved) => {
    vi.spyOn(modelGroupBindings, 'readModelGroupReserveForDispatch').mockImplementation(async () => reserve);
    level(A, 9);
    level(B, other);
    await writePluginEngineBindings(ENGINE, ['task:reserve-move'], A, PROVIDER);
    const rebuild = vi.fn(async () => {});
    await expect(preparePluginEngineAccountForSend('reserve-move', {
      readSession: async () => ({ status: 'active', providerId: PROVIDER, agentKind: 'acp', model: 'flash', sdkSessionId: 'native-reserve' }),
      isRunning: () => false, rebuild,
    })).resolves.toBe(moved);
    expect(readPluginEngineBinding(ENGINE, 'task:reserve-move')?.accountId).toBe(moved ? B : A);
    expect(rebuild).toHaveBeenCalledTimes(moved ? 1 : 0);
  });
});

describe('plugin engine account wrapped native compaction', () => {
  function createFakeAcpEngine() {
    const lineListeners = new Set<(line: string) => void>();
    const closeListeners = new Set<(info: AcpTransportClosed) => void>();
    const send = (message: unknown) => {
      const line = JSON.stringify(message);
      for (const listener of [...lineListeners]) listener(line);
    };
    const prompts: Array<{ params: Record<string, unknown>; resolve: (value: unknown) => void }> = [];
    const transport = {
      write(line: string) {
        const message = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (typeof message.method !== 'string') return;
        queueMicrotask(() => {
          if (message.method === 'initialize') {
            send({ jsonrpc: '2.0', id: message.id, result: {
              protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [],
            } });
          } else if (message.method === 'session/prompt') {
            prompts.push({
              params: message.params ?? {},
              resolve: (value) => send({ jsonrpc: '2.0', id: message.id, result: value }),
            });
          } else {
            send({ jsonrpc: '2.0', id: message.id, result: {} });
          }
        });
      },
      onLine(listener: (line: string) => void) {
        lineListeners.add(listener);
        return () => lineListeners.delete(listener);
      },
      onClose(listener: (info: AcpTransportClosed) => void) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      async close() {},
    };
    return {
      transport,
      prompts,
      update(update: Record<string, unknown>, sessionId: string) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
      },
    };
  }

  it('forwards the saved current reading from the account-wrapped handle to the underlying compactSession', async () => {
    await writePluginEngineBindings(ENGINE, ['task:account-reading'], A, PROVIDER);
    const received: unknown[] = [];
    const agent = withPluginEngineAccounts({
      kind: 'acp',
      async startSession() {
        return {
          id: 'native-account-reading',
          model: 'test-model',
          send: async () => undefined,
          compactSession: async (_instructions?: string, beforeDispatch?: () => Promise<void>, reading?: unknown) => {
            await beforeDispatch?.();
            received.push(reading);
            return { tokensBefore: 120_000, estimatedTokensAfter: 30_000 };
          },
          events: async function* () {},
          close: async () => undefined,
        } as unknown as AgentSessionHandle;
      },
    } as unknown as BaseAgent);
    const handle = await agent.startSession({
      providerId: PROVIDER, sessionId: 'account-reading', workingDir: '/w',
    } as StartSessionOptions);
    try {
      const reading = { contextTokens: 120_000, contextWindow: 1_000_000 };
      await expect(handle.compactSession!(undefined, undefined, reading))
        .resolves.toEqual({ tokensBefore: 120_000, estimatedTokensAfter: 30_000 });
      expect(received).toEqual([reading]);
    } finally {
      await handle.close();
    }
  });

  it('shows one manual compaction divider with 120k to 30k and updates the context reading to 30k', async () => {
    const engine = createFakeAcpEngine();
    await writePluginEngineBindings(ENGINE, ['task:wrapped-compact'], A, PROVIDER);
    const agent = withPluginEngineAccounts({
      kind: 'acp',
      async startSession() {
        const session = await openAcpSession({
          transport: engine.transport,
          cwd: '/w',
          clientInfo: { name: 'cindy', version: 'test' },
          resumeSessionId: 'old-1',
          initialContextWatermark: { peakContextTokens: 200_000, contextWindow: 1_000_000, briefingRefreshPending: false },
        });
        return session as unknown as AgentSessionHandle;
      },
    } as unknown as BaseAgent);
    const sessionId = 'wrapped-compact';
    const handle = await agent.startSession({ providerId: PROVIDER, sessionId, workingDir: '/w' } as StartSessionOptions);
    const events: AgentEvent[] = [];
    const pump = (async () => { for await (const event of handle.events()) events.push(event); })();
    try {
      const compaction = handle.compactSession!(undefined, undefined, { contextTokens: 120_000, contextWindow: 1_000_000 });
      engine.update({
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'compact', description: 'Compact the conversation now' }],
      }, 'old-1');
      await vi.waitFor(() => expect(engine.prompts).toHaveLength(1));
      engine.update({ sessionUpdate: 'usage_update', used: 30_000, size: 1_000_000 }, 'old-1');
      engine.prompts[0]!.resolve({ stopReason: 'end_turn' });
      await expect(compaction).resolves.toEqual({ tokensBefore: 120_000, estimatedTokensAfter: 30_000 });
      await vi.waitFor(() => expect(events.filter(event =>
        event.type === 'compact_boundary'
        || (event.type === 'status' && (event.data as { status?: unknown }).status === 'Done'))).toHaveLength(2));
      const compactEvents = events.filter(event =>
        event.type === 'compact_boundary'
        || (event.type === 'status' && ((event.data as { manualCompact?: unknown }).manualCompact === true
          || (event.data as { status?: unknown }).status === 'Done')));
      expect(compactEvents.map(({ type, data }) => ({ type, data }))).toEqual([
        { type: 'status', data: {
          status: 'Compacting context…', isRunning: true, manualCompact: true, contextTokens: 120_000, contextWindow: 1_000_000,
        } },
        { type: 'compact_boundary', data: {
          boundaryId: expect.stringMatching(/^acp-compact:/), trigger: 'manual', preTokens: 120_000, postTokens: 30_000,
        } },
        { type: 'status', data: { status: 'Done', isRunning: false, contextTokens: 30_000, contextWindow: 1_000_000 } },
      ]);
      for (const event of compactEvents) {
        if (event.type === 'status' && event.turnScope === 'background') {
          makerChatStore.__applyBackgroundStatusForTest(sessionId, event.data as Record<string, unknown>);
        } else {
          makerChatStore.__applyStreamEventForTest(sessionId, { sessionId, ...event } as Parameters<typeof makerChatStore.__applyStreamEventForTest>[1]);
        }
      }
      const state = makerChatStore.getSnapshot(sessionId);
      const dividers = state.messages.filter(message => message.systemCardType === 'compact');
      expect(dividers).toHaveLength(1);
      expect(dividers[0]!.systemCardData).toMatchObject({ trigger: 'manual', preTokens: 120_000, postTokens: 30_000 });
      expect(state.messages.filter(message => message.systemCardType === 'context-rebuild')).toHaveLength(0);
      expect(state.agentStatus).toMatchObject({ contextTokens: 30_000, contextWindow: 1_000_000, isRunning: false });
      expect(formatCompactTokens(120_000)).toBe('120.0k');
      expect(formatCompactTokens(30_000)).toBe('30.0k');
    } finally {
      await handle.close();
      await pump;
    }
  });
});

describe('plugin pool persisted usage invalidation', () => {
  beforeEach(async () => {
    const persistence = await import('../../usage/usageSnapshotPersistenceCore.js');
    vi.spyOn(persistence, 'canReadPersistedUsageSnapshots').mockImplementation(() => h.persistedUsageEnabled);
    vi.spyOn(persistence, 'usagePersistenceKey').mockImplementation((namespace, parts) => `${namespace}:${JSON.stringify(parts)}`);
    vi.spyOn(persistence, 'readPersistedUsageSnapshot').mockImplementation(async <T,>(key: string) => {
      const entry = h.persistedUsageEnabled && h.persistedUsage.get(key);
      return entry ? { data: entry.data as T, savedAt: entry.savedAt } : null;
    });
    vi.spyOn(persistence, 'writePersistedUsageSnapshot').mockImplementation(async (key, data, options) => {
      if (!h.persistedUsageEnabled || options?.isCurrent?.() === false || options?.canWrite?.() === false) return;
      if (data === null || data === undefined) h.persistedUsage.delete(key);
      else h.persistedUsage.set(key, { data, savedAt: Date.now() });
    });
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('clears persisted plugin-pool-usage on relogin, sign-out, and account removal', async () => {
    h.persistedUsageEnabled = true;
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    const now = Date.now();
    const usageA: GhostHarnessUsage = {
      updatedAt: now,
      windows: [{ label: 'Old A', remainingPercent: 25 }],
    };
    h.usage.set(A, usageA);
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    const identity = JSON.stringify(['', 'email', 'a@example.com', '', '']);
    const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
    const persistKeyA = `plugin-pool-usage:${JSON.stringify([ENGINE, A, digest])}`;
    expect(h.persistedUsage.get(persistKeyA)?.data).toEqual(usageA);

    h.login.mockResolvedValue({ ok: true });
    h.usage.delete(A);
    await runPluginEngineAccountCommand({
      action: 'login',
      providerId: PROVIDER,
      accountId: A,
      loginKey: 'relogin-a',
      methodId: 'api-key',
      secret: 'new-key',
    });
    await Promise.resolve();
    expect(h.persistedUsage.has(persistKeyA)).toBe(false);

    const usageA2: GhostHarnessUsage = {
      updatedAt: now + 5_000,
      windows: [{ label: 'Fresh A', remainingPercent: 90 }],
    };
    h.usage.set(A, usageA2);
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.persistedUsage.get(persistKeyA)?.data).toEqual(usageA2);

    h.status.set(A, { state: 'signed-out' });
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.persistedUsage.has(persistKeyA)).toBe(false);

    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' } });
    h.usage.set(A, usageA2);
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.persistedUsage.get(persistKeyA)?.data).toEqual(usageA2);

    await runPluginEngineAccountCommand({
      action: 'remove',
      providerId: PROVIDER,
      accountId: A,
    });
    expect(h.persistedUsage.has(persistKeyA)).toBe(false);
    expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, expect.stringContaining(A));
  });

  it('invalidates persisted harness and pool usage on cold-start identity mismatch and first signed-out status', async () => {
    h.persistedUsageEnabled = true;
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    const now = Date.now();
    const staleUsage: GhostHarnessUsage = {
      updatedAt: now - 1_000,
      windows: [{ label: 'Stale', remainingPercent: 10 }],
    };
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(entry => (entry.id === A ? { ...entry, lastConfirmedIdentity: 'alice@example.com' } : entry)),
    }));
    const persistKeyA = `plugin-pool-usage:${JSON.stringify([ENGINE, A])}`;
    const persistKeyDefault = `plugin-pool-usage:${JSON.stringify([ENGINE, 'default'])}`;
    h.persistedUsage.set(persistKeyA, { data: staleUsage, savedAt: now - 1_000 });
    h.persistedUsage.set(persistKeyDefault, { data: staleUsage, savedAt: now - 1_000 });
    h.status.set(A, { state: 'signed-in', identity: { email: 'bob@example.com' } });
    h.status.set('default', { state: 'signed-out' });

    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, undefined);
    expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, expect.stringContaining(A));
    expect(h.persistedUsage.has(persistKeyA)).toBe(false);
    expect(h.persistedUsage.has(persistKeyDefault)).toBe(false);

    h.invalidateUsage.mockClear();
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.invalidateUsage).not.toHaveBeenCalledWith(ENGINE, undefined);
  });

  it('removes accounts and separate providers cleanly even when an account directory belongs to another owner prefix', async () => {
    h.persistedUsageEnabled = true;
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    const foreignPrefix = createHash('sha256').update('other-owner').digest('hex').slice(0, 12);
    const foreignAccount = `cindy-${foreignPrefix}-00000000-0000-4000-8000-00000000000c`;
    const foreignPoolAccount = `cindy-${foreignPrefix}-00000000-0000-4000-8000-00000000000d`;
    const now = Date.now();
    const sampleUsage: GhostHarnessUsage = {
      updatedAt: now,
      windows: [{ label: 'Sample', remainingPercent: 50 }],
    };
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: [
        ...pool.accounts,
        { id: foreignAccount, paused: false, limit: 4, weight: 1 },
        { id: foreignPoolAccount, paused: false, limit: 4, weight: 1 },
      ],
      providers: { sep00001: { strategy: 'order' } },
      placement: { [foreignPoolAccount]: 'sep00001', [B]: 'sep00001' },
    }));
    const keyForeign = `plugin-pool-usage:${JSON.stringify([ENGINE, foreignAccount])}`;
    const keyForeignPool = `plugin-pool-usage:${JSON.stringify([ENGINE, foreignPoolAccount])}`;
    const keyB = `plugin-pool-usage:${JSON.stringify([ENGINE, B])}`;
    h.persistedUsage.set(keyForeign, { data: sampleUsage, savedAt: now });
    h.persistedUsage.set(keyForeignPool, { data: sampleUsage, savedAt: now });
    h.persistedUsage.set(keyB, { data: sampleUsage, savedAt: now });

    await runPluginEngineAccountCommand({
      action: 'remove',
      providerId: PROVIDER,
      accountId: foreignAccount,
    });
    expect(h.persistedUsage.has(keyForeign)).toBe(false);
    expect(readPluginEnginePool(ENGINE)?.accounts.some(entry => entry.id === foreignAccount)).toBe(false);

    h.invalidateUsage.mockClear();
    await runPluginEngineAccountCommand({
      action: 'remove-provider',
      providerId: `${PROVIDER}~sep00001`,
    });
    expect(h.persistedUsage.has(keyForeignPool)).toBe(false);
    expect(h.persistedUsage.has(keyB)).toBe(false);
    expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, expect.stringContaining(B));
    expect(h.invalidateUsage).not.toHaveBeenCalledWith(ENGINE, undefined);
  });

  it('invalidates and refreshes usage when identity change is discovered after an initial failed status read or concurrent persisted usage read', async () => {
    h.persistedUsageEnabled = true;
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    const now = Date.now();
    const staleUsage: GhostHarnessUsage = {
      updatedAt: now - 1_000,
      windows: [{ label: 'Alice Stale', remainingPercent: 5 }],
    };
    const bobUsage: GhostHarnessUsage = {
      updatedAt: now + 2_000,
      windows: [{ label: 'Bob Fresh', remainingPercent: 95 }],
    };
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(entry => (entry.id === A ? { ...entry, lastConfirmedIdentity: 'alice@example.com' } : entry)),
    }));
    const persistKeyA = `plugin-pool-usage:${JSON.stringify([ENGINE, A])}`;
    h.persistedUsage.set(persistKeyA, { data: staleUsage, savedAt: now - 1_000 });
    h.status.delete(A);
    h.usage.set(A, bobUsage);

    await readPluginEnginePoolView(PROVIDER, undefined, true);
    h.invalidateUsage.mockClear();

    h.status.set(A, { state: 'signed-in', identity: { email: 'bob@example.com' } });
    const afterRetry = await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, expect.stringContaining(A));
    expect(afterRetry.accounts.find(entry => entry.id === A)?.usage).toEqual({ plugin: bobUsage });

    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(entry => (entry.id === A ? { ...entry, lastConfirmedIdentity: 'alice@example.com' } : entry)),
    }));
    h.invalidateUsage.mockClear();
    const statusSpy = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
    statusSpy.mockImplementation(async (_key: string, dir?: string) => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      return h.status.get(dir ? path.basename(dir) : 'default') ?? null;
    });
    try {
      h.persistedUsage.set(persistKeyA, { data: staleUsage, savedAt: now - 1_000 });
      resetPluginEngineAccountsRuntimeForTests();
      const usages = await readPluginEnginePoolAccountUsages(PROVIDER);
      expect(Array.isArray(usages)).toBe(true);
      const entryA = Array.isArray(usages) ? usages.find(item => item.usage?.windows?.[0]?.label === 'Bob Fresh') : undefined;
      expect(entryA?.usage).toEqual(bobUsage);
      expect(Array.isArray(usages) && usages.some(item => item.usage?.windows?.[0]?.label === 'Alice Stale')).toBe(false);
      expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, expect.stringContaining(A));

      const exhaustedBob: GhostHarnessUsage = {
        updatedAt: now + 3_000,
        windows: [{ label: 'Bob Exhausted', remainingPercent: 0, resetsAt: now + 3_600_000, models: ['gpt-5'] }],
      };
      const healthyB: GhostHarnessUsage = {
        updatedAt: now + 3_000,
        windows: [{ label: 'B Healthy', remainingPercent: 80, resetsAt: now + 3_600_000, models: ['gpt-5'] }],
      };
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool,
        accounts: pool.accounts.map(entry => (entry.id === A ? { ...entry, lastConfirmedIdentity: 'alice@example.com' } : entry)),
      }));
      h.persistedUsage.set(persistKeyA, { data: staleUsage, savedAt: now - 1_000 });
      h.usage.set(A, exhaustedBob);
      h.usage.set(B, healthyB);
      resetPluginEngineAccountsRuntimeForTests();
      const lease = await acquirePluginEngineAccount(PROVIDER, 'gpt-5', ['task:selection-recheck']);
      expect(lease?.accountId).toBe(B);
      lease?.release();

      h.invalidateUsage.mockClear();
      h.status.set(A, { state: 'signed-in', fingerprint: 'fp-new-only' });
      h.persistedUsage.set(persistKeyA, { data: staleUsage, savedAt: now - 1_000 });
      h.usage.set(A, bobUsage);
      resetPluginEngineAccountsRuntimeForTests();
      const fpUsages = await readPluginEnginePoolAccountUsages(PROVIDER);
      expect(Array.isArray(fpUsages) && fpUsages.some(item => item.usage?.windows?.[0]?.label === 'Bob Fresh')).toBe(true);
      expect(Array.isArray(fpUsages) && fpUsages.some(item => item.usage?.windows?.[0]?.label === 'Alice Stale')).toBe(false);
      expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, expect.stringContaining(A));

      await writePluginEngineBindings(ENGINE, ['task:bound-usage-check'], A, PROVIDER);
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool,
        accounts: pool.accounts.map(entry => (entry.id === A ? { ...entry, lastConfirmedIdentity: undefined } : entry)),
      }));
      h.invalidateUsage.mockClear();
      h.status.set(A, { state: 'signed-in', identity: { email: 'carol@example.com' } });
      const carolUsage: GhostHarnessUsage = {
        updatedAt: now + 4_000,
        windows: [{ label: 'Carol Fresh', remainingPercent: 77 }],
      };
      h.persistedUsage.set(persistKeyA, { data: staleUsage, savedAt: now - 1_000 });
      h.usage.set(A, carolUsage);
      resetPluginEngineAccountsRuntimeForTests();
      expect(await readPluginEngineTaskUsage(ENGINE, 'bound-usage-check')).toEqual(carolUsage);
      expect(h.invalidateUsage).toHaveBeenCalledWith(ENGINE, expect.stringContaining(A));

      await runPluginEngineAccountCommand({ action: 'remove', providerId: PROVIDER, accountId: A });
      expect(await readPluginEngineTaskUsage(ENGINE, 'bound-usage-check')).toBeNull();
      expect(h.persistedUsage.has(persistKeyA)).toBe(false);

      const persistKeyB = `plugin-pool-usage:${JSON.stringify([ENGINE, B])}`;
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool,
        accounts: pool.accounts.map(entry => (entry.id === B ? { ...entry, lastConfirmedIdentity: 'b@example.com', reloginIdentity: 'b@example.com' } : entry)),
      }));
      h.persistedUsage.delete(persistKeyB);
      h.status.set(B, { state: 'signed-in', identity: { email: 'other@example.com' } });
      h.usage.set(B, carolUsage);
      resetPluginEngineAccountsRuntimeForTests();
      const mismatchView = await readPluginEnginePoolView(PROVIDER, undefined, true);
      expect(mismatchView.accounts.find(entry => entry.id === B)?.usage).toBeUndefined();
      expect(h.persistedUsage.has(persistKeyB)).toBe(false);
    } finally {
      statusSpy.mockReset();
    }
  });

  it('records usageSkipHydration when cold unverified status arrives before persistence is readable', async () => {
    const now = Date.now();
    const staleUsage: GhostHarnessUsage = {
      updatedAt: now - 1_000,
      windows: [{ label: 'Pre-Mount Stale', remainingPercent: 12 }],
    };
    const freshUsage: GhostHarnessUsage = {
      updatedAt: now + 2_000,
      windows: [{ label: 'Post-Mount Live', remainingPercent: 94 }],
    };
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(entry => (entry.id === A ? { ...entry, lastConfirmedIdentity: undefined } : entry)),
    }));
    const persistKeyA = `plugin-pool-usage:${JSON.stringify([ENGINE, A])}`;
    h.persistedUsage.set(persistKeyA, { data: staleUsage, savedAt: now - 1_000 });
    h.status.set(A, { state: 'signed-in', fingerprint: 'fp-early' });
    h.usage.set(A, freshUsage);
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: false }];
    h.persistedUsageEnabled = false;
    resetPluginEngineAccountsRuntimeForTests();

    const preMountView = await readPluginEnginePoolView(PROVIDER, undefined, { retryStatus: true });
    expect(preMountView.accounts.find(entry => entry.id === A)?.usage).toBeUndefined();
    expect(h.persistedUsage.has(persistKeyA)).toBe(true);

    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    h.persistedUsageEnabled = true;
    const cachedUsages = await readPluginEnginePoolAccountUsages(PROVIDER, { cacheOnly: true });
    expect(Array.isArray(cachedUsages) && cachedUsages.some(item => item.usage?.windows?.[0]?.label === 'Pre-Mount Stale')).toBe(false);

    const liveUsages = await readPluginEnginePoolAccountUsages(PROVIDER);
    expect(Array.isArray(liveUsages) && liveUsages.some(item => item.usage?.windows?.[0]?.label === 'Pre-Mount Stale')).toBe(false);
    expect(Array.isArray(liveUsages) && liveUsages.some(item => item.usage?.windows?.[0]?.label === 'Post-Mount Live')).toBe(true);
  });
});
