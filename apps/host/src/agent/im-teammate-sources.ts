import { isDeepStrictEqual } from 'node:util';
import {
  isBotImConnectionId, listBotImConnections, personalFeishuReply, readBotImConnection, secretKeyPrefixFor, setBotImConnectionDiscordChannelAccess,
  addBotImConnectionRecord,
  authorizedIMessageRoute,
  removeBotImConnectionRecord,
  setBotImConnectionGroupActivation,
  updateBotImConnectionRecord,
} from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import type { BotImConnectionAddPorts } from '../../../desktop/src/main/im/shared/botImConnectionAddCore.js';

import { getImOrchestrator } from '../../../desktop/src/main/im/shared/orchestrator.js';
import type { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { parseBlueBubblesConfig, BLUEBUBBLES_SECRET_KEYS, requestFeishuAppRegistration, pollFeishuAppRegistration,
  requestWecomAppRegistration, pollWecomAppRegistration } from '@cindy/im';
import { createBotImConnectionAdd } from '../../../desktop/src/main/im/shared/botImConnectionAddCore.js';
import {
  connectionViewOf, discordChannelsViewOf, removeConnection, type BotImTransportInstance, type ConnectionRemovalDeps,
} from '../../../desktop/src/main/im/shared/botImConnectionCore.js';
import { directDeliveryDirectory, clearDirectDeliveries } from '../../../desktop/src/main/im/imessage/directDelivery.js';
import { listTelegramKnownGroups } from '../../../desktop/src/main/im/telegram/groupWindow.js';
import { withBotProfileLocks } from '../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { WecomRegistrationPorts } from '../../../desktop/src/main/im/shared/botImWecomRegistrationCore.js';
import type { HostTeammateConnections } from '../assembly/im-personal.js';
import {
  isBotImGroupChatId, type BotImChannel, type BotImConnectionGroupsPayload, type BotImConnectionListPayload, type BotImConnectionRecord,
} from '../../../desktop/src/shared/botImConnection.js';
import { captureImOwnerDatabase } from './im-personal-sources.js';

export function createTeammateAddLedger(assertWritable: () => void, assertOriginalWriter: () => void):
Pick<BotImConnectionAddPorts, 'addRecord' | 'updateRecord' | 'removeRecord'> {
  return {
    addRecord: input => addBotImConnectionRecord(input, { assertWritable }),
    updateRecord: (id, patch) => updateBotImConnectionRecord(id, patch, assertWritable),
    removeRecord: id => removeBotImConnectionRecord(id, assertOriginalWriter),
  };
}

const keys: Record<BotImChannel, readonly string[]> = {
  imessage: BLUEBUBBLES_SECRET_KEYS,
  telegram: ['telegram-bot-token', 'telegram-owner-user-id', 'telegram-bot-runtime-active', 'telegram-updates-offset', 'telegram-bot-offline'],
  feishu: ['feishu_bot_app_id', 'feishu_bot_app_secret', 'feishu_bot_service', 'feishu_bot_owner_open_id', 'feishu_bot_lifecycle_announcement', 'feishu_bot_topic_roots'],
  discord: ['discord-bot-token', 'discord-owner-user-id', 'discord-bot-runtime-active', 'discord-bot-lifecycle-announcement'],
  wecom: ['wecom-bot-id', 'wecom-bot-secret', 'wecom-owner-user-id'],
  dingtalk: ['dingtalk-bot-app-key', 'dingtalk-bot-app-secret', 'dingtalk-bot-owner-user-id'],
};

export interface TeammateRuntime {
  captureCurrent?(): () => void;
  captureRollback?(): () => void;
  live: BotImConnectionAddPorts['live'];
  liveCommitted?: BotImConnectionAddPorts['live'];
  instantiate(record: Parameters<BotImConnectionAddPorts['instantiate']>[0], assertWrite: () => void): ReturnType<BotImConnectionAddPorts['instantiate']>;
  release(id: string, transport: NonNullable<ReturnType<BotImConnectionAddPorts['live']>>): Promise<void>;
  readSecret(key: string): string | null;
  removeSecret(key: string, assertWritable?: () => void): void;
  broadcast(): void;
  broadcastCommitted?(payload: BotImConnectionListPayload): void;
  postForm: Parameters<typeof requestFeishuAppRegistration>[0];
  getJson: Parameters<typeof requestWecomAppRegistration>[0];
  feishuStatus: HostTeammateConnections['feishuRegistration']['onStatus'];
  wecomStatus: WecomRegistrationPorts['onStatus'];
}

export interface GroupActivationInput {
  readonly id: string;
  readonly chatId: string;
  readonly mode: 'mention' | 'always';
}

export function readGroupActivationInput(payload: unknown): GroupActivationInput {
  const p = (payload ?? {}) as { id?: unknown; chatId?: unknown; mode?: unknown };
  if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
  if (!isBotImGroupChatId(p.chatId)) throwIpcError('INVALID_PARAMS', 'chatId is invalid');
  return { id: p.id, chatId: p.chatId, mode: p.mode === 'always' ? 'always' : 'mention' };
}

export async function commitGroupActivation(input: GroupActivationInput, transport: BotImTransportInstance,
  beforeCommit: () => void): Promise<BotImConnectionRecord> {
  const authorization = transport.kind === 'imessage' ? transport.im.groupAuthorization(input.chatId) : null;
  beforeCommit();
  const row = await setBotImConnectionGroupActivation(input.id, input.chatId, input.mode, authorization, beforeCommit);
  if (!row) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const stored = readBotImConnection(input.id);
  const persisted = stored && (authorizedIMessageRoute(stored, input.chatId, authorization)?.replyMode
    ?? stored.groupActivation?.[input.chatId] ?? 'mention');
  if (!stored || persisted !== input.mode) throwIpcError('PRECONDITION_FAILED', 'IM_CONNECTION_CHANGED');
  return stored;
}

let connectionQueue: Promise<unknown> = Promise.resolve();

export function serializeTeammateChange<T>(run: () => Promise<T>) {
  const next = connectionQueue.then(run);
  connectionQueue = next.catch(() => undefined);
  return next;
}

export function withConnectionBotLock<T>(id: unknown, run: () => Promise<T>) {
  const botId = isBotImConnectionId(id) ? readBotImConnection(id)?.botId : null;
  return withBotProfileLocks(botId ? [botId] : [], run);
}

export function createTeammateSources(runtime: TeammateRuntime, assertWrite: () => void, assertWriter: () => void, assertDelivery = assertWriter) {
  const account = captureImOwnerDatabase();
  const check = () => { assertDelivery(); account.assertOwner(); };
  const write = () => { check(); assertWrite(); };
  const valid = (guard: () => void) => { try { guard(); return true; } catch { return false; } };
  const log = createLogger('host:teammate-im');
  const ledger = createTeammateAddLedger(write, assertWriter);
  const listPayload = () => {
    check();
    const reply = personalFeishuReply();
    return {
      connections: listBotImConnections().map(record => connectionViewOf(record, runtime.live(record.id))),
      ...(reply ? { personalFeishuReply: reply } : {}),
    };
  };
  const broadcast = () => { if (valid(check)) runtime.broadcast(); };
  const purgeSecrets: ConnectionRemovalDeps['purgeSecrets'] = record => {
    for (const key of keys[record.channel]) { check(); runtime.removeSecret(secretKeyPrefixFor(record.id) + key); }
  };
  const connections: BotImConnectionAddPorts = {
    ...ledger, listPayload, broadcast, purgeSecrets, assertWritable: write, readBotStatus: account.readBotStatus,
    identityInUse(channel, value, ignoreSettings) {
      write();
      const key = channel === 'imessage' ? 'bluebubbles-origin' : keys[channel][0];
      if (!ignoreSettings && channel !== 'imessage' && runtime.readSecret(key)?.trim() === value) return true;
      return listBotImConnections().some(row => row.channel === channel && runtime.readSecret(secretKeyPrefixFor(row.id) + key) === value);
    },
    readRecord: id => { check(); return readBotImConnection(id); },
    live: id => { check(); return runtime.live(id); },
    instantiate: record => { write(); return runtime.instantiate(record, write); },
    instantiateMissing: false,
    async release(id) {
      check();
      const transport = runtime.live(id);
      if (transport) await runtime.release(id, transport);
    },
    readSecret: key => { check(); return runtime.readSecret(key); },
    secretKeyPrefix: secretKeyPrefixFor,
    listKnownGroups: row => row.channel === 'telegram' && row.botContextId ? listTelegramKnownGroups(row.botContextId) : Promise.resolve([]),
    withBotLock: (_id, run) => run(),
  };
  const removal: ConnectionRemovalDeps = {
    log, listPayload, read: connections.readRecord, assertCurrent: write, assertWritable: write, assertCommittedOwner: check,
    directDeliveryDirectory, clearDirectDeliveries, purgeSecrets, broadcastChanged: broadcast,
    live(id) {
      const transport = connections.live(id);
      return transport && { transport, release: async () => {
        check();
        if (runtime.live(id) === transport) await runtime.release(id, transport);
      } };
    },
    archiveLanes: async routeKeyPrefix => {
      write();
      const result = await account.client.tx<{ archivedSessionIds: string[] }>('bots.archiveChannelLanes', {
        routeKey: null, routeKeyPrefix, now: Date.now(),
      }, undefined, write);
      check();
      return result.archivedSessionIds;
    },
    removeRecord: async id => {
      const result = await removeBotImConnectionRecord(id, write);
      check();
      if (!result) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      return result;
    },
  };
  const core = createBotImConnectionAdd(connections);
  const registration = {
    log, readBotStatus: account.readBotStatus,
    isOwnerBoundaryPending: () => !valid(write),
    isCommittedOwner: () => valid(check),
    addConnection: (input: Parameters<typeof core.add>[0], options: Parameters<typeof core.add>[1]) =>
      serializeTeammateChange(() => {
        write();
        let committed = false;
        const live = runtime.captureCurrent?.();
        const rollback = runtime.captureRollback?.();
        const postCommit = live ? () => { account.assertOwner(); live(); } : write;
        const rollbackGuard = rollback && live ? () => { rollback(); postCommit(); } : assertWriter;
        const committedListPayload = () => {
          check();
          const reply = personalFeishuReply();
          const lookup = runtime.liveCommitted ?? runtime.live;
          return {
            connections: listBotImConnections().map(record => connectionViewOf(record, lookup(record.id))),
            ...(reply ? { personalFeishuReply: reply } : {}),
          };
        };
        const add = createBotImConnectionAdd({
          ...connections,
          listPayload: () => (committed ? committedListPayload() : listPayload()),
          removeRecord: id => removeBotImConnectionRecord(id, rollbackGuard),
          broadcast: () => {
            if (committed) {
              if (!valid(check)) return;
              if (runtime.broadcastCommitted) runtime.broadcastCommitted(committedListPayload());
              else runtime.broadcast();
              return;
            }
            if (valid(rollbackGuard)) runtime.broadcast();
          },
          purgeSecrets(record) {
            for (const key of keys[record.channel]) {
              rollbackGuard();
              runtime.removeSecret(secretKeyPrefixFor(record.id) + key, rollback && live ? rollbackGuard : undefined);
            }
          },
          async release(id) {
            rollbackGuard();
            const transport = runtime.live(id);
            if (transport) await runtime.release(id, transport);
          },
          instantiate(record) {
            write();
            return runtime.instantiate(record, live ? () => (committed ? postCommit() : write()) : write);
          },
        });
        return add.add(input, {
          ...options,
          assertCurrent: write,
          assertCommittedOwner() { check(); committed = true; },
          canRollback: () => valid(rollbackGuard),
        });
      }),
    removeConnection: (id: string) => serializeTeammateChange(() => {
      const rollback = runtime.captureRollback?.();
      const live = runtime.captureCurrent?.();
      const guard = rollback && live ? () => { rollback(); account.assertOwner(); live(); } : assertWriter;
      return removeConnection({
        ...removal,
        assertCurrent: guard,
        assertWritable: guard,
        assertCommittedOwner: guard,
        live(target) {
          guard();
          const transport = runtime.live(target);
          return transport && { transport, release: async () => {
            guard();
            if (runtime.live(target) === transport) await runtime.release(target, transport);
          } };
        },
        archiveLanes: async routeKeyPrefix => {
          guard();
          const result = await account.client.tx<{ archivedSessionIds: string[] }>('bots.archiveChannelLanes', {
            routeKey: null, routeKeyPrefix, now: Date.now(),
          }, undefined, guard);
          guard();
          return result.archivedSessionIds;
        },
        purgeSecrets(record) {
          for (const key of keys[record.channel]) {
            guard();
            runtime.removeSecret(secretKeyPrefixFor(record.id) + key, rollback && live ? guard : undefined);
          }
        },
        broadcastChanged: () => { if (valid(guard)) runtime.broadcast(); },
        removeRecord: target => removeBotImConnectionRecord(target, guard),
      }, id);
    }),
  };
  const personal: HostTeammateConnections = {
    listPayload, removal,
    async setDiscordAccess(id, access) {
      write();
      const original = readBotImConnection(id);
      if (original?.channel !== 'discord') throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      const lookup = runtime.live;
      const notify = runtime.broadcast;
      if (typeof lookup !== 'function' || typeof notify !== 'function')
        throwIpcError('PRECONDITION_FAILED', 'Discord runtime unavailable');
      const live = lookup.call(runtime, id);
      if (live?.kind !== 'discord')
        throwIpcError('PRECONDITION_FAILED', 'Discord connection unavailable');
      const snapshot = structuredClone(discordChannelsViewOf(id, original, live));
      const beforeCommit = () => {
        write();
        if (runtime.live !== lookup || runtime.broadcast !== notify || lookup.call(runtime, id) !== live
          || !isDeepStrictEqual(readBotImConnection(id), original))
          throwIpcError('PRECONDITION_FAILED', 'Discord connection changed');
      };
      beforeCommit();
      const row = await setBotImConnectionDiscordChannelAccess(id, access, beforeCommit);
      check();
      if (!row) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      const receipt = { ...snapshot, access: row.discordChannelAccess ?? { channels: [] } };
      try {
        await notify.call(runtime);
      } catch {
        log.warn('Discord channel access committed but the connection change could not be broadcast');
      }
      check();
      return receipt;
    },
    feishuRegistration: {
      ...registration, activeOwnerKey: () => account.ownerKey,
      request: service => { write(); return requestFeishuAppRegistration(runtime.postForm, service); },
      poll: (brand, code, interval) => { write(); return pollFeishuAppRegistration(runtime.postForm, brand, code, interval); },
      onStatus: status => { if (valid(status.status === 'success' ? check : write)) runtime.feishuStatus(status); },
    },
  };
  const wecom: WecomRegistrationPorts = {
    ...registration, assertWritable: write, ownerKey: () => account.ownerKey,
    request: () => { write(); return requestWecomAppRegistration(runtime.getJson); },
    poll: code => { write(); return pollWecomAppRegistration(runtime.getJson, code); },
    onStatus: (owner, status) => { if (valid(status.status === 'success' ? check : write) && owner.split('\u0000')[0] === account.ownerKey) runtime.wecomStatus(owner, status); },
  };
  const groupActivation = async (input: GroupActivationInput, guard: () => void): Promise<BotImConnectionGroupsPayload> => {
    write();
    guard();
    const record = readBotImConnection(input.id);
    if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
    const transport = runtime.live(input.id);
    if (!transport || transport.kind !== record.channel) throwIpcError('PRECONDITION_FAILED', 'IM_CONNECTION_NOT_LIVE');
    await commitGroupActivation(input, transport, () => {
      write();
      guard();
      if (runtime.live(input.id) !== transport || !isDeepStrictEqual(readBotImConnection(input.id), record))
        throwIpcError('PRECONDITION_FAILED', 'IM_CONNECTION_CHANGED');
    });
    check();
    broadcast();
    return core.listGroups(input.id, () => { check(); guard(); });
  };
  return { connections, personal, wecom, groupActivation };
}

export const regionalLiveOperations: ReadonlySet<string> = new Set([
  'botImConnection:list-discord-channels', 'botImConnection:list-groups',
  'botImConnection:get-imessage-config', 'botImConnection:update-imessage-config', 'botImConnection:set-group-activation',
]);

type RegionalRead = Pick<ReturnType<typeof createOwnerScopedImSecretStore>, 'revision' | 'secrets'>;

export function readRegionalIMessageConfig(store: Pick<RegionalRead['secrets'], 'readResult'>, key: string) {
  const result = store.readResult?.(key);
  if (!result || result.kind === 'error') throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_SECRET_UNAVAILABLE');
  if (result.kind === 'missing') throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_CONFIG_MISSING');
  try { return parseBlueBubblesConfig(JSON.parse(result.value)); }
  catch { throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_INVALID_CONFIG'); }
}

export function captureRegionalLive(name: string, payload: unknown, runtime: TeammateRuntime,
  store: RegionalRead, write: () => void, deliver: () => void) {
  write();
  const { id, config } = (payload ?? {}) as { id?: string; config?: unknown };
  if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'Invalid connection id');
  const target = name === 'botImConnection:set-group-activation' ? readGroupActivationInput(payload) : null;
  const record = readBotImConnection(id);
  const discord = name === 'botImConnection:list-discord-channels';
  const groups = name === 'botImConnection:list-groups';
  const edit = name === 'botImConnection:update-imessage-config';
  if (!record || (discord ? record.channel !== 'discord' : !groups && !target && record.channel !== 'imessage'))
    throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  let expected: BotImConnectionRecord = record;
  const original = runtime.live(id);
  if (!original || original.kind !== record.channel)
    throwIpcError('PRECONDITION_FAILED', 'IM_CONNECTION_NOT_LIVE');
  const changed = (): never => throwIpcError('PRECONDITION_FAILED', 'IM_CONNECTION_CHANGED');
  const account = captureImOwnerDatabase();
  const key = secretKeyPrefixFor(id) + 'bluebubbles-config';
  const version = () => {
    try { return discord || groups || target ? null : store.revision(key); }
    catch { throwIpcError('PRECONDITION_FAILED', 'BLUEBUBBLES_SECRET_UNAVAILABLE'); }
  };
  const readConfig = () => readRegionalIMessageConfig(store.secrets, key);
  let revision = version();
  let saving = false, superseded = false;
  let published: string | undefined;
  const identity = () => {
    deliver();
    account.assertOwner();
    const current = readBotImConnection(id);
    if (!current || current.channel !== record.channel || current.botId !== record.botId || current.createdAt !== record.createdAt ||
        getImOrchestrator(record.channel + '#' + id)?.adapter !== original.orchestrator.adapter) changed();
    if (!saving && !isDeepStrictEqual(current, expected)) changed();
    if (discord || groups) {
      if (original.im.getStatus().kind !== 'connected') throwIpcError('PRECONDITION_FAILED', 'IM_CONNECTION_OFFLINE');
      if (original.kind === 'telegram' && (!record.botContextId || original.im.botContextId !== record.botContextId)) changed();
    }
  };
  const check = () => {
    write();
    identity();
    if (superseded || runtime.live(id) !== original || (!saving && revision !== version())) changed();
  };
  const receipt = () => { identity(); if (revision !== version()) changed(); };
  check();
  const previous = revision === null ? null : readConfig();
  const input = structuredClone(config);
  const { connections } = createTeammateSources(runtime, check, check, identity);
  const core = createBotImConnectionAdd(connections);
  return {
    receipt,
    beforeSave() {
      check();
      const now = version();
      if (now && now !== revision) published ??= now;
      return () => {
        if (version() !== now) superseded = true;
        check();
        saving = true;
      };
    },
    async run() {
      const refresh = () => { expected = readBotImConnection(id) ?? changed(); };
      refresh();
      check();
      if (discord) return core.listDiscordChannels(id);
      if (groups) return core.listGroups(id, receipt);
      if (target) return serializeTeammateChange(async () => {
        refresh();
        check();
        expected = await commitGroupActivation(target, original, check);
        try { runtime.broadcast(); } catch { identity(); }
        return core.listGroups(id, receipt);
      });
      if (!edit) return previous;
      return withConnectionBotLock(id, () => serializeTeammateChange(async () => {
        refresh();
        check();
        const live = new Map(listBotImConnections().map(row => [row.id, runtime.live(row.id)]));
        const update = createBotImConnectionAdd({ ...connections,
          broadcast() {
            try { runtime.broadcast(); } catch { identity(); }
          },
          listPayload() {
            const reply = personalFeishuReply();
            return { connections: listBotImConnections().map(row => connectionViewOf(row, live.get(row.id))),
              ...(reply ? { personalFeishuReply: reply } : {}) };
          },
        });
        return update.updateIMessageConfig(id, input, check, () => {
          identity();
          const actual = readConfig();
          const expected = parseBlueBubblesConfig({ ...input as object, groupAliases: previous!.groupAliases });
          if (Object.entries(expected).some(([key, value]) =>
            !isDeepStrictEqual(actual[key as keyof typeof actual], value))) changed();
          revision = published ?? changed();
          receipt();
        });
      }));
    },
  };
}
