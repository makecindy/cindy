/**
 * 测试价值
 * - 生产入口与可观察结果：渲染真实 `RemoteTerminalSetting` 设置卡，验证读取初始开关状态、切换开关调用
 *   `setRemoteTerminalEnabled`、同步跨窗口 `onRemoteTerminalEnabledChanged` 推送以及失败时展示无障碍报错。
 * - Bug／规则依据：需求要求 Desktop「设置 → 远程连接」提供显式受控开关，默认关闭。
 * - 现有覆盖缺口：新增设置组件，无既有单测。
 * - 最小失败输入：开关未读取初始状态、点击未触发 IPC、或写入失败未提示错误。
 * - tier：unit（jsdom 组件单测）。
 */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteTerminalSetting } from '../RemoteTerminalSetting';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  cleanup();
});

describe('RemoteTerminalSetting', () => {
  it('hydrates state, toggles via IPC, syncs external push, and reports save errors', async () => {
    let listener: ((payload: { remoteTerminalEnabled: boolean }) => void) | undefined;
    const getState = vi.fn(async () => ({
      remoteControlEnabled: true,
      remoteTerminalEnabled: false,
      keepAwake: false,
    }));
    const setRemoteTerminalEnabled = vi
      .fn<(next: boolean) => Promise<{ remoteTerminalEnabled: boolean }>>()
      .mockResolvedValueOnce({ remoteTerminalEnabled: true })
      .mockRejectedValueOnce(new Error('disk full'));
    const onRemoteTerminalEnabledChanged = vi.fn((cb: (payload: { remoteTerminalEnabled: boolean }) => void) => {
      listener = cb;
      return () => {
        listener = undefined;
      };
    });

    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          getState,
          setRemoteTerminalEnabled,
          onRemoteTerminalEnabledChanged,
        },
      },
    });

    render(<RemoteTerminalSetting />);
    await act(async () => {});

    const toggle = screen.getByRole('switch', { name: 'remoteTerminal.allow' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    await act(async () => {});
    expect(setRemoteTerminalEnabled).toHaveBeenCalledWith(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    // External settings sync turns it off
    act(() => {
      listener?.({ remoteTerminalEnabled: false });
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    // Save failure keeps previous state and surfaces alert
    fireEvent.click(toggle);
    await act(async () => {});
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('alert').textContent).toBe('remoteTerminal.saveError');
  });
});
