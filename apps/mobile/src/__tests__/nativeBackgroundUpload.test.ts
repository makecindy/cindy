import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configureNativeBackgroundUploadRuntime,
  createNativeBackgroundUploadAdapter,
  type NativeBackgroundUploadModule,
  type NativeBackgroundUploadOutcome,
  type NativeBackgroundUploadProgressEvent,
} from '@/session/nativeBackgroundUpload';
import { uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';
import { parseAttachmentOssRef } from '@/session/attachmentOssRef';
import { createChatServerUpload } from '@/chat/chatServerUpload';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { i18n } from '@/i18n';

function createMockNativeModule() {
  const progressListeners = new Set<(event: NativeBackgroundUploadProgressEvent) => void>();
  const completeListeners = new Set<(event: NativeBackgroundUploadOutcome) => void>();
  const startUpload = vi.fn<NonNullable<NativeBackgroundUploadModule['startUpload']>>(async (options) => ({
    transferId: options.transferId,
    status: 200,
  }));
  const getUploadResult = vi.fn<NonNullable<NativeBackgroundUploadModule['getUploadResult']>>(async (transferId) => ({
    state: 'unknown' as const,
    transferId,
  }));
  const attachUpload = vi.fn<NonNullable<NativeBackgroundUploadModule['attachUpload']>>(async () => null);
  const cancelUpload = vi.fn<NonNullable<NativeBackgroundUploadModule['cancelUpload']>>(async () => undefined);
  const acknowledgeUpload = vi.fn<NonNullable<NativeBackgroundUploadModule['acknowledgeUpload']>>(async () => undefined);
  const listActiveUploadIds = vi.fn<NonNullable<NativeBackgroundUploadModule['listActiveUploadIds']>>(async () => []);
  const finishBackgroundEvents = vi.fn<NonNullable<NativeBackgroundUploadModule['finishBackgroundEvents']>>(async () => undefined);

  const module: NativeBackgroundUploadModule = {
    startUpload,
    getUploadResult,
    attachUpload,
    cancelUpload,
    acknowledgeUpload,
    listActiveUploadIds,
    finishBackgroundEvents,
    addListener: ((eventName: 'onUploadProgress' | 'onUploadComplete', listener: (event: any) => void) => {
      if (eventName === 'onUploadProgress') {
        progressListeners.add(listener);
        return { remove: () => { progressListeners.delete(listener); } };
      }
      completeListeners.add(listener);
      return { remove: () => { completeListeners.delete(listener); } };
    }) as NativeBackgroundUploadModule['addListener'],
  };

  return {
    module,
    startUpload,
    getUploadResult,
    attachUpload,
    cancelUpload,
    acknowledgeUpload,
    listActiveUploadIds,
    finishBackgroundEvents,
    emitProgress: (event: NativeBackgroundUploadProgressEvent) => {
      for (const listener of progressListeners) listener(event);
    },
    emitComplete: (event: NativeBackgroundUploadOutcome) => {
      for (const listener of completeListeners) listener(event);
    },
  };
}

afterEach(() => {
  configureNativeBackgroundUploadRuntime({ platform: 'unknown', native: null });
  vi.useRealTimers();
});

describe('nativeBackgroundUpload adapter', () => {
  it.each(['start', 'attach'])('stops waiting for %s on abort even if the native completion arrives after retry', async mode => {
    vi.useFakeTimers();
    const mock = createMockNativeModule();
    let complete!: (outcome: NativeBackgroundUploadOutcome) => void;
    const pending = new Promise<NativeBackgroundUploadOutcome>(resolve => { complete = resolve; });
    if (mode === 'start') mock.startUpload.mockReturnValueOnce(pending);
    else mock.attachUpload.mockReturnValueOnce(pending);
    const adapter = createNativeBackgroundUploadAdapter({ platform: 'ios', native: mock.module });
    const controller = new AbortController();
    const onProgress = vi.fn();
    const opts = { signal: controller.signal, onProgress, transferId: 'video', persistResult: true };
    const url = 'https://upload.example.invalid/video';
    const file = 'file:///video.mp4';
    const upload = mode === 'start' ? adapter.uploadFile(url, file, {}, opts) : adapter.attachUpload('video', opts);
    const settled = vi.fn();
    void upload.then(settled, settled);
    const event = { transferId: 'video', totalBytesSent: 90 * 2 ** 20, totalBytesExpectedToSend: 225 * 2 ** 20 };
    mock.emitProgress(event);
    controller.abort();
    controller.abort();
    mock.emitProgress({ ...event, totalBytesSent: event.totalBytesExpectedToSend });
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.cancelUpload).toHaveBeenCalledExactlyOnceWith('video');
    expect(settled).toHaveBeenCalledExactlyOnceWith(new Error('UPLOAD_CANCELLED'));
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(event.totalBytesSent, event.totalBytesExpectedToSend);
    await expect(adapter.uploadFile(url, file, {}, { transferId: 'retry' })).resolves.toEqual({ status: 200 });
    complete({ transferId: 'video', status: 200 });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(mock.acknowledgeUpload).not.toHaveBeenCalledWith('video');
  });

  it('releases a timed out Android chunk while another file continues through a late native failure', async () => {
    vi.useFakeTimers();
    const mock = createMockNativeModule();
    const cleanup = vi.fn(async () => {});
    const adapter = createNativeBackgroundUploadAdapter({
      platform: 'android', native: mock.module, generateId: () => 'chunk',
      writeTempBytes: async () => ({ uri: 'file:///chunk', cleanup }),
    });
    let fail!: (error: Error) => void;
    let finish!: (outcome: NativeBackgroundUploadOutcome) => void;
    mock.startUpload.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    mock.startUpload.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    mock.cancelUpload.mockRejectedValueOnce(new Error('NATIVE_UNAVAILABLE'));
    const url = 'https://upload.example.invalid/video';
    const chunk = adapter.uploadBytes(url, new Uint8Array([1]), {}, { timeoutMs: 5_000 });
    const rejected = expect(chunk).rejects.toThrow('UPLOAD_CANCELLED');
    await vi.advanceTimersByTimeAsync(0);
    const onProgress = vi.fn();
    const sibling = adapter.uploadFile(url, 'file:///other', {}, { transferId: 'other', onProgress });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(cleanup).toHaveBeenCalledOnce();
    await rejected;
    expect(mock.cancelUpload).toHaveBeenCalledExactlyOnceWith('chunk');
    fail(new Error('LATE_FAILURE'));
    mock.emitProgress({ transferId: 'other', totalBytesSent: 60, totalBytesExpectedToSend: 100 });
    finish({ transferId: 'other', status: 200 });
    await expect(sibling).resolves.toEqual({ status: 200 });
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(60, 100);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('reads localized notification text for both file and encrypted chunk uploads', async () => {
    const mock = createMockNativeModule();
    const adapter = createNativeBackgroundUploadAdapter({
      platform: 'android',
      native: mock.module,
      getNotificationText: () => i18n.t('session.new.slowSend.uploading'),
      writeTempBytes: async () => ({ uri: 'file:///chunk', cleanup: async () => {} }),
    });
    const language = i18n.language;
    try {
      await i18n.changeLanguage('en');
      await adapter.uploadFile('https://upload.example.invalid/put', 'file:///photo', {});
      await i18n.changeLanguage('ja');
      await adapter.uploadBytes('https://upload.example.invalid/put', new Uint8Array([1]), {});
      expect(mock.startUpload).toHaveBeenNthCalledWith(1, expect.objectContaining({ notificationText: 'Uploading attachments…' }));
      expect(mock.startUpload).toHaveBeenNthCalledWith(2, expect.objectContaining({ notificationText: '添付ファイルをアップロード中…' }));
    } finally {
      await i18n.changeLanguage(language);
    }
  });

  it.each(['ios', 'android'] as const)('detects capability on %s and degrades on old binary without startUpload', (platform) => {
    const mock = createMockNativeModule();
    expect(createNativeBackgroundUploadAdapter({ platform, native: mock.module }).isSupported()).toBe(true);
    expect(createNativeBackgroundUploadAdapter({ platform, native: {} }).isSupported()).toBe(false);
    expect(createNativeBackgroundUploadAdapter({ platform, native: null }).isSupported()).toBe(false);
    expect(createNativeBackgroundUploadAdapter({ platform: 'web', native: mock.module }).isSupported()).toBe(false);
  });

  it('forwards progress events, acknowledges non-persisted transfers, and cancels on abort', async () => {
    const mock = createMockNativeModule();
    let resolveUpload!: (outcome: NativeBackgroundUploadOutcome) => void;
    mock.startUpload.mockImplementationOnce(() => new Promise((resolve) => { resolveUpload = resolve; }));

    const adapter = createNativeBackgroundUploadAdapter({
      platform: 'ios',
      native: mock.module,
      generateId: () => 'tx-1',
    });
    const seenProgress: number[] = [];
    const uploadPromise = adapter.uploadFile(
      'https://oss.example.invalid/put',
      'file:///photo.jpg',
      { 'Content-Type': 'image/jpeg' },
      { onProgress: (bytes) => seenProgress.push(bytes) },
    );
    await Promise.resolve();
    mock.emitProgress({ transferId: 'tx-1', totalBytesSent: 512, totalBytesExpectedToSend: 1024 });
    mock.emitProgress({ transferId: 'tx-1', totalBytesSent: 1024, totalBytesExpectedToSend: 1024 });
    resolveUpload({ transferId: 'tx-1', status: 200 });

    expect(await uploadPromise).toEqual({ status: 200 });
    expect(seenProgress).toEqual([512, 1024]);
    expect(mock.acknowledgeUpload).toHaveBeenCalledWith('tx-1');

    let resolveCancelled!: (outcome: NativeBackgroundUploadOutcome) => void;
    mock.startUpload.mockImplementationOnce(() => new Promise((resolve) => { resolveCancelled = resolve; }));
    const controller = new AbortController();
    const cancelledPromise = adapter.uploadFile(
      'https://oss.example.invalid/put',
      'file:///photo.jpg',
      { 'Content-Type': 'image/jpeg' },
      { transferId: 'tx-2', signal: controller.signal, persistResult: true },
    );
    await Promise.resolve();
    controller.abort();
    expect(mock.cancelUpload).toHaveBeenCalledWith('tx-2');
    resolveCancelled({ transferId: 'tx-2', status: 0, errorCode: 'UPLOAD_CANCELLED', errorMessage: 'Upload cancelled' });
    await expect(cancelledPromise).rejects.toThrow('UPLOAD_CANCELLED');
    expect(mock.acknowledgeUpload).not.toHaveBeenCalledWith('tx-2');
  });

  it('pauses JS timeout while app is backgrounded during uploadBytes and cleans up temp file', async () => {
    vi.useFakeTimers();
    const mock = createMockNativeModule();
    let resolveUpload!: (outcome: NativeBackgroundUploadOutcome) => void;
    mock.startUpload.mockImplementationOnce(() => new Promise((resolve) => { resolveUpload = resolve; }));

    let appState = 'active';
    const listeners = new Set<(state: string) => void>();
    const cleanup = vi.fn(async () => undefined);
    const adapter = createNativeBackgroundUploadAdapter({
      platform: 'android',
      native: mock.module,
      getAppState: () => appState,
      addAppStateListener: (listener) => {
        listeners.add(listener);
        return { remove: () => { listeners.delete(listener); } };
      },
      writeTempBytes: async () => ({ uri: 'file:///cache/chunk.bin', cleanup }),
      generateId: () => 'chunk-1',
    });

    const uploadPromise = adapter.uploadBytes(
      'https://oss.example.invalid/direct',
      new Uint8Array([1, 2, 3, 4]),
      { 'Content-Type': 'application/octet-stream' },
      { timeoutMs: 5_000, disableRedirects: true },
    );
    await vi.advanceTimersByTimeAsync(2_000);
    appState = 'background';
    for (const listener of listeners) listener('background');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.cancelUpload).not.toHaveBeenCalled();

    resolveUpload({ transferId: 'chunk-1', status: 200 });
    expect(await uploadPromise).toEqual({ status: 200 });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(mock.startUpload).toHaveBeenCalledWith(expect.objectContaining({
      transferId: 'chunk-1',
      fileUri: 'file:///cache/chunk.bin',
      disableRedirects: true,
    }));
  });

  it.each([false, true])('retains the OSS receipt for the slot writer (recovered=%s)', async recovered => {
    setMobileAuthOwner('alice', 'cn');
    const mock = createMockNativeModule();
    mock.getUploadResult.mockResolvedValueOnce({
      state: 'completed',
      transferId: 'oss-bg-1',
      status: 200,
    });
    configureNativeBackgroundUploadRuntime({ platform: 'ios', native: mock.module });

    const apiFetch = vi.fn(async () => ({ putUrl: 'https://oss.example.invalid/put', key: 'mobile-uploads/recovered.jpg' }));
    const onPendingTransfer = vi.fn();
    const attachment = await uploadMobileAttachmentFromFile(
      { name: 'photo.jpg', size: 4, mimeType: 'image/jpeg' },
      'file:///photo.jpg',
      {
        token: 'tok',
        pendingTransfer: recovered ? {
          transferId: 'oss-bg-1',
          kind: 'oss',
          key: 'mobile-uploads/recovered.jpg',
          sha256: 'a'.repeat(64),
          mimeType: 'image/jpeg',
        } : undefined,
        onPendingTransfer,
        deps: {
          apiFetch: apiFetch as never,
          snapshotFile: async (uri) => ({ uri, size: 4 }),
          readFileChunk: async () => 'AQIDBA==',
          retainImage: async () => undefined,
        },
      },
    );

    expect(apiFetch).toHaveBeenCalledTimes(recovered ? 0 : 1);
    expect(mock.startUpload).toHaveBeenCalledTimes(recovered ? 0 : 1);
    expect(mock.acknowledgeUpload).not.toHaveBeenCalled();
    if (recovered) expect(onPendingTransfer).not.toHaveBeenCalled();
    else expect(onPendingTransfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      transferId: mock.startUpload.mock.calls[0]![0].transferId,
      key: 'mobile-uploads/recovered.jpg',
    }));
    expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe('mobile-uploads/recovered.jpg');
  });

  it('resets byte progress when a restored background upload needs a new PUT', async () => {
    setMobileAuthOwner('alice', 'cn');
    const mock = createMockNativeModule();
    mock.getUploadResult.mockResolvedValueOnce({ state: 'active', transferId: 'old' });
    mock.attachUpload.mockImplementationOnce(async transferId => {
      mock.emitProgress({ transferId, totalBytesSent: 3, totalBytesExpectedToSend: 4 });
      return null;
    });
    mock.startUpload.mockImplementationOnce(async ({ transferId }) => {
      mock.emitProgress({ transferId, totalBytesSent: 1, totalBytesExpectedToSend: 4 });
      return { transferId, status: 200 };
    });
    configureNativeBackgroundUploadRuntime({ platform: 'ios', native: mock.module });
    const previous = vi.fn();
    const retry = vi.fn();
    await uploadMobileAttachmentFromFile({ name: 'clip.mp4', size: 4, mimeType: 'video/mp4' }, 'file:///clip.mp4', {
      token: 'tok',
      pendingTransfer: { transferId: 'old', kind: 'oss', key: 'mobile-uploads/clip.mp4', sha256: 'a'.repeat(64), mimeType: 'video/mp4' },
      onProgress: previous, restartProgress: () => retry, onPendingTransfer: vi.fn(),
      deps: {
        apiFetch: vi.fn(async () => ({ putUrl: 'https://oss.example.invalid/put', key: 'mobile-uploads/clip.mp4' })) as never,
        snapshotFile: async uri => ({ uri, size: 4 }),
        readFileChunk: async () => 'AQIDBA==',
      },
    });
    expect(previous).toHaveBeenCalledExactlyOnceWith(3, 4);
    expect(retry).toHaveBeenCalledExactlyOnceWith(1, 4);
  });

  it('recovers completed Chat Server background upload by sealing directly without re-uploading', async () => {
    const mock = createMockNativeModule();
    mock.getUploadResult.mockResolvedValueOnce({
      state: 'completed',
      transferId: 'chat-bg-1',
      status: 200,
    });
    configureNativeBackgroundUploadRuntime({ platform: 'android', native: mock.module });

    const request = vi.fn(async () => ({}));
    const put = vi.fn(async () => undefined);
    const onPendingTransfer = vi.fn();
    const upload = createChatServerUpload({
      request: request as never,
      put,
      current: () => true,
      operationId: () => 'op-1',
    });

    const roomId = '11111111-1111-4111-8111-111111111111';
    const mediaId = '22222222-2222-4222-8222-222222222222';
    const result = await upload(
      roomId,
      { name: 'photo.jpg', size: 128, mimeType: 'image/jpeg' },
      'file:///photo.jpg',
      undefined,
      {
        pendingTransfer: {
          transferId: 'chat-bg-1',
          kind: 'chat',
          mediaId,
          roomId,
          mimeType: 'image/jpeg',
        },
        onPendingTransfer,
      },
    );

    expect(put).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `/conversations/${roomId}/media/${mediaId}/complete`,
      'POST',
      { operationId: `seal:${mediaId}` },
    );
    expect(mock.acknowledgeUpload).not.toHaveBeenCalled();
    expect(onPendingTransfer).not.toHaveBeenCalled();
    expect(result.id).toBe(mediaId);
  });
});
