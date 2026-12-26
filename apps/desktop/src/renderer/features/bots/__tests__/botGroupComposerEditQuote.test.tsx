// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDraft } from '@/lib/composerDraftStore';
import { useAttachments } from '@/hooks/useAttachments';
import type { BotGroupMemberView, BotGroupQuoteDisplay, BotGroupQuoteView, BotGroupSendResult } from '../../../../shared/botGroupChat';
import type { BotGroupOutboxCommandRequest, BotGroupOutboxCommandResult } from '../../../../shared/botGroupOutboxStorage';
import { BotGroupComposer } from '../BotGroupComposer';
import {
  botGroupSendSignature,
  editBotGroupSend,
  enqueueBotGroupSend,
  getBotGroupOutbox,
  resetBotGroupOutboxForTests,
} from '../botGroupOutbox';
import { addBotGroupSelectionQuotes } from '../botGroupSelectionQuotes';

vi.mock('../useBotGroupVoiceInput', () => {
  const ownsDraft = () => false;
  return {
    useBotGroupVoiceInput: ({ text }: { text: string }) => ({
      ownsDraft,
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
  };
});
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

const h = vi.hoisted(() => ({
  sendBotGroupMessage: vi.fn(),
  botGroupOutboxCommand: undefined as undefined | ((req: BotGroupOutboxCommandRequest) => Promise<BotGroupOutboxCommandResult>),
  toastError: vi.fn(),
  owner: { dataOwnerId: 'owner-1', generation: 1 },
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/contexts/dataOwnerGeneration', async (original) => ({
  ...(await original<typeof import('@/contexts/dataOwnerGeneration')>()),
  getDataOwnerGeneration: () => h.owner,
  isDataOwnerGenerationCurrent: () => true,
  isDataOwnerPushCurrent: () => true,
}));
vi.mock('@/lib/toast', () => ({
  toast: {
    error: (...args: unknown[]) => h.toastError(...args),
    warning: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}));

const GROUP_ID = '10000000-0000-4000-8000-000000000001';
const DRAFT_KEY = `bot-group:${GROUP_ID}`;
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
  excerpt: 'Original quoted message A',
  attachmentCount: 0,
  attachmentName: null,
  sequence: 1,
};

const QUOTE_B: BotGroupQuoteView = {
  messageId: 'msg-quote-b',
  authorKind: 'bot',
  authorName: 'Mia',
  excerpt: 'Existing composer quote B',
  attachmentCount: 0,
  attachmentName: null,
  sequence: 2,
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

function ComposerHarness({
  onQuoteObserved,
  onSetQuoteRef,
}: {
  onQuoteObserved: (quote: BotGroupQuoteView | null) => void;
  onSetQuoteRef: (setter: (next: BotGroupQuoteView | null) => void) => void;
}) {
  const [quote, setQuote] = useState<BotGroupQuoteView | null>(null);
  const attachmentState = useAttachments(DRAFT_KEY, DRAFT_KEY);
  onQuoteObserved(quote);
  onSetQuoteRef(setQuote);
  return (
    <Tooltip.Provider>
      <BotGroupComposer
        groupId={GROUP_ID}
        draftKey={DRAFT_KEY}
        running={false}
        members={MEMBERS}
        attachments={attachmentState}
        attachmentScope={DRAFT_KEY}
        quote={quote ? { view: quote, display: quoteDisplay(quote) } : null}
        onQuoteChange={setQuote}
      />
    </Tooltip.Provider>
  );
}

describe('BotGroupComposer restore guard with existing quote', () => {
  beforeEach(() => {
    resetBotGroupOutboxForTests();
    h.sendBotGroupMessage.mockReset();
    h.botGroupOutboxCommand = undefined;
    h.toastError.mockReset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        maker: {
          listBotGroups: vi.fn(async () => []),
          sendBotGroupMessage: (...args: unknown[]) => h.sendBotGroupMessage(...args),
          get botGroupOutboxCommand() {
            return h.botGroupOutboxCommand;
          },
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    clearDraft(DRAFT_KEY);
    resetBotGroupOutboxForTests();
  });

  async function failSendWhileComposerBusy(
    clientId: string,
    draft: string,
    quote: BotGroupQuoteView | null,
    textbox: HTMLTextAreaElement,
  ) {
    fireEvent.change(textbox, { target: { value: 'temporary draft' } });
    h.sendBotGroupMessage.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: 'fail' });
    const fields = {
      groupId: GROUP_ID,
      text: draft,
      mentions: { all: false, botIds: [] as string[] },
      ...(quote ? { quote: { messageId: quote.messageId } } : {}),
    };
    await enqueueBotGroupSend({
      input: { ...fields, clientId },
      signature: botGroupSendSignature({ ...fields, clientId: '' }, '[]'),
      draft,
      tracked: [],
      quote,
      files: [],
      attachmentScope: DRAFT_KEY,
    });
    await waitFor(() => {
      const entry = getBotGroupOutbox(GROUP_ID).find((item) => item.input.clientId === clientId);
      expect(entry?.status).toBe('failed');
    });
    fireEvent.change(textbox, { target: { value: '' } });
  }

  it('blocks editing a failed quoted message when composer holds another quote and restores the original quote once cleared', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    render(
      <ComposerHarness
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );
    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    const clientId = 'client-failed-quote-a';
    await failSendWhileComposerBusy(clientId, 'Retry message for A', QUOTE_A, textbox);

    act(() => { setQuote(QUOTE_B); });
    expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);

    let edited = true;
    await act(async () => {
      edited = await editBotGroupSend(GROUP_ID, clientId);
    });
    expect(edited).toBe(false);
    expect(textbox.value).toBe('');
    expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);
    const retained = getBotGroupOutbox(GROUP_ID).find((item) => item.input.clientId === clientId);
    expect(retained?.status).toBe('failed');
    expect(retained?.draft).toBe('Retry message for A');
    expect(retained?.quote?.messageId).toBe(QUOTE_A.messageId);

    act(() => { setQuote(null); });
    await act(async () => {
      edited = await editBotGroupSend(GROUP_ID, clientId);
    });
    expect(edited).toBe(true);
    expect(textbox.value).toBe('Retry message for A');
    expect(observed.quote?.messageId).toBe(QUOTE_A.messageId);

    h.sendBotGroupMessage.mockResolvedValueOnce({ ok: true, messageId: 'sent-after-edit' });
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(2));
    expect(h.sendBotGroupMessage.mock.calls[1]?.[0]).toMatchObject({
      text: 'Retry message for A',
      quote: { messageId: QUOTE_A.messageId },
    });
  });

  it('blocks editing an unquoted failed message when composer holds a quote and keeps the quote separate', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    render(
      <ComposerHarness
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );
    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    const clientId = 'client-failed-no-quote';
    await failSendWhileComposerBusy(clientId, 'Plain failed message', null, textbox);

    act(() => { setQuote(QUOTE_B); });
    let edited = true;
    await act(async () => {
      edited = await editBotGroupSend(GROUP_ID, clientId);
    });
    expect(edited).toBe(false);
    expect(textbox.value).toBe('');
    expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);
    expect(getBotGroupOutbox(GROUP_ID).find((item) => item.input.clientId === clientId)?.draft).toBe('Plain failed message');

    act(() => { setQuote(null); });
    await act(async () => {
      edited = await editBotGroupSend(GROUP_ID, clientId);
    });
    expect(edited).toBe(true);
    expect(textbox.value).toBe('Plain failed message');
    expect(observed.quote).toBeNull();
  });

  it('keeps the failed message and its original quote in the outbox when auto-refill is blocked by an existing composer quote', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    let resolveSend!: (result: BotGroupSendResult) => void;
    h.sendBotGroupMessage.mockReturnValueOnce(new Promise<BotGroupSendResult>((resolve) => { resolveSend = resolve; }));

    render(
      <ComposerHarness
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );
    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    const clientId = 'client-auto-refill-blocked';
    const fields = {
      groupId: GROUP_ID,
      text: 'Auto refill message with A',
      mentions: { all: false, botIds: [] as string[] },
      quote: { messageId: QUOTE_A.messageId },
    };
    await enqueueBotGroupSend({
      input: { ...fields, clientId },
      signature: botGroupSendSignature({ ...fields, clientId: '' }, '[]'),
      draft: 'Auto refill message with A',
      tracked: [],
      quote: QUOTE_A,
      files: [],
      attachmentScope: DRAFT_KEY,
    });
    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(1));

    act(() => { setQuote(QUOTE_B); });
    await act(async () => {
      resolveSend({ ok: false, errorCode: 'INTERNAL', message: 'fail' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(textbox.value).toBe('');
    expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);
    expect(h.toastError).toHaveBeenCalledTimes(1);
    const retained = getBotGroupOutbox(GROUP_ID).find((item) => item.input.clientId === clientId);
    expect(retained?.status).toBe('failed');
    expect(retained?.draft).toBe('Auto refill message with A');
    expect(retained?.quote?.messageId).toBe(QUOTE_A.messageId);

    act(() => { setQuote(null); });
    let edited = false;
    await act(async () => {
      edited = await editBotGroupSend(GROUP_ID, clientId);
    });
    expect(edited).toBe(true);
    expect(textbox.value).toBe('Auto refill message with A');
    expect(observed.quote?.messageId).toBe(QUOTE_A.messageId);
    expect(getBotGroupOutbox(GROUP_ID).find((item) => item.input.clientId === clientId)).toBeUndefined();
  });

  it('auto-refills both text and quote when a quoted send fails with an empty composer', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    h.sendBotGroupMessage.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: 'fail' });

    render(
      <ComposerHarness
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );
    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => { setQuote(QUOTE_A); });
    fireEvent.change(textbox, { target: { value: 'Quoted message to auto-refill' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));

    await waitFor(() => expect(textbox.value).toBe('Quoted message to auto-refill'));
    expect(observed.quote?.messageId).toBe(QUOTE_A.messageId);
    expect(getBotGroupOutbox(GROUP_ID)).toEqual([]);
  });

  it('blocks coordinated edit before claiming when composer holds a quote and re-checks quote or selection quote after edit claim', async () => {
    const observed = { quote: null as BotGroupQuoteView | null };
    let setQuote!: (next: BotGroupQuoteView | null) => void;
    const failedClientId = 'client-coord-failed';
    let rev = 1;
    let resolveEdit!: () => void;
    let deferEdit = false;

    const baseEntry = {
      input: {
        groupId: GROUP_ID,
        clientId: failedClientId,
        text: 'Coordinated failed message',
        mentions: { all: false, botIds: [] as string[] },
        quote: { messageId: QUOTE_A.messageId },
      },
      signature: 'sig-coord',
      draft: 'Coordinated failed message',
      tracked: [],
      quote: QUOTE_A,
      files: [],
      attachments: [],
      attachmentScope: DRAFT_KEY,
      status: 'failed' as const,
      entryRevision: 1,
      queueOrdinal: 1,
      createdAt: 1,
      after: 0,
    };

    const command = vi.fn(async (req: BotGroupOutboxCommandRequest): Promise<BotGroupOutboxCommandResult> => {
      rev += 1;
      if (req.action === 'edit') {
        const held = { ...baseEntry, editHold: { operationId: req.operationId, revision: rev } };
        const result: BotGroupOutboxCommandResult = {
          ok: true,
          owner: h.owner,
          instanceId: 'inst-1',
          revision: rev,
          entries: [held] as unknown as BotGroupOutboxCommandResult['entries'],
        };
        if (deferEdit) {
          return new Promise<BotGroupOutboxCommandResult>((resolve) => {
            resolveEdit = () => resolve(result);
          });
        }
        return result;
      }
      return {
        ok: true,
        owner: h.owner,
        instanceId: 'inst-1',
        revision: rev,
        entries: [baseEntry] as unknown as BotGroupOutboxCommandResult['entries'],
      };
    });
    h.botGroupOutboxCommand = command;

    render(
      <ComposerHarness
        onQuoteObserved={(q) => { observed.quote = q; }}
        onSetQuoteRef={(fn) => { setQuote = fn; }}
      />,
    );
    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;

    const { startBotGroupOutbox } = await import('../botGroupOutbox');
    const stop = startBotGroupOutbox();
    try {
      await waitFor(() => expect(getBotGroupOutbox(GROUP_ID)).toHaveLength(1));

      act(() => { setQuote(QUOTE_B); });
      let edited = true;
      await act(async () => {
        edited = await editBotGroupSend(GROUP_ID, failedClientId);
      });
      expect(edited).toBe(false);
      expect(command.mock.calls.some(([req]) => req.action === 'edit')).toBe(false);
      expect(textbox.value).toBe('');

      act(() => { setQuote(null); });
      deferEdit = true;
      let editPromise!: Promise<boolean>;
      act(() => { editPromise = editBotGroupSend(GROUP_ID, failedClientId); });
      await waitFor(() => expect(command.mock.calls.filter(([req]) => req.action === 'edit')).toHaveLength(1));

      act(() => { setQuote(QUOTE_B); });
      await act(async () => {
        resolveEdit();
        edited = await editPromise;
      });
      expect(edited).toBe(false);
      expect(textbox.value).toBe('');
      expect(observed.quote?.messageId).toBe(QUOTE_B.messageId);

      act(() => { setQuote(null); });
      act(() => { editPromise = editBotGroupSend(GROUP_ID, failedClientId); });
      await waitFor(() => expect(command.mock.calls.filter(([req]) => req.action === 'edit')).toHaveLength(2));

      act(() => {
        addBotGroupSelectionQuotes(DRAFT_KEY, [{ authorName: 'Mia', text: 'selected text' }]);
      });
      await act(async () => {
        resolveEdit();
        edited = await editPromise;
      });
      expect(edited).toBe(false);
      expect(textbox.value).toBe('');
    } finally {
      stop();
    }
  });
});
