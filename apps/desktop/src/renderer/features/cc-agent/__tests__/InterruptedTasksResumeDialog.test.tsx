// @vitest-environment jsdom
/**
 * 启动「继续上次中断的任务」弹窗:只对仍勾选、且提交时仍处于中断态的任务发续跑指令。
 *
 * 依据:产品决策(2026-10-19)默认全选、可去掉不想继续的;没勾选的任务不得被续跑,
 * 它们的中断横幅留给用户之后单独处理。续跑复用横幅的 CONTINUE_AFTER_APP_EXIT_PROMPT。
 * 弹窗打开期间任务可能已被其它窗口继续(PR #6390 review),提交前必须重新取中断集合,
 * 否则会对已恢复的任务重复续跑一轮。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '../../../../shared/interruptedTurn';
import { InterruptedTasksResumeDialog } from '../InterruptedTasksResumeDialog';

const sendUiTrigger = vi.hoisted(() => vi.fn<(id: string, prompt: string) => Promise<void>>(async () => {}));
const toastError = vi.hoisted(() => vi.fn());
// 弹窗按数据所有者缓存加载结果并记「已处理」,每个用例用独立所有者。
const auth = vi.hoisted(() => ({ dataOwnerId: 'owner-1' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: () => {} }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { sendUiTrigger } }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));

afterEach(cleanup);

describe('InterruptedTasksResumeDialog', () => {
  it('continues only checked tasks that are still interrupted at submit time', async () => {
    const now = Date.now();
    const session = (id: string, title: string) => ({
      id,
      title,
      source: 'desktop',
      agentKind: 'cc',
      workingDir: `/code/${id}`,
      workspaceKind: 'project',
      createdAt: new Date(now).toISOString(),
    });
    const listCandidates = vi
      .fn()
      .mockResolvedValueOnce([
        { sessionId: 's-a', interruptedAt: now - 120_000, activity: '运行测试' },
        { sessionId: 's-b', interruptedAt: now - 60_000, activity: null },
        { sessionId: 's-c', interruptedAt: now - 30_000, activity: null },
      ])
      // 提交时 s-c 已在别处被继续,不再中断。
      .mockResolvedValueOnce([
        { sessionId: 's-a', interruptedAt: now - 120_000, activity: '运行测试' },
        { sessionId: 's-b', interruptedAt: now - 60_000, activity: null },
      ]);
    Object.assign(window, {
      electronAPI: {
        localDb: {
          sessions: {
            interruptedResumeCandidates: listCandidates,
            getMany: async () => [
              session('s-a', '任务 A'),
              session('s-b', '任务 B'),
              session('s-c', '任务 C'),
            ],
          },
        },
      },
    });

    render(<InterruptedTasksResumeDialog />);

    await screen.findByRole('alertdialog');
    expect(screen.getByText('任务 A')).toBeTruthy();
    expect(screen.getByText(/s-a · 运行测试/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: '任务 B' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'chat.interruptedResumeDialog.continueSelected' }),
    );

    await waitFor(() => expect(sendUiTrigger).toHaveBeenCalledTimes(1));
    expect(sendUiTrigger).toHaveBeenCalledWith('s-a', CONTINUE_AFTER_APP_EXIT_PROMPT);
  });
  it('labels companion tasks with the companion name and still opens when the roster read fails', async () => {
    const now = Date.now();
    const botSession = {
      id: 'bot-s',
      title: '伙伴主任务',
      source: 'bot',
      agentKind: 'cc',
      workingDir: '/code/workdir-name',
      workspaceKind: 'project',
      createdAt: new Date(now).toISOString(),
    };
    const candidates = [{ sessionId: 'bot-s', interruptedAt: now - 60_000, activity: null }];
    const mount = (bots: () => Promise<unknown>) =>
      Object.assign(window, {
        electronAPI: {
          localDb: {
            bots: { list: bots },
            sessions: {
              interruptedResumeCandidates: async () => candidates,
              getMany: async () => [botSession],
            },
          },
        },
      });

    auth.dataOwnerId = 'owner-bot-name';
    mount(async () => [{ name: '小助理', sessions: [{ id: 'bot-s' }] }]);
    render(<InterruptedTasksResumeDialog />);
    await screen.findByRole('alertdialog');
    expect(screen.getByText(/小助理/)).toBeTruthy();
    expect(screen.queryByText(/workdir-name/)).toBeNull();
    cleanup();

    auth.dataOwnerId = 'owner-bot-name-fails';
    mount(async () => {
      throw new Error('roster unavailable');
    });
    render(<InterruptedTasksResumeDialog />);
    await screen.findByRole('alertdialog');
    expect(screen.getByText('伙伴主任务')).toBeTruthy();
    expect(screen.getByText(/workdir-name/)).toBeTruthy();
  });

  it('auto-continues still-interrupted tasks without opening the dialog when all succeed', async () => {
    sendUiTrigger.mockReset().mockResolvedValue(undefined);
    toastError.mockReset();
    auth.dataOwnerId = 'owner-auto-ok';
    const now = Date.now();
    const session = (id: string, title: string) => ({
      id,
      title,
      source: 'desktop',
      agentKind: 'cc',
      workingDir: `/code/${id}`,
      workspaceKind: 'project',
      createdAt: new Date(now).toISOString(),
    });
    const listCandidates = vi
      .fn()
      .mockResolvedValueOnce([
        { sessionId: 'auto-a', interruptedAt: now - 60_000, activity: null },
        { sessionId: 'auto-b', interruptedAt: now - 30_000, activity: null },
      ])
      .mockResolvedValueOnce([
        { sessionId: 'auto-a', interruptedAt: now - 60_000, activity: null },
      ]);
    Object.assign(window, {
      electronAPI: {
        localDb: {
          sessions: {
            interruptedResumeCandidates: listCandidates,
            getMany: async () => [session('auto-a', '自动任务 A'), session('auto-b', '自动任务 B')],
          },
        },
      },
    });
    const onPendingChange = vi.fn();
    render(<InterruptedTasksResumeDialog autoContinue onPendingChange={onPendingChange} />);

    await waitFor(() => expect(sendUiTrigger).toHaveBeenCalledTimes(1));
    expect(sendUiTrigger).toHaveBeenCalledWith('auto-a', CONTINUE_AFTER_APP_EXIT_PROMPT);
    await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(false));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('shows an error toast and keeps manual recovery for tasks that fail automatic resume', async () => {
    sendUiTrigger.mockReset().mockImplementation(async (id: string) => {
      if (id === 'fail-b') throw new Error('trigger failed');
    });
    toastError.mockReset();
    auth.dataOwnerId = 'owner-auto-partial-fail';
    const now = Date.now();
    const session = (id: string, title: string) => ({
      id,
      title,
      source: 'desktop',
      agentKind: 'cc',
      workingDir: `/code/${id}`,
      workspaceKind: 'project',
      createdAt: new Date(now).toISOString(),
    });
    const rows = [
      { sessionId: 'ok-a', interruptedAt: now - 60_000, activity: null },
      { sessionId: 'fail-b', interruptedAt: now - 30_000, activity: null },
    ];
    Object.assign(window, {
      electronAPI: {
        localDb: {
          sessions: {
            interruptedResumeCandidates: vi.fn().mockResolvedValue(rows),
            getMany: async () => [session('ok-a', '成功任务'), session('fail-b', '失败任务')],
          },
        },
      },
    });
    const onPendingChange = vi.fn();
    render(<InterruptedTasksResumeDialog autoContinue onPendingChange={onPendingChange} />);

    await screen.findByRole('alertdialog');
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('成功任务')).toBeNull();
    expect(screen.getByText('失败任务')).toBeTruthy();
    expect(onPendingChange).not.toHaveBeenCalledWith(false);
  });

  it('falls back to manual recovery when re-checking interrupted tasks fails during auto-continue', async () => {
    sendUiTrigger.mockReset();
    toastError.mockReset();
    auth.dataOwnerId = 'owner-auto-recheck-fail';
    const now = Date.now();
    const listCandidates = vi
      .fn()
      .mockResolvedValueOnce([{ sessionId: 'recheck-a', interruptedAt: now - 60_000, activity: null }])
      .mockRejectedValueOnce(new Error('db busy'));
    Object.assign(window, {
      electronAPI: {
        localDb: {
          sessions: {
            interruptedResumeCandidates: listCandidates,
            getMany: async () => [{
              id: 'recheck-a',
              title: '复查失败任务',
              source: 'desktop',
              agentKind: 'cc',
              workingDir: '/code/recheck-a',
              workspaceKind: 'project',
              createdAt: new Date(now).toISOString(),
            }],
          },
        },
      },
    });
    render(<InterruptedTasksResumeDialog autoContinue />);

    await screen.findByRole('alertdialog');
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(screen.getByText('复查失败任务')).toBeTruthy();
    expect(sendUiTrigger).not.toHaveBeenCalled();
  });
});
