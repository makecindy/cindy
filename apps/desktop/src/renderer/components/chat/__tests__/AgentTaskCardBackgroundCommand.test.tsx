// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundTaskOutputTailResult } from '../../../../shared/backgroundTaskOutput';
import type { OpenBackgroundTasksTabOptions } from '@/features/right-sidebar/lib/openBackgroundTasksTab';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

const { expandedState, setExpandedMock } = vi.hoisted(() => ({
  expandedState: { value: true },
  setExpandedMock: vi.fn(),
}));
vi.mock('@/hooks/useExpandedBlockMemory', () => ({
  useExpandedBlockMemory: () => ({ expanded: expandedState.value, setExpanded: setExpandedMock }),
}));

const {
  readTailMock,
  remoteState,
  stopBackgroundTaskMock,
  openBackgroundTasksTabMock,
  panelReachableState,
  storeRows,
  toastErrorMock,
} = vi.hoisted(() => ({
  readTailMock: vi.fn<
    (sessionId: string, taskId: string) => Promise<BackgroundTaskOutputTailResult>
  >(),
  remoteState: { value: false },
  stopBackgroundTaskMock: vi.fn<(sessionId: string, taskId: string) => Promise<void>>(
    async () => {},
  ),
  openBackgroundTasksTabMock: vi.fn<
    (sessionId: string, opts?: OpenBackgroundTasksTabOptions) => Promise<void>
  >(async () => {}),
  panelReachableState: { value: false },
  storeRows: { value: [] as unknown[] },
  toastErrorMock: vi.fn<(message: string) => void>(),
}));
vi.mock('@/lib/makerTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/makerTransport')>()),
  getSessionFor: vi.fn(async () => ({ agentKind: 'cc', remoteHostId: null, sdkSessionId: null })),
  listMessagesFor: vi.fn(async () => structuredClone(storeRows.value)),
  getWorkflowProgressFor: vi.fn(async () => null),
  isRemoteSession: () => remoteState.value,
  isRemoteSessionSticky: () => remoteState.value,
  readBackgroundTaskOutputTailFor: readTailMock,
}));
vi.mock('@/lib/backgroundTaskStop', () => ({
  canManageBackgroundTasks: () => true,
  stopBackgroundTask: stopBackgroundTaskMock,
}));
vi.mock('@/lib/toast', () => ({
  toast: { error: toastErrorMock },
}));
vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

vi.mock('@/features/right-sidebar/lib/openBackgroundTasksTab', () => ({
  openBackgroundTasksTab: openBackgroundTasksTabMock,
}));

vi.mock('@/features/right-sidebar/plugins/background-tasks/listSessionTasks', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/features/right-sidebar/plugins/background-tasks/listSessionTasks')
  >()),
  extractWorkflowTaskId: () => undefined,
}));

vi.mock('@/features/right-sidebar/plugins/background-tasks/WorkflowAgentStrip', () => ({
  WorkflowAgentStrip: () => null,
}));

vi.mock('@/features/cc-agent/embeddedSessionNavigation', () => ({
  useSidebarPanelReachable: () => panelReachableState.value,
}));

vi.mock('@/components/ui/collapse', () => ({
  Collapse: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import { AgentTaskCard } from '../AgentTaskCard';
import { formatTaskElapsed, tailOutputLines } from '../AgentTaskLiveDetails';
import type { AgentTaskUpdate, ChatMessage } from '@/hooks/useCCAgentChat';
import { makerChatStore } from '@/lib/makerChatStore';
import { resetPendingStopsForTest, STOP_SETTLE_MS } from '@/lib/pendingStops';

const START = Date.parse('2026-09-26T10:00:00.000Z');

function bashToolCall(): ChatMessage {
  return {
    clientId: 'c-bash',
    role: 'tool_use',
    content: '',
    toolUseId: 'toolu-bash',
    toolName: 'Bash',
    toolInput: {
      command: 'pnpm test:unit',
      description: 'Run desktop unit tests directly',
      run_in_background: true,
    },
    createdAt: new Date(START).toISOString(),
  } as unknown as ChatMessage;
}

function bashUpdate(overrides: Partial<AgentTaskUpdate> = {}): AgentTaskUpdate {
  return {
    provider: 'claude-code',
    taskId: 'b-1',
    parentToolUseId: 'toolu-bash',
    status: 'running',
    title: 'Run desktop unit tests directly',
    taskType: 'local_bash',
    outputFile: '/private/tmp/claude-501/x/tasks/b-1.output',
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START + 65_000);
  expandedState.value = true;
  remoteState.value = false;
  panelReachableState.value = false;
  storeRows.value = [];
  setExpandedMock.mockReset();
  stopBackgroundTaskMock.mockReset();
  stopBackgroundTaskMock.mockResolvedValue(undefined);
  openBackgroundTasksTabMock.mockReset();
  openBackgroundTasksTabMock.mockResolvedValue(undefined);
  toastErrorMock.mockReset();
  readTailMock.mockReset();
  readTailMock.mockResolvedValue({
    ok: true,
    text: '\u001b[32m✓\u001b[39m suite a\nprogress 10%\rprogress 90%\n',
    size: 40,
    ageMs: 3_000,
    truncated: false,
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { getPendingInteractions: async () => [] },
    deviceLink: {},
    localDb: {},
  };
});

afterEach(() => {
  cleanup();
  resetPendingStopsForTest();
  makerChatStore.purgeSession('s-1');
  vi.useRealTimers();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('AgentTaskCard background command', () => {
  it('shows a live running duration measured from the launching tool call', async () => {
    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />,
    );
    await flush();
    const elapsed = () =>
      container.querySelector('[data-agent-task-elapsed="running"]')?.textContent;
    expect(elapsed()).toBe('chat.agentTask.runningFor:{"duration":"1m 05s"}');
    await act(async () => {
      vi.advanceTimersByTime(3_000);
      await Promise.resolve();
    });
    expect(elapsed()).toBe('chat.agentTask.runningFor:{"duration":"1m 08s"}');
  });

  it('shows the command, start time and cleaned recent output when expanded, and keeps polling', async () => {
    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />,
    );
    await flush();
    const details = container.querySelector('[data-background-command-details="true"]');
    expect(details?.textContent).toContain('pnpm test:unit');
    expect(details?.textContent).toContain('chat.agentTask.startedAt');
    const output = container.querySelector('[data-background-command-output="true"]');
    expect(output?.textContent).toContain('chat.agentTask.recentOutput:{"time":"3s"}');
    expect(output?.querySelector('pre')?.textContent).toBe('✓ suite a\nprogress 90%');
    expect(readTailMock).toHaveBeenCalledWith('s-1', 'b-1');
    expect(readTailMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
      await Promise.resolve();
    });
    expect(readTailMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the output age on one clock: host-computed age plus local time since receipt', async () => {
    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />,
    );
    await flush();
    const label = () =>
      container.querySelector('[data-background-command-output="true"] p')?.textContent;
    expect(label()).toBe('chat.agentTask.recentOutput:{"time":"3s"}');
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(label()).toBe('chat.agentTask.recentOutput:{"time":"4s"}');
  });

  it('anchors a remote session running duration to the local receipt time, not the host clock', async () => {
    remoteState.value = true;
    const { container } = render(
      <AgentTaskCard
        sessionId="s-1"
        toolCall={{ ...bashToolCall(), createdAt: new Date(START + 665_000).toISOString() }}
        update={bashUpdate({ createdAt: new Date(START + 60_000).toISOString() })}
      />,
    );
    await flush();
    expect(container.querySelector('[data-agent-task-elapsed="running"]')?.textContent).toBe(
      'chat.agentTask.runningFor:{"duration":"5s"}',
    );
  });

  it('does not read the output while collapsed', async () => {
    expandedState.value = false;
    render(<AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />);
    await flush();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(readTailMock).not.toHaveBeenCalled();
  });

  it('shows the total duration once finished and stops reading the output', async () => {
    const { container } = render(
      <AgentTaskCard
        sessionId="s-1"
        toolCall={bashToolCall()}
        result="done"
        update={bashUpdate({
          status: 'completed',
          updatedAt: new Date(START + 125_000).toISOString(),
        })}
      />,
    );
    await flush();
    expect(container.querySelector('[data-agent-task-elapsed="running"]')).toBeNull();
    expect(container.textContent).toContain('2m 5s');
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(readTailMock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-background-command-output="true"]')).toBeNull();
    expect(container.textContent).toContain('pnpm test:unit');
  });

  it('hides the output block when the file is not readable on this machine', async () => {
    readTailMock.mockResolvedValue({ ok: false, reason: 'unavailable' });
    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />,
    );
    await flush();
    expect(container.querySelector('[data-background-command-output="true"]')).toBeNull();
    expect(container.textContent).toContain('pnpm test:unit');
  });
});

describe('background command formatting', () => {
  it('pads elapsed seconds so the running label does not jitter', () => {
    expect(formatTaskElapsed(9_400)).toBe('9s');
    expect(formatTaskElapsed(309_000)).toBe('5m 09s');
    expect(formatTaskElapsed(7_509_000)).toBe('2h 05m');
    expect(formatTaskElapsed(183_845_000)).toBe('2d 03h 04m');
  });

  it('keeps only the last lines and trims trailing blank lines', () => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n\n';
    const lines = tailOutputLines(text);
    expect(lines).toHaveLength(12);
    expect(lines[0]).toBe('line 19');
    expect(lines[11]).toBe('line 30');
  });
});

function seedLiveBashUpdate(
  status: AgentTaskUpdate['status'],
  overrides: Partial<AgentTaskUpdate> = {},
) {
  const update = bashUpdate({ status, ...overrides });
  makerChatStore.__applyStreamEventForTest('s-1', {
    sessionId: 's-1',
    type: 'agent_task_update',
    source: 'claude-code',
    data: update,
  } as CCAgentStreamEvent);
  return update;
}

async function seedHistoryMessages(rows: unknown[]) {
  storeRows.value = rows;
  makerChatStore.ensureInitialMessages('s-1');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
}

function historyLaunchRow(
  id: string,
  agentMeta?: { agentTaskStatus?: string; backgroundBashResult?: { taskId: string; summary?: string } },
) {
  return {
    id: `call-${id}`,
    clientId: `call-${id}`,
    sessionId: 's-1',
    role: 'tool_use',
    toolUseId: `tu-${id}`,
    createdAt: new Date(START).toISOString(),
    content: {
      toolName: 'Bash',
      toolUseId: `tu-${id}`,
      input: { command: 'pnpm test:unit', description: 'Run desktop unit tests directly', run_in_background: true },
    },
    ...(agentMeta ? { agentMeta } : {}),
  };
}

function historyReceiptRow(id: string, taskId: string) {
  return {
    id: `res-${id}`,
    clientId: `res-${id}`,
    sessionId: 's-1',
    role: 'tool_result',
    toolUseId: `tu-${id}`,
    createdAt: new Date(START + 1_000).toISOString(),
    content: `Command running in background with ID: ${taskId}. Output is being written to: /tmp/${taskId}.output`,
  };
}

describe('AgentTaskCard background command panel navigation', () => {
  it.each(['running', 'completed', 'failed', 'stopped'] as const)(
    'opens the right sidebar focused on the %s command and keeps inline expand on the chevron',
    async (status) => {
      panelReachableState.value = true;
      const update = seedLiveBashUpdate(status);
      const { container } = render(
        <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={update} />,
      );
      await flush();

      const mainButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="chat.agentTask.openInPanel"]',
      );
      const expandButton = container.querySelector<HTMLButtonElement>('button[aria-expanded]');
      expect(mainButton).not.toBeNull();
      expect(expandButton).not.toBeNull();
      expect(mainButton).not.toBe(expandButton);
      expect(mainButton!.hasAttribute('aria-expanded')).toBe(false);
      expect(expandButton!.getAttribute('aria-expanded')).toBe('true');
      expect(expandButton!.getAttribute('aria-label')).toBe('chat.agentTask.hideDetails');
      expect(mainButton!.hasAttribute('data-agent-task-open-subagents')).toBe(false);

      fireEvent.click(mainButton!);
      expect(openBackgroundTasksTabMock).toHaveBeenCalledTimes(1);
      expect(openBackgroundTasksTabMock).toHaveBeenCalledWith('s-1', {
        focusTaskId: 'b-1',
        focusTaskKind: 'bash',
        focusTaskTitle: 'Run desktop unit tests directly',
        focusTaskCommand: 'pnpm test:unit',
      });
      expect(setExpandedMock).not.toHaveBeenCalled();

      openBackgroundTasksTabMock.mockClear();
      fireEvent.click(expandButton!);
      expect(setExpandedMock).toHaveBeenCalledTimes(1);
      expect(openBackgroundTasksTabMock).not.toHaveBeenCalled();
      expect(container.querySelector('[data-background-command-details="true"]')?.textContent).toContain(
        'pnpm test:unit',
      );
    },
  );

  it('keeps the stop button independent from opening the right sidebar', async () => {
    panelReachableState.value = true;
    const update = seedLiveBashUpdate('running');
    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={update} />,
    );
    await flush();

    const stopBtn = container.querySelector<HTMLButtonElement>('[data-agent-task-stop="true"]');
    expect(stopBtn).not.toBeNull();
    fireEvent.click(stopBtn!);
    await flush();

    expect(stopBackgroundTaskMock).toHaveBeenCalledWith('s-1', 'b-1');
    expect(openBackgroundTasksTabMock).not.toHaveBeenCalled();
    expect(setExpandedMock).not.toHaveBeenCalled();
  });

  it('stays stopping after the request is accepted until the command ends, and can be pressed again if it never does', async () => {
    const card = (status: 'running' | 'stopped') => (
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={seedLiveBashUpdate(status)} />
    );
    const view = render(card('running'));
    await flush();
    const stop = () => view.container.querySelector<HTMLButtonElement>('[data-agent-task-stop="true"]');
    fireEvent.click(stop()!);
    await flush();
    expect(stop()!.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(STOP_SETTLE_MS); });
    expect(stop()!.disabled).toBe(false);

    fireEvent.click(stop()!);
    await flush();
    expect(stopBackgroundTaskMock).toHaveBeenCalledTimes(2);
    view.rerender(card('stopped'));
    await flush();
    expect(stop()).toBeNull();
    view.rerender(card('running'));
    await flush();
    expect(stop()!.disabled).toBe(false);

    stopBackgroundTaskMock.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(stop()!);
    await flush();
    expect(stop()!.disabled).toBe(false);
  });

  it('falls back to whole-row inline expand when panel is unreachable, sessionId is missing, or taskId is blank', async () => {
    expandedState.value = false;
    seedLiveBashUpdate('running');

    const cases = [
      { reachable: false, sessionId: 's-1', update: bashUpdate() },
      { reachable: true, sessionId: undefined, update: bashUpdate() },
      { reachable: true, sessionId: 's-1', update: bashUpdate({ taskId: '' }) },
      { reachable: true, sessionId: 's-1', update: bashUpdate({ taskId: '   ' }) },
    ];

    for (const c of cases) {
      panelReachableState.value = c.reachable;
      setExpandedMock.mockClear();
      openBackgroundTasksTabMock.mockClear();
      const { container, unmount } = render(
        <AgentTaskCard
          {...(c.sessionId ? { sessionId: c.sessionId } : {})}
          toolCall={bashToolCall()}
          update={c.update}
        />,
      );
      await flush();

      expect(container.querySelector('button[aria-label="chat.agentTask.openInPanel"]')).toBeNull();
      const rowButton = container.querySelector<HTMLButtonElement>('button[aria-expanded]');
      expect(rowButton).not.toBeNull();
      expect(rowButton!.getAttribute('aria-expanded')).toBe('false');
      expect(rowButton!.getAttribute('aria-label')).toBe('chat.agentTask.showDetails');

      fireEvent.click(rowButton!);
      expect(setExpandedMock).toHaveBeenCalledTimes(1);
      expect(openBackgroundTasksTabMock).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('opens the panel on history replay when persisted backgroundBashResult locates the command', async () => {
    panelReachableState.value = true;
    await seedHistoryMessages([
      historyLaunchRow('a', {
        agentTaskStatus: 'failed',
        backgroundBashResult: { taskId: 'b-1', summary: 'exit code 1' },
      }),
      historyReceiptRow('a', 'b-1'),
    ]);

    const { container } = render(
      <AgentTaskCard
        sessionId="s-1"
        toolCall={bashToolCall()}
        update={bashUpdate({ status: 'failed' })}
      />,
    );
    await flush();

    const mainButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.agentTask.openInPanel"]',
    );
    expect(mainButton).not.toBeNull();
    fireEvent.click(mainButton!);
    expect(openBackgroundTasksTabMock).toHaveBeenCalledWith('s-1', {
      focusTaskId: 'b-1',
      focusTaskKind: 'bash',
      focusTaskTitle: 'Run desktop unit tests directly',
      focusTaskCommand: 'pnpm test:unit',
    });
  });

  it('opens the panel on chat-only history replay when a unique launch receipt locates the command', async () => {
    panelReachableState.value = true;
    await seedHistoryMessages([historyLaunchRow('a'), historyReceiptRow('a', 'b-1')]);

    const { container } = render(
      <AgentTaskCard
        sessionId="s-1"
        toolCall={bashToolCall()}
        update={bashUpdate({ status: 'completed' })}
      />,
    );
    await flush();

    const mainButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.agentTask.openInPanel"]',
    );
    expect(mainButton).not.toBeNull();
    fireEvent.click(mainButton!);
    expect(openBackgroundTasksTabMock).toHaveBeenCalledWith('s-1', {
      focusTaskId: 'b-1',
      focusTaskKind: 'bash',
      focusTaskTitle: 'Run desktop unit tests directly',
      focusTaskCommand: 'pnpm test:unit',
    });
  });

  it('falls back to inline expand when background records are cleared and no chat record locates the command', async () => {
    panelReachableState.value = true;
    await seedHistoryMessages([]);

    const { container } = render(
      <AgentTaskCard
        sessionId="s-1"
        toolCall={bashToolCall()}
        update={bashUpdate({ status: 'completed' })}
      />,
    );
    await flush();

    expect(container.querySelector('button[aria-label="chat.agentTask.openInPanel"]')).toBeNull();
    const rowButton = container.querySelector<HTMLButtonElement>('button[aria-expanded]');
    expect(rowButton).not.toBeNull();
    fireEvent.click(rowButton!);
    expect(setExpandedMock).toHaveBeenCalledTimes(1);
    expect(openBackgroundTasksTabMock).not.toHaveBeenCalled();
  });

  it('falls back to inline expand when two chat launches share the same receipt taskId', async () => {
    panelReachableState.value = true;
    await seedHistoryMessages([
      historyLaunchRow('a'),
      historyReceiptRow('a', 'b-1'),
      historyLaunchRow('b'),
      historyReceiptRow('b', 'b-1'),
    ]);

    const { container } = render(
      <AgentTaskCard
        sessionId="s-1"
        toolCall={bashToolCall()}
        update={bashUpdate({ status: 'completed' })}
      />,
    );
    await flush();

    expect(container.querySelector('button[aria-label="chat.agentTask.openInPanel"]')).toBeNull();
    const rowButton = container.querySelector<HTMLButtonElement>('button[aria-expanded]');
    expect(rowButton).not.toBeNull();
    fireEvent.click(rowButton!);
    expect(setExpandedMock).toHaveBeenCalledTimes(1);
    expect(openBackgroundTasksTabMock).not.toHaveBeenCalled();
  });

  it('routes sidebar tab limit errors through settleUserSidebarOpen', async () => {
    panelReachableState.value = true;
    const update = seedLiveBashUpdate('running');
    openBackgroundTasksTabMock.mockRejectedValueOnce(
      new Error('[RIGHT_SIDEBAR_TOO_MANY_TABS] Tab limit reached'),
    );

    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={update} />,
    );
    await flush();

    const mainButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.agentTask.openInPanel"]',
    );
    expect(mainButton).not.toBeNull();
    fireEvent.click(mainButton!);
    await flush();

    expect(toastErrorMock).toHaveBeenCalledWith('ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS');
  });

  it('opens the panel for a remote session background command', async () => {
    panelReachableState.value = true;
    remoteState.value = true;
    const update = seedLiveBashUpdate('running', {
      createdAt: new Date(START + 60_000).toISOString(),
    });

    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={update} />,
    );
    await flush();

    const mainButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.agentTask.openInPanel"]',
    );
    expect(mainButton).not.toBeNull();
    fireEvent.click(mainButton!);
    expect(openBackgroundTasksTabMock).toHaveBeenCalledWith('s-1', {
      focusTaskId: 'b-1',
      focusTaskKind: 'bash',
      focusTaskTitle: 'Run desktop unit tests directly',
      focusTaskCommand: 'pnpm test:unit',
    });
  });
});
