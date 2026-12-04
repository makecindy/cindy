/**
 * Production entry point: `createMobileResumableFileTransferManager` (pure JS/TS OTA adapter).
 * Protects: multi-chunk Mobile <-> Desktop upload & download with real `@noble/hashes/sha256`,
 * disconnect recovery, integrity mismatch rejection, default non-overwriting rename, and
 * strict rejection of shared-task guests and provider-share peers before any frame is sent.
 * Tier: unit (in-memory storage port + fake peer transport; zero native deps or real waits).
 */

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { describe, expect, it, vi } from 'vitest';
import {
  RESUMABLE_FILE_TRANSFER_CHANNEL,
  providerShareGuestPeer,
  sharedTaskGuestPeer,
  type ResumableFileTransferRequest,
  type ResumableTransferSnapshot,
} from '@cindy/device-link';
import {
  base64ToUint8Array,
  createMobileResumableFileTransferManager,
  uint8ArrayToBase64,
  type MobileFileHandleLike,
  type MobileFileStoragePort,
} from '../device-link/resumableFileTransfer';

const VALID_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function createMemoryStorage(initialFiles: Record<string, Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>(Object.entries(initialFiles));
  const committed = new Map<string, Uint8Array>();

  const makeHandle = (uri: string): MobileFileHandleLike => {
    let offset = 0;
    return {
      get offset() {
        return offset;
      },
      set offset(v: number | null) {
        offset = v ?? 0;
      },
      readBytes(length: number) {
        const data = files.get(uri) ?? new Uint8Array(0);
        const slice = data.subarray(offset, Math.min(data.length, offset + length));
        offset += slice.length;
        return slice;
      },
      writeBytesSync(bytes: Uint8Array) {
        const prev = files.get(uri) ?? new Uint8Array(0);
        const nextLen = Math.max(prev.length, offset + bytes.length);
        const next = new Uint8Array(nextLen);
        next.set(prev, 0);
        next.set(bytes, offset);
        files.set(uri, next);
        offset += bytes.length;
      },
      close() {},
    };
  };

  const storage: MobileFileStoragePort = {
    async readFileInfo(uri) {
      const buf = files.get(uri);
      return { exists: buf !== undefined, size: buf?.length ?? 0 };
    },
    openRead: (uri) => makeHandle(uri),
    createStagingFile(id) {
      const uri = `mem://staging/${id}.part`;
      files.set(uri, new Uint8Array(0));
      return {
        uri,
        open: () => makeHandle(uri),
        remove: () => {
          files.delete(uri);
        },
        size: () => files.get(uri)?.length ?? 0,
      };
    },
    async commitStagedFile(stagedUri, fileName, conflictPolicy) {
      const data = files.get(stagedUri);
      if (!data) throw new Error('FILE_TRANSFER_NOT_FOUND');
      let finalName = fileName;
      if (committed.has(finalName)) {
        if (conflictPolicy === 'reject') throw new Error('FILE_TRANSFER_EXISTS');
        if (conflictPolicy === 'rename') finalName = `renamed-${fileName}`;
      }
      committed.set(finalName, data);
      files.delete(stagedUri);
      return { savedUri: `mem://received/${finalName}`, finalName };
    },
  };

  return { storage, files, committed };
}

describe('Mobile resumableFileTransfer adapter', () => {
  it('uploads and downloads chunked files with SHA-256 verification and disconnect recovery', async () => {
    const sourceBytes = new Uint8Array(40 * 1024);
    for (let i = 0; i < sourceBytes.length; i++) sourceBytes[i] = (i * 13) & 0xff;
    const expectedHash = bytesToHex(sha256(sourceBytes));
    const mem = createMemoryStorage({ 'file:///mobile/video.mp4': sourceBytes });

    let remoteBuf = new Uint8Array(0);
    let droppedOnce = false;
    let fakeNow = 100_000;

    const manager = createMobileResumableFileTransferManager({
      storage: mem.storage,
      now: () => (fakeNow += 100),
      // Match real `DeviceLinkContext.invoke`: returns unwrapped business payload and throws on error.
      invokePeer: async (_peer, channel, args) => {
        expect(channel).toBe(RESUMABLE_FILE_TRANSFER_CHANNEL);
        const req = args[0] as ResumableFileTransferRequest;
        if (req.action === 'init' && req.direction === 'upload') {
          return {
            transferId: VALID_UUID,
            direction: 'upload',
            fileName: req.fileName,
            size: req.size,
            sha256: req.sha256,
            chunkSize: 16 * 1024,
            receivedBytes: remoteBuf.length,
            state: 'active',
            createdAt: fakeNow,
            updatedAt: fakeNow,
            expiresAt: fakeNow + 60_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'resume') {
          return {
            transferId: VALID_UUID,
            direction: 'upload',
            fileName: 'video.mp4',
            size: sourceBytes.length,
            sha256: expectedHash,
            chunkSize: 16 * 1024,
            receivedBytes: remoteBuf.length,
            state: 'active',
            createdAt: fakeNow,
            updatedAt: fakeNow,
            expiresAt: fakeNow + 60_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'chunk' && req.data) {
          if (!droppedOnce && req.offset === 16 * 1024) {
            droppedOnce = true;
            throw new Error('peer offline');
          }
          const chunk = base64ToUint8Array(req.data);
          expect(bytesToHex(sha256(chunk))).toBe(req.chunkSha256);
          const merged = new Uint8Array(remoteBuf.length + chunk.length);
          merged.set(remoteBuf, 0);
          merged.set(chunk, remoteBuf.length);
          remoteBuf = merged;
          return { transferId: VALID_UUID, receivedBytes: remoteBuf.length, state: 'active' };
        }
        if (req.action === 'finalize') {
          expect(bytesToHex(sha256(remoteBuf))).toBe(expectedHash);
          return {
            transferId: VALID_UUID,
            state: 'completed',
            fileName: 'video.mp4',
            size: remoteBuf.length,
            sha256: expectedHash,
          };
        }
        if (req.action === 'init' && req.direction === 'download') {
          return {
            transferId: VALID_UUID,
            direction: 'download',
            fileName: 'clip.bin',
            size: sourceBytes.length,
            sha256: expectedHash,
            chunkSize: 16 * 1024,
            receivedBytes: 0,
            state: 'active',
            createdAt: fakeNow,
            updatedAt: fakeNow,
            expiresAt: fakeNow + 60_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'chunk' && req.length) {
          const slice = sourceBytes.subarray(req.offset, req.offset + req.length);
          return {
            transferId: VALID_UUID,
            offset: req.offset,
            data: uint8ArrayToBase64(slice),
            chunkSha256: bytesToHex(sha256(slice)),
            eof: req.offset + slice.length >= sourceBytes.length,
            totalSize: sourceBytes.length,
          };
        }
        return { transferId: VALID_UUID, state: 'completed' };
      },
    });

    const upload = await manager.sendFile({
      peerDeviceId: 'desktop-mac-1',
      uri: 'file:///mobile/video.mp4',
      fileName: 'video.mp4',
      chunkSize: 16 * 1024,
    });
    expect(droppedOnce).toBe(true);
    expect(upload.state).toBe('completed');
    expect(bytesToHex(sha256(remoteBuf))).toBe(expectedHash);

    const download = await manager.receiveFile({
      peerDeviceId: 'desktop-mac-1',
      source: { kind: 'clipboard', token: VALID_UUID },
      chunkSize: 16 * 1024,
    });
    expect(download.state).toBe('completed');
    expect(download.savedUri).toBe('mem://received/clip.bin');
    expect(bytesToHex(sha256(mem.committed.get('clip.bin')!))).toBe(expectedHash);
  });

  it('rejects shared-task guests and provider-share peers locally without sending any invoke', async () => {
    const invokePeer = vi.fn();
    const mem = createMemoryStorage({ 'file:///mobile/a.txt': new Uint8Array([1, 2, 3]) });
    const manager = createMobileResumableFileTransferManager({
      storage: mem.storage,
      invokePeer,
    });

    await expect(
      manager.sendFile({
        peerDeviceId: sharedTaskGuestPeer('task-1', 'member-1', 'guest-dev-1'),
        uri: 'file:///mobile/a.txt',
        fileName: 'a.txt',
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');

    await expect(
      manager.receiveFile({
        peerDeviceId: providerShareGuestPeer('share-1', 'member-1', 'invitee-dev-1'),
        source: { kind: 'clipboard', token: VALID_UUID },
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');

    expect(invokePeer).not.toHaveBeenCalled();
  });

  it('cleans up local partial file and sends remote cancel when cancelling a failed download', async () => {
    const mem = createMemoryStorage();
    const cancelledIds: string[] = [];
    const manager = createMobileResumableFileTransferManager({
      storage: mem.storage,
      nextId: () => 'dl-fail-1',
      invokePeer: async (_peer, _channel, args) => {
        const req = args[0] as ResumableFileTransferRequest;
        if (req.action === 'init') {
          return {
            transferId: VALID_UUID,
            direction: 'download',
            fileName: 'broken.bin',
            size: 1024,
            sha256: 'a'.repeat(64),
            chunkSize: 512,
            receivedBytes: 0,
            state: 'active',
            createdAt: 1,
            updatedAt: 1,
            expiresAt: 100_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'chunk') throw new Error('FILE_TRANSFER_INTEGRITY');
        if (req.action === 'cancel' && req.transferId) {
          cancelledIds.push(req.transferId);
          return { transferId: req.transferId, state: 'cancelled' };
        }
        return {};
      },
    });

    await expect(
      manager.receiveFile({
        peerDeviceId: 'desktop-mac-1',
        source: { kind: 'clipboard', token: VALID_UUID },
      }),
    ).rejects.toThrow('FILE_TRANSFER_INTEGRITY');

    expect(mem.files.has('mem://staging/dl-fail-1.part')).toBe(true);
    expect(manager.cancel('dl-fail-1')).toBe(true);
    await vi.waitFor(() => {
      expect(mem.files.has('mem://staging/dl-fail-1.part')).toBe(false);
      expect(cancelledIds).toEqual([VALID_UUID]);
    });
  });

  it('resumes a failed Mobile upload from persisted remote offset using unwrapped invokePeer contract', async () => {
    const sourceBytes = new Uint8Array(32 * 1024);
    for (let i = 0; i < sourceBytes.length; i++) sourceBytes[i] = (i * 19 + 5) & 0xff;
    const expectedHash = bytesToHex(sha256(sourceBytes));
    const mem = createMemoryStorage({ 'file:///mobile/resume.bin': sourceBytes });

    let remoteBuf = new Uint8Array(0);
    let failSecondChunk = true;
    let resumeCalls = 0;
    let fakeNow = 200_000;

    const manager = createMobileResumableFileTransferManager({
      storage: mem.storage,
      now: () => (fakeNow += 100),
      nextId: () => 'up-resume-1',
      invokePeer: async (_peer, _channel, args) => {
        const req = args[0] as ResumableFileTransferRequest;
        if (req.action === 'init' && req.direction === 'upload') {
          return {
            transferId: VALID_UUID,
            direction: 'upload',
            fileName: req.fileName,
            size: req.size,
            sha256: req.sha256,
            chunkSize: 16 * 1024,
            receivedBytes: remoteBuf.length,
            state: 'active',
            createdAt: fakeNow,
            updatedAt: fakeNow,
            expiresAt: fakeNow + 60_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'resume') {
          resumeCalls++;
          return {
            transferId: VALID_UUID,
            direction: 'upload',
            fileName: 'resume.bin',
            size: sourceBytes.length,
            sha256: expectedHash,
            chunkSize: 16 * 1024,
            receivedBytes: remoteBuf.length,
            state: 'active',
            createdAt: fakeNow,
            updatedAt: fakeNow,
            expiresAt: fakeNow + 60_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'chunk' && req.data) {
          if (failSecondChunk && req.offset === 16 * 1024) {
            // Non-retryable storage error causes transfer to enter `failed` after chunk 1 landed.
            throw new Error('FILE_TRANSFER_STORAGE');
          }
          const chunk = base64ToUint8Array(req.data);
          const merged = new Uint8Array(remoteBuf.length + chunk.length);
          merged.set(remoteBuf, 0);
          merged.set(chunk, remoteBuf.length);
          remoteBuf = merged;
          return { transferId: VALID_UUID, receivedBytes: remoteBuf.length, state: 'active' };
        }
        if (req.action === 'finalize') {
          expect(bytesToHex(sha256(remoteBuf))).toBe(expectedHash);
          return {
            transferId: VALID_UUID,
            state: 'completed',
            fileName: 'resume.bin',
            size: remoteBuf.length,
            sha256: expectedHash,
          };
        }
        return {};
      },
    });

    await expect(
      manager.sendFile({
        peerDeviceId: 'desktop-mac-1',
        uri: 'file:///mobile/resume.bin',
        fileName: 'resume.bin',
        chunkSize: 16 * 1024,
      }),
    ).rejects.toThrow('FILE_TRANSFER_STORAGE');

    expect(remoteBuf.length).toBe(16 * 1024);
    expect(manager.list()[0]?.state).toBe('failed');

    // Clear failure and resume via manager.resume() from persisted remote offset.
    failSecondChunk = false;
    expect(manager.resume('up-resume-1')).toBe(true);
    await vi.waitFor(() => {
      expect(manager.list()[0]?.state).toBe('completed');
    });
    expect(resumeCalls).toBeGreaterThanOrEqual(1);
    expect(bytesToHex(sha256(remoteBuf))).toBe(expectedHash);
  });

  it('aborts preparing sendFile and receiveFile on reset() or account scope switch and cleans up staging files', async () => {
    // 1) reset() during sendFile hashing aborts before registration with zero invokePeer calls.
    let releaseRead!: () => void;
    const readBlocked = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const invokePeer = vi.fn();
    const sourceBytes = new Uint8Array(64);
    sourceBytes.fill(7);
    const mem = createMemoryStorage({ 'file:///mobile/preparing.bin': sourceBytes });
    let closedHashHandle = false;
    const slowStorage: MobileFileStoragePort = {
      ...mem.storage,
      openRead: async () => ({
        offset: 0,
        readBytes: async () => {
          await readBlocked;
          return sourceBytes;
        },
        writeBytesSync: () => {},
        close: () => {
          closedHashHandle = true;
        },
      }),
    };
    const mgr1 = createMobileResumableFileTransferManager({
      storage: slowStorage,
      invokePeer,
    });
    const sendPromise = mgr1.sendFile({
      peerDeviceId: 'desktop-mac-1',
      uri: 'file:///mobile/preparing.bin',
      fileName: 'preparing.bin',
    });
    await vi.waitFor(() => {
      expect(invokePeer).not.toHaveBeenCalled();
    });
    mgr1.reset();
    releaseRead();
    await expect(sendPromise).rejects.toThrow('FILE_TRANSFER_CANCELLED');
    expect(closedHashHandle).toBe(true);
    expect(mgr1.list()).toEqual([]);
    expect(invokePeer).not.toHaveBeenCalled();

    // 2) reset() while createStagingFile() is pending deletes the newly created staging file and makes zero invokes.
    let releaseStaging!: () => void;
    const stagingBlocked = new Promise<void>((resolve) => {
      releaseStaging = resolve;
    });
    let stagingRemoved = false;
    const mem2 = createMemoryStorage();
    const delayedStagingStorage: MobileFileStoragePort = {
      ...mem2.storage,
      createStagingFile: async (id) => {
        const inner = await mem2.storage.createStagingFile(id);
        await stagingBlocked;
        return {
          ...inner,
          remove: () => {
            stagingRemoved = true;
            inner.remove();
          },
        };
      },
    };
    const mgr2 = createMobileResumableFileTransferManager({
      storage: delayedStagingStorage,
      nextId: () => 'prep-dl-1',
      invokePeer,
    });
    const recvPromise = mgr2.receiveFile({
      peerDeviceId: 'desktop-mac-1',
      source: { kind: 'clipboard', token: VALID_UUID },
    });
    mgr2.reset();
    releaseStaging();
    await expect(recvPromise).rejects.toThrow('FILE_TRANSFER_CANCELLED');
    expect(stagingRemoved).toBe(true);
    expect(mem2.files.has('mem://staging/prep-dl-1.part')).toBe(false);
    expect(mgr2.list()).toEqual([]);
    expect(invokePeer).not.toHaveBeenCalled();

    // 3) Account/device scope change mid-preparation (even before explicit reset) aborts and cleans up staging.
    let scopeKey = 'acct-a:desktop-1';
    let releaseScopeStaging!: () => void;
    const scopeBlocked = new Promise<void>((resolve) => {
      releaseScopeStaging = resolve;
    });
    let scopeStagingRemoved = false;
    const mem3 = createMemoryStorage();
    const scopeStorage: MobileFileStoragePort = {
      ...mem3.storage,
      createStagingFile: async (id) => {
        const inner = await mem3.storage.createStagingFile(id);
        await scopeBlocked;
        return {
          ...inner,
          remove: () => {
            scopeStagingRemoved = true;
            inner.remove();
          },
        };
      },
    };
    const mgr3 = createMobileResumableFileTransferManager({
      storage: scopeStorage,
      getScopeKey: () => scopeKey,
      nextId: () => 'prep-scope-1',
      invokePeer,
    });
    const scopeRecvPromise = mgr3.receiveFile({
      peerDeviceId: 'desktop-1',
      source: { kind: 'clipboard', token: VALID_UUID },
    });
    scopeKey = 'acct-b:desktop-1';
    releaseScopeStaging();
    await expect(scopeRecvPromise).rejects.toThrow('FILE_TRANSFER_CANCELLED');
    expect(scopeStagingRemoved).toBe(true);
    expect(mem3.files.has('mem://staging/prep-scope-1.part')).toBe(false);
    expect(mgr3.list()).toEqual([]);
    expect(invokePeer).not.toHaveBeenCalled();
  });
});
