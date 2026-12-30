import { bindScope, getHost, getLog, getScope, scopeSlot } from './moduleScope.js';
import { feishuEvents } from './events.js';
import * as wsClient from './wsClient.js';
import * as storage from './storage.js';
import * as ownerGuard from './ownerGuard.js';
import * as outbound from './outbound.js';
import { loadFeishuSdk } from './sdk.js';
import {
  pollAppRegistration,
  requestAppRegistration,
  type AppRegistrationPollResult,
  type LarkBrand,
} from './appRegistration.js';
import type { FeishuPublicState } from './internal-types.js';

const ipc_SLOT = Symbol('feishu.ipc');

export const CREDENTIAL_SAVE_FAILED = 'CREDENTIAL_SAVE_FAILED';
function createIpcState() {
  return {
    registered: false,
    registrationRunId: 0,
    credentialAttempt: 0,
    cancelEpoch: 0,
    registrationScope: null as CapturedAccountScope | null,
  };
}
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

export function cancelAppRegistration(): void {
  S().registrationRunId += 1;
}

function broadcast(channel: string, payload: unknown): void {
  if (!getScope().ipc) return;
  getHost().ipc.broadcast(channel, payload);
}

export function registerFeishuIpc(): void {
  const scope = getScope();
  if (!scope.ipc || S().registered) return;
  S().registered = true;

  const log = getLog();
  const host = getHost();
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
    const p = payload as { service?: unknown; assertWritable?: unknown; assertRollback?: unknown } | undefined;
    const assertWritable = typeof p?.assertWritable === 'function' ? (p.assertWritable as () => void) : undefined;
    const assertRollback = typeof p?.assertRollback === 'function' ? (p.assertRollback as () => void) : undefined;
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
    S().registrationScope = accountScope;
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
        assertWritable,
        assertRollback,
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
    if (typeof p?.runId === 'number' && p.runId !== cancelledRunId) {
      return { ok: true };
    }
    const runScope = S().registrationScope;
    if (runScope && !isAccountScopeCurrent(runScope)) {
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

export function getPublicState(): FeishuPublicState {
  const creds = storage.readCredentials();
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
  replacementOwnerOpenId?: string | null;
  assertWritable?: () => void;
}

export async function saveAndConnect(
  appId: string,
  appSecret: string,
  service: LarkBrand = 'feishu',
  options: SaveAndConnectOptions = {},
): Promise<{ verdict: 'connected' | 'conflict' | 'error' | 'pending' }> {
  const ticket = openCredentialTicket(options.assertWritable);
  const saved = storage.readCredentials();
  const credentialsUnchanged =
    saved?.appId === appId && saved.appSecret === appSecret && saved.service === service;
  const ownerChanged = credentialsUnchanged && options.replacementOwnerOpenId &&
    storage.readOwnerOpenId() !== options.replacementOwnerOpenId;
  const persistOwner = () => {
    if (ownerChanged && options.replacementOwnerOpenId) persistReplacementOwner(options.replacementOwnerOpenId);
  };
  if (credentialsUnchanged) {
    const status = wsClient.getCurrentStatus();
    if (status === 'connected' || status === 'testing' || status === 'reconnecting') {
      if (!confirmTicket(ticket)) return { verdict: 'error' };
      persistOwner();
      if (ownerChanged) wsClient.emitRendererStatus();
      getLog().info(`[feishu/ipc] saveAndConnect skipped: same credentials already ${status}`);
      return { verdict: status === 'connected' ? 'connected' : 'pending' };
    }
    return reconnectWithTicket(ticket, persistOwner);
  }

  const creds = { appId, appSecret, service };
  const stopOptions = {
    reason: 'credentials-replaced',
    clearOwnerBeforeIdle: saved?.appId !== appId || saved.service !== service,
    nextAccount: { appId, service },
  };
  const startReplacement = () => {
    if (options.replacementOwnerOpenId) persistReplacementOwner(options.replacementOwnerOpenId);
    return wsClient.start(creds, {
      reason: 'credentials-replaced',
      ...(ticket.assertWritable ? { assertWritable: () => assertTicket(ticket) } : {}),
    });
  };
  if (ticket.assertWritable) {
    if (!(await sdkReadyFor(ticket))) return { verdict: 'error' };
    const writeFailed = new Error('Feishu credential write failed');
    let start: ReturnType<typeof startReplacement> | undefined;
    try {
      await wsClient.stop({
        ...stopOptions,
        beforeTeardown() {
          assertTicket(ticket);
          if (!storage.writeCredentials(creds)) throw writeFailed;
        },
        afterTeardown() { start = startReplacement(); },
      });
    } catch (error) {
      if (error === writeFailed || error === TICKET_STALE) return { verdict: 'error' };
      throw error;
    }
    return { verdict: await start! };
  }
  if (!storage.writeCredentials(creds)) return { verdict: 'error' };
  await wsClient.stop(stopOptions);
  if (!confirmTicket(ticket)) return { verdict: 'error' };
  return { verdict: await startReplacement() };
}

interface CredentialTicket {
  readonly attempt: number;
  readonly cancelEpoch: number;
  readonly assertWritable?: () => void;
}

const TICKET_STALE = new Error('[IM_NOT_READY] Feishu credential operation was superseded');

function openCredentialTicket(assertWritable?: () => void): CredentialTicket {
  return { attempt: ++S().credentialAttempt, cancelEpoch: S().cancelEpoch, assertWritable };
}

function confirmTicket(ticket: CredentialTicket): boolean {
  if (S().credentialAttempt !== ticket.attempt || S().cancelEpoch !== ticket.cancelEpoch) return false;
  getScope().requestGuard?.assertCurrent();
  ticket.assertWritable?.();
  return true;
}

function assertTicket(ticket: CredentialTicket): void {
  if (!confirmTicket(ticket)) throw TICKET_STALE;
}

export function cancelPendingCredentialWork(): void {
  S().cancelEpoch += 1;
}

async function sdkReadyFor(ticket: CredentialTicket): Promise<boolean> {
  if (!confirmTicket(ticket)) return false;
  await loadFeishuSdk();
  return confirmTicket(ticket);
}

function persistReplacementOwner(ownerOpenId: string): void {
  const ownerWritten = storage.writeOwnerOpenId(ownerOpenId);
  if (!ownerWritten) {
    throw new Error('[OWNER_PERSIST_FAILED] Failed to persist IM bot owner');
  }
  ownerGuard.loadFromDisk();
}

export function reconnectSavedCredentials(assertWritable?: () => void): Promise<{
  verdict: 'connected' | 'conflict' | 'error';
}> {
  return reconnectWithTicket(openCredentialTicket(assertWritable));
}

async function reconnectWithTicket(
  ticket: CredentialTicket,
  beforeReconnect: () => void = () => {},
): Promise<{ verdict: 'connected' | 'conflict' | 'error' }> {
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
    ...(ticket.assertWritable ? { assertWritable: () => assertTicket(ticket) } : {}),
  });
  if (ticket.assertWritable) {
    if (!(await sdkReadyFor(ticket))) return { verdict: 'error' };
    let start: ReturnType<typeof startSaved> | undefined;
    try {
      await wsClient.stop({
        ...stopOptions,
        beforeTeardown() {
          assertTicket(ticket);
          beforeReconnect();
        },
        afterTeardown() { start = startSaved(); },
      });
    } catch (error) {
      if (error === TICKET_STALE) return { verdict: 'error' };
      throw error;
    }
    return { verdict: await start! };
  }
  beforeReconnect();
  await wsClient.stop(stopOptions);
  if (!confirmTicket(ticket)) return { verdict: 'error' };
  return { verdict: await startSaved() };
}

async function pollRegistrationInBackground(
  runId: number,
  deviceCode: string,
  interval: number,
  expiresIn: number,
  accountScope: CapturedAccountScope,
  assertWritable?: () => void,
  assertRollback?: () => void,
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
      let attempt = 0;
      const canClearRollback = () => {
        const guard = assertRollback ?? assertWritable;
        if (!guard) return true;
        try { guard(); return true; } catch { return false; }
      };
      const isOurAttempt = () =>
        attempt > 0 && S().credentialAttempt === attempt && storage.readCredentials()?.appId === success.clientId;
      try {
        if (!assertWritable) {
          if (runId !== S().registrationRunId || !isAccountScopeCurrent(accountScope)) return;
          const credentialAttempt = S().credentialAttempt;
          const cancelEpoch = S().cancelEpoch;
          await loadFeishuSdk();
          if (
            runId !== S().registrationRunId ||
            S().credentialAttempt !== credentialAttempt ||
            S().cancelEpoch !== cancelEpoch
          ) return;
          if (!isAccountScopeCurrent(accountScope)) return;
          getScope().requestGuard?.assertCurrent();
        }
        const saved = await runInAccountScope(accountScope, async () => {
          const writable = () => {
            if (runId !== S().registrationRunId) {
              throw new Error('[IM_NOT_READY] Feishu registration cancelled');
            }
            if (!isAccountScopeCurrent(accountScope)) throw new Error('[IM_NOT_READY] IM account changed during registration');
            getScope().requestGuard?.assertCurrent();
            assertWritable?.();
          };
          if (runId !== S().registrationRunId) return null;
          try { writable(); } catch { return null; }
          const saving = saveAndConnect(success.clientId, success.clientSecret, service, {
            replacementOwnerOpenId: success.ownerOpenId,
            ...(assertWritable ? { assertWritable: writable } : {}),
          });
          attempt = S().credentialAttempt;
          return saving;
        });
        if (saved === null) return;
        verdict = saved.verdict;
      } catch (err) {
        if (runId !== S().registrationRunId) {
          await rollbackCancelledRegistration(accountScope, isOurAttempt, canClearRollback);
          return;
        }
        if (!isAccountScopeCurrent(accountScope)) return;
        const error = err instanceof Error ? err.message : String(err);
        broadcast('feishuBot:registration-status', {
          status: 'error',
          runId,
          error,
        });
        return;
      }
      if (runId !== S().registrationRunId) {
        await rollbackCancelledRegistration(accountScope, isOurAttempt, canClearRollback);
        return;
      }
      if (verdict === 'error') {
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

async function rollbackCancelledRegistration(
  accountScope: CapturedAccountScope,
  ours: () => boolean,
  canClearStorage: () => boolean = () => true,
): Promise<void> {
  const canPersistClear = () =>
    isAccountScopeCurrent(accountScope) && ours() && canClearStorage();
  try {
    await runInAccountScope(accountScope, async () => {
      if (!isAccountScopeCurrent(accountScope) || !ours()) return;
      await wsClient.stop({
        reason: 'registration-cancelled',
        clearOwnerBeforeIdle: false,
        discardPendingTopicLeases: true,
        announceOffline: false,
      });
      if (!canPersistClear()) return;
      ownerGuard.clear();
      outbound.forgetBoundAccount();
      storage.clearAll();
      wsClient.emitRendererStatus();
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
  const clearBinding = () => {
    outbound.forgetBoundAccount();
    storage.clearAll();
  };
  if (assertWritable) {
    return wsClient.stop({
      ...stopOptions,
      beforeTeardown() { assertWritable(); S().credentialAttempt += 1; cancelAppRegistration(); },
      afterTeardown: clearBinding,
    });
  }
  S().credentialAttempt += 1;
  cancelAppRegistration();
  await wsClient.stop(stopOptions);
  clearBinding();
}
