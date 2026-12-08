import { useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { MessageStream } from '../../../src/renderer/components/chat/MessageStream';
import type { ChatMessage } from '../../../src/renderer/lib/makerChatStore';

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

const thought = 'Checking tranche warmup\n\nCapturing diagnostic report';
const replayStart = [
  say('replay-ask', 0, 'Review the report', { role: 'user' }),
  say('replay-prepare', 1, 'Preparing round research doc', { role: 'thinking' }),
  call('replay-setup', 2, 'Bash', { command: 'echo Preparing the report' }),
  result('replay-setup', 3, 'Process exited with code 0'),
  say('replay-startup', 4, 'Confirming startup', { role: 'thinking' }),
];
const replayThought = say('replay-warmup', 5, thought, { role: 'thinking', isStreaming: true });
const continuedThought = {
  ...replayThought,
  content: `${thought} and checking the output against **the previous run** before reporting the result now.`,
};
const captureCommand = call('replay-capture', 6, 'Bash', { command: 'echo Capturing the report' });
const replaySteps = [
  [...replayStart, replayThought],
  [...replayStart, continuedThought],
  [...replayStart, { ...continuedThought, isStreaming: false }, captureCommand],
  [...replayStart, { ...continuedThought, isStreaming: false }, captureCommand,
    result('replay-capture', 7, 'Process exited with code 0'),
    say('replay-inspect', 8, 'Inspecting diagnostic report', { role: 'thinking', isStreaming: true })],
];

function ThinkingSheenFixture() {
  const [step, setStep] = useState(0);
  return (
    <div className="flex h-screen w-full min-w-0 flex-col bg-[var(--surface)]" data-ui-page-subject>
      <div data-ui-page-control>
        <button type="button" onClick={() => setStep(step + 1)} disabled={step === replaySteps.length - 1}>
          Advance work
        </button>
      </div>
      <MessageStream workingDir="/repo" historyLoaded sessionId="thinking-sheen-fixture" messages={replaySteps[step]}
        isSessionStreaming contentWidth={720} />
    </div>
  );
}

function rowsFor(scenario: string): ChatMessage[] {
  if (scenario === 'single') return phases.slice(0, 7).filter((row) => row.clientId !== 'note-1');
  if (scenario === 'completed') return [...phases, result('test', 90, 'Tests: 214 passed'), answer];
  return phases;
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
        isSessionStreaming={scenario === 'default' || scenario === 'single' || scenario === 'focus'}
        focusMessageClientId={focus?.clientId} focusMessageRequestId={focus?.requestId ?? 0}
        onJumpToMessage={locate} contentWidth={720} />
    </div>
  );
}

void mountPage({
  route: '/fixture',
  host: () => ({
    agentIsland: { onSessionActivity: subscription('activity') },
    maker: { polishWorkingStatus: async () => null },
    onSelectionContextMenuAddToChat: subscription('selection'),
  }),
  render: (ctx) => ctx.case === 'thinking-sheen' ? <ThinkingSheenFixture /> : <WorkFoldFixture scenario={ctx.case} />,
});
