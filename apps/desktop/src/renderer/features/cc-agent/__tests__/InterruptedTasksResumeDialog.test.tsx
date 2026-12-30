// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '../../../../shared/interruptedTurn';
import { InterruptedTasksResumeDialog } from '../InterruptedTasksResumeDialog';

const sendUiTrigger = vi.hoisted(() => vi.fn<(id: string, prompt: string) => Promise<void>>(async () => {}));
const toastError = vi.hoisted(() => vi.fn());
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
  it.each(['some', 'none', 'read failed'] as const)('refreshes obscured recovery candidates on reveal (%s)', async outcome => {
    auth.dataOwnerId = `owner-obscured-${outcome}`;
    const rows = ['first', 'second'].map((sessionId, index) => ({
      sessionId, interruptedAt: Date.now() - index, activity: null,
    }));
    const refresh = Promise.withResolvers<typeof rows>();
    const listCandidates = vi.fn().mockResolvedValueOnce(rows).mockReturnValueOnce(refresh.promise);
    const onPendingChange = vi.fn();
    Object.assign(window, {
      electronAPI: {
        localDb: {
          sessions: {
            interruptedResumeCandidates: listCandidates,
            getMany: async (ids: string[]) => ids.map(id => ({
              id,
              title: id,
              source: 'desktop',
              agentKind: 'cc',
              workingDir: '/code/project',
              workspaceKind: 'project',
              createdAt: new Date().toISOString(),
            })),
          },
        },
      },
    });
    const { rerender } = render(<InterruptedTasksResumeDialog suspended onPendingChange={onPendingChange} />);
    await waitFor(() => expect(listCandidates).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alertdialog')).toBeNull();

    rerender(<InterruptedTasksResumeDialog onPendingChange={onPendingChange} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(listCandidates).toHaveBeenCalledTimes(2));

    if (outcome === 'read failed') refresh.reject(new Error('temporarily unavailable'));
    else refresh.resolve(outcome === 'some' ? rows.slice(1) : []);

    if (outcome === 'none') {
      await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(false));
      expect(screen.queryByRole('alertdialog')).toBeNull();
    } else {
      await screen.findByRole('alertdialog');
      expect(screen.queryByText('first') !== null).toBe(outcome === 'read failed');
      expect(screen.getByText('second')).toBeTruthy();
    }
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

  it.each([false, true])('only removes visible recovery candidates after reveal (autoContinue: %s)', async autoContinue => {
    auth.dataOwnerId = `owner-reveal-filter-${autoContinue}`;
    sendUiTrigger.mockReset().mockImplementation(async id => {
      if (autoContinue && id !== 'already-queued') throw new Error('trigger failed');
    });
    const original = ['already-queued', 'unchecked', 'selected'];
    const fresh = autoContinue ? original : [...original.slice(1), 'new-candidate'];
    const now = Date.now();
    const candidates = (ids: string[]) => ids.map((sessionId, index) => ({
      sessionId, interruptedAt: now - index, activity: null,
    }));
    const listCandidates = vi.fn().mockResolvedValueOnce(candidates(original));
    if (autoContinue) listCandidates.mockResolvedValueOnce(candidates(original));
    listCandidates.mockResolvedValue(candidates(fresh));
    Object.assign(window, {
      electronAPI: {
        localDb: {
          sessions: {
            interruptedResumeCandidates: listCandidates,
            getMany: async (ids: string[]) => ids.map(id => ({
              id,
              title: id,
              source: 'desktop',
              agentKind: 'cc',
              workingDir: '/code/project',
              workspaceKind: 'project',
              createdAt: new Date().toISOString(),
            })),
          },
        },
      },
    });
    const { rerender } = render(<InterruptedTasksResumeDialog autoContinue={autoContinue} />);
    await screen.findByRole('alertdialog');
    expect(screen.queryByRole('checkbox', { name: 'already-queued' }) !== null).toBe(!autoContinue);
    fireEvent.click(screen.getByRole('checkbox', { name: 'unchecked' }));
    rerender(<InterruptedTasksResumeDialog autoContinue={autoContinue} suspended />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    rerender(<InterruptedTasksResumeDialog autoContinue={autoContinue} />);
    await screen.findByRole('alertdialog');

    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'unchecked' }).checked).toBe(false);
    expect(screen.queryByRole('checkbox', { name: 'new-candidate' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'chat.interruptedResumeDialog.continueSelected' }));
    const dispatchedIds = autoContinue ? [...original, 'selected'] : ['selected'];
    await waitFor(() => expect(sendUiTrigger.mock.calls.map(([id]) => id)).toEqual(dispatchedIds));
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

  it.each([
    ['空格', ' '],
    ['回车', '{Enter}'],
  ])('弹出时不默认选中按钮，正在输入时按%s不会继续任务', async (name, key) => {
    auth.dataOwnerId = `owner-typing-${name}`;
    sendUiTrigger.mockClear();
    const candidates = Promise.withResolvers<{ sessionId: string; interruptedAt: number; activity: null }[]>();
    const rows = [{ sessionId: 'typing-a', interruptedAt: Date.now() - 60_000, activity: null }];
    Object.assign(window, {
      electronAPI: {
        localDb: {
          sessions: {
            interruptedResumeCandidates: vi.fn().mockReturnValueOnce(candidates.promise).mockResolvedValue(rows),
            getMany: async () => [{
              id: 'typing-a',
              title: '输入时弹出',
              source: 'desktop',
              agentKind: 'cc',
              workingDir: '/code/typing-a',
              workspaceKind: 'project',
              createdAt: new Date().toISOString(),
            }],
          },
        },
      },
    });
    const user = userEvent.setup();
    render(<><textarea aria-label="composer" /><InterruptedTasksResumeDialog /></>);
    await user.click(screen.getByRole('textbox', { name: 'composer' }));
    await user.keyboard('ni');
    candidates.resolve(rows);
    const dialog = await screen.findByRole('alertdialog', { name: 'chat.interruptedResumeDialog.title' });

    await user.keyboard(key + key);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(sendUiTrigger).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBe(dialog);
    expect(document.activeElement).toBe(dialog);

    const confirm = screen.getByRole('button', { name: 'chat.interruptedResumeDialog.continueSelected' });
    for (let step = 0; step < 10 && document.activeElement !== confirm; step += 1) await user.tab();
    expect(document.activeElement).toBe(confirm);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(sendUiTrigger).toHaveBeenCalledExactlyOnceWith('typing-a', CONTINUE_AFTER_APP_EXIT_PROMPT));
  });
});
