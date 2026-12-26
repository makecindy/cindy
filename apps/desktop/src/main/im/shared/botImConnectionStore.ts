import { randomBytes } from 'node:crypto';

import { normalizeDiscordChannelAccess } from '@cindy/im';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { desktopMakerLogger } from '../../maker-host/logger-adapter.js';
import { createOverrideSettingsFile, OverrideSettingsError } from '../../maker-host/override-settings-file.js';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';
import { discordFinalTextGrantStamp, discordGrantHash, discordGrantTarget, discordGrantTargets, discordGrantValue, reconcileDiscordFinalTextGrants, type DiscordFinalTextGrants } from '../discord/authorizationGrants';
import {
  BOT_IM_CHANNELS,
  PERSONAL_FEISHU_CONNECTION_ID,
  type FeishuReplySettings,
  type FeishuReplySettingInput,
  isBotImGroupChatId,
  type BotImChannel,
  type BotImConnectionRecord,
  type BotImDiscordChannelAccess,
  type BotImFeishuService,
  type BotImTaskArchiveActivity,
} from '../../../shared/botImConnection.js';

const log = desktopMakerLogger.child('bot-im-connection-store');

export function isBotImChannel(value: unknown): value is BotImChannel {
  return typeof value === 'string' && (BOT_IM_CHANNELS as readonly string[]).includes(value);
}

interface BotImConnectionDocument {
  personalFeishuReply?: FeishuReplySettings;
  connections: Record<string, Omit<BotImConnectionRecord, 'id'>>;
  discordFinalTextGrants?: DiscordFinalTextGrants;
}

const ID_PATTERN = /^[a-f0-9]{12}$/;

export function isBotImConnectionId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

export function secretKeyPrefixFor(id: string): string {
  return `bot-im-${id}-`;
}

function normalizeService(value: unknown): BotImFeishuService | undefined {
  return value === 'lark' ? 'lark' : value === 'feishu' ? 'feishu' : undefined;
}

function normalizeFeishuReply(raw: unknown): FeishuReplySettings | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const reply: FeishuReplySettings = {};
  if ('reactions' in raw && raw.reactions === false) reply.reactions = false;
  if ('progressCard' in raw && raw.progressCard === false) reply.progressCard = false;
  return Object.keys(reply).length ? reply : undefined;
}

function normalizeRecord(id: string, raw: unknown): Omit<BotImConnectionRecord, 'id'> | null {
  if (!isBotImConnectionId(id)) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.botId !== 'string' || !r.botId.trim() || r.botId.length > 256) return null;
  if (!isBotImChannel(r.channel)) return null;
  const createdAt =
    typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0;
  const service = r.channel === 'feishu' ? (normalizeService(r.service) ?? 'feishu') : undefined;
  const botContextId =
    typeof r.botContextId === 'string' && r.botContextId.trim() && r.botContextId.length <= 256
      ? r.botContextId
      : null;
  const groupActivation = normalizeGroupActivation(r.groupActivation);
  const iMessageGroupRoutes = r.channel === 'imessage' && r.iMessageGroupRoutes && typeof r.iMessageGroupRoutes === 'object'
    ? Object.fromEntries(Object.entries(r.iMessageGroupRoutes).filter(([chat, route]) =>
        /^(?:iMessage|any);\+;[^\r\n]{1,480}$/.test(chat)
        && route && typeof route.botId === 'string' && route.botId.length > 0 && route.botId.length <= 256
        && typeof route.revision === 'string' && ID_PATTERN.test(route.revision)
        && typeof route.authorization === 'string' && /^[0-9a-f]{64}$/.test(route.authorization))
      .map(([chat, route]) => [chat, { botId: route.botId, revision: route.revision, authorization: route.authorization,
        replyMode: route.replyMode === 'always' ? 'always' as const : 'mention' as const }])) : {};
  const discordChannelAccess = r.channel === 'discord' ? normalizeDiscordAccess(r.discordChannelAccess) : undefined;
  const feishuReply = r.channel === 'feishu' ? normalizeFeishuReply(r.feishuReply) : undefined;
  const archivedTaskRows = normalizeArchivedTaskRows(r.archivedTaskRows);
  const archivedTaskActivity = normalizeArchivedTaskActivity(r.archivedTaskActivity, archivedTaskRows);
  return {
    botId: r.botId,
    channel: r.channel,
    createdAt,
    ...(service ? { service } : {}),
    ...(Object.keys(iMessageGroupRoutes).length ? { iMessageGroupRoutes } : {}),
    botContextId,
    ...(groupActivation ? { groupActivation } : {}),
    ...(discordChannelAccess ? { discordChannelAccess } : {}),
    ...(feishuReply ? { feishuReply } : {}),
    ...(archivedTaskRows ? { archivedTaskRows } : {}),
    ...(archivedTaskActivity ? { archivedTaskActivity } : {}),
  };
}

function normalizeArchivedTaskRows(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rows = Object.fromEntries(Object.entries(raw).filter(([id, at]) =>
    /^[A-Za-z0-9_.:-]{1,200}$/.test(id) && typeof at === 'number' && Number.isFinite(at) && at >= 0,
  )) as Record<string, number>;
  return Object.keys(rows).length ? rows : undefined;
}

function normalizeArchivedTaskActivity(
  raw: unknown,
  cutoffs: Record<string, number> | undefined,
): Record<string, BotImTaskArchiveActivity> | undefined {
  if (!cutoffs || !raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries: [string, BotImTaskArchiveActivity][] = [];
  for (const [id, value] of Object.entries(raw)) {
    if (!Object.hasOwn(cutoffs, id) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const activity = value as Record<string, unknown>;
    if (typeof activity.generation !== 'string' || !ID_PATTERN.test(activity.generation)) continue;
    if (activity.messageId !== null && (typeof activity.messageId !== 'string'
      || !activity.messageId.trim() || activity.messageId.length > 256)) continue;
    entries.push([id, { messageId: activity.messageId as string | null, generation: activity.generation }]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function archivedCutoff(record: Pick<BotImConnectionRecord, 'archivedTaskRows'>, id: string): number | undefined {
  return record.archivedTaskRows && Object.hasOwn(record.archivedTaskRows, id) ? record.archivedTaskRows[id] : undefined;
}

function archivedActivity(record: Pick<BotImConnectionRecord, 'archivedTaskActivity'>, id: string): BotImTaskArchiveActivity | undefined {
  return record.archivedTaskActivity && Object.hasOwn(record.archivedTaskActivity, id) ? record.archivedTaskActivity[id] : undefined;
}

function sameArchiveActivity(left: BotImTaskArchiveActivity | undefined, right: BotImTaskArchiveActivity | undefined): boolean {
  return left?.messageId === right?.messageId && left?.generation === right?.generation;
}

function normalizeGroupActivation(raw: unknown): Record<string, 'always'> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, 'always'> = {};
  for (const [chatId, mode] of Object.entries(raw as Record<string, unknown>)) {
    if (isBotImGroupChatId(chatId) && mode === 'always') out[chatId] = 'always';
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeDiscordAccess(raw: unknown): BotImDiscordChannelAccess | undefined {
  const access = normalizeDiscordChannelAccess(raw);
  return access.channels.length > 0 || (access.guilds?.length ?? 0) > 0 ? access : undefined;
}

function normalizeDocument(raw: unknown): BotImConnectionDocument {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawConnections =
    r.connections && typeof r.connections === 'object' && !Array.isArray(r.connections)
      ? (r.connections as Record<string, unknown>)
      : {};
  const connections: BotImConnectionDocument['connections'] = {};
  for (const [id, value] of Object.entries(rawConnections)) {
    const record = normalizeRecord(id, value);
    if (record) connections[id] = record;
  }
  const keys = Object.entries(connections).flatMap(([id, record]) => record.channel === 'discord'
    ? discordGrantTargets(record.discordChannelAccess ?? { channels: [] }).map(target => `${id}:${target}`) : []);
  const grants = reconcileDiscordFinalTextGrants(r.discordFinalTextGrants as DiscordFinalTextGrants | undefined, keys,
    key => connectionGrantValue(connections, key));
  return { connections, discordFinalTextGrants: grants, personalFeishuReply: normalizeFeishuReply(r.personalFeishuReply) };
}

function connectionGrantValue(connections: BotImConnectionDocument['connections'], key: string): string {
  const [id, target] = key.split(':');
  const record = connections[id];
  if (!record || record.channel !== 'discord') return discordGrantHash('missing');
  const binding = discordGrantHash(JSON.stringify([id, record.botId, record.channel, record.createdAt]));
  return discordGrantValue(record.discordChannelAccess ?? { channels: [] }, target, binding);
}

const file = createOverrideSettingsFile<BotImConnectionDocument>({
  filePath: () => ownerScopedImUserDataPath('bot-im-connections.json'),
  defaults: () => ({ connections: {} }),
  normalize: normalizeDocument,
  mergeOverrides: ({ next, overrides }) => ({ ...overrides, connections: next.connections,
    personalFeishuReply: next.personalFeishuReply,
    ...(Object.keys(next.discordFinalTextGrants!.targets).length ? { discordFinalTextGrants: next.discordFinalTextGrants } : {}) }),
  log,
  label: 'bot-im-connections',
  scopeKey: activeOwnerScopeKey,
  maxBytes: 256 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  logReadErrorDetails: false,
});

function readDocument(): BotImConnectionDocument {
  file.invalidateIfChanged();
  return file.read();
}

export function assertBotImConnectionsReadable(options?: { ignoreMalformed?: boolean }): void {
  file.invalidateIfChanged();
  if (file.isUnreadable(options)) {
    throw new Error('bot-im-connections settings file is unreadable');
  }
}

export function isBotImConnectionsUnreadableError(error: unknown): boolean {
  if (error instanceof OverrideSettingsError && error.code === 'UNREADABLE') return true;
  return error instanceof Error && error.message.startsWith('bot-im-connections settings file is unreadable');
}

function connectionsFromDocument(document: BotImConnectionDocument): BotImConnectionRecord[] {
  return Object.entries(document.connections)
    .map(([id, record]) => ({ id, ...record }))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export function listBotImConnections(): BotImConnectionRecord[] {
  return connectionsFromDocument(readDocument());
}

export function readBotImConnection(id: string): BotImConnectionRecord | null {
  if (!isBotImConnectionId(id)) return null;
  const record = readDocument().connections[id];
  return record ? { id, ...record } : null;
}

export function botDiscordFinalTextAuthorization(id: string, lane: string): string {
  const document = readDocument();
  const record = document.connections[id];
  const target = discordGrantTarget(record?.discordChannelAccess ?? { channels: [] }, lane);
  const key = `${id}:${target}`;
  const value = connectionGrantValue(document.connections, key);
  return discordFinalTextGrantStamp(document.discordFinalTextGrants ?? reconcileDiscordFinalTextGrants(undefined, [], () => value), key, value);
}

export function listBotImConnectionsForBot(botId: string): BotImConnectionRecord[] {
  return listBotImConnections().filter((record) => record.botId === botId);
}

export function listBotImConnectionsForBotStrict(
  botId: string,
  options?: { ignoreMalformed?: boolean },
): BotImConnectionRecord[] {
  assertBotImConnectionsReadable(options);
  return connectionsFromDocument(file.read()).filter((record) => record.botId === botId);
}

export async function addBotImConnectionRecord(
  input: { botId: string; channel: BotImChannel; service?: BotImFeishuService },
  deps: { now?: () => number; id?: () => string; assertWritable?: () => void } = {},
): Promise<BotImConnectionRecord> {
  const id = (deps.id ?? (() => randomBytes(6).toString('hex')))();
  if (!isBotImConnectionId(id)) throw new Error(`invalid bot im connection id: ${id}`);
  const record: Omit<BotImConnectionRecord, 'id'> = {
    botId: input.botId,
    channel: input.channel,
    createdAt: (deps.now ?? Date.now)(),
    ...(input.channel === 'feishu' ? { service: input.service ?? 'feishu' } : {}),
    botContextId: null,
  };
  await file.updateAtomic(
    (current) => ({ connections: { ...current.value.connections, [id]: record } }),
    { preserveDefaults: true, assertWritable: deps.assertWritable },
  );
  return { id, ...record };
}

export function authorizedIMessageRoute(record: Pick<BotImConnectionRecord, 'iMessageGroupRoutes'> | null, chat: string,
  authorization: string | null) {
  const route = record?.iMessageGroupRoutes?.[chat];
  return route?.authorization === authorization ? route : undefined;
}

export async function removeDelegatedIMessageGroups(botId: string): Promise<void> {
  assertBotImConnectionsReadable({ ignoreMalformed: true });
  if (!connectionsFromDocument(file.read()).some(row => Object.values(row.iMessageGroupRoutes ?? {}).some(route => route.botId === botId))) return;
  await file.updateAtomic(({ value }) => {
    const connections = { ...value.connections };
    for (const [id, row] of Object.entries(connections)) {
      if (row.iMessageGroupRoutes) connections[id] = { ...row, iMessageGroupRoutes:
        Object.fromEntries(Object.entries(row.iMessageGroupRoutes).filter(([, route]) => route.botId !== botId)) };
    }
    return { connections };
  }, { preserveDefaults: true });
}

export async function claimIMessageGroup(id: string, chat: string, botId: string, revision: string,
  mode: 'mention' | 'always', authorization: string, assertCurrent: () => void, detachPrevious: () => void): Promise<void> {
  await file.updateAtomic(current => {
    assertCurrent();
    const existing = current.value.connections[id];
    if (existing?.channel !== 'imessage') throw new Error('CONNECTION_CHANGED');
    const route = authorizedIMessageRoute(existing, chat, authorization);
    const previousMode = route?.replyMode ?? existing.groupActivation?.[chat] ?? 'mention';
    if ((route?.botId ?? existing.botId) === botId && mode === previousMode) return null;
    if (`${authorization}.${route?.revision ?? id}.${previousMode}` !== revision) throw new Error('GROUP_ROUTE_CHANGED');
    if ((route?.botId ?? existing.botId) !== botId) detachPrevious();
    return { ...current.value, connections: { ...current.value.connections, [id]: {
      ...existing, iMessageGroupRoutes: { ...existing.iMessageGroupRoutes,
        [chat]: { botId, revision: randomBytes(6).toString('hex'), authorization, replyMode: mode } },
    } } };
  }, { preserveDefaults: true });
}

export async function updateBotImConnectionRecord(
  id: string,
  patch: Partial<Pick<BotImConnectionRecord, 'botContextId' | 'groupActivation' | 'discordChannelAccess'>>,
  assertWritable?: () => void,
): Promise<BotImConnectionRecord | null> {
  if (!isBotImConnectionId(id)) return null;
  let next: BotImConnectionRecord | null = null;
  await file.updateAtomic(
    (current) => {
      const existing = current.value.connections[id];
      if (!existing) return current.value;
      const merged = { ...existing, ...patch };
      next = { id, ...merged };
      return { connections: { ...current.value.connections, [id]: merged } };
    },
    { preserveDefaults: true, assertWritable },
  );
  return next;
}

const MAX_ARCHIVED_TASK_ROWS = 512;
const MAX_ARCHIVED_TASK_BYTES = 64 * 1024;

function assertArchiveCapacity(connections: BotImConnectionDocument['connections']): void {
  const count = Object.values(connections).reduce((sum, record) => sum + Object.keys(record.archivedTaskRows ?? {}).length, 0);
  const withoutArchives = Object.fromEntries(Object.entries(connections).map(([id, record]) => [id, {
    ...record, archivedTaskRows: undefined, archivedTaskActivity: undefined,
  }]));
  const archiveBytes = Buffer.byteLength(JSON.stringify({ connections }, null, 2), 'utf8')
    - Buffer.byteLength(JSON.stringify({ connections: withoutArchives }, null, 2), 'utf8');
  if (count > MAX_ARCHIVED_TASK_ROWS || archiveBytes > MAX_ARCHIVED_TASK_BYTES) {
    throw new Error('ARCHIVE_CAPACITY_REACHED');
  }
}

export interface BotImTaskArchiveCleanup {
  connection: BotImConnectionRecord;
  cutoffs: Readonly<Record<string, number>>;
}

export async function archiveBotImTaskRow(
  expected: BotImConnectionRecord,
  sessionId: string,
  reclaimable: readonly BotImTaskArchiveCleanup[] = [],
  activity?: BotImTaskArchiveActivity,
  assertWritable?: () => void,
): Promise<BotImConnectionRecord | null> {
  const owner = activeOwnerScopeKey();
  let next: BotImConnectionRecord | null = null;
  await file.updateAtomic((current) => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('OWNER_CHANGED');
    assertWritable?.();
    const existing = current.value.connections[expected.id];
    if (!existing || existing.botId !== expected.botId || existing.channel !== expected.channel || existing.botContextId !== expected.botContextId) return current.value;
    if (activity && (archivedCutoff(existing, sessionId) !== archivedCutoff(expected, sessionId)
      || !sameArchiveActivity(archivedActivity(existing, sessionId), archivedActivity(expected, sessionId)))) {
      next = { id: expected.id, ...existing };
      return current.value;
    }
    const connections = { ...current.value.connections };
    for (const { connection, cutoffs } of reclaimable) {
      const source = connections[connection.id];
      if (!source || source.botId !== connection.botId || source.channel !== connection.channel || source.botContextId !== connection.botContextId) continue;
      const archivedTaskRows = { ...source.archivedTaskRows };
      const archivedTaskActivity = { ...source.archivedTaskActivity };
      for (const [id, observedCutoff] of Object.entries(cutoffs)) {
        if (archivedCutoff(source, id) === observedCutoff
          && sameArchiveActivity(archivedActivity(source, id), archivedActivity(connection, id))) {
          delete archivedTaskRows[id];
          delete archivedTaskActivity[id];
        }
      }
      connections[connection.id] = {
        ...source, archivedTaskRows,
        archivedTaskActivity: Object.keys(archivedTaskActivity).length ? archivedTaskActivity : undefined,
      };
    }
    const target = connections[expected.id];
    const archivedTaskActivity = activity
      ? { ...target.archivedTaskActivity, [sessionId]: activity }
      : { ...target.archivedTaskActivity };
    if (!activity) delete archivedTaskActivity[sessionId];
    const merged = {
      ...target,
      archivedTaskRows: { ...target.archivedTaskRows, [sessionId]: Date.now() },
      archivedTaskActivity: Object.keys(archivedTaskActivity).length ? archivedTaskActivity : undefined,
    };
    connections[expected.id] = merged;
    assertArchiveCapacity(connections);
    next = { id: expected.id, ...merged };
    return { connections };
  }, { preserveDefaults: true, assertWritable });
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('OWNER_CHANGED');
  return next;
}

export async function setBotImConnectionGroupActivation(
  id: string,
  chatId: string,
  mode: 'mention' | 'always',
  authorization?: string | null,
  assertWritable?: () => void,
): Promise<BotImConnectionRecord | null> {
  const document = await file.updateAtomic(({ value }) => {
    const record = value.connections[id];
    if (!record) return null;
    const route = authorizedIMessageRoute(record, chatId, authorization ?? null);
    if (route) {
      if (route.replyMode === mode) return null;
      const routes = { ...record.iMessageGroupRoutes, [chatId]: { ...route, replyMode: mode, revision: randomBytes(6).toString('hex') } };
      return { connections: { ...value.connections, [id]: { ...record, iMessageGroupRoutes: routes } } };
    }
    const next = { ...record.groupActivation };
    if (mode === 'always') next[chatId] = mode;
    else delete next[chatId];
    return { connections: { ...value.connections, [id]: { ...record, groupActivation: next } } };
  }, { preserveDefaults: true, assertWritable });
  return document.connections[id] ? { id, ...document.connections[id] } : null;
}

export async function setBotImConnectionDiscordChannelAccess(
  id: string,
  access: unknown,
  assertWritable?: () => void,
): Promise<BotImConnectionRecord | null> {
  if (!isBotImConnectionId(id)) return null;
  let next: BotImConnectionRecord | null = null;
  await file.updateAtomic(
    (current) => {
      const existing = current.value.connections[id];
      if (!existing || existing.channel !== 'discord') return null;
      const merged = { ...existing, discordChannelAccess: normalizeDiscordAccess(access) };
      next = { id, ...merged };
      return { connections: { ...current.value.connections, [id]: merged } };
    },
    { preserveDefaults: true, assertWritable },
  );
  return next;
}

export function personalFeishuReply(): FeishuReplySettings | undefined {
  return readDocument().personalFeishuReply;
}

export async function setBotImConnectionFeishuReplySetting(
  { id, setting, enabled }: FeishuReplySettingInput,
  assertWritable?: () => void,
): Promise<boolean> {
  if ((setting !== 'progressCard' && setting !== 'reactions') || typeof enabled !== 'boolean') return false;
  const personal = id === PERSONAL_FEISHU_CONNECTION_ID;
  if (!personal && !isBotImConnectionId(id)) return false;
  const result = await file.updateAtomic(({ value }) => {
    const existing = value.connections[id];
    if (!personal && existing?.channel !== 'feishu') return null;
    const current = personal ? value.personalFeishuReply : existing.feishuReply;
    const next = normalizeFeishuReply({ ...current, [setting]: enabled });
    if (personal) return { personalFeishuReply: next };
    return { connections: { ...value.connections, [id]: { ...existing, feishuReply: next } } };
  }, { preserveDefaults: true, assertWritable });
  return personal || result.connections[id]?.channel === 'feishu';
}

export async function removeBotImConnectionRecord(id: string, assertWritable?: () => void): Promise<BotImConnectionRecord | null> {
  if (!isBotImConnectionId(id)) return null;
  let previous: BotImConnectionRecord | null = null;
  await file.updateAtomic(
    (current) => {
      const existing = current.value.connections[id];
      if (!existing) return current.value;
      previous = { id, ...existing };
      const connections = { ...current.value.connections };
      delete connections[id];
      return { connections };
    },
    { preserveDefaults: true, assertWritable },
  );
  return previous;
}
