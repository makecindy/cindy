import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pollFeishuAppRegistration, requestFeishuAppRegistration } from '@cindy/im';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  activeOwnerScopeKey, dataOwnerStorageKey, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { resolveImSessionDefaults } from '../../../../desktop/src/main/im/defaultSessionSettings.js';
import { DISCORD_ORCHESTRATOR_CONFIG } from '../../../../desktop/src/main/im/discord/index.js';
import { checkImSessionAuth } from '../../../../desktop/src/main/im/imSessionAuthCore.js';
import { clearDirectDeliveries, directDeliveryDirectory } from '../../../../desktop/src/main/im/imessage/directDelivery.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { checkImRouteAuth } from '../../../../desktop/src/main/im/shared/authCheck.js';
import {
  createBotImConnectionAdd, parseBotImConnectionAddInput, type BotImConnectionAddOptions, type BotImConnectionAddPorts,
} from '../../../../desktop/src/main/im/shared/botImConnectionAddCore.js';
import {
  connectionViewOf, discordChannelsViewOf, removeConnection, routingIdentityOf,
  type BotImTransportInstance, type ConnectionRemovalDeps,
} from '../../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { IDENTITY_SECRET_KEY, SECRET_KEYS_BY_CHANNEL } from '../../../../desktop/src/main/im/shared/botImConnectionRuntimeCore.js';
import {
  addBotImConnectionRecord, isBotImConnectionId, listBotImConnections, personalFeishuReply, readBotImConnection,
  removeBotImConnectionRecord, secretKeyPrefixFor, setBotImConnectionDiscordChannelAccess, updateBotImConnectionRecord,
} from '../../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { cancelFeishuConnectionRegistration } from '../../../../desktop/src/main/im/shared/botImFeishuRegistration.js';
import { beginFeishuRegistration, cancelFeishuRegistration, type FeishuRegistrationDeps } from '../../../../desktop/src/main/im/shared/botImFeishuRegistrationCore.js';
import { createPersonalAdoption, createPersonalReplyTarget, type BotImPersonalAdoptionDeps } from '../../../../desktop/src/main/im/shared/botImPersonalAdoptionCore.js';
import { createPersonalChannelCore } from '../../../../desktop/src/main/im/shared/personalChannelCore.js';
import { clearPersonalChannelChoice, isPersonalChannel, type PersonalChannel } from '../../../../desktop/src/main/im/shared/personalChannelStore.js';
import { readImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.js';
import { readTelegramBehavior } from '../../../../desktop/src/main/im/telegram/behaviorStore.js';
import { listTelegramKnownGroups } from '../../../../desktop/src/main/im/telegram/groupWindow.js';
import { TELEGRAM_ORCHESTRATOR_CONFIG } from '../../../../desktop/src/main/im/telegram/index.js';
import { withBotProfileLocks } from '../../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  BOT_IM_CONNECTION_CHANGED_EVENT, type BotImConnectionAddInput, type BotImConnectionListPayload,
  type BotImConnectionRecord, type BotImDiscordChannelsPayload, type BotImFeishuRegistrationStatus, type PersonalChannelState,
} from '../../../../desktop/src/shared/botImConnection.js';
import type { createCredentialStore } from '../../credentials/store.mjs';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { hostOutbound } from '../../outbound.mjs';
import type { createHostTelegramRuntime } from '../../telegram-runtime.js';
import { captureImOwnerDatabase, createHostPersonalChannelSource } from '../im-personal-sources.js';
import { commitGroupActivation, readGroupActivationInput, serializeTeammateChange, withConnectionBotLock } from '../im-teammate-sources.js';
import {
  isRegionalImHandoffActive,
  prepareLocalImActivation,
  registerLocalImHandoffParticipant,
} from './imAccountBoundaryOwners.js';
import { createImTeammateTransportBridge } from './imTeammateTransportBridge.js';

export const PERSONAL_IM_CONNECTION_CHANNELS = [
  'botImConnection:add', 'botImConnection:adopt', 'botImConnection:feishu-registration-begin',
  'botImConnection:feishu-registration-cancel', 'botImConnection:list', 'botImConnection:list-discord-channels',
  'botImConnection:list-groups', 'botImConnection:remove', 'botImConnection:set-discord-channel-access',
  'botImConnection:set-group-activation', 'botImConnection:update-imessage-config', 'discordBot:check-session-auth', 'imPersonalChannel:get',
  'imPersonalChannel:set-companion', 'imPersonalChannel:set-project', 'telegramBot:check-session-auth',
] as const;

export type PersonalImConnectionChannel = (typeof PERSONAL_IM_CONNECTION_CHANNELS)[number];

export const PERSONAL_IM_PUSH_CHANNELS = [
  BOT_IM_CONNECTION_CHANGED_EVENT,
  'botImConnection:feishu-registration-status',
  'imPersonalChannel:changed',
] as const;

type Check = () => void;
type Codec = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt'>;
type TelegramRuntime = Awaited<ReturnType<typeof createHostTelegramRuntime>>;
type RegionalResources = ReturnType<TelegramRuntime['captureRegionalResources']>;
type PostForm = Parameters<typeof requestFeishuAppRegistration>[0];
type LeaseWithDelivery = AdmissionLease & { assertDeliveryCurrent?(): void };

export interface PersonalImDocumentScope {
  readonly signal: AbortSignal;
  readonly document: { readonly signal: AbortSignal; assertCurrent(): void };
  assertCurrent(): void;
  assertBeforeCommit(): void;
}

export interface PersonalImConnectionsPorts {
  readonly profileDir: string;
  readonly admission: () => LeaseWithDelivery | null;
  readonly readOwnerStamp: () => HostIpcOwnerStamp | null;
  readonly isOwnerBoundaryPending: () => boolean;
  readonly assertWritable: () => void;
  readonly holdGeneration: () => number;
  readonly telegram: () => TelegramRuntime | null;
  readonly credentials: (authorize: Check) => Codec | null;
  readonly publish: (event: Record<string, unknown>) => unknown;
  readonly captureScope: (request: HostIpcHandlerContext) => PersonalImDocumentScope | null;
  readonly delegateRegional?: (request: HostIpcHandlerContext, channel: PersonalImConnectionChannel) => ((payload?: unknown) => Promise<unknown>) | null;
  readonly subscribeHold?: (listener: () => void) => () => void;
  readonly subscribeOwnerStop?: (listener: () => void) => () => void;
  readonly log: { info(message: string): void; warn(message: string): void; error(message: string): void };
}

export interface PersonalImConnectionsOverrides {
  readonly createTransport?: (record: BotImConnectionRecord, check: Check, resources: RegionalResources) => BotImTransportInstance;
  readonly postForm?: PostForm;
  readonly settleMs?: number;
  readonly pluginEngineName?: (providerId: string) => string | null;
}

interface InstanceGuard {
  check(): void;
  bind(live: LiveConnection): void;
  commit(holdGeneration: number): void;
  isCommitted(): boolean;
}

interface LiveConnection {
  readonly session: OwnerSession;
  record: BotImConnectionRecord;
  transport: BotImTransportInstance;
  offStatus: () => void;
  guard: InstanceGuard;
  retired: boolean;
  transportClosed: boolean;
  unregistered: boolean;
  sessionsDrained: boolean;
  closing?: Promise<boolean>;
}

interface OwnerSession {
  readonly stamp: Readonly<HostIpcOwnerStamp>;
  readonly ownerKey: string;
  readonly storageKey: string;
  readonly root: string;
  readonly lease: LeaseWithDelivery;
  readonly db: ReturnType<typeof captureImOwnerDatabase>;
  readonly telegram: TelegramRuntime;
  readonly hold: number;
  readonly leaseToken: object;
  readonly transportLife: AbortController;
  readonly instances: Map<string, LiveConnection>;
  recovered: boolean;
  recovering?: Promise<void>;
  writesRetired: boolean;
  ownerClosed: boolean;
  queue: Promise<unknown>;
  draining?: Promise<void>;
  sessionResources?: RegionalResources;
  bridge?: ReturnType<typeof createImTeammateTransportBridge>;
  assertOwnerDelivery(): void;
  assertSessionWrite(expectedHold?: number): void;
  getSessionResources(): RegionalResources;
  getBridge(): ReturnType<typeof createImTeammateTransportBridge>;
  secrets(guard: Check): ReturnType<typeof createOwnerScopedImSecretStore>['secrets'];
}

const REGIONAL_CHANNELS = new Set<string>(['wecom', 'dingtalk', 'wechat']);
const RECOVERABLE_CHANNELS = new Set<string>(['telegram', 'discord', 'feishu', 'imessage']);

function unavailable(message: string): never { throwIpcError('PRECONDITION_FAILED', message); }
function unsupported(message: string): never { throwIpcError('UNSUPPORTED_CAPABILITY', message); }
function assertHostOwnedChannel(channel: string): void {
  if (REGIONAL_CHANNELS.has(channel)) unsupported('Regional IM channel is not held by this Host');
}
function requireConnectionId(payload: unknown): string {
  const id = (payload as { id?: unknown } | null)?.id;
  if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
  return id;
}
function requirePersonalChannel(payload: unknown): PersonalChannel {
  const channel = (payload as { channel?: unknown } | null)?.channel;
  if (!isPersonalChannel(channel)) throwIpcError('INVALID_PARAMS', 'channel is invalid');
  return channel;
}
function isValid(check: Check): boolean { try { check(); return true; } catch { return false; } }
function assertDelivery(lease: LeaseWithDelivery): void {
  if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
  else lease.assertCurrent();
}
function identityValueOf(input: BotImConnectionAddInput): string {
  if (input.channel === 'imessage') return input.serverUrl;
  if (input.channel === 'feishu') return input.appId;
  if (input.channel === 'wecom') return input.wecomBotId;
  if (input.channel === 'dingtalk') return input.appKey;
  return input.token;
}
function defaultPostForm(assertCurrent: Check, signal: AbortSignal): PostForm {
  return async (url, form) => {
    assertCurrent();
    const response = await hostOutbound.outboundFetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(), signal, redirect: 'error',
    }, assertCurrent);
    const text = await response.text();
    assertCurrent();
    try { return { status: response.status, body: JSON.parse(text) as unknown }; }
    catch { return { status: response.status, body: { error: text || `HTTP ${response.status}` } }; }
  };
}

export function createPersonalImConnectionsRuntime(ports: PersonalImConnectionsPorts, overrides: PersonalImConnectionsOverrides = {}) {
  let activeSession: OwnerSession | null = null;
  let runtimeClosed = false;
  let transitionGate: Promise<unknown> = Promise.resolve();
  let delegatedOwner: { ownerKey: string; lease: LeaseWithDelivery; telegram: TelegramRuntime; handoffScoped: boolean } | null = null;
  const drainingSessions = new Set<Promise<void>>();
  const unconfirmedCloses = new Set<LiveConnection>();
  const closeScope = new AsyncLocalStorage<LiveConnection>();
  let subscribed = false;
  let offOwner: (() => void) | undefined;
  let offHold: (() => void) | undefined;
  let offOwnerStop: (() => void) | undefined;
  let offRegionalHandoff: (() => void) | undefined;

  function runTransition<T>(run: () => Promise<T>): Promise<T> {
    if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
    const next = transitionGate.then(run);
    transitionGate = next.catch(() => undefined);
    return next;
  }

  function closeLiveConnection(session: OwnerSession, live: LiveConnection): Promise<boolean> {
    live.retired = true;
    live.offStatus();
    if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
    if (live.transportClosed && live.unregistered && live.sessionsDrained) {
      unconfirmedCloses.delete(live);
      if (session.instances.get(live.record.id) === live) session.instances.delete(live.record.id);
      return Promise.resolve(true);
    }
    if (live.closing) return live.closing;
    const attempt = closeScope.run(live, async () => {
      if (!live.transportClosed) {
        try {
          await (live.transport.im.dispose as (requireClosed?: boolean) => Promise<void>)(true);
          live.transportClosed = true;
        } catch (error) {
          unconfirmedCloses.add(live);
          ports.log.warn(`bot im connection ${live.record.id}: strict dispose failed: ${String(error)}`);
          return false;
        }
      }
      if (!live.unregistered) {
        try {
          live.transport.orchestrator.unregister();
          live.unregistered = true;
        } catch (error) {
          unconfirmedCloses.add(live);
          ports.log.warn(`bot im connection ${live.record.id}: unregister failed: ${String(error)}`);
          return false;
        }
      }
      if (!live.sessionsDrained) {
        try {
          await live.transport.orchestrator.disposeAllSessions();
          if (live.transport.orchestrator.turnRunner?.hasActiveWork()) throw new Error('IM_SESSION_STILL_ACTIVE');
          live.sessionsDrained = true;
        } catch (error) {
          unconfirmedCloses.add(live);
          ports.log.warn(`bot im connection ${live.record.id}: drain sessions failed: ${String(error)}`);
          return false;
        }
      }
      unconfirmedCloses.delete(live);
      if (session.instances.get(live.record.id) === live) session.instances.delete(live.record.id);
      return true;
    }).finally(() => {
      if (live.closing === attempt) live.closing = undefined;
    });
    live.closing = attempt;
    return attempt;
  }

  function drainSession(session: OwnerSession, closeOwner: boolean): Promise<void> {
    session.writesRetired = true;
    if (closeOwner) session.ownerClosed = true;
    session.transportLife.abort();
    cancelFeishuConnectionRegistration(undefined, { owner: session.ownerKey, lease: session.leaseToken });
    if (session.draining) return session.draining;
    const draining = closeScope.exit(() => (async () => {
      await session.queue.catch(() => undefined);
      for (const live of [...session.instances.values()]) await closeLiveConnection(session, live);
      await session.queue.catch(() => undefined);
      for (const live of [...session.instances.values()]) {
        if (!unconfirmedCloses.has(live)) await closeLiveConnection(session, live);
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
    for (const live of [...unconfirmedCloses]) {
      const closed = await closeLiveConnection(live.session, live);
      if (!closed) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    }
    if (unconfirmedCloses.size > 0) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  }

  function installSubscriptions(): void {
    if (subscribed) return;
    subscribed = true;
    offOwner = onAppSessionInvalidated(() => {
      delegatedOwner = null;
      if (activeSession) void drainSession(activeSession, true).catch(() => undefined);
    });
    if (typeof ports.subscribeHold === 'function') {
      offHold = ports.subscribeHold(() => { if (activeSession) void drainSession(activeSession, false).catch(() => undefined); });
    }
    if (typeof ports.subscribeOwnerStop === 'function') {
      offOwnerStop = ports.subscribeOwnerStop(() => {
        delegatedOwner = null;
        if (activeSession) void drainSession(activeSession, true).catch(() => undefined);
      });
    }
    offRegionalHandoff = registerLocalImHandoffParticipant(ports.profileDir, {
      id: 'personal-im-connections',
      retire: target => runTransition(async () => {
        if (activeSession && activeSession.stamp.dataOwnerId === target.dataOwnerId) {
          delegatedOwner = null;
          void drainSession(activeSession, true).catch(() => undefined);
        }
        await confirmAllDrained();
        if (runtimeClosed && unconfirmedCloses.size === 0) {
          offRegionalHandoff?.();
          offRegionalHandoff = undefined;
        }
      }),
    });
  }

  function openSecrets(storageKey: string, guard: Check) {
    const codec = ports.credentials(guard);
    if (!codec) unavailable('Owner credentials unavailable');
    return createOwnerScopedImSecretStore({
      userDataDir: () => ports.profileDir, ownerStorageKey: () => { guard(); return storageKey; },
      isAvailable: () => { guard(); return true; }, readOnlyRecovery: true,
      encrypt: value => { guard(); return codec.encrypt(value); },
      decrypt: value => { guard(); return codec.decrypt(value); },
    }).secrets;
  }

  function captureOwnerContext() {
    if (runtimeClosed) unavailable('Personal IM runtime closed');
    const lease = ports.admission(), stamp = ports.readOwnerStamp(), telegram = ports.telegram();
    if (!lease || !stamp?.dataOwnerId || !telegram || ports.isOwnerBoundaryPending()) unavailable('Personal IM runtime is unavailable');
    if (lease.profile !== realpathSync.native(ports.profileDir)) unavailable('Host profile admission mismatch');
    const db = captureImOwnerDatabase();
    const frozenStamp = Object.freeze({ dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration });
    const ownerKey = activeOwnerScopeKey(), storageKey = dataOwnerStorageKey(stamp.dataOwnerId), root = ownerScopedUserDataPath();
    const assertOwner = () => {
      const current = ports.readOwnerStamp();
      if (runtimeClosed || ports.isOwnerBoundaryPending() || !current?.dataOwnerId
        || current.dataOwnerId !== frozenStamp.dataOwnerId || current.ownerGeneration !== frozenStamp.ownerGeneration
        || ports.admission() !== lease || ports.telegram() !== telegram || activeOwnerScopeKey() !== ownerKey
        || ownerScopedUserDataPath() !== root) unavailable('Personal IM owner changed');
      db.assertOwner();
      assertDelivery(lease);
    };
    return { lease, stamp: frozenStamp, ownerKey, storageKey, root, db, telegram, assertOwner };
  }

  function createSession(expectedHold: number): OwnerSession {
    const { lease, stamp: frozenStamp, ownerKey, storageKey, root, db, telegram, assertOwner } = captureOwnerContext();
    const leaseToken = {}, transportLife = new AbortController();
    const instances = new Map<string, LiveConnection>();
    const session: OwnerSession = {
      stamp: frozenStamp, ownerKey, storageKey, root, lease, db, telegram, hold: expectedHold, leaseToken, transportLife, instances,
      recovered: false, writesRetired: false, ownerClosed: false, queue: Promise.resolve(),
      assertOwnerDelivery() {
        if (session.ownerClosed) unavailable('Personal IM owner changed');
        assertOwner();
      },
      assertSessionWrite(holdToCheck = expectedHold) {
        session.assertOwnerDelivery();
        if (session.writesRetired || transportLife.signal.aborted) unavailable('Personal IM writer retired');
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
      getBridge() {
        const resources = session.getSessionResources();
        if (session.bridge) return session.bridge;
        const codec = ports.credentials(() => session.assertSessionWrite(expectedHold));
        if (!codec) unavailable('Owner credentials unavailable');
        session.bridge = createImTeammateTransportBridge({
          profileDir: ports.profileDir, lease, profileHoldGeneration: ports.holdGeneration, signal: transportLife.signal,
          credentials: codec, media: resources.media, files: resources.files,
          reportDeliveryFailure: resources.reportDeliveryFailure, personalFeishuIm: () => null,
          wechat: () => unsupported('WeChat companion binding is managed by regional IM'),
        });
        return session.bridge;
      },
    };
    session.assertOwnerDelivery();
    return session;
  }

  function enqueue<T>(session: OwnerSession, run: () => Promise<T>): Promise<T> {
    if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
    const next = session.queue.then(() => serializeTeammateChange(run));
    session.queue = next.catch(() => undefined);
    return next;
  }

  function recoverSessionConnections(session: OwnerSession): Promise<void> {
    if (session.recovered) return Promise.resolve();
    if (session.recovering) return session.recovering;
    const recovery = enqueue(session, async () => {
      if (session.recovered) return;
      session.assertSessionWrite(session.hold);
      for (const record of listBotImConnections()) {
        session.assertSessionWrite(session.hold);
        if (!RECOVERABLE_CHANNELS.has(record.channel)) continue;
        if (session.instances.has(record.id)) continue;
        const preCommit = () => session.assertSessionWrite(session.hold);
        const live = instantiateConnection(session, record, preCommit);
        try {
          await live.transport.im.init();
          session.assertSessionWrite(session.hold);
          if (session.instances.get(record.id) !== live || live.retired) unavailable('IM_RETIRED');
          live.guard.commit(session.hold);
        } catch (error) {
          await closeLiveConnection(session, live);
          throw error;
        }
      }
      session.assertSessionWrite(session.hold);
      session.recovered = true;
    }).catch(error => {
      if (session.recovering === recovery) session.recovering = undefined;
      throw error;
    });
    session.recovering = recovery;
    return recovery;
  }

  async function acquireSession(options: {
    deliveryCheck: Check;
    writeCheck: Check;
    hold: number;
    recover: boolean;
  }): Promise<OwnerSession> {
    installSubscriptions();
    if (runtimeClosed) unavailable('Personal IM runtime closed');
    options.deliveryCheck();
    options.writeCheck();
    await prepareLocalImActivation(ports.profileDir, ports.readOwnerStamp());
    const { session, recovery } = await runTransition(async () => {
      if (runtimeClosed) unavailable('Personal IM runtime closed');
      options.deliveryCheck();
      options.writeCheck();
      const stamp = ports.readOwnerStamp(), lease = ports.admission(), telegram = ports.telegram(), ownerKey = activeOwnerScopeKey();
      if (isRegionalImHandoffActive(ports.profileDir, stamp)) unavailable('IM_REGIONAL_HANDOVER_ACTIVE');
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
      if (runtimeClosed) unavailable('Personal IM runtime closed');
      if (isRegionalImHandoffActive(ports.profileDir, ports.readOwnerStamp())) unavailable('IM_REGIONAL_HANDOVER_ACTIVE');
      options.deliveryCheck();
      options.writeCheck();
      let current = activeSession;
      if (!current || !matchesCurrent(current)) {
        delegatedOwner = null;
        current = createSession(options.hold);
        activeSession = current;
      } else {
        current.assertSessionWrite(options.hold);
      }
      const pendingRecovery = options.recover ? recoverSessionConnections(current) : Promise.resolve();
      return { session: current, recovery: pendingRecovery };
    });
    await recovery;
    options.deliveryCheck();
    return session;
  }

  function isDelegatedToRegional(
    ownerKey: string,
    lease: LeaseWithDelivery,
    telegram: TelegramRuntime,
    stamp: HostIpcOwnerStamp,
  ): boolean {
    if (
      delegatedOwner === null
      || delegatedOwner.ownerKey !== ownerKey
      || delegatedOwner.lease !== lease
      || delegatedOwner.telegram !== telegram
    ) {
      return false;
    }
    if (delegatedOwner.handoffScoped && !isRegionalImHandoffActive(ports.profileDir, stamp)) {
      delegatedOwner = null;
      return false;
    }
    return true;
  }

  function publishEvent(session: OwnerSession, channel: (typeof PERSONAL_IM_PUSH_CHANNELS)[number], payload: unknown, guard: Check): void {
    if (!isValid(guard)) return;
    ports.publish({ type: 'plugin_push', channel, payload, ownerStamp: { ...session.stamp } });
  }

  function buildListPayload(session: OwnerSession | null, deliveryCheck: Check): BotImConnectionListPayload {
    deliveryCheck();
    const reply = personalFeishuReply();
    return {
      connections: listBotImConnections().map(record => connectionViewOf(record, session?.instances.get(record.id)?.transport)),
      ...(reply ? { personalFeishuReply: reply } : {}),
    };
  }

  function broadcastConnections(session: OwnerSession, deliveryCheck: Check): void {
    if (!isValid(deliveryCheck)) return;
    publishEvent(session, BOT_IM_CONNECTION_CHANGED_EVENT, buildListPayload(session, deliveryCheck), deliveryCheck);
  }

  function instantiateConnection(session: OwnerSession, record: BotImConnectionRecord, preCommitWrite: Check): LiveConnection {
    preCommitWrite();
    let committed = false, committedHold = -1, liveRef: LiveConnection | undefined;
    const guard: InstanceGuard = {
      check() {
        if (committed) {
          session.assertSessionWrite(committedHold);
          if (!liveRef || liveRef.retired || session.instances.get(record.id) !== liveRef) unavailable('IM_RETIRED');
          return;
        }
        preCommitWrite();
        if (liveRef && (liveRef.retired || session.instances.get(record.id) !== liveRef)) unavailable('IM_RETIRED');
      },
      bind(live) { liveRef = live; },
      commit(hold) { committedHold = hold; committed = true; },
      isCommitted: () => committed,
    };
    const sessionResources = session.getSessionResources();
    const transport = overrides.createTransport
      ? overrides.createTransport(record, guard.check, sessionResources)
      : session.getBridge().create(record, guard.check);
    const offStatus = transport.im.onStatusChange(status => {
      const current = liveRef;
      if (!guard.isCommitted() || !current || current.retired || session.writesRetired || session.ownerClosed || session.instances.get(record.id) !== current) return;
      if (!isValid(guard.check)) return;
      const routingIdentity = routingIdentityOf(transport, status);
      if (routingIdentity && current.record.botContextId !== routingIdentity) {
        void enqueue(session, async () => {
          if (current.retired || session.writesRetired || session.ownerClosed || session.instances.get(record.id) !== current) return;
          guard.check();
          const next = await updateBotImConnectionRecord(record.id, { botContextId: routingIdentity }, () => {
            guard.check();
            if (current.retired || session.instances.get(record.id) !== current) unavailable('IM_RETIRED');
          });
          if (next && session.instances.get(record.id) === current) current.record = next;
        }).catch(error => {
          ports.log.warn(`bot im connection ${record.id}: persist botContextId failed: ${String(error)}`);
        });
      }
      broadcastConnections(session, () => {
        session.assertOwnerDelivery();
        if (current.retired || session.instances.get(record.id) !== current) unavailable('IM_RETIRED');
      });
    });
    const live: LiveConnection = {
      session, record, transport, offStatus, guard, retired: false,
      transportClosed: false, unregistered: false, sessionsDrained: false,
    };
    guard.bind(live);
    session.instances.set(record.id, live);
    return live;
  }

  function createConnectionAddCore(
    session: OwnerSession, write: Check, delivery: Check, canRollback: () => boolean,
    onInstantiated: (live: LiveConnection) => void, getCreated: () => LiveConnection | undefined,
  ) {
    const rollbackCheck = () => { if (!canRollback()) unavailable('IM writer changed'); };
    const portsForAdd: BotImConnectionAddPorts = {
      assertWritable(channel) { write(); assertHostOwnedChannel(channel); },
      readBotStatus: session.db.readBotStatus,
      identityInUse(channel, value, ignoreSettings) {
        write();
        const key = IDENTITY_SECRET_KEY[channel], secrets = session.secrets(write);
        if (!ignoreSettings && channel !== 'imessage' && secrets.read(key)?.trim() === value) return true;
        return listBotImConnections().some(row => row.channel === channel && secrets.read(`${secretKeyPrefixFor(row.id)}${key}`) === value);
      },
      addRecord: input => addBotImConnectionRecord(input, { assertWritable: write }),
      updateRecord: async (id, patch, guard) => {
        const updated = await updateBotImConnectionRecord(id, patch, () => { write(); guard?.(); });
        const live = session.instances.get(id);
        if (updated && live) live.record = updated;
        return updated;
      },
      removeRecord: id => removeBotImConnectionRecord(id, rollbackCheck),
      readRecord: id => { delivery(); return readBotImConnection(id); },
      live: id => { delivery(); return session.instances.get(id)?.transport; },
      instantiate(record) {
        const live = instantiateConnection(session, record, write);
        onInstantiated(live);
        return live.transport;
      },
      async release(id) {
        const created = getCreated();
        if (created && session.instances.get(id) === created) {
          const closed = await closeLiveConnection(session, created);
          if (!closed) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
        }
      },
      purgeSecrets(record) {
        const secrets = session.secrets(rollbackCheck), prefix = secretKeyPrefixFor(record.id);
        for (const key of SECRET_KEYS_BY_CHANNEL[record.channel]) { rollbackCheck(); secrets.remove(`${prefix}${key}`); }
      },
      readSecret: key => session.secrets(delivery).read(key),
      secretKeyPrefix: secretKeyPrefixFor,
      listKnownGroups: row => row.channel === 'telegram' && row.botContextId ? listTelegramKnownGroups(row.botContextId) : Promise.resolve([]),
      withBotLock: (_id, run) => run(),
      instantiateMissing: false,
      broadcast: () => broadcastConnections(session, delivery),
      listPayload: () => buildListPayload(session, delivery),
      ...(overrides.settleMs !== undefined ? { settleMs: overrides.settleMs } : {}),
    };
    return createBotImConnectionAdd(portsForAdd);
  }

  function createRemovalDeps(session: OwnerSession, write: Check, delivery: Check): ConnectionRemovalDeps {
    return {
      log: ports.log,
      read: id => { delivery(); return readBotImConnection(id); },
      assertCurrent: write, assertCommittedOwner: delivery,
      assertWritable(channel) { write(); assertHostOwnedChannel(channel); },
      live(id) {
        delivery();
        const current = session.instances.get(id);
        if (!current) return undefined;
        return {
          transport: current.transport,
          async release() {
            if (session.instances.get(id) === current) {
              const closed = await closeLiveConnection(session, current);
              if (!closed) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
            }
          },
        };
      },
      async archiveLanes(routeKeyPrefix) {
        write();
        const result = await session.db.client.tx<{ archivedSessionIds: string[] }>(
          'bots.archiveChannelLanes', { routeKey: null, routeKeyPrefix, now: Date.now() }, undefined, write,
        );
        delivery();
        return result.archivedSessionIds;
      },
      directDeliveryDirectory, clearDirectDeliveries,
      purgeSecrets(record) {
        const store = session.secrets(write), prefix = secretKeyPrefixFor(record.id);
        for (const key of SECRET_KEYS_BY_CHANNEL[record.channel]) { write(); store.remove(`${prefix}${key}`); }
      },
      async removeRecord(id) {
        const removed = await removeBotImConnectionRecord(id, write);
        if (!removed) {
          delivery();
          throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
        }
        return removed;
      },
      broadcastChanged: () => broadcastConnections(session, delivery),
      listPayload: () => buildListPayload(session, delivery),
    };
  }

  async function executeAdd(
    session: OwnerSession, input: BotImConnectionAddInput, options: BotImConnectionAddOptions,
    write: Check, delivery: Check, canRollback: () => boolean, committedHold: number,
  ) {
    let created: LiveConnection | undefined;
    const core = createConnectionAddCore(session, write, delivery, canRollback, live => { created = live; }, () => created);
    const result = await core.add(input, {
      ...options, assertCurrent: write, canRollback,
      assertCommittedOwner() { delivery(); created?.guard.commit(committedHold); },
    });
    created?.guard.commit(committedHold);
    delivery();
    return result;
  }

  function personalChannelDeps(session: OwnerSession | null, ownerContext: {
    stamp: Readonly<HostIpcOwnerStamp>;
    ownerKey: string;
    storageKey: string;
    telegram: TelegramRuntime;
  }, write: Check, delivery: Check, getResources?: () => RegionalResources) {
    const readSecrets = (guard: Check) => session ? session.secrets(guard) : openSecrets(ownerContext.storageKey, guard);
    return { ...createHostPersonalChannelSource(write, delivery, {
      switchReplyTarget: (channel, commit, options) => {
        const resources = (getResources ?? (() => ownerContext.telegram.captureRegionalResources(write)))();
        const switchReplyTarget = createPersonalReplyTarget({
          secrets: readSecrets(write),
          assertWritable(targetChannel) { write(); assertHostOwnedChannel(targetChannel); },
          activeOwnerScopeKey: () => ownerContext.ownerKey,
          isAppSessionBoundaryPending: () => !isValid(write),
          findBotImConnectionByIdentity(targetChannel, value) {
            write();
            const key = IDENTITY_SECRET_KEY[targetChannel], store = readSecrets(write);
            return listBotImConnections().find(row => row.channel === targetChannel && store.read(`${secretKeyPrefixFor(row.id)}${key}`) === value) ?? null;
          },
        }, () => ({ isReady: () => isValid(write), personal: resources.personal }));
        return switchReplyTarget(channel, commit, { ...options, assertCurrent: write, assertCommittedOwner: delivery });
      },
      emitChanged: (state: PersonalChannelState) => {
        if (!isValid(delivery)) return;
        ports.publish({ type: 'plugin_push', channel: 'imPersonalChannel:changed', payload: state, ownerStamp: { ...ownerContext.stamp } });
      },
    }), withBotLocks: <T>(_ids: string[], run: () => Promise<T>) => run() };
  }

  function admitRequest(request: HostIpcHandlerContext) {
    installSubscriptions();
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Native application document required');
    const scope = ports.captureScope(request);
    if (!scope || !request.registerReplyCheck) throwIpcError('PERMISSION_DENIED', 'Native IM document required');
    scope.assertCurrent();
    const { lease, stamp, ownerKey, storageKey, root, db, telegram, assertOwner } = captureOwnerContext();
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
    return { scope, lease, stamp, ownerKey, storageKey, root, db, telegram, hold, requestDelivery, requestWrite };
  }

  function sessionMatching(admitted: ReturnType<typeof admitRequest>): OwnerSession | null {
    if (!activeSession || activeSession.ownerClosed) return null;
    if (activeSession.stamp.dataOwnerId !== admitted.stamp.dataOwnerId
      || activeSession.stamp.ownerGeneration !== admitted.stamp.ownerGeneration
      || activeSession.lease !== admitted.lease || activeSession.telegram !== admitted.telegram
      || activeSession.ownerKey !== admitted.ownerKey) return null;
    return activeSession;
  }

  function invoke(request: HostIpcHandlerContext, channel: PersonalImConnectionChannel): (args: readonly unknown[]) => Promise<unknown> {
    const admitted = admitRequest(request);
    return async (args: readonly unknown[]) => {
      const { scope, lease, stamp, ownerKey, storageKey, telegram, hold, requestDelivery, requestWrite } = admitted;
      const payload = args[0];

      const regionalOp = ports.delegateRegional?.(request, channel) ?? null;
      if (regionalOp) {
        const handoffScoped = isRegionalImHandoffActive(ports.profileDir, stamp);
        await runTransition(async () => {
          if (activeSession) void drainSession(activeSession, true).catch(() => undefined);
          await confirmAllDrained();
          delegatedOwner = { ownerKey, lease, telegram, handoffScoped };
        });
        requestDelivery();
        return regionalOp(args.length <= 1 ? args[0] : args);
      }

      if (channel === 'discordBot:check-session-auth' || channel === 'telegramBot:check-session-auth') {
        requestDelivery();
        const resources = telegram.captureRegionalResources(requestDelivery);
        const imChannel = channel === 'telegramBot:check-session-auth' ? 'telegram' : 'discord';
        const config = imChannel === 'telegram' ? TELEGRAM_ORCHESTRATOR_CONFIG : DISCORD_ORCHESTRATOR_CONFIG;
        const pluginEngineName = overrides.pluginEngineName
          ?? ((providerId: string) => readImRuntimePorts().listPluginEngineViews().find(engine => engine.providerId === providerId)?.name ?? null);
        const result = await checkImSessionAuth(imChannel, config, {
          resolveDefaults: resolveImSessionDefaults, checkAuth: checkImRouteAuth,
          authDeps: resources.authDeps, pluginEngineName, assertCurrent: requestDelivery,
        });
        requestDelivery();
        return result;
      }

      if (channel === 'imPersonalChannel:get') {
        requestDelivery();
        const result = await createPersonalChannelCore(personalChannelDeps(sessionMatching(admitted), {
          stamp, ownerKey, storageKey, telegram,
        }, requestDelivery, requestDelivery)).readState(requirePersonalChannel(payload));
        requestDelivery();
        return result;
      }

      const resolveReadableSession = async (): Promise<OwnerSession | null> => {
        if (isDelegatedToRegional(ownerKey, lease, telegram, stamp)
          || !isValid(() => { requestDelivery(); lease.assertCurrent(); ports.assertWritable(); })) {
          return sessionMatching(admitted);
        }
        const currentHold = ports.holdGeneration();
        const readWriteCheck = () => {
          requestDelivery();
          if (ports.holdGeneration() !== currentHold) unavailable('IM writer changed');
          lease.assertCurrent();
          ports.assertWritable();
        };
        return acquireSession({ deliveryCheck: requestDelivery, writeCheck: readWriteCheck, hold: currentHold, recover: true });
      };

      if (channel === 'botImConnection:list') {
        const session = await resolveReadableSession();
        return buildListPayload(session, session ? () => { requestDelivery(); session.assertOwnerDelivery(); } : requestDelivery);
      }

      if (channel === 'botImConnection:list-discord-channels') {
        requestDelivery();
        const id = requireConnectionId(payload);
        const session = await resolveReadableSession();
        const delivery = session ? () => { requestDelivery(); session.assertOwnerDelivery(); } : requestDelivery;
        delivery();
        const result = discordChannelsViewOf(id, readBotImConnection(id), session?.instances.get(id)?.transport);
        delivery();
        return result;
      }

      if (channel === 'botImConnection:list-groups') {
        requestDelivery();
        const id = requireConnectionId(payload);
        const session = await resolveReadableSession();
        const delivery = session ? () => { requestDelivery(); session.assertOwnerDelivery(); } : requestDelivery;
        delivery();
        const record = readBotImConnection(id);
        if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
        if (session) {
          const core = createConnectionAddCore(session, delivery, delivery, () => false, () => undefined, () => undefined);
          const result = await core.listGroups(id, delivery);
          delivery();
          return result;
        }
        const groups = record.channel === 'telegram' && record.botContextId ? await listTelegramKnownGroups(record.botContextId) : [];
        delivery();
        return {
          connectionId: id,
          groups: groups.map(group => ({ chatId: group.chatId, chatName: group.chatName, activation: record.groupActivation?.[group.chatId] || 'mention' })),
        };
      }

      if (channel === 'botImConnection:feishu-registration-cancel') {
        requestWrite();
        const current = sessionMatching(admitted);
        const result = cancelFeishuRegistration(payload, { owner: ownerKey, lease: current?.leaseToken ?? {} });
        requestDelivery();
        return result;
      }

      requestWrite();
      const needsLiveRecovery = channel !== 'imPersonalChannel:set-project' && channel !== 'imPersonalChannel:set-companion';
      const session = await acquireSession({ deliveryCheck: requestDelivery, writeCheck: requestWrite, hold, recover: needsLiveRecovery });
      const delivery = () => { requestDelivery(); session.assertOwnerDelivery(); };
      const write = () => { requestWrite(); session.assertSessionWrite(hold); };
      const rollbackGuard = () => isValid(() => {
        session.assertOwnerDelivery();
        if (session.writesRetired) unavailable('Personal IM writer retired');
        session.lease.assertCurrent();
        ports.assertWritable();
      });

      const companion = channel === 'imPersonalChannel:set-companion' ? (payload as { companionBotId?: unknown } | null)?.companionBotId : null;
      const locked = (run: () => Promise<unknown>) => channel === 'botImConnection:update-imessage-config'
        ? withConnectionBotLock(requireConnectionId(payload), run) : withBotProfileLocks(typeof companion === 'string' ? [companion] : [], run);
      return locked(() => enqueue(session, async () => {
        write();
        let cachedResources: RegionalResources | undefined;
        const getResources = () => cachedResources ??= session.telegram.captureRegionalResources(write);

        if (channel === 'imPersonalChannel:set-project') {
          const target = requirePersonalChannel(payload);
          assertHostOwnedChannel(target);
          const result = await createPersonalChannelCore(personalChannelDeps(session, {
            stamp: session.stamp, ownerKey: session.ownerKey, storageKey: session.storageKey, telegram: session.telegram,
          }, write, delivery)).setProject(target, (payload as { projectDir?: unknown } | null)?.projectDir ?? null);
          delivery();
          return result;
        }

        if (channel === 'imPersonalChannel:set-companion') {
          const target = requirePersonalChannel(payload);
          if (target === 'wechat') throwIpcError('INVALID_PARAMS', 'wechat uses wechatBot:set-companion');
          assertHostOwnedChannel(target);
          const result = await createPersonalChannelCore(personalChannelDeps(session, {
            stamp: session.stamp, ownerKey: session.ownerKey, storageKey: session.storageKey, telegram: session.telegram,
          }, write, delivery, getResources)).setCompanion(target, (payload as { companionBotId?: unknown } | null)?.companionBotId ?? null);
          delivery();
          return result;
        }

        if (channel === 'botImConnection:add') {
          if ((payload as { channel?: unknown } | null)?.channel === 'plugin') unsupported('IM_PLUGIN_BINDING_UNAVAILABLE');
          const input = parseBotImConnectionAddInput(payload);
          assertHostOwnedChannel(input.channel);
          return executeAdd(session, input, {}, write, delivery, rollbackGuard, hold);
        }

        if (channel === 'botImConnection:remove') {
          const result = await removeConnection(createRemovalDeps(session, write, delivery), requireConnectionId(payload));
          delivery();
          return result;
        }

        if (channel === 'botImConnection:set-discord-channel-access') {
          const p = (payload ?? {}) as { id?: unknown; access?: unknown };
          const id = requireConnectionId(p), original = readBotImConnection(id);
          if (original?.channel !== 'discord') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
          const live = session.instances.get(id);
          if (live?.transport.kind !== 'discord') unavailable('Discord connection unavailable');
          const snapshot = structuredClone(discordChannelsViewOf(id, original, live.transport));
          const beforeCommit = () => {
            write();
            if (live.retired || session.instances.get(id) !== live || !isDeepStrictEqual(readBotImConnection(id), original)) {
              unavailable('Discord connection changed');
            }
          };
          beforeCommit();
          const row = await setBotImConnectionDiscordChannelAccess(id, p.access, beforeCommit);
          delivery();
          if (!row) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
          if (session.instances.get(id) === live) live.record = row;
          const receipt: BotImDiscordChannelsPayload = { ...snapshot, access: row.discordChannelAccess ?? { channels: [] } };
          broadcastConnections(session, delivery);
          delivery();
          return receipt;
        }

        if (channel === 'botImConnection:set-group-activation') {
          const input = readGroupActivationInput(payload);
          const original = readBotImConnection(input.id);
          if (!original) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
          const live = session.instances.get(input.id);
          if (!live || live.transport.kind !== original.channel) unavailable('IM_CONNECTION_NOT_LIVE');
          const transport = live.transport;
          const row = await commitGroupActivation(input, transport, () => {
            write();
            if (live.retired || session.instances.get(input.id) !== live || live.transport !== transport
              || !isDeepStrictEqual(readBotImConnection(input.id), original)) unavailable('IM_CONNECTION_CHANGED');
          });
          delivery();
          if (session.instances.get(input.id) === live) live.record = row;
          broadcastConnections(session, delivery);
          const core = createConnectionAddCore(session, delivery, delivery, () => false, () => undefined, () => undefined);
          const result = await core.listGroups(input.id, delivery);
          delivery();
          return result;
        }

        if (channel === 'botImConnection:update-imessage-config') {
          const core = createConnectionAddCore(session, write, delivery, rollbackGuard, () => undefined, () => undefined);
          const result = await core.updateIMessageConfig(
            requireConnectionId(payload), (payload as { config?: unknown } | null)?.config, write, delivery,
          );
          delivery();
          return result;
        }

        if (channel === 'botImConnection:adopt') {
          const resources = getResources(), secrets = session.secrets(write);
          const adoption = createPersonalAdoption({
            secrets, keys: SECRET_KEYS_BY_CHANNEL,
            assertWritable(targetChannel) { write(); assertHostOwnedChannel(targetChannel); },
            activeOwnerScopeKey: () => session.ownerKey,
            isAppSessionBoundaryPending: () => !isValid(write),
            findBotImConnectionByIdentity(targetChannel, value) {
              write();
              const key = IDENTITY_SECRET_KEY[targetChannel];
              return listBotImConnections().find(row => row.channel === targetChannel && secrets.read(`${secretKeyPrefixFor(row.id)}${key}`) === value) ?? null;
            },
            async assertBotImConnectionAddable(input, options) {
              write();
              assertHostOwnedChannel(input.channel);
              const status = await session.db.readBotStatus(input.botId);
              write();
              if (status === null) throwIpcError('NOT_FOUND', 'BOT_NOT_FOUND');
              if (status !== 'active') throwIpcError('PRECONDITION_FAILED', `BOT_INACTIVE: ${status}`);
              const key = IDENTITY_SECRET_KEY[input.channel], value = identityValueOf(input);
              if (!options.adoptingSettingsBot && input.channel !== 'imessage' && secrets.read(key)?.trim() === value) {
                throwIpcError('PRECONDITION_FAILED', 'TOKEN_IN_USE');
              }
              if (listBotImConnections().some(row => row.channel === input.channel && secrets.read(`${secretKeyPrefixFor(row.id)}${key}`) === value)) {
                throwIpcError('PRECONDITION_FAILED', 'TOKEN_IN_USE');
              }
            },
            addBotImConnection: (input, options) => executeAdd(session, input, options, write, delivery, rollbackGuard, hold),
            removeBotImConnection: id => removeConnection(createRemovalDeps(session, write, delivery), id),
            clearPersonalChannelChoice: targetChannel => { write(); return clearPersonalChannelChoice(targetChannel, session.root); },
          });
          const input = adoption.readAdoptInput(payload);
          assertHostOwnedChannel(input.channel);
          const adoptionDeps: BotImPersonalAdoptionDeps = {
            isReady: () => isValid(write), personal: resources.personal,
            telegramGroupActivation: () => readTelegramBehavior().groupActivation,
            onPersonalChannelCleared: async clearedChannel => {
              if (!isValid(delivery)) return;
              await createPersonalChannelCore(personalChannelDeps(session, {
                stamp: session.stamp, ownerKey: session.ownerKey, storageKey: session.storageKey, telegram: session.telegram,
              }, delivery, delivery)).broadcastState(clearedChannel);
            },
          };
          adoption.configureBotImPersonalAdoption(adoptionDeps);
          const result = await adoption.adoptPersonalBot(input, write, delivery);
          delivery();
          return result;
        }

        const backgroundWrite = () => { scope.document.assertCurrent(); session.assertSessionWrite(hold); };
        const backgroundDelivery = () => { session.assertOwnerDelivery(); };
        const backgroundRollback = () => isValid(() => {
          session.assertOwnerDelivery();
          if (session.writesRetired) unavailable('Personal IM writer retired');
          session.lease.assertCurrent();
          ports.assertWritable();
        });
        const postForm = overrides.postForm ?? defaultPostForm(backgroundWrite, AbortSignal.any([scope.document.signal, session.transportLife.signal]));
        const registrationDeps: FeishuRegistrationDeps = {
          log: ports.log, readBotStatus: session.db.readBotStatus, activeOwnerKey: () => session.ownerKey,
          isOwnerBoundaryPending: () => !isValid(backgroundWrite), isCommittedOwner: () => isValid(backgroundDelivery),
          request: service => { backgroundWrite(); return requestFeishuAppRegistration(postForm, service); },
          poll: (brand, code, interval) => { backgroundWrite(); return pollFeishuAppRegistration(postForm, brand, code, interval); },
          addConnection: (input, options) => enqueue(session, () => executeAdd(
            session, input, options, backgroundWrite, backgroundDelivery, backgroundRollback, hold,
          )),
          removeConnection: id => enqueue(session, () => removeConnection(
            createRemovalDeps(session, () => { if (!backgroundRollback()) unavailable('IM writer changed'); }, backgroundDelivery), id,
          )),
          onStatus(status: BotImFeishuRegistrationStatus) {
            publishEvent(session, 'botImConnection:feishu-registration-status', status, status.status === 'success' ? backgroundDelivery : backgroundWrite);
          },
        };
        const result = await beginFeishuRegistration(registrationDeps, payload, session.leaseToken);
        delivery();
        return result;
      }));
    };
  }

  return {
    invoke,
    live: (id: string): BotImTransportInstance | undefined => activeSession?.instances.get(id)?.transport,
    async retire(): Promise<void> {
      if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
      delegatedOwner = null;
      if (activeSession) void drainSession(activeSession, true).catch(() => undefined);
      await confirmAllDrained();
    },
    async dispose(): Promise<void> {
      if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
      runtimeClosed = true;
      delegatedOwner = null;
      offOwner?.(); offHold?.(); offOwnerStop?.();
      offOwner = undefined; offHold = undefined; offOwnerStop = undefined; subscribed = false;
      if (activeSession) void drainSession(activeSession, true).catch(() => undefined);
      while (drainingSessions.size > 0) await Promise.allSettled([...drainingSessions]);
      for (const live of [...unconfirmedCloses]) await closeLiveConnection(live.session, live);
      if (unconfirmedCloses.size === 0) {
        offRegionalHandoff?.();
        offRegionalHandoff = undefined;
      }
    },
  };
}
