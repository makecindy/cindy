// @vitest-environment jsdom
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from "@/cindy-brain/PluginUiContributions";

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'buddy-reply-test' } }),
  useOptionalAuthDeviceId: () => undefined,
}));
vi.mock('../GhostToolCard', () => ({ GhostToolCard: () => null }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ingestCardPush } from '@/cindy-brain/ghostCardStore';
import { AssistantMessage } from '../AssistantMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';

function renderAssistant(options: {
  content: string;
  simplified?: boolean;
  isStreaming?: boolean;
  botStarterOptions?: string[];
  failedSamplingAttempt?: boolean;
  replyAccess?: { block: 'remote-control' | 'controller-revoked'; deviceId: string | null; delivered: boolean }[];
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
            failedSamplingAttempt={options.failedSamplingAttempt}
            replyAccess={options.replyAccess}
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

  it('keeps the toggle button mounted and focused while expanding and collapsing', () => {
    const { container } = renderAssistant({ content: '第一行回信正文\n第二行完整内容' });
    const pill = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    pill.focus();
    expect(document.activeElement).toBe(pill);
    fireEvent.click(pill);
    expect(container.querySelector('button[aria-expanded]')).toBe(pill);
    expect(container.contains(pill)).toBe(true);
    expect(pill.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(pill);
    expect(container.textContent).toContain('第二行完整内容');
    fireEvent.click(pill);
    expect(container.querySelector('button[aria-expanded]')).toBe(pill);
    expect(pill.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('第二行完整内容');
  });

  it('keeps the expanded pill row outside the shrink-wrapped reply bubble', () => {
    const { container } = renderAssistant({ content: 'OK' });
    const pill = screen.getByRole('button');
    fireEvent.click(pill);
    const bubble = container.querySelector('[data-bot-reply-bubble]');
    expect(bubble?.textContent).toContain('OK');
    expect(bubble?.contains(pill)).toBe(false);
    expect(container.textContent).toContain('OK');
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

  it('keeps a reply carrying starter options fully visible with the options shown', () => {
    const { container } = renderAssistant({
      content: '带选项回信第一行\n带选项回信第二行',
      botStarterOptions: ['选项甲', '选项乙'],
    });
    expect(container.textContent).toContain('带选项回信第二行');
    expect(screen.queryByLabelText('chat.botTaskLetter.ownReplyToggle')).toBeNull();
  });

  it('keeps a failed sampling attempt reply fully visible', () => {
    const { container } = renderAssistant({
      content: '失败重试第一行\n失败重试第二行',
      failedSamplingAttempt: true,
    });
    expect(container.textContent).toContain('失败重试第二行');
    expect(screen.queryByLabelText('chat.botTaskLetter.ownReplyToggle')).toBeNull();
  });

  it('keeps a reply that still needs reply access fully visible', () => {
    const { container } = renderAssistant({
      content: '待权限回信第一行\n待权限回信第二行',
      replyAccess: [{ block: 'remote-control', deviceId: null, delivered: false }],
    });
    expect(container.textContent).toContain('待权限回信第二行');
    expect(screen.queryByLabelText('chat.botTaskLetter.ownReplyToggle')).toBeNull();
  });

  it('does not collapse outside simplified bot conversations', () => {
    const { container } = renderAssistant({ content: '普通会话第一行\n第二行', simplified: false });
    expect(container.textContent).toContain('第二行');
  });

  it('keeps a reply carrying a ghost render card out of the pill', () => {
    ingestCardPush({
      callId: 'reply-1', ghostId: 'ghost-1', toolUseId: null,
      html: '<div>ghost card</div>', height: 40,
    });
    renderAssistant({ content: '带卡片回信第一行\n带卡片回信第二行' });
    expect(screen.queryByLabelText('chat.botTaskLetter.ownReplyToggle')).toBeNull();
    expect(screen.getByText('chat.ghostHook.viewOriginal')).toBeTruthy();
  });
});
