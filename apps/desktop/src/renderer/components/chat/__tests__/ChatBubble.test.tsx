// @vitest-environment jsdom

import { sharedTaskHostPeer } from '@cindy/device-link';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { LOCAL_FILE_ORIGIN, resolveSessionFileOrigin } from '@/lib/sessionFileOrigin';
import { ChatBubble } from '../ChatBubble';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { UserMessage } from '../UserMessage';

const authState = vi.hoisted(() => ({ user: null as { id: string } | null }));

vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => authState.user,
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/ModelLightbox', () => ({ ModelLightbox: () => null }));
vi.mock('@/components/chat/TextLightbox', () => ({ TextLightbox: () => null }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: () => null }));

function renderUserMessage(
  props: Partial<Parameters<typeof UserMessage>[0]> & { content: string },
  deviceId?: string,
) {
  const origin = deviceId ? resolveSessionFileOrigin(deviceId, null, 'session-1') : LOCAL_FILE_ORIGIN;
  return render(
    <MemoryRouter>
      <ConfirmDialogProvider>
        <Tooltip.Provider>
          <ChatSessionFileProvider value={{ sessionId: 'session-1', workingDir: '', origin }}>
            <UserMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              workingDir=""
              sessionId="session-1"
              messageClientId="msg-1"
              {...props}
            />
          </ChatSessionFileProvider>
        </Tooltip.Provider>
      </ConfirmDialogProvider>
    </MemoryRouter>,
  );
}

describe('ChatBubble and UserMessage own-bubble scoping', () => {
  beforeEach(() => {
    authState.user = { id: 'acct-self' };
  });

  afterEach(() => {
    cleanup();
  });

  it('applies chat-own-bubble only when speaker is user and own is true', () => {
    const { container } = render(
      <>
        <ChatBubble data-testid="own-user" speaker="user" own>Mine</ChatBubble>
        <ChatBubble data-testid="other-user" speaker="user">Theirs</ChatBubble>
        <ChatBubble data-testid="assistant" speaker="assistant" own>Reply</ChatBubble>
      </>,
    );

    expect(container.querySelector('[data-testid="own-user"]')?.className).toContain('chat-own-bubble');
    expect(container.querySelector('[data-testid="other-user"]')?.className).not.toContain('chat-own-bubble');
    expect(container.querySelector('[data-testid="assistant"]')?.className).not.toContain('chat-own-bubble');
  });

  it('colors only the viewer own messages in UserMessage', () => {
    const sharedPeer = sharedTaskHostPeer('host-device-1', 'task-share-1');

    const own = renderUserMessage({ content: 'Own local message' });
    expect(own.container.querySelector('.chat-own-bubble')).not.toBeNull();
    own.unmount();

    const guestMessageForHost = renderUserMessage({
      content: 'Guest question',
      sharedAuthorName: 'Guest',
      sharedAuthorAccountId: 'acct-guest',
    });
    expect(guestMessageForHost.container.querySelector('.chat-own-bubble')).toBeNull();
    guestMessageForHost.unmount();

    const hostMessageForGuest = renderUserMessage({ content: 'Host prompt' }, sharedPeer);
    expect(hostMessageForGuest.container.querySelector('.chat-own-bubble')).toBeNull();
    hostMessageForGuest.unmount();

    const guestOwnMessage = renderUserMessage(
      {
        content: 'My shared reply',
        sharedAuthorName: 'Me',
        sharedAuthorAccountId: 'acct-self',
      },
      sharedPeer,
    );
    expect(guestOwnMessage.container.querySelector('.chat-own-bubble')).not.toBeNull();
    guestOwnMessage.unmount();

    const pluginMessage = renderUserMessage({
      content: 'Sent by plugin',
      sourcePlugin: { pluginId: 'plugin-a', name: 'Plugin A' },
    });
    expect(pluginMessage.container.querySelector('.chat-own-bubble')).toBeNull();
    pluginMessage.unmount();
  });
});
