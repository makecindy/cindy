// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { resolvedLanguage: 'en' },
  }),
}));

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/', search: '' }),
  useNavigate: () => vi.fn(),
}));

vi.mock('@/lib/checkForUpdateWithToast', () => ({
  checkForUpdateWithToast: vi.fn(),
}));

import { MenuButton } from '@/components/title-bar/MenuButton';
import { PerformanceTrace } from '@/components/performance-trace/PerformanceTrace';
import type { PerformanceTraceState } from '../../../../shared/performanceTrace';
vi.mock('@/features/device-link/useSharedTaskTasks', () => ({ useSharedTaskTasks: vi.fn() }));
vi.mock('@/features/device-link/JoinSharedTaskDialog', () => ({
  JoinSharedTaskDialog: () => null,
}));
vi.mock('@/features/device-link/SharedTaskEndedNotice', () => ({
  SharedTaskEndedNotice: () => null,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('MenuButton tooltip and dropdown interaction', () => {
  it('does not offer performance tracing in a secondary window', async () => {
    window.history.replaceState(null, '', '/?secondaryWindow=1');
    const user = userEvent.setup();
    render(<MenuButton />);
    await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
    expect(screen.queryByRole('menuitem', { name: 'performanceTrace.title' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'titleBar.menuItems.resourceUsage' })).toBeTruthy();
  });
  it('starts a new recording on menu reentry while keeping the previous report accessible', async () => {
    let state: PerformanceTraceState = {
      phase: 'idle',
      startedAt: null,
      reportId: null,
      uploaded: false,
      partial: false,
      durationMs: 0,
    };
    const command = vi.fn(async (action: string) => {
      if (action === 'start')
        state = {
          ...state,
          phase: 'recording',
          startedAt: Date.now(),
          reportId: 'ABCD-EFGH',
          uploaded: false,
        };
      if (action === 'stop') state = { ...state, phase: 'ready', durationMs: 3000 };
      if (action === 'upload') state = { ...state, uploaded: true };
      return state;
    });
    vi.stubGlobal('electronAPI', {
      performanceTrace: { command, events: vi.fn(), onState: () => () => {} },
    });
    const user = userEvent.setup();
    render(
      <>
        <MenuButton />
        <PerformanceTrace />
      </>,
    );
    await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
    await user.click(screen.getByRole('menuitem', { name: 'performanceTrace.title' }));
    expect(await screen.findByRole('alertdialog', { name: 'performanceTrace.title' })).toBeTruthy();
    expect(screen.queryByRole('menu')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'performanceTrace.start' }));
    expect(await screen.findByRole('button', { name: 'performanceTrace.stop' })).toBeTruthy();
    expect(command).toHaveBeenCalledWith('start', undefined);
    await user.click(screen.getByRole('button', { name: 'performanceTrace.stop' }));
    await user.type(screen.getByRole('textbox'), 'Slow typing');
    await user.click(screen.getByRole('button', { name: 'performanceTrace.close' }));
    const reopen = async () => {
      await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
      await user.click(screen.getByRole('menuitem', { name: 'performanceTrace.title' }));
      expect(await screen.findByRole('button', { name: 'performanceTrace.start' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'performanceTrace.submit' })).toBeNull();
    };
    await reopen();
    await user.click(screen.getByRole('button', { name: 'performanceTrace.previous' }));
    expect(
      screen.getByRole('alertdialog', { name: 'performanceTrace.previousResult' }),
    ).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Slow typing');
    await user.click(screen.getByRole('button', { name: 'performanceTrace.submit' }));
    expect(command).toHaveBeenCalledWith('upload', 'Slow typing');
    await user.click(screen.getByRole('button', { name: 'performanceTrace.close' }));
    await reopen();
    await user.click(screen.getByRole('button', { name: 'performanceTrace.start' }));
    await user.click(await screen.findByRole('button', { name: 'performanceTrace.stop' }));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });
  it('dismisses the tooltip when the menu opens', async () => {
    const user = userEvent.setup();
    render(<MenuButton />);

    const trigger = screen.getByRole('button', { name: 'titleBar.menu' });
    await user.hover(trigger);

    expect((await screen.findByRole('tooltip')).textContent).toContain('titleBar.menu');

    await user.click(trigger);

    expect(screen.getByRole('menu')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });

  it('exposes command palette and shortcut cheatsheet entries with dynamic shortcuts', async () => {
    const { subscribeDesktopShortcutCommand } = await import('@/lib/desktopShortcutCommands');
    const dispatched: string[] = [];
    const unsub = subscribeDesktopShortcutCommand((cmd) => {
      dispatched.push(cmd.type);
      return true;
    });
    try {
      const user = userEvent.setup();
      render(<MenuButton />);
      await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
      const paletteItem = screen.getByRole('menuitem', {
        name: 'settings.shortcuts.items.command-palette.label',
      });
      const cheatItem = screen.getByRole('menuitem', {
        name: 'settings.shortcuts.items.shortcut-cheatsheet.label',
      });
      expect(paletteItem.textContent).toMatch(/K$/);
      expect(cheatItem.textContent).toMatch(/\/$/);
      await user.click(paletteItem);
      expect(dispatched).toEqual(['open-command-palette']);
    } finally {
      unsub();
    }
  });

  it('shows the privacy screen entry only on macOS 14+ and triggers activation', async () => {
    const activateAwayGuard = vi.fn(async () => ({ ok: true as const }));
    vi.stubGlobal('electronAPI', {
      platform: 'darwin',
      osRelease: '22.6.0',
      windowBehavior: { activateAwayGuard },
    });
    const user = userEvent.setup();
    const { unmount } = render(<MenuButton />);
    await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
    expect(screen.queryByRole('menuitem', { name: 'awayGuard.quickAction.label' })).toBeNull();
    unmount();

    vi.stubGlobal('electronAPI', {
      platform: 'darwin',
      osRelease: '24.0.0',
      windowBehavior: { activateAwayGuard },
    });
    render(<MenuButton />);
    await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
    const item = screen.getByRole('menuitem', { name: 'awayGuard.quickAction.label' });
    await user.click(item);
    expect(activateAwayGuard).toHaveBeenCalledTimes(1);
  });

  it('marks the opened menu surface as no-drag so settings stays clickable over window drag regions', async () => {
    const user = userEvent.setup();
    render(<MenuButton />);
    await user.click(screen.getByRole('button', { name: 'titleBar.menu' }));
    const menu = screen.getByRole('menu');
    expect(
      (menu.style as CSSStyleDeclaration & { WebkitAppRegion?: string }).WebkitAppRegion,
    ).toBe('no-drag');
  });
});
