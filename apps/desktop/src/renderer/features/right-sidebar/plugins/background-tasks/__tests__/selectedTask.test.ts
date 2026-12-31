import { describe, expect, it } from 'vitest';

import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';
import type { SessionTaskItem } from '../listSessionTasks';
import {
  canLocateBashTaskInSession,
  findUniqueReceiptBashItem,
  resolveSelectedTaskItem,
} from '../selectedTask';

const executorUpdate = (status: AgentTaskUpdate['status']): AgentTaskUpdate => ({
  provider: 'claude-code',
  taskId: 'bash_1',
  status,
  taskType: 'local_bash',
  title: '运行单测',
  description: 'pnpm test',
  ...(status === 'running' ? {} : { summary: 'Exit code 1' }),
});

describe('resolveSelectedTaskItem', () => {
  it('keeps an opened background command after it ends and leaves the list, using its latest update', () => {
    const running = executorUpdate('running');
    const listed: SessionTaskItem = {
      key: 'bash_1', taskId: 'bash_1', kind: 'bash', title: '运行单测', status: 'running',
      provider: 'claude-code', update: running, orderIndex: 3,
    };
    expect(resolveSelectedTaskItem({
      selectedKey: 'bash_1', running: [listed], completed: [], synthetic: null,
      taskUpdates: new Map([['bash_1', running]]),
    })).toBe(listed);

    const failed = executorUpdate('failed');
    const item = resolveSelectedTaskItem({
      selectedKey: 'bash_1', running: [], completed: [], synthetic: null,
      taskUpdates: new Map([['bash_1', failed]]),
    });
    expect(item).toMatchObject({ key: 'bash_1', kind: 'bash', status: 'failed', title: '运行单测', update: failed });
  });

  it('falls back to the focus workflow stand-in and returns nothing for unknown tasks', () => {
    const synthetic: SessionTaskItem = {
      key: 'wf_1', taskId: 'wf_1', kind: 'workflow', title: '', status: 'completed',
      provider: 'claude-code', orderIndex: -1,
    };
    const base = { running: [], completed: [], synthetic, taskUpdates: new Map<string, AgentTaskUpdate>() };
    expect(resolveSelectedTaskItem({ ...base, selectedKey: 'wf_1' })).toBe(synthetic);
    expect(resolveSelectedTaskItem({ ...base, selectedKey: 'gone' })).toBeNull();
    expect(resolveSelectedTaskItem({
      ...base,
      selectedKey: 'agent_1',
      taskUpdates: new Map([['agent_1', { provider: 'claude-code', taskId: 'agent_1', status: 'completed', taskType: 'local_agent' }]]),
    })).toBeNull();
  });

  it('follows an opened launch to its task row only when exactly one background command owns the call', () => {
    const update = executorUpdate('running');
    const owner: SessionTaskItem = {
      key: 'bash_1', taskId: 'bash_1', kind: 'bash', title: '运行单测', status: 'running',
      provider: 'claude-code', toolUseId: 'tu_1', update, orderIndex: 0,
    };
    const base = { selectedKey: 'tu_1', completed: [], synthetic: null, taskUpdates: new Map([['bash_1', update]]) };
    expect(resolveSelectedTaskItem({ ...base, running: [owner] })).toBe(owner);
    expect(resolveSelectedTaskItem({ ...base, running: [owner, { ...owner, key: 'bash_2', taskId: 'bash_2' }] })).toBeNull();
    expect(resolveSelectedTaskItem({ ...base, running: [{ ...owner, toolUseId: 'tu_2' }] })).toBeNull();
    expect(resolveSelectedTaskItem({ ...base, running: [{ ...owner, toolUseId: undefined }] })).toBeNull();
    expect(resolveSelectedTaskItem({ ...base, running: [{ ...owner, kind: 'agent' }] })).toBeNull();
  });

  it('resolves a chat-only bash item by unique launch receipt even when synthetic workflow fallback is present', () => {
    const bashItem: SessionTaskItem = {
      key: 'tu-1',
      kind: 'bash',
      title: 'Run tests',
      status: 'completed',
      provider: 'claude-code',
      toolUseId: 'tu-1',
      orderIndex: 0,
    };
    const synthetic: SessionTaskItem = {
      key: 'job-1',
      taskId: 'job-1',
      kind: 'workflow',
      title: '',
      status: 'completed',
      provider: 'claude-code',
      orderIndex: -1,
    };
    const messages = [
      {
        clientId: 'c1',
        role: 'tool_use',
        content: '',
        toolUseId: 'tu-1',
        toolName: 'Bash',
        toolInput: { command: 'pnpm test', run_in_background: true },
      },
      {
        clientId: 'r1',
        role: 'tool_result',
        toolUseId: 'tu-1',
        content: 'Command running in background with ID: job-1. Output is being written to: /tmp/job-1.output',
      },
    ] as unknown as ChatMessage[];

    expect(
      resolveSelectedTaskItem({
        selectedKey: 'job-1',
        running: [],
        completed: [bashItem],
        synthetic,
        taskUpdates: new Map(),
        messages,
      }),
    ).toEqual({ ...bashItem, taskId: 'job-1' });
    expect(bashItem.taskId).toBeUndefined();
  });

  it('does not match an ambiguous receipt shared by two launches', () => {
    const itemA: SessionTaskItem = {
      key: 'tu-a',
      kind: 'bash',
      title: 'Build',
      status: 'completed',
      provider: 'claude-code',
      toolUseId: 'tu-a',
      orderIndex: 0,
    };
    const itemB: SessionTaskItem = {
      key: 'tu-b',
      kind: 'bash',
      title: 'Test',
      status: 'completed',
      provider: 'claude-code',
      toolUseId: 'tu-b',
      orderIndex: 1,
    };
    const messages = [
      {
        clientId: 'ca',
        role: 'tool_use',
        content: '',
        toolUseId: 'tu-a',
        toolName: 'Bash',
        toolInput: { command: 'build', run_in_background: true },
      },
      {
        clientId: 'ra',
        role: 'tool_result',
        toolUseId: 'tu-a',
        content: 'Command running in background with ID: dup-1. Output is being written to: /tmp/dup-1.output',
      },
      {
        clientId: 'cb',
        role: 'tool_use',
        content: '',
        toolUseId: 'tu-b',
        toolName: 'Bash',
        toolInput: { command: 'test', run_in_background: true },
      },
      {
        clientId: 'rb',
        role: 'tool_result',
        toolUseId: 'tu-b',
        content: 'Command running in background with ID: dup-1. Output is being written to: /tmp/dup-1.output',
      },
    ] as unknown as ChatMessage[];

    expect(findUniqueReceiptBashItem('dup-1', messages, [itemA, itemB])).toBeNull();
  });
});

describe('canLocateBashTaskInSession', () => {
  const bashCall = (
    toolUseId: string,
    extra: Partial<ChatMessage> = {},
  ): ChatMessage =>
    ({
      clientId: `c-${toolUseId}`,
      role: 'tool_use',
      content: '',
      toolUseId,
      toolName: 'Bash',
      toolInput: { command: 'pnpm test', run_in_background: true },
      ...extra,
    }) as unknown as ChatMessage;

  const receipt = (toolUseId: string, taskId: string): ChatMessage =>
    ({
      clientId: `r-${toolUseId}-${taskId}`,
      role: 'tool_result',
      toolUseId,
      content: `Command running in background with ID: ${taskId}. Output is being written to: /tmp/${taskId}.output`,
    }) as unknown as ChatMessage;

  it.each(['running', 'completed', 'failed', 'stopped'] as const)(
    'returns true when taskUpdates contains a %s local_bash record',
    (status) => {
      const update = executorUpdate(status);
      expect(
        canLocateBashTaskInSession({
          taskId: 'bash_1',
          messages: [],
          taskUpdates: new Map([['bash_1', update]]),
          isSessionStreaming: false,
        }),
      ).toBe(true);
    },
  );

  it('returns true when persisted backgroundBashResult matches on history replay', () => {
    expect(
      canLocateBashTaskInSession({
        taskId: 'bash_1',
        messages: [
          bashCall('tu-1', {
            agentTaskStatus: 'failed',
            backgroundBashResult: { taskId: 'bash_1', summary: 'exit code 1' },
          }),
        ],
        taskUpdates: new Map(),
        isSessionStreaming: false,
      }),
    ).toBe(true);
  });

  it('returns true when a unique launch receipt locates the command in chat history', () => {
    expect(
      canLocateBashTaskInSession({
        taskId: 'bash_1',
        messages: [bashCall('tu-1'), receipt('tu-1', 'bash_1')],
        taskUpdates: new Map(),
        isSessionStreaming: false,
      }),
    ).toBe(true);
  });

  it('returns false when background records are cleared and no chat message matches', () => {
    expect(
      canLocateBashTaskInSession({
        taskId: 'bash_1',
        messages: [],
        taskUpdates: new Map(),
        isSessionStreaming: false,
      }),
    ).toBe(false);
  });

  it('returns false when two launches share the same receipt taskId', () => {
    expect(
      canLocateBashTaskInSession({
        taskId: 'bash_1',
        messages: [
          bashCall('tu-1'),
          receipt('tu-1', 'bash_1'),
          bashCall('tu-2'),
          receipt('tu-2', 'bash_1'),
        ],
        taskUpdates: new Map(),
        isSessionStreaming: false,
      }),
    ).toBe(false);
  });

  it('returns false when the launch result is an error with no persisted status or update', () => {
    expect(
      canLocateBashTaskInSession({
        taskId: 'bash_1',
        messages: [
          bashCall('tu-1'),
          receipt('tu-1', 'bash_1'),
          {
            clientId: 'r-err',
            role: 'tool_result',
            toolUseId: 'tu-1',
            content: '<tool_use_error>Command rejected</tool_use_error>',
          } as unknown as ChatMessage,
        ],
        taskUpdates: new Map(),
        isSessionStreaming: false,
      }),
    ).toBe(false);
  });
});
