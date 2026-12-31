// @vitest-environment jsdom

import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getSnapshot: () => ({ messages: [], taskUpdates: new Map(), isStreaming: false }),
    subscribe: () => () => {},
  },
}));

vi.mock('@/lib/makerTransport', () => ({
  getWorkflowProgressFor: vi.fn(async () => null),
  isRemoteSessionSticky: () => false,
}));
vi.mock('@/lib/backgroundTaskStop', () => ({
  canManageBackgroundTasks: () => true,
  stopBackgroundTask: vi.fn(async () => {}),
}));

vi.mock('@/features/right-sidebar/lib/openBackgroundTasksTab', () => ({
  openBackgroundTasksTab: vi.fn(),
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
  useSidebarPanelReachable: () => true,
}));

vi.mock('@/lib/modelShortLabel', () => ({
  formatModelShortLabel: (model?: string | null) => model ?? undefined,
}));

import { AgentTaskCard } from '../AgentTaskCard';
import type { AgentTaskUpdate, ChatMessage } from '@/hooks/useCCAgentChat';

function spawnToolCall(): ChatMessage {
  return {
    clientId: 'c1',
    role: 'tool_use',
    content: '',
    toolUseId: 'spawn-1',
    toolName: 'collab:spawn',
    toolInput: { name: '/root/scout', agentThreadId: 't-2' },
  } as unknown as ChatMessage;
}

const liveCodexUpdate: AgentTaskUpdate = {
  provider: 'codex',
  taskId: 'spawn-1',
  parentToolUseId: 'spawn-1',
  status: 'running',
  title: '/root/scout',
  usage: { totalTokens: 143615, toolUses: 25, durationMs: 170_000 },
};

describe('AgentTaskCard provider attribution', () => {
  it.each(['Task', 'Agent'])('uses the explicit ACP provider over the Claude %s fallback', (toolName) => {
    const toolCall = { ...spawnToolCall(), toolName };
    const result = '<tool_use_error>example</tool_use_error>';
    const view = render(<AgentTaskCard toolCall={toolCall} result={result} />);
    expect(view.container.textContent).toContain('chat.agentTask.provider.claude');
    expect(view.container.textContent).toContain('chat.agentTask.status.failed');
    const update = { provider: 'acp', taskId: 'child', status: 'running' } as const;
    view.rerender(<AgentTaskCard toolCall={toolCall} result={result} update={update} />);
    expect(view.container.textContent).toContain('ACP');
    expect(view.container.textContent).toContain('chat.agentTask.status.completed');
    view.rerender(<AgentTaskCard toolCall={{ ...toolCall, toolName: 'acp:subagent' }} />);
    expect(view.container.textContent).toContain('ACP');
  });
});

describe('AgentTaskCard codex subagent live state', () => {
  it('shows the same meta row as a claude subagent card', () => {
    const { container } = render(
      <AgentTaskCard toolCall={spawnToolCall()} result="/root/scout" update={liveCodexUpdate} />,
    );
    const text = container.textContent ?? '';

    expect(text).toContain('chat.agentTask.provider.codex');
    expect(text).toContain('chat.agentTask.status.running');
    expect(text).toContain('chat.agentTask.tokens:{"count":"143.6k"}');
    expect(text).toContain('chat.agentTask.toolUses');
    expect(text).toContain('2m 50s');
  });

  it('drops the "已启动" receipt once live state exists, and never leaks the raw agent path as summary', () => {
    const { container } = render(
      <AgentTaskCard toolCall={spawnToolCall()} result="/root/scout" update={liveCodexUpdate} />,
    );
    const text = container.textContent ?? '';

    expect(text).not.toContain('chat.agentTask.subagentStarted');
    expect(text).not.toContain('/root/');
    expect(text).toContain('scout');
    expect(text).toContain('rightSidebar.tabs.kinds.subagents');
  });

  it('keeps the localized receipt for history replay (no live update)', () => {
    const { container, getByRole } = render(<AgentTaskCard toolCall={{ ...spawnToolCall(), clientId: 'history' }} result="/root/scout" />);
    fireEvent.click(getByRole('button', { name: 'chat.agentTask.showDetails' }));
    expect(container.textContent ?? '').toContain('chat.agentTask.subagentStarted');
    expect(container.textContent ?? '').not.toContain('/root/');
  });

  it('renders terminal codex subagent state instead of staying stuck on running', () => {
    const { container } = render(
      <AgentTaskCard
        toolCall={spawnToolCall()}
        result="/root/scout"
        update={{ ...liveCodexUpdate, status: 'completed' }}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('chat.agentTask.status.completed');
    expect(text).not.toContain('chat.agentTask.status.running');
  });

  it.each(['running', 'completed'] as const)('gives an expanded %s Codex card a useful empty state', (status) => {
    const toolCall = { ...spawnToolCall(), clientId: `empty-${status}` };
    const { getByRole, getByText, queryByText, rerender } = render(
      <AgentTaskCard toolCall={toolCall} result="/root/scout" update={{ ...liveCodexUpdate, status }} />,
    );
    const emptyDetails = 'chat.agentTask.noDetailsAvailable';
    expect(queryByText(emptyDetails)).toBeNull();

    fireEvent.click(getByRole('button', { name: 'chat.agentTask.showDetails' }));

    expect(getByText(emptyDetails)).toBeTruthy();
    rerender(
      <AgentTaskCard toolCall={toolCall} result="/root/scout"
        update={{ ...liveCodexUpdate, status: 'completed', summary: 'R=42' }} />,
    );
    expect(getByText('R=42')).toBeTruthy();
    expect(queryByText(emptyDetails)).toBeNull();
  });

  it('surfaces live tool activity on running codex cards and recent steps inline with a direct link to the selected run', () => {
    const { container, getByRole } = render(
      <AgentTaskCard
        sessionId="s-1"
        sessionAgentKind="codex"
        toolCall={{ ...spawnToolCall(), clientId: 'live-activity' }}
        result="/root/scout"
        update={{
          ...liveCodexUpdate,
          lastToolName: 'exec',
          lastToolSummary: 'pnpm --filter @cindy/maker-core test',
          recentActivities: [
            {
              id: 'a-1',
              toolName: 'file_change',
              detail: 'translator.ts',
              status: 'completed',
            },
            {
              id: 'a-2',
              toolName: 'mcp:cindy_docs:read_sheet',
              detail: 'metrics.xlsx',
              status: 'failed',
              error: 'Permission denied',
            },
            {
              id: 'a-3',
              toolName: 'exec',
              detail: 'pnpm --filter @cindy/maker-core test',
              status: 'running',
            },
          ],
        }}
      />,
    );

    const liveLine = container.querySelector('[data-agent-task-live-activity="true"]');
    expect(liveLine?.textContent).toContain('pnpm --filter @cindy/maker-core test');

    fireEvent.click(getByRole('button', { name: 'chat.agentTask.showDetails' }));
    const steps = container.querySelector('[data-agent-task-recent-activities="true"]');
    expect(steps?.textContent).toContain('chat.agentTask.recentActivity');
    expect(steps?.textContent).toContain('translator.ts');
    expect(steps?.textContent).toContain('cindy_docs · read sheet');
    expect(steps?.textContent).toContain('Permission denied');
    expect(steps?.textContent).toContain('pnpm --filter @cindy/maker-core test');

    expect(container.querySelector('[data-agent-task-open-subagents="true"]')).toBeTruthy();
  });
});
