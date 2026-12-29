// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const confirm = vi.fn<(options: Record<string, unknown>) => Promise<boolean>>();

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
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

type Schedule = { hour: number; weekdays: number[] };
type Payload = { autoRelaunchOnIdle: boolean; scheduledRelaunch: Schedule | null; timeZone?: string };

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

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const scheduledSwitch = () => screen.findByRole('switch', { name: 'settings.about.scheduledRelaunchLabel' });
const weekdayButton = (day: number) =>
  screen.findByRole('button', { name: `scheduler.presentation.weekday.full.${day}` });

describe('scheduled forced update installation setting', () => {
  beforeEach(() => {
    confirm.mockReset();
  });
  afterEach(() => cleanup());

  it('is not offered by settings search on Linux, where the About page hides it', () => {
    for (const entry of [
      aboutSettings.scheduledRelaunchLabel,
      aboutSettings.scheduledRelaunchTimeLabel,
      aboutSettings.scheduledRelaunchDaysLabel,
    ]) {
      expect(entry.isVisible?.({ platform: 'linux' } as never)).toBe(false);
      expect(entry.isVisible?.({ platform: 'darwin' } as never)).toBe(true);
    }
  });

  it('only appears on the About page', async () => {
    installApi({ autoRelaunchOnIdle: false, scheduledRelaunch: null });
    render(<AutoUpdateToggleRow />);
    expect(await screen.findByRole('switch', { name: 'settings.about.autoUpdateLabel' })).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'settings.about.scheduledRelaunchLabel' })).toBeNull();
  });

  it('does not turn on until the user confirms the warning', async () => {
    const setAutoUpdateSettings = installApi({ autoRelaunchOnIdle: false, scheduledRelaunch: null });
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

  it('turns on at 03:00 every day after confirmation and shows days and time in the same setting', async () => {
    const setAutoUpdateSettings = installApi({ autoRelaunchOnIdle: false, scheduledRelaunch: null });
    confirm.mockResolvedValue(true);
    render(<AutoUpdateToggleRow showScheduledRelaunch />);

    fireEvent.click(await scheduledSwitch());
    await waitFor(() =>
      expect(setAutoUpdateSettings).toHaveBeenCalledWith({ scheduledRelaunch: { hour: 3, weekdays: EVERY_DAY } }));
    expect(await screen.findByRole('group', { name: 'settings.about.scheduledRelaunchDaysLabel' })).toBeTruthy();
    expect(document.getElementById(aboutSettings.scheduledRelaunchTimeLabel.targetId)).toBeTruthy();
    expect(screen.queryByText('settings.about.scheduledRelaunchTimeLabel')).toBeNull();
    for (const day of EVERY_DAY) expect((await weekdayButton(day)).getAttribute('aria-pressed')).toBe('true');
  });

  it('toggles single days and keeps at least one day selected', async () => {
    const setAutoUpdateSettings = installApi({
      autoRelaunchOnIdle: false,
      scheduledRelaunch: { hour: 3, weekdays: [1, 6] },
    });
    render(<AutoUpdateToggleRow showScheduledRelaunch />);

    const saturday = await weekdayButton(6);
    await waitFor(() => expect(saturday.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(saturday);
    await waitFor(() =>
      expect(setAutoUpdateSettings).toHaveBeenCalledWith({ scheduledRelaunch: { hour: 3, weekdays: [1] } }));

    const monday = await weekdayButton(1);
    await waitFor(() => expect((monday as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(monday);
    expect(setAutoUpdateSettings).toHaveBeenCalledTimes(1);

    fireEvent.click(await weekdayButton(0));
    await waitFor(() =>
      expect(setAutoUpdateSettings).toHaveBeenLastCalledWith({ scheduledRelaunch: { hour: 3, weekdays: [0, 1] } }));
  });

  it('hides the day and time controls while switched off', async () => {
    installApi({ autoRelaunchOnIdle: false, scheduledRelaunch: null });
    render(<AutoUpdateToggleRow showScheduledRelaunch />);
    await scheduledSwitch();
    expect(screen.queryByRole('group', { name: 'settings.about.scheduledRelaunchDaysLabel' })).toBeNull();
    expect(document.getElementById(aboutSettings.scheduledRelaunchTimeLabel.targetId)).toBeNull();
  });

  it('turns off without asking again', async () => {
    const setAutoUpdateSettings = installApi({
      autoRelaunchOnIdle: false,
      scheduledRelaunch: { hour: 3, weekdays: EVERY_DAY },
    });
    render(<AutoUpdateToggleRow showScheduledRelaunch />);

    const toggle = await scheduledSwitch();
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(toggle);
    await waitFor(() => expect(setAutoUpdateSettings).toHaveBeenCalledWith({ scheduledRelaunch: null }));
    expect(confirm).not.toHaveBeenCalled();
  });
});
