import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  isValidComposerDraftRemoteRef,
} from '@cindy/device-link';

const uploadLocalFileMock = vi.fn();
const uploadBufferMock = vi.fn();
const resolveBlobSafeMock = vi.fn();

vi.mock('../mediaTransfer.desktop', () => ({
  uploadLocalFile: (...args: unknown[]) => uploadLocalFileMock(...args),
  uploadBuffer: (...args: unknown[]) => uploadBufferMock(...args),
  removeRemote: vi.fn(async () => undefined),
  mimeOf: () => 'application/octet-stream',
}));

vi.mock('../../cindy-media/blobStore.desktop', () => ({
  resolveSafe: (...args: unknown[]) => resolveBlobSafeMock(...args),
}));

vi.mock('../../imageCacheStore.desktop', () => ({
  resolveSafe: vi.fn(),
}));

vi.mock('../outboundImageCompress', () => ({
  OUTBOUND_IMAGE_INPUT_MAX_BYTES: 10 * 1024 * 1024,
  mayCompressOutboundImage: () => false,
  compressOutboundImage: vi.fn(async () => null),
}));

import { rewriteOutboundMedia, withPeerAttachmentUpload } from '../outboundMedia';
import { removeRemote } from '../mediaTransfer.desktop';

describe('outboundMedia draft sync and zero-reupload', () => {
  beforeEach(() => {
    uploadLocalFileMock.mockReset();
    uploadBufferMock.mockReset();
    resolveBlobSafeMock.mockReset();
  });

  it('rewrites local stagedPath in maker:composer-draft:mutate addAttachment to remoteRef', async () => {
    uploadLocalFileMock.mockResolvedValue({
      key: 'uploads/spec-1.pdf',
      contentType: 'application/pdf',
      size: 4096,
      sha256: 'a'.repeat(64),
    });

    const rewritten = await rewriteOutboundMedia(COMPOSER_DRAFT_MUTATE_CHANNEL, [
      {
        op: 'addAttachment',
        sessionKey: 'sess-1',
        attachment: {
          id: 'att-1',
          name: 'spec.pdf',
          mimeType: 'application/pdf',
          size: 4096,
          ext: '.pdf',
          category: 'pdf',
          stagedPath: '/Users/alice/Documents/spec.pdf',
        },
        updatedAt: 1000,
      },
    ]);

    expect(uploadLocalFileMock).toHaveBeenCalledTimes(1);
    const mutation = rewritten[0] as { attachment: Record<string, unknown> };
    expect(isValidComposerDraftRemoteRef(mutation.attachment.remoteRef)).toBe(true);
    expect(mutation.attachment.stagedPath).toBeUndefined();
    expect(mutation.attachment.mediaUrl).toBeUndefined();
  });

  it('skips re-upload and strips remoteMaterializedOnTarget in maker:input:enqueue', async () => {
    const targetUrl = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const rewritten = await rewriteOutboundMedia('maker:input:enqueue', [
      'sess-1',
      {
        text: 'hello',
        files: [
          {
            id: 'att-2',
            name: 'shot.png',
            url: targetUrl,
            path: targetUrl,
            mimeType: 'image/png',
            category: 'image',
            remoteMaterializedOnTarget: true,
          },
        ],
      },
    ]);

    expect(uploadLocalFileMock).not.toHaveBeenCalled();
    expect(uploadBufferMock).not.toHaveBeenCalled();
    const item = rewritten[1] as { files: Array<Record<string, unknown>> };
    expect(item.files[0].url).toBe(targetUrl);
    expect(item.files[0].remoteMaterializedOnTarget).toBeUndefined();
  });

  it('skips re-upload and strips remoteMaterializedOnTarget in maker:send', async () => {
    const targetPath = '/Users/mini/chat-attachments/drafts/att-3-notes.txt';
    const rewritten = await rewriteOutboundMedia('maker:send', [
      'sess-1',
      {
        type: 'user',
        content: [
          { type: 'text', text: 'review this' },
          {
            type: 'file',
            path: targetPath,
            mimeType: 'text/plain',
            originalName: 'notes.txt',
            remoteMaterializedOnTarget: true,
          },
        ],
      },
    ]);

    expect(uploadLocalFileMock).not.toHaveBeenCalled();
    const msg = rewritten[1] as { content: Array<Record<string, unknown>> };
    expect(msg.content[1].path).toBe(targetPath);
    expect(msg.content[1].remoteMaterializedOnTarget).toBeUndefined();
  });

  const pending = [{
    op: 'addAttachment', sessionKey: 'sess-1',
    attachment: { id: 'att-1', name: 'a.zip', mimeType: 'application/zip', stagedPath: '/synthetic/a.zip' },
  }];

  it('hands the removal signal to the direct upload and never falls back after it aborts', async () => {
    const controller = new AbortController();
    const direct = vi.fn(async (_source: unknown, _mime?: string, signal?: AbortSignal) => {
      controller.abort();
      signal?.throwIfAborted();
      return null;
    });
    await expect(withPeerAttachmentUpload(direct, () =>
      rewriteOutboundMedia(COMPOSER_DRAFT_MUTATE_CHANNEL, pending, undefined, controller.signal))).rejects.toThrow();
    expect(direct).toHaveBeenCalledOnce();
    expect(uploadLocalFileMock).not.toHaveBeenCalled();
  });

  it('hands the removal signal to the stored upload and discards a result that lands after removal', async () => {
    const controller = new AbortController();
    uploadLocalFileMock.mockImplementation(async (_file: string, options: { signal?: AbortSignal }) => {
      expect(options.signal).toBe(controller.signal);
      controller.abort();
      return { key: 'uploads/late.zip', contentType: 'application/zip', size: 1, sha256: 'a'.repeat(64) };
    });
    await expect(rewriteOutboundMedia(COMPOSER_DRAFT_MUTATE_CHANNEL, pending, undefined, controller.signal)).rejects.toThrow();
    expect(removeRemote).toHaveBeenCalledWith('uploads/late.zip');
  });

  it('skips re-upload and strips remoteMaterializedOnTarget for already-materialized draft attachment annotation updates', async () => {
    const targetUrl = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const strokes = [
      { points: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.6 }] },
      { kind: 'crop', points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }] },
    ];
    const rewritten = await rewriteOutboundMedia(COMPOSER_DRAFT_MUTATE_CHANNEL, [
      {
        op: 'addAttachment',
        sessionKey: 'sess-1',
        attachment: {
          id: 'att-annot',
          name: 'shot.png',
          mimeType: 'image/png',
          size: 4096,
          ext: '.png',
          category: 'image',
          mediaUrl: targetUrl,
          remoteMaterializedOnTarget: true,
          annotationStrokes: strokes,
          annotationImageSize: { width: 800, height: 600 },
        },
        updatedAt: 2000,
      },
    ]);

    expect(uploadLocalFileMock).not.toHaveBeenCalled();
    expect(uploadBufferMock).not.toHaveBeenCalled();
    expect(resolveBlobSafeMock).not.toHaveBeenCalled();
    const mutation = rewritten[0] as { attachment: Record<string, unknown> };
    expect(mutation.attachment.mediaUrl).toBe(targetUrl);
    expect(mutation.attachment.remoteMaterializedOnTarget).toBeUndefined();
    expect(mutation.attachment.remoteRef).toBeUndefined();
    expect(mutation.attachment.annotationStrokes).toEqual(strokes);
    expect(mutation.attachment.annotationImageSize).toEqual({ width: 800, height: 600 });
  });
});
