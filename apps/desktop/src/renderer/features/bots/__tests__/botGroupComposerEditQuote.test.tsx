// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';
import { StrictMode, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDraft, getDraft, saveDraft } from '@/lib/composerDraftStore';
import { createBotGroupOutboxStorage } from '../../../../main/maker-ipc/botGroupOutboxCore';
import type { AttachedFile } from '@/lib/fileTypes';
import { botGroupAttachmentSignature, botGroupDraftDoc } from '../botGroupAttachments';
import { useAttachments } from '@/hooks/useAttachments';
import type { BotGroupMemberView, BotGroupQuoteDisplay, BotGroupQuoteView, BotGroupSendInput, BotGroupSendResult } from '../../../../shared/botGroupChat';
import type { BotGroupOutboxCommandRequest, BotGroupOutboxCommandResult, BotGroupOutboxExecution } from '../../../../shared/botGroupOutboxStorage';
import { BotGroupComposer } from '../BotGroupComposer';
import {
  botGroupSendSignature,
  editBotGroupSend,
  enqueueBotGroupSend,
  getBotGroupOutbox,
  resetBotGroupOutboxForTests,
  retryBotGroupSend,
  startBotGroupOutbox,
} from '../botGroupOutbox';
import { addBotGroupSelectionQuotes } from '../botGroupSelectionQuotes';
import { setBotGroupThreadReplyAttempt } from '../botGroupThreadReplies';

const pluginRead = vi.hoisted(() => ({
  calls: 0,
  pending: [] as Array<{ resolve: () => void; reject: (error?: unknown) => void }>,
}));
vi.mock('../GroupPluginShare', async (importOriginal) => {
  const original = await importOriginal<typeof import('../GroupPluginShare')>();
  return {
    ...original,
    readOrganizationPlugin: vi.fn(() => {
      pluginRead.calls += 1;
      return new Promise<void>((resolve, reject) => { pluginRead.pending.push({ resolve, reject }); });
    }),
  };
});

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

  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])('backs off retryable preparation after unchanged edit resubmission (prior POST 429=%s, another 429=%s)', async (limited, limitedAgain) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const root = mkdtempSync(join(tmpdir(), 'cindy-edit-resubmit-'));
    const openStorage = () => createBotGroupOutboxStorage({
      currentOwner: () => h.owner, boundaryPending: () => false, ownerRoot: () => root,
      retain: async () => async () => {}, release: async () => {},
    });
    let storage = openStorage();
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    h.botGroupOutboxCommand = request => storage.command(sender, request);
    const post = vi.fn<(input: BotGroupSendInput) => Promise<BotGroupSendResult>>()
      .mockImplementation(async input => ({ ok: true, messageId: input.clientId === 'follower' ? 'delivered-follower' : 'delivered' }));
    h.sendBotGroupMessage.mockImplementation((input: BotGroupSendInput, execution: BotGroupOutboxExecution) =>
      storage.send(sender, input, execution, post));
    Object.assign(window.electronAPI.maker, {
      getBotGroup: vi.fn(async () => ({ ok: true, group: { messages: [] } })),
    });
    let cacheReady = true;
    let preparations = 0;
    window.electronAPI.cacheImageFromBuffer = vi.fn(async () => {
      preparations += 1;
      if (preparations > 3) return new Promise<never>(() => {});
      if (!cacheReady) throw new Error('synthetic cache failure');
      return { url: 'cindy-media://blobs/clip.png', filename: 'clip.png' };
    });
    const clip: AttachedFile = { id: 'clip', name: 'clip.png', path: 'clipboard://edit-resubmit', ext: '.png',
      size: 4, category: 'image', mimeType: 'image/png', base64: 'iVBORw==' };
    const fields = { groupId: GROUP_ID, clientId: 'edit-resubmit', text: 'Message with attachment',
      mentions: { all: false, botIds: [] } };
    const signature = botGroupSendSignature(fields, botGroupAttachmentSignature([clip]));
    const snapshot = async () => (await storage.command(sender, { action: 'snapshot', owner: h.owner })).entries[0]!;
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
        for (let turn = 0; turn < 60; turn += 1) await new Promise<void>(resolve => setImmediate(resolve));
      });
    };
    if (limited) {
      post.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR', message: 'limited',
        retryAt: Date.now() + 1_000, postRateLimited: true });
      post.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR', message: 'limited again',
        retryAt: Date.now() + 2_000, postRateLimited: true });
    } else {
      post.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR', message: 'failed' });
    }
    let stop = startBotGroupOutbox();
    try {
      render(<ComposerHarness onQuoteObserved={() => {}} onSetQuoteRef={() => {}} />);
      await act(async () => {
        await enqueueBotGroupSend({ input: fields, signature, draft: fields.text, tracked: [],
          files: [clip], attachmentScope: DRAFT_KEY, enqueueOperationId: 'original-submit' });
      });
      await advance(0);
      expect(post.mock.calls.length).toBe(1);
      const earlier = await snapshot();
      if (limited) {
        expect(earlier.status).toBe('sending');
        await advance(999);
        expect(post.mock.calls.length).toBe(1);
        await advance(1);
        expect(post.mock.calls.length).toBe(2);
        stop();
        await storage.command(sender, { action: 'release', owner: h.owner });
        storage = openStorage();
        stop = startBotGroupOutbox();
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('online'));
        await advance(limitedAgain ? 0 : 6_000);
        expect(post.mock.calls.length).toBe(2);
      }
      const stopped = await snapshot();
      expect(stopped.status).toBe('failed');
      let edited = false;
      await act(async () => { edited = await editBotGroupSend(GROUP_ID, fields.clientId); });
      expect(edited).toBe(true);
      const heldRevision = (await snapshot()).editHold?.revision;
      cacheReady = false;
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'bots.send' })); });
      await advance(0);
      if (limitedAgain) {
        const queued = await snapshot();
        expect(queued.status).toBe('sending');
        expect(queued.retryAt).toBe(stopped.retryAt);
        const remaining = queued.retryAt! - Date.now();
        expect(remaining).toBeGreaterThan(0);
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('online'));
        await advance(0);
        await advance(remaining - 1);
        expect(post.mock.calls.length).toBe(2);
        expect(preparations).toBe(1);
        await advance(1);
      }
      const failed = await snapshot();
      expect(failed.input.clientId).toBe(fields.clientId);
      expect(failed.signature).toBe(signature);
      expect(failed.entryRevision).toBe(heldRevision! + 1);
      expect(failed.enqueueOperationId === earlier.enqueueOperationId).toBe(false);
      expect((failed.files as AttachedFile[])[0]?.path).toBe(clip.path);
      expect(failed.prepared).toBeUndefined();
      expect(failed.status).toBe('failed');
      expect(failed.retryable).toBe(true);
      expect(preparations).toBe(2);
      const postsBeforeRetry = limited ? 2 : 1;
      expect(post.mock.calls.length).toBe(postsBeforeRetry);
      if (limitedAgain) {
        post.mockImplementationOnce(async () => ({ ok: false, errorCode: 'SERVICE_ERROR', message: 'new limit',
          retryAt: Date.now() + 1_000, postRateLimited: true }));
        post.mockImplementationOnce(async () => ({ ok: false, errorCode: 'SERVICE_ERROR', message: 'new limit again',
          retryAt: Date.now() + 1_000, postRateLimited: true }));
      }
      const follower = { ...fields, clientId: 'follower', text: 'Queued behind the replacement' };
      await act(async () => {
        await enqueueBotGroupSend({ input: follower, signature: botGroupSendSignature(follower, '[]'),
          draft: follower.text, tracked: [], files: [], attachmentScope: DRAFT_KEY, enqueueOperationId: 'follower-submit' });
      });
      cacheReady = true;
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      await advance(4_999);
      expect(preparations).toBe(2);
      expect(post.mock.calls.length).toBe(postsBeforeRetry);
      await advance(1);
      expect(preparations).toBe(3);
      expect(post.mock.calls[postsBeforeRetry]?.[0].clientId).toBe(fields.clientId);
      expect(post.mock.calls[postsBeforeRetry]?.[0].attachments?.[0]?.id).toBe(clip.id);
      if (limitedAgain) {
        await advance(6_000);
        expect(post.mock.calls.length).toBe(3);
        expect((await snapshot()).status).toBe('failed');
        expect(preparations).toBe(3);
        expect(getBotGroupOutbox(GROUP_ID).find(row => row.input.clientId === follower.clientId)?.status).toBe('sending');
        await act(async () => { retryBotGroupSend(GROUP_ID, fields.clientId); });
        await advance(0);
        expect(post.mock.calls.length).toBe(4);
        expect(post.mock.calls[3]?.[0].clientId).toBe(fields.clientId);
        expect(post.mock.calls[3]?.[0].attachments?.[0]?.id).toBe(clip.id);
        await advance(6_000);
        expect(post.mock.calls.length).toBe(4);
        expect((await snapshot()).status).toBe('failed');
        expect(getBotGroupOutbox(GROUP_ID).find(row => row.input.clientId === follower.clientId)?.status).toBe('sending');
      } else {
        expect((await snapshot()).messageId).toBe('delivered');
        expect(post.mock.calls.length).toBe(postsBeforeRetry + 2);
        expect(post.mock.calls[postsBeforeRetry + 1]?.[0].clientId).toBe(follower.clientId);
      }
    } finally {
      stop();
      await storage.command(sender, { action: 'release', owner: h.owner });
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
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

interface TopicModeHarnessProps {
  mode?: 'group' | 'thread';
  draftKey?: string;
  initialTopicMode?: boolean;
  initialQuote?: BotGroupQuoteView | null;
  sendReply?: (input: Record<string, unknown>) => Promise<BotGroupSendResult>;
  onQuoteChangeSpy?: (next: BotGroupQuoteView | null) => void;
  onQuoteAcceptedSpy?: (accepted: BotGroupQuoteView) => void;
  onControls: (controls: {
    getQuote: () => BotGroupQuoteView | null;
    setQuote: (next: BotGroupQuoteView | null) => void;
    setTopicMode: (next: boolean) => void;
  }) => void;
}

function TopicModeComposerHarness({
  mode = 'group',
  draftKey = DRAFT_KEY,
  initialTopicMode = false,
  initialQuote = null,
  sendReply,
  onQuoteChangeSpy,
  onQuoteAcceptedSpy,
  onControls,
}: TopicModeHarnessProps) {
  const [topicMode, setTopicMode] = useState(initialTopicMode);
  const [quote, setQuote] = useState<BotGroupQuoteView | null>(initialQuote);
  const attachmentState = useAttachments(draftKey, draftKey);
  const handleQuoteChange = (next: BotGroupQuoteView | null) => {
    onQuoteChangeSpy?.(next);
    setQuote(next);
  };
  const handleQuoteAccepted = (accepted: BotGroupQuoteView) => {
    onQuoteAcceptedSpy?.(accepted);
    setQuote((cur) => (cur?.messageId === accepted.messageId ? null : cur));
  };
  onControls({
    getQuote: () => quote,
    setQuote,
    setTopicMode,
  });
  return (
    <Tooltip.Provider>
      <BotGroupComposer
        mode={mode}
        topicMode={topicMode}
        groupId={GROUP_ID}
        draftKey={draftKey}
        running={false}
        members={MEMBERS}
        attachments={attachmentState}
        attachmentScope={draftKey}
        quote={quote ? { view: quote, display: quoteDisplay(quote) } : null}
        onQuoteChange={handleQuoteChange}
        onQuoteAccepted={handleQuoteAccepted}
        sendReply={sendReply}
      />
    </Tooltip.Provider>
  );
}

describe('BotGroupComposer topic mode hides main-timeline quote drafts', () => {
  const THREAD_DRAFT_KEY = `bot-group:${GROUP_ID}:thread:root-1`;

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
    clearDraft(THREAD_DRAFT_KEY);
    setBotGroupThreadReplyAttempt(THREAD_DRAFT_KEY, null);
    resetBotGroupOutboxForTests();
  });

  const bodyTextbox = () =>
    screen.getByRole('textbox', { name: 'bots.groupChat.composer.label' }) as HTMLTextAreaElement;

  it('hides quote draft in topic mode without auto-expanding, sends without quote in API and outbox, keeps draft, and restores on switch back', async () => {
    const onQuoteChangeSpy = vi.fn();
    const onQuoteAcceptedSpy = vi.fn();
    let controls!: {
      getQuote: () => BotGroupQuoteView | null;
      setQuote: (next: BotGroupQuoteView | null) => void;
      setTopicMode: (next: boolean) => void;
    };

    render(
      <TopicModeComposerHarness
        initialTopicMode={false}
        initialQuote={QUOTE_A}
        onQuoteChangeSpy={onQuoteChangeSpy}
        onQuoteAcceptedSpy={onQuoteAcceptedSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    expect(screen.getByText(QUOTE_A.excerpt)).toBeTruthy();

    act(() => { controls.setTopicMode(true); });
    expect(screen.getByTestId('bot-group-new-topic-button')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'bots.groupChat.composer.label' })).toBeNull();
    expect(screen.queryByText(QUOTE_A.excerpt)).toBeNull();

    fireEvent.click(screen.getByTestId('bot-group-new-topic-button'));
    const topicTextbox = bodyTextbox();
    expect(screen.queryByText(QUOTE_A.excerpt)).toBeNull();

    let resolveTopicSend!: (result: BotGroupSendResult) => void;
    h.sendBotGroupMessage.mockReturnValueOnce(new Promise<BotGroupSendResult>((resolve) => { resolveTopicSend = resolve; }));

    fireEvent.change(topicTextbox, { target: { value: 'New topic without quote' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));

    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    const topicCall = h.sendBotGroupMessage.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(topicCall.text).toBe('New topic without quote');
    expect(topicCall.quote).toBeUndefined();
    const topicOutbox = getBotGroupOutbox(GROUP_ID);
    expect(topicOutbox).toHaveLength(1);
    expect(topicOutbox[0]?.quote).toBeNull();
    expect(topicOutbox[0]?.input.quote).toBeUndefined();

    act(() => { resolveTopicSend({ ok: true, messageId: 'sent-topic-1' }); });
    await waitFor(() => {
      expect(getBotGroupOutbox(GROUP_ID).find((item) => item.input.text === 'New topic without quote')?.status).toBe('sent');
    });

    expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();
    expect(onQuoteChangeSpy).not.toHaveBeenCalled();
    expect(controls.getQuote()?.messageId).toBe(QUOTE_A.messageId);

    act(() => { controls.setTopicMode(false); });
    expect(screen.getByText(QUOTE_A.excerpt)).toBeTruthy();
    const standardTextbox = bodyTextbox();

    let resolveStandardSend!: (result: BotGroupSendResult) => void;
    h.sendBotGroupMessage.mockReturnValueOnce(new Promise<BotGroupSendResult>((resolve) => { resolveStandardSend = resolve; }));

    fireEvent.change(standardTextbox, { target: { value: 'Standard reply after switch back' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));

    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(2));
    const standardCall = h.sendBotGroupMessage.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(standardCall).toMatchObject({
      text: 'Standard reply after switch back',
      quote: { messageId: QUOTE_A.messageId },
    });
    const standardEntry = getBotGroupOutbox(GROUP_ID).find(
      (item) => item.input.text === 'Standard reply after switch back',
    );
    expect(standardEntry?.quote?.messageId).toBe(QUOTE_A.messageId);

    act(() => { resolveStandardSend({ ok: true, messageId: 'sent-standard-1' }); });
    await waitFor(() => {
      expect(getBotGroupOutbox(GROUP_ID).find((item) => item.input.text === 'Standard reply after switch back')?.status).toBe('sent');
      expect(onQuoteAcceptedSpy).toHaveBeenCalledWith(QUOTE_A);
      expect(controls.getQuote()).toBeNull();
    });
  });

  it('keeps quote preview, Escape clear, and quoted sends working inside a thread panel during topic mode', async () => {
    const sendReply = vi.fn(async (_input: Record<string, unknown>) => ({ ok: true as const, messageId: 'thread-reply-1' }));
    const onQuoteChangeSpy = vi.fn();
    const onQuoteAcceptedSpy = vi.fn();
    let controls!: {
      getQuote: () => BotGroupQuoteView | null;
      setQuote: (next: BotGroupQuoteView | null) => void;
      setTopicMode: (next: boolean) => void;
    };

    render(
      <TopicModeComposerHarness
        mode="thread"
        draftKey={THREAD_DRAFT_KEY}
        initialTopicMode={true}
        initialQuote={QUOTE_A}
        sendReply={sendReply}
        onQuoteChangeSpy={onQuoteChangeSpy}
        onQuoteAcceptedSpy={onQuoteAcceptedSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    expect(screen.queryByTestId('bot-group-new-topic-button')).toBeNull();
    expect(screen.getByText(QUOTE_A.excerpt)).toBeTruthy();

    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { textbox.dispatchEvent(escEvent); });
    expect(escEvent.defaultPrevented).toBe(true);
    expect(onQuoteChangeSpy).toHaveBeenCalledWith(null);
    expect(controls.getQuote()).toBeNull();

    act(() => { controls.setQuote(QUOTE_A); });
    expect(screen.getByText(QUOTE_A.excerpt)).toBeTruthy();

    fireEvent.change(textbox, { target: { value: 'Quoted thread reply' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));

    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(1));
    expect(sendReply.mock.calls[0]?.[0]).toMatchObject({
      text: 'Quoted thread reply',
      quote: { messageId: QUOTE_A.messageId },
    });
    await waitFor(() => expect(onQuoteAcceptedSpy).toHaveBeenCalledWith(QUOTE_A));
    expect(controls.getQuote()).toBeNull();
  });

  it('ignores Escape for a hidden quote draft in topic mode without clearing it or calling preventDefault', () => {
    const onQuoteChangeSpy = vi.fn();
    let controls!: {
      getQuote: () => BotGroupQuoteView | null;
      setQuote: (next: BotGroupQuoteView | null) => void;
      setTopicMode: (next: boolean) => void;
    };

    render(
      <TopicModeComposerHarness
        initialTopicMode={true}
        initialQuote={QUOTE_A}
        onQuoteChangeSpy={onQuoteChangeSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    fireEvent.click(screen.getByTestId('bot-group-new-topic-button'));
    const textbox = bodyTextbox();
    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { textbox.dispatchEvent(escEvent); });

    expect(escEvent.defaultPrevented).toBe(false);
    expect(onQuoteChangeSpy).not.toHaveBeenCalled();
    expect(controls.getQuote()?.messageId).toBe(QUOTE_A.messageId);
  });

  it('edits and resends a failed quoted message in topic mode as a plain topic, both with and without a hidden quote draft', async () => {
    const onQuoteChangeSpy = vi.fn();
    let controls!: {
      getQuote: () => BotGroupQuoteView | null;
      setQuote: (next: BotGroupQuoteView | null) => void;
      setTopicMode: (next: boolean) => void;
    };

    render(
      <TopicModeComposerHarness
        initialTopicMode={true}
        initialQuote={QUOTE_B}
        onQuoteChangeSpy={onQuoteChangeSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    const seedFailedQuotedInTopic = async (clientId: string, draft: string) => {
      fireEvent.click(screen.getByTestId('bot-group-new-topic-button'));
      const box = bodyTextbox();
      fireEvent.change(box, { target: { value: 'busy draft' } });
      h.sendBotGroupMessage.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: 'fail' });
      const fields = {
        groupId: GROUP_ID,
        text: draft,
        mentions: { all: false, botIds: [] as string[] },
        quote: { messageId: QUOTE_A.messageId },
      };
      await enqueueBotGroupSend({
        input: { ...fields, clientId },
        signature: botGroupSendSignature({ ...fields, clientId: '' }, '[]'),
        draft,
        tracked: [],
        quote: QUOTE_A,
        files: [],
        attachmentScope: DRAFT_KEY,
      });
      await waitFor(() => {
        expect(getBotGroupOutbox(GROUP_ID).find((item) => item.input.clientId === clientId)?.status).toBe('failed');
      });
      fireEvent.change(box, { target: { value: '' } });
      fireEvent.click(screen.getByTestId('bot-group-topic-composer-close'));
    };

    expect(screen.getByTestId('bot-group-new-topic-button')).toBeTruthy();
    await seedFailedQuotedInTopic('client-topic-edit-with-hidden', 'Failed quoted message 1');
    expect(screen.getByTestId('bot-group-new-topic-button')).toBeTruthy();

    let edited = false;
    await act(async () => {
      edited = await editBotGroupSend(GROUP_ID, 'client-topic-edit-with-hidden');
    });
    expect(edited).toBe(true);
    const topicBox1 = bodyTextbox();
    expect(topicBox1.value).toBe('Failed quoted message 1');
    expect(screen.queryByText(QUOTE_A.excerpt)).toBeNull();
    expect(screen.queryByText(QUOTE_B.excerpt)).toBeNull();
    expect(onQuoteChangeSpy).not.toHaveBeenCalled();
    expect(controls.getQuote()?.messageId).toBe(QUOTE_B.messageId);

    let resolveResend1!: (result: BotGroupSendResult) => void;
    h.sendBotGroupMessage.mockReturnValueOnce(new Promise<BotGroupSendResult>((resolve) => { resolveResend1 = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(2));
    const resend1Call = h.sendBotGroupMessage.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(resend1Call.text).toBe('Failed quoted message 1');
    expect(resend1Call.quote).toBeUndefined();
    const resend1Entry = getBotGroupOutbox(GROUP_ID).find(
      (item) => item.input.text === 'Failed quoted message 1',
    );
    expect(resend1Entry?.quote).toBeNull();
    act(() => { resolveResend1({ ok: true, messageId: 'resent-topic-1' }); });
    await waitFor(() => {
      expect(getBotGroupOutbox(GROUP_ID).find((item) => item.input.text === 'Failed quoted message 1')?.status).toBe('sent');
    });
    expect(controls.getQuote()?.messageId).toBe(QUOTE_B.messageId);

    act(() => { controls.setTopicMode(false); });
    expect(screen.getByText(QUOTE_B.excerpt)).toBeTruthy();
    act(() => {
      controls.setQuote(null);
      controls.setTopicMode(true);
    });
    expect(screen.getByTestId('bot-group-new-topic-button')).toBeTruthy();

    await seedFailedQuotedInTopic('client-topic-edit-no-hidden', 'Failed quoted message 2');
    expect(screen.getByTestId('bot-group-new-topic-button')).toBeTruthy();

    edited = false;
    await act(async () => {
      edited = await editBotGroupSend(GROUP_ID, 'client-topic-edit-no-hidden');
    });
    expect(edited).toBe(true);
    const topicBox2 = bodyTextbox();
    expect(topicBox2.value).toBe('Failed quoted message 2');
    expect(screen.queryByText(QUOTE_A.excerpt)).toBeNull();
    expect(onQuoteChangeSpy).not.toHaveBeenCalled();
    expect(controls.getQuote()).toBeNull();

    let resolveResend2!: (result: BotGroupSendResult) => void;
    h.sendBotGroupMessage.mockReturnValueOnce(new Promise<BotGroupSendResult>((resolve) => { resolveResend2 = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(4));
    const resend2Call = h.sendBotGroupMessage.mock.calls[3]?.[0] as Record<string, unknown>;
    expect(resend2Call.text).toBe('Failed quoted message 2');
    expect(resend2Call.quote).toBeUndefined();
    const resend2Entry = getBotGroupOutbox(GROUP_ID).find(
      (item) => item.input.text === 'Failed quoted message 2',
    );
    expect(resend2Entry?.quote).toBeNull();
    act(() => { resolveResend2({ ok: true, messageId: 'resent-topic-2' }); });
    await waitFor(() => {
      expect(getBotGroupOutbox(GROUP_ID).find((item) => item.input.text === 'Failed quoted message 2')?.status).toBe('sent');
    });
  });

  it('handles mid-send mode switches in both directions under StrictMode without dropping in-flight quote or clearing hidden quote', async () => {
    const onQuoteAcceptedSpy = vi.fn();
    let controls!: {
      getQuote: () => BotGroupQuoteView | null;
      setQuote: (next: BotGroupQuoteView | null) => void;
      setTopicMode: (next: boolean) => void;
    };
    let rev = 0;
    const enqueueRequests: BotGroupOutboxCommandRequest[] = [];
    let releaseEnqueue!: () => void;

    h.sendBotGroupMessage.mockResolvedValue({ ok: true, messageId: 'mid-switch-ok' });
    h.botGroupOutboxCommand = vi.fn(async (req: BotGroupOutboxCommandRequest): Promise<BotGroupOutboxCommandResult> => {
      rev += 1;
      if (req.action === 'enqueue') {
        enqueueRequests.push(req);
        await new Promise<void>((resolve) => { releaseEnqueue = resolve; });
        return {
          ok: true,
          accepted: true,
          owner: h.owner,
          instanceId: 'inst-1',
          revision: rev,
          entries: [{ ...req.entry, status: 'pending', entryRevision: rev, queueOrdinal: rev, createdAt: rev, after: 0 }] as unknown as BotGroupOutboxCommandResult['entries'],
        };
      }
      return { ok: true, owner: h.owner, instanceId: 'inst-1', revision: rev, entries: [] };
    });

    render(
      <StrictMode>
        <TopicModeComposerHarness
          initialTopicMode={false}
          initialQuote={QUOTE_A}
          onQuoteAcceptedSpy={onQuoteAcceptedSpy}
          onControls={(c) => { controls = c; }}
        />
      </StrictMode>,
    );

    const standardBox = bodyTextbox();
    fireEvent.change(standardBox, { target: { value: 'In-flight standard quoted message' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(enqueueRequests).toHaveLength(1));

    act(() => { controls.setTopicMode(true); });
    act(() => { releaseEnqueue(); });
    await waitFor(() => {
      expect(onQuoteAcceptedSpy).toHaveBeenCalledWith(QUOTE_A);
      expect(controls.getQuote()).toBeNull();
      expect(screen.getByTestId('bot-group-new-topic-button')).toBeTruthy();
    });

    expect(enqueueRequests[0]?.action === 'enqueue' && enqueueRequests[0].entry.input.quote).toEqual({ messageId: QUOTE_A.messageId });
    expect(enqueueRequests[0]?.action === 'enqueue' && (enqueueRequests[0].entry.quote as BotGroupQuoteView | null | undefined)?.messageId).toBe(QUOTE_A.messageId);

    act(() => { controls.setQuote(QUOTE_B); });
    fireEvent.click(screen.getByTestId('bot-group-new-topic-button'));
    const topicBox = bodyTextbox();
    expect(topicBox.value).toBe('');
    fireEvent.change(topicBox, { target: { value: 'In-flight topic message' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(enqueueRequests).toHaveLength(2));

    act(() => { controls.setTopicMode(false); });
    act(() => { releaseEnqueue(); });
    await waitFor(() => {
      expect(controls.getQuote()?.messageId).toBe(QUOTE_B.messageId);
      expect(screen.getByText(QUOTE_B.excerpt)).toBeTruthy();
      expect(bodyTextbox().value).toBe('');
    });

    expect(enqueueRequests[1]?.action === 'enqueue' && enqueueRequests[1].entry.input.quote).toBeUndefined();
    expect(enqueueRequests[1]?.action === 'enqueue' && enqueueRequests[1].entry.quote).toBeNull();
  });

  const ORG_PLUGIN = { pluginId: 'c' + '3'.repeat(24), name: 'Org Plugin', organization: true };
  type HarnessControls = {
    getQuote: () => BotGroupQuoteView | null;
    setQuote: (next: BotGroupQuoteView | null) => void;
    setTopicMode: (next: boolean) => void;
  };
  const resetPluginRead = () => {
    pluginRead.calls = 0;
    pluginRead.pending.length = 0;
  };
  const seedOrgDraft = (text: string) => saveDraft(DRAFT_KEY, {
    text: botGroupDraftDoc(text),
    attachments: [],
    botGroupPlugin: ORG_PLUGIN,
  });
  const settlePluginRead = async (index = 0) => {
    await act(async () => {
      pluginRead.pending[index]!.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it('sends the quoted message when the group switches to topic while organization plugin validation is pending', async () => {
    resetPluginRead();
    const onQuoteAcceptedSpy = vi.fn();
    const onQuoteChangeSpy = vi.fn();
    let controls!: HarnessControls;
    seedOrgDraft('Org quote message');
    h.sendBotGroupMessage.mockResolvedValue({ ok: true, messageId: 'sent-org-quote' });

    render(
      <TopicModeComposerHarness
        initialTopicMode={false}
        initialQuote={QUOTE_A}
        onQuoteChangeSpy={onQuoteChangeSpy}
        onQuoteAcceptedSpy={onQuoteAcceptedSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    expect(bodyTextbox().value).toBe('Org quote message');
    expect(screen.getByText(QUOTE_A.excerpt)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(pluginRead.calls).toBe(1));
    expect(h.sendBotGroupMessage).not.toHaveBeenCalled();

    act(() => { controls.setTopicMode(true); });
    await settlePluginRead();

    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    const call = h.sendBotGroupMessage.mock.calls[0]?.[0] as Record<string, unknown>;
    const outbox = getBotGroupOutbox(GROUP_ID);
    expect(call.quote).toEqual({ messageId: QUOTE_A.messageId });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.quote?.messageId).toBe(QUOTE_A.messageId);
    expect(onQuoteAcceptedSpy).toHaveBeenCalledExactlyOnceWith(QUOTE_A);
    expect(onQuoteChangeSpy).not.toHaveBeenCalled();
    expect(controls.getQuote()).toBeNull();
    expect(getDraft(DRAFT_KEY)?.botGroupQuote?.messageId).toBeUndefined();
  });

  it.each([
    ['removes', null],
    ['replaces', QUOTE_B],
  ] as const)('does not send the old quote when the user %s it during organization plugin validation', async (_label, nextQuote) => {
    resetPluginRead();
    const onQuoteAcceptedSpy = vi.fn();
    let controls!: HarnessControls;
    seedOrgDraft('Changed quote message');
    h.sendBotGroupMessage.mockResolvedValue({ ok: true, messageId: 'sent-changed-quote' });

    render(
      <TopicModeComposerHarness
        initialTopicMode={false}
        initialQuote={QUOTE_A}
        onQuoteAcceptedSpy={onQuoteAcceptedSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(pluginRead.calls).toBe(1));
    act(() => { controls.setQuote(nextQuote); });
    await settlePluginRead();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(h.sendBotGroupMessage).not.toHaveBeenCalled();
    expect(controls.getQuote()?.messageId ?? null).toBe(nextQuote?.messageId ?? null);

    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(pluginRead.calls).toBe(2));
    await settlePluginRead(1);
    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(1));

    const call = h.sendBotGroupMessage.mock.calls[0]?.[0] as Record<string, unknown>;
    const outbox = getBotGroupOutbox(GROUP_ID);
    expect(call.quote).toEqual(nextQuote ? { messageId: nextQuote.messageId } : undefined);
    expect(outbox[0]?.quote?.messageId ?? null).toBe(nextQuote?.messageId ?? null);
    if (nextQuote) expect(onQuoteAcceptedSpy).toHaveBeenCalledExactlyOnceWith(nextQuote);
    else expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();
    expect(controls.getQuote()).toBeNull();
  });

  it('sends once with the quote when switching to topic and back during organization plugin validation', async () => {
    resetPluginRead();
    const onQuoteAcceptedSpy = vi.fn();
    let controls!: HarnessControls;
    seedOrgDraft('Round-trip mode message');
    h.sendBotGroupMessage.mockResolvedValue({ ok: true, messageId: 'sent-round-trip' });

    render(
      <TopicModeComposerHarness
        initialTopicMode={false}
        initialQuote={QUOTE_A}
        onQuoteAcceptedSpy={onQuoteAcceptedSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(pluginRead.calls).toBe(1));
    act(() => { controls.setTopicMode(true); });
    act(() => { controls.setTopicMode(false); });
    await settlePluginRead();

    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    const call = h.sendBotGroupMessage.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.quote).toEqual({ messageId: QUOTE_A.messageId });
    expect(getBotGroupOutbox(GROUP_ID)).toHaveLength(1);
    expect(onQuoteAcceptedSpy).toHaveBeenCalledExactlyOnceWith(QUOTE_A);
    expect(controls.getQuote()).toBeNull();
  });

  it('keeps the quote in the composer after organization plugin validation fails and sends it on retry', async () => {
    resetPluginRead();
    const onQuoteAcceptedSpy = vi.fn();
    let controls!: HarnessControls;
    seedOrgDraft('Retry quote message');
    h.sendBotGroupMessage.mockResolvedValue({ ok: true, messageId: 'sent-retry' });

    render(
      <TopicModeComposerHarness
        initialTopicMode={false}
        initialQuote={QUOTE_A}
        onQuoteAcceptedSpy={onQuoteAcceptedSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(pluginRead.calls).toBe(1));
    await act(async () => {
      pluginRead.pending[0]!.reject(new Error('plugin unavailable'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(h.sendBotGroupMessage).not.toHaveBeenCalled());
    expect(controls.getQuote()?.messageId).toBe(QUOTE_A.messageId);
    expect(screen.getByText(QUOTE_A.excerpt)).toBeTruthy();
    expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(pluginRead.calls).toBe(2));
    await settlePluginRead(1);
    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(1));

    const call = h.sendBotGroupMessage.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.quote).toEqual({ messageId: QUOTE_A.messageId });
    expect(getBotGroupOutbox(GROUP_ID)[0]?.quote?.messageId).toBe(QUOTE_A.messageId);
    expect(onQuoteAcceptedSpy).toHaveBeenCalledExactlyOnceWith(QUOTE_A);
    expect(controls.getQuote()).toBeNull();
  });

  it('still sends a topic-mode organization-plugin message without quote and keeps the hidden draft', async () => {
    resetPluginRead();
    const onQuoteAcceptedSpy = vi.fn();
    const onQuoteChangeSpy = vi.fn();
    let controls!: HarnessControls;
    seedOrgDraft('Org topic message');
    h.sendBotGroupMessage.mockResolvedValue({ ok: true, messageId: 'sent-org-topic' });

    render(
      <TopicModeComposerHarness
        initialTopicMode={true}
        initialQuote={QUOTE_A}
        onQuoteChangeSpy={onQuoteChangeSpy}
        onQuoteAcceptedSpy={onQuoteAcceptedSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    expect(screen.queryByText(QUOTE_A.excerpt)).toBeNull();
    fireEvent.click(screen.getByTestId('bot-group-new-topic-button'));
    const topicBox = bodyTextbox();
    expect(topicBox.value).toBe('Org topic message');
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(pluginRead.calls).toBe(1));
    await settlePluginRead();
    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(1));

    const call = h.sendBotGroupMessage.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.text).toBe('Org topic message');
    expect(call.quote).toBeUndefined();
    expect(getBotGroupOutbox(GROUP_ID)[0]?.quote).toBeNull();
    expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();
    expect(onQuoteChangeSpy).not.toHaveBeenCalled();
    expect(controls.getQuote()?.messageId).toBe(QUOTE_A.messageId);

    act(() => { controls.setTopicMode(false); });
    expect(screen.getByText(QUOTE_A.excerpt)).toBeTruthy();
  });

  it('keeps the ordinary no-plugin quoted send unchanged', async () => {
    const onQuoteAcceptedSpy = vi.fn();
    let controls!: HarnessControls;
    h.sendBotGroupMessage.mockResolvedValue({ ok: true, messageId: 'sent-plain' });

    render(
      <TopicModeComposerHarness
        initialTopicMode={false}
        initialQuote={QUOTE_A}
        onQuoteAcceptedSpy={onQuoteAcceptedSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    fireEvent.change(bodyTextbox(), { target: { value: 'Plain quoted message' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(h.sendBotGroupMessage).toHaveBeenCalledTimes(1));

    const call = h.sendBotGroupMessage.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call).toMatchObject({ text: 'Plain quoted message', quote: { messageId: QUOTE_A.messageId } });
    expect(getBotGroupOutbox(GROUP_ID)[0]?.quote?.messageId).toBe(QUOTE_A.messageId);
    expect(onQuoteAcceptedSpy).toHaveBeenCalledExactlyOnceWith(QUOTE_A);
    expect(controls.getQuote()).toBeNull();
  });

  it('keeps the thread-panel quoted reply unchanged', async () => {
    const onQuoteAcceptedSpy = vi.fn();
    let controls!: HarnessControls;
    const sendReply = vi.fn(async (_input: Record<string, unknown>) => ({ ok: true as const, messageId: 'thread-reply-quote-snapshot' }));

    render(
      <TopicModeComposerHarness
        mode="thread"
        draftKey={THREAD_DRAFT_KEY}
        initialTopicMode={true}
        initialQuote={QUOTE_A}
        sendReply={sendReply}
        onQuoteAcceptedSpy={onQuoteAcceptedSpy}
        onControls={(c) => { controls = c; }}
      />,
    );

    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textbox, { target: { value: 'Thread reply with quote' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(sendReply).toHaveBeenCalledTimes(1));
    expect(sendReply.mock.calls[0]?.[0]).toMatchObject({ text: 'Thread reply with quote', quote: { messageId: QUOTE_A.messageId } });
    await waitFor(() => expect(onQuoteAcceptedSpy).toHaveBeenCalledExactlyOnceWith(QUOTE_A));
    expect(controls.getQuote()).toBeNull();
  });

  it('continues CJK ordered lists (1、) and removes empty markers with Backspace in plain textarea drafts', () => {
    render(
      <TopicModeComposerHarness
        mode="thread"
        draftKey={THREAD_DRAFT_KEY}
        initialTopicMode={false}
        initialQuote={null}
        onControls={() => {}}
      />,
    );

    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textbox, { target: { value: '1、买菜' } });
    textbox.setSelectionRange(4, 4);
    fireEvent.keyDown(textbox, { key: 'Enter', shiftKey: true });
    expect(textbox.value).toBe('1、买菜\n2、');

    textbox.setSelectionRange(textbox.value.length, textbox.value.length);
    fireEvent.keyDown(textbox, { key: 'Backspace' });
    expect(textbox.value).toBe('1、买菜\n');

    textbox.readOnly = true;
    fireEvent.change(textbox, { target: { value: '1、只读中' } });
    textbox.setSelectionRange(textbox.value.length, textbox.value.length);
    fireEvent.keyDown(textbox, { key: 'Enter', shiftKey: true });
    expect(textbox.value).toBe('1、只读中');
  });
});
