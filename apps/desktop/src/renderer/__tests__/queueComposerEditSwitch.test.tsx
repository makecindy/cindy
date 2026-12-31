// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { FeatureSidebarSlotProvider } from '@/features/feature-context';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  getDraft,
  getDraftPresence,
  plainTextToTiptapDoc,
  saveDraft,
  setComposerDraftOwner,
} from '@/lib/composerDraftStore';
import { makerChatStore, type QueuedMessage } from '@/lib/makerChatStore';
import { queueComposerEditDraftKey } from '@/lib/queueComposerEdit';
import type { Session } from '@/lib/ccAgent.types';
import type { AttachedFile } from '@/lib/fileTypes';
import i18n from '@/i18n';
import type { AgentInputProjection } from '../../shared/agentInputQueue';
import { getDefaultVoiceInputSettings } from '../../shared/voiceInputData';

const h = vi.hoisted(() => ({
  owner: 'queue-edit-switch-owner',
  capabilities: {
    availableModels: [{ id: 'fixture-model', displayName: 'Fixture', contextWindow: 200000 }],
    permissionModes: [{ id: 'auto', displayName: 'Auto' }],
    effortLevels: [],
    hasFastMode: false,
  },
}));

vi.mock('@/contexts/AuthContext', async (original) => ({
  ...(await original<typeof import('@/contexts/AuthContext')>()),
  useAuth: () => ({
    dataOwnerId: h.owner,
    dataOwnerGeneration: getDataOwnerGeneration().generation,
  }),
}));
vi.mock('@/hooks/useAgentCapabilities', async (original) => ({
  ...(await original<typeof import('@/hooks/useAgentCapabilities')>()),
  useAgentCapabilities: () => ({ capabilities: h.capabilities, loading: false, error: null }),
}));
vi.mock('@/hooks/useProviders', async (original) => ({
  ...(await original<typeof import('@/hooks/useProviders')>()),
  useProviders: () => ({ providers: [], loading: false }),
}));
vi.mock('@/hooks/useDeviceProviders', async (original) => ({
  ...(await original<typeof import('@/hooks/useDeviceProviders')>()),
  useDeviceProviders: () => ({
    providers: [],
    loading: false,
    unsupported: false,
    error: null,
  }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (original) => ({
  ...(await original<typeof import('@/features/device-link/useDeviceLinkDeviceList')>()),
  useDeviceLinkDeviceList: () => [],
}));

const SESSION_A = 'session-queue-edit-a';
const SESSION_B = 'session-queue-edit-b';
const QUEUE_CLIENT_ID = 'queued-msg-1';
const ORIGINAL_TEXT = 'Delete old config';
const EDITED_TEXT = 'Back up first, then delete old config';

const originalAttachment: AttachedFile = {
  id: 'orig-img-1',
  name: 'orig.png',
  path: '/tmp/orig.png',
  ext: '.png',
  size: 128,
  category: 'image',
  mimeType: 'image/png',
  url: 'xdt-image://session-queue-edit-a/orig.png',
};

const addedAttachment: AttachedFile = {
  id: 'added-img-2',
  name: 'extra.png',
  path: '/tmp/extra.png',
  ext: '.png',
  size: 256,
  category: 'image',
  mimeType: 'image/png',
  url: 'xdt-image://session-queue-edit-a/extra.png',
};

function makeSession(id: string, title: string): Session {
  return {
    id,
    userId: h.owner,
    title,
    source: 'desktop',
    status: 'active',
    agentKind: 'cc',
    model: 'fixture-model',
    effort: 'medium',
    permissionMode: 'auto',
    workingDir: '/fixture',
    workspaceKind: 'project',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 200000,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    extraDirs: [],
    createdAt: '2026-12-11T00:00:00Z',
    updatedAt: '2026-12-11T00:00:00Z',
  };
}

function makeQueuedMessage(): QueuedMessage {
  return {
    clientId: QUEUE_CLIENT_ID,
    text: ORIGINAL_TEXT,
    persistedContent: JSON.stringify({ text: ORIGINAL_TEXT }),
    model: 'fixture-model',
    effort: 'medium',
    permissionMode: 'auto',
    workingDir: '/fixture',
    files: [{ ...originalAttachment }],
    chatMessage: {
      clientId: QUEUE_CLIENT_ID,
      role: 'user',
      content: ORIGINAL_TEXT,
      isStreaming: false,
      createdAt: '2026-12-11T00:00:00Z',
    },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: '/fixture',
      model: 'fixture-model',
    },
  };
}

function makeProjection(
  sessionId: string,
  pendingQueue: QueuedMessage[],
  queueEditLocks: string[] = [],
): AgentInputProjection {
  return {
    sessionId,
    turnInProgress: pendingQueue.length > 0,
    pendingQueue,
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks,
    queueAbortPending: false,
    error: null,
    recovery: null,
    errorRetryText: null,
    credentialSwitchWait: null,
  };
}

function bridge<T extends object>(target: T): T {
  return new Proxy(target, {
    get: (known, key) => {
      if (key in known) return known[key as keyof T];
      return typeof key === 'string' && /^on[A-Z]/.test(key) ? () => () => undefined : undefined;
    },
  });
}

type SessionPatchListener = Parameters<typeof window.electronAPI.localDb.sessionsPush.onPatched>[0];
const sessionPatchListeners = new Set<SessionPatchListener>();
let projections: Map<string, AgentInputProjection>;
let projectionListeners: Set<(projection: AgentInputProjection) => void>;
let setEditLockMock: ReturnType<typeof vi.fn>;
let updateContentMock: ReturnType<typeof vi.fn>;
let cleanupCachedImagesMock: ReturnType<typeof vi.fn>;
let navigateTo: (to: string) => void = () => undefined;

function emitProjection(next: AgentInputProjection): void {
  projections.set(next.sessionId, next);
  for (const listener of projectionListeners) listener(next);
}

function installBridge(): void {
  projections = new Map([
    [SESSION_A, makeProjection(SESSION_A, [makeQueuedMessage()])],
    [SESSION_B, makeProjection(SESSION_B, [])],
  ]);
  projectionListeners = new Set();
  setEditLockMock = vi.fn(async (sessionId: string, clientId: string, locked: boolean) => {
    const prev = projections.get(sessionId) ?? makeProjection(sessionId, []);
    const locks = new Set(prev.queueEditLocks);
    if (locked) locks.add(clientId);
    else locks.delete(clientId);
    const next = { ...prev, queueEditLocks: [...locks] };
    emitProjection(next);
    return next;
  });
  updateContentMock = vi.fn(async (sessionId: string, clientId: string, replacement: QueuedMessage) => {
    const prev = projections.get(sessionId) ?? makeProjection(sessionId, []);
    const nextQueue = prev.pendingQueue.map((item) =>
      item.clientId === clientId ? replacement : item,
    );
    const next = { ...prev, pendingQueue: nextQueue };
    emitProjection(next);
    return next;
  });
  cleanupCachedImagesMock = vi.fn(async () => undefined);

  const sessionA = makeSession(SESSION_A, 'Task A');
  const sessionB = makeSession(SESSION_B, 'Task B');
  const sessionsById = new Map([
    [SESSION_A, sessionA],
    [SESSION_B, sessionB],
  ]);

  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });

  vi.stubGlobal(
    'electronAPI',
    bridge({
      platform: 'darwin',
      cleanupCachedImages: cleanupCachedImagesMock,
      remoteSsh: bridge({ list: async () => ({ hosts: [] }) }),
      worktreeListAll: async () => [],
      worktreeDetectCwd: async () => ({ isGitRepo: false, isInsideWorktree: false }),
      modelGroups: bridge({ get: async () => ({ routes: [] }) }),
      binding: bridge({ resolveSession: async () => ({ attached: false }) }),
      learn: bridge({}),
      voiceInput: bridge({
        getDataSnapshot: () => ({ settings: getDefaultVoiceInputSettings('darwin') }),
        getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      }),
      ghosts: bridge({
        listSync: () => ({ ghosts: [] }),
        listPickerModels: async () => [],
        uiPrompts: async () => [],
      }),
      gitContext: bridge({ listAllPrRefs: async () => [], listPrRefs: async () => [] }),
      sidebarSettings: bridge({
        loadSnapshot: () => ({
          dataOwnerId: h.owner,
          ownerGeneration: getDataOwnerGeneration().generation,
          hiddenProjectKeys: [],
          pinnedOrder: [],
          pinnedOrderIsAuthoritative: false,
          hiddenMainViewGhostIds: [],
        }),
      }),
      deviceLink: bridge({
        getState: async () => ({ linkStatus: 'online', directDataDeviceIds: [], connectionIssue: null }),
        subscribe: async () => undefined,
        unsubscribe: async () => undefined,
      }),
      maker: bridge({
        agent: bridge({ getStatus: async () => ({ binaryReady: true, authReady: true }) }),
        listProviders: async () => ({ providers: [] }),
        listSideChats: async () => [],
        claudeOAuthStatus: async () => ({ authorized: true }),
        claudeSessionRouteGet: async () => null,
        listAvailableAgents: async () => ['cc'],
        getCapabilities: async () => h.capabilities,
        getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
        getGoalStatus: async () => null,
        getPendingInteractions: async () => [],
        listTurnChangeSets: async () => [],
        listDesktopCommands: async () => ({ success: true, commands: [] }),
        listAgentCommands: async () => ({ success: true, commands: [] }),
        listAgentSkills: async () => ({ success: true, skills: [] }),
        getSessionAgentSwitchIntent: async () => null,
        codexRuntimeRouteGet: async () => ({ authInjection: 'provider-oauth' }),
        auth: bridge({}),
        input: bridge({
          getProjection: async (sessionId: string) =>
            projections.get(sessionId) ?? makeProjection(sessionId, []),
          onProjectionChanged: (listener: (projection: AgentInputProjection) => void) => {
            projectionListeners.add(listener);
            return () => {
              projectionListeners.delete(listener);
            };
          },
          setEditLock: setEditLockMock,
          updateContent: updateContentMock,
        }),
        plugins: bridge({ getState: async () => ({ effectiveEnabled: false }) }),
        silentEncryptedRetryGet: async () => ({ enabled: false }),
        crossAgent: bridge({ detect: async () => ({ items: [] }) }),
      }),
      localDb: bridge({
        sessions: bridge({
          list: async () => [sessionA, sessionB],
          get: async (id: string) => sessionsById.get(id) ?? null,
          errorTailPending: async () => [],
        }),
        sessionsPush: bridge({
          onPatched: (listener: SessionPatchListener) => {
            sessionPatchListeners.add(listener);
            return () => {
              sessionPatchListeners.delete(listener);
            };
          },
        }),
        subagentRuns: bridge({ list: async () => ({ runs: [] }) }),
        messages: bridge({ list: async () => [] }),
        recentWorkdirs: bridge({ list: async () => [] }),
        projectAliases: bridge({ list: async () => [] }),
        orcaWorkflows: bridge({
          listWorkersByLead: async () => [],
          getByLeadSession: async () => null,
        }),
      }),
    }),
  );
}

function NavigatorBridge() {
  const navigate = useNavigate();
  navigateTo = (to: string) => {
    navigate(to);
  };
  return null;
}

function renderApp(initialPath = `/cc-agent/${SESSION_A}`) {
  return render(
    <ConfirmDialogProvider>
      <WorktreeProvider>
        <PrRefsProvider>
          <Tooltip.Provider>
            <FeatureSidebarSlotProvider isCollapsed={false}>
              <MemoryRouter initialEntries={[initialPath]}>
                <NavigatorBridge />
                <Routes>
                  <Route
                    path="/cc-agent/:sessionId"
                    element={<CCAgentSessionView navigationMode="route-owner" />}
                  />
                  <Route path="/settings" element={<div data-testid="settings-page">Settings</div>} />
                </Routes>
              </MemoryRouter>
            </FeatureSidebarSlotProvider>
          </Tooltip.Provider>
        </PrRefsProvider>
      </WorktreeProvider>
    </ConfirmDialogProvider>,
  );
}

async function openQueuedEditAndModifyDraft(): Promise<string> {
  await waitFor(() => {
    expect(document.querySelector('[contenteditable="true"]')).toBeTruthy();
    expect(screen.getByText(ORIGINAL_TEXT)).toBeTruthy();
  });

  const queuedTrigger = await screen.findByRole('button', { name: /Queued/i });
  fireEvent.pointerDown(queuedTrigger, { button: 0, ctrlKey: false });
  fireEvent.click(queuedTrigger);

  const editItem = await screen.findByRole('menuitem', { name: /^Edit$/i });
  fireEvent.click(editItem);

  const editDraftKey = queueComposerEditDraftKey(SESSION_A, QUEUE_CLIENT_ID);
  await waitFor(() => {
    expect(setEditLockMock).toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, true);
    expect(screen.getByText(/Editing in the input box below/i)).toBeTruthy();
  });

  act(() => {
    const existing = getDraft(editDraftKey);
    saveDraft(editDraftKey, {
      text: plainTextToTiptapDoc(EDITED_TEXT),
      attachments: [...(existing?.attachments ?? [originalAttachment]), addedAttachment],
      quotes: [],
      browserComments: [],
    });
  });

  await waitFor(() => {
    const editor = document.querySelector('[contenteditable="true"]');
    expect(editor?.textContent).toContain(EDITED_TEXT);
  });

  return editDraftKey;
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  setDataOwnerGeneration(h.owner);
  setComposerDraftOwner(h.owner);
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  makerChatStore.purgeSession(SESSION_A);
  makerChatStore.purgeSession(SESSION_B);
  installBridge();
});

afterEach(() => {
  act(() => {
    window.dispatchEvent(new Event('pagehide'));
  });
  cleanup();
  makerChatStore.purgeSession(SESSION_A);
  makerChatStore.purgeSession(SESSION_B);
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  setDataOwnerGeneration(null);
  setComposerDraftOwner(null);
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('queued message edit persistence across task switches', () => {
  it('keeps edited draft, newly added attachments, and edit lock across switching tasks and returning', async () => {
    renderApp();
    const editDraftKey = await openQueuedEditAndModifyDraft();

    act(() => {
      navigateTo(`/cc-agent/${SESSION_B}`);
    });

    await waitFor(() => {
      expect(document.querySelector(`[data-plugin-ui-task="${SESSION_B}"]`)).toBeTruthy();
    });

    expect(setEditLockMock).not.toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
    expect(cleanupCachedImagesMock).not.toHaveBeenCalled();
    expect(getDraft(editDraftKey)?.attachments.map((file) => file.id)).toEqual([
      originalAttachment.id,
      addedAttachment.id,
    ]);

    act(() => {
      navigateTo(`/cc-agent/${SESSION_A}`);
    });

    await waitFor(() => {
      expect(screen.getByText(/Editing in the input box below/i)).toBeTruthy();
      const editor = document.querySelector('[contenteditable="true"]');
      expect(editor?.textContent).toContain(EDITED_TEXT);
    });
    expect(getDraft(editDraftKey)?.attachments.map((file) => file.id)).toEqual([
      originalAttachment.id,
      addedAttachment.id,
    ]);

    const cancelButton = await screen.findByRole('button', { name: /Cancel/i });
    fireEvent.click(cancelButton);

    await waitFor(() => {
      expect(setEditLockMock).toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
      expect(screen.queryByText(/Editing in the input box below/i)).toBeNull();
    });
    expect(getDraft(editDraftKey)).toBeUndefined();
    expect(cleanupCachedImagesMock).toHaveBeenCalledWith([addedAttachment.url]);
  });

  it('keeps edited draft and edit lock when unmounting session view and returning later', async () => {
    renderApp();
    const editDraftKey = await openQueuedEditAndModifyDraft();

    act(() => {
      navigateTo('/settings');
    });
    await screen.findByTestId('settings-page');

    expect(setEditLockMock).not.toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
    expect(getDraft(editDraftKey)?.attachments.map((file) => file.id)).toEqual([
      originalAttachment.id,
      addedAttachment.id,
    ]);

    act(() => {
      navigateTo(`/cc-agent/${SESSION_A}`);
    });

    await waitFor(() => {
      expect(screen.getByText(/Editing in the input box below/i)).toBeTruthy();
      const editor = document.querySelector('[contenteditable="true"]');
      expect(editor?.textContent).toContain(EDITED_TEXT);
    });
  });

  it('releases the held edit lock and cleans up added attachments when the paused session is purged', async () => {
    renderApp();
    const editDraftKey = await openQueuedEditAndModifyDraft();

    act(() => {
      navigateTo(`/cc-agent/${SESSION_B}`);
    });
    await waitFor(() => {
      expect(document.querySelector(`[data-plugin-ui-task="${SESSION_B}"]`)).toBeTruthy();
    });
    expect(setEditLockMock).not.toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
    expect(cleanupCachedImagesMock).not.toHaveBeenCalled();

    act(() => {
      makerChatStore.purgeSession(SESSION_A);
    });

    expect(setEditLockMock).toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
    expect(getDraft(editDraftKey)).toBeUndefined();
    expect(cleanupCachedImagesMock).toHaveBeenCalledWith([addedAttachment.url]);
  });

  it('clears paused queue edit when the queued message is removed while viewing another task', async () => {
    renderApp();
    const editDraftKey = await openQueuedEditAndModifyDraft();

    act(() => {
      navigateTo(`/cc-agent/${SESSION_B}`);
    });
    await waitFor(() => {
      expect(document.querySelector(`[data-plugin-ui-task="${SESSION_B}"]`)).toBeTruthy();
    });
    expect(setEditLockMock).not.toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
    expect(cleanupCachedImagesMock).not.toHaveBeenCalled();

    act(() => {
      const removed = makeProjection(SESSION_A, [], []);
      emitProjection(removed);
      makerChatStore.__applyInputProjectionForTest(removed);
    });

    expect(getDraft(editDraftKey)).toBeUndefined();
    expect(cleanupCachedImagesMock).toHaveBeenCalledWith([addedAttachment.url]);
  });

  it('releases held edit locks on pagehide so closing or reloading a window never leaves a queue item stuck', async () => {
    renderApp();
    const editDraftKey = await openQueuedEditAndModifyDraft();

    act(() => {
      navigateTo(`/cc-agent/${SESSION_B}`);
    });
    await waitFor(() => {
      expect(document.querySelector(`[data-plugin-ui-task="${SESSION_B}"]`)).toBeTruthy();
    });
    expect(setEditLockMock).not.toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
    expect(cleanupCachedImagesMock).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });

    expect(setEditLockMock).toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
    expect(getDraft(editDraftKey)).toBeUndefined();
    expect(cleanupCachedImagesMock).toHaveBeenCalledWith([addedAttachment.url]);
  });

  it('saves the preserved edit and unlocks the queued item after switching away and returning', async () => {
    renderApp();
    const editDraftKey = await openQueuedEditAndModifyDraft();

    act(() => {
      navigateTo(`/cc-agent/${SESSION_B}`);
    });
    await waitFor(() => {
      expect(document.querySelector(`[data-plugin-ui-task="${SESSION_B}"]`)).toBeTruthy();
    });
    expect(setEditLockMock).not.toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);

    act(() => {
      navigateTo(`/cc-agent/${SESSION_A}`);
    });
    await waitFor(() => {
      expect(document.querySelector(`[data-plugin-ui-task="${SESSION_A}"]`)).toBeTruthy();
      expect(document.querySelector('[contenteditable="true"]')?.textContent).toContain(EDITED_TEXT);
    });

    const saveButton = await screen.findByRole('button', { name: /Save/i });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(updateContentMock).toHaveBeenCalledWith(
        SESSION_A,
        QUEUE_CLIENT_ID,
        expect.objectContaining({
          text: EDITED_TEXT,
        }),
      );
      expect(setEditLockMock).toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
    });
    expect(getDraftPresence(editDraftKey)).toBe(false);
    expect(screen.queryByText(/Editing in the input box below/i)).toBeNull();
  });

  it('keeps an idle paused queue edit out of LRU eviction so returning after visiting many tasks does not cancel it', async () => {
    renderApp();
    const editDraftKey = await openQueuedEditAndModifyDraft();

    act(() => {
      const idleLocked = {
        ...makeProjection(SESSION_A, [makeQueuedMessage()], [QUEUE_CLIENT_ID]),
        turnInProgress: false,
      };
      emitProjection(idleLocked);
      makerChatStore.__applyInputProjectionForTest(idleLocked);
    });

    act(() => {
      navigateTo(`/cc-agent/${SESSION_B}`);
    });
    await waitFor(() => {
      expect(document.querySelector(`[data-plugin-ui-task="${SESSION_B}"]`)).toBeTruthy();
    });

    for (let i = 0; i < 25; i += 1) {
      const fillerId = `session-lru-filler-${i}`;
      act(() => {
        makerChatStore.getSnapshot(fillerId);
      });
    }

    act(() => {
      navigateTo(`/cc-agent/${SESSION_A}`);
    });

    await waitFor(() => {
      expect(document.querySelector(`[data-plugin-ui-task="${SESSION_A}"]`)).toBeTruthy();
      expect(screen.getByText(/Editing in the input box below/i)).toBeTruthy();
      expect(document.querySelector('[contenteditable="true"]')?.textContent).toContain(EDITED_TEXT);
    });

    expect(setEditLockMock).not.toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
    expect(cleanupCachedImagesMock).not.toHaveBeenCalled();
    expect(getDraft(editDraftKey)?.attachments.map((file) => file.id)).toEqual([
      originalAttachment.id,
      addedAttachment.id,
    ]);

    for (let i = 0; i < 25; i += 1) {
      makerChatStore.purgeSession(`session-lru-filler-${i}`);
    }
  });

  it('keeps the resumed composer locked while an edit save is still pending after switching away and returning', async () => {
    renderApp();
    const editDraftKey = await openQueuedEditAndModifyDraft();

    let resolveSave!: (value: AgentInputProjection) => void;
    updateContentMock.mockImplementationOnce(
      (sessionId: string, clientId: string, replacement: QueuedMessage) =>
        new Promise<AgentInputProjection>((resolve) => {
          resolveSave = (next) => resolve(next);
          const prev = projections.get(sessionId) ?? makeProjection(sessionId, []);
          const nextQueue = prev.pendingQueue.map((item) =>
            item.clientId === clientId ? replacement : item,
          );
          const next = { ...prev, pendingQueue: nextQueue };
          projections.set(sessionId, next);
        }),
    );

    const saveButton = await screen.findByRole('button', { name: /Save/i });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(updateContentMock).toHaveBeenCalledTimes(1);
    });

    act(() => {
      navigateTo('/settings');
    });
    await screen.findByTestId('settings-page');

    act(() => {
      navigateTo(`/cc-agent/${SESSION_A}`);
    });
    await waitFor(() => {
      expect(document.querySelector(`[data-plugin-ui-task="${SESSION_A}"]`)).toBeTruthy();
      expect(screen.getByText(/Editing in the input box below/i)).toBeTruthy();
    });

    const lockedEditor = document.querySelector('[contenteditable]');
    expect(lockedEditor?.getAttribute('contenteditable')).toBe('false');
    expect((await screen.findByRole('button', { name: /Cancel/i })).hasAttribute('disabled')).toBe(true);
    expect((await screen.findByRole('button', { name: /Save/i })).hasAttribute('disabled')).toBe(true);

    act(() => {
      const next = projections.get(SESSION_A)!;
      emitProjection(next);
      resolveSave(next);
    });

    await waitFor(() => {
      expect(setEditLockMock).toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
      expect(screen.queryByText(/Editing in the input box below/i)).toBeNull();
    });
    expect(getDraftPresence(editDraftKey)).toBe(false);
  });

  it('clears a parked local queue edit and releases its lock when an archive patch arrives from another window or device', async () => {
    makerChatStore.__teardownGlobalListeners();
    makerChatStore.initGlobalListeners();
    try {
      renderApp();
      const editDraftKey = await openQueuedEditAndModifyDraft();

      act(() => {
        navigateTo(`/cc-agent/${SESSION_B}`);
      });
      await waitFor(() => {
        expect(document.querySelector(`[data-plugin-ui-task="${SESSION_B}"]`)).toBeTruthy();
      });
      expect(setEditLockMock).not.toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
      expect(cleanupCachedImagesMock).not.toHaveBeenCalled();
      expect(sessionPatchListeners.size).toBeGreaterThan(0);

      act(() => {
        for (const listener of sessionPatchListeners) {
          listener({ sessionId: SESSION_A, patch: { status: 'archived' } });
        }
      });

      expect(setEditLockMock).toHaveBeenCalledWith(SESSION_A, QUEUE_CLIENT_ID, false);
      expect(getDraft(editDraftKey)).toBeUndefined();
      expect(cleanupCachedImagesMock).toHaveBeenCalledWith([addedAttachment.url]);
    } finally {
      makerChatStore.__teardownGlobalListeners();
      sessionPatchListeners.clear();
    }
  });
});
