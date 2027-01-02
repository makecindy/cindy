// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

const requestUpdateBannerReveal = vi.hoisted(() => vi.fn());
const requestUpdateStatusSync = vi.hoisted(() => vi.fn());

vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('@/hooks/useUpdateBannerDismiss', () => ({ requestUpdateBannerReveal }));
vi.mock('@/hooks/updateStatusSync', () => ({ requestUpdateStatusSync }));

import { checkForUpdateWithToast } from '../checkForUpdateWithToast';

type StatusListener = (payload: {
  status: string;
  version?: string;
  downloadingVersion?: string;
  progress?: number;
}) => void;

const translate = (key: string, options?: { version?: string }) =>
  options?.version ? `${key}:${options.version}` : key;

describe('checkForUpdateWithToast', () => {
  let listeners: Set<StatusListener>;
  let checkForUpdate: ReturnType<typeof vi.fn>;
  let relaunchToUpdate: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    listeners = new Set();
    checkForUpdate = vi.fn();
    relaunchToUpdate = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      appVersion: '0.1.190',
      checkForUpdate,
      relaunchToUpdate,
      onUpdateStatus: (cb: StatusListener) => {
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
    };
  });

  afterEach(() => {
    Reflect.deleteProperty(window, 'electronAPI');
  });

  const emitStatus = (payload: {
    status: string;
    version?: string;
    downloadingVersion?: string;
    progress?: number;
  }) => {
    listeners.forEach((cb) => cb(payload));
  };

  it('announces background download immediately on status transition without waiting for download completion or relaunching', async () => {
    let resolveCheck!: (value: { result: string }) => void;
    checkForUpdate.mockImplementation(
      () => new Promise<{ result: string }>((resolve) => {
        resolveCheck = resolve;
      }),
    );

    const onDownloading = vi.fn();
    const pending = checkForUpdateWithToast(translate, { onDownloading });

    emitStatus({ status: 'checking' });
    expect(toast.info).not.toHaveBeenCalled();

    emitStatus({ status: 'downloading', version: '0.1.192', progress: 0 });
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(
      'titleBar.updateCheckToast.downloadingVersion:0.1.192',
      { duration: 4500 },
    );
    expect(requestUpdateBannerReveal).toHaveBeenCalledTimes(1);
    expect(onDownloading).toHaveBeenCalledExactlyOnceWith('0.1.192');

    emitStatus({ status: 'downloading', version: '0.1.192', progress: 50 });
    expect(toast.info).toHaveBeenCalledTimes(1);

    emitStatus({ status: 'ready', version: '0.1.192' });
    resolveCheck({ result: 'ready' });
    await pending;

    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      'titleBar.updateCheckToast.readyVersion:0.1.192',
      { duration: 4500 },
    );
    expect(requestUpdateBannerReveal).toHaveBeenCalledTimes(2);
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it('deduplicates concurrent clicks during manifest probe and allows re-notifying once downloading', async () => {
    let resolveFirst!: (value: { result: string }) => void;
    checkForUpdate.mockImplementationOnce(
      () => new Promise<{ result: string }>((resolve) => {
        resolveFirst = resolve;
      }),
    );

    const first = checkForUpdateWithToast(translate);
    const duplicate = checkForUpdateWithToast(translate);
    expect(duplicate).toBe(first);
    expect(checkForUpdate).toHaveBeenCalledTimes(1);

    emitStatus({ status: 'downloading', version: '0.1.193', progress: 5 });
    expect(toast.info).toHaveBeenCalledTimes(1);

    checkForUpdate.mockResolvedValueOnce({ result: 'downloading' });
    await checkForUpdateWithToast(translate, { version: '0.1.193' });
    expect(checkForUpdate).toHaveBeenCalledTimes(2);
    expect(toast.info).toHaveBeenCalledTimes(2);

    resolveFirst({ result: 'ready' });
    await first;
    expect(listeners.size).toBe(0);
  });

  it('shows already-latest success toast when idle', async () => {
    checkForUpdate.mockResolvedValueOnce({ result: 'idle' });
    await checkForUpdateWithToast(translate);

    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      'titleBar.updateCheckToast.alreadyLatest',
      { duration: 3000 },
    );
    expect(requestUpdateBannerReveal).not.toHaveBeenCalled();
  });

  it('handles pre-downloaded ready, failures, manual download, and rejected IPC cleanly', async () => {
    checkForUpdate.mockResolvedValueOnce({ result: 'ready' });
    await checkForUpdateWithToast(translate, { version: '0.1.194' });
    expect(toast.success).toHaveBeenCalledWith('titleBar.updateCheckToast.readyVersion:0.1.194', {
      duration: 4500,
    });
    expect(requestUpdateBannerReveal).toHaveBeenCalledTimes(1);

    checkForUpdate.mockResolvedValueOnce({ result: 'manifest_failed' });
    await checkForUpdateWithToast(translate);
    expect(toast.error).toHaveBeenCalledWith('titleBar.updateCheckToast.manifestFailed');

    checkForUpdate.mockResolvedValueOnce({ result: 'download_failed' });
    await checkForUpdateWithToast(translate);
    expect(toast.error).toHaveBeenCalledWith('titleBar.updateCheckToast.downloadFailed');

    checkForUpdate.mockResolvedValueOnce({ result: 'manual_download' });
    await checkForUpdateWithToast(translate);
    expect(toast.warning).toHaveBeenCalledWith('titleBar.updateCheckToast.manualDownload');

    checkForUpdate.mockRejectedValueOnce(new Error('ipc down'));
    await checkForUpdateWithToast(translate);
    expect(toast.error).toHaveBeenCalledWith('titleBar.updateCheckToast.manifestFailed');
    expect(requestUpdateStatusSync).toHaveBeenCalledTimes(5);
    expect(listeners.size).toBe(0);
  });

  it('uses versionless downloading copy during superseding instead of the previous ready version', async () => {
    let resolveCheck!: (value: { result: string }) => void;
    checkForUpdate.mockImplementation(
      () => new Promise<{ result: string }>((resolve) => {
        resolveCheck = resolve;
      }),
    );

    const onDownloading = vi.fn();
    const pending = checkForUpdateWithToast(translate, { onDownloading });

    emitStatus({ status: 'superseding', version: '0.1.192' });
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(
      'titleBar.updateCheckToast.downloading',
      { duration: 4500 },
    );
    expect(onDownloading).toHaveBeenCalledExactlyOnceWith(undefined);

    emitStatus({ status: 'ready', version: '0.1.193' });
    resolveCheck({ result: 'ready' });
    await pending;

    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      'titleBar.updateCheckToast.readyVersion:0.1.193',
      { duration: 4500 },
    );
    expect(requestUpdateStatusSync).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('describes a same-version Apple silicon patch without presenting the current version as newer', async () => {
    let resolveCheck!: (value: { result: string }) => void;
    checkForUpdate.mockImplementation(
      () => new Promise<{ result: string }>((resolve) => {
        resolveCheck = resolve;
      }),
    );

    const pending = checkForUpdateWithToast(translate);

    emitStatus({ status: 'downloading', version: '0.1.190', progress: 0 });
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(
      'titleBar.updateCheckToast.downloading',
      { duration: 4500 },
    );

    emitStatus({ status: 'ready', version: '0.1.190' });
    resolveCheck({ result: 'ready' });
    await pending;

    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      'update.banner.nativeBuildTitle',
      { duration: 4500 },
    );
  });

  it('warns about a ready update that needs a prerequisite instead of claiming restart applies', async () => {
    (window.electronAPI as unknown as { getUpdateStatus: ReturnType<typeof vi.fn> }).getUpdateStatus =
      vi.fn().mockResolvedValue({
        status: 'ready',
        version: '0.1.192',
        errorCode: 'linux_installation_unsupported',
      });
    checkForUpdate.mockResolvedValueOnce({ result: 'ready' });

    await checkForUpdateWithToast(translate, { version: '0.1.192' });

    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      'update.linuxInstallation.description',
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(requestUpdateBannerReveal).toHaveBeenCalledTimes(1);
    expect(requestUpdateStatusSync).toHaveBeenCalledTimes(1);
  });

  it('announces the newer downloadingVersion during superseding and reports download failure on rollback', async () => {
    let resolveCheck!: (value: { result: string }) => void;
    checkForUpdate.mockImplementationOnce(
      () => new Promise<{ result: string }>((resolve) => {
        resolveCheck = resolve;
      }),
    );

    const onDownloading = vi.fn();
    const pending = checkForUpdateWithToast(translate, { version: '0.1.216', onDownloading });

    emitStatus({ status: 'superseding', version: '0.1.216', downloadingVersion: '0.1.217' });
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(
      'titleBar.updateCheckToast.downloadingVersion:0.1.217',
      { duration: 4500 },
    );
    expect(onDownloading).toHaveBeenCalledExactlyOnceWith('0.1.217');

    emitStatus({ status: 'ready', version: '0.1.217' });
    resolveCheck({ result: 'ready' });
    await pending;

    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      'titleBar.updateCheckToast.readyVersion:0.1.217',
      { duration: 4500 },
    );

    vi.clearAllMocks();
    checkForUpdate.mockImplementationOnce(
      () => new Promise<{ result: string }>((resolve) => {
        resolveCheck = resolve;
      }),
    );
    const rollbackPending = checkForUpdateWithToast(translate, { version: '0.1.216' });
    emitStatus({ status: 'superseding', version: '0.1.216', downloadingVersion: '0.1.217' });
    emitStatus({ status: 'ready', version: '0.1.216' });
    resolveCheck({ result: 'ready' });
    await rollbackPending;

    expect(toast.error).toHaveBeenCalledExactlyOnceWith('titleBar.updateCheckToast.downloadFailed');
    expect(toast.success).not.toHaveBeenCalled();
    expect(requestUpdateBannerReveal).toHaveBeenCalledTimes(2);
  });
});
