/** @vitest-environment jsdom */

import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { shareSelectionStore } from '@/components/chat/shareSelectionStore';
import { clearDraft, getDraft } from '@/lib/composerDraftStore';
import { BOT_GROUP_ATTACHMENT_MAX_BYTES } from '@/hooks/useGroupAttachmentDrop';
import type { BotGroupDetail, BotGroupMessageView } from '../../../../shared/botGroupChat';
import { botGroupAttachmentScope, botGroupThreadDraftKey } from '../botGroupAttachments';
import { ChatThreadPanel } from '../ChatThreadPanel';
import { BotGroupChatView } from '../BotGroupChatView';
import { FeatureSidebarSlotProvider } from '../../feature-context';
import { clearBotGroupDetails } from '../botGroupDetailCache';
import { botGroupSidebarSessionId } from '../botGroupSidebarSession';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { RightSidebarShell } from '../../right-sidebar/RightSidebarShell';
import { _resetStore, closeTab } from '../../right-sidebar/store';
import { openGroupThreadTab } from '../../right-sidebar/lib/openTopicTab';

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  groupId: 'g1',
  navigate: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  getBotGroup: vi.fn(),
  sendBotGroupMessage: vi.fn(),
  thread: vi.fn(),
  editMessage: vi.fn(),
  reply: vi.fn(),
  shareToMain: vi.fn(),
  classifyPath: vi.fn(),
  cacheImageFromPath: vi.fn(),
  filePaths: new Map<File, string>(),
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: mocks.t,
    i18n: { language: 'en-US', resolvedLanguage: 'en' },
  }),
}));

vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useLocation: () => ({ pathname: `/bots/groups/${mocks.groupId}`, search: '', key: 'initial', state: null }),
  useNavigate: () => mocks.navigate,
  useNavigationType: () => 'POP',
  useParams: () => ({ groupId: mocks.groupId }),
}));

vi.mock('@/features/cc-agent/hooks/useRemoteSessionSync', () => ({ useRemoteSessionSync: () => {} }));
vi.mock('@/lib/toast', () => ({
  toast: {
    warning: mocks.toastWarning,
    error: mocks.toastError,
    info: mocks.toastInfo,
    success: mocks.toastSuccess,
  },
}));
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
    }),
  };
});

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 0 });
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

function makeMessage(overrides: Partial<BotGroupMessageView> = {}): BotGroupMessageView {
  return {
    id: 'root-1',
    sequence: 1,
    kind: 'message',
    authorKind: 'user',
    authorBotId: null,
    authorName: 'Alice',
    content: 'Topic root message',
    mentions: { all: false, botIds: [] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeGroup(overrides: Partial<BotGroupDetail> = {}): BotGroupDetail {
  const root = makeMessage();
  return {
    id: 'g1',
    name: 'Test Group',
    serverBacked: true,
    replyMode: 'all',
    speakingMode: 'auto',
    members: [
      {
        actorId: 'me',
        botId: 'me',
        actorKind: 'human',
        isSelf: true,
        role: 'owner',
        name: 'Alice',
        avatar: '',
        avatarColor: 'blue',
        status: 'active',
      },
      {
        botId: 'bot-1',
        name: 'Aster',
        avatar: '',
        avatarColor: 'green',
        status: 'active',
        isOwned: true,
      },
    ],
    organizerBotId: 'bot-1',
    projectDir: null,
    messages: [root],
    round: {
      roundId: null,
      status: 'idle',
      roundLimit: 1,
      turns: 0,
      speakers: [],
    },
    openPlan: null,
    plans: [],
    threads: [],
    historyRevision: 'rev-1',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  } as BotGroupDetail;
}

function makeDiskFile(name: string, type = 'application/pdf', size = 256): File {
  const file = new File(['hello'], name, { type });
  Object.defineProperty(file, 'size', { value: size });
  mocks.filePaths.set(file, `/tmp/${name}`);
  return file;
}

function makeFileTransfer(files: File[], opts?: { isDirectory?: boolean; unclassified?: boolean }) {
  const items = opts?.unclassified
    ? []
    : files.map((file) => ({
        kind: 'file',
        type: file.type,
        getAsFile: () => file,
        webkitGetAsEntry: () => ({ isDirectory: opts?.isDirectory ?? false }),
      }));
  return {
    types: ['Files'],
    files,
    items,
    getData: () => '',
    dropEffect: 'none',
  };
}

function installElectronApi() {
  const noopUnsub = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('electronAPI', {
    onRsbBrowserCommand: () => noopUnsub,
    onSelectionContextMenuAddToChat: () => () => {},
    platform: 'darwin',
    getFilePath: (file: File) => mocks.filePaths.get(file) ?? '',
    getFileThumbnail: vi.fn(async () => null),
    cacheImageFromPath: mocks.cacheImageFromPath,
    cleanupCachedImages: vi.fn(async () => {}),
    localDb: {
      sessionShare: {
        classifyPath: mocks.classifyPath,
      },
      bots: {
        readState: {
          get: vi.fn(async () => ({ ownerId: 'account-a', positions: {} })),
          update: vi.fn(async () => ({ ownerId: 'account-a', positions: {} })),
          onChanged: () => noopUnsub,
        },
      },
    },
    maker: {
      onBotGroupChanged: () => noopUnsub,
      onBotGroupOutboxChanged: () => noopUnsub,
      onBotGroupMaskChanged: () => noopUnsub,
      getBotGroup: mocks.getBotGroup,
      listBotGroups: vi.fn(async () => ({ ok: true, groups: [] })),
      sendBotGroupMessage: mocks.sendBotGroupMessage,
      listBotGroupOutbox: vi.fn(async () => ({ ok: true, entries: [] })),
      getBotGroupMask: vi.fn(async () => ({ ok: true, active: false })),
      chatServer: {
        thread: mocks.thread,
        editMessage: mocks.editMessage,
        reply: mocks.reply,
        shareToMain: mocks.shareToMain,
        reactors: vi.fn(async () => ({ ok: true, reactors: [] })),
        reactorsPage: vi.fn(async () => ({ ok: true, reactors: [] })),
        readers: vi.fn(async () => ({ ok: true, readers: null })),
        followThread: vi.fn(async () => ({ ok: true, following: true })),
        listMentionHistory: vi.fn(async () => ({ ok: true, unreadMentions: [], history: [] })),
        markMentionsRead: vi.fn(async () => ({ ok: true })),
      },
    },
    onAuthStateChange: () => noopUnsub,
    deviceLink: {
      listDevices: vi.fn(async () => []),
      onPresenceChanged: () => noopUnsub,
      onStatusChanged: () => noopUnsub,
      getControlledState: vi.fn(async () => ({ controllers: [] })),
      onControlledChanged: () => noopUnsub,
    },
    ghosts: {
      listSync: () => ({ ghosts: [] }),
      onChanged: () => noopUnsub,
      onRuntimeChanged: () => noopUnsub,
      onUiContributionsChanged: () => noopUnsub,
    },
    appearanceSettings: {
      getSync: () => ({}),
      onChanged: () => noopUnsub,
    },
    voiceInput: {
      getDataSnapshot: () => ({ settings: { shortcut: '' }, history: [] }),
      onDataChanged: () => noopUnsub,
      onEvent: () => noopUnsub,
    },
  });
}

describe('ChatThreadPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.filePaths.clear();
    clearBotGroupDetails();
    clearDraft(botGroupAttachmentScope('g1'));
    clearDraft(botGroupThreadDraftKey('g1', 'root-1'));
    clearDraft(botGroupThreadDraftKey('g1', 'root-2'));
    shareSelectionStore.exit();
    mocks.classifyPath.mockResolvedValue({ kind: 'other' });
    mocks.cacheImageFromPath.mockResolvedValue({ url: 'xdt-image://cache/img.png', filename: 'img.png' });
    mocks.reply.mockResolvedValue({ ok: true, messageId: 'reply-1' });
    mocks.shareToMain.mockResolvedValue({ ok: true, messageId: 'share-1' });
    installElectronApi();
  });

  afterEach(() => {
    cleanup();
    shareSelectionStore.exit();
    vi.unstubAllGlobals();
  });

  const copyFailure = { ok: false, errorCode: 'SERVICE_ERROR' };
  const copySuccess = { ok: true, messageId: 'receipt', alreadyShared: false };
  const retryCopy = () => screen.getByRole<HTMLButtonElement>('button', { name: 'bots.groupChat.server.thread.retryPost' });
  function deferCopy() {
    let resolve!: (result: unknown) => void;
    mocks.shareToMain.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    return (result: unknown) => act(async () => resolve(result));
  }
  function openCopies(id: string, replies: BotGroupMessageView[] = []) {
    const root = makeMessage({ id });
    mocks.thread.mockResolvedValue({ ok: true, root, replies, hasMore: false, following: true });
    const panel = (overrides: Partial<BotGroupDetail> = {}) => (
      <Tooltip.Provider>
        <ChatThreadPanel group={makeGroup({ messages: [root], ...overrides })} rootId={id} onClose={vi.fn()} />
      </Tooltip.Provider>
    );
    return { panel, ...render(panel()) };
  }
  async function submitCopy(id: string) {
    mocks.reply.mockResolvedValueOnce({ ok: true, messageId: id });
    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value: 'copy ' + id } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledWith({ groupId: 'g1', messageId: id }));
  }

  it.each(['B', null])('retries reversed failures in submission order after reopening with %s visible', async visible => {
    const id = 'ordered-' + String(visible);
    const first = openCopies(id);
    const finishA = deferCopy();
    const finishB = deferCopy();
    await submitCopy('A');
    await submitCopy('B');
    await finishB(copyFailure);
    await finishA(copyFailure);
    first.unmount();
    openCopies(id, visible ? [makeMessage({ id: visible, sequence: 11, threadRootId: id })] : []);
    await screen.findByRole('textbox');
    mocks.shareToMain.mockClear();
    fireEvent.click(retryCopy());
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledTimes(2));
    expect(mocks.shareToMain.mock.calls.map(([input]) => input.messageId)).toEqual(['A', 'B']);
  });

  it('keeps original positions across retries during a pending share and partial success', async () => {
    openCopies('retry-original-positions');
    const finishA = deferCopy();
    mocks.shareToMain.mockResolvedValue(copyFailure);
    await submitCopy('A');
    await submitCopy('B');
    fireEvent.click(retryCopy());
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledTimes(3));
    await submitCopy('C');
    await finishA(copyFailure);
    mocks.shareToMain.mockClear().mockImplementation(async ({ messageId }) => messageId === 'B' ? copySuccess : copyFailure);
    fireEvent.click(retryCopy());
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledTimes(3));
    expect(mocks.shareToMain.mock.calls.map(([input]) => input.messageId)).toEqual(['A', 'B', 'C']);
    mocks.shareToMain.mockClear().mockResolvedValue(copySuccess);
    fireEvent.click(retryCopy());
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledTimes(2));
    expect(mocks.shareToMain.mock.calls.map(([input]) => input.messageId)).toEqual(['A', 'C']);
  });

  it('uses authoritative thread sequence when the loaded timeline differs from submission order', async () => {
    const id = 'order-from-thread';
    const first = openCopies(id);
    mocks.shareToMain.mockResolvedValue(copyFailure);
    await submitCopy('B');
    await submitCopy('A');
    first.unmount();
    openCopies(id, ['A', 'B'].map((name, i) => makeMessage({ id: name, content: name, sequence: 10 + i, threadRootId: id })));
    await screen.findByText('A');
    mocks.shareToMain.mockClear().mockResolvedValue(copySuccess);
    fireEvent.click(retryCopy());
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledTimes(2));
    expect(mocks.shareToMain.mock.calls.map(([input]) => input.messageId)).toEqual(['A', 'B']);
  });

  it('keeps ordered failed copies across same-owner repair and clears them when switching accounts', async () => {
    const initial = getDataOwnerGeneration();
    onTestFinished(() => setDataOwnerGeneration(initial.dataOwnerId, initial.generation));
    setDataOwnerGeneration('account-a', 1);
    const id = 'repair-and-switch';
    const first = openCopies(id);
    const finishA = deferCopy();
    const finishB = deferCopy();
    await submitCopy('A');
    await submitCopy('B');
    await finishB(copyFailure);
    await finishA(copyFailure);
    first.unmount();

    setDataOwnerGeneration('account-a', 2);
    const repaired = openCopies(id);
    await screen.findByRole('textbox');
    expect(retryCopy()).toBeTruthy();
    mocks.shareToMain.mockClear().mockResolvedValue(copySuccess);
    fireEvent.click(retryCopy());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'bots.groupChat.server.thread.retryPost' })).toBeNull());
    expect(mocks.shareToMain.mock.calls.map(([input]) => input.messageId)).toEqual(['A', 'B']);

    mocks.shareToMain.mockClear().mockResolvedValue(copyFailure);
    await submitCopy('C');
    await waitFor(() => expect(retryCopy()).toBeTruthy());
    repaired.unmount();

    setDataOwnerGeneration('account-b', 3);
    openCopies(id);
    await screen.findByRole('textbox');
    expect(screen.queryByRole('button', { name: 'bots.groupChat.server.thread.retryPost' })).toBeNull();
  });

  async function editFirstReply(groupId: string) {
    const group = makeGroup({ id: groupId });
    const sessionId = botGroupSidebarSessionId(group.id);
    const owner = getDataOwnerGeneration();
    onTestFinished(() => {
      clearDraft(botGroupThreadDraftKey(group.id, 'first'));
      _resetStore();
      setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
    });
    let reply = makeMessage({
      id: 'editable', isSelf: true, sequence: 2, threadRootId: 'first', revision: 1, content: 'Sent reply',
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group });
    mocks.thread.mockImplementation(async ({ rootId }: { rootId: string }) => ({
      ok: true, root: makeMessage({ id: rootId, content: rootId }), replies: rootId === 'first' ? [reply] : [],
      hasMore: false, following: true, historyRevision: group.historyRevision,
    }));
    const activate = async (rootId: string) => {
      await act(async () => { await openGroupThreadTab({ groupId, rootId }); });
    };
    const tabId = await openGroupThreadTab({ groupId, rootId: 'first' });
    const { container } = render(
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <RightSidebarShell sessionId={sessionId} workdir="" remoteHostId={null} isMac={false} />
        </ConfirmDialogProvider>
      </Tooltip.Provider>,
    );
    const row = (await screen.findByText('Sent reply')).closest<HTMLElement>('[data-bot-group-message-id="editable"]')!;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Ordinary draft' } });
    const more = within(row).getByLabelText('chat.messageActionBar.moreActions');
    fireEvent.keyDown(more, { key: 'Enter' });
    fireEvent.click(await screen.findByText('chat.messageActionBar.edit'));
    const input = await screen.findByTestId('bot-group-edit-input');
    fireEvent.change(input, { target: { value: 'Still editing' } });
    const evict = async () => {
      await activate('second');
      await activate('third');
      await activate('fourth');
    };
    return {
      activate, evict, input, container,
      close: () => act(async () => { await closeTab(sessionId, tabId); }),
      update: (patch: Partial<BotGroupMessageView>) => { reply = { ...reply, ...patch, revision: 2 }; },
    };
  }

  it('restores an inline edit independently of the reply draft after a fourth topic evicts the panel', async () => {
    const { activate, evict, input, container, update } = await editFirstReply('editing-group');
    await activate('second');
    await activate('third');
    expect(input.isConnected).toBe(true);
    await activate('fourth');
    expect(input.isConnected).toBe(false);
    expect(container.querySelectorAll('aside')).toHaveLength(3);
    expect(screen.queryByTestId('bot-group-edit-input')).toBeNull();
    await activate('first');
    expect(await screen.findByTestId('bot-group-edit-input')).toHaveProperty('value', 'Still editing');
    expect(screen.getByDisplayValue('Ordinary draft')).toBeTruthy();
    expect(mocks.editMessage).not.toHaveBeenCalled();
    await evict();
    update({ content: 'Remote revision' });
    await activate('first');
    expect(await screen.findByTestId('bot-group-edit-conflict')).toBeTruthy();
    expect(screen.getByTestId('bot-group-edit-input')).toHaveProperty('value', 'Still editing');
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.cancel' }));
    await evict();
    await activate('first');
    expect(await screen.findByText('Remote revision')).toBeTruthy();
    expect(screen.queryByTestId('bot-group-edit-input')).toBeNull();
    expect(mocks.editMessage).not.toHaveBeenCalled();
  });

  it.each(['away', 'back'])('settles a pending save when the topic is %s after eviction', async timing => {
    const { evict, activate, update } = await editFirstReply(`saving-${timing}`);
    let finishSave!: () => void;
    mocks.editMessage.mockImplementationOnce(() => new Promise(resolve => {
      finishSave = () => resolve({ ok: true, revision: 2 });
    }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.edit.save' }));
    expect(mocks.editMessage).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'editable', text: 'Still editing', expectedRevision: 1,
    }));
    await evict();
    if (timing === 'back') {
      await activate('first');
      expect(await screen.findByRole('button', { name: 'bots.groupChat.server.edit.save' })).toHaveProperty('disabled', true);
    }
    update({ content: 'Still editing' });
    await act(async () => finishSave());
    if (timing === 'away') await activate('first');
    expect(await screen.findByText('Still editing')).toBeTruthy();
    expect(screen.queryByTestId('bot-group-edit-input')).toBeNull();
    expect(mocks.editMessage).toHaveBeenCalledOnce();
  });

  it.each(['close', 'owner', 'access', 'author'])('discards the evicted edit on %s', async reason => {
    const { evict, activate, close, update } = await editFirstReply(`editing-${reason}`);
    await evict();
    if (reason === 'close') await close();
    if (reason === 'owner') act(() => setDataOwnerGeneration(getDataOwnerGeneration().dataOwnerId));
    if (reason === 'author') {
      update({ isSelf: false });
      await activate('first');
      await screen.findByText('Sent reply');
      await evict();
      update({ isSelf: true });
    }
    if (reason === 'access') {
      mocks.thread.mockResolvedValueOnce({ ok: false, errorCode: 'FORBIDDEN' });
      await activate('first');
      await screen.findByText('bots.groupChat.server.notAllowed');
      await evict();
    }
    await activate('first');
    expect(await screen.findByText('Sent reply')).toBeTruthy();
    expect(screen.queryByTestId('bot-group-edit-input')).toBeNull();
  });

  it('SC1: drops a PDF into ChatThreadPanel, shows overlay and draft chip, and sends only to the thread', async () => {
    const group = makeGroup();
    const root = group.messages[0]!;
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false, following: true });

    const { container } = render(
      <Tooltip.Provider>
        <ChatThreadPanel group={group} rootId="root-1" onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    await screen.findByRole('textbox');

    const aside = container.querySelector('aside')!;
    const pdf = makeDiskFile('report.pdf', 'application/pdf', 2048);
    const dataTransfer = makeFileTransfer([pdf]);

    fireEvent.dragEnter(aside, { dataTransfer });
    expect(screen.getByTestId('bot-group-thread-drop-overlay')).toBeTruthy();
    expect(screen.getByTestId('bot-group-drop-hint')).toBeTruthy();

    fireEvent.drop(aside, { dataTransfer });
    expect(screen.queryByTestId('bot-group-thread-drop-overlay')).toBeNull();
    expect(screen.queryByTestId('bot-group-drop-hint')).toBeNull();
    expect(await screen.findByText('report.pdf')).toBeTruthy();

    const sendButton = screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' });
    fireEvent.click(sendButton);

    await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
    expect(mocks.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: 'g1',
        rootId: 'root-1',
        attachments: [expect.objectContaining({ name: 'report.pdf', path: '/tmp/report.pdf' })],
      }),
    );
    expect(mocks.sendBotGroupMessage).not.toHaveBeenCalled();
    expect(mocks.shareToMain).not.toHaveBeenCalled();
  });

  it('preserves alsoSend checkbox state across drop and shares pure attachment reply to main when checked', async () => {
    const group = makeGroup();
    const root = group.messages[0]!;
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false, following: true });

    const { container } = render(
      <Tooltip.Provider>
        <ChatThreadPanel group={group} rootId="root-1" embedded onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    await screen.findByRole('textbox');

    const checkbox = screen.getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    const aside = container.querySelector('aside')!;
    const pdf = makeDiskFile('summary.pdf', 'application/pdf', 512);
    fireEvent.drop(aside, { dataTransfer: makeFileTransfer([pdf]) });
    expect(await screen.findByText('summary.pdf')).toBeTruthy();
    expect(checkbox.checked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledWith({ groupId: 'g1', messageId: 'reply-1' }));
  });

  it.each([
    { label: 'locked', rootOverride: { locked: true }, groupOverride: {}, sharing: false, rootLoaded: true },
    { label: 'deleted', rootOverride: { deleted: true }, groupOverride: {}, sharing: false, rootLoaded: true },
    { label: 'readOnly', rootOverride: {}, groupOverride: { archived: true }, sharing: false, rootLoaded: true },
    { label: 'sharing', rootOverride: {}, groupOverride: {}, sharing: true, rootLoaded: true },
    { label: 'rootNotLoaded', rootOverride: {}, groupOverride: { messages: [] }, sharing: false, rootLoaded: false },
  ])('SC2: rejects drop when thread is $label, prevents default and does not bubble to window', async ({
    rootOverride,
    groupOverride,
    sharing,
    rootLoaded,
  }) => {
    const root = makeMessage(rootOverride);
    const group = makeGroup({
      messages: rootLoaded ? [root] : [],
      ...groupOverride,
    });
    mocks.thread.mockImplementation(() =>
      rootLoaded
        ? Promise.resolve({ ok: true, root, replies: [], hasMore: false, following: true })
        : new Promise(() => {}),
    );
    if (sharing) {
      shareSelectionStore.enter('bot-group:g1:thread:root-1', 'root-1');
    }

    const windowDropSpy = vi.fn();
    window.addEventListener('drop', windowDropSpy);
    try {
      const { container } = render(
        <Tooltip.Provider>
          <ChatThreadPanel group={group} rootId="root-1" onClose={vi.fn()} />
        </Tooltip.Provider>,
      );
      if (rootLoaded) {
        await waitFor(() => expect(mocks.thread).toHaveBeenCalledOnce());
        await act(async () => {
          await Promise.resolve();
        });
      }
      const aside = container.querySelector('aside')!;
      const folder = makeDiskFile('project-dir', '', 0);
      const dataTransfer = makeFileTransfer([folder], { unclassified: true });

      fireEvent.dragEnter(aside, { dataTransfer });
      expect(screen.queryByTestId('bot-group-thread-drop-overlay')).toBeNull();

      const dropEvent = createEvent.drop(aside, { dataTransfer });
      fireEvent(aside, dropEvent);

      expect(dropEvent.defaultPrevented).toBe(true);
      expect(windowDropSpy).not.toHaveBeenCalled();
      expect(getDraft(botGroupThreadDraftKey('g1', 'root-1'))?.attachments ?? []).toHaveLength(0);
    } finally {
      window.removeEventListener('drop', windowDropSpy);
    }
  });

  it('SC4 & SC5 & SC6: ignores web links, warns on directory via classifyPath, and enforces 20-file & 100 MiB limits', async () => {
    const group = makeGroup();
    const root = group.messages[0]!;
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false, following: true });

    const { container } = render(
      <Tooltip.Provider>
        <ChatThreadPanel group={group} rootId="root-1" onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    await screen.findByRole('textbox');
    const aside = container.querySelector('aside')!;

    const linkTransfer = {
      types: ['text/uri-list'],
      files: [],
      items: [],
      getData: (type: string) => (type === 'text/uri-list' ? 'https://example.com' : ''),
      dropEffect: 'none',
    };
    fireEvent.dragEnter(aside, { dataTransfer: linkTransfer });
    expect(screen.queryByTestId('bot-group-thread-drop-overlay')).toBeNull();
    fireEvent.drop(aside, { dataTransfer: linkTransfer });
    expect(getDraft(botGroupThreadDraftKey('g1', 'root-1'))?.attachments ?? []).toHaveLength(0);

    mocks.classifyPath.mockResolvedValueOnce({ kind: 'directory' });
    const dir = makeDiskFile('folder-drop', '', 0);
    fireEvent.drop(aside, { dataTransfer: makeFileTransfer([dir], { unclassified: true }) });
    await waitFor(() =>
      expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.composer.folderNotSupported'),
    );
    expect(getDraft(botGroupThreadDraftKey('g1', 'root-1'))?.attachments ?? []).toHaveLength(0);

    const huge = makeDiskFile('huge.pdf', 'application/pdf', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1);
    fireEvent.drop(aside, { dataTransfer: makeFileTransfer([huge]) });
    expect(await screen.findByText('bots.groupChat.errors.attachmentTooLarge')).toBeTruthy();
    expect(screen.queryByText('huge.pdf')).toBeNull();

    const files21 = Array.from({ length: 21 }, (_, idx) => makeDiskFile(`f-${idx}.pdf`, 'application/pdf', 128));
    fireEvent.drop(aside, { dataTransfer: makeFileTransfer(files21) });
    expect(await screen.findByText('f-19.pdf')).toBeTruthy();
    expect(screen.queryByText('f-20.pdf')).toBeNull();
    expect(screen.getByText('bots.groupChat.composer.tooManyAttachments')).toBeTruthy();
  });

  it('isolates dropped drafts between threads and allows removing a dropped attachment before sending', async () => {
    const root1 = makeMessage({ id: 'root-1', content: 'Thread One' });
    const root2 = makeMessage({ id: 'root-2', sequence: 2, content: 'Thread Two' });
    const group = makeGroup({ messages: [root1, root2] });
    mocks.thread.mockImplementation(async ({ rootId }: { rootId: string }) => ({
      ok: true,
      root: rootId === 'root-1' ? root1 : root2,
      replies: [],
      hasMore: false,
      following: true,
    }));

    const view = render(
      <Tooltip.Provider>
        <ChatThreadPanel key="root-1" group={group} rootId="root-1" onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    await screen.findByRole('textbox');
    const aside1 = view.container.querySelector('aside')!;

    const fileA = makeDiskFile('a.pdf', 'application/pdf', 128);
    const fileB = makeDiskFile('b.pdf', 'application/pdf', 256);
    fireEvent.drop(aside1, { dataTransfer: makeFileTransfer([fileA, fileB]) });
    expect(await screen.findByText('a.pdf')).toBeTruthy();
    expect(screen.getByText('b.pdf')).toBeTruthy();

    view.rerender(
      <Tooltip.Provider>
        <ChatThreadPanel key="root-2" group={group} rootId="root-2" onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    await screen.findByText('Thread Two');
    expect(screen.queryByText('a.pdf')).toBeNull();
    expect(screen.queryByText('b.pdf')).toBeNull();

    view.rerender(
      <Tooltip.Provider>
        <ChatThreadPanel key="root-1" group={group} rootId="root-1" onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    expect(await screen.findByText('a.pdf')).toBeTruthy();
    expect(screen.getByText('b.pdf')).toBeTruthy();

    const removeButton = screen.getByRole('button', { name: 'Remove a.pdf' });
    fireEvent.click(removeButton);
    await waitFor(() => expect(screen.queryByText('a.pdf')).toBeNull());
    expect(screen.getByText('b.pdf')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
    expect(mocks.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        rootId: 'root-1',
        attachments: [expect.objectContaining({ name: 'b.pdf' })],
      }),
    );
  });

  it('blocks main group drops when archived or when non-manager cannot post topics', async () => {
    const restrictedGroup = makeGroup({
      chatMode: 'topic',
      topicPostPermission: 'managers',
      members: [
        {
          actorId: 'me',
          botId: 'me',
          actorKind: 'human',
          isSelf: true,
          role: 'member',
          name: 'Alice',
          avatar: '',
          avatarColor: 'blue',
          status: 'active',
        },
        {
          botId: 'bot-1',
          name: 'Aster',
          avatar: '',
          avatarColor: 'green',
          status: 'active',
          isOwned: true,
        },
      ],
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: restrictedGroup });

    const windowDropSpy = vi.fn();
    window.addEventListener('drop', windowDropSpy);
    try {
      const { container } = render(
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <FeatureSidebarSlotProvider isCollapsed={false}>
              <BotGroupChatView />
            </FeatureSidebarSlotProvider>
          </ConfirmDialogProvider>
        </Tooltip.Provider>,
      );
      await screen.findByText('bots.groupChat.composer.topicPostManagersOnly');

      const main = container.querySelector('main')!;
      const pdf = makeDiskFile('blocked.pdf', 'application/pdf', 128);
      const dataTransfer = makeFileTransfer([pdf]);

      fireEvent.dragEnter(main, { dataTransfer });
      expect(screen.queryByTestId('bot-group-drop-hint')).toBeNull();

      const dropEvent = createEvent.drop(main, { dataTransfer });
      fireEvent(main, dropEvent);

      expect(dropEvent.defaultPrevented).toBe(true);
      expect(windowDropSpy).not.toHaveBeenCalled();
      expect(screen.queryByText('blocked.pdf')).toBeNull();
    } finally {
      window.removeEventListener('drop', windowDropSpy);
    }
  });

  it('discards late classifyPath result and clears overlay when embedded tab becomes hidden (visible -> false)', async () => {
    const group = makeGroup();
    const root = group.messages[0]!;
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false, following: true });
    let resolveClassify!: (value: { kind: 'share' | 'directory' | 'other' }) => void;
    mocks.classifyPath.mockImplementation(
      () => new Promise((resolve) => {
        resolveClassify = resolve;
      }),
    );

    const view = render(
      <Tooltip.Provider>
        <ChatThreadPanel group={group} rootId="root-1" embedded visible onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    await screen.findByRole('textbox');
    const aside = view.container.querySelector('aside')!;

    const dir = makeDiskFile('late-folder', '', 0);
    const dataTransfer = makeFileTransfer([dir], { unclassified: true });
    fireEvent.dragEnter(aside, { dataTransfer });
    expect(screen.getByTestId('bot-group-thread-drop-overlay')).toBeTruthy();

    fireEvent.drop(aside, { dataTransfer });
    fireEvent.dragEnter(aside, { dataTransfer });
    expect(screen.getByTestId('bot-group-thread-drop-overlay')).toBeTruthy();

    view.rerender(
      <Tooltip.Provider>
        <ChatThreadPanel group={group} rootId="root-1" embedded visible={false} onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    expect(screen.queryByTestId('bot-group-thread-drop-overlay')).toBeNull();

    await act(async () => {
      resolveClassify({ kind: 'directory' });
      await Promise.resolve();
    });
    expect(mocks.toastWarning).not.toHaveBeenCalled();
    expect(getDraft(botGroupThreadDraftKey('g1', 'root-1'))?.attachments ?? []).toHaveLength(0);
  });

  it('shows oversized drop rejection in collapsed topic-mode main group composer', async () => {
    const topicGroup = makeGroup({
      chatMode: 'topic',
      topicPostPermission: 'all',
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: topicGroup });

    const { container } = render(
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <FeatureSidebarSlotProvider isCollapsed={false}>
            <BotGroupChatView />
          </FeatureSidebarSlotProvider>
        </ConfirmDialogProvider>
      </Tooltip.Provider>,
    );
    await screen.findByTestId('bot-group-new-topic-button');

    const main = container.querySelector('main')!;
    const huge = makeDiskFile('oversized.pdf', 'application/pdf', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1);
    fireEvent.drop(main, { dataTransfer: makeFileTransfer([huge]) });

    expect(await screen.findByText('bots.groupChat.errors.attachmentTooLarge')).toBeTruthy();
  });

  it.each([
    ['oversized', 'bots.groupChat.errors.attachmentTooLarge'],
    ['virtual', 'logic.toasts.attachmentLocalOnly'],
  ])('keeps a later %s file rejection when a pending reply succeeds', async (kind, message) => {
    let finishReply!: () => void;
    mocks.reply.mockImplementationOnce(() => new Promise((resolve) => {
      finishReply = () => resolve({ ok: true, messageId: 'reply-1' });
    }));
    const group = makeGroup();
    const root = group.messages[0]!;
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false, following: true });

    const { container } = render(
      <Tooltip.Provider>
        <ChatThreadPanel group={group} rootId="root-1" onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    await screen.findByRole('textbox');
    const aside = container.querySelector('aside')!;

    const valid = makeDiskFile('valid.pdf', 'application/pdf', 256);
    fireEvent.drop(aside, { dataTransfer: makeFileTransfer([valid]) });
    expect(await screen.findByText('valid.pdf')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());

    const rejected = kind === 'oversized'
      ? makeDiskFile('large.pdf', 'application/pdf', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1)
      : new File(['hello'], 'remote.pdf', { type: 'application/pdf' });
    fireEvent.drop(aside, { dataTransfer: makeFileTransfer([rejected]) });
    expect(await screen.findByText(message)).toBeTruthy();

    await act(async () => { finishReply(); });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove valid.pdf' })).toBeNull());
    expect(screen.queryByText(message)).toBeTruthy();
  });

  it('clears drop rejections in ChatThreadPanel after sending a reply or adding files via picker', async () => {
    const group = makeGroup();
    const root = group.messages[0]!;
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false, following: true });

    const { container } = render(
      <Tooltip.Provider>
        <ChatThreadPanel group={group} rootId="root-1" onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    await screen.findByRole('textbox');
    const aside = container.querySelector('aside')!;

    const valid = makeDiskFile('valid.pdf', 'application/pdf', 256);
    const huge = makeDiskFile('oversized.pdf', 'application/pdf', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1);
    fireEvent.drop(aside, { dataTransfer: makeFileTransfer([valid, huge]) });

    expect(await screen.findByText('valid.pdf')).toBeTruthy();
    expect(screen.getByText('bots.groupChat.errors.attachmentTooLarge')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.sendReply' }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
    await waitFor(() => {
      expect(screen.queryByText('bots.groupChat.errors.attachmentTooLarge')).toBeNull();
    });

    const huge2 = makeDiskFile('oversized-2.pdf', 'application/pdf', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1);
    fireEvent.drop(aside, { dataTransfer: makeFileTransfer([huge2]) });
    expect(await screen.findByText('bots.groupChat.errors.attachmentTooLarge')).toBeTruthy();

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const picked = makeDiskFile('picked.pdf', 'application/pdf', 128);
    fireEvent.change(fileInput, { target: { files: [picked] } });

    expect(await screen.findByText('picked.pdf')).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByText('bots.groupChat.errors.attachmentTooLarge')).toBeNull();
    });
  });

  it('clears drop rejections in topic-mode BotGroupChatView after sending a new topic', async () => {
    const topicGroup = makeGroup({
      chatMode: 'topic',
      topicPostPermission: 'all',
    });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: topicGroup });
    mocks.sendBotGroupMessage.mockResolvedValue({ ok: true, messageId: 'topic-1' });

    const { container } = render(
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <FeatureSidebarSlotProvider isCollapsed={false}>
            <BotGroupChatView />
          </FeatureSidebarSlotProvider>
        </ConfirmDialogProvider>
      </Tooltip.Provider>,
    );
    await screen.findByTestId('bot-group-new-topic-button');

    const main = container.querySelector('main')!;
    const valid = makeDiskFile('topic-ok.pdf', 'application/pdf', 256);
    const huge = makeDiskFile('topic-huge.pdf', 'application/pdf', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1);
    fireEvent.drop(main, { dataTransfer: makeFileTransfer([valid, huge]) });

    expect(await screen.findByText('topic-ok.pdf')).toBeTruthy();
    expect(screen.getByText('bots.groupChat.errors.attachmentTooLarge')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'bots.send' }));
    await waitFor(() => expect(mocks.sendBotGroupMessage).toHaveBeenCalledOnce());
    expect(await screen.findByTestId('bot-group-new-topic-button')).toBeTruthy();
    expect(screen.queryByText('bots.groupChat.errors.attachmentTooLarge')).toBeNull();
  });

  it('clears previous attachment rejection when a subsequent drop is rejected before addFiles', async () => {
    const group = makeGroup();
    const root = group.messages[0]!;
    mocks.thread.mockResolvedValue({ ok: true, root, replies: [], hasMore: false, following: true });

    const { container } = render(
      <Tooltip.Provider>
        <ChatThreadPanel group={group} rootId="root-1" onClose={vi.fn()} />
      </Tooltip.Provider>,
    );
    await screen.findByRole('textbox');
    const aside = container.querySelector('aside')!;

    const virtualFile = new File(['hello'], 'remote.pdf', { type: 'application/pdf' });
    fireEvent.drop(aside, { dataTransfer: makeFileTransfer([virtualFile]) });
    expect(await screen.findByText('logic.toasts.attachmentLocalOnly')).toBeTruthy();

    const huge = makeDiskFile('too-big.pdf', 'application/pdf', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1);
    fireEvent.drop(aside, { dataTransfer: makeFileTransfer([huge]) });

    expect(await screen.findByText('bots.groupChat.errors.attachmentTooLarge')).toBeTruthy();
    expect(screen.queryByText('logic.toasts.attachmentLocalOnly')).toBeNull();
  });
});
