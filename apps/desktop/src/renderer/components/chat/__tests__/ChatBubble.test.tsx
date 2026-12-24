// @vitest-environment jsdom

import { sharedTaskHostPeer } from '@cindy/device-link';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import i18n from '@/i18n';
import type { QueuedMessage } from '@/lib/makerChatStore';
import { LOCAL_FILE_ORIGIN, resolveSessionFileOrigin } from '@/lib/sessionFileOrigin';
import { ChatBubble } from '../ChatBubble';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { PendingQueueBubble } from '../PendingQueueBubble';
import { appendPendingQueueItems } from '../pendingQueueItems';
import { UserMessage } from '../UserMessage';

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
              viewerAccountId="acct-self"
              {...props}
            />
          </ChatSessionFileProvider>
        </Tooltip.Provider>
      </ConfirmDialogProvider>
    </MemoryRouter>,
  );
}

describe('ChatBubble and UserMessage own-bubble scoping', () => {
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

    const subagentPrompt = renderUserMessage({ content: 'Parent agent prompt', ownBubble: false });
    expect(subagentPrompt.container.querySelector('.chat-own-bubble')).toBeNull();
    subagentPrompt.unmount();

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

  function queuedGuestInput(text = 'Guest queued input') {
    return {
      clientId: 'q-1',
      text,
      createOpts: { workingDir: '' },
      chatMessage: {
        clientId: 'q-1',
        role: 'user' as const,
        content: text,
        createdAt: '2026-12-15T00:00:00Z',
      },
      sharedTaskAuthor: {
        sharedTaskId: 'task-share-1',
        sessionId: 'session-1',
        memberId: 'mem-guest',
        accountId: 'acct-guest',
        displayName: 'Guest',
      },
    } as QueuedMessage;
  }

  function renderHostQueue(entry: QueuedMessage, extra: Partial<Parameters<typeof PendingQueueBubble>[0]> = {}) {
    return render(
      <MemoryRouter>
        <ConfirmDialogProvider>
          <Tooltip.Provider>
            <ChatSessionFileProvider value={{ sessionId: 'session-1', workingDir: '', origin: LOCAL_FILE_ORIGIN }}>
              <PendingQueueBubble
                pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
                entry={entry}
                sessionId="session-1"
                viewerAccountId="acct-host"
                index={0}
                count={1}
                editingClientId={null}
                steeringClientIds={[]}
                editLocks={[]}
                interactionLocks={[]}
                onEdit={vi.fn()}
                onRemove={vi.fn()}
                onMove={vi.fn()}
                {...extra}
              />
            </ChatSessionFileProvider>
          </Tooltip.Provider>
        </ConfirmDialogProvider>
      </MemoryRouter>,
    );
  }

  it('lets a read-only queue cancel a message only where that is allowed', () => {
    const entry = { ...queuedGuestInput('The whole unsent message'), sharedTaskAuthor: undefined };
    const onRemove = vi.fn();
    const label = i18n.t('newChat.pendingQueue.queued');
    const extra = { readOnly: true, count: 3, index: 1, onRemove, onSteer: vi.fn(), onHold: vi.fn(), onMerge: vi.fn(), mergeCount: 3 };
    const locked = renderHostQueue(entry, extra);
    expect((locked.getByRole('button', { name: label }) as HTMLButtonElement).disabled).toBe(true);
    locked.unmount();
    const view = renderHostQueue(entry, { ...extra, allowRemoveWhenReadOnly: true });
    expect(view.getByText('The whole unsent message')).toBeTruthy();
    fireEvent.keyDown(view.getByRole('button', { name: label }), { key: 'Enter' });
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([i18n.t('newChat.pendingQueue.cancelSend')]);
    expect(onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem'));
    expect(onRemove).toHaveBeenCalledExactlyOnceWith('q-1');
  });

  it.each(['file', 'image'] as const)('shows a passive shared %s label after the guest preview was stripped', category => {
    const entry = queuedGuestInput(category === 'image' ? '' : 'Read this');
    const ext = category === 'image' ? '.png' : '.pdf';
    const name = `sample${ext}`;
    const path = 'xdt-attach-oss://private-storage-reference';
    entry.files = [{ id: 'upload', name, path, url: path, ext, size: 10, category,
      mimeType: category === 'image' ? 'image/png' : 'application/pdf' }];
    const view = renderHostQueue(entry);
    expect(view.getByText(name).closest('a,button,[role="button"]')).toBeNull();
    expect(view.container.innerHTML).not.toContain(path);
    expect(view.container.querySelector('img')).toBeNull();
    if (entry.text) expect(view.getByText(entry.text)).toBeTruthy();
    const history = { ...entry.chatMessage, files: [{ name, path: '/host/local' }] };
    expect(appendPendingQueueItems([], [entry.chatMessage], [history])).toEqual([]);
    view.unmount();
  });

  it('keeps ordinary queue previews and never displays a path supplied as a guest file name', () => {
    const entry = queuedGuestInput();
    const file = { id: 'file', name: 'sample.pdf', path: '/host/sample.pdf', ext: '.pdf', size: 1,
      category: 'file' as const, mimeType: 'application/pdf' };
    entry.files = [file];
    entry.chatMessage.files = [file];
    const preview = renderHostQueue(entry);
    expect(preview.getByText(file.name).closest('button')).not.toBeNull();
    preview.unmount();
    delete entry.chatMessage.files;
    const local = renderHostQueue({ ...entry, sharedTaskAuthor: undefined });
    expect(local.queryByText(file.name)).toBeNull();
    local.unmount();
    const unsafe = renderHostQueue({ ...entry, files: [{ ...file, name: 'C:\\guest\\private.pdf' }] });
    expect(unsafe.getByText(i18n.t('ccAgent.autoTitle.file')).closest('button')).toBeNull();
    expect(unsafe.container.innerHTML).not.toContain('private.pdf');
    expect(unsafe.container.innerHTML).not.toContain(file.path);
    unsafe.unmount();
  });

  it('forwards entry.sharedTaskAuthor in PendingQueueBubble so host does not tint guest queued input', () => {
    const sharedPeer = sharedTaskHostPeer('host-device-1', 'task-share-1');
    const queuedGuestEntry = queuedGuestInput();
    const hostView = renderHostQueue(queuedGuestEntry);
    expect(hostView.container.querySelector('.chat-own-bubble')).toBeNull();
    hostView.unmount();

    const guestView = render(
      <MemoryRouter>
        <ConfirmDialogProvider>
          <Tooltip.Provider>
            <ChatSessionFileProvider
              value={{
                sessionId: 'session-1',
                workingDir: '',
                origin: resolveSessionFileOrigin(sharedPeer, null, 'session-1'),
              }}
            >
              <PendingQueueBubble
                pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
                entry={queuedGuestEntry}
                sessionId="session-1"
                viewerAccountId="acct-guest"
                index={0}
                count={1}
                editingClientId={null}
                steeringClientIds={[]}
                editLocks={[]}
                interactionLocks={[]}
                onEdit={vi.fn()}
                onRemove={vi.fn()}
                onMove={vi.fn()}
              />
            </ChatSessionFileProvider>
          </Tooltip.Provider>
        </ConfirmDialogProvider>
      </MemoryRouter>,
    );
    expect(guestView.container.querySelector('.chat-own-bubble')).not.toBeNull();
    guestView.unmount();

    const queuedCrossTaskEntry = {
      clientId: 'q-cross',
      text: 'Forwarded from another task',
      createOpts: { workingDir: '' },
      chatMessage: {
        clientId: 'q-cross',
        role: 'user' as const,
        content: 'Forwarded from another task',
        createdAt: '2026-12-15T00:00:00Z',
      },
      origin: {
        kind: 'session' as const,
        senderSessionId: 'sender-session-1',
        displayText: 'Forwarded from another task',
      },
    } as QueuedMessage;

    const crossTaskView = render(
      <MemoryRouter>
        <ConfirmDialogProvider>
          <Tooltip.Provider>
            <ChatSessionFileProvider value={{ sessionId: 'session-1', workingDir: '', origin: LOCAL_FILE_ORIGIN }}>
              <PendingQueueBubble
                pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
                entry={queuedCrossTaskEntry}
                sessionId="session-1"
                viewerAccountId="acct-host"
                index={0}
                count={1}
                editingClientId={null}
                steeringClientIds={[]}
                editLocks={[]}
                interactionLocks={[]}
                onEdit={vi.fn()}
                onRemove={vi.fn()}
                onMove={vi.fn()}
              />
            </ChatSessionFileProvider>
          </Tooltip.Provider>
        </ConfirmDialogProvider>
      </MemoryRouter>,
    );
    expect(crossTaskView.container.querySelector('.chat-own-bubble')).toBeNull();
    crossTaskView.unmount();
  });
});
