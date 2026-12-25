import { useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { MessageStream } from '../../../src/renderer/components/chat/MessageStream';
import type { ChatMessage } from '../../../src/renderer/lib/makerChatStore';

const startedAt = Date.now() - 95_000;
function message(clientId: string, seconds: number, role: ChatMessage['role'], content: string, extra?: Partial<ChatMessage>): ChatMessage {
  return { clientId, role, content, createdAt: new Date(startedAt + seconds * 1000).toISOString(), ...extra };
}
const call = (id: string, seconds: number, command: string) =>
  message(id, seconds, 'tool_use', '', { toolName: 'Bash', toolInput: { command }, toolUseId: id });
const result = (id: string, seconds: number) =>
  message(`${id}-result`, seconds, 'tool_result', 'Process exited with code 0', { toolUseId: id });

const thought = 'Checking tranche warmup\n\nCapturing diagnostic report';
const replayStart = [
  message('replay-ask', 0, 'user', 'Review the report'),
  message('replay-prepare', 1, 'thinking', 'Preparing round research doc'),
  call('replay-setup', 2, 'echo Preparing the report'),
  result('replay-setup', 3),
  message('replay-startup', 4, 'thinking', 'Confirming startup'),
];
const replayThought = message('replay-warmup', 5, 'thinking', thought, { isStreaming: true });
const continuedThought = {
  ...replayThought,
  content: `${thought} and checking the output against **the previous run** before reporting the result now.`,
};
const captureCommand = call('replay-capture', 6, 'echo Capturing the report');
const replaySteps = [
  [...replayStart, replayThought],
  [...replayStart, continuedThought],
  [...replayStart, { ...continuedThought, isStreaming: false }, captureCommand],
  [...replayStart, { ...continuedThought, isStreaming: false }, captureCommand,
    result('replay-capture', 7),
    message('replay-inspect', 8, 'thinking', 'Inspecting diagnostic report', { isStreaming: true })],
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

void mountPage({
  route: '/fixture',
  host: () => ({
    agentIsland: { onSessionActivity: subscription('activity') },
    maker: { polishWorkingStatus: async () => null },
    onSelectionContextMenuAddToChat: subscription('selection'),
  }),
  render: () => <ThinkingSheenFixture />,
});
