// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sidebarTime from '@/features/cc-agent/lib/formatSidebarTime';
import type { AppShortcutId } from '../../../../shared/appShortcuts';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  warning: vi.fn(),
  resetMachine: vi.fn(),
  dispatchCommand: vi.fn(() => true),
  dispatchInput: vi.fn(),
  platform: 'darwin' as NodeJS.Platform,
  taskListMode: 'tasks' as 'tasks' | 'inbox',
  remoteSessions: [] as unknown[],
  switcherDevices: [] as { deviceId: string; name: string; status: string; online: boolean }[],
  requestRemoteSessionStatus: vi.fn(),
  sessions: [
    {
      id: 'sess-alpha',
      title: 'Fix login redirect',
      status: 'active',
      _count: { messages: 2 },
      workingDir: '/Users/dev/project-alpha',
      updatedAt: '2026-12-01T10:00:00.000Z',
    },
    {
      id: 'sess-beta',
      title: 'Draft release notes',
      status: 'active',
      _count: { messages: 2 },
      workingDir: '/Users/dev/docs',
      updatedAt: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'sess-gamma',
      title: 'Tidy auth helpers',
      status: 'active',
      _count: { messages: 2 },
      workingDir: '/Users/dev/project-alpha',
      updatedAt: '2026-12-01T08:00:00.000Z',
    },
    {
      id: 'sess-delta-arch',
      title: 'Login cleanup notes',
      status: 'archived',
      _count: { messages: 1 },
      workingDir: '/Users/dev/project-alpha',
      updatedAt: '2026-11-20T10:00:00.000Z',
    },
    {
      id: 'sess-only-arch',
      title: 'Only archived project task',
      status: 'archived',
      _count: { messages: 1 },
      workingDir: '/Users/dev/only-archived-proj',
      updatedAt: '2026-11-10T10:00:00.000Z',
    },
    {
      id: 'sess-deleted',
      title: 'Deleted login task',
      status: 'deleted',
      _count: { messages: 1 },
      workingDir: '/Users/dev/project-alpha',
      updatedAt: '2026-12-02T10:00:00.000Z',
    },
    {
      id: 'sess-orca-arch',
      title: 'Orca login archived worker',
      status: 'archived',
      orcaRole: 'worker',
      _count: { messages: 1 },
      workingDir: '/Users/dev/project-alpha',
      updatedAt: '2026-12-01T12:00:00.000Z',
    },
  ],
}));

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));

vi.mock('@/features/cc-agent/hooks/useProjectAliases', () => ({
  useProjectAliases: () => ({ aliases: new Map(), updateAlias: vi.fn() }),
}));

vi.mock('@/hooks/useRemoteSshHosts', () => ({
  useRemoteSshHosts: () => [],
}));

vi.mock('@/hooks/useRecentWorkdirs', () => ({
  useRecentWorkdirs: () => ({
    entries: [{ path: '/srv/scratch-notes', lastUsedAt: '2026-11-30T10:00:00.000Z' }],
    isLoading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));

vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions: mocks.sessions }),
}));

vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthDeviceId: () => null }));

vi.mock('@/lib/toast', () => ({ toast: { warning: mocks.warning } }));

vi.mock('@/features/device-link/selectedMachineStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/device-link/selectedMachineStore')>()),
  setSelectedMachineIdTransient: mocks.resetMachine,
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useInitialRemoteRecentWorkdirsLoading: () => new Map(),
  useRemoteProjectSessions: () => mocks.remoteSessions,
  requestRemoteSessionStatus: mocks.requestRemoteSessionStatus,
  getSessionDeviceId: () => undefined,
  remoteProjectsStore: {
    getVisibleMergedRemoteSessions: () => mocks.remoteSessions,
  },
}));

vi.mock('@/features/device-link/useMachineSwitcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/device-link/useMachineSwitcher')>()),
  useSwitcherDevices: () => mocks.switcherDevices,
}));

vi.mock('@/hooks/useTaskListMode', () => ({
  useTaskListMode: () => ({ mode: mocks.taskListMode, setMode: vi.fn() }),
}));

vi.mock('@/lib/desktopShortcutCommands', () => ({
  dispatchDesktopShortcutCommand: mocks.dispatchCommand,
}));

vi.mock('@/lib/inputDeviceActions', () => ({
  dispatchInputDeviceAction: mocks.dispatchInput,
}));

vi.mock('@/lib/appShortcutStore', async () => {
  const shared = await import('../../../../shared/appShortcuts');
  return {
    getAppShortcutCombos: (id: AppShortcutId) =>
      shared.getEffectiveAppShortcuts({}, mocks.platform).get(id) ?? [],
    getAppShortcutOverrides: () => ({}),
    getAppShortcutPlatform: () => mocks.platform,
    getAppShortcutLinuxX11: () => false,
    subscribeAppShortcuts: () => () => {},
  };
});

import { CommandPaletteDialog } from '../CommandPaletteDialog';
import { ShortcutCheatSheetDialog } from '../ShortcutCheatSheetDialog';
import { useSidebarProjectFocus } from '@/features/cc-agent/hooks/useSidebarProjectFocus';
import { type MachineSelection, MACHINE_ALL } from '@/features/device-link/selectedMachineStore';
import {
  consumePendingProjectFocus,
  getPendingProjectFocus,
  requestProjectFocus,
  useProjectLocated,
} from '@/state/pendingProjectFocus';

function renderSidebarFocus(
  projectKeys: string[],
  selectedMachineId: MachineSelection = MACHINE_ALL,
  isLoadingSidebarSessions = false,
) {
  const expand = vi.fn();
  const projects = projectKeys.map((projectKey) => ({ projectKey }));
  const { unmount } = renderHook(() => useSidebarProjectFocus({
    projects,
    projectKeyScope: mocks.platform,
    expand,
    sidebarScrollRef: { current: null },
    selectedMachineId,
    isLoadingSessions: false,
    isLoadingSidebarSessions,
  }));
  return { expand, unmount };
}

function optionLabels(): string[] {
  return screen.getAllByRole('option').map((option) => option.querySelector('.font-medium')?.textContent ?? '');
}

const REMOTE_ACTIVE_SESSION = {
  id: 'sess-remote-active',
  title: 'Login remote active',
  status: 'active',
  _count: { messages: 3 },
  workingDir: '/remote/proj-x',
  updatedAt: '2026-12-01T11:00:00.000Z',
  deviceLinkDeviceId: 'dev-remote-1',
  deviceLinkDeviceName: 'Remote Mac',
};

const REMOTE_ARCHIVED_SESSION = {
  id: 'sess-remote-arch',
  title: 'Login remote archived',
  status: 'archived',
  _count: { messages: 1 },
  workingDir: '/remote/proj-x',
  updatedAt: '2026-11-25T10:00:00.000Z',
  deviceLinkDeviceId: 'dev-remote-1',
  deviceLinkDeviceName: 'Remote Mac',
};

function optionIconClass(label: string): string {
  const option = screen.getAllByRole('option').find((item) => item.textContent?.includes(label));
  return option?.querySelector('svg')?.getAttribute('class') ?? '';
}

function statusTab(name: RegExp): HTMLElement {
  return screen.getByRole('tab', { name });
}

const DEVICE_LIST_LABEL = 'newChat.deviceSwitcher.label';
const ALL_DEVICES_LABEL = 'menubar.ui.scopeAll';
const LOCAL_DEVICE_LABEL = 'ccAgent.sidebar.machineSwitcher.localMachine';

function seedDeviceFilter() {
  mocks.switcherDevices = [
    { deviceId: 'dev-remote-1', name: 'Remote Mac', status: 'connected', online: true },
    { deviceId: 'dev-offline', name: 'Stored PC', status: 'connecting', online: false },
    { deviceId: 'dev-rejected', name: 'Revoked PC', status: 'rejected', online: false },
  ];
  mocks.remoteSessions = [
    REMOTE_ACTIVE_SESSION,
    REMOTE_ARCHIVED_SESSION,
    {
      ...REMOTE_ACTIVE_SESSION,
      id: 'sess-stored',
      title: 'Cached task',
      workingDir: '/remote/stored',
      deviceLinkDeviceId: 'dev-offline',
      deviceLinkDeviceName: 'Stored PC',
    },
  ];
}

function renderPalette(onClose = vi.fn()) {
  return render(
    <MemoryRouter>
      <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={onClose} />
    </MemoryRouter>,
  );
}

function highlightedDevice(input: HTMLElement): HTMLElement | null {
  const optionId = input.getAttribute('aria-activedescendant');
  return optionId ? document.getElementById(optionId) : null;
}

function setPlatform(platform: NodeJS.Platform) {
  mocks.platform = platform;
  (window as unknown as { electronAPI: unknown }).electronAPI = { platform };
}

describe('CommandPaletteDialog and ShortcutCheatSheetDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    mocks.taskListMode = 'tasks';
    mocks.remoteSessions = [];
    mocks.switcherDevices = [];
    Element.prototype.scrollIntoView = vi.fn();
    setPlatform('darwin');
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    consumePendingProjectFocus();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('formats times only for listed matches and rebuilds the task list after exiting command mode', () => {
    mocks.remoteSessions = Array.from({ length: 100 }, (_, index) => ({
      ...REMOTE_ACTIVE_SESSION,
      id: 'remote-' + index,
      title: 'Retrospective ' + index,
      updatedAt: new Date(Date.UTC(2026, 11, 4, 0, index)).toISOString(),
    }));
    const format = vi.spyOn(sidebarTime, 'formatSidebarTime');
    try {
      renderPalette();
      expect(optionLabels().slice(0, 2)).toEqual(['Retrospective 99', 'Retrospective 98']);
      expect(new Set(format.mock.calls.map(([time]) => time)).size).toBe(6);
      const input = screen.getByRole('textbox');
      format.mockClear();
      fireEvent.change(input, { target: { value: '>help' } });
      expect(format).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: 'Retrospective 17' } });
      expect(optionLabels()).toContain('Retrospective 17');
      expect(new Set(format.mock.calls.map(([time]) => time)).size).toBe(1);
    } finally {
      format.mockRestore();
    }
  });

  it('preserves local-first deduplication and the original route when session ids overlap', async () => {
    seedDeviceFilter();
    mocks.remoteSessions = [{ ...REMOTE_ACTIVE_SESSION, id: 'sess-alpha' }];
    renderPalette();
    const local = screen.getByRole('option', { name: /Fix login redirect/ });
    expect(screen.queryByRole('option', { name: /Login remote active/ })).toBeNull();
    fireEvent.click(local);
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/sess-alpha'));
  });

  it('filters tasks and commands, respects > prefix, and reflects inbox complete vs archive wording', () => {
    const onClose = vi.fn();
    mocks.taskListMode = 'inbox';
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId="sess-alpha" onClose={onClose} />
      </MemoryRouter>,
    );

    expect(screen.getByText('Fix login redirect')).toBeTruthy();

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '>completeTask' } });
    expect(screen.queryByText('Fix login redirect')).toBeNull();
    expect(optionLabels()).toContain('shortcuts.palette.completeTask');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('traps Tab in the palette and activates the focused result with Enter', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <button type="button">Background action</button>
        <CommandPaletteDialog open mode="all" activeSessionId="sess-alpha" onClose={onClose} />
      </MemoryRouter>,
    );
    const input = screen.getByRole('textbox');
    const close = screen.getByRole('button', { name: 'shortcuts.palette.footerClose' });
    input.focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(close);
    await user.tab();
    expect(document.activeElement).toBe(input);

    await user.tab();
    expect(document.activeElement?.textContent).toContain('ccAgent.sidebar.filterStatus.active');
    await user.tab();
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/sess-beta'));
  });

  it('closes CommandPaletteDialog on Escape from a result', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="commands" activeSessionId={null} onClose={onClose} />
      </MemoryRouter>,
    );
    act(() => screen.getAllByRole('option')[0].focus());
    const backgroundKeyDown = vi.fn();
    window.addEventListener('keydown', backgroundKeyDown);
    try {
      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(backgroundKeyDown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', backgroundKeyDown);
    }
  });

  it.each([
    { listMode: 'tasks' as const, closes: true },
    { listMode: 'inbox' as const, closes: false },
  ])('Enter on a matched project in the $listMode view (closes: $closes)', async ({ listMode, closes }) => {
    mocks.taskListMode = listMode;
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={onClose} />
      </MemoryRouter>,
    );
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'alpha' } });
    expect(optionLabels()[0]).toBe('project-alpha');

    fireEvent.keyDown(input, { key: 'Enter' });

    if (closes) {
      expect(onClose).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(mocks.dispatchCommand).toHaveBeenCalledWith({
          type: 'reveal-project',
          projectKey: expect.stringMatching(/project-alpha$/),
        }),
      );
    } else {
      expect(onClose).not.toHaveBeenCalled();
      expect(mocks.dispatchCommand).not.toHaveBeenCalled();
      expect(optionLabels()).toEqual(['Fix login redirect', 'Tidy auth helpers']);
    }
  });

  it('finds a recent project that has no tasks, as the sidebar lists it', () => {
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '@scratch' } });
    expect(optionLabels()).toEqual(['scratch-notes']);
  });

  it('enters a project with Tab or →, returns with Backspace or ⇧Tab, and opens a task with the sidebar following', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={onClose} />
      </MemoryRouter>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox');
    await user.type(input, '@alpha');
    expect(optionLabels()).toEqual(['project-alpha']);

    await user.keyboard('{Tab}');
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('');
    expect(screen.getByRole('button', { name: 'shortcuts.palette.exitProject' })).toBeTruthy();
    expect(optionLabels()).toEqual(['Fix login redirect', 'Tidy auth helpers']);

    await user.keyboard('{Backspace}');
    expect(input.value).toBe('@alpha');
    expect(screen.getAllByRole('option')[0].getAttribute('aria-selected')).toBe('true');

    await user.keyboard('{ArrowLeft}{ArrowRight}');
    expect(screen.queryByRole('button', { name: 'shortcuts.palette.exitProject' })).toBeNull();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('button', { name: 'shortcuts.palette.exitProject' })).toBeTruthy();

    await user.keyboard('fix{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('@alpha');
    expect(screen.queryByRole('button', { name: 'shortcuts.palette.exitProject' })).toBeNull();

    act(() => screen.getAllByRole('option')[0].focus());
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(input);
    expect(optionLabels()).toEqual(['Fix login redirect', 'Tidy auth helpers']);
    act(() => screen.getAllByRole('option')[0].focus());
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('@alpha');
    act(() => screen.getAllByRole('option')[0].focus());
    await user.keyboard('{Tab}');
    expect(document.activeElement).toBe(input);

    await user.keyboard('{ArrowDown}{Enter}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/sess-gamma'));
    expect(getPendingProjectFocus()).toMatchObject({
      workingDir: expect.stringMatching(/project-alpha$/),
      sessionId: 'sess-gamma',
    });
  });

  it('defaults to the active tab, hides managed Workers in all tabs, and resets on reopen', () => {
    const binding = { leadDeviceId: 'lead-computer', leadDeviceName: 'Lead computer', leadSessionId: 'lead',
      leadTitle: 'Lead task', workerLabel: 'reviewer' };
    const workers = [
      { ...REMOTE_ACTIVE_SESSION, id: 'bound', title: 'Bound Worker', orcaRole: null, orcaRemoteLead: binding },
      { ...REMOTE_ACTIVE_SESSION, id: 'released', title: 'Released Worker', orcaRole: null,
        orcaRemoteLead: { ...binding, releasedAt: 1 } },
      { ...REMOTE_ARCHIVED_SESSION, id: 'archived', title: 'Archived Worker', orcaRole: null, orcaRemoteLead: binding },
    ];
    mocks.remoteSessions = [REMOTE_ACTIVE_SESSION, REMOTE_ARCHIVED_SESSION, ...workers];
    const onClose = vi.fn();
    const tree = (open: boolean) => (
      <MemoryRouter>
        <CommandPaletteDialog open={open} mode="all" activeSessionId={null} onClose={onClose} />
      </MemoryRouter>
    );
    const view = render(tree(true));

    expect(statusTab(/filterStatus\.active/).getAttribute('aria-selected')).toBe('true');
    expect(statusTab(/filterStatus\.archived/).getAttribute('aria-selected')).toBe('false');
    expect(screen.getByText('Login remote active')).toBeTruthy();
    expect(screen.queryByText('Login cleanup notes')).toBeNull();
    expect(screen.queryByText('Login remote archived')).toBeNull();
    expect(screen.queryByText('Deleted login task')).toBeNull();
    expect(screen.queryByText('Orca login archived worker')).toBeNull();
    expect(screen.getByRole('tablist').querySelector('.tabular-nums')).toBeNull();
    for (const worker of workers) expect(screen.queryByText(worker.title)).toBeNull();

    fireEvent.click(statusTab(/filterStatus\.archived/));
    expect(screen.getByText('Login cleanup notes')).toBeTruthy();
    for (const worker of workers) expect(screen.queryByText(worker.title)).toBeNull();

    fireEvent.click(statusTab(/filterStatus\.all/));
    expect(screen.getByText('Login remote active')).toBeTruthy();
    expect(screen.getByText('Login remote archived')).toBeTruthy();
    for (const worker of workers) expect(screen.queryByText(worker.title)).toBeNull();

    view.rerender(tree(false));
    view.rerender(tree(true));
    expect(statusTab(/filterStatus\.active/).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByText('Login cleanup notes')).toBeNull();
  });

  it('wraps through status tabs without paired devices, supports mouse, and resets selection', () => {
    mocks.remoteSessions = [REMOTE_ACTIVE_SESSION, REMOTE_ARCHIVED_SESSION];
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={onClose} />
      </MemoryRouter>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox');
    const metaRight = () => fireEvent.keyDown(input, { key: 'ArrowRight', metaKey: true });
    const metaLeft = () => fireEvent.keyDown(input, { key: 'ArrowLeft', metaKey: true });

    expect(mocks.requestRemoteSessionStatus).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: ALL_DEVICES_LABEL })).toBeNull();

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          metaKey: true,
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      );
    });
    expect(statusTab(/filterStatus\.active/).getAttribute('aria-selected')).toBe('true');

    fireEvent.change(input, { target: { value: 'alpha' } });
    expect(optionLabels()[0]).toBe('project-alpha');
    metaRight();
    expect(screen.queryByRole('button', { name: 'shortcuts.palette.exitProject' })).toBeNull();
    expect(statusTab(/filterStatus\.archived/).getAttribute('aria-selected')).toBe('true');
    expect(mocks.requestRemoteSessionStatus).toHaveBeenCalledWith('dev-remote-1', 'archived');
    expect(optionLabels()).toEqual(['Login cleanup notes']);

    metaRight();
    expect(statusTab(/filterStatus\.all/).getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getAllByRole('option')[1].getAttribute('aria-selected')).toBe('true');
    metaLeft();
    expect(screen.getAllByRole('option')[0].getAttribute('aria-selected')).toBe('true');

    metaLeft();
    expect(statusTab(/filterStatus\.active/).getAttribute('aria-selected')).toBe('true');
    metaLeft();
    expect(statusTab(/filterStatus\.all/).getAttribute('aria-selected')).toBe('true');

    fireEvent.click(statusTab(/filterStatus\.all/));
    expect(statusTab(/filterStatus\.all/).getAttribute('aria-selected')).toBe('true');

    const allTab = statusTab(/filterStatus\.all/);
    allTab.focus();
    fireEvent.keyDown(allTab, { key: 'ArrowRight', metaKey: true });
    expect(statusTab(/filterStatus\.active/).getAttribute('aria-selected')).toBe('true');
  });

  it.each(['win32', 'linux'] as const)('uses Ctrl+arrows for status tabs on %s', (platform) => {
    setPlatform(platform);
    seedDeviceFilter();
    renderPalette();
    const input = screen.getByRole('textbox');
    const ctrlArrow = (key: 'ArrowLeft' | 'ArrowRight') =>
      fireEvent.keyDown(input, { key, ctrlKey: true });
    const expectSelectedTab = (status: 'active' | 'archived' | 'all') =>
      expect(screen.getByRole('tab', { selected: true }).textContent).toBe(
        `ccAgent.sidebar.filterStatus.${status}`,
      );

    expect(screen.getByText('Ctrl+←', { selector: 'kbd' })).toBeTruthy();
    expect(screen.getByText('Ctrl+→', { selector: 'kbd' })).toBeTruthy();

    expect(fireEvent.keyDown(input, { key: 'ArrowRight', metaKey: true })).toBe(true);
    expectSelectedTab('active');
    expect(fireEvent.keyDown(input, { key: 'ArrowRight', ctrlKey: true, shiftKey: true })).toBe(true);
    expectSelectedTab('active');

    ctrlArrow('ArrowLeft');
    expectSelectedTab('active');
    expect(highlightedDevice(input)?.textContent).toBe(ALL_DEVICES_LABEL);
    fireEvent.keyDown(input, { key: 'ArrowDown', ctrlKey: true });
    expect(highlightedDevice(input)?.textContent).toBe(LOCAL_DEVICE_LABEL);
    fireEvent.keyDown(input, { key: 'ArrowUp', ctrlKey: true });
    expect(highlightedDevice(input)?.textContent).toBe(ALL_DEVICES_LABEL);
    ctrlArrow('ArrowRight');
    expectSelectedTab('active');
    ctrlArrow('ArrowRight');
    expectSelectedTab('archived');
    ctrlArrow('ArrowRight');
    expectSelectedTab('all');
    ctrlArrow('ArrowRight');
    expectSelectedTab('all');
    expect(screen.getByRole('listbox', { name: DEVICE_LIST_LABEL })).toBeTruthy();
    ctrlArrow('ArrowLeft');
    expectSelectedTab('all');
    ctrlArrow('ArrowLeft');
    expectSelectedTab('archived');
    ctrlArrow('ArrowLeft');
    expectSelectedTab('active');
  });

  it('wraps through the device stop, previews devices, and commits only on Enter', async () => {
    seedDeviceFilter();
    const user = userEvent.setup();
    renderPalette();
    const input = screen.getByRole('textbox');
    const deviceMenu = () => screen.queryByRole('listbox', { name: DEVICE_LIST_LABEL });

    await user.keyboard('{Meta>}{ArrowLeft}{/Meta}');
    expect(screen.getByRole('combobox')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(highlightedDevice(input)?.textContent).toBe(ALL_DEVICES_LABEL);
    expect(statusTab(/filterStatus\.active/).getAttribute('aria-selected')).toBe('true');

    await user.keyboard('{ArrowUp}{ArrowDown}{Meta>}{ArrowDown}{/Meta}');
    expect(highlightedDevice(input)?.textContent).toBe('Remote Mac');
    expect(screen.getByText('Fix login redirect')).toBeTruthy();
    expect(within(deviceMenu()!).getByRole('option', { selected: true }).textContent).toBe(
      ALL_DEVICES_LABEL,
    );

    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(highlightedDevice(input)?.textContent).toContain('Stored PC');
    await user.keyboard('{Meta>}{ArrowUp}{/Meta}{Enter}');
    expect(deviceMenu()).toBeNull();
    expect(screen.getByRole('button', { name: 'Remote Mac' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('Login remote active')).toBeTruthy();
    expect(screen.queryByText('Fix login redirect')).toBeNull();

    await user.keyboard('{Meta>}{ArrowRight}{ArrowRight}{ArrowRight}{/Meta}');
    expect(statusTab(/filterStatus\.all/).getAttribute('aria-selected')).toBe('true');
    expect(highlightedDevice(input)?.textContent).toBe('Remote Mac');
    await user.keyboard('{ArrowDown}{Meta>}{ArrowRight}{/Meta}');
    expect(deviceMenu()).toBeNull();
    expect(statusTab(/filterStatus\.active/).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('button', { name: 'Remote Mac' })).toBeTruthy();
    expect(screen.queryByText('Cached task')).toBeNull();
  });

  it('dismisses the device menu on outside press or first Escape without applying its highlight', async () => {
    seedDeviceFilter();
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderPalette(onClose);
    const input = screen.getByRole('textbox');
    const trigger = screen.getByRole('button', { name: ALL_DEVICES_LABEL });
    await user.click(trigger);
    expect(document.activeElement).toBe(input);
    await user.click(trigger);
    expect(highlightedDevice(input)).toBeNull();
    await user.click(trigger);
    fireEvent.pointerDown(screen.getByText('Fix login redirect'));
    expect(highlightedDevice(input)).toBeNull();

    await user.keyboard('{Meta>}{ArrowLeft}{/Meta}{ArrowDown}');
    expect(highlightedDevice(input)?.textContent).toBe(LOCAL_DEVICE_LABEL);
    for (const key of ['ArrowDown', 'ArrowRight', 'Enter', 'Escape']) {
      fireEvent.keyDown(input, { key, metaKey: key === 'ArrowRight', isComposing: true });
      expect(highlightedDevice(input)?.textContent).toBe(LOCAL_DEVICE_LABEL);
    }
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(highlightedDevice(input)).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('updates device counts while typing and filters tasks and status counts by the chosen device', async () => {
    seedDeviceFilter();
    const user = userEvent.setup();
    renderPalette();
    const dialog = screen.getByRole('dialog');
    const input = screen.getByRole('textbox');
    const remoteResult = () => screen.getByRole('option', { name: /Login remote active/ });
    expect(remoteResult().textContent).toMatch(/proj-x · Remote Mac · /);
    expect(screen.getByRole('option', { name: /Fix login redirect/ }).textContent)
      .not.toContain('Remote Mac');

    await user.click(screen.getByRole('button', { name: ALL_DEVICES_LABEL }));
    const menu = within(screen.getByRole('listbox', { name: DEVICE_LIST_LABEL }));
    const menuLabels = () => menu.getAllByRole('option').map((option) => option.textContent);
    expect(menuLabels()).toEqual([
      ALL_DEVICES_LABEL, LOCAL_DEVICE_LABEL, 'Remote Mac', 'Stored PC ccAgent.sidebar.deviceGroup.offline',
    ]);

    await user.keyboard('login');
    expect(document.activeElement).toBe(input);
    expect(menuLabels()).toEqual([
      `${ALL_DEVICES_LABEL} 2`, `${LOCAL_DEVICE_LABEL} 1`, 'Remote Mac 1',
      'Stored PC ccAgent.sidebar.deviceGroup.offline 0',
    ]);
    await user.click(menu.getByRole('option', { name: /Remote Mac/ }));
    expect(remoteResult().textContent).not.toContain('Remote Mac');
    expect(screen.queryByText('Fix login redirect')).toBeNull();
    expect(within(dialog).getAllByRole('tab').map((tab) => tab.querySelector('.tabular-nums')?.textContent))
      .toEqual(['1', '1', '2']);

    await user.click(statusTab(/filterStatus\.archived/));
    await user.click(screen.getByRole('button', { name: 'Remote Mac' }));
    const archivedDevices = within(screen.getByRole('listbox', { name: DEVICE_LIST_LABEL }));
    expect(archivedDevices.getByRole('option', { name: `${ALL_DEVICES_LABEL} 2` })).toBeTruthy();
    expect(optionLabels()).toContain('Login remote archived');
    await user.click(archivedDevices.getByRole('option', { name: /Stored PC/ }));
    expect(screen.queryByRole('option', { name: /Login remote archived/ })).toBeNull();
    await user.click(statusTab(/filterStatus\.active/));
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByText('Cached task')).toBeTruthy();
  });

  it('filters project results in @ mode and hides the device stop in project scope or > mode', async () => {
    seedDeviceFilter();
    const user = userEvent.setup();
    renderPalette();
    const input = screen.getByRole('textbox');

    await user.type(input, '@proj');
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(optionLabels()).toContain('project-alpha');
    expect(optionLabels()).toContain('proj-x');

    await user.keyboard('{Meta>}{ArrowRight}{ArrowRight}{/Meta}');
    expect(highlightedDevice(input)).toBeNull();
    await user.keyboard('{Meta>}{ArrowLeft}{/Meta}');
    const menu = within(screen.getByRole('listbox', { name: DEVICE_LIST_LABEL }));
    expect(menu.getAllByRole('option').map((option) => option.textContent)).toEqual([
      `${ALL_DEVICES_LABEL} 5`, `${LOCAL_DEVICE_LABEL} 3`, 'Remote Mac 1',
      'Stored PC ccAgent.sidebar.deviceGroup.offline 1',
    ]);
    await user.click(menu.getByRole('option', { name: /^Remote Mac/ }));
    expect(optionLabels()).toEqual(['proj-x']);
    expect(screen.getByRole('option', { name: /proj-x/ }).textContent).toContain('Remote Mac');
    await user.keyboard('{Tab}');
    expect(screen.queryByRole('button', { name: 'Remote Mac' })).toBeNull();
    expect(optionLabels()).toEqual(['Login remote active']);
    await user.keyboard('{Meta>}{ArrowLeft}{/Meta}');
    expect(statusTab(/filterStatus\.all/).getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{Backspace}');
    expect(screen.getByRole('button', { name: 'Remote Mac' })).toBeTruthy();
    expect(optionLabels()).toEqual(['proj-x']);

    fireEvent.change(input, { target: { value: '>' } });
    expect(screen.queryByRole('button', { name: 'Remote Mac' })).toBeNull();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(fireEvent.keyDown(input, { key: 'ArrowLeft', metaKey: true })).toBe(true);
    expect(optionLabels()).toContain('settings.shortcuts.items.new-maker.label');
  });

  it('shows per-tab matching counts only while a query is typed', () => {
    mocks.remoteSessions = [REMOTE_ACTIVE_SESSION, REMOTE_ARCHIVED_SESSION];
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox');
    expect(screen.getByRole('tablist').querySelector('.tabular-nums')).toBeNull();

    fireEvent.change(input, { target: { value: 'login' } });
    const counts = [...screen.getByRole('tablist').querySelectorAll('.tabular-nums')].map(
      (el) => el.textContent,
    );
    expect(counts).toEqual(['2', '2', '4']);

    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByRole('tablist').querySelector('.tabular-nums')).toBeNull();
  });

  it('mixes archived tasks into all, keeps archived tab to tasks only, and locates only the project when opening one', async () => {
    mocks.remoteSessions = [REMOTE_ACTIVE_SESSION, REMOTE_ARCHIVED_SESSION];
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={onClose} />
      </MemoryRouter>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox');

    fireEvent.click(statusTab(/filterStatus\.all/));
    expect(optionLabels().slice(0, 6)).toEqual([
      'Login remote active',
      'Fix login redirect',
      'Draft release notes',
      'Tidy auth helpers',
      'Login remote archived',
      'Login cleanup notes',
    ]);
    expect(optionIconClass('Login remote archived')).toContain('archive');
    expect(optionIconClass('Fix login redirect')).toContain('message-square');
    const deltaOption = screen
      .getAllByRole('option')
      .find((item) => item.textContent?.includes('Login cleanup notes'));
    expect(deltaOption?.textContent).toContain('project-alpha');

    fireEvent.click(statusTab(/filterStatus\.archived/));
    expect(optionLabels()).toEqual([
      'Login remote archived',
      'Login cleanup notes',
      'Only archived project task',
    ]);

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await vi.waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/sess-delta-arch'),
    );
    await vi.waitFor(() =>
      expect(getPendingProjectFocus()).toMatchObject({
        workingDir: expect.stringMatching(/project-alpha$/),
      }),
    );
    expect(getPendingProjectFocus()?.sessionId).toBeUndefined();
    expect(getPendingProjectFocus()?.onlyIfVisible).toBe(true);
    const projectKey = 'local:/Users/dev/project-alpha';
    const { expand, unmount } = renderSidebarFocus([projectKey]);
    expect(expand).toHaveBeenCalledWith(projectKey);
    const located = renderHook(() => useProjectLocated(projectKey));
    await waitFor(() => expect(located.result.current).toBe(true));
    unmount();
    expect(getPendingProjectFocus()).toBeNull();

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/sess-only-arch'));
    expect(getPendingProjectFocus()).toBeNull();
  });

  it.each([
    { tab: /filterStatus\.archived/, machine: MACHINE_ALL },
    { tab: /filterStatus\.all/, machine: ['other-device'] },
  ] as const)('opens archived results from $tab silently when the sidebar has no matching project', async ({ tab, machine }) => {
    const { expand } = renderSidebarFocus([], machine);
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    fireEvent.click(statusTab(tab));
    fireEvent.click(screen.getByText('Login cleanup notes'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/sess-delta-arch'));
    expect(mocks.warning).not.toHaveBeenCalled();
    expect(mocks.resetMachine).not.toHaveBeenCalled();
    expect(expand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('keeps active task navigation silent under a machine filter', () => {
    renderSidebarFocus([], ['other-device']);
    act(() => requestProjectFocus('local:/missing', { sessionId: 'sess-alpha' }));
    expect(mocks.warning).not.toHaveBeenCalled();
    expect(mocks.resetMachine).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('locates the archived project once remote loading completes', async () => {
    const key = 'device:other:/work/project';
    const { unmount } = renderSidebarFocus([], MACHINE_ALL, true);
    act(() => requestProjectFocus(key, { onlyIfVisible: true }));
    expect(getPendingProjectFocus()?.workingDir).toBe(key);
    unmount();
    const { expand } = renderSidebarFocus([key]);
    expect(expand).toHaveBeenCalledWith(key);
    const located = renderHook(() => useProjectLocated(key));
    await waitFor(() => expect(located.result.current).toBe(true));
    expect(mocks.warning).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('keeps a matched directory focus pending while remote sessions still load', () => {
    const key = 'local:/Users/dev/project-alpha';
    const expand = vi.fn();
    act(() => requestProjectFocus('/Users/dev/project-alpha'));
    const { rerender } = renderHook(
      ({ isLoadingSidebarSessions }: { isLoadingSidebarSessions: boolean }) => useSidebarProjectFocus({
        projects: [{ projectKey: key }],
        projectKeyScope: mocks.platform,
        expand,
        sidebarScrollRef: { current: null },
        selectedMachineId: MACHINE_ALL,
        isLoadingSessions: false,
        isLoadingSidebarSessions,
      }),
      { initialProps: { isLoadingSidebarSessions: true } },
    );
    expect(expand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()?.workingDir).toBe('/Users/dev/project-alpha');
    rerender({ isLoadingSidebarSessions: false });
    expect(expand).toHaveBeenCalledWith(key);
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('retries explicit project links across machines before warning', async () => {
    const { unmount } = renderSidebarFocus([], ['other-device']);
    act(() => requestProjectFocus('local:/missing'));
    expect(mocks.resetMachine).toHaveBeenCalledWith(MACHINE_ALL);
    expect(mocks.warning).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()?.workingDir).toBe('local:/missing');
    unmount();
    const { expand } = renderSidebarFocus(['local:/missing']);
    expect(expand).toHaveBeenCalledWith('local:/missing');
    const located = renderHook(() => useProjectLocated('local:/missing'));
    await waitFor(() => expect(located.result.current).toBe(true));
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('still warns for an explicit missing project link', () => {
    renderSidebarFocus([]);
    act(() => requestProjectFocus('local:/missing'));
    expect(mocks.warning).toHaveBeenCalledWith('ccAgent.sidebar.deepLink.projectNotFound');
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('does not surface a project that only has archived tasks', () => {
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox');

    fireEvent.change(input, { target: { value: '@only' } });
    expect(screen.queryByText('only-archived-proj')).toBeNull();

    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(statusTab(/filterStatus\.all/));
    fireEvent.change(input, { target: { value: 'Only archived' } });
    expect(optionLabels()).toContain('Only archived project task');
    expect(optionLabels()).not.toContain('only-archived-proj');
  });

  it('filters archived tasks inside a project scope with scoped counts', () => {
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox');

    fireEvent.change(input, { target: { value: '@alpha' } });
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(optionLabels()).toEqual(['Fix login redirect', 'Tidy auth helpers']);

    fireEvent.keyDown(input, { key: 'ArrowRight', metaKey: true });
    expect(optionLabels()).toEqual(['Login cleanup notes']);

    fireEvent.change(input, { target: { value: 'login' } });
    const counts = [...screen.getByRole('tablist').querySelectorAll('.tabular-nums')].map(
      (el) => el.textContent,
    );
    expect(counts).toEqual(['1', '1', '2']);

    fireEvent.keyDown(input, { key: 'ArrowLeft', metaKey: true });
    expect(optionLabels()).toEqual(['Fix login redirect']);
    fireEvent.keyDown(input, { key: 'ArrowRight', metaKey: true });
    fireEvent.keyDown(input, { key: 'ArrowRight', metaKey: true });
    expect(optionLabels()).toEqual(['Fix login redirect', 'Login cleanup notes']);
  });

  it('hides status tabs for command and project prefix modes', () => {
    const view = render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox');
    expect(screen.getByRole('tablist')).toBeTruthy();

    fireEvent.change(input, { target: { value: '>x' } });
    expect(screen.queryByRole('tablist')).toBeNull();
    fireEvent.change(input, { target: { value: '@alpha' } });
    expect(screen.queryByRole('tablist')).toBeNull();
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByRole('tablist')).toBeTruthy();

    view.unmount();
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="commands" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(optionLabels()).toContain('settings.shortcuts.items.new-maker.label');
  });

  it('lists commands in > mode from archived and all tabs, then returns to the same tab', () => {
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox');

    fireEvent.click(statusTab(/filterStatus\.archived/));
    fireEvent.change(input, { target: { value: '>' } });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(optionLabels()).toContain('settings.shortcuts.items.new-maker.label');
    expect(screen.queryByText('Login cleanup notes')).toBeNull();

    fireEvent.change(input, { target: { value: '' } });
    expect(statusTab(/filterStatus\.archived/).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Login cleanup notes')).toBeTruthy();

    fireEvent.click(statusTab(/filterStatus\.all/));
    fireEvent.change(input, { target: { value: '>' } });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(optionLabels()).toContain('settings.shortcuts.items.new-maker.label');

    fireEvent.change(input, { target: { value: '' } });
    expect(statusTab(/filterStatus\.all/).getAttribute('aria-selected')).toBe('true');
  });

  it('lists commands when switched straight into commands mode from the archived tab', () => {
    const onClose = vi.fn();
    const tree = (mode: 'all' | 'commands') => (
      <MemoryRouter>
        <CommandPaletteDialog open mode={mode} activeSessionId={null} onClose={onClose} />
      </MemoryRouter>
    );
    const view = render(tree('all'));
    fireEvent.click(statusTab(/filterStatus\.archived/));

    view.rerender(tree('commands'));
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(optionLabels()).toContain('settings.shortcuts.items.new-maker.label');
  });

  it('uses inbox wording and a check icon for archived tasks in inbox mode', async () => {
    mocks.taskListMode = 'inbox';
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    expect(statusTab(/inbox\.archived/)).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /filterStatus\.archived/ })).toBeNull();

    fireEvent.click(statusTab(/inbox\.archived/));
    expect(optionLabels()).toContain('Login cleanup notes');
    expect(optionIconClass('Login cleanup notes')).toContain('circle-check');
    expect(optionIconClass('Login cleanup notes')).not.toContain('archive');
    fireEvent.click(screen.getByText('Login cleanup notes'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/sess-delta-arch'));
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('files handled IM tasks under the inbox handled tab, as the inbox sidebar does', () => {
    const handledIm = {
      id: 'sess-im-handled',
      title: 'Login IM handled thread',
      status: 'active',
      imInboxBound: true,
      inboxHandledAt: '2026-12-01T12:00:00.000Z',
      lastActivityAt: '2026-12-01T11:00:00.000Z',
      _count: { messages: 2 },
      workingDir: '/remote/proj-x',
      updatedAt: '2026-12-01T11:00:00.000Z',
      deviceLinkDeviceId: 'dev-remote-1',
      deviceLinkDeviceName: 'Remote Mac',
    };
    const tree = () => (
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>
    );
    mocks.remoteSessions = [handledIm];
    mocks.taskListMode = 'inbox';
    const view = render(tree());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'login' } });
    expect(optionLabels()).not.toContain('Login IM handled thread');
    fireEvent.click(statusTab(/inbox\.archived/));
    expect(optionLabels()).toContain('Login IM handled thread');
    expect(optionIconClass('Login IM handled thread')).toContain('circle-check');
    view.unmount();

    mocks.taskListMode = 'tasks';
    render(tree());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'login' } });
    expect(optionLabels()).toContain('Login IM handled thread');
    expect(optionIconClass('Login IM handled thread')).toContain('message-square');
  });

  it('asks every connected device for archived tasks, including ones with no active task listed', () => {
    mocks.switcherDevices = [
      { deviceId: 'dev-idle', name: 'Idle Mac', status: 'connected', online: true },
      { deviceId: 'dev-offline', name: 'Offline Mac', status: 'offline', online: false },
    ];
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="all" activeSessionId={null} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    expect(mocks.requestRemoteSessionStatus).not.toHaveBeenCalled();
    fireEvent.click(statusTab(/filterStatus\.archived/));
    expect(mocks.requestRemoteSessionStatus).toHaveBeenCalledWith('dev-idle', 'archived');
    expect(mocks.requestRemoteSessionStatus).not.toHaveBeenCalledWith('dev-offline', 'archived');
  });

  it('renders ShortcutCheatSheetDialog groups and navigates to shortcut settings on customize click', () => {
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <ShortcutCheatSheetDialog open onClose={onClose} />
      </MemoryRouter>,
    );

    expect(screen.getByText('settings.shortcuts.groups.navigation')).toBeTruthy();
    const cmdKCombo = screen.getByLabelText('⌘K');
    expect(Array.from(cmdKCombo.querySelectorAll('kbd')).map((el) => el.textContent)).toEqual([
      '⌘',
      'K',
    ]);

    const searchBox = screen.getByLabelText('shortcuts.cheatsheet.searchPlaceholder');
    fireEvent.change(searchBox, { target: { value: 'cmd k' } });
    expect(screen.getByLabelText('⌘K')).toBeTruthy();
    expect(screen.queryByLabelText('⌘B')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'shortcuts.cheatsheet.customize' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith('/settings?tab=shortcuts');
  });
});
