// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const confirm = vi.fn<(options: Record<string, unknown>) => Promise<boolean>>();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) => (values ? `${key} ${JSON.stringify(values)}` : key),
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm }),
}));

import { AutoUpdateToggleRow } from '../AboutSection';
import { aboutSettings } from '../AboutSection.settings-search';

type Payload = { autoRelaunchOnIdle: boolean; scheduledRelaunchHour: number | null; timeZone?: string };

function installApi(initial: Payload) {
  let current = { ...initial };
  const setAutoUpdateSettings = vi.fn(async (patch: Partial<Payload>) => {
    current = { ...current, ...patch };
    return current;
  });
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
    platform: 'darwin',
    getAutoUpdateSettings: vi.fn(async () => current),
    setAutoUpdateSettings,
  };
  return setAutoUpdateSettings;
}

const scheduledSwitch = () => screen.findByRole('switch', { name: 'settings.about.scheduledRelaunchLabel' });

describe('daily forced update installation setting', () => {
  beforeEach(() => {
    confirm.mockReset();
  });
  afterEach(() => cleanup());

  it('is not offered by settings search on Linux, where the About page hides it', () => {
    for (const entry of [aboutSettings.scheduledRelaunchLabel, aboutSettings.scheduledRelaunchTimeLabel]) {
      expect(entry.isVisible?.({ platform: 'linux' } as never)).toBe(false);
      expect(entry.isVisible?.({ platform: 'darwin' } as never)).toBe(true);
    }
  });

  it('only appears on the About page', async () => {
    installApi({ autoRelaunchOnIdle: false, scheduledRelaunchHour: null });
    render(<AutoUpdateToggleRow />);
    expect(await screen.findByRole('switch', { name: 'settings.about.autoUpdateLabel' })).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'settings.about.scheduledRelaunchLabel' })).toBeNull();
  });

  it('does not turn on until the user confirms the warning', async () => {
    const setAutoUpdateSettings = installApi({ autoRelaunchOnIdle: false, scheduledRelaunchHour: null });
    confirm.mockResolvedValue(false);
    render(<AutoUpdateToggleRow showScheduledRelaunch />);

    fireEvent.click(await scheduledSwitch());
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({
      title: 'settings.about.scheduledRelaunchConfirmTitle',
      description: 'settings.about.scheduledRelaunchConfirmDescription {"time":"03:00"}',
      confirmVariant: 'destructive',
    });
    expect(setAutoUpdateSettings).not.toHaveBeenCalled();
    expect((await scheduledSwitch()).getAttribute('aria-checked')).toBe('false');
  });

  it('turns on at 03:00 after confirmation and shows the time picker', async () => {
    const setAutoUpdateSettings = installApi({ autoRelaunchOnIdle: false, scheduledRelaunchHour: null });
    confirm.mockResolvedValue(true);
    render(<AutoUpdateToggleRow showScheduledRelaunch />);

    fireEvent.click(await scheduledSwitch());
    await waitFor(() => expect(setAutoUpdateSettings).toHaveBeenCalledWith({ scheduledRelaunchHour: 3 }));
    expect(await screen.findByText('settings.about.scheduledRelaunchTimeLabel')).toBeTruthy();
  });

  it('turns off without asking again', async () => {
    const setAutoUpdateSettings = installApi({ autoRelaunchOnIdle: false, scheduledRelaunchHour: 3 });
    render(<AutoUpdateToggleRow showScheduledRelaunch />);

    const toggle = await scheduledSwitch();
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(toggle);
    await waitFor(() => expect(setAutoUpdateSettings).toHaveBeenCalledWith({ scheduledRelaunchHour: null }));
    expect(confirm).not.toHaveBeenCalled();
  });
});
