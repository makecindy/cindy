import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { ImDefaultSettingsChannel } from '../../../shared/imDefaultSettings.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { createLogger } from '../../logger.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../utils/atomicWriteFile.js';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';

const log = createLogger('im/personal-channels');
const VERSION = 1;
const BOT_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const LOCK_WAIT_MS = 200;

export const PERSONAL_CHANNELS = ['telegram', 'feishu', 'wecom', 'dingtalk', 'discord', 'wechat'] as const;
export type PersonalChannel = (typeof PERSONAL_CHANNELS)[number] & ImDefaultSettingsChannel;

export function isPersonalChannel(value: unknown): value is PersonalChannel {
  return typeof value === 'string' && (PERSONAL_CHANNELS as readonly string[]).includes(value);
}

export interface PersonalChannelChoice {
  projectDir: string | null;
  companionBotId: string | null;
}

interface StoredDocument {
  version: typeof VERSION;
  channels: Partial<Record<PersonalChannel, PersonalChannelChoice>>;
  feishuCardGeneration?: number;
}

const EMPTY: PersonalChannelChoice = { projectDir: null, companionBotId: null };

function filePath(rootPath?: string): string {
  return rootPath
    ? path.join(rootPath, 'im-personal-channels.json')
    : ownerScopedImUserDataPath('im-personal-channels.json');
}

function normalizeChoice(raw: unknown): PersonalChannelChoice | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const projectDir = typeof r.projectDir === 'string' && path.isAbsolute(r.projectDir)
    ? normalizeWorkingDirForStorage(r.projectDir) || null : null;
  const companionBotId = typeof r.companionBotId === 'string' && BOT_ID_RE.test(r.companionBotId)
    ? r.companionBotId : null;
  return projectDir || companionBotId ? { projectDir, companionBotId } : null;
}

function normalizeDocument(raw: unknown): StoredDocument {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('IM_PERSONAL_CHANNELS_CORRUPT');
  const channels = (raw as Record<string, unknown>).channels;
  const doc: StoredDocument = { version: VERSION, channels: {} };
  const generation = (raw as Record<string, unknown>).feishuCardGeneration;
  if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation > 0) doc.feishuCardGeneration = generation;
  if (!channels || typeof channels !== 'object' || Array.isArray(channels)) return doc;
  for (const [channel, entry] of Object.entries(channels as Record<string, unknown>)) {
    if (!isPersonalChannel(channel)) continue;
    const choice = normalizeChoice(entry);
    if (choice) doc.channels[channel] = choice;
  }
  return doc;
}

function readDocumentStrict(file: string): StoredDocument {
  const text = readAtomicFileSync(file);
  if (text === null) return { version: VERSION, channels: {} };
  return normalizeDocument(JSON.parse(text));
}

let cache: { file: string; identity: string; doc: StoredDocument } | null = null;

function fileIdentity(file: string): string | null {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch {
    return null;
  }
}

function readDocument(rootPath?: string): StoredDocument {
  try {
    const file = filePath(rootPath);
    const identity = fileIdentity(file);
    if (identity && cache?.file === file && cache.identity === identity) return cache.doc;
    let doc: StoredDocument;
    try {
      doc = readDocumentStrict(file);
    } catch (err) {
      log.warn(`personal channel choices unreadable; using defaults: ${err instanceof Error ? err.message : String(err)}`);
      doc = { version: VERSION, channels: {} };
    }
    cache = identity ? { file, identity, doc } : null;
    return doc;
  } catch (err) {
    log.warn(`personal channel choices unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return { version: VERSION, channels: {} };
  }
}

export function personalFeishuCardGeneration(): number {
  return readDocument().feishuCardGeneration ?? 0;
}

export function readPersonalChannelChoice(channel: PersonalChannel, rootPath?: string): PersonalChannelChoice {
  return { ...(readDocument(rootPath).channels[channel] ?? EMPTY) };
}

export function readPersonalChannelCompanionStrict(channel: PersonalChannel): string | null {
  const text = readAtomicFileSync(filePath());
  if (text === null) return null;
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || !isRecord(raw.channels)) throw new Error('IM_PERSONAL_CHANNELS_CORRUPT');
  const choice = raw.channels[channel];
  if (choice === undefined) return null;
  if (!isRecord(choice)) throw new Error('IM_PERSONAL_CHANNELS_CORRUPT');
  const { companionBotId } = choice;
  if (companionBotId === undefined || companionBotId === null) return null;
  if (typeof companionBotId !== 'string' || !BOT_ID_RE.test(companionBotId)) throw new Error('IM_PERSONAL_CHANNELS_CORRUPT');
  return companionBotId;
}

export function listPersonalChannelsForCompanion(
  botId: string,
  rootPath?: string,
): Array<Exclude<PersonalChannel, 'wechat'>> {
  if (!botId || !BOT_ID_RE.test(botId)) return [];
  const doc = readDocument(rootPath);
  const channels: Array<Exclude<PersonalChannel, 'wechat'>> = [];
  for (const channel of PERSONAL_CHANNELS) {
    if (channel === 'wechat') continue;
    if (doc.channels[channel]?.companionBotId === botId) channels.push(channel);
  }
  return channels;
}

function withDocumentLock<T>(file: string, mutate: () => T): T {
  const db = new DatabaseSync(`${file}.lock.sqlite`);
  try {
    db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (code === 5 || code === 6) throw new Error('IM_PERSONAL_CHANNELS_BUSY', { cause: error });
      throw error;
    }
    return mutate();
  } finally {
    db.close();
  }
}

function commitChoice(
  file: string,
  doc: StoredDocument,
  channel: PersonalChannel,
  next: PersonalChannelChoice,
  admit?: () => void,
): void {
  const previous = doc.channels[channel] ?? EMPTY;
  const channels = { ...doc.channels };
  if (next.projectDir || next.companionBotId) channels[channel] = next;
  else delete channels[channel];
  const generation = channel === 'feishu' && previous.companionBotId !== next.companionBotId
    ? { feishuCardGeneration: (doc.feishuCardGeneration ?? 0) + 1 } : {};
  cache = null;
  atomicWriteFileSync(file, `${JSON.stringify({ ...doc, ...generation, channels }, null, 2)}\n`, { beforeWrite: admit });
}

function clearLocked(
  channel: PersonalChannel,
  rootPath: string | undefined,
  admit: (() => void) | undefined,
  next: (current: PersonalChannelChoice) => PersonalChannelChoice | null,
): boolean {
  if (!isPersonalChannel(channel)) return false;
  const file = filePath(rootPath);
  if (!fs.existsSync(path.dirname(file))) return false;
  return withDocumentLock(file, () => {
    let doc: StoredDocument;
    try {
      doc = readDocumentStrict(file);
    } catch (err) {
      log.warn(`personal channel choices unreadable; nothing cleared: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    const current = doc.channels[channel];
    const cleared = current ? next(current) : null;
    if (!cleared) return false;
    commitChoice(file, doc, channel, cleared, admit);
    return true;
  });
}

export function clearPersonalChannelChoice(channel: PersonalChannel, rootPath?: string, admit?: () => void): boolean {
  return clearLocked(channel, rootPath, admit, () => EMPTY);
}

export function clearPersonalChannelCompanion(
  channel: PersonalChannel,
  botId: string,
  rootPath?: string,
  admit?: () => void,
): boolean {
  return clearLocked(channel, rootPath, admit, current =>
    current.companionBotId === botId ? { ...current, companionBotId: null } : null);
}

export function writePersonalChannelChoice(
  channel: PersonalChannel,
  update: Partial<PersonalChannelChoice>,
  rootPath?: string,
  admit?: () => void,
): PersonalChannelChoice {
  if (!isPersonalChannel(channel)) throw new Error('IM_PERSONAL_CHANNEL_INVALID');
  if (update.companionBotId && !BOT_ID_RE.test(update.companionBotId)) throw new Error('IM_PERSONAL_CHANNEL_INVALID');
  const file = filePath(rootPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withDocumentLock(file, () => {
    const doc = readDocumentStrict(file);
    const previous = doc.channels[channel] ?? EMPTY;
    const next: PersonalChannelChoice = {
      projectDir: update.projectDir === undefined ? previous.projectDir
        : update.projectDir ? normalizeWorkingDirForStorage(update.projectDir) || null : null,
      companionBotId: update.companionBotId === undefined ? previous.companionBotId : update.companionBotId || null,
    };
    commitChoice(file, doc, channel, next, admit);
    return next;
  });
}
