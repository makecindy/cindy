// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stats = vi.hoisted(() => ({
  askContextCalls: 0,
  askBubbleRenders: 0,
  lastAskTarget: null as unknown,
  assistantContextRenders: new Map<string, number>(),
  lastGalleryRef: null as readonly import('@/components/chat/ImageGalleryContext').GalleryImage[] | null,
  ghostSpawnIndexCalls: 0,
  navRailEnabled: false,
  navRailPrefReads: 0,
  navProjectionCalls: [] as Array<{ count: number; enabled: boolean }>,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('@/hooks/useAgentCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useAgentCapabilities')>()),
  useAgentCapabilities: () => ({
    capabilities: null,
    loading: false,
    error: null,
    stale: false,
    refresh: () => undefined,
  }),
}));

vi.mock('@/components/chat/messageNavigationProjection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/chat/messageNavigationProjection')>();
  return {
    ...actual,
    createMessageNavigationProjection: () => {
      const inner = actual.createMessageNavigationProjection();
      return (messages: Parameters<typeof inner>[0], enabled: Parameters<typeof inner>[1]) => {
        stats.navProjectionCalls.push({ count: messages.length, enabled });
        return inner(messages, enabled);
      };
    },
  };
});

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
  useMessageNavRailPreference: () => {
    stats.navRailPrefReads += 1;
    return { enabled: stats.navRailEnabled };
  },
}));

import { createGhostCardSpawnIndex } from '@/cindy-brain/ghostCardGallery';
import {
  __resetGhostCardStoreForTest,
  ingestCardPush,
  type GhostCardSnapshot,
} from '@/cindy-brain/ghostCardStore';
import { attachBotStartedTasks } from '@/components/chat/BotStartedTasks';
import { collectSessionImageSrcs, MessageStream } from '@/components/chat/MessageStream';
import type { RenderItem } from '@/components/chat/messageWorkGroups';
import { appendPendingQueueItems } from '@/components/chat/pendingQueueItems';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import type { ChatMessage } from '@/lib/makerChatStore';

function installStreamTestEnv(): void {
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
}

function buildMessages(): ChatMessage[] {
  const imageUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  return [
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
      askUserQuestions: [{ question: 'Pick a color', header: 'Color', options: [{ label: 'Blue', description: '' }], multiSelect: false }],
      askUserAnswers: { 'Pick a color': 'Blue' },
    },
    {
      clientId: 'tr-ask-context',
      role: 'tool_result',
      content: JSON.stringify({ requestId: 'req-1', message: 'Color picked' }),
      toolUseId: 'tool-ask-1',
    },
    { clientId: 'a-stream', role: 'assistant', content: 'Working', isStreaming: true },
  ];
}

function renderStream(
  list: ChatMessage[],
  props: Partial<React.ComponentProps<typeof MessageStream>> = {},
) {
  return (
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <MessageStream
            sessionId="stream-isolation-1"
            workingDir="/tmp"
            messages={list}
            historyLoaded
            isSessionStreaming
            isPlanTurnWorking={false}
            {...props}
          />
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>
  );
}

describe('MessageStream hot-path isolation', () => {
  beforeEach(() => {
    stats.navRailEnabled = false;
    stats.navRailPrefReads = 0;
    stats.navProjectionCalls = [];
    __resetGhostCardStoreForTest();
  });

  afterEach(() => {
    cleanup();
    __resetGhostCardStoreForTest();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    stats.askContextCalls = 0;
    stats.askBubbleRenders = 0;
    stats.lastAskTarget = null;
    stats.assistantContextRenders.clear();
    stats.lastGalleryRef = null;
    stats.ghostSpawnIndexCalls = 0;
    stats.navRailEnabled = false;
    stats.navRailPrefReads = 0;
    stats.navProjectionCalls = [];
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

  it('keeps an unchanged long reply memoized when a tool result refreshes message objects', () => {
    installStreamTestEnv();
    const reply: ChatMessage = {
      clientId: 'long-reply', role: 'assistant', content: '**unchanged** '.repeat(100), turnCompleted: true,
    };
    const tool: ChatMessage = { clientId: 'call', role: 'tool_use', toolUseId: 'tool', toolName: 'Bash', content: '' };
    const view = render(renderStream([reply, tool]));
    expect(view.getByTestId('asst-long-reply').textContent).toBe(reply.content);
    stats.assistantContextRenders.clear();
    view.rerender(renderStream([
      { ...reply }, tool, { clientId: 'out', role: 'tool_result', toolUseId: 'tool', content: 'done' },
    ]));
    expect(stats.assistantContextRenders.get(reply.clientId) ?? 0).toBe(0);
    expect(view.getByTestId('asst-long-reply').textContent).toBe(reply.content);
  });

  it('avoids ask-user reparsing, nav-rail scanning, and gallery churn on deltas and non-image appends', () => {
    installStreamTestEnv();

    let msgs = buildMessages();
    const view = render(renderStream(msgs));
    expect(stats.lastAskTarget).not.toBeNull();
    expect(stats.navProjectionCalls.length).toBeGreaterThan(0);
    expect(stats.navProjectionCalls.every((c) => c.count === 0 && c.enabled === false)).toBe(true);
    const initialGalleryRef = stats.lastGalleryRef;

    stats.askContextCalls = 0;
    stats.askBubbleRenders = 0;
    stats.ghostSpawnIndexCalls = 0;
    stats.navProjectionCalls = [];
    stats.navRailPrefReads = 0;
    stats.assistantContextRenders.clear();

    for (let i = 1; i <= 30; i += 1) {
      const tail = msgs[msgs.length - 1]!;
      msgs = [...msgs.slice(0, -1), { ...tail, content: `${tail.content} d${i}` }];
      act(() => {
        view.rerender(renderStream(msgs));
      });
    }

    expect(stats.askContextCalls).toBe(0);
    expect(stats.askBubbleRenders).toBe(0);
    expect(stats.ghostSpawnIndexCalls).toBe(0);
    expect(stats.navProjectionCalls).toEqual([]);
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
        view.rerender(renderStream(msgs));
      });
    }

    expect(stats.ghostSpawnIndexCalls).toBe(0);
    expect(stats.navProjectionCalls).toEqual([]);
    expect(stats.assistantContextRenders.get('a-0') ?? 0).toBe(0);
    expect(stats.lastGalleryRef).toBe(initialGalleryRef);

    stats.navRailEnabled = true;
    act(() => {
      view.rerender(renderStream(msgs));
    });
    expect(stats.navProjectionCalls.some((c) => c.enabled === true && c.count > 0)).toBe(true);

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
      view.rerender(renderStream(msgs));
    });

    expect(stats.lastGalleryRef).not.toBe(initialGalleryRef);
    expect(stats.lastGalleryRef).toEqual(
      expect.arrayContaining([expect.objectContaining({ src: addedImageUrl })]),
    );
  });

  it('keeps local workspace-relative markdown gallery stable across non-image appends and refreshes on workingDir or origin changes', () => {
    installStreamTestEnv();

    let msgs: ChatMessage[] = [
      { clientId: 'u-local', role: 'user', content: 'Show architecture' },
      {
        clientId: 'a-local',
        role: 'assistant',
        content: 'Architecture diagram:\n![arch](docs/arch.png)',
        turnCompleted: true,
      },
      { clientId: 'a-tail', role: 'assistant', content: 'Checking...', isStreaming: true },
    ];

    const view = render(
      renderStream(msgs, {
        sessionId: 'local-workspace-session',
        workingDir: '/tmp/workspace-a',
        ownerDeviceId: null,
      }),
    );

    const initialGallery = stats.lastGalleryRef;
    expect(initialGallery).not.toBeNull();
    const initialArch = initialGallery?.find((img) => img.target === 'docs/arch.png');
    expect(initialArch?.workspace?.path).toBe('docs/arch.png');
    expect(initialArch?.workspace?.workingDir).toBe('/tmp/workspace-a');
    expect(initialArch?.workspace?.address('docs/arch.png')).toContain(
      encodeURIComponent('/tmp/workspace-a/docs/arch.png'),
    );

    stats.assistantContextRenders.clear();

    for (let k = 0; k < 10; k += 1) {
      msgs = [
        ...msgs.slice(0, -1),
        {
          clientId: `tu-local-${k}`,
          role: 'tool_use',
          content: '',
          toolUseId: `local-step-${k}`,
          toolName: 'Bash',
          toolInput: { command: 'ls' },
        },
        {
          clientId: `tr-local-${k}`,
          role: 'tool_result',
          content: 'done',
          toolUseId: `local-step-${k}`,
        },
        msgs[msgs.length - 1]!,
      ];
      act(() => {
        view.rerender(
          renderStream(msgs, {
            sessionId: 'local-workspace-session',
            workingDir: '/tmp/workspace-a',
            ownerDeviceId: null,
          }),
        );
      });
    }

    expect(stats.lastGalleryRef).toBe(initialGallery);
    expect(stats.assistantContextRenders.get('a-local') ?? 0).toBe(0);

    act(() => {
      view.rerender(
        renderStream(msgs, {
          sessionId: 'local-workspace-session',
          workingDir: '/tmp/workspace-b',
          ownerDeviceId: null,
        }),
      );
    });

    const afterWorkdirGallery = stats.lastGalleryRef;
    expect(afterWorkdirGallery).not.toBe(initialGallery);
    const updatedArch = afterWorkdirGallery?.find((img) => img.target === 'docs/arch.png');
    expect(updatedArch?.workspace?.workingDir).toBe('/tmp/workspace-b');
    expect(updatedArch?.workspace?.address('docs/arch.png')).toContain(
      encodeURIComponent('/tmp/workspace-b/docs/arch.png'),
    );

    act(() => {
      view.rerender(
        renderStream(msgs, {
          sessionId: 'local-workspace-session',
          workingDir: '/tmp/workspace-b',
          ownerDeviceId: null,
          remoteHostId: 'ssh-host-1',
        }),
      );
    });

    const afterRemoteGallery = stats.lastGalleryRef;
    expect(afterRemoteGallery).not.toBe(afterWorkdirGallery);
    const remoteArch = afterRemoteGallery?.find((img) => img.target === 'docs/arch.png');
    expect(remoteArch?.src).toContain('cindy-remote-media://');
  });

  it('refreshes the gallery when a reply image changes only its caption', () => {
    installStreamTestEnv();
    const src = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const withCaption = (caption: string): ChatMessage[] => [
      { clientId: 'u-caption', role: 'user', content: 'Show the chart' },
      {
        clientId: 'a-caption',
        role: 'assistant',
        content: `\`\`\`cindy-ui\n${JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'pic', kind: 'image', props: { src, alt: 'Chart', caption } })}\n\`\`\``,
        turnCompleted: true,
      },
    ];
    const { rerender } = render(renderStream(withCaption('Before'), { isSessionStreaming: false }));
    const before = stats.lastGalleryRef;
    expect(before).toEqual([expect.objectContaining({ target: src, caption: 'Before' })]);

    rerender(renderStream(withCaption('Before'), { isSessionStreaming: false }));
    expect(stats.lastGalleryRef).toBe(before);

    rerender(renderStream(withCaption('After'), { isSessionStreaming: false }));
    expect(stats.lastGalleryRef).toEqual([expect.objectContaining({ target: src, caption: 'After' })]);
  });

  it('never serves stale gallery cache on stream completion, ask_user image updates, ghost card pushes, or message deletion', () => {
    installStreamTestEnv();

    const streamedImgUrl = 'https://example.com/final-chart.png';
    const askImgUrl = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const ghostImgUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;

    let msgs: ChatMessage[] = [
      { clientId: 'u-0', role: 'user', content: 'Generate media' },
      { clientId: 'a-0', role: 'assistant', content: 'Ready.', turnCompleted: true },
      {
        clientId: 'ask-pending',
        role: 'ask_user',
        content: '',
        askUserRequestId: 'req-pending',
        askUserStatus: 'pending',
        askUserQuestions: [{ question: 'Attach image?', header: 'Img', options: [], multiSelect: false }],
      },
      {
        clientId: 'a-stream-img',
        role: 'assistant',
        content: `Chart:\n![chart](${streamedImgUrl})`,
        isStreaming: true,
      },
    ];

    const view = render(renderStream(msgs, { sessionId: 'stale-cache-session', ownerDeviceId: null }));
    expect(stats.lastGalleryRef?.some((img) => img.src === streamedImgUrl)).toBe(false);

    msgs = msgs.map((m) =>
      m.clientId === 'a-stream-img' ? { ...m, isStreaming: false, turnCompleted: true } : m,
    );
    act(() => {
      view.rerender(
        renderStream(msgs, {
          sessionId: 'stale-cache-session',
          ownerDeviceId: null,
          isSessionStreaming: false,
        }),
      );
    });
    expect(stats.lastGalleryRef?.some((img) => img.src === streamedImgUrl)).toBe(true);

    msgs = msgs.map((m) =>
      m.clientId === 'ask-pending'
        ? {
            ...m,
            askUserStatus: 'answered',
            askUserAnswers: { 'Attach image?': 'Yes' },
            askUserImages: [{ url: askImgUrl, mimeType: 'image/png', originalName: 'ask.png' }],
          }
        : m,
    );
    act(() => {
      view.rerender(
        renderStream(msgs, {
          sessionId: 'stale-cache-session',
          ownerDeviceId: null,
          isSessionStreaming: false,
        }),
      );
    });
    expect(stats.lastGalleryRef?.some((img) => img.src === askImgUrl)).toBe(true);

    act(() => {
      ingestCardPush({
        callId: 'a-0',
        sessionId: 'stale-cache-session',
        ghostId: 'test-ghost',
        toolUseId: null,
        html: `<img src="${ghostImgUrl}" />`,
        height: 120,
        state: 'done',
      });
    });
    expect(stats.lastGalleryRef?.some((img) => img.src === ghostImgUrl)).toBe(true);

    msgs = msgs.filter((m) => m.clientId !== 'a-stream-img');
    act(() => {
      view.rerender(
        renderStream(msgs, {
          sessionId: 'stale-cache-session',
          ownerDeviceId: null,
          isSessionStreaming: false,
        }),
      );
    });
    expect(stats.lastGalleryRef?.some((img) => img.src === streamedImgUrl)).toBe(false);
    expect(stats.lastGalleryRef?.some((img) => img.src === askImgUrl)).toBe(true);
    expect(stats.lastGalleryRef?.some((img) => img.src === ghostImgUrl)).toBe(true);
  });
});
