// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage } from '@/lib/makerChatStore';
import type { SessionTaskItem } from '../listSessionTasks';

const h = vi.hoisted(() => ({
  readTail: vi.fn(),
  copyError: vi.fn(),
  reveal: vi.fn(async () => ({ success: true })),
  openUrl: vi.fn(async (..._args: unknown[]) => {}),
  remote: false,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && Object.keys(options).length > 0 ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));
vi.mock('@/lib/makerTransport', () => ({
  isRemoteSessionSticky: () => h.remote,
  readBackgroundTaskOutputTailFor: (...args: unknown[]) => h.readTail(...args),
}));
vi.mock('@/lib/backgroundTaskStop', () => ({
  canManageBackgroundTasks: () => true,
  stopBackgroundTask: vi.fn(async () => {}),
}));
vi.mock('@/lib/backgroundTaskStopFailure', () => ({ reportBackgroundTaskStopFailure: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: h.copyError } }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => false }));
vi.mock('../../../lib/openInSidebarBrowser', () => ({ openUrlInSidebarBrowser: (...args: unknown[]) => h.openUrl(...args) }));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({ openUrlInSidebarBrowser: (...args: unknown[]) => h.openUrl(...args) }));

import { BashCommandDetail } from '../BashCommandDetail';

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

let originalClipboard: PropertyDescriptor | undefined;

beforeEach(() => {
  originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  h.copyError.mockClear();
  vi.useFakeTimers({ now: Date.parse('2026-12-07T03:00:00.000Z') });
  h.readTail.mockReset();
  h.reveal.mockClear();
  h.openUrl.mockClear();
  h.remote = false;
  (window as unknown as { electronAPI: unknown }).electronAPI = { showItemInFolder: h.reveal };
});
afterEach(() => {
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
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

    render(<BashCommandDetail item={item} sessionId="s1" messages={messages} remote={false} visible onBack={() => {}} />);
    await flush();

    expect(screen.getByText('运行 e2e 冒烟测试')).toBeTruthy();
    expect(screen.getByText('chat.agentTask.status.failed')).toBeTruthy();
    expect(screen.getByText(/rightSidebar\.backgroundTasks\.exitCode:\{"code":1\}/)).toBeTruthy();
    expect(screen.getByText('pnpm --filter desktop test:e2e:smoke')).toBeTruthy();
    expect(screen.getByText(/1 failed/)).toBeTruthy();
    expect(screen.getByText(/rightSidebar\.backgroundTasks\.truncated:/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'rightSidebar.backgroundTasks.stop' })).toBeNull();
    expect(screen.getByText('rightSidebar.backgroundTasks.viewInChat')).toBeTruthy();

    await flush(10_000);
    expect(h.readTail).toHaveBeenCalledTimes(1);
    expect(h.readTail).toHaveBeenCalledWith('s1', 'e2e');

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.backgroundTasks.revealOutput' }));
    expect(h.reveal).toHaveBeenCalledWith({ filePath: '/tmp/claude/tasks/e2e.output' });
    await flush();
  });

  it('explains a historical command without a readable record and never requests its output', async () => {
    const item: SessionTaskItem = {
      key: 'history', kind: 'bash', title: 'Historical command', status: 'completed', provider: 'claude-code', orderIndex: 0,
    };
    render(<BashCommandDetail item={item} sessionId="s1" messages={[]} remote={false} visible onBack={() => {}} />);
    expect(screen.getByText('rightSidebar.backgroundTasks.outputMissingRecord')).toBeTruthy();
    await flush(10_000);
    expect(h.readTail).not.toHaveBeenCalled();
  });

  it.each([
    [{ ok: true, text: '', size: 0, ageMs: 0, truncated: false }, 'chat.agentTask.noOutputYet'],
    [{ ok: false, reason: 'read_failed' }, 'chat.backgroundCommands.outputUnavailableRemote'],
  ] as const)('shows loading until the first output response, then displays %s', async (response, expected) => {
    h.readTail.mockResolvedValue(response);
    render(<BashCommandDetail item={serviceItem()} sessionId="s1" messages={[]} remote visible onBack={() => {}} />);
    expect(screen.getByRole('status').textContent).toBe('ccAgent.common.loading');
    await flush();
    expect(screen.getByText(expected)).toBeTruthy();
    expect(screen.queryByText('ccAgent.common.loading')).toBeNull();
  });

  function serviceItem(): SessionTaskItem {
    return {
      key: 'site', taskId: 'site', kind: 'bash', title: '启动官网预览', status: 'running',
      provider: 'claude-code', orderIndex: 0,
      update: { provider: 'claude-code', taskId: 'site', status: 'running', taskType: 'local_bash', backgroundCommandKind: 'service' },
    };
  }
  const SITE_OUTPUT = { ok: true, text: '  ➜  Local:   http://localhost:5173/\n', size: 40, ageMs: 1_000, truncated: false };

  it('reports a rejected copy without showing success and allows a retry', async () => {
    h.readTail.mockResolvedValue(SITE_OUTPUT);
    const writeText = vi.fn().mockRejectedValueOnce(new Error('Clipboard denied')).mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<BashCommandDetail item={serviceItem()} sessionId="s1" messages={[]} remote={false} visible onBack={() => {}} />);
    await flush();
    const copy = screen.getByRole('button', { name: 'chat.backgroundCommands.copyOutput' });

    fireEvent.click(copy);
    await flush();
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Local:'));
    expect(h.copyError).toHaveBeenCalledExactlyOnceWith('chat.media.copyFailed');
    expect(copy.querySelector('svg.lucide-check')).toBeNull();

    fireEvent.click(copy);
    await flush();
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(copy.querySelector('svg.lucide-check')).toBeTruthy();
    expect(h.copyError).toHaveBeenCalledTimes(1);
  });

  it('reports an unavailable clipboard without throwing from the copy button', async () => {
    h.readTail.mockResolvedValue(SITE_OUTPUT);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    const reportWindowError = vi.fn((event: ErrorEvent) => event.preventDefault());
    window.addEventListener('error', reportWindowError);
    try {
      render(<BashCommandDetail item={serviceItem()} sessionId="s1" messages={[]} remote={false} visible onBack={() => {}} />);
      await flush();
      fireEvent.click(screen.getByRole('button', { name: 'chat.backgroundCommands.copyOutput' }));
      await flush();
      expect(reportWindowError).not.toHaveBeenCalled();
      expect(h.copyError).toHaveBeenCalledExactlyOnceWith('chat.media.copyFailed');
    } finally {
      window.removeEventListener('error', reportWindowError);
    }
  });

  it('keeps the newest copy result when an older clipboard attempt fails late', async () => {
    h.readTail.mockResolvedValue(SITE_OUTPUT);
    let rejectPrevious!: (reason: Error) => void;
    const previous = new Promise<void>((_resolve, reject) => { rejectPrevious = reject; });
    const writeText = vi.fn().mockReturnValueOnce(previous).mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<BashCommandDetail item={serviceItem()} sessionId="s1" messages={[]} remote={false} visible onBack={() => {}} />);
    await flush();
    const copy = screen.getByRole('button', { name: 'chat.backgroundCommands.copyOutput' });
    fireEvent.click(copy);
    fireEvent.click(copy);
    await flush();
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(copy.querySelector('svg.lucide-check')).toBeTruthy();

    await act(async () => rejectPrevious(new Error('Older attempt denied')));
    expect(h.copyError).not.toHaveBeenCalled();
    expect(copy.querySelector('svg.lucide-check')).toBeTruthy();
  });

  it('stops reading output while the panel is hidden and resumes when it shows again', async () => {
    h.readTail.mockResolvedValue(SITE_OUTPUT);
    const { rerender } = render(
      <BashCommandDetail item={serviceItem()} sessionId="s1" messages={[]} remote={false} visible={false} onBack={() => {}} />,
    );
    await flush(10_000);
    expect(h.readTail).not.toHaveBeenCalled();
    rerender(<BashCommandDetail item={serviceItem()} sessionId="s1" messages={[]} remote={false} visible onBack={() => {}} />);
    await flush();
    expect(h.readTail).toHaveBeenCalledTimes(1);
    await flush(2_000);
    expect(h.readTail).toHaveBeenCalledTimes(2);
    rerender(<BashCommandDetail item={serviceItem()} sessionId="s1" messages={[]} remote={false} visible={false} onBack={() => {}} />);
    await flush(10_000);
    expect(h.readTail).toHaveBeenCalledTimes(2);
  });

  it('opens a local service in the sidebar browser but only shows the address of a service on another computer', async () => {
    h.readTail.mockResolvedValue(SITE_OUTPUT);
    const { unmount } = render(
      <BashCommandDetail item={serviceItem()} sessionId="s1" messages={[]} remote={false} visible onBack={() => {}} />,
    );
    await flush();
    fireEvent.click(screen.getByText('rightSidebar.backgroundTasks.openInSidebar'));
    expect(h.openUrl).toHaveBeenCalledWith('s1', 'http://localhost:5173/');
    unmount();

    h.remote = true;
    render(
      <BashCommandDetail item={serviceItem()} sessionId="s1" messages={[]} remote visible deviceName="bobo-workbook" onBack={() => {}} />,
    );
    await flush();
    expect(screen.getAllByText('http://localhost:5173/').length).toBeGreaterThan(0);
    expect(screen.getByText('chat.backgroundCommands.serviceOnOtherComputer')).toBeTruthy();
    expect(screen.queryByText('rightSidebar.backgroundTasks.openInSidebar')).toBeNull();
  });
});
