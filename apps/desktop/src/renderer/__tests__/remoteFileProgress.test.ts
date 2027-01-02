import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadRemoteChatEntry, fetchChatFileWithToasts, openRemoteChatFile } from '../lib/remoteFileOpen';
import { getToastSnapshot, toast } from '../lib/toast';
import { getFileTransferToasts } from '../lib/fileTransferToasts';
import messages from '../i18n/locales/en/common.json';
import {
  createDownloadProgressTracker,
  createFileTransferProgressValues,
  observeFileTransferProgress,
} from '../lib/fileTransferProgress';

vi.mock('@/i18n', () => ({
  i18n: {
    t: (key: string, values: Record<string, unknown> = {}) => {
      const text =
        messages.chat.remoteFile[key.split('.').at(-1)! as keyof typeof messages.chat.remoteFile];
      return (text ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name]));
    },
  },
}));

type Progress = Parameters<
  Parameters<Window['electronAPI']['fileBrowser']['onTransferProgress']>[0]
>[0];
const origin = { kind: 'device' as const, deviceId: 'remote-computer' };
const workdir = '/remote/project';
const absPath = `${workdir}/file.zip`;
const listeners = new Set<(e: Progress) => void>();
const chatFetch = vi.fn();
const chatDownload = vi.fn();
const chatCancel = vi.fn();
const showItemInFolder = vi.fn();
const openPath = vi.fn();
const success = { ok: true as const, cachePath: '/cache/file.zip', stale: false, size: 4096 };

function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function emit(
  requestId: string,
  received: number,
  total = 4096,
  phase: Progress['phase'] = 'download',
) {
  for (const listener of listeners)
    listener({ requestId, workdir, relPath: absPath, received, total, phase });
}

const active = () => [...getFileTransferToasts(), ...getToastSnapshot().filter((item) => !item.exiting)];

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
  chatFetch.mockReset();
  chatDownload.mockReset();
  chatCancel.mockReset().mockResolvedValue(undefined);
  showItemInFolder.mockReset().mockResolvedValue({ success: true });
  openPath.mockReset().mockResolvedValue({ success: true });
  vi.stubGlobal('window', {
    electronAPI: {
      fileBrowser: {
        chatFetch,
        chatDownload,
        chatCancel,
        onTransferProgress: (listener: (e: Progress) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      showItemInFolder,
      openPath,
    },
  });
});

afterEach(() => {
  toast.dismissAll();
  vi.runAllTimers();
  listeners.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('remote file transfer toasts', () => {
  describe.each([origin, { kind: 'ssh' as const, remoteHostId: 'ssh-host' }])(
    'default application safety (%j)',
    (remote) => {
      it.each(['/remote/file.js', '/remote/file.bat', 'C:\\remote\\file.PS1', '/remote/file.terminal', '/remote/file.webloc', '/remote/file.exe.'])(
        'downloads dangerous file %s without opening it',
        async (path) => {
          chatDownload.mockResolvedValue({ ok: true, path: '/downloads/file', stale: false, skipped: 0 });
          await openRemoteChatFile(remote, workdir, path);
          expect(chatFetch).not.toHaveBeenCalled();
          expect(chatDownload).toHaveBeenCalledWith(expect.objectContaining({ origin: remote, absPath: path }));
          expect(showItemInFolder).toHaveBeenCalledTimes(1);
          expect(openPath).not.toHaveBeenCalled();
        },
      );

      it('opens only a safe cache path after successful fetch', async () => {
        chatFetch.mockResolvedValue(success);
        await openRemoteChatFile(remote, workdir, absPath);
        expect(openPath).toHaveBeenCalledWith(success.cachePath);
        expect(chatDownload).not.toHaveBeenCalled();
      });

      it('also refuses an executable cache path for a safe original name', async () => {
        chatFetch.mockResolvedValue({ ...success, cachePath: '/cache/payload.js' });
        chatDownload.mockResolvedValue({ ok: true, path: '/downloads/file.zip', stale: false, skipped: 0 });
        await openRemoteChatFile(remote, workdir, absPath);
        expect(openPath).not.toHaveBeenCalled();
        expect(chatDownload).toHaveBeenCalledWith(expect.objectContaining({ absPath }));
      });

      it('does not open or download after fetch failure', async () => {
        chatFetch.mockRejectedValue(new Error('offline'));
        await openRemoteChatFile(remote, workdir, absPath);
        expect(openPath).not.toHaveBeenCalled();
        expect(chatDownload).not.toHaveBeenCalled();
      });

      it('does not open a late successful fetch after cancellation', async () => {
        const result = deferred<typeof success>();
        chatFetch.mockReturnValue(result.promise);
        const pending = openRemoteChatFile(remote, workdir, absPath);
        await vi.advanceTimersByTimeAsync(600);
        active()[0].action?.onClick();
        result.resolve(success);
        await pending;
        expect(openPath).not.toHaveBeenCalled();
        expect(chatDownload).not.toHaveBeenCalled();
        expect(listeners.size).toBe(0);
      });
    },
  );

  it('preview observers ignore other requests and stop immediately on unmount', () => {
    const a = vi.fn();
    const b = vi.fn();
    const first = observeFileTransferProgress(a);
    const second = observeFileTransferProgress(b);
    emit(first.requestId, 1024);
    expect(a).toHaveBeenLastCalledWith(expect.objectContaining({ received: 1024 }));
    expect(b).not.toHaveBeenCalled();
    first.dispose();
    first.dispose();
    emit(first.requestId, 2048);
    emit(second.requestId, 3072);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenLastCalledWith(expect.objectContaining({ received: 3072 }));
    second.dispose();
    expect(listeners.size).toBe(0);
  });

  it('resets speed when bytes fall within a sample window and clamps percentage', () => {
    const sample = createFileTransferProgressValues();
    sample({ received: 0, total: 4096 });
    vi.advanceTimersByTime(1000);
    expect(sample({ received: 2048, total: 4096 }).speed).toBe('2.0 KB/s');
    vi.advanceTimersByTime(100);
    sample({ received: 3072, total: 4096 });
    expect(sample({ received: 2500, total: 4096 }).speed).toBe('—');
    expect(sample({ received: 5000, total: 4096 }).percent).toBe(100);
    expect(sample({ received: 10, total: 0 }).percent).toBeUndefined();
  });

  it('measures only newly received bytes when a paused download resumes', () => {
    const track = createDownloadProgressTracker();
    expect(track({ received: 0, total: 10_000 })).toMatchObject({ phase: 'preparing', percent: 0 });
    vi.advanceTimersByTime(1000);
    expect(track({ received: 6000, total: 10_000 })).toMatchObject({
      phase: 'downloading', percent: 60, speedBps: 0, etaSeconds: null,
    });
    vi.advanceTimersByTime(1000);
    expect(track({ received: 7000, total: 10_000 })).toMatchObject({
      loaded: 7000, percent: 70, speedBps: 1000, etaSeconds: 3,
    });
  });

  it('keeps moving forward when a relayed file switches from upload to download', () => {
    const track = createDownloadProgressTracker();
    track({ received: 1000, total: 10_000, phase: 'upload' });
    vi.advanceTimersByTime(1000);
    expect(track({ received: 2000, total: 10_000, phase: 'upload' })).toMatchObject({
      loaded: 1000, percent: 10, etaSeconds: 18,
    });
    expect(track({ received: 10_000, total: 10_000, phase: 'upload' }).percent).toBe(50);
    expect(track({ received: 0, total: 10_000, phase: 'download' })).toMatchObject({
      phase: 'downloading', loaded: 5000, percent: 50,
    });
    expect(track({ received: 5000, total: 10_000, phase: 'download' }).percent).toBe(75);
  });

  it('keeps cache hits silent and removes the progress subscription', async () => {
    chatFetch.mockResolvedValue(success);
    await expect(fetchChatFileWithToasts(origin, workdir, absPath)).resolves.toBe(
      success.cachePath,
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(active()).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  it('shows a persistent spinner, updates percentage and measured speed in place, and dismisses on success', async () => {
    const result = deferred<typeof success>();
    chatFetch.mockReturnValue(result.promise);
    const pending = fetchChatFileWithToasts(origin, workdir, absPath);
    const { requestId } = chatFetch.mock.calls[0][0];
    emit(requestId, 0);
    await vi.advanceTimersByTimeAsync(600);
    const first = active()[0];
    expect(first).toMatchObject({ variant: 'loading', duration: 0 });
    expect(first.message).toBe(messages.chat.remoteFile.fetching);
    await vi.advanceTimersByTimeAsync(400);
    emit(requestId, 2048);
    expect(active()[0]).toMatchObject({ id: first.id, message: 'Downloading… 50% · 2.0 KB/s' });
    result.resolve(success);
    await pending;
    expect(active()).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  it('restores preparation during peer fallback and resumes real download progress', async () => {
    const result = deferred<typeof success>();
    chatFetch.mockReturnValue(result.promise);
    const pending = fetchChatFileWithToasts(origin, workdir, absPath);
    const { requestId } = chatFetch.mock.calls[0][0];
    const preview = vi.fn();
    const observer = observeFileTransferProgress(preview);
    for (const id of [requestId, observer.requestId]) emit(id, 2048);
    await vi.advanceTimersByTimeAsync(600);
    expect(active()[0].message).toContain('50%');
    for (const id of [requestId, observer.requestId]) emit(id, 0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(active()[0]).toMatchObject({
      variant: 'loading',
      message: messages.chat.remoteFile.fetching,
    });
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ received: 0 }));
    expect(createFileTransferProgressValues()({ received: 0, total: 4096 }).preparing).toBe(true);
    for (const id of [requestId, observer.requestId]) emit(id, 1024);
    expect(active()[0].message).toContain('25%');
    expect(preview.mock.lastCall?.[0]).toMatchObject({ received: 1024 });
    observer.dispose();
    result.resolve(success);
    await pending;
    expect(active()).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  it('isolates concurrent requests for the same path on different computers', async () => {
    const a = deferred<typeof success>();
    const b = deferred<typeof success>();
    chatFetch.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const first = fetchChatFileWithToasts(origin, workdir, absPath);
    const second = fetchChatFileWithToasts(
      { kind: 'device', deviceId: 'another-computer' },
      workdir,
      absPath,
    );
    const idA = chatFetch.mock.calls[0][0].requestId;
    const idB = chatFetch.mock.calls[1][0].requestId;
    expect(idA).not.toBe(idB);
    emit(idA, 1024);
    emit(idB, 3072);
    emit('unrelated', 4096);
    await vi.advanceTimersByTimeAsync(600);
    expect(
      active()
        .map((item) => item.message)
        .sort(),
    ).toEqual(['Downloading… 25% · —', 'Downloading… 75% · —']);
    a.resolve(success);
    b.resolve(success);
    await Promise.all([first, second]);
  });

  it('clears the spinner and listener after an IPC failure', async () => {
    const result = deferred<typeof success>();
    chatFetch.mockReturnValue(result.promise);
    const pending = fetchChatFileWithToasts(origin, workdir, absPath);
    await vi.advanceTimersByTimeAsync(600);
    result.reject(new Error('offline'));
    await expect(pending).resolves.toBeNull();
    expect(active()).toHaveLength(1);
    expect(active()[0].variant).toBe('error');
    expect(listeners.size).toBe(0);
  });

  it('keeps more than three downloads visible and cancels only the selected request', async () => {
    const results = Array.from({ length: 4 }, () => deferred<typeof success>());
    results.forEach((result) => chatFetch.mockReturnValueOnce(result.promise));
    const pending = results.map((_, index) => fetchChatFileWithToasts(origin, workdir, `${workdir}/${index}.zip`));
    await vi.advanceTimersByTimeAsync(600);
    const shown = getFileTransferToasts();
    expect(shown.map((item) => item.name)).toEqual(['0.zip', '1.zip', '2.zip', '3.zip']);
    expect(getToastSnapshot().filter((item) => !item.exiting)).toEqual([]);
    const cancelled = shown[1];
    cancelled.action!.onClick();
    cancelled.action!.onClick();
    expect(chatCancel).toHaveBeenCalledExactlyOnceWith(cancelled.id);
    emit(cancelled.id, 4096);
    emit(shown[3].id, 3072);
    expect(getFileTransferToasts().map((item) => item.name)).toEqual(['0.zip', '2.zip', '3.zip']);
    expect(getFileTransferToasts()[2].message).toContain('75%');
    results.forEach((result) => result.resolve(success));
    expect(await Promise.all(pending)).toEqual([success.cachePath, null, success.cachePath, success.cachePath]);
    expect(getFileTransferToasts()).toEqual([]);
    expect(listeners.size).toBe(0);
    shown[0].action!.onClick();
    expect(chatCancel).toHaveBeenCalledTimes(1);
  });

  it('keeps stale-copy warnings separate from loading', async () => {
    chatFetch.mockResolvedValue({ ...success, stale: true });
    await fetchChatFileWithToasts(origin, workdir, absPath);
    expect(active()[0]).toMatchObject({
      variant: 'warning',
      message: messages.chat.remoteFile.staleCopy,
    });
  });

  it('shows unknown totals as bytes, resets speed between phases, and keeps packing/extraction distinct', async () => {
    const result = deferred<{ ok: true; path: string; stale: boolean; skipped: number }>();
    chatDownload.mockReturnValue(result.promise);
    const pending = downloadRemoteChatEntry(origin, workdir, absPath);
    const { requestId } = chatDownload.mock.calls[0][0];
    emit(requestId, 1024, 0, 'pack');
    await vi.advanceTimersByTimeAsync(600);
    expect(active()[0].message).toBe('Remote computer is packing… 1.0 KB packed');
    emit(requestId, 0, 4096, 'upload');
    await vi.advanceTimersByTimeAsync(1000);
    emit(requestId, 2048, 4096, 'upload');
    expect(active()[0].message).toBe('Remote computer is uploading… 50% · 2.0 KB/s');
    emit(requestId, 0, 0);
    expect(active()[0].message).toBe(messages.chat.remoteFile.fetching);
    await vi.advanceTimersByTimeAsync(1000);
    emit(requestId, 1024, 0);
    expect(active()[0].message).toBe('Downloading… 1.0 KB · 1.0 KB/s');
    emit(requestId, 0, 0, 'extract');
    expect(active()[0].message).toBe('Unpacking…');
    result.resolve({ ok: true, path: '/downloads/file.zip', stale: false, skipped: 0 });
    await pending;
    expect(active()).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  it('cancels a fetch from the progress toast without a failure toast or follow-up action', async () => {
    const result = deferred<{ ok: false; code: 'FETCH_FAILED' }>();
    chatFetch.mockReturnValue(result.promise);
    const pending = fetchChatFileWithToasts(origin, workdir, absPath);
    const { requestId } = chatFetch.mock.calls[0][0];
    await vi.advanceTimersByTimeAsync(600);
    expect(active()[0].action?.label).toBe(messages.chat.remoteFile.cancelTransfer);
    active()[0].action!.onClick();
    expect(chatCancel).toHaveBeenCalledWith(requestId);
    result.resolve({ ok: false, code: 'FETCH_FAILED' });
    await expect(pending).resolves.toBeNull();
    expect(active().filter((item) => item.variant === 'error')).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  it('does not reveal a download that finished after the user cancelled', async () => {
    const result = deferred<{ ok: true; path: string; stale: boolean; skipped: number }>();
    chatDownload.mockReturnValue(result.promise);
    const pending = downloadRemoteChatEntry(origin, workdir, absPath);
    const { requestId } = chatDownload.mock.calls[0][0];
    emit(requestId, 2048);
    await vi.advanceTimersByTimeAsync(600);
    active()[0].action!.onClick();
    expect(chatCancel).toHaveBeenCalledWith(requestId);
    result.resolve({ ok: true, path: '/downloads/file.zip', stale: false, skipped: 0 });
    await pending;
    expect(showItemInFolder).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });
});
