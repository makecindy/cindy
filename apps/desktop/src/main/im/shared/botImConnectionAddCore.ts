import { parseBlueBubblesConfig, type IMStatus } from '@cindy/im';

import { runOutsideDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { runOutsideTaskActionContext } from '../../maker-ipc/taskActionAuthorization.js';
import { throwIpcError } from '../../utils/ipcValidate';
import { createIpcError } from '../../../shared/ipc-errors';
import {
  BOT_IM_CONNECT_TIMEOUT_REASON,
  type BotImChannel,
  type BotImConnectionAddInput,
  type BotImConnectionAddResult,
  type BotImConnectionGroupsPayload,
  type BotImConnectionListPayload,
  type BotImConnectionRecord,
  type BotImDiscordChannelsPayload,
  type BotImFeishuService,
} from '../../../shared/botImConnection';
import { connectionViewOf, discordChannelsViewOf, routingIdentityOf, type BotImTransportInstance } from './botImConnectionCore';
import { authorizedIMessageRoute, isBotImChannel, type updateBotImConnectionRecord } from './botImConnectionStore';

const IDENTITY_IN_USE: Record<BotImChannel, string> = {
  imessage: 'APP_IN_USE: this BlueBubbles server is already connected on this computer',
  telegram: 'TOKEN_IN_USE: this Telegram bot is already connected on this computer',
  feishu: 'APP_IN_USE: this Feishu app is already connected on this computer',
  wecom: 'APP_IN_USE: this WeCom bot is already connected on this computer',
  dingtalk: 'APP_IN_USE: this DingTalk app is already connected on this computer',
  discord: 'TOKEN_IN_USE: this Discord bot is already connected on this computer',
};
const ASYNC_CONNECT_SETTLE_MS = 15_000;

export interface BotImConnectionAddOptions {
  adoptingSettingsBot?: boolean;
  ownerUserId?: string;
  groupActivation?: Record<string, 'always'>;
  shouldProceed?: () => boolean;
  assertCurrent?: () => void;
  canRollback?: () => boolean;
  assertCommittedOwner?: () => void;
}

const noCheck = () => {};
const held = (check: () => void) => {
  try { check(); return true; } catch { return false; }
};

export interface BotImConnectionAddPorts {
  assertWritable(channel: BotImChannel): void;
  readBotStatus(botId: string): Promise<string | null>;
  identityInUse(channel: BotImChannel, value: string, ignoreSettings: boolean): boolean;
  addRecord(input: { botId: string; channel: BotImChannel; service?: BotImFeishuService }): Promise<BotImConnectionRecord>;
  updateRecord: typeof updateBotImConnectionRecord;
  removeRecord(id: string): Promise<unknown>;
  readRecord(id: string): BotImConnectionRecord | null;
  live(id: string): BotImTransportInstance | undefined;
  instantiate(record: BotImConnectionRecord): BotImTransportInstance;
  release(id: string): Promise<void>;
  purgeSecrets(record: BotImConnectionRecord): void;
  readSecret(key: string): string | null;
  secretKeyPrefix(id: string): string;
  listKnownGroups(record: BotImConnectionRecord): Promise<Array<{ chatId: string; chatName: string | null }>>;
  withBotLock<T>(botId: string, run: () => Promise<T>): Promise<T>;
  instantiateMissing: boolean;
  broadcast(): void;
  listPayload(): BotImConnectionListPayload;
  settleMs?: number;
}

export function parseBotImConnectionAddInput(payload: unknown): BotImConnectionAddInput {
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  if (typeof p.botId !== 'string' || !p.botId.trim()) throwIpcError('INVALID_PARAMS', 'botId is required');
  if (!isBotImChannel(p.channel)) throwIpcError('INVALID_PARAMS', 'channel is invalid');
  const botId = p.botId.trim();
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  if (p.channel === 'imessage') {
    try {
      const config = parseBlueBubblesConfig(p);
      if (typeof p.password !== 'string' || !p.password || p.password.length > 4096) throw new Error('invalid password');
      return { botId, channel: 'imessage', ...config, password: p.password };
    } catch { throwIpcError('INVALID_PARAMS', 'BLUEBUBBLES_INVALID_CONFIG'); }
  }
  if (p.channel === 'telegram') {
    const token = text(p.token), ownerUserId = text(p.ownerUserId);
    if (!/^\d{6,20}:[A-Za-z0-9_-]{20,}$/.test(token)) throwIpcError('INVALID_PARAMS', 'token is invalid');
    if (!/^\d{1,20}$/.test(ownerUserId)) throwIpcError('INVALID_PARAMS', 'ownerUserId is invalid');
    return { botId, channel: 'telegram', token, ownerUserId };
  }
  if (p.channel === 'feishu') {
    const appId = text(p.appId), appSecret = text(p.appSecret);
    const service: BotImFeishuService = p.service === 'lark' ? 'lark' : 'feishu';
    if (!appId || appId.length > 128) throwIpcError('INVALID_PARAMS', 'appId is invalid');
    if (!appSecret || appSecret.length > 512) throwIpcError('INVALID_PARAMS', 'appSecret is invalid');
    return { botId, channel: 'feishu', appId, appSecret, service };
  }
  if (p.channel === 'wecom') {
    const wecomBotId = text(p.wecomBotId), secret = text(p.secret);
    if (!wecomBotId || wecomBotId.length > 128) throwIpcError('INVALID_PARAMS', 'wecomBotId is invalid');
    if (!secret || secret.length > 512) throwIpcError('INVALID_PARAMS', 'secret is invalid');
    return { botId, channel: 'wecom', wecomBotId, secret };
  }
  if (p.channel === 'dingtalk') {
    const appKey = text(p.appKey), appSecret = text(p.appSecret);
    if (!appKey || appKey.length > 256) throwIpcError('INVALID_PARAMS', 'appKey is invalid');
    if (!appSecret || appSecret.length > 512) throwIpcError('INVALID_PARAMS', 'appSecret is invalid');
    return { botId, channel: 'dingtalk', appKey, appSecret };
  }
  const token = text(p.token), ownerUserId = text(p.ownerUserId);
  if (!token || token.length > 256 || /\s/.test(token)) throwIpcError('INVALID_PARAMS', 'token is invalid');
  if (!/^\d{1,20}$/.test(ownerUserId)) throwIpcError('INVALID_PARAMS', 'ownerUserId is invalid');
  return { botId, channel: 'discord', token, ownerUserId };
}

function identityValueOf(input: BotImConnectionAddInput): string {
  switch (input.channel) {
    case 'imessage': return input.serverUrl;
    case 'feishu': return input.appId;
    case 'wecom': return input.wecomBotId;
    case 'dingtalk': return input.appKey;
    default: return input.token;
  }
}

function statusFailure(status: IMStatus): string {
  if (status.kind === 'error') return status.code ? `${status.code}: ${status.reason}` : status.reason;
  return status.kind;
}

function awaitSettled(im: BotImTransportInstance['im'], timeoutMs: number): Promise<IMStatus> {
  const settled = (status: IMStatus) => status.kind !== 'connecting' && status.kind !== 'idle';
  if (settled(im.getStatus())) return Promise.resolve(im.getStatus());
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); off(); resolve(im.getStatus()); };
    const off = im.onStatusChange(status => { if (settled(status)) finish(); });
    const timer = setTimeout(finish, timeoutMs);
  });
}

async function configure(transport: BotImTransportInstance, input: BotImConnectionAddInput, owner: string, settleMs: number, check: () => void): Promise<string | null> {
  if (transport.kind !== input.channel) return 'channel mismatch';
  if (transport.kind === 'imessage' && input.channel === 'imessage') {
    await transport.im.saveCredentials(input);
  } else if (transport.kind === 'telegram' && input.channel === 'telegram') {
    const state = await transport.im.setConfig({ token: input.token, ownerUserId: input.ownerUserId });
    const failed = state.saveErrorStatus ?? (state.status.kind === 'connected' ? null : state.status);
    if (failed) return state.saveTimedOut ? BOT_IM_CONNECT_TIMEOUT_REASON : statusFailure(failed);
  } else if (transport.kind === 'discord' && input.channel === 'discord') {
    const state = await transport.im.setConfig({ token: input.token, ownerUserId: input.ownerUserId });
    const failed = state.saveErrorStatus ?? (state.status.kind === 'connected' ? null : state.status);
    if (failed) return statusFailure(failed);
  } else if (transport.kind === 'feishu' && input.channel === 'feishu') {
    const { verdict } = await transport.im.saveCredentials({ appId: input.appId, appSecret: input.appSecret,
      service: input.service, ...(owner ? { ownerOpenId: owner } : {}) });
    if (verdict !== 'connected' && verdict !== 'pending') return verdict;
  } else if (transport.kind === 'wecom' && input.channel === 'wecom') {
    const state = await transport.im.setConfig({ botId: input.wecomBotId, secret: input.secret });
    if (state.saveErrorStatus) return statusFailure(state.saveErrorStatus);
    const settled = await awaitSettled(transport.im, settleMs);
    if (settled.kind === 'error' || settled.kind === 'conflict') return statusFailure(settled);
    check();
    if (owner && !transport.im.presetOwnerUserId(owner)) return 'secret-unavailable';
  } else if (transport.kind === 'dingtalk' && input.channel === 'dingtalk') {
    await transport.im.saveCredentials({ appKey: input.appKey, appSecret: input.appSecret });
    const status = transport.im.getStatus();
    if (status.kind === 'error' || status.kind === 'conflict') return statusFailure(status);
    check();
    if (owner && !transport.im.presetOwnerUserId(owner)) return 'secret-unavailable';
  }
  return null;
}

export function createBotImConnectionAdd(ports: BotImConnectionAddPorts) {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run);
    queue = next.catch(() => undefined);
    return next;
  };

  async function addNow(input: BotImConnectionAddInput, options: BotImConnectionAddOptions): Promise<BotImConnectionAddResult> {
    const check = () => {
      ports.assertWritable(input.channel);
      (options.assertCurrent ?? noCheck)();
      if (options.shouldProceed && !options.shouldProceed()) throwIpcError('PRECONDITION_FAILED', 'CANCELLED');
    };
    check();
    const status = await ports.readBotStatus(input.botId);
    if (status === null) throwIpcError('NOT_FOUND', 'BOT_NOT_FOUND');
    if (status !== 'active') throwIpcError('PRECONDITION_FAILED', `BOT_INACTIVE: ${status}`);
    if (ports.identityInUse(input.channel, identityValueOf(input), options.adoptingSettingsBot === true))
      throwIpcError('PRECONDITION_FAILED', IDENTITY_IN_USE[input.channel]);
    check();
    let record = await ports.addRecord({ botId: input.botId, channel: input.channel, ...(input.channel === 'feishu' ? { service: input.service } : {}) });
    const discard = async (error: unknown): Promise<never> => {
      if (options.canRollback && !options.canRollback()) throw error;
      await ports.removeRecord(record.id);
      ports.broadcast();
      throw error;
    };
    let transport: BotImTransportInstance;
    try {
      const groupActivation = input.channel === 'telegram' ? options.groupActivation : undefined;
      if (groupActivation && Object.keys(groupActivation).length > 0) {
        check();
        record = (await ports.updateRecord(record.id, { groupActivation })) ?? record;
      }
      if (input.channel === 'imessage') {
        check();
        record = (await ports.updateRecord(record.id, { botContextId: `imessage-${record.id}` })) ?? record;
      }
      check();
      transport = runOutsideTaskActionContext(() =>
        runOutsideDeviceLinkInvokeContext(() => ports.instantiate(record)));
    } catch (error) {
      return discard(error);
    }
    const rollback = async (reason: string | null, error?: unknown): Promise<never> => {
      const failed = error ?? createIpcError('PRECONDITION_FAILED', `CONNECT_FAILED: ${reason}`);
      const assertRollback = () => { if (options.canRollback && !options.canRollback()) throw failed; };
      assertRollback();
      if (transport.kind === 'imessage') {
        await transport.im.clearCredentials(assertRollback).catch(() => undefined);
        assertRollback();
      }
      await ports.release(record.id);
      assertRollback();
      ports.purgeSecrets(record);
      return discard(failed);
    };
    try { check(); } catch (error) { await ports.release(record.id); return discard(error); }
    let failure: string | null;
    try {
      failure = await runOutsideTaskActionContext(() =>
        runOutsideDeviceLinkInvokeContext(() =>
          configure(transport, input, options.ownerUserId?.trim() ?? '', ports.settleMs ?? ASYNC_CONNECT_SETTLE_MS, check)));
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (failure) return rollback(failure);
    try { check(); } catch (error) { return rollback(null, error); }
    const connected = transport.im.getStatus();
    const routingIdentity = routingIdentityOf(transport, connected);
    if (routingIdentity && record.botContextId !== routingIdentity) {
      try {
        record = (await ports.updateRecord(record.id, { botContextId: routingIdentity })) ?? record;
      } catch (error) {
        return rollback(null, error);
      }
    }
    if (options.assertCommittedOwner) options.assertCommittedOwner();
    else {
      try { check(); } catch (error) { return rollback(null, error); }
    }
    ports.broadcast();
    const list = ports.listPayload();
    return { ...list, connection: list.connections.find(item => item.id === record.id) ?? connectionViewOf(record, transport) };
  }

  function readIMessageConfig(id: string) {
    const record = ports.readRecord(id);
    if (!record || record.channel !== 'imessage') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    try {
      return parseBlueBubblesConfig(JSON.parse(ports.readSecret(`${ports.secretKeyPrefix(id)}bluebubbles-config`) ?? 'null'));
    } catch { throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_CONFIG_MISSING'); }
  }

  async function updateIMessageConfig(id: string, input: unknown, assertCurrent: () => void = noCheck,
    assertCommittedOwner: () => void = assertCurrent): Promise<BotImConnectionListPayload> {
    assertCurrent();
    const connection = ports.readRecord(id);
    if (!connection || connection.channel !== 'imessage') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    return ports.withBotLock(connection.botId, () => serial(async () => {
      assertCurrent();
      const record = ports.readRecord(id);
      if (!record || record.channel !== 'imessage' || record.botId !== connection.botId) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      if (await ports.readBotStatus(record.botId) !== 'active') throwIpcError('PRECONDITION_FAILED', 'BOT_INACTIVE');
      const previous = readIMessageConfig(id);
      const p = (input ?? {}) as Record<string, unknown>;
      let config: ReturnType<typeof parseBlueBubblesConfig>;
      try {
        config = parseBlueBubblesConfig({ ...p, groupAliases: previous.groupAliases });
        const sameServer = config.serverUrl === previous.serverUrl && config.ownerAddress === previous.ownerAddress;
        if (p.mentionAddress === undefined && previous.mentionAddress && sameServer) config.mentionAddress = previous.mentionAddress;
        if (p.selfAccountAddresses === undefined && previous.selfAccountAddresses && sameServer)
          config.selfAccountAddresses = Object.fromEntries(Object.entries(previous.selfAccountAddresses).filter(([chat]) => config.chatGuids.includes(chat)));
        if (p.password !== undefined && (typeof p.password !== 'string' || p.password.length > 4096)) throw new Error();
      } catch { throwIpcError('INVALID_PARAMS', 'BLUEBUBBLES_INVALID_CONFIG'); }
      if (ports.identityInUse('imessage', config.serverUrl, true) && previous.serverUrl !== config.serverUrl)
        throwIpcError('PRECONDITION_FAILED', IDENTITY_IN_USE.imessage);
      const existing = ports.live(id);
      if (!existing && !ports.instantiateMissing) throwIpcError('UNSUPPORTED_CAPABILITY', 'This iMessage connection is running on another process');
      const live = existing ?? runOutsideTaskActionContext(() =>
        runOutsideDeviceLinkInvokeContext(() => ports.instantiate(record)));
      if (live.kind !== 'imessage') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      assertCurrent();
      try {
        await runOutsideTaskActionContext(() =>
          runOutsideDeviceLinkInvokeContext(() =>
            live.im.updateCredentials({ ...config, password: p.password as string | undefined }, assertCurrent)));
      }
      catch {
        if (live.im.getStatus().kind === 'idle' && held(assertCurrent)) {
          await runOutsideTaskActionContext(() =>
            runOutsideDeviceLinkInvokeContext(() => live.im.init())).catch(() => undefined);
        }
        assertCurrent();
        throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_UPDATE_FAILED');
      } finally { ports.broadcast(); }
      assertCommittedOwner();
      return ports.listPayload();
    }));
  }

  async function listGroups(id: string, assertCurrent: () => void = noCheck): Promise<BotImConnectionGroupsPayload> {
    const record = ports.readRecord(id);
    if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    const transport = ports.live(id);
    const im = transport?.kind === 'imessage' ? transport.im : null;
    const groups = im
      ? im.listChats().filter(chat => im.isGroup(chat.guid)).map(chat => ({ chatId: chat.guid, chatName: chat.displayName ?? null }))
      : record.botContextId ? await ports.listKnownGroups(record) : [];
    assertCurrent();
    return {
      connectionId: id,
      groups: groups.map(group => ({ chatId: group.chatId, chatName: group.chatName,
        activation: (im && authorizedIMessageRoute(record, group.chatId, im.groupAuthorization(group.chatId))?.replyMode)
          || record.groupActivation?.[group.chatId] || 'mention' })),
    };
  }

  return {
    add: (input: BotImConnectionAddInput, options: BotImConnectionAddOptions = {}) => serial(() => addNow(input, options)),
    getIMessageConfig: readIMessageConfig,
    updateIMessageConfig,
    listGroups,
    listDiscordChannels: (id: string): BotImDiscordChannelsPayload => discordChannelsViewOf(id, ports.readRecord(id), ports.live(id)),
  };
}
