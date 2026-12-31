// @vitest-environment jsdom
import * as groupChatContract from '@cindy/maker-shared/botGroupChat';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from "@/cindy-brain/PluginUiContributions";
import { StrictMode, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, createEvent, fireEvent, render as renderUI, screen, waitFor, within } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { GroupReactionFixture } from './GroupReactionFixture';
import { ChatInviteDialog } from '../ChatInviteDialog';
import { ChatThreadPanel } from '../ChatThreadPanel';
import { BotGroupThreadHint } from '../BotGroupThreadHint';
import { GroupMentionHistoryButton } from '../GroupMentionHistoryButton';
import { GroupMaskProvider, resetDesktopMentionReadStoreForTests } from '../GroupMaskProvider';
import { GroupMaskIndicator } from '../GroupMaskControls';
import { GroupMaskSettings } from '../GroupMaskSettings';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { GroupMaskContext, useGroupMask, useGroupMentionHistory, useGroupMentionPopoverPresence, useReadVisibleMention, type GroupMaskPresentation } from '../groupMaskPresentation';
import { useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { botGroupThreadDraftKey } from '../botGroupAttachments';
import { discardDraft, getAllDraftAttachmentUrls, getDraft, saveDraft } from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { locateGroupMessage } from '../groupMessageLocate';
import { BotGroupTopicCardFooter } from '../BotGroupThreadViews';
import { chatErrorKey } from '../chatError';
import type { BotGroupDetail, BotGroupMessageView, BotGroupThreadSummary, ChatMaskState } from '../../../../shared/botGroupChat';
import { shareSelectionStore } from '@/components/chat/shareSelectionStore';
import { queryShareableMessageIds, stripInteractiveElements } from '@/lib/shareConversationImage';

vi.mock('../useBotGroupVoiceInput', () => {
  const ownsDraft = () => false;
  return { useBotGroupVoiceInput: ({ text }: { text: string }) => ({
  ownsDraft,
  displayText: text, state: 'idle', isBusy: false, isListening: false, isCaptureReady: false,
  lastError: null, shortcutLabel: '', start: () => false, stop: async () => {}, cancel: async () => {},
}) }; });

const mocks = vi.hoisted(() => ({
  status: vi.fn(), react: vi.fn(), reactorsPage: vi.fn(), readers: vi.fn(), thread: vi.fn(), followThread: vi.fn(), reply: vi.fn(), createInvite: vi.fn(), previewInvite: vi.fn(), acceptInvite: vi.fn(), manage: vi.fn(),
  mask: vi.fn(), mentions: vi.fn(), refresh: vi.fn(), shareToMain: vi.fn(), ownerCurrent: true,
  owner: { dataOwnerId: 'account-a' as string | null, generation: 1 },
  materialize: vi.fn(async (files: readonly AttachedFile[]) => [...files]),
}));
vi.mock('@/lib/annotationBurnIn', async (original) => ({
  ...(await original<typeof import('@/lib/annotationBurnIn')>()),
  materializeAnnotatedAttachmentsForSend: (files: readonly AttachedFile[]) => mocks.materialize(files),
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../BotAvatar', () => ({ BotAvatar: ({ bot }: { bot: { avatar?: string } }) => <span>{bot.avatar}</span> }));
vi.mock('../botGroupStore', () => ({ refreshBotGroups: mocks.refresh, applyOptimisticBotGroupThreadRead: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/contexts/dataOwnerGeneration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/contexts/dataOwnerGeneration')>(),
  getDataOwnerGeneration: () => mocks.owner, isDataOwnerGenerationCurrent: () => mocks.ownerCurrent, isDataOwnerPushCurrent: () => true,
}));
const k = (name: string) => `bots.groupChat.server.${name}`;
const message = { id: 'root', kind: 'message', authorKind: 'user', isSelf: false, authorName: 'Human', content: 'Root message', reactions: [{ emoji: '👍', count: 2, me: true }], attachments: [] } as unknown as BotGroupMessageView;
const group = { id: 'room', members: [], messages: [message] } as unknown as BotGroupDetail;
const render = (ui: ReactNode) => renderUI(<Tooltip.Provider>{ui}</Tooltip.Provider>);
beforeEach(() => {
  vi.clearAllMocks(); mocks.ownerCurrent = true;
  mocks.owner = { dataOwnerId: 'account-a', generation: 1 };
  mocks.reply.mockReset();
  window.localStorage.clear();
  resetDesktopMentionReadStoreForTests();
  shareSelectionStore.reset();
  discardDraft(botGroupThreadDraftKey(group.id, 'root'));
  mocks.materialize.mockReset().mockImplementation(async files => [...files]);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  mocks.status.mockResolvedValue({ enabled: true, connected: true });
  mocks.mask.mockResolvedValue({ ok: false, errorCode: 'UNSUPPORTED_OPERATION' });
  mocks.mentions.mockResolvedValue({ ok: true, mentions: [{ messageId: 'question', sequence: '1' }], hasMore: false });
  mocks.react.mockResolvedValue({ ok: true });
  mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: [] });
  mocks.readers.mockResolvedValue({ ok: true, readers: { messageId: 'm1', eligibleCount: 1, readCount: 0, listed: true, readers: [] } });
  mocks.thread.mockResolvedValue({ ok: true, root: message, replies: [], hasMore: false });
  mocks.createInvite.mockResolvedValue({ ok: true, link: 'cindy://chat-invite/test', expiresAt: '' });
  mocks.previewInvite.mockResolvedValue({ ok: true, groupId: 'room', name: 'Invited group', inviterName: 'Host' });
  mocks.acceptInvite.mockResolvedValue({ ok: true, groupId: 'room' });
  mocks.manage.mockResolvedValue({ ok: true });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { onSelectionContextMenuAddToChat: () => () => {}, maker: {
    chatServer: mocks, onBotGroupChanged: () => () => {},
  } } });
});
afterEach(() => { cleanup(); resetDesktopMentionReadStoreForTests(); discardDraft(botGroupThreadDraftKey(group.id, 'root')); shareSelectionStore.reset(); vi.unstubAllGlobals(); });

describe('chat interaction controls', () => {
  const maskState = (): ChatMaskState => ({ revision: 1, status: 'enabled', manualRunning: false,
    self: { id: 'human', name: 'Alex', avatarUrl: null }, companions: [],
    settings: { companionId: 'bot', enabled: true, trigger: 'always', start: '09:00', end: '18:00',
      timeZone: 'UTC', resumeMinutes: 15, collectTodos: true, digest: 'manual' } });
  function MaskProbe() {
    const mask = useGroupMask('room'), [draft, setDraft] = useState('');
    return <><input aria-label="Chat draft" value={draft} onChange={e => setDraft(e.target.value)} />
      <span>{mask ? 'Config ready' : 'No config'}</span>
      {mask && <span data-testid="mask-enabled">{mask.settings.enabled ? 'on' : 'off'}</span>}
      {mask && <><button onClick={() => mask.update({ enabled: false })}>Disable reply</button>
        <button onClick={() => mask.update({ trigger: 'always' })}>Permanent reply</button>
        <button onClick={mask.participate}>Participate</button><button onClick={() => mask.markMentionsRead(['question'])}>Read original</button>
        <button onClick={mask.retry}>Retry mask</button>{mask.error && <span role="alert">Save failed</span>}</>}
    </>;
  }
  function renderWithPersonalReplies(probe: ReactNode) {
    const enabled = vi.spyOn(groupChatContract, 'BOT_GROUP_PERSONAL_REPLIES_ENABLED', 'get').mockReturnValue(true);
    onTestFinished(() => enabled.mockRestore());
    return render(probe);
  }
  it('shows a mask setting change at once and returns to the saved value when it is refused', async () => {
    const state = maskState();
    let finish!: (value: unknown) => void;
    mocks.mask.mockImplementation(async ({ action }) => action?.type === 'save'
      ? new Promise(resolve => { finish = resolve; }) : { ok: true, state });
    mocks.mentions.mockResolvedValue({ ok: true, mentions: [], hasMore: false });
    renderWithPersonalReplies(<GroupMaskProvider groupId="room"><MaskProbe /></GroupMaskProvider>);
    fireEvent.click(await screen.findByText('Disable reply'));
    expect(screen.getByTestId('mask-enabled').textContent).toBe('off');
    await waitFor(() => expect(mocks.mask.mock.calls.some(([input]) => input.action?.type === 'save')).toBe(true));
    await act(async () => finish({ ok: false, errorCode: 'NETWORK_ERROR' }));
    expect(screen.getByTestId('mask-enabled').textContent).toBe('on');
    expect(screen.getByRole('alert').textContent).toBe('Save failed');
  });
  it('binds a tool grant to the companion it was confirmed for while a switch is still saving', async () => {
    const update = vi.fn();
    const mask = { groupId: 'room', loading: false, saving: true, error: false, status: 'enabled', manualRunning: false,
      self: { id: 'human', name: 'Alex', avatarUrl: null }, toolAccessSupported: true, unreadMentions: [], attributions: {},
      companions: [{ id: 'a', name: 'Ada', avatarUrl: null }, { id: 'b', name: 'Bo', avatarUrl: null }],
      settings: { ...maskState().settings, companionId: 'b', access: 'chat' }, update, retry: vi.fn() } as unknown as GroupMaskPresentation;
    renderWithPersonalReplies(<ConfirmDialogProvider><GroupMaskContext.Provider value={mask}><GroupMaskSettings groupId="room" /></GroupMaskContext.Provider></ConfirmDialogProvider>);
    fireEvent.click(screen.getByRole('combobox', { name: 'bots.groupChat.mask.toolAccess' }));
    fireEvent.click(screen.getByRole('option', { name: 'bots.groupChat.server.settings.accessTools' }));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.server.settings.confirm' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith({ access: 'tools', companionId: 'b' }));
  });
  it.each(['always', 'scheduled', 'manual'] as const)('keeps %s delegation under its own participation policy', async trigger => {
    let state = maskState(); state.settings.trigger = trigger;
    mocks.mask.mockImplementation(async ({ action }) => {
      if (action?.type === 'save') state = { ...state, settings: action.settings, status: action.settings.enabled ? 'enabled' : 'off' };
      if (action?.type === 'participate') state = { ...state, status: 'paused' };
      return { ok: true, state };
    });
    renderWithPersonalReplies(<GroupMaskProvider groupId="room"><MaskProbe /></GroupMaskProvider>);
    const participate = await screen.findByText('Participate');
    await act(async () => fireEvent.click(participate));
    expect(mocks.mask.mock.calls.filter(([input]) => input.action?.type === 'participate')).toHaveLength(trigger === 'always' ? 0 : 1);
    expect(state.status).toBe(trigger === 'always' ? 'enabled' : 'paused');
    await act(async () => fireEvent.click(screen.getByText('Disable reply')));
    expect(state.settings.enabled).toBe(false);
    expect(state.status).toBe('off');
  });
  it.each(['NETWORK_ERROR', 'REVISION_CONFLICT'])('keeps a rejected permanent stop visible and retryable (%s)', async errorCode => {
    let state = maskState(), fail = true;
    mocks.mask.mockImplementation(async ({ action }) => {
      if (action?.type === 'save') {
        if (fail) {
          if (errorCode === 'REVISION_CONFLICT') state = { ...state, revision: 2 };
          return { ok: false, errorCode };
        }
        state = { ...state, revision: state.revision + 1, settings: action.settings, status: 'off' };
      }
      return { ok: true, state };
    });
    renderWithPersonalReplies(<MemoryRouter><GroupMaskProvider groupId="room"><GroupMaskIndicator groupId="room" onTakeOver={vi.fn()} /></GroupMaskProvider></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('group-mask-status'));
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.mask.stop' }));
    expect((await screen.findByRole('alert')).textContent).toBe('bots.groupChat.mask.saveError');
    expect(screen.getByTestId('group-mask-status').getAttribute('data-status')).toBe('enabled');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.mask.retry' }));
    await waitFor(() => expect(screen.getByTestId('group-mask-status').getAttribute('data-status')).toBe('off'));
    expect(screen.queryByRole('alert')).toBeNull();
    const saves = mocks.mask.mock.calls.filter(([input]) => input.action?.type === 'save');
    expect(saves).toHaveLength(2);
    expect(saves[1]![0].action).toMatchObject({ expectedRevision: errorCode === 'REVISION_CONFLICT' ? 2 : 1, settings: { enabled: false } });
    expect(saves[1]![0].operationId === saves[0]![0].operationId).toBe(errorCode === 'NETWORK_ERROR');
  });
  it.each(['queued', 'failed'] as const)('drops %s participation after switching to permanent without losing another retry', async mode => {
    let state = maskState(), failRead = true;
    state.settings.trigger = 'scheduled';
    mocks.mentions.mockImplementation(async ({ readIds }) => readIds && failRead
      ? { ok: false, errorCode: 'SERVER_ERROR' }
      : { ok: true, mentions: [{ messageId: 'question', sequence: '1' }], hasMore: false });
    mocks.mask.mockImplementation(async ({ action }) => {
      if (action?.type === 'participate') return { ok: false, errorCode: 'NETWORK_ERROR' };
      if (action?.type === 'save') state = { ...state, revision: 2, settings: action.settings };
      return { ok: true, state };
    });
    renderWithPersonalReplies(<GroupMaskProvider groupId="room"><MaskProbe /></GroupMaskProvider>);
    const read = await screen.findByText('Read original');
    await act(async () => fireEvent.click(read));
    if (mode === 'failed') await act(async () => fireEvent.click(screen.getByText('Participate')));
    await act(async () => {
      fireEvent.click(screen.getByText('Permanent reply'));
      if (mode === 'queued') fireEvent.click(screen.getByText('Participate'));
    });
    await act(async () => fireEvent.click(screen.getByText('Retry mask')));
    expect(state.settings.trigger).toBe('always');
    expect(mocks.mask.mock.calls.filter(([input]) => input.action?.type === 'participate')).toHaveLength(mode === 'queued' ? 0 : 1);
    expect(screen.getByRole('alert').textContent).toBe('Save failed');
    failRead = false;
    await act(async () => fireEvent.click(screen.getByText('Retry mask')));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mocks.mentions.mock.calls.filter(([input]) => input.readIds)).toHaveLength(3);
  });
  it('preserves chat-local state when personal config arrives or authority disappears', async () => {
    let finish!: (value: unknown) => void, changed = () => {};
    mocks.mask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    window.electronAPI.maker.onBotGroupChanged = callback => { changed = () => callback({ groupId: 'room', change: 'messages' }, undefined); return () => {}; };
    renderWithPersonalReplies(<GroupMaskProvider groupId="room"><MaskProbe /></GroupMaskProvider>);
    fireEvent.change(screen.getByLabelText('Chat draft'), { target: { value: 'My unfinished message' } });
    await act(async () => finish({ ok: true, state: maskState() }));
    await screen.findByText('Config ready');
    expect((screen.getByLabelText('Chat draft') as HTMLInputElement).value).toBe('My unfinished message');
    await act(async () => changed());
    await screen.findByText('No config');
    expect((screen.getByLabelText('Chat draft') as HTMLInputElement).value).toBe('My unfinished message');
  });
  it.each(['document visibility', 'main window broadcast'] as const)('pauses AI reply reads while hidden by %s and reads once on return', async source => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => { vi.useRealTimers(); });
    let documentHidden = false, broadcast = (_hidden: boolean) => {};
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => documentHidden ? 'hidden' : 'visible');
    onTestFinished(() => visibility.mockRestore());
    Object.assign(window.electronAPI, { onWindowHiddenChange: (listener: (hidden: boolean) => void) => { broadcast = listener; return () => {}; } });
    const setHidden = (hidden: boolean) => act(async () => {
      if (source === 'main window broadcast') broadcast(hidden);
      else { documentHidden = hidden; document.dispatchEvent(new Event('visibilitychange')); }
    });
    mocks.mask.mockResolvedValue({ ok: true, state: maskState() });
    renderWithPersonalReplies(<GroupMaskProvider groupId="room"><MaskProbe /></GroupMaskProvider>);
    await screen.findByText('Config ready');
    await waitFor(() => expect(mocks.mask).toHaveBeenCalledTimes(1));
    await setHidden(true);
    await act(async () => { vi.advanceTimersByTime(45_000); });
    expect(mocks.mask).toHaveBeenCalledTimes(1);
    await setHidden(false);
    await waitFor(() => expect(mocks.mask).toHaveBeenCalledTimes(2));
    await act(async () => { vi.advanceTimersByTime(15_000); });
    await waitFor(() => expect(mocks.mask).toHaveBeenCalledTimes(3));
  });
  it('shares group mention refreshes while either topic is visible and stops when both hide', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => { vi.useRealTimers(); });
    mocks.mask.mockResolvedValue({ ok: true, state: maskState() });
    const topics = (firstVisible: boolean, secondVisible: boolean) => <>
      <GroupMaskProvider groupId="room" visible={firstVisible}><MaskProbe /></GroupMaskProvider>
      <GroupMaskProvider groupId="room" visible={secondVisible}><MaskProbe /></GroupMaskProvider>
    </>;
    const view = renderWithPersonalReplies(topics(true, true));
    await waitFor(() => expect(screen.getAllByText('Config ready')).toHaveLength(2));
    expect(mocks.mentions).toHaveBeenCalledTimes(1);

    await act(async () => view.rerender(<Tooltip.Provider>{topics(false, true)}</Tooltip.Provider>));
    await act(async () => { vi.advanceTimersByTime(15_000); });
    expect(mocks.mentions).toHaveBeenCalledTimes(2);
    await act(async () => view.rerender(<Tooltip.Provider>{topics(false, false)}</Tooltip.Provider>));
    await act(async () => { vi.advanceTimersByTime(45_000); });
    expect(mocks.mentions).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText('Config ready')).toHaveLength(2);

    await act(async () => view.rerender(<Tooltip.Provider>{topics(true, false)}</Tooltip.Provider>));
    expect(mocks.mentions).toHaveBeenCalledTimes(3);
  });
  it.each(['AUTH_REQUIRED', 'PERMISSION_DENIED'] as const)(
    'pauses 15s mention polling on %s and resumes on recovery',
    async errorCode => {
      vi.useFakeTimers();
      onTestFinished(() => { vi.useRealTimers(); });
      let pushChanged: ((event: { groupId?: string; change?: string }, stamp?: unknown) => void) | undefined;
      let authChanged: ((state: { isAuthenticated: boolean; dataOwnerId?: string | null; ownerGeneration?: number }) => void) | undefined;
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        value: {
          onSelectionContextMenuAddToChat: () => () => {},
          onAuthStateChange: (cb: NonNullable<typeof authChanged>) => {
            authChanged = cb;
            return () => { if (authChanged === cb) authChanged = undefined; };
          },
          maker: {
            chatServer: mocks,
            onBotGroupChanged: (cb: NonNullable<typeof pushChanged>) => {
              pushChanged = cb;
              return () => { if (pushChanged === cb) pushChanged = undefined; };
            },
          },
        },
      });
      mocks.mentions.mockResolvedValue({ ok: false, errorCode });
      render(<GroupMaskProvider groupId="room"><MaskProbe /></GroupMaskProvider>);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(mocks.mentions).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(mocks.mentions).toHaveBeenCalledTimes(1);

      await act(async () => {
        authChanged?.({ isAuthenticated: true, dataOwnerId: 'other-account', ownerGeneration: 1 });
        authChanged?.({ isAuthenticated: true, dataOwnerId: 'account-a', ownerGeneration: 2 });
        authChanged?.({ isAuthenticated: false, dataOwnerId: 'account-a', ownerGeneration: 1 });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mocks.mentions).toHaveBeenCalledTimes(1);

      if (errorCode === 'AUTH_REQUIRED') {
        mocks.mentions.mockResolvedValue({ ok: true, mentions: [], hasMore: false });
        await act(async () => {
          authChanged?.({ isAuthenticated: true, dataOwnerId: 'account-a', ownerGeneration: 1 });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(mocks.mentions).toHaveBeenCalledTimes(2);
      } else {
        await act(async () => {
          authChanged?.({ isAuthenticated: true, dataOwnerId: 'account-a', ownerGeneration: 1 });
          await vi.advanceTimersByTimeAsync(30_000);
        });
        expect(mocks.mentions).toHaveBeenCalledTimes(1);
        mocks.mentions.mockResolvedValue({ ok: true, mentions: [], hasMore: false });
        await act(async () => {
          pushChanged?.({ groupId: 'room', change: 'updated' });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(mocks.mentions).toHaveBeenCalledTimes(2);
      }

      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(mocks.mentions).toHaveBeenCalledTimes(3);
    },
  );
  it('resumes 15s mention polling on transient post-recovery failure and retries in-flight auth race cleanly', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    let authChanged: ((state: { isAuthenticated: boolean; dataOwnerId?: string | null; ownerGeneration?: number }) => void) | undefined;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onSelectionContextMenuAddToChat: () => () => {},
        onAuthStateChange: (cb: NonNullable<typeof authChanged>) => {
          authChanged = cb;
          return () => { if (authChanged === cb) authChanged = undefined; };
        },
        maker: { chatServer: mocks, onBotGroupChanged: () => () => {} },
      },
    });
    let settleFirst!: (value: unknown) => void;
    mocks.mentions
      .mockImplementationOnce(() => new Promise(resolve => { settleFirst = resolve; }))
      .mockRejectedValueOnce(new Error('503 Service Unavailable'))
      .mockResolvedValueOnce({ ok: true, mentions: [{ messageId: 'recovered', sequence: '2' }], hasMore: false })
      .mockResolvedValue({ ok: false, errorCode: 'AUTH_REQUIRED' });

    render(<>
      <GroupMaskProvider groupId="room"><MaskProbe /></GroupMaskProvider>
      <GroupMaskProvider groupId="room"><MaskProbe /></GroupMaskProvider>
    </>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.mentions).toHaveBeenCalledTimes(1);

    await act(async () => {
      authChanged?.({ isAuthenticated: true, dataOwnerId: 'account-a', ownerGeneration: 1 });
      settleFirst({ ok: false, errorCode: 'AUTH_REQUIRED' });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.mentions).toHaveBeenCalledTimes(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(mocks.mentions).toHaveBeenCalledTimes(3);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(mocks.mentions).toHaveBeenCalledTimes(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
    expect(mocks.mentions).toHaveBeenCalledTimes(4);
  });
  it('keeps group settings available when mention history fails to load', async () => {
    mocks.mask.mockResolvedValue({ ok: true, state: maskState() });
    mocks.mentions.mockRejectedValueOnce(new Error('Connection lost'));
    renderWithPersonalReplies(<GroupMaskProvider groupId="room"><MaskProbe /></GroupMaskProvider>);
    expect(await screen.findByRole('button', { name: 'Disable reply' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('Save failed');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry mask' })));
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it.each(['Participate', 'Read original'])('retains a failed save after successful %s and retries that save', async operation => {
    let state = maskState(), fail = true;
    state.settings.trigger = 'scheduled';
    mocks.mask.mockImplementation(async ({ action }) => {
      if (action?.type === 'save') {
        if (fail) return { ok: false, errorCode: 'NETWORK_ERROR' };
        state = { ...state, revision: 2, settings: action.settings };
      }
      return { ok: true, state };
    });
    renderWithPersonalReplies(<GroupMaskProvider groupId="room"><MaskProbe /></GroupMaskProvider>);
    fireEvent.click(await screen.findByText('Disable reply'));
    await screen.findByRole('alert');
    await act(async () => fireEvent.click(screen.getByText(operation)));
    expect(screen.getByRole('alert').textContent).toBe('Save failed');
    fail = false;
    await act(async () => fireEvent.click(screen.getByText('Retry mask')));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    const saves = mocks.mask.mock.calls.filter(([input]) => input.action?.type === 'save');
    expect(saves).toHaveLength(2);
    expect(saves[1]![0]).toMatchObject({ action: { settings: { enabled: false } }, operationId: saves[0]![0].operationId });
  });
  it('shows and retries a failed mention read when personal replies are paused', async () => {
    const mention = { messageId: 'question', sequence: '1', authorName: 'Peer', text: 'Please confirm' };
    let unread = true, rejected = false;
    mocks.mentions.mockImplementation(async ({ readIds }) => {
      if (readIds) {
        if (!rejected) { rejected = true; return { ok: false, errorCode: 'SERVER_ERROR' }; }
        unread = false;
      }
      return { ok: true, mentions: unread ? [mention] : [], hasMore: false };
    });
    function Inbox() {
      const history = useGroupMentionHistory('room');
      return <GroupMentionHistoryButton mentions={history?.unreadMentions} onOpen={() => {}}
        onLocate={entry => history?.markMentionsRead([entry.messageId])} retryRead={history?.retryRead} saving={history?.saving} />;
    }
    render(<GroupMaskProvider groupId="room"><Inbox /></GroupMaskProvider>);
    await screen.findByTestId('bot-group-mentions-unread-dot');
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    const readsBeforeMark = mocks.mentions.mock.calls.filter(([input]) => !input.readIds).length;
    await act(async () => fireEvent.click(screen.getByText('Please confirm')));
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    expect((await screen.findByRole('alert')).textContent).toContain('bots.groupChat.mask.catchup.markReadFailed');
    expect(screen.getByText('Please confirm')).toBeTruthy();
    expect(mocks.mentions.mock.calls.filter(([input]) => !input.readIds)).toHaveLength(readsBeforeMark);

    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.queryByText('Please confirm')).toBeNull();
    const writes = mocks.mentions.mock.calls.filter(([input]) => input.readIds);
    expect(writes).toHaveLength(2);
    expect(writes[1]![0]).toMatchObject({ readIds: ['question'], operationId: writes[0]![0].operationId });
    expect(mocks.mask).not.toHaveBeenCalled();
  });
  it.each([false, true])('replays the same mention receipt on recovery (left room: %s)', async leftRoom => {
    const mention = { messageId: 'offline-mention', sequence: '1', authorName: 'Peer', text: 'Check offline' };
    let unread = true;
    let offline = true;
    mocks.mentions.mockImplementation(async ({ readIds }) => {
      if (readIds) {
        if (offline) return { ok: false, errorCode: 'NETWORK_ERROR' };
        unread = false;
      }
      return { ok: true, mentions: unread ? [mention] : [], hasMore: false };
    });
    function Inbox() {
      const history = useGroupMentionHistory('room');
      return <GroupMentionHistoryButton mentions={history?.unreadMentions} onOpen={() => {}}
        onLocate={entry => history?.markMentionsRead([entry.messageId])} retryRead={history?.retryRead} saving={history?.saving} />;
    }
    const view = render(<GroupMaskProvider groupId="room"><Inbox /></GroupMaskProvider>);
    await screen.findByTestId('bot-group-mentions-unread-dot');
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    const readsBeforeMark = mocks.mentions.mock.calls.filter(([input]) => !input.readIds).length;
    await act(async () => fireEvent.click(screen.getByText('Check offline')));
    await waitFor(() => expect(screen.queryByText('Check offline')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mocks.mentions.mock.calls.filter(([input]) => !input.readIds)).toHaveLength(readsBeforeMark);

    if (leftRoom) view.unmount();
    offline = false;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(mocks.mentions.mock.calls.filter(([input]) => input.readIds)).toHaveLength(2));
    const writes = mocks.mentions.mock.calls.filter(([input]) => input.readIds);
    expect(writes[1]![0]).toMatchObject({ readIds: ['offline-mention'], operationId: writes[0]![0].operationId });
    expect(screen.queryByText('Check offline')).toBeNull();
  });
  it.each([true, false])('joins directly while personal replies are paused, even with host capability %s', async supported => {
    mocks.status.mockResolvedValue({ enabled: true, connected: true, ...(supported ? { personalMask: true } : {}) });
    const joined = vi.fn();
    render(<ChatInviteDialog initialLink={`cindy://chat-invite/${'a'.repeat(43)}`} onClose={vi.fn()} onJoined={joined} />);
    await screen.findByText('Invited group');
    const toggle = screen.queryByRole('checkbox', { name: 'bots.groupChat.mask.joinSetup' });
    expect(toggle).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: k('accept') }));
    await waitFor(() => expect(joined).toHaveBeenCalledWith('room'));
  });

  it('reads only the intersecting original in its own foreground timeline, not stale background intersections', () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const read = vi.fn();
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    onTestFinished(() => { focus.mockRestore(); visibility.mockRestore(); });
    const observers = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal('IntersectionObserver', class {
      private target?: Element;
      constructor(private callback: IntersectionObserverCallback) {}
      observe(element: Element) { this.target = element; observers.set(element, this.callback); }
      disconnect() { if (this.target && observers.get(this.target) === this.callback) observers.delete(this.target); }
    });
    const hiddenListeners = new Set<(hidden: boolean) => void>();
    const windowHidden = (hidden: boolean) => { for (const listener of hiddenListeners) listener(hidden); };
    Object.assign(window.electronAPI, { onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
      hiddenListeners.add(listener); return () => { hiddenListeners.delete(listener); };
    } });
    function Original({ id, topic, active = true }: { id: string; topic?: string; active?: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      useReadVisibleMention(active ? 'room' : undefined, topic, id, ref);
      return <div ref={ref} data-testid={id + (topic ?? 'main')}>{id}</div>;
    }
    const mask = { groupId: 'room', unreadMentions: [
      { messageId: 'question' }, { messageId: 'offscreen' }, { messageId: 'reply', threadRootId: 'thread' },
      { messageId: 'other', threadRootId: 'other-topic' },
    ], markMentionsRead: read } as unknown as GroupMaskPresentation;
    function Preview() {
      const [open, setOpen] = useState(false);
      useLightboxLayerPresence(open);
      return <><button onClick={() => setOpen(value => !value)}>Toggle preview</button>
        {open && <div data-lightbox-layer=""><Original id="offscreen" /></div>}</>;
    }
    render(<GroupMaskContext.Provider value={mask}>
      <Original id="question" /><Original id="offscreen" /><Original id="reply" />
      <Original id="reply" topic="thread" /><Original id="other" topic="other-topic" active={false} />
      <Preview />
    </GroupMaskContext.Provider>);
    const main = screen.getByTestId('questionmain'), offscreen = screen.getByTestId('offscreenmain'), reply = screen.getByTestId('replythread');
    const intersect = (target: Element, callback: IntersectionObserverCallback, ...visibility: boolean[]) => act(() => callback(
      visibility.map((visible, time) => ({ target, time, isIntersecting: visible, intersectionRect: { height: visible ? 40 : 0, width: 100 }, boundingClientRect: { height: 60 }, rootBounds: { height: 200 } }) as IntersectionObserverEntry),
      {} as IntersectionObserver,
    ));
    expect(observers.size).toBe(0);
    focus.mockReturnValue(true);
    fireEvent.focus(window);
    expect([...observers.keys()]).toEqual([main, offscreen, reply]);
    intersect(offscreen, observers.get(offscreen)!, false);
    const staleMain = observers.get(main)!;
    act(() => windowHidden(true));
    intersect(main, staleMain, true);
    expect(read).not.toHaveBeenCalled();
    act(() => windowHidden(false));
    expect(read).not.toHaveBeenCalled();
    intersect(main, staleMain, true);
    expect(read).not.toHaveBeenCalled();
    intersect(main, observers.get(main)!, true, false);
    act(() => { vi.advanceTimersByTime(800); });
    expect(read).not.toHaveBeenCalled();
    intersect(main, observers.get(main)!, true);
    act(() => { vi.advanceTimersByTime(500); });
    intersect(main, observers.get(main)!, false, true);
    act(() => { vi.advanceTimersByTime(799); });
    expect(read).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(read).toHaveBeenCalledExactlyOnceWith(['question']);
    const staleReply = observers.get(reply)!;
    visibility.mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    intersect(reply, staleReply, true);
    expect(read).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    intersect(reply, observers.get(reply)!, true);
    act(() => { vi.advanceTimersByTime(400); });
    fireEvent.click(screen.getByText('Toggle preview'));
    expect(observers.size).toBe(0);
    act(() => { vi.advanceTimersByTime(800); });
    expect(read).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Toggle preview'));
    intersect(reply, observers.get(reply)!, true);
    act(() => { vi.advanceTimersByTime(799); });
    expect(read).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(1); });
    expect(read.mock.calls).toEqual([[['question']], [['reply']]]);
    intersect(offscreen, observers.get(offscreen)!, false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('pauses visible mention reads while the mention popover is open and resumes automatically when it closes', () => {
    vi.useFakeTimers();
    const read = vi.fn();
    const observers = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal('IntersectionObserver', class {
      private element?: Element;
      constructor(private callback: IntersectionObserverCallback) {}
      observe(element: Element) { this.element = element; observers.set(element, this.callback); }
      disconnect() { if (this.element && observers.get(this.element) === this.callback) observers.delete(this.element); }
    });
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    onTestFinished(() => { focus.mockRestore(); visibility.mockRestore(); vi.useRealTimers(); });
    function Original({ id, topic }: { id: string; topic?: string }) {
      const ref = useRef<HTMLDivElement>(null);
      useReadVisibleMention('room', topic, id, ref);
      return <div ref={ref} data-testid={id}>{id}</div>;
    }
    function PopoverToggle() {
      const [open, setOpen] = useState(false);
      useGroupMentionPopoverPresence(open);
      return <button type="button" onClick={() => setOpen(value => !value)}>Toggle mention popover</button>;
    }
    const mask = { groupId: 'room', unreadMentions: [
      { messageId: 'reply', threadRootId: 'thread' },
    ], markMentionsRead: read } as unknown as GroupMaskPresentation;
    render(<GroupMaskContext.Provider value={mask}>
      <Original id="reply" topic="thread" />
      <PopoverToggle />
    </GroupMaskContext.Provider>);
    const reply = screen.getByTestId('reply');
    const intersect = (target: Element, callback: IntersectionObserverCallback) => act(() => callback(
      [{ target, time: 0, isIntersecting: true, intersectionRect: { height: 40, width: 100 }, boundingClientRect: { height: 60 }, rootBounds: { height: 200 } } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    ));
    intersect(reply, observers.get(reply)!);
    act(() => { vi.advanceTimersByTime(500); });
    fireEvent.click(screen.getByText('Toggle mention popover'));
    expect(observers.size).toBe(0);
    act(() => { vi.advanceTimersByTime(800); });
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Toggle mention popover'));
    expect(observers.has(reply)).toBe(true);
    intersect(reply, observers.get(reply)!);
    act(() => { vi.advanceTimersByTime(799); });
    expect(read).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(read).toHaveBeenCalledExactlyOnceWith(['reply']);
  });

  it('keeps the original single followed-thread shortcut', () => {
    const onOpen = vi.fn();
    const thread = {rootId:'root',rootText:'Followed topic',replyCount:2,following:true,unread:{count:1,mentioned:false,latest:3}} as BotGroupThreadSummary;
    render(<BotGroupThreadHint groupId="room" threads={[thread]} openRootId={null} onOpen={onOpen} />);
    fireEvent.click(screen.getByTestId('group-attention-hint'));
    expect(onOpen).toHaveBeenCalledWith('root');
  });

  it('locates a personal mention from the hint without allowing mouse focus to move off the draft', () => {
    const locate = vi.fn();
    const mention = { messageId: 'draft-focus-mention', authorName: 'Peer', text: 'A mention' };
    render(<>
      <textarea aria-label="Draft" defaultValue="Keep typing" />
      <BotGroupThreadHint groupId="hint-focus" threads={[]} openRootId={null} onOpen={vi.fn()} mentions={[mention]} onLocateMention={locate} />
    </>);
    const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' });
    const hint = screen.getByTestId('group-mention-hint');
    act(() => draft.focus());
    expect(fireEvent.mouseDown(hint)).toBe(false);
    fireEvent.click(hint);
    expect(locate).toHaveBeenNthCalledWith(1, mention);
    expect(document.activeElement).toBe(draft);
    expect(draft.value).toBe('Keep typing');
    act(() => hint.focus());
    expect(document.activeElement).toBe(hint);
    fireEvent.click(hint, { detail: 0 });
    expect(locate).toHaveBeenNthCalledWith(2, mention);
  });

  it('keeps the unread list independent from a new-mention batch and the followed topic', () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const locate = vi.fn(), openList = vi.fn();
    const mentions = [{messageId:'main',authorName:'Peer',text:'Please confirm'},
      {messageId:'reply',threadRootId:'root',authorName:'Peer',text:'Topic question',reply:{companion:{id:'cindy',name:'Cindy'},text:'Waiting for the owner'}}];
    const threads = [{rootId:'followed',rootAuthorName:'Peer',rootAuthorBotId:null,rootText:'Followed thread',replyCount:3,following:true,unread:{count:1,mentioned:false,latest:5},lastReply:null}] as BotGroupThreadSummary[];
    function Inbox({ entries = mentions, groupId = 'dismiss-test' }: { entries?: typeof mentions; groupId?: string }) {
      return <>
        <GroupMentionHistoryButton mentions={entries} onOpen={openList} onLocate={locate} />
        <BotGroupThreadHint groupId={groupId} threads={threads} openRootId={null} onOpen={vi.fn()} mentions={entries} onLocateMention={locate} />
      </>;
    }
    const view = render(<Inbox />);
    expect(screen.getByTestId('group-mention-hint').getAttribute('data-count')).toBe('2');
    expect(screen.getByTestId('bot-group-mentions-unread-dot')).toBeTruthy();
    fireEvent.click(screen.getByTestId('group-mention-hint'));
    expect(locate).toHaveBeenCalledWith(mentions[1]);
    fireEvent.click(screen.getByTestId('group-mention-dismiss'));
    expect(screen.queryByTestId('group-mention-hint')).toBeNull();
    expect(screen.getByTestId('group-attention-hint')).toBeTruthy();
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    expect(openList).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(document.querySelector('[data-mention-message="main"]'));
    expect(screen.getByText('Please confirm')).toBeTruthy();
    const reply = screen.getByText('Waiting for the owner');
    const toggle = screen.getByRole('button', { name: 'bots.groupChat.mask.catchup.answered' });
    expect(reply.parentElement?.hidden).toBe(true);
    fireEvent.click(toggle);
    expect(reply.parentElement?.hidden).toBe(false);
    expect(locate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Please confirm'));
    expect(locate).toHaveBeenLastCalledWith(mentions[0]);
    view.unmount();
    const reopened = render(<Inbox />);
    expect(screen.queryByTestId('group-mention-hint')).toBeNull();
    reopened.rerender(<Tooltip.Provider><Inbox groupId="another-room" /></Tooltip.Provider>);
    expect(screen.getByTestId('group-mention-hint')).toBeTruthy();
    reopened.rerender(<Tooltip.Provider><Inbox entries={[...mentions,{messageId:'new',authorName:'Peer',text:'New request'}]} /></Tooltip.Provider>);
    expect(screen.getByTestId('group-mention-hint').getAttribute('data-count')).toBe('1');
    act(() => { vi.advanceTimersByTime(3999); });
    expect(screen.getByTestId('group-mention-hint')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByTestId('group-mention-hint')).toBeNull();
    expect(screen.getByTestId('bot-group-mentions-unread-dot')).toBeTruthy();
    reopened.rerender(<Tooltip.Provider><Inbox entries={[]} /></Tooltip.Provider>);
    expect(screen.queryByTestId('bot-group-mentions-unread-dot')).toBeNull();
  });

  it('renders long markdown mentions as clamped plain-text previews without auto-focusing the first row', () => {
    const longMarkdown = [
      '已完成「跨设备管理伙伴」补全（未修改 `cindy-server`）：',
      '- **PR**: https://github.com/makecindy/cindy/pull/19355',
      '---',
      '### 4 项实现摘要',
      '1. **支持建群** - [BotSessionContentHeader.tsx](file:///workspace/apps/desktop/src/renderer/features/bots/BotSessionContentHeader.tsx)',
    ].join('\n');
    render(
      <GroupMentionHistoryButton
        mentions={[{ messageId: 'long-md', threadRootId: 'root', authorName: 'Cindy', text: longMarkdown }]}
        onOpen={vi.fn()}
        onLocate={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('bot-group-mentions-button'));
    const rowButton = document.querySelector<HTMLButtonElement>('[data-mention-message="long-md"]');
    expect(rowButton).toBeTruthy();
    expect(document.activeElement).not.toBe(rowButton);
    expect(rowButton?.textContent).toContain('已完成「跨设备管理伙伴」补全（未修改 cindy-server）：');
    expect(rowButton?.textContent).toContain('BotSessionContentHeader.tsx');
    expect(rowButton?.textContent).not.toContain('**PR**');
    expect(rowButton?.textContent).not.toContain('file:///');
    const previewSpan = rowButton?.querySelector('span');
    expect(previewSpan?.className).toContain('line-clamp-2');
  });

  it('keeps the mention hint persistent in topic mode until explicitly dismissed and renders mention/unread badges on topic cards', () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const locate = vi.fn();
    const mentions = [{ messageId: 'topic-m1', threadRootId: 'topic-root', authorName: 'Peer', text: '@我 请确认' }];
    const view = render(
      <BotGroupThreadHint groupId="topic-persist-room" threads={[]} openRootId={null} onOpen={vi.fn()}
        mentions={mentions} onLocateMention={locate} active persistMentionHint />,
    );
    expect(screen.getByTestId('group-mention-hint').getAttribute('data-count')).toBe('1');
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.getByTestId('group-mention-hint')).toBeTruthy();
    view.rerender(
      <Tooltip.Provider>
        <BotGroupThreadHint groupId="topic-persist-room" threads={[]} openRootId={null} onOpen={vi.fn()}
          mentions={mentions} onLocateMention={locate} active={false} persistMentionHint />
      </Tooltip.Provider>,
    );
    view.rerender(
      <Tooltip.Provider>
        <BotGroupThreadHint groupId="topic-persist-room" threads={[]} openRootId={null} onOpen={vi.fn()}
          mentions={mentions} onLocateMention={locate} active persistMentionHint />
      </Tooltip.Provider>,
    );
    expect(screen.getByTestId('group-mention-hint')).toBeTruthy();
    fireEvent.click(screen.getByTestId('group-mention-dismiss'));
    expect(screen.queryByTestId('group-mention-hint')).toBeNull();

    render(
      <BotGroupTopicCardFooter
        message={{ ...message, id: 'topic-root', replyCount: 3, threadUnread: { count: 2, mentioned: true, latest: 9 } }}
        members={[]}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByTestId('bot-group-topic-unread-mention').textContent).toContain('bots.groupChat.server.thread.mentionedYou');
    expect(screen.getByTestId('bot-group-topic-unread-count').textContent).toContain('bots.groupChat.server.thread.newReplies');
  });

  it('preserves thread unread in the background and acknowledges on returning to the window', async () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    onTestFinished(() => { focus.mockRestore(); visibility.mockRestore(); });
    let changed = () => {};
    window.electronAPI.maker.onBotGroupChanged = callback => {
      changed = () => callback({ groupId: group.id, change: 'messages' }, undefined);
      return () => {};
    };
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    await screen.findByText('Root message');
    expect(mocks.thread).toHaveBeenLastCalledWith(expect.objectContaining({ markRead: false }));
    focus.mockReturnValue(true);
    visibility.mockReturnValue('hidden');
    act(changed);
    await waitFor(() => expect(mocks.thread).toHaveBeenCalledTimes(2));
    expect(mocks.thread).toHaveBeenLastCalledWith(expect.objectContaining({ markRead: false }));
    visibility.mockReturnValue('visible');
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(mocks.thread).toHaveBeenLastCalledWith(expect.objectContaining({ markRead: true })));
  });

  it.each([{ archived: true }, { archived: false, dissolvedAt: '2026-10-15T00:00:00.000Z' }])('keeps terminal thread replies read-only and focuses close (%j)', async state => {
    render(<ChatThreadPanel group={{ ...group, ...state }} rootId="root" onClose={vi.fn()} />);
    await screen.findByText('Root message');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole('checkbox', { name: k('thread.alsoSend') }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'bots.close' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Unsent reply' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect((screen.getByRole('button', { name: k('sendReply') }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it.each(['GROUP_DISSOLVED', 'CONVERSATION_DISSOLVED'])('maps dissolution error %s to its explanation', code => {
    expect(chatErrorKey(code)).toBe('bots.groupChat.lifecycle.dissolved');
  });

  it.each([{ archived: true }, { dissolvedAt: '2026-10-15T00:00:00.000Z' }])('stops sharing and retrying thread copies after the group becomes read-only (%j)', async state => {
    const room = { ...group, id: `terminal-${JSON.stringify(state)}` };
    mocks.thread.mockResolvedValue({ ok: true, root: message, replies: [{ ...message, id: 'reply', kind: 'message', content: 'Existing reply' }], hasMore: false });
    mocks.reply.mockResolvedValue({ ok: true, messageId: 'reply' });
    mocks.shareToMain.mockResolvedValue({ ok: false, errorCode: 'SERVICE_ERROR' });
    const view = render(<ChatThreadPanel group={room} rootId="root" onClose={vi.fn()} />);
    await screen.findByText('Existing reply');
    fireEvent.click(screen.getByRole('checkbox', { name: k('thread.alsoSend') }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Send to both' } });
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    await screen.findByRole('button', { name: k('thread.retryPost') });
    view.rerender(<Tooltip.Provider><ChatThreadPanel group={{ ...room, ...state }} rootId="root" onClose={vi.fn()} /></Tooltip.Provider>);
    const retry = screen.getByRole('button', { name: k('thread.retryPost') }) as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    fireEvent.click(retry);
    const reply = screen.getByText('Existing reply').closest('article')!;
    const more = within(reply).queryByRole('button', { name: 'chat.messageActionBar.moreActions' });
    if (more) fireEvent.pointerDown(more, { button: 0, ctrlKey: false });
    expect(screen.queryByRole('menuitem', { name: k('thread.postToMain') })).toBeNull();
    expect(mocks.shareToMain).toHaveBeenCalledOnce();
  });

  it('renders root, self and bot thread rows without outer bubbles, with inline read receipts and reactions', async () => {
    const room: BotGroupDetail = {
      ...group,
      id: 'thread-bare-room',
      supportsMessageReaders: true,
      members: [
        ...group.members,
        { botId: 'me', name: 'Chris', displayName: 'Chris', avatar: '', avatarColor: '', isSelf: true, status: 'active' },
      ],
    };
    mocks.thread.mockResolvedValue({
      ok: true,
      root: { ...message, id: 'root', content: 'Long root discussion' },
      replies: [
        { ...message, id: 'r-self', sequence: 2, authorKind: 'user', isSelf: true, authorBotId: null, authorName: '', content: 'Self thread reply', readByOthers: true },
        { ...message, id: 'r-bot', sequence: 3, authorKind: 'bot', authorBotId: 'bot', authorName: 'Ann', content: 'Bot thread reply', reactions: [{ emoji: '👍', count: 1, me: true }] },
      ],
      hasMore: false,
    });
    render(<ChatThreadPanel group={room} rootId="root" onClose={vi.fn()} />);
    await screen.findByText('Bot thread reply');
    for (const id of ['root', 'r-self', 'r-bot']) {
      const row = document.querySelector(`[data-bot-group-message-id="${id}"]`)!;
      expect(row.querySelector('[data-thread-bare]')).not.toBeNull();
      expect(row.querySelector('[data-bot-group-message-actions]')?.className).toContain('chat-thread-hover-toolbar');
    }
    const selfRow = document.querySelector('[data-bot-group-message-id="r-self"]')!;
    expect(within(selfRow as HTMLElement).getByText('Chris')).toBeTruthy();
    expect(within(selfRow as HTMLElement).getByTestId('read-receipt').getAttribute('data-read')).toBe('true');
    const botRow = document.querySelector('[data-bot-group-message-id="r-bot"]')!;
    expect(botRow.querySelector('[data-message-reactions][data-inline]')).not.toBeNull();
  });

  it('keeps a single header read receipt per merged self block reflecting its latest reply and keeps masked blocks separate', async () => {
    const room: BotGroupDetail = {
      ...group,
      id: 'thread-merged-read-receipt',
      supportsMessageReaders: true,
      members: [
        ...group.members,
        { botId: 'me', name: 'Chris', displayName: 'Chris', avatar: '', avatarColor: '', isSelf: true, status: 'active' },
      ],
    };
    const t0 = 1_760_000_000_000;
    mocks.thread.mockResolvedValue({
      ok: true,
      root: { ...message, id: 'root', createdAt: t0, content: 'Root prompt' },
      replies: [
        { ...message, id: 'r-self-1', sequence: 2, createdAt: t0 + 10_000, authorKind: 'user', isSelf: true, authorBotId: null, authorName: '', content: 'First line', readByOthers: true },
        { ...message, id: 'r-self-2', sequence: 3, createdAt: t0 + 20_000, authorKind: 'user', isSelf: true, authorBotId: null, authorName: '', content: 'Second line', readByOthers: false },
        {
          ...message,
          id: 'r-mask',
          sequence: 4,
          createdAt: t0 + 30_000,
          authorKind: 'user',
          isSelf: true,
          authorBotId: null,
          authorName: '',
          content: 'Masked reply',
          readByOthers: true,
          maskAttribution: { self: { id: 'me', name: 'Chris', avatarUrl: null }, companion: { id: 'bot', name: 'Ann', avatarUrl: null }, sourceMessageId: 'root' },
        },
      ],
      hasMore: false,
    });
    render(<ChatThreadPanel group={room} rootId="root" onClose={vi.fn()} />);
    await screen.findByText('Masked reply');
    const firstRow = document.querySelector('[data-bot-group-message-id="r-self-1"]') as HTMLElement;
    const secondRow = document.querySelector('[data-bot-group-message-id="r-self-2"]') as HTMLElement;
    const maskRow = document.querySelector('[data-bot-group-message-id="r-mask"]') as HTMLElement;
    const mergedReceipt = within(firstRow).getByTestId('read-receipt');
    expect(mergedReceipt.getAttribute('data-read')).toBe('false');
    expect(within(secondRow).queryByTestId('read-receipt')).toBeNull();
    fireEvent.click(mergedReceipt);
    await waitFor(() => expect(mocks.readers).toHaveBeenCalledWith({ groupId: room.id, messageId: 'r-self-2' }));
    expect(within(maskRow).getByTestId('read-receipt').getAttribute('data-read')).toBe('true');
  });

  it('shows unified large-group relevant read and unread sections for both thread root and thread replies', async () => {
    const room: BotGroupDetail = {
      ...group,
      id: 'thread-large-group-readers',
      supportsMessageReaders: true,
      members: [
        ...group.members,
        { botId: 'me', actorId: 'me', name: 'Chris', displayName: 'Chris', avatar: '', avatarColor: '', isSelf: true, status: 'active' },
        { botId: 'u-ada', actorId: 'u-ada', name: 'Ada', displayName: 'Ada', avatar: '', avatarColor: '', status: 'active' },
        { botId: 'u-kai', actorId: 'u-kai', name: 'Kai', displayName: 'Kai', avatar: '', avatarColor: '', status: 'active' },
        { botId: 'u-leo', actorId: 'u-leo', name: 'Leo', displayName: 'Leo', avatar: '', avatarColor: '', status: 'active' },
      ],
    };
    mocks.thread.mockResolvedValue({
      ok: true,
      root: {
        ...message,
        id: 'root-lg',
        authorKind: 'user',
        isSelf: true,
        authorBotId: null,
        authorName: '',
        content: '@Ada @Kai 请确认这个话题结论',
        readByOthers: true,
      },
      replies: [
        {
          ...message,
          id: 'r-peer',
          sequence: 2,
          threadRootId: 'root-lg',
          authorKind: 'user',
          isSelf: false,
          authorBotId: 'u-ada',
          authorName: 'Ada',
          content: '我这边已确认。',
        },
        {
          ...message,
          id: 'r-self-lg',
          sequence: 3,
          threadRootId: 'root-lg',
          authorKind: 'user',
          isSelf: true,
          authorBotId: null,
          authorName: '',
          content: '@Kai 补充一份变更清单，群管理也帮忙看下。',
          readByOthers: true,
        },
      ],
      hasMore: false,
    });
    mocks.readers.mockImplementation(async ({ messageId }: { messageId: string }) => ({
      ok: true,
      readers: messageId === 'root-lg'
        ? {
            messageId,
            eligibleCount: 180,
            readCount: 37,
            listed: false,
            readers: [],
            relevant: {
              readers: [{ actorId: 'u-ada', name: 'Ada', readAt: 1, formerMember: false }],
              unread: [{ actorId: 'u-kai', name: 'Kai', readAt: null, formerMember: false }],
            },
          }
        : {
            messageId,
            eligibleCount: 180,
            readCount: 19,
            listed: false,
            readers: [],
            relevant: {
              readers: [{ actorId: 'u-ada', name: 'Ada', readAt: 2, formerMember: false }],
              unread: [
                { actorId: 'u-kai', name: 'Kai', readAt: null, formerMember: false },
                { actorId: 'u-leo', name: 'Leo', readAt: null, formerMember: false },
              ],
            },
          },
    }));
    render(<ChatThreadPanel group={room} rootId="root-lg" onClose={vi.fn()} />);
    await screen.findByText('@Kai 补充一份变更清单，群管理也帮忙看下。');

    const rootRow = document.querySelector('[data-bot-group-message-id="root-lg"]') as HTMLElement;
    fireEvent.click(within(rootRow).getByTestId('read-receipt'));
    await waitFor(() => expect(mocks.readers).toHaveBeenCalledWith({ groupId: room.id, messageId: 'root-lg' }));
    const rootDialog = await screen.findByRole('dialog');
    expect(within(rootDialog).getByText(k('readersOfTotal'))).toBeTruthy();
    expect(within(rootDialog).getByText(k('readersRelevantNote'))).toBeTruthy();
    expect(within(rootDialog).getByText(k('readersHeading'))).toBeTruthy();
    expect(within(rootDialog).getByText(k('readersUnreadHeading'))).toBeTruthy();
    expect(within(rootDialog).getByText('Ada')).toBeTruthy();
    expect(within(rootDialog).getByText('Kai')).toBeTruthy();
    fireEvent.keyDown(rootDialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const replyRow = document.querySelector('[data-bot-group-message-id="r-self-lg"]') as HTMLElement;
    fireEvent.click(within(replyRow).getByTestId('read-receipt'));
    await waitFor(() => expect(mocks.readers).toHaveBeenCalledWith({ groupId: room.id, messageId: 'r-self-lg' }));
    const replyDialog = await screen.findByRole('dialog');
    expect(within(replyDialog).getByText(k('readersRelevantNote'))).toBeTruthy();
    expect(within(replyDialog).getByText('Ada')).toBeTruthy();
    expect(within(replyDialog).getByText('Kai')).toBeTruthy();
    expect(within(replyDialog).getByText('Leo')).toBeTruthy();
  });

  it('still sends the last follow click when an earlier save failed but may have been kept', async () => {
    mocks.thread.mockResolvedValue({ ok: true, root: message, replies: [], hasMore: false, following: false });
    let failFirst: (error: Error) => void = () => {};
    mocks.followThread.mockReturnValueOnce(new Promise((_resolve, reject) => { failFirst = reject; }))
      .mockResolvedValueOnce({ ok: true, following: false });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const follow = await waitFor(() => {
      const button = document.querySelector('[data-thread-follow]') as HTMLButtonElement | null;
      if (!button) throw new Error('follow switch not shown');
      return button;
    });
    fireEvent.click(follow);
    expect(follow.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(follow);
    expect(follow.getAttribute('aria-pressed')).toBe('false');
    await act(async () => { failFirst(new Error('timeout')); });
    await waitFor(() => expect(mocks.followThread).toHaveBeenCalledTimes(2));
    expect(mocks.followThread.mock.calls.map(([input]) => input.following)).toEqual([true, false]);
    expect(follow.getAttribute('aria-pressed')).toBe('false');
  });

  it('saves the last follow click even after the Thread panel closes', async () => {
    mocks.thread.mockResolvedValue({ ok: true, root: message, replies: [], hasMore: false, following: false });
    let finishFirst: (value: { ok: true; following: boolean }) => void = () => {};
    mocks.followThread.mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }))
      .mockResolvedValueOnce({ ok: true, following: false });
    const view = render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const follow = await waitFor(() => {
      const button = document.querySelector('[data-thread-follow]') as HTMLButtonElement | null;
      if (!button) throw new Error('follow switch not shown');
      return button;
    });
    fireEvent.click(follow);
    fireEvent.click(follow);
    view.unmount();
    await act(async () => { finishFirst({ ok: true, following: true }); });
    await waitFor(() => expect(mocks.followThread).toHaveBeenCalledTimes(2));
    expect(mocks.followThread.mock.calls.map(([input]) => input.following)).toEqual([true, false]);
  });

  it('joins the running follow save when the same Thread reopens, so the last click is saved last', async () => {
    mocks.thread.mockResolvedValue({ ok: true, root: message, replies: [], hasMore: false, following: false });
    let active = 0, most = 0;
    const pending: Array<() => void> = [];
    mocks.followThread.mockImplementation((input: { following: boolean }) => {
      active += 1; most = Math.max(most, active);
      return new Promise(resolve => pending.push(() => { active -= 1; resolve({ ok: true, following: input.following }); }));
    });
    const followSwitch = () => waitFor(() => {
      const button = document.querySelector('[data-thread-follow]') as HTMLButtonElement | null;
      if (!button) throw new Error('follow switch not shown');
      return button;
    });
    const first = render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    fireEvent.click(await followSwitch());
    fireEvent.click(await followSwitch());
    first.unmount();
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    await waitFor(async () => expect((await followSwitch()).getAttribute('aria-pressed')).toBe('false'));
    fireEvent.click(await followSwitch());
    while (pending.length) await act(async () => { pending.shift()!(); });
    await waitFor(() => expect((document.querySelector('[data-thread-follow]') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true'));
    expect(most).toBe(1);
    expect(mocks.followThread.mock.calls.at(-1)![0].following).toBe(true);
  });

  it('refits a typed thread reply when the panel width changes, not when only its height does', () => {
    const observed: Array<{ target: Element; callback: () => void }> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(target: Element) { observed.push({ target, callback: this.callback }); }
      disconnect() {}
    });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
    let width = 400, contentHeight = 48;
    Object.defineProperty(input, 'clientWidth', { configurable: true, get: () => width });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => contentHeight });
    fireEvent.change(input, { target: { value: 'A long reply that wraps onto several lines' } });
    expect(input.style.height).toBe('48px');
    const refit = observed.find(entry => entry.target === input)!.callback;
    width = 200; contentHeight = 96;
    refit();
    expect(input.style.height).toBe('96px');
    contentHeight = 120;
    refit();
    expect(input.style.height).toBe('96px');
  });

  it('keeps the focus in a sending thread reply, shows it in the thread at once, and sends it only once', async () => {
    let settle: (value: { ok: true; messageId: string }) => void = () => {};
    mocks.reply.mockReturnValue(new Promise(resolve => { settle = resolve; }));
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
    const sendButton = screen.getByRole('button', { name: k('sendReply') }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    input.focus();
    fireEvent.change(input, { target: { value: 'In flight' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(input.value).toBe(''));
    expect(document.activeElement).toBe(input);
    expect(sendButton.disabled).toBe(true);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(sendButton);
    expect(mocks.reply).toHaveBeenCalledOnce();
    settle({ ok: true, messageId: 'reply' });
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
    expect(input.readOnly).toBe(false);
    expect(document.activeElement).toBe(input);
  });

  it('keeps the caret in the reply when the send button is pressed with the mouse', () => {
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
    const sendButton = screen.getByRole('button', { name: k('sendReply') });
    fireEvent.change(input, { target: { value: 'Clicked send' } });
    input.focus();
    expect(fireEvent.mouseDown(sendButton)).toBe(false);
    input.blur();
    expect(fireEvent.mouseDown(sendButton)).toBe(true);
  });

  it('closes from the square hit area and uses the rounded chrome hover treatment', () => {
    const onClose = vi.fn();
    render(<ChatThreadPanel group={group} rootId="root" onClose={onClose} />);
    const close = screen.getByRole('button', { name: 'bots.close' });
    expect(close.className).toContain('w-8 rounded-none px-0');
    expect(close.classList.contains('[&.cindy-button::before]:rounded-full')).toBe(true);
    expect(close.classList.contains('enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--surface-hover)]')).toBe(true);
    expect(close.className).toContain('focus-visible:ring-2');
    expect(close.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    fireEvent.click(close, { clientX: 1, clientY: 1 });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'private-diagnostic'])('keeps existing thread notices visible without a valid runtime code: %s', async runtimeFailureCode => {
    mocks.thread.mockResolvedValue({ ok: true, root: message, replies: [{ ...message, id: 'old-notice', kind: 'notice',
      content: 'Existing system notice', runtimeFailureCode }], hasMore: false });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    expect(await screen.findByText('Existing system notice')).toBeTruthy();
    expect(screen.queryByText('private-diagnostic')).toBeNull();
  });

  it('renders the current root failure beside the root and removes it when a refreshed page clears the failure', async () => {
    const ownedGroup = {
      ...group,
      members: [
        { botId: 'bot', actorId: 'bot', actorKind: 'bot', name: 'Bot', isOwned: true, assistant: false, avatar: '', avatarColor: 'gray', status: 'active' },
        { botId: 'peer-bot', actorId: 'peer-bot', actorKind: 'bot', name: 'PeerBot', isOwned: false, assistant: false, avatar: '', avatarColor: 'gray', status: 'active' },
      ],
    } as unknown as BotGroupDetail;
    const failure = { executionId: 'root-run', epoch: 1, sourceMessageId: message.id, botId: 'bot', botName: 'Bot', code: 'QUOTA_EXCEEDED', planId: null };
    const peerFailure = { executionId: 'peer-run', epoch: 1, sourceMessageId: message.id, botId: 'peer-bot', botName: 'PeerBot', code: 'RATE_LIMITED', planId: null };
    mocks.thread.mockResolvedValueOnce({ ok: true, root: message, executionFailures: [failure, peerFailure], replies: [], hasMore: true })
      .mockResolvedValue({ ok: true, root: message, executionFailures: [], replies: [], hasMore: false });
    render(<ChatThreadPanel group={ownedGroup} rootId="root" onClose={vi.fn()} />);
    const text = 'bots.groupChat.notice.runtimeFailure.QUOTA_EXCEEDED';
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByText('bots.groupChat.notice.runtimeFailure.RATE_LIMITED')).toBeNull();
    expect(screen.getByText('Root message')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await waitFor(() => expect(screen.queryByText(text)).toBeNull());
    expect(screen.getByText('Root message')).toBeTruthy();
  });

  it('loads an earlier Thread reply below a page of hidden notices', async () => {
    mocks.thread.mockResolvedValueOnce({ ok: true, root: message, replies: [], hasMore: true, pageOldestSequence: 100 })
      .mockResolvedValueOnce({ ok: true, root: message, replies: [{ ...message, id: 'earlier-reply', sequence: 99, content: 'Earlier visible reply' }], hasMore: false });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    expect(await screen.findByText('Earlier visible reply')).toBeTruthy();
    expect(mocks.thread).toHaveBeenLastCalledWith(expect.objectContaining({ before: 100 }));
    expect(screen.queryByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' })).toBeNull();
  });

  it('retains the loaded Thread when a full adjacent page of replies arrives', async () => {
    const replies = (start: number) => Array.from({ length: 50 }, (_, i) => ({
      ...message, id: `reply-${start + i}`, sequence: start + i, content: `Reply ${start + i}`,
      reactions: start + i === 51 ? message.reactions : [],
    }));
    mocks.thread.mockResolvedValueOnce({ ok: true, root: message, replies: replies(2), hasMore: false })
      .mockResolvedValue({ ok: true, root: message, replies: replies(52), hasMore: true });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const oldRow = (await screen.findByText('Reply 51')).closest('article')!;
    fireEvent.click(within(oldRow).getByRole('button', { name: k('reactionCount') }));
    act(() => shareSelectionStore.enter('bot-group:room:thread:root'));
    await screen.findByText('Reply 101');
    expect(screen.getByText('Reply 51').closest('article')).toBe(oldRow);
    expect(screen.getByText('Reply 2')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' })).toBeNull();
  });

  it('starts the Thread over from a latest page that no longer reaches the replies on screen', async () => {
    const early = { ...message, id: 'early', sequence: 5, content: 'Early reply' };
    const far = { ...message, id: 'far', sequence: 200, content: 'Far reply' };
    mocks.thread.mockResolvedValueOnce({ ok: true, root: message, replies: [early], hasMore: false })
      .mockResolvedValue({ ok: true, root: message, replies: [far], hasMore: true });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    await screen.findByText('Early reply');
    expect(screen.queryByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' })).toBeNull();
    const root = screen.getByText('Root message').closest('article')!;
    fireEvent.click(within(root).getByRole('button', { name: k('reactionCount') }));
    await screen.findByText('Far reply');
    expect(screen.queryByText('Early reply')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await waitFor(() => expect(mocks.thread.mock.calls.at(-1)?.[0]).toMatchObject({ before: 200 }));
  });

  it('drops an older Thread page that answers after the latest page started over', async () => {
    const latest = { ...message, id: 'latest', sequence: 100, content: 'Latest reply' };
    const older = { ...message, id: 'older', sequence: 4, content: 'Earlier reply' };
    const far = { ...message, id: 'far', sequence: 300, content: 'Far reply' };
    let finish!: (value: unknown) => void;
    mocks.thread.mockResolvedValueOnce({ ok: true, root: message, replies: [latest], hasMore: true })
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ ok: true, root: message, replies: [far], hasMore: true });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    const root = screen.getByText('Root message').closest('article')!;
    fireEvent.click(within(root).getByRole('button', { name: k('reactionCount') }));
    await screen.findByText('Far reply');
    await act(async () => finish({ ok: true, root: message, replies: [older], hasMore: false }));
    expect(screen.queryByText('Earlier reply')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await waitFor(() => expect(mocks.thread.mock.calls.at(-1)?.[0]).toMatchObject({ before: 300 }));
  });

  it('clears a retried failure on an older loaded Thread page without dropping its reply', async () => {
    const ownedGroup = {
      ...group,
      members: [{ botId: 'bot', actorId: 'bot', actorKind: 'bot', name: 'Bot', isOwned: true, assistant: false, avatar: '', avatarColor: 'gray', status: 'active' }],
    } as unknown as BotGroupDetail;
    const latest = { ...message, id: 'latest', sequence: 100, content: 'Latest reply' };
    const older = { ...message, id: 'older', sequence: 4, content: 'Earlier reply' };
    const failure = { executionId: 'older-run', epoch: 1, sourceMessageId: older.id, botId: 'bot', botName: 'Bot', code: 'AUTH_REQUIRED', planId: null };
    mocks.thread.mockResolvedValueOnce({ ok: true, root: message, replies: [latest], hasMore: true, executionFailures: [failure] })
      .mockResolvedValueOnce({ ok: true, root: message, replies: [older], hasMore: false, executionFailures: [failure] })
      .mockResolvedValue({ ok: true, root: message, replies: [latest], hasMore: true, executionFailures: [] });
    render(<ChatThreadPanel group={ownedGroup} rootId="root" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    await screen.findByText('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED');
    const root = screen.getByText('Root message').closest('article')!;
    fireEvent.click(within(root).getByRole('button', { name: k('reactionCount') }));
    await waitFor(() => expect(screen.queryByText('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED')).toBeNull());
    expect(screen.getByText('Earlier reply')).toBeTruthy();
    expect(screen.getByText('Latest reply')).toBeTruthy();
    expect(mocks.thread.mock.calls.at(-1)?.[0]).toMatchObject({ sourceMessageIds: [older.id, latest.id] });
  });

  it('stops a bulk retry of main-chat copies once the account is switched', async () => {
    mocks.reply.mockResolvedValueOnce({ ok: true, messageId: 'first' }).mockResolvedValueOnce({ ok: true, messageId: 'second' });
    mocks.shareToMain.mockResolvedValue({ ok: false, errorCode: 'SERVICE_ERROR' });
    render(<ChatThreadPanel group={group} rootId="retry-root" onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: k('replyPlaceholder') });
    for (const [count, text] of [[1, 'one'], [2, 'two']] as const) {
      fireEvent.click(screen.getByRole('checkbox', { name: k('thread.alsoSend') }));
      fireEvent.change(input, { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
      await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledTimes(count));
    }
    const retry = await screen.findByRole('button', { name: k('thread.retryPost') });
    let finish!: (value: unknown) => void;
    mocks.shareToMain.mockClear().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ ok: true, messageId: 'share', alreadyShared: false });
    fireEvent.click(retry);
    await waitFor(() => expect(mocks.shareToMain).toHaveBeenCalledTimes(1));
    mocks.ownerCurrent = false;
    finish({ ok: true, messageId: 'share', alreadyShared: false });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mocks.shareToMain).toHaveBeenCalledTimes(1);
  });

  it('names an unavailable share only for posting; a missing message elsewhere stays generic', () => {
    expect(chatErrorKey('SHARE_UNAVAILABLE')).toBe(k('thread.shareUnavailable'));
    expect(chatErrorKey('MESSAGE_NOT_FOUND')).toBe(k('requestFailed'));
  });

  it.each([[true, 'auto'], [false, 'smooth']] as const)('jumps to a shared reply without smooth scrolling when reduced motion is %s', (reduced, behavior) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduced && query === '(prefers-reduced-motion: reduce)' }));
    const scroller = document.createElement('div');
    const row = document.createElement('div');
    row.dataset.botGroupMessageId = 'reply';
    const overlay = document.createElement('div');
    overlay.dataset.groupLocateHighlight = '';
    overlay.hidden = true;
    const target = document.createElement('article');
    target.scrollIntoView = vi.fn();
    row.append(overlay, target);
    scroller.append(row);
    locateGroupMessage(scroller, target, { align: 'center' });
    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior });
    expect(overlay.hidden).toBe(false);
  });

  it('keeps looking for a shared reply when group pushes overtake its older-page reads', async () => {
    let latest = { ...message, id: 'latest', sequence: 100, content: 'Latest reply' };
    const target = { ...message, id: 'target', sequence: 4, content: 'Target reply' };
    const olderReads: Array<(value: unknown) => void> = [];
    mocks.thread.mockImplementation(({ before }: { before?: number }) => before
      ? new Promise(resolve => { olderReads.push(resolve); })
      : Promise.resolve({ ok: true, root: message, replies: [latest], hasMore: true }));
    let push!: (event: { groupId: string }, stamp: unknown) => void;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { onSelectionContextMenuAddToChat: () => () => {}, maker: {
      chatServer: mocks, onBotGroupChanged: (listener: typeof push) => { push = listener; return () => {}; },
    } } });

    onTestFinished(() => { delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView; });
    render(<ChatThreadPanel group={group} rootId="root" focus={{ messageId: target.id, nonce: 1 }} onClose={vi.fn()} />);
    await waitFor(() => expect(olderReads).toHaveLength(1));
    for (let overtaken = 1; overtaken <= 6; overtaken += 1) {
      latest = { ...latest, id: `latest-${overtaken}`, sequence: latest.sequence + 100 };
      push({ groupId: 'room' }, null);
      await waitFor(() => expect(olderReads).toHaveLength(overtaken + 1));
      olderReads[overtaken - 1]!({ ok: true, root: message, replies: [], hasMore: true });
    }
    olderReads.at(-1)!({ ok: true, root: message, replies: [target], hasMore: false });
    expect(await screen.findByText('Target reply')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('Target reply').closest('[data-bot-group-message-id]')?.querySelector('[data-group-locate-highlight]:not([hidden])')).not.toBeNull());
  });

  it('keeps only the last reaction picker when activating three message triggers', () => {
    render(<>{['first', 'second', 'third'].map(id =>
      <GroupReactionFixture key={id} pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} shareScope="group:room"
        groupId="room" message={{ ...message, id }} onChanged={vi.fn()} />
    )}</>);
    const triggers = screen.getAllByRole('button', { name: 'bots.groupChat.server.addReaction' });
    act(() => { for (const trigger of triggers) fireEvent.click(trigger); });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(triggers.map(button => button.getAttribute('aria-expanded'))).toEqual(['false', 'false', 'true']);
  });

  it('preserves copy and image sharing beside thread replies and reactions in one toolbar', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined), reply = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<GroupReactionFixture pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} shareScope="group:room" groupId="room" message={{ ...message, replyCount: 2 }} onReply={reply} onChanged={vi.fn()} />);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'chat.messageActionBar.copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Root message'));
    fireEvent.click(screen.getByRole('button', { name: k('openTopic') }));
    expect(reply).toHaveBeenCalledOnce();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'chat.shareImage.entry' }));
    expect(shareSelectionStore.isActive('group:room')).toBe(true);
    expect(shareSelectionStore.getSelectedIds()).toEqual(['root']);
    fireEvent.click(screen.getByRole('button', { name: k('addReaction') }));
    fireEvent.click(screen.getByRole('button', { name: '🎉' }));
    await waitFor(() => expect(mocks.react).toHaveBeenCalledWith({ groupId: 'room', messageId: 'root', emoji: '🎉', present: true }));
  });

  it('shows the Thread root and reply attachments as pictures, chips and honest states, never as body text', async () => {
    const image = { id: 'img', name: 'clipboard-1791877522388.png', category: 'image', mimeType: 'image/png', size: 1, url: 'cindy-media://blobs/img.png', path: null };
    const loading = { id: 'late', name: 'late.png', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'loading' };
    const lost = { id: 'lost', name: 'spec.pdf', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'unavailable' };
    const file = { id: 'doc', name: 'notes.md', category: 'text', mimeType: 'text/markdown', size: 1, url: null, path: '/tmp/notes.md' };
    mocks.thread.mockResolvedValue({ ok: true, root: { ...message, content: '只要伙伴能管理session', attachments: [image, loading] },
      replies: [{ ...message, id: 'reply', sequence: 2, content: '', attachments: [file, lost] }], hasMore: false });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const root = (await screen.findByText('只要伙伴能管理session')).closest('article')!;
    expect(within(root).getByAltText('clipboard-1791877522388.png')).toBeTruthy();
    expect(within(root).getByText('chat.imageMissing.loading')).toBeTruthy();
    expect(within(root).getByText('late.png')).toBeTruthy();
    const reply = screen.getByText('notes.md').closest('article')!;
    expect(within(reply).getByRole('button', { name: 'notes.md' })).toBeTruthy();
    expect(within(reply).getByRole('status', { name: 'spec.pdf, bots.groupChat.files.unavailable' })).toBeTruthy();
    expect(within(reply).queryByRole('button', { name: /spec\.pdf/ })).toBeNull();
    expect(document.body.textContent).not.toContain('[附件:');
  });

  it('updates an attachment on an earlier Thread page when its download finishes', async () => {
    let push: ((event: { groupId: string }, stamp?: unknown) => void) | undefined;
    (window.electronAPI.maker as unknown as { onBotGroupChanged: unknown }).onBotGroupChanged = (callback: typeof push) => { push = callback; return () => {}; };
    let arrived = false;
    const latest = { ...message, id: 'latest', sequence: 60, content: 'Latest reply' };
    const older = (ready: boolean) => ({ ...message, id: 'older', sequence: 5, content: 'Earlier reply', attachments: [ready
      ? { id: 'old', name: 'old.png', category: 'image', mimeType: 'image/png', size: 1, url: 'cindy-media://blobs/old.png', path: null }
      : { id: 'old', name: 'old.png', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'loading' }] });
    mocks.thread.mockImplementation(async ({ before }: { before?: number }) => before === undefined
      ? { ok: true, root: message, replies: [latest], hasMore: true }
      : { ok: true, root: message, replies: [older(arrived)], hasMore: false });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    expect(await screen.findByText('chat.imageMissing.loading')).toBeTruthy();
    arrived = true;
    push?.({ groupId: 'room' });
    expect(await screen.findByAltText('old.png')).toBeTruthy();
    expect(screen.queryByText('chat.imageMissing.loading')).toBeNull();
    expect(mocks.thread.mock.calls.map(([input]) => (input as { before?: number }).before)).toEqual([undefined, 60, undefined, 6]);
  });

  it('shares thread messages separately from the main timeline and excludes controls from the image', async () => {
    const view = render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const article = (await screen.findByText('Root message')).closest('article')!;
    fireEvent.pointerDown(within(article).getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'chat.shareImage.entry' }));
    const scope = 'bot-group:room:thread:root';
    expect(shareSelectionStore.isActive(scope)).toBe(true);
    expect(queryShareableMessageIds(scope)).toEqual(['root']);
    expect(queryShareableMessageIds('bot-group:room')).toEqual([]);
    expect(screen.queryByRole('textbox', { name: k('replyPlaceholder') })).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.shareImage.copy' })).toBeTruthy();
    const clone = article.cloneNode(true) as HTMLElement;
    stripInteractiveElements(clone);
    expect(clone.textContent).toContain('Human');
    expect(clone.textContent).toContain('Root message');
    expect(clone.querySelector('button')).toBeNull();
    view.unmount();
    expect(shareSelectionStore.getActiveSessionId()).toBeNull();
  });

  it('removes only the current actor reaction and refreshes the authoritative message', async () => {
    const changed = vi.fn();
    render(<GroupReactionFixture pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} shareScope="group:room" groupId="room" message={message} onChanged={changed} />);
    const reaction = screen.getByRole('button', { name: k('reactionCount') });
    expect(reaction.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(reaction);
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(mocks.react).toHaveBeenCalledWith({ groupId: 'room', messageId: 'root', emoji: '👍', present: false });
  });

  it('keeps a failed thread reaction until a normal refresh returns the unchanged root', async () => {
    let push = () => {};
    window.electronAPI.maker.onBotGroupChanged = listener => {
      push = () => listener({ groupId: group.id, change: 'messages' }, undefined);
      return () => {};
    };
    mocks.react.mockResolvedValue({ ok: false, errorCode: 'SERVICE_ERROR' });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const chip = await screen.findByRole('button', { name: k('reactionCount') });
    await act(async () => fireEvent.click(chip));
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    expect(mocks.thread).toHaveBeenCalledTimes(1);
    await act(async () => push());
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(mocks.thread).toHaveBeenCalledTimes(2);
    expect(mocks.react).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('refreshes an opened older Thread reaction (projection: %s)', async projection => {
    const latest = { ...message, id: 'latest', sequence: 100, content: 'Latest reply', reactions: [] };
    const older = { ...message, id: 'older', sequence: 4, content: 'Earlier reply', reactions: [{ emoji: '👍', count: 1, me: false }] };
    const updated = { ...older, reactions: [{ emoji: '👍', count: 2, me: true }] };
    let reacted = false;
    mocks.thread.mockImplementation(async (input: { before?: number }) => input.before
      ? { ok: true, root: message, replies: [reacted ? updated : older], hasMore: input.before === 5 }
      : { ok: true, root: message, replies: [latest], hasMore: true, ...(projection && reacted ? { messageUpdates: [updated] } : {}) });
    mocks.react.mockImplementation(async () => { reacted = true; return { ok: true }; });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' }));
    const earlier = (await screen.findByText('Earlier reply')).closest('article')!;
    expect(screen.queryByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' })).toBeNull();
    const chip = within(earlier).getByRole('button', { name: k('reactionCount') });
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(chip);
    const earlierChip = () => within(screen.getByText('Earlier reply').closest('article')!).getByRole('button', { name: k('reactionCount') });
    await waitFor(() => expect(earlierChip().getAttribute('aria-pressed')).toBe('true'));
    await waitFor(() => expect(earlierChip().textContent).toContain('2'));
    expect(mocks.react).toHaveBeenCalledWith({ groupId: 'room', messageId: 'older', emoji: '👍', present: true });
    expect(mocks.thread.mock.calls.map(([input]) => input.before)).toEqual(projection
      ? [undefined, 100, undefined] : [undefined, 100, undefined, 5]);
    expect(screen.queryByRole('button', { name: 'bots.groupChat.timeline.loadEarlier' })).toBeNull();
    expect(screen.getByText('Latest reply')).toBeTruthy();
  });

  it('does not autofocus the composer when reopening a cached personal mention', async () => {
    const room = { ...group, id: 'cached-mention-focus', historyRevision: 'cached-mention-focus' };
    const reply = { ...message, id: 'cached-personal-reply', sequence: 2, threadRootId: 'root', content: '@Me cached reply', reactions: [] };
    mocks.thread.mockResolvedValue({ ok: true, historyRevision: room.historyRevision, root: { ...message, id: 'root', reactions: [] },
      replies: [reply], hasMore: false });
    const first = render(<ChatThreadPanel group={room} rootId="root" onClose={vi.fn()} />);
    await screen.findByText('@Me cached reply');
    first.unmount();
    const draft = document.createElement('textarea');
    document.body.append(draft);
    draft.focus();
    onTestFinished(() => draft.remove());
    render(<ChatThreadPanel group={room} rootId="root" onClose={vi.fn()} focus={{ messageId: reply.id, nonce: 1, personalMention: true }} />);
    expect(screen.getByText('@Me cached reply')).toBeTruthy();
    expect(document.activeElement).toBe(draft);
    await act(async () => {});
    expect(document.activeElement).toBe(draft);
  });

  it.each([false, true])('locates an older topic mention while preserving draft editing (%s)', async editing => {
    const room = { ...group, id: 'deferred-topic-' + editing, historyRevision: 'deferred-topic-' + editing };
    const old = { ...message, id: 'older-personal-reply', sequence: 2, threadRootId: 'root', content: '@Me older reply', reactions: [] };
    const latest = { ...old, id: 'latest-reply', sequence: 20, content: 'Latest reply' };
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    mocks.thread.mockImplementation(async ({ before }: { before?: number }) => {
      if (before) await gate;
      return { ok: true, historyRevision: room.historyRevision, root: { ...message, id: 'root', reactions: [] },
        replies: [before ? old : latest], hasMore: !before };
    });
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.botGroupMessageId === old.id ? new DOMRect(0, 30, 200, 40) : new DOMRect();
    });
    onTestFinished(() => { bounds.mockRestore(); });
    const view = render(<ChatThreadPanel group={room} rootId="root" onClose={vi.fn()} focus={{
      messageId: old.id, nonce: 1, personalMention: true,
    }} />);
    await screen.findByText('Latest reply');
    const timeline = view.container.querySelector<HTMLElement>('[data-group-mention-viewport]')!;
    Object.defineProperty(timeline, 'clientHeight', { configurable: true, value: 500 });
    await waitFor(() => expect(mocks.thread.mock.calls.some(([input]) => input.before)).toBe(true));
    const draft = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
    if (editing) {
      act(() => draft.focus());
      fireEvent.change(draft, { target: { value: 'Keep topic draft' } });
    }
    await act(async () => { finish(); await gate; });
    await waitFor(() => expect(timeline.querySelector('[data-bot-group-message-id="older-personal-reply"] [data-group-locate-highlight]:not([hidden])')).not.toBeNull());
    if (editing) {
      expect(document.activeElement).toBe(draft);
      expect(draft.value).toBe('Keep topic draft');
    }
  });

  it.each(['MESSAGE_NOT_FOUND', 'CONVERSATION_NOT_FOUND'])('scopes warm topic eviction to the error (%s)', async errorCode => {
    const room = { ...group, id: `scope-${errorCode}`, historyRevision: `scope-${errorCode}` };
    mocks.thread.mockImplementation(async ({ rootId }: { rootId: string }) => ({ ok: true,
      historyRevision: room.historyRevision, root: { ...message, id: rootId, reactions: [] },
      replies: [{ ...message, id: `${rootId}-reply`, sequence: 2, content: `${rootId} cached reply`, reactions: [] }], hasMore: false }));
    const open = (rootId: string) => render(<ChatThreadPanel group={room} rootId={rootId} onClose={vi.fn()} />);
    for (const rootId of ['other', 'root']) {
      const view = open(rootId);
      await screen.findByText(`${rootId} cached reply`);
      view.unmount();
    }
    let finish!: (value: unknown) => void;
    mocks.thread.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const missing = open('root');
    expect(screen.getByText('root cached reply')).toBeTruthy();
    await act(async () => finish({ ok: false, errorCode }));
    expect(screen.queryByText('root cached reply')).toBeNull();
    missing.unmount();
    const retry = open('root');
    expect(screen.queryByText('root cached reply')).toBeNull();
    retry.unmount();
    open('other');
    expect(Boolean(screen.queryByText('other cached reply'))).toBe(errorCode === 'MESSAGE_NOT_FOUND');
  });

  it('re-reads Thread reactors only when this message or the whole room changed, even if the page is not reloaded', async () => {
    const thread = (revisions: Pick<BotGroupDetail, 'reactionRevision' | 'reactionRevisions'>) =>
      <ChatThreadPanel group={{ ...group, ...revisions }} rootId="root" onClose={vi.fn()} />;
    const view = render(thread({ reactionRevision: 0, reactionRevisions: { root: 1 } }));
    const rerender = (revisions: Pick<BotGroupDetail, 'reactionRevision' | 'reactionRevisions'>) =>
      view.rerender(<Tooltip.Provider>{thread(revisions)}</Tooltip.Provider>);
    await screen.findByRole('button', { name: k('reactionCount') });
    await waitFor(() => expect(mocks.reactorsPage).toHaveBeenCalledTimes(1));
    rerender({ reactionRevision: 0, reactionRevisions: { root: 1, other: 1 } });
    await act(async () => {});
    expect(mocks.reactorsPage).toHaveBeenCalledTimes(1);
    rerender({ reactionRevision: 0, reactionRevisions: { root: 2, other: 1 } });
    await waitFor(() => expect(mocks.reactorsPage).toHaveBeenCalledTimes(2));
    rerender({ reactionRevision: 1, reactionRevisions: {} });
    await waitFor(() => expect(mocks.reactorsPage).toHaveBeenCalledTimes(3));
  });

  it('uses the refreshed Thread root reaction state while the main timeline remains stale', async () => {
    mocks.thread.mockResolvedValueOnce({ ok: true, root: message, replies: [], hasMore: false })
      .mockResolvedValue({ ok: true, root: { ...message, reactions: [{ emoji: '👍', count: 1, me: false }] }, replies: [], hasMore: false });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const reaction = await screen.findByRole('button', { name: k('reactionCount') });
    expect(reaction.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(reaction);
    await waitFor(() => expect(screen.getByRole('button', { name: k('reactionCount') }).getAttribute('aria-pressed')).toBe('false'));
    await waitFor(() => expect(screen.getByRole('button', { name: k('reactionCount') }).textContent).toContain('1'));
    expect(group.messages[0].reactions?.[0].me).toBe(true);
  });

  it('preserves an attachments push that arrives while the initial thread read is still in flight', async () => {
    let push: ((event: { groupId: string; change?: string; attachments?: unknown[] }, stamp?: unknown) => void) | undefined;
    (window.electronAPI.maker as unknown as { onBotGroupChanged: unknown }).onBotGroupChanged = (callback: typeof push) => {
      push = callback;
      return () => {};
    };
    let resolveThread!: (value: unknown) => void;
    mocks.thread.mockImplementationOnce(() => new Promise((resolve) => { resolveThread = resolve; }));

    const mediaId = '60000000-0000-4000-8000-000000000511';
    const loadingAttachment = { id: mediaId, name: 'diagram.png', category: 'file' as const, mimeType: '', size: 0, url: null, path: null, state: 'loading' as const };
    const settledAttachment = { id: mediaId, name: 'diagram.png', category: 'image' as const, mimeType: 'image/png', size: 1024, url: 'cindy-media://blobs/settled-thread.png', path: null };

    render(<ChatThreadPanel group={{ ...group, id: 'room-thread-race' }} rootId="root-race" onClose={vi.fn()} />);
    await waitFor(() => expect(mocks.thread).toHaveBeenCalledOnce());

    act(() => {
      push?.({ groupId: 'room-thread-race', change: 'attachments', attachments: [settledAttachment] }, undefined);
    });
    await act(async () => {
      resolveThread({
        ok: true,
        historyRevision: 'rev-thread-race',
        root: { ...message, id: 'root-race', attachments: [loadingAttachment] },
        replies: [{ ...message, id: 'reply-race', sequence: 2, content: 'reply with image', attachments: [loadingAttachment] }],
        hasMore: false,
      });
    });

    await waitFor(() => {
      const images = document.querySelectorAll('img[src="cindy-media://blobs/settled-thread.png"]');
      expect(images.length).toBeGreaterThanOrEqual(2);
    });
    expect(mocks.thread).toHaveBeenCalledOnce();
  });

  it('shows a pasted invitation preview first; only explicit acceptance joins', async () => {
    const joined = vi.fn();
    render(<StrictMode><ChatInviteDialog onClose={vi.fn()} onJoined={joined} /></StrictMode>);
    expect(mocks.previewInvite).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: k('inviteLink') }), { target: { value: `cindy://chat-invite/${'a'.repeat(43)}` } });
    fireEvent.click(screen.getByRole('button', { name: k('previewInvite') }));
    await screen.findByText('Invited group');
    expect(mocks.acceptInvite).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: k('accept') }));
    await waitFor(() => expect(joined).toHaveBeenCalledWith('room'));
  });

  it('creates and displays a copyable link in Strict Mode', async () => {
    render(<StrictMode><ChatInviteDialog groupId="room" onClose={vi.fn()} members={[
      { botId: 'self', name: 'Alex', avatar: '👤', avatarColor: 'graphite', status: 'active', isSelf: true },
      { botId: 'bot', name: 'Cindy', avatar: '🤖', avatarColor: 'violet', status: 'active' },
    ]} /></StrictMode>);
    expect((await screen.findByRole('textbox', { name: k('inviteLink') }) as HTMLInputElement).value).toBe('cindy://chat-invite/test');
    expect(mocks.createInvite).toHaveBeenCalledExactlyOnceWith({ groupId: 'room', clientId: expect.any(String) });
    expect(screen.queryByRole('button', { name: k('createLink') })).toBeNull();
    expect(screen.getByText('👤')).toBeTruthy();
    expect(screen.queryByText('🤖')).toBeNull();
  });

  it.each([{ members: [] }, { members: [{ botId: 'namesake', name: 'Ann', status: 'active' as const }] }])('keeps a refused directed thread reply after the roster changes to %j', async ({ members }) => {
    mocks.reply.mockResolvedValue({ ok: false, errorCode: 'MENTION_UNAVAILABLE' });
    const view = render(<ChatThreadPanel group={{ ...group, members: [{ botId: 'bot', name: 'Ann', status: 'active' }] } as BotGroupDetail} rootId="root" onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '@Ann hello' } });
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    expect((await screen.findByRole('alert')).textContent).toBe('bots.groupChat.errors.mentionUnavailable');
    expect(input.value).toBe('@Ann hello');
    expect(mocks.reply).toHaveBeenCalledWith(expect.objectContaining({ mentions: { all: false, botIds: ['bot'] } }));
    const original = mocks.reply.mock.calls[0]![0];
    view.rerender(<Tooltip.Provider><ChatThreadPanel group={{ ...group, members } as BotGroupDetail} rootId="root" onClose={vi.fn()} /></Tooltip.Provider>);
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(2));
    expect(mocks.reply.mock.calls[1]![0]).toEqual(original);
    expect(input.value).toBe('@Ann hello');
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.change(input, { target: { value: '@Ann hello' } });
    mocks.reply.mockResolvedValue({ ok: true, messageId: 'accepted' });
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(3));
    expect(mocks.reply.mock.calls[2]![0].mentions).toEqual({ all: false, botIds: members.map(member => member.botId) });
    expect(mocks.reply.mock.calls[2]![0].clientId).not.toBe(original.clientId);
  });

  it('retries a failed typed thread reply after another member takes the same name, and holds only a retyped one', async () => {
    mocks.reply.mockResolvedValue({ ok: false, errorCode: 'REQUEST_TIMEOUT' });
    const ann = { botId: 'bot', name: 'Ann', status: 'active' as const };
    const view = render(<ChatThreadPanel group={{ ...group, members: [ann] } as BotGroupDetail} rootId="root" onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '@Ann hello' } });
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    await screen.findByRole('alert');
    const original = mocks.reply.mock.calls[0]![0];
    view.rerender(<Tooltip.Provider><ChatThreadPanel group={{ ...group, members: [ann, { ...ann, botId: 'namesake' }] } as BotGroupDetail} rootId="root" onClose={vi.fn()} /></Tooltip.Provider>);
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(2));
    expect(mocks.reply.mock.calls[1]![0]).toEqual(original);
    await waitFor(() => expect(input.value).toBe('@Ann hello'));
    fireEvent.change(input, { target: { value: '@Ann hello again' } });
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('bots.groupChat.errors.mentionAmbiguous'));
    expect(mocks.reply).toHaveBeenCalledTimes(2);
  });

  it('sends an image-only thread draft, keeps it on failure and clears it after retry', async () => {
    const image = { id: 'thread-photo', name: 'photo.png', ext: '.png', category: 'image' as const,
      mimeType: 'image/png', size: 12, path: '', url: 'cindy-media://blobs/photo.png' };
    Object.assign(window.electronAPI, {
      getFilePath: () => '/fixture/photo.png',
      cacheImageFromPath: vi.fn(async () => ({ url: image.url })),
    });
    mocks.reply.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT' })
      .mockResolvedValueOnce({ ok: true, messageId: 'image-reply' });
    let finishShare!: (result: { ok: true; messageId: string }) => void;
    mocks.shareToMain.mockImplementationOnce(() => new Promise(resolve => { finishShare = resolve; }));
    const settleShare = vi.fn();
    const onPostPending = vi.fn(() => settleShare);
    const view = render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} onPostPending={onPostPending} />);
    fireEvent.click(screen.getByRole('checkbox', { name: k('thread.alsoSend') }));
    fireEvent.keyDown(screen.getByRole('button', { name: 'bots.groupChat.composer.more' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: 'extraDirs.addFiles' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /bots.groupChat.composer.division/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'extraDirs.addFiles' }));
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(['image-bytes'], image.name, { type: image.mimeType })] },
    });
    const send = screen.getByRole('button', { name: k('sendReply') });
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(send);
    expect((await screen.findByRole('alert')).textContent).toBe(k('requestFailed'));
    expect(mocks.reply).toHaveBeenCalledWith(expect.objectContaining({
      rootId: 'root', text: '', attachments: [expect.objectContaining({ name: image.name, url: image.url })],
    }));
    const original = mocks.reply.mock.calls[0]![0];
    fireEvent.click(send);
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(2));
    expect(mocks.reply.mock.calls[1]![0]).toEqual(original);
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(true));
    expect(onPostPending).toHaveBeenCalledWith(expect.objectContaining({
      id: 'image-reply', threadRootId: 'root', content: '',
      attachments: [expect.objectContaining({ name: image.name, url: image.url, category: 'image' })],
    }));
    expect(settleShare).not.toHaveBeenCalled();
    await act(async () => finishShare({ ok: true, messageId: 'main-share' }));
    expect(settleShare).toHaveBeenCalledWith('main-share');
  });

  it.each(['before', 'after'] as const)('keeps a pending image when the thread reopens %s cache completion', async reopen => {
    const scope = botGroupThreadDraftKey(group.id, 'root');
    const url = 'cindy-media://blobs/late-thread-photo.png';
    let finishCache!: (value: { url: string }) => void;
    const cached = new Promise<{ url: string }>(resolve => { finishCache = resolve; });
    const cacheImageFromPath = vi.fn(() => cached);
    Object.assign(window.electronAPI, { getFilePath: () => '/fixture/late.png', cacheImageFromPath });
    const open = () => render(<StrictMode><ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} /></StrictMode>);
    const first = open();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Original draft' } });
    fireEvent.change(first.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(['image-bytes'], 'late.png', { type: 'image/png' })] },
    });
    await waitFor(() => expect(cacheImageFromPath).toHaveBeenCalledTimes(1));
    first.unmount();
    const second = reopen === 'before' ? open() : null;
    if (second) fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Newer draft' } });
    await act(async () => {
      finishCache({ url });
      await cached;
    });
    expect(getDraft(scope)?.attachments).toEqual([expect.objectContaining({ name: 'late.png', url })]);
    const reopened = second ?? open();
    expect(screen.getByAltText('late.png').getAttribute('src')).toBe(url);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(second ? 'Newer draft' : 'Original draft');
    reopened.unmount();
    expect(getDraft(scope)?.attachments).toEqual([expect.objectContaining({ name: 'late.png', url })]);
  });

  it('preserves a newer attachment draft when an earlier thread upload settles after reopening', async () => {
    const scope = botGroupThreadDraftKey(group.id, 'root');
    const file = { id: 'thread-photo', name: 'photo.png', ext: '.png', category: 'image' as const,
      mimeType: 'image/png', size: 12, path: '', url: 'cindy-media://blobs/photo.png' };
    saveDraft(scope, { text: null, attachments: [file] });
    let finish!: (value: { ok: true; messageId: string }) => void;
    mocks.reply.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const send = screen.getByRole('button', { name: k('sendReply') });
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
    first.unmount();
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    await screen.findByRole('img', { name: file.name });
    const edited = { ...file, annotationStrokes: [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }] }] };
    act(() => saveDraft(scope, { ...getDraft(scope)!, attachments: [edited] }));
    await act(async () => finish({ ok: true, messageId: 'earlier-reply' }));
    expect(getDraft(scope)?.attachments).toEqual([edited]);
    expect(screen.getByRole('img', { name: file.name })).toBeTruthy();
    expect((screen.getByRole('button', { name: k('sendReply') }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('keeps an in-flight thread attempt and its prepared media across panel remounts', async () => {
    const scope = botGroupThreadDraftKey(group.id, 'root');
    const file: AttachedFile = { id: 'remount-photo', name: 'photo.png', ext: '.png', category: 'image',
      size: 12, mimeType: 'image/png', path: '', url: 'cindy-media://blobs/remount-original.png' };
    const prepared = { ...file, url: 'cindy-media://blobs/remount-burned.png', annotated: true };
    saveDraft(scope, { text: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'with image' }] }] }, attachments: [file] });
    let finishBurn!: (files: AttachedFile[]) => void;
    let finishReply!: (result: { ok: false; errorCode: 'REQUEST_TIMEOUT' }) => void;
    mocks.materialize.mockImplementationOnce(() => new Promise(resolve => { finishBurn = resolve; }));
    mocks.reply.mockImplementationOnce(() => new Promise(resolve => { finishReply = resolve; }))
      .mockResolvedValueOnce({ ok: true, messageId: 'remount-reply' });
    const panel = () => <ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />;
    const first = render(panel());
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    first.unmount();
    const second = render(panel());
    expect((screen.getByRole('button', { name: k('sendReply') }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finishBurn([prepared]));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
    expect(getAllDraftAttachmentUrls()).toContain(prepared.url);
    second.unmount();
    const third = render(panel());
    expect((screen.getByRole('button', { name: k('sendReply') }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finishReply({ ok: false, errorCode: 'REQUEST_TIMEOUT' }));
    expect((await screen.findByRole('alert')).textContent).toBe(k('requestFailed'));
    expect((screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement).value).toBe('with image');
    third.unmount();
    expect(getAllDraftAttachmentUrls()).toContain(prepared.url);
    render(panel());
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(2));
    expect(mocks.reply.mock.calls[1]![0]).toEqual(mocks.reply.mock.calls[0]![0]);
    expect(mocks.materialize).toHaveBeenCalledOnce();
    await waitFor(() => expect(getAllDraftAttachmentUrls()).not.toContain(prepared.url));
  });

  it.each(['edit', 'discard'] as const)('releases failed thread prepared media after %s', async boundary => {
    const scope = botGroupThreadDraftKey(group.id, 'root');
    const file: AttachedFile = { id: 'held-photo', name: 'photo.png', ext: '.png', category: 'image',
      size: 12, mimeType: 'image/png', path: '', url: 'cindy-media://blobs/held-original.png' };
    const prepared = { ...file, url: 'cindy-media://blobs/held-burned.png', annotated: true };
    saveDraft(scope, { text: null, attachments: [file] });
    mocks.materialize.mockResolvedValueOnce([prepared]);
    mocks.reply.mockResolvedValueOnce({ ok: false, errorCode: 'INVALID_ATTACHMENT' });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    await screen.findByRole('alert');
    expect(getAllDraftAttachmentUrls()).toContain(prepared.url);
    if (boundary === 'edit') fireEvent.change(screen.getByRole('textbox', { name: k('replyPlaceholder') }), { target: { value: 'changed' } });
    else act(() => discardDraft(scope));
    await waitFor(() => expect(getAllDraftAttachmentUrls()).not.toContain(prepared.url));
  });

  it('keeps a failed reply draft and reuses its operation id; IME confirmation does not send', async () => {
    mocks.reply.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT' }).mockResolvedValueOnce({ ok: true, messageId: 'reply' });
    render(<ChatThreadPanel group={group} rootId="root" onClose={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: k('replyPlaceholder') });
    fireEvent.change(input, { target: { value: 'A thread reply' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(mocks.reply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    await screen.findByRole('alert');
    expect((input as HTMLTextAreaElement).value).toBe('A thread reply');
    fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
    expect(mocks.reply.mock.calls[0][0].clientId).toBe(mocks.reply.mock.calls[1][0].clientId);
    expect(mocks.reply.mock.calls[0][0].rootId).toBe('root');
  });

  describe('thread @ picker', () => {
    const namesakes = [
      { botId: 'ann-chris', name: 'Ann', status: 'active' as const, avatar: '', avatarColor: '' },
      { botId: 'ann-dana', name: 'Ann', status: 'active' as const, avatar: '', avatarColor: '' },
      { botId: 'bo', name: 'Bo', status: 'active' as const, avatar: '', avatarColor: '' },
      { botId: 'gone', name: 'Annie', status: 'missing' as const, avatar: '', avatarColor: '' },
    ];
    const renderThread = () => {
      mocks.reply.mockResolvedValue({ ok: true, messageId: 'reply' });
      render(<ChatThreadPanel group={{ ...group, members: namesakes } as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} />);
      const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
      expect(document.activeElement).toBe(input);
      return input;
    };
    const type = (input: HTMLTextAreaElement, value: string, caret = value.length) =>
      fireEvent.change(input, { target: { value, selectionStart: caret, selectionEnd: caret } });
    const labels = () => screen.queryAllByRole('option').map(option => option.textContent);

    it('offers and sends the separate teammate broadcast only when enabled', async () => {
      mocks.reply.mockResolvedValue({ ok: true, messageId: 'reply' });
      const view = render(<ChatThreadPanel group={{ ...group, members: namesakes, supportsMentionAudiences: true, allowMentionAllBots: true }} rootId="root" onClose={vi.fn()} />);
      const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
      type(input, '@all');
      const everyone = 'bots.groupChat.mention.allbots.groupChat.mention.allHint';
      expect(labels()).toEqual(['bots.groupChat.mention.allBotsbots.groupChat.mention.allBotsHint', everyone]);
      const divider = () => screen.getByRole('listbox').querySelector('hr');
      expect(divider()?.nextElementSibling?.textContent).toBe(everyone);
      fireEvent.click(screen.getByRole('option', { name: /bots.groupChat.mention.allBots.*allBotsHint/ }));
      fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
      await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
      expect(mocks.reply.mock.calls[0]![0].mentions).toEqual({ all: false, allBots: true, botIds: [] });
      view.rerender(<Tooltip.Provider><ChatThreadPanel group={{ ...group, members: namesakes, supportsMentionAudiences: true, allowMentionAllBots: false }} rootId="root" onClose={vi.fn()} /></Tooltip.Provider>);
      act(() => input.focus());
      type(input, '@all');
      expect(labels()).toEqual([everyone]);
      expect(divider()).toBeNull();
    });

    it('hides @everyone from ordinary members when restricted to managers, while keeping it for owners and admins', () => {
      const restricted = (role: 'owner' | 'admin' | 'member') => ({
        ...group,
        serverBacked: true,
        supportsMemberMentionAll: true,
        allowMemberMentionAll: false,
        members: [
          { actorId: 'self', botId: 'self', actorKind: 'human' as const, isSelf: true, isOwned: true, role, name: 'Me', avatar: '', avatarColor: '', status: 'active' as const },
          ...namesakes,
        ],
      });
      const view = render(<ChatThreadPanel group={restricted('member')} rootId="root" onClose={vi.fn()} />);
      const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
      type(input, '@');
      expect(labels()).toEqual(['Ann', 'Ann', 'Bo', 'Me']);
      for (const role of ['admin', 'owner'] as const) {
        view.rerender(<Tooltip.Provider><ChatThreadPanel group={restricted(role)} rootId="root" onClose={vi.fn()} /></Tooltip.Provider>);
        expect(labels()[0]).toBe('bots.groupChat.mention.allbots.groupChat.mention.allHint');
      }
    });

    it('opens on @ with the main composer candidates, filters, and picks a namesake by keyboard', async () => {
      const input = renderThread();
      type(input, '@');
      const listbox = screen.getByRole('listbox', { name: 'bots.groupChat.mention.label' });
      expect(labels()).toEqual(['bots.groupChat.mention.allbots.groupChat.mention.allHint', 'Ann', 'Ann', 'Bo']);
      expect(input.getAttribute('aria-controls')).toBe(listbox.id);
      expect(input.getAttribute('aria-activedescendant')).toBe(screen.getAllByRole('option')[0]!.id);
      type(input, '@an');
      expect(labels()).toEqual(['Ann', 'Ann']);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(screen.getAllByRole('option')[1]!.getAttribute('aria-selected')).toBe('true');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(input.value).toBe('@Ann ');
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(mocks.reply).not.toHaveBeenCalled();
      type(input, '@Ann 看一下');
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
      expect(mocks.reply.mock.calls[0]![0]).toMatchObject({ groupId: 'room', rootId: 'root', text: '@Ann 看一下', mentions: { all: false, botIds: ['ann-dana'] } });
      await waitFor(() => expect(input.value).toBe(''));
    });

    it('picks by mouse in the middle of a draft, supports several @ and Everyone', async () => {
      const input = renderThread();
      type(input, '请  帮忙', 1);
      type(input, '请 @ 帮忙', 3);
      const bo = screen.getAllByRole('option')[3]!;
      expect(fireEvent.mouseDown(bo)).toBe(false);
      fireEvent.click(bo);
      expect(input.value).toBe('请 @Bo 帮忙');
      expect(input.selectionStart).toBe(6);
      type(input, '请 @Bo @ 帮忙', 7);
      fireEvent.click(screen.getAllByRole('option')[0]!);
      expect(input.value).toBe('请 @Bo @bots.groupChat.mention.all 帮忙');
      fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
      await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
      expect(mocks.reply.mock.calls[0]![0].mentions).toEqual({ all: true, botIds: ['bo'] });
    });

    it('Escape closes only the list for that @; IME keys neither pick nor send', () => {
      const input = renderThread();
      type(input, '@');
      const composing = createEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
      fireEvent(input, composing);
      expect(input.value).toBe('@');
      expect(screen.getByRole('listbox')).toBeTruthy();
      const escape = createEvent.keyDown(input, { key: 'Escape' });
      fireEvent(input, escape);
      expect(escape.defaultPrevented).toBe(true);
      expect(screen.queryByRole('listbox')).toBeNull();
      type(input, '@A');
      expect(screen.queryByRole('listbox')).toBeNull();
      type(input, '@A @');
      expect(labels()).toHaveLength(4);
      fireEvent.keyDown(input, { key: 'Escape' });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(mocks.reply).toHaveBeenCalledOnce();
    });

    it('closes the list once a reply is sent, so a late pick cannot rewrite what went out', async () => {
      const input = renderThread();
      let settle: (value: { ok: true; messageId: string }) => void = () => {};
      mocks.reply.mockReturnValue(new Promise(resolve => { settle = resolve; }));
      type(input, '@B');
      expect(labels()).toContain('Bo');
      fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
      await waitFor(() => expect(input.value).toBe(''));
      expect(screen.queryByRole('listbox')).toBeNull();
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.keyDown(input, { key: 'Tab' });
      expect(input.value).toBe('');
      settle({ ok: true, messageId: 'reply' });
      await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('treats an e-mail address as text and forgets a pick once its name is edited', async () => {
      const input = renderThread();
      type(input, 'mail a@');
      expect(screen.queryByRole('listbox')).toBeNull();
      type(input, '@');
      fireEvent.click(screen.getAllByRole('option')[1]!);
      expect(input.value).toBe('@Ann ');
      type(input, '@An ', 3);
      type(input, '@Ann ', 4);
      fireEvent.keyDown(input, { key: 'Escape' });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect((await screen.findByRole('alert')).textContent).toContain('bots.groupChat.errors.mentionAmbiguous');
      expect(mocks.reply).not.toHaveBeenCalled();
      expect(input.value).toBe('@Ann ');
    });

    it('moves the caret past the space when a re-pick leaves the text unchanged, and does not pull it back later', () => {
      const input = renderThread();
      type(input, '@');
      fireEvent.click(screen.getAllByRole('option')[1]!);
      expect(input.selectionStart).toBe(5);
      act(() => { input.blur(); input.setSelectionRange(4, 4); input.focus(); });
      fireEvent.click(screen.getAllByRole('option')[1]!);
      expect(input.value).toBe('@Ann ');
      expect(input.selectionStart).toBe(5);
      type(input, '@Ann ok', 7);
      expect(input.selectionStart).toBe(7);
    });

    it('does not let a pick push the reply past its 8000-character limit', () => {
      const input = renderThread();
      const near = `${'x'.repeat(7996)} @`;
      type(input, near);
      fireEvent.click(screen.getAllByRole('option')[3]!);
      expect(input.value).toBe(near);
      type(input, `${'x'.repeat(7995)} @`);
      fireEvent.click(screen.getAllByRole('option')[3]!);
      expect(input.value).toBe(`${'x'.repeat(7995)} @Bo `);
      expect(input.value).toHaveLength(8000);
    });

    it('names only the picked companion whose name is a Thread 「所有人」 alias', async () => {
      mocks.reply.mockResolvedValue({ ok: true, messageId: 'reply' });
      const members = [{ botId: 'all-bot', name: 'all', status: 'active' }, { botId: 'bo', name: 'Bo', status: 'active' as const, avatar: '', avatarColor: '' }];
      render(<ChatThreadPanel group={{ ...group, members } as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} />);
      const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
      type(input, '@al');
      fireEvent.click(screen.getAllByRole('option').find(option => option.textContent === 'all')!);
      expect(input.value).toBe('@all ');
      type(input, '@all 看下');
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
      expect(mocks.reply.mock.calls[0]![0].mentions).toEqual({ all: false, botIds: ['all-bot'] });
    });

    it('offers the current user and sends a typed self mention in a topic', async () => {
      mocks.reply.mockResolvedValue({ ok: true, messageId: 'reply' });
      const members = [{ botId: 'me', name: 'Dash', status: 'active', isSelf: true }, { botId: 'bo', name: 'Bo', status: 'active' as const, avatar: '', avatarColor: '' }];
      render(<ChatThreadPanel group={{ ...group, members } as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} />);
      const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
      type(input, '@');
      expect(labels()).toEqual(['bots.groupChat.mention.allbots.groupChat.mention.allHint', 'Bo', 'Dash']);
      type(input, '@Da');
      expect(labels()).toEqual(['Dash']);
      type(input, '@Dash @Bo 看下');
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
      expect(mocks.reply.mock.calls[0]![0].mentions).toEqual({ all: false, botIds: ['me', 'bo'] });
    });

    it('surfaces thread participants and labels own buddy while ranking exact matches first in search', async () => {
      mocks.reply.mockResolvedValue({ ok: true, messageId: 'reply' });
      const roster = [
        { botId: 'h-kate', actorId: 'h-kate', name: 'Kate', actorKind: 'human' as const, role: 'member' as const, status: 'active' as const, avatar: '', avatarColor: '' },
        { botId: 'self-me', actorId: 'self-me', name: 'Me', actorKind: 'human' as const, role: 'owner' as const, isSelf: true, status: 'active' as const, avatar: '', avatarColor: '' },
        { botId: 'bot-other', actorId: 'bot-other', name: 'ss5 (whoissp)', actorKind: 'bot' as const, isOwned: false, status: 'active' as const, avatar: '', avatarColor: '' },
        { botId: 'admin-timon', actorId: 'admin-timon', name: 'Timon', actorKind: 'human' as const, role: 'admin' as const, status: 'active' as const, avatar: '', avatarColor: '' },
        { botId: 'bot-mine', actorId: 'bot-mine', name: '小满', actorKind: 'bot' as const, isOwned: true, status: 'active' as const, avatar: '', avatarColor: '' },
        { botId: 'cindy', actorId: 'cindy', name: 'Kimi', actorKind: 'bot' as const, assistant: true, status: 'active' as const, avatar: '', avatarColor: '' },
        { botId: 'owner-kevin', actorId: 'owner-kevin', name: 'K', actorKind: 'human' as const, role: 'owner' as const, status: 'active' as const, avatar: '', avatarColor: '' },
      ];
      const panel = (assistantEnabled: boolean) => <ChatThreadPanel group={{ ...group, members: roster, assistantEnabled } as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} />;
      const { rerender } = render(panel(true));
      const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;
      type(input, '@');
      const expectedOrder = [
        'Kimibots.groupChat.mention.groupBuddyTag',
        '小满bots.groupChat.mention.myBuddyTag',
        'ss5 (whoissp)bots.groupChat.server.settings.teammateTag',
        'bots.groupChat.mention.allbots.groupChat.mention.allHint',
        'Kbots.groupChat.server.settings.owner',
        'Timonbots.groupChat.server.settings.admin',
        'Kate',
        'Mebots.groupChat.server.settings.owner',
      ];
      expect(labels()).toEqual(expectedOrder);
      type(input, '@k');
      expect(labels()).toEqual([
        'Kbots.groupChat.server.settings.owner',
        'Kimibots.groupChat.mention.groupBuddyTag',
        'Kate',
      ]);
      const divider = () => screen.getByRole('listbox').querySelector('hr');
      expect(divider()).toBeNull();
      expect(screen.getByRole('option', { selected: true }).textContent).toContain('Kbots.');
      fireEvent.keyDown(input, { key: 'Tab' });
      expect(input.value).toBe('@K ');
      type(input, '@Ｋ');
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(input.value).toBe('@Kimi ');
      type(input, '@小满');
      expect(divider()).toBeNull();
      type(input, '@k');
      rerender(<Tooltip.Provider>{panel(false)}</Tooltip.Provider>);
      expect(labels()).toEqual(['Kbots.groupChat.server.settings.owner', 'Kate']);
      expect(divider()).toBeNull();
      rerender(<Tooltip.Provider>{panel(true)}</Tooltip.Provider>);
      mocks.thread.mockResolvedValue({
        ok: true,
        root: message,
        replies: [{ ...message, id: 'reply', sequence: 2, isSelf: true, authorBotId: 'self-me', content: '@Kate 帮我看一下', mentions: { all: false, botIds: ['h-kate'] } }],
        hasMore: false,
      });
      type(input, '@Kate 帮我看一下');
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(mocks.reply).toHaveBeenCalledOnce());
      await waitFor(() => expect(input.value).toBe(''));
      await screen.findByText(/帮我看一下/);
      type(input, '@');
      expect(labels()[0]).toBe('Katebots.groupChat.mention.inThreadHint');
    });

    const pickAt = (input: HTMLTextAreaElement, caret: number, option: number) => {
      act(() => { input.blur(); input.setSelectionRange(caret, caret); input.focus(); });
      fireEvent.click(screen.getAllByRole('option')[option]!);
    };
    it.each([
      { row: 're-pick the other namesake', draft: (input: HTMLTextAreaElement) => { type(input, '@'); fireEvent.click(screen.getAllByRole('option')[1]!); },
        edit: (input: HTMLTextAreaElement) => pickAt(input, 4, 1), text: '@Ann ', first: ['ann-chris'], second: ['ann-dana'], reused: false },
      { row: 're-pick the same teammate for an earlier mention', draft: (input: HTMLTextAreaElement) => {
        type(input, '@'); fireEvent.click(screen.getAllByRole('option')[1]!); type(input, '@Ann @', 6); fireEvent.click(screen.getAllByRole('option')[3]!);
      }, edit: (input: HTMLTextAreaElement) => pickAt(input, 4, 0), text: '@Ann @Bo ', first: ['ann-chris', 'bo'], second: ['ann-chris', 'bo'], reused: true },
      { row: 'pick the same teammate for a typed mention', draft: (input: HTMLTextAreaElement) => type(input, '@Bo '),
        edit: (input: HTMLTextAreaElement) => pickAt(input, 3, 0), text: '@Bo ', first: ['bo'], second: ['bo'], reused: true },
    ])('retries a failed reply after "$row" with reused clientId = $reused', async ({ draft, edit, text, first, second, reused }) => {
      const input = renderThread();
      mocks.reply.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT' });
      draft(input);
      expect(input.value).toBe(text);
      fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
      await screen.findByRole('alert');
      edit(input);
      expect(input.value).toBe(text);
      fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
      await waitFor(() => expect(mocks.reply).toHaveBeenCalledTimes(2));
      const [one, two] = mocks.reply.mock.calls.map(call => call[0]);
      expect(one.mentions).toEqual({ all: false, botIds: first });
      expect(two.mentions).toEqual({ all: false, botIds: second });
      expect(two.clientId === one.clientId).toBe(reused);
    });

    it('mentions on avatar/name click and opens the member context menu on right-click in a topic', async () => {
      const roster = [
        { botId: 'me', actorId: 'me', name: 'Me', actorKind: 'human' as const, isSelf: true, status: 'active' as const, avatar: '', avatarColor: '' },
        { botId: 'peer-1', actorId: 'peer-1', name: 'Human', actorKind: 'human' as const, isSelf: false, role: 'admin' as const, department: 'Design', status: 'active' as const, avatar: '', avatarColor: '' },
        { botId: 'peer-2', name: 'Human', actorKind: 'human' as const, status: 'active' as const },
        { botId: 'bot-1', actorId: 'bot-1', name: 'Bo', actorKind: 'bot' as const, isOwned: true, status: 'active' as const, avatar: '', avatarColor: '' },
      ];
      const rootMsg = { ...message, authorBotId: 'peer-1', authorName: 'Human' };
      const replyMsg = { ...message, id: 'reply-bot', sequence: 2, authorKind: 'bot' as const, isSelf: false, authorBotId: 'bot-1', authorName: 'Bo', content: 'Checking now', reactions: [] };
      mocks.thread.mockResolvedValue({ ok: true, root: rootMsg, replies: [replyMsg], hasMore: false });
      const openBotChat = vi.fn();
      render(
        <ChatThreadPanel
          group={{ ...group, members: roster } as unknown as BotGroupDetail}
          rootId="root"
          onOpenBotChat={openBotChat}
          canOpenBotChat={member => member?.botId === 'bot-1'}
          onClose={vi.fn()}
        />,
      );
      await screen.findByText('Checking now');
      const input = screen.getByRole('textbox', { name: k('replyPlaceholder') }) as HTMLTextAreaElement;

      type(input, '@Human ');
      const avatars = screen.getAllByTestId('bot-group-author-avatar-mention');
      fireEvent.pointerMove(avatars[0]!);
      expect(document.querySelector('[data-bot-group-mention-card]')).toBeNull();
      fireEvent.click(avatars[0]!);
      expect(input.value).toBe('@Human ');

      const names = screen.getAllByTestId('bot-group-author-name-mention');
      fireEvent.click(names[0]!);
      expect(input.value).toBe('@Human ');

      fireEvent.click(names[1]!);
      expect(input.value).toBe('@Human @Bo ');

      fireEvent.contextMenu(names[1]!, { clientX: 120, clientY: 160 });
      const menu = await screen.findByTestId('bot-group-member-context-menu');
      expect(within(menu).getByRole('menuitem', { name: 'bots.groupChat.mention.memberAction' })).toBeTruthy();
      expect(within(menu).getByRole('menuitem', { name: 'bots.groupChat.mention.copyName' })).toBeTruthy();
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'bots.groupChat.mention.openDirectChat' }));
      expect(openBotChat).toHaveBeenCalledWith(expect.objectContaining({ botId: 'bot-1' }));
      fireEvent.click(screen.getByRole('button', { name: k('sendReply') }));
      await waitFor(() => expect(mocks.reply).toHaveBeenCalledWith(expect.objectContaining({
        mentions: { all: false, botIds: ['peer-1', 'bot-1'] },
      })));
    });

    it('inserts an avatar mention after the IME commits in the middle of a topic draft', async () => {
      mocks.thread.mockResolvedValue({ ok: true, root: { ...message, authorBotId: 'bo', authorName: 'Bo' }, replies: [], hasMore: false });
      const input = renderThread();
      const avatar = await screen.findByTestId('bot-group-author-avatar-mention');
      fireEvent.compositionStart(input);
      type(input, 'ci 完成', 2);
      fireEvent.click(avatar);
      fireEvent.compositionEnd(input, { data: '词' });
      type(input, '词 完成', 1);
      await waitFor(() => expect(input.value).toBe('词 @Bo 完成'));
      expect(document.activeElement).toBe(input);
    });

    it('disables left-click mention in an archived topic while keeping right-click copy name', async () => {
      const roster = [
        { botId: 'peer-1', actorId: 'peer-1', name: 'Human', actorKind: 'human' as const, isSelf: false, status: 'active' as const, avatar: '', avatarColor: '' },
      ];
      mocks.thread.mockResolvedValue({ ok: true, root: { ...message, authorBotId: 'peer-1', authorName: 'Human' }, replies: [], hasMore: false });
      render(<ChatThreadPanel group={{ ...group, archived: true, members: roster } as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} />);
      await screen.findByText('Root message');
      expect(screen.queryByTestId('bot-group-author-avatar-mention')).toBeNull();
      expect(screen.queryByTestId('bot-group-author-name-mention')).toBeNull();
      const triggers = screen.getAllByRole('button', { name: 'bots.list.moreActions' });
      expect(triggers).toHaveLength(2);
      act(() => triggers[1]!.focus());
      fireEvent.keyDown(triggers[1]!, { key: 'F10', shiftKey: true });
      const menu = await screen.findByTestId('bot-group-member-context-menu');
      expect(within(menu).queryByRole('menuitem', { name: 'bots.groupChat.mention.memberAction' })).toBeNull();
      expect(within(menu).getByRole('menuitem', { name: 'bots.groupChat.mention.copyName' })).toBeTruthy();
    });

    it('hides alsoSend and shareToMain in topic mode and renders a read-only banner when the topic root is deleted', async () => {
      const replyMsg: BotGroupMessageView = { ...message, id: 'reply-1', sequence: 2, threadRootId: 'root', content: 'Inside topic' };
      mocks.thread.mockResolvedValue({ ok: true, root: { ...message, title: 'Topic Title' }, replies: [replyMsg], hasMore: false });
      const topicGroup = { ...group, chatMode: 'topic' as const, supportsTopicMode: true };
      const { unmount } = render(<ChatThreadPanel group={topicGroup as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} />);
      await screen.findByText('Inside topic');
      expect(screen.queryByRole('checkbox', { name: k('alsoSend') })).toBeNull();
      expect(screen.queryByRole('button', { name: k('shareToGroup') })).toBeNull();
      unmount();

      mocks.thread.mockResolvedValue({ ok: true, root: { ...message, deleted: true }, replies: [replyMsg], hasMore: false });
      render(<ChatThreadPanel group={topicGroup as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} />);
      await screen.findByText('Inside topic');
      expect(screen.queryByRole('textbox', { name: k('replyPlaceholder') })).toBeNull();
      expect(screen.getByText('bots.groupChat.errors.topicRootDeleted')).toBeTruthy();
    });
    it('renders locked topic read-only banner with one-click admin unlock in ChatThreadPanel', async () => {
      const replyMsg: BotGroupMessageView = { ...message, id: 'reply-1', sequence: 2, threadRootId: 'root', content: 'Locked thread reply' };
      mocks.thread.mockResolvedValue({ ok: true, root: { ...message, locked: true, canLock: true }, replies: [replyMsg], hasMore: false });
      const onToggleLockTopic = vi.fn(async () => undefined);
      const topicGroup = { ...group, chatMode: 'topic' as const, supportsTopicMode: true, supportsTopicLock: true };
      render(<ChatThreadPanel group={topicGroup as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} onToggleLockTopic={onToggleLockTopic} />);
      await screen.findByText('Locked thread reply');
      expect(screen.queryByRole('textbox', { name: k('replyPlaceholder') })).toBeNull();
      expect(screen.getByText('bots.groupChat.errors.topicLocked')).toBeTruthy();
      const unlockButtons = screen.getAllByRole('button', { name: 'bots.groupChat.timeline.unlockTopic' });
      fireEvent.click(unlockButtons[unlockButtons.length - 1]!);
      await waitFor(() => expect(onToggleLockTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'root', locked: true })));
    });

    it('hides quote reply actions when a topic is locked so no stale quote draft is written', async () => {
      const draftKey = botGroupThreadDraftKey(group.id, 'root');
      onTestFinished(() => discardDraft(draftKey));
      const replyMsg: BotGroupMessageView = { ...message, id: 'reply-1', sequence: 2, threadRootId: 'root', content: 'Locked reply text' };
      const topicGroup = { ...group, chatMode: 'topic' as const, supportsTopicMode: true, supportsTopicLock: true };
      mocks.thread.mockResolvedValue({ ok: true, root: { ...message, locked: true, canLock: true }, replies: [replyMsg], hasMore: false });
      const lockedView = render(<ChatThreadPanel group={topicGroup as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} />);
      await screen.findByText('Locked reply text');
      expect(screen.queryByRole('textbox', { name: k('replyPlaceholder') })).toBeNull();
      expect(screen.queryAllByRole('button', { name: k('quoteReply') })).toHaveLength(0);
      expect(getDraft(draftKey)?.botGroupQuote).toBeUndefined();
      lockedView.unmount();

      mocks.thread.mockResolvedValue({ ok: true, root: { ...message, locked: false, canLock: true }, replies: [replyMsg], hasMore: false });
      render(<ChatThreadPanel group={topicGroup as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} />);
      await screen.findByText('Locked reply text');
      expect(screen.getAllByRole('button', { name: k('quoteReply') })).toHaveLength(2);
    });

    it('renames a topic from the ChatThreadPanel more menu, blocks empty values, handles untitled legacy topics, and hides entry without permission', async () => {
      const replyMsg: BotGroupMessageView = { ...message, id: 'reply-1', sequence: 2, threadRootId: 'root', content: 'Contract note' };
      mocks.thread.mockResolvedValue({ ok: true, root: { ...message, title: '合同草稿', canRenameTopic: true }, replies: [replyMsg], hasMore: false });
      const onRenameTopic = vi.fn(async () => true);
      const topicGroup = { ...group, chatMode: 'topic' as const, supportsTopicMode: true, supportsTopicRename: true };
      const { unmount } = render(<ChatThreadPanel group={topicGroup as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} onRenameTopic={onRenameTopic} />);
      await screen.findByText('Contract note');
      expect(screen.getByRole('heading', { name: '合同草稿' })).toBeTruthy();

      const moreBtn = screen.getByTestId('bot-group-thread-more-menu');
      fireEvent.pointerDown(moreBtn);
      fireEvent.click(moreBtn);
      const renameItem = await screen.findByTestId('bot-group-thread-rename-item');
      fireEvent.click(renameItem);

      const input = await screen.findByTestId('bot-group-rename-topic-input') as HTMLInputElement;
      expect(input.value).toBe('合同草稿');
      expect(input.hasAttribute('maxlength')).toBe(false);
      const title = '🚀'.repeat(80);
      fireEvent.change(input, { target: { value: title + 'x' } });
      expect(input.value).toBe(title);
      expect(screen.getByText('80/80')).toBeTruthy();
      fireEvent.change(input, { target: { value: '合同草稿' } });
      const saveBtn = screen.getByTestId('bot-group-rename-topic-save') as HTMLButtonElement;
      expect(saveBtn.disabled).toBe(true);

      fireEvent.change(input, { target: { value: '   ' } });
      expect(saveBtn.disabled).toBe(true);
      expect(screen.getByRole('alert').textContent).toBe('bots.groupChat.timeline.renameTopicEmpty');

      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: 'zhong' } });
      expect(input.value).toBe('zhong');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(input.hasAttribute('aria-invalid')).toBe(false);
      expect(screen.getByText('5/80')).toBeTruthy();
      expect(saveBtn.disabled).toBe(true);
      fireEvent.compositionEnd(input, { target: { value: '中' } });
      expect(input.value).toBe('中');
      expect(screen.getByText('1/80')).toBeTruthy();
      expect(saveBtn.disabled).toBe(false);

      fireEvent.change(input, { target: { value: '  2026-正式采购合同  ' } });
      expect(saveBtn.disabled).toBe(false);
      fireEvent.click(saveBtn);
      await waitFor(() => expect(onRenameTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'root' }), '2026-正式采购合同'));
      await waitFor(() => expect(screen.getByRole('heading', { name: '2026-正式采购合同' })).toBeTruthy());
      unmount();

      mocks.thread.mockResolvedValue({ ok: true, root: { ...message, title: null, canRenameTopic: false }, replies: [replyMsg], hasMore: false });
      render(<ChatThreadPanel group={topicGroup as unknown as BotGroupDetail} rootId="root" onClose={vi.fn()} onRenameTopic={onRenameTopic} />);
      await screen.findByText('Contract note');
      expect(screen.getByRole('heading', { name: 'bots.groupChat.server.topic' })).toBeTruthy();
      expect(screen.queryByTestId('bot-group-thread-more-menu')).toBeNull();
    });

    it('renders the root message immediately from loaded group messages while replies are still loading', async () => {
      let resolveThread!: (value: unknown) => void;
      mocks.thread.mockReturnValue(new Promise(resolve => { resolveThread = resolve; }));
      const rootMessage: BotGroupMessageView = { ...message, id: 'cold-root', content: 'Visible root immediately', replyCount: 1 };
      const replyMessage: BotGroupMessageView = { ...message, id: 'cold-reply', sequence: 2, threadRootId: 'cold-root', content: 'Arrived reply' };
      render(<ChatThreadPanel group={{ ...group, messages: [rootMessage] }} rootId="cold-root" onClose={vi.fn()} />);
      expect(screen.getByText('Visible root immediately')).toBeTruthy();
      expect(screen.getByTestId('bot-group-thread-replies').textContent).toContain('bots.groupChat.server.replyCount');
      await act(async () => {
        resolveThread({ ok: true, root: rootMessage, replies: [replyMessage], hasMore: false });
      });
      await screen.findByText('Arrived reply');
    });

    it('hydrates cached thread replies immediately via cachedThread while the authoritative read is still pending', async () => {
      let resolveAuthoritative!: (value: unknown) => void;
      const rootMessage: BotGroupMessageView = { ...message, id: 'cache-root', content: 'Cached root', replyCount: 1 };
      const cachedReply: BotGroupMessageView = { ...message, id: 'cache-reply-1', sequence: 2, threadRootId: 'cache-root', content: 'Cached reply instant' };
      const freshReply: BotGroupMessageView = { ...message, id: 'cache-reply-2', sequence: 3, threadRootId: 'cache-root', content: 'Fresh reply arrived' };
      const cachedThread = vi.fn().mockResolvedValue({ ok: true, historyRevision: 'rev-cache-only', root: rootMessage, replies: [cachedReply], hasMore: false });
      window.electronAPI.maker.chatServer.cachedThread = cachedThread;
      onTestFinished(() => { delete window.electronAPI.maker.chatServer.cachedThread; });
      mocks.thread.mockImplementation(() => new Promise(resolve => { resolveAuthoritative = resolve; }));
      render(<ChatThreadPanel group={{ ...group, id: 'room-cache-only', historyRevision: 'rev-cache-only', messages: [rootMessage] }} rootId="cache-root" onClose={vi.fn()} />);
      await screen.findByText('Cached reply instant');
      expect(cachedThread).toHaveBeenCalledOnce();
      expect(mocks.thread).toHaveBeenCalledOnce();
      expect(screen.queryByTestId('bot-group-thread-skeleton')).toBeNull();
      await act(async () => {
        resolveAuthoritative({ ok: true, historyRevision: 'rev-cache-only', root: rootMessage, replies: [cachedReply, freshReply], hasMore: false });
      });
      await screen.findByText('Fresh reply arrived');
    });

    it('delays thread reply skeletons by 150ms, skips them for zero-reply roots, and removes them once replies arrive', async () => {
      vi.useFakeTimers();
      try {
        let resolveThread!: (value: unknown) => void;
        mocks.thread.mockImplementation(() => new Promise(resolve => { resolveThread = resolve; }));
        const emptyRoot: BotGroupMessageView = { ...message, id: 'zero-root', content: 'No replies root', replyCount: 0 };
        const first = render(<ChatThreadPanel group={{ ...group, id: 'room-skel-zero', messages: [emptyRoot] }} rootId="zero-root" onClose={vi.fn()} />);
        await act(async () => { vi.advanceTimersByTime(300); });
        expect(screen.queryByTestId('bot-group-thread-skeleton')).toBeNull();
        first.unmount();

        const slowRoot: BotGroupMessageView = { ...message, id: 'slow-root', content: 'Slow root', replyCount: 2 };
        const slowReply: BotGroupMessageView = { ...message, id: 'slow-reply', sequence: 2, threadRootId: 'slow-root', content: 'Loaded after skeleton' };
        render(<ChatThreadPanel group={{ ...group, id: 'room-skel-slow', messages: [slowRoot] }} rootId="slow-root" onClose={vi.fn()} />);
        await act(async () => { vi.advanceTimersByTime(100); });
        expect(screen.queryByTestId('bot-group-thread-skeleton')).toBeNull();
        await act(async () => { vi.advanceTimersByTime(60); });
        expect(screen.getByTestId('bot-group-thread-skeleton')).toBeTruthy();
        await act(async () => {
          resolveThread({ ok: true, root: slowRoot, replies: [slowReply], hasMore: false });
          await Promise.resolve();
        });
        expect(screen.queryByTestId('bot-group-thread-skeleton')).toBeNull();
        expect(screen.getByText('Loaded after skeleton')).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });

    it('places the follow action on the replies divider in embedded tabs and floats a compact pill once scrolled past it', async () => {
      mocks.thread.mockResolvedValue({ ok: true, root: message, replies: [], hasMore: false, following: false });
      render(<ChatThreadPanel embedded group={group} rootId="root" onClose={vi.fn()} />);
      const divider = await screen.findByTestId('bot-group-thread-replies');
      await waitFor(() => expect(within(divider).getByRole('button', { name: k('thread.follow') })).toBeTruthy());
      const panel = divider.closest('[data-thread-panel-embedded]') as HTMLElement;
      const viewport = panel.querySelector('[data-group-mention-viewport]') as HTMLElement;
      expect(panel.querySelector('header')).toBeNull();
      expect(panel.firstElementChild?.contains(viewport)).toBe(true);
      expect(panel.querySelector('[data-thread-follow-floating]')).toBeNull();

      vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 500, left: 0, right: 400, width: 400, height: 500, x: 0, y: 0, toJSON: () => ({}) });
      const dividerRect = vi.spyOn(divider, 'getBoundingClientRect').mockReturnValue({ top: -40, bottom: -16, left: 0, right: 400, width: 400, height: 24, x: 0, y: -40, toJSON: () => ({}) });
      Object.defineProperty(viewport, 'scrollTop', { configurable: true, writable: true, value: 240 });
      fireEvent.scroll(viewport);
      expect(panel.querySelector('[data-thread-follow-floating]')).toBeTruthy();

      dividerRect.mockReturnValue({ top: 120, bottom: 144, left: 0, right: 400, width: 400, height: 24, x: 0, y: 120, toJSON: () => ({}) });
      viewport.scrollTop = 0;
      fireEvent.scroll(viewport);
      expect(panel.querySelector('[data-thread-follow-floating]')).toBeNull();
    });
  });
});
