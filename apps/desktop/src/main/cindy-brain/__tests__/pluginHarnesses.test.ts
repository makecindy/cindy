import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { validateGhostManifest, type InstalledGhost } from '../../../shared/ghost.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
import { isByokRelayOnlyPluginEngine, supportsPluginEngineHostProvider } from '../../../shared/pluginEngines.js';
import { subscriptionAccountErrorKey } from '../../../renderer/components/settings/subscriptionAccountErrors.js';
import type { NodeWorkerProcess } from '../nodeRuntimeBroker.js';
import {
  configurePluginHarnessRegistry,
  createPluginHarnessRegistry,
  invalidatePluginHarnessUsage,
  loginPluginHarnessAccount,
  PLUGIN_HARNESS_REFRESH_COOLDOWN_MS,
  PLUGIN_USAGE_TIMEOUT,
  PLUGIN_USAGE_WORKER_FAILURE,
  readPluginHarnessUsage,
  requestPluginHarnessRefresh,
  resetPluginHarnessRefreshForTests,
  type PluginHarnessRegistryDeps,
} from '../pluginHarnesses.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const harness = {
  id: 'dsh', name: 'DeepSeek Harness', description: 'Local agent', protocol: 'acp', entry: 'engine.js',
  locales: { 'zh-CN': { name: '深度求索 Harness', description: '本机 Agent' } },
};

function ghost(overrides: Partial<InstalledGhost> = {}, harnesses: unknown[] = [harness], id = 'dsh-plugin'): InstalledGhost {
  const parsed = validateGhostManifest({
    schemaVersion: 3, minCindyVersion: '0.1.61', id, name: 'DSH', version: '1.0.0', entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] }, harnesses,
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  return {
    manifest: parsed.manifest, dir: `/plugins/${id}`, enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    approvedHarnesses: ['dsh'], ...overrides,
  };
}

const NO_USAGE_CACHE_TIMING = {
  activeThrottleMs: 0,
  idleThrottleMs: 0,
  resetMinIntervalMs: 0,
  failureBackoffInitialMs: 0,
  failureBackoffMaxMs: 0,
} as const;

function setup(
  ghosts: InstalledGhost[],
  published: Record<string, unknown> = {},
  locale = 'en',
  extraDeps: Partial<PluginHarnessRegistryDeps> = {},
) {
  const process = {} as NodeWorkerProcess;
  let list = ghosts;
  let stored = published;
  let uiLocale = locale;
  const deps: PluginHarnessRegistryDeps = {
    listGhosts: () => list,
    isAvailable: (id) => id !== 'account-only',
    readAvailability: () => stored,
    uiLocale: () => uiLocale,
    spawn: vi.fn(async () => process),
    ...extraDeps,
  };
  const registry = createPluginHarnessRegistry(deps);
  return {
    registry, deps, process,
    setGhosts: (next: InstalledGhost[]) => { list = next; },
    publish: (value: Record<string, unknown>) => { stored = value; },
    setLocale: (value: string) => { uiLocale = value; },
  };
}

describe('plugin harness registry', () => {
  it('reads only opted-in engines and drops private or late account data', async () => {
    const { registry, deps, publish, setGhosts } = setup([ghost()], {}, 'en', { usageTiming: NO_USAGE_CACHE_TIMING });
    const key = 'dsh-plugin:dsh';
    const row = { currency: 'CNY', amount: '0.00' };
    const read = vi.fn(async () => ({ updatedAt: 1234, balances: [{ ...row, account: 'private' }] }));
    deps.readUsage = read;
    expect(await registry.readUsage(key)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    publish({ harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] });
    expect(await registry.readUsage('dsh-plugin:other')).toBeNull();
    expect(await registry.readUsage(key)).toEqual({ updatedAt: 1234, balances: [row] });
    expect(read).toHaveBeenCalledExactlyOnceWith('dsh-plugin', 'dsh', undefined, expect.objectContaining({ retryTimedOutUsage: false }));
    deps.readUsage = async () => ({ updatedAt: 1234, windows: [{ label: 'Week', remainingPercent: -1 }] });
    expect(await registry.readUsage(key)).toBeNull();
    deps.readUsage = async () => {
      setGhosts([ghost({ approvedHarnesses: [] })]);
      return { updatedAt: 1234, balances: [row] };
    };
    expect(await registry.readUsage(key)).toBeNull();
  });

  it('reports retryable worker failures only to remote readers of a still-approved engine', async () => {
    const { registry, deps, publish, setGhosts } = setup([ghost()], {}, 'en', { usageTiming: NO_USAGE_CACHE_TIMING });
    publish({ harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] });
    const key = 'dsh-plugin:dsh';
    const remote = { reportWorkerFailure: true };
    deps.readUsage = async () => null;
    expect(await registry.readUsage(key, undefined, remote)).toBeNull();
    deps.readUsage = async () => PLUGIN_USAGE_WORKER_FAILURE;
    expect(await registry.readUsage(key)).toBeNull();
    await expect(registry.readUsage(key, undefined, remote)).rejects.toThrow('Plugin usage worker unavailable');
    deps.readUsage = async () => {
      setGhosts([ghost({ approvedHarnesses: [] })]);
      return PLUGIN_USAGE_WORKER_FAILURE;
    };
    expect(await registry.readUsage(key, undefined, remote)).toBeNull();
  });

  it('shares the first quota reading with a settings reader that joins another probe', async () => {
    const { registry, deps, publish } = setup([ghost()]);
    publish({ harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] });
    const key = 'dsh-plugin:dsh';
    const initial = { updatedAt: 1234, windows: [{ label: 'Weekly', remainingPercent: 75 }] };
    const result = Promise.withResolvers<typeof initial>();
    let sendPreview!: (raw: unknown) => void;
    deps.readUsage = async (_id, _harness, _dir, feedback) => {
      sendPreview = feedback!.onPreview;
      return result.promise;
    };
    const background = registry.readUsage(key);
    const onPreview = vi.fn();
    const settings = registry.readUsage(key, undefined, { force: true, onPreview });
    sendPreview(initial);
    await Promise.resolve();
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(initial);
    result.resolve(initial);
    await Promise.all([background, settings]);
  });

  it.each([
    { failure: PLUGIN_USAGE_TIMEOUT, hasPrevious: true },
    { failure: PLUGIN_USAGE_WORKER_FAILURE, hasPrevious: true },
    { failure: PLUGIN_USAGE_TIMEOUT, hasPrevious: false },
    { failure: PLUGIN_USAGE_WORKER_FAILURE, hasPrevious: false },
  ])('keeps a preview display-only after $failure when hasPrevious=$hasPrevious', async ({ failure, hasPrevious }) => {
    const { registry, deps, publish } = setup([ghost()]);
    publish({ harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] });
    const key = 'dsh-plugin:dsh';
    let now = 1_000_000;
    deps.now = () => now;
    const previous = hasPrevious
      ? { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent: 0, models: ['gemini'] }] }
      : null;
    if (previous) {
      deps.readUsage = async () => previous;
      await registry.readUsage(key);
      now += 60_000;
    }
    const window = { label: 'Weekly', remainingPercent: 0 };
    const preview = { updatedAt: now, windows: [failure === PLUGIN_USAGE_TIMEOUT ? { ...window, models: [] } : window] };
    const result = Promise.withResolvers<typeof failure>();
    deps.readUsage = vi.fn<NonNullable<PluginHarnessRegistryDeps['readUsage']>>(async (_id, _harness, _dir, feedback) => {
      feedback!.onPreview(preview);
      return result.promise;
    });
    const onPreview = vi.fn();
    const onTimeout = vi.fn();
    const settings = registry.readUsage(key, undefined, { force: true, onPreview, onTimeout });
    const scheduling = registry.readUsage(key);
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(preview);
    result.resolve(failure);
    expect(await Promise.all([settings, scheduling])).toEqual([previous, previous]);
    expect(onTimeout).toHaveBeenCalledTimes(failure === PLUGIN_USAGE_TIMEOUT ? 1 : 0);
    expect(await registry.readUsage(key)).toEqual(previous);
    expect(deps.readUsage).toHaveBeenCalledOnce();
  });

  it('keeps the last reading and allows a manual retry immediately after a timeout', async () => {
    const { registry, deps, publish } = setup([ghost()]);
    publish({ harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] });
    const key = 'dsh-plugin:dsh';
    const previous = { updatedAt: 1000, windows: [{ label: 'Weekly', remainingPercent: 80 }] };
    let now = Date.now();
    deps.now = () => now;
    const next = { ...previous, updatedAt: 2000 };
    const read = vi.fn().mockResolvedValueOnce(previous).mockResolvedValueOnce(PLUGIN_USAGE_TIMEOUT).mockResolvedValueOnce(next);
    deps.readUsage = read;
    expect(await registry.readUsage(key)).toEqual(previous);
    now += 60_000;
    const onTimeout = vi.fn();
    expect(await registry.readUsage(key, undefined, { force: true, onTimeout })).toEqual(previous);
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(await registry.readUsage(key, undefined, { force: true, onTimeout })).toEqual(next);
    expect(read.mock.lastCall?.[3]).toMatchObject({ retryTimedOutUsage: true });
    expect(onTimeout).toHaveBeenCalledOnce();
  });

  it('caches and adaptively throttles plugin usage across idle, active, reset, force, and login transitions', async () => {
    let now = 1_000_000;
    let ownerScope = 'owner-a:1';
    const resetAt = now + 15 * 60_000;
    const usage = (remainingPercent: number) => ({
      updatedAt: now,
      windows: [{ label: '5h', remainingPercent, resetsAt: resetAt }],
    });
    const read = vi.fn(async () => usage(80));
    const callAccount = vi.fn(async () => ({ ok: true }));
    const { registry, publish, setGhosts } = setup(
      [ghost()],
      { harnesses: [{ id: 'dsh', available: true, reportsUsage: true, accounts: { methods: [{ id: 'api-key', label: 'Key', kind: 'secret' }] } }] },
      'en',
      { now: () => now, ownerScopeKey: () => ownerScope, readUsage: read, callAccount },
    );
    const key = 'dsh-plugin:dsh';

    let release!: (value: ReturnType<typeof usage>) => void;
    const initial = usage(80);
    read.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const [p1, p2] = [registry.readUsage(key), registry.readUsage(key)];
    release(initial);
    expect(await Promise.all([p1, p2])).toEqual([initial, initial]);
    expect(read).toHaveBeenCalledTimes(1);

    now += 10 * 60_000;
    expect(await registry.readUsage(key)).toEqual(initial);
    expect(read).toHaveBeenCalledTimes(1);

    now += 5 * 60_000;
    const afterReset = usage(100);
    read.mockResolvedValueOnce(afterReset);
    expect(await registry.readUsage(key)).toEqual(afterReset);
    expect(read).toHaveBeenCalledTimes(2);

    now += 29 * 60_000;
    expect(await registry.readUsage(key)).toEqual(afterReset);
    expect(read).toHaveBeenCalledTimes(2);

    registry.recordActivity(key);
    const afterActivity1 = usage(70);
    read.mockResolvedValueOnce(afterActivity1);
    expect(await registry.readUsage(key)).toEqual(afterActivity1);
    expect(read).toHaveBeenCalledTimes(3);

    now += 2 * 60_000;
    registry.recordActivity(key);
    expect(await registry.readUsage(key)).toEqual(afterActivity1);
    expect(read).toHaveBeenCalledTimes(3);
    now += 60_000;
    const afterActivity2 = usage(60);
    read.mockResolvedValueOnce(afterActivity2);
    expect(await registry.readUsage(key)).toEqual(afterActivity2);
    expect(read).toHaveBeenCalledTimes(4);

    now += 10_000;
    expect(await registry.readUsage(key, undefined, { force: true })).toEqual(afterActivity2);
    expect(read).toHaveBeenCalledTimes(4);
    now += 5_000;
    const afterForce = usage(55);
    read.mockResolvedValueOnce(afterForce);
    expect(await registry.readUsage(key, undefined, { force: true })).toEqual(afterForce);
    expect(read).toHaveBeenCalledTimes(5);

    await registry.loginAccount(key, undefined, 'api-key', 'sk-new');
    const afterLogin = usage(95);
    read.mockResolvedValueOnce(afterLogin);
    expect(await registry.readUsage(key)).toEqual(afterLogin);
    expect(read).toHaveBeenCalledTimes(6);

    ownerScope = 'owner-b:2';
    const afterOwner = usage(42);
    read.mockResolvedValueOnce(afterOwner);
    expect(await registry.readUsage(key)).toEqual(afterOwner);
    expect(read).toHaveBeenCalledTimes(7);

    setGhosts([ghost({ approvedHarnesses: [] })]);
    expect(await registry.readUsage(key)).toBeNull();
    publish({ harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] });
    setGhosts([ghost()]);
    const afterReenable = usage(88);
    read.mockResolvedValueOnce(afterReenable);
    expect(await registry.readUsage(key)).toEqual(afterReenable);
    expect(read).toHaveBeenCalledTimes(8);
  });

  it('forgets an account quota and its manual cooldown after external verification', async () => {
    let now = 1_000_000;
    const read = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ updatedAt: 2, windows: [{ label: 'Quota', remainingPercent: 60 }] });
    const { registry } = setup(
      [ghost()],
      { harnesses: [{ id: 'dsh', available: true, reportsUsage: true, accounts: { methods: [{ id: 'api-key', label: 'Key', kind: 'secret' }] } }] },
      'en',
      { now: () => now, readUsage: read },
    );
    const key = 'dsh-plugin:dsh';
    expect(await registry.readUsage(key)).toBeNull();
    now += 1_000;
    expect(await registry.readUsage(key, undefined, { force: true })).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    registry.invalidateUsage(key);
    expect(await registry.readUsage(key, undefined, { force: true })).toMatchObject({ windows: [{ remainingPercent: 60 }] });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('backs off exponentially on plugin usage worker failures and preserves last known snapshot locally', async () => {
    let now = 1_000_000;
    const good = { updatedAt: now, balances: [{ currency: 'USD', amount: '12.00' }] };
    const read = vi.fn()
      .mockResolvedValueOnce(good)
      .mockResolvedValueOnce(PLUGIN_USAGE_WORKER_FAILURE)
      .mockResolvedValueOnce(PLUGIN_USAGE_WORKER_FAILURE)
      .mockResolvedValueOnce({ updatedAt: now + 99, balances: [{ currency: 'USD', amount: '11.00' }] });
    const { registry } = setup(
      [ghost()],
      { harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] },
      'en',
      { now: () => now, readUsage: read },
    );
    const key = 'dsh-plugin:dsh';

    expect(await registry.readUsage(key)).toEqual(good);
    const onWorkerFailure = vi.fn();
    now += 30 * 60_000;
    expect(await registry.readUsage(key, undefined, { onWorkerFailure })).toEqual(good);
    expect(read).toHaveBeenCalledTimes(2);

    now += 4 * 60_000;
    await expect(registry.readUsage(key, undefined, { reportWorkerFailure: true }))
      .rejects.toThrow('Plugin usage worker unavailable');
    expect(await registry.readUsage(key, undefined, { onWorkerFailure })).toEqual(good);
    expect(read).toHaveBeenCalledTimes(2);

    expect(onWorkerFailure).toHaveBeenCalledTimes(2);
    now += 60_000;
    expect(await registry.readUsage(key)).toEqual(good);
    expect(read).toHaveBeenCalledTimes(3);
    now += 9 * 60_000;
    expect(await registry.readUsage(key)).toEqual(good);
    expect(read).toHaveBeenCalledTimes(3);

    now += 60_000;
    expect(await registry.readUsage(key)).toMatchObject({ balances: [{ amount: '11.00' }] });
    expect(read).toHaveBeenCalledTimes(4);

    now += 60_000;
    read.mockResolvedValueOnce(PLUGIN_USAGE_WORKER_FAILURE);
    expect(await registry.readUsage(key, undefined, { force: true })).toMatchObject({ balances: [{ amount: '11.00' }] });
    expect(read).toHaveBeenCalledTimes(5);
    now += 4 * 60_000;
    expect(await registry.readUsage(key)).toMatchObject({ balances: [{ amount: '11.00' }] });
    expect(read).toHaveBeenCalledTimes(5);
    now += 60_000;
    read.mockResolvedValueOnce({ updatedAt: now, balances: [{ currency: 'USD', amount: '10.00' }] });
    expect(await registry.readUsage(key)).toMatchObject({ balances: [{ amount: '10.00' }] });
    expect(read).toHaveBeenCalledTimes(6);
  });

  it.each([
    { windows: [] },
    { windows: [{ label: 'Weekly', remainingPercent: -1 }] },
  ])('keeps account snapshots isolated and retries invalid usage after backoff ($windows)', async ({ windows }) => {
    const root = path.resolve('/data/accounts');
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const key = 'dsh-plugin:dsh';
    let now = 1_000_000;
    const quota = (remainingPercent: number) => ({ updatedAt: now, windows: [{ label: 'Weekly', remainingPercent }] });
    const previous = quota(73);
    const other = quota(42);
    const read = vi.fn().mockResolvedValueOnce(previous).mockResolvedValueOnce(other);
    const write = vi.fn(async () => {});
    const { registry } = setup(
      [ghost()],
      { harnesses: [{ id: 'dsh', available: true, reportsUsage: true, accounts: { methods: [{ id: 'google', label: 'Google', kind: 'browser' }] } }] },
      'en',
      { now: () => now, accountRoot: () => root, readUsage: read, usagePersistence: { read: async () => null, write } },
    );
    expect(await registry.readUsage(key, first)).toEqual(previous);
    expect(await registry.readUsage(key, second)).toEqual(other);
    now += 20_000;
    const onProbeResult = vi.fn();
    read.mockResolvedValueOnce({ updatedAt: now, windows });
    expect(await registry.readUsage(key, first, { force: true, onProbeResult })).toEqual(previous);
    expect(onProbeResult).toHaveBeenCalledExactlyOnceWith(null, now);
    expect(write).not.toHaveBeenCalled();
    now += 299_999;
    expect(await registry.readUsage(key, first)).toEqual(previous);
    expect(read).toHaveBeenCalledTimes(3);
    now++;
    const recovered = quota(0);
    read.mockResolvedValueOnce(recovered);
    expect(await registry.readUsage(key, first)).toEqual(recovered);
    expect(await registry.readUsage(key, second)).toEqual(other);
    expect(read.mock.calls.map(call => call[2])).toEqual([first, second, first, first]);

    const staticWrite = vi.fn(async () => {});
    const staticRead = vi.fn().mockResolvedValueOnce(previous).mockResolvedValueOnce({ updatedAt: now, windows });
    const { registry: staticRegistry } = setup(
      [ghost()],
      { harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] },
      'en',
      { now: () => now, readUsage: staticRead, usagePersistence: { read: async () => null, write: staticWrite } },
    );
    expect(await staticRegistry.readUsage(key)).toEqual(previous);
    now += 20_000;
    expect(await staticRegistry.readUsage(key, undefined, { force: true })).toEqual(previous);
    expect(staticWrite).toHaveBeenCalledTimes(1);
  });

  it('preserves last snapshot and backs off 5m when a plugin usage probe transiently returns null', async () => {
    let now = 1_000_000;
    const good = { updatedAt: now, windows: [{ label: 'Gemini · 5h', remainingPercent: 95 }] };
    const recovered = { updatedAt: now + 35 * 60_000, windows: [{ label: 'Gemini · 5h', remainingPercent: 100 }] };
    const read = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(good)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(recovered);
    const { registry } = setup(
      [ghost()],
      { harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] },
      'en',
      { now: () => now, readUsage: read },
    );
    const key = 'dsh-plugin:dsh';

    expect(await registry.readUsage(key, undefined, { reportWorkerFailure: true })).toBeNull();
    now += 4 * 60_000;
    expect(await registry.readUsage(key, undefined, { reportWorkerFailure: true })).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    now += 60_000;
    expect(await registry.readUsage(key)).toEqual(good);
    expect(read).toHaveBeenCalledTimes(2);

    now += 30 * 60_000;
    const onProbeResult = vi.fn();
    const options = { reportWorkerFailure: true, onProbeResult };
    const firstProbe = registry.readUsage(key, undefined, options);
    const startedAtMs = now;
    now += 1000;
    const probes = await Promise.all([firstProbe, registry.readUsage(key, undefined, options)]);
    expect(probes).toEqual([good, good]);
    expect(onProbeResult.mock.calls).toEqual([[null, startedAtMs], [null, startedAtMs]]);
    expect(read).toHaveBeenCalledTimes(3);
    now += 4 * 60_000;
    expect(await registry.readUsage(key, undefined, options)).toEqual(good);
    expect(onProbeResult).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(3);
    now += 60_000;
    expect(await registry.readUsage(key, undefined, options)).toEqual(recovered);
    expect(onProbeResult).toHaveBeenLastCalledWith(recovered, now);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('invalidates in-flight usage probes on loginAccount so post-login reads never reuse or cache pre-login data', async () => {
    let now = 1_000_000;
    let releaseOld!: (value: unknown) => void;
    const oldUsage = { updatedAt: now, balances: [{ currency: 'USD', amount: '1.00' }] };
    const newUsage = { updatedAt: now + 5_000, balances: [{ currency: 'USD', amount: '99.00' }] };
    const read = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { releaseOld = resolve; }))
      .mockResolvedValueOnce(newUsage);
    const callAccount = vi.fn(async () => ({ ok: true }));
    const { registry } = setup(
      [ghost()],
      { harnesses: [{ id: 'dsh', available: true, reportsUsage: true, accounts: { methods: [{ id: 'api-key', label: 'Key', kind: 'secret' }] } }] },
      'en',
      { now: () => now, readUsage: read, callAccount },
    );
    const key = 'dsh-plugin:dsh';

    const preLoginRead = registry.readUsage(key);
    const forcedRead = registry.readUsage(key, undefined, { force: true });
    expect(read).toHaveBeenCalledTimes(1);
    await registry.loginAccount(key, undefined, 'api-key', 'sk-new-account');

    expect(await registry.readUsage(key)).toEqual(newUsage);
    expect(read).toHaveBeenCalledTimes(2);

    releaseOld(oldUsage);
    expect(await Promise.all([preLoginRead, forcedRead])).toEqual([null, null]);
    expect(await registry.readUsage(key)).toEqual(newUsage);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('starts an engine on an account directory only when its plugin keeps accounts apart', async () => {
    const root = path.resolve('/data/owners/u/plugin-engine-accounts/dsh-plugin/dsh');
    const account = path.join(root, 'cindy-0123456789ab-00000000-0000-4000-8000-00000000000a');
    const r = setup([ghost()], { harnesses: [{ id: 'dsh', available: true }] });
    r.deps.accountRoot = () => root;
    const call = vi.fn(async (_ghost: string, method: string) => method === 'accountLogin' ? { ok: true } : { state: 'signed-in', identity: { email: 'a@example.com' }, token: 'x' });
    r.deps.callAccount = call;
    await expect(r.registry.spawn('dsh-plugin:dsh', { accountDir: account })).rejects.toThrow('cannot run on this account');
    expect(await r.registry.readAccountStatus('dsh-plugin:dsh')).toBeNull();

    r.publish({ harnesses: [{ id: 'dsh', available: true, accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] } }] });
    r.registry.reconcile();
    await expect(r.registry.spawn('dsh-plugin:dsh', { accountDir: path.join(root, '..', 'other') })).rejects.toThrow('cannot run on this account');
    await expect(r.registry.spawn('dsh-plugin:dsh', { accountDir: account })).resolves.toBe(r.process);
    expect(r.deps.spawn).toHaveBeenLastCalledWith('dsh-plugin', 'dsh', { accountDir: account });
    expect(await r.registry.readAccountStatus('dsh-plugin:dsh', account)).toEqual({ state: 'signed-in', identity: { email: 'a@example.com' } });
    expect(await r.registry.loginAccount('dsh-plugin:dsh', account, 'api-key')).toEqual({ ok: false, error: 'invalid-secret' });
    expect(await r.registry.loginAccount('dsh-plugin:dsh', account, 'api-key', 'sk-1')).toEqual({ ok: true });
    expect(call).toHaveBeenLastCalledWith('dsh-plugin', 'accountLogin',
      { harnessId: 'dsh', accountDir: account, methodId: 'api-key', secret: 'sk-1' }, expect.objectContaining({ maxTotalMs: expect.any(Number) }));
  });

  it('passes on the verification page of a signed-in account and drops anything else', async () => {
    const root = path.resolve('/data/owners/u/plugin-engine-accounts/dsh-plugin/dsh');
    const account = path.join(root, 'cindy-0123456789ab-00000000-0000-4000-8000-00000000000a');
    const r = setup([ghost()], { harnesses: [{ id: 'dsh', available: true, accounts: { methods: [{ id: 'google', label: 'Google', kind: 'browser' }] } }] });
    r.deps.accountRoot = () => root;
    let reply: unknown = null;
    r.deps.callAccount = vi.fn(async () => reply);
    const read = () => r.registry.readAccountStatus('dsh-plugin:dsh', account);
    const page = 'https://accounts.google.com/v3/signin/continue?plt=example';
    reply = { state: 'signed-in', identity: { email: 'a@example.com' }, verification: { url: page } };
    expect(await read()).toEqual({ state: 'signed-in', identity: { email: 'a@example.com' }, verification: { url: page } });
    for (const url of ['http://accounts.google.com/x', 'https://user:pw@example.test/x', 'javascript:alert(1)', `https://example.test/${'x'.repeat(2100)}`, 42]) {
      reply = { state: 'signed-in', verification: { url } };
      expect(await read()).toEqual({ state: 'signed-in' });
    }
    reply = { state: 'signed-out', verification: { url: page } };
    expect(await read()).toEqual({ state: 'signed-out' });
  });

  it('keeps a host login timeout through the account bridge and maps it to the timeout notice', async () => {
    const broker = { handleRequest: vi.fn() };
    const buildRegistryDeps = createGhostProductionCallbacks<{
      registryDeps: PluginHarnessRegistryDeps;
    }>({
      callbacks: { registryDeps: ['configurePluginHarnessRegistry'] },
    });
    const { registryDeps } = buildRegistryDeps({
      availableGhosts: () => [],
      readByokModelRelayOrganization: () => null,
      readBoundByokModels: () => undefined,
      isGhostAvailableForActiveSession: () => false,
      publishedHarnessesStore: () => ({ read: () => ({}) }),
      currentGhostAppContext: () => ({ context: { uiLocale: 'en' } }),
      captureDataOwnerBroadcastScope: () => 'owner-a:1',
      isDataOwnerBroadcastScopeCurrent: (scope: string) => scope === 'owner-a:1',
      isAppSessionBoundaryPending: () => false,
      sendToGhostLogic: () => false,
      PLUGIN_USAGE_TIMEOUT: Symbol('timeout'),
      PLUGIN_USAGE_WORKER_FAILURE: Symbol('failure'),
      getGhostNodeRuntimeBroker: () => broker,
      pluginEngineAccountRoot: () => null,
      createPluginHarnessUsagePersistence: () => undefined,
      log: { warn: vi.fn() },
    });
    const r = setup([ghost()], {
      harnesses: [{ id: 'dsh', available: true, accounts: { methods: [{ id: 'web', label: 'Web', kind: 'browser' }] } }],
    }, 'en', { callAccount: registryDeps.callAccount });
    const errorKey = (result: Awaited<ReturnType<typeof r.registry.loginAccount>>) =>
      subscriptionAccountErrorKey(createIpcError('SUBSCRIPTION_ACCOUNT_FAILED', result.ok ? 'unexpected' : result.error));

    broker.handleRequest.mockResolvedValueOnce({ ok: false, errorCode: 'TIMEOUT', message: 'private broker detail' });
    const hostTimeout = await r.registry.loginAccount('dsh-plugin:dsh', undefined, 'web');
    expect(hostTimeout).toEqual({ ok: false, error: 'timeout' });
    expect(errorKey(hostTimeout)).toBe('subscriptionAccounts.pluginLoginTimeout');

    broker.handleRequest.mockResolvedValueOnce({ ok: true, result: { ok: false, error: 'timeout', message: 'private plugin detail' } });
    const pluginTimeout = await r.registry.loginAccount('dsh-plugin:dsh', undefined, 'web');
    expect(pluginTimeout).toMatchObject({ ok: false, error: 'timeout' });
    expect(errorKey(pluginTimeout)).toBe('subscriptionAccounts.pluginLoginTimeout');

    broker.handleRequest.mockResolvedValueOnce({ ok: false, errorCode: 'PROCESS_EXITED', message: 'private broker detail' });
    expect(await r.registry.loginAccount('dsh-plugin:dsh', undefined, 'web')).toEqual({ ok: false, error: 'failed' });
  });

  it('lists only enabled, approved, declared, receipt-approved engines with a known protocol', () => {
    const { registry } = setup([
      ghost(),
      ghost({ enabled: false }, [harness], 'disabled'),
      ghost({ approval: { state: 'legacy-unapproved' } }, [harness], 'unapproved'),
      ghost({ approvedHarnesses: undefined }, [harness], 'old-receipt'),
      ghost({}, [{ ...harness, protocol: 'acp/2' }], 'future-protocol'),
      ghost({}, [harness], 'account-only'),
    ]);
    expect(registry.list()).toEqual([{
      key: 'dsh-plugin:dsh', ghostId: 'dsh-plugin', harnessId: 'dsh', name: 'DeepSeek Harness',
      publicUsageSource: 'plugin:other',
      description: 'Local agent', protocol: 'acp', availability: { state: 'unknown' },
    }]);
  });

  it('uses a confirmed root public marketplace identity for usage and folds other installs', () => {
    const { registry } = setup([
      ghost({
        namespace: null, namespaceState: 'confirmed', instanceKey: '_root__cindy-antigravity-acp',
        publishingSource: { kind: 'public-market', pluginId: 'cindy-antigravity-acp' },
      }, [harness], 'cindy-antigravity-acp'),
      ghost({
        namespace: 'local', namespaceState: 'confirmed', instanceKey: 'local__dev-plugin',
        installationSource: { kind: 'local' },
      }, [harness], 'dev-plugin'),
      ghost({
        namespace: 'private-org', namespaceState: 'confirmed', instanceKey: 'private-org__internal-plugin',
        installationSource: { kind: 'organization', namespace: 'private-org' },
      }, [harness], 'internal-plugin'),
      ghost({
        namespace: null, namespaceState: 'unconfirmed',
        publishingSource: { kind: 'public-market', pluginId: 'unverified' },
      }, [harness], 'unverified'),
    ]);
    expect(registry.list().map(engine => engine.publicUsageSource)).toEqual([
      'plugin:cindy-antigravity-acp', 'plugin:other', 'plugin:other', 'plugin:other',
    ]);
  });

  it('localizes names and reports published availability', () => {
    const { registry } = setup([ghost()], {
      harnesses: [{ id: 'dsh', available: false, reason: 'not-installed', message: 'npm i -g @deepseek-ai/dsh' }],
    }, 'zh-CN');
    expect(registry.list()).toMatchObject([{ name: '深度求索 Harness', description: '本机 Agent',
      availability: { state: 'unavailable', reason: 'not-installed', message: 'npm i -g @deepseek-ai/dsh' } }]);
  });

  it('carries the plugin icon and the models and agent modes the plugin publishes for its engine', () => {
    const models = [{ id: 'v4-pro', name: 'DeepSeek-V4-Pro', group: 'DeepSeek', efforts: ['low', 'high', 'max'], defaultEffort: 'high' }];
    const { registry } = setup([ghost({ iconDataUrl: 'data:image/png;base64,AAAA' })], {
      harnesses: [{ id: 'dsh', available: true, models, modes: ['default', 'plan'], defaultMode: 'default' }],
    });
    expect(registry.list()).toMatchObject([{ iconDataUrl: 'data:image/png;base64,AAAA', models, modes: ['default', 'plan'], defaultMode: 'default' }]);
  });

  it('asks only engine plugins to refresh when a picker opens, at most once per cooldown', () => {
    resetPluginHarnessRefreshForTests();
    const requestRefresh = vi.fn((ghostId: string) => ghostId !== 'offline-plugin');
    configurePluginHarnessRegistry({
      listGhosts: () => [ghost(), ghost({}, [harness], 'offline-plugin'), ghost({ enabled: false }, [harness], 'disabled')],
      isAvailable: () => true,
      readAvailability: () => ({}),
      uiLocale: () => 'en',
      spawn: vi.fn(),
      requestRefresh,
    });
    requestPluginHarnessRefresh(1_000);
    expect(requestRefresh.mock.calls.map(([id]) => id).sort()).toEqual(['dsh-plugin', 'offline-plugin']);
    requestPluginHarnessRefresh(1_000 + PLUGIN_HARNESS_REFRESH_COOLDOWN_MS - 1);
    expect(requestRefresh.mock.calls.slice(2).map(([id]) => id)).toEqual(['offline-plugin']);
    requestPluginHarnessRefresh(1_000 + PLUGIN_HARNESS_REFRESH_COOLDOWN_MS);
    expect(requestRefresh.mock.calls.slice(3).map(([id]) => id).sort()).toEqual(['dsh-plugin', 'offline-plugin']);
    requestPluginHarnessRefresh(1_000 + PLUGIN_HARNESS_REFRESH_COOLDOWN_MS * 2, 'dsh-plugin');
    expect(requestRefresh.mock.calls.slice(5).map(([id]) => id)).toEqual(['dsh-plugin']);
  });

  it('notifies listeners only when a reconcile changes the list', () => {
    const r = setup([]);
    const listener = vi.fn();
    const unsubscribe = r.registry.onChange(listener);
    r.registry.reconcile();
    expect(listener).not.toHaveBeenCalled();
    r.setGhosts([ghost()]);
    r.registry.reconcile();
    expect(listener).toHaveBeenLastCalledWith([expect.objectContaining({ key: 'dsh-plugin:dsh', availability: { state: 'unknown' } })]);
    r.registry.reconcile();
    expect(listener).toHaveBeenCalledTimes(1);
    r.publish({ harnesses: [{ id: 'dsh', available: true, version: '0.2.2' }] });
    r.registry.reconcile();
    expect(listener).toHaveBeenLastCalledWith([expect.objectContaining({ availability: { state: 'available', version: '0.2.2' } })]);
    r.setLocale('zh-CN');
    r.registry.reconcile();
    expect(listener).toHaveBeenLastCalledWith([expect.objectContaining({ name: '深度求索 Harness' })]);
    unsubscribe();
    r.setGhosts([]);
    r.registry.reconcile();
    expect(listener).toHaveBeenCalledTimes(3);
    expect(r.registry.list()).toEqual([]);
  });

  it('starts a listed engine and rejects unknown, revoked or unavailable ones', async () => {
    const r = setup([ghost()]);
    await expect(r.registry.spawn('dsh-plugin:dsh')).resolves.toBe(r.process);
    expect(r.deps.spawn).toHaveBeenCalledWith('dsh-plugin', 'dsh');
    await expect(r.registry.spawn('dsh-plugin:other')).rejects.toThrow('not available');
    r.setGhosts([ghost({ enabled: false })]);
    await expect(r.registry.spawn('dsh-plugin:dsh')).rejects.toThrow('not available');
    r.setGhosts([ghost()]);
    r.publish({ harnesses: [{ id: 'dsh', available: false, message: 'Install DSH first' }] });
    await expect(r.registry.spawn('dsh-plugin:dsh')).rejects.toThrow('Install DSH first');
    expect(r.deps.spawn).toHaveBeenCalledTimes(1);
  });

  it('starts an engine for a task on another computer only when its plugin offers that mode', async () => {
    const r = setup([ghost()], { harnesses: [{ id: 'dsh', available: true }] });
    expect(r.registry.list()[0]).not.toHaveProperty('remoteWorkspace');
    await expect(r.registry.spawn('dsh-plugin:dsh', { remoteWorkspace: true })).rejects.toThrow('another computer');
    expect(r.deps.spawn).not.toHaveBeenCalled();

    r.publish({ harnesses: [{ id: 'dsh', available: true, remoteWorkspace: true }] });
    r.registry.reconcile();
    expect(r.registry.list()[0]).toMatchObject({ remoteWorkspace: true });
    await expect(r.registry.spawn('dsh-plugin:dsh', { remoteWorkspace: true, hostToolsOnly: true }))
      .rejects.toThrow('REMOTE_AGENT_UNSUPPORTED');
    expect(r.registry.list()[0]).not.toHaveProperty('guestWorkspace');
    await expect(r.registry.spawn('dsh-plugin:dsh', { remoteWorkspace: true })).resolves.toBe(r.process);
    expect(r.deps.spawn).toHaveBeenLastCalledWith('dsh-plugin', 'dsh', { remoteWorkspace: true });
    await expect(r.registry.spawn('dsh-plugin:dsh', { remoteWorkspace: true, guestWorkspace: true })).rejects.toThrow('shared');
    expect(r.deps.spawn).toHaveBeenCalledTimes(1);

    r.publish({ harnesses: [{ id: 'dsh', available: true, remoteWorkspace: true, guestWorkspace: true }] });
    r.registry.reconcile();
    expect(r.registry.list()[0]).toMatchObject({ remoteWorkspace: true, guestWorkspace: true });
    await expect(r.registry.spawn('dsh-plugin:dsh', { remoteWorkspace: true, guestWorkspace: true })).resolves.toBe(r.process);
    expect(r.deps.spawn).toHaveBeenLastCalledWith('dsh-plugin', 'dsh', { remoteWorkspace: true, guestWorkspace: true });

    r.publish({ harnesses: [{ id: 'dsh', available: true, remoteWorkspace: true, guestWorkspace: true, hostToolsOnly: true }] });
    r.registry.reconcile();
    expect(r.registry.list()[0]).toMatchObject({ hostToolsOnly: true });
    await expect(r.registry.spawn('dsh-plugin:dsh', { remoteWorkspace: true, hostToolsOnly: true })).resolves.toBe(r.process);
    expect(r.deps.spawn).toHaveBeenLastCalledWith('dsh-plugin', 'dsh', { remoteWorkspace: true, hostToolsOnly: true });
    await expect(r.registry.spawn('dsh-plugin:dsh', { remoteWorkspace: true, guestWorkspace: true, hostToolsOnly: true }))
      .rejects.toThrow('REMOTE_AGENT_UNSUPPORTED');
    r.publish({ harnesses: [{ id: 'dsh', available: false, remoteWorkspace: true, guestWorkspace: true, hostToolsOnly: true }] });
    r.registry.reconcile();
    expect(r.registry.list()[0]).not.toHaveProperty('remoteWorkspace');
    expect(r.registry.list()[0]).not.toHaveProperty('guestWorkspace');
    expect(r.registry.list()[0]).not.toHaveProperty('hostToolsOnly');
  });

  it('reconciles stale empty cache on list() once ownerScopeKey changes after startup boundary', () => {
    let ownerScope = 'boundary:0';
    const r = setup([], {}, 'en', { ownerScopeKey: () => ownerScope });
    const scan = vi.spyOn(r.deps, 'listGhosts');
    const listener = vi.fn();
    r.registry.onChange(listener);

    expect(r.registry.list()).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledTimes(1);

    ownerScope = 'owner:1';
    r.setGhosts([ghost()]);
    const engines = r.registry.list();
    expect(engines).toMatchObject([{ key: 'dsh-plugin:dsh' }]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith([expect.objectContaining({ key: 'dsh-plugin:dsh' })]);
    expect(scan).toHaveBeenCalledTimes(2);

    expect(r.registry.list()).toMatchObject([{ key: 'dsh-plugin:dsh' }]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('projects hostModelRouting and refuses hostModelProxy when protocol is unsupported', async () => {
    const proxy = {
      url: 'http://127.0.0.1:41234',
      token: 'tok-123',
      protocol: 'openai-responses' as const,
      modelId: 'grok-4.6',
    };
    const r = setup([ghost()], { harnesses: [{ id: 'dsh', available: true }] });
    expect(r.registry.list()[0]).not.toHaveProperty('hostModelRouting');
    await expect(r.registry.spawn('dsh-plugin:dsh', { hostModelProxy: proxy }))
      .rejects.toThrow('host model routing for protocol');

    r.publish({ harnesses: [{ id: 'dsh', available: true, hostModelRouting: { protocols: ['openai-responses'] } }] });
    r.registry.reconcile();
    expect(r.registry.list()[0]).toMatchObject({ hostModelRouting: { protocols: ['openai-responses'] } });
    await expect(r.registry.spawn('dsh-plugin:dsh', { hostModelProxy: { ...proxy, protocol: 'anthropic-messages' } }))
      .rejects.toThrow('host model routing for protocol');
    await expect(r.registry.spawn('dsh-plugin:dsh', { hostModelProxy: proxy })).resolves.toBe(r.process);
    expect(r.deps.spawn).toHaveBeenLastCalledWith('dsh-plugin', 'dsh', { hostModelProxy: proxy });

    r.publish({ harnesses: [{ id: 'dsh', available: false, hostModelRouting: { protocols: ['openai-responses'] } }] });
    r.registry.reconcile();
    expect(r.registry.list()[0]).not.toHaveProperty('hostModelRouting');
  });

  it('retains hostModelRoutingDeclared from manifest even while unavailable, without enabling active routing', async () => {
    const manifestRoutedGhost = ghost({
      manifest: {
        ...ghost().manifest,
        id: 'grok-acp',
        harnesses: [{
          id: 'grok',
          name: 'Grok Harness',
          protocol: 'acp',
          entry: 'engine.js',
          hostModelRouting: { protocols: ['openai-responses'] },
        }],
      },
      approvedHarnesses: ['grok'],
    });
    const r = setup([manifestRoutedGhost]);
    expect(r.registry.list()[0]).toMatchObject({ availability: { state: 'unknown' }, hostModelRoutingDeclared: true });
    expect(r.registry.list()[0]).not.toHaveProperty('hostModelRouting');
    r.publish({ harnesses: [{ id: 'grok', available: false, reason: 'not-installed' }] });
    r.registry.reconcile();
    const unavailable = r.registry.list()[0];
    expect(unavailable).toMatchObject({
      key: 'grok-acp:grok',
      availability: { state: 'unavailable', reason: 'not-installed' },
      hostModelRoutingDeclared: true,
    });
    expect(unavailable).not.toHaveProperty('hostModelRouting');

    r.publish({ harnesses: [{ id: 'grok', available: true }] });
    r.registry.reconcile();
    expect(r.registry.list()[0]).toMatchObject({
      availability: { state: 'available' },
      hostModelRouting: { protocols: ['openai-responses'] },
      hostModelRoutingDeclared: true,
    });
  });

  it.each(['static', 'runtime', 'bound', 'approved relay'] as const)(
    'keeps approved ordinary host routing without silently approving BYOK (%s)', scenario => {
    const hostModelRouting = { protocols: ['anthropic-messages'], providers: ['xd', 'byok'] };
    const approved = scenario === 'approved relay';
    const installed = ghost(approved ? { approvedByokModelRelay: ['dsh'] } : {}, [{
      ...harness, byokModelRelay: { protocol: 'anthropic-messages' },
      ...(scenario === 'runtime' ? {} : { hostModelRouting }),
    }]);
    const r = setup([installed], { harnesses: [{ id: 'dsh', available: true,
      ...(scenario === 'runtime' ? { hostModelRouting } : {}) }] },
      'en', { canRelayByokModels: () => true, boundByokModels: () => scenario === 'bound' ? { 'byok-a': ['sonnet'] } : undefined });
    const [engine] = r.registry.list();
    expect(engine).toMatchObject({ availability: { state: 'available' }, hostModelRouting });
    expect(engine).not.toHaveProperty('boundByokModels');
    expect(isByokRelayOnlyPluginEngine({ ...engine!, models: [] })).toBe(false);
    expect(supportsPluginEngineHostProvider(engine!, 'xd')).toBe(true);
    expect(supportsPluginEngineHostProvider(engine!, 'byok-a')).toBe(approved);
  });

  it('uses static Messages for BYOK unless a runtime route replaces it', async () => {
    const staticRouting = { protocols: ['anthropic-messages'], providers: ['byok'] };
    const installed = ghost({ approvedByokModelRelay: ['dsh'] }, [{
      ...harness,
      hostModelRouting: staticRouting,
      byokModelRelay: { protocol: 'anthropic-messages' },
    }]);
    const r = setup([installed], { harnesses: [{ id: 'dsh', available: true }] },
      'en', { canRelayByokModels: () => true });
    const key = 'dsh-plugin:dsh';
    const proxy = { url: 'http://127.0.0.1:1/v1', token: 'fixture', protocol: 'anthropic-messages' as const, modelId: 'fixture' };
    const byokProxy = { ...proxy, byokRelay: { current: () => true, revoke: vi.fn() } };
    expect(r.registry.list()[0]).toMatchObject({ byokModelRelay: true, hostModelRouting: staticRouting });
    await expect(r.registry.spawn(key, { hostModelProxy: byokProxy })).resolves.toBe(r.process);

    const runtimeRouting = { protocols: ['openai-responses'] };
    r.publish({ harnesses: [{ id: 'dsh', available: true, hostModelRouting: runtimeRouting }] });
    r.registry.reconcile();
    expect(r.registry.list()[0]).toMatchObject({ hostModelRoutingDeclared: true, hostModelRouting: runtimeRouting });
    expect(r.registry.list()[0]?.hostModelRouting).not.toHaveProperty('providers');
    expect(r.registry.list()[0]).not.toHaveProperty('byokModelRelay');
    await expect(r.registry.spawn(key, { hostModelProxy: byokProxy })).rejects.toMatchObject({
      cause: { info: { hostStopReason: 'byok-model-relay-revoked' } },
    });
    expect(r.deps.spawn).toHaveBeenCalledOnce();
  });

  it('forwards workingDir only for local harness spawns and strips it on isolated workspaces', async () => {
    const r = setup([ghost()], {
      harnesses: [{ id: 'dsh', available: true, remoteWorkspace: true, guestWorkspace: true, hostToolsOnly: true }],
    });
    const key = 'dsh-plugin:dsh';

    await expect(r.registry.spawn(key, { workingDir: '/local/project' })).resolves.toBe(r.process);
    expect(r.deps.spawn).toHaveBeenLastCalledWith('dsh-plugin', 'dsh', { workingDir: '/local/project' });

    await expect(r.registry.spawn(key, { remoteWorkspace: true, workingDir: '/local/project' })).resolves.toBe(r.process);
    expect(r.deps.spawn).toHaveBeenLastCalledWith('dsh-plugin', 'dsh', { remoteWorkspace: true });

    await expect(
      r.registry.spawn(key, { remoteWorkspace: true, guestWorkspace: true, workingDir: '/local/project' }),
    ).resolves.toBe(r.process);
    expect(r.deps.spawn).toHaveBeenLastCalledWith('dsh-plugin', 'dsh', { remoteWorkspace: true, guestWorkspace: true });

    await expect(
      r.registry.spawn(key, { remoteWorkspace: true, hostToolsOnly: true, workingDir: '/local/project' }),
    ).resolves.toBe(r.process);
    expect(r.deps.spawn).toHaveBeenLastCalledWith('dsh-plugin', 'dsh', { remoteWorkspace: true, hostToolsOnly: true });
  });

  it('evicts cached and in-flight usage when accounts capability toggles within the same version', async () => {
    const installed = ghost({}, [{ ...harness, reportsUsage: true }]);
    let currentUsage = { updatedAt: 1000, windows: [{ label: 'PreviousTeam', remainingPercent: 11 }] };
    const readUsage = vi.fn(async () => currentUsage);
    const persisted = new Map<string, { value: typeof currentUsage; savedAt: number }>();
    const now = 1_000_000;
    const r = setup(
      [installed],
      { harnesses: [{ id: 'dsh', available: true, version: '1.0.0', reportsUsage: true }] },
      'en',
      {
        now: () => now,
        readUsage,
        usagePersistence: {
          read: async (cacheKey) => persisted.get(cacheKey) ?? null,
          write: async (cacheKey, value, isCurrent) => {
            if (isCurrent() && value) persisted.set(cacheKey, { value: value as typeof currentUsage, savedAt: now });
          },
        },
      },
    );
    const key = 'dsh-plugin:dsh';
    expect(await r.registry.readUsage(key)).toMatchObject(currentUsage);
    expect(readUsage).toHaveBeenCalledTimes(1);

    currentUsage = { updatedAt: 2000, windows: [{ label: 'Alice', remainingPercent: 95 }] };
    r.publish({ harnesses: [{ id: 'dsh', available: true, version: '1.0.0', reportsUsage: true }] });
    r.registry.reconcile();
    expect(await r.registry.readUsage(key)).toMatchObject({ windows: [{ label: 'PreviousTeam', remainingPercent: 11 }] });
    expect(readUsage).toHaveBeenCalledTimes(1);

    r.publish({
      harnesses: [{
        id: 'dsh',
        available: true,
        version: '1.0.0',
        reportsUsage: true,
        accounts: { methods: [{ id: 'oauth', label: 'Sign in', kind: 'browser' }] },
      }],
    });
    r.registry.reconcile();
    expect(await r.registry.readUsage(key)).toMatchObject(currentUsage);
    expect(readUsage).toHaveBeenCalledTimes(2);

    r.registry.invalidate();
    expect(await r.registry.readUsage(key)).toMatchObject(currentUsage);
    expect(readUsage).toHaveBeenCalledTimes(3);

    currentUsage = { updatedAt: 3000, windows: [{ label: 'Bob', remainingPercent: 42 }] };
    r.registry.invalidateUsage(key);
    expect(await r.registry.readUsage(key)).toMatchObject(currentUsage);
    expect(readUsage).toHaveBeenCalledTimes(4);
  });

  it('drops in-flight and cold accountDir persistence hydration when accounts toggle or version changes', async () => {
    const installed = ghost({}, [{ ...harness, reportsUsage: true }]);
    const accountRoot = path.resolve('/tmp', 'plugin-harnesses-p3-1-root');
    const dirA = path.join(accountRoot, 'acct-a');
    const key = 'dsh-plugin:dsh';
    const staleUsage = { updatedAt: 1000, windows: [{ label: 'Old', remainingPercent: 11 }] };
    let currentUsage = { updatedAt: 2000, windows: [{ label: 'Fresh', remainingPercent: 95 }] };
    const persisted = new Map<string, { value: typeof staleUsage; savedAt: number }>([
      [`${key}\0${path.resolve(dirA)}`, { value: staleUsage, savedAt: 1_000_000 }],
    ]);
    let releaseRead!: () => void;
    const readStarted = new Promise<void>((resolve) => { releaseRead = resolve; });
    const probe = Promise.withResolvers<void>();
    const readUsage = vi.fn(async () => currentUsage).mockImplementationOnce(async () => {
      releaseRead();
      await probe.promise;
      return staleUsage;
    });
    const readPersisted = vi.fn(async (cacheKey: string) => persisted.get(cacheKey) ?? null);
    const methods = [{ id: 'oauth', label: 'Sign in', kind: 'browser' as const }];
    const r = setup(
      [installed],
      { harnesses: [{ id: 'dsh', available: true, version: '1.0.0', reportsUsage: true, accounts: { methods } }] },
      'en',
      {
        now: () => 1_000_000,
        accountRoot: () => accountRoot,
        readUsage,
        usagePersistence: {
          read: readPersisted,
          write: async (cacheKey, value, isCurrent) => {
            if (isCurrent() && value) persisted.set(cacheKey, { value: value as typeof staleUsage, savedAt: 1_000_000 });
          },
        },
      },
    );
    r.registry.invalidate();
    const genBefore = r.registry.engineGeneration?.(key) ?? -1;
    expect(r.registry.list()).toHaveLength(1);
    const pending = r.registry.readUsage(key, dirA);
    await readStarted;
    r.publish({ harnesses: [{ id: 'dsh', available: true, version: '1.0.0', reportsUsage: true }] });
    r.registry.reconcile();
    r.publish({ harnesses: [{ id: 'dsh', available: true, version: '1.0.0', reportsUsage: true, accounts: { methods } }] });
    r.registry.reconcile();
    expect(r.registry.engineGeneration?.(key)).toBeGreaterThan(genBefore);
    probe.resolve();
    expect(await pending).toBeNull();
    expect(await r.registry.readUsage(key, dirA)).toMatchObject(currentUsage);
    expect(readUsage).toHaveBeenCalledTimes(2);

    currentUsage = { updatedAt: 3000, windows: [{ label: 'Upgraded', remainingPercent: 80 }] };
    persisted.set(`${key}\0${path.resolve(dirA)}`, { value: staleUsage, savedAt: 1_000_000 });
    r.publish({ harnesses: [{ id: 'dsh', available: true, version: '1.0.1', reportsUsage: true, accounts: { methods } }] });
    r.registry.reconcile();
    expect(await r.registry.readUsage(key, dirA)).toMatchObject(currentUsage);
    expect(readUsage).toHaveBeenCalledTimes(3);
    expect(readPersisted).not.toHaveBeenCalled();
  });

  it('bumps engineGeneration on initial version report and reportsUsage round-trip while staying stable on identical or models-only updates', () => {
    const installed = ghost({}, [{ ...harness, reportsUsage: true }]);
    const key = 'dsh-plugin:dsh';
    const methods = [{ id: 'oauth', label: 'Sign in', kind: 'browser' as const }];
    const r = setup(
      [installed],
      { harnesses: [{ id: 'dsh', available: true, reportsUsage: true, accounts: { methods } }] },
    );
    expect(r.registry.list()).toHaveLength(1);
    const g0 = r.registry.engineGeneration?.(key) ?? -1;

    r.publish({ harnesses: [{ id: 'dsh', available: true, reportsUsage: true, accounts: { methods }, models: [{ id: 'm1', name: 'M1' }] }] });
    r.registry.reconcile();
    expect(r.registry.engineGeneration?.(key)).toBe(g0);

    r.publish({ harnesses: [{ id: 'dsh', available: true, version: '2.0.0', reportsUsage: true, accounts: { methods } }] });
    r.registry.reconcile();
    const g1 = r.registry.engineGeneration?.(key) ?? -1;
    expect(g1).toBeGreaterThan(g0);

    r.publish({ harnesses: [{ id: 'dsh', available: true, version: '2.0.0', reportsUsage: false, accounts: { methods } }] });
    r.registry.reconcile();
    const g2 = r.registry.engineGeneration?.(key) ?? -1;
    expect(g2).toBeGreaterThan(g1);

    r.publish({ harnesses: [{ id: 'dsh', available: true, version: '2.0.0', reportsUsage: true, accounts: { methods } }] });
    r.registry.reconcile();
    expect(r.registry.engineGeneration?.(key)).toBeGreaterThan(g2);
  });
});

it('keeps an active task on the three-minute quota tier without bypassing sharing or failure backoff', async () => {
  const start = 1_000_000;
  let now = start;
  let failing = false;
  const probes: number[] = [];
  const { registry } = setup([ghost()], { harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] }, 'en', {
    now: () => now,
    readUsage: async () => {
      probes.push((now - start) / 60_000);
      return failing ? PLUGIN_USAGE_WORKER_FAILURE : { updatedAt: now, windows: [{ label: '5h', remainingPercent: 50 }] };
    },
  });
  const poll = async (from: number, to: number) => {
    for (let minute = from; minute <= to; minute++) {
      now = start + minute * 60_000;
      await Promise.all([1, 2].map(() => registry.readUsage('dsh-plugin:dsh', undefined, { treatAsActive: true })));
    }
  };
  await poll(0, 8);
  expect(probes).toEqual([0, 3, 6]);
  failing = true;
  await poll(9, 24);
  expect(probes).toEqual([0, 3, 6, 9, 14, 24]);
  failing = false;
  await poll(25, 44);
  expect(probes).toEqual([0, 3, 6, 9, 14, 24, 44]);
  now += 29 * 60_000;
  await registry.readUsage('dsh-plugin:dsh');
  expect(probes).toHaveLength(7);
});

it('serves stale plugin usage immediately via SWR with dedup, explicit force bypass, and owner isolation', async () => {
  const start = 1_770_000_000_000;
  let now = start;
  let owner = 'owner-1';
  let probeCount = 0;
  const deferred: Array<PromiseWithResolvers<unknown>> = [];
  const { registry } = setup(
    [ghost()],
    { harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] },
    'en',
    {
      ownerScopeKey: () => owner,
      now: () => now,
      readUsage: async () => {
        probeCount += 1;
        const gate = Promise.withResolvers<unknown>();
        deferred.push(gate);
        return gate.promise;
      },
    },
  );

  const cold = registry.readUsage('dsh-plugin:dsh', undefined, { staleWhileRevalidate: true });
  expect(probeCount).toBe(1);
  deferred[0]!.resolve({ updatedAt: now, windows: [{ label: '5h', remainingPercent: 80 }] });
  await expect(cold).resolves.toMatchObject({ windows: [{ label: '5h', remainingPercent: 80 }] });

  now += 60_000;
  await expect(registry.readUsage('dsh-plugin:dsh', undefined, { staleWhileRevalidate: true })).resolves.toMatchObject({
    windows: [{ label: '5h', remainingPercent: 80 }],
  });
  expect(probeCount).toBe(1);

  now += 35 * 60_000;
  const [swrA, swrB] = await Promise.all([
    registry.readUsage('dsh-plugin:dsh', undefined, { staleWhileRevalidate: true }),
    registry.readUsage('dsh-plugin:dsh', undefined, { staleWhileRevalidate: true }),
  ]);
  expect(swrA).toMatchObject({ windows: [{ label: '5h', remainingPercent: 80 }] });
  expect(swrB).toMatchObject({ windows: [{ label: '5h', remainingPercent: 80 }] });
  expect(probeCount).toBe(2);

  deferred[1]!.resolve({ updatedAt: now, windows: [{ label: '5h', remainingPercent: 60 }] });
  await Promise.resolve();
  await Promise.resolve();
  await expect(registry.readUsage('dsh-plugin:dsh', undefined, { staleWhileRevalidate: true })).resolves.toMatchObject({
    windows: [{ label: '5h', remainingPercent: 60 }],
  });
  expect(probeCount).toBe(2);

  now += 2 * 60_000;
  const forced = registry.readUsage('dsh-plugin:dsh', undefined, { force: true });
  expect(probeCount).toBe(3);
  deferred[2]!.resolve({ updatedAt: now, windows: [{ label: '5h', remainingPercent: 50 }] });
  await expect(forced).resolves.toMatchObject({ windows: [{ label: '5h', remainingPercent: 50 }] });

  owner = 'owner-2';
  const afterSwitch = registry.readUsage('dsh-plugin:dsh', undefined, { staleWhileRevalidate: true });
  expect(probeCount).toBe(4);
  deferred[3]!.resolve({ updatedAt: now, windows: [{ label: '5h', remainingPercent: 99 }] });
  await expect(afterSwitch).resolves.toMatchObject({ windows: [{ label: '5h', remainingPercent: 99 }] });
});

describe('plugin harness usage persistence invalidation', () => {
  it('clears persisted usage and cooldown on loginAccount and invalidateUsage without restoring stale account quota', async () => {
    let now = 1_800_000_000_000;
    const accountRoot = path.resolve('/tmp/plugin-accounts');
    const accountDir = path.join(accountRoot, 'acct-slot-1');
    const persisted = new Map<string, { value: { updatedAt: number; windows: Array<{ label: string; remainingPercent: number }> }; savedAt: number }>([
      [`dsh-plugin:dsh\0${accountDir}\0v:1.0.0\u001f`, { value: { updatedAt: now - 5_000, windows: [{ label: 'Legacy Persisted', remainingPercent: 12 }] }, savedAt: now - 5_000 }],
    ]);
    const usagePersistence = {
      read: vi.fn(async (cacheKey: string) => persisted.get(cacheKey) ?? null),
      write: vi.fn(async (cacheKey: string, value: any, isCurrent: () => boolean) => {
        if (!isCurrent()) return;
        if (value === null) persisted.delete(cacheKey);
        else persisted.set(cacheKey, { value, savedAt: now });
      }),
    };
    const oldUsage = { updatedAt: now, windows: [{ label: 'Old Account', remainingPercent: 10 }] };
    const newUsage = { updatedAt: now + 2_000, windows: [{ label: 'New Account', remainingPercent: 95 }] };
    const thirdUsage = { updatedAt: now + 3_000, windows: [{ label: 'Fresh Account', remainingPercent: 88 }] };
    let probeCount = 0;
    const readUsage = vi.fn(async () => {
      probeCount += 1;
      if (probeCount === 1) return oldUsage;
      if (probeCount === 2) return newUsage;
      return thirdUsage;
    });
    const callAccount = vi.fn(async () => ({ ok: true }));
    const r = setup(
      [ghost()],
      {
        harnesses: [{
          id: 'dsh',
          available: true,
          reportsUsage: true,
          accounts: { methods: [{ id: 'secret', label: 'Key', kind: 'secret' }] },
        }],
      },
      'en',
      {
        now: () => now,
        readUsage,
        callAccount,
        accountRoot: () => accountRoot,
        usagePersistence,
        ownerScopeKey: () => 'owner-a:1',
      },
    );

    expect(await r.registry.readUsage('dsh-plugin:dsh', accountDir)).toEqual(oldUsage);
    expect(readUsage).toHaveBeenCalledTimes(1);

    now += 1_000;
    const loginRes = await r.registry.loginAccount('dsh-plugin:dsh', accountDir, 'secret', 'tok-2');
    expect(loginRes).toEqual({ ok: true });
    expect(persisted.size).toBe(0);

    expect(await r.registry.readUsage('dsh-plugin:dsh', accountDir)).toEqual(newUsage);
    expect(readUsage).toHaveBeenCalledTimes(2);
    expect(persisted.size).toBe(0);

    now += 1_000;
    r.registry.invalidateUsage('dsh-plugin:dsh', accountDir);
    expect(await r.registry.readUsage('dsh-plugin:dsh', accountDir, { force: true })).toEqual(thirdUsage);
    expect(readUsage).toHaveBeenCalledTimes(3);
  });

  it('prevents stale in-flight probes from overwriting persistence across loginAccount and coalesces concurrent cold reads', async () => {
    const now = 1_800_000_000_000;
    const persisted = new Map<string, { value: any; savedAt: number }>();
    const usagePersistence = {
      read: vi.fn(async (cacheKey: string) => {
        await Promise.resolve();
        return persisted.get(cacheKey) ?? null;
      }),
      write: vi.fn(async (cacheKey: string, value: any, isCurrent: () => boolean) => {
        await Promise.resolve();
        if (!isCurrent()) return;
        if (value === null) persisted.delete(cacheKey);
        else persisted.set(cacheKey, { value, savedAt: now });
      }),
    };
    let resolveProbe!: (value: any) => void;
    const probeStarted = Promise.withResolvers<void>();
    let probeCalls = 0;
    const readUsage = vi.fn(async () => {
      probeCalls += 1;
      if (probeCalls === 1) {
        probeStarted.resolve();
        return new Promise((resolve) => {
          resolveProbe = resolve;
        });
      }
      return { updatedAt: now + 5_000, windows: [{ label: 'New', remainingPercent: 100 }] };
    });
    const r = setup(
      [ghost()],
      {
        harnesses: [{
          id: 'dsh',
          available: true,
          reportsUsage: true,
          accounts: { methods: [{ id: 'secret', label: 'Key', kind: 'secret' }] },
        }],
      },
      'en',
      {
        now: () => now,
        readUsage,
        callAccount: async (_ghostId: string, method: string) => (
          method === 'accountStatus'
            ? { state: 'signed-in', identity: { email: 'alice@example.com' } }
            : { ok: true }
        ),
        usagePersistence,
        ownerScopeKey: () => 'owner-a:1',
      },
    );

    const p1 = r.registry.readUsage('dsh-plugin:dsh');
    const p2 = r.registry.readUsage('dsh-plugin:dsh');
    await probeStarted.promise;
    await Promise.resolve();
    expect(readUsage).toHaveBeenCalledTimes(1);

    await r.registry.loginAccount('dsh-plugin:dsh', undefined, 'secret', 'new-tok');
    resolveProbe({ updatedAt: now, windows: [{ label: 'Stale', remainingPercent: 5 }] });
    expect(await p1).toBeNull();
    expect(await p2).toBeNull();
    await Promise.resolve();
    expect(persisted.size).toBe(0);

    const fresh = await r.registry.readUsage('dsh-plugin:dsh');
    expect(fresh?.windows?.[0]?.label).toBe('New');
    expect(readUsage).toHaveBeenCalledTimes(2);
  });

  it('clears persisted usage on plugin uninstall/upgrade and keeps snapshots version-scoped and owner-isolated', async () => {
    const now = 1_800_000_000_000;
    let ownerScope = 'owner-a:1';
    const persisted = new Map<string, { value: any; savedAt: number }>([
      ['dsh-plugin:dsh\0\0v:1.0.0\u001f1.0.0', { value: { updatedAt: now - 5_000, windows: [{ label: 'Persisted Default', remainingPercent: 70 }] }, savedAt: now - 5_000 }],
    ]);
    const usagePersistence = {
      read: vi.fn(async (cacheKey: string) => persisted.get(cacheKey) ?? null),
      write: vi.fn(async (cacheKey: string, value: any, isCurrent: () => boolean) => {
        if (!isCurrent()) return;
        if (value === null) persisted.delete(cacheKey);
        else persisted.set(cacheKey, { value, savedAt: now });
      }),
    };
    const readUsage = vi.fn(async () => ({ updatedAt: now, windows: [{ label: 'Live V2', remainingPercent: 90 }] }));
    const r = setup([ghost()], {}, 'en', {
      now: () => now,
      readUsage,
      usagePersistence,
      ownerScopeKey: () => ownerScope,
    });

    r.registry.reconcile();
    r.publish({
      harnesses: [{
        id: 'dsh',
        available: true,
        reportsUsage: true,
        version: '1.0.0',
      }],
    });
    r.registry.reconcile();
    expect(persisted.has('dsh-plugin:dsh\0\0v:1.0.0\u001f1.0.0')).toBe(true);
    expect(await r.registry.readUsage('dsh-plugin:dsh')).toMatchObject({ windows: [{ label: 'Persisted Default', remainingPercent: 70 }] });
    expect(readUsage).not.toHaveBeenCalled();

    ownerScope = 'owner-b:2';
    r.publish({});
    r.registry.reconcile();
    r.publish({
      harnesses: [{
        id: 'dsh',
        available: true,
        reportsUsage: true,
        version: '1.0.0',
      }],
    });
    r.registry.reconcile();
    expect(persisted.has('dsh-plugin:dsh\0\0v:1.0.0\u001f1.0.0')).toBe(true);

    ownerScope = 'owner-a:1';
    r.setGhosts([ghost()]);
    r.publish({
      harnesses: [{
        id: 'dsh',
        available: true,
        reportsUsage: true,
        version: '1.0.0',
      }],
    });
    r.registry.reconcile();
    expect(await r.registry.readUsage('dsh-plugin:dsh')).toMatchObject({ windows: [{ label: 'Persisted Default', remainingPercent: 70 }] });
    r.publish({
      harnesses: [{
        id: 'dsh',
        available: true,
        reportsUsage: true,
        version: '2.0.0',
      }],
    });
    r.registry.reconcile();
    expect(persisted.has('dsh-plugin:dsh\0\0v:1.0.0\u001f1.0.0')).toBe(false);
    expect(await r.registry.readUsage('dsh-plugin:dsh')).toMatchObject({ windows: [{ label: 'Live V2', remainingPercent: 90 }] });
    expect(readUsage).toHaveBeenCalledTimes(1);
    expect(persisted.get('dsh-plugin:dsh\0\0v:1.0.0\u001f2.0.0')?.value).toMatchObject({ windows: [{ label: 'Live V2', remainingPercent: 90 }] });

    const upgradedManifest = { ...ghost().manifest, version: '2.0.0' };
    r.setGhosts([ghost({ manifest: upgradedManifest })]);
    r.registry.reconcile();
    expect(persisted.has('dsh-plugin:dsh\0\0v:1.0.0\u001f2.0.0')).toBe(false);
    expect(await r.registry.readUsage('dsh-plugin:dsh')).toMatchObject({ windows: [{ label: 'Live V2', remainingPercent: 90 }] });
    expect(readUsage).toHaveBeenCalledTimes(2);
    expect(persisted.has('dsh-plugin:dsh\0\0v:2.0.0\u001f2.0.0')).toBe(true);

    r.publish({
      harnesses: [{
        id: 'dsh',
        available: true,
        reportsUsage: true,
        version: '2.0.0',
        accounts: { methods: [] },
      }],
    });
    r.registry.reconcile();
    expect(persisted.has('dsh-plugin:dsh\0\0v:2.0.0\u001f2.0.0')).toBe(false);
    expect(await r.registry.readUsage('dsh-plugin:dsh')).toMatchObject({ windows: [{ label: 'Live V2', remainingPercent: 90 }] });
    expect(readUsage).toHaveBeenCalledTimes(3);
  });

  it('deletes persisted snapshot on reportsUsage capability loss and keeps invalidated probes cancelled past 128 other key invalidations', async () => {
    const now = 1_800_000_000_000;
    const persisted = new Map<string, { value: any; savedAt: number }>([
      ['dsh-plugin:dsh\0\0v:1.0.0\u001f1.0.0', { value: { updatedAt: now - 5_000, windows: [{ label: 'Cold Stale', remainingPercent: 15 }] }, savedAt: now - 5_000 }],
    ]);
    const usagePersistence = {
      read: vi.fn(async (cacheKey: string) => persisted.get(cacheKey) ?? null),
      write: vi.fn(async (cacheKey: string, value: any, isCurrent: () => boolean) => {
        if (!isCurrent()) return;
        if (value === null) persisted.delete(cacheKey);
        else persisted.set(cacheKey, { value, savedAt: now });
      }),
    };
    let resolveSlowProbe!: (value: any) => void;
    const slowProbeStarted = Promise.withResolvers<void>();
    let calls = 0;
    const readUsage = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { updatedAt: now, windows: [{ label: 'After Capability Regain', remainingPercent: 85 }] };
      if (calls === 2) {
        slowProbeStarted.resolve();
        return new Promise((resolve) => {
          resolveSlowProbe = resolve;
        });
      }
      return { updatedAt: now + 5_000, windows: [{ label: 'Fresh After Churn', remainingPercent: 99 }] };
    });
    const r = setup(
      [ghost()],
      {
        harnesses: [{
          id: 'dsh',
          available: true,
          reportsUsage: true,
          version: '1.0.0',
        }],
      },
      'en',
      {
        now: () => now,
        readUsage,
        usagePersistence,
        ownerScopeKey: () => 'owner-a:1',
      },
    );

    r.registry.reconcile();
    r.publish({
      harnesses: [{
        id: 'dsh',
        available: true,
        reportsUsage: false,
        version: '1.0.0',
      }],
    });
    r.registry.reconcile();
    expect(persisted.size).toBe(0);
    r.publish({
      harnesses: [{
        id: 'dsh',
        available: true,
        reportsUsage: true,
        version: '1.0.0',
      }],
    });
    r.registry.reconcile();

    expect(await r.registry.readUsage('dsh-plugin:dsh')).toMatchObject({
      windows: [{ label: 'After Capability Regain', remainingPercent: 85 }],
    });
    expect(readUsage).toHaveBeenCalledTimes(1);

    r.registry.invalidateUsage('dsh-plugin:dsh');
    const slowRead = r.registry.readUsage('dsh-plugin:dsh');
    await slowProbeStarted.promise;
    r.registry.invalidateUsage('dsh-plugin:dsh');
    for (let i = 0; i < 140; i += 1) {
      r.registry.invalidateUsage(`other-plugin-${i}:h`);
    }
    resolveSlowProbe({ updatedAt: now, windows: [{ label: 'Stale After Churn', remainingPercent: 1 }] });
    expect(await slowRead).toBeNull();
    expect(persisted.has('dsh-plugin:dsh\0\0v:1.0.0\u001f1.0.0')).toBe(false);
    expect(await r.registry.readUsage('dsh-plugin:dsh')).toMatchObject({
      windows: [{ label: 'Fresh After Churn', remainingPercent: 99 }],
    });
  });

  it('forwards usagePersistence through configurePluginHarnessRegistry singleton wrapper and skips unverified persistence for account-bearing harnesses', async () => {
    const persisted = new Map<string, { value: any; savedAt: number }>();
    const usagePersistence = {
      read: vi.fn(async (cacheKey: string) => persisted.get(cacheKey) ?? null),
      write: vi.fn(async (cacheKey: string, value: any, isCurrent: () => boolean) => {
        if (!isCurrent()) return;
        if (value === null) persisted.delete(cacheKey);
        else persisted.set(cacheKey, { value, savedAt: 1_800_000_000_000 });
      }),
    };
    const sample = { updatedAt: 1_800_000_000_000, windows: [{ label: 'Singleton Static', remainingPercent: 80 }] };
    const bobSample = { updatedAt: 1_800_000_005_000, windows: [{ label: 'Singleton Account Live', remainingPercent: 45 }] };
    configurePluginHarnessRegistry({
      listGhosts: () => [ghost()],
      isAvailable: () => true,
      readAvailability: () => ({
        harnesses: [{
          id: 'dsh',
          available: true,
          reportsUsage: true,
        }],
      }),
      uiLocale: () => 'en',
      spawn: vi.fn(),
      readUsage: async () => sample,
      ownerScopeKey: () => 'owner-singleton:1',
      now: () => 1_800_000_000_000,
      usagePersistence,
    });
    expect(await readPluginHarnessUsage('dsh-plugin:dsh')).toEqual(sample);
    expect(persisted.get('dsh-plugin:dsh\0\0v:1.0.0\u001f')?.value).toEqual(sample);
    invalidatePluginHarnessUsage('dsh-plugin:dsh');
    expect(persisted.size).toBe(0);

    persisted.set('dsh-plugin:dsh\0\0v:1.0.0\u001f', { value: sample, savedAt: 1_800_000_000_000 });
    configurePluginHarnessRegistry({
      listGhosts: () => [ghost()],
      isAvailable: () => true,
      readAvailability: () => ({
        harnesses: [{
          id: 'dsh',
          available: true,
          reportsUsage: true,
          accounts: { methods: [{ id: 'secret', label: 'Key', kind: 'secret' }] },
        }],
      }),
      uiLocale: () => 'en',
      spawn: vi.fn(),
      readUsage: async () => bobSample,
      callAccount: async () => ({ ok: true }),
      ownerScopeKey: () => 'owner-singleton:2',
      now: () => 1_800_000_005_000,
      usagePersistence,
    });
    expect(await readPluginHarnessUsage('dsh-plugin:dsh')).toEqual(bobSample);
    expect(persisted.get('dsh-plugin:dsh\0\0v:1.0.0\u001f')?.value).toEqual(sample);
    await loginPluginHarnessAccount('dsh-plugin:dsh', undefined, 'secret', 'tok');
    expect(persisted.size).toBe(0);
  });

  it('retains hydration skip guard after failed persistence delete even past 128 unrelated invalidations', async () => {
    const now = 1_800_000_000_000;
    const persistKey = 'dsh-plugin:dsh\0\0v:1.0.0\u001f1.0.0';
    const persisted = new Map<string, { value: any; savedAt: number }>([
      [persistKey, { value: { updatedAt: now - 5_000, windows: [{ label: 'Undeleted Stale', remainingPercent: 10 }] }, savedAt: now - 5_000 }],
    ]);
    const usagePersistence = {
      read: vi.fn(async (cacheKey: string) => persisted.get(cacheKey) ?? null),
      write: vi.fn(async (cacheKey: string, value: any, isCurrent: () => boolean) => {
        if (!isCurrent()) return false;
        if (value === null && cacheKey === persistKey) return false;
        if (value === null) persisted.delete(cacheKey);
        else persisted.set(cacheKey, { value, savedAt: now });
        return true;
      }),
    };
    const readUsage = vi.fn(async () => ({ updatedAt: now, windows: [{ label: 'Fresh After Failed Clear', remainingPercent: 95 }] }));
    const r = setup(
      [ghost()],
      {
        harnesses: [{
          id: 'dsh',
          available: true,
          reportsUsage: true,
          version: '1.0.0',
        }],
      },
      'en',
      {
        now: () => now,
        readUsage,
        usagePersistence,
        ownerScopeKey: () => 'owner-a:1',
      },
    );

    r.registry.reconcile();
    r.registry.invalidateUsage('dsh-plugin:dsh');
    await Promise.resolve();
    await Promise.resolve();
    expect(persisted.has(persistKey)).toBe(true);

    for (let i = 0; i < 150; i += 1) {
      r.registry.invalidateUsage(`other-plugin-${i}:h`);
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(await r.registry.readUsage('dsh-plugin:dsh')).toMatchObject({
      windows: [{ label: 'Fresh After Failed Clear', remainingPercent: 95 }],
    });
    expect(readUsage).toHaveBeenCalledTimes(1);
  });
});
