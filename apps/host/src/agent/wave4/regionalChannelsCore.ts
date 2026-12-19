import { AsyncLocalStorage } from 'node:async_hooks';
import { createPublicKey, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  createDefaultDingTalkStreamClient, createDingTalkIM,
  type DingTalkIM, type DingTalkIMOptions, type DingTalkPublicState, type IMHost,
} from '@cindy/im';
import { TencentIlinkTransport, type WechatTransport } from '@cindy/wechat-ilink';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  activeOwnerScopeKey, dataOwnerStorageKey, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { wireDingTalkOrchestrator } from '../../../../desktop/src/main/im/dingtalk/index.js';
import { createDomesticProviderCommands } from '../../../../desktop/src/main/im/domesticImOperationsCore.js';
import {
  captureDomesticImOwnership, type DomesticImAuthority, type DomesticImScope,
} from '../../../../desktop/src/main/im/domesticImOwnershipCore.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { DINGTALK_CONFIG } from '../../../../desktop/src/main/im/shared/botImTransportFactoryCore.js';
import { resetImSessionToChannelDefaults } from '../../../../desktop/src/main/im/shared/channelDefaultRouteSync.js';
import { createImOrchestrator, type ImOrchestrator } from '../../../../desktop/src/main/im/shared/orchestrator.js';
import { clearPersonalChannelChoice, readPersonalChannelChoice } from '../../../../desktop/src/main/im/shared/personalChannelStore.js';
import { buildWechatAdapter } from '../../../../desktop/src/main/im/wechat/adapter.js';
import { readWechatChannelSettings, resolveWechatWorkingDir } from '../../../../desktop/src/main/im/wechat/channelSettings.js';
import {
  evaluateWechatCompatibilityManifest,
  parseAndVerifyWechatCompatibilityManifest,
  WECHAT_COMPATIBILITY_MANIFEST_MAX_BYTES,
  WECHAT_COMPATIBILITY_POLICY_PRODUCTION_CONFIG,
  WechatCompatibilityPolicyService,
  type WechatCompatibilityPolicyOptions,
} from '../../../../desktop/src/main/im/wechat/compatibilityPolicy.js';
import { createWechatMediaStaging } from '../../../../desktop/src/main/im/wechat/mediaStagingCore.js';
import { decodeWechatSilkToWav } from '../../../../desktop/src/main/im/wechat/silkDecoder.js';
import {
  createDomesticWechatOperations, WECHAT_AUTH_BASE_URL, WechatIM, type WechatIMDeps,
} from '../../../../desktop/src/main/im/wechat/WechatIMCore.js';
import { withBotProfileLocks } from '../../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { parseTestMessage, type NotificationGuard } from '../../../../desktop/src/main/wecomGroupNotificationCore.js';
import { IM_DEFAULT_EFFORT_OVERRIDES, IM_DEFAULT_SETTINGS } from '../../../../desktop/src/shared/imDefaultSettings.js';
import type { createCredentialStore } from '../../credentials/store.mjs';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { hostBlobStore, hostMediaIngest } from '../../media-store.js';
import { hostOutbound } from '../../outbound.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import type { createHostTelegramRuntime } from '../../telegram-runtime.js';
import { captureImOwnerDatabase } from '../im-personal-sources.js';
import { createImRegionalNotification } from './imRegionalNotification.js';
import { createImRegionalReadRuntime } from './imRegionalReadRuntime.js';

export const REGIONAL_IM_CHANNELS = [
  'dingtalkBot:clear',
  'dingtalkBot:get-state',
  'dingtalkBot:reconnect',
  'dingtalkBot:save',
  'wechatBot:get-state',
  'wechatBot:reset-working-directory',
  'wechatBot:set-companion',
  'wechatBot:unbind',
  'wecomGroupNotification:clear',
  'wecomGroupNotification:get-state',
  'wecomGroupNotification:save-and-test',
  'wecomGroupNotification:set-enabled',
  'wecomGroupNotification:test',
] as const;

export type RegionalImChannel = (typeof REGIONAL_IM_CHANNELS)[number];

export const REGIONAL_IM_PUSH_CHANNELS = [
  'dingtalkBot:status-change',
  'dingtalkBot:owner-change',
  'wechatBot:state-changed',
  'wechatBot:channel-settings-changed',
  'imPersonalChannel:changed',
] as const;

type Check = () => void;
type Codec = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt'>;
type LeaseWithDelivery = AdmissionLease & { assertDeliveryCurrent?(): void };
type TelegramRuntime = Pick<Awaited<ReturnType<typeof createHostTelegramRuntime>>, 'captureRegionalResources'> & {
  onRegionalResourcesReady?(listener: () => void): () => void;
};
type RegionalResources = ReturnType<TelegramRuntime['captureRegionalResources']>;
type OutboundFetch = (input: string, init: RequestInit, beforeDispatch: Check) => Promise<Response>;

export interface RegionalChannelsScope {
  readonly signal: AbortSignal;
  readonly document: { readonly signal: AbortSignal; assertCurrent(): void };
  assertCurrent(): void;
  assertBeforeCommit(): void;
}

export interface RegionalChannelsPorts {
  readonly profileDir: string;
  readonly version?: string;
  admission(): LeaseWithDelivery | null;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  readRealm(): string | null;
  isOwnerBoundaryPending(): boolean;
  assertWritable(): void;
  holdGeneration(): number;
  telegram(): TelegramRuntime | null;
  credentials(authorize: Check): Codec | null;
  publish(event: {
    readonly type: 'plugin_push';
    readonly channel: string;
    readonly payload: unknown;
    readonly ownerStamp: HostIpcOwnerStamp;
  }): void;
  captureScope(request: HostIpcHandlerContext): RegionalChannelsScope | null;
  delegateRegional?(request: HostIpcHandlerContext, channel: RegionalImChannel): ((args: readonly unknown[]) => Promise<unknown>) | null;
  subscribeHold?(listener: () => void): () => void;
  subscribeProfileWritable?(listener: () => void): () => void;
  subscribeOwnerStop?(listener: () => void): () => void;
  log: { info(msg: string, meta?: unknown): void; warn(msg: string, meta?: unknown): void; error(msg: string, meta?: unknown): void };
}

export interface RegionalChannelsOverrides {
  fetch?: OutboundFetch;
  stream?: DingTalkIMOptions['clientFactory'];
  createWechatTransport?: WechatIMDeps['createTransport'];
  decodeSilkToWav?: (silk: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>;
  isWechatCompatibilityDisabled?: () => boolean;
  wechatCompatibilityPolicy?: Partial<Pick<
    WechatCompatibilityPolicyOptions,
    'manifestUrl' | 'publicKeySpkiBase64' | 'trustedHelpUrlPrefixes' | 'now' | 'refreshIntervalMs' | 'fetchTimeoutMs' | 'cachePath' | 'appVersion' | 'fetch'
  >>;
  onDingTalkOrchestrator?: (orchestrator: ImOrchestrator) => void;
  onWechatOrchestrator?: (orchestrator: ImOrchestrator) => void;
  onWechatRuntime?: (runtime: WechatIM) => void;
  onDingTalkRuntime?: (runtime: DingTalkIM) => void;
}

interface PhasedHandle {
  readonly session: OwnerSession;
  readonly label: string;
  closing?: Promise<boolean>;
  close(): Promise<boolean>;
}

interface DingTalkLive extends PhasedHandle {
  readonly im: DingTalkIM;
  readonly dispatch: ReturnType<typeof createDomesticProviderCommands>;
  readonly orchestrator: ImOrchestrator;
  init(): Promise<void>;
  initialized: boolean;
  initializing?: Promise<void>;
  transportClosed: boolean;
  unregistered: boolean;
  sessionsDrained: boolean;
}

interface WechatLive extends PhasedHandle {
  readonly runtime: WechatIM;
  readonly orchestrator: ImOrchestrator;
  readonly operations: ReturnType<typeof createDomesticWechatOperations>;
  initialized: boolean;
  initializing?: Promise<void>;
  runtimeDisposed: boolean;
  unregistered: boolean;
  sessionsDrained: boolean;
}

interface NotificationLive extends PhasedHandle {
  readonly service: ReturnType<typeof createImRegionalNotification>;
  retired: boolean;
}

interface OwnerSession {
  readonly stamp: Readonly<HostIpcOwnerStamp>;
  readonly ownerKey: string;
  readonly storageKey: string;
  readonly root: string;
  readonly physicalProfile: string;
  readonly lease: LeaseWithDelivery;
  readonly db: ReturnType<typeof captureImOwnerDatabase>;
  readonly telegram: TelegramRuntime;
  readonly hold: number;
  readonly transportLife: AbortController;
  readonly accountEpoch: number;
  writesRetired: boolean;
  ownerClosed: boolean;
  queue: Promise<void>;
  draining?: Promise<void>;
  sessionResources?: RegionalResources;
  dingtalk?: DingTalkLive;
  wechat?: WechatLive;
  notification?: NotificationLive;
  assertOwnerDelivery(): void;
  assertSessionWrite(hold?: number): void;
  getSessionResources(): RegionalResources;
  secrets(guard: Check): ReturnType<typeof createOwnerScopedImSecretStore>['secrets'];
}

interface NotificationRequestContext {
  readonly owner: string;
  readonly holdGeneration: number;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertDelivery(): void;
}

interface HoldRecoveryTarget {
  readonly dataOwnerId: string;
  readonly ownerGeneration: number;
  readonly ownerKey: string;
  readonly lease: LeaseWithDelivery;
  readonly telegram: TelegramRuntime;
  dingtalk: boolean;
  wechat: boolean;
  retryAttempts: number;
  warnedDingTalk: boolean;
  warnedWechat: boolean;
}

const VALID_BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const HOLD_RECOVERY_RETRY_DELAYS_MS = [100, 250, 500, 1000, 2000] as const;

function safeDiagnosticCode(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const bracketed = /^\[([A-Z][A-Z0-9_]{1,63})\]/.exec(error.message)?.[1];
    if (bracketed) return bracketed;
    if (/^[A-Z][A-Z0-9_]{1,63}$/.test(error.message)) return error.message;
  }
  return fallback;
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function isValid(check: Check): boolean {
  try { check(); return true; } catch { return false; }
}

function assertDelivery(lease: LeaseWithDelivery): void {
  if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
  else lease.assertCurrent();
}

function rethrowMappedError(error: unknown): never {
  if (error instanceof Error) {
    if (error.message.startsWith('[')) throw error;
    if (error instanceof TypeError) throwIpcError('INVALID_PARAMS', error.message);
    if (
      error.message === 'WECOM_GROUP_WEBHOOK_INVALID'
      || error.message === 'WECOM_GROUP_TEST_MESSAGE_INVALID'
      || error.message.startsWith('Invalid ')
    ) {
      throwIpcError('INVALID_PARAMS', error.message);
    }
    if (
      error.message === 'DINGTALK_CREDENTIALS_MISSING'
      || error.message === 'BOT_INACTIVE'
      || error.message === 'WECHAT_COMPANION_IN_USE'
      || error.message === 'WECHAT_CONNECTION_BUSY'
      || error.message === 'WECHAT_BINDING_CHANGED'
      || error.message === 'WECHAT_DISABLED_BY_POLICY'
      || error.message === 'WECHAT_SAFE_STORAGE_UNAVAILABLE'
      || error.message === 'WECHAT_ACCOUNT_SCOPE_CLOSED'
      || error.message.startsWith('WECOM_GROUP_')
      || error.message.startsWith('IM_')
    ) {
      throwIpcError('PRECONDITION_FAILED', error.message);
    }
  }
  throw error;
}

function requireRealm(raw: string | null): 'cn' | 'global' {
  if (raw === 'cn' || raw === 'global') return raw;
  unavailable('Regional IM realm unavailable');
}

export function createRegionalChannelsRuntime(ports: RegionalChannelsPorts, overrides: RegionalChannelsOverrides = {}) {
  let activeSession: OwnerSession | null = null;
  let runtimeClosed = false;
  let transitionGate: Promise<unknown> = Promise.resolve();
  let delegatedOwner: { ownerKey: string; lease: LeaseWithDelivery; telegram: TelegramRuntime } | null = null;
  let pendingHoldRecovery: HoldRecoveryTarget | null = null;
  let recoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let offRegionalReady: (() => void) | undefined;
  let nextAccountEpoch = 1;
  const drainingSessions = new Set<Promise<void>>();
  const unconfirmedCloses = new Set<PhasedHandle>();
  const closeScope = new AsyncLocalStorage<PhasedHandle>();
  const notificationScope = new AsyncLocalStorage<NotificationRequestContext>();
  let subscribed = false;
  let offOwner: (() => void) | undefined;
  let offHold: (() => void) | undefined;
  let offProfileWritable: (() => void) | undefined;
  let offOwnerStop: (() => void) | undefined;

  const outboundFetch: OutboundFetch = overrides.fetch
    ?? ((url, init, beforeDispatch) => hostOutbound.outboundFetch(url, { ...init, redirect: 'error' }, beforeDispatch));

  function runTransition<T>(run: () => Promise<T>): Promise<T> {
    if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
    const next = transitionGate.then(run);
    transitionGate = next.catch(() => undefined);
    return next;
  }

  function closeHandle(handle: PhasedHandle): Promise<boolean> {
    if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
    if (handle.closing) return handle.closing;
    const attempt = closeScope.run(handle, async () => {
      const ok = await handle.close();
      if (ok) unconfirmedCloses.delete(handle);
      else unconfirmedCloses.add(handle);
      return ok;
    }).finally(() => {
      if (handle.closing === attempt) handle.closing = undefined;
    });
    handle.closing = attempt;
    return attempt;
  }

  function sessionHandles(session: OwnerSession): PhasedHandle[] {
    const list: PhasedHandle[] = [];
    if (session.dingtalk) list.push(session.dingtalk);
    if (session.wechat) list.push(session.wechat);
    if (session.notification) list.push(session.notification);
    return list;
  }

  function drainSession(session: OwnerSession, closeOwner: boolean): Promise<void> {
    session.writesRetired = true;
    if (closeOwner) session.ownerClosed = true;
    session.transportLife.abort();
    if (session.draining) return session.draining;
    const draining = closeScope.exit(() => (async () => {
      await session.queue.catch(() => undefined);
      for (const handle of sessionHandles(session)) await closeHandle(handle);
      await session.queue.catch(() => undefined);
      for (const handle of sessionHandles(session)) {
        if (!unconfirmedCloses.has(handle)) await closeHandle(handle);
      }
      if (activeSession === session) activeSession = null;
    })().finally(() => { drainingSessions.delete(draining); }));
    drainingSessions.add(draining);
    session.draining = draining;
    return draining;
  }

  async function confirmAllDrained(): Promise<void> {
    if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
    while (drainingSessions.size > 0) {
      await Promise.allSettled([...drainingSessions]);
    }
    for (const handle of [...unconfirmedCloses]) {
      const closed = await closeHandle(handle);
      if (!closed) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    }
    if (unconfirmedCloses.size > 0) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  }

  function readWechatCompatibilityConfig() {
    const custom = overrides.wechatCompatibilityPolicy;
    return {
      manifestUrl: custom?.manifestUrl ?? WECHAT_COMPATIBILITY_POLICY_PRODUCTION_CONFIG.manifestUrl,
      publicKeySpkiBase64: custom?.publicKeySpkiBase64 ?? WECHAT_COMPATIBILITY_POLICY_PRODUCTION_CONFIG.publicKeySpkiBase64,
      trustedHelpUrlPrefixes: custom?.trustedHelpUrlPrefixes ?? WECHAT_COMPATIBILITY_POLICY_PRODUCTION_CONFIG.trustedHelpUrlPrefixes,
      now: custom?.now,
      refreshIntervalMs: custom?.refreshIntervalMs,
      fetchTimeoutMs: custom?.fetchTimeoutMs,
      cachePath: custom?.cachePath,
      appVersion: custom?.appVersion,
      fetch: custom?.fetch,
    };
  }

  function isOfflineWechatCompatibilityDisabled(physicalProfile: string, delivery: Check): boolean {
    if (overrides.isWechatCompatibilityDisabled?.() === true) return true;
    const config = readWechatCompatibilityConfig();
    if (!config.publicKeySpkiBase64) return false;
    try {
      delivery();
      const cachePath = config.cachePath
        ? config.cachePath()
        : path.join(physicalProfile, 'controlled-config', 'wechat-compatibility-policy.v1.json');
      const stat = lstatSync(cachePath);
      if (!stat.isFile() || stat.size > WECHAT_COMPATIBILITY_MANIFEST_MAX_BYTES) return false;
      const bytes = readFileSync(cachePath);
      const publicKey = createPublicKey({
        key: Buffer.from(config.publicKeySpkiBase64, 'base64'),
        format: 'der',
        type: 'spki',
      });
      const now = (config.now ?? Date.now)();
      const manifest = parseAndVerifyWechatCompatibilityManifest(bytes, publicKey, config.trustedHelpUrlPrefixes, now);
      const appVersion = (config.appVersion?.() ?? ports.version)?.trim() || '1.0.0';
      return evaluateWechatCompatibilityManifest(manifest, appVersion, now).disabled;
    } catch {
      return false;
    }
  }

  function clearRecoveryRetry(): void {
    if (recoveryRetryTimer) {
      clearTimeout(recoveryRetryTimer);
      recoveryRetryTimer = null;
    }
    offRegionalReady?.();
    offRegionalReady = undefined;
  }

  function scheduleRecoveryRetry(
    target: HoldRecoveryTarget,
    telegram: TelegramRuntime,
    expectedHold: number,
  ): void {
    if (runtimeClosed || pendingHoldRecovery !== target) return;
    if (!target.dingtalk && !target.wechat) return;
    if (ports.holdGeneration() !== expectedHold) return;
    clearRecoveryRetry();
    const trigger = () => {
      clearRecoveryRetry();
      if (runtimeClosed || pendingHoldRecovery !== target || closeScope.getStore()) return;
      if (ports.holdGeneration() !== expectedHold) return;
      void recoverAfterHold().catch(error => {
        ports.log.warn('regional IM hold recovery failed', { code: safeDiagnosticCode(error, 'RECOVERY_FAILED') });
      });
    };
    if (typeof telegram.onRegionalResourcesReady === 'function') {
      offRegionalReady = telegram.onRegionalResourcesReady(trigger);
    }
    if (target.retryAttempts < HOLD_RECOVERY_RETRY_DELAYS_MS.length) {
      const delay = HOLD_RECOVERY_RETRY_DELAYS_MS[target.retryAttempts]!;
      target.retryAttempts += 1;
      recoveryRetryTimer = setTimeout(trigger, delay);
      recoveryRetryTimer.unref?.();
    }
  }

  function clearPendingRecoveryChannel(
    owner: { dataOwnerId: string | null; ownerGeneration: number; ownerKey: string; lease: LeaseWithDelivery; telegram: TelegramRuntime },
    channel: 'dingtalk' | 'wechat',
  ): void {
    const target = pendingHoldRecovery;
    if (!target) return;
    if (
      target.dataOwnerId !== owner.dataOwnerId
      || target.ownerGeneration !== owner.ownerGeneration
      || target.ownerKey !== owner.ownerKey
      || target.lease !== owner.lease
      || target.telegram !== owner.telegram
    ) {
      return;
    }
    target[channel] = false;
    if (!target.dingtalk && !target.wechat && pendingHoldRecovery === target) {
      pendingHoldRecovery = null;
      clearRecoveryRetry();
    }
  }

  async function recoverAfterHold(): Promise<void> {
    clearRecoveryRetry();
    const target = pendingHoldRecovery;
    if (!target || runtimeClosed || closeScope.getStore()) return;
    if (isDelegatedToRegional(target.ownerKey, target.lease, target.telegram)) {
      if (pendingHoldRecovery === target) pendingHoldRecovery = null;
      return;
    }
    let context: ReturnType<typeof captureOwnerContext>;
    try {
      context = captureOwnerContext();
    } catch {
      return;
    }
    if (
      context.stamp.dataOwnerId !== target.dataOwnerId
      || context.stamp.ownerGeneration !== target.ownerGeneration
      || context.ownerKey !== target.ownerKey
      || context.lease !== target.lease
      || context.telegram !== target.telegram
    ) {
      if (pendingHoldRecovery === target) pendingHoldRecovery = null;
      return;
    }
    const hold = ports.holdGeneration();
    const deliveryCheck = () => {
      if (runtimeClosed || pendingHoldRecovery !== target) unavailable('Regional IM recovery cancelled');
      context.assertOwner();
      if (isDelegatedToRegional(target.ownerKey, target.lease, target.telegram)) {
        unavailable('Regional IM delegated');
      }
    };
    const writeCheck = () => {
      deliveryCheck();
      if (ports.holdGeneration() !== hold) unavailable('IM writer changed');
      context.lease.assertCurrent();
      ports.assertWritable();
    };
    if (!isValid(writeCheck)) return;
    let session: OwnerSession;
    try {
      session = await acquireSession({ deliveryCheck, writeCheck, hold });
    } catch {
      if (pendingHoldRecovery === target && isValid(writeCheck)) {
        scheduleRecoveryRetry(target, context.telegram, hold);
      }
      return;
    }
    if (target.dingtalk && isValid(writeCheck)) {
      try {
        await recoverDingTalk(session);
        if (pendingHoldRecovery === target) target.dingtalk = false;
      } catch (error) {
        if (isValid(writeCheck) && !target.warnedDingTalk) {
          target.warnedDingTalk = true;
          ports.log.warn('regional dingtalk hold recovery failed', { code: safeDiagnosticCode(error, 'DINGTALK_RECOVERY_FAILED') });
        }
      }
    }
    if (target.wechat && isValid(writeCheck)) {
      try {
        await recoverWechat(session);
        if (pendingHoldRecovery === target) target.wechat = false;
      } catch (error) {
        if (isValid(writeCheck) && !target.warnedWechat) {
          target.warnedWechat = true;
          ports.log.warn('regional wechat hold recovery failed', { code: safeDiagnosticCode(error, 'WECHAT_RECOVERY_FAILED') });
        }
      }
    }
    if (pendingHoldRecovery === target) {
      if (!target.dingtalk && !target.wechat) {
        pendingHoldRecovery = null;
        clearRecoveryRetry();
      } else if (isValid(writeCheck)) {
        scheduleRecoveryRetry(target, context.telegram, hold);
      }
    }
  }

  function installSubscriptions(): void {
    if (subscribed) return;
    subscribed = true;
    offOwner = onAppSessionInvalidated(() => {
      delegatedOwner = null;
      pendingHoldRecovery = null;
      clearRecoveryRetry();
      if (activeSession) void drainSession(activeSession, true).catch(() => undefined);
    });
    if (typeof ports.subscribeHold === 'function') {
      offHold = ports.subscribeHold(() => {
        clearRecoveryRetry();
        const session = activeSession;
        if (session && !session.ownerClosed) {
          const dingtalk = Boolean(session.dingtalk);
          const wechat = Boolean(session.wechat);
          if (dingtalk || wechat) {
            const ownerId = session.stamp.dataOwnerId;
            if (ownerId) {
              if (
                pendingHoldRecovery
                && pendingHoldRecovery.dataOwnerId === ownerId
                && pendingHoldRecovery.ownerGeneration === session.stamp.ownerGeneration
                && pendingHoldRecovery.ownerKey === session.ownerKey
                && pendingHoldRecovery.lease === session.lease
                && pendingHoldRecovery.telegram === session.telegram
              ) {
                pendingHoldRecovery.dingtalk ||= dingtalk;
                pendingHoldRecovery.wechat ||= wechat;
                pendingHoldRecovery.retryAttempts = 0;
                pendingHoldRecovery.warnedDingTalk = false;
                pendingHoldRecovery.warnedWechat = false;
              } else {
                pendingHoldRecovery = {
                  dataOwnerId: ownerId,
                  ownerGeneration: session.stamp.ownerGeneration,
                  ownerKey: session.ownerKey,
                  lease: session.lease,
                  telegram: session.telegram,
                  dingtalk,
                  wechat,
                  retryAttempts: 0,
                  warnedDingTalk: false,
                  warnedWechat: false,
                };
              }
            }
          }
        }
        if (session) void drainSession(session, false).catch(() => undefined);
      });
    }
    if (typeof ports.subscribeProfileWritable === 'function') {
      offProfileWritable = ports.subscribeProfileWritable(() => {
        if (runtimeClosed || !pendingHoldRecovery || closeScope.getStore()) return;
        pendingHoldRecovery.retryAttempts = 0;
        void recoverAfterHold().catch(error => {
          ports.log.warn('regional IM hold recovery failed', { code: safeDiagnosticCode(error, 'RECOVERY_FAILED') });
        });
      });
    }
    if (typeof ports.subscribeOwnerStop === 'function') {
      offOwnerStop = ports.subscribeOwnerStop(() => {
        delegatedOwner = null;
        pendingHoldRecovery = null;
        clearRecoveryRetry();
        if (activeSession) void drainSession(activeSession, true).catch(() => undefined);
      });
    }
  }

  function openSecrets(storageKey: string, guard: Check) {
    const codec = ports.credentials(guard);
    if (!codec) unavailable('Owner credentials unavailable');
    return createOwnerScopedImSecretStore({
      userDataDir: () => ports.profileDir,
      ownerStorageKey: () => { guard(); return storageKey; },
      isAvailable: () => { guard(); return true; },
      readOnlyRecovery: true,
      encrypt: value => { guard(); return codec.encrypt(value); },
      decrypt: value => { guard(); return codec.decrypt(value); },
    }).secrets;
  }

  function captureOwnerContext() {
    if (runtimeClosed) unavailable('Regional IM runtime closed');
    const lease = ports.admission(), stamp = ports.readOwnerStamp(), telegram = ports.telegram();
    if (!lease || !stamp?.dataOwnerId || !telegram || ports.isOwnerBoundaryPending()) {
      unavailable('Regional IM runtime is unavailable');
    }
    const physicalProfile = realpathSync.native(ports.profileDir);
    if (lease.profile !== physicalProfile) unavailable('Host profile admission mismatch');
    const db = captureImOwnerDatabase();
    const frozenStamp = Object.freeze({ dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration });
    const ownerKey = activeOwnerScopeKey(), storageKey = dataOwnerStorageKey(stamp.dataOwnerId), root = ownerScopedUserDataPath();
    const assertOwner = () => {
      const current = ports.readOwnerStamp();
      if (
        runtimeClosed || ports.isOwnerBoundaryPending() || !current?.dataOwnerId
        || current.dataOwnerId !== frozenStamp.dataOwnerId || current.ownerGeneration !== frozenStamp.ownerGeneration
        || ports.admission() !== lease || ports.telegram() !== telegram || activeOwnerScopeKey() !== ownerKey
        || ownerScopedUserDataPath() !== root
      ) {
        unavailable('Regional IM owner changed');
      }
      db.assertOwner();
      assertDelivery(lease);
    };
    return { lease, stamp: frozenStamp, ownerKey, storageKey, root, db, telegram, physicalProfile, assertOwner };
  }

  function createSession(expectedHold: number): OwnerSession {
    const { lease, stamp: frozenStamp, ownerKey, storageKey, root, physicalProfile, db, telegram, assertOwner } = captureOwnerContext();
    const transportLife = new AbortController();
    const accountEpoch = nextAccountEpoch++;
    const session: OwnerSession = {
      stamp: frozenStamp, ownerKey, storageKey, root, physicalProfile, lease, db, telegram, hold: expectedHold,
      transportLife, accountEpoch, writesRetired: false, ownerClosed: false, queue: Promise.resolve(),
      assertOwnerDelivery() {
        if (session.ownerClosed) unavailable('Regional IM owner changed');
        assertOwner();
      },
      assertSessionWrite(holdToCheck = expectedHold) {
        session.assertOwnerDelivery();
        if (session.writesRetired || transportLife.signal.aborted) unavailable('Regional IM writer retired');
        if (ports.holdGeneration() !== holdToCheck) unavailable('IM writer changed');
        lease.assertCurrent();
        ports.assertWritable();
      },
      getSessionResources() {
        session.assertSessionWrite(expectedHold);
        session.sessionResources ??= telegram.captureRegionalResources(() => session.assertSessionWrite(expectedHold));
        return session.sessionResources;
      },
      secrets: guard => openSecrets(storageKey, guard),
    };
    session.assertOwnerDelivery();
    return session;
  }

  function enqueue<T>(session: OwnerSession, run: () => Promise<T>): Promise<T> {
    if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
    const next = session.queue.then(run);
    session.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  function publishEvent(session: OwnerSession, channel: string, payload: unknown, guard: Check): void {
    if (!isValid(guard)) return;
    ports.publish({ type: 'plugin_push', channel, payload, ownerStamp: { ...session.stamp } });
  }

  function buildDomesticScope(
    session: OwnerSession, platform: 'dingtalk' | 'wechat', write: Check, delivery: Check, signal: AbortSignal,
  ): DomesticImScope {
    const ownerId = session.stamp.dataOwnerId!;
    const combinedSignal = AbortSignal.any([session.transportLife.signal, signal]);
    const authority: DomesticImAuthority = {
      owner: () => ownerId,
      profileHoldGeneration: () => ports.holdGeneration(),
      captureLease(instance, holder) {
        write();
        if (holder !== 'host' || instance.platform !== platform || instance.owner !== ownerId) return null;
        return {
          ...instance,
          holder,
          signal: combinedSignal,
          assertCurrent: write,
          assertDelivery: delivery,
        };
      },
    };
    return captureDomesticImOwnership(authority, 'host', platform, 'personal');
  }

  function ensureDingTalk(session: OwnerSession): DingTalkLive {
    if (session.dingtalk) return session.dingtalk;
    session.assertSessionWrite(session.hold);
    const resources = session.getSessionResources();
    const check = () => session.assertSessionWrite(session.hold);
    const deliver = () => session.assertOwnerDelivery();
    const active = () => isValid(check);
    const store = session.secrets(check);
    let startupScope: DomesticImScope | null = null;
    const fetchImpl: typeof globalThis.fetch = (input, init) => {
      check();
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const signal = init?.signal ? AbortSignal.any([session.transportLife.signal, init.signal]) : session.transportLife.signal;
      return outboundFetch(url, { ...init, signal }, check);
    };
    const imHost: IMHost = {
      accountScope: {
        capture: () => active() ? session.accountEpoch : null,
        isCurrent: token => token === session.accountEpoch && active(),
        async run(token, op) {
          if (token !== session.accountEpoch) unavailable('Regional IM owner changed');
          check();
          return op();
        },
      },
      secrets: {
        isAvailable: active,
        read(name) { check(); return store.read(name); },
        write(name, value) { check(); return store.write(name, value); },
        remove(name) {
          check();
          if (!store.removeConfirmed?.(name)) throw new Error('[IO_ERROR] DingTalk credential removal failed');
        },
      },
      paths: {
        feishuMediaDir: path.join(session.root, 'feishu-media'),
        wecomMediaDir: path.join(session.root, 'wecom-media'),
      },
      media: resources.media(check),
      files: resources.files(check),
      ipc: {
        throwIpcError,
        handle() { throw new Error('Direct IPC registration unavailable'); },
        broadcast(channel, payload) {
          if (channel !== 'dingtalkBot:status-change' && channel !== 'dingtalkBot:owner-change') return;
          publishEvent(session, channel, payload, check);
        },
      },
      httpPostForm: async (url, body) => {
        const response = await fetchImpl(url, { method: 'POST', body });
        return { status: response.status, body: await response.json() };
      },
      httpGetJson: async url => {
        const response = await fetchImpl(url);
        return { status: response.status, body: await response.json() };
      },
    };
    let createdIm!: DingTalkIM;
    const dispatch = createDomesticProviderCommands('dingtalk', imHost, (hostWithIpc, capture) => {
      createdIm = createDingTalkIM(hostWithIpc, {
        captureOwnership: bot => {
          if (bot === 'personal') throwIpcError('INVALID_PARAMS', 'Reserved IM identity');
          return startupScope ? startupScope.forBot(bot) : capture(bot);
        },
        fetcher: fetchImpl,
        clientFactory: overrides.stream ?? createDefaultDingTalkStreamClient,
      });
      return createdIm;
    });
    const orchestrator = wireDingTalkOrchestrator(createdIm, DINGTALK_CONFIG, {
      companionBotId: () => { check(); return readPersonalChannelChoice('dingtalk', session.root).companionBotId; },
    });
    overrides.onDingTalkRuntime?.(createdIm);
    overrides.onDingTalkOrchestrator?.(orchestrator);

    const live: DingTalkLive = {
      session,
      label: 'dingtalk',
      im: createdIm,
      dispatch,
      orchestrator,
      initialized: false,
      transportClosed: false,
      unregistered: false,
      sessionsDrained: false,
      async init() {
        startupScope = buildDomesticScope(session, 'dingtalk', check, deliver, session.transportLife.signal);
        try {
          await live.im.init(false);
        } finally {
          startupScope = null;
        }
      },
      async close() {
        if (live.transportClosed && live.unregistered && live.sessionsDrained) {
          if (session.dingtalk === live) session.dingtalk = undefined;
          return true;
        }
        if (!live.transportClosed) {
          try {
            await live.im.dispose(true);
            live.transportClosed = true;
          } catch (error) {
            ports.log.warn(`regional dingtalk strict dispose failed: ${String(error)}`);
            return false;
          }
        }
        if (!live.unregistered) {
          try {
            live.orchestrator.unregister();
            live.unregistered = true;
          } catch (error) {
            ports.log.warn(`regional dingtalk unregister failed: ${String(error)}`);
            return false;
          }
        }
        if (!live.sessionsDrained) {
          try {
            await live.orchestrator.disposeAllSessions();
            if (live.orchestrator.turnRunner?.hasActiveWork()) throw new Error('IM_SESSION_STILL_ACTIVE');
            live.sessionsDrained = true;
          } catch (error) {
            ports.log.warn(`regional dingtalk drain sessions failed: ${String(error)}`);
            return false;
          }
        }
        if (session.dingtalk === live) session.dingtalk = undefined;
        return true;
      },
    };
    session.dingtalk = live;
    return live;
  }

  function recoverDingTalk(session: OwnerSession): Promise<DingTalkLive> {
    const live = ensureDingTalk(session);
    if (live.initialized) return Promise.resolve(live);
    if (live.initializing) return live.initializing.then(() => live);
    const task = enqueue(session, async () => {
      if (live.initialized) return;
      session.assertSessionWrite(session.hold);
      await live.init();
      session.assertSessionWrite(session.hold);
      live.initialized = true;
    }).catch(error => {
      if (live.initializing === task) live.initializing = undefined;
      throw error;
    });
    live.initializing = task;
    return task.then(() => live);
  }

  function ensureWechat(session: OwnerSession): WechatLive {
    if (session.wechat) return session.wechat;
    session.assertSessionWrite(session.hold);
    const resources = session.getSessionResources();
    const check = () => session.assertSessionWrite(session.hold);
    const deliver = () => session.assertOwnerDelivery();
    const store = session.secrets(check);
    const instanceScope = buildDomesticScope(session, 'wechat', check, deliver, session.transportLife.signal);
    const appVersion = ports.version?.trim() || '1.0.0';
    const policyConfig = readWechatCompatibilityConfig();
    const policy = new WechatCompatibilityPolicyService({
      manifestUrl: policyConfig.manifestUrl,
      publicKeySpkiBase64: policyConfig.publicKeySpkiBase64,
      trustedHelpUrlPrefixes: policyConfig.trustedHelpUrlPrefixes,
      cachePath() {
        check();
        return policyConfig.cachePath
          ? policyConfig.cachePath()
          : path.join(session.physicalProfile, 'controlled-config', 'wechat-compatibility-policy.v1.json');
      },
      appVersion() {
        check();
        return (policyConfig.appVersion?.() ?? ports.version)?.trim() || '1.0.0';
      },
      fetch(url, init) {
        check();
        const signal = AbortSignal.any([session.transportLife.signal, init.signal]);
        return policyConfig.fetch
          ? policyConfig.fetch(url, { ...init, signal })
          : outboundFetch(url, { ...init, signal }, check);
      },
      ...(policyConfig.now ? { now: policyConfig.now } : {}),
      ...(policyConfig.refreshIntervalMs !== undefined ? { refreshIntervalMs: policyConfig.refreshIntervalMs } : {}),
      ...(policyConfig.fetchTimeoutMs !== undefined ? { fetchTimeoutMs: policyConfig.fetchTimeoutMs } : {}),
    });
    const isPolicyDisabled = () => overrides.isWechatCompatibilityDisabled?.() === true || policy.isDisabled();
    let policyStopped = false;
    let unsubscribePolicy: (() => void) | undefined;
    const stopPolicy = () => {
      if (policyStopped) return;
      policyStopped = true;
      unsubscribePolicy?.();
      unsubscribePolicy = undefined;
      policy.stop();
    };
    session.transportLife.signal.addEventListener('abort', stopPolicy, { once: true });
    try {
      const imHost: IMHost = {
        secrets: store,
        paths: {
          feishuMediaDir: path.join(session.root, 'feishu-media'),
          wecomMediaDir: path.join(session.root, 'wecom-media'),
        },
        media: resources.media(check),
        files: resources.files(check),
        ipc: {
          throwIpcError,
          handle() { throw new Error('Direct IPC registration unavailable'); },
          broadcast(channel, payload) {
            if (channel !== 'wechatBot:state-changed') return;
            publishEvent(session, channel, payload, deliver);
          },
        },
        httpPostForm: async (url, body) => {
          check();
          const response = await outboundFetch(url, { method: 'POST', body, signal: session.transportLife.signal }, check);
          return { status: response.status, body: await response.json() };
        },
      };
      const createTransport: WechatIMDeps['createTransport'] = overrides.createWechatTransport ?? (({ credentials: binding, onAuthorizationEvent }) => {
        check();
        return new TencentIlinkTransport({
          baseUrl: binding?.baseUrl ?? WECHAT_AUTH_BASE_URL,
          token: binding?.botToken,
          appId: binding?.ilinkBotId,
          botAgent: `Cindy/${appVersion}`,
          authorizationObserver: onAuthorizationEvent ? { onEvent: onAuthorizationEvent } : undefined,
          fetch(input, init = {}) {
            const url = input.toString();
            const isStop = new URL(url).pathname.endsWith('/ilink/bot/msg/notifystop');
            const guard = () => {
              if (isStop) {
                deliver();
              } else {
                check();
                if (isPolicyDisabled()) unavailable('WECHAT_DISABLED_BY_POLICY');
              }
              init.signal?.throwIfAborted();
            };
            guard();
            return outboundFetch(url, init, guard);
          },
        }) as WechatTransport;
      });
      policy.start();
      const runtime = new WechatIM({
        host: imHost,
        instanceScope,
        getDbClient() { deliver(); return session.db.client; },
        createTransport,
        async openAuthorizationUrl() { unavailable('WECHAT_AUTHORIZATION_UNAVAILABLE'); },
        captureAccountGeneration: () => isValid(deliver) ? session.accountEpoch : null,
        isAccountGenerationCurrent: token => token === session.accountEpoch && isValid(deliver),
        isCompatibilityDisabled: isPolicyDisabled,
      }, createWechatMediaStaging({
        ownerPath(...parts) { deliver(); return path.join(session.root, ...parts); },
        blobStore: hostBlobStore,
        ingestMedia(params) {
          deliver();
          return hostMediaIngest.ingestMedia(params, session.db.client.drizzle);
        },
        decodeSilkToWav(silk, signal) {
          deliver();
          return overrides.decodeSilkToWav
            ? overrides.decodeSilkToWav(silk, signal)
            : decodeWechatSilkToWav(silk, signal, hostRuntimeLayout().wechatSilkWorker);
        },
      }));
      const config = {
        agentKind: IM_DEFAULT_SETTINGS.agentKind,
        defaultModel: IM_DEFAULT_SETTINGS.agents[IM_DEFAULT_SETTINGS.agentKind].model,
        defaultPermissionMode: IM_DEFAULT_SETTINGS.permissionMode,
        effortOverrides: IM_DEFAULT_EFFORT_OVERRIDES,
      };
      const adapter = buildWechatAdapter(runtime, config);
      adapter.sessions.ensureWorkingDir = bot => { check(); return resolveWechatWorkingDir(bot, session.root); };
      const orchestrator = createImOrchestrator(adapter, {
        companionBotId() { check(); return readWechatChannelSettings(session.root, 'write').companionBotId ?? null; },
      });
      runtime.attachTurnRuntime({
        runner: orchestrator.turnRunner,
        repo: orchestrator.repo,
        config,
        publishExpiry(rows) {
          for (const { sessionId, id, rowid, text, createdAt } of rows) {
            publishEvent(session, 'local-db:messages:created', {
              sessionId,
              message: {
                id, clientId: id, rowid, sessionId, role: 'assistant', content: text,
                toolUseId: null, agentMeta: null, createdAt: new Date(createdAt).toISOString(),
              },
            }, check);
          }
        },
        resetSessionToDefaults(id, cfg, prepared) {
          check();
          return resetImSessionToChannelDefaults(id, cfg, prepared, 'wechat');
        },
      });
      const operations = createDomesticWechatOperations(runtime, {
        ownerRoot: () => session.root,
        committed: deliver,
        withLocks: withBotProfileLocks,
        async botActive(id) {
          check();
          const status = await session.db.readBotStatus(id);
          check();
          return status === 'active';
        },
        changed(ownerId, settings) {
          if (ownerId === session.stamp.dataOwnerId) {
            publishEvent(session, 'wechatBot:channel-settings-changed', settings, deliver);
          }
        },
      });
      overrides.onWechatRuntime?.(runtime);
      overrides.onWechatOrchestrator?.(orchestrator);

      const live: WechatLive = {
        session,
        label: 'wechat',
        runtime,
        orchestrator,
        operations,
        initialized: false,
        runtimeDisposed: false,
        unregistered: false,
        sessionsDrained: false,
        async close() {
          stopPolicy();
          if (live.runtimeDisposed && live.unregistered && live.sessionsDrained) {
            if (session.wechat === live) session.wechat = undefined;
            return true;
          }
          if (!live.runtimeDisposed) {
            try {
              await live.runtime.dispose();
              live.runtimeDisposed = true;
            } catch (error) {
              ports.log.warn(`regional wechat dispose failed: ${String(error)}`);
              return false;
            }
          }
          if (!live.unregistered) {
            try {
              live.orchestrator.unregister();
              live.unregistered = true;
            } catch (error) {
              ports.log.warn(`regional wechat unregister failed: ${String(error)}`);
              return false;
            }
          }
          if (!live.sessionsDrained) {
            try {
              await live.orchestrator.disposeAllSessions();
              if (live.orchestrator.turnRunner?.hasActiveWork()) throw new Error('IM_SESSION_STILL_ACTIVE');
              live.sessionsDrained = true;
            } catch (error) {
              ports.log.warn(`regional wechat drain sessions failed: ${String(error)}`);
              return false;
            }
          }
          if (session.wechat === live) session.wechat = undefined;
          return true;
        },
      };
      let policySubscribed = false;
      unsubscribePolicy = policy.subscribe(() => {
        if (!policySubscribed || policyStopped) return;
        if (!isValid(check)) return;
        void (async () => {
          if (live.initializing) await live.initializing.catch(() => undefined);
          if (policyStopped || !isValid(check) || !live.initialized) return;
          try {
            await runtime.setCompatibilityDisabled(isPolicyDisabled());
          } catch (error) {
            live.initialized = false;
            live.initializing = undefined;
            ports.log.warn('regional wechat policy transition failed', { code: safeDiagnosticCode(error, 'POLICY_TRANSITION_FAILED') });
          }
        })();
      });
      policySubscribed = true;
      session.wechat = live;
      return live;
    } catch (error) {
      stopPolicy();
      throw error;
    }
  }

  function recoverWechat(session: OwnerSession): Promise<WechatLive> {
    const live = ensureWechat(session);
    if (live.initialized) return Promise.resolve(live);
    if (live.initializing) return live.initializing.then(() => live);
    const task = enqueue(session, async () => {
      if (live.initialized) return;
      session.assertSessionWrite(session.hold);
      await live.runtime.init();
      session.assertSessionWrite(session.hold);
      live.initialized = true;
    }).finally(() => {
      if (live.initializing === task) live.initializing = undefined;
    });
    live.initializing = task;
    return task.then(() => live);
  }

  function ensureNotification(session: OwnerSession): NotificationLive {
    if (session.notification) return session.notification;
    session.assertSessionWrite(session.hold);
    const codec = ports.credentials(() => session.assertSessionWrite(session.hold));
    if (!codec) unavailable('Owner credentials unavailable');
    const physicalProfile = realpathSync.native(ports.profileDir);
    const service = createImRegionalNotification({
      profile: physicalProfile,
      desktopProfile: physicalProfile,
      owner: session.stamp.dataOwnerId!,
      ownerKey: session.storageKey,
      credentials: codec,
      admission: () => ports.admission(),
      holdGeneration: () => ports.holdGeneration(),
      assertPartitionCurrent: () => session.assertOwnerDelivery(),
      fetch: (url, init, check) => outboundFetch(url, init, check),
      capture(): NotificationGuard & { owner: string; holdGeneration: number } {
        const req = notificationScope.getStore();
        return {
          owner: req?.owner ?? session.stamp.dataOwnerId!,
          holdGeneration: req?.holdGeneration ?? session.hold,
          signal: req?.signal ?? session.transportLife.signal,
          assertCurrent() { session.assertSessionWrite(req?.holdGeneration ?? session.hold); req?.assertCurrent(); },
          assertDelivery() { session.assertOwnerDelivery(); req?.assertDelivery(); },
        };
      },
    });
    service.start();
    const live: NotificationLive = {
      session,
      label: 'notification',
      service,
      retired: false,
      async close() {
        if (live.retired) {
          if (session.notification === live) session.notification = undefined;
          return true;
        }
        try {
          await live.service.retire();
          live.retired = true;
        } catch (error) {
          ports.log.warn(`regional notification retire failed: ${String(error)}`);
          return false;
        }
        if (session.notification === live) session.notification = undefined;
        return true;
      },
    };
    session.notification = live;
    return live;
  }

  async function acquireSession(options: {
    deliveryCheck: Check;
    writeCheck: Check;
    hold: number;
  }): Promise<OwnerSession> {
    installSubscriptions();
    return runTransition(async () => {
      if (runtimeClosed) unavailable('Regional IM runtime closed');
      options.deliveryCheck();
      options.writeCheck();
      const stamp = ports.readOwnerStamp(), lease = ports.admission(), telegram = ports.telegram(), ownerKey = activeOwnerScopeKey();
      const matchesCurrent = (candidate: OwnerSession) => !candidate.ownerClosed && !candidate.writesRetired
        && candidate.stamp.dataOwnerId === stamp?.dataOwnerId && candidate.stamp.ownerGeneration === stamp?.ownerGeneration
        && candidate.lease === lease && candidate.telegram === telegram && candidate.ownerKey === ownerKey
        && candidate.hold === options.hold;
      if (activeSession && !matchesCurrent(activeSession)) {
        const sameOwner = activeSession.stamp.dataOwnerId === stamp?.dataOwnerId
          && activeSession.stamp.ownerGeneration === stamp?.ownerGeneration && activeSession.lease === lease;
        void drainSession(activeSession, !sameOwner).catch(() => undefined);
      }
      await confirmAllDrained();
      if (runtimeClosed) unavailable('Regional IM runtime closed');
      options.deliveryCheck();
      options.writeCheck();
      let current = activeSession;
      if (!current || !matchesCurrent(current)) {
        current = createSession(options.hold);
        activeSession = current;
      } else {
        current.assertSessionWrite(options.hold);
      }
      return current;
    });
  }

  function isDelegatedToRegional(ownerKey: string, lease: LeaseWithDelivery, telegram: TelegramRuntime): boolean {
    return delegatedOwner !== null && delegatedOwner.ownerKey === ownerKey
      && delegatedOwner.lease === lease && delegatedOwner.telegram === telegram;
  }

  function admitRequest(request: HostIpcHandlerContext) {
    installSubscriptions();
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Native application document required');
    const scope = ports.captureScope(request);
    if (!scope || !request.registerReplyCheck) throwIpcError('PERMISSION_DENIED', 'Native IM document required');
    scope.assertCurrent();
    const { lease, stamp, ownerKey, storageKey, root, db, telegram, physicalProfile, assertOwner } = captureOwnerContext();
    const hold = ports.holdGeneration();
    const requestDelivery = () => { scope.assertCurrent(); assertOwner(); };
    const requestWrite = () => {
      scope.assertBeforeCommit();
      requestDelivery();
      if (ports.holdGeneration() !== hold) unavailable('IM writer changed');
      lease.assertCurrent();
      ports.assertWritable();
    };
    requestDelivery();
    request.registerReplyCheck(() => isValid(requestDelivery));
    return { scope, lease, stamp, ownerKey, storageKey, root, db, telegram, physicalProfile, hold, requestDelivery, requestWrite };
  }

  function sessionMatching(admitted: ReturnType<typeof admitRequest>): OwnerSession | null {
    if (!activeSession || activeSession.ownerClosed) return null;
    if (
      activeSession.stamp.dataOwnerId !== admitted.stamp.dataOwnerId
      || activeSession.stamp.ownerGeneration !== admitted.stamp.ownerGeneration
      || activeSession.lease !== admitted.lease || activeSession.telegram !== admitted.telegram
      || activeSession.ownerKey !== admitted.ownerKey
    ) {
      return null;
    }
    return activeSession;
  }

  function readOfflineDingTalkState(storageKey: string, delivery: Check): DingTalkPublicState {
    delivery();
    const secrets = openSecrets(storageKey, delivery);
    const appKey = secrets.read('dingtalk-bot-app-key')?.trim() || null;
    const hasSecret = Boolean(secrets.read('dingtalk-bot-app-secret')?.trim());
    const ownerUserId = secrets.read('dingtalk-bot-owner-user-id')?.trim() || null;
    delivery();
    return { status: { kind: 'idle' }, appKey, hasSecret, ownerUserId };
  }

  function readOfflineWechatState(
    db: ReturnType<typeof captureImOwnerDatabase>,
    physicalProfile: string,
    delivery: Check,
  ) {
    delivery();
    const bound = Boolean(db.client.withMemberDatabase?.(raw =>
      raw.prepare('SELECT 1 FROM wechat_sync_state WHERE is_active = 1 LIMIT 1').get(),
    ));
    const disabled = isOfflineWechatCompatibilityDisabled(physicalProfile, delivery);
    delivery();
    return {
      phase: disabled ? ('disabled_by_policy' as const) : ('disconnected' as const),
      bound,
      queuedTasks: 0,
    };
  }

  function invoke(request: HostIpcHandlerContext, channel: RegionalImChannel): (args: readonly unknown[]) => Promise<unknown> {
    const admitted = admitRequest(request);
    return async (args: readonly unknown[]) => {
      const { scope, lease, stamp, ownerKey, storageKey, db, telegram, physicalProfile, hold, requestDelivery, requestWrite } = admitted;

      const regionalOp = ports.delegateRegional?.(request, channel) ?? null;
      if (regionalOp) {
        await runTransition(async () => {
          pendingHoldRecovery = null;
          clearRecoveryRetry();
          if (activeSession) void drainSession(activeSession, true).catch(() => undefined);
          await confirmAllDrained();
          delegatedOwner = { ownerKey, lease, telegram };
        });
        requestDelivery();
        return regionalOp(args);
      }

      if (channel === 'wecomGroupNotification:get-state') {
        requestDelivery();
        const codec = ports.credentials(requestDelivery);
        if (!codec) unavailable('Owner credentials unavailable');
        const realm = requireRealm(ports.readRealm());
        const reader = createImRegionalReadRuntime({
          partition: { profile: physicalProfile, owner: stamp, realm, credentials: codec, assertCurrent: requestDelivery },
          admission: () => ports.admission(),
          readOwnerStamp: () => ports.readOwnerStamp() ?? { dataOwnerId: null, ownerGeneration: 0 },
          readRealm: () => ports.readRealm(),
          isOwnerBoundaryPending: () => ports.isOwnerBoundaryPending(),
        });
        const result = reader.getState(request);
        requestDelivery();
        return result;
      }

      const canWriteNow = () => !isDelegatedToRegional(ownerKey, lease, telegram)
        && isValid(() => { requestDelivery(); lease.assertCurrent(); ports.assertWritable(); });

      if (channel === 'dingtalkBot:get-state') {
        const existing = sessionMatching(admitted);
        if (existing?.dingtalk && (existing.dingtalk.initialized || !canWriteNow())) {
          const delivery = () => { requestDelivery(); existing.assertOwnerDelivery(); };
          delivery();
          const state = existing.dingtalk.im.getPublicState();
          delivery();
          return state;
        }
        if (!canWriteNow()) return readOfflineDingTalkState(storageKey, requestDelivery);
        const currentHold = ports.holdGeneration();
        const readWrite = () => {
          requestDelivery();
          if (ports.holdGeneration() !== currentHold) unavailable('IM writer changed');
          lease.assertCurrent();
          ports.assertWritable();
        };
        const session = await acquireSession({ deliveryCheck: requestDelivery, writeCheck: readWrite, hold: currentHold });
        const live = await recoverDingTalk(session);
        clearPendingRecoveryChannel({ dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration, ownerKey, lease, telegram }, 'dingtalk');
        const delivery = () => { requestDelivery(); session.assertOwnerDelivery(); };
        delivery();
        const state = live.im.getPublicState();
        delivery();
        return state;
      }

      if (channel === 'wechatBot:get-state') {
        const existing = sessionMatching(admitted);
        if (existing?.wechat && (existing.wechat.initialized || !canWriteNow())) {
          const delivery = () => { requestDelivery(); existing.assertOwnerDelivery(); };
          delivery();
          const state = existing.wechat.runtime.getState();
          delivery();
          return state;
        }
        if (!canWriteNow()) return readOfflineWechatState(db, physicalProfile, requestDelivery);
        const currentHold = ports.holdGeneration();
        const readWrite = () => {
          requestDelivery();
          if (ports.holdGeneration() !== currentHold) unavailable('IM writer changed');
          lease.assertCurrent();
          ports.assertWritable();
        };
        const session = await acquireSession({ deliveryCheck: requestDelivery, writeCheck: readWrite, hold: currentHold });
        const live = await recoverWechat(session);
        clearPendingRecoveryChannel({ dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration, ownerKey, lease, telegram }, 'wechat');
        const delivery = () => { requestDelivery(); session.assertOwnerDelivery(); };
        delivery();
        const state = live.runtime.getState();
        delivery();
        return state;
      }

      requestWrite();
      const session = await acquireSession({ deliveryCheck: requestDelivery, writeCheck: requestWrite, hold });
      const delivery = () => { requestDelivery(); session.assertOwnerDelivery(); };
      const write = () => { requestWrite(); session.assertSessionWrite(hold); };

      if (channel.startsWith('dingtalkBot:')) {
        const live = await recoverDingTalk(session);
        clearPendingRecoveryChannel({ dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration, ownerKey, lease, telegram }, 'dingtalk');
        return enqueue(session, async () => {
          write();
          const retainsConnection = channel === 'dingtalkBot:save' || channel === 'dingtalkBot:reconnect';
          const preCommitAbort = retainsConnection ? new AbortController() : null;
          let committed = false;
          const onRequestAbort = () => {
            if (!committed) preCommitAbort?.abort(scope.signal.reason);
          };
          if (preCommitAbort) {
            if (scope.signal.aborted) preCommitAbort.abort(scope.signal.reason);
            else scope.signal.addEventListener('abort', onRequestAbort, { once: true });
          }
          const sessionWrite = () => session.assertSessionWrite(hold);
          const sessionDelivery = () => session.assertOwnerDelivery();
          const domesticScope = retainsConnection
            ? buildDomesticScope(
              session,
              'dingtalk',
              () => (committed ? sessionWrite() : write()),
              () => (committed ? sessionDelivery() : delivery()),
              preCommitAbort!.signal,
            )
            : buildDomesticScope(session, 'dingtalk', write, delivery, scope.signal);
          try {
            const result = await live.dispatch(channel, args, domesticScope);
            if (channel === 'dingtalkBot:clear') {
              write();
              if (clearPersonalChannelChoice('dingtalk', session.root)) {
                publishEvent(session, 'imPersonalChannel:changed', {
                  channel: 'dingtalk', companionBotId: null, projectDir: null,
                }, delivery);
              }
            } else if (retainsConnection) {
              committed = true;
              scope.signal.removeEventListener('abort', onRequestAbort);
            }
            delivery();
            return result;
          } catch (error) {
            if (preCommitAbort && !committed) preCommitAbort.abort(error);
            rethrowMappedError(error);
          } finally {
            if (preCommitAbort) scope.signal.removeEventListener('abort', onRequestAbort);
          }
        });
      }

      if (channel.startsWith('wechatBot:')) {
        const live = await recoverWechat(session);
        clearPendingRecoveryChannel({ dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration, ownerKey, lease, telegram }, 'wechat');
        return enqueue(session, async () => {
          write();
          const domesticScope = buildDomesticScope(session, 'wechat', write, delivery, scope.signal);
          try {
            if (channel === 'wechatBot:set-companion') {
              const [botId, options] = args;
              if (botId !== null && (typeof botId !== 'string' || !VALID_BOT_ID.test(botId))) {
                throwIpcError('INVALID_PARAMS', 'Invalid buddy');
              }
              const allowReassign = Boolean(
                options && typeof options === 'object' && 'allowReassign' in options
                && (options as { allowReassign?: unknown }).allowReassign === true,
              );
              const result = await live.operations.setCompanion(botId, allowReassign, domesticScope);
              delivery();
              return result;
            }
            if (channel === 'wechatBot:reset-working-directory') {
              const result = await live.operations.resetWorkingDirectory(domesticScope);
              delivery();
              return result;
            }
            await live.operations.unbind(domesticScope);
            if (isValid(write) && clearPersonalChannelChoice('wechat', session.root)) {
              publishEvent(session, 'imPersonalChannel:changed', {
                channel: 'wechat', companionBotId: null, projectDir: null,
              }, delivery);
            }
            delivery();
            return { ok: true as const };
          } catch (error) {
            rethrowMappedError(error);
          }
        });
      }

      return enqueue(session, async () => {
        write();
        const live = ensureNotification(session);
        const reqCtx: NotificationRequestContext = {
          owner: session.stamp.dataOwnerId!,
          holdGeneration: hold,
          signal: AbortSignal.any([scope.signal, session.transportLife.signal]),
          assertCurrent: write,
          assertDelivery: delivery,
        };
        try {
          if (channel === 'wecomGroupNotification:save-and-test') {
            if (typeof args[0] !== 'string') throwIpcError('INVALID_PARAMS', 'webhookUrl must be a string');
            const message = parseTestMessage(args[1]);
            const result = await notificationScope.run(reqCtx, () =>
              live.service.invoke(channel, [args[0], message], randomUUID()),
            );
            delivery();
            return result;
          }
          if (channel === 'wecomGroupNotification:test') {
            const message = parseTestMessage(args[0]);
            const result = await notificationScope.run(reqCtx, () =>
              live.service.invoke(channel, [message], randomUUID()),
            );
            delivery();
            return result;
          }
          if (channel === 'wecomGroupNotification:set-enabled') {
            if (typeof args[0] !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
            const result = await notificationScope.run(reqCtx, () =>
              live.service.invoke(channel, [args[0]]),
            );
            delivery();
            return result;
          }
          const result = await notificationScope.run(reqCtx, () =>
            live.service.invoke('wecomGroupNotification:clear', []),
          );
          delivery();
          return result;
        } catch (error) {
          rethrowMappedError(error);
        }
      });
    };
  }

  return {
    invoke,
    async retire(): Promise<void> {
      if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
      delegatedOwner = null;
      pendingHoldRecovery = null;
      clearRecoveryRetry();
      if (activeSession) void drainSession(activeSession, true).catch(() => undefined);
      await confirmAllDrained();
    },
    async dispose(): Promise<void> {
      if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
      runtimeClosed = true;
      delegatedOwner = null;
      pendingHoldRecovery = null;
      clearRecoveryRetry();
      offOwner?.(); offHold?.(); offProfileWritable?.(); offOwnerStop?.();
      offOwner = undefined; offHold = undefined; offProfileWritable = undefined; offOwnerStop = undefined; subscribed = false;
      if (activeSession) void drainSession(activeSession, true).catch(() => undefined);
      while (drainingSessions.size > 0) await Promise.allSettled([...drainingSessions]);
      for (const handle of [...unconfirmedCloses]) await closeHandle(handle);
    },
  };
}
