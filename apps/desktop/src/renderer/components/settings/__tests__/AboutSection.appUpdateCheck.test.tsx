// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

const requestUpdateBannerReveal = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (
      key: string,
      values?: {
        version?: string;
        progress?: number;
        document?: string;
        done?: string;
        total?: string;
        attempt?: number;
      },
    ) => {
      if (values?.version !== undefined) return `${key}:${values.version}`;
      if (values?.progress !== undefined) return `${key}:${values.progress}`;
      if (values?.document !== undefined) return `${key}:${values.document}`;
      if (values?.done !== undefined) return `${key}:${values.done}/${values.total}`;
      if (values?.attempt !== undefined) return `${key}:${values.attempt}`;
      return key;
    },
  }),
}));

vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('@/hooks/useUpdateBannerDismiss', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useUpdateBannerDismiss')>(),
  requestUpdateBannerReveal,
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));
vi.mock('@/features/bots/chatInviteQueue', () => ({ requestPublicGroup: vi.fn() }));
vi.mock('@/hooks/useAutoUpdateSettings', () => ({
  useAutoUpdateSettings: () => ({ state: { loading: false } }),
}));
vi.mock('@/hooks/useAnalyticsSettings', () => ({
  useAnalyticsSettings: () => ({ state: { loading: false } }),
}));
vi.mock('@/hooks/useLogUploadSettings', () => ({
  useLogUploadSettings: () => ({ state: { loading: false } }),
}));
vi.mock('@/hooks/useExperimentalFeatures', () => ({
  useExperimentalFlag: () => ({ enabled: false, setEnabled: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('@/components/log-support/LogSupportActions', () => ({
  OpenLogsRow: () => null,
  UploadLogsRow: () => null,
}));
vi.mock('../PiKernelVersionRow', () => ({ PiKernelVersionRow: () => null }));

import { checkForUpdateWithToast } from '@/lib/checkForUpdateWithToast';
import { AboutSection } from '../AboutSection';

type StatusPayload = {
  status: string;
  version?: string;
  downloadingVersion?: string;
  progress?: number;
  errorCode?: string;
};
type DownloadPayload = {
  phase: string;
  loaded: number;
  total: number | null;
  percent: number | null;
  speedBps: number;
  etaSeconds: number | null;
  attempt?: number;
  retryReason?: string;
};
type ProgressPayload = {
  progress: number;
  received: number;
  total: number;
  failed?: boolean;
  error?: string;
  download?: DownloadPayload;
};
type StatusListener = (payload: StatusPayload) => void;
type ProgressListener = (payload: ProgressPayload) => void;

describe('AboutSection app version check-for-updates control', () => {
  let statusListeners: Set<StatusListener>;
  let progressListeners: Set<ProgressListener>;
  let mainSnapshot: {
    status: string;
    version?: string;
    downloadingVersion?: string;
    download?: DownloadPayload;
    errorCode?: string;
  };
  let checkForUpdate: ReturnType<typeof vi.fn>;
  let relaunchToUpdate: ReturnType<typeof vi.fn>;
  let getUpdateStatus: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    statusListeners = new Set();
    progressListeners = new Set();
    mainSnapshot = { status: 'idle' };
    checkForUpdate = vi.fn().mockResolvedValue({ result: 'idle' });
    relaunchToUpdate = vi.fn();
    getUpdateStatus = vi.fn().mockImplementation(async () => ({ ...mainSnapshot }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      appVersion: '0.1.190',
      appDisplayVersion: '0.1.190',
      appDisplayVersionDetail: '0.1.190 (beta)',
      hostClientMode: false,
      checkForUpdate,
      relaunchToUpdate,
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
      openExternal: vi.fn().mockResolvedValue({ success: true }),
      maker: { agent: { getBinaryVersion: async () => ({ version: '1.0.0' }) } },
    };
  });

  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, 'electronAPI');
  });

  const emitStatus = (payload: StatusPayload) => {
    act(() => {
      statusListeners.forEach((cb) => cb(payload));
    });
  };

  const emitProgress = (payload: ProgressPayload) => {
    act(() => {
      progressListeners.forEach((cb) => cb(payload));
    });
  };

  it('shows the version with a check-for-updates button and displays a background-download tip without forcing restart', async () => {
    let resolveCheck!: (value: { result: string }) => void;
    checkForUpdate.mockImplementation(
      () => new Promise<{ result: string }>((resolve) => {
        resolveCheck = resolve;
      }),
    );

    render(<AboutSection />);

    expect(screen.getByText('0.1.190')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'settings.about.checkForUpdates.button' });
    fireEvent.click(button);

    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.checking' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);

    mainSnapshot = { status: 'downloading' };
    emitStatus({ status: 'downloading', version: '0.1.192', progress: 42 });
    emitProgress({
      progress: 42,
      received: 42,
      total: 100,
      download: {
        phase: 'downloading',
        loaded: 42,
        total: 100,
        percent: 42,
        speedBps: 0,
        etaSeconds: null,
      },
    });

    await waitFor(() => {
      expect(toast.info).toHaveBeenCalledExactlyOnceWith(
        'titleBar.updateCheckToast.downloadingVersion:0.1.192',
        { duration: 4500 },
      );
    });
    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.downloadingProgress:42' }),
    ).toBeTruthy();

    mainSnapshot = { status: 'ready', version: '0.1.192' };
    emitStatus({ status: 'ready', version: '0.1.192' });
    await act(async () => {
      resolveCheck({ result: 'ready' });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        screen.getByText('settings.about.checkForUpdates.readyTooltipVersion:0.1.192'),
      ).toBeTruthy();
      expect(
        screen.getByRole('button', { name: 'settings.about.checkForUpdates.button' }),
      ).toBeTruthy();
    });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      'titleBar.updateCheckToast.readyVersion:0.1.192',
      { duration: 4500 },
    );
    expect(requestUpdateBannerReveal).toHaveBeenCalled();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it.each(['idle', 'manifest_failed'] as const)(
    're-enables the button when main broadcasts checking and settles with %s without broadcasting idle',
    async (result) => {
      let resolveCheck!: (value: { result: string }) => void;
      checkForUpdate.mockImplementation(
        () => new Promise<{ result: string }>((resolve) => {
          resolveCheck = resolve;
        }),
      );

      render(<AboutSection />);
      const button = await screen.findByRole('button', {
        name: 'settings.about.checkForUpdates.button',
      });
      fireEvent.click(button);

      mainSnapshot = { status: 'checking' };
      emitStatus({ status: 'checking' });
      expect(
        screen.getByRole('button', { name: 'settings.about.checkForUpdates.checking' }).hasAttribute(
          'disabled',
        ),
      ).toBe(true);

      mainSnapshot = { status: 'idle' };
      await act(async () => {
        resolveCheck({ result });
        await Promise.resolve();
      });

      await waitFor(() => {
        const recovered = screen.getByRole('button', {
          name: 'settings.about.checkForUpdates.button',
        });
        expect(recovered.hasAttribute('disabled')).toBe(false);
      });
    },
  );

  it('clears stale downloading progress when download fails without an error status broadcast', async () => {
    let resolveCheck!: (value: { result: string }) => void;
    checkForUpdate.mockImplementation(
      () => new Promise<{ result: string }>((resolve) => {
        resolveCheck = resolve;
      }),
    );

    render(<AboutSection />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.about.checkForUpdates.button' }),
    );

    mainSnapshot = { status: 'downloading' };
    emitStatus({ status: 'downloading', version: '0.1.192', progress: 42 });
    emitProgress({
      progress: 42,
      received: 42,
      total: 100,
      download: {
        phase: 'downloading',
        loaded: 42,
        total: 100,
        percent: 42,
        speedBps: 0,
        etaSeconds: null,
      },
    });
    expect(
      await screen.findByRole('button', {
        name: 'settings.about.checkForUpdates.downloadingProgress:42',
      }),
    ).toBeTruthy();

    mainSnapshot = { status: 'error' };
    emitProgress({ progress: 42, received: 42, total: 100, failed: true, error: 'NETWORK' });
    await act(async () => {
      resolveCheck({ result: 'download_failed' });
      await Promise.resolve();
    });

    await waitFor(() => {
      const recovered = screen.getByRole('button', {
        name: 'settings.about.checkForUpdates.button',
      });
      expect(recovered.hasAttribute('disabled')).toBe(false);
    });
    expect(toast.error).toHaveBeenCalledWith('titleBar.updateCheckToast.downloadFailed');
  });

  it('recovers when a menu-triggered check broadcasts checking and resolves idle without broadcasting idle', async () => {
    let resolveCheck!: (value: { result: string }) => void;
    checkForUpdate.mockImplementation(
      () => new Promise<{ result: string }>((resolve) => {
        resolveCheck = resolve;
      }),
    );

    render(<AboutSection />);
    await screen.findByRole('button', { name: 'settings.about.checkForUpdates.button' });

    const pending = checkForUpdateWithToast((key) => key);
    mainSnapshot = { status: 'checking' };
    emitStatus({ status: 'checking' });

    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.checking' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);

    mainSnapshot = { status: 'idle' };
    await act(async () => {
      resolveCheck({ result: 'idle' });
      await pending;
    });

    await waitFor(() => {
      const recovered = screen.getByRole('button', {
        name: 'settings.about.checkForUpdates.button',
      });
      expect(recovered.hasAttribute('disabled')).toBe(false);
    });
  });

  it('recovers when a background auto-poll emits checking and settles to idle without broadcasting idle', async () => {
    vi.useFakeTimers();
    try {
      render(<AboutSection />);
      await act(async () => {
        await Promise.resolve();
      });

      mainSnapshot = { status: 'checking' };
      emitStatus({ status: 'checking' });
      expect(
        screen.getByRole('button', { name: 'settings.about.checkForUpdates.checking' }).hasAttribute(
          'disabled',
        ),
      ).toBe(true);

      mainSnapshot = { status: 'idle' };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      const recovered = screen.getByRole('button', {
        name: 'settings.about.checkForUpdates.button',
      });
      expect(recovered.hasAttribute('disabled')).toBe(false);

      const callsAfterRecovery = getUpdateStatus.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(getUpdateStatus).toHaveBeenCalledTimes(callsAfterRecovery);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not present the previous ready version as the downloading target during superseding', async () => {
    mainSnapshot = { status: 'superseding', version: '0.1.192' };
    checkForUpdate.mockResolvedValue({ result: 'downloading' });

    render(<AboutSection />);

    const button = await screen.findByRole('button', {
      name: 'settings.about.checkForUpdates.downloading',
    });
    expect(button.getAttribute('title')).toBe('settings.about.checkForUpdates.downloadingTooltip');

    fireEvent.click(button);

    await waitFor(() => {
      expect(toast.info).toHaveBeenCalledExactlyOnceWith(
        'titleBar.updateCheckToast.downloading',
        { duration: 4500 },
      );
    });
  });

  it('keeps live downloading state when initial getUpdateStatus resolves late with stale idle', async () => {
    let resolveInitial!: (value: { status: string }) => void;
    getUpdateStatus.mockImplementationOnce(
      () => new Promise<{ status: string }>((resolve) => {
        resolveInitial = resolve;
      }),
    );

    render(<AboutSection />);
    emitStatus({ status: 'downloading', version: '0.1.192', progress: 35 });
    emitProgress({
      progress: 35,
      received: 35,
      total: 100,
      download: {
        phase: 'downloading',
        loaded: 35,
        total: 100,
        percent: 35,
        speedBps: 0,
        etaSeconds: null,
      },
    });

    await act(async () => {
      resolveInitial({ status: 'idle' });
      await Promise.resolve();
    });

    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.downloadingProgress:35' }),
    ).toBeTruthy();
  });

  it('reveals the main update banner when clicking in ready state without relaunching', async () => {
    mainSnapshot = { status: 'ready', version: '0.1.192' };
    checkForUpdate.mockResolvedValue({ result: 'ready' });

    render(<AboutSection />);

    expect(
      await screen.findByText('settings.about.checkForUpdates.readyTooltipVersion:0.1.192'),
    ).toBeTruthy();
    const checkButton = screen.getByRole('button', {
      name: 'settings.about.checkForUpdates.button',
    });
    fireEvent.click(checkButton);

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledExactlyOnceWith(
        'titleBar.updateCheckToast.readyVersion:0.1.192',
        { duration: 4500 },
      );
    });
    expect(requestUpdateBannerReveal).toHaveBeenCalledTimes(1);
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('checks for and downloads a newer version when an older update is already ready', async () => {
    mainSnapshot = { status: 'ready', version: '0.1.216' };
    let resolveCheck!: (value: { result: string }) => void;
    checkForUpdate.mockImplementationOnce(
      () => new Promise<{ result: string }>((resolve) => {
        resolveCheck = resolve;
      }),
    );

    render(<AboutSection />);

    expect(
      await screen.findByText('settings.about.checkForUpdates.readyTooltipVersion:0.1.216'),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.button' }),
    );

    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.checking' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);

    mainSnapshot = { status: 'superseding', version: '0.1.216', downloadingVersion: '0.1.217' };
    emitStatus({ status: 'superseding', version: '0.1.216', downloadingVersion: '0.1.217' });
    emitProgress({
      progress: 60,
      received: 60,
      total: 100,
      download: {
        phase: 'downloading',
        loaded: 60,
        total: 100,
        percent: 60,
        speedBps: 10,
        etaSeconds: 4,
      },
    });

    await waitFor(() => {
      expect(toast.info).toHaveBeenCalledExactlyOnceWith(
        'titleBar.updateCheckToast.downloadingVersion:0.1.217',
        { duration: 4500 },
      );
    });
    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.downloadingProgress:60' }),
    ).toBeTruthy();

    mainSnapshot = { status: 'ready', version: '0.1.217' };
    emitStatus({ status: 'ready', version: '0.1.217' });
    await act(async () => {
      resolveCheck({ result: 'ready' });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        screen.getByText('settings.about.checkForUpdates.readyTooltipVersion:0.1.217'),
      ).toBeTruthy();
    });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      'titleBar.updateCheckToast.readyVersion:0.1.217',
      { duration: 4500 },
    );
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('shows the trusted download percent instead of the status progress estimate', async () => {
    render(<AboutSection />);
    await screen.findByRole('button', { name: 'settings.about.checkForUpdates.button' });

    emitStatus({ status: 'downloading', version: '0.1.192', progress: 68 });
    emitProgress({
      progress: 68,
      received: 20,
      total: 100,
      download: {
        phase: 'downloading',
        loaded: 20,
        total: 100,
        percent: 20,
        speedBps: 10,
        etaSeconds: 8,
      },
    });

    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.downloadingProgress:20' }),
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'settings.about.checkForUpdates.downloadingProgress:68' }),
    ).toBeNull();
  });

  it('shows no percentage while downloading when the total size is unknown', async () => {
    render(<AboutSection />);
    await screen.findByRole('button', { name: 'settings.about.checkForUpdates.button' });

    emitStatus({ status: 'downloading', version: '0.1.192', progress: 27 });
    emitProgress({
      progress: 27,
      received: 12 * 1024 * 1024,
      total: 0,
      download: {
        phase: 'downloading',
        loaded: 12 * 1024 * 1024,
        total: null,
        percent: null,
        speedBps: 1024,
        etaSeconds: null,
      },
    });

    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.downloading' }),
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: /downloadingProgress/ }),
    ).toBeNull();
  });

  it('shows trusted download progress while a newer update supersedes a ready one', async () => {
    mainSnapshot = { status: 'superseding', version: '0.1.192' };
    render(<AboutSection />);
    await screen.findByRole('button', { name: 'settings.about.checkForUpdates.downloading' });

    emitProgress({
      progress: 30,
      received: 30,
      total: 100,
      download: {
        phase: 'downloading',
        loaded: 30,
        total: 100,
        percent: 30,
        speedBps: 10,
        etaSeconds: 7,
      },
    });

    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.downloadingProgress:30' }),
    ).toBeTruthy();
  });

  it('shows full trusted download progress, bytes and phases in the update row', async () => {
    const MB = 1024 * 1024;
    render(<AboutSection />);
    await screen.findByRole('button', { name: 'settings.about.checkForUpdates.button' });

    emitStatus({ status: 'downloading', version: '0.1.192', progress: 68 });
    emitProgress({
      progress: 68,
      received: 20 * MB,
      total: 100 * MB,
      download: {
        phase: 'downloading',
        loaded: 20 * MB,
        total: 100 * MB,
        percent: 20,
        speedBps: 2 * MB,
        etaSeconds: 40,
      },
    });

    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.downloadingProgress:20' }),
    ).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('20');
    expect(screen.getByText('20%')).toBeTruthy();
    expect(screen.getByText('downloadProgress.bytes:20 MB/100 MB')).toBeTruthy();
    expect(screen.getByText(/downloadProgress.eta/)).toBeTruthy();

    emitProgress({
      progress: 68,
      received: 20 * MB,
      total: 100 * MB,
      download: {
        phase: 'retrying',
        loaded: 20 * MB,
        total: 100 * MB,
        percent: 20,
        speedBps: 0,
        etaSeconds: null,
        attempt: 2,
        retryReason: 'network',
      },
    });
    expect(screen.getByText('downloadProgress.retry.network')).toBeTruthy();
    expect(screen.getByText('downloadProgress.attempt:2')).toBeTruthy();

    emitProgress({
      progress: 68,
      received: 20 * MB,
      total: 100 * MB,
      download: {
        phase: 'verifying',
        loaded: 20 * MB,
        total: 100 * MB,
        percent: 20,
        speedBps: 0,
        etaSeconds: null,
      },
    });
    expect(screen.getByText('downloadProgress.phase.verifying')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('20');
  });

  it('shows downloaded bytes without an inferred percentage when the total is unknown', async () => {
    const MB = 1024 * 1024;
    render(<AboutSection />);
    await screen.findByRole('button', { name: 'settings.about.checkForUpdates.button' });

    emitStatus({ status: 'downloading', version: '0.1.192', progress: 27 });
    emitProgress({
      progress: 27,
      received: 12 * MB,
      total: 0,
      download: {
        phase: 'downloading',
        loaded: 12 * MB,
        total: null,
        percent: 27,
        speedBps: 1024,
        etaSeconds: null,
      },
    });

    expect(screen.getByText('12 MB')).toBeTruthy();
    expect(screen.queryByText('27%')).toBeNull();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
  });

  it('restores download progress and target version from the status snapshot after remounting mid-download', async () => {
    const first = render(<AboutSection />);
    await screen.findByRole('button', { name: 'settings.about.checkForUpdates.button' });
    emitStatus({ status: 'downloading', version: '0.1.192', progress: 20 });
    emitProgress({
      progress: 20,
      received: 20,
      total: 100,
      download: {
        phase: 'downloading',
        loaded: 20,
        total: 100,
        percent: 20,
        speedBps: 0,
        etaSeconds: null,
      },
    });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('20');
    first.unmount();

    mainSnapshot = {
      status: 'downloading',
      downloadingVersion: '0.1.193',
      download: {
        phase: 'downloading',
        loaded: 55,
        total: 100,
        percent: 55,
        speedBps: 10,
        etaSeconds: 5,
      },
    };
    render(<AboutSection />);

    const button = await screen.findByRole('button', {
      name: 'settings.about.checkForUpdates.downloadingProgress:55',
    });
    expect(button.getAttribute('title')).toBe(
      'settings.about.checkForUpdates.downloadingTooltipVersion:0.1.193',
    );
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('55');
    expect(
      screen.getByText('settings.about.checkForUpdates.downloadingProgressLabelVersion:0.1.193'),
    ).toBeTruthy();
  });

  it('restores superseding progress and the new target version from the status snapshot', async () => {
    mainSnapshot = {
      status: 'superseding',
      version: '0.1.192',
      downloadingVersion: '0.1.193',
      download: {
        phase: 'downloading',
        loaded: 30,
        total: 100,
        percent: 30,
        speedBps: 10,
        etaSeconds: 7,
      },
    };
    render(<AboutSection />);

    const button = await screen.findByRole('button', {
      name: 'settings.about.checkForUpdates.downloadingProgress:30',
    });
    expect(button.getAttribute('title')).toBe(
      'settings.about.checkForUpdates.downloadingTooltipVersion:0.1.193',
    );
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('30');
  });

  it('clears the progress display when the download finishes or fails', async () => {
    render(<AboutSection />);
    await screen.findByRole('button', { name: 'settings.about.checkForUpdates.button' });

    mainSnapshot = { status: 'downloading', downloadingVersion: '0.1.192' };
    emitStatus({ status: 'downloading', version: '0.1.192', progress: 42 });
    emitProgress({
      progress: 42,
      received: 42,
      total: 100,
      download: {
        phase: 'downloading',
        loaded: 42,
        total: 100,
        percent: 42,
        speedBps: 0,
        etaSeconds: null,
      },
    });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('42');

    mainSnapshot = { status: 'ready', version: '0.1.192' };
    emitStatus({ status: 'ready', version: '0.1.192' });
    expect(
      screen.getByText('settings.about.checkForUpdates.readyTooltipVersion:0.1.192'),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'settings.about.checkForUpdates.button' }),
    ).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();

    mainSnapshot = { status: 'downloading', downloadingVersion: '0.1.193' };
    emitStatus({ status: 'downloading', version: '0.1.193', progress: 10 });
    emitProgress({
      progress: 10,
      received: 10,
      total: 100,
      download: {
        phase: 'downloading',
        loaded: 10,
        total: 100,
        percent: 10,
        speedBps: 0,
        etaSeconds: null,
      },
    });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('10');

    mainSnapshot = { status: 'error' };
    emitProgress({ progress: 10, received: 10, total: 100, failed: true, error: 'NETWORK' });
    await waitFor(() => {
      const recovered = screen.getByRole('button', {
        name: 'settings.about.checkForUpdates.button',
      });
      expect(recovered.hasAttribute('disabled')).toBe(false);
    });
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('omits the check button when checkForUpdate API is unavailable', async () => {
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.checkForUpdate =
      undefined;

    render(<AboutSection />);

    expect(screen.getByText('0.1.190')).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'settings.about.checkForUpdates.button' }),
    ).toBeNull();
    await waitFor(() => expect(getUpdateStatus).toHaveBeenCalledTimes(1));
  });

  it('describes a same-version ready patch as the Apple silicon switch in the row and toast', async () => {
    mainSnapshot = { status: 'ready', version: '0.1.190' };
    checkForUpdate.mockResolvedValue({ result: 'ready' });

    render(<AboutSection />);

    expect(
      await screen.findByText('update.banner.nativeBuildTitle · update.banner.nativeBuildSubtitle'),
    ).toBeTruthy();
    const button = screen.getByRole('button', { name: 'settings.about.checkForUpdates.button' });
    fireEvent.click(button);

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledExactlyOnceWith('update.banner.nativeBuildTitle', {
        duration: 4500,
      });
    });
    expect(requestUpdateBannerReveal).toHaveBeenCalledTimes(1);
  });

  it('keeps downloading copy generic for a same-version Apple silicon patch', async () => {
    render(<AboutSection />);
    await screen.findByRole('button', { name: 'settings.about.checkForUpdates.button' });

    emitStatus({ status: 'downloading', version: '0.1.190', progress: 40 });
    emitProgress({
      progress: 40,
      received: 40,
      total: 100,
      download: {
        phase: 'downloading',
        loaded: 40,
        total: 100,
        percent: 40,
        speedBps: 0,
        etaSeconds: null,
      },
    });

    const button = screen.getByRole('button', {
      name: 'settings.about.checkForUpdates.downloadingProgress:40',
    });
    expect(button.getAttribute('title')).toBe(
      'settings.about.checkForUpdates.downloadingTooltip',
    );
  });

  it.each([
    ['linux_installation_unsupported', 'update.linuxInstallation.description'],
    ['windows_vc_runtime_missing', 'update.windowsRuntimeMissing.description'],
  ] as const)(
    'explains the prerequisite instead of claiming restart applies when ready update has %s',
    async (errorCode, descriptionKey) => {
      mainSnapshot = { status: 'ready', version: '0.1.192', errorCode };
      checkForUpdate.mockResolvedValue({ result: 'ready' });

      render(<AboutSection />);

      expect(await screen.findByText(descriptionKey)).toBeTruthy();
      const button = screen.getByRole('button', {
        name: 'settings.about.checkForUpdates.button',
      });
      fireEvent.click(button);

      await waitFor(() => {
        expect(toast.warning).toHaveBeenCalledExactlyOnceWith(descriptionKey);
      });
      expect(toast.success).not.toHaveBeenCalled();
      expect(requestUpdateBannerReveal).toHaveBeenCalledTimes(1);
    },
  );
});
