import fs from 'node:fs';
import path from 'node:path';

import {
  IM_CHAT_TRANSPORT_MEMBER_CHANNELS,
  isImChatId,
  isImChatMemberLimit,
  isImChatSettingsKey,
  parseImChatRoute,
  type ImChatMemberLimit,
  type ImChatRoute,
  type ImChatSettingsChannel,
} from '../../../shared/imChatSettings.js';
import {
  isImDefaultPermissionMode,
  type ImDefaultPermissionMode,
} from '../../../shared/imDefaultSettings.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { createLogger } from '../../logger.js';
import { atomicWriteFileSync } from '../../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../../utils/readBoundedFile.js';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';

const log = createLogger('im/chat-settings');
const VERSION = 1;
const BOT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_NAME_LENGTH = 200;
const MAX_CHAT_SETTINGS_BYTES = 2 * 1024 * 1024;
const CONTROLLED_ERRNO_RE = /^[A-Z][A-Z0-9_]{1,31}$/;
export const MAX_IM_CHAT_SETTINGS = 500;

export interface StoredImChatSettings {
  name: string | null;
  projectDir: string | null;
  route: ImChatRoute | null;
  permissionMode: ImDefaultPermissionMode | null;
  members: boolean | null;
  membersPaused: boolean;
  memberLimit: ImChatMemberLimit | null;
  receiveTopicVideos?: true;
}

interface StoredBot {
  groups: Record<string, StoredImChatSettings>;
  seeded?: true;
}

interface StoredDocument {
  version: typeof VERSION;
  bots: Record<string, StoredBot>;
}

export interface ImChatSettingsUpdate {
  projectDir?: string | null;
  route?: ImChatRoute | null;
  permissionMode?: ImDefaultPermissionMode | null;
  members?: boolean | null;
  membersPaused?: boolean;
  memberLimit?: ImChatMemberLimit | null;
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
  return Boolean(entry.projectDir || entry.route || entry.permissionMode || entry.members !== null || entry.membersPaused || entry.memberLimit !== null || entry.receiveTopicVideos);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normalizeEntry(raw: unknown): StoredImChatSettings | null {
  if (!isPlainObject(raw)) throw new Error('IM_CHAT_SETTINGS_CORRUPT');
  const r = raw;
  if (r.permissionMode !== undefined && r.permissionMode !== null && !isImDefaultPermissionMode(r.permissionMode)) {
    throw new Error('IM_CHAT_SETTINGS_CORRUPT');
  }
  if (r.members !== undefined && r.members !== null && typeof r.members !== 'boolean') {
    throw new Error('IM_CHAT_SETTINGS_CORRUPT');
  }
  if (r.membersPaused !== undefined && r.membersPaused !== null && typeof r.membersPaused !== 'boolean') {
    throw new Error('IM_CHAT_SETTINGS_CORRUPT');
  }
  if (r.memberLimit !== undefined && r.memberLimit !== null && !isImChatMemberLimit(r.memberLimit)) {
    throw new Error('IM_CHAT_SETTINGS_CORRUPT');
  }
  const entry: StoredImChatSettings = {
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, MAX_NAME_LENGTH) : null,
    projectDir: typeof r.projectDir === 'string' && path.isAbsolute(r.projectDir)
      ? normalizeWorkingDirForStorage(r.projectDir) : null,
    route: r.route === undefined || r.route === null ? null : parseImChatRoute(r.route),
    permissionMode: isImDefaultPermissionMode(r.permissionMode) ? r.permissionMode : null,
    ...(r.receiveTopicVideos === true ? { receiveTopicVideos: true } : {}),
    members: typeof r.members === 'boolean' ? r.members : null,
    membersPaused: r.membersPaused === true && r.members !== false,
    memberLimit: isImChatMemberLimit(r.memberLimit) ? r.memberLimit : null,
  };
  return hasContent(entry) ? entry : null;
}

function normalizeDocument(channel: ImChatSettingsChannel, raw: unknown): StoredDocument {
  if (!isPlainObject(raw)) throw new Error('IM_CHAT_SETTINGS_CORRUPT');
  if (raw.version !== VERSION) throw new Error('IM_CHAT_SETTINGS_VERSION');
  const bots = raw.bots;
  if (!isPlainObject(bots)) throw new Error('IM_CHAT_SETTINGS_CORRUPT');
  const doc = emptyDocument();
  for (const [botId, bot] of Object.entries(bots)) {
    if (!BOT_ID_RE.test(botId)) continue;
    if (!isPlainObject(bot)) throw new Error('IM_CHAT_SETTINGS_CORRUPT');
    if (bot.seeded !== undefined && typeof bot.seeded !== 'boolean') {
      throw new Error('IM_CHAT_SETTINGS_CORRUPT');
    }
    const seeded = bot.seeded === true;
    const groups = bot.groups === undefined && seeded ? {} : bot.groups;
    if (!isPlainObject(groups)) throw new Error('IM_CHAT_SETTINGS_CORRUPT');
    const normalized: Record<string, StoredImChatSettings> = {};
    for (const [chatId, entry] of Object.entries(groups)) {
      if (!isImChatSettingsKey(channel, chatId)) continue;
      const value = normalizeEntry(entry);
      if (value) normalized[chatId] = value;
    }
    if (Object.keys(normalized).length > 0 || seeded) {
      doc.bots[botId] = { groups: normalized, ...(seeded ? { seeded: true as const } : {}) };
    }
  }
  return doc;
}

type StrictChatDocumentInspection =
  | { status: 'ready'; file: string; source: 'main' | 'bak'; doc: StoredDocument }
  | { status: 'missing'; file: string; source: 'missing'; doc: StoredDocument }
  | { status: 'unreadable'; file: string; stage: string; code: string };

export type ImChatSettingsStrictResult =
  | { status: 'ready' | 'missing'; entry: StoredImChatSettings | null }
  | { status: 'unreadable' };

function sanitizedErrorCode(fallback: string, error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && CONTROLLED_ERRNO_RE.test(code)) return code;
  return fallback;
}

function sameFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  if (left.dev !== 0n && left.ino !== 0n && right.dev !== 0n && right.ino !== 0n) {
    return (
      left.dev === right.dev
      && left.ino === right.ino
      && left.mode === right.mode
      && left.nlink === right.nlink
      && left.size === right.size
      && left.mtimeNs === right.mtimeNs
      && left.ctimeNs === right.ctimeNs
    );
  }
  return (
    left.mode === right.mode
    && left.nlink === right.nlink
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
  );
}

function lstatSafe(target: string): { ok: true; stat: fs.BigIntStats | undefined } | { ok: false; code: string } {
  try {
    return { ok: true, stat: fs.lstatSync(target, { bigint: true, throwIfNoEntry: false }) };
  } catch (error) {
    return { ok: false, code: sanitizedErrorCode('LSTAT_FAILED', error) };
  }
}

function readSingleRegularFileStrict(
  channel: ImChatSettingsChannel,
  target: string,
  stagePrefix: 'main' | 'bak',
): { status: 'missing' }
  | { status: 'ready'; doc: StoredDocument }
  | { status: 'unreadable'; stage: string; code: string } {
  const before = lstatSafe(target);
  if (!before.ok) return { status: 'unreadable', stage: `${stagePrefix}-lstat`, code: before.code };
  if (!before.stat) return { status: 'missing' };
  if (before.stat.isSymbolicLink()) return { status: 'unreadable', stage: `${stagePrefix}-lstat`, code: 'ELOOP' };
  if (!before.stat.isFile()) return { status: 'unreadable', stage: `${stagePrefix}-lstat`, code: 'NOT_REGULAR_FILE' };
  if (before.stat.size > BigInt(MAX_CHAT_SETTINGS_BYTES)) {
    return { status: 'unreadable', stage: `${stagePrefix}-size`, code: 'FILE_TOO_LARGE' };
  }

  let bytes: Buffer | null;
  try {
    bytes = readBoundedFileNoFollowSync(target, MAX_CHAT_SETTINGS_BYTES);
  } catch (error) {
    const code = sanitizedErrorCode('READ_FAILED', error);
    if (code === 'ENOENT') {
      const recheck = lstatSafe(target);
      if (recheck.ok && !recheck.stat) return { status: 'missing' };
      return {
        status: 'unreadable',
        stage: `${stagePrefix}-lstat`,
        code: recheck.ok && recheck.stat?.isSymbolicLink() ? 'ELOOP' : 'ENOENT_RACE',
      };
    }
    return { status: 'unreadable', stage: `${stagePrefix}-read`, code };
  }
  if (bytes === null) return { status: 'unreadable', stage: `${stagePrefix}-read`, code: 'READ_REJECTED' };

  const after = lstatSafe(target);
  if (!after.ok || !after.stat || after.stat.isSymbolicLink() || !after.stat.isFile() || !sameFileIdentity(before.stat, after.stat)) {
    return { status: 'unreadable', stage: `${stagePrefix}-lstat`, code: 'FILE_CHANGED' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { status: 'unreadable', stage: `${stagePrefix}-parse`, code: 'INVALID_JSON' };
  }

  try {
    return { status: 'ready', doc: normalizeDocument(channel, parsed) };
  } catch {
    return { status: 'unreadable', stage: `${stagePrefix}-validate`, code: 'INVALID_SCHEMA' };
  }
}

function inspectStrictDocument(channel: ImChatSettingsChannel, rootPath?: string): StrictChatDocumentInspection {
  let file: string;
  try {
    file = filePath(channel, rootPath);
  } catch (error) {
    return { status: 'unreadable', file: '<path>', stage: 'path', code: sanitizedErrorCode('PATH_FAILED', error) };
  }
  const main = readSingleRegularFileStrict(channel, file, 'main');
  if (main.status === 'ready') {
    return { status: 'ready', file, source: 'main', doc: main.doc };
  }
  if (main.status === 'unreadable') return { status: 'unreadable', file, stage: main.stage, code: main.code };

  const bak = readSingleRegularFileStrict(channel, `${file}.bak`, 'bak');
  if (bak.status === 'unreadable') return { status: 'unreadable', file, stage: bak.stage, code: bak.code };

  const mainRecheck = lstatSafe(file);
  if (!mainRecheck.ok) return { status: 'unreadable', file, stage: 'main-recheck', code: mainRecheck.code };
  if (mainRecheck.stat) {
    const mainAfter = readSingleRegularFileStrict(channel, file, 'main');
    if (mainAfter.status === 'ready') {
      return { status: 'ready', file, source: 'main', doc: mainAfter.doc };
    }
    if (mainAfter.status === 'unreadable') {
      return { status: 'unreadable', file, stage: mainAfter.stage, code: mainAfter.code };
    }
    return { status: 'unreadable', file, stage: 'main-recheck', code: 'MAIN_RACE' };
  }

  if (bak.status === 'ready') {
    return { status: 'ready', file, source: 'bak', doc: bak.doc };
  }
  return { status: 'missing', file, source: 'missing', doc: emptyDocument() };
}

function readDocumentStrict(
  channel: ImChatSettingsChannel,
  rootPath?: string,
): { file: string; doc: StoredDocument } {
  const inspected = inspectStrictDocument(channel, rootPath);
  if (inspected.status === 'unreadable') {
    const targetName = inspected.stage.startsWith('bak-')
      ? `${fileName(channel)}.bak`
      : fileName(channel);
    throw new Error(`IM_CHAT_SETTINGS_UNREADABLE:${targetName}:${inspected.stage}:${inspected.code}`);
  }
  return { file: inspected.file, doc: inspected.doc };
}

const displayCache = new Map<string, StoredDocument>();
const warnDedupe = new Map<string, string>();

function displayKey(channel: ImChatSettingsChannel, file: string): string {
  return `${channel}\0${file}`;
}

function warnUnreadableOnce(channel: ImChatSettingsChannel, file: string, stage: string, code: string): void {
  const key = displayKey(channel, file);
  const sig = `${stage}\0${code}`;
  if (warnDedupe.get(key) === sig) return;
  warnDedupe.set(key, sig);
  log.warn(`${channel} chat settings unreadable; falling back to restricted defaults`, { stage, code });
}

function readDocumentForAuthorization(channel: ImChatSettingsChannel, rootPath?: string): StrictChatDocumentInspection {
  const inspected = inspectStrictDocument(channel, rootPath);
  const key = displayKey(channel, inspected.file);
  if (inspected.status === 'ready') {
    displayCache.set(key, inspected.doc);
    warnDedupe.delete(key);
    return inspected;
  }
  if (inspected.status === 'missing') {
    displayCache.delete(key);
    warnDedupe.delete(key);
    return inspected;
  }
  warnUnreadableOnce(channel, inspected.file, inspected.stage, inspected.code);
  return inspected;
}

function readDocumentForDisplay(channel: ImChatSettingsChannel, rootPath?: string): StoredDocument {
  const inspected = readDocumentForAuthorization(channel, rootPath);
  if (inspected.status === 'unreadable') {
    const fallback = displayCache.get(displayKey(channel, inspected.file));
    return fallback ?? emptyDocument();
  }
  return inspected.doc;
}

function copyEntry(entry: StoredImChatSettings): StoredImChatSettings {
  return { ...entry, route: entry.route ? { ...entry.route } : null };
}

export function readImChatSettingsStrict(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  rootPath?: string,
): ImChatSettingsStrictResult {
  if (!BOT_ID_RE.test(botId) || !isImChatSettingsKey(channel, chatId)) {
    return { status: 'missing', entry: null };
  }
  const inspected = readDocumentForAuthorization(channel, rootPath);
  if (inspected.status === 'unreadable') return { status: 'unreadable' };
  const entry = inspected.doc.bots[botId]?.groups[chatId];
  return { status: inspected.status, entry: entry ? copyEntry(entry) : null };
}

export function readImChatConfiguredPermissionMode(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  rootPath?: string,
): ImDefaultPermissionMode | null {
  const strict = readImChatSettingsStrict(channel, botId, chatId, rootPath);
  if (strict.status === 'unreadable') return 'ask';
  return strict.entry?.permissionMode ?? null;
}

export function readImChatSettings(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  rootPath?: string,
): StoredImChatSettings | null {
  if (!BOT_ID_RE.test(botId) || !isImChatSettingsKey(channel, chatId)) return null;
  const inspected = readDocumentForAuthorization(channel, rootPath);
  if (inspected.status === 'unreadable') return null;
  const entry = inspected.doc.bots[botId]?.groups[chatId];
  return entry ? copyEntry(entry) : null;
}

export function listImChatSettings(
  channel: ImChatSettingsChannel,
  botId: string,
  rootPath?: string,
): Array<{ chatId: string; settings: StoredImChatSettings }> {
  if (!BOT_ID_RE.test(botId)) return [];
  const groups = readDocumentForDisplay(channel, rootPath).bots[botId]?.groups ?? {};
  return Object.entries(groups).map(([chatId, settings]) => ({ chatId, settings: copyEntry(settings) }));
}

export function isImChatMembersSeeded(channel: ImChatSettingsChannel, botId: string, rootPath?: string): boolean {
  if (!BOT_ID_RE.test(botId)) return false;
  const inspected = readDocumentForAuthorization(channel, rootPath);
  if (inspected.status === 'unreadable') return false;
  return inspected.doc.bots[botId]?.seeded === true;
}

export function imChatMembersAllowed(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  rootPath?: string,
): boolean {
  if (!BOT_ID_RE.test(botId) || !isImChatSettingsKey(channel, chatId)) {
    return IM_CHAT_TRANSPORT_MEMBER_CHANNELS.includes(channel);
  }
  const res = readImChatSettingsStrict(channel, botId, chatId, rootPath);
  if (res.status === 'unreadable') return false;
  const explicit = res.entry?.members;
  if (typeof explicit === 'boolean') return explicit;
  return IM_CHAT_TRANSPORT_MEMBER_CHANNELS.includes(channel);
}

function writeDocument(channel: ImChatSettingsChannel, file: string, doc: StoredDocument): void {
  const serialized = `${JSON.stringify(doc, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf-8') > MAX_CHAT_SETTINGS_BYTES) {
    throw new Error(`IM_CHAT_SETTINGS_TOO_LARGE:${fileName(channel)}`);
  }
  const key = displayKey(channel, file);
  displayCache.delete(key);
  warnDedupe.delete(key);
  atomicWriteFileSync(file, serialized);
}

export function writeImChatSettings(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  update: ImChatSettingsUpdate,
  name: string | null,
  rootPath?: string,
  assertWriter?: () => void,
): StoredImChatSettings | null {
  if (!BOT_ID_RE.test(botId) || !isImChatSettingsKey(channel, chatId)) throw new Error('IM_CHAT_SETTINGS_INVALID');
  const { file, doc } = readDocumentStrict(channel, rootPath);
  const bot = doc.bots[botId];
  const groups = bot?.groups ?? {};
  const previous = groups[chatId] ?? null;
  if (!previous && Object.keys(groups).length >= MAX_IM_CHAT_SETTINGS) throw new Error('IM_CHAT_SETTINGS_LIMIT');
  const members = update.members === undefined ? previous?.members ?? null : update.members;
  const next: StoredImChatSettings = {
    name: (name?.trim() || previous?.name || null)?.slice(0, MAX_NAME_LENGTH) ?? null,
    projectDir: update.projectDir === undefined
      ? previous?.projectDir ?? null
      : normalizeWorkingDirForStorage(update.projectDir),
    route: update.route === undefined ? previous?.route ?? null : update.route,
    permissionMode: update.permissionMode === undefined ? previous?.permissionMode ?? null : update.permissionMode,
    members,
    ...((update.receiveTopicVideos ?? previous?.receiveTopicVideos) ? { receiveTopicVideos: true } : {}),
    membersPaused: update.members !== undefined
      ? false
      : members === false ? false : update.membersPaused ?? previous?.membersPaused ?? false,
    memberLimit: update.memberLimit === undefined ? previous?.memberLimit ?? null : update.memberLimit,
  };
  const keep = hasContent(next);
  const nextGroups = { ...groups };
  if (keep) nextGroups[chatId] = next;
  else delete nextGroups[chatId];
  const bots = { ...doc.bots };
  if (Object.keys(nextGroups).length > 0 || bot?.seeded) {
    bots[botId] = { groups: nextGroups, ...(bot?.seeded ? { seeded: true as const } : {}) };
  } else delete bots[botId];
  assertWriter?.();
  writeDocument(channel, file, { version: VERSION, bots });
  return keep ? next : null;
}

export function seedImChatMembers(
  channel: ImChatSettingsChannel,
  botId: string,
  chats: ReadonlyArray<{ chatId: string; name: string | null }>,
  rootPath?: string,
): void {
  if (!BOT_ID_RE.test(botId)) return;
  const { file, doc } = readDocumentStrict(channel, rootPath);
  const bot = doc.bots[botId];
  if (bot?.seeded) return;
  const groups = { ...(bot?.groups ?? {}) };
  for (const chat of chats) {
    if (!isImChatId(channel, chat.chatId) || Object.keys(groups).length >= MAX_IM_CHAT_SETTINGS) continue;
    const previous = groups[chat.chatId];
    if (previous && previous.members !== null) continue;
    groups[chat.chatId] = {
      name: previous?.name ?? (chat.name?.trim().slice(0, MAX_NAME_LENGTH) || null),
      projectDir: previous?.projectDir ?? null,
      route: previous?.route ?? null,
      permissionMode: previous?.permissionMode ?? null,
      ...(previous?.receiveTopicVideos ? { receiveTopicVideos: true } : {}),
      members: true,
      membersPaused: false,
      memberLimit: previous?.memberLimit ?? null,
    };
  }
  writeDocument(channel, file, { version: VERSION, bots: { ...doc.bots, [botId]: { groups, seeded: true } } });
}

export const __testing = {
  resetCache(): void {
    displayCache.clear();
    warnDedupe.clear();
  },
};
