import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { validateGhostManifest, type InstalledGhost } from '../../../shared/ghost.js';
import type { NodeWorkerProcess } from '../nodeRuntimeBroker.js';
import {
  configurePluginHarnessRegistry,
  createPluginHarnessRegistry,
  PLUGIN_HARNESS_REFRESH_COOLDOWN_MS,
  PLUGIN_USAGE_WORKER_FAILURE,
  requestPluginHarnessRefresh,
  resetPluginHarnessRefreshForTests,
  type PluginHarnessRegistryDeps,
} from '../pluginHarnesses.js';

/*
 * 测试价值
 * - 生产入口与可观察结果：createPluginHarnessRegistry（生产单例同一实现）的 list / onChange / spawn——
 *   第 3 步模型选择器与 ACP 引擎看到哪些引擎、什么名字和状态，以及能否启动。
 * - Bug／规则依据：docs/plans/acp-plugin-bridge.md「主进程注册表」（只列已启用 + 已批准 + 已声明 +
 *   协议已支持；名称按界面语言；未发布 = unknown；不在列表或不可用即拒绝启动）；
 *   plugin-security-and-authoring.md §5（旧 receipt 缺批准事实不得生效）。
 * - 现有覆盖缺口：新模块。
 * - 最小失败输入：receipt 没有 approvedHarnesses 的已启用插件；已发布 available:false 的引擎。
 * - tier：unit（内存依赖）。实测耗时：< 1s。
 */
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
  // Account data belongs only to the approved engine. A worker can return extra private fields,
  // or outlive revocation while its provider request is in flight. Exercise the production read.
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
    expect(read).toHaveBeenCalledExactlyOnceWith('dsh-plugin', 'dsh');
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

  // Host-level adaptive usage caching: aligns plugin CLI/API workers with built-in subscriptions
  // (30m idle / 3m active / 3m reset recheck), in-flight dedup, failure backoff, owner isolation,
  // and immediate revocation eviction.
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

    // Concurrent calls share one in-flight worker request.
    let release!: (value: ReturnType<typeof usage>) => void;
    const initial = usage(80);
    read.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const [p1, p2] = [registry.readUsage(key), registry.readUsage(key)];
    release(initial);
    expect(await Promise.all([p1, p2])).toEqual([initial, initial]);
    expect(read).toHaveBeenCalledTimes(1);

    // Idle reads within 30m (before resetAt) reuse cached snapshot.
    now += 10 * 60_000;
    expect(await registry.readUsage(key)).toEqual(initial);
    expect(read).toHaveBeenCalledTimes(1);

    // Crossing resetAt (+15m, age >= 3m) rechecks once even while idle.
    now += 5 * 60_000;
    const afterReset = usage(100);
    read.mockResolvedValueOnce(afterReset);
    expect(await registry.readUsage(key)).toEqual(afterReset);
    expect(read).toHaveBeenCalledTimes(2);

    // After crossing reset, idle reads stay cached for 30m.
    now += 29 * 60_000;
    expect(await registry.readUsage(key)).toEqual(afterReset);
    expect(read).toHaveBeenCalledTimes(2);

    // Real task activity switches to the 3m active tier (already >= 3m since last refresh).
    registry.recordActivity(key);
    const afterActivity1 = usage(70);
    read.mockResolvedValueOnce(afterActivity1);
    expect(await registry.readUsage(key)).toEqual(afterActivity1);
    expect(read).toHaveBeenCalledTimes(3);

    // Further activity within 3m stays throttled until 3m elapses.
    now += 2 * 60_000;
    registry.recordActivity(key);
    expect(await registry.readUsage(key)).toEqual(afterActivity1);
    expect(read).toHaveBeenCalledTimes(3);
    now += 60_000;
    const afterActivity2 = usage(60);
    read.mockResolvedValueOnce(afterActivity2);
    expect(await registry.readUsage(key)).toEqual(afterActivity2);
    expect(read).toHaveBeenCalledTimes(4);

    // Manual force respects the 15s cooldown, then bypasses adaptive TTL.
    now += 10_000;
    expect(await registry.readUsage(key, undefined, { force: true })).toEqual(afterActivity2);
    expect(read).toHaveBeenCalledTimes(4);
    now += 5_000;
    const afterForce = usage(55);
    read.mockResolvedValueOnce(afterForce);
    expect(await registry.readUsage(key, undefined, { force: true })).toEqual(afterForce);
    expect(read).toHaveBeenCalledTimes(5);

    // Login invalidates cached usage immediately.
    await registry.loginAccount(key, undefined, 'api-key', 'sk-new');
    const afterLogin = usage(95);
    read.mockResolvedValueOnce(afterLogin);
    expect(await registry.readUsage(key)).toEqual(afterLogin);
    expect(read).toHaveBeenCalledTimes(6);

    // Owner switch isolates and clears cache.
    ownerScope = 'owner-b:2';
    const afterOwner = usage(42);
    read.mockResolvedValueOnce(afterOwner);
    expect(await registry.readUsage(key)).toEqual(afterOwner);
    expect(read).toHaveBeenCalledTimes(7);

    // Revocation immediately stops returning cached account data.
    setGhosts([ghost({ approvedHarnesses: [] })]);
    expect(await registry.readUsage(key)).toBeNull();
    publish({ harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] });
    setGhosts([ghost()]);
    // Re-enabling starts fresh (cache was evicted on revocation).
    const afterReenable = usage(88);
    read.mockResolvedValueOnce(afterReenable);
    expect(await registry.readUsage(key)).toEqual(afterReenable);
    expect(read).toHaveBeenCalledTimes(8);
  });

  // Google can allow quota reads immediately after browser verification, inside the manual 15s
  // cooldown. Invalidating this one account must let the next read reach the plugin right away.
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
    // Advance past 30m idle TTL -> worker failure keeps last good snapshot locally and backs off 5m.
    now += 30 * 60_000;
    expect(await registry.readUsage(key)).toEqual(good);
    expect(read).toHaveBeenCalledTimes(2);

    // Inside 5m backoff: remote caller still learns worker failed without hitting worker again.
    now += 4 * 60_000;
    await expect(registry.readUsage(key, undefined, { reportWorkerFailure: true }))
      .rejects.toThrow('Plugin usage worker unavailable');
    expect(await registry.readUsage(key)).toEqual(good);
    expect(read).toHaveBeenCalledTimes(2);

    // At +5m: retries once, fails -> doubles backoff to 10m.
    now += 60_000;
    expect(await registry.readUsage(key)).toEqual(good);
    expect(read).toHaveBeenCalledTimes(3);
    now += 9 * 60_000;
    expect(await registry.readUsage(key)).toEqual(good);
    expect(read).toHaveBeenCalledTimes(3);

    // At +10m: succeeds and clears backoff.
    now += 60_000;
    expect(await registry.readUsage(key)).toMatchObject({ balances: [{ amount: '11.00' }] });
    expect(read).toHaveBeenCalledTimes(4);

    // Manual force failure 1m after a fresh success still retries as soon as 5m backoff expires
    // (does not wait out the remaining 30m idle TTL from the earlier success).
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

  // 2026-12-02 user report (unit): an idle Antigravity account hit a transient 0-byte `agy /usage`
  // probe failure; the worker answered `null`, which wiped the cached quota and slept for the full
  // idle TTL. Minimal input: a valid snapshot followed by `null` after idle TTL, plus an initial
  // `null`. Observable: last snapshot is preserved locally, retried after 5m backoff (not 30m idle),
  // and remote callers do not mistake `null` for a worker crash.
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

    // Initial null backs off 5m instead of sleeping for the 30m idle TTL.
    expect(await registry.readUsage(key, undefined, { reportWorkerFailure: true })).toBeNull();
    now += 4 * 60_000;
    expect(await registry.readUsage(key, undefined, { reportWorkerFailure: true })).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    now += 60_000;
    expect(await registry.readUsage(key)).toEqual(good);
    expect(read).toHaveBeenCalledTimes(2);

    // After idle TTL, a transient null keeps the previous snapshot and retries after 5m backoff.
    now += 30 * 60_000;
    const onProbeResult = vi.fn();
    const options = { reportWorkerFailure: true, onProbeResult };
    const probes = await Promise.all([registry.readUsage(key, undefined, options), registry.readUsage(key, undefined, options)]);
    expect(probes).toEqual([good, good]);
    expect(onProbeResult.mock.calls).toEqual([[null], [null]]);
    expect(read).toHaveBeenCalledTimes(3);
    now += 4 * 60_000;
    expect(await registry.readUsage(key, undefined, options)).toEqual(good);
    expect(onProbeResult).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(3);
    now += 60_000;
    expect(await registry.readUsage(key, undefined, options)).toEqual(recovered);
    expect(onProbeResult).toHaveBeenLastCalledWith(recovered);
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
    await registry.loginAccount(key, undefined, 'api-key', 'sk-new-account');

    // Post-login read must start a fresh worker call instead of joining the pre-login flight.
    expect(await registry.readUsage(key)).toEqual(newUsage);
    expect(read).toHaveBeenCalledTimes(2);

    // Late pre-login probe settling afterward must not overwrite the new cache or return stale quota.
    releaseOld(oldUsage);
    expect(await preLoginRead).toBeNull();
    expect(await registry.readUsage(key)).toEqual(newUsage);
    expect(read).toHaveBeenCalledTimes(2);
  });

  // 引擎账号(subscription-account-pools.md 插件引擎的账号)：账号目录只给声明了登录方式的引擎，且只能是 Cindy
  // 为这个引擎建的目录；Key 只交给要求 Key 的方式。最小失败输入：没声明账号的引擎带账号目录启动；目录在根之外。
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
    // Only display fields of the status leave the worker.
    expect(await r.registry.readAccountStatus('dsh-plugin:dsh', account)).toEqual({ state: 'signed-in', identity: { email: 'a@example.com' } });
    expect(await r.registry.loginAccount('dsh-plugin:dsh', account, 'api-key')).toEqual({ ok: false, error: 'invalid-secret' });
    expect(await r.registry.loginAccount('dsh-plugin:dsh', account, 'api-key', 'sk-1')).toEqual({ ok: true });
    expect(call).toHaveBeenLastCalledWith('dsh-plugin', 'accountLogin',
      { harnessId: 'dsh', accountDir: account, methodId: 'api-key', secret: 'sk-1' }, expect.objectContaining({ maxTotalMs: expect.any(Number) }));
  });

  // 2026-11-29: an account the provider wants verified in a browser carries the page to open. Only an
  // https page without credentials on a signed-in account leaves the worker; older plugins send none.
  // Minimal failing input: a signed-in status with `verification.url`.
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

  // 2026-11-18 用户要求：引擎图标由插件定义；模型列表由插件提供，获取与展示同普通供应商。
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
    // Within the cooldown only the plugin whose page was offline is asked again.
    requestPluginHarnessRefresh(1_000 + PLUGIN_HARNESS_REFRESH_COOLDOWN_MS - 1);
    expect(requestRefresh.mock.calls.slice(2).map(([id]) => id)).toEqual(['offline-plugin']);
    requestPluginHarnessRefresh(1_000 + PLUGIN_HARNESS_REFRESH_COOLDOWN_MS);
    expect(requestRefresh.mock.calls.slice(3).map(([id]) => id).sort()).toEqual(['dsh-plugin', 'offline-plugin']);
    // Targeting a single shared plugin never wakes or burns cooldowns on unshared plugins.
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
    // Revocation takes effect at spawn time even before the next roster reconcile.
    r.setGhosts([ghost({ enabled: false })]);
    await expect(r.registry.spawn('dsh-plugin:dsh')).rejects.toThrow('not available');
    r.setGhosts([ghost()]);
    r.publish({ harnesses: [{ id: 'dsh', available: false, message: 'Install DSH first' }] });
    await expect(r.registry.spawn('dsh-plugin:dsh')).rejects.toThrow('Install DSH first');
    expect(r.deps.spawn).toHaveBeenCalledTimes(1);
  });

  // 任务的文件在另一台电脑时，引擎自带的文件与命令工具只会作用在本机。只有插件声明自己能把这些交给 Cindy
  // (remoteWorkspace)才允许这样启动；没声明就启动，Agent 会在错误的电脑上读写(docs/plans/acp-plugin-bridge.md 第三期)。
  // 最小失败输入：未发布 remoteWorkspace 的引擎以远程工作区方式启动。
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
    // Cross-account shared tasks additionally require guestWorkspace: true from the plugin.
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
    // An unavailable engine cannot keep the mode: it is not startable either way.
    r.publish({ harnesses: [{ id: 'dsh', available: false, remoteWorkspace: true, guestWorkspace: true, hostToolsOnly: true }] });
    r.registry.reconcile();
    expect(r.registry.list()[0]).not.toHaveProperty('remoteWorkspace');
    expect(r.registry.list()[0]).not.toHaveProperty('guestWorkspace');
    expect(r.registry.list()[0]).not.toHaveProperty('hostToolsOnly');
  });

  // 回归：启动或切号边界期首次 list() 缓存空列表后，owner scope 稳定变化时 list() 必须自动重算并通知
  // onChange（避免 installPluginEnginesCore 错过首次对账导致 ACP 恢复报 Agent 'acp' is not registered）。
  // 最小失败输入：ownerScopeKey 从边界态切到正式账号后，未手动 reconcile() 直接调 list()。
  it('reconciles stale empty cache on list() once ownerScopeKey changes after startup boundary', () => {
    let ownerScope = 'boundary:0';
    const r = setup([], {}, 'en', { ownerScopeKey: () => ownerScope });
    const scan = vi.spyOn(r.deps, 'listGhosts');
    const listener = vi.fn();
    r.registry.onChange(listener);

    // 边界期内首次读取缓存了空列表，且不触发变化通知。
    expect(r.registry.list()).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledTimes(1);

    // 边界结束后插件清单就绪且 ownerScope 切换，下一次 list() 自动重算并通知监听者。
    ownerScope = 'owner:1';
    r.setGhosts([ghost()]);
    const engines = r.registry.list();
    expect(engines).toMatchObject([{ key: 'dsh-plugin:dsh' }]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith([expect.objectContaining({ key: 'dsh-plugin:dsh' })]);
    expect(scan).toHaveBeenCalledTimes(2);

    // 同一 ownerScope 下再次 list() 复用缓存，不重复通知。
    expect(r.registry.list()).toMatchObject([{ key: 'dsh-plugin:dsh' }]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  // 宿主模型路由（protocol-compatibility/plugin-harnesses.md）：仅在插件显式声明对应协议时才允许注入
  // hostModelProxy，且不可用引擎不保留 hostModelRouting。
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

  // 静态清单声明 hostModelRouting（如 Grok Harness）：CLI 未安装（available: false）时不能开放运行时
  // hostModelRouting 代理，但必须保留 hostModelRoutingDeclared 以便设置页始终将其视为纯 Harness。tier: unit。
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

  // Unit: use the manifest parser and registry spawn to check the effective
  // routing after a plugin omits or explicitly overrides its static declaration.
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
});
