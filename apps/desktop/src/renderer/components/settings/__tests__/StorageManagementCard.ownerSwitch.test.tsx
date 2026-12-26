// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { StorageManagementCard } from '../StorageManagementCard';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { __testing, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { size?: string }) => (options?.size ? `${key}|${options.size}` : key),
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/composerDraftStore', () => ({
  getAllDraftAttachmentUrls: () => [],
  subscribeAllDraftPresence: () => () => undefined,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'storage-test-owner', dataOwnerGeneration: 1, dataOwnerRecoveryEpoch: 0 }),
  useOptionalDataOwnerGeneration: () => 1,
}));

const mediaStats = {
  success: true,
  blobs: { totalCount: 0, totalBytes: 0, cacheCount: 0, cacheBytes: 0 },
  legacy: { bytes: 0, fileCount: 0 },
  fixedCaches: { legacyImages: { bytes: 0, fileCount: 0 }, chatAttachments: { bytes: 0, fileCount: 0 } },
  deadDirs: [],
};

beforeEach(() => { __testing.reset(); });
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
});

it('replaces the previous owner database usage and remeasures when the data owner changes', async () => {
  const measure = vi.fn()
    .mockResolvedValueOnce({ databaseBytes: 1024 * 1024 })
    .mockResolvedValueOnce({ databaseBytes: 5 * 1024 * 1024 });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    cindyMediaStorage: { stats: vi.fn(async () => mediaStats), reportDraftUrls: vi.fn() },
    taskManagement: {
      read: vi.fn(async () => ({ enabled: false, days: 7 })),
      preview: vi.fn(async () => ({ candidateCount: 0, keptCount: 0, lastCheckAt: null })),
      onChanged: () => () => undefined,
      onArchived: () => () => undefined,
    },
    localDb: {
      maintenance: { getLastResult: vi.fn(async () => null) },
      databaseSizeWarning: {
        getStatus: vi.fn(async () => ({ databaseBytes: 0 })),
        measure,
        getSettings: vi.fn(async () => ({ thresholdGiB: 10, disabled: false, isCustomized: false, defaultThresholdGiB: 10 })),
        onChanged: () => () => undefined,
      },
    },
  } });
  setDataOwnerGeneration('owner-a', 1);
  render(<ConfirmDialogProvider><StorageManagementCard /></ConfirmDialogProvider>);
  await screen.findByText('settings.about.storage.databaseUsage|1.0 MB');

  act(() => setDataOwnerGeneration('owner-b', 2));
  await waitFor(() => expect(screen.queryByText('settings.about.storage.databaseUsage|1.0 MB')).toBeNull());
  await screen.findByText('settings.about.storage.databaseUsage|5.0 MB');
  expect(measure).toHaveBeenCalledTimes(2);
});
