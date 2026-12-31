import { ACCEPTED_ATTACHMENT_REPLAY } from '../attachmentReplay.js';
import { buildMakerUserMessage, type AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPeerAttachmentRef } from '@cindy/device-link';

const local = { remoteHostId: null, agentDeviceId: null, source: 'desktop', workingDir: '/workspace' };
const sessionRow = vi.hoisted(() => vi.fn());
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({ getSessionRowSnapshotStrict: sessionRow }));

const tempRoot = vi.hoisted(() => ({ value: '' }));

vi.mock('electron', () => ({
  app: { getPath: () => tempRoot.value },
}));
vi.mock('../../imageCacheStore.desktop.js', () => ({
  resolveSafe: vi.fn(),
}));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({
  resolveSafe: vi.fn(),
  supportedMime: vi.fn(),
  mimeForExt: vi.fn(),
}));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: {} }) }));
vi.mock('../../cindy-media/recycler.js', () => ({ recycleRolledBackBlob: vi.fn() }));
vi.mock('../../cindy-media/ledger.js', () => ({
  removeRefById: vi.fn(),
}));
vi.mock('../../cindy-media/ingest.js', () => ({ ingestMedia: vi.fn() }));
vi.mock('../../device-link/mediaTransfer.desktop.js', () => ({
  downloadToFile: vi.fn(),
  removeRemote: vi.fn(),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import {
  cleanupOrphanedTempAttachments,
  cleanupSessionTempAttachments,
  configureTempAttachmentOwner,
  materializeDirectSendOssAttachments,
  materializeQueuedOssAttachmentsDeferred,
  normalizeUserMessage,
  tempAttachmentRootPath,
  writeTempFile,
} from '../normalizeAttachments.desktop.js';
import * as imageCacheStore from '../../imageCacheStore.desktop.js';
import * as cindyMediaBlobStore from '../../cindy-media/blobStore.desktop.js';
import { ingestMedia } from '../../cindy-media/ingest.js';
import { downloadToFile, removeRemote } from '../../device-link/mediaTransfer.desktop.js';
import { buildAttachmentOssRef } from '../../../shared/attachmentOssRef.js';
import { configureMailAttachmentHost, prepareMailAttachmentSelection } from '../../cindy-brain/mailAttachmentUpload.js';
import { createAttachmentNormalizer, type AttachmentNormalizerIO } from '../normalizeAttachments.js';
import { isRemoteAttachmentRef, parseRemoteAttachmentRef } from '../../device-link/remoteAttachment.js';

const tempDirs: string[] = [];

beforeEach(async () => {
  vi.clearAllMocks();
  tempRoot.value = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-review-inline-test-'));
  tempDirs.push(tempRoot.value);
  configureMailAttachmentHost({ writeTempFile, materializeDirectSendOssAttachments });
  configureTempAttachmentOwner({
    instanceId: 'normalize-attachments-test-owner',
    processId: process.pid,
  });
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('inline attachment temporary files', () => {
  it('passes the queued source device when normalizing a peer attachment', async () => {
    const materializeRemoteAttachment = vi.fn(async (_ref: unknown, destination: string) => {
      await fs.writeFile(destination, 'queued peer attachment');
    });
    const normalizer = createAttachmentNormalizer({
      getTempDir: () => tempRoot.value,
      imageCacheStore: {
        resolveSafe: () => ({ absPath: path.join(tempRoot.value, 'queued-peer.txt'), mimeType: 'text/plain' }),
        copyFromPath: async () => ({ url: 'xdt-image://cache/queued-peer.txt', filename: 'queued-peer.txt' }),
        removeFile: async () => {},
      },
      cindyMediaBlobStore: {
        resolveSafe: () => { throw new Error('unexpected media blob read'); },
        mimeForExt: () => 'text/plain',
        supportedMime: () => false,
      },
      cindyMediaLedger: { removeRefById: async () => 0 },
      ingestMedia: async () => { throw new Error('unexpected media ingest'); },
      materializeRemoteAttachment,
      removeRemote: async () => {},
      isRemoteAttachmentRef,
      parseRemoteAttachmentRef,
    });
    const peerRef = buildPeerAttachmentRef({
      ticket: '11111111-1111-4111-8111-111111111111',
      size: 22,
      sha256: 'a'.repeat(64),
      mimeType: 'text/plain',
    });
    await normalizer.normalizeUserMessage('queued-peer', {
      type: 'user',
      content: [{ type: 'file', path: peerRef, mimeType: 'text/plain' }],
    }, undefined, 'phone-1');
    await normalizer.materializeQueuedOssAttachmentsDeferred('queued-peer', {
      files: [{ path: peerRef, mimeType: 'text/plain', category: 'file' }],
    }, { peerDeviceId: 'phone-1' });
    await normalizer.materializeDirectSendOssAttachments('direct-peer', {
      type: 'user',
      content: [{ type: 'file', path: peerRef, mimeType: 'text/plain' }],
    }, {}, 'phone-1');

    expect(materializeRemoteAttachment).toHaveBeenNthCalledWith(1,
      expect.objectContaining({ ticket: '11111111-1111-4111-8111-111111111111' }),
      expect.any(String),
      expect.anything(),
      'phone-1',
    );
    expect(materializeRemoteAttachment).toHaveBeenNthCalledWith(2,
      expect.objectContaining({ ticket: '11111111-1111-4111-8111-111111111111' }),
      expect.any(String),
      expect.anything(),
      'phone-1',
    );
    expect(materializeRemoteAttachment).toHaveBeenNthCalledWith(3,
      expect.objectContaining({ ticket: '11111111-1111-4111-8111-111111111111' }),
      expect.any(String),
      expect.anything(),
      'phone-1',
    );
  });

  it('binds attachment preparation and deferred cleanup to the captured IO owner', async () => {
    const source = path.join(tempRoot.value, 'captured.png');
    const secondSource = path.join(tempRoot.value, 'captured-second.png');
    await fs.writeFile(source, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fs.copyFile(source, secondSource);
    const hash = 'a'.repeat(64);
    const mediaUrl = `cindy-media://blobs/${hash}.png`;
    const refs = { first: new Set<string>(), second: new Set<string>() };
    let current: AttachmentNormalizerIO;
    const makeIO = (owner: keyof typeof refs): AttachmentNormalizerIO => ({
      imageCacheStore: {
        resolveSafe: () => { throw new Error('unexpected legacy cache read'); },
        copyFromPath: async () => { throw new Error('unexpected legacy cache write'); },
        removeFile: async () => { throw new Error('unexpected legacy cache removal'); },
      },
      cindyMediaBlobStore: {
        resolveSafe: () => ({ hash, absPath: path.join(tempRoot.value, owner, 'blob.png'), mimeType: 'image/png' }),
        mimeForExt: () => 'image/png',
        supportedMime: () => true,
      },
      cindyMediaLedger: {
        removeRefById: vi.fn(async (id) => Number(refs[owner].delete(id))),
      },
      ingestMedia: vi.fn(async () => {
        const id = `${owner}-${refs[owner].size}`;
        refs[owner].add(id);
        current = second;
        return { hash, ext: '.png', mimeType: 'image/png', bytes: 4, url: mediaUrl, deduplicated: false, refIds: [id] };
      }),
      materializeRemoteAttachment: vi.fn(async (_ref, destination) => {
        await fs.copyFile(source, destination);
        current = second;
      }),
      removeRemote: vi.fn(async () => {}),
    });
    const first = makeIO('first');
    const second = makeIO('second');
    current = first;
    const captureIO = vi.fn(() => current);
    const normalizer = createAttachmentNormalizer({
      ...second, getTempDir: () => tempRoot.value, isRemoteAttachmentRef, parseRemoteAttachmentRef, captureIO,
    });
    const item = { files: [source, secondSource].map(p => ({ category: 'image', ext: '.png', path: p, mimeType: 'image/png' })) };
    const old = await normalizer.materializeQueuedOssAttachmentsDeferred('same-task', item);
    expect(refs.first.size).toBe(2);
    expect(refs.second.size).toBe(0);
    const next = await normalizer.materializeQueuedOssAttachmentsDeferred('same-task', item);
    expect(refs.second.size).toBe(2);
    await old.cleanupBeforeAcceptance?.();
    expect(refs.first.size).toBe(0);
    expect(refs.second.size).toBe(2);
    expect(second.cindyMediaLedger.removeRefById).not.toHaveBeenCalled();
    await next.cleanupBeforeAcceptance?.();
    expect(refs.second.size).toBe(0);
    expect(captureIO).toHaveBeenCalledTimes(2);

    current = first;
    const normalized = await normalizer.normalizeUserMessage('same-task', {
      type: 'user', content: [
        { type: 'image', path: buildAttachmentOssRef({ ossKey: 'captured/image.png', mimeType: 'image/png' }) },
        { type: 'image', path: mediaUrl },
      ],
    });
    expect(normalized).toMatchObject({ content: [
      { type: 'image' }, { path: path.join(tempRoot.value, 'first', 'blob.png') },
    ] });
    expect(first.materializeRemoteAttachment).toHaveBeenCalledTimes(1);
    expect(first.removeRemote).toHaveBeenCalledWith('captured/image.png');
    expect(second.removeRemote).not.toHaveBeenCalled();
    expect(captureIO).toHaveBeenCalledTimes(3);
    await normalizer.cleanupSessionTempAttachments('same-task');
  });

  it('stages selected mail bytes without exposing or retaining the source path', async () => {
    const source = path.join(tempRoot.value, 'personal-name.txt');
    for (const inline of [false, true]) {
      await fs.writeFile(source, 'selected');
      const staged = await prepareMailAttachmentSelection(source, 'mail-selection', inline);
      expect(staged.attachment.filename).toBe('personal-name.txt');
      expect(staged.attachment.path).not.toBe(source);
      expect(staged.attachment.path).not.toContain('personal-name');
      await fs.writeFile(source, 'replaced');
      expect(await fs.readFile(staged.attachment.path, 'utf8')).toBe('selected');
      expect(staged.attachment.bytes).toBe(8);
      expect(Boolean(staged.attachment.contentId)).toBe(inline);
      if (inline) {
        staged.accepted();
        await cleanupSessionTempAttachments('mail-selection');
      } else await staged.discard();
      await expect(fs.stat(staged.attachment.path)).rejects.toThrow();
      expect(await fs.readFile(source, 'utf8')).toBe('replaced');
    }
  });
  it('refuses a deleted file from the phone browser before queue acceptance', async () => {
    sessionRow.mockResolvedValue(local);
    const localPath = path.join(tempRoot.value, 'selected.pdf');
    const item = { clientId: 'gone', text: localPath, files: [{ category: 'file', path: localPath }] };
    await fs.writeFile(localPath, 'fixture');
    await fs.unlink(localPath);
    await expect(materializeQueuedOssAttachmentsDeferred('local', item)).rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED', message: '[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (source_unavailable)',
    });
    await expect(materializeQueuedOssAttachmentsDeferred('local', { text: localPath })).resolves.toEqual({ item: { text: localPath } });
    await fs.writeFile(localPath, 'repaired');
    await expect(materializeQueuedOssAttachmentsDeferred('local', item)).resolves.toMatchObject({ item });
  });

  it('checks confirmed local paths and preserves inline bytes and unknown location', async () => {
    vi.mocked(cindyMediaBlobStore.mimeForExt).mockReturnValue('image/png');
    const gone = path.join(tempRoot.value, 'old.png');
    const file = { type: 'image', path: gone, ext: '.png', category: 'image', mimeType: 'image/png' };
    const message = (block: typeof file | (typeof file & { base64: string })) => ({ type: 'user' as const, content: [block] });
    const queue = (block: typeof file) => materializeQueuedOssAttachmentsDeferred('task', { files: [block] });
    for (const row of [null, { workingDir: '/workspace' }, { ...local, source: 'side-chat' }, { ...local, remoteHostId: 'ssh' }, { ...local, agentDeviceId: 'other' }, { ...local, source: 'review' }]) {
      sessionRow.mockResolvedValue(row);
      await expect(normalizeUserMessage('task', message(file))).resolves.toEqual(message(file));
      await expect(queue(file)).resolves.toMatchObject({ item: { files: [file] } });
    }
    const dbError = Object.assign(new Error('snapshot unavailable'), { code: 'DB_INIT_FAILED' });
    sessionRow.mockRejectedValue(dbError);
    await expect(normalizeUserMessage('task', message(file))).rejects.toBe(dbError);
    await expect(queue(file)).rejects.toBe(dbError);
    sessionRow.mockResolvedValue(local);
    const inline = { ...file, base64: 'aGk=' };
    await expect(normalizeUserMessage('task', message(inline))).resolves.toMatchObject({ content: [{ path: expect.not.stringContaining('old.png') }] });
    const queued = await queue(inline);
    const wire = buildMakerUserMessage({ ...(queued.item as object), text: 'with image', chatMessage: { content: 'with image' } } as AgentInputQueuedMessage);
    await expect(normalizeUserMessage('task', wire)).resolves.toMatchObject({
      content: [{ type: 'text' }, { type: 'image', path: expect.not.stringContaining('old.png') }],
    });
    const directory = { type: 'file', path: tempRoot.value, ext: '', category: 'folder', mimeType: 'inode/directory' };
    await expect(normalizeUserMessage('task', message(directory))).resolves.toEqual(message(directory));
    await expect(queue(directory)).resolves.toMatchObject({ item: { files: [directory] } });
  });

  it.each(['EACCES', 'EPERM'])('preserves the source access guidance on send and enqueue for %s', async (code) => {
    sessionRow.mockResolvedValue(local);
    const source = path.join(tempRoot.value, 'private.txt');
    const failure = Object.assign(new Error(code + ' at ' + source), { code, path: source });
    const disk = (await import('node:fs/promises')).default;
    const access = vi.spyOn(disk, 'access').mockRejectedValue(failure);
    const file = { type: 'file', path: source, category: 'file', ext: '.txt' };
    try {
      for (const request of [
        () => normalizeUserMessage('task', { type: 'user', content: [file] }),
        () => materializeQueuedOssAttachmentsDeferred('task', { files: [file] }, { reportMissingSource: true }),
      ]) await expect(request()).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED', message: expect.not.stringContaining(source) });
    } finally { access.mockRestore(); }
  });

  it('rejects a missing managed image on external send and enqueue even with replay-shaped fields', async () => {
    const url = 'xdt-image://cache/cleaned.png';
    vi.mocked(imageCacheStore.resolveSafe).mockReturnValue({ absPath: path.join(tempRoot.value, 'gone.png'), mimeType: 'image/png' });
    const block = { type: 'image', path: url, autoResume: true, acceptedHistoryReplay: true };
    const input = { type: 'user' as const, content: [{ type: 'text', text: 'keep' }, block], autoResume: true };
    const failure = { code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' };
    for (const path of ['', 'clipboard://missing']) {
      await expect(materializeQueuedOssAttachmentsDeferred('task', { files: [{ type: 'file', path }] }))
        .rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' });
    }
    await expect(normalizeUserMessage('task', input)).rejects.toMatchObject(failure);
    await expect(normalizeUserMessage('task', { ...input, content: [{ ...block, type: 'file' }] }, ACCEPTED_ATTACHMENT_REPLAY)).rejects.toMatchObject(failure);
    vi.mocked(imageCacheStore.resolveSafe).mockReturnValueOnce({ absPath: path.join(tempRoot.value, 'gone.pdf'), mimeType: 'application/pdf' });
    await expect(normalizeUserMessage('task', input, ACCEPTED_ATTACHMENT_REPLAY)).rejects.toMatchObject(failure);
    await expect(materializeQueuedOssAttachmentsDeferred('task', { text: 'keep', files: [block], autoResume: true })).rejects.toMatchObject(failure);
  });

  it('reports known missing attachment sources to local Desktop enqueue without returning a path', async () => {
    sessionRow.mockResolvedValue(local);
    const cachedUrl = 'cindy-media://blobs/missing.png';
    vi.mocked(cindyMediaBlobStore.resolveSafe).mockReturnValue({
      absPath: path.join(tempRoot.value, 'private-cache.png'), mimeType: 'image/png', hash: 'a'.repeat(64),
    });
    const options = { reportMissingSource: true };
    for (const [file, name] of [
      [{ name: 'sample.png', url: cachedUrl, category: 'image', ext: '.png' }, 'sample.png'],
      [{ name: 'clipboard.png', path: 'clipboard://unavailable' }, 'clipboard.png'],
      [{ name: 'C:\\private\\sample.png', url: cachedUrl }, ''],
    ] as const) {
      await expect(materializeQueuedOssAttachmentsDeferred('task', { text: 'keep', files: [file] }, options))
        .rejects.toMatchObject({
          code: 'ATTACHMENT_SOURCE_UNAVAILABLE',
          message: `[ATTACHMENT_SOURCE_UNAVAILABLE] ${name}`,
        });
    }
    const inline = { name: 'clipboard.png', path: 'clipboard://available', base64: 'aGk=' };
    await expect(materializeQueuedOssAttachmentsDeferred('task', { files: [inline] }, options))
      .resolves.toMatchObject({ item: { files: [inline] } });
    await expect(materializeQueuedOssAttachmentsDeferred('task', {
      files: [{ ...inline, url: cachedUrl }],
    }, options)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
  });

  it('keeps a resolved xdt-image URL as the Host-managed image identity', async () => {
    const imageUrl = 'xdt-image://managed-reference/source.png';
    const absPath = path.join(tempRoot.value, 'source.png');
    await fs.writeFile(absPath, 'fixture image');
    vi.mocked(imageCacheStore.resolveSafe).mockReturnValue({
      absPath,
      mimeType: 'image/png',
    });

    const normalized = await normalizeUserMessage('managed-reference', {
      type: 'user',
      content: [{
        type: 'image',
        path: imageUrl,
        managedUrl: 'https://renderer.example/forged.png',
      }],
    });

    expect(normalized).toEqual({
      type: 'user',
      content: [{
        type: 'image',
        path: absPath,
        managedUrl: imageUrl,
        mimeType: 'image/png',
        pathOrigin: 'desktop-host',
      }],
    });
  });

  it('keeps a resolved cindy-media URL as the Host-managed image identity', async () => {
    const hash = '9'.repeat(64);
    const mediaUrl = `cindy-media://blobs/${hash}.png`;
    const absPath = path.join(tempRoot.value, 'blob.png');
    await fs.writeFile(absPath, 'fixture image');
    vi.mocked(cindyMediaBlobStore.resolveSafe).mockReturnValue({
      absPath,
      mimeType: 'image/png',
      hash,
    });

    const normalized = await normalizeUserMessage('managed-media-reference', {
      type: 'user',
      content: [{ type: 'image', path: mediaUrl }],
    });

    expect(normalized).toEqual({
      type: 'user',
      content: [{
        type: 'image',
        path: absPath,
        managedUrl: mediaUrl,
        mimeType: 'image/png',
        pathOrigin: 'desktop-host',
      }],
    });
  });

  it('drops a renderer-supplied managed identity from an ordinary image path', async () => {
    const imagePath = path.join(tempRoot.value, 'ordinary.png');
    await fs.writeFile(imagePath, 'fixture image');

    const normalized = await normalizeUserMessage('untrusted-managed-reference', {
      type: 'user',
      content: [{
        type: 'image',
        path: imagePath,
        managedUrl: `cindy-media://blobs/${'f'.repeat(64)}.png`,
      }],
    });

    expect(normalized).toEqual({
      type: 'user',
      content: [{ type: 'image', path: imagePath }],
    });
  });

  it('marks directly materialized OSS images as desktop-host attachments', async () => {
    const hash = 'a'.repeat(64);
    const mediaUrl = `cindy-media://blobs/${hash}.png`;
    const absPath = path.join(tempRoot.value, 'materialized.png');
    vi.mocked(downloadToFile).mockImplementationOnce(async (_ossKey, destination) => {
      await fs.writeFile(destination, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    });
    vi.mocked(cindyMediaBlobStore.supportedMime).mockReturnValue(true);
    vi.mocked(cindyMediaBlobStore.resolveSafe).mockReturnValue({
      absPath,
      mimeType: 'image/png',
      hash,
    });
    vi.mocked(ingestMedia).mockResolvedValueOnce({
      hash,
      ext: '.png',
      mimeType: 'image/png',
      bytes: 4,
      url: mediaUrl,
      deduplicated: false,
      refIds: ['ref-1'],
    });
    const ossRef = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/user/image.png',
      mimeType: 'image/png',
      originalName: 'image.png',
    });

    const materialized = await materializeDirectSendOssAttachments(
      'direct-oss-image',
      {
        type: 'user',
        content: [{ type: 'image', path: ossRef, mimeType: 'image/png' }],
      },
      undefined,
    );

    expect(materialized.message).toEqual({
      type: 'user',
      content: [{
        type: 'image',
        path: mediaUrl,
        mimeType: 'image/png',
        pathOrigin: 'desktop-host',
        base64: undefined,
      }],
    });
    const ingestParams = vi.mocked(ingestMedia).mock.calls[0][0] as { filePath?: string; buffer?: unknown };
    expect(ingestParams.filePath).toEqual(expect.any(String));
    expect(ingestParams.buffer).toBeUndefined();
    materialized.cleanupAfterAcceptance?.();
    expect(removeRemote).toHaveBeenCalledWith('cindy/device-link/user/image.png');
  });

  it('marks queued OSS images as desktop-host attachments after materialization', async () => {
    const hash = 'b'.repeat(64);
    const mediaUrl = `cindy-media://blobs/${hash}.png`;
    const absPath = path.join(tempRoot.value, 'queued-materialized.png');
    vi.mocked(downloadToFile).mockImplementationOnce(async (_ossKey, destination) => {
      await fs.writeFile(destination, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    });
    vi.mocked(cindyMediaBlobStore.supportedMime).mockReturnValue(true);
    vi.mocked(cindyMediaBlobStore.resolveSafe).mockReturnValue({
      absPath,
      mimeType: 'image/png',
      hash,
    });
    vi.mocked(ingestMedia).mockResolvedValueOnce({
      hash,
      ext: '.png',
      mimeType: 'image/png',
      bytes: 4,
      url: mediaUrl,
      deduplicated: false,
      refIds: ['ref-2'],
    });
    const ossRef = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/user/queued-image.png',
      mimeType: 'image/png',
      originalName: 'queued-image.png',
    });

    const materialized = await materializeQueuedOssAttachmentsDeferred(
      'queued-oss-image',
      {
        clientId: 'queued-image-1',
        files: [{
          category: 'image',
          ext: '.png',
          path: ossRef,
          mimeType: 'image/png',
        }],
      },
    );

    expect(materialized.item).toEqual({
      clientId: 'queued-image-1',
      files: [{
        category: 'image',
        ext: '.png',
        path: absPath,
        url: mediaUrl,
        mimeType: 'image/png',
        pathOrigin: 'desktop-host',
        base64: undefined,
      }],
      persistedContent: undefined,
    });
    materialized.cleanupAfterAcceptance?.();
    expect(removeRemote).toHaveBeenCalledWith('cindy/device-link/user/queued-image.png');
  });

  it('marks queued local images as desktop-host attachments after materialization', async () => {
    const sourcePath = path.join(tempRoot.value, 'device-link-local.png');
    await fs.writeFile(sourcePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const hash = 'c'.repeat(64);
    const mediaUrl = `cindy-media://blobs/${hash}.png`;
    const absPath = path.join(tempRoot.value, 'queued-local-materialized.png');
    vi.mocked(cindyMediaBlobStore.mimeForExt).mockReturnValue('image/png');
    vi.mocked(cindyMediaBlobStore.resolveSafe).mockReturnValue({
      absPath,
      mimeType: 'image/png',
      hash,
    });
    vi.mocked(ingestMedia).mockResolvedValueOnce({
      hash,
      ext: '.png',
      mimeType: 'image/png',
      bytes: 4,
      url: mediaUrl,
      deduplicated: false,
      refIds: ['ref-3'],
    });

    const materialized = await materializeQueuedOssAttachmentsDeferred(
      'queued-local-image',
      {
        clientId: 'queued-image-2',
        files: [{
          category: 'image',
          ext: '.png',
          path: sourcePath,
          mimeType: 'image/png',
        }],
      },
    );

    expect(materialized.item).toEqual({
      clientId: 'queued-image-2',
      files: [{
        category: 'image',
        ext: '.png',
        path: absPath,
        url: mediaUrl,
        mimeType: 'image/png',
        pathOrigin: 'desktop-host',
        base64: undefined,
      }],
      persistedContent: undefined,
    });
    expect(downloadToFile).not.toHaveBeenCalled();
    const ingestParams = vi.mocked(ingestMedia).mock.calls[0][0] as { filePath?: string; buffer?: unknown };
    expect(ingestParams.filePath).toBeUndefined();
    expect(Buffer.isBuffer(ingestParams.buffer)).toBe(true);
  });

  it('keeps queued images on managed URLs instead of rematerializing their source paths', async () => {
    const burnedUrl = 'xdt-image://queued-annotated/annotated.png';
    const selectedUrl = 'xdt-image://queued-selected/selected.png';
    const mediaUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    const originalPath = path.join(tempRoot.value, 'original.png');
    await fs.writeFile(originalPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    vi.mocked(imageCacheStore.resolveSafe).mockReturnValue({ absPath: originalPath, mimeType: 'image/png' });
    vi.mocked(cindyMediaBlobStore.resolveSafe).mockReturnValue({ absPath: originalPath, mimeType: 'image/png', hash: 'd'.repeat(64) });
    const item = {
      clientId: 'queued-annotated-image',
      files: [
        {
          category: 'image',
          ext: '.png',
          path: originalPath,
          url: selectedUrl,
          mimeType: 'image/png',
        },
        {
          category: 'image',
          ext: '.png',
          path: originalPath,
          url: mediaUrl,
          mimeType: 'image/png',
        },
        {
          category: 'image',
          ext: '.png',
          path: originalPath,
          url: burnedUrl,
          mimeType: 'image/png',
          annotated: true,
        },
      ],
    };

    const materialized = await materializeQueuedOssAttachmentsDeferred(
      'queued-annotated-image',
      item,
    );

    expect(materialized.item).toBe(item);
    expect(ingestMedia).not.toHaveBeenCalled();
    expect(downloadToFile).not.toHaveBeenCalled();
  });

  it('skips remote OSS downloads during enqueue when deferRemoteOssMaterialization is true', async () => {
    const ossRef = 'oss://bucket/attachments/fast-ack-image.png';
    const item = {
      text: 'fast ack image',
      files: [
        {
          id: 'img-1',
          name: 'fast-ack-image.png',
          ext: '.png',
          category: 'image',
          path: ossRef,
          url: ossRef,
          mimeType: 'image/png',
        },
      ],
      persistedContent: JSON.stringify({
        text: 'fast ack image',
        images: [{ url: ossRef, originalName: 'fast-ack-image.png', mimeType: 'image/png' }],
        files: [],
      }),
    };

    const materialized = await materializeQueuedOssAttachmentsDeferred(
      'deferred-oss-session',
      item,
      { deferRemoteOssMaterialization: true },
    );

    expect(materialized.item).toBe(item);
    expect(ingestMedia).not.toHaveBeenCalled();
    expect(downloadToFile).not.toHaveBeenCalled();
  });

  it('writes private bytes and removes them even before Maker owns the session', async () => {
    const sessionId = 'reviewer-session';
    const normalized = await normalizeUserMessage(sessionId, {
      type: 'user',
      content: [
        { type: 'text', text: 'Review this image' },
        {
          type: 'image',
          base64: Buffer.from('private image bytes').toString('base64'),
          mimeType: 'image/png',
        },
      ],
    });
    if (typeof normalized === 'string' || typeof normalized.content === 'string') {
      throw new Error('expected block message');
    }
    const imageBlock = normalized.content.find((block) => block.type === 'image');
    const imagePath = imageBlock?.path;
    if (!imageBlock || typeof imagePath !== 'string') {
      throw new Error('expected materialized image path');
    }
    expect(imageBlock.pathOrigin).toBe('desktop-host');
    const sessionTempDir = path.dirname(imagePath);
    const ownerRoot = path.dirname(sessionTempDir);
    const ownerRecord = JSON.parse(
      await fs.readFile(path.join(ownerRoot, '.cindy-owner.json'), 'utf8'),
    ) as Record<string, unknown>;

    await expect(fs.readFile(imagePath, 'utf8')).resolves.toBe('private image bytes');
    expect(ownerRecord).toMatchObject({
      version: 1,
      owner: {
        instanceId: 'normalize-attachments-test-owner',
        processId: process.pid,
      },
    });
    expect(ownerRecord.expiresAt).toEqual(expect.any(Number));
    if (process.platform !== 'win32') {
      expect((await fs.stat(sessionTempDir)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(imagePath)).mode & 0o777).toBe(0o600);
    }

    await cleanupSessionTempAttachments(sessionId);

    await expect(fs.lstat(sessionTempDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(ownerRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    await cleanupSessionTempAttachments(sessionId);
  });

  it('reclaims a persisted owner root after its Main process terminates', async () => {
    const normalized = await normalizeUserMessage('reviewer-crashed', {
      type: 'user',
      content: [{
        type: 'image',
        base64: Buffer.from('private image bytes').toString('base64'),
        mimeType: 'image/png',
      }],
    });
    if (typeof normalized === 'string' || typeof normalized.content === 'string') {
      throw new Error('expected block message');
    }
    const imagePath = normalized.content[0]?.path;
    if (typeof imagePath !== 'string') throw new Error('expected materialized image path');
    const ownerRoot = path.dirname(path.dirname(imagePath));

    await cleanupOrphanedTempAttachments({
      currentOwner: { instanceId: 'restarted-main', processId: process.pid },
      root: tempAttachmentRootPath(tempRoot.value),
    });

    await expect(fs.lstat(ownerRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('coalesces concurrent owner-root creation without dropping either attachment', async () => {
    const makeMessage = (text: string) => ({
      type: 'user' as const,
      content: [{
        type: 'file',
        base64: Buffer.from(text).toString('base64'),
        mimeType: 'text/plain',
      }],
    });
    const [first, second] = await Promise.all([
      normalizeUserMessage('concurrent-a', makeMessage('first')),
      normalizeUserMessage('concurrent-b', makeMessage('second')),
    ]);
    if (
      typeof first === 'string' ||
      typeof first.content === 'string' ||
      typeof second === 'string' ||
      typeof second.content === 'string'
    ) {
      throw new Error('expected block messages');
    }
    const firstPath = first.content[0]?.path;
    const secondPath = second.content[0]?.path;
    expect(typeof firstPath).toBe('string');
    expect(typeof secondPath).toBe('string');
    expect(path.dirname(path.dirname(firstPath as string))).toBe(
      path.dirname(path.dirname(secondPath as string)),
    );

    await Promise.all([
      cleanupSessionTempAttachments('concurrent-a'),
      cleanupSessionTempAttachments('concurrent-b'),
    ]);
  });

  it('keeps an ambiguous live owner until its persisted deadline, then reclaims it', async () => {
    const normalized = await normalizeUserMessage('reviewer-ambiguous', {
      type: 'user',
      content: [{
        type: 'file',
        base64: Buffer.from('private document bytes').toString('base64'),
        mimeType: 'application/pdf',
      }],
    });
    if (typeof normalized === 'string' || typeof normalized.content === 'string') {
      throw new Error('expected block message');
    }
    const filePath = normalized.content[0]?.path;
    if (typeof filePath !== 'string') throw new Error('expected materialized file path');
    const ownerRoot = path.dirname(path.dirname(filePath));
    const record = JSON.parse(
      await fs.readFile(path.join(ownerRoot, '.cindy-owner.json'), 'utf8'),
    ) as { expiresAt: number };
    const sharedRoot = tempAttachmentRootPath(tempRoot.value);
    const currentOwner = { instanceId: 'other-live-main', processId: process.pid + 100_000 };

    await cleanupOrphanedTempAttachments({
      currentOwner,
      root: sharedRoot,
      processIsAlive: () => true,
      now: () => record.expiresAt - 1,
    });
    await expect(fs.lstat(ownerRoot)).resolves.toMatchObject({});

    await cleanupOrphanedTempAttachments({
      currentOwner,
      root: sharedRoot,
      processIsAlive: () => true,
      now: () => record.expiresAt,
    });
    await expect(fs.lstat(ownerRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('persists exact liveness before writing an owner record and protects a live owner past its deadline', async () => {
    const owner = {
      instanceId: 'exact-live-owner',
      processId: process.pid,
    } as {
      instanceId: string;
      processId: number;
      liveness?: { version: 1; port: number; token: string };
    };
    const ensureOwnerLiveness = vi.fn(async () => {
      owner.liveness = {
        version: 1,
        port: 43_101,
        token: 'exact-live-owner-token',
      };
    });
    configureTempAttachmentOwner(owner, ensureOwnerLiveness);

    const normalized = await normalizeUserMessage('exact-live-session', {
      type: 'user',
      content: [{
        type: 'file',
        base64: Buffer.from('still in use').toString('base64'),
        mimeType: 'text/plain',
      }],
    });
    if (typeof normalized === 'string' || typeof normalized.content === 'string') {
      throw new Error('expected block message');
    }
    const filePath = normalized.content[0]?.path;
    if (typeof filePath !== 'string') throw new Error('expected materialized file path');
    const ownerRoot = path.dirname(path.dirname(filePath));
    const record = JSON.parse(
      await fs.readFile(path.join(ownerRoot, '.cindy-owner.json'), 'utf8'),
    ) as { expiresAt: number; owner: typeof owner };

    expect(ensureOwnerLiveness).toHaveBeenCalledOnce();
    expect(record.owner.liveness).toEqual(owner.liveness);
    const ownerLivenessProbe = vi.fn(() => 'alive' as const);
    await cleanupOrphanedTempAttachments({
      currentOwner: { instanceId: 'other-main', processId: process.pid + 100_000 },
      root: tempAttachmentRootPath(tempRoot.value),
      processIsAlive: () => true,
      ownerLivenessProbe,
      now: () => record.expiresAt + 1,
    });

    expect(ownerLivenessProbe).toHaveBeenCalledWith(record.owner);
    await expect(fs.lstat(ownerRoot)).resolves.toMatchObject({});
  });

  it.each(['shared root', 'session directory'] as const)(
    'refuses a symlinked temporary attachment %s',
    async (target) => {
      if (process.platform === 'win32') return;
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-review-inline-outside-'));
      tempDirs.push(outside);
      const sharedRoot = tempAttachmentRootPath(tempRoot.value);
      if (target === 'shared root') {
        await fs.symlink(outside, sharedRoot);
      } else {
        await fs.mkdir(sharedRoot);
        await normalizeUserMessage('seed-session', {
          type: 'user',
          content: [{
            type: 'file',
            base64: Buffer.from('seed').toString('base64'),
            mimeType: 'text/plain',
          }],
        });
        const [ownerRootName] = await fs.readdir(sharedRoot);
        await fs.symlink(outside, path.join(sharedRoot, ownerRootName, 'reviewer-session'));
      }

      await expect(normalizeUserMessage('reviewer-session', {
        type: 'user',
        content: [
          { type: 'text', text: 'Review this image' },
          {
            type: 'image',
            base64: Buffer.from('private image bytes').toString('base64'),
            mimeType: 'image/png',
          },
        ],
      })).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
      await expect(fs.readdir(outside)).resolves.toEqual([]);
      if (target === 'session directory') {
        await cleanupSessionTempAttachments('seed-session');
      }
    },
  );

  it('writes attachments when another account already holds the legacy root', async () => {
    if (typeof process.getuid !== 'function') return;
    await fs.writeFile(path.join(tempRoot.value, 'cindy-attachments'), 'held by another account');

    const file = await writeTempFile('other-account-session', Buffer.from('bytes'), 'image/png');

    expect(file.startsWith(tempAttachmentRootPath(tempRoot.value) + path.sep)).toBe(true);
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('bytes');
    await cleanupSessionTempAttachments('other-account-session');
  });

  it('preserves managed xdt-image URL alongside absPath on persisted files for remote SVG and PDF attachments', async () => {
    const svgPath = path.join(tempRoot.value, 'cached-logo.svg');
    const pdfPath = path.join(tempRoot.value, 'cached-spec.pdf');
    const svgUrl = 'xdt-image://sess-svg/046e1625-4f74-4a25-bd0a-e863eea456b0-1798605140059.svg';
    const pdfUrl = 'xdt-image://sess-svg/11111111-2222-4333-8444-555555555555-1798605140060.pdf';
    const normalizer = createAttachmentNormalizer({
      getTempDir: () => tempRoot.value,
      imageCacheStore: {
        resolveSafe: (url: string) =>
          url === svgUrl
            ? { absPath: svgPath, mimeType: 'application/octet-stream' }
            : { absPath: pdfPath, mimeType: 'application/octet-stream' },
        copyFromPath: async ({ originalName }) =>
          originalName === 'Logo.svg'
            ? { url: svgUrl, filename: path.basename(svgUrl) }
            : { url: pdfUrl, filename: path.basename(pdfUrl) },
        removeFile: async () => {},
      },
      cindyMediaBlobStore: {
        resolveSafe: () => { throw new Error('unexpected blob read'); },
        mimeForExt: () => null,
        supportedMime: () => false,
      },
      cindyMediaLedger: { removeRefById: async () => 0 },
      ingestMedia: async () => { throw new Error('unexpected media ingest'); },
      materializeRemoteAttachment: async (_ref, destination) => {
        await fs.writeFile(destination, '<svg xmlns="http://www.w3.org/2000/svg"/>');
      },
      removeRemote: async () => {},
      isRemoteAttachmentRef,
      parseRemoteAttachmentRef,
    });

    const svgOss = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/user/logo.svg',
      mimeType: 'image/svg+xml',
      originalName: 'Logo.svg',
    });
    const pdfOss = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/user/spec.pdf',
      mimeType: 'application/pdf',
      originalName: 'spec.pdf',
    });

    const direct = await normalizer.materializeDirectSendOssAttachments(
      'sess-svg',
      {
        type: 'user',
        content: [
          { type: 'file', path: svgOss, mimeType: 'image/svg+xml', name: 'Logo.svg' },
          { type: 'file', path: pdfOss, mimeType: 'application/pdf', name: 'spec.pdf' },
        ],
      },
      {
        persistUserMessage: {
          content: JSON.stringify({
            text: 'check attachments',
            images: [],
            files: [
              { name: 'Logo.svg', path: svgOss, mimeType: 'image/svg+xml' },
              { name: 'spec.pdf', path: pdfOss, mimeType: 'application/pdf' },
            ],
          }),
        },
      },
    );
    const directPersisted = (
      direct.sendOpts as { persistUserMessage?: { content?: string } } | undefined
    )?.persistUserMessage?.content;
    const parsedDirect = JSON.parse(directPersisted!) as {
      files: Array<{ name: string; path: string; url?: string }>;
    };
    expect(parsedDirect.files).toEqual([
      { name: 'Logo.svg', path: svgPath, url: svgUrl, mimeType: 'image/svg+xml' },
      { name: 'spec.pdf', path: pdfPath, url: pdfUrl, mimeType: 'application/pdf' },
    ]);

    const queued = await normalizer.materializeQueuedOssAttachmentsDeferred('sess-svg', {
      files: [{ category: 'file', name: 'Logo.svg', path: svgOss, mimeType: 'image/svg+xml' }],
      persistedContent: JSON.stringify({
        text: 'queued svg',
        images: [],
        files: [{ name: 'Logo.svg', path: svgOss, mimeType: 'image/svg+xml' }],
      }),
    });
    const queuedPersisted = (queued.item as { persistedContent?: string }).persistedContent;
    const parsedQueued = JSON.parse(queuedPersisted!) as {
      files: Array<{ name: string; path: string; url?: string }>;
    };
    expect(parsedQueued.files).toEqual([
      { name: 'Logo.svg', path: svgPath, url: svgUrl, mimeType: 'image/svg+xml' },
    ]);
  });
});
