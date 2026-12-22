// @vitest-environment jsdom

import React from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => `translated:${key}` } }));

const { openSubagentsTabMock } = vi.hoisted(() => ({
  openSubagentsTabMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/features/right-sidebar/lib/openSubagentsTab', () => ({
  openSubagentsTab: openSubagentsTabMock,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (key === 'chat.agentTask.provider.claude') return 'Claude Code';
      if (key === 'chat.agentTask.provider.codex') return 'Codex';
      if (key === 'chat.agentTask.status.completed') return 'Completed';
      if (key === 'chat.agentTask.status.failed') return 'Failed';
      if (key === 'chat.agentTask.status.stopped') return 'Stopped';
      if (key === 'chat.agentTask.tokens') return `${vars?.count} tokens`;
      if (key === 'chat.agentTask.toolUses') return `${vars?.count} tool uses`;
      if (key === 'chat.agentTask.batch.count') return `${vars?.count} Subagents`;
      if (key === 'chat.agentTask.batch.completedCount') return `${vars?.count} completed`;
      if (key === 'chat.agentTask.batch.failedCount') return `${vars?.count} failed`;
      if (key === 'chat.agentTask.batch.stoppedCount') return `${vars?.count} stopped`;
      if (key === 'chat.agentTask.batch.expandAll') return 'Expand all';
      if (key === 'chat.agentTask.batch.collapseAll') return 'Collapse';
      if (key === 'chat.agentTask.batch.openPanel') return 'View in panel';
      return key;
    },
  }),
}));

vi.mock('@/lib/makerTransport', () => ({
  isRemoteSessionSticky: () => false,
  getWorkflowProgressFor: vi.fn().mockResolvedValue(null),
  readBackgroundTaskOutputTailFor: vi.fn().mockResolvedValue({ ok: false, reason: 'unavailable' }),
}));

vi.mock('@/lib/backgroundTaskStop', () => ({
  canManageBackgroundTasks: () => false,
  stopBackgroundTask: vi.fn(),
}));

import { SubagentBatchCard } from '@/components/chat/SubagentBatchCard';
import type { AgentTaskRenderItem } from '@/components/chat/messageWorkGroups';
import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';

function mkItem(
  index: number,
  status: 'completed' | 'failed' | 'stopped' = 'completed',
): AgentTaskRenderItem {
  const id = `sub-${index}`;
  return {
    type: 'agent_task',
    key: `task-${id}`,
    toolCall: {
      clientId: id,
      role: 'tool_use',
      content: '',
      toolUseId: `tu-${id}`,
      toolName: 'acp:subagent',
      createdAt: `2026-07-01T00:00:0${index}Z`,
    },
    update: {
      provider: 'acp',
      taskId: `acp-subagent-${index}`,
      parentToolUseId: `acp-subagent-${index}`,
      status,
      title: `Role ${index}`,
      model: 'Gemini Neon (High)',
      summary: status === 'failed' ? `Failure detail ${index}` : `Completed summary ${index}`,
      usage: { totalTokens: 1000, toolUses: 3, durationMs: 4000 },
      createdAt: `2026-07-01T00:00:0${index}Z`,
      updatedAt: `2026-07-01T00:00:1${index}Z`,
    },
    result: status === 'failed' ? `Failure detail ${index}` : `Completed summary ${index}`,
  };
}

describe('SubagentBatchCard', () => {
  afterEach(() => {
    toast.dismissAll();
    vi.restoreAllMocks();
  });

  it('renders counts, role chips with overflow, surfaces failed cards when collapsed, and expands all on toggle', () => {
    openSubagentsTabMock.mockClear();
    const items = [
      mkItem(1, 'completed'),
      mkItem(2, 'completed'),
      mkItem(3, 'completed'),
      mkItem(4, 'completed'),
      mkItem(5, 'completed'),
      mkItem(6, 'failed'),
    ];
    const { container } = render(
      React.createElement(SessionNavigationModeProvider, {
        mode: 'route-owner',
        sidebarPanelHostSessionId: 'session-batch',
        children: React.createElement(SubagentBatchCard, {
          renderItemKey: 'subagent-batch-sub-1',
          batchKey: 'subagent-batch-sub-1',
          items,
          sessionId: 'session-batch',
        }),
      }),
    );

    expect(container.textContent).toContain('6 Subagents');
    expect(container.textContent).toContain('5 completed');
    expect(container.textContent).toContain('1 failed');
    expect(container.textContent).toContain('18 tool uses');
    expect(container.textContent).toContain('+1');

    const surfacedFailed = container.querySelector('[data-subagent-batch-failed-surfaced="true"]');
    expect(surfacedFailed).not.toBeNull();
    expect(surfacedFailed?.textContent).toContain('Role 6');
    expect(surfacedFailed?.textContent).toContain('Failure detail 6');
    expect(container.querySelector('[data-subagent-batch-expanded="true"]')).toBeNull();

    const panelBtn = container.querySelector<HTMLButtonElement>('[data-subagent-batch-open-panel="true"]');
    expect(panelBtn).not.toBeNull();
    act(() => panelBtn!.click());
    expect(openSubagentsTabMock).toHaveBeenCalledWith('session-batch', {
      focusRunId: 'acp-subagent-6',
      focusProvider: 'acp',
    });

    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-subagent-batch-toggle="true"]');
    expect(toggleBtn).not.toBeNull();
    act(() => toggleBtn!.click());
    expect(container.querySelector('[data-subagent-batch-failed-surfaced="true"]')).toBeNull();
    const expanded = container.querySelector('[data-subagent-batch-expanded="true"]');
    expect(expanded).not.toBeNull();
    expect(expanded?.querySelectorAll('[data-agent-task-status]').length).toBe(6);
  });

  it('registers data-message-client-ids while collapsed, expands synchronously on focus target, and highlights the matched card', () => {
    const items = [
      mkItem(1, 'completed'),
      mkItem(2, 'completed'),
      mkItem(3, 'stopped'),
      mkItem(4, 'failed'),
    ];
    const { container, rerender } = render(
      React.createElement(SubagentBatchCard, {
        renderItemKey: 'subagent-batch-focus',
        batchKey: 'subagent-batch-focus',
        items,
        sessionId: 'session-focus',
      }),
    );

    const root = container.querySelector('[data-subagent-batch="true"]');
    expect(root?.getAttribute('data-message-client-ids')).toBe('sub-1 sub-2 sub-3 sub-4');
    expect(container.querySelector('[data-message-client-id="sub-2"]')).toBeNull();
    expect(container.querySelector('[data-message-client-ids~="sub-2"]')).toBe(root);

    rerender(
      React.createElement(SubagentBatchCard, {
        renderItemKey: 'subagent-batch-focus',
        batchKey: 'subagent-batch-focus',
        items,
        sessionId: 'session-focus',
        focusClientId: 'sub-2',
        focusRequestKey: '1:sub-2',
        highlightClientId: 'sub-2',
      }),
    );

    expect(container.querySelector('[data-subagent-batch-expanded="true"]')).not.toBeNull();
    const targetCard = container.querySelector('[data-message-client-id="sub-2"]');
    expect(targetCard).not.toBeNull();
    expect(targetCard?.closest('[data-subagent-batch-highlighted="true"]')).not.toBeNull();
  });

  it('surfaces the localized sidebar tab limit toast when opening the panel hits capacity', async () => {
    openSubagentsTabMock.mockClear();
    openSubagentsTabMock.mockRejectedValueOnce(
      new Error('[RIGHT_SIDEBAR_TOO_MANY_TABS] session session-batch already has 20 tabs'),
    );
    const toastError = vi.spyOn(toast, 'error');
    const items = [
      mkItem(1, 'completed'),
      mkItem(2, 'completed'),
      mkItem(3, 'completed'),
      mkItem(4, 'completed'),
    ];
    const { container } = render(
      React.createElement(SessionNavigationModeProvider, {
        mode: 'route-owner',
        sidebarPanelHostSessionId: 'session-batch',
        children: React.createElement(SubagentBatchCard, {
          renderItemKey: 'subagent-batch-cap',
          batchKey: 'subagent-batch-cap',
          items,
          sessionId: 'session-batch',
        }),
      }),
    );

    const panelBtn = container.querySelector<HTMLButtonElement>('[data-subagent-batch-open-panel="true"]');
    expect(panelBtn).not.toBeNull();
    act(() => panelBtn!.click());

    await vi.waitFor(() => {
      expect(toastError).toHaveBeenCalledWith('translated:ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS');
    });
  });
});
