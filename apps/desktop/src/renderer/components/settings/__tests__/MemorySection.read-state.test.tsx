// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { MemorySection } from '../MemorySection';

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
afterEach(cleanup);

const ready = { maker: true, claudeCode: true, codex: true, pi: true, isCustomized: false };
type ReadMemorySettings = () => Promise<{ legacyMigrationPending?: boolean } & typeof ready>;
function mount(read: ReadMemorySettings) {
  Object.assign(window, { electronAPI: { maker: {
    memoryGet: async () => ({ enabled: false }),
    memoryGetSettings: read,
    memoryGetSettingsState: read,
  } } });
  render(<ConfirmDialogProvider><MemorySection /></ConfirmDialogProvider>);
}

// 生产设置页。损坏设置返回失败时，空窗口缓存不能让开关冒充已启用。
it('hides the default switch on a read failure and retries the authoritative settings', async () => {
  const read = vi.fn<ReadMemorySettings>()
    .mockRejectedValueOnce(new Error('Settings unreadable')).mockResolvedValue(ready);
  mount(read);
  await screen.findByText('cloudSettings.readFailed');
  expect(screen.queryByRole('switch')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
  expect(await screen.findByRole('switch', { name: 'settings.memory.maker.toggleAria' })).toBeTruthy();
});

it('shows a distinct pending migration state without presenting a committed switch', async () => {
  mount(async () => ({ ...ready, maker: false, legacyMigrationPending: true }));
  expect(await screen.findByText('settings.memory.migrationPending')).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
});
