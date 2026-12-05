/**
 * Production entry points: `createResumableFileTransferHost`, `createResumableFileTransferManager`,
 * and real `createInboundDispatch` routing for `device-link:file-transfer:v1`.
 * Protects:
 * - Bidirectional resumable chunked upload & download + disconnect resume from persisted `.part`;
 * - Full-file & per-chunk SHA-256 integrity rejection (never commits corrupted bytes);
 * - Strict workdir/inbox containment, path traversal (`..`), and symlink escape rejection;
 * - Default non-overwriting `rename` conflict policy + `reject` / `overwrite`;
 * - Immediate cleanup on cancel and automatic GC of expired partial files;
 * - Same-account-only gate: shared-task guests, provider-share invitees, revoked controllers,
 *   and cross-controller transferId hijacks are strictly rejected;
 * - Opaque clipboard file handoff tokens (no raw paths, lease-bound revocation).
 * Tier: unit (real temp filesystem under os.tmpdir, in-process dispatch, deterministic clock).
 */

import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RESUMABLE_FILE_TRANSFER_CHANNEL,
  providerShareGuestPeer,
  sharedTaskGuestPeer,
  type ResumableTransferSnapshot,
} from '@cindy/device-link';
import { createInboundDispatch } from '../dispatch.js';
import { createMcpFileTransferExecutor } from '../mcpFileTransferExecutor.js';
import {
  atomicCommitStagedFile,
  createResumableFileTransferHost,
  createResumableFileTransferManager,
  validateAuthorizedTransferWorkdir,
} from '../resumableFileTransferCore.js';
import { collectAuthorizedLocalTransferRoots } from '../resumableFileTransferRoots.js';

const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

async function canCreateSymlinks(dir: string): Promise<boolean> {
  const probe = path.join(dir, '.symlink-probe');
  try {
    await fs.symlink(dir, probe);
    await fs.unlink(probe);
    return true;
  } catch {
    return false;
  }
}

describe('resumableFileTransferCore + dispatch security boundaries', () => {
  let tmpRoot: string;
  let stagingRoot: string;
  let receiveRoot: string;
  let workdir: string;
  let outsideDir: string;
  let ownerCurrent = true;
  let fakeNow = 1_700_000_000_000;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rft-'));
    stagingRoot = path.join(tmpRoot, 'staging');
    receiveRoot = path.join(tmpRoot, 'receive');
    workdir = path.join(tmpRoot, 'workdir');
    outsideDir = path.join(tmpRoot, 'outside');
    await Promise.all([
      fs.mkdir(stagingRoot, { recursive: true }),
      fs.mkdir(receiveRoot, { recursive: true }),
      fs.mkdir(workdir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]);
    ownerCurrent = true;
    fakeNow = 1_700_000_000_000;
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function createHost(ttlMs = 60_000) {
    return createResumableFileTransferHost({
      captureOwner: () => ({
        stagingRoot,
        receiveRoot,
        current: () => ownerCurrent,
      }),
      validateWorkdir: async (candidate) => {
        if (path.resolve(candidate) === path.resolve(workdir)) {
          return { ok: true, canonicalDir: workdir };
        }
        return { ok: false, message: 'workdir not registered' };
      },
      now: () => fakeNow,
      ttlMs,
      checkFreeSpace: async () => true,
    });
  }

  it('completes bidirectional resumable upload and download with disconnect offset recovery and default rename conflict policy', async () => {
    const host = createHost();
    const srcFile = path.join(tmpRoot, 'payload.bin');
    const content = Buffer.alloc(64 * 1024);
    for (let i = 0; i < content.length; i++) content[i] = (i * 31) & 0xff;
    await fs.writeFile(srcFile, content);

    // Pre-existing file with the same name must NOT be overwritten by default (`rename`).
    const existingPath = path.join(workdir, 'payload.bin');
    await fs.writeFile(existingPath, Buffer.from('original-user-file'));

    let dropCount = 0;
    const manager = createResumableFileTransferManager({
      captureOwner: () => ({
        stagingRoot: path.join(tmpRoot, 'client-staging'),
        receiveRoot: path.join(tmpRoot, 'client-receive'),
        current: () => ownerCurrent,
      }),
      invokePeer: async (_peer, req) => {
        if (req.action === 'chunk' && req.data && req.offset === 16 * 1024 && dropCount === 0) {
          dropCount++;
          throw new Error('CONNECTION_LOST');
        }
        return host.handle('ctrl-owner-1', req);
      },
      now: () => fakeNow,
    });

    const uploadRecord = await manager.sendFile({
      peerDeviceId: 'host-1',
      localFilePath: srcFile,
      target: { kind: 'workdir', workdir },
      chunkSize: 16 * 1024,
    });

    expect(dropCount).toBe(1);
    expect(uploadRecord.state).toBe('completed');
    expect(uploadRecord.fileName).toBe('payload (1).bin');
    expect(await fs.readFile(existingPath, 'utf8')).toBe('original-user-file');
    const landed = await fs.readFile(path.join(workdir, 'payload (1).bin'));
    expect(landed.equals(content)).toBe(true);

    // Download the landed file back from workdir through the same protocol.
    const downloadRecord = await manager.receiveFile({
      peerDeviceId: 'host-1',
      source: { kind: 'workdir', workdir, relPath: 'payload (1).bin' },
      chunkSize: 16 * 1024,
    });
    expect(downloadRecord.state).toBe('completed');
    expect(downloadRecord.savedPath).toBeTruthy();
    const downloaded = await fs.readFile(downloadRecord.savedPath!);
    expect(downloaded.equals(content)).toBe(true);

    await host.dispose();
  });

  it('rejects tampered SHA-256 on chunk and finalize without committing to destination', async () => {
    const host = createHost();
    const realBytes = Buffer.from('trusted-file-contents');
    const wrongHash = sha256(Buffer.from('different-contents'));

    const init = (await host.handle('ctrl-1', {
      action: 'init',
      direction: 'upload',
      fileName: 'tampered.txt',
      size: realBytes.length,
      sha256: wrongHash,
      target: { kind: 'workdir', workdir },
    })) as ResumableTransferSnapshot;

    // Wrong per-chunk hash is rejected immediately.
    await expect(
      host.handle('ctrl-1', {
        action: 'chunk',
        transferId: init.transferId,
        offset: 0,
        data: realBytes.toString('base64'),
        chunkSha256: wrongHash,
      }),
    ).rejects.toThrow('FILE_TRANSFER_INTEGRITY');

    // Writing without chunkSha256 is caught on finalize full-file SHA-256 check.
    await host.handle('ctrl-1', {
      action: 'chunk',
      transferId: init.transferId,
      offset: 0,
      data: realBytes.toString('base64'),
    });
    await expect(
      host.handle('ctrl-1', {
        action: 'finalize',
        transferId: init.transferId,
      }),
    ).rejects.toThrow('FILE_TRANSFER_INTEGRITY');

    // Destination file must not exist, and staging `.part` must be removed.
    await expect(fs.access(path.join(workdir, 'tampered.txt'))).rejects.toThrow();
    await expect(fs.access(path.join(stagingRoot, `${init.transferId}.part`))).rejects.toThrow();
    await host.dispose();
  });

  it('blocks path traversal and symlink escapes on both upload targets and download sources', async () => {
    const host = createHost();
    const data = Buffer.from('secret');
    const hash = sha256(data);

    // Path traversal via relDir and fileName
    await expect(
      host.handle('ctrl-1', {
        action: 'init',
        direction: 'upload',
        fileName: 'ok.txt',
        size: data.length,
        sha256: hash,
        target: { kind: 'workdir', workdir, relDir: '../outside' },
      }),
    ).rejects.toThrow('FILE_TRANSFER_PATH_ESCAPE');

    // Unregistered workdir rejected
    await expect(
      host.handle('ctrl-1', {
        action: 'init',
        direction: 'upload',
        fileName: 'ok.txt',
        size: data.length,
        sha256: hash,
        target: { kind: 'workdir', workdir: outsideDir },
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');

    if (await canCreateSymlinks(workdir)) {
      const outsideSecret = path.join(outsideDir, 'secret.txt');
      await fs.writeFile(outsideSecret, 'top-secret');

      // Symlinked directory inside workdir pointing outside
      const escapeDirLink = path.join(workdir, 'escape-dir');
      await fs.symlink(outsideDir, escapeDirLink);
      await expect(
        host.handle('ctrl-1', {
          action: 'init',
          direction: 'upload',
          fileName: 'drop.txt',
          size: data.length,
          sha256: hash,
          target: { kind: 'workdir', workdir, relDir: 'escape-dir' },
        }),
      ).rejects.toThrow('FILE_TRANSFER_SYMLINK_REJECTED');

      // Symlinked file inside workdir pointing outside on download
      const escapeFileLink = path.join(workdir, 'escape-file.txt');
      await fs.symlink(outsideSecret, escapeFileLink);
      await expect(
        host.handle('ctrl-1', {
          action: 'init',
          direction: 'download',
          source: { kind: 'workdir', workdir, relPath: 'escape-file.txt' },
        }),
      ).rejects.toThrow('FILE_TRANSFER_SYMLINK_REJECTED');
    }

    await host.dispose();
  });

  it('cleans up partial files immediately on cancel and sweeps expired partials automatically', async () => {
    const host = createHost(10_000);
    const data = Buffer.from('partial-bytes');
    const hash = sha256(data);

    const t1 = (await host.handle('ctrl-1', {
      action: 'init',
      direction: 'upload',
      fileName: 'cancel-me.bin',
      size: data.length,
      sha256: hash,
      target: { kind: 'inbox' },
    })) as ResumableTransferSnapshot;
    await host.handle('ctrl-1', {
      action: 'cancel',
      transferId: t1.transferId,
    });
    await expect(fs.access(path.join(stagingRoot, `${t1.transferId}.part`))).rejects.toThrow();
    await expect(fs.access(path.join(stagingRoot, `${t1.transferId}.meta.json`))).rejects.toThrow();

    const t2 = (await host.handle('ctrl-1', {
      action: 'init',
      direction: 'upload',
      fileName: 'expire-me.bin',
      size: data.length,
      sha256: hash,
      target: { kind: 'inbox' },
    })) as ResumableTransferSnapshot;
    fakeNow += 20_000;
    await host.sweepExpired();
    await expect(fs.access(path.join(stagingRoot, `${t2.transferId}.part`))).rejects.toThrow();
    await host.dispose();
  });

  it('enforces same-account-only dispatch: rejects shared-task guests, provider-share invitees, and cross-controller hijacks', async () => {
    const host = createHost();
    const dispatch = createInboundDispatch({
      readDeviceLinkSettings: () => ({
        remoteControlEnabled: true,
        revokedControllers: ['ctrl-revoked'],
      }),
      // Even if outer shared-task admission passes, the RESUMABLE_FILE_TRANSFER_CHANNEL
      // defense-in-depth `!isSameAccountController(src)` gate MUST refuse guests.
      captureSharedTaskPeer: () => ({
        sessionId: 'shared-session-1',
        sharedTaskId: 'task-1',
        role: 'guest',
        memberId: 'member-1',
        deviceId: 'guest-dev-1',
        isCurrent: () => true,
      }),
      sharedTaskAccessFailure: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } }),
      assertSharedTaskInvoke: () => {},
      delegatedProviderShareGuestAccess: () => false,
      locallyProvenProviderShareDelegation: () => false,
      noteControllerAccessDenied: () => {},
      noteControllerAccessAllowed: () => {},
    } as never);
    dispatch.setProviderShareAccess({
      guestAccess: () => ({
        shareId: 'share-1',
        providerId: 'prov-1',
        memberId: 'member-1',
        deviceId: 'invitee-dev-1',
      }),
    } as never);
    dispatch.setResumableFileTransferRemoteHandler({
      handle: (raw, peer, assertAccess) => host.handle(peer, raw, assertAccess),
      revokePeer: (peer) => host.revokePeer(peer),
    });

    // Shared-task guest is rejected
    const sharedPeer = sharedTaskGuestPeer('task-1', 'member-1', 'guest-dev-1');
    const sharedRes = await dispatch.runInvoke(sharedPeer, {
      channel: RESUMABLE_FILE_TRANSFER_CHANNEL,
      args: [{ action: 'caps' }],
    });
    expect(sharedRes.ok).toBe(false);
    if (!sharedRes.ok) expect(sharedRes.error.code).toBe('CHANNEL_NOT_ALLOWED');

    // Provider-share invitee is rejected
    const providerPeer = providerShareGuestPeer('share-1', 'member-1', 'invitee-dev-1');
    const providerRes = await dispatch.runInvoke(providerPeer, {
      channel: RESUMABLE_FILE_TRANSFER_CHANNEL,
      args: [{ action: 'caps' }],
    });
    expect(providerRes.ok).toBe(false);
    if (!providerRes.ok) expect(providerRes.error.code).toBe('CHANNEL_NOT_ALLOWED');

    // Revoked controller is rejected
    const revokedRes = await dispatch.runInvoke('ctrl-revoked', {
      channel: RESUMABLE_FILE_TRANSFER_CHANNEL,
      args: [{ action: 'caps' }],
    });
    expect(revokedRes.ok).toBe(false);
    if (!revokedRes.ok) expect(revokedRes.error.code).toBe('ACCESS_REVOKED');

    // Same-account controller succeeds, and another controller cannot hijack its transferId
    const data = Buffer.from('owned-by-ctrl-a');
    const initRes = await dispatch.runInvoke('ctrl-a', {
      channel: RESUMABLE_FILE_TRANSFER_CHANNEL,
      args: [
        {
          action: 'init',
          direction: 'upload',
          fileName: 'mine.txt',
          size: data.length,
          sha256: sha256(data),
          target: { kind: 'inbox' },
        },
      ],
    });
    expect(initRes.ok).toBe(true);
    if (!initRes.ok) throw new Error('expected initRes.ok');
    const transferId = (initRes.result as ResumableTransferSnapshot).transferId;

    const hijackRes = await dispatch.runInvoke('ctrl-b', {
      channel: RESUMABLE_FILE_TRANSFER_CHANNEL,
      args: [{ action: 'status', transferId }],
    });
    expect(hijackRes.ok).toBe(false);
    if (!hijackRes.ok) expect(hijackRes.error.message).toContain('FILE_TRANSFER_DENIED');

    dispatch.setProviderShareAccess(null);
    dispatch.setResumableFileTransferRemoteHandler(null);
    await host.dispose();
  });

  it('mints opaque clipboard handoff tokens bound to peer + lease without exposing raw paths', async () => {
    const host = createHost();
    const clipFile = path.join(workdir, 'slides.pdf');
    const body = Buffer.from('%PDF-1.7-sample');
    await fs.writeFile(clipFile, body);

    const entries = await host.registerClipboardFiles('ctrl-owner', 'lease-42', [clipFile]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: 'slides.pdf', size: body.length });
    expect(JSON.stringify(entries[0])).not.toContain(workdir);

    // Other controller cannot redeem the token
    await expect(
      host.handle('ctrl-other', {
        action: 'init',
        direction: 'download',
        source: { kind: 'clipboard', token: entries[0]!.token },
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');

    // Owning controller can download
    const dl = (await host.handle('ctrl-owner', {
      action: 'init',
      direction: 'download',
      source: { kind: 'clipboard', token: entries[0]!.token },
    })) as ResumableTransferSnapshot;
    expect(dl.fileName).toBe('slides.pdf');
    expect(dl.sha256).toBe(sha256(body));

    // Ending the lease revokes the clipboard handoff token
    host.revokeClipboardLease('lease-42');
    await expect(
      host.handle('ctrl-owner', {
        action: 'init',
        direction: 'download',
        source: { kind: 'clipboard', token: entries[0]!.token },
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');

    await host.dispose();
  });

  it('rejects download init transferId overwrites, sweeps orphaned dl-*.part files, cleans failed cancels, and isolates accounts', async () => {
    let fakeNow = 2_000_000;
    const ttlMs = 60_000;
    let ownerKey = 'cloud:acct-a:1';
    let ownerGen = 1;
    const activeParts = new Set<string>();

    const captureOwner = () => {
      const capturedGen = ownerGen;
      const capturedKey = ownerKey;
      return {
        ownerKey: capturedKey,
        stagingRoot,
        receiveRoot,
        current: () => ownerGen === capturedGen && ownerKey === capturedKey,
      };
    };

    const host = createResumableFileTransferHost({
      captureOwner,
      validateWorkdir: async (dir) =>
        path.resolve(dir) === path.resolve(workdir)
          ? { ok: true, canonicalDir: workdir }
          : { ok: false, message: 'denied' },
      now: () => fakeNow,
      ttlMs,
      checkFreeSpace: async () => true,
      isPartPathInUse: (partPath) => activeParts.has(partPath),
    });

    // 1) Download init transferId collision guard (Thread #4)
    const fileA = path.join(workdir, 'a.bin');
    const fileB = path.join(workdir, 'b.bin');
    await fs.writeFile(fileA, Buffer.from('content-a'));
    await fs.writeFile(fileB, Buffer.from('content-b-different'));
    const fixedId = '11111111-2222-4333-8444-555555555555';

    const dl1 = (await host.handle('ctrl-a', {
      action: 'init',
      direction: 'download',
      transferId: fixedId,
      source: { kind: 'workdir', workdir, relPath: 'a.bin' },
    })) as ResumableTransferSnapshot;
    expect(dl1.transferId).toBe(fixedId);

    // Different controller cannot overwrite or hijack `fixedId`
    await expect(
      host.handle('ctrl-b', {
        action: 'init',
        direction: 'download',
        transferId: fixedId,
        source: { kind: 'workdir', workdir, relPath: 'b.bin' },
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');

    // Same controller cannot overwrite `fixedId` with a different source file
    await expect(
      host.handle('ctrl-a', {
        action: 'init',
        direction: 'download',
        transferId: fixedId,
        source: { kind: 'workdir', workdir, relPath: 'b.bin' },
      }),
    ).rejects.toThrow('FILE_TRANSFER_INVALID');

    // Same controller re-initializing with the exact same source reuses without leaking handle
    const dlReuse = (await host.handle('ctrl-a', {
      action: 'init',
      direction: 'download',
      transferId: fixedId,
      source: { kind: 'workdir', workdir, relPath: 'a.bin' },
    })) as ResumableTransferSnapshot;
    expect(dlReuse.transferId).toBe(fixedId);
    expect(dlReuse.fileName).toBe('a.bin');

    // 2) Orphan `dl-<uuid>.part` GC respects `isPartPathInUse` (Thread #5)
    const orphanDlPart = path.join(stagingRoot, 'dl-22222222-3333-4444-8555-666666666666.part');
    const inUseDlPart = path.join(stagingRoot, 'dl-33333333-4444-4555-8666-777777777777.part');
    await fs.writeFile(orphanDlPart, 'stale');
    await fs.writeFile(inUseDlPart, 'active');
    const oldTime = new Date(fakeNow - ttlMs - 5_000);
    await fs.utimes(orphanDlPart, oldTime, oldTime);
    await fs.utimes(inUseDlPart, oldTime, oldTime);
    activeParts.add(inUseDlPart);

    await host.sweepExpired();
    await expect(fs.stat(orphanDlPart)).rejects.toThrow();
    await expect(fs.stat(inUseDlPart)).resolves.toBeTruthy();
    activeParts.delete(inUseDlPart);

    // 3) Cancel on failed download triggers remote cancel & removes local dl-*.part (Thread #7)
    const remoteCancelIds: string[] = [];
    const manager = createResumableFileTransferManager({
      captureOwner,
      invokePeer: async (_peer, req) => {
        if (req.action === 'cancel' && req.transferId) {
          remoteCancelIds.push(req.transferId);
          return { transferId: req.transferId, state: 'cancelled' };
        }
        if (req.action === 'chunk') {
          throw new Error('FILE_TRANSFER_INTEGRITY');
        }
        return host.handle('ctrl-a', req);
      },
      now: () => fakeNow,
    });

    await expect(
      manager.receiveFile({
        peerDeviceId: 'peer-host',
        source: { kind: 'workdir', workdir, relPath: 'a.bin' },
      }),
    ).rejects.toThrow('FILE_TRANSFER_INTEGRITY');

    const failedRecord = manager.list()[0]!;
    expect(failedRecord.state).toBe('failed');
    const failedPartPath = path.join(stagingRoot, `dl-${failedRecord.id}.part`);
    expect(manager.hasActivePartPath(failedPartPath)).toBe(true);
    await expect(fs.stat(failedPartPath)).resolves.toBeTruthy();

    expect(manager.cancel(failedRecord.id)).toBe(true);
    await vi.waitFor(async () => {
      await expect(fs.stat(failedPartPath)).rejects.toThrow();
      expect(remoteCancelIds.length).toBeGreaterThanOrEqual(1);
    });

    // 4) Account switch hides Account A's records and blocks resuming Account A's transfer (Thread #3)
    const snapshots: number[] = [];
    const unsub = manager.subscribe((list) => snapshots.push(list.length));
    expect(manager.list().length).toBe(1);

    ownerKey = 'cloud:acct-b:2';
    ownerGen = 2;
    expect(manager.list()).toEqual([]);
    expect(manager.get(failedRecord.id)).toBeNull();
    expect(manager.resume(failedRecord.id)).toBe(false);
    await manager.resetForAccountChange();
    expect(snapshots.at(-1)).toBe(0);

    unsub();
    await host.dispose();
  });

  it('rejects existing directories outside authorized roots and rejects clipboard tokens whose underlying file changed', async () => {
    const unauthorizedDir = path.join(tmpRoot, 'outside-existing-dir');
    const nestedAuthorizedDir = path.join(workdir, 'sub-project');
    await fs.mkdir(unauthorizedDir, { recursive: true });
    await fs.mkdir(nestedAuthorizedDir, { recursive: true });

    // Even when the directory exists and `probeDirectory` allows it, an unregistered root MUST be denied.
    const outsideCheck = await validateAuthorizedTransferWorkdir(unauthorizedDir, 'write', {
      probeDirectory: async () => ({ allowed: true }),
      listAuthorizedRoots: () => [workdir],
    });
    expect(outsideCheck.ok).toBe(false);

    const insideCheck = await validateAuthorizedTransferWorkdir(nestedAuthorizedDir, 'write', {
      probeDirectory: async () => ({ allowed: true }),
      listAuthorizedRoots: () => [workdir],
    });
    expect(insideCheck.ok).toBe(true);

    // Clipboard token redemption MUST reject when the file at the granted path was modified/swapped.
    const host = createResumableFileTransferHost({
      captureOwner: () => ({
        ownerKey: 'cloud:acct-a:1',
        stagingRoot,
        receiveRoot,
        current: () => true,
      }),
      validateWorkdir: (dir, mode) =>
        validateAuthorizedTransferWorkdir(dir, mode, {
          probeDirectory: async () => ({ allowed: true }),
          listAuthorizedRoots: () => [workdir],
        }),
      checkFreeSpace: async () => true,
    });

    // Existing dir outside authorized roots is rejected on remote upload init too.
    await expect(
      host.handle('ctrl-owner', {
        action: 'init',
        direction: 'upload',
        fileName: 'evil.txt',
        size: 4,
        sha256: sha256(Buffer.from('evil')),
        target: { kind: 'workdir', workdir: unauthorizedDir },
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');

    const clipPath = path.join(workdir, 'copied.txt');
    await fs.writeFile(clipPath, 'original-content');
    const [entry] = await host.registerClipboardFiles('ctrl-owner', 'lease-9', [clipPath]);
    expect(entry).toBeDefined();

    // Mutate the file after clipboard registration (different size/content).
    await fs.writeFile(clipPath, 'swapped-secret-content-longer');

    await expect(
      host.handle('ctrl-owner', {
        action: 'init',
        direction: 'download',
        source: { kind: 'clipboard', token: entry!.token },
      }),
    ).rejects.toThrow('FILE_TRANSFER_SOURCE_CHANGED');

    // Token is invalidated after detecting file identity mismatch.
    await expect(
      host.handle('ctrl-owner', {
        action: 'init',
        direction: 'download',
        source: { kind: 'clipboard', token: entry!.token },
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');

    await host.dispose();
  });

  it('enforces execution-device isolation and read-only vs write access using real root collection', async () => {
    const localProjectDir = path.join(tmpRoot, 'local-project');
    const readOnlyAttachedDir = path.join(tmpRoot, 'attached-readonly');
    const writableAttachedDir = path.join(tmpRoot, 'attached-writable');
    const sshSameNameLocalDir = path.join(tmpRoot, 'ssh-same-name-local');
    const sshAttachedDir = path.join(tmpRoot, 'ssh-attached-local');
    const otherDeviceLocalDir = path.join(tmpRoot, 'other-device-local');
    const selfDeviceLocalDir = path.join(tmpRoot, 'self-device-local');
    const selfDeviceReadOnlyDir = path.join(tmpRoot, 'self-device-readonly');
    for (const dir of [
      localProjectDir,
      readOnlyAttachedDir,
      writableAttachedDir,
      sshSameNameLocalDir,
      sshAttachedDir,
      otherDeviceLocalDir,
      selfDeviceLocalDir,
      selfDeviceReadOnlyDir,
    ]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.writeFile(path.join(readOnlyAttachedDir, 'spec.txt'), 'readonly-spec');
    await fs.writeFile(path.join(sshSameNameLocalDir, 'secret.txt'), 'ssh-local-collision');
    await fs.writeFile(path.join(otherDeviceLocalDir, 'other.txt'), 'other-device-collision');

    const collectedRoots = collectAuthorizedLocalTransferRoots({
      selfDeviceId: 'dev-self-1',
      sessionRows: [
        // SSH session whose remote workingDir happens to match a real local directory path.
        { workingDir: sshSameNameLocalDir, remoteHostId: 'ssh-prod', status: 'active' },
        // Deleted local session must not authorize anything.
        { workingDir: otherDeviceLocalDir, remoteHostId: null, status: 'deleted' },
        // Active local session with a read-only extraDir.
        {
          workingDir: localProjectDir,
          remoteHostId: null,
          status: 'active',
          extraDirs: JSON.stringify([selfDeviceReadOnlyDir]),
        },
      ],
      projectDirectories: {
        [`local:${localProjectDir}`]: [
          { path: readOnlyAttachedDir, access: 'read' },
          { path: writableAttachedDir, access: 'write' },
        ],
        // SSH project with same-named local dirs & writable attached dir must NEVER authorize local access.
        [`remote:ssh-prod:${sshSameNameLocalDir}`]: [
          { path: sshAttachedDir, access: 'write' },
        ],
        // Another execution device's project must NEVER authorize local access on this machine.
        [`device:dev-other-2:${otherDeviceLocalDir}`]: [
          { path: otherDeviceLocalDir, access: 'write' },
        ],
        // Current execution device's project IS authorized, preserving entry.access.
        [`device:dev-self-1:${selfDeviceLocalDir}`]: [
          { path: selfDeviceReadOnlyDir, access: 'read' },
        ],
      },
    });

    const host = createResumableFileTransferHost({
      captureOwner: () => ({
        ownerKey: 'cloud:acct-a:1',
        stagingRoot,
        receiveRoot,
        current: () => true,
      }),
      validateWorkdir: (dir, mode) =>
        validateAuthorizedTransferWorkdir(dir, mode, {
          probeDirectory: async () => ({ allowed: true }),
          listAuthorizedRoots: () => collectedRoots,
        }),
      checkFreeSpace: async () => true,
    });

    // 1) SSH same-named local directory & its attached dir rejected for BOTH download ('read') and upload ('write').
    for (const forbiddenDir of [sshSameNameLocalDir, sshAttachedDir, otherDeviceLocalDir]) {
      await expect(
        host.handle('ctrl-owner', {
          action: 'init',
          direction: 'upload',
          fileName: 'nope.txt',
          size: 4,
          sha256: sha256(Buffer.from('nope')),
          target: { kind: 'workdir', workdir: forbiddenDir },
        }),
      ).rejects.toThrow('FILE_TRANSFER_DENIED');
    }
    await expect(
      host.handle('ctrl-owner', {
        action: 'init',
        direction: 'download',
        source: { kind: 'workdir', workdir: sshSameNameLocalDir, relPath: 'secret.txt' },
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');
    await expect(
      host.handle('ctrl-owner', {
        action: 'init',
        direction: 'download',
        source: { kind: 'workdir', workdir: otherDeviceLocalDir, relPath: 'other.txt' },
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');

    // 2) Read-only attached directory allows download ('read') but REJECTS upload ('write').
    const roDownload = (await host.handle('ctrl-owner', {
      action: 'init',
      direction: 'download',
      source: { kind: 'workdir', workdir: readOnlyAttachedDir, relPath: 'spec.txt' },
    })) as ResumableTransferSnapshot;
    expect(roDownload.direction).toBe('download');
    expect(roDownload.fileName).toBe('spec.txt');

    for (const roDir of [readOnlyAttachedDir, selfDeviceReadOnlyDir]) {
      await expect(
        host.handle('ctrl-owner', {
          action: 'init',
          direction: 'upload',
          fileName: 'write-attempt.txt',
          size: 4,
          sha256: sha256(Buffer.from('data')),
          target: { kind: 'workdir', workdir: roDir },
        }),
      ).rejects.toThrow('FILE_TRANSFER_DENIED');
    }

    // 3) Writable attached dir and matching self-device project dir allow uploads ('write').
    for (const writableDir of [writableAttachedDir, selfDeviceLocalDir]) {
      const okUpload = (await host.handle('ctrl-owner', {
        action: 'init',
        direction: 'upload',
        fileName: 'ok.txt',
        size: 4,
        sha256: sha256(Buffer.from('data')),
        target: { kind: 'workdir', workdir: writableDir },
      })) as ResumableTransferSnapshot;
      expect(okUpload.direction).toBe('upload');
    }

    await host.dispose();
  });

  it('prevents cross-direction transferId collisions on download-then-upload and concurrent bidirectional init', async () => {
    const srcPath = path.join(workdir, 'download-src.bin');
    const srcPayload = Buffer.from('download-source-payload-bytes');
    await fs.writeFile(srcPath, srcPayload);

    const host = createResumableFileTransferHost({
      captureOwner: () => ({
        ownerKey: 'cloud:acct-a:1',
        stagingRoot,
        receiveRoot,
        current: () => true,
      }),
      validateWorkdir: async (dir) => ({ ok: true, canonicalDir: dir }),
      checkFreeSpace: async () => true,
    });

    // 1) Download init first, then upload init with the SAME transferId MUST be rejected without polluting staging.
    const seqId = '22222222-2222-4222-8222-222222222222';
    const dlInit = (await host.handle('ctrl-owner', {
      action: 'init',
      direction: 'download',
      transferId: seqId,
      source: { kind: 'workdir', workdir, relPath: 'download-src.bin' },
    })) as ResumableTransferSnapshot;
    expect(dlInit.transferId).toBe(seqId);

    // Same peer trying to reuse active download transferId for upload -> FILE_TRANSFER_INVALID.
    await expect(
      host.handle('ctrl-owner', {
        action: 'init',
        direction: 'upload',
        transferId: seqId,
        fileName: 'clash.bin',
        size: 4,
        sha256: sha256(Buffer.from('1234')),
        target: { kind: 'inbox' },
      }),
    ).rejects.toThrow('FILE_TRANSFER_INVALID');

    // Different peer trying to reuse active download transferId for upload -> FILE_TRANSFER_DENIED.
    await expect(
      host.handle('ctrl-other', {
        action: 'init',
        direction: 'upload',
        transferId: seqId,
        fileName: 'clash.bin',
        size: 4,
        sha256: sha256(Buffer.from('1234')),
        target: { kind: 'inbox' },
      }),
    ).rejects.toThrow('FILE_TRANSFER_DENIED');

    // No upload staging metadata/part was created for seqId, and the active download still completes.
    await expect(fs.stat(path.join(stagingRoot, `${seqId}.meta.json`))).rejects.toThrow();
    const chunk = (await host.handle('ctrl-owner', {
      action: 'chunk',
      transferId: seqId,
      offset: 0,
      length: srcPayload.length,
    })) as { data: string; eof: boolean };
    expect(Buffer.from(chunk.data, 'base64').equals(srcPayload)).toBe(true);
    expect(chunk.eof).toBe(true);
    await host.handle('ctrl-owner', { action: 'finalize', transferId: seqId });

    // 2) Concurrent bidirectional init with the SAME transferId: exactly one succeeds, never dual state.
    const raceId = '33333333-3333-4333-8333-333333333333';
    const [uploadRes, downloadRes] = await Promise.allSettled([
      host.handle('ctrl-owner', {
        action: 'init',
        direction: 'upload',
        transferId: raceId,
        fileName: 'race.bin',
        size: 4,
        sha256: sha256(Buffer.from('race')),
        target: { kind: 'inbox' },
      }),
      host.handle('ctrl-owner', {
        action: 'init',
        direction: 'download',
        transferId: raceId,
        source: { kind: 'workdir', workdir, relPath: 'download-src.bin' },
      }),
    ]);

    const fulfilled = [uploadRes, downloadRes].filter((r) => r.status === 'fulfilled');
    const rejected = [uploadRes, downloadRes].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason?.message).toBe('FILE_TRANSFER_INVALID');

    const status = (await host.handle('ctrl-owner', {
      action: 'status',
      transferId: raceId,
    })) as ResumableTransferSnapshot;
    const winningDir = (fulfilled[0] as PromiseFulfilledResult<ResumableTransferSnapshot>).value.direction;
    expect(status.direction).toBe(winningDir);
    if (winningDir === 'download') {
      await expect(fs.stat(path.join(stagingRoot, `${raceId}.meta.json`))).rejects.toThrow();
    }

    await host.dispose();
  });

  it('rejects SSH task initiator send and receive against Desktop same-named local directories', async () => {
    const sharedPath = path.join(tmpRoot, 'same-named-project');
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.writeFile(path.join(sharedPath, 'local-secret.txt'), 'desktop-only-secret');

    const sendFile = vi.fn(async () => ({
      id: 'tx-send',
      peerDeviceId: 'peer-2',
      direction: 'upload' as const,
      fileName: 'local-secret.txt',
      size: 19,
      sha256: sha256(Buffer.from('desktop-only-secret')),
      transferredBytes: 19,
      speedBps: 0,
      etaSeconds: 0,
      state: 'completed' as const,
      createdAt: 1,
      updatedAt: 1,
    }));
    const receiveFile = vi.fn(async () => ({
      id: 'tx-recv',
      peerDeviceId: 'peer-2',
      direction: 'download' as const,
      fileName: 'remote.txt',
      size: 6,
      sha256: sha256(Buffer.from('remote')),
      transferredBytes: 6,
      speedBps: 0,
      etaSeconds: 0,
      state: 'completed' as const,
      savedPath: path.join(sharedPath, 'remote.txt'),
      createdAt: 1,
      updatedAt: 1,
    }));
    const fakeManager = {
      list: () => [],
      get: () => null,
      resume: () => false,
      cancel: () => false,
      sendFile,
      receiveFile,
    };

    const sessionsById: Record<
      string,
      { status: string; workingDir: string | null; remoteHostId: string | null }
    > = {
      'sess-ssh-ctx': { status: 'active', workingDir: sharedPath, remoteHostId: 'ssh-prod' },
      'sess-ssh-db-only': { status: 'active', workingDir: sharedPath, remoteHostId: 'ssh-prod' },
      'sess-deleted': { status: 'deleted', workingDir: sharedPath, remoteHostId: null },
      'sess-local': { status: 'active', workingDir: sharedPath, remoteHostId: null },
    };

    const execute = createMcpFileTransferExecutor({
      isSessionSharedTaskActive: () => false,
      isAppSessionBoundaryPending: () => false,
      getSessionSnapshot: async (id) => sessionsById[id] ?? null,
      getTransferManager: async () => fakeManager,
    });

    // 1) SSH session (marked on context OR only in trusted DB) MUST be rejected for send & receive to workdir.
    for (const ctx of [
      { sessionId: 'sess-ssh-ctx', workingDir: sharedPath, remoteHostId: 'ssh-prod' },
      // Even if caller context omits remoteHostId, trusted DB snapshot identifies the SSH execution host.
      { sessionId: 'sess-ssh-db-only', workingDir: sharedPath },
    ]) {
      const sendRes = await execute(ctx, {
        action: 'send',
        deviceId: 'peer-2',
        localPath: 'local-secret.txt',
      });
      expect(sendRes.ok).toBe(false);
      if (!sendRes.ok) expect(sendRes.errorCode).toBe('UNSUPPORTED_CAPABILITY');

      const recvDefaultRes = await execute(ctx, {
        action: 'receive',
        deviceId: 'peer-2',
        remoteWorkdir: '/remote/work',
        remoteRelPath: 'remote.txt',
      });
      expect(recvDefaultRes.ok).toBe(false);
      if (!recvDefaultRes.ok) expect(recvDefaultRes.errorCode).toBe('UNSUPPORTED_CAPABILITY');

      const recvWorkdirRes = await execute(ctx, {
        action: 'receive',
        deviceId: 'peer-2',
        remoteWorkdir: '/remote/work',
        remoteRelPath: 'remote.txt',
        targetKind: 'workdir',
      });
      expect(recvWorkdirRes.ok).toBe(false);
      if (!recvWorkdirRes.ok) expect(recvWorkdirRes.errorCode).toBe('UNSUPPORTED_CAPABILITY');
    }

    // 2) Unknown or deleted sessions fail closed without trusting context.workingDir.
    for (const badId of ['sess-missing', 'sess-deleted']) {
      const sendRes = await execute(
        { sessionId: badId, workingDir: sharedPath },
        { action: 'send', deviceId: 'peer-2', localPath: 'local-secret.txt' },
      );
      expect(sendRes.ok).toBe(false);
      if (!sendRes.ok) expect(sendRes.errorCode).toBe('PERMISSION_DENIED');

      const recvRes = await execute(
        { sessionId: badId, workingDir: sharedPath },
        {
          action: 'receive',
          deviceId: 'peer-2',
          remoteWorkdir: '/remote/work',
          remoteRelPath: 'remote.txt',
        },
      );
      expect(recvRes.ok).toBe(false);
      if (!recvRes.ok) expect(recvRes.errorCode).toBe('PERMISSION_DENIED');
    }

    expect(sendFile).not.toHaveBeenCalled();
    expect(receiveFile).not.toHaveBeenCalled();

    // 3) Verified local session succeeds for both send and receive using authoritative workingDir.
    const okSend = await execute(
      { sessionId: 'sess-local', workingDir: '/untrusted/spoofed/path' },
      { action: 'send', deviceId: 'peer-2', localPath: 'local-secret.txt' },
    );
    expect(okSend.ok).toBe(true);
    expect(sendFile).toHaveBeenCalledWith(
      expect.objectContaining({
        localFilePath: await fs.realpath(path.join(sharedPath, 'local-secret.txt')),
      }),
    );

    const okRecv = await execute(
      { sessionId: 'sess-local', workingDir: '/untrusted/spoofed/path' },
      {
        action: 'receive',
        deviceId: 'peer-2',
        remoteWorkdir: '/remote/work',
        remoteRelPath: 'remote.txt',
      },
    );
    expect(okRecv.ok).toBe(true);
    expect(receiveFile).toHaveBeenCalledWith(
      expect.objectContaining({
        localDestDir: await fs.realpath(sharedPath),
      }),
    );
  });

  it('stages cross-volume commits to a hidden temp file, cleans up on open/copy failure, and publishes atomically without overwrite', async () => {
    const destDir = path.join(tmpRoot, 'cross-vol-dest');
    await fs.mkdir(destDir, { recursive: true });
    const payload = Buffer.alloc(300 * 1024, 0x5a);
    const payloadHash = sha256(payload);
    const partPath = path.join(stagingRoot, 'cross-vol.part');
    await fs.mkdir(stagingRoot, { recursive: true });
    await fs.writeFile(partPath, payload);

    const simulateExdevFromStaging = async (src: string, dst: string) => {
      if (src === partPath) {
        const err = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException;
        err.code = 'EXDEV';
        throw err;
      }
      await fs.link(src, dst);
    };

    // 1) Source open failure after EXDEV leaves ZERO destination file and ZERO temp files.
    await expect(
      atomicCommitStagedFile(partPath, destDir, 'report.bin', 'rename', payloadHash, payload.length, {
        linkFile: simulateExdevFromStaging,
        openRead: async () => {
          const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        },
      }),
    ).rejects.toThrow('EACCES');
    expect(await fs.readdir(destDir)).toEqual([]);

    // 2) Mid-copy interruption after EXDEV never exposes the final filename and cleans up temp file.
    await expect(
      atomicCommitStagedFile(partPath, destDir, 'report.bin', 'reject', payloadHash, payload.length, {
        linkFile: simulateExdevFromStaging,
        onCrossVolumeWriteChunk: async () => {
          // Final destination filename MUST NOT exist while copying into hidden temp file.
          await expect(fs.lstat(path.join(destDir, 'report.bin'))).rejects.toThrow();
          throw new Error('EIO: simulated copy interruption');
        },
      }),
    ).rejects.toThrow('EIO: simulated copy interruption');
    expect(await fs.readdir(destDir)).toEqual([]);

    // 3) Successful cross-volume publish writes verified bytes atomically and honors reject / rename policies.
    const first = await atomicCommitStagedFile(
      partPath,
      destDir,
      'report.bin',
      'reject',
      payloadHash,
      payload.length,
      { linkFile: simulateExdevFromStaging },
    );
    expect(first.finalName).toBe('report.bin');
    expect((await fs.readFile(first.savedPath)).equals(payload)).toBe(true);
    expect(await fs.readdir(destDir)).toEqual(['report.bin']);

    // Existing file is never overwritten under 'reject'.
    await expect(
      atomicCommitStagedFile(partPath, destDir, 'report.bin', 'reject', payloadHash, payload.length, {
        linkFile: simulateExdevFromStaging,
      }),
    ).rejects.toThrow('FILE_TRANSFER_EXISTS');
    expect(await fs.readdir(destDir)).toEqual(['report.bin']);

    // Under 'rename', atomically publishes numbered sibling and cleans up hidden temp file.
    const second = await atomicCommitStagedFile(
      partPath,
      destDir,
      'report.bin',
      'rename',
      payloadHash,
      payload.length,
      { linkFile: simulateExdevFromStaging },
    );
    expect(second.finalName).toBe('report (1).bin');
    expect((await fs.readFile(second.savedPath)).equals(payload)).toBe(true);
    expect((await fs.readdir(destDir)).sort()).toEqual(['report (1).bin', 'report.bin']);

    // 4) Concurrent cross-volume commits racing on the same filename never overwrite each other.
    const raceDir = path.join(tmpRoot, 'cross-vol-race');
    await fs.mkdir(raceDir, { recursive: true });
    const partA = path.join(stagingRoot, 'race-a.part');
    const partB = path.join(stagingRoot, 'race-b.part');
    const bufA = Buffer.alloc(64 * 1024, 0x11);
    const bufB = Buffer.alloc(64 * 1024, 0x22);
    await fs.writeFile(partA, bufA);
    await fs.writeFile(partB, bufB);
    const exdevFromParts = async (src: string, dst: string) => {
      if (src === partA || src === partB) {
        const err = new Error('EXDEV') as NodeJS.ErrnoException;
        err.code = 'EXDEV';
        throw err;
      }
      await fs.link(src, dst);
    };
    const [rA, rB] = await Promise.all([
      atomicCommitStagedFile(partA, raceDir, 'shared.bin', 'rename', sha256(bufA), bufA.length, {
        linkFile: exdevFromParts,
      }),
      atomicCommitStagedFile(partB, raceDir, 'shared.bin', 'rename', sha256(bufB), bufB.length, {
        linkFile: exdevFromParts,
      }),
    ]);
    expect([rA.finalName, rB.finalName].sort()).toEqual(['shared (1).bin', 'shared.bin']);
    expect((await fs.readdir(raceDir)).sort()).toEqual(['shared (1).bin', 'shared.bin']);

    // 5) Destination volume rejecting hardlinks (ENOTSUP/EPERM) MUST fail explicitly and NEVER
    //    fall back to overwriting rename during concurrent same-name races under 'rename' or 'reject'.
    const noLinkDir = path.join(tmpRoot, 'no-hardlink-dest');
    await fs.mkdir(noLinkDir, { recursive: true });
    const refuseAllLinks = async () => {
      const err = new Error('ENOTSUP: operation not supported on destination volume') as NodeJS.ErrnoException;
      err.code = 'ENOTSUP';
      throw err;
    };
    // Simulate another writer winning the final name right during the cross-volume copy.
    for (const policy of ['rename', 'reject'] as const) {
      const targetPath = path.join(noLinkDir, `target-${policy}.bin`);
      await expect(
        atomicCommitStagedFile(partA, noLinkDir, `target-${policy}.bin`, policy, sha256(bufA), bufA.length, {
          linkFile: refuseAllLinks,
          onCrossVolumeWriteChunk: async () => {
            // Concurrent writer lands the file before our publish step.
            await fs.writeFile(targetPath, Buffer.from('existing-winner-bytes'));
          },
        }),
      ).rejects.toThrow('FILE_TRANSFER_UNAVAILABLE');
      // Existing winner MUST NOT be overwritten, and zero hidden temp files may remain.
      expect((await fs.readFile(targetPath)).toString('utf8')).toBe('existing-winner-bytes');
    }
    const leftovers = (await fs.readdir(noLinkDir)).filter((n) => n.startsWith('.cindy-commit-'));
    expect(leftovers).toEqual([]);
  });

  it('rejects sessions executed on another device (agentDeviceId / executionDeviceId) on both inbound and initiator paths', async () => {
    const sharedDir = path.join(tmpRoot, 'other-device-exec-same-name');
    const remoteWorkerDir = path.join(tmpRoot, 'remote-orca-worker-same-name');
    const selfExecDir = path.join(tmpRoot, 'self-device-exec-dir');
    for (const dir of [sharedDir, remoteWorkerDir, selfExecDir]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.writeFile(path.join(sharedDir, 'local.txt'), 'desktop-local-file');
    await fs.writeFile(path.join(remoteWorkerDir, 'worker.txt'), 'desktop-worker-collision');
    await fs.writeFile(path.join(selfExecDir, 'mine.txt'), 'self-device-file');

    // --- Part A: Inbound root collection + Host validation ---
    const roots = collectAuthorizedLocalTransferRoots({
      selfDeviceId: 'dev-self-1',
      sessionRows: [
        // Task whose agent executes on another computer, sharing a path name with Desktop.
        {
          workingDir: sharedDir,
          remoteHostId: null,
          agentDeviceId: 'dev-other-2',
          status: 'active',
        },
        // Local proxy row for an Orca worker executing on another computer.
        {
          workingDir: remoteWorkerDir,
          remoteHostId: null,
          agentDeviceId: null,
          executionDeviceId: 'dev-other-2',
          status: 'active',
        },
        // Task whose agentDeviceId explicitly matches THIS execution device.
        {
          workingDir: selfExecDir,
          remoteHostId: null,
          agentDeviceId: 'dev-self-1',
          status: 'active',
        },
      ],
      projectDirectories: {},
    });

    const host = createResumableFileTransferHost({
      captureOwner: () => ({
        ownerKey: 'cloud:acct-a:1',
        stagingRoot,
        receiveRoot,
        current: () => true,
      }),
      validateWorkdir: (dir, mode) =>
        validateAuthorizedTransferWorkdir(dir, mode, {
          probeDirectory: async () => ({ allowed: true }),
          listAuthorizedRoots: () => roots,
        }),
      checkFreeSpace: async () => true,
    });

    // Inbound upload & download to other-device session dirs MUST be denied.
    for (const [dir, rel] of [
      [sharedDir, 'local.txt'],
      [remoteWorkerDir, 'worker.txt'],
    ] as const) {
      await expect(
        host.handle('ctrl-owner', {
          action: 'init',
          direction: 'upload',
          fileName: 'nope.txt',
          size: 4,
          sha256: sha256(Buffer.from('nope')),
          target: { kind: 'workdir', workdir: dir },
        }),
      ).rejects.toThrow('FILE_TRANSFER_DENIED');

      await expect(
        host.handle('ctrl-owner', {
          action: 'init',
          direction: 'download',
          source: { kind: 'workdir', workdir: dir, relPath: rel },
        }),
      ).rejects.toThrow('FILE_TRANSFER_DENIED');
    }

    // Matching self-device session dir IS allowed for both upload and download.
    const selfDl = (await host.handle('ctrl-owner', {
      action: 'init',
      direction: 'download',
      source: { kind: 'workdir', workdir: selfExecDir, relPath: 'mine.txt' },
    })) as ResumableTransferSnapshot;
    expect(selfDl.fileName).toBe('mine.txt');
    await host.dispose();

    // --- Part B: MCP initiator executor bidirectional rejection ---
    const sendFile = vi.fn(async () => ({
      id: 'tx-self-send',
      peerDeviceId: 'peer-2',
      direction: 'upload' as const,
      fileName: 'mine.txt',
      size: 16,
      sha256: sha256(Buffer.from('self-device-file')),
      transferredBytes: 16,
      speedBps: 0,
      etaSeconds: 0,
      state: 'completed' as const,
      createdAt: 1,
      updatedAt: 1,
    }));
    const receiveFile = vi.fn(async () => ({
      id: 'tx-self-recv',
      peerDeviceId: 'peer-2',
      direction: 'download' as const,
      fileName: 'in.txt',
      size: 2,
      sha256: sha256(Buffer.from('in')),
      transferredBytes: 2,
      speedBps: 0,
      etaSeconds: 0,
      state: 'completed' as const,
      createdAt: 1,
      updatedAt: 1,
    }));
    const execute = createMcpFileTransferExecutor({
      isSessionSharedTaskActive: () => false,
      isAppSessionBoundaryPending: () => false,
      getSelfDeviceId: () => 'dev-self-1',
      getSessionSnapshot: async (id) => {
        if (id === 'sess-other-agent') {
          return {
            status: 'active',
            workingDir: sharedDir,
            remoteHostId: null,
            agentDeviceId: 'dev-other-2',
          };
        }
        if (id === 'sess-other-worker') {
          return {
            status: 'active',
            workingDir: remoteWorkerDir,
            remoteHostId: null,
            agentDeviceId: null,
            executionDeviceId: 'dev-other-2',
          };
        }
        if (id === 'sess-self-agent') {
          return {
            status: 'active',
            workingDir: selfExecDir,
            remoteHostId: null,
            agentDeviceId: 'dev-self-1',
          };
        }
        return null;
      },
      getTransferManager: async () => ({
        list: () => [],
        get: () => null,
        resume: () => false,
        cancel: () => false,
        sendFile,
        receiveFile,
      }),
    });

    for (const [sessionId, dir, file] of [
      ['sess-other-agent', sharedDir, 'local.txt'],
      ['sess-other-worker', remoteWorkerDir, 'worker.txt'],
    ] as const) {
      const sendRes = await execute(
        { sessionId, workingDir: dir },
        { action: 'send', deviceId: 'peer-2', localPath: file },
      );
      expect(sendRes.ok).toBe(false);
      if (!sendRes.ok) expect(sendRes.errorCode).toBe('UNSUPPORTED_CAPABILITY');

      const recvRes = await execute(
        { sessionId, workingDir: dir },
        {
          action: 'receive',
          deviceId: 'peer-2',
          remoteWorkdir: '/remote/dir',
          remoteRelPath: 'out.txt',
        },
      );
      expect(recvRes.ok).toBe(false);
      if (!recvRes.ok) expect(recvRes.errorCode).toBe('UNSUPPORTED_CAPABILITY');
    }
    expect(sendFile).not.toHaveBeenCalled();
    expect(receiveFile).not.toHaveBeenCalled();

    // Session matching selfDeviceId succeeds on both send & receive.
    const okSend = await execute(
      { sessionId: 'sess-self-agent', workingDir: selfExecDir },
      { action: 'send', deviceId: 'peer-2', localPath: 'mine.txt' },
    );
    expect(okSend.ok).toBe(true);
    const okRecv = await execute(
      { sessionId: 'sess-self-agent', workingDir: selfExecDir },
      {
        action: 'receive',
        deviceId: 'peer-2',
        remoteWorkdir: '/remote/dir',
        remoteRelPath: 'in.txt',
      },
    );
    expect(okRecv.ok).toBe(true);
  });

  // Test value (engineering-conventions §3.2)
  // - Basis: PR #15382 review — authorization loss mid-request (after entering finalize, upload resume,
  //   or idempotent chunk replay) must block final file publication / target overwrite / metadata writes
  //   and clean up any cross-volume staging temp files.
  // - Coverage gap: prior tests only flipped authorization before the request entered handle().
  // - Minimal failing input: revoking authorization during cross-volume finalize staging (before rename/link),
  //   during resume lstat, or during idempotent chunk replay read previously published files or rewrote meta.json.
  // - Tier: integration (real createResumableFileTransferHost + real filesystem + fs spies).
  it('blocks in-flight finalize publish, upload resume, idempotent chunk replay, and writeMetaAtomic rename when authorization is revoked mid-request', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-inflight-revoke-')),
    );
    const workdir = path.join(root, 'workdir');
    const stagingRoot = path.join(root, 'staging');
    const receiveRoot = path.join(root, 'receive');
    await Promise.all([
      fs.mkdir(workdir, { recursive: true }),
      fs.mkdir(stagingRoot, { recursive: true }),
      fs.mkdir(receiveRoot, { recursive: true }),
    ]);

    let clock = 1_700_000_000_000;
    let authorized = true;
    const assertAuthorized = () => {
      if (!authorized) throw new Error('FILE_TRANSFER_DENIED');
    };
    const host = createResumableFileTransferHost({
      captureOwner: () => ({
        ownerKey: 'owner-inflight',
        stagingRoot,
        receiveRoot,
        current: () => authorized,
      }),
      validateWorkdir: async (dir) => ({ ok: true, canonicalDir: dir }),
      now: () => clock,
    });

    const uploadPayload = Buffer.from('NEW-UPLOAD-PAYLOAD-BYTES', 'utf8');
    const uploadSha = sha256(uploadPayload);

    const seedUploaded = async (
      fileName: string,
      conflictPolicy: 'rename' | 'overwrite',
    ): Promise<string> => {
      authorized = true;
      const init = (await host.handle(
        'peer-1',
        {
          action: 'init',
          direction: 'upload',
          fileName,
          size: uploadPayload.length,
          sha256: uploadSha,
          target: { kind: 'workdir', workdir },
          conflictPolicy,
        },
        assertAuthorized,
      )) as { transferId: string };
      await host.handle(
        'peer-1',
        {
          action: 'chunk',
          transferId: init.transferId,
          offset: 0,
          data: uploadPayload.toString('base64'),
          chunkSha256: uploadSha,
        },
        assertAuthorized,
      );
      return init.transferId;
    };

    try {
      // 1. In-flight cross-volume overwrite finalize: revoke right before final rename.
      //    Original target file must remain intact and zero `.cindy-commit-*.tmp` files may remain.
      {
        const targetPath = path.join(workdir, 'existing.txt');
        await fs.writeFile(targetPath, 'ORIGINAL-TARGET-CONTENT', 'utf8');
        const txId = await seedUploaded('existing.txt', 'overwrite');

        const realLink = fs.link.bind(fs);
        const linkSpy = vi.spyOn(fs, 'link').mockImplementation(async (src, dst) => {
          if (String(dst).startsWith(workdir)) {
            const err = new Error('EXDEV') as NodeJS.ErrnoException;
            err.code = 'EXDEV';
            throw err;
          }
          return realLink(src, dst);
        });
        const realLstat = fs.lstat.bind(fs);
        let lstatTargetCount = 0;
        const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
          const res = await realLstat(...args);
          if (String(args[0]) === targetPath) {
            lstatTargetCount += 1;
            // 1st lstat is initial overwrite check; 2nd lstat is `beforeRename` right after cross-volume copy+sync.
            if (lstatTargetCount === 2) {
              authorized = false;
            }
          }
          return res;
        });
        try {
          await expect(
            host.handle('peer-1', { action: 'finalize', transferId: txId }, assertAuthorized),
          ).rejects.toThrow(/FILE_TRANSFER_DENIED/);
        } finally {
          linkSpy.mockRestore();
          lstatSpy.mockRestore();
        }
        expect(lstatTargetCount).toBe(2);
        expect(await fs.readFile(targetPath, 'utf8')).toBe('ORIGINAL-TARGET-CONTENT');
        const leftoverTmp = (await fs.readdir(workdir)).filter((name) =>
          name.startsWith('.cindy-commit-'),
        );
        expect(leftoverTmp).toEqual([]);
      }

      // 2. In-flight cross-volume rename finalize: revoke right after staging temp sync, before final link.
      //    Final file must not be created and staging temp file must be removed.
      {
        const txId = await seedUploaded('brand-new.txt', 'rename');
        let commitSyncHits = 0;
        const realLink = fs.link.bind(fs);
        const linkSpy = vi.spyOn(fs, 'link').mockImplementation(async (src, dst) => {
          if (String(src).endsWith('.part') && String(dst).startsWith(workdir)) {
            const err = new Error('EXDEV') as NodeJS.ErrnoException;
            err.code = 'EXDEV';
            throw err;
          }
          return realLink(src, dst);
        });
        const realOpen = fs.open.bind(fs);
        const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
          const handle = await realOpen(...args);
          if (String(args[0]).includes('.cindy-commit-')) {
            const realSync = handle.sync.bind(handle);
            handle.sync = async () => {
              await realSync();
              commitSyncHits += 1;
              authorized = false;
            };
          }
          return handle;
        });
        try {
          await expect(
            host.handle('peer-1', { action: 'finalize', transferId: txId }, assertAuthorized),
          ).rejects.toThrow(/FILE_TRANSFER_DENIED/);
        } finally {
          linkSpy.mockRestore();
          openSpy.mockRestore();
        }
        expect(commitSyncHits).toBe(1);
        const entries = await fs.readdir(workdir);
        expect(entries).not.toContain('brand-new.txt');
        expect(entries.filter((name) => name.startsWith('.cindy-commit-'))).toEqual([]);
      }

      // 3. In-flight upload resume: revoke during async lstat(partPath) before writeMetaAtomic.
      {
        const txId = await seedUploaded('resume-check.txt', 'rename');
        const metaPath = path.join(stagingRoot, `${txId}.meta.json`);
        const partPath = path.join(stagingRoot, `${txId}.part`);
        const metaBefore = await fs.readFile(metaPath, 'utf8');
        clock += 5_000;

        let partLstatHits = 0;
        const realLstat = fs.lstat.bind(fs);
        const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
          const res = await realLstat(...args);
          if (String(args[0]) === partPath) {
            partLstatHits += 1;
            authorized = false;
          }
          return res;
        });
        try {
          await expect(
            host.handle('peer-1', { action: 'resume', transferId: txId }, assertAuthorized),
          ).rejects.toThrow(/FILE_TRANSFER_DENIED/);
        } finally {
          lstatSpy.mockRestore();
        }
        expect(partLstatHits).toBe(1);
        expect(await fs.readFile(metaPath, 'utf8')).toBe(metaBefore);
      }

      // 4. In-flight idempotent chunk replay: revoke during async handle.read before writeMetaAtomic.
      {
        const txId = await seedUploaded('replay-check.txt', 'rename');
        const metaPath = path.join(stagingRoot, `${txId}.meta.json`);
        const partPath = path.join(stagingRoot, `${txId}.part`);
        const metaBefore = await fs.readFile(metaPath, 'utf8');
        clock += 5_000;

        let partReadHits = 0;
        const realOpen = fs.open.bind(fs);
        const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
          const handle = await realOpen(...args);
          if (String(args[0]) === partPath) {
            const realRead = handle.read.bind(handle);
            handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
              const res = await realRead(...readArgs);
              partReadHits += 1;
              authorized = false;
              return res;
            }) as typeof handle.read;
          }
          return handle;
        });
        try {
          await expect(
            host.handle(
              'peer-1',
              {
                action: 'chunk',
                transferId: txId,
                offset: 0,
                data: uploadPayload.toString('base64'),
                chunkSha256: uploadSha,
              },
              assertAuthorized,
            ),
          ).rejects.toThrow(/FILE_TRANSFER_DENIED/);
        } finally {
          openSpy.mockRestore();
        }
        expect(partReadHits).toBeGreaterThanOrEqual(1);
        expect(await fs.readFile(metaPath, 'utf8')).toBe(metaBefore);
      }

      // 5. In-flight writeMetaAtomic: temp file finishes writing, then authorization is revoked right before fs.rename.
      //    Original `.meta.json` must remain untouched and the temp file must be removed.
      {
        const txId = await seedUploaded('meta-atomic-check.txt', 'rename');
        const metaPath = path.join(stagingRoot, `${txId}.meta.json`);
        const metaBefore = await fs.readFile(metaPath, 'utf8');
        clock += 5_000;

        let metaTempWriteHits = 0;
        const realWriteFile = fs.writeFile.bind(fs);
        const writeFileSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
          const res = await realWriteFile(...args);
          const target = String(args[0]);
          if (target.startsWith(`${metaPath}.`) && target.endsWith('.tmp')) {
            metaTempWriteHits += 1;
            authorized = false;
          }
          return res;
        });
        try {
          await expect(
            host.handle('peer-1', { action: 'resume', transferId: txId }, assertAuthorized),
          ).rejects.toThrow(/FILE_TRANSFER_DENIED/);
        } finally {
          writeFileSpy.mockRestore();
        }
        expect(metaTempWriteHits).toBe(1);
        expect(await fs.readFile(metaPath, 'utf8')).toBe(metaBefore);
        const leftoverMetaTmp = (await fs.readdir(stagingRoot)).filter((name) =>
          name.endsWith('.tmp'),
        );
        expect(leftoverMetaTmp).toEqual([]);
      }

      // 6. Ordinary upload chunk revoked right after temp meta write, before final fs.rename:
      //    `.meta.json` stays untouched, `.part` is truncated back to pre-chunk length (0),
      //    and restoring auth + `resume` returns offset 0 (not the rejected 19 bytes).
      //    Then a legitimately committed chunk with a dropped ACK still replays idempotently.
      {
        authorized = true;
        const chunkBytes = Buffer.from('19-byte-chunk-data!', 'utf8');
        expect(chunkBytes.length).toBe(19);
        const chunkSha = sha256(chunkBytes);
        const init = (await host.handle(
          'peer-1',
          {
            action: 'init',
            direction: 'upload',
            fileName: 'chunk-rollback.txt',
            size: chunkBytes.length,
            sha256: chunkSha,
            target: { kind: 'workdir', workdir },
            conflictPolicy: 'rename',
          },
          assertAuthorized,
        )) as { transferId: string };
        const txId = init.transferId;
        const metaPath = path.join(stagingRoot, `${txId}.meta.json`);
        const partPath = path.join(stagingRoot, `${txId}.part`);
        const metaBefore = await fs.readFile(metaPath, 'utf8');
        expect((await fs.stat(partPath)).size).toBe(0);

        let chunkMetaTmpHits = 0;
        const realWriteFile = fs.writeFile.bind(fs);
        const writeFileSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
          const res = await realWriteFile(...args);
          const target = String(args[0]);
          if (target.startsWith(`${metaPath}.`) && target.endsWith('.tmp')) {
            chunkMetaTmpHits += 1;
            authorized = false;
          }
          return res;
        });
        try {
          await expect(
            host.handle(
              'peer-1',
              {
                action: 'chunk',
                transferId: txId,
                offset: 0,
                data: chunkBytes.toString('base64'),
                chunkSha256: chunkSha,
              },
              assertAuthorized,
            ),
          ).rejects.toThrow(/FILE_TRANSFER_DENIED/);
        } finally {
          writeFileSpy.mockRestore();
        }
        expect(chunkMetaTmpHits).toBe(1);
        expect(await fs.readFile(metaPath, 'utf8')).toBe(metaBefore);
        expect((await fs.stat(partPath)).size).toBe(0);
        expect((await fs.readdir(stagingRoot)).filter((n) => n.endsWith('.tmp'))).toEqual([]);

        // Restore authorization: resume must report offset 0 (rejected bytes were rolled back).
        authorized = true;
        const resumed = (await host.handle(
          'peer-1',
          { action: 'resume', transferId: txId },
          assertAuthorized,
        )) as { receivedBytes: number };
        expect(resumed.receivedBytes).toBe(0);

        // Legitimate commit succeeds, and replaying the same chunk (dropped ACK) remains idempotent.
        const committed = (await host.handle(
          'peer-1',
          {
            action: 'chunk',
            transferId: txId,
            offset: 0,
            data: chunkBytes.toString('base64'),
            chunkSha256: chunkSha,
          },
          assertAuthorized,
        )) as { receivedBytes: number };
        expect(committed.receivedBytes).toBe(19);
        const replayed = (await host.handle(
          'peer-1',
          {
            action: 'chunk',
            transferId: txId,
            offset: 0,
            data: chunkBytes.toString('base64'),
            chunkSha256: chunkSha,
          },
          assertAuthorized,
        )) as { receivedBytes: number };
        expect(replayed.receivedBytes).toBe(19);
      }

      // 7. Rollback `truncate` fails with EIO (same on-disk state as crashing between append and
      //    writeMetaAtomic): committed `meta.receivedBytes` (0) remains the ceiling across status,
      //    finalize, idempotent init, resume, and chunk replay, trimming the uncommitted 19-byte tail.
      {
        authorized = true;
        const chunkBytes = Buffer.from('19-byte-eio-tail!!!', 'utf8');
        expect(chunkBytes.length).toBe(19);
        const chunkSha = sha256(chunkBytes);
        const init = (await host.handle(
          'peer-1',
          {
            action: 'init',
            direction: 'upload',
            fileName: 'eio-rollback.txt',
            size: chunkBytes.length,
            sha256: chunkSha,
            target: { kind: 'workdir', workdir },
            conflictPolicy: 'rename',
          },
          assertAuthorized,
        )) as { transferId: string };
        const txId = init.transferId;
        const metaPath = path.join(stagingRoot, `${txId}.meta.json`);
        const partPath = path.join(stagingRoot, `${txId}.part`);

        let metaTmpHits = 0;
        let truncateEioHits = 0;
        const realWriteFile = fs.writeFile.bind(fs);
        const writeFileSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
          const res = await realWriteFile(...args);
          const target = String(args[0]);
          if (target.startsWith(`${metaPath}.`) && target.endsWith('.tmp')) {
            metaTmpHits += 1;
            authorized = false;
          }
          return res;
        });
        const realOpen = fs.open.bind(fs);
        const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
          const handle = await realOpen(...args);
          if (String(args[0]) === partPath) {
            handle.truncate = async () => {
              truncateEioHits += 1;
              const err = new Error('EIO: rollback truncate failed') as NodeJS.ErrnoException;
              err.code = 'EIO';
              throw err;
            };
          }
          return handle;
        });
        try {
          await expect(
            host.handle(
              'peer-1',
              {
                action: 'chunk',
                transferId: txId,
                offset: 0,
                data: chunkBytes.toString('base64'),
                chunkSha256: chunkSha,
              },
              assertAuthorized,
            ),
          ).rejects.toThrow(/FILE_TRANSFER_DENIED/);
        } finally {
          writeFileSpy.mockRestore();
          openSpy.mockRestore();
        }
        expect(metaTmpHits).toBe(1);
        expect(truncateEioHits).toBe(1);
        // Uncommitted tail bytes remain in `.part` (19 bytes) while `.meta.json` still records 0.
        expect((await fs.stat(partPath)).size).toBe(19);
        expect(JSON.parse(await fs.readFile(metaPath, 'utf8')).receivedBytes).toBe(0);

        // Restore authorization:
        authorized = true;
        // (a) status never reports uncommitted tail bytes
        const statusRes = (await host.handle(
          'peer-1',
          { action: 'status', transferId: txId },
          assertAuthorized,
        )) as { receivedBytes: number };
        expect(statusRes.receivedBytes).toBe(0);

        // (b) finalize rejects uncommitted tail and trims `.part` back to 0 without publishing
        await expect(
          host.handle('peer-1', { action: 'finalize', transferId: txId }, assertAuthorized),
        ).rejects.toThrow(/FILE_TRANSFER_INTEGRITY/);
        expect((await fs.stat(partPath)).size).toBe(0);
        expect(await fs.readdir(workdir)).not.toContain('eio-rollback.txt');

        // (c) Simulate leftover uncommitted tail again (crash recovery) -> idempotent init trims to 0
        await fs.writeFile(partPath, chunkBytes);
        expect((await fs.stat(partPath)).size).toBe(19);
        const initResumed = (await host.handle(
          'peer-1',
          {
            action: 'init',
            direction: 'upload',
            transferId: txId,
            fileName: 'eio-rollback.txt',
            size: chunkBytes.length,
            sha256: chunkSha,
            target: { kind: 'workdir', workdir },
            conflictPolicy: 'rename',
          },
          assertAuthorized,
        )) as { receivedBytes: number };
        expect(initResumed.receivedBytes).toBe(0);
        expect((await fs.stat(partPath)).size).toBe(0);

        // (d) Simulate leftover uncommitted tail again -> resume trims to 0
        await fs.writeFile(partPath, chunkBytes);
        const resumed = (await host.handle(
          'peer-1',
          { action: 'resume', transferId: txId },
          assertAuthorized,
        )) as { receivedBytes: number };
        expect(resumed.receivedBytes).toBe(0);
        expect((await fs.stat(partPath)).size).toBe(0);

        // (e) Simulate leftover uncommitted tail again -> chunk trims tail, commits cleanly, and then replays idempotently
        await fs.writeFile(partPath, chunkBytes);
        const committed = (await host.handle(
          'peer-1',
          {
            action: 'chunk',
            transferId: txId,
            offset: 0,
            data: chunkBytes.toString('base64'),
            chunkSha256: chunkSha,
          },
          assertAuthorized,
        )) as { receivedBytes: number };
        expect(committed.receivedBytes).toBe(19);
        const replayed = (await host.handle(
          'peer-1',
          {
            action: 'chunk',
            transferId: txId,
            offset: 0,
            data: chunkBytes.toString('base64'),
            chunkSha256: chunkSha,
          },
          assertAuthorized,
        )) as { receivedBytes: number };
        expect(replayed.receivedBytes).toBe(19);
      }

      // 8. Revoking authorization while `reconcileCommittedPartSize` is opening `.part` inside
      //    `resume` must reject before `handle.truncate`, leaving both `.part` length and `.meta.json` untouched.
      {
        authorized = true;
        const tailBytes = Buffer.from('uncommitted-19-byte', 'utf8');
        const tailSha = sha256(tailBytes);
        const init = (await host.handle(
          'peer-1',
          {
            action: 'init',
            direction: 'upload',
            fileName: 'trim-auth-check.txt',
            size: tailBytes.length,
            sha256: tailSha,
            target: { kind: 'workdir', workdir },
            conflictPolicy: 'rename',
          },
          assertAuthorized,
        )) as { transferId: string };
        const txId = init.transferId;
        const metaPath = path.join(stagingRoot, `${txId}.meta.json`);
        const partPath = path.join(stagingRoot, `${txId}.part`);
        await fs.writeFile(partPath, tailBytes);
        const metaBefore = await fs.readFile(metaPath, 'utf8');
        expect((await fs.stat(partPath)).size).toBe(19);

        let openHits = 0;
        const realOpen = fs.open.bind(fs);
        const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
          const handle = await realOpen(...args);
          if (String(args[0]) === partPath) {
            openHits += 1;
            authorized = false;
          }
          return handle;
        });
        try {
          await expect(
            host.handle('peer-1', { action: 'resume', transferId: txId }, assertAuthorized),
          ).rejects.toThrow(/FILE_TRANSFER_DENIED/);
        } finally {
          openSpy.mockRestore();
        }
        expect(openHits).toBe(1);
        expect((await fs.stat(partPath)).size).toBe(19);
        expect(await fs.readFile(metaPath, 'utf8')).toBe(metaBefore);
      }
    } finally {
      await host.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // Test value (engineering-conventions §3.2)
  // - Basis: PR #15382 review — cancelling a Desktop download during `verifying` (SHA-256) or
  //   cross-volume `commitDownload` staging must not publish the final file or overwrite an existing
  //   target, must remove temporary/partial files, and must keep the transfer record in `cancelled`.
  // - Coverage gap: prior download cancel tests only cancelled during chunk transfer, not during
  //   `commitDownload` after the final chunk arrived.
  // - Minimal failing input: calling `manager.cancel(id)` while `commitDownload` is hashing or
  //   staging a cross-volume overwrite previously still renamed the file and marked the transfer completed.
  // - Tier: integration (real transfer manager + real host + canonicalized temp dirs + fs spies).
  it('blocks Desktop download publish when cancelled during verifying or cross-volume commit staging', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-cancel-verifying-')),
    );
    const remoteWorkdir = path.join(root, 'remote-workdir');
    const remoteStaging = path.join(root, 'remote-staging');
    const remoteReceive = path.join(root, 'remote-receive');
    const localStaging = path.join(root, 'local-staging');
    const localReceive = path.join(root, 'local-receive');
    await Promise.all([
      fs.mkdir(remoteWorkdir, { recursive: true }),
      fs.mkdir(remoteStaging, { recursive: true }),
      fs.mkdir(remoteReceive, { recursive: true }),
      fs.mkdir(localStaging, { recursive: true }),
      fs.mkdir(localReceive, { recursive: true }),
    ]);

    const fileBytes = Buffer.from('DOWNLOAD-VERIFY-CANCEL-PAYLOAD'.repeat(128), 'utf8');
    await fs.writeFile(path.join(remoteWorkdir, 'report.bin'), fileBytes);

    const remoteHost = createResumableFileTransferHost({
      captureOwner: () => ({
        ownerKey: 'owner-verify-cancel',
        stagingRoot: remoteStaging,
        receiveRoot: remoteReceive,
        current: () => true,
      }),
      validateWorkdir: async (dir) => ({ ok: true, canonicalDir: dir }),
    });
    const manager = createResumableFileTransferManager({
      captureOwner: () => ({
        ownerKey: 'owner-verify-cancel',
        stagingRoot: localStaging,
        receiveRoot: localReceive,
        current: () => true,
      }),
      invokePeer: (_peer, req) => remoteHost.handle('desktop-peer', req),
    });

    try {
      // 1. Cancel during `verifying` (computeFileSha256 on dl-*.part): file not created, part removed, state stays cancelled.
      {
        let enteredVerify!: () => void;
        const verifyReached = new Promise<void>((r) => {
          enteredVerify = r;
        });
        let releaseVerify!: () => void;
        const verifyGate = new Promise<void>((r) => {
          releaseVerify = r;
        });
        let verifyOpenHits = 0;
        const realOpen = fs.open.bind(fs);
        const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
          const handle = await realOpen(...args);
          const target = String(args[0]);
          const flags = args[1];
          // `writeChunk` opens with O_RDWR; `computeFileSha256` opens with O_RDONLY (O_RDONLY === 0).
          const isReadOnlyOpen =
            typeof flags === 'number' && (flags & fsConstants.O_RDWR) === 0;
          if (target.startsWith(localStaging) && target.endsWith('.part') && isReadOnlyOpen) {
            verifyOpenHits += 1;
            enteredVerify();
            await verifyGate;
          }
          return handle;
        });
        try {
          const dlPromise = manager.receiveFile({
            peerDeviceId: 'peer-1',
            source: { kind: 'workdir', workdir: remoteWorkdir, relPath: 'report.bin' },
            localDestDir: localReceive,
            conflictPolicy: 'rename',
          });
          await verifyReached;
          const active = manager.list()[0];
          expect(active?.state).toBe('verifying');
          expect(manager.cancel(active!.id)).toBe(true);
          releaseVerify();
          await expect(dlPromise).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
          expect(verifyOpenHits).toBe(1);
          expect(manager.list().find((r) => r.id === active!.id)?.state).toBe('cancelled');
          expect(await fs.readdir(localReceive)).toEqual([]);
          expect((await fs.readdir(localStaging)).filter((n) => n.endsWith('.part'))).toEqual([]);
        } finally {
          openSpy.mockRestore();
        }
      }

      // 2. Cancel during cross-volume overwrite staging inside atomicCommitStagedFile (after sync, before rename):
      //    existing target stays untouched, `.cindy-commit-*.tmp` and `.part` are removed, state stays cancelled.
      {
        const existingTarget = path.join(localReceive, 'report.bin');
        await fs.writeFile(existingTarget, 'KEEP-LOCAL-ORIGINAL', 'utf8');

        let enteredStageSync!: () => void;
        const stageSyncReached = new Promise<void>((r) => {
          enteredStageSync = r;
        });
        let releaseStageSync!: () => void;
        const stageSyncGate = new Promise<void>((r) => {
          releaseStageSync = r;
        });
        let stageSyncHits = 0;

        const realLink = fs.link.bind(fs);
        const linkSpy = vi.spyOn(fs, 'link').mockImplementation(async (src, dst) => {
          if (String(src).startsWith(localStaging) && String(dst).startsWith(localReceive)) {
            const err = new Error('EXDEV') as NodeJS.ErrnoException;
            err.code = 'EXDEV';
            throw err;
          }
          return realLink(src, dst);
        });
        const realOpen = fs.open.bind(fs);
        const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
          const handle = await realOpen(...args);
          if (String(args[0]).startsWith(localReceive) && String(args[0]).includes('.cindy-commit-')) {
            const realSync = handle.sync.bind(handle);
            handle.sync = async () => {
              await realSync();
              stageSyncHits += 1;
              enteredStageSync();
              await stageSyncGate;
            };
          }
          return handle;
        });
        try {
          const dlPromise = manager.receiveFile({
            peerDeviceId: 'peer-1',
            source: { kind: 'workdir', workdir: remoteWorkdir, relPath: 'report.bin' },
            localDestDir: localReceive,
            conflictPolicy: 'overwrite',
          });
          await stageSyncReached;
          const active = manager.list().find((r) => r.state === 'verifying');
          expect(active).toBeTruthy();
          expect(manager.cancel(active!.id)).toBe(true);
          releaseStageSync();
          await expect(dlPromise).rejects.toThrow(/FILE_TRANSFER_CANCELLED/);
          expect(stageSyncHits).toBe(1);
          expect(manager.list().find((r) => r.id === active!.id)?.state).toBe('cancelled');
          expect(await fs.readFile(existingTarget, 'utf8')).toBe('KEEP-LOCAL-ORIGINAL');
          expect(
            (await fs.readdir(localReceive)).filter((n) => n.startsWith('.cindy-commit-')),
          ).toEqual([]);
          expect((await fs.readdir(localStaging)).filter((n) => n.endsWith('.part'))).toEqual([]);
        } finally {
          linkSpy.mockRestore();
          openSpy.mockRestore();
        }
      }

      // 3. Hung remote `finalize` AFTER local overwrite publish has already replaced the target file:
      //    cancel() must return false, state must never jump to `cancelled`, and the saved file stays intact.
      {
        const existingTarget = path.join(localReceive, 'report.bin');
        await fs.writeFile(existingTarget, 'OLD-BEFORE-OVERWRITE', 'utf8');

        let enteredFinalize!: () => void;
        const finalizeReached = new Promise<void>((r) => {
          enteredFinalize = r;
        });
        let releaseFinalize!: () => void;
        const finalizeGate = new Promise<void>((r) => {
          releaseFinalize = r;
        });
        let finalizeHits = 0;

        const gatedManager = createResumableFileTransferManager({
          captureOwner: () => ({
            ownerKey: 'owner-verify-cancel',
            stagingRoot: localStaging,
            receiveRoot: localReceive,
            current: () => true,
          }),
          invokePeer: async (_peer, req) => {
            if (req.action === 'finalize') {
              finalizeHits += 1;
              enteredFinalize();
              await finalizeGate;
            }
            return remoteHost.handle('desktop-peer', req);
          },
        });
        const observedStates: string[] = [];
        const unsubscribe = gatedManager.subscribe((records) => {
          if (records[0]) observedStates.push(records[0].state);
        });
        try {
          const dlPromise = gatedManager.receiveFile({
            peerDeviceId: 'peer-1',
            source: { kind: 'workdir', workdir: remoteWorkdir, relPath: 'report.bin' },
            localDestDir: localReceive,
            conflictPolicy: 'overwrite',
          });
          await finalizeReached;
          expect(finalizeHits).toBe(1);
          // Local file has already been atomically overwritten on disk.
          expect(await fs.readFile(existingTarget)).toEqual(fileBytes);
          const active = gatedManager.list()[0];
          expect(active).toBeTruthy();
          expect(gatedManager.cancel(active!.id)).toBe(false);
          expect(observedStates).not.toContain('cancelled');

          releaseFinalize();
          const done = await dlPromise;
          expect(done.state).toBe('completed');
          expect(observedStates).not.toContain('cancelled');
          expect(await fs.readFile(existingTarget)).toEqual(fileBytes);
        } finally {
          unsubscribe();
        }
      }

      // 4. Publish failure rolls back commitLocked so the failed transfer can still be cancelled/cleared
      //    and the original target remains untouched.
      {
        const existingTarget = path.join(localReceive, 'report.bin');
        await fs.writeFile(existingTarget, 'ORIGINAL-ON-RENAME-FAIL', 'utf8');

        let renameFailHits = 0;
        const realRename = fs.rename.bind(fs);
        const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (src, dst) => {
          if (String(dst) === existingTarget) {
            renameFailHits += 1;
            const err = new Error('EACCES') as NodeJS.ErrnoException;
            err.code = 'EACCES';
            throw err;
          }
          return realRename(src, dst);
        });
        try {
          const dlPromise = manager.receiveFile({
            peerDeviceId: 'peer-1',
            source: { kind: 'workdir', workdir: remoteWorkdir, relPath: 'report.bin' },
            localDestDir: localReceive,
            conflictPolicy: 'overwrite',
          });
          await expect(dlPromise).rejects.toThrow(/EACCES/);
          expect(renameFailHits).toBe(1);
          const failed = manager.list().find((r) => r.state === 'failed');
          expect(failed).toBeTruthy();
          expect(manager.cancel(failed!.id)).toBe(true);
          expect(manager.list().find((r) => r.id === failed!.id)?.state).toBe('cancelled');
          expect(await fs.readFile(existingTarget, 'utf8')).toBe('ORIGINAL-ON-RENAME-FAIL');
        } finally {
          renameSpy.mockRestore();
        }
      }
    } finally {
      await remoteHost.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
