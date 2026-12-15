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
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import type {
  DbSlimmingScanInput,
  DbSlimmingScanResult,
} from '../../../../shared/localDbMaintenance';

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

function scanResult(overrides: Partial<DbSlimmingScanResult> = {}): DbSlimmingScanResult {
  return {
    scanId: 'scan-1',
    archiveAgeMonths: '7-days',
    includeActiveTasks: false,
    scope: 'all',
    includeCompanionTasks: false,
    workingDirs: [],
    scannedAt: 1_000,
    archivedBeforeMs: 500,
    activeTaskCount: 0,
    deletedTaskCount: 1,
    archivedTaskCount: 2,
    automationTaskCount: 0,
    protectedCompanionTaskCount: 0,
    messageCount: 3,
    estimatedMessageBytes: 100,
    projects: [],
    databaseBytes: 1_000,
    temporaryBytesRequired: 2_000,
    databaseVolumeFreeBytes: 10_000,
    ...overrides,
  };
}

function maintenanceApi() {
  return {
    getLastResult: vi.fn(async () => null),
    scan: vi.fn(async (input: DbSlimmingScanInput) => scanResult({
      archiveAgeMonths: input.archiveAgeMonths,
      includeActiveTasks: input.includeActiveTasks === true,
      scope: input.scope ?? 'all',
      includeCompanionTasks: input.includeCompanionTasks === true,
      workingDirs: input.workingDirs ?? [],
      activeTaskCount: input.includeActiveTasks ? 4 : 0,
    })),
    chooseBackupDirectory: vi.fn(async () => ({
      selected: true as const,
      grantId: 'directory-grant',
      displayPath: 'D:\\Backups',
    })),
    schedule: vi.fn(async () => ({ scheduled: true as const })),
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
        read: vi.fn(async () => ({ enabled: false, days: 7 })),
        preview: vi.fn(async () => ({ candidateCount: 0, keptCount: 23, lastCheckAt: null })),
        onChanged: vi.fn(() => () => undefined),
        onArchived: vi.fn(() => () => undefined),
      },
      localDb: { maintenance: maintenanceApi(), databaseSizeWarning: databaseSizeWarningApi() },
    },
  });
});

afterEach(cleanup);

describe('StorageManagementCard fixed cache directories', () => {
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

  it('offers 1 day through 6 months, defaulting to 7 days', async () => {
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
      'settings.about.storage.dbSlimmingArchiveAgeOption1Day',
      'settings.about.storage.dbSlimmingArchiveAgeOption3Days',
      'settings.about.storage.dbSlimmingArchiveAgeOption7Days',
      'settings.about.storage.dbSlimmingArchiveAgeOption1',
      'settings.about.storage.dbSlimmingArchiveAgeOption3',
      'settings.about.storage.dbSlimmingArchiveAgeOption6',
    ]);
    fireEvent.click(options[2]!);
    expect(
      screen.queryByRole('alertdialog', {
        name: 'settings.about.storage.dbSlimmingShortRetentionConfirmTitle',
      }),
    ).toBeNull();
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
        scope: 'all',
        includeCompanionTasks: false,
        workingDirs: [],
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
        scope: 'all',
        includeCompanionTasks: false,
        workingDirs: [],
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
      resolveScan(scanResult({ scanId: 'scan-busy' }));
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

  it.each([
    ['1-day', 0, 'settings.about.storage.dbSlimmingArchiveAgeOption1Day'],
    ['3-days', 1, 'settings.about.storage.dbSlimmingArchiveAgeOption3Days'],
  ] as const)('asks before switching to the short %s period and keeps the current period when declined', async (age, optionIndex, label) => {
    translateMock.mockClear();
    render(<StorageManagementCard />);
    const period = screen.getByRole('combobox', { name: 'settings.about.storage.dbSlimmingArchiveAgeLabel' });

    fireEvent.click(period);
    fireEvent.click(screen.getAllByRole('option')[optionIndex]!);
    const warning = await screen.findByRole('alertdialog', {
      name: 'settings.about.storage.dbSlimmingShortRetentionConfirmTitle',
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingShortRetentionCancelButton' }),
    );
    await waitFor(() => expect(warning.getAttribute('data-state')).toBe('closed'));
    expect(period.textContent).toContain('settings.about.storage.dbSlimmingArchiveAgeOption7Days');

    fireEvent.click(period);
    fireEvent.click(screen.getAllByRole('option')[optionIndex]!);
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.about.storage.dbSlimmingShortRetentionConfirmButton' }),
    );
    await waitFor(() => expect(period.textContent).toContain(label));
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }),
    );

    await waitFor(() => {
      expect(window.electronAPI.localDb.maintenance.scan).toHaveBeenCalledWith({
        archiveAgeMonths: age,
        includeActiveTasks: false,
        scope: 'all',
        includeCompanionTasks: false,
        workingDirs: [],
      });
    });
    expect(await screen.findByText('settings.about.storage.dbSlimmingReportShortRetention')).toBeTruthy();
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.dbSlimmingReportShortRetention', {
      age: label,
    });
  });

  it('sends the scope, buddy conversation and project choices and never widens a chosen project', async () => {
    translateMock.mockClear();
    vi.mocked(window.electronAPI.localDb.maintenance.scan).mockImplementation(async (input) => scanResult({
      archiveAgeMonths: input.archiveAgeMonths,
      scope: input.scope ?? 'all',
      includeCompanionTasks: input.includeCompanionTasks === true,
      workingDirs: input.workingDirs ?? [],
      projects: input.workingDirs?.length
        ? []
        : [
            { workingDir: '/work/alpha/app', taskCount: 3, messageCount: 9 },
            { workingDir: '/work/beta/app', taskCount: 1, messageCount: 2 },
            { workingDir: '/work/tools', taskCount: 1, messageCount: 1 },
          ],
    }));
    render(<StorageManagementCard />);
    expect(
      screen.queryByRole('combobox', { name: 'settings.about.storage.dbSlimmingProjectLabel' }),
    ).toBeNull();

    const scope = screen.getByRole('combobox', { name: 'settings.about.storage.dbSlimmingScopeLabel' });
    expect(scope.textContent).toContain('settings.about.storage.dbSlimmingScopeOptionAll');
    fireEvent.click(scope);
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'settings.about.storage.dbSlimmingScopeOptionAll',
      'settings.about.storage.dbSlimmingScopeOptionAutomation',
    ]);
    fireEvent.click(screen.getAllByRole('option')[1]!);
    const companions = screen.getByRole('switch', {
      name: 'settings.about.storage.dbSlimmingIncludeCompanionsLabel',
    });
    expect(companions.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(companions);
    expect(companions.getAttribute('aria-checked')).toBe('true');
    const scanButton = screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' });
    fireEvent.click(scanButton);

    await waitFor(() => {
      expect(window.electronAPI.localDb.maintenance.scan).toHaveBeenLastCalledWith({
        archiveAgeMonths: '7-days',
        includeActiveTasks: false,
        scope: 'automation',
        includeCompanionTasks: true,
        workingDirs: [],
      });
    });
    await screen.findByRole('alertdialog', { name: 'settings.about.storage.dbSlimmingScanResultTitle' });
    fireEvent.click(screen.getByRole('button', { name: 'settings.about.storage.cancelButton' }));
    await waitFor(() => expect(document.body.dataset.appInteractionLocked).toBeUndefined());

    const project = screen.getByRole('combobox', { name: 'settings.about.storage.dbSlimmingProjectLabel' });
    expect(project.textContent).toContain('settings.about.storage.dbSlimmingProjectOptionAll');
    fireEvent.click(project);
    expect(screen.getAllByRole('option')).toHaveLength(4);
    expect(screen.getByRole('option', { name: 'beta/app' }).getAttribute('title')).toBe('/work/beta/app');
    expect(screen.getByRole('option', { name: 'tools' }).getAttribute('title')).toBe('/work/tools');
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.dbSlimmingProjectOptionDescription', {
      tasks: 3,
      messages: 9,
    });
    fireEvent.click(screen.getByRole('option', { name: 'alpha/app' }));
    fireEvent.click(scanButton);

    await waitFor(() => {
      expect(window.electronAPI.localDb.maintenance.scan).toHaveBeenLastCalledWith({
        archiveAgeMonths: '7-days',
        includeActiveTasks: false,
        scope: 'automation',
        includeCompanionTasks: true,
        workingDirs: ['/work/alpha/app'],
      });
    });
    expect(await screen.findByText('settings.about.storage.dbSlimmingReportProjects')).toBeTruthy();
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.dbSlimmingReportProjects', {
      projects: 'app',
    });
    expect(project.textContent).toContain('app');
    expect(project.textContent).not.toContain('settings.about.storage.dbSlimmingProjectOptionAll');
  });

  it('reports automation sessions and skipped buddy conversations from the scan', async () => {
    translateMock.mockClear();
    vi.mocked(window.electronAPI.localDb.maintenance.scan).mockResolvedValueOnce(
      scanResult({ automationTaskCount: 2, protectedCompanionTaskCount: 5 }),
    );
    render(<StorageManagementCard />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }));

    expect(await screen.findByText('settings.about.storage.dbSlimmingReportAutomation')).toBeTruthy();
    expect(screen.getByText('settings.about.storage.dbSlimmingReportSkippedCompanions')).toBeTruthy();
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.dbSlimmingReportAutomation', { count: 2 });
    expect(translateMock).toHaveBeenCalledWith('settings.about.storage.dbSlimmingReportSkippedCompanions', {
      count: 5,
    });
    expect(screen.queryByText('settings.about.storage.dbSlimmingReportProjects')).toBeNull();
    expect(screen.queryByText('settings.about.storage.dbSlimmingReportShortRetention')).toBeNull();
  });

  it('omits the skipped line once buddy conversations are included and the automation line for automation-only scans', async () => {
    vi.mocked(window.electronAPI.localDb.maintenance.scan).mockResolvedValueOnce(
      scanResult({ scope: 'automation', includeCompanionTasks: true, automationTaskCount: 3 }),
    );
    render(<StorageManagementCard />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.about.storage.dbSlimmingScanButton' }));

    expect(await screen.findByText('settings.about.storage.dbSlimmingReportTasks')).toBeTruthy();
    expect(screen.queryByText('settings.about.storage.dbSlimmingReportAutomation')).toBeNull();
    expect(screen.queryByText('settings.about.storage.dbSlimmingReportSkippedCompanions')).toBeNull();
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
});
