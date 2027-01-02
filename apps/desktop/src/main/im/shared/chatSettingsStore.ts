import fs from 'node:fs';
import path from 'node:path';

import {
  IM_CHAT_TRANSPORT_MEMBER_CHANNELS,
  isImChatId,
  isImChatMemberLimit,
  isImChatSettingsKey,
  parseImChatRoute,
  type ImChatMemberLimit,
  type ImChatMemberPermission,
  type ImChatRoute,
  type ImChatSettingsChannel,
} from '../../../shared/imChatSettings.js';
import {
  isImDefaultEffort,
  type ImDefaultEffort,
  isImDefaultPermissionMode,
  type ImDefaultPermissionMode,
} from '../../../shared/imDefaultSettings.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { createLogger } from '../../logger.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../utils/atomicWriteFile.js';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';

const log = createLogger('im/chat-settings');
const VERSION = 1;
const BOT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_NAME_LENGTH = 200;
export const MAX_IM_CHAT_SETTINGS = 500;

export interface StoredImChatSettings {
  name: string | null;
  projectDir: string | null;
  route: ImChatRoute | null;
  inheritedEffort?: ImDefaultEffort;
  permissionMode: ImDefaultPermissionMode | null;
  members: boolean | null;
  memberPermission?: 'all';
  membersPaused: boolean;
  memberLimit: ImChatMemberLimit | null;
  memberFullAccessGrant?: string;
  receiveTopicVideos?: true;
}

interface StoredBot {
  groups: Record<string, StoredImChatSettings>;
  seeded?: true;
}

interface StoredDocument {
  version: typeof VERSION;
  bots: Record<string, StoredBot>;
  damaged?: true;
}

export interface ImChatSettingsUpdate {
  projectDir?: string | null;
  route?: ImChatRoute | null;
  inheritedEffort?: ImDefaultEffort;
  permissionMode?: ImDefaultPermissionMode | null;
  members?: boolean | null;
  memberPermission?: ImChatMemberPermission | null;
  membersPaused?: boolean;
  memberLimit?: ImChatMemberLimit | null;
  memberFullAccessGrant?: string | null;
  receiveTopicVideos?: boolean;
}

function fileName(channel: ImChatSettingsChannel): string {
  return channel === 'feishu' ? 'feishu-group-settings.json' : `${channel}-chat-settings.json`;
}

function filePath(channel: ImChatSettingsChannel, rootPath?: string): string {
  return rootPath ? path.join(rootPath, fileName(channel)) : ownerScopedImUserDataPath(fileName(channel));
}

export function imChatSettingsFile(channel: ImChatSettingsChannel, rootPath?: string): string {
  return filePath(channel, rootPath);
}

function emptyDocument(): StoredDocument {
  return { version: VERSION, bots: {} };
}

function hasContent(entry: StoredImChatSettings): boolean {
  return Boolean(
    entry.projectDir
    || entry.route
    || entry.inheritedEffort
    || entry.permissionMode
    || entry.members !== null
    || entry.memberPermission
    || entry.membersPaused
    || entry.memberLimit !== null
    || entry.receiveTopicVideos,
  );
}

function normalizeEntry(raw: unknown): StoredImChatSettings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const entry: StoredImChatSettings = {
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, MAX_NAME_LENGTH) : null,
    projectDir: typeof r.projectDir === 'string' && path.isAbsolute(r.projectDir)
      ? normalizeWorkingDirForStorage(r.projectDir) : null,
    route: r.route === undefined || r.route === null ? null : parseImChatRoute(r.route),
    ...(r.route == null && isImDefaultEffort(r.inheritedEffort) ? { inheritedEffort: r.inheritedEffort } : {}),
    permissionMode: isImDefaultPermissionMode(r.permissionMode) ? r.permissionMode : null,
    ...(r.receiveTopicVideos === true ? { receiveTopicVideos: true } : {}),
    ...(r.members === true && r.memberPermission === 'all' &&
      typeof r.memberFullAccessGrant === 'string' && /^[a-f0-9]{64}\.[a-f0-9]{32}$/.test(r.memberFullAccessGrant)
      ? { memberFullAccessGrant: r.memberFullAccessGrant } : {}),
    members: typeof r.members === 'boolean' ? r.members : null,
    ...(r.memberPermission === 'all' && r.members !== false ? { memberPermission: 'all' as const } : {}),
    membersPaused: r.membersPaused === true && r.members !== false,
    memberLimit: isImChatMemberLimit(r.memberLimit) ? r.memberLimit : null,
  };
  return hasContent(entry) ? entry : null;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
}

function isIntactBot(channel: ImChatSettingsChannel, bot: unknown): boolean {
  return isRecord(bot)
    && (bot.seeded === undefined || typeof bot.seeded === 'boolean')
    && isRecord(bot.groups)
    && Object.entries(bot.groups).every(([chatId, entry]) => isImChatSettingsKey(channel, chatId)
      && isRecord(entry)
      && (entry.members === undefined || entry.members === null || typeof entry.members === 'boolean'));
}

function isIntactDocument(channel: ImChatSettingsChannel, raw: Record<string, unknown>): boolean {
  return raw.version === VERSION
    && raw.damaged === undefined
    && isRecord(raw.bots)
    && Object.entries(raw.bots).every(([botId, bot]) => BOT_ID_RE.test(botId) && isIntactBot(channel, bot));
}

function normalizeDocument(channel: ImChatSettingsChannel, raw: unknown): StoredDocument {
  if (!isRecord(raw)) throw new Error('IM_CHAT_SETTINGS_CORRUPT');
  const bots = raw.bots;
  const doc: StoredDocument = {
    ...emptyDocument(),
    ...(isIntactDocument(channel, raw) ? {} : { damaged: true as const }),
  };
  if (!bots || typeof bots !== 'object' || Array.isArray(bots)) return doc;
  for (const [botId, bot] of Object.entries(bots as Record<string, unknown>)) {
    if (!BOT_ID_RE.test(botId) || !bot || typeof bot !== 'object') continue;
    const groups = (bot as Record<string, unknown>).groups;
    const normalized: Record<string, StoredImChatSettings> = {};
    if (groups && typeof groups === 'object' && !Array.isArray(groups)) {
      for (const [chatId, entry] of Object.entries(groups as Record<string, unknown>)) {
        if (!isImChatSettingsKey(channel, chatId)) continue;
        const value = normalizeEntry(entry);
        if (value) normalized[chatId] = value;
      }
    }
    const seeded = (bot as Record<string, unknown>).seeded === true;
    if (Object.keys(normalized).length > 0 || seeded) {
      doc.bots[botId] = { groups: normalized, ...(seeded ? { seeded: true as const } : {}) };
    }
  }
  return doc;
}

function readDocumentStrict(channel: ImChatSettingsChannel, rootPath?: string): StoredDocument {
  const text = readAtomicFileSync(filePath(channel, rootPath));
  if (text === null) return emptyDocument();
  return normalizeDocument(channel, JSON.parse(text));
}

function readIntactDocument(channel: ImChatSettingsChannel, rootPath?: string): StoredDocument {
  const doc = readDocumentStrict(channel, rootPath);
  if (doc.damaged) throw new Error('IM_CHAT_SETTINGS_CORRUPT');
  return doc;
}

const cache = new Map<ImChatSettingsChannel, { file: string; identity: string; doc: StoredDocument }>();

function fileIdentity(file: string): string | null {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch {
    return null;
  }
}

function readDocument(channel: ImChatSettingsChannel, rootPath?: string): StoredDocument {
  try {
    const file = filePath(channel, rootPath);
    const identity = fileIdentity(file);
    const cached = cache.get(channel);
    if (identity && cached?.file === file && cached.identity === identity) return cached.doc;
    let doc: StoredDocument;
    try {
      doc = readDocumentStrict(channel, rootPath);
    } catch (err) {
      log.warn(`${channel} chat settings unreadable; chats follow channel settings: ${err instanceof Error ? err.message : String(err)}`);
      doc = emptyDocument();
    }
    if (identity) cache.set(channel, { file, identity, doc });
    else cache.delete(channel);
    return doc;
  } catch (err) {
    log.warn(`${channel} chat settings unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return emptyDocument();
  }
}

function copyEntry(entry: StoredImChatSettings): StoredImChatSettings {
  return { ...entry, route: entry.route ? { ...entry.route } : null };
}

export function readImChatSettings(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  rootPath?: string,
): StoredImChatSettings | null {
  if (!BOT_ID_RE.test(botId) || !isImChatSettingsKey(channel, chatId)) return null;
  const entry = readDocument(channel, rootPath).bots[botId]?.groups[chatId];
  return entry ? copyEntry(entry) : null;
}

export function listImChatSettings(
  channel: ImChatSettingsChannel,
  botId: string,
  rootPath?: string,
): Array<{ chatId: string; settings: StoredImChatSettings }> {
  if (!BOT_ID_RE.test(botId)) return [];
  const groups = readDocument(channel, rootPath).bots[botId]?.groups ?? {};
  return Object.entries(groups).map(([chatId, settings]) => ({ chatId, settings: copyEntry(settings) }));
}

export function imChatMembersOffBotIds(channel: ImChatSettingsChannel, rootPath?: string): Map<string, string[]> {
  const offByChat = new Map<string, string[]>();
  for (const [botId, bot] of Object.entries(readIntactDocument(channel, rootPath).bots)) {
    for (const [chatId, settings] of Object.entries(bot.groups)) {
      if (settings.members === false) offByChat.set(chatId, [...offByChat.get(chatId) ?? [], botId]);
    }
  }
  return offByChat;
}

export function isImChatMembersSeeded(channel: ImChatSettingsChannel, botId: string, rootPath?: string): boolean {
  if (!BOT_ID_RE.test(botId)) return false;
  return readDocument(channel, rootPath).bots[botId]?.seeded === true;
}

export function imChatMembersAllowed(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  rootPath?: string,
): boolean {
  const explicit = readImChatSettings(channel, botId, chatId, rootPath)?.members;
  if (typeof explicit === 'boolean') return explicit;
  if (botId.startsWith('companion.')) return false;
  return IM_CHAT_TRANSPORT_MEMBER_CHANNELS.includes(channel);
}

function writeDocument(channel: ImChatSettingsChannel, doc: StoredDocument, rootPath?: string): void {
  cache.delete(channel);
  atomicWriteFileSync(filePath(channel, rootPath), `${JSON.stringify(doc, null, 2)}\n`);
}

const activeGrants = new Map<string, Set<() => void>>();

export function watchMemberFullAccess(grant: string, revoke: () => void): () => void {
  const active = activeGrants.get(grant) ?? new Set();
  active.add(revoke);
  activeGrants.set(grant, active);
  return () => {
    active.delete(revoke);
    if (!active.size) activeGrants.delete(grant);
  };
}

export function writeImChatSettings(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  update: ImChatSettingsUpdate,
  name: string | null,
  rootPath?: string,
  assertWriter?: () => void,
  membersOffFor: readonly string[] = [],
): StoredImChatSettings | null {
  if (!BOT_ID_RE.test(botId) || !isImChatSettingsKey(channel, chatId)) throw new Error('IM_CHAT_SETTINGS_INVALID');
  const doc = readDocumentStrict(channel, rootPath);
  const bot = doc.bots[botId];
  const groups = bot?.groups ?? {};
  const previous = groups[chatId] ?? null;
  if (!previous && Object.keys(groups).length >= MAX_IM_CHAT_SETTINGS) throw new Error('IM_CHAT_SETTINGS_LIMIT');
  const members = update.members === undefined ? previous?.members ?? null : update.members;
  const revoke = previous?.memberFullAccessGrant && previous.permissionMode === 'bypassPermissions'
    && update.permissionMode !== undefined && update.permissionMode !== 'bypassPermissions';
  const nextMemberPermission = members === false || revoke
    ? undefined
    : update.memberPermission === undefined
      ? previous?.memberPermission
      : update.memberPermission === 'all'
        ? 'all' as const
        : undefined;
  const inheritedEffort = update.route === undefined ? previous?.inheritedEffort : update.route === null ? update.inheritedEffort : undefined;
  const next: StoredImChatSettings = {
    ...(inheritedEffort ? { inheritedEffort } : {}),
    name: (name?.trim() || previous?.name || null)?.slice(0, MAX_NAME_LENGTH) ?? null,
    projectDir: update.projectDir === undefined
      ? previous?.projectDir ?? null
      : normalizeWorkingDirForStorage(update.projectDir),
    route: update.route === undefined ? previous?.route ?? null : update.route,
    permissionMode: update.permissionMode === undefined ? previous?.permissionMode ?? null : update.permissionMode,
    members,
    ...(nextMemberPermission ? { memberPermission: nextMemberPermission } : {}),
    ...((update.receiveTopicVideos ?? previous?.receiveTopicVideos) ? { receiveTopicVideos: true } : {}),
    membersPaused: update.members !== undefined
      ? false
      : members === false ? false : update.membersPaused ?? previous?.membersPaused ?? false,
    memberLimit: update.memberLimit === undefined ? previous?.memberLimit ?? null : update.memberLimit,
  };
  const grant = update.memberFullAccessGrant === undefined ? previous?.memberFullAccessGrant : update.memberFullAccessGrant;
  if (channel === 'feishu' && grant && next.members && next.memberPermission === 'all') {
    next.memberFullAccessGrant = grant;
  }
  const keep = hasContent(next);
  const nextGroups = { ...groups };
  if (keep) nextGroups[chatId] = next;
  else delete nextGroups[chatId];
  const bots = { ...doc.bots };
  if (Object.keys(nextGroups).length > 0 || bot?.seeded) {
    bots[botId] = { groups: nextGroups, ...(bot?.seeded ? { seeded: true as const } : {}) };
  } else delete bots[botId];
  for (const otherId of membersOffFor) {
    if (otherId === botId || !BOT_ID_RE.test(otherId)) continue;
    const other = bots[otherId];
    const entry = normalizeEntry({ ...other?.groups[chatId], members: false });
    if (entry) bots[otherId] = { ...other, groups: { ...other?.groups, [chatId]: entry } };
  }
  assertWriter?.();
  writeDocument(channel, { ...doc, bots }, rootPath);
  if (previous?.memberFullAccessGrant && previous.memberFullAccessGrant !== next.memberFullAccessGrant) {
    for (const revoke of activeGrants.get(previous.memberFullAccessGrant) ?? []) revoke();
  }
  return keep ? next : null;
}

export function seedImChatMembers(
  channel: ImChatSettingsChannel,
  botId: string,
  chats: ReadonlyArray<{ chatId: string; name: string | null }>,
  rootPath?: string,
  assertWriter?: () => void,
): void {
  if (!BOT_ID_RE.test(botId)) return;
  const doc = readIntactDocument(channel, rootPath);
  const bot = doc.bots[botId];
  if (bot?.seeded) return;
  const groups = { ...(bot?.groups ?? {}) };
  for (const chat of chats) {
    if (!isImChatId(channel, chat.chatId)) continue;
    const previous = groups[chat.chatId];
    if (previous ? previous.members !== null : Object.keys(groups).length >= MAX_IM_CHAT_SETTINGS) continue;
    groups[chat.chatId] = {
      name: previous?.name ?? (chat.name?.trim().slice(0, MAX_NAME_LENGTH) || null),
      projectDir: previous?.projectDir ?? null,
      route: previous?.route ?? null,
      ...(previous?.inheritedEffort ? { inheritedEffort: previous.inheritedEffort } : {}),
      permissionMode: previous?.permissionMode ?? null,
      ...(previous?.receiveTopicVideos ? { receiveTopicVideos: true } : {}),
      members: true,
      membersPaused: false,
      memberLimit: previous?.memberLimit ?? null,
    };
  }
  assertWriter?.();
  writeDocument(channel, { version: VERSION, bots: { ...doc.bots, [botId]: { groups, seeded: true } } }, rootPath);
}

export const __testing = {
  resetCache(): void {
    cache.clear();
  },
};
