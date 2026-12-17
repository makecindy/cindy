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
import { createImTeammateTransportBridge } from './imTeammateTransportBridge.js';

export const PERSONAL_IM_CONNECTION_CHANNELS = [
  'botImConnection:add', 'botImConnection:adopt', 'botImConnection:feishu-registration-begin',
  'botImConnection:feishu-registration-cancel', 'botImConnection:list', 'botImConnection:list-discord-channels',
  'botImConnection:list-groups', 'botImConnection:remove', 'botImConnection:set-discord-channel-access',
  'botImConnection:update-imessage-config', 'discordBot:check-session-auth', 'imPersonalChannel:get',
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
  readonly subscribeHold?: (listener: () => void) => () => void;
  readonly subscribeOwnerStop?: (listener: () => void) => () => void;
  readonly log: { info(message: string): void; warn(message: string): void; error(message: string): void };
}

export interface PersonalImConnectionsOverrides {
  readonly createTransport?: (record: BotImConnectionRecord, check: Check) => BotImTransportInstance;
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
  record: BotImConnectionRecord;
  transport: BotImTransportInstance;
  offStatus: () => void;
  guard: InstanceGuard;
}

interface OwnerSession {
  readonly stamp: Readonly<HostIpcOwnerStamp>;
  readonly ownerKey: string;
  readonly storageKey: string;
  readonly root: string;
  readonly lease: LeaseWithDelivery;
  readonly db: ReturnType<typeof captureImOwnerDatabase>;
  readonly telegram: TelegramRuntime;
  readonly leaseToken: object;
  readonly transportLife: AbortController;
  readonly instances: Map<string, LiveConnection>;
  readonly unconfirmedCloses: Set<LiveConnection>;
  writesRetired: boolean;
  ownerClosed: boolean;
  queue: Promise<unknown>;
  draining?: Promise<void>;
  assertOwnerDelivery(): void;
  assertSessionWrite(expectedHold: number): void;
  createBridge(resources: RegionalResources): ReturnType<typeof createImTeammateTransportBridge>;
  secrets(guard: Check): ReturnType<typeof createOwnerScopedImSecretStore>['secrets'];
}

const REGIONAL_CHANNELS = new Set<string>(['wecom', 'dingtalk', 'wechat']);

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
  const drainingSessions = new Set<Promise<void>>();
  let subscribed = false;
  let offOwner: (() => void) | undefined;
  let offHold: (() => void) | undefined;
  let offOwnerStop: (() => void) | undefined;

  async function releaseLiveConnection(session: OwnerSession, live: LiveConnection): Promise<void> {
    live.offStatus();
    try {
      await live.transport.im.dispose();
      session.unconfirmedCloses.delete(live);
    } catch (error) {
      session.unconfirmedCloses.add(live);
      ports.log.warn(`bot im connection ${live.record.id}: dispose failed: ${String(error)}`);
    }
    try { live.transport.orchestrator.unregister(); }
    catch (error) { ports.log.warn(`bot im connection ${live.record.id}: unregister failed: ${String(error)}`); }
    if (session.instances.get(live.record.id) === live) session.instances.delete(live.record.id);
  }

  function drainSession(session: OwnerSession, closeOwner: boolean): Promise<void> {
    session.writesRetired = true;
    if (closeOwner) session.ownerClosed = true;
    session.transportLife.abort();
    cancelFeishuConnectionRegistration(undefined, { owner: session.ownerKey, lease: session.leaseToken });
    if (session.draining) return session.draining;
    const draining = (async () => {
      await session.queue.catch(() => undefined);
      for (const live of new Set([...session.instances.values(), ...session.unconfirmedCloses])) {
        await releaseLiveConnection(session, live);
      }
      await session.queue.catch(() => undefined);
      if (activeSession === session) activeSession = null;
    })().finally(() => { drainingSessions.delete(draining); });
    drainingSessions.add(draining);
    session.draining = draining;
    return draining;
  }

  function installSubscriptions(): void {
    if (subscribed) return;
    subscribed = true;
    offOwner = onAppSessionInvalidated(() => { if (activeSession) void drainSession(activeSession, true).catch(() => undefined); });
    if (typeof ports.subscribeHold === 'function') {
      offHold = ports.subscribeHold(() => { if (activeSession) void drainSession(activeSession, false).catch(() => undefined); });
    }
    if (typeof ports.subscribeOwnerStop === 'function') {
      offOwnerStop = ports.subscribeOwnerStop(() => { if (activeSession) void drainSession(activeSession, true).catch(() => undefined); });
    }
  }

  function createSession(): OwnerSession {
    const lease = ports.admission(), stamp = ports.readOwnerStamp(), telegram = ports.telegram();
    if (!lease || !stamp?.dataOwnerId || !telegram || ports.isOwnerBoundaryPending()) unavailable('Personal IM runtime is unavailable');
    if (lease.profile !== realpathSync.native(ports.profileDir)) unavailable('Host profile admission mismatch');
    const db = captureImOwnerDatabase();
    const frozenStamp = Object.freeze({ dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration });
    const ownerKey = activeOwnerScopeKey(), storageKey = dataOwnerStorageKey(stamp.dataOwnerId), root = ownerScopedUserDataPath();
    const leaseToken = {}, transportLife = new AbortController();
    const instances = new Map<string, LiveConnection>(), unconfirmedCloses = new Set<LiveConnection>();
    const session: OwnerSession = {
      stamp: frozenStamp, ownerKey, storageKey, root, lease, db, telegram, leaseToken, transportLife, instances, unconfirmedCloses,
      writesRetired: false, ownerClosed: false, queue: Promise.resolve(),
      assertOwnerDelivery() {
        const current = ports.readOwnerStamp();
        if (session.ownerClosed || ports.isOwnerBoundaryPending() || !current?.dataOwnerId
          || current.dataOwnerId !== frozenStamp.dataOwnerId || current.ownerGeneration !== frozenStamp.ownerGeneration
          || ports.admission() !== lease || ports.telegram() !== telegram || activeOwnerScopeKey() !== ownerKey
          || ownerScopedUserDataPath() !== root) unavailable('Personal IM owner changed');
        db.assertOwner();
        assertDelivery(lease);
      },
      assertSessionWrite(expectedHold: number) {
        session.assertOwnerDelivery();
        if (session.writesRetired || transportLife.signal.aborted) unavailable('Personal IM writer retired');
        if (ports.holdGeneration() !== expectedHold) unavailable('IM writer changed');
        lease.assertCurrent();
        ports.assertWritable();
      },
      secrets(guard: Check) {
        const codec = ports.credentials(guard);
        if (!codec) unavailable('Owner credentials unavailable');
        return createOwnerScopedImSecretStore({
          userDataDir: () => ports.profileDir, ownerStorageKey: () => { guard(); return storageKey; },
          isAvailable: () => { guard(); return true; }, readOnlyRecovery: true,
          encrypt: value => { guard(); return codec.encrypt(value); },
          decrypt: value => { guard(); return codec.decrypt(value); },
        }).secrets;
      },
      createBridge(resources: RegionalResources) {
        const codec = ports.credentials(() => session.assertOwnerDelivery());
        if (!codec) unavailable('Owner credentials unavailable');
        return createImTeammateTransportBridge({
          profileDir: ports.profileDir, lease, profileHoldGeneration: ports.holdGeneration, signal: transportLife.signal,
          credentials: codec, media: resources.media, files: resources.files,
          reportDeliveryFailure: resources.reportDeliveryFailure, personalFeishuIm: () => null,
          wechat: () => unsupported('WeChat companion binding is managed by regional IM'),
        });
      },
    };
    session.assertOwnerDelivery();
    return session;
  }

  function ensureSession(): OwnerSession {
    installSubscriptions();
    const stamp = ports.readOwnerStamp(), lease = ports.admission(), telegram = ports.telegram();
    if (activeSession && !activeSession.ownerClosed && !activeSession.writesRetired
      && activeSession.stamp.dataOwnerId === stamp?.dataOwnerId && activeSession.stamp.ownerGeneration === stamp?.ownerGeneration
      && activeSession.lease === lease && activeSession.telegram === telegram && activeSession.ownerKey === activeOwnerScopeKey()) {
      try { activeSession.assertOwnerDelivery(); return activeSession; }
      catch { void drainSession(activeSession, true).catch(() => undefined); }
    } else if (activeSession) {
      const sameOwner = activeSession.stamp.dataOwnerId === stamp?.dataOwnerId
        && activeSession.stamp.ownerGeneration === stamp?.ownerGeneration && activeSession.lease === lease;
      void drainSession(activeSession, !sameOwner).catch(() => undefined);
    }
    activeSession = createSession();
    return activeSession;
  }

  function enqueue<T>(session: OwnerSession, run: () => Promise<T>): Promise<T> {
    const next = session.queue.then(run);
    session.queue = next.catch(() => undefined);
    return next;
  }

  function publishEvent(session: OwnerSession, channel: (typeof PERSONAL_IM_PUSH_CHANNELS)[number], payload: unknown, guard: Check): void {
    if (!isValid(guard)) return;
    ports.publish({ type: 'plugin_push', channel, payload, ownerStamp: { ...session.stamp } });
  }

  function buildListPayload(session: OwnerSession, deliveryCheck: Check): BotImConnectionListPayload {
    deliveryCheck();
    const reply = personalFeishuReply();
    return {
      connections: listBotImConnections().map(record => connectionViewOf(record, session.instances.get(record.id)?.transport)),
      ...(reply ? { personalFeishuReply: reply } : {}),
    };
  }

  function broadcastConnections(session: OwnerSession, deliveryCheck: Check): void {
    if (!isValid(deliveryCheck)) return;
    publishEvent(session, BOT_IM_CONNECTION_CHANGED_EVENT, buildListPayload(session, deliveryCheck), deliveryCheck);
  }

  function instantiateConnection(session: OwnerSession, record: BotImConnectionRecord, preCommitWrite: Check, resources: RegionalResources): LiveConnection {
    preCommitWrite();
    let committed = false, committedHold = -1, liveRef: LiveConnection | undefined;
    const guard: InstanceGuard = {
      check() {
        if (committed) {
          session.assertSessionWrite(committedHold);
          if (!liveRef || session.instances.get(record.id) !== liveRef) unavailable('IM_RETIRED');
          return;
        }
        preCommitWrite();
        if (liveRef && session.instances.get(record.id) !== liveRef) unavailable('IM_RETIRED');
      },
      bind(live) { liveRef = live; },
      commit(hold) { committedHold = hold; committed = true; },
      isCommitted: () => committed,
    };
    const transport = overrides.createTransport
      ? overrides.createTransport(record, guard.check)
      : session.createBridge(resources).create(record, guard.check);
    const offStatus = transport.im.onStatusChange(status => {
      const current = liveRef;
      if (!guard.isCommitted() || !current || session.writesRetired || session.ownerClosed || session.instances.get(record.id) !== current) return;
      if (!isValid(guard.check)) return;
      const routingIdentity = routingIdentityOf(transport, status);
      if (routingIdentity && current.record.botContextId !== routingIdentity) {
        void enqueue(session, async () => {
          if (session.writesRetired || session.ownerClosed || session.instances.get(record.id) !== current) return;
          guard.check();
          const next = await updateBotImConnectionRecord(record.id, { botContextId: routingIdentity }, () => {
            guard.check();
            if (session.instances.get(record.id) !== current) unavailable('IM_RETIRED');
          });
          if (next && session.instances.get(record.id) === current) current.record = next;
        }).catch(error => {
          ports.log.warn(`bot im connection ${record.id}: persist botContextId failed: ${String(error)}`);
        });
      }
      broadcastConnections(session, () => {
        session.assertOwnerDelivery();
        if (session.instances.get(record.id) !== current) unavailable('IM_RETIRED');
      });
    });
    const live: LiveConnection = { record, transport, offStatus, guard };
    guard.bind(live);
    session.instances.set(record.id, live);
    return live;
  }

  function createConnectionAddCore(
    session: OwnerSession, write: Check, delivery: Check, canRollback: () => boolean,
    getResources: () => RegionalResources, onInstantiated: (live: LiveConnection) => void, getCreated: () => LiveConnection | undefined,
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
        const live = instantiateConnection(session, record, write, getResources());
        onInstantiated(live);
        return live.transport;
      },
      async release(id) {
        const created = getCreated();
        if (created && session.instances.get(id) === created) await releaseLiveConnection(session, created);
      },
      purgeSecrets(record) {
        const secrets = session.secrets(rollbackCheck), prefix = secretKeyPrefixFor(record.id);
        for (const key of SECRET_KEYS_BY_CHANNEL[record.channel]) { rollbackCheck(); secrets.remove(`${prefix}${key}`); }
      },
      readSecret: key => session.secrets(delivery).read(key),
      secretKeyPrefix: secretKeyPrefixFor,
      listKnownGroups: row => row.channel === 'telegram' && row.botContextId ? listTelegramKnownGroups(row.botContextId) : Promise.resolve([]),
      withBotLock: (id, run) => withBotProfileLocks([id], run),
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
            delivery();
            if (session.instances.get(id) === current) await releaseLiveConnection(session, current);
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
        delivery();
        if (!removed) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
        return removed;
      },
      broadcastChanged: () => broadcastConnections(session, delivery),
      listPayload: () => buildListPayload(session, delivery),
    };
  }

  async function executeAdd(
    session: OwnerSession, input: BotImConnectionAddInput, options: BotImConnectionAddOptions,
    write: Check, delivery: Check, canRollback: () => boolean, getResources: () => RegionalResources, committedHold: number,
  ) {
    let created: LiveConnection | undefined;
    const core = createConnectionAddCore(session, write, delivery, canRollback, getResources, live => { created = live; }, () => created);
    const result = await core.add(input, {
      ...options, assertCurrent: write, canRollback,
      assertCommittedOwner() { delivery(); created?.guard.commit(committedHold); },
    });
    created?.guard.commit(committedHold);
    delivery();
    return result;
  }

  function personalChannelDeps(session: OwnerSession, write: Check, delivery: Check, getResources?: () => RegionalResources) {
    return createHostPersonalChannelSource(write, delivery, {
      switchReplyTarget: (channel, commit, options) => {
        const resources = (getResources ?? (() => session.telegram.captureRegionalResources(write)))();
        const switchReplyTarget = createPersonalReplyTarget({
          secrets: session.secrets(write),
          assertWritable(targetChannel) { write(); assertHostOwnedChannel(targetChannel); },
          activeOwnerScopeKey: () => session.ownerKey,
          isAppSessionBoundaryPending: () => !isValid(write),
          findBotImConnectionByIdentity(targetChannel, value) {
            write();
            const key = IDENTITY_SECRET_KEY[targetChannel], store = session.secrets(write);
            return listBotImConnections().find(row => row.channel === targetChannel && store.read(`${secretKeyPrefixFor(row.id)}${key}`) === value) ?? null;
          },
        }, () => ({ isReady: () => isValid(write), personal: resources.personal }));
        return switchReplyTarget(channel, commit, { ...options, assertCurrent: write, assertCommittedOwner: delivery });
      },
      emitChanged: (state: PersonalChannelState) => publishEvent(session, 'imPersonalChannel:changed', state, delivery),
    });
  }

  function admitRequest(request: HostIpcHandlerContext) {
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Native application document required');
    const scope = ports.captureScope(request);
    if (!scope || !request.registerReplyCheck) throwIpcError('PERMISSION_DENIED', 'Native IM document required');
    scope.assertCurrent();
    const session = ensureSession(), hold = ports.holdGeneration();
    const delivery = () => { scope.assertCurrent(); session.assertOwnerDelivery(); };
    const write = () => { scope.assertBeforeCommit(); session.assertSessionWrite(hold); };
    const rollbackGuard = () => isValid(() => {
      session.assertOwnerDelivery();
      if (session.writesRetired) unavailable('Personal IM writer retired');
      session.lease.assertCurrent();
      ports.assertWritable();
    });
    delivery();
    request.registerReplyCheck(() => isValid(delivery));
    return { scope, session, hold, delivery, write, rollbackGuard };
  }

  function invoke(request: HostIpcHandlerContext, channel: PersonalImConnectionChannel): (args: readonly unknown[]) => Promise<unknown> {
    const admitted = admitRequest(request);
    return async (args: readonly unknown[]) => {
      const { scope, session, hold, delivery, write, rollbackGuard } = admitted;
      const payload = args[0];

      if (channel === 'discordBot:check-session-auth' || channel === 'telegramBot:check-session-auth') {
        delivery();
        const resources = session.telegram.captureRegionalResources(delivery);
        const imChannel = channel === 'telegramBot:check-session-auth' ? 'telegram' : 'discord';
        const config = imChannel === 'telegram' ? TELEGRAM_ORCHESTRATOR_CONFIG : DISCORD_ORCHESTRATOR_CONFIG;
        const pluginEngineName = overrides.pluginEngineName
          ?? ((providerId: string) => readImRuntimePorts().listPluginEngineViews().find(engine => engine.providerId === providerId)?.name ?? null);
        const result = await checkImSessionAuth(imChannel, config, {
          resolveDefaults: resolveImSessionDefaults, checkAuth: checkImRouteAuth,
          authDeps: resources.authDeps, pluginEngineName, assertCurrent: delivery,
        });
        delivery();
        return result;
      }

      if (channel === 'imPersonalChannel:get') {
        delivery();
        const result = await createPersonalChannelCore(personalChannelDeps(session, delivery, delivery)).readState(requirePersonalChannel(payload));
        delivery();
        return result;
      }

      if (channel === 'botImConnection:list') return buildListPayload(session, delivery);

      if (channel === 'botImConnection:list-discord-channels') {
        delivery();
        const id = requireConnectionId(payload);
        const result = discordChannelsViewOf(id, readBotImConnection(id), session.instances.get(id)?.transport);
        delivery();
        return result;
      }

      if (channel === 'botImConnection:list-groups') {
        delivery();
        const core = createConnectionAddCore(session, delivery, delivery, rollbackGuard,
          () => session.telegram.captureRegionalResources(delivery), () => undefined, () => undefined);
        const result = await core.listGroups(requireConnectionId(payload), delivery);
        delivery();
        return result;
      }

      if (channel === 'botImConnection:feishu-registration-cancel') {
        write();
        const result = cancelFeishuRegistration(payload, { owner: session.ownerKey, lease: session.leaseToken });
        delivery();
        return result;
      }

      return enqueue(session, async () => {
        write();
        let cachedResources: RegionalResources | undefined;
        const getResources = () => cachedResources ??= session.telegram.captureRegionalResources(write);

        if (channel === 'imPersonalChannel:set-project') {
          const target = requirePersonalChannel(payload);
          assertHostOwnedChannel(target);
          const result = await createPersonalChannelCore(personalChannelDeps(session, write, delivery))
            .setProject(target, (payload as { projectDir?: unknown } | null)?.projectDir ?? null);
          delivery();
          return result;
        }

        if (channel === 'imPersonalChannel:set-companion') {
          const target = requirePersonalChannel(payload);
          if (target === 'wechat') throwIpcError('INVALID_PARAMS', 'wechat uses wechatBot:set-companion');
          assertHostOwnedChannel(target);
          const result = await createPersonalChannelCore(personalChannelDeps(session, write, delivery, getResources))
            .setCompanion(target, (payload as { companionBotId?: unknown } | null)?.companionBotId ?? null);
          delivery();
          return result;
        }

        if (channel === 'botImConnection:add') {
          if ((payload as { channel?: unknown } | null)?.channel === 'plugin') unsupported('IM_PLUGIN_BINDING_UNAVAILABLE');
          const input = parseBotImConnectionAddInput(payload);
          assertHostOwnedChannel(input.channel);
          return executeAdd(session, input, {}, write, delivery, rollbackGuard, getResources, hold);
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
            if (session.instances.get(id) !== live || !isDeepStrictEqual(readBotImConnection(id), original)) {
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

        if (channel === 'botImConnection:update-imessage-config') {
          const core = createConnectionAddCore(session, write, delivery, rollbackGuard, getResources, () => undefined, () => undefined);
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
            addBotImConnection: (input, options) => executeAdd(session, input, options, write, delivery, rollbackGuard, () => resources, hold),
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
              await createPersonalChannelCore(personalChannelDeps(session, delivery, delivery)).broadcastState(clearedChannel);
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
        let backgroundCachedResources: RegionalResources | undefined;
        const getBackgroundResources = () => backgroundCachedResources ??= session.telegram.captureRegionalResources(backgroundWrite);
        const postForm = overrides.postForm ?? defaultPostForm(backgroundWrite, AbortSignal.any([scope.document.signal, session.transportLife.signal]));
        const registrationDeps: FeishuRegistrationDeps = {
          log: ports.log, readBotStatus: session.db.readBotStatus, activeOwnerKey: () => session.ownerKey,
          isOwnerBoundaryPending: () => !isValid(backgroundWrite), isCommittedOwner: () => isValid(backgroundDelivery),
          request: service => { backgroundWrite(); return requestFeishuAppRegistration(postForm, service); },
          poll: (brand, code, interval) => { backgroundWrite(); return pollFeishuAppRegistration(postForm, brand, code, interval); },
          addConnection: (input, options) => enqueue(session, () => executeAdd(
            session, input, options, backgroundWrite, backgroundDelivery, backgroundRollback, getBackgroundResources, hold,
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
      });
    };
  }

  return {
    invoke,
    live: (id: string): BotImTransportInstance | undefined => activeSession?.instances.get(id)?.transport,
    async retire(): Promise<void> {
      const pending = [...drainingSessions, ...(activeSession ? [drainSession(activeSession, true)] : [])];
      await Promise.allSettled(pending);
    },
    async dispose(): Promise<void> {
      offOwner?.(); offHold?.(); offOwnerStop?.();
      offOwner = undefined; offHold = undefined; offOwnerStop = undefined; subscribed = false;
      const pending = [...drainingSessions, ...(activeSession ? [drainSession(activeSession, true)] : [])];
      await Promise.allSettled(pending);
    },
  };
}
