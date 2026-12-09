// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppShortcutId } from '../../../../shared/appShortcuts';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  dispatchCommand: vi.fn(() => true),
  dispatchInput: vi.fn(),
  taskListMode: 'tasks' as 'tasks' | 'inbox',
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

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => [],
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
      shared.getEffectiveAppShortcuts({}, 'darwin').get(id) ?? [],
    getAppShortcutOverrides: () => ({}),
    getAppShortcutPlatform: () => 'darwin',
    getAppShortcutLinuxX11: () => false,
    subscribeAppShortcuts: () => () => {},
  };
});

import { CommandPaletteDialog } from '../CommandPaletteDialog';
import { ShortcutCheatSheetDialog } from '../ShortcutCheatSheetDialog';
import { consumePendingProjectFocus, getPendingProjectFocus } from '@/state/pendingProjectFocus';

function optionLabels(): string[] {
  return screen.getAllByRole('option').map((option) => option.querySelector('.font-medium')?.textContent ?? '');
}

describe('CommandPaletteDialog and ShortcutCheatSheetDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.taskListMode = 'tasks';
    Element.prototype.scrollIntoView = vi.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = { platform: 'darwin' };
  });

  afterEach(() => {
    cleanup();
    consumePendingProjectFocus();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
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
