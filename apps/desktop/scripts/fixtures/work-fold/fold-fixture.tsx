import { useState, useSyncExternalStore } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { MessageStream } from '../../../src/renderer/components/chat/MessageStream';
import type { UiPageRuntime } from '../../ui-page/harness/types';
import { PinnedPlanPanel } from '../../../src/renderer/components/new-chat/PinnedPlanPanel';
import { PluginSetupPrompt } from '../../../src/renderer/components/new-chat/PluginSetupPrompt';
import { hasComposerPlanObscuringPrompt, isPlanTurnWorking } from '../../../src/renderer/features/cc-agent/lib/planTurnActivity';
import { InputHandoffCard } from '../../../src/renderer/features/input-handoff/InputHandoffCard';
import { CindyMakeTabBody } from '../../../src/renderer/features/right-sidebar/plugins/cindy-make/CindyMakeTabBody';
import { makerChatStore, type ChatMessage } from '../../../src/renderer/lib/makerChatStore';

const startedAt = Date.now() - 95_000;
const at = (seconds: number) => new Date(startedAt + seconds * 1000).toISOString();
const say = (clientId: string, seconds: number, content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  clientId, role: 'assistant', content, createdAt: at(seconds), ...extra,
} as ChatMessage);
const call = (id: string, seconds: number, toolName: string, toolInput: Record<string, unknown>): ChatMessage => ({
  clientId: id, role: 'tool_use', content: '', toolName, toolInput, toolUseId: id, createdAt: at(seconds),
} as ChatMessage);
const result = (id: string, seconds: number, content: string): ChatMessage => ({
  clientId: `${id}-result`, role: 'tool_result', content, toolUseId: id, createdAt: at(seconds),
} as ChatMessage);

const phases: ChatMessage[] = [
  { ...say('ask', 0, '修复构建失败，并确认测试全部通过。'), role: 'user' },
  { ...say('plan', 2, 'Check the build log first, then the config that changed last.'), role: 'thinking', thinkingDurationMs: 1500 },
  call('read-pkg', 4, 'Read', { file_path: '/repo/package.json' }), result('read-pkg', 5, '{ "name": "repo" }'),
  call('build-1', 6, 'Bash', { command: 'pnpm build' }), result('build-1', 20, 'Error: exit code 2\nsrc/config.ts(12,3): Type mismatch'),
  say('note-1', 21, '构建在类型检查阶段失败，先定位报错的配置。', { assistantPhase: 'commentary' }),
  call('grep', 22, 'Grep', { pattern: 'timeoutMs', path: '/repo/src' }), result('grep', 23, 'src/config.ts:12'),
  call('read-config', 24, 'Read', { file_path: '/repo/src/config.ts' }), result('read-config', 25, 'export const config = {}'),
  call('edit-config', 26, 'Edit', { file_path: '/repo/src/config.ts', old_string: 'timeoutMs: "30"', new_string: 'timeoutMs: 30' }),
  result('edit-config', 27, 'The file has been updated.'),
  say('note-2', 28, '已修正配置里的类型，接下来重新构建并跑测试。', { assistantPhase: 'commentary' }),
  call('build-2', 29, 'Bash', { command: 'pnpm build' }), result('build-2', 40, 'Done in 10.8s'),
  call('test', 41, 'Bash', { command: 'pnpm test' }),
];

const answer = say('answer', 92, '构建和测试都已通过。问题出在 `src/config.ts` 把 `timeoutMs` 写成了字符串，改回数字后类型检查通过，全部 214 个测试通过。',
  { assistantPhase: 'final_answer', turnCompleted: true });

const generatedImage: ChatMessage[] = [
  { ...say('poster-ask', 0, '画一张心动小镇的海报。'), role: 'user' },
  { ...say('poster-plan', 2, 'Look at the town notes, then draw the poster.'), role: 'thinking', thinkingDurationMs: 1200 },
  call('poster-notes', 4, 'Read', { file_path: '/repo/town.md' }), result('poster-notes', 5, '心动小镇：海边、花田和小火车。'),
  { ...call('poster-draw', 6, 'generate_image', { ImageName: 'town_poster' }), acp: { kind: 'other' } },
  result('poster-draw', 40, JSON.stringify({ text: 'Generated image town_poster', cindy_process_media: [{ kind: 'image', url: 'xdt-image://fixture/town-poster.png' }] })),
  say('poster-answer', 42, '海报画好了：海边、花田和小火车都在画面里。', { assistantPhase: 'final_answer', turnCompleted: true }),
];

const chartUrl = (index: number) => `xdt-image://fixture/chart-${index}.png`;
const commandImages: ChatMessage[] = [
  { ...say('chart-ask', 0, '把五个地区的销量各画一张图。'), role: 'user' },
  call('chart-read', 2, 'Read', { file_path: '/repo/sales.csv' }), result('chart-read', 3, 'region,sales'),
  say('chart-note', 4, '数据读好了，开始画图。', { assistantPhase: 'commentary' }),
  call('chart-draw', 5, 'Bash', { command: 'python draw.py' }),
  result('chart-draw', 20, JSON.stringify({ text: 'saved 5 charts', cindy_process_media: [1, 2, 3, 4, 5].map((index) => ({ kind: 'image', url: chartUrl(index), source: 'command' })) })),
  say('chart-answer', 22, '五张图都画好了，华东的增长最快。', { assistantPhase: 'final_answer', turnCompleted: true }),
];

function rowsFor(scenario: string): ChatMessage[] {
  if (scenario === 'automation-repeat') {
    return ['PR #18522', 'PR #18523', '构建检查与自动化回归测试结果汇总及异常提醒'].flatMap((scheduleName, i) => [
      say('request-' + i, i * 20, '检查构建日志。', { role: 'user', automationOrigin: { kind: 'scheduler', scheduleName } }),
      call('check-' + i, i * 20 + 1, 'Bash', { command: 'pnpm build' }),
      result('check-' + i, i * 20 + 12, 'Done'),
    ]);
  }
  if (scenario === 'automation' || scenario === 'automation-live' || scenario === 'automation-long') {
    const rows = rowsFor(scenario === 'automation-live' ? 'default' : 'completed');
    const scheduleName = scenario === 'automation-long' ? 'Daily build verification and failure report' : 'PR #18522';
    return [{ ...rows[0], automationOrigin: { kind: 'scheduler', scheduleName, scheduleId: 'pr' } }, ...rows.slice(1)];
  }
  if (scenario === 'delivery-video') {
    const files = [
      { path: '/exports/trailer.mp4', title: '游戏预告片 · 完整版', size: 74555240 },
      { path: '/exports/teaser.mp4', title: '游戏预告片 · 预览版', size: 17152893 },
    ];
    const refs = files.map(({ path, title, size }) => ({ url: 'xdt-file://open?path=' + encodeURIComponent(path), title, size }));
    return [
      { ...say('ask-files', 0, '把两版预告片发给我。'), role: 'user' },
      call('delivery', 1, 'mcp:cindy:deliver_files', { files }),
      result('delivery', 2, JSON.stringify({ ok: true, xdt_delivered_files: refs })),
      say('answer-files', 3, '两版都已导出，可以点开预览。', { assistantPhase: 'final_answer', turnCompleted: true }),
    ];
  }
  if (scenario === 'delivery') {
    const files = ['项目概览', '设计提案', '用户调研', '交互说明', '验收报告'].map(name => ({ path: '/repo/' + name + '.pdf' }));
    const refs = files.map(file => ({ url: 'xdt-file://open?path=' + encodeURIComponent(file.path), size: 962 }));
    return [
      { ...say('ask-files', 0, '把这五份 PDF 发给我。'), role: 'user' },
      call('download', 1, 'mcp:cindy:ghost_call', { tool: 'download' }),
      result('download', 2, JSON.stringify({ ok: true, xdt_saved_files: refs })),
      call('delivery', 3, 'mcp:cindy:deliver_files', { files }),
      result('delivery', 4, JSON.stringify({ ok: true, xdt_delivered_files: refs })),
      say('answer-files', 5, '5 份 PDF 都在这里。点开可以预览，也可以直接在文件夹中查看。', { assistantPhase: 'final_answer', turnCompleted: true }),
    ];
  }
  if (scenario === 'generated-image') return generatedImage;
  if (scenario === 'command-images') return commandImages;
  if (scenario === 'single') return phases.slice(0, 7).filter((row) => row.clientId !== 'note-1');
  if (scenario === 'completed') return [...phases, result('test', 90, 'Tests: 214 passed'), answer];
  return phases;
}

const todoSessionId = 'todo-activity-fixture';
const todoTurnId = 'todo-turn';
const todoPlanId = `plan:${todoTurnId}`;
const offscreenPlan = { key: todoPlanId, visible: false };
const todoCases = ['todo-activity', 'composer-todo-activity', 'cindy-make-todo-activity'];
const todoPlanInput = {
  plan: [
    { step: 'Read the source data', status: 'completed' },
    { step: 'Generate the summary', status: 'in_progress' },
    { step: 'Check the output', status: 'pending' },
  ],
};
const todoQuestion = {
  sessionId: todoSessionId, type: 'ask_user_question', source: 'codex', persistId: 'question',
  data: {
    requestId: 'question',
    questions: [{ id: 'scope', header: 'Scope', question: 'Which report?', multiSelect: false }],
  },
} as const;
const pluginSetup = {
  kind: 'plugin_setup', requestId: 'setup', revision: 1,
  ghost: { id: 'fixture-connector', name: 'Fixture Connector' },
};
const setupStep = { id: 'connect', title: 'Connect the report source', description: 'Connect the example account.' };
const inputHandoff = {
  kind: 'input_handoff', requestId: 'handoff', revision: 1, phase: 'ready', stepNumber: 1,
  purpose: 'Enter the report reference', source: { app: 'Browser' },
  controls: [{ kind: 'text', id: 'reference', label: 'Reference' }],
};
const endTodoTurn = (cancelled: boolean) => ({
  sessionId: todoSessionId, type: 'done', source: 'claude-code', data: { cancelled },
} as const);

const cindyMakeTodoContext = {
  tabId: 'cindy-make-todo',
  sessionId: todoSessionId,
  workdir: '/repo',
  remoteHostId: null,
  deviceLinkDeviceId: null,
  patchState: () => {},
  onVisibilityChange: () => {},
  setCloseInterceptor: () => () => {},
};

const subscribeTodo = (onChange: () => void) => makerChatStore.subscribe(todoSessionId, onChange);
const readTodo = () => makerChatStore.getSnapshot(todoSessionId);
const emitTodo = (event: Parameters<typeof makerChatStore.__applyStreamEventForTest>[1]) =>
  makerChatStore.__applyStreamEventForTest(todoSessionId, event);
const fixtureWindow = window as unknown as { __uiPage: UiPageRuntime };
const publishInteraction = (request: object) =>
  fixtureWindow.__uiPage.emit?.('todo-interaction', { sessionId: todoSessionId, request });
const workStatus = (skipTurnReset = false) =>
  makerChatStore.__applyStatusUpdateForTest(todoSessionId, {
    sessionId: todoSessionId, status: 'Working', isRunning: true, tokenUsage: 0, costUsd: 0,
    contextTokens: 0, contextWindow: 0, skipTurnReset,
  });

function resumeTodo() {
  for (const requestId of [todoQuestion.data.requestId, pluginSetup.requestId, inputHandoff.requestId]) {
    emitTodo({
      sessionId: todoSessionId, type: 'permission_dismissed',
      data: { requestId, reason: 'resolved', decision: { answers: { scope: 'Summary' } } },
    });
  }
  workStatus();
}

function TodoActivityFixture({ scenario }: { scenario: string }) {
  const state = useSyncExternalStore(subscribeTodo, readTodo);
  const { pendingPluginSetup, pendingInputHandoff } = state;
  const sidebar = scenario === 'cindy-make-todo-activity';
  const composer = scenario === 'composer-todo-activity';
  const publishSetup = (terminal: boolean) => publishInteraction(terminal
    ? { ...pluginSetup, revision: 2, terminal: true, steps: [{ ...setupStep, phase: 'satisfied' }] }
    : { ...pluginSetup, steps: [{ ...setupStep, phase: 'pending', action: { id: 'connect', kind: 'oauth_connect' } }] });
  const seal = () => {
    emitTodo({
      sessionId: todoSessionId, type: 'done', source: 'codex',
      data: { raw: { id: todoTurnId, status: 'completed' } },
    });
    workStatus();
  };

  return (
    <div className="mx-auto flex h-screen w-full min-w-0 flex-col bg-[var(--surface)]" data-ui-page-subject>
      <div data-ui-page-control>
        <button type="button" onClick={resumeTodo}>Resume work</button>
        <button type="button" onClick={() => emitTodo(todoQuestion)}>Wait for input</button>
        <button type="button" onClick={() => emitTodo({ ...todoQuestion, data: { ...todoQuestion.data, delivery: 'async' } })}>Ask asynchronously</button>
        <button type="button" onClick={() => emitTodo({ ...todoQuestion, data: { ...todoQuestion.data, isBlocking: false } })}>Ask without blocking</button>
        <button type="button" onClick={() => publishSetup(false)}>Wait for plugin setup</button>
        <button type="button" onClick={() => publishSetup(true)}>Complete plugin setup</button>
        <button type="button" onClick={() => publishInteraction(inputHandoff)}>Wait for input handoff</button>
        <button type="button" onClick={() => {
          publishInteraction({ ...inputHandoff, revision: 2, phase: 'succeeded', terminal: true, controls: [] });
          workStatus();
        }}>Complete input handoff</button>
        <button type="button" onClick={() => emitTodo(endTodoTurn(true))}>Stop work</button>
        <button type="button" onClick={() => emitTodo(endTodoTurn(false))}>Complete turn</button>
        <button type="button" onClick={() => workStatus(true)}>Run background task</button>
        <button type="button" onClick={seal}>Render sealed plan</button>
      </div>
      {sidebar ? (
        <div className="mx-auto min-h-0 w-full max-w-[480px] flex-1">
          <CindyMakeTabBody state={{ taskSessionId: null }} ctx={cindyMakeTodoContext} />
        </div>
      ) : composer ? (
        <div className="mt-auto flex justify-center">
          <PinnedPlanPanel sessionId={todoSessionId} messages={state.messages} width={420}
            inlinePlanVisibility={offscreenPlan} visible={!hasComposerPlanObscuringPrompt(state)}
            animated={isPlanTurnWorking(state)} streaming={state.isStreaming} />
        </div>
      ) : (
        <MessageStream workingDir="/repo" historyLoaded sessionId={todoSessionId} messages={state.messages}
          isSessionStreaming isPlanTurnWorking={isPlanTurnWorking(state)} contentWidth={720} />
      )}
      <div className="mx-auto w-full max-w-[480px] shrink-0">
        {pendingPluginSetup && (
          <PluginSetupPrompt pending={pendingPluginSetup} viewerState="expanded" commandInFlight={null}
            remote={false} onViewerStateChange={() => {}} onCommand={() => {}} />
        )}
        {pendingInputHandoff && <InputHandoffCard sessionId={todoSessionId} snapshot={pendingInputHandoff} />}
      </div>
    </div>
  );
}

function WorkFoldFixture({ scenario }: { scenario: string }) {
  const [focus, setFocus] = useState<{ clientId: string; requestId: number }>();
  const locate = (clientId: string) => setFocus((current) => ({ clientId, requestId: (current?.requestId ?? 0) + 1 }));
  return (
    <div className="flex h-screen w-full min-w-0 flex-col bg-[var(--surface)]" data-ui-page-subject>
      {scenario === 'focus' ? (
        <button type="button" data-ui-page-control onClick={() => locate('note-1')}>
          Locate early narration
        </button>
      ) : null}
      <MessageStream workingDir="/repo" historyLoaded sessionId="work-fold-fixture" messages={rowsFor(scenario)}
        isSessionStreaming={scenario === 'automation-live' || scenario === 'default' || scenario === 'single' || scenario === 'focus'}
        isPlanTurnWorking={false}
        focusMessageClientId={focus?.clientId} focusMessageRequestId={focus?.requestId ?? 0}
        onJumpToMessage={locate} contentWidth={720} />
    </div>
  );
}

void mountPage({
  route: '/fixture',
  host: (ctx) => ({
    ...(ctx.case === 'delivery' && {
      fsBrowse: { statPath: async () => ({ kind: 'file', size: 962, birthtimeMs: 1, mtimeMs: 1 }) },
    }),
    agentIsland: { onSessionActivity: subscription('activity') },
    maker: {
      polishWorkingStatus: async () => null,
      getPendingInteractions: async () => [],
      onTurnChangeSetUpdated: subscription('turn-change-set'),
      onInteractionRequest: subscription('todo-interaction'),
      listTurnChangeSets: async () => [],
    },
    onSelectionContextMenuAddToChat: subscription('selection'),
    ...(todoCases.includes(ctx.case) && {
      localDb: {
        sessions: { get: async (id: string) => ({ id, agentKind: 'codex', sdkSessionId: null }) },
        messages: { list: async () => [] },
      },
    }),
  }),
  render: (ctx) => {
    if (todoCases.includes(ctx.case)) {
      makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry: false });
      workStatus();
      emitTodo({
        sessionId: todoSessionId, type: 'tool_use', source: 'codex', persistId: todoPlanId,
        data: { toolUseId: todoPlanId, toolName: 'update_plan', input: todoPlanInput },
      });
      return <TodoActivityFixture scenario={ctx.case} />;
    }
    return <WorkFoldFixture scenario={ctx.case} />;
  },
});
