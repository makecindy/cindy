// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { __resetTabGroupsForTest, getTabGroup, setTabGroup } from '@/features/right-sidebar/tabGroups';
import {
  readRightTabsPreferredWidth,
  writeRightTabsPreferredWidth,
} from '@/layout/rightTabsWidthPrefs';
import { LayoutResetControl } from '../LayoutResetControl';

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: toastSuccess, error: toastError },
}));

describe('LayoutResetControl', () => {
  type ResetResult = { layout: unknown; persisted: boolean };
  const reset = vi.fn<(token?: string) => Promise<ResetResult>>();
  const pendingToken = (owner: string) => window.localStorage.getItem(`xdt:sidebarTabGroupReset:v1:${owner}`);

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    __resetTabGroupsForTest();
    setDataOwnerGeneration('layout-reset-a');
    reset.mockReset();
    reset.mockResolvedValue({ layout: {}, persisted: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { layout: { reset } },
    });
  });

  it('从正式设置入口调用 main 布局重置并反馈成功', async () => {
    setTabGroup('file-browser', 'left');
    writeRightTabsPreferredWidth('partner', 360);
    writeRightTabsPreferredWidth('group', 540);
    const pending = Promise.withResolvers<ResetResult>();
    reset.mockReturnValueOnce(pending.promise);
    render(<LayoutResetControl />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.appearance.layout.reset' }));
    const token = reset.mock.calls[0][0];
    expect(token).toEqual(expect.any(String));
    expect(token).not.toBe('');
    expect(pendingToken('layout-reset-a')).toBe(token);
    expect(getTabGroup('file-browser')).toBe('left');

    await act(async () => pending.resolve({ layout: {}, persisted: true }));
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith('settings.appearance.layout.resetSuccess'),
    );
    expect(reset).toHaveBeenCalledOnce();
    expect(toastError).not.toHaveBeenCalled();
    expect(getTabGroup('file-browser')).toBe('right');
    expect(readRightTabsPreferredWidth('partner')).toBeUndefined();
    expect(readRightTabsPreferredWidth('group')).toBeUndefined();
    expect(pendingToken('layout-reset-a')).toBeNull();
  });

  it('main 应用布局但写盘失败时给出错误反馈', async () => {
    setTabGroup('file-browser', 'left');
    writeRightTabsPreferredWidth('partner', 360);
    reset.mockResolvedValueOnce({ layout: {}, persisted: false });
    render(<LayoutResetControl />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.appearance.layout.reset' }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('settings.appearance.layout.resetFailed'),
    );
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(getTabGroup('file-browser')).toBe('left');
    expect(readRightTabsPreferredWidth('partner')).toBe(360);
    expect(pendingToken('layout-reset-a')).toBeNull();
  });

  it('两次恢复逆序完成时，各自只清除发起恢复的账号标签位置', async () => {
    const first = Promise.withResolvers<{ layout: unknown; persisted: boolean }>();
    const second = Promise.withResolvers<{ layout: unknown; persisted: boolean }>();
    reset.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    setTabGroup('file-browser', 'left');
    const a = render(<LayoutResetControl />);
    fireEvent.click(a.getByRole('button', { name: 'settings.appearance.layout.reset' }));
    const aToken = reset.mock.calls[0][0];
    expect(pendingToken('layout-reset-a')).toBe(aToken);
    a.unmount();

    setDataOwnerGeneration('layout-reset-b');
    setTabGroup('file-browser', 'top');
    const b = render(<LayoutResetControl />);
    fireEvent.click(b.getByRole('button', { name: 'settings.appearance.layout.reset' }));
    const bToken = reset.mock.calls[1][0];
    expect(bToken).not.toBe(aToken);
    expect(pendingToken('layout-reset-b')).toBe(bToken);
    second.resolve({ layout: {}, persisted: true });
    await waitFor(() => expect(getTabGroup('file-browser')).toBe('right'));
    expect(pendingToken('layout-reset-b')).toBeNull();
    expect(pendingToken('layout-reset-a')).toBe(aToken);

    setTabGroup('file-browser', 'bottom');
    first.resolve({ layout: {}, persisted: true });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(2));
    expect(getTabGroup('file-browser')).toBe('bottom');
    expect(pendingToken('layout-reset-a')).toBeNull();
    setDataOwnerGeneration('layout-reset-a');
    expect(getTabGroup('file-browser')).toBe('right');
  });

  it('同一账号较早的恢复回执不清除较新恢复之后的停靠位置', async () => {
    const first = Promise.withResolvers<ResetResult>();
    const second = Promise.withResolvers<ResetResult>();
    reset.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    setTabGroup('file-browser', 'left');
    const a = render(<LayoutResetControl />);
    fireEvent.click(a.getByRole('button', { name: 'settings.appearance.layout.reset' }));
    a.unmount();

    const b = render(<LayoutResetControl />);
    fireEvent.click(b.getByRole('button', { name: 'settings.appearance.layout.reset' }));
    await act(async () => second.resolve({ layout: {}, persisted: true }));
    expect(getTabGroup('file-browser')).toBe('right');
    setTabGroup('file-browser', 'bottom');

    await act(async () => first.resolve({ layout: {}, persisted: true }));
    expect(getTabGroup('file-browser')).toBe('bottom');
    expect(pendingToken('layout-reset-a')).toBeNull();
  });

  it('main IPC 拒绝时恢复按钮并给出错误反馈', async () => {
    reset.mockRejectedValueOnce(new Error('layout IPC unavailable'));
    render(<LayoutResetControl />);

    const button = screen.getByRole('button', { name: 'settings.appearance.layout.reset' });
    fireEvent.click(button);

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('settings.appearance.layout.resetFailed'),
    );
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(pendingToken('layout-reset-a')).toBeNull();
  });

  it('无法持久化恢复标记时，不发送布局恢复请求或清除已有标签位置', () => {
    setTabGroup('file-browser', 'left');
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    try {
      render(<LayoutResetControl />);
      const button = screen.getByRole<HTMLButtonElement>('button', {
        name: 'settings.appearance.layout.reset',
      });
      fireEvent.click(button);
      expect(reset).not.toHaveBeenCalled();
      expect(toastError).toHaveBeenCalledWith('settings.appearance.layout.resetFailed');
      expect(getTabGroup('file-browser')).toBe('left');
      expect(button.disabled).toBe(false);
    } finally {
      write.mockRestore();
    }
  });
});
