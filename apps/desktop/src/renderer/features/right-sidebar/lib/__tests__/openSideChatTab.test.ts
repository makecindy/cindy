// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskGuestPeer } from '@cindy/device-link';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { __resetTabGroupsForTest, getGroupActiveTabId, setGroupActiveTabId, setTabGroup } from '../../tabGroups';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  getActiveGlobalTabId,
  setActiveGlobalTabId,
  setActiveSidebarSessionId,
  subscribeRevealSessionTab,
} from '../../globalTabs';

const mocks = vi.hoisted(() => ({
  create: vi.fn(), createRemote: vi.fn(), list: vi.fn(), pin: vi.fn(), merge: vi.fn(), add: vi.fn(), patchTab: vi.fn(), getWindow: vi.fn(),
  status: vi.fn(), save: vi.fn(), quote: vi.fn(), discard: vi.fn(), reveal: vi.fn(),
  close: vi.fn(), activate: vi.fn(), cache: vi.fn(), clear: vi.fn(), patch: vi.fn(), info: vi.fn(), error: vi.fn(),
  readBatch: vi.fn(), getDraft: vi.fn(), flushDraft: vi.fn(), draftHasContent: vi.fn(),
  findSession: vi.fn((_id: string) => null as Session | null),
  botProfiles: [] as Array<{ id: string; status: string; hiddenAt?: number | null }>,
  device: null as string | null, tabs: [] as Array<{ id: string; kind: string; state: unknown }>,
  created: new Set<(payload: any, stamp?: any) => void>(),
  patched: new Set<(payload: any, stamp?: any) => void>(),
  remote: new Set<(push: any, stamp?: any) => void>(),
  bucketListeners: new Set<(sessionId: string) => void>(),
  activeTabId: null as string | null,
  hydrated: true,
  untrackedCreate: null as ((parentId: string) => Promise<unknown>) | null,
}));
vi.mock('@/lib/makerTransport', () => ({
  makerApiForSticky: () => ({ createSideChat: mocks.untrackedCreate ?? mocks.create, listSideChats: mocks.list }),
  makerApiForDevice: () => ({ createSideChat: mocks.createRemote, listSideChats: mocks.list }),
}));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({ getStickySessionDeviceId: () => mocks.device ?? undefined }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ remoteProjectsStore: { pinSessionOrigin: mocks.pin, mergeDeviceSessions: mocks.cache, applyPatch: mocks.patch, getDeviceName: () => 'Host' } }));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { findById: (id: string) => mocks.findSession(id) } }));
vi.mock('@/features/bots/botStore', () => ({ getBotProfiles: () => mocks.botProfiles }));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: mocks.save,
  appendQuoteToDraft: mocks.quote,
  discardDraft: mocks.discard,
  clearDraft: mocks.clear,
  getDraft: mocks.getDraft,
  flushDraft: mocks.flushDraft,
  draftHasContent: mocks.draftHasContent,
}));
vi.mock('@/components/chat/useForkAtMessage', () => ({ textToTiptapDoc: (text: string) => ({ type: 'doc', text }) }));
vi.mock('@/lib/sessionService', () => ({ setStatus: mocks.status }));
vi.mock('@/lib/sessionBatchRead', () => ({ readSessionBatch: mocks.readBatch }));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.error, info: mocks.info } }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('../../store', () => ({
  addTab: mocks.add, closeTab: mocks.close, setActiveTab: mocks.activate, patchTabState: mocks.patchTab,
  ensureHydrated: vi.fn(), getBucket: () => ({ tabs: mocks.tabs, activeTabId: mocks.activeTabId, hydrated: mocks.hydrated }),
  subscribe: (listener: (sessionId: string) => void) => {
    mocks.bucketListeners.add(listener); return () => mocks.bucketListeners.delete(listener);
  },
}));
vi.mock('../mergeSidebarWindowBack', () => ({ mergeSidebarWindowBack: mocks.merge }));
vi.mock('../sidebarCommands', () => ({ requestRightSidebarVisibility: mocks.reveal }));

import type { Session } from '@/lib/ccAgent.types';
import {
  __resetPendingSideChatsForTest,
  attachSideChatTabBody,
  cancelPendingSideChat,
  getPendingSideChat,
  setPendingSideChatQueuedSend,
} from '../../plugins/side-chat/pendingSideChat';
import {
  openSideChatTab,
  reopenLinkedSideChat,
  restoreSideChatTabs,
  retryPendingSideChatCreation,
  sideChatUnavailableKey,
  watchSideChatTabs,
} from '../openSideChatTab';

describe('side chat task entry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetTabGroupsForTest();
    __resetGlobalTabsForTest();
    __resetPendingSideChatsForTest();
    window.localStorage.clear();
    setDataOwnerGeneration('owner', 1);
    mocks.created.clear(); mocks.patched.clear(); mocks.remote.clear();
    mocks.bucketListeners.clear(); mocks.hydrated = true; mocks.untrackedCreate = null;
    mocks.device = null;
    mocks.activeTabId = null;
    mocks.tabs = [];
    mocks.create.mockResolvedValue({ id: 'child' });
    mocks.createRemote.mockResolvedValue({ id: 'child' });
    mocks.list.mockResolvedValue([{ id: 'child' }]);
    mocks.readBatch.mockImplementation(async (ids: string[]) => ids.map(sessionId => ({ sessionId, errorCode: 'NOT_FOUND' })));
    mocks.getWindow.mockResolvedValue({ detached: false });
    mocks.merge.mockResolvedValue(undefined);
    mocks.getDraft.mockReturnValue(undefined);
    mocks.draftHasContent.mockReturnValue(false);
    mocks.findSession.mockReturnValue(null);
    mocks.botProfiles = [];
    const subscribe = (listeners: Set<any>) => (listener: any) => {
      listeners.add(listener); return () => listeners.delete(listener);
    };
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      rightSidebarWindow: { getState: mocks.getWindow },
      maker: { createSideChat: (...args: [string]) => (mocks.untrackedCreate ?? mocks.create)(...args) },
      localDb: { sessionsPush: { onCreated: subscribe(mocks.created), onPatched: subscribe(mocks.patched) } },
      deviceLink: { onRemotePush: subscribe(mocks.remote) },
    } });
    mocks.add.mockImplementation(async (_parent, kind, state, opts?: { onOptimisticAdd?: (tabId: string) => void }) => {
      const tab = { id: `tab-${mocks.tabs.length}`, kind, state };
      mocks.tabs = [...mocks.tabs, tab];
      opts?.onOptimisticAdd?.(tab.id);
      return tab;
    });
    mocks.patchTab.mockImplementation(async (_parent, tabId, updater: (current: unknown) => unknown) => {
      mocks.tabs = mocks.tabs.map(tab => tab.id === tabId ? { ...tab, state: updater(tab.state) } : tab);
    });
    mocks.close.mockImplementation(async (_parent, id) => { mocks.tabs = mocks.tabs.filter(tab => tab.id !== id); });
    mocks.status.mockResolvedValue(undefined);
  });

  it('opens the parent sidebar immediately while forking in the background and binds the child', async () => {
    let finishFork!: (child: { id: string }) => void;
    mocks.create.mockReturnValueOnce(new Promise(resolve => { finishFork = resolve; }));
    expect(await openSideChatTab('parent', { prompt: 'follow-up' })).toBe(true);
    expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.add.mock.invocationCallOrder[0]);
    expect(mocks.reveal).toHaveBeenCalledExactlyOnceWith('open', { sessionId: 'parent', userInitiated: true });
    expect(mocks.tabs).toEqual([expect.objectContaining({ id: 'tab-0', state: { sessionId: null, deviceId: null } })]);
    expect(getPendingSideChat('tab-0')).toMatchObject({ status: 'creating', parentSessionId: 'parent' });
    expect(mocks.save).toHaveBeenCalledWith(getPendingSideChat('tab-0')!.draftKey, {
      text: { type: 'doc', text: 'follow-up' },
      attachments: [],
    });
    const submit = getPendingSideChat('tab-0')!.initialSubmit!;
    expect(submit.text).toBe('follow-up');
    expect(submit.take()).toBe(false);
    finishFork({ id: 'child' });
    await vi.waitFor(() => expect(mocks.tabs).toContainEqual(
      expect.objectContaining({ id: 'tab-0', state: { sessionId: 'child', deviceId: null } }),
    ));
    expect(getPendingSideChat('tab-0')).toMatchObject({ status: 'ready', childSession: { id: 'child' } });
    expect(submit.take()).toBe(true);
    expect(submit.take()).toBe(false);
  });

  it.each([{}, { prompt: '  ' }, { quote: 'selection' }])('opens without sending for %j', async options => {
    expect(await openSideChatTab('parent', options)).toBe(true);
    await vi.waitFor(() => expect(getPendingSideChat('tab-0')?.status).toBe('ready'));
    expect(getPendingSideChat('tab-0')!.initialSubmit).toBeUndefined();
  });

  it('does not send again after the user submits during creation', async () => {
    let finish!: (child: { id: string }) => void;
    mocks.create.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    expect(await openSideChatTab('parent', { prompt: 'first question' })).toBe(true);
    const submit = getPendingSideChat('tab-0')!.initialSubmit!;
    expect(setPendingSideChatQueuedSend('tab-0', true)).toBe(true);
    finish({ id: 'child' });
    await vi.waitFor(() => expect(getPendingSideChat('tab-0')?.status).toBe('ready'));
    expect(submit.take()).toBe(false);
    expect(getPendingSideChat('tab-0')!.initialSubmit).toBeUndefined();
  });

  it('cancels automatic submission when switching tasks before creation resolves', async () => {
    setActiveSidebarSessionId('parent');
    let finish!: (child: { id: string }) => void;
    mocks.create.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    expect(await openSideChatTab('parent', { prompt: 'follow-up' })).toBe(true);
    const submit = getPendingSideChat('tab-0')!.initialSubmit!;
    setActiveSidebarSessionId('other-task');
    expect(getPendingSideChat('tab-0')!.initialSubmit).toBeUndefined();
    finish({ id: 'child' });
    await vi.waitFor(() => expect(getPendingSideChat('tab-0')?.status).toBe('ready'));
    setActiveSidebarSessionId('parent');
    expect(submit.take()).toBe(false);
    expect(getPendingSideChat('tab-0')!.initialSubmit).toBeUndefined();
  });

  it('cancels automatic submission when the side chat body unmounts while surviving StrictMode replay', async () => {
    setActiveSidebarSessionId('parent');
    let finish!: (child: { id: string }) => void;
    mocks.create.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    expect(await openSideChatTab('parent', { prompt: 'follow-up' })).toBe(true);
    const submit = getPendingSideChat('tab-0')!.initialSubmit!;
    const firstDetach = attachSideChatTabBody('tab-0');
    firstDetach();
    const secondDetach = attachSideChatTabBody('tab-0');
    await Promise.resolve();
    expect(getPendingSideChat('tab-0')!.initialSubmit).toBe(submit);
    secondDetach();
    await Promise.resolve();
    expect(getPendingSideChat('tab-0')!.initialSubmit).toBeUndefined();
    finish({ id: 'child' });
    await vi.waitFor(() => expect(getPendingSideChat('tab-0')?.status).toBe('ready'));
    expect(submit.take()).toBe(false);
  });

  it('cancels automatic submission when another sidebar tab activates before mount', async () => {
    setActiveSidebarSessionId('parent');
    let finish!: (child: { id: string }) => void;
    mocks.create.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    expect(await openSideChatTab('parent', { prompt: 'follow-up' })).toBe(true);
    setGroupActiveTabId('right', 'parent', 'other-tab');
    finish({ id: 'child' });
    await vi.waitFor(() => expect(getPendingSideChat('tab-0')?.status).toBe('ready'));
    expect(getPendingSideChat('tab-0')!.initialSubmit).toBeUndefined();
  });

  it('reveals a side chat over a global plugin tab when switching to its parent task', async () => {
    const globalTab = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setGroupActiveTabId('right', 'parent', globalTab.id);
    setActiveGlobalTabId(globalTab.id);
    setActiveSidebarSessionId('other-task');

    expect(await openSideChatTab('parent', { activateTargetSession: true })).toBe(true);

    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', 'parent')).toBe('tab-0');
    expect(mocks.reveal).toHaveBeenCalledWith('open', { sessionId: 'parent', userInitiated: true });
  });

  it.each(['active local parent', 'existing local sidebar bucket'])('rejects an ambiguous remote parent with an %s before pinning or creating', async state => {
    if (state === 'active local parent') {
      setActiveSidebarSessionId('parent');
    } else {
      mocks.tabs = [{ id: 'local-tab', kind: 'chat', state: { sessionId: 'parent' } }];
    }

    expect(await openSideChatTab('parent', {
      deviceId: 'execution-host',
      parentSession: { id: 'parent', deviceLinkDeviceId: 'execution-host' } as Session,
    })).toBe(false);

    expect(mocks.pin).not.toHaveBeenCalled();
    expect(mocks.createRemote).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.tabs).toEqual(state === 'existing local sidebar bucket'
      ? [{ id: 'local-tab', kind: 'chat', state: { sessionId: 'parent' } }]
      : []);
    expect(mocks.info).toHaveBeenCalledWith('chat.sideChat.failed');
  });

  it('pins and caches the remote child before binding its tab while keeping the quote draft', async () => {
    mocks.device = 'execution-host';
    const child = { id: 'child', source: 'side-chat', model: 'test-model', workingDir: '/work' };
    mocks.createRemote.mockResolvedValue(child);
    expect(await openSideChatTab('parent', { quote: 'selected answer' })).toBe(true);
    expect(mocks.createRemote).toHaveBeenCalledWith('parent');
    const draftKey = getPendingSideChat('tab-0')!.draftKey;
    expect(mocks.quote).toHaveBeenCalledWith(draftKey, { text: 'selected answer' });
    await vi.waitFor(() => expect(mocks.tabs).toContainEqual(
      expect.objectContaining({ id: 'tab-0', state: { sessionId: 'child', deviceId: 'execution-host' } }),
    ));
    expect(mocks.pin).toHaveBeenCalledWith('execution-host', 'child');
    expect(mocks.cache).toHaveBeenCalledWith('execution-host', 'Host', [child]);
    expect(mocks.pin.mock.invocationCallOrder[0]).toBeLessThan(mocks.patchTab.mock.invocationCallOrder[0]);
    expect(mocks.cache.mock.invocationCallOrder[0]).toBeLessThan(mocks.patchTab.mock.invocationCallOrder[0]);
  });

  it('transfers attachments and preserves them without consuming original files on failure', async () => {
    const attachments = [{ id: 'img', path: '/staged/image.png', category: 'image', annotated: true }] as any;
    expect(await openSideChatTab('parent', { prompt: 'question', attachments })).toBe(true);
    const firstDraftKey = getPendingSideChat('tab-0')!.draftKey;
    expect(getPendingSideChat('tab-0')!.initialSubmit).toMatchObject({
      storageKey: firstDraftKey, text: 'question', attachmentIds: ['img'],
    });
    expect(mocks.save).toHaveBeenCalledWith(firstDraftKey, { text: { type: 'doc', text: 'question' }, attachments });
    await vi.waitFor(() => expect(mocks.tabs).toContainEqual(
      expect.objectContaining({ id: 'tab-0', state: { sessionId: 'child', deviceId: null } }),
    ));

    mocks.tabs = [];
    mocks.add.mockRejectedValueOnce(new Error('disk full'));
    expect(await openSideChatTab('parent', { prompt: 'question', attachments })).toBe(false);
    expect(mocks.clear).toHaveBeenCalled();
    expect(mocks.discard).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mocks.status).toHaveBeenCalledWith('child', 'deleted', { kind: 'local' }, undefined, 'side-chat'));
  });

  it('deletes the orphan remote branch when initial tab creation fails', async () => {
    mocks.device = 'execution-host';
    mocks.add.mockRejectedValueOnce(new Error('disk full'));
    expect(await openSideChatTab('parent', { prompt: 'question' })).toBe(false);
    await vi.waitFor(() => {
      expect(mocks.status).toHaveBeenCalledExactlyOnceWith(
        'child', 'deleted', { kind: 'device-link', deviceId: 'execution-host' }, undefined, 'side-chat',
      );
      expect(mocks.patch).toHaveBeenCalledWith('execution-host', 'child', { status: 'deleted' });
    });
    expect(mocks.clear).toHaveBeenCalled();
    expect(mocks.reveal).not.toHaveBeenCalled();
  });

  it('keeps the preview pending until binding saves and retries the same fork on failure', async () => {
    let failBinding!: (error: Error) => void;
    mocks.patchTab.mockReturnValueOnce(new Promise((_, reject) => { failBinding = reject; }));
    expect(await openSideChatTab('parent', { prompt: 'keep this' })).toBe(true);
    const draftKey = getPendingSideChat('tab-0')!.draftKey;
    await vi.waitFor(() => expect(mocks.patchTab).toHaveBeenCalledOnce());
    expect(getPendingSideChat('tab-0')).toMatchObject({ status: 'creating', childSession: null });
    const submit = getPendingSideChat('tab-0')!.initialSubmit!;
    failBinding(new Error('tab write rejected'));
    await vi.waitFor(() => expect(getPendingSideChat('tab-0'))
      .toMatchObject({ status: 'failed', childSession: { id: 'child' }, draftKey }));
    expect(mocks.clear).not.toHaveBeenCalled();
    expect(mocks.status).not.toHaveBeenCalled();
    expect(retryPendingSideChatCreation('parent', 'tab-0')).toBe(true);
    await vi.waitFor(() => expect(getPendingSideChat('tab-0'))
      .toMatchObject({ status: 'ready', childSession: { id: 'child' }, draftKey }));
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(submit.take()).toBe(false);
    expect(getPendingSideChat('tab-0')!.initialSubmit).toBeUndefined();
  });

  it.each(['fork', 'bind'])('deletes the child if the user closes the pending tab during %s', async phase => {
    let finishFork!: (child: { id: string }) => void;
    let finishBinding!: () => void;
    mocks.create.mockReturnValueOnce(new Promise(resolve => { finishFork = resolve; }));
    if (phase === 'bind') {
      mocks.patchTab.mockReturnValueOnce(new Promise<void>(resolve => { finishBinding = resolve; }));
    }
    expect(await openSideChatTab('parent')).toBe(true);
    const child = { id: 'orphan-child' };
    if (phase === 'bind') {
      finishFork(child);
      await vi.waitFor(() => expect(mocks.patchTab).toHaveBeenCalledOnce());
    }
    cancelPendingSideChat('tab-0');
    mocks.tabs = [];
    if (phase === 'fork') finishFork(child);
    else finishBinding();
    await vi.waitFor(() => expect(mocks.status).toHaveBeenCalledExactlyOnceWith(
      'orphan-child', 'deleted', { kind: 'local' }, undefined, 'side-chat',
    ));
    expect(mocks.patchTab).toHaveBeenCalledTimes(phase === 'bind' ? 1 : 0);
    expect(getPendingSideChat('tab-0')).toBeUndefined();
  });

  it.each([false, true])('handles background fork failure with userContent=%s', async hasContent => {
    let failFork!: (err: Error) => void;
    mocks.create.mockReturnValueOnce(new Promise((_, reject) => { failFork = reject; }));
    expect(await openSideChatTab('parent')).toBe(true);
    if (hasContent) {
      mocks.draftHasContent.mockReturnValue(true);
      setPendingSideChatQueuedSend('tab-0', true);
    }
    failFork(new Error('[NO_PRIOR_ASSISTANT] wait'));
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith('chat.sideChat.notReady'));
    if (hasContent) {
      expect(mocks.tabs).toHaveLength(1);
      expect(getPendingSideChat('tab-0')).toMatchObject({ status: 'failed', errorMessage: 'chat.sideChat.notReady' });
      mocks.create.mockResolvedValueOnce({ id: 'retried-child' });
      expect(retryPendingSideChatCreation('parent', 'tab-0')).toBe(true);
      await vi.waitFor(() => expect(mocks.tabs).toContainEqual(
        expect.objectContaining({ id: 'tab-0', state: { sessionId: 'retried-child', deviceId: null } }),
      ));
    } else {
      await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledWith('parent', 'tab-0', { skipBeforeClose: true }));
      expect(mocks.tabs).toEqual([]);
    }
  });

  it('observes a fork rejected while the tab is still being saved without raising an unhandled rejection', async () => {
    let failFork!: (err: Error) => void;
    let finishAdd!: () => void;
    const fork = new Promise((_, reject) => { failFork = reject; });
    mocks.untrackedCreate = () => fork;
    mocks.add.mockImplementationOnce((_parent, kind, state, opts?: { onOptimisticAdd?: (tabId: string) => void }) => {
      const tab = { id: 'tab-0', kind, state };
      mocks.tabs = [tab];
      opts?.onOptimisticAdd?.(tab.id);
      return new Promise(resolve => { finishAdd = () => resolve(tab); });
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const opened = openSideChatTab('parent');
      await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledOnce());
      const draftKey = getPendingSideChat('tab-0')!.draftKey;
      failFork(new Error("Error invoking remote method 'maker:side-chat:v1': Error: [PRECONDITION_FAILED] Could not create a side chat from this history"));
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      finishAdd();
      expect(await opened).toBe(true);
      await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledWith('parent', 'tab-0', { skipBeforeClose: true }));
      expect(mocks.error).toHaveBeenCalledExactlyOnceWith('chat.sideChat.failed');
      expect(mocks.clear).toHaveBeenCalledExactlyOnceWith(draftKey);
      expect(getPendingSideChat('tab-0')).toBeUndefined();
      expect(mocks.status).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it.each([
    {
      name: 'unsupported history without implying retry',
      wire: '[FORK_UNSUPPORTED_HISTORY] Could not create a side chat from this history',
      expectedKey: 'chat.sideChat.historyUnavailable',
    },
    {
      name: 'permanent Codex native history unavailability without echoing raw detail',
      wire: '[CODEX_FORK_STATE_UNAVAILABLE] Native history state is unavailable',
      expectedKey: 'chat.sideChat.historyUnavailable',
    },
    {
      name: 'transient Codex resume-not-ready state',
      wire: `[CODEX_FORK_STATE_UNAVAILABLE] ${CODEX_RESUME_NOT_READY_WIRE_MESSAGE}`,
      expectedKey: 'chat.errorBanner.codexResumeNotReady',
    },
    {
      name: 'legacy host generic precondition fallback',
      wire: '[PRECONDITION_FAILED] Could not create a side chat from this history',
      expectedKey: 'chat.sideChat.failed',
    },
  ])('classifies $name while preserving drafts and retry flow', async ({ wire, expectedKey }) => {
    let failFork!: (err: Error) => void;
    mocks.create.mockReturnValueOnce(new Promise((_, reject) => { failFork = reject; }));
    expect(await openSideChatTab('parent', { prompt: 'keep draft' })).toBe(true);
    mocks.draftHasContent.mockReturnValue(true);
    failFork(new Error(`Error invoking remote method 'maker:side-chat:v1': Error: ${wire}`));
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledExactlyOnceWith(expectedKey));
    expect(getPendingSideChat('tab-0')).toMatchObject({ status: 'failed', errorMessage: expectedKey });
    expect(mocks.clear).not.toHaveBeenCalled();
    mocks.create.mockResolvedValueOnce({ id: 'retried-child' });
    expect(retryPendingSideChatCreation('parent', 'tab-0')).toBe(true);
    await vi.waitFor(() => expect(mocks.tabs).toContainEqual(
      expect.objectContaining({ id: 'tab-0', state: { sessionId: 'retried-child', deviceId: null } }),
    ));
  });

  it.each([false, true])('keeps menu placement when a duplicate restored tab exists=%s', async duplicateRestored => {
    let finishFork!: (child: { id: string }) => void;
    mocks.create.mockReturnValueOnce(new Promise(resolve => { finishFork = resolve; }));
    const adopt = vi.fn();
    const placement = { groupId: 'left' as const, onOptimisticAdd: adopt };
    expect(await openSideChatTab('parent', { placement })).toBe(true);
    expect(mocks.add).toHaveBeenCalledWith(
      'parent',
      'side-chat',
      { sessionId: null, deviceId: null },
      expect.objectContaining({ groupId: 'left' }),
    );
    expect(adopt).toHaveBeenCalledExactlyOnceWith('tab-0');
    expect(mocks.reveal).not.toHaveBeenCalled();
    if (duplicateRestored) {
      mocks.tabs = [...mocks.tabs, { id: 'restored', kind: 'side-chat', state: { sessionId: 'child', deviceId: null } }];
    }
    finishFork({ id: 'child' });
    await vi.waitFor(() => expect(mocks.tabs).toContainEqual(
      expect.objectContaining({ id: 'tab-0', state: { sessionId: 'child', deviceId: null } }),
    ));
    if (duplicateRestored) {
      expect(mocks.close).toHaveBeenCalledWith('parent', 'restored', { skipBeforeClose: true });
    }
    expect(mocks.tabs).toEqual([{ id: 'tab-0', kind: 'side-chat', state: { sessionId: 'child', deviceId: null } }]);
  });

  it('returns a detached sidebar to the main window before creating its independent branch', async () => {
    mocks.getWindow.mockResolvedValue({ detached: true });
    expect(await openSideChatTab('parent')).toBe(true);
    expect(mocks.merge).toHaveBeenCalledWith('parent');
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.merge.mock.invocationCallOrder[0]).toBeLessThan(mocks.create.mock.invocationCallOrder[0]);
    await vi.waitFor(() => expect(mocks.tabs).toContainEqual(
      expect.objectContaining({ id: 'tab-0', state: { sessionId: 'child', deviceId: null } }),
    ));
  });

  it('answers shared-task guests locally without asking the host', async () => {
    mocks.device = sharedTaskGuestPeer('task', 'member', 'host');
    expect(await openSideChatTab('parent', { quote: 'selected answer' })).toBe(false);
    expect(mocks.info).toHaveBeenCalledExactlyOnceWith('chat.sideChat.sharedTaskUnavailable');
    await restoreSideChatTabs('parent');
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'active' }, undefined, null],
    [{ status: 'active' }, sharedTaskGuestPeer('task', 'member', 'host'), 'chat.sideChat.sharedTaskUnavailable'],
    [{ status: 'archived' }, null, 'chat.sideChat.archivedTask'],
    [{ status: 'active', source: 'review' }, null, 'chat.sideChat.mainTaskOnly'],
  ])('explains why %o on %s cannot open a side chat', (patch, deviceId, expected) => {
    expect(sideChatUnavailableKey({ id: 'parent', ...patch } as Session, deviceId)).toBe(expected);
  });

  it.each([{}, { quote: 'selected answer' }, { prompt: 'follow-up' }])(
    'opens an independent branch from a companion main chat with %o', async options => {
      mocks.findSession.mockReturnValue({
        id: 'parent', source: 'bot', status: 'active', companion: { id: 'bot', role: 'canonical' },
      } as Session);
      expect(await openSideChatTab('parent', options)).toBe(true);
      expect(mocks.create).toHaveBeenCalledExactlyOnceWith('parent');
      const draftKey = getPendingSideChat('tab-0')!.draftKey;
      if ('prompt' in options) {
        expect(mocks.save).toHaveBeenCalledWith(draftKey, {
          text: { type: 'doc', text: options.prompt }, attachments: [],
        });
      }
      if ('quote' in options) {
        expect(mocks.quote).toHaveBeenCalledWith(draftKey, { text: options.quote });
      }
    },
  );

  it.each(['canonical', 'thread', 'group', undefined])('restores branches only for the companion main chat (%s)', async role => {
    mocks.findSession.mockReturnValue({
      id: 'parent', source: 'bot', status: 'active', ...(role && { companion: { id: 'bot', role } }),
    } as Session);
    await restoreSideChatTabs('parent');
    if (role === 'canonical') {
      expect(mocks.add).toHaveBeenCalledWith('parent', 'side-chat', { sessionId: 'child', deviceId: null }, { activate: false });
    } else {
      expect(mocks.list).not.toHaveBeenCalled();
      expect(await openSideChatTab('parent', { quote: 'selection in a topic' })).toBe(false);
      expect(mocks.create).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['hidden', { status: 'active', hiddenAt: 123 }],
    ['paused', { status: 'paused', hiddenAt: null }],
  ])('still restores and cleans up existing branches for a %s companion main chat', async (_label, profile) => {
    mocks.botProfiles = [{ id: 'bot', ...profile }];
    mocks.findSession.mockReturnValue({
      id: 'parent', source: 'bot', status: 'active', companion: { id: 'bot', role: 'canonical' },
    } as Session);
    mocks.tabs = [{ id: 'gone', kind: 'side-chat', state: { sessionId: 'deleted-child' } }];
    await restoreSideChatTabs('parent');
    expect(mocks.list).toHaveBeenCalledWith('parent');
    expect(mocks.close).toHaveBeenCalledWith('parent', 'gone', { skipBeforeClose: true });
    expect(mocks.add).toHaveBeenCalledExactlyOnceWith('parent', 'side-chat', { sessionId: 'child', deviceId: null }, { activate: false });
  });

  it.each([
    ['hidden', { status: 'active', hiddenAt: 123 }],
    ['paused', { status: 'paused', hiddenAt: null }],
  ])('keeps watching branches for a %s companion main chat', async (_label, profile) => {
    mocks.botProfiles = [{ id: 'bot', ...profile }];
    mocks.findSession.mockReturnValue({
      id: 'parent', source: 'bot', status: 'active', companion: { id: 'bot', role: 'canonical' },
    } as Session);
    mocks.list.mockResolvedValue([]);
    const stop = watchSideChatTabs('parent');
    try {
      await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledWith('parent'));
      mocks.list.mockResolvedValue([{ id: 'new-child' }]);
      mocks.created.forEach(fn => fn({ sessionId: 'new-child' }));
      await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledWith('parent', 'side-chat',
        { sessionId: 'new-child', deviceId: null }, { activate: false }));
    } finally { stop(); }
  });

  it.each([
    ['hidden', { status: 'active', hiddenAt: 123 }],
    ['paused', { status: 'paused', hiddenAt: null }],
  ])('does not create a new branch from a %s companion main chat', async (_label, profile) => {
    mocks.botProfiles = [{ id: 'bot', ...profile }];
    mocks.findSession.mockReturnValue({
      id: 'parent', source: 'bot', status: 'active', companion: { id: 'bot', role: 'canonical' },
    } as Session);
    expect(sideChatUnavailableKey({
      id: 'parent', source: 'bot', status: 'active', companion: { id: 'bot', role: 'canonical' },
    } as Session)).toBe('chat.sideChat.mainTaskOnly');
    expect(await openSideChatTab('parent', { quote: 'selected answer' })).toBe(false);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.info).toHaveBeenCalledExactlyOnceWith('chat.sideChat.mainTaskOnly');
  });

  it('recovers remote branches after restart without stealing the active tab', async () => {
    mocks.device = 'execution-host';
    await Promise.all([restoreSideChatTabs('parent'), restoreSideChatTabs('parent')]);
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.add).toHaveBeenCalledExactlyOnceWith('parent', 'side-chat', { sessionId: 'child', deviceId: 'execution-host' }, { activate: false });
    expect(mocks.reveal).not.toHaveBeenCalled();
    mocks.tabs = [{ id: 'tab', kind: 'side-chat', state: { sessionId: 'child' } }];
    await restoreSideChatTabs('parent');
    expect(mocks.add).toHaveBeenCalledTimes(1);
  });

  it('keeps an open linked tab after hydration and does not restore a closed one', async () => {
    mocks.tabs = [{ id: 'linked-tab', kind: 'side-chat', state: { sessionId: 'child' } }];
    mocks.list.mockResolvedValue([]);
    mocks.readBatch.mockResolvedValueOnce([{ sessionId: 'child', value: { status: 'active', sideChatPromoted: true } }]);
    await restoreSideChatTabs('parent');
    expect(mocks.tabs.map(tab => tab.id)).toEqual(['linked-tab']);
    mocks.tabs = [];
    await restoreSideChatTabs('parent');
    expect(mocks.tabs).toEqual([]);
    expect(mocks.activate).not.toHaveBeenCalled();
    expect(mocks.reveal).not.toHaveBeenCalled();
  });

  it.each([null, 'execution-host'])('returns to the same parent and reuses the child on %s', async deviceId => {
    mocks.readBatch.mockResolvedValue([
      { sessionId: 'parent', value: { id: 'parent', status: 'active' } },
      { sessionId: 'child', value: { id: 'child', status: 'active', sideChatPromoted: true, parentSessionId: 'parent' } },
    ]);
    const navigate = vi.fn();
    await reopenLinkedSideChat('parent', 'child', deviceId, navigate);
    await reopenLinkedSideChat('parent', 'child', deviceId, navigate);
    expect(mocks.tabs).toEqual([{ id: 'tab-0', kind: 'side-chat', state: { sessionId: 'child', deviceId } }]);
    expect(mocks.activate).toHaveBeenCalledWith('parent', 'tab-0');
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.readBatch).toHaveBeenCalledWith(['parent', 'child'], deviceId ?? undefined);
    expect(mocks.reveal).toHaveBeenCalledWith('open', { sessionId: 'parent', userInitiated: false });
    expect(navigate).toHaveBeenLastCalledWith(deviceId ? '/cc-agent/parent?device=execution-host' : '/cc-agent/parent');
  });

  it.each([null, 'execution-host'])('reveals the reopened linked side chat over an active global plugin tab (%s)', async deviceId => {
    mocks.readBatch.mockResolvedValue([
      { sessionId: 'parent', value: { id: 'parent', status: 'active' } },
      { sessionId: 'child', value: { id: 'child', status: 'active', sideChatPromoted: true, parentSessionId: 'parent' } },
    ]);
    const globalTab = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setGroupActiveTabId('right', 'parent', globalTab.id);
    setActiveGlobalTabId(globalTab.id);
    setActiveSidebarSessionId('child');
    const revealed: Array<[string, string]> = [];
    const unsubscribe = subscribeRevealSessionTab((sid, tabId) => {
      revealed.push([sid, tabId]);
    });
    try {
      await reopenLinkedSideChat('parent', 'child', deviceId, vi.fn());
      expect(getActiveGlobalTabId()).toBeNull();
      expect(getGroupActiveTabId('right', 'parent')).toBe('tab-0');
      expect(revealed).toEqual([['parent', 'tab-0']]);
    } finally {
      unsubscribe();
    }
  });

  it('reveals an already open linked side chat tab over an active global plugin tab', async () => {
    mocks.tabs = [{ id: 'linked-tab', kind: 'side-chat', state: { sessionId: 'child', deviceId: null } }];
    mocks.readBatch.mockResolvedValue([
      { sessionId: 'parent', value: { id: 'parent', status: 'active' } },
      { sessionId: 'child', value: { id: 'child', status: 'active', sideChatPromoted: true, parentSessionId: 'parent' } },
    ]);
    const globalTab = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setGroupActiveTabId('right', 'parent', globalTab.id);
    setActiveGlobalTabId(globalTab.id);
    setActiveSidebarSessionId('child');
    const revealed: Array<[string, string]> = [];
    const unsubscribe = subscribeRevealSessionTab((sid, tabId) => {
      revealed.push([sid, tabId]);
    });
    try {
      await reopenLinkedSideChat('parent', 'child', null, vi.fn());
      expect(mocks.activate).toHaveBeenCalledWith('parent', 'linked-tab');
      expect(getActiveGlobalTabId()).toBeNull();
      expect(getGroupActiveTabId('right', 'parent')).toBe('linked-tab');
      expect(revealed).toEqual([['parent', 'linked-tab']]);
    } finally {
      unsubscribe();
    }
  });

  it('keeps a global plugin tab in another group active when reopening a linked side chat', async () => {
    mocks.readBatch.mockResolvedValue([
      { sessionId: 'parent', value: { id: 'parent', status: 'active' } },
      { sessionId: 'child', value: { id: 'child', status: 'active', sideChatPromoted: true, parentSessionId: 'parent' } },
    ]);
    const leftGlobal = addGlobalPluginTab('plugin-left', { groupId: 'left' })!;
    setGroupActiveTabId('left', 'parent', leftGlobal.id);
    setActiveGlobalTabId(leftGlobal.id);
    await reopenLinkedSideChat('parent', 'child', null, vi.fn());
    expect(getActiveGlobalTabId()).toBe(leftGlobal.id);
    expect(getGroupActiveTabId('right', 'parent')).toBe('tab-0');
  });

  it('does not recreate a tag for the archived task', async () => {
    mocks.readBatch.mockResolvedValue([
      { value: { id: 'parent', status: 'active' } },
      { value: { id: 'child', status: 'archived', sideChatPromoted: true, parentSessionId: 'parent' } },
    ]);
    const navigate = vi.fn();
    await expect(reopenLinkedSideChat('parent', 'child', null, navigate)).rejects.toThrow('no longer active');
    expect(mocks.add).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not duplicate a detached window tab when the main window has an empty projection', async () => {
    mocks.device = 'execution-host';
    mocks.getWindow.mockResolvedValue({ detached: true });
    await restoreSideChatTabs('parent');
    expect(mocks.add).not.toHaveBeenCalled();
    mocks.getWindow.mockResolvedValueOnce({ detached: false }).mockResolvedValueOnce({ detached: true });
    await restoreSideChatTabs('parent');
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('discovers a phone-created branch on the execution computer', async () => {
    await restoreSideChatTabs('parent');
    expect(mocks.list).toHaveBeenCalledWith('parent');
    expect(mocks.add).toHaveBeenCalledExactlyOnceWith('parent', 'side-chat',
      { sessionId: 'child', deviceId: null }, { activate: false });
  });

  it.each([null, 'execution-host'])('updates the open parent on creation pushes, scoped to its host (%s)', async device => {
    mocks.device = device;
    mocks.list.mockResolvedValue([]);
    const stop = watchSideChatTabs('parent');
    try {
      await restoreSideChatTabs('parent');
      mocks.list.mockResolvedValue([{ id: 'unknown-child' }]);
      mocks.remote.forEach(fn => fn({ deviceId: 'other-host', channel: 'local-db:sessions:created', payload: { sessionId: 'other' } }));
      mocks.created.forEach(fn => fn({ sessionId: 'old-owner-child' }, { dataOwnerId: 'old-owner', ownerGeneration: 1 }));
      await Promise.resolve();
      expect(mocks.list).toHaveBeenCalledTimes(1);
      if (device) mocks.remote.forEach(fn => fn({ deviceId: device, channel: 'local-db:sessions:created', payload: { sessionId: 'unknown-child' } }));
      else mocks.created.forEach(fn => fn({ sessionId: 'unknown-child' }));
      await vi.waitFor(() => expect(mocks.tabs).toEqual([
        { id: 'tab-0', kind: 'side-chat', state: { sessionId: 'unknown-child', deviceId: device } },
      ]));
      expect(mocks.reveal).not.toHaveBeenCalled();
    } finally { stop(); }
    expect(mocks.created.size + mocks.patched.size + mocks.remote.size).toBe(0);
  });

  it('removes a stale tab from the host list without deleting or confirming the branch again', async () => {
    mocks.tabs = [
      { id: 'gone', kind: 'side-chat', state: { sessionId: 'deleted-child' } },
      { id: 'files', kind: 'file-browser', state: {} },
    ];
    mocks.list.mockResolvedValue([]);
    await restoreSideChatTabs('parent');
    expect(mocks.tabs.map(tab => tab.id)).toEqual(['files']);
    expect(mocks.close).toHaveBeenCalledExactlyOnceWith('parent', 'gone', { skipBeforeClose: true });
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it.each([null, 'execution-host'])('keeps a saved tab for an archived Lead on reload (%s)', async deviceId => {
    mocks.device = deviceId;
    mocks.tabs = [{ id: 'saved', kind: 'side-chat', state: { sessionId: 'child', deviceId } }];
    mocks.list.mockResolvedValue([]);
    mocks.readBatch.mockResolvedValue([{
      sessionId: 'child',
      value: { id: 'child', status: 'archived', sideChatPromoted: true, orcaRole: 'lead' },
    }]);
    await restoreSideChatTabs('parent');
    expect(mocks.readBatch).toHaveBeenCalledWith(['child'], deviceId ?? undefined);
    expect(mocks.tabs.map(tab => tab.id)).toEqual(['saved']);
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('discards an older list and reads again when a deletion arrives during recovery', async () => {
    let finish!: (value: { id: string }[]) => void;
    mocks.list.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue([]);
    const first = restoreSideChatTabs('parent');
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    const next = restoreSideChatTabs('parent');
    finish([{ id: 'deleted-child' }]);
    await Promise.all([first, next]);
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.tabs).toEqual([]);
  });

  it('does not duplicate a tab when restore runs while optimistic creation is in flight', async () => {
    let finishFork!: (child: { id: string }) => void;
    mocks.create.mockReturnValueOnce(new Promise(resolve => { finishFork = resolve; }));
    expect(await openSideChatTab('parent')).toBe(true);
    await restoreSideChatTabs('parent');
    expect(mocks.tabs).toHaveLength(1);
    finishFork({ id: 'child' });
    await vi.waitFor(() => expect(mocks.tabs).toEqual([
      { id: 'tab-0', kind: 'side-chat', state: { sessionId: 'child', deviceId: null } },
    ]));
  });

  it('cleans up an orphaned unbound side-chat tab left by a crash while keeping active pending tabs', async () => {
    mocks.tabs = [{ id: 'stale-pending', kind: 'side-chat', state: { sessionId: null, deviceId: null } }];
    mocks.list.mockResolvedValue([]);
    await restoreSideChatTabs('parent');
    expect(mocks.close).toHaveBeenCalledWith('parent', 'stale-pending', { skipBeforeClose: true });
    expect(mocks.tabs).toEqual([]);
  });

  it.each(['unmount', 'owner change'])('does not apply a late list after %s', async boundary => {
    let finish!: (value: { id: string }[]) => void;
    mocks.list.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const stop = watchSideChatTabs('parent');
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    try {
      if (boundary === 'unmount') stop();
      else setDataOwnerGeneration('other-owner', 2);
      finish([{ id: 'late-child' }]);
      await vi.waitFor(() => expect(mocks.getWindow).toHaveBeenCalledTimes(2));
      expect(mocks.tabs).toEqual([]);
    } finally { stop(); }
  });

  it('does not remove a new user-created tab absent from an older list snapshot', async () => {
    let finish!: (value: { id: string }[]) => void;
    mocks.list.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const restoring = restoreSideChatTabs('parent');
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    expect(await openSideChatTab('parent')).toBe(true);
    await vi.waitFor(() => expect(mocks.tabs).toContainEqual(
      expect.objectContaining({ id: 'tab-0', state: { sessionId: 'child', deviceId: null } }),
    ));
    finish([]);
    await restoring;
    expect(mocks.tabs).toHaveLength(1);
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it.each([null, 'execution-host'])('reconciles missed branches after the handoff bucket is hydrated (%s)', async device => {
    mocks.device = device;
    mocks.list.mockResolvedValue([]);
    const stop = watchSideChatTabs('parent');
    try {
      await restoreSideChatTabs('parent');
      mocks.getWindow.mockResolvedValue({ detached: true });
      mocks.hydrated = false;
      mocks.bucketListeners.forEach(fn => fn('parent'));
      mocks.list.mockResolvedValue([{ id: 'phone-child' }]);
      mocks.created.forEach(fn => fn({ sessionId: 'phone-child' }));
      mocks.remote.forEach(fn => fn({ deviceId: device, channel: 'local-db:sessions:created' }));
      await restoreSideChatTabs('parent');
      expect(mocks.list).toHaveBeenCalledTimes(1);
      mocks.getWindow.mockResolvedValue({ detached: false });
      mocks.tabs = [{ id: 'old-tab', kind: 'side-chat', state: { sessionId: 'deleted-child' } }];
      mocks.hydrated = true;
      mocks.bucketListeners.forEach(fn => fn('parent'));
      await vi.waitFor(() => expect(mocks.tabs.map(tab => (tab.state as any).sessionId)).toEqual(['phone-child']));
      const reads = mocks.list.mock.calls.length;
      mocks.bucketListeners.forEach(fn => fn('parent'));
      await Promise.resolve();
      expect(mocks.list).toHaveBeenCalledTimes(reads);
      expect(mocks.reveal).not.toHaveBeenCalled();
    } finally { stop(); }
    expect(mocks.bucketListeners.size).toBe(0);
  });

  it.each([null, 'studio'])('opens a side chat for a plugin engine parent session and preserves agentDeviceId (%s)', async (agentDeviceId) => {
    mocks.findSession.mockReturnValue({
      id: 'parent',
      userId: 'user-1',
      title: 'Plugin task',
      workingDir: '/repo',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:antigravity:agy',
      effort: 'high',
      permissionMode: 'default',
      status: 'active',
      sdkSessionId: null,
      totalTokenUsage: 0,
      totalCostUsd: 0,
      contextTokens: 0,
      contextWindow: 0,
      fastMode: false,
      clearedAt: null,
      pinnedAt: null,
      userSendAt: '2026-11-27T00:00:00.000Z',
      agentKind: 'acp' as Session['agentKind'],
      agentDeviceId,
      workspaceKind: 'project',
      source: 'desktop',
      extraDirs: [],
      writableDirs: [],
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T00:00:00.000Z',
    });
    let resolveCreate!: (value: { id: string }) => void;
    mocks.create.mockReturnValueOnce(new Promise(resolve => { resolveCreate = resolve; }));

    expect(await openSideChatTab('parent')).toBe(true);
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.create).toHaveBeenCalledTimes(1);
    const pending = getPendingSideChat('tab-0');
    expect(pending?.previewSession).toMatchObject({
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      agentDeviceId,
      source: 'side-chat',
    });

    resolveCreate({ id: 'child' });
    await vi.waitFor(() => expect(mocks.tabs).toContainEqual(
      expect.objectContaining({ id: 'tab-0', state: { sessionId: 'child', deviceId: null } }),
    ));
  });

  it.each([
    [
      '[REMOTE_AGENT_BUSY] [SHARED_TASK_RECOVERY_capacity] [SHARED_TASK_STAGE_allocation] Shared task recovery failed',
      'sharedTaskRecovery.reason.capacity',
    ],
    [
      '[REMOTE_AGENT_BUSY] [SHARED_TASK_RECOVERY_rate] [SHARED_TASK_STAGE_allocation] Shared task recovery failed',
      'sharedTaskRecovery.reason.rate',
    ],
    [
      '[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] per-device limit reached',
      'chat.remoteError.REMOTE_AGENT_DEVICE_LIMIT',
    ],
    [
      '[REMOTE_AGENT_BUSY] too many running tasks',
      'chat.remoteError.REMOTE_AGENT_BUSY',
    ],
  ])('maps side-chat fork error %s to %s', async (wireError, expectedKey) => {
    mocks.create.mockRejectedValueOnce(new Error(wireError));
    expect(await openSideChatTab('parent')).toBe(true);
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith(expectedKey));
  });

  it('reveals the new side-chat tab over an active global plugin tab in the same group', async () => {
    const rightGlobal = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setActiveGlobalTabId(rightGlobal.id);
    const revealed: Array<[string, string]> = [];
    const unsubscribe = subscribeRevealSessionTab((sid, tabId) => {
      revealed.push([sid, tabId]);
    });

    try {
      expect(await openSideChatTab('parent')).toBe(true);
      expect(getActiveGlobalTabId()).toBeNull();
      expect(revealed).toEqual([['parent', 'tab-0']]);

      const leftGlobal = addGlobalPluginTab('plugin-left', { groupId: 'left' })!;
      setActiveGlobalTabId(leftGlobal.id);
      expect(await openSideChatTab('parent')).toBe(true);
      expect(getActiveGlobalTabId()).toBe(leftGlobal.id);
      expect(revealed).toEqual([['parent', 'tab-0'], ['parent', 'tab-1']]);
    } finally {
      unsubscribe();
    }
  });

  it('does not override a global plugin tab selected while addTab is still saving', async () => {
    const rightGlobal = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setGroupActiveTabId('right', 'parent', rightGlobal.id);
    setActiveGlobalTabId(rightGlobal.id);

    let resolveAdd!: (tab: { id: string; kind: string; state: unknown }) => void;
    let createdTab!: { id: string; kind: string; state: unknown };
    mocks.add.mockImplementationOnce((_parent, kind, state, opts?: { onOptimisticAdd?: (tabId: string) => void }) => {
      createdTab = { id: `tab-${mocks.tabs.length}`, kind, state };
      mocks.tabs = [...mocks.tabs, createdTab];
      opts?.onOptimisticAdd?.(createdTab.id);
      return new Promise(resolve => { resolveAdd = resolve; });
    });

    const revealed: Array<[string, string]> = [];
    const unsubscribe = subscribeRevealSessionTab((sid, tabId) => {
      revealed.push([sid, tabId]);
    });

    try {
      const openPromise = openSideChatTab('parent');
      await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));

      expect(getActiveGlobalTabId()).toBeNull();
      expect(getGroupActiveTabId('right', 'parent')).toBe('tab-0');
      expect(revealed).toEqual([['parent', 'tab-0']]);

      setGroupActiveTabId('right', 'parent', rightGlobal.id);
      setActiveGlobalTabId(rightGlobal.id);

      resolveAdd(createdTab);
      expect(await openPromise).toBe(true);
      expect(getActiveGlobalTabId()).toBe(rightGlobal.id);
      expect(getGroupActiveTabId('right', 'parent')).toBe(rightGlobal.id);
      expect(revealed).toEqual([['parent', 'tab-0']]);
    } finally {
      unsubscribe();
    }
  });

  it('preserves a newer global plugin selection made before adding a side chat to another task', async () => {
    const initialGlobal = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setActiveGlobalTabId(initialGlobal.id);
    setActiveSidebarSessionId('other-task');

    let resolveWindow!: (state: { detached: boolean }) => void;
    mocks.getWindow.mockReturnValueOnce(new Promise(resolve => { resolveWindow = resolve; }));

    const openPromise = openSideChatTab('parent', { activateTargetSession: true });
    await vi.waitFor(() => expect(mocks.getWindow).toHaveBeenCalledTimes(1));
    const newerGlobal = addGlobalPluginTab('plugin-right-alt', { groupId: 'right' })!;
    setActiveGlobalTabId(newerGlobal.id);
    resolveWindow({ detached: false });

    expect(await openPromise).toBe(true);
    expect(getActiveGlobalTabId()).toBe(newerGlobal.id);
  });

  it('restores a cleared global plugin tab on addTab failure only when the user stayed on the optimistic tab', async () => {
    const rightGlobal = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setGroupActiveTabId('right', 'parent', rightGlobal.id);
    setActiveGlobalTabId(rightGlobal.id);

    let rejectFirstAdd!: (err: Error) => void;
    mocks.add.mockImplementationOnce((_parent, kind, state, opts?: { onOptimisticAdd?: (tabId: string) => void }) => {
      const tab = { id: `tab-${mocks.tabs.length}`, kind, state };
      mocks.tabs = [...mocks.tabs, tab];
      opts?.onOptimisticAdd?.(tab.id);
      return new Promise((_, reject) => { rejectFirstAdd = reject; });
    });

    const firstOpen = openSideChatTab('parent');
    await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
    expect(getActiveGlobalTabId()).toBeNull();

    rejectFirstAdd(new Error('disk full'));
    expect(await firstOpen).toBe(false);
    expect(getActiveGlobalTabId()).toBe(rightGlobal.id);
    expect(getGroupActiveTabId('right', 'parent')).toBe(rightGlobal.id);

    const otherGlobal = addGlobalPluginTab('plugin-right-2', { groupId: 'right' })!;
    let rejectSecondAdd!: (err: Error) => void;
    mocks.add.mockImplementationOnce((_parent, kind, state, opts?: { onOptimisticAdd?: (tabId: string) => void }) => {
      const tab = { id: `tab-${mocks.tabs.length}`, kind, state };
      mocks.tabs = [...mocks.tabs, tab];
      opts?.onOptimisticAdd?.(tab.id);
      return new Promise((_, reject) => { rejectSecondAdd = reject; });
    });

    const secondOpen = openSideChatTab('parent');
    await vi.waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(2));
    setGroupActiveTabId('right', 'parent', otherGlobal.id);
    setActiveGlobalTabId(otherGlobal.id);

    rejectSecondAdd(new Error('disk full'));
    expect(await secondOpen).toBe(false);
    expect(getActiveGlobalTabId()).toBe(otherGlobal.id);
    expect(getGroupActiveTabId('right', 'parent')).toBe(otherGlobal.id);
  });

  it('restores a cleared global plugin tab on async fork auto-close only when the user stayed on the optimistic tab', async () => {
    mocks.tabs = [{ id: 'tab-files', kind: 'file-browser', state: null }];
    const rightGlobal = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setGroupActiveTabId('right', 'parent', rightGlobal.id);
    setActiveGlobalTabId(rightGlobal.id);

    let failFirstFork!: (err: Error) => void;
    mocks.create.mockReturnValueOnce(new Promise((_, reject) => { failFirstFork = reject; }));

    expect(await openSideChatTab('parent')).toBe(true);
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', 'parent')).toBe('tab-1');

    failFirstFork(new Error('[NO_PRIOR_ASSISTANT] wait'));
    await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledWith('parent', 'tab-1', { skipBeforeClose: true }));
    expect(getActiveGlobalTabId()).toBe(rightGlobal.id);
    expect(getGroupActiveTabId('right', 'parent')).toBe(rightGlobal.id);

    const otherGlobal = addGlobalPluginTab('plugin-right-2', { groupId: 'right' })!;
    let failSecondFork!: (err: Error) => void;
    mocks.create.mockReturnValueOnce(new Promise((_, reject) => { failSecondFork = reject; }));

    expect(await openSideChatTab('parent')).toBe(true);
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', 'parent')).toBe('tab-1');

    setGroupActiveTabId('right', 'parent', otherGlobal.id);
    setActiveGlobalTabId(otherGlobal.id);

    failSecondFork(new Error('[NO_PRIOR_ASSISTANT] wait'));
    await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(2));
    expect(getActiveGlobalTabId()).toBe(otherGlobal.id);
    expect(getGroupActiveTabId('right', 'parent')).toBe(otherGlobal.id);
  });

  it.each(['left', 'right'] as const)('handles async fork rollback with a competing %s task tab', async groupId => {
    mocks.tabs = [
      { id: 'old-right', kind: 'file-browser', state: null },
      { id: 'other-task', kind: 'file-browser', state: null },
    ];
    setTabGroup('other-task', groupId);
    setActiveSidebarSessionId('parent');
    const plugin = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setGroupActiveTabId('right', 'parent', plugin.id);
    setActiveGlobalTabId(plugin.id);
    let failFork!: (err: Error) => void;
    mocks.create.mockReturnValueOnce(new Promise((_, reject) => { failFork = reject; }));

    expect(await openSideChatTab('parent')).toBe(true);
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', 'parent')).toBe('tab-2');
    if (groupId === 'left') setGroupActiveTabId('left', 'parent', 'other-task');
    mocks.activeTabId = 'other-task';
    failFork(new Error('[NO_PRIOR_ASSISTANT] wait'));
    await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledWith('parent', 'tab-2', { skipBeforeClose: true }));
    expect(getActiveGlobalTabId()).toBe(groupId === 'left' ? plugin.id : null);
    if (groupId === 'left') {
      expect(getGroupActiveTabId('right', 'parent')).toBe(plugin.id);
      expect(getGroupActiveTabId('left', 'parent')).toBe('other-task');
    }
  });

  it('does not clear another task active global plugin tab when switching tasks mid-open', async () => {
    setActiveSidebarSessionId('parent');
    const rightGlobal = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setActiveGlobalTabId(rightGlobal.id);

    let resolveGetWindow!: (state: { detached: boolean }) => void;
    mocks.getWindow.mockReturnValueOnce(new Promise(resolve => { resolveGetWindow = resolve; }));

    const opening = openSideChatTab('parent');
    setActiveSidebarSessionId('other-task');
    resolveGetWindow({ detached: false });

    expect(await opening).toBe(true);
    expect(getActiveGlobalTabId()).toBe(rightGlobal.id);
    expect(getGroupActiveTabId('right', 'parent')).toBe('tab-0');
  });

  it('does not restore the cleared global plugin tab after switching to another task', async () => {
    mocks.tabs = [{ id: 'tab-files', kind: 'file-browser', state: null }];
    setActiveSidebarSessionId('parent');
    const rightGlobal = addGlobalPluginTab('plugin-right', { groupId: 'right' })!;
    setGroupActiveTabId('right', 'parent', rightGlobal.id);
    setActiveGlobalTabId(rightGlobal.id);

    let failFork!: (err: Error) => void;
    mocks.create.mockReturnValueOnce(new Promise((_, reject) => { failFork = reject; }));

    expect(await openSideChatTab('parent')).toBe(true);
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', 'parent')).toBe('tab-1');

    setActiveSidebarSessionId('other-task');
    failFork(new Error('[NO_PRIOR_ASSISTANT] wait'));
    await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledWith('parent', 'tab-1', { skipBeforeClose: true }));
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', 'parent')).toBe(rightGlobal.id);
  });

  it('keeps slash-prefixed side-chat prompts in draft without auto-submitting on ACP plugin engines', async () => {
    mocks.findSession.mockReturnValue({
      id: 'parent',
      userId: 'user-1',
      title: 'Plugin task',
      workingDir: '/repo',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:antigravity:agy',
      effort: 'high',
      permissionMode: 'default',
      status: 'active',
      sdkSessionId: null,
      totalTokenUsage: 0,
      totalCostUsd: 0,
      contextTokens: 0,
      contextWindow: 0,
      fastMode: false,
      clearedAt: null,
      pinnedAt: null,
      userSendAt: '2026-11-27T00:00:00.000Z',
      agentKind: 'acp' as Session['agentKind'],
      agentDeviceId: null,
      workspaceKind: 'project',
      source: 'desktop',
      extraDirs: [],
      writableDirs: [],
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T00:00:00.000Z',
    });

    expect(await openSideChatTab('parent', { prompt: '/compact explain this command' })).toBe(true);
    await vi.waitFor(() => expect(getPendingSideChat('tab-0')?.status).toBe('ready'));
    expect(getPendingSideChat('tab-0')?.initialSubmit).toBeUndefined();
    expect(mocks.save).toHaveBeenCalledWith(getPendingSideChat('tab-0')!.draftKey, {
      text: { type: 'doc', text: '/compact explain this command' },
      attachments: [],
      literalText: true,
    });

    expect(await openSideChatTab('parent', { prompt: 'Explain further' })).toBe(true);
    await vi.waitFor(() => expect(getPendingSideChat('tab-1')?.status).toBe('ready'));
    expect(getPendingSideChat('tab-1')?.initialSubmit?.text).toBe('Explain further');
  });

  it('keeps slash-prefixed side-chat prompts in draft for remote Device Link peers while auto-submitting plain prompts', async () => {
    mocks.device = 'execution-host';
    mocks.createRemote.mockResolvedValue({ id: 'remote-child', agentKind: 'cc' });
    const remoteParent = {
      id: 'parent',
      status: 'active',
      source: 'desktop',
      agentKind: 'cc',
      deviceLinkDeviceId: 'execution-host',
    } as unknown as Session;

    expect(await openSideChatTab('parent', {
      deviceId: 'execution-host',
      parentSession: remoteParent,
      prompt: '/compact explain this command',
    })).toBe(true);
    await vi.waitFor(() => expect(getPendingSideChat('tab-0')?.status).toBe('ready'));
    expect(getPendingSideChat('tab-0')?.initialSubmit).toBeUndefined();

    expect(await openSideChatTab('parent', {
      deviceId: 'execution-host',
      parentSession: remoteParent,
      prompt: 'Explain further',
    })).toBe(true);
    await vi.waitFor(() => expect(getPendingSideChat('tab-1')?.status).toBe('ready'));
    expect(getPendingSideChat('tab-1')?.initialSubmit?.text).toBe('Explain further');
  });

  it('keeps slash-prefixed side-chat prompts in draft for hosted-agent sessions while auto-submitting plain prompts', async () => {
    mocks.create
      .mockResolvedValueOnce({ id: 'hosted-child-1', agentKind: 'cc', agentDeviceId: 'agent-host-1' })
      .mockResolvedValueOnce({ id: 'hosted-child-2', agentKind: 'cc', agentDeviceId: 'agent-host-1' })
      .mockResolvedValueOnce({ id: 'hosted-child-3', agentKind: 'cc', agentDeviceId: 'agent-host-1' });
    const hostedParent = {
      id: 'parent',
      status: 'active',
      source: 'desktop',
      agentKind: 'cc',
      agentDeviceId: 'agent-host-1',
    } as unknown as Session;

    expect(await openSideChatTab('parent', {
      parentSession: hostedParent,
      prompt: '/compact explain this command',
    })).toBe(true);
    await vi.waitFor(() => expect(getPendingSideChat('tab-0')?.status).toBe('ready'));
    expect(getPendingSideChat('tab-0')?.initialSubmit).toBeUndefined();

    expect(await openSideChatTab('parent', {
      parentSession: hostedParent,
      prompt: 'Explain further',
    })).toBe(true);
    await vi.waitFor(() => expect(getPendingSideChat('tab-1')?.status).toBe('ready'));
    expect(getPendingSideChat('tab-1')?.initialSubmit?.text).toBe('Explain further');

    mocks.findSession.mockReturnValue(null);
    expect(await openSideChatTab('parent', {
      prompt: '/compact explain this command',
    })).toBe(true);
    await vi.waitFor(() => expect(getPendingSideChat('tab-2')?.status).toBe('ready'));
    expect(getPendingSideChat('tab-2')?.initialSubmit).toBeUndefined();
  });

  it('pins explicit remote device origin before creating a side chat from an unvisited task menu', async () => {
    mocks.device = null;
    expect(await openSideChatTab('remote-parent', { deviceId: 'dev-remote' })).toBe(true);
    expect(mocks.pin).toHaveBeenCalledWith('dev-remote', 'remote-parent');
    expect(mocks.add).toHaveBeenCalledWith(
      'remote-parent',
      'side-chat',
      { sessionId: null, deviceId: 'dev-remote' },
      expect.any(Object),
    );
    expect(mocks.reveal).toHaveBeenCalledWith('open', { sessionId: 'remote-parent', userInitiated: true });
    expect(mocks.createRemote).toHaveBeenCalledWith('remote-parent');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('rejects an explicit local parent when the same ID is already assigned to a remote origin', async () => {
    mocks.device = 'dev-remote';
    const localParent = { id: 'same-id', status: 'active', source: 'desktop' } as unknown as Session;
    expect(await openSideChatTab('same-id', { deviceId: null, parentSession: localParent })).toBe(false);
    expect(mocks.info).toHaveBeenCalledWith('chat.sideChat.failed');
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.createRemote).not.toHaveBeenCalled();
  });

  it('validates an uncached remote parent from the selected device instead of a same-ID local task', async () => {
    const localParent = { id: 'same-id', status: 'archived', source: 'desktop' } as unknown as Session;
    const remoteParent = {
      id: 'same-id', status: 'active', source: 'desktop', deviceLinkDeviceId: 'dev-remote',
    } as unknown as Session;
    mocks.findSession.mockReturnValue(localParent);

    expect(await openSideChatTab('same-id', { deviceId: 'dev-remote', parentSession: remoteParent })).toBe(true);
    expect(mocks.info).not.toHaveBeenCalled();
    expect(mocks.pin).toHaveBeenCalledWith('dev-remote', 'same-id');
    expect(mocks.createRemote).toHaveBeenCalledWith('same-id');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('creates and retries on the explicitly selected local origin when there is no origin conflict', async () => {
    let failLocalCreation!: (error: Error) => void;
    mocks.create.mockReturnValueOnce(new Promise((_, reject) => { failLocalCreation = reject; }));
    expect(await openSideChatTab('local-parent', { deviceId: null, prompt: 'keep for retry' })).toBe(true);
    mocks.draftHasContent.mockReturnValue(true);
    expect(mocks.create).toHaveBeenCalledWith('local-parent');

    failLocalCreation(new Error('[NO_PRIOR_ASSISTANT] wait'));
    await vi.waitFor(() => expect(getPendingSideChat('tab-0')).toMatchObject({ status: 'failed', deviceId: null }));
    expect(retryPendingSideChatCreation('local-parent', 'tab-0')).toBe(true);
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2));
    expect(mocks.createRemote).not.toHaveBeenCalled();
  });
});
