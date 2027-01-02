import { remoteMediaTraffic } from '../../../desktop/src/main/device-link/remoteMediaDrainCore.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatMediaCore, type ChatMediaPorts } from '../../../desktop/src/main/maker-ipc/chatServerMediaCore.js';
import { isTransientGetTransportReset } from '../../../desktop/src/main/maker-ipc/chatTransportRecovery.js';
import { createPersistentImageCache } from '../../../desktop/src/main/device-link/persistentImageCacheCore.js';
import { createIntegrationCache } from '../../../desktop/src/main/cindy-media/integrationCacheCore.js';
import type { BotGroupAttachment } from '../../../desktop/src/shared/botGroupChat.js';
import type { CompanionApi } from '../../../desktop/src/main/companion-cloud/types.js';
import { hostBlobStore, hostMediaIngest } from '../media-store.js';
import { hostOutbound } from '../outbound.mjs';

const mediaCache = createIntegrationCache({ blobStore: hostBlobStore, ingestMedia: hostMediaIngest.ingestMedia });

export function createCompanionAttachmentStage() {
  let directory: string | undefined;
  const staged = new Map<string, { file: string; attachment: BotGroupAttachment }>();
  let stagedBytes = 0;
  const discard = (key: string, entry: NonNullable<ReturnType<typeof staged.get>>) => {
    try { fs.unlinkSync(entry.file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    staged.delete(key);
    stagedBytes -= entry.attachment.size;
  };
  const ports: Required<Pick<ChatMediaPorts, 'findForegroundFile' | 'persistForegroundFile'>> = {
    findForegroundFile(roomId, mediaId, size) {
      const key = `${roomId}:${mediaId}`;
      const hit = staged.get(key);
      if (!hit) return undefined;
      const stat = fs.lstatSync(hit.file, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size === size && hit.attachment.size === size) return hit.attachment;
      discard(key, hit);
      return undefined;
    },
    persistForegroundFile(roomId, mediaId, name, mimeType, bytes, assertCurrent) {
      assertCurrent();
      directory ??= fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-attachment-'));
      const key = `${roomId}:${mediaId}`;
      const currentFile = ports.findForegroundFile(roomId, mediaId, bytes.length);
      if (currentFile) return currentFile;
      while (staged.size >= 64 || stagedBytes + bytes.length > 256 * 1024 * 1024) {
        const oldest = staged.entries().next().value;
        if (!oldest) throw new Error('INVALID_MEDIA_SIZE');
        discard(...oldest);
      }
      const extensions: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg',
        'image/gif': '.gif', 'image/webp': '.webp' };
      const extension = Object.hasOwn(extensions, mimeType) ? extensions[mimeType] : undefined;
      const file = path.join(directory, `${roomId}-${mediaId}${extension ?? path.extname(name).slice(0, 16)}`);
      assertCurrent();
      fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
      const attachment: BotGroupAttachment = { id: mediaId, name, mimeType, size: bytes.length,
        ...(extension
          ? { category: 'image', path: null, url: `xdt-file://local/?path=${encodeURIComponent(file)}` }
          : { category: 'file', path: file, url: null }) };
      staged.set(key, { file, attachment });
      stagedBytes += bytes.length;
      return attachment;
    },
  };
  return {
    ...ports,
    dispose() {
      const root = directory;
      directory = undefined;
      staged.clear();
      stagedBytes = 0;
      if (root) return fs.promises.rm(root, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

export function createHostCompanionMedia(api: CompanionApi, current: () => boolean, endpoint: string, fetchImpl = hostOutbound.outboundFetch,
  stage = createCompanionAttachmentStage()) {
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  const persistent = createPersistentImageCache(mediaCache, () => check);
  const core = createChatMediaCore({
    fetch: (url, init) => { check(); return fetchImpl(url, init); },
    readMedia: hostBlobStore.readFile,
    supportedMime: hostBlobStore.supportedMime,
    cacheGeneration: remoteMediaTraffic.generation,
    captureCacheValidity() {
      const valid = remoteMediaTraffic.capture();
      return () => { check(); valid(); };
    },
    persistentImageCache: (base, room, id, valid) => persistent(['chat-server', base, room, id], undefined, valid),
    isTransientGetTransportReset,
    findForegroundFile: stage.findForegroundFile,
    persistForegroundFile: stage.persistForegroundFile,
  }, api, current, endpoint);
  return { ...core, dispose: stage.dispose };
}
