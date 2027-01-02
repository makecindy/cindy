// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveInvokePriority } from '../../../../../../../packages/device-link/src/invokePolicy';
import { InvokeScheduler } from '../../../../../../../packages/device-link/src/invokeScheduler';

import { copyRenderedSelection } from '../../../../test/vitest/rendererSelectionStyles';

import { useBotGroupQuoteDraft } from '../useBotGroupQuoteDraft';
import type { ComposerPetSurface } from '@/components/chat/McpAppCard';
import { useEffect, useLayoutEffect, useState } from 'react';
import { act, cleanup, createEvent, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { Tooltip } from '@/components/ui/tooltip';
import userEvent from '@testing-library/user-event';
import { shareSelectionStore } from '@/components/chat/shareSelectionStore';
import { MarkdownMermaidBlock } from '@/components/chat/MarkdownMermaidBlock';
import '@/components/chat/TextLightbox';
import { prepareShareMessageClone, queryShareableMessageIds } from '@/lib/shareConversationImage';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { captureDraftDiscardToken, clearDraft, getAllDraftAttachmentUrls, getDraft, getDraftPresence, isDraftDiscardTokenCurrent, saveDraft } from '@/lib/composerDraftStore';
import { FeatureSidebarSlotProvider, useFeatureContentHeader } from '../../feature-context';
import { markBotRead, getBotLastReadAt, botGroupReadKey, resetBotReadStateForTests } from '../botReadState';
import { botGroupAttachmentScope, botGroupDraftDoc, botGroupThreadDraftKey } from '../botGroupAttachments';
import { getBotGroupListSnapshot, refreshBotGroups, resetBotGroupStoreForTests } from '../botGroupStore';
import { botGroupSendSignature, discardFailedBotGroupSend, enqueueBotGroupSend, getBotGroupOutbox, getBotGroupOutboxPreviews, resetBotGroupOutboxForTests, startBotGroupOutbox } from '../botGroupOutbox';
import { createBotGroupOutboxStorage } from '../../../../main/maker-ipc/botGroupOutboxCore';
import * as atomic from '../../../../main/utils/atomicWriteFile';
import type { BotGroupOutboxChanged, BotGroupOutboxCommandRequest, BotGroupOutboxCommandResult, BotGroupOutboxStoredEntry } from '../../../../shared/botGroupOutboxStorage';
import { resetCompanionCloudStoreForTests } from '../companionCloudStore';
import { botGroupWorkPreview, BotGroupProcessNotes } from '../BotGroupLivePreview';
import { addSessionAttention, clearSessionAttention, getSessionAttentionKind } from '@/lib/sessionAttentionStore';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { WorkGroupBlock } from '@/components/chat/WorkGroupBlock';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { acquirePageTextAccess } from '@/lib/pageTextAccess';
import { useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { clearBotGroupDetails, preloadBotGroupDetail } from '../botGroupDetailCache';
import { BotGroupChatView } from '../BotGroupChatView';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import { ChatThreadPanel } from '../ChatThreadPanel';
import { RightSidebarHostProvider, type RightSidebarHostBridge } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { GroupMaskContext, type GroupMaskPresentation } from '../groupMaskPresentation';
import { GroupMaskProvider, resetDesktopMentionReadStoreForTests } from '../GroupMaskProvider';
import { _resetComposerSendShortcutPreferenceForTests, COMPOSER_SEND_SHORTCUT_STORAGE_KEY, useComposerSendShortcutPreference } from '@/hooks/useComposerSendShortcutPreference';
import { BotGroupProcess } from '../BotGroupProcess';
import type {
  BotGroupChangedPayload,
  BotGroupDetail,
  BotGroupMessageView,
  BotGroupPlanView,
  BotGroupSendInput,
  BotGroupSendResult,
} from '../../../../shared/botGroupChat';
import { BOT_GROUP_MESSAGE_MAX_CHARS, formatBotGroupSelectionQuotes } from '../../../../shared/botGroupChat';
import { GHOST_MEDIA_HANDOVER_MIME } from '../../../../shared/ghost';
import { formatBotMessageGroupTime } from '@cindy/maker-shared/botTimeline';
import { createIpcError, type IpcErrorCode } from '../../../../shared/ipc-errors';

vi.mock('@/components/chat/FileLightbox', () => ({
  FileLightbox: ({ filePath }: { filePath: string }) => <div data-testid="group-pdf-preview" data-path={filePath} />,
}));

const mocks = vi.hoisted(() => ({
  pet: vi.fn(),
  petEvent: vi.fn(),
  mountPet: vi.fn(),
  releasePet: vi.fn(),
  renderGroupMentions: false,
  voiceBusy: false,
  startVoice: vi.fn(() => false),
  stopVoice: vi.fn(async () => {}),
  t: (key: string, options?: Record<string, unknown>) =>
    options && 'person' in options ? `${key}:${String(options.person)}`
      : key === 'bots.groupChat.notice.memberJoinedSummary' ? `${key}:${String(options?.names)}:${String(options?.others)}`
      : key === 'bots.groupChat.notice.memberJoinedList' ? `${key}:${String(options?.names)}`
      : options && 'name' in options ? `${key}:${String(options.name)}`
      : key === 'bots.groupChat.memberCount' ? `${key}:${String(options?.count)}` : key,
  groupId: 'g1',
  locationSearch: '',
  locationKey: 'initial',
  locationState: null as {
    createdGroupInvite?: string | null;
    openGroupInviteMenu?: { groupId: string; owner: { dataOwnerId: string; generation: number } } | null;
  } | null,
  navigationType: 'POP' as 'POP' | 'PUSH' | 'REPLACE',
  confirmOutboxDelete: null as null | (() => Promise<boolean>),
  ownedBots: vi.fn(),
  createInvite: vi.fn(),
  navigate: vi.fn(),
  getBotGroup: vi.fn(),
  cachedGroup: null as BotGroupDetail | null,
  sendBotGroupMessage: vi.fn(),
  stopBotGroupRound: vi.fn(),
  continueBotGroupRound: vi.fn(),
  startBotGroupPlan: vi.fn(),
  dismissBotGroupPlan: vi.fn(),
  continueBotGroupPlan: vi.fn(),
  retryBotGroupPlan: vi.fn(),
  editBotGroupPlanStep: vi.fn(),
  openPath: vi.fn(),
  pushes: [] as Array<(payload: BotGroupChangedPayload, stamp?: unknown) => void>,
  authListeners: [] as Array<(state: { isAuthenticated: boolean; dataOwnerId?: string | null; ownerGeneration?: number }) => void>,
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
  filePaths: new Map<File, string>(),
  cacheImageFromBuffer: vi.fn(),
  cacheImageFromPath: vi.fn(),
  readImageFromClipboard: vi.fn(),
  controlledPush: null as null | ((payload: { controllers: Array<{ deviceId: string; name: string }> }) => void),
  getControlledState: vi.fn(),
  revoke: vi.fn(),
  thread: vi.fn(),
  activity: null as null | { compactDetail: string; startedAtMs: number | null; phase: string },
  ownerGeneration: { dataOwnerId: 'account-a', generation: 1 },
  remoteInvoke: vi.fn(),
  reply: vi.fn(),
  shareToMain: vi.fn(),
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: mocks.t,
    i18n: { language: 'en-US', resolvedLanguage: 'en' },
  }),
}));
vi.mock('@/features/cc-agent/hooks/useRemoteSessionSync', () => ({ useRemoteSessionSync: () => {} }));
vi.mock('@/cindy-brain/PluginUiContributions', async importOriginal => ({
  ...await importOriginal<typeof import('@/cindy-brain/PluginUiContributions')>(),
  useComposerPet: mocks.pet,
}));
vi.mock('@/cindy-brain/PluginUiView', () => ({
  PluginUiView: ({ petSurface }: { petSurface: ComposerPetSurface }) => {
    useEffect(() => {
      const disconnect = petSurface.connect(mocks.petEvent);
      mocks.mountPet();
      return () => { disconnect(); mocks.releasePet(); };
    }, [petSurface]);
    return <iframe title="group pet" />;
  },
}));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useLocation: () => ({ pathname: `/bots/groups/${mocks.groupId}`, search: mocks.locationSearch, key: mocks.locationKey, state: mocks.locationState }),
  useNavigate: () => mocks.navigate,
  useNavigationType: () => mocks.navigationType,
  useParams: () => ({ groupId: mocks.groupId }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));
vi.mock('@/contexts/dataOwnerGeneration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/contexts/dataOwnerGeneration')>(),
  getDataOwnerGeneration: () => mocks.ownerGeneration,
  isDataOwnerGenerationCurrent: (owner: { dataOwnerId: string; generation: number }) =>
    owner.dataOwnerId === mocks.ownerGeneration.dataOwnerId && owner.generation === mocks.ownerGeneration.generation,
  isDataOwnerPushCurrent: () => true,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError, warning: mocks.toastWarning, info: mocks.toastInfo } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => false) }),
  useOptionalConfirmDialog: () => mocks.confirmOutboxDelete ? { confirm: mocks.confirmOutboxDelete } : null,
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'account-a' } }) }));
vi.mock('@/lib/authService', async (original) => ({
  ...await original<typeof import('@/lib/authService')>(),
  getDataOwnerAuthMode: () => 'cloud',
}));
vi.mock('@/components/chat/MarkdownRenderer', async () => {
  const { RichAnswer } = await import('@/components/chat/RichAnswer');
  const { splitRichAnswer } = await import('@cindy/maker-shared/rich-answer');
  const { MarkdownRenderer } = await vi.importActual<typeof import('@/components/chat/MarkdownRenderer')>('@/components/chat/MarkdownRenderer');
  return {
    MarkdownRenderer: (props: Parameters<typeof MarkdownRenderer>[0]) => {
      const { content, renderRichAnswers, streamFadeKey } = props;
      if (mocks.renderGroupMentions) return <MarkdownRenderer {...props} />;
      return <div data-markdown data-session-id={props.currentSessionId}>
        {renderRichAnswers ? splitRichAnswer(content).map(part => part.kind === 'rich'
          ? <RichAnswer key={part.key} source={part.source} complete stateKey={`${streamFadeKey}:${part.key}`} renderMarkdown={text => <span>{text}</span>} />
          : part.source) : content}
      </div>;
    },
  };
});
vi.mock('mermaid', () => ({ default: {
  initialize: vi.fn(), parse: vi.fn().mockResolvedValue(true),
  render: vi.fn().mockResolvedValue({ svg: '<svg viewBox="0 0 100 100"><text>Diagram</text></svg>' }),
} }));
vi.mock('../BotGroupPendingInteraction', () => ({
  BotGroupPendingInteraction: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="pending-interaction">{sessionId}</div>
  ),
}));
vi.mock('../BotGroupTaskCard', () => ({
  BotGroupTaskCard: ({ task, owned }: { task: { title: string }; owned: boolean }) => (
    <div data-testid="bot-group-task" data-owned={String(owned)}>{task.title}</div>
  ),
  BotGroupMessageTasks: ({ liveTasks, process }: { liveTasks?: Array<{ taskId: string; title: string }>; process?: { startedTasks?: Array<{ taskId: string }> } }) => (
    liveTasks?.length || process?.startedTasks?.length ? (
      <div data-testid="bot-group-task-entries">
        {liveTasks?.map(t => <div key={t.taskId} data-testid="bot-group-live-task">{t.title}</div>)}
        {process?.startedTasks?.map(task => <div key={task.taskId}>{task.taskId}</div>)}
      </div>
    ) : null
  ),
}));
vi.mock('../BotAvatar', () => ({
  BotAvatar: ({ bot }: { bot: { name: string; avatarUrl?: string | null } }) => <span data-avatar={bot.name} data-avatar-url={bot.avatarUrl} />,
}));
vi.mock('../BotGenerationLabel', () => ({
  BotGenerationLabel: ({ phase }: { phase?: string }) => <span>{`phase:${phase}`}</span>,
}));
vi.mock('@/state/agentIslandActivity', () => ({ useAgentIslandActivity: () => mocks.activity }));
vi.mock('../useBotGroupVoiceInput', () => {
  const ownsDraft = () => false;
  return { useBotGroupVoiceInput: ({ text, onStart }: { text: string; onStart?: () => void }) => ({
  ownsDraft,
  displayText: text, state: mocks.voiceBusy ? 'listening' : 'idle',
  isBusy: mocks.voiceBusy, isListening: mocks.voiceBusy, isCaptureReady: false,
  lastError: null, shortcutLabel: '', start: () => {
    const started = mocks.startVoice();
    if (started) onStart?.();
    return started;
  }, stop: mocks.stopVoice, cancel: async () => {},
}) }; });

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 0 });
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

it.each(['PageUp', 'Home', 'scrollbar'])('keeps explicit %s browsing while content grows', async action => {
  const observed = new Map<Element, ResizeObserverCallback>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(element: Element) { observed.set(element, this.callback); }
    unobserve(element: Element) { observed.delete(element); }
    disconnect() {}
  });
  renderView();
  const scroller = await screen.findByTestId('bot-group-timeline');
  let height = 1400;
  Object.defineProperties(scroller, {
    scrollHeight: { configurable: true, get: () => height },
    clientHeight: { configurable: true, value: 600 },
  });
  scroller.scrollTop = 800; fireEvent.scroll(scroller);
  if (action === 'scrollbar') fireEvent.pointerDown(scroller);
  else fireEvent.keyDown(scroller, { key: action });
  height = 1410; scroller.scrollTop = 200; fireEvent.scroll(scroller);
  act(() => observed.get(scroller)!([], {} as ResizeObserver));
  expect(scroller.scrollTop).toBe(200);
  if (action === 'scrollbar') {
    fireEvent.pointerUp(scroller);
    height = 1420;
    act(() => observed.get(scroller)!([], {} as ResizeObserver));
    expect(scroller.scrollTop).toBe(200);
  }
});

function msg(overrides: Partial<BotGroupMessageView>): BotGroupMessageView {
  return {
    id: 'm',
    sequence: 1,
    kind: 'message',
    authorKind: 'user',
    authorBotId: null,
    authorName: '',
    content: '',
    mentions: { all: false, botIds: [] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function detail(overrides: Partial<BotGroupDetail> = {}): BotGroupDetail {
  return {
    id: 'g1', supportsOwnedStop: true,
    name: '周末出游',
    replyMode: 'all',
    speakingMode: 'auto',
    members: [
      { botId: 'mimi', name: '咪咪', avatar: '', avatarColor: 'red', status: 'active', isOwned: true },
      { botId: 'xiaoman', name: '小满', avatar: '', avatarColor: 'blue', status: 'active', isOwned: true },
    ],
    organizerBotId: 'mimi',
    projectDir: null,
    lastMessage: null,
    speakingBotIds: [],
    planningBotId: null,
    openPlan: null,
    createdAt: 1,
    updatedAt: 1,
    plans: [],
    messages: [
      msg({ id: 'u1', sequence: 1, content: '@小满 帮我查余票' }),
      msg({
        id: 'b1',
        sequence: 2,
        authorKind: 'bot',
        authorBotId: 'xiaoman',
        authorName: '小满',
        content: '周六 8:10 有票',
      }),
      msg({
        id: 'n1',
        sequence: 3,
        kind: 'notice',
        authorKind: 'system',
        authorName: '咪咪',
        noticeCode: 'member-timeout',
      }),
      msg({ id: 'e1', sequence: 4, kind: 'round-end', authorKind: 'system' }),
    ],
    hasMoreBefore: false,
    round: { status: 'idle', speakers: [], canContinue: true },
    ...overrides,
  };
}

function plan(overrides: Partial<BotGroupPlanView> = {}): BotGroupPlanView {
  return {
    id: 'p1', canStop: true,
    status: 'proposed',
    organizerBotId: 'mimi',
    organizerName: '咪咪',
    steps: [
      { position: 0, canStop: true, botId: 'mimi', botName: '咪咪', task: '想清楚这页讲什么', status: 'pending' },
      { position: 1, canStop: true, botId: 'xiaoman', botName: '小满', task: '画设计稿', status: 'pending' },
    ],
    currentStep: null,
    workDir: null,
    branch: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const planCard = msg({
  id: 'plan-1',
  sequence: 10,
  kind: 'plan',
  authorKind: 'bot',
  authorBotId: 'mimi',
  authorName: '咪咪',
  planId: 'p1',
});

function openSummary(planView: BotGroupPlanView): NonNullable<BotGroupDetail['openPlan']> {
  const current = planView.steps.find((step) => step.position === planView.currentStep) ?? null;
  return {
    id: planView.id,
    status: planView.status,
    currentStep: planView.currentStep,
    stepCount: planView.steps.length,
    currentBotName: current?.botName ?? null,
    currentStepStatus: current?.status ?? null,
  };
}

function withPlan(planView: BotGroupPlanView, extra: BotGroupMessageView[] = [], overrides: Partial<BotGroupDetail> = {}) {
  const open = ['proposed', 'running', 'waiting'].includes(planView.status);
  return detail({
    messages: [msg({ id: 'u1', sequence: 1, content: '帮我做官网介绍页' }), planCard, ...extra],
    plans: [planView],
    openPlan: open ? openSummary(planView) : null,
    round: { status: 'idle', speakers: [], canContinue: false },
    ...overrides,
  });
}

function diskFile(name: string, type: string, path = `/tmp/${name}`): File {
  const file = new File(['content'], name, { type });
  mocks.filePaths.set(file, path);
  return file;
}

function pickFiles(files: File[]) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files } });
}

function clipboardFileItem(file: File, directory = false) {
  return { kind: 'file', type: file.type, getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: directory }) };
}

function lastSend(): Record<string, unknown> {
  const calls = mocks.sendBotGroupMessage.mock.calls;
  return calls[calls.length - 1]![0] as Record<string, unknown>;
}

function HeaderSlot() {
  return <header data-testid="content-header">{useFeatureContentHeader()}</header>;
}

function groupView() {
  return (
    <Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}>
      <HeaderSlot />
      <BotGroupChatView />
    </FeatureSidebarSlotProvider>
    </Tooltip.Provider>
  );
}

function renderView() {
  return render(groupView());
}

it.each([false, true])('renders a private task entry inside the personal reply (topic mode: %s)', async topicMode => {
  const group = detail({ serverBacked: true, ...(topicMode ? { chatMode: 'topic', topicPostPermission: 'all' } : {}) });
  group.messages = [msg({ isSelf: true, content: '我来处理',
    process: { groupId: group.id, executionId: 'exec', sessionId: 'opener', clientId: 'turn', startedTasks: [{ taskId: 'private-task' }] },
  })];
  mocks.getBotGroup.mockResolvedValue({ ok: true, group });
  renderView();
  const bubble = await screen.findByTestId(topicMode ? 'bot-group-topic-card' : 'bot-group-self-bubble');
  expect(within(bubble).getByTestId('bot-group-task-entries').textContent).toBe('private-task');
  if (topicMode) {
    expect(screen.getByTestId('bot-group-topic-self-tag').textContent).toBe('bots.groupChat.mask.catchup.me');
  } else {
    expect(screen.queryByTestId('bot-group-topic-self-tag')).toBeNull();
  }
});

it('refreshes the open group header when only the group photo changes', async () => {
  const group = detail({ serverBacked: true, avatarUrl: null });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group });
  renderView();
  await screen.findByText('周六 8:10 有票');
  const header = screen.getByTestId('content-header');
  const avatars = () => Array.from(header.querySelectorAll('[data-avatar]'));
  expect(avatars().map(avatar => avatar.getAttribute('data-avatar'))).toEqual(['咪咪', '小满']);

  for (const avatarUrl of ['https://cdn.example.com/first.png', 'https://cdn.example.com/second.png', null]) {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...group, avatarUrl } });
    act(() => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'updated' })); });
    await waitFor(() => {
      expect(avatars().map(avatar => avatar.getAttribute('data-avatar-url'))).toEqual(avatarUrl ? [avatarUrl] : [null, null]);
    });
  }
});

beforeEach(() => {
  mocks.confirmOutboxDelete = null;
  mocks.renderGroupMentions = false;
  clearBotGroupDetails();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  resetCompanionCloudStoreForTests();
  mocks.remoteInvoke.mockReset();
  window.localStorage.clear();
  _resetComposerSendShortcutPreferenceForTests();
  for (const id of ['g1', 'g2']) clearDraft(botGroupAttachmentScope(id));
  for (const root of ['u1', 'b1', 'q1', 'm']) clearDraft(botGroupThreadDraftKey('g1', root));
  mocks.toastWarning.mockReset();
  mocks.startVoice.mockReset().mockReturnValue(false);
  mocks.filePaths = new Map();
  mocks.cacheImageFromBuffer.mockReset().mockResolvedValue({ url: 'cindy-media://blobs/pasted.png', filename: 'pasted.png' });
  mocks.cacheImageFromPath.mockReset().mockResolvedValue({ url: 'cindy-media://blobs/photo.png', filename: 'photo.png' });
  mocks.readImageFromClipboard.mockReset().mockResolvedValue(null);
  resetBotReadStateForTests();
  resetBotGroupOutboxForTests();
  mocks.groupId = 'g1';
  mocks.locationState = null;
  mocks.navigationType = 'POP';
  mocks.ownedBots.mockReset().mockResolvedValue({ ok: true, bots: [] });
  mocks.locationSearch = '';
  mocks.locationKey = 'initial';
  mocks.createInvite.mockReset().mockResolvedValue({ ok: true, link: 'cindy://chat-invite/preview', expiresAt: null, reusable: true });
  mocks.controlledPush = null;
  mocks.getControlledState.mockReset().mockResolvedValue({ controlledBy: [] });
  mocks.revoke.mockReset();
  mocks.navigate.mockReset();
  mocks.toastError.mockReset();
  mocks.toastInfo.mockReset();
  mocks.pushes = [];
  mocks.authListeners = [];
  mocks.ownerGeneration = { dataOwnerId: 'account-a', generation: 1 };
  mocks.cachedGroup = null;
  mocks.getBotGroup.mockReset().mockResolvedValue({ ok: true, group: detail() });
  mocks.sendBotGroupMessage.mockReset().mockResolvedValue({ ok: true, messageId: 'u2' });
  mocks.stopBotGroupRound.mockReset().mockResolvedValue({ ok: true });
  mocks.continueBotGroupRound.mockReset().mockResolvedValue({ ok: true });
  mocks.startBotGroupPlan.mockReset().mockResolvedValue({ ok: true });
  mocks.dismissBotGroupPlan.mockReset().mockResolvedValue({ ok: true });
  mocks.continueBotGroupPlan.mockReset().mockResolvedValue({ ok: true });
  mocks.retryBotGroupPlan.mockReset().mockResolvedValue({ ok: true });
  mocks.editBotGroupPlanStep.mockReset().mockResolvedValue({ ok: true });
  mocks.openPath.mockReset().mockResolvedValue({ success: true });
  mocks.thread.mockReset().mockImplementation(async ({ rootId }: { rootId: string }) => ({
    ok: true,
    root: msg({ id: rootId, content: `Thread root ${rootId}` }),
    replies: [msg({ id: `reply-${rootId}`, content: `Reply to ${rootId}` })],
    hasMore: false,
  }));
  mocks.reply.mockReset().mockResolvedValue({ ok: true, messageId: 'new-reply' });
  mocks.shareToMain.mockReset().mockResolvedValue({ ok: true, messageId: 'share-1', alreadyShared: false });
  mocks.toastInfo.mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      clientEndpoints: { shareBaseUrl: 'https://share.example' },
      onSelectionContextMenuAddToChat: () => () => {},
      onAuthStateChange: (cb: (state: { isAuthenticated: boolean; dataOwnerId?: string | null; ownerGeneration?: number }) => void) => {
        mocks.authListeners.push(cb);
        return () => {
          mocks.authListeners = mocks.authListeners.filter((entry) => entry !== cb);
        };
      },
      deviceLink: {
        invoke: mocks.remoteInvoke,
        subscribe: vi.fn(async () => ({ ok: true })),
        unsubscribe: vi.fn(async () => ({ ok: true })),
        onRemotePush: () => () => {},
        getState: mocks.getControlledState,
        onControlledState: (callback: NonNullable<typeof mocks.controlledPush>) => {
          mocks.controlledPush = callback;
          return () => {};
        },
        revoke: mocks.revoke,
      },
      openPath: (...args: unknown[]) => mocks.openPath(...args),
      getFilePath: (file: File) => mocks.filePaths.get(file) ?? '',
      cacheImageFromPath: (...args: unknown[]) => mocks.cacheImageFromPath(...args),
      cacheImageFromBuffer: (...args: unknown[]) => mocks.cacheImageFromBuffer(...args),
      readImageFromClipboard: (...args: unknown[]) => mocks.readImageFromClipboard(...args),
      cleanupCachedImages: vi.fn(async () => undefined),
      getFileThumbnail: vi.fn(async () => null),
      maker: {
        chatServer: { createInvite: mocks.createInvite, ownedBots: mocks.ownedBots, thread: mocks.thread, reply: mocks.reply, shareToMain: mocks.shareToMain, reactorsPage: vi.fn(async () => ({ ok: true, reactors: [] })) },
        listBotGroups: vi.fn(async () => ({ ok: true, groups: [] })),
        getBotGroup: (...args: unknown[]) => (args[1] as { cacheOnly?: boolean } | undefined)?.cacheOnly
          ? Promise.resolve(mocks.cachedGroup ? { ok: true, group: mocks.cachedGroup } : { ok: false, errorCode: 'NOT_FOUND' })
          : mocks.getBotGroup(...args),
        sendBotGroupMessage: (...args: unknown[]) => mocks.sendBotGroupMessage(...args),
        stopBotGroupRound: (...args: unknown[]) => mocks.stopBotGroupRound(...args),
        continueBotGroupRound: (...args: unknown[]) => mocks.continueBotGroupRound(...args),
        startBotGroupPlan: (...args: unknown[]) => mocks.startBotGroupPlan(...args),
        dismissBotGroupPlan: (...args: unknown[]) => mocks.dismissBotGroupPlan(...args),
        continueBotGroupPlan: (...args: unknown[]) => mocks.continueBotGroupPlan(...args),
        retryBotGroupPlan: (...args: unknown[]) => mocks.retryBotGroupPlan(...args),
        editBotGroupPlanStep: (...args: unknown[]) => mocks.editBotGroupPlanStep(...args),
        onBotGroupChanged: (cb: (payload: BotGroupChangedPayload, stamp?: unknown) => void) => {
          mocks.pushes.push(cb);
          return () => {
            mocks.pushes = mocks.pushes.filter((entry) => entry !== cb);
          };
        },
      },
    },
  });
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('desktop group outbox storage failure', () => {
  const head = '@咪咪 第一条';
  const follower = '第二条 @咪咪';
  const afterRestart = '@咪咪 重启后';
  const windowsText = '另一设备 @咪咪';
  const afterWindows = '对照后 @咪咪';
  const afterRecovery = '@咪咪 恢复后';
  const rowFor = (text: string) => screen.queryAllByTestId('bot-group-outbox')
    .find(row => row.textContent?.includes(text));
  const actionsFor = (row: HTMLElement) => within(row).queryAllByRole('button', {
    name: /^(bots\.retry|newChat\.remoteOutbox\.delete)$/,
  }).filter(button => !(button as HTMLButtonElement).disabled);

  function openOutbox({ hostOwned = false, rateLimitHead = false, sendWriteOnly = false, failAllHeadWrites = false,
    failSentWrite = false, journalReceipt = false } = {}) {
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-group-outbox-view-'));
    const owner = mocks.ownerGeneration;
    const listeners = new Set<(event: BotGroupOutboxChanged) => void>();
    const newSender = () => Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const openMain = () => createBotGroupOutboxStorage({
      currentOwner: () => owner,
      boundaryPending: () => false,
      ownerRoot: () => root,
      legacyPolicy: hostOwned ? 'preserve' : undefined,
      readReceipt: input => journalReceipt ? accepted.get(input.clientId) : undefined,
      retain: async () => async () => {},
      release: async () => {},
      publish: event => { for (const listener of listeners) listener(event); },
    });
    let main = openMain();
    let sender = newSender();
    let stop = () => {};
    let faultEnabled = !rateLimitHead;
    let faultStatus: BotGroupOutboxStoredEntry['status'] = failSentWrite ? 'sent' : 'sending';
    let historyDelayed = false;
    const accepted = new Map<string, string>();
    const attempts: string[] = [];
    let rejectHeadOnce = rateLimitHead;
    let sendingThroughMain = false;
    let writeFailures = 0;
    const realWrite = atomic.atomicWriteFileSync;
    const write = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation((filename, raw, options) => {
      if (faultEnabled && (!sendWriteOnly || sendingThroughMain) && path.dirname(filename) === root && existsSync(filename)) {
        const entry = JSON.parse(raw) as BotGroupOutboxStoredEntry | null;
        if (entry?.input.groupId === 'g1' && entry.input.text === head && (failAllHeadWrites || entry.status === faultStatus)) {
          writeFailures += 1;
          throw Object.assign(new Error('outbox write failed'), { code: 'EIO' });
        }
      }
      realWrite(filename, raw, options);
    });
    onTestFinished(() => {
      stop();
      write.mockRestore();
      rmSync(root, { recursive: true, force: true });
    });
    mocks.confirmOutboxDelete = async () => true;
    Object.defineProperty(window.electronAPI, 'platform', { value: 'darwin' });
    mocks.renderGroupMentions = true;
    window.electronAPI.maker.botGroupOutbox = request => main.access(request);
    window.electronAPI.maker.botGroupOutboxCommand = request => main.command(sender, request);
    window.electronAPI.maker.onBotGroupOutboxChanged = listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    };
    const groups = new Map(['g1', 'g2'].map(id => [id, detail({
      id, name: id, messages: [], serverBacked: true, external: false, replyMode: 'mentioned',
    })]));
    const history = (id = 'g1') => groups.get(id)!.messages;
    const service = async (input: BotGroupSendInput): Promise<BotGroupSendResult> => {
      attempts.push(input.clientId);
      const known = accepted.get(input.clientId);
      if (known) return { ok: true, messageId: known };
      if (input.text === head && rejectHeadOnce) {
        rejectHeadOnce = false;
        return { ok: false, errorCode: 'SERVICE_ERROR', retryAt: Date.now() + 60_000, message: '' };
      }
      const group = groups.get(input.groupId)!;
      const sequence = group.messages.length + 1;
      const messageId = `cloud-${sequence}`;
      const messages = [...group.messages, msg({
        id: messageId, sequence, content: input.text, isSelf: true, mentions: input.mentions,
      })];
      if (input.mentions.botIds.includes('mimi')) {
        messages.push(msg({
          id: `reply-${sequence}`, sequence: sequence + 1, authorKind: 'bot',
          authorBotId: 'mimi', authorName: '咪咪', content: `收到了：${input.text}`,
        }));
      }
      groups.set(group.id, { ...group, messages });
      accepted.set(input.clientId, messageId);
      for (const push of mocks.pushes) push({ groupId: group.id, change: 'messages' });
      return { ok: true, messageId };
    };
    mocks.getBotGroup.mockImplementation(async (id: string) => ({ ok: true,
      group: historyDelayed ? { ...groups.get(id)!, messages: [] } : groups.get(id)! }));
    window.electronAPI.maker.sendBotGroupMessage = async (input, execution) => {
      sendingThroughMain = true;
      try { return await main.send(sender, input, execution, service); }
      finally { sendingThroughMain = false; }
    };
    const mount = () => {
      stop = startBotGroupOutbox();
      return renderView();
    };
    let view = mount();
    return {
      history,
      failures: () => writeFailures,
      failWrites: () => { faultEnabled = true; },
      failPreparation: () => { faultStatus = 'sending'; faultEnabled = true; },
      delayHistory: () => { historyDelayed = true; },
      showHistory: () => { historyDelayed = false; },
      attempts,
      restoreWrites: () => { faultEnabled = false; },
      async flush() {
        return (await main.command(sender, { action: 'snapshot', owner })).entries;
      },
      async showGroup(groupId: string) {
        view.unmount();
        mocks.groupId = groupId;
        view = renderView();
        await screen.findByRole('textbox');
      },
      async restart(beforeReopen?: () => void) {
        await act(async () => { await main.command(sender, { action: 'snapshot', owner }); });
        view.unmount();
        stop();
        resetBotGroupOutboxForTests();
        clearBotGroupDetails();
        await main.command(sender, { action: 'snapshot', owner });
        beforeReopen?.();
        main = openMain();
        sender = newSender();
        view = mount();
        await screen.findByRole('textbox');
      },
      sendViaWindows: () => main.send(newSender(), {
        groupId: 'g1', clientId: 'windows-message', text: windowsText, mentions: { all: false, botIds: ['mimi'] },
      }, undefined, service),
    };
  }

  async function sendFromComposer(text: string, file?: File) {
    const input = await screen.findByRole('textbox');
    if (file) {
      pickFiles([file]);
      await screen.findByAltText(file.name);
    }
    fireEvent.change(input, { target: { value: text, selectionStart: text.length } });
    fireEvent.keyDown(input, { key: 'Enter' });
  }

  async function expectDelivered(text: string, history: () => BotGroupMessageView[]) {
    await waitFor(() => {
      const delivered = history().filter(message => message.content === text);
      expect(delivered, `server history for ${text}`).toHaveLength(1);
      expect(delivered[0]!.mentions.botIds).toEqual(['mimi']);
      expect(history()).toContainEqual(expect.objectContaining({
        authorBotId: 'mimi', sequence: delivered[0]!.sequence + 1, content: `收到了：${text}`,
      }));
      expect(rowFor(text)).toBeUndefined();
      expect(document.querySelector(`[data-bot-group-message-id="${delivered[0]!.id}"]`)).toBeTruthy();
    }, { onTimeout: error => error });
  }

  it('offers failure and a recovery action when a local group message cannot be written for delivery', async () => {
    const outbox = openOutbox();
    await sendFromComposer(head);
    await waitFor(() => expect(outbox.failures()).toBeGreaterThan(0));
    await sendFromComposer(follower);
    await waitFor(() => {
      const row = rowFor(head)!;
      expect(row).toBeTruthy();
      expect(row.querySelector('[data-bot-group-mention]')?.textContent).toBe('@咪咪');
      expect(outbox.history().some(message => message.content === head)).toBe(false);
      const status = within(row).queryByRole('status')?.textContent;
      expect({
        failure: within(row).queryByRole('alert')?.textContent,
        actions: actionsFor(row).map(button => button.textContent),
      }, `message status: ${status}`).toEqual({
        failure: expect.stringMatching(/\S/),
        actions: expect.arrayContaining([expect.any(String)]),
      });
    }, { onTimeout: error => error });
  });

  it('delivers queued and new mentions after reopening a group with a local storage failure', async () => {
    const outbox = openOutbox();
    await sendFromComposer(head);
    await waitFor(() => expect(outbox.failures()).toBeGreaterThan(0));
    await sendFromComposer(follower);
    await waitFor(() => expect(rowFor(follower)).toBeTruthy());
    await outbox.restart();
    await sendFromComposer(afterRestart);
    await act(async () => { expect(await outbox.sendViaWindows()).toMatchObject({ ok: true }); });
    await expectDelivered(windowsText, outbox.history);
    await sendFromComposer(afterWindows);
    await waitFor(() => expect(rowFor(afterWindows) ?? outbox.history().find(message => message.content === afterWindows)).toBeTruthy());
    const row = rowFor(head);
    const actions = row ? actionsFor(row) : [];
    const clear = actions.find(button => button.textContent === 'newChat.remoteOutbox.delete');
    if (clear) fireEvent.click(clear);
    else if (actions[0]) {
      outbox.restoreWrites();
      fireEvent.click(actions[0]);
      await expectDelivered(head, outbox.history);
    }
    await act(async () => { window.dispatchEvent(new Event('online')); });
    const queued = [follower, afterRestart, afterWindows];
    const deliveredTexts = () => outbox.history()
      .filter(message => message.authorKind === 'user' && message.content !== head && message.content !== windowsText)
      .map(message => message.content);
    await waitFor(() => expect(deliveredTexts(), 'local messages delivered after restart').toEqual(queued),
      { onTimeout: error => error });
    for (const text of queued) await expectDelivered(text, outbox.history);
    await sendFromComposer(afterRecovery);
    await expectDelivered(afterRecovery, outbox.history);
    expect(deliveredTexts()).toEqual([...queued, afterRecovery]);
  });

  it('still delivers mentions at either end of the composer text in another group on the same desktop', async () => {
    const outbox = openOutbox();
    await sendFromComposer(head);
    await waitFor(() => expect(outbox.failures()).toBeGreaterThan(0));
    await outbox.showGroup('g2');
    for (const text of ['@咪咪 另一群开头', '另一群结尾 @咪咪']) {
      await sendFromComposer(text);
      await expectDelivered(text, () => outbox.history('g2'));
    }
    expect(outbox.history()).toEqual([]);
  });

  it('still delivers and triggers the same partner via the other device while the local message is unsent', async () => {
    const outbox = openOutbox();
    await sendFromComposer(head);
    await waitFor(() => expect(outbox.failures()).toBeGreaterThan(0));
    expect(outbox.history()).toEqual([]);
    await act(async () => { expect(await outbox.sendViaWindows()).toMatchObject({ ok: true }); });
    await expectDelivered(windowsText, outbox.history);
    expect(outbox.history().map(message => message.sequence)).toEqual([1, 2]);
    expect(rowFor(head)).toBeTruthy();
  });

  it.each([false, true])('retries the queue head automatically after a transient write failure (Host-owned: %s)', async (hostOwned) => {
    const outbox = openOutbox({ hostOwned });
    await sendFromComposer(head);
    await waitFor(() => expect(within(rowFor(head)!).queryByRole('alert')).toBeTruthy());
    await outbox.flush();
    expect(outbox.failures()).toBe(1);
    outbox.restoreWrites();
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await sendFromComposer(follower);
    for (const text of [head, follower]) await expectDelivered(text, outbox.history);
    expect(outbox.history().filter(message => message.isSelf).map(message => message.content)).toEqual([head, follower]);
  });

  it.each(['image', 'rate limit'] as const)('resumes the %s queue head in order after repeated write failures and restart', async (scenario) => {
    const rateLimitHead = scenario === 'rate limit';
    const outbox = openOutbox({ rateLimitHead });
    const realNow = Date.now;
    const now = vi.spyOn(Date, 'now');
    onTestFinished(() => { now.mockRestore(); });
    await sendFromComposer(head, rateLimitHead ? undefined : diskFile('photo.png', 'image/png'));
    if (rateLimitHead) {
      await waitFor(() => expect(getBotGroupOutbox('g1')[0]?.retryAt).toBeGreaterThan(realNow()));
      const retryAt = getBotGroupOutbox('g1')[0]!.retryAt!;
      outbox.failWrites();
      now.mockImplementation(() => Math.max(realNow(), retryAt + 1));
      await act(async () => { window.dispatchEvent(new Event('online')); });
    }
    await waitFor(() => expect(outbox.failures()).toBeGreaterThan(0));
    await outbox.flush();
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(outbox.failures()).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(within(rowFor(head)!).queryByRole('alert')).toBeTruthy());
    if (!rateLimitHead) expect(within(rowFor(head)!).getByAltText('photo.png')).toBeTruthy();
    expect(outbox.history()).toEqual([]);
    outbox.restoreWrites();
    await outbox.restart();
    await sendFromComposer(follower);
    for (const text of [head, follower]) await expectDelivered(text, outbox.history);
    expect(outbox.history().filter(message => message.isSelf).map(message => message.content)).toEqual([head, follower]);
  });

  it('retries the original message from the failure bubble after writes recover', async () => {
    const outbox = openOutbox();
    await sendFromComposer(head);
    const retry = await waitFor(() => within(rowFor(head)!).getByRole('button', { name: 'bots.retry' }));
    await outbox.flush();
    outbox.restoreWrites();
    fireEvent.click(retry);
    await expectDelivered(head, outbox.history);
  });

  it('keeps the message recoverable when every update to the queue head fails', async () => {
    const outbox = openOutbox({ failAllHeadWrites: true });
    await sendFromComposer(head);
    await waitFor(() => expect(within(rowFor(head)!).queryByRole('alert')).toBeTruthy());
    await sendFromComposer(follower);
    await screen.findByText('bots.groupChat.outbox.waitingForFailed');
    const entries = await outbox.flush();
    expect(entries).toContainEqual(expect.objectContaining({ status: 'sending', input: expect.objectContaining({ text: head }) }));
    expect(outbox.history()).toEqual([]);
    outbox.restoreWrites();
    await outbox.restart();
    for (const text of [head, follower]) await expectDelivered(text, outbox.history);
    expect(outbox.history().filter(message => message.isSelf).map(message => message.content)).toEqual([head, follower]);
  });

  it.each(['available', 'delayed'] as const)(
    'never offers edit or delete for an accepted message whose receipt was not saved (history %s)', async (receipt) => {
      const outbox = openOutbox({ failSentWrite: true, journalReceipt: receipt === 'available' });
      await sendFromComposer(head);
      await waitFor(() => expect(outbox.failures()).toBeGreaterThan(0));
      await outbox.flush();
      const [stored] = await outbox.flush();
      expect(stored).toMatchObject({ status: 'sending', input: { text: head } });
      expect(stored).not.toHaveProperty('deliveryPending');
      expect(outbox.history().filter(message => message.content === head)).toHaveLength(1);

      if (receipt === 'delayed') outbox.delayHistory();
      const failuresBeforeRestart = outbox.failures();
      await outbox.restart(outbox.failPreparation);
      await waitFor(() => expect(outbox.failures()).toBeGreaterThan(failuresBeforeRestart));
      await act(async () => { await outbox.flush(); });
      await act(async () => { window.dispatchEvent(new Event('online')); });
      await waitFor(() => expect(outbox.failures()).toBeGreaterThan(failuresBeforeRestart + 1));
      const row = rowFor(head)!;
      expect(row).toBeTruthy();
      expect(within(row).queryByRole('alert')).toBeNull();
      expect(actionsFor(row)).toEqual([]);

      outbox.restoreWrites();
      outbox.showHistory();
      await act(async () => { window.dispatchEvent(new Event('online')); });
      await sendFromComposer(follower);
      for (const text of [head, follower]) await expectDelivered(text, outbox.history);
      expect(new Set(outbox.attempts.slice(0, -1))).toEqual(new Set([outbox.attempts[0]]));
      expect(outbox.history().filter(message => message.isSelf).map(message => message.content)).toEqual([head, follower]);
    });

  it('keeps the never-submitted message recoverable after a restart while preparation still fails', async () => {
    const outbox = openOutbox();
    await sendFromComposer(head);
    await waitFor(() => expect(within(rowFor(head)!).queryByRole('alert')).toBeTruthy());
    const failuresBeforeRestart = outbox.failures();
    await outbox.restart();
    await waitFor(() => expect(outbox.failures()).toBeGreaterThan(failuresBeforeRestart));
    await waitFor(() => expect(within(rowFor(head)!).queryByRole('alert')).toBeTruthy());
    expect(actionsFor(rowFor(head)!).map(button => button.textContent))
      .toEqual(expect.arrayContaining(['newChat.remoteOutbox.delete']));
    expect(outbox.attempts).toEqual([]);
    expect(outbox.history()).toEqual([]);
  });

  it('keeps the existing recovery for a storage failure during send admission', async () => {
    const outbox = openOutbox({ sendWriteOnly: true });
    await sendFromComposer(head);
    await waitFor(() => expect(outbox.failures()).toBeGreaterThan(0));
    await outbox.flush();
    expect(within(rowFor(head)!).queryByRole('alert')).toBeNull();
    expect(outbox.history()).toEqual([]);
    outbox.restoreWrites();
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await sendFromComposer(follower);
    for (const text of [head, follower]) await expectDelivered(text, outbox.history);
    expect(outbox.history().filter(message => message.isSelf).map(message => message.content)).toEqual([head, follower]);
  });
});

describe('BotGroupChatView', () => {
  it('quotes the work offer only after confirming a volunteer request', async () => {
    const source = msg({ id: 'source', authorBotId: 'a', authorName: 'Alex', content: 'Agenda' });
    const offer = msg({ id: 'offer', sequence: 2, authorBotId: 'a', authorName: 'Alex', content: '📋 · Open for volunteers\nDemo',
      quote: { messageId: 'source', authorKind: 'user', authorName: 'Alex', sequence: 1, attachmentCount: 0, attachmentName: null, excerpt: 'Agenda' } });
    const alex = { botId: 'a', actorId: 'a', name: 'Alex', actorKind: 'human' as const, status: 'active' as const, avatar: '', avatarColor: '' };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, selfActorId: 'b', members: [alex], messages: [source, offer] }) });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.handoff.action.apply' }));
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.handoff.send' }));
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0]).toMatchObject({
      groupId: 'g1', text: '🙋 · bots.groupChat.handoff.state.apply',
      quote: { messageId: 'offer' }, mentions: { all: false, botIds: ['a'] },
    });
  });

  it('omits the handoff mention when accepting a delivery from a departed member', async () => {
    const source = msg({ id: 'source', authorBotId: 'a', authorName: 'Alex', content: 'Agenda' });
    const offer = msg({ id: 'offer', sequence: 2, authorBotId: 'a', authorName: 'Alex', content: '📋 · Open for volunteers\nDemo',
      quote: { messageId: 'source', authorKind: 'user', authorName: 'Alex', sequence: 1, attachmentCount: 0, attachmentName: null, excerpt: 'Agenda' } });
    const apply = msg({ id: 'apply', sequence: 3, authorBotId: 'b', authorName: 'Bea', content: '🙋 · Applied',
      quote: { messageId: 'offer', authorKind: 'user', authorName: 'Alex', sequence: 2, attachmentCount: 0, attachmentName: null, excerpt: 'Demo' } });
    const assign = msg({ id: 'assign', sequence: 4, authorBotId: 'a', authorName: 'Alex', content: '🤝 · Assigned',
      quote: { messageId: 'apply', authorKind: 'user', authorName: 'Bea', sequence: 3, attachmentCount: 0, attachmentName: null, excerpt: 'Applied' } });
    const deliver = msg({ id: 'deliver', sequence: 5, authorBotId: 'b', authorName: 'Bea', content: '📦 · Delivered\nReady',
      quote: { messageId: 'assign', authorKind: 'user', authorName: 'Alex', sequence: 4, attachmentCount: 0, attachmentName: null, excerpt: 'Assigned' } });
    const alex = { botId: 'a', actorId: 'a', name: 'Alex', actorKind: 'human' as const, isSelf: true, status: 'active' as const, avatar: '', avatarColor: '' };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, selfActorId: 'a', members: [alex], messages: [source, offer, apply, assign, deliver] }) });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.handoff.action.accept' }));
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.handoff.send' }));
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0]).toMatchObject({
      groupId: 'g1', text: '✅ · bots.groupChat.handoff.state.accept',
      quote: { messageId: 'deliver' }, mentions: { all: false, botIds: [] },
    });
  });

  it('omits the handoff mention when offering work from a departed member message', async () => {
    const source = msg({ id: 'source', authorBotId: 'gone', authorName: 'Former', content: 'Legacy plan' });
    const alex = { botId: 'a', actorId: 'a', name: 'Alex', actorKind: 'human' as const, isSelf: true, status: 'active' as const, avatar: '', avatarColor: '' };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, selfActorId: 'a', members: [alex], messages: [source] }) });
    renderView();
    const text = await screen.findByText('Legacy plan');
    const article = text.closest('article')!;
    fireEvent.pointerDown(within(article).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.handoff.action.offer' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Follow up' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.handoff.send' }));
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0]).toMatchObject({
      groupId: 'g1', text: '📋 · bots.groupChat.handoff.state.offer\nFollow up',
      quote: { messageId: 'source' }, mentions: { all: false, botIds: [] },
    });
  });

  it.each(['hidden', 'owner', 'generation', 'revision'] as const)('rejects a late sidebar preview after %s', async boundary => {
    const initial = mocks.ownerGeneration;
    const api = window.electronAPI.maker;
    const group = detail({ historyRevision: 'old', messages: [msg({ content: 'Former room content' })] });
    let finish!: (result: { ok: true; group: BotGroupDetail }) => void;
    const get = vi.spyOn(api, 'getBotGroup').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    try {
      const pending = preloadBotGroupDetail(group.id, false);
      if (boundary === 'owner' || boundary === 'generation') {
        mocks.ownerGeneration = { dataOwnerId: boundary === 'owner' ? 'account-b' : initial.dataOwnerId, generation: initial.generation + 1 };
      } else {
        for (const push of mocks.pushes) push(boundary === 'hidden'
          ? { groupId: group.id, change: 'list', listState: { hidden: true, revision: 1 } }
          : { groupId: group.id, change: 'messages', historyRevision: 'new' });
      }
      finish({ ok: true, group });
      await pending;
      get.mockImplementation(() => new Promise(() => {}));
      renderView();
      expect(screen.queryByText('Former room content')).toBeNull();
    } finally { get.mockRestore(); mocks.ownerGeneration = initial; }
  });

  it('reads a known local group once without a redundant cacheOnly read', async () => {
    const localGroup = detail({ messages: [msg({ content: 'Local SQLite group message' })] });
    delete (localGroup as { serverBacked?: boolean }).serverBacked;
    window.electronAPI.maker.listBotGroups = vi.fn(async () => ({ ok: true as const, groups: [localGroup] }));
    refreshBotGroups();
    await waitFor(() => expect(getBotGroupListSnapshot().groups.some(g => g.id === localGroup.id)).toBe(true));

    const get = vi.spyOn(window.electronAPI.maker, 'getBotGroup').mockResolvedValue({ ok: true, group: localGroup });
    try {
      renderView();
      expect(await screen.findByText('Local SQLite group message')).toBeTruthy();
      expect(get.mock.calls).toEqual([[localGroup.id, undefined]]);
    } finally { get.mockRestore(); }
  });

  it.each(['group', 'thread'])('sanitizes selection copy in the real %s timeline', async (timeline) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    renderView();
    let message = await screen.findByText('@小满 帮我查余票');
    if (timeline === 'thread') {
      fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
      message = await within(screen.getByRole('complementary')).findByText('Reply to u1');
    }
    const text = message.textContent!;
    const { event, formats } = copyRenderedSelection(message);
    expect(event.defaultPrevented).toBe(true);
    expect(formats.get('text/plain')).toBe(text);
    expect(formats.get('text/html')).toContain(text);
    expect(formats.get('text/html')).not.toMatch(/class=|background|color:/);
  });

  function localResult(request: BotGroupOutboxCommandRequest, entries: BotGroupOutboxStoredEntry[] = []): BotGroupOutboxCommandResult {
    return { ok: true, owner: request.owner, instanceId: 'main-test', revision: 1, entries };
  }

  it('keeps text and files after durable enqueue rejection, and retries the same immutable operation', async () => {
    const attempts: Extract<BotGroupOutboxCommandRequest, { action: 'enqueue' }>[] = [];
    window.electronAPI.maker.botGroupOutbox = async () => [];
    window.electronAPI.maker.botGroupOutboxCommand = async request => {
      if (request.action !== 'enqueue') return localResult(request);
      attempts.push(request);
      throw new Error('OUTBOX_SOURCE_CONSUMED');
    };
    renderView();
    const input = await screen.findByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '不能丢掉的正文' } });
    pickFiles([diskFile('kept.png', 'image/png')]);
    await screen.findByAltText('kept.png');
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.composer.sendFailed'));
    expect(input.value).toBe('不能丢掉的正文');
    expect(screen.getAllByAltText('kept.png')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(attempts).toHaveLength(2));
    expect(attempts[1]!.enqueueOperationId).toBe(attempts[0]!.enqueueOperationId);
    expect(attempts[1]!.entry.input.clientId).toBe(attempts[0]!.entry.input.clientId);
    expect(attempts[1]!.entry.files).toEqual(attempts[0]!.entry.files);
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
  });

  it.each(['unchanged', 'changed', 'attachment', 'lost-reply', 'late-reply'])('keeps the failed edit source across composer remount (%s)', async mode => {
    const enqueues: Extract<BotGroupOutboxCommandRequest, { action: 'enqueue' }>[] = [];
    let stored: BotGroupOutboxStoredEntry[] = [];
    let revision = 0;
    let releaseReply!: () => void;
    window.electronAPI.maker.botGroupOutbox = async () => [];
    window.electronAPI.maker.botGroupOutboxCommand = async request => {
      if (request.action === 'enqueue') {
        enqueues.push(request);
        if (mode === 'lost-reply' && enqueues.length === 3) {
          return { ...localResult(request, stored), revision, accepted: true };
        }
        const source = request.editSource;
        if (source) stored = stored.filter(row => row.input.clientId !== source.clientId);
        stored = [...stored, { ...request.entry, entryRevision: ++revision, queueOrdinal: revision,
          status: 'failed', retryable: false }];
        if (mode === 'lost-reply' && enqueues.length === 2) throw new Error('committed reply lost');
        if (mode === 'late-reply' && enqueues.length === 2) await new Promise<void>(resolve => { releaseReply = resolve; });
        return { ...localResult(request, stored), revision, accepted: true };
      }
      if (request.action === 'edit') {
        stored = [{ ...stored[0]!, entryRevision: ++revision,
          editHold: { operationId: request.operationId, revision } }];
      }
      return { ...localResult(request, stored), revision };
    };
    const input = { groupId: 'g1', clientId: 'edited-original', text: 'original failed draft',
      mentions: { all: false, botIds: [] } };
    await enqueueBotGroupSend({ input, signature: botGroupSendSignature(input, '[]'), draft: input.text,
      tracked: [], files: [], attachmentScope: botGroupAttachmentScope('g1'), enqueueOperationId: 'original-edit' });
    const first = renderView();
    await screen.findByRole('textbox');
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.outbox.edit' }));
    await waitFor(() => expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(input.text));
    const text = mode === 'changed' || mode === 'lost-reply' || mode === 'late-reply' ? 'edited draft after navigation' : input.text;
    if (text !== input.text) fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
    if (mode === 'attachment') {
      pickFiles([diskFile('edited-note.txt', 'text/plain')]);
      await waitFor(() => expect(getDraft(botGroupAttachmentScope('g1'))?.attachments).toHaveLength(1));
    }
    first.unmount();
    const second = renderView();
    const restored = await screen.findByRole('textbox') as HTMLTextAreaElement;
    expect(restored.value).toBe(text);
    fireEvent.keyDown(restored, { key: 'Enter' });
    await waitFor(() => expect(enqueues).toHaveLength(2));
    expect(enqueues[1]!.editSource).toEqual({ groupId: 'g1', clientId: input.clientId, revision: 2 });
    expect(enqueues[1]!.entry.input.clientId === input.clientId).toBe(mode === 'unchanged');
    expect(stored.filter(row => row.editHold)).toHaveLength(0);
    if (mode === 'late-reply') {
      second.unmount();
      renderView();
      fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'newer draft while saving' } });
      await waitFor(() => expect(getDraft(botGroupAttachmentScope('g1'))?.text).toEqual(botGroupDraftDoc('newer draft while saving')));
      releaseReply();
      await waitFor(() => expect(getDraft(botGroupAttachmentScope('g1'))?.botGroupEdit).toBeUndefined());
      expect(getDraft(botGroupAttachmentScope('g1'))?.text).toEqual(botGroupDraftDoc('newer draft while saving'));
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
      await waitFor(() => expect(enqueues).toHaveLength(3));
      expect(enqueues[2]!.editSource).toBeUndefined();
    }
    if (mode === 'lost-reply') {
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
      second.unmount();
      renderView();
      const retry = await screen.findByRole('textbox') as HTMLTextAreaElement;
      expect(retry.value).toBe(text);
      fireEvent.keyDown(retry, { key: 'Enter' });
      await waitFor(() => expect(enqueues).toHaveLength(3));
      expect(enqueues[2]!.entry.input.clientId).toBe(enqueues[1]!.entry.input.clientId);
      expect(enqueues[2]!.enqueueOperationId).toBe(enqueues[1]!.enqueueOperationId);
      expect(enqueues[2]!.editSource).toEqual(enqueues[1]!.editSource);
    }
  });

  it('does not overwrite newer input after an edit hold commits asynchronously', async () => {
    let commit!: () => void;
    let saving!: () => void;
    const begun = new Promise<void>(resolve => { saving = resolve; });
    const gate = new Promise<void>(resolve => { commit = resolve; });
    let stored: BotGroupOutboxStoredEntry[] = [];
    window.electronAPI.maker.botGroupOutbox = async () => [];
    window.electronAPI.maker.botGroupOutboxCommand = async request => {
      if (request.action === 'enqueue') {
        stored = [{ ...request.entry, entryRevision: 1, queueOrdinal: 1, status: 'failed', retryable: false }];
        return { ...localResult(request, stored), accepted: true };
      }
      if (request.action === 'edit') {
        saving(); await gate;
        stored = [{ ...stored[0]!, entryRevision: 2, editHold: { operationId: request.operationId, revision: 2 } }];
        return { ...localResult(request, stored), revision: 2 };
      }
      return localResult(request, stored);
    };
    const input = { groupId: 'g1', clientId: 'original', text: '等待恢复的原文', mentions: { all: false, allBots: false, botIds: [] } };
    await enqueueBotGroupSend({ input, signature: botGroupSendSignature(input, '[]'), draft: input.text,
      tracked: [], files: [], attachmentScope: 'bot-group:g1', enqueueOperationId: 'initial' });
    renderView();
    const textbox = await screen.findByRole('textbox') as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.outbox.edit' }));
    await begun;
    fireEvent.change(textbox, { target: { value: '等待期间写的新内容' } });
    await act(async () => { commit(); await gate; });
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.outbox.editBlocked'));
    expect(textbox.value).toBe('等待期间写的新内容');
    expect(getBotGroupOutbox('g1')[0]).toMatchObject({ draft: '等待恢复的原文', editHold: { revision: 2 } });
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
  });

  it('marks only the current group mentions as read and keeps a new mention unread', async () => {
    const unread = [
      { messageId: 'main', sequence: '1', authorName: 'Nana', text: 'Main mention' },
      { messageId: 'reply', sequence: '2', threadRootId: 'root', authorName: 'Peer', text: 'Topic mention' },
    ];
    const next = { messageId: 'next', sequence: '3', authorName: 'Nana', text: 'New mention' };
    const mentions = vi.fn(async ({ readIds }: { readIds?: string[] }) => {
      if (!readIds) return { ok: true, mentions: unread, hasMore: false };
      return { ok: true, mentions: readIds.includes(next.messageId) ? [] : [next], hasMore: false };
    });
    Object.assign(window.electronAPI.maker.chatServer, { mentions, mask: vi.fn() });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, supportsPersonalMentionHistory: true }) });
    onTestFinished(resetDesktopMentionReadStoreForTests);
    render(<GroupMaskProvider groupId="g1">{groupView()}</GroupMaskProvider>);
    await screen.findByTestId('bot-group-mentions-unread-dot');
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    const list = within(screen.getByTestId('group-mention-list'));
    expect(list.getByText('Main mention')).toBeTruthy();
    expect(list.getByText('Topic mention')).toBeTruthy();
    const writes = () => mentions.mock.calls.filter(([input]) => input.readIds);
    expect(writes()).toHaveLength(0);
    const markAll = { name: 'bots.groupChat.mask.catchup.markAll' };
    fireEvent.click(list.getByRole('button', markAll));
    await list.findByText('New mention');
    expect(writes()).toEqual([[expect.objectContaining({ groupId: 'g1', readIds: ['main', 'reply'] })]]);
    expect(list.queryByText('Main mention')).toBeNull();
    expect(list.queryByText('Topic mention')).toBeNull();
    expect(screen.getByTestId('bot-group-mentions-unread-dot')).toBeTruthy();
    fireEvent.click(list.getByRole('button', markAll));
    await list.findByText('bots.groupChat.mask.catchup.empty');
    expect(list.queryByRole('button', markAll)).toBeNull();
    expect(screen.queryByTestId('bot-group-mentions-unread-dot')).toBeNull();
  });

  it.each([false, true])('locates a selected personal mention beyond the ordinary quote page limit (deleted=%s)', async deleted => {
    const original = msg({ id: 'old-mention', sequence: 1, deleted, authorKind: 'user', authorBotId: 'nana', authorName: 'Nana', content: '@Me old original' });
    const latest = msg({ id: 'latest', sequence: 70, content: 'Newest message' });
    const base = detail({ serverBacked: true, hasMoreBefore: true, messages: [latest], pageOldestSequence: 70 });
    mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => {
      if (!options?.beforeSequence) return { ok: true, group: base };
      const sequence = options.beforeSequence > 10 ? options.beforeSequence - 10 : 1;
      return { ok: true, group: { ...base, pageOldestSequence: sequence, hasMoreBefore: sequence > 1,
        messages: [sequence === 1 ? original : msg({ id: 'page-' + sequence, sequence, content: 'History ' + sequence })] } };
    });
    const mask = { groupId: 'g1', status: 'off', self: { id: 'self', name: 'Me' }, companions: [], attributions: {},
      settings: { companionId: null, enabled: false, trigger: 'manual', start: '09:00', end: '18:00', timeZone: 'UTC', resumeMinutes: 30, collectTodos: false, digest: 'manual' },
      unreadMentions: [{ messageId: original.id, sequence: '1', authorName: 'Nana', text: original.content }],
      markMentionsRead: vi.fn(), saving: false } as unknown as GroupMaskPresentation;
    render(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}><GroupMaskContext.Provider value={mask}>
      <HeaderSlot /><BotGroupChatView />
    </GroupMaskContext.Provider></FeatureSidebarSlotProvider></Tooltip.Provider>);
    await screen.findByTestId('bot-group-timeline');
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    fireEvent.click(document.querySelector('[data-mention-message="old-mention"]')!);
    if (deleted) await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith('bots.groupChat.quote.deleted'));
    else await waitFor(() => expect(document.querySelector('[data-bot-group-message-id="old-mention"]')).not.toBeNull());
    expect(mocks.getBotGroup.mock.calls.filter(([, options]) => options?.beforeSequence).map(([, options]) => options!.beforeSequence))
      .toEqual([70, 60, 50, 40, 30, 20, 10]);
    expect(mocks.toastInfo).not.toHaveBeenCalledWith('bots.groupChat.quote.unavailable');
    expect(mask.markMentionsRead).not.toHaveBeenCalled();
  });

  it.each(['none', 'draft', 'preview'] as const)('locates a deferred main mention while preserving draft focus and pausing behind preview (%s)', async pause => {
    const original = msg({ id: 'deferred-mention', sequence: 1, authorKind: 'user', authorBotId: 'nana', authorName: 'Nana', content: '@Me deferred original' });
    const base = detail({ serverBacked: true, hasMoreBefore: true, messages: [msg({ id: 'latest', sequence: 70 })], pageOldestSequence: 70 });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => {
      if (!options?.beforeSequence) return { ok: true, group: base };
      await gate;
      return { ok: true, group: { ...base, pageOldestSequence: 1, hasMoreBefore: false, messages: [original] } };
    });
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.botGroupMessageId === original.id ? new DOMRect(0, 30, 200, 40) : new DOMRect();
    });
    onTestFinished(() => { bounds.mockRestore(); });
    function PreviewToggle() {
      const [open, setOpen] = useState(false);
      useLightboxLayerPresence(open);
      return <><button type="button" onClick={() => setOpen(value => !value)}>Toggle preview layer</button>
        {open && <div data-lightbox-layer="" />}</>;
    }
    const mask = { groupId: 'g1', status: 'off', self: { id: 'self', name: 'Me' }, companions: [], attributions: {},
      settings: { companionId: null, enabled: false, trigger: 'manual', start: '09:00', end: '18:00', timeZone: 'UTC', resumeMinutes: 30, collectTodos: false, digest: 'manual' },
      unreadMentions: [{ messageId: original.id, sequence: '1', authorName: 'Nana', text: original.content }],
      markMentionsRead: vi.fn(), saving: false } as unknown as GroupMaskPresentation;
    render(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}><GroupMaskContext.Provider value={mask}>
      <HeaderSlot /><BotGroupChatView /><PreviewToggle />
    </GroupMaskContext.Provider></FeatureSidebarSlotProvider></Tooltip.Provider>);
    const timeline = await screen.findByTestId('bot-group-timeline');
    Object.defineProperty(timeline, 'clientHeight', { configurable: true, value: 500 });
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    fireEvent.click(document.querySelector('[data-mention-message="deferred-mention"]')!);
    await waitFor(() => expect(mocks.getBotGroup.mock.calls.some(([, options]) => options?.beforeSequence)).toBe(true));
    const draft = screen.getByRole('textbox') as HTMLTextAreaElement;
    if (pause === 'draft') {
      act(() => draft.focus());
      fireEvent.change(draft, { target: { value: 'Continue typing' } });
    } else if (pause === 'preview') {
      fireEvent.click(screen.getByText('Toggle preview layer'));
    }
    await act(async () => { finish(); await gate; });
    await waitFor(() => expect(timeline.querySelector('[data-bot-group-message-id="deferred-mention"] [data-group-locate-highlight]:not([hidden])')).not.toBeNull());
    if (pause === 'draft') {
      expect(document.activeElement).toBe(draft);
      expect(draft.value).toBe('Continue typing');
    }
    expect(mask.markMentionsRead).not.toHaveBeenCalled();
  });

  it.each(['loaded', 'unloaded', 'to topic', 'from topic', 'missing'] as const)('locates only the latest explicitly selected mention when a page is pending (%s)', async kind => {
    const root = msg({ id: 'topic-root', sequence: 69, content: 'Topic root' });
    const first = msg({ id: 'first-mention', sequence: 1, authorKind: 'user', threadRootId: kind === 'from topic' ? root.id : undefined, content: '@Me first' });
    const secondLoaded = kind === 'loaded' || kind === 'from topic';
    const second = msg({ id: 'second-mention', sequence: secondLoaded ? 68 : 2, authorKind: 'user',
      threadRootId: kind === 'to topic' ? root.id : undefined, content: '@Me second' });
    const base = detail({ serverBacked: true, hasMoreBefore: true, pageOldestSequence: 68, readSequence: '70',
      messages: [...(secondLoaded ? [second] : []), ...(first.threadRootId || second.threadRootId ? [root] : []), msg({ id: 'latest', sequence: 70 })] });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    let paging = 0;
    mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => {
      if (!options?.beforeSequence) return { ok: true, group: base };
      if (paging++ === 0) await gate;
      return { ok: true, group: { ...base, pageOldestSequence: 1, hasMoreBefore: false,
        messages: [first, ...(kind === 'unloaded' ? [second] : [])] } };
    });
    mocks.thread.mockImplementation(async ({ before }: { before?: number }) => {
      if (first.threadRootId) {
        if (!before) return { ok: true, root, replies: [msg({ id: 'latest-reply', sequence: 65, threadRootId: root.id })], hasMore: true };
        paging++;
        await gate;
        return { ok: true, root, replies: [first], hasMore: false };
      }
      return { ok: true, root, replies: [second], hasMore: false };
    });
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.botGroupMessageId === first.id || this.dataset.botGroupMessageId === second.id
        ? new DOMRect(0, 30, 200, 40) : new DOMRect();
    });
    const viewportHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
    onTestFinished(() => { bounds.mockRestore(); viewportHeight.mockRestore(); });
    const mask = { groupId: 'g1', status: 'off', self: { id: 'self', name: 'Me' }, companions: [], attributions: {},
      settings: { companionId: null, enabled: false, trigger: 'manual', start: '09:00', end: '18:00', timeZone: 'UTC', resumeMinutes: 30, collectTodos: false, digest: 'manual' },
      unreadMentions: [first, second].map(message => ({ messageId: message.id, threadRootId: message.threadRootId,
        sequence: String(message.sequence), authorName: 'Nana', text: message.content })),
      markMentionsRead: vi.fn(), saving: false } as unknown as GroupMaskPresentation;
    render(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}><GroupMaskContext.Provider value={mask}>
      <HeaderSlot /><BotGroupChatView />
    </GroupMaskContext.Provider></FeatureSidebarSlotProvider></Tooltip.Provider>);
    await screen.findByTestId('bot-group-timeline');
    const selectMention = (messageId: string) => {
      fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
      fireEvent.click(document.querySelector(`[data-mention-message="${messageId}"]`)!);
    };
    const highlighted = (messageId: string) =>
      document.querySelector(`[data-bot-group-message-id="${messageId}"] [data-group-locate-highlight]:not([hidden])`);
    selectMention(first.id);
    await waitFor(() => expect(paging).toBe(1));
    selectMention(second.id);
    if (secondLoaded) await waitFor(() => expect(highlighted(second.id)).not.toBeNull());
    await act(async () => { finish(); await gate; });
    if (kind === 'missing') {
      await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledExactlyOnceWith('bots.groupChat.quote.unavailable'));
    } else {
      await waitFor(() => expect(highlighted(second.id)).not.toBeNull());
    }
    expect(highlighted(first.id)).toBeNull();
    expect(mask.markMentionsRead).not.toHaveBeenCalled();
  });

  it.each(['a loaded mention', 'jump to bottom'] as const)('keeps automatic mention reads working after an older mention locate is abandoned by %s', async action => {
    const first = msg({ id: 'older-unread', sequence: 1, isSelf: false, authorName: 'Nana', authorBotId: 'nana', content: '@Me older' });
    const second = msg({ id: 'newer-unread', sequence: 68, isSelf: false, authorName: 'Nana', authorBotId: 'nana', content: '@Me newer' });
    const base = detail({ serverBacked: true, hasMoreBefore: true, pageOldestSequence: 68, readSequence: '70',
      messages: [second, msg({ id: 'latest', sequence: 70 })] });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    let paging = 0;
    mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => {
      if (!options?.beforeSequence) return { ok: true, group: base };
      if (paging++ === 0) await gate;
      return { ok: true, group: { ...base, pageOldestSequence: 1, hasMoreBefore: false, messages: [first] } };
    });
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.botGroupMessageId === second.id ? new DOMRect(0, 30, 200, 40) : new DOMRect();
    });
    const viewportHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const observers = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal('IntersectionObserver', class {
      private element?: Element;
      constructor(private callback: IntersectionObserverCallback) {}
      observe(element: Element) { this.element = element; observers.set(element, this.callback); }
      disconnect() { if (this.element && observers.get(this.element) === this.callback) observers.delete(this.element); }
    });
    onTestFinished(() => { bounds.mockRestore(); viewportHeight.mockRestore(); focused.mockRestore(); visible.mockRestore(); vi.useRealTimers(); });
    const markMentionsRead = vi.fn();
    const mask = { groupId: 'g1', status: 'off', self: { id: 'self', name: 'Me' }, companions: [], attributions: {},
      settings: { companionId: null, enabled: false, trigger: 'manual', start: '09:00', end: '18:00', timeZone: 'UTC', resumeMinutes: 30, collectTodos: false, digest: 'manual' },
      unreadMentions: [first, second].map(message => ({ messageId: message.id, sequence: String(message.sequence), authorName: 'Nana', text: message.content })),
      markMentionsRead, saving: false } as unknown as GroupMaskPresentation;
    const view = render(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}><GroupMaskContext.Provider value={mask}>
      <HeaderSlot /><BotGroupChatView />
    </GroupMaskContext.Provider></FeatureSidebarSlotProvider></Tooltip.Provider>);
    await screen.findByText('@Me newer');
    const findObserver = (messageId: string) => {
      const row = view.container.querySelector<HTMLElement>(`[data-bot-group-message-id="${messageId}"]`)!;
      return [...observers].find(([element]) => row.contains(element) || element.contains(row));
    };
    const selectMention = (messageId: string) => {
      fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
      fireEvent.click(document.querySelector(`[data-mention-message="${messageId}"]`)!);
    };
    selectMention(first.id);
    await waitFor(() => expect(paging).toBe(1));
    if (action === 'a loaded mention') {
      selectMention(second.id);
    } else {
      const timeline = screen.getByTestId('bot-group-timeline');
      Object.defineProperties(timeline, {
        scrollHeight: { configurable: true, value: 2000 },
        clientHeight: { configurable: true, value: 500 },
      });
      timeline.scrollTo = vi.fn();
      timeline.scrollTop = 100;
      fireEvent.scroll(timeline);
      fireEvent.click(screen.getByRole('button', { name: 'chat.jumpToBottom' }));
    }
    await act(async () => { finish(); await gate; });
    await waitFor(() => expect(findObserver(second.id)).toBeDefined());
    const [element, callback] = findObserver(second.id)!;
    vi.useFakeTimers();
    act(() => callback([{
      target: element, time: 0, isIntersecting: true, intersectionRect: { height: 40, width: 100 },
      boundingClientRect: { height: 40 }, rootBounds: { height: 200 },
    } as IntersectionObserverEntry], {} as IntersectionObserver));
    act(() => vi.advanceTimersByTime(800));
    expect(markMentionsRead).toHaveBeenCalledExactlyOnceWith([second.id]);
  });

  it.each(['main', 'thread'] as const)('marks a visible %s personal mention read automatically without requiring timeline clicks even when composer is focused', async pane => {
    const threadId = pane === 'thread' ? 'auto-read-thread' : undefined;
    const groupId = 'g1';
    const nana = { botId: 'nana', actorId: 'nana', name: 'Nana', actorKind: 'human' as const, status: 'active' as const, avatar: '', avatarColor: '' };
    const original = msg({ id: 'visible-personal-mention', sequence: 2, threadRootId: threadId, isSelf: false, authorName: nana.name, authorBotId: nana.botId, content: '@Me visible right away' });
    const threadRoot = msg({ id: threadId, content: 'Topic root' });
    const group = detail({ serverBacked: true, readSequence: '2', members: [nana], messages: threadId ? [threadRoot] : [original] });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    mocks.thread.mockResolvedValue({ ok: true, root: threadRoot, replies: [original], hasMore: false });
    const markMentionsRead = vi.fn();
    const mask = { groupId, status: 'off', self: { id: 'self', name: 'Me' }, companions: [], attributions: {},
      settings: { companionId: null, enabled: false, trigger: 'manual', start: '09:00', end: '18:00', timeZone: 'UTC', resumeMinutes: 30, collectTodos: false, digest: 'manual' },
      unreadMentions: [{ messageId: original.id, threadRootId: threadId, sequence: '2', authorName: 'Nana', text: original.content }],
      markMentionsRead, saving: false } as unknown as GroupMaskPresentation;
    const observers = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal('IntersectionObserver', class {
      private element?: Element;
      constructor(private callback: IntersectionObserverCallback) {}
      observe(element: Element) { this.element = element; observers.set(element, this.callback); }
      disconnect() { if (this.element && observers.get(this.element) === this.callback) observers.delete(this.element); }
    });
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    onTestFinished(() => { focused.mockRestore(); visible.mockRestore(); vi.useRealTimers(); });
    const view = render(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}>
      <GroupMaskContext.Provider value={mask}>
        {threadId ? <ChatThreadPanel group={group} rootId={threadId} onClose={vi.fn()} /> : <><HeaderSlot /><BotGroupChatView /></>}
      </GroupMaskContext.Provider>
    </FeatureSidebarSlotProvider></Tooltip.Provider>);
    await screen.findByText('@Me visible right away');
    const row = view.container.querySelector<HTMLElement>('[data-bot-group-message-id="visible-personal-mention"]')!;
    const draft = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => draft.focus());
    fireEvent.change(draft, { target: { value: 'Replying in composer' } });
    expect(document.activeElement).toBe(draft);
    const entry = [...observers].find(([element]) => row.contains(element) || element.contains(row));
    expect(entry).toBeDefined();
    vi.useFakeTimers();
    const [element, callback] = entry!;
    act(() => callback([{
      target: element, time: 0, isIntersecting: true, intersectionRect: { height: 40, width: 100 },
      boundingClientRect: { height: 60 }, rootBounds: { height: 200 },
    } as IntersectionObserverEntry], {} as IntersectionObserver));
    act(() => vi.advanceTimersByTime(799));
    expect(markMentionsRead).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(markMentionsRead).toHaveBeenCalledExactlyOnceWith([original.id]);
    expect(draft.value).toBe('Replying in composer');
    expect(document.activeElement).toBe(draft);
  });

  it('pauses visible mention reads in both main chat and an open thread while the mention popover is open and resumes when closed', async () => {
    const groupId = 'g1';
    const root = msg({ id: 'dual-root', sequence: 1, content: 'Topic root', replyCount: 1 });
    const mainMention = msg({ id: 'dual-main-mention', sequence: 2, isSelf: false, authorName: 'Nana', authorBotId: 'nana', content: '@Me in main' });
    const threadMention = msg({ id: 'dual-thread-mention', sequence: 3, threadRootId: root.id, isSelf: false, authorName: 'Nana', authorBotId: 'nana', content: '@Me in topic' });
    const group = detail({ serverBacked: true, readSequence: '3', messages: [root, mainMention] });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [threadMention], hasMore: false });
    const markMentionsRead = vi.fn();
    const mask = { groupId, status: 'off', self: { id: 'self', name: 'Me' }, companions: [], attributions: {},
      settings: { companionId: null, enabled: false, trigger: 'manual', start: '09:00', end: '18:00', timeZone: 'UTC', resumeMinutes: 30, collectTodos: false, digest: 'manual' },
      unreadMentions: [
        { messageId: mainMention.id, sequence: '2', authorName: 'Nana', text: mainMention.content },
        { messageId: threadMention.id, threadRootId: root.id, sequence: '3', authorName: 'Nana', text: threadMention.content },
      ],
      markMentionsRead, saving: false } as unknown as GroupMaskPresentation;
    const observers = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal('IntersectionObserver', class {
      private element?: Element;
      constructor(private callback: IntersectionObserverCallback) {}
      observe(element: Element) { this.element = element; observers.set(element, this.callback); }
      disconnect() { if (this.element && observers.get(this.element) === this.callback) observers.delete(this.element); }
    });
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    onTestFinished(() => { focused.mockRestore(); visible.mockRestore(); vi.useRealTimers(); });
    const view = render(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}>
      <GroupMaskContext.Provider value={mask}>
        <HeaderSlot />
        <BotGroupChatView />
        <ChatThreadPanel group={group} rootId={root.id} onClose={vi.fn()} />
      </GroupMaskContext.Provider>
    </FeatureSidebarSlotProvider></Tooltip.Provider>);
    await screen.findByText('@Me in main');
    await screen.findByText('@Me in topic');
    const findObserver = (messageId: string) => {
      const row = view.container.querySelector<HTMLElement>(`[data-bot-group-message-id="${messageId}"]`)!;
      return [...observers].find(([element]) => row.contains(element) || element.contains(row));
    };
    expect(findObserver(mainMention.id)).toBeDefined();
    expect(findObserver(threadMention.id)).toBeDefined();
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    expect(findObserver(mainMention.id)).toBeUndefined();
    expect(findObserver(threadMention.id)).toBeUndefined();
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    const mainEntry = findObserver(mainMention.id)!;
    const threadEntry = findObserver(threadMention.id)!;
    expect(mainEntry).toBeDefined();
    expect(threadEntry).toBeDefined();
    vi.useFakeTimers();
    for (const [element, callback] of [mainEntry, threadEntry]) {
      act(() => callback([{
        target: element, time: 0, isIntersecting: true, intersectionRect: { height: 40, width: 100 },
        boundingClientRect: { height: 60 }, rootBounds: { height: 200 },
      } as IntersectionObserverEntry], {} as IntersectionObserver));
    }
    act(() => vi.advanceTimersByTime(800));
    expect(markMentionsRead.mock.calls.flat().flat().sort()).toEqual([mainMention.id, threadMention.id].sort());
  });

  it('offers jump to bottom while scrolling down through read history', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail() });
    const mask = {
      groupId: 'g1',
      status: 'off',
      self: { id: 'self', name: 'Me' },
      settings: { companionId: null, enabled: false, trigger: 'manual', start: '09:00', end: '18:00', timeZone: 'UTC', resumeMinutes: 30, collectTodos: false, digest: 'manual' },
      companions: [],
      attributions: {},
      unreadMentions: [{ messageId: 'm1', sequence: '1', authorName: 'Peer', text: '@Me check this' }],
      markMentionsRead: vi.fn(async () => {}),
      saving: false,
    } as unknown as GroupMaskPresentation;
    const view = render(
      <Tooltip.Provider>
        <FeatureSidebarSlotProvider isCollapsed={false}>
          <GroupMaskContext.Provider value={mask}>
            <HeaderSlot />
            <BotGroupChatView />
          </GroupMaskContext.Provider>
        </FeatureSidebarSlotProvider>
      </Tooltip.Provider>,
    );
    const scroll = await screen.findByTestId('bot-group-timeline');
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 500 },
    });
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    vi.useFakeTimers();
    try {
      fireEvent.wheel(scroll, { deltaY: 100 });
      scroll.scrollTop = 100; fireEvent.scroll(scroll);
      expect(screen.queryByRole('dialog')).toBeNull();
      const jump = screen.getByRole('button', { name: 'chat.jumpToBottom' });
      expect(jump.parentElement?.className).toContain('opacity-100');
      act(() => vi.advanceTimersByTime(2000));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(jump.parentElement?.className).toContain('opacity-0');
      scroll.scrollTop = 200; fireEvent.scroll(scroll);
      expect(jump.parentElement?.className).toContain('opacity-100');
      scroll.scrollTop = 100; fireEvent.scroll(scroll);
      expect(jump.parentElement?.className).toContain('opacity-0');
      scroll.scrollTop = 200; fireEvent.scroll(scroll);
      const scrollTo = vi.fn(); scroll.scrollTo = scrollTo;
      fireEvent.click(jump);
      expect(scrollTo).toHaveBeenCalledWith({ top: 2000, behavior: 'smooth' });
      scroll.scrollTop = 400; fireEvent.scroll(scroll);
      scroll.scrollTop = 1500; fireEvent.scroll(scroll);
      expect(jump.parentElement?.className).toContain('opacity-0');
    } finally { view.unmount(); vi.useRealTimers(); }
  });

  it.each([false, true])('tracks a growing tail during a jump unless the user takes over (%s)', async (takeOver) => {
    renderView();
    const scroll = await screen.findByTestId('bot-group-timeline');
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 500 },
    });
    scroll.scrollTop = 200; fireEvent.scroll(scroll);
    scroll.scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('button', { name: 'chat.jumpToBottom' }));
    scroll.scrollTop = 400; fireEvent.scroll(scroll);
    if (takeOver) fireEvent.wheel(scroll, { deltaY: -100 });
    Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 3000 });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
      msg({ id: 'arrival', sequence: 3, content: 'Arrived during jump' }),
    ] }) });
    act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await screen.findByText('Arrived during jump');
    expect(scroll.scrollTop).toBe(takeOver ? 400 : 3000);
  });

  it('keeps a skipped message reachable by pagination after multiple deltas overtake a full page', async () => {
    const page = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) =>
      msg({ id: `gap-${from + index}`, sequence: from + index, content: `Gap sample ${from + index}` }));
    const initial = detail({ historyRevision: 'live', messages: page(1, 3), hasMoreBefore: false });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: initial });
    renderView(); await screen.findByText('Gap sample 1');
    let finish!: (value: unknown) => void;
    mocks.getBotGroup.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ ok: true, group: detail({ ...initial, messages: page(5, 7), hasMoreBefore: true }) });
    act(() => { for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages', historyRevision: 'live', messages: page(6, 6) }); });
    await screen.findByText('Gap sample 6');
    act(() => { for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages', historyRevision: 'live', messages: page(7, 7) }); });
    await screen.findByText('Gap sample 7');
    await act(async () => finish({ ok: true, group: initial }));
    await screen.findByText('Gap sample 5');
    mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: detail({ ...initial, messages: page(2, 4), hasMoreBefore: true }) });
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await screen.findByText('Gap sample 4');
    expect(mocks.getBotGroup.mock.lastCall?.[1]).toMatchObject({ beforeSequence: 5 });
    expect(screen.getAllByText('Gap sample 7')).toHaveLength(1);
  });

  it.each([false, true])('renders committed messages during a full refresh and preserves revocation (revoked: %s)', async revoked => {
    const initial = detail({ serverBacked: true, historyRevision: 'live', messages: [msg({ content: 'Already visible' })] });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: initial });
    renderView(); await screen.findByText('Already visible');
    let finish!: (value: unknown) => void;
    mocks.getBotGroup.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    act(() => { for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' }); });
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    const fresh = msg({ id: 'fresh-share', sequence: 200, content: 'Server confirmed delta' });
    mocks.getBotGroup.mockImplementation(() => new Promise(() => {}));
    act(() => { for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages', historyRevision: 'live', messages: [fresh] }); });
    expect(await screen.findByText('Server confirmed delta')).toBeTruthy();
    act(() => { for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages', historyRevision: 'revoked',
      messages: [msg({ id: 'wrong-generation', sequence: 201, content: 'Stale account content' })] }); });
    expect(screen.queryByText('Stale account content')).toBeNull();
    await act(async () => finish(revoked ? { ok: false, errorCode: 'PERMISSION_DENIED' } : { ok: true, group: initial }));
    if (revoked) expect(screen.queryByText('Server confirmed delta')).toBeNull();
    else expect(screen.getAllByText('Server confirmed delta')).toHaveLength(1);
  });

  it.each(['talk', 'work', undefined] as const)('waits for plan details without delaying ordinary deltas (kind=%s)', async kind => {
    const initial = detail({ serverBacked: true, historyRevision: 'live', organizerBotId: 'xiaoman',
      messages: [msg({ id: 'u1', content: 'New discussion request' })] });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: initial });
    renderView(); await screen.findByText('New discussion request');
    let finish!: (value: { ok: true; group: BotGroupDetail }) => void;
    mocks.getBotGroup.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const cardMessage = { ...planCard, authorKind: 'user' as const, authorBotId: null, authorName: 'Human creator' };
    const ordinary = msg({ id: 'ordinary', sequence: 11, authorKind: 'bot', authorBotId: 'xiaoman', content: 'Immediate ordinary reply' });
    await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages', historyRevision: 'live', messages: [cardMessage, ordinary] })); });
    expect(screen.getByText('Immediate ordinary reply')).toBeTruthy();
    expect(screen.queryByText('bots.groupChat.plan.missing')).toBeNull();
    expect(screen.queryByText('bots.groupChat.organizer')).toBeNull();
    const ready = plan({ kind, organizerBotId: 'xiaoman', organizerName: '小满' });
    await act(async () => finish({ ok: true, group: withPlan(ready, [ordinary], { ...initial,
      messages: [...initial.messages, cardMessage, ordinary], plans: [ready], openPlan: openSummary(ready) }) }));
    if (kind === 'talk') {
      expect(screen.getByTestId('bot-group-arrangement').closest('article')).toBeNull();
      expect(screen.queryByText('bots.groupChat.organizer')).toBeNull();
    } else {
      const card = screen.getByTestId('bot-group-plan');
      expect(card.closest('article')?.textContent).toContain('小满');
      expect(within(card.closest('article')!).getByText('bots.groupChat.organizer')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'bots.groupChat.plan.start' })).toBeTruthy();
    }
    expect(screen.queryByText('bots.groupChat.plan.missing')).toBeNull();
    expect(screen.getAllByText('Immediate ordinary reply')).toHaveLength(1);
  });

  it('keeps a confirmed missing plan visible without inventing an organizer', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
      { ...planCard, authorKind: 'user', authorBotId: null, authorName: 'Human creator' },
    ], plans: [] }) });
    renderView();
    const missing = await screen.findByText('bots.groupChat.plan.missing');
    expect(missing.closest('article')).toBeNull();
    expect(screen.queryByText('bots.groupChat.organizer')).toBeNull();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it('does not publish an incomplete plan when a newer delta overtakes a full read', async () => {
    const initial = detail({ serverBacked: true, historyRevision: 'live', messages: [msg({ content: 'Before plan push' })] });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: initial });
    renderView(); await screen.findByText('Before plan push');
    let oldRead!: (value: { ok: true; group: BotGroupDetail }) => void;
    let newRead!: (value: { ok: true; group: BotGroupDetail }) => void;
    mocks.getBotGroup.mockImplementationOnce(() => new Promise(resolve => { oldRead = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { newRead = resolve; }));
    await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })); });
    const ordinary = msg({ id: 'newer-reply', sequence: 11, authorKind: 'bot', content: 'Newer delta stays visible' });
    await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages', historyRevision: 'live', messages: [planCard, ordinary] })); });
    await act(async () => oldRead({ ok: true, group: initial }));
    expect(newRead).toBeTypeOf('function');
    expect(screen.getByText('Newer delta stays visible')).toBeTruthy();
    expect(screen.queryByText('bots.groupChat.plan.missing')).toBeNull();
    expect(screen.queryByText('bots.groupChat.organizer')).toBeNull();
    await act(async () => newRead({ ok: true, group: withPlan(plan({ kind: 'talk' }), [ordinary], { historyRevision: 'live' }) }));
    expect(screen.getByTestId('bot-group-arrangement')).toBeTruthy();
  });

  it('recovers plan details after a failed read without showing a missing-plan bubble', async () => {
    const initial = detail({ serverBacked: true, historyRevision: 'live', messages: [msg({ content: 'Plan read will retry' })] });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: initial });
    renderView(); await screen.findByText('Plan read will retry');
    vi.useFakeTimers();
    try {
      mocks.getBotGroup.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT', message: '' })
        .mockResolvedValue({ ok: true, group: withPlan(plan({ kind: 'talk' }), [], { historyRevision: 'live' }) });
      await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages', historyRevision: 'live', messages: [planCard] })); });
      expect(screen.queryByText('bots.groupChat.plan.missing')).toBeNull();
      expect(screen.queryByText('bots.groupChat.organizer')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByTestId('bot-group-arrangement')).toBeTruthy();
      const reads = mocks.getBotGroup.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(reads);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it.each(['AUTH_REQUIRED', 'ACCOUNT_REAUTH_REQUIRED'] as const)(
    'stops timed retries on %s refresh failure and refreshes automatically on same-owner auth recovery',
    async failureKind => {
      const initial = detail({ serverBacked: true, historyRevision: 'live', messages: [msg({ id: 'm1', sequence: 1, content: 'Before auth drop' })] });
      const refreshed = detail({
        serverBacked: true,
        historyRevision: 'live',
        messages: [
          msg({ id: 'm1', sequence: 1, content: 'Before auth drop' }),
          msg({ id: 'm2', sequence: 2, content: 'Arrived after auth recovery' }),
        ],
      });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: initial });
      renderView();
      await screen.findByText('Before auth drop');
      vi.useFakeTimers();
      try {
        if (failureKind === 'AUTH_REQUIRED') {
          mocks.getBotGroup.mockResolvedValue({ ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' });
        } else {
          mocks.getBotGroup.mockRejectedValue(new Error("Error invoking remote method 'maker:bot-group:get': Error: [ACCOUNT_REAUTH_REQUIRED] reauth"));
        }
        const beforePush = mocks.getBotGroup.mock.calls.length;
        await act(async () => {
          mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'updated' }));
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(beforePush + 1);

        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(beforePush + 1);

        await act(async () => {
          mocks.authListeners.forEach(cb => cb({ isAuthenticated: true, dataOwnerId: 'other-account', ownerGeneration: 1 }));
          mocks.authListeners.forEach(cb => cb({ isAuthenticated: true, dataOwnerId: 'account-a', ownerGeneration: 2 }));
          mocks.authListeners.forEach(cb => cb({ isAuthenticated: false, dataOwnerId: 'account-a', ownerGeneration: 1 }));
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(beforePush + 1);

        mocks.getBotGroup.mockResolvedValue({ ok: true, group: refreshed });
        await act(async () => {
          mocks.authListeners.forEach(cb => cb({ isAuthenticated: true, dataOwnerId: 'account-a', ownerGeneration: 1 }));
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(beforePush + 2);
        expect(screen.getByText('Arrived after auth recovery')).toBeTruthy();

        await act(async () => {
          mocks.authListeners.forEach(cb => cb({ isAuthenticated: true, dataOwnerId: 'account-a', ownerGeneration: 1 }));
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(beforePush + 2);
      } finally {
        cleanup();
        vi.useRealTimers();
      }
      expect(mocks.authListeners).toEqual([]);
    },
  );

  it.each([false, true])('keeps the metadata cooldown across attachment auth rejection (auth in flight: %s)', async authInFlight => {
    vi.useFakeTimers();
    const readEarlier = detail({ messages: [msg({ id: 'older', sequence: 1, content: 'Earlier page', attachments: [{
      id: 'file', name: 'pending.pdf', category: 'file', mimeType: 'application/pdf', size: 0, url: null, path: null, state: 'loading',
    }] })] });
    const latest = detail({ hasMoreBefore: true, messages: [msg({ id: 'newer', sequence: 2, content: 'Newer page' })] });
    let rejectOlder!: (error: Error) => void;
    const pendingOlder = () => new Promise((_resolve, reject) => { rejectOlder = reject; });
    const authenticated = { isAuthenticated: true, dataOwnerId: 'account-a', ownerGeneration: 1 };
    const notifyAuth = () => mocks.authListeners.forEach(listener => listener(authenticated));
    mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: latest })
      .mockResolvedValueOnce({ ok: true, group: readEarlier });
    try {
      await act(async () => { renderView(); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' })); });
      expect(screen.getByText('Earlier page')).toBeTruthy();
      mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: { ...latest, metadataRetryAt: Date.now() + 3_000 } })
        .mockImplementationOnce(pendingOlder);
      await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })); });
      expect(rejectOlder).toBeTypeOf('function');
      const reads = mocks.getBotGroup.mock.calls.length;
      mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: detail({ messages: [msg({ id: 'newer', sequence: 2, content: 'History recovered' })] }) })
        .mockResolvedValue({ ok: true, group: readEarlier });
      await act(async () => {
        if (authInFlight) notifyAuth();
        rejectOlder(new Error('AUTH_REQUIRED'));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_999); });
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(reads);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      if (!authInFlight) {
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(reads);
        await act(async () => notifyAuth());
      }
      expect(screen.getByText('History recovered')).toBeTruthy();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('does not reopen a created invitation or regenerate its link after leaving and returning', async () => {
    mocks.locationState = { createdGroupInvite: 'g1' };
    const tree = () => <Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}>
      <HeaderSlot /><BotGroupChatView />
    </FeatureSidebarSlotProvider></Tooltip.Provider>;
    const view = render(tree());
    await screen.findByRole('button', { name: 'bots.groupChat.server.copyLink' });
    expect(mocks.createInvite).toHaveBeenCalledTimes(1);
    mocks.locationState = { createdGroupInvite: null };
    mocks.groupId = 'g2';
    view.rerender(tree());
    expect(screen.queryByRole('dialog')).toBeNull();
    mocks.groupId = 'g1';
    view.rerender(tree());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.createInvite).toHaveBeenCalledTimes(1);
  });

  it('opens the header invite menu on the first created-group entry until dismissed', async () => {
    const initial = { openGroupInviteMenu: { groupId: 'g1', owner: mocks.ownerGeneration } };
    const pending = Promise.withResolvers<{ ok: true; group: BotGroupDetail }>();
    mocks.locationState = initial;
    mocks.navigationType = 'PUSH';
    mocks.getBotGroup.mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    const view = renderView();
    expect(screen.queryByRole('menu')).toBeNull();

    const group = detail({ serverBacked: true, canInvite: true });
    pending.resolve({ ok: true, group });
    const menu = await screen.findByRole('menu');
    expect(screen.getByTestId('chat-group-invite').getAttribute('data-state')).toBe('open');
    expect(within(menu).getByRole('menuitem', { name: /inviteFriendsItem/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /inviteBotsItem/ })).toBeTruthy();
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/g1', {
      replace: true, state: { openGroupInviteMenu: null },
    });
    expect(mocks.createInvite).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(screen.getByTestId('chat-group-invite').getAttribute('data-state')).toBe('closed');
    mocks.groupId = 'g2';
    mocks.navigationType = 'POP';
    mocks.locationState = null;
    view.rerender(groupView());
    mocks.groupId = 'g1';
    mocks.locationState = initial;
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    view.rerender(groupView());
    const trigger = await screen.findByTestId('chat-group-invite');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.keyDown(trigger, { key: 'Enter' });
    await screen.findByRole('menu');
    await user.pointer({ target: document.documentElement, keys: '[MouseLeft]' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(mocks.createInvite).not.toHaveBeenCalled();

    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /inviteFriendsItem/ }));
    await screen.findByRole('button', { name: 'bots.groupChat.server.copyLink' });
    expect(mocks.createInvite).toHaveBeenCalledTimes(1);
  });

  it('locks buddy invites and shows the join policy summary from the header invite menu', async () => {
    const base = detail();
    const group = detail({
      serverBacked: true,
      canInvite: true,
      canInviteBots: false,
      supportsJoinControl: true,
      joinScope: 'org_only',
      joinVerification: 'approval_required',
      members: [
        { ...base.members[0]!, actorId: 'self', actorKind: 'human', role: 'member', isSelf: true, isOwned: false, external: true },
        base.members[1]!,
      ],
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    renderView();
    fireEvent.keyDown(await screen.findByTestId('chat-group-invite'), { key: 'Enter' });
    const botsItem = await screen.findByRole('menuitem', { name: /inviteBotsItem/ });
    expect(botsItem.getAttribute('aria-disabled')).toBe('true');
    expect(within(botsItem).getByText('bots.groupChat.server.settings.inviteBotsLockedExternal')).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: /inviteFriendsItem/ }));
    await screen.findByRole('dialog');
    expect(screen.getByText('bots.groupChat.server.policyOrgOnlySummary · bots.groupChat.server.policyApprovalSummary')).toBeTruthy();
  });

  it('clears the selected route when an authoritative personal hide unmounts settings', async () => {
    renderView();
    await screen.findByRole('textbox');
    act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'list', listState: { hidden: true, revision: 1 } })));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('keeps archived history readable and restores the composer only after the group is unarchived', async () => {
    const archived = detail({ serverBacked: true, archived: true,
      messages: [msg({ content: 'Preserved group history' })],
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: archived });
    renderView();
    await screen.findByText('Preserved group history');
    expect(screen.getByText('bots.groupChat.server.settings.archived')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...archived, archived: false } });
    act(() => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'updated' })); });
    await screen.findByRole('textbox');
    expect(screen.getByText('Preserved group history')).toBeTruthy();
    expect(screen.queryByText('bots.groupChat.server.settings.archived')).toBeNull();
  });

  it('replaces the composer with read-only history when dissolved without being archived', async () => {
    const live = detail({ serverBacked: true, archived: false,
      messages: [msg({ content: 'Preserved dissolved history' })],
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: live });
    renderView();
    await screen.findByRole('textbox');
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...live, dissolvedAt: '2026-10-15T00:00:00.000Z' } });
    act(() => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'updated' })); });
    await screen.findByText('bots.groupChat.lifecycle.dissolved');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByText('Preserved dissolved history')).toBeTruthy();
  });

  function mockThreadMotion(duration: string) {
    const style = document.createElement('style');
    style.textContent = `aside { --motion-base: ${duration}; --motion-ease-move: linear; }`;
    document.head.append(style);
    const original = HTMLElement.prototype.animate;
    const animations: Array<{ finished: Promise<void>; finish: () => void; cancel: ReturnType<typeof vi.fn> }> = [];
    const animate = vi.fn(() => {
      let finish!: () => void;
      const finished = new Promise<void>(resolve => { finish = resolve; });
      const animation = { finished, finish, cancel: vi.fn() };
      animations.push(animation);
      return animation;
    });
    Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
    return { animate, animations, restore: () => {
      style.remove();
      if (original) Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: original });
      else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
    } };
  }

  it.each(['200ms', '0ms'])('opens and closes with motion token %s, restoring focus and ignoring duplicate close', async duration => {
    const motion = mockThreadMotion(duration);
    try {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
      const user = userEvent.setup();
      renderView();
      const trigger = (await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!;
      await user.click(trigger);
      const panel = screen.getByRole('complementary');
      if (duration === '200ms') {
        expect(motion.animate).toHaveBeenCalledWith([{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }], { duration: 200, easing: 'linear', fill: 'forwards' });
        await act(async () => motion.animations[0]!.finish());
      }
      await user.click(within(panel).getByRole('button', { name: 'bots.close' }));
      expect(document.activeElement).toBe(trigger);
      if (duration === '200ms') {
        expect(panel.inert).toBe(true);
        expect(screen.getByRole('complementary')).toBe(panel);
        expect(motion.animate).toHaveBeenCalledTimes(2);
        expect(motion.animate).toHaveBeenLastCalledWith([{ transform: 'none' }, { transform: 'translateX(100%)' }], expect.anything());
        fireEvent.keyDown(trigger, { key: 'Escape' });
        expect(motion.animate).toHaveBeenCalledTimes(2);
        await act(async () => motion.animations[1]!.finish());
      } else expect(motion.animate).not.toHaveBeenCalled();
      expect(screen.queryByRole('complementary')).toBeNull();
    } finally { cleanup(); motion.restore(); }
  });

  it('closes from the visible position when opening is interrupted, without changing layout width', async () => {
    const motion = mockThreadMotion('200ms');
    try {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
      const user = userEvent.setup();
      renderView();
      await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
      const panel = screen.getByRole('complementary');
      panel.style.transform = 'matrix(1, 0, 0, 1, 120, 0)';
      await user.click(within(panel).getByRole('button', { name: 'bots.close' }));
      expect(motion.animations[0]!.cancel).toHaveBeenCalled();
      expect(motion.animate).toHaveBeenLastCalledWith([
        { transform: 'matrix(1, 0, 0, 1, 120, 0)' }, { transform: 'translateX(100%)' },
      ], expect.anything());
      await act(async () => motion.animations[1]!.finish());
      expect(screen.queryByRole('complementary')).toBeNull();
    } finally { cleanup(); motion.restore(); }
  });

  it('shows a task card live only for a member of this group; an author who left is a snapshot', async () => {
    const task = { state: 'running', title: '整理行程', summary: null, meta: { role: 'delegation-request', objective: '整理行程', parentSessionId: 'p1', childSessionId: 'c1' } } as never;
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
      msg({ id: 'b1', sequence: 2, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: '开了一条任务', task }),
      msg({ id: 'b2', sequence: 3, authorKind: 'bot', authorBotId: 'gone', authorName: '离开的伙伴', content: '我也开了', task }),
    ] }) });
    renderView();
    const cards = await screen.findAllByTestId('bot-group-task');
    expect(cards.map((card) => card.getAttribute('data-owned'))).toEqual(['true', 'false']);
  });

  it('cancels an interrupted close and does not animate or later close the newly selected thread', async () => {
    const motion = mockThreadMotion('200ms');
    try {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
      const user = userEvent.setup();
      renderView();
      const triggers = await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' });
      await user.click(triggers[0]!);
      await act(async () => motion.animations[0]!.finish());
      await user.click(screen.getByRole('button', { name: 'bots.close' }));
      const closing = motion.animations[1]!;
      await user.click(triggers[1]!);
      await screen.findByText('Reply to b1');
      expect(closing.cancel).toHaveBeenCalled();
      expect(motion.animate).toHaveBeenCalledTimes(2);
      await act(async () => closing.finish());
      expect(screen.getByRole('complementary').textContent).toContain('Reply to b1');
      expect(screen.getByRole('complementary').inert).not.toBe(true);
    } finally { cleanup(); motion.restore(); }
  });

  it.each(['native', 'folded'])('cancels closing when Enter reopens the same thread and restores its %s input', async (inputKind) => {
    const motion = mockThreadMotion('200ms');
    try {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
      const folded = inputKind === 'folded';
      if (folded) saveDraft(botGroupThreadDraftKey('g1', 'u1'), {
        attachments: [], text: botGroupDraftDoc('line\n'.repeat(23) + 'Still editing'),
      });
      const user = userEvent.setup();
      renderView();
      const trigger = (await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!;
      await user.click(trigger);
      await act(async () => motion.animations[0]!.finish());
      const panel = screen.getByRole('complementary');
      const input = await within(panel).findByRole('textbox');
      await waitFor(() => expect(document.activeElement).toBe(input));
      if (!folded) await user.type(input, 'Still editing');
      await user.keyboard('{Escape}');
      const closing = motion.animations[1]!;
      expect(panel.inert).toBe(true);
      expect(document.activeElement).toBe(trigger);
      await user.keyboard('{Enter}');
      expect(closing.cancel).toHaveBeenCalled();
      expect(panel.inert).toBe(false);
      expect(document.activeElement).toBe(input);
      expect(motion.animate).toHaveBeenCalledTimes(2);
      await act(async () => closing.finish());
      expect(screen.getByRole('complementary')).toBe(panel);
      if (folded) {
        const chip = input.querySelector('[data-pasted-text-chip]');
        expect(chip?.getAttribute('data-pasted-text')).toBe('line\n'.repeat(23) + 'Still editing');
      } else {
        await user.keyboard(' now');
        expect((input as HTMLTextAreaElement).value).toBe('Still editing now');
      }
      await user.click(within(panel).getByRole('button', { name: 'bots.close' }));
      await act(async () => motion.animations[2]!.finish());
      expect(screen.queryByRole('complementary')).toBeNull();
    } finally { cleanup(); motion.restore(); }
  });

  describe('thread width resizing', () => {
    let available = 1200;
    const observed = new Map<Element, ResizeObserverCallback>();
    let restoreGeometry: () => void;

    beforeEach(() => {
      available = 1200;
      observed.clear();
      vi.stubGlobal('ResizeObserver', class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(element: Element) { observed.set(element, this.callback); }
        unobserve(element: Element) { observed.delete(element); }
        disconnect() {}
      });
      vi.stubGlobal('PointerEvent', class extends MouseEvent {
        pointerId: number;
        isPrimary: boolean;
        constructor(type: string, init: PointerEventInit = {}) {
          super(type, init);
          this.pointerId = init.pointerId ?? 1;
          this.isPrimary = init.isPrimary ?? true;
        }
      });
      const original = HTMLElement.prototype.getBoundingClientRect;
      const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.tagName === 'ASIDE') return new DOMRect(0, 0, Number.parseFloat(this.style.width) || 448, 800);
        if (this.querySelector(':scope > main')) return new DOMRect(0, 0, available, 800);
        return original.call(this);
      });
      restoreGeometry = () => geometry.mockRestore();
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    });
    afterEach(() => { restoreGeometry(); });

    async function openResizableThread() {
      renderView();
      const triggers = await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' });
      fireEvent.click(triggers[0]!);
      await screen.findByText('Reply to u1');
      const panel = screen.getByRole('complementary');
      const handle = within(panel).getByRole('separator', { name: 'diffPanel.shell.resizeHandleAria' });
      Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
      return { panel, handle, triggers };
    }

    it('only changes the width, keeping both inputs, message rows and scrolling in place', async () => {
      const { panel, handle } = await openResizableThread();
      const main = screen.getByRole('main');
      const groupInput = within(main).getByRole('textbox');
      const replyInput = within(panel).getByRole('textbox');
      const message = screen.getByText('周六 8:10 有票').closest('article');
      const timeline = screen.getByTestId('bot-group-timeline');
      timeline.scrollTop = 25;
      fireEvent.change(groupInput, { target: { value: 'Group draft' } });
      fireEvent.change(replyInput, { target: { value: 'Reply draft' } });
      expect(panel.style.width).toBe('');
      expect(panel.style.maxWidth).toBe('');
      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 752 });
      fireEvent.pointerMove(handle, { pointerId: 2, clientX: 100 });
      expect(panel.style.width).toBe('');
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 552 });
      expect(panel.style.width).toBe('648px');
      expect(panel.style.maxWidth).toBe('none');
      expect(handle.getAttribute('aria-valuenow')).toBe('648');
      fireEvent.pointerUp(handle, { pointerId: 1 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 100 });
      expect(panel.style.width).toBe('648px');
      expect(within(main).getByRole('textbox')).toBe(groupInput);
      expect(within(panel).getByRole('textbox')).toBe(replyInput);
      expect((groupInput as HTMLTextAreaElement).value).toBe('Group draft');
      expect((replyInput as HTMLTextAreaElement).value).toBe('Reply draft');
      expect(screen.getByText('周六 8:10 有票').closest('article')).toBe(message);
      expect(screen.getByTestId('bot-group-timeline')).toBe(timeline);
      expect(timeline.scrollTop).toBe(25);
      expect(panel.className).not.toMatch(/transition/);
    });

    it('bounds both columns, adapts to container resizing, and ends cancelled pointer gestures', async () => {
      const { panel, handle } = await openResizableThread();
      fireEvent.pointerDown(handle, { button: 2, clientX: 752 });
      fireEvent.pointerMove(handle, { clientX: 100 });
      expect(panel.style.width).toBe('');
      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 752 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: -1000 });
      expect(panel.style.width).toBe('800px');
      fireEvent.pointerCancel(handle, { pointerId: 1 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 2000 });
      expect(panel.style.width).toBe('800px');
      const layout = panel.parentElement!;
      available = 600;
      act(() => observed.get(layout)!([], {} as ResizeObserver));
      expect(panel.style.width).toBe('300px');
      available = 1200;
      act(() => observed.get(layout)!([], {} as ResizeObserver));
      expect(panel.style.width).toBe('800px');
      fireEvent.pointerDown(handle, { button: 0, pointerId: 3, clientX: 400 });
      fireEvent.pointerMove(handle, { pointerId: 3, clientX: 2000 });
      expect(panel.style.width).toBe('280px');
      fireEvent.lostPointerCapture(handle, { pointerId: 3 });
      fireEvent.pointerMove(handle, { pointerId: 3, clientX: 0 });
      expect(panel.style.width).toBe('280px');
    });

    it('keeps the chosen width when switching topics and reopening, with the existing open/close motion', async () => {
      const motion = mockThreadMotion('200ms');
      try {
        const { panel, handle, triggers } = await openResizableThread();
        fireEvent.keyDown(handle, { key: 'ArrowLeft' });
        expect(motion.animations[0]!.cancel).toHaveBeenCalled();
        expect(panel.style.width).toBe('464px');
        fireEvent.keyDown(handle, { key: 'ArrowRight' });
        expect(panel.style.width).toBe('448px');
        fireEvent.keyDown(handle, { key: 'ArrowLeft' });
        fireEvent.click(triggers[1]!);
        await screen.findByText('Reply to b1');
        const switched = screen.getByRole('complementary');
        expect(switched.style.width).toBe('464px');
        fireEvent.click(within(switched).getByRole('button', { name: 'bots.close' }));
        await act(async () => motion.animations[1]!.finish());
        expect(screen.queryByRole('complementary')).toBeNull();
        fireEvent.click(triggers[0]!);
        const reopened = screen.getByRole('complementary');
        expect(reopened.style.width).toBe('464px');
        expect(motion.animate).toHaveBeenLastCalledWith([{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }], expect.anything());
      } finally { cleanup(); motion.restore(); }
    });
  });

  it('expands a sibling thread panel, keeps the group usable, switches threads and restores the layout on close', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const user = userEvent.setup();
    renderView();
    const main = (await screen.findByText('周六 8:10 有票')).closest('main')!;
    const composer = within(main).getByRole('textbox');
    const triggers = within(main).getAllByRole('button', { name: 'bots.groupChat.server.startTopic' });
    await user.click(triggers[0]!);
    const panel = screen.getByRole('complementary', { name: 'bots.groupChat.server.topic' });
    expect(panel.parentElement).toBe(main.parentElement);
    expect(main.parentElement?.className).toContain('flex');
    expect(main.className).toContain('flex-1');
    expect(panel.className).not.toMatch(/fixed|absolute/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(main.closest('[aria-hidden="true"]')).toBeNull();
    await screen.findByText('Reply to u1');
    await user.click(composer);
    await user.type(composer, 'Group remains editable');
    expect((composer as HTMLTextAreaElement).value).toBe('Group remains editable');
    await user.click(triggers[1]!);
    await screen.findByText('Reply to b1');
    expect(screen.queryByText('Reply to u1')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'bots.close' }));
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(document.activeElement).toBe(triggers[1]);
    expect(within(main).getByRole('textbox')).toBe(composer);
    await user.click(triggers[0]!);
    expect(await screen.findByText('Reply to u1')).toBeTruthy();
  });

  it('focuses the reply input without trapping Tab; closes by keyboard and ignores IME Escape', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const user = userEvent.setup();
    renderView();
    const trigger = (await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!;
    await user.click(trigger);
    const panel = screen.getByRole('complementary');
    const input = within(panel).getByRole('textbox');
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true, keyCode: 229 });
    expect(screen.getByRole('complementary')).toBe(panel);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    for (const key of ['{Enter}', ' ']) {
      await user.click(trigger);
      const close = screen.getByRole('button', { name: 'bots.close' });
      close.focus();
      await user.tab({ shift: true });
      expect(screen.getByRole('main').contains(document.activeElement)).toBe(true);
      close.focus();
      await user.keyboard(key);
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    }
  });

  it('closes the thread with Escape after clicking or tabbing into the main group, respecting IME and consumed events', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const user = userEvent.setup();
    renderView();
    const trigger = (await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!;
    const main = trigger.closest('main')!;
    const composer = within(main).getByRole('textbox');
    for (const path of ['click', 'tab']) {
      await user.click(trigger);
      const panel = screen.getByRole('complementary');
      if (path === 'click') await user.click(composer);
      else {
        within(panel).getByRole('button', { name: 'bots.close' }).focus();
        await user.tab({ shift: true });
      }
      const focused = document.activeElement!;
      expect(main.contains(focused)).toBe(true);
      fireEvent.keyDown(focused, { key: 'Escape', isComposing: true, keyCode: 229 });
      expect(screen.getByRole('complementary')).toBe(panel);
      const consumed = createEvent.keyDown(focused, { key: 'Escape', bubbles: true, cancelable: true });
      consumed.preventDefault();
      fireEvent(focused, consumed);
      expect(screen.getByRole('complementary')).toBe(panel);
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    }
  });

  it('closes with Escape after clicking message text or empty timeline space, respecting IME and consumed events', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const user = userEvent.setup();
    renderView();
    const message = await screen.findByText('周六 8:10 有票');
    const main = message.closest('main')!;
    const trigger = within(main).getAllByRole('button', { name: 'bots.groupChat.server.startTopic' })[0]!;
    for (const target of [message, main]) {
      await user.click(trigger);
      const panel = screen.getByRole('complementary');
      await user.click(target);
      expect(document.activeElement).toBe(document.body);
      fireEvent.keyDown(document.body, { key: 'Escape', isComposing: true, keyCode: 229 });
      expect(screen.getByRole('complementary')).toBe(panel);
      const consumed = createEvent.keyDown(document.body, { key: 'Escape', bubbles: true, cancelable: true });
      consumed.preventDefault();
      fireEvent(document.body, consumed);
      expect(screen.getByRole('complementary')).toBe(panel);
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    }
  });

  it('keeps main composer focus and both drafts when leaving thread image sharing', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const user = userEvent.setup();
    renderView();
    const trigger = (await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!;
    const main = trigger.closest('main')!;
    await user.click(trigger);
    const panel = screen.getByRole('complementary');
    await user.type(within(panel).getByRole('textbox'), 'Thread draft');
    await user.click((await within(panel).findAllByRole('button', { name: 'chat.messageActionBar.moreActions' }))[0]!);
    await user.click(await screen.findByRole('menuitem', { name: 'chat.shareImage.entry' }));
    expect(within(panel).queryByRole('textbox')).toBeNull();
    const composer = within(main).getByRole('textbox');
    await user.type(composer, 'Main draft');
    act(() => shareSelectionStore.exit());
    expect(document.activeElement).toBe(composer);
    expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Thread draft');
    await user.keyboard(' continues');
    expect((composer as HTMLTextAreaElement).value).toBe('Main draft continues');
  });

  it.each(['main', 'thread'])('lets %s image selection consume Escape before the thread', async scope => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const user = userEvent.setup();
    renderView();
    const trigger = (await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!;
    await user.click(trigger);
    const panel = screen.getByRole('complementary');
    await user.type(within(panel).getByRole('textbox'), 'Thread draft');
    const owner = scope === 'main' ? screen.getByRole('main') : panel;
    await user.click(within(owner).getAllByRole('button', { name: 'chat.messageActionBar.moreActions' })[0]!);
    await user.click(await screen.findByRole('menuitem', { name: 'chat.shareImage.entry' }));
    expect(shareSelectionStore.getActiveSessionId()).not.toBeNull();
    await user.keyboard('{Escape}');
    expect(shareSelectionStore.getActiveSessionId()).toBeNull();
    expect(screen.getByRole('complementary')).toBe(panel);
    expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Thread draft');
    await user.click(within(panel).getByRole('textbox'));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes with Escape from the separate group header, yielding to consumed and IME events', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const user = userEvent.setup();
    renderView();
    const trigger = (await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!;
    const header = screen.getByTestId('content-header');
    for (const button of within(header).getAllByRole('button')) {
      await user.click(trigger);
      const panel = screen.getByRole('complementary');
      fireEvent.keyDown(document.body, { key: 'Tab' });
      button.focus();
      expect(panel.parentElement?.contains(button)).toBe(false);
      if (button.getAttribute('aria-label') === 'bots.groupChat.settings.open' || button.dataset.testid === 'chat-group-invite' || button.dataset.testid === 'bot-group-threads-button') await screen.findByRole('tooltip');
      fireEvent.keyDown(button, { key: 'Escape', isComposing: true, keyCode: 229 });
      const consumed = createEvent.keyDown(button, { key: 'Escape', bubbles: true, cancelable: true });
      consumed.preventDefault();
      fireEvent(button, consumed);
      expect(screen.getByRole('complementary')).toBe(panel);
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    }
  });

  it.each(['image', 'text-trigger', 'text-control', 'text-body'])('lets %s attachment preview close first with Escape and retains the thread draft', async kind => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({
      attachments: [{ id: 'attachment', name: kind === 'image' ? 'photo.png' : 'note.md', category: kind === 'image' ? 'image' : 'text',
        mimeType: kind === 'image' ? 'image/png' : 'text/markdown', size: 10,
        url: kind === 'image' ? 'cindy-media://blobs/photo.png' : null, path: kind === 'image' ? null : '/tmp/note.md' }],
    })] }) });
    Object.assign(window.electronAPI, { readTextFilePreview: vi.fn().mockResolvedValue({ success: true, data: 'Preview note content', size: 20 }) });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = screen.getByRole('complementary');
    await user.type(within(panel).getByRole('textbox'), 'Unsent thread reply');
    if (kind === 'image') fireEvent.load(screen.getByAltText('photo.png'));
    await user.click(screen.getByRole('button', { name: kind === 'image' ? 'photo.png' : 'note.md' }));
    if (kind !== 'image') await act(async () => { await vi.dynamicImportSettled(); });
    const preview = kind === 'image'
      ? document.activeElement!
      : await waitFor(() => {
        const overlay = document.querySelector('[data-text-lightbox-overlay]');
        if (!overlay) throw new Error('text lightbox not mounted yet');
        return overlay;
      });
    if (kind !== 'image') {
      await screen.findByText('Preview note content');
      if (kind === 'text-control') within(preview as HTMLElement).getAllByRole('button', { name: 'chat.lightbox.close' })[0]!.focus();
      else if (kind === 'text-body') {
        await user.click(screen.getByText('Preview note content'));
        expect(preview.contains(document.activeElement)).toBe(true);
      } else expect(preview.contains(document.activeElement)).toBe(true);
    }
    if (kind === 'text-trigger' || kind === 'text-control') {
      const focusedControl = document.activeElement;
      await user.tab();
      await user.tab({ shift: true });
      expect(document.activeElement).toBe(focusedControl);
      await screen.findByRole('tooltip');
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
      expect(document.contains(preview)).toBe(true);
      expect(screen.getByRole('complementary')).toBe(panel);
      expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Unsent thread reply');
    }
    await user.keyboard('{Escape}');
    expect(screen.getByRole('complementary')).toBe(panel);
    expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Unsent thread reply');
    await waitFor(() => expect(document.contains(preview)).toBe(false));
    if (kind !== 'image') expect(window.electronAPI.readTextFilePreview).toHaveBeenCalledTimes(1);
    within(panel).getByRole('textbox').focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('lets the actual Mermaid preview consume Escape before the thread and preserves its draft', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const user = userEvent.setup();
    renderView();
    const trigger = (await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!;
    const main = trigger.closest('main')!;
    await user.click(trigger);
    const panel = screen.getByRole('complementary');
    await user.type(within(panel).getByRole('textbox'), 'Unsent diagram reply');
    const container = document.createElement('div');
    main.append(container);
    render(<MarkdownMermaidBlock raw="graph TD; A-->B" />, { container });
    const diagram = await within(container).findByRole('button', { name: 'chat.mermaid.clickToZoom' });
    await user.click(diagram);
    await screen.findByRole('button', { name: 'chat.lightbox.close' });
    expect(document.querySelector('[data-lightbox-layer]')?.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'chat.lightbox.close' })).toBeNull());
    expect(screen.getByRole('complementary')).toBe(panel);
    expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Unsent diagram reply');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it.each([3, 4])('renders the corner badge for %i reactors in both the timeline and the open thread', async count => {
    const root = msg({ id: 'u1', content: 'Group message', reactions: [{ emoji: '👍', count, me: false }] });
    const reactors = ['Ada', 'Ben', 'Cal', 'Deb'].slice(0, count).map(name => ({
      actorId: name, name, isSelf: false, formerMember: false,
    }));
    vi.mocked(window.electronAPI.maker.chatServer.reactorsPage).mockResolvedValue({ ok: true, reactors });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [root] }) });
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false });
    renderView();

    async function checkCorner(surface: HTMLElement) {
      const badge = await within(surface).findByRole('button', { name: /bots\.groupChat\.server\.reaction(Who|Count)/ });
      expect(badge.closest('[data-message-reactions]')).toBeTruthy();
      if (count === 3) {
        await waitFor(() => expect(Array.from(badge.querySelectorAll('[data-avatar]'), avatar => avatar.getAttribute('data-avatar')))
          .toEqual(['Ada', 'Ben', 'Cal']));
        expect(within(badge).queryByText('3')).toBeNull();
      } else {
        expect(within(badge).getByText('4')).toBeTruthy();
        expect(within(badge).queryByTestId('reaction-avatars')).toBeNull();
      }
    }

    const openThread = await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' });
    await checkCorner(openThread.closest('main')!);
    fireEvent.click(openThread);
    await checkCorner(await screen.findByRole('complementary'));
  });

  it('lets Escape dismiss a portalled reaction picker without closing the thread', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const user = userEvent.setup();
    renderView();
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    const panel = screen.getByRole('complementary');
    await user.click((await within(panel).findAllByRole('button', { name: 'bots.groupChat.server.addReaction' }))[0]!);
    const reaction = await screen.findByRole('button', { name: '🎉' });
    reaction.focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: '🎉' })).toBeNull();
    expect(screen.getByRole('complementary')).toBe(panel);
  });

  it('loads earlier messages through pages with no visible messages', async () => {
    mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: detail({ messages: [], pageOldestSequence: 300, hasMoreBefore: true }) })
      .mockResolvedValueOnce({ ok: true, group: detail({ messages: [], pageOldestSequence: 200, hasMoreBefore: true }) })
      .mockResolvedValueOnce({ ok: true, group: detail({ messages: [msg({ content: 'Earlier visible message', sequence: 199 })], hasMoreBefore: false }) });
    renderView();
    const earlier = await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' });
    await act(async () => { fireEvent.click(earlier); });
    await act(async () => { fireEvent.click(earlier); });
    expect(await screen.findByText('Earlier visible message')).toBeTruthy();
    expect(mocks.getBotGroup.mock.calls.map(([, options]) => options?.beforeSequence)).toEqual([undefined, 300, 200]);
    expect(screen.queryByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' })).toBeNull();
  });

  it('updates an attachment on an earlier page when its download finishes', async () => {
    let arrived = false;
    const latest = msg({ id: 'latest', sequence: 300, content: 'Latest question' });
    const older = () => msg({ id: 'older', sequence: 4, content: 'Earlier picture', attachments: [arrived
      ? { id: 'old', name: 'old.png', category: 'image', mimeType: 'image/png', size: 1, url: 'cindy-media://blobs/old.png', path: null }
      : { id: 'old', name: 'old.png', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'loading' }] });
    mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => ({ ok: true, group: options?.beforeSequence
      ? detail({ messages: [older()], hasMoreBefore: false })
      : detail({ messages: [latest], hasMoreBefore: true }) }));
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    expect(await screen.findByText('chat.imageMissing.loading')).toBeTruthy();
    arrived = true;
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    expect(await screen.findByAltText('old.png')).toBeTruthy();
    expect(screen.queryByText('chat.imageMissing.loading')).toBeNull();
    expect(mocks.getBotGroup.mock.calls.map(([, options]) => (options as { beforeSequence?: number } | undefined)?.beforeSequence))
      .toEqual([undefined, 300, undefined, 5]);
  });

  it('retries an attachment that failed on an earlier page when a later change arrives', async () => {
    let attempt: 'failed' | 'ready' = 'failed';
    const older = () => msg({ id: 'older', sequence: 4, content: 'Earlier picture', attachments: [attempt === 'ready'
      ? { id: 'old', name: 'old.png', category: 'image', mimeType: 'image/png', size: 1, url: 'cindy-media://blobs/old.png', path: null }
      : { id: 'old', name: 'old.png', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'unavailable' }] });
    mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => ({ ok: true, group: options?.beforeSequence
      ? detail({ messages: [older()], hasMoreBefore: false })
      : detail({ messages: [msg({ id: 'latest', sequence: 300, content: 'Latest question' })], hasMoreBefore: true }) }));
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    expect(await screen.findByText('chat.imageMissing.unavailable')).toBeTruthy();
    attempt = 'ready';
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    expect(await screen.findByAltText('old.png')).toBeTruthy();
    expect(screen.queryByText('chat.imageMissing.unavailable')).toBeNull();
  });

  it('updates loading attachments on six separate earlier pages after a single change push', async () => {
    let arrived = false;
    const olderSequences = [600, 500, 400, 300, 200, 100];
    const older = (sequence: number) => msg({ id: `older-${sequence}`, sequence, content: `Earlier ${sequence}`, attachments: [arrived
      ? { id: `a${sequence}`, name: `a${sequence}.png`, category: 'image', mimeType: 'image/png', size: 1, url: `cindy-media://blobs/a${sequence}.png`, path: null }
      : { id: `a${sequence}`, name: `a${sequence}.png`, category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'loading' }] });
    mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => {
      const before = options?.beforeSequence;
      if (!before) return { ok: true, group: detail({ messages: [msg({ id: 'latest', sequence: 700, content: 'Latest question' })], hasMoreBefore: true }) };
      const sequence = before % 100 === 1 ? before - 1 : before - 100;
      return { ok: true, group: detail({ messages: [older(sequence)], hasMoreBefore: sequence > 100 }) };
    });
    renderView();
    for (const sequence of olderSequences) {
      fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
      await screen.findByText(`Earlier ${sequence}`);
    }
    expect(screen.getAllByText('chat.imageMissing.loading')).toHaveLength(6);
    arrived = true;
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    for (const sequence of olderSequences) expect(await screen.findByAltText(`a${sequence}.png`)).toBeTruthy();
    expect(screen.queryByText('chat.imageMissing.loading')).toBeNull();
    const refreshReads = mocks.getBotGroup.mock.calls.map(([, options]) => (options as { beforeSequence?: number } | undefined)?.beforeSequence)
      .filter((before): before is number => before !== undefined && before % 100 === 1);
    expect(refreshReads).toEqual([601, 501, 401, 301, 201, 101]);
  });

  it('patches settled attachments in place on attachment-only pushes without re-fetching getBotGroup', async () => {
    const mediaId = 'att-inline-1';
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        messages: [msg({
          id: 'm-img',
          sequence: 10,
          content: '',
          attachments: [{ id: mediaId, name: 'clipboard.png', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'loading' }],
        })],
      }),
    });
    renderView();
    expect(await screen.findByText('chat.imageMissing.loading')).toBeTruthy();
    const readsBeforePush = mocks.getBotGroup.mock.calls.length;
    await act(async () => mocks.pushes.forEach(push => push({
      groupId: 'g1',
      change: 'attachments',
      attachments: [{ id: mediaId, name: 'clipboard.png', category: 'image', mimeType: 'image/png', size: 12, url: 'cindy-media://blobs/clipboard.png', path: null }],
    })));
    expect(await screen.findByAltText('clipboard.png')).toBeTruthy();
    expect(screen.queryByText('chat.imageMissing.loading')).toBeNull();
    expect(mocks.getBotGroup).toHaveBeenCalledTimes(readsBeforePush);
  });

  it('keeps a newer push failure snapshot when a stale older-page request finishes later', async () => {
    const latest = msg({ id: 'latest', sequence: 100, content: 'Latest question' });
    const source = msg({ id: 'older', sequence: 4, content: 'Earlier question' });
    const failure = { executionId: 'older', epoch: 1, sourceMessageId: source.id, botId: 'bot', botName: 'Bot', code: 'AUTH_REQUIRED' as const, planId: null };
    let finish: ((result: { ok: true; group: BotGroupDetail }) => void) | undefined;
    const pending = new Promise<{ ok: true; group: BotGroupDetail }>(resolve => { finish = resolve; });
    mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: detail({ messages: [latest], hasMoreBefore: true, executionFailures: [failure] }) })
      .mockReturnValueOnce(pending)
      .mockResolvedValue({ ok: true, group: detail({ name: 'Fresh group', messages: [{ ...latest, content: 'Fresh question' }], executionFailures: [] }) });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'round' })));
    await screen.findByText('Fresh group');
    await act(async () => finish?.({ ok: true, group: detail({ messages: [source], messageUpdates: [latest], executionFailures: [failure] }) }));
    expect(screen.getByText('Earlier question')).toBeTruthy();
    expect(screen.getByText('Fresh question')).toBeTruthy();
    expect(screen.queryByText('Latest question')).toBeNull();
    expect(screen.queryByText('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED:Bot')).toBeNull();
  });

  it('discards the entire visible history when an older page reports a new history revision', async () => {
    const latest = msg({ id: 'latest', sequence: 100, content: 'Old latest' });
    const older = msg({ id: 'older', sequence: 50, content: 'Old earlier' });
    let finish: ((result: { ok: true; group: BotGroupDetail }) => void) | undefined;
    let finishStaleRefresh: ((result: { ok: true; group: BotGroupDetail }) => void) | undefined;
    const pending = new Promise<{ ok: true; group: BotGroupDetail }>(resolve => { finish = resolve; });
    const staleRefresh = new Promise<{ ok: true; group: BotGroupDetail }>(resolve => { finishStaleRefresh = resolve; });
    mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: detail({ historyRevision: 'a', messages: [latest], hasMoreBefore: true }) })
      .mockResolvedValueOnce({ ok: true, group: detail({ historyRevision: 'a', messages: [older], hasMoreBefore: true }) })
      .mockReturnValueOnce(staleRefresh)
      .mockResolvedValueOnce({ ok: true, group: detail({ historyRevision: 'b', messages: [], hasMoreBefore: false }) })
      .mockReturnValueOnce(pending);
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await screen.findByText('Old earlier');
    mocks.cachedGroup = detail({ historyRevision: 'a', messages: [latest], hasMoreBefore: true });
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' })));
    expect(screen.queryByText('Old earlier')).toBeNull();
    expect(screen.queryByText('Old latest')).toBeNull();
    expect(mocks.getBotGroup.mock.calls.at(-1)).toEqual(['g1', undefined]);
    await act(async () => finishStaleRefresh?.({ ok: true, group: detail({ historyRevision: 'a', messages: [latest], hasMoreBefore: true }) }));
    expect(screen.queryByText('Old latest')).toBeNull();
    await act(async () => finish?.({ ok: true, group: detail({ historyRevision: 'b', messages: [msg({ id: 'new', content: 'New history' })] }) }));
    expect(screen.getByText('New history')).toBeTruthy();
    expect(screen.queryByText('Old latest')).toBeNull();
  });

  it('ignores a late older page from a previous history revision even when the anchor survives', async () => {
    const latest = msg({ id: 'latest', sequence: 100, content: 'Old latest' });
    let finish: ((result: { ok: true; group: BotGroupDetail }) => void) | undefined;
    const pending = new Promise<{ ok: true; group: BotGroupDetail }>(resolve => { finish = resolve; });
    mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: detail({ historyRevision: 'a', messages: [latest], hasMoreBefore: true }) })
      .mockReturnValueOnce(pending)
      .mockResolvedValue({ ok: true, group: detail({ historyRevision: 'b', messages: [{ ...latest, content: 'New latest' }], hasMoreBefore: true }) });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await screen.findByText('New latest');
    await act(async () => finish?.({ ok: true, group: detail({ historyRevision: 'a', messages: [msg({ id: 'old', content: 'Revoked history' })] }) }));
    expect(screen.queryByText('Revoked history')).toBeNull();
    expect(screen.getByText('New latest')).toBeTruthy();
    expect(mocks.getBotGroup).toHaveBeenCalledTimes(3);
  });

  it('applies pagination message updates to both the latest page and previously loaded history', async () => {
    const latest = msg({ id: 'latest', sequence: 100, content: 'Unedited latest' });
    const older = msg({ id: 'older', sequence: 50, content: 'Undeleted earlier' });
    mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: detail({ historyRevision: 'a', messages: [latest], hasMoreBefore: true }) })
      .mockResolvedValueOnce({ ok: true, group: detail({ historyRevision: 'a', messages: [older], hasMoreBefore: true }) })
      .mockResolvedValueOnce({ ok: true, group: detail({ historyRevision: 'a', messages: [], messageUpdates: [
        { ...latest, content: 'Edited latest' }, { ...older, content: '', deleted: true },
      ] }) });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await screen.findByText('Undeleted earlier');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' })));
    expect(screen.queryByText('Undeleted earlier')).toBeNull();
    expect(screen.queryByText('Unedited latest')).toBeNull();
    expect(screen.getByText('Edited latest')).toBeTruthy();
  });

  it('drops an older page that answers after the latest page started over', async () => {
    const latest = msg({ id: 'latest', sequence: 100, content: 'Latest question' });
    const source = msg({ id: 'older', sequence: 4, content: 'Earlier question' });
    const far = msg({ id: 'far', sequence: 300, content: 'Far question' });
    let finish: ((result: { ok: true; group: BotGroupDetail }) => void) | undefined;
    const pending = new Promise<{ ok: true; group: BotGroupDetail }>(resolve => { finish = resolve; });
    mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: detail({ messages: [latest], hasMoreBefore: true }) })
      .mockReturnValueOnce(pending)
      .mockResolvedValue({ ok: true, group: detail({ messages: [far], hasMoreBefore: true }) });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'round' })));
    await screen.findByText('Far question');
    await act(async () => finish?.({ ok: true, group: detail({ messages: [source], hasMoreBefore: false }) }));
    expect(screen.queryByText('Earlier question')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await waitFor(() => expect(mocks.getBotGroup.mock.calls.at(-1)?.[1]).toMatchObject({ beforeSequence: 300 }));
  });

  it.each([false, true])('clears retried failures on an older timeline page when the newest page is refreshed (initial failure: %s)', async initialFailure => {
    const source = msg({ id: 'older-source', sequence: 4, content: 'Earlier question' });
    const failure = { executionId: 'older', epoch: 1, sourceMessageId: source.id, botId: 'bot', botName: 'Bot', code: 'AUTH_REQUIRED' as const, planId: null };
    const latest = msg({ id: 'latest-source', sequence: 100, content: 'Latest question' });
    mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: detail({ messages: [latest], hasMoreBefore: true, executionFailures: initialFailure ? [failure] : [] }) })
      .mockResolvedValueOnce({ ok: true, group: detail({ messages: [source], hasMoreBefore: false, executionFailures: [failure] }) })
      .mockResolvedValue({ ok: true, group: detail({ messages: [latest], executionFailures: [] }) });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await screen.findByText('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED:Bot');
    act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'round' })));
    await waitFor(() => expect(screen.queryByText('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED:Bot')).toBeNull());
    expect(screen.getByText('Earlier question')).toBeTruthy();
    expect(screen.getByText('Latest question')).toBeTruthy();
    expect(mocks.getBotGroup.mock.calls.at(-1)).toEqual(['g1', { sourceMessageIds: [source.id, latest.id] }]);
  });

  it('shows another human as a named participant instead of the current user bubble', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
      msg({ id: 'guest', authorKind: 'user', isSelf: false, authorName: 'Invited human', content: 'Hello from another account' }),
    ] }) });
    renderView();
    expect(await screen.findByText('Invited human')).toBeTruthy();
    expect(screen.getByText('Hello from another account').closest('article')?.className).not.toContain('justify-end');
  });

  it('keeps initial bottom follow when content expands before the first scroll event arrives', async () => {
    const resizeObservers: Array<{ callback: ResizeObserverCallback; target: Element | null }> = [];
    const originalRO = globalThis.ResizeObserver;
    vi.stubGlobal('ResizeObserver', class {
      private readonly record: { callback: ResizeObserverCallback; target: Element | null };
      constructor(callback: ResizeObserverCallback) {
        this.record = { callback, target: null };
        resizeObservers.push(this.record);
      }
      observe(target: Element) { this.record.target = target; }
      unobserve() {}
      disconnect() {}
    });
    try {
      mocks.getBotGroup.mockImplementation(async () => ({
        ok: true,
        group: detail({ id: mocks.groupId, messages: [msg({ id: 'm1', sequence: 1, content: 'Initial' })] }),
      }));
      renderView();
      await screen.findByText('Initial');
      const scroller = screen.getByTestId('bot-group-timeline') as HTMLDivElement;
      let scrollHeight = 1200;
      let top = 0;
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, get: () => scrollHeight },
        clientHeight: { configurable: true, get: () => 600 },
        scrollTop: {
          configurable: true,
          get: () => top,
          set: (value: number) => { top = Math.min(value, scrollHeight - 600); },
        },
      });
      const notifyResizeObservers = () => resizeObservers.forEach(({ callback, target }) => callback([
        { target: target ?? scroller, contentRect: { width: target?.getBoundingClientRect().width ?? 0 } } as ResizeObserverEntry,
      ], {} as ResizeObserver));
      act(notifyResizeObservers);
      expect(scroller.scrollTop).toBe(600);
      scrollHeight = 1800;
      fireEvent.scroll(scroller);
      act(notifyResizeObservers);
      expect(scroller.scrollTop).toBe(1200);
    } finally {
      vi.stubGlobal('ResizeObserver', originalRO);
    }
  });

  it('keeps the composer visible without an inline remote connection notice', async () => {
    mocks.getControlledState.mockResolvedValue({
      controlledBy: [{ deviceId: 'studio', name: 'Mac Studio' }],
    });
    const view = renderView();
    expect(await screen.findByRole('textbox')).toBeTruthy();
    expect(view.container.querySelector('[data-controlled-banner-chip]')).toBeNull();
    expect(mocks.getControlledState).not.toHaveBeenCalled();
    expect(mocks.controlledPush).toBeNull();
  });

  it('renders a joined member as a localized system line without message actions', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [msg({ id: 'join', kind: 'notice',
      authorKind: 'system', authorName: 'Taylor', authorBotId: null, noticeCode: 'member-joined', content: 'Fallback text' })] }) });
    renderView();
    const notice = await screen.findByText('bots.groupChat.notice.memberJoined:Taylor');
    expect(notice.tagName).toBe('P');
    expect(notice.closest('article')).toBeNull();
    expect(screen.queryByText('Fallback text')).toBeNull();
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
  });

  it('collapses consecutive joined notices into one line and expands inline for 3+ members', async () => {
    const joined = (id: string, sequence: number, authorName: string) => msg({
      id, sequence, kind: 'notice', authorKind: 'system', authorName, authorBotId: null,
      noticeCode: 'member-joined', content: 'Fallback text', createdAt: 1_700_000_000_000 + sequence * 1000,
    });
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        messages: [
          joined('j1', 1, 'Alice'),
          joined('j2', 2, 'Bob'),
          msg({ id: 'm1', sequence: 3, kind: 'message', authorKind: 'user', authorName: 'Me', content: 'Welcome' }),
          joined('j3', 4, 'Carol'),
          joined('j4', 5, 'Dave'),
          joined('j5', 6, 'Carol'),
          joined('j6', 7, 'Eve'),
        ],
      }),
    });
    renderView();
    const pair = await screen.findByText('bots.groupChat.notice.memberJoinedList:Alicebots.groupChat.memberSeparatorBob');
    expect(pair.tagName).toBe('P');
    const summaryButton = screen.getByTestId('bot-group-joined-summary');
    expect(summaryButton.getAttribute('aria-expanded')).toBe('false');
    expect(summaryButton.textContent).toBe('bots.groupChat.notice.memberJoinedSummary:Carolbots.groupChat.memberSeparatorDave:1');
    fireEvent.click(summaryButton);
    expect(summaryButton.getAttribute('aria-expanded')).toBe('true');
    expect(summaryButton.textContent).toBe(
      'bots.groupChat.notice.memberJoinedList:Carolbots.groupChat.memberSeparatorDavebots.groupChat.memberSeparatorEve',
    );
    fireEvent.click(summaryButton);
    expect(summaryButton.getAttribute('aria-expanded')).toBe('false');
  });

  it('renders user, teammate, notice and round-end rows with the header lockup', async () => {
    Object.defineProperty(window.electronAPI, 'platform', { configurable: true, value: 'darwin' });
    renderView();
    expect(await screen.findByText('周六 8:10 有票')).toBeTruthy();
    expect(screen.getByTestId('bot-group-self-bubble').textContent).toBe('@小满 帮我查余票');
    expect(screen.getByTestId('bot-group-self-bubble').querySelector('[data-markdown]')).toBeTruthy();
    expect(screen.getByText('bots.groupChat.notice.memberTimeout:咪咪')).toBeTruthy();
    expect(screen.getByText('bots.groupChat.timeline.roundEnded')).toBeTruthy();
    const header = screen.getByTestId('content-header');
    expect(header.textContent).toContain('周末出游');
    expect(within(header).getByTestId('bot-group-header-summary').textContent).toBe('bots.groupChat.memberCount:2');
    expect(header.querySelector('button[title]')?.getAttribute('title')).toBe('咪咪bots.groupChat.memberSeparator小满');
    fireEvent.click(within(header).getByRole('button', { name: 'bots.groupChat.settings.open' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/g1?groupSettings=1');
  });

  it('keeps the Windows group title clickable and places group actions in the chat body', async () => {
    Object.defineProperty(window.electronAPI, 'platform', { configurable: true, value: 'win32' });
    const [member] = detail().members;
    const members = Array.from({ length: 175 }, (_, index) => ({
      ...member!,
      botId: `bot-${index}`,
      name: `Member ${index + 1}`,
    }));
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members, messages: [] }) });
    renderView();

    const header = screen.getByTestId('content-header');
    const title = await within(header).findByRole('button', { name: /周末出游/ });
    expect(title.getAttribute('title')).toBeNull();
    expect(within(header).getByTestId('bot-group-header-summary').textContent).toBe('bots.groupChat.memberCount:175');
    const settings = await screen.findByRole('button', { name: 'bots.groupChat.settings.open' });
    expect(header.contains(settings)).toBe(false);
    expect(settings.closest('main')?.contains(screen.getByTestId('bot-group-timeline'))).toBe(true);
    fireEvent.click(settings);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/g1?groupSettings=1');
    mocks.navigate.mockClear();
    fireEvent.click(title);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/g1?groupSettings=1');
  });

  it('continues only from the latest continuable round end', async () => {
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.continue' }));
    await waitFor(() => expect(mocks.continueBotGroupRound).toHaveBeenCalledWith('g1'));
    await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(2));
  });

  it('hides continue when main says the round cannot continue', async () => {
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({ round: { status: 'idle', speakers: [], canContinue: false } }),
    });
    renderView();
    await screen.findByText('bots.groupChat.timeline.roundEnded');
    expect(screen.queryByRole('button', { name: 'bots.groupChat.timeline.continue' })).toBeNull();
  });

  it('shows the speaking teammate and turns send into stop while a round runs', async () => {
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        speakingBotIds: ['mimi'],
        round: {
          status: 'running',
          speakers: [{ botId: 'mimi', sessionId: 'lane-mimi', activity: 'reply', startedAt: Date.now() - 125_000 }],
          canContinue: false,
        },
      }),
    });
    renderView();
    const speaking = await screen.findByTestId('bot-group-progress');
    expect(speaking.textContent).toContain('咪咪');
    expect(speaking.textContent).toContain('chat.teammateProcess.elapsed');
    expect(screen.getByTestId('pending-interaction').textContent).toBe('lane-mimi');
    expect(screen.queryByRole('button', { name: 'bots.groupChat.timeline.continue' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.composer.stop' }));
    await waitFor(() => expect(mocks.stopBotGroupRound).toHaveBeenCalledWith('g1'));

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '换个方案' } });
    expect(screen.getByRole('button', { name: 'bots.send' })).toBeTruthy();
  });

  it.each([
    [['stopping', 'stopping'], true], [['stopping', 'running'], false],
  ] as const)('keeps the stop button busy only while every reply is already stopping (%s)', async (statuses, busy) => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
      speakingBotIds: ['mimi', 'xiaoman'],
      round: { status: 'running', canContinue: false, speakers: (['mimi', 'xiaoman'] as const).map((botId, index) => ({
        botId, sessionId: `lane-${botId}`, activity: 'reply' as const, executionStatus: statuses[index]!,
      })) },
    }) });
    renderView();
    const stop = await screen.findByRole('button', { name: 'bots.groupChat.composer.stop' });
    expect((stop as HTMLButtonElement).disabled).toBe(busy);
  });

  it.each([
    ['STOP_OWNERSHIP_UNKNOWN', 'stopOwnershipUnknown'],
    ['NOTHING_TO_STOP', 'nothingToStop'],
    ['REVISION_CONFLICT', 'revisionConflict'],
    ['PERMISSION_DENIED', 'permissionDenied'],
  ])('shows the reason when stopping is refused with %s', async (errorCode, variant) => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
      speakingBotIds: ['mimi'], round: { status: 'running', speakers: [{ botId: 'mimi', sessionId: null, activity: 'reply' }], canContinue: false },
    }) });
    mocks.stopBotGroupRound.mockResolvedValue({ ok: false, errorCode, message: errorCode });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.composer.stop' }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(`bots.groupChat.errors.${variant}`));
  });

  it('shows every teammate thinking at once in a parallel circle', async () => {
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        speakingBotIds: ['mimi', 'xiaoman'],
        round: {
          status: 'running',
          speakers: [
            { botId: 'mimi', sessionId: 'lane-mimi', activity: 'reply' },
            { botId: 'xiaoman', sessionId: 'lane-xiaoman', activity: 'reply' },
          ],
          canContinue: false,
        },
      }),
    });
    renderView();
    await screen.findAllByTestId('bot-group-progress');
    const rows = screen.getAllByTestId('bot-group-progress');
    expect(rows.map((row) => row.textContent?.includes('咪咪') ? 'mimi' : row.textContent?.includes('小满') ? 'xiaoman' : '?'))
      .toEqual(['mimi', 'xiaoman']);
    expect(screen.getAllByTestId('pending-interaction').map((node) => node.textContent))
      .toEqual(['lane-mimi', 'lane-xiaoman']);
  });

  it.each(['win32', 'darwin'])('honors the send preference on %s without changing group delivery', async platform => {
    Object.defineProperty(window.electronAPI, 'platform', { configurable: true, value: platform });
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, 'modifier-enter');
    renderView();
    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value: 'first line' } });
    for (const modifiers of [{}, { shiftKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }, ...(platform === 'win32' ? [{ metaKey: true }] : [])]) {
      const event = createEvent.keyDown(input, { key: 'Enter', ...modifiers });
      fireEvent(input, event);
      expect(event.defaultPrevented).toBe(false);
      expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    }
    const modifier = platform === 'darwin' ? { metaKey: true } : { ctrlKey: true };
    fireEvent.keyDown(input, { key: 'Enter', ...modifier, repeat: true });
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter', ...modifier });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0].text).toBe('first line');
  });

  it('applies live send preference changes to an already mounted group composer', async () => {
    function PreferenceControl() {
      const { preference, setPreference } = useComposerSendShortcutPreference();
      return <button onClick={() => setPreference(preference === 'enter' ? 'modifier-enter' : 'enter')}>Toggle send preference</button>;
    }
    renderView();
    render(<PreferenceControl />);
    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value: 'keep this draft' } });
    fireEvent.click(screen.getByText('Toggle send preference'));
    const newline = createEvent.keyDown(input, { key: 'Enter' });
    fireEvent(input, newline);
    expect(newline.defaultPrevented).toBe(false);
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Toggle send preference'));
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0].text).toBe('keep this draft');
  });

  it('keeps the topic picker stable after loading older main-page mentions', async () => {
    const root = msg({ id: 'u1', sequence: 50, content: 'Topic root' });
    const old = msg({ id: 'old', sequence: 1, isSelf: true, content: '@小满 帮忙', mentions: { all: false, botIds: ['xiaoman'] } });
    const base = detail({ serverBacked: true });
    mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => ({
      ok: true, group: { ...base, hasMoreBefore: !options?.beforeSequence, messages: options?.beforeSequence ? [old] : [root] },
    }));
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await waitFor(() => expect(document.querySelector('[data-bot-group-message-id="old"]')).toBeTruthy());
    const rootRow = document.querySelector<HTMLElement>('[data-bot-group-message-id="u1"]')!;
    fireEvent.click(within(rootRow).getByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = within(await screen.findByRole('complementary'));
    const input = await panel.findByRole('textbox');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '@', selectionStart: 1, selectionEnd: 1 } });
    const names = (await panel.findAllByRole('option')).map(option => option.textContent);
    expect(names.filter(name => name?.includes('咪咪') || name?.includes('小满'))).toEqual(['咪咪', '小满']);
  });

  it.each(['root', 'reply'])('recommends the mentioned member inside the topic %s without leaking into the empty main chat', async source => {
    const rootId = `40000000-0000-4000-8000-00000000010${source === 'root' ? 1 : 2}`;
    const replyId = '40000000-0000-4000-8000-000000000103';
    const mention = { isSelf: true, content: '@小满 帮忙', mentions: { all: false, botIds: ['xiaoman'] } };
    mocks.locationSearch = `?messageId=${replyId}&threadRootId=${rootId}`;
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [] }) });
    mocks.thread.mockResolvedValue({ ok: true, hasMore: false,
      root: msg({ id: rootId, content: 'Earlier topic', ...(source === 'root' ? mention : {}) }),
      replies: [msg({ id: replyId, sequence: 2, threadRootId: rootId, content: 'Later reply', ...(source === 'reply' ? mention : {}) })],
    });
    renderView();
    const panel = await screen.findByRole('complementary');
    await within(panel).findByText(/帮忙/);
    const topicInput = within(panel).getByRole('textbox');
    const mainInput = screen.getAllByRole('textbox').find(input => !panel.contains(input))!;
    fireEvent.focus(topicInput);
    fireEvent.change(topicInput, { target: { value: '@', selectionStart: 1, selectionEnd: 1 } });
    const topicOptions = await screen.findAllByRole('option');
    expect(topicOptions.map(option => option.textContent)).toEqual([
      '小满bots.groupChat.mention.inThreadHint',
      'bots.groupChat.mention.allbots.groupChat.mention.allHint',
      '咪咪',
    ]);
    fireEvent.keyDown(topicInput, { key: 'Escape' });

    fireEvent.focus(mainInput);
    fireEvent.change(mainInput, { target: { value: '@', selectionStart: 1, selectionEnd: 1 } });
    const mainOptions = await screen.findAllByRole('option');
    expect(mainOptions.map(option => option.textContent)).toEqual([
      'bots.groupChat.mention.allbots.groupChat.mention.allHint',
      '咪咪',
      '小满',
    ]);
    fireEvent.keyDown(mainInput, { key: 'Escape' });
  });

  it.each([false, true])('syncs an accepted quote after reopening a thread (replaced: %s)', replaced => {
    const useDraft = () => useBotGroupQuoteDraft('thread-reopen-' + replaced);
    const first = renderHook(useDraft);
    const sent = { messageId: 'first', sequence: 1, authorKind: 'bot' as const, authorName: 'Aster',
      excerpt: 'First', attachmentCount: 0, attachmentName: null };
    act(() => first.result.current.setQuoteDraft(sent));
    const accept = first.result.current.acceptQuote;
    first.unmount();
    const reopened = renderHook(useDraft);
    expect(reopened.result.current.quoteDraft).toBe(sent);
    const next = { ...sent, messageId: 'second' };
    if (replaced) act(() => reopened.result.current.setQuoteDraft(next));
    act(() => accept(sent));
    expect(reopened.result.current.quoteDraft).toBe(replaced ? next : null);
  });

  it.each(['standard', 'topic'] as const)('replaces the automatic mention after reopening a quoted %s thread draft', async chatMode => {
    const rootId = '40000000-0000-4000-8000-000000000211';
    const replyId = '40000000-0000-4000-8000-000000000212';
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, chatMode, messages: [] }) });
    mocks.thread.mockResolvedValue({ ok: true, hasMore: false,
      root: msg({ id: rootId, authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: 'Question' }),
      replies: [msg({ id: replyId, threadRootId: rootId, sequence: 2, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: 'Answer' })] });
    const open = async () => {
      mocks.locationSearch = `?messageId=${replyId}&threadRootId=${rootId}`;
      const view = renderView();
      const panel = await screen.findByRole('complementary');
      await within(panel).findAllByText('Answer');
      const quote = (id: string) => fireEvent.click(within(panel.querySelector<HTMLElement>(`[data-bot-group-message-id="${id}"]`)!)
        .getByRole('button', { name: 'bots.groupChat.server.quoteReply' }));
      return { view, quote, input: within(panel).getByRole('textbox') as HTMLTextAreaElement };
    };
    const first = await open();
    first.quote(replyId);
    fireEvent.change(first.input, { target: { value: '@小满 Continue' } });
    first.view.unmount();
    const reopened = await open();
    expect(reopened.input.value).toBe('@小满 Continue');
    reopened.quote(rootId);
    expect(reopened.input.value).toBe('@咪咪 Continue');
    fireEvent.keyDown(reopened.input, { key: 'Enter' });
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledWith(expect.objectContaining({
      rootId, quote: { messageId: rootId }, mentions: { all: false, botIds: ['mimi'] },
    })));
  });

  it.each(['standard', 'topic'] as const)('quotes a consecutive reply and retries in the same %s thread', async chatMode => {
    const rootId = '40000000-0000-4000-8000-000000000201';
    const replyId = '40000000-0000-4000-8000-000000000203';
    const answer = { authorKind: 'bot' as const, authorBotId: 'xiaoman', authorName: '小满', threadRootId: rootId };
    mocks.locationSearch = `?messageId=${replyId}&threadRootId=${rootId}`;
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, chatMode, messages: [] }) });
    mocks.thread.mockResolvedValue({ ok: true, hasMore: false, root: msg({ id: rootId, content: 'Question' }),
      replies: [msg({ ...answer, id: 'first', sequence: 2, content: 'First reply' }),
        msg({ ...answer, id: replyId, sequence: 3, content: 'Second reply' })] });
    mocks.reply.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_FAILED' });
    renderView();
    const panel = await screen.findByRole('complementary');
    await within(panel).findByText('Second reply');
    const row = panel.querySelector<HTMLElement>(`[data-bot-group-message-id="${replyId}"]`)!;
    fireEvent.click(within(row).getByRole('button', { name: 'bots.groupChat.server.quoteReply' }));
    const input = within(panel).getByRole('textbox') as HTMLTextAreaElement;
    expect(input.value).toBe('@小满 ');
    expect(within(panel).getByTestId('bot-group-quote-preview').textContent).toContain('Second reply');
    fireEvent.change(input, { target: { value: '@咪咪 Continue' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(input.value).toBe('@咪咪 Continue'));
    expect(mocks.reply.mock.calls[0][0]).toMatchObject({ rootId, quote: { messageId: replyId }, mentions: { botIds: ['mimi'] } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(2));
    expect(mocks.reply.mock.calls[1][0]).toEqual(mocks.reply.mock.calls[0][0]);
    await waitFor(() => expect(within(panel).queryByTestId('bot-group-quote-preview')).toBeNull());
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    expect(mocks.shareToMain).not.toHaveBeenCalled();
  });

  it('uses the configured send shortcut in the topic opened from the group page', async () => {
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, 'modifier-enter');
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
      serverBacked: true, messages: [msg({ id: 'u1', content: 'Topic root' })],
    }) });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = await screen.findByRole('complementary');
    const input = await within(panel).findByRole('textbox');
    fireEvent.change(input, { target: { value: 'topic draft' } });
    const newline = createEvent.keyDown(input, { key: 'Enter' });
    fireEvent(input, newline);
    expect(newline.defaultPrevented).toBe(false);
    expect(mocks.reply).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(1));
    expect(mocks.reply.mock.calls[0][0].text).toBe('topic draft');
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['7. ', '8. ', 'ol'],
    ['- ', '- ', 'ul'],
  ])('recognizes %j, continues the list, and sends its original Markdown', async (prefix, next, tag) => {
    const user = userEvent.setup();
    renderView();
    await user.type(await screen.findByRole('textbox'), prefix);
    const input = screen.getByRole('textbox');
    expect(document.activeElement).toBe(input);
    expect(input.querySelectorAll(`${tag} > li`)).toHaveLength(1);

    fireEvent.paste(input, { clipboardData: { items: [], getData: () => '第一项' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(input.querySelectorAll(`${tag} > li`)).toHaveLength(2);
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();

    fireEvent.paste(input, { clipboardData: { items: [], getData: () => '第二项' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => '列表之后' } });
    expect(Array.from(input.querySelectorAll(`${tag} > li`), item => item.textContent)).toEqual(['第一项', '第二项']);
    expect(input.querySelector(':scope > p')?.textContent).toBe('列表之后');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage.mock.calls[0]?.[0].text)
      .toBe(`${prefix}第一项\n${next}第二项\n列表之后`));
  });

  it.each([
    ['ol', '7. ', '8. ', '8'],
    ['ul', '- ', '- ', null],
  ])('copies complete %s items as Markdown, but leaves partial text unmarked', async (tag, first, second, start) => {
    const draft = `${first}first item\n${second}second item`;
    saveDraft(botGroupAttachmentScope('g1'), { attachments: [], text: botGroupDraftDoc(draft) });
    renderView();
    const input = await screen.findByRole('textbox') as HTMLElement & { editor: Editor };
    const [firstText, secondText] = Array.from(input.querySelectorAll(`${tag} > li > p`), p => p.firstChild!);
    const { editor } = input;
    const firstFrom = editor.view.posAtDOM(firstText, 0);
    const secondFrom = editor.view.posAtDOM(secondText, 0);
    const firstTo = firstFrom + 'first item'.length;
    const secondTo = secondFrom + 'second item'.length;
    function select(from: number, to: number) {
      act(() => {
        input.focus();
        editor.commands.setTextSelection({ from, to });
      });
    }
    function copy(from: number, to: number) {
      select(from, to);
      const formats = new Map<string, string>();
      fireEvent.copy(input, {
        clipboardData: { clearData: () => formats.clear(), getData: (type: string) => formats.get(type) ?? '', setData: (type: string, text: string) => formats.set(type, text) },
      });
      return formats.get('text/plain');
    }
    const paste = (text: string | undefined) => fireEvent.paste(input, {
      clipboardData: { items: [], getData: (type: string) => type === 'text/plain' ? text : '' },
    });

    const copiedFirst = copy(firstFrom, firstTo);
    expect(copiedFirst).toBe(`${first}first item`);
    paste(copiedFirst);
    expect(Array.from(input.querySelectorAll(`${tag} > li`), item => item.textContent)).toEqual(['first item', 'second item']);
    expect(copy(firstFrom, firstTo - 1)).toBe('first ite');
    expect(copy(firstFrom + 6, firstTo)).toBe('item');
    expect(copy(firstFrom, secondFrom)).toBe(`${first}first item\n`);
    expect(copy(firstFrom + 6, secondTo)).toBe(`item\n${second}second item`);
    expect(copy(firstFrom, secondTo - 1)).toBe(`${first}first item\nsecond ite`);
    expect(copy(firstFrom, secondTo)).toBe(draft);
    const copied = copy(secondFrom, secondTo);
    expect(copied).toBe(`${second}second item`);

    select(firstFrom, secondTo);
    paste(copied);
    expect(Array.from(input.querySelectorAll(`${tag} > li`), item => item.textContent)).toEqual(['second item']);
    expect(input.querySelector(tag)?.getAttribute('start')).toBe(start);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage.mock.calls[0]?.[0].text).toBe(copied));
  });

  it.each(['hard breaks', 'folded chip'])('roundtrips an indented list continuation from %s', async (kind) => {
    const pasted = kind === 'hard breaks' ? 'first\n\nsecond' : 'first\n\n' + 'continued\n'.repeat(22) + 'last';
    const draft = `9. before\n10. ${pasted.replace(/\n/g, '\n    ')}`;
    saveDraft(botGroupAttachmentScope('g1'), { attachments: [], text: botGroupDraftDoc('9. before\n10. ') });
    const view = renderView();
    const input = await screen.findByRole('textbox') as HTMLElement & { editor: Editor };
    const editor = input.editor;
    const item = input.querySelector('ol > li:nth-child(2) > p')!;
    const paste = (text: string) => fireEvent.paste(input, { clipboardData: { items: [], getData: () => text } });
    act(() => {
      input.focus();
      editor.commands.setTextSelection(editor.view.posAtDOM(item, 0));
    });
    paste(pasted);
    expect(Boolean(input.querySelector('[data-pasted-text-chip]'))).toBe(kind === 'folded chip');
    if (kind === 'hard breaks') {
      const paragraph = input.querySelector('ol > li:nth-child(2) > p')!;
      act(() => {
        editor.commands.setTextSelection({
          from: editor.view.posAtDOM(paragraph.firstChild!, 1),
          to: editor.view.posAtDOM(paragraph.lastChild!, 3),
        });
      });
      const partial = new Map<string, string>();
      fireEvent.copy(input, {
        clipboardData: { clearData: () => partial.clear(), getData: (type: string) => partial.get(type) ?? '', setData: (type: string, text: string) => partial.set(type, text) },
      });
      expect(partial.get('text/plain')).toBe('irst\n\nsec');
    }
    act(() => { editor.commands.selectAll(); });
    const formats = new Map<string, string>();
    fireEvent.copy(input, {
      clipboardData: { clearData: () => formats.clear(), getData: (type: string) => formats.get(type) ?? '', setData: (type: string, text: string) => formats.set(type, text) },
    });
    expect(formats.get('text/plain')).toBe(draft);
    paste(formats.get('text/plain')!);
    expect(input.querySelectorAll('ol > li')).toHaveLength(2);
    expect(input.querySelectorAll('ol > li:nth-child(2) br')).toHaveLength(pasted.split('\n').length - 1);
    view.unmount();
    saveDraft(botGroupAttachmentScope('g1'), { attachments: [], text: botGroupDraftDoc(draft) });
    renderView();
    const restored = await screen.findByRole('textbox');
    expect(restored.querySelectorAll('ol > li:nth-child(2) br')).toHaveLength(pasted.split('\n').length - 1);
    fireEvent.keyDown(restored, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage.mock.calls[0]?.[0].text).toBe(draft));
  });

  it('keeps the picked namesake when typing a list after a hard break', async () => {
    const user = userEvent.setup();
    const members = ['picked', 'other'].map(botId => ({ ...detail().members[0]!, botId, name: 'Ann' }));
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members }) });
    renderView();
    await user.type(await screen.findByRole('textbox'), '- ');
    const input = screen.getByRole('textbox') as HTMLElement & { editor: Editor };
    const newline = () => fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    const paste = (text: string) => fireEvent.paste(input, { clipboardData: { items: [], getData: () => text } });
    newline();
    paste('@');
    fireEvent.click((await screen.findAllByRole('option', { name: /Ann/ }))[0]!);
    newline();
    paste('-');
    act(() => {
      const { view, state } = input.editor;
      const { from, to } = state.selection;
      view.someProp('handleTextInput', handler =>
        handler(view, from, to, ' ', () => state.tr.insertText(' ', from, to)));
    });
    paste('first');
    expect(input.querySelector('ul > li')?.textContent).toBe('first');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage.mock.calls[0]?.[0]).toMatchObject({
      text: '@Ann \n- first',
      mentions: { all: false, botIds: ['picked'] },
    }));
  });

  it.each([false, true])('keeps the picked namesake when earlier list items are renumbered (topic %s)', async (inTopic) => {
    const user = userEvent.setup();
    const members = [
      { ...detail().members[0]!, botId: 'picked', name: 'Ann' },
      { ...detail().members[1]!, botId: 'other', name: 'Ann' },
    ];
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
      members, serverBacked: inTopic, messages: inTopic ? [msg({ id: 'u1', content: 'Topic root' })] : [],
    }) });
    renderView();
    if (inTopic) fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const scope = inTopic ? within(await screen.findByRole('complementary')) : screen;
    await user.type(await scope.findByRole('textbox'), '8. ');
    const input = scope.getByRole('textbox') as HTMLElement & { editor: Editor };
    const paste = (text: string) => fireEvent.paste(input, { clipboardData: { items: [], getData: () => text } });
    const nextItem = () => fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    paste('first');
    nextItem();
    paste('@');
    fireEvent.click((await scope.findAllByRole('option', { name: /Ann/ }))[0]!);
    nextItem();
    paste('last');
    const first = input.querySelector('ol > li > p')!.firstChild!;
    act(() => { input.editor.commands.setTextSelection(input.editor.view.posAtDOM(first, 'first'.length)); });
    nextItem();
    expect(Array.from(input.querySelectorAll('ol > li'), item => item.textContent)).toEqual(['first', '', '@Ann ', 'last']);
    fireEvent.keyDown(input, { key: 'Enter' });
    const sender = inTopic ? mocks.reply : mocks.sendBotGroupMessage;
    await waitFor(() => expect(sender.mock.calls[0]?.[0]).toMatchObject({
      text: '8. first\n9. \n10. @Ann \n11. last',
      mentions: { all: false, botIds: ['picked'] },
    }));
  });

  it.each([
    ['long', 'line\n'.repeat(23) + 'last'],
    ['short', 'short text'],
  ])('tells why a %s paste past the topic reply limit does not fit', async (_kind, pasted) => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
      serverBacked: true, messages: [msg({ id: 'u1', content: 'Topic root' })],
    }) });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const input = await within(await screen.findByRole('complementary')).findByRole('textbox') as HTMLTextAreaElement;
    const draft = 'x'.repeat(BOT_GROUP_MESSAGE_MAX_CHARS);
    fireEvent.change(input, { target: { value: draft } });
    input.setSelectionRange(0, 3);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => 'a\r\nb' } });
    expect(mocks.toastWarning).not.toHaveBeenCalled();
    input.setSelectionRange(draft.length, draft.length);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => pasted } });
    expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.composer.tooLong');
    expect(input.value).toBe(draft);
    expect(document.querySelector('[data-pasted-text-chip]')).toBeNull();
  });

  it('tells why a paste past the topic reply limit does not fit once the reply holds a folded paste', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
      serverBacked: true, messages: [msg({ id: 'u1', content: 'Topic root' })],
    }) });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = await screen.findByRole('complementary');
    const folded = 'line\n'.repeat(23) + 'last';
    fireEvent.paste(await within(panel).findByRole('textbox'), { clipboardData: { items: [], getData: () => folded } });
    await waitFor(() => expect(panel.querySelector('[data-pasted-text-chip]')).not.toBeNull());
    const editor = within(panel).getByRole('textbox');
    const before = editor.textContent;
    fireEvent.paste(editor, { clipboardData: { items: [], getData: () => 'x'.repeat(BOT_GROUP_MESSAGE_MAX_CHARS) } });
    expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.composer.tooLong');
    expect(editor.textContent).toBe(before);
  });

  it('keeps a newline after a folded paste until the configured send shortcut', async () => {
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, 'modifier-enter');
    renderView();
    const input = await screen.findByRole('textbox');
    const text = Array.from({ length: 24 }, (_, i) => `line ${i}`).join('\n');
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => text } });
    await waitFor(() => expect(document.querySelector('[data-pasted-text-chip]')).not.toBeNull());
    const editor = screen.getByRole('textbox');
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    fireEvent.paste(editor, { clipboardData: { items: [], getData: () => 'after newline' } });
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0].text).toBe(`${text}\nafter newline`);
  });

  it('in smart mode treats a single-line folded paste chip as single-line and visible multiline text as multiline', async () => {
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, 'smart');
    renderView();
    const input = await screen.findByRole('textbox');
    const folded = Array.from({ length: 24 }, (_, i) => `line ${i}`).join('\n');
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => folded } });
    await waitFor(() => expect(document.querySelector('[data-pasted-text-chip]')).not.toBeNull());

    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0].text).toBe(folded);

    const multiline = 'first visible line\nsecond visible line';
    const editorAfterSend = screen.getByRole('textbox');
    fireEvent.paste(editorAfterSend, { clipboardData: { items: [], getData: () => multiline } });
    fireEvent.keyDown(editorAfterSend, { key: 'Enter' });
    expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(editorAfterSend, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(2));
    expect(mocks.sendBotGroupMessage.mock.calls[1][0].text).toBe(multiline);
  });

  it('sends with Enter, parses mentions, and re-reads after main accepts', async () => {
    renderView();
    const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '@咪咪 规划一下', selectionStart: 8 } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    const [input0] = mocks.sendBotGroupMessage.mock.calls[0] as [Record<string, unknown>];
    expect(input0).toMatchObject({
      groupId: 'g1',
      text: '@咪咪 规划一下',
      mentions: { all: false, botIds: ['mimi'] },
    });
    expect(typeof input0.clientId).toBe('string');
    expect(input.value).toBe('');
    await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(2));
  });

  it('folds a long paste and sends every line through the real group outbox', async () => {
    renderView();
    const input = await screen.findByRole('textbox');
    const text = Array.from({ length: 24 }, (_, i) => `log ${i}`).join('\n');
    fireEvent.paste(input, { clipboardData: { items: [], getData: (type: string) => type === 'text/plain' ? text : '' } });
    await waitFor(() => expect(document.querySelector('[data-pasted-text-chip]')).not.toBeNull());
    expect(screen.getByRole('textbox').textContent).not.toContain('log 23');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0].text).toBe(text);
  });

  it('keeps short pasted text in the native group input', async () => {
    renderView();
    const input = await screen.findByRole('textbox');
    const event = createEvent.paste(input, { clipboardData: { items: [], getData: () => 'short text' } });
    fireEvent(input, event);
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('[data-pasted-text-chip]')).toBeNull();
  });

  it.each([2, 3])('keeps a long paste on the selected blank line (end=%i)', async (end) => {
    renderView();
    const input = await screen.findByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'a\n\nb' } });
    input.setSelectionRange(2, end);
    const text = 'line\n'.repeat(23) + 'last';
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => text } });
    await waitFor(() => expect(document.querySelector('[data-pasted-text-chip]')).not.toBeNull());
    const editor = screen.getByRole('textbox');
    fireEvent.paste(editor, { clipboardData: { items: [], getData: () => '!' } });
    fireEvent.keyDown(editor, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0].text).toBe('a\n' + text + '!' + (end === 2 ? '\nb' : 'b'));
  });

  it('replaces a partial mention at the end of a restored long draft', async () => {
    const body = 'line\n'.repeat(23) + 'last';
    saveDraft(botGroupAttachmentScope('g1'), { attachments: [], text: botGroupDraftDoc(body + ' @ast') });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
      members: [{ ...detail().members[0]!, name: 'Aster' }, detail().members[1]!],
    }) });
    renderView();
    await waitFor(() => expect(document.querySelector('[data-pasted-text-chip]')).not.toBeNull());
    const input = screen.getByRole('textbox') as HTMLElement & { editor: Editor };
    act(() => {
      input.editor.commands.setTextSelection(input.editor.state.doc.content.size - 1);
      input.focus();
    });
    fireEvent.click(await screen.findByRole('option', { name: 'Aster' }));
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => 'please' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0]).toMatchObject({
      text: body + ' @Aster please',
      mentions: { botIds: [detail().members[0]!.botId] },
    });
  });

  it.each(['before', 'after', 'replace', 'delete', 'move'])('keeps only picks in the same recovered paste chip (%s)', async (operation) => {
    const filler = 'line\n'.repeat(23) + 'last';
    const draft = operation === 'before' ? `@Ann\n${filler}` : `${filler} @Ann`;
    const picked = { ...detail().members[0]!, botId: 'picked', name: 'Ann' };
    const namesake = { ...detail().members[1]!, botId: 'other', name: 'Ann' };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members: [picked, namesake] }) });
    saveDraft(botGroupAttachmentScope('g1'), {
      attachments: [],
      text: botGroupDraftDoc(draft),
      botGroupMentions: [{ botId: picked.botId, label: 'Ann', start: draft.indexOf('@') }],
    });
    renderView();
    const input = await screen.findByRole('textbox') as HTMLElement & { editor: Editor };
    const { editor } = input;
    expect(input.querySelector('[data-pasted-text-chip]')?.getAttribute('data-pasted-text')).toBe(draft);
    act(() => {
      input.focus();
      if (operation === 'replace') editor.commands.setNodeSelection(1);
      else editor.commands.setTextSelection(operation === 'before' ? 1 : 2);
    });
    const pasted = operation === 'replace' ? draft
      : operation === 'before' ? 'intro\n'
      : operation === 'delete' ? ' @Ann stays' : ' suffix';
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => pasted } });
    if (operation === 'move' || operation === 'delete') {
      act(() => {
        const chip = editor.state.doc.nodeAt(1)!;
        const tr = editor.state.tr.delete(1, 1 + chip.nodeSize);
        editor.view.dispatch(operation === 'move' ? tr.insert(tr.doc.content.size - 1, chip) : tr);
      });
    }
    if (operation === 'delete') {
      expect(input.querySelector('[data-pasted-text-chip]')).toBeNull();
      expect(input.textContent).toBe(pasted);
    }
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    if (operation !== 'before' && operation !== 'after') {
      expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.errors.mentionAmbiguous:Ann');
      expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(mocks.sendBotGroupMessage.mock.calls[0]?.[0]).toMatchObject({
        text: operation === 'before' ? pasted + draft : draft + pasted,
        mentions: { all: false, botIds: [picked.botId] },
      }));
    }
  });

  it('opens the full text from a long human message without folding bot answers', async () => {
    const text = Array.from({ length: 24 }, (_, i) => `line ${i}`).join('\n');
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
      msg({ id: 'long-human', authorKind: 'user', authorBotId: null, content: text }),
      msg({ id: 'long-bot', sequence: 2, authorKind: 'bot', authorBotId: 'mimi', content: text }),
    ] }) });
    renderView();
    const chip = await screen.findByText('newChat.pastedText.chipLabel');
    fireEvent.click(chip);
    const preview = await screen.findByRole('textbox', { name: 'newChat.pastedText.previewTitle' });
    expect((preview as HTMLTextAreaElement).value).toBe(text);
    expect((preview as HTMLTextAreaElement).readOnly).toBe(true);
    expect(document.querySelector('[data-bot-group-message-id="long-bot"]')?.textContent).toContain('line 23');
  });

  it('restores a title-only topic draft when returning to the group', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, chatMode: 'topic', topicPostPermission: 'all' }) });
    const view = renderView();
    fireEvent.click(await screen.findByTestId('bot-group-new-topic-button'));
    fireEvent.change(screen.getByTestId('bot-group-topic-title-input'), { target: { value: 'Draft headline' } });
    view.unmount();
    expect(getDraftPresence(botGroupAttachmentScope('g1'))).toBe(true);
    renderView();
    fireEvent.click(await screen.findByTestId('bot-group-new-topic-button'));
    expect((screen.getByTestId('bot-group-topic-title-input') as HTMLInputElement).value).toBe('Draft headline');
  });

  it('keeps the committed 80-code-point title through composition, draft restore and send', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, chatMode: 'topic', topicPostPermission: 'all' }) });
    const view = renderView();
    fireEvent.click(await screen.findByTestId('bot-group-new-topic-button'));
    const input = screen.getByTestId('bot-group-topic-title-input') as HTMLInputElement;
    expect(input.hasAttribute('maxlength')).toBe(false);
    const prefix = '🚀'.repeat(40) + 'a'.repeat(39);
    fireEvent.change(input, { target: { value: prefix } });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: prefix + 'zhong' } });
    expect(input.value).toBe(prefix + 'zhong');
    fireEvent.compositionEnd(input, { target: { value: prefix + '中文' } });
    expect(input.value).toBe(prefix + '中');
    view.unmount();
    renderView();
    fireEvent.click(await screen.findByTestId('bot-group-new-topic-button'));
    expect((screen.getByTestId('bot-group-topic-title-input') as HTMLInputElement).value).toBe(prefix + '中');
    fireEvent.change(screen.getAllByRole('textbox').at(-1)!, { target: { value: 'body' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledWith(expect.objectContaining({ title: prefix + '中', text: 'body' })));
  });

  it('keeps surrounding text and restores the complete folded draft', async () => {
    const view = renderView();
    const input = await screen.findByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'before  after' } });
    input.setSelectionRange(7, 7);
    const text = 'x'.repeat(4000);
    fireEvent.paste(input, { clipboardData: { items: [], getData: () => text } });
    await waitFor(() => expect(document.querySelector('[data-pasted-text-chip]')).not.toBeNull());
    expect(screen.getByRole('textbox').textContent).toContain('before ');
    expect(screen.getByRole('textbox').textContent).toContain(' after');
    view.unmount();
    expect(JSON.stringify(getDraft(botGroupAttachmentScope('g1'))?.text)).toContain(`before ${text} after`);
    renderView();
    const restored = await screen.findByRole('textbox');
    fireEvent.keyDown(restored, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0][0].text).toBe(`before ${text} after`);
  });

  it('keeps the folded input keyboard-accessible while dictating', async () => {
    const text = 'line\n'.repeat(23) + 'last';
    saveDraft(botGroupAttachmentScope('g1'), { attachments: [], text: botGroupDraftDoc(text) });
    const view = renderView();
    await waitFor(() => expect(document.querySelector('[data-pasted-text-chip]')).not.toBeNull());
    const input = screen.getByRole('textbox');
    act(() => input.focus());
    try {
      mocks.voiceBusy = true;
      await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
      await waitFor(() => expect(input.getAttribute('contenteditable')).toBe('false'));
      expect(input.tabIndex).toBe(0);
      expect(document.activeElement).toBe(input);
      await userEvent.setup().keyboard('{Enter}');
      expect(mocks.stopVoice).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      mocks.voiceBusy = false;
      mocks.stopVoice.mockClear();
    }
  });

  it.each([
    ['@所有人 帮忙', []],
    ['@所有人 @张三 帮忙', ['zhang']],
  ] as const)('explains a people-only broadcast for %s after enabling both broadcasts without reopening the group', async (value, botIds) => {
    const labels = new Map(Object.entries(zhCN.bots.groupChat.mention).map(([key, label]) => [`bots.groupChat.mention.${key}`, label]));
    const original = mocks.t;
    const translate = vi.spyOn(mocks, 't').mockImplementation((key, options) => labels.get(key) ?? original(key, options));
    onTestFinished(() => { translate.mockRestore(); });
    const buddy = { ...detail().members[0]!, actorKind: 'bot' as const };
    const group = detail({
      serverBacked: true, assistantEnabled: true, supportsMentionAudiences: true, supportsMemberMentionAll: true,
      allowMemberMentionAll: false, allowMentionAllBots: false, messages: [],
      members: [
        { ...buddy, botId: 'self', name: '群主', actorKind: 'human', isSelf: true, role: 'owner' },
        ...(botIds.length ? [{ ...buddy, botId: 'zhang', name: '张三', actorKind: 'human' as const, isOwned: false }] : []),
        { ...buddy, botId: 'assistant', name: 'Cindy', assistant: true },
        ...Array.from({ length: 6 }, (_, index) => ({ ...buddy, botId: `bot-${index}`, name: `伙伴${index}` })),
      ],
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    renderView();
    const input = await screen.findByRole('textbox');
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '@', selectionStart: 1 } });
    await screen.findByRole('option', { name: /所有人/ });
    expect(screen.queryByRole('option', { name: /所有伙伴/ })).toBeNull();
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...group, allowMemberMentionAll: true, allowMentionAllBots: true } });
    act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'updated' })));
    await screen.findByRole('option', { name: /所有伙伴/ });
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledOnce());
    expect(lastSend().mentions).toEqual({ all: true, botIds });
    expect(mocks.toastInfo).toHaveBeenCalledExactlyOnceWith('@所有人 只提醒真人。要唤醒所有伙伴，请用 @所有伙伴。', expect.anything());
  });

  it.each([
    ['@bots 帮忙', { all: false, allBots: true, botIds: [] }, 0],
    ['@咪咪 帮忙', { all: false, botIds: ['mimi'] }, 0],
    ['@所有人 @咪咪 帮忙', { all: true, botIds: ['mimi'] }, 0],
    ['@所有人 @bots 帮忙', { all: true, allBots: true, botIds: [] }, 0],
    ['@所有人 帮忙', { all: true, botIds: [] }, 1],
    ['@张三 帮忙', { all: false, botIds: ['zhang'] }, 0],
    ['@所有人 @张三 帮忙', { all: true, botIds: ['zhang'] }, 1],
    ['@所有人 @张三 @咪咪 帮忙', { all: true, botIds: ['zhang', 'mimi'] }, 0],
  ] as const)('only explains people-only broadcasts in thread replies for %s', async (value, mentions, notices) => {
    const group = detail({
      serverBacked: true, supportsMentionAudiences: true, allowMentionAllBots: true,
      members: [
        ...detail().members,
        { ...detail().members[0]!, botId: 'zhang', name: '张三', actorKind: 'human', isOwned: false },
      ],
    });
    render(<Tooltip.Provider><ChatThreadPanel group={group} rootId="u1" onClose={vi.fn()} /></Tooltip.Provider>);
    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
    expect(mocks.reply.mock.calls[0]![0].mentions).toEqual(mentions);
    expect(mocks.toastInfo).toHaveBeenCalledTimes(notices);
  });

  it('lists local buddies before Everyone with recent speaker first and inserts the chosen buddy', async () => {
    const members = detail().members.map(member => ({ ...member, actorKind: 'bot' as const }));
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members }) });
    renderView();
    const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '查一下 @', selectionStart: 5 } });
    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      '小满bots.groupChat.mention.myBuddyTag',
      '咪咪bots.groupChat.mention.myBuddyTag',
      'bots.groupChat.mention.allbots.groupChat.mention.allHint',
    ]);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('查一下 @咪咪 ');
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
  });

  it('prioritizes group Cindy and own Cindy ahead of other peers Cindys on @cin and recommends main topic subjects', async () => {
    const members = [
      { botId: 'self', actorId: 'self', actorKind: 'human' as const, isSelf: true, role: 'owner' as const, name: 'Chris', avatar: '', avatarColor: '', status: 'active' as const },
      { botId: 'alice', actorId: 'alice', actorKind: 'human' as const, role: 'member' as const, name: '王明', avatar: '', avatarColor: '', status: 'active' as const },
      { botId: 'peer-1', actorId: 'peer-1', actorKind: 'bot' as const, isOwned: false, ownerName: 'Ann', displayName: 'Cindy', name: 'Cindy (Ann)', avatar: '', avatarColor: '', status: 'active' as const },
      { botId: 'peer-2', actorId: 'peer-2', actorKind: 'bot' as const, isOwned: false, ownerName: 'Bob', displayName: 'Cindy', name: 'Cindy (Bob)', avatar: '', avatarColor: '', status: 'active' as const },
      { botId: 'mine', actorId: 'mine', actorKind: 'bot' as const, isOwned: true, ownerName: 'Chris', displayName: 'Cindy', name: 'Chris的Cindy', avatar: '', avatarColor: '', status: 'active' as const },
      { botId: 'cindy', actorId: 'cindy', actorKind: 'bot' as const, assistant: true, name: 'Cindy', avatar: '', avatarColor: '', status: 'active' as const },
    ];
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        serverBacked: true,
        assistantEnabled: true,
        topic: '和王明评审本周计划',
        members,
        messages: [msg({ id: 'm1', authorKind: 'user', authorBotId: 'self', isSelf: true, content: '开始讨论' })],
      }),
    });
    renderView();
    const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '@', selectionStart: 1 } });
    const initialOptions = await screen.findAllByRole('option');
    expect(initialOptions[0]?.textContent).toBe('王明bots.groupChat.mention.recentHint');
    const listbox = screen.getByRole('listbox');
    listbox.scrollTop = 120;
    fireEvent.change(input, { target: { value: '@cin', selectionStart: 4 } });
    const filtered = await screen.findAllByRole('option');
    expect(filtered.map(option => option.textContent)).toEqual([
      'Cindybots.groupChat.mention.groupBuddyTag',
      'Chris的Cindybots.groupChat.mention.myBuddyTag',
      'Cindy (Ann)bots.groupChat.server.settings.teammateTag',
      'Cindy (Bob)bots.groupChat.server.settings.teammateTag',
    ]);
    expect(listbox.scrollTop).toBe(0);
  });

  it.each([false, true])('picks a member by name during IME composition (topic %s)', async inTopic => {
    const members = [
      { ...detail().members[0]!, name: 'Cindy' },
      { ...detail().members[1]!, name: '小满' },
    ];
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: inTopic, members }) });
    renderView();
    if (inTopic) {
      fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    }
    const scope = inTopic ? within(await screen.findByRole('complementary')) : screen;
    const input = (await scope.findByRole('textbox')) as HTMLTextAreaElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '请 @', selectionStart: 3 } });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '请 @ci', selectionStart: 5 } });
    const option = await scope.findByRole('option', { name: 'Cindy' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('请 @ci');
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    expect(mocks.reply).not.toHaveBeenCalled();

    fireEvent.click(option);
    fireEvent.compositionEnd(input, { data: '词' });
    fireEvent.change(input, { target: { value: '请 @词', selectionStart: 4 } });
    await waitFor(() => expect(input.value).toBe('请 @Cindy '));
    expect(document.activeElement).toBe(input);
    expect(scope.queryByRole('listbox')).toBeNull();
  });

  it('keeps a selected target and its draft across roster removal and a rejected retry', async () => {
    const namesakes = [
      { ...detail().members[0]!, botId: 'picked', name: 'Ann' },
      { ...detail().members[1]!, botId: 'other', name: 'Ann' },
    ];
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members: namesakes }) });
    mocks.sendBotGroupMessage.mockResolvedValue({ ok: false, errorCode: 'MENTION_UNAVAILABLE', message: '' });
    renderView();
    const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '@', selectionStart: 1 } });
    const options = await screen.findAllByRole('option');
    fireEvent.click(options[1]!);
    expect(input.value).toBe('@Ann ');
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members: namesakes.slice(1) }) });
    act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(2));
    for (let attempt = 1; attempt <= 2; attempt++) {
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(attempt));
      await waitFor(() => expect(input.value).toBe('@Ann '));
      expect(mocks.sendBotGroupMessage.mock.calls.at(-1)![0].mentions).toEqual({ all: false, botIds: ['picked'] });
    }
    expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.errors.mentionUnavailable');
    const originalClientId = mocks.sendBotGroupMessage.mock.calls[0]![0].clientId;
    expect(mocks.sendBotGroupMessage.mock.calls[1]![0].clientId).toBe(originalClientId);
    fireEvent.change(input, { target: { value: '@', selectionStart: 1 } });
    const remaining = await screen.findAllByRole('option');
    fireEvent.click(remaining[1]!);
    mocks.sendBotGroupMessage.mockResolvedValue({ ok: true, messageId: 'accepted' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(3));
    expect(mocks.sendBotGroupMessage.mock.calls.at(-1)![0].mentions).toEqual({ all: false, botIds: ['other'] });
    expect(mocks.sendBotGroupMessage.mock.calls.at(-1)![0].clientId).not.toBe(originalClientId);
  });

  it('drops a deleted selected mention before a namesake is manually mentioned again', async () => {
    const namesakes = [
      { ...detail().members[0]!, botId: 'picked', name: 'Ann' },
      { ...detail().members[1]!, botId: 'other', name: 'Ann' },
    ];
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members: namesakes }) });
    renderView();
    const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '@', selectionStart: 1 } });
    fireEvent.click((await screen.findAllByRole('option'))[1]!);
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members: namesakes.slice(1) }) });
    act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(2));
    fireEvent.change(input, { target: { value: 'hello', selectionStart: 5 } });
    fireEvent.change(input, { target: { value: '@Ann hello', selectionStart: 10 } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0]![0].mentions).toEqual({ all: false, botIds: ['other'] });
  });

  it('holds a typed name that two members share until one is picked from the list', async () => {
    const namesakes = [
      { ...detail().members[0]!, botId: 'picked', name: 'Ann' },
      { ...detail().members[1]!, botId: 'other', name: 'Ann' },
    ];
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members: namesakes }) });
    mocks.sendBotGroupMessage.mockResolvedValue({ ok: true, messageId: 'accepted' });
    renderView();
    const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '@Ann hello', selectionStart: 10 } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.errors.mentionAmbiguous:Ann');
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    expect(input.value).toBe('@Ann hello');
    fireEvent.change(input, { target: { value: '@', selectionStart: 1 } });
    fireEvent.click((await screen.findAllByRole('option'))[2]!);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0]![0].mentions).toEqual({ all: false, botIds: ['other'] });
  });

  it.each(['picked', 'manual'])('removes only the %s token identity when same-name mentions coexist', async removed => {
    const namesakes = [
      { ...detail().members[0]!, botId: 'picked', name: 'Ann' },
      { ...detail().members[1]!, botId: 'other', name: 'Ann' },
    ];
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members: namesakes }) });
    mocks.sendBotGroupMessage.mockResolvedValue({ ok: false, errorCode: 'MENTION_UNAVAILABLE' });
    renderView();
    const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '  @', selectionStart: 3 } });
    fireEvent.click((await screen.findAllByRole('option'))[1]!);
    fireEvent.change(input, { target: { value: '  @Ann @Ann', selectionStart: 11 } });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ members: namesakes.slice(1) }) });
    act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(2));
    input.setSelectionRange(removed === 'picked' ? 2 : 6, removed === 'picked' ? 7 : 11);
    fireEvent.select(input);
    fireEvent.change(input, { target: { value: '  @Ann', selectionStart: removed === 'picked' ? 2 : 6 } });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(mocks.sendBotGroupMessage.mock.calls[0]![0].mentions).toEqual({ all: false, botIds: [removed === 'picked' ? 'other' : 'picked'] });
  });

  describe('while the timeline loads', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => { resolve = done; });
      return { promise, resolve };
    }
    async function listGroups(groups: BotGroupDetail[]) {
      resetBotGroupStoreForTests();
      window.electronAPI.maker.listBotGroups = vi.fn(async () => ({ ok: true as const, groups }));
      refreshBotGroups();
      await waitFor(() => expect(getBotGroupListSnapshot().loaded).toBe(true));
    }
    afterEach(() => resetBotGroupStoreForTests());

    function enableGroupPet() {
      mocks.pet.mockReturnValue({ instanceId: 'pet', ghost: { approval: { state: 'approved', revision: 'one' },
        manifest: { name: 'Buddy' } }, pet: { view: 'buddy', width: 48, height: 60, overhang: 12 } });
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      mocks.petEvent.mockClear();
      mocks.mountPet.mockClear();
      mocks.releasePet.mockClear();
      onTestFinished(() => { visibility.mockRestore(); mocks.pet.mockReset(); });
    }

    async function moveAcrossFrame(target: Element) {
      fireEvent.pointerMove(target, { clientX: 50, clientY: 60 });
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    }

    function pointerEvents() {
      return mocks.petEvent.mock.calls.filter(([event]) => event.kind === 'pointer');
    }

    it('hides the pet when the topic field detaches and reuses it on reopening', async () => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, chatMode: 'topic', topicPostPermission: 'all' }) });
      enableGroupPet();
      const view = renderView();
      fireEvent.click(await screen.findByTestId('bot-group-new-topic-button'));
      const frame = await screen.findByTitle('group pet');
      const timeline = screen.getByTestId('bot-group-timeline');
      fireEvent.pointerMove(timeline);
      fireEvent.click(screen.getByTestId('bot-group-topic-composer-close'));
      await moveAcrossFrame(timeline);
      expect(pointerEvents()).toHaveLength(0);
      expect(frame.closest('[inert]')).toBeTruthy();
      expect(screen.queryByTestId('bot-group-topic-title-input')).toBeNull();
      fireEvent.click(screen.getByTestId('bot-group-new-topic-button'));
      await moveAcrossFrame(timeline);
      expect(pointerEvents()).toHaveLength(1);
      expect(screen.getByTitle('group pet')).toBe(frame);
      expect(frame.closest('[inert]')).toBeNull();
      expect(mocks.mountPet).toHaveBeenCalledOnce();
      expect(mocks.releasePet).not.toHaveBeenCalled();
      view.unmount();
      expect(mocks.releasePet).toHaveBeenCalledOnce();
    });

    it('routes pet drops to the current group after switching without remounting', async () => {
      const second = deferred<{ ok: true; group: BotGroupDetail }>();
      mocks.getBotGroup.mockImplementation((id: string) => id === 'g1' ? Promise.resolve({ ok: true, group: detail() }) : second.promise);
      enableGroupPet();
      const view = renderView();
      const frame = await screen.findByTitle('group pet');
      const hit = frame.parentElement!.querySelector('[data-pet-hit]')!;
      const file = diskFile('buddy.csv', 'text/csv');
      const dataTransfer = { types: ['Files'], files: [file], items: [clipboardFileItem(file)], getData: () => '', dropEffect: 'none' };
      fireEvent.dragEnter(screen.getByTestId('bot-group-timeline'), { dataTransfer });
      fireEvent.dragEnter(hit, { dataTransfer });
      fireEvent.dragLeave(screen.getByTestId('bot-group-timeline'), { dataTransfer });
      expect(screen.getByTestId('bot-group-drop-hint')).toBeTruthy();
      fireEvent.dragLeave(hit, { dataTransfer });
      expect(screen.queryByTestId('bot-group-drop-hint')).toBeNull();
      mocks.groupId = 'g2';
      view.rerender(groupView());
      expect(fireEvent.dragOver(hit, { dataTransfer })).toBe(true);
      await act(async () => second.resolve({ ok: true, group: detail({ id: 'g2' }) }));
      await screen.findByRole('textbox');
      fireEvent.dragEnter(hit, { dataTransfer });
      fireEvent.dragOver(hit, { dataTransfer });
      expect(dataTransfer.dropEffect).toBe('copy');
      fireEvent.drop(hit, { dataTransfer });
      expect(screen.queryByTestId('bot-group-drop-hint')).toBeNull();
      expect(await screen.findByText('buddy.csv')).toBeTruthy();
      expect(getDraft(botGroupAttachmentScope('g2'))?.attachments.map(file => file.name)).toEqual(['buddy.csv']);
      expect(getDraft(botGroupAttachmentScope('g1'))?.attachments ?? []).toHaveLength(0);
      expect(mocks.mountPet).toHaveBeenCalledOnce();
      view.unmount();
    });

    it('only forwards pointer movement from the main chat and pet while a thread is open', async () => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
      enableGroupPet();
      const view = renderView();
      const frame = await screen.findByTitle('group pet');
      fireEvent.click(screen.getAllByRole('button', { name: 'bots.groupChat.server.startTopic' })[0]!);
      await moveAcrossFrame(await screen.findByRole('complementary', { name: 'bots.groupChat.server.topic' }));
      expect(pointerEvents()).toHaveLength(0);
      await moveAcrossFrame(screen.getByTestId('bot-group-timeline'));
      expect(pointerEvents()).toHaveLength(1);
      await moveAcrossFrame(frame.parentElement!.querySelector('[data-pet-hit]')!);
      expect(pointerEvents()).toHaveLength(2);
      view.unmount();
    });

    it('keeps the pet mounted while switching groups and reconnects it to the new composer', async () => {
      const second = deferred<{ ok: true; group: BotGroupDetail }>();
      mocks.getBotGroup.mockImplementation((id: string) => id === 'g1' ? Promise.resolve({ ok: true, group: detail() }) : second.promise);
      enableGroupPet();
      const view = renderView();
      const firstInput = await screen.findByRole('textbox');
      const frame = await screen.findByTitle('group pet');
      mocks.groupId = 'g2';
      view.rerender(groupView());
      expect(firstInput.isConnected).toBe(false);
      expect(frame.isConnected).toBe(true);
      expect(frame.closest('[inert]')).toBeTruthy();
      expect(mocks.releasePet).not.toHaveBeenCalled();
      await moveAcrossFrame(frame.closest('[data-pet-bounds]')!);
      expect(pointerEvents()).toHaveLength(0);
      await act(async () => second.resolve({ ok: true, group: detail({ id: 'g2' }) }));
      const secondInput = await screen.findByRole('textbox');
      expect(secondInput).not.toBe(firstInput);
      mocks.petEvent.mockClear();
      fireEvent(secondInput, new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
      expect(mocks.petEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: 'typing' }));
      expect(screen.getByTitle('group pet')).toBe(frame);
      expect(frame.closest('[inert]')).toBeNull();
      expect(mocks.mountPet).toHaveBeenCalledOnce();
      expect(mocks.releasePet).not.toHaveBeenCalled();
      view.unmount();
      expect(mocks.releasePet).toHaveBeenCalledOnce();
    });

    it('applies a newer restored roster while preserving the loaded history', async () => {
      const archived = detail({ serverBacked: true, revision: 6, archived: true,
        messages: [msg({ content: 'Original history' })] });
      await listGroups([archived]);
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: archived });
      renderView();
      await screen.findByText('bots.groupChat.server.settings.archived');
      window.electronAPI.maker.listBotGroups = vi.fn(async () => ({ ok: true as const, groups: [
        { ...archived, revision: 7, archived: false, members: archived.members.slice(0, 1), messages: [], plans: [] },
      ] }));
      await act(async () => { refreshBotGroups(); });
      await screen.findByRole('textbox');
      expect(screen.getByTestId('bot-group-header-summary').textContent).toBe('bots.groupChat.memberCount:1');
      expect(screen.getByText('Original history')).toBeTruthy();
    });

    it('shows the listed header at once and a progress indicator only for a slow read', async () => {
      await listGroups([detail({ messages: [] })]);
      const read = deferred<{ ok: true; group: BotGroupDetail }>();
      mocks.getBotGroup.mockReturnValue(read.promise);
      renderView();
      const header = screen.getByTestId('content-header');
      expect(header.textContent).toContain('周末出游');
      expect(within(header).getByTestId('bot-group-header-summary').textContent).toBe('bots.groupChat.memberCount:2');
      expect(screen.queryByTestId('bot-group-timeline-loading')).toBeNull();
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(await screen.findByRole('status', { name: 'ccAgent.common.loading' })).toBeTruthy();
      await act(async () => read.resolve({ ok: true, group: detail() }));
      expect(await screen.findByText('周六 8:10 有票')).toBeTruthy();
      expect(screen.queryByTestId('bot-group-timeline-loading')).toBeNull();
      expect(screen.getByRole('textbox')).toBeTruthy();
    });

    it('never shows a fast read’s progress indicator', async () => {
      await listGroups([detail()]);
      renderView();
      expect(await screen.findByText('周六 8:10 有票')).toBeTruthy();
      await new Promise((done) => setTimeout(done, 250));
      expect(screen.queryByTestId('bot-group-timeline-loading')).toBeNull();
    });

    it('keeps a quickly left group’s late timeline and header out of the next group', async () => {
      await listGroups([detail(), detail({ id: 'g2', name: '读书会', members: [{ botId: 'ajie', name: '阿杰', avatar: '', avatarColor: 'green', status: 'active' }] })]);
      const first = deferred<{ ok: true; group: BotGroupDetail }>();
      const second = deferred<{ ok: true; group: BotGroupDetail }>();
      mocks.getBotGroup.mockImplementation((id: string) => (id === 'g1' ? first.promise : second.promise));
      const view = renderView();
      expect(screen.getByTestId('content-header').textContent).toContain('周末出游');
      mocks.groupId = 'g2';
      view.rerender(
        <Tooltip.Provider>
        <FeatureSidebarSlotProvider isCollapsed={false}>
          <HeaderSlot />
          <BotGroupChatView />
        </FeatureSidebarSlotProvider>
        </Tooltip.Provider>,
      );
      const header = screen.getByTestId('content-header');
      expect(header.textContent).toContain('读书会');
      expect(header.textContent).not.toContain('周末出游');
      await act(async () => first.resolve({ ok: true, group: detail() }));
      expect(screen.queryByText('周六 8:10 有票')).toBeNull();
      expect(header.textContent).not.toContain('周末出游');
      await act(async () => second.resolve({ ok: true, group: detail({ id: 'g2', name: '读书会', messages: [msg({ id: 'r1', content: '这周读哪本' })] }) }));
      expect(await screen.findByText('这周读哪本')).toBeTruthy();
      expect(screen.queryByText('周六 8:10 有票')).toBeNull();
    });

    it('opens the route-owned settings from the loading header without re-reading the timeline', async () => {
      await listGroups([detail()]);
      mocks.getBotGroup.mockReturnValue(new Promise(() => {}));
      renderView();
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.settings.open' }));
      expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/g1?groupSettings=1');
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(1);
    });

    it('shows only the second visit’s read after A → B → A', async () => {
      await listGroups([detail(), detail({ id: 'g2', name: '读书会' })]);
      const reads: Array<{ id: string; resolve: (value: { ok: true; group: BotGroupDetail }) => void }> = [];
      mocks.getBotGroup.mockImplementation((id: string) => new Promise((resolve) => { reads.push({ id, resolve }); }));
      const view = renderView();
      const rerender = (id: string) => {
        mocks.groupId = id;
        view.rerender(
          <Tooltip.Provider>
          <FeatureSidebarSlotProvider isCollapsed={false}>
            <HeaderSlot />
            <BotGroupChatView />
          </FeatureSidebarSlotProvider>
          </Tooltip.Provider>,
        );
      };
      rerender('g2');
      rerender('g1');
      expect(reads.map((read) => read.id)).toEqual(['g1', 'g2', 'g1']);
      await act(async () => reads[0]!.resolve({ ok: true, group: detail({ messages: [msg({ id: 'old', content: '第一次打开的旧回包' })] }) }));
      await act(async () => reads[1]!.resolve({ ok: true, group: detail({ id: 'g2', name: '读书会', messages: [msg({ id: 'b', content: '读书会的回包' })] }) }));
      expect(screen.queryByText('第一次打开的旧回包')).toBeNull();
      expect(screen.queryByText('读书会的回包')).toBeNull();
      expect(screen.getByTestId('content-header').textContent).toContain('周末出游');
      await act(async () => reads[2]!.resolve({ ok: true, group: detail() }));
      expect(await screen.findByText('周六 8:10 有票')).toBeTruthy();
    });

    it('keeps the header with a retry when the first read fails', async () => {
      await listGroups([detail()]);
      mocks.getBotGroup.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT', message: '' });
      vi.useFakeTimers();
      try {
        await act(async () => { renderView(); });
        expect(screen.getByText('bots.groupChat.loadFailedTitle')).toBeTruthy();
        expect(screen.getByTestId('content-header').textContent).toContain('周末出游');
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(1);
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /bots.retry/ })); });
        expect(screen.getByText('周六 8:10 有票')).toBeTruthy();
      } finally { cleanup(); vi.useRealTimers(); }
    });

    it('shows no header for a group that is no longer listed, then the unavailable state', async () => {
      await listGroups([]);
      mocks.getBotGroup.mockResolvedValue({ ok: false, errorCode: 'NOT_FOUND', message: '' });
      renderView();
      expect(screen.getByTestId('content-header').textContent).toBe('');
      expect(await screen.findByText('bots.groupChat.unavailableTitle')).toBeTruthy();
      expect(screen.getByTestId('content-header').textContent).toBe('');
    });
  });

  it('refreshes on a push for this group and shows the unavailable state after delete', async () => {
    renderView();
    await screen.findByText('周六 8:10 有票');
    act(() => mocks.pushes.forEach((push) => push({ groupId: 'other', change: 'messages' })));
    expect(mocks.getBotGroup).toHaveBeenCalledTimes(1);
    act(() => mocks.pushes.forEach((push) => push({ groupId: 'g1', change: 'messages' })));
    await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(2));
    act(() => mocks.pushes.forEach((push) => push({ groupId: 'g1', change: 'deleted' })));
    expect(await screen.findByText('bots.groupChat.unavailableTitle')).toBeTruthy();
  });

  it.each(['deleted', 'hidden', 'NOT_FOUND', 'PERMISSION_DENIED'] as const)('discards thread attachment drafts after %s', async boundary => {
    const scope = botGroupThreadDraftKey('g1', 'u1');
    const url = 'cindy-media://blobs/deleted-thread.png';
    saveDraft(scope, { text: null, attachments: [{ id: 'deleted-thread', name: 'photo.png', ext: '.png',
      category: 'image', mimeType: 'image/png', size: 12, path: '', url }] });
    const token = captureDraftDiscardToken(scope);
    const view = renderView();
    await screen.findByText('周六 8:10 有票');
    if (boundary === 'NOT_FOUND' || boundary === 'PERMISSION_DENIED') {
      mocks.getBotGroup.mockResolvedValue({ ok: false, errorCode: boundary, message: '' });
      act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    } else {
      act(() => mocks.pushes.forEach(push => push(boundary === 'deleted'
        ? { groupId: 'g1', change: 'deleted' }
        : { groupId: 'g1', change: 'list', listState: { hidden: true, revision: 1 } })));
    }
    await screen.findByText('bots.groupChat.unavailableTitle');
    expect(getDraft(scope)).toBeUndefined();
    expect(isDraftDiscardTokenCurrent(token)).toBe(false);
    expect(getAllDraftAttachmentUrls()).not.toContain(url);
    view.unmount();
    expect(getDraft(scope)).toBeUndefined();
  });

  describe('failed timeline read recovery', () => {
    afterEach(() => {
      cleanup();
      vi.useRealTimers();
      mocks.ownerGeneration = { dataOwnerId: 'account-a', generation: 1 };
    });

    it.each(['response', 'exception'] as const)('recovers completed work without another push after a failed %s', async (failure) => {
      const running = plan({ status: 'running', currentStep: 0,
        steps: [{ ...plan().steps[0]!, status: 'running' }, plan().steps[1]!] });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(running) });
      renderView();
      await screen.findByText('bots.groupChat.header.stepRunning:咪咪');
      vi.useFakeTimers();
      if (failure === 'response') mocks.getBotGroup.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT', message: '' });
      else mocks.getBotGroup.mockRejectedValueOnce(new Error('read failed'));
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(plan({ status: 'done' }),
        [msg({ id: 'result', sequence: 11, content: '分工结果已就绪' })]) });
      await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'plan' })); });
      expect(screen.getByText('bots.groupChat.header.stepRunning:咪咪')).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByText('分工结果已就绪')).toBeTruthy();
      expect(screen.queryByText('bots.groupChat.header.stepRunning:咪咪')).toBeNull();
      const reads = mocks.getBotGroup.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(reads);
    });

    it('keeps visible history through a 429 cooldown and coalesces pushes into one recovery', async () => {
      vi.useFakeTimers();
      const metadataRetryAt = Date.now() + 3_000;
      mocks.getBotGroup.mockResolvedValueOnce({ ok: true, group: detail({ metadataRetryAt }) })
        .mockResolvedValue({ ok: true, group: detail({ messages: [msg({ content: 'Recovered history' })] }) });
      await act(async () => { renderView(); });
      expect(screen.getByText('周六 8:10 有票')).toBeTruthy();
      const count = mocks.getBotGroup.mock.calls.length;
      await act(async () => {
        for (let n = 0; n < 3; n++) mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' }));
        await vi.advanceTimersByTimeAsync(2_999);
      });
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(count);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.getByText('Recovered history')).toBeTruthy();
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(count + 1);
    });

    it('keeps recovery reads serialized and lets a newer push cancel the pending retry', async () => {
      renderView();
      await screen.findByText('周六 8:10 有票');
      vi.useFakeTimers();
      mocks.getBotGroup.mockResolvedValue({ ok: false, errorCode: 'REQUEST_TIMEOUT', message: '' });
      await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })); });
      let finish!: (value: { ok: true; group: BotGroupDetail }) => void;
      mocks.getBotGroup.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(3);
      await act(async () => { finish({ ok: true, group: detail() }); });
      mocks.getBotGroup.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR', message: '' });
      await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })); });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [msg({ content: '推送已恢复' })] }) });
      await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })); });
      expect(screen.getByText('推送已恢复')).toBeTruthy();
      const reads = mocks.getBotGroup.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(reads);
    });

    it('recovers a failed queued refresh before the initial snapshot has rendered', async () => {
      let first!: (value: { ok: true; group: BotGroupDetail }) => void;
      mocks.getBotGroup.mockImplementationOnce(() => new Promise(resolve => { first = resolve; }));
      mocks.getBotGroup.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT', message: '' });
      renderView();
      vi.useFakeTimers();
      await act(async () => {
        mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'plan' }));
        first({ ok: true, group: detail() });
      });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [msg({ content: '排队读取已恢复' })] }) });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByText('排队读取已恢复')).toBeTruthy();
    });

    it.each(['unmount', 'delete', 'owner', 'not-found'] as const)('stops pending recovery after %s', async (boundary) => {
      const view = renderView();
      await screen.findByText('周六 8:10 有票');
      vi.useFakeTimers();
      mocks.getBotGroup.mockResolvedValue({ ok: false, errorCode: 'REQUEST_TIMEOUT', message: '' });
      await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })); });
      if (boundary === 'unmount') view.unmount();
      else if (boundary === 'delete') act(() => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'deleted' })); });
      else if (boundary === 'owner') mocks.ownerGeneration = { dataOwnerId: 'account-b', generation: 2 };
      else {
        mocks.getBotGroup.mockResolvedValue({ ok: false, errorCode: 'NOT_FOUND', message: '' });
        await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })); });
        expect(screen.getByText('bots.groupChat.unavailableTitle')).toBeTruthy();
      }
      const reads = mocks.getBotGroup.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(reads);
    });
  });

  describe('乐观显示', () => {
    function pendingSend() {
      let resolve!: (result: unknown) => void;
      const promise = new Promise((res) => {
        resolve = res;
      });
      mocks.sendBotGroupMessage.mockImplementationOnce(() => promise);
      return { resolve: (result: unknown) => act(async () => { resolve(result); await promise; }) };
    }
    const outboxItems = () => screen.queryAllByTestId('bot-group-outbox');
    const withSelf = (id: string, sequence: number, content: string) =>
      detail({ messages: [...detail().messages, msg({ id, sequence, content })] });
    const pushMessages = (groupId = 'g1') =>
      act(() => mocks.pushes.forEach((push) => push({ groupId, change: 'messages' })));

    it('shows and settles the message when an older local route opens a migrated group', async () => {
      const send = pendingSend();
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ id: 'room-1' }) });
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '迁移后的群' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(outboxItems()).toHaveLength(1);
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      expect((mocks.sendBotGroupMessage.mock.calls[0]![0] as { groupId: string }).groupId).toBe('room-1');

      mocks.getBotGroup.mockResolvedValue({
        ok: true,
        group: detail({ id: 'room-1', messages: [...detail().messages, msg({ id: 'u2', sequence: 5, content: '迁移后的群' })] }),
      });
      await send.resolve({ ok: true, messageId: 'u2' });
      await waitFor(() => expect(getBotGroupOutbox('room-1')).toHaveLength(0));
      expect(screen.getAllByText('迁移后的群')).toHaveLength(1);
    });

    it('shows the message as soon as it is sent and swaps in the real one without a duplicate', async () => {
      const send = pendingSend();
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '@咪咪 慢一点', selectionStart: 7 } });
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(input.value).toBe('');
      expect(outboxItems()).toHaveLength(1);
      expect(outboxItems()[0]!.textContent).toContain('慢一点');
      const bubble = within(outboxItems()[0]!).getByText('@咪咪 慢一点');
      const row = bubble.closest('[data-bot-group-message-id]');
      expect(bubble).toBeTruthy();
      expect(within(outboxItems()[0]!).queryByRole('status')).toBeNull();
      expect(await screen.findByText('bots.groupChat.outbox.sending', {}, { timeout: 2000 })).toBeTruthy();
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));

      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withSelf('u2', 5, '@咪咪 慢一点') });
      await send.resolve({ ok: true, messageId: 'u2' });
      pushMessages();
      await waitFor(() => expect(outboxItems()).toHaveLength(0));
      expect(screen.getAllByText('@咪咪 慢一点')).toHaveLength(1);
      expect(screen.getByText('@咪咪 慢一点').closest('[data-bot-group-message-id]')).toBe(row);
      expect(screen.queryByText('bots.groupChat.outbox.sending')).toBeNull();
    });

    it('keeps the sending status screen-reader only during an ordinary slow send', async () => {
      const send = pendingSend();
      renderView();
      const input = await screen.findByRole('textbox');
      fireEvent.change(input, { target: { value: '稍等一下' } });
      vi.useFakeTimers();
      onTestFinished(() => { vi.useRealTimers(); });
      fireEvent.keyDown(input, { key: 'Enter' });
      const row = screen.getByTestId('bot-group-outbox');
      for (const elapsed of [700, 800]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(elapsed); });
        const status = within(row).getByRole('status');
        expect.soft(status.classList.contains('sr-only')).toBe(true);
        expect.soft(status.textContent).toBe('bots.groupChat.outbox.sending');
      }
      mocks.getBotGroup.mockImplementation(() => new Promise(() => {}));
      await send.resolve({ ok: true, messageId: 'confirmed' });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(within(row).queryByRole('status')).toBeNull();
      expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1);
    });

    it.each(['standard', 'topic'] as const)('shows pending delivery and clears the busy state on receipt before history arrives (%s)', async chatMode => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, chatMode, topicPostPermission: 'all' }) });
      const send = pendingSend();
      renderView();
      if (chatMode === 'topic') {
        fireEvent.click(await screen.findByTestId('bot-group-new-topic-button'));
        fireEvent.change(screen.getByTestId('bot-group-topic-title-input'), { target: { value: '进度' } });
      }
      const input = (await screen.findAllByRole('textbox')).at(-1)!;
      const text = chatMode === 'topic' ? '@咪咪 收到吗' : '收到吗';
      fireEvent.change(input, { target: { value: text } });
      vi.useFakeTimers();
      onTestFinished(() => { vi.useRealTimers(); });
      if (chatMode === 'topic') fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
      else fireEvent.keyDown(input, { key: 'Enter' });
      const row = screen.getByTestId('bot-group-outbox');
      expect(row.getAttribute('aria-busy')).toBe('true');
      expect(within(row).queryByRole('status')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
      expect.soft(within(row).getByRole('status').classList.contains('sr-only')).toBe(true);
      expect.soft(within(row).queryByText('bots.groupChat.outbox.awaitingConfirmation')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      const status = within(row).getByRole('status');
      expect.soft(status.closest('.sr-only')).toBeNull();
      expect.soft(within(status).queryByText('bots.groupChat.outbox.awaitingConfirmation')).toBeTruthy();
      expect(within(row).queryByRole('button')).toBeNull();
      expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1);

      mocks.getBotGroup.mockImplementation(() => new Promise(() => {}));
      await send.resolve({ ok: true, messageId: 'confirmed' });
      expect(row.getAttribute('data-status')).toBe('sent');
      expect(within(row).queryByRole('status')).toBeNull();
      expect.soft(row.getAttribute('aria-busy')).toBeNull();
      expect.soft(within(row).getByText(text).closest('.opacity-60')).toBeNull();
      expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1);
    });

    it('does not show the message twice when a push re-read lands before the receipt', async () => {
      const send = pendingSend();
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '早到的推送' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));

      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withSelf('u2', 5, '早到的推送') });
      pushMessages();
      await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(outboxItems()).toHaveLength(0));
      expect(screen.getAllByText('早到的推送')).toHaveLength(1);

      await send.resolve({ ok: true, messageId: 'u2' });
      await waitFor(() => expect(getBotGroupOutbox('g1')).toHaveLength(0));
      pushMessages();
      await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(3));
      expect(screen.getAllByText('早到的推送')).toHaveLength(1);
      expect(outboxItems()).toHaveLength(0);
    });

    it('keeps a failed message where it was sent, above messages that came after it', async () => {
      const first = pendingSend();
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '先发的' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      fireEvent.change(input, { target: { value: '后发的' } });
      await first.resolve({ ok: false, errorCode: 'SERVICE_ERROR', message: '' });
      expect(outboxItems()[0]!.getAttribute('data-status')).toBe('failed');

      mocks.sendBotGroupMessage.mockResolvedValueOnce({ ok: true, messageId: 'u2' });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withSelf('u2', 5, '后发的') });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(screen.getAllByText('后发的')).toHaveLength(1));
      await waitFor(() => expect(outboxItems()).toHaveLength(1));
      const order = [...document.querySelectorAll('article')]
        .map((article) => article.textContent ?? '')
        .filter((text) => text.includes('先发的') || text.includes('后发的'))
        .map((text) => (text.includes('先发的') ? '先发的' : '后发的'));
      expect(order).toEqual(['先发的', '后发的']);
    });

    it('keeps a later failed message below an earlier one that went out', async () => {
      const first = pendingSend();
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '先发的' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      fireEvent.change(input, { target: { value: '后发的' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.change(input, { target: { value: '还在写' } });

      mocks.sendBotGroupMessage.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR', message: '' });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withSelf('u2', 5, '先发的') });
      await first.resolve({ ok: true, messageId: 'u2' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getAllByText('先发的')).toHaveLength(1));
      await waitFor(() => expect(outboxItems().map((item) => item.getAttribute('data-status'))).toEqual(['failed']));
      const order = [...document.querySelectorAll('article')]
        .map((article) => article.textContent ?? '')
        .filter((text) => text.includes('先发的') || text.includes('后发的'))
        .map((text) => (text.includes('先发的') ? '先发的' : '后发的'));
      expect(order).toEqual(['先发的', '后发的']);
    });

    it('takes the next message while the first is still out, and sends them in order', async () => {
      const first = pendingSend();
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '同一句' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.change(input, { target: { value: '同一句' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(outboxItems().map((item) => item.textContent)).toEqual(['同一句', '同一句']);
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      mocks.sendBotGroupMessage.mockResolvedValueOnce({ ok: true, messageId: 'u3' });
      await first.resolve({ ok: true, messageId: 'u2' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(2));
      const [firstSend, secondSend] = mocks.sendBotGroupMessage.mock.calls.map(([call]) => call as Record<string, unknown>);
      expect(firstSend!.clientId).not.toBe(secondSend!.clientId);

      mocks.getBotGroup.mockResolvedValue({
        ok: true,
        group: detail({ messages: [...detail().messages, msg({ id: 'u2', sequence: 5, content: '同一句' }), msg({ id: 'u3', sequence: 6, content: '同一句' })] }),
      });
      pushMessages();
      await waitFor(() => expect(outboxItems()).toHaveLength(0));
      expect(screen.getAllByText('同一句')).toHaveLength(2);
    });

    it('keeps a failed edit separate from a plugin-only draft', async () => {
      const item = { pluginId: 'c' + '2'.repeat(24), name: 'New tool', scope: 'public', sourceType: 'server', icon: null };
      Object.assign(window.electronAPI, { pluginMarket: { query: vi.fn().mockResolvedValue({ items: [item], nextCursor: null }) } });
      const send = pendingSend();
      renderView();
      const input = await screen.findByRole('textbox') as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: 'Old draft' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      fireEvent.pointerDown(screen.getByRole('button', { name: 'bots.groupChat.composer.more' }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.composer.sendPlugin' }));
      fireEvent.click(await screen.findByText(item.name));
      await send.resolve({ ok: false, errorCode: 'INTERNAL', message: '' });
      fireEvent.click(within(await screen.findByTestId('bot-group-outbox')).getByRole('button', { name: 'bots.groupChat.outbox.edit' }));
      await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.outbox.editBlocked'));
      expect(input.value).toBe('');
      expect(screen.getByText(item.name)).toBeTruthy();
    });

    it('keeps a failed message in place while new text is in the input; 重试 reuses its clientId and 编辑 waits for an empty input', async () => {
      const send = pendingSend();
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '第一条' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      fireEvent.change(input, { target: { value: '正在写的' } });
      await send.resolve({ ok: false, errorCode: 'INTERNAL', message: '' });

      expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.composer.sendFailed');
      expect(input.value).toBe('正在写的');
      const failed = await screen.findByTestId('bot-group-outbox');
      expect(failed.getAttribute('data-status')).toBe('failed');
      expect(within(failed).getByText('bots.groupChat.outbox.failed')).toBeTruthy();
      expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1);

      fireEvent.click(within(failed).getByRole('button', { name: 'bots.groupChat.outbox.edit' }));
      await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.outbox.editBlocked'));
      expect(input.value).toBe('正在写的');

      mocks.sendBotGroupMessage.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
      fireEvent.click(within(failed).getByRole('button', { name: /bots\.retry/ }));
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(2));
      const [firstAttempt, retry] = mocks.sendBotGroupMessage.mock.calls.map(([call]) => call as Record<string, unknown>);
      expect(retry!.clientId).toBe(firstAttempt!.clientId);
      await waitFor(() => expect(screen.getByTestId('bot-group-outbox').getAttribute('data-status')).toBe('failed'));

      fireEvent.change(input, { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.outbox.edit' }));
      expect(input.value).toBe('第一条');
      expect(outboxItems()).toHaveLength(0);
      mocks.sendBotGroupMessage.mockResolvedValueOnce({ ok: true, messageId: 'u2' });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(3));
      expect(lastSend().clientId).toBe(firstAttempt!.clientId);
    });

    it.each([
      { archived: true, dissolvedAt: undefined },
      { archived: false, dissolvedAt: '2026-10-15T00:00:00.000Z' },
    ])('keeps terminal outbox messages readable without retry or edit: %j', async (terminal) => {
      const send = pendingSend();
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '待重试的消息' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      fireEvent.change(input, { target: { value: '保留的草稿' } });
      await send.resolve({ ok: false, errorCode: 'INTERNAL', message: '' });
      const failed = await screen.findByTestId('bot-group-outbox');

      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, ...terminal }) });
      pushMessages();
      await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
      expect(within(failed).getByText('待重试的消息')).toBeTruthy();
      const edit = within(failed).getByRole('button', { name: 'bots.groupChat.outbox.edit' }) as HTMLButtonElement;
      const retry = within(failed).getByRole('button', { name: /bots\.retry/ }) as HTMLButtonElement;
      expect(edit.disabled).toBe(true);
      expect(retry.disabled).toBe(true);
      fireEvent.click(edit);
      fireEvent.click(retry);
      expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1);
      expect(getBotGroupOutbox('g1')).toHaveLength(1);
    });

    it('keeps the local image on screen while the server copy of a confirmed message is still loading', async () => {
      const send = pendingSend();
      renderView();
      await screen.findByRole('textbox');
      pickFiles([diskFile('photo.png', 'image/png')]);
      await screen.findByAltText('photo.png');
      fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
      expect(within(outboxItems()[0]!).getByAltText('photo.png')).toBeTruthy();
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));

      const image = { id: 's1', name: 'photo.png', category: 'image' as const, mimeType: 'image/png', size: 7 };
      mocks.getBotGroup.mockResolvedValue({
        ok: true,
        group: detail({ messages: [...detail().messages, msg({ id: 'u2', sequence: 5, attachments: [{ ...image, url: null, path: null }] })] }),
      });
      await send.resolve({ ok: true, messageId: 'u2' });
      pushMessages();
      await waitFor(() => {
        expect(outboxItems()).toHaveLength(0);
        expect(screen.getAllByAltText('photo.png')).toHaveLength(1);
        expect(screen.getByAltText('photo.png').getAttribute('src')).toContain('photo.png');
      });

      mocks.getBotGroup.mockResolvedValue({
        ok: true,
        group: detail({ messages: [...detail().messages, msg({ id: 'u2', sequence: 5, attachments: [{ ...image, url: 'cindy-media://blobs/server.png', path: null }] })] }),
      });
      pushMessages();
      await waitFor(() => expect(screen.getByAltText('photo.png').getAttribute('src')).toContain('server.png'));
      expect(screen.getAllByAltText('photo.png')).toHaveLength(1);
    });

    it('puts a message that failed while the group was closed back into its empty composer on return', async () => {
      const send = pendingSend();
      const view = renderView();
      const tree = () => (
        <Tooltip.Provider>
          <FeatureSidebarSlotProvider isCollapsed={false}>
            <HeaderSlot />
            <BotGroupChatView />
          </FeatureSidebarSlotProvider>
        </Tooltip.Provider>
      );
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '离开时失败的' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      mocks.groupId = 'g2';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ id: 'g2', name: '另一个群' }) });
      view.rerender(tree());
      await screen.findByText('另一个群');
      await send.resolve({ ok: false, errorCode: 'INTERNAL', message: '' });
      expect(outboxItems()).toHaveLength(0);
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');

      mocks.groupId = 'g1';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail() });
      view.rerender(tree());
      await screen.findByText('周六 8:10 有票');
      await waitFor(() => expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('离开时失败的'));
      expect(outboxItems()).toHaveLength(0);
      expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.composer.sendFailed');
      mocks.sendBotGroupMessage.mockResolvedValueOnce({ ok: true, messageId: 'u2' });
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(2));
      expect(mocks.sendBotGroupMessage.mock.calls[1]![0].clientId).toBe(mocks.sendBotGroupMessage.mock.calls[0]![0].clientId);
    });

    it('settles the local preview of a message pushed off the latest page once an older page shows it', async () => {
      const send = pendingSend();
      renderView();
      await screen.findByRole('textbox');
      pickFiles([diskFile('photo.png', 'image/png')]);
      await screen.findByAltText('photo.png');
      fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ hasMoreBefore: true }) });
      await send.resolve({ ok: true, messageId: 'u-old' });
      pushMessages();
      await waitFor(() => expect(getBotGroupOutbox('g1')).toEqual([]));
      expect(getBotGroupOutboxPreviews('g1').size).toBe(1);

      const image = { id: 's1', name: 'photo.png', category: 'image' as const, mimeType: 'image/png', size: 7, url: 'cindy-media://blobs/server.png', path: null };
      mocks.getBotGroup.mockResolvedValueOnce({
        ok: true,
        group: detail({ messages: [msg({ id: 'u-old', sequence: 0, attachments: [image] })], hasMoreBefore: false }),
      });
      fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
      await waitFor(() => expect(getBotGroupOutboxPreviews('g1').size).toBe(0));
    });

    it('drops the outbox of a group that reads as gone', async () => {
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      mocks.sendBotGroupMessage.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
      fireEvent.change(input, { target: { value: '没发出去' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.change(input, { target: { value: '正在写' } });
      await waitFor(() => expect(getBotGroupOutbox('g1').map((entry) => entry.status)).toEqual(['failed']));
      mocks.getBotGroup.mockResolvedValue({ ok: false, errorCode: 'NOT_FOUND', message: '' });
      pushMessages();
      expect(await screen.findByText('bots.groupChat.unavailableTitle')).toBeTruthy();
      expect(getBotGroupOutbox('g1')).toEqual([]);
    });

    it('keeps a late receipt out of the next group and shows the message when coming back', async () => {
      const send = pendingSend();
      const view = renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '离开前发的' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));

      mocks.groupId = 'g2';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ id: 'g2', name: '另一个群' }) });
      view.rerender(
        <Tooltip.Provider>
          <FeatureSidebarSlotProvider isCollapsed={false}>
            <HeaderSlot />
            <BotGroupChatView />
          </FeatureSidebarSlotProvider>
        </Tooltip.Provider>,
      );
      await screen.findByText('另一个群');
      await send.resolve({ ok: true, messageId: 'u2' });
      expect(outboxItems()).toHaveLength(0);
      expect(screen.queryByText('离开前发的')).toBeNull();

      mocks.groupId = 'g1';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withSelf('u2', 5, '离开前发的') });
      view.rerender(
        <Tooltip.Provider>
          <FeatureSidebarSlotProvider isCollapsed={false}>
            <HeaderSlot />
            <BotGroupChatView />
          </FeatureSidebarSlotProvider>
        </Tooltip.Provider>,
      );
      await waitFor(() => {
        expect(screen.getAllByText('离开前发的')).toHaveLength(1);
        expect(outboxItems()).toHaveLength(0);
      });
    });
  });

  describe('引用回复', () => {
    const quoteOf = (messageId: string, overrides: Partial<NonNullable<BotGroupMessageView['quote']>> = {}) => ({
      messageId, authorName: '小满', authorKind: 'bot' as const, excerpt: '周六 8:10 有票', attachmentCount: 0, attachmentName: null, sequence: 2, ...overrides,
    });
    it('reopens at the unread boundary and focuses a quoted row outside the entry viewport', async () => {
      const messages = Array.from({ length: 24 }, (_, i) => msg({
        id: `room-${i + 1}`, sequence: i + 1, isSelf: false, content: `Room message ${i + 1}`,
        ...(i === 13 ? { quote: quoteOf('room-1', { sequence: 1 }) } : {}),
      }));
      const group = detail({ serverBacked: true, historyRevision: 'entry', readSequence: '13', messages });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group });
      const first = renderView();
      await screen.findByText('Room message 14');
      first.unmount();
      mocks.getBotGroup.mockImplementation(() => new Promise(() => {}));
      renderView();
      const divider = screen.getByTestId('bot-group-new-messages');
      expect(divider.nextElementSibling?.getAttribute('data-bot-group-message-id')).toBe('room-14');
      expect(document.querySelectorAll('[data-bot-group-message-id]').length).toBeLessThanOrEqual(12);
      expect(document.querySelector('[data-bot-group-message-id="room-1"]')).toBeNull();
      fireEvent.click(screen.getByTestId('bot-group-quote'));
      expect(document.activeElement?.getAttribute('data-bot-group-message-id')).toBe('room-1');
    });

    const quoteButton = async (id = 'b1') => {
      await screen.findAllByText('周六 8:10 有票');
      const row = document.querySelector(`[data-bot-group-message-id="${id}"]`) as HTMLElement;
      return within(row).getByRole('button', { name: 'bots.groupChat.server.quoteReply' });
    };
    const gateEnqueue = (outcome: 'accept' | 'reject' = 'accept') => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const enqueues: Extract<BotGroupOutboxCommandRequest, { action: 'enqueue' }>[] = [];
      const stored: BotGroupOutboxStoredEntry[] = [];
      let revision = 0;
      window.electronAPI.maker.botGroupOutboxCommand = async request => {
        const result = (extra: Partial<BotGroupOutboxCommandResult> = {}): BotGroupOutboxCommandResult =>
          ({ ...localResult(request, stored), revision: ++revision, ...extra });
        if (request.action === 'enqueue') {
          enqueues.push(request);
          await gate;
          if (outcome === 'reject') throw new Error('OUTBOX_SOURCE_CONSUMED');
          stored.unshift({ ...request.entry, entryRevision: stored.length + 1, queueOrdinal: stored.length + 1 });
          return result({ accepted: true });
        }
        if (request.action === 'claim') {
          const row = stored.find(candidate => candidate.input.groupId === request.groupId
            && candidate.input.clientId === request.clientId);
          return result({ ...(row?.entryRevision === undefined ? {} : { execution: {
            owner: request.owner, instanceId: 'main-test', groupId: row.input.groupId,
            clientId: row.input.clientId, entryRevision: row.entryRevision, claimToken: 'claim-test' } }) });
        }
        if (request.action === 'prepared') return result({ execution: request.execution });
        return result();
      };
      return { enqueues, release };
    };
    beforeEach(() => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    });

    it('quotes into the composer without opening a 话题, and removing it keeps the text across a remount', async () => {
      const user = userEvent.setup();
      const view = renderView();
      await user.click(await quoteButton());
      const preview = screen.getByTestId('bot-group-quote-preview');
      expect(preview.textContent).toContain('bots.groupChat.quote.replyingTo:小满');
      expect(preview.textContent).toContain('周六 8:10 有票');
      expect(screen.queryByRole('complementary')).toBeNull();
      const composer = screen.getByRole('textbox', { name: 'bots.groupChat.composer.label' });
      expect(document.activeElement).toBe(composer);
      expect((composer as HTMLTextAreaElement).value).toBe('@小满 ');
      expect((composer as HTMLTextAreaElement).selectionStart).toBe('@小满 '.length);
      await user.keyboard('那就这班');
      await user.click(within(preview).getByRole('button', { name: 'bots.groupChat.quote.remove' }));
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
      expect((composer as HTMLTextAreaElement).value).toBe('@小满 那就这班');
      expect(document.activeElement).toBe(composer);
      view.unmount();
      renderView();
      expect(((await screen.findByRole('textbox')) as HTMLTextAreaElement).value).toBe('@小满 那就这班');
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
    });

    it('keeps indented paste text and the picked namesake after quoting a list and editing again', async () => {
      const user = userEvent.setup();
      const group = detail({ serverBacked: true });
      const namesakes = ['picked', 'other'].map(botId => ({ ...group.members[0]!, botId, name: 'Ann' }));
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...group, members: [...group.members, ...namesakes] } });
      renderView();
      await user.type(await screen.findByRole('textbox'), '1. ');
      const input = screen.getByRole('textbox') as HTMLElement & { editor: Editor };
      const paste = (text: string) => fireEvent.paste(input, { clipboardData: { items: [], getData: () => text } });
      const lines = 'line\n'.repeat(23) + 'last';
      paste(lines);
      expect(input.querySelector('li [data-pasted-text-chip]')).not.toBeNull();
      paste(' @');
      fireEvent.click((await screen.findAllByRole('option', { name: /Ann/ }))[0]!);
      await user.click(await quoteButton());
      act(() => { input.editor.commands.setTextSelection(input.editor.state.doc.content.size - 1); });
      paste('!');
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage.mock.calls[0]?.[0]).toMatchObject({
        text: `@小满 1. ${lines.replace(/\n/g, '\n   ')} @Ann !`,
        quote: { messageId: 'b1' },
        mentions: { all: false, botIds: ['xiaoman', 'picked'] },
      }));
    });

    it('retargets a reply between namesakes after remounting without replacing the written reply', async () => {
      const user = userEvent.setup();
      const base = detail({ serverBacked: true });
      const members = ['first', 'second'].map(botId => ({
        ...base.members[0]!, actorKind: 'human' as const, botId, name: '黄小文',
      }));
      const messages = members.map((member, i) => msg({ id: member.botId, sequence: i + 1,
        authorKind: 'user', authorBotId: member.botId, authorName: member.name, isSelf: false,
        content: i ? '第二条' : '周六 8:10 有票' }));
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...base, members, messages } });
      const view = renderView();
      await user.click(await quoteButton('first'));
      await user.keyboard('收到');
      view.unmount();
      renderView();
      await user.click(await quoteButton('second'));
      const input = screen.getByRole('textbox') as HTMLTextAreaElement;
      expect(input.value).toBe('@黄小文 收到');
      expect(input.selectionStart).toBe('@黄小文 '.length);
      await user.keyboard('{Enter}');
      await waitFor(() => expect(lastSend()).toMatchObject({ text: '@黄小文 收到',
        quote: { messageId: 'second' }, mentions: { all: false, botIds: ['second'] } }));
    });

    it('Esc takes the quote off before anything else and keeps the draft', async () => {
      const user = userEvent.setup();
      renderView();
      await user.click(await quoteButton());
      await user.keyboard('草稿{Escape}');
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
      expect((screen.getByRole('textbox', { name: 'bots.groupChat.composer.label' }) as HTMLTextAreaElement).value).toBe('@小满 草稿');
    });

    it('sends only the quoted id in the current timeline, with a new idempotency key per quote', async () => {
      const user = userEvent.setup();
      mocks.sendBotGroupMessage.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR' }).mockResolvedValue({ ok: true, messageId: 'u2' });
      renderView();
      await user.click(await quoteButton());
      await user.keyboard('就这班{Enter}');
      expect(lastSend()).toMatchObject({ groupId: 'g1', text: '@小满 就这班', quote: { messageId: 'b1' }, mentions: { all: false, botIds: ['xiaoman'] } });
      await waitFor(() => expect(screen.getByTestId('bot-group-quote-preview')).toBeTruthy());
      const failedId = lastSend().clientId;
      await user.keyboard('{Enter}');
      expect(lastSend()).toMatchObject({ clientId: failedId, quote: { messageId: 'b1' } });
      await waitFor(() => expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull());
      await user.click(await quoteButton('u1'));
      await user.keyboard('就这班{Enter}');
      expect(lastSend()).toMatchObject({ quote: { messageId: 'u1' } });
      expect(lastSend().clientId).not.toBe(failedId);
    });

    it('never attaches a failed send\'s quote to text typed while it was on its way', async () => {
      const user = userEvent.setup();
      let fail!: () => void;
      mocks.sendBotGroupMessage.mockImplementation(() => new Promise((resolve) => {
        fail = () => resolve({ ok: false, errorCode: 'SERVICE_ERROR' });
      }));
      renderView();
      await user.click(await quoteButton());
      await user.keyboard('就这班{Enter}');
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledOnce());
      const composer = screen.getByRole('textbox', { name: 'bots.groupChat.composer.label' }) as HTMLTextAreaElement;
      await user.type(composer, '另一件事');
      await act(async () => fail());
      expect(composer.value).toBe('另一件事');
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
    });

    it('shows the quote on the message while it is still on its way', async () => {
      const user = userEvent.setup();
      mocks.sendBotGroupMessage.mockImplementation(() => new Promise(() => undefined));
      renderView();
      await user.click(await quoteButton());
      await user.keyboard('就这班{Enter}');
      const pending = await screen.findByTestId('bot-group-outbox');
      expect(within(pending).getByTestId('bot-group-quote').textContent).toContain('周六 8:10 有票');
      expect(pending.textContent).toContain('就这班');
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
    });

    it('puts the text back without an unavailable quote', async () => {
      const user = userEvent.setup();
      mocks.sendBotGroupMessage.mockResolvedValue({ ok: false, errorCode: 'QUOTE_UNAVAILABLE' });
      renderView();
      await user.click(await quoteButton());
      await user.keyboard('就这班{Enter}');
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.errors.quoteUnavailable'));
      expect((screen.getByRole('textbox', { name: 'bots.groupChat.composer.label' }) as HTMLTextAreaElement).value).toBe('@小满 就这班');
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
    });

    it('keeps a message whose original became unavailable for 编辑 only, never 重试', async () => {
      const user = userEvent.setup();
      let refuse!: () => void;
      mocks.sendBotGroupMessage.mockImplementation(() => new Promise((resolve) => {
        refuse = () => resolve({ ok: false, errorCode: 'QUOTE_UNAVAILABLE' });
      }));
      renderView();
      await user.click(await quoteButton());
      await user.keyboard('就这班{Enter}');
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledOnce());
      await user.type(screen.getByRole('textbox', { name: 'bots.groupChat.composer.label' }), '另一件事');
      await act(async () => refuse());
      const failed = await screen.findByTestId('bot-group-outbox');
      await waitFor(() => expect(failed.getAttribute('data-status')).toBe('failed'));
      expect(within(failed).getByRole('button', { name: 'bots.groupChat.outbox.edit' })).toBeTruthy();
      expect(within(failed).queryByRole('button', { name: /bots\.retry/ })).toBeNull();
    });

    it('offers no 引用回复 on a local group, a notice or a round divider', async () => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail() });
      renderView();
      await screen.findByText('周六 8:10 有票');
      expect(screen.queryAllByRole('button', { name: 'bots.groupChat.server.quoteReply' })).toHaveLength(0);
      cleanup();
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
      renderView();
      await screen.findByText('周六 8:10 有票');
      expect(screen.getAllByRole('button', { name: 'bots.groupChat.server.quoteReply' })).toHaveLength(2);
    });

    it('jumps to and highlights a loaded original', async () => {
      const user = userEvent.setup();
      const base = detail({ serverBacked: true });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...base, messages: [...base.messages,
        msg({ id: 'q1', sequence: 5, content: '那就这班', quote: quoteOf('b1', { excerpt: 'snapshot text' }) })] } });
      renderView();
      const block = await screen.findByRole('button', { name: 'bots.groupChat.quote.jumpLabel:小满' });
      expect(block.textContent).toContain('周六 8:10 有票');
      expect(block.textContent).not.toContain('snapshot text');
      await user.click(block);
      const target = document.querySelector('[data-bot-group-message-id="b1"]') as HTMLElement;
      await waitFor(() => expect(target.querySelector('[data-group-locate-highlight]:not([hidden])')).not.toBeNull());
      expect(document.activeElement).toBe(target);
      expect(screen.queryByRole('complementary')).toBeNull();
    });

    it.each(['message', 'content resize', 'viewport resize'] as const)('reveals unread navigation when a located short group grows: %s', async change => {
      const observed = new Map<Element, ResizeObserverCallback>();
      vi.stubGlobal('ResizeObserver', class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(element: Element) { observed.set(element, this.callback); }
        unobserve(element: Element) { observed.delete(element); }
        disconnect() {}
      });
      const messages = [
        msg({ id: 'original', sequence: 1, content: 'Short original' }),
        msg({ id: 'quoted', sequence: 2, content: 'Short quote', quote: quoteOf('original') }),
      ];
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages }) });
      renderView();
      const scroll = await screen.findByTestId('bot-group-timeline');
      let contentHeight = 500;
      let viewportHeight = 500;
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, get: () => contentHeight },
        clientHeight: { configurable: true, get: () => viewportHeight },
      });
      scroll.scrollTop = 0;
      fireEvent.click(await screen.findByTestId('bot-group-quote'));
      await waitFor(() => expect(document.activeElement?.getAttribute('data-bot-group-message-id')).toBe('original'));
      const arrived = msg({ id: 'arrival', sequence: 3, authorKind: 'bot', content: 'Unread after locating', createdAt: 2000 });
      if (change === 'message') contentHeight = 1000;
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [...messages, arrived] }) });
      act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
      await screen.findByText('Unread after locating');
      if (change !== 'message') {
        expect(document.querySelector('[data-group-bottom-bubbles]')?.hasAttribute('inert')).toBe(false);
        if (change === 'content resize') contentHeight = 1000;
        else viewportHeight = 250;
        const resized = change === 'content resize' ? scroll.firstElementChild! : scroll;
        act(() => observed.get(resized)!([], {} as ResizeObserver));
      }
      expect(screen.getByRole('button', { name: 'chat.newMessageIndicator.aria' }).parentElement?.className).toContain('opacity-100');
      expect(document.querySelector('[data-group-bottom-bubbles]')?.hasAttribute('inert')).toBe(true);
      expect(scroll.scrollTop).toBe(0);
      contentHeight = viewportHeight;
      act(() => observed.get(scroll)!([], {} as ResizeObserver));
      expect(document.querySelector('[data-group-bottom-bubbles]')?.hasAttribute('inert')).toBe(false);
      expect(scroll.scrollTop).toBe(0);
    });

    it('shows a deleted original without its snapshot and never jumps', async () => {
      const base = detail({ serverBacked: true });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...base, messages: [
        msg({ id: 'b1', sequence: 2, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', deleted: true, content: '（消息已删除）' }),
        msg({ id: 'q1', sequence: 5, content: '那就这班', quote: quoteOf('b1', { excerpt: '私密的原文' }) })] } });
      renderView();
      const block = await screen.findByTestId('bot-group-quote');
      expect(block.getAttribute('data-quote-state')).toBe('deleted');
      expect(block.tagName).toBe('DIV');
      expect(block.textContent).toContain('bots.groupChat.quote.deleted');
      expect(document.body.textContent).not.toContain('私密的原文');
    });

    describe('adding selected text', () => {
      const rootId = 'topic-root';
      const chips = (scope: HTMLElement) => within(scope).queryAllByTestId('bot-group-selection-quote-chip');
      const selectText = async (from: string, to = from) => {
        const start = screen.getByText(from).firstChild!;
        const end = screen.getByText(to).firstChild!;
        const range = document.createRange();
        range.setStart(start, 0);
        range.setEnd(end, end.textContent!.length);
        const rects = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([new DOMRect(20, 200, 80, 20)] as unknown as DOMRectList);
        document.getSelection()!.removeAllRanges();
        document.getSelection()!.addRange(range);
        fireEvent.mouseUp(document);
        await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
        rects.mockRestore();
      };
      const addSelected = async (from: string, to = from) => {
        await selectText(from, to);
        fireEvent.click(screen.getByRole('button', { name: 'chat.quote.addToChat' }));
      };
      beforeEach(() => {
        mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [
          msg({ id: 'b1', sequence: 1, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: '周六 8:10 有票' }),
          msg({ id: 'b2', sequence: 2, authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '@小满 帮忙订一下' }),
        ] }) });
      });
      afterEach(() => { document.getSelection()?.removeAllRanges(); clearDraft(botGroupAttachmentScope('g1')); });

      it('keeps the typed draft, names each speaker, and sends only the fragments that were kept', async () => {
        const view = renderView();
        await screen.findByText('周六 8:10 有票');
        const input = screen.getByRole('textbox') as HTMLTextAreaElement;
        fireEvent.change(input, { target: { value: '就这班' } });
        await addSelected('周六 8:10 有票', '@小满 帮忙订一下');
        await addSelected('周六 8:10 有票');
        expect(chips(view.container).map(chip => chip.textContent)).toEqual([
          expect.stringMatching(/小满.*周六 8:10 有票/), expect.stringMatching(/咪咪.*@小满 帮忙订一下/), expect.stringMatching(/小满.*周六 8:10 有票/)]);
        expect(input.value).toBe('就这班');
        expect(document.activeElement).toBe(input);
        fireEvent.click(within(chips(view.container)[0]!).getByRole('button', { name: 'chat.quote.remove' }));
        expect(chips(view.container)).toHaveLength(2);
        fireEvent.keyDown(input, { key: 'Enter' });
        await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledOnce());
        expect(lastSend()).toMatchObject({ mentions: { all: false, botIds: [] }, text: formatBotGroupSelectionQuotes([
          { authorName: '咪咪', text: '@小满 帮忙订一下' }, { authorName: '小满', text: '周六 8:10 有票' }], '就这班') });
        expect(chips(view.container)).toHaveLength(0);
        expect(input.value).toBe('');
      });

      it('sends a fragment on its own', async () => {
        renderView();
        await screen.findByText('周六 8:10 有票');
        await addSelected('周六 8:10 有票');
        fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
        await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledOnce());
        expect(lastSend().text).toBe(formatBotGroupSelectionQuotes([{ authorName: '小满', text: '周六 8:10 有票' }], ''));
      });

      it('counts fragments toward the length limit and frees the room when one is removed', async () => {
        const view = renderView();
        await screen.findByText('周六 8:10 有票');
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'x'.repeat(BOT_GROUP_MESSAGE_MAX_CHARS) } });
        await addSelected('周六 8:10 有票');
        expect(screen.getByRole('button', { name: 'bots.send' })).toHaveProperty('disabled', true);
        fireEvent.click(within(chips(view.container)[0]!).getByRole('button', { name: 'chat.quote.remove' }));
        expect(screen.getByRole('button', { name: 'bots.send' })).toHaveProperty('disabled', false);
      });

      it('keeps fragments after a failed send and across leaving the group', async () => {
        const { release } = gateEnqueue('reject');
        release();
        const view = renderView();
        await screen.findByText('周六 8:10 有票');
        await addSelected('周六 8:10 有票');
        fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
        await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.composer.sendFailed'));
        expect(chips(view.container)).toHaveLength(1);
        view.unmount();
        const next = renderView();
        await screen.findByRole('textbox');
        expect(chips(next.container)).toHaveLength(1);
      });

      it('takes a failed message back with its fragments and sends the same thing again without naming anyone', async () => {
        const sent: Extract<BotGroupOutboxCommandRequest, { action: 'enqueue' }>[] = [];
        let stored: BotGroupOutboxStoredEntry[] = [];
        let revision = 0;
        window.electronAPI.maker.botGroupOutbox = async () => [];
        window.electronAPI.maker.botGroupOutboxCommand = async request => {
          if (request.action === 'enqueue') {
            sent.push(request);
            stored = [{ ...JSON.parse(JSON.stringify(request.entry)), entryRevision: ++revision, queueOrdinal: revision, status: 'failed', retryable: false }];
            return { ...localResult(request, stored), revision, accepted: true };
          }
          if (request.action === 'edit') stored = [{ ...stored[0]!, entryRevision: ++revision, editHold: { operationId: request.operationId, revision } }];
          return { ...localResult(request, stored), revision };
        };
        const view = renderView();
        await screen.findByText('@小满 帮忙订一下');
        await addSelected('@小满 帮忙订一下');
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '小满 在吗' } });
        fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
        fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.outbox.edit' }));
        await waitFor(() => expect(chips(view.container)).toHaveLength(1));
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('小满 在吗');
        fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
        await waitFor(() => expect(sent).toHaveLength(2));
        expect(sent[1]!.entry.input.text).toBe(sent[0]!.entry.input.text);
        expect(sent[1]!.entry.input.mentions).toEqual({ all: false, botIds: [] });
      });

      it('shows a sent fragment word for word above the reply', async () => {
        mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: 'mine', isSelf: true,
          content: formatBotGroupSelectionQuotes([{ authorName: '小满', text: '<div>**原样**</div>\n@咪咪' }], '收到') })] }) });
        renderView();
        const quote = await screen.findByTestId('bot-group-selection-quote');
        expect(quote.textContent).toBe('小满: <div>**原样**</div>\n@咪咪');
        expect(quote.parentElement!.querySelector('[data-selection-quote-body]')!.textContent).toBe('收到');
      });

      it('copies a sent fragment the way it is shown, without the stored quote markers', async () => {
        const writeText = vi.fn(async () => {});
        const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
        try {
          mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: 'mine', sequence: 1,
            isSelf: true, authorName: 'Ann', content: formatBotGroupSelectionQuotes([{ authorName: '小满', text: '@咪咪 周六 8:10 有票' }], '就这班') })] }) });
          renderView();
          await screen.findByTestId('bot-group-selection-quote');
          const article = screen.getByTestId('bot-group-self-bubble').closest('article')!;
          fireEvent.pointerDown(within(article).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
          fireEvent.click(await screen.findByRole('menuitem', { name: 'chat.messageActionBar.copy' }));
          await waitFor(() => expect(writeText).toHaveBeenCalledWith('小满: @咪咪 周六 8:10 有票\n\n就这班'));
        } finally {
          if (previous) Object.defineProperty(navigator, 'clipboard', previous);
          else delete (navigator as { clipboard?: unknown }).clipboard;
        }
      });

      it('keeps topic fragments in the topic composer', async () => {
        const group = detail({ serverBacked: true });
        mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: rootId, authorName: 'Ann', content: '话题开头' }), hasMore: false,
          replies: [msg({ id: 'r1', sequence: 2, authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', threadRootId: rootId, content: '话题里的话' })] });
        render(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}>
          <section aria-label="main"><BotGroupChatView /></section>
          <section aria-label="topic"><ChatThreadPanel group={group} rootId={rootId} onClose={vi.fn()} /></section>
        </FeatureSidebarSlotProvider></Tooltip.Provider>);
        await screen.findByText('话题里的话');
        await screen.findByText('周六 8:10 有票');
        const main = screen.getByRole('region', { name: 'main' });
        const topic = screen.getByRole('region', { name: 'topic' });
        await addSelected('话题里的话');
        expect(chips(topic)).toHaveLength(1);
        expect(chips(main)).toHaveLength(0);
        await addSelected('周六 8:10 有票');
        expect(chips(topic).map(chip => chip.textContent)).toEqual([expect.stringContaining('话题里的话')]);
        expect(chips(main).map(chip => chip.textContent)).toEqual([expect.stringContaining('周六 8:10 有票')]);
        await selectText('周六 8:10 有票', '话题里的话');
        expect(screen.queryByRole('button', { name: 'chat.quote.addToChat' })).toBeNull();
      });

      it('adds the last message when the browser ends its selection at the composer', async () => {
        const view = renderView();
        const last = (await screen.findByText('@小满 帮忙订一下')).firstChild!;
        const range = document.createRange();
        range.setStart(last, 0);
        range.setEnd(view.container.querySelector('[data-chat-composer-stack]')!, 0);
        const rects = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([new DOMRect(20, 200, 80, 20)] as unknown as DOMRectList);
        document.getSelection()!.removeAllRanges();
        document.getSelection()!.addRange(range);
        fireEvent.mouseUp(document);
        fireEvent.click(await screen.findByRole('button', { name: 'chat.quote.addToChat' }));
        rects.mockRestore();
        expect(chips(view.container).map(chip => chip.textContent)).toEqual([expect.stringMatching(/咪咪.*@小满 帮忙订一下/)]);
      });

      it('offers nothing in an archived group', async () => {
        mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, archived: true }) });
        renderView();
        await screen.findByText('周六 8:10 有票');
        await selectText('周六 8:10 有票');
        expect(screen.queryByRole('button', { name: 'chat.quote.addToChat' })).toBeNull();
      });
    });

    it('pastes only the selected part of a quote into the group composer', async () => {
      const user = userEvent.setup();
      const base = detail({ serverBacked: true });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...base, messages: [
        msg({ id: 'b1', sequence: 2, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: '周六 8:10 有票' }),
        msg({ id: 'q1', sequence: 5, content: '那就这班', quote: quoteOf('b1') })] } });
      renderView();
      const block = await screen.findByTestId('bot-group-quote');
      block.focus();
      const text = within(block).getByText('周六 8:10 有票').firstChild!;
      const range = document.createRange();
      range.setStart(text, 3);
      range.setEnd(text, 7);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      try {
        fireEvent.click(block, { detail: 1 });
        const clipboard = await user.copy();
        expect(clipboard?.getData('text/plain')).toBe('8:10');
        const composer = screen.getByRole<HTMLTextAreaElement>('textbox');
        await user.click(composer);
        await user.paste(clipboard);
        expect(composer.value).toBe('8:10');
      } finally {
        selection.removeAllRanges();
      }
    });

    it('pages back to an original that is not loaded yet', async () => {
      const user = userEvent.setup();
      const base = detail({ serverBacked: true, hasMoreBefore: true });
      mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => options?.beforeSequence
        ? { ok: true, group: { ...base, hasMoreBefore: false, messages: [msg({ id: 'old1', sequence: 1, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: '很早的原文' })] } }
        : { ok: true, group: { ...base, messages: [msg({ id: 'q1', sequence: 50, content: '那就这班', quote: quoteOf('old1', { excerpt: '很早的原文', sequence: 1 }) })] } });
      renderView();
      await user.click(await screen.findByRole('button', { name: 'bots.groupChat.quote.jumpLabel:小满' }));
      await waitFor(() => expect(document.querySelector('[data-bot-group-message-id="old1"] [data-group-locate-highlight]:not([hidden])')).not.toBeNull());
      expect(mocks.getBotGroup).toHaveBeenCalledWith('g1', expect.objectContaining({ beforeSequence: 50 }));
    });

    it('re-reads an original on an older page before jumping, and stops when it was deleted meanwhile', async () => {
      const user = userEvent.setup();
      const base = detail({ serverBacked: true, hasMoreBefore: true });
      const original = msg({ id: 'old1', sequence: 1, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: '很早的原文' });
      let deleted = false;
      mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => options?.beforeSequence
        ? { ok: true, group: { ...base, hasMoreBefore: false, messages: [deleted ? { ...original, deleted: true, content: '（消息已删除）' } : original] } }
        : { ok: true, group: { ...base, messages: [msg({ id: 'q1', sequence: 50, content: '那就这班', quote: quoteOf('old1', { excerpt: '很早的原文', sequence: 1 }) })] } });
      renderView();
      await user.click(await screen.findByRole('button', { name: 'bots.groupChat.quote.jumpLabel:小满' }));
      await waitFor(() => expect(document.querySelector('[data-bot-group-message-id="old1"] [data-group-locate-highlight]:not([hidden])')).not.toBeNull());
      deleted = true;
      await user.click(screen.getByRole('button', { name: 'bots.groupChat.quote.jumpLabel:小满' }));
      await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith('bots.groupChat.quote.deleted'));
      expect(mocks.getBotGroup).toHaveBeenLastCalledWith('g1', expect.objectContaining({ beforeSequence: 2 }));
      expect(screen.getByTestId('bot-group-quote').getAttribute('data-quote-state')).toBe('deleted');
      expect(document.body.textContent).not.toContain('很早的原文');
    });

    it('holds an offline reaction on the timeline until the next normal read of the row', async () => {
      const row = msg({ id: 'root', sequence: 1, content: '群消息', reactions: [{ emoji: '👍', count: 4, me: false }] });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [row] }) });
      const react = vi.fn().mockRejectedValue(new Error('offline'));
      Object.assign(window.electronAPI.maker.chatServer, { react });
      renderView();
      const chip = await screen.findByRole('button', { name: 'bots.groupChat.server.reactionCount' });
      mocks.getBotGroup.mockClear();
      await act(async () => fireEvent.click(chip));
      expect(chip.getAttribute('aria-pressed')).toBe('true');
      expect(mocks.getBotGroup).not.toHaveBeenCalled();
      await act(async () => { mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })); });
      expect(chip.getAttribute('aria-pressed')).toBe('false');
      expect(mocks.getBotGroup).toHaveBeenCalledTimes(1);
      expect(react).toHaveBeenCalledTimes(1);
    });

    it('re-reads the opened older page after reacting to a message on it', async () => {
      const user = userEvent.setup();
      const older = msg({ id: 'old1', sequence: 1, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: '很早的消息',
        reactions: [{ emoji: '👍', count: 1, me: false }] });
      const latest = msg({ id: 'new1', sequence: 50, content: '最近的消息' });
      let server = [older];
      const base = detail({ serverBacked: true, hasMoreBefore: true });
      mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => options?.beforeSequence
        ? { ok: true, group: { ...base, hasMoreBefore: false, messages: server } }
        : { ok: true, group: { ...base, messages: [latest] } });
      const react = vi.fn(async () => { server = [{ ...older, reactions: [{ emoji: '👍', count: 2, me: true }] }]; return { ok: true }; });
      Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { react });
      renderView();
      await user.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
      const chip = await screen.findByRole('button', { name: 'bots.groupChat.server.reactionCount' });
      expect(chip.getAttribute('aria-pressed')).toBe('false');
      mocks.getBotGroup.mockClear();
      await user.click(chip);
      await waitFor(() => expect(screen.getByRole('button', { name: 'bots.groupChat.server.reactionCount' }).getAttribute('aria-pressed')).toBe('true'));
      expect(screen.getByRole('button', { name: 'bots.groupChat.server.reactionCount' }).textContent).toContain('2');
      expect(react).toHaveBeenCalledWith({ groupId: 'g1', messageId: 'old1', emoji: '👍', present: true });
      expect(mocks.getBotGroup.mock.calls.map(([, options]) => options?.beforeSequence)).toEqual([undefined, 2]);
    });

    describe('quoted originals on older pages after a push', () => {
      const original = msg({ id: 'old1', sequence: 1, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: '很早的原文' });
      const latest = msg({ id: 'q1', sequence: 50, content: '那就这班', quote: quoteOf('old1', { excerpt: '快照摘要', sequence: 1 }) });
      function serve(older: () => Promise<BotGroupMessageView[]>) {
        const base = detail({ serverBacked: true, hasMoreBefore: true });
        mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => options?.beforeSequence
          ? { ok: true, group: { ...base, hasMoreBefore: false, messages: await older() } }
          : { ok: true, group: { ...base, messages: [latest] } });
      }
      const quoteState = () => screen.getByTestId('bot-group-quote').getAttribute('data-quote-state');
      const push = () => act(async () => { mocks.pushes.forEach((listener) => listener({ groupId: 'g1', change: 'messages' })); });

      it.each([false, true])('keeps jump-to-bottom after a pending quote lookup returns (already paged: %s)', async (alreadyPaged) => {
        serve(async () => [original]);
        renderView();
        await screen.findByTestId('bot-group-quote');
        if (alreadyPaged) {
          fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
          await waitFor(() => expect(quoteState()).toBe('live'));
        }
        let finish!: (messages: BotGroupMessageView[]) => void;
        serve(() => new Promise(resolve => { finish = resolve; }));
        fireEvent.click(screen.getByTestId('bot-group-quote'));
        await waitFor(() => expect(finish).toBeTypeOf('function'));
        const scroll = screen.getByTestId('bot-group-timeline');
        Object.defineProperties(scroll, {
          scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 500 },
        });
        scroll.scrollTop = 200; fireEvent.scroll(scroll);
        scroll.scrollTo = vi.fn();
        fireEvent.click(screen.getByRole('button', { name: 'chat.jumpToBottom' }));
        await act(async () => finish([original]));
        expect(document.querySelector('[data-bot-group-message-id] [data-group-locate-highlight]:not([hidden])')).toBeNull();
        expect(mocks.toastInfo).not.toHaveBeenCalled();
        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 3000 });
        mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
          latest, msg({ id: 'arrival', sequence: 51, content: 'New tail after lookup' }),
        ] }) });
        await push();
        await screen.findByText('New tail after lookup');
        expect(scroll.scrollTop).toBe(3000);
      });

      it('drops a deleted original from the quote on a push, without a click', async () => {
        const user = userEvent.setup();
        let server = [original];
        serve(async () => server);
        renderView();
        await user.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
        await waitFor(() => expect(screen.getByTestId('bot-group-quote').textContent).toContain('很早的原文'));
        expect(quoteState()).toBe('live');
        server = [{ ...original, deleted: true, content: '（消息已删除）' }];
        await push();
        await waitFor(() => expect(quoteState()).toBe('deleted'));
        expect(document.body.textContent).not.toContain('很早的原文');
        expect(mocks.getBotGroup).toHaveBeenLastCalledWith('g1', { beforeSequence: 2 });
      });

      it('follows an edited original on a push', async () => {
        const user = userEvent.setup();
        let server = [original];
        serve(async () => server);
        renderView();
        await user.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
        await waitFor(() => expect(screen.getByTestId('bot-group-quote').textContent).toContain('很早的原文'));
        server = [{ ...original, content: '改过的原文' }];
        await push();
        await waitFor(() => expect(screen.getByTestId('bot-group-quote').textContent).toContain('改过的原文'));
        expect(quoteState()).toBe('live');
      });

      it('falls back to the snapshot and never jumps when the original cannot be re-read', async () => {
        const user = userEvent.setup();
        let fail = false;
        serve(async () => { if (fail) throw new Error('offline'); return [original]; });
        renderView();
        await user.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
        await waitFor(() => expect(quoteState()).toBe('live'));
        fail = true;
        await push();
        await waitFor(() => expect(quoteState()).toBe('snapshot'));
        expect(screen.getByTestId('bot-group-quote').textContent).toContain('快照摘要');
        await user.click(screen.getByTestId('bot-group-quote'));
        await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.timeline.loadEarlierFailed'));
        expect(document.querySelector('[data-bot-group-message-id] [data-group-locate-highlight]:not([hidden])')).toBeNull();
      });

      it('re-checks every quoted original across all opened pages on a single push', async () => {
        const user = userEvent.setup();
        const originals = [400, 300, 200, 100].map((sequence, index) => msg({ id: `o${index}`, sequence, authorKind: 'bot',
          authorBotId: 'xiaoman', authorName: '小满', content: `原文${index}` }));
        const quotes = originals.map((original, index) => msg({ id: `q${index}`, sequence: 501 + index, content: `回复${index}`,
          quote: quoteOf(original.id, { excerpt: `快照${index}`, sequence: original.sequence }) }));
        let server = originals;
        const base = detail({ serverBacked: true, hasMoreBefore: true });
        mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => {
          if (!options?.beforeSequence) return { ok: true, group: { ...base, messages: quotes } };
          const page = server.filter((message) => message.sequence < options.beforeSequence!).slice(0, 1);
          return { ok: true, group: { ...base, hasMoreBefore: page[0]!.sequence > 100, messages: page } };
        });
        renderView();
        for (let page = 0; page < 4; page += 1) {
          await user.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
          await screen.findByText(`原文${page}`, { selector: '[data-markdown]' });
        }
        server = originals.map((original, index) => index % 2 === 0
          ? { ...original, deleted: true, content: '（消息已删除）' } : { ...original, content: `改过${index}` });
        mocks.getBotGroup.mockClear();
        await push();
        await waitFor(() => expect(screen.getAllByTestId('bot-group-quote').map((block) => block.getAttribute('data-quote-state')))
          .toEqual(['deleted', 'live', 'deleted', 'live']));
        const blocks = screen.getAllByTestId('bot-group-quote');
        expect(blocks[1]!.textContent).toContain('改过1');
        expect(blocks[3]!.textContent).toContain('改过3');
        expect(document.body.textContent).not.toMatch(/原文0|原文2/);
        expect(mocks.getBotGroup.mock.calls.map(([, options]) => options?.beforeSequence).filter(Boolean)).toEqual([401, 301, 201, 101]);
      });

      it('shows a 话题 root\'s quote from the same verified messages', async () => {
        const user = userEvent.setup();
        let server = [original];
        serve(async () => server);
        mocks.thread.mockImplementation(async () => ({ ok: true, root: latest, replies: [], hasMore: false }));
        renderView();
        await user.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
        await waitFor(() => expect(quoteState()).toBe('live'));
        server = [{ ...original, deleted: true, content: '（消息已删除）' }];
        await push();
        await waitFor(() => expect(quoteState()).toBe('deleted'));
        const row = document.querySelector('[data-bot-group-message-id="q1"]') as HTMLElement;
        await user.click(within(row).getByRole('button', { name: 'bots.groupChat.server.startTopic' }));
        const panel = await screen.findByRole('complementary');
        await waitFor(() => expect(within(panel).getByTestId('bot-group-quote').getAttribute('data-quote-state')).toBe('deleted'));
        expect(panel.textContent).not.toContain('快照摘要');
      });

      it('lets a newer push win over an older re-read that answers late', async () => {
        const user = userEvent.setup();
        const pending: Array<(page: BotGroupMessageView[]) => void> = [];
        let paging = true;
        serve(() => paging ? Promise.resolve([original]) : new Promise((resolve) => pending.push(resolve)));
        renderView();
        await user.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
        await waitFor(() => expect(quoteState()).toBe('live'));
        paging = false;
        await push();
        await waitFor(() => expect(pending).toHaveLength(1));
        await push();
        await waitFor(() => expect(pending).toHaveLength(2));
        await act(async () => pending[1]!([{ ...original, deleted: true, content: '（消息已删除）' }]));
        await waitFor(() => expect(quoteState()).toBe('deleted'));
        await act(async () => pending[0]!([original]));
        expect(quoteState()).toBe('deleted');
        expect(document.body.textContent).not.toContain('很早的原文');
      });
    });

    it('says the original is out of reach instead of jumping elsewhere', async () => {
      const user = userEvent.setup();
      const base = detail({ serverBacked: true, hasMoreBefore: true });
      mocks.getBotGroup.mockImplementation(async (_id: string, options?: { beforeSequence?: number }) => options?.beforeSequence
        ? { ok: true, group: { ...base, hasMoreBefore: false, messages: [msg({ id: 'other', sequence: 3, content: '别的消息' })] } }
        : { ok: true, group: { ...base, messages: [msg({ id: 'q1', sequence: 50, content: '那就这班', quote: quoteOf('gone', { excerpt: '看不到的原文', sequence: 2 }) })] } });
      renderView();
      await user.click(await screen.findByRole('button', { name: 'bots.groupChat.quote.jumpLabel:小满' }));
      await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith('bots.groupChat.quote.unavailable'));
      expect(document.querySelector('[data-bot-group-message-id] [data-group-locate-highlight]:not([hidden])')).toBeNull();
    });

    it('sends the original quote and both attachments after dropping a plugin image into an empty reply', async () => {
      const url = 'xdt-image://cache/reply.png';
      Object.assign(window.electronAPI, {
        ghosts: { resolvePanelMedia: async () => ({ url: 'cindy-media://blobs/reply.png' }) },
        cacheMediaForSession: async () => ({ name: 'reply.png', ext: '.png', size: 42, url }),
      });
      const view = renderView();
      fireEvent.click(await quoteButton());
      const input = screen.getByRole('textbox');
      fireEvent.change(input, { target: { value: '' } });
      pickFiles([diskFile('reply-note.txt', 'text/plain')]);
      await screen.findByText('reply-note.txt');
      const scope = botGroupAttachmentScope('g1');
      const quote = getDraft(scope)?.botGroupQuote;
      expect(quote?.messageId).toBe('b1');
      const uri = `cindy-ghost://helper/preview/${'a'.repeat(64)}.png`;
      fireEvent.drop(view.container.querySelector('main')!, { dataTransfer: {
        types: [GHOST_MEDIA_HANDOVER_MIME],
        getData: (type: string) => type === GHOST_MEDIA_HANDOVER_MIME ? JSON.stringify({ uri, sourceToken: 'source' }) : '',
      } });
      await waitFor(() => expect(getDraft(scope)?.attachments).toHaveLength(2));
      expect(getDraft(scope)?.botGroupQuote).toBe(quote);
      expect(screen.getByTestId('bot-group-quote-preview').textContent).toContain('周六 8:10 有票');
      fireEvent.change(input, { target: { value: '那就这班' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledOnce());
      expect(lastSend()).toMatchObject({
        text: '那就这班', quote: { messageId: 'b1' },
        attachments: [{ name: 'reply-note.txt' }, { name: 'reply.png', url }],
      });
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
    });

    it.each(['', '那就这班'])('restores its own unsent quote after switching groups (text: %j)', async (draft) => {
      const user = userEvent.setup();
      let view = renderView();
      await user.click(await quoteButton());
      fireEvent.change(screen.getByRole('textbox'), { target: { value: draft } });
      expect(screen.getByTestId('bot-group-quote-preview')).toBeTruthy();
      expect(getDraftPresence(botGroupAttachmentScope('g1'))).toBe(true);
      if (draft) {
        pickFiles([diskFile('reply-note.txt', 'text/plain')]);
        await waitFor(() => expect(getDraft(botGroupAttachmentScope('g1'))?.attachments).toHaveLength(1));
        expect(getDraft(botGroupAttachmentScope('g1'))?.botGroupQuote?.messageId).toBe('b1');
      }
      view.unmount();
      mocks.groupId = 'g2';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ id: 'g2', serverBacked: true }) });
      view = renderView();
      await screen.findByText('周六 8:10 有票');
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
      await user.keyboard('x');
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
      view.unmount();
      mocks.groupId = 'g1';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
      view = renderView();
      const composer = await screen.findByRole('textbox') as HTMLTextAreaElement;
      expect(composer.value).toBe(draft);
      expect(screen.queryByTestId('bot-group-quote-preview')?.textContent).toContain('周六 8:10 有票');
      expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
      if (!draft) fireEvent.change(composer, { target: { value: '那就这班' } });
      await user.type(composer, '{Enter}');
      await waitFor(() => expect(lastSend()).toMatchObject({ groupId: 'g1', quote: { messageId: 'b1' } }));
      await waitFor(() => expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull());
      view.unmount();
      renderView();
      await screen.findByRole('textbox');
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
    });

    it('drops a sent quote from the group draft even when the page was left while main saved it', async () => {
      const user = userEvent.setup();
      const { enqueues, release } = gateEnqueue();
      let view = renderView();
      await user.click(await quoteButton());
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '就这班' } });
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
      await waitFor(() => expect(enqueues).toHaveLength(1));
      expect(getDraft(botGroupAttachmentScope('g1'))?.botGroupQuote?.messageId).toBe('b1');
      view.unmount();
      mocks.groupId = 'g2';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ id: 'g2', serverBacked: true }) });
      view = renderView();
      await screen.findByRole('textbox');
      await act(async () => { release(); });
      view.unmount();
      mocks.groupId = 'g1';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
      view = renderView();
      const composer = await screen.findByRole('textbox') as HTMLTextAreaElement;
      expect(screen.queryByTestId('bot-group-quote-preview')).toBeNull();
      expect(getDraft(botGroupAttachmentScope('g1'))?.botGroupQuote).toBeUndefined();
      fireEvent.change(composer, { target: { value: '下一句' } });
      fireEvent.keyDown(composer, { key: 'Enter' });
      await waitFor(() => expect(lastSend()).toMatchObject({ groupId: 'g1', text: '下一句' }));
      expect(lastSend().quote).toBeUndefined();
    });

    it('keeps a quote picked while the earlier send was still being saved', async () => {
      const user = userEvent.setup();
      const g1 = detail({ serverBacked: true, messages: [...detail().messages, msg({ id: 'b2', sequence: 5, authorKind: 'bot',
        authorBotId: 'xiaoman', authorName: '小满', content: '周日 9:00 也有票' })] });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: g1 });
      const { enqueues, release } = gateEnqueue();
      let view = renderView();
      await user.click(await quoteButton());
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '就这班' } });
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
      await waitFor(() => expect(enqueues).toHaveLength(1));
      view.unmount();
      mocks.groupId = 'g2';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ id: 'g2', serverBacked: true }) });
      view = renderView();
      await screen.findByRole('textbox');
      view.unmount();
      mocks.groupId = 'g1';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: g1 });
      view = renderView();
      await screen.findByText('周日 9:00 也有票');
      await user.click(await quoteButton('b2'));
      expect(screen.getByTestId('bot-group-quote-preview').textContent).toContain('周日 9:00 也有票');
      await act(async () => { release(); });
      expect(getDraft(botGroupAttachmentScope('g1'))?.botGroupQuote?.messageId).toBe('b2');
      expect(screen.getByTestId('bot-group-quote-preview').textContent).toContain('周日 9:00 也有票');
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
      await waitFor(() => expect(lastSend()).toMatchObject({ groupId: 'g1', quote: { messageId: 'b2' } }));
    });

    it('keeps the quote when the message never entered the outbox', async () => {
      const user = userEvent.setup();
      const { enqueues, release } = gateEnqueue('reject');
      renderView();
      await user.click(await quoteButton());
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '就这班' } });
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
      await waitFor(() => expect(enqueues).toHaveLength(1));
      await act(async () => { release(); });
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.composer.sendFailed'));
      expect(screen.getByTestId('bot-group-quote-preview')).toBeTruthy();
      expect(getDraft(botGroupAttachmentScope('g1'))?.botGroupQuote?.messageId).toBe('b1');
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('就这班');
    });
  });

  describe('分工', () => {
    it.each([undefined, 'work'] as const)('shows the organizer’s plan card and starts or skips the open plan (kind=%s)', async (kind) => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(plan(kind ? { kind } : {})) });
      renderView();
      const card = await screen.findByTestId('bot-group-plan');
      expect(card.textContent).toContain('bots.groupChat.plan.intro');
      expect(card.textContent).toContain('想清楚这页讲什么');
      expect(card.textContent).toContain('画设计稿');
      expect(within(card.closest('article')!).getByText('bots.groupChat.organizer')).toBeTruthy();
      expect(screen.getByText('bots.groupChat.plan.editHint')).toBeTruthy();
      expect(screen.getByText('bots.groupChat.plan.pauseNote')).toBeTruthy();
      expect(screen.getByRole('textbox').getAttribute('placeholder')).toBe(
        'bots.groupChat.composer.placeholderPlanProposed',
      );

      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.plan.start' }));
      await waitFor(() => expect(mocks.startBotGroupPlan).toHaveBeenCalledWith({ groupId: 'g1', planId: 'p1' }));
      await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(2));

      await waitFor(() =>
        expect(
          (screen.getByRole('button', { name: 'bots.groupChat.plan.dismiss' }) as HTMLButtonElement).disabled,
        ).toBe(false),
      );
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.plan.dismiss' }));
      await waitFor(() => expect(mocks.dismissBotGroupPlan).toHaveBeenCalledWith({ groupId: 'g1', planId: 'p1' }));
    });

    it.each([true, false])('renders a human-signed plan with organizer and controls (self=%s)', async (isSelf) => {
      const group = withPlan(plan());
      group.messages = group.messages.map(message => message.kind === 'plan'
        ? { ...message, authorKind: 'user', authorBotId: null, authorName: 'Human creator', isSelf } : message);
      mocks.getBotGroup.mockResolvedValue({ ok: true, group });
      renderView();
      const card = await screen.findByTestId('bot-group-plan');
      expect(card.closest('article')?.textContent).toContain('咪咪');
      expect(card.closest('article')?.textContent).not.toContain('Human creator');
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.plan.start' }));
      await waitFor(() => expect(mocks.startBotGroupPlan).toHaveBeenCalledWith({ groupId: 'g1', planId: 'p1' }));
      await waitFor(() => expect((screen.getByRole('button', { name: 'bots.groupChat.plan.dismiss' }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.plan.dismiss' }));
      await waitFor(() => expect(mocks.dismissBotGroupPlan).toHaveBeenCalledWith({ groupId: 'g1', planId: 'p1' }));
    });

    it('keeps human-signed superseded plans visible and read-only', async () => {
      const group = withPlan(plan({ status: 'superseded' }));
      group.messages = group.messages.map(message => message.kind === 'plan' ? { ...message, authorKind: 'user', authorBotId: null } : message);
      mocks.getBotGroup.mockResolvedValue({ ok: true, group });
      renderView();
      expect(await screen.findByText('bots.groupChat.plan.superseded')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'bots.groupChat.plan.start' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'bots.groupChat.plan.dismiss' })).toBeNull();
    });

    it('explains a failed plan action and re-reads the group', async () => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(plan()) });
      mocks.startBotGroupPlan.mockResolvedValue({ ok: false, errorCode: 'PLAN_CLOSED', message: '' });
      renderView();
      fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.plan.start' }));
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.errors.planClosed'));
      await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(2));
    });

    it('hands a step to another teammate or removes it from the step menu', async () => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(plan()) });
      renderView();
      const steps = await screen.findAllByTestId('bot-group-plan-step');
      fireEvent.pointerDown(steps[1]!, { button: 0, ctrlKey: false });
      expect(await screen.findByText('bots.groupChat.plan.stepMenuTitle')).toBeTruthy();
      fireEvent.click(screen.getByRole('menuitem', { name: '咪咪' }));
      await waitFor(() =>
        expect(mocks.editBotGroupPlanStep).toHaveBeenCalledWith({
          groupId: 'g1',
          planId: 'p1',
          position: 1,
          action: 'reassign',
          botId: 'mimi',
        }),
      );

      await waitFor(() =>
        expect((screen.getAllByTestId('bot-group-plan-step')[0] as HTMLButtonElement).disabled).toBe(false),
      );
      fireEvent.pointerDown(screen.getAllByTestId('bot-group-plan-step')[0]!, { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.plan.removeStep' }));
      await waitFor(() =>
        expect(mocks.editBotGroupPlanStep).toHaveBeenLastCalledWith({
          groupId: 'g1',
          planId: 'p1',
          position: 0,
          action: 'remove',
        }),
      );
    });

    it('keeps the last step: removing it is disabled with a reason', async () => {
      const single = plan({ steps: [plan().steps[0]!] });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(single) });
      renderView();
      const [step] = await screen.findAllByTestId('bot-group-plan-step');
      fireEvent.pointerDown(step!, { button: 0, ctrlKey: false });
      const remove = await screen.findByRole('menuitem', { name: /bots\.groupChat\.plan\.removeStep/ });
      expect(remove.getAttribute('aria-disabled')).toBe('true');
      expect(remove.textContent).toContain('bots.groupChat.plan.keepOneStep');
    });

    it.each([
      ['a short queue', 2, 2, false],
      ['a long queue after its first five turns', 7, 3, true],
    ] as const)('shows %s on its own, folded to the turns that matter', async (_label, count, shown, foldable) => {
      const base = plan().steps;
      const done = count > 5 ? 5 : 1;
      const queue = plan({
        status: 'waiting', currentStep: done - 1, kind: 'talk', canManage: true,
        steps: Array.from({ length: count }, (_, position) => ({ ...base[position % 2]!, position, task: '',
          status: position < done ? 'done' as const : 'pending' as const })),
      });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(queue) });
      renderView();
      const card = await screen.findByTestId('bot-group-arrangement');
      expect(card.closest('article')).toBeNull();
      expect(card.textContent).not.toContain('bots.groupChat.plan.intro');
      expect(card.textContent).toContain('bots.groupChat.plan.talkTitle');
      expect(card.textContent).toContain('bots.groupChat.plan.queueWaiting');
      expect(card.querySelectorAll('li')).toHaveLength(shown);
      expect(screen.getByTestId('bot-group-plan-follow-up')).toBeTruthy();
      const fold = screen.queryByTestId('bot-group-plan-fold');
      expect(!!fold).toBe(foldable);
      if (fold) {
        fireEvent.click(fold);
        expect(card.querySelectorAll('li')).toHaveLength(count);
      }
    });

    it('tells a skipped discussion turn apart from one that posted a message', async () => {
      const base = plan().steps[0]!;
      const queue = plan({
        status: 'waiting', currentStep: 1, kind: 'talk', canManage: true,
        steps: [
          { ...base, position: 0, task: '', status: 'done', resultMessageId: null },
          { ...base, position: 1, task: '', status: 'done', resultMessageId: '90000000-0000-4000-8000-000000000001' },
          { ...base, position: 2, task: '', status: 'pending' },
        ],
      });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(queue) });
      renderView();
      const card = await screen.findByTestId('bot-group-arrangement');
      const steps = within(card).getAllByTestId('bot-group-plan-step');
      expect(steps[0]?.textContent).toContain('bots.groupChat.plan.stepSkipped');
      expect(steps[0]?.textContent).not.toContain('bots.groupChat.plan.stepSpoken');
      expect(steps[1]?.textContent).toContain('bots.groupChat.plan.stepSpoken');
    });

    it.each([[true, 1], [false, 0]] as const)('offers skipping a waiting queue turn only to a manager (canManage=%s)', async (canManage, buttons) => {
      const base = plan().steps;
      const queue = plan({
        status: 'waiting', currentStep: 0, kind: 'talk', canManage, supportsPendingSkip: true,
        steps: [{ ...base[0]!, task: '', status: 'done' }, { ...base[1]!, task: '', status: 'pending' }],
      });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(queue) });
      renderView();
      const card = await screen.findByTestId('bot-group-arrangement');
      const pending = within(card).getAllByTestId('bot-group-plan-step')[1]!;
      fireEvent.pointerDown(pending, { button: 0, ctrlKey: false });
      expect(screen.queryAllByRole('menu')).toHaveLength(0);
      const skips = within(pending).queryAllByRole('button', { name: /bots\.groupChat\.plan\.skipTurnLabel/ });
      expect(skips).toHaveLength(buttons);
      if (skips[0]) {
        fireEvent.click(skips[0]);
        await waitFor(() => expect(mocks.editBotGroupPlanStep).toHaveBeenCalledWith({
          groupId: 'g1', planId: 'p1', position: 1, action: 'skip', executionId: undefined,
        }));
      } else expect(mocks.editBotGroupPlanStep).not.toHaveBeenCalled();
    });

    it('offers the next step after a hand-off and opens its files inside the work directory', async () => {
      const waiting = plan({
        status: 'waiting',
        currentStep: 0,
        workDir: '/work/site',
        steps: [
          { ...plan().steps[0]!, status: 'done' },
          { ...plan().steps[1]!, status: 'pending' },
        ],
      });
      const handoff = msg({
        id: 'h1',
        sequence: 11,
        authorKind: 'bot',
        authorBotId: 'mimi',
        authorName: '咪咪',
        content: '想好了，页面分三段',
        planId: 'p1',
        files: ['docs/页面想法.md', '../secret.txt'],
      });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(waiting, [handoff]) });
      renderView();

      const row = await screen.findByTestId('bot-group-plan-follow-up');
      expect(row.textContent).toContain('bots.groupChat.timeline.nextStep');
      expect(row.textContent).toContain('小满');
      expect(row.textContent).toContain('画设计稿');
      expect(screen.queryByRole('button', { name: 'bots.groupChat.plan.start' })).toBeNull();
      expect(screen.getByTestId('bot-group-plan').textContent).toContain('bots.groupChat.plan.stepDone');
      expect(screen.getByRole('textbox').getAttribute('placeholder')).toBe(
        'bots.groupChat.composer.placeholderPlanWaiting:咪咪',
      );

      fireEvent.click(screen.getByRole('button', { name: '页面想法.md' }));
      await waitFor(() => expect(mocks.openPath).toHaveBeenCalledWith('/work/site/docs/页面想法.md'));
      fireEvent.click(screen.getByRole('button', { name: 'secret.txt' }));
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.files.openFailed'));
      expect(mocks.openPath).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.continuePlan' }));
      await waitFor(() => expect(mocks.continueBotGroupPlan).toHaveBeenCalledWith({ groupId: 'g1', planId: 'p1' }));
      await waitFor(() =>
        expect(
          (screen.getByRole('button', { name: 'bots.groupChat.timeline.endPlan' }) as HTMLButtonElement).disabled,
        ).toBe(false),
      );
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.endPlan' }));
      await waitFor(() => expect(mocks.dismissBotGroupPlan).toHaveBeenCalledWith({ groupId: 'g1', planId: 'p1' }));
    });

    it('lets a step that did not finish change hands before 重试, without removing steps', async () => {
      const failed = plan({
        status: 'waiting',
        currentStep: 1,
        steps: [
          { ...plan().steps[0]!, status: 'done' },
          { ...plan().steps[1]!, status: 'failed' },
        ],
      });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(failed) });
      renderView();
      const steps = await screen.findAllByTestId('bot-group-plan-step');
      expect(steps[0]!.tagName).toBe('DIV');
      expect(steps[1]!.tagName).toBe('BUTTON');
      fireEvent.pointerDown(steps[1]!, { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole('menuitem', { name: '咪咪' }));
      await waitFor(() =>
        expect(mocks.editBotGroupPlanStep).toHaveBeenCalledWith({
          groupId: 'g1',
          planId: 'p1',
          position: 1,
          action: 'reassign',
          botId: 'mimi',
        }),
      );
      fireEvent.pointerDown(screen.getAllByTestId('bot-group-plan-step')[1]!, { button: 0, ctrlKey: false });
      await screen.findByText('bots.groupChat.plan.stepMenuTitle');
      expect(screen.queryByRole('menuitem', { name: /bots\.groupChat\.plan\.removeStep/ })).toBeNull();
    });

    it('offers a retry when a step did not finish', async () => {
      const failed = plan({
        status: 'waiting',
        currentStep: 1,
        steps: [
          { ...plan().steps[0]!, status: 'done' },
          { ...plan().steps[1]!, status: 'failed' },
        ],
      });
      const notice = msg({
        id: 'n-step',
        sequence: 12,
        kind: 'notice',
        authorKind: 'system',
        authorName: '小满',
        noticeCode: 'member-timeout',
        planId: 'p1',
      });
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(failed, [notice]) });
      renderView();
      const row = await screen.findByTestId('bot-group-plan-follow-up');
      expect(row.textContent).toContain('bots.groupChat.timeline.stepFailed:小满');
      expect(screen.getByText('bots.groupChat.notice.stepTimeout:小满')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.retryStep' }));
      await waitFor(() => expect(mocks.retryBotGroupPlan).toHaveBeenCalledWith({ groupId: 'g1', planId: 'p1' }));
    });

    it('closes a finished plan with a divider and shows plan notices', async () => {
      const done = plan({
        status: 'done',
        currentStep: 1,
        steps: plan().steps.map((step) => ({ ...step, status: 'done' as const })),
      });
      const extra = [
        msg({ id: 'end', sequence: 13, kind: 'plan-end', authorKind: 'system', planId: 'p1' }),
        msg({ id: 'nf', sequence: 14, kind: 'notice', authorKind: 'system', authorName: '咪咪', noticeCode: 'plan-failed' }),
        msg({ id: 'ns', sequence: 15, kind: 'notice', authorKind: 'system', noticeCode: 'plan-stopped' }),
        msg({
          id: 'nw',
          sequence: 16,
          kind: 'notice',
          authorKind: 'system',
          authorName: '小满',
          noticeCode: 'workdir-unavailable',
          planId: 'p1',
        }),
      ];
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(done, extra) });
      renderView();
      expect((await screen.findByTestId('bot-group-plan-end')).textContent).toBe('bots.groupChat.timeline.planDone');
      expect(screen.getByText('bots.groupChat.notice.planFailed:咪咪')).toBeTruthy();
      expect(screen.getByText(/^bots\.groupChat\.notice\.planStopped/)).toBeTruthy();
      expect(screen.getByText('bots.groupChat.notice.workdirUnavailable:小满')).toBeTruthy();
      expect(screen.queryByTestId('bot-group-plan-follow-up')).toBeNull();
      expect(screen.getByTestId('bot-group-plan').getAttribute('data-plan-status')).toBe('done');
      expect(screen.getByRole('textbox').getAttribute('placeholder')).toBe('bots.groupChat.composer.placeholder');
    });

    it('marks replaced and skipped plans instead of offering actions', async () => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(plan({ status: 'superseded' })) });
      renderView();
      expect(await screen.findByText('bots.groupChat.plan.superseded')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'bots.groupChat.plan.start' })).toBeNull();
      expect(screen.queryAllByRole('button').some((button) => button.dataset.testid === 'bot-group-plan-step')).toBe(false);
    });

    it('shows who is planning or doing a step, with the step’s pending confirmation', async () => {
      mocks.getBotGroup.mockResolvedValue({
        ok: true,
        group: detail({
          speakingBotIds: ['mimi', 'xiaoman'],
          round: {
            status: 'running',
            speakers: [
              { botId: 'mimi', sessionId: null, activity: 'planning' },
              { botId: 'xiaoman', sessionId: 'plan-xiaoman', activity: 'step' },
            ],
            canContinue: false,
          },
        }),
      });
      renderView();
      const rows = await screen.findAllByTestId('bot-group-speaking');
      expect(rows.map((row) => row.getAttribute('data-activity'))).toEqual(['planning']);
      const step = await screen.findByTestId('bot-group-progress');
      expect(step.textContent).toContain('小满');
      expect(rows[0]!.textContent).toContain('bots.groupChat.speaking.planning');
      expect(rows[0]!.textContent).not.toContain('bots.groupChat.speaking.planning:');
      expect(step.textContent).not.toContain('bots.groupChat.speaking.planning');
      expect(screen.getAllByTestId('pending-interaction').map((node) => node.textContent)).toEqual(['plan-xiaoman']);
    });

    it('re-reads the timeline on a plan change', async () => {
      renderView();
      await screen.findByText('周六 8:10 有票');
      act(() => mocks.pushes.forEach((push) => push({ groupId: 'g1', change: 'plan' })));
      await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(2));
    });
  });

  it('offers retry for an unavailable organization catalog without blocking public plugins', async () => {
    const query = vi.fn().mockResolvedValue({ items: [], nextCursor: null, organizationAccessError: 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE' });
    Object.assign(window.electronAPI, { pluginMarket: { query } });
    renderView();
    await screen.findByRole('textbox');
    fireEvent.pointerDown(screen.getByRole('button', { name: 'bots.groupChat.composer.more' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.composer.sendPlugin' }));
    await screen.findByText('bots.groupChat.composer.noPlugins');
    fireEvent.click(screen.getByText('bots.groupChat.composer.organizationPlugins'));
    fireEvent.click(await screen.findByText('commonUi.retry'));
    await waitFor(() => expect(query).toHaveBeenCalledTimes(3));
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'organization' }));
  });

  it.each(['', 'Take a look'])('restores the selected plugin with a group draft on remount (%s)', async caption => {
    const item = { pluginId: 'c' + '2'.repeat(24), name: 'Org Calendar', scope: 'organization', sourceType: 'server', icon: null };
    const market = { query: vi.fn().mockResolvedValue({ items: [item], nextCursor: null }), detail: vi.fn().mockResolvedValue(item) };
    Object.assign(window.electronAPI, { pluginMarket: market });
    const view = renderView();
    const input = await screen.findByRole('textbox');
    if (caption) fireEvent.change(input, { target: { value: caption } });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'bots.groupChat.composer.more' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.composer.sendPlugin' }));
    fireEvent.click(await screen.findByText('bots.groupChat.composer.organizationPlugins'));
    fireEvent.click(await screen.findByText(item.name));
    view.unmount();
    const restored = renderView();
    expect((await screen.findByRole('textbox') as HTMLTextAreaElement).value).toBe(caption);
    expect(screen.getByText(item.name)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(market.detail).toHaveBeenCalledWith(item.pluginId);
    expect(lastSend()).toMatchObject({ text: caption, pluginCard: { data: { pluginId: item.pluginId, scope: 'organization' } } });
    restored.unmount();
    expect(getDraft(botGroupAttachmentScope('g1'))?.botGroupPlugin).toBeUndefined();
  });

  it.each(['unchanged', 'edited'])('settles an earlier plugin send after navigation with the draft %s', async mode => {
    let release!: () => void;
    window.electronAPI.maker.botGroupOutbox = async () => [];
    window.electronAPI.maker.botGroupOutboxCommand = async request => {
      if (request.action === 'enqueue') await new Promise<void>(resolve => { release = resolve; });
      return { ...localResult(request, []), accepted: true };
    };
    const key = botGroupAttachmentScope('g1');
    saveDraft(key, { text: botGroupDraftDoc('Try this'), attachments: [], botGroupPlugin: {
      pluginId: 'c' + '2'.repeat(24), name: 'Calendar', organization: false, reference: 'https://share.cindy.app/s/' + 't'.repeat(32),
    } });
    const first = renderView();
    await screen.findByText('Calendar');
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(release).toBeTypeOf('function'));
    first.unmount();
    const second = renderView();
    const input = await screen.findByRole('textbox') as HTMLTextAreaElement;
    if (mode === 'edited') {
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.composer.removePlugin' }));
      fireEvent.change(input, { target: { value: 'new draft' } });
      await waitFor(() => expect(getDraft(key)?.text).toEqual(botGroupDraftDoc('new draft')));
    }
    await act(async () => release());
    expect(screen.queryByText('Calendar')).toBeNull();
    expect(input.value).toBe(mode === 'edited' ? 'new draft' : '');
    second.unmount();
    expect(getDraft(key)?.botGroupPlugin).toBeUndefined();
    expect(getDraft(key)?.text).toEqual(mode === 'edited' ? botGroupDraftDoc('new draft') : null);
  });

  it('sends an organization plugin by ID only, rechecking membership before sending', async () => {
    const item = { pluginId: 'c' + '2'.repeat(24), name: 'Org Calendar', scope: 'organization', sourceType: 'server', icon: null };
    const market = { query: vi.fn().mockResolvedValue({ items: [item, { ...item, scope: 'personal', name: 'Personal' }], nextCursor: null }),
      detail: vi.fn().mockRejectedValueOnce(Error('NOT_FOUND')).mockResolvedValue(item), prepareShare: vi.fn() };
    Object.assign(window.electronAPI, { pluginMarket: market });
    renderView();
    await screen.findByRole('textbox');
    fireEvent.pointerDown(screen.getByRole('button', { name: 'bots.groupChat.composer.more' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.composer.sendPlugin' }));
    fireEvent.click(await screen.findByText('bots.groupChat.composer.organizationPlugins'));
    fireEvent.click(await screen.findByText(item.name));
    expect(market.query).toHaveBeenCalledWith(expect.objectContaining({ scope: 'organization' }));
    expect(screen.queryByText('Personal')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(market.detail).toHaveBeenCalledWith(item.pluginId));
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(lastSend()).toMatchObject({ text: '', pluginCard: { data: { pluginId: item.pluginId, scope: 'organization' } } });
    expect(market.prepareShare).not.toHaveBeenCalled();
  });

  it('batches repeated enterprise cards and keeps their layout during a foreground check', async () => {
    const pluginId = 'c' + '6'.repeat(24);
    const plugin = { pluginId, name: 'Office hours', description: null };
    const groupPreviews = vi.fn().mockResolvedValueOnce([plugin]);
    Object.assign(window.electronAPI, { pluginMarket: { groupPreviews } });
    const group = detail({ messages: [1, 2].map(sequence => msg({ id: 'p' + sequence, sequence,
      content: '[[cindy:org-plugin:' + pluginId + ']]' })) });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    renderView();
    await waitFor(() => expect(screen.getAllByText(plugin.name)).toHaveLength(2));
    expect(groupPreviews).toHaveBeenCalledExactlyOnceWith([pluginId], 'organization');
    let finish!: (items: typeof plugin[]) => void;
    groupPreviews.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.focus(window);
    await waitFor(() => expect(groupPreviews).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText(plugin.name)).toHaveLength(2);
    await act(async () => finish([]));
    expect(screen.queryByText(plugin.name)).toBeNull();
    expect(screen.getAllByText('bots.groupChat.composer.organizationPluginDenied')).toHaveLength(2);
  });

  it('hides all copies after a denied click even if an older refresh succeeds later', async () => {
    const pluginId = 'c' + '5'.repeat(24);
    const plugin = { pluginId, name: 'Room bookings', description: null };
    let finish!: (items: typeof plugin[]) => void;
    const groupPreviews = vi.fn().mockResolvedValueOnce([plugin])
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const detailRead = vi.fn().mockRejectedValue(Error('NOT_FOUND'));
    Object.assign(window.electronAPI, { pluginMarket: { groupPreviews, detail: detailRead } });
    const group = detail({ messages: [1, 2].map(sequence => msg({ id: 'p' + sequence, sequence,
      content: '[[cindy:org-plugin:' + pluginId + ']]' })) });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    renderView();
    await waitFor(() => expect(screen.getAllByText(plugin.name)).toHaveLength(2));
    fireEvent.focus(window);
    await waitFor(() => expect(groupPreviews).toHaveBeenCalledTimes(2));
    await act(async () => { fireEvent.click(screen.getAllByText(plugin.name)[0]!); });
    expect(detailRead).toHaveBeenCalledWith(pluginId);
    await act(async () => finish([plugin]));
    expect(screen.queryAllByText(plugin.name)).toHaveLength(0);
    expect(screen.getAllByText('bots.groupChat.composer.organizationPluginDenied')).toHaveLength(2);
  });

  it('reuses public market previews across group visits, respects freshness and never substitutes a preview for details', async () => {
    const { pluginCatalogMemory, pluginCatalogOwnerKey, resetPluginCatalogMemoryForTest } = await import('../../plugin/lib/pluginCatalogMemory');
    const { marketDetailCacheFor } = await import('../../plugin/lib/marketDetailCache');
    const key = pluginCatalogOwnerKey('cloud', 'account-a', 1, 'en');
    const catalog = pluginCatalogMemory(key, 'local');
    onTestFinished(() => { resetPluginCatalogMemoryForTest(); });
    const native = (id: string, sequence: number) => msg({ id, sequence, content: '[插件]', pluginCard: {
      type: 'card', namespace: 'cindy.plugin', schemaRevision: 1, fallback: '[插件]', data: { scope: 'public', pluginId: id },
    } });
    const item = (ch: string, name: string) => ({ pluginId: 'c' + ch.repeat(24), releaseId: 'c' + ch.repeat(23) + '1', name, description: null, scope: 'public', sourceType: 'server' });
    const page = item('j', 'Market page'), detailItem = item('k', 'Market detail');
    const installed = item('l', 'Installed'), missing = item('u', 'Loaded only in chat');
    catalog.browser.current.pages.set(0, [page, { ...missing, scope: 'organization', name: 'Private' }] as any);
    catalog.browser.current.refreshedAt = Date.now();
    catalog.snapshot = { items: [installed] } as any;
    catalog.snapshotAt = Date.now();
    await marketDetailCacheFor(key).load(detailItem.pluginId, async () => detailItem as any);
    const groupPreviews = vi.fn().mockResolvedValueOnce([missing]).mockReturnValue(new Promise(() => {}));
    const publicSharePreview = vi.fn();
    Object.assign(window.electronAPI, { pluginMarket: { publicSharePreview, groupPreviews } });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [page, detailItem, installed, missing].map((p, i) => native(p.pluginId, i + 1)) }) });
    const first = renderView();
    await screen.findByText(missing.name);
    for (const p of [page, detailItem, installed]) expect(screen.getByText(p.name)).toBeTruthy();
    expect(groupPreviews).toHaveBeenCalledExactlyOnceWith([missing.pluginId], 'public');
    expect(publicSharePreview).not.toHaveBeenCalled();
    expect(screen.queryByText('Private')).toBeNull();
    first.unmount();
    const second = renderView();
    await screen.findByText(page.name);
    expect(screen.getByText(missing.name)).toBeTruthy();
    expect(groupPreviews).toHaveBeenCalledTimes(1);
    expect(marketDetailCacheFor(key).peek(missing.pluginId)).toBeUndefined();
    expect(marketDetailCacheFor(key).isFresh(missing.pluginId)).toBe(false);
    second.unmount();
    const later = Date.now() + 61_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    onTestFinished(() => clock.mockRestore());
    catalog.browser.current.pages.set(0, [page, { ...detailItem, name: 'Newer listing' }] as any);
    catalog.browser.current.refreshedAt = later;
    catalog.snapshotAt = later;
    const third = renderView();
    await waitFor(() => expect(groupPreviews).toHaveBeenCalledTimes(2));
    expect(groupPreviews).toHaveBeenLastCalledWith([missing.pluginId], 'public');
    expect(screen.getByText('Newer listing')).toBeTruthy();
    expect(screen.queryByText(detailItem.name)).toBeNull();
    third.unmount();
    clock.mockRestore();
    mocks.ownerGeneration = { dataOwnerId: 'account-b', generation: 2 };
    renderView();
    await waitFor(() => expect(groupPreviews).toHaveBeenCalledTimes(3));
    for (const p of [page, detailItem, installed]) expect(screen.queryByText(p.name)).toBeNull();
    expect(marketDetailCacheFor(key).peek(detailItem.pluginId)?.name).toBe(detailItem.name);
    expect(pluginCatalogMemory(key, 'local')).toBe(catalog);
  });

  it('keeps a warm native plugin visible while refreshing an expired preview in place', async () => {
    const { GroupPluginCard } = await import('../GroupPluginShare');
    const { pluginCatalogOwnerKey } = await import('../../plugin/lib/pluginCatalogMemory');
    const { marketDetailCacheFor } = await import('../../plugin/lib/marketDetailCache');
    const key = pluginCatalogOwnerKey('cloud', 'account-a', 1, 'en');
    const plugin = { pluginId: 'c' + 'e'.repeat(24), name: 'Warm card', description: null };
    const now = Date.now();
    marketDetailCacheFor(key).rememberPreview(plugin, now);
    let complete!: (items: typeof plugin[]) => void;
    const groupPreviews = vi.fn().mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    Object.assign(window.electronAPI, { pluginMarket: { groupPreviews } });
    const card = () => <GroupPluginCard market={{ pluginId: plugin.pluginId, scope: 'public' }} caption="" links={[]} />;
    const view = render(card());
    expect(screen.getByText(plugin.name)).toBeTruthy();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
    onTestFinished(() => clock.mockRestore());
    view.rerender(card());
    await waitFor(() => expect(groupPreviews).toHaveBeenCalledTimes(1));
    expect(screen.getByText(plugin.name)).toBeTruthy();
    await act(async () => complete([{ ...plugin, name: 'Updated card' }]));
    expect(screen.getByText('Updated card')).toBeTruthy();
  });

  it('recovers a retained offline share on reconnect without remounting the group', async () => {
    const { useGroupPluginPreview } = await import('../GroupPluginShare');
    const url = 'https://share.example/s/' + 'd'.repeat(32);
    const plugin = { pluginId: 'c' + 'd'.repeat(24), name: 'Back online', description: null };
    const publicSharePreview = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue(plugin);
    Object.assign(window.electronAPI, { pluginMarket: { publicSharePreview } });
    const { result } = renderHook(() => useGroupPluginPreview(url, true));
    await waitFor(() => expect(result.current).toBeNull());
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(result.current?.links[0]?.plugin).toEqual(plugin);
    expect(publicSharePreview).toHaveBeenCalledTimes(2);
  });

  it('leaves a confirmed non-plugin share alone on focus and reconnect', async () => {
    const { useGroupPluginPreview } = await import('../GroupPluginShare');
    const url = 'https://share.example/s/' + '6'.repeat(32);
    const publicSharePreview = vi.fn().mockResolvedValueOnce(null).mockReturnValue(new Promise(() => {}));
    Object.assign(window.electronAPI, { pluginMarket: { publicSharePreview } });
    const { result } = renderHook(() => useGroupPluginPreview(url, true));
    await waitFor(() => expect(result.current).toBeNull());
    fireEvent.focus(window);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(result.current).toBeNull();
    expect(publicSharePreview).toHaveBeenCalledTimes(1);
  });

  it('preserves a verified share on a cancelled or offline detail read but clears it on denial', async () => {
    const { marketDetailCacheFor } = await import('../../plugin/lib/marketDetailCache');
    const market = marketDetailCacheFor('retained-share');
    const plugin = { pluginId: 'c' + 'y'.repeat(24), name: 'Verified', description: null };
    const url = 'https://share.example/s/' + 'y'.repeat(32);
    market.rememberPreview(plugin, Date.now(), url);
    await market.load(plugin.pluginId, async () => plugin as any, 'open', () => false);
    expect(market.publicShare(url)).toEqual(plugin);
    await expect(market.load(plugin.pluginId, async () => { throw Error('offline'); })).rejects.toThrow('offline');
    expect(market.publicShare(url)).toEqual(plugin);
    expect(market.peek(plugin.pluginId)).toBeUndefined();
    await expect(market.load(plugin.pluginId, async () => { throw Error('[PERMISSION_DENIED] Denied'); })).rejects.toThrow('Denied');
    expect(market.publicShare(url)).toBeUndefined();
  });

  it('uses newer market details for a verified link without extending its verification', async () => {
    const { useGroupPluginPreview } = await import('../GroupPluginShare');
    const { pluginCatalogOwnerKey } = await import('../../plugin/lib/pluginCatalogMemory');
    const { marketDetailCacheFor } = await import('../../plugin/lib/marketDetailCache');
    const market = marketDetailCacheFor(pluginCatalogOwnerKey('cloud', 'account-a', 1, 'en'));
    const plugin = { pluginId: 'c' + 'h'.repeat(24), name: 'Original', description: null };
    const url = 'https://share.example/s/' + 'h'.repeat(32);
    market.rememberPreview(plugin, Date.now() - 10_000, url);
    await market.load(plugin.pluginId, async () => ({ ...plugin, scope: 'public', sourceType: 'server', releaseId: 'r', name: 'Renamed' }) as any);
    const { result } = renderHook(() => useGroupPluginPreview(url, true));
    expect(result.current?.links[0]?.plugin?.name).toBe('Renamed');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 21_000);
    onTestFinished(() => clock.mockRestore());
    expect(market.publicShare(url)).toBeUndefined();
    expect(market.publicItem(plugin.pluginId)?.item.name).toBe('Renamed');
  });

  it('keeps two different share links to one public plugin warm and expires them independently', async () => {
    const { marketDetailCacheFor } = await import('../../plugin/lib/marketDetailCache');
    const market = marketDetailCacheFor('public-plugin-shares');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    onTestFinished(() => clock.mockRestore());
    const first = 'https://share.example/s/' + 'v'.repeat(32);
    const second = 'https://share.example/s/' + 'w'.repeat(32);
    const plugin = { pluginId: 'c' + 'v'.repeat(24), name: 'Shared twice', description: null };
    market.rememberPreview(plugin, now - 20_000, first);
    market.rememberPreview(plugin, now - 10_000, second);
    market.rememberPreview(plugin, now);
    expect(market.publicShare(first)).toEqual(plugin);
    expect(market.publicShare(second)).toEqual(plugin);
    clock.mockReturnValue(now + 10_000);
    expect(market.publicShare(first)).toBeUndefined();
    expect(market.publicShare(second)).toEqual(plugin);
    expect(market.peek(plugin.pluginId)).toBeUndefined();
  });

  it('leaves unrelated share paths untouched and only labels a verified plugin in the topic summary', async () => {
    const { useGroupPluginSummary } = await import('../GroupPluginShare');
    const other = 'https://other.example/s/' + 'j'.repeat(32);
    const url = 'https://share.example/s/' + 'j'.repeat(32);
    let complete!: (value: unknown) => void;
    const publicSharePreview = vi.fn().mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    Object.assign(window.electronAPI, { pluginMarket: { publicSharePreview } });
    const { result, rerender } = renderHook((text: string) => useGroupPluginSummary(text), { initialProps: other });
    expect(result.current).toBe(other);
    expect(publicSharePreview).not.toHaveBeenCalled();
    rerender(url);
    expect(result.current).toBe('…');
    await act(async () => complete(null));
    expect(result.current).toBe(url);
  });

  it('does not flash an earlier offline fallback when reopening an unverified link', async () => {
    const url = 'https://share.example/s/' + 'q'.repeat(32);
    let complete!: (item: unknown) => void;
    const publicSharePreview = vi.fn().mockRejectedValueOnce(Error('offline'))
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    Object.assign(window.electronAPI, { pluginMarket: { publicSharePreview } });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [msg({ id: 'offline', content: url })] }) });
    const first = renderView();
    await waitFor(() => expect(document.body.textContent).toContain(url));
    first.unmount();
    renderView();
    await waitFor(() => expect(publicSharePreview).toHaveBeenCalledTimes(2));
    expect(document.body.textContent).not.toContain(url);
    await act(async () => complete({ pluginId: 'c' + 'q'.repeat(24), name: 'Back online', description: null }));
    await screen.findByText('Back online');
  });

  it('renders a native public card by market identity without looking up a share', async () => {
    const pluginId = 'c' + 'a'.repeat(24);
    const groupPreviews = vi.fn().mockResolvedValue([{ pluginId, name: 'Native GitHub', description: null }]);
    const publicSharePreview = vi.fn();
    Object.assign(window.electronAPI, { pluginMarket: { groupPreviews, publicSharePreview } });
    const group = detail({ messages: [msg({ isSelf: false, content: 'Try this\n[插件] GitHub',
      pluginCard: { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1, fallback: '[插件] GitHub', data: { pluginId, scope: 'public' } } })] });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    renderView();
    expect(await screen.findByText('Native GitHub')).toBeTruthy();
    expect(document.body.textContent).toContain('Try this');
    expect(document.body.textContent).not.toContain('[插件] GitHub');
    expect(groupPreviews).toHaveBeenCalledWith([pluginId], 'public');
    expect(publicSharePreview).not.toHaveBeenCalled();
  });

  it('expands pasted plugin links inside prose and leaves unverified links intact', async () => {
    const url = 'https://share.example/s/' + 'b'.repeat(32);
    const other = 'https://share.example/s/' + 'd'.repeat(32);
    const publicSharePreview = vi.fn(async (link: string) => link === url
      ? { pluginId: 'c' + 'b'.repeat(24), name: 'Pasted GitHub', description: null } : null);
    Object.assign(window.electronAPI, { pluginMarket: { publicSharePreview } });
    const group = detail({ messages: [msg({ isSelf: false, content: '试试这个：' + url + '，看代码\n' + other + '\n' + url })] });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    renderView();
    expect(await screen.findByText('Pasted GitHub')).toBeTruthy();
    expect(screen.getAllByText('Pasted GitHub')).toHaveLength(1);
    expect(document.body.textContent).toContain('看代码');
    expect(document.body.textContent).toContain(other);
    expect(publicSharePreview).toHaveBeenCalledTimes(2);
  });

  it('renders a public plugin card from a teammate reply', async () => {
    const url = 'https://share.example/s/' + 'y'.repeat(32);
    const publicSharePreview = vi.fn().mockResolvedValue({ pluginId: 'c' + 'y'.repeat(24), name: 'Team tools', description: null });
    Object.assign(window.electronAPI, { pluginMarket: { publicSharePreview } });
    const group = detail({ messages: [msg({ authorKind: 'bot', authorBotId: 'nova', content: '推荐\n' + url })] });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    renderView();
    expect(await screen.findByText('Team tools')).toBeTruthy();
    expect(publicSharePreview).toHaveBeenCalledWith(url);
    expect(document.body.textContent).not.toContain(url);
  });

  it('renders an organization plugin only for authorized readers and hides it after access is lost', async () => {
    const id = 'c' + '3'.repeat(24);
    const item = { pluginId: id, name: 'Org Calendar', description: 'Book rooms', scope: 'organization', sourceType: 'server', icon: null };
    const market = { groupPreviews: vi.fn().mockResolvedValue([item]), publicSharePreview: vi.fn(),
      detail: vi.fn().mockRejectedValue(Error('NETWORK_ERROR')) };
    Object.assign(window.electronAPI, { pluginMarket: market });
    const group = detail({ messages: [msg({ isSelf: false, content: 'Hello\n[[cindy:org-plugin:' + id + ']]' })] });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    renderView();
    await screen.findByText(item.name);
    expect(screen.getByText(item.description)).toBeTruthy();
    fireEvent.click(screen.getByText(item.name));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('settings.ghosts.market.errors.generic'));
    expect(screen.getByText(item.name)).toBeTruthy();
    market.groupPreviews.mockRejectedValueOnce(Error('NETWORK_ERROR'));
    fireEvent.focus(window);
    fireEvent.click(await screen.findByText('bots.retry'));
    await screen.findByText(item.name);
    market.groupPreviews.mockRejectedValue(Error('NOT_FOUND'));
    fireEvent.focus(window);
    await screen.findByText('bots.groupChat.composer.organizationPluginDenied');
    expect(screen.queryByText(item.name)).toBeNull();
    expect(screen.queryByText(item.description)).toBeNull();
    expect(document.body.textContent).not.toContain(id);
    expect(market.publicSharePreview).not.toHaveBeenCalled();
  });

  it('sends only public market cards and never creates a share', async () => {
    const url = 'https://share.cindy.app/s/' + 'x'.repeat(32);
    const item = { pluginId: 'c' + '1'.repeat(24), name: 'GitHub', scope: 'public', sourceType: 'server', icon: null };
    const prepareShare = vi.fn().mockResolvedValue({ url });
    const query = vi.fn().mockResolvedValue({ items: [item, { ...item, name: 'Local', sourceType: 'local-market' },
      { ...item, name: 'Private', scope: 'organization' }], nextCursor: null });
    Object.assign(window.electronAPI, { pluginMarket: { query, prepareShare } });
    renderView();
    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value: 'Review here' } });
    const pick = async () => {
      fireEvent.pointerDown(screen.getByRole('button', { name: 'bots.groupChat.composer.more' }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.composer.sendPlugin' }));
      const plugin = await screen.findByText('GitHub');
      expect(query).toHaveBeenCalledWith(expect.objectContaining({ scope: 'public' }));
      expect(screen.queryByText('Local')).toBeNull();
      expect(screen.queryByText('Private')).toBeNull();
      fireEvent.click(plugin);
    };
    await pick();
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.composer.removePlugin' }));
    expect(prepareShare).not.toHaveBeenCalled();
    await pick();
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
    expect(prepareShare).not.toHaveBeenCalled();
    expect(mocks.sendBotGroupMessage.mock.calls[0][0]).toMatchObject({ text: 'Review here',
      pluginCard: { type: 'card', namespace: 'cindy.plugin', data: { pluginId: item.pluginId, scope: 'public' } } });
  });

  describe('附件', () => {
    it('offers 添加文件、图片或视频… without a division command and puts the picked files in the tray', async () => {
      renderView();
      await screen.findByRole('textbox');
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      expect(fileInput.multiple).toBe(true);
      const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
      try {
        fireEvent.pointerDown(screen.getByRole('button', { name: 'bots.groupChat.composer.more' }), {
          button: 0,
          ctrlKey: false,
        });
        const items = await screen.findAllByRole('menuitem');
        expect(items.map((item) => item.textContent)).toEqual([
          'extraDirs.addFiles',
          'bots.groupChat.composer.sendPlugin',
        ]);
        fireEvent.click(items[0]!);
        expect(click).toHaveBeenCalledTimes(1);
        expect(click.mock.contexts[0]).toBe(fileInput);
      } finally {
        click.mockRestore();
      }

      pickFiles([diskFile('report.pdf', 'application/pdf'), diskFile('photo.png', 'image/png')]);
      expect(await screen.findByText('report.pdf')).toBeTruthy();
      expect((await screen.findByAltText('photo.png')).getAttribute('src')).toBe('cindy-media://blobs/photo.png');
      expect(mocks.cacheImageFromPath).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'bot-group:g1', sourcePath: '/tmp/photo.png' }),
      );
    });

    it('attaches pasted files and screenshots and leaves plain text to the input', async () => {
      renderView();
      const input = await screen.findByRole('textbox');
      const onDisk = diskFile('notes.md', 'text/markdown');
      const bitmap = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' });
      const paste = createEvent.paste(input, {
        clipboardData: { items: [clipboardFileItem(onDisk), clipboardFileItem(bitmap)], getData: () => '' },
      });
      fireEvent(input, paste);
      expect(paste.defaultPrevented).toBe(true);
      expect(await screen.findByText('notes.md')).toBeTruthy();
      await waitFor(() =>
        expect(mocks.cacheImageFromBuffer).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'bot-group:g1', mimeType: 'image/png' }),
        ),
      );
      expect(await screen.findByAltText(/^clipboard-\d+\.png$/)).toBeTruthy();

      const textPaste = createEvent.paste(input, {
        clipboardData: { items: [{ kind: 'string', type: 'text/plain' }], getData: () => '你好' },
      });
      fireEvent(input, textPaste);
      expect(textPaste.defaultPrevented).toBe(false);
      fireEvent.paste(input, { clipboardData: { items: [], getData: () => '' } });
      expect(mocks.readImageFromClipboard).not.toHaveBeenCalled();
    });

    it('recovers a 0-byte screenshot paste via native clipboard fallback and blocks empty fallback from entering the tray', async () => {
      renderView();
      const input = await screen.findByRole('textbox');
      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      mocks.readImageFromClipboard.mockResolvedValueOnce(pngBytes.buffer);
      const zeroByteShot = new File([], 'ScreenShot_2026-12-17_140000_123.png', { type: 'image/png' });
      const recoveredPaste = createEvent.paste(input, {
        clipboardData: { items: [clipboardFileItem(zeroByteShot)], getData: () => '' },
      });
      fireEvent(input, recoveredPaste);
      expect(recoveredPaste.defaultPrevented).toBe(true);
      await waitFor(() =>
        expect(mocks.cacheImageFromBuffer).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'bot-group:g1', mimeType: 'image/png', buffer: pngBytes }),
        ),
      );
      expect((await screen.findByAltText(/^clipboard-\d+\.png$/)).getAttribute('src')).toBe('cindy-media://blobs/pasted.png');

      mocks.cacheImageFromBuffer.mockClear();
      mocks.readImageFromClipboard.mockResolvedValueOnce(null);
      fireEvent.paste(input, { clipboardData: { items: [clipboardFileItem(zeroByteShot)], getData: () => '' } });
      await waitFor(() => expect(mocks.readImageFromClipboard).toHaveBeenCalledTimes(2));
      expect(mocks.cacheImageFromBuffer).not.toHaveBeenCalled();
      expect(await screen.findByText(/logic\.toasts\.attachmentPasteFailed/)).toBeTruthy();
      expect(screen.getAllByAltText(/^clipboard-\d+\.png$/)).toHaveLength(1);
    });

    it('sends the attachments with the text and takes them out of the tray once main has them', async () => {
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      pickFiles([diskFile('report.pdf', 'application/pdf')]);
      await screen.findByText('report.pdf');
      fireEvent.change(input, { target: { value: '@咪咪 看看这份', selectionStart: 9 } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      expect(lastSend()).toMatchObject({
        groupId: 'g1',
        text: '@咪咪 看看这份',
        mentions: { all: false, botIds: ['mimi'] },
        attachments: [
          {
            name: 'report.pdf',
            originalName: 'report.pdf',
            path: '/tmp/report.pdf',
            ext: '.pdf',
            category: 'pdf',
            mimeType: 'application/pdf',
          },
        ],
      });
      await waitFor(() => expect(within(input.parentElement!).queryByText('report.pdf')).toBeNull());
      expect(getDraft(botGroupAttachmentScope('g1'))?.attachments ?? []).toEqual([]);
    });

    it('sends attachments without text, even while a round runs', async () => {
      mocks.getBotGroup.mockResolvedValue({
        ok: true,
        group: detail({ round: { status: 'running', speakers: [], canContinue: false } }),
      });
      renderView();
      await screen.findByRole('textbox');
      expect(screen.getByRole('button', { name: 'bots.groupChat.composer.stop' })).toBeTruthy();
      pickFiles([diskFile('photo.png', 'image/png')]);
      await screen.findByAltText('photo.png');
      fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1));
      expect(lastSend()).toMatchObject({
        text: '',
        attachments: [
          { name: 'photo.png', category: 'image', url: 'cindy-media://blobs/photo.png', path: '/tmp/photo.png' },
        ],
      });
      expect(mocks.stopBotGroupRound).not.toHaveBeenCalled();
    });

    it('keeps the text and attachments when the send fails, and retries with the same clientId', async () => {
      mocks.sendBotGroupMessage
        .mockResolvedValueOnce({ ok: false, errorCode: 'INVALID_PARAMS', message: '' })
        .mockResolvedValueOnce({ ok: true, messageId: 'u2' });
      renderView();
      const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
      pickFiles([diskFile('report.pdf', 'application/pdf')]);
      await screen.findByText('report.pdf');
      fireEvent.change(input, { target: { value: '看看' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() =>
        expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.composer.attachmentsFailed'),
      );
      expect(input.value).toBe('看看');
      expect(screen.getByText('report.pdf')).toBeTruthy();
      expect(getDraft(botGroupAttachmentScope('g1'))?.attachments.map((file) => file.name)).toEqual(['report.pdf']);
      const firstClientId = lastSend().clientId;

      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(2));
      expect(lastSend().clientId).toBe(firstClientId);
      await waitFor(() => expect(within(input.parentElement!).queryByText('report.pdf')).toBeNull());
    });

    it('holds a message over the attachment limit with a hint', async () => {
      renderView();
      await screen.findByRole('textbox');
      pickFiles(Array.from({ length: 21 }, (_, index) => diskFile(`part-${index}.txt`, 'text/plain')));
      await screen.findByText('part-20.txt');
      expect(screen.getByText('bots.groupChat.composer.tooManyAttachments')).toBeTruthy();
      const send = screen.getByRole('button', { name: 'bots.send' }) as HTMLButtonElement;
      expect(send.disabled).toBe(true);
    });

    it('takes files dropped anywhere on the page and explains that folders cannot be attached', async () => {
      const view = renderView();
      await screen.findByRole('textbox');
      const main = view.container.querySelector('main')!;
      const file = diskFile('data.csv', 'text/csv');
      const folder = diskFile('assets', '');
      const dataTransfer = {
        types: ['Files'],
        files: [file, folder],
        items: [clipboardFileItem(file), clipboardFileItem(folder, true)],
        getData: () => '',
        dropEffect: 'none',
      };
      fireEvent.dragEnter(main, { dataTransfer });
      expect(screen.getByTestId('bot-group-drop-hint')).toBeTruthy();
      fireEvent.drop(main, { dataTransfer });
      expect(screen.queryByTestId('bot-group-drop-hint')).toBeNull();
      expect(await screen.findByText('data.csv')).toBeTruthy();
      expect(screen.queryByText('assets')).toBeNull();
      expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.composer.folderNotSupported');
    });

    it('keeps a sent message’s text, image and file in one bubble', async () => {
      mocks.getBotGroup.mockResolvedValue({
        ok: true,
        group: detail({
          messages: [
            msg({
              id: 'u9',
              content: '',
              attachments: [
                {
                  id: 'a1',
                  name: '截图.png',
                  category: 'image',
                  mimeType: 'image/png',
                  size: 10,
                  url: 'cindy-media://blobs/abc.png',
                  path: null,
                },
                {
                  id: 'a2',
                  name: '报告.pdf',
                  category: 'pdf',
                  mimeType: 'application/pdf',
                  size: 20,
                  url: null,
                  path: '/Users/me/报告.pdf',
                },
              ],
            }),
            msg({
              id: 'u10',
              sequence: 2,
              content: '再看这张',
              attachments: [
                {
                  id: 'a3',
                  name: '草图.png',
                  category: 'image',
                  mimeType: 'image/png',
                  size: 10,
                  url: 'cindy-media://blobs/def.png',
                  path: null,
                },
              ],
            }),
          ],
        }),
      });
      renderView();
      const image = await screen.findByAltText('截图.png');
      expect(image.getAttribute('src')).toBe('cindy-media://blobs/abc.png');
      const bubble = image.closest('[data-testid="bot-group-self-bubble"]')!;
      const chip = screen.getByRole('button', { name: '报告.pdf' });
      expect(bubble.contains(chip)).toBe(true);
      fireEvent.click(chip);
      expect((await screen.findByTestId('group-pdf-preview')).getAttribute('data-path')).toBe('/Users/me/报告.pdf');
      expect(mocks.openPath).not.toHaveBeenCalled();

      const withText = screen.getByAltText('草图.png').closest('article')!;
      const textBubbles = withText.querySelectorAll('[data-testid="bot-group-self-bubble"]');
      expect(textBubbles).toHaveLength(1);
      expect(textBubbles[0].textContent).toContain('再看这张');
      expect(textBubbles[0].contains(screen.getByAltText('草图.png'))).toBe(true);
    });

    it('keeps a server attachment in place while it loads or fails, beside the sender’s own text and someone else’s', async () => {
      mocks.getBotGroup.mockResolvedValue({
        ok: true,
        group: detail({
          messages: [
            msg({
              id: 'u11',
              content: '这个Thread的问题很大...',
              isSelf: true,
              attachments: [
                { id: 'p1', name: 'clipboard-1791878467493.png', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'loading' },
                { id: 'p2', name: 'spec.pdf', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'unavailable' },
              ],
            }),
            msg({
              id: 'h1',
              sequence: 2,
              authorKind: 'user',
              isSelf: false,
              authorName: 'chris',
              content: '',
              attachments: [
                { id: 'p3', name: 'photo.png', category: 'image', mimeType: 'image/png', size: 1, url: 'cindy-media://blobs/photo.png', path: null },
                { id: 'p4', name: '', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'unavailable' },
              ],
            }),
          ],
        }),
      });
      renderView();
      const own = (await screen.findByText('这个Thread的问题很大...')).closest('article')!;
      expect(within(own).getByText('chat.imageMissing.loading')).toBeTruthy();
      expect(within(own).getByText('clipboard-1791878467493.png')).toBeTruthy();
      expect(within(own).getByRole('status', { name: 'spec.pdf, bots.groupChat.files.unavailable' })).toBeTruthy();
      expect(within(own).getByTestId('bot-group-self-bubble').contains(within(own).getByTestId('bot-group-message-attachments'))).toBe(true);
      const other = screen.getByAltText('photo.png').closest('article')!;
      expect(within(other).getByTestId('bot-group-message-attachments').className).toContain('items-start');
      expect(within(other).getByRole('status', { name: 'bots.groupChat.files.untitled, bots.groupChat.files.unavailable' })).toBeTruthy();
      expect(document.body.textContent).not.toContain('[附件:');
    });
  });
});

it('keeps copy/share in the more menu and includes folded human text in exported message clones', async () => {
  const long = 'export line\n'.repeat(23) + 'final export line';
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
    msg({ id: 'bot-share', authorKind: 'bot', authorName: '咪咪', content: 'Share this answer' }),
    msg({ id: 'mine-share', sequence: 2, content: long }),
    msg({ id: 'other-share', sequence: 3, content: long, isSelf: false, authorName: 'Guest' }),
    msg({ id: 'notice', sequence: 4, kind: 'notice', authorKind: 'system', content: 'Group notice' }),
  ] }) });
  const view = renderView();
  try {
    const article = (await screen.findByText('Share this answer')).closest('article')!;
    fireEvent.pointerDown(within(article).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    expect(await screen.findByRole('menuitem', { name: 'chat.messageActionBar.copy' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'chat.shareImage.entry' }));
    expect(shareSelectionStore.getSelectedIds()).toEqual(['bot-share']);
    expect(queryShareableMessageIds('bot-group:g1')).toEqual(['bot-share', 'mine-share', 'other-share']);
    for (const id of ['mine-share', 'other-share']) {
      const row = document.querySelector<HTMLElement>(`[data-bot-group-message-id="${id}"]`)!.querySelector('article')!;
      expect(prepareShareMessageClone(row)?.textContent).toContain('final export line');
    }
    expect((within(article).getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('button', { name: 'chat.shareImage.copy' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.shareImage.cancel' }));
    expect(shareSelectionStore.getActiveSessionId()).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  } finally { view.unmount(); }
});

 it.each(['bot', 'guest'] as const)('acknowledges visible %s replies at the tail and preserves new replies while reading above it', async (sender) => {
  resetBotReadStateForTests();
  const incoming = sender === 'bot' ? { authorKind: 'bot' as const } : { authorKind: 'user' as const, isSelf: false };
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  markBotRead(botGroupReadKey('g1'), 100);
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
    msg({ id: 'b', ...incoming, content: 'First reply', createdAt: 200 }),
    msg({ id: 'u', sequence: 2, content: 'My message', createdAt: 900 }),
  ] }) });
  const view = renderView();
  try {
    await screen.findByText('First reply');
    act(() => window.dispatchEvent(new Event('focus')));
    expect(getBotLastReadAt(botGroupReadKey('g1'))).toBe(200);
    const scroll = screen.getByTestId('bot-group-timeline');
    Object.defineProperties(scroll, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 100 } });
    scroll.scrollTop = 0; fireEvent.scroll(scroll);
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [msg({ id: 'new', sequence: 3, ...incoming, content: 'New reply', createdAt: 1200 })] }) });
    act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await screen.findByText('New reply');
    act(() => window.dispatchEvent(new Event('focus')));
    expect(getBotLastReadAt(botGroupReadKey('g1'))).toBe(200);
    expect(scroll.scrollTop).toBe(0);
    const newMessages = screen.getByRole('button', { name: 'chat.newMessageIndicator.aria' });
    expect(newMessages).toBeTruthy();
    const bubbles = document.querySelector('[data-group-bottom-bubbles]')!;
    expect(bubbles.hasAttribute('inert')).toBe(true);
    scroll.scrollTo = vi.fn();
    fireEvent.click(newMessages);
    scroll.scrollTop = 400; fireEvent.scroll(scroll);
    expect(getBotLastReadAt(botGroupReadKey('g1'))).toBe(200);
    expect(newMessages.parentElement?.className).toContain('opacity-100');
    expect(screen.getByRole('button', { name: 'chat.jumpToBottom' }).parentElement?.className).toContain('opacity-0');
    scroll.scrollTop = 900; fireEvent.scroll(scroll);
    expect(getBotLastReadAt(botGroupReadKey('g1'))).toBe(1200);
    expect(bubbles.hasAttribute('inert')).toBe(false);
  } finally { focus.mockRestore(); resetBotReadStateForTests(); }
});

it.each(['main', 'thread'])('reads the matching task completion in %s and preserves independent attention', async (timeline) => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  Object.assign(window.electronAPI, { localDb: { messages: { aroundClientId: async () => [], onCreated: () => () => {} } } });
  resetCompanionCloudStoreForTests({ enabled: true, selfDeviceId: 'here', humanActorId: 'me', demotedBotIds: [], actors: [] });
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.dataset.botGroupMessageId === 'offscreen' ? 40 : 0, 300, 30);
  });
  const clearBridge = vi.fn().mockResolvedValue(undefined);
  const originalBridge = window.electronAPI.notificationClearSessionAttention;
  window.electronAPI.notificationClearSessionAttention = clearBridge;
  const ids = ['matched', 'different-turn', 'extra-output', 'awaiting', 'early', 'error', 'offscreen', 'changed-text', 'unscoped'];
  const sources = new Map<string, NonNullable<ReturnType<typeof makerChatStore.getLastGroupTaskReply>>>();
  const source = vi.spyOn(makerChatStore, 'getLastGroupTaskReply').mockImplementation(id => sources.get(id));
  const messages = ids.map((sessionId, index) => {
    const executionId = 'execution-' + sessionId;
    const clientId = 'group-cindy:' + executionId + ':1';
    const content = 'Answer ' + sessionId;
    if (sessionId !== 'extra-output') sources.set(sessionId, { clientId: sessionId === 'different-turn' ? 'other' : clientId, content, answerId: 'result' });
    if (sessionId !== 'early') addSessionAttention(sessionId, sessionId === 'awaiting' ? 'awaiting' : sessionId === 'error' ? 'error' : 'done', sessionId === 'unscoped' ? undefined : sources.get(sessionId));
    return msg({ id: sessionId, sequence: index + 1, content, authorKind: 'bot', authorBotId: 'mimi',
      process: { groupId: 'g1', sessionId, clientId, executionId, deviceId: 'here' } });
  });
  messages.find(message => message.id === 'changed-text')!.content += ' edited';
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: timeline === 'thread', messages: timeline === 'thread' ? [msg({ id: 'u1' })] : messages }) });
  if (timeline === 'thread') mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1' }), replies: messages, hasMore: false });
  try {
    renderView();
    if (timeline === 'thread') {
      await screen.findByTestId('bot-group-timeline');
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    }
    await screen.findByText('Answer matched');
    expect(getSessionAttentionKind('matched')).toBe('done');
    expect(source).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    act(() => window.dispatchEvent(new Event('focus')));
    act(() => addSessionAttention('early', 'done', sources.get('early')));
    expect(clearBridge).toHaveBeenCalledWith('early', 'passive');
    expect(ids.map(id => getSessionAttentionKind(id))).toEqual([undefined, 'done', 'done', 'awaiting', undefined, 'error', 'done', 'done', 'done']);
    expect(mocks.navigate).not.toHaveBeenCalled();
  } finally {
    cleanup();
    rect.mockRestore();
    focus.mockRestore();
    source.mockRestore();
    ids.forEach(id => clearSessionAttention(id, { intent: 'explicit' }));
    window.electronAPI.notificationClearSessionAttention = originalBridge;
  }
});

it('opens at the cached NEW divider and keeps the reading position after refresh', async () => {
  const cached = detail({ serverBacked: true, readSequence: '1', messages: [
    msg({ id: 'old', sequence: 1, authorKind: 'bot', content: 'Read already' }),
    msg({ id: 'new', sequence: 2, authorKind: 'bot', content: 'Read from here' }),
  ] });
  mocks.cachedGroup = cached;
  let finish!: (value: unknown) => void;
  mocks.getBotGroup.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const scroller = this.closest<HTMLElement>('[data-testid="bot-group-timeline"]');
    const top = this.dataset.testid === 'bot-group-new-messages' ? 500 - (scroller?.scrollTop ?? 0) : 0;
    return new DOMRect(0, top, 400, 20);
  });
  try {
    renderView();
    const scroller = await screen.findByTestId('bot-group-timeline');
    expect(scroller.scrollTop).toBe(500);
    fireEvent.pointerDown(scroller);
    scroller.scrollTop = 360;
    fireEvent.scroll(scroller);
    await act(async () => finish({ ok: true, group: cached }));
    expect(scroller.scrollTop).toBe(360);
  } finally { height.mockRestore(); rect.mockRestore(); mocks.cachedGroup = null; }
});

it('restores a partially visible message only in the same group and history, then forgets it at the bottom', async () => {
  const messages = ['old', 'unread', 'reading', 'latest'].map((id, index) =>
    msg({ id, sequence: index + 1, content: id, authorKind: 'bot' }));
  const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
  const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'bot-group-timeline') return new DOMRect(0, 100, 500, 400);
    const top = this.dataset.testid === 'bot-group-new-messages' ? 500 : this.dataset.botGroupMessageId === 'reading' ? 850 : 0;
    const scroller = this.closest<HTMLElement>('[data-testid="bot-group-timeline"]');
    return new DOMRect(0, 100 + top - (scroller?.scrollTop ?? 0), 500, 80);
  });
  const open = async (id = 'g1', historyRevision = 'rev-a') => {
    mocks.groupId = id;
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ id, historyRevision, messages, serverBacked: true, readSequence: '1' }) });
    const view = renderView();
    const scroller = await screen.findByTestId('bot-group-timeline');
    return { scroller, leave: view.unmount };
  };
  try {
    const first = await open();
    expect(first.scroller.scrollTop).toBe(500);
    first.scroller.scrollTop = 873;
    fireEvent.scroll(first.scroller);
    first.leave();
    const other = await open('g2');
    expect(other.scroller.scrollTop).toBe(500);
    other.leave();
    const owner = mocks.ownerGeneration;
    mocks.ownerGeneration = { dataOwnerId: 'account-b', generation: owner.generation + 1 };
    const otherAccount = await open();
    expect(otherAccount.scroller.scrollTop).toBe(500);
    otherAccount.leave();
    mocks.ownerGeneration = owner;
    messages.push(msg({ id: 'arrival', sequence: 5, content: 'Arrived while away', authorKind: 'bot' }));
    const resumed = await open();
    expect(resumed.scroller.scrollTop).toBe(873);
    resumed.scroller.scrollTop = 1600;
    fireEvent.scroll(resumed.scroller);
    resumed.leave();
    const cleared = await open();
    expect(cleared.scroller.scrollTop).toBe(500);
    cleared.scroller.scrollTop = 873;
    fireEvent.scroll(cleared.scroller);
    cleared.leave();
    const changed = await open('g1', 'rev-b');
    expect(changed.scroller.scrollTop).toBe(500);
  } finally {
    mocks.groupId = 'g1';
    height.mockRestore();
    client.mockRestore();
    rect.mockRestore();
  }
});

it.each(['history', 'latest'])('does not move NEW to the reply after my saved message in a partial %s page', async source => {
  const row = (sequence: number, isSelf = false) => msg({
    id: 'm' + sequence, sequence, isSelf, authorKind: isSelf ? 'user' : 'bot', content: 'Message ' + sequence,
  });
  const group = (messages: BotGroupMessageView[], more = true) => detail({
    serverBacked: true, readSequence: '200', hasMoreBefore: more, pageOldestSequence: messages[0]?.sequence, messages,
  });
  const saved = [row(289, true), row(290)];
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([row(200), row(201), ...saved], false) });
  const first = renderView();
  const timeline = await screen.findByTestId('bot-group-timeline');
  Object.defineProperties(timeline, { scrollHeight: { value: 2000 }, clientHeight: { value: 400 } });
  timeline.getBoundingClientRect = () => new DOMRect(0, 0, 500, 400);
  timeline.querySelector<HTMLElement>('[data-bot-group-message-id="m289"]')!.getBoundingClientRect = () => new DOMRect(0, -20, 500, 80);
  timeline.scrollTop = 900;
  fireEvent.scroll(timeline);
  first.unmount();
  clearBotGroupDetails();

  mocks.getBotGroup.mockImplementation(async (_id, options) => {
    if (options?.beforeSequence === 289) return { ok: true, group: group([row(239, true), row(240)]) };
    if (options?.beforeSequence === 239) return { ok: true, group: group([row(200), row(201)], false) };
    if (options?.afterSequence === '288') return { ok: true, group: { ...group(saved), forwardCursor: '290' } };
    return { ok: true, group: group(source === 'latest' ? saved : [row(1101)]) };
  });
  renderView();
  await screen.findByText('Message 290');
  expect(screen.queryByTestId('bot-group-new-messages')).toBeNull();
  const earlier = () => fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
  earlier();
  await screen.findByText('Message 240');
  expect(screen.queryByTestId('bot-group-new-messages')).toBeNull();
  earlier();
  await screen.findByText('Message 201');
  const divider = screen.getByTestId('bot-group-new-messages');
  expect(divider.nextElementSibling?.getAttribute('data-bot-group-message-id')).toBe('m201');
});

it('shows the NEW unread divider on the main timeline for local groups, keeps it after read acknowledgement, and breaks author continuation', async () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  resetBotReadStateForTests();
  markBotRead(botGroupReadKey('g1'), 1_000);
  try {
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        messages: [
          msg({ id: 'm1', sequence: 1, authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: 'Already read', createdAt: 1_000 }),
          msg({ id: 'm2', sequence: 2, authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: 'First unread', createdAt: 2_000 }),
          msg({ id: 'm3', sequence: 3, authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: 'Second unread', createdAt: 3_000 }),
        ],
      }),
    });
    renderView();
    await screen.findByText('First unread');
    const divider = screen.getByTestId('bot-group-new-messages');
    expect(divider.getAttribute('role')).toBe('separator');
    expect(divider.textContent).toBe('bots.chat.newMessagesBoundary');
    const m1Row = document.querySelector('[data-bot-group-message-id="m1"]')!;
    const m2Row = document.querySelector('[data-bot-group-message-id="m2"]')!;
    expect(m1Row.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(divider.compareDocumentPosition(m2Row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(m2Row.textContent).toContain('咪咪');
    act(() => window.dispatchEvent(new Event('focus')));
    expect(getBotLastReadAt(botGroupReadKey('g1'))).toBe(3_000);
    expect(screen.getByTestId('bot-group-new-messages')).toBeTruthy();
  } finally { focus.mockRestore(); resetBotReadStateForTests(); }
});

it('shows the NEW unread divider for server groups from readSequence across stale cache and suppresses it for live replies after an already-read entry', async () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  window.electronAPI.maker.chatServer.manage = vi.fn().mockResolvedValue({ ok: true });
  resetBotReadStateForTests();
  try {
    const stale = detail({
      serverBacked: true,
      readSequence: '1',
      serverUnread: { count: 0, mentioned: false },
      messages: [msg({ id: 'm1', sequence: 1, serverSequence: '1', authorKind: 'user', isSelf: true, content: 'Old mine', createdAt: 1_000 })],
    });
    const fresh = detail({
      serverBacked: true,
      readSequence: '1',
      serverUnread: { count: 1, mentioned: false },
      messages: [
        msg({ id: 'm1', sequence: 1, serverSequence: '1', authorKind: 'user', isSelf: true, content: 'Old mine', createdAt: 1_000 }),
        msg({ id: 'm2', sequence: 2, serverSequence: '2', authorKind: 'bot', authorBotId: 'mimi', content: 'Unread from server', createdAt: 2_000 }),
      ],
    });
    let resolveFresh!: (value: unknown) => void;
    mocks.cachedGroup = stale;
    mocks.getBotGroup.mockImplementation(() => new Promise(resolve => { resolveFresh = resolve; }));
    const first = renderView();
    await screen.findByText('Old mine');
    expect(screen.queryByTestId('bot-group-new-messages')).toBeNull();
    await act(async () => resolveFresh({ ok: true, group: fresh }));
    await screen.findByText('Unread from server');
    expect(screen.getByTestId('bot-group-new-messages')).toBeTruthy();
    first.unmount();

    mocks.cachedGroup = null;
    const caughtUp = detail({
      serverBacked: true,
      readSequence: '2',
      serverUnread: { count: 0, mentioned: false },
      messages: fresh.messages,
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: caughtUp });
    renderView();
    await screen.findByText('Unread from server');
    expect(screen.queryByTestId('bot-group-new-messages')).toBeNull();
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        ...caughtUp,
        messages: [...caughtUp.messages, msg({ id: 'm3', sequence: 3, serverSequence: '3', authorKind: 'bot', authorBotId: 'mimi', content: 'Live reply', createdAt: 3_000 })],
      }),
    });
    act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await screen.findByText('Live reply');
    expect(screen.queryByTestId('bot-group-new-messages')).toBeNull();
  } finally { mocks.cachedGroup = null; focus.mockRestore(); resetBotReadStateForTests(); }
});

it('does not acknowledge cached unread messages when the live detail read fails', async () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const manage = vi.fn().mockResolvedValue({ ok: true });
  window.electronAPI.maker.chatServer.manage = manage;
  mocks.cachedGroup = detail({
    serverBacked: true, historyRevision: 'rev-a', readSequence: '1', hasMoreBefore: true,
    pageOldestSequence: 10, serverUnread: { count: 5, mentioned: false },
    messages: [msg({ id: 'm10', sequence: 10, serverSequence: '10', content: 'Cached 10' }), msg({ id: 'm11', sequence: 11, serverSequence: '11', content: 'Cached 11' })],
  });
  let fail!: () => void;
  mocks.getBotGroup.mockImplementation((_groupId: string, options?: { afterSequence?: string }) => options?.afterSequence !== undefined
    ? Promise.resolve({ ok: true, group: detail({
        serverBacked: true, historyRevision: 'rev-a', readSequence: '1', hasMoreBefore: true, pageOldestSequence: 10, forwardCursor: '2',
        messages: [msg({ id: 'm2', sequence: 2, serverSequence: '2', content: 'Unread 2' })],
      }) })
    : new Promise((_resolve, reject) => { fail = () => reject(new Error('offline')); }));
  try {
    renderView();
    await waitFor(() => expect(fail).toBeTypeOf('function'));
    await act(async () => fail());
    act(() => window.dispatchEvent(new Event('focus')));
    expect(manage).not.toHaveBeenCalled();
    expect(document.querySelector('[data-bot-group-message-id="m11"]')).toBeNull();
  } finally { mocks.cachedGroup = null; focus.mockRestore(); resetBotReadStateForTests(); }
});

it('prefetches the unread window instead of flashing cached tail messages while the live detail read is pending', async () => {
  const cached = detail({
    serverBacked: true, historyRevision: 'rev-a', readSequence: '1', hasMoreBefore: true,
    pageOldestSequence: 10, serverUnread: { count: 5, mentioned: false },
    messages: [msg({ id: 'm10', sequence: 10, serverSequence: '10', content: 'Cached 10' }), msg({ id: 'm11', sequence: 11, serverSequence: '11', content: 'Cached 11' })],
  });
  mocks.cachedGroup = cached;
  let finishLive!: (value: unknown) => void;
  let finishForward!: (value: unknown) => void;
  mocks.getBotGroup.mockImplementation((_groupId: string, options?: { afterSequence?: string }) => options?.afterSequence !== undefined
    ? new Promise(resolve => { finishForward = resolve; })
    : new Promise(resolve => { finishLive = resolve; }));
  try {
    renderView();
    await waitFor(() => expect(finishForward).toBeTypeOf('function'));
    expect(mocks.getBotGroup.mock.calls.filter(([, options]) => (options as { afterSequence?: string } | undefined)?.afterSequence === '1')).toHaveLength(1);
    expect(screen.queryByText('Cached 11')).toBeNull();
    expect(screen.queryByText('Cached 10')).toBeNull();
    await act(async () => finishForward({ ok: true, group: detail({
      serverBacked: true, historyRevision: 'rev-a', readSequence: '1', hasMoreBefore: true, pageOldestSequence: 10,
      forwardCursor: '2', messages: [msg({ id: 'm2', sequence: 2, serverSequence: '2', content: 'Unread 2' })],
    }) }));
    await act(async () => finishLive({ ok: true, group: cached }));
    expect(await screen.findByText('Unread 2')).toBeTruthy();
    expect(screen.queryByText('Cached 11')).toBeNull();
    expect(mocks.getBotGroup.mock.calls.filter(([, options]) => (options as { afterSequence?: string } | undefined)?.afterSequence === '1')).toHaveLength(1);
  } finally { mocks.cachedGroup = null; resetBotReadStateForTests(); }
});

it('does not mark messages already read on another device as NEW when reopening from cache', async () => {
  const cached = detail({
    serverBacked: true, readSequence: '1', serverUnread: { count: 1, mentioned: false },
    messages: [
      msg({ id: 'm1', sequence: 1, authorKind: 'bot', content: 'Earlier' }),
      msg({ id: 'm2', sequence: 2, authorKind: 'bot', content: 'Read elsewhere' }),
    ],
  });
  mocks.cachedGroup = cached;
  let finish!: (value: unknown) => void;
  mocks.getBotGroup.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const acknowledge = vi.fn().mockResolvedValue({ ok: true });
  window.electronAPI.maker.chatServer.manage = acknowledge;
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  try {
    renderView();
    await screen.findByText('Read elsewhere');
    act(() => window.dispatchEvent(new Event('focus')));
    expect(acknowledge).not.toHaveBeenCalled();
    await act(async () => finish({ ok: true, group: { ...cached, readSequence: '2', serverUnread: { count: 0, mentioned: false } } }));
    expect(screen.queryByTestId('bot-group-new-messages')).toBeNull();
  } finally { focus.mockRestore(); }
});

it('replaces the cached unread divider when a detail request recovers', async () => {
  const cached = detail({ serverBacked: true, readSequence: '1', serverUnread: { count: 2, mentioned: false }, messages: [
    msg({ id: 'm1', sequence: 1, serverSequence: '1', authorKind: 'bot', content: 'Earlier' }),
    msg({ id: 'm2', sequence: 2, serverSequence: '2', authorKind: 'bot', content: 'Read on another device' }),
    msg({ id: 'm3', sequence: 3, serverSequence: '3', authorKind: 'bot', content: 'Still unread on entry' }),
  ] });
  mocks.cachedGroup = cached;
  let fail!: () => void;
  mocks.getBotGroup.mockImplementationOnce(() => new Promise((_resolve, reject) => {
    fail = () => reject(new Error('offline'));
  }));
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  try {
    renderView();
    await screen.findByText('Read on another device');
    await act(async () => fail());
    const second = document.querySelector('[data-bot-group-message-id="m2"]')!;
    expect(second.compareDocumentPosition(screen.getByTestId('bot-group-new-messages')) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();

    const fresh = { ...cached, readSequence: '2', serverUnread: { count: 1, mentioned: false } };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: fresh });
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    const divider = screen.getByTestId('bot-group-new-messages');
    const third = document.querySelector('[data-bot-group-message-id="m3"]')!;
    expect(second.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(third.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  } finally { mocks.cachedGroup = null; focus.mockRestore(); }
});

it('reveals an older unread reply when the entry page only contains my messages', async () => {
  const latest = detail({ serverBacked: true, readSequence: '1', hasMoreBefore: true, messages: [
    msg({ id: 'mine', sequence: 3, authorKind: 'user', isSelf: true, content: 'My latest message' }),
  ] });
  const older = detail({ serverBacked: true, readSequence: '3', hasMoreBefore: false, messages: [
    msg({ id: 'read', sequence: 1, authorKind: 'bot', content: 'Earlier read' }),
    msg({ id: 'unread', sequence: 2, authorKind: 'bot', content: 'Earlier unread' }),
  ] });
  mocks.getBotGroup.mockImplementation((_id, options) =>
    Promise.resolve({ ok: true, group: options?.beforeSequence ? older : latest }));
  renderView();
  await screen.findByText('My latest message');
  expect(screen.queryByTestId('bot-group-new-messages')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
  await screen.findByText('Earlier unread');
  const divider = screen.getByTestId('bot-group-new-messages');
  const unreadRow = document.querySelector('[data-bot-group-message-id="unread"]')!;
  expect(divider.compareDocumentPosition(unreadRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('waits to show the NEW divider until earlier read messages are loaded above a truncated unread page', async () => {
  resetBotReadStateForTests();
  const latestUnread = detail({
    serverBacked: true,
    readSequence: '1',
    hasMoreBefore: true,
    messages: [
      msg({ id: 'm2', sequence: 2, serverSequence: '2', authorKind: 'bot', authorBotId: 'mimi', content: 'Unread page head', createdAt: 2_000 }),
    ],
  });
  const olderRead = detail({
    serverBacked: true,
    readSequence: '1',
    hasMoreBefore: false,
    messages: [
      msg({ id: 'm1', sequence: 1, serverSequence: '1', authorKind: 'user', isSelf: true, content: 'Earlier read', createdAt: 1_000 }),
    ],
  });
  mocks.getBotGroup.mockImplementation((_id, options) =>
    Promise.resolve({ ok: true, group: options?.beforeSequence ? olderRead : latestUnread }));
  renderView();
  await screen.findByText('Unread page head');
  expect(screen.queryByTestId('bot-group-new-messages')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
  await screen.findByText('Earlier read');
  const divider = screen.getByTestId('bot-group-new-messages');
  const m1Row = document.querySelector('[data-bot-group-message-id="m1"]')!;
  const m2Row = document.querySelector('[data-bot-group-message-id="m2"]')!;
  expect(m1Row.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(divider.compareDocumentPosition(m2Row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each(['End', 'wheel'])('acknowledges short main-group replies on explicit %s return without scrolling', async action => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const manage = vi.fn().mockResolvedValue({ ok: true });
  window.electronAPI.maker.chatServer.manage = manage;
  const answer = msg({ id: 'process-answer', authorKind: 'bot', authorBotId: 'mimi', content: 'Short process answer', createdAt: 200,
    process: { groupId: 'g1', executionId: 'short-process', sessionId: 'work', clientId: 'note', deviceId: 'home' } });
  const data = detail({ serverBacked: true, messages: [answer] });
  data.members[0] = { ...data.members[0]!, isOwned: true, homeDeviceId: 'home' };
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: data });
  mocks.remoteInvoke.mockResolvedValue([]);
  const view = renderView();
  try {
    await screen.findByText('Short process answer');
    const scroller = screen.getByTestId('bot-group-timeline');
    await waitFor(() => expect(scroller.querySelector('button[data-scroll-disclosure-header]')).toBeTruthy());
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 600 }, clientHeight: { configurable: true, value: 600 },
      scrollTop: { configurable: true, get: () => 0, set: () => {} },
    });
    act(() => window.dispatchEvent(new Event('focus')));
    expect(getBotLastReadAt(botGroupReadKey('g1'))).toBe(200);
    await act(async () => fireEvent.click(scroller.querySelector('button[data-scroll-disclosure-header]')!));
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...data, serverUnread: { count: 1, mentioned: false }, messages: [answer,
      msg({ id: 'short-new-reply', sequence: 2, authorKind: 'bot', content: 'New short reply', createdAt: 1200 }),
    ] } });
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await screen.findByText('New short reply');
    act(() => window.dispatchEvent(new Event('focus')));
    expect(getBotLastReadAt(botGroupReadKey('g1'))).toBe(200);
    expect(manage).not.toHaveBeenCalled();
    act(() => {
      if (action === 'End') fireEvent.keyDown(scroller, { key: 'End' });
      else fireEvent.wheel(scroller, { deltaY: 80 });
    });
    expect(scroller.scrollTop).toBe(0);
    expect(getBotLastReadAt(botGroupReadKey('g1'))).toBe(1200);
    expect(manage).toHaveBeenCalledExactlyOnceWith({ groupId: 'g1', action: { type: 'read', messageId: 'short-new-reply' } });
    act(() => { fireEvent.keyDown(scroller, { key: 'End' }); fireEvent.wheel(scroller, { deltaY: 80 }); });
    expect(manage).toHaveBeenCalledTimes(1);
  } finally { view.unmount(); focus.mockRestore(); resetBotReadStateForTests(); }
});

it('acknowledges a Bot’s plan card at the tail, the same range the unread badge counts', async () => {
  resetBotReadStateForTests();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  markBotRead(botGroupReadKey('g1'), 100);
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(plan(), [], { messages: [
    msg({ id: 'b', authorKind: 'bot', content: 'First reply', createdAt: 200 }),
    { ...planCard, createdAt: 300 },
  ] }) });
  const view = renderView();
  try {
    await screen.findByTestId('bot-group-plan');
    act(() => window.dispatchEvent(new Event('focus')));
    expect(getBotLastReadAt(botGroupReadKey('g1'))).toBe(300);
  } finally { focus.mockRestore(); resetBotReadStateForTests(); view.unmount(); }
});

it('keeps ordinary read receipts independent of off-page failures', async () => {
  resetBotReadStateForTests();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const manage = vi.fn().mockResolvedValue({ ok: true });
  window.electronAPI.maker.chatServer.manage = manage;
  const prompt = msg({ id: 'm1', sequence: 1, serverSequence: '1', authorKind: 'user', isSelf: true, content: '@Cindy check', createdAt: 100 });
  const base = detail({
    serverBacked: true,
    serverUnread: { count: 0, mentioned: false },
    readSequence: '1',
    teammateActivity: { phase: 'error' },
    latestFailureAt: 200,
    executionFailures: [{ executionId: 'e1', epoch: 1, sourceMessageId: 'm1', botId: 'mimi', botName: '咪咪', code: 'RUNTIME_ERROR', planId: null, updatedAt: 200 }],
    messages: [prompt],
  });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: base });
  const view = renderView();
  try {
    await screen.findByText('@Cindy check');
    const scroller = screen.getByTestId('bot-group-timeline');
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => 200 },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: { configurable: true, get: () => 0, set: () => {} },
    });
    act(() => window.dispatchEvent(new Event('focus')));
    expect(manage).toHaveBeenCalledExactlyOnceWith({ groupId: 'g1', action: { type: 'read', messageId: 'm1', readSeq: '1' } });

    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    act(() => window.dispatchEvent(new Event('focus')));
    expect(manage).toHaveBeenCalledTimes(1);

    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...base, latestFailureAt: undefined, teammateActivity: { phase: 'idle' } } });
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    act(() => window.dispatchEvent(new Event('focus')));
    expect(manage).toHaveBeenCalledTimes(1);

    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: {
        ...base,
        teammateActivity: { phase: 'error' },
        latestFailureAt: 500,
      },
    });
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    act(() => window.dispatchEvent(new Event('focus')));
    expect(manage).toHaveBeenCalledTimes(1);

    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...base, latestFailureAt: 800 } });
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    act(() => window.dispatchEvent(new Event('focus')));
    expect(manage).toHaveBeenCalledTimes(1);
    expect(manage).toHaveBeenLastCalledWith({ groupId: 'g1', action: { type: 'read', messageId: 'm1', readSeq: '1' } });
  } finally { view.unmount(); focus.mockRestore(); resetBotReadStateForTests(); }
});

describe('Telegram / Slack-grade timeline', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }
  const push = (change: BotGroupChangedPayload['change'] = 'messages') =>
    act(async () => { mocks.pushes.forEach((listener) => listener({ groupId: 'g1', change })); });
  const own = (id: string, sequence: number, content: string, createdAt = 1_700_000_000_000) =>
    msg({ id, sequence, content, createdAt, isSelf: true });

  it('shows a sent message at once and swaps in main’s copy in place', async () => {
    const sent = deferred<{ ok: true; messageId: string }>();
    mocks.sendBotGroupMessage.mockReturnValue(sent.promise);
    renderView();
    const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '在吗' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('');
    const bubble = await screen.findByText('在吗');
    const row = bubble.closest('[data-bot-group-message-id]') as HTMLElement;
    expect(row.dataset.botGroupMessageId).toMatch(/^pending:/);
    expect(row.querySelector('article')?.getAttribute('aria-busy')).toBe('true');
    expect(within(row).queryByRole('button', { name: 'chat.messageActionBar.moreActions' })).toBeNull();
    const base = detail();
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...base, messages: [...base.messages, own('u9', 5, '在吗')] } });
    await act(async () => sent.resolve({ ok: true, messageId: 'u9' }));
    await waitFor(() => expect(row.dataset.botGroupMessageId).toBe('u9'));
    expect(document.contains(row)).toBe(true);
    expect(screen.getAllByText('在吗')).toHaveLength(1);
  });

  it.each(['short', 'folded'])('takes the pending copy back and restores the %s draft when the send fails', async (draftKind) => {
    const failed = deferred<{ ok: false; errorCode: 'SERVICE_ERROR'; message: string }>();
    mocks.sendBotGroupMessage.mockReturnValue(failed.promise);
    const text = draftKind === 'folded' ? 'line\n'.repeat(23) + 'last' : '没发出去';
    saveDraft(botGroupAttachmentScope('g1'), { attachments: [], text: botGroupDraftDoc(text) });
    renderView();
    const input = await screen.findByRole('textbox');
    const readDraft = () => input instanceof HTMLTextAreaElement
      ? input.value : input.querySelector('[data-pasted-text-chip]')?.getAttribute('data-pasted-text');
    await waitFor(() => expect(readDraft()).toBe(text));
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(readDraft()).not.toBe(text));
    await act(async () => failed.resolve({ ok: false, errorCode: 'SERVICE_ERROR', message: '' }));
    await waitFor(() => expect(readDraft()).toBe(text));
    expect(document.querySelector('[data-bot-group-message-id^="pending:"]')).toBeNull();
  });

  it('collapses pushes during a read into one follow-up read and shows every result', async () => {
    renderView();
    await screen.findByText('周六 8:10 有票');
    const first = deferred<{ ok: true; group: BotGroupDetail }>();
    const second = deferred<{ ok: true; group: BotGroupDetail }>();
    mocks.getBotGroup.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await push();
    await push();
    await push();
    expect(mocks.getBotGroup).toHaveBeenCalledTimes(2);
    const base = detail();
    await act(async () => first.resolve({ ok: true, group: { ...base, messages: [...base.messages, msg({ id: 'x1', sequence: 5, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: '第一条回复' })] } }));
    expect(screen.getByText('第一条回复')).toBeTruthy();
    await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(3));
    await act(async () => second.resolve({ ok: true, group: { ...base, messages: [...base.messages,
      msg({ id: 'x1', sequence: 5, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: '第一条回复' }),
      msg({ id: 'x2', sequence: 6, authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '第二条回复' })] } }));
    expect(screen.getByText('第一条回复')).toBeTruthy();
    expect(screen.getByText('第二条回复')).toBeTruthy();
    expect(mocks.getBotGroup).toHaveBeenCalledTimes(3);
  });

  it('keeps messages pushed out of the newest page on screen', async () => {
    const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) =>
      msg({ id: `r${from + index}`, sequence: from + index, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: `第${from + index}条` }));
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: rows(1, 3), hasMoreBefore: true }) });
    renderView();
    await screen.findByText('第1条');
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: rows(3, 5), hasMoreBefore: true }) });
    await push();
    await screen.findByText('第5条');
    expect(screen.getByText('第1条')).toBeTruthy();
    expect(screen.getByText('第2条')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' })).toBeTruthy();
  });

  it('merges consecutive messages by one author and divides days', async () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(12, 0, 0, 0);
    const today = new Date();
    today.setHours(9, 25, 0, 0);
    const bot = (id: string, sequence: number, createdAt: number, content: string) =>
      msg({ id, sequence, createdAt, content, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满' });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
      bot('a', 1, yesterday.getTime(), '昨天第一条'),
      bot('b', 2, yesterday.getTime() + 60_000, '昨天第二条'),
      bot('b3', 3, yesterday.getTime() + 10 * 60_000, '昨天第三条'),
      bot('c', 4, today.getTime(), '今天第一条'),
    ] }) });
    renderView();
    await screen.findByText('今天第一条');
    const article = (text: string) => screen.getByText(text).closest('article')!;
    expect(article('昨天第一条').querySelector('[data-avatar]')).toBeTruthy();
    expect(within(article('昨天第一条')).getByText('小满')).toBeTruthy();
    expect(article('昨天第二条').querySelector('[data-avatar]')).toBeNull();
    expect(within(article('昨天第二条')).queryByText('小满')).toBeNull();
    expect(article('昨天第二条').querySelector('time')).toBeTruthy();
    expect(article('今天第一条').querySelector('[data-avatar]')).toBeTruthy();
    expect(screen.getAllByTestId('bot-group-date-divider')).toHaveLength(1);
    expect(article('今天第一条').querySelector('time')?.textContent).toContain('Today');
  });

  it('refreshes a quiet group across midnight without a new message', async () => {
    vi.useFakeTimers();
    const beforeMidnight = new Date(2026, 11, 3, 23, 59, 59).getTime();
    vi.setSystemTime(beforeMidnight);
    try {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
        msg({ id: 'late', sequence: 1, createdAt: beforeMidnight, content: '午夜前发的一句', authorKind: 'user', isSelf: true }),
      ] }) });
      renderView();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText('午夜前发的一句')).toBeTruthy();
      expect(screen.queryByTestId('bot-group-self-inline-time')).toBeNull();

      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });

      expect(screen.getByTestId('bot-group-self-inline-time').textContent).toContain('Yesterday');
      expect(screen.queryByTestId('bot-group-date-divider')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('folds dates inline without centered dividers on 1-message-per-day stretches including self bubbles', async () => {
    const day1 = new Date(2026, 10, 28, 14, 20, 0).getTime();
    const day2 = new Date(2026, 10, 29, 10, 5, 0).getTime();
    const day3 = new Date(2026, 10, 30, 9, 15, 0).getTime();
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
      msg({ id: 's1', sequence: 1, createdAt: day1, content: '第一天发言', authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满' }),
      msg({ id: 's2', sequence: 2, createdAt: day2, content: '第二天自己发一句', authorKind: 'user', isSelf: true, authorName: '我' }),
      msg({ id: 's3', sequence: 3, createdAt: day3, content: '第三天发言', authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满' }),
    ] }) });
    renderView();
    await screen.findByText('第三天发言');
    expect(screen.queryAllByTestId('bot-group-date-divider')).toHaveLength(0);
    expect(screen.getByTestId('bot-group-self-inline-time').textContent).toContain('29');
  });

  it('keeps the unsent text with the group across a remount', async () => {
    let view = renderView();
    const input = (await screen.findByRole('textbox')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '写了一半的话\n第二行' } });
    view.unmount();
    view = renderView();
    expect(((await screen.findByRole('textbox')) as HTMLTextAreaElement).value).toBe('写了一半的话\n第二行');
    view.unmount();
    mocks.groupId = 'g2';
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ id: 'g2' }) });
    renderView();
    expect(((await screen.findByRole('textbox')) as HTMLTextAreaElement).value).toBe('');
  });

  it('shows the organizer deciding about a split in the header and as a speaking line', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
      speakingBotIds: ['mimi'],
      planningBotId: 'mimi',
      round: { status: 'running', speakers: [{ botId: 'mimi', sessionId: null, activity: 'planning' }], canContinue: false },
    }) });
    renderView();
    const row = await screen.findByTestId('bot-group-speaking');
    expect(row.getAttribute('data-activity')).toBe('planning');
    expect(row.textContent).toContain('咪咪');
    expect(row.textContent).toContain('bots.groupChat.speaking.planning');
    expect(screen.getByTestId('content-header').textContent).toContain('bots.groupChat.header.planning:咪咪');
  });

  it('does not pin the progress strip for an organizer still deciding about a split', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
      speakingBotIds: ['mimi'],
      planningBotId: 'mimi',
      round: { status: 'running', speakers: [{ botId: 'mimi', sessionId: null, activity: 'planning' }], canContinue: false },
    }) });
    mocks.activity = { compactDetail: '', startedAtMs: Date.now() - 5_000, phase: 'running' };
    try {
      renderView();
      const row = await screen.findByTestId('bot-group-speaking');
      expect(row.getAttribute('data-activity')).toBe('planning');
      expect(screen.queryByTestId('bot-group-progress')).toBeNull();
    } finally {
      mocks.activity = null;
    }
  });

  it('labels a running queue turn as speaking in the progress strip', async () => {
    const turn = plan({
      status: 'running', currentStep: 0, kind: 'talk', updatedAt: Date.now() - 125_000,
      steps: [{ ...plan().steps[0]!, task: '', status: 'running' }, { ...plan().steps[1]!, task: '' }],
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(turn, [], {
      speakingBotIds: ['mimi'],
      round: { status: 'running', speakers: [{ botId: 'mimi', sessionId: 'plan-mimi', activity: 'step' }], canContinue: false },
    }) });
    renderView();
    const strip = await screen.findByTestId('bot-group-progress');
    expect(strip.textContent).toContain('chat.teammateProcess.processing');
    expect(strip.textContent).not.toContain('chat.teammateProcess.elapsed');
    expect(strip.textContent).not.toContain('bots.groupChat.progress.step');
  });

  it('keeps the running step and its confirmations in the timeline', async () => {
    const running = plan({
      status: 'running',
      currentStep: 0,
      updatedAt: Date.now() - 125_000,
      steps: [{ ...plan().steps[0]!, status: 'running' }, plan().steps[1]!],
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(running, [], {
      speakingBotIds: ['mimi'],
      round: { status: 'running', speakers: [{ botId: 'mimi', sessionId: 'plan-mimi', activity: 'step', startedAt: Date.now() - 125_000 }], canContinue: false },
    }) });
    renderView();
    const strip = await screen.findByTestId('bot-group-progress');
    expect(strip.textContent).toContain('chat.teammateProcess.elapsed');
    expect(strip.textContent).toContain('想清楚这页讲什么');
    expect(screen.queryByTestId('bot-group-speaking')).toBeNull();
    expect(screen.getByTestId('pending-interaction').textContent).toBe('plan-mimi');
    expect(strip.compareDocumentPosition(screen.getByRole('textbox')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('content-header').textContent).toContain('bots.groupChat.header.stepRunning:咪咪');
    expect(screen.getByTestId('bot-group-plan').textContent).toContain('bots.groupChat.elapsed.minutes');
    fireEvent.click(within(strip).getByRole('button', { name: 'bots.groupChat.progress.stop' }));
    await waitFor(() => expect(mocks.stopBotGroupRound).toHaveBeenCalledWith('g1'));
  });

  it('does not show the silence marker as the running step’s current action', async () => {
    const running = plan({
      status: 'running',
      currentStep: 0,
      steps: [{ ...plan().steps[0]!, status: 'running' }, plan().steps[1]!],
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: withPlan(running, [], {
      speakingBotIds: ['mimi'],
      round: { status: 'running', speakers: [{ botId: 'mimi', sessionId: 'plan-mimi', activity: 'step' }], canContinue: false },
    }) });
    mocks.activity = { compactDetail: 'NO_REPLY', startedAtMs: Date.now() - 5_000, phase: 'running' };
    try {
      renderView();
      const strip = await screen.findByTestId('bot-group-progress');
      expect(strip.textContent).toContain('想清楚这页讲什么');
      expect(strip.textContent).not.toContain('NO_REPLY');
      mocks.activity = { compactDetail: '正在读 README.md', startedAtMs: Date.now() - 5_000, phase: 'running' };
      fireEvent.click(within(strip).getByRole('button', { name: 'bots.groupChat.progress.viewProcess' }));
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/plan-mimi');
      expect(mocks.stopBotGroupRound).not.toHaveBeenCalled();
    } finally {
      mocks.activity = null;
    }
  });

  it.each([
    ['All', 'All teammates'], ['Al', 'Alle Teammitglieder'],
    ['Tous', 'Tous les coéquipiers'], ['Todos', 'Todos los compañeros'],
    ['Todos', 'Todos os colegas'], ['诸', '诸同僚'], ['諸', '諸同僚'],
    ['모든', '모든 동료'],
    ['All', 'All teammates', 'root'], ['All', 'All teammates', 'reply'],
  ])('keeps the historical @%s / @%s highlights separate (%s)', async (name, broadcast, location = 'main') => {
    mocks.renderGroupMentions = true;
    const content = `@${name} @${broadcast}`;
    const mentioned = { all: false, allBots: true, botIds: ['mimi'] };
    const data = detail({ serverBacked: true, messages: [msg({ id: 'u1',
      content: location === 'main' ? content : 'Open thread', mentions: mentioned })] });
    mocks.thread.mockResolvedValue({ ok: true,
      root: msg({ id: 'u1', content: location === 'root' ? content : 'Root', mentions: mentioned }),
      replies: [msg({ id: 'reply-u1', content: location === 'reply' ? content : 'Reply', mentions: mentioned })], hasMore: false });
    data.members[0] = { ...data.members[0]!, botId: 'mimi', name };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: data });
    const { container } = renderView();
    let scope: HTMLElement = container;
    if (location !== 'main') {
      fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
      scope = screen.getByRole('complementary');
    }
    await waitFor(() => expect(Array.from(scope.querySelectorAll('[data-bot-group-mention="plain"]'), span => span.textContent))
      .toEqual([`@${name}`, `@${broadcast}`]));
  });

  it('highlights @mentions of members in teammates’ messages too', async () => {
    mocks.renderGroupMentions = true;
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [
      msg({ id: 'u1', sequence: 1, content: '@小满 帮我查余票' }),
      msg({ id: 'b1', sequence: 2, authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满', content: '@咪咪 你来订 `@nobody`' }),
    ] }) });
    const { container } = renderView();
    await waitFor(() => expect(Array.from(container.querySelectorAll('[data-bot-group-mention]'), span => span.textContent).sort()).toEqual(['@咪咪', '@小满']));
  });

  it('distinguishes a mixed broadcast from a direct mention across group message surfaces', async () => {
    mocks.renderGroupMentions = true;
    const name = '林知远 · 星河团队';
    const content = [
      '@所有人 @咪咪 @所有伙伴 **@' + name + '**',
      '> @' + name,
      '[@' + name + '](https://example.com)',
      '`@' + name + '`',
    ].join('\n\n');
    const mentions = { all: true, allBots: true, botIds: ['self-member', 'mimi'] };
    const peer = (id: string, sequence: number, body: string) => msg({ id, sequence, isSelf: false, content: body, mentions });
    const data = detail({ serverBacked: true, selfActorId: 'self-actor', messages: [
      peer('root', 1, content),
      peer('broadcast', 2, '@所有人 ' + name),
      msg({ id: 'own', sequence: 3, isSelf: true, content: '@' + name + ' 备忘', mentions: { all: false, botIds: ['self-member'] } }),
      msg({ id: 'fallback', sequence: 4, isSelf: false, content: '@' + name + ' 后续' }),
    ] });
    data.members.push({ botId: 'self-member', actorId: 'self-actor', actorKind: 'human', name, avatar: '', avatarColor: '', status: 'active' });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: data });
    mocks.thread.mockResolvedValue({ ok: true, root: data.messages[0],
      replies: [peer('reply', 5, content)], hasMore: false });
    const { container } = renderView();
    const tiers = (scope: ParentNode) => Array.from(scope.querySelectorAll<HTMLElement>('[data-bot-group-mention]'), span => [span.textContent, span.dataset.botGroupMention]);
    const expected = [['@所有人', 'all'], ['@咪咪', 'plain'], ['@所有伙伴', 'plain'], ['@' + name, 'self']];
    await waitFor(() => expect(tiers(container)).toEqual([
      ...expected, ['@所有人', 'all'], ['@' + name, 'plain'], ['@' + name, 'plain'],
    ]));
    const capsule = container.querySelector('[data-bot-group-mention="self"]');
    expect(capsule?.querySelector('strong')?.textContent).toBe('@' + name);
    expect(capsule?.getAttribute('data-bot-group-mention-member')).toBe('self-member');
    expect(container.querySelector('blockquote [data-bot-group-mention], code [data-bot-group-mention], a [data-bot-group-mention]')).toBeNull();
    fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    const panel = screen.getByRole('complementary');
    await waitFor(() => expect(tiers(panel)).toEqual([...expected, ...expected]));
  });

  it('shows a 话题 reply at once and keeps one copy when the server’s reply arrives', async () => {
    const sent = deferred<{ ok: true; messageId: string }>();
    const reply = vi.fn(() => sent.promise);
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { reply });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const user = userEvent.setup();
    renderView();
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    const panel = screen.getByRole('complementary');
    await within(panel).findByText('Reply to u1');
    const input = within(panel).getByRole('textbox') as HTMLTextAreaElement;
    await user.type(input, '我也去{Enter}');
    expect(input.value).toBe('');
    expect(within(panel).getByText('我也去')).toBeTruthy();
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'g1', rootId: 'u1', text: '我也去' }));
    mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1', content: 'Thread root u1' }),
      replies: [msg({ id: 'reply-u1', content: 'Reply to u1' }), msg({ id: 'r9', sequence: 2, content: '我也去', isSelf: true })], hasMore: false });
    await act(async () => sent.resolve({ ok: true, messageId: 'r9' }));
    await waitFor(() => expect(panel.querySelector('[data-bot-group-message-id="r9"]')).toBeTruthy());
    expect(within(panel).getAllByText('我也去')).toHaveLength(1);
  });
});

describe('thread previews and posting to the main chat', () => {
  afterEach(() => { mocks.ownerGeneration = { dataOwnerId: 'account-a', generation: 1 }; });
  const t = (name: string) => `bots.groupChat.server.thread.${name}`;
  const preview = (id: string, authorName: string, text: string, extra: Record<string, unknown> = {}) => ({
    id, authorKind: 'bot' as const, authorBotId: 'xiaoman', authorName, text, attachments: [], createdAt: 1_700_000_000_000, ...extra });
  const share = (overrides: Partial<NonNullable<BotGroupMessageView['threadShare']>> = {}): NonNullable<BotGroupMessageView['threadShare']> => ({
    messageId: 'reply-u1', threadRootId: 'u1', status: 'available', authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满',
    sharedByAuthor: false, content: '原话：@咪咪 周六见', attachments: [], createdAt: 1_700_000_000_000, edited: false, ...overrides });
  function group(messages: BotGroupMessageView[]) {
    return detail({ serverBacked: true, messages });
  }

  async function renderProcessScroller(context: string) {
    const root = msg({ id: 'root', content: 'Root' });
    const answer = msg({ id: 'process-answer', sequence: 2, authorKind: 'bot', authorBotId: 'mimi', content: 'Process result',
      process: { groupId: 'g1', executionId: 'scroll-work', sessionId: 'work', clientId: 'note', deviceId: 'home' } });
    const data = detail({ serverBacked: true, messages: context === 'topic' ? [root] : [answer] });
    data.members[0] = { ...data.members[0]!, isOwned: true, homeDeviceId: 'home' };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: data });
    mocks.remoteInvoke.mockResolvedValue([]);
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [answer], hasMore: false });
    renderView();
    if (context === 'topic') fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    const surface = context === 'topic' ? screen.getByRole('complementary') : await screen.findByTestId('bot-group-timeline');
    await within(surface).findByText('Process result');
    await waitFor(() => expect(surface.querySelector('button[data-scroll-disclosure-header]')).toBeTruthy());
    return (context === 'topic' ? surface.querySelector('div.overflow-y-auto') : surface) as HTMLDivElement;
  }

  it.each(['main', 'topic'].flatMap(context => ['wheel', 'PageUp'].map(action => ({ context, action }))))(
    'keeps $context following after a zero-range $action input', async ({ context, action }) => {
      const observed = new Map<Element, ResizeObserverCallback>();
      vi.stubGlobal('ResizeObserver', class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(element: Element) { observed.set(element, this.callback); }
        unobserve(element: Element) { observed.delete(element); }
        disconnect() {}
      });
      const scroller = await renderProcessScroller(context);
      let height = 600, top = 0;
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, get: () => height }, clientHeight: { configurable: true, value: 600 },
        scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, height - 600)); } },
      });
      if (action === 'wheel') fireEvent.wheel(scroller, { deltaY: -80 });
      else fireEvent.keyDown(scroller, { key: action });
      expect(scroller.scrollTop).toBe(0);
      height = 1000;
      act(() => observed.get(scroller)!([], {} as ResizeObserver));
      expect(scroller.scrollTop).toBe(400);
      height = 600; scroller.scrollTop = 0; fireEvent.scroll(scroller);
      await act(async () => fireEvent.click(scroller.querySelector('button[data-scroll-disclosure-header]')!));
      height = 1000;
      act(() => observed.get(scroller)!([], {} as ResizeObserver));
      expect(scroller.scrollTop).toBe(0);
    },
  );

  it.each(['main', 'topic'])('restores %s follow after a stationary pointer press', async context => {
    const observed = new Map<Element, ResizeObserverCallback>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(element: Element) { observed.set(element, this.callback); }
      unobserve(element: Element) { observed.delete(element); }
      disconnect() {}
    });
    const scroller = await renderProcessScroller(context);
    let height = 1400;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => height }, clientHeight: { configurable: true, value: 600 },
    });
    scroller.scrollTop = 800; fireEvent.scroll(scroller);
    fireEvent.pointerDown(scroller);
    height = 1500;
    act(() => observed.get(scroller)!([], {} as ResizeObserver));
    expect(scroller.scrollTop).toBe(800);
    fireEvent.pointerUp(scroller);
    height = 1600;
    act(() => observed.get(scroller)!([], {} as ResizeObserver));
    expect(scroller.scrollTop).toBe(1600);
  });

  it.each(['main', 'topic'])('keeps %s inspection during horizontal message wheel input', async context => {
    const scroller = await renderProcessScroller(context);
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 1400 }, clientHeight: { configurable: true, value: 600 },
    });
    const content = scroller.firstElementChild as HTMLElement;
    vi.spyOn(content, 'getBoundingClientRect').mockReturnValue({ height: 1400 } as DOMRect);
    scroller.scrollTop = 800; fireEvent.scroll(scroller);
    await act(async () => fireEvent.click(scroller.querySelector('button[data-scroll-disclosure-header]')!));
    fireEvent.wheel(scroller.querySelector('[data-markdown]')!, { deltaX: 80, deltaY: 1 });
    expect(content.style.minHeight).toBe('1400px');
    expect(scroller.scrollTop).toBe(800);
    fireEvent.wheel(scroller, { deltaX: 1, deltaY: 80 });
    expect(content.style.minHeight).toBe('');
  });

  it.each(['main', 'topic'])('ignores %s zoom wheel input in inspection and following', async context => {
    const observed = new Map<Element, ResizeObserverCallback>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(element: Element) { observed.set(element, this.callback); }
      unobserve(element: Element) { observed.delete(element); }
      disconnect() {}
    });
    const scroller = await renderProcessScroller(context);
    let height = 1400;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => height }, clientHeight: { configurable: true, value: 600 },
    });
    const content = scroller.firstElementChild as HTMLElement;
    vi.spyOn(content, 'getBoundingClientRect').mockReturnValue({ height: 1400 } as DOMRect);
    scroller.scrollTop = 800; fireEvent.scroll(scroller);
    await act(async () => fireEvent.click(scroller.querySelector('button[data-scroll-disclosure-header]')!));
    for (const modifier of ['ctrlKey', 'metaKey']) {
      fireEvent.wheel(scroller, { [modifier]: true, deltaY: 80 });
      expect(content.style.minHeight).toBe('1400px');
      expect(scroller.scrollTop).toBe(800);
    }
    fireEvent.wheel(scroller, { deltaY: 80 });
    expect(content.style.minHeight).toBe('');
    for (const modifier of ['ctrlKey', 'metaKey']) {
      fireEvent.wheel(scroller, { [modifier]: true, deltaY: -80 });
      height += 100;
      act(() => observed.get(scroller)!([], {} as ResizeObserver));
      expect(scroller.scrollTop).toBe(height);
    }
  });

  it.each(['main', 'topic'])('ends %s temporary pause when the pointer is released over the composer', async context => {
    const observed = new Map<Element, ResizeObserverCallback>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(element: Element) { observed.set(element, this.callback); }
      unobserve(element: Element) { observed.delete(element); }
      disconnect() {}
    });
    const scroller = await renderProcessScroller(context);
    let height = 1400;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => height }, clientHeight: { configurable: true, value: 600 },
    });
    const composer = screen.getAllByRole('textbox').find(input => !scroller.contains(input))!;
    scroller.scrollTop = 800; fireEvent.scroll(scroller);
    fireEvent.pointerDown(scroller);
    height = 1500;
    act(() => observed.get(scroller)!([], {} as ResizeObserver));
    expect(scroller.scrollTop).toBe(800);
    fireEvent.pointerUp(composer);
    height = 1600;
    act(() => observed.get(scroller)!([], {} as ResizeObserver));
    expect(scroller.scrollTop).toBe(1600);
    fireEvent.pointerDown(scroller);
    scroller.scrollTop = 200; fireEvent.scroll(scroller);
    fireEvent.pointerUp(composer);
    height = 1700;
    act(() => observed.get(scroller)!([], {} as ResizeObserver));
    expect(scroller.scrollTop).toBe(200);
  });

  it.each(['main', 'topic'])('keeps %s inspection through a queued auto-follow notification', async context => {
    const observed = new Map<Element, ResizeObserverCallback>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(element: Element) { observed.set(element, this.callback); }
      unobserve(element: Element) { observed.delete(element); }
      disconnect() {}
    });
    const scroller = await renderProcessScroller(context);
    let height = 1400;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => height }, clientHeight: { configurable: true, value: 600 },
    });
    const content = scroller.firstElementChild as HTMLElement;
    vi.spyOn(content, 'getBoundingClientRect').mockImplementation(() => ({ height }) as DOMRect);
    scroller.scrollTop = 800; fireEvent.scroll(scroller);
    height = 1410; scroller.scrollTop = 810;
    await act(async () => fireEvent.click(scroller.querySelector('button[data-scroll-disclosure-header]')!));
    expect(content.style.minHeight).toBe('1410px');
    fireEvent.scroll(scroller);
    expect(content.style.minHeight).toBe('1410px');
    height = 1600;
    act(() => observed.get(scroller)!([], {} as ResizeObserver));
    expect(scroller.scrollTop).toBe(810);
  });

  it.each(['main', 'topic'])(
    'keeps %s process inspection while navigating its image preview', async context => {
      const process = { groupId: 'g1', executionId: 'preview-work', sessionId: 'work', clientId: 'note', deviceId: 'home' };
      const answer = msg({ id: 'answer', sequence: 2, authorKind: 'bot', authorBotId: 'mimi',
        content: 'Process result', process,
      });
      const attachment = msg({ id: 'attachment-message', sequence: 3, content: 'Preview image',
        attachments: [{ id: 'image', name: 'photo.png', category: 'image', mimeType: 'image/png',
          size: 10, url: 'cindy-media://blobs/photo.png', path: null }],
      });
      const root = msg({ id: 'root', content: 'Root' });
      const data = detail({ serverBacked: true, messages: context === 'topic' ? [root] : [answer, attachment] });
      data.members[0] = { ...data.members[0]!, isOwned: true, homeDeviceId: 'home' };
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: data });
      mocks.remoteInvoke.mockResolvedValue([]);
      mocks.thread.mockResolvedValue({ ok: true, root, replies: [answer, attachment], hasMore: false });
      renderView();
      if (context === 'topic') fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
      const surface = context === 'topic' ? screen.getByRole('complementary') : await screen.findByTestId('bot-group-timeline');
      const scroller = (context === 'topic' ? surface.querySelector('div.overflow-y-auto') : surface) as HTMLDivElement;
      fireEvent.load(await within(surface).findByAltText('photo.png'));
      await waitFor(() => expect(surface.querySelector('button[data-scroll-disclosure-header]')).toBeTruthy());
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, value: 1400 }, clientHeight: { configurable: true, value: 600 },
      });
      const content = scroller.firstElementChild as HTMLElement;
      vi.spyOn(content, 'getBoundingClientRect').mockReturnValue({ height: 1400 } as DOMRect);
      scroller.scrollTop = 800; fireEvent.scroll(scroller);
      await act(async () => fireEvent.click(surface.querySelector('button[data-scroll-disclosure-header]')!));
      expect(content.style.minHeight).toBe('1400px');
      fireEvent.click(within(surface).getByRole('button', { name: 'photo.png' }));
      await screen.findByRole('button', { name: 'chat.lightbox.close' });
      const preview = document.querySelector('[data-lightbox-layer]') as HTMLElement;
      expect(scroller.contains(preview)).toBe(false);
      fireEvent.wheel(preview, { deltaY: 80, bubbles: true, cancelable: true });
      expect(content.style.minHeight).toBe('1400px');
      expect(scroller.scrollTop).toBe(800);
      fireEvent.keyDown(preview, { key: 'End' });
      expect(content.style.minHeight).toBe('1400px');
      expect(scroller.scrollTop).toBe(800);
      fireEvent.click(screen.getByRole('button', { name: 'chat.lightbox.close' }));
      const consumed = createEvent.keyDown(scroller, { key: 'End', bubbles: true, cancelable: true });
      consumed.preventDefault();
      fireEvent(scroller, consumed);
      expect(content.style.minHeight).toBe('1400px');
      fireEvent.wheel(scroller, { deltaY: 80 });
      expect(content.style.minHeight).toBe('');
    },
  );

  it.each(['End', 'wheel'])('marks inspected topic replies read on explicit %s return without a scroll event', async action => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      const root = msg({ id: 'u1', content: 'Root' });
      const reply = msg({ id: 'r1', sequence: 2, authorKind: 'bot', authorBotId: 'mimi', content: 'Visible reply',
        process: { groupId: 'g1', executionId: 'thread-process', sessionId: 'work', clientId: 'work-note', deviceId: 'home' } });
      const data = detail({ serverBacked: true, messages: [root] });
      data.members[0] = { ...data.members[0]!, isOwned: true, homeDeviceId: 'home' };
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: data });
      mocks.remoteInvoke.mockResolvedValue([]);
      mocks.thread.mockResolvedValue({ ok: true, root, replies: [reply], hasMore: false });
      renderView();
      fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
      const panel = screen.getByRole('complementary');
      await within(panel).findByText('Visible reply');
      await waitFor(() => expect(panel.querySelector('button[data-scroll-disclosure-header]')).toBeTruthy());
      const scroller = panel.querySelector('div.overflow-y-auto') as HTMLDivElement;
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, value: 1400 }, clientHeight: { configurable: true, value: 600 },
      });
      scroller.scrollTop = 800; fireEvent.scroll(scroller);
      await act(async () => fireEvent.click(panel.querySelector('button[data-scroll-disclosure-header]')!));
      mocks.thread.mockClear();
      await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
      expect(mocks.thread.mock.calls.at(-1)?.[0].markRead).toBe(false);
      const reads = mocks.thread.mock.calls.length;
      await act(async () => {
        if (action === 'End') fireEvent.keyDown(scroller, { key: 'End' });
        else fireEvent.wheel(scroller, { deltaY: 80 });
      });
      expect(mocks.thread.mock.calls).toHaveLength(reads + 1);
      expect(mocks.thread.mock.calls.at(-1)?.[0].markRead).toBe(true);
    } finally { focus.mockRestore(); }
  });

  it('shows a reopened topic immediately and clears its cached replies when access is revoked', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, historyRevision: 'topic-warm' }) });
    const value = { ok: true, historyRevision: 'topic-warm', root: msg({ id: 'u1', content: 'Root' }),
      replies: [msg({ id: 'r1', content: 'Cached topic reply' })], hasMore: false };
    mocks.thread.mockResolvedValue(value);
    const user = userEvent.setup(); renderView();
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    await within(screen.getByRole('complementary')).findByText('Cached topic reply');
    await user.keyboard('{Escape}');
    let finish!: (result: unknown) => void;
    mocks.thread.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    expect(within(screen.getByRole('complementary')).getByText('Cached topic reply')).toBeTruthy();
    await act(async () => finish({ ok: false, errorCode: 'NOT_MEMBER' }));
    expect(screen.queryByText('Cached topic reply')).toBeNull();
    await user.keyboard('{Escape}');
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    expect(screen.queryByText('Cached topic reply')).toBeNull();
  });

  it('repairs loaded topic history and rejects an old page after a room generation reset', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const root = msg({ id: 'u1', content: 'Root' });
    const latest = msg({ id: 'r100', sequence: 100, content: 'Latest reply' });
    const old = msg({ id: 'r50', sequence: 50, content: 'Old reply' });
    const value = { ok: true, historyRevision: 'topic-before', root, replies: [latest], hasMore: true };
    mocks.thread.mockResolvedValueOnce(value).mockResolvedValueOnce({ ...value, replies: [old] });
    const user = userEvent.setup(); renderView();
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    const panel = screen.getByRole('complementary');
    await within(panel).findByText('Latest reply');
    await user.click(within(panel).getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await within(panel).findByText('Old reply');
    mocks.thread.mockResolvedValue({ ...value, messageUpdates: [{ ...old, content: 'Edited old reply' }] });
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await within(panel).findByText('Edited old reply');
    let finish!: (result: unknown) => void;
    mocks.thread.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ ...value, historyRevision: 'topic-after', replies: [{ ...latest, content: 'New history reply' }], hasMore: false });
    await user.click(within(panel).getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await within(panel).findByText('New history reply');
    await act(async () => finish({ ...value, replies: [msg({ id: 'r1', sequence: 1, content: 'Revoked reply' })] }));
    expect(within(panel).queryByText('Edited old reply')).toBeNull();
    expect(within(panel).queryByText('Revoked reply')).toBeNull();
    expect(within(panel).queryByText('Latest reply')).toBeNull();
  });

  it('keeps failures for newly loaded topic replies when a newer refresh overtakes pagination', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const root = msg({ id: 'u1', content: 'Root' });
    const latest = msg({ id: 'r100', sequence: 100, content: 'Latest reply' });
    const older = msg({ id: 'r50', sequence: 50, content: 'Earlier reply' });
    const failure = (source: string, name: string) => ({ executionId: `failure-${source}`, epoch: 1,
      sourceMessageId: source, botId: name, botName: name, code: 'AUTH_REQUIRED' as const, planId: null });
    const rootFailure = failure(root.id, 'Root bot');
    const latestFailure = failure(latest.id, 'Latest bot');
    const olderFailure = failure(older.id, 'Earlier bot');
    const page = { ok: true, historyRevision: 'topic-failures', root, replies: [latest], hasMore: true };
    let finishOlder!: (value: unknown) => void;
    let finishRecheck!: (value: unknown) => void;
    mocks.thread.mockResolvedValueOnce({ ...page, executionFailures: [rootFailure] })
      .mockImplementationOnce(() => new Promise(resolve => { finishOlder = resolve; }))
      .mockResolvedValueOnce({ ...page, executionFailures: [latestFailure] })
      .mockImplementation(() => new Promise(resolve => { finishRecheck = resolve; }));
    const user = userEvent.setup(); renderView();
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    const panel = screen.getByRole('complementary');
    await within(panel).findByText('Latest reply');
    await user.click(within(panel).getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await within(panel).findByText('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED:Latest bot');
    await act(async () => finishOlder({ ...page, replies: [older], executionFailures: [olderFailure, rootFailure] }));
    expect(within(panel).getByText('Earlier reply')).toBeTruthy();
    expect(within(panel).getByText('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED:Earlier bot')).toBeTruthy();
    expect(within(panel).getByText('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED:Latest bot')).toBeTruthy();
    expect(within(panel).queryByText('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED:Root bot')).toBeNull();
    expect(mocks.thread.mock.calls.at(-1)?.[0].sourceMessageIds).toContain(older.id);
    await act(async () => finishRecheck({ ...page, executionFailures: [latestFailure] }));
    expect(within(panel).queryByText('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED:Earlier bot')).toBeNull();
    expect(within(panel).getByText('Earlier reply')).toBeTruthy();
  });

  it('clears the topic window when an older page first discovers a history reset', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    const value = { ok: true, historyRevision: 'before-pagination', root: msg({ id: 'u1', content: 'Old root' }),
      replies: [msg({ id: 'r100', sequence: 100, content: 'Old visible reply' })], hasMore: true };
    let finish!: (result: unknown) => void;
    mocks.thread.mockResolvedValueOnce(value).mockResolvedValueOnce({ ...value, historyRevision: 'after-pagination', replies: [] })
      .mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const user = userEvent.setup(); renderView();
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    const panel = screen.getByRole('complementary');
    await within(panel).findByText('Old visible reply');
    await user.click(within(panel).getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(within(panel).queryByText('Old root')).toBeNull();
    expect(within(panel).queryByText('Old visible reply')).toBeNull();
    await act(async () => finish({ ...value, historyRevision: 'after-pagination', root: msg({ content: 'New root' }),
      replies: [], hasMore: false }));
    expect(within(panel).getByText('New root')).toBeTruthy();
  });

  it('never restores another account’s warm topic window', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, historyRevision: 'same-room' }) });
    mocks.thread.mockResolvedValue({ ok: true, historyRevision: 'same-room', root: msg({ id: 'u1' }),
      replies: [msg({ id: 'r1', content: 'Account A reply' })], hasMore: false });
    const user = userEvent.setup(); const view = renderView();
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    await within(screen.getByRole('complementary')).findByText('Account A reply');
    view.unmount();
    mocks.ownerGeneration = { dataOwnerId: 'account-b', generation: 2 };
    mocks.thread.mockImplementation(() => new Promise(() => {}));
    renderView();
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    expect(within(screen.getByRole('complementary')).queryByText('Account A reply')).toBeNull();
  });

  it('describes the newest replies on the thread entry under the root and opens the thread from it', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([
      msg({ id: 'u1', content: '去哪玩', replyCount: 3, threadPreview: { replies: [
        preview('r2', '小满', '爬山吧，带上相机'),
        preview('r3', '咪咪', '', { attachments: [{ name: 'map.png', category: 'image' }, { name: 'list.pdf', category: 'file' }] }),
      ] } }),
    ]) });
    const user = userEvent.setup();
    renderView();
    const card = await screen.findByRole('button', { name: t('open') });
    const description = document.getElementById(card.getAttribute('aria-describedby')!)!;
    expect(description.className).toContain('sr-only');
    expect(description.textContent).toContain('小满');
    expect(description.textContent).toContain('爬山吧，带上相机');
    expect(description.textContent).toContain(t('attachmentsSummary'));
    expect(card.textContent).toContain('bots.groupChat.server.replyCount');
    const exported = prepareShareMessageClone(card.closest('article')!)!;
    expect(exported.textContent).toContain('去哪玩');
    expect(exported.textContent).not.toContain('爬山吧，带上相机');
    expect(exported.textContent).not.toContain('map.png');
    expect(exported.querySelector('[data-thread-preview]')).toBeNull();
    const toolbarReply = screen.getByRole('button', { name: 'bots.groupChat.server.openTopic' });
    expect(toolbarReply.textContent).toBe('');
    await user.click(card);
    expect(await screen.findByRole('complementary')).toBeTruthy();
    expect(mocks.thread).toHaveBeenCalledWith(expect.objectContaining({ rootId: 'u1' }));
    await user.keyboard('{Escape}');
    expect(document.activeElement).toBe(card);
  });

  describe('topic card reply preview', () => {
    const topicGroup = (messages: BotGroupMessageView[]) => detail({ serverBacked: true, supportsTopicMode: true, chatMode: 'topic', messages });
    const topic = (overrides: Partial<BotGroupMessageView>) => msg({ id: 'u1', title: '周末去哪', content: '去哪玩', ...overrides });
    const replyBar = () => screen.getByTestId('bot-group-topic-reply-bar');
    const stamp = formatBotMessageGroupTime(1_700_000_000_000, 'en-US');
    const lineTexts = () => [...document.querySelectorAll<HTMLElement>('[data-topic-reply-preview]')].map(line => line.textContent);
    const push = () => act(async () => { mocks.pushes.forEach(listener => listener({ groupId: 'g1', change: 'messages' })); });

    it('shows a plugin label instead of the enterprise reference in reply summaries', async () => {
      const text = 'Hello [[cindy:org-plugin:c' + '2'.repeat(24) + ']]';
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: topicGroup([topic({ replyCount: 1, threadPreview: {
        replies: [preview('r1', 'Alice', text, { authorKind: 'user', authorBotId: null })],
      } })]) });
      renderView();
      await screen.findByText('周末去哪');
      expect(replyBar().textContent).toContain('Hello [settings.tabs.ghosts]');
      expect(replyBar().textContent).not.toContain('org-plugin');
    });

    it('shows the reply count once and the newest two replies oldest first in a gray block that opens the topic', async () => {
      const longName = '一位名字非常非常非常非常非常非常长的群成员'.repeat(3);
      const longText = `${'这条回复写得很长很长，'.repeat(40)}\n第二行不该另起一行`;
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: topicGroup([
        topic({ replyCount: 5, threadUnread: { count: 2, mentioned: true }, threadPreview: { replies: [
          preview('r1', '小满', '最早的回复'),
          preview('r2', '咪咪', '', { authorBotId: 'mimi', attachments: [{ name: 'map.png', category: 'image' }] }),
          preview('r3', longName, longText, { authorKind: 'user', authorBotId: null }),
        ] } }),
      ]) });
      const user = userEvent.setup();
      renderView();
      await screen.findByText('周末去哪');
      const card = screen.getByTestId('bot-group-topic-card');
      const bar = replyBar();
      expect(card.contains(bar)).toBe(true);
      expect(bar.className).toContain('rounded-lg');
      expect(bar.className).toContain('bg-[var(--surface)]');
      expect(bar.className).not.toContain('border-t');
      expect(within(card).getAllByText('bots.groupChat.server.replyCount')).toHaveLength(1);
      expect(within(bar).getByTestId('bot-group-topic-unread-count')).toBeTruthy();
      expect(within(bar).getByTestId('bot-group-topic-unread-mention')).toBeTruthy();
      expect(within(bar).queryByText('bots.groupChat.topicCard.replyTopic')).toBeNull();
      expect(within(bar).queryByText('bots.groupChat.topicCard.viewTopic')).toBeNull();

      const lines = [...bar.querySelectorAll<HTMLElement>('[data-topic-reply-preview]')];
      expect(lines.map(line => line.dataset.topicReplyPreview)).toEqual(['r2', 'r3']);
      expect(screen.queryByText('最早的回复')).toBeNull();
      expect(lines[0]!.textContent).toBe(`咪咪: ${t('image')} · map.png, ${stamp}. `);
      expect(lines[1]!.textContent).toBe(`${longName}: ${longText}, ${stamp}. `);
      expect([...bar.querySelectorAll('[data-avatar]')].map(avatar => avatar.getAttribute('data-avatar'))).toEqual(['咪咪', longName]);
      expect([...bar.querySelectorAll('time')].map(time => time.closest<HTMLElement>('[data-topic-reply-preview]')?.dataset.topicReplyPreview)).toEqual(['r2', 'r3']);
      expect(bar.querySelector('time')!.getAttribute('dateTime')).toBe(new Date(1_700_000_000_000).toISOString());

      const [avatar, author, , summary, , time] = [...lines[1]!.children] as HTMLElement[];
      expect(avatar!.getAttribute('aria-hidden')).toBe('true');
      expect(author!.className).toContain('font-semibold');
      expect(author!.className).toContain('truncate');
      expect(author!.className).toContain('max-w-[40%]');
      expect(summary!.className).toContain('truncate');
      expect(summary!.className).toContain('min-w-0');
      expect(summary!.className).toContain('flex-1');
      expect(time!.tagName).toBe('TIME');
      expect(time!.className).toContain('ml-auto');
      expect(time!.className).toContain('truncate');
      expect(lines[1]!.className).toContain('min-w-0');

      expect(bar.getAttribute('aria-label')).toBe(t('open'));
      const description = document.getElementById(bar.getAttribute('aria-describedby')!)!;
      expect(description).toBe(bar.querySelector('[data-testid="bot-group-topic-reply-preview"]'));
      expect(description.textContent).toBe(`咪咪: ${t('image')} · map.png, ${stamp}. ${longName}: ${longText}, ${stamp}. `);
      expect([...bar.querySelectorAll('.sr-only')].map(node => node.textContent)).toEqual([': ', ', ', '. ', ': ', ', ', '. ']);
      expect(document.body.textContent!.split('第二行不该另起一行')).toHaveLength(2);

      const exported = prepareShareMessageClone(card.closest('article')!)!;
      expect(exported.textContent).toContain('去哪玩');
      expect(exported.textContent).not.toContain('map.png');
      expect(exported.querySelector('[data-topic-reply-preview]')).toBeNull();
      expect(exported.querySelector('[data-testid="bot-group-topic-reply-bar"]')).toBeNull();

      await user.click(lines[1]!);
      expect(await screen.findByRole('complementary')).toBeTruthy();
      expect(mocks.thread).toHaveBeenCalledWith(expect.objectContaining({ rootId: 'u1' }));
      await waitFor(() => expect(replyBar().getAttribute('aria-expanded')).toBe('true'));
    });

    it('keeps a gray block with the total and the lock state when reply details are unavailable', async () => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: topicGroup([
        topic({ replyCount: 2, locked: true, threadPreview: { replies: [] } }),
        topic({ id: 'u2', sequence: 2, title: '晚饭吃啥', content: '吃什么', replyCount: 3 }),
      ]) });
      const user = userEvent.setup();
      renderView();
      await screen.findByText('晚饭吃啥');
      const [locked, plain] = screen.getAllByTestId('bot-group-topic-reply-bar');
      for (const bar of [locked!, plain!]) {
        expect(bar.className).toContain('rounded-lg');
        expect(bar.getAttribute('aria-label')).toBe(t('open'));
        expect(bar.getAttribute('aria-describedby')).toBeNull();
        expect(bar.querySelector('[data-topic-reply-preview]')).toBeNull();
        expect(bar.querySelector('[data-avatar]')).toBeNull();
        expect(bar.querySelector('time')).toBeNull();
        expect(within(bar).getAllByText('bots.groupChat.server.replyCount')).toHaveLength(1);
      }
      expect(within(locked!).getByTestId('bot-group-topic-locked').textContent).toBe('bots.groupChat.topicCard.lockedBadge');
      expect(within(plain!).queryByTestId('bot-group-topic-locked')).toBeNull();
      await user.click(plain!);
      await waitFor(() => expect(mocks.thread).toHaveBeenCalledWith(expect.objectContaining({ rootId: 'u2' })));
    });

    it('leaves the original reply entry of a topic without replies unchanged', async () => {
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: topicGroup([
        topic({}),
        topic({ id: 'u2', sequence: 2, title: '晚饭吃啥', content: '吃什么', locked: true, replyCount: 0 }),
      ]) });
      const user = userEvent.setup();
      renderView();
      await screen.findByText('晚饭吃啥');
      const [open, locked] = screen.getAllByTestId('bot-group-topic-reply-bar');
      for (const bar of [open!, locked!]) {
        expect(bar.className).toContain('border-t');
        expect(bar.className).not.toContain('rounded-lg');
        expect(bar.getAttribute('data-thread-preview')).toBeNull();
        expect(bar.getAttribute('aria-describedby')).toBeNull();
        expect(bar.getAttribute('aria-label')).toBe('bots.groupChat.topicCard.replyTopic');
        expect(within(bar).queryByText('bots.groupChat.server.replyCount')).toBeNull();
      }
      expect(open!.textContent).toBe('bots.groupChat.topicCard.replyTopic');
      expect(locked!.textContent).toBe('bots.groupChat.topicCard.lockedBadge');
      await user.click(open!);
      await waitFor(() => expect(mocks.thread).toHaveBeenCalledWith(expect.objectContaining({ rootId: 'u1' })));
    });

    it('follows refreshed replies and never keeps showing a deleted one', async () => {
      const r1 = preview('r1', '小满', '旧一');
      const r2 = preview('r2', '咪咪', '旧二', { authorBotId: 'mimi' });
      const r3 = preview('r3', '小满', '旧三');
      const r4 = preview('r4', '咪咪', '新回复', { authorBotId: 'mimi' });
      const serve = (replyCount: number, replies: ReturnType<typeof preview>[]) =>
        mocks.getBotGroup.mockResolvedValue({ ok: true, group: topicGroup([topic({ replyCount, threadPreview: { replies } })]) });
      const line = (author: string, text: string) => `${author}: ${text}, ${stamp}. `;
      serve(3, [r1, r2, r3]);
      renderView();
      await waitFor(() => expect(lineTexts()).toEqual([line('咪咪', '旧二'), line('小满', '旧三')]));

      serve(4, [r2, r3, r4]);
      await push();
      await waitFor(() => expect(lineTexts()).toEqual([line('小满', '旧三'), line('咪咪', '新回复')]));

      serve(3, [r1, r2, r3]);
      await push();
      await waitFor(() => expect(lineTexts()).toEqual([line('咪咪', '旧二'), line('小满', '旧三')]));
      expect(screen.queryByText('新回复')).toBeNull();

      serve(1, [r2, r3]);
      await push();
      await waitFor(() => expect(lineTexts()).toEqual([line('小满', '旧三')]));
      expect(screen.queryByText('旧二')).toBeNull();

      serve(0, [r3]);
      await push();
      await waitFor(() => expect(lineTexts()).toEqual([]));
      expect(replyBar().className).toContain('border-t');
      expect(replyBar().getAttribute('aria-describedby')).toBeNull();
      expect(replyBar().getAttribute('aria-label')).toBe('bots.groupChat.topicCard.replyTopic');
      expect(document.body.textContent).not.toContain('旧三');
    });
  });

  it.each(['bot', 'user'] as const)('renders a plugin card on the original %s reply posted back to the group', async authorKind => {
    const pluginId = 'c' + '5'.repeat(24);
    const plugin = { pluginId, name: 'Shared calendar', description: null };
    Object.assign(window.electronAPI, { pluginMarket: { groupPreviews: async () => [plugin] } });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([msg({ id: 'copy', threadShare: share({
      authorKind, content: 'Rooms\n[[cindy:org-plugin:' + pluginId + ']]',
    }) })]) });
    renderView();
    expect(await screen.findByText(plugin.name)).toBeTruthy();
    expect(document.body.textContent).not.toContain(pluginId);
  });

  it('keeps the original author and the sharer apart, and jumps from a share to its reply', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([
      msg({ id: 'u1', content: '去哪玩' }),
      msg({ id: 's-other', sequence: 2, authorKind: 'user', isSelf: false, authorName: 'Alice', content: '↪ 小满: fallback', threadShare: share() }),
      msg({ id: 's-own', sequence: 3, content: '↪ 我: fallback', threadShare: share({ messageId: 'reply-u1', authorKind: 'user', authorBotId: null, authorName: '我', sharedByAuthor: true, content: '我自己的回复' }) }),
      msg({ id: 's-gone', sequence: 4, authorKind: 'user', isSelf: false, authorName: 'Alice', content: '↪ x: fallback', threadShare: share({ status: 'unavailable', authorName: '', content: '' }) }),
    ]) });
    const user = userEvent.setup();
    renderView();
    const other = (await screen.findByText(`${t('sharedReplyFrom')}:小满`)).closest('article')!;
    expect(within(other).getByText('Alice')).toBeTruthy();
    expect(within(other).getByText('原话：@咪咪 周六见')).toBeTruthy();
    expect(within(other).queryByText('↪ 小满: fallback')).toBeNull();
    const exported = prepareShareMessageClone(other)!;
    expect(exported.textContent).toContain('Alice');
    expect(exported.textContent).toContain('小满');
    expect(exported.textContent).toContain('原话：@咪咪 周六见');
    expect(exported.textContent).not.toContain(t('viewThread'));
    const own = screen.getByText(t('alsoSent')).closest('article')!;
    expect(within(own).getByText('我自己的回复')).toBeTruthy();
    expect(screen.getByText(t('sourceUnavailable'))).toBeTruthy();
    const gone = screen.getByText(t('sourceUnavailable')).closest('article')!;
    expect(within(gone).queryByRole('button', { name: t('viewThread') })).toBeNull();
    await user.click(within(other).getByRole('button', { name: t('viewThread') }));
    const panel = await screen.findByRole('complementary');
    await waitFor(() => expect(within(panel).getByText('Reply to u1').closest('[data-bot-group-message-id]')?.querySelector('[data-group-locate-highlight]:not([hidden])')).not.toBeNull());
    expect(within(panel).getByRole('button', { name: t('postedBySelf') })).toBeTruthy();
    await user.click(within(panel).getByRole('button', { name: t('postedBySelf') }));
    expect(own.closest('[data-bot-group-message-id]')?.querySelector('[data-group-locate-highlight]:not([hidden])')).not.toBeNull();
  });

  it('sends to the thread only by default, and to both places when asked', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([msg({ id: 'u1', content: '去哪玩' })]) });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = await screen.findByRole('complementary');
    const toggle = within(panel).getByRole('checkbox', { name: t('alsoSend') });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    await user.type(within(panel).getByRole('textbox'), 'thread only{Enter}');
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(1));
    expect(mocks.shareToMain).not.toHaveBeenCalled();
    await user.click(toggle);
    expect((toggle as HTMLInputElement).checked).toBe(true);
    mocks.reply.mockResolvedValueOnce({ ok: true, messageId: 'reply-2' });
    await user.type(within(panel).getByRole('textbox'), '@咪咪 both{Enter}');
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledWith({ groupId: 'g1', messageId: 'reply-2' }));
    expect(mocks.reply).toHaveBeenCalledTimes(2);
    expect(mocks.reply.mock.calls[1][0]).toMatchObject({ rootId: 'u1', text: '@咪咪 both' });
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
  });

  it('ends the topic sending state on its receipt while the history echo is still loading', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([msg({ id: 'u1', content: 'Root' })]) });
    let confirm!: (result: unknown) => void;
    mocks.reply.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    const user = userEvent.setup(); renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = await screen.findByRole('complementary');
    await within(panel).findByText('Thread root u1');
    mocks.thread.mockImplementation(() => new Promise(() => {}));
    mocks.shareToMain.mockImplementationOnce(() => new Promise(() => {}));
    await user.click(within(panel).getByRole('checkbox', { name: t('alsoSend') }));
    const input = within(panel).getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Receipt before echo' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const article = (await within(panel).findByText('Receipt before echo')).closest('article')!;
    expect(article.getAttribute('aria-busy')).toBe('true');
    await act(async () => confirm({ ok: true, messageId: 'confirmed-topic-reply' }));
    expect(article.getAttribute('aria-busy')).not.toBe('true');
    expect(mocks.shareToMain).toHaveBeenCalledWith({ groupId: 'g1', messageId: 'confirmed-topic-reply' });
    expect(input.hasAttribute('disabled')).toBe(false);
    expect(within(panel).getAllByText('Receipt before echo')).toHaveLength(1);
    expect(within(article).queryByRole('button', { name: 'chat.messageActionBar.moreActions' })).toBeNull();
  });

  it.each([false, true])('shows a pending main-chat copy immediately (failed: %s)', async failed => {
    const initial = group([msg({ id: 'u1', content: 'Root' })]);
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: initial });
    let settle!: (result: unknown) => void;
    mocks.shareToMain.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    const user = userEvent.setup(); renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = await screen.findByRole('complementary');
    const reply = (await within(panel).findByText('Reply to u1')).closest('article')!;
    fireEvent.pointerDown(within(reply).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    await user.click(await screen.findByRole('menuitem', { name: t('postToMain') }));
    const timeline = screen.getByTestId('bot-group-timeline');
    const row = (await within(timeline).findByText('Reply to u1')).closest('article')!;
    expect(row.getAttribute('aria-busy')).toBe('true');
    expect(within(row).getByText('bots.groupChat.timeline.sending')).toBeTruthy();
    await act(async () => settle(failed ? { ok: false, errorCode: 'SERVICE_ERROR' }
      : { ok: true, messageId: 'real-main-copy', alreadyShared: false }));
    if (failed) { expect(within(timeline).queryByText('Reply to u1')).toBeNull(); return; }
    expect(row.getAttribute('aria-busy')).not.toBe('true');
    const real = msg({ id: 'real-main-copy', sequence: 20, content: '', isSelf: true, threadShare: {
      messageId: 'reply-u1', threadRootId: 'u1', status: 'available', authorKind: 'user', authorBotId: null,
      authorName: '', sharedByAuthor: true, content: 'Reply to u1', attachments: [], createdAt: 1, edited: false } });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...initial, messages: [...initial.messages, real] } });
    act(() => { for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' }); });
    await waitFor(() => expect(within(timeline).getAllByText('Reply to u1')).toHaveLength(1));
    expect(within(timeline).getByText('Reply to u1').closest('article')).toBe(row);
  });

  it('retries only the main-chat copy after the reply already reached the thread', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([msg({ id: 'u1', content: '去哪玩' })]) });
    mocks.shareToMain.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR' });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = await screen.findByRole('complementary');
    await user.click(within(panel).getByRole('checkbox', { name: t('alsoSend') }));
    await user.type(within(panel).getByRole('textbox'), 'both{Enter}');
    const retry = await within(panel).findByRole('button', { name: t('retryPost') });
    act(() => { for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' }); });
    await waitFor(() => expect(mocks.thread.mock.calls.length).toBeGreaterThan(1));
    expect(within(panel).getByText(t('alsoSendFailed'))).toBeTruthy();
    await user.click(retry);
    await waitFor(() => expect(within(panel).queryByRole('button', { name: t('retryPost') })).toBeNull());
    expect(mocks.shareToMain.mock.calls).toEqual([[{ groupId: 'g1', messageId: 'new-reply' }], [{ groupId: 'g1', messageId: 'new-reply' }]]);
    expect(mocks.reply).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('drops an unavailable main-chat copy and reports why (after transient failure: %s)', async retrying => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([msg({ id: 'u1', content: '去哪玩' })]) });
    if (retrying) mocks.shareToMain.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR' });
    mocks.shareToMain.mockResolvedValueOnce({ ok: false, errorCode: 'SHARE_UNAVAILABLE' });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = await screen.findByRole('complementary');
    await user.click(within(panel).getByRole('checkbox', { name: t('alsoSend') }));
    await user.type(within(panel).getByRole('textbox'), 'both{Enter}');
    if (retrying) await user.click(await within(panel).findByRole('button', { name: t('retryPost') }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(t('shareUnavailable')));
    expect(within(panel).queryByRole('button', { name: t('retryPost') })).toBeNull();
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.shareToMain).toHaveBeenCalledTimes(retrying ? 2 : 1);
  });

  it.each([false, true])('reuses a failed plugin-only reply ID on remount only for an identical card (label changed: %s)', async changed => {
    const item = { pluginId: 'c' + '3'.repeat(24), name: 'Calendar', scope: 'public', sourceType: 'server', icon: null };
    const url = 'https://share.cindy.app/s/' + 't'.repeat(32);
    const prepareShare = vi.fn().mockResolvedValue({ url });
    Object.assign(window.electronAPI, { pluginMarket: { query: vi.fn().mockResolvedValue({ items: [item], nextCursor: null }), prepareShare } });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([msg({ id: 'u1', content: 'Topic' })]) });
    mocks.reply.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR' });
    const open = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
      return within(await screen.findByRole('complementary'));
    };
    const view = renderView();
    const panel = await open();
    fireEvent.pointerDown(await panel.findByRole('button', { name: 'bots.groupChat.composer.more' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'bots.groupChat.composer.sendPlugin' }));
    fireEvent.click(await screen.findByText(item.name));
    fireEvent.click(panel.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(1));
    view.unmount();
    if (changed) {
      const original = mocks.t;
      const translate = vi.spyOn(mocks, 't').mockImplementation((key, options) => key === 'settings.tabs.ghosts' ? 'Plugins' : original(key, options));
      onTestFinished(() => { translate.mockRestore(); });
    }
    renderView();
    const reopened = await open();
    await reopened.findByText(item.name);
    fireEvent.click(reopened.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(2));
    expect(prepareShare).not.toHaveBeenCalled();
    const first = mocks.reply.mock.calls[0][0];
    const retry = mocks.reply.mock.calls[1][0];
    expect(retry).toMatchObject({ text: '', pluginCard: { data: { pluginId: item.pluginId, scope: 'public' } } });
    if (changed) {
      expect(retry.pluginCard.fallback).not.toBe(first.pluginCard.fallback);
      expect(retry.clientId).not.toBe(first.clientId);
    } else {
      expect(retry.pluginCard).toEqual(first.pluginCard);
      expect(retry.clientId).toBe(first.clientId);
    }
  });

  it('keeps one send identity across a failed reply and never posts to the main chat before it lands', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([msg({ id: 'u1', content: '去哪玩' })]) });
    mocks.reply.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR' });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = await screen.findByRole('complementary');
    await user.click(within(panel).getByRole('checkbox', { name: t('alsoSend') }));
    await user.type(within(panel).getByRole('textbox'), 'both{Enter}');
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(1));
    expect(mocks.shareToMain).not.toHaveBeenCalled();
    expect((within(panel).getByRole('checkbox', { name: t('alsoSend') }) as HTMLInputElement).checked).toBe(true);
    await user.click(within(panel).getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledTimes(1));
    expect(mocks.reply.mock.calls[1][0].clientId).toBe(mocks.reply.mock.calls[0][0].clientId);
  });

  it('does not carry the choice into another thread', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([msg({ id: 'u1', content: 'A' }), msg({ id: 'u2', sequence: 2, content: 'B' })]) });
    const user = userEvent.setup();
    renderView();
    const [first, second] = await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' });
    await user.click(first!);
    await user.click(within(await screen.findByRole('complementary')).getByRole('checkbox', { name: t('alsoSend') }));
    await user.click(second!);
    await screen.findByText('Reply to u2');
    expect((within(screen.getByRole('complementary')).getByRole('checkbox', { name: t('alsoSend') }) as HTMLInputElement).checked).toBe(false);
  });

  it('posts an existing reply, including someone else’s, from its menu', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: group([msg({ id: 'u1', content: '去哪玩' })]) });
    mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1', content: '去哪玩' }), hasMore: false,
      replies: [msg({ id: 'alice-reply', authorKind: 'user', isSelf: false, authorName: 'Alice', content: 'Alice says hi' })] });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const reply = (await within(await screen.findByRole('complementary')).findByText('Alice says hi')).closest('article')!;
    fireEvent.pointerDown(within(reply).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    await user.click(await screen.findByRole('menuitem', { name: t('postToMain') }));
    expect(mocks.shareToMain).toHaveBeenCalledWith({ groupId: 'g1', messageId: 'alice-reply' });
    expect(await within(reply).findByRole('button', { name: t('postedBySelf') })).toBeTruthy();
    expect(mocks.reply).not.toHaveBeenCalled();
  });
});

describe('thread share follow-ups', () => {
  const t = (name: string) => `bots.groupChat.server.thread.${name}`;
  const share = (overrides: Partial<NonNullable<BotGroupMessageView['threadShare']>> = {}): NonNullable<BotGroupMessageView['threadShare']> => ({
    messageId: 'reply-x', threadRootId: 'u1', status: 'available', authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满',
    sharedByAuthor: false, content: '服务器上的原文', attachments: [], createdAt: 1_700_000_000_000, edited: false, ...overrides });

  it('shows a loading placeholder, never the card text, while the reply is read', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [
      msg({ id: 's1', authorKind: 'user', isSelf: false, authorName: 'Alice', content: '↪ 冒充: 卡片文字', threadShare: share({ status: 'loading', authorName: '', content: '' }) }),
    ] }) });
    renderView();
    expect(await screen.findByText(t('loadingSource'))).toBeTruthy();
    expect(screen.queryByText('↪ 冒充: 卡片文字')).toBeNull();
  });

  it.each(['unavailable', 'available'] as const)('keeps a %s share as a quote when it is the thread root', async status => {
    const root = msg({ id: 's1', authorKind: 'user', isSelf: false, authorName: 'Alice', content: '↪ 冒充: 卡片文字', replyCount: 1,
      threadShare: share(status === 'available'
        ? { attachments: [{ id: 'f1', name: '路线.pdf', category: 'file', mimeType: 'application/pdf', size: 1, url: null, path: '/tmp/路线.pdf' }] }
        : { status: 'unavailable', authorName: '', content: '' }) });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [root] }) });
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.openTopic' }));
    const panel = await screen.findByRole('complementary');
    await waitFor(() => expect(within(panel).getAllByRole('figure').length).toBe(1));
    expect(within(panel).queryByText('↪ 冒充: 卡片文字')).toBeNull();
    if (status === 'available') {
      expect(within(panel).getByText('服务器上的原文')).toBeTruthy();
      expect(within(panel).getByText('路线.pdf')).toBeTruthy();
    } else expect(within(panel).getByText(t('sourceUnavailable'))).toBeTruthy();
  });

  it('keeps the share it got back and says when that share is on an older page', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: 'u1', content: '去哪玩' })] }) });
    mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1', content: '去哪玩' }), hasMore: false,
      replies: [msg({ id: 'alice-reply', authorKind: 'user', isSelf: false, authorName: 'Alice', content: 'Alice says hi' })] });
    mocks.shareToMain.mockResolvedValue({ ok: true, messageId: 'old-share', alreadyShared: false });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const reply = (await within(await screen.findByRole('complementary')).findByText('Alice says hi')).closest('article')!;
    fireEvent.pointerDown(within(reply).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    await user.click(await screen.findByRole('menuitem', { name: t('postToMain') }));
    const badge = await within(reply).findByRole('button', { name: t('postedBySelf') });
    expect((badge as HTMLButtonElement).disabled).toBe(false);
    await user.click(badge);
    expect(mocks.toastInfo).toHaveBeenCalledWith(t('shareNotLoaded'));
    fireEvent.pointerDown(within(reply).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    expect(await screen.findByRole('menuitem', { name: t('viewInMain') })).toBeTruthy();
  });

  it('stops offering to post a reply whose existing share cannot be located', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: 'u1', content: '去哪玩' })] }) });
    mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1', content: '去哪玩' }), hasMore: false,
      replies: [msg({ id: 'alice-reply', authorKind: 'user', isSelf: false, authorName: 'Alice', content: 'Alice says hi' })] });
    mocks.shareToMain.mockResolvedValue({ ok: true, messageId: null, alreadyShared: true });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const reply = (await within(await screen.findByRole('complementary')).findByText('Alice says hi')).closest('article')!;
    fireEvent.pointerDown(within(reply).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    await user.click(await screen.findByRole('menuitem', { name: t('postToMain') }));
    const badge = await within(reply).findByRole('button', { name: t('postedBySelf') });
    expect((badge as HTMLButtonElement).disabled).toBe(true);
    const more = within(reply).queryByRole('button', { name: 'chat.messageActionBar.moreActions' });
    if (more) {
      fireEvent.pointerDown(more, { button: 0, ctrlKey: false });
      await screen.findAllByRole('menuitem');
    }
    expect(screen.queryByRole('menuitem', { name: t('postToMain') })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: t('viewInMain') })).toBeNull();
    expect(mocks.shareToMain).toHaveBeenCalledTimes(1);
  });

  it("shows the reader's own share over another member's that the main chat has loaded", async () => {
    const bobShare = msg({ id: 'bob-share', sequence: 2, authorKind: 'user', isSelf: false, authorBotId: 'bob', authorName: 'Bob', content: '↪ 卡片',
      threadShare: { messageId: 'alice-reply', threadRootId: 'u1', status: 'available', authorKind: 'user', authorBotId: null, authorName: 'Alice',
        sharedByAuthor: false, content: 'Alice says hi', attachments: [], createdAt: 1, edited: false } });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: 'u1', content: '去哪玩' }), bobShare] }) });
    mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1', content: '去哪玩' }), hasMore: false,
      replies: [msg({ id: 'alice-reply', authorKind: 'user', isSelf: false, authorName: 'Alice', content: 'Alice says hi' })] });
    mocks.shareToMain.mockResolvedValue({ ok: true, messageId: 'my-old-share', alreadyShared: true });
    const user = userEvent.setup();
    renderView();
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    const panel = await screen.findByRole('complementary');
    const reply = (await within(panel).findByText('Alice says hi')).closest('article')!;
    expect(await within(reply).findByRole('button', { name: t('postedToMain') })).toBeTruthy();
    fireEvent.pointerDown(within(reply).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    await user.click(await screen.findByRole('menuitem', { name: t('postToMain') }));
    expect(await within(reply).findByRole('button', { name: t('postedBySelf') })).toBeTruthy();
    fireEvent.pointerDown(within(reply).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    expect(await screen.findByRole('menuitem', { name: t('viewInMain') })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: t('postToMain') })).toBeNull();
  });

  it('does not count a share the server could not resolve in its claimed thread as posted', async () => {
    const misplaced = msg({ id: 'my-bad-share', sequence: 2, content: '↪ 卡片',
      threadShare: share({ messageId: 'alice-reply', threadRootId: 'elsewhere', status: 'unavailable', authorName: '', content: '' }) });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: 'u1', content: '去哪玩' }), misplaced] }) });
    mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1', content: '去哪玩' }), hasMore: false,
      replies: [msg({ id: 'alice-reply', authorKind: 'user', isSelf: false, authorName: 'Alice', content: 'Alice says hi' })] });
    const user = userEvent.setup();
    renderView();
    await user.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    const reply = (await within(await screen.findByRole('complementary')).findByText('Alice says hi')).closest('article')!;
    expect(within(reply).queryByRole('button', { name: t('postedBySelf') })).toBeNull();
    expect(within(reply).queryByRole('button', { name: t('postedToMain') })).toBeNull();
    fireEvent.pointerDown(within(reply).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    expect(await screen.findByRole('menuitem', { name: t('postToMain') })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: t('viewInMain') })).toBeNull();
  });

  it('keeps every failed main-chat copy retryable, across switching threads', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: 'u1', content: 'A' }), msg({ id: 'u2', sequence: 2, content: 'B' })] }) });
    mocks.reply.mockResolvedValueOnce({ ok: true, messageId: 'first' }).mockResolvedValueOnce({ ok: true, messageId: 'second' });
    mocks.shareToMain.mockResolvedValue({ ok: false, errorCode: 'SERVICE_ERROR' });
    const user = userEvent.setup();
    renderView();
    const [first, second] = await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' });
    await user.click(first!);
    let panel = await screen.findByRole('complementary');
    for (const text of ['one', 'two']) {
      await user.click(within(panel).getByRole('checkbox', { name: t('alsoSend') }));
      await user.type(within(panel).getByRole('textbox'), `${text}{Enter}`);
      await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledWith({ groupId: 'g1', messageId: text === 'one' ? 'first' : 'second' }));
    }
    await within(panel).findByRole('button', { name: t('retryPost') });
    await user.click(second!);
    await screen.findByText('Reply to u2');
    expect(within(screen.getByRole('complementary')).queryByRole('button', { name: t('retryPost') })).toBeNull();
    await user.click(first!);
    panel = await screen.findByRole('complementary');
    const retry = await within(panel).findByRole('button', { name: t('retryPost') });
    mocks.shareToMain.mockClear().mockResolvedValue({ ok: true, messageId: 'share', alreadyShared: false });
    await user.click(retry);
    await waitFor(() => expect(within(panel).queryByRole('button', { name: t('retryPost') })).toBeNull());
    expect(mocks.shareToMain.mock.calls.map(([input]) => input.messageId)).toEqual(['first', 'second']);
    expect(mocks.reply).toHaveBeenCalledTimes(2);
  });

  it.each(['away', 'back'] as const)('keeps a main-chat copy retryable when it fails after leaving the thread (reader %s)', async (where) => {
    const [rootA, rootB] = [`${where}-a`, `${where}-b`];
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: rootA, content: 'A' }), msg({ id: rootB, sequence: 2, content: 'B' })] }) });
    mocks.reply.mockResolvedValue({ ok: true, messageId: 'first' });
    let fail!: () => void;
    mocks.shareToMain.mockReturnValueOnce(new Promise(resolve => { fail = () => resolve({ ok: false, errorCode: 'SERVICE_ERROR' }); }));
    const user = userEvent.setup();
    renderView();
    const [first, second] = await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' });
    await user.click(first!);
    const panel = await screen.findByRole('complementary');
    await user.click(within(panel).getByRole('checkbox', { name: t('alsoSend') }));
    await user.type(within(panel).getByRole('textbox'), 'one{Enter}');
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledTimes(1));
    await user.click(second!);
    await screen.findByText(`Reply to ${rootB}`);
    if (where === 'away') await act(async () => fail());
    await user.click(first!);
    const reopened = await screen.findByRole('complementary');
    await within(reopened).findByText(`Reply to ${rootA}`);
    if (where === 'back') {
      expect(within(reopened).queryByRole('button', { name: t('retryPost') })).toBeNull();
      await act(async () => fail());
    }
    expect(await within(reopened).findByRole('button', { name: t('retryPost') })).toBeTruthy();
  });
});

describe('shares on older pages', () => {
  const t = (name: string) => `bots.groupChat.server.thread.${name}`;

  it('follows the reply after an edit or deletion without a click or reopen', async () => {
    const oldShare = msg({ id: 'old-share', sequence: 1, authorKind: 'user', isSelf: false, authorBotId: 'alice-actor', authorName: 'Alice', content: '↪ 冒充: 卡片文字',
      threadShare: { messageId: 'old-reply', threadRootId: 'old-root', status: 'available', authorKind: 'bot', authorBotId: 'xiaoman', authorName: '小满',
        sharedByAuthor: false, content: '加载时的原文', attachments: [], createdAt: 1, edited: false } });
    const latest = detail({ serverBacked: true, hasMoreBefore: true, messages: [msg({ id: 'new', sequence: 50, content: '最新' })] });
    mocks.getBotGroup
      .mockResolvedValueOnce({ ok: true, group: latest })
      .mockResolvedValueOnce({ ok: true, group: { ...latest, hasMoreBefore: false, messages: [oldShare] } })
      .mockResolvedValue({ ok: true, group: { ...latest, threadShareUpdates: { 'old-share': { ...oldShare.threadShare!, status: 'unavailable', authorName: '', content: '' } } } });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    expect(await screen.findByText('加载时的原文')).toBeTruthy();
    act(() => { for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' }); });
    expect(await screen.findByText(t('sourceUnavailable'))).toBeTruthy();
    expect(screen.queryByText('加载时的原文')).toBeNull();
    expect(screen.queryByText('↪ 冒充: 卡片文字')).toBeNull();
    expect(mocks.getBotGroup).toHaveBeenLastCalledWith('g1', expect.objectContaining({
      shownShares: [{ id: 'old-share', messageId: 'old-reply', threadRootId: 'old-root', sharerId: 'alice-actor' }] }));
  });

  it.each(['refresh', 'page'] as const)('checks the shares of an older page that races an edit refresh (%s lands first)', async (first) => {
    const share = { messageId: 'old-reply', threadRootId: 'old-root', status: 'available' as const, authorKind: 'bot' as const, authorBotId: 'xiaoman', authorName: '小满',
      sharedByAuthor: false, content: '编辑前的原文', attachments: [], createdAt: 1, edited: false, version: 1 };
    const oldShare = msg({ id: 'old-share', sequence: 1, authorKind: 'user', isSelf: false, authorBotId: 'alice-actor', authorName: 'Alice', content: '↪ 卡片文字', threadShare: share });
    const latest = detail({ serverBacked: true, hasMoreBefore: true, threadShareVersion: 1, messages: [msg({ id: 'new', sequence: 50, content: '最新' })] });
    let finishPage!: (result: { ok: true; group: BotGroupDetail }) => void;
    let finishRefresh!: (result: { ok: true; group: BotGroupDetail }) => void;
    mocks.getBotGroup
      .mockResolvedValueOnce({ ok: true, group: latest })
      .mockReturnValueOnce(new Promise(resolve => { finishPage = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve; }))
      .mockImplementation(async (_groupId: string, options?: { shownShares?: Array<{ id: string }> }) => ({ ok: true, group: { ...latest, threadShareVersion: 2,
        ...(options?.shownShares?.some(item => item.id === 'old-share')
          ? { threadShareUpdates: { 'old-share': { ...share, content: '编辑后的原文', edited: true, version: 2 } } } : {}) } }));
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await waitFor(() => expect(mocks.getBotGroup).toHaveBeenCalledTimes(3));
    const page = () => finishPage({ ok: true, group: { ...latest, hasMoreBefore: false, messages: [oldShare] } });
    const refresh = () => finishRefresh({ ok: true, group: { ...latest, threadShareVersion: 2 } });
    for (const land of first === 'refresh' ? [refresh, page] : [page, refresh]) await act(async () => land());
    expect(await screen.findByText('编辑后的原文')).toBeTruthy();
    expect(screen.queryByText('编辑前的原文')).toBeNull();
  });

  it('checks each new version once without looping when a source cannot be confirmed', async () => {
    const share = { messageId: 'old-reply', threadRootId: 'old-root', status: 'available' as const, authorKind: 'bot' as const, authorBotId: 'xiaoman', authorName: '小满',
      sharedByAuthor: false, content: '原文', attachments: [], createdAt: 1, edited: false, version: 1 };
    const oldShare = msg({ id: 'old-share', sequence: 1, authorKind: 'user', isSelf: false, authorBotId: 'alice-actor', authorName: 'Alice', content: '↪ 卡片文字', threadShare: share });
    let version = 1;
    mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { beforeSequence?: number }) => ({ ok: true, group: detail({ serverBacked: true,
      threadShareVersion: version, ...(options?.beforeSequence ? { hasMoreBefore: false, messages: [oldShare] } : { hasMoreBefore: true, messages: [msg({ id: 'new', sequence: 50, content: '最新' })] }) }) }));
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await screen.findByText('原文');
    const settle = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); }); };
    version = 2;
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await settle();
    const afterFirstEdit = mocks.getBotGroup.mock.calls.length;
    version = 3;
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await settle();
    expect(mocks.getBotGroup.mock.calls.length - afterFirstEdit).toBe(2);
    await settle();
    expect(mocks.getBotGroup.mock.calls.length - afterFirstEdit).toBe(2);
  });

  it('waits for a follow-up before another, whatever else commits meanwhile', async () => {
    const share = { messageId: 'old-reply', threadRootId: 'old-root', status: 'available' as const, authorKind: 'bot' as const, authorBotId: 'xiaoman', authorName: '小满',
      sharedByAuthor: false, content: '原文', attachments: [], createdAt: 1, edited: false, version: 1 };
    const oldShare = msg({ id: 'old-share', sequence: 20, authorKind: 'user', isSelf: false, authorBotId: 'alice-actor', authorName: 'Alice', content: '↪ 卡片文字', threadShare: share });
    const latest = detail({ serverBacked: true, hasMoreBefore: true, threadShareVersion: 2, messages: [msg({ id: 'new', sequence: 50, content: '最新' })] });
    const followUps: Array<() => void> = [];
    mocks.getBotGroup.mockImplementation((_groupId: string, options?: { beforeSequence?: number; shownShares?: unknown[] }) => {
      if (options?.beforeSequence === 50) return Promise.resolve({ ok: true, group: { ...latest, messages: [oldShare] } });
      if (options?.beforeSequence) return Promise.resolve({ ok: true, group: { ...latest, hasMoreBefore: false, messages: [msg({ id: 'oldest', sequence: 1, content: '更早' })] } });
      if (options?.shownShares?.length) return new Promise(resolve => followUps.push(() => resolve({ ok: true, group: latest })));
      return Promise.resolve({ ok: true, group: latest });
    });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await waitFor(() => expect(followUps).toHaveLength(1));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await screen.findByText('更早');
    await act(async () => { await Promise.resolve(); });
    expect(followUps).toHaveLength(1);
  });
});

describe('more older shares than one refresh re-reads', () => {
  beforeEach(() => acquirePageTextAccess());
  const t = (name: string) => `bots.groupChat.server.thread.${name}`;

  it.each(['source', 'attachment'] as const)('settles every older %s after overlapping completion pushes', { timeout: 20_000 }, async (pending) => {
    const older = Array.from({ length: 201 }, (_, i) => msg({ id: `share-${i}`, sequence: i + 1, content: 'card fallback',
      threadShare: { messageId: `reply-${i}`, threadRootId: 'root', status: pending === 'source' ? 'loading' : 'available',
        authorKind: 'user', authorBotId: null, authorName: 'Alice', sharedByAuthor: true, content: pending === 'source' ? '' : `原文 ${i}`,
        attachments: pending === 'attachment' ? [{ id: `file-${i}`, name: `pending-${i}.pdf`, category: 'file', mimeType: 'application/pdf', size: 0, url: null, path: null, state: 'loading' }] : [],
        createdAt: 1, edited: false, version: 2 } }));
    const latest = detail({ serverBacked: true, hasMoreBefore: true, threadShareVersion: 2, messages: [msg({ id: 'new', sequence: 500, content: '最新' })] });
    const finish: Array<() => void> = [];
    mocks.getBotGroup.mockImplementation((_groupId: string, options?: { beforeSequence?: number; shownShares?: Array<{ id: string }> }) => {
      if (options?.beforeSequence) return Promise.resolve({ ok: true, group: { ...latest, hasMoreBefore: false, messages: older } });
      if (!options?.shownShares?.length) return Promise.resolve({ ok: true, group: latest });
      const updates = Object.fromEntries(options.shownShares.map(ref => {
        const i = Number(ref.id.slice(6));
        return [ref.id, { ...older[i]!.threadShare!, status: 'available', content: `核对 ${i}`, attachments: [] }];
      }));
      return new Promise(resolve => finish.push(() => resolve({ ok: true, group: { ...latest, threadShareUpdates: updates } })));
    });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await waitFor(() => expect(document.querySelectorAll('[data-share-message-id]').length).toBeGreaterThan(200));
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
    expect(finish).toHaveLength(1);
    await act(async () => finish[0]!());
    await waitFor(() => expect(finish).toHaveLength(2));
    await act(async () => finish[1]!());
    expect(await screen.findByText('核对 0')).toBeTruthy();
    expect(screen.getByText('核对 200')).toBeTruthy();
    expect(screen.queryByText(t('loadingSource'))).toBeNull();
    expect(screen.queryByText('pending-0.pdf')).toBeNull();
    expect(finish).toHaveLength(2);
  });

  it('checks all loaded shares in one refresh, including the oldest deleted source', { timeout: 20_000 }, async () => {
    type Share = NonNullable<BotGroupMessageView['threadShare']>;
    const shareOf = (i: number, extra: Partial<Share> = {}): Share => ({ messageId: `reply-${i}`, threadRootId: 'root', status: 'available', authorKind: 'bot',
      authorBotId: 'xiaoman', authorName: '小满', sharedByAuthor: false, content: `原文 ${i}`, attachments: [], createdAt: 1, edited: false, version: 1, ...extra });
    const older = Array.from({ length: 201 }, (_, i) => msg({ id: `share-${i}`, sequence: i + 1, authorKind: 'user', isSelf: false, authorBotId: 'alice',
      authorName: 'Alice', content: `↪ 卡片 ${i}`, threadShare: shareOf(i) }));
    const latest = detail({ serverBacked: true, hasMoreBefore: true, threadShareVersion: 1, messages: [msg({ id: 'new', sequence: 500, content: '最新' })] });
    let version = 1;
    const refreshes: Array<string[]> = [];
    mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { beforeSequence?: number; shownShares?: Array<{ id: string; messageId: string }> }) => {
      if (options?.beforeSequence) return { ok: true, group: { ...latest, hasMoreBefore: false, messages: older } };
      refreshes.push((options?.shownShares ?? []).map(share => share.id));
      const threadShareUpdates = Object.fromEntries((options?.shownShares ?? []).map(share => [share.id, share.messageId === 'reply-0'
        ? shareOf(0, { status: 'unavailable', authorName: '', content: '', version }) : shareOf(Number(share.messageId.slice(6)), { version })]));
      return { ok: true, group: { ...latest, threadShareVersion: version, threadShareUpdates } };
    });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    expect(await screen.findByText('原文 0')).toBeTruthy();
    version = 2;
    act(() => { for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' }); });
    await screen.findByText(t('sourceUnavailable'));
    await waitFor(() => expect(screen.queryByText(t('loadingSource'))).toBeNull());
    expect(screen.queryByText('原文 0')).toBeNull();
    expect(screen.getAllByText(t('sourceUnavailable')).length).toBe(1);
    expect(refreshes).toHaveLength(2);
    expect(refreshes[1]).toHaveLength(201);
    expect(screen.queryByText('↪ 卡片 0')).toBeNull();
  });

  it('checks a stale share even when a full batch of newer ones is still loading', { timeout: 20_000 }, async () => {
    type Share = NonNullable<BotGroupMessageView['threadShare']>;
    const shareOf = (i: number, extra: Partial<Share> = {}): Share => ({ messageId: `reply-${i}`, threadRootId: 'root', status: 'available', authorKind: 'bot',
      authorBotId: 'xiaoman', authorName: '小满', sharedByAuthor: false, content: `原文 ${i}`, attachments: [], createdAt: 1, edited: false, version: 2, ...extra });
    const older = Array.from({ length: 201 }, (_, i) => msg({ id: `share-${i}`, sequence: i + 1, authorKind: 'user', isSelf: false, authorBotId: 'alice',
      authorName: 'Alice', content: `↪ 卡片 ${i}`, threadShare: i === 0 ? shareOf(0, { version: 1 }) : shareOf(i, { status: 'loading', authorName: '', content: '' }) }));
    const latest = detail({ serverBacked: true, hasMoreBefore: true, threadShareVersion: 2, messages: [msg({ id: 'new', sequence: 500, content: '最新' })] });
    const refreshes: Array<string[]> = [];
    mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { beforeSequence?: number; shownShares?: Array<{ id: string; messageId: string }> }) => {
      if (options?.beforeSequence) return { ok: true, group: { ...latest, hasMoreBefore: false, messages: older } };
      refreshes.push((options?.shownShares ?? []).map(share => share.id));
      const threadShareUpdates = Object.fromEntries((options?.shownShares ?? []).map(share => [share.id, share.messageId === 'reply-0'
        ? shareOf(0, { content: '核对后的原文' }) : shareOf(Number(share.messageId.slice(6)), { status: 'loading', authorName: '', content: '' })]));
      return { ok: true, group: { ...latest, threadShareUpdates } };
    });
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    expect(await screen.findByText('核对后的原文')).toBeTruthy();
    expect(refreshes.find(ids => ids.length)).toContain('share-0');
    expect(refreshes.find(ids => ids.length)).toHaveLength(201);
  });
});

describe('pending main-chat copies across accounts', () => {
  const t = (name: string) => `bots.groupChat.server.thread.${name}`;
  afterEach(() => { mocks.ownerGeneration = { dataOwnerId: 'account-a', generation: 1 }; });

  it('does not offer one account\'s failed copy to the next account in the same group', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: 'u1', content: 'A' })] }) });
    mocks.shareToMain.mockResolvedValue({ ok: false, errorCode: 'SERVICE_ERROR' });
    const user = userEvent.setup();
    const view = renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    let panel = await screen.findByRole('complementary');
    await user.click(within(panel).getByRole('checkbox', { name: t('alsoSend') }));
    await user.type(within(panel).getByRole('textbox'), 'from account A{Enter}');
    await within(panel).findByRole('button', { name: t('retryPost') });
    view.unmount();
    mocks.ownerGeneration = { dataOwnerId: 'account-b', generation: 2 };
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    panel = await screen.findByRole('complementary');
    await within(panel).findByText('Reply to u1');
    expect(within(panel).queryByRole('button', { name: t('retryPost') })).toBeNull();
  });

  it('keeps failed copies across same-owner repair and ignores an old-generation retry result', async () => {
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: 'u1', content: 'A' })] }) });
    let finishOldRetry!: (result: { ok: true; messageId: string; alreadyShared: boolean }) => void;
    mocks.shareToMain.mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR' })
      .mockImplementationOnce(() => new Promise(resolve => { finishOldRetry = resolve; }));
    const user = userEvent.setup();
    renderView();
    await user.click(await screen.findByRole('button', { name: 'bots.groupChat.server.startTopic' }));
    const panel = await screen.findByRole('complementary');
    await user.click(within(panel).getByRole('checkbox', { name: t('alsoSend') }));
    await user.type(within(panel).getByRole('textbox'), 'copy me{Enter}');
    await user.click(await within(panel).findByRole('button', { name: t('retryPost') }));
    expect(mocks.shareToMain).toHaveBeenCalledTimes(2);

    mocks.ownerGeneration = { dataOwnerId: 'account-a', generation: 2 };
    await user.type(within(panel).getByRole('textbox'), 'next draft');
    expect(within(panel).getByRole('button', { name: t('retryPost') })).toBeTruthy();
    await act(async () => { finishOldRetry({ ok: true, messageId: 'old-share', alreadyShared: false }); });
    expect(within(panel).getByRole('button', { name: t('retryPost') })).toBeTruthy();

    await user.click(within(panel).getByRole('button', { name: t('retryPost') }));
    await waitFor(() => expect(within(panel).queryByRole('button', { name: t('retryPost') })).toBeNull());
    expect(mocks.shareToMain.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ groupId: 'g1', messageId: 'new-reply' }]));
    expect(mocks.reply).toHaveBeenCalledTimes(1);
  });
});

it('renders component body as readable text without changing the message', async () => {
  const content = 'Before\n\n```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'body', kind: 'text', props: { text: 'Readable answer' } }) + '\n```\n\nAfter';
  const reply = msg({ id: 'rich-body', sequence: 1, authorKind: 'bot', authorBotId: 'a', content });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [reply] }) });
  renderView();
  await screen.findByText(/Readable answer/);
  const body = screen.getByTestId('bot-group-timeline');
  expect(body.textContent).toContain('Before');
  expect(body.textContent).toContain('After');
  expect(body.textContent).not.toContain('"op":"create"');
  expect(reply.content).toBe(content);
});

it('keeps only the current public progress note between tool calls', () => {
  const note = { clientId: 'public-progress', role: 'assistant', content: 'Checking the result', assistantPhase: 'commentary', createdAt: '2026-10-26T01:00:01Z' };
  const state = { streamingText: '', messages: [note], agentStatus: { startedAt: Date.parse('2026-10-26T01:00:00Z') } } as Parameters<typeof botGroupWorkPreview>[0];
  expect(botGroupWorkPreview(state, 2)).toBe('Checking the result');
  for (const patch of [{ botPrivateReply: true }, { failedSamplingAttempt: true }, { assistantPhase: 'analysis' }, { createdAt: '2026-10-25T01:00:00Z' }]) {
    expect(botGroupWorkPreview({ ...state, messages: [{ ...note, ...patch }] } as Parameters<typeof botGroupWorkPreview>[0], 2)).toBe('');
  }
  expect(botGroupWorkPreview({ ...state, streamingText: 'NO_REPLY' }, 2)).toBe('');
});

it('keeps waiting work inspectable without inventing an elapsed time', async () => {
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ speakingBotIds: ['mimi'], round: {
    status: 'running', canContinue: false, speakers: [
      { botId: 'mimi', activity: 'reply', executionId: 'waiting', isSelfRequested: true, sessionId: 'lane-mimi', executionStatus: 'needs_input' },
    ],
  } }) });
  renderView();
  const strip = await screen.findByTestId('bot-group-progress');
  expect(strip.textContent).toContain('bots.groupChat.waitingConfirm');
  expect(strip.textContent).not.toContain('bots.groupChat.progress.elapsed');
  expect(screen.queryByTestId('bot-group-speaking')).toBeNull();
  fireEvent.click(within(strip).getByRole('button', { name: 'bots.groupChat.progress.viewProcess' }));
  expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/lane-mimi');
});

it('opens the exact remote execution and leaves other members’ private tasks unavailable', async () => {
  resetCompanionCloudStoreForTests({ enabled: true, selfDeviceId: 'here', humanActorId: 'me', demotedBotIds: [], actors: [{
    id: 'actor-mimi', externalId: 'mimi', name: '咪咪', avatar: null, homeDeviceId: 'studio',
    homeDevice: { deviceId: 'studio', name: 'Studio', online: true, isSelf: false, remoteControlEnabled: true },
  }] });
  mocks.remoteInvoke.mockResolvedValue({ ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g1' }, blocks: [{ primitive: 'bot-group-chat', data: {
    id: 'g1', round: { speakers: [{ executionId: 'other-thread', sessionId: 'wrong-lane' }, { executionId: 'this-turn', isSelfRequested: true, sessionId: 'correct-lane' }] },
  } }] });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ speakingBotIds: ['mimi', 'xiaoman'], round: {
    status: 'running', canContinue: false, speakers: [
      { botId: 'mimi', activity: 'reply', executionId: 'this-turn', isSelfRequested: true, sessionId: null, startedAt: Date.now() - 10_000 },
      { botId: 'xiaoman', activity: 'reply', executionId: 'theirs', sessionId: null, startedAt: Date.now() - 10_000 },
    ],
  } }) });
  renderView();
  const process = await screen.findByRole('button', { name: 'bots.groupChat.progress.viewProcess' });
  expect(screen.getAllByTestId('bot-group-progress')).toHaveLength(2);
  fireEvent.click(process);
  expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/correct-lane?device=studio');
  expect(mocks.remoteInvoke.mock.calls.every(([device]) => device === 'studio')).toBe(true);
});

it.each([[false, false], [false, true], [true, false], [true, true]])('keeps the group stop control enabled for another running execution (admin: %s, newest first: %s)', async (admin, newestFirst) => {
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
    canStopAll: admin,
    speakingBotIds: ['mimi', 'xiaoman'],
    round: { status: 'running', canContinue: false, othersActive: admin, speakers: [
      { botId: 'mimi', activity: 'reply', executionId: 'first-running', isSelfRequested: true, sessionId: 'lane-mimi', timelineAt: Date.now() - (newestFirst ? 1000 : 10000), startedAt: Date.now() - 10_000, executionStatus: 'running' },
      { botId: 'xiaoman', activity: 'reply', executionId: 'last-stopping', isSelfRequested: true, sessionId: 'lane-xiaoman', timelineAt: Date.now() - (newestFirst ? 10000 : 1000), startedAt: Date.now() - 10_000, executionStatus: 'stopping', stopping: true },
    ] },
  }) });
  renderView();
  const buttons = await screen.findAllByRole('button', { name: 'bots.groupChat.progress.stop' });
  expect(buttons).toHaveLength(1);
  expect(buttons[0]!.closest('[data-testid="bot-group-progress"]')?.textContent).toContain(newestFirst ? '咪咪' : '小满');
  expect((buttons[0] as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(buttons[0]!);
  await waitFor(() => expect(mocks.stopBotGroupRound).toHaveBeenCalledWith('g1'));
  expect(screen.queryByRole('menuitem', { name: /^bots\.groupChat\.progress\.stopAll/ })).toBeNull();
});

it.each(['reply', 'step'] as const)('shows a queued %s without generation or work elapsed', async activity => {
  const queuedPlan = plan({ status: 'running', currentStep: 0,
    steps: [{ ...plan().steps[0]!, status: 'running' }, plan().steps[1]!] });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
    ...(activity === 'step' ? withPlan(queuedPlan, []) : {}),
    speakingBotIds: ['mimi'],
    round: { status: 'running', canContinue: false, speakers: [{ botId: 'mimi', activity,
      executionId: 'queued-execution', isSelfRequested: true, executionStatus: 'queued', sessionId: null, startedAt: Date.now() - 120_000 }] },
  }) });
  renderView();
  const strip = await screen.findByTestId('bot-group-progress');
  expect(screen.getByTestId('content-header').textContent).toContain('bots.groupChat.header.queued:咪咪');
  expect(strip.textContent).toContain('bots.groupChat.progress.queued');
  expect(strip.textContent).not.toContain('chat.teammateProcess.elapsed');
  expect(strip.textContent).not.toContain('phase:processing');
  expect(screen.getByRole('button', { name: 'bots.groupChat.progress.stop' })).not.toHaveProperty('disabled', true);
});

it('shows newly queued work immediately in the timeline', async () => {
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ speakingBotIds: ['mimi'],
    round: { status: 'running', canContinue: false, speakers: [{ botId: 'mimi', activity: 'reply',
      executionId: 'just-queued', isSelfRequested: true, executionStatus: 'queued', sessionId: null, startedAt: Date.now() }] },
  }) });
  renderView();
  const row = await screen.findByTestId('bot-group-progress');
  expect(row.textContent).toContain('bots.groupChat.progress.queued');
  expect(row.textContent).not.toContain('phase:processing');
});

it.each([null, 'live'] as const)('only shows server work elapsed with a live start (%s)', async source => {
  if (source) mocks.activity = { compactDetail: '', startedAtMs: Date.now() - 10_000, phase: 'running' };
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ speakingBotIds: ['mimi'],
    round: { status: 'running', canContinue: false, speakers: [{ botId: 'mimi', activity: 'reply',
      executionId: 'claimed', executionStatus: 'running', sessionId: 'lane-mimi', startedAt: Date.now() - 120_000 }] },
  }) });
  renderView();
  const strip = await screen.findByTestId('bot-group-progress');
  expect(strip.textContent?.includes('chat.teammateProcess.elapsed')).toBe(!!source);
  expect(screen.getByTestId('content-header').textContent).toContain('bots.groupChat.header.speaking:咪咪');
});

it.each(['none', 'work', 'talk'] as const)('prioritizes a running speaker over a queued speaker in the header (plan: %s)', async kind => {
  const queuedPlan = plan({ kind: kind === 'talk' ? 'talk' : 'work', status: 'running', currentStep: 0,
    steps: [{ ...plan().steps[0]!, status: 'running' }, plan().steps[1]!] });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ speakingBotIds: ['mimi', 'xiaoman'],
    ...(kind !== 'none' ? withPlan(queuedPlan, []) : {}),
    round: { status: 'running', canContinue: false, speakers: [
      { botId: 'mimi', activity: kind === 'none' ? 'reply' : 'step', executionStatus: 'queued', sessionId: null },
      { botId: 'xiaoman', activity: 'reply', executionStatus: 'running', sessionId: null },
    ] },
  }) });
  renderView();
  await waitFor(() => expect(screen.getByTestId('content-header').textContent).toContain('bots.groupChat.header.speaking:小满'));
});

it('replaces queued status with live work when the execution starts', async () => {
  const execution = { botId: 'mimi', activity: 'reply' as const, executionId: 'reused-lane',
    sessionId: 'lane-mimi', startedAt: Date.now() - 120_000 };
  mocks.activity = { compactDetail: 'Previous turn', startedAtMs: Date.now() - 60_000, phase: 'running' };
  const group = (executionStatus: 'queued' | 'running') => detail({ speakingBotIds: ['mimi'],
    round: { status: 'running', canContinue: false, speakers: [{ ...execution, executionStatus }] },
  });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: group('queued') });
  renderView();
  const strip = await screen.findByTestId('bot-group-progress');
  expect(strip.textContent).toContain('bots.groupChat.progress.queued');
  expect(strip.textContent).not.toContain('chat.teammateProcess.elapsed');
  expect(strip.textContent).not.toContain('Previous turn');

  mocks.activity = { compactDetail: 'Current work', startedAtMs: Date.now() - 10_000, phase: 'running' };
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: group('running') });
  await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'round' })));
  await waitFor(() => expect(screen.getByTestId('bot-group-progress').textContent).toContain('chat.teammateProcess.elapsed'));
  expect(screen.getByTestId('bot-group-progress').textContent).not.toContain('bots.groupChat.progress.queued');
  expect(screen.getByTestId('bot-group-progress').textContent).not.toContain('Previous turn');
  expect(screen.getByTestId('content-header').textContent).toContain('bots.groupChat.header.speaking:咪咪');
});

it('opens only the newest of my running teammates and keeps another member’s run one plain line', async () => {
  mocks.activity = null;
  const now = Date.now();
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
    members: [...detail().members, { botId: 'peer', name: '阿杰', avatar: '', avatarColor: 'green', status: 'active', isOwned: false }],
    speakingBotIds: ['mimi', 'xiaoman', 'peer'],
    round: { status: 'running', canContinue: false, speakers: [
      { botId: 'mimi', activity: 'reply', executionId: 'older', sessionId: 'lane-mimi', isSelfRequested: true, executionStatus: 'running', startedAt: now - 60_000 },
      { botId: 'xiaoman', activity: 'reply', executionId: 'newer', sessionId: 'lane-xiaoman', isSelfRequested: true, executionStatus: 'running', startedAt: now - 10_000 },
      { botId: 'peer', activity: 'reply', executionId: 'peer-run', sessionId: null, isSelfRequested: false, executionStatus: 'running', startedAt: now - 5_000 },
    ] },
  }) });
  renderView();
  await waitFor(() => expect(screen.getAllByTestId('bot-group-progress')).toHaveLength(3));
  const row = (name: string) => screen.getAllByTestId('bot-group-progress').find(item => item.textContent?.includes(name))!;
  const header = (name: string) => row(name).querySelector('[data-teammate-process] > button');
  expect(header('小满')?.getAttribute('aria-expanded')).toBe('true');
  expect(header('咪咪')?.getAttribute('aria-expanded')).toBe('false');
  expect(row('阿杰').querySelector('[data-teammate-process]')?.getAttribute('data-expandable')).toBe('false');
  expect(header('阿杰')).toBeNull();
});

it('reads historical group process from the execution computer after a home change', async () => {
  const process = { groupId: 'g1', executionId: 'moved-home', sessionId: 'old-lane', clientId: 'source', deviceId: 'original-mac' };
  mocks.remoteInvoke.mockResolvedValue([{ clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'note', role: 'assistant', content: 'Original computer progress', agentMeta: { assistantPhase: 'commentary' } },
    { clientId: 'seal', role: 'assistant', content: 'Final answer', agentMeta: { turnCompleted: true } }]);
  const view = render(<Tooltip.Provider><BotGroupProcess process={process}
    member={{ ...detail().members[0]!, isOwned: true, homeDeviceId: 'new-mac' }} /></Tooltip.Provider>);
  await waitFor(() => expect(view.container.querySelector('[data-teammate-process] button')).not.toBeNull());
  fireEvent.click(view.container.querySelector('[data-teammate-process] button')!);
  await screen.findByText('Original computer progress');
  expect(mocks.remoteInvoke).toHaveBeenCalledWith('original-mac', 'local-db:messages:around-client-id', ['old-lane', 'source', { radius: 80 }], { background: true });
  expect(mocks.remoteInvoke.mock.calls.every(([device]) => device === 'original-mac')).toBe(true);
});

it('waits for readable completed process before explaining final-only history', async () => {
  const process = { groupId: 'g1', executionId: 'empty-process', sessionId: 'lane', clientId: 'source', deviceId: 'original-mac' };
  let finish!: (rows: unknown[]) => void;
  const pending = new Promise<unknown[]>(resolve => { finish = resolve; });
  mocks.remoteInvoke.mockReturnValue(pending);
  const rows = [{ clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'final', role: 'assistant', content: 'Only the answer', agentMeta: { turnCompleted: true, botPrivateReply: true, botGroupLane: true } }];
  const view = render(<Tooltip.Provider><BotGroupProcess process={process}
    member={{ ...detail().members[0]!, isOwned: true, homeDeviceId: 'original-mac' }} /></Tooltip.Provider>);
  expect(view.container.querySelector('[data-teammate-process]')).not.toBeNull();
  expect(mocks.remoteInvoke).not.toHaveBeenCalled();
  fireEvent.click(view.container.querySelector('[data-teammate-process] > button')!);
  expect(mocks.remoteInvoke).toHaveBeenCalled();
  expect(screen.queryByText('chat.teammateProcess.empty')).toBeNull();
  await act(async () => finish(rows));
  await screen.findByText('chat.teammateProcess.empty');
  expect(screen.queryByText('chat.teammateProcess.unavailable')).toBeNull();
  expect(view.container.textContent).not.toContain('Only the answer');
});

it('keeps inspected tool details open when group work becomes history', async () => {
  const process = { groupId: 'g1', executionId: 'inspected', sessionId: 'inspected-lane', clientId: 'source', deviceId: 'original-mac' };
  const original = makerChatStore.getSnapshot(process.sessionId);
  const snapshot: typeof original = { ...original, messages: [{ clientId: 'tool', role: 'tool_use',
    content: '', toolName: 'Change file', payloadCompacted: true, acp: { kind: 'edit', path: '/repo/notes.md' }, botPrivateReply: true,
    replyToClientId: 'bot-group:g1:inspected:bot', createdAt: new Date(1000).toISOString() }] };
  const read = vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue(snapshot);
  mocks.remoteInvoke.mockResolvedValue([{ clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'tool', role: 'tool_use', content: { toolName: 'Change file', acpKind: 'edit', acpLocations: [{ path: '/repo/notes.md' }], input: {} } },
    { clientId: 'final', role: 'assistant', content: 'Answer', agentMeta: { turnCompleted: true } }]);
  try {
    const view = render(<Tooltip.Provider><WorkGroupBlock pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} journal isStreaming blockId={`group-process:${process.executionId}`}
      childItems={[{ kind: 'rendered', key: 'notes', renderNode: () =>
        <BotGroupProcessNotes sessionId={process.sessionId} executionId={process.executionId} since={0} /> }]} /></Tooltip.Provider>);
    const segment = () => view.container.querySelector('[data-teammate-segment] > button');
    fireEvent.click(segment()!);
    expect(segment()?.getAttribute('aria-expanded')).toBe('true');
    expect(view.container.querySelector('[data-agent-action-file-chip]')?.textContent).toContain('notes.md');
    view.rerender(<Tooltip.Provider><BotGroupProcess process={process}
      member={{ ...detail().members[0]!, isOwned: true, homeDeviceId: 'original-mac' }} /></Tooltip.Provider>);
    await waitFor(() => expect(segment()?.getAttribute('aria-expanded')).toBe('true'));
    expect(view.container.querySelector('[data-agent-action-file-chip]')?.textContent).toContain('notes.md');
  } finally { read.mockRestore(); }
});

it('keeps completed process and expansion across collapse and remount with group-lane metadata', async () => {
  const process = { groupId: 'g1', executionId: 'reopen', sessionId: 'lane', clientId: 'source', deviceId: 'original-mac' };
  const meta = { botPrivateReply: true, botGroupLane: true };
  mocks.remoteInvoke.mockResolvedValue([{ clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'note', role: 'assistant', content: 'Verified stage note', agentMeta: { ...meta, assistantPhase: 'commentary' } },
    { clientId: 'final', role: 'assistant', content: 'Answer', agentMeta: { ...meta, turnCompleted: true } }]);
  const tree = <Tooltip.Provider><BotGroupProcess process={process}
    member={{ ...detail().members[0]!, isOwned: true, homeDeviceId: 'original-mac' }} /></Tooltip.Provider>;
  const view = render(tree);
  const heading = () => view.container.querySelector('[data-teammate-process] > button')!;
  await waitFor(() => expect(heading()).not.toBeNull());
  expect(heading().getAttribute('aria-expanded')).toBe('false');
  expect(mocks.remoteInvoke).not.toHaveBeenCalled();
  fireEvent.click(heading());
  await screen.findByText('Verified stage note');
  const reads = mocks.remoteInvoke.mock.calls.length;
  fireEvent.click(heading());
  fireEvent.click(heading());
  expect(heading().getAttribute('aria-expanded')).toBe('true');
  expect(mocks.remoteInvoke).toHaveBeenCalledTimes(reads);
  view.rerender(<></>);
  view.rerender(tree);
  await screen.findByText('Verified stage note');
  expect(heading().getAttribute('aria-expanded')).toBe('true');
});

it('keeps explicit tool result status in reopened group process history', async () => {
  const process = { groupId: 'g1', executionId: 'tool-status', sessionId: 'status-lane', clientId: 'source', deviceId: 'original-mac' };
  const literal = 'prose containing <tool_use_error>example</tool_use_error>';
  const call = (id: string) => ({ clientId: id, role: 'tool_use', content: { toolName: 'collab:wait', input: { targets: ['worker-1'] }, toolUseId: id } });
  mocks.remoteInvoke.mockResolvedValue([{ clientId: 'source', role: 'user', content: 'Request' },
    call('wait-1'), { clientId: 'wait-1-result', role: 'tool_result', content: literal, toolUseId: 'wait-1', agentMeta: { toolResultIsError: false } },
    call('wait-2'), { clientId: 'wait-2-result', role: 'tool_result', content: literal, toolUseId: 'wait-2', agentMeta: { toolResultIsError: false } },
    { clientId: 'final', role: 'assistant', content: 'Answer', agentMeta: { turnCompleted: true } }]);
  const view = render(<Tooltip.Provider><BotGroupProcess process={process}
    member={{ ...detail().members[0]!, isOwned: true, homeDeviceId: 'original-mac' }} /></Tooltip.Provider>);
  const heading = () => view.container.querySelector('[data-teammate-process] > button');
  await waitFor(() => expect(heading()).not.toBeNull());
  fireEvent.click(heading()!);
  const segment = await waitFor(() => {
    const button = view.container.querySelector('[data-teammate-segment] > button');
    expect(button).not.toBeNull();
    return button!;
  });
  fireEvent.click(segment);
  await waitFor(() => expect(view.container.querySelector('[data-agent-action-repeat-count="2"]')).not.toBeNull());
  expect(view.container.querySelectorAll('[data-live-work-activity="tool"]')).toHaveLength(1);
});

it('keeps explicit tool result status in live group process notes', async () => {
  const sessionId = 'live-status-lane';
  const literal = 'prose containing <tool_use_error>example</tool_use_error>';
  const original = makerChatStore.getSnapshot(sessionId);
  const tool = (id: string, index: number): ChatMessage => ({ clientId: id, role: 'tool_use', content: '',
    toolName: 'collab:wait', toolInput: { targets: ['worker-1'] }, toolUseId: id, createdAt: new Date(1000 * index).toISOString() } as ChatMessage);
  const snapshot: typeof original = { ...original, messages: [
    tool('wait-1', 1),
    { clientId: 'wait-1-result', role: 'tool_result', content: literal, toolUseId: 'wait-1', toolResultIsError: false, createdAt: new Date(2000).toISOString() },
    tool('wait-2', 3),
    { clientId: 'wait-2-result', role: 'tool_result', content: literal, toolUseId: 'wait-2', toolResultIsError: false, createdAt: new Date(4000).toISOString() },
  ] };
  const read = vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue(snapshot);
  try {
    const view = render(<Tooltip.Provider><BotGroupProcessNotes sessionId={sessionId} executionId="live-status" since={0} /></Tooltip.Provider>);
    const segment = await waitFor(() => {
      const button = view.container.querySelector('[data-teammate-segment] > button');
      expect(button).not.toBeNull();
      return button!;
    });
    fireEvent.click(segment);
    await waitFor(() => expect(view.container.querySelector('[data-agent-action-repeat-count="2"]')).not.toBeNull());
    expect(view.container.querySelectorAll('[data-live-work-activity="tool"]')).toHaveLength(1);
  } finally { read.mockRestore(); }
});

it('keeps unavailable history retryable instead of treating it as an empty process', async () => {
  const process = { groupId: 'g1', executionId: 'retry-process', sessionId: 'lane', clientId: 'source', deviceId: 'original-mac' };
  mocks.remoteInvoke.mockResolvedValueOnce([]);
  const view = render(<Tooltip.Provider><BotGroupProcess process={process}
    member={{ ...detail().members[0]!, isOwned: true, homeDeviceId: 'original-mac' }} /></Tooltip.Provider>);
  const heading = () => view.container.querySelector('[data-teammate-process] > button');
  await waitFor(() => expect(heading()).not.toBeNull());
  fireEvent.click(heading()!);
  const retry = await screen.findByRole('button', { name: 'chat.errorBanner.retry' });
  mocks.remoteInvoke.mockResolvedValue([{ clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'note', role: 'assistant', content: 'Recovered stage note', agentMeta: { assistantPhase: 'commentary' } },
    { clientId: 'final', role: 'assistant', content: 'Answer', agentMeta: { turnCompleted: true } }]);
  fireEvent.click(retry);
  expect(heading()).not.toBeNull();
  await screen.findByText('Recovered stage note');
  expect(heading()?.getAttribute('aria-expanded')).toBe('true');
});

it('refreshes already-open group history when a late persisted work record is pushed', async () => {
  const process = { groupId: 'g1', executionId: 'late-after-read', sessionId: 'late-lane', clientId: 'source', deviceId: 'original-mac' };
  const meta = { botPrivateReply: true, botGroupLane: true };
  const rows: import('../../../../shared/botGroupChat').BotGroupProcessMessage[] = [
    { clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'note', role: 'assistant', content: 'Stage before completion', agentMeta: { ...meta, assistantPhase: 'commentary' } },
    { clientId: 'final', role: 'assistant', content: 'Answer', agentMeta: { ...meta, turnCompleted: true } },
  ];
  mocks.remoteInvoke.mockImplementation(async () => [...rows]);
  const listeners: Array<(push: unknown) => void> = [];
  window.electronAPI.deviceLink.onRemotePush = ((listener: (push: unknown) => void) => {
    listeners.push(listener);
    return () => { const index = listeners.indexOf(listener); if (index >= 0) listeners.splice(index, 1); };
  }) as typeof window.electronAPI.deviceLink.onRemotePush;
  const view = render(<Tooltip.Provider><BotGroupProcess process={process}
    member={{ ...detail().members[0]!, isOwned: true, homeDeviceId: 'original-mac' }} /></Tooltip.Provider>);
  const heading = () => view.container.querySelector('[data-teammate-process] > button')!;
  await waitFor(() => expect(heading()).not.toBeNull());
  fireEvent.click(heading());
  await screen.findByText('Stage before completion');
  expect(view.container.querySelector('[data-teammate-segment]')).toBeNull();
  rows.push({ clientId: 'late-thinking', role: 'thinking', content: 'Reasoning must remain hidden', agentMeta: meta });
  await act(async () => listeners.forEach(listener => listener({ deviceId: 'original-mac',
    channel: 'local-db:messages:created', payload: { sessionId: process.sessionId, clientId: 'late-thinking' } })));
  await waitFor(() => expect(view.container.querySelector('[data-teammate-segment]')).not.toBeNull());
  expect(heading().getAttribute('aria-expanded')).toBe('true');
  expect(view.container.textContent).not.toContain('Reasoning must remain hidden');
});

it('hides the process entry after a running group execution is stopped without a final reply', async () => {
  const sessionId = 'stopped-lane';
  const startedAt = Date.now() - 20_000;
  const original = makerChatStore.getSnapshot(sessionId);
  const snapshot = { ...original, messages: [{ clientId: 'stopped-note', role: 'assistant' as const,
    content: 'Work produced before stop', assistantPhase: 'commentary' as const, botPrivateReply: true,
    replyToClientId: 'bot-group:g1:stopped-work:mimi', createdAt: new Date(startedAt + 1).toISOString() }] };
  const read = vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue(snapshot);
  mocks.activity = { phase: 'running', compactDetail: 'Working', startedAtMs: startedAt };
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ speakingBotIds: ['mimi'], round: {
    status: 'running', canContinue: false, speakers: [{ botId: 'mimi', activity: 'reply', executionId: 'stopped-work',
      sessionId, executionStatus: 'running', startedAt }],
  } }) });
  try {
    const view = renderView();
    await screen.findByText('Work produced before stop');
    mocks.activity = null;
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ speakingBotIds: [], round: {
      status: 'idle', speakers: [], canContinue: false,
    } }) });
    await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'round' })));
    await waitFor(() => expect(screen.queryByTestId('bot-group-progress')).toBeNull());
    expect(view.container.querySelector('[data-teammate-process]')).toBeNull();
    expect(screen.queryByText('Work produced before stop')).toBeNull();
  } finally { read.mockRestore(); }
});


it('does not reread closed group turns on later session activity', async () => {
  const process = { groupId: 'g1', executionId: 'closed-history', sessionId: 'closed-lane', clientId: 'source', deviceId: 'original-mac' };
  mocks.remoteInvoke.mockResolvedValue([
    { clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'note', role: 'assistant', content: 'Closed turn', agentMeta: { assistantPhase: 'commentary' } },
    { clientId: 'final', role: 'assistant', content: 'Answer', agentMeta: { turnCompleted: true } },
    { clientId: 'next', role: 'user', content: 'Next request' },
  ]);
  const listeners = new Set<(push: unknown) => void>();
  window.electronAPI.deviceLink.onRemotePush = ((listener: (push: unknown) => void) => {
    listeners.add(listener); return () => { listeners.delete(listener); };
  }) as typeof window.electronAPI.deviceLink.onRemotePush;
  const view = render(<Tooltip.Provider><BotGroupProcess process={process}
    member={{ ...detail().members[0]!, isOwned: true, homeDeviceId: 'original-mac' }} /></Tooltip.Provider>);
  await waitFor(() => expect(view.container.querySelector('[data-teammate-process]')).not.toBeNull());
  vi.useFakeTimers();
  const reads = mocks.remoteInvoke.mock.calls.length;
  await act(async () => {
    listeners.forEach(listener => listener({ deviceId: 'original-mac', channel: 'local-db:messages:created', payload: { sessionId: process.sessionId } }));
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(mocks.remoteInvoke).toHaveBeenCalledTimes(reads);
  vi.useRealTimers();
});

it.each(['success', 'failure', 'unmount'])('coalesces in-flight group history refreshes (%s)', async outcome => {
  vi.useFakeTimers();
  const process = { groupId: 'g1', executionId: `slow-history-${outcome}`, sessionId: 'slow-lane', clientId: 'source', deviceId: 'original-mac' };
  const source = { clientId: 'source', role: 'user', content: 'Request' };
  const latest = [source, { clientId: 'note', role: 'assistant', content: 'Newest persisted progress', agentMeta: { assistantPhase: 'commentary' } }];
  const pending: Array<{ resolve(rows: unknown[]): void; reject(error: Error): void }> = [];
  let slow = true;
  let reads = 0;
  mocks.remoteInvoke.mockImplementation((_device, _channel, args) => {
    if (args[1] !== process.clientId) return Promise.resolve(latest);
    reads++;
    return slow ? new Promise((resolve, reject) => pending.push({ resolve, reject })) : Promise.resolve(latest);
  });
  const listeners = new Set<(push: unknown) => void>();
  window.electronAPI.deviceLink.onRemotePush = ((listener: (push: unknown) => void) => {
    listeners.add(listener); return () => { listeners.delete(listener); };
  }) as typeof window.electronAPI.deviceLink.onRemotePush;
  const view = render(<Tooltip.Provider><BotGroupProcess process={process}
    member={{ ...detail().members[0]!, isOwned: true, homeDeviceId: 'original-mac' }} /></Tooltip.Provider>);
  try {
    fireEvent.click(view.container.querySelector('[data-teammate-process] > button')!);
    await act(async () => {
      for (let i = 0; i < 10; i++) {
        listeners.forEach(listener => listener({ deviceId: 'original-mac', channel: 'local-db:messages:created', payload: { sessionId: process.sessionId } }));
        await vi.advanceTimersByTimeAsync(60);
      }
    });
    expect(reads).toBe(1);
    if (outcome === 'unmount') view.unmount();
    slow = false;
    await act(async () => {
      if (outcome === 'failure') pending[0]!.reject(new Error('slow read failed'));
      else pending[0]!.resolve([source]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reads).toBe(outcome === 'unmount' ? 1 : 2);
    if (outcome !== 'unmount') {
      expect(view.container.textContent).toContain('Newest persisted progress');
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(reads).toBe(outcome === 'unmount' ? 1 : 2);
  } finally {
    view.unmount();
    await act(async () => { pending.forEach(request => request.resolve([source])); });
    vi.useRealTimers();
  }
});

it.each(['onStatusChanged', 'onPresenceChanged', 'onPeerLinkReset', 'onResponsivenessChanged'])('reconciles cached group history after %s recovery', async event => {
  vi.useFakeTimers();
  const process = { groupId: 'g1', executionId: `lost-history-${event}`, sessionId: 'lost-lane', clientId: 'source', deviceId: 'original-mac' };
  const rows: import('../../../../shared/botGroupChat').BotGroupProcessMessage[] = [
    { clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'note', role: 'assistant', content: 'Before disconnect', agentMeta: { assistantPhase: 'commentary' } },
    { clientId: 'final', role: 'assistant', content: 'Answer', agentMeta: { turnCompleted: true } },
  ];
  mocks.remoteInvoke.mockImplementation(async () => [...rows]);
  const listeners = new Map<string, Set<(payload: any) => void>>();
  for (const name of ['onStatusChanged', 'onPresenceChanged', 'onPeerLinkReset', 'onResponsivenessChanged']) {
    const callbacks = new Set<(payload: any) => void>(); listeners.set(name, callbacks);
    Object.assign(window.electronAPI.deviceLink, { [name]: (cb: (payload: any) => void) => { callbacks.add(cb); return () => { callbacks.delete(cb); }; } });
  }
  const emit = (deviceId: string) => listeners.get(event)!.forEach(cb => cb({ deviceId, dataPathChangedDeviceId: deviceId,
    status: 'online', online: true, remoteControlEnabled: true, unresponsive: false, recovered: true }));
  const view = render(<Tooltip.Provider><BotGroupProcess process={process}
    member={{ ...detail().members[0]!, isOwned: true, homeDeviceId: 'new-mac' }} /></Tooltip.Provider>);
  try {
    const heading = () => view.container.querySelector('[data-teammate-process] > button')!;
    expect(heading().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(heading());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const reads = mocks.remoteInvoke.mock.calls.length;
    await act(async () => { emit('neighbor-mac'); await vi.advanceTimersByTimeAsync(50); });
    expect(mocks.remoteInvoke).toHaveBeenCalledTimes(reads);
    if (event === 'onPresenceChanged') {
      await act(async () => { listeners.get(event)!.forEach(cb => cb({ deviceId: 'original-mac', online: false, remoteControlEnabled: true })); });
    }
    rows.push({ clientId: 'lost-thinking', role: 'thinking', content: 'Hidden reasoning from disconnected period' });
    await act(async () => { emit('original-mac'); await vi.advanceTimersByTimeAsync(50); });
    expect(mocks.remoteInvoke).toHaveBeenCalledTimes(reads + 2);
    expect(mocks.remoteInvoke.mock.calls.every(([device]) => device === 'original-mac')).toBe(true);
    expect(view.container.querySelector('[data-teammate-segment]')).not.toBeNull();
    expect(view.container.textContent).not.toContain('Hidden reasoning from disconnected period');
    view.unmount();
    expect([...listeners.values()].every(callbacks => callbacks.size === 0)).toBe(true);
  } finally { view.unmount(); vi.useRealTimers(); }
});

it('reacquires a failed group history subscription before recovering its snapshot', async () => {
  vi.useFakeTimers();
  const process = { groupId: 'g1', executionId: 'failed-subscription', sessionId: 'offline-lane', clientId: 'source', deviceId: 'original-mac' };
  const rows: import('../../../../shared/botGroupChat').BotGroupProcessMessage[] = [
    { clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'note', role: 'assistant', content: 'Recovered snapshot', agentMeta: { assistantPhase: 'commentary' } },
    { clientId: 'final', role: 'assistant', content: 'Answer', agentMeta: { turnCompleted: true } },
  ];
  let ack!: (value: { ok: true }) => void;
  const subscribe = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockImplementationOnce(() => new Promise(resolve => { ack = resolve; }));
  const recoveries = new Set<(payload: any) => void>();
  const pushes = new Set<(payload: any) => void>();
  Object.assign(window.electronAPI.deviceLink, { subscribe,
    onPeerLinkReset: (cb: (payload: any) => void) => { recoveries.add(cb); return () => { recoveries.delete(cb); }; },
    onRemotePush: (cb: (payload: any) => void) => { pushes.add(cb); return () => { pushes.delete(cb); }; },
  });
  mocks.remoteInvoke.mockRejectedValueOnce(new Error('offline')).mockImplementation(async () => [...rows]);
  const view = render(<Tooltip.Provider><BotGroupProcess process={process} member={{ ...detail().members[0]!, isOwned: true }} /></Tooltip.Provider>);
  try {
    fireEvent.click(view.container.querySelector('[data-teammate-process] > button')!);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const reads = mocks.remoteInvoke.mock.calls.length;
    await act(async () => { for (let i = 0; i < 3; i++) recoveries.forEach(cb => cb({ deviceId: 'original-mac' })); await vi.advanceTimersByTimeAsync(50); });
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(mocks.remoteInvoke).toHaveBeenCalledTimes(reads);
    await act(async () => { ack({ ok: true }); await vi.advanceTimersByTimeAsync(50); });
    expect(view.container.textContent).toContain('Recovered snapshot');
    expect(view.container.textContent).not.toContain('chat.errorBanner.retry');
    rows.push({ clientId: 'late-thinking', role: 'thinking', content: 'Hidden reasoning' });
    await act(async () => { pushes.forEach(cb => cb({ deviceId: 'original-mac', channel: 'local-db:messages:created', payload: { sessionId: process.sessionId } })); await vi.advanceTimersByTimeAsync(50); });
    expect(view.container.querySelector('[data-teammate-segment]')).not.toBeNull();
    expect(subscribe).toHaveBeenCalledTimes(2);
  } finally { view.unmount(); ack?.({ ok: true }); vi.useRealTimers(); }
});

it('keeps foreground capacity available while collapsed group histories prefetch', async () => {
  const scheduler = new InvokeScheduler();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started = 0;
  let foregroundStarted = false;
  mocks.remoteInvoke.mockImplementation((device, channel, _args, options) => scheduler.run(device,
    resolveInvokePriority(channel, options?.background), 10_000, async () => { started++; await gate; return []; }));
  const view = render(<Tooltip.Provider>{Array.from({ length: 12 }, (_, i) => <BotGroupProcess key={i}
    process={{ groupId: 'g1', executionId: `hidden-${i}`, sessionId: 'hidden-lane', clientId: `source-${i}`, deviceId: 'original-mac' }}
    member={{ ...detail().members[0]!, isOwned: true }} />)}</Tooltip.Provider>);
  let foreground: Promise<unknown> | undefined;
  try {
    foreground = scheduler.run('original-mac', resolveInvokePriority('local-db:messages:around-client-id'), 10_000,
      async () => { foregroundStarted = true; return []; });
    expect(foregroundStarted).toBe(true);
    expect(started).toBeLessThanOrEqual(4);
  } finally {
    view.unmount();
    await act(async () => { release(); await foreground; });
  }
});

it.each(['before-read', 'after-read'])('keeps a failed initial history subscription retryable (%s)', async order => {
  vi.useFakeTimers();
  const process = { groupId: 'g1', executionId: `initial-sub-${order}`, sessionId: `initial-sub-${order}`, clientId: 'source', deviceId: 'original-mac' };
  const rows = [{ clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'note', role: 'assistant', content: 'Snapshot remains readable', agentMeta: { assistantPhase: 'commentary' } }];
  let rejectAck!: (error: Error) => void;
  let releaseRead!: () => void;
  const gate = new Promise<void>(resolve => { releaseRead = resolve; });
  const subscribe = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectAck = reject; })).mockResolvedValue({ ok: true });
  Object.assign(window.electronAPI.deviceLink, { subscribe });
  mocks.remoteInvoke.mockImplementation(async () => { await gate; return rows; });
  const view = render(<Tooltip.Provider><BotGroupProcess process={process} member={{ ...detail().members[0]!, isOwned: true }} /></Tooltip.Provider>);
  try {
    fireEvent.click(view.container.querySelector('[data-teammate-process] > button')!);
    if (order === 'before-read') await act(async () => { rejectAck(new Error('BACKPRESSURE')); await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { releaseRead(); await vi.advanceTimersByTimeAsync(0); });
    if (order === 'after-read') await act(async () => { rejectAck(new Error('TIMEOUT')); await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(16); });
    expect(view.container.textContent).toContain('Snapshot remains readable');
    expect(view.container.textContent).toContain('chat.errorBanner.retry');
    const retry = view.queryByRole('button', { name: 'chat.errorBanner.retry' });
    expect(retry).not.toBeNull();
    fireEvent.click(retry!);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(view.queryByRole('button', { name: 'chat.errorBanner.retry' })).toBeNull();
    expect(view.container.textContent).toContain('Snapshot remains readable');
  } finally { view.unmount(); releaseRead(); vi.useRealTimers(); }
});

it('sends a rich control to the group outbox without consuming the composer draft', async () => {
  const content = '```cindy-ui\n' + [
    { seq: 1, version: 1, op: 'create', id: 'place', kind: 'input', props: { label: 'Rich destination', default: 'Hangzhou' } },
    { seq: 2, op: 'create', id: 'send', kind: 'button', props: { label: 'Rich submit', send: { op: 'concat', args: ['Plan ', { ref: 'place' }] } } },
  ].map(op => JSON.stringify(op)).join('\n') + '\n```';
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [msg({ id: 'rich-send-group', authorKind: 'bot', authorBotId: 'mimi', content })] }) });
  renderView();
  const input = await screen.findByLabelText('Rich destination');
  const composer = document.querySelector('main textarea')!;
  fireEvent.change(composer, { target: { value: 'Keep my draft' } });
  fireEvent.change(input, { target: { value: 'Shanghai' } });
  expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Rich submit' }));
  await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'g1', text: 'Plan Shanghai', mentions: { all: false, botIds: ['mimi'] } })));
  expect(mocks.sendBotGroupMessage.mock.calls[0]![0].quote).toBeUndefined();
  expect((composer as HTMLTextAreaElement).value).toBe('Keep my draft');
});

it('sends a rich control without a mention when its author has left the group', async () => {
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'send', kind: 'button', props: { label: 'Departed rich submit', send: 'Pick A' } }) + '\n```';
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ messages: [msg({ id: 'rich-departed', authorKind: 'bot', authorBotId: 'gone-bot', content })] }) });
  renderView();
  fireEvent.click(await screen.findByRole('button', { name: 'Departed rich submit' }));
  await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'g1', text: 'Pick A', mentions: { all: false, botIds: [] } })));
});

it('sends a rich control without a mention when its author is a disabled group assistant', async () => {
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'send', kind: 'button', props: { label: 'Disabled assistant rich submit', send: 'Pick B' } }) + '\n```';
  const assistant = { botId: 'cindy', actorId: 'cindy', actorKind: 'bot' as const, assistant: true, name: 'Cindy', avatar: '', avatarColor: 'violet', status: 'active' as const };
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ supportsGroupAssistant: true, assistantEnabled: false, members: [...detail().members, assistant],
    messages: [msg({ id: 'rich-disabled-assistant', authorKind: 'bot', authorBotId: 'cindy', content })] }) });
  renderView();
  fireEvent.click(await screen.findByRole('button', { name: 'Disabled assistant rich submit' }));
  await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'g1', text: 'Pick B', mentions: { all: false, botIds: [] } })));
});

it('disables card replies in a locked thread and restores them after unlock', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Confirm schedule', send: 'Confirm my schedule' } }) + '\n```';
  const thread = (locked: boolean) => ({
    ok: true, root: msg({ id: 'u1', content: 'Thread root', locked }), hasMore: false,
    replies: [msg({ id: 'lockable-thread-card', authorKind: 'bot', authorBotId: 'mimi', content })],
  });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
  mocks.thread.mockResolvedValue(thread(true));
  mocks.reply.mockResolvedValue({ ok: true, messageId: 'lockable-thread-sent' });
  renderView();
  fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
  const panel = within(screen.getByRole('complementary'));
  await panel.findByTestId('bot-group-thread-locked-notice');
  const submit = () => panel.getByRole('button', { name: 'Confirm schedule' }) as HTMLButtonElement;
  const lockedButton = await panel.findByRole('button', { name: 'Confirm schedule' }) as HTMLButtonElement;
  await act(async () => { fireEvent.click(lockedButton); });
  expect(mocks.reply).not.toHaveBeenCalled();
  expect(lockedButton.disabled).toBe(true);

  mocks.thread.mockResolvedValue(thread(false));
  await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
  await waitFor(() => expect(submit().disabled).toBe(false));
  fireEvent.click(submit());
  await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(1));
  expect(mocks.reply).toHaveBeenCalledWith(expect.objectContaining({ rootId: 'u1', text: 'Confirm my schedule' }));
  expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
});

it('sends a rich control only to its thread and keeps the thread draft and main-share choice', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Rich thread submit', send: 'Reply from the card' } }) + '\n```';
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
  mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1', content: 'Thread root' }), hasMore: false,
    replies: [msg({ id: 'rich-thread-reply', authorKind: 'bot', authorBotId: 'mimi', content })] });
  mocks.reply.mockResolvedValue({ ok: true, messageId: 'rich-thread-sent' });
  renderView();
  fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
  const panel = screen.getByRole('complementary');
  const button = await within(panel).findByRole('button', { name: 'Rich thread submit' });
  const composer = panel.querySelector('textarea')!;
  fireEvent.change(composer, { target: { value: 'Thread draft' } });
  const alsoSend = within(panel).getByRole('checkbox');
  fireEvent.click(alsoSend);
  fireEvent.click(button);
  await waitFor(() => expect(mocks.reply).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'g1', rootId: 'u1', text: 'Reply from the card', mentions: { all: false, botIds: ['mimi'] }, skipRootAuthorInference: true })));
  expect(mocks.shareToMain).not.toHaveBeenCalled();
  expect(composer.value).toBe('Thread draft');
  expect((alsoSend as HTMLInputElement).checked).toBe(true);
});

it('sends a rich thread control without a mention when its author has left the group', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Departed thread submit', send: 'Pick A' } }) + '\n```';
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
  mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1', content: 'Thread root' }), hasMore: false,
    replies: [msg({ id: 'rich-thread-departed', authorKind: 'bot', authorBotId: 'gone-bot', content })] });
  mocks.reply.mockResolvedValue({ ok: true, messageId: 'rich-thread-sent' });
  renderView();
  fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
  const panel = screen.getByRole('complementary');
  fireEvent.click(await within(panel).findByRole('button', { name: 'Departed thread submit' }));
  await waitFor(() => expect(mocks.reply).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'g1', rootId: 'u1', text: 'Pick A',
    mentions: { all: false, botIds: [] }, skipRootAuthorInference: true })));
});

it('sends a rich thread control without a mention when its author is a disabled group assistant', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Disabled assistant thread submit', send: 'Pick C' } }) + '\n```';
  const assistant = { botId: 'cindy', actorId: 'cindy', actorKind: 'bot' as const, assistant: true, name: 'Cindy', avatar: '', avatarColor: 'violet', status: 'active' as const };
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, supportsGroupAssistant: true, assistantEnabled: false, members: [...detail().members, assistant] }) });
  mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1', content: 'Thread root' }), hasMore: false,
    replies: [msg({ id: 'rich-thread-disabled-assistant', authorKind: 'bot', authorBotId: 'cindy', content })] });
  mocks.reply.mockResolvedValue({ ok: true, messageId: 'rich-thread-sent' });
  renderView();
  fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
  const panel = screen.getByRole('complementary');
  fireEvent.click(await within(panel).findByRole('button', { name: 'Disabled assistant thread submit' }));
  await waitFor(() => expect(mocks.reply).toHaveBeenCalledWith(expect.objectContaining({ groupId: 'g1', rootId: 'u1', text: 'Pick C',
    mentions: { all: false, botIds: [] }, skipRootAuthorInference: true })));
});

it.each(['archived', 'dissolved'])('disables rich answer submissions in %s group history', async state => {
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Read-only rich submit', send: 'Must not send' } }) + '\n```';
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ archived: state === 'archived',
    ...(state === 'dissolved' ? { dissolvedAt: '2026-10-15T00:00:00Z' } : {}),
    messages: [msg({ id: `rich-readonly-${state}`, authorKind: 'bot', content })] }) });
  renderView();
  const button = await screen.findByRole('button', { name: 'Read-only rich submit' });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(button);
  expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
});

it('renders a verified shared bot answer with its send action disabled', async () => {
  const content = '```cindy-ui\n' + JSON.stringify({ seq: 1, version: 1, op: 'create', id: 'submit', kind: 'button', props: { label: 'Shared rich submit', send: 'Must not send from a quote' } }) + '\n```';
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, messages: [msg({ id: 'shared-rich', threadShare: {
    messageId: 'rich-source', threadRootId: 'u1', status: 'available', authorKind: 'bot', authorBotId: 'a', authorName: 'Aster',
    sharedByAuthor: false, content, attachments: [], createdAt: 1700000000000, edited: false,
  } })] }) });
  renderView();
  const button = await screen.findByRole('button', { name: 'Shared rich submit' });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
});

it('reuses a rich thread reply attempt after a lost receipt and panel remount', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const content = '```cindy-ui\n' + [
    { seq: 1, version: 1, op: 'create', id: 'text', kind: 'input', props: { label: 'Retry reply text', default: 'First reply' } },
    { seq: 2, op: 'create', id: 'send', kind: 'button', props: { label: 'Retry rich reply', send: { ref: 'text' } } },
  ].map(op => JSON.stringify(op)).join('\n') + '\n```';
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
  mocks.thread.mockResolvedValue({ ok: true, root: msg({ id: 'u1', content: 'Retry root' }), hasMore: false,
    replies: [msg({ id: 'rich-retry-origin', authorKind: 'bot', authorBotId: 'a', content })] });
  const saved = new Map<string, string>();
  let loseReceipt = true;
  mocks.reply.mockImplementation(async ({ clientId }: { clientId: string }) => {
    if (!saved.has(clientId)) saved.set(clientId, `server-reply-${saved.size + 1}`);
    if (loseReceipt) { loseReceipt = false; throw new Error('TIMEOUT'); }
    return { ok: true, messageId: saved.get(clientId)! };
  });
  renderView();
  const open = async () => {
    fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
    const panel = screen.getByRole('complementary');
    return { panel, button: await within(panel).findByRole('button', { name: 'Retry rich reply' }) };
  };
  let view = await open();
  fireEvent.click(view.button);
  await within(view.panel).findByText('richAnswer.sendFailed');
  const firstId = mocks.reply.mock.calls[0]![0].clientId;
  fireEvent.click(within(view.panel).getByRole('button', { name: 'bots.close' }));
  await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull());
  view = await open();
  fireEvent.click(view.button);
  await within(view.panel).findByRole('button', { name: 'richAnswer.sent' });
  expect(mocks.reply.mock.calls[1]![0].clientId).toBe(firstId);
  expect(saved.size).toBe(1);
  fireEvent.change(within(view.panel).getByLabelText('Retry reply text'), { target: { value: 'New reply' } });
  fireEvent.click(within(view.panel).getByRole('button', { name: 'Retry rich reply' }));
  await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(3));
  expect(mocks.reply.mock.calls[2]![0].clientId).not.toBe(firstId);
  expect(saved.size).toBe(2);
});

it('explains a final-only group process and retries an unavailable record', async () => {
  const process = { groupId: 'g1', executionId: 'empty-record', sessionId: 'lane', clientId: 'source', deviceId: 'original-mac', durationMs: 250137 };
  const rows = [{ clientId: 'source', role: 'user', content: 'Weather request' },
    { clientId: 'seal', role: 'assistant', content: 'Which city?', agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }];
  mocks.remoteInvoke.mockRejectedValueOnce(new Error('Record unavailable')).mockResolvedValue(rows);
  const view = render(<Tooltip.Provider><BotGroupProcess process={process}
    member={{ ...detail().members[0]!, isOwned: true }} /></Tooltip.Provider>);
  await waitFor(() => expect(view.container.querySelector('[data-teammate-process] button')).not.toBeNull());
  fireEvent.click(view.container.querySelector('[data-teammate-process] button')!);
  await screen.findByText('chat.teammateProcess.unavailable');
  expect(screen.queryByText('chat.teammateProcess.empty')).toBeNull();
  fireEvent.click(screen.getByText('chat.errorBanner.retry'));
  await screen.findByText('chat.teammateProcess.empty');
  expect(screen.queryByText('chat.teammateProcess.unavailable')).toBeNull();
  expect(screen.queryByText('chat.errorBanner.retry')).toBeNull();
  expect(screen.queryByText('Which city?')).toBeNull();
});

it('does not reread group history for busy-only online presence', async () => {
  vi.useFakeTimers();
  const callbacks = new Set<(p: any) => void>();
  Object.assign(window.electronAPI.deviceLink, { onPresenceChanged: (cb: (p: any) => void) => { callbacks.add(cb); return () => { callbacks.delete(cb); }; } });
  mocks.remoteInvoke.mockResolvedValue([
    { clientId: 'source', role: 'user', content: 'Request' },
    { clientId: 'note', role: 'assistant', content: 'Cached progress', agentMeta: { assistantPhase: 'commentary' } },
    { clientId: 'seal', role: 'assistant', content: 'Answer', agentMeta: { turnCompleted: true } },
  ]);
  const view = render(<Tooltip.Provider><BotGroupProcess process={{ groupId: 'g1', executionId: 'presence-edge', sessionId: 'lane', clientId: 'source', deviceId: 'original-mac' }}
    member={{ ...detail().members[0]!, isOwned: true }} /></Tooltip.Provider>);
  const emit = (online: boolean, busy = false) => callbacks.forEach(cb => cb({ deviceId: 'original-mac', online, remoteControlEnabled: true, busy }));
  try {
    fireEvent.click(view.container.querySelector('[data-teammate-process] > button')!);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const reads = mocks.remoteInvoke.mock.calls.length;
    for (const busy of [true, false]) {
      await act(async () => { emit(true, busy); await vi.advanceTimersByTimeAsync(60); });
      expect(mocks.remoteInvoke).toHaveBeenCalledTimes(reads);
    }
    await act(async () => { emit(false); emit(true); await vi.advanceTimersByTimeAsync(60); });
    expect(mocks.remoteInvoke).toHaveBeenCalledTimes(reads + 2);
  } finally { view.unmount(); vi.useRealTimers(); }
});

it('anchors live work to a confirmed optimistic request before later messages', async () => {
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, members: detail().members.map(member => ({ ...member, assistant: true })), messages: [] }) });
  let stored: BotGroupOutboxStoredEntry[] = [];
  window.electronAPI.maker.botGroupOutbox = async () => stored;
  window.electronAPI.maker.botGroupOutboxCommand = async request => {
    if (request.action === 'enqueue') stored = [{ ...request.entry, status: 'sent', messageId: 'own-source', entryRevision: 1, queueOrdinal: 1 }];
    return { ok: true, owner: request.owner, instanceId: 'anchor-test', revision: 1, entries: stored, accepted: true };
  };
  renderView();
  await screen.findByRole('textbox');
  const input = { groupId: 'g1', clientId: 'own-optimistic', text: 'Own optimistic request', mentions: { all: false, botIds: [] } };
  await act(async () => enqueueBotGroupSend({ input, signature: botGroupSendSignature(input, ''), draft: input.text,
    tracked: [], files: [], attachmentScope: botGroupAttachmentScope('g1') }));
  await waitFor(() => expect(getBotGroupOutbox('g1')[0]?.messageId).toBe('own-source'));
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, members: detail().members.map(member => ({ ...member, assistant: true })),
    messages: [msg({ id: 'later-source', sequence: 2, createdAt: 30, content: 'Later foreign request', isSelf: false })],
    round: { status: 'running', canContinue: false, speakers: [
      { botId: 'mimi', sessionId: null, activity: 'reply', executionId: 'other-work', sourceMessageId: 'later-source', threadRootId: null, isSelfRequested: false },
      { botId: 'mimi', sessionId: null, activity: 'reply', executionId: 'own-work', sourceMessageId: 'own-source', threadRootId: null, isSelfRequested: true },
    ] },
  }) });
  await act(async () => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'round' })));
  const work = await screen.findAllByTestId('bot-group-work');
  const later = screen.getByText('Later foreign request');
  expect(work[0]!.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(work[0]!).getByRole('button', { name: 'bots.groupChat.progress.stop' })).toBeTruthy();
  expect(within(work[1]!).queryByRole('button', { name: 'bots.groupChat.progress.stop' })).toBeNull();
});

it('names the requester on each running and queued Cindy execution', async () => {
  const group = detail({ serverBacked: true, members: detail().members.map(member => ({ ...member, assistant: true })), round: { status: 'running', canContinue: false, speakers: [
    { botId: 'mimi', sessionId: null, activity: 'reply', executionId: 'ann-work', requesterName: 'Ann', isSelfRequested: false, executionStatus: 'running' },
    { botId: 'mimi', sessionId: null, activity: 'reply', executionId: 'chris-work', requesterName: 'Chris', isSelfRequested: true, executionStatus: 'queued' },
  ] } });
  group.members = group.members.map(member => member.botId === 'mimi' ? { ...member, name: 'Cindy', assistant: true } : member);
  mocks.getBotGroup.mockResolvedValue({ ok: true, group });
  renderView();
  const work = await screen.findAllByTestId('bot-group-work');
  for (const [row, requester, status] of [[work[0]!, 'Ann', 'bots.groupChat.progress.replyingTo'], [work[1]!, 'Chris', 'bots.groupChat.progress.replyTo']] as const) {
    expect(within(within(row).getByTestId('bot-group-work-header')).getByText('Cindy').textContent).toBe('Cindy');
    expect(within(row).getByTestId('bot-group-work-subtitle').textContent).toContain(`${status}:${requester}`);
    expect(row.textContent).not.toContain('·');
  }
  expect(within(work[1]!).getByTestId('bot-group-work-subtitle').textContent).toContain('bots.groupChat.progress.queued');
});

it('places live work before later messages and leaves another request read-only', async () => {
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, members: detail().members.map(member => ({ ...member, assistant: true })),
    messages: [msg({ id: 'request', sequence: 1, createdAt: 10, content: 'First request' }), msg({ id: 'later', sequence: 2, createdAt: 30, content: 'Later message' })],
    round: { status: 'running', canContinue: false, speakers: [
      { botId: 'mimi', sessionId: 'mine-lane', activity: 'reply', executionId: 'mine-work', timelineAt: 20, isSelfRequested: true },
      { botId: 'xiaoman', sessionId: 'other-lane', activity: 'reply', executionId: 'other-work', timelineAt: 40, isSelfRequested: false },
    ] },
  }) });
  renderView();
  const work = await screen.findAllByTestId('bot-group-work');
  const later = screen.getByText('Later message');
  expect(work[0]!.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(later.compareDocumentPosition(work[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(work[0]!).getByRole('button', { name: 'bots.groupChat.progress.stop' })).toBeTruthy();
  expect(within(work[1]!).queryByRole('button', { name: 'bots.groupChat.progress.stop' })).toBeNull();
  expect(within(work[1]!).queryByRole('button', { name: 'bots.groupChat.progress.viewProcess' })).toBeNull();
});

it.each([
  [true, undefined, true], [false, undefined, false], [true, 'real-execution', false],
] as const)('keeps my unclaimed planning cancellable with a foreign organizer (mine=%s, execution=%s)', async (isSelfRequested, executionId, allowed) => {
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true,
    members: detail().members.map(member => ({ ...member, isOwned: false })),
    planningBotId: 'mimi',
    round: { status: 'running', canStop: true, canContinue: false, speakers: [
      { botId: 'mimi', sessionId: null, activity: 'planning', isSelfRequested, executionId },
    ] },
  }) });
  renderView();
  await screen.findByTestId('bot-group-speaking');
  const stop = screen.queryByRole('button', { name: 'bots.groupChat.composer.stop' });
  if (allowed) {
    expect(stop).not.toBeNull();
    fireEvent.click(stop!);
    await waitFor(() => expect(mocks.stopBotGroupRound).toHaveBeenCalledWith('g1'));
  } else expect(stop).toBeNull();
});

it('keeps legacy server work read-only despite aggregate stop permission', async () => {
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, supportsOwnedStop: undefined, members: detail().members.map(member => ({ ...member, assistant: true })),
    round: { status: 'running', canStop: true, canContinue: false, speakers: [
      { botId: 'mimi', sessionId: null, executionId: 'legacy', activity: 'reply' },
    ] },
  }) });
  renderView();
  expect(await screen.findByTestId('bot-group-work')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'bots.groupChat.progress.stop' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'bots.groupChat.composer.stop' })).toBeNull();
});

it('inserts live work before later messages and keeps its element on an incremental refresh', async () => {
  const startedAt = Date.now() - 20_000;
  const messages = [msg({ id: 'request', sequence: 1, content: 'First request', createdAt: startedAt - 1 }),
    msg({ id: 'later', sequence: 2, content: 'Later message', createdAt: startedAt + 1 })];
  const snapshot = detail({ messages, speakingBotIds: ['mimi'], round: { status: 'running', canContinue: false,
    speakers: [{ botId: 'mimi', sessionId: 'lane-mimi', executionId: 'original', activity: 'reply', startedAt }] } });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: snapshot });
  renderView();
  const work = await screen.findByTestId('bot-group-work');
  const later = screen.getByText('Later message');
  expect(work.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: { ...snapshot, messages: [...messages,
    msg({ id: 'newest', sequence: 3, content: 'Newest message', createdAt: startedAt + 2 })] } });
  act(() => mocks.pushes.forEach(push => push({ groupId: 'g1', change: 'messages' })));
  await screen.findByText('Newest message');
  expect(screen.getByTestId('bot-group-work')).toBe(work);
  expect(work.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each([true, false])('keeps topic-only stop ownership in the group composer (mine: %s)', async isSelfRequested => {
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, members: detail().members.map(member => ({ ...member, assistant: true })),
    round: { status: 'running', canStop: true, canContinue: false, speakers: [
      { botId: 'mimi', sessionId: null, executionId: 'topic-only', activity: 'reply',
        sourceMessageId: 'topic-source', threadRootId: 'topic-root', isSelfRequested },
    ] },
  }) });
  renderView();
  await screen.findByRole('textbox');
  expect(screen.queryByTestId('bot-group-work')).toBeNull();
  const stop = screen.queryByRole('button', { name: 'bots.groupChat.composer.stop' });
  if (isSelfRequested) {
    expect(stop).not.toBeNull();
    fireEvent.click(stop!);
    await waitFor(() => expect(mocks.stopBotGroupRound).toHaveBeenCalled());
  } else expect(stop).toBeNull();
});

it.each([false, undefined])('keeps the topic stop on my execution when the latest request is %s', async isSelfRequested => {
  const root = msg({ id: 'stop-topic-root', content: 'Topic with concurrent work' });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, members: detail().members.map(member => ({ ...member, assistant: true })), messages: [root],
    round: { status: 'running', canStop: true, canContinue: false, speakers: [
      { botId: 'mimi', sessionId: null, executionId: 'topic-mine', activity: 'reply', threadRootId: root.id, timelineAt: 10, isSelfRequested: true },
      { botId: 'xiaoman', sessionId: null, executionId: 'topic-other', activity: 'reply', threadRootId: root.id, timelineAt: 20, isSelfRequested },
    ] },
  }) });
  mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false });
  renderView();
  fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
  const panel = screen.getByRole('complementary');
  const rows = await within(panel).findAllByTestId('bot-group-progress');
  expect(rows).toHaveLength(2);
  expect(within(rows[0]!).queryByRole('button', { name: 'bots.groupChat.progress.stop' })).not.toBeNull();
  expect(within(rows[1]!).queryByRole('button', { name: 'bots.groupChat.progress.stop' })).toBeNull();
  fireEvent.click(within(rows[0]!).getByRole('button', { name: 'bots.groupChat.progress.stop' }));
  await waitFor(() => expect(mocks.stopBotGroupRound).toHaveBeenCalled());
});

it.each(['main', 'topic'] as const)('labels only affected %s work as stopping while the stop request is pending', async place => {
  const root = msg({ id: 'stop-label-root', content: 'Topic with mixed requesters' });
  const threadRootId = place === 'topic' ? root.id : null;
  let finish!: (value: { ok: true }) => void;
  mocks.stopBotGroupRound.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const members = [
    { ...detail().members[0]!, botId: 'assistant', name: 'Cindy', assistant: true, isOwned: false },
    { ...detail().members[0]!, botId: 'owned', name: 'Owned', isOwned: true },
    { ...detail().members[0]!, botId: 'peer', name: 'Peer', isOwned: false },
    { ...detail().members[0]!, botId: 'unidentified', name: 'Unidentified', isOwned: undefined },
  ];
  const work = (executionId: string, botId: string, isSelfRequested: boolean | undefined, timelineAt: number) => ({
    botId, sessionId: null, activity: 'reply' as const, executionId, threadRootId, timelineAt, isSelfRequested,
    requesterName: executionId, executionStatus: 'running' as const,
  });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, members, messages: [root],
    round: { status: 'running', canStop: true, canContinue: false, speakers: [
      work('mine-assistant', 'assistant', true, 10),
      work('mine-owned', 'owned', true, 20),
      work('foreign-assistant', 'assistant', false, 30),
      work('foreign-owned', 'owned', false, 40),
      work('mine-peer', 'peer', true, 50),
      work('unknown-assistant', 'assistant', undefined, 60),
      work('unknown-owned', 'owned', undefined, 70),
      work('unknown-peer', 'peer', undefined, 80),
      work('mine-unidentified', 'unidentified', true, 90),
    ] },
  }) });
  mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false });
  renderView();
  if (place === 'topic') fireEvent.click((await screen.findAllByRole('button', { name: 'bots.groupChat.server.startTopic' }))[0]!);
  const scope = place === 'topic' ? within(screen.getByRole('complementary')) : screen;
  await waitFor(() => expect(scope.getAllByTestId('bot-group-work')).toHaveLength(9));
  const labels = () => scope.getAllByTestId('bot-group-work-subtitle').map(label => label.textContent);
  const before = labels();
  before.forEach(label => expect(label).toContain('bots.groupChat.progress.replyingTo'));
  const stop = scope.getByRole('button', { name: 'bots.groupChat.progress.stop' });
  fireEvent.click(stop);
  await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(true));
  expect(mocks.stopBotGroupRound.mock.calls).toEqual([['g1']]);
  const during = labels();
  const affected = [true, true, false, true, false, false, true, false, false];
  expect(during.map(label => label?.includes('bots.groupChat.progress.stopping'))).toEqual(affected);
  expect(during.filter((_label, index) => !affected[index])).toEqual(before.filter((_label, index) => !affected[index]));
  await act(async () => { finish({ ok: true }); });
  expect(labels()).toEqual(before);
  expect((stop as HTMLButtonElement).disabled).toBe(false);
});

it('labels every local reply as stopping while the whole local round is being stopped', async () => {
  let finish!: (value: { ok: true }) => void;
  mocks.stopBotGroupRound.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({
    members: detail().members.map(member => ({ ...member, isOwned: undefined })),
    round: { status: 'running', canContinue: false, speakers: [
      { botId: 'mimi', sessionId: null, activity: 'reply', timelineAt: 10 },
      { botId: 'xiaoman', sessionId: null, activity: 'reply', timelineAt: 20 },
    ] },
  }) });
  renderView();
  await waitFor(() => expect(screen.getAllByTestId('bot-group-work')).toHaveLength(2));
  fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.progress.stop' }));
  await waitFor(() => screen.getAllByTestId('bot-group-work-subtitle')
    .forEach(label => expect(label.textContent).toContain('bots.groupChat.progress.stopping')));
  expect(mocks.stopBotGroupRound.mock.calls).toEqual([['g1']]);
  await act(async () => { finish({ ok: true }); });
  screen.getAllByTestId('bot-group-work-subtitle')
    .forEach(label => expect(label.textContent).not.toContain('bots.groupChat.progress.stopping'));
});


describe('sidebar topic reply navigation', () => {
  const rootId = '40000000-0000-4000-8000-000000000001';
  const messageId = '40000000-0000-4000-8000-000000000002';
  let revision = 0;
  function prepare(hasMore = false) {
    const historyRevision = `sidebar-history-${++revision}`;
    mocks.locationSearch = `?messageId=${messageId}&threadRootId=${rootId}`;
    mocks.locationKey = 'topic-first';
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, historyRevision }) });
    const value = { ok: true, historyRevision, root: msg({ id: rootId }),
      replies: [msg({ id: messageId, content: 'Sidebar target reply', threadRootId: rootId })], hasMore };
    mocks.thread.mockResolvedValue(value);
    return value;
  }
  function navigate(view: ReturnType<typeof renderView>, locationKey: string, targetId?: string) {
    mocks.locationKey = locationKey;
    mocks.locationSearch = targetId ? `?messageId=${targetId}&threadRootId=${rootId}` : '';
    view.rerender(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}><HeaderSlot /><BotGroupChatView /></FeatureSidebarSlotProvider></Tooltip.Provider>);
  }
  const locateOverlay = (element: Element) =>
    element.closest('[data-bot-group-message-id]')?.querySelector<HTMLElement>('[data-group-locate-highlight]') ?? null;
  async function cacheTopic(hasMore = false) {
    const value = prepare(hasMore);
    const view = renderView();
    const target = (await screen.findByText('Sidebar target reply')).closest('[data-share-message-id]')!;
    await waitFor(() => expect(locateOverlay(target)?.hidden).toBe(false));
    navigate(view, 'main-row');
    await waitFor(() => expect(screen.queryByText('Sidebar target reply')).toBeNull());
    mocks.thread.mockClear();
    return { view, value };
  }
  it.each([
    { kind: 'personal mention', personalMention: true, stalled: false, expected: [800, 700, 600, 500, 400, 300, 200] },
    { kind: 'ordinary focus', personalMention: false, stalled: false, expected: [800, 700, 600, 500, 400] },
    { kind: 'stalled personal mention', personalMention: true, stalled: true, expected: [800, 700] },
  ])('follows only advancing topic history for $kind', async ({ kind, personalMention, stalled, expected }) => {
    const group = detail({ id: `topic-history-${kind}`, serverBacked: true, historyRevision: `focus-history-${++revision}` });
    const root = msg({ id: rootId, content: 'History topic' });
    const original = msg({ id: messageId, sequence: 100, authorKind: 'bot', authorBotId: 'mimi', threadRootId: rootId, content: 'Old personal mention original' });
    mocks.thread.mockImplementation(async ({ before }: { before?: number }) => {
      const floor = before === undefined ? 800 : stalled && before === 700 ? 700 : before - 100;
      return { ok: true, root, historyRevision: group.historyRevision, pageOldestSequence: floor, hasMore: floor > 100,
        replies: floor === 100 ? [original] : [] };
    });
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.hasAttribute('data-bot-group-message-id') ? 100 : 0, 400, 60);
    });
    try {
      render(<Tooltip.Provider>
        <ChatThreadPanel group={group} rootId={rootId} focus={{ messageId, nonce: 1, personalMention }} embedded onClose={vi.fn()} />
      </Tooltip.Provider>);
      if (personalMention && !stalled) {
        const row = (await screen.findByText(original.content)).closest('[data-bot-group-message-id]')!;
        await waitFor(() => expect(row.querySelector('[data-group-locate-highlight]')?.hasAttribute('hidden')).toBe(false));
        expect(mocks.toastInfo).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledExactlyOnceWith('bots.groupChat.server.thread.replyNotFound'));
        expect(screen.queryByText(original.content)).toBeNull();
      }
      const earlier = mocks.thread.mock.calls.map(([request]) => request).filter(request => request.before !== undefined);
      expect(earlier.map(request => request.before)).toEqual(expected);
      expect(earlier.every(request => request.markRead === false)).toBe(true);
    } finally {
      clientHeight.mockRestore();
      geometry.mockRestore();
    }
  });

  it('stays at the page limit when an overlapping older read answers after the search ended', async () => {
    const group = detail({ id: 'topic-search-overlap', serverBacked: true, historyRevision: `focus-overlap-${++revision}` });
    const root = msg({ id: rootId, content: 'History topic' });
    const held: Array<() => void> = [];
    mocks.thread.mockImplementation(async ({ before }: { before?: number }) => {
      if (before === 400) await new Promise<void>(resolve => { held.push(resolve); });
      return { ok: true, root, historyRevision: group.historyRevision, replies: [], hasMore: true,
        pageOldestSequence: before === undefined ? 800 : before - 100 };
    });
    const panel = () => <Tooltip.Provider>
      <ChatThreadPanel group={group} rootId={rootId} focus={{ messageId, nonce: 1 }} embedded onClose={vi.fn()} />
    </Tooltip.Provider>;
    const view = render(panel());
    await waitFor(() => expect(held).toHaveLength(1));
    view.rerender(panel());
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => { held[0]!(); });
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledExactlyOnceWith('bots.groupChat.server.thread.replyNotFound'));
    const reads = mocks.thread.mock.calls.length;
    await act(async () => { held[1]!(); });
    await act(async () => { view.rerender(panel()); });
    expect(mocks.thread).toHaveBeenCalledTimes(reads);
    expect(mocks.toastInfo).toHaveBeenCalledOnce();
  });

  it('pauses hidden topic reads, retains loaded replies, and catches up once on return', async () => {
    const group = detail({ id: 'hidden-topic-group', serverBacked: true, historyRevision: 'hidden-topic-history' });
    const root = msg({ id: rootId, content: 'Topic root' });
    const reply = msg({ id: messageId, content: 'Retained reply', threadRootId: rootId, sequence: 2 });
    const page = { ok: true, historyRevision: group.historyRevision, root, replies: [reply], hasMore: false };
    mocks.thread.mockResolvedValue(page);
    const panel = (visible: boolean) => <Tooltip.Provider>
      <ChatThreadPanel group={group} rootId={rootId} visible={visible} embedded onClose={vi.fn()} />
    </Tooltip.Provider>;
    const notify = () => {
      for (const push of mocks.pushes) push({ groupId: group.id, change: 'messages' });
    };
    const view = render(panel(false));
    expect(mocks.thread).not.toHaveBeenCalled();
    await act(async () => view.rerender(panel(true)));
    expect(screen.getByText('Retained reply')).not.toBeNull();
    expect(mocks.thread).toHaveBeenCalledTimes(1);

    let finishRead!: (value: typeof page) => void;
    mocks.thread.mockImplementationOnce(() => new Promise<typeof page>(resolve => { finishRead = resolve; }));
    act(() => { notify(); notify(); });
    expect(mocks.thread).toHaveBeenCalledTimes(2);
    view.rerender(panel(false));
    await act(async () => { notify(); finishRead(page); });
    expect(mocks.thread).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Retained reply')).not.toBeNull();

    mocks.thread.mockResolvedValue({ ...page, replies: [reply, msg({ id: 'catch-up', content: 'New reply', threadRootId: rootId, sequence: 3 })] });
    await act(async () => view.rerender(panel(true)));
    expect(mocks.thread).toHaveBeenCalledTimes(3);
    expect(screen.getByText('New reply')).not.toBeNull();
  });
  it('highlights the exact reply again on a second click and returns to main chat', async () => {
    prepare();
    const view = renderView();
    const target = (await screen.findByText('Sidebar target reply')).closest('[data-share-message-id]')!;
    await waitFor(() => expect(locateOverlay(target)?.hidden).toBe(false));
    locateOverlay(target)!.hidden = true;
    mocks.locationKey = 'topic-again';
    view.rerender(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}><HeaderSlot /><BotGroupChatView /></FeatureSidebarSlotProvider></Tooltip.Provider>);
    await waitFor(() => expect(locateOverlay(target)?.hidden).toBe(false));
    mocks.locationKey = 'main-row'; mocks.locationSearch = '';
    view.rerender(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}><HeaderSlot /><BotGroupChatView /></FeatureSidebarSlotProvider></Tooltip.Provider>);
    await waitFor(() => expect(screen.queryByText('Sidebar target reply')).toBeNull());
    mocks.locationKey = 'topic-cached'; mocks.locationSearch = `?messageId=${messageId}&threadRootId=${rootId}`;
    view.rerender(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}><HeaderSlot /><BotGroupChatView /></FeatureSidebarSlotProvider></Tooltip.Provider>);
    const cached = (await screen.findByText('Sidebar target reply')).closest('[data-share-message-id]')!;
    await waitFor(() => expect(locateOverlay(cached)?.hidden).toBe(false));
  });
  it('retries a failed topic load and then locates the reply', async () => {
    prepare();
    mocks.thread.mockResolvedValueOnce({ ok: false, errorCode: 'NETWORK_ERROR' });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'commonUi.retry' }));
    const target = (await screen.findByText('Sidebar target reply')).closest('[data-share-message-id]')!;
    await waitFor(() => expect(locateOverlay(target)?.hidden).toBe(false));
  });
  it.each(['error result', 'rejected request'] as const)('locates cached replies while refresh is pending and after an %s', async failure => {
    const { view } = await cacheTopic();
    let finish!: (value: unknown) => void;
    let reject!: (reason: Error) => void;
    mocks.thread.mockImplementationOnce(() => new Promise((resolve, fail) => { finish = resolve; reject = fail; }));
    navigate(view, 'topic-cached', messageId);
    const target = (await screen.findByText('Sidebar target reply')).closest('[data-share-message-id]')!;
    await waitFor(() => expect(locateOverlay(target)?.hidden).toBe(false));
    const scrollIntoView = vi.fn();
    Object.defineProperty(target, 'scrollIntoView', { configurable: true, value: scrollIntoView });
    locateOverlay(target)!.hidden = true;
    navigate(view, 'topic-pending-again', messageId);
    await waitFor(() => expect(locateOverlay(target)?.hidden).toBe(false));
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));
    expect(mocks.thread).toHaveBeenCalledOnce();

    await act(async () => {
      if (failure === 'error result') finish({ ok: false, errorCode: 'NETWORK_ERROR' });
      else reject(new Error('Network unavailable'));
    });
    await screen.findByRole('button', { name: 'commonUi.retry' });
    expect(screen.getByText('Sidebar target reply').closest('[data-share-message-id]')).toBe(target);
    locateOverlay(target)!.hidden = true;
    scrollIntoView.mockClear();
    navigate(view, 'topic-failed-again', messageId);
    await waitFor(() => expect(locateOverlay(target)?.hidden).toBe(false));
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));
    expect(mocks.thread).toHaveBeenCalledOnce();
    expect(mocks.toastInfo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull());
    expect(screen.getByText('Sidebar target reply')).toBeTruthy();
  });
  it('reveals an offscreen cached reply while refresh is pending without reading older pages', async () => {
    const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    const geometry = [
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute('data-thread-window-row') ? 160 : this.classList.contains('overflow-y-auto') ? 600 : 0;
      }),
      vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(448),
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600),
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(10720),
    ];
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: function (this: HTMLElement, options?: ScrollToOptions) {
      if (options?.top !== undefined) this.scrollTop = options.top;
      this.dispatchEvent(new Event('scroll'));
    } });
    try {
      const value = prepare(true);
      value.replies = [
        { ...value.replies[0]!, sequence: 1 },
        ...Array.from({ length: 64 }, (_, index) => msg({
          id: `window-reply-${index}`, sequence: index + 2, threadRootId: rootId, content: `Window reply ${index}`,
        })),
      ];
      const view = renderView();
      const first = (await screen.findByText('Sidebar target reply')).closest('[data-share-message-id]')!;
      await waitFor(() => expect(locateOverlay(first)?.hidden).toBe(false));
      expect(screen.queryByText('Window reply 63')).toBeNull();
      expect(mocks.thread).toHaveBeenCalledOnce();
      navigate(view, 'window-main');
      await waitFor(() => expect(screen.queryByText('Sidebar target reply')).toBeNull());
      mocks.thread.mockClear();
      let finish!: (value: unknown) => void;
      mocks.thread.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      navigate(view, 'window-cached', messageId);
      const cached = (await screen.findByText('Sidebar target reply')).closest('[data-share-message-id]')!;
      await waitFor(() => expect(locateOverlay(cached)?.hidden).toBe(false));
      expect(screen.queryByText('Window reply 63')).toBeNull();
      expect(mocks.thread).toHaveBeenCalledOnce();
      expect(mocks.toastInfo).not.toHaveBeenCalled();
      view.unmount();
      await act(async () => finish(value));
    } finally {
      cleanup();
      geometry.forEach(spy => spy.mockRestore());
      if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    }
  });
  it('clears a focused cached reply when refresh revokes access and does not restore it on reopen', async () => {
    const { view } = await cacheTopic();
    let finish!: (value: unknown) => void;
    mocks.thread.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    navigate(view, 'topic-cached', messageId);
    const target = (await screen.findByText('Sidebar target reply')).closest('[data-share-message-id]')!;
    await waitFor(() => expect(locateOverlay(target)?.hidden).toBe(false));
    await act(async () => finish({ ok: false, errorCode: 'NOT_MEMBER' }));
    expect(screen.queryByText('Sidebar target reply')).toBeNull();
    navigate(view, 'main-row-again');
    navigate(view, 'topic-revoked', messageId);
    expect(screen.queryByText('Sidebar target reply')).toBeNull();
    await act(async () => finish({ ok: false, errorCode: 'NOT_MEMBER' }));
    expect(mocks.toastInfo).not.toHaveBeenCalled();
  });
  it.each([false, true])('waits for a successful refresh before searching beyond cached replies (hasMore=%s)', async hasMore => {
    const { view, value } = await cacheTopic(hasMore);
    const missingId = '40000000-0000-4000-8000-000000000003';
    let finish!: (value: unknown) => void;
    mocks.thread.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ ...value, replies: [], hasMore: false });
    navigate(view, 'topic-missing', missingId);
    await screen.findByText('Sidebar target reply');
    expect(mocks.thread).toHaveBeenCalledOnce();
    expect(mocks.toastInfo).not.toHaveBeenCalled();
    await act(async () => finish({ ok: false, errorCode: 'NETWORK_ERROR' }));
    await screen.findByRole('button', { name: 'commonUi.retry' });
    navigate(view, 'topic-missing-again', missingId);
    expect(mocks.thread).toHaveBeenCalledOnce();
    expect(mocks.toastInfo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith('bots.groupChat.server.thread.replyNotFound'));
    expect(mocks.toastInfo).toHaveBeenCalledOnce();
    expect(mocks.thread).toHaveBeenCalledTimes(hasMore ? 3 : 2);
    if (hasMore) expect(mocks.thread.mock.calls.at(-1)?.[0].before).toBe(value.replies[0]!.sequence);
  });
  it('reports an unavailable reply only after its topic has loaded', async () => {
    prepare();
    mocks.thread.mockResolvedValue({ ok: true, historyRevision: 'sidebar-history', root: msg({ id: rootId }), replies: [], hasMore: false });
    renderView();
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith('bots.groupChat.server.thread.replyNotFound'));
    expect(mocks.thread).toHaveBeenCalledOnce();
  });

  it('preserves an attachments push that arrives while initial getBotGroup and loadOlder are in flight', async () => {
    let resolveInitial!: (value: unknown) => void;
    let resolveOlder!: (value: unknown) => void;
    const latestMediaId = '60000000-0000-4000-8000-000000000611';
    const olderMediaId = '60000000-0000-4000-8000-000000000612';
    const loadingLatest = { id: latestMediaId, name: 'latest.png', category: 'file' as const, mimeType: '', size: 0, url: null, path: null, state: 'loading' as const };
    const settledLatest = { id: latestMediaId, name: 'latest.png', category: 'image' as const, mimeType: 'image/png', size: 1024, url: 'cindy-media://blobs/settled-latest.png', path: null };
    const loadingOlder = { id: olderMediaId, name: 'older.png', category: 'file' as const, mimeType: '', size: 0, url: null, path: null, state: 'loading' as const };
    const settledOlder = { id: olderMediaId, name: 'older.png', category: 'image' as const, mimeType: 'image/png', size: 1024, url: 'cindy-media://blobs/settled-older.png', path: null };

    mocks.getBotGroup.mockImplementation((_groupId: string, options?: { cacheOnly?: boolean; beforeSequence?: number }) => {
      if (options?.cacheOnly) return Promise.resolve({ ok: false, errorCode: 'NOT_FOUND' });
      if (options?.beforeSequence) return new Promise((resolve) => { resolveOlder = resolve; });
      return new Promise((resolve) => { resolveInitial = resolve; });
    });

    renderView();
    await waitFor(() => expect(resolveInitial).toBeTypeOf('function'));

    act(() => {
      for (const push of mocks.pushes) push({ groupId: 'g1', change: 'attachments', attachments: [settledLatest] });
    });
    await act(async () => {
      resolveInitial({
        ok: true,
        group: detail({
          serverBacked: true,
          historyRevision: 'rev-attach-race',
          hasMoreBefore: true,
          messages: [msg({ id: 'm-latest', sequence: 10, content: 'latest image', attachments: [loadingLatest] })],
        }),
      });
    });

    await waitFor(() => expect(document.querySelector('img[src="cindy-media://blobs/settled-latest.png"]')).toBeTruthy());

    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await waitFor(() => expect(resolveOlder).toBeTypeOf('function'));
    act(() => {
      for (const push of mocks.pushes) push({ groupId: 'g1', change: 'attachments', attachments: [settledOlder] });
    });
    await act(async () => {
      resolveOlder({
        ok: true,
        group: detail({
          serverBacked: true,
          historyRevision: 'rev-attach-race',
          hasMoreBefore: false,
          messages: [msg({ id: 'm-older', sequence: 5, content: 'older image', attachments: [loadingOlder] })],
        }),
      });
    });

    await waitFor(() => expect(document.querySelector('img[src="cindy-media://blobs/settled-older.png"]')).toBeTruthy());
  });

  it('keeps the first running topic visible through an empty index, live reply and later index refresh', async () => {
    const now = Date.now();
    const row = {
      rootId: 'u1', rootText: 'Review delivery', rootAuthorName: 'Jo', rootAuthorBotId: null,
      rootCreatedAt: now, participated: true, replyCount: 1, unread: { count: 0, mentioned: false },
      lastReply: { authorName: 'Kai', text: 'Ready for review', createdAt: now + 1 },
    };
    const listThreads = vi.fn().mockResolvedValueOnce({ ok: true, threads: [], hasMore: false, nextBefore: null })
      .mockResolvedValue({ ok: true, threads: [row], hasMore: false, nextBefore: null });
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });
    const snapshot = (done: boolean) => detail({
      serverBacked: true, supportsGroupThreadIndex: true, threads: done ? [row] : [],
      messages: [msg({ id: 'u1', sequence: 1, authorName: 'Jo', isSelf: true, content: row.rootText, createdAt: now, replyCount: done ? 1 : 0 })],
      round: { status: 'running', canContinue: false, speakers: [{
        botId: 'mimi', sessionId: null, activity: 'reply', executionStatus: 'running', threadRootId: done ? null : 'u1',
      }] },
    });
    let currentGroup = snapshot(false);
    mocks.getBotGroup.mockImplementation(async () => ({ ok: true, group: currentGroup }));
    renderView();
    fireEvent.click(await screen.findByTestId('bot-group-threads-button'));
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('Review delivery');
    expect(listThreads).toHaveBeenCalledTimes(1);
    expect(panel.querySelector('[data-thread-index-row="u1"] [role="status"]')).toBeTruthy();
    vi.useFakeTimers();
    try {
      currentGroup = snapshot(true);
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(within(panel).getByText('Kai · Ready for review')).toBeTruthy();
      expect(listThreads).toHaveBeenCalledTimes(1);
      expect(panel.querySelector('[data-thread-index-row="u1"] [role="status"]')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      expect(listThreads).toHaveBeenCalledTimes(2);
      expect(panel.querySelectorAll('[data-thread-index-row="u1"]')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the in-group thread index from header, filters participated/@me threads, and navigates list <-> thread', async () => {
    const participatedRoot = '50000000-0000-4000-8000-000000000001';
    const mentionRoot = '50000000-0000-4000-8000-000000000002';
    const mentionReplyId = '50000000-0000-4000-8000-000000000021';
    const unrelatedRoot = '50000000-0000-4000-8000-000000000003';
    mocks.locationSearch = '';
    mocks.locationKey = 'thread-index';
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: {
        ...detail({
          serverBacked: true,
          threads: [
            {
              rootId: participatedRoot,
              rootAuthorName: 'Me',
              rootAuthorBotId: 'self',
              rootText: 'Deploy pipeline tweak',
              rootKind: 'task',
              replyCount: 3,
              participated: true,
              following: false,
              unread: { count: 0, mentioned: false },
              refs: [
                { kind: 'issue', provider: 'github', host: 'github.com', owner: 'makecindy', repo: 'cindy', number: 13022, url: 'https://github.com/makecindy/cindy/issues/13022' },
                { kind: 'pr', provider: 'github', host: 'github.com', owner: 'makecindy', repo: 'cindy', number: 13080, url: 'https://github.com/makecindy/cindy/pull/13080' },
              ],
              lastReply: { authorName: 'Alice', text: 'Looks good', createdAt: Date.now() },
            },
            {
              rootId: mentionRoot,
              rootAuthorName: 'Alice',
              rootAuthorBotId: 'alice',
              rootText: 'Billing invoice question',
              replyCount: 2,
              mentionedMe: true,
              following: false,
              unread: { count: 1, mentioned: true, latest: 10 },
              lastMention: { messageId: mentionReplyId, authorName: 'Alice', text: '@Me please verify amount', createdAt: 2000 },
              lastReply: { authorName: 'Bob', text: 'invoice.pdf', createdAt: 3000 },
            },
            {
              rootId: unrelatedRoot,
              rootAuthorName: 'Bob',
              rootAuthorBotId: 'bob',
              rootText: 'Random coffee chat',
              replyCount: 1,
              following: false,
              unread: { count: 0, mentioned: false },
              lastReply: { authorName: 'Bob', text: 'Latte', createdAt: 4000 },
            },
          ],
        }),
      },
    });
    mocks.thread.mockResolvedValue({
      ok: true,
      root: msg({ id: mentionRoot, content: 'Billing invoice question' }),
      replies: [msg({ id: mentionReplyId, sequence: 2, threadRootId: mentionRoot, content: '@Me please verify amount' })],
      hasMore: false,
    });
    renderView();
    const headerBtn = await screen.findByTestId('bot-group-threads-button');
    expect(screen.getByTestId('bot-group-threads-unread-dot')).toBeTruthy();
    const inviteBtn = screen.getByTestId('chat-group-invite');
    const settingsBtn = screen.getByRole('button', { name: 'bots.groupChat.settings.open' });
    expect(inviteBtn.compareDocumentPosition(headerBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(headerBtn.compareDocumentPosition(settingsBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(headerBtn);
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    expect(within(panel).getByText('[bots.groupChat.server.thread.rootKind.task] Deploy pipeline tweak')).toBeTruthy();
    expect(within(panel).getByText('Billing invoice question')).toBeTruthy();
    expect(within(panel).queryByText('Random coffee chat')).toBeNull();
    expect(within(panel).getByText('Alice · Looks good')).toBeTruthy();
    expect(within(panel).getByText('Alice · @Me please verify amount')).toBeTruthy();
    expect(within(panel).queryByText('Bob · invoice.pdf')).toBeNull();
    const issueBtn = within(panel).getByRole('button', { name: 'makecindy/cindy#13022' });
    const prBtn = within(panel).getByRole('button', { name: 'makecindy/cindy#13080' });
    expect(issueBtn.textContent).toContain('#13022');
    expect(prBtn.textContent).toContain('#13080');
    const openExternal = vi.fn();
    (window.electronAPI as unknown as { openExternal?: typeof openExternal }).openExternal = openExternal;
    fireEvent.click(prBtn);
    expect(openExternal).toHaveBeenCalledWith('https://github.com/makecindy/cindy/pull/13080');
    expect(screen.getByTestId('bot-group-thread-list-panel')).toBeTruthy();

    expect(within(panel).getAllByRole('tab').map(el => el.textContent)).toEqual([
      'bots.groupChat.server.thread.filterMine',
      'bots.groupChat.server.thread.filterAll',
    ]);

    fireEvent.click(within(panel).getByRole('tab', { name: 'bots.groupChat.server.thread.filterAll' }));
    expect(within(panel).getByText('Bob · invoice.pdf')).toBeTruthy();
    const older = within(panel).getByRole('button', { name: /ccAgent.sidebar.dateGroup.older/ });
    expect(older.getAttribute('aria-expanded')).toBe('false');
    expect(within(panel).queryByText('Random coffee chat')).toBeNull();
    fireEvent.click(older);
    expect(within(panel).getByText('Random coffee chat')).toBeTruthy();
    fireEvent.click(older);
    const search = within(panel).getByTestId('bot-group-thread-search');
    fireEvent.change(search, { target: { value: 'coffee' } });
    expect(within(panel).getByText('Random coffee chat')).toBeTruthy();
    expect(within(panel).queryByText('Billing invoice question')).toBeNull();
    fireEvent.change(search, { target: { value: '' } });

    fireEvent.click(within(panel).getByRole('tab', { name: 'bots.groupChat.server.thread.filterMine' }));
    expect(within(panel).getByText('Billing invoice question')).toBeTruthy();
    expect(within(panel).queryByText('Random coffee chat')).toBeNull();
    fireEvent.click(within(panel).getByText('Billing invoice question'));
    await screen.findByText('@Me please verify amount');
    expect(screen.getByRole('button', { name: 'bots.groupChat.server.thread.backToList' })).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await screen.findByTestId('bot-group-thread-list-panel');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('bot-group-thread-list-panel')).toBeNull());
  });

  it('opens the 话题 index instantly without refetching when group.threadsReady is true', async () => {
    const rootId = '80000000-0000-4000-8000-000000000051';
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: {
        ...detail({
          serverBacked: true,
          threadsReady: true,
          threads: [
            {
              rootId,
              rootAuthorName: 'Alice',
              rootAuthorBotId: 'alice',
              rootText: 'Instant cached topic',
              rootCreatedAt: Date.now() - 60_000,
              replyCount: 3,
              following: true,
              participated: true,
              unread: { count: 0, mentioned: false },
              lastReply: { authorName: 'Me', text: 'Ready', createdAt: Date.now() - 10_000 },
            },
          ],
        }),
      },
    });
    renderView();
    const headerBtn = await screen.findByTestId('bot-group-threads-button');
    mocks.getBotGroup.mockClear();

    fireEvent.click(headerBtn);
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    expect(within(panel).getByText('Instant cached topic')).toBeTruthy();
    expect(mocks.getBotGroup).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('bot-group-thread-list-panel')).toBeNull());
    fireEvent.click(headerBtn);
    await screen.findByTestId('bot-group-thread-list-panel');
    expect(mocks.getBotGroup).not.toHaveBeenCalled();
  });

  it('auto-expands the Older section when no unread or recent threads exist in the active filter', async () => {
    const oldRootId = '80000000-0000-4000-8000-000000000052';
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: {
        ...detail({
          serverBacked: true,
          threadsReady: true,
          threads: [
            {
              rootId: oldRootId,
              rootAuthorName: 'Alice',
              rootAuthorBotId: 'alice',
              rootText: 'Older participated topic',
              rootCreatedAt: Date.now() - 14 * 86_400_000,
              replyCount: 2,
              following: false,
              participated: true,
              unread: { count: 0, mentioned: false },
              lastReply: { authorName: 'Me', text: 'Done', createdAt: Date.now() - 10 * 86_400_000 },
            },
          ],
        }),
      },
    });
    renderView();
    const headerBtn = await screen.findByTestId('bot-group-threads-button');
    fireEvent.click(headerBtn);
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    expect(within(panel).getByText('Older participated topic')).toBeTruthy();
    const olderBtn = within(panel).getByRole('button', { name: /ccAgent.sidebar.dateGroup.older/ });
    expect(olderBtn.getAttribute('aria-expanded')).toBe('true');
  });

  it('loads paginated server threads on demand, appends older pages on Load more, and supports retry', async () => {
    const recentId = '80000000-0000-4000-8000-000000000061';
    const olderId = '80000000-0000-4000-8000-000000000062';
    const listThreads = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        threads: [{
          rootId: recentId, rootAuthorName: 'Alice', rootAuthorBotId: 'alice',
          rootText: 'Recent mine thread', rootCreatedAt: Date.now() - 60_000,
          replyCount: 2, following: false, participated: true,
          unread: { count: 0, mentioned: false },
          lastReply: { authorName: 'Me', text: 'Latest', createdAt: Date.now() - 30_000 },
        }],
        hasMore: true,
        nextBefore: '500',
      })
      .mockResolvedValueOnce({ ok: false, errorCode: 'RATE_LIMITED' })
      .mockResolvedValueOnce({
        ok: true,
        threads: [{
          rootId: olderId, rootAuthorName: 'Bob', rootAuthorBotId: 'bob',
          rootText: 'Older historical thread', rootCreatedAt: Date.now() - 20 * 86_400_000,
          replyCount: 4, following: true, participated: false,
          unread: { count: 0, mentioned: false },
          lastReply: { authorName: 'Bob', text: 'History', createdAt: Date.now() - 15 * 86_400_000 },
        }],
        hasMore: false,
        nextBefore: null,
      });
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({ serverBacked: true, supportsGroupThreadIndex: true, threads: [] }),
    });
    renderView();
    const headerBtn = await screen.findByTestId('bot-group-threads-button');
    mocks.getBotGroup.mockClear();

    fireEvent.click(headerBtn);
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('Recent mine thread');
    expect(mocks.getBotGroup).not.toHaveBeenCalled();
    expect(listThreads).toHaveBeenCalledWith({ groupId: 'g1', scope: 'mine', limit: 20 });

    fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
    const retryBtn = await within(panel).findByTestId('bot-group-thread-load-more-retry');
    fireEvent.click(retryBtn);
    await within(panel).findByText('Older historical thread');
    expect(listThreads).toHaveBeenLastCalledWith({ groupId: 'g1', scope: 'mine', before: '500', limit: 20 });
    expect(within(panel).queryByTestId('bot-group-thread-load-more')).toBeNull();
  });

  it('preserves server unread counts when live snapshot window is 0 and pauses Load more during cached refresh', async () => {
    const unreadId = '80000000-0000-4000-8000-000000000071';
    let resolveReopen!: (value: unknown) => void;
    const listThreads = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        threads: [{
          rootId: unreadId, rootAuthorName: 'Alice', rootAuthorBotId: 'alice',
          rootText: 'Historical unread thread', rootCreatedAt: Date.now() - 86_400_000,
          replyCount: 5, following: true, participated: false, mentionedMe: true,
          unread: { count: 3, mentioned: true, latest: 220 },
          lastReply: { authorName: 'Alice', text: 'Need review', createdAt: Date.now() - 3_600_000 },
        }],
        hasMore: true,
        nextBefore: '220',
      })
      .mockImplementationOnce(() => new Promise(resolve => { resolveReopen = resolve; }));
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threads: [{
          rootId: unreadId, rootAuthorName: 'Alice', rootAuthorBotId: 'alice',
          rootText: 'Historical unread thread', rootCreatedAt: Date.now() - 86_400_000,
          replyCount: 5, following: true, participated: false, mentionedMe: true,
          unread: { count: 0, mentioned: false },
          lastReply: { authorName: 'Alice', text: 'Need review', createdAt: Date.now() - 3_600_000 },
        }],
      }),
    });
    renderView();
    const headerBtn = await screen.findByTestId('bot-group-threads-button');
    fireEvent.click(headerBtn);
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('Historical unread thread');
    expect(within(panel).getByText('bots.groupChat.server.thread.listNews')).toBeTruthy();
    expect(panel.querySelector('[data-thread-index-unread="3"]')).toBeTruthy();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('bot-group-thread-list-panel')).toBeNull());
    fireEvent.click(headerBtn);
    const reopened = await screen.findByTestId('bot-group-thread-list-panel');
    const loadMoreBtn = within(reopened).getByTestId('bot-group-thread-load-more') as HTMLButtonElement;
    expect(loadMoreBtn.disabled).toBe(true);
    resolveReopen({ ok: true, threads: [], hasMore: false, nextBefore: null });
    await waitFor(() => expect(within(reopened).queryByTestId('bot-group-thread-load-more')).toBeNull());
  });

  it('coalesces live server-thread refreshes in flight and preserves already-loaded older pages and pagination cursor', async () => {
    const headKeepId = '80000000-0000-4000-8000-000000000061';
    const headDeleteId = '80000000-0000-4000-8000-000000000062';
    const headBottomId = '80000000-0000-4000-8000-000000000065';
    const page2Id = '80000000-0000-4000-8000-000000000063';
    const page3Id = '80000000-0000-4000-8000-000000000064';
    const now = Date.now();
    const makeRow = (id: string, title: string, seq: string, createdAt: number) => ({
      rootId: id,
      rootAuthorName: 'Alice',
      rootAuthorBotId: null,
      rootText: title,
      rootCreatedAt: createdAt - 60_000,
      replyCount: 2,
      following: true,
      participated: true,
      mentionedMe: false,
      unread: { count: 0, mentioned: false },
      lastReplySeq: seq,
      lastReply: { authorName: 'Alice', text: `reply ${seq}`, createdAt },
    });

    let resolveLive1!: (value: unknown) => void;
    let resolveLive2!: (value: unknown) => void;
    const listThreadsCalls: Array<Record<string, unknown>> = [];
    const listThreads = vi.fn().mockImplementation((input: Record<string, unknown>) => {
      listThreadsCalls.push(input);
      if (input.before === '90') {
        return Promise.resolve({
          ok: true,
          threads: [makeRow(page2Id, 'Page 2 thread', '40', now - 20_000)],
          hasMore: true,
          nextBefore: '40',
        });
      }
      if (input.before === '40') {
        return Promise.resolve({
          ok: true,
          threads: [makeRow(page3Id, 'Page 3 thread', '10', now - 30_000)],
          hasMore: false,
          nextBefore: null,
        });
      }
      const headCallIndex = listThreadsCalls.filter(call => !call.before).length;
      if (headCallIndex === 1) {
        return Promise.resolve({
          ok: true,
          threads: [
            makeRow(headKeepId, 'Head thread v1', '100', now - 5_000),
            makeRow(headDeleteId, 'Head deleted thread', '95', now - 8_000),
            makeRow(headBottomId, 'Head bottom thread', '90', now - 10_000),
          ],
          hasMore: true,
          nextBefore: '90',
        });
      }
      if (headCallIndex === 2) {
        return new Promise(resolve => { resolveLive1 = resolve; });
      }
      return new Promise(resolve => { resolveLive2 = resolve; });
    });
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });

    let currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threads: [makeRow(headKeepId, 'Head thread v1', '100', now - 5_000)],
    });
    mocks.getBotGroup.mockImplementation(async () => ({ ok: true, group: currentGroup }));

    renderView();
    const headerBtn = await screen.findByTestId('bot-group-threads-button');
    fireEvent.click(headerBtn);
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('Head thread v1');
    await within(panel).findByText('Head deleted thread');

    fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
    await within(panel).findByText('Page 2 thread');

    vi.useFakeTimers();
    try {
      currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threads: [makeRow(headKeepId, 'Head thread v2', '101', now - 2_000)],
      });
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(listThreadsCalls.filter(call => !call.before)).toHaveLength(2);

      expect((within(panel).getByTestId('bot-group-thread-load-more') as HTMLButtonElement).disabled).toBe(false);

      currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threads: [makeRow(headKeepId, 'Head thread v3', '102', now - 1_000)],
      });
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(listThreadsCalls.filter(call => !call.before)).toHaveLength(2);

      await act(async () => {
        resolveLive1({
          ok: true,
          threads: [
            makeRow(headKeepId, 'Head thread v2', '101', now - 2_000),
            makeRow(headDeleteId, 'Head deleted thread', '95', now - 8_000),
          ],
          hasMore: true,
          nextBefore: '95',
        });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(listThreadsCalls.filter(call => !call.before)).toHaveLength(3);
      expect(within(panel).getByText('Head bottom thread')).toBeTruthy();
      expect(within(panel).getByText('Page 2 thread')).toBeTruthy();

      await act(async () => {
        resolveLive2({
          ok: true,
          threads: [
            makeRow(headKeepId, 'Head thread v3', '102', now - 1_000),
            makeRow(headDeleteId, 'Head deleted thread', '95', now - 8_000),
          ],
          hasMore: true,
          nextBefore: '95',
        });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(panel).getByText('Head thread v3')).toBeTruthy();
      expect(within(panel).getByText('Head bottom thread')).toBeTruthy();
      expect(within(panel).getByText('Page 2 thread')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }

    fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
    await within(panel).findByText('Page 3 thread');
    expect(listThreadsCalls.some(call => call.before === '40')).toBe(true);
  });

  it('preserves in-flight pagination boundary, refreshes on read-state changes while pausing when hidden, and resets on historyRevision change', async () => {
    const id101 = '80000000-0000-4000-8000-000000000071';
    const id100 = '80000000-0000-4000-8000-000000000072';
    const id81 = '80000000-0000-4000-8000-000000000073';
    const id80 = '80000000-0000-4000-8000-000000000074';
    const idNewRev = '80000000-0000-4000-8000-000000000075';
    const now = Date.now();
    const makeRow = (id: string, title: string, seq: string, unreadCount = 0) => ({
      rootId: id,
      rootAuthorName: 'Alice',
      rootAuthorBotId: null,
      rootText: title,
      rootCreatedAt: now - 60_000,
      replyCount: 2,
      following: true,
      participated: true,
      mentionedMe: false,
      unread: { count: unreadCount, mentioned: false },
      lastReplySeq: seq,
      lastReply: { authorName: 'Alice', text: `reply ${seq}`, createdAt: now - 1_000 },
    });

    const hiddenListeners = new Set<(hidden: boolean) => void>();
    const prevOnWindowHiddenChange = (window.electronAPI as unknown as Record<string, unknown>).onWindowHiddenChange;
    (window.electronAPI as unknown as Record<string, unknown>).onWindowHiddenChange = (cb: (hidden: boolean) => void) => {
      hiddenListeners.add(cb);
      return () => { hiddenListeners.delete(cb); };
    };

    let resolveLoadMore!: (value: unknown) => void;
    let headCallCount = 0;
    const listThreads = vi.fn().mockImplementation((input: Record<string, unknown>) => {
      if (input.before === '81') {
        return new Promise(resolve => { resolveLoadMore = resolve; });
      }
      headCallCount += 1;
      if (headCallCount === 1) {
        return Promise.resolve({
          ok: true,
          threads: [makeRow(id100, 'Thread 100', '100', 2), makeRow(id81, 'Boundary 81', '81')],
          hasMore: true,
          nextBefore: '81',
        });
      }
      if (headCallCount === 2) {
        return Promise.resolve({
          ok: true,
          threads: [makeRow(id101, 'New Thread 101', '101'), makeRow(id100, 'Thread 100', '100', 2)],
          hasMore: true,
          nextBefore: '82',
        });
      }
      if (headCallCount === 3) {
        return Promise.resolve({
          ok: true,
          threads: [makeRow(id101, 'New Thread 101', '101'), makeRow(id100, 'Thread 100', '100', 0)],
          hasMore: true,
          nextBefore: '82',
        });
      }
      return Promise.resolve({
        ok: true,
        threads: [makeRow(idNewRev, 'Authorized Rev2 Thread', '200')],
        hasMore: true,
        nextBefore: '200',
      });
    });
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });

    let currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      historyRevision: 'rev-1',
      threadReadSignature: `${id100}:50:1`,
      threads: [makeRow(id100, 'Thread 100', '100', 0)],
    });
    mocks.getBotGroup.mockImplementation(async () => ({ ok: true, group: currentGroup }));

    try {
      renderView();
      const headerBtn = await screen.findByTestId('bot-group-threads-button');
      fireEvent.click(headerBtn);
      const panel = await screen.findByTestId('bot-group-thread-list-panel');
      await within(panel).findByText('Boundary 81');
      expect(panel.querySelector('[data-thread-index-unread="2"]')).toBeTruthy();

      fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
      await waitFor(() => expect(resolveLoadMore).toBeTypeOf('function'));

      vi.useFakeTimers();
      try {
        currentGroup = detail({
          serverBacked: true,
          supportsGroupThreadIndex: true,
          historyRevision: 'rev-1',
          threadReadSignature: `${id100}:50:1`,
          threads: [makeRow(id101, 'New Thread 101', '101', 0), makeRow(id100, 'Thread 100', '100', 0)],
        });
        await act(async () => {
          for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
          await vi.advanceTimersByTimeAsync(250);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250);
        });
        expect(headCallCount).toBe(2);
        expect(within(panel).getByText('New Thread 101')).toBeTruthy();
        expect(within(panel).getByText('Boundary 81')).toBeTruthy();

        await act(async () => {
          resolveLoadMore({
            ok: true,
            threads: [makeRow(id80, 'Page2 80', '80')],
            hasMore: true,
            nextBefore: '80',
          });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(within(panel).getByText('Boundary 81')).toBeTruthy();
        expect(within(panel).getByText('Page2 80')).toBeTruthy();

        await act(async () => {
          for (const cb of hiddenListeners) cb(true);
        });
        currentGroup = detail({
          serverBacked: true,
          supportsGroupThreadIndex: true,
          historyRevision: 'rev-1',
          threadReadSignature: `${id100}:100:1`,
          threads: [makeRow(id101, 'New Thread 101', '101', 0), makeRow(id100, 'Thread 100', '100', 0)],
        });
        await act(async () => {
          for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
          await vi.advanceTimersByTimeAsync(250);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250);
        });
        expect(headCallCount).toBe(2);

        await act(async () => {
          for (const cb of hiddenListeners) cb(false);
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(headCallCount).toBe(3);
        expect(panel.querySelector('[data-thread-index-unread="2"]')).toBeNull();

        currentGroup = detail({
          serverBacked: true,
          supportsGroupThreadIndex: true,
          historyRevision: 'rev-2',
          threadReadSignature: `${id100}:100:1`,
          threads: [makeRow(idNewRev, 'Authorized Rev2 Thread', '200', 0)],
        });
        await act(async () => {
          for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
          await vi.advanceTimersByTimeAsync(250);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(headCallCount).toBe(4);
        expect(within(panel).getByText('Authorized Rev2 Thread')).toBeTruthy();
        expect(within(panel).queryByText('Boundary 81')).toBeNull();
        expect(within(panel).queryByText('Page2 80')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      (window.electronAPI as unknown as Record<string, unknown>).onWindowHiddenChange = prevOnWindowHiddenChange;
    }
  });

  it('honors 429 retryAt deadlines, bounds burst wait, and resets pagination when a head-page gap occurs', async () => {
    const id100 = '80000000-0000-4000-8000-000000000081';
    const id61 = '80000000-0000-4000-8000-000000000082';
    const id130 = '80000000-0000-4000-8000-000000000083';
    const id111 = '80000000-0000-4000-8000-000000000084';
    const id110 = '80000000-0000-4000-8000-000000000085';
    const now = Date.now();
    const makeRow = (id: string, title: string, seq: string) => ({
      rootId: id,
      rootAuthorName: 'Alice',
      rootAuthorBotId: null,
      rootText: title,
      rootCreatedAt: now - 60_000,
      replyCount: 2,
      following: true,
      participated: true,
      mentionedMe: false,
      unread: { count: 0, mentioned: false },
      lastReplySeq: seq,
      lastReply: { authorName: 'Alice', text: `reply ${seq}`, createdAt: now - 1_000 },
    });

    const calls: Array<Record<string, unknown>> = [];
    let headCall = 0;
    const listThreads = vi.fn().mockImplementation((input: Record<string, unknown>) => {
      calls.push(input);
      if (input.before === '100') {
        return Promise.resolve({ ok: true, threads: [makeRow(id61, 'Old 61', '61')], hasMore: true, nextBefore: '61' });
      }
      if (input.before === '111') {
        return Promise.resolve({ ok: true, threads: [makeRow(id110, 'Gap 110', '110')], hasMore: true, nextBefore: '110' });
      }
      headCall += 1;
      if (headCall === 1) {
        return Promise.resolve({ ok: true, threads: [makeRow(id100, 'Head 100', '100')], hasMore: true, nextBefore: '100' });
      }
      if (headCall === 2) {
        return Promise.resolve({ ok: false, errorCode: 'RATE_LIMITED', retryAt: Date.now() + 60_000 });
      }
      return Promise.resolve({
        ok: true,
        threads: [makeRow(id130, 'Fresh 130', '130'), makeRow(id111, 'Fresh 111', '111')],
        hasMore: true,
        nextBefore: '111',
      });
    });
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });

    let currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threads: [makeRow(id100, 'Head 100', '100')],
    });
    mocks.getBotGroup.mockImplementation(async () => ({ ok: true, group: currentGroup }));

    renderView();
    fireEvent.click(await screen.findByTestId('bot-group-threads-button'));
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('Head 100');

    fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
    await within(panel).findByText('Old 61');

    vi.useFakeTimers();
    try {
      for (let i = 1; i <= 4; i++) {
        currentGroup = detail({
          serverBacked: true,
          supportsGroupThreadIndex: true,
          threadReadSignature: `r:${i}`,
          threads: [makeRow(id100, `Head 100 burst ${i}`, '100')],
        });
        await act(async () => {
          for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
          await vi.advanceTimersByTimeAsync(100);
        });
      }
      expect(headCall).toBe(2);

      for (let i = 5; i <= 7; i++) {
        currentGroup = detail({
          serverBacked: true,
          supportsGroupThreadIndex: true,
          threadReadSignature: `r:${i}`,
          threads: [makeRow(id100, `Head 100 burst ${i}`, '100')],
        });
        await act(async () => {
          for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
          await vi.advanceTimersByTimeAsync(500);
        });
      }
      expect(headCall).toBe(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(headCall).toBe(3);
      expect(within(panel).getByText('Fresh 130')).toBeTruthy();
      expect(within(panel).queryByText('Old 61')).toBeNull();
    } finally {
      vi.useRealTimers();
    }

    fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
    await within(panel).findByText('Gap 110');
    expect(calls.some(call => call.before === '111')).toBe(true);
  });

  it('ignores an obsolete Load more response that settles after a gap reset started a new page', async () => {
    const id100 = '80000000-0000-4000-8000-000000000091';
    const id81 = '80000000-0000-4000-8000-000000000092';
    const id130 = '80000000-0000-4000-8000-000000000093';
    const id111 = '80000000-0000-4000-8000-000000000094';
    const id110 = '80000000-0000-4000-8000-000000000095';
    const id61 = '80000000-0000-4000-8000-000000000096';
    const now = Date.now();
    const makeRow = (id: string, title: string, seq: string) => ({
      rootId: id,
      rootAuthorName: 'Alice',
      rootAuthorBotId: null,
      rootText: title,
      rootCreatedAt: now - 60_000,
      replyCount: 2,
      following: true,
      participated: true,
      mentionedMe: false,
      unread: { count: 0, mentioned: false },
      lastReplySeq: seq,
      lastReply: { authorName: 'Alice', text: `reply ${seq}`, createdAt: now - 1_000 },
    });

    let resolveStaleLoadMore!: (value: unknown) => void;
    let resolveFreshLoadMore!: (value: unknown) => void;
    let headCall = 0;
    const listThreads = vi.fn().mockImplementation((input: Record<string, unknown>) => {
      if (input.before === '81') return new Promise(resolve => { resolveStaleLoadMore = resolve; });
      if (input.before === '111') return new Promise(resolve => { resolveFreshLoadMore = resolve; });
      headCall += 1;
      if (headCall === 1) {
        return Promise.resolve({
          ok: true,
          threads: [makeRow(id100, 'Head 100', '100'), makeRow(id81, 'Tail 81', '81')],
          hasMore: true,
          nextBefore: '81',
        });
      }
      return Promise.resolve({
        ok: true,
        threads: [makeRow(id130, 'Fresh 130', '130'), makeRow(id111, 'Fresh 111', '111')],
        hasMore: true,
        nextBefore: '111',
      });
    });
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });

    let currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threads: [makeRow(id100, 'Head 100', '100')],
    });
    mocks.getBotGroup.mockImplementation(async () => ({ ok: true, group: currentGroup }));

    renderView();
    fireEvent.click(await screen.findByTestId('bot-group-threads-button'));
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('Tail 81');

    fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
    await waitFor(() => expect(resolveStaleLoadMore).toBeTypeOf('function'));

    vi.useFakeTimers();
    try {
      currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadReadSignature: 'r:gap',
        threads: [makeRow(id130, 'Fresh 130', '130')],
      });
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(within(panel).getByText('Fresh 111')).toBeTruthy();

      fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
      expect(resolveFreshLoadMore).toBeTypeOf('function');

      await act(async () => {
        resolveStaleLoadMore({
          ok: true,
          threads: [makeRow(id61, 'Stale 61', '61')],
          hasMore: true,
          nextBefore: '61',
        });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(panel).queryByText('Stale 61')).toBeNull();

      await act(async () => {
        resolveFreshLoadMore({
          ok: true,
          threads: [makeRow(id110, 'Intervening 110', '110')],
          hasMore: false,
          nextBefore: null,
        });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(panel).getByText('Intervening 110')).toBeTruthy();
      expect(within(panel).queryByText('Stale 61')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes server-indexed PR refs on in-place reply edits and updates versioned follow pageCache across scopes', async () => {
    const editedId = '80000000-0000-4000-8000-0000000000a1';
    const histId = '80000000-0000-4000-8000-0000000000a2';
    const now = Date.now();
    const pr10 = { kind: 'pr' as const, provider: 'github' as const, host: 'github.com', owner: 'makecindy', repo: 'cindy', number: 10, url: 'https://github.com/makecindy/cindy/pull/10' };
    const pr20 = { kind: 'pr' as const, provider: 'github' as const, host: 'github.com', owner: 'makecindy', repo: 'cindy', number: 20, url: 'https://github.com/makecindy/cindy/pull/20' };
    const makeEditedRow = (pr: typeof pr10, text: string) => ({
      rootId: editedId,
      rootAuthorName: 'Alice',
      rootAuthorBotId: null,
      rootText: 'Release checklist',
      rootCreatedAt: now - 60_000,
      replyCount: 1,
      following: false,
      participated: true,
      mentionedMe: false,
      unread: { count: 0, mentioned: false },
      refs: [pr],
      lastReplySeq: '20',
      lastReply: { authorName: 'Bob', text, createdAt: now - 5_000 },
    });
    const histFollowed = {
      rootId: histId,
      rootAuthorName: 'Carol',
      rootAuthorBotId: null,
      rootText: 'Historical followed thread',
      rootCreatedAt: now - 120_000,
      replyCount: 3,
      following: true,
      participated: false,
      mentionedMe: false,
      unread: { count: 0, mentioned: false },
      lastReplySeq: '5',
      lastReply: { authorName: 'Carol', text: 'Old note', createdAt: now - 10_000 },
    };

    let prRef = pr10;
    let replyText = 'Check https://github.com/makecindy/cindy/pull/10';
    let failNextQuery = false;
    const listThreads = vi.fn().mockImplementation((input: Record<string, unknown>) => {
      if (failNextQuery) return Promise.resolve({ ok: false, errorCode: 'NETWORK_ERROR' });
      const rows = [makeEditedRow(prRef, replyText), histFollowed];
      return Promise.resolve({ ok: true, threads: rows, hasMore: false, nextBefore: null, scope: input.scope });
    });
    const followThread = vi.fn().mockResolvedValue({ ok: true, following: false });
    const getPrStatuses = vi.fn().mockResolvedValue([]);
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, {
      listThreads,
      followThread,
    });
    (window.electronAPI as unknown as { gitContext?: { getPrStatuses?: unknown } }).gitContext = { getPrStatuses };

    let currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      historyRevision: 'rev-follow-cache',
      threads: [makeEditedRow(pr10, replyText)],
    });
    mocks.getBotGroup.mockImplementation(async () => ({ ok: true, group: currentGroup }));

    renderView();
    fireEvent.click(await screen.findByTestId('bot-group-threads-button'));
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('#10');
    expect(panel.querySelector('[data-thread-ref-number="10"]')).toBeTruthy();

    fireEvent.click(within(panel).getByRole('tab', { name: 'bots.groupChat.server.thread.filterAll' }));
    await waitFor(() => expect(listThreads).toHaveBeenCalledWith({ groupId: 'g1', scope: 'all', limit: 20 }));
    fireEvent.click(within(panel).getByRole('tab', { name: 'bots.groupChat.server.thread.filterMine' }));
    await waitFor(() => expect(within(panel).getByText('Historical followed thread')).toBeTruthy());

    vi.useFakeTimers();
    try {
      prRef = pr20;
      replyText = 'Check https://github.com/makecindy/cindy/pull/20';
      currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        historyRevision: 'rev-follow-cache',
        threads: [makeEditedRow(pr20, replyText)],
      });
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(panel.querySelector('[data-thread-ref-number="20"]')).toBeTruthy();
      expect(panel.querySelector('[data-thread-ref-number="10"]')).toBeNull();
      expect(getPrStatuses).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ prNumber: 20 })]));
    } finally {
      vi.useRealTimers();
    }

    const followBtn = within(panel).getByRole('button', { name: 'bots.groupChat.server.thread.following' });
    fireEvent.click(followBtn);
    await waitFor(() => expect(followThread).toHaveBeenCalledWith({ groupId: 'g1', rootId: histId, following: false }));
    await waitFor(() => expect(within(panel).queryByText('Historical followed thread')).toBeNull());

    failNextQuery = true;
    fireEvent.click(screen.getByTestId('bot-group-threads-button'));
    await waitFor(() => expect(screen.queryByTestId('bot-group-thread-list-panel')).toBeNull());

    fireEvent.click(screen.getByTestId('bot-group-threads-button'));
    const reopened = await screen.findByTestId('bot-group-thread-list-panel');
    await waitFor(() => expect(within(reopened).getByText('Release checklist')).toBeTruthy());
    expect(within(reopened).queryByText('Historical followed thread')).toBeNull();

    fireEvent.click(within(reopened).getByRole('tab', { name: 'bots.groupChat.server.thread.filterAll' }));
    await within(reopened).findByText('Historical followed thread');
    expect(within(reopened).queryByRole('button', { name: 'bots.groupChat.server.thread.following' })).toBeNull();
  });

  it('reconciles cross-device read clears and unfollows on paginated page-2 threads via threadReadSignature', async () => {
    const idHead = '80000000-0000-4000-8000-0000000000b1';
    const idPage2 = '80000000-0000-4000-8000-0000000000b2';
    const idPage2Follow = '80000000-0000-4000-8000-0000000000b3';
    const now = Date.now();
    const headRow = {
      rootId: idHead,
      rootAuthorName: 'Alice',
      rootAuthorBotId: null,
      rootText: 'Page 1 topic',
      rootCreatedAt: now - 60_000,
      replyCount: 1,
      following: true,
      participated: true,
      mentionedMe: false,
      unread: { count: 0, mentioned: false },
      lastReplySeq: '100',
      lastReply: { authorName: 'Alice', text: 'Latest head', createdAt: now - 1_000 },
    };
    const page2UnreadRow = {
      rootId: idPage2,
      rootAuthorName: 'Bob',
      rootAuthorBotId: null,
      rootText: 'Page 2 unread topic',
      rootCreatedAt: now - 120_000,
      replyCount: 2,
      following: true,
      participated: true,
      mentionedMe: true,
      unread: { count: 2, mentioned: true, latest: 50 },
      lastReplySeq: '50',
      lastReply: { authorName: 'Bob', text: 'Old unread reply', createdAt: now - 30_000 },
    };
    const page2FollowOnlyRow = {
      rootId: idPage2Follow,
      rootAuthorName: 'Carol',
      rootAuthorBotId: null,
      rootText: 'Page 2 followed-only topic',
      rootCreatedAt: now - 130_000,
      replyCount: 2,
      following: true,
      participated: false,
      mentionedMe: false,
      unread: { count: 1, mentioned: false, latest: 45 },
      lastReplySeq: '45',
      lastReply: { authorName: 'Carol', text: 'Followed reply', createdAt: now - 40_000 },
    };
    const listThreads = vi.fn().mockImplementation((input: Record<string, unknown>) => {
      if (input.before === '100') {
        return Promise.resolve({ ok: true, threads: [page2UnreadRow, page2FollowOnlyRow], hasMore: false, nextBefore: null });
      }
      return Promise.resolve({ ok: true, threads: [headRow], hasMore: true, nextBefore: '100' });
    });
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });

    let currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threadReadSignature: `${idPage2}:40:1|${idPage2Follow}:40:1`,
      threads: [headRow],
    });
    mocks.getBotGroup.mockImplementation(async () => ({ ok: true, group: currentGroup }));

    renderView();
    fireEvent.click(await screen.findByTestId('bot-group-threads-button'));
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('Page 1 topic');

    fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
    await within(panel).findByText('Page 2 unread topic');
    expect(within(panel).getByText('Page 2 followed-only topic')).toBeTruthy();
    expect(panel.querySelector('[data-thread-index-unread="2"]')).toBeTruthy();

    vi.useFakeTimers();
    try {
      currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadReadSignature: `${idPage2}:50:1|${idPage2Follow}:40:0`,
        threads: [headRow],
      });
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(within(panel).getByText('Page 2 unread topic')).toBeTruthy();
      expect(within(panel).queryByText('Page 2 followed-only topic')).toBeNull();
      expect(panel.querySelector('[data-thread-index-unread]')).toBeNull();

      const idNewHistFollow = '80000000-0000-4000-8000-0000000000b4';
      const newHistFollowRow = {
        rootId: idNewHistFollow,
        rootAuthorName: 'Dave',
        rootAuthorBotId: null,
        rootText: 'Newly followed historical topic',
        rootCreatedAt: now - 110_000,
        replyCount: 2,
        following: true,
        participated: false,
        mentionedMe: false,
        unread: { count: 0, mentioned: false },
        lastReplySeq: '70',
        lastReply: { authorName: 'Dave', text: 'Historical reply', createdAt: now - 20_000 },
      };
      listThreads.mockImplementation((input: Record<string, unknown>) => {
        if (input.before === '100') {
          return Promise.resolve({ ok: true, threads: [newHistFollowRow, page2UnreadRow], hasMore: false, nextBefore: null });
        }
        return Promise.resolve({ ok: true, threads: [headRow], hasMore: true, nextBefore: '100' });
      });
      currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadReadSignature: `${idPage2}:50:1|${idPage2Follow}:40:0|${idNewHistFollow}:70:1`,
        threads: [headRow],
      });
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      const loadMoreBtn = within(panel).getByTestId('bot-group-thread-load-more');
      await act(async () => {
        fireEvent.click(loadMoreBtn);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(panel).getByText('Newly followed historical topic')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets active search pagination on live updates and defers desktop queries while the window is hidden', async () => {
    const idHead = '80000000-0000-4000-8000-0000000000d1';
    const idOld = '80000000-0000-4000-8000-0000000000d2';
    const idEdited = '80000000-0000-4000-8000-0000000000d3';
    const idHotfix = '80000000-0000-4000-8000-0000000000d4';
    const now = Date.now();
    const makeRow = (id: string, title: string, seq: string, lastText = 'reply') => ({
      rootId: id,
      rootAuthorName: 'Alice',
      rootAuthorBotId: 'alice',
      rootText: title,
      rootCreatedAt: now - 10_000,
      replyCount: 1,
      following: true,
      participated: true,
      mentionedMe: false,
      unread: { count: 0, mentioned: false },
      lastReplySeq: seq,
      lastReply: { authorName: 'Alice', text: lastText, createdAt: now - 1_000 },
    });

    const headRow = makeRow(idHead, 'Release head match', '100', 'release note v1');
    const oldRow = makeRow(idOld, 'Release old match', '50', 'old release');
    const editedRow = makeRow(idEdited, 'Release newly edited match', '70', 'edited to match release');

    const hiddenListeners = new Set<(hidden: boolean) => void>();
    const prevOnWindowHiddenChange = (window.electronAPI as unknown as Record<string, unknown>).onWindowHiddenChange;
    (window.electronAPI as unknown as Record<string, unknown>).onWindowHiddenChange = (cb: (hidden: boolean) => void) => {
      hiddenListeners.add(cb);
      return () => { hiddenListeners.delete(cb); };
    };

    try {
      let includeEdited = false;
      const listThreads = vi.fn().mockImplementation((input: Record<string, unknown>) => {
        if (input.query === 'release') {
          if (input.before === '100') {
            return Promise.resolve({
              ok: true,
              threads: includeEdited ? [editedRow, oldRow] : [oldRow],
              hasMore: false,
              nextBefore: null,
            });
          }
          return Promise.resolve({ ok: true, threads: [headRow], hasMore: true, nextBefore: '100' });
        }
        if (input.query === 'hotfix') {
          return Promise.resolve({ ok: true, threads: [makeRow(idHotfix, 'Hotfix match', '101')], hasMore: false, nextBefore: null });
        }
        return Promise.resolve({ ok: true, threads: [headRow], hasMore: false, nextBefore: null });
      });
      Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });

      let currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        historyRevision: 'rev-1',
        threads: [headRow],
      });
      mocks.getBotGroup.mockImplementation(() => Promise.resolve({ ok: true, group: currentGroup }));

      renderView();
      fireEvent.click(await screen.findByTestId('bot-group-threads-button'));
      const panel = await screen.findByTestId('bot-group-thread-list-panel');
      await within(panel).findByText('Release head match');

      vi.useFakeTimers();
      try {
        const searchInput = within(panel).getByTestId('bot-group-thread-search');
        await act(async () => {
          fireEvent.change(searchInput, { target: { value: 'release' } });
          await vi.advanceTimersByTimeAsync(250);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        const loadMore1 = within(panel).getByTestId('bot-group-thread-load-more');
        await act(async () => {
          fireEvent.click(loadMore1);
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(within(panel).getByText('Release old match')).toBeTruthy();
        expect(within(panel).queryByTestId('bot-group-thread-load-more')).toBeNull();

        includeEdited = true;
        currentGroup = detail({
          serverBacked: true,
          supportsGroupThreadIndex: true,
          historyRevision: 'rev-1',
          threads: [makeRow(idHead, 'Release head match', '100', 'release note v2')],
        });
        await act(async () => {
          for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
          await vi.advanceTimersByTimeAsync(250);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250);
        });
        const loadMore2 = within(panel).getByTestId('bot-group-thread-load-more');
        await act(async () => {
          fireEvent.click(loadMore2);
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(within(panel).getByText('Release newly edited match')).toBeTruthy();

        const callsBeforeHidden = listThreads.mock.calls.length;
        await act(async () => {
          fireEvent.change(searchInput, { target: { value: 'hotfix' } });
          for (const cb of hiddenListeners) cb(true);
        });
        currentGroup = detail({
          serverBacked: true,
          supportsGroupThreadIndex: true,
          historyRevision: 'rev-2',
          threads: [headRow],
        });
        await act(async () => {
          for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
          await vi.advanceTimersByTimeAsync(500);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
        expect(listThreads.mock.calls.length).toBe(callsBeforeHidden);

        await act(async () => {
          for (const cb of hiddenListeners) cb(false);
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(listThreads.mock.calls.length).toBe(callsBeforeHidden + 1);
        expect(listThreads).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'hotfix' }));
        expect(within(panel).getByText('Hotfix match')).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      (window.electronAPI as unknown as Record<string, unknown>).onWindowHiddenChange = prevOnWindowHiddenChange;
    }
  });

  it('preserves earlier unread thread mentions after single-mention read and caps automatic 429 live retries', async () => {
    const idMention = '80000000-0000-4000-8000-0000000000e1';
    const now = Date.now();
    const serverMentionRow = {
      rootId: idMention,
      rootAuthorName: 'Alice',
      rootAuthorBotId: 'alice',
      rootText: 'Unfollowed multi-mention topic',
      rootCreatedAt: now - 10_000,
      replyCount: 3,
      following: false,
      participated: false,
      mentionedMe: true,
      lastMention: { messageId: 'm-latest-mention', authorName: 'Alice', text: '@Me latest', createdAt: now - 2_000 },
      unread: { count: 1, mentioned: true, latest: 50 },
      lastReplySeq: '50',
      lastReply: { authorName: 'Alice', text: '@Me latest', createdAt: now - 2_000 },
    };
    const liveRowWithoutOlderMention = {
      ...serverMentionRow,
      unread: { count: 0, mentioned: false },
    };

    let rateLimitMode = false;
    const listThreads = vi.fn().mockImplementation(() => {
      if (rateLimitMode) {
        return Promise.resolve({ ok: false, errorCode: 'RATE_LIMITED', retryAt: Date.now() + 60_000 });
      }
      return Promise.resolve({ ok: true, threads: [serverMentionRow], hasMore: false, nextBefore: null });
    });
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });

    let currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threadReadSignature: '#m-latest-mention',
      threads: [liveRowWithoutOlderMention],
    });
    mocks.getBotGroup.mockImplementation(() => Promise.resolve({ ok: true, group: currentGroup }));

    renderView();
    fireEvent.click(await screen.findByTestId('bot-group-threads-button'));
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('Unfollowed multi-mention topic');
    expect(panel.textContent).not.toContain('@Me latest');

    expect(within(panel).getByText('bots.groupChat.server.thread.mentionedYou')).toBeTruthy();
    expect(panel.querySelector('[data-thread-index-unread="1"]')).toBeTruthy();

    vi.useFakeTimers();
    try {
      rateLimitMode = true;
      const callsBefore429 = listThreads.mock.calls.length;
      currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadReadSignature: '#m-latest-mention',
        threads: [{ ...liveRowWithoutOlderMention, replyCount: 4 }],
      });
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
      }
      expect(listThreads.mock.calls.length).toBe(callsBefore429 + 3);

      rateLimitMode = false;
      currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadReadSignature: '#m-latest-mention',
        threads: [{ ...liveRowWithoutOlderMention, replyCount: 5 }],
      });
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(listThreads.mock.calls.length).toBe(callsBefore429 + 4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores stale desktop followThread acknowledgement when threadReadSignature advanced while in flight', async () => {
    const idRace = '80000000-0000-4000-8000-0000000000f1';
    const now = Date.now();
    const baseRow = {
      rootId: idRace,
      rootAuthorName: 'Alice',
      rootAuthorBotId: 'alice',
      rootText: 'Follow race topic',
      rootCreatedAt: now - 10_000,
      replyCount: 1,
      following: false,
      participated: true,
      mentionedMe: false,
      unread: { count: 0, mentioned: false },
      lastReplySeq: '50',
      lastReply: { authorName: 'Alice', text: 'Reply', createdAt: now - 2_000 },
    };
    let resolveFollow!: (value: { ok: true; following: boolean }) => void;
    const followThread = vi.fn().mockImplementation(() => new Promise(resolve => { resolveFollow = resolve; }));
    const listThreads = vi.fn().mockResolvedValue({ ok: true, threads: [baseRow], hasMore: false, nextBefore: null });
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, {
      listThreads,
      followThread,
    });

    let currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threadReadSignature: `${idRace}:40:0`,
      threads: [baseRow],
    });
    mocks.getBotGroup.mockImplementation(() => Promise.resolve({ ok: true, group: currentGroup }));

    renderView();
    fireEvent.click(await screen.findByTestId('bot-group-threads-button'));
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('Follow race topic');

    const followBtn = within(panel).getByRole('button', { name: 'bots.groupChat.server.thread.follow' });
    fireEvent.click(followBtn);
    await waitFor(() => expect(followThread).toHaveBeenCalledWith({ groupId: 'g1', rootId: idRace, following: true }));

    currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threadReadSignature: `${idRace}:50:0`,
      threads: [baseRow],
    });
    await act(async () => {
      for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
    });

    await act(async () => {
      resolveFollow({ ok: true, following: true });
      await Promise.resolve();
    });
    const updatedBtn = within(panel).getByRole('button', { name: 'bots.groupChat.server.thread.follow' });
    expect(updatedBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('refreshes active search on out-of-window threadMutationSignature changes and evicts deleted paginated roots', async () => {
    const idHead = '80000000-0000-4000-8000-0000000000g1';
    const idTailDelete = '80000000-0000-4000-8000-0000000000g2';
    const idOutOfWindowMatch = '80000000-0000-4000-8000-0000000000g3';
    const now = Date.now();
    const makeRow = (id: string, title: string, seq: string) => ({
      rootId: id,
      rootAuthorName: 'Alice',
      rootAuthorBotId: 'alice',
      rootText: title,
      rootCreatedAt: now - 10_000,
      replyCount: 1,
      following: true,
      participated: true,
      mentionedMe: false,
      unread: { count: 0, mentioned: false },
      lastReplySeq: seq,
      lastReply: { authorName: 'Alice', text: 'Reply', createdAt: now - 1_000 },
    });
    const headRow = makeRow(idHead, 'Head topic', '100');
    const tailDeleteRow = makeRow(idTailDelete, 'Historical deleted tail topic', '50');
    const histMatchRow = makeRow(idOutOfWindowMatch, 'Release out-of-window match', '40');

    let histMatchReady = false;
    const listThreads = vi.fn().mockImplementation((input: Record<string, unknown>) => {
      if (input.query === 'release') {
        return Promise.resolve({
          ok: true,
          threads: histMatchReady ? [histMatchRow] : [],
          hasMore: false,
          nextBefore: null,
        });
      }
      if (input.before === '100') {
        return Promise.resolve({ ok: true, threads: [tailDeleteRow], hasMore: false, nextBefore: null });
      }
      return Promise.resolve({ ok: true, threads: [headRow], hasMore: true, nextBefore: '100' });
    });
    Object.assign((window.electronAPI as unknown as { maker: { chatServer: Record<string, unknown> } }).maker.chatServer, { listThreads });

    let currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threads: [headRow],
    });
    mocks.getBotGroup.mockImplementation(() => Promise.resolve({ ok: true, group: currentGroup }));

    renderView();
    fireEvent.click(await screen.findByTestId('bot-group-threads-button'));
    const panel = await screen.findByTestId('bot-group-thread-list-panel');
    await within(panel).findByText('Head topic');

    fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
    await within(panel).findByText('Historical deleted tail topic');
    currentGroup = detail({
      serverBacked: true,
      supportsGroupThreadIndex: true,
      threadMutationSignature: `101#${idTailDelete}`,
      threads: [headRow],
    });
    await act(async () => {
      for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
    });
    await waitFor(() => expect(within(panel).queryByText('Historical deleted tail topic')).toBeNull());

    vi.useFakeTimers();
    try {
      const searchInput = within(panel).getByTestId('bot-group-thread-search');
      await act(async () => {
        fireEvent.change(searchInput, { target: { value: 'release' } });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(panel).queryByText('Release out-of-window match')).toBeNull();

      histMatchReady = true;
      currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadMutationSignature: `102#${idTailDelete}`,
        threads: [headRow],
      });
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(within(panel).getByText('Release out-of-window match')).toBeTruthy();

      await act(async () => {
        fireEvent.change(searchInput, { target: { value: '' } });
        await vi.advanceTimersByTimeAsync(50);
      });
      let replyMentionCleared = false;
      const tailMentionRow = {
        ...makeRow(idOutOfWindowMatch, 'Historical tail mention topic', '45'),
        following: false,
        mentionedMe: true,
        unread: { count: 1, mentioned: true, latest: 45 },
      };
      listThreads.mockImplementation((input: Record<string, unknown>) => {
        if (input.before === '100') {
          return Promise.resolve({
            ok: true,
            threads: [replyMentionCleared ? { ...tailMentionRow, unread: { count: 0, mentioned: false } } : tailMentionRow],
            hasMore: false,
            nextBefore: null,
          });
        }
        return Promise.resolve({ ok: true, threads: [headRow], hasMore: true, nextBefore: '100' });
      });
      await act(async () => {
        fireEvent.click(within(panel).getByTestId('bot-group-thread-load-more'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(panel).getByText('Historical tail mention topic')).toBeTruthy();
      expect(panel.querySelector('[data-thread-index-unread="1"]')).toBeTruthy();
      expect(within(panel).queryByTestId('bot-group-thread-load-more')).toBeNull();

      replyMentionCleared = true;
      currentGroup = detail({
        serverBacked: true,
        supportsGroupThreadIndex: true,
        threadMutationSignature: `105:105#${idTailDelete}`,
        threads: [headRow],
      });
      await act(async () => {
        for (const push of mocks.pushes) push({ groupId: 'g1', change: 'messages' });
        await vi.advanceTimersByTimeAsync(250);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      const reloadPage2 = within(panel).getByTestId('bot-group-thread-load-more');
      await act(async () => {
        fireEvent.click(reloadPage2);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(panel).getByText('Historical tail mention topic')).toBeTruthy();
      expect(panel.querySelector('[data-thread-index-unread="1"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates attachments and edited messages in the separate reading window without pulling the tail floor backward', async () => {
    const rev = 'rev-reading-updates';
    const loadingInFlight = {
      id: 'att-inflight', name: 'inflight.png', category: 'file' as const,
      mimeType: '', size: 0, url: null, path: null, state: 'loading' as const,
    };
    const readyInFlight = {
      id: 'att-inflight', name: 'inflight.png', category: 'image' as const,
      mimeType: 'image/png', size: 12, url: 'cindy-media://blobs/inflight.png', path: null,
    };
    const loadingLive = {
      id: 'att-live', name: 'live.png', category: 'file' as const,
      mimeType: '', size: 0, url: null, path: null, state: 'loading' as const,
    };
    const readyLive = {
      id: 'att-live', name: 'live.png', category: 'image' as const,
      mimeType: 'image/png', size: 12, url: 'cindy-media://blobs/live.png', path: null,
    };
    const latestGroup = detail({
      serverBacked: true,
      historyRevision: rev,
      readSequence: '200',
      hasMoreBefore: true,
      pageOldestSequence: 1101,
      messages: [msg({ id: 'm1101', sequence: 1101, content: 'Latest 1101' }), msg({ id: 'm1200', sequence: 1200, content: 'Latest 1200' })],
    });
    let resolveForward!: (value: { ok: true; group: BotGroupDetail }) => void;
    mocks.getBotGroup.mockImplementation((_groupId: string, options?: { cacheOnly?: boolean; afterSequence?: string }) => {
      if (options?.cacheOnly) return Promise.resolve({ ok: false, errorCode: 'NOT_FOUND' });
      if (options?.afterSequence === '200') {
        return new Promise(resolve => { resolveForward = resolve; });
      }
      return Promise.resolve({ ok: true, group: latestGroup });
    });

    renderView();
    await waitFor(() => expect(resolveForward).toBeTypeOf('function'));

    await act(async () => {
      for (const push of mocks.pushes) {
        push({ groupId: 'g1', change: 'attachments', attachments: [readyInFlight] });
        push({
          groupId: 'g1',
          change: 'messages',
          historyRevision: rev,
          messages: [msg({ id: 'm202', sequence: 202, content: 'Edited in flight' })],
        });
      }
    });

    await act(async () => {
      resolveForward({
        ok: true,
        group: detail({
          serverBacked: true,
          historyRevision: rev,
          hasMoreBefore: true,
          forwardCursor: '250',
          messages: [
            msg({ id: 'm201', sequence: 201, content: 'Original 201', attachments: [loadingInFlight, loadingLive] }),
            msg({ id: 'm202', sequence: 202, content: 'Stale 202' }),
          ],
        }),
      });
    });

    await waitFor(() => expect(document.querySelector('img[src="cindy-media://blobs/inflight.png"]')).toBeTruthy());
    expect(screen.getByText('Edited in flight')).toBeTruthy();
    expect(screen.queryByText('Latest 1101')).toBeNull();

    await act(async () => {
      for (const push of mocks.pushes) {
        push({ groupId: 'g1', change: 'attachments', attachments: [readyLive] });
        push({
          groupId: 'g1',
          change: 'messages',
          historyRevision: rev,
          messages: [msg({ id: 'm201', sequence: 201, content: 'Edited live 201', attachments: [readyInFlight, readyLive] })],
        });
      }
    });

    await waitFor(() => expect(document.querySelector('img[src="cindy-media://blobs/live.png"]')).toBeTruthy());
    expect(screen.getByText('Edited live 201')).toBeTruthy();
    expect(screen.queryByText('Latest 1101')).toBeNull();
  });

  describe('when the unread window cannot be read', () => {
    type ForwardReply = { ok: true; group: BotGroupDetail } | { ok: false; errorCode: string; message: string };
    const failure = (errorCode: string): ForwardReply => ({ ok: false, errorCode, message: '' });
    const latest = (overrides: Partial<BotGroupDetail> = {}) => detail({
      serverBacked: true, historyRevision: 'rev-a', readSequence: '200', hasMoreBefore: true, pageOldestSequence: 1101,
      serverUnread: { count: 900, mentioned: false },
      messages: [msg({ id: 'm1101', sequence: 1101, content: 'Latest 1101' }), msg({ id: 'm1200', sequence: 1200, content: 'Latest 1200' })],
      ...overrides,
    });
    const forwardPage = (overrides: Partial<BotGroupDetail> = {}): ForwardReply => ({ ok: true, group: latest({
      forwardCursor: '250', messages: [msg({ id: 'm201', sequence: 201, content: 'First unread 201' })], ...overrides,
    }) });
    const setup = (forward: () => ForwardReply | Promise<ForwardReply>, live: () => ForwardReply = () => ({ ok: true, group: latest() })) => {
      mocks.cachedGroup = latest({ serverUnread: { count: 0, mentioned: false } });
      mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { afterSequence?: string; beforeSequence?: number }) => {
        if (options?.afterSequence !== undefined) return forward();
        if (options?.beforeSequence !== undefined) return { ok: true, group: latest({ hasMoreBefore: false, pageOldestSequence: undefined,
          messages: [msg({ id: 'm1100', sequence: 1100, content: 'Earlier 1100' })] }) };
        return live();
      });
    };
    const forwardCalls = () => mocks.getBotGroup.mock.calls.filter(call => (call[1] as { afterSequence?: string } | undefined)?.afterSequence !== undefined).length;
    const settle = () => act(async () => { await Promise.resolve(); });
    const invokeError = (cause: Error) => new Error(`Error invoking remote method 'maker:bot-group:get': ${String(cause)}`);
    const ipcFailure = (code: IpcErrorCode) => invokeError(createIpcError(code, 'Host did not answer in time'));

    it('keeps the verified latest messages and earlier history reachable, then opens the unread window on retry', async () => {
      let forward = failure('CHAT_UNAVAILABLE');
      setup(() => forward);
      renderView();
      const retry = await screen.findByRole('button', { name: 'bots.retry' });
      expect(screen.getByText('Latest 1101')).toBeTruthy();
      expect(screen.getByText('Latest 1200')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
      expect(await screen.findByText('Earlier 1100')).toBeTruthy();
      forward = forwardPage();
      fireEvent.click(retry);
      expect(await screen.findByText('First unread 201')).toBeTruthy();
      expect(screen.queryByText('Latest 1101')).toBeNull();
    });

    it('reloads the group when the unread page belongs to a newer history', async () => {
      let revision = 'rev-a';
      setup(() => { revision = 'rev-b'; return forwardPage({ historyRevision: 'rev-b' }); },
        () => ({ ok: true, group: latest({ historyRevision: revision }) }));
      renderView();
      expect(await screen.findByText('First unread 201')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
    });

    it('stops reloading and hides old messages when the history keeps changing', async () => {
      let revision = 0;
      setup(() => forwardPage({ historyRevision: `rev-${++revision}` }),
        () => ({ ok: true, group: latest({ historyRevision: `rev-${revision}` }) }));
      renderView();
      expect(await screen.findByRole('button', { name: 'bots.retry' })).toBeTruthy();
      const calls = forwardCalls();
      await settle();
      expect(forwardCalls()).toBe(calls);
      expect(calls).toBeLessThanOrEqual(3);
      expect(screen.queryByText('Latest 1101')).toBeNull();
    });

    it.each(['PERMISSION_DENIED', 'NOT_FOUND'])('does not fall back to old messages after %s and confirms access again', async code => {
      let denied = false;
      let finish!: (reply: ForwardReply) => void;
      mocks.cachedGroup = latest({ serverUnread: { count: 0, mentioned: false } });
      mocks.getBotGroup.mockImplementation((_groupId: string, options?: { afterSequence?: string }) => {
        if (options?.afterSequence !== undefined) { denied = true; return Promise.resolve(failure(code)); }
        if (denied) return new Promise(resolve => { finish = resolve; });
        return Promise.resolve({ ok: true, group: latest() });
      });
      renderView();
      await waitFor(() => expect(finish).toBeTypeOf('function'));
      expect(screen.queryByText('Latest 1101')).toBeNull();
      await act(async () => finish(failure(code)));
      expect(screen.queryByTestId('bot-group-timeline')).toBeNull();
      expect(screen.queryByText('Latest 1200')).toBeNull();
    });

    it.each(['NOT_FOUND', 'OWNER_CHANGED', 'UNCLASSIFIED'])('keeps the tail hidden after a rejected read (%s)', async code => {
      let unavailable = false;
      setup(() => {
        if (!unavailable) return failure('REQUEST_TIMEOUT');
        throw new Error(code);
      });
      renderView();
      const retry = await screen.findByRole('button', { name: 'bots.retry' });
      expect(screen.getByText('Latest 1101')).toBeTruthy();
      unavailable = true;
      await act(async () => { fireEvent.click(retry); });
      expect(forwardCalls()).toBe(2);
      expect(screen.queryByText('Latest 1101')).toBeNull();
      expect(screen.queryByText('Latest 1200')).toBeNull();
    });

    it.each([
      ['invoke', () => ipcFailure('CONNECTION_TIMEOUT')],
      ['coded', () => createIpcError('CONNECTION_TIMEOUT', 'Host did not answer in time')],
    ] as const)('keeps the verified latest messages across Host read timeouts (%s)', async (_shape, timeout) => {
      let page: ForwardReply | null = null;
      setup(() => { if (page) return page; throw timeout(); });
      renderView();
      const retry = await screen.findByRole('button', { name: 'bots.retry' });
      expect(screen.getByText('Latest 1101')).toBeTruthy();
      await act(async () => { fireEvent.click(retry); });
      expect(forwardCalls()).toBe(2);
      expect(screen.getByText('Latest 1200')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
      expect(await screen.findByText('Earlier 1100')).toBeTruthy();
      page = forwardPage();
      fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
      expect(await screen.findByText('First unread 201')).toBeTruthy();
      expect(screen.queryByText('Latest 1101')).toBeNull();
    });

    it.each([
      ['plain copy', () => new Error('Host did not answer in time')],
      ['bare code', () => new Error('CONNECTION_TIMEOUT')],
      ['bracketed copy without a code', () => new Error('[CONNECTION_TIMEOUT] Host did not answer in time')],
      ['quoted envelope', () => invokeError(new Error('Import log: Error: [CONNECTION_TIMEOUT] Host did not answer in time'))],
      ['other error type', () => invokeError(new TypeError('[CONNECTION_TIMEOUT] Host did not answer in time'))],
      ['other channel', () => new Error("Error invoking remote method 'companion-import': Error: [CONNECTION_TIMEOUT] timed out")],
      ['longer code', () => invokeError(new Error('[CONNECTION_TIMEOUT_EXTRA] timed out'))],
      ['conflicting code', () => Object.assign(ipcFailure('CONNECTION_TIMEOUT'), { code: 'CONNECTION_FAILED' })],
      ['connection failure', () => ipcFailure('CONNECTION_FAILED')],
      ['unknown result', () => ipcFailure('RESULT_UNKNOWN')],
      ['database timeout', () => ipcFailure('DB_SCAN_TIMEOUT')],
      ['device timeout', () => ipcFailure('DEVICE_LINK_TIMEOUT')],
      ['thrown internal error', () => ipcFailure('INTERNAL')],
    ] as const)('does not mistake another failure for a Host read timeout (%s)', async (_name, build) => {
      let error: Error = build();
      setup(() => { throw error; });
      renderView();
      const retry = await screen.findByRole('button', { name: 'bots.retry' });
      expect(screen.queryByText('Latest 1101')).toBeNull();
      error = ipcFailure('CONNECTION_TIMEOUT');
      await act(async () => { fireEvent.click(retry); });
      expect(forwardCalls()).toBe(2);
      expect(screen.queryByText('Latest 1101')).toBeNull();
      expect(screen.queryByText('Latest 1200')).toBeNull();
    });

    it.each(['group', 'account', 'history'] as const)('ignores a late Host read timeout after switching the %s', async target => {
      let expire!: (error: Error) => void;
      let revision = 'rev-a';
      setup(() => new Promise((_resolve, reject) => { expire = reject; }), () => ({ ok: true, group: latest({ historyRevision: revision }) }));
      const view = renderView();
      await waitFor(() => expect(expire).toBeTypeOf('function'));
      const expireOld = expire;
      const next = latest({ id: target === 'group' ? 'g2' : 'g1', historyRevision: 'rev-next',
        messages: [msg({ id: 'next', sequence: 1101, content: 'Other tail' })] });
      const blocked = vi.fn(() => { throw new Error('UNCLASSIFIED'); });
      mocks.cachedGroup = null;
      mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { afterSequence?: string }) =>
        options?.afterSequence !== undefined ? blocked() : { ok: true, group: next });
      if (target === 'history') {
        revision = 'rev-next';
        await act(async () => mocks.pushes.forEach(cb => cb({ groupId: 'g1', change: 'updated' } as BotGroupChangedPayload)));
      } else {
        if (target === 'group') mocks.groupId = 'g2';
        else mocks.ownerGeneration = { dataOwnerId: 'account-timeout', generation: 2 };
        view.rerender(groupView());
      }
      await waitFor(() => expect(blocked).toHaveBeenCalledTimes(1));
      expect(await screen.findByRole('button', { name: 'bots.retry' })).toBeTruthy();
      await act(async () => expireOld(ipcFailure('CONNECTION_TIMEOUT')));
      await settle();
      expect(blocked).toHaveBeenCalledTimes(1);
      for (const text of ['Other tail', 'Latest 1101', 'Latest 1200']) expect(screen.queryByText(text)).toBeNull();
    });

    it('keeps loaded unread messages when a later page is interrupted', async () => {
      const replies = [forwardPage(), failure('REQUEST_TIMEOUT')];
      setup(() => replies.shift() ?? failure('REQUEST_TIMEOUT'));
      renderView();
      await screen.findByText('First unread 201');
      fireEvent.scroll(screen.getByTestId('bot-group-timeline'));
      expect(await screen.findByRole('button', { name: 'bots.retry' })).toBeTruthy();
      expect(screen.getByText('First unread 201')).toBeTruthy();
      expect(screen.queryByText('Latest 1101')).toBeNull();
    });

    it.each(['group', 'account'] as const)('ignores a late unread failure after switching the %s', async target => {
      let finish!: (reply: ForwardReply) => void;
      setup(() => new Promise(resolve => { finish = resolve; }));
      const view = renderView();
      await waitFor(() => expect(finish).toBeTypeOf('function'));
      const next = detail({ id: target === 'group' ? 'g2' : 'g1', serverBacked: true, historyRevision: 'rev-next',
        messages: [msg({ id: 'next', sequence: 1, content: 'Same name, other history' })] });
      mocks.cachedGroup = null;
      mocks.getBotGroup.mockResolvedValue({ ok: true, group: next });
      view.unmount();
      if (target === 'group') mocks.groupId = 'g2';
      else mocks.ownerGeneration = { dataOwnerId: 'account-b', generation: 2 };
      renderView();
      await screen.findByText('Same name, other history');
      await act(async () => finish(failure('PERMISSION_DENIED')));
      expect(screen.getByText('Same name, other history')).toBeTruthy();
      expect(screen.queryByText('Latest 1101')).toBeNull();
      expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
    });

    describe('after access was refused', () => {
      let forward: () => ForwardReply | Promise<ForwardReply>;
      let live: () => ForwardReply | Promise<ForwardReply>;
      let scope = 0;
      const flush = () => act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
      const liveCalls = () => mocks.getBotGroup.mock.calls.length - forwardCalls();
      const retry = async () => { fireEvent.click(screen.getByRole('button', { name: 'bots.retry' })); await flush(); };
      const push = async (payload: Partial<BotGroupChangedPayload> = {}) => {
        await act(async () => mocks.pushes.forEach(cb => cb({ groupId: 'g1', change: 'updated', ...payload } as BotGroupChangedPayload)));
        await flush();
      };
      const expectHidden = () => {
        for (const text of ['Latest 1101', 'Latest 1200', 'First unread 201']) expect(screen.queryByText(text)).toBeNull();
      };
      const open = async (cached: BotGroupDetail | null = latest({ serverUnread: { count: 0, mentioned: false } })) => {
        mocks.cachedGroup = cached;
        mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { afterSequence?: string }) =>
          options?.afterSequence !== undefined ? forward() : live());
        const view = renderView();
        await flush();
        return view;
      };
      const refuse = async (code = 'PERMISSION_DENIED') => {
        live = () => ({ ok: true, group: latest() });
        forward = () => { live = () => failure('REQUEST_TIMEOUT'); return failure(code); };
        const view = await open();
        expectHidden();
        return view;
      };
      beforeEach(() => { mocks.ownerGeneration = { dataOwnerId: `refused-${++scope}`, generation: 1 }; });

      it.each(['PERMISSION_DENIED', 'NOT_FOUND', 'AUTH_REQUIRED'])('stays hidden when retries time out after %s', async code => {
        await refuse(code);
        forward = () => failure('REQUEST_TIMEOUT');
        await retry();
        expectHidden();
        await retry();
        expectHidden();
      });

      it.each(['PERMISSION_DENIED', 'NOT_FOUND', 'AUTH_REQUIRED'])('hides a visible fallback after timeout, %s and another timeout', async code => {
        live = () => ({ ok: true, group: latest() });
        forward = () => failure('REQUEST_TIMEOUT');
        await open();
        expect(screen.getByText('Latest 1101')).toBeTruthy();
        live = () => failure('REQUEST_TIMEOUT');
        forward = () => failure(code);
        await retry();
        expectHidden();
        forward = () => failure('REQUEST_TIMEOUT');
        await retry();
        expectHidden();
      });

      it.each(['PERMISSION_DENIED', 'NOT_FOUND', 'AUTH_REQUIRED', 'OWNER_CHANGED'] as const)('hides a fallback kept through a Host read timeout after %s and another timeout', async code => {
        live = () => ({ ok: true, group: latest() });
        forward = () => { throw ipcFailure('CONNECTION_TIMEOUT'); };
        await open();
        expect(screen.getByText('Latest 1101')).toBeTruthy();
        live = () => { throw ipcFailure('CONNECTION_TIMEOUT'); };
        forward = () => { if (code === 'AUTH_REQUIRED') return failure(code); throw ipcFailure(code); };
        await retry();
        expectHidden();
        forward = () => { throw ipcFailure('CONNECTION_TIMEOUT'); };
        await retry();
        expectHidden();
        await retry();
        expectHidden();
      });

      it('does not treat an unclassified failure as confirmed access', async () => {
        await refuse();
        forward = () => { throw new Error('UNCLASSIFIED'); };
        await retry();
        forward = () => failure('REQUEST_TIMEOUT');
        await retry();
        expectHidden();
      });

      it('offers no way to the latest messages until access is confirmed', async () => {
        await refuse();
        const calls = mocks.getBotGroup.mock.calls.length;
        for (const button of screen.queryAllByRole('button', { hidden: true })) {
          if (/jumpToBottom|scrollToBottom|newMessages|backToBottom|latest/i.test(`${button.getAttribute('aria-label')} ${button.textContent}`)) fireEvent.click(button);
        }
        await flush();
        expectHidden();
        expect(screen.getByRole('button', { name: 'bots.retry' })).toBeTruthy();
        expect(mocks.getBotGroup.mock.calls.length).toBe(calls);
      });

      it('shows the latest messages once a newly started group read succeeds', async () => {
        live = () => ({ ok: true, group: latest() });
        forward = () => failure('NOT_FOUND');
        await open();
        expect(liveCalls()).toBe(2);
        expect(forwardCalls()).toBe(1);
        expect(screen.getByText('Latest 1101')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'bots.retry' })).toBeTruthy();
      });

      it('opens the unread window when a retry succeeds', async () => {
        await refuse('AUTH_REQUIRED');
        forward = () => forwardPage();
        await retry();
        expect(screen.getByText('First unread 201')).toBeTruthy();
      });

      it('ignores the success of a group read that started before the refusal', async () => {
        const reads: Array<(reply: ForwardReply) => void> = [];
        let refuseNow!: (reply: ForwardReply) => void;
        live = () => ({ ok: true, group: latest() });
        forward = () => new Promise(resolve => { refuseNow = resolve; });
        await open();
        live = () => new Promise(resolve => { reads.push(resolve); });
        await push();
        expect(reads).toHaveLength(1);
        await act(async () => refuseNow(failure('PERMISSION_DENIED')));
        await act(async () => reads[0]!({ ok: true, group: latest() }));
        await flush();
        expectHidden();
        expect(reads).toHaveLength(2);
        await act(async () => reads[1]!({ ok: true, group: latest() }));
        await flush();
        expect(screen.getByText('Latest 1101')).toBeTruthy();
      });

      it('hides loaded unread messages when a later page is refused', async () => {
        live = () => ({ ok: true, group: latest() });
        forward = () => forwardPage();
        await open();
        expect(screen.getByText('First unread 201')).toBeTruthy();
        live = () => failure('REQUEST_TIMEOUT');
        forward = () => failure('PERMISSION_DENIED');
        fireEvent.scroll(screen.getByTestId('bot-group-timeline'));
        await flush();
        expectHidden();
      });

      it('keeps cached messages hidden after leaving and reopening the group', async () => {
        const view = await refuse();
        view.unmount();
        clearBotGroupDetails();
        live = () => failure('REQUEST_TIMEOUT');
        forward = () => failure('REQUEST_TIMEOUT');
        const reopened = await open();
        expectHidden();
        reopened.unmount();
        live = () => ({ ok: true, group: latest() });
        await open();
        expect(screen.getByText('Latest 1101')).toBeTruthy();
      });

      it('keeps a notification entry hidden until a requested group read succeeds', async () => {
        const view = await refuse();
        view.unmount();
        clearBotGroupDetails();
        mocks.locationSearch = '?messageId=11111111-1111-4111-8111-111111111111';
        await open();
        expectHidden();
        const calls = forwardCalls();
        live = () => ({ ok: true, group: latest() });
        fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
        await flush();
        expect(screen.getByText('Latest 1101')).toBeTruthy();
        expect(forwardCalls()).toBe(calls);
      });

      it('keeps a rejected read hidden across later timeouts', async () => {
        live = () => ({ ok: true, group: latest() });
        forward = () => { throw new Error('OWNER_CHANGED'); };
        await open();
        expectHidden();
        forward = () => failure('REQUEST_TIMEOUT');
        await retry();
        expectHidden();
        expect(liveCalls()).toBe(1);
      });

      it.each(['group', 'account', 'history'] as const)('does not hide another %s', async target => {
        const view = await refuse();
        const other = latest({ serverUnread: { count: 0, mentioned: false }, messages: [msg({ id: 'other', sequence: 1101, content: 'Other scope' })],
          ...(target === 'group' ? { id: 'g2' } : {}), ...(target === 'history' ? { historyRevision: 'rev-b' } : {}) });
        view.unmount();
        if (target === 'group') mocks.groupId = 'g2';
        if (target === 'account') mocks.ownerGeneration = { dataOwnerId: `refused-${++scope}`, generation: 2 };
        clearBotGroupDetails();
        live = () => failure('REQUEST_TIMEOUT');
        await open(other);
        expect(screen.getByText('Other scope')).toBeTruthy();
        expectHidden();
      });

      it('ignores a refusal that arrives after the account changed and came back', async () => {
        const owner = mocks.ownerGeneration;
        let finish!: (reply: ForwardReply) => void;
        live = () => ({ ok: true, group: latest() });
        forward = () => new Promise(resolve => { finish = resolve; });
        const view = await open();
        mocks.ownerGeneration = { ...owner, generation: 3 };
        view.unmount();
        forward = () => failure('REQUEST_TIMEOUT');
        await open();
        await act(async () => finish(failure('NOT_FOUND')));
        await flush();
        expect(screen.getByText('Latest 1101')).toBeTruthy();
      });

      describe('when the unread window has no further page', () => {
        const refuseExhausted = async () => {
          let finish!: (reply: ForwardReply) => void;
          live = () => ({ ok: true, group: latest() });
          forward = () => new Promise(resolve => { finish = resolve; });
          (await open()).unmount();
          forward = () => forwardPage({ forwardCursor: null });
          const view = await open();
          expect(screen.getByText('First unread 201')).toBeTruthy();
          await act(async () => finish(failure('NOT_FOUND')));
          await flush();
          expectHidden();
          mocks.getBotGroup.mockClear();
          return view;
        };

        it('recovers with one group read per retry', async () => {
          await refuseExhausted();
          await flush();
          expect(mocks.getBotGroup).not.toHaveBeenCalled();
          await retry();
          expect([liveCalls(), forwardCalls()]).toEqual([1, 0]);
          expect(screen.getByText('First unread 201')).toBeTruthy();
          expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
        });

        it.each(['REQUEST_TIMEOUT', 'AUTH_REQUIRED', 'PERMISSION_DENIED', 'NOT_FOUND'])('stays hidden when the retried group read fails with %s', async code => {
          await refuseExhausted();
          live = () => failure(code);
          await retry();
          expect([liveCalls(), forwardCalls()]).toEqual([1, 0]);
          expectHidden();
        });

        it('recovers on a later retry after a timeout', async () => {
          await refuseExhausted();
          live = () => failure('REQUEST_TIMEOUT');
          await retry();
          expectHidden();
          live = () => ({ ok: true, group: latest() });
          await retry();
          expect([liveCalls(), forwardCalls()]).toEqual([2, 0]);
          expect(screen.getByText('First unread 201')).toBeTruthy();
        });

        it('ignores a retried read that finishes after the account changed and came back', async () => {
          const owner = mocks.ownerGeneration;
          const view = await refuseExhausted();
          let finish!: (reply: ForwardReply) => void;
          live = () => new Promise(resolve => { finish = resolve; });
          await retry();
          expect(finish).toBeTypeOf('function');
          live = () => failure('REQUEST_TIMEOUT');
          forward = () => failure('REQUEST_TIMEOUT');
          mocks.ownerGeneration = { dataOwnerId: `refused-${++scope}`, generation: 2 };
          view.rerender(groupView());
          await flush();
          mocks.ownerGeneration = { ...owner, generation: 3 };
          clearBotGroupDetails();
          view.rerender(groupView());
          await flush();
          await act(async () => finish({ ok: true, group: latest() }));
          await flush();
          expectHidden();
          live = () => ({ ok: true, group: latest() });
          forward = () => forwardPage();
          mocks.getBotGroup.mockClear();
          await retry();
          expect([liveCalls(), forwardCalls()]).toEqual([1, 1]);
          expect(screen.getByText('First unread 201')).toBeTruthy();
        });

        it('does not let a retried read reveal messages after switching to another group and back', async () => {
          const view = await refuseExhausted();
          let finish!: (reply: ForwardReply) => void;
          live = () => new Promise(resolve => { finish = resolve; });
          await retry();
          expect(finish).toBeTypeOf('function');
          live = () => failure('REQUEST_TIMEOUT');
          forward = () => failure('REQUEST_TIMEOUT');
          mocks.groupId = 'g2';
          mocks.cachedGroup = latest({ id: 'g2', serverUnread: { count: 0, mentioned: false }, messages: [msg({ id: 'other', sequence: 1101, content: 'Other scope' })] });
          view.rerender(groupView());
          await flush();
          expect(screen.getByText('Other scope')).toBeTruthy();
          await act(async () => finish({ ok: true, group: latest() }));
          await flush();
          expect(screen.getByText('Other scope')).toBeTruthy();
          expectHidden();
          mocks.groupId = 'g1';
          mocks.cachedGroup = latest({ serverUnread: { count: 0, mentioned: false } });
          view.rerender(groupView());
          await flush();
          expectHidden();
        });
      });

      describe('with topics that need attention', () => {
        const topic = (rootId: string, extra: Partial<NonNullable<BotGroupDetail['threads']>[number]> = {}): NonNullable<BotGroupDetail['threads']>[number] => ({
          rootId, rootAuthorName: 'Peer', rootAuthorBotId: null, rootText: `Old topic ${rootId}`, replyCount: 2,
          unread: { count: 2, mentioned: false, latest: 1200 }, following: true, lastReply: null, ...extra });
        const followed = [topic('m1101')];
        const mentioned = [topic('m1101', { following: false, unread: { count: 1, mentioned: true, latest: 1200 },
          lastMention: { messageId: 'mention-reply' } as NonNullable<BotGroupDetail['threads']>[number]['lastMention'] })];
        const several = [topic('m1101'), topic('m1200')];
        const withTopics = (threads: BotGroupDetail['threads']) => latest({ threads, threadsReady: true });
        const hint = () => screen.queryByTestId('group-attention-hint');
        const hintInert = () => !!hint()?.closest('[inert]');
        const panels = () => document.querySelectorAll('aside').length;
        const shortcut = () => {
          const mac = /Mac/i.test(navigator.platform);
          fireEvent.keyDown(document.body, { key: 't', shiftKey: true, metaKey: mac, ctrlKey: !mac });
        };
        const refuseWith = async (threads: BotGroupDetail['threads']) => {
          live = () => ({ ok: true, group: withTopics(threads) });
          forward = () => { live = () => failure('REQUEST_TIMEOUT'); return failure('AUTH_REQUIRED'); };
          await open(withTopics(threads));
          expectHidden();
          mocks.thread.mockClear();
        };
        const expectNoTopic = () => {
          expect(panels()).toBe(0);
          expect(screen.queryByText(/Old topic/)).toBeNull();
          expect(mocks.thread).not.toHaveBeenCalled();
          expectHidden();
        };

        it.each([['followed', followed], ['mentioned', mentioned], ['several', several]] as const)('keeps %s topics out of sight and reach while retries time out', async (_name, threads) => {
          await refuseWith([...threads]);
          forward = () => failure('REQUEST_TIMEOUT');
          for (let attempt = 0; attempt < 2; attempt += 1) {
            expect(hint()).toBeTruthy();
            expect(hintInert()).toBe(true);
            expect(hint()!.closest('[data-group-bottom-bubbles]')!.classList.contains('invisible')).toBe(true);
            fireEvent.click(hint()!);
            await flush();
            expectNoTopic();
            await retry();
          }
        });

        it('does not open the topic list from the header or the keyboard', async () => {
          await refuseWith(several);
          expect(screen.queryByTestId('bot-group-threads-unread-dot')).toBeNull();
          fireEvent.click(screen.getByTestId('bot-group-threads-button'));
          await flush();
          expectNoTopic();
          shortcut();
          await flush();
          expectNoTopic();
        });

        it('does not open a topic from the personal mention list', async () => {
          const mask = { groupId: 'g1', status: 'off', self: { id: 'self', name: 'Me' }, companions: [], attributions: {}, settings: {},
            unreadMentions: [{ messageId: 'mention-reply', threadRootId: 'm1101', sequence: '1200', authorName: 'Peer', text: 'Mention' }],
            markMentionsRead: vi.fn(), saving: false } as unknown as GroupMaskPresentation;
          live = () => ({ ok: true, group: withTopics([]) });
          forward = () => { live = () => failure('REQUEST_TIMEOUT'); return failure('AUTH_REQUIRED'); };
          mocks.cachedGroup = withTopics([]);
          mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { afterSequence?: string }) =>
            options?.afterSequence !== undefined ? forward() : live());
          render(<GroupMaskContext.Provider value={mask}>{groupView()}</GroupMaskContext.Provider>);
          await flush();
          expectHidden();
          expect(screen.getByTestId('group-mention-hint').closest('[inert]')).toBeTruthy();
          fireEvent.click(screen.getByTestId('group-mention-hint'));
          await flush();
          expectNoTopic();
          fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
          fireEvent.click(document.querySelector('[data-mention-message="mention-reply"]')!);
          await flush();
          expectNoTopic();
        });

        it('adds no topic tab to the right sidebar but still closes an open topic list', async () => {
          const { addTab, closeTab, getBucket } = await import('@/features/right-sidebar/store');
          const session = 'bot-group:g1';
          onTestFinished(async () => { for (const tab of [...getBucket(session).tabs]) await closeTab(session, tab.id); });
          const bridge: RightSidebarHostBridge = { isCollapsed: () => false, subscribeCollapsed: () => () => {},
            setAvailable: vi.fn(), setSessionId: vi.fn(), setWorkdir: vi.fn() };
          const topicTabs = () => getBucket(session).tabs.filter(tab => tab.kind === 'group-thread' || tab.kind === 'group-thread-list').length;
          live = () => ({ ok: true, group: withTopics(followed) });
          forward = () => { live = () => failure('REQUEST_TIMEOUT'); return failure('AUTH_REQUIRED'); };
          mocks.cachedGroup = withTopics(followed);
          mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { afterSequence?: string }) =>
            options?.afterSequence !== undefined ? forward() : live());
          render(<RightSidebarHostProvider value={bridge}>{groupView()}</RightSidebarHostProvider>);
          await flush();
          expectHidden();
          for (const enter of [() => fireEvent.click(hint()!), () => fireEvent.click(screen.getByTestId('bot-group-threads-button')), shortcut]) {
            enter();
            await flush();
            expect(topicTabs()).toBe(0);
          }
          await act(async () => { await addTab(session, 'group-thread-list', { groupId: 'g1' }); });
          expect(topicTabs()).toBe(1);
          fireEvent.click(screen.getByTestId('bot-group-threads-button'));
          await waitFor(() => expect(topicTabs()).toBe(0));
        });

        it('opens the topic again only after access is confirmed', async () => {
          let finish!: (reply: ForwardReply) => void;
          live = () => ({ ok: true, group: withTopics(followed) });
          forward = () => new Promise(resolve => { finish = resolve; });
          (await open(withTopics(followed))).unmount();
          forward = () => forwardPage({ forwardCursor: null });
          await open(withTopics(followed));
          expect(hintInert()).toBe(false);
          await act(async () => finish(failure('NOT_FOUND')));
          await flush();
          expect(hintInert()).toBe(true);
          live = () => failure('REQUEST_TIMEOUT');
          await retry();
          expect(hintInert()).toBe(true);
          live = () => ({ ok: true, group: withTopics(followed) });
          await retry();
          expect(screen.getByText('First unread 201')).toBeTruthy();
          expect(hintInert()).toBe(false);
          fireEvent.click(hint()!);
          await flush();
          expect(panels()).toBe(1);
          expect(mocks.thread).toHaveBeenCalledWith(expect.objectContaining({ rootId: 'm1101' }));
        });

        it('keeps topics reachable when the unread window only times out', async () => {
          live = () => ({ ok: true, group: withTopics(followed) });
          forward = () => failure('REQUEST_TIMEOUT');
          await open(withTopics(followed));
          fireEvent.click(screen.getByTestId('bot-group-threads-button'));
          await flush();
          expect(panels()).toBe(1);
        });

        it('lets an open topic list close but not lead into an old topic', async () => {
          let finish!: (reply: ForwardReply) => void;
          live = () => ({ ok: true, group: withTopics(several) });
          forward = () => new Promise(resolve => { finish = resolve; });
          await open(withTopics(several));
          fireEvent.click(screen.getByTestId('bot-group-threads-button'));
          await flush();
          const row = document.querySelector('[data-thread-index-row="m1101"] button')!;
          expect(row).toBeTruthy();
          live = () => failure('REQUEST_TIMEOUT');
          mocks.thread.mockClear();
          await act(async () => finish(failure('AUTH_REQUIRED')));
          await flush();
          fireEvent.click(row);
          await flush();
          expect(mocks.thread).not.toHaveBeenCalled();
          fireEvent.click(screen.getByTestId('bot-group-threads-button'));
          await flush();
          expect(panels()).toBe(0);
        });

        it('keeps the draft of an open topic and closes it instead of returning to the old list', async () => {
          let finish!: (reply: ForwardReply) => void;
          live = () => ({ ok: true, group: withTopics(several) });
          forward = () => new Promise(resolve => { finish = resolve; });
          await open(withTopics(several));
          fireEvent.click(screen.getByTestId('bot-group-threads-button'));
          await flush();
          fireEvent.click(document.querySelector('[data-thread-index-row="m1101"] button')!);
          await flush();
          const input = within(document.querySelector('aside')!).getByRole<HTMLTextAreaElement>('textbox');
          fireEvent.change(input, { target: { value: 'Topic draft' } });
          live = () => failure('REQUEST_TIMEOUT');
          await act(async () => finish(failure('AUTH_REQUIRED')));
          await flush();
          expect(within(document.querySelector('aside')!).getByRole<HTMLTextAreaElement>('textbox').value).toBe('Topic draft');
          fireEvent.keyDown(document.body, { key: 'Escape' });
          await flush();
          expect(panels()).toBe(0);
          expect(screen.queryByText(/Old topic/)).toBeNull();
        });
      });

      describe('when a group refresh is refused', () => {
        const refusals = ['NOT_FOUND', 'PERMISSION_DENIED', 'FORBIDDEN', 'OWNER_CHANGED', 'AUTH_REQUIRED', 'ACCOUNT_REAUTH_REQUIRED', 'INVALID_TOKEN', 'TOKEN_EXPIRED'];
        const readable = () => ({ ok: true, group: latest() }) as const;
        const timedOut = () => failure('REQUEST_TIMEOUT');
        const showFallback = async () => {
          live = readable;
          forward = timedOut;
          const view = await open();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
          return view;
        };
        const refuseRefresh = async (code = 'AUTH_REQUIRED') => {
          const view = await showFallback();
          live = () => failure(code);
          await push();
          expectHidden();
          return view;
        };

        it.each(refusals.flatMap(code => [[code, 'returned'], [code, 'thrown']] as const))('keeps the tail hidden across unread timeouts after %s is %s', async (code, shape) => {
          const view = await showFallback();
          live = () => { if (shape === 'thrown') throw new Error(code); return failure(code); };
          await push();
          expectHidden();
          live = timedOut;
          const retryButton = screen.queryByRole('button', { name: 'bots.retry' });
          expect(retryButton !== null).toBe(shape === 'thrown' || code !== 'NOT_FOUND' && code !== 'PERMISSION_DENIED');
          if (retryButton) {
            await retry();
            await retry();
            expectHidden();
          }
          view.unmount();
          clearBotGroupDetails();
          await open();
          expectHidden();
          live = readable;
          await retry();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
        });

        it.each([
          ['REQUEST_TIMEOUT', timedOut],
          ['Host read timeout', () => { throw ipcFailure('CONNECTION_TIMEOUT'); }],
          ['unclassified', () => { throw new Error('UNCLASSIFIED'); }],
        ] as const)('keeps the latest messages when the refresh only fails with %s', async (_name, fail) => {
          await showFallback();
          live = fail;
          forward = () => { throw ipcFailure('CONNECTION_TIMEOUT'); };
          await push();
          await retry();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
        });

        it('hides loaded unread messages and reveals them after the next successful refresh', async () => {
          live = readable;
          forward = () => forwardPage({ forwardCursor: null });
          await open();
          expect(screen.getByText('First unread 201')).toBeTruthy();
          live = () => failure('AUTH_REQUIRED');
          await push();
          expectHidden();
          live = readable;
          await push();
          expect(screen.getByText('First unread 201')).toBeTruthy();
        });

        it.each(['PERMISSION_DENIED', 'NOT_FOUND', 'OWNER_CHANGED', 'ACCOUNT_REAUTH_REQUIRED'] as const)('recognizes %s from the Host envelope', async code => {
          await showFallback();
          live = () => { throw ipcFailure(code); };
          await push();
          expectHidden();
          await retry();
          expectHidden();
        });

        it('recovers when the same account signs in again', async () => {
          await refuseRefresh();
          live = readable;
          const calls = liveCalls();
          await act(async () => mocks.authListeners.forEach(cb => cb({ isAuthenticated: true, ...mocks.ownerGeneration, ownerGeneration: 1 })));
          await flush();
          expect(liveCalls()).toBe(calls + 1);
          expect(screen.getByText('Latest 1101')).toBeTruthy();
        });

        it('does not let an unread read that started earlier lift the refusal', async () => {
          await showFallback();
          let finish!: (reply: ForwardReply) => void;
          forward = () => new Promise(resolve => { finish = resolve; });
          await retry();
          live = () => failure('AUTH_REQUIRED');
          await push();
          await act(async () => finish(forwardPage()));
          await flush();
          expectHidden();
          forward = timedOut;
          await retry();
          expectHidden();
          forward = () => forwardPage();
          await retry();
          expect(screen.getByText('First unread 201')).toBeTruthy();
        });

        it('sends one unread read for repeated retry clicks', async () => {
          await refuseRefresh();
          let finish!: (reply: ForwardReply) => void;
          forward = () => new Promise(resolve => { finish = resolve; });
          const calls = forwardCalls();
          const button = screen.getByRole('button', { name: 'bots.retry' });
          for (let click = 0; click < 3; click += 1) fireEvent.click(button);
          await flush();
          expect(forwardCalls()).toBe(calls + 1);
          await act(async () => finish(forwardPage()));
          await flush();
          expect(screen.getByText('First unread 201')).toBeTruthy();
        });

        it('remembers a refusal that arrives after leaving the group', async () => {
          const view = await showFallback();
          let finish!: (reply: ForwardReply) => void;
          live = () => new Promise(resolve => { finish = resolve; });
          await push();
          view.unmount();
          await act(async () => finish(failure('AUTH_REQUIRED')));
          clearBotGroupDetails();
          live = timedOut;
          await open();
          expectHidden();
        });

        it.each(['after', 'together with'] as const)('hides a cached copy that arrives %s the refusal of the first read', async order => {
          let finish: ((reply: ForwardReply) => void) | undefined;
          live = () => failure('AUTH_REQUIRED');
          forward = timedOut;
          if (order === 'after') {
            Object.assign(window.electronAPI.maker, { getBotGroup: (groupId: string, options?: { cacheOnly?: boolean }) => options?.cacheOnly
              ? new Promise(resolve => { finish = resolve; }) : mocks.getBotGroup(groupId, options) });
          }
          await open();
          if (order === 'after') {
            expect(finish).toBeTypeOf('function');
            await act(async () => finish!(readable()));
            await flush();
          }
          expectHidden();
          live = readable;
          await retry();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
        });

        it.each(['returned', 'thrown'] as const)('hides messages when an attachment page of the refresh is refused (%s)', async shape => {
          await showFallback();
          const pending = msg({ id: 'm1100', sequence: 1100, content: 'Earlier 1100', attachments: [{ id: 'file', name: 'pending.pdf', category: 'file',
            mimeType: 'application/pdf', size: 0, url: null, path: null, state: 'loading' }] });
          let page: () => ForwardReply = () => ({ ok: true, group: latest({ messages: [pending], hasMoreBefore: false, pageOldestSequence: undefined }) });
          mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { afterSequence?: string; beforeSequence?: number }) =>
            options?.afterSequence !== undefined ? forward() : options?.beforeSequence !== undefined ? page() : live());
          fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
          await flush();
          expect(screen.getByText('Earlier 1100')).toBeTruthy();
          page = () => { if (shape === 'thrown') throw new Error('AUTH_REQUIRED'); return failure('AUTH_REQUIRED'); };
          await push();
          expectHidden();
          await retry();
          expectHidden();
        });

        it.each(['group', 'account', 'generation'] as const)('ignores a late refusal after switching the %s', async target => {
          const view = await showFallback();
          let finish!: (reply: ForwardReply) => void;
          live = () => new Promise(resolve => { finish = resolve; });
          await push();
          const finishOld = finish;
          const other = latest({ ...(target === 'group' ? { id: 'g2' } : {}), messages: [msg({ id: 'other', sequence: 1101, content: 'Other scope' })] });
          if (target === 'group') mocks.groupId = 'g2';
          else if (target === 'account') mocks.ownerGeneration = { dataOwnerId: `refused-${++scope}`, generation: 2 };
          else mocks.ownerGeneration = { ...mocks.ownerGeneration, generation: 2 };
          mocks.cachedGroup = other;
          clearBotGroupDetails();
          live = () => ({ ok: true, group: other });
          view.rerender(groupView());
          await flush();
          expect(screen.getByText('Other scope')).toBeTruthy();
          await act(async () => finishOld(failure('AUTH_REQUIRED')));
          await flush();
          await retry();
          expect(screen.getByText('Other scope')).toBeTruthy();
        });
      });

      describe('when earlier messages are refused', () => {
        const earlierLabel = 'bots.groupChat.timeline.loadEarlier';
        const readable = (): ForwardReply => ({ ok: true, group: latest() });
        const timedOut = () => failure('REQUEST_TIMEOUT');
        const earlierPage = (): ForwardReply => ({ ok: true, group: latest({ pageOldestSequence: 1100,
          messages: [msg({ id: 'm1100', sequence: 1100, content: 'Earlier 1100' })] }) });
        let earlier: () => ForwardReply | Promise<ForwardReply>;
        const openWithEarlier = async (cached?: BotGroupDetail) => {
          const view = await open(cached);
          mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { afterSequence?: string; beforeSequence?: number }) =>
            options?.afterSequence !== undefined ? forward() : options?.beforeSequence !== undefined ? earlier() : live());
          return view;
        };
        const showFallback = async () => {
          live = readable;
          forward = timedOut;
          const view = await openWithEarlier();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
          return view;
        };
        const loadEarlier = async () => { fireEvent.click(screen.getByRole('button', { name: earlierLabel })); await flush(); };
        const holdEarlier = () => {
          let finish!: (reply: ForwardReply | Error) => void;
          earlier = async () => {
            const reply = await new Promise<ForwardReply | Error>(resolve => { finish = resolve; });
            if (reply instanceof Error) throw reply;
            return reply;
          };
          return async (reply: ForwardReply | Error) => { await act(async () => finish(reply)); await flush(); };
        };
        const refusals = [
          ...['NOT_FOUND', 'PERMISSION_DENIED', 'FORBIDDEN', 'OWNER_CHANGED', 'AUTH_REQUIRED', 'ACCOUNT_REAUTH_REQUIRED', 'INVALID_TOKEN', 'TOKEN_EXPIRED']
            .map(code => [code, 'returned', () => failure(code)] as const),
          ...(['NOT_FOUND', 'PERMISSION_DENIED', 'OWNER_CHANGED', 'ACCOUNT_REAUTH_REQUIRED'] as const)
            .map(code => [code, 'thrown', (): ForwardReply => { throw ipcFailure(code); }] as const),
        ];

        it('hides a failed quoted send until a fresh read succeeds after earlier history was refused', async () => {
          window.electronAPI.maker.chatServer.manage = vi.fn().mockResolvedValue({ ok: true });
          const group = latest({ readSequence: '1200', serverUnread: { count: 0, mentioned: false } });
          const read = (): ForwardReply => ({ ok: true, group });
          live = read;
          forward = timedOut;
          await openWithEarlier(group);
          const original = screen.getByText('Latest 1101').closest<HTMLElement>('[data-bot-group-message-id]')!;
          fireEvent.click(within(original).getByRole('button', { name: 'bots.groupChat.server.quoteReply' }));
          const send = Promise.withResolvers<{ ok: false; errorCode: string }>();
          mocks.sendBotGroupMessage.mockReturnValueOnce(send.promise);
          const input = screen.getByRole('textbox');
          fireEvent.change(input, { target: { value: 'Failed reply' } });
          fireEvent.keyDown(input, { key: 'Enter' });
          await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledOnce());
          fireEvent.change(input, { target: { value: 'Next draft' } });
          await act(async () => send.resolve({ ok: false, errorCode: 'SERVICE_ERROR' }));
          const expectFailedReply = () => {
            const row = within(screen.getByTestId('bot-group-outbox'));
            expect(row.getByText('Failed reply')).toBeTruthy();
            expect(row.getByTestId('bot-group-quote').textContent).toContain('Latest 1101');
            expect(row.getByRole('button', { name: 'bots.groupChat.outbox.edit' })).toBeTruthy();
            expect(row.getByRole('button', { name: 'bots.retry' })).toBeTruthy();
          };
          const expectRefused = () => {
            expect(screen.queryByTestId('bot-group-outbox')).toBeNull();
            expectHidden();
            expect(screen.queryByText('Failed reply')).toBeNull();
            expect(screen.queryByTestId('bot-group-quote')).toBeNull();
            expect(screen.queryByRole('button', { name: 'bots.groupChat.outbox.edit' })).toBeNull();
            expect(screen.getByRole('button', { name: 'bots.retry' })).toBeTruthy();
          };
          earlier = timedOut;
          await loadEarlier();
          expectFailedReply();
          const stale = Promise.withResolvers<ForwardReply>();
          live = vi.fn(() => stale.promise);
          await push();
          expect(live).toHaveBeenCalledOnce();
          earlier = () => failure('FORBIDDEN');
          await loadEarlier();
          expectRefused();
          live = vi.fn(timedOut);
          await act(async () => stale.resolve(read()));
          await flush();
          expectRefused();
          await retry();
          expect(live).toHaveBeenCalledOnce();
          expectRefused();
          live = read;
          await retry();
          expect(screen.getByText('Latest 1200')).toBeTruthy();
          expectFailedReply();
          expect(mocks.sendBotGroupMessage).toHaveBeenCalledOnce();
        });

        it.each(['group', 'unread', 'direct'] as const)('respects the %s timeline while a send is in flight and history is refused', async kind => {
          if (kind === 'direct') mocks.locationSearch = '?conversationKind=direct';
          const input = { groupId: 'g1', clientId: 'pending', text: 'Sending reply', mentions: { all: false, botIds: [] },
            ...(kind === 'direct' ? { conversationKind: 'direct' as const } : {}) };
          mocks.sendBotGroupMessage.mockReturnValueOnce(new Promise(() => {}));
          await enqueueBotGroupSend({ input, signature: botGroupSendSignature(input, '[]'), draft: input.text,
            tracked: [], files: [], attachmentScope: botGroupAttachmentScope('g1') });
          const group = kind === 'unread' ? latest() : latest({ readSequence: '1200', serverUnread: { count: 0, mentioned: false } });
          live = () => ({ ok: true, group });
          forward = () => forwardPage();
          earlier = () => failure('FORBIDDEN');
          await openWithEarlier(group);
          expect(screen.getByText(kind === 'unread' ? 'First unread 201' : 'Latest 1200')).toBeTruthy();
          expect(screen.queryAllByTestId('bot-group-outbox')).toHaveLength(kind === 'unread' ? 0 : 1);
          await loadEarlier();
          expect(screen.queryAllByTestId('bot-group-outbox')).toHaveLength(kind === 'direct' ? 1 : 0);
          expect(getBotGroupOutbox('g1')[0]?.status).toBe('sending');
        });

        it.each(refusals)('drops the fallback after %s is %s and keeps it hidden across timeouts and reopening', async (_code, _shape, refused) => {
          const view = await showFallback();
          live = timedOut;
          earlier = refused;
          await loadEarlier();
          expectHidden();
          expect(screen.queryByRole('button', { name: earlierLabel })).toBeNull();
          await retry();
          await retry();
          expectHidden();
          view.unmount();
          clearBotGroupDetails();
          await openWithEarlier();
          expectHidden();
          live = readable;
          await retry();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
        });

        it.each([
          ['REQUEST_TIMEOUT', timedOut],
          ['Host read timeout', (): ForwardReply => { throw ipcFailure('CONNECTION_TIMEOUT'); }],
          ['unclassified', (): ForwardReply => { throw new Error('UNCLASSIFIED'); }],
        ] as const)('keeps the fallback when earlier messages only fail with %s', async (_name, fail) => {
          await showFallback();
          earlier = fail;
          await loadEarlier();
          await retry();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
          earlier = earlierPage;
          await loadEarlier();
          expect(screen.getByText('Earlier 1100')).toBeTruthy();
        });

        it('hides earlier messages that were already loaded and recovers through the unread window', async () => {
          await showFallback();
          earlier = earlierPage;
          await loadEarlier();
          expect(screen.getByText('Earlier 1100')).toBeTruthy();
          earlier = () => failure('PERMISSION_DENIED');
          await loadEarlier();
          expectHidden();
          expect(screen.queryByText('Earlier 1100')).toBeNull();
          const calls = mocks.getBotGroup.mock.calls.length;
          forward = () => forwardPage();
          await retry();
          expect(mocks.getBotGroup.mock.calls.length).toBe(calls + 1);
          expect(screen.getByText('First unread 201')).toBeTruthy();
        });

        it.each(['group', 'unread'] as const)('does not let a %s read that started earlier lift the refusal', async kind => {
          await showFallback();
          const finishEarlier = holdEarlier();
          await loadEarlier();
          let finish!: (reply: ForwardReply) => void;
          const held = () => new Promise<ForwardReply>(resolve => { finish = resolve; });
          if (kind === 'group') { live = held; await push(); }
          else { forward = held; await retry(); }
          await finishEarlier(failure('PERMISSION_DENIED'));
          expectHidden();
          live = timedOut;
          await act(async () => finish(kind === 'group' ? readable() : forwardPage()));
          await flush();
          expectHidden();
        });

        it('remembers a refusal that arrives after leaving the group', async () => {
          const view = await showFallback();
          const finishEarlier = holdEarlier();
          await loadEarlier();
          view.unmount();
          await finishEarlier(failure('PERMISSION_DENIED'));
          clearBotGroupDetails();
          live = timedOut;
          await openWithEarlier();
          expectHidden();
        });

        it.each((['group', 'account', 'generation'] as const).flatMap(target => [[target, 'returned'], [target, 'thrown']] as const))('ignores a late refusal after switching the %s when it is %s', async (target, shape) => {
          const view = await showFallback();
          const finishEarlier = holdEarlier();
          await loadEarlier();
          const other = latest({ ...(target === 'group' ? { id: 'g2' } : {}), messages: [msg({ id: 'other', sequence: 1101, content: 'Other scope' })] });
          if (target === 'group') mocks.groupId = 'g2';
          else if (target === 'account') mocks.ownerGeneration = { dataOwnerId: `refused-${++scope}`, generation: 2 };
          else mocks.ownerGeneration = { ...mocks.ownerGeneration, generation: 2 };
          mocks.cachedGroup = other;
          clearBotGroupDetails();
          live = () => ({ ok: true, group: other });
          view.rerender(groupView());
          await flush();
          await finishEarlier(shape === 'thrown' ? ipcFailure('PERMISSION_DENIED') : failure('PERMISSION_DENIED'));
          await retry();
          expect(screen.getByText('Other scope')).toBeTruthy();
        });

        it.each(['returned', 'thrown'] as const)('leaves a direct chat unchanged when the refusal is %s', async shape => {
          mocks.locationSearch = '?conversationKind=direct';
          live = readable;
          forward = timedOut;
          await openWithEarlier();
          earlier = () => { if (shape === 'thrown') throw ipcFailure('PERMISSION_DENIED'); return failure('PERMISSION_DENIED'); };
          await loadEarlier();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
          expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
        });

        it.each(['returned', 'thrown'] as const)('hides the unread window when history before it is refused (%s)', async shape => {
          live = readable;
          forward = () => forwardPage();
          await openWithEarlier();
          expect(screen.getByText('First unread 201')).toBeTruthy();
          live = timedOut;
          forward = timedOut;
          earlier = () => { if (shape === 'thrown') throw ipcFailure('PERMISSION_DENIED'); return failure('PERMISSION_DENIED'); };
          await loadEarlier();
          expectHidden();
          await retry();
          expectHidden();
          forward = () => forwardPage({ forwardCursor: null, messages: [msg({ id: 'm251', sequence: 251, content: 'Next unread 251' })] });
          await retry();
          expect(screen.getByText('First unread 201')).toBeTruthy();
        });

        it('keeps the unread window when history before it times out', async () => {
          live = readable;
          forward = () => forwardPage();
          await openWithEarlier();
          earlier = timedOut;
          await loadEarlier();
          expect(screen.getByText('First unread 201')).toBeTruthy();
        });
      });

      describe('when rechecking older copies is refused', () => {
        const earlierLabel = 'bots.groupChat.timeline.loadEarlier';
        const reactionLabel = 'bots.groupChat.server.reactionCount';
        const quoting = msg({ id: 'm1200', sequence: 1200, content: 'Latest 1200',
          quote: { messageId: 'm1100', authorKind: 'bot', authorName: '小满', excerpt: 'Quoted excerpt', attachmentCount: 0, attachmentName: null, sequence: 1100 } });
        const caughtUp = (overrides: Partial<BotGroupDetail> = {}) => latest({ readSequence: '1200', serverUnread: { count: 0, mentioned: false }, ...overrides });
        const readable = (): ForwardReply => ({ ok: true, group: caughtUp() });
        const readableQuoting = (): ForwardReply => ({ ok: true, group: caughtUp({ messages: [msg({ id: 'm1101', sequence: 1101, content: 'Latest 1101' }), quoting] }) });
        const timedOut = () => failure('REQUEST_TIMEOUT');
        const earlierPage = (content = 'Earlier 1100'): ForwardReply => ({ ok: true, group: caughtUp({ pageOldestSequence: 1100,
          messages: [msg({ id: 'm1100', sequence: 1100, content, reactions: [{ emoji: '👍', count: 1, me: false }] })] }) });
        let earlier: () => ForwardReply | Promise<ForwardReply>;
        const kinds = ['quoted', 'changed'] as const;
        const shapes = ['returned', 'thrown'] as const;
        const matrix = kinds.flatMap(kind => shapes.map(shape => [kind, shape] as const));
        const refusedAs = (shape: typeof shapes[number]) => (): ForwardReply => {
          if (shape === 'thrown') throw ipcFailure('PERMISSION_DENIED');
          return failure('PERMISSION_DENIED');
        };
        const earlierCalls = () => mocks.getBotGroup.mock.calls.filter(call => (call[1] as { beforeSequence?: number } | undefined)?.beforeSequence !== undefined).length;
        const expectShown = (old = 'Earlier 1100') => {
          expect(screen.getByText('Latest 1101')).toBeTruthy();
          expect(screen.getAllByText(old).length).toBeGreaterThan(0);
        };
        const expectAllHidden = () => {
          expectHidden();
          expect(screen.queryByText('Earlier 1100')).toBeNull();
          expect(screen.queryByText('Quoted excerpt')).toBeNull();
        };
        const openCaughtUp = async (cached: BotGroupDetail = caughtUp()) => {
          const view = await open(cached);
          mocks.getBotGroup.mockImplementation(async (_groupId: string, options?: { afterSequence?: string; beforeSequence?: number }) =>
            options?.afterSequence !== undefined ? forward() : options?.beforeSequence !== undefined ? earlier() : live());
          return view;
        };
        const openWithOlder = async () => {
          live = readable;
          forward = timedOut;
          earlier = earlierPage;
          const view = await openCaughtUp();
          fireEvent.click(screen.getByRole('button', { name: earlierLabel }));
          await flush();
          expectShown();
          return view;
        };
        const recheck = async (kind: typeof kinds[number]) => {
          const calls = earlierCalls();
          if (kind === 'quoted') {
            live = readableQuoting;
            await push();
          } else {
            Object.assign(window.electronAPI.maker.chatServer, { react: vi.fn(async () => ({ ok: true })) });
            fireEvent.click(screen.getByRole('button', { name: reactionLabel }));
            await flush();
          }
          expect(earlierCalls()).toBe(calls + 1);
        };
        const holdEarlier = () => {
          let resolve!: (reply: ForwardReply) => void;
          let reject!: (error: Error) => void;
          earlier = () => new Promise((done, fail) => { resolve = done; reject = fail; });
          return async (shape: typeof shapes[number]) => {
            await act(async () => shape === 'thrown' ? reject(ipcFailure('PERMISSION_DENIED')) : resolve(failure('PERMISSION_DENIED')));
            await flush();
          };
        };
        const refusals = [
          ...['NOT_FOUND', 'PERMISSION_DENIED', 'FORBIDDEN', 'OWNER_CHANGED', 'AUTH_REQUIRED', 'ACCOUNT_REAUTH_REQUIRED', 'INVALID_TOKEN', 'TOKEN_EXPIRED']
            .map(code => [code, 'returned', () => failure(code)] as const),
          ...(['NOT_FOUND', 'PERMISSION_DENIED', 'OWNER_CHANGED', 'ACCOUNT_REAUTH_REQUIRED'] as const)
            .map(code => [code, 'thrown', (): ForwardReply => { throw ipcFailure(code); }] as const),
        ];

        it.each(kinds.flatMap(kind => refusals.map(refusal => [kind, ...refusal] as const)))('hides the %s original and the timeline after %s is %s, across timeouts and reopening', async (kind, _code, _shape, refused) => {
          const view = await openWithOlder();
          earlier = refused;
          await recheck(kind);
          expectAllHidden();
          const calls = mocks.getBotGroup.mock.calls.length;
          await flush();
          expect(mocks.getBotGroup.mock.calls.length).toBe(calls);
          live = timedOut;
          await retry();
          expectAllHidden();
          live = () => { throw ipcFailure('CONNECTION_TIMEOUT'); };
          await push();
          expectAllHidden();
          view.unmount();
          clearBotGroupDetails();
          live = timedOut;
          await openCaughtUp();
          expectAllHidden();
          live = readable;
          earlier = earlierPage;
          await retry();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
        });

        it.each(kinds.flatMap(kind => ([
          ['REQUEST_TIMEOUT', timedOut],
          ['Host read timeout', (): ForwardReply => { throw ipcFailure('CONNECTION_TIMEOUT'); }],
          ['unclassified', (): ForwardReply => { throw new Error('UNCLASSIFIED'); }],
        ] as const).map(([name, reply]) => [kind, name, reply] as const)))('keeps the timeline when rechecking the %s original fails with %s', async (kind, _name, reply) => {
          await openWithOlder();
          earlier = reply;
          await recheck(kind);
          expectShown();
          expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
        });

        it.each(kinds)('shows the refreshed %s original when the recheck succeeds', async kind => {
          await openWithOlder();
          earlier = () => earlierPage('Edited 1100');
          await recheck(kind);
          expectShown('Edited 1100');
          expect(screen.queryByText('Earlier 1100')).toBeNull();
        });

        it.each(shapes)('leaves a direct chat unchanged when the quoted recheck refusal is %s', async shape => {
          mocks.locationSearch = '?conversationKind=direct';
          await openWithOlder();
          earlier = refusedAs(shape);
          await recheck('quoted');
          expectShown();
          expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
        });

        it.each(matrix)('remembers a %s recheck refusal %s after leaving the group', async (kind, shape) => {
          const view = await openWithOlder();
          const finish = holdEarlier();
          await recheck(kind);
          view.unmount();
          await finish(shape);
          clearBotGroupDetails();
          live = timedOut;
          await openCaughtUp();
          expectAllHidden();
          live = readable;
          await retry();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
        });

        it.each((['group', 'account', 'generation'] as const).flatMap(target => matrix.map(([kind, shape]) => [target, kind, shape] as const)))('ignores a late recheck refusal after switching the %s (%s, %s)', async (target, kind, shape) => {
          const view = await openWithOlder();
          const finish = holdEarlier();
          await recheck(kind);
          const other = caughtUp({ ...(target === 'group' ? { id: 'g2' } : {}), messages: [msg({ id: 'other', sequence: 1101, content: 'Other scope' })] });
          if (target === 'group') mocks.groupId = 'g2';
          else if (target === 'account') mocks.ownerGeneration = { dataOwnerId: `refused-${++scope}`, generation: 2 };
          else mocks.ownerGeneration = { ...mocks.ownerGeneration, generation: 2 };
          mocks.cachedGroup = other;
          clearBotGroupDetails();
          live = () => ({ ok: true, group: other });
          view.rerender(groupView());
          await flush();
          await finish(shape);
          expect(screen.getByText('Other scope')).toBeTruthy();
          expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
        });

        it.each(matrix)('does not hide a newer history when the old %s recheck refusal is %s', async (kind, shape) => {
          await openWithOlder();
          const finish = holdEarlier();
          await recheck(kind);
          earlier = timedOut;
          live = () => ({ ok: true, group: caughtUp({ historyRevision: 'rev-b', messages: [msg({ id: 'next', sequence: 1101, content: 'New history' })] }) });
          await push();
          expect(screen.getByText('New history')).toBeTruthy();
          await finish(shape);
          expect(screen.getByText('New history')).toBeTruthy();
          expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
        });

        it.each(matrix)('hides the same history when an older %s recheck is %s late, and recovers on retry', async (kind, shape) => {
          await openWithOlder();
          const finish = holdEarlier();
          await recheck(kind);
          earlier = earlierPage;
          await push();
          expectShown();
          await finish(shape);
          expectAllHidden();
          await retry();
          expectShown();
        });

        it('recovers after being removed and rejoining while a recheck was pending', async () => {
          const view = await openWithOlder();
          const finish = holdEarlier();
          await recheck('quoted');
          await push({ change: 'deleted' });
          await finish('returned');
          expectAllHidden();
          view.unmount();
          clearBotGroupDetails();
          live = readable;
          await openCaughtUp();
          expect(screen.getByText('Latest 1101')).toBeTruthy();
          expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
        });

        describe('when the refused recheck needs a sign-in', () => {
          const signIn = async (state: { isAuthenticated?: boolean; dataOwnerId?: string; ownerGeneration?: number } = {}) => {
            await act(async () => mocks.authListeners.forEach(cb => cb({ isAuthenticated: true,
              dataOwnerId: mocks.ownerGeneration.dataOwnerId, ownerGeneration: mocks.ownerGeneration.generation, ...state })));
            await flush();
          };
          const reads = () => mocks.getBotGroup.mock.calls.length;
          const thrownAs = (code: string) => code === 'AUTH_REQUIRED' ? new Error(code) : ipcFailure(code as IpcErrorCode);
          const refusedWith = (code: string, shape: typeof shapes[number]) => (): ForwardReply => {
            if (shape === 'thrown') throw thrownAs(code);
            return failure(code);
          };
          const holdLogin = () => {
            let resolve!: (reply: ForwardReply) => void;
            let reject!: (error: Error) => void;
            earlier = () => new Promise((done, fail) => { resolve = done; reject = fail; });
            return async (shape: typeof shapes[number]) => {
              await act(async () => shape === 'thrown' ? reject(thrownAs('ACCOUNT_REAUTH_REQUIRED')) : resolve(failure('AUTH_REQUIRED')));
              await flush();
            };
          };
          const loginCases = kinds.flatMap(kind => [
            ...['AUTH_REQUIRED', 'ACCOUNT_REAUTH_REQUIRED', 'INVALID_TOKEN', 'TOKEN_EXPIRED'].map(code => [kind, code, 'returned'] as const),
            ...['AUTH_REQUIRED', 'ACCOUNT_REAUTH_REQUIRED'].map(code => [kind, code, 'thrown'] as const),
          ]);

          it.each(loginCases)('restores the timeline once after signing in again (%s, %s, %s)', async (kind, code, shape) => {
            await openWithOlder();
            earlier = refusedWith(code, shape);
            await recheck(kind);
            expectAllHidden();
            const before = reads();
            await signIn({ isAuthenticated: false });
            await signIn({ dataOwnerId: 'someone-else' });
            await signIn({ ownerGeneration: 99 });
            expect(reads()).toBe(before);
            earlier = earlierPage;
            await signIn();
            expectShown();
            expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
            const settled = reads();
            await signIn();
            expect(reads()).toBe(settled);
          });

          it.each(matrix)('restores the timeline when the sign-in finishes before the %s recheck is %s', async (kind, shape) => {
            await openWithOlder();
            const finish = holdLogin();
            await recheck(kind);
            const before = reads();
            await signIn();
            expect(reads()).toBe(before);
            earlier = earlierPage;
            await finish(shape);
            expectShown();
          });

          it.each(matrix)('reads only once more when the sign-in lands during a %s recheck that is %s again', async (kind, shape) => {
            await openWithOlder();
            const finish = holdLogin();
            await recheck(kind);
            const before = reads();
            await signIn();
            earlier = refusedWith('ACCOUNT_REAUTH_REQUIRED', shape);
            await finish(shape);
            expect(reads()).toBe(before + 2);
            expectAllHidden();
            await flush();
            expect(reads()).toBe(before + 2);
          });

          it.each(shapes)('reads once per sign-in while the recheck keeps being %s', async shape => {
            await openWithOlder();
            earlier = refusedWith('ACCOUNT_REAUTH_REQUIRED', shape);
            await recheck('quoted');
            vi.useFakeTimers();
            try {
              for (let round = 0; round < 3; round += 1) {
                const before = reads();
                await signIn();
                expect(reads()).toBe(before + 2);
                expectAllHidden();
                await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
                expect(reads()).toBe(before + 2);
              }
              earlier = earlierPage;
              await signIn();
              expectShown();
            } finally {
              cleanup();
              vi.useRealTimers();
            }
          });

          it.each(kinds.flatMap(kind => (['NOT_FOUND', 'PERMISSION_DENIED', 'OWNER_CHANGED'] as const)
            .flatMap(code => shapes.map(shape => [kind, code, shape] as const))))('does not read again on sign-in after another refusal (%s, %s, %s)', async (kind, code, shape) => {
            await openWithOlder();
            earlier = refusedWith(code, shape);
            await recheck(kind);
            const before = reads();
            await signIn();
            expect(reads()).toBe(before);
            expectAllHidden();
          });

          it.each(shapes)('does not read again on sign-in in a direct chat (%s)', async shape => {
            mocks.locationSearch = '?conversationKind=direct';
            await openWithOlder();
            earlier = refusedWith('AUTH_REQUIRED', shape);
            await recheck('quoted');
            const before = reads();
            await signIn();
            expect(reads()).toBe(before);
            expectShown();
          });

          it.each((['group', 'account', 'generation'] as const).flatMap(target => matrix.map(([kind, shape]) => [target, kind, shape] as const)))('does not arm a new %s with the old login refusal (%s, %s)', async (target, kind, shape) => {
            const view = await openWithOlder();
            const finish = holdLogin();
            await recheck(kind);
            const other = caughtUp({ ...(target === 'group' ? { id: 'g2' } : {}), messages: [msg({ id: 'other', sequence: 1101, content: 'Other scope' })] });
            if (target === 'group') mocks.groupId = 'g2';
            else if (target === 'account') mocks.ownerGeneration = { dataOwnerId: `refused-${++scope}`, generation: 2 };
            else mocks.ownerGeneration = { ...mocks.ownerGeneration, generation: 2 };
            mocks.cachedGroup = other;
            clearBotGroupDetails();
            live = () => ({ ok: true, group: other });
            view.rerender(groupView());
            await flush();
            await signIn();
            const before = reads();
            await finish(shape);
            await signIn();
            expect(reads()).toBe(before);
            expect(screen.getByText('Other scope')).toBeTruthy();
          });

          it.each(matrix)('does not arm a newer history with the old %s login refusal %s', async (kind, shape) => {
            await openWithOlder();
            const finish = holdLogin();
            await recheck(kind);
            earlier = timedOut;
            live = () => ({ ok: true, group: caughtUp({ historyRevision: 'rev-b', messages: [msg({ id: 'next', sequence: 1101, content: 'New history' })] }) });
            await push();
            const before = reads();
            await finish(shape);
            await signIn();
            expect(reads()).toBe(before);
            expect(screen.getByText('New history')).toBeTruthy();
          });
        });

        it('stays hidden when an attachment update arrives after the refusal', async () => {
          await openWithOlder();
          earlier = refusedAs('returned');
          await recheck('quoted');
          await push({ change: 'attachments', attachments: [{ id: 'late', kind: 'image', name: 'late.png' } as unknown as BotGroupDetail['messages'][number]['attachments'][number]] });
          expectAllHidden();
        });
      });

      it('does not acknowledge hidden messages as read', async () => {
        const manage = vi.fn(async () => ({ ok: true }));
        Object.assign(window.electronAPI.maker.chatServer, { manage });
        await refuse();
        fireEvent.scroll(screen.getByTestId('bot-group-timeline'));
        window.dispatchEvent(new Event('focus'));
        await flush();
        expect(manage).not.toHaveBeenCalled();
      });
    });
  });

  it('registers and unregisters RightSidebar in useLayoutEffect so switching group <-> companion DM never clobbers the returning sidebar', async () => {
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        id: 'g-sidebar',
        serverBacked: true,
        messages: [msg({ id: 'm-1', sequence: 1, content: 'hello group' })],
      }),
    });
    mocks.groupId = 'g-sidebar';

    let available = false;
    let sessionId: string | null = null;
    const collapsedBySession = new Map<string, boolean>([
      ['dm-session-1', false],
      ['bot-group:g-sidebar', false],
    ]);
    let collapsed = true;
    const bridge: RightSidebarHostBridge = {
      isCollapsed: () => collapsed,
      setAvailable: (next) => {
        available = next;
      },
      setSessionId: (next) => {
        sessionId = next;
        if (next) collapsed = collapsedBySession.get(next) ?? true;
      },
      setWorkdir: () => undefined,
    };

    function CompanionDmStub({ sid }: { sid: string }) {
      useLayoutEffect(() => {
        bridge.setAvailable(true);
        bridge.setSessionId(sid);
        return () => {
          bridge.setAvailable(false);
          bridge.setSessionId(null);
        };
      }, [sid]);
      return <div data-testid="dm-stub" />;
    }

    function Switcher({ mode }: { mode: 'group' | 'dm' }) {
      return (
        <Tooltip.Provider>
          <FeatureSidebarSlotProvider isCollapsed={false}>
            <RightSidebarHostProvider value={bridge}>
              {mode === 'group' ? <BotGroupChatView /> : <CompanionDmStub sid="dm-session-1" />}
            </RightSidebarHostProvider>
          </FeatureSidebarSlotProvider>
        </Tooltip.Provider>
      );
    }

    const view = render(<Switcher mode="group" />);
    await waitFor(() => expect(sessionId).toBe('bot-group:g-sidebar'));
    expect(available).toBe(true);
    expect(collapsed).toBe(false);

    view.rerender(<Switcher mode="dm" />);
    await act(async () => {});
    expect(available).toBe(true);
    expect(sessionId).toBe('dm-session-1');
    expect(collapsed).toBe(false);

    view.rerender(<Switcher mode="group" />);
    await waitFor(() => expect(sessionId).toBe('bot-group:g-sidebar'));
    expect(available).toBe(true);
    expect(collapsed).toBe(false);
    expect(view.container.querySelector('[data-markdown]')?.getAttribute('data-session-id')).toBe('bot-group:g-sidebar');
  });

  it('omits sidebar session context from group message markdown when the group is local-only', async () => {
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        id: 'g-local-links',
        serverBacked: false,
        messages: [msg({ id: 'm-local', sequence: 1, content: 'local https://example.com' })],
      }),
    });
    mocks.groupId = 'g-local-links';
    const bridge: RightSidebarHostBridge = {
      isCollapsed: () => true,
      setAvailable: () => undefined,
      setSessionId: () => undefined,
      setWorkdir: () => undefined,
    };
    const view = render(
      <Tooltip.Provider>
        <FeatureSidebarSlotProvider isCollapsed={false}>
          <RightSidebarHostProvider value={bridge}>
            <BotGroupChatView />
          </RightSidebarHostProvider>
        </FeatureSidebarSlotProvider>
      </Tooltip.Provider>,
    );
    await waitFor(() => expect(view.container.querySelector('[data-markdown]')).not.toBeNull());
    expect(view.container.querySelector('[data-markdown]')?.getAttribute('data-session-id')).toBeNull();
  });

  it('preserves standard chat layout for legacy pre-switch messages and renders a mode-switch boundary divider before post-switch topic cards', async () => {
    mocks.groupId = 'g-legacy-switch';
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        id: 'g-legacy-switch',
        serverBacked: true,
        supportsTopicMode: true,
        chatMode: 'topic',
        chatModeChangedSeq: '3',
        messages: [
          msg({ id: 'old-1', sequence: 1, serverSequence: '1', content: 'Historical message before switch' }),
          msg({ id: 'old-2', sequence: 2, serverSequence: '2', content: 'Second legacy message' }),
          msg({ id: 'new-3', sequence: 3, serverSequence: '3', title: 'First Topic', content: 'Post-switch topic body' }),
        ],
      }),
    });

    render(<Tooltip.Provider><FeatureSidebarSlotProvider isCollapsed={false}><BotGroupChatView /></FeatureSidebarSlotProvider></Tooltip.Provider>);
    await screen.findByText('Historical message before switch');
    await screen.findByText('Post-switch topic body');

    expect(screen.getByTestId('bot-group-chat-mode-divider')).toBeTruthy();
    expect(screen.getAllByTestId('bot-group-topic-card')).toHaveLength(1);
    expect(within(screen.getByTestId('bot-group-topic-card')).getByText('First Topic')).toBeTruthy();
  });

  it('highlights the active topic card or standard message row while its thread is open and clears when closed', async () => {
    mocks.groupId = 'g-active-highlight';
    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        id: 'g-active-highlight',
        serverBacked: true,
        supportsTopicMode: true,
        chatMode: 'topic',
        chatModeChangedSeq: '2',
        messages: [
          msg({ id: 'legacy-1', sequence: 1, serverSequence: '1', content: 'Legacy standard message', replyCount: 2 }),
          msg({ id: 'topic-1', sequence: 2, serverSequence: '2', title: 'Topic One', content: 'First topic body', replyCount: 1 }),
          msg({ id: 'topic-2', sequence: 3, serverSequence: '3', title: 'Topic Two', content: 'Second topic body', replyCount: 3 }),
        ],
      }),
    });

    const { container } = render(
      <Tooltip.Provider>
        <FeatureSidebarSlotProvider isCollapsed={false}>
          <BotGroupChatView />
        </FeatureSidebarSlotProvider>
      </Tooltip.Provider>,
    );
    await screen.findByText('Topic One');
    await screen.findByText('Topic Two');

    const rowOf = (id: string) => container.querySelector<HTMLElement>(`[data-bot-group-message-id="${id}"]`)!;
    const cardOf = (id: string) => rowOf(id).querySelector<HTMLElement>('[data-testid="bot-group-topic-card"]')!;
    const replyBarOf = (id: string) => rowOf(id).querySelector<HTMLElement>('[data-testid="bot-group-topic-reply-bar"]')!;

    expect(rowOf('topic-1').getAttribute('data-thread-active')).toBeNull();
    expect(cardOf('topic-1').getAttribute('data-thread-active')).toBeNull();

    fireEvent.click(replyBarOf('topic-1'));
    await waitFor(() => expect(cardOf('topic-1').getAttribute('data-thread-active')).toBe('true'));
    expect(rowOf('topic-1').getAttribute('data-thread-active')).toBe('true');
    expect(replyBarOf('topic-1').getAttribute('aria-expanded')).toBe('true');
    expect(cardOf('topic-2').getAttribute('data-thread-active')).toBeNull();
    expect(rowOf('legacy-1').getAttribute('data-thread-active')).toBeNull();

    fireEvent.click(replyBarOf('topic-2'));
    await waitFor(() => expect(cardOf('topic-2').getAttribute('data-thread-active')).toBe('true'));
    expect(cardOf('topic-1').getAttribute('data-thread-active')).toBeNull();
    expect(replyBarOf('topic-1').getAttribute('aria-expanded')).toBeNull();
    expect(replyBarOf('topic-2').getAttribute('aria-expanded')).toBe('true');

    const legacyPreview = rowOf('legacy-1').querySelector<HTMLElement>('[data-thread-preview="legacy-1"]')!;
    fireEvent.click(legacyPreview);
    await waitFor(() => expect(rowOf('legacy-1').getAttribute('data-thread-active')).toBe('true'));
    expect(legacyPreview.getAttribute('aria-expanded')).toBe('true');
    expect(cardOf('topic-2').getAttribute('data-thread-active')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
    await waitFor(() => expect(rowOf('legacy-1').getAttribute('data-thread-active')).toBeNull());
    expect(cardOf('topic-1').getAttribute('data-thread-active')).toBeNull();
    expect(cardOf('topic-2').getAttribute('data-thread-active')).toBeNull();
  });

  it('syncs the left selected block highlight with the native right-sidebar group-thread tab and clears on collapse', async () => {
    const { addTab, closeTab } = await import('@/features/right-sidebar/store');
    mocks.groupId = 'g-native-highlight';
    const session = 'bot-group:g-native-highlight';
    const tab = await addTab(session, 'group-thread', { groupId: 'g-native-highlight', rootId: 'topic-n1' });
    onTestFinished(async () => { await closeTab(session, tab.id); });

    mocks.getBotGroup.mockResolvedValue({
      ok: true,
      group: detail({
        id: 'g-native-highlight',
        serverBacked: true,
        supportsTopicMode: true,
        chatMode: 'topic',
        messages: [
          msg({ id: 'topic-n1', sequence: 1, serverSequence: '1', title: 'Native Topic 1', content: 'Body 1' }),
          msg({ id: 'topic-n2', sequence: 2, serverSequence: '2', title: 'Native Topic 2', content: 'Body 2' }),
        ],
      }),
    });

    let collapsed = false;
    const listeners = new Set<() => void>();
    const bridge: RightSidebarHostBridge = {
      isCollapsed: () => collapsed,
      subscribeCollapsed: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      setAvailable: vi.fn(),
      setSessionId: vi.fn(),
      setWorkdir: vi.fn(),
    };

    const { container } = render(
      <Tooltip.Provider>
        <FeatureSidebarSlotProvider isCollapsed={false}>
          <RightSidebarHostProvider value={bridge}>
            <BotGroupChatView />
          </RightSidebarHostProvider>
        </FeatureSidebarSlotProvider>
      </Tooltip.Provider>,
    );
    await screen.findByText('Native Topic 1');

    const card1 = () => container.querySelector<HTMLElement>('[data-bot-group-message-id="topic-n1"] [data-testid="bot-group-topic-card"]')!;
    const card2 = () => container.querySelector<HTMLElement>('[data-bot-group-message-id="topic-n2"] [data-testid="bot-group-topic-card"]')!;

    await waitFor(() => expect(card1().getAttribute('data-thread-active')).toBe('true'));
    expect(card2().getAttribute('data-thread-active')).toBeNull();

    act(() => {
      collapsed = true;
      for (const listener of listeners) listener();
    });
    await waitFor(() => expect(card1().getAttribute('data-thread-active')).toBeNull());
  });
});

it.each(['standard', 'topic'] as const)('explains a group message held behind a refused one without adding actions (%s)', async chatMode => {
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, chatMode, topicPostPermission: 'all' }) });
  const row = (clientId: string, queueOrdinal: number, patch: Partial<BotGroupOutboxStoredEntry> = {}): BotGroupOutboxStoredEntry => ({
    input: { groupId: 'g1', clientId, text: clientId, mentions: { all: false, botIds: [] } }, signature: clientId, draft: clientId,
    tracked: [], files: [], attachments: [], attachmentScope: botGroupAttachmentScope('g1'), createdAt: 1, after: 0, status: 'sending',
    retryable: true, coordinated: true, entryRevision: 1, queueOrdinal, enqueueOperationId: clientId, ...patch,
  });
  const refused = row('refused', 1, { status: 'failed', retryable: false, errorKey: 'bots.groupChat.errors.permissionDenied' });
  let stored = [refused, row('waiting', 2)];
  let revision = 1;
  window.electronAPI.maker.botGroupOutbox = async () => stored;
  window.electronAPI.maker.botGroupOutboxCommand = async request => {
    if (request.action === 'remove') { stored = stored.filter(entry => entry.input.clientId !== request.clientId); revision += 1; }
    return { ok: true, owner: request.owner, instanceId: 'waiting-test', revision, entries: stored, accepted: true };
  };
  const input = { groupId: 'g1', clientId: 'waiting', text: 'waiting', mentions: { all: false, botIds: [] } };
  await enqueueBotGroupSend({ input, signature: 'waiting', draft: 'waiting', tracked: [], files: [],
    attachmentScope: botGroupAttachmentScope('g1') });
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  renderView();
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  const hint = screen.getByText('bots.groupChat.outbox.waitingForFailed');
  const [failed, waiting] = screen.getAllByTestId('bot-group-outbox');
  expect(waiting!.contains(hint)).toBe(true);
  expect(within(waiting!).getByRole('status').contains(hint)).toBe(true);
  expect(within(waiting!).getByText('bots.groupChat.outbox.sending')).toBeTruthy();
  expect(waiting!.getAttribute('data-status')).toBe('sending');
  expect(waiting!.getAttribute('aria-busy')).toBeNull();
  expect(within(waiting!).queryAllByRole('button')).toHaveLength(0);
  expect(within(failed!).queryByText('bots.groupChat.outbox.waitingForFailed')).toBeNull();
  const faded = (element: Element | null) => element?.closest('.opacity-60') ?? null;
  const body = () => within(screen.getByTestId('bot-group-outbox')).getByTestId(chatMode === 'topic' ? 'bot-group-topic-card' : 'bot-group-self-bubble');
  const waitingBody = within(waiting!).getByTestId(chatMode === 'topic' ? 'bot-group-topic-card' : 'bot-group-self-bubble');
  expect(hint.parentElement!.classList.contains('text-[var(--text-secondary-mid)]')).toBe(true);
  expect(faded(hint)).toBeNull();
  expect(faded(waitingBody)).not.toBeNull();
  expect(faded(faded(waitingBody)!.parentElement)).toBeNull();
  expect(faded(within(failed!).getByTestId(waitingBody.dataset.testid!))).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(within(waiting!).getByText('bots.groupChat.outbox.waitingForFailed')).toBeTruthy();
  await act(async () => discardFailedBotGroupSend(getBotGroupOutbox('g1')[0]!, mocks.ownerGeneration));
  expect(screen.queryByText('bots.groupChat.outbox.waitingForFailed')).toBeNull();
  expect(screen.getByTestId('bot-group-outbox').getAttribute('aria-busy')).toBe('true');
  expect(screen.getByText('bots.groupChat.outbox.sending')).toBeTruthy();
  expect(faded(body())).not.toBeNull();
  expect(faded(faded(body())!.parentElement)).toBeNull();
  expect(faded(screen.getByText('bots.groupChat.outbox.sending'))).toBe(faded(body()));
  expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
  const status = () => within(screen.getByTestId('bot-group-outbox')).getByRole('status');
  expect(status().classList.contains('sr-only')).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
  expect(status().classList.contains('sr-only')).toBe(true);
  expect(screen.queryByText('bots.groupChat.outbox.awaitingConfirmation')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(status().classList.contains('sr-only')).toBe(false);
  expect(within(status()).getByText('bots.groupChat.outbox.awaitingConfirmation')).toBeTruthy();
});

it('keeps the pasted ordered list start when the document has content outside the selected list', async () => {
  const draft = '7. first item\n8. second item\n尾注';
  saveDraft(botGroupAttachmentScope('g1'), { attachments: [], text: botGroupDraftDoc(draft) });
  renderView();
  const input = await screen.findByRole('textbox') as HTMLElement & { editor: Editor };
  const items = Array.from(input.querySelectorAll('ol > li > p'), p => p.firstChild!);
  expect(items).toHaveLength(2);
  const { editor } = input;
  const firstFrom = editor.view.posAtDOM(items[0]!, 0);
  const secondFrom = editor.view.posAtDOM(items[1]!, 0);
  const secondTo = secondFrom + 'second item'.length;
  act(() => { input.focus(); editor.commands.setTextSelection({ from: secondFrom, to: secondTo }); });
  const formats = new Map<string, string>();
  fireEvent.copy(input, { clipboardData: { clearData: () => formats.clear(), getData: (type: string) => formats.get(type) ?? '', setData: (type: string, text: string) => formats.set(type, text) } });
  expect(formats.get('text/plain')).toBe('8. second item');
  act(() => { input.focus(); editor.commands.setTextSelection({ from: firstFrom, to: secondTo }); });
  fireEvent.paste(input, { clipboardData: { items: [], getData: (type: string) => type === 'text/plain' ? formats.get('text/plain')! : '' } });
  expect(input.querySelector('ol')?.getAttribute('start')).toBe('8');
  expect(input.querySelector('ol > li')?.textContent).toBe('second item');
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(mocks.sendBotGroupMessage.mock.calls[0]?.[0].text).toBe('8. second item\n尾注'));
});
