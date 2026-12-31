// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

const h = vi.hoisted(() => ({
  snapshot: { messages: [] as unknown[], taskUpdates: new Map<string, unknown>(), isStreaming: false },
  readTail: vi.fn(),
  openPanel: vi.fn(async (..._args: unknown[]) => {}),
  stop: vi.fn(async (..._args: unknown[]) => {}),
  remote: false,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && Object.keys(options).length > 0 ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));
vi.mock('@/lib/makerChatStore', () => ({
  EMPTY_TASK_UPDATES: new Map(),
  makerChatStore: {
    getSnapshot: () => h.snapshot,
    subscribe: () => () => {},
  },
}));
vi.mock('@/lib/makerTransport', () => ({
  isRemoteSessionSticky: () => h.remote,
  readBackgroundTaskOutputTailFor: (...args: unknown[]) => h.readTail(...args),
}));
vi.mock('@/lib/backgroundTaskStop', () => ({
  canManageBackgroundTasks: () => true,
  stopBackgroundTask: (...args: unknown[]) => h.stop(...args),
}));
vi.mock('@/lib/backgroundTaskStopFailure', () => ({ reportBackgroundTaskStopFailure: vi.fn() }));
vi.mock('@/features/right-sidebar/lib/openBackgroundTasksTab', () => ({
  openBackgroundTasksTab: (...args: unknown[]) => h.openPanel(...args),
}));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({ openUrlInSidebarBrowser: vi.fn() }));

import { BackgroundCommandsPopover } from '../BackgroundCommandsPopover';

const NOW = Date.parse('2026-12-07T02:10:00.000Z');

function bashCall(toolUseId: string, command: string): ChatMessage {
  return {
    clientId: `c-${toolUseId}`,
    role: 'tool_use',
    content: '',
    toolUseId,
    toolName: 'Bash',
    toolInput: { command, run_in_background: true },
    createdAt: '2026-12-07T02:07:00.000Z',
  } as ChatMessage;
}

function update(taskId: string, extra: Partial<AgentTaskUpdate> = {}): AgentTaskUpdate {
  return { provider: 'claude-code', taskId, status: 'running', taskType: 'local_bash', ...extra };
}

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  h.readTail.mockReset();
  h.openPanel.mockClear();
  h.stop.mockClear();
  h.remote = false;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('BackgroundCommandsPopover', () => {
  it('opens from the status text and shows the single command with its recent output', async () => {
    h.snapshot = {
      messages: [bashCall('tu-1', 'pnpm --filter desktop test:unit')],
      taskUpdates: new Map([['t1', update('t1', { parentToolUseId: 'tu-1', title: '运行桌面端单测' })]]),
      isStreaming: false,
    };
    h.readTail.mockResolvedValue({ ok: true, text: '\u001b[32m✓\u001b[0m reader.test.ts\n❯ worktree.test.ts 18/36\n', size: 1200, ageMs: 2000, truncated: false });

    render(
      <BackgroundCommandsPopover sessionId="s1" tasks={[{ taskId: 't1', title: '运行桌面端单测', toolUseId: 'tu-1' }]}>
        <span>正在后台工作（1 个命令）…</span>
      </BackgroundCommandsPopover>,
    );
    await flush(4_000);
    expect(h.readTail).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'chat.backgroundCommands.viewTooltip' }));
    await flush();

    expect(screen.getByText('运行桌面端单测')).toBeTruthy();
    expect(screen.getByText('pnpm --filter desktop test:unit')).toBeTruthy();
    expect(screen.getByText('✓ reader.test.ts')).toBeTruthy();
    expect(screen.getByText('❯ worktree.test.ts 18/36')).toBeTruthy();
    expect(screen.getByText('chat.backgroundCommands.footerWork')).toBeTruthy();

    expect(h.readTail).toHaveBeenCalledTimes(1);
    await flush(2_000);
    expect(h.readTail).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByText('chat.backgroundCommands.openInPanel'));
    expect(h.openPanel).toHaveBeenCalledWith('s1', {
      focusTaskId: 't1',
      focusTaskKind: 'bash',
      focusTaskTitle: '运行桌面端单测',
      focusTaskCommand: 'pnpm --filter desktop test:unit',
    });
    await flush();
    const calls = h.readTail.mock.calls.length;
    await flush(10_000);
    expect(h.readTail).toHaveBeenCalledTimes(calls);
  });

  it('groups work and services, flags a quiet work command, offers the service address and stops one command', async () => {
    h.snapshot = {
      messages: [bashCall('tu-b', 'pnpm build:mac'), bashCall('tu-s', 'pnpm --filter site dev')],
      taskUpdates: new Map([
        ['build', update('build', { parentToolUseId: 'tu-b', title: '构建安装包' })],
        ['site', update('site', { parentToolUseId: 'tu-s', title: '启动官网预览', backgroundCommandKind: 'service' })],
      ]),
      isStreaming: false,
    };
    h.readTail.mockImplementation(async (_sessionId: string, taskId: string) =>
      taskId === 'build'
        ? { ok: true, text: '  • notarizing file=Cindy.app\n', size: 900, ageMs: 6 * 60_000, truncated: false }
        : { ok: true, text: '  ➜  Local:   http://localhost:5173/\n', size: 300, ageMs: 1_000, truncated: false },
    );

    render(
      <BackgroundCommandsPopover
        sessionId="s1"
        tasks={[
          { taskId: 'build', title: '构建安装包', toolUseId: 'tu-b' },
          { taskId: 'site', title: '启动官网预览', toolUseId: 'tu-s', service: true },
        ]}
      >
        <span>正在后台工作（1 个命令）…</span>
      </BackgroundCommandsPopover>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'chat.backgroundCommands.viewTooltip' }));
    await flush();

    expect(screen.getByText('chat.backgroundCommands.groupWork')).toBeTruthy();
    expect(screen.getByText('chat.backgroundCommands.groupService')).toBeTruthy();
    expect(screen.getByText(/^chat\.backgroundCommands\.stalled:/)).toBeTruthy();
    expect(screen.getByText('localhost:5173')).toBeTruthy();
    expect(screen.getByText('• notarizing file=Cindy.app')).toBeTruthy();
    expect(screen.queryByText('pnpm build:mac')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'chat.backgroundCommands.expand' })[0]);
    expect(screen.getByText('pnpm build:mac')).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: 'chat.backgroundCommands.stop' })[1]);
    expect(h.stop).toHaveBeenCalledWith('s1', 'site');
    await flush();
  });

  it('shows the address of a service on another computer without an open action', async () => {
    h.remote = true;
    h.snapshot = {
      messages: [bashCall('tu-s', 'pnpm --filter site dev')],
      taskUpdates: new Map([['site', update('site', { parentToolUseId: 'tu-s', title: '启动官网预览', backgroundCommandKind: 'service' })]]),
      isStreaming: false,
    };
    h.readTail.mockResolvedValue({ ok: true, text: '  ➜  Local:   http://localhost:5173/\n', size: 40, ageMs: 1_000, truncated: false });
    render(
      <BackgroundCommandsPopover sessionId="s1" tasks={[{ taskId: 'site', title: '启动官网预览', toolUseId: 'tu-s', service: true }]}>
        <span>后台服务运行中（1 个）</span>
      </BackgroundCommandsPopover>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'chat.backgroundCommands.viewTooltip' }));
    await flush();
    expect(screen.getByText('localhost:5173')).toBeTruthy();
    expect(screen.getByText('chat.backgroundCommands.serviceOnOtherComputer')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /chat\.backgroundCommands\.openService/ })).toBeNull();
  });
});
