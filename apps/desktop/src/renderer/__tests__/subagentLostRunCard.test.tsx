// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubagentRun, SubagentRunsListResponse } from '@cindy/maker-shared/subagent-workspace';
import { MessageStream } from '@/components/chat/MessageStream';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { useSubagentRunStatuses } from '@/hooks/useSubagentRunStatusIndex';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const ENGINES = [
  ['claude-code', 'Agent'],
  ['codex', 'collab:spawn'],
  ['pi', 'subagent'],
  ['acp', 'acp:subagent'],
] as const;

function messages(toolName: string): ChatMessage[] {
  return [
    { clientId: 'user', role: 'user', content: 'Research', createdAt: '2026-12-28T00:00:00.000Z' },
    {
      clientId: 'spawn', role: 'tool_use', toolUseId: 'spawn', toolName,
      toolInput: { description: 'research' }, content: '', createdAt: '2026-12-28T00:00:01.000Z',
    },
    {
      clientId: 'answer', role: 'assistant', content: 'Done', turnCompleted: true,
      createdAt: '2026-12-28T00:00:09.000Z',
    },
  ];
}

function View({ toolName, streaming, updates }: {
  toolName: string; streaming: boolean; updates?: ReadonlyMap<string, AgentTaskUpdate>;
}) {
  const runs = useSubagentRunStatuses({ sessionId: 's1' });
  return (
    <MemoryRouter><Tooltip.Provider><ConfirmDialogProvider>
      <MessageStream
        sessionId="s1" workingDir="/synthetic" messages={messages(toolName)} historyLoaded
        isSessionStreaming={streaming} isPlanTurnWorking={false}
        taskUpdates={updates}
        subagentRunStatuses={runs.index}
        unrecordedSubagentsStopped={runs.complete && !streaming}
      />
    </ConfirmDialogProvider></Tooltip.Provider></MemoryRouter>
  );
}

function runningRun(partial: Partial<SubagentRun> = {}): SubagentRun {
  return {
    id: 'run', parentSessionId: 's1', provider: 'claude-code', logicalAgentId: 'run',
    parentToolUseId: 'spawn', identityAliases: [], providerRunIds: [], status: 'running',
    capabilities: {} as SubagentRun['capabilities'], startedAt: 1, updatedAt: 1, ...partial,
  };
}

const liveUpdate: AgentTaskUpdate = {
  provider: 'claude-code', taskId: 'agent-1', parentToolUseId: 'spawn', status: 'running',
};

const text = () => document.body.textContent ?? '';
const RUNNING = 'chat.agentTask.status.running';

describe('a Subagent card that never got a result', () => {
  let list: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    list = vi.fn(async (): Promise<SubagentRunsListResponse> => ({ supported: true, runs: [] }));
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: vi.fn(), configurable: true });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('CSS', { escape: (value: string) => value, supports: () => false });
    vi.stubGlobal('electronAPI', {
      onSelectionContextMenuAddToChat: () => () => undefined,
      onWindowFocusChange: () => () => undefined,
      localDb: { subagentRuns: { list, onChanged: () => () => undefined } },
    });
  });
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(ENGINES)('stops showing %s as running once the task ended and no record exists', async (_engine, toolName) => {
    const view = render(<View toolName={toolName} streaming />);
    await waitFor(() => expect(list).toHaveBeenCalled());
    await act(async () => undefined);
    expect(text()).toContain(RUNNING);
    view.rerender(<View toolName={toolName} streaming={false} />);
    await waitFor(() => expect(text()).not.toContain(RUNNING));
  });

  it.each<[string, () => Promise<SubagentRunsListResponse>]>([
    ['the list is still loading', () => new Promise(() => undefined)],
    ['the list could not be read', async () => { throw new Error('db busy'); }],
    ['the list is not available', async () => ({ supported: false, runs: [] })],
    ['the list has more pages than were read', async () => ({ supported: true, runs: [], nextCursor: 'more' })],
    ['its record is running', async () => ({ supported: true, runs: [runningRun()] })],
    ['a running record names no parent call', async () => ({
      supported: true, runs: [runningRun({ parentToolUseId: undefined })],
    })],
  ])('keeps showing it as running when %s', async (_case, read) => {
    list.mockImplementation(read);
    render(<View toolName="Agent" streaming={false} />);
    await waitFor(() => expect(list).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(text()).toContain(RUNNING);
  });

  it('keeps a background Subagent with live progress running after the turn ended', async () => {
    const updates = new Map([['agent-1', liveUpdate], ['spawn', liveUpdate]]);
    render(<View toolName="Agent" streaming={false} updates={updates} />);
    await waitFor(() => expect(list).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(text()).toContain(RUNNING);
  });
});
