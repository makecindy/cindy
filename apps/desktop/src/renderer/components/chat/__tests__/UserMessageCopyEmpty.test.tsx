// @vitest-environment jsdom
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, PluginUiProvider } from '@/cindy-brain/PluginUiContributions';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastMocks = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
  useInstalledGhostByInstance: () => undefined,
}));
vi.mock('@/cindy-brain/PluginUiView', () => ({ PluginUiView: () => null }));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/ModelLightbox', () => ({ ModelLightbox: () => null }));
vi.mock('@/components/chat/TextLightbox', () => ({ TextLightbox: () => null }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: () => null }));
vi.mock('@/lib/toast', () => ({ toast: toastMocks }));

import i18n from '@/i18n';
import { MessageActionBar } from '@/components/chat/MessageActionBar';
import { UserMessage } from '@/components/chat/UserMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { ChatMessageHoverActions } from '@/features/bots/ChatServerControls';

const writeText = vi.fn(async (_text: string) => undefined);
const copyButtonName = () => i18n.t('chat.messageActionBar.copy');

function renderMessage(props: Partial<React.ComponentProps<typeof UserMessage>>) {
  return render(
    <MemoryRouter>
      <PluginUiProvider>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <UserMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content=""
              workingDir=""
              sessionId="sess-1"
              messageClientId="client-1"
              {...props}
            />
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </PluginUiProvider>
    </MemoryRouter>,
  );
}

function renderBar(copyText: string, extra: Partial<React.ComponentProps<typeof MessageActionBar>> = {}) {
  return render(
    <Tooltip.Provider>
      <MessageActionBar
        pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        copyText={copyText}
        align="left"
        {...extra}
      />
    </Tooltip.Provider>,
  );
}

describe('user message copy with empty content', () => {
  beforeEach(async () => {
    writeText.mockClear();
    toastMocks.success.mockClear();
    toastMocks.warning.mockClear();
    toastMocks.error.mockClear();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await i18n.changeLanguage('en');
  });

  afterEach(async () => {
    cleanup();
    vi.unstubAllGlobals();
    await i18n.changeLanguage('en');
  });

  it('does not offer copy or write the clipboard for image-only messages', () => {
    renderMessage({
      images: [{ url: 'xdt-image://s/diagram.png', mimeType: 'image/png', originalName: 'diagram.png' }],
    });
    expect(screen.queryByRole('button', { name: copyButtonName() })).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });

  it('does not offer copy for whitespace-only messages', () => {
    renderMessage({ content: '  \n\t  ' });
    expect(screen.queryByRole('button', { name: copyButtonName() })).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });

  it('copies only the text for messages with images and text', async () => {
    renderMessage({
      content: '看这张图',
      images: [{ url: 'xdt-image://s/diagram.png', mimeType: 'image/png', originalName: 'diagram.png' }],
    });
    fireEvent.click(screen.getByRole('button', { name: copyButtonName() }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText).toHaveBeenCalledWith('看这张图');
    expect(writeText.mock.calls[0]![0]).not.toContain('diagram.png');
  });

  it('keeps copying text and file names for file attachments', async () => {
    renderMessage({
      content: '请看附件',
      files: [{ name: 'brief.pdf', path: '/brief.pdf' }],
    });
    fireEvent.click(screen.getByRole('button', { name: copyButtonName() }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    const copied = writeText.mock.calls[0]![0];
    expect(copied).toContain('请看附件');
    expect(copied).toContain('brief.pdf');
  });

  it('copies plain text from keyboard activation', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderMessage({ content: 'plain message' });
    const button = screen.getByRole('button', { name: copyButtonName() });
    await user.tab();
    expect(document.activeElement).toBe(button);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('plain message'));
    expect(button.querySelector('.lucide-check')).not.toBeNull();
  });

  it('keeps assistant message copy unchanged', async () => {
    renderBar('assistant reply', { messageRole: 'assistant' });
    fireEvent.click(screen.getByRole('button', { name: copyButtonName() }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('assistant reply'));
  });

  it('keeps compact menu copy unchanged', async () => {
    renderBar('group message', { compact: true });
    fireEvent.pointerDown(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.moreActions') }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole('menuitem', { name: copyButtonName() }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('group message'));
    expect(toastMocks.success).toHaveBeenCalled();
  });

  it('keeps hover action copy unchanged', async () => {
    render(
      <Tooltip.Provider>
        <ChatMessageHoverActions
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          shareScope="group:test"
          message={{ id: 'm1', content: 'group body', authorKind: 'user', isSelf: true, replyCount: 0 } as never}
          controls={{} as never}
        />
      </Tooltip.Provider>,
    );
    fireEvent.pointerDown(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.moreActions') }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole('menuitem', { name: copyButtonName() }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('group body'));
  });

  it('never writes or shows copied when copyText is blank in a bar', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderBar('   ', { align: 'right' });
    expect(screen.queryByRole('button', { name: copyButtonName() })).toBeNull();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(writeText).not.toHaveBeenCalled();
  });
});
