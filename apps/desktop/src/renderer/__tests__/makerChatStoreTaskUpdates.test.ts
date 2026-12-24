import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'codex',
    remoteHostId: null,
    sdkSessionId: null,
    fastMode: false,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
}));

vi.mock('@/lib/memorySettingsStore', () => ({
  getMakerMemoryEnabled: () => true,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string, images = [], files = []) =>
    JSON.stringify({ text, images, files }),
  ),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

vi.mock('@/lib/makerTransport', () => ({
  makerApiFor: vi.fn(() => ({
    input: {
      stop: vi.fn(async () => ({ queue: [], paused: false })),
      clearSession: vi.fn(async () => ({ queue: [], paused: false })),
    },
    closeSession: vi.fn(async () => undefined),
  })),
  getSessionFor: vi.fn(async () => ({})),
  listMessagesFor: vi.fn(async () => []),
  aroundMessagesFor: vi.fn(async () => []),
  aroundMessagesByClientIdFor: vi.fn(async () => []),
  isRemoteSession: (sessionId: string) => sessionId.startsWith('remote-'),
  isRemoteSessionSticky: (sessionId: string) => sessionId.startsWith('remote-'),
}));

import {
  cancelRemoteOptimisticSendsForDataOwnerBoundary,
  reconcileSessionsAfterDataOwnerRollback,
  EMPTY_SESSION_STATE,
  handleStreamEvent,
  makerChatStore,
  WAKE_BRIDGE_RECONCILE_MS,
} from '@/lib/makerChatStore';
import type { SessionChatState } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';
import { setDataOwnerGeneration, __testing as dataOwnerGenerationTesting } from '@/contexts/dataOwnerGeneration';
import { parseUserContent } from '@/lib/imageRef';
import { resolveUserDisplayText } from '@/components/chat/userMessageDisplayText';
import { buildPluginMessage } from '../../shared/pluginMessage';

describe('makerChatStore IM source projection', () => {
  it('projects dispatch attribution and removes it when an authoritative row is redacted', () => {
    const row: Message = { id: 'route-row', clientId: 'route-client', sessionId: 's1', role: 'user',
      content: 'Continue', toolUseId: null, createdAt: '2026-11-27T00:00:00.000Z',
      agentMeta: { dispatchRoute: { agentKind: 'pi', model: 'same-model', providerId: 'xd', agentDeviceId: null,
        selected: { agentKind: 'codex', model: 'same-model', providerId: 'openai', agentDeviceId: null }, switchError: 'target timeout' } } };
    const [mapped] = makerChatStore.__mapServerMessagesForTest([row]);
    expect(mapped.dispatchRoute).toMatchObject({ agentKind: 'pi', providerId: 'xd',
      selected: { agentKind: 'codex', providerId: 'openai' }, switchError: 'target timeout' });
    const [redacted] = makerChatStore.__mapServerMessagesForTest([{ ...row, agentMeta: null }]);
    expect(makerChatStore.__hydratePersistedMessageForTest(mapped, redacted)).not.toHaveProperty('dispatchRoute');
  });

  it.each(['imSource', 'hookSource'] as const)('projects %s from saved history and displays Feishu text', (field) => {
    const content = '<p>第一段 &amp; 备注</p><p>第二段</p>';
    const source = {
      im: 'feishu', userText: content, contentFormat: 'user-text' as const,
      contextSnapshot: { groupContext: 'background', groupMessageCount: 1 },
    };
    const [mapped] = makerChatStore.__mapServerMessagesForTest([{
      id: 'im-row', clientId: 'im-client', sessionId: 's1', role: 'user',
      content, agentMeta: { [field]: source }, toolUseId: null,
      createdAt: '2026-09-12T00:00:00.000Z',
    } satisfies Message]);
    expect(mapped).toMatchObject({ role: 'user', content, hookSource: source });
    expect(resolveUserDisplayText(mapped)).toBe('第一段 & 备注\n\n第二段');
  });

  it('derives the IM card from a plugin relay without changing relay-free plugin rows', () => {
    const block = '<group_chat_context>\n[群里最近的消息]\n[10:01] Dana: 今天发版吗\n</group_chat_context>\n以上 group_chat_context 标签块内是群聊消息记录。\n\n';
    const plugin = buildPluginMessage('发布时间定了吗？', `[渠道说明] 回复会发回微信群。\n\n${block}`, '附带资料');
    const stored = JSON.stringify({ text: plugin.text, images: [], files: [], pastedTextRanges: plugin.pastedTextRanges });
    const parse = vi.mocked(parseUserContent);
    const original = parse.getMockImplementation()!;
    parse.mockImplementation(((content: string) => {
      const parsed = content.startsWith('{') ? JSON.parse(content) : null;
      return parsed ? { text: parsed.text, images: [], files: [], pastedTextRanges: parsed.pastedTextRanges } : original(content);
    }) as typeof parseUserContent);
    const member = { platform: 'wechat', chatType: 'group', chatName: '产品群', sender: { id: 'wxid_a', name: 'Chris', isOwner: false } };
    const row = (clientId: string, content: string, sourcePlugin: Record<string, unknown>) => ({
      id: clientId, clientId, sessionId: 's1', role: 'user', content, agentMeta: { sourcePlugin },
      toolUseId: null, createdAt: '2026-11-16T00:00:00.000Z',
    }) as unknown as Message;
    try {
      const [relayed, owner, legacy] = makerChatStore.__mapServerMessagesForTest([
        row('relay', stored, { pluginId: 'cindy-wechat-groups', name: '微信群里的 Cindy', relay: member }),
        row('owner', '帮我看下群公告', { pluginId: 'cindy-wechat-groups', relay: { ...member, chatType: 'direct', sender: { ...member.sender, isOwner: true } } }),
        row('legacy', stored, { pluginId: 'cindy-wechat-groups', name: '微信群里的 Cindy' }),
      ]);
      expect(relayed).toMatchObject({ content: plugin.text, sourcePlugin: { pluginId: 'cindy-wechat-groups', relay: member } });
      expect(relayed.hookSource).toEqual({
        im: 'wechat', userText: '发布时间定了吗？', contentFormat: 'user-text',
        contextSnapshot: { groupContext: '[10:01] Dana: 今天发版吗' },
        origin: { chat: { kind: 'group', name: '产品群' }, sender: { id: 'wxid_a', name: 'Chris', isOwner: false } },
      });
      expect(owner.hookSource).toEqual({ im: 'wechat', userText: '帮我看下群公告', contentFormat: 'user-text', contextSnapshot: {} });
      expect(legacy).not.toHaveProperty('hookSource');
      expect(legacy).toMatchObject({ content: plugin.text, pastedTextRanges: plugin.pastedTextRanges,
        sourcePlugin: { pluginId: 'cindy-wechat-groups', name: '微信群里的 Cindy' } });
      expect(legacy.sourcePlugin).not.toHaveProperty('relay');
    } finally {
      parse.mockImplementation(original);
    }
  });
});

describe('makerChatStore agent task updates', () => {
  it('clears the previous ACP summary when the child resumes without a new reply', () => {
    const event = (status: string, summary: string) => ({ sessionId: 's1', type: 'agent_task_update',
      data: { provider: 'acp', taskId: 'child', status, summary } } as CCAgentStreamEvent);
    const initial = { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map() };
    const completed = handleStreamEvent(initial, event('completed', 'old answer'));
    const running = handleStreamEvent(completed, event('running', ''));
    const done = handleStreamEvent(running, event('completed', ''));
    expect(done.taskUpdates?.get('child')?.summary).toBe('');
  });

  it('clears the previous ACP reply when the resumed child omits its summary', () => {
    const event = (status: string, summary?: string): CCAgentStreamEvent => ({
      sessionId: 's1',
      type: 'agent_task_update',
      data: { provider: 'acp', taskId: 'child', status, summary },
    });
    const first = handleStreamEvent(EMPTY_SESSION_STATE, event('completed', 'first'));
    const resumed = handleStreamEvent(first, event('running'));
    const ended = handleStreamEvent(resumed, event('completed'));
    expect(first.taskUpdates?.get('child')?.summary).toBe('first');
    expect(ended.taskUpdates?.get('child')).toMatchObject({ status: 'completed', summary: undefined });
  });

  it('restores an agent task terminal state from persisted tool_use metadata', () => {
    const [mapped] = makerChatStore.__mapServerMessagesForTest([{
      id: 'row-1',
      clientId: 'tool-call-1',
      sessionId: 's1',
      role: 'tool_use',
      content: { toolUseId: 'toolu-1', toolName: 'Agent', input: { prompt: 'Inspect auth' } },
      toolUseId: 'toolu-1',
      agentMeta: { agentTaskStatus: 'failed' },
      createdAt: '2026-08-14T00:00:00.000Z',
    } satisfies Message]);

    expect(mapped).toMatchObject({
      toolUseId: 'toolu-1',
      toolName: 'Agent',
      agentTaskStatus: 'failed',
    });
  });

  it('preserves Pi as the task provider for explicit and source-derived updates', () => {
    const explicit = handleStreamEvent(
      { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map() },
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'pi',
        data: { provider: 'pi', taskId: 'pi-explicit', status: 'running' },
      } as CCAgentStreamEvent,
    );
    const derived = handleStreamEvent(
      explicit,
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'pi',
        data: { taskId: 'pi-derived', status: 'running' },
      } as CCAgentStreamEvent,
    );

    expect(derived.taskUpdates?.get('pi-explicit')?.provider).toBe('pi');
    expect(derived.taskUpdates?.get('pi-derived')?.provider).toBe('pi');
  });

  it('keeps taskId and parentToolUseId aliases synchronized when later updates only carry taskId', () => {
    const started = handleStreamEvent(
      { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map() },
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'claude-code',
        data: {
          provider: 'claude-code',
          taskId: 'task-1',
          parentToolUseId: 'toolu-1',
          status: 'running',
          title: 'Review auth flow',
        },
      } as CCAgentStreamEvent,
    );

    const completed = handleStreamEvent(
      started,
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'claude-code',
        data: {
          provider: 'claude-code',
          taskId: 'task-1',
          status: 'completed',
          summary: 'Auth flow looks correct',
        },
      } as CCAgentStreamEvent,
    );

    const byTask = completed.taskUpdates?.get('task-1');
    const byParent = completed.taskUpdates?.get('toolu-1');
    expect(byTask).toBe(byParent);
    expect(byTask).toMatchObject({
      taskId: 'task-1',
      parentToolUseId: 'toolu-1',
      status: 'completed',
      title: 'Review auth flow',
      summary: 'Auth flow looks correct',
    });
  });

  it('keeps the authoritative resolved model across task id aliasing and later progress updates', () => {
    const resolved = handleStreamEvent(
      { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map() },
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'claude-code',
        data: {
          provider: 'claude-code',
          taskId: 'agent-a',
          parentToolUseId: 'toolu-1',
          status: 'running',
          model: 'codex/gpt-5.6-sol',
        },
      } as CCAgentStreamEvent,
    );
    const started = handleStreamEvent(
      resolved,
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'claude-code',
        data: {
          provider: 'claude-code',
          taskId: 'task-1',
          parentToolUseId: 'toolu-1',
          status: 'running',
          title: 'Math quiz agent A',
        },
      } as CCAgentStreamEvent,
    );
    const completed = handleStreamEvent(
      started,
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'claude-code',
        data: {
          provider: 'claude-code',
          taskId: 'task-1',
          status: 'completed',
        },
      } as CCAgentStreamEvent,
    );

    expect(completed.taskUpdates?.get('toolu-1')).toMatchObject({
      taskId: 'task-1',
      status: 'completed',
      model: 'codex/gpt-5.6-sol',
      title: 'Math quiz agent A',
    });
  });

  it('clears a stale model when Codex aggregate evidence becomes ambiguous', () => {
    const resolved = handleStreamEvent(
      { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map() },
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'codex',
        data: {
          provider: 'codex',
          taskId: 'codex-task-1',
          status: 'running',
          model: 'codex/gpt-5.5',
        },
      } as CCAgentStreamEvent,
    );
    const cleared = handleStreamEvent(
      resolved,
      {
        sessionId: 's1',
        type: 'agent_task_update',
        source: 'codex',
        data: {
          provider: 'codex',
          taskId: 'codex-task-1',
          status: 'running',
          model: null,
        },
      } as CCAgentStreamEvent,
    );

    expect(cleared.taskUpdates?.get('codex-task-1')?.model).toBeNull();
  });
});

function baseState(overrides?: Partial<SessionChatState>): SessionChatState {
  return { ...EMPTY_SESSION_STATE, messages: [], taskUpdates: new Map(), ...overrides };
}

function taskEvent(
  data: Record<string, unknown>,
): CCAgentStreamEvent {
  return {
    sessionId: 's1',
    type: 'agent_task_update',
    source: 'claude-code',
    data: { provider: 'claude-code', ...data },
  } as CCAgentStreamEvent;
}

describe('pendingTaskWake (唤醒桥接标记)', () => {
  it('local_agent 在 turn 空窗内 completed → 置位;taskType 从 task_started 保留', () => {
    const started = handleStreamEvent(
      baseState(),
      taskEvent({ taskId: 'task-1', status: 'running', taskType: 'local_agent' }),
    );
    expect(started.pendingTaskWake).toBe(0);

    const completed = handleStreamEvent(
      started,
      taskEvent({ taskId: 'task-1', status: 'completed' }),
    );
    expect(completed.taskUpdates?.get('task-1')?.taskType).toBe('local_agent');
    expect(completed.pendingTaskWake).toBe(1);
  });

  it('failed 同样置位(SDK 对失败任务也会 wake)', () => {
    const started = handleStreamEvent(
      baseState(),
      taskEvent({ taskId: 'task-1', status: 'running', taskType: 'local_workflow' }),
    );
    const failed = handleStreamEvent(started, taskEvent({ taskId: 'task-1', status: 'failed' }));
    expect(failed.pendingTaskWake).toBe(1);
  });

  it('stopped(interrupt 杀掉)不置位——不会有 wake turn 跟进', () => {
    const started = handleStreamEvent(
      baseState(),
      taskEvent({ taskId: 'task-1', status: 'running', taskType: 'local_agent' }),
    );
    const stopped = handleStreamEvent(started, taskEvent({ taskId: 'task-1', status: 'stopped' }));
    expect(stopped.pendingTaskWake).toBe(0);
  });

  it('local_bash(后台 shell,可能长驻)不参与唤醒桥接', () => {
    const started = handleStreamEvent(
      baseState(),
      taskEvent({ taskId: 'bash-1', status: 'running', taskType: 'local_bash' }),
    );
    const completed = handleStreamEvent(started, taskEvent({ taskId: 'bash-1', status: 'completed' }));
    expect(completed.pendingTaskWake).toBe(0);
  });

  it('turn 还在跑时任务 completed 也置位——唤醒桥接不受主 turn 状态影响', () => {
    const running = baseState({
      agentStatus: { ...EMPTY_SESSION_STATE.agentStatus, isRunning: true },
    });
    const started = handleStreamEvent(
      running,
      taskEvent({ taskId: 'task-1', status: 'running', taskType: 'local_agent' }),
    );
    const completed = handleStreamEvent(started, taskEvent({ taskId: 'task-1', status: 'completed' }));
    expect(completed.pendingTaskWake).toBe(1);
  });

  it('缺失 taskType(白名单外)不置位——宁可少转不可多转', () => {
    const started = handleStreamEvent(baseState(), taskEvent({ taskId: 'task-1', status: 'running' }));
    const completed = handleStreamEvent(started, taskEvent({ taskId: 'task-1', status: 'completed' }));
    expect(completed.pendingTaskWake).toBe(0);
  });
});

describe('agent_task_update workflowProgress', () => {
  it('第一帧带 workflowProgress、第二帧不带(节流)→ store 保留上一帧的树', () => {
    const first = handleStreamEvent(
      baseState(),
      taskEvent({
        taskId: 'wf-1',
        status: 'running',
        taskType: 'local_workflow',
        workflowProgress: [
          { type: 'workflow_phase', index: 0, title: 'Phase A' },
          { type: 'workflow_agent', index: 1, label: 'worker-a', state: 'progress' },
        ],
      }),
    );
    expect(first.taskUpdates?.get('wf-1')?.workflowProgress).toHaveLength(2);

    const second = handleStreamEvent(
      first,
      taskEvent({ taskId: 'wf-1', status: 'running', lastToolName: 'Bash' }),
    );
    const task = second.taskUpdates?.get('wf-1');
    expect(task?.lastToolName).toBe('Bash');
    expect(task?.workflowProgress).toEqual([
      { type: 'workflow_phase', index: 0, title: 'Phase A' },
      { type: 'workflow_agent', index: 1, label: 'worker-a', state: 'progress' },
    ]);
  });

  it('坏条目在入口被收窄:词表外 type / 非有限 index 丢弃,超长 lastToolSummary 截断', () => {
    const state = handleStreamEvent(
      baseState(),
      taskEvent({
        taskId: 'wf-2',
        status: 'running',
        taskType: 'local_workflow',
        workflowProgress: [
          null,
          { type: 'workflow_step', index: 0 },
          { type: 'workflow_agent', index: Number.NaN },
          { type: 'workflow_agent', index: 0, label: 'ok', lastToolSummary: 'S'.repeat(500) },
        ],
      }),
    );
    const entries = state.taskUpdates?.get('wf-2')?.workflowProgress;
    expect(entries).toHaveLength(1);
    expect(entries?.[0]).toMatchObject({ type: 'workflow_agent', index: 0, label: 'ok' });
    expect(entries?.[0]?.lastToolSummary).toHaveLength(160);
    expect(entries?.[0]?.lastToolSummary?.endsWith('…')).toBe(true);
  });
});

describe('getRunningSnapshot pending request identity', () => {
  it('publishes a replacement request even while the session remains pending', () => {
    const sessionId = 'pending-request-identity';
    const ask = (requestId: string): void => {
      makerChatStore.__applyStreamEventForTest(sessionId, {
        sessionId,
        type: 'ask_user_question',
        source: 'codex',
        data: { requestId, questions: [] },
      } as CCAgentStreamEvent);
    };
    try {
      ask('first');
      const first = makerChatStore.getRunningSnapshot();
      expect(first.get(sessionId)?.pendingRequestKeys).toEqual(['ask:first']);
      expect(makerChatStore.getRunningSnapshot()).toBe(first);

      ask('second');
      const second = makerChatStore.getRunningSnapshot();
      expect(second).not.toBe(first);
      expect(second.get(sessionId)?.pendingRequestKeys).toEqual(['ask:second']);
      expect(second.get(sessionId)?.hasPendingAskUser).toBe(true);
    } finally {
      makerChatStore.purgeSession(sessionId);
    }
  });

  it('publishes a new handoff step without a pending-state transition', () => {
    const sessionId = 'pending-handoff-step';
    const handoff = (stepNumber: number, revision: number, phase: 'ready' | 'finishing' = 'ready'): void => {
      makerChatStore.__applyInputHandoffRequestForTest(sessionId, {
        kind: 'input_handoff', requestId: 'same-request', revision,
        phase, purpose: 'Sign in', source: { app: 'Test' },
        stepNumber, controls: phase === 'ready'
          ? [{ id: 'email', kind: 'text', label: 'Email', contentType: 'email' }]
          : [],
      });
    };
    try {
      handoff(1, 1);
      const first = makerChatStore.getRunningSnapshot();
      expect(first.get(sessionId)?.pendingRequestKeys).toEqual(['handoff:same-request:1']);
      expect(first.get(sessionId)?.hasActionableInputHandoff).toBe(true);

      handoff(1, 2);
      expect(makerChatStore.getRunningSnapshot()).toBe(first);

      handoff(2, 3, 'finishing');
      const second = makerChatStore.getRunningSnapshot();
      expect(second).not.toBe(first);
      expect(second.get(sessionId)?.hasPendingInputHandoff).toBe(true);
      expect(second.get(sessionId)?.hasActionableInputHandoff).toBe(false);
      expect(second.get(sessionId)?.pendingRequestKeys).toEqual(['handoff:same-request:2']);

      handoff(2, 4);
      const third = makerChatStore.getRunningSnapshot();
      expect(third).not.toBe(second);
      expect(third.get(sessionId)?.hasActionableInputHandoff).toBe(true);
      expect(third.get(sessionId)?.pendingRequestKeys).toEqual(['handoff:same-request:2']);
    } finally {
      makerChatStore.purgeSession(sessionId);
    }
  });
});

describe('getRunningSnapshot 后台 subagent 折算(真 store)', () => {
  const statusUpdate = (
    sessionId: string,
    isRunning: boolean,
    status = isRunning ? 'Generating...' : 'Done',
  ): CCAgentStatusUpdate => ({
    sessionId,
    status,
    tokenUsage: 0,
    costUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    isRunning,
  });

  const applyTask = (sessionId: string, data: Record<string, unknown>): void => {
    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId,
      type: 'agent_task_update',
      source: 'claude-code',
      data: { provider: 'claude-code', ...data },
    } as CCAgentStreamEvent);
  };

  const flushStopTransition = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 1));

  it('主 turn 结束但 subagent 还在跑 → 快照保持 running;完成→桥接→wake turn→最终 Done 才转 stopped', async () => {
    const sid = `wake-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      applyTask(sid, { taskId: 't1', status: 'completed' });
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('wake 任务在发出 isRunning:true 前就失败 → pendingTaskWake 清除,会话不永久转圈', async () => {
    const sid = `wake-fail-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      applyTask(sid, { taskId: 't1', status: 'completed' });
      const stateAfterWake = makerChatStore.getSnapshot(sid);
      expect(stateAfterWake.pendingTaskWake).toBe(1);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));
      const stateAfterFailure = makerChatStore.getSnapshot(sid);
      expect(stateAfterFailure.pendingTaskWake).toBe(0);

      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('wake 任务在主 turn 内终态 → 中间 status 提前翻 false + 主 turn Done 不误清桥接', async () => {
    const sid = `wake-midturn-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });

      applyTask(sid, { taskId: 't1', status: 'completed' });
      const midTurn = makerChatStore.getSnapshot(sid);
      expect(midTurn.pendingTaskWake).toBe(1);
      expect(midTurn.pendingTaskWakeDuringTurn).toBe(1);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Stopped'));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(1);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));
      const afterMainDone = makerChatStore.getSnapshot(sid);
      expect(afterMainDone.pendingTaskWake).toBe(1);
      expect(afterMainDone.pendingTaskWakeDuringTurn).toBe(0);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(0);
      expect(makerChatStore.getSnapshot(sid).pendingTaskWakeDuringTurn).toBe(0);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('wake 任务在 pre-Done 空闲后终态 → 主轮 Done 仍不清桥接（跨主 turn 标记覆盖 pre-Done idle）', async () => {
    const sid = `wake-predone-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Stopped'));
      applyTask(sid, { taskId: 't1', status: 'completed' });
      const predone = makerChatStore.getSnapshot(sid);
      expect(predone.pendingTaskWake).toBe(1);
      expect(predone.pendingTaskWakeDuringTurn).toBe(1);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));
      const afterMainDone = makerChatStore.getSnapshot(sid);
      expect(afterMainDone.pendingTaskWake).toBe(1);
      expect(afterMainDone.pendingTaskWakeDuringTurn).toBe(0);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(0);
      expect(makerChatStore.getSnapshot(sid).pendingTaskWakeDuringTurn).toBe(0);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('wake 任务在主 turn 内终态、随后 wake turn 未启动即失败 → 主轮 Done 退休标记后桥接仍能清除', async () => {
    const sid = `wake-midturn-fail-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });

      applyTask(sid, { taskId: 't1', status: 'completed' });
      expect(makerChatStore.getSnapshot(sid).pendingTaskWakeDuringTurn).toBe(1);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Stopped'));
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));
      const afterMainDone = makerChatStore.getSnapshot(sid);
      expect(afterMainDone.pendingTaskWake).toBe(1);
      expect(afterMainDone.pendingTaskWakeDuringTurn).toBe(0);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));
      const afterWakeFail = makerChatStore.getSnapshot(sid);
      expect(afterWakeFail.pendingTaskWake).toBe(0);
      expect(afterWakeFail.pendingTaskWakeDuringTurn).toBe(0);

      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('唤醒桥接超时对账:wake turn 永不启动时清桥接收口,不再永久转圈', async () => {
    const sid = `wake-reconcile-${Math.random().toString(36).slice(2, 8)}`;
    vi.useFakeTimers();
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      applyTask(sid, { taskId: 't1', status: 'completed' });
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(1);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));
      const afterMainDone = makerChatStore.getSnapshot(sid);
      expect(afterMainDone.pendingTaskWake).toBe(1);
      expect(afterMainDone.pendingTaskWakeDuringTurn).toBe(0);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      await vi.advanceTimersByTimeAsync(WAKE_BRIDGE_RECONCILE_MS - 1);
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(1);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      await vi.advanceTimersByTimeAsync(2_000);
      const afterReconcile = makerChatStore.getSnapshot(sid);
      expect(afterReconcile.pendingTaskWake).toBe(0);
      expect(afterReconcile.pendingTaskWakeDuringTurn).toBe(0);
      expect(afterReconcile.pendingTaskWakeStarted).toBe(false);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning ?? false).toBe(false);
    } finally {
      await vi.advanceTimersByTimeAsync(10).catch(() => undefined);
      vi.useRealTimers();
      makerChatStore.purgeSession(sid);
    }
  });

  it('唤醒桥接超时对账:宽限期内 wake turn 启动 → 定时器解除,不误伤健康路径', async () => {
    const sid = `wake-reconcile-ok-${Math.random().toString(36).slice(2, 8)}`;
    vi.useFakeTimers();
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      applyTask(sid, { taskId: 't1', status: 'completed' });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(1);

      await vi.advanceTimersByTimeAsync(5_000);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(0);

      await vi.advanceTimersByTimeAsync(WAKE_BRIDGE_RECONCILE_MS * 2);
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(0);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);
    } finally {
      await vi.advanceTimersByTimeAsync(10).catch(() => undefined);
      vi.useRealTimers();
      makerChatStore.purgeSession(sid);
    }
  });

  it('LRU 降级/重开后重建的 running wake 任务终态 → 不误标跨主 turn,wake 失败仍能清桥接', async () => {
    const sid = `wake-lru-${Math.random().toString(36).slice(2, 8)}`;
    try {
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      applyTask(sid, { taskId: 't1', status: 'completed' });
      const recreated = makerChatStore.getSnapshot(sid);
      expect(recreated.pendingTaskWake).toBe(1);
      expect(recreated.pendingTaskWakeDuringTurn).toBe(0);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));
      const afterWakeFail = makerChatStore.getSnapshot(sid);
      expect(afterWakeFail.pendingTaskWake).toBe(0);
      expect(afterWakeFail.pendingTaskWakeDuringTurn).toBe(0);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('wake 任务终态帧在 wake turn 已启动后重放 → 不误标跨主 turn、会话不永久转圈', async () => {
    const sid = `wake-replay-${Math.random().toString(36).slice(2, 8)}`;
    try {
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      applyTask(sid, { taskId: 't1', status: 'completed' });
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(1);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(0);
      expect(makerChatStore.getSnapshot(sid).pendingTaskWakeDuringTurn).toBe(0);

      applyTask(sid, { taskId: 't1', status: 'completed' });
      const replayed = makerChatStore.getSnapshot(sid);
      expect(replayed.pendingTaskWake).toBe(0);
      expect(replayed.pendingTaskWakeDuringTurn).toBe(0);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false, 'Done'));
      const afterDone = makerChatStore.getSnapshot(sid);
      expect(afterDone.pendingTaskWake).toBe(0);
      expect(afterDone.pendingTaskWakeDuringTurn).toBe(0);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('local_bash 后台任务不折算:主 turn 结束即 stopped(dev server 不永转)', async () => {
    const sid = `bash-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 'b1', status: 'running', taskType: 'local_bash' });
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('stopSession 把 wake 型 running 任务标 stopped、快照回落;非 wake 任务(bash)不动', async () => {
    const sid = `stop-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      applyTask(sid, { taskId: 'b1', status: 'running', taskType: 'local_bash' });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);

      makerChatStore.stopSession(sid);
      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
      const tasks = makerChatStore.getSnapshot(sid).taskUpdates;
      expect(tasks?.get('t1')?.status).toBe('stopped');
      expect(tasks?.get('b1')?.status).toBe('running');
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('远程(device-link)会话豁免折算:主 turn 结束即 stopped,不受后台任务影响', async () => {
    const sid = `remote-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('远程会话的后台任务残留在离开五分钟后仍按旧兜底清空,本机会话不受影响', () => {
    vi.useFakeTimers();
    const remote = `remote-heal-${Math.random().toString(36).slice(2, 8)}`;
    const local = `local-heal-${Math.random().toString(36).slice(2, 8)}`;
    try {
      for (const sid of [remote, local]) {
        makerChatStore.enterView(sid)();
        applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
        makerChatStore.insertSystemCard(sid, 'status', { label: sid });
      }
      vi.advanceTimersByTime(4 * 60_000 + 30_000);
      expect(makerChatStore.getSnapshot(remote).taskUpdates?.size).toBeGreaterThan(0);
      vi.advanceTimersByTime(60_000);
      expect(makerChatStore.getSnapshot(remote).taskUpdates?.size ?? 0).toBe(0);
      expect(makerChatStore.getSnapshot(remote).messages).toHaveLength(0);
      expect(makerChatStore.getSnapshot(local).messages).toHaveLength(1);
      expect(makerChatStore.getSnapshot(local).taskUpdates?.get('t1')?.status).toBe('running');
    } finally {
      makerChatStore.purgeSession(remote);
      makerChatStore.purgeSession(local);
      vi.useRealTimers();
    }
  });

  it('codex 会话的 agent_task_update 不参与折算(provider gate)', async () => {
    const sid = `codex-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      makerChatStore.__applyStreamEventForTest(sid, {
        sessionId: sid,
        type: 'agent_task_update',
        source: 'codex',
        data: { provider: 'codex', taskId: 'c1', status: 'running', taskType: 'local_agent' },
      } as CCAgentStreamEvent);
      expect(makerChatStore.getRunningSnapshot().get(sid)?.isRunning).toBe(true);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const transition = makerChatStore.getRunningSnapshot().get(sid);
      expect(transition?.isRunning).toBe(false);
      await flushStopTransition();
      expect(makerChatStore.getRunningSnapshot().has(sid)).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('契约:两次 notify 之间连续读取返回同一引用,transition 不被读取消费', async () => {
    const sid = `contract-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      const running1 = makerChatStore.getRunningSnapshot();
      const running2 = makerChatStore.getRunningSnapshot();
      expect(running2).toBe(running1);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const gen1 = makerChatStore.getRunningSnapshot();
      const gen2 = makerChatStore.getRunningSnapshot();
      const gen3 = makerChatStore.getRunningSnapshot();
      expect(gen2).toBe(gen1);
      expect(gen3).toBe(gen1);
      expect(gen1.get(sid)?.isRunning).toBe(false);

      await flushStopTransition();
      const cleared1 = makerChatStore.getRunningSnapshot();
      const cleared2 = makerChatStore.getRunningSnapshot();
      expect(cleared1.has(sid)).toBe(false);
      expect(cleared2).toBe(cleared1);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('seedBackgroundTaskSnapshots 保留 Pi provider,不把持久子会话标成 Claude', () => {
    const sid = `seed-pi-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.seedBackgroundTaskSnapshots(sid, [
        {
          taskId: 'pi-run-1',
          taskType: 'pi_subagent',
          toolUseId: 'pi-run-1',
          title: 'Inspect auth',
          provider: 'pi',
        },
      ]);
      const update = makerChatStore.getSnapshot(sid).taskUpdates?.get('pi-run-1');
      expect(update?.provider).toBe('pi');
      expect(update?.taskType).toBe('pi_subagent');
      expect(update?.status).toBe('running');
      expect(update?.title).toBe('Inspect auth');
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('seedBackgroundTaskSnapshots 只补未见过的任务,绝不复活已终态条目', () => {
    const sid = `seed-${Math.random().toString(36).slice(2, 8)}`;
    try {
      applyTask(sid, { taskId: 'b1', status: 'running', taskType: 'local_bash' });
      applyTask(sid, { taskId: 'b1', status: 'completed' });

      makerChatStore.seedBackgroundTaskSnapshots(sid, [
        { taskId: 'b1', taskType: 'local_bash', title: 'stale snapshot' },
        { taskId: 'b2', taskType: 'local_bash', toolUseId: 'tu-b2', title: 'pnpm test:unit' },
      ]);

      const tasks = makerChatStore.getSnapshot(sid).taskUpdates;
      expect(tasks?.get('b1')?.status).toBe('completed');
      expect(tasks?.get('b2')?.status).toBe('running');
      expect(tasks?.get('b2')?.taskType).toBe('local_bash');
      expect(tasks?.get('b2')?.title).toBe('pnpm test:unit');
      expect(tasks?.get('tu-b2')?.taskId).toBe('b2');
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('seedBackgroundTaskSnapshots 按 toolUseId 命中已存在条目时同样跳过', () => {
    const sid = `seed2-${Math.random().toString(36).slice(2, 8)}`;
    try {
      applyTask(sid, {
        taskId: 'b1',
        parentToolUseId: 'tu-b1',
        status: 'stopped',
        taskType: 'local_bash',
      });
      makerChatStore.seedBackgroundTaskSnapshots(sid, [
        { taskId: 'b1-renamed', toolUseId: 'tu-b1', taskType: 'local_bash' },
      ]);
      const tasks = makerChatStore.getSnapshot(sid).taskUpdates;
      expect(tasks?.get('tu-b1')?.status).toBe('stopped');
      expect(tasks?.has('b1-renamed')).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('account teardown reuses the Stop/closed finalizer and does not revive on A→B→A', () => {
    const sid = `account-boundary-${Math.random().toString(36).slice(2, 8)}`;
    const remoteSid = 'remote-account-boundary-' + Math.random().toString(36).slice(2, 8);
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      const autoResume = {
        clientId: 'auto-resume-owner-finalize',
        text: '',
        persistedContent: '',
        model: 'model',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '',
        autoResume: true,
        chatMessage: { clientId: 'auto-resume-owner-finalize', role: 'user' as const, content: '' },
        createOpts: { agentKind: 'codex' as const, workingDir: '', model: 'model' },
      };
      const queuedByUser = {
        ...autoResume,
        clientId: 'user-queued-owner-finalize',
        autoResume: false,
        chatMessage: { clientId: 'user-queued-owner-finalize', role: 'user' as const, content: '' },
      };
      makerChatStore.__applyInputProjectionForTest({
        sessionId: sid,
        pendingQueue: [autoResume, queuedByUser],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        error: null,
        recovery: null,
        errorRetryText: null,
        credentialSwitchWait: null,
        continuationInFlightClientId: 'manual-continuation',
        continuationTurnClientId: 'manual-continuation-turn',
      });
      makerChatStore.__applyStatusUpdateForTest(remoteSid, statusUpdate(remoteSid, true));
      applyTask(remoteSid, { taskId: 'remote-t1', status: 'running', taskType: 'local_agent' });
      expect(makerChatStore.getSnapshot(sid).agentStatus.startedAt).toBeTruthy();

      setDataOwnerGeneration(null, 2);
      cancelRemoteOptimisticSendsForDataOwnerBoundary({ finalizeSessions: false });
      let state = makerChatStore.getSnapshot(sid);
      expect(state.agentStatus.isRunning).toBe(true);
      expect(state.agentStatus.startedAt).toBeTruthy();
      expect(makerChatStore.getSnapshot(remoteSid).agentStatus.isRunning).toBe(true);
      setDataOwnerGeneration('account-a', 3);

      setDataOwnerGeneration(null, 4);
      cancelRemoteOptimisticSendsForDataOwnerBoundary({ finalizeSessions: false });
      setDataOwnerGeneration('account-b', 5);
      cancelRemoteOptimisticSendsForDataOwnerBoundary();
      state = makerChatStore.getSnapshot(sid);
      expect(state.agentStatus.isRunning).toBe(false);
      expect(state.agentStatus.startedAt).toBeNull();
      expect(state.taskUpdates?.get('t1')?.status).toBe('stopped');
      expect(state.pendingQueue.map((item) => item.clientId)).toEqual([
        'user-queued-owner-finalize',
      ]);
      expect(state.continuationInFlightClientId).toBeNull();
      expect(state.continuationTurnClientId).toBeNull();
      expect(state.continuationInFlightProjectionCapability).toBe('unknown');
      expect(makerChatStore.getSnapshot(remoteSid).agentStatus.isRunning).toBe(true);

      setDataOwnerGeneration(null, 6);
      cancelRemoteOptimisticSendsForDataOwnerBoundary({ finalizeSessions: false });
      setDataOwnerGeneration('account-a', 7);
      state = makerChatStore.getSnapshot(sid);
      expect(state.agentStatus.isRunning).toBe(false);
      expect(state.agentStatus.startedAt).toBeNull();
    } finally {
      makerChatStore.purgeSession(sid);
      makerChatStore.purgeSession(remoteSid);
      dataOwnerGenerationTesting.reset();
    }
  });

  it('rollback reconciliation finalizes only sessions absent from Main after teardown', async () => {
    const sid = 'rollback-reconcile-' + Math.random().toString(36).slice(2, 8);
    const remoteSid = 'remote-rollback-reconcile-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      makerChatStore.__applyStatusUpdateForTest(remoteSid, statusUpdate(remoteSid, true));
      applyTask(remoteSid, { taskId: 'remote-t1', status: 'running', taskType: 'local_agent' });
      let resolveListActive!: (value: unknown[]) => void;
      let listActiveCalls = 0;
      const listActive = vi.fn(() => {
        listActiveCalls += 1;
        return listActiveCalls === 1
          ? new Promise<unknown[]>((resolve) => { resolveListActive = resolve; })
          : Promise.resolve([]);
      });
      globalWindow.window = {
        electronAPI: { maker: { listActive } },
      } as typeof globalWindow.window;

      const reconciliation = reconcileSessionsAfterDataOwnerRollback();
      await Promise.resolve();
      makerChatStore.setContextWindow(sid, 1234);
      resolveListActive([]);
      await reconciliation;
      expect(makerChatStore.getSnapshot(sid).agentStatus.isRunning).toBe(false);
      expect(makerChatStore.getSnapshot(sid).taskUpdates?.get('t1')?.status).toBe('stopped');
      expect(makerChatStore.getSnapshot(remoteSid).agentStatus.isRunning).toBe(true);
    } finally {
      makerChatStore.purgeSession(sid);
      makerChatStore.purgeSession(remoteSid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('session closed 兜底(finalizeStuckRemoteTurn → forceFinalize):running 任务全收口、桥接清零', () => {
    const sid = `remote-closed-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      applyTask(sid, { taskId: 'b1', status: 'running', taskType: 'local_bash' });

      makerChatStore.finalizeStuckRemoteTurn(sid);
      const state = makerChatStore.getSnapshot(sid);
      expect(state.taskUpdates?.get('t1')?.status).toBe('stopped');
      expect(state.taskUpdates?.get('b1')?.status).toBe('stopped');
      expect(state.pendingTaskWake).toBe(0);
      expect(state.agentStatus.isRunning).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('多任务并发:两个 wake 终态累加为 2,每个 turn start 消费 1', async () => {
    const sid = `multi-wake-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      applyTask(sid, { taskId: 't1', status: 'completed' });
      applyTask(sid, { taskId: 't2', status: 'running', taskType: 'local_workflow' });
      applyTask(sid, { taskId: 't2', status: 'completed' });
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(2);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(1);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(1);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(0);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('多任务并发:SDK 在 Done 之前推送中间 isRunning=false → 不重复消费桥接', async () => {
    const sid = `multi-wake-intermediate-${Math.random().toString(36).slice(2, 8)}`;
    try {
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      applyTask(sid, { taskId: 't1', status: 'running', taskType: 'local_agent' });
      applyTask(sid, { taskId: 't1', status: 'completed' });
      applyTask(sid, { taskId: 't2', status: 'running', taskType: 'local_workflow' });
      applyTask(sid, { taskId: 't2', status: 'completed' });
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(2);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(1);
      expect(makerChatStore.getSnapshot(sid).pendingTaskWakeStarted).toBe(true);

      makerChatStore.__applyStatusUpdateForTest(sid, {
        sessionId: sid,
        status: 'Generating...',
        tokenUsage: 0,
        costUsd: 0,
        contextTokens: 0,
        contextWindow: 0,
        isRunning: false,
      });

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(1);
      expect(makerChatStore.getSnapshot(sid).pendingTaskWakeStarted).toBe(false);

      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      expect(makerChatStore.getSnapshot(sid).pendingTaskWake).toBe(0);
    } finally {
      makerChatStore.purgeSession(sid);
    }
  });

  it('rollback reconciliation preserves local wake work on an idle Main session', async () => {
    const sid = 'rollback-idle-wake-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 'wake-1', status: 'running', taskType: 'local_agent' });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      expect(makerChatStore.getSnapshot(sid).agentStatus.isRunning).toBe(false);

      globalWindow.window = {
        electronAPI: {
          maker: {
            listActive: vi.fn(async () => [
              { sessionId: sid, agentKind: 'codex', isTurnRunning: false },
            ]),
          },
        },
      } as typeof globalWindow.window;

      await reconcileSessionsAfterDataOwnerRollback();
      const state = makerChatStore.getSnapshot(sid);
      expect(state.agentStatus.isRunning).toBe(false);
      expect(state.taskUpdates?.get('wake-1')?.status).toBe('running');
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('rollback reconciliation preserves non-wake background work on an idle Main session', async () => {
    const sid = 'rollback-idle-bash-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, { taskId: 'bash-1', status: 'running', taskType: 'local_bash' });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));

      globalWindow.window = {
        electronAPI: {
          maker: {
            listActive: vi.fn(async () => [
              { sessionId: sid, agentKind: 'codex', isTurnRunning: false },
            ]),
          },
        },
      } as typeof globalWindow.window;

      await reconcileSessionsAfterDataOwnerRollback();
      expect(makerChatStore.getSnapshot(sid).taskUpdates?.get('bash-1')?.status).toBe('running');
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('rollback reconciliation preserves an automatic-resume item during backoff', async () => {
    const sid = 'rollback-auto-resume-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      const clientId = 'auto-resume-backoff';
      const queuedAutoResume = {
        clientId,
        text: '',
        persistedContent: '',
        model: 'model',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '',
        autoResume: true,
        chatMessage: { clientId, role: 'user' as const, content: '' },
        createOpts: { agentKind: 'codex' as const, workingDir: '', model: 'model' },
      };
      makerChatStore.__applyInputProjectionForTest({
        sessionId: sid,
        pendingQueue: [queuedAutoResume],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        error: null,
        recovery: null,
        errorRetryText: null,
        credentialSwitchWait: null,
      });

      globalWindow.window = {
        electronAPI: {
          maker: {
            listActive: vi.fn(async () => [
              { sessionId: sid, agentKind: 'codex', isTurnRunning: false },
            ]),
          },
        },
      } as typeof globalWindow.window;

      await reconcileSessionsAfterDataOwnerRollback();
      const state = makerChatStore.getSnapshot(sid);
      expect(state.pendingQueue.some((item) => item.clientId === clientId)).toBe(true);
      expect(state.agentStatus.isRunning).toBe(false);
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('owner finalization clears a queued input recovery marker', async () => {
    const sid = 'rollback-queued-recovery-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyInputProjectionForTest({
        sessionId: sid,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: true,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        error: null,
        recovery: { kind: 'queue-head', clientId: 'recovery-1' },
        errorRetryText: null,
        credentialSwitchWait: null,
      });

      globalWindow.window = {
        electronAPI: {
          maker: {
            listActive: vi.fn(async () => [
              { sessionId: sid, agentKind: 'codex', isTurnRunning: false },
            ]),
          },
        },
      } as typeof globalWindow.window;

      await reconcileSessionsAfterDataOwnerRollback();
      expect(makerChatStore.getSnapshot(sid).inputRecovery).toBeNull();
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('does not finalize a replacement session created while Main is queried', async () => {
    const sid = 'rollback-replaced-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      let resolveListActive!: (value: unknown[]) => void;
      globalWindow.window = {
        electronAPI: {
          maker: {
            listActive: vi.fn(
              () => new Promise<unknown[]>((resolve) => { resolveListActive = resolve; }),
            ),
          },
        },
      } as typeof globalWindow.window;

      const reconciliation = reconcileSessionsAfterDataOwnerRollback();
      await Promise.resolve();
      makerChatStore.purgeSession(sid);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      resolveListActive([]);
      await reconciliation;

      const replacement = makerChatStore.getSnapshot(sid);
      expect(replacement.agentStatus.isRunning).toBe(false);
      expect(replacement.taskUpdates?.size ?? 0).toBe(0);
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('rechecks Main before finalizing a same-session replacement turn', async () => {
    const sid = 'rollback-same-session-replaced-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      let resolveFirst!: (value: unknown[]) => void;
      let listActiveCalls = 0;
      const listActive = vi.fn(() => {
        listActiveCalls += 1;
        if (listActiveCalls === 1) {
          return new Promise<unknown[]>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve([{ sessionId: sid, agentKind: 'codex', isTurnRunning: true }]);
      });
      globalWindow.window = {
        electronAPI: { maker: { listActive } },
      } as typeof globalWindow.window;

      const reconciliation = reconcileSessionsAfterDataOwnerRollback();
      await Promise.resolve();
      resolveFirst([]);
      await reconciliation;

      expect(listActive).toHaveBeenCalledTimes(2);
      expect(makerChatStore.getSnapshot(sid).agentStatus.isRunning).toBe(true);
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('rechecks Main when the first snapshot is idle', async () => {
    const sid = 'rollback-idle-replaced-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      let listActiveCalls = 0;
      const listActive = vi.fn(() => {
        listActiveCalls += 1;
        return listActiveCalls === 1
          ? Promise.resolve([{ sessionId: sid, agentKind: 'codex', isTurnRunning: false }])
          : Promise.resolve([{ sessionId: sid, agentKind: 'codex', isTurnRunning: true }]);
      });
      globalWindow.window = {
        electronAPI: { maker: { listActive } },
      } as typeof globalWindow.window;

      await reconcileSessionsAfterDataOwnerRollback();

      expect(listActive).toHaveBeenCalledTimes(2);
      expect(makerChatStore.getSnapshot(sid).agentStatus.isRunning).toBe(true);
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('preserves idle background work found by the second Main reconciliation read', async () => {
    const sid = 'rollback-second-read-idle-' + Math.random().toString(36).slice(2, 8);
    const globalWindow = globalThis as typeof globalThis & {
      window?: { electronAPI?: unknown };
    };
    const previousWindow = globalWindow.window;
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, true));
      applyTask(sid, {
        taskId: 'second-read-background',
        status: 'running',
        taskType: 'local_bash',
      });
      makerChatStore.__applyStatusUpdateForTest(sid, statusUpdate(sid, false));
      let resolveFirst!: (value: unknown[]) => void;
      let listActiveCalls = 0;
      const listActive = vi.fn(() => {
        listActiveCalls += 1;
        if (listActiveCalls === 1) {
          return new Promise<unknown[]>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve([
          { sessionId: sid, agentKind: 'codex', isTurnRunning: false },
        ]);
      });
      globalWindow.window = {
        electronAPI: { maker: { listActive } },
      } as typeof globalWindow.window;

      const reconciliation = reconcileSessionsAfterDataOwnerRollback();
      await Promise.resolve();
      resolveFirst([]);
      await reconciliation;

      expect(listActive).toHaveBeenCalledTimes(2);
      expect(
        makerChatStore.getSnapshot(sid).taskUpdates?.get('second-read-background')?.status,
      ).toBe('running');
    } finally {
      makerChatStore.purgeSession(sid);
      dataOwnerGenerationTesting.reset();
      globalWindow.window = previousWindow;
    }
  });

  it('only shows compactNothing toast for sessions where this window initiated compact, once across push and response, and clears after manual compact or account switch', async () => {
    const { toast } = await import('@/lib/toast');
    const { makerApiFor } = await import('@/lib/makerTransport');
    const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '');
    const sid = 'compact-noop-toast-' + Math.random().toString(36).slice(2, 8);
    const otherSid = 'compact-noop-other-' + Math.random().toString(36).slice(2, 8);
    const base = (sessionId: string) => ({
      sessionId,
      pendingQueue: [],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: false,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      error: null,
      recovery: null,
      errorRetryText: null,
      credentialSwitchWait: null,
    });
    const mockedMakerApiFor = vi.mocked(makerApiFor);
    try {
      setDataOwnerGeneration('account-a', 1);
      makerChatStore.__applyInputProjectionForTest({ ...base(otherSid), compactNoop: true });
      expect(infoSpy).not.toHaveBeenCalled();

      const buttonProjection = { ...base(sid), compactNoop: true as const };
      mockedMakerApiFor.mockReturnValueOnce({
        input: {
          compact: vi.fn(async () => {
            makerChatStore.__applyInputProjectionForTest(buttonProjection);
            return buttonProjection;
          }),
        },
      } as never);
      await makerChatStore.compactSession(sid, 'claude-sonnet-4-6', 'medium', 'ask', 'C:\\repo');
      expect(infoSpy).toHaveBeenCalledTimes(1);

      infoSpy.mockClear();
      mockedMakerApiFor.mockReturnValueOnce({
        input: {
          enqueue: vi.fn(async () => ({ ...base(sid), compactNoop: true as const })),
        },
      } as never);
      await makerChatStore.sendMessage(sid, '/compact focus on tests', 'claude-sonnet-4-6', 'medium', 'ask', 'C:\\repo');
      makerChatStore.__applyInputProjectionForTest({ ...base(sid), compactNoop: true });
      expect(infoSpy).toHaveBeenCalledTimes(1);

      infoSpy.mockClear();
      mockedMakerApiFor.mockReturnValueOnce({
        input: {
          compact: vi.fn(async () => base(sid)),
        },
      } as never);
      await makerChatStore.compactSession(sid, 'claude-sonnet-4-6', 'medium', 'ask', 'C:\\repo');
      handleStreamEvent(makerChatStore.getSnapshot(sid), {
        sessionId: sid,
        type: 'compact_boundary',
        data: { boundaryId: 'b-1', trigger: 'manual', preTokens: 1000, postTokens: 200, durationMs: 50 },
      } as never);
      makerChatStore.__applyInputProjectionForTest({ ...base(sid), compactNoop: true });
      expect(infoSpy).not.toHaveBeenCalled();

      const queueCompact = async () => {
        mockedMakerApiFor.mockReturnValueOnce({ input: { enqueue: vi.fn(async () => base(sid)) } } as never);
        await makerChatStore.sendMessage(sid, '/compact', 'claude-sonnet-4-6', 'medium', 'ask', 'C:\\repo');
      };
      await queueCompact();
      handleStreamEvent(makerChatStore.getSnapshot(sid), {
        sessionId: sid,
        type: 'compact_boundary',
        data: { boundaryId: 'b-2', trigger: 'auto', preTokens: 1000, postTokens: 200, durationMs: 50 },
      } as never);
      makerChatStore.__applyInputProjectionForTest({ ...base(sid), compactNoop: true });
      expect(infoSpy).toHaveBeenCalledTimes(1);

      infoSpy.mockClear();
      await queueCompact();
      makerChatStore.cancelRemoteOptimisticSendsForDataOwnerBoundary();
      makerChatStore.__applyInputProjectionForTest({ ...base(sid), compactNoop: true });
      expect(infoSpy).not.toHaveBeenCalled();
    } finally {
      infoSpy.mockRestore();
      makerChatStore.purgeSession(sid);
      makerChatStore.purgeSession(otherSid);
      dataOwnerGenerationTesting.reset();
    }
  });
});
