// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DownloadProgress } from '../../../shared/downloadProgress';
import {
  dismissUpdateBanner,
  getUpdateBannerDismissState,
  requestUpdateBannerReveal,
  resetUpdateBannerDismissStoreForTests,
  revealRequestedUpdateBanner,
} from '../useUpdateBannerDismiss';
import { useUpdateStatus } from '../useUpdateStatus';

type StatusPayload = {
  status: string;
  version?: string;
  downloadingVersion?: string;
  errorCode?: string;
};
type ProgressPayload = {
  progress: number;
  received: number;
  total: number;
  failed?: boolean;
  download?: DownloadProgress;
};
type StatusListener = (payload: StatusPayload) => void;
type ProgressListener = (payload: ProgressPayload) => void;

const download = (overrides: Partial<DownloadProgress> = {}): DownloadProgress => ({
  phase: 'downloading',
  loaded: 40,
  total: 100,
  percent: 40,
  speedBps: 10,
  etaSeconds: 6,
  ...overrides,
});

afterEach(() => {
  cleanup();
  resetUpdateBannerDismissStoreForTests();
  Reflect.deleteProperty(window, 'electronAPI');
});

function installApi(getUpdateStatus: ReturnType<typeof vi.fn>) {
  const statusListeners = new Set<StatusListener>();
  const progressListeners = new Set<ProgressListener>();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    getUpdateStatus,
    onUpdateStatus: (cb: StatusListener) => {
      statusListeners.add(cb);
      return () => {
        statusListeners.delete(cb);
      };
    },
    onAppUpdateProgress: (cb: ProgressListener) => {
      progressListeners.add(cb);
      return () => {
        progressListeners.delete(cb);
      };
    },
  };
  return {
    emitStatus: (payload: StatusPayload) =>
      act(() => {
        statusListeners.forEach((cb) => cb(payload));
      }),
    emitProgress: (payload: ProgressPayload) =>
      act(() => {
        progressListeners.forEach((cb) => cb(payload));
      }),
  };
}

describe('useUpdateStatus', () => {
  it('keeps a newer progress event when an older status snapshot resolves later', async () => {
    let resolveStatus!: (value: unknown) => void;
    const getUpdateStatus = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const { emitProgress } = installApi(getUpdateStatus);
    const { result } = renderHook(() => useUpdateStatus());
    expect(getUpdateStatus).toHaveBeenCalledTimes(1);

    emitProgress({
      progress: 100,
      received: 100,
      total: 100,
      download: download({
        phase: 'verifying',
        loaded: 100,
        total: 100,
        percent: 100,
        speedBps: 0,
        etaSeconds: null,
      }),
    });

    await act(async () => {
      resolveStatus({
        status: 'superseding',
        version: '1.2.3',
        downloadingVersion: '1.2.4',
        download: download({ phase: 'downloading', loaded: 40, total: 100, percent: 40 }),
      });
      await Promise.resolve();
    });

    expect(result.current.status).toBe('superseding');
    expect(result.current.downloadingVersion).toBe('1.2.4');
    expect(result.current.download?.phase).toBe('verifying');
    expect(result.current.download?.loaded).toBe(100);
  });

  it('initializes download and downloadingVersion from the status snapshot and applies live progress', async () => {
    const getUpdateStatus = vi.fn().mockResolvedValue({
      status: 'downloading',
      version: '1.2.4',
      downloadingVersion: '1.2.4',
      download: download({ loaded: 55, percent: 55 }),
    });
    const { emitProgress } = installApi(getUpdateStatus);
    const { result } = renderHook(() => useUpdateStatus());

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.status).toBe('downloading');
    expect(result.current.downloadingVersion).toBe('1.2.4');
    expect(result.current.download?.percent).toBe(55);

    emitProgress({
      progress: 70,
      received: 70,
      total: 100,
      download: download({ loaded: 70, percent: 70 }),
    });
    expect(result.current.download?.percent).toBe(70);
  });

  it('keeps live status events over a snapshot requested earlier', async () => {
    let resolveStatus!: (value: unknown) => void;
    const getUpdateStatus = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const { emitStatus } = installApi(getUpdateStatus);
    const { result } = renderHook(() => useUpdateStatus());

    emitStatus({ status: 'downloading', version: '1.2.4', downloadingVersion: '1.2.4' });
    await act(async () => {
      resolveStatus({ status: 'idle' });
      await Promise.resolve();
    });
    expect(result.current.status).toBe('downloading');
    expect(result.current.downloadingVersion).toBe('1.2.4');
  });

  it.each(['failed', 'immediate recheck', 'idle', 'error', 'version change'])(
    'invalidates the old download banner on %s',
    async (end) => {
      const version = '1.2.4';
      const getUpdateStatus = vi.fn().mockResolvedValue({ status: 'error' });
      const { emitProgress, emitStatus } = installApi(getUpdateStatus);
      renderHook(() => useUpdateStatus());
      for (const dismissed of [false, true]) {
        emitStatus({ status: 'downloading', version });
        requestUpdateBannerReveal();
        revealRequestedUpdateBanner('downloading', version, false);
        if (dismissed) dismissUpdateBanner('downloading', version);
        if (end === 'failed' || end === 'immediate recheck') {
          emitProgress({ progress: 0, received: 0, total: 100, failed: true });
          if (end === 'immediate recheck') {
            emitStatus({ status: 'checking' });
            emitStatus({ status: 'downloading', version });
            await act(async () => { await Promise.resolve(); });
          }
        } else if (end === 'version change') {
          emitStatus({ status: 'downloading', version: '1.2.5' });
        } else {
          emitStatus({ status: end });
        }
        expect(getUpdateBannerDismissState()).toMatchObject({
          revealRequested: false, revealBoundKey: null, pinnedByUser: false,
          decidedVersion: null, dismissed: false, dismissedVersion: null, dismissedStatus: null,
        });
      }
      await act(async () => { await Promise.resolve(); });
    },
  );

  it('clears the download and resyncs status after a failed progress event', async () => {
    const getUpdateStatus = vi.fn().mockResolvedValue({
      status: 'downloading',
      version: '1.2.4',
      downloadingVersion: '1.2.4',
      download: download(),
    });
    const { emitProgress } = installApi(getUpdateStatus);
    const { result } = renderHook(() => useUpdateStatus());
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.download?.percent).toBe(40);

    getUpdateStatus.mockResolvedValue({ status: 'error', errorCode: 'download_failed' });
    emitProgress({
      progress: 40,
      received: 40,
      total: 100,
      failed: true,
      download: download({ phase: 'failed' }),
    });
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.download).toBeUndefined();
    expect(result.current.downloadingVersion).toBeUndefined();
  });

  it('reports hydrated=false until the first snapshot or live status event arrives', async () => {
    let resolveStatus!: (value: unknown) => void;
    const getUpdateStatus = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    );
    installApi(getUpdateStatus);
    const { result } = renderHook(() => useUpdateStatus());
    expect(result.current.hydrated).toBe(false);

    await act(async () => {
      resolveStatus({ status: 'idle' });
      await Promise.resolve();
    });
    expect(result.current.hydrated).toBe(true);
  });
});
