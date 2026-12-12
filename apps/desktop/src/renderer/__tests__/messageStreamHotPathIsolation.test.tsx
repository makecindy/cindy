// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const stats = vi.hoisted(() => ({
  askContextCalls: 0,
  askBubbleRenders: 0,
  lastAskTarget: null as unknown,
  assistantContextRenders: new Map<string, number>(),
  lastGalleryRef: null as unknown,
  ghostSpawnIndexCalls: 0,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('@/components/chat/AskUserQuestionBubble', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/chat/AskUserQuestionBubble')>();
  const React = await import('react');
  const MockAskBubble = React.memo(function MockAskBubble(props: {
    message: { clientId: string };
    sourceContextTarget?: unknown;
  }) {
    stats.askBubbleRenders += 1;
    stats.lastAskTarget = props.sourceContextTarget;
    return <div data-testid={`ask-${props.message.clientId}`} />;
  });
  return {
    ...actual,
    toAskQuestionContextMessages: (
      msgs: Parameters<typeof actual.toAskQuestionContextMessages>[0],
    ) => {
      stats.askContextCalls += 1;
      return actual.toAskQuestionContextMessages(msgs);
    },
    AskUserQuestionBubble: MockAskBubble,
  };
});

vi.mock('@/cindy-brain/ghostCardGallery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cindy-brain/ghostCardGallery')>();
  return {
    ...actual,
    createGhostCardSpawnIndex: (
      snap: Parameters<typeof actual.createGhostCardSpawnIndex>[0],
    ) => {
      stats.ghostSpawnIndexCalls += 1;
      return actual.createGhostCardSpawnIndex(snap);
    },
  };
});

vi.mock('@/components/chat/AssistantMessage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/chat/AssistantMessage')>();
  const React = await import('react');
  const { ImageGalleryContext } = await import('@/components/chat/ImageGalleryContext');
  const { AttachmentCollectionContext } = await import('@/components/chat/AttachmentCollectionContext');
  const MockAssistantMessage = React.memo(function MockAssistantMessage(props: {
    content: string;
    messageClientId?: string;
  }) {
    const gallery = React.useContext(ImageGalleryContext);
    React.useContext(AttachmentCollectionContext);
    stats.lastGalleryRef = gallery;
    const id = props.messageClientId ?? 'unknown';
    stats.assistantContextRenders.set(id, (stats.assistantContextRenders.get(id) ?? 0) + 1);
    return <div data-testid={`asst-${id}`}>{props.content}</div>;
  });
  return {
    ...actual,
    AssistantMessage: MockAssistantMessage,
  };
});

vi.mock('@/components/chat/UserAgentMessage', () => ({
  UserAgentMessage: (props: { content: string }) => <div>{props.content}</div>,
}));

vi.mock('@/hooks/useMessageNavRailPreference', () => ({
  useMessageNavRailPreference: () => ({ enabled: false }),
}));

import { createGhostCardSpawnIndex } from '@/cindy-brain/ghostCardGallery';
import type { GhostCardSnapshot } from '@/cindy-brain/ghostCardStore';
import { attachBotStartedTasks } from '@/components/chat/BotStartedTasks';
import { collectSessionImageSrcs, MessageStream } from '@/components/chat/MessageStream';
import type { RenderItem } from '@/components/chat/messageWorkGroups';
import { appendPendingQueueItems } from '@/components/chat/pendingQueueItems';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import type { ChatMessage } from '@/lib/makerChatStore';

function buildMessages(): ChatMessage[] {
  const imageUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  const msgs: ChatMessage[] = [
    { clientId: 'u-0', role: 'user', content: 'Review this design', createdAt: '2026-01-01T00:00:00.000Z' },
    {
      clientId: 'tu-img',
      role: 'tool_use',
      content: '',
      toolUseId: 'tool-img',
      toolName: 'Read',
      toolInput: { file_path: '/tmp/design.png' },
    },
    {
      clientId: 'tr-img',
      role: 'tool_result',
      content: JSON.stringify({ xdt_media_produced: [imageUrl] }),
      toolUseId: 'tool-img',
    },
    { clientId: 'a-0', role: 'assistant', content: 'Looks good.', turnCompleted: true },
    {
      clientId: 'ask-1',
      role: 'ask_user',
      content: '',
      askUserRequestId: 'req-1',
      askUserStatus: 'answered',
      askUserQuestions: [
        {
          question: `Approve ${imageUrl}?`,
          header: 'Confirm',
          options: [{ label: 'Yes', description: '' }],
          multiSelect: false,
        },
      ],
      askUserReply: 'Yes',
    },
    { clientId: 'u-live', role: 'user', content: 'Continue' },
    { clientId: 'a-live', role: 'assistant', content: 'Working', isStreaming: true },
  ];
  return msgs;
}

describe('MessageStream hot-path isolation', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    stats.askContextCalls = 0;
    stats.askBubbleRenders = 0;
    stats.lastAskTarget = null;
    stats.assistantContextRenders.clear();
    stats.lastGalleryRef = null;
    stats.ghostSpawnIndexCalls = 0;
    vi.restoreAllMocks();
  });

  it('preserves array references for empty pending queues and items without bot started tasks', () => {
    const msg: ChatMessage = { clientId: 'm-1', role: 'assistant', content: 'Hi' };
    const items: RenderItem[] = [{ type: 'message', key: 'msg-m-1', message: msg }];
    expect(appendPendingQueueItems(items, [], [msg])).toBe(items);
    expect(attachBotStartedTasks(items)).toBe(items);
  });

  it('reuses a precomputed ghost card spawn index without rebuilding per call', () => {
    const byCallId = new Map<string, { status: 'ready'; html: string; height: number }>();
    byCallId.set('c1', { status: 'ready', html: '<div>root</div>', height: 80 });
    byCallId.set('c1:spawn:1', { status: 'ready', html: '<div>child</div>', height: 80 });
    const snapshot = { version: 1, byCallId } as unknown as GhostCardSnapshot;

    stats.ghostSpawnIndexCalls = 0;
    const spawnIndex = createGhostCardSpawnIndex(snapshot);
    expect(stats.ghostSpawnIndexCalls).toBe(1);

    const items: RenderItem[] = Array.from({ length: 20 }, (_, i) => ({
      type: 'message',
      key: `msg-a-${i}`,
      message: { clientId: `a-${i}`, role: 'assistant', content: `Reply ${i}` },
    }));
    for (const item of items) {
      collectSessionImageSrcs([item], undefined, snapshot, true, spawnIndex);
    }
    expect(stats.ghostSpawnIndexCalls).toBe(1);
  });

  it('avoids ask-user context reparsing on streaming deltas and gallery/attachment context churn on non-image appends', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      onSelectionContextMenuAddToChat: () => () => undefined,
      onWindowFocusChange: () => () => undefined,
    };

    let msgs = buildMessages();
    const wrap = (list: ChatMessage[]) => (
      <MemoryRouter>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <MessageStream
              sessionId="stream-isolation-1"
              workingDir="/tmp"
              messages={list}
              historyLoaded
              isSessionStreaming
            />
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </MemoryRouter>
    );

    const view = render(wrap(msgs));
    expect(stats.lastAskTarget).not.toBeNull();
    const initialGalleryRef = stats.lastGalleryRef;

    stats.askContextCalls = 0;
    stats.askBubbleRenders = 0;
    stats.ghostSpawnIndexCalls = 0;
    stats.assistantContextRenders.clear();

    for (let i = 1; i <= 30; i += 1) {
      const tail = msgs[msgs.length - 1]!;
      msgs = [...msgs.slice(0, -1), { ...tail, content: `${tail.content} d${i}` }];
      act(() => {
        view.rerender(wrap(msgs));
      });
    }

    expect(stats.askContextCalls).toBe(0);
    expect(stats.askBubbleRenders).toBe(0);
    expect(stats.ghostSpawnIndexCalls).toBe(0);
    expect(stats.assistantContextRenders.get('a-0') ?? 0).toBe(0);

    for (let k = 0; k < 10; k += 1) {
      msgs = [
        ...msgs.slice(0, -1),
        {
          clientId: `tu-step-${k}`,
          role: 'tool_use',
          content: '',
          toolUseId: `step-${k}`,
          toolName: 'Bash',
          toolInput: { command: 'echo ok' },
        },
        {
          clientId: `tr-step-${k}`,
          role: 'tool_result',
          content: 'ok',
          toolUseId: `step-${k}`,
        },
        msgs[msgs.length - 1]!,
      ];
      act(() => {
        view.rerender(wrap(msgs));
      });
    }

    expect(stats.ghostSpawnIndexCalls).toBe(0);
    expect(stats.assistantContextRenders.get('a-0') ?? 0).toBe(0);
    expect(stats.lastGalleryRef).toBe(initialGalleryRef);

    const addedImageUrl = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    msgs = [
      ...msgs.slice(0, -1),
      {
        clientId: 'u-with-image',
        role: 'user',
        content: 'Check this too',
        images: [{ url: addedImageUrl, mimeType: 'image/png', originalName: 'photo.png' }],
      },
      msgs[msgs.length - 1]!,
    ];
    act(() => {
      view.rerender(wrap(msgs));
    });

    expect(stats.lastGalleryRef).not.toBe(initialGalleryRef);
    expect(stats.lastGalleryRef).toEqual(
      expect.arrayContaining([expect.objectContaining({ src: addedImageUrl })]),
    );
  });
});
