import { createRegionalTeammateDrain, finishRegionalSessions } from '../regionalTeammateDrainCore.js';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createBotImConnectionAdd } from './botImConnectionAddCore';
import { BLUEBUBBLES_SECRET_KEYS } from '@cindy/im';

import type { TeammateGroupBinding, TeammateGroupRequest } from '@cindy/mcps';
import type { FeishuIM } from '@cindy/im';
import { runOutsideDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { runOutsideTaskActionContext } from '../../maker-ipc/taskActionAuthorization.js';
import { withBotProfileLocks } from '../../maker-ipc/botProfileLock';
import { throwIpcError } from '../../utils/ipcValidate';
import { extractSafeTransportErrorCode } from '../../utils/errorChain.js';
import { workdirDiagnosticErrorCode } from '../../workdirDiagnostics.js';
import {
  type BotImChannel,
  type BotImConnectionAddInput,
  type BotImConnectionAddResult,
  type BotImConnectionGroupsPayload,
  type BotImDiscordChannelsPayload,
  type BotImConnectionListPayload,
  type BotImConnectionRecord,
  type BotImConnectionRemoveResult,
  type BotImConnectionView,
  type FeishuReplySettingInput,
} from '../../../shared/botImConnection';
import {
  addBotImConnectionRecord,
  claimIMessageGroup,
  authorizedIMessageRoute,
  removeDelegatedIMessageGroups,
  listBotImConnections,
  listBotImConnectionsForBot,
  personalFeishuReply,
  readBotImConnection,
  removeBotImConnectionRecord,
  secretKeyPrefixFor,
  setBotImConnectionDiscordChannelAccess,
  setBotImConnectionFeishuReplySetting,
  setBotImConnectionGroupActivation,
  updateBotImConnectionRecord,
} from './botImConnectionStore';
import {
  connectionViewOf,
  removeConnection,
  routingIdentityOf,
  type BotImTransportInstance,
  type ConnectionRemovalDeps,
} from './botImConnectionCore';
import type { ImOrchestrator } from './orchestrator';
import { readPersonalChannelChoice } from './personalChannelStore';
import type { WechatChannelSettingsState } from '../wechat/channelSettings';

export type { BotImTransportInstance };

export interface BotImSettingsIdentity {
  telegramToken: string | null;
  feishuAppId: string | null;
  wecomBotId: string | null;
  dingtalkAppKey: string | null;
  discordToken: string | null;
}

export interface BotImConnectionRuntimeDeps {
  removeWechatCompanionBinding(update: () => void, isCurrent: () => boolean): Promise<void>;
  create(record: BotImConnectionRecord): BotImTransportInstance;
  settingsIdentity(): BotImSettingsIdentity;
  listKnownGroups(record: BotImConnectionRecord): Promise<Array<{ chatId: string; chatName: string | null }>>;
  personalFeishuIm?: () => FeishuIM | null;
}

export interface TeammateTransportPorts extends Omit<BotImConnectionRuntimeDeps, 'create'> {
  create(record: BotImConnectionRecord, check: () => void): BotImTransportInstance;
}

const TELEGRAM_SECRET_KEYS = [
  'telegram-bot-token',
  'telegram-owner-user-id',
  'telegram-bot-runtime-active',
  'telegram-updates-offset',
  'telegram-bot-offline',
] as const;
const FEISHU_SECRET_KEYS = [
  'feishu_bot_app_id',
  'feishu_bot_app_secret',
  'feishu_bot_service',
  'feishu_bot_owner_open_id',
  'feishu_bot_lifecycle_announcement',
  'feishu_bot_topic_roots',
] as const;
const WECOM_SECRET_KEYS = ['wecom-bot-id', 'wecom-bot-secret', 'wecom-owner-user-id'] as const;
const DINGTALK_SECRET_KEYS = [
  'dingtalk-bot-app-key',
  'dingtalk-bot-app-secret',
  'dingtalk-bot-owner-user-id',
] as const;
const DISCORD_SECRET_KEYS = [
  'discord-bot-token',
  'discord-owner-user-id',
  'discord-bot-runtime-active',
  'discord-bot-lifecycle-announcement',
] as const;
export const SECRET_KEYS_BY_CHANNEL: Record<BotImChannel, readonly string[]> = {
  imessage: BLUEBUBBLES_SECRET_KEYS,
  telegram: TELEGRAM_SECRET_KEYS,
  feishu: FEISHU_SECRET_KEYS,
  wecom: WECOM_SECRET_KEYS,
  dingtalk: DINGTALK_SECRET_KEYS,
  discord: DISCORD_SECRET_KEYS,
};

export const IDENTITY_SECRET_KEY: Record<BotImChannel, string> = {
  imessage: 'bluebubbles-origin',
  telegram: 'telegram-bot-token',
  feishu: 'feishu_bot_app_id',
  wecom: 'wecom-bot-id',
  dingtalk: 'dingtalk-bot-app-key',
  discord: 'discord-bot-token',
};
const IDENTITY_IN_USE_CODE: Record<BotImChannel, string> = {
  imessage: 'APP_IN_USE: this BlueBubbles server is already connected on this computer',
  telegram: 'TOKEN_IN_USE: this Telegram bot is already connected on this computer',
  feishu: 'APP_IN_USE: this Feishu app is already connected on this computer',
  wecom: 'APP_IN_USE: this WeCom bot is already connected on this computer',
  dingtalk: 'APP_IN_USE: this DingTalk app is already connected on this computer',
  discord: 'TOKEN_IN_USE: this Discord bot is already connected on this computer',
};

export interface BotImConnectionAddOptions {
  adoptingSettingsBot?: boolean;
  ownerUserId?: string;
  groupActivation?: Record<string, 'always'>;
  shouldProceed?: () => boolean;
  rejectConflictWithinMs?: number;
}

interface PendingAdd {
  id: string;
  conflictWindowMs: number;
  live?: LiveInstance;
}

function connectionFailureCode(error: unknown): string {
  try {
    let current = error;
    for (let depth = 0; current && typeof current === 'object' && depth <= 4; depth++) {
      const { code, cause } = current as NodeJS.ErrnoException;
      if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code === 'SQLITE_IOERR') return code;
      const systemCode = workdirDiagnosticErrorCode(current);
      if (systemCode !== 'UNKNOWN') return systemCode;
      current = cause;
    }
  } catch {
    return 'UNKNOWN';
  }
  return extractSafeTransportErrorCode(error);
}

function identityValueOf(input: BotImConnectionAddInput): string {
  switch (input.channel) {
    case 'imessage': return input.serverUrl;
    case 'telegram':
      return input.token;
    case 'feishu':
      return input.appId;
    case 'wecom':
      return input.wecomBotId;
    case 'dingtalk':
      return input.appKey;
    case 'discord':
      return input.token;
  }
}

function settingsIdentityValueOf(settings: BotImSettingsIdentity, channel: BotImChannel): string | null {
  switch (channel) {
    case 'imessage': return null;
    case 'telegram':
      return settings.telegramToken;
    case 'feishu':
      return settings.feishuAppId;
    case 'wecom':
      return settings.wecomBotId;
    case 'dingtalk':
      return settings.dingtalkAppKey;
    case 'discord':
      return settings.discordToken;
  }
}

function awaitConflict(
  im: Pick<BotImTransportInstance['im'], 'getStatus' | 'onStatusChange'>,
  timeoutMs: number,
): Promise<boolean> {
  if (im.getStatus().kind === 'conflict') return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const finish = (value: boolean) => {
      clearTimeout(timer);
      off();
      resolve(value);
    };
    const off = im.onStatusChange((status) => {
      if (status.kind === 'conflict') finish(true);
    });
    const timer = setTimeout(() => finish(im.getStatus().kind === 'conflict'), timeoutMs);
  });
}

function observeConfiguration<T extends BotImTransportInstance['im']>(im: T, ms: number): T {
  return new Proxy(im, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key !== 'saveCredentials' && key !== 'setConfig') return value.bind(target);
      return async (...args: unknown[]) => {
        const result = await value.apply(target, args);
        if (result?.saveErrorStatus || (result?.verdict && !['connected', 'pending'].includes(result.verdict))
          || target.getStatus().kind === 'error') return result;
        if (await awaitConflict(target, ms)) throw new Error('conflict');
        return result;
      };
    },
  });
}

export function watchConnectionConflict(transport: BotImTransportInstance, ms = 0): BotImTransportInstance {
  if (ms <= 0) return transport;
  const observed = observeConfiguration(transport.im, ms);
  return new Proxy(transport, { get: (target, key) => key === 'im' ? observed : Reflect.get(target, key) });
}

export interface LiveInstance {
  record: BotImConnectionRecord;
  transport: BotImTransportInstance;
  offStatus: () => void;
  closing?: boolean;
}

export function createBotImConnectionRuntimeCore(warn: (message: string) => void, pending?: () => Promise<unknown>[]) {
  const instances = new Map<string, LiveInstance>();
  const unconfirmedBotCloses = new Set<LiveInstance>();

  const regionalTeammates = createRegionalTeammateDrain(
    () => [...new Set([...instances.values(), ...unconfirmedBotCloses])],
    live => releaseInstance(live, true), pending,
  );

  async function closeBotTransport(live: LiveInstance): Promise<boolean> {
    try {
      if (regionalTeammates.enabled()) {
        await live.transport.im.dispose(true);
        await finishRegionalSessions(live.transport.orchestrator);
      } else await live.transport.im.dispose();
      unconfirmedBotCloses.delete(live);
      return true;
    } catch (err) {
      unconfirmedBotCloses.add(live);
      if (regionalTeammates.enabled()) throw new Error(`IM_TRANSPORT_CLOSE_UNCONFIRMED:${live.record.id}`);
      warn(`bot im connection ${live.record.id}: dispose failed: ${String(err)}`);
      return false;
    }
  }

  async function releaseInstance(live: LiveInstance, requireClosed = false): Promise<void> {
    if (!requireClosed) live.offStatus();
    const closed = await closeBotTransport(live);
    if (requireClosed && !closed) return;
    if (requireClosed) live.offStatus();
    live.transport.orchestrator.unregister();
    if (instances.get(live.record.id) === live) instances.delete(live.record.id);
  }

  async function stopBotImConnections(requireClosed = false): Promise<void> {
    for (const live of instances.values()) live.closing = true;
    for (const live of [...unconfirmedBotCloses]) {
      if (instances.get(live.record.id) !== live) await closeBotTransport(live);
    }
    for (const live of [...instances.values()]) await releaseInstance(live, requireClosed);
    if (requireClosed && unconfirmedBotCloses.size > 0) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  }

  return { instances, releaseInstance, stopBotImConnections, regionalTeammates };
}

export interface BotImRuntimePorts {
  activeOwnerScopeKey(): string;
  isAppSessionBoundaryPending(): boolean;
  captureWriter(): () => void;
  assertWritable(channel: BotImChannel | undefined): void;
  credentials: { read(key: string): string | null; remove(key: string): void };
  readBotProfileStatus(botId: string): Promise<string | null>;
  archiveLanes: ConnectionRemovalDeps['archiveLanes'];
  directDeliveryDirectory: ConnectionRemovalDeps['directDeliveryDirectory'];
  clearDirectDeliveries: ConnectionRemovalDeps['clearDirectDeliveries'];
  readWechatChannelSettings: typeof import('../wechat/channelSettings').readWechatChannelSettings;
  writeWechatBinding(botId: string | null, check: () => void): WechatChannelSettingsState;
  updateRoutingIdentity(id: string, botContextId: string, check: () => void): Promise<BotImConnectionRecord | null>;
  pluginConnectionViews?(botId?: string): Pick<BotImConnectionListPayload, 'pluginConnections' | 'pluginPairingCandidates' | 'pluginGroupToolsSupported'>;
  unbindPluginConnectionsForBot?(botId: string): Promise<void>;
  onConnectionsChanged(payload: BotImConnectionListPayload): void;
  onWechatSettingsChanged(settings: WechatChannelSettingsState): void;
  log: { warn(message: string): void; error(message: string): void; info(message: string): void };
}

export function createTeammateImRuntime(ports: BotImRuntimePorts, initial: TeammateTransportPorts | null = null) {
  const { log, readBotProfileStatus, activeOwnerScopeKey, isAppSessionBoundaryPending, readWechatChannelSettings } = ports;
  let deps = initial;
  let retiring = false;
  const pendingStarts = new Set<Promise<void>>();
  const pendingEdits = new Set<Promise<unknown>>();
  const removalEpoch = new Map<string, number>();
  const removing = new Map<string, number>();
  const { instances, releaseInstance, stopBotImConnections, regionalTeammates } =
    createBotImConnectionRuntimeCore(message => log.warn(message), () => [...pendingStarts, ...pendingEdits]);

  function beginBotImRetirement(): Promise<void> {
    retiring = true;
    return Promise.all([...pendingStarts, Promise.allSettled(pendingEdits)]).then(() => undefined);
  }

  function assertCanConnect(): void {
    regionalTeammates.check();
    if (retiring) throwIpcError('PRECONDITION_FAILED', 'IM_RETIRED');
  }

  function configureBotImConnectionRuntime(next: BotImConnectionRuntimeDeps): void {
    deps = next;
  }

  function requireDeps(): TeammateTransportPorts {
    if (!deps) throw new Error('bot im connection runtime is not configured');
    return deps;
  }

  function captureBinding() {
    const writer = ports.captureWriter();
    const owner = activeOwnerScopeKey();
    return () => {
      writer();
      regionalTeammates.check();
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
    };
  }

  function purgeSecrets(record: Pick<BotImConnectionRecord, 'id' | 'channel'>): void {
    const prefix = secretKeyPrefixFor(record.id);
    for (const key of SECRET_KEYS_BY_CHANNEL[record.channel]) ports.credentials.remove(`${prefix}${key}`);
  }

  function toView(record: BotImConnectionRecord): BotImConnectionView {
    return connectionViewOf(record, instances.get(record.id)?.transport);
  }

  function buildBotImConnectionListPayload(botId?: string): BotImConnectionListPayload {
    const records = botId === undefined ? listBotImConnections() : listBotImConnectionsForBot(botId);
    const reply = botId === undefined ? personalFeishuReply() : undefined;
    return {
      connections: records.map(toView),
      ...(reply ? { personalFeishuReply: reply } : {}),
      ...ports.pluginConnectionViews?.(botId),
    };
  }

  function broadcastChanged(): void {
    ports.onConnectionsChanged(buildBotImConnectionListPayload());
  }

  function instantiate(record: BotImConnectionRecord, assertWrite?: () => void): LiveInstance {
    regionalTeammates.check();
    if (addRequest.getStore()?.id !== record.id) assertCanConnect();
    const writer = captureBinding();
    const check = () => { writer(); assertWrite?.(); };
    check();
    let live: LiveInstance | undefined;
    const current = () => {
      check();
      assertCanConnect();
      if (live && instances.get(record.id) !== live) throwIpcError('PRECONDITION_FAILED', 'IM_RETIRED');
    };
    const created = runOutsideTaskActionContext(() =>
      runOutsideDeviceLinkInvokeContext(() =>
        regionalTeammates.create(current, () => requireDeps().create(record, current))));
    const transport = regionalTeammates.protect(created, current);
    const offStatus = runOutsideTaskActionContext(() =>
      runOutsideDeviceLinkInvokeContext(() =>
        transport.im.onStatusChange((status) => {
          const original = live;
          if (retiring || !original || instances.get(record.id) !== original) return;
          try { check(); } catch { return; }
          const routingIdentity = routingIdentityOf(transport, status);
          if (routingIdentity && original.record.botContextId !== routingIdentity) {
            void track(ports.updateRoutingIdentity(record.id, routingIdentity, () => {
              check();
              if (retiring || instances.get(record.id) !== live) throwIpcError('PRECONDITION_FAILED', 'IM_RETIRED');
            }))
              .then((next) => {
                if (next) original.record = next;
              })
              .catch((err) => {
                log.warn(`bot im connection ${record.id}: persist botContextId failed: ${String(err)}`);
              });
          }
          broadcastChanged();
        })));
    live = { record, transport, offStatus };
    instances.set(record.id, live);
    return live;
  }

  async function isBotDeleted(botId: string): Promise<boolean> {
    try {
      const status = await readBotProfileStatus(botId);
      return status === null || status === 'deleting';
    } catch (err) {
      log.warn(`bot im connection start: read profile failed: ${connectionFailureCode(err)}`);
      return false;
    }
  }

  async function startBotImConnections(): Promise<void> {
    assertCanConnect();
    if (!deps) return;
    const start = Promise.all(listBotImConnections().map(async (record) => {
      if (instances.has(record.id) || publishing.has(record.id) || removing.has(record.botId)) return;
      try {
        const check = captureBinding();
        const live = instantiate(record);
        const deleted = await isBotDeleted(record.botId);
        if (retiring || live.closing || instances.get(record.id) !== live) return;
        let stale = false;
        try { check(); } catch { stale = true; }
        if (deleted || stale) {
          await releaseInstance(live);
          return;
        }
        await runOutsideTaskActionContext(() =>
          runOutsideDeviceLinkInvokeContext(() => live.transport.im.init()));
      } catch (err) {
        log.error(`bot im connection ${record.id} (${record.channel}) start failed: ${String(err)}`);
      }
    })).then(() => undefined);
    pendingStarts.add(start);
    try { await start; } finally { pendingStarts.delete(start); }
  }

  function getBotIMessageDirectTarget(botId: string, routeKey: string | null) {
    const target = resolveBotIMessageTarget(botId, routeKey);
    return target && /^(?:any|iMessage);-;/.test(target.chat) && !target.im.isGroup(target.chat) ? target : null;
  }

  function getBotIMessageLaneTarget(botId: string, routeKey: string) {
    const matches = [];
    for (const [id, live] of instances) {
      if (live.transport.kind !== 'imessage') continue;
      const { im, orchestrator } = live.transport;
      if (im.getStatus().kind !== 'connected' || !im.connectedOrigin) continue;
      const chat = orchestrator.adapter.connectedChatForLane?.(botId, routeKey);
      if (chat) matches.push({ im, chat, connection: id, origin: im.connectedOrigin });
    }
    return matches.length === 1 ? matches[0] : null;
  }

  function resolveBotIMessageTarget(botId: string, routeKey: string | null) {
    const connections = listBotImConnectionsForBot(botId).filter(record => record.channel === 'imessage');
    if (routeKey === null && connections.length !== 1) return null;
    const matches = [];
    for (const record of connections) {
      const live = instances.get(record.id);
      if (live?.transport.kind !== 'imessage' || live.record.botId !== botId) continue;
      const { im, orchestrator } = live.transport;
      if (im.getStatus().kind !== 'connected' || !im.connectedOrigin) continue;
      const chat = routeKey === null ? im.getOwnerUserId() : orchestrator.adapter.connectedChatForLane?.(botId, routeKey);
      if (chat) matches.push({ im, chat, connection: record.id, origin: im.connectedOrigin });
    }
    return matches.length === 1 ? matches[0] : null;
  }

  function getBotImConnectionOrchestrator(id: string): ImOrchestrator | undefined {
    return instances.get(id)?.transport.orchestrator;
  }

  function getBotFeishuTransport(botId: string, ownerOpenId?: string): FeishuIM | null {
    for (const record of listBotImConnectionsForBot(botId)) {
      if (record.channel !== 'feishu') continue;
      const live = instances.get(record.id);
      if (live?.transport.kind !== 'feishu' || live.record.botId !== botId) continue;
      const im = live.transport.im;
      const owner = im.getOwnerOpenId();
      if (im.getStatus().kind !== 'connected' || !owner) continue;
      if (ownerOpenId && owner !== ownerOpenId) continue;
      return im;
    }
    if (readPersonalChannelChoice('feishu').companionBotId === botId) {
      const im = deps?.personalFeishuIm?.() ?? null;
      const owner = im?.getOwnerOpenId();
      if (im && im.getStatus().kind === 'connected' && owner && (!ownerOpenId || owner === ownerOpenId)) {
        return im;
      }
    }
    return null;
  }

  function findBotImConnectionByIdentity(
    channel: BotImChannel,
    identityValue: string,
  ): BotImConnectionRecord | null {
    const key = IDENTITY_SECRET_KEY[channel];
    return (
      listBotImConnections().find(
        (record) =>
          record.channel === channel &&
          ports.credentials.read(`${secretKeyPrefixFor(record.id)}${key}`) === identityValue,
      ) ?? null
    );
  }

  function identityInUse(channel: BotImChannel, value: string, ignoreSettings: boolean) {
    return (!ignoreSettings && settingsIdentityValueOf(requireDeps().settingsIdentity(), channel) === value)
      || findBotImConnectionByIdentity(channel, value) !== null;
  }

  function assertNoDuplicateIdentity(input: BotImConnectionAddInput, ignoreSettings: boolean): void {
    if (identityInUse(input.channel, identityValueOf(input), ignoreSettings)) {
      throwIpcError('PRECONDITION_FAILED', IDENTITY_IN_USE_CODE[input.channel]);
    }
  }

  async function assertBotImConnectionAddable(
    input: BotImConnectionAddInput,
    options: Pick<BotImConnectionAddOptions, 'adoptingSettingsBot'> = {},
  ): Promise<void> {
    assertCanConnect();
    const status = await readBotProfileStatus(input.botId);
    assertCanConnect();
    if (status === null) throwIpcError('NOT_FOUND', 'BOT_NOT_FOUND');
    if (status !== 'active') throwIpcError('PRECONDITION_FAILED', `BOT_INACTIVE: ${status}`);
    assertNoDuplicateIdentity(input, options.adoptingSettingsBot === true);
  }

  const publishing = new Set<string>();
  const addRequest = new AsyncLocalStorage<PendingAdd>();

  const addOperations = createBotImConnectionAdd({
    assertWritable: ports.assertWritable,
    readBotStatus: readBotProfileStatus, identityInUse,
    addRecord: input => {
      const request = addRequest.getStore();
      if (!request) throw new Error('Missing connection add request');
      publishing.add(request.id);
      return addBotImConnectionRecord(input, { id: () => request.id });
    },
    updateRecord: async (...args) => {
      const updated = await updateBotImConnectionRecord(...args);
      const live = instances.get(args[0]);
      if (updated && live) live.record = updated;
      return updated;
    },
    readRecord: readBotImConnection, removeRecord: removeBotImConnectionRecord,
    live: id => instances.get(id)?.transport,
    instantiate: record => {
      const live = instantiate(record);
      const request = addRequest.getStore();
      if (request?.id === record.id) request.live = live;
      return watchConnectionConflict(live.transport, request?.conflictWindowMs);
    },
    release: async id => {
      const original = addRequest.getStore()?.live;
      if (original && instances.get(id) === original) await releaseInstance(original);
    },
    purgeSecrets, readSecret: key => ports.credentials.read(key), secretKeyPrefix: secretKeyPrefixFor,
    listKnownGroups: record => requireDeps().listKnownGroups(record),
    withBotLock: (id, run) => withBotProfileLocks([id], run),
    instantiateMissing: true, broadcast: broadcastChanged, listPayload: buildBotImConnectionListPayload,
  });

  async function track<T>(operation: Promise<T>) {
    pendingEdits.add(operation);
    try { return await operation; } finally { pendingEdits.delete(operation); }
  }

  async function addBotImConnection(
    input: BotImConnectionAddInput, options: BotImConnectionAddOptions = {},
  ): Promise<BotImConnectionAddResult> {
    assertCanConnect();
    const writer = ports.captureWriter();
    const owner = activeOwnerScopeKey();
    const sameOwner = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner;
    if (removing.has(input.botId)) throwIpcError('PRECONDITION_FAILED', 'BOT_INACTIVE');
    const epoch = removalEpoch.get(input.botId) ?? 0;
    let admitted = false;
    const request: PendingAdd = { id: randomBytes(6).toString('hex'), conflictWindowMs: options.rejectConflictWithinMs ?? 0 };
    try {
      return await track(addRequest.run(request, () => addOperations.add(input, {
        ...options,
        assertCurrent: () => {
          writer();
          if (removing.has(input.botId) || (removalEpoch.get(input.botId) ?? 0) !== epoch) {
            throwIpcError('PRECONDITION_FAILED', 'CANCELLED');
          }
          if (!admitted) {
            assertCanConnect();
            admitted = true;
          }
          if (!sameOwner()) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
        },
        canRollback: () => {
          try { writer(); } catch { return false; }
          if (!sameOwner()) return false;
          ports.assertWritable(input.channel);
          const current = instances.get(request.id);
          return !current || current === request.live;
        },
      })));
    } finally { publishing.delete(request.id); }
  }

  function listTeammateIMessageGroups(botId: string) {
    return listBotImConnections().flatMap(record => {
      if (record.channel !== 'imessage') return [];
      const transport = instances.get(record.id)?.transport;
      const im = transport?.kind === 'imessage' ? transport.im : undefined;
      return Object.entries(record.iMessageGroupRoutes ?? {}).flatMap(([group, route]) => {
        if (route.botId !== botId) return [];
        const status = im?.getStatus().kind ?? 'offline';
        if (status === 'connected' && !authorizedIMessageRoute(record, group, im!.groupAuthorization(group))) return [];
        return [{ channel: 'imessage', connectionId: record.id, group, status, replyMode: route.replyMode }];
      });
    });
  }

  async function configureTeammateIMessageGroup(botId: string, request: TeammateGroupRequest,
    assertCurrent: () => void, authorize: (match: TeammateGroupBinding, replyMode: string) => Promise<boolean>): Promise<TeammateGroupBinding[]> {
    const inspect = () => {
      assertCurrent();
      const matches: TeammateGroupBinding[] = [];
      for (const record of listBotImConnections()) {
        if (record.channel !== 'imessage' || (request.action === 'apply' && record.id !== request.connectionRef)) continue;
        const transport = instances.get(record.id)?.transport;
        if (transport?.kind !== 'imessage' || transport.im.getStatus().kind !== 'connected') continue;
        for (const chat of transport.im.listChats()) {
          if (!/^(?:iMessage|any);\+;/.test(chat.guid) || (chat.guid !== request.group
            && (request.action !== 'inspect' || chat.displayName !== request.group))) continue;
          const authorization = transport.im.groupAuthorization(chat.guid);
          if (!authorization) continue;
          const route = authorizedIMessageRoute(record, chat.guid, authorization);
          const replyMode = route?.replyMode ?? record.groupActivation?.[chat.guid] ?? 'mention';
          matches.push({ connectionRef: record.id, group: chat.guid, name: chat.displayName ?? chat.guid,
            assignedToSelf: (route?.botId ?? record.botId) === botId, replyMode,
            revision: `${authorization}.${route?.revision ?? record.id}.${replyMode}` });
        }
      }
      return matches;
    };
    const matches = inspect();
    if (request.action === 'inspect') return matches;
    const match = matches[0];
    if (!match) throw new Error('GROUP_NOT_CONNECTED');
    const transport = instances.get(match.connectionRef)?.transport;
    if (transport?.kind !== 'imessage') throw new Error('GROUP_NOT_CONNECTED');
    const authorization = transport.im.groupAuthorization(match.group);
    if (!authorization) throw new Error('GROUP_NOT_CONNECTED');
    if (match.assignedToSelf && match.replyMode === request.replyMode) return matches;
    if (match.revision !== request.revision) throw new Error('GROUP_ROUTE_CHANGED');
    const assertTransport = await transport.im.verifyGroupHandoff(match.group);
    const check = () => {
      regionalTeammates.check();
      assertCurrent();
      assertTransport();
      if (instances.get(match.connectionRef)?.transport !== transport) throw new Error('GROUP_ROUTE_CHANGED');
    };
    check();
    if (!match.assignedToSelf && !await authorize(match, request.replyMode)) throw new Error('GROUP_ACCESS_NOT_GRANTED');
    await withBotProfileLocks([botId], async () => {
      check();
      if (await readBotProfileStatus(botId) !== 'active') throw new Error('GROUP_RECIPIENT_UNAVAILABLE');
      await claimIMessageGroup(match.connectionRef, match.group, botId, request.revision, request.replyMode, authorization, check,
        () => transport.orchestrator.turnRunner.detachIdleCompanionGroup(transport.im.botContextId!, match.group));
    });
    broadcastChanged();
    return inspect();
  }

  const getBotIMessageConfig = addOperations.getIMessageConfig;

  function updateBotIMessageConfig(id: string, input: unknown): Promise<BotImConnectionListPayload> {
    const writer = ports.captureWriter();
    const owner = activeOwnerScopeKey();
    return track(addOperations.updateIMessageConfig(id, input, () => {
      writer();
      assertCanConnect();
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
    }));
  }

  const listBotImConnectionGroups = addOperations.listGroups;

  async function setBotImConnectionGroupMode(
    id: string,
    chatId: string,
    mode: 'mention' | 'always',
  ): Promise<BotImConnectionGroupsPayload> {
    ports.assertWritable(readBotImConnection(id)?.channel);
    const transport = instances.get(id)?.transport;
    const updated = await setBotImConnectionGroupActivation(id, chatId, mode, transport?.kind === 'imessage' ? transport.im.groupAuthorization(chatId) : null);
    if (!updated) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    const live = instances.get(id);
    if (live) live.record = updated;
    log.info(`bot im connection ${id}: group ${chatId.slice(-6)} activation=${mode}`);
    return listBotImConnectionGroups(id);
  }

  function listBotImDiscordChannels(id: string): BotImDiscordChannelsPayload {
    return addOperations.listDiscordChannels(id);
  }

  async function setBotImDiscordChannelAccess(
    id: string,
    access: unknown,
  ): Promise<BotImDiscordChannelsPayload> {
    ports.assertWritable('discord');
    const updated = await setBotImConnectionDiscordChannelAccess(id, access);
    if (!updated) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    const live = instances.get(id);
    if (live) live.record = updated;
    log.info(`bot im connection ${id}: discord channel access updated (${updated.discordChannelAccess?.channels.length ?? 0})`);
    return listBotImDiscordChannels(id);
  }

  async function setBotImFeishuReplySetting(input: FeishuReplySettingInput): Promise<{ enabled: boolean }> {
    const { id, setting, enabled } = input;
    const check = () => { regionalTeammates.check(); ports.assertWritable('feishu'); };
    check();
    const updated = await setBotImConnectionFeishuReplySetting(input, check);
    check();
    if (!updated) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    const live = instances.get(id);
    if (live) live.record = readBotImConnection(id) ?? live.record;
    log.info(`bot im connection ${id}: feishu ${setting}=${enabled}`);
    broadcastChanged();
    return { enabled };
  }

  const removalDeps: ConnectionRemovalDeps = {
    read: (id) => readBotImConnection(id),
    assertWritable: (channel) => ports.assertWritable(channel),
    live: (id) => {
      const live = instances.get(id);
      if (live) live.closing = true;
      return live ? { transport: live.transport, release: () => releaseInstance(live) } : undefined;
    },
    archiveLanes: ports.archiveLanes,
    directDeliveryDirectory: ports.directDeliveryDirectory,
    clearDirectDeliveries: ports.clearDirectDeliveries,
    purgeSecrets: (record) => purgeSecrets(record),
    removeRecord: (id) => removeBotImConnectionRecord(id),
    broadcastChanged: () => broadcastChanged(),
    listPayload: () => buildBotImConnectionListPayload(),
    log,
  };

  function removeBotImConnection(id: string): Promise<BotImConnectionRemoveResult> {
    return removeConnection(removalDeps, id);
  }

  async function setWechatCompanionBinding(
    botId: string | null,
    apply: (commit: () => void) => Promise<void>,
    options?: { allowReassign?: boolean },
  ): Promise<void> {
    assertCanConnect();
    const check = captureBinding();
    const allowReassign = options?.allowReassign === true;
    const run = async () => {
      if (botId) {
        if (await readBotProfileStatus(botId) !== 'active') throw new Error('BOT_INACTIVE');
        const current = readWechatChannelSettings().companionBotId;
        if (!allowReassign && current && current !== botId) throw new Error('WECHAT_COMPANION_IN_USE');
      }
      check();
      await apply(() => { check(); ports.writeWechatBinding(botId, check); });
    };
    const current = allowReassign ? readWechatChannelSettings().companionBotId : undefined;
    const lockIds = [...new Set([botId, current].filter((id): id is string => Boolean(id)))].sort();
    await track(withBotProfileLocks(lockIds, run));
  }

  async function removeBotImConnectionsForBot(botId: string): Promise<void> {
    const check = captureBinding();
    check();
    removalEpoch.set(botId, (removalEpoch.get(botId) ?? 0) + 1);
    removing.set(botId, (removing.get(botId) ?? 0) + 1);
    try {
      if (ports.unbindPluginConnectionsForBot) {
        await ports.unbindPluginConnectionsForBot(botId);
        check();
      }
      await removeDelegatedIMessageGroups(botId);
      check();
      if (readWechatChannelSettings().companionBotId === botId) {
        await requireDeps().removeWechatCompanionBinding(() => {
          if (readWechatChannelSettings().companionBotId !== botId) return;
          check();
          ports.onWechatSettingsChanged(ports.writeWechatBinding(null, check));
        }, () => readWechatChannelSettings().companionBotId === botId);
      }
      for (const record of listBotImConnectionsForBot(botId)) {
        try {
          await removeBotImConnection(record.id);
        } catch (err) {
          log.warn(`remove bot im connection ${record.id} for bot=...${botId.slice(-8)} failed: ${String(err)}`);
        }
      }
      for (const live of [...instances.values()]) {
        check();
        if (live.record.botId !== botId || instances.get(live.record.id) !== live) continue;
        try {
          await removeConnection({
            ...removalDeps,
            read: () => live.record,
            removeRecord: async id => { if (readBotImConnection(id)) await removeBotImConnectionRecord(id); },
          }, live.record.id);
        } catch (err) {
          log.warn(`bot im connection removal: stop live connection failed: ${connectionFailureCode(err)}`);
        }
      }
    } finally {
      const next = (removing.get(botId) ?? 1) - 1;
      if (next > 0) removing.set(botId, next);
      else removing.delete(botId);
    }
  }

  const { guard } = regionalTeammates;
  return {
    regionalTeammates, beginBotImRetirement, configureBotImConnectionRuntime, buildBotImConnectionListPayload,
    startBotImConnections: guard(startBotImConnections), getBotIMessageDirectTarget, getBotIMessageLaneTarget,
    getBotImConnectionOrchestrator, getBotFeishuTransport, findBotImConnectionByIdentity,
    assertBotImConnectionAddable: guard(assertBotImConnectionAddable), addBotImConnection: guard(addBotImConnection),
    listTeammateIMessageGroups, configureTeammateIMessageGroup: guard(configureTeammateIMessageGroup),
    getBotIMessageConfig, updateBotIMessageConfig: guard(updateBotIMessageConfig),
    listBotImConnectionGroups, setBotImConnectionGroupMode: guard(setBotImConnectionGroupMode), listBotImDiscordChannels,
    setBotImDiscordChannelAccess: guard(setBotImDiscordChannelAccess),
    setBotImFeishuReplySetting: guard(setBotImFeishuReplySetting), removeBotImConnection: guard(removeBotImConnection),
    setWechatCompanionBinding: guard(setWechatCompanionBinding), removeBotImConnectionsForBot: guard(removeBotImConnectionsForBot),
    stopBotImConnections,
    instances, broadcast: broadcastChanged,
    listKnownGroups: (record: BotImConnectionRecord) => requireDeps().listKnownGroups(record),
    live: (id: string) => instances.get(id)?.transport,
    instantiate: (record: BotImConnectionRecord, check: () => void) => {
      check();
      assertCanConnect();
      if (instances.has(record.id)) throwIpcError('PRECONDITION_FAILED', 'CONNECTION_ALREADY_RUNNING');
      return instantiate(record, check).transport;
    },
    releaseInstance: async (id: string, transport: BotImTransportInstance) => {
      const live = instances.get(id);
      if (live?.transport !== transport) return;
      await releaseInstance(live, true);
      if (instances.get(id) === live) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    },
    __testing: { instances, purgeSecrets, toView },
  };
}
