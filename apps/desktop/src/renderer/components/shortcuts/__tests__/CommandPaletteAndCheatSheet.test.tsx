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
    getAppShortcutLinuxX11: () => false,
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

  // DESIGN.md §4: Escape must remain reachable and Enter must activate the focused result.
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
    // A pending background permission card must not also interpret Escape as Deny.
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
