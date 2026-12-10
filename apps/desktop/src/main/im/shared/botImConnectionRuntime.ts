import { assertDesktopImWritable } from '../clientImControl.js';
import { BLUEBUBBLES_SECRET_KEYS, parseBlueBubblesConfig } from '@cindy/im';

import type { TeammateGroupBinding, TeammateGroupRequest } from '@cindy/mcps';
import { BrowserWindow, ipcMain } from 'electron';
import { eq } from 'drizzle-orm';
import type { BlueBubblesIM, DingTalkIM, DiscordIM, FeishuIM, IMStatus, TelegramIM, WecomIM } from '@cindy/im';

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
  BOT_IM_CONNECT_TIMEOUT_REASON,
  isBotImGroupChatId,
  type BotImChannel,
  type BotImConnectionAddInput,
  type BotImConnectionAddResult,
  type BotImConnectionGroupsPayload,
  type BotImConnectionLanesPayload,
  BOT_IM_DISCORD_ACCESS_VERSION,
  type BotImDiscordChannelsPayload,
  type BotImConnectionListPayload,
  type BotImConnectionRecord,
  type BotImConnectionRemoveResult,
  type BotImConnectionView,
  type BotImFeishuService,
} from '../../../shared/botImConnection';
import {
  addBotImConnectionRecord,
  claimIMessageGroup,
  authorizedIMessageRoute,
  removeDelegatedIMessageGroups,
  isBotImChannel,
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
import { companionConnectionRouteKeyPrefix } from './imBotBindingRoute';
import { archiveBotImConnectionLane, listBotImConnectionLanes, resetBotImConnectionLane } from './botImLaneRuntime';
import type { ImOrchestrator } from './orchestrator';
import { readPersonalChannelChoice } from './personalChannelStore';

const log = createLogger('im:bot-connections');

export type BotImTransportInstance =
  | { kind: 'imessage'; im: BlueBubblesIM; orchestrator: ImOrchestrator }
  | { kind: 'telegram'; im: TelegramIM; orchestrator: ImOrchestrator }
  | { kind: 'feishu'; im: FeishuIM; orchestrator: ImOrchestrator }
  | { kind: 'wecom'; im: WecomIM; orchestrator: ImOrchestrator }
  | { kind: 'dingtalk'; im: DingTalkIM; orchestrator: ImOrchestrator }
  | { kind: 'discord'; im: DiscordIM; orchestrator: ImOrchestrator };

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

interface LiveInstance {
  record: BotImConnectionRecord;
  transport: BotImTransportInstance;
  offStatus: () => void;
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

const ASYNC_CONNECT_SETTLE_MS = 15_000;

let deps: BotImConnectionRuntimeDeps | null = null;
const instances = new Map<string, LiveInstance>();
let ipcRegistered = false;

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

function statusOf(transport: BotImTransportInstance | undefined): IMStatus {
  return transport?.im.getStatus() ?? { kind: 'idle' };
}

function routingIdentityOf(transport: BotImTransportInstance, status: IMStatus): string | null {
  if (status.kind !== 'connected') return null;
  if (transport.kind === 'discord') return transport.im.botContextId || null;
  return status.appId || null;
}

function identityOf(transport: BotImTransportInstance | undefined): BotImConnectionView['identity'] {
  if (!transport) return { username: null, ownerUserId: null };
  switch (transport.kind) {
    case 'telegram': {
      const state = transport.im.getConfigState();
      return { username: state.botUsername ?? null, ownerUserId: state.ownerUserId ?? null };
    }
    case 'feishu':
      return { username: null, ownerUserId: transport.im.getOwnerOpenId() };
    case 'imessage':
    case 'wecom':
    case 'dingtalk':
      return { username: null, ownerUserId: transport.im.getOwnerUserId() || null };
    case 'discord': {
      const status = transport.im.getStatus();
      return {
        username: status.kind === 'connected' ? status.appId || null : null,
        ownerUserId: transport.im.getOwnerUserId() || null,
      };
    }
  }
}

function toView(record: BotImConnectionRecord): BotImConnectionView {
  const transport = instances.get(record.id)?.transport;
  return { ...record, status: statusOf(transport), identity: identityOf(transport),
    ...(transport?.kind === 'imessage' ? { health: transport.im.health() } : {}) };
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
  const transport = requireDeps().create(record);
  const offStatus = transport.im.onStatusChange((status) => {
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

async function releaseInstance(live: LiveInstance): Promise<void> {
  live.offStatus();
  try {
    await live.transport.im.dispose();
  } catch (err) {
    log.warn(`bot im connection ${live.record.id}: dispose failed: ${String(err)}`);
  }
  live.transport.orchestrator.unregister();
  instances.delete(live.record.id);
}

export async function startBotImConnections(): Promise<void> {
  if (!deps) return;
  await Promise.all(listBotImConnections().map(async (record) => {
    if (instances.has(record.id)) return;
    try {
      const live = instantiate(record);
      await live.transport.im.init();
    } catch (err) {
      log.error(`bot im connection ${record.id} (${record.channel}) start failed: ${String(err)}`);
    }
  }));
}

export async function stopBotImConnections(): Promise<void> {
  for (const live of [...instances.values()]) await releaseInstance(live);
}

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

function assertNoDuplicateIdentity(input: BotImConnectionAddInput, ignoreSettings: boolean): void {
  const value = identityValueOf(input);
  const fromSettings = ignoreSettings ? null : settingsIdentityValueOf(requireDeps().settingsIdentity(), input.channel);
  const sameAsSettings = fromSettings !== null && fromSettings === value;
  const sameAsOther = findBotImConnectionByIdentity(input.channel, value) !== null;
  if (sameAsSettings || sameAsOther) {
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
  const status = await readBotProfileStatus(input.botId);
  if (status === null) throwIpcError('NOT_FOUND', 'BOT_NOT_FOUND');
  if (status !== 'active') throwIpcError('PRECONDITION_FAILED', `BOT_INACTIVE: ${status}`);
  assertNoDuplicateIdentity(input, options.adoptingSettingsBot === true);
}

function awaitSettledStatus(
  im: Pick<BotImTransportInstance['im'], 'getStatus' | 'onStatusChange'>,
  timeoutMs: number,
): Promise<IMStatus> {
  const settled = (status: IMStatus) => status.kind !== 'connecting' && status.kind !== 'idle';
  const current = im.getStatus();
  if (settled(current)) return Promise.resolve(current);
  return new Promise<IMStatus>((resolve) => {
    let done = false;
    const finish = (status: IMStatus) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off();
      resolve(status);
    };
    const off = im.onStatusChange((status) => {
      if (settled(status)) finish(status);
    });
    const timer = setTimeout(() => finish(im.getStatus()), timeoutMs);
    const now = im.getStatus();
    if (settled(now)) finish(now);
  });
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

function describeStatusFailure(status: IMStatus): string {
  if (status.kind === 'error') return status.code ? `${status.code}: ${status.reason}` : status.reason;
  if (status.kind === 'conflict') return 'conflict';
  return status.kind;
}

let addQueue: Promise<unknown> = Promise.resolve();

export function addBotImConnection(
  input: BotImConnectionAddInput,
  options: BotImConnectionAddOptions = {},
): Promise<BotImConnectionAddResult> {
  const run = addQueue.then(() => addBotImConnectionNow(input, options));
  addQueue = run.catch(() => undefined);
  return run;
}

async function addBotImConnectionNow(
  input: BotImConnectionAddInput,
  options: BotImConnectionAddOptions,
): Promise<BotImConnectionAddResult> {
  assertDesktopImWritable(input.channel);
  if (options.shouldProceed && !options.shouldProceed()) {
    throw throwIpcError('PRECONDITION_FAILED', 'CANCELLED');
  }
  await assertBotImConnectionAddable(input, options);

  let record = await addBotImConnectionRecord({
    botId: input.botId,
    channel: input.channel,
    ...(input.channel === 'feishu' ? { service: input.service } : {}),
  });
  const groupActivation = input.channel === 'telegram' ? options.groupActivation : undefined;
  if (groupActivation && Object.keys(groupActivation).length > 0) {
    record = (await updateBotImConnectionRecord(record.id, { groupActivation })) ?? record;
  }
  let live: LiveInstance;
  try {
    if (input.channel === 'imessage') {
      record = (await updateBotImConnectionRecord(record.id, { botContextId: `imessage-${record.id}` })) ?? record;
    }
    live = instantiate(record);
  } catch (err) {
    await removeBotImConnectionRecord(record.id);
    throw err;
  }
  const carriedOwner = options.ownerUserId?.trim() || '';

  const rollback = async (reason: string): Promise<never> => {
    if (live.transport.kind === 'imessage') await live.transport.im.clearCredentials();
    await releaseInstance(live);
    purgeSecrets(record);
    await removeBotImConnectionRecord(record.id);
    broadcastBotImConnectionsChanged();
    return throwIpcError('PRECONDITION_FAILED', `CONNECT_FAILED: ${reason}`);
  };

  if (options.shouldProceed && !options.shouldProceed()) return rollback('CANCELLED');

  const transport = live.transport;
  if (transport.kind !== input.channel) return rollback('channel mismatch');
  try {
    switch (transport.kind) {
      case 'imessage': {
        if (input.channel !== 'imessage') return rollback('channel mismatch');
        await transport.im.saveCredentials(input);
        break;
      }
      case 'telegram': {
        if (input.channel !== 'telegram') return rollback('channel mismatch');
        const state = await transport.im.setConfig({ token: input.token, ownerUserId: input.ownerUserId });
        const failed = state.saveErrorStatus ?? (state.status.kind === 'connected' ? null : state.status);
        if (failed) return rollback(state.saveTimedOut ? BOT_IM_CONNECT_TIMEOUT_REASON : describeStatusFailure(failed));
        break;
      }
      case 'feishu': {
        if (input.channel !== 'feishu') return rollback('channel mismatch');
        const { verdict } = await transport.im.saveCredentials({
          appId: input.appId,
          appSecret: input.appSecret,
          service: input.service as BotImFeishuService,
          ...(carriedOwner ? { ownerOpenId: carriedOwner } : {}),
        });
        if (verdict !== 'connected' && verdict !== 'pending') return rollback(verdict);
        break;
      }
      case 'wecom': {
        if (input.channel !== 'wecom') return rollback('channel mismatch');
        const state = await transport.im.setConfig({ botId: input.wecomBotId, secret: input.secret });
        if (state.saveErrorStatus) return rollback(describeStatusFailure(state.saveErrorStatus));
        const settled = await awaitSettledStatus(transport.im, ASYNC_CONNECT_SETTLE_MS);
        if (settled.kind === 'error' || settled.kind === 'conflict') return rollback(describeStatusFailure(settled));
        if (carriedOwner && !transport.im.presetOwnerUserId(carriedOwner)) return rollback('secret-unavailable');
        break;
      }
      case 'dingtalk': {
        if (input.channel !== 'dingtalk') return rollback('channel mismatch');
        await transport.im.saveCredentials({ appKey: input.appKey, appSecret: input.appSecret });
        const status = transport.im.getStatus();
        if (status.kind === 'error' || status.kind === 'conflict') return rollback(describeStatusFailure(status));
        if (carriedOwner && !transport.im.presetOwnerUserId(carriedOwner)) return rollback('secret-unavailable');
        break;
      }
      case 'discord': {
        if (input.channel !== 'discord') return rollback('channel mismatch');
        const state = await transport.im.setConfig({ token: input.token, ownerUserId: input.ownerUserId });
        const failed = state.saveErrorStatus ?? (state.status.kind === 'connected' ? null : state.status);
        if (failed) return rollback(describeStatusFailure(failed));
        break;
      }
    }
  } catch (err) {
    return rollback(err instanceof Error ? err.message : String(err));
  }
  if (
    options.rejectConflictWithinMs &&
    options.rejectConflictWithinMs > 0 &&
    (await awaitConflict(live.transport.im, options.rejectConflictWithinMs))
  ) {
    return rollback('conflict');
  }

  const connected = live.transport.im.getStatus();
  const routingIdentity = routingIdentityOf(live.transport, connected);
  if (routingIdentity && live.record.botContextId !== routingIdentity) {
    const next = await updateBotImConnectionRecord(record.id, { botContextId: routingIdentity });
    if (next) live.record = next;
  }
  log.info(
    `bot im connection ${record.id} (${record.channel}) added for bot=...${record.botId.slice(-8)} status=${connected.kind}`,
  );
  broadcastBotImConnectionsChanged();
  const list = buildBotImConnectionListPayload();
  const view = list.connections.find((item) => item.id === record.id) ?? toView(live.record);
  return { ...list, connection: view };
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

export function getBotIMessageConfig(id: string) {
  const record = readBotImConnection(id);
  if (!record || record.channel !== 'imessage') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  try {
    const raw = ownerScopedImSecrets.read(`${secretKeyPrefixFor(id)}bluebubbles-config`);
    return parseBlueBubblesConfig(JSON.parse(raw ?? 'null'));
  } catch { throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_CONFIG_MISSING'); }
}

export async function updateBotIMessageConfig(id: string, input: unknown): Promise<BotImConnectionListPayload> {
  const connection = readBotImConnection(id);
  if (!connection || connection.channel !== 'imessage') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  return withBotProfileLocks([connection.botId], () => {
    const run = addQueue.then(async () => {
      const record = readBotImConnection(id);
      if (!record || record.channel !== 'imessage' || record.botId !== connection.botId) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      if (await readBotProfileStatus(record.botId) !== 'active') throwIpcError('PRECONDITION_FAILED', 'BOT_INACTIVE');
      const previous = getBotIMessageConfig(id);
      const p = (input ?? {}) as Record<string, unknown>;
      let config: ReturnType<typeof parseBlueBubblesConfig>;
      try {
        config = parseBlueBubblesConfig({ ...p, groupAliases: previous.groupAliases });
        if (p.mentionAddress === undefined && previous.mentionAddress &&
          config.serverUrl === previous.serverUrl && config.ownerAddress === previous.ownerAddress) {
          config.mentionAddress = previous.mentionAddress;
        }
        if (p.selfAccountAddresses === undefined && previous.selfAccountAddresses &&
          config.serverUrl === previous.serverUrl && config.ownerAddress === previous.ownerAddress) {
          config.selfAccountAddresses = Object.fromEntries(Object.entries(previous.selfAccountAddresses)
            .filter(([chat]) => config.chatGuids.includes(chat)));
        }
        if (p.password !== undefined && (typeof p.password !== 'string' || p.password.length > 4096)) throw new Error();
      } catch { throwIpcError('INVALID_PARAMS', 'BLUEBUBBLES_INVALID_CONFIG'); }
      const duplicate = findBotImConnectionByIdentity('imessage', config.serverUrl);
      if (duplicate && duplicate.id !== id) throwIpcError('PRECONDITION_FAILED', IDENTITY_IN_USE_CODE.imessage);
      const live = instances.get(id) ?? instantiate(record);
      if (live.transport.kind !== 'imessage') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      try { await live.transport.im.updateCredentials({ ...config, password: p.password as string | undefined }); }
      catch { throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_UPDATE_FAILED'); }
      finally { broadcastBotImConnectionsChanged(); }
      return buildBotImConnectionListPayload();
    });
    addQueue = run.catch(() => undefined);
    return run;
  });
}

export async function listBotImConnectionGroups(id: string): Promise<BotImConnectionGroupsPayload> {
  const record = readBotImConnection(id);
  if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const transport = instances.get(id)?.transport;
  const groups = transport?.kind === 'imessage'
    ? transport.im.listChats().filter(chat => transport.im.isGroup(chat.guid)).map(chat => ({ chatId: chat.guid, chatName: chat.displayName ?? null }))
    : record.botContextId ? await requireDeps().listKnownGroups(record) : [];
  return {
    connectionId: id,
    groups: groups.map((group) => ({
      chatId: group.chatId,
      chatName: group.chatName,
      activation: (transport?.kind === 'imessage' && authorizedIMessageRoute(record, group.chatId, transport.im.groupAuthorization(group.chatId))?.replyMode)
        || record.groupActivation?.[group.chatId] || 'mention',
    })),
  };
}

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
  const record = readBotImConnection(id);
  if (!record || record.channel !== 'discord') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const transport = instances.get(id)?.transport;
  const live = transport?.kind === 'discord' ? transport.im : null;
  return {
    connectionId: id,
    accessVersion: BOT_IM_DISCORD_ACCESS_VERSION,
    online: live?.getStatus().kind === 'connected',
    guilds: live ? live.listGuilds() : [],
    access: record.discordChannelAccess ?? { channels: [] },
  };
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

export async function removeBotImConnection(id: string): Promise<BotImConnectionRemoveResult> {
  const record = readBotImConnection(id);
  if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  assertDesktopImWritable(record.channel);
  const live = instances.get(id);
  const deliveryDirectory = record.channel === 'imessage' ? directDeliveryDirectory(id) : undefined;
  let archivedSessionIds: string[] = [];
  if (record.botContextId) {
    try {
      archivedSessionIds = await archiveBotChannelLanes({
        routeKeyPrefix: companionConnectionRouteKeyPrefix(record.channel, record.botContextId),
      });
    } catch (err) {
      log.warn(`bot im connection ${id}: archive lanes failed: ${String(err)}`);
    }
  }
  if (live) {
    for (const sessionId of archivedSessionIds) {
      try {
        await live.transport.orchestrator.turnRunner.disposeOneSession(sessionId);
      } catch (err) {
        log.warn(`bot im connection ${id}: dispose lane ${sessionId} failed: ${String(err)}`);
      }
    }
    try {
      await live.transport.orchestrator.disposeAllSessions();
    } catch (err) {
      log.warn(`bot im connection ${id}: disposeAllSessions failed: ${String(err)}`);
    }
    try {
      const transport = live.transport;
      if (transport.kind === 'telegram' || transport.kind === 'discord') await transport.im.disconnect();
      else await transport.im.clearCredentials();
    } catch (err) {
      log.warn(`bot im connection ${id}: disconnect failed: ${String(err)}`);
    }
    await releaseInstance(live);
  }
  if (deliveryDirectory) clearDirectDeliveries(deliveryDirectory);
  purgeSecrets(record);
  await removeBotImConnectionRecord(id);
  log.info(`bot im connection ${id} (${record.channel}) removed archivedLanes=${archivedSessionIds.length}`);
  broadcastBotImConnectionsChanged();
  return { ...buildBotImConnectionListPayload(), archivedSessionIds };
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

export function parseBotImConnectionAddInput(payload: unknown): BotImConnectionAddInput {
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  if (typeof p.botId !== 'string' || !p.botId.trim()) throwIpcError('INVALID_PARAMS', 'botId is required');
  if (!isBotImChannel(p.channel)) throwIpcError('INVALID_PARAMS', 'channel is invalid');
  const botId = p.botId.trim();
  if (p.channel === 'imessage') {
    try {
      const config = parseBlueBubblesConfig(p);
      if (typeof p.password !== 'string' || !p.password || p.password.length > 4096) throw new Error('invalid password');
      return { botId, channel: 'imessage', ...config, password: p.password };
    } catch { throwIpcError('INVALID_PARAMS', 'BLUEBUBBLES_INVALID_CONFIG'); }
  }
  if (p.channel === 'telegram') {
    const token = typeof p.token === 'string' ? p.token.trim() : '';
    const ownerUserId = typeof p.ownerUserId === 'string' ? p.ownerUserId.trim() : '';
    if (!/^\d{6,20}:[A-Za-z0-9_-]{20,}$/.test(token)) throwIpcError('INVALID_PARAMS', 'token is invalid');
    if (!/^\d{1,20}$/.test(ownerUserId)) throwIpcError('INVALID_PARAMS', 'ownerUserId is invalid');
    return { botId, channel: 'telegram', token, ownerUserId };
  }
  if (p.channel === 'feishu') {
    const appId = typeof p.appId === 'string' ? p.appId.trim() : '';
    const appSecret = typeof p.appSecret === 'string' ? p.appSecret.trim() : '';
    const service: BotImFeishuService = p.service === 'lark' ? 'lark' : 'feishu';
    if (!appId || appId.length > 128) throwIpcError('INVALID_PARAMS', 'appId is invalid');
    if (!appSecret || appSecret.length > 512) throwIpcError('INVALID_PARAMS', 'appSecret is invalid');
    return { botId, channel: 'feishu', appId, appSecret, service };
  }
  if (p.channel === 'wecom') {
    const wecomBotId = typeof p.wecomBotId === 'string' ? p.wecomBotId.trim() : '';
    const secret = typeof p.secret === 'string' ? p.secret.trim() : '';
    if (!wecomBotId || wecomBotId.length > 128) throwIpcError('INVALID_PARAMS', 'wecomBotId is invalid');
    if (!secret || secret.length > 512) throwIpcError('INVALID_PARAMS', 'secret is invalid');
    return { botId, channel: 'wecom', wecomBotId, secret };
  }
  if (p.channel === 'dingtalk') {
    const appKey = typeof p.appKey === 'string' ? p.appKey.trim() : '';
    const appSecret = typeof p.appSecret === 'string' ? p.appSecret.trim() : '';
    if (!appKey || appKey.length > 256) throwIpcError('INVALID_PARAMS', 'appKey is invalid');
    if (!appSecret || appSecret.length > 512) throwIpcError('INVALID_PARAMS', 'appSecret is invalid');
    return { botId, channel: 'dingtalk', appKey, appSecret };
  }
  const token = typeof p.token === 'string' ? p.token.trim() : '';
  const ownerUserId = typeof p.ownerUserId === 'string' ? p.ownerUserId.trim() : '';
  if (!token || token.length > 256 || /\s/.test(token)) throwIpcError('INVALID_PARAMS', 'token is invalid');
  if (!/^\d{1,20}$/.test(ownerUserId)) throwIpcError('INVALID_PARAMS', 'ownerUserId is invalid');
  return { botId, channel: 'discord', token, ownerUserId };
}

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
