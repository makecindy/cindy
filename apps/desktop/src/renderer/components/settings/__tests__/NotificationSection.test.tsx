// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

import { NotificationSection } from '../NotificationSection';
import { __resetAutomationNotificationSettingsCacheForTest } from '@/hooks/useAutomationNotificationSettings';

const navigateMock = vi.fn();
const toastErrorMock = vi.fn();

vi.mock('@/lib/toast', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return {
    ...actual,
    useNavigate: () => navigateMock,
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && 'count' in opts ? `${key}:${String(opts.count)}` : key,
  }),
}));

function makeSchedule(overrides: Partial<Schedule> & { id: string; name: string }): Schedule {
  return {
    prompt: 'check',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'claude-code',
    workspaceKind: 'dialogue',
    useWorktree: false,
    notify: { desktop: true, feishu: false, cindy: 'inherit' },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('NotificationSection', () => {
  let getAutomationEnabled: ReturnType<typeof vi.fn>;
  let setAutomationEnabled: ReturnType<typeof vi.fn>;
  let listSchedules: ReturnType<typeof vi.fn>;
  let updateSchedule: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    navigateMock.mockReset();
    toastErrorMock.mockReset();
    __resetAutomationNotificationSettingsCacheForTest();
    getAutomationEnabled = vi.fn().mockResolvedValue({ enabled: true });
    setAutomationEnabled = vi.fn().mockResolvedValue({ ok: true, enabled: false });
    listSchedules = vi.fn().mockResolvedValue([]);
    updateSchedule = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationSetDesktopEnabled: vi.fn().mockResolvedValue({ ok: true }),
      notificationGetAutomationCompletionEnabled: getAutomationEnabled,
      notificationSetAutomationCompletionEnabled: setAutomationEnabled,
      onNotificationAutomationCompletionEnabledChanged: vi.fn(() => () => {}),
      maker: {
        schedule: {
          list: listSchedules,
          update: updateSchedule,
          onEvent: vi.fn(() => () => {}),
        },
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders parallel system and automation completion toggles and hides override summary when none exist', async () => {
    listSchedules.mockResolvedValue([
      makeSchedule({ id: 's1', name: 'Normal Digest', notify: { desktop: true, feishu: false, cindy: 'inherit' } }),
    ]);

    render(
      <MemoryRouter>
        <NotificationSection />
      </MemoryRouter>,
    );

    const systemSwitch = screen.getByRole('switch', { name: 'settings.notifications.sessionDoneAria' });
    const autoSwitch = screen.getByRole('switch', { name: 'settings.notifications.automationCompletionAria' });
    expect(systemSwitch).toBeTruthy();
    expect(autoSwitch).toBeTruthy();

    await waitFor(() => expect(listSchedules).toHaveBeenCalled());
    expect(screen.queryByText(/automationOverridesSummary/)).toBeNull();

    fireEvent.click(autoSwitch);
    expect(setAutomationEnabled).toHaveBeenCalledWith(false);
  });

  it('shows collapsed override summary, expands overridden tasks, navigates to edit, and resets to global', async () => {
    const schedules: Schedule[] = [
      makeSchedule({ id: 's-on', name: 'Urgent Alert', notify: { desktop: true, feishu: false, cindy: 'on' } }),
      makeSchedule({ id: 's-off', name: 'Quiet Backup', notify: { desktop: true, feishu: false, cindy: 'off' } }),
      makeSchedule({ id: 's-inherit', name: 'Default Task', notify: { desktop: true, feishu: false, cindy: 'inherit' } }),
    ];
    listSchedules.mockImplementation(async () => [...schedules]);
    updateSchedule.mockImplementation(async (id: string, patch: Partial<Schedule>) => {
      const idx = schedules.findIndex((s) => s.id === id);
      if (idx >= 0 && patch.notify) {
        schedules[idx] = { ...schedules[idx]!, notify: patch.notify };
      }
    });

    render(
      <MemoryRouter>
        <NotificationSection />
      </MemoryRouter>,
    );

    const toggleBtn = await screen.findByRole('button', {
      name: 'settings.notifications.automationOverridesSummary:2',
    });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Urgent Alert')).toBeNull();

    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Urgent Alert')).toBeTruthy();
    expect(screen.getByText('Quiet Backup')).toBeTruthy();
    expect(screen.queryByText('Default Task')).toBeNull();

    const editButtons = await screen.findAllByRole('button', {
      name: 'settings.notifications.automationOverrideEdit',
    });
    fireEvent.click(editButtons[0]!);
    expect(navigateMock).toHaveBeenCalledWith(expect.stringMatching(/^\/cc-agent\/scheduled\?focus=s-off&edit=\d+$/));

    const resetButtons = await screen.findAllByRole('button', {
      name: 'settings.notifications.automationOverrideReset',
    });
    fireEvent.click(resetButtons[0]!);
    await waitFor(() =>
      expect(updateSchedule).toHaveBeenCalledWith('s-off', {
        notify: { desktop: true, feishu: false, cindy: 'inherit' },
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'settings.notifications.automationOverridesSummary:1' }),
      ).toBeTruthy(),
    );
  });

  it('includes legacy Desktop desktop=false schedules in overrides, excludes them on Host browser, and toasts on reset failure', async () => {
    const legacySchedule = makeSchedule({
      id: 's-legacy',
      name: 'Legacy Quiet',
      notify: { desktop: false, feishu: false },
    });
    listSchedules.mockResolvedValue([legacySchedule]);
    updateSchedule.mockRejectedValueOnce(new Error('schedule missing'));

    const { unmount } = render(
      <MemoryRouter>
        <NotificationSection />
      </MemoryRouter>,
    );

    const toggleBtn = await screen.findByRole('button', {
      name: 'settings.notifications.automationOverridesSummary:1',
    });
    fireEvent.click(toggleBtn);
    expect(screen.getByText('Legacy Quiet')).toBeTruthy();

    const resetBtn = await screen.findByRole('button', {
      name: 'settings.notifications.automationOverrideReset',
    });
    fireEvent.click(resetBtn);
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('schedule missing'));
    await waitFor(() => expect((resetBtn as HTMLButtonElement).disabled).toBe(false));
    unmount();

    // On Headless Host (browser client), desktop=false without notify.cindy is the host default ('inherit').
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.hostConnection = {
      client: 'browser',
    };
    listSchedules.mockClear();
    render(
      <MemoryRouter>
        <NotificationSection />
      </MemoryRouter>,
    );
    await waitFor(() => expect(listSchedules).toHaveBeenCalled());
    expect(screen.queryByText(/automationOverridesSummary/)).toBeNull();
  });
});
