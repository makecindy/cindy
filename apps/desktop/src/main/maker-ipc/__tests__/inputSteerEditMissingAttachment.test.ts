import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const local = { remoteHostId: null, agentDeviceId: null, source: 'desktop', workingDir: '/workspace' };
const sessionRow = vi.hoisted(() => vi.fn());
const tempRoot = vi.hoisted(() => ({ value: '' }));

vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({ getSessionRowSnapshotStrict: sessionRow }));
vi.mock('electron', () => ({ app: { getPath: () => tempRoot.value } }));
vi.mock('../../imageCacheStore.desktop.js', () => ({ resolveSafe: vi.fn() }));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({
  resolveSafe: vi.fn(),
  supportedMime: vi.fn(),
  mimeForExt: vi.fn(),
}));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: {} }) }));
vi.mock('../../cindy-media/recycler.js', () => ({ recycleRolledBackBlob: vi.fn() }));
vi.mock('../../cindy-media/ledger.js', () => ({ removeRefById: vi.fn() }));
vi.mock('../../cindy-media/ingest.js', () => ({ ingestMedia: vi.fn() }));
vi.mock('../../device-link/mediaTransfer.desktop.js', () => ({
  downloadToFile: vi.fn(),
  removeRemote: vi.fn(),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import {
  configureTempAttachmentOwner,
  materializeQueuedOssAttachmentsDeferred,
} from '../normalizeAttachments.desktop.js';
import { downloadToFile } from '../../device-link/mediaTransfer.desktop.js';
import { buildAttachmentOssRef } from '../../../shared/attachmentOssRef.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';

function createCoordinator() {
  return new AgentInputCoordinator({
    sendToAgent: async () => ({ kind: 'session-dispatch', source: 'test', dispatched: true }),
    steerToAgent: async () => {},
    abortSession: async () => {},
    isTurnRunning: () => true,
    closeSessionForRebuild: async () => {},
    hasPendingInteraction: () => false,
    getAgentKind: () => 'claude-code',
    getSdkSessionId: async () => undefined,
    createUserMessage: (async () => ({ id: 'm1' })) as never,
    touchUserSend: (async () => {}) as never,
    emitProjection: () => undefined,
  });
}

function queuedItem(clientId: string, text: string, files: AgentInputQueuedMessage['files']): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/workspace',
    files,
    chatMessage: { clientId, role: 'user', content: text },
    createOpts: { agentKind: 'claude-code', workingDir: '/workspace', model: 'claude-sonnet-4-6' },
  };
}

const tempDirs: string[] = [];

beforeEach(async () => {
  vi.clearAllMocks();
  sessionRow.mockResolvedValue(local);
  tempRoot.value = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-steer-edit-attach-'));
  tempDirs.push(tempRoot.value);
  configureTempAttachmentOwner({ instanceId: 'steer-edit-test-owner', processId: process.pid });
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('INPUT_STEER and INPUT_UPDATE_CONTENT missing attachment reporting', () => {
  it('reports deleted source files with reportMissingSource without leaking paths and keeps transfer failures unchanged', async () => {
    const missingPath = path.join(tempRoot.value, 'secret-dir', 'gone.png');
    await fs.mkdir(path.dirname(missingPath), { recursive: true });
    await fs.writeFile(missingPath, 'bye');
    await fs.unlink(missingPath);

    await expect(
      materializeQueuedOssAttachmentsDeferred(
        'task-steer',
        queuedItem('steer-1', 'follow up', [
          { id: 'f1', name: 'gone.png', path: missingPath, ext: '.png', size: 3, category: 'image', mimeType: 'image/png' },
        ]),
        { reportMissingSource: true },
      ),
    ).rejects.toMatchObject({
      code: 'ATTACHMENT_SOURCE_UNAVAILABLE',
      message: '[ATTACHMENT_SOURCE_UNAVAILABLE] gone.png',
    });

    await expect(
      materializeQueuedOssAttachmentsDeferred(
        'task-steer',
        queuedItem('steer-2', 'follow up', [
          { id: 'f2', name: 'C:\\private\\gone.png', path: missingPath, ext: '.png', size: 3, category: 'image', mimeType: 'image/png' },
        ]),
        { reportMissingSource: true },
      ),
    ).rejects.toMatchObject({
      code: 'ATTACHMENT_SOURCE_UNAVAILABLE',
      message: '[ATTACHMENT_SOURCE_UNAVAILABLE] ',
    });

    const keepPath = path.join(tempRoot.value, 'keep.png');
    await fs.writeFile(keepPath, 'ok');
    vi.mocked(downloadToFile).mockRejectedValueOnce(new Error('network timeout'));
    const ossRef = buildAttachmentOssRef({ ossKey: 'k1', originalName: 'remote.png', mimeType: 'image/png', size: 10, sha256: 'a'.repeat(64) });
    await expect(
      materializeQueuedOssAttachmentsDeferred(
        'task-steer',
        queuedItem('steer-3', 'follow up', [
          { id: 'f3', name: 'keep.png', path: keepPath, ext: '.png', size: 2, category: 'image', mimeType: 'image/png' },
          { id: 'f4', name: 'remote.png', path: ossRef, ext: '.png', size: 10, category: 'image', mimeType: 'image/png' },
        ]),
        { reportMissingSource: true },
      ),
    ).rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
    });
  });

  it('rejects deleted source files before mutating an existing queued message', async () => {
    const keepPath = path.join(tempRoot.value, 'keep.png');
    const missingPath = path.join(tempRoot.value, 'secret-dir', 'removed.png');
    await fs.mkdir(path.dirname(missingPath), { recursive: true });
    await fs.writeFile(keepPath, 'keep');
    await fs.writeFile(missingPath, 'gone');
    await fs.unlink(missingPath);

    const coordinator = createCoordinator();
    const originalFile = { id: 'keep-1', name: 'keep.png', path: keepPath, ext: '.png', size: 4, category: 'image' as const, mimeType: 'image/png' };
    coordinator.enqueue('task-edit', queuedItem('q-1', 'original queued text', [originalFile]));

    const tryEdit = async (edited: AgentInputQueuedMessage) => {
      const materialized = await materializeQueuedOssAttachmentsDeferred('task-edit', edited, { reportMissingSource: true });
      coordinator.updateContent('task-edit', 'q-1', materialized.item as AgentInputQueuedMessage);
    };

    await expect(
      tryEdit(queuedItem('q-1', 'edited queued text', [
        originalFile,
        { id: 'miss-1', name: 'removed.png', path: missingPath, ext: '.png', size: 4, category: 'image', mimeType: 'image/png' },
      ])),
    ).rejects.toMatchObject({
      code: 'ATTACHMENT_SOURCE_UNAVAILABLE',
      message: '[ATTACHMENT_SOURCE_UNAVAILABLE] removed.png',
    });

    const afterMissing = coordinator.getProjection('task-edit').pendingQueue;
    expect(afterMissing).toHaveLength(1);
    expect(afterMissing[0]?.text).toBe('original queued text');
    expect(afterMissing[0]?.files).toEqual([originalFile]);

    vi.mocked(downloadToFile).mockRejectedValueOnce(new Error('network timeout'));
    const ossRef = buildAttachmentOssRef({ ossKey: 'k2', originalName: 'remote.png', mimeType: 'image/png', size: 10, sha256: 'a'.repeat(64) });
    await expect(
      tryEdit(queuedItem('q-1', 'edited queued text', [
        originalFile,
        { id: 'oss-1', name: 'remote.png', path: ossRef, ext: '.png', size: 10, category: 'image', mimeType: 'image/png' },
      ])),
    ).rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
    });

    const afterTransfer = coordinator.getProjection('task-edit').pendingQueue;
    expect(afterTransfer).toHaveLength(1);
    expect(afterTransfer[0]?.text).toBe('original queued text');
    expect(afterTransfer[0]?.files).toEqual([originalFile]);
  });

  it('keeps remote peerDeviceId materialization on DEVICE_LINK_MEDIA_TRANSFER_FAILED (source_unavailable)', async () => {
    const missingPath = path.join(tempRoot.value, 'missing-remote.png');
    for (const [sid, cid, text] of [
      ['task-remote', 's-r1', 'remote steer'],
      ['task-remote', 'q-r1', 'edited remote text'],
    ] as const) {
      await expect(
        materializeQueuedOssAttachmentsDeferred(
          sid,
          queuedItem(cid, text, [
            { id: cid, name: 'missing-remote.png', path: missingPath, ext: '.png', size: 4, category: 'image', mimeType: 'image/png' },
          ]),
          { peerDeviceId: 'peer-device' },
        ),
      ).rejects.toMatchObject({
        code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
        message: '[DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (source_unavailable)',
      });
    }
  });
});
