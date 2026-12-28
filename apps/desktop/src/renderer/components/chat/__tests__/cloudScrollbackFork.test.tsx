// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { subscribeSessionLinkInsert } from '@/lib/composerActionsBus';
import { pastedSessionChipAttrs } from '@/components/new-chat/sessionLinkPaste';
import type { ChatMessage } from '@/lib/makerChatStore';
import { MessageItem } from '../MessageStream';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'fork-test' } }) }));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  useAgentCapabilities: () => ({ fork: { supported: true }, rewind: { supported: true } }),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
});

function renderItem(message: ChatMessage) {
  return render(
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <MessageItem
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            message={message}
            workingDir="/workspace"
            sessionId="session-1"
            agentKind="cc"
            assistantIsTurnFinal
            isFirstUserMessage={false}
            localFileRefs={[]}
            simplifiedBotConversation={false}
          />
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
}

describe('cloud-only scrollback fork visibility in ordinary session view', () => {
  it.each(['user', 'assistant'] as const)('limits local menu actions to persisted %s rows', async (role) => {
    const message = {
      id: 'cloud:m',
      clientId: 'cloud-history:m',
      role,
      content: 'message',
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    for (const persisted of [false, true]) {
      const { unmount } = renderItem(persisted ? { ...message, id: 'db-row' } : message);
      fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), {
        button: 0, ctrlKey: false,
      });
      await screen.findByRole('menu');
      const action = (key: string) => screen.queryByRole('menuitem', { name: `chat.messageActionBar.${key}` });
      expect(Boolean(action('delete'))).toBe(persisted);
      expect(Boolean(action('rewind'))).toBe(persisted && role === 'user');
      unmount();
    }
  });

  it.each(['user', 'assistant'] as const)('includes the cloud-only %s text when adding to chat', async role => {
    const content = 'cloud question\nsecond line';
    renderItem({ id: 'cloud:m', clientId: 'cloud-history:m', role, content, createdAt: '2026-12-01T00:00:00.000Z' });
    const inserted = vi.fn();
    const unsubscribe = subscribeSessionLinkInsert(detail => inserted(pastedSessionChipAttrs({ ...detail, label: null })));
    try {
      fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), {
        button: 0, ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'chat.quote.addToChat' }));
      expect(inserted).toHaveBeenCalledWith(expect.objectContaining({
        agentText: content, label: 'cloud question second line', titled: true,
      }));
    } finally {
      unsubscribe();
    }
  });

  it('hides Fork for synthetic cloud-only assistant and user rows while keeping Copy', () => {
    const cloudAssistant: ChatMessage = {
      id: 'cloud:m-a',
      clientId: 'cloud-history:m-a',
      role: 'assistant',
      content: 'cloud reply',
      createdAt: '2026-12-01T00:00:01.000Z',
    };
    const { unmount } = renderItem(cloudAssistant);
    expect(screen.getByRole('button', { name: 'chat.messageActionBar.copy' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.fork' })).toBeNull();
    unmount();

    const cloudUser: ChatMessage = {
      id: 'cloud:m-u',
      clientId: 'cloud-history:m-u',
      role: 'user',
      content: 'cloud question',
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    renderItem(cloudUser);
    expect(screen.getByRole('button', { name: 'chat.messageActionBar.copy' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.fork' })).toBeNull();
  });

  it('keeps Fork for persisted imported cloud-history assistant and user rows', () => {
    const persistedAssistant: ChatMessage = {
      id: 'db-row-a',
      clientId: 'cloud-history:m-a',
      role: 'assistant',
      content: 'imported reply',
      createdAt: '2026-12-01T00:00:01.000Z',
    };
    const { unmount } = renderItem(persistedAssistant);
    expect(screen.getByRole('button', { name: 'chat.messageActionBar.fork' })).toBeTruthy();
    unmount();

    const persistedUser: ChatMessage = {
      id: 'db-row-u',
      clientId: 'cloud-history:m-u',
      role: 'user',
      content: 'imported question',
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    renderItem(persistedUser);
    expect(screen.getByRole('button', { name: 'chat.messageActionBar.fork' })).toBeTruthy();
  });
});
