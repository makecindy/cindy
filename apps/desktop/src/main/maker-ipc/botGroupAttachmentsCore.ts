import { retainGroupPreparation } from './botGroupAttachmentUseCore.js';
import { safeAttachmentFileName } from './chatAttachmentName.js';
export { safeAttachmentFileName } from './chatAttachmentName.js';

import { chatErrorDiagnostic } from './chatServerErrors.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { AttachmentIntegrity } from '@cindy/device-link';

import type { createBlobStore } from '../cindy-media/blobStore.js';
import type { createMediaIngest } from '../cindy-media/ingestCore.js';
import * as ledger from '../cindy-media/ledger.js';
import type { RemoteAttachment } from '../device-link/remoteAttachment.js';
import { isDangerousAttachmentName } from '../../shared/attachmentSafety.js';
import {
  BOT_GROUP_ATTACHMENTS_MAX,
  type BotGroupAttachment,
  type BotGroupAttachmentCategory,
  type BotGroupFailure,
} from '../../shared/botGroupChat.js';
import type { BotGroupPreparedAttachments } from './botGroupChatService.js';
import { botGroupAttachmentsPath } from './botGroupWorkDir.js';

const CATEGORIES: ReadonlySet<string> = new Set<BotGroupAttachmentCategory>(['image', 'pdf', 'text', 'office', 'file']);
const MAX_ID_CHARS = 128;
const MAX_NAME_CHARS = 255;

interface AttachmentEntry {
  id: string;
  name: string;
  path: string;
  category: BotGroupAttachmentCategory;
  mimeType: string;
  url: string | null;
  annotated: boolean;
}

function invalid(): BotGroupFailure {
  return { ok: false, errorCode: 'INVALID_PARAMS', message: '附件无效' };
}

function readEntry(value: unknown): AttachmentEntry | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const name = typeof raw.originalName === 'string' && raw.originalName.trim() ? raw.originalName : raw.name;
  if (typeof name !== 'string' || !name.trim() || name.length > MAX_NAME_CHARS) return null;
  if (typeof raw.path !== 'string' || typeof raw.mimeType !== 'string') return null;
  if (typeof raw.category !== 'string' || !CATEGORIES.has(raw.category)) return null;
  if (raw.url !== undefined && typeof raw.url !== 'string') return null;
  const id = typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= MAX_ID_CHARS ? raw.id : randomUUID();
  return {
    id,
    name: name.trim(),
    path: raw.path,
    category: raw.category as BotGroupAttachmentCategory,
    mimeType: raw.mimeType,
    url: typeof raw.url === 'string' ? raw.url : null,
    annotated: raw.annotated === true,
  };
}

function integrityFor(ref: RemoteAttachment): AttachmentIntegrity | undefined {
  return ref.size === undefined ? undefined : { size: ref.size, sha256: ref.sha256! };
}

async function isRegularFile(file: string): Promise<number | null> {
  try {
    const stat = await fs.stat(file);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

export interface BotGroupAttachmentStore {
  prepare: (input: {
    groupId: string;
    attachments: readonly unknown[];
    assertCurrent?: () => void;
    controllerDeviceId?: string;
  }) => Promise<BotGroupPreparedAttachments | BotGroupFailure>;
}

export function createBotGroupAttachmentStoreCore(deps: {
  ownerRoot: () => string;
  db: () => NonNullable<Parameters<typeof ledger.pinBlob>[1]>;
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'parseBlobUrl' | 'resolveSafe' | 'supportedMime'>;
  assertCurrent?: () => void;
  remote?: {
    parse(value: string): RemoteAttachment | null;
    materialize(ref: RemoteAttachment, destination: string, integrity?: AttachmentIntegrity): Promise<void>;
    remove(key: string, assertCurrent: () => void): Promise<unknown>;
    ingest: ReturnType<typeof createMediaIngest>['ingestMedia'];
  };
  log?: { warn: (message: string, fields: Record<string, unknown>) => void };
}): BotGroupAttachmentStore {
  const { blobStore } = deps;
  const prepare: BotGroupAttachmentStore['prepare'] = async (input) => {
    const assertCurrent = () => { deps.assertCurrent?.(); input.assertCurrent?.(); };
    if (input.attachments.length > BOT_GROUP_ATTACHMENTS_MAX) return invalid();
    assertCurrent();
    const db = deps.db();
    const ownerRoot = deps.ownerRoot();
    const release = retainGroupPreparation(ownerRoot, input.attachments);
    const refIds: string[] = [];
    const folders: string[] = [];
    const uploads: string[] = [];
    const discard = async () => {
      release();
      while (refIds.length) {
        assertCurrent();
        await ledger.removeRefById(refIds.shift()!, db).catch(() => undefined);
      }
      while (folders.length) {
        assertCurrent();
        await fs.rm(folders.shift()!, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    const referenceImage = async (hash: string) => {
      assertCurrent();
      await ledger.pinBlob(hash, db);
      assertCurrent();
      refIds.push(await ledger.addRef({ hash, refKind: 'bot-group-attachment', refId: input.groupId, originKind: 'user' }, db));
    };

    const local = async (entry: AttachmentEntry): Promise<BotGroupAttachment | null> => {
      if (entry.category === 'image' && entry.url?.startsWith('cindy-media://')) {
        const blob = blobStore.parseBlobUrl(entry.url);
        if (!blob) return null;
        const size = await isRegularFile(blobStore.resolveSafe(entry.url).absPath);
        if (size === null) return null;
        await referenceImage(blob.hash);
        return { id: entry.id, name: entry.name, category: 'image', mimeType: entry.mimeType, size, url: entry.url, path: null, ...(entry.annotated ? { annotated: true } : {}) };
      }
      if (!path.isAbsolute(entry.path)) return null;
      const size = await isRegularFile(entry.path);
      if (size === null) return null;
      const category = entry.category === 'image' ? 'file' : entry.category;
      return { id: entry.id, name: entry.name, category, mimeType: entry.mimeType, size, url: null, path: entry.path };
    };

    const remote = async (entry: AttachmentEntry): Promise<BotGroupAttachment | null> => {
      const transfer = deps.remote;
      if (!transfer) return null;
      const ref = (entry.url ? transfer.parse(entry.url) : null) ?? transfer.parse(entry.path);
      if (!ref) return null;
      const mimeType = ref.mimeType ?? entry.mimeType;
      const dir = botGroupAttachmentsPath(ownerRoot, input.groupId);
      await fs.mkdir(dir, { recursive: true });
      const incoming = path.join(dir, `.incoming-${randomUUID()}`);
      try {
        await transfer.materialize(ref, incoming, integrityFor(ref));
        if (ref.ossKey) uploads.push(ref.ossKey);
        if (mimeType.startsWith('image/') && blobStore.supportedMime(mimeType) && !isDangerousAttachmentName(entry.name)) {
          const written = await transfer.ingest({
            buffer: await fs.readFile(incoming),
            mimeType,
            refs: [{ refKind: 'bot-group-attachment', refId: input.groupId, originKind: 'user' }],
          }, db);
          refIds.push(...written.refIds);
          const size = await isRegularFile(blobStore.resolveSafe(written.url).absPath) ?? 0;
          return { id: entry.id, name: entry.name, category: 'image', mimeType, size, url: written.url, path: null, ...(entry.annotated ? { annotated: true } : {}) };
        }
        const folder = path.join(dir, randomUUID());
        await fs.mkdir(folder);
        folders.push(folder);
        const file = path.join(folder, safeAttachmentFileName(entry.name));
        await fs.rename(incoming, file);
        const size = await isRegularFile(file) ?? 0;
        const category = entry.category === 'image' ? 'file' : entry.category;
        return { id: entry.id, name: entry.name, category, mimeType, size, url: null, path: file };
      } finally {
        assertCurrent();
        await fs.rm(incoming, { force: true }).catch(() => undefined);
      }
    };

    const attachments: BotGroupAttachment[] = [];
    try {
      for (const value of input.attachments) {
        assertCurrent();
        const entry = readEntry(value);
        const attachment = entry ? await (input.controllerDeviceId ? remote(entry) : local(entry)) : null;
        assertCurrent();
        if (!attachment) {
          await discard();
          return invalid();
        }
        attachments.push(attachment);
      }
    } catch (error) {
      await discard();
      const diagnostic = chatErrorDiagnostic(error);
      const { code } = diagnostic;
      deps.log?.warn('Chat attachment preparation failed', { groupId: input.groupId, stage: 'prepare', ...diagnostic });
      return { ok: false, errorCode: code.startsWith('FILE_PEER_') || code.startsWith('DEVICE_LINK_') || code.startsWith('OSS_DOWNLOAD_') ? 'ATTACHMENT_UNAVAILABLE' : 'INVALID_ATTACHMENT', message: code };
    }
    return {
      ok: true,
      attachments,
      commit: () => {
        release();
        while (uploads.length) {
          assertCurrent();
          void deps.remote?.remove(uploads.shift()!, assertCurrent).catch(() => undefined);
        }
      },
      discard,
    };
  };

  return { prepare };
}
