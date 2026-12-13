// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'workgroup-buddy-test' } }),
  useOptionalAuthDeviceId: () => undefined,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { WorkGroupRenderItemView } from '../MessageStream';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import type { ChatMessage } from '@/lib/makerChatStore';

const messageStreamSource = readFileSync(
  resolve(__dirname, '..', 'MessageStream.tsx'),
  'utf8',
);

function renderWorkGroupReply() {
  const message = {
    clientId: 'reply-process',
    role: 'assistant',
    content: '过程叙述第一行\n过程叙述第二行',
    replyToClientId: 'letter-1',
    turnCompleted: true,
    createdAt: '2026-12-13T00:00:00.000Z',
  } as ChatMessage;
  const context = {
    pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
    workingDir: '/w',
    sessionId: 'host-1',
    sessionTitle: null,
    agentKind: 'claude-code',
    remoteHostId: null,
    errorProviderDirectory: [],
    sessionSource: null,
    canConfigureAutoReview: false,
    readOnly: false,
    onDiagnoseError: undefined,
    isSessionStreaming: false,
    firstUserMessageClientId: null,
    lastUserMessageClientId: null,
    lastUserInputClientId: null,
    continuationTurnClientId: null,
    continuationInFlightProjectionCapability: {} as never,
    localFileRefs: [],
    singleResultMap: new Map(),
    assistantsWithFollowingUserBoundary: new Set<string>(),
    turnFinalAssistantClientIds: new Set<string>(),
    subagentModelByToolUseId: new Map(),
    userTurnUsageDetailsByAssistantId: new Map(),
  } as never;
  return render(
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <WorkGroupRenderItemView
            item={{
              type: 'work_group',
              key: 'work-process-1',
              children: [{ type: 'message', key: 'msg-reply-process', message }],
              isStreaming: false,
            }}
            context={context}
            compact={false}
          />
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
});

describe('buddy reply capsule in work-group rendering', () => {
  it('keeps a replied process item fully rendered without a buddy pill or bot bubble', () => {
    const { container } = renderWorkGroupReply();
    fireEvent.click(screen.getByText('chat.workGroup.workDetails'));
    expect(screen.queryByLabelText('chat.botTaskLetter.ownReplyToggle')).toBeNull();
    expect(container.textContent).toContain('过程叙述第二行');
  });

  it('passes buddy targets and simplified mode only on the main list path', () => {
    expect(messageStreamSource).toContain('buddyLetterReplyTarget={buddyReplyTargets?.get(msg.clientId)}');
    expect(messageStreamSource).not.toContain('simplifiedBotConversation={props.simplifiedBotConversation}');
    expect(messageStreamSource).not.toContain('props.buddyLetterReplyTargets');
  });
});
