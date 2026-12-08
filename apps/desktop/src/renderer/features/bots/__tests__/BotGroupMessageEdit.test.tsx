// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：经由真实 `useBotGroupMessageEdit`、`BotGroupTimelineItem`（原地 `BotGroupMessageEditBox`）
 *   与同页 `BotGroupComposer`，验证气泡原地编辑不干扰底部草稿与运行中停止按钮、群内活跃任务提示、
 *   多端并发冲突（静默同步 / 冲突保留输入 + 加载最新 / 覆盖保存）、原消息删除退场、弱网重试幂等 `clientId`
 *   以及自己/他人气泡的「已编辑」标识。
 * - Bug／规则依据：docs/product-rules/bot-group-chat.md（群聊原地编辑对齐 session `UserMessageEditBox`，按 revision 更新、适配群内运行中任务与并发冲突）。
 * - 现有覆盖缺口：此前无群消息原地编辑的 UI 状态机与组件测试。
 * - 最小失败输入：带已有底部草稿与 running=true 时在气泡内原地编辑后 Esc 退出；远端推送 revision+1 与 409 REVISION_CONFLICT；原消息 deleted=true。
 * - tier：unit（jsdom 内存组件渲染，无真实网络/进程）。
 */
import { useState, type ReactNode } from 'react';
import { cleanup, fireEvent, render as renderUI, screen, waitFor } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { discardDraft } from '@/lib/composerDraftStore';
import type { BotGroupAssistantDeviceWait, BotGroupMemberView, BotGroupMessageView, BotGroupSpeaker } from '../../../../shared/botGroupChat';
import { BotGroupComposer } from '../BotGroupComposer';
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

    // Type an ordinary unsent draft in the bottom composer first.
    fireEvent.change(composerInput, { target: { value: 'Unsent normal draft' } });
    expect(composerInput.value).toBe('Unsent normal draft');

    // Enter inline edit mode on a message with an in-progress group task.
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const editInput = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(editInput.value).toBe('Original text');
    expect(screen.getByTestId('bot-group-edit-box')).toBeTruthy();
    expect(screen.getByTestId('bot-group-edit-active-work')).toBeTruthy();

    // Bottom composer draft stays untouched while editing inline.
    expect(composerInput.value).toBe('Unsent normal draft');

    // Clearing inline text disables Save without affecting the bottom composer.
    fireEvent.change(editInput, { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' })).toHaveProperty('disabled', true);

    // Clearing the bottom composer while running still keeps its own Stop button independent of inline edit.
    fireEvent.change(composerInput, { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'bots.groupChat.composer.stop' })).toBeTruthy();

    // Restore a bottom draft and cancel via Escape: inline edit closes while composer draft stays intact.
    fireEvent.change(composerInput, { target: { value: 'Unsent normal draft' } });
    fireEvent.keyDown(editInput, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('bot-group-edit-box')).toBeNull());
    expect(composerInput.value).toBe('Unsent normal draft');

    // Re-enter edit while speaker is active and save: passes rerunIfActive=true and surfaces stop_timeout notice cleanly.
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

    // Already-stopping speaker shows no active-work warning and sends rerunIfActive=false.
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const input = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(screen.queryByTestId('bot-group-edit-active-work')).toBeNull();
    mocks.editMessage.mockResolvedValueOnce({ ok: true, revision: 2 });
    fireEvent.change(input, { target: { value: 'Edited while stopping' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledWith(expect.objectContaining({
      messageId: MSG_ID,
      rerunIfActive: false,
    })));

    // Open plan with active speaker shows stop_only copy and sends rerunIfActive=false.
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

    // assistantDeviceWaits also classifies as stop_only (never triggers rerunIfActive=true).
    rerender(<Harness
      messages={[makeMessage({ revision: 3, content: 'Edited with open plan' })]}
      assistantDeviceWaits={[{ sourceMessageId: MSG_ID, reason: 'unbound' } as unknown as BotGroupAssistantDeviceWait]}
    />);
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const input3 = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(screen.getByTestId('bot-group-edit-active-work').getAttribute('data-mode')).toBe('stop_only');
    mocks.editMessage.mockResolvedValueOnce({ ok: true, revision: 4 });
    fireEvent.change(input3, { target: { value: 'Edited while awaiting computer' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      messageId: MSG_ID,
      rerunIfActive: false,
    })));
  });

  it('handles silent remote sync, dirty conflict reload/overwrite, retry idempotency, and remote deletion', async () => {
    const { rerender } = render(<Harness messages={[makeMessage({ content: 'V1', revision: 1 })]} />);

    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const editInput = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(editInput.value).toBe('V1');

    // While clean (no local edits), remote revision 2 updates the inline editor silently.
    rerender(<Harness messages={[makeMessage({ content: 'V2 from phone', revision: 2, edited: true })]} />);
    await waitFor(() => expect(editInput.value).toBe('V2 from phone'));
    expect(screen.queryByTestId('bot-group-edit-conflict')).toBeNull();

    // Local edits + remote revision 3 raises conflict without clobbering user input.
    fireEvent.change(editInput, { target: { value: 'My desktop edit' } });
    rerender(<Harness messages={[makeMessage({ content: 'V3 from phone', revision: 3, edited: true })]} />);
    await waitFor(() => expect(screen.getByTestId('bot-group-edit-conflict')).toBeTruthy());
    expect(editInput.value).toBe('My desktop edit');

    // Overwrite uses latestRevision=3; first attempt fails with transient error and second reuses the same clientId.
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

    // Re-enter edit and test remote deletion exiting cleanly.
    rerender(<Harness messages={[makeMessage({ content: 'My desktop edit', revision: 4, edited: true })]} />);
    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    await waitFor(() => expect(screen.getByTestId('bot-group-edit-box')).toBeTruthy());
    rerender(<Harness messages={[makeMessage({ content: '', revision: 5, deleted: true })]} />);
    await waitFor(() => expect(screen.queryByTestId('bot-group-edit-box')).toBeNull());
    expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.server.edit.deleted');
  });

  it('handles 409 REVISION_CONFLICT on save and lets the user load latest text', async () => {
    mocks.editMessage.mockResolvedValueOnce({
      ok: false,
      errorCode: 'REVISION_CONFLICT',
      latestRevision: 5,
      latestText: 'Server latest text',
    });
    render(<Harness messages={[makeMessage({ content: 'V1', revision: 1 })]} />);

    fireEvent.click(screen.getByTestId(`trigger-edit-${MSG_ID}`));
    const editInput = await screen.findByTestId('bot-group-edit-input') as HTMLTextAreaElement;
    expect(editInput.value).toBe('V1');
    fireEvent.change(editInput, { target: { value: 'Local draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));

    await waitFor(() => expect(screen.getByTestId('bot-group-edit-conflict')).toBeTruthy());
    expect(editInput.value).toBe('Local draft');

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.reloadLatest' }));
    await waitFor(() => expect(editInput.value).toBe('Server latest text'));
    expect(screen.queryByTestId('bot-group-edit-conflict')).toBeNull();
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
    expect(screen.getByTestId('bot-group-self-bubble')).toBeTruthy();
  });
});
