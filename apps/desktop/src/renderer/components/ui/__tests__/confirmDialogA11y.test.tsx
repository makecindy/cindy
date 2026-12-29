// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from '../confirm-dialog';
import { ConfirmDialogProvider } from '../confirm-dialog-provider';
import {
  useConfirmTaskArchive,
  type TaskArchiveConfirmation,
} from '@/features/cc-agent/hooks/useConfirmTaskArchive';
import type { ActiveBoundSchedule } from '@/features/scheduler/lib/archiveScheduleWarning';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/scrollbarAutoHide', () => ({
  flashScrollbar: () => {},
}));

afterEach(cleanup);

const permissionList = (
  <div>
    <p>文件与文件夹:读取和修改工作区外的文件</p>
    <p>终端命令:直接执行终端命令与脚本</p>
  </div>
);

describe('ConfirmDialog describeContent', () => {
  it('开启时 aria-describedby 指向含 description 与富内容的滚动区', () => {
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="开启 Full access？"
        description="Full access 会关闭工作区沙箱:"
        content={permissionList}
        describeContent
        confirmText="开启 Full access"
      />,
    );
    const dialog = screen.getByRole('alertdialog');
    const describedBy = dialog.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const target = document.getElementById(describedBy as string) as HTMLElement;
    expect(target.className).toContain('overflow-y-auto');
    expect(target.textContent).toContain('Full access 会关闭工作区沙箱:');
    expect(target.textContent).toContain('终端命令:直接执行终端命令与脚本');
  });

  it('缺省关闭时保持 Radix 原生行为:描述仅覆盖 description,不含富内容', () => {
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="更新确认"
        description="从 1.0.0 更新到 2.0.0"
        content={permissionList}
        confirmText="更新"
      />,
    );
    const dialog = screen.getByRole('alertdialog');
    const describedBy = dialog.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const target = document.getElementById(describedBy as string) as HTMLElement;
    expect(target.textContent).toBe('从 1.0.0 更新到 2.0.0');
  });

  it('无 description 且未开启 describeContent 时不带 aria-describedby(既有行为)', () => {
    render(<ConfirmDialog open onOpenChange={() => {}} title="确定退出？" confirmText="退出" />);
    expect(screen.getByRole('alertdialog').getAttribute('aria-describedby')).toBeNull();
  });
});

describe('ConfirmDialog confirmIcon', () => {
  it('图标 aria-hidden,按钮可访问名称仍等于 confirmText', () => {
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="开启 Full access？"
        description="说明"
        confirmIcon={<svg data-testid="warn-icon" />}
        confirmText="开启 Full access"
      />,
    );
    const confirmBtn = screen.getByRole('button', { name: '开启 Full access' });
    const iconWrapper = confirmBtn.querySelector('[aria-hidden="true"]') as HTMLElement;
    expect(iconWrapper).not.toBeNull();
    expect(iconWrapper.querySelector('[data-testid="warn-icon"]')).not.toBeNull();
  });
});

describe('ConfirmDialog action layout', () => {
  it('places Cancel first and keeps it focused on open', () => {
    render(<ConfirmDialog open onOpenChange={() => {}}
      title="Confirm" description="Description" confirmText="Confirm action" cancelText="Keep" />);
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(
      ['Keep', 'Confirm action'],
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep' }));
  });
  it('uses the same two actions and announces the loss when discard is checked', () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog open onOpenChange={() => {}} title="归档任务"
        description="归档前会保存更改。" confirmText="归档" cancelText="取消"
        dontShowAgainLabel="丢弃未提交的更改"
        checkedOverrides={{
          description: '未提交的更改和新文件将无法恢复。',
          confirmText: '丢弃并归档',
          confirmVariant: 'destructive',
        }}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole('alertdialog', { description: '归档前会保存更改。' });
    const checkbox = within(dialog).getByRole('checkbox', { name: '丢弃未提交的更改' });
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    expect(within(dialog).getAllByRole('button').map((button) => button.textContent)).toEqual(
      ['取消', '归档'],
    );
    fireEvent.click(checkbox);
    expect(screen.getByRole('alertdialog', { description: '未提交的更改和新文件将无法恢复。' })).toBe(dialog);
    const actions = within(dialog).getAllByRole('button');
    expect(actions.map((button) => button.textContent)).toEqual(['取消', '丢弃并归档']);
    fireEvent.click(actions[1]);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({ dontShowAgain: true });
  });

  it('orders three actions Cancel, tertiary, primary in a widened dialog', () => {
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="ChatGPT 登录已失效"
        description="请先恢复登录"
        confirmText="打开 ChatGPT App"
        tertiaryText="重新登录 ChatGPT"
        cancelText="稍后处理"
        maxWidth={520}
      />,
    );

    expect(screen.getByRole('alertdialog').style.maxWidth).toBe('520px');
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(
      ['稍后处理', '重新登录 ChatGPT', '打开 ChatGPT App'],
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '稍后处理' }));
  });
});

describe('archive target identity', () => {
  it('keeps the target name in both states without the recovery promise on discard', () => {
    function ArchiveButton() {
      const confirm = useConfirmTaskArchive();
      return <button onClick={() => { void confirm('dirty-discardable', [], {
        title: 'Background task',
        description: 'Background task can be restored from the archived view.',
      }); }}>Open archive</button>;
    }
    render(<ConfirmDialogProvider><ArchiveButton /></ConfirmDialogProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Open archive' }));
    const title = 'ccAgent.sidebar.confirmArchive.title · Background task';
    const dialog = screen.getByRole('alertdialog', { name: title });
    expect(within(dialog).getByText('Background task').className).toContain('text-[var(--confirm-desc)]');
    const checkbox = within(dialog).getByRole('checkbox');
    fireEvent.click(checkbox);
    expect(screen.getByRole('alertdialog', { name: title })).toBe(dialog);
    expect(within(dialog).getByText('Background task')).toBeTruthy();
    expect(dialog.textContent).not.toContain('can be restored');
    expect(screen.getByRole('button', { name: 'ccAgent.sidebar.confirmArchive.discardAndArchive' })).toBeTruthy();
  });

  it('offers opt-in deletion for linked automations and combines cleanly with dirty-worktree discard', async () => {
    const bound: ActiveBoundSchedule[] = [
      { id: 'sched-1', name: 'PR #13076', deviceId: null, deletable: true },
    ];
    const task = { title: 'Review release notes' };
    let lastResult: TaskArchiveConfirmation | undefined;
    function ArchiveActions() {
      const confirm = useConfirmTaskArchive();
      return (
        <>
          <button onClick={() => { void confirm('clean', bound, task).then((r) => { lastResult = r; }); }}>
            Archive clean with schedule
          </button>
          <button onClick={() => { void confirm('dirty-discardable', bound, task).then((r) => { lastResult = r; }); }}>
            Archive dirty with schedule
          </button>
          <button
            onClick={() => {
              void confirm('clean', [{ id: 'proj-1', name: 'Repo Nightly', deviceId: null, deletable: false }], task)
                .then((r) => { lastResult = r; });
            }}
          >
            Archive with project schedule
          </button>
        </>
      );
    }

    render(<ConfirmDialogProvider><ArchiveActions /></ConfirmDialogProvider>);

    fireEvent.click(screen.getByRole('button', { name: 'Archive clean with schedule' }));
    let dialog = screen.getByRole('alertdialog', { name: /ccAgent\.sidebar\.confirmArchive\.title .*Review release notes/ });
    expect(within(dialog).getByText('Review release notes')).toBeTruthy();
    const deleteBox = within(dialog).getByRole('checkbox', { name: 'ccAgent.sidebar.confirmArchive.deleteSchedules' });
    expect((deleteBox as HTMLInputElement).checked).toBe(false);
    expect(dialog.textContent).toContain('ccAgent.sidebar.confirmArchive.scheduleWarning');
    expect(within(dialog).getByRole('button', { name: 'ccAgent.workdirBrowse.archiveSession.confirm' })).toBeTruthy();

    fireEvent.click(deleteBox);
    expect(dialog.textContent).toContain('ccAgent.sidebar.confirmArchive.deleteScheduleWarning');
    expect(dialog.textContent).not.toContain('ccAgent.sidebar.confirmArchive.scheduleWarning');
    fireEvent.click(within(dialog).getByRole('button', { name: 'ccAgent.sidebar.confirmArchive.deleteSchedulesAndArchive' }));
    await vi.waitFor(() => expect(lastResult).toEqual({
      discardWorktreeChanges: false,
      deleteSchedules: bound,
    }));

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Archive dirty with schedule' }));
    dialog = await screen.findByRole('alertdialog');
    const discardBox = within(dialog).getByRole('checkbox', { name: 'ccAgent.sidebar.confirmArchive.discardChanges' });
    const deleteBoxBoth = within(dialog).getByRole('checkbox', { name: 'ccAgent.sidebar.confirmArchive.deleteSchedules' });
    fireEvent.click(discardBox);
    expect(within(dialog).getByRole('button', { name: 'ccAgent.sidebar.confirmArchive.discardAndArchive' })).toBeTruthy();
    fireEvent.click(deleteBoxBoth);
    expect(within(dialog).getByRole('button', { name: 'ccAgent.sidebar.confirmArchive.discardDeleteAndArchive' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'ccAgent.sidebar.confirmArchive.discardDeleteAndArchive' }));
    await vi.waitFor(() => expect(lastResult).toEqual({
      discardWorktreeChanges: true,
      deleteSchedules: bound,
    }));

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Archive with project schedule' }));
    dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(dialog.textContent).toContain('ccAgent.sidebar.confirmArchive.scheduleWarning');
  });

  it('shows merge-conflict warning and discard opt-in for unmerged-discardable worktrees', async () => {
    let lastResult: TaskArchiveConfirmation | undefined;
    function UnmergedArchiveButton() {
      const confirm = useConfirmTaskArchive();
      return (
        <button onClick={() => { void confirm('unmerged-discardable', [], { title: 'Resolve conflicts' }).then((r) => { lastResult = r; }); }}>
          Archive conflicted
        </button>
      );
    }
    render(<ConfirmDialogProvider><UnmergedArchiveButton /></ConfirmDialogProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Archive conflicted' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain('ccAgent.sidebar.confirmArchive.unmergedWorktreeWarning');
    const discardBox = within(dialog).getByRole('checkbox', { name: 'ccAgent.sidebar.confirmArchive.discardChanges' });
    fireEvent.click(discardBox);
    fireEvent.click(within(dialog).getByRole('button', { name: 'ccAgent.sidebar.confirmArchive.discardAndArchive' }));
    await vi.waitFor(() => expect(lastResult).toBe('discard'));
  });

  it('omits the worktree notice for a timed-out check, warns honestly for unknown, and warns about active Git ops', async () => {
    let lastResult: TaskArchiveConfirmation | undefined;
    const task = { title: '  Background task  ' };
    function StateArchiveButtons() {
      const confirm = useConfirmTaskArchive();
      return (
        <>
          <button onClick={() => { void confirm('timed-out', [], { session: undefined }).then((r) => { lastResult = r; }); }}>Archive timed-out</button>
          <button onClick={() => { void confirm('unknown', [], task).then((r) => { lastResult = r; }); }}>Archive unknown</button>
          <button onClick={() => { void confirm('git-operation-discardable', [], task).then((r) => { lastResult = r; }); }}>Archive git-op</button>
        </>
      );
    }
    render(<ConfirmDialogProvider><StateArchiveButtons /></ConfirmDialogProvider>);

    fireEvent.click(screen.getByRole('button', { name: 'Archive timed-out' }));
    let dialog = screen.getByRole('alertdialog', { name: /ccAgent\.sidebar\.confirmArchive\.title .*ccAgent\.common\.unnamedSession/ });
    expect(within(dialog).getByText('ccAgent.common.unnamedSession')).toBeTruthy();
    expect(dialog.textContent).toContain('ccAgent.sidebar.confirmArchive.description');
    expect(dialog.textContent).not.toMatch(/WorktreeWarning/);
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'ccAgent.sidebar.confirmArchive.cancel' }));
    await vi.waitFor(() => expect(lastResult).toBe(false));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Archive unknown' }));
    dialog = await screen.findByRole('alertdialog', { name: /ccAgent\.sidebar\.confirmArchive\.title .*Background task/ });
    expect(within(dialog).getByText('Background task')).toBeTruthy();
    expect(dialog.textContent).toContain('ccAgent.sidebar.confirmArchive.unknownWorktreeWarning');
    expect(dialog.textContent).not.toContain('ccAgent.sidebar.confirmArchive.dirtyWorktreeWarning');
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'ccAgent.workdirBrowse.archiveSession.confirm' }));
    await vi.waitFor(() => expect(lastResult).toBe(true));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Archive git-op' }));
    dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('ccAgent.sidebar.confirmArchive.gitOperationWorktreeWarning');
    expect(dialog.textContent).not.toContain('ccAgent.sidebar.confirmArchive.dirtyWorktreeWarning');
    expect(within(dialog).getByRole('checkbox', { name: 'ccAgent.sidebar.confirmArchive.discardChanges' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'ccAgent.workdirBrowse.archiveSession.confirm' }));
    await vi.waitFor(() => expect(lastResult).toBe(true));
  });
});

describe('ConfirmDialog IME composition guards', () => {
  it('ignores Enter during IME composition and key repeat in typed confirmation, then confirms on plain Enter', () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="删除项目"
        confirmText="确认删除"
        confirmVariant="destructive"
        requireTypedConfirmation={{ expected: '测试项目', label: '输入测试项目以确认' }}
        onConfirm={onConfirm}
      />,
    );

    const input = screen.getByRole('textbox', { name: '输入测试项目以确认' });
    fireEvent.change(input, { target: { value: '测试项目' } });

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog open on Escape during IME composition and closes on plain Escape afterward', () => {
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="删除项目"
        confirmText="确认删除"
        requireTypedConfirmation={{ expected: '测试项目', label: '输入测试项目以确认' }}
      />,
    );

    const input = screen.getByRole('textbox', { name: '输入测试项目以确认' });
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('allows Escape to close after the typed confirmation input blurs mid-composition', () => {
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="删除项目"
        confirmText="确认删除"
        requireTypedConfirmation={{ expected: '测试项目', label: '输入测试项目以确认' }}
      />,
    );

    const input = screen.getByRole('textbox', { name: '输入测试项目以确认' });
    fireEvent.compositionStart(input);
    fireEvent.blur(input);
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('keeps the dialog open on composing Escape inside custom content inputs', () => {
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="补充说明"
        content={<input aria-label="备注" />}
      />,
    );

    const input = screen.getByRole('textbox', { name: '备注' });
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
