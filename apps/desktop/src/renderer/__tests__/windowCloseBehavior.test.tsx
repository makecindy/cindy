// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WindowControls } from '@/components/title-bar/WindowControls';
import type { TitleBarQuitOutcome as QuitOutcome } from '../../shared/windowBehavior';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

it('auxiliary close overrides do not require the main-window behavior bridge', () => {
  const close = vi.fn();
  Object.defineProperty(window, 'electronAPI', { configurable:true, value:{platform:'win32'} });
  render(<WindowControls onClose={close} />);
  fireEvent.click(screen.getByRole('button', {name:'titleBar.close'}));
  expect(close).toHaveBeenCalledOnce();
});

/** Main's title-bar quit channels; by default main finds no turn and starts quitting. */
function quitRequestMocks() {
  return {
    requestQuit: vi.fn(async (): Promise<QuitOutcome> => 'quitting'),
    resolveQuitConfirmation: vi.fn(
      async (confirmed: boolean): Promise<QuitOutcome> => (confirmed ? 'quitting' : 'none'),
    ),
  };
}

/** The non-cancellable closing state (disabled X / closing overlay) is on screen. */
function isClosing(): boolean {
  return screen.queryAllByLabelText('titleBar.closing.title').length > 0;
}

function installWindowsApi(closeBehavior: 'quit' | 'tray' | null) {
  let closeBehaviorRequested: (() => void) | null = null;
  const getWindowsCloseBehavior = vi.fn(async () => closeBehavior);
  const setWindowsCloseBehavior = vi.fn(async (behavior: 'quit' | 'tray') => behavior);
  const onWindowsCloseBehaviorRequested = vi.fn((callback: () => void) => {
    closeBehaviorRequested = callback;
    return vi.fn();
  });
  const notifyWindowsCloseBehaviorPromptShown = vi.fn();
  const { requestQuit, resolveQuitConfirmation } = quitRequestMocks();
  const windowClose = vi.fn();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'win32',
      windowBehavior: {
        getWindowsCloseBehavior,
        setWindowsCloseBehavior,
        onWindowsCloseBehaviorRequested,
        notifyWindowsCloseBehaviorPromptShown,
        requestQuit,
        resolveQuitConfirmation,
      },
      windowClose,
      windowMinimize: vi.fn(),
      windowMaximize: vi.fn(),
    } as unknown as Window['electronAPI'],
  });
  return {
    getWindowsCloseBehavior,
    setWindowsCloseBehavior,
    onWindowsCloseBehaviorRequested,
    notifyWindowsCloseBehaviorPromptShown,
    requestQuit,
    resolveQuitConfirmation,
    windowClose,
    requestCloseBehavior: () => closeBehaviorRequested?.(),
  };
}

function installLinuxApi(closeBehavior: 'quit' | 'minimize' | null) {
  let closeBehaviorRequested: (() => void) | null = null;
  const getLinuxCloseBehavior = vi.fn(async () => closeBehavior);
  const setLinuxCloseBehavior = vi.fn(async (behavior: 'quit' | 'minimize') => behavior);
  const onLinuxCloseBehaviorRequested = vi.fn((callback: () => void) => {
    closeBehaviorRequested = callback;
    return vi.fn();
  });
  const notifyLinuxCloseBehaviorPromptShown = vi.fn();
  const { requestQuit, resolveQuitConfirmation } = quitRequestMocks();
  const windowClose = vi.fn();
  const windowMinimize = vi.fn();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'linux',
      windowBehavior: {
        getLinuxCloseBehavior,
        setLinuxCloseBehavior,
        onLinuxCloseBehaviorRequested,
        notifyLinuxCloseBehaviorPromptShown,
        requestQuit,
        resolveQuitConfirmation,
      },
      windowClose,
      windowMinimize,
      windowMaximize: vi.fn(),
    } as unknown as Window['electronAPI'],
  });
  return {
    getLinuxCloseBehavior,
    setLinuxCloseBehavior,
    onLinuxCloseBehaviorRequested,
    notifyLinuxCloseBehaviorPromptShown,
    requestQuit,
    resolveQuitConfirmation,
    windowClose,
    windowMinimize,
    requestCloseBehavior: () => closeBehaviorRequested?.(),
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
  delete (window as Partial<Window>).electronAPI;
});

describe.each(['win32', 'linux'] as const)('%s close prompt dismissal', (platform) => {
  it.each(['button', 'escape'] as const)('cancels via %s without saving or closing, and can reopen', async (method) => {
    const api = platform === 'win32' ? installWindowsApi(null) : installLinuxApi(null);
    render(<WindowControls />);
    act(() => api.requestCloseBehavior());
    await screen.findByRole('alertdialog');

    if (method === 'button') {
      fireEvent.click(screen.getByRole('button', { name: 'common.dismiss' }));
    } else {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape' });
    }

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const setBehavior = 'setWindowsCloseBehavior' in api ? api.setWindowsCloseBehavior : api.setLinuxCloseBehavior;
    expect(setBehavior).not.toHaveBeenCalled();
    expect(api.windowClose).not.toHaveBeenCalled();
    expect(window.electronAPI.windowMinimize).not.toHaveBeenCalled();
    expect(api.requestQuit).not.toHaveBeenCalled();
    act(() => api.requestCloseBehavior());
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });

  // User-confirmed behavior (2026-11-25): a failed save of the first close choice no longer
  // strands the prompt. It reports the failure, closes the prompt and applies the choice once.
  it('keeps the prompt open while saving, then applies the unsaved choice once after a failed save', async () => {
    const api = platform === 'win32' ? installWindowsApi(null) : installLinuxApi(null);
    let rejectSave!: (error: Error) => void;
    const setBehavior = 'setWindowsCloseBehavior' in api ? api.setWindowsCloseBehavior : api.setLinuxCloseBehavior;
    setBehavior.mockImplementation(() => new Promise<never>((_resolve, reject) => { rejectSave = reject; }));
    render(<WindowControls />);
    act(() => api.requestCloseBehavior());
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'settings.windowBehavior.closeBehavior.quit' }));
    const dismiss = screen.getByRole('button', { name: 'common.dismiss' }) as HTMLButtonElement;
    expect(dismiss.disabled).toBe(true);
    fireEvent.click(dismiss);
    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    await act(async () => rejectSave(new Error('failed')));
    // The choice prompt is gone; what remains is the ordinary closing state.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'settings.windowBehavior.closeBehavior.quit' })).toBeNull());
    // "Quit" still goes to main's guarded quit request; the unsaved choice travels with it so
    // main applies it to this close instead of reading the (still empty) saved behavior.
    await waitFor(() => expect(api.requestQuit).toHaveBeenCalledExactlyOnceWith('quit'));
    expect(api.windowClose).not.toHaveBeenCalled();
  });

  // Close-once meets the quit guard (PR #9779 on top of the 2026-11-25 close-once change): if the
  // quit request fails, the fallback close must name the unsaved choice too. A bare
  // 'window-close' reads the saved behavior, finds none and reopens the chooser.
  it('keeps the unsaved choice when a failed quit request falls back to the main-side close', async () => {
    const api = platform === 'win32' ? installWindowsApi(null) : installLinuxApi(null);
    const setBehavior = 'setWindowsCloseBehavior' in api ? api.setWindowsCloseBehavior : api.setLinuxCloseBehavior;
    setBehavior.mockRejectedValue(new Error('failed'));
    api.requestQuit.mockRejectedValue(new Error('No handler registered'));
    render(<WindowControls />);
    act(() => api.requestCloseBehavior());
    await screen.findByRole('alertdialog');

    fireEvent.click(screen.getByRole('button', { name: 'settings.windowBehavior.closeBehavior.quit' }));

    await waitFor(() => expect(api.windowClose).toHaveBeenCalledExactlyOnceWith('quit'));
    expect(isClosing()).toBe(false);
  });
});

describe('Windows close behavior', () => {
  it('uses the default minimize action when no override is provided', () => {
    installWindowsApi(null);
    render(<WindowControls />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.minimize' }));

    expect(window.electronAPI.windowMinimize).toHaveBeenCalledTimes(1);
  });

  it('uses a window-specific minimize action when provided', () => {
    installWindowsApi(null);
    const onMinimize = vi.fn();
    render(<WindowControls onMinimize={onMinimize} />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.minimize' }));

    expect(onMinimize).toHaveBeenCalledTimes(1);
    expect(window.electronAPI.windowMinimize).not.toHaveBeenCalled();
  });

  it('hides minimize when the current surface opts out', () => {
    installWindowsApi(null);
    render(<WindowControls showMinimize={false} />);

    expect(screen.queryByRole('button', { name: 'titleBar.minimize' })).toBeNull();
  });

  it('does not subscribe to main-window close requests from a secondary window', () => {
    window.history.replaceState({}, '', '/?secondaryWindow=1');
    const api = installWindowsApi(null);

    render(<WindowControls />);

    expect(api.onWindowsCloseBehaviorRequested).not.toHaveBeenCalled();
  });

  it('closes to the tray without showing the quit protection flow', async () => {
    const api = installWindowsApi('tray');
    render(<WindowControls />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));

    await waitFor(() => expect(api.windowClose).toHaveBeenCalledTimes(1));
    expect(api.getWindowsCloseBehavior).toHaveBeenCalledTimes(1);
    expect(api.requestQuit).not.toHaveBeenCalled();
  });

  // Main reads the busy state and quits in the same request; the renderer only shows the
  // closing state after main says it is quitting, and never sends a second close of its own.
  it('keeps the existing quit protection flow when quit is selected', async () => {
    const api = installWindowsApi('quit');
    render(<WindowControls />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));

    await waitFor(() => expect(isClosing()).toBe(true));
    expect(api.getWindowsCloseBehavior).toHaveBeenCalledTimes(1);
    expect(api.requestQuit).toHaveBeenCalledTimes(1);
    expect(api.resolveQuitConfirmation).not.toHaveBeenCalled();
    expect(api.windowClose).not.toHaveBeenCalled();
  });

  // Review findings (PR #9779): the X's confirmation used to end in a 'window-close' carrying a
  // renderer-made "already checked" flag. The answer now goes back to main, which owns the
  // confirmation record and may still ask natively; the renderer enters the closing state only
  // when main reports it is quitting, so a declined or cancelled answer cannot strand it there.
  it.each([
    ['main quits', 'quitting', true],
    ['main keeps running', 'none', false],
  ] as const)('confirming the in-app dialog when %s', async (_label, answer, closing) => {
    const api = installWindowsApi('quit');
    api.requestQuit.mockResolvedValue('confirm');
    api.resolveQuitConfirmation.mockResolvedValue(answer);
    render(<WindowControls />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));

    expect(await screen.findByText('titleBar.closeConfirm.title')).toBeTruthy();
    expect(isClosing()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'titleBar.closeConfirm.confirm' }));

    await waitFor(() => expect(api.resolveQuitConfirmation).toHaveBeenCalledExactlyOnceWith(true));
    if (closing) {
      await waitFor(() => expect(isClosing()).toBe(true));
      expect(screen.getByText('titleBar.closeConfirm.title')).toBeTruthy();
    } else {
      await waitFor(() => expect(screen.queryByText('titleBar.closeConfirm.title')).toBeNull());
      expect(isClosing()).toBe(false);
      expect(screen.getByRole('button', { name: 'titleBar.close' })).toBeTruthy();
    }
    expect(api.windowClose).not.toHaveBeenCalled();
  });

  // Main keeps the confirmation record until it hears back; every way the dialog goes away
  // without confirming must report the cancel, or Alt+F4 / tray Quit keep deferring to it.
  it.each(['cancel button', 'escape', 'unmount'] as const)(
    'reports dismissal by %s of the in-app dialog to main',
    async (method) => {
      const api = installWindowsApi('quit');
      api.requestQuit.mockResolvedValue('confirm');
      const view = render(<WindowControls />);
      fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
      expect(await screen.findByText('titleBar.closeConfirm.title')).toBeTruthy();

      if (method === 'cancel button') {
        fireEvent.click(screen.getByRole('button', { name: 'titleBar.closeConfirm.cancel' }));
      } else if (method === 'escape') {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape' });
      } else {
        view.unmount();
      }

      await waitFor(() => expect(api.resolveQuitConfirmation).toHaveBeenCalledExactlyOnceWith(false));
      if (method !== 'unmount') {
        await waitFor(() => expect(screen.queryByText('titleBar.closeConfirm.title')).toBeNull());
        expect(isClosing()).toBe(false);
      }
      expect(api.windowClose).not.toHaveBeenCalled();
    },
  );

  // Review follow-up: the X instance can unmount (login / main route switch) while main is
  // still answering. A 'confirm' answer then has no dialog to show, so the record main just
  // made must be cancelled, or Alt+F4 / tray Quit keep deferring to a dialog nobody sees.
  it('cancels a confirmation main records after the X instance unmounted', async () => {
    const api = installWindowsApi('quit');
    let answer!: (outcome: QuitOutcome) => void;
    api.requestQuit.mockReturnValue(new Promise<QuitOutcome>((resolve) => { answer = resolve; }));
    const view = render(<WindowControls />);
    fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
    await waitFor(() => expect(api.requestQuit).toHaveBeenCalledTimes(1));

    view.unmount();
    await act(async () => answer('confirm'));

    expect(api.resolveQuitConfirmation).toHaveBeenCalledExactlyOnceWith(false);
  });

  // If the quit request itself fails, main's 'window-close' route still runs the guarded close
  // (native confirmation when busy); the renderer stays usable in case the user cancels there.
  it('hands a failed quit request to the main-side guarded close', async () => {
    const api = installWindowsApi('quit');
    api.requestQuit.mockRejectedValue(new Error('No handler registered'));
    render(<WindowControls />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));

    await waitFor(() => expect(api.windowClose).toHaveBeenCalledExactlyOnceWith());
    expect(isClosing()).toBe(false);
    expect(screen.queryByText('titleBar.closeConfirm.title')).toBeNull();
  });

  it('uses the Cindy dialog for the first close and persists the safe tray choice', async () => {
    const api = installWindowsApi(null);
    render(<WindowControls />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));

    expect(await screen.findByText('settings.windowBehavior.closePrompt.title')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.windowBehavior.closeBehavior.tray' }),
    );

    await waitFor(() => expect(api.setWindowsCloseBehavior).toHaveBeenCalledWith('tray'));
    await waitFor(() => expect(api.windowClose).toHaveBeenCalledTimes(1));
    expect(api.requestQuit).not.toHaveBeenCalled();
  });

  it('opens the same dialog for a native Windows close request', async () => {
    const api = installWindowsApi(null);
    render(<WindowControls />);

    act(() => api.requestCloseBehavior());

    expect(await screen.findByText('settings.windowBehavior.closePrompt.title')).toBeTruthy();
    await waitFor(() => expect(api.notifyWindowsCloseBehaviorPromptShown).toHaveBeenCalledOnce());
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.windowBehavior.closeBehavior.quit' }),
    );

    await waitFor(() => expect(api.setWindowsCloseBehavior).toHaveBeenCalledWith('quit'));
    await waitFor(() => expect(api.requestQuit).toHaveBeenCalledTimes(1));
    expect(api.windowClose).not.toHaveBeenCalled();
  });

  it('acknowledges another native close request while the custom dialog is already visible', async () => {
    const api = installWindowsApi(null);
    render(<WindowControls />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
    expect(await screen.findByText('settings.windowBehavior.closePrompt.title')).toBeTruthy();
    await waitFor(() => expect(api.notifyWindowsCloseBehaviorPromptShown).toHaveBeenCalledOnce());

    act(() => api.requestCloseBehavior());

    expect(api.notifyWindowsCloseBehaviorPromptShown).toHaveBeenCalledTimes(2);
  });
});

describe('Linux close behavior', () => {
  it('minimizes immediately when the saved behavior is minimize', async () => {
    const api = installLinuxApi('minimize');
    render(<WindowControls />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));

    await waitFor(() => expect(api.windowMinimize).toHaveBeenCalledTimes(1));
    expect(api.getLinuxCloseBehavior).toHaveBeenCalledTimes(1);
    expect(api.requestQuit).not.toHaveBeenCalled();
    expect(api.windowClose).not.toHaveBeenCalled();
  });

  it('uses the Cindy dialog for the first close and persists the minimize choice', async () => {
    const api = installLinuxApi(null);
    render(<WindowControls />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));

    expect(await screen.findByText('settings.windowBehavior.closePrompt.title')).toBeTruthy();
    expect(screen.getByText('settings.windowBehavior.closePrompt.linuxDetail')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.windowBehavior.closeBehavior.minimize' }),
    );

    await waitFor(() => expect(api.setLinuxCloseBehavior).toHaveBeenCalledWith('minimize'));
    await waitFor(() => expect(api.windowMinimize).toHaveBeenCalledTimes(1));
    expect(api.requestQuit).not.toHaveBeenCalled();
  });

  it('keeps the existing quit protection flow when quit is selected', async () => {
    const api = installLinuxApi('quit');
    render(<WindowControls />);

    fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));

    await waitFor(() => expect(isClosing()).toBe(true));
    expect(api.requestQuit).toHaveBeenCalledTimes(1);
    expect(api.windowClose).not.toHaveBeenCalled();
    expect(api.windowMinimize).not.toHaveBeenCalled();
  });

  it('opens the same dialog for a native Linux close request', async () => {
    const api = installLinuxApi(null);
    render(<WindowControls />);

    act(() => api.requestCloseBehavior());

    expect(await screen.findByText('settings.windowBehavior.closePrompt.title')).toBeTruthy();
    await waitFor(() => expect(api.notifyLinuxCloseBehaviorPromptShown).toHaveBeenCalledOnce());
  });
});
