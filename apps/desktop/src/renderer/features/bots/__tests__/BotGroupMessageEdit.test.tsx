// @vitest-environment jsdom
import { useMemo, useState, type ReactNode } from 'react';
import { cleanup, fireEvent, render as renderUI, screen, waitFor } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { useComposerSendShortcutPreference } from '@/hooks/useComposerSendShortcutPreference';
import { collectUnsentWork } from '@/lib/unsentWork';
import { discardDraft } from '@/lib/composerDraftStore';
import type { BotGroupAssistantDeviceWait, BotGroupMemberView, BotGroupMessageView, BotGroupSpeaker } from '../../../../shared/botGroupChat';
import { formatBotGroupSelectionQuotes } from '../../../../shared/botGroupChat';
import { resolveBotGroupMentions } from '../botGroupMentions';
import { BotGroupComposer } from '../BotGroupComposer';
import { BotGroupMessageEditBox } from '../BotGroupMessageEditBox';
import { BotGroupTimelineItem } from '../BotGroupTimelineItem';
import { useBotGroupMessageEdit } from '../useBotGroupMessageEdit';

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
const mocks = vi.hoisted(() => ({
  editMessage: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
  onSaved: vi.fn(),
  t: (key: string) => key,
  i18n: { language: 'en' },
  owner: { dataOwnerId: 'owner-1', generation: 1 },
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: mocks.t, i18n: mocks.i18n }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('../BotAvatar', () => ({ BotAvatar: ({ bot }: { bot: { name: string } }) => <span>{bot.name}</span> }));
vi.mock('@/lib/toast', () => ({
  toast: { warning: mocks.toastWarning, info: mocks.toastInfo, error: mocks.toastError, success: vi.fn() },
}));
vi.mock('@/contexts/dataOwnerGeneration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/contexts/dataOwnerGeneration')>(),
  getDataOwnerGeneration: () => mocks.owner,
  isDataOwnerGenerationCurrent: () => true,
  isDataOwnerPushCurrent: () => true,
}));

const GROUP_ID = '10000000-0000-4000-8000-000000000001';
const MSG_ID = '50000000-0000-4000-8000-000000000001';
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

function makeMessage(overrides: Partial<BotGroupMessageView> = {}): BotGroupMessageView {
  return {
    id: MSG_ID,
    sequence: 1,
    serverSequence: '1',
    kind: 'message',
    authorKind: 'user',
    isSelf: true,
    authorBotId: null,
    authorName: 'Me',
    content: 'Original text',
    revision: 1,
    mentions: { all: false, botIds: [] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    createdAt: Date.parse('2026-10-03T10:00:00Z'),
    ...overrides,
  };
}

function Harness({
  messages,
  running = false,
  speakers = [],
  assistantDeviceWaits = [],
  hasOpenPlan = false,
  readOnly = false,
}: {
  messages: BotGroupMessageView[];
  running?: boolean;
  speakers?: BotGroupSpeaker[];
  assistantDeviceWaits?: BotGroupAssistantDeviceWait[];
  hasOpenPlan?: boolean;
  readOnly?: boolean;
}) {
  const { editingMessageId, startEdit, editSession } = useBotGroupMessageEdit({
    groupId: GROUP_ID,
    scopeKey: GROUP_ID,
    messages,
    enabled: true,
    readOnly,
    sharing: false,
    speakers,
    assistantDeviceWaits,
    hasOpenPlan,
    onSaved: mocks.onSaved,
  });
  return (
    <div>
      {messages.map(msg => (
        <div key={msg.id}>
          <button type="button" data-testid={`trigger-edit-${msg.id}`} onClick={() => startEdit(msg)}>
            edit-{msg.id}
          </button>
          <BotGroupTimelineItem
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            message={msg}
            continued={false}
            authorName={msg.authorName}
            members={MEMBERS}
            mentionLabels={[]}
            locale="en"
            shareScope={DRAFT_KEY}
            sharing={false}
            reactionGroupId={GROUP_ID}
            readOnly={readOnly}
            onEdit={() => startEdit(msg)}
            edit={editingMessageId === msg.id ? editSession ?? undefined : undefined}
            onChanged={() => {}}
          />
        </div>
      ))}
      <div data-testid="editing-id">{editingMessageId ?? ''}</div>
      <BotGroupComposer
        groupId={GROUP_ID}
        draftKey={DRAFT_KEY}
        members={MEMBERS}
        running={running}
        canStop
        disabled={readOnly}
      />
    </div>
  );
}

const render = (ui: ReactNode) => {
  const result = renderUI(<Tooltip.Provider>{ui}</Tooltip.Provider>);
  return {
    ...result,
    rerender: (next: ReactNode) => result.rerender(<Tooltip.Provider>{next}</Tooltip.Provider>),
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  discardDraft(DRAFT_KEY);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      maker: {
        chatServer: {
          editMessage: mocks.editMessage,
          reactors: vi.fn(async () => ({ ok: true, reactors: [] })),
        },
      },
    },
  });
});

afterEach(() => {
  cleanup();
  discardDraft(DRAFT_KEY);
});

describe('BotGroupMessageEdit', () => {
  it('edits only the caption and allows clearing it while retaining the plugin', async () => {
    const pluginCard = { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1,
      data: { pluginId: 'c' + 'g'.repeat(24), scope: 'public' }, fallback: '[插件] GitHub' } as const;
    render(<Harness messages={[makeMessage({ content: 'Check this\n' + pluginCard.fallback, pluginCard })]} />);
    mocks.editMessage.mockResolvedValueOnce({ ok: true, revision: 2 });
    fireEvent.click(screen.getByTestId('trigger-edit-' + MSG_ID));
    const input = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(input.value).toBe('Check this');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledWith(expect.objectContaining({ text: '' })));
  });

  it('keeps a quoted fragment quoted and its names silent when the reply under it is edited', async () => {
    const quotes = [{ authorName: 'Ann', text: '@Mia please, or @' }];
    render(<Harness messages={[makeMessage({ content: formatBotGroupSelectionQuotes(quotes, 'first answer') })]} />);
    mocks.editMessage.mockResolvedValueOnce({ ok: true, revision: 2 });
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const input = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: input.value.replace('first answer', 'Mia is right') } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledOnce());
    const { text } = mocks.editMessage.mock.calls[0]![0] as { text: string };
    expect(text).toBe(formatBotGroupSelectionQuotes(quotes, 'Mia is right'));
    expect(resolveBotGroupMentions(text, { members: MEMBERS, allLabels: ['everyone'] })).toEqual({ all: false, botIds: [] });
  });

  it('edits inline inside the bubble without touching composer draft or running stop button, and warns on active work', async () => {
    const speaker: BotGroupSpeaker = {
      botId: 'bot-1',
      sessionId: 'sess-1',
      activity: 'reply',
      sourceMessageId: MSG_ID,
      isSelfRequested: true,
    };
    render(<Harness messages={[makeMessage()]} running speakers={[speaker]} />);
    const composerInput = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(composerInput, { target: { value: 'Unsent normal draft' } });
    expect(composerInput.value).toBe('Unsent normal draft');

    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const editInput = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(editInput.value).toBe('Original text');
    expect(screen.getByTestId('bot-group-edit-box')).toBeTruthy();
    expect(screen.getByTestId('bot-group-edit-active-work')).toBeTruthy();

    expect(composerInput.value).toBe('Unsent normal draft');

    fireEvent.change(editInput, { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' })).toHaveProperty('disabled', true);

    fireEvent.change(composerInput, { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'bots.groupChat.composer.stop' })).toBeTruthy();

    fireEvent.change(composerInput, { target: { value: 'Unsent normal draft' } });
    fireEvent.keyDown(editInput, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('bot-group-edit-box')).toBeNull());
    expect(composerInput.value).toBe('Unsent normal draft');

    mocks.editMessage.mockResolvedValueOnce({ ok: true, revision: 2, rerun: 'stop_timeout' });
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const editInput2 = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    fireEvent.change(editInput2, { target: { value: 'Updated active prompt' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledWith(expect.objectContaining({
      messageId: MSG_ID,
      text: 'Updated active prompt',
      rerunIfActive: true,
    })));
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith('bots.groupChat.server.edit.rerunPending'));
  });

  it('excludes stopping speakers, marks device-wait/open-plan edits as stop_only, and surfaces blocked_by_plan notice', async () => {
    const stoppingSpeaker: BotGroupSpeaker = {
      botId: 'bot-1',
      sessionId: 'sess-1',
      activity: 'reply',
      sourceMessageId: MSG_ID,
      stopping: true,
      isSelfRequested: true,
    };
    const { rerender } = render(<Harness messages={[makeMessage()]} running speakers={[stoppingSpeaker]} />);

    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const input = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(screen.queryByTestId('bot-group-edit-active-work')).toBeNull();
    mocks.editMessage.mockResolvedValueOnce({ ok: true, revision: 2 });
    fireEvent.change(input, { target: { value: 'Edited while stopping' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledWith(expect.objectContaining({
      messageId: MSG_ID,
      text: 'Edited while stopping',
    })));
    expect(mocks.editMessage.mock.calls[0]![0]).not.toHaveProperty('rerunIfActive');

    const activeSpeaker: BotGroupSpeaker = { ...stoppingSpeaker, stopping: false };
    rerender(<Harness messages={[makeMessage({ revision: 2, content: 'Edited while stopping' })]} running speakers={[activeSpeaker]} hasOpenPlan />);
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const input2 = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    const notice = screen.getByTestId('bot-group-edit-active-work');
    expect(notice.getAttribute('data-mode')).toBe('stop_only');
    expect(notice.textContent).toBe('bots.groupChat.server.edit.activeWorkStopOnly');
    mocks.editMessage.mockResolvedValueOnce({ ok: true, revision: 3, rerun: 'blocked_by_plan' });
    fireEvent.change(input2, { target: { value: 'Edited with open plan' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: MSG_ID,
      rerunIfActive: false,
    })));
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith('bots.groupChat.server.edit.rerunBlockedByPlan'));

    rerender(<Harness
      messages={[makeMessage({ revision: 3, content: 'Edited with open plan' })]}
      assistantDeviceWaits={[{ sourceMessageId: MSG_ID, reason: 'unbound' } as unknown as BotGroupAssistantDeviceWait]}
    />);
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const input3 = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(screen.getByTestId('bot-group-edit-active-work').getAttribute('data-mode')).toBe('stop_only');
    mocks.editMessage.mockResolvedValueOnce({ ok: true, revision: 4, rerun: 'failed' });
    fireEvent.change(input3, { target: { value: 'Edited while awaiting computer' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: MSG_ID,
      rerunIfActive: false,
    })));
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.server.edit.rerunFailed'));
  });

  it('handles silent remote sync, dirty conflict reload/overwrite, retry idempotency, and remote deletion', async () => {
    const { rerender } = render(<Harness messages={[makeMessage({ content: 'V1', revision: 1 })]} />);

    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const editInput = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(editInput.value).toBe('V1');

    rerender(<Harness messages={[makeMessage({ content: 'V2 from phone', revision: 2, edited: true })]} />);
    await waitFor(() => expect(editInput.value).toBe('V2 from phone'));
    expect(screen.queryByTestId('bot-group-edit-conflict')).toBeNull();

    fireEvent.change(editInput, { target: { value: 'My desktop edit' } });
    rerender(<Harness messages={[makeMessage({ content: 'V3 from phone', revision: 3, edited: true })]} />);
    await waitFor(() => expect(screen.getByTestId('bot-group-edit-conflict')).toBeTruthy());
    expect(editInput.value).toBe('My desktop edit');

    mocks.editMessage
      .mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT' })
      .mockResolvedValueOnce({ ok: true, revision: 4 });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.overwrite' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledTimes(1));
    const firstClientId = mocks.editMessage.mock.calls[0]![0].clientId;
    expect(mocks.editMessage.mock.calls[0]![0]).toMatchObject({
      groupId: GROUP_ID,
      messageId: MSG_ID,
      text: 'My desktop edit',
      expectedRevision: 3,
    });

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.overwrite' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledTimes(2));
    expect(mocks.editMessage.mock.calls[1]![0].clientId).toBe(firstClientId);
    await waitFor(() => expect(screen.queryByTestId('bot-group-edit-box')).toBeNull());
    expect(mocks.onSaved).toHaveBeenCalled();

    rerender(<Harness messages={[makeMessage({ content: 'My desktop edit', revision: 4, edited: true })]} />);
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    await waitFor(() => expect(screen.getByTestId('bot-group-edit-box')).toBeTruthy());
    rerender(<Harness messages={[makeMessage({ content: '', revision: 5, deleted: true })]} />);
    await waitFor(() => expect(screen.queryByTestId('bot-group-edit-box')).toBeNull());
    expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.server.edit.deleted');
  });

  it.each(['reloadLatest', 'overwrite'])('uses the newest conflict revision for %s after a delayed save', async action => {
    const save = Promise.withResolvers<unknown>();
    mocks.editMessage.mockReturnValueOnce(save.promise);
    const { rerender } = render(<Harness messages={[makeMessage({ content: 'V1', revision: 1 })]} />);

    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const editInput = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    fireEvent.change(editInput, { target: { value: 'Local draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledTimes(1));
    rerender(<Harness messages={[makeMessage({ content: 'Earlier update', revision: 2 })]} />);
    save.resolve({ ok: false, errorCode: 'REVISION_CONFLICT', latestRevision: 3, latestText: 'Server latest text' });

    await waitFor(() => expect(screen.getByTestId('bot-group-edit-conflict')).toBeTruthy());
    expect(editInput.value).toBe('Local draft');
    if (action === 'overwrite') mocks.editMessage.mockResolvedValueOnce({ ok: true, revision: 4 });
    fireEvent.click(screen.getByRole('button', { name: `bots.groupChat.server.edit.${action}` }));
    if (action === 'reloadLatest') {
      await waitFor(() => expect(editInput.value).toBe('Server latest text'));
    } else {
      await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledTimes(2));
      expect(mocks.editMessage.mock.calls[1]![0]).toMatchObject({ text: 'Local draft', expectedRevision: 3 });
    }
    await waitFor(() => expect(screen.queryByTestId('bot-group-edit-conflict')).toBeNull());
  });

  it('overwrites latest revision with a fresh clientId when remote content differs after a failed save', async () => {
    mocks.editMessage
      .mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT' })
      .mockResolvedValueOnce({ ok: true, revision: 3 });
    const { rerender } = render(<Harness messages={[makeMessage({ content: 'V1', revision: 1 })]} />);

    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const editInput = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    fireEvent.change(editInput, { target: { value: 'Local draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledTimes(1));
    const failedClientId = mocks.editMessage.mock.calls[0]![0].clientId;
    expect(mocks.editMessage.mock.calls[0]![0]).toMatchObject({
      expectedRevision: 1,
      text: 'Local draft',
    });

    rerender(<Harness messages={[makeMessage({ content: 'Different remote edit', revision: 2, edited: true })]} />);
    await waitFor(() => expect(screen.getByTestId('bot-group-edit-conflict')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.overwrite' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledTimes(2));
    expect(mocks.editMessage.mock.calls[1]![0]).toMatchObject({
      expectedRevision: 2,
      text: 'Local draft',
    });
    expect(mocks.editMessage.mock.calls[1]![0].clientId).not.toBe(failedClientId);
    await waitFor(() => expect(screen.queryByTestId('bot-group-edit-box')).toBeNull());
  });

  it('shows edited marker on self and peer bubbles without breaking read receipt layout', () => {
    const SelfAndPeer = () => {
      const [editedSelf] = useState(() => makeMessage({ edited: true, revision: 2, readByOthers: true }));
      const [editedPeer] = useState(() => makeMessage({
        id: '50000000-0000-4000-8000-000000000002',
        isSelf: false,
        authorName: 'Alice',
        edited: true,
        revision: 2,
      }));
      return (
        <>
          <BotGroupTimelineItem
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            message={editedSelf}
            continued={false}
            authorName="Me"
            members={MEMBERS}
            mentionLabels={[]}
            locale="en"
            shareScope={DRAFT_KEY}
            sharing={false}
            reactionGroupId={GROUP_ID}
            onChanged={() => {}}
          />
          <BotGroupTimelineItem
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            message={editedPeer}
            continued={false}
            authorName="Alice"
            members={MEMBERS}
            mentionLabels={[]}
            locale="en"
            shareScope={DRAFT_KEY}
            sharing={false}
            reactionGroupId={GROUP_ID}
            onChanged={() => {}}
          />
        </>
      );
    };
    render(<SelfAndPeer />);
    expect(screen.getAllByTestId('bot-group-edited-mark')).toHaveLength(2);
    expect(screen.getByTestId('bot-group-self-bubble').className).toContain('chat-own-bubble');
    expect(screen.getByTestId('bot-group-bubble').className).not.toContain('chat-own-bubble');
  });

  it('reserves inline read-receipt space inside attachments without an extra trailing row unless edited', () => {
    const attachment = {
      id: 'att-img-1',
      name: 'shot.png',
      category: 'image' as const,
      mimeType: 'image/png',
      size: 1024,
      url: 'cindy-media://blobs/shot.png',
      path: null,
    };
    const withAttachment = makeMessage({
      id: '50000000-0000-4000-8000-000000000031',
      content: 'Caption above the screenshot',
      attachments: [attachment],
      readByOthers: true,
    });
    const editedWithAttachment = makeMessage({
      id: '50000000-0000-4000-8000-000000000032',
      content: 'Edited caption',
      attachments: [attachment],
      edited: true,
      revision: 2,
      readByOthers: true,
    });
    const { container } = render(
      <>
        <BotGroupTimelineItem
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          message={withAttachment}
          continued={false}
          authorName="Me"
          members={MEMBERS}
          mentionLabels={[]}
          locale="en"
          shareScope={DRAFT_KEY}
          sharing={false}
          reactionGroupId={GROUP_ID}
          onChanged={() => {}}
        />
        <BotGroupTimelineItem
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          message={editedWithAttachment}
          continued={false}
          authorName="Me"
          members={MEMBERS}
          mentionLabels={[]}
          locale="en"
          shareScope={DRAFT_KEY}
          sharing={false}
          reactionGroupId={GROUP_ID}
          onChanged={() => {}}
        />
      </>,
    );

    const plainBubble = container.querySelector(`[data-bot-group-message-id="${withAttachment.id}"] [data-testid="bot-group-self-bubble"]`)!;
    const plainAttachments = plainBubble.querySelector('[data-testid="bot-group-message-attachments"]')!;
    expect(plainAttachments.querySelectorAll('[data-read-tail]')).toHaveLength(1);
    expect(plainBubble.querySelector(':scope > div[aria-hidden="true"]')).toBeNull();

    const editedBubble = container.querySelector(`[data-bot-group-message-id="${editedWithAttachment.id}"] [data-testid="bot-group-self-bubble"]`)!;
    const editedAttachments = editedBubble.querySelector('[data-testid="bot-group-message-attachments"]')!;
    expect(editedAttachments.querySelectorAll('[data-read-tail]')).toHaveLength(0);
    expect(editedBubble.querySelector('[data-testid="bot-group-edited-mark"]')).not.toBeNull();
  });

  it('respects explicit ownBubble=false on projected user bubbles', () => {
    const projected = makeMessage({
      id: '50000000-0000-4000-8000-000000000003',
      content: 'Plugin-origin root',
    });
    render(
      <BotGroupTimelineItem
        pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        message={projected}
        continued={false}
        authorName="Me"
        members={MEMBERS}
        mentionLabels={[]}
        locale="en"
        shareScope={DRAFT_KEY}
        sharing={false}
        ownBubble={false}
        onChanged={() => {}}
      />,
    );
    expect(screen.getByTestId('bot-group-self-bubble').className).not.toContain('chat-own-bubble');
  });

  it('places peer main-chat hover actions outside ChatBubble inside the reaction anchor and marks author headers', () => {
    const first = makeMessage({
      id: '50000000-0000-4000-8000-000000000011',
      authorKind: 'user',
      isSelf: false,
      authorBotId: 'user-2',
      authorName: 'Alice',
      content: 'First peer message',
    });
    const continued = makeMessage({
      id: '50000000-0000-4000-8000-000000000012',
      authorKind: 'user',
      isSelf: false,
      authorBotId: 'user-2',
      authorName: 'Alice',
      content: 'Continued peer message',
    });
    const { container } = render(
      <>
        <BotGroupTimelineItem
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          message={first}
          continued={false}
          authorName="Alice"
          members={MEMBERS}
          mentionLabels={[]}
          locale="en"
          shareScope={DRAFT_KEY}
          sharing={false}
          reactionGroupId={GROUP_ID}
          onChanged={() => {}}
        />
        <BotGroupTimelineItem
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          message={continued}
          continued
          authorName="Alice"
          members={MEMBERS}
          mentionLabels={[]}
          locale="en"
          shareScope={DRAFT_KEY}
          sharing={false}
          reactionGroupId={GROUP_ID}
          onChanged={() => {}}
        />
      </>,
    );

    const firstRow = container.querySelector(`[data-bot-group-message-id="${first.id}"]`)!;
    const firstBubble = firstRow.querySelector('[data-testid="bot-group-bubble"]')!;
    const firstActions = firstRow.querySelector('[data-bot-group-message-actions]')!;
    expect(firstBubble.contains(firstActions)).toBe(false);
    expect(firstActions.closest('[data-reaction-anchor]')?.contains(firstBubble)).toBe(true);
    expect(firstRow.querySelector('.chat-bubble-author')).not.toBeNull();

    const continuedRow = container.querySelector(`[data-bot-group-message-id="${continued.id}"]`)!;
    const continuedBubble = continuedRow.querySelector('[data-testid="bot-group-bubble"]')!;
    const continuedActions = continuedRow.querySelector('[data-bot-group-message-actions]')!;
    expect(continuedBubble.contains(continuedActions)).toBe(false);
    expect(continuedActions.closest('[data-reaction-anchor]')?.contains(continuedBubble)).toBe(true);
    expect(continuedRow.querySelector('.chat-bubble-author')).toBeNull();
  });

  it('re-checks remote edits and deletions that arrive while a save is in flight and then fails', async () => {
    let resolveFirstSave!: (value: unknown) => void;
    mocks.editMessage.mockImplementationOnce(() => new Promise(resolve => { resolveFirstSave = resolve; }));

    const { rerender } = render(<Harness messages={[makeMessage({ content: 'V1', revision: 1 })]} />);
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const editInput = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    fireEvent.change(editInput, { target: { value: 'Local in-flight edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledTimes(1));

    rerender(<Harness messages={[makeMessage({ content: 'Remote rev 2 during save', revision: 2, edited: true })]} />);
    expect(screen.queryByTestId('bot-group-edit-conflict')).toBeNull();

    resolveFirstSave({ ok: false, errorCode: 'REQUEST_TIMEOUT' });
    await waitFor(() => expect(screen.getByTestId('bot-group-edit-conflict')).toBeTruthy());
    expect(editInput.value).toBe('Local in-flight edit');

    let resolveSecondSave!: (value: unknown) => void;
    mocks.editMessage.mockImplementationOnce(() => new Promise(resolve => { resolveSecondSave = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.overwrite' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledTimes(2));

    rerender(<Harness messages={[makeMessage({ content: '', revision: 3, deleted: true })]} />);
    resolveSecondSave({ ok: false, errorCode: 'REQUEST_TIMEOUT' });
    await waitFor(() => expect(screen.queryByTestId('bot-group-edit-box')).toBeNull());
    expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.server.edit.deleted');
  });

  it.each([true, false])('retries the original submission after a matching remote update with rerunIfActive=%s', async rerunIfActive => {
    let resolveFirstSave!: (value: unknown) => void;
    mocks.editMessage
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirstSave = resolve; }))
      .mockResolvedValueOnce({ ok: true, revision: 2, unchanged: true, ...(rerunIfActive ? { rerun: 'restarted' } : {}) });

    const { rerender } = render(
      <Harness
        messages={[makeMessage({ content: 'V1', revision: 1 })]}
        hasOpenPlan={!rerunIfActive}
        speakers={[{ botId: 'bot-1', sessionId: 'sess-1', activity: 'reply', sourceMessageId: MSG_ID }]}
      />,
    );
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const editInput = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    fireEvent.change(editInput, { target: { value: 'Retry active edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledTimes(1));
    const firstCall = mocks.editMessage.mock.calls[0]![0];
    expect(firstCall).toMatchObject({
      messageId: MSG_ID,
      text: 'Retry active edit',
      expectedRevision: 1,
      rerunIfActive,
    });

    rerender(
      <Harness
        messages={[makeMessage({ content: 'Retry active edit', revision: 2, edited: true })]}
        speakers={[]}
      />,
    );
    resolveFirstSave({ ok: false, errorCode: rerunIfActive ? 'REQUEST_TIMEOUT' : 'SERVICE_UNAVAILABLE' });
    await waitFor(() => expect(screen.getByTestId('bot-group-edit-conflict')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.overwrite' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledTimes(2));
    expect(mocks.editMessage.mock.calls[1]![0]).toMatchObject({
      messageId: MSG_ID,
      text: 'Retry active edit',
      expectedRevision: 1,
      clientId: firstCall.clientId,
      rerunIfActive,
    });
    await waitFor(() => expect(screen.queryByTestId('bot-group-edit-box')).toBeNull());
  });

  it('preserves unsaved edit draft when the inline editor unmounts and remounts', async () => {
    const VirtualizedHarness = ({ mounted }: { mounted: boolean }) => {
      const messages = useMemo(() => [makeMessage({ content: 'Original text', revision: 1 })], []);
      const edit = useBotGroupMessageEdit({
        groupId: GROUP_ID,
        scopeKey: DRAFT_KEY,
        messages,
        enabled: true,
        readOnly: false,
        sharing: false,
      });
      return (
        <div>
          <button type="button" data-testid="start-virtual-edit" onClick={() => edit.startEdit(messages[0]!)}>
            Start
          </button>
          {mounted && edit.editSession ? (
            <BotGroupMessageEditBox edit={edit.editSession} />
          ) : null}
        </div>
      );
    };

    const { rerender } = render(<VirtualizedHarness mounted />);
    fireEvent.click(screen.getByTestId('start-virtual-edit'));
    const input = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(await collectUnsentWork()).toEqual([]);
    fireEvent.change(input, { target: { value: 'Unsaved thread draft' } });
    expect(await collectUnsentWork()).toEqual(['message-edit']);

    rerender(<VirtualizedHarness mounted={false} />);
    expect(screen.queryByTestId('bot-group-edit-input')).toBeNull();
    expect(await collectUnsentWork()).toEqual(['message-edit']);

    rerender(<VirtualizedHarness mounted />);
    const remountedInput = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(remountedInput.value).toBe('Unsaved thread draft');
  });

  it('keeps Enter as newline for multiline edits in smart send-shortcut mode and saves on modifier-Enter', async () => {
    const SmartShortcutHarness = () => {
      const { setPreference } = useComposerSendShortcutPreference();
      return (
        <div>
          <button type="button" data-testid="set-smart-shortcut" onClick={() => setPreference('smart')}>
            Smart
          </button>
          <button type="button" data-testid="set-enter-shortcut" onClick={() => setPreference('enter')}>
            Enter
          </button>
          <Harness messages={[makeMessage({ content: 'Original line', revision: 1 })]} />
        </div>
      );
    };

    render(<SmartShortcutHarness />);
    try {
      fireEvent.click(screen.getByTestId('set-smart-shortcut'));
      fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
      const input = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: 'Line 1\nLine 2' } });

      const plainEnterNotCanceled = fireEvent.keyDown(input, { key: 'Enter' });
      expect(plainEnterNotCanceled).toBe(true);
      expect(mocks.editMessage).not.toHaveBeenCalled();

      mocks.editMessage.mockResolvedValueOnce({ ok: true, revision: 2 });
      fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
      await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledWith(expect.objectContaining({
        messageId: MSG_ID,
        text: 'Line 1\nLine 2',
      })));
      expect(mocks.editMessage.mock.calls[0]![0]).not.toHaveProperty('rerunIfActive');
    } finally {
      fireEvent.click(screen.getByTestId('set-enter-shortcut'));
    }
  });

  it('ignores Escape during IME composition so unsaved edits are not discarded', async () => {
    render(<Harness messages={[makeMessage({ content: 'Original', revision: 1 })]} />);
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const input = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'Unsaved pinyin draft' } });

    const composingEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true });
    input.dispatchEvent(composingEscape);
    expect(screen.getByTestId('bot-group-edit-input')).toBeTruthy();
    expect(input.value).toBe('Unsaved pinyin draft');

    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    expect(screen.getByTestId('bot-group-edit-input')).toBeTruthy();

    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getByTestId('bot-group-edit-input')).toBeTruthy();
    fireEvent.compositionEnd(input);

    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('bot-group-edit-box')).toBeNull());
  });
});
