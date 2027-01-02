import { mountPage, subscription } from '../../ui-page/harness';
import { MessageStream } from '../../../src/renderer/components/chat/MessageStream';
import { SessionNavigationModeProvider } from '../../../src/renderer/features/cc-agent/embeddedSessionNavigation';
import type { AgentTaskUpdate, ChatMessage } from '../../../src/renderer/lib/makerChatStore';

const baseMs = Date.UTC(2026, 11, 20, 10, 0, 0);
const at = (seconds: number) => new Date(baseMs + seconds * 1000).toISOString();

const say = (
  clientId: string,
  seconds: number,
  content: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage =>
  ({
    clientId,
    role: 'assistant',
    content,
    createdAt: at(seconds),
    ...extra,
  }) as ChatMessage;

const subagentCall = (
  id: string,
  seconds: number,
  role: string,
  prompt: string,
): ChatMessage =>
  ({
    clientId: id,
    role: 'tool_use',
    content: '',
    toolName: 'acp:subagent',
    toolInput: { role, prompt },
    toolUseId: id,
    createdAt: at(seconds),
  }) as ChatMessage;

const subagentResult = (id: string, seconds: number, content: string): ChatMessage =>
  ({
    clientId: `${id}-result`,
    role: 'tool_result',
    content,
    toolUseId: id,
    createdAt: at(seconds),
  }) as ChatMessage;

function buildDefaultScenario(): {
  messages: ChatMessage[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
} {
  const messages: ChatMessage[] = [
    { ...say('u-flat', 0, '并发排查 AGY 子代理桥接、本地落库和远端日志检查，并汇总结论。'), role: 'user' },
    subagentCall('ag-1', 2, '排查 ACP 工具映射', '检查 invoke_subagent 与子调用桥接链路'),
    subagentCall('ag-2', 4, '校验本地持久化与断线重连', '核对 subagentRuns 对 returnedResult 的落库与恢复'),
    subagentResult('ag-2', 16, 'subagent_runs 已完整持久化返回结果与步骤记录，历史重连可展开查看。'),
    subagentCall('ag-3', 5, '拉取远端日志上下文', '请求远程日志接口'),
    subagentResult('ag-3', 9, 'HTTP 403: 当前区域策略拦截，请切换本地回放模式验证。'),
    say(
      'a-flat',
      20,
      '已完成两项排查，协议映射子代理仍在运行中；本地持久化与断线重连已验证通过，远端日志探针因区域限制返回 403。',
      { assistantPhase: 'commentary' },
    ),
  ];

  const taskUpdates = new Map<string, AgentTaskUpdate>([
    [
      'ag-1',
      {
        provider: 'acp',
        taskId: 'child-1',
        parentToolUseId: 'ag-1',
        status: 'running',
        title: '排查 ACP 工具映射',
        description: '检查 invoke_subagent 与子调用桥接链路',
        lastToolName: 'read_file',
        lastToolSummary: 'packages/maker-core/src/agents/acp/subagents.ts',
        usage: { toolUses: 2, totalTokens: 1240, durationMs: 8400 },
        recentActivities: [
          {
            id: 'c1-t1',
            toolName: 'Read',
            summary: 'packages/maker-core/src/agents/acp/subagents.ts',
            status: 'completed',
          },
          {
            id: 'c1-t2',
            toolName: 'Grep',
            summary: 'invoke_subagent',
            status: 'running',
          },
        ],
        subagentTranscript: [
          {
            childId: 'child-1',
            kind: 'tool',
            toolCallId: 'c1-t1',
            toolName: 'read_file',
            toolPhase: 'end',
            content: 'packages/maker-core/src/agents/acp/subagents.ts',
            timestamp: baseMs + 4000,
          },
          {
            childId: 'child-1',
            kind: 'tool',
            toolCallId: 'c1-t2',
            toolName: 'rg',
            toolPhase: 'start',
            content: 'invoke_subagent',
            timestamp: baseMs + 7000,
          },
        ],
      },
    ],
    [
      'ag-2',
      {
        provider: 'acp',
        taskId: 'child-2',
        parentToolUseId: 'ag-2',
        status: 'completed',
        title: '校验本地持久化与断线重连',
        description: '核对 subagentRuns 对 returnedResult 的落库与恢复',
        summary: 'subagent_runs 已完整持久化返回结果与步骤记录，刷新历史后可直接展开查看。',
        returnedResult: 'subagent_runs 已完整持久化返回结果与步骤记录，历史重连可展开查看。',
        viewFullTranscript: true,
        usage: { toolUses: 4, totalTokens: 3200, durationMs: 12400 },
        recentActivities: [
          {
            id: 'c2-t1',
            toolName: 'Read',
            summary: 'apps/desktop/src/main/localDb/subagentRuns.ts',
            status: 'completed',
          },
          {
            id: 'c2-t2',
            toolName: 'Bash',
            summary: 'vitest run subagentRuns.test.ts (41 passed)',
            status: 'completed',
          },
        ],
        subagentTranscript: [
          {
            childId: 'child-2',
            kind: 'tool',
            toolCallId: 'c2-t1',
            toolName: 'read_file',
            toolPhase: 'end',
            content: 'apps/desktop/src/main/localDb/subagentRuns.ts',
            timestamp: baseMs + 6000,
          },
          {
            childId: 'child-2',
            kind: 'tool',
            toolCallId: 'c2-t2',
            toolName: 'vitest',
            toolPhase: 'end',
            content: 'subagentRuns.test.ts (41 passed)',
            timestamp: baseMs + 14000,
          },
        ],
      },
    ],
    [
      'ag-3',
      {
        provider: 'acp',
        taskId: 'child-3',
        parentToolUseId: 'ag-3',
        status: 'failed',
        title: '拉取远端日志上下文',
        description: '请求远程日志接口',
        summary: 'HTTP 403: 当前区域策略拦截，请切换本地回放模式验证。',
        usage: { toolUses: 1, totalTokens: 640, durationMs: 3100 },
      },
    ],
  ]);

  return { messages, taskUpdates };
}

function buildBatchScenario(): {
  messages: ChatMessage[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
} {
  const messages: ChatMessage[] = [
    { ...say('u-batch', 0, '分四个模块并发核查本次子代理展示改造，完成后汇总结果。'), role: 'user' },
    subagentCall('b-1', 2, '核对协议层桥接与子调用映射', '检查 invoke_subagent 与复合 toolCallId'),
    subagentResult('b-1', 12, 'ACP 协议桥接与子调用转录全部通过。'),
    subagentCall('b-2', 3, '检查列表分组与阈值折叠逻辑', '核对阈值 3 聚合及失败外露边界'),
    subagentResult('b-2', 14, '连续 3 个及以下平铺，超过 3 个聚合并外露失败项。'),
    subagentCall('b-3', 4, '验证 13 语种文案对齐', '执行 check:i18n 与术语门禁'),
    subagentResult('b-3', 15, '13 个 locale 文件键集与术语门禁全部通过。'),
    subagentCall('b-4', 5, '执行远端实机端到端探针', '调用远端 live session 探针'),
    subagentResult('b-4', 10, 'HTTP 403: 远端区域策略拦截，已降级为本地回放验证。'),
    say(
      'a-batch',
      22,
      '本次 4 个并发子代理已全部结束：3 项核心模块核查通过，1 项远端探针因区域限制失败并已直接外露在摘要卡下方。',
      { assistantPhase: 'final_answer', turnCompleted: true },
    ),
  ];

  const taskUpdates = new Map<string, AgentTaskUpdate>([
    [
      'b-1',
      {
        provider: 'acp',
        taskId: 'batch-1',
        parentToolUseId: 'b-1',
        status: 'completed',
        title: '核对协议层桥接与子调用映射',
        summary: 'ACP 协议桥接与子调用转录全部通过。',
        usage: { toolUses: 3, totalTokens: 2150, durationMs: 10200 },
      },
    ],
    [
      'b-2',
      {
        provider: 'acp',
        taskId: 'batch-2',
        parentToolUseId: 'b-2',
        status: 'completed',
        title: '检查列表分组与阈值折叠逻辑',
        summary: '连续 3 个及以下平铺，超过 3 个聚合并外露失败项。',
        usage: { toolUses: 5, totalTokens: 3480, durationMs: 11100 },
      },
    ],
    [
      'b-3',
      {
        provider: 'acp',
        taskId: 'batch-3',
        parentToolUseId: 'b-3',
        status: 'completed',
        title: '验证 13 语种文案对齐',
        summary: '13 个 locale 文件键集与术语门禁全部通过。',
        usage: { toolUses: 2, totalTokens: 1180, durationMs: 10900 },
      },
    ],
    [
      'b-4',
      {
        provider: 'acp',
        taskId: 'batch-4',
        parentToolUseId: 'b-4',
        status: 'failed',
        title: '执行远端实机端到端探针',
        summary: 'HTTP 403: 远端区域策略拦截，已降级为本地回放验证。',
        usage: { toolUses: 1, totalTokens: 520, durationMs: 4800 },
      },
    ],
  ]);

  return { messages, taskUpdates };
}

function SubagentCardsFixture({ scenario }: { scenario: string }) {
  const sessionId = `subagent-cards-${scenario}`;
  const isBatch = scenario.startsWith('batch-');
  const { messages, taskUpdates } =
    isBatch ? buildBatchScenario() : buildDefaultScenario();
  return (
    <SessionNavigationModeProvider
      mode="route-owner"
      sidebarPanelHostSessionId={sessionId}
    >
      <div
        className="flex h-screen w-full min-w-0 flex-col bg-[var(--surface)]"
        data-ui-page-subject
      >
        <MessageStream
          workingDir="/repo"
          historyLoaded
          sessionId={sessionId}
          messages={messages}
          taskUpdates={taskUpdates}
          isSessionStreaming={scenario === 'default'}
          isPlanTurnWorking={false}
          contentWidth={720}
        />
      </div>
    </SessionNavigationModeProvider>
  );
}

void mountPage({
  route: '/fixture',
  host: () => ({
    agentIsland: { onSessionActivity: subscription('activity') },
    maker: {
      polishWorkingStatus: async () => null,
      getPendingInteractions: async () => [],
      onTurnChangeSetUpdated: subscription('turn-change-set'),
      onInteractionRequest: subscription('interaction'),
      listTurnChangeSets: async () => [],
    },
    onSelectionContextMenuAddToChat: subscription('selection'),
  }),
  render: (ctx) => <SubagentCardsFixture scenario={ctx.case} />,
});
