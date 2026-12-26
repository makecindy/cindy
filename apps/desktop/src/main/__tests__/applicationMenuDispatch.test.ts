import type { BrowserWindow } from 'electron';
import { describe, expect, it } from 'vitest';

import type { ApplicationMenuCommand } from '../../shared/applicationMenuCommands';
import { sendApplicationMenuCommand } from '../applicationMenuDispatch';

function openWindow(state: { visible?: boolean; minimized?: boolean; loading?: boolean; destroyed?: boolean } = {}) {
  const { visible = true, minimized = false, loading = false, destroyed = false } = state;
  const calls: string[] = [];
  let finishLoad: (() => void) | undefined;
  const win = {
    visible,
    minimized,
    isDestroyed: () => destroyed,
    isVisible: () => win.visible,
    isMinimized: () => win.minimized,
    restore: () => { win.minimized = false; win.visible = true; calls.push('restore'); },
    show: () => { win.visible = true; calls.push('show'); },
    focus: () => { calls.push('focus'); },
    webContents: {
      isLoading: () => loading,
      once: (event: string, listener: () => void) => { if (event === 'did-finish-load') finishLoad = listener; },
      send: (_channel: string, command: ApplicationMenuCommand) => {
        calls.push(`${command}:${win.visible && !win.minimized ? 'on screen' : 'off screen'}`);
      },
    },
  };
  return {
    calls,
    finishLoad: () => finishLoad?.(),
    run: (command: ApplicationMenuCommand) => sendApplicationMenuCommand(win as unknown as BrowserWindow, command),
  };
}

describe('checking for updates from the application menu', () => {
  it.each([
    ['closed', { visible: false }, ['show', 'focus']],
    ['minimized', { visible: false, minimized: true }, ['restore', 'show', 'focus']],
    ['minimized but still reported visible', { minimized: true }, ['restore', 'show', 'focus']],
  ])('brings back a %s main window before checking', (_name, state, revealed) => {
    const { calls, run } = openWindow(state);
    run('check-for-updates');
    expect(calls).toEqual([...revealed, 'check-for-updates:on screen']);
  });

  it('checks without raising or focusing a window that is already on screen', () => {
    const { calls, run } = openWindow();
    run('check-for-updates');
    expect(calls).toEqual(['check-for-updates:on screen']);
  });

  it('shows a hidden window at once and starts checking after its page has loaded', () => {
    const { calls, run, finishLoad } = openWindow({ visible: false, loading: true });
    run('check-for-updates');
    expect(calls).toEqual(['show', 'focus']);
    finishLoad();
    expect(calls).toEqual(['show', 'focus', 'check-for-updates:on screen']);
  });
});

it('still raises the main window for other menu commands', () => {
  const { calls, run } = openWindow();
  run('open-about');
  expect(calls).toEqual(['show', 'focus', 'open-about:on screen']);
});

it.each(['check-for-updates', 'open-about'] as const)('ignores %s once the main window is gone', (command) => {
  const { calls, run } = openWindow({ destroyed: true, visible: false });
  run(command);
  expect(calls).toEqual([]);
});
