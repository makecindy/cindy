// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getTabGroup, setTabGroup } from '@/features/right-sidebar/tabGroups';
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
  const reset = vi.fn<() => Promise<{ layout: unknown; persisted: boolean }>>();

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    setDataOwnerGeneration('layout-reset-a');
    reset.mockResolvedValue({ layout: {}, persisted: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { layout: { reset } },
    });
  });

  it('从正式设置入口调用 main 布局重置并反馈成功', async () => {
    render(<LayoutResetControl />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.appearance.layout.reset' }));

    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith('settings.appearance.layout.resetSuccess'),
    );
    expect(reset).toHaveBeenCalledOnce();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('main 应用布局但写盘失败时给出错误反馈', async () => {
    setTabGroup('file-browser', 'left');
    reset.mockResolvedValueOnce({ layout: {}, persisted: false });
    render(<LayoutResetControl />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.appearance.layout.reset' }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('settings.appearance.layout.resetFailed'),
    );
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(getTabGroup('file-browser')).toBe('left');
  });

  it('两次恢复逆序完成时，各自只清除发起恢复的账号标签位置', async () => {
    const first = Promise.withResolvers<{ layout: unknown; persisted: boolean }>();
    const second = Promise.withResolvers<{ layout: unknown; persisted: boolean }>();
    reset.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    setTabGroup('file-browser', 'left');
    const a = render(<LayoutResetControl />);
    fireEvent.click(a.getByRole('button', { name: 'settings.appearance.layout.reset' }));
    a.unmount();

    setDataOwnerGeneration('layout-reset-b');
    setTabGroup('file-browser', 'top');
    const b = render(<LayoutResetControl />);
    fireEvent.click(b.getByRole('button', { name: 'settings.appearance.layout.reset' }));
    second.resolve({ layout: {}, persisted: true });
    await waitFor(() => expect(getTabGroup('file-browser')).toBe('right'));

    setTabGroup('file-browser', 'bottom');
    first.resolve({ layout: {}, persisted: true });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(2));
    expect(getTabGroup('file-browser')).toBe('bottom');
    setDataOwnerGeneration('layout-reset-a');
    expect(getTabGroup('file-browser')).toBe('right');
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
  });
});
