// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { collectUnsentWork } from '@/lib/unsentWork';
import { clearDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { useAttachments } from '@/hooks/useAttachments';
import type { BotGroupMemberView } from '../../../../shared/botGroupChat';
import { BotGroupComposer } from '../BotGroupComposer';
import { editBotGroupSend, resetBotGroupOutboxForTests } from '../botGroupOutbox';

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
  cacheImageFromBuffer: vi.fn(),
  cleanupCachedImages: vi.fn(),
  readImageFromClipboard: vi.fn(),
  prepareBotGroupAttachmentsForSend: vi.fn(),
  sendBotGroupMessage: vi.fn(),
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
vi.mock('../botGroupAttachments', async (original) => ({
  ...(await original<typeof import('../botGroupAttachments')>()),
  prepareBotGroupAttachmentsForSend: (...args: unknown[]) => h.prepareBotGroupAttachmentsForSend(...args),
}));

const GROUP_ID = '10000000-0000-4000-8000-000000000001';
const MAIN_DRAFT_KEY = `bot-group:${GROUP_ID}`;
const THREAD_DRAFT_KEY = `bot-group-thread:${GROUP_ID}:msg-1`;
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

function pasteImage(target: HTMLElement, bytes: number[], name: string) {
  const data = new Uint8Array(bytes);
  const shot = Object.assign(new File([data], name, { type: 'image/png' }), {
    arrayBuffer: async () => data.buffer,
  });
  const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(pasteEvent, 'clipboardData', {
    value: {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => shot }],
      getData: () => '',
    },
  });
  fireEvent(target, pasteEvent);
}

beforeEach(() => {
  resetBotGroupOutboxForTests();
  h.cacheImageFromBuffer.mockReset();
  h.cleanupCachedImages.mockReset().mockResolvedValue(undefined);
  h.readImageFromClipboard.mockReset().mockResolvedValue(null);
  h.sendBotGroupMessage.mockReset().mockResolvedValue({ ok: true, messageId: 'sent-1' });
  h.prepareBotGroupAttachmentsForSend.mockReset().mockImplementation(async (files: Array<{ id: string; name: string; url?: string; mimeType: string; size: number }>) =>
    files.map((file) => ({
      id: file.id,
      kind: 'image' as const,
      name: file.name,
      mimeType: file.mimeType,
      size: file.size,
      url: file.url ?? 'xdt-image://fallback.png',
    })),
  );
  window.electronAPI = {
    cacheImageFromBuffer: h.cacheImageFromBuffer,
    cleanupCachedImages: h.cleanupCachedImages,
    readImageFromClipboard: h.readImageFromClipboard,
    getFilePath: () => '',
    platform: 'darwin',
    maker: {
      listBotGroups: vi.fn(),
      sendBotGroupMessage: h.sendBotGroupMessage,
    },
  } as unknown as typeof window.electronAPI;
});

afterEach(() => {
  cleanup();
  resetBotGroupOutboxForTests();
  clearDraft(MAIN_DRAFT_KEY);
  clearDraft(THREAD_DRAFT_KEY);
  vi.restoreAllMocks();
});

it('shows placeholder, blocks send until ready or cancelled, and restores send after failure in BotGroupComposer thread reply', async () => {
  let resolveStuck!: (value: { url: string }) => void;
  let resolveSecond!: (value: { url: string }) => void;
  let rejectThird!: (err: Error) => void;
  h.cacheImageFromBuffer
    .mockReturnValueOnce(new Promise<{ url: string }>((resolve) => { resolveStuck = resolve; }))
    .mockReturnValueOnce(new Promise<{ url: string }>((resolve) => { resolveSecond = resolve; }))
    .mockReturnValueOnce(new Promise<{ url: string }>((_resolve, reject) => { rejectThird = reject; }));
  const sendReply = vi.fn().mockResolvedValue({ ok: true, messageId: 'reply-1' });

  let threadAttachments!: ReturnType<typeof useAttachments>;
  function ThreadComposer() {
    const attachmentState = useAttachments(THREAD_DRAFT_KEY);
    threadAttachments = attachmentState;
    return (
      <Tooltip.Provider>
        <BotGroupComposer
          mode="thread"
          groupId={GROUP_ID}
          draftKey={THREAD_DRAFT_KEY}
          members={MEMBERS}
          running={false}
          attachments={attachmentState}
          attachmentScope={THREAD_DRAFT_KEY}
          sendReply={sendReply}
        />
      </Tooltip.Provider>
    );
  }

  render(<ThreadComposer />);
  const input = screen.getByRole('textbox') as HTMLTextAreaElement;
  expect(await collectUnsentWork()).toEqual([]);
  fireEvent.change(input, { target: { value: 'Group reply with screenshot' } });
  expect(await collectUnsentWork()).toEqual(['draft']);

  pasteImage(input, [1, 2, 3, 4], 'stuck.png');
  await waitFor(() => expect(h.cacheImageFromBuffer).toHaveBeenCalledTimes(1));
  expect(await collectUnsentWork()).toEqual(expect.arrayContaining(['draft', 'attachment']));

  const sendButton = screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }) as HTMLButtonElement;
  expect(sendButton.disabled).toBe(true);
  expect(document.querySelector('[data-pending-image]')).not.toBeNull();
  fireEvent.click(sendButton);
  expect(sendReply).not.toHaveBeenCalled();

  const removePendingBtn = screen.getByRole('button', { name: /^Remove clipboard-/ });
  fireEvent.click(removePendingBtn);
  await waitFor(() => expect(sendButton.disabled).toBe(false));
  expect(document.querySelector('[data-pending-image]')).toBeNull();
  expect(input.value).toBe('Group reply with screenshot');

  await act(async () => { resolveStuck({ url: 'xdt-image://group/cancelled.png' }); });
  expect(h.cleanupCachedImages).toHaveBeenCalledWith(['xdt-image://group/cancelled.png']);
  expect(threadAttachments.attachments).toHaveLength(0);

  pasteImage(input, [5, 6, 7, 8], 'ready.png');
  await waitFor(() => expect(h.cacheImageFromBuffer).toHaveBeenCalledTimes(2));
  expect(sendButton.disabled).toBe(true);
  await act(async () => { resolveSecond({ url: 'xdt-image://group/ready.png' }); });
  await waitFor(() => expect(sendButton.disabled).toBe(false));
  expect(threadAttachments.attachments).toHaveLength(1);

  fireEvent.click(sendButton);
  await waitFor(() => expect(sendReply).toHaveBeenCalledOnce());
  expect(sendReply.mock.calls[0][0].text).toBe('Group reply with screenshot');
  expect(sendReply.mock.calls[0][0].attachments).toHaveLength(1);

  fireEvent.change(input, { target: { value: 'After failed image' } });
  pasteImage(input, [9, 9, 9, 9], 'fail.png');
  await waitFor(() => expect(h.cacheImageFromBuffer).toHaveBeenCalledTimes(3));
  expect(sendButton.disabled).toBe(true);
  await act(async () => { rejectThird(new Error('cache failed')); });
  await waitFor(() => expect(sendButton.disabled).toBe(false));
  expect(input.value).toBe('After failed image');
});

it('shows placeholder, blocks send and blocks restoring a failed message while an image is preparing in main BotGroupComposer', async () => {
  let resolveCache!: (value: { url: string }) => void;
  h.cacheImageFromBuffer.mockReturnValue(new Promise<{ url: string }>((resolve) => { resolveCache = resolve; }));

  const failedClientId = 'failed-msg-1';
  const failedEntry = {
    input: {
      groupId: GROUP_ID,
      clientId: failedClientId,
      text: 'Original failed message',
      mentions: { all: false, botIds: [] as string[] },
    },
    signature: 'sig-failed',
    draft: 'Original failed message',
    tracked: [],
    quote: null,
    files: [],
    attachmentScope: MAIN_DRAFT_KEY,
    slowmodeScope: 'message' as const,
    status: 'failed' as const,
    entryRevision: 1,
    queueOrdinal: 1,
    createdAt: 1,
  };
  let rev = 1;
  const entries: Record<string, unknown>[] = [failedEntry];
  const enqueuedInputs: Array<Record<string, unknown>> = [];
  const botGroupOutboxCommand = vi.fn(async (req: Record<string, unknown>) => {
    if (req.action === 'edit') {
      const target = entries.find((e) => (e.input as { clientId: string }).clientId === req.clientId);
      if (target) {
        target.editHold = { operationId: req.operationId, revision: 2 };
      }
      rev += 1;
      return { instanceId: 'inst-1', revision: rev, entries: [...entries] };
    }
    if (req.action === 'enqueue') {
      enqueuedInputs.push(req.entry as Record<string, unknown>);
      rev += 1;
      return { instanceId: 'inst-1', revision: rev, accepted: true, entries: [...entries] };
    }
    return { instanceId: 'inst-1', revision: rev, entries: [...entries] };
  });
  (window.electronAPI.maker as Record<string, unknown>).botGroupOutboxCommand = botGroupOutboxCommand;

  function MainGroupComposer() {
    const attachmentState = useAttachments(MAIN_DRAFT_KEY);
    return (
      <Tooltip.Provider>
        <BotGroupComposer
          groupId={GROUP_ID}
          draftKey={MAIN_DRAFT_KEY}
          members={MEMBERS}
          running={false}
          attachments={attachmentState}
          attachmentScope={MAIN_DRAFT_KEY}
        />
      </Tooltip.Provider>
    );
  }

  render(<MainGroupComposer />);
  const input = screen.getByRole('textbox') as HTMLTextAreaElement;
  pasteImage(input, [1, 2, 3, 4], 'shot.png');
  await waitFor(() => expect(h.cacheImageFromBuffer).toHaveBeenCalledOnce());

  expect(document.querySelector('[data-pending-image]')).not.toBeNull();
  const sendButton = screen.getByRole('button', { name: 'bots.send' }) as HTMLButtonElement;
  expect(sendButton.disabled).toBe(true);

  let edited = true;
  await act(async () => {
    edited = await editBotGroupSend(GROUP_ID, failedClientId);
  });
  expect(edited).toBe(false);
  expect(input.value).toBe('');

  await act(async () => { resolveCache({ url: 'xdt-image://group/main-shot.png' }); });
  await waitFor(() => expect(sendButton.disabled).toBe(false));
  fireEvent.click(sendButton);
  await waitFor(() => expect(enqueuedInputs).toHaveLength(1));
  expect((enqueuedInputs[0] as { files: Array<{ url?: string }> }).files).toHaveLength(1);
});

it.each([['slow.png', 'doc.pdf'], ['doc.pdf', 'slow.png']])(
  'sends only the PDF before cancelled cache returns for %s + %s', async (first, second) => {
    let resolveCache!: (value: { url: string }) => void;
    const cache = new Promise<{ url: string }>(resolve => { resolveCache = resolve; });
    Object.assign(window.electronAPI, { cacheImageFromPath: () => cache, getFilePath: (file: File) => '/work/' + file.name });
    const sendReply = vi.fn().mockResolvedValue({ ok: true, messageId: 'reply-1' });
    let state!: ReturnType<typeof useAttachments>;
    function ThreadComposer() {
      state = useAttachments(THREAD_DRAFT_KEY);
      return (
        <Tooltip.Provider>
          <BotGroupComposer mode="thread" groupId={GROUP_ID} draftKey={THREAD_DRAFT_KEY} members={MEMBERS}
            running={false} attachments={state} attachmentScope={THREAD_DRAFT_KEY} sendReply={sendReply} />
        </Tooltip.Provider>
      );
    }
    render(<ThreadComposer />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Read this' } });
    act(() => { void state.addFiles([first, second].map(name => new File(['data'], name))); });
    const send = screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }) as HTMLButtonElement;
    fireEvent.click(screen.getByRole('button', { name: 'Remove slow.png' }));
    expect(send.disabled).toBe(true);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(sendReply).not.toHaveBeenCalled();
    await act(async () => {});
    expect(send.disabled).toBe(false);
    await act(async () => { fireEvent.click(send); });
    expect(sendReply).toHaveBeenCalledOnce();
    expect(sendReply.mock.calls[0][0].attachments).toMatchObject([{ name: 'doc.pdf' }]);
    await act(async () => { resolveCache({ url: 'xdt-image://group/late.png' }); });
    expect(h.cleanupCachedImages).toHaveBeenCalledWith(['xdt-image://group/late.png']);
    expect(sendReply).toHaveBeenCalledOnce();
    expect(state.attachments).toEqual([]);
    expect(getDraft(THREAD_DRAFT_KEY)?.attachments ?? []).toEqual([]);
  },
);

it('keeps a file that is still preparing when an earlier thread reply finishes sending', async () => {
  let resolveReply!: (value: { ok: true; messageId: string }) => void;
  let resolveStage!: (value: { success: true; path: string }) => void;
  const sendReply = vi.fn(() => new Promise<{ ok: true; messageId: string }>((resolve) => { resolveReply = resolve; }));
  const stageChatAttachment = vi.fn(() => new Promise<{ success: true; path: string }>((resolve) => { resolveStage = resolve; }));
  Object.assign(window.electronAPI, { stageChatAttachment, getFilePath: () => '/work/deploy.sh' });
  let state!: ReturnType<typeof useAttachments>;
  function ThreadComposer() {
    state = useAttachments(THREAD_DRAFT_KEY);
    return (
      <Tooltip.Provider>
        <BotGroupComposer
          mode="thread"
          groupId={GROUP_ID}
          draftKey={THREAD_DRAFT_KEY}
          members={MEMBERS}
          running={false}
          attachments={state}
          attachmentScope={THREAD_DRAFT_KEY}
          sendReply={sendReply}
        />
      </Tooltip.Provider>
    );
  }

  render(<ThreadComposer />);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'First reply' } });
  fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
  await waitFor(() => expect(sendReply).toHaveBeenCalledOnce());

  let added!: Promise<void>;
  act(() => { added = state.addFiles([new File(['echo'], 'deploy.sh')]); });
  await waitFor(() => expect(stageChatAttachment).toHaveBeenCalledOnce());
  await act(async () => { resolveReply({ ok: true, messageId: 'reply-1' }); });
  expect(state.pendingImages?.map((file) => file.name)).toEqual(['deploy.sh']);

  await act(async () => {
    resolveStage({ success: true, path: '/staged/deploy.bin' });
    await added;
  });
  expect(state.attachments.map((file) => file.path)).toEqual(['/staged/deploy.bin']);
  expect(state.pendingImages).toBeUndefined();
});

it('removes an inline image from the thread draft when the panel closes while sending', async () => {
  const url = 'cindy-media://blobs/' + 'b'.repeat(64) + '.png';
  const payload = 'YWFh'.repeat(3 * 1024 * 1024);
  const inlineImage = {
    id: 'thread-inline-shot',
    name: 'shot.png',
    ext: '.png',
    path: 'clipboard://paste',
    mimeType: 'image/png',
    size: payload.length * 0.75,
    category: 'image' as const,
    base64: payload,
  };
  let resolveReply!: (value: { ok: true; messageId: string }) => void;
  const sendReply = vi.fn(() => new Promise<{ ok: true; messageId: string }>((resolve) => { resolveReply = resolve; }));
  h.cacheImageFromBuffer.mockResolvedValue({ url });
  saveDraft(THREAD_DRAFT_KEY, {
    text: plainTextToTiptapDoc('Inline reply'),
    attachments: [inlineImage],
  });

  function ThreadComposer() {
    const state = useAttachments(THREAD_DRAFT_KEY);
    return (
      <Tooltip.Provider>
        <BotGroupComposer
          mode="thread"
          groupId={GROUP_ID}
          draftKey={THREAD_DRAFT_KEY}
          members={MEMBERS}
          running={false}
          attachments={state}
          attachmentScope={THREAD_DRAFT_KEY}
          sendReply={sendReply}
        />
      </Tooltip.Provider>
    );
  }

  const view = render(<ThreadComposer />);
  fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
  await waitFor(() => expect(sendReply).toHaveBeenCalledOnce());

  view.unmount();
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    resolveReply({ ok: true, messageId: 'reply-inline-1' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });

  expect(getDraft(THREAD_DRAFT_KEY)?.attachments ?? []).toEqual([]);
});
