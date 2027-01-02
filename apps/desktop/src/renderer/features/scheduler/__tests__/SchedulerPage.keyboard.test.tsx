// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

import { toast } from '@/lib/toast';
import { SchedulerPage } from '../SchedulerPage';

const fixtures = vi.hoisted(() => ({
  schedules: [] as Schedule[],
  refresh: vi.fn(async () => undefined),
  pause: vi.fn(async (_id: string) => undefined),
  resume: vi.fn(async (_id: string) => undefined),
  getInflightCount: vi.fn(async (_id: string) => 0),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn(),
  },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/cc-agent/scheduled', search: '', state: null }),
  useNavigate: () => vi.fn(),
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@/lib/scrollbarAutoHide', () => ({
  flashScrollbar: () => {},
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({
    confirm: vi.fn(async () => true),
    confirmThree: vi.fn(async () => 'cancel'),
  }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [],
  useDeviceLinkDeviceListRequestState: () => ({ loaded: true, error: null }),
}));

vi.mock('@/features/scheduler/hooks/useSchedules', () => ({
  useSchedules: () => ({
    schedules: fixtures.schedules,
    runningById: {},
    loading: false,
    error: null,
    refresh: fixtures.refresh,
  }),
}));

vi.mock('@/features/scheduler/hooks/useRuns', () => ({
  useRuns: () => ({
    runs: [],
    loading: false,
    runsScheduleId: null,
    runsDeviceId: null,
    runsItemKey: null,
    hasLoaded: true,
    error: null,
    refresh: vi.fn(async () => undefined),
  }),
}));

vi.mock('@/features/scheduler/hooks/useDeleteScheduleWithSessions', () => ({
  useDeleteScheduleWithSessions: () => ({
    requestDeleteSchedule: vi.fn(),
    deleteScheduleDialog: null,
  }),
}));

vi.mock('@/features/scheduler/hooks/useScheduleUnreadRunCounts', () => ({
  markScopedSchedulesRead: vi.fn(async () => ({ processed: 0, failed: 0 })),
  useScheduleUnreadRunCounts: () => new Map(),
  useMultiDeviceScheduleUnreadRunCounts: () => new Map(),
}));

vi.mock('@/features/scheduler/hooks/useSessionReferences', () => ({
  useSessionReferences: () => new Map(),
}));

vi.mock('@/features/scheduler/hooks/useProjectLabel', () => ({
  useProjectLabel: () => (dir: string) => dir,
}));

vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions: [] }),
}));

vi.mock('@/hooks/usePluginEngines', () => ({
  usePluginEngineIdentity: () => ({ name: undefined }),
}));

vi.mock('@/features/scheduler/components/ScheduleFormDialog', () => ({
  ScheduleFormDialog: () => null,
}));

vi.mock('@/features/scheduler/components/TemplateGallery', () => ({
  TemplateGallery: () => null,
}));

function makeSchedule(id: string, name: string, lastFiredAt: number): Schedule {
  return {
    id,
    name,
    prompt: `Run ${name}`,
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'claude-code',
    workspaceKind: 'dialogue',
    useWorktree: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1000,
    updatedAt: lastFiredAt,
    lastFiredAt,
  };
}

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

beforeEach(() => {
  fixtures.schedules = [
    makeSchedule('daily', '日报', 2000),
    makeSchedule('release', '发布', 1000),
  ];
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.stubGlobal('localStorage', createMemoryStorage());
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    openPath: vi.fn(),
    maker: {
      schedule: {
        list: vi.fn(async () => fixtures.schedules),
        listRuns: vi.fn(async () => []),
        pause: fixtures.pause,
        resume: fixtures.resume,
        getInflightCount: fixtures.getInflightCount,
        getRuntimeState: vi.fn(async () => null),
        onEvent: vi.fn(() => vi.fn()),
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('shows an automation as paused before the computer answers and as active again when the pause fails', async () => {
  const user = userEvent.setup();
  const answer = Promise.withResolvers<undefined>();
  fixtures.pause.mockImplementationOnce(() => answer.promise);
  render(<SchedulerPage />);
  await user.click(screen.getByRole('button', { name: 'scheduler.detail.moreActionsAria' }));
  await user.click(await screen.findByRole('menuitem', { name: 'scheduler.button.disable' }));
  expect(await screen.findAllByText('scheduler.cell.subtitlePaused')).not.toHaveLength(0);
  expect(fixtures.refresh).not.toHaveBeenCalled();
  await act(async () => { answer.reject(new Error('offline')); });
  await waitFor(() => expect(screen.queryByText('scheduler.cell.subtitlePaused')).toBeNull());
  expect(toast.error).toHaveBeenCalledOnce();
  expect(fixtures.pause).toHaveBeenCalledExactlyOnceWith('daily');
});

describe('SchedulerPage arrow key navigation', () => {
  it('keeps the selected automation and disables the opened one when navigating the more menu with arrow keys', async () => {
    const user = userEvent.setup();
    render(<SchedulerPage />);

    expect(screen.getByRole('heading', { level: 2, name: '日报' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'scheduler.detail.moreActionsAria' }));
    await screen.findByRole('menu');

    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('heading', { level: 2, name: '日报' })).toBeTruthy();

    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(fixtures.pause).toHaveBeenCalledTimes(1);
    });
    expect(fixtures.pause).toHaveBeenCalledWith('daily');
  });

  it('switches the selected automation with ArrowDown and ArrowUp when no menu or overlay is open', async () => {
    const user = userEvent.setup();
    render(<SchedulerPage />);

    expect(screen.getByRole('heading', { level: 2, name: '日报' })).toBeTruthy();

    await user.click(screen.getByRole('button', { pressed: true }));
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('heading', { level: 2, name: '发布' })).toBeTruthy();

    await user.keyboard('{ArrowUp}');
    expect(screen.getByRole('heading', { level: 2, name: '日报' })).toBeTruthy();
  });

  it('ignores arrow keys that are already prevented or targeted inside overlays and editable controls', () => {
    render(
      <div>
        <SchedulerPage />
        <div role="dialog">
          <button type="button">dialog-action</button>
        </div>
        <div role="alertdialog">
          <button type="button">alert-action</button>
        </div>
        <select aria-label="external-select">
          <option value="a">A</option>
          <option value="b">B</option>
        </select>
        <div role="textbox" tabIndex={0} aria-label="editable-box" />
      </div>,
    );

    expect(screen.getByRole('heading', { level: 2, name: '日报' })).toBeTruthy();

    const preventedEvent = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    preventedEvent.preventDefault();
    act(() => {
      window.dispatchEvent(preventedEvent);
    });
    expect(screen.getByRole('heading', { level: 2, name: '日报' })).toBeTruthy();

    const dialogButton = screen.getByRole('button', { name: 'dialog-action' });
    dialogButton.focus();
    fireEvent.keyDown(dialogButton, { key: 'ArrowDown' });
    expect(screen.getByRole('heading', { level: 2, name: '日报' })).toBeTruthy();

    const alertButton = screen.getByRole('button', { name: 'alert-action' });
    alertButton.focus();
    fireEvent.keyDown(alertButton, { key: 'ArrowUp' });
    expect(screen.getByRole('heading', { level: 2, name: '日报' })).toBeTruthy();

    const select = screen.getByLabelText('external-select');
    select.focus();
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    expect(screen.getByRole('heading', { level: 2, name: '日报' })).toBeTruthy();

    const editable = screen.getByLabelText('editable-box');
    Object.defineProperty(editable, 'isContentEditable', { configurable: true, value: true });
    editable.focus();
    fireEvent.keyDown(editable, { key: 'ArrowDown' });
    expect(screen.getByRole('heading', { level: 2, name: '日报' })).toBeTruthy();
  });
});
