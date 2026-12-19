import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { buildMobileImageAttachmentCandidate } from '@/session/mobileImageAttachment';
import { resolvePastedImageAsset } from '@/session/pastedImageAttachment';
import {
  MOBILE_IMAGE_PREPROCESS_MAX_BYTES,
  preprocessMobileImageForUpload,
  type MobileImagePreprocessOutput,
} from '@/session/mobileImagePreprocess';
import {
  MOBILE_LARGE_ATTACHMENT_UPLOAD_THRESHOLD_BYTES,
  createMobileLocalAttachmentUploadController,
  isCameraUnavailableOnSimulator,
  type MobileLocalAttachmentUploadCandidate,
  type MobileLocalAttachmentUploadDeps,
  type PendingLocalAttachmentUpload,
} from '@/session/mobileLocalAttachmentUpload';
import type { RemoteSerializedAttachment } from '@/session/types';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

function candidate(name: string, kind: 'image' | 'file' = 'image'): MobileLocalAttachmentUploadCandidate {
  return {
    kind,
    uri: `file:///tmp/${name}`,
    name,
    mimeType: kind === 'image' ? 'image/jpeg' : 'application/pdf',
    size: 1_000_000,
    ...(kind === 'image' ? { width: 4000, height: 3000 } : {}),
  };
}

function attachmentFor(name: string): RemoteSerializedAttachment {
  return {
    id: `mobile-upload:key/${name}`,
    name,
    path: `cindy-oss-attach://key/${name}`,
    ext: '.jpg',
    size: 500_000,
    category: 'image',
    mimeType: 'image/jpeg',
  };
}

function gatedUpload() {
  const gates = new Map<string, { resolve: () => void; reject: (err: Error) => void }>();
  const upload: MobileLocalAttachmentUploadDeps['upload'] = (c) => new Promise((resolve, reject) => {
    gates.set(c.name, {
      resolve: () => resolve(attachmentFor(c.name)),
      reject: (err) => reject(err),
    });
  });
  return {
    upload,
    release: (name: string) => { gates.get(name)?.resolve(); gates.delete(name); },
    fail: (name: string, err = new Error(`upload failed: ${name}`)) => { gates.get(name)?.reject(err); gates.delete(name); },
    inFlight: () => [...gates.keys()],
  };
}

function makeDeps(overrides: Partial<MobileLocalAttachmentUploadDeps> = {}) {
  const pendingSnapshots: PendingLocalAttachmentUpload[][] = [];
  const uploaded: Array<{
    attachment: RemoteSerializedAttachment;
    candidate: MobileLocalAttachmentUploadCandidate;
    uploadedUri: string;
  }> = [];
  const failed: unknown[] = [];
  const discarded: RemoteSerializedAttachment[] = [];
  const preprocessCalls: string[] = [];
  const deps: MobileLocalAttachmentUploadDeps = {
    preprocess: (input) => {
      preprocessCalls.push(input.name);
      return Promise.resolve({ uri: input.uri, name: input.name, mimeType: input.mimeType, size: input.size });
    },
    statSize: () => Promise.resolve(1_000_000),
    assertSize: () => {},
    upload: (c) => Promise.resolve(attachmentFor(c.name)),
    discard: (attachment) => { discarded.push(attachment); },
    onPendingChange: (pending) => { pendingSnapshots.push([...pending]); },
    onUploaded: (attachment, cand, uploadedUri) => { uploaded.push({ attachment, candidate: cand, uploadedUri }); },
    onFailed: (err) => { failed.push(err); },
    ...overrides,
  };
  return { deps, pendingSnapshots, uploaded, failed, discarded, preprocessCalls };
}

const flush = () => new Promise((resolve) => { setTimeout(resolve, 0); });

describe('isCameraUnavailableOnSimulator', () => {
  it('iOS 模拟器沙盒路径(含 /CoreSimulator/)→ 拦截;真机路径 / Android → 放行', () => {
    expect(isCameraUnavailableOnSimulator(
      'ios',
      'file:///Users/alice/Library/Developer/CoreSimulator/Devices/AAAA/data/Containers/Data/Application/BBBB/Documents/',
    )).toBe(true);
    expect(isCameraUnavailableOnSimulator(
      'ios',
      'file:///var/mobile/Containers/Data/Application/BBBB/Documents/',
    )).toBe(false);
    expect(isCameraUnavailableOnSimulator('ios', null)).toBe(false);
    expect(isCameraUnavailableOnSimulator('ios', undefined)).toBe(false);
    expect(isCameraUnavailableOnSimulator('android', '/data/user/0/com.xd.lizcn/files/')).toBe(false);
  });
});

describe('createMobileLocalAttachmentUploadController', () => {
  it('limits picker preparation at handoff while retaining original slot order', async () => {
    const { deps } = makeDeps();
    const controller = createMobileLocalAttachmentUploadController(deps);
    let release!: () => void;
    const block = new Promise<void>(resolve => { release = resolve; });
    const names = Array.from({ length: 12 }, (_, i) => i + '.jpg');
    const started: string[] = [];
    controller.enqueue(names.map(name => ({ ...candidate(name), resolve: async () => {
      started.push(name);
      await block;
      return { uri: 'file:///fixture/' + name };
    } })), { token: new Promise(() => {}) });
    const handoff = controller.beginHandoff();
    const prepared = handoff.prepare();
    await flush();
    expect(started).toEqual(names.slice(0, 2));
    release();
    expect((await prepared).map(entry => entry.source.name)).toEqual(names);
    expect(started).toHaveLength(12);
    handoff.release(true);
    controller.dispose();
  });

  it('cleans a queued result resolving after failed handoff and removal', async () => {
    const { deps } = makeDeps();
    const controller = createMobileLocalAttachmentUploadController(deps);
    const cleaned: string[] = [];
    let finish!: (value: { uri: string }) => void;
    let fail!: (error: Error) => void;
    const error = new Promise<never>((_resolve, reject) => { fail = reject; });
    const late = new Promise<{ uri: string }>(resolve => { finish = resolve; });
    controller.enqueue([ { ...candidate('a.jpg'), resolve: () => error }, candidate('b.jpg'), candidate('c.jpg'),
      { ...candidate('d.jpg'), resolve: () => late, cleanupLocalUris: async uris => { cleaned.push(...uris); } },
    ], { token: new Promise(() => {}) });
    const handoff = controller.beginHandoff();
    const preparing = handoff.prepare();
    await flush();
    fail(new Error('read failed'));
    await expect(preparing).rejects.toThrow('read failed');
    handoff.release(false);
    controller.removeAll();
    finish({ uri: 'file:///fixture/late.jpg' });
    await flush();
    expect(cleaned.filter(uri => uri === 'file:///fixture/late.jpg')).toHaveLength(1);
    controller.dispose();
  });

  it('bounds a durable handoff whose local preparation never settles, then cleans a late result', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: { uri: string }) => void;
      const cleanupLocalUris = vi.fn(async () => {});
      const { deps, uploaded } = makeDeps();
      const controller = createMobileLocalAttachmentUploadController(deps);
      controller.enqueue([{ ...candidate('a.jpg'), cleanupLocalUris,
        resolve: () => new Promise((resolve) => { finish = resolve; }),
      }], { token: new Promise(() => {}) });
      const handoff = controller.beginHandoff();
      const failed = handoff.prepare().catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(await failed).toBeInstanceOf(Error);
      handoff.release(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(await controller.waitForIdle()).toEqual({ failedCount: 1 });
      finish({ uri: 'file:///tmp/late-handoff.jpg' });
      await vi.advanceTimersByTimeAsync(0);
      expect(cleanupLocalUris).toHaveBeenCalledWith(['file:///tmp/late-handoff.jpg']);
      expect(uploaded).toEqual([]);
      controller.dispose();
    } finally { vi.useRealTimers(); }
  });
  it('releases send waiters when credential preparation never settles and preserves the attachment', async () => {
    vi.useFakeTimers();
    try {
      const { deps, pendingSnapshots, uploaded, failed } = makeDeps();
      const controller = createMobileLocalAttachmentUploadController(deps);
      controller.enqueue([candidate('a.jpg')], { token: new Promise(() => {}) });
      const pending = controller.waitForIdle();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(await pending).toEqual({ failedCount: 1 });
      expect(uploaded).toEqual([]);
      expect(failed).toHaveLength(1);
      expect(pendingSnapshots.at(-1)?.[0]).toMatchObject({ name: 'a.jpg', failed: true });
      controller.dispose();
    } finally { vi.useRealTimers(); }
  });

  it('fences old preparation when the token delay makes the upload deadline expire first', async () => {
    vi.useFakeTimers();
    try {
      let tokenReady!: (value: string) => void;
      let sourceReady!: (value: { uri: string }) => void;
      const cleanupLocalUris = vi.fn(async () => {});
      const original = { ...candidate('a.jpg'), cleanupLocalUris, resolve: vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { sourceReady = resolve; }))
        .mockResolvedValueOnce({ uri: 'file:///tmp/retry.jpg' }) };
      const { deps, uploaded } = makeDeps();
      const controller = createMobileLocalAttachmentUploadController(deps);
      controller.enqueue([original], { token: new Promise((resolve) => { tokenReady = resolve; }) });
      await vi.advanceTimersByTimeAsync(100_000);
      tokenReady('t');
      await vi.advanceTimersByTimeAsync(80_000);
      expect(await controller.waitForIdle()).toEqual({ failedCount: 1 });
      controller.retry('local-attachment-upload-1', { token: 'new-token' });
      await vi.advanceTimersByTimeAsync(0);
      await controller.waitForIdle();
      sourceReady({ uri: 'file:///tmp/old-source.jpg' });
      await vi.advanceTimersByTimeAsync(0);
      expect(uploaded).toHaveLength(1);
      expect(uploaded[0].candidate.uri).toBe('file:///tmp/retry.jpg');
      expect(cleanupLocalUris).toHaveBeenCalledWith(['file:///tmp/old-source.jpg']);
      controller.dispose();
    } finally { vi.useRealTimers(); }
  });

  it('a timed-out source cannot publish into a subsequent retry and only its temporary result is cleaned', async () => {
    vi.useFakeTimers();
    try {
      let resolveSource!: (value: { uri: string }) => void;
      const cleanupLocalUris = vi.fn(async () => {});
      const source = { ...candidate('a.jpg'), cleanupLocalUris, resolve: vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveSource = resolve; }))
        .mockResolvedValueOnce({ uri: 'file:///tmp/retry.jpg' }) };
      const { deps, uploaded, pendingSnapshots } = makeDeps();
      const controller = createMobileLocalAttachmentUploadController(deps);
      controller.enqueue([source], { token: 't' });
      await vi.advanceTimersByTimeAsync(180_000);
      const id = pendingSnapshots.at(-1)![0].localId;
      controller.retry(id, { token: 't' });
      await vi.advanceTimersByTimeAsync(0);
      await controller.waitForIdle();
      resolveSource({ uri: 'file:///tmp/late.jpg' });
      await vi.advanceTimersByTimeAsync(0);
      expect(uploaded).toHaveLength(1);
      expect(uploaded[0].candidate.uri).toBe('file:///tmp/retry.jpg');
      expect(cleanupLocalUris).toHaveBeenCalledWith(['file:///tmp/late.jpg']);
      expect(cleanupLocalUris.mock.calls.flat(2)).not.toContain(source.uri);
      controller.dispose();
    } finally { vi.useRealTimers(); }
  });

  it('does not apply the total deadline while a large upload is transferring', async () => {
    vi.useFakeTimers();
    try {
      const gate = gatedUpload();
      const { deps, uploaded, failed } = makeDeps({ upload: gate.upload });
      const controller = createMobileLocalAttachmentUploadController(deps);
      controller.enqueue([candidate('a.jpg')], { token: 't' });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(gate.inFlight()).toEqual(['a.jpg']);
      expect(failed).toEqual([]);
      gate.release('a.jpg');
      expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
      expect(uploaded).toHaveLength(1);
      controller.dispose();
    } finally { vi.useRealTimers(); }
  });

  it('re-arms the deadline after upload and reclaims the attachment when delivery never settles', async () => {
    vi.useFakeTimers();
    try {
      const gate = gatedUpload();
      const { deps, discarded, failed } = makeDeps({
        upload: gate.upload,
        onUploaded: () => new Promise<void>(() => {}),
      });
      const controller = createMobileLocalAttachmentUploadController(deps);
      controller.enqueue([candidate('a.jpg')], { token: 't' });
      await vi.advanceTimersByTimeAsync(600_000);
      gate.release('a.jpg');
      await vi.advanceTimersByTimeAsync(180_000);
      expect(await controller.waitForIdle()).toEqual({ failedCount: 1 });
      expect(failed).toHaveLength(1);
      expect(discarded).toEqual([attachmentFor('a.jpg')]);
      controller.dispose();
    } finally { vi.useRealTimers(); }
  });

  it('enqueue 后立即出现在 pending,上传成功后回调宿主并清空 pending', async () => {
    const { deps, pendingSnapshots, uploaded } = makeDeps();
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    expect(pendingSnapshots[0]).toHaveLength(1);
    expect(pendingSnapshots[0]?.[0]?.previewUri).toBe('file:///tmp/a.jpg');
    expect(pendingSnapshots[0]?.[0]?.kind).toBe('image');
    expect(controller.hasPending()).toBe(true);
    await controller.waitForIdle();
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.candidate.uri).toBe('file:///tmp/a.jpg');
    expect(uploaded[0]?.uploadedUri).toBe('file:///tmp/a.jpg');
    expect(controller.hasPending()).toBe(false);
    expect(pendingSnapshots.at(-1)).toHaveLength(0);
  });

  it('preprocess 改址(降采样产物)时 onUploaded 回传实际上传的 uploadedUri', async () => {
    const { deps, uploaded } = makeDeps({
      preprocess: (input) => Promise.resolve({
        uri: 'file:///tmp/downsampled.jpg',
        name: input.name,
        mimeType: 'image/jpeg',
        size: 200_000,
      }),
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await controller.waitForIdle();
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.candidate.uri).toBe('file:///tmp/a.jpg');
    expect(uploaded[0]?.uploadedUri).toBe('file:///tmp/downsampled.jpg');
  });

  it('upgrades the pending preview before upload and drops recycled originals on retry', async () => {
    const gate = gatedUpload();
    let finishResolve!: (value: { uri: string }) => void;
    let finishPreprocess!: (value: { uri: string; name: string; size: number }) => void;
    const cleaned: string[] = [];
    const { deps, pendingSnapshots } = makeDeps({
      upload: gate.upload,
      preprocess: () => new Promise((resolve) => { finishPreprocess = resolve; }),
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    const latest = () => pendingSnapshots.at(-1)![0]!;
    controller.enqueue([{
      ...candidate('photo.jpg'),
      uri: 'data:image/jpeg;base64,tiny-thumbnail',
      resolve: () => new Promise((resolve) => { finishResolve = resolve; }),
      cleanupLocalUris: async (uris) => { cleaned.push(...uris); },
    }], { token: 't' });
    const initial = latest();
    try {
      await flush();
      expect(latest().previewUri).toBe(initial.previewUri);
      finishResolve({ uri: 'file:///original.jpg' });
      await flush();
      expect(latest().previewUri).toBe('file:///original.jpg');
      expect(latest().localId).toBe(initial.localId);
      expect(gate.inFlight()).toEqual([]);
      finishPreprocess({ uri: 'file:///encoded.jpg', name: 'photo.jpg', size: 500_000 });
      await flush();
      expect(gate.inFlight()).toEqual(['photo.jpg']);
      expect(latest().previewUri).toBe('file:///original.jpg');
      gate.fail('photo.jpg');
      await controller.waitForIdle();
      expect(cleaned).toContain('file:///original.jpg');
      expect(latest()).toMatchObject({ previewUri: initial.previewUri, failed: true });
      controller.retry(initial.localId, { token: 't2' });
      await flush();
      expect(latest().previewUri).toBe(initial.previewUri);
      finishResolve({ uri: 'file:///retry-original.jpg' });
      await flush();
      expect(latest().previewUri).toBe('file:///retry-original.jpg');
      finishPreprocess({ uri: 'file:///retry-encoded.jpg', name: 'photo.jpg', size: 500_000 });
      await flush();
      gate.release('photo.jpg');
      expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
    } finally {
      controller.dispose();
      finishPreprocess?.({ uri: 'file:///cleanup.jpg', name: 'photo.jpg', size: 500_000 });
    }
  });

  it('resolve 型任务:onUploaded 回传就位后的 candidate,保留来源与 composer 代际', async () => {
    const { deps, uploaded } = makeDeps();
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([{
      ...candidate('IMG_0001.HEIC'),
      attachmentScopeGeneration: 7,
      attachmentScopeKey: 'session-a',
      uri: 'ph://asset-1',
      sourceId: 'asset-1',
      resolve: () => Promise.resolve({ uri: 'file:///tmp/IMG_0001.jpg', name: 'IMG_0001.jpg', skipPreprocess: true }),
    }], { token: 't' });
    await controller.waitForIdle();
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.candidate.uri).toBe('file:///tmp/IMG_0001.jpg');
    expect(uploaded[0]?.candidate.name).toBe('IMG_0001.jpg');
    expect(uploaded[0]?.candidate.sourceId).toBe('asset-1');
    expect(uploaded[0]?.candidate.attachmentScopeKey).toBe('session-a');
    expect(uploaded[0]?.candidate.attachmentScopeGeneration).toBe(7);
    expect(uploaded[0]?.candidate.kind).toBe('image');
  });

  it('token 等待 / 资产就位期间被 X 掉的任务在发起 PUT 前短路,不产生需要回收的 OSS 对象', async () => {
    const uploadSpy = vi.fn(async (c: { name: string }) => attachmentFor(c.name));
    const { deps, pendingSnapshots, discarded, failed } = makeDeps({ upload: uploadSpy });
    const controller = createMobileLocalAttachmentUploadController(deps);

    let releaseToken!: (token: string | null) => void;
    const tokenPromise = new Promise<string | null>((resolve) => { releaseToken = resolve; });
    controller.enqueue([candidate('cancel-in-token-wait.jpg')], { token: tokenPromise });
    controller.remove(pendingSnapshots.at(-1)![0]!.localId);
    releaseToken('t');
    await controller.waitForIdle();
    await flush();
    expect(uploadSpy).not.toHaveBeenCalled();

    let releaseResolve!: () => void;
    const resolveGate = new Promise<void>((resolve) => { releaseResolve = resolve; });
    controller.enqueue([{
      ...candidate('cancel-in-resolve.jpg'),
      resolve: async () => {
        await resolveGate;
        return { uri: 'file:///tmp/resolved.jpg', skipPreprocess: true };
      },
    }], { token: 't' });
    await flush();
    controller.remove(pendingSnapshots.at(-1)![0]!.localId);
    releaseResolve();
    await controller.waitForIdle();
    await flush();
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(discarded).toHaveLength(0);
    expect(failed).toHaveLength(0);
  });

  it('X 掉 in-flight 任务立即解除 waitForIdle 的既有等待,不陪被取消的上传等到超时', async () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots, uploaded, discarded } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('slow.jpg')], { token: 't' });
    await flush();
    expect(gate.inFlight()).toEqual(['slow.jpg']);

    let idleSettled = false;
    const idle = controller.waitForIdle().then((result) => {
      idleSettled = true;
      return result;
    });
    await flush();
    expect(idleSettled).toBe(false);
    controller.remove(pendingSnapshots.at(-1)![0]!.localId);
    const { failedCount } = await idle;
    expect(failedCount).toBe(0);
    gate.release('slow.jpg');
    await flush();
    expect(uploaded).toHaveLength(0);
    expect(discarded.map((item) => item.name)).toEqual(['slow.jpg']);
  });

  it('removeAll:切换任务/电脑时排队任务即刻出队、迟到完成只回收不回调', async () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots, uploaded, discarded } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([
      candidate('a.jpg'),
      candidate('b.jpg'),
      candidate('c.jpg'),
      candidate('d.jpg'),
      candidate('e.jpg'),
    ], { token: 't' });
    await flush();
    expect(gate.inFlight()).toEqual(['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);

    controller.removeAll();
    expect(pendingSnapshots.at(-1)).toHaveLength(0);
    expect(controller.hasPending()).toBe(false);
    gate.release('a.jpg');
    gate.release('b.jpg');
    gate.release('c.jpg');
    gate.release('d.jpg');
    await controller.waitForIdle();
    await flush();
    expect(uploaded).toHaveLength(0);
    expect(discarded.map((item) => item.name)).toEqual(['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
    expect(gate.inFlight()).toEqual([]);

    controller.enqueue([candidate('f.jpg')], { token: 't' });
    await flush();
    gate.release('f.jpg');
    await controller.waitForIdle();
    expect(uploaded.map((item) => item.attachment.name)).toEqual(['f.jpg']);
  });

  it('token 传 Promise:同步即入 pending,任务等 token 就位后用它上传(粘贴抢发窗口修复)', async () => {
    const tokens: string[] = [];
    const { deps, pendingSnapshots, uploaded } = makeDeps({
      upload: (c, _uri, opts) => {
        tokens.push(opts.token);
        return Promise.resolve(attachmentFor(c.name));
      },
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    let releaseToken!: (token: string | null) => void;
    const tokenPromise = new Promise<string | null>((resolve) => { releaseToken = resolve; });
    controller.enqueue([candidate('pasted.jpg')], { token: tokenPromise });
    expect(pendingSnapshots[0]).toHaveLength(1);
    expect(controller.hasPending()).toBe(true);
    await flush();
    expect(uploaded).toHaveLength(0);
    releaseToken('fresh-token');
    const { failedCount } = await controller.waitForIdle();
    expect(failedCount).toBe(0);
    expect(uploaded).toHaveLength(1);
    expect(tokens).toEqual(['fresh-token']);
  });

  it('token Promise 落定为 null(登录过期):任务失败并计入 waitForIdle,报对应文案', async () => {
    const { deps, failed } = makeDeps();
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([
      candidate('a.jpg', 'image'),
      candidate('doc.pdf', 'file'),
    ], { token: Promise.resolve(null) });
    const { failedCount } = await controller.waitForIdle();
    expect(failedCount).toBe(2);
    expect(failed.map((err) => (err as Error).message)).toEqual([
      '登录已过期，请重新登录后再上传图片。',
      '登录已过期，请重新登录后再上传附件。',
    ]);
  });

  it('token Promise reject(refresh 网络错):错误经 onFailed 上抛,不吞成 unhandled rejection', async () => {
    const { deps, failed } = makeDeps();
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: Promise.reject(new Error('network down')) });
    const { failedCount } = await controller.waitForIdle();
    expect(failedCount).toBe(1);
    expect((failed[0] as Error).message).toBe('network down');
  });

  it('file 类任务跳过 preprocess 直传;image 类走 preprocess', async () => {
    const { deps, uploaded, preprocessCalls } = makeDeps();
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('doc.pdf', 'file'), candidate('a.jpg', 'image')], { token: 't' });
    await controller.waitForIdle();
    expect(preprocessCalls).toEqual(['a.jpg']);
    expect(uploaded.map((u) => u.candidate.kind).sort()).toEqual(['file', 'image']);
  });

  it('pending 快照携带 kind / size(文件 chip 显示「名称 · 大小」用)', () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('doc.pdf', 'file')], { token: 't' });
    expect(pendingSnapshots[0]?.[0]).toMatchObject({ kind: 'file', name: 'doc.pdf', size: 1_000_000 });
    controller.dispose();
  });

  it('普通/小文件上传并发上限 4:第 5 个要等前面完成后才开跑', async () => {
    const gate = gatedUpload();
    const { deps } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([
      candidate('a.jpg'),
      candidate('b.jpg'),
      candidate('c.jpg'),
      candidate('d.jpg'),
      candidate('e.jpg'),
    ], { token: 't' });
    await flush();
    expect(gate.inFlight()).toEqual(['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
    gate.release('a.jpg');
    await flush();
    expect(gate.inFlight()).toEqual(['b.jpg', 'c.jpg', 'd.jpg', 'e.jpg']);
    gate.release('b.jpg');
    gate.release('c.jpg');
    gate.release('d.jpg');
    gate.release('e.jpg');
    await controller.waitForIdle();
  });

  it('准备阶段与网络上传解耦:准备并发上限 2 且不等待网络上传完成即可预准备下一张', async () => {
    const uploadGate = gatedUpload();
    const prepGates = new Map<string, () => void>();
    const prepStarted: string[] = [];
    const { deps } = makeDeps({
      preprocess: (img) => new Promise((resolve) => {
        prepStarted.push(img.name);
        prepGates.set(img.name, () => {
          prepGates.delete(img.name);
          resolve(img);
        });
      }),
      upload: uploadGate.upload,
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('p1.jpg'), candidate('p2.jpg'), candidate('p3.jpg'), candidate('p4.jpg')], { token: 't' });
    await flush();
    expect(prepStarted).toEqual(['p1.jpg', 'p2.jpg']);
    expect(uploadGate.inFlight()).toEqual([]);

    prepGates.get('p1.jpg')!();
    await flush();
    expect(uploadGate.inFlight()).toEqual(['p1.jpg']);
    expect(prepStarted).toEqual(['p1.jpg', 'p2.jpg', 'p3.jpg']);

    prepGates.get('p2.jpg')!();
    await flush();
    expect(uploadGate.inFlight()).toEqual(['p1.jpg', 'p2.jpg']);
    expect(prepStarted).toEqual(['p1.jpg', 'p2.jpg', 'p3.jpg', 'p4.jpg']);

    prepGates.get('p3.jpg')!();
    prepGates.get('p4.jpg')!();
    await flush();
    expect(uploadGate.inFlight()).toEqual(['p1.jpg', 'p2.jpg', 'p3.jpg', 'p4.jpg']);

    for (const name of ['p1.jpg', 'p2.jpg', 'p3.jpg', 'p4.jpg']) uploadGate.release(name);
    await controller.waitForIdle();
  });

  it('大文件(>10 MiB)上传并发上限 2 且不阻塞后续小图 4 路并行上传', async () => {
    const gate = gatedUpload();
    const { deps } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    const largeBytes = MOBILE_LARGE_ATTACHMENT_UPLOAD_THRESHOLD_BYTES + 1;
    const large = (name: string) => ({ ...candidate(name, 'file'), size: largeBytes });
    controller.enqueue([
      large('big1.mov'),
      large('big2.mov'),
      large('big3.mov'),
      candidate('s1.jpg'),
      candidate('s2.jpg'),
      candidate('s3.jpg'),
      candidate('s4.jpg'),
      candidate('s5.jpg'),
    ], { token: 't' });
    await flush();
    expect(gate.inFlight()).toEqual(['big1.mov', 'big2.mov', 's1.jpg', 's2.jpg', 's3.jpg', 's4.jpg']);

    gate.release('big1.mov');
    gate.release('s1.jpg');
    await flush();
    expect(gate.inFlight()).toEqual(['big2.mov', 's2.jpg', 's3.jpg', 's4.jpg', 'big3.mov', 's5.jpg']);

    for (const name of ['big2.mov', 'big3.mov', 's2.jpg', 's3.jpg', 's4.jpg', 's5.jpg']) gate.release(name);
    await controller.waitForIdle();
  });

  it('preprocess 生成新产物或候选标明 alreadySnapshotted 时向 upload 透传 alreadySnapshotted,原始外部文件不标', async () => {
    const receivedOpts: Array<{ name: string; alreadySnapshotted?: boolean }> = [];
    const { deps } = makeDeps({
      preprocess: async (img) => img.name === 'shrunk.jpg'
        ? { ...img, uri: 'file:///cache/shrunk-out.jpg', size: 120_000 }
        : img,
      upload: async (c, _uri, opts) => {
        receivedOpts.push({ name: c.name, alreadySnapshotted: opts.alreadySnapshotted });
        return attachmentFor(c.name);
      },
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([
      candidate('raw.jpg'),
      candidate('shrunk.jpg'),
      { ...candidate('picked.pdf', 'file'), alreadySnapshotted: true },
    ], { token: 't' });
    await controller.waitForIdle();
    expect([...receivedOpts].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'picked.pdf', alreadySnapshotted: true },
      { name: 'raw.jpg', alreadySnapshotted: undefined },
      { name: 'shrunk.jpg', alreadySnapshotted: true },
    ]);
  });

  it('remove / removeAll 清理处于 prepared 待传状态的临时产物', async () => {
    const gate = gatedUpload();
    const cleaned: string[][] = [];
    const { deps } = makeDeps({
      preprocess: async (img) => ({ ...img, uri: `file:///cache/prep-${img.name}`, size: 500_000 }),
      upload: gate.upload,
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    const makeTracked = (name: string) => ({
      ...candidate(name),
      cleanupLocalUris: async (uris: readonly string[]) => { cleaned.push([...uris]); },
    });
    controller.enqueue([
      makeTracked('u1.jpg'),
      makeTracked('u2.jpg'),
      makeTracked('u3.jpg'),
      makeTracked('u4.jpg'),
      makeTracked('u5.jpg'),
    ], { token: 't' });
    await flush();
    expect(gate.inFlight()).toEqual(['u1.jpg', 'u2.jpg', 'u3.jpg', 'u4.jpg']);
    controller.remove('local-attachment-upload-5');
    await flush();
    expect(cleaned).toEqual([[candidate('u5.jpg').uri, 'file:///cache/prep-u5.jpg']]);
    for (const name of ['u1.jpg', 'u2.jpg', 'u3.jpg', 'u4.jpg']) gate.release(name);
    await controller.waitForIdle();
  });

  it('单个失败回调 onFailed,其余照常成功;waitForIdle 统计失败数', async () => {
    const gate = gatedUpload();
    const { deps, uploaded, failed } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg'), candidate('b.jpg')], { token: 't' });
    await flush();
    gate.fail('a.jpg');
    gate.release('b.jpg');
    const { failedCount } = await controller.waitForIdle();
    expect(failedCount).toBe(1);
    expect(failed).toHaveLength(1);
    expect(uploaded.map((u) => u.attachment.name)).toEqual(['b.jpg']);
  });

  it('remove 排队中的任务:直接出队,无回调无回收', async () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots, discarded, uploaded } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([
      candidate('a.jpg'),
      candidate('b.jpg'),
      candidate('c.jpg'),
      candidate('d.jpg'),
      candidate('e.jpg'),
    ], { token: 't' });
    await flush();
    expect(gate.inFlight()).toEqual(['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
    const queuedId = pendingSnapshots[0]?.[4]?.localId;
    expect(queuedId).toBeTruthy();
    controller.remove(queuedId!);
    gate.release('a.jpg');
    gate.release('b.jpg');
    gate.release('c.jpg');
    gate.release('d.jpg');
    const { failedCount } = await controller.waitForIdle();
    expect(failedCount).toBe(0);
    expect(discarded).toHaveLength(0);
    expect(uploaded).toHaveLength(4);
  });

  it('remove in-flight 任务:立即从 pending 消失,完成后回收 OSS 对象且不回调宿主', async () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots, discarded, uploaded, failed } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    const localId = pendingSnapshots[0]?.[0]?.localId;
    controller.remove(localId!);
    expect(pendingSnapshots.at(-1)).toHaveLength(0);
    expect(controller.hasPending()).toBe(false);
    gate.release('a.jpg');
    const { failedCount } = await controller.waitForIdle();
    expect(failedCount).toBe(0);
    expect(uploaded).toHaveLength(0);
    expect(failed).toHaveLength(0);
    expect(discarded.map((a) => a.name)).toEqual(['a.jpg']);
  });

  it('remove in-flight 后 waitForIdle 立即落定,不等被丢弃的上传跑完', async () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots, discarded } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    controller.remove(pendingSnapshots[0]![0]!.localId);
    const { failedCount } = await controller.waitForIdle();
    expect(failedCount).toBe(0);
    expect(gate.inFlight()).toEqual(['a.jpg']);
    gate.release('a.jpg');
    await flush();
    expect(discarded.map((a) => a.name)).toEqual(['a.jpg']);
  });

  it('remove in-flight 且上传最终失败:静默,不回调 onFailed', async () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots, failed, discarded } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    controller.remove(pendingSnapshots[0]![0]!.localId);
    gate.fail('a.jpg');
    const { failedCount } = await controller.waitForIdle();
    expect(failedCount).toBe(0);
    expect(failed).toHaveLength(0);
    expect(discarded).toHaveLength(0);
  });

  it('assertSize 抛错走失败路径(超限附件不上传),并能按 kind 区分', async () => {
    const asserted: Array<{ size: number; kind: string }> = [];
    const { deps, failed } = makeDeps({
      assertSize: (size, cand) => {
        asserted.push({ size, kind: cand.kind });
        throw new Error('超过 30 MB');
      },
    });
    const upload = vi.fn();
    deps.upload = upload;
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('doc.pdf', 'file')], { token: 't' });
    const { failedCount } = await controller.waitForIdle();
    expect(failedCount).toBe(1);
    expect(failed).toHaveLength(1);
    expect(asserted).toEqual([{ size: 1_000_000, kind: 'file' }]);
    expect(upload).not.toHaveBeenCalled();
  });

  it('waitForIdle 覆盖等待期间新入队的任务', async () => {
    const gate = gatedUpload();
    const { deps, uploaded } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    const idle = controller.waitForIdle();
    controller.enqueue([candidate('b.jpg')], { token: 't' });
    await flush();
    gate.release('a.jpg');
    await flush();
    gate.release('b.jpg');
    await idle;
    expect(uploaded).toHaveLength(2);
  });

  it('dispose:in-flight 完成后回收,不再回调宿主;之后 enqueue 无效', async () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots, uploaded, discarded } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    controller.dispose();
    gate.release('a.jpg');
    await controller.waitForIdle();
    expect(uploaded).toHaveLength(0);
    expect(discarded.map((a) => a.name)).toEqual(['a.jpg']);
    const snapshotCount = pendingSnapshots.length;
    controller.enqueue([candidate('b.jpg')], { token: 't' });
    expect(pendingSnapshots.length).toBe(snapshotCount);
  });
});

describe('pendingCount(附件槽位校验的同步真源,review P1)', () => {
  it('enqueue 后同步可见(不等 React state commit),完成 / 移除 / 丢弃后同步递减', async () => {
    const gate = gatedUpload();
    const { deps } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);

    controller.enqueue([candidate('a.jpg'), candidate('b.jpg')], { token: 'tok' });
    expect(controller.pendingCount()).toBe(2);

    await flush();
    const pendingIds = [...gate.inFlight()];
    expect(pendingIds).toHaveLength(2);
    controller.remove('local-attachment-upload-1');
    expect(controller.pendingCount()).toBe(1);

    gate.release('a.jpg');
    gate.release('b.jpg');
    await flush();
    expect(controller.pendingCount()).toBe(0);
  });
});

describe('failed-state retry(弱网失败卡保留与重试)', () => {
  it('上传失败:卡片保留为 failed 态而不是从托盘消失,waitForIdle 计入失败', async () => {
    const { deps, pendingSnapshots, failed } = makeDeps({
      upload: () => Promise.reject(new Error('network down')),
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    const idle = await controller.waitForIdle();
    expect(idle.failedCount).toBe(1);
    expect(failed).toHaveLength(1);
    const last = pendingSnapshots.at(-1);
    expect(last).toHaveLength(1);
    expect(last?.[0]?.failed).toBe(true);
    expect(controller.hasPending()).toBe(true);
    expect(controller.pendingCount()).toBe(1);
  });

  it('retry:失败卡重新入队跑完整管线,成功后转正、托盘清空', async () => {
    let attempts = 0;
    const { deps, pendingSnapshots, uploaded } = makeDeps({
      upload: (c) => {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(new Error('network down'))
          : Promise.resolve(attachmentFor(c.name));
      },
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await controller.waitForIdle();
    const failedCard = pendingSnapshots.at(-1)?.[0];
    expect(failedCard?.failed).toBe(true);

    controller.retry(failedCard!.localId, { token: 't2' });
    expect(pendingSnapshots.at(-1)?.[0]?.failed).toBeUndefined();
    const idle = await controller.waitForIdle();
    expect(idle.failedCount).toBe(0);
    expect(uploaded).toHaveLength(1);
    expect(pendingSnapshots.at(-1)).toHaveLength(0);
  });

  it('remove 失败卡:直接出队,不再计失败', async () => {
    const { deps, pendingSnapshots } = makeDeps({
      upload: () => Promise.reject(new Error('network down')),
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await controller.waitForIdle();
    const failedCard = pendingSnapshots.at(-1)?.[0];
    controller.remove(failedCard!.localId);
    expect(controller.hasPending()).toBe(false);
    await expect(controller.waitForIdle()).resolves.toEqual({ failedCount: 0 });
  });

  it('retry 对非失败态任务 no-op;removeAll 连失败卡一起清', async () => {
    const gate = gatedUpload();
    const { deps } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    controller.retry('local-attachment-upload-1', { token: 't2' });
    expect(controller.pendingCount()).toBe(1);
    gate.fail('a.jpg');
    await controller.waitForIdle();
    expect(controller.pendingCount()).toBe(1);
    controller.removeAll();
    expect(controller.hasPending()).toBe(false);
  });

  it('失败卡不阻塞后续新任务的上传(不占并发位)', async () => {
    let calls = 0;
    const { deps, uploaded } = makeDeps({
      upload: (c) => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error('network down'))
          : Promise.resolve(attachmentFor(c.name));
      },
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await controller.waitForIdle();
    controller.enqueue([candidate('b.jpg'), candidate('c.jpg')], { token: 't' });
    const idle = await controller.waitForIdle();
    expect(uploaded.map((u) => u.attachment.name).sort()).toEqual(['b.jpg', 'c.jpg']);
    expect(idle.failedCount).toBe(1);
  });
});

describe('claim(划归乐观消息)', () => {
  it('claim 后任务离开托盘 / 限额 / waitForIdle,产物仍带 localId 回调', async () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots, uploaded } = makeDeps({ upload: gate.upload });
    const uploadedIds: string[] = [];
    deps.onUploaded = (attachment, cand, uploadedUri, localId) => {
      uploaded.push({ attachment, candidate: cand, uploadedUri });
      uploadedIds.push(localId);
    };
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    const claimable = controller.claimableTasks();
    expect(claimable).toEqual([{
      localId: 'local-attachment-upload-1',
      failed: false,
      kind: 'image',
      previewUri: 'file:///tmp/a.jpg',
      name: 'a.jpg',
    }]);
    controller.claim(claimable.map((task) => task.localId));
    expect(pendingSnapshots.at(-1)).toHaveLength(0);
    expect(controller.pendingCount()).toBe(0);
    expect(controller.hasPending()).toBe(false);
    const idle = await controller.waitForIdle();
    expect(idle.failedCount).toBe(0);
    gate.release('a.jpg');
    await flush();
    expect(uploaded).toHaveLength(1);
    expect(uploadedIds).toEqual(['local-attachment-upload-1']);
  });

  it('claimed 失败卡不计入 waitForIdle failedCount,retry 对其仍有效', async () => {
    const gate = gatedUpload();
    const failedIds: string[] = [];
    const { deps, uploaded } = makeDeps({ upload: gate.upload });
    deps.onFailed = (_err, localId) => { failedIds.push(localId); };
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    controller.claim(['local-attachment-upload-1']);
    gate.fail('a.jpg');
    await flush();
    expect(failedIds).toEqual(['local-attachment-upload-1']);
    const idle = await controller.waitForIdle();
    expect(idle.failedCount).toBe(0);
    expect(controller.claimableTasks()).toEqual([]);
    controller.retry('local-attachment-upload-1', { token: 't2' });
    await flush();
    gate.release('a.jpg');
    await flush();
    expect(uploaded).toHaveLength(1);
  });

  it('claim 未知 / 已丢弃任务是安全 no-op', () => {
    const { deps } = makeDeps();
    const controller = createMobileLocalAttachmentUploadController(deps);
    expect(() => controller.claim(['nope'])).not.toThrow();
    expect(controller.claimableTasks()).toEqual([]);
  });

  it('unclaim 把在途任务交还托盘:继续跑、重回限额、产物回落 composer', async () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots, uploaded, discarded } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    controller.claim(['local-attachment-upload-1']);
    expect(controller.pendingCount()).toBe(0);

    controller.unclaim(['local-attachment-upload-1']);
    expect(pendingSnapshots.at(-1)?.map((item) => item.localId)).toEqual(['local-attachment-upload-1']);
    expect(controller.pendingCount()).toBe(1);
    expect(controller.claimableTasks().map((task) => task.localId)).toEqual(['local-attachment-upload-1']);
    gate.release('a.jpg');
    await flush();
    expect(uploaded).toHaveLength(1);
    expect(discarded).toEqual([]);
  });

  it('unclaim 把失败卡交还托盘(可重试),对未 claim / 未知任务是 no-op', async () => {
    const gate = gatedUpload();
    const { deps, pendingSnapshots } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    controller.claim(['local-attachment-upload-1']);
    gate.fail('a.jpg');
    await flush();
    expect(controller.claimableTasks()).toEqual([]);

    controller.unclaim(['local-attachment-upload-1']);
    expect(pendingSnapshots.at(-1)?.map((item) => ({ id: item.localId, failed: item.failed })))
      .toEqual([{ id: 'local-attachment-upload-1', failed: true }]);
    expect(controller.claimableTasks()).toEqual([{
      localId: 'local-attachment-upload-1',
      failed: true,
      kind: 'image',
      previewUri: 'file:///tmp/a.jpg',
      name: 'a.jpg',
    }]);

    const snapshotCount = pendingSnapshots.length;
    expect(() => controller.unclaim(['local-attachment-upload-1', 'nope'])).not.toThrow();
    expect(pendingSnapshots).toHaveLength(snapshotCount);
  });

  it('removeAll 只丢 composer 域任务,claimed 任务照跑并回调(排队编辑退出不打断已发消息)', async () => {
    const gate = gatedUpload();
    const uploadedIds: string[] = [];
    const { deps } = makeDeps({ upload: gate.upload });
    deps.onUploaded = (_attachment, _cand, _uri, localId) => { uploadedIds.push(localId); };
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('claimed.jpg'), candidate('tray.jpg')], { token: 't' });
    await flush();
    controller.claim(['local-attachment-upload-1']);
    controller.removeAll();
    expect(controller.hasPending()).toBe(false);
    gate.release('claimed.jpg');
    gate.release('tray.jpg');
    await flush();
    expect(uploadedIds).toEqual(['local-attachment-upload-1']);
  });
});

describe('in-flight 取消(abort 传递)', () => {
  it('remove in-flight 任务时 upload 收到已中止的 signal', async () => {
    let seenSignal: AbortSignal | undefined;
    const gate = gatedUpload();
    const { deps } = makeDeps({
      upload: (c, fileUri, opts) => {
        seenSignal = opts.signal;
        return gate.upload(c, fileUri, opts);
      },
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await flush();
    expect(seenSignal?.aborted).toBe(false);
    controller.remove('local-attachment-upload-1');
    expect(seenSignal?.aborted).toBe(true);
    gate.fail('a.jpg', new Error('附件上传已取消。'));
    const idle = await controller.waitForIdle();
    expect(idle.failedCount).toBe(0);
  });

  it('removeAll 与 dispose 同样中止 in-flight 传输', async () => {
    const signals: AbortSignal[] = [];
    const gate = gatedUpload();
    const { deps } = makeDeps({
      upload: (c, fileUri, opts) => {
        if (opts.signal) signals.push(opts.signal);
        return gate.upload(c, fileUri, opts);
      },
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg'), candidate('b.jpg')], { token: 't' });
    await flush();
    expect(signals).toHaveLength(2);
    controller.removeAll();
    expect(signals.every((signal) => signal.aborted)).toBe(true);

    const gate2 = gatedUpload();
    const signals2: AbortSignal[] = [];
    const second = makeDeps({
      upload: (c, fileUri, opts) => {
        if (opts.signal) signals2.push(opts.signal);
        return gate2.upload(c, fileUri, opts);
      },
    });
    const controller2 = createMobileLocalAttachmentUploadController(second.deps);
    controller2.enqueue([candidate('c.jpg')], { token: 't' });
    await flush();
    controller2.dispose();
    expect(signals2[0]?.aborted).toBe(true);
  });

  it('retry 换新 abort 通道:上一轮超时的 aborted signal 不影响重试', async () => {
    const signals: AbortSignal[] = [];
    let calls = 0;
    const { deps, uploaded } = makeDeps({
      upload: (c, _fileUri, opts) => {
        if (opts.signal) signals.push(opts.signal);
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error('附件上传超时,请检查网络后重试。'))
          : Promise.resolve(attachmentFor(c.name));
      },
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    await controller.waitForIdle();
    controller.retry('local-attachment-upload-1', { token: 't2' });
    await controller.waitForIdle();
    expect(uploaded).toHaveLength(1);
    expect(signals).toHaveLength(2);
    expect(signals[0]).not.toBe(signals[1]);
  });
  it('hands off prepared bytes without waiting for a network token and fences page disposal', async () => {
    const token = new Promise<string>(() => undefined);
    const cleaned: string[] = [];
    const { deps } = makeDeps();
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([{ ...candidate('a.jpg'), cleanupLocalUris: async (uris) => { cleaned.push(...uris); } }], { token });
    const handoff = controller.beginHandoff();
    const sources = await handoff.prepare();
    expect(sources[0]?.source.uri).toBe('file:///tmp/a.jpg');
    controller.dispose();
    expect(cleaned).toEqual([]);
    handoff.release(true);
  });
  it('hands the finished picker slots to a legacy Plan send and retries only its failed photo', async () => {
    const gate = gatedUpload();
    const { deps, uploaded } = makeDeps({ upload: gate.upload });
    const picker = createMobileLocalAttachmentUploadController(deps);
    picker.enqueue([candidate('one.jpg'), candidate('two.jpg')], { token: 'current' });
    const [one, two] = picker.claimableTasks();
    const completion = vi.fn();
    try {
      const handoff = picker.beginHandoff();
      await handoff.prepare();
      const done = handoff.finishPickerUploads(completion);
      await flush();
      gate.release('one.jpg');
      await flush();
      expect(completion.mock.calls).toEqual([[one!.localId, 'uploaded']]);
      gate.fail('two.jpg');
      await done;
      expect(completion).toHaveBeenCalledWith(two!.localId, 'failed');
      expect(picker.claimableTasks()).toMatchObject([{ name: 'two.jpg', failed: true }]);
      picker.retry(two!.localId, { token: 'fresh' });
      const retry = picker.beginHandoff();
      await retry.prepare();
      const retried = retry.finishPickerUploads(completion);
      await flush();
      gate.release('two.jpg');
      await retried;
      expect(uploaded.map(item => item.attachment.name)).toEqual(['one.jpg', 'two.jpg']);
    } finally { picker.dispose(); }
  });
  it('rolls back a handoff when persistence fails and lets the original upload reach the composer', async () => {
    const gate = gatedUpload();
    const { deps, uploaded } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    const handoff = controller.beginHandoff(); await handoff.prepare(); await flush();
    gate.release('a.jpg'); await flush(); expect(uploaded).toHaveLength(0);
    handoff.release(false); await controller.waitForIdle(); expect(uploaded).toHaveLength(1);
  });
  it('discards the old PUT when durable ownership commits even if the PUT completed during copying', async () => {
    const gate = gatedUpload(); const { deps, uploaded, discarded } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    const handoff = controller.beginHandoff(); await handoff.prepare(); await flush();
    gate.release('a.jpg'); await flush(); handoff.release(true); await flush();
    expect(uploaded).toHaveLength(0); expect(discarded).toHaveLength(1);
  });
  it('clears the delivery flag and recycles OSS when local staging fails, allowing a later handoff', async () => {
    const { deps, discarded } = makeDeps();
    deps.onUploaded = async () => { throw new Error('disk full'); };
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([candidate('a.jpg')], { token: 't' });
    expect((await controller.waitForIdle()).failedCount).toBe(1);
    expect(discarded).toHaveLength(1);
    await controller.waitForDelivering();
    const handoff = controller.beginHandoff();
    expect(await handoff.prepare()).toHaveLength(1); handoff.release(false);
  });

});

describe('onAbandoned(自生成输入文件的生命周期回收)', () => {
  it('上传失败不算放弃:失败卡可重试;移除失败卡才回调一次', async () => {
    const abandoned = vi.fn();
    let attempts = 0;
    const { deps, pendingSnapshots, uploaded } = makeDeps({
      upload: (c) => {
        attempts += 1;
        return attempts === 1 ? Promise.reject(new Error('network down')) : Promise.resolve(attachmentFor(c.name));
      },
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([{ ...candidate('a.jpg'), onAbandoned: abandoned }], { token: 't' });
    await controller.waitForIdle();
    expect(abandoned).not.toHaveBeenCalled();
    const failedCard = pendingSnapshots.at(-1)?.[0];
    controller.retry(failedCard!.localId, { token: 't2' });
    await controller.waitForIdle();
    expect(uploaded).toHaveLength(1);
    expect(abandoned).not.toHaveBeenCalled();

    const second = vi.fn();
    const failing = makeDeps({ upload: () => Promise.reject(new Error('network down')) });
    const other = createMobileLocalAttachmentUploadController(failing.deps);
    other.enqueue([{ ...candidate('b.jpg'), onAbandoned: second }], { token: 't' });
    await other.waitForIdle();
    other.remove(failing.pendingSnapshots.at(-1)![0]!.localId);
    other.remove(failing.pendingSnapshots.at(-1)?.[0]?.localId ?? 'none');
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('in-flight 被移除:等任务落定后回调(不在传输读取文件期间回收)', async () => {
    const gate = gatedUpload();
    const abandoned = vi.fn();
    const { deps } = makeDeps({ upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([{ ...candidate('a.jpg'), onAbandoned: abandoned }], { token: 't' });
    await flush();
    controller.remove('local-attachment-upload-1');
    expect(abandoned).not.toHaveBeenCalled();
    gate.release('a.jpg');
    await flush();
    expect(abandoned).toHaveBeenCalledTimes(1);
  });

  it('removeAll / dispose / 退屏后入队 都视为放弃,每个任务恰好回调一次', async () => {
    const a = vi.fn();
    const b = vi.fn();
    const c = vi.fn();
    const c2 = vi.fn();
    const c3 = vi.fn();
    const e = vi.fn();
    const { deps } = makeDeps({ upload: () => new Promise(() => undefined) });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([
      { ...candidate('a.jpg'), onAbandoned: a },
      { ...candidate('b.jpg'), onAbandoned: b },
      { ...candidate('c.jpg'), onAbandoned: c },
      { ...candidate('c2.jpg'), onAbandoned: c2 },
      { ...candidate('c3.jpg'), onAbandoned: c3 },
    ], { token: 't' });
    await flush();
    controller.removeAll();
    expect(c3).toHaveBeenCalledTimes(1);
    await flush();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(c).toHaveBeenCalledTimes(1);
    expect(c2).toHaveBeenCalledTimes(1);
    controller.enqueue([{ ...candidate('e.jpg'), onAbandoned: e }], { token: 't' });
    await flush();
    controller.dispose();
    await flush();
    controller.removeAll();
    await flush();
    const d = vi.fn();
    controller.enqueue([{ ...candidate('d.jpg'), onAbandoned: d }], { token: 't' });
    for (const fn of [a, b, c, c2, c3, e, d]) expect(fn).toHaveBeenCalledTimes(1);
  });

  it('交接给持久发件箱:提交后才回调(文件已复制),回滚不回调', async () => {
    const committed = vi.fn();
    const rolledBack = vi.fn();
    const { deps } = makeDeps({ upload: () => new Promise(() => undefined) });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([{ ...candidate('a.jpg'), onAbandoned: rolledBack }], { token: new Promise(() => undefined) });
    const first = controller.beginHandoff();
    await first.prepare();
    first.release(false);
    await flush();
    expect(rolledBack).not.toHaveBeenCalled();
    controller.removeAll();
    const other = createMobileLocalAttachmentUploadController(makeDeps({ upload: () => new Promise(() => undefined) }).deps);
    other.enqueue([{ ...candidate('b.jpg'), onAbandoned: committed }], { token: new Promise(() => undefined) });
    const handoff = other.beginHandoff();
    await handoff.prepare();
    expect(committed).not.toHaveBeenCalled();
    handoff.release(true);
    await flush();
    expect(committed).toHaveBeenCalledTimes(1);
  });
});

describe('size 未知图片在 preprocess 前先 statSize', () => {
  it.each([
    {
      label: '超过 30 MB 的 size=0 大图命中 OOM 熔断,不解码直接原样上传',
      input: {
        kind: 'image' as const,
        uri: 'file:///tmp/huge.jpg',
        name: 'huge.jpg',
        mimeType: 'image/jpeg',
        size: 0,
        width: 4000,
        height: 3000,
      },
      sourceBytes: MOBILE_IMAGE_PREPROCESS_MAX_BYTES + 1,
      processedBytes: 500_000,
      expectRunCalled: false,
      expectedUploadUri: 'file:///tmp/huge.jpg',
      expectedUploadSize: MOBILE_IMAGE_PREPROCESS_MAX_BYTES + 1,
    },
    {
      label: '无宽高的 2 MB 粘贴图(size=0)按真实体积触发 JPEG 压缩',
      input: {
        kind: 'image' as const,
        uri: 'file:///tmp/pasted.jpg',
        name: 'pasted.jpg',
        mimeType: 'image/jpeg',
        size: 0,
      },
      sourceBytes: 2_000_000,
      processedBytes: 300_000,
      expectRunCalled: true,
      expectedUploadUri: 'file:///tmp/processed.jpg',
      expectedUploadSize: 300_000,
    },
    {
      label: '缩边后体积反增的 size=0 PNG 回退原图而非上传更大产物',
      input: {
        kind: 'image' as const,
        uri: 'file:///tmp/screen.png',
        name: 'screen.png',
        mimeType: 'image/png',
        size: 0,
        width: 3000,
        height: 2000,
      },
      sourceBytes: 600_000,
      processedBytes: 900_000,
      expectRunCalled: true,
      expectedUploadUri: 'file:///tmp/screen.png',
      expectedUploadSize: 600_000,
    },
  ])('$label', async ({
    input,
    sourceBytes,
    processedBytes,
    expectRunCalled,
    expectedUploadUri,
    expectedUploadSize,
  }) => {
    const run = vi.fn(async () => ({ uri: 'file:///tmp/processed.jpg' }));
    const sizes: Record<string, number> = {
      [input.uri]: sourceBytes,
      'file:///tmp/processed.jpg': processedBytes,
    };
    const statSize = vi.fn(async (uri: string) => sizes[uri] ?? 0);
    const uploads: Array<{ uri: string; size: number }> = [];
    const { deps } = makeDeps({
      statSize,
      preprocess: (img) => preprocessMobileImageForUpload(img, { run, statSize }),
      upload: async (cand, fileUri) => {
        uploads.push({ uri: fileUri, size: cand.size });
        return attachmentFor(cand.name);
      },
    });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([input], { token: 't' });
    const { failedCount } = await controller.waitForIdle();
    expect(failedCount).toBe(0);
    expect(run).toHaveBeenCalledTimes(expectRunCalled ? 1 : 0);
    expect(uploads).toEqual([{ uri: expectedUploadUri, size: expectedUploadSize }]);
    expect(statSize.mock.calls.filter(([uri]) => uri === input.uri)).toHaveLength(1);
  });
});

describe('上传阶段与准备阶段取消不产生未捕获 rejection', () => {
  it.each(['remove', 'removeAll', 'dispose'] as const)(
    '在 pump 进入 uploading 与 runUpload 恢复之间触发 %s 不产生 unhandledRejection',
    async (action) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        for (let tickDepth = 0; tickDepth <= 8; tickDepth += 1) {
          let resolvePrep!: (out: MobileImagePreprocessOutput) => void;
          const upload = vi.fn(async (c: { name: string }) => attachmentFor(c.name));
          const { deps } = makeDeps({
            preprocess: () => new Promise<MobileImagePreprocessOutput>((resolve) => { resolvePrep = resolve; }),
            upload,
          });
          const controller = createMobileLocalAttachmentUploadController(deps);
          controller.enqueue([candidate('race.jpg')], { token: 't' });
          await flush();
          resolvePrep({ uri: 'file:///cache/race.jpg', name: 'race.jpg', mimeType: 'image/jpeg', size: 100_000 });
          for (let i = 0; i < tickDepth; i += 1) {
            await Promise.resolve();
          }
          if (action === 'remove') controller.remove('local-attachment-upload-1');
          else if (action === 'removeAll') controller.removeAll();
          else controller.dispose();
          await flush();
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    },
  );

  it.each(['remove', 'removeAll', 'dispose'] as const)(
    '入队带待决 token 后立即 %s，随后 token 以 AUTH_STORAGE_LOCKED 拒绝不产生 unhandledRejection',
    async (action) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        let rejectToken!: (error: Error) => void;
        const token = new Promise<string | null>((_resolve, reject) => { rejectToken = reject; });
        const { deps, failed } = makeDeps();
        const controller = createMobileLocalAttachmentUploadController(deps);
        controller.enqueue([candidate('token-race.jpg')], { token });
        if (action === 'remove') controller.remove('local-attachment-upload-1');
        else if (action === 'removeAll') controller.removeAll();
        else controller.dispose();
        rejectToken(new Error('AUTH_STORAGE_LOCKED'));
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).toEqual([]);
        expect(failed).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    },
  );

  it('retry 传入待决 token 后立即取消不产生 unhandledRejection，活跃任务仍报告 AUTH_STORAGE_LOCKED 失败', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectActiveToken!: (error: Error) => void;
      const activeToken = new Promise<string | null>((_resolve, reject) => { rejectActiveToken = reject; });
      const { deps, failed } = makeDeps();
      const controller = createMobileLocalAttachmentUploadController(deps);
      controller.enqueue([candidate('active-token-fail.jpg')], { token: activeToken });
      rejectActiveToken(new Error('AUTH_STORAGE_LOCKED'));
      const idle = await controller.waitForIdle();
      expect(idle.failedCount).toBe(1);
      expect(failed).toHaveLength(1);
      expect((failed[0] as Error)?.message).toBe('AUTH_STORAGE_LOCKED');

      let rejectRetryToken!: (error: Error) => void;
      const retryToken = new Promise<string | null>((_resolve, reject) => { rejectRetryToken = reject; });
      controller.retry('local-attachment-upload-1', { token: retryToken });
      controller.remove('local-attachment-upload-1');
      rejectRetryToken(new Error('AUTH_STORAGE_LOCKED'));
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
      expect(failed).toHaveLength(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('Android upload image work', () => {
  beforeEach(() => {
    vi.stubEnv('EXPO_OS', 'android');
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function imageWork() {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const run = async (uri: string) => {
      started.push(uri);
      await new Promise<void>(resolve => releases.push(resolve));
      return { uri: uri + '.out.jpg' };
    };
    const preprocess: MobileLocalAttachmentUploadDeps['preprocess'] = (input, options) =>
      preprocessMobileImageForUpload(input, { ...options, run, statSize: async () => 100 });
    return { started, releases, preprocess };
  }

  it('shares one render between picker and handoff, then keeps four small PUTs in flight in slot order', async () => {
    const work = imageWork();
    const gate = gatedUpload();
    const { deps } = makeDeps({ preprocess: work.preprocess, upload: gate.upload });
    const picker = createMobileLocalAttachmentUploadController(deps);
    const photos = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg'].map(name => candidate(name));
    picker.enqueue(photos, { token: 't' });
    const handoff = picker.beginHandoff();
    const prepared = handoff.prepare();
    for (let i = 0; i < photos.length; i++) {
      await vi.advanceTimersByTimeAsync(0);
      expect(work.started).toEqual(photos.slice(0, i + 1).map(photo => photo.uri));
      expect(work.releases).toHaveLength(1);
      work.releases.shift()!();
    }
    expect((await prepared).map(item => item.source.uri)).toEqual(photos.map(photo => photo.uri + '.out.jpg'));
    expect(gate.inFlight()).toEqual(['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
    handoff.release(false);
    gate.release('a.jpg');
    await vi.advanceTimersByTimeAsync(0);
    expect(gate.inFlight()).toEqual(['b.jpg', 'c.jpg', 'd.jpg', 'e.jpg']);
    gate.inFlight().forEach(gate.release);
    expect(await picker.waitForIdle()).toEqual({ failedCount: 0 });
    expect(work.started).toHaveLength(5);
  });

  it('lets files, skipped images and resolved no-op images upload while another picker is rendering', async () => {
    const work = imageWork();
    const first = createMobileLocalAttachmentUploadController(makeDeps({ preprocess: work.preprocess }).deps);
    first.enqueue([candidate('large.jpg')], { token: 't' });
    await vi.advanceTimersByTimeAsync(0);
    const gate = gatedUpload();
    const second = createMobileLocalAttachmentUploadController(makeDeps({ preprocess: work.preprocess, upload: gate.upload }).deps);
    second.enqueue([
      candidate('doc.pdf', 'file'),
      { ...candidate('ready.jpg'), skipPreprocess: true },
      { ...candidate('animated.gif'), resolve: async () => ({ mimeType: 'image/gif' }) },
    ], { token: 't' });
    await vi.advanceTimersByTimeAsync(0);
    expect(gate.inFlight().sort()).toEqual(['animated.gif', 'doc.pdf', 'ready.jpg']);
    expect(work.started).toHaveLength(1);
    gate.inFlight().forEach(gate.release);
    work.releases.shift()!();
    await Promise.all([first.waitForIdle(), second.waitForIdle()]);
  });

  it('uploads direct files and skipPreprocess images from the same controller while two images occupy prepare slots', async () => {
    const work = imageWork();
    const gate = gatedUpload();
    const { deps, uploaded } = makeDeps({ preprocess: work.preprocess, upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([
      candidate('slow1.jpg'),
      candidate('slow2.jpg'),
      candidate('doc.pdf', 'file'),
      { ...candidate('ready.jpg'), skipPreprocess: true },
    ], { token: 't' });
    await vi.advanceTimersByTimeAsync(0);
    expect(work.started).toEqual([candidate('slow1.jpg').uri]);
    expect(work.releases).toHaveLength(1);
    expect(gate.inFlight().sort()).toEqual(['doc.pdf', 'ready.jpg']);

    gate.release('doc.pdf');
    gate.release('ready.jpg');
    work.releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(work.started).toEqual([candidate('slow1.jpg').uri, candidate('slow2.jpg').uri]);
    expect(gate.inFlight()).toEqual(['slow1.jpg']);

    work.releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(gate.inFlight()).toEqual(['slow1.jpg', 'slow2.jpg']);
    gate.inFlight().forEach(gate.release);
    expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
    expect(uploaded.map(item => item.candidate.name).sort()).toEqual(['doc.pdf', 'ready.jpg', 'slow1.jpg', 'slow2.jpg']);
  });

  it('caps concurrent direct file checks at two while image prepares stay serialized', async () => {
    const work = imageWork();
    const gate = gatedUpload();
    const statStarted: string[] = [];
    const statReleases = new Map<string, () => void>();
    const statSize = vi.fn(async (uri: string) => {
      statStarted.push(uri);
      await new Promise<void>(resolve => statReleases.set(uri, resolve));
      return 128;
    });
    const { deps } = makeDeps({ preprocess: work.preprocess, statSize, upload: gate.upload });
    const controller = createMobileLocalAttachmentUploadController(deps);
    controller.enqueue([
      candidate('slow1.jpg'),
      candidate('slow2.jpg'),
      { ...candidate('f1.pdf', 'file'), size: 0 },
      { ...candidate('f2.pdf', 'file'), size: 0 },
      { ...candidate('f3.pdf', 'file'), size: 0 },
    ], { token: 't' });
    await vi.advanceTimersByTimeAsync(0);
    expect(work.started).toEqual([candidate('slow1.jpg').uri]);
    expect(statStarted).toEqual([candidate('f1.pdf', 'file').uri, candidate('f2.pdf', 'file').uri]);

    statReleases.get(candidate('f1.pdf', 'file').uri)!();
    await vi.advanceTimersByTimeAsync(0);
    expect(statStarted).toEqual([
      candidate('f1.pdf', 'file').uri,
      candidate('f2.pdf', 'file').uri,
      candidate('f3.pdf', 'file').uri,
    ]);
    expect(gate.inFlight()).toEqual(['f1.pdf']);

    statReleases.get(candidate('f2.pdf', 'file').uri)!();
    statReleases.get(candidate('f3.pdf', 'file').uri)!();
    await vi.advanceTimersByTimeAsync(0);
    expect(gate.inFlight()).toEqual(['f1.pdf', 'f2.pdf', 'f3.pdf']);
    gate.inFlight().forEach(gate.release);
    work.releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    work.releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    gate.inFlight().forEach(gate.release);
    expect(await controller.waitForIdle()).toEqual({ failedCount: 0 });
  });

  it('skips cancelled waiters across controllers and holds the slot until a cancelled render settles', async () => {
    const work = imageWork();
    const first = createMobileLocalAttachmentUploadController(makeDeps({ preprocess: work.preprocess }).deps);
    const { deps, uploaded } = makeDeps({ preprocess: work.preprocess });
    const second = createMobileLocalAttachmentUploadController(deps);
    first.enqueue([candidate('running.jpg')], { token: 't' });
    second.enqueue([candidate('cancel.jpg'), candidate('keep.jpg')], { token: 't' });
    await vi.advanceTimersByTimeAsync(0);
    second.remove(second.claimableTasks()[0].localId);
    first.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(work.started).toEqual([candidate('running.jpg').uri]);
    work.releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(work.started).toEqual([candidate('running.jpg').uri, candidate('keep.jpg').uri]);
    work.releases.shift()!();
    await second.waitForIdle();
    expect(uploaded.map(item => item.candidate.name)).toEqual(['keep.jpg']);
  });

  it('drops queued image work when a disposed picker loses its pending handoff', async () => {
    const work = imageWork();
    const holder = createMobileLocalAttachmentUploadController(makeDeps({ preprocess: work.preprocess }).deps);
    holder.enqueue([candidate('busy.jpg')], { token: 't' });
    const gate = gatedUpload();
    const preprocess = vi.fn(work.preprocess);
    const picker = createMobileLocalAttachmentUploadController(makeDeps({ preprocess, upload: gate.upload }).deps);
    picker.enqueue([
      ...['a.jpg', 'b.jpg', 'c.jpg'].map(name => ({ ...candidate(name), skipPreprocess: true })),
      candidate('queued.jpg'),
    ], { token: 't' });
    await vi.advanceTimersByTimeAsync(0);
    expect(gate.inFlight()).toHaveLength(3);
    const handoff = picker.beginHandoff();
    const preparing = handoff.prepare().catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(preprocess).toHaveBeenCalledOnce();
    const signal = preprocess.mock.calls[0][1].signal;
    picker.dispose();
    expect(signal?.aborted).toBe(false);
    handoff.release(false);
    gate.inFlight().forEach(gate.release);
    work.releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(work.started).toEqual([candidate('busy.jpg').uri]);
    expect(await preparing).toEqual(new Error(i18n.t('composer.upload.cancelled')));
    await holder.waitForIdle();
  });

  it('does not start a retry or an expired waiter on top of a timed-out native render', async () => {
    const work = imageWork();
    const { deps, uploaded, failed } = makeDeps({ preprocess: work.preprocess });
    const picker = createMobileLocalAttachmentUploadController(deps);
    picker.enqueue([candidate('a.jpg'), candidate('expired.jpg')], { token: 't' });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(await picker.waitForIdle()).toEqual({ failedCount: 2 });
    expect(failed).toEqual(Array.from({ length: 2 }, () => new Error(i18n.t('composer.upload.timeout'))));
    picker.retry(picker.claimableTasks()[0].localId, { token: 'new' });
    await vi.advanceTimersByTimeAsync(0);
    expect(work.started).toHaveLength(1);
    work.releases.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(work.started).toEqual([candidate('a.jpg').uri, candidate('a.jpg').uri]);
    work.releases.shift()!();
    expect(await picker.waitForIdle()).toEqual({ failedCount: 1 });
    expect(uploaded).toHaveLength(1);
    picker.dispose();
  });

  it('shares the slot with HEIC and paste conversion, releases on failure and allows retry', async () => {
    const work = imageWork();
    const convert = vi.fn().mockRejectedValueOnce(new Error('bad image')).mockResolvedValueOnce('file:///fixed.jpg');
    const photo = buildMobileImageAttachmentCandidate({ uri: 'file:///a.heic' }, 0, { convertToJpeg: convert });
    const { deps, uploaded } = makeDeps({ preprocess: work.preprocess });
    const picker = createMobileLocalAttachmentUploadController(deps);
    picker.enqueue([candidate('large.jpg'), { kind: 'image', ...photo }], { token: 't' });
    await vi.advanceTimersByTimeAsync(0);
    const pasted = vi.fn().mockResolvedValue('file:///paste.jpg');
    const paste = resolvePastedImageAsset('file:///paste.heic', 0, { convertToJpeg: pasted });
    expect(convert).not.toHaveBeenCalled();
    expect(pasted).not.toHaveBeenCalled();
    work.releases.shift()!();
    await paste;
    expect(await picker.waitForIdle()).toEqual({ failedCount: 1 });
    picker.retry(picker.claimableTasks()[0].localId, { token: 'new' });
    expect(await picker.waitForIdle()).toEqual({ failedCount: 0 });
    expect(convert).toHaveBeenCalledTimes(2);
    expect(uploaded.map(item => item.uploadedUri)).toContain('file:///fixed.jpg');
    expect(work.started).toHaveLength(1);
  });

  it('keeps iOS renders concurrent', async () => {
    vi.stubEnv('EXPO_OS', 'ios');
    const work = imageWork();
    const picker = createMobileLocalAttachmentUploadController(makeDeps({ preprocess: work.preprocess }).deps);
    picker.enqueue(['a.jpg', 'b.jpg', 'c.jpg'].map(name => candidate(name)), { token: 't' });
    await vi.advanceTimersByTimeAsync(0);
    expect(work.started).toHaveLength(2);
    work.releases.splice(0).forEach(release => release());
    await vi.advanceTimersByTimeAsync(0);
    expect(work.started).toHaveLength(3);
    work.releases.splice(0).forEach(release => release());
    expect(await picker.waitForIdle()).toEqual({ failedCount: 0 });
  });
});
