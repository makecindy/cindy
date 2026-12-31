import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { apiFetchRaw } from '@/api/client';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { installMobileAgentNetMedia } from '@/device-link/agentNetMediaRegistry';
import { clearMobileAgentNetMediaRoutes } from '@/device-link/agentNetMediaRouteStore';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { i18n } from '@/i18n';
import { pendingUploadStage } from '@/session/attachments';
import { uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';
import {
  createMobileLocalAttachmentUploadController,
  type MobileLocalAttachmentUploadCandidate,
  type MobileLocalAttachmentUploadDeps,
  type PendingLocalAttachmentUpload,
} from '@/session/mobileLocalAttachmentUpload';
import type { RemoteSerializedAttachment } from '@/session/types';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

const VIDEO_BYTES = 128 * 1024 * 1024;

function video(name = 'synthetic-clip.mp4'): MobileLocalAttachmentUploadCandidate {
  return { kind: 'file', uri: `file:///synthetic/${name}`, name, mimeType: 'video/mp4', size: VIDEO_BYTES };
}

function attachmentFor(name: string): RemoteSerializedAttachment {
  return {
    id: `mobile-upload:key/${name}`,
    name,
    path: `cindy-oss-attach://key/${name}`,
    ext: '.mp4',
    size: VIDEO_BYTES,
    category: 'file',
    mimeType: 'video/mp4',
  };
}

interface UploadCall {
  name: string;
  report: (loaded: number, total: number) => void;
  finish: () => void;
  fail: (error?: Error) => void;
}

function harness() {
  const snapshots: PendingLocalAttachmentUpload[][] = [];
  const calls: UploadCall[] = [];
  const waiters: Array<(call: UploadCall) => void> = [];
  const failures: unknown[] = [];
  const deps: MobileLocalAttachmentUploadDeps = {
    preprocess: (input) => Promise.resolve({ uri: input.uri, name: input.name, mimeType: input.mimeType, size: input.size }),
    statSize: () => Promise.resolve(VIDEO_BYTES),
    assertSize: () => {},
    upload: (candidate, _uri, opts) => new Promise((resolve, reject) => {
      const call: UploadCall = {
        name: candidate.name,
        report: (loaded, total) => opts.onProgress?.(loaded, total),
        finish: () => resolve(attachmentFor(candidate.name)),
        fail: (error = new Error('synthetic upload failure')) => reject(error),
      };
      calls.push(call);
      waiters.shift()?.(call);
    }),
    discard: () => {},
    onPendingChange: (pending) => { snapshots.push(pending.map((item) => ({ ...item }))); },
    onUploaded: () => {},
    onFailed: (error) => { failures.push(error); },
  };
  const controller = createMobileLocalAttachmentUploadController(deps);
  const nextUpload = () => new Promise<UploadCall>((resolve) => { waiters.push(resolve); });
  const latest = () => snapshots[snapshots.length - 1] ?? [];
  return { controller, snapshots, calls, failures, nextUpload, latest };
}

describe('pending attachment upload progress', () => {
  it('stays indeterminate until the upload reports real byte counts', async () => {
    const { controller, nextUpload, latest } = harness();
    const started = nextUpload();
    controller.enqueue([video()], { token: 'token' });
    expect(latest()).toHaveLength(1);
    expect(latest()[0]!.progress).toBeUndefined();
    const call = await started;
    expect(latest()[0]!.progress).toBeUndefined();

    call.report(0, 0);
    call.report(Number.NaN, VIDEO_BYTES);
    call.report(1024, Number.POSITIVE_INFINITY);
    call.report(-1, VIDEO_BYTES);
    expect(latest()[0]!.progress).toBeUndefined();

    call.report(VIDEO_BYTES / 4, VIDEO_BYTES);
    expect(latest()[0]!.progress).toEqual({ loaded: VIDEO_BYTES / 4, total: VIDEO_BYTES });

    call.report(VIDEO_BYTES * 2, VIDEO_BYTES);
    expect(latest()[0]!.progress).toEqual({ loaded: VIDEO_BYTES, total: VIDEO_BYTES });

    call.finish();
    await controller.waitForIdle();
    expect(latest()).toEqual([]);
  });

  it('publishes once per whole percent and falls back to indeterminate on an unusable report', async () => {
    const { controller, nextUpload, latest, snapshots } = harness();
    const started = nextUpload();
    controller.enqueue([video()], { token: 'token' });
    const call = await started;
    const onePercent = VIDEO_BYTES / 100;

    call.report(onePercent * 10, VIDEO_BYTES);
    const afterFirst = snapshots.length;
    call.report(onePercent * 10 + 1, VIDEO_BYTES);
    call.report(onePercent * 10.9, VIDEO_BYTES);
    expect(snapshots).toHaveLength(afterFirst);

    call.report(onePercent * 11, VIDEO_BYTES);
    expect(snapshots).toHaveLength(afterFirst + 1);
    expect(latest()[0]!.progress).toEqual({ loaded: onePercent * 11, total: VIDEO_BYTES });

    call.report(onePercent * 2, VIDEO_BYTES);
    expect(latest()[0]!.progress).toEqual({ loaded: onePercent * 2, total: VIDEO_BYTES });

    call.report(0, 0);
    expect(latest()[0]!.progress).toBeUndefined();

    call.finish();
    await controller.waitForIdle();
  });

  it('drops progress for a cancelled upload and starts a re-added file from scratch', async () => {
    const { controller, nextUpload, latest, snapshots } = harness();
    const firstStarted = nextUpload();
    controller.enqueue([video()], { token: 'token' });
    const first = await firstStarted;
    first.report(VIDEO_BYTES / 2, VIDEO_BYTES);
    const cancelledId = latest()[0]!.localId;

    controller.remove(cancelledId);
    expect(latest()).toEqual([]);
    const afterCancel = snapshots.length;
    first.report(VIDEO_BYTES * 0.75, VIDEO_BYTES);
    expect(snapshots).toHaveLength(afterCancel);

    const secondStarted = nextUpload();
    controller.enqueue([video()], { token: 'token' });
    expect(latest()).toHaveLength(1);
    expect(latest()[0]!.localId).not.toBe(cancelledId);
    expect(latest()[0]!.progress).toBeUndefined();
    const second = await secondStarted;
    first.report(VIDEO_BYTES * 0.9, VIDEO_BYTES);
    expect(latest()[0]!.progress).toBeUndefined();

    second.report(VIDEO_BYTES / 10, VIDEO_BYTES);
    expect(latest()[0]!.progress).toEqual({ loaded: VIDEO_BYTES / 10, total: VIDEO_BYTES });
    second.finish();
    await controller.waitForIdle();
  });

  it('clears progress on failure and ignores the failed attempt after a retry', async () => {
    const { controller, nextUpload, latest, failures } = harness();
    const firstStarted = nextUpload();
    controller.enqueue([video()], { token: 'token' });
    const first = await firstStarted;
    first.report(VIDEO_BYTES * 0.6, VIDEO_BYTES);
    expect(latest()[0]!.progress).toBeDefined();

    first.fail();
    expect(await controller.waitForIdle()).toEqual({ failedCount: 1 });
    expect(failures).toHaveLength(1);
    expect(latest()[0]!.failed).toBe(true);
    expect(latest()[0]!.progress).toBeUndefined();
    first.report(VIDEO_BYTES * 0.7, VIDEO_BYTES);
    expect(latest()[0]!.progress).toBeUndefined();

    const retryStarted = nextUpload();
    controller.retry(latest()[0]!.localId, { token: 'token' });
    expect(latest()[0]!.failed).toBeUndefined();
    expect(latest()[0]!.progress).toBeUndefined();
    const second = await retryStarted;
    first.report(VIDEO_BYTES * 0.8, VIDEO_BYTES);
    expect(latest()[0]!.progress).toBeUndefined();

    second.report(VIDEO_BYTES * 0.05, VIDEO_BYTES);
    expect(latest()[0]!.progress).toEqual({ loaded: VIDEO_BYTES * 0.05, total: VIDEO_BYTES });
    second.finish();
    expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(latest()).toEqual([]);
  });

  it('keeps each upload on its own numbers and stops publishing once the composer is torn down', async () => {
    const { controller, nextUpload, latest, snapshots } = harness();
    const firstStarted = nextUpload();
    controller.enqueue([video('first.mp4')], { token: 'token' });
    const first = await firstStarted;
    const secondStarted = nextUpload();
    controller.enqueue([video('second.mp4')], { token: 'token' });
    const second = await secondStarted;

    first.report(VIDEO_BYTES * 0.3, VIDEO_BYTES);
    expect(latest().map((item) => [item.name, item.progress?.loaded])).toEqual([
      ['first.mp4', VIDEO_BYTES * 0.3],
      ['second.mp4', undefined],
    ]);
    second.report(VIDEO_BYTES * 0.8, VIDEO_BYTES);
    expect(latest().map((item) => [item.name, item.progress?.loaded])).toEqual([
      ['first.mp4', VIDEO_BYTES * 0.3],
      ['second.mp4', VIDEO_BYTES * 0.8],
    ]);

    controller.dispose();
    const afterDispose = snapshots.length;
    first.report(VIDEO_BYTES * 0.9, VIDEO_BYTES);
    second.report(VIDEO_BYTES, VIDEO_BYTES);
    expect(snapshots).toHaveLength(afterDispose);
  });

  it('does not republish the composer list for an upload claimed by a send in flight', async () => {
    const { controller, nextUpload, latest, snapshots } = harness();
    const started = nextUpload();
    controller.enqueue([video()], { token: 'token' });
    const call = await started;
    const localId = latest()[0]!.localId;

    controller.claim([localId]);
    expect(latest()).toEqual([]);
    const afterClaim = snapshots.length;
    call.report(VIDEO_BYTES * 0.4, VIDEO_BYTES);
    expect(snapshots).toHaveLength(afterClaim);

    controller.unclaim([localId]);
    expect(latest()[0]!.progress).toEqual({ loaded: VIDEO_BYTES * 0.4, total: VIDEO_BYTES });
    call.finish();
    await controller.waitForIdle();
  });
});

describe('pending attachment upload progress through the real upload pipeline', () => {
  const SIZE = 2 * 1024 * 1024;
  const file: MobileLocalAttachmentUploadCandidate = {
    kind: 'file', uri: 'file:///synthetic/pipeline.mp4', name: 'pipeline.mp4', mimeType: 'video/mp4', size: SIZE,
  };

  beforeEach(() => {
    setMobileAuthOwner('synthetic-owner');
    setActiveSelfHostedRelay(null);
    clearMobileAgentNetMediaRoutes();
  });

  function pipeline(uploadDeps: NonNullable<Parameters<typeof uploadMobileAttachmentFromFile>[2]['deps']>) {
    const snapshots: PendingLocalAttachmentUpload[][] = [];
    const controller = createMobileLocalAttachmentUploadController({
      preprocess: (input) => Promise.resolve({ uri: input.uri, name: input.name, mimeType: input.mimeType, size: input.size }),
      statSize: () => Promise.resolve(SIZE),
      assertSize: () => {},
      upload: (candidate, fileUri, opts) => uploadMobileAttachmentFromFile(candidate, fileUri, {
        ...opts, sharedTaskId: candidate.sharedTaskId, deviceId: candidate.deviceId, deps: uploadDeps,
      }),
      discard: () => {},
      onPendingChange: (pending) => { snapshots.push(pending.map((item) => ({ ...item }))); },
      onUploaded: () => {},
      onFailed: () => {},
    });
    return { controller, snapshots, latest: () => snapshots[snapshots.length - 1] ?? [] };
  }

  const readFileChunk = async (_uri: string, _position: number, length: number) => Buffer.alloc(length, 1).toString('base64');
  const snapshotFile = async (uri: string) => ({ uri, size: SIZE });

  it('turns bytes sent by the storage upload into a percentage on the pending file', async () => {
    let started!: (report: (bytes: number) => void) => void;
    const transferStarted = new Promise<(bytes: number) => void>((resolve) => { started = resolve; });
    let finish!: () => void;
    const { controller, snapshots, latest } = pipeline({
      apiFetch: (async () => ({ putUrl: 'https://storage.invalid/put', key: 'synthetic/pipeline.mp4', expiresAt: 'x' })) as unknown as typeof apiFetchRaw,
      uploadFile: (_url, _uri, _headers, opts) => new Promise((resolve) => {
        finish = () => resolve({ status: 200 });
        started(opts!.onProgress!);
      }),
      snapshotFile,
      readFileChunk,
    });
    controller.enqueue([file], { token: 'token' });
    const report = await transferStarted;
    expect(snapshots.every((list) => list.every((item) => item.progress === undefined))).toBe(true);

    report(SIZE / 4);
    expect(latest()[0]!.progress).toEqual({ loaded: SIZE / 4, total: SIZE });
    report(SIZE);
    expect(latest()[0]!.progress).toEqual({ loaded: SIZE, total: SIZE });

    finish();
    expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(latest()).toEqual([]);
  });

  it('stays indeterminate when the encrypted upload backend reports no byte counts', async () => {
    let started!: () => void;
    const transferStarted = new Promise<void>((resolve) => { started = resolve; });
    let finish!: () => void;
    const off = installMobileAgentNetMedia({
      available: (device) => device === 'synthetic-device',
      requiresEncryption: () => true,
      upload: () => new Promise((resolve) => {
        finish = () => resolve({ key: 'agent-net-v3/synthetic-fixture', sha256: 'a'.repeat(64) });
        started();
      }),
    });
    try {
      const { controller, snapshots, latest } = pipeline({ snapshotFile, readFileChunk });
      controller.enqueue([{ ...file, deviceId: 'synthetic-device' }], { token: 'token' });
      await transferStarted;
      expect(latest()).toHaveLength(1);
      finish();
      expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
      expect(snapshots.every((list) => list.every((item) => item.progress === undefined))).toBe(true);
    } finally {
      off();
    }
  });

  it('turns bytes processed on the encrypted route into a percentage on the pending file', async () => {
    let report: ((loaded: number, total: number) => void) | undefined;
    let started!: () => void;
    const transferStarted = new Promise<void>((resolve) => { started = resolve; });
    let finish!: () => void;
    const off = installMobileAgentNetMedia({
      available: (device) => device === 'synthetic-device',
      requiresEncryption: () => true,
      upload: (uploadOptions) => new Promise((resolve) => {
        report = uploadOptions.onProgress;
        finish = () => resolve({ key: 'agent-net-v3/synthetic-fixture', sha256: 'a'.repeat(64) });
        started();
      }),
    });
    try {
      const { controller, latest } = pipeline({ snapshotFile, readFileChunk });
      controller.enqueue([{ ...file, deviceId: 'synthetic-device' }], { token: 'token' });
      await transferStarted;
      expect(report).toBeTypeOf('function');
      expect(pendingUploadStage(latest()[0]!)).toEqual({ kind: 'preparing' });

      report!(SIZE / 4, SIZE);
      expect(latest()[0]!.progress).toEqual({ loaded: SIZE / 4, total: SIZE });
      expect(pendingUploadStage(latest()[0]!)).toEqual({ kind: 'uploading', percent: 25 });

      report!(SIZE, SIZE);
      expect(pendingUploadStage(latest()[0]!)).toEqual({ kind: 'processing' });

      finish();
      expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
      expect(latest()).toEqual([]);
    } finally {
      off();
    }
  });
});
