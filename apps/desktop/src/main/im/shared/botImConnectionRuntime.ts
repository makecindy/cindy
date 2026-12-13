import { assertDesktopImWritable } from '../clientImControl.js';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { createBotImConnectionAdd, parseBotImConnectionAddInput } from './botImConnectionAddCore';
import { BLUEBUBBLES_SECRET_KEYS } from '@cindy/im';

import type { TeammateGroupBinding, TeammateGroupRequest } from '@cindy/mcps';
import { BrowserWindow, ipcMain } from 'electron';
import { eq } from 'drizzle-orm';
import type { FeishuIM, IMStatus } from '@cindy/im';

import { createLogger } from '../../logger';
import { getDbClient } from '../../localDb/client/current';
import { archiveBotChannelLanes } from '../../localDb/ipc/bots';
import { botProfiles } from '../../localDb/schema';
import { withBotProfileLocks } from '../../maker-ipc/botProfileLock';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../../security/trustedAppRenderer';
import { throwIpcError } from '../../utils/ipcValidate';
import { isIpcError } from '../../../shared/ipc-errors';
import { clearDirectDeliveries, directDeliveryDirectory } from '../imessage/directDelivery';
import { ownerScopedImSecrets } from '../ownerScopedStorage';
import { readWechatChannelSettings, writeWechatCompanionBinding } from '../wechat/channelSettings';
import {
  BOT_IM_CONNECTION_CHANGED_EVENT,
  PLUGIN_IM_GROUP_TOOLS_SUPPORTED,
  isBotImGroupChatId,
  type BotImChannel,
  type BotImConnectionAddInput,
  type BotImConnectionAddResult,
  type BotImConnectionGroupsPayload,
  type BotImConnectionLanesPayload,
  type BotImDiscordChannelsPayload,
  type BotImConnectionListPayload,
  type BotImConnectionRecord,
  type BotImConnectionRemoveResult,
  type BotImConnectionView,
} from '../../../shared/botImConnection';
import {
  addBotImConnectionRecord,
  claimIMessageGroup,
  authorizedIMessageRoute,
  removeDelegatedIMessageGroups,
  isBotImConnectionId,
  listBotImConnections,
  listBotImConnectionsForBot,
  readBotImConnection,
  removeBotImConnectionRecord,
  secretKeyPrefixFor,
  setBotImConnectionDiscordChannelAccess,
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
import { createBotImConnectionRuntimeCore, type LiveInstance } from './botImConnectionRuntimeCore';
import { archiveBotImConnectionLane, listBotImConnectionLanes, resetBotImConnectionLane } from './botImLaneRuntime';
import type { ImOrchestrator } from './orchestrator';
import { readPersonalChannelChoice } from './personalChannelStore';

const log = createLogger('im:bot-connections');

export type { BotImTransportInstance };

export interface BotImSettingsIdentity {
  telegramToken: string | null;
  feishuAppId: string | null;
  wecomBotId: string | null;
  dingtalkAppKey: string | null;
  discordToken: string | null;
}

export interface BotImConnectionRuntimeDeps {
  pluginConnections?: {
    list(botId?: string): NonNullable<BotImConnectionListPayload['pluginConnections']>;
    pairingCandidates(): NonNullable<BotImConnectionListPayload['pluginPairingCandidates']>;
    bind(input: unknown): Promise<void>;
    has(id: string): boolean;
    unbind(id: string): Promise<void>;
    unbindForBot(botId: string): Promise<void>;
    lanes(id: string): Promise<BotImConnectionLanesPayload>;
    manageLane(id: string, sessionId: string, action: 'reset' | 'archive'): Promise<BotImConnectionLanesPayload>;
  };
  removeWechatCompanionBinding(update: () => void, isCurrent: () => boolean): Promise<void>;
  create(record: BotImConnectionRecord): BotImTransportInstance;
  settingsIdentity(): BotImSettingsIdentity;
  listKnownGroups(record: BotImConnectionRecord): Promise<Array<{ chatId: string; chatName: string | null }>>;
  personalFeishuIm?: () => FeishuIM | null;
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

let deps: BotImConnectionRuntimeDeps | null = null;
const { instances, releaseInstance, stopBotImConnections } = createBotImConnectionRuntimeCore(message => log.warn(message));
let ipcRegistered = false;
let retiring = false;
const pendingStarts = new Set<Promise<void>>();
const pendingEdits = new Set<Promise<unknown>>();

export function beginBotImRetirement(): Promise<void> {
  retiring = true;
  return Promise.all([...pendingStarts, Promise.allSettled(pendingEdits)]).then(() => undefined);
}

function assertCanConnect(): void {
  if (retiring) throwIpcError('PRECONDITION_FAILED', 'IM_RETIRED');
}

export function configureBotImConnectionRuntime(next: BotImConnectionRuntimeDeps): void {
  deps = next;
}

function requireDeps(): BotImConnectionRuntimeDeps {
  if (!deps) throw new Error('bot im connection runtime is not configured');
  return deps;
}

function purgeSecrets(record: Pick<BotImConnectionRecord, 'id' | 'channel'>): void {
  const prefix = secretKeyPrefixFor(record.id);
  for (const key of SECRET_KEYS_BY_CHANNEL[record.channel]) ownerScopedImSecrets.remove(`${prefix}${key}`);
}

function toView(record: BotImConnectionRecord): BotImConnectionView {
  return connectionViewOf(record, instances.get(record.id)?.transport);
}

export function buildBotImConnectionListPayload(botId?: string): BotImConnectionListPayload {
  const records = botId === undefined ? listBotImConnections() : listBotImConnectionsForBot(botId);
  const pluginConnections = deps?.pluginConnections?.list(botId);
  const pluginPairingCandidates = deps?.pluginConnections?.pairingCandidates();
  return { connections: records.map(toView), ...(pluginConnections ? { pluginConnections, pluginGroupToolsSupported: PLUGIN_IM_GROUP_TOOLS_SUPPORTED } : {}),
    ...(pluginPairingCandidates ? { pluginPairingCandidates } : {}) };
}

export function broadcastBotImConnectionsChanged(): void {
  const payload = buildBotImConnectionListPayload();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!isTrustedAppRendererWindow(win)) continue;
    try {
      win.webContents.send(BOT_IM_CONNECTION_CHANGED_EVENT, payload);
    } catch {
    }
  }
}

function instantiate(record: BotImConnectionRecord): LiveInstance {
  if (addRequest.getStore()?.id !== record.id) assertCanConnect();
  const owner = activeOwnerScopeKey();
  const transport = requireDeps().create(record);
  const offStatus = transport.im.onStatusChange((status) => {
    if (retiring || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || instances.get(record.id)?.transport !== transport) return;
    const routingIdentity = routingIdentityOf(transport, status);
    if (routingIdentity && live.record.botContextId !== routingIdentity) {
      void updateBotImConnectionRecord(record.id, { botContextId: routingIdentity })
        .then((next) => {
          if (next) live.record = next;
        })
        .catch((err) => {
          log.warn(`bot im connection ${record.id}: persist botContextId failed: ${String(err)}`);
        });
    }
    broadcastBotImConnectionsChanged();
  });
  const live: LiveInstance = { record, transport, offStatus };
  instances.set(record.id, live);
  return live;
}

export async function startBotImConnections(): Promise<void> {
  assertCanConnect();
  if (!deps) return;
  const start = Promise.all(listBotImConnections().map(async (record) => {
    if (instances.has(record.id) || publishing.has(record.id)) return;
    try {
      const live = instantiate(record);
      await live.transport.im.init();
    } catch (err) {
      log.error(`bot im connection ${record.id} (${record.channel}) start failed: ${String(err)}`);
    }
  })).then(() => undefined);
  pendingStarts.add(start);
  try { await start; } finally { pendingStarts.delete(start); }
}

export { stopBotImConnections };

export function getBotIMessageDirectTarget(botId: string, routeKey: string | null) {
  const target = resolveBotIMessageTarget(botId, routeKey);
  return target && /^(?:any|iMessage);-;/.test(target.chat) && !target.im.isGroup(target.chat) ? target : null;
}

export function getBotIMessageLaneTarget(botId: string, routeKey: string) {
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

export function getBotImConnectionOrchestrator(id: string): ImOrchestrator | undefined {
  return instances.get(id)?.transport.orchestrator;
}

export function getBotFeishuTransport(botId: string, ownerOpenId?: string): FeishuIM | null {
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

export async function readBotProfileStatus(botId: string): Promise<string | null> {
  const [row] = await getDbClient()
    .drizzle.select({ status: botProfiles.status })
    .from(botProfiles)
    .where(eq(botProfiles.id, botId))
    .limit(1);
  return row?.status ?? null;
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

export function findBotImConnectionByIdentity(
  channel: BotImChannel,
  identityValue: string,
): BotImConnectionRecord | null {
  const key = IDENTITY_SECRET_KEY[channel];
  return (
    listBotImConnections().find(
      (record) =>
        record.channel === channel &&
        ownerScopedImSecrets.read(`${secretKeyPrefixFor(record.id)}${key}`) === identityValue,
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

export interface BotImConnectionAddOptions {
  adoptingSettingsBot?: boolean;
  ownerUserId?: string;
  groupActivation?: Record<string, 'always'>;
  shouldProceed?: () => boolean;
  rejectConflictWithinMs?: number;
}

export async function assertBotImConnectionAddable(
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

const publishing = new Set<string>();
interface PendingAdd {
  id: string;
  conflictWindowMs: number;
  live?: LiveInstance;
}
const addRequest = new AsyncLocalStorage<PendingAdd>();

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

const addOperations = createBotImConnectionAdd({
  assertWritable: assertDesktopImWritable,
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
    const transport = live.transport;
    const ms = request?.conflictWindowMs;
    if (!ms || ms <= 0) return transport;
    const observed = observeConfiguration(transport.im, ms);
    return new Proxy(transport, { get: (target, key) => key === 'im' ? observed : Reflect.get(target, key) });
  },
  release: async id => {
    const original = addRequest.getStore()?.live;
    if (original && instances.get(id) === original) await releaseInstance(original);
  },
  purgeSecrets, readSecret: key => ownerScopedImSecrets.read(key), secretKeyPrefix: secretKeyPrefixFor,
  listKnownGroups: record => requireDeps().listKnownGroups(record),
  withBotLock: (id, run) => withBotProfileLocks([id], run),
  instantiateMissing: true, broadcast: broadcastBotImConnectionsChanged, listPayload: buildBotImConnectionListPayload,
});

async function track<T>(operation: Promise<T>) {
  pendingEdits.add(operation);
  try { return await operation; } finally { pendingEdits.delete(operation); }
}

export async function addBotImConnection(
  input: BotImConnectionAddInput, options: BotImConnectionAddOptions = {},
): Promise<BotImConnectionAddResult> {
  assertCanConnect();
  const owner = activeOwnerScopeKey();
  const sameOwner = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner;
  let admitted = false;
  const request: PendingAdd = { id: randomBytes(6).toString('hex'), conflictWindowMs: options.rejectConflictWithinMs ?? 0 };
  try {
    return await track(addRequest.run(request, () => addOperations.add(input, {
      ...options,
      assertCurrent: () => {
        if (!admitted) {
          assertCanConnect();
          admitted = true;
        }
        if (!sameOwner()) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
      },
      canRollback: () => {
        if (!sameOwner()) return false;
        assertDesktopImWritable(input.channel);
        const current = instances.get(request.id);
        return !current || current === request.live;
      },
    })));
  } finally { publishing.delete(request.id); }
}

export function listTeammateIMessageGroups(botId: string) {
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

export async function configureTeammateIMessageGroup(botId: string, request: TeammateGroupRequest,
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
  broadcastBotImConnectionsChanged();
  return inspect();
}

export const getBotIMessageConfig = addOperations.getIMessageConfig;

export function updateBotIMessageConfig(id: string, input: unknown): Promise<BotImConnectionListPayload> {
  const owner = activeOwnerScopeKey();
  return track(addOperations.updateIMessageConfig(id, input, () => {
    assertCanConnect();
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
  }));
}

export const listBotImConnectionGroups = addOperations.listGroups;

export async function setBotImConnectionGroupMode(
  id: string,
  chatId: string,
  mode: 'mention' | 'always',
): Promise<BotImConnectionGroupsPayload> {
  assertDesktopImWritable(readBotImConnection(id)?.channel);
  const transport = instances.get(id)?.transport;
  const updated = await setBotImConnectionGroupActivation(id, chatId, mode, transport?.kind === 'imessage' ? transport.im.groupAuthorization(chatId) : null);
  if (!updated) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const live = instances.get(id);
  if (live) live.record = updated;
  log.info(`bot im connection ${id}: group ${chatId.slice(-6)} activation=${mode}`);
  return listBotImConnectionGroups(id);
}

export function listBotImDiscordChannels(id: string): BotImDiscordChannelsPayload {
  return addOperations.listDiscordChannels(id);
}

export async function setBotImDiscordChannelAccess(
  id: string,
  access: unknown,
): Promise<BotImDiscordChannelsPayload> {
  assertDesktopImWritable('discord');
  const updated = await setBotImConnectionDiscordChannelAccess(id, access);
  if (!updated) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const live = instances.get(id);
  if (live) live.record = updated;
  log.info(`bot im connection ${id}: discord channel access updated (${updated.discordChannelAccess?.channels.length ?? 0})`);
  return listBotImDiscordChannels(id);
}

const removalDeps: ConnectionRemovalDeps = {
  read: (id) => readBotImConnection(id),
  assertWritable: (channel) => assertDesktopImWritable(channel),
  live: (id) => {
    const live = instances.get(id);
    return live ? { transport: live.transport, release: () => releaseInstance(live) } : undefined;
  },
  archiveLanes: (routeKeyPrefix) => archiveBotChannelLanes({ routeKeyPrefix }),
  directDeliveryDirectory: (id) => directDeliveryDirectory(id),
  clearDirectDeliveries: (directory) => clearDirectDeliveries(directory),
  purgeSecrets: (record) => purgeSecrets(record),
  removeRecord: (id) => removeBotImConnectionRecord(id),
  broadcastChanged: () => broadcastBotImConnectionsChanged(),
  listPayload: () => buildBotImConnectionListPayload(),
  log,
};

export function removeBotImConnection(id: string): Promise<BotImConnectionRemoveResult> {
  return removeConnection(removalDeps, id);
}

export async function setWechatCompanionBinding(
  botId: string | null,
  apply: (commit: () => void) => Promise<void>,
  options?: { allowReassign?: boolean },
): Promise<void> {
  const allowReassign = options?.allowReassign === true;
  const run = async () => {
    if (botId) {
      if (await readBotProfileStatus(botId) !== 'active') throw new Error('BOT_INACTIVE');
      const current = readWechatChannelSettings().companionBotId;
      if (!allowReassign && current && current !== botId) throw new Error('WECHAT_COMPANION_IN_USE');
    }
    await apply(() => { writeWechatCompanionBinding(botId); });
  };
  const current = allowReassign ? readWechatChannelSettings().companionBotId : undefined;
  const lockIds = [...new Set([botId, current].filter((id): id is string => Boolean(id)))].sort();
  await withBotProfileLocks(lockIds, run);
}

export async function removeBotImConnectionsForBot(botId: string): Promise<void> {
  await deps?.pluginConnections?.unbindForBot(botId);
  await removeDelegatedIMessageGroups(botId);
  if (readWechatChannelSettings().companionBotId === botId) {
    await requireDeps().removeWechatCompanionBinding(() => {
      if (readWechatChannelSettings().companionBotId !== botId) return;
      const settings = writeWechatCompanionBinding(null);
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('wechatBot:channel-settings-changed', settings);
      }
    }, () => readWechatChannelSettings().companionBotId === botId);
  }
  for (const record of listBotImConnectionsForBot(botId)) {
    try {
      await removeBotImConnection(record.id);
    } catch (err) {
      log.warn(`remove bot im connection ${record.id} for bot=...${botId.slice(-8)} failed: ${String(err)}`);
    }
  }
}

export { parseBotImConnectionAddInput };

const laneOptions = () => ({ knownGroups: (record: BotImConnectionRecord) => requireDeps().listKnownGroups(record) });
export const listBotImConnectionLanesForSettings = (id: string) => deps?.pluginConnections?.has(id)
  ? deps.pluginConnections.lanes(id) : listBotImConnectionLanes(id, laneOptions());
export const resetBotImConnectionLaneForSettings = (id: string, sessionId: string) =>
  deps?.pluginConnections?.has(id)
    ? deps.pluginConnections.manageLane(id, sessionId, 'reset') : resetBotImConnectionLane(id, sessionId, laneOptions());

export function registerBotImConnectionIpc(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  ipcMain.handle('botImConnection:list', (e) => {
    assertTrustedAppRendererEvent(e);
    return buildBotImConnectionListPayload();
  });
  ipcMain.handle('botImConnection:add', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    if (payload?.channel === 'plugin') {
      if (!deps?.pluginConnections) throwIpcError('UNSUPPORTED_CAPABILITY', 'IM_PLUGIN_BINDING_UNAVAILABLE');
      return deps.pluginConnections.bind(payload).then(() => buildBotImConnectionListPayload());
    }
    return addBotImConnection(parseBotImConnectionAddInput(payload));
  });
  ipcMain.handle('botImConnection:get-imessage-config', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    if (!isBotImConnectionId(payload?.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return getBotIMessageConfig(payload.id);
  });
  ipcMain.handle('botImConnection:update-imessage-config', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    if (!isBotImConnectionId(payload?.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return updateBotIMessageConfig(payload.id, payload.config);
  });
  ipcMain.handle('botImConnection:remove', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (deps?.pluginConnections?.has(id)) {
      return deps.pluginConnections.unbind(id).then(() => ({ ...buildBotImConnectionListPayload(), archivedSessionIds: [] }));
    }
    return removeBotImConnection(id);
  });
  ipcMain.handle('botImConnection:list-groups', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return listBotImConnectionGroups(id);
  });
  ipcMain.handle('botImConnection:list-discord-channels', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return listBotImDiscordChannels(id);
  });
  ipcMain.handle('botImConnection:set-discord-channel-access', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; access?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return setBotImDiscordChannelAccess(p.id, p.access);
  });
  ipcMain.handle('botImConnection:set-group-activation', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; chatId?: unknown; mode?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (!isBotImGroupChatId(p.chatId)) {
      throwIpcError('INVALID_PARAMS', 'chatId is invalid');
    }
    const mode = p.mode === 'always' ? 'always' : 'mention';
    return setBotImConnectionGroupMode(p.id, p.chatId, mode);
  });
  ipcMain.handle('botImConnection:list-lanes', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return listBotImConnectionLanesForSettings(id);
  });
  ipcMain.handle('botImConnection:reset-lane', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; sessionId?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (typeof p.sessionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(p.sessionId)) {
      throwIpcError('INVALID_PARAMS', 'sessionId is invalid');
    }
    return resetBotImConnectionLaneForSettings(p.id, p.sessionId);
  });
  ipcMain.handle('botImConnection:archive-lane', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; sessionId?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (typeof p.sessionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(p.sessionId)) {
      throwIpcError('INVALID_PARAMS', 'sessionId is invalid');
    }
    const operation = deps?.pluginConnections?.has(p.id)
      ? deps.pluginConnections.manageLane(p.id, p.sessionId, 'archive') : archiveBotImConnectionLane(p.id, p.sessionId, laneOptions());
    return operation.catch((error: unknown) => {
      if (isIpcError(error)) throw error;
      if (error instanceof Error && (error.message === 'ARCHIVE_CAPACITY_REACHED' || error.message === 'OWNER_CHANGED')) {
        throwIpcError('PRECONDITION_FAILED', error.message);
      }
      throwIpcError('INTERNAL', 'LANE_ARCHIVE_FAILED');
    });
  });
}

export const __testing = { instances, purgeSecrets, toView };
