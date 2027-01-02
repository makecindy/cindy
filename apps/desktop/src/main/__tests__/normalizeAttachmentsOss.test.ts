import assert from 'node:assert/strict';
import { parseUserContent } from '../../renderer/lib/imageRef.js';

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/test-attach' } }));

const sessionRow = vi.hoisted(() => vi.fn());
vi.mock('../localDb/sessionDispatchSnapshot.js', () => ({ getSessionRowSnapshotStrict: sessionRow }));
const writeFile = vi.hoisted(() => vi.fn(async () => {}));
const mkdir = vi.hoisted(() => vi.fn(async () => {}));
const chmod = vi.hoisted(() => vi.fn(async () => {}));
const lstat = vi.hoisted(() =>
  vi.fn(async (target: string) => {
    if (target.endsWith('.cindy-owner.json')) {
      throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    }
    return { isDirectory: () => true, isSymbolicLink: () => false };
  }),
);
const readFile = vi.hoisted(() => vi.fn(async () => Buffer.from('image-bytes')));
vi.mock('node:fs/promises', () => ({
  default: { access: vi.fn(async () => {}), writeFile, mkdir, chmod, lstat, readFile, rm: vi.fn(async () => {}) },
  writeFile,
  mkdir,
  chmod,
  lstat,
  readFile,
  rm: vi.fn(async () => {}),
}));

const copyFromPath = vi.hoisted(() => vi.fn());
const extractChatFolder = vi.hoisted(() => vi.fn());
vi.mock('../file-browser/chat-folder-transfer.js', () => ({ extractChatFolder }));
const removeFile = vi.hoisted(() => vi.fn(async () => {}));
const resolveSafe = vi.hoisted(() => vi.fn());
vi.mock('../imageCacheStore.desktop.js', () => ({
  copyFromPath,
  removeFile,
  resolveSafe,
  collectSessionImageUrls: vi.fn(() => []),
}));

const BLOB_HASH = 'a'.repeat(64);
const BLOB_URL = `cindy-media://blobs/${BLOB_HASH}.png`;
const ingestMedia = vi.hoisted(() => vi.fn());
vi.mock('../cindy-media/ingest.js', () => ({ ingestMedia }));
const removeRefById = vi.hoisted(() => vi.fn(async () => 1));
const mockDb = vi.hoisted(() => ({}));
vi.mock('../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: mockDb }) }));
vi.mock('../cindy-media/ledger.js', () => ({ removeRefById }));
const recycleRolledBackBlob = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../cindy-media/recycler.js', () => ({ recycleRolledBackBlob }));
const blobResolveSafe = vi.hoisted(() => vi.fn());
vi.mock('../cindy-media/blobStore.desktop.js', () => ({
  resolveSafe: blobResolveSafe,
  mimeForExt: (ext: string) =>
    (
      ({
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
      }) as Record<string, string>
    )[ext] ?? null,
  supportedMime: (m: string) =>
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4'].includes(m),
}));

const downloadToFile = vi.hoisted(() => vi.fn(async () => {}));
const copyPeerAttachment = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../device-link/peerAttachmentStore', () => ({ copyPeerAttachment }));
const removeRemote = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../device-link/mediaTransfer.desktop.js', () => ({ downloadToFile, removeRemote }));

const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn, error: vi.fn() }),
}));

import {
  materializeDirectSendOssAttachments,
  normalizeUserMessage,
  materializeQueuedOssAttachmentsDeferred,
  collectQueuedAttachmentRefs,
} from '../maker-ipc/normalizeAttachments.desktop';
import { QueuedAttachmentOwnershipRegistry } from '../maker-ipc/queuedAttachmentOwnership';
import { agentNetMediaBackendError } from '../device-link/agentNetMediaFailure.js';
import { buildAttachmentOssRef, buildLegacyAttachmentOssRef } from '../../shared/attachmentOssRef';
import { buildPeerAttachmentRef } from '@cindy/device-link';
import { CHAT_FOLDER_MIME } from '../../shared/chatFolderAttachment';

const ATTACHMENT_SHA256 = 'a'.repeat(64);

describe('peer attachment materialization', () => {
  it('ingests a staged image through existing media ownership without touching OSS', async () => {
    const metadata = { ticket: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', size: 11, sha256: ATTACHMENT_SHA256, mimeType: 'image/png' };
    const ref = buildPeerAttachmentRef(metadata);
    const materialized = await materializeQueuedOssAttachmentsDeferred('sess-1', {
      files: [{ path: ref, url: ref, mimeType: 'image/png', category: 'image', ext: '.png' }],
      persistedContent: JSON.stringify({ images: [{ url: ref }] }),
    });
    const result = materialized.item as { files: Array<{ url: string }>; persistedContent: string };
    expect(copyPeerAttachment).toHaveBeenCalledWith(expect.objectContaining(metadata), expect.any(String), undefined);
    expect(copyPeerAttachment).toHaveBeenCalledTimes(1);
    expect(result.files[0].url).toBe(BLOB_URL);
    expect(JSON.parse(result.persistedContent).images[0].url).toBe(BLOB_URL);
    expect(ingestMedia).toHaveBeenCalledOnce();
    expect(downloadToFile).not.toHaveBeenCalled();
    expect(removeRemote).not.toHaveBeenCalled();
  });

  it('keeps the local copy when a queue edit saves the same attachment again', async () => {
    const metadata = { ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', size: 11, sha256: ATTACHMENT_SHA256, mimeType: 'image/png' };
    const ref = buildPeerAttachmentRef(metadata);
    const enqueued = await materializeQueuedOssAttachmentsDeferred('sess-1', {
      files: [{ path: ref, url: ref, mimeType: 'image/png', category: 'image', ext: '.png' }],
      persistedContent: JSON.stringify({ text: 'before', images: [{ url: ref }] }),
    });
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerId = registry.register('sess-1', 'client-1', enqueued.cleanupLocalMaterialization, {
      parts: enqueued.materializedParts,
    });
    registry.activateCurrentOwner('sess-1', 'client-1', ownerId!);

    const queued = enqueued.item as { files: unknown[]; persistedContent: string };
    const edited = await materializeQueuedOssAttachmentsDeferred('sess-1', {
      files: queued.files,
      persistedContent: JSON.stringify({ ...JSON.parse(queued.persistedContent), text: 'after' }),
    });
    expect(edited.cleanupLocalMaterialization).toBeUndefined();
    const replacementRefs = collectQueuedAttachmentRefs(edited.item);
    const survivor = registry.retainReferencedOwners('sess-1', 'client-1', null, (value) =>
      replacementRefs.has(value),
    );
    await registry.discardClient('sess-1', 'client-1', survivor ?? undefined);

    expect(survivor).toBe(ownerId);
    expect(removeRefById).not.toHaveBeenCalled();
  });

  it('releases only the attachment a queue edit removed from one enqueue', async () => {
    const hashA = 'b'.repeat(64);
    const hashB = 'c'.repeat(64);
    ingestMedia
      .mockResolvedValueOnce({ hash: hashA, ext: '.png', mimeType: 'image/png', bytes: 11, url: `cindy-media://blobs/${hashA}.png`, deduplicated: false, refIds: ['ref-a'] })
      .mockResolvedValueOnce({ hash: hashB, ext: '.png', mimeType: 'image/png', bytes: 11, url: `cindy-media://blobs/${hashB}.png`, deduplicated: false, refIds: ['ref-b'] });
    const refA = buildPeerAttachmentRef({ ticket: 'aaaaaaaa-0000-0000-0000-00000000000a', size: 11, sha256: hashA, mimeType: 'image/png' });
    const refB = buildPeerAttachmentRef({ ticket: 'aaaaaaaa-0000-0000-0000-00000000000b', size: 11, sha256: hashB, mimeType: 'image/png' });
    const enqueued = await materializeQueuedOssAttachmentsDeferred('sess-1', {
      files: [refA, refB].map((ref) => ({ path: ref, url: ref, mimeType: 'image/png', category: 'image', ext: '.png' })),
      persistedContent: JSON.stringify({ text: 'two', images: [{ url: refA }, { url: refB }] }),
    });
    expect(enqueued.materializedParts).toHaveLength(2);
    const registry = new QueuedAttachmentOwnershipRegistry();
    const ownerId = registry.register('sess-1', 'client-1', enqueued.cleanupLocalMaterialization, {
      parts: enqueued.materializedParts,
    });
    registry.activateCurrentOwner('sess-1', 'client-1', ownerId!);

    const queued = enqueued.item as { files: unknown[]; persistedContent: string };
    const persisted = JSON.parse(queued.persistedContent) as { images: unknown[] };
    const edited = await materializeQueuedOssAttachmentsDeferred('sess-1', {
      files: queued.files.slice(0, 1),
      persistedContent: JSON.stringify({ text: 'one', images: persisted.images.slice(0, 1) }),
    });
    const replacementRefs = collectQueuedAttachmentRefs(edited.item);
    const survivor = registry.retainReferencedOwners('sess-1', 'client-1', null, (value) =>
      replacementRefs.has(value),
    );
    await registry.discardClient('sess-1', 'client-1', survivor ?? undefined);

    expect(survivor).toBe(ownerId);
    expect(removeRefById.mock.calls).toEqual([['ref-b', mockDb]]);
    expect(recycleRolledBackBlob).toHaveBeenCalledWith(hashB, mockDb);
    expect(recycleRolledBackBlob).not.toHaveBeenCalledWith(hashA, mockDb);

    await registry.discardClient('sess-1', 'client-1');
    expect(removeRefById.mock.calls).toEqual([['ref-b', mockDb], ['ref-a', mockDb]]);
  });
});

describe('queued attachment cleanup regression', () => {
  it('keeps earlier OSS objects retryable when a later integrity ref rejects the queue', async () => {
    const first = buildAttachmentOssRef({ ossKey: 'oss/first.png', mimeType: 'image/png' });
    const second = buildAttachmentOssRef({
      ossKey: 'oss/second.pdf',
      mimeType: 'application/pdf',
      size: 3,
      sha256: ATTACHMENT_SHA256,
    });
    downloadToFile.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === 'oss/second.pdf') {
        throw Object.assign(new Error('integrity mismatch'), { name: 'AttachmentIntegrityError' });
      }
    });

    await expect(
      materializeQueuedOssAttachmentsDeferred('sess-1', {
        files: [
          { path: first, mimeType: 'image/png' },
          { path: second, mimeType: 'application/pdf' },
        ],
      }),
    ).rejects.toThrow();
    expect(removeRefById).toHaveBeenCalledWith('ref-1', mockDb);
    expect(removeRemote).toHaveBeenCalledWith('oss/second.pdf');
    expect(removeRemote).not.toHaveBeenCalledWith('oss/first.png');
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  sessionRow.mockResolvedValue({ remoteHostId: null, agentDeviceId: null, workingDir: '/work', source: 'desktop' });
  downloadToFile.mockResolvedValue(undefined);
  readFile.mockResolvedValue(Buffer.from('image-bytes'));
  ingestMedia.mockResolvedValue({
    hash: BLOB_HASH,
    ext: '.png',
    mimeType: 'image/png',
    bytes: 11,
    url: BLOB_URL,
    deduplicated: false,
    refIds: ['ref-1'],
  });
  removeRefById.mockResolvedValue(1);
  blobResolveSafe.mockImplementation((url: string) => ({
    absPath: `/blobs/${url.slice('cindy-media://blobs/'.length)}`,
    mimeType: 'image/png',
    hash: BLOB_HASH,
  }));
});

describe('normalizeUserMessage — device-link 出方向 OSS 引用物化', () => {
  it.each([
    [{ code: 'OSS_DOWNLOAD_STALLED' }, 'download_timeout'],
    [{ code: 'OSS_DOWNLOAD_FAILED', status: 503 }, 'download_http_503'],
    [{ code: 'OSS_DOWNLOAD_FAILED', status: '403?private' }, 'download_failed'],
    [{ code: 'OSS_DOWNLOAD_EMPTY' }, 'download_empty'],
    [{ name: 'AttachmentIntegrityError' }, 'integrity_mismatch'],
    [{ message: 'AGENT_NET_MEDIA_SOURCE_UNAVAILABLE' }, 'media_backend_unavailable'],
    [{ code: 'ENOSPC' }, 'local_storage_failed'],
    [{ code: 'untrusted-private-code' }, 'unknown'],
  ] as const)('reports only a safe reason for %j on both send paths', async (fields, reason) => {
    const ref = buildAttachmentOssRef({ ossKey: 'k/file', size: 3, sha256: ATTACHMENT_SHA256 });
    const error = Object.assign(new Error('private-path https://example.invalid/?private'), fields);
    downloadToFile.mockRejectedValue(error);
    const file = { type: 'file', path: ref };
    const suffix = reason === 'unknown' ? '' : ` (${reason})`;
    const failure = {
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
      message: `[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed${suffix}`,
    };
    await expect(normalizeUserMessage('sess-1', { type: 'user', content: [file] })).rejects.toMatchObject(failure);
    await expect(materializeQueuedOssAttachmentsDeferred('sess-1', { files: [file] })).rejects.toMatchObject(failure);
    expect(warn).toHaveBeenCalledWith('materialize queued oss attachment failed', { reason });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  });

  it('limits media backend warnings per reason across attachment send paths', async () => {
    const ref = buildAttachmentOssRef({ ossKey: 'k/file', size: 3, sha256: ATTACHMENT_SHA256 });
    const file = { type: 'file', path: ref };
    const message = { type: 'user', content: [file] };
    const failure = {
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
      message: '[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (media_backend_unavailable)',
    };
    const send = () => materializeDirectSendOssAttachments('sess-1', message, undefined);
    const backendWarnings = () => warn.mock.calls.filter(([event]) => event === 'media_backend_unavailable');
    const identityWarning = ['media_backend_unavailable', 'identity_unavailable'];
    const certWarning = ['media_backend_unavailable', 'cert_expired'];

    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      downloadToFile.mockRejectedValue(agentNetMediaBackendError('AGENT_NET_MEDIA_SOURCE_UNAVAILABLE', 'identity_unavailable'));
      await expect(send()).rejects.toMatchObject(failure);
      expect(backendWarnings()).toEqual([identityWarning]);

      vi.advanceTimersByTime(59_999);
      await expect(materializeQueuedOssAttachmentsDeferred('sess-2', { files: [file] })).rejects.toMatchObject(failure);
      expect(backendWarnings()).toEqual([identityWarning]);

      downloadToFile.mockRejectedValueOnce(agentNetMediaBackendError('AGENT_NET_MEDIA_SOURCE_UNAVAILABLE', 'cert_expired'));
      await expect(send()).rejects.toMatchObject(failure);
      expect(backendWarnings()).toEqual([identityWarning, certWarning]);

      vi.advanceTimersByTime(1);
      await expect(send()).rejects.toMatchObject(failure);
      expect(backendWarnings()).toEqual([identityWarning, certWarning, identityWarning]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['undici network failure', Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    }), 'download_failed'],
    ['request timeout', Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    }), 'download_timeout'],
    ['presign service unavailable', Object.assign(new Error('请求失败 (503)'), {
      code: 'UNAVAILABLE', statusCode: 503,
    }), 'download_http_503'],
    ['presign network error', Object.assign(new Error('Network Error'), {
      code: 'NETWORK_ERROR', statusCode: 0,
    }), 'download_failed'],
    ['media backend request failure', Object.assign(new Error('MEDIA_STORAGE_READ_FAILED'), {
      code: 'MEDIA_STORAGE_READ_FAILED', status: 404,
    }), 'download_http_404'],
    ['local disk permission failure', Object.assign(new Error('EACCES: permission denied'), {
      code: 'EACCES',
    }), 'local_storage_failed'],
    ['windows file lock failure', Object.assign(new Error('EBUSY: resource busy or locked'), {
      code: 'EBUSY',
    }), 'local_storage_failed'],
    ['offline computer', Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }), 'peer_unavailable'],
    ['computer that is not reached yet', Object.assign(new Error('not reached'), { code: 'NOT_CONNECTED' }), 'peer_unavailable'],
  ] as const)('classifies %s as %s on both send paths', async (_label, error, reason) => {
    const ref = buildAttachmentOssRef({ ossKey: 'k/file', size: 3, sha256: ATTACHMENT_SHA256 });
    downloadToFile.mockRejectedValue(error);
    const file = { type: 'file', path: ref };
    await expect(normalizeUserMessage('sess-1', { type: 'user', content: [file] })).rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
      message: `[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (${reason})`,
    });
    await expect(materializeQueuedOssAttachmentsDeferred('sess-1', { files: [file] })).rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
      message: `[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (${reason})`,
    });
    expect(warn).toHaveBeenCalledWith('materialize queued oss attachment failed', { reason });
  });

  it.each([
    ['FILE_PEER_DENIED', 'peer_denied'],
    ['FILE_PEER_CANCELLED', 'peer_cancelled'],
    ['FILE_PEER_ATTACHMENT_UNAVAILABLE', 'peer_unavailable'],
    ['FILE_PEER_INTEGRITY', 'integrity_mismatch'],
  ])('classifies %s without forwarding the ticket', async (message, reason) => {
    const ref = buildPeerAttachmentRef({ ticket: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', size: 11, sha256: ATTACHMENT_SHA256, mimeType: 'image/png' });
    copyPeerAttachment.mockRejectedValueOnce(new Error(message));
    await expect(materializeQueuedOssAttachmentsDeferred('sess-1', { files: [{ path: ref }] })).rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
      message: `[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (${reason})`,
    });
  });

  it('OSS 引用块 → 流式下载到临时文件 → path 变本地 → 删 OSS', async () => {
    const ref = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/u/x.png',
      mimeType: 'image/png',
    });
    const out = await normalizeUserMessage('sess-1', {
      type: 'user',
      content: [
        { type: 'text', text: 'hi' },
        { type: 'image', path: ref },
      ],
    });
    expect(downloadToFile).toHaveBeenCalledTimes(1);
    const [ossKeyArg, destArg] = downloadToFile.mock.calls[0] as unknown as [string, string];
    expect(ossKeyArg).toBe('cindy/device-link/u/x.png');
    expect(destArg).toMatch(/cindy-attachments(?:-\d+)?[\\/]v2-[^\\/]+[\\/]sess-1[\\/].+\.png$/);
    const block = (out as {
      content: Array<{ type: string; path?: string; mimeType?: string; pathOrigin?: string }>;
    })
      .content[1];
    expect(block.path).toBe(destArg);
    expect(block.mimeType).toBe('image/png');
    expect(block.pathOrigin).toBe('desktop-host');
    expect(removeRemote).toHaveBeenCalledWith('cindy/device-link/u/x.png');
  });

  it('下载失败时整条拒绝，保留远端引用供重试并清理本次临时文件', async () => {
    downloadToFile.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('OSS GET 失败 (404)'));
    const ref = (ossKey: string) => buildAttachmentOssRef({ ossKey });
    await expect(normalizeUserMessage('sess-1', {
      type: 'user',
      content: [
        { type: 'text', text: 'hi' },
        { type: 'image', path: ref('k/a.png') },
        { type: 'image', path: ref('k/b.png') },
      ],
    })).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    const { default: fs } = await import('node:fs/promises');
    expect(downloadToFile).toHaveBeenCalledTimes(2);
    for (const [, destination] of downloadToFile.mock.calls as unknown as [string, string][]) {
      expect(fs.rm).toHaveBeenCalledWith(destination, { force: true });
    }
    expect(removeRemote).not.toHaveBeenCalled();
  });

  it('keeps a legacy phone’s no-integrity file compatible when a download fails', async () => {
    const legacy = buildLegacyAttachmentOssRef({ ossKey: 'old/file', originalName: 'old.txt' });
    downloadToFile.mockRejectedValue(new Error('offline'));
    const message = { type: 'user' as const, content: [{ type: 'text', text: 'hi' }, { type: 'file', path: legacy }] };
    const prepared = await materializeDirectSendOssAttachments('sess-1', message, undefined);
    await expect(normalizeUserMessage('sess-1', prepared.message as typeof message)).resolves.toEqual({
      type: 'user', content: [{ type: 'text', text: 'hi' }],
    });
    expect(removeRemote).not.toHaveBeenCalled();

    downloadToFile.mockResolvedValueOnce(undefined);
    const cachedUrl = 'xdt-image://sess-1/old.txt';
    copyFromPath.mockResolvedValueOnce({ url: cachedUrl });
    resolveSafe.mockImplementationOnce(() => { throw new Error('private cache path'); });
    await expect(materializeDirectSendOssAttachments('sess-1', message, undefined)).rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
      message: '[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed',
    });
    expect(removeFile).toHaveBeenCalledWith(cachedUrl);
    expect(removeRemote).not.toHaveBeenCalled();
  });

  it('带完整性声明的新引用下载失败 → 阻止整条消息进入 agent', async () => {
    downloadToFile.mockRejectedValue(new Error('附件下载不完整'));
    const ref = buildAttachmentOssRef({
      ossKey: 'k/x.png',
      size: 3,
      sha256: ATTACHMENT_SHA256,
    });

    await expect(
      normalizeUserMessage('sess-1', {
        type: 'user',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image', path: ref },
        ],
      }),
    ).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });

    expect(downloadToFile).toHaveBeenCalledWith('k/x.png', expect.any(String), {
      size: 3,
      sha256: ATTACHMENT_SHA256,
    });
  });

  it('普通文本消息 → 原样,不触发下载', async () => {
    const out = await normalizeUserMessage('sess-1', 'plain text');
    expect(out).toBe('plain text');
    expect(downloadToFile).not.toHaveBeenCalled();
  });
});

describe('materializeQueuedOssAttachmentsDeferred — 出方向 files[] + persistedContent 一次性物化', () => {
  it.each([false, true])('owns a folder through ordinary attachment materialization (extraction fails: %s)', async fails => {
    const ref = buildAttachmentOssRef({
      ossKey: 'oss/folder.bin', mimeType: CHAT_FOLDER_MIME,
      originalName: 'docs', size: 100, sha256: ATTACHMENT_SHA256,
    });
    copyFromPath.mockResolvedValue({ url: 'xdt-image://sess-1/archive.bin' });
    resolveSafe.mockReturnValue({ absPath: '/cache/sess-1/archive.bin' });
    if (fails) extractChatFolder.mockRejectedValueOnce(new Error('INCOMPLETE_FOLDER'));
    else extractChatFolder.mockResolvedValueOnce('/cache/sess-1/archive.bin.contents');
    const materializing = materializeQueuedOssAttachmentsDeferred('sess-1', {
      files: [{ path: ref, mimeType: CHAT_FOLDER_MIME }],
      persistedContent: JSON.stringify({ files: [{ name: 'docs', path: ref }] }),
    });
    if (fails) {
      await expect(materializing).rejects.toThrow();
      expect(removeFile).toHaveBeenCalledWith('xdt-image://sess-1/archive.bin');
    } else {
      const result = await materializing;
      const item = result.item as { files: Array<{ path: string }>; persistedContent: string };
      expect(item.files[0].path).toBe('/cache/sess-1/archive.bin.contents');
      expect(JSON.parse(item.persistedContent).files[0].path).toBe(item.files[0].path);
      expect(downloadToFile).toHaveBeenCalledOnce();
      expect(extractChatFolder).toHaveBeenCalledOnce();
      expect(removeFile).not.toHaveBeenCalled();
      expect(result.materializedParts?.[0].refs).toContain(item.files[0].path);
      await result.cleanupBeforeAcceptance?.();
      expect(removeFile).toHaveBeenCalledWith('xdt-image://sess-1/archive.bin');
    }
  });
  it('files[] 与 persistedContent 共用同一 OSS 引用 → 只下载/入库一次,删 OSS 一次;图片入总仓、非媒体走老缓存', async () => {
    const imgRef = buildAttachmentOssRef({
      ossKey: 'oss/img.png',
      mimeType: 'image/png',
      originalName: 'a.png',
    });
    const fileRef = buildAttachmentOssRef({
      ossKey: 'oss/doc.pdf',
      mimeType: 'application/pdf',
      originalName: 'd.pdf',
    });
    copyFromPath.mockImplementation(async ({ originalName }: { originalName: string }) => ({
      url: `xdt-image://sess-1/cached-${originalName}`,
      filename: `cached-${originalName}`,
    }));
    resolveSafe.mockImplementation((url: string) => ({
      absPath: `/cache/${url.replace('xdt-image://', '')}`,
      mimeType: 'x',
    }));

    const item = {
      clientId: 'c1',
      files: [
        { url: imgRef, path: imgRef, mimeType: 'image/png', category: 'image' },
        { url: fileRef, path: fileRef, mimeType: 'application/pdf', category: 'file' },
      ],
      persistedContent: JSON.stringify({
        text: 'hi',
        images: [{ url: imgRef, mimeType: 'image/png', originalName: 'a.png' }],
        files: [{ name: 'd.pdf', path: fileRef }],
      }),
    };

    const materialized = await materializeQueuedOssAttachmentsDeferred('sess-1', item);
    const out = materialized.item as typeof item;

    expect(downloadToFile).toHaveBeenCalledTimes(2);
    expect(removeRemote).not.toHaveBeenCalled();
    expect(typeof materialized.cleanupAfterAcceptance).toBe('function');
    materialized.cleanupAfterAcceptance?.();
    expect(removeRemote).toHaveBeenCalledTimes(2);
    expect(removeRemote).toHaveBeenCalledWith('oss/img.png');
    expect(removeRemote).toHaveBeenCalledWith('oss/doc.pdf');

    expect(ingestMedia).toHaveBeenCalledTimes(1);
    expect(ingestMedia.mock.calls[0][0]).toMatchObject({
      mimeType: 'image/png',
      refs: [{ refKind: 'session-attachment', refId: 'sess-1', originSessionId: 'sess-1' }],
    });
    expect(copyFromPath).toHaveBeenCalledTimes(1);

    const f = out.files as Array<{ url: string; path: string; base64?: unknown }>;
    expect(f[0].url).toBe(BLOB_URL);
    expect(f[0].path).toBe(`/blobs/${BLOB_HASH}.png`);
    expect(f[0].base64).toBeUndefined();

    const pc = JSON.parse(out.persistedContent) as {
      images: Array<{ url: string }>;
      files: Array<{ path: string }>;
    };
    expect(pc.images[0].url).toBe(BLOB_URL);
    expect(pc.files[0].path).toBe('/cache/sess-1/cached-d.pdf');
  });

  it('无 OSS 引用(本机会话)→ 原样返回,不下载/不入库', async () => {
    const item = {
      clientId: 'c1',
      files: [{ url: 'xdt-image://sess-1/local.png', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({
        text: 'hi',
        images: [{ url: 'xdt-image://sess-1/local.png' }],
        files: [],
      }),
    };
    const { item: out } = await materializeQueuedOssAttachmentsDeferred('sess-1', item);
    expect(out).toBe(item);
    expect(downloadToFile).not.toHaveBeenCalled();
    expect(copyFromPath).not.toHaveBeenCalled();
    expect(removeRemote).not.toHaveBeenCalled();
  });

  it('images[].url 为被控端本机绝对路径图片(手机文件浏览器发送)→ 读字节入总仓改写为 cindy-media://,不删源文件', async () => {
    const item = {
      clientId: 'c1',
      files: [{ path: '/workdir/assets/photo.png', mimeType: 'image/png', category: 'image' }],
      persistedContent: JSON.stringify({
        text: '看下这张',
        images: [
          { url: '/workdir/assets/photo.png', mimeType: 'image/png', originalName: 'photo.png' },
        ],
        files: [],
      }),
    };

    const materialized = await materializeQueuedOssAttachmentsDeferred('sess-1', item);
    const out = materialized.item as typeof item;

    expect(readFile).toHaveBeenCalledWith('/workdir/assets/photo.png');
    expect(ingestMedia).toHaveBeenCalledTimes(1);
    expect(ingestMedia.mock.calls[0][0]).toMatchObject({
      mimeType: 'image/png',
      refs: [{ refKind: 'session-attachment', refId: 'sess-1', originSessionId: 'sess-1' }],
    });
    expect(copyFromPath).not.toHaveBeenCalled();
    expect(downloadToFile).not.toHaveBeenCalled();
    expect(removeRemote).not.toHaveBeenCalled();

    const pc = JSON.parse(out.persistedContent) as {
      images: Array<{ url: string; originalName: string }>;
    };
    expect(pc.images[0].url).toBe(BLOB_URL);
    expect(pc.images[0].originalName).toBe('photo.png');
    const f = out.files as Array<{ path: string }>;
    expect(f[0].path).toBe('/workdir/assets/photo.png');
  });

  it('ingests available images for tasks with uncertain locality and keeps unreadable historical references', async () => {
    const file = { url: '/fixture/notes.png', mimeType: 'image/png', originalName: 'notes.png' };
    const item = { persistedContent: JSON.stringify({ text: 'notes', images: [file] }) };
    for (const row of [null, { remoteHostId: null, workingDir: null }, { source: 'review' },
      { source: 'side-chat', workingDir: '/work' }, { agentDeviceId: 'other-computer' }]) {
      sessionRow.mockResolvedValue(row);
      const result = await materializeQueuedOssAttachmentsDeferred('task', item);
      const history = parseUserContent((result.item as typeof item).persistedContent);
      expect(history.images).toEqual([{ ...file, url: BLOB_URL }]);
    }
    expect(ingestMedia).toHaveBeenCalledTimes(5);
    readFile.mockRejectedValueOnce(Object.assign(new Error('fixture was removed'), { code: 'ENOENT' }));
    await expect(materializeQueuedOssAttachmentsDeferred('unknown', item)).resolves.toMatchObject({ item });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('materialize local image'), { reason: 'source_unavailable' });
    sessionRow.mockResolvedValue({ remoteHostId: 'ssh' });
    readFile.mockClear();
    await expect(materializeQueuedOssAttachmentsDeferred('ssh', item)).resolves.toMatchObject({ item });
    expect(readFile).not.toHaveBeenCalled();
  });

  it.each(['ingest', 'resolve'] as const)('retains only the original failed image after uncertain-location %s', async stage => {
    sessionRow.mockResolvedValue({ source: 'side-chat' });
    const images = ['first', 'failed', 'last'].map(name => ({
      url: `/fixture/${name}.png`, mimeType: 'image/png', originalName: `${name}.png`,
    }));
    const blobs = ['a', 'b', 'c'].map((letter, i) => ({
      hash: letter.repeat(64), ext: '.png', url: `cindy-media://blobs/${letter.repeat(64)}.png`, refIds: [`ref-${i}`],
    }));
    const fault = new Error('fixture fault after source read');
    let next = 0;
    ingestMedia.mockImplementation(async () => {
      const blob = blobs[next++];
      if (stage === 'ingest' && blob === blobs[1]) throw fault;
      return blob;
    });
    blobResolveSafe.mockImplementation((url: string) => {
      if (url === blobs[1].url) throw fault;
      return { absPath: '/blobs/' + url.split('/').at(-1), mimeType: 'image/png' };
    });
    const item = { persistedContent: JSON.stringify({ text: 'three images', images }) };
    const result = await materializeQueuedOssAttachmentsDeferred('derived', item);
    const saved = JSON.parse((result.item as typeof item).persistedContent);
    expect(saved).toEqual({ text: 'three images', images: [{ ...images[0], url: blobs[0].url }, images[1], { ...images[2], url: blobs[2].url }] });
    expect(ingestMedia.mock.calls[1][0].buffer).toEqual(Buffer.from('image-bytes'));
    expect(warn).toHaveBeenCalledWith('materialize local image path failed, leaving ref', { reason: 'unknown' });
    expect(result.materializedParts?.map(part => part.refs[0])).toEqual([blobs[0].url, blobs[2].url]);
    const failedRefs = stage === 'resolve' ? [['ref-1', mockDb]] : [];
    expect(removeRefById.mock.calls).toEqual(failedRefs);
    expect(recycleRolledBackBlob.mock.calls).toEqual(stage === 'resolve' ? [[blobs[1].hash, mockDb]] : []);
    await result.cleanupBeforeAcceptance?.();
    await result.cleanupBeforeAcceptance?.();
    expect(removeRefById.mock.calls).toEqual([...failedRefs, ['ref-0', mockDb], ['ref-2', mockDb]]);
  });

  it('retains an uncertain-location raw image when its MIME cannot be identified', async () => {
    sessionRow.mockResolvedValue(null);
    const store = await import('../cindy-media/blobStore.desktop.js');
    const identify = vi.spyOn(store, 'mimeForExt').mockReturnValueOnce(null);
    try {
      const item = { persistedContent: JSON.stringify({ images: [{ url: '/fixture/photo.png' }] }) };
      await expect(materializeQueuedOssAttachmentsDeferred('unknown', item)).resolves.toMatchObject({ item });
      expect(warn).toHaveBeenCalledWith('materialize local image path failed, leaving ref', expect.anything());
      expect(readFile).not.toHaveBeenCalled();
      expect(ingestMedia).not.toHaveBeenCalled();
    } finally { identify.mockRestore(); }
  });

  it('rejects the complete known-local input after a raw image was read but ingest failed', async () => {
    ingestMedia.mockRejectedValueOnce(new Error('fixture ingest failed'));
    const item = { persistedContent: JSON.stringify({ images: [{ url: '/fixture/local.png' }] }) };
    await expect(materializeQueuedOssAttachmentsDeferred('local', item)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    expect(ingestMedia.mock.calls[0][0].buffer).toEqual(Buffer.from('image-bytes'));
    expect(removeRefById).not.toHaveBeenCalled();
  });

  it('本机绝对路径图片读取失败时整条拒绝，远端工作区路径保持远端引用', async () => {
    readFile.mockRejectedValue(new Error('ENOENT'));
    const item = {
      clientId: 'c1',
      persistedContent: JSON.stringify({
        text: 'hi',
        images: [{ url: '/gone/missing.png', mimeType: 'image/png', originalName: 'missing.png' }],
        files: [],
      }),
    };
    const failure = { code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED', message: '[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed' };
    await expect(materializeQueuedOssAttachmentsDeferred('sess-1', item)).rejects.toMatchObject(failure);
    sessionRow.mockResolvedValueOnce({ remoteHostId: 'ssh' });
    await expect(materializeQueuedOssAttachmentsDeferred('remote-task', item)).resolves.toMatchObject({ item });
    sessionRow.mockResolvedValueOnce({ remoteHostId: 'ssh' });
    const remoteImage = { type: 'user' as const, content: [{ type: 'image', path: '/remote-only/missing.png' }] };
    const { default: disk } = await import('node:fs/promises');
    vi.mocked(disk.access).mockClear();
    await expect(normalizeUserMessage('remote-task', remoteImage)).resolves.toEqual(remoteImage);
    expect(disk.access).not.toHaveBeenCalled();
    const localImage = { type: 'image', path: '/desktop/pic.png', pathOrigin: 'desktop-host' };
    sessionRow.mockResolvedValueOnce({ remoteHostId: 'ssh' });
    const prepared = await materializeQueuedOssAttachmentsDeferred('remote-task', { files: [localImage] });
    expect(prepared.item).toMatchObject({ files: [localImage] });
    expect(disk.access).not.toHaveBeenCalled();
    readFile.mockResolvedValueOnce(Buffer.from('selected image'));
    const selected = { ...localImage, path: '/workspace/selected.png' };
    const mixed = await materializeQueuedOssAttachmentsDeferred('local', {
      files: [{ ...selected, base64: 'aGk=' }, selected],
      persistedContent: JSON.stringify({ images: [{ url: selected.path }] }),
    });
    expect(mixed.item).toMatchObject({ files: [{ base64: 'aGk=' }, { url: BLOB_URL }] });
    const malformed = 'cindy-oss-attach://%';
    const message = { type: 'user' as const, content: [{ type: 'file', path: malformed }] };
    await expect(normalizeUserMessage('sess-1', message)).rejects.toMatchObject(failure);
    await expect(materializeDirectSendOssAttachments('sess-1', message, undefined)).rejects.toMatchObject(failure);
    await expect(materializeQueuedOssAttachmentsDeferred('sess-1', { files: [{ path: malformed }] })).rejects.toMatchObject(failure);
  });

  it('非图片扩展的绝对路径不触发物化(仅 png/jpg/jpeg/gif/webp 准入)', async () => {
    const item = {
      clientId: 'c1',
      persistedContent: JSON.stringify({
        text: 'hi',
        images: [
          { url: '/workdir/report.pdf', mimeType: 'application/pdf', originalName: 'report.pdf' },
        ],
        files: [{ name: 'notes.txt', path: '/workdir/notes.txt' }],
      }),
    };
    const { item: out } = await materializeQueuedOssAttachmentsDeferred('sess-1', item);
    expect(out).toBe(item);
    expect(copyFromPath).not.toHaveBeenCalled();
  });

  it('无完整性字段的旧手机附件入队物化失败时保留引用，不删 OSS', async () => {
    const imgRef = buildLegacyAttachmentOssRef({ ossKey: 'oss/img.png', mimeType: 'image/png' });
    downloadToFile.mockRejectedValue(new Error('OSS GET 失败'));
    const item = {
      clientId: 'c1',
      files: [{ url: imgRef, path: imgRef, mimeType: 'image/png' }],
      persistedContent: '{"text":"hi"}',
    };
    const materialized = await materializeQueuedOssAttachmentsDeferred('sess-1', item);
    const out = materialized.item as typeof item;
    const f = out.files as Array<{ url: string }>;
    expect(f[0].url).toBe(imgRef);
    expect(removeRemote).not.toHaveBeenCalled();
  });

  it('排队消息的新引用校验失败 → 不入队且不保留伪引用', async () => {
    const ref = buildAttachmentOssRef({
      ossKey: 'oss/doc.pdf',
      mimeType: 'application/pdf',
      originalName: 'doc.pdf',
      size: 3,
      sha256: ATTACHMENT_SHA256,
    });
    downloadToFile.mockRejectedValue(new Error('附件完整性校验失败'));

    await expect(
      materializeQueuedOssAttachmentsDeferred('sess-1', {
        clientId: 'c1',
        files: [{ path: ref, mimeType: 'application/pdf' }],
        persistedContent: JSON.stringify({
          text: 'hi',
          images: [],
          files: [{ name: 'doc.pdf', path: ref }],
        }),
      }),
    ).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
  });
});

describe('materializeDirectSendOssAttachments — message + persistUserMessage 一次性物化', () => {
  it('同一危险文件只下载一次，agent path 与持久路径同时落到 .bin，发送 accepted 后才删 OSS', async () => {
    const ref = buildAttachmentOssRef({
      ossKey: 'oss/setup.bin',
      mimeType: 'application/octet-stream',
      originalName: 'setup.exe',
      size: 15,
      sha256: ATTACHMENT_SHA256,
    });
    copyFromPath.mockImplementation(async ({ originalName }: { originalName: string }) => ({
      url: `xdt-image://sess-1/cached-${originalName}.bin`,
      filename: `cached-${originalName}.bin`,
    }));
    resolveSafe.mockImplementation((url: string) => ({
      absPath: `/cache/${url.replace('xdt-image://', '')}`,
      mimeType: 'application/octet-stream',
    }));
    const persistedContent = JSON.stringify({
      text: 'run check',
      images: [],
      files: [
        {
          name: 'setup.exe',
          path: ref,
          size: 15,
          sha256: ATTACHMENT_SHA256,
        },
      ],
    });

    const out = await materializeDirectSendOssAttachments(
      'sess-1',
      {
        type: 'user',
        content: [
          { type: 'text', text: 'run check' },
          {
            type: 'file',
            path: ref,
            mimeType: 'application/octet-stream',
            originalName: 'setup.exe',
          },
        ],
      },
      { persistUserMessage: { clientId: 'c1', content: persistedContent } },
    );

    assert.equal(downloadToFile.mock.calls.length, 1);
    const copyArgs = copyFromPath.mock.calls[0]?.[0] as { originalName?: unknown } | undefined;
    assert.equal(copyArgs?.originalName, 'setup.exe');
    assert.equal(removeRemote.mock.calls.length, 0);
    assert.equal(typeof out.cleanupAfterAcceptance, 'function');
    assert.equal(typeof out.cleanupBeforeAcceptance, 'function');
    await out.cleanupBeforeAcceptance?.();
    expect(removeRemote).not.toHaveBeenCalled();
    expect(removeFile).toHaveBeenCalledWith('xdt-image://sess-1/cached-setup.exe.bin');
    out.cleanupAfterAcceptance?.();
    const removeCalls = removeRemote.mock.calls as unknown[][];
    assert.equal(removeCalls.length, 1);
    assert.equal(removeCalls[0]?.[0], 'oss/setup.bin');

    const block = (out.message as { content: Array<{ path?: string }> }).content[1];
    assert.equal(block.path, '/cache/sess-1/cached-setup.exe.bin');
    const pc = JSON.parse(
      (out.sendOpts as { persistUserMessage: { content: string } }).persistUserMessage.content,
    ) as { files: Array<{ name: string; path: string; url?: string }> };
    assert.deepEqual(pc.files[0], {
      name: 'setup.exe',
      path: '/cache/sess-1/cached-setup.exe.bin',
      url: 'xdt-image://sess-1/cached-setup.exe.bin',
      size: 15,
      sha256: ATTACHMENT_SHA256,
    });
  });

  it('cleans a cindy-media materialization and its ref before an unaccepted send', async () => {
    const ref = buildAttachmentOssRef({
      ossKey: 'oss/photo.png',
      mimeType: 'image/png',
      originalName: 'photo.png',
    });

    const out = await materializeDirectSendOssAttachments(
      'sess-1',
      { type: 'user', content: [{ type: 'file', path: ref, mimeType: 'image/png' }] },
      undefined,
    );

    await out.cleanupBeforeAcceptance?.();

    expect(removeRefById).toHaveBeenCalledWith('ref-1', mockDb);
    expect(recycleRolledBackBlob).toHaveBeenCalledWith(BLOB_HASH, mockDb);
    expect(removeRemote).not.toHaveBeenCalled();

    out.cleanupAfterAcceptance?.();
    expect(removeRemote).toHaveBeenCalledWith('oss/photo.png');
  });

  it('没有 OSS 引用时保持原对象，不产生文件 IO', async () => {
    const message = {
      type: 'user',
      content: [{ type: 'file', path: 'C:\\cache\\local.pdf', mimeType: 'application/pdf' }],
    };
    const sendOpts = {
      persistUserMessage: {
        content: JSON.stringify({
          text: '',
          images: [],
          files: [{ name: 'local.pdf', path: 'C:\\cache\\local.pdf' }],
        }),
      },
    };
    const out = await materializeDirectSendOssAttachments('sess-1', message, sendOpts);
    assert.deepEqual(out, { message, sendOpts });
    assert.equal(downloadToFile.mock.calls.length, 0);
  });

  it('materializing another OSS file does not strip an unrelated base64 image', async () => {
    const fileRef = buildAttachmentOssRef({
      ossKey: 'oss/doc.pdf',
      mimeType: 'application/pdf',
      originalName: 'doc.pdf',
    });
    copyFromPath.mockResolvedValue({
      url: 'xdt-image://sess-1/cached-doc.pdf',
      filename: 'cached-doc.pdf',
    });
    resolveSafe.mockReturnValue({
      absPath: '/cache/sess-1/cached-doc.pdf',
      mimeType: 'application/pdf',
    });
    const message = {
      type: 'user',
      content: [
        { type: 'image', base64: 'inline-image', mimeType: 'image/png' },
        { type: 'file', path: fileRef, mimeType: 'application/pdf' },
      ],
    };
    const out = await materializeDirectSendOssAttachments('sess-1', message, {
      persistUserMessage: {
        content: JSON.stringify({
          text: '',
          images: [],
          files: [{ name: 'doc.pdf', path: fileRef }],
        }),
      },
    });
    assert.deepEqual((out.message as typeof message).content[0], {
      type: 'image',
      base64: 'inline-image',
      mimeType: 'image/png',
    });
  });

  it('dangerous original names stay .bin even when a remote MIME claims image/png', async () => {
    const ref = buildAttachmentOssRef({
      ossKey: 'oss/spoofed.png',
      mimeType: 'image/png',
      originalName: 'setup.exe',
      size: 3,
      sha256: ATTACHMENT_SHA256,
    });
    copyFromPath.mockResolvedValue({
      url: 'xdt-image://sess-1/cached-setup.bin',
      filename: 'cached-setup.bin',
    });
    resolveSafe.mockReturnValue({
      absPath: '/cache/sess-1/cached-setup.bin',
      mimeType: 'application/octet-stream',
    });
    const out = await materializeDirectSendOssAttachments(
      'sess-1',
      {
        type: 'user',
        content: [{ type: 'file', path: ref, mimeType: 'image/png', originalName: 'setup.exe' }],
      },
      {
        persistUserMessage: {
          content: JSON.stringify({
            text: '',
            images: [],
            files: [{ name: 'setup.exe', path: ref, size: 3, sha256: ATTACHMENT_SHA256 }],
          }),
        },
      },
    );
    assert.equal(ingestMedia.mock.calls.length, 0);
    const copyArgs = copyFromPath.mock.calls[0]?.[0] as { originalName?: unknown } | undefined;
    assert.equal(copyArgs?.originalName, 'setup.exe');
    assert.equal(
      (out.message as { content: Array<{ path: string }> }).content[0].path,
      '/cache/sess-1/cached-setup.bin',
    );
  });
});
