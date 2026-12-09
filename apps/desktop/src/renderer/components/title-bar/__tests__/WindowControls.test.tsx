// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { toast } from '@/lib/toast';
import { WindowControls } from '../WindowControls';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('dismisses the first Windows close dialog and applies the unsaved choice once', async () => {
  const refuse = new Error('[PRECONDITION_FAILED] fixture refusal');
  const windowClose = vi.fn();
  const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
  const setWindowsCloseBehavior = vi.fn().mockRejectedValue(refuse);
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    windowClose,
    windowBehavior: {
      getWindowsCloseBehavior: vi.fn().mockResolvedValue(null),
      setWindowsCloseBehavior,
      onWindowsCloseBehaviorRequested: () => () => {},
      notifyWindowsCloseBehaviorPromptShown: vi.fn(),
    },
  });

  render(<WindowControls />);
  fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
  const tray = await screen.findByRole('button', { name: 'settings.windowBehavior.closeBehavior.tray' });
  fireEvent.click(tray);
  await waitFor(() => expect(windowClose).toHaveBeenCalledExactlyOnceWith('tray'));

  expect(setWindowsCloseBehavior).toHaveBeenCalledExactlyOnceWith('tray');
  expect(errorToast).toHaveBeenCalledExactlyOnceWith('ipcError.PRECONDITION_FAILED');
  expect(screen.queryByText('settings.windowBehavior.closePrompt.title')).toBeNull();
});

it('hydrates maximized state on mount and toggles between maximize and restore icons on live updates', async () => {
  const windowMaximize = vi.fn();
  const unsub = vi.fn();
  let emitMaximized: ((maximized: boolean) => void) | undefined;
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    windowMaximize,
    getWindowMaximizedState: vi.fn().mockResolvedValue(true),
    onWindowMaximizedChange: vi.fn((cb: (maximized: boolean) => void) => {
      emitMaximized = cb;
      return unsub;
    }),
    windowBehavior: {
      onWindowsCloseBehaviorRequested: () => () => {},
      notifyWindowsCloseBehaviorPromptShown: vi.fn(),
    },
  });

  const { unmount } = render(<WindowControls />);

  const restoreBtn = await screen.findByRole('button', { name: 'titleBar.restore' });
  expect(restoreBtn.querySelector('[data-icon="window-restore"]')).not.toBeNull();

  fireEvent.click(restoreBtn);
  expect(windowMaximize).toHaveBeenCalledTimes(1);

  act(() => emitMaximized?.(false));
  const maximizeBtn = screen.getByRole('button', { name: 'titleBar.maximize' });
  expect(maximizeBtn.querySelector('[data-icon="window-restore"]')).toBeNull();

  act(() => emitMaximized?.(true));
  expect(
    screen.getByRole('button', { name: 'titleBar.restore' }).querySelector('[data-icon="window-restore"]'),
  ).not.toBeNull();

  unmount();
  expect(unsub).toHaveBeenCalledTimes(1);
});

it('does not let a stale initial maximized query overwrite a newer live push event', async () => {
  let resolveInitial!: (value: boolean) => void;
  let emitMaximized: ((maximized: boolean) => void) | undefined;
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    windowMaximize: vi.fn(),
    getWindowMaximizedState: vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveInitial = resolve;
        }),
    ),
    onWindowMaximizedChange: vi.fn((cb: (maximized: boolean) => void) => {
      emitMaximized = cb;
      return () => {};
    }),
    windowBehavior: {
      onWindowsCloseBehaviorRequested: () => () => {},
      notifyWindowsCloseBehaviorPromptShown: vi.fn(),
    },
  });

  render(<WindowControls />);

  act(() => emitMaximized?.(true));
  expect(screen.getByRole('button', { name: 'titleBar.restore' })).toBeTruthy();

  await act(async () => {
    resolveInitial(false);
    await Promise.resolve();
  });

  expect(screen.getByRole('button', { name: 'titleBar.restore' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'titleBar.maximize' })).toBeNull();
});
