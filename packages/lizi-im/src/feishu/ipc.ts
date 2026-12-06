/**
 * feishu/ipc.ts
 * ---------------------------------------------------------------------------
 * IPC handlers for the Settings UI (renderer ↔ main). Channel names preserved
 * verbatim from the legacy `feishuBot:*` shape so renderer code is unchanged.
 *
 * Push channels:
 *   - feishuBot:status-change   每次状态变化都广播
 *   - feishuBot:conflict        判定冲突时广播一次
 *
 * Invoke channels:
 *   - feishuBot:get-state       一次性拉取当前状态
 *   - feishuBot:save            保存凭证 + 启动连接
 *   - feishuBot:clear           断开 + 清除所有
 */

import { bindScope, getHost, getLog, getScope, scopeSlot } from './moduleScope.js';
import { feishuEvents } from './events.js';
import * as wsClient from './wsClient.js';
import * as storage from './storage.js';
import * as ownerGuard from './ownerGuard.js';
import * as outbound from './outbound.js';
import {
  pollAppRegistration,
  requestAppRegistration,
  type AppRegistrationPollResult,
  type LarkBrand,
} from './appRegistration.js';
import type { FeishuPublicState } from './internal-types.js';

const ipc_SLOT = Symbol('feishu.ipc');

/** 凭证没能落盘时回给 renderer 的错误码; 由设置页翻译成可重试的提示。 */
export const CREDENTIAL_SAVE_FAILED = 'CREDENTIAL_SAVE_FAILED';
function createIpcState() {
  return {
    registered: false,
    registrationRunId: 0,
  };
}
/** 本实例(FeishuScope)的模块状态; 没有 scope 时落在默认实例上。 */
const S = () => scopeSlot(ipc_SLOT, createIpcState);

interface CapturedAccountScope {
  guarded: boolean;
  token: unknown | null;
}

function captureAccountScope(): CapturedAccountScope {
  const accountScope = getHost().accountScope;
  return accountScope
    ? { guarded: true, token: accountScope.capture() }
    : { guarded: false, token: null };
}

function isAccountScopeCurrent(scope: CapturedAccountScope): boolean {
  if (!scope.guarded) return true;
  return scope.token !== null && Boolean(getHost().accountScope?.isCurrent(scope.token));
}

async function runInAccountScope<T>(
  scope: CapturedAccountScope,
  operation: () => Promise<T>,
): Promise<T> {
  if (!scope.guarded) return operation();
  const accountScope = getHost().accountScope;
  if (!accountScope || scope.token === null) {
    throw new Error('[IM_NOT_READY] IM account is not active');
  }
  return accountScope.run(scope.token, operation);
}

/** Invalidate any background registration before account transport shutdown. */
export function cancelAppRegistration(): void {
  S().registrationRunId += 1;
}

/** 只有设置页那份实例(scope.ipc)才向 renderer 广播; 伙伴自有连接走宿主自己的 IPC。 */
function broadcast(channel: string, payload: unknown): void {
  if (!getScope().ipc) return;
  getHost().ipc.broadcast(channel, payload);
}

export function registerFeishuIpc(): void {
  const scope = getScope();
  // 通道名固定: 伙伴自有连接(scope.ipc=false)不注册, 否则第二份实例会重复注册。
  if (!scope.ipc || S().registered) return;
  S().registered = true;

  const log = getLog();
  const host = getHost();
  // Electron 从 IPC 进来时没有作用域: 每个 handler 显式绑回本实例。
  const handle: typeof host.ipc.handle = (channel, handler) =>
    host.ipc.handle(channel, bindScope(scope, handler));

  handle('feishuBot:get-state', async () => getPublicState());

  handle('feishuBot:save', async (payload) => {
    const p = payload as { appId?: unknown; appSecret?: unknown; service?: unknown } | undefined;
    if (
      !p ||
      typeof p.appId !== 'string' ||
      typeof p.appSecret !== 'string' ||
      (p.service !== 'feishu' && p.service !== 'lark') ||
      p.appId.length === 0 ||
      p.appSecret.length === 0
    ) {
      throw new Error('[INVALID_PAYLOAD] appId, appSecret and service required');
    }
    const appId = p.appId.trim();
    const appSecret = p.appSecret.trim();
    const accountScope = captureAccountScope();
    return runInAccountScope(accountScope, () =>
      saveAndConnect(appId, appSecret, p.service as LarkBrand),
    );
  });

  handle('feishuBot:clear', async () => {
    await clearAndDisconnect();
    return { ok: true };
  });

  handle('feishuBot:set-lifecycle-announcement', async (payload) => {
    const p = payload as { enabled?: unknown } | undefined;
    const enabled = typeof p?.enabled === 'boolean' ? p.enabled : true;
    if (!storage.writeLifecycleAnnouncement(enabled)) {
      throw new Error('Feishu lifecycle preference could not be saved');
    }
    wsClient.setLifecycleAnnouncement(enabled);
    return { ok: true };
  });

  handle('feishuBot:registration-begin', async (payload) => {
    const p = payload as { service?: unknown } | undefined;
    if (p?.service !== 'feishu' && p?.service !== 'lark') {
      return { ok: false, error: '[INVALID_PAYLOAD] service required' };
    }
    const service = p.service;
    S().registrationRunId++;
    const runId = S().registrationRunId;
    const accountScope = captureAccountScope();
    if (!isAccountScopeCurrent(accountScope)) {
      return { ok: false, error: '[IM_NOT_READY] IM account is not active' };
    }
    try {
      const begin = await requestAppRegistration(host.httpPostForm, service);
      if (runId !== S().registrationRunId || !isAccountScopeCurrent(accountScope)) {
        return {
          ok: false,
          error: '[IM_NOT_READY] IM account changed during registration',
        };
      }
      pollRegistrationInBackground(
        runId,
        begin.deviceCode,
        begin.interval,
        begin.expiresIn,
        accountScope,
      );
      return { ok: true, ...begin, runId };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.warn(`[feishu/ipc] registration begin failed: ${error}`);
      return { ok: false, error };
    }
  });

  handle('feishuBot:registration-cancel', async (payload) => {
    const p = payload as { runId?: unknown } | undefined;
    const cancelledRunId = S().registrationRunId;
    // 旧窗口只能取消自己那一轮: 当前轮次已被别的窗口取代时不能误杀。
    if (typeof p?.runId === 'number' && p.runId !== cancelledRunId) {
      return { ok: true };
    }
    cancelAppRegistration();
    broadcast('feishuBot:registration-status', { status: 'cancelled', runId: cancelledRunId });
    return { ok: true };
  });

  feishuEvents.on('status', (update) => {
    broadcast('feishuBot:status-change', update);
  });

  feishuEvents.on('conflict', (payload) => {
    broadcast('feishuBot:conflict', payload);
  });

  log.info('[feishu/ipc] handlers registered');
}

// ── public state shape (preserved for renderer compatibility) ─────────────────

export function getPublicState(): FeishuPublicState {
  const creds = storage.readCredentials();
  // Read owner directly from disk — renderer may query this before
  // FeishuIM.init has populated the in-memory cache (no ordering guarantee
  // across get-state ↔ init). storage.readOwnerOpenId is the source of truth.
  return {
    status: wsClient.getCurrentStatus(),
    error: wsClient.getCurrentError(),
    appId: creds?.appId ?? null,
    appSecret: creds?.appSecret ?? null,
    hasSecret: creds != null,
    ownerOpenId: storage.readOwnerOpenId(),
    lifecycleAnnouncement: storage.readLifecycleAnnouncement(),
    service: creds?.service ?? 'feishu',
  };
}

interface SaveAndConnectOptions {
  /** Owner returned by app registration for the replacement app. */
  replacementOwnerOpenId?: string | null;
  assertWritable?: () => void;
}

export async function saveAndConnect(
  appId: string,
  appSecret: string,
  service: LarkBrand = 'feishu',
  options: SaveAndConnectOptions = {},
): Promise<{ verdict: 'connected' | 'conflict' | 'error' | 'pending' }> {
  const saved = storage.readCredentials();
  const credentialsUnchanged =
    saved?.appId === appId && saved.appSecret === appSecret && saved.service === service;
  const ownerChanged = credentialsUnchanged && options.replacementOwnerOpenId &&
    storage.readOwnerOpenId() !== options.replacementOwnerOpenId;
  if (ownerChanged && options.replacementOwnerOpenId) {
    options.assertWritable?.();
    persistReplacementOwner(options.replacementOwnerOpenId);
  }
  if (credentialsUnchanged) {
    const status = wsClient.getCurrentStatus();
    if (status === 'connected') {
      if (ownerChanged) wsClient.emitRendererStatus();
      getLog().info('[feishu/ipc] saveAndConnect skipped: same credentials already connected');
      return { verdict: 'connected' };
    }
    if (status === 'testing' || status === 'reconnecting') {
      if (ownerChanged) wsClient.emitRendererStatus();
      getLog().info(`[feishu/ipc] saveAndConnect skipped: same credentials already ${status}`);
      return { verdict: 'pending' };
    }
    return reconnectSavedCredentials(options.assertWritable);
  }

  const creds = { appId, appSecret, service };
  const stopOptions = {
    reason: 'credentials-replaced',
    clearOwnerBeforeIdle: saved?.appId !== appId || saved.service !== service,
    nextAccount: { appId, service },
  };
  const startReplacement = () => {
    if (options.replacementOwnerOpenId) persistReplacementOwner(options.replacementOwnerOpenId);
    return wsClient.start(creds, { reason: 'credentials-replaced' });
  };
  if (options.assertWritable) {
    const writeFailed = new Error('Feishu credential write failed');
    let start: ReturnType<typeof startReplacement> | undefined;
    try {
      await wsClient.stop({
        ...stopOptions,
        beforeTeardown() {
          options.assertWritable?.();
          if (!storage.writeCredentials(creds)) throw writeFailed;
        },
        afterTeardown() { start = startReplacement(); },
      });
    } catch (error) {
      if (error === writeFailed) return { verdict: 'error' };
      throw error;
    }
    return { verdict: await start! };
  }
  if (!storage.writeCredentials(creds)) return { verdict: 'error' };
  await wsClient.stop(stopOptions);
  return { verdict: await startReplacement() };
}

function persistReplacementOwner(ownerOpenId: string): void {
  const ownerWritten = storage.writeOwnerOpenId(ownerOpenId);
  if (!ownerWritten) {
    throw new Error('[OWNER_PERSIST_FAILED] Failed to persist IM bot owner');
  }
  ownerGuard.loadFromDisk();
}

/** Restart the saved WebSocket connection without changing credentials or owner binding. */
export async function reconnectSavedCredentials(assertWritable?: () => void): Promise<{
  verdict: 'connected' | 'conflict' | 'error';
}> {
  const creds = storage.readCredentials();
  if (!creds) {
    throw new Error('[NO_CREDENTIALS] IM bot credentials are not configured');
  }
  const stopOptions = {
    announceOffline: false,
    reason: 'manual-reconnect',
    nextAccount: { appId: creds.appId, service: creds.service },
  };
  const startSaved = () => wsClient.start(creds, {
    announceLifecycle: false,
    reason: 'manual-reconnect',
  });
  if (assertWritable) {
    let start: ReturnType<typeof startSaved> | undefined;
    await wsClient.stop({ ...stopOptions, beforeTeardown: assertWritable, afterTeardown() { start = startSaved(); } });
    return { verdict: await start! };
  }
  await wsClient.stop(stopOptions);
  return { verdict: await startSaved() };
}

async function pollRegistrationInBackground(
  runId: number,
  deviceCode: string,
  interval: number,
  expiresIn: number,
  accountScope: CapturedAccountScope,
): Promise<void> {
  const host = getHost();
  const log = getLog();
  const deadline = Date.now() + expiresIn * 1000;
  let currentInterval = Math.max(interval, 1);
  let pollBrand: LarkBrand = 'feishu';
  let pollWithoutDelay = false;

  while (
    Date.now() < deadline &&
    runId === S().registrationRunId &&
    isAccountScopeCurrent(accountScope)
  ) {
    if (!pollWithoutDelay) {
      await delay(currentInterval * 1000);
      if (runId !== S().registrationRunId || !isAccountScopeCurrent(accountScope)) return;
    }
    pollWithoutDelay = false;

    let result: AppRegistrationPollResult;
    try {
      result = await pollAppRegistration(
        host.httpPostForm,
        pollBrand,
        deviceCode,
        currentInterval,
      );
    } catch (err) {
      if (runId !== S().registrationRunId || !isAccountScopeCurrent(accountScope)) return;
      const error = err instanceof Error ? err.message : String(err);
      broadcast('feishuBot:registration-status', {
        status: 'error',
        runId,
        error,
      });
      return;
    }
    if (runId !== S().registrationRunId || !isAccountScopeCurrent(accountScope)) return;

    const discoveredBrand =
      result.status === 'success' ? result.result.tenantBrand : result.tenantBrand;
    if (pollBrand === 'feishu' && discoveredBrand === 'lark') {
      pollBrand = 'lark';
      pollWithoutDelay = true;
      continue;
    }

    if (result.status === 'pending') {
      broadcast('feishuBot:registration-status', {
        status: 'pending',
        runId,
      });
      continue;
    }

    if (result.status === 'slow_down') {
      currentInterval = result.interval;
      broadcast('feishuBot:registration-status', {
        status: 'pending',
        runId,
      });
      continue;
    }

    if (result.status === 'success') {
      const success = result.result;
      if (!success.clientId || !success.clientSecret) {
        broadcast('feishuBot:registration-status', {
          status: 'pending',
          runId,
        });
        continue;
      }

      const service = success.tenantBrand ?? pollBrand;
      let verdict: 'connected' | 'conflict' | 'error' | 'pending';
      try {
        const saved = await runInAccountScope(accountScope, async () => {
          // runInAccountScope 会把这次保存排进连接生命周期队列。排队期间用户
          // 可能已经取消或重新发起: 这一轮不再是当前轮时不能再落盘, 更不能
          // 把连接拉起来 —— 否则被取消的授权仍会变成实际生效的机器人。
          if (runId !== S().registrationRunId || !isAccountScopeCurrent(accountScope)) {
            return null;
          }
          return saveAndConnect(success.clientId, success.clientSecret, service, {
            replacementOwnerOpenId: success.ownerOpenId,
          });
        });
        if (saved === null) return;
        verdict = saved.verdict;
      } catch (err) {
        if (!isAccountScopeCurrent(accountScope)) return;
        const error = err instanceof Error ? err.message : String(err);
        broadcast('feishuBot:registration-status', {
          status: 'error',
          runId,
          error,
        });
        return;
      }
      // saveAndConnect 是 await 的: 期间用户可能已取消或重新发起。这一轮
      // 已经不是当前轮时, 界面显示的是"已取消" / 新一轮的二维码; 但凭证已经
      // 写盘、连接可能已经起来, 不能只拦 success 广播就完事 —— 还要把这一轮
      // 自己写下的绑定撤回, 否则用户以为取消了, 机器人实际仍然生效。
      if (runId !== S().registrationRunId) {
        await rollbackCancelledRegistration(accountScope, success.clientId);
        return;
      }
      if (verdict === 'error') {
        // 'error' 可能来自凭证没落盘, 也可能来自凭证已保存但连接失败。前者
        // 这轮授权等于作废, 必须让用户看到失败并可重试; 后者设置卡会显示
        // 已绑定 + 连接失败, 不能再报一次"创建成功"。
        const savedCreds = storage.readCredentials();
        if (savedCreds?.appId !== success.clientId || savedCreds.service !== service) {
          broadcast('feishuBot:registration-status', {
            status: 'error',
            runId,
            error: CREDENTIAL_SAVE_FAILED,
          });
          return;
        }
      }
      broadcast('feishuBot:registration-status', {
        status: 'success',
        runId,
        appId: success.clientId,
        ownerOpenId: success.ownerOpenId,
        verdict,
      });
      return;
    }

    if (result.status === 'expired') {
      broadcast('feishuBot:registration-status', {
        status: 'expired',
        runId,
        error: result.message,
      });
      return;
    }

    if (result.status === 'denied' || result.status === 'error') {
      broadcast('feishuBot:registration-status', {
        status: 'error',
        runId,
        error: result.message,
      });
      return;
    }
  }

  if (runId === S().registrationRunId && isAccountScopeCurrent(accountScope)) {
    log.info('[feishu/ipc] registration expired');
    broadcast('feishuBot:registration-status', { status: 'expired', runId });
  }
}

/** 撤回一轮在保存 / 握手期间被取消或取代的授权: 只清掉这一轮自己写下的凭证与连接。 */
async function rollbackCancelledRegistration(
  accountScope: CapturedAccountScope,
  appId: string,
): Promise<void> {
  try {
    // 排进与 saveAndConnect 同一条连接生命周期队列: 新一轮的保存不会与这次
    // 清理交错, 否则 stop/clear 可能落在刚建好的新绑定上。
    await runInAccountScope(accountScope, async () => {
      // 新一轮可能已经写入了自己的凭证; 只撤回仍然是这一轮的绑定。
      if (storage.readCredentials()?.appId !== appId) return;
      await wsClient.stop({
        reason: 'registration-cancelled',
        clearOwnerBeforeIdle: true,
        discardPendingTopicLeases: true,
      });
      // stop 期间账号或绑定可能已经换人: 清理前再核对一次, 避免误清新绑定。
      if (storage.readCredentials()?.appId !== appId) return;
      outbound.forgetBoundAccount();
      storage.clearAll();
    });
  } catch (err) {
    getLog().warn(
      `[feishu/ipc] registration rollback failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function clearAndDisconnect(assertWritable?: () => void): Promise<void> {
  const stopOptions = {
    reason: 'credentials-cleared',
    clearOwnerBeforeIdle: true,
    discardPendingTopicLeases: true,
  };
  // 逻辑凭证清除(而非 transport 重连): 清掉账号态并重置 lastBoundCreds —
  // 之后重新保存相同 appId/service 不会被误判为同账号重连, 登出前的
  // opener/锚点不会被新一轮会话认领。
  const clearBinding = () => {
    outbound.forgetBoundAccount();
    storage.clearAll();
  };
  if (assertWritable) {
    return wsClient.stop({
      ...stopOptions,
      beforeTeardown() { assertWritable(); cancelAppRegistration(); },
      afterTeardown: clearBinding,
    });
  }
  cancelAppRegistration();
  await wsClient.stop(stopOptions);
  clearBinding();
}
