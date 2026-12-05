import { hostSessionIdFor } from '../../remote-agent/host/sessionIdentity.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AcpAccountError,
  AgentStartupStoppedError,
  NATIVE_SUBSCRIPTION_ACCOUNT,
  type AgentEvent,
  type AgentSessionHandle,
  type BaseAgent,
  type StartSessionOptions,
} from '@cindy/maker-core';

/*
 * 测试价值
 * - 生产入口与可观察结果：插件引擎账号池的公开入口——acquirePluginEngineAccount(新任务选哪个账号、
 *   绑定任务留在原账号、满载报错)、withPluginEngineAccounts(启动失败换下一个账号、把账号目录交给引擎)、
 *   preparePluginEngineAccountForSend / canSwitchPluginEngineTaskAccount / readPluginEngineSessionAccount
 *   (本机与同账号远程 Agent 发送前换号及撞额度立即换号)、runPluginEngineAccountCommand(添加账号与失败回滚)。
 * - Bug／规则依据：docs/product-rules/subscription-account-pools.md「插件引擎的账号」(与内置账号池同一套分配、
 *   并发上限、暂停、任务固定账号、启动失败、发送前换号及同账号远程 Agent 换号)；plugin-harnesses.md「引擎账号」。
 * - 现有覆盖缺口：新模块；内置账号池的测试只覆盖 Claude / Codex，原测试未覆盖仅有 native 绑定／旧默认登录时的
 *   canSwitchPluginEngineTaskAccount 以及同账号远程 Agent 的换号探测与边界拒绝。
 * - 最小失败输入：两个已登录账号的引擎连开两个任务；第一个账号启动时报额度用完；绑定账号额度用完后再发送；
 *   仅绑定 native 会话或旧默认登录的冷却账号查 canSwitchPluginEngineTaskAccount；控制端无本地池时远程 Agent 任务
 *   撞额度／暂停／移出／关闭远程调用／分享访客／旧端拒绝；
 *   空闲一分钟后绑定账号已退出登录再发送；重新登录只回「已登录」不回身份；插件登录失败的添加；
 *   各账号只列出自己的真实模型时用引擎默认模型（`default`）开任务；还没保存过账号设置时重启后重新登录原有登录；已登出时读过一次额度后重新登录；
 *   同一登录加了两次并暂停其中排前的那个；原有登录重新登录成别的账号后再点重新登录（命令行只回「已登录」）；
 *   状态预读仍未结束时取消重新登录。
 * - tier：unit(内存设置文件、内存冷却、假的插件 worker；只有账号目录在 mkdtemp 临时目录里创建)。
 *   实测耗时：< 2s。
 */
const h = vi.hoisted(() => ({
  root: '',
  files: new Map<string, unknown>(),
  cooling: {} as Record<string, Record<string, unknown>>,
  status: new Map<string, { state: 'signed-in' | 'signed-out'; plan?: string; identity?: { email?: string }; fingerprint?: string; models?: string[]; verification?: { url: string } }>(),
  usage: new Map<string, GhostHarnessUsage | null>(),
  usageFallback: new Map<string, GhostHarnessUsage>(),
  login: vi.fn(),
  invalidateUsage: vi.fn(),
  clearCooling: vi.fn(async () => undefined),
  harnesses: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner-a:1',
  isAppSessionBoundaryPending: () => false,
  getActiveAppSession: () => ({ dataOwnerId: 'owner-a' }),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, ...parts),
}));
vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => 'owner-a',
  ownerScopedPath: (...parts: string[]) => path.join(h.root, ...parts),
}));
vi.mock('../../maker-host/logger-adapter.js', () => {
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
  return { desktopMakerLogger: logger };
});
vi.mock('../../maker-host/override-settings-file.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../maker-host/override-settings-file.js')>(),
  createOverrideSettingsFile: <T,>(options: { filePath: () => string; defaults: T; normalize: (raw: unknown) => T }) => {
    const read = (): T => options.normalize(h.files.get(options.filePath()) ?? structuredClone(options.defaults));
    return {
      read,
      invalidateIfChanged() {},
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
  clearPluginEngineAccountCooling: h.clearCooling,
}));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({
  getPluginHarnessRegistry: () => ({ list: () => h.harnesses }),
  readPluginHarnessAccountStatus: vi.fn(async (_key: string, dir?: string) => h.status.get(dir ? path.basename(dir) : 'default') ?? null),
  readPluginHarnessUsage: async (_key: string, dir?: string, options?: { onProbeResult?(usage: GhostHarnessUsage | null): void }) => {
    const id = dir ? path.basename(dir) : 'default';
    const usage = h.usage.get(id);
    const fallback = h.usageFallback.get(id);
    if (usage !== undefined || !fallback) options?.onProbeResult?.(usage ?? null);
    return usage ?? fallback ?? null;
  },
  invalidatePluginHarnessUsage: h.invalidateUsage,
  loginPluginHarnessAccount: h.login,
  cancelPluginHarnessAccountLogin: async () => undefined,
}));

const {
  acquirePluginEngineAccount,
  canSwitchHostedPluginEngineAccount,
  checkLocalPluginEngineCandidateAvailable,
  listPluginEnginePoolSources,
  probeLocalPluginEngineCandidateAvailable,
  readLocalPluginAccountQuotaModels,
  readPluginEnginePoolAccountUsages,
  readPluginEnginePoolView,
  readPluginEngineTaskUsage,
  readPluginEngineSessionAccount,
  runPluginEngineAccountCommand,
  resetPluginEngineAccountsRuntimeForTests,
  onPluginEngineAccountsChanged,
  onLocalPluginAccountQuotaModelsChanged,
  warmPluginEnginePoolAccounts,
} = await import('../runtime.js');
const pluginHarnesses = await import('../../cindy-brain/pluginHarnesses.js');
const { parseSubscriptionAccountCommand } = await import('../../subscription-accounts/commands.js');
const { withPluginEngineAccounts } = await import('../agent.js');
const { canSwitchPluginEngineTaskAccount, preparePluginEngineAccountForSend } = await import('../failover.js');
const { bindModelGroupSession, unbindModelGroupSession } = await import('../../model-groups/sessionBindings.js');
const { modelGroupCandidateKey } = await import('../../../shared/modelGroups.js');
const { updatePluginEnginePool, readPluginEngineBinding, readPluginEnginePool, writePluginEngineBindings } = await import('../store.js');

const ENGINE = 'dsh-plugin:dsh';
const PROVIDER = `acp-plugin:${ENGINE}`;
// Account ids carry the Cindy account's prefix, as newly added ones do.
const OWNER_PREFIX = createHash('sha256').update('owner-a').digest('hex').slice(0, 12);
const A = `cindy-${OWNER_PREFIX}-00000000-0000-4000-8000-00000000000a`;
const B = `cindy-${OWNER_PREFIX}-00000000-0000-4000-8000-00000000000b`;

afterAll(() => {
  if (h.root) rmSync(h.root, { recursive: true, force: true });
});

beforeEach(async () => {
  if (!h.root) h.root = mkdtempSync(path.join(tmpdir(), 'plugin-engine-accounts-'));
  h.files.clear();
  h.cooling = {};
  h.status.clear();
  h.usage.clear();
  h.usageFallback.clear();
  h.login.mockReset();
  h.invalidateUsage.mockReset();
  h.clearCooling.mockReset();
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
  // #15734 (unit): a failed settings retry lost the second account's badge despite retaining its email.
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
    // The settings row may still have the previous spelling while the identity write settles.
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
  // #13766: within the five-second failure TTL, only the row explicitly retried may recover.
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

  // #13766: hold the first probe open so overlapping reads complete in a controlled order.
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

  // #13766 (unit): an immediate retry of an identity-only engine must see recovery inside the failure TTL.
  it('rechecks the original account on explicit retry while passive reads reuse the failure', async () => {
    h.harnesses[0]!.accounts = { methods: [] };
    h.status.delete('default');
    const read = { action: 'read', providerId: PROVIDER } as const;
    expect((await runPluginEngineAccountCommand(read)).accounts[0]?.status).toBe('unavailable');
    h.status.set('default', { state: 'signed-in' });
    expect((await runPluginEngineAccountCommand(read)).accounts[0]?.status).toBe('unavailable');
    expect((await runPluginEngineAccountCommand({ ...read, retryStatus: 'default' })).accounts[0]?.status).toBe('ready');
  });

  // Unit #13748: the same original id can name a host task and a borrowed-engine task.
  // The paused original login, both bindings and the unassigned fallback have observable quotas.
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

  // 2026-11-29: after a re-login the quota stayed empty for about a minute, because the read made
  // while the account was signed out stayed cached. Minimal input: a signed-out account read once
  // (no quota), then signed in again while the plugin now reports its quota.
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

    // Both accounts at a limit of one: a new task is refused instead of overloading one of them.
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
      for await (const _ of handle.events()) { /* execute the lease's receipt projection */ }
    };
    const publish = (usageModel: string) => emit({
      type: 'done', data: { type: 'acp/prompt_end', usageModel, usage: { outputTokens: 12 } },
    });
    return { handle, models, emit, publish, reportModel };
  }

  // Unit #14837: the actual executor's current model and receipt may only label its own login.
  it('keeps running and recent quota models on the executing account, not on another login', async () => {
    // The engine fell back to Claude because the saved Gemini selection could not be restored.
    const { handle, models, emit, publish } = await startQuotaHandle();
    expect(models(A)).toEqual([]);
    // Subscribe after preflight/lease acquisition, like an overview that already painted.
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

    // A compaction can report paid usage without changing the foreground lease load.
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

  // Unit #14837: ACP config changes may carry no status event; check what the overview reads
  // after explicit and engine-initiated switches, and that an idle handle cannot revive its lease.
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

  // Unit #14837: unlike an empty receipt, positive usage with any unknown model must supersede
  // an older account receipt. Cover both ordinary completion and background compaction.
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

  // Unit #14837: a failed probe is not a sign-out. A running Claude lease and the latest
  // attributable receipt survive recovery of the same login, but never cross a confirmed break.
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

  // Unit #14837: another turn's verification error is not a confirmed sign-out.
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
    // The flattened routing catalog retains both accounts, but its per-model
    // eligibility already agrees with startup before usage has been refreshed.
    expect(listPluginEnginePoolSources(PROVIDER)).toEqual(expect.arrayContaining([expect.objectContaining({ id: A, usable: true })]));
    expect(listPluginEnginePoolSources(PROVIDER, 'default')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: A, usable: false }),
      expect.objectContaining({ id: B, usable: true }),
    ]));
    // The cooled account is skipped for the next new task while another account can take it.
    const next = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t2']);
    expect(next!.accountId).toBe(B);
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
    // The old conversation keeps its own account; only the task moved.
    expect(readPluginEngineBinding(ENGINE, 'native:native-1')?.accountId).toBe(from);
    expect(rebuild).toHaveBeenCalledOnce();

    // Pausing the new account with the other one still cooling: nothing can take the task.
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => account.id === moved ? { ...account, paused: true } : account),
    }));
    await expect(preparePluginEngineAccountForSend('t1', deps)).rejects.toThrow('No subscription account is available');
  });

  // model-groups.md §3.5, unit: the real route binding, pre-send step and ACP start must agree.
  // The normal pool can see B even though this route picked only A. Neither quota nor pause lets it use B.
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

    // An explicit route switch may start B, but cannot resume A's native history on B.
    expect(choose(B)).toBe(true);
    await expect(agent.startSession({ ...options, resumeSessionId: 'native-a' })).rejects.toThrow('The task subscription account changed');
    const handle = await agent.startSession(options);
    expect(path.basename(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir)).toBe(B);
    expect(readPluginEngineBinding(ENGINE, 'native:native-a')?.accountId).toBe(A);
    expect(handle.id).toBe('native-b');
    expect(unbindModelGroupSession(sid)).toBe(true);
  });

  // An idle task's sign-in can lapse after its account was last read (review of #12242). Minimal
  // input: a task bound to a signed-in account that the plugin reports signed out a minute later.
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
      // Within the cache period the plugin is not asked again: the task stays.
      expect(await preparePluginEngineAccountForSend('t1', deps)).toBe(false);
      expect(readPluginEngineBinding(ENGINE, 'task:t1')?.accountId).toBe(from);
      vi.setSystemTime(Date.now() + 61_000);
      expect(await preparePluginEngineAccountForSend('t1', deps)).toBe(true);
      expect(readPluginEngineBinding(ENGINE, 'task:t1')?.accountId).not.toBe(from);
    } finally {
      vi.useRealTimers();
    }
  });

  // A re-login must come back as the same account (review of #12242). Minimal input: the plugin
  // answers a re-login of a@example.com with "signed in" and no identity.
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
      .rejects.toThrow('account_mismatch');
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

    // #13706: a failed worker reply can include private data. Only the fixed reason may escape.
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

  // 2026-12-04 (unit): adding the first account to a plugin engine whose CLI default login was never
  // signed in persisted the synthetic `default` placeholder alongside the new account, so the
  // settings page suddenly showed an extra "Account 1 · Sign in required" row above it.
  // Minimal failing input: no saved pool and `default` confirmed `signed-out`, then `action: 'add'`.
  it('hides the unused signed-out default placeholder when adding the first account, while showing real or uncertain defaults', async () => {
    h.files.clear();
    h.status.clear();
    h.status.set('default', { state: 'signed-out' });
    // Mirror the settings page reading the empty slot before the user clicks Add account.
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
    expect(start.mock.calls[0]?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]).toMatchObject({
      id: 'plugin-engine:default', defaultProfile: true,
    });

    h.status.set('default', { state: 'signed-out' });
    const after = await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(after.accounts.map(account => account.id)).toEqual(['default', addedAccountId]);
  });

  // 2026-11-29 (unit): a Google account added to Antigravity signed in fine, but Google refused its
  // quota until the account was verified in a browser; the row showed no quota and no reason, and
  // tasks still went to it. Minimal input: the plugin learns "verify first" only from the quota read
  // that follows the sign-in. Observable: the added account's row, task assignment, and recovery.
  it('shows the verification step of an account added before the provider allows it, and recovers once verified', async () => {
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    const page = 'https://accounts.google.com/v3/signin/continue?plt=example';
    let added = '';
    let verified = false;
    const readQuota = h.usage.get.bind(h.usage);
    vi.spyOn(h.usage, 'get').mockImplementation((id: string) => {
      if (id !== added) return readQuota(id);
      // The plugin finds out from this read; its next status answer carries the page.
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

    // No task goes to it while it waits for verification.
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => account.id === added ? account : { ...account, paused: true }),
    }));
    await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1'])).rejects.toThrow();

    // Verified in the browser: coming back rechecks the account and its quota appears without waiting.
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

  // Review of #12242: before any account setting is saved, the original login's identity was not
  // kept, so after a restart its re-login accepted anyone. Minimal input: no saved pool, the original
  // login read once as me@example.com, Cindy restarted, then re-signed in as other@example.com.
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

  // 2026-11-29: after a re-login ended as someone else, every further 「重新登录」 failed the same way at
  // once (the CLI answered "already signed in" and opened no browser) and the row named the wrong
  // account. Minimal input: the original login saved as me@example.com, the CLI signed in as
  // other@example.com after a re-login.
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

    // Signed out in the CLI: the next sign-in runs, and the right account clears the guard.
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

  // Greptile review of #13824: cancel used to miss a re-login while its status pre-read was pending.
  // Minimal input: a saved identity, a delayed plugin status response, and cancel before that response.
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

  // Review of #12242: a task of a taken-out provider merged back keeps that provider as its route, so
  // the handoff must bind through it. Minimal input: task on S bound to A, S merged back, A paused.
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

  // Review of #12242: the same login added twice counts once, and pausing the first of its directories
  // left none to take tasks. Minimal input: A and B report one fingerprint, A paused; then both on.
  it('lets the other directory of a login added twice take tasks when one is paused, and counts their load once', async () => {
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'same-login' });
    h.status.set(B, { state: 'signed-in', identity: { email: 'a@example.com' }, fingerprint: 'same-login' });
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => account.id === A ? { ...account, paused: true } : account),
    }));
    const lease = await acquirePluginEngineAccount(PROVIDER, undefined, ['task:t1']);
    expect(lease!.accountId).toBe(B);
    // Both on, each limited to one task: the login runs one task, whichever directory took it.
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: false, limit: 1, limitSet: true as const })),
    }));
    await expect(acquirePluginEngineAccount(PROVIDER, undefined, ['task:t2'])).rejects.toThrow('SUBSCRIPTION_ACCOUNTS_FULL');
  });

  // Review of #12242: `default` asks for the engine's own starting model, so accounts that list their
  // real models must still take it. Minimal input: each account lists one model, none named `default`.
  it('starts the engine default model on accounts that list their own models, and matches named models', async () => {
    h.status.set(A, { state: 'signed-in', identity: { email: 'a@example.com' }, models: ['deepseek-chat'] });
    h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' }, models: ['deepseek-reasoner'] });
    const lease = await acquirePluginEngineAccount(PROVIDER, 'default', ['task:t1']);
    expect([A, B]).toContain(lease!.accountId);
    lease!.release();
    expect((await acquirePluginEngineAccount(PROVIDER, 'deepseek-reasoner', ['task:t2']))!.accountId).toBe(B);
  });

  // ZCode reports nothing for an original login that runs on other providers: it kept starting tasks
  // before the plugin had accounts and must keep doing so. Minimal input: only the original login,
  // with no status from the plugin.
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

  // Unit regression (provider-sharing.md): shared plugin engines (e.g. Antigravity) read only
  // assignable signed-in accounts' usage without exposing account identities or directories,
  // and distinguish non-reporting engines (`unsupported`) from unavailable ones (`[]`).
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
    expect(pooled).toEqual([{ usage: h.usage.get(A) }]);
    expect(JSON.stringify(pooled)).not.toContain('example.com');

    // Non-pooled (single-account) plugin engine with reportsUsage reads the base engine usage.
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, accounts: undefined }];
    expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([{ usage: h.usage.get('default') }]);

    // Engine without reportsUsage is explicitly unsupported; unavailable engine returns empty.
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: undefined }];
    expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toBe('unsupported');
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true, availability: { state: 'unavailable' } }];
    expect(await readPluginEnginePoolAccountUsages(PROVIDER)).toEqual([]);
  });

  // 2026-11-28 regression: canSwitchPluginEngineTaskAccount previously only read `task:${id}` inside
  // canSwitchPluginEngineAccount, missing native-only bindings and pre-pool default tasks.
  it('detects immediate switch eligibility for native-only and pre-pool default plugin engine tasks', async () => {
    await writePluginEngineBindings(ENGINE, ['native:native-only'], A, PROVIDER);
    const leaseA = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['native:native-only'], { resuming: true });
    leaseA!.observeFailure({ message: 'Individual quota reached', usageLimit: true, usageResetAt: Date.now() + 3_600_000 }, 'gemini-4-neon', 'run');
    leaseA!.release();

    const nativeOnlyRow = { status: 'active', providerId: PROVIDER, agentKind: 'acp', model: 'gemini-4-neon', sdkSessionId: 'native-only' };
    expect(await canSwitchPluginEngineTaskAccount('task-without-task-key', async () => nativeOnlyRow)).toBe(true);

    // Pre-pool task with no stored binding falls back to the engine's original login ('default').
    resetPluginEngineAccountsRuntimeForTests();
    h.status.set('default', { state: 'signed-in', identity: { email: 'orig@example.com' } });
    await writePluginEngineBindings(ENGINE, ['native:pre-pool-temp'], 'default', PROVIDER);
    const pinnedDefault = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['native:pre-pool-temp'], { resuming: true });
    pinnedDefault!.observeFailure({ message: 'Individual quota reached', usageLimit: true, usageResetAt: Date.now() + 3_600_000 }, 'gemini-4-neon', 'run');
    pinnedDefault!.release();
    const prePoolRow = { status: 'active', providerId: PROVIDER, agentKind: 'acp', model: 'gemini-4-neon', sdkSessionId: 'unbound-pre-pool' };
    expect(await canSwitchPluginEngineTaskAccount('pre-pool-task', async () => prePoolRow)).toBe(true);
  });

  // 2026-11-28 (subscription-account-pools.md): same-account remote Agent plugin engine tasks fail
  // over via the executing computer's session-account probe, even when the controller has no local pool.
  it('hands off same-account remote Agent plugin engine tasks when blocked, paused, or removed, and degrades safely', async () => {
    await writePluginEngineBindings(ENGINE, ['native:remote-native-1'], A, PROVIDER);
    const leaseA = await acquirePluginEngineAccount(PROVIDER, 'gemini-4-neon', ['native:remote-native-1'], { resuming: true });
    leaseA!.observeFailure({ message: 'Individual quota reached', usageLimit: true, usageResetAt: Date.now() + 3_600_000 }, 'gemini-4-neon', 'run');
    leaseA!.release();

    let remoteOffered = true;
    const executorHarnesses = [...h.harnesses];
    const invokeRemote = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const query = args[0] as { providerId: string; nativeSessionId?: string; model?: string };
      // Simulate the executing computer having the plugin pool while the controller does not.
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

    // Controller computer has NO local plugin engine installed.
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

    // 1. Blocked on executor with B healthy -> immediate switch & pre-send rebuild; no identity leaked.
    expect(await canSwitchPluginEngineTaskAccount('remote-t1', deps.readSession, invokeRemote)).toBe(true);
    const firstReply = await invokeRemote.mock.results[0].value;
    expect(JSON.stringify(firstReply.result)).not.toContain('example.com');
    expect(await preparePluginEngineAccountForSend('remote-t1', deps)).toBe(true);
    expect(rebuild).toHaveBeenCalledOnce();

    // 2. Remote offering turned off on executor -> fails closed, does not touch context.
    remoteOffered = false;
    expect(await canSwitchPluginEngineTaskAccount('remote-t1', deps.readSession, invokeRemote)).toBe(false);
    expect(await preparePluginEngineAccountForSend('remote-t1', deps)).toBe(false);
    expect(rebuild).toHaveBeenCalledOnce();
    remoteOffered = true;

    // 3. Account A removed on executor with B paused -> no replacement, explicit failure without rebuild.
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

    // 4. Unpause B -> removed A hands off cleanly to B.
    h.harnesses = executorHarnesses;
    await updatePluginEnginePool(ENGINE, pool => ({
      ...pool,
      accounts: pool.accounts.map(account => account.id === B ? { ...account, paused: false } : account),
    }));
    h.harnesses = [];
    expect(await preparePluginEngineAccountForSend('remote-t1', deps)).toBe(true);
    expect(rebuild).toHaveBeenCalledTimes(2);

    // 5. Provider-share guest, SSH remote host, and older executor (ok: false) never trigger handoff.
    const guestRow = { ...remoteRow, agentDeviceId: 'share:share-1' };
    const sshRow = { ...remoteRow, agentDeviceId: null, remoteHostId: 'ssh-host' };
    expect(await preparePluginEngineAccountForSend('guest-t', { ...deps, readSession: async () => guestRow })).toBe(false);
    expect(await preparePluginEngineAccountForSend('ssh-t', { ...deps, readSession: async () => sshRow })).toBe(false);
    const oldHostInvoke = vi.fn(async () => ({ ok: false }));
    expect(await canSwitchPluginEngineTaskAccount('remote-t1', deps.readSession, oldHostInvoke)).toBe(false);
    expect(await preparePluginEngineAccountForSend('remote-t1', { ...deps, invokeRemote: oldHostInvoke })).toBe(false);
  });

  // The remote probe and fresh start must choose from the same provider as the bound account.
  // Moving A out while leaving B on the original route is the smallest false-positive case.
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
    expect(isolated).toMatchObject({ state: 'bound', account: { paused: true, switchAvailable: false } });
    await expect(acquirePluginEngineAccount(PROVIDER, keys.model, ['task:remote-t1'], { resuming: false }))
      .rejects.toThrow('No subscription account is available');

    // A sibling in the taken-out provider does not make that provider remotely offered.
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, placement: { [A]: 'ab12cd34', [B]: 'ab12cd34' } }));
    expect(await readPluginEngineSessionAccount(PROVIDER, keys, options))
      .toMatchObject({ state: 'bound', account: { paused: true, switchAvailable: false } });

    // Moving A back to the remotely offered provider makes B selectable on both paths.
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, placement: {} }));
    const available = await readPluginEngineSessionAccount(PROVIDER, keys, options);
    expect(available).toMatchObject({ state: 'bound', account: { paused: true, switchAvailable: true } });
    const lease = await acquirePluginEngineAccount(PROVIDER, keys.model, ['task:remote-t1'], { resuming: false });
    expect(lease?.accountId).toBe(B);
    lease?.release();
  });

  // 2026-12-02 user report (unit): a persisted multi-day model cooldown kept an Antigravity account
  // idle even after fresh /usage showed 100% remaining quota. Minimal input: persisted + in-session
  // model cooldowns, stale vs fresh usage snapshots, low-headroom vs recovered windows, and an
  // account-wide cooldown. Observable: stale model cooldown clears and account becomes selectable;
  // stale snapshots, low headroom, and account-wide cooldowns stay protected.
  it('clears obsolete model cooldowns when fresh quota shows headroom, while keeping stale/low-headroom/account-wide cooldowns', async () => {
    const now = Date.now();
    h.harnesses = [{ ...h.harnesses[0], reportsUsage: true }];
    await updatePluginEnginePool(ENGINE, pool => ({ ...pool, strategy: 'order' }));
    // Persisted model cooldown loaded on startup + an account-wide cooldown on B.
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
        // Low headroom (< 5%) on Claude must NOT clear the Claude cooldown.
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
    // Account-wide cooldown on B (auth/overload) is never cleared by usage.
    expect(h.clearCooling).not.toHaveBeenCalledWith(ENGINE, B, expect.anything());
    expect(listPluginEnginePoolSources(PROVIDER, 'gemini-4-neon')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: A, usable: true }),
      expect.objectContaining({ id: B, usable: false }),
    ]));
    // Low-headroom Claude scope remains cooled.
    expect(listPluginEnginePoolSources(PROVIDER, 'claude-opus-5-5')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: A, usable: false }),
    ]));

    // An in-session limit cooldown must NOT be cleared by an older cached usage snapshot.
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
    // Force a fresh read returning a stale cached snapshot (updatedAt <= limitAt): must NOT clear.
    await readPluginEnginePoolView(PROVIDER, undefined, true);
    expect(h.clearCooling).not.toHaveBeenCalled();
    expect(listPluginEnginePoolSources(PROVIDER, 'gemini-4-neon')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: A, usable: false }),
    ]));
    // Once a truly newer snapshot (updatedAt > limitAt) reports restored quota, the cooldown clears.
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

  // 2026-12-02 (unit): when pluginHarnesses preserves the last valid quota across transient null
  // probes, signing out or hitting a verification challenge must invalidate that preserved quota
  // immediately on status read.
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

  // 测试价值：与内置订阅账号池一致，其余账号暂停时唯一启用插件账号不应因冷却被锁死。
  // 生产入口 acquirePluginEngineAccount；最小失败输入：池内其余账号 paused、唯一启用账号处于冷却；tier: unit。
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

  // 2026-12-02 智能路由跳过空池与登录在途槽位：所有账号被移出为独立连接后，原根连接返回 [] 而非 null，
  // 无账号池能力的旧插件与已合并删除的独立连接仍返回 null。Tier: unit。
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
      // Even though A already had matching lastConfirmedIdentity and no prior cached status snapshot,
      // its first explicit models: [] report emits a structural notification.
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
      // Reordered identical model set on B emits 0 structural notifications.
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

  // PR #14927 Greptile P1 (discussion_r4772396117) + reviewer 对称核查：
  // 1) 独立拿出的单账号非 default 连接重启后缓存为空(含插件响应慢于 2s 读预算)、以及唯一活跃账号带冷却记录时，
  //    checkLocalPluginEngineCandidateAvailable 必须按需读取并等到在途状态返回，不误跳过已登录连接、也不因单账号冷却自锁；
  // 2) 曾缓存 signed-out 的单账号在 60s TTL 过期后于外部恢复登录时，拒绝前重验状态并恢复可用；
  // 3) warmPluginEnginePoolAccounts 只探测未暂停且过期的槽位，不唤醒已暂停或新鲜兄弟槽位；已移除后缀 fail-closed 返回 false。
  it('probes cold/expired non-default plugin accounts on demand (including slow >2s reads and sole-account cooling) without waking paused siblings', async () => {
    vi.useFakeTimers();
    try {
      const readStatusSpy = vi.mocked(pluginHarnesses.readPluginHarnessAccountStatus);
      readStatusSpy.mockClear();

      // 独立连接 ~ab12cd34 只含单个非 default 账号 A；根连接 default 已暂停，B 在根连接未暂停。
      const extractedProvider = `${PROVIDER}~ab12cd34`;
      await updatePluginEnginePool(ENGINE, pool => ({
        ...pool,
        accounts: pool.accounts.map(account => account.id === 'default' ? { ...account, paused: true } : account),
        providers: { ab12cd34: { strategy: 'order' } },
        placement: { [A]: 'ab12cd34' },
      }));
      resetPluginEngineAccountsRuntimeForTests();

      // 单活跃账号带冷却记录时：整池调用(accountId undefined)与 acquire 无 routedAccountId 一致，豁免冷却并等待 >2s 冷读取；
      // 显式指定 accountId 时与 acquire({ routedAccountId }) 一致，严格遵守冷却门禁返回 false，以便外层路由切到备用来源。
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
      // 紧接着同一分钟内再次检查整池：缓存新鲜，0 次额外插件状态读取，整池继续豁免冷却；
      // 但显式指定 accountId=A 时与 acquirePluginEngineAccount({ routedAccountId: A }) 对齐（拒绝冷却账号）。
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

      // 显式查已暂停槽位 default 或不存在的独立后缀：0 次插件调用，立即返回 false。
      await expect(checkLocalPluginEngineCandidateAvailable(PROVIDER, 'gemini-4-neon', 'default')).resolves.toBe(false);
      await expect(checkLocalPluginEngineCandidateAvailable(`${PROVIDER}~deadbeef`, 'gemini-4-neon')).resolves.toBe(false);
      expect(readStatusSpy).toHaveBeenCalledTimes(1);

      // warmPluginEnginePoolAccounts 在根连接上只探测未暂停且冷的 B，不探测已暂停的 default。
      h.status.set(B, { state: 'signed-out' });
      await warmPluginEnginePoolAccounts(PROVIDER);
      expect(readStatusSpy).toHaveBeenCalledTimes(2);
      await expect(checkLocalPluginEngineCandidateAvailable(PROVIDER, 'gemini-4-neon', B)).resolves.toBe(false);
      // 60s 内负缓存仍新鲜：不重复探测。
      expect(readStatusSpy).toHaveBeenCalledTimes(2);

      // 跨过 60s TTL 后：只读目录不再把过期 models 当确定集合裁剪候选，且外部恢复登录后按过期重验恢复可用。
      expect(listPluginEnginePoolSources(extractedProvider)?.[0]?.supportedModelIds).toEqual(new Set(['gemini-4-neon']));
      h.status.set(B, { state: 'signed-in', identity: { email: 'b@example.com' }, models: ['gemini-4-neon'] });
      await vi.advanceTimersByTimeAsync(61_000);
      expect(listPluginEnginePoolSources(extractedProvider)?.[0]?.supportedModelIds).toBeUndefined();
      await expect(checkLocalPluginEngineCandidateAvailable(PROVIDER, 'gemini-4-neon', B)).resolves.toBe(true);
      expect(readStatusSpy).toHaveBeenCalledTimes(3);

      // 已有已确认登录正快照的非 default 账号（B）跨过 60s TTL 后若新一轮状态刷新慢于 2s 预算，
      // 也在 2s 到期即沿用已有 signed-in 快照放行（pending: false），与 acquirePluginEngineAccount 一致，不进 26s 长等。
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

      // 默认原始登录 default 冷启动且插件状态响应超过 2s 预算时：2s 到期即按 admissibleFor provisional 放行（pending: false），
      // 与 acquirePluginEngineAccount 保持一致，不进入 26s 长等；后台状态返回后正常写入缓存。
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

  // 测试价值
  // - 生产入口与可观察结果：withPluginEngineAccounts(deviceHosted.guest: true) + canSwitchHostedPluginEngineAccount；
  //   分享方删除、暂停、移出到私密子供应商或原账号不再提供当前模型后，受邀端续接旧会话在启动前按稳定码失败，宿主只读探测仅在
  //   公开分享供应商内存在健康替代账号时返回 true，随后受邀端无 resumeSessionId 重开可自动绑定新账号且不越界到私密供应商。
  // - 规则依据：docs/dev-rules/acp-plugin-harness.md、protocol-compatibility/plugin-harnesses.md「分享插件引擎的账号失效交接」。
  // - 现有覆盖缺口：此前用例只测同账号远程（readPluginEngineSessionAccount），未测分享受邀端（guest）删号/停用/移出/模型不提供后的准入与替代探测。
  // - 最小失败输入与 tier：unit（实测耗时：< 1s），guest 任务绑定账号 A 后分别删除、暂停、移至独立子供应商、模型不再提供、仅私密供应商有空闲号，以及无可用替代账号。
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
          // Removing the live session's bound account before idle reclaim must reject the next send with the stable code.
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

    // The base provider keeps only its previous accounts; the new account lives in its own standalone provider.
    const baseView = await runPluginEngineAccountCommand({ action: 'read', providerId: PROVIDER });
    expect(baseView.accounts.some(account => account.identity === 'standalone@google.com')).toBe(false);

    // Creating directly from an extracted provider suffix is rejected.
    await expect(runPluginEngineAccountCommand({
      action: 'create',
      providerId: created.providerId,
      loginKey: 'create-key-2',
      methodId: 'api-key',
    })).rejects.toThrow('Account not found');
  });
});

// plugin-security-and-authoring.md §5（存量升级无感）＋ provider-groups.md「选择方式」：旧版本存下的选法名字
// (轮询 round、权重 weight、最少占用 least)读进来换成统一后的选法，账号与权重原样保留，用户什么都不用做。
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

// 2026-12-04 规则依据(model-groups.md §3.5)：跨电脑展示插件引擎账号时，通过已核实指纹生成的 accountKey
// 在本机与另一台同账号电脑间去重。公开/本地安装同一插件共享同一命名空间前缀，企业命名空间保持隔离，
// 未登录或账号不匹配时不返回 accountKey。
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
