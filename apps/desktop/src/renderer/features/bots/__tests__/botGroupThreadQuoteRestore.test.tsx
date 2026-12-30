// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDraft, getDraft, saveDraft } from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { useAttachments } from '@/hooks/useAttachments';
import type { BotGroupMemberView, BotGroupQuoteDisplay, BotGroupQuoteView } from '../../../../shared/botGroupChat';
import { BotGroupComposer } from '../BotGroupComposer';
import { addBotGroupSelectionQuotes } from '../botGroupSelectionQuotes';
import { getBotGroupThreadReplyAttempt, setBotGroupThreadReplyAttempt } from '../botGroupThreadReplies';
import { useBotGroupQuoteDraft } from '../useBotGroupQuoteDraft';

vi.mock('../useBotGroupVoiceInput', () => ({
  useBotGroupVoiceInput: ({ text }: { text: string }) => ({
    ownsDraft: () => false,
    displayText: text,
    state: 'idle',
    isBusy: false,
    isListening: false,
    isCaptureReady: false,
    lastError: null,
    shortcutLabel: '',
    start: () => false,
    stop: async () => {},
    cancel: async () => {},
    samplesRef: { current: null },
    noticeProps: { state: 'idle', lastError: null, onRetry: () => {} },
  }),
}));

vi.mock('@/voice-input/useFieldVoiceInput', () => ({
  useFieldVoiceInput: ({ value }: { value: string }) => ({
    displayText: value,
    state: 'idle',
    isBusy: false,
    stop: async () => value,
    noticeProps: { state: 'idle', lastError: null, onRetry: () => {} },
    buttonProps: {
      samplesRef: { current: null },
      state: 'idle',
      disabled: false,
      shortcutLabel: '',
      emptyComposer: !value.trim(),
      onStart: () => false,
      onStop: () => {},
    },
  }),
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('@/contexts/dataOwnerGeneration', async (original) => ({
  ...(await original<typeof import('@/contexts/dataOwnerGeneration')>()),
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner-1', generation: 1 }),
  isDataOwnerGenerationCurrent: () => true,
  isDataOwnerPushCurrent: () => true,
}));

const GROUP_ID = '10000000-0000-4000-8000-000000000002';
const ROOT_ID = 'root-msg-1';
const DRAFT_KEY = `bot-group-thread:${GROUP_ID}:${ROOT_ID}`;

const MEMBERS: BotGroupMemberView[] = [
  {
    botId: 'bot-1',
    actorId: '20000000-0000-4000-8000-000000000001',
    name: 'Mia',
    avatar: 'M',
    avatarColor: '#000',
    status: 'active',
    actorKind: 'bot',
  },
];

const QUOTE_A: BotGroupQuoteView = {
  messageId: 'msg-quote-a',
  authorKind: 'bot',
  authorName: 'Mia',
  excerpt: 'Quoted message A',
  attachmentCount: 0,
  attachmentName: null,
  sequence: 1,
};

const QUOTE_B: BotGroupQuoteView = {
  messageId: 'msg-quote-b',
  authorKind: 'bot',
  authorName: 'Mia',
  excerpt: 'Quoted message B',
  attachmentCount: 0,
  attachmentName: null,
  sequence: 2,
};

const SAMPLE_FILE: AttachedFile = {
  id: 'file-1',
  name: 'photo.png',
  ext: '.png',
  category: 'image',
  mimeType: 'image/png',
  size: 16,
  path: '',
  url: 'cindy-media://blobs/photo.png',
};

function quoteDisplay(view: BotGroupQuoteView): BotGroupQuoteDisplay {
  return {
    state: 'live',
    authorName: view.authorName,
    excerpt: view.excerpt,
    attachmentCount: view.attachmentCount,
    attachmentName: view.attachmentName,
  };
}

type SendReplyFn = NonNullable<Parameters<typeof BotGroupComposer>[0]['sendReply']>;
type SendReplyResult = Awaited<ReturnType<SendReplyFn>>;

function ThreadComposerHarness({
  sendReply,
  onQuoteObserved,
  onSetQuoteRef,
}: {
  sendReply: SendReplyFn;
  onQuoteObserved: (quote: BotGroupQuoteView | null) => void;
  onSetQuoteRef: (setter: (next: BotGroupQuoteView | null) => void) => void;
}) {
  const { quoteDraft, setQuoteDraft, acceptQuote } = useBotGroupQuoteDraft(DRAFT_KEY);
  const attachmentState = useAttachments(DRAFT_KEY, DRAFT_KEY);
  onQuoteObserved(quoteDraft);
  onSetQuoteRef(setQuoteDraft);
  return (
    <Tooltip.Provider>
      <BotGroupComposer
        mode="thread"
        groupId={GROUP_ID}
        draftKey={DRAFT_KEY}
        running={false}
        members={MEMBERS}
        attachments={attachmentState}
        attachmentScope={DRAFT_KEY}
        quote={quoteDraft ? { view: quoteDraft, display: quoteDisplay(quoteDraft) } : null}
        onQuoteChange={setQuoteDraft}
        onQuoteAccepted={acceptQuote}
        sendReply={sendReply}
      />
    </Tooltip.Provider>
  );
}

describe('BotGroupComposer thread reply quote restore', () => {
  beforeEach(() => {
    clearDraft(DRAFT_KEY);
    setBotGroupThreadReplyAttempt(DRAFT_KEY, null);
  });

  afterEach(() => {
    cleanup();
    clearDraft(DRAFT_KEY);
    setBotGroupThreadReplyAttempt(DRAFT_KEY, null);
  });

  it('restores text A together with quote A when switched to quote B during send, and retries with the same clientId', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    let resolveFirst!: (result: SendReplyResult) => void;
    const sendReply = vi.fn<SendReplyFn>()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ ok: true, messageId: 'reply-retried' });

    render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => { setQuote(QUOTE_A); });
    fireEvent.change(textbox, { target: { value: 'Reply for A' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));

    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(1));
    const firstCall = sendReply.mock.calls[0]![0];
    expect(firstCall).toMatchObject({
      text: 'Reply for A',
      quote: { messageId: QUOTE_A.messageId },
    });

    act(() => { setQuote(QUOTE_B); });
    expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);

    await act(async () => {
      resolveFirst({ ok: false, errorCode: 'REQUEST_TIMEOUT' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(textbox.value).toBe('Reply for A');
    expect(observed.quote?.messageId).toBe(QUOTE_A.messageId);
    expect(getDraft(DRAFT_KEY)?.botGroupQuote?.messageId).toBe(QUOTE_A.messageId);
    expect(screen.getByRole('alert').textContent).toBe('bots.groupChat.server.requestFailed');

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(2));
    expect(sendReply.mock.calls[1]![0]).toMatchObject({
      clientId: firstCall.clientId,
      text: 'Reply for A',
      quote: { messageId: QUOTE_A.messageId },
    });
    await waitFor(() => {
      expect(textbox.value).toBe('');
      expect(observed.quote).toBeNull();
    });
    expect(getBotGroupThreadReplyAttempt(DRAFT_KEY)).toBeUndefined();
  });

  it('clears quote B when an originally unquoted reply fails with an empty textbox', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    let resolveFirst!: (result: SendReplyResult) => void;
    const sendReply = vi.fn<SendReplyFn>(
      () => new Promise((resolve) => { resolveFirst = resolve; }),
    );

    render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textbox, { target: { value: 'Plain reply' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(1));

    act(() => { setQuote(QUOTE_B); });
    expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);

    await act(async () => {
      resolveFirst({ ok: false, errorCode: 'REQUEST_TIMEOUT' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(textbox.value).toBe('Plain reply');
    expect(observed.quote).toBeNull();
    expect(getDraft(DRAFT_KEY)?.botGroupQuote).toBeUndefined();
  });

  it('restores both text and quote A when send fails without switching quote, and clears after retry', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    const sendReply = vi.fn<SendReplyFn>()
      .mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT' })
      .mockResolvedValueOnce({ ok: true, messageId: 'reply-ok' });

    render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => { setQuote(QUOTE_A); });
    fireEvent.change(textbox, { target: { value: 'Retry with A' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));

    await waitFor(() => expect(textbox.value).toBe('Retry with A'));
    expect(observed.quote?.messageId).toBe(QUOTE_A.messageId);

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(2));
    expect(sendReply.mock.calls[1]![0]).toMatchObject({
      clientId: sendReply.mock.calls[0]![0].clientId,
      text: 'Retry with A',
      quote: { messageId: QUOTE_A.messageId },
    });
    await waitFor(() => {
      expect(textbox.value).toBe('');
      expect(observed.quote).toBeNull();
    });
  });

  it('keeps new text and quote B untouched when the user already typed under quote B before A fails', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    let resolveFirst!: (result: SendReplyResult) => void;
    const sendReply = vi.fn<SendReplyFn>(
      () => new Promise((resolve) => { resolveFirst = resolve; }),
    );

    render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => { setQuote(QUOTE_A); });
    fireEvent.change(textbox, { target: { value: 'Reply for A' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(1));

    act(() => { setQuote(QUOTE_B); });
    fireEvent.change(textbox, { target: { value: 'New reply for B' } });

    await act(async () => {
      resolveFirst({ ok: false, errorCode: 'REQUEST_TIMEOUT' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(textbox.value).toBe('New reply for B');
    expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);
    expect(getDraft(DRAFT_KEY)?.botGroupQuote?.messageId).toBe(QUOTE_B.messageId);
  });

  it('keeps text and quote paired as A when failure happens while the thread panel is closed and then reopened', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    let resolveFirst!: (result: SendReplyResult) => void;
    const sendReply = vi.fn<SendReplyFn>(
      () => new Promise((resolve) => { resolveFirst = resolve; }),
    );

    const view = render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => { setQuote(QUOTE_A); });
    fireEvent.change(textbox, { target: { value: 'Closed panel reply for A' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(1));

    act(() => { setQuote(QUOTE_B); });
    view.unmount();

    await act(async () => {
      resolveFirst({ ok: false, errorCode: 'REQUEST_TIMEOUT' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    const reopenedTextbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(reopenedTextbox.value).toBe('Closed panel reply for A');
    expect(observed.quote?.messageId).toBe(QUOTE_A.messageId);
    expect(getDraft(DRAFT_KEY)?.botGroupQuote?.messageId).toBe(QUOTE_A.messageId);
  });

  it('keeps quote B intact when an in-flight quote-A reply succeeds', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    let resolveFirst!: (result: SendReplyResult) => void;
    const sendReply = vi.fn<SendReplyFn>(
      () => new Promise((resolve) => { resolveFirst = resolve; }),
    );

    render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => { setQuote(QUOTE_A); });
    fireEvent.change(textbox, { target: { value: 'Succeeds with A' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(1));

    act(() => { setQuote(QUOTE_B); });
    await act(async () => {
      resolveFirst({ ok: true, messageId: 'reply-sent' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(textbox.value).toBe('');
    expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);
    expect(getBotGroupThreadReplyAttempt(DRAFT_KEY)).toBeUndefined();
  });

  it('keeps quote B and mints a new clientId after reopen for a failed file-only reply', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    saveDraft(DRAFT_KEY, { text: null, attachments: [SAMPLE_FILE], botGroupQuote: QUOTE_A });
    const sendReply = vi.fn<SendReplyFn>()
      .mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT' })
      .mockResolvedValueOnce({ ok: true, messageId: 'file-sent' });

    const view = render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await screen.findByRole('alert');
    const firstCall = sendReply.mock.calls[0]![0];
    expect(firstCall.quote).toEqual({ messageId: QUOTE_A.messageId });
    expect(firstCall.attachments).toHaveLength(1);

    act(() => { setQuote(QUOTE_B); });
    view.unmount();

    render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(2));
    const secondCall = sendReply.mock.calls[1]![0];
    expect(secondCall.quote).toEqual({ messageId: QUOTE_B.messageId });
    expect(secondCall.attachments).toHaveLength(1);
    expect(secondCall.clientId).not.toBe(firstCall.clientId);
  });

  it('keeps quote B and mints a new clientId after reopen for a failed plugin-only reply', async () => {
    const pluginId = 'c' + 'p'.repeat(24);
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    saveDraft(DRAFT_KEY, {
      text: null,
      attachments: [],
      botGroupQuote: QUOTE_A,
      botGroupPlugin: { pluginId, name: 'Demo Plugin', organization: false, reference: 'https://share.example/s/' + 's'.repeat(32) },
    });
    const sendReply = vi.fn<SendReplyFn>()
      .mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT' })
      .mockResolvedValueOnce({ ok: true, messageId: 'plugin-sent' });

    const view = render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await screen.findByRole('alert');
    const firstCall = sendReply.mock.calls[0]![0];
    expect(firstCall.quote).toEqual({ messageId: QUOTE_A.messageId });
    expect(firstCall.text).toBe('');
    expect(firstCall.pluginCard).toMatchObject({ namespace: 'cindy.plugin', data: { pluginId, scope: 'public' } });

    act(() => { setQuote(QUOTE_B); });
    view.unmount();

    render(
      <ThreadComposerHarness
        sendReply={sendReply}
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );

    expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(2));
    const secondCall = sendReply.mock.calls[1]![0];
    expect(secondCall.quote).toEqual({ messageId: QUOTE_B.messageId });
    expect(secondCall.text).toBe('');
    expect(secondCall.pluginCard).toEqual(firstCall.pluginCard);
    expect(secondCall.attachments).toBeUndefined();
    expect(secondCall.clientId).not.toBe(firstCall.clientId);
  });

  it.each(['switch-to-b', 'escape-clear'] as const)(
    'respects %s after reopen for a failed selection-quote-only reply and mints a new clientId',
    async (action) => {
      const observed = { quote: null as BotGroupQuoteView | null };
      let setQuote!: (next: BotGroupQuoteView | null) => void;
      saveDraft(DRAFT_KEY, { text: null, attachments: [], botGroupQuote: QUOTE_A });
      addBotGroupSelectionQuotes(DRAFT_KEY, [{ authorName: 'Mia', text: 'Excerpt text' }]);
      const sendReply = vi.fn<SendReplyFn>()
        .mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT' })
        .mockResolvedValueOnce({ ok: true, messageId: 'selection-sent' });

      const view = render(
        <ThreadComposerHarness
          sendReply={sendReply}
          onQuoteObserved={(q) => { observed.quote = q; }}
          onSetQuoteRef={(fn) => { setQuote = fn; }}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
      await screen.findByRole('alert');
      const firstCall = sendReply.mock.calls[0]![0];
      expect(firstCall.quote).toEqual({ messageId: QUOTE_A.messageId });
      expect(firstCall.text).toContain('Excerpt text');

      if (action === 'switch-to-b') {
        act(() => { setQuote(QUOTE_B); });
      } else {
        const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
        fireEvent.keyDown(textbox, { key: 'Escape' });
      }
      view.unmount();

      render(
        <ThreadComposerHarness
          sendReply={sendReply}
          onQuoteObserved={(q) => { observed.quote = q; }}
          onSetQuoteRef={(fn) => { setQuote = fn; }}
        />,
      );

      if (action === 'switch-to-b') {
        expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);
      } else {
        expect(observed.quote).toBeNull();
      }
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
      await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(2));
      const secondCall = sendReply.mock.calls[1]![0];
      expect(secondCall.quote).toEqual(
        action === 'switch-to-b' ? { messageId: QUOTE_B.messageId } : undefined,
      );
      expect(secondCall.text).toContain('Excerpt text');
      expect(secondCall.attachments).toBeUndefined();
      expect(secondCall.clientId).not.toBe(firstCall.clientId);
    },
  );
});
