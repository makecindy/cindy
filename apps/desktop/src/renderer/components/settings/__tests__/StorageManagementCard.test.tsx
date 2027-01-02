// @vitest-environment jsdom

import type { ReactElement } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render as testingLibraryRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { toast, translateMock } = vi.hoisted(() => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
  translateMock: vi.fn((key: string, _options?: Record<string, unknown>) => key),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translateMock }),
}));

vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('@/lib/composerDraftStore', () => ({
  getAllDraftAttachmentUrls: () => [],
  subscribeAllDraftPresence: () => () => undefined,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'storage-test-owner', dataOwnerGeneration: 1, dataOwnerRecoveryEpoch: 0 }),
  useOptionalDataOwnerGeneration: () => 1,
}));

import { StorageManagementCard } from '../StorageManagementCard';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';

function render(ui: ReactElement) {
  return testingLibraryRender(
    <ConfirmDialogProvider>
      {ui}
    </ConfirmDialogProvider>,
  );
}

type StorageStatsResult = Awaited<ReturnType<typeof window.electronAPI.cindyMediaStorage.stats>>;

function storageApi() {
  return {
    reportDraftUrls: vi.fn(),
    openLegacyImagesDir: vi.fn(async () => ({ opened: true })),
    clearLegacyImagesDir: vi.fn(async () => ({ cleared: true })),
    openChatAttachmentsDir: vi.fn(async () => ({ opened: true })),
    clearChatAttachmentsDir: vi.fn(async () => ({ cleared: true })),
    stats: vi.fn(async (): Promise<StorageStatsResult> => ({
      success: true,
      blobs: { totalCount: 0, totalBytes: 0, cacheCount: 0, cacheBytes: 0 },
      legacy: { bytes: 0, fileCount: 0 },
      fixedCaches: {
        legacyImages: { bytes: 0, fileCount: 0 },
        chatAttachments: { bytes: 0, fileCount: 0 },
      },
      deadDirs: [],
    })),
    scan: vi.fn(),
    cleanup: vi.fn(),
    reconcile: vi.fn(),
  };
}

function maintenanceApi() {
  return {
    getLastResult: vi.fn(async () => null),
    scan: vi.fn(async (input: {
      archiveAgeMonths: '7-days' | 1 | 3 | 6;
      includeActiveTasks?: boolean;
    }) => ({
      scanId: 'scan-1',
      archiveAgeMonths: input.archiveAgeMonths,
      includeActiveTasks: input.includeActiveTasks === true,
      scannedAt: 1_000,
      archivedBeforeMs: 500,
      activeTaskCount: input.includeActiveTasks ? 4 : 0,
      deletedTaskCount: 1,
      archivedTaskCount: 2,
      messageCount: 3,
      estimatedMessageBytes: 100,
      databaseBytes: 1_000,
      temporaryBytesRequired: 2_000,
      databaseVolumeFreeBytes: 10_000,
    })),
    chooseBackupDirectory: vi.fn(async () => ({
      selected: true as const,
      grantId: 'directory-grant',
      displayPath: 'D:\\Backups',
    })),
    schedule: vi.fn(async (): Promise<{ scheduled: boolean; restartAttempt?: string }> => ({ scheduled: true })),
    restartOutcome: vi.fn(async (): Promise<{ outcome: 'accepted' | 'refused' }> => ({ outcome: 'accepted' })),
    openLastBackupDirectory: vi.fn(async () => ({ opened: true })),
  };
}

function databaseSizeWarningApi() {
  return {
    getStatus: vi.fn(async () => ({ databaseBytes: 0 })),
    measure: vi.fn(async () => ({ databaseBytes: 0 })),
    getSettings: vi.fn(async () => ({
      thresholdGiB: 10,
      disabled: false,
      isCustomized: false,
      defaultThresholdGiB: 10,
    })),
    setSettings: vi.fn(async (patch: { thresholdGiB?: number; disabled?: boolean }) => ({
      thresholdGiB: patch.thresholdGiB ?? 10,
      disabled: patch.disabled ?? false,
      isCustomized: true,
      defaultThresholdGiB: 10,
    })),
    resetSettings: vi.fn(async () => ({
      thresholdGiB: 10,
      disabled: false,
      isCustomized: false,
      defaultThresholdGiB: 10,
    })),
    onChanged: vi.fn(() => () => undefined),
  };
}

beforeEach(() => {
  toast.success.mockReset();
  toast.error.mockReset();
  toast.info.mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      cindyMediaStorage: storageApi(),
      taskManagement: {
        read: vi.fn(async () => ({ enabled: true, days: 7 })),
        preview: vi.fn(async () => ({ candidateCount: 0, keptCount: 23, lastCheckAt: null })),
        onChanged: vi.fn(() => () => undefined),
        onArchived: vi.fn(() => () => undefined),
      },
      localDb: { maintenance: maintenanceApi(), databaseSizeWarning: databaseSizeWarningApi() },
    },
  });
});

afterEach(cleanup);

describe('StorageManagementCard media protection', () => {
  const scan = {
    success: true,
    zeroRef: { count: 1, bytes: 12, hashes: ['candidate'], protectedCount: 0 },
    cache: { totalBytes: 0, count: 0, limitBytes: 0, excessBytes: 0, evictable: [] },
    tmpFileCount: 0, deadDirs: [],
  };
  const removed = {
    freedBytes: 12, zeroRef: { deleted: 1, skipped: 0, freedBytes: 12 },
    cacheEvicted: { deleted: 0, skipped: 0, freedBytes: 0 },
    deadDirs: { removed: [], skipped: [], freedBytes: 0 }, tmpFilesRemoved: 0,
  };
  const button = (key: string) =>
    screen.getByRole('button', { name: 'settings.about.storage.' + key }) as HTMLButtonElement;

  it('blocks an incomplete local scan with candidates until a fresh scan verifies protection', async () => {
    const api = window.electronAPI.cindyMediaStorage;
    vi.mocked(api.scan)
      .mockResolvedValueOnce({ ...scan, protectionComplete: false })
      .mockResolvedValueOnce({ ...scan, protectionComplete: true });
    vi.mocked(api.cleanup).mockResolvedValue({ ...removed, protectionComplete: true });
    render(<StorageManagementCard />);
    fireEvent.click(button('scanButton'));
    await screen.findByText('settings.about.storage.cleanupProtectionUnavailable');
    const blocked = button('confirmCleanupNoSize');
    expect(blocked.disabled).toBe(true);
    expect(screen.queryByText('settings.about.storage.reportZeroRef')).toBeNull();
    fireEvent.click(blocked);
    expect(api.cleanup).not.toHaveBeenCalled();
    fireEvent.click(button('scanButton'));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.about.storage.confirmCleanup' }));
    await screen.findByText('settings.about.storage.cleanupResult');
    expect(api.cleanup).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('settings.about.storage.cleanupDoneToast');
  });

  it.each([false, true])('reports skipped items without success after a protected stop (Host client %s)', async host => {
    window.electronAPI.hostClientMode = host;
    const api = window.electronAPI.cindyMediaStorage;
    vi.mocked(api.scan).mockResolvedValue({ ...scan, protectionComplete: !host, tmpFileCount: 2 });
    vi.mocked(api.cleanup).mockResolvedValue({
      ...removed, protectionComplete: false, freedBytes: 0,
      zeroRef: { deleted: 0, skipped: 1, freedBytes: 0 }, tmpFilesSkipped: 2,
    });
    render(<StorageManagementCard />);
    fireEvent.click(button('scanButton'));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.about.storage.confirmCleanup' }));
    await screen.findByText('settings.about.storage.cleanupInterrupted');
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.cleanupInterrupted', {
      size: formatBytes(0), skipped: 3,
    });
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByText('settings.about.storage.cleanupResult')).toBeNull();
  });

  it.each([false, true])('reports temporary file failures and a successful retry (Host client %s)', async host => {
    window.electronAPI.hostClientMode = host;
    const api = window.electronAPI.cindyMediaStorage;
    const empty = { deleted: 0, skipped: 0, freedBytes: 0 };
    vi.mocked(api.scan).mockResolvedValue({
      ...scan, protectionComplete: true, tmpFileCount: 1,
      zeroRef: { count: 0, bytes: 0, hashes: [], protectedCount: 0 },
    });
    const receipt = { ...removed, protectionComplete: true, zeroRef: empty, freedBytes: 0 };
    vi.mocked(api.cleanup)
      .mockResolvedValueOnce({ ...receipt, tmpFilesSkipped: 1 })
      .mockResolvedValueOnce({ ...receipt, tmpFilesRemoved: 1, tmpFilesSkipped: 0 });
    render(<StorageManagementCard />);
    const run = async () => {
      fireEvent.click(button('scanButton'));
      fireEvent.click(await screen.findByRole('button', { name: 'settings.about.storage.confirmCleanupNoSize' }));
    };
    await run();
    await screen.findByText('settings.about.storage.cleanupTmpIncomplete');
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.cleanupTmpIncomplete', { removed: 0, skipped: 1 });
    expect(toast.error).toHaveBeenCalledWith('settings.about.storage.cleanupTmpIncomplete');
    expect(toast.success).not.toHaveBeenCalled();
    await run();
    await screen.findByText('settings.about.storage.cleanupTmpDone');
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.cleanupTmpDone', { removed: 1 });
    expect(toast.success).toHaveBeenCalledWith('settings.about.storage.cleanupTmpDone');
    expect(screen.queryByText('settings.about.storage.cleanupTmpIncomplete')).toBeNull();
  });

  it.each([false, true])('reports the space freed when only temporary files are cleaned (Host client %s)', async host => {
    window.electronAPI.hostClientMode = host;
    const api = window.electronAPI.cindyMediaStorage;
    const empty = { deleted: 0, skipped: 0, freedBytes: 0 };
    const bytes = 1024 * 1024;
    vi.mocked(api.scan).mockResolvedValue({
      ...scan, protectionComplete: true, tmpFileCount: 2,
      zeroRef: { count: 0, bytes: 0, hashes: [], protectedCount: 0 },
    });
    const receipt = { ...removed, protectionComplete: true, zeroRef: empty, tmpFilesRemoved: 1, freedBytes: bytes };
    vi.mocked(api.cleanup)
      .mockResolvedValueOnce({ ...receipt, tmpFilesSkipped: 1 })
      .mockResolvedValueOnce({ ...receipt, tmpFilesSkipped: 0 });
    translateMock.mockClear();
    render(<StorageManagementCard />);
    const run = async () => {
      fireEvent.click(button('scanButton'));
      fireEvent.click(await screen.findByRole('button', { name: 'settings.about.storage.confirmCleanupNoSize' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'settings.about.storage.confirmCleanupNoSize' })).toBeNull());
    };
    await run();
    expect(screen.getByText('settings.about.storage.cleanupPartial')).toBeTruthy();
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.cleanupPartial', { size: '1.0 MB', skipped: 1 });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('settings.about.storage.cleanupPartial');
    expect(toast.success).not.toHaveBeenCalled();
    await run();
    expect(screen.getByText('settings.about.storage.cleanupResult')).toBeTruthy();
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.cleanupResult', { size: '1.0 MB', skipped: 0 });
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.cleanupDoneToast', { size: '1.0 MB' });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('settings.about.storage.cleanupDoneToast');
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it('keeps freed space and all skips visible when temporary files and other items are cleaned together', async () => {
    const api = window.electronAPI.cindyMediaStorage;
    vi.mocked(api.scan).mockResolvedValue({ ...scan, protectionComplete: true, tmpFileCount: 2 });
    vi.mocked(api.cleanup).mockResolvedValue({
      ...removed, protectionComplete: true, tmpFilesRemoved: 1, tmpFilesSkipped: 1,
      cacheEvicted: { deleted: 0, skipped: 1, freedBytes: 0 },
    });
    render(<StorageManagementCard />);
    fireEvent.click(button('scanButton'));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.about.storage.confirmCleanup' }));
    await screen.findByText('settings.about.storage.cleanupPartial');
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.cleanupPartial', {
      size: formatBytes(12), skipped: 2,
    });
    expect(toast.error).toHaveBeenCalledWith('settings.about.storage.cleanupPartial');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps legacy scan and cleanup receipts without a protection flag usable', async () => {
    const api = window.electronAPI.cindyMediaStorage;
    vi.mocked(api.scan).mockResolvedValue(scan);
    vi.mocked(api.cleanup).mockResolvedValue(removed);
    render(<StorageManagementCard />);
    fireEvent.click(button('scanButton'));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.about.storage.confirmCleanup' }));
    await screen.findByText('settings.about.storage.cleanupResult');
    expect(toast.success).toHaveBeenCalledWith('settings.about.storage.cleanupDoneToast');
  });

  it('discards a pending confirmation and a late scan when switching accounts', async () => {
    const api = window.electronAPI.cindyMediaStorage;
    const original = getDataOwnerGeneration();
    let finish!: (value: typeof scan) => void;
    const pending = new Promise<typeof scan>(resolve => { finish = resolve; });
    vi.mocked(api.scan).mockResolvedValueOnce(scan).mockReturnValueOnce(pending);
    const { unmount } = render(<StorageManagementCard />);
    try {
      fireEvent.click(button('scanButton'));
      await screen.findByText('settings.about.storage.confirmCleanup');
      fireEvent.click(button('scanButton'));
      act(() => setDataOwnerGeneration('next-owner'));
      expect(screen.queryByText('settings.about.storage.confirmCleanup')).toBeNull();
      await act(async () => { finish(scan); await pending; });
      expect(screen.queryByText('settings.about.storage.confirmCleanup')).toBeNull();
      expect(api.cleanup).not.toHaveBeenCalled();
    } finally {
      unmount();
      setDataOwnerGeneration(original.dataOwnerId, original.generation);
    }
  });

  it('withholds remote cache confirmation on an incomplete desktop scan', async () => {
    const api = window.electronAPI.cindyMediaStorage;
    vi.mocked(api.scan).mockResolvedValue({ ...scan, protectionComplete: false });
    render(<StorageManagementCard />);
    fireEvent.click(button('remoteMediaClearButton'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.about.storage.cleanupProtectionUnavailable'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.cleanup).not.toHaveBeenCalled();
  });

  it('reports the bytes freed before a later Host cache batch stopped', async () => {
    window.electronAPI.hostClientMode = true;
    const api = window.electronAPI.cindyMediaStorage;
    const evictable = Array.from({ length: 10_001 }, (_, i) => ({ hash: String(i), ext: '.png', bytes: 1 }));
    vi.mocked(api.scan).mockResolvedValue({
      ...scan, protectionComplete: false,
      cache: { ...scan.cache, count: evictable.length, totalBytes: evictable.length, evictable },
    });
    const empty = { deleted: 0, skipped: 0, freedBytes: 0 };
    vi.mocked(api.cleanup)
      .mockResolvedValueOnce({ ...removed, protectionComplete: true, zeroRef: empty, freedBytes: 10_000,
        cacheEvicted: { deleted: 10_000, skipped: 0, freedBytes: 10_000 } })
      .mockResolvedValueOnce({ ...removed, protectionComplete: false, zeroRef: empty, freedBytes: 0,
        cacheEvicted: { ...empty, skipped: 1 } });
    render(<StorageManagementCard />);
    fireEvent.click(button('remoteMediaClearButton'));
    await screen.findByRole('alertdialog');
    fireEvent.click(button('remoteMediaClearButton'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.about.storage.cleanupInterrupted'));
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.cleanupInterrupted', {
      size: formatBytes(10_000), skipped: 1,
    });
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('StorageManagementCard fixed cache directories', () => {
  it('disables only empty caches and updates the action after clearing attachments', async () => {
    const api = window.electronAPI.cindyMediaStorage;
    const stats = await storageApi().stats();
    vi.mocked(api.stats).mockResolvedValueOnce({
      ...stats,
      fixedCaches: {
        legacyImages: { bytes: 0, fileCount: 0 },
        chatAttachments: { bytes: 1024, fileCount: 1 },
      },
      remoteMedia: { bytes: 0, fileCount: 0 },
    });
    render(<StorageManagementCard />);
    const button = (key: string) =>
      screen.getByRole('button', { name: 'settings.about.storage.' + key }) as HTMLButtonElement;
    await waitFor(() => expect(button('legacyImagesClearButton').disabled).toBe(true));
    expect(button('legacyImagesOpenButton').disabled).toBe(false);
    expect(button('remoteMediaClearButton').disabled).toBe(true);
    expect(button('chatAttachmentsClearButton').disabled).toBe(false);
    fireEvent.click(button('chatAttachmentsClearButton'));
    await waitFor(() => expect(button('chatAttachmentsClearButton').disabled).toBe(true));
  });

  it('scans only remote image copies and requires confirmation before clearing that scope', async () => {
    const api = window.electronAPI.cindyMediaStorage;
    vi.mocked(api.scan).mockResolvedValue({
      success: true, zeroRef: { count: 0, bytes: 0, hashes: [], protectedCount: 0 },
      cache: { totalBytes: 12, count: 1, limitBytes: 0, excessBytes: 12,
        evictable: [{ hash: 'cached-image', ext: '.png', bytes: 12 }] },
      tmpFileCount: 0, deadDirs: [],
    });
    vi.mocked(api.cleanup).mockResolvedValue({
      freedBytes: 12, zeroRef: { deleted: 0, skipped: 0, freedBytes: 0 },
      cacheEvicted: { deleted: 1, skipped: 0, freedBytes: 12 },
      deadDirs: { removed: [], skipped: [], freedBytes: 0 }, tmpFilesRemoved: 0,
    });
    render(<StorageManagementCard />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.about.storage.remoteMediaClearButton' }));
    await screen.findByRole('alertdialog');
    expect(api.scan).toHaveBeenCalledWith({ scope: 'remote-media', draftUrls: [] });
    expect(api.cleanup).not.toHaveBeenCalled();
    const buttons = screen.getAllByRole('button', { name: 'settings.about.storage.remoteMediaClearButton' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(api.cleanup).toHaveBeenCalledWith({
      scope: 'remote-media', draftUrls: [], evictCacheHashes: ['cached-image'],
      zeroRefHashes: [], deadDirNames: [], cleanTmpFiles: false,
    }));
  });

  it('clears more remote image copies than one Host request allows in contract-sized batches', async () => {
    const api = window.electronAPI.cindyMediaStorage;
    const evictable = Array.from({ length: 10_001 }, (_, index) => ({ hash: `cached-${index}`, ext: '.png', bytes: 1 }));
    vi.mocked(api.scan).mockResolvedValue({
      success: true, zeroRef: { count: 0, bytes: 0, hashes: [], protectedCount: 0 },
      cache: { totalBytes: 10_001, count: 10_001, limitBytes: 0, excessBytes: 10_001, evictable },
      tmpFileCount: 0, deadDirs: [],
    });
    vi.mocked(api.cleanup).mockImplementation(async (params) => ({
      protectionComplete: true, freedBytes: params.evictCacheHashes.length, zeroRef: { deleted: 0, skipped: 0, freedBytes: 0 },
      cacheEvicted: { deleted: params.evictCacheHashes.length, skipped: 0, freedBytes: params.evictCacheHashes.length },
      deadDirs: { removed: [], skipped: [], freedBytes: 0 }, tmpFilesRemoved: 0,
    }));
    render(<StorageManagementCard />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.about.storage.remoteMediaClearButton' }));
    await screen.findByRole('alertdialog');
    const buttons = screen.getAllByRole('button', { name: 'settings.about.storage.remoteMediaClearButton' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(vi.mocked(api.cleanup).mock.calls.map(([params]) => [params.scope, params.evictCacheHashes.length]))
      .toEqual([['remote-media', 10_000], ['remote-media', 1]]);
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.cleanupDoneToast', { size: formatBytes(10_001) });
  });

  it('stops remote image cleanup at a rejected batch and refreshes what was already freed', async () => {
    const api = window.electronAPI.cindyMediaStorage;
    const evictable = Array.from({ length: 25_000 }, (_, index) => ({ hash: `cached-${index}`, ext: '.png', bytes: 1 }));
    vi.mocked(api.scan).mockResolvedValue({
      success: true, zeroRef: { count: 0, bytes: 0, hashes: [], protectedCount: 0 },
      cache: { totalBytes: 25_000, count: 25_000, limitBytes: 0, excessBytes: 25_000, evictable },
      tmpFileCount: 0, deadDirs: [],
    });
    vi.mocked(api.cleanup)
      .mockResolvedValueOnce({
        protectionComplete: true, freedBytes: 10_000, zeroRef: { deleted: 0, skipped: 0, freedBytes: 0 },
        cacheEvicted: { deleted: 10_000, skipped: 0, freedBytes: 10_000 },
        deadDirs: { removed: [], skipped: [], freedBytes: 0 }, tmpFilesRemoved: 0,
      })
      .mockRejectedValueOnce(new Error('[HOST_HOLD] storage is paused'));
    render(<StorageManagementCard />);
    await waitFor(() => expect(api.stats).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'settings.about.storage.remoteMediaClearButton' }));
    await screen.findByRole('alertdialog');
    const buttons = screen.getAllByRole('button', { name: 'settings.about.storage.remoteMediaClearButton' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.about.storage.cleanupFailed'));
    expect(api.cleanup).toHaveBeenCalledTimes(2);
    expect(toast.success).not.toHaveBeenCalled();
    await waitFor(() => expect(api.stats).toHaveBeenCalledTimes(2));
  });

  it('renders both directory actions without scanning either directory', async () => {
    render(<StorageManagementCard />);

    await waitFor(() => {
      expect(window.electronAPI.cindyMediaStorage.stats).toHaveBeenCalledWith();
    });
    expect(
      screen.getByRole('button', { name: 'settings.about.storage.legacyImagesOpenButton' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'settings.about.storage.legacyImagesClearButton' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'settings.about.storage.chatAttachmentsOpenButton' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'settings.about.storage.chatAttachmentsClearButton' }),
    ).toBeTruthy();
    for (const action of [
      'legacyImagesOpenButton',
      'legacyImagesClearButton',
      'chatAttachmentsOpenButton',
      'chatAttachmentsClearButton',
    ]) {
      const button = screen.getByRole('button', { name: `settings.about.storage.${action}` });
      expect(button.classList.contains('cindy-button')).toBe(true);
      expect(button.className).toContain(
        'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:',
      );
      expect(button.className).toContain(
        'enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:',
      );
      expect(button.getAttribute('data-press-feedback')).not.toBe('none');
    }
    expect(window.electronAPI.cindyMediaStorage.scan).not.toHaveBeenCalled();
    expect(window.electronAPI.cindyMediaStorage.cleanup).not.toHaveBeenCalled();
  });

  it('refreshes storage stats only when the refresh button is requested', async () => {
    render(<StorageManagementCard />);

    await waitFor(() => {
      expect(window.electronAPI.cindyMediaStorage.stats).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.refreshStatsButton' }),
    );

    await waitFor(() => {
      expect(window.electronAPI.cindyMediaStorage.stats).toHaveBeenCalledTimes(2);
    });
  });

  it('shows unknown storage values when a manual refresh fails', async () => {
    const api = storageApi();
    vi.mocked(api.stats).mockRejectedValueOnce(new Error('stats unavailable'));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ...window.electronAPI,
        cindyMediaStorage: api,
        localDb: { maintenance: maintenanceApi(), databaseSizeWarning: databaseSizeWarningApi() },
      },
    });
    render(<StorageManagementCard />);

    await waitFor(() => {
      expect(screen.getByText('settings.about.storage.unknown')).toBeTruthy();
      expect(screen.getByText('settings.about.storage.statsFailed')).toBeTruthy();
    });
  });

  it('queues a refresh requested while the current refresh is running', async () => {
    let resolveStats!: (value: StorageStatsResult) => void;
    const api = storageApi();
    vi.mocked(api.stats).mockImplementationOnce(
      () => new Promise((resolve) => { resolveStats = resolve; }),
    );
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ...window.electronAPI,
        cindyMediaStorage: api,
        localDb: { maintenance: maintenanceApi(), databaseSizeWarning: databaseSizeWarningApi() },
      },
    });
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.legacyImagesClearButton' }),
    );
    expect(api.stats).toHaveBeenCalledTimes(1);
    resolveStats({
      success: true,
      blobs: { totalCount: 0, totalBytes: 0, cacheCount: 0, cacheBytes: 0 },
      legacy: { bytes: 0, fileCount: 0 },
      fixedCaches: {
        legacyImages: { bytes: 0, fileCount: 0 },
        chatAttachments: { bytes: 0, fileCount: 0 },
      },
      deadDirs: [],
    });
    await waitFor(() => expect(api.stats).toHaveBeenCalledTimes(2));
  });

  it('shows unknown storage values when stats returns a business failure', async () => {
    const api = storageApi();
    vi.mocked(api.stats).mockResolvedValueOnce({
      success: false,
      blobs: { totalCount: 0, totalBytes: 0, cacheCount: 0, cacheBytes: 0 },
      legacy: { bytes: 0, fileCount: 0 },
      fixedCaches: {
        legacyImages: { bytes: 0, fileCount: 0 },
        chatAttachments: { bytes: 0, fileCount: 0 },
      },
      deadDirs: [],
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ...window.electronAPI,
        cindyMediaStorage: api,
        localDb: { maintenance: maintenanceApi(), databaseSizeWarning: databaseSizeWarningApi() },
      },
    });
    render(<StorageManagementCard />);

    await waitFor(() => {
      expect(screen.getByText('settings.about.storage.unknown')).toBeTruthy();
      expect(screen.getByText('settings.about.storage.statsFailed')).toBeTruthy();
    });
  });

  it('treats a null database measurement as a failed statistic', async () => {
    vi.mocked(window.electronAPI.localDb.databaseSizeWarning.measure).mockResolvedValue({
      databaseBytes: null,
    });
    render(<StorageManagementCard />);

    await waitFor(() => {
      expect(screen.getByText('settings.about.storage.statsFailed')).toBeTruthy();
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
    });
  });

  it('restores the persisted threshold when saving a new threshold fails', async () => {
    const warningApi = databaseSizeWarningApi();
    vi.mocked(warningApi.setSettings).mockRejectedValueOnce(new Error('write failed'));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        ...window.electronAPI,
        cindyMediaStorage: storageApi(),
        localDb: { maintenance: maintenanceApi(), databaseSizeWarning: warningApi },
      },
    });
    render(<StorageManagementCard />);

    const input = await screen.findByRole('spinbutton', {
      name: 'settings.about.storage.dbSizeWarningThresholdLabel',
    });
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.blur(input);

    await waitFor(() => {
      expect((input as HTMLInputElement).value).toBe('10');
    });
  });

  it('compares only database bytes with the reminder threshold', async () => {
    vi.mocked(window.electronAPI.localDb.databaseSizeWarning.measure).mockResolvedValue({
      databaseBytes: 1024 ** 3,
    });
    vi.mocked(window.electronAPI.cindyMediaStorage.stats).mockResolvedValue({
      success: true,
      blobs: { totalCount: 1, totalBytes: 20 * 1024 ** 3, cacheCount: 1, cacheBytes: 20 * 1024 ** 3 },
      legacy: { bytes: 0, fileCount: 0 },
      fixedCaches: {
        legacyImages: { bytes: 2 * 1024 ** 3, fileCount: 2 },
        chatAttachments: { bytes: 3 * 1024 ** 3, fileCount: 3 },
      },
      deadDirs: [],
    });
    render(<StorageManagementCard />);

    await waitFor(() => {
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('10');
      expect(screen.getByText('26.00 GB')).toBeTruthy();
    });
  });

  it('keeps database usage known when media statistics fail', async () => {
    vi.mocked(window.electronAPI.localDb.databaseSizeWarning.measure).mockResolvedValue({
      databaseBytes: 2 * 1024 ** 3,
    });
    vi.mocked(window.electronAPI.cindyMediaStorage.stats).mockRejectedValue(new Error('unavailable'));
    render(<StorageManagementCard />);

    await waitFor(() => {
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('20');
      expect(screen.getByText('settings.about.storage.statsFailed')).toBeTruthy();
    });
  });

  it('does not save on Enter, but persists when the threshold field loses focus', async () => {
    render(<StorageManagementCard />);
    await waitFor(() => {
      expect(window.electronAPI.localDb.databaseSizeWarning.getSettings).toHaveBeenCalled();
    });
    const input = screen.getByRole('spinbutton');
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(window.electronAPI.localDb.databaseSizeWarning.setSettings).not.toHaveBeenCalled();

    fireEvent.blur(input);
    await waitFor(() => {
      expect(window.electronAPI.localDb.databaseSizeWarning.setSettings).toHaveBeenCalledWith({
        thresholdGiB: 20,
      });
    });
  });

  it('keeps reset clickable after a threshold blur queues persistence', async () => {
    const api = window.electronAPI.localDb.databaseSizeWarning;
    vi.mocked(api.getSettings).mockResolvedValue({
      thresholdGiB: 25, disabled: false, isCustomized: true, defaultThresholdGiB: 10,
    });
    render(<StorageManagementCard />);
    const input = await screen.findByRole('spinbutton');
    const reset = await screen.findByRole('button', { name: 'settings.defaults.restore' });
    fireEvent.change(input, { target: { value: '30' } });
    fireEvent.blur(input);
    fireEvent.click(reset);

    await waitFor(() => expect(api.resetSettings).toHaveBeenCalledOnce());
  });

  it('restores warning overrides using the defaults returned by Main', async () => {
    const api = window.electronAPI.localDb.databaseSizeWarning;
    vi.mocked(api.getSettings).mockResolvedValue({
      thresholdGiB: 25, disabled: true, isCustomized: true, defaultThresholdGiB: 12,
    });
    vi.mocked(api.resetSettings).mockResolvedValue({
      thresholdGiB: 12, disabled: false, isCustomized: false, defaultThresholdGiB: 12,
    });
    render(<StorageManagementCard />);
    const reset = await screen.findByRole('button', { name: 'settings.defaults.restore' });
    expect((reset as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(reset);

    await waitFor(() => {
      expect(api.resetSettings).toHaveBeenCalledOnce();
      expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('12');
      expect(screen.getByRole('switch', {
        name: 'settings.about.storage.dbSizeWarningDisableLabel',
      }).getAttribute('aria-checked')).toBe('false');
      expect(screen.queryByRole('button', { name: 'settings.defaults.restore' })).toBeNull();
    });
    expect(api.setSettings).not.toHaveBeenCalled();
  });

  it('preserves warning settings and shows a localized error when reset fails', async () => {
    const api = window.electronAPI.localDb.databaseSizeWarning;
    vi.mocked(api.getSettings).mockResolvedValue({
      thresholdGiB: 25, disabled: true, isCustomized: true, defaultThresholdGiB: 10,
    });
    vi.mocked(api.resetSettings).mockRejectedValue(new Error('[INTERNAL] failed to reset settings'));
    render(<StorageManagementCard />);
    const reset = await screen.findByRole('button', { name: 'settings.defaults.restore' });
    expect((reset as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(reset);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('ipcError.INTERNAL'));
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('25');
    await waitFor(() => expect(
      (screen.getByRole('button', { name: 'settings.defaults.restore' }) as HTMLButtonElement).disabled,
    ).toBe(false));
  });

  it('subscribes to setting changes without recalculating storage and unsubscribes on unmount', async () => {
    const api = window.electronAPI.localDb.databaseSizeWarning;
    let notify!: () => void;
    const unsubscribe = vi.fn();
    vi.mocked(api.onChanged).mockImplementation((listener) => {
      notify = listener;
      return unsubscribe;
    });
    const view = render(<StorageManagementCard />);
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    const disabledSwitch = screen.getByRole('switch', {
      name: 'settings.about.storage.dbSizeWarningDisableLabel',
    });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalledOnce());
    expect(screen.queryByRole('button', { name: 'settings.defaults.restore' })).toBeNull();

    vi.mocked(api.getSettings).mockResolvedValue({
      thresholdGiB: 25, disabled: true, isCustomized: true, defaultThresholdGiB: 10,
    });
    act(() => notify());
    await waitFor(() => {
      expect(input.value).toBe('25');
      expect(disabledSwitch.getAttribute('aria-checked')).toBe('true');
      expect(
        (screen.getByRole('button', { name: 'settings.defaults.restore' }) as HTMLButtonElement).disabled,
      ).toBe(false);
    });

    vi.mocked(api.getSettings).mockResolvedValue({
      thresholdGiB: 10, disabled: false, isCustomized: false, defaultThresholdGiB: 10,
    });
    act(() => notify());
    await waitFor(() => {
      expect(input.value).toBe('10');
      expect(disabledSwitch.getAttribute('aria-checked')).toBe('false');
      expect(screen.queryByRole('button', { name: 'settings.defaults.restore' })).toBeNull();
    });
    expect(api.measure).toHaveBeenCalledOnce();
    expect(window.electronAPI.cindyMediaStorage.stats).toHaveBeenCalledOnce();
    expect(api.setSettings).not.toHaveBeenCalled();
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('preserves a draft during delayed hydration and notification reads', async () => {
    const api = window.electronAPI.localDb.databaseSizeWarning;
    let resolveSettings!: (value: Awaited<ReturnType<typeof api.getSettings>>) => void;
    vi.mocked(api.getSettings).mockImplementationOnce(() => new Promise((resolve) => {
      resolveSettings = resolve;
    }));
    let notify!: () => void;
    vi.mocked(api.onChanged).mockImplementation((listener) => {
      notify = listener;
      return vi.fn();
    });
    render(<StorageManagementCard />);
    await waitFor(() => expect(api.getSettings).toHaveBeenCalledOnce());
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '30' } });
    vi.mocked(api.getSettings).mockResolvedValue({
      thresholdGiB: 25, disabled: true, isCustomized: true, defaultThresholdGiB: 10,
    });
    await act(async () => {
      notify();
      resolveSettings({ thresholdGiB: 10, disabled: false, isCustomized: false, defaultThresholdGiB: 10 });
    });
    await waitFor(() => expect(screen.getByRole('switch', {
      name: 'settings.about.storage.dbSizeWarningDisableLabel',
    }).getAttribute('aria-checked')).toBe('true'));
    expect(input.value).toBe('30');
    fireEvent.blur(input);
    await waitFor(() => expect(api.setSettings).toHaveBeenCalledWith({ thresholdGiB: 30 }));
  });

  it('does not overwrite a newer draft when a save completes and emits a change', async () => {
    const api = window.electronAPI.localDb.databaseSizeWarning;
    let notify!: () => void;
    vi.mocked(api.onChanged).mockImplementation((listener) => {
      notify = listener;
      return vi.fn();
    });
    let resolveSave!: (value: Awaited<ReturnType<typeof api.setSettings>>) => void;
    vi.mocked(api.setSettings).mockImplementationOnce(() => new Promise((resolve) => {
      resolveSave = resolve;
    }));
    render(<StorageManagementCard />);
    await waitFor(() => expect(api.getSettings).toHaveBeenCalledOnce());
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.blur(input);
    await waitFor(() => expect(api.setSettings).toHaveBeenCalledOnce());
    fireEvent.change(input, { target: { value: '30' } });
    const saved = { thresholdGiB: 20, disabled: false, isCustomized: true, defaultThresholdGiB: 10 };
    vi.mocked(api.getSettings).mockResolvedValue(saved);
    await act(async () => {
      notify();
      resolveSave(saved);
    });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalledTimes(2));
    expect(input.value).toBe('30');
    fireEvent.blur(input);
    await waitFor(() => expect(api.setSettings).toHaveBeenLastCalledWith({ thresholdGiB: 30 }));
  });

  it('can return to the previous value while an earlier save is in flight', async () => {
    const api = window.electronAPI.localDb.databaseSizeWarning;
    let resolveSave!: (value: Awaited<ReturnType<typeof api.setSettings>>) => void;
    vi.mocked(api.setSettings).mockImplementationOnce(() => new Promise((resolve) => {
      resolveSave = resolve;
    }));
    render(<StorageManagementCard />);
    await waitFor(() => expect(api.getSettings).toHaveBeenCalledOnce());
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.blur(input);
    await waitFor(() => expect(api.setSettings).toHaveBeenCalledOnce());
    fireEvent.change(input, { target: { value: '10' } });
    fireEvent.blur(input);
    await act(async () => {
      resolveSave({ thresholdGiB: 20, disabled: false, isCustomized: true, defaultThresholdGiB: 10 });
    });
    await waitFor(() => expect(api.setSettings).toHaveBeenLastCalledWith({ thresholdGiB: 10 }));
    expect(input.value).toBe('10');
  });

  it.each(['', '0', '1025'])(
    'keeps invalid threshold %j visible with an associated error until corrected',
    async (value) => {
      render(<StorageManagementCard />);
      const api = window.electronAPI.localDb.databaseSizeWarning;
      await waitFor(() => expect(api.getSettings).toHaveBeenCalledOnce());
      const input = screen.getByRole('spinbutton') as HTMLInputElement;
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
      expect(input.value).toBe(value);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      const error = screen.getByText('settings.about.storage.dbSizeWarningThresholdInvalid');
      expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(error.id);
      expect(api.setSettings).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: '12' } });
      fireEvent.blur(input);
      await waitFor(() => expect(api.setSettings).toHaveBeenCalledWith({ thresholdGiB: 12 }));
      expect(input.getAttribute('aria-invalid')).toBeNull();
    },
  );

  it.each([
    ['[UNSUPPORTED_CAPABILITY] unavailable', 'settings.about.storage.legacyImagesClearUnavailable'],
    ['[INTERNAL] failed', 'settings.about.storage.legacyImagesClearFailed'],
  ])('explains why image cache cleanup did not run: %s', async (message, key) => {
    vi.mocked(window.electronAPI.cindyMediaStorage.clearLegacyImagesDir).mockRejectedValue(new Error(message));
    render(<StorageManagementCard />);
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.legacyImagesClearButton' }),
    );
    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(key));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('opens the fixed legacy image directory through the dedicated API', async () => {
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.legacyImagesOpenButton' }),
    );

    await waitFor(() => {
      expect(window.electronAPI.cindyMediaStorage.openLegacyImagesDir).toHaveBeenCalledWith();
    });
  });

  it('reports when Main cannot open the fixed legacy directory', async () => {
    vi.mocked(window.electronAPI.cindyMediaStorage.openLegacyImagesDir).mockResolvedValue({
      opened: false,
    });
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.legacyImagesOpenButton' }),
    );

    await waitFor(() => {
      expect(toast.info).toHaveBeenCalledWith(
        'settings.about.storage.legacyImagesDirectoryMissing',
      );
    });
  });

  it('opens the fixed chat attachment directory through the dedicated API', async () => {
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.chatAttachmentsOpenButton' }),
    );

    await waitFor(() => {
      expect(window.electronAPI.cindyMediaStorage.openChatAttachmentsDir).toHaveBeenCalledWith();
    });
  });

  it('requests image cache cleanup through the privileged API', async () => {
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.legacyImagesClearButton' }),
    );

    await waitFor(() => {
      expect(window.electronAPI.cindyMediaStorage.clearLegacyImagesDir).toHaveBeenCalledWith();
      expect(toast.success).toHaveBeenCalledWith('settings.about.storage.legacyImagesCleared');
    });
  });

  it('does not report success when native confirmation is cancelled', async () => {
    vi.mocked(window.electronAPI.cindyMediaStorage.clearChatAttachmentsDir).mockResolvedValue({
      cleared: false,
    });
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.chatAttachmentsClearButton' }),
    );

    await waitFor(() => {
      expect(window.electronAPI.cindyMediaStorage.clearChatAttachmentsDir).toHaveBeenCalledWith();
    });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('clears the chat attachment cache without passing a path', async () => {
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.chatAttachmentsClearButton' }),
    );

    await waitFor(() => {
      expect(window.electronAPI.cindyMediaStorage.clearChatAttachmentsDir).toHaveBeenCalledWith();
      expect(toast.success).toHaveBeenCalledWith('settings.about.storage.chatAttachmentsCleared');
    });
  });
});

describe('StorageManagementCard database cleanup', () => {
  it('maps serialized IPC scan failures to localized messages', async () => {
    vi.mocked(window.electronAPI.localDb.maintenance.scan).mockRejectedValueOnce(
      new Error(
        'Error invoking remote method: Error: [PRECONDITION_FAILED] active database owner changed',
      ),
    );
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }),
    );

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('ipcError.PRECONDITION_FAILED');
    });
    expect(toast.error).not.toHaveBeenCalledWith(
      expect.stringContaining('active database owner changed'),
    );
  });

  it('maps serialized IPC scheduling failures to localized messages', async () => {
    vi.mocked(window.electronAPI.localDb.maintenance.schedule).mockRejectedValueOnce(
      new Error(
        'Error invoking remote method: Error: [PRECONDITION_FAILED] active database owner changed',
      ),
    );
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }),
    );
    await screen.findByRole('alertdialog', {
      name: 'settings.about.storage.dbSlimmingScanResultTitle',
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingConfirmButton' }),
    );

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('ipcError.PRECONDITION_FAILED');
    });
    expect(toast.error).not.toHaveBeenCalledWith(
      expect.stringContaining('active database owner changed'),
    );
  });

  it('offers only 7 days, 1 month, 3 months, and 6 months, defaulting to 7 days', async () => {
    render(<StorageManagementCard />);

    await waitFor(() => expect(
      screen.getByRole('switch', { name: 'taskManagement.enabled' }).hasAttribute('disabled'),
    ).toBe(false));
    const threshold = screen.getByRole('combobox', { name: 'settings.about.storage.dbSlimmingArchiveAgeLabel' });
    expect(threshold.textContent).toContain(
      'settings.about.storage.dbSlimmingArchiveAgeOption7Days',
    );
    fireEvent.click(threshold);
    const options = screen.getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      'settings.about.storage.dbSlimmingArchiveAgeOption7Days',
      'settings.about.storage.dbSlimmingArchiveAgeOption1',
      'settings.about.storage.dbSlimmingArchiveAgeOption3',
      'settings.about.storage.dbSlimmingArchiveAgeOption6',
    ]);
    fireEvent.click(options[0]!);
    expect(
      (screen.getByRole('checkbox', {
        name: 'settings.about.storage.dbSlimmingBackupLabel',
      }) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(screen.getByText('settings.about.storage.dbSlimmingBackupLabel'));
    expect(
      (screen.getByRole('checkbox', {
        name: 'settings.about.storage.dbSlimmingBackupLabel',
      }) as HTMLInputElement).checked,
    ).toBe(false);
    fireEvent.click(screen.getByText('settings.about.storage.dbSlimmingBackupLabel'));
    const scanButton = screen.getByRole('button', {
      name: 'settings.about.storage.dbSlimmingScanButton',
    });
    fireEvent.click(scanButton);

    await waitFor(() => {
      expect(window.electronAPI.localDb.maintenance.scan).toHaveBeenCalledWith({
        archiveAgeMonths: '7-days',
        includeActiveTasks: false,
      });
    });
    await waitFor(() => expect(scanButton.getAttribute('aria-busy')).toBeNull());
    expect(
      await screen.findByRole('alertdialog', {
        name: 'settings.about.storage.dbSlimmingScanResultTitle',
      }),
    ).toBeTruthy();
  });

  it('keeps active-task cleanup off until the warning is confirmed', async () => {
    render(<StorageManagementCard />);

    const activeSwitch = screen.getByRole('switch', {
      name: 'settings.about.storage.dbSlimmingIncludeActiveLabel',
    });
    expect(activeSwitch.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(activeSwitch);
    const warning = await screen.findByRole('alertdialog', {
      name: 'settings.about.storage.dbSlimmingIncludeActiveConfirmTitle',
    });
    expect(activeSwitch.getAttribute('aria-checked')).toBe('false');
    const confirmButton = screen.getByRole('button', {
      name: 'settings.about.storage.dbSlimmingIncludeActiveConfirmButton',
    });
    await waitFor(() => expect(document.activeElement).toBe(confirmButton));
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.about.storage.dbSlimmingIncludeActiveCancelButton',
      }),
    );
    await waitFor(() => expect(warning.getAttribute('data-state')).toBe('closed'));
    expect(activeSwitch.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(activeSwitch);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.about.storage.dbSlimmingIncludeActiveConfirmButton',
      }),
    );
    await waitFor(() => expect(activeSwitch.getAttribute('aria-checked')).toBe('true'));

    fireEvent.click(activeSwitch);
    expect(activeSwitch.getAttribute('aria-checked')).toBe('false');
    expect(
      screen.queryByRole('alertdialog', {
        name: 'settings.about.storage.dbSlimmingIncludeActiveConfirmTitle',
      }),
    ).toBeNull();

    fireEvent.click(activeSwitch);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.about.storage.dbSlimmingIncludeActiveConfirmButton',
      }),
    );
    await waitFor(() => expect(activeSwitch.getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }),
    );

    await waitFor(() => {
      expect(window.electronAPI.localDb.maintenance.scan).toHaveBeenCalledWith({
        archiveAgeMonths: '7-days',
        includeActiveTasks: true,
      });
    });
    expect(
      await screen.findByText('settings.about.storage.dbSlimmingReportTasksWithActive'),
    ).toBeTruthy();
  });

  it.each([
    ['[DB_SCAN_TIMEOUT] database scan timed out', 'ipcError.DB_SCAN_TIMEOUT'],
    ['[INTERNAL] SELECT secret FROM private.db', 'settings.about.storage.dbSlimmingScanFailed'],
    ['private.db', 'settings.about.storage.dbSlimmingScanFailed'],
  ])('shows a safe persistent scan failure and unlocks retry for %s', async (message, key) => {
    vi.mocked(window.electronAPI.localDb.maintenance.scan).mockRejectedValueOnce(
      new Error(`Error invoking remote method 'local-db:maintenance:scan': Error: ${message}`),
    );
    render(<StorageManagementCard />);
    const button = screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' });
    fireEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toBe(key);
    expect(document.body.textContent).not.toContain('private.db');
    expect(document.body.dataset.appInteractionLocked).not.toBe('1');
    fireEvent.click(button);
    await screen.findByText('settings.about.storage.dbSlimmingReportTasks');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('locks the full window while a database scan is running, then shows results in a dialog', async () => {
    let resolveScan!: (value: Awaited<ReturnType<ReturnType<typeof maintenanceApi>['scan']>>) => void;
    vi.mocked(window.electronAPI.localDb.maintenance.scan).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveScan = resolve;
        }),
    );
    render(<StorageManagementCard />);

    const scanButton = screen.getByRole('button', {
      name: 'settings.about.storage.dbSlimmingScanButton',
    });
    fireEvent.click(scanButton);

    await waitFor(() => {
      expect(scanButton.getAttribute('aria-busy')).toBe('true');
      expect((scanButton as HTMLButtonElement).disabled).toBe(true);
    });
    const persistentDialog = screen.getByRole('alertdialog', {
      name: 'settings.about.storage.dbSlimmingScanLoading',
    });
    expect(persistentDialog.className).not.toContain('animate-confirm');
    expect(persistentDialog.parentElement?.className ?? '').not.toContain('animate-confirm');
    expect(document.body.dataset.appInteractionLocked).toBe('1');

    await act(async () => {
      resolveScan({
        scanId: 'scan-busy',
        archiveAgeMonths: '7-days',
        includeActiveTasks: false,
        scannedAt: 1_000,
        archivedBeforeMs: 500,
        activeTaskCount: 0,
        deletedTaskCount: 1,
        archivedTaskCount: 2,
        messageCount: 3,
        estimatedMessageBytes: 100,
        databaseBytes: 1_000,
        temporaryBytesRequired: 2_000,
        databaseVolumeFreeBytes: 10_000,
      });
    });
    await waitFor(() => expect((scanButton as HTMLButtonElement).disabled).toBe(false));
    const report = await screen.findByText('settings.about.storage.dbSlimmingReportTasks');
    const resultDialog = report.closest('[role="alertdialog"]');
    expect(resultDialog).toBe(persistentDialog);
    const confirmButton = screen.getByRole('button', {
      name: 'settings.about.storage.dbSlimmingConfirmButton',
    });
    await waitFor(() => expect(document.activeElement).toBe(confirmButton));
    expect(
      screen.queryByRole('alertdialog', {
        name: 'settings.about.storage.dbSlimmingScanLoading',
      }),
    ).toBeNull();
    expect(document.body.dataset.appInteractionLocked).toBe('1');
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.cancelButton' }),
    );
    await waitFor(() => expect(document.body.dataset.appInteractionLocked).toBeUndefined());
  });

  it('passes only main-issued scan and directory grants and stays locked while restarting', async () => {
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.about.storage.dbSlimmingChooseDirectoryButton',
      }),
    );
    await waitFor(() => {
      expect(window.electronAPI.localDb.maintenance.chooseBackupDirectory).toHaveBeenCalledWith();
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }),
    );
    await screen.findByText('settings.about.storage.dbSlimmingReportTasks');
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingConfirmButton' }),
    );

    await waitFor(() => {
      expect(window.electronAPI.localDb.maintenance.schedule).toHaveBeenCalledWith({
        scanId: 'scan-1',
        backupEnabled: true,
        backupDirectoryGrantId: 'directory-grant',
      });
    });
    expect(
      await screen.findByRole('alertdialog', {
        name: 'settings.about.storage.dbSlimmingExecutionLoading',
      }),
    ).toBeTruthy();
    expect(document.body.dataset.appInteractionLocked).toBe('1');
  });

  async function confirmScheduledRestart() {
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }),
    );
    await screen.findByRole('alertdialog', {
      name: 'settings.about.storage.dbSlimmingScanResultTitle',
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingConfirmButton' }),
    );
  }

  it('unlocks for an explicit retry only after the Host reports this restart was refused', async () => {
    const maintenance = window.electronAPI.localDb.maintenance;
    const refusal = Promise.withResolvers<{ outcome: 'accepted' | 'refused' }>();
    vi.mocked(maintenance.schedule)
      .mockResolvedValueOnce({ scheduled: true, restartAttempt: 'attempt-1' })
      .mockResolvedValueOnce({ scheduled: true, restartAttempt: 'attempt-2' });
    vi.mocked(maintenance.restartOutcome)
      .mockRejectedValueOnce(new Error('Error invoking remote method: Error: [RESULT_UNKNOWN] answer never arrived'))
      .mockImplementationOnce(() => refusal.promise)
      .mockResolvedValueOnce({ outcome: 'accepted' });
    render(<StorageManagementCard />);
    await confirmScheduledRestart();

    await waitFor(() => expect(maintenance.restartOutcome).toHaveBeenCalledTimes(2));
    expect(vi.mocked(maintenance.restartOutcome).mock.calls).toEqual([['attempt-1'], ['attempt-1']]);
    expect(
      screen.getByRole('alertdialog', { name: 'settings.about.storage.dbSlimmingExecutionLoading' }),
    ).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();

    refusal.resolve({ outcome: 'refused' });
    expect(
      await screen.findByRole('alertdialog', {
        name: 'settings.about.storage.dbSlimmingScanResultTitle',
      }),
    ).toBeTruthy();
    expect(toast.error).toHaveBeenCalledWith('settings.about.storage.dbSlimmingRestartRefused');
    expect(
      screen.queryByRole('alertdialog', { name: 'settings.about.storage.dbSlimmingExecutionLoading' }),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingConfirmButton' }),
    );
    await waitFor(() => expect(maintenance.restartOutcome).toHaveBeenLastCalledWith('attempt-2'));
    expect(maintenance.schedule).toHaveBeenCalledTimes(2);
    expect(
      await screen.findByRole('alertdialog', {
        name: 'settings.about.storage.dbSlimmingExecutionLoading',
      }),
    ).toBeTruthy();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(document.body.dataset.appInteractionLocked).toBe('1');
  });

  it('stops waiting, unlocks, and rereads the result when the account generation changes', async () => {
    const maintenance = window.electronAPI.localDb.maintenance;
    vi.mocked(maintenance.schedule).mockResolvedValueOnce({ scheduled: true, restartAttempt: 'attempt-1' });
    vi.mocked(maintenance.restartOutcome).mockRejectedValueOnce(
      new Error('Error invoking remote method: Error: [OWNER_CHANGED] The active account changed; try again'),
    );
    render(<StorageManagementCard />);
    await confirmScheduledRestart();

    await waitFor(() => expect(maintenance.restartOutcome).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(
        screen.queryByRole('alertdialog', {
          name: 'settings.about.storage.dbSlimmingExecutionLoading',
        }),
      ).toBeNull();
    });
    expect(document.body.dataset.appInteractionLocked).toBeUndefined();
    expect(toast.error).not.toHaveBeenCalled();
    await waitFor(() => expect(maintenance.getLastResult).toHaveBeenCalledTimes(2));
    expect(maintenance.restartOutcome).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }),
    );
    await waitFor(() => expect(maintenance.scan).toHaveBeenCalledTimes(2));
  });

  it('stays locked when the restart outcome cannot be confirmed', async () => {
    const maintenance = window.electronAPI.localDb.maintenance;
    vi.mocked(maintenance.schedule).mockResolvedValueOnce({ scheduled: true, restartAttempt: 'attempt-1' });
    vi.mocked(maintenance.restartOutcome).mockRejectedValueOnce(
      new Error('Error invoking remote method: Error: [PRECONDITION_FAILED] Original database maintenance scope unavailable'),
    );
    render(<StorageManagementCard />);
    await confirmScheduledRestart();

    await waitFor(() => expect(maintenance.restartOutcome).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(
      screen.getByRole('alertdialog', { name: 'settings.about.storage.dbSlimmingExecutionLoading' }),
    ).toBeTruthy();
    expect(
      screen.queryByRole('alertdialog', { name: 'settings.about.storage.dbSlimmingScanResultTitle' }),
    ).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(document.body.dataset.appInteractionLocked).toBe('1');
  });

  it('restores the locked scan result when restart scheduling is cancelled', async () => {
    vi.mocked(window.electronAPI.localDb.maintenance.schedule).mockResolvedValueOnce({
      scheduled: false,
    });
    render(<StorageManagementCard />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }),
    );
    await screen.findByRole('alertdialog', {
      name: 'settings.about.storage.dbSlimmingScanResultTitle',
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingConfirmButton' }),
    );

    await waitFor(() => {
      expect(window.electronAPI.localDb.maintenance.schedule).toHaveBeenCalledWith({
        scanId: 'scan-1',
        backupEnabled: true,
      });
      expect(
        screen.queryByRole('alertdialog', {
          name: 'settings.about.storage.dbSlimmingExecutionLoading',
        }),
      ).toBeNull();
    });
    expect(
      await screen.findByRole('alertdialog', {
        name: 'settings.about.storage.dbSlimmingScanResultTitle',
      }),
    ).toBeTruthy();
    expect(document.body.dataset.appInteractionLocked).toBe('1');
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.cancelButton' }),
    );
    await waitFor(() => expect(document.body.dataset.appInteractionLocked).toBeUndefined());
  });

  it('only requests archive counts on demand and allows retry after a preview error', async () => {
    const preview = vi.mocked(window.electronAPI.taskManagement.preview);
    preview.mockRejectedValueOnce(new Error('offline'));
    render(<StorageManagementCard />);
    const button = await screen.findByRole('button', { name: 'taskManagement.preview' });
    expect(preview).not.toHaveBeenCalled();
    fireEvent.click(button);
    await screen.findByText('taskManagement.loadFailed');
    fireEvent.click(button);
    await screen.findByText('taskManagement.candidateCount');
    expect(preview).toHaveBeenCalledWith(7);
    expect(translateMock).toHaveBeenCalledWith('taskManagement.keptCount', { count: 23 });
    expect(screen.queryByText('taskManagement.loadFailed')).toBeNull();
  });

  it('renders proportional composition segments, inline cache sizes, and hides auto-archive reset at defaults', async () => {
    vi.mocked(window.electronAPI.localDb.databaseSizeWarning.measure).mockResolvedValue({
      databaseBytes: 4 * 1024 ** 3,
    });
    vi.mocked(window.electronAPI.cindyMediaStorage.stats).mockResolvedValue({
      success: true,
      blobs: { totalCount: 3, totalBytes: 2 * 1024 ** 3, cacheCount: 1, cacheBytes: 512 * 1024 ** 2 },
      legacy: { bytes: 0, fileCount: 0 },
      fixedCaches: {
        legacyImages: { bytes: 120 * 1024 ** 2, fileCount: 4 },
        chatAttachments: { bytes: 40 * 1024 ** 2, fileCount: 2 },
      },
      remoteMedia: { bytes: 150 * 1024 ** 2, fileCount: 5 },
      deadDirs: [],
    });
    render(<StorageManagementCard />);

    const bar = await screen.findByRole('progressbar');
    await waitFor(() => {
      expect(bar.querySelectorAll('span').length).toBe(4);
    });
    expect(bar.getAttribute('aria-label')).toBe('settings.about.storage.overviewTitle');
    expect(bar.getAttribute('aria-valuetext')).toContain('6.16 GB');
    expect(bar.getAttribute('aria-valuetext')).toContain('4.00 GB');
    expect(screen.getAllByText('120.0 MB').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('40.0 MB').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('150.0 MB')).toBeTruthy();
    expect(screen.getByText('settings.about.storage.locationsSectionTitle')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'taskManagement.reset' })).toBeNull();
  });

  it('displays unclamped threshold percentage when database exceeds warning threshold while clamping progressbar', async () => {
    vi.mocked(window.electronAPI.localDb.databaseSizeWarning.getSettings).mockResolvedValue({
      thresholdGiB: 2,
      disabled: false,
      isCustomized: true,
      defaultThresholdGiB: 10,
    });
    vi.mocked(window.electronAPI.localDb.databaseSizeWarning.measure).mockResolvedValue({
      databaseBytes: 4 * 1024 ** 3,
    });
    render(<StorageManagementCard />);

    const bar = await screen.findByRole('progressbar');
    await waitFor(() => {
      expect(bar.getAttribute('aria-valuenow')).toBe('100');
      expect(translateMock).toHaveBeenCalledWith('settings.about.storage.databaseThresholdStatus', {
        percent: 200,
        threshold: 2,
      });
    });
  });

  it('enables database slimming confirmation and sums auxiliary reclaimable counts when archived messageCount is zero', async () => {
    vi.mocked(window.electronAPI.localDb.maintenance.scan).mockResolvedValueOnce({
      scanId: 'scan-aux-only',
      archiveAgeMonths: '7-days',
      includeActiveTasks: false,
      scannedAt: 1_000,
      archivedBeforeMs: 500,
      activeTaskCount: 0,
      deletedTaskCount: 0,
      archivedTaskCount: 0,
      messageCount: 0,
      estimatedMessageBytes: 0,
      auxReclaimableCount: 15,
      auxReclaimableBytes: 32_768,
      databaseBytes: 1_000,
      temporaryBytesRequired: 2_000,
      databaseVolumeFreeBytes: 10_000,
    });
    render(<StorageManagementCard />);

    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }),
    );
    const confirmButton = await screen.findByRole('button', {
      name: 'settings.about.storage.dbSlimmingConfirmButton',
    });
    expect((confirmButton as HTMLButtonElement).disabled).toBe(false);
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.dbSlimmingReportMessages', {
      count: 15,
      size: '32.0 KB',
    });
  });
});
