import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({ app: { getPath: () => harness.userData } }));
vi.mock('../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({}), isDataOwnerBroadcastScopeCurrent: () => true,
}));

import { createBlobStore } from '../blobStore.js';
import { createChatAttachments } from '../chatAttachmentsCore.js';
import { createStorageIpcHandlers } from '../storageIpc.js';
import { loadAllQueueSnapshotPayloads } from '../../localDb/agentInputQueueSnapshots.js';
import { clearCurrentDbClient } from '../../localDb/client/current.js';

const hostBlobStore = () => createBlobStore({ getUserDataDir: () => harness.userData });
const blobFiles = () => {
  const dir = path.join(harness.userData, 'cindy-media', 'blobs');
  return fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => !f.startsWith('.') && path.extname(f)) : [];
};

beforeEach(() => {
  harness.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-s4-media-'));
  clearCurrentDbClient();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(harness.userData, { recursive: true, force: true });
});

describe('cindy-media in client mode, where Desktop has no local DB', () => {
  it('refuses a Desktop storage cleanup before touching a blob the Host wrote', async () => {
    const written = await hostBlobStore().writeBlob({ buffer: Buffer.from('host-generated-image'), mimeType: 'image/png' });
    const handlers = createStorageIpcHandlers({
      getQueueScanTexts: () => [],
      loadSnapshotPayloads: loadAllQueueSnapshotPayloads,
      getRegisteredDraftUrls: () => [],
    });

    await expect(handlers.cleanup({
      draftUrls: [], zeroRefHashes: [written.hash], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: true,
    })).rejects.toThrow(/storage cleanup failed/);
    expect((await handlers.scan({ draftUrls: [] })).success).toBe(false);
    expect(blobFiles()).toEqual([expect.stringContaining(written.hash)]);
  });

  it('leaves no unrecorded blob behind when a Desktop chat image ingest cannot reach the ledger', async () => {
    const attachments = createChatAttachments({ blobStore: hostBlobStore() });
    await expect(attachments.ingestChatImageBuffer({ buffer: Buffer.from('pasted-image'), mimeType: 'image/png' }))
      .rejects.toThrow(/DbClient not ready/);
    expect(blobFiles(), 'a blob without a ledger row is never recycled by the Host or by Desktop').toEqual([]);
  });

  it('leaves no unrecorded blob behind when ingestChatImageFromPath, the function behind media:cache-for-session, has no ledger', async () => {
    const source = path.join(harness.userData, 'lightbox.png');
    fs.writeFileSync(source, 'lightbox-image');
    const attachments = createChatAttachments({ blobStore: hostBlobStore() });
    await expect(attachments.ingestChatImageFromPath({ sourcePath: source }))
      .rejects.toThrow(/DbClient not ready/);
    expect(blobFiles()).toEqual([]);
  });
});
