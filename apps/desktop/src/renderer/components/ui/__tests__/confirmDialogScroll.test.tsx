// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from '../confirm-dialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const flashScrollbar = vi.fn();
vi.mock('@/lib/scrollbarAutoHide', () => ({
  flashScrollbar: (el: Element) => flashScrollbar(el),
}));

afterEach(() => {
  cleanup();
  flashScrollbar.mockClear();
});

const longContent = (
  <div>
    {Array.from({ length: 40 }, (_, i) => (
      <p key={i}>权限条目 {i}</p>
    ))}
  </div>
);

describe('ConfirmDialog 长内容布局', () => {
  it('弹窗限高、按钮固定,长内容进内部滚动区', () => {
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="更新确认"
        description="从 1.0.0 更新到 2.0.0"
        content={longContent}
        confirmText="更新"
      />,
    );
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.className).toContain('max-h-[85vh]');
    expect(dialog.className).toContain('flex-col');

    const scrollers = dialog.querySelectorAll('.overflow-y-auto');
    expect(scrollers.length).toBe(1);
    const scroller = scrollers[0] as HTMLElement;
    expect(scroller.className).toContain('min-h-0');
    expect(scroller.className).toContain('flex-1');
    expect(scroller.textContent).toContain('权限条目 39');

    expect(screen.getByText('更新确认').className).toContain('shrink-0');
    const confirmBtn = screen.getByRole('button', { name: '更新' });
    expect((confirmBtn.parentElement as HTMLElement).className).toContain('shrink-0');
  });

  it('确认框遮罩保留窗口拖动,弹窗以 drag 遮罩的后代挖洞,且居中不走 transform', () => {
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="安装插件"
        content={longContent}
        confirmText="安装插件"
      />,
    );

    const dialog = screen.getByRole('alertdialog');
    const dragRegion = dialog.parentElement as HTMLElement;
    expect(dragRegion).not.toBeNull();
    expect(
      (dragRegion.style as CSSStyleDeclaration & { WebkitAppRegion: string }).WebkitAppRegion,
    ).toBe('drag');
    expect(
      (dialog.style as CSSStyleDeclaration & { WebkitAppRegion: string }).WebkitAppRegion,
    ).toBe('no-drag');
    expect(dragRegion.getAttribute('data-state')).toBe('open');
    expect(dialog.className).not.toMatch(/-translate-/);
    expect(dialog.className).toContain('inset-0');
    expect(dialog.className).toContain('m-auto');
    expect(dialog.className).toContain('h-fit');
    expect(dialog.className).toContain('modal-panel');
    expect(dialog.className).not.toMatch(/animate-confirm-content/);
  });

  it('关闭后全屏 drag 遮罩随 Presence 卸载,不留常驻拖拽区', () => {
    const props = {
      onOpenChange: () => {},
      title: '安装插件',
      content: longContent,
      confirmText: '安装插件',
    };
    const { rerender } = render(<ConfirmDialog open {...props} />);
    const dragRegion = screen.getByRole('alertdialog').parentElement as HTMLElement;

    rerender(<ConfirmDialog open={false} {...props} />);

    expect(document.body.contains(dragRegion)).toBe(false);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('打开时闪一下滚动条,内容里的点击(如展开折叠区)后再闪一次', async () => {
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="更新确认"
        content={longContent}
        confirmText="更新"
      />,
    );
    await vi.waitFor(() => expect(flashScrollbar).toHaveBeenCalled());
    const scroller = screen
      .getByRole('alertdialog')
      .querySelector('.overflow-y-auto') as HTMLElement;
    expect(flashScrollbar.mock.calls[0][0]).toBe(scroller);

    flashScrollbar.mockClear();
    fireEvent.click(screen.getByText('权限条目 0'));
    await vi.waitFor(() => expect(flashScrollbar).toHaveBeenCalledWith(scroller));
  });

  it('没有正文也没有富内容时不渲染滚动区(短弹窗排版不变)', () => {
    render(<ConfirmDialog open onOpenChange={() => {}} title="确定退出？" confirmText="退出" />);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.querySelectorAll('.overflow-y-auto').length).toBe(0);
    expect(dialog.className).toContain('select-none');
    expect(dialog.className).not.toContain('select-text');
    expect(flashScrollbar).not.toHaveBeenCalled();
  });

  it('手输确认逐字匹配且正文可选择，前后空格不能绕过 id 核对', () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="企业身份自测"
        description="确认域名"
        content={<div>api.acme.test</div>}
        contentSelectable
        confirmText="安装"
        requireTypedConfirmation={{ expected: 'acme-tool', label: '输入插件 id' }}
        onConfirm={onConfirm}
      />,
    );
    const input = screen.getByLabelText('输入插件 id');
    const confirmButton = screen.getByRole('button', { name: '安装' });
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.className).toContain('select-text');
    expect(dialog.className).not.toContain('select-none');
    expect(dialog.querySelector('.overflow-y-auto')?.className).toContain('select-text');

    fireEvent.change(input, { target: { value: ' acme-tool ' } });
    expect((confirmButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'acme-tool' } });
    expect((confirmButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(confirmButton);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('手输匹配后按 Enter 仍服从调用方的额外禁用条件', () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="企业身份自测"
        confirmText="安装"
        confirmDisabled
        requireTypedConfirmation={{ expected: 'acme-tool', label: '输入插件 id' }}
        onConfirm={onConfirm}
      />,
    );

    const input = screen.getByLabelText('输入插件 id');
    fireEvent.change(input, { target: { value: 'acme-tool' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect((screen.getByRole('button', { name: '安装' }) as HTMLButtonElement).disabled).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
