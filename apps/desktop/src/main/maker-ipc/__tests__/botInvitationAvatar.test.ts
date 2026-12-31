import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  media: vi.fn(),
  owner: vi.fn(),
  resolveSafe: vi.fn(),
  writeBlob: vi.fn(),
  recordBlob: vi.fn(),
  createFromBuffer: vi.fn(),
}));
vi.mock('electron', () => ({
  nativeImage: { createFromBuffer: h.createFromBuffer },
}));
vi.mock('../../cindy-media/invocationService.js', () => ({ callCindyMedia: h.media }));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({
  resolveSafe: h.resolveSafe,
  writeBlob: h.writeBlob,
}));
vi.mock('../../cindy-media/ledger.js', () => ({
  recordBlob: h.recordBlob,
}));
import { withBlobDeleteExclusive } from '../../cindy-media/blobIngestGate.js';
import { prepareBotInvitationAvatar, finishBotInvitationAvatar } from '../botInvitationAvatar.js';
import type { LedgerDb } from '../../cindy-media/ledger.js';

beforeEach(() => vi.resetAllMocks());

describe('optional invitation portrait', () => {
  it('uses an executable model with its exact provider and a prompt-only guide', async () => {
    h.media
      .mockResolvedValueOnce({
        ok: true,
        models: [{ id: 'current-image', provider_id: 'subscription' }],
      })
      .mockResolvedValueOnce({
        ok: true,
        invocation_id: 'saved-1',
        input_schema: { properties: { prompt: {} }, required: ['prompt'] },
      });
    expect(await prepareBotInvitationAvatar(h.owner)).toBe('saved-1');
    expect(h.media).toHaveBeenLastCalledWith({
      action: 'prepare',
      capability: 'image.generate',
      modelId: 'current-image',
      providerId: 'subscription',
    });
  });

  it('skips a guide requiring extra vendor parameters instead of guessing a request', async () => {
    h.media
      .mockResolvedValueOnce({ ok: true, models: [{ id: 'current-image', provider_id: 'xd' }] })
      .mockResolvedValueOnce({
        ok: true,
        invocation_id: 'saved-1',
        input_schema: { properties: { prompt: {} }, required: ['prompt', 'vendorOption'] },
      });
    expect(await prepareBotInvitationAvatar(h.owner)).toBeNull();
    expect(h.media.mock.calls.every(([request]) => request.action !== 'request')).toBe(true);
  });

  it('reuses Core paid-submit deduplication and polls the same pending invocation', async () => {
    h.media
      .mockResolvedValueOnce({ ok: false, errorCode: 'INVOCATION_ALREADY_USED' })
      .mockResolvedValueOnce({ ok: false, errorCode: 'SUBMISSION_OUTCOME_UNKNOWN' });
    await expect(
      finishBotInvitationAvatar('saved-1', 'portrait', h.owner, {} as LedgerDb),
    ).rejects.toThrow();
    expect(h.media.mock.calls).toEqual([
      [{ action: 'request', invocationId: 'saved-1', body: { prompt: 'portrait' } }],
      [{ action: 'poll', invocationId: 'saved-1' }],
    ]);
  });

  it('does not prepare an image after the account changes during catalog lookup', async () => {
    h.media.mockResolvedValueOnce({
      ok: true,
      models: [{ id: 'current-image', provider_id: 'xd' }],
    });
    h.owner.mockImplementation(() => {
      throw new Error('owner changed');
    });
    await expect(prepareBotInvitationAvatar(h.owner)).rejects.toThrow('owner changed');
    expect(h.media).toHaveBeenCalledTimes(1);
  });

  it('waits for exclusive blob deletion before writing and recording the cropped avatar', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-invitation-avatar-'));
    const sourcePath = path.join(tmpDir, 'source.png');
    const sourceBytes = Buffer.from('source-avatar-bytes');
    const croppedBytes = Buffer.from('cropped-avatar-png');
    fs.writeFileSync(sourcePath, sourceBytes);
    const hash = 'b'.repeat(64);
    const url = `cindy-media://blobs/${hash}.png`;
    const croppedReady = Promise.withResolvers<void>();
    const exclusiveHeld = Promise.withResolvers<void>();
    const releaseExclusive = Promise.withResolvers<void>();
    const events: string[] = [];

    h.media.mockResolvedValueOnce({
      ok: true,
      status: 'complete',
      xdt_image_urls: [`cindy-media://blobs/${'a'.repeat(64)}.png`],
    });
    h.resolveSafe.mockReturnValueOnce({ absPath: sourcePath, mimeType: 'image/png', hash: 'a'.repeat(64) });
    h.createFromBuffer.mockReturnValueOnce({
      isEmpty: () => false,
      getSize: () => ({ width: 4, height: 4 }),
      crop: () => ({
        resize: () => ({
          toPNG: () => {
            croppedReady.resolve();
            return croppedBytes;
          },
        }),
      }),
    });
    h.writeBlob.mockImplementationOnce(async () => {
      events.push('writeBlob');
      return {
        hash,
        ext: '.png',
        mimeType: 'image/png',
        bytes: croppedBytes.length,
        url,
        deduplicated: false,
      };
    });
    h.recordBlob.mockImplementationOnce(async () => {
      events.push('recordBlob');
    });

    const deleteTask = withBlobDeleteExclusive(async () => {
      exclusiveHeld.resolve();
      await releaseExclusive.promise;
      events.push('delete-done');
    });
    try {
      await exclusiveHeld.promise;
      const finishTask = finishBotInvitationAvatar('saved-1', 'portrait', h.owner, {} as LedgerDb);
      await croppedReady.promise;
      await new Promise((resolve) => setImmediate(resolve));
      expect(h.writeBlob).not.toHaveBeenCalled();
      expect(h.recordBlob).not.toHaveBeenCalled();
      releaseExclusive.resolve();
      const [result] = await Promise.all([finishTask, deleteTask]);
      expect(result).toEqual({ url, hash });
      expect(events).toEqual(['delete-done', 'writeBlob', 'recordBlob']);
    } finally {
      releaseExclusive.resolve();
      await deleteTask.catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
