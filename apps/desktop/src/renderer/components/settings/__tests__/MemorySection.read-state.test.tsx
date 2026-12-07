// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { AppPreferenceControlBridge } from '../../../../shared/appPreferenceControl';
import { MemorySection } from '../MemorySection';

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
afterEach(cleanup);

const ready = { maker: true, claudeCode: true, codex: true, pi: true, isCustomized: false };
type ReadMemorySettings = () => Promise<{ legacyMigrationPending?: boolean } & typeof ready>;
type SettingsListener = Parameters<AppPreferenceControlBridge['onSettingsChanged']>[0];
function mount(read: ReadMemorySettings) {
  setDataOwnerGeneration('memory-fixture', 17);
  const listeners = new Set<SettingsListener>();
  Object.assign(window, { electronAPI: {
    maker: {
      memoryGet: async () => ({ enabled: false }),
      memoryGetSettings: read,
      memoryGetSettingsState: read,
    },
    appPreferenceControl: {
      onSettingsChanged: (listener: SettingsListener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  } });
  render(<MemoryRouter><ConfirmDialogProvider><MemorySection /></ConfirmDialogProvider></MemoryRouter>);
  return () => listeners.forEach(listener => listener({
    section: 'memory', ownerStamp: { dataOwnerId: 'memory-fixture', ownerGeneration: 17 },
  }));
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

it('keeps the rendered controls during a same-owner background refresh', async () => {
  const refresh = Promise.withResolvers<typeof ready>();
  const read = vi.fn<ReadMemorySettings>().mockResolvedValueOnce(ready).mockReturnValue(refresh.promise);
  const changed = mount(read);
  const toggle = await screen.findByRole('switch', { name: 'settings.memory.maker.toggleAria' });
  act(changed);
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('switch', { name: 'settings.memory.maker.toggleAria' })).toBe(toggle);
  await act(async () => { refresh.resolve({ ...ready, isCustomized: true }); });
  expect(screen.getByRole('switch', { name: 'settings.memory.maker.toggleAria' })).toBe(toggle);
});
