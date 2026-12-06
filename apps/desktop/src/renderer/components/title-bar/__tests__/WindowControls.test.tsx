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

// Unit: the first-run close dialog must release the window even when the main
// profile write is refused. The renderer may apply the chosen action once.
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

/**
 * 测试价值
 * - 生产入口与可观察结果：渲染真实 `WindowControls`，验证窗口在挂载时已最大化及运行期
 *   最大化／还原切换时，右上角按钮的图标（`data-icon="window-restore"` vs Square）与
 *   `aria-label`（`titleBar.restore` vs `titleBar.maximize`）同步切换，点击仍触发 `windowMaximize`。
 * - Bug／规则依据：Windows 右上角最大化按钮最大化后图标保持方框不变，用户无法一眼辨别是否已最大化。
 * - 现有覆盖缺口：原 `WindowControls.test.tsx` 与 `windowCloseBehavior.test.tsx` 仅覆盖关闭与最小化路径。
 * - 最小失败输入：`getWindowMaximizedState()` 返回 `true` 或 `onWindowMaximizedChange(true)` 推送后，
 *   按钮仍渲染单方框图标且标签仍为最大化，或在初始查询晚于实时推送返回时被旧值覆盖。
 * - tier：unit（jsdom，并入既有 `WindowControls.test.tsx` 避免新开小文件）。
 */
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

  // Live maximize event arrives before the mount query settles with stale `false`.
  act(() => emitMaximized?.(true));
  expect(screen.getByRole('button', { name: 'titleBar.restore' })).toBeTruthy();

  await act(async () => {
    resolveInitial(false);
    await Promise.resolve();
  });

  expect(screen.getByRole('button', { name: 'titleBar.restore' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'titleBar.maximize' })).toBeNull();
});
