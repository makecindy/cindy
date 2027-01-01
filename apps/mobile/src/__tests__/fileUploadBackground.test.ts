import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildPeerAttachmentRef } from '@cindy/device-link';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { installMobileAgentNetMedia } from '@/device-link/agentNetMediaRegistry';
import { installPeerUpload } from '@/device-link/peerFileRegistry';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { CONTINUED_WORK_DELAY_MS, type FileDownloadBackgroundDeps } from '@/session/fileDownloadBackground';
import { installFileUploadBackground, prepareFileUploadActivity } from '@/session/fileUploadBackground';
import { uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';
import { createMobileLocalAttachmentUploadController } from '@/session/mobileLocalAttachmentUpload';
import { configureNativeBackgroundUploadRuntime } from '@/session/nativeBackgroundUpload';

const cleanup: Array<() => void> = [];

function setup(continued = true) {
  let background = false;
  const release = vi.fn();
  const hold = vi.fn(() => release);
  const work = { update: vi.fn(), end: vi.fn() };
  const lease = { granted: true, end: vi.fn() };
  const beginContinued = vi.fn<NonNullable<FileDownloadBackgroundDeps['beginContinued']>>(async () => work);
  const beginShort = vi.fn<FileDownloadBackgroundDeps['beginShort']>(async () => lease);
  const uploads = installFileUploadBackground({
    isBackground: () => background,
    hold,
    ...(continued ? { beginContinued } : {}),
    beginShort,
    describe: () => ({ title: 'Uploading', subtitle: '' }),
  });
  cleanup.push(uploads.dispose);
  return {
    hold, release, work, lease, beginShort, beginContinued, dispose: uploads.dispose,
    inactive: uploads.prepareForBackground,
    async back() {
      background = false;
      uploads.setBackground(false);
      await vi.advanceTimersByTimeAsync(0);
    },
    async leave() {
      background = true;
      uploads.setBackground(true);
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers();
});

it('holds the file transport for a direct upload with no composer mounted, then releases on completion', async () => {
  setMobileAuthOwner('alice');
  const { leave, hold, release, work } = setup();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  cleanup.push(installPeerUpload(async (_device, _uri, metadata, _signal, progress) => {
    progress?.(2, 4);
    started.resolve();
    await finish.promise;
    return buildPeerAttachmentRef({ ...metadata, ticket: '11111111-1111-4111-8111-111111111111' });
  }));
  const upload = uploadMobileAttachmentFromFile({ name: 'file.txt', size: 4 }, 'file:///file.txt', {
    token: 'unit-unused', deviceId: 'computer',
    deps: { readFileChunk: async () => 'eHh4eA==' },
  });
  await started.promise;
  await vi.advanceTimersByTimeAsync(CONTINUED_WORK_DELAY_MS);
  expect(work.update).toHaveBeenLastCalledWith('Uploading', '', 2, 4);
  expect(hold).not.toHaveBeenCalled();
  await leave();
  expect(hold).toHaveBeenCalledOnce();
  finish.resolve();
  await expect(upload).resolves.toMatchObject({ size: 4 });
  expect(release).toHaveBeenCalledOnce();
  expect(work.end).toHaveBeenCalledExactlyOnceWith(true);
});

it('combines simultaneous uploads and ignores late progress and duplicate completion after cancel', async () => {
  const { leave, beginContinued, work, hold, release } = setup();
  const abort = new AbortController();
  const first = prepareFileUploadActivity(4, abort.signal)!;
  const second = prepareFileUploadActivity(6)!;
  const progress = vi.fn();
  const report = first.track(progress);
  first.start();
  second.start();
  report(2, 4);
  second.track()(3, 6);
  expect(progress).toHaveBeenCalledWith(2, 4);
  await leave();
  expect(beginContinued).toHaveBeenCalledOnce();
  expect(hold).toHaveBeenCalledOnce();
  expect(work.update).toHaveBeenLastCalledWith('Uploading', '', 5, 10);
  abort.abort();
  first.finish(true);
  report(4, 4);
  expect(work.update).toHaveBeenLastCalledWith('Uploading', '', 3, 6);
  expect(release).not.toHaveBeenCalled();
  second.finish(true);
  expect(release).toHaveBeenCalledOnce();
  expect(work.end).toHaveBeenCalledExactlyOnceWith(false);
});

it('releases the peer connection before a fallback upload runs in the native background session', async () => {
  setMobileAuthOwner('alice');
  const { leave, hold, release } = setup(false);
  const direct = Promise.withResolvers<void>();
  const decline = Promise.withResolvers<void>();
  const native = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  cleanup.push(installPeerUpload(async () => {
    direct.resolve();
    await decline.promise;
    return null;
  }));
  configureNativeBackgroundUploadRuntime({ platform: 'ios', native: {
    async startUpload({ transferId }) {
      native.resolve();
      await finish.promise;
      return { transferId, status: 200 };
    },
  } });
  cleanup.push(() => configureNativeBackgroundUploadRuntime({ platform: 'unknown', native: null }));
  const upload = uploadMobileAttachmentFromFile({ name: 'file.txt', size: 4 }, 'file:///file.txt', {
    token: 'unit-unused', deviceId: 'computer',
    deps: {
      readFileChunk: async () => 'eHh4eA==',
      apiFetch: async <T>() => ({
        putUrl: 'https://oss.example/file', key: 'cindy/device-link/u/file.txt',
      } as T),
    },
  });
  await direct.promise;
  await leave();
  expect(hold).toHaveBeenCalledOnce();
  decline.resolve();
  await native.promise;
  expect(release).toHaveBeenCalledOnce();
  finish.resolve();
  await expect(upload).resolves.toMatchObject({ size: 4 });
  expect(release).toHaveBeenCalledOnce();
});

it('does not request system progress for quick uploads or tasks left to native storage', async () => {
  const { beginContinued, beginShort, leave } = setup();
  const quick = prepareFileUploadActivity(5)!;
  quick.start();
  quick.finish(true);
  const native = prepareFileUploadActivity(5)!;
  await vi.advanceTimersByTimeAsync(CONTINUED_WORK_DELAY_MS);
  await leave();
  native.finish(true);
  expect(beginContinued).not.toHaveBeenCalled();
  expect(beginShort).not.toHaveBeenCalled();
});

it('lets go of both short work and the connection on system expiry', async () => {
  const { beginShort, lease, leave, hold, release } = setup(false);
  const file = prepareFileUploadActivity(6)!;
  file.start();
  await leave();
  expect(hold).toHaveBeenCalledOnce();
  beginShort.mock.calls[0]![0]();
  expect(release).toHaveBeenCalledOnce();
  expect(lease.end).toHaveBeenCalledOnce();
  file.finish(false);
  expect(release).toHaveBeenCalledOnce();
});

it('discards a late grant and detached transfers when the account changes', async () => {
  const { beginShort, lease, leave, hold, dispose } = setup(false);
  const grant = Promise.withResolvers<typeof lease>();
  beginShort.mockImplementationOnce(() => grant.promise);
  const file = prepareFileUploadActivity(8)!;
  file.start();
  await leave();
  dispose();
  grant.resolve(lease);
  await vi.advanceTimersByTimeAsync(0);
  expect(lease.end).toHaveBeenCalledOnce();
  expect(hold).not.toHaveBeenCalled();
  expect(prepareFileUploadActivity(8)).toBeUndefined();
});

it('keeps a replacement upload alive when the cancelled upload has a pending grant', async () => {
  const { beginShort, lease, leave, hold, release } = setup(false);
  const lateLease = { granted: true, end: vi.fn() };
  const grant = Promise.withResolvers<typeof lateLease>();
  beginShort.mockImplementationOnce(() => grant.promise);
  const first = prepareFileUploadActivity(8)!;
  first.start();
  await leave();
  first.finish(false);
  const replacement = prepareFileUploadActivity(16)!;
  replacement.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(hold).toHaveBeenCalledOnce();
  grant.resolve(lateLease);
  await vi.advanceTimersByTimeAsync(0);
  beginShort.mock.calls[0]![0]();
  expect(lateLease.end).toHaveBeenCalledOnce();
  expect(release).not.toHaveBeenCalled();
  replacement.finish(true);
  expect(lease.end).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it('requests continued work while preparing a file and releases it if preparation fails', async () => {
  setMobileAuthOwner('alice');
  const { leave, inactive, hold, release, beginContinued, work } = setup();
  const preparing = Promise.withResolvers<void>();
  const snapshot = Promise.withResolvers<never>();
  const uploading = uploadMobileAttachmentFromFile({ name: 'large.zip', size: 1234567 }, 'file:///large.zip', {
    token: 'unit', deviceId: 'computer',
    deps: { snapshotFile: () => { preparing.resolve(); return snapshot.promise; } },
  });
  await preparing.promise;
  inactive();
  expect(beginContinued).toHaveBeenCalledOnce();
  expect(hold).not.toHaveBeenCalled();
  await leave();
  expect(hold).toHaveBeenCalledOnce();
  snapshot.reject(new Error('copy failed'));
  await expect(uploading).rejects.toThrow('copy failed');
  expect(release).toHaveBeenCalledOnce();
  expect(work.end).toHaveBeenCalledWith(false);
});

it('keeps one grant from picking a file until its upload completes and through foreground notification', async () => {
  setMobileAuthOwner('alice');
  const { leave, back, hold, release, beginContinued, work } = setup();
  const picking = Promise.withResolvers<void>();
  const picked = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  const uploaded = vi.fn();
  const failed = vi.fn();
  cleanup.push(installPeerUpload(async (_device, _uri, metadata, _signal, progress) => {
    progress?.(1, 4);
    sending.resolve();
    await sent.promise;
    return buildPeerAttachmentRef({ ...metadata, ticket: '11111111-1111-4111-8111-111111111111' });
  }));
  const queue = createMobileLocalAttachmentUploadController({
    assertSize: vi.fn(), statSize: vi.fn(), preprocess: vi.fn(), onPendingChange: vi.fn(),
    discard: vi.fn(), onUploaded: uploaded, onFailed: failed,
    upload: (file, uri, opts) => uploadMobileAttachmentFromFile(file, uri, {
      ...opts, deviceId: file.deviceId, deps: { readFileChunk: async () => 'eHh4eA==' },
    }),
  });
  queue.enqueue([{
    kind: 'file', name: 'file.txt', size: 4, uri: 'file:///file.txt', deviceId: 'computer',
    resolve: async () => { picking.resolve(); await picked.promise; return {}; },
  }], { token: 'unit' });
  await picking.promise;
  await leave();
  expect(hold).toHaveBeenCalledOnce();
  picked.resolve();
  await sending.promise;
  expect(beginContinued).toHaveBeenCalledOnce();
  expect(work.update).toHaveBeenLastCalledWith('Uploading', '', 1, 4);
  const returning = back();
  expect(release).not.toHaveBeenCalled();
  await returning;
  expect(release).toHaveBeenCalledOnce();
  sent.resolve();
  await queue.waitForIdle();
  expect(work.end).toHaveBeenCalledExactlyOnceWith(true);
  expect(uploaded).toHaveBeenCalledOnce();
  expect(failed).not.toHaveBeenCalled();
  queue.dispose();
});

it('returns a short grant that already expired before its promise settled', async () => {
  const { leave, hold, lease, beginShort } = setup(false);
  beginShort.mockImplementationOnce(async expire => { expire(); return lease; });
  const upload = prepareFileUploadActivity(4)!;
  upload.start();
  await leave();
  expect(hold).not.toHaveBeenCalled();
  expect(lease.end).toHaveBeenCalledOnce();
});

async function interruptedUpload() {
  setMobileAuthOwner('alice');
  const { leave, back, dispose, release } = setup(false);
  const abort = new AbortController();
  const restarted = vi.fn();
  const restartProgress = vi.fn(() => restarted);
  const started = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  const cleanupSnapshot = vi.fn(async () => {});
  const snapshotFile = vi.fn(async () => ({ uri: 'file:///snapshot', size: 4, cleanup: cleanupSnapshot }));
  const readFileChunk = vi.fn(async () => 'eHh4eA==');
  let open = true;
  const send = vi.fn<Parameters<typeof installPeerUpload>[0]>(async (_device, uri, metadata, _signal, progress, options) => {
    expect(uri).toBe('file:///snapshot');
    options?.onScopeCheck?.(() => open);
    progress?.(1, 4);
    started.resolve();
    await interrupted.promise;
    throw new Error('FILE_PEER_CANCELLED');
  });
  const disconnect = installPeerUpload(send);
  cleanup.push(disconnect);
  const upload = uploadMobileAttachmentFromFile({ name: 'file.txt', size: 4 }, 'file:///original', {
    token: 'unit', deviceId: 'computer', signal: abort.signal, restartProgress,
    deps: { snapshotFile, readFileChunk },
  });
  const result = upload.catch((error: Error) => error.message);
  await started.promise;
  await leave();
  disconnect();
  interrupted.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(restartProgress).not.toHaveBeenCalled();
  expect(cleanupSnapshot).not.toHaveBeenCalled();
  return { back, dispose, abort, close: () => { open = false; }, result, snapshotFile, readFileChunk, cleanupSnapshot, restartProgress, restarted };
}

it('waits for the foreground peer to reconnect and retries with the same snapshot and digest', async () => {
  const { back, result, snapshotFile, readFileChunk, cleanupSnapshot, restartProgress, restarted } = await interruptedUpload();
  await back();
  expect(restartProgress).not.toHaveBeenCalled();
  const resend = vi.fn<Parameters<typeof installPeerUpload>[0]>(async (device, uri, metadata, _signal, progress) => {
    expect([device, uri]).toEqual(['computer', 'file:///snapshot']);
    progress?.(4, 4);
    return buildPeerAttachmentRef({ ...metadata, ticket: '11111111-1111-4111-8111-111111111111' });
  });
  cleanup.push(installPeerUpload(resend));
  await expect(result).resolves.toMatchObject({ size: 4 });
  expect(resend).toHaveBeenCalledOnce();
  expect(restartProgress).toHaveBeenCalledOnce();
  expect(restarted).toHaveBeenLastCalledWith(4, 4);
  expect(snapshotFile).toHaveBeenCalledOnce();
  expect(readFileChunk).toHaveBeenCalledOnce();
  expect(cleanupSnapshot).toHaveBeenCalledOnce();
});

it.each(['cancel', 'logout', 'disconnect', 'revoke', 'dispose'] as const)('does not restart after %s during suspension', async reason => {
  const { back, dispose, abort, close, result, cleanupSnapshot } = await interruptedUpload();
  const resend = vi.fn(async () => null);
  cleanup.push(installPeerUpload(resend));
  if (reason === 'cancel') abort.abort();
  if (reason === 'logout') { setMobileAuthOwner('bob'); setMobileAuthOwner('alice'); }
  if (reason === 'disconnect') close();
  if (reason === 'revoke') {
    revokedDevicesStore.markRevoked('computer');
    revokedDevicesStore.clearRevoked('computer');
  }
  if (reason === 'dispose') dispose();
  if (reason !== 'cancel' && reason !== 'dispose') await back();
  await expect(result).resolves.toMatch(/^(AGENT_NET_OWNER_CHANGED|FILE_PEER_CANCELLED)$/);
  await back();
  expect(resend).not.toHaveBeenCalled();
  expect(cleanupSnapshot).toHaveBeenCalledOnce();
});

it('retries encrypted transport only once without passing data to legacy storage', async () => {
  setMobileAuthOwner('alice');
  const { leave, back } = setup(false);
  const started = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  const legacy = vi.fn();
  const send = vi.fn(async () => {
    started.resolve();
    await failed.promise;
    throw Object.assign(new Error('timeout'), { status: 0, code: 'AGENT_NET_REQUEST_TIMEOUT' });
  });
  cleanup.push(installMobileAgentNetMedia({ available: () => true, requiresEncryption: () => true, upload: send }));
  const result = uploadMobileAttachmentFromFile({ name: 'file.txt', size: 4 }, 'file:///a', {
    token: 'unit', deviceId: 'computer', deps: { readFileChunk: async () => 'eHh4eA==', apiFetch: legacy },
  }).catch((error: Error) => error.message);
  await started.promise;
  await leave();
  failed.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledOnce();
  await back();
  await expect(result).resolves.toEqual('timeout');
  expect(send).toHaveBeenCalledTimes(2);
  expect(legacy).not.toHaveBeenCalled();
});

it('ignores foreground failures and expired background transitions after new progress', async () => {
  const { leave, back } = setup();
  const upload = prepareFileUploadActivity(10)!;
  upload.start();
  const progress = upload.track();
  await expect(upload.waitForRecovery()).resolves.toBe(false);
  await leave();
  await back();
  progress(5, 10);
  await expect(upload.waitForRecovery()).resolves.toBe(false);
  await leave();
  await back();
  await expect(upload.waitForRecovery()).resolves.toBe(true);
  await leave();
  await back();
  await expect(upload.waitForRecovery()).resolves.toBe(false);
});
