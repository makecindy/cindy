// @vitest-environment jsdom
import * as Dialog from '@radix-ui/react-dialog';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from '../confirm-dialog';
import { ConfirmDialogProvider, useConfirmDialog } from '../confirm-dialog-provider';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/scrollbarAutoHide', () => ({
  flashScrollbar: () => {},
}));

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

function passExitTimer(): void {
  act(() => {
    vi.advanceTimersByTime(300);
  });
}

type Confirm = ReturnType<typeof useConfirmDialog>['confirm'];

function renderProvider(children?: React.ReactNode): { confirm: Confirm } {
  const api = {} as { confirm: Confirm };
  function Capture() {
    api.confirm = useConfirmDialog().confirm;
    return null;
  }
  render(
    <ConfirmDialogProvider>
      <Capture />
      {children}
    </ConfirmDialogProvider>,
  );
  return api;
}

const dialogByTitle = (title: string) =>
  screen.queryAllByRole('alertdialog').find((node) => within(node).queryByText(title)) ?? null;

const EXPIRED = { title: '登录已过期', confirmText: '重新登录', showCancel: false, blocking: true } as const;

const STANDALONE = '关闭窗口时要怎么做？';

const mountedDialogByTitle = (title: string) =>
  screen.queryAllByRole('alertdialog', { hidden: true }).find((node) => within(node).queryByText(title)) ?? null;

function renderStandalone(): { confirm: Confirm; setOpen: (open: boolean) => void; onOpenChange: ReturnType<typeof vi.fn> } {
  const ctl = { onOpenChange: vi.fn() } as { setOpen: (open: boolean) => void; onOpenChange: ReturnType<typeof vi.fn> };
  function Standalone() {
    const [open, setOpen] = useState(false);
    ctl.setOpen = setOpen;
    return (
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => {
          ctl.onOpenChange(next);
          setOpen(next);
        }}
        title={STANDALONE}
        confirmText="最小化到托盘"
        cancelText="退出"
      />
    );
  }
  const { confirm } = renderProvider(<Standalone />);
  return { confirm, ...ctl };
}

it('嵌套确认高于设置面板，取消后下一项恢复普通层级', async () => {
  const { confirm } = renderProvider();
  let nested!: Promise<boolean>;
  let regular!: Promise<boolean>;
  act(() => {
    nested = confirm({ title: '移除连接？', cancelText: '取消', layer: 'modal-nested' });
    regular = confirm({ title: '继续操作？', confirmText: '继续' });
  });
  const first = await screen.findByRole('alertdialog', { name: '移除连接？' });
  expect(Number(first.style.zIndex)).toBe(Z_INDEX_LAYERS['modal-nested']);
  expect(Number(first.style.zIndex)).toBeGreaterThan(Z_INDEX_LAYERS['modal-raised']);
  fireEvent.click(within(first).getByRole('button', { name: '取消' }));
  await expect(nested).resolves.toBe(false);
  const second = await screen.findByRole('alertdialog', { name: '继续操作？' });
  expect(Number(second.style.zIndex)).toBe(Z_INDEX_LAYERS.modal);
  fireEvent.click(within(second).getByRole('button', { name: '继续' }));
  await expect(regular).resolves.toBe(true);
});

describe('confirm({ blocking: true })', () => {
  it('普通确认在队头时立即显示，画在 modal-blocking 层；关闭后普通确认仍在且焦点回到它', async () => {
    const { confirm } = renderProvider();
    let regular!: Promise<boolean>;
    act(() => {
      regular = confirm({ title: '删除这个文件？', confirmText: '删除' });
    });
    const regularDialog = await screen.findByRole('alertdialog');
    await waitFor(() => expect(regularDialog.contains(document.activeElement)).toBe(true));

    let expired!: Promise<boolean>;
    act(() => {
      expired = confirm(EXPIRED);
    });
    const blockingDialog = dialogByTitle(EXPIRED.title);
    expect(blockingDialog).not.toBeNull();
    expect(Number(blockingDialog!.style.zIndex)).toBe(Z_INDEX_LAYERS['modal-blocking']);
    expect(Number(blockingDialog!.style.zIndex)).toBeGreaterThan(Z_INDEX_LAYERS['modal-popover-nested']);
    expect(Number(blockingDialog!.style.zIndex)).toBeLessThan(Z_INDEX_LAYERS.toast);
    await waitFor(() => expect(blockingDialog!.contains(document.activeElement)).toBe(true));

    fireEvent.click(within(blockingDialog!).getByRole('button', { name: '重新登录' }));
    await expect(expired).resolves.toBe(true);
    await waitFor(() => expect(dialogByTitle(EXPIRED.title)).toBeNull());

    const stillRegular = dialogByTitle('删除这个文件？');
    expect(stillRegular).not.toBeNull();
    await waitFor(() => expect(stillRegular!.contains(document.activeElement)).toBe(true));
    fireEvent.click(within(stillRegular!).getByRole('button', { name: '删除' }));
    await expect(regular).resolves.toBe(true);
  });

  it('两个阻断提示依次显示，不会同时出现', async () => {
    const { confirm } = renderProvider();
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = confirm({ ...EXPIRED, title: '第一条' });
      second = confirm({ ...EXPIRED, title: '第二条' });
    });
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    expect(dialogByTitle('第一条')).not.toBeNull();

    fireEvent.click(within(dialogByTitle('第一条')!).getByRole('button', { name: '重新登录' }));
    await expect(first).resolves.toBe(true);
    await waitFor(() => expect(dialogByTitle('第二条')).not.toBeNull());
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);

    fireEvent.click(within(dialogByTitle('第二条')!).getByRole('button', { name: '重新登录' }));
    await expect(second).resolves.toBe(true);
  });

  it('先阻断、后普通：普通确认暂缓，焦点与 Esc 留在阻断提示；阻断关闭后普通确认出现并拿到焦点', async () => {
    const { confirm } = renderProvider();
    let expired!: Promise<boolean>;
    act(() => {
      expired = confirm(EXPIRED);
    });
    const blockingDialog = dialogByTitle(EXPIRED.title)!;
    await waitFor(() => expect(blockingDialog.contains(document.activeElement)).toBe(true));

    let regular!: Promise<boolean>;
    act(() => {
      regular = confirm({ title: '允许插件读取这个文件夹？', confirmText: '允许', cancelText: '拒绝' });
    });
    expect(dialogByTitle('允许插件读取这个文件夹？')).toBeNull();
    expect(blockingDialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await expect(expired).resolves.toBe(false);
    await waitFor(() => expect(dialogByTitle(EXPIRED.title)).toBeNull());

    await waitFor(() => expect(dialogByTitle('允许插件读取这个文件夹？')).not.toBeNull());
    const regularDialog = dialogByTitle('允许插件读取这个文件夹？')!;
    await waitFor(() => expect(regularDialog.contains(document.activeElement)).toBe(true));
    fireEvent.click(within(regularDialog).getByRole('button', { name: '允许' }));
    await expect(regular).resolves.toBe(true);
  });

  it('普通显示中 → 阻断 → 普通当前项被 abort：下一个普通确认不插进来，焦点留在阻断提示', async () => {
    const { confirm } = renderProvider();
    const controller = new AbortController();
    let first!: Promise<boolean>;
    act(() => {
      first = confirm({ title: '第一个普通确认', confirmText: '好' }, controller.signal);
    });
    await waitFor(() => expect(dialogByTitle('第一个普通确认')).not.toBeNull());

    let expired!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      expired = confirm(EXPIRED);
      second = confirm({ title: '第二个普通确认', confirmText: '好' });
    });
    const blockingDialog = dialogByTitle(EXPIRED.title)!;
    await waitFor(() => expect(blockingDialog.contains(document.activeElement)).toBe(true));

    vi.useFakeTimers();
    act(() => controller.abort());
    await expect(first).resolves.toBe(false);
    passExitTimer();
    expect(dialogByTitle('第一个普通确认')).toBeNull();
    expect(dialogByTitle('第二个普通确认')).toBeNull();
    expect(blockingDialog.contains(document.activeElement)).toBe(true);
    vi.useRealTimers();

    fireEvent.click(within(blockingDialog).getByRole('button', { name: '重新登录' }));
    await expect(expired).resolves.toBe(true);
    await waitFor(() => expect(dialogByTitle('第二个普通确认')).not.toBeNull());
    fireEvent.click(within(dialogByTitle('第二个普通确认')!).getByRole('button', { name: '好' }));
    await expect(second).resolves.toBe(true);
  });

  it('暂缓中的普通确认被 abort 时直接移出队列并按取消结算', async () => {
    const { confirm } = renderProvider();
    let expired!: Promise<boolean>;
    act(() => {
      expired = confirm(EXPIRED);
    });
    const controller = new AbortController();
    let queued!: Promise<boolean>;
    act(() => {
      queued = confirm({ title: '排队中的普通确认' }, controller.signal);
    });
    act(() => controller.abort());
    await expect(queued).resolves.toBe(false);

    vi.useFakeTimers();
    fireEvent.click(within(dialogByTitle(EXPIRED.title)!).getByRole('button', { name: '重新登录' }));
    await expect(expired).resolves.toBe(true);
    passExitTimer();
    expect(screen.queryAllByRole('alertdialog')).toHaveLength(0);
  });

  it('阻断显示中再打开独立 ConfirmDialog：暂缓不挂载，焦点与 Esc 留在阻断提示；阻断关闭后它出现并拿到焦点', async () => {
    const { confirm, setOpen, onOpenChange } = renderStandalone();
    let expired!: Promise<boolean>;
    act(() => {
      expired = confirm(EXPIRED);
    });
    const blockingDialog = dialogByTitle(EXPIRED.title)!;
    await waitFor(() => expect(blockingDialog.contains(document.activeElement)).toBe(true));

    act(() => setOpen(true));
    expect(mountedDialogByTitle(STANDALONE)).toBeNull();
    expect(blockingDialog.contains(document.activeElement)).toBe(true);

    vi.useFakeTimers();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await expect(expired).resolves.toBe(false);
    expect(mountedDialogByTitle(STANDALONE)).toBeNull();
    passExitTimer();
    vi.useRealTimers();
    expect(onOpenChange).not.toHaveBeenCalled();

    await waitFor(() => expect(mountedDialogByTitle(STANDALONE)).not.toBeNull());
    const standalone = mountedDialogByTitle(STANDALONE)!;
    await waitFor(() => expect(standalone.contains(document.activeElement)).toBe(true));
  });

  it('阻断提示打开前已在显示的独立 ConfirmDialog 原地保留，阻断关闭后焦点回到它', async () => {
    const { confirm, setOpen, onOpenChange } = renderStandalone();
    act(() => setOpen(true));
    await waitFor(() => expect(mountedDialogByTitle(STANDALONE)).not.toBeNull());
    const standalone = mountedDialogByTitle(STANDALONE)!;
    await waitFor(() => expect(standalone.contains(document.activeElement)).toBe(true));

    let expired!: Promise<boolean>;
    act(() => {
      expired = confirm(EXPIRED);
    });
    const blockingDialog = dialogByTitle(EXPIRED.title)!;
    await waitFor(() => expect(blockingDialog.contains(document.activeElement)).toBe(true));
    expect(mountedDialogByTitle(STANDALONE)).toBe(standalone);

    fireEvent.click(within(blockingDialog).getByRole('button', { name: '重新登录' }));
    await expect(expired).resolves.toBe(true);
    await waitFor(() => expect(standalone.contains(document.activeElement)).toBe(true));
    expect(mountedDialogByTitle(STANDALONE)).toBe(standalone);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('盖在打开的 Radix 面板上时按钮能点；Esc 只关阻断提示，不顺带关掉下面的面板', async () => {
    const onPanelOpenChange = vi.fn();
    const { confirm } = renderProvider(
      <Dialog.Root open onOpenChange={onPanelOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="z-modal-raised" />
          <Dialog.Content className="z-modal-raised" aria-describedby={undefined}>
            <Dialog.Title>模型高级设置</Dialog.Title>
            <button type="button">面板里的按钮</button>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>,
    );
    const panel = await screen.findByRole('dialog');

    let escaped!: Promise<boolean>;
    act(() => {
      escaped = confirm(EXPIRED);
    });
    let blockingDialog = dialogByTitle(EXPIRED.title)!;
    await waitFor(() => expect(blockingDialog.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await expect(escaped).resolves.toBe(false);
    await waitFor(() => expect(dialogByTitle(EXPIRED.title)).toBeNull());
    expect(onPanelOpenChange).not.toHaveBeenCalled();
    expect(panel.isConnected).toBe(true);
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));

    let clicked!: Promise<boolean>;
    act(() => {
      clicked = confirm(EXPIRED);
    });
    await waitFor(() => expect(dialogByTitle(EXPIRED.title)).not.toBeNull());
    blockingDialog = dialogByTitle(EXPIRED.title)!;
    await waitFor(() => expect(panel.style.pointerEvents).toBe('none'));
    expect(blockingDialog.style.pointerEvents).toBe('auto');
    fireEvent.pointerDown(within(blockingDialog).getByRole('button', { name: '重新登录' }));
    fireEvent.click(within(blockingDialog).getByRole('button', { name: '重新登录' }));
    await expect(clicked).resolves.toBe(true);
    expect(onPanelOpenChange).not.toHaveBeenCalled();
  });
});
