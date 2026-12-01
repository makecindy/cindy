// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
      workingDir: '/Users/dev/project-alpha',
      updatedAt: '2026-12-01T10:00:00.000Z',
    },
    {
      id: 'sess-beta',
      title: 'Draft release notes',
      status: 'active',
      workingDir: '/Users/dev/docs',
      updatedAt: '2026-12-01T09:00:00.000Z',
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
  useTranslation: () => ({ t: (key: string) => key }),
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
    subscribeAppShortcuts: () => () => {},
  };
});

import { CommandPaletteDialog } from '../CommandPaletteDialog';
import { ShortcutCheatSheetDialog } from '../ShortcutCheatSheetDialog';

describe('CommandPaletteDialog and ShortcutCheatSheetDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.taskListMode = 'tasks';
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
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

    // Switching to > prefix hides tasks and shows commands only, including Inbox complete wording.
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '>completeTask' } });
    expect(screen.queryByText('Fix login redirect')).toBeNull();
    expect(screen.getByText('shortcuts.palette.completeTask')).toBeTruthy();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes CommandPaletteDialog on Escape', () => {
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <CommandPaletteDialog open mode="commands" activeSessionId={null} onClose={onClose} />
      </MemoryRouter>,
    );
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders ShortcutCheatSheetDialog groups and navigates to shortcut settings on customize click', () => {
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <ShortcutCheatSheetDialog open onClose={onClose} />
      </MemoryRouter>,
    );

    expect(screen.getByText('settings.shortcuts.groups.navigation')).toBeTruthy();
    expect(screen.getByText('⌘K')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'shortcuts.cheatsheet.customize' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith('/settings?tab=shortcuts');
  });
});
