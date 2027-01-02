// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { FeatureSidebarSlotProvider } from '@/features/feature-context';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { clearDraft, getDraft, plainTextToTiptapDoc, saveDraft, setComposerDraftOwner } from '@/lib/composerDraftStore';
import { queueComposerEditDraftKey } from '@/lib/queueComposerEdit';
import { makerChatStore, type QueuedMessage } from '@/lib/makerChatStore';
import type { Session } from '@/lib/ccAgent.types';
import i18n from '@/i18n';
import type { AgentInputProjection } from '../../shared/agentInputQueue';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '../../shared/interruptedTurn';
import { getDefaultVoiceInputSettings } from '../../shared/voiceInputData';

const h = vi.hoisted(() => ({
  owner: 'queue-arrow-up-owner',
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

const SESSION_A = 'session-arrow-up-a';
const TASK_READY_TIMEOUT_MS = 4_000;

function makeSession(id: string, title: string, patch: Partial<Session> = {}): Session {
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
    ...patch,
  };
}

function makeQueued(clientId: string, text: string, patch: Partial<QueuedMessage> = {}): QueuedMessage {
  return {
    clientId,
    text,
    persistedContent: JSON.stringify({ text }),
    model: 'fixture-model',
    effort: 'medium',
    permissionMode: 'auto',
    workingDir: '/fixture',
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      isStreaming: false,
      createdAt: '2026-12-11T00:00:00Z',
    },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: '/fixture',
      model: 'fixture-model',
    },
    ...patch,
  };
}

function makeProjection(
  sessionId: string,
  pendingQueue: QueuedMessage[],
  patch: Partial<AgentInputProjection> = {},
): AgentInputProjection {
  return {
    sessionId,
    turnInProgress: pendingQueue.length > 0,
    pendingQueue,
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    recovery: null,
    errorRetryText: null,
    credentialSwitchWait: null,
    ...patch,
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

let projections: Map<string, AgentInputProjection>;
let projectionListeners: Set<(projection: AgentInputProjection) => void>;
let sessionsById: Map<string, Session>;
let messagesBySession: Map<string, Array<{
  id: string;
  sessionId: string;
  clientId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}>>;
let setEditLockMock: ReturnType<typeof vi.fn>;
let updateContentMock: ReturnType<typeof vi.fn>;

function emitProjection(next: AgentInputProjection): void {
  projections.set(next.sessionId, next);
  for (const listener of projectionListeners) listener(next);
}

function installBridge(): void {
  projections = new Map([
    [SESSION_A, makeProjection(SESSION_A, [])],
  ]);
  projectionListeners = new Set();
  sessionsById = new Map([
    [SESSION_A, makeSession(SESSION_A, 'Task A')],
  ]);
  messagesBySession = new Map();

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
    const nextQueue = prev.pendingQueue.map((item) => (item.clientId === clientId ? replacement : item));
    const next = { ...prev, pendingQueue: nextQueue };
    emitProjection(next);
    return next;
  });

  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });

  vi.stubGlobal(
    'electronAPI',
    bridge({
      platform: 'darwin',
      cleanupCachedImages: async () => undefined,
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
          list: async () => [...sessionsById.values()],
          get: async (id: string) => sessionsById.get(id) ?? null,
          errorTailPending: async () => [],
        }),
        sessionsPush: bridge({}),
        subagentRuns: bridge({ list: async () => ({ runs: [] }) }),
        messages: bridge({
          list: async (sessionId: string) => messagesBySession.get(sessionId) ?? [],
        }),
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

function renderSession(sessionId = SESSION_A, props: Partial<Parameters<typeof CCAgentSessionView>[0]> = {}) {
  return render(
    <ConfirmDialogProvider>
      <WorktreeProvider>
        <PrRefsProvider>
          <Tooltip.Provider>
            <FeatureSidebarSlotProvider isCollapsed={false}>
              <MemoryRouter initialEntries={[`/cc-agent/${sessionId}`]}>
                <Routes>
                  <Route
                    path="/cc-agent/:sessionId"
                    element={<CCAgentSessionView navigationMode="route-owner" {...props} />}
                  />
                </Routes>
              </MemoryRouter>
            </FeatureSidebarSlotProvider>
          </Tooltip.Provider>
        </PrRefsProvider>
      </WorktreeProvider>
    </ConfirmDialogProvider>,
  );
}

function getReadyEditor(
  queuedOrSentText: string,
  pane: HTMLElement = document.body,
  editorSelector = '[contenteditable="true"]',
): Element {
  const editor = pane.querySelector(editorSelector);
  expect(editor).toBeTruthy();
  expect(within(pane).getByText(queuedOrSentText)).toBeTruthy();
  return editor!;
}

function waitForTaskReady(...target: Parameters<typeof getReadyEditor>): Promise<Element> {
  return waitFor(() => getReadyEditor(...target), { timeout: TASK_READY_TIMEOUT_MS });
}

function pressArrowUp(editor: Element): void {
  act(() => {
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
  });
}

async function editFromMenu(clientId: string): Promise<void> {
  const row = document.querySelector(`[data-pending-queue-message="${clientId}"]`) as HTMLElement;
  const trigger = within(row).getByRole('button', { name: /Queued/i });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('menuitem', { name: /^Edit$/i }));
}

function pressEscape(editor: Element): void {
  act(() => {
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  setDataOwnerGeneration(h.owner);
  setComposerDraftOwner(h.owner);
  clearDraft(SESSION_A);
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  makerChatStore.purgeSession(SESSION_A);
  installBridge();
});

afterEach(() => {
  act(() => {
    window.dispatchEvent(new Event('pagehide'));
  });
  cleanup();
  clearDraft(SESSION_A);
  makerChatStore.purgeSession(SESSION_A);
  vi.unstubAllGlobals();
});

describe('CCAgentSessionView queued message edit', () => {
  function queueEditableMessagesBeforeNonEditableOnes(): void {
    const q1 = makeQueued('q-1', 'First queued');
    const q2 = makeQueued('q-2', 'Second queued');
    const pluginTrailing = makeQueued('q-plugin', 'Plugin alert', {
      sourcePlugin: { pluginId: 'ext-1', name: 'Ext' },
    });
    const sysTrailing = makeQueued('q-sys', CONTINUE_AFTER_APP_EXIT_PROMPT);
    projections.set(SESSION_A, makeProjection(SESSION_A, [q1, q2, pluginTrailing, sysTrailing]));
    messagesBySession.set(SESSION_A, [
      {
        id: 'm-1',
        sessionId: SESSION_A,
        clientId: 'hist-1',
        role: 'user',
        content: 'Earlier sent prompt',
        createdAt: '2026-12-11T00:00:00Z',
      },
    ]);
  }

  it('opens a queued message from its menu, keeps it on ArrowUp, and restores the composer on Escape', async () => {
    queueEditableMessagesBeforeNonEditableOnes();
    renderSession(SESSION_A);
    const editor = await waitForTaskReady('Second queued');

    await editFromMenu('q-2');
    await waitFor(() => {
      expect(setEditLockMock).toHaveBeenCalledWith(SESSION_A, 'q-2', true);
      expect(editor.textContent).toContain('Second queued');
    });

    pressArrowUp(editor);
    expect(setEditLockMock).toHaveBeenCalledTimes(1);
    expect(editor.textContent).toContain('Second queued');

    pressEscape(editor);
    await waitFor(() => {
      expect(setEditLockMock).toHaveBeenCalledWith(SESSION_A, 'q-2', false);
      expect(editor.textContent).toBe('');
    });
  });

  it('browses sent history on ArrowUp even when a queued message is editable', async () => {
    queueEditableMessagesBeforeNonEditableOnes();
    renderSession(SESSION_A);
    const editor = await waitForTaskReady('Earlier sent prompt');

    pressArrowUp(editor);
    await waitFor(() => expect(editor.textContent).toContain('Earlier sent prompt'));
    expect(setEditLockMock).not.toHaveBeenCalled();
  });

  it('saves an edited queued message and restores the empty composer', async () => {
    const q1 = makeQueued('q-save', 'Before edit');
    projections.set(SESSION_A, makeProjection(SESSION_A, [q1]));

    renderSession(SESSION_A);
    const editor = await waitForTaskReady('Before edit');

    await editFromMenu('q-save');
    await waitFor(() => {
      expect(setEditLockMock).toHaveBeenCalledWith(SESSION_A, 'q-save', true);
      expect(editor.textContent).toContain('Before edit');
    });

    const editDraftKey = queueComposerEditDraftKey(SESSION_A, 'q-save');
    act(() => {
      const existing = getDraft(editDraftKey);
      saveDraft(editDraftKey, {
        text: plainTextToTiptapDoc('After edit'),
        attachments: existing?.attachments ?? [],
        quotes: [],
        browserComments: [],
      });
    });
    await waitFor(() => {
      expect(editor.textContent).toContain('After edit');
    });

    const saveButton = screen.getByRole('button', { name: /Save edit/i });
    fireEvent.click(saveButton);
    await waitFor(() => {
      expect(updateContentMock).toHaveBeenCalledWith(
        SESSION_A,
        'q-save',
        expect.objectContaining({ text: 'After edit' }),
      );
      expect(setEditLockMock).toHaveBeenLastCalledWith(SESSION_A, 'q-save', false);
      expect(editor.textContent).toBe('');
    });
  });
});
