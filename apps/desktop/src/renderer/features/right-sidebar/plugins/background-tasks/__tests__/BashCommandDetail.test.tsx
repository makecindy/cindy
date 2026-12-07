// @vitest-environment jsdom
/**
 * 「后台任务」面板的后台命令详情。
 *
 * 依据:面板里的后台命令行此前只能跳回对话,命令结束后也看不到它的最终输出和退出码。
 * 覆盖缺口:新增详情视图,此前无覆盖。最小失败输入:一条以退出码 1 失败的后台 Bash。
 * tier: unit(假时钟,确认结束后的输出只读一次、不轮询)。
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage } from '@/lib/makerChatStore';
import type { SessionTaskItem } from '../listSessionTasks';

const h = vi.hoisted(() => ({ readTail: vi.fn(), reveal: vi.fn(async () => ({ success: true })) }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && Object.keys(options).length > 0 ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));
vi.mock('@/lib/makerTransport', () => ({
  isRemoteSessionSticky: () => false,
  readBackgroundTaskOutputTailFor: (...args: unknown[]) => h.readTail(...args),
}));
vi.mock('@/lib/backgroundTaskStop', () => ({
  canManageBackgroundTasks: () => true,
  stopBackgroundTask: vi.fn(async () => {}),
}));
vi.mock('@/lib/backgroundTaskStopFailure', () => ({ reportBackgroundTaskStopFailure: vi.fn() }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => false }));
vi.mock('../../../lib/openInSidebarBrowser', () => ({ openUrlInSidebarBrowser: vi.fn() }));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({ openUrlInSidebarBrowser: vi.fn() }));

import { BashCommandDetail } from '../BashCommandDetail';

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-07T03:00:00.000Z') });
  h.readTail.mockReset();
  h.reveal.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { showItemInFolder: h.reveal };
});
afterEach(() => {
  vi.useRealTimers();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('BashCommandDetail', () => {
  it('shows the exit code and final output of a failed command, read once, with its full command', async () => {
    h.readTail.mockResolvedValue({
      ok: true,
      text: '  ✓  1 launch.spec.ts\n  ✘  4 composer.spec.ts\n  1 failed\n',
      size: 212 * 1024,
      ageMs: 60_000,
      truncated: true,
    });
    const messages = [{
      clientId: 'c-tu-e2e',
      role: 'tool_use',
      content: '',
      toolUseId: 'tu-e2e',
      toolName: 'Bash',
      toolInput: { command: 'pnpm --filter desktop test:e2e:smoke', run_in_background: true },
      createdAt: '2026-12-07T02:50:00.000Z',
    }] as ChatMessage[];
    const item: SessionTaskItem = {
      key: 'e2e',
      taskId: 'e2e',
      kind: 'bash',
      title: '运行 e2e 冒烟测试',
      status: 'failed',
      provider: 'claude-code',
      toolUseId: 'tu-e2e',
      toolCallClientId: 'c-tu-e2e',
      orderIndex: 0,
      update: {
        provider: 'claude-code',
        taskId: 'e2e',
        parentToolUseId: 'tu-e2e',
        status: 'failed',
        taskType: 'local_bash',
        summary: 'Background command "运行 e2e 冒烟测试" failed with exit code 1',
        outputFile: '/tmp/claude/tasks/e2e.output',
        updatedAt: '2026-12-07T02:54:08.000Z',
      },
    };

    render(<BashCommandDetail item={item} sessionId="s1" messages={messages} remote={false} onBack={() => {}} />);
    await flush();

    expect(screen.getByText('运行 e2e 冒烟测试')).toBeTruthy();
    expect(screen.getByText('chat.agentTask.status.failed')).toBeTruthy();
    expect(screen.getByText(/rightSidebar\.backgroundTasks\.exitCode:\{"code":1\}/)).toBeTruthy();
    expect(screen.getByText('pnpm --filter desktop test:e2e:smoke')).toBeTruthy();
    expect(screen.getByText(/1 failed/)).toBeTruthy();
    expect(screen.getByText(/rightSidebar\.backgroundTasks\.truncated:/)).toBeTruthy();
    // 结束后不再有停止入口,改为跳到对话里看后续处理。
    expect(screen.queryByRole('button', { name: 'rightSidebar.backgroundTasks.stop' })).toBeNull();
    expect(screen.getByText('rightSidebar.backgroundTasks.viewInChat')).toBeTruthy();

    // 结束后的输出只读一次,不轮询。
    await flush(10_000);
    expect(h.readTail).toHaveBeenCalledTimes(1);
    expect(h.readTail).toHaveBeenCalledWith('s1', 'e2e');

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.backgroundTasks.revealOutput' }));
    expect(h.reveal).toHaveBeenCalledWith({ filePath: '/tmp/claude/tasks/e2e.output' });
    await flush();
  });
});
