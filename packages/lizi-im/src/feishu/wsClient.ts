import type * as Lark from '@larksuiteoapi/node-sdk';
import { getFeishuSdk, loadFeishuSdk } from './sdk.js';
import { ConnectionRetry } from '../connectionRetry.js';

import { ConflictDetector } from './conflictDetector.js';
import { feishuEvents } from './events.js';
import * as outbound from './outbound.js';
import * as ownerGuard from './ownerGuard.js';
import * as storage from './storage.js';
import { parseIncoming } from './incomingContent.js';
import { downloadAttachments } from './attachmentDownloader.js';
import { readTaskCardAction } from './taskCardAction.js';
import { parseCardAction } from './cardActionParser.js';
import { encodeLaneUserId, isFeishuMessageId, isFeishuTopicId } from './codec.js';
import { coordinateDualDelivery, logicalSendKey, resetDualDeliveryForTest } from './dualDelivery.js';
import { bindScope, getLog, getScope, runInScope, scopeSlot } from './moduleScope.js';
import { createFeishuRestHttp } from './restHttp.js';
import { messages as transportMessages } from './messages.js';
import type { IMMessageEvent } from '../types.js';
import type { BotCredentials, FeishuConnectionStatus } from './internal-types.js';

const ws_SLOT = Symbol('feishu.ws');
class DirectTopicUnavailableError extends Error {}

function createWsState() {
  return {
    client: null as Lark.WSClient | null,
    detector: null as ConflictDetector | null,
    currentBotAppId: null as string | null,
    currentService: null as BotCredentials['service'] | null,
    pendingStartAccount: null as Pick<BotCredentials, 'appId' | 'service'> | null,
    resumeKey: null as string | null,
    topicLeaseDiscardThroughGeneration: 0,
    currentStatus: 'idle' as FeishuConnectionStatus,
    currentError: undefined as string | undefined,
    connectionRetry: new ConnectionRetry(),
    botOpenIdRetry: new ConnectionRetry(),
    retryStart: null as (() => void) | null,
    acceptingInbound: false,
    lifecycleGeneration: 0,
    conflictTransitionGeneration: null as number | null,
    lifecycleAnnouncementEnabled: true,
    pendingOfflineNoticeOwner: null as string | null,
    botOpenId: null as string | null,
    strangerNoticeAt: new Map<string, number>(),
    inboundInFlight: new Map<string, { generation: number; processing?: Promise<void> }>(),
    seenInboundMessages: new Map<string, number>(),
  };
}
const S = () => scopeSlot(ws_SLOT, createWsState);
class FeishuInboundAdmissionError extends Error {
  constructor() { super('Feishu durable inbox admission failed'); }
}
const STRANGER_NOTICE_COOLDOWN_MS = 60_000;
const DIAGNOSTIC_MESSAGE_TYPES = new Set([
  'text', 'post', 'image', 'file', 'media', 'audio', 'interactive', 'card',
  'sticker', 'location', 'share_chat', 'share_user', 'merge_forward', 'system',
]);

function shouldAbandonTopicLease(
  botAppId: string,
  service: BotCredentials['service'],
  generation: number,
): boolean {
  if (generation <= S().topicLeaseDiscardThroughGeneration) return true;
  const pendingAccount = S().pendingStartAccount;
  if (pendingAccount) {
    return pendingAccount.appId !== botAppId || pendingAccount.service !== service;
  }
  return (
    S().currentBotAppId !== null &&
    (S().currentBotAppId !== botAppId || S().currentService !== service)
  );
}

const INBOUND_DEDUPE_TTL_MS = 10 * 60_000;
const INBOUND_DEDUPE_MAX_ENTRIES = 1_000;

function claimInboundMessage(appId: string, messageId: string): boolean {
  const key = `${appId}:${messageId}`;
  const now = Date.now();
  const seenAt = S().seenInboundMessages.get(key);
  if (seenAt !== undefined && now - seenAt < INBOUND_DEDUPE_TTL_MS) return false;
  S().seenInboundMessages.delete(key);
  S().seenInboundMessages.set(key, now);
  for (const [k, ts] of S().seenInboundMessages) {
    const withinBudget = S().seenInboundMessages.size <= INBOUND_DEDUPE_MAX_ENTRIES;
    if (withinBudget && now - ts < INBOUND_DEDUPE_TTL_MS) break;
    if (k === key) continue;
    S().seenInboundMessages.delete(k);
  }
  return true;
}

function releaseInboundClaim(appId: string, messageId: string): void {
  S().seenInboundMessages.delete(`${appId}:${messageId}`);
}

function abandonInboundTurn(botAppId: string, messageId: string): void {
  releaseInboundClaim(botAppId, messageId);
}

export function resetInboundDedupeForTest(): void {
  S().seenInboundMessages.clear();
  resetDualDeliveryForTest();
}

const DEFAULT_OFFLINE_ANNOUNCE_TIMEOUT_MS = 1500;
export const QUIT_OFFLINE_ANNOUNCE_TIMEOUT_MS = 4500;

const FEISHU_WS_PING_TIMEOUT_SECONDS = 15;
const FEISHU_WS_MIN_PING_INTERVAL_MS = 20_000;
const FEISHU_WS_MAX_PING_INTERVAL_MS = 30_000;
const FEISHU_WS_MIN_RECONNECT_INTERVAL_MS = 5_000;
const FEISHU_WS_MAX_RECONNECT_INTERVAL_MS = 15_000;
const FEISHU_WS_MAX_RECONNECT_NONCE_MS = 5_000;

interface SdkWsTimingPatch {
  pingInterval?: number;
  reconnectInterval?: number;
  reconnectNonce?: number;
  [key: string]: unknown;
}

interface SdkWsConfigHandle {
  getWS?: () => SdkWsTimingPatch | undefined;
  updateWs?: (patch: SdkWsTimingPatch) => void;
}

function clampPositiveMs(value: unknown, minMs: number, maxMs: number, fallbackMs: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallbackMs;
  return Math.min(maxMs, Math.max(minMs, Math.round(value)));
}

function clampNonNegativeMs(value: unknown, maxMs: number, fallbackMs: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallbackMs;
  return Math.min(maxMs, Math.round(value));
}

export function clampFeishuWsConfigPatch(patch: SdkWsTimingPatch): SdkWsTimingPatch {
  const next: SdkWsTimingPatch = { ...patch };
  if ('pingInterval' in next) {
    next.pingInterval = clampPositiveMs(
      next.pingInterval,
      FEISHU_WS_MIN_PING_INTERVAL_MS,
      FEISHU_WS_MAX_PING_INTERVAL_MS,
      FEISHU_WS_MAX_PING_INTERVAL_MS,
    );
  }
  if ('reconnectInterval' in next) {
    next.reconnectInterval = clampPositiveMs(
      next.reconnectInterval,
      FEISHU_WS_MIN_RECONNECT_INTERVAL_MS,
      FEISHU_WS_MAX_RECONNECT_INTERVAL_MS,
      FEISHU_WS_MAX_RECONNECT_INTERVAL_MS,
    );
  }
  if ('reconnectNonce' in next) {
    next.reconnectNonce = clampNonNegativeMs(
      next.reconnectNonce,
      FEISHU_WS_MAX_RECONNECT_NONCE_MS,
      FEISHU_WS_MAX_RECONNECT_NONCE_MS,
    );
  }
  return next;
}

function bindBoundedWsTimings(client: Lark.WSClient): void {
  const wsConfig = (client as unknown as { wsConfig?: SdkWsConfigHandle }).wsConfig;
  if (!wsConfig || typeof wsConfig.updateWs !== 'function') return;
  const rawUpdateWs = wsConfig.updateWs.bind(wsConfig);
  wsConfig.updateWs = (patch: SdkWsTimingPatch) => {
    rawUpdateWs(clampFeishuWsConfigPatch(patch));
  };
  const current = typeof wsConfig.getWS === 'function' ? wsConfig.getWS() : undefined;
  rawUpdateWs(
    clampFeishuWsConfigPatch({
      pingInterval: current?.pingInterval,
      reconnectInterval: current?.reconnectInterval,
      reconnectNonce: current?.reconnectNonce,
    }),
  );
}

export function emitRendererStatus(): void {
  feishuEvents.emit('status', {
    status: S().currentStatus,
    error: S().currentError,
    botAppId: S().currentBotAppId,
    ownerOpenId: ownerGuard.firstAllowed() ?? storage.readOwnerOpenId(),
  });
}

function setStatus(status: FeishuConnectionStatus, error?: string): void {
  S().currentStatus = status;
  S().currentError = error;
  if (status === 'connected') {
    S().resumeKey = null;
    outbound.retireOtherAccountCards();
  }
  emitRendererStatus();
  feishuEvents.emit('imStatus', toImStatus(status, error));
}

function currentAccountKey(): string | null {
  return S().currentBotAppId ? `${S().currentService}:${S().currentBotAppId}` : null;
}

function toImStatus(s: FeishuConnectionStatus, error?: string) {
  const resumable = S().resumeKey ? { resumeKey: S().resumeKey! } : {};
  if (s === 'idle') return { kind: 'idle' as const, ...resumable };
  if (s === 'testing' || s === 'reconnecting') return { kind: 'connecting' as const };
  if (s === 'connected') {
    return { kind: 'connected' as const, appId: S().currentBotAppId ?? '', resumeKey: currentAccountKey() ?? undefined };
  }
  if (s === 'conflict') return { kind: 'conflict' as const, appId: S().currentBotAppId ?? '', ...resumable };
  return { kind: 'error' as const, reason: error ?? 'unknown', ...resumable };
}

function trackResumableStop(reason: string | undefined): void {
  if (reason === 'manual-reconnect' || reason === 'credentials-replaced') S().resumeKey ??= currentAccountKey();
  else if (reason !== 'connection-conflict' && !reason?.endsWith(':replace-existing-client')) S().resumeKey = null;
}

export function getCurrentStatus(): FeishuConnectionStatus {
  return S().currentStatus;
}

export function getCurrentError(): string | undefined {
  return S().currentError;
}

export function getCurrentBotAppId(): string | null {
  return S().currentBotAppId;
}

export function setLifecycleAnnouncement(enabled: boolean): void {
  S().lifecycleAnnouncementEnabled = enabled;
  if (!enabled) S().pendingOfflineNoticeOwner = null;
  getLog().info(`[feishu/wsClient] lifecycleAnnouncement set to ${enabled}`);
}

async function fetchBotOpenId(generation = S().lifecycleGeneration, appId = S().currentBotAppId): Promise<void> {
  if (!appId || !isActiveConnection(generation, appId)) return;
  const log = getLog();
  const c = outbound.getBoundClient();
  if (!c) return;
  const retry = () => {
    if (!isActiveConnection(generation, appId)) return;
    S().botOpenIdRetry.schedule(() => {
      if (isActiveConnection(generation, appId)) void fetchBotOpenId(generation, appId);
    });
  };
  try {
    const res = await c.request<{ bot?: { open_id?: string } }>({
      method: 'GET',
      url: '/open-apis/bot/v3/info',
    });
    const openId = res?.bot?.open_id;
    if (typeof openId === 'string' && openId) {
      if (!isActiveConnection(generation, appId)) return;
      S().botOpenId = openId;
      S().botOpenIdRetry.reset();
      log.info(`[feishu/wsClient] bot open_id resolved ...${openId.slice(-8)}`);
    } else {
      log.warn('[feishu/wsClient] bot/v3/info returned no open_id (reason=no_open_id)');
      retry();
    }
  } catch (err) {
    if (!isActiveConnection(generation, appId)) return;
    const reason = err instanceof Error && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : 'request_failed';
    log.warn(`[feishu/wsClient] fetchBotOpenId failed (reason=${reason})`);
    retry();
  }
}

export function setBotOpenIdForTest(openId: string | null): void {
  S().botOpenId = openId;
}

const FEISHU_CONFLICT_ERROR = 'exceed_conn_limit';

function isConflictSignal(message: string): boolean {
  const normalized = message.toLowerCase();
  return normalized.includes('1000040350') || normalized.includes('exceed_conn_limit');
}

function isAuthFailureSignal(message: string): boolean {
  const normalized = message.toLowerCase();
  return /code=514\b/.test(normalized) || normalized.includes('auth_failed');
}

function isRetryableSignal(message: string): boolean {
  const normalized = message.toLowerCase();
  return normalized.includes('system busy') ||
    /code\s*[=:]\s*1\b/.test(normalized) ||
    /\bcode\s*=\s*403\b/.test(normalized) ||
    /(?:status|http)\s*[=:]?\s*403\b/.test(normalized) ||
    normalized.includes('websocket reconnect exhausted') ||
    normalized.includes('socket closed') || normalized.includes('socket error') ||
    normalized.includes('socket hang up') || normalized.includes('network') ||
    normalized.includes('timeout') || normalized.includes('timed out') ||
    normalized.includes('unable to connect') || normalized.includes('connect etimeout');
}

function isActiveConnection(generation: number, appId: string): boolean {
  return (
    S().acceptingInbound && S().lifecycleGeneration === generation && S().currentBotAppId === appId
  );
}

async function transitionToConflict(generation: number, appId: string): Promise<void> {
  if (S().conflictTransitionGeneration === generation || !isActiveConnection(generation, appId)) {
    return;
  }

  S().conflictTransitionGeneration = generation;
  setStatus('conflict', transportMessages.connection.conflict);
  await stop({
    keepStatus: true,
    announceOffline: false,
    reason: 'connection-conflict',
  });
  feishuEvents.emit('conflict', { appId });
}

function handleReadySignal(
  activeDetector: ConflictDetector,
  generation: number,
  appId: string,
): void {
  if (!isActiveConnection(generation, appId)) return;
  activeDetector.markReady();
  if (activeDetector.getVerdict()?.kind !== 'conflict' && S().currentStatus !== 'connected') {
    S().connectionRetry.reset();
    setStatus('connected');
    void fetchBotOpenId(generation, appId);
  }
}

function handleReconnectingSignal(
  activeDetector: ConflictDetector,
  generation: number,
  appId: string,
): void {
  if (!isActiveConnection(generation, appId)) return;
  activeDetector.markReconnecting();
  if (
    activeDetector.getVerdict()?.kind !== 'conflict' &&
    (S().currentStatus === 'connected' || S().currentStatus === 'error')
  ) {
    setStatus('reconnecting');
  }
}

function handleReconnectedSignal(
  activeDetector: ConflictDetector,
  generation: number,
  appId: string,
): void {
  handleReadySignal(activeDetector, generation, appId);
}

function handleErrorSignal(
  error: Error,
  activeDetector: ConflictDetector,
  generation: number,
  appId: string,
): void {
  if (!isActiveConnection(generation, appId)) return;
  if (isConflictSignal(error.message)) {
    if (!activeDetector.markConflict() && activeDetector.getVerdict()?.kind !== 'conflict') {
      void transitionToConflict(generation, appId);
    }
    return;
  }
  activeDetector.markError(error);
  setStatus('error', error.message);
  if (!isAuthFailureSignal(error.message) && isRetryableSignal(error.message) && S().retryStart) {
    S().connectionRetry.schedule(S().retryStart!);
  }
}

interface SdkLogger {
  trace: (...msg: unknown[]) => void | Promise<void>;
  debug: (...msg: unknown[]) => void | Promise<void>;
  info: (...msg: unknown[]) => void | Promise<void>;
  warn: (...msg: unknown[]) => void | Promise<void>;
  error: (...msg: unknown[]) => void | Promise<void>;
}

function makeCapturingLogger(
  activeDetector: ConflictDetector,
  generation: number,
  appId: string,
): SdkLogger {
  const log = getLog();
  return {
    trace: () => {},
    debug: () => {},
    info: (...args: unknown[]) => {
      const msg = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
      log.debug('[feishu/sdk-info]', msg);
      if (!isActiveConnection(generation, appId)) return;
      if (msg.includes('ws client ready')) {
        const state = S().client?.getConnectionStatus?.().state;
        if (state && state !== 'connected') return;
        handleReadySignal(activeDetector, generation, appId);
      } else if (msg.includes('reconnect success')) {
        handleReconnectedSignal(activeDetector, generation, appId);
      } else if (msg.includes('reconnect') && !msg.includes('success')) {
        handleReconnectingSignal(activeDetector, generation, appId);
      } else if (msg.includes('unable to connect to the server')) {
        activeDetector.markError(new Error('unable to connect after retries'));
        setStatus('error', transportMessages.connection.unreachable);
      }
    },
    warn: (...args: unknown[]) => {
      const msg = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
      log.warn('[feishu/sdk-warn]', msg);
    },
    error: (...args: unknown[]) => {
      const msg = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
      log.error('[feishu/sdk-error]', msg);
      if (!isActiveConnection(generation, appId)) return;
      if (isConflictSignal(msg)) {
        handleErrorSignal(new Error(FEISHU_CONFLICT_ERROR), activeDetector, generation, appId);
        return;
      }
      if (msg.includes('code: 514')) {
        activeDetector.markError(new Error(transportMessages.connection.authFailedDetail));
        setStatus('error', transportMessages.connection.authFailed);
      }
    },
  };
}

export async function start(
  creds: BotCredentials,
  opts: StartOptions = {},
): Promise<'connected' | 'conflict' | 'error'> {
  const scope = getScope();
  const checkCurrent = () => {
    scope.requestGuard?.assertCurrent();
    opts.assertWritable?.();
  };
  checkCurrent();
  const log = getLog();
  log.info(
    `[feishu/wsClient] start requested reason=${opts.reason ?? 'unspecified'} announceLifecycle=${opts.announceLifecycle === false ? 'no' : 'yes'}`,
  );
  const pendingAccount = { appId: creds.appId, service: creds.service };
  S().pendingStartAccount = pendingAccount;
  let sdk = getFeishuSdk();
  try {
    if (!sdk) {
      const generation = S().lifecycleGeneration;
      sdk = await loadFeishuSdk();
      if (S().pendingStartAccount !== pendingAccount) return 'error';
      if (S().lifecycleGeneration !== generation) {
        S().pendingStartAccount = null;
        return 'error';
      }
      checkCurrent();
    }
    if (S().client) {
      await stop({
        announceOffline: opts.announceLifecycle !== false,
        reason: `${opts.reason ?? 'start'}:replace-existing-client`,
      });
      if (S().pendingStartAccount !== pendingAccount) return 'error';
    }
    checkCurrent();
  } catch (err) {
    if (S().pendingStartAccount === pendingAccount) S().pendingStartAccount = null;
    throw err;
  }

  const startedGeneration = ++S().lifecycleGeneration;
  S().acceptingInbound = true;
  S().currentBotAppId = creds.appId;
  S().currentService = creds.service;
  if (S().pendingStartAccount === pendingAccount) S().pendingStartAccount = null;
  setStatus('testing');

  const startDetector = new ConflictDetector({
    readyTimeoutMs: 8000,
    reconnectThreshold: 2,
  });
  S().detector = startDetector;

  const bound = <A extends unknown[], R>(fn: (...args: A) => R) => bindScope(scope, fn);
  const sdkLogger = makeCapturingLogger(startDetector, startedGeneration, creds.appId);
  const httpInstance = scope.redactRestErrors || scope.requestGuard
    ? createFeishuRestHttp(
        sdk.defaultHttpInstance as unknown as Lark.HttpInstance,
        { redactRestErrors: scope.redactRestErrors, requestGuard: scope.requestGuard },
      )
    : undefined;
  const client = new sdk.WSClient({
    appId: creds.appId,
    appSecret: creds.appSecret,
    domain: creds.service === 'lark' ? sdk.Domain.Lark : sdk.Domain.Feishu,
    ...(httpInstance && { httpInstance }),
    loggerLevel: sdk.LoggerLevel.info,
    autoReconnect: true,
    wsConfig: {
      pingTimeout: FEISHU_WS_PING_TIMEOUT_SECONDS,
    },
    logger: {
      trace: bound(sdkLogger.trace),
      debug: bound(sdkLogger.debug),
      info: bound(sdkLogger.info),
      warn: bound(sdkLogger.warn),
      error: bound(sdkLogger.error),
    },
    onReady: bound(() => {
      handleReadySignal(startDetector, startedGeneration, creds.appId);
    }),
    onError: bound((error) => {
      handleErrorSignal(error, startDetector, startedGeneration, creds.appId);
    }),
    onReconnecting: bound(() => {
      handleReconnectingSignal(startDetector, startedGeneration, creds.appId);
    }),
    onReconnected: bound(() => {
      handleReconnectedSignal(startDetector, startedGeneration, creds.appId);
    }),
  });
  bindBoundedWsTimings(client);
  S().client = client;

  outbound.bindClient(creds);

  const eventDispatcher = new sdk.EventDispatcher({}).register({
    'im.message.receive_v1': async (data: unknown) => {
      await runInScope(scope, async () => {
        try {
          await handleIncomingMessage(
            creds.appId,
            creds.service,
            startedGeneration,
            data as RawMessageEvent,
          );
        } catch (err) {
          if (err instanceof DirectTopicUnavailableError) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          log.error('[feishu/wsClient] handleIncomingMessage threw:', msg);
          if (err instanceof FeishuInboundAdmissionError) throw err;
        }
      });
    },
    'card.action.trigger': (data: unknown) => runInScope(scope, () => handleCardAction(data, startedGeneration, creds.appId)),
    'card.action.trigger_v1': (data: unknown) => runInScope(scope, () => handleCardAction(data, startedGeneration, creds.appId)),
  });

  const onStartFailure = bound((err: unknown) => {
    if (!isActiveConnection(startedGeneration, creds.appId)) return;
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[feishu/wsClient] start threw: ${msg}`);
    setStatus('error', msg);
    startDetector.markError(err instanceof Error ? err : new Error(msg));
    if (S().retryStart) S().connectionRetry.schedule(S().retryStart!);
  });
  const startSdk = bound(() => {
    if (!isActiveConnection(startedGeneration, creds.appId)) return;
    try {
      void Promise.resolve(client.start({ eventDispatcher })).catch(onStartFailure);
    } catch (err) {
      onStartFailure(err);
    }
  });
  S().retryStart = bound(() => {
    if (!isActiveConnection(startedGeneration, creds.appId)) return;
    setStatus('reconnecting');
    startSdk();
  });
  startSdk();

  const verdict = await startDetector.waitForVerdict();
  if (S().detector === startDetector) S().detector = null;

  if (!S().acceptingInbound || S().lifecycleGeneration !== startedGeneration) {
    log.info('[feishu/wsClient] ignore stale start verdict after stop');
    return 'error';
  }

  const currentVerdict =
    S().currentStatus === 'connected' ? { kind: 'connected' as const } : verdict;
  switch (currentVerdict.kind) {
    case 'connected':
      if (S().currentStatus !== 'connected') setStatus('connected');
      if (opts.announceLifecycle !== false) {
        void announceLifecycle('online');
      } else {
        log.info('[feishu/wsClient] online announcement suppressed for transport restart');
      }
      return 'connected';
    case 'conflict':
      await transitionToConflict(startedGeneration, creds.appId);
      return 'conflict';
    case 'error':
      setStatus('error', currentVerdict.message);
      return 'error';
  }
}

interface StartOptions {
  announceLifecycle?: boolean;
  reason?: string;
  assertWritable?: () => void;
}

type ClosingSocket = { readyState: number };
interface StrictClose {
  original?: ClosingSocket;
  uncertain?: boolean;
  attempt?: Promise<() => void>;
}
const strictCloses = new WeakMap<Lark.WSClient, StrictClose>();

function unconfirmed(): never { throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED'); }

async function closeAndConfirm(client: Lark.WSClient, state: StrictClose) {
  const sdk = client as unknown as {
    isConnecting?: boolean;
    wsConfig?: { getWSInstance?(): ClosingSocket | null | undefined };
  };
  const observe = () => {
    if (typeof sdk.wsConfig?.getWSInstance !== 'function') unconfirmed();
    return sdk.wsConfig.getWSInstance();
  };
  if (state.uncertain) unconfirmed();
  state.uncertain = true;
  const before = observe();
  if (before && state.original && before !== state.original) unconfirmed();
  state.original ??= before ?? undefined;
  const stable = sdk.isConnecting === false;
  const verify = () => {
    state.uncertain = true;
    if (!stable || sdk.isConnecting !== false || observe() != null) unconfirmed();
    state.uncertain = false;
  };
  try { client.close({ force: true }); }
  catch (error) {
    const remaining = observe();
    if (stable && sdk.isConnecting === false && (remaining == null || remaining === before)) state.uncertain = false;
    throw error;
  }
  verify();
  const socket = state.original;
  if (socket) {
    const deadline = performance.now() + 15_000;
    while (socket.readyState !== 3) {
      if (socket.readyState !== 2 || performance.now() >= deadline) unconfirmed();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  return verify;
}

async function strictClose(client: Lark.WSClient) {
  const state: StrictClose = strictCloses.get(client) ?? {};
  strictCloses.set(client, state);
  const attempt = state.attempt ??= closeAndConfirm(client, state);
  try { return await attempt; }
  finally { if (state.attempt === attempt) state.attempt = undefined; }
}

interface StopOptions {
  requireClosed?: boolean;
  keepStatus?: boolean;
  offlineTimeoutMs?: number;
  announceOffline?: boolean;
  clearOwnerBeforeIdle?: boolean;
  beforeTeardown?: () => void;
  afterTeardown?: () => void;
  nextAccount?: Pick<BotCredentials, 'appId' | 'service'>;
  discardPendingTopicLeases?: boolean;
  reason?: string;
}

export async function stop(opts: StopOptions = {}): Promise<void> {
  const pendingAccount = opts.nextAccount
    ? { appId: opts.nextAccount.appId, service: opts.nextAccount.service }
    : null;
  try {
    opts.beforeTeardown?.();
    if (opts.discardPendingTopicLeases) S().pendingStartAccount = null;
    else if (pendingAccount) S().pendingStartAccount = pendingAccount;
    await stopCurrentClient(opts);
  } catch (err) {
    if (pendingAccount && S().pendingStartAccount === pendingAccount) S().pendingStartAccount = null;
    throw err;
  }
}

async function stopCurrentClient(opts: StopOptions): Promise<void> {
  const log = getLog();
  S().connectionRetry.reset();
  S().botOpenIdRetry.reset();
  S().retryStart = null;
  if (opts.discardPendingTopicLeases) {
    S().topicLeaseDiscardThroughGeneration = Math.max(
      S().topicLeaseDiscardThroughGeneration,
      S().lifecycleGeneration,
    );
  }
  S().acceptingInbound = false;
  S().lifecycleGeneration += 1;
  log.info(
    `[feishu/wsClient] stop requested reason=${opts.reason ?? 'unspecified'} status=${S().currentStatus} hasClient=${S().client ? 'yes' : 'no'} keepStatus=${opts.keepStatus ? 'yes' : 'no'} announceOffline=${opts.announceOffline === false ? 'no' : 'yes'} offlineTimeoutMs=${opts.offlineTimeoutMs ?? DEFAULT_OFFLINE_ANNOUNCE_TIMEOUT_MS}`,
  );
  if (
    opts.announceOffline !== false &&
    S().client &&
    (S().currentStatus === 'connected' || S().currentStatus === 'reconnecting')
  ) {
    const announcement = announceOfflineWithTimeout(opts.offlineTimeoutMs ?? DEFAULT_OFFLINE_ANNOUNCE_TIMEOUT_MS);
    if (!opts.beforeTeardown) await announcement;
  } else {
    log.info(
      `[feishu/wsClient] offline announcement skipped status=${S().currentStatus} hasClient=${S().client ? 'yes' : 'no'}`,
    );
  }
  const closingClient = S().client;
  if (closingClient) {
    try {
      log.info('[feishu/wsClient] closing WS client');
      if (opts.requireClosed) {
        const verify = await strictClose(closingClient);
        verify();
        if (S().client !== closingClient) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      } else closingClient.close({ force: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[feishu/wsClient] close threw: ${msg}`);
      throw err;
    }
    S().client = null;
  }
  const abandonedDetector = S().detector;
  if (abandonedDetector) {
    abandonedDetector.abandon();
    S().detector = null;
  }
  S().botOpenId = null;
  S().strangerNoticeAt.clear();
  for (const key of S().inboundInFlight.keys()) {
    S().seenInboundMessages.delete(key);
  }
  S().inboundInFlight.clear();
  trackResumableStop(opts.reason);
  outbound.unbindClient({ keepQuestions: S().resumeKey !== null });
  if (opts.clearOwnerBeforeIdle) {
    S().pendingOfflineNoticeOwner = null;
    ownerGuard.clear();
  }
  if (!opts.keepStatus) {
    S().currentBotAppId = null;
    S().currentService = null;
    setStatus('idle');
  }
  opts.afterTeardown?.();
}

async function announceOfflineWithTimeout(timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      announceLifecycle('offline'),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          getLog().warn(`[feishu/wsClient] offline announcement timed out after ${timeoutMs}ms`);
          resolve();
        }, timeoutMs);
      }),
    ]);
  } catch {
    getLog().warn('[feishu/wsClient] offline announcement failed');
  } finally {
    clearTimeout(timer);
  }
}

async function announceLifecycle(phase: 'online' | 'offline'): Promise<void> {
  const log = getLog();

  if (getScope().shouldAnnounceLifecycle?.() === false) {
    log.info(
      `[feishu/wsClient] announceLifecycle ${phase}: suppressed for secondary instance`,
    );
    return;
  }

  const owner = ownerGuard.firstAllowed();
  if (!owner) {
    log.info(`[feishu/wsClient] announceLifecycle ${phase}: no owner whitelisted, skip`);
    return;
  }

  if (!S().lifecycleAnnouncementEnabled) {
    log.info(`[feishu/wsClient] announceLifecycle ${phase}: message suppressed by setting`);
    return;
  }

  if (phase === 'offline') S().pendingOfflineNoticeOwner = owner;

  const text =
    phase === 'online' ? transportMessages.lifecycle.online : transportMessages.lifecycle.offline;
  try {
    log.info(`[feishu/wsClient] announceLifecycle ${phase}: sending to ...${owner.slice(-8)}`);
    const res = await (phase === 'offline' ? outbound.sendDirectText(owner, text) : outbound.sendText(owner, text));
    log.info(
      `[feishu/wsClient] announceLifecycle ${phase}: sent messageId=...${res.messageId.slice(-8)}`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[feishu/wsClient] announceLifecycle ${phase} failed: ${msg}`);
  }
}

interface RawMessageEvent {
  sender?: { sender_id?: { open_id?: string } };
  message?: {
    message_id?: string;
    root_id?: string;
    parent_id?: string;
    create_time?: string;
    chat_id?: string;
    thread_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    mentions?: Array<{
      key: string;
      id?: { open_id?: string };
      name?: string;
    }>;
  };
}

function sanitizeMentionName(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .trim()
    .slice(0, 64);
}

function resolveMentionPlaceholders(
  text: string,
  mentions: NonNullable<NonNullable<RawMessageEvent['message']>['mentions']>,
  selfOpenId: string,
): string {
  let out = text;
  for (const mention of mentions) {
    if (!mention.key) continue;
    const isSelf = mention.id?.open_id === selfOpenId;
    const safeName = sanitizeMentionName(mention.name ?? "");
    const replacement = isSelf ? '' : `@${safeName || 'user'}`;
    out = out.split(mention.key).join(replacement);
  }
  out = out.replace(/[ \t]{2,}/g, ' ').trim();
  return out;
}

function mentionsSelf(
  mentions: NonNullable<RawMessageEvent['message']>['mentions'],
  selfOpenId: string | null,
): boolean {
  if (!selfOpenId || !mentions) return false;
  return mentions.some((m) => m.id?.open_id === selfOpenId);
}

async function handleIncomingMessage(
  botAppId: string,
  service: BotCredentials['service'],
  generation: number,
  data: RawMessageEvent,
): Promise<void> {
  const log = getLog();
  if (!isActiveConnection(generation, botAppId)) {
    log.info('[feishu/wsClient] drop inbound message while connection is stopping');
    return;
  }
  if (!data?.message || !data?.sender) {
    log.warn(
      `[feishu/wsClient] DROP early: hasMessage=${!!data?.message} hasSender=${!!data?.sender}`,
    );
    return;
  }

  const chatType = data.message.chat_type;
  if (chatType !== 'p2p' && chatType !== 'group') {
    log.info(`[feishu/wsClient] drop unsupported chat_type=${chatType}`);
    return;
  }
  const isGroup = chatType === 'group';

  const senderOpenId = data.sender.sender_id?.open_id;
  const messageId = data.message.message_id;
  const chatId = data.message.chat_id;
  if (!senderOpenId || !messageId || !chatId) return;

  const key = `${botAppId}:${messageId}`;
  if (!claimInboundMessage(botAppId, messageId)) {
    if (getScope().admitInbound)
      await S().inboundInFlight.get(key)?.processing;
    log.info(
      `[feishu/wsClient] drop duplicate inbound message ...${messageId.slice(-8)} ` +
        '(feishu re-push; already handled)',
    );
    return;
  }

  const { thread_id: threadId, root_id: rootId, parent_id: parentId, message_type: messageType = '' } = data.message;
  const mentionedBot = isGroup && mentionsSelf(data.message.mentions, S().botOpenId);
  let dispatched = false;
  const processing = Promise.resolve()
    .then(() => processClaimedMessage(botAppId, service, generation, data, {
      messageId, chatId, isGroup, senderOpenId, mentionedBot,
    }))
    .then((result) => { dispatched = result === true; });
  S().inboundInFlight.set(key, { generation, processing });
  try {
    await processing;
  } finally {
    const entry = S().inboundInFlight.get(`${botAppId}:${messageId}`);
    if (entry?.generation === generation) S().inboundInFlight.delete(`${botAppId}:${messageId}`);
    if (isGroup && !threadId && (rootId || parentId)) {
      log.info('feishu_topic_evidence_missing_thread_id', {
        has_root: Boolean(rootId),
        has_parent: Boolean(parentId),
        root_eq_parent: Boolean(rootId) && rootId === parentId,
        message_type: DIAGNOSTIC_MESSAGE_TYPES.has(messageType) ? messageType : 'other',
        mentioned_bot: mentionedBot,
        dispatched,
      });
    }
  }
}

async function prepareGuestAccess(): Promise<void> {
  try {
    await getScope().prepareGuests?.();
  } catch (err) {
    const code = err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : 'lookup_failed';
    getLog().warn(`[feishu/wsClient] member access lookup failed (reason=${code})`);
  }
}

async function processClaimedMessage(
  botAppId: string,
  service: BotCredentials['service'],
  generation: number,
  data: RawMessageEvent,
  base: {
    messageId: string;
    chatId: string;
    isGroup: boolean;
    senderOpenId: string;
    mentionedBot: boolean;
  },
): Promise<true | undefined> {
  const log = getLog();
  const { messageId, chatId, isGroup, senderOpenId, mentionedBot } = base;
  const incomingThreadId = isGroup && isFeishuTopicId(data.message?.thread_id) ? data.message.thread_id : undefined;
  const msgType = data.message?.message_type ?? '';
  const rawContent = data.message?.content ?? '';
  let commitUnpairedFlat: (() => boolean) | undefined;
  let abandonUnpairedFlat: (() => void) | undefined;
  let commitTopic: (() => boolean) | undefined;
  let retryAdmission: (() => void) | undefined;
  let inboxIdentity: string | undefined;
  let abandonTopic: (() => void) | undefined;
  if (isGroup) {
    if (!mentionedBot) return;
    if (!ownerGuard.firstAllowed()) {
      log.info('[feishu/wsClient] drop group mention: no owner bound yet');
      return;
    }
    if (!ownerGuard.check(senderOpenId) && !getScope().guestsFor(chatId)) {
      await prepareGuestAccess();
      if (!isActiveConnection(generation, botAppId)) {
        if (S().inboundInFlight.get(`${botAppId}:${messageId}`)?.generation === generation) {
          abandonInboundTurn(botAppId, messageId);
        }
        return;
      }
      if (!getScope().guestsFor(chatId)) {
        const last = S().strangerNoticeAt.get(senderOpenId) ?? 0;
        if (Date.now() - last >= STRANGER_NOTICE_COOLDOWN_MS) {
          S().strangerNoticeAt.set(senderOpenId, Date.now());
          try {
            await outbound.replyText(messageId, transportMessages.group.strangerNotice);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(`[feishu/wsClient] stranger notice failed (non-fatal): ${msg}`);
          }
        }
        return;
      }
    }

    const createTime = data.message?.create_time;
    if (createTime) {
      const delivery = { appId: botAppId, chatId, senderOpenId, createTime, messageType: msgType, rawContent };
      const key = logicalSendKey(delivery);
      if (key) inboxIdentity = 'feishu-logical:' + key;
      const paired = await coordinateDualDelivery({
        ...delivery, messageId, threadId: incomingThreadId ?? '',
      });
      if (paired.kind === 'suppress-main-copy') {
        log.info('[feishu/wsClient] native thread main-feed copy suppressed');
        return;
      }
      commitUnpairedFlat = paired.commitUnpairedFlat;
      abandonUnpairedFlat = paired.abandonUnpairedFlat;
      commitTopic = paired.commitTopic;
      abandonTopic = paired.abandonTopic;
      retryAdmission = paired.retryAdmission;
    }
  } else {
    if (ownerGuard.tryClaimOwner(senderOpenId)) {
      log.info(`[feishu/wsClient] TOFU: claimed owner ...${senderOpenId.slice(-8)}`);
      emitRendererStatus();
      try {
        await outbound.sendText(senderOpenId, transportMessages.ownerBinding.welcome);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`[feishu/wsClient] TOFU welcome send failed (non-fatal): ${msg}`);
      }
    }

    if (!ownerGuard.check(senderOpenId)) {
      log.warn(`[feishu/wsClient] drop non-whitelisted sender ...${senderOpenId.slice(-8)}`);
      return;
    }

    const pendingOfflineNoticeOwner = S().pendingOfflineNoticeOwner;
    S().pendingOfflineNoticeOwner = null;
    if (pendingOfflineNoticeOwner === senderOpenId) {
      try {
        await outbound.sendText(senderOpenId, transportMessages.lifecycle.offlineNotice);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`[feishu/wsClient] offlineNotice send failed (non-fatal): ${msg}`);
      }
    }
  }

  const parsed = parseIncoming(msgType, rawContent);
  const senderIsOwner = ownerGuard.check(senderOpenId);
  if (!senderIsOwner && /^\s*[/!]/.test(parsed.text)) {
    abandonUnpairedFlat?.();
    abandonTopic?.();
    return;
  }
  let attachments: Awaited<ReturnType<typeof downloadAttachments>>['attachments'] = [];
  let unsupported = parsed.unsupported;
  if (parsed.attachments.length > 0) {
    const c = outbound.getBoundClient();
    if (c) {
      const downloaded = await downloadAttachments(c, messageId, parsed.attachments);
      attachments = downloaded.attachments;
      unsupported = [...unsupported, ...downloaded.unsupported];
    } else {
      unsupported = [
        ...unsupported,
        {
          type: 'no_client',
          label: `${parsed.attachments.length} 个附件下载失败：客户端未就绪`,
        },
      ];
    }
  }

  const selfOpenId = S().botOpenId;
  const text =
    isGroup && data.message?.mentions && selfOpenId
      ? resolveMentionPlaceholders(parsed.text, data.message.mentions, selfOpenId)
      : parsed.text;

  if (
    (msgType === 'interactive' || msgType === 'card') &&
    !text.trim() &&
    attachments.length === 0 &&
    unsupported.length === 0
  ) {
    unsupported = [...unsupported, { type: 'interactive', label: '卡片消息' }];
  }

  if (!text && attachments.length === 0 && unsupported.length === 0 && !(isGroup && parsed.text.trim())) {
    abandonUnpairedFlat?.();
    abandonTopic?.();
    return;
  }

  const parentMessageId = data.message?.parent_id;
  const resolvedReply =
    msgType === 'merge_forward'
      ? await outbound.resolveReplyMessage(messageId, chatId)
      : (!isGroup || !incomingThreadId) && parentMessageId
        ? await outbound.resolveReplyMessage(parentMessageId, chatId)
        : null;

  if (msgType === 'merge_forward' && !resolvedReply) {
    unsupported = [...unsupported, { type: 'merge_forward', label: '合并转发内容读取失败' }];
  }

  if (!isActiveConnection(generation, botAppId)) {
    if (S().inboundInFlight.get(`${botAppId}:${messageId}`)?.generation === generation) {
      abandonInboundTurn(botAppId, messageId);
    }
    log.info('[feishu/wsClient] drop inbound message: connection changed during processing');
    abandonUnpairedFlat?.();
    if (shouldAbandonTopicLease(botAppId, service, generation)) abandonTopic?.();
    return;
  }

  const topicRootCandidate = incomingThreadId
    ? (data.message?.root_id || (!parentMessageId ? messageId : undefined))
    : undefined;
  const topicRootId = isFeishuMessageId(topicRootCandidate) ? topicRootCandidate : undefined;
  let laneUserId: string | null = null;
  if (isGroup) {
    const commit = incomingThreadId ? commitTopic : commitUnpairedFlat;
    if (commit && !commit()) return;
    laneUserId = encodeLaneUserId(chatId, incomingThreadId ?? null);
  }

  const { root_id: root, thread_id: thread } = data.message ?? {};
  let directScope: string | undefined;
  const directTopics = getScope().directTopics;
  if (!isGroup && senderIsOwner && directTopics && /^oc_[A-Za-z0-9_-]+$/.test(chatId)) {
    const initial = !root && !thread && !parentMessageId;
    const rootId = initial ? messageId : isFeishuTopicId(thread) ? root : undefined;
    if (isFeishuMessageId(rootId) && (!initial || directTopics())) {
      const key = 'feishu-root:' + rootId + ':' + chatId;
      const lane = [botAppId, senderOpenId, key].join(':');
      const route = storage.resolveDirectTopic(lane, rootId, initial);
      if (route === 'unavailable') {
        if (initial || directTopics() || storage.hasKnownDirectTopic(lane, rootId)) {
          abandonInboundTurn(botAppId, messageId);
          throw new DirectTopicUnavailableError('FEISHU_DIRECT_TOPIC_UNAVAILABLE');
        }
      } else if (route === 'root') {
        directScope = key;
      }
    }
  }

  const event: IMMessageEvent = {
    channelName: 'feishu',
    invoked: isGroup,
    senderId: laneUserId ?? senderOpenId,
    ...(!isGroup && data.message?.thread_id && data.message?.root_id
      ? { scopeKey: ['feishu-topic', data.message.root_id, data.message.thread_id, chatId].join(':'),
          replyThread: { rootMessageId: data.message.root_id, threadId: data.message.thread_id,
          ...(data.message.parent_id ? { parentMessageId: data.message.parent_id } : {}) } }
      : {}),
    ...(directScope ? { scopeKey: directScope } : {}),
    chatId,
    contextId: botAppId,
    messageId,
    ...(inboxIdentity ? { inboxIdentity } : {}),
    ...(topicRootId ? { feishuTopicRootId: topicRootId } : {}),
    text,
    ...(laneUserId || !senderIsOwner
      ? {
          speaker: { id: senderOpenId, name: '', isOwner: senderIsOwner },
        }
      : { verifiedOwnerRespondentId: senderOpenId }),
    ...(incomingThreadId && isFeishuMessageId(parentMessageId) && parentMessageId !== messageId
      ? { feishuTopicParentId: parentMessageId } : {}),
    ...(resolvedReply ? {
      replyContext: resolvedReply.replyContext,
      ...(resolvedReply.attachments?.length ? { feishuReplyAttachments: resolvedReply.attachments } : {}),
    } : {}),
    attachments,
    unsupported,
    raw: data,
  };
  if ((senderIsOwner || isGroup) && getScope().admitInbound) {
    try {
      if (await getScope().admitInbound?.(event)) {
        if (laneUserId) {
          if (incomingThreadId) outbound.pushReplyAnchor(laneUserId, messageId, topicRootId);
          else outbound.pushReplyAnchor(laneUserId, messageId);
        }
        return;
      }
    } catch (error) {
      releaseInboundClaim(botAppId, messageId);
      retryAdmission?.();
      throw new FeishuInboundAdmissionError();
    }
  }
  if (laneUserId) {
    if (incomingThreadId) outbound.pushReplyAnchor(laneUserId, messageId, topicRootId);
    else outbound.pushReplyAnchor(laneUserId, messageId);
  }
  feishuEvents.emit('message', event);
  return true;
}

async function handleCardAction(data: unknown, generation: number, appId: string): Promise<unknown> {
  const log = getLog();
  if (!isActiveConnection(generation, appId)) {
    log.info('[feishu/wsClient] drop card action from a stale or stopping connection');
    return {};
  }
  const taskAction = readTaskCardAction(data);
  if (taskAction !== undefined) {
    if (taskAction !== 'invalid' && isActiveConnection(generation, appId)) setImmediate(() => {
      if (isActiveConnection(generation, appId)) feishuEvents.emit('taskCard', taskAction);
    });
    return {};
  }
  let parsedOk = false;
  try {
    const event = parseCardAction({ raw: data });
    if (event) {
      if (outbound.isRetiredCardLane(event.messageId)) return {};
      const lane = outbound.resolveCardLane(event.messageId, event.chatId);
      if (lane?.startsWith('feishu-root:')) {
        if (!event.actorIsOwner || !isActiveConnection(generation, appId)) return {};
        event.scopeKey = lane;
      } else if (lane) {
        event.senderId = lane;
        log.info(
          `[feishu/wsClient] card action sender normalized to lane ...${lane.slice(-8)}`,
        );
      }
      setImmediate(() => {
        if (!isActiveConnection(generation, appId) || (event.scopeKey && !ownerGuard.check(event.senderId))) return;
        feishuEvents.emit('cardAction', event);
      });
      parsedOk = true;
    } else {
      log.warn('[feishu/wsClient] card action rejected');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[feishu/wsClient] handleCardAction threw: ${msg}`);
  }
  return parsedOk ? { toast: { type: 'success', content: transportMessages.card.choiceReceived } } : {};
}
