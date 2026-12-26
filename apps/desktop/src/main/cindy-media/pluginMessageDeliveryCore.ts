import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentInputSerializedFile } from '../../shared/agentInputQueue.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { adoptStagedInboundFiles, stageInboundFile } from '../im/shared/inboundFileStaging.js';
import { FILE_MIME, invalidAttachment, type PluginMessageItem } from './pluginMessageAttachmentsCore.js';
import type { createBlobStore } from './blobStore.js';
import type { createMediaIngest } from './ingestCore.js';

const inFlight = new Set<string[]>();
export function collectPluginAttachmentPayloadTexts(): string[] {
  return [...inFlight].map(urls => JSON.stringify(urls));
}
interface DeliveryOptions {
  sessionId?: string;
  contextItems?: PluginMessageItem[];
  retainStaged?(): boolean;
}

interface DeliveryPorts {
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'blobUrl' | 'extForMime' | 'resolveSafe'>;
  ingestMedia: ReturnType<typeof createMediaIngest>['ingestMedia'];
}

export function createPluginMessageAttachmentsDeliverer(ports: DeliveryPorts) {
  return <T>(
    items: PluginMessageItem[],
    assertCurrent: () => void,
    deliver: (files: AgentInputSerializedFile[], contextFiles: AgentInputSerializedFile[]) => Promise<T>,
    options: DeliveryOptions = {},
  ) => deliverPluginMessage(ports, items, assertCurrent, deliver, options);
}

async function deliverPluginMessage<T>(
  { blobStore: { blobUrl, extForMime, resolveSafe }, ingestMedia }: DeliveryPorts,
  items: PluginMessageItem[],
  assertCurrent: () => void,
  deliver: (files: AgentInputSerializedFile[], contextFiles: AgentInputSerializedFile[]) => Promise<T>,
  options: DeliveryOptions = {},
): Promise<T> {
  assertCurrent();
  const contextItems = options.contextItems ?? [];
  if (!items.length && !contextItems.length) return deliver([], []);
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) throw Object.assign(new Error('HOST_NOT_READY'), { code: 'HOST_NOT_READY' });
  const guard = () => {
    assertCurrent();
    if (snapshot !== getCurrentDbClientSnapshot())
      throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' });
  };
  const urls = [...items, ...contextItems].filter(item => item.kind !== 'file')
    .map(item => blobUrl(item.hash, extForMime(item.mimeType) ?? '.bin'));
  inFlight.add(urls);
  const written: string[] = [];
  let handedOff = false;
  const store = async (item: PluginMessageItem, context: boolean): Promise<AgentInputSerializedFile> => {
    if (item.kind !== 'file') {
      const media = await ingestMedia({ buffer: item.buffer, mimeType: item.mimeType,
        isCache: context, refs: [], assertStillValid: guard }, snapshot.client.drizzle);
      guard();
      const image = item.kind === 'image';
      return { id: randomUUID(), name: item.name, originalName: item.name, category: image ? 'image' : 'file',
        path: image ? '' : resolveSafe(media.url).absPath, ext: media.ext, size: media.bytes,
        mimeType: media.mimeType, url: media.url };
    }
    if (!options.sessionId) throw invalidAttachment('deliver', 'SESSION_UNAVAILABLE');
    guard();
    const staged = await stageInboundFile({ integration: 'plugin', buffer: item.buffer, fileName: item.name }, guard);
    written.push(staged.absPath);
    guard();
    const attachment = { kind: 'file' as const, absPath: staged.absPath, originalName: item.name, mimeType: FILE_MIME };
    if (!context) {
      await adoptStagedInboundFiles(options.sessionId, [attachment]);
      written[written.length - 1] = attachment.absPath;
    }
    guard();
    return { id: randomUUID(), name: item.name, originalName: item.name, category: 'file',
      path: attachment.absPath, ext: path.extname(attachment.absPath).toLowerCase(),
      size: item.buffer.length, mimeType: FILE_MIME };
  };
  try {
    const files: AgentInputSerializedFile[] = [];
    for (const item of items) files.push(await store(item, false));
    const contextFiles: AgentInputSerializedFile[] = [];
    for (const item of contextItems) contextFiles.push(await store(item, true));
    handedOff = true;
    return await deliver(files, contextFiles);
  } finally {
    inFlight.delete(urls);
    if (!handedOff || options.retainStaged?.() === false) {
      await Promise.all(written.map(file => fs.rm(file, { force: true }).catch(() => undefined)));
    }
  }
}
