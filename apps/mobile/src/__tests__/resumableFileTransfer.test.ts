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
  __testing as authOwnerTesting,
  invalidateMobileAuthOwnerForSwitch,
  setMobileAuthOwner,
} from '../auth/authOwnerGeneration';
import {
  RESUMABLE_FILE_TRANSFER_CHANNEL,
  providerShareGuestPeer,
  sharedTaskGuestPeer,
  type ResumableFileTransferRequest,
  type ResumableTransferSnapshot,
} from '@cindy/device-link';
import {
  base64ToUint8Array,
  createExpoFileStoragePort,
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

  it('sends remote cancel for active upload/download on normal viewer exit, but sends zero invokes after account switch', async () => {
    const UPLOAD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const DOWNLOAD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const sourceBytes = new Uint8Array(32 * 1024);
    for (let i = 0; i < sourceBytes.length; i++) sourceBytes[i] = (i * 11 + 3) & 0xff;
    const expectedHash = bytesToHex(sha256(sourceBytes));

    // --- Part A: Normal viewer exit (same account still online) ---
    let viewerScope = 'acct-a:desktop-mac-1:1';
    let accountKey: string | null = 'acct-a';
    const cancelledIds: string[] = [];
    const postResetRequests: Array<{ action: string; transferId?: string }> = [];
    let isAfterExit = false;

    let releaseUploadChunk!: () => void;
    let uploadInitSeen!: () => void;
    const uploadInitDone = new Promise<void>((r) => {
      uploadInitSeen = r;
    });
    const uploadChunkBlocked = new Promise<void>((r) => {
      releaseUploadChunk = r;
    });

    let releaseDownloadChunk!: () => void;
    let downloadInitSeen!: () => void;
    const downloadInitDone = new Promise<void>((r) => {
      downloadInitSeen = r;
    });
    const downloadChunkBlocked = new Promise<void>((r) => {
      releaseDownloadChunk = r;
    });

    const memExit = createMemoryStorage({ 'file:///mobile/exit-up.bin': sourceBytes });
    let nextSeq = 0;
    const mgrExit = createMobileResumableFileTransferManager({
      storage: memExit.storage,
      nextId: () => `exit-tx-${++nextSeq}`,
      getScopeKey: () => viewerScope,
      getCleanupAuthKey: () => accountKey,
      invokePeer: async (_peer, _channel, args) => {
        const req = args[0] as ResumableFileTransferRequest;
        if (isAfterExit) {
          postResetRequests.push({
            action: req.action,
            transferId: 'transferId' in req ? req.transferId : undefined,
          });
        }
        if (req.action === 'cancel' && req.transferId) {
          cancelledIds.push(req.transferId);
          return { transferId: req.transferId, state: 'cancelled' };
        }
        if (req.action === 'init' && req.direction === 'upload') {
          uploadInitSeen();
          return {
            transferId: UPLOAD_ID,
            direction: 'upload',
            fileName: req.fileName,
            size: req.size,
            sha256: req.sha256,
            chunkSize: 16 * 1024,
            receivedBytes: 0,
            state: 'active',
            createdAt: 1,
            updatedAt: 1,
            expiresAt: 100_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'init' && req.direction === 'download') {
          downloadInitSeen();
          return {
            transferId: DOWNLOAD_ID,
            direction: 'download',
            fileName: 'remote.bin',
            size: sourceBytes.length,
            sha256: expectedHash,
            chunkSize: 16 * 1024,
            receivedBytes: 0,
            state: 'active',
            createdAt: 1,
            updatedAt: 1,
            expiresAt: 100_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'chunk' && req.transferId === UPLOAD_ID) {
          await uploadChunkBlocked;
          return { transferId: UPLOAD_ID, receivedBytes: 16 * 1024, state: 'active' };
        }
        if (req.action === 'chunk' && req.transferId === DOWNLOAD_ID) {
          await downloadChunkBlocked;
          const slice = sourceBytes.subarray(0, 16 * 1024);
          return {
            transferId: DOWNLOAD_ID,
            offset: 0,
            data: uint8ArrayToBase64(slice),
            chunkSha256: bytesToHex(sha256(slice)),
            eof: false,
            totalSize: sourceBytes.length,
          };
        }
        return {};
      },
    });

    const upPromise = mgrExit.sendFile({
      peerDeviceId: 'desktop-mac-1',
      uri: 'file:///mobile/exit-up.bin',
      fileName: 'exit-up.bin',
      chunkSize: 16 * 1024,
    });
    const dlPromise = mgrExit.receiveFile({
      peerDeviceId: 'desktop-mac-1',
      source: { kind: 'clipboard', token: VALID_UUID },
      chunkSize: 16 * 1024,
    });

    await Promise.all([uploadInitDone, downloadInitDone]);
    // receiveFile allocates its staging id synchronously while sendFile hashes first.
    const exitStagingKey = [...memExit.files.keys()].find((k) => k.startsWith('mem://staging/'));
    expect(exitStagingKey).toBeDefined();

    // Normal viewer unmount: scope becomes unmounted while account remains 'acct-a'.
    viewerScope = 'unmounted:2';
    isAfterExit = true;
    mgrExit.reset({ allowRemoteCancel: true });
    releaseUploadChunk();
    releaseDownloadChunk();

    await expect(upPromise).rejects.toThrow();
    await expect(dlPromise).rejects.toThrow();

    await vi.waitFor(() => {
      expect(cancelledIds).toContain(UPLOAD_ID);
      expect(cancelledIds).toContain(DOWNLOAD_ID);
      expect(memExit.files.has(exitStagingKey!)).toBe(false);
    });
    // Only remote cancel calls are allowed after exit; zero chunk/finalize business invokes.
    expect(postResetRequests.every((r) => r.action === 'cancel')).toBe(true);

    // --- Part B: Account switch (acct-a -> acct-b) must send ZERO invokes on the new connection ---
    let acctScope = 'acct-a:desktop-mac-1:1';
    let currentAcct: string | null = 'acct-a';
    const postSwitchCalls: ResumableFileTransferRequest[] = [];
    let afterSwitch = false;
    let acctUpInitSeen!: () => void;
    let acctDlInitSeen!: () => void;
    const acctUpInitDone = new Promise<void>((r) => {
      acctUpInitSeen = r;
    });
    const acctDlInitDone = new Promise<void>((r) => {
      acctDlInitSeen = r;
    });
    let releaseAcctUp!: () => void;
    let releaseAcctDl!: () => void;
    const acctUpBlocked = new Promise<void>((r) => {
      releaseAcctUp = r;
    });
    const acctDlBlocked = new Promise<void>((r) => {
      releaseAcctDl = r;
    });

    const memSwitch = createMemoryStorage({ 'file:///mobile/switch-up.bin': sourceBytes });
    let switchSeq = 0;
    const mgrSwitch = createMobileResumableFileTransferManager({
      storage: memSwitch.storage,
      nextId: () => `switch-tx-${++switchSeq}`,
      getScopeKey: () => acctScope,
      getCleanupAuthKey: () => currentAcct,
      invokePeer: async (_peer, _channel, args) => {
        const req = args[0] as ResumableFileTransferRequest;
        if (afterSwitch) {
          postSwitchCalls.push(req);
        }
        if (req.action === 'init' && req.direction === 'upload') {
          acctUpInitSeen();
          return {
            transferId: UPLOAD_ID,
            direction: 'upload',
            fileName: req.fileName,
            size: req.size,
            sha256: req.sha256,
            chunkSize: 16 * 1024,
            receivedBytes: 0,
            state: 'active',
            createdAt: 1,
            updatedAt: 1,
            expiresAt: 100_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'init' && req.direction === 'download') {
          acctDlInitSeen();
          return {
            transferId: DOWNLOAD_ID,
            direction: 'download',
            fileName: 'remote.bin',
            size: sourceBytes.length,
            sha256: expectedHash,
            chunkSize: 16 * 1024,
            receivedBytes: 0,
            state: 'active',
            createdAt: 1,
            updatedAt: 1,
            expiresAt: 100_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'chunk' && req.transferId === UPLOAD_ID) {
          await acctUpBlocked;
          return { transferId: UPLOAD_ID, receivedBytes: 16 * 1024, state: 'active' };
        }
        if (req.action === 'chunk' && req.transferId === DOWNLOAD_ID) {
          await acctDlBlocked;
          const slice = sourceBytes.subarray(0, 16 * 1024);
          return {
            transferId: DOWNLOAD_ID,
            offset: 0,
            data: uint8ArrayToBase64(slice),
            chunkSha256: bytesToHex(sha256(slice)),
            eof: false,
            totalSize: sourceBytes.length,
          };
        }
        return {};
      },
    });

    const swUp = mgrSwitch.sendFile({
      peerDeviceId: 'desktop-mac-1',
      uri: 'file:///mobile/switch-up.bin',
      fileName: 'switch-up.bin',
      chunkSize: 16 * 1024,
    });
    const swDl = mgrSwitch.receiveFile({
      peerDeviceId: 'desktop-mac-1',
      source: { kind: 'clipboard', token: VALID_UUID },
      chunkSize: 16 * 1024,
    });
    await Promise.all([acctUpInitDone, acctDlInitDone]);
    const switchStagingKey = [...memSwitch.files.keys()].find((k) =>
      k.startsWith('mem://staging/'),
    );
    expect(switchStagingKey).toBeDefined();

    // Account switches to acct-b: even with default reset(), cleanup auth fails so ZERO invokes ride acct-b's connection.
    currentAcct = 'acct-b';
    acctScope = 'acct-b:desktop-mac-1:2';
    afterSwitch = true;
    mgrSwitch.reset();
    releaseAcctUp();
    releaseAcctDl();

    await expect(swUp).rejects.toThrow();
    await expect(swDl).rejects.toThrow();
    await vi.waitFor(() => {
      expect(memSwitch.files.has(switchStagingKey!)).toBe(false);
    });
    expect(postSwitchCalls).toEqual([]);
  });

  it('blocks late cancel on a new connection when account switches AFTER viewer unmount and enforces preSend re-check', async () => {
    const LATE_UPLOAD_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const LATE_DOWNLOAD_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const sourceBytes = new Uint8Array(16 * 1024);
    sourceBytes.fill(9);
    const expectedHash = bytesToHex(sha256(sourceBytes));

    authOwnerTesting.reset();
    try {
      // 1) Exit viewer -> switch account AFTER unmount (screen refs stay frozen!) -> old init resolves late.
      setMobileAuthOwner('acct-a', 'global');
      let liveConnectionEpoch = 1;
      const newConnRequests: Array<{ action: string; transferId?: string }> = [];
      let switchedToNewConn = false;

      let resolveUpInit!: (val: ResumableTransferSnapshot) => void;
      let resolveDlInit!: (val: ResumableTransferSnapshot) => void;
      let upInitStarted!: () => void;
      let dlInitStarted!: () => void;
      const upInitEntered = new Promise<void>((r) => {
        upInitStarted = r;
      });
      const dlInitEntered = new Promise<void>((r) => {
        dlInitStarted = r;
      });

      const mem = createMemoryStorage({ 'file:///mobile/late-init.bin': sourceBytes });
      const manager = createMobileResumableFileTransferManager({
        storage: mem.storage,
        // Intentionally frozen screen-like ref that NEVER updates after unmount!
        getCleanupAuthKey: () => 'acct-a',
        capturePeerGuards: () => ({
          snapshotConnectionCurrent: () => {
            const startEpoch = liveConnectionEpoch;
            return () => liveConnectionEpoch === startEpoch;
          },
        }),
        invokePeer: async (_peer, _channel, args, opts) => {
          opts?.preSend?.();
          const req = args[0] as ResumableFileTransferRequest;
          if (switchedToNewConn) {
            newConnRequests.push({
              action: req.action,
              transferId: 'transferId' in req ? req.transferId : undefined,
            });
          }
          if (req.action === 'init' && req.direction === 'upload') {
            upInitStarted();
            return await new Promise<ResumableTransferSnapshot>((resolve) => {
              resolveUpInit = resolve;
            });
          }
          if (req.action === 'init' && req.direction === 'download') {
            dlInitStarted();
            return await new Promise<ResumableTransferSnapshot>((resolve) => {
              resolveDlInit = resolve;
            });
          }
          return {};
        },
      });

      const upPromise = manager.sendFile({
        peerDeviceId: 'desktop-mac-1',
        uri: 'file:///mobile/late-init.bin',
        fileName: 'late-init.bin',
      });
      const dlPromise = manager.receiveFile({
        peerDeviceId: 'desktop-mac-1',
        source: { kind: 'clipboard', token: VALID_UUID },
      });

      await Promise.all([upInitEntered, dlInitEntered]);
      const dlStagingKey = [...mem.files.keys()].find((k) => k.startsWith('mem://staging/'));
      expect(dlStagingKey).toBeDefined();

      // Step 1: User exits RemoteDesktopScreen normally while still on acct-a.
      manager.reset({ allowRemoteCancel: true });

      // Step 2: AFTER unmount, user switches account (acct-a -> switching -> acct-b) and connection reconnects.
      // Notice getCleanupAuthKey above is still frozen at 'acct-a', just like an unmounted screen ref.
      invalidateMobileAuthOwnerForSwitch();
      setMobileAuthOwner('acct-b', 'global');
      liveConnectionEpoch = 2;
      switchedToNewConn = true;

      // Step 3: Both old init RPCs resolve late with newly assigned remote transferIds.
      resolveUpInit({
        transferId: LATE_UPLOAD_ID,
        direction: 'upload',
        fileName: 'late-init.bin',
        size: sourceBytes.length,
        sha256: expectedHash,
        chunkSize: 16 * 1024,
        receivedBytes: 0,
        state: 'active',
        createdAt: 1,
        updatedAt: 1,
        expiresAt: 100_000,
      });
      resolveDlInit({
        transferId: LATE_DOWNLOAD_ID,
        direction: 'download',
        fileName: 'late-dl.bin',
        size: sourceBytes.length,
        sha256: expectedHash,
        chunkSize: 16 * 1024,
        receivedBytes: 0,
        state: 'active',
        createdAt: 1,
        updatedAt: 1,
        expiresAt: 100_000,
      });

      await expect(upPromise).rejects.toThrow('FILE_TRANSFER_CANCELLED');
      await expect(dlPromise).rejects.toThrow('FILE_TRANSFER_CANCELLED');
      await Promise.resolve();
      await Promise.resolve();

      // Zero cancel (or any other) requests may leave on Account B's connection, and staging is cleaned up.
      expect(newConnRequests).toEqual([]);
      expect(mem.files.has(dlStagingKey!)).toBe(false);

      // 2) preSend check inside invokePeer aborts cancel if account switches right before packet write.
      setMobileAuthOwner('acct-c', 'global');
      let wireSentAfterSwitch = false;
      let initDone!: () => void;
      const initReady = new Promise<void>((r) => {
        initDone = r;
      });
      let releaseChunk!: () => void;
      const chunkHold = new Promise<void>((r) => {
        releaseChunk = r;
      });
      const mem2 = createMemoryStorage({ 'file:///mobile/presend.bin': sourceBytes });
      const mgr2 = createMobileResumableFileTransferManager({
        storage: mem2.storage,
        invokePeer: async (_peer, _channel, args, opts) => {
          const req = args[0] as ResumableFileTransferRequest;
          if (req.action === 'cancel') {
            // Account switches while cancel is queued inside DeviceLinkContext.invoke before wire write!
            setMobileAuthOwner('acct-d', 'global');
            opts?.preSend?.();
            wireSentAfterSwitch = true;
            return { transferId: req.transferId, state: 'cancelled' };
          }
          opts?.preSend?.();
          if (req.action === 'init' && req.direction === 'upload') {
            initDone();
            return {
              transferId: LATE_UPLOAD_ID,
              direction: 'upload',
              fileName: req.fileName,
              size: req.size,
              sha256: req.sha256,
              chunkSize: 16 * 1024,
              receivedBytes: 0,
              state: 'active',
              createdAt: 1,
              updatedAt: 1,
              expiresAt: 100_000,
            } satisfies ResumableTransferSnapshot;
          }
          await chunkHold;
          return { transferId: LATE_UPLOAD_ID, receivedBytes: sourceBytes.length, state: 'active' };
        },
      });

      const p2 = mgr2.sendFile({
        peerDeviceId: 'desktop-mac-1',
        uri: 'file:///mobile/presend.bin',
        fileName: 'presend.bin',
      });
      await initReady;
      mgr2.reset({ allowRemoteCancel: true });
      releaseChunk();
      await expect(p2).rejects.toThrow();
      await Promise.resolve();
      expect(wireSentAfterSwitch).toBe(false);
    } finally {
      authOwnerTesting.reset();
    }
  });

  it('preserves progress and resumes bidirectional transfers from persisted offsets across same-account connectionEpoch reconnects, while aborting on explicit user close', async () => {
    const UPLOAD_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const DOWNLOAD_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const CHUNK = 16 * 1024;
    const uploadBytes = new Uint8Array(CHUNK * 2);
    const downloadBytes = new Uint8Array(CHUNK * 2);
    for (let i = 0; i < uploadBytes.length; i++) {
      uploadBytes[i] = (i * 23 + 7) & 0xff;
      downloadBytes[i] = (i * 29 + 13) & 0xff;
    }
    const uploadHash = bytesToHex(sha256(uploadBytes));
    const downloadHash = bytesToHex(sha256(downloadBytes));

    authOwnerTesting.reset();
    try {
      setMobileAuthOwner('acct-reconnect', 'global');
      let liveConnectionEpoch = 1;
      let liveUserCloseEpoch = 0;
      const viewerScope = 'acct-reconnect:desktop-mac-1:1';

      let remoteUploadBuf = new Uint8Array(0);
      let failUploadSecondChunkOnce = true;
      let failDownloadSecondChunkOnce = true;
      const uploadChunkOffsets: number[] = [];
      const downloadChunkOffsets: number[] = [];
      let fakeNow = 500_000;
      let nextSeq = 0;

      const mem = createMemoryStorage({ 'file:///mobile/reconnect-up.bin': uploadBytes });
      const manager = createMobileResumableFileTransferManager({
        storage: mem.storage,
        now: () => (fakeNow += 100),
        nextId: () => `reconn-${++nextSeq}`,
        getScopeKey: () => viewerScope,
        capturePeerGuards: () => {
          const startCloseEpoch = liveUserCloseEpoch;
          return {
            isPeerNotUserClosed: () => liveUserCloseEpoch === startCloseEpoch,
            snapshotConnectionCurrent: () => {
              const snapped = liveConnectionEpoch;
              return () => liveConnectionEpoch === snapped;
            },
          };
        },
        invokePeer: async (_peer, _channel, args, opts) => {
          opts?.preSend?.();
          const req = args[0] as ResumableFileTransferRequest;
          if (req.action === 'init' && req.direction === 'upload') {
            return {
              transferId: UPLOAD_ID,
              direction: 'upload',
              fileName: req.fileName,
              size: req.size,
              sha256: req.sha256,
              chunkSize: CHUNK,
              receivedBytes: remoteUploadBuf.length,
              state: 'active',
              createdAt: fakeNow,
              updatedAt: fakeNow,
              expiresAt: fakeNow + 60_000,
            } satisfies ResumableTransferSnapshot;
          }
          if (req.action === 'resume' && req.transferId === UPLOAD_ID) {
            return {
              transferId: UPLOAD_ID,
              direction: 'upload',
              fileName: 'reconnect-up.bin',
              size: uploadBytes.length,
              sha256: uploadHash,
              chunkSize: CHUNK,
              receivedBytes: remoteUploadBuf.length,
              state: 'active',
              createdAt: fakeNow,
              updatedAt: fakeNow,
              expiresAt: fakeNow + 60_000,
            } satisfies ResumableTransferSnapshot;
          }
          if (req.action === 'chunk' && req.transferId === UPLOAD_ID && req.data) {
            if (failUploadSecondChunkOnce && req.offset === CHUNK) {
              failUploadSecondChunkOnce = false;
              // Simulate normal disconnect & reconnect advancing DeviceLink connectionEpoch!
              liveConnectionEpoch = 2;
              throw new Error('FILE_TRANSFER_STORAGE');
            }
            uploadChunkOffsets.push(req.offset);
            const chunk = base64ToUint8Array(req.data);
            expect(bytesToHex(sha256(chunk))).toBe(req.chunkSha256);
            const merged = new Uint8Array(remoteUploadBuf.length + chunk.length);
            merged.set(remoteUploadBuf, 0);
            merged.set(chunk, remoteUploadBuf.length);
            remoteUploadBuf = merged;
            return { transferId: UPLOAD_ID, receivedBytes: remoteUploadBuf.length, state: 'active' };
          }
          if (req.action === 'finalize' && req.transferId === UPLOAD_ID) {
            expect(bytesToHex(sha256(remoteUploadBuf))).toBe(uploadHash);
            return {
              transferId: UPLOAD_ID,
              state: 'completed',
              fileName: 'reconnect-up.bin',
              size: remoteUploadBuf.length,
              sha256: uploadHash,
            };
          }
          if (req.action === 'init' && req.direction === 'download') {
            return {
              transferId: DOWNLOAD_ID,
              direction: 'download',
              fileName: 'reconnect-dl.bin',
              size: downloadBytes.length,
              sha256: downloadHash,
              chunkSize: CHUNK,
              receivedBytes: 0,
              state: 'active',
              createdAt: fakeNow,
              updatedAt: fakeNow,
              expiresAt: fakeNow + 60_000,
            } satisfies ResumableTransferSnapshot;
          }
          if (req.action === 'resume' && req.transferId === DOWNLOAD_ID) {
            return {
              transferId: DOWNLOAD_ID,
              direction: 'download',
              fileName: 'reconnect-dl.bin',
              size: downloadBytes.length,
              sha256: downloadHash,
              chunkSize: CHUNK,
              receivedBytes: 0,
              state: 'active',
              createdAt: fakeNow,
              updatedAt: fakeNow,
              expiresAt: fakeNow + 60_000,
            } satisfies ResumableTransferSnapshot;
          }
          if (req.action === 'chunk' && req.transferId === DOWNLOAD_ID && req.length) {
            if (failDownloadSecondChunkOnce && req.offset === CHUNK) {
              failDownloadSecondChunkOnce = false;
              // Simulate another same-account reconnect advancing connectionEpoch 2 -> 3!
              liveConnectionEpoch = 3;
              throw new Error('FILE_TRANSFER_STORAGE');
            }
            downloadChunkOffsets.push(req.offset);
            const slice = downloadBytes.subarray(req.offset, req.offset + req.length);
            return {
              transferId: DOWNLOAD_ID,
              offset: req.offset,
              data: uint8ArrayToBase64(slice),
              chunkSha256: bytesToHex(sha256(slice)),
              eof: req.offset + slice.length >= downloadBytes.length,
              totalSize: downloadBytes.length,
            };
          }
          if (req.action === 'finalize' && req.transferId === DOWNLOAD_ID) {
            return {
              transferId: DOWNLOAD_ID,
              state: 'completed',
              fileName: 'reconnect-dl.bin',
              size: downloadBytes.length,
              sha256: downloadHash,
            };
          }
          return {};
        },
      });

      // 1) Upload fails after chunk 1 while connectionEpoch bumps 1 -> 2, preserves remoteTransferId & resumes from CHUNK.
      await expect(
        manager.sendFile({
          peerDeviceId: 'desktop-mac-1',
          uri: 'file:///mobile/reconnect-up.bin',
          fileName: 'reconnect-up.bin',
          chunkSize: CHUNK,
        }),
      ).rejects.toThrow('FILE_TRANSFER_STORAGE');

      expect(liveConnectionEpoch).toBe(2);
      const failedUp = manager.list().find((r) => r.direction === 'upload');
      expect(failedUp?.state).toBe('failed');
      expect(failedUp?.remoteTransferId).toBe(UPLOAD_ID);
      expect(remoteUploadBuf.length).toBe(CHUNK);

      expect(manager.resume(failedUp!.id)).toBe(true);
      await vi.waitFor(() => {
        expect(manager.list().find((r) => r.id === failedUp!.id)?.state).toBe('completed');
      });
      expect(uploadChunkOffsets).toEqual([0, CHUNK]);
      expect(bytesToHex(sha256(remoteUploadBuf))).toBe(uploadHash);

      // 2) Download fails after chunk 1 while connectionEpoch bumps 2 -> 3, preserves staging file & resumes from CHUNK.
      await expect(
        manager.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'clipboard', token: VALID_UUID },
          chunkSize: CHUNK,
        }),
      ).rejects.toThrow('FILE_TRANSFER_STORAGE');

      expect(liveConnectionEpoch).toBe(3);
      const failedDl = manager.list().find((r) => r.direction === 'download');
      expect(failedDl?.state).toBe('failed');
      expect(failedDl?.remoteTransferId).toBe(DOWNLOAD_ID);
      const stagedPath = `mem://staging/${failedDl!.id}.part`;
      expect(mem.files.get(stagedPath)?.length).toBe(CHUNK);

      expect(manager.resume(failedDl!.id)).toBe(true);
      await vi.waitFor(() => {
        expect(manager.list().find((r) => r.id === failedDl!.id)?.state).toBe('completed');
      });
      expect(downloadChunkOffsets).toEqual([0, CHUNK]);
      expect(bytesToHex(sha256(mem.committed.get('reconnect-dl.bin')!))).toBe(downloadHash);

      // 3) Explicit user closeLink (userCloseEpoch advances) DOES abort transfers and blocks resume.
      let releaseCloseChunk!: () => void;
      const closeHold = new Promise<void>((r) => {
        releaseCloseChunk = r;
      });
      let closeInitSeen!: () => void;
      const closeInitDone = new Promise<void>((r) => {
        closeInitSeen = r;
      });
      const closeMgr = createMobileResumableFileTransferManager({
        storage: mem.storage,
        getScopeKey: () => viewerScope,
        capturePeerGuards: () => {
          const startCloseEpoch = liveUserCloseEpoch;
          return {
            isPeerNotUserClosed: () => liveUserCloseEpoch === startCloseEpoch,
            snapshotConnectionCurrent: () => () => true,
          };
        },
        invokePeer: async (_peer, _channel, args, opts) => {
          opts?.preSend?.();
          const req = args[0] as ResumableFileTransferRequest;
          if (req.action === 'init' && req.direction === 'upload') {
            closeInitSeen();
            return {
              transferId: UPLOAD_ID,
              direction: 'upload',
              fileName: req.fileName,
              size: req.size,
              sha256: req.sha256,
              chunkSize: CHUNK,
              receivedBytes: 0,
              state: 'active',
              createdAt: 1,
              updatedAt: 1,
              expiresAt: 100_000,
            } satisfies ResumableTransferSnapshot;
          }
          await closeHold;
          return { transferId: UPLOAD_ID, receivedBytes: CHUNK, state: 'active' };
        },
      });
      const closePromise = closeMgr.sendFile({
        peerDeviceId: 'desktop-mac-1',
        uri: 'file:///mobile/reconnect-up.bin',
        fileName: 'reconnect-up.bin',
        chunkSize: CHUNK,
      });
      await closeInitDone;
      liveUserCloseEpoch += 1;
      releaseCloseChunk();
      await expect(closePromise).rejects.toThrow('FILE_TRANSFER_CANCELLED');
      expect(closeMgr.list()).toEqual([]);
    } finally {
      authOwnerTesting.reset();
    }
  });

  it('binds late-init cleanup to the post-reconnect connection at preSend time: cancels once on same connection, zero times if connection is replaced again after exit', async () => {
    const RECONN_UP_ID = '11111111-2222-4333-8444-555555555555';
    const RECONN_DL_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const REPLACED_UP_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const bytes = new Uint8Array(8 * 1024);
    bytes.fill(42);
    const hash = bytesToHex(sha256(bytes));

    authOwnerTesting.reset();
    try {
      setMobileAuthOwner('acct-reconn-init', 'global');

      // --- Part A: wait for reconnect (entered on epoch 1 -> reconnect to epoch 2) -> preSend & send init on epoch 2 -> exit -> init resolves -> EXACTLY ONE cancel on epoch 2 ---
      let liveEpoch = 1;
      let releaseReconnect!: () => void;
      const reconnectWait = new Promise<void>((r) => {
        releaseReconnect = r;
      });
      let upEnteredWait!: () => void;
      let dlEnteredWait!: () => void;
      const upWaitingForReconnect = new Promise<void>((r) => {
        upEnteredWait = r;
      });
      const dlWaitingForReconnect = new Promise<void>((r) => {
        dlEnteredWait = r;
      });
      let upSentOnNewConn!: () => void;
      let dlSentOnNewConn!: () => void;
      const upSent = new Promise<void>((r) => {
        upSentOnNewConn = r;
      });
      const dlSent = new Promise<void>((r) => {
        dlSentOnNewConn = r;
      });
      let resolveUpInit!: (snap: ResumableTransferSnapshot) => void;
      let resolveDlInit!: (snap: ResumableTransferSnapshot) => void;
      const sentCancels: Array<{ transferId: string; epoch: number }> = [];

      const memA = createMemoryStorage({ 'file:///mobile/reconn-init.bin': bytes });
      const mgrA = createMobileResumableFileTransferManager({
        storage: memA.storage,
        capturePeerGuards: () => ({
          isPeerNotUserClosed: () => true,
          snapshotConnectionCurrent: () => {
            const snapped = liveEpoch;
            return () => liveEpoch === snapped;
          },
        }),
        invokePeer: async (_peer, _channel, args, opts) => {
          const req = args[0] as ResumableFileTransferRequest;
          if (req.action === 'cancel' && req.transferId) {
            opts?.preSend?.();
            sentCancels.push({ transferId: req.transferId, epoch: liveEpoch });
            return { transferId: req.transferId, state: 'cancelled' };
          }
          if (req.action === 'init') {
            // Confirm `makeInvoke` entered on epoch 1 before reconnect starts.
            expect(liveEpoch).toBe(1);
            if (req.direction === 'upload') upEnteredWait();
            else dlEnteredWait();
            // Simulate DeviceLinkContext waiting for reconnect BEFORE calling opts.preSend()!
            await reconnectWait;
            opts?.preSend?.();
            if (req.direction === 'upload') {
              upSentOnNewConn();
              return await new Promise<ResumableTransferSnapshot>((r) => {
                resolveUpInit = r;
              });
            }
            dlSentOnNewConn();
            return await new Promise<ResumableTransferSnapshot>((r) => {
              resolveDlInit = r;
            });
          }
          opts?.preSend?.();
          return {};
        },
      });

      const upP = mgrA.sendFile({
        peerDeviceId: 'desktop-mac-1',
        uri: 'file:///mobile/reconn-init.bin',
        fileName: 'reconn-init.bin',
      });
      const dlP = mgrA.receiveFile({
        peerDeviceId: 'desktop-mac-1',
        source: { kind: 'clipboard', token: VALID_UUID },
      });

      // Wait until BOTH upload & download have entered invokePeer on epoch 1 and paused on reconnectWait.
      await Promise.all([upWaitingForReconnect, dlWaitingForReconnect]);

      // Only NOW does reconnect complete on epoch 2; both inits call preSend() and transmit on epoch 2.
      liveEpoch = 2;
      releaseReconnect();
      await Promise.all([upSent, dlSent]);

      const dlStagingKeyA = [...memA.files.keys()].find((k) => k.startsWith('mem://staging/'));
      expect(dlStagingKeyA).toBeDefined();

      // User exits viewer while both inits are still awaiting responses on epoch 2.
      mgrA.reset({ allowRemoteCancel: true });

      // Both init responses arrive late on epoch 2 (still same connection & same account).
      resolveUpInit({
        transferId: RECONN_UP_ID,
        direction: 'upload',
        fileName: 'reconn-init.bin',
        size: bytes.length,
        sha256: hash,
        chunkSize: 8 * 1024,
        receivedBytes: 0,
        state: 'active',
        createdAt: 1,
        updatedAt: 1,
        expiresAt: 100_000,
      });
      resolveDlInit({
        transferId: RECONN_DL_ID,
        direction: 'download',
        fileName: 'reconn-dl.bin',
        size: bytes.length,
        sha256: hash,
        chunkSize: 8 * 1024,
        receivedBytes: 0,
        state: 'active',
        createdAt: 1,
        updatedAt: 1,
        expiresAt: 100_000,
      });

      await expect(upP).rejects.toThrow('FILE_TRANSFER_CANCELLED');
      await expect(dlP).rejects.toThrow('FILE_TRANSFER_CANCELLED');
      await vi.waitFor(() => {
        expect(sentCancels).toHaveLength(2);
      });
      // Exactly one cancel per transferId, both on the post-reconnect epoch 2 connection.
      expect(sentCancels.map((c) => c.transferId).sort()).toEqual([RECONN_UP_ID, RECONN_DL_ID].sort());
      expect(sentCancels.every((c) => c.epoch === 2)).toBe(true);
      expect(memA.files.has(dlStagingKeyA!)).toBe(false);

      // --- Part B: wait for reconnect (entered on epoch 1 -> epoch 2) -> send init on epoch 2 -> exit -> connection replaced AGAIN (2 -> 3) -> init resolves -> ZERO cancels ---
      let liveEpochB = 1;
      let releaseReconnB!: () => void;
      const reconnWaitB = new Promise<void>((r) => {
        releaseReconnB = r;
      });
      let enteredWaitB!: () => void;
      const waitingForReconnB = new Promise<void>((r) => {
        enteredWaitB = r;
      });
      let sentOnEpoch2!: () => void;
      const sentB = new Promise<void>((r) => {
        sentOnEpoch2 = r;
      });
      let resolveInitB!: (snap: ResumableTransferSnapshot) => void;
      const cancelsB: string[] = [];

      const memB = createMemoryStorage({ 'file:///mobile/reconn-b.bin': bytes });
      const mgrB = createMobileResumableFileTransferManager({
        storage: memB.storage,
        capturePeerGuards: () => ({
          isPeerNotUserClosed: () => true,
          snapshotConnectionCurrent: () => {
            const snapped = liveEpochB;
            return () => liveEpochB === snapped;
          },
        }),
        invokePeer: async (_peer, _channel, args, opts) => {
          const req = args[0] as ResumableFileTransferRequest;
          if (req.action === 'cancel' && req.transferId) {
            opts?.preSend?.();
            cancelsB.push(req.transferId);
            return { transferId: req.transferId, state: 'cancelled' };
          }
          if (req.action === 'init') {
            expect(liveEpochB).toBe(1);
            enteredWaitB();
            await reconnWaitB;
            opts?.preSend?.();
            sentOnEpoch2();
            return await new Promise<ResumableTransferSnapshot>((r) => {
              resolveInitB = r;
            });
          }
          opts?.preSend?.();
          return {};
        },
      });

      const pB = mgrB.sendFile({
        peerDeviceId: 'desktop-mac-1',
        uri: 'file:///mobile/reconn-b.bin',
        fileName: 'reconn-b.bin',
      });
      // Wait until init has entered invokePeer on epoch 1 before advancing to epoch 2.
      await waitingForReconnB;
      liveEpochB = 2;
      releaseReconnB();
      await sentB;

      // User exits viewer (binding frozen at epoch 2), THEN connection is replaced again (2 -> 3).
      mgrB.reset({ allowRemoteCancel: true });
      liveEpochB = 3;

      resolveInitB({
        transferId: REPLACED_UP_ID,
        direction: 'upload',
        fileName: 'reconn-b.bin',
        size: bytes.length,
        sha256: hash,
        chunkSize: 8 * 1024,
        receivedBytes: 0,
        state: 'active',
        createdAt: 1,
        updatedAt: 1,
        expiresAt: 100_000,
      });

      await expect(pB).rejects.toThrow('FILE_TRANSFER_CANCELLED');
      await Promise.resolve();
      await Promise.resolve();
      expect(cancelsB).toEqual([]);
    } finally {
      authOwnerTesting.reset();
    }
  });

  // Test value (engineering-conventions §3.2)
  // - Basis: PR #15382 review — Mobile download must block save when cancelled during staged SHA-256
  //   hashing, reject cancel() once irreversible commitStagedFile begins (including while remote finalize
  //   is hung), and roll back commitLocked if commitStagedFile fails so the failed item can still cancel.
  // - Coverage gap: prior Mobile download tests did not suspend staged hash read, remote finalize, or
  //   commitStagedFile failure.
  // - Minimal failing input: calling manager.cancel() during hash read or hung remote finalize previously
  //   returned true, set state to cancelled, and still saved the file and flipped state back to completed.
  // - Tier: unit (real createMobileResumableFileTransferManager + injected storage port, no IO).
  it('guards Mobile download cancel across staged hash read, irreversible save with hung finalize, and save failure rollback', async () => {
    authOwnerTesting.reset();
    setMobileAuthOwner('mobile-owner-commit-guard');
    try {
      const payload = new Uint8Array(6 * 1024);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 19 + 7) & 0xff;
      const payloadHash = bytesToHex(sha256(payload));
      const payloadB64 = uint8ArrayToBase64(payload);

      // Part A: cancel while staged file SHA-256 hash read is suspended -> file NOT saved, staging cleaned, state stays cancelled.
      {
        const mem = createMemoryStorage();
        let enteredHashRead!: () => void;
        const hashReadPaused = new Promise<void>((r) => {
          enteredHashRead = r;
        });
        let releaseHashRead!: () => void;
        const hashReadGate = new Promise<void>((r) => {
          releaseHashRead = r;
        });
        let hashReadHits = 0;
        let commitCalls = 0;

        const wrappedStorage: MobileFileStoragePort = {
          ...mem.storage,
          async createStagingFile(id) {
            const base = await mem.storage.createStagingFile(id);
            return {
              ...base,
              open() {
                const h = base.open();
                const origRead = h.readBytes.bind(h);
                return {
                  get offset() {
                    return h.offset;
                  },
                  set offset(v: number | null) {
                    h.offset = v;
                  },
                  async readBytes(length: number) {
                    hashReadHits += 1;
                    enteredHashRead();
                    await hashReadGate;
                    return origRead(length);
                  },
                  writeBytesSync: (b: Uint8Array) => h.writeBytesSync(b),
                  close: () => h.close(),
                };
              },
            };
          },
          async commitStagedFile(stagedUri, fileName, conflictPolicy) {
            commitCalls += 1;
            return mem.storage.commitStagedFile(stagedUri, fileName, conflictPolicy);
          },
        };

        const mgr = createMobileResumableFileTransferManager({
          storage: wrappedStorage,
          invokePeer: async (_peer, _channel, args, opts) => {
            opts?.preSend?.();
            const req = args[0] as ResumableFileTransferRequest;
            if (req.action === 'init') {
              return {
                transferId: '11111111-1111-4111-8111-111111111111',
                direction: 'download',
                fileName: 'verify-cancel.bin',
                size: payload.length,
                sha256: payloadHash,
                chunkSize: 8 * 1024,
                receivedBytes: 0,
                state: 'active',
                createdAt: 1,
                updatedAt: 1,
                expiresAt: 100_000,
              } satisfies ResumableTransferSnapshot;
            }
            if (req.action === 'chunk') {
              return {
                transferId: '11111111-1111-4111-8111-111111111111',
                offset: 0,
                data: payloadB64,
                chunkSha256: payloadHash,
                eof: true,
                totalSize: payload.length,
              };
            }
            return { transferId: '11111111-1111-4111-8111-111111111111', state: 'cancelled' };
          },
        });

        const dlPromise = mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'workdir', workdir: '/repo', relPath: 'verify-cancel.bin' },
        });
        await hashReadPaused;
        const active = mgr.list()[0];
        expect(active?.state).toBe('verifying');
        expect(mgr.cancel(active!.id)).toBe(true);
        releaseHashRead();

        await expect(dlPromise).rejects.toThrow('FILE_TRANSFER_CANCELLED');
        expect(hashReadHits).toBe(1);
        expect(commitCalls).toBe(0);
        expect(mem.committed.size).toBe(0);
        expect(mem.files.size).toBe(0);
        expect(mgr.list().find((r) => r.id === active!.id)?.state).toBe('cancelled');
      }

      // Part B: remote `finalize` hangs AFTER commitStagedFile saved the file -> cancel() returns false,
      // state never jumps to cancelled, saved file stays intact, and download completes on release.
      {
        const mem = createMemoryStorage();
        let enteredFinalize!: () => void;
        const finalizePaused = new Promise<void>((r) => {
          enteredFinalize = r;
        });
        let releaseFinalize!: () => void;
        const finalizeGate = new Promise<void>((r) => {
          releaseFinalize = r;
        });
        let finalizeHits = 0;

        const mgr = createMobileResumableFileTransferManager({
          storage: mem.storage,
          invokePeer: async (_peer, _channel, args, opts) => {
            opts?.preSend?.();
            const req = args[0] as ResumableFileTransferRequest;
            if (req.action === 'init') {
              return {
                transferId: '22222222-2222-4222-8222-222222222222',
                direction: 'download',
                fileName: 'saved-before-finalize.bin',
                size: payload.length,
                sha256: payloadHash,
                chunkSize: 8 * 1024,
                receivedBytes: 0,
                state: 'active',
                createdAt: 1,
                updatedAt: 1,
                expiresAt: 100_000,
              } satisfies ResumableTransferSnapshot;
            }
            if (req.action === 'chunk') {
              return {
                transferId: '22222222-2222-4222-8222-222222222222',
                offset: 0,
                data: payloadB64,
                chunkSha256: payloadHash,
                eof: true,
                totalSize: payload.length,
              };
            }
            if (req.action === 'finalize') {
              finalizeHits += 1;
              enteredFinalize();
              await finalizeGate;
              return {
                transferId: '22222222-2222-4222-8222-222222222222',
                state: 'completed',
                fileName: 'saved-before-finalize.bin',
                size: payload.length,
                sha256: payloadHash,
              };
            }
            return {};
          },
        });
        const observedStates: string[] = [];
        const off = mgr.subscribe((records) => {
          if (records[0]) observedStates.push(records[0].state);
        });
        try {
          const dlPromise = mgr.receiveFile({
            peerDeviceId: 'desktop-mac-1',
            source: { kind: 'workdir', workdir: '/repo', relPath: 'saved-before-finalize.bin' },
          });
          await finalizePaused;
          expect(finalizeHits).toBe(1);
          expect(mem.committed.get('saved-before-finalize.bin')).toEqual(payload);
          const active = mgr.list()[0];
          expect(active).toBeTruthy();
          expect(mgr.cancel(active!.id)).toBe(false);
          expect(observedStates).not.toContain('cancelled');

          releaseFinalize();
          const done = await dlPromise;
          expect(done.state).toBe('completed');
          expect(observedStates).not.toContain('cancelled');
          expect(mem.committed.get('saved-before-finalize.bin')).toEqual(payload);
        } finally {
          off();
        }
      }

      // Part C: commitStagedFile fails -> commitLocked rolls back so the failed record can still be cancelled.
      {
        const mem = createMemoryStorage();
        let saveFailHits = 0;
        const failingStorage: MobileFileStoragePort = {
          ...mem.storage,
          async commitStagedFile() {
            saveFailHits += 1;
            throw new Error('FILE_TRANSFER_STORAGE: disk full');
          },
        };
        const mgr = createMobileResumableFileTransferManager({
          storage: failingStorage,
          invokePeer: async (_peer, _channel, args, opts) => {
            opts?.preSend?.();
            const req = args[0] as ResumableFileTransferRequest;
            if (req.action === 'init') {
              return {
                transferId: '33333333-3333-4333-8333-333333333333',
                direction: 'download',
                fileName: 'save-fail.bin',
                size: payload.length,
                sha256: payloadHash,
                chunkSize: 8 * 1024,
                receivedBytes: 0,
                state: 'active',
                createdAt: 1,
                updatedAt: 1,
                expiresAt: 100_000,
              } satisfies ResumableTransferSnapshot;
            }
            if (req.action === 'chunk') {
              return {
                transferId: '33333333-3333-4333-8333-333333333333',
                offset: 0,
                data: payloadB64,
                chunkSha256: payloadHash,
                eof: true,
                totalSize: payload.length,
              };
            }
            return { transferId: '33333333-3333-4333-8333-333333333333', state: 'cancelled' };
          },
        });
        const dlPromise = mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'workdir', workdir: '/repo', relPath: 'save-fail.bin' },
        });
        await expect(dlPromise).rejects.toThrow(/FILE_TRANSFER_STORAGE/);
        expect(saveFailHits).toBe(1);
        const failed = mgr.list()[0];
        expect(failed?.state).toBe('failed');
        expect(mgr.cancel(failed!.id)).toBe(true);
        expect(mgr.list().find((r) => r.id === failed!.id)?.state).toBe('cancelled');
        expect(mem.committed.size).toBe(0);
      }
    } finally {
      authOwnerTesting.reset();
    }
  });

  // Test value (engineering-conventions §3.2)
  // - Basis: PR #15382 review — production `createExpoFileStoragePort` must keep cancellation/disconnect/exit/account-switch
  //   open while asynchronously loading expo-file-system and preparing the receive directory (never saving files after
  //   disconnect), and explicit `overwrite` must preserve the original destination file when `source.move(dest)` fails.
  // - Coverage gap: prior tests used `createMemoryStorage()` and did not exercise production `createExpoFileStoragePort`
  //   async receive-dir prep or `overwrite` move-failure preservation.
  // - Minimal failing input: locking `commitLocked` before `receiveDir()` saved the file after disconnect during dir prep;
  //   deleting `dest` before `source.move(dest)` destroyed the original file on move failure.
  // - Tier: unit (real `createExpoFileStoragePort` + real `createMobileResumableFileTransferManager` with fake Expo FS).
  it('blocks save on disconnect/exit/account-switch/cancel during Expo receive-dir prep and preserves original file on overwrite move failure', async () => {
    authOwnerTesting.reset();
    try {
      const payload = new Uint8Array(4 * 1024);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 29 + 3) & 0xff;
      const payloadHash = bytesToHex(sha256(payload));
      const payloadB64 = uint8ArrayToBase64(payload);

      const makeFakeExpoFs = (opts?: {
        onReceiveDirLoad?: () => Promise<void>;
        onReceiveDirCreated?: () => void;
        onMove?: (
          srcUri: string,
          dstUri: string,
          fsFiles: Map<string, Uint8Array>,
        ) => Promise<void> | void;
      }) => {
        const fsFiles = new Map<string, Uint8Array>();
        const joinUri = (base: string, seg: string) => `${base.replace(/\/$/, '')}/${seg}`;
        class FakeDirectory {
          uri: string;
          constructor(parent: string | FakeDirectory, name: string) {
            const p = typeof parent === 'string' ? parent : parent.uri;
            this.uri = joinUri(p, name);
          }
          create() {
            if (this.uri.endsWith('/cindy-received')) {
              opts?.onReceiveDirCreated?.();
            }
          }
        }
        class FakeFile {
          uri: string;
          constructor(first: string | FakeDirectory, second?: string) {
            this.uri =
              typeof first === 'string'
                ? second
                  ? joinUri(first, second)
                  : first
                : joinUri(first.uri, second ?? '');
          }
          get exists() {
            return fsFiles.has(this.uri);
          }
          get size() {
            return fsFiles.get(this.uri)?.length ?? 0;
          }
          create() {
            if (!fsFiles.has(this.uri)) fsFiles.set(this.uri, new Uint8Array(0));
          }
          delete() {
            fsFiles.delete(this.uri);
          }
          // Matches Expo FileSystem 58.0.13 Android CopyMoveStrategy.kt two-phase behavior:
          // Phase 1 checks existence before async move; Phase 2 replaces via renameTo / NIO
          // REPLACE_EXISTING and mutates `this.uri` to `dest.uri` on completion.
          async move(dest: FakeFile): Promise<void> {
            const srcUri = this.uri;
            const dstUri = dest.uri;
            if (fsFiles.has(dstUri)) {
              throw new Error(`EEXIST: destination already exists: ${dstUri}`);
            }
            await opts?.onMove?.(srcUri, dstUri, fsFiles);
            const data = fsFiles.get(srcUri);
            if (!data) throw new Error(`ENOENT: ${srcUri}`);
            fsFiles.set(dstUri, new Uint8Array(data));
            fsFiles.delete(srcUri);
            this.uri = dstUri;
          }
          open() {
            const uri = this.uri;
            let pos = 0;
            return {
              get offset() {
                return pos;
              },
              set offset(v: number | null) {
                pos = v ?? 0;
              },
              async readBytes(length: number) {
                const data = fsFiles.get(uri) ?? new Uint8Array(0);
                const slice = data.subarray(pos, pos + length);
                pos += slice.length;
                return new Uint8Array(slice);
              },
              writeBytesSync(bytes: Uint8Array) {
                const existing = fsFiles.get(uri) ?? new Uint8Array(0);
                const nextLen = Math.max(existing.length, pos + bytes.length);
                const next = new Uint8Array(nextLen);
                next.set(existing, 0);
                next.set(bytes, pos);
                fsFiles.set(uri, next);
                pos += bytes.length;
              },
              close() {},
            };
          }
        }
        let loadCount = 0;
        const loadFs = async () => {
          loadCount += 1;
          // Calls 1-2: createStagingFile; Call 3: commitStagedFile loadFs; Call 4: receiveDir loadFs.
          if (loadCount === 4 && opts?.onReceiveDirLoad) {
            await opts.onReceiveDirLoad();
          }
          return {
            File: FakeFile,
            Directory: FakeDirectory,
            Paths: { cache: 'file:///cache', document: 'file:///doc' },
          } as unknown as typeof import('expo-file-system');
        };
        return { fsFiles, loadFs };
      };

      const makeInvoke = (transferId: string, fileName: string) => async (
        _peer: string,
        _channel: string,
        args: unknown[],
        opts?: { preSend?: () => void },
      ) => {
        opts?.preSend?.();
        const req = args[0] as ResumableFileTransferRequest;
        if (req.action === 'init') {
          return {
            transferId,
            direction: 'download',
            fileName,
            size: payload.length,
            sha256: payloadHash,
            chunkSize: 8 * 1024,
            receivedBytes: 0,
            state: 'active',
            createdAt: 1,
            updatedAt: 1,
            expiresAt: 100_000,
          } satisfies ResumableTransferSnapshot;
        }
        if (req.action === 'chunk') {
          return {
            transferId,
            offset: 0,
            data: payloadB64,
            chunkSha256: payloadHash,
            eof: true,
            totalSize: payload.length,
          };
        }
        return { transferId, state: 'cancelled' };
      };

      // Part A: Explicit disconnect, viewer exit, account switch, and user cancel during receiveDir prep
      //         must all abort before touching destination files.
      for (const mode of ['disconnect', 'exit', 'account-switch', 'cancel'] as const) {
        authOwnerTesting.reset();
        setMobileAuthOwner(`mobile-owner-prep-${mode}`);
        let closeEpoch = 1;
        let enteredPrep!: () => void;
        const prepPaused = new Promise<void>((r) => {
          enteredPrep = r;
        });
        let releasePrep!: () => void;
        const prepGate = new Promise<void>((r) => {
          releasePrep = r;
        });
        let prepHits = 0;

        const fake = makeFakeExpoFs({
          onReceiveDirLoad: async () => {
            prepHits += 1;
            enteredPrep();
            await prepGate;
          },
        });
        const storage = createExpoFileStoragePort(fake.loadFs);
        const mgr = createMobileResumableFileTransferManager({
          storage,
          capturePeerGuards: () => {
            const snap = closeEpoch;
            return { isPeerNotUserClosed: () => closeEpoch === snap };
          },
          invokePeer: makeInvoke('44444444-4444-4444-8444-444444444444', `prep-${mode}.bin`),
        });

        const dlPromise = mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'workdir', workdir: '/repo', relPath: `prep-${mode}.bin` },
          conflictPolicy: 'rename',
        });
        await prepPaused;
        expect(prepHits).toBe(1);

        if (mode === 'disconnect') {
          closeEpoch = 2;
        } else if (mode === 'exit') {
          mgr.reset({ allowRemoteCancel: true });
        } else if (mode === 'account-switch') {
          invalidateMobileAuthOwnerForSwitch();
        } else {
          const active = mgr.list()[0];
          expect(active?.state).toBe('verifying');
          expect(mgr.cancel(active!.id)).toBe(true);
        }
        releasePrep();

        await expect(dlPromise).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
        expect(fake.fsFiles.has(`file:///doc/cindy-received/prep-${mode}.bin`)).toBe(false);
        if (mode === 'cancel') {
          expect(mgr.list()[0]?.state).toBe('cancelled');
        }
      }

      // Part B: Default `rename` waits for async File.move(); pending move locks cancel,
      //         async rejection does NOT report savedUri or send finalize, rolls back commitLocked,
      //         and leaves staging cleanable via cancel().
      {
        authOwnerTesting.reset();
        setMobileAuthOwner('mobile-owner-rename-async-fail');
        let enteredMove!: () => void;
        const movePaused = new Promise<void>((r) => {
          enteredMove = r;
        });
        let rejectMove!: (err: Error) => void;
        const moveGate = new Promise<void>((_res, rej) => {
          rejectMove = rej;
        });
        let moveHits = 0;
        const fake = makeFakeExpoFs({
          onMove: async (srcUri, dstUri) => {
            if (srcUri.endsWith('.part') && dstUri === 'file:///doc/cindy-received/default-fail.bin') {
              moveHits += 1;
              enteredMove();
              await moveGate;
            }
          },
        });
        const seenActions: string[] = [];
        const baseInvoke = makeInvoke('51111111-1111-4111-8111-111111111111', 'default-fail.bin');
        const storage = createExpoFileStoragePort(fake.loadFs);
        const mgr = createMobileResumableFileTransferManager({
          storage,
          invokePeer: async (peer, channel, args, opts) => {
            const req = args[0] as ResumableFileTransferRequest;
            seenActions.push(req.action);
            return baseInvoke(peer, channel, args, opts);
          },
        });

        let settled = false;
        const dlPromise = mgr
          .receiveFile({
            peerDeviceId: 'desktop-mac-1',
            source: { kind: 'workdir', workdir: '/repo', relPath: 'default-fail.bin' },
            conflictPolicy: 'rename',
          })
          .finally(() => {
            settled = true;
          });
        await movePaused;
        expect(moveHits).toBe(1);
        // Move is still pending: transfer MUST NOT have settled, savedUri MUST NOT be set,
        // remote finalize MUST NOT have been sent, and cancel() is locked while move is in flight.
        expect(settled).toBe(false);
        expect(seenActions).not.toContain('finalize');
        const inFlight = mgr.list()[0];
        expect(inFlight?.savedUri).toBeUndefined();
        expect(mgr.cancel(inFlight!.id)).toBe(false);

        rejectMove(new Error('EIO: async rename move failed'));
        await expect(dlPromise).rejects.toThrow(/async rename move failed/);
        expect(seenActions).not.toContain('finalize');
        expect(fake.fsFiles.has('file:///doc/cindy-received/default-fail.bin')).toBe(false);
        const failed = mgr.list()[0];
        expect(failed?.state).toBe('failed');
        expect(failed?.savedUri).toBeUndefined();
        // Staging `.part` is still present and cancel() now succeeds and cleans it up.
        expect([...fake.fsFiles.keys()].some((k) => k.endsWith('.part'))).toBe(true);
        expect(mgr.cancel(failed!.id)).toBe(true);
        await vi.waitFor(() => {
          expect(seenActions).toContain('cancel');
          expect([...fake.fsFiles.keys()].some((k) => k.endsWith('.part'))).toBe(false);
        });
      }

      // Part C: Explicit `overwrite` SUCCEEDS with async URI-mutating + EEXIST-enforcing File.move(),
      //         replacing the target at its pinned URI and removing the hidden backup.
      {
        authOwnerTesting.reset();
        setMobileAuthOwner('mobile-owner-overwrite-ok');
        const originalBytes = new TextEncoder().encode('OLD-OVERWRITE-CONTENT');
        const fake = makeFakeExpoFs();
        fake.fsFiles.set('file:///doc/cindy-received/overwrite-ok.bin', new Uint8Array(originalBytes));

        const storage = createExpoFileStoragePort(fake.loadFs);
        const mgr = createMobileResumableFileTransferManager({
          storage,
          invokePeer: makeInvoke('52222222-2222-4222-8222-222222222222', 'overwrite-ok.bin'),
        });

        const done = await mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'workdir', workdir: '/repo', relPath: 'overwrite-ok.bin' },
          conflictPolicy: 'overwrite',
        });
        expect(done.state).toBe('completed');
        expect(done.savedUri).toBe('file:///doc/cindy-received/overwrite-ok.bin');
        expect(fake.fsFiles.get('file:///doc/cindy-received/overwrite-ok.bin')).toEqual(payload);
        expect([...fake.fsFiles.keys()].filter((k) => k.includes('.cindy-backup-'))).toEqual([]);
      }

      // Part D: Explicit `overwrite` when `source.move(dest)` asynchronously rejects (after `dest` was
      //         moved to hidden backup and its File instance URI mutated) restores the original file
      //         at its pinned URI, removes backup, and rolls back commitLocked so cancel() succeeds.
      {
        authOwnerTesting.reset();
        setMobileAuthOwner('mobile-owner-overwrite-fail');
        const originalBytes = new TextEncoder().encode('ORIGINAL-MOBILE-FILE-CONTENT');
        let moveFailHits = 0;
        const fake = makeFakeExpoFs({
          onMove: async (srcUri, dstUri) => {
            if (srcUri.endsWith('.part') && dstUri === 'file:///doc/cindy-received/target.bin') {
              moveFailHits += 1;
              await Promise.resolve();
              throw new Error('EIO: simulated async move failure');
            }
          },
        });
        fake.fsFiles.set('file:///doc/cindy-received/target.bin', new Uint8Array(originalBytes));

        const storage = createExpoFileStoragePort(fake.loadFs);
        const mgr = createMobileResumableFileTransferManager({
          storage,
          invokePeer: makeInvoke('55555555-5555-4555-8555-555555555555', 'target.bin'),
        });

        const dlPromise = mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'workdir', workdir: '/repo', relPath: 'target.bin' },
          conflictPolicy: 'overwrite',
        });
        await expect(dlPromise).rejects.toThrow(/simulated async move failure/);
        expect(moveFailHits).toBe(1);
        // Original destination file is restored and readable at its exact pinned URI!
        expect(fake.fsFiles.get('file:///doc/cindy-received/target.bin')).toEqual(originalBytes);
        // No backup temp file left behind.
        expect([...fake.fsFiles.keys()].filter((k) => k.includes('.cindy-backup-'))).toEqual([]);
        const failed = mgr.list()[0];
        expect(failed?.state).toBe('failed');
        expect(mgr.cancel(failed!.id)).toBe(true);
        expect(mgr.list().find((r) => r.id === failed!.id)?.state).toBe('cancelled');
      }

      // Part E: Concurrent default `rename` downloads with the SAME filename (e.g. multi-file
      //         clipboard handoff) must serialize candidate selection + move per receive directory
      //         so both finish with distinct paths and exact SHA-256 even under Android two-phase
      //         renameTo/NIO replacement semantics. Also verify a queued waiter cancelled/switched
      //         before acquiring the lock aborts without creating a file.
      {
        authOwnerTesting.reset();
        setMobileAuthOwner('mobile-owner-concurrent-same-name');
        const payloadA = new Uint8Array(2 * 1024);
        const payloadB = new Uint8Array(2 * 1024);
        for (let i = 0; i < payloadA.length; i++) {
          payloadA[i] = (i * 7 + 1) & 0xff;
          payloadB[i] = (i * 13 + 5) & 0xff;
        }
        const hashA = bytesToHex(sha256(payloadA));
        const hashB = bytesToHex(sha256(payloadB));
        const b64A = uint8ArrayToBase64(payloadA);
        const b64B = uint8ArrayToBase64(payloadB);

        let firstEnteredMove!: () => void;
        const firstInMove = new Promise<void>((r) => {
          firstEnteredMove = r;
        });
        let releaseFirstMove!: () => void;
        const firstMoveGate = new Promise<void>((r) => {
          releaseFirstMove = r;
        });
        let firstMovePaused = false;
        let receiveDirCreates = 0;
        let bothAtReceiveDir!: () => void;
        const secondReachedPublishLock = new Promise<void>((r) => {
          bothAtReceiveDir = r;
        });
        const fake = makeFakeExpoFs({
          onReceiveDirCreated: () => {
            receiveDirCreates += 1;
            if (receiveDirCreates === 2) bothAtReceiveDir();
          },
          onMove: async (srcUri, dstUri) => {
            if (!firstMovePaused && srcUri.endsWith('.part') && dstUri.endsWith('/same.bin')) {
              firstMovePaused = true;
              firstEnteredMove();
              await firstMoveGate;
            }
          },
        });
        const storage = createExpoFileStoragePort(fake.loadFs);
        let chunkServedCount = 0;
        let bothChunksServed!: () => void;
        const allChunksServed = new Promise<void>((r) => {
          bothChunksServed = r;
        });
        const mgr = createMobileResumableFileTransferManager({
          storage,
          invokePeer: async (_peer, _channel, args, opts) => {
            opts?.preSend?.();
            const req = args[0] as ResumableFileTransferRequest;
            if (req.action === 'init' && req.direction === 'download') {
              const isA =
                req.source.kind === 'clipboard' && req.source.token === 'clip-tok-a';
              return {
                transferId: isA
                  ? '61111111-1111-4111-8111-111111111111'
                  : '62222222-2222-4222-8222-222222222222',
                direction: 'download',
                fileName: 'same.bin',
                size: isA ? payloadA.length : payloadB.length,
                sha256: isA ? hashA : hashB,
                chunkSize: 8 * 1024,
                receivedBytes: 0,
                state: 'active',
                createdAt: 1,
                updatedAt: 1,
                expiresAt: 100_000,
              } satisfies ResumableTransferSnapshot;
            }
            if (req.action === 'chunk') {
              const isA = req.transferId === '61111111-1111-4111-8111-111111111111';
              chunkServedCount += 1;
              if (chunkServedCount === 2) bothChunksServed();
              return {
                transferId: req.transferId,
                offset: 0,
                data: isA ? b64A : b64B,
                chunkSha256: isA ? hashA : hashB,
                eof: true,
                totalSize: isA ? payloadA.length : payloadB.length,
              };
            }
            return { transferId: 'transferId' in req ? req.transferId : '', state: 'completed' };
          },
        });

        const dlA = mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'clipboard', token: 'clip-tok-a' },
        });
        const dlB = mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'clipboard', token: 'clip-tok-b' },
        });
        await Promise.all([firstInMove, allChunksServed, secondReachedPublishLock]);
        await Promise.resolve();
        await Promise.resolve();
        releaseFirstMove();

        const [doneA, doneB] = await Promise.all([dlA, dlB]);
        expect(doneA.state).toBe('completed');
        expect(doneB.state).toBe('completed');
        expect(doneA.savedUri).toBeTruthy();
        expect(doneB.savedUri).toBeTruthy();
        expect(doneA.savedUri).not.toBe(doneB.savedUri);
        expect(new Set([doneA.savedUri, doneB.savedUri])).toEqual(
          new Set(['file:///doc/cindy-received/same.bin', 'file:///doc/cindy-received/same (1).bin']),
        );
        expect(bytesToHex(sha256(fake.fsFiles.get(doneA.savedUri!)!))).toBe(hashA);
        expect(bytesToHex(sha256(fake.fsFiles.get(doneB.savedUri!)!))).toBe(hashB);

        // Part E2: A queued download waiting on the receive-dir publish lock that is cancelled
        //          before acquiring the lock must re-check `hooks.assertAllowed()` upon waking up
        //          and abort BEFORE picking a destination filename or moving its `.part`.
        let holderEnteredMove!: () => void;
        const holderInMove = new Promise<void>((r) => {
          holderEnteredMove = r;
        });
        let releaseHolder!: () => void;
        const holderGate = new Promise<void>((r) => {
          releaseHolder = r;
        });
        let waiterDirCalls = 0;
        let waiterQueued!: () => void;
        const waiterAtLock = new Promise<void>((r) => {
          waiterQueued = r;
        });
        const fakeQ = makeFakeExpoFs({
          onReceiveDirCreated: () => {
            waiterDirCalls += 1;
            if (waiterDirCalls === 2) waiterQueued();
          },
          onMove: async (srcUri, dstUri) => {
            if (srcUri.endsWith('.part') && dstUri.endsWith('/queued.bin')) {
              holderEnteredMove();
              await holderGate;
            }
          },
        });
        const storageQ = createExpoFileStoragePort(fakeQ.loadFs);
        const mgrQ = createMobileResumableFileTransferManager({
          storage: storageQ,
          invokePeer: async (_peer, _channel, args, opts) => {
            opts?.preSend?.();
            const req = args[0] as ResumableFileTransferRequest;
            if (req.action === 'init' && req.direction === 'download') {
              const isFirst = req.source.kind === 'clipboard' && req.source.token === 'q-1';
              return {
                transferId: isFirst
                  ? '66111111-1111-4111-8111-111111111111'
                  : '66222222-2222-4222-8222-222222222222',
                direction: 'download',
                fileName: 'queued.bin',
                size: payloadA.length,
                sha256: hashA,
                chunkSize: 8 * 1024,
                receivedBytes: 0,
                state: 'active',
                createdAt: 1,
                updatedAt: 1,
                expiresAt: 100_000,
              } satisfies ResumableTransferSnapshot;
            }
            if (req.action === 'chunk') {
              return {
                transferId: req.transferId,
                offset: 0,
                data: b64A,
                chunkSha256: hashA,
                eof: true,
                totalSize: payloadA.length,
              };
            }
            return { transferId: 'transferId' in req ? req.transferId : '', state: 'completed' };
          },
        });
        const qFirst = mgrQ.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'clipboard', token: 'q-1' },
        });
        await holderInMove;
        const qSecond = mgrQ.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'clipboard', token: 'q-2' },
        });
        await waiterAtLock;
        await Promise.resolve();
        // Second download is queued on the receive-dir lock -> cancel() succeeds BEFORE publish.
        const secondRec = mgrQ
          .list()
          .find((r) => r.remoteTransferId === '66222222-2222-4222-8222-222222222222');
        expect(secondRec).toBeTruthy();
        expect(mgrQ.cancel(secondRec!.id)).toBe(true);
        releaseHolder();

        const firstDone = await qFirst;
        expect(firstDone.savedUri).toBe('file:///doc/cindy-received/queued.bin');
        await expect(qSecond).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
        expect(fakeQ.fsFiles.has('file:///doc/cindy-received/queued (1).bin')).toBe(false);
      }

      // Part F: Account switch while async overwrite backup move is in flight must re-verify
      //         `hooks.assertAllowed()` BEFORE overwriting target, restore original bytes from
      //         backup, abort with FILE_TRANSFER_CANCELLED, and never send `finalize`.
      {
        authOwnerTesting.reset();
        setMobileAuthOwner('mobile-owner-backup-switch');
        const originalBytes = new TextEncoder().encode('ORIGINAL-BEFORE-ACCOUNT-SWITCH');
        let enteredBackupMove!: () => void;
        const backupPaused = new Promise<void>((r) => {
          enteredBackupMove = r;
        });
        let releaseBackupMove!: () => void;
        const backupGate = new Promise<void>((r) => {
          releaseBackupMove = r;
        });
        let sourceMoveHits = 0;
        const fake = makeFakeExpoFs({
          onMove: async (srcUri, dstUri) => {
            if (
              srcUri === 'file:///doc/cindy-received/acct-switch.bin' &&
              dstUri.includes('.cindy-backup-')
            ) {
              enteredBackupMove();
              await backupGate;
            }
            if (srcUri.endsWith('.part') && dstUri === 'file:///doc/cindy-received/acct-switch.bin') {
              sourceMoveHits += 1;
            }
          },
        });
        fake.fsFiles.set('file:///doc/cindy-received/acct-switch.bin', new Uint8Array(originalBytes));

        const seenActions: string[] = [];
        const baseInvoke = makeInvoke('63333333-3333-4333-8333-333333333333', 'acct-switch.bin');
        const storage = createExpoFileStoragePort(fake.loadFs);
        const mgr = createMobileResumableFileTransferManager({
          storage,
          invokePeer: async (peer, channel, args, opts) => {
            const req = args[0] as ResumableFileTransferRequest;
            seenActions.push(req.action);
            return baseInvoke(peer, channel, args, opts);
          },
        });

        const dlPromise = mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'workdir', workdir: '/repo', relPath: 'acct-switch.bin' },
          conflictPolicy: 'overwrite',
        });
        await backupPaused;
        // Switch accounts while backup move is in flight.
        invalidateMobileAuthOwnerForSwitch();
        releaseBackupMove();

        await expect(dlPromise).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
        expect(sourceMoveHits).toBe(0);
        expect(seenActions).not.toContain('finalize');
        expect(fake.fsFiles.get('file:///doc/cindy-received/acct-switch.bin')).toEqual(originalBytes);
        expect([...fake.fsFiles.keys()].filter((k) => k.includes('.cindy-backup-'))).toEqual([]);
        expect([...fake.fsFiles.keys()].some((k) => k.endsWith('.part'))).toBe(false);
      }

      // Part G1: Expo Android copy+delete fallback writes destination bytes then fails to delete
      //          staged source (rejecting `source.move()`). Under the receive-dir publish lock,
      //          overwrite rollback must remove the leftover destination written by this failed move
      //          and restore the original file from backup.
      {
        authOwnerTesting.reset();
        setMobileAuthOwner('mobile-owner-copy-delete-rollback');
        const originalBytes = new TextEncoder().encode('ORIGINAL-BEFORE-COPY-DELETE-FAIL');
        let copyDeleteHits = 0;
        const fake = makeFakeExpoFs({
          onMove: async (srcUri, dstUri, fsFiles) => {
            if (srcUri.endsWith('.part') && dstUri === 'file:///doc/cindy-received/copy-del.bin') {
              copyDeleteHits += 1;
              // Simulate Android CopyMoveStrategy fallback: destination already written,
              // staged source deletion fails and move() rejects.
              const stagedData = fsFiles.get(srcUri);
              if (stagedData) {
                fsFiles.set(dstUri, new Uint8Array(stagedData));
              }
              throw new Error('EIO: copy succeeded but deleting source failed');
            }
          },
        });
        fake.fsFiles.set('file:///doc/cindy-received/copy-del.bin', new Uint8Array(originalBytes));

        const seenActions: string[] = [];
        const baseInvoke = makeInvoke('64444444-4444-4444-8444-444444444444', 'copy-del.bin');
        const storage = createExpoFileStoragePort(fake.loadFs);
        const mgr = createMobileResumableFileTransferManager({
          storage,
          invokePeer: async (peer, channel, args, opts) => {
            const req = args[0] as ResumableFileTransferRequest;
            seenActions.push(req.action);
            return baseInvoke(peer, channel, args, opts);
          },
        });

        const dlPromise = mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'workdir', workdir: '/repo', relPath: 'copy-del.bin' },
          conflictPolicy: 'overwrite',
        });
        await expect(dlPromise).rejects.toThrow(/copy succeeded but deleting source failed/);
        expect(copyDeleteHits).toBe(1);
        expect(seenActions).not.toContain('finalize');
        // Original bytes restored at target URI (NOT overwritten by copied new bytes).
        expect(fake.fsFiles.get('file:///doc/cindy-received/copy-del.bin')).toEqual(originalBytes);
        expect([...fake.fsFiles.keys()].filter((k) => k.includes('.cindy-backup-'))).toEqual([]);
        const failed = mgr.list()[0];
        expect(failed?.state).toBe('failed');
        expect(mgr.cancel(failed!.id)).toBe(true);
        await vi.waitFor(() => {
          expect([...fake.fsFiles.keys()].some((k) => k.endsWith('.part'))).toBe(false);
        });
      }

      // Part G2: If restoring the original file from backup ALSO fails, preserve the backup intact
      //          and report its URI in the thrown error.
      {
        authOwnerTesting.reset();
        setMobileAuthOwner('mobile-owner-restore-fail-preserves-backup');
        const originalBytes = new TextEncoder().encode('ORIGINAL-PRESERVED-IN-BACKUP');
        let capturedBackupUri = '';
        const fake = makeFakeExpoFs({
          onMove: async (srcUri, dstUri, fsFiles) => {
            if (
              srcUri === 'file:///doc/cindy-received/restore-fail.bin' &&
              dstUri.includes('.cindy-backup-')
            ) {
              capturedBackupUri = dstUri;
              return;
            }
            if (srcUri.endsWith('.part') && dstUri === 'file:///doc/cindy-received/restore-fail.bin') {
              const stagedData = fsFiles.get(srcUri);
              if (stagedData) fsFiles.set(dstUri, new Uint8Array(stagedData));
              throw new Error('EIO: replacement move failed');
            }
            if (
              srcUri.includes('.cindy-backup-') &&
              dstUri === 'file:///doc/cindy-received/restore-fail.bin'
            ) {
              throw new Error('EACCES: backup restore move denied');
            }
          },
        });
        fake.fsFiles.set('file:///doc/cindy-received/restore-fail.bin', new Uint8Array(originalBytes));

        const storage = createExpoFileStoragePort(fake.loadFs);
        const mgr = createMobileResumableFileTransferManager({
          storage,
          invokePeer: makeInvoke('65555555-5555-4555-8555-555555555555', 'restore-fail.bin'),
        });

        let caught: (Error & { backupUri?: string }) | null = null;
        try {
          await mgr.receiveFile({
            peerDeviceId: 'desktop-mac-1',
            source: { kind: 'workdir', workdir: '/repo', relPath: 'restore-fail.bin' },
            conflictPolicy: 'overwrite',
          });
        } catch (err) {
          caught = err as Error & { backupUri?: string };
        }
        expect(caught).toBeTruthy();
        expect(capturedBackupUri).toContain('.cindy-backup-');
        expect(caught?.message).toContain('restore failed; backup preserved at');
        expect(caught?.message).toContain(capturedBackupUri);
        expect(caught?.backupUri).toBe(capturedBackupUri);
        expect(fake.fsFiles.get(capturedBackupUri)).toEqual(originalBytes);
      }

      // Part H: Default `rename` under Expo Android copy+delete fallback when `reset()` (viewer
      //         exit or account switch) fires AFTER destination bytes are copied and BEFORE source
      //         deletion. Publish must keep `.part` until move & rollback finish (while `reset()`
      //         immediately revokes and clears UI), and BOTH destination and `.part` must be
      //         cleaned up with zero `finalize` whether source deletion succeeds or rejects.
      for (const variant of ['delete-succeeds', 'delete-fails'] as const) {
        authOwnerTesting.reset();
        setMobileAuthOwner(`mobile-owner-rename-reset-${variant}`);
        let copiedBeforeDelete!: () => void;
        const pausedBetweenCopyAndDelete = new Promise<void>((r) => {
          copiedBeforeDelete = r;
        });
        let releaseDeletePhase!: () => void;
        const deletePhaseGate = new Promise<void>((r) => {
          releaseDeletePhase = r;
        });
        let partPresentAtDeletePhase = false;
        let deletePhaseHits = 0;
        const fileName = `reset-copy-del-${variant}.bin`;
        const destUri = `file:///doc/cindy-received/${fileName}`;
        const fake = makeFakeExpoFs({
          onMove: async (srcUri, dstUri, fsFiles) => {
            if (srcUri.endsWith('.part') && dstUri === destUri) {
              // Phase 1 of Android CopyMoveStrategy fallback: destination bytes copied.
              const stagedData = fsFiles.get(srcUri);
              if (stagedData) fsFiles.set(dstUri, new Uint8Array(stagedData));
              copiedBeforeDelete();
              await deletePhaseGate;
              // Phase 2: check whether `.part` stayed owned by publish across `reset()`.
              deletePhaseHits += 1;
              partPresentAtDeletePhase = fsFiles.has(srcUri);
              if (variant === 'delete-fails') {
                throw new Error('EIO: simulated source delete failure after copy');
              }
              if (!partPresentAtDeletePhase) {
                throw new Error('ENOENT: source deleted out from under move()');
              }
            }
          },
        });
        const seenActions: string[] = [];
        const baseInvoke = makeInvoke(
          variant === 'delete-succeeds'
            ? '67111111-1111-4111-8111-111111111111'
            : '67222222-2222-4222-8222-222222222222',
          fileName,
        );
        const storage = createExpoFileStoragePort(fake.loadFs);
        const mgr = createMobileResumableFileTransferManager({
          storage,
          invokePeer: async (peer, channel, args, opts) => {
            const req = args[0] as ResumableFileTransferRequest;
            seenActions.push(req.action);
            return baseInvoke(peer, channel, args, opts);
          },
        });

        const dlPromise = mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'workdir', workdir: '/repo', relPath: fileName },
          conflictPolicy: 'rename',
        });
        await pausedBetweenCopyAndDelete;
        // Trigger `reset()` (account switch / viewer exit) between copy and source delete.
        mgr.reset({ allowRemoteCancel: false });
        // UI list is cleared immediately, while `.part` remains owned by publish until exit.
        expect(mgr.list()).toEqual([]);
        await Promise.resolve();
        await Promise.resolve();
        expect([...fake.fsFiles.keys()].some((k) => k.endsWith('.part'))).toBe(true);
        releaseDeletePhase();

        await expect(dlPromise).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
        expect(deletePhaseHits).toBe(1);
        expect(partPresentAtDeletePhase).toBe(true);
        expect(seenActions).not.toContain('finalize');
        expect(mgr.list()).toEqual([]);
        expect(fake.fsFiles.has(destUri)).toBe(false);
        expect([...fake.fsFiles.keys()].some((k) => k.endsWith('.part'))).toBe(false);
      }

      // Part I: Explicit `overwrite` when `reset()` fires between Android copy and source delete
      //         AND restoring the original file from hidden backup fails with EIO. Existing cancel
      //         cleanup (clearing UI list, removing `.part`, skipping `finalize`) must still run,
      //         AND `receiveFile()` MUST surface the restore error with `backupUri` (not swallow
      //         it into bare `FILE_TRANSFER_CANCELLED`), with original bytes intact in the backup.
      for (const variant of ['delete-succeeds', 'delete-fails'] as const) {
        authOwnerTesting.reset();
        setMobileAuthOwner(`mobile-owner-overwrite-reset-restore-fail-${variant}`);
        const originalBytes = new TextEncoder().encode(`ORIGINAL-OVERWRITE-RESET-${variant}`);
        let copiedBeforeDelete!: () => void;
        const pausedBetweenCopyAndDelete = new Promise<void>((r) => {
          copiedBeforeDelete = r;
        });
        let releaseDeletePhase!: () => void;
        const deletePhaseGate = new Promise<void>((r) => {
          releaseDeletePhase = r;
        });
        let capturedBackupUri = '';
        const fileName = `overwrite-reset-restore-fail-${variant}.bin`;
        const destUri = `file:///doc/cindy-received/${fileName}`;
        const fake = makeFakeExpoFs({
          onMove: async (srcUri, dstUri, fsFiles) => {
            if (srcUri === destUri && dstUri.includes('.cindy-backup-')) {
              capturedBackupUri = dstUri;
              return;
            }
            if (srcUri.endsWith('.part') && dstUri === destUri) {
              const stagedData = fsFiles.get(srcUri);
              if (stagedData) fsFiles.set(dstUri, new Uint8Array(stagedData));
              copiedBeforeDelete();
              await deletePhaseGate;
              if (variant === 'delete-fails') {
                throw new Error('EIO: simulated source delete failure during overwrite');
              }
              return;
            }
            if (srcUri.includes('.cindy-backup-') && dstUri === destUri) {
              throw new Error('EIO: simulated backup restore failure after reset');
            }
          },
        });
        fake.fsFiles.set(destUri, new Uint8Array(originalBytes));

        const seenActions: string[] = [];
        const baseInvoke = makeInvoke(
          variant === 'delete-succeeds'
            ? '68111111-1111-4111-8111-111111111111'
            : '68222222-2222-4222-8222-222222222222',
          fileName,
        );
        const storage = createExpoFileStoragePort(fake.loadFs);
        const mgr = createMobileResumableFileTransferManager({
          storage,
          invokePeer: async (peer, channel, args, opts) => {
            const req = args[0] as ResumableFileTransferRequest;
            seenActions.push(req.action);
            return baseInvoke(peer, channel, args, opts);
          },
        });

        const dlPromise = mgr.receiveFile({
          peerDeviceId: 'desktop-mac-1',
          source: { kind: 'workdir', workdir: '/repo', relPath: fileName },
          conflictPolicy: 'overwrite',
        });
        await pausedBetweenCopyAndDelete;
        mgr.reset({ allowRemoteCancel: false });
        expect(mgr.list()).toEqual([]);
        releaseDeletePhase();

        let caught: (Error & { backupUri?: string }) | null = null;
        try {
          await dlPromise;
        } catch (err) {
          caught = err as Error & { backupUri?: string };
        }
        expect(caught).toBeTruthy();
        expect(capturedBackupUri).toContain('.cindy-backup-');
        expect(caught?.backupUri).toBe(capturedBackupUri);
        expect(caught?.message).toContain('restore failed; backup preserved at');
        expect(caught?.message).toContain(capturedBackupUri);
        expect(caught?.message).toContain('simulated backup restore failure after reset');
        expect(fake.fsFiles.get(capturedBackupUri)).toEqual(originalBytes);
        expect(fake.fsFiles.has(destUri)).toBe(false);
        expect([...fake.fsFiles.keys()].some((k) => k.endsWith('.part'))).toBe(false);
        expect(seenActions).not.toContain('finalize');
        expect(mgr.list()).toEqual([]);
      }
    } finally {
      authOwnerTesting.reset();
    }
  });
});
