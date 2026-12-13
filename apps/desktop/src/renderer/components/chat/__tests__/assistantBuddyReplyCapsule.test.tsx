// @vitest-environment jsdom
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from "@/cindy-brain/PluginUiContributions";

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'buddy-reply-test' } }),
  useOptionalAuthDeviceId: () => undefined,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { AssistantMessage } from '../AssistantMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';

function renderAssistant(options: {
  content: string;
  simplified?: boolean;
  isStreaming?: boolean;
  botStarterOptions?: string[];
  withTarget?: boolean;
}) {
  return render(
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <AssistantMessage
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            workingDir="/w"
            content={options.content}
            currentSessionId="host-1"
            messageClientId="reply-1"
            simplifiedBotConversation={options.simplified ?? true}
            isStreaming={options.isStreaming}
            botStarterOptions={options.botStarterOptions}
            buddyLetterReplyTarget={options.withTarget === false
              ? undefined
              : { senderSessionId: 'sender-1', senderTitle: 'Sender task' }}
          />
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
});

describe('buddy letter reply capsule', () => {
  it('collapses a settled reply to a buddy letter into a pill and expands on click', () => {
    const { container } = renderAssistant({ content: '第一行回信正文\n第二行完整内容' });
    const pill = screen.getByRole('button');
    expect(pill.getAttribute('aria-expanded')).toBe('false');
    expect(pill.textContent).toContain('Sender task');
    expect(pill.textContent).toContain('第一行回信正文');
    expect(container.textContent).not.toContain('第二行完整内容');
    fireEvent.click(pill);
    expect(container.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('第二行完整内容');
  });

  it('keeps a reply to the owner fully visible', () => {
    const { container } = renderAssistant({ content: '给负责人的答复第一行\n第二行', withTarget: false });
    expect(container.textContent).toContain('给负责人的答复第一行');
    expect(container.textContent).toContain('第二行');
  });

  it('keeps a streaming reply fully visible so progress is not hidden mid-turn', () => {
    const { container } = renderAssistant({ content: '正在处理第一行\n第二行', isStreaming: true });
    expect(container.textContent).toContain('第二行');
  });

  it('keeps a reply carrying starter options fully visible', () => {
    const { container } = renderAssistant({
      content: '带选项的回信\n选项A',
      botStarterOptions: ['选项A', '选项B'],
    });
    expect(container.textContent).toContain('带选项的回信');
  });

  it('does not collapse outside simplified bot conversations', () => {
    const { container } = renderAssistant({ content: '普通会话第一行\n第二行', simplified: false });
    expect(container.textContent).toContain('第二行');
  });
});
