// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { BotStartedTasksFooter } from '@/components/chat/BotStartedTasks';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { hydrateDmThreadTabState } from '@/features/bots/botGroupSidebarSession';
import { LocaleProvider } from '@/hooks/useLocale';
import { WallpaperSettingsProvider } from '@/hooks/useWallpaperSettings';
import { makerChatStore } from '@/lib/makerChatStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { DmThreadTabBody } from '../plugins/dm-thread/DmThreadTabBody';
import { GroupThreadTabBody } from '../plugins/group-thread/GroupThreadTabBody';
import { mergeSidebarWindowBack } from '../lib/mergeSidebarWindowBack';
import { _resetStore, ensureHydrated, getBucket } from '../store';
import { TabBodyErrorBoundary } from '../TabBodyErrorBoundary';

const ipc = vi.hoisted(() => ({ expose: vi.fn(), invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn(), sendSync: vi.fn() }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: ipc.expose },
  ipcRenderer: ipc,
  webUtils: {},
}));
vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ mode: 'local', dataOwnerId: 'fixture', dataOwnerGeneration: 1 }),
}));

const createdAt = '2026-12-01T00:00:00Z';
const root = { id: 'root', clientId: 'root', sessionId: 'dm', role: 'user', content: 'Topic question', createdAt };
const reply = { ...root, id: 'answer', clientId: 'answer', sessionId: 'thread', content: 'Existing reply' };
const session = {
  id: 'thread', title: 'Topic', source: 'bot', status: 'active', imAttached: false, workingDir: null,
  model: 'fixture', agentKind: 'codex', permissionMode: 'default', createdAt, updatedAt: createdAt,
};
const tab = { id: 'topic-tab', kind: 'dm-thread', state: {
  botId: 'bot', rootClientId: 'root', rootSessionId: 'dm', threadSessionId: 'thread',
} };
const groupRoot = {
  id: 'root', sequence: 1, kind: 'message', authorKind: 'user', authorName: 'Member', content: 'Group question',
  mentions: { all: false, botIds: [] }, files: [], attachments: [], createdAt: Date.parse(createdAt),
};
const responses: Record<string, unknown> = {
  'local-db:right-sidebar-tabs:list': { tabs: [tab], activeTabId: tab.id, persistable: true },
  'maker:bot-group:get': { ok: true, group: {
    id: 'g', name: 'Group', members: [], messages: [groupRoot], threads: [], round: { status: 'idle', speakers: [] }, serverBacked: true,
  } },
  'maker:chat-server:thread': { ok: true, root: groupRoot, hasMore: false,
    replies: [{ ...groupRoot, id: 'reply', sequence: 2, threadRootId: 'root', content: 'Group reply' }] },
  'maker:chat-server:mask': { ok: true, masked: false },
  'maker:chat-server:mentions': { ok: true, mentions: [] },
  'model-access:get-status': { state: 'idle', source: null, endpoint: null, accountTier: null },
  'provider-share:command': [],
  'provider-share:read-received-notes': [],
  'local-db:sessions:get': session,
  'local-db:sessions:list': [],
  'local-db:bots:list': [{ id: 'bot', name: 'Companion', sessions: [] }],
  'local-db:bots:dm-thread:list': [{ rootClientId: 'root', replyCount: 1, sessionId: 'thread' }],
  'local-db:messages:around-client-id': [root],
  'local-db:messages:list': [reply],
  'local-db:messages:view': {
    version: 1, items: [{ key: 'answer', type: 'messages', messages: [reply] }], nextCursor: null, hasMore: false,
  },
  'local-db:subagent-runs:list': { runs: [] },
  'maker:session-background-activity': { active: false },
  'maker:session-background-tasks:list': [],
  'maker:get-pending-interactions': [],
  'maker:list-available-agents': ['codex'],
  'maker:get-capabilities': { availableModels: [], effortLevels: [], permissionModes: [], hasFastMode: false },
  'maker:input:get-projection': { sessionId: 'thread', pendingQueue: [], steeringQueueClientIds: [], queueEditLocks: [], queueInteractionLocks: [] },
};

afterEach(() => {
  cleanup();
  _resetStore();
  history.replaceState(null, '', '/');
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let sidebar: Window['electronAPI'];
beforeAll(async () => {
  await import('../../../../preload/sidebarWindowPreload');
  sidebar = ipc.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  ipc.on.mock.calls.find(([channel]) => channel === 'window-hidden-change')![1]({}, false);
});

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('CSS', { escape: (value: string) => value, supports: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
  ipc.invoke.mockImplementation(async (channel: string) => responses[channel] ?? null);
  vi.stubGlobal('electronAPI', sidebar);
  setDataOwnerGeneration('fixture', 1);
});

const detachedUrl = '/?sidebarWindow=1&sidebarTabWindow=1';
const t = ((key: string) => key) as TFunction;
const subscribe = () => () => {};
const ctx = { sessionId: 'dm', tabId: tab.id, workdir: '', remoteHostId: null, patchState: vi.fn(),
  onVisibilityChange: vi.fn(), setCloseInterceptor: subscribe };

it('loads the group root, replies and composer directly through the sidebar preload', async () => {
  history.replaceState(null, '', detachedUrl);
  const view = render(<ConfirmDialogProvider><Tooltip.Provider>
    <TabBodyErrorBoundary tabId={ctx.tabId} tabKind="group-thread" t={t}>
      <GroupThreadTabBody ctx={{ ...ctx, sessionId: 'bot-group:g' }} state={{ groupId: 'g', rootId: 'root' }} />
    </TabBodyErrorBoundary>
  </Tooltip.Provider></ConfirmDialogProvider>);
  await view.findByText('Group reply');
  expect(view.container.textContent).toContain('Group question');
  expect(view.container.querySelector('textarea:enabled, [contenteditable="true"]')).not.toBeNull();
});

it('keeps the companion thread and its editor across detach and merge with the actual sidebar preload', async () => {
  const uiPrompts = vi.fn(async () => []);
  const main = {
    ...sidebar, worktreeListAll: async () => [], onUsageSessionSpendChanged: subscribe,
    voiceInput: { onGlobalShortcutTrigger: subscribe, onEvent: subscribe },
    binding: { onChanged: subscribe, resolveSession: async () => ({ attached: false }) },
    modelGroups: { get: async () => ({ routes: [] }) },
    learn: { onEvent: subscribe, listRuns: async () => ({ ready: true, runs: [] }) },
    ghosts: { ...sidebar.ghosts, uiPrompts },
    localDb: { ...sidebar.localDb, sessions: { ...sidebar.localDb.sessions, errorTailPending: async () => [] } },
    maker: {
      ...sidebar.maker, getGoalStatus: async () => null, onGoalStatusChanged: subscribe,
      listTurnChangeSets: async () => [], silentEncryptedRetryGet: async () => ({ enabled: false }),
      getSessionAgentSwitchIntent: async () => null, onSessionBackgroundActivityChanged: subscribe,
      onDesktopCommandTriggered: subscribe, onPiPackagesChanged: subscribe,
      onSessionCredentialSwitchApplied: subscribe, onSessionCredentialSwitchFailed: subscribe,
    },
  };
  for (const stage of ['original', 'detached', 'merged']) {
    _resetStore();
    const detached = stage === 'detached';
    history.replaceState(null, '', detached ? detachedUrl : '/');
    vi.stubGlobal('electronAPI', detached ? sidebar : main);
    uiPrompts.mockClear();
    await ensureHydrated(ctx.sessionId);
    const { state } = getBucket(ctx.sessionId).tabs.find(candidate => candidate.id === ctx.tabId)!;
    const topic = (
      <TabBodyErrorBoundary tabId={ctx.tabId} tabKind={tab.kind} t={t}>
        <DmThreadTabBody state={hydrateDmThreadTabState(state)} ctx={ctx} />
      </TabBodyErrorBoundary>
    );
    const view = render(<LocaleProvider><ConfirmDialogProvider><Tooltip.Provider><WallpaperSettingsProvider desktopBackground={false}>
      {detached ? topic : <MemoryRouter><WorktreeProvider>{topic}</WorktreeProvider></MemoryRouter>}
    </WallpaperSettingsProvider></Tooltip.Provider></ConfirmDialogProvider></LocaleProvider>);
    await act(() => vi.dynamicImportSettled());
    await waitFor(() => {
      expect(view.container.textContent, stage).not.toContain('rightSidebar.panelError.title');
      expect(view.container.textContent, stage).toContain('Topic question');
      expect(view.container.textContent, stage).toContain('Existing reply');
      expect(view.container.querySelector('[contenteditable="true"]'), stage).not.toBeNull();
    });
    expect(uiPrompts.mock.calls.length > 0).toBe(!detached);
    if (detached) {
      await mergeSidebarWindowBack(ctx.sessionId, ctx.tabId);
      expect(ipc.invoke).toHaveBeenCalledWith('sidebar-tab-window:merge-back', { tabId: ctx.tabId, snapshot: null });
    }
    view.unmount();
  }
});

it('renders a persisted Codex error banner in a detached companion thread without crashing the panel', async () => {
  const persistedError = {
    ...reply,
    id: 'err-1',
    clientId: 'err-1',
    role: 'error',
    content: 'Request failed with upstream error',
  };
  const overrides: Record<string, unknown> = {
    'local-db:messages:list': [reply, persistedError],
    'local-db:messages:view': {
      version: 1,
      items: [{ key: 'answer', type: 'messages', messages: [reply, persistedError] }],
      nextCursor: null,
      hasMore: false,
    },
    'maker:codex-runtime-route:get': { authInjection: 'oauth-bearer' },
  };
  ipc.invoke.mockImplementation(async (channel: string) => (
    channel in overrides ? overrides[channel] : (responses[channel] ?? null)
  ));
  history.replaceState(null, '', detachedUrl);
  await ensureHydrated(ctx.sessionId);
  const { state } = getBucket(ctx.sessionId).tabs.find(candidate => candidate.id === ctx.tabId)!;
  const view = render(
    <LocaleProvider><ConfirmDialogProvider><Tooltip.Provider><WallpaperSettingsProvider desktopBackground={false}>
      <TabBodyErrorBoundary tabId={ctx.tabId} tabKind={tab.kind} t={t}>
        <DmThreadTabBody state={hydrateDmThreadTabState(state)} ctx={ctx} />
      </TabBodyErrorBoundary>
    </WallpaperSettingsProvider></Tooltip.Provider></ConfirmDialogProvider></LocaleProvider>,
  );
  await act(() => vi.dynamicImportSettled());
  await waitFor(() => {
    expect(view.container.textContent).not.toContain('rightSidebar.panelError.title');
    expect(view.container.textContent).toContain('Existing reply');
    expect(view.container.textContent).toContain('Could not complete the reply');
    expect(view.container.querySelector('[contenteditable="true"]')).not.toBeNull();
  });
  expect(ipc.invoke).toHaveBeenCalledWith('maker:codex-runtime-route:get');
  const routeCallsBefore = ipc.invoke.mock.calls.filter(([channel]) => channel === 'maker:codex-runtime-route:get').length;
  const authListener = ipc.on.mock.calls.findLast(([channel]) => channel === 'maker:auth:state-changed')?.[1];
  const routeListener = ipc.on.mock.calls.findLast(([channel]) => channel === 'maker:codex-runtime-route-changed')?.[1];
  expect(authListener).toBeTypeOf('function');
  expect(routeListener).toBeTypeOf('function');
  await act(async () => {
    routeListener?.({}, { authInjection: 'env-key' });
    authListener?.({}, { agentKind: 'codex', authenticated: true });
  });
  await waitFor(() => {
    const routeCallsAfter = ipc.invoke.mock.calls.filter(([channel]) => channel === 'maker:codex-runtime-route:get').length;
    expect(routeCallsAfter).toBeGreaterThan(routeCallsBefore);
  });
  view.unmount();
});

it('shows an already-running linked task as running after syncing active turns through sidebarWindowPreload', async () => {
  const childSessionId = 'delegated-running-task';
  const childRecord = {
    ...session,
    id: childSessionId,
    title: 'Delegated job',
    source: 'desktop',
  };
  history.replaceState(null, '', detachedUrl);
  ipc.invoke.mockImplementation(async (channel: string) => {
    if (channel === 'local-db:sessions:list') return [childRecord];
    if (channel === 'maker:list-active') {
      return [{ sessionId: childSessionId, agentKind: 'claude-code', workDir: '/tmp', capabilities: {}, isTurnRunning: true }];
    }
    return responses[channel] ?? null;
  });
  sessionsStore.reset();
  await sessionsStore.ensureByFilter('active', { fresh: true });
  makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry: false, ownsRemoteListCache: false });
  makerChatStore.syncActiveTurnsFromMain();

  const view = render(
    <MemoryRouter>
      <BotStartedTasksFooter
        tasks={[{ sessionId: childSessionId, title: 'Delegated job', created: true }]}
        hostSessionId="thread"
      />
    </MemoryRouter>,
  );
  try {
    await waitFor(() => {
      const badge = view.getByTestId('bot-started-task-status');
      expect(badge.getAttribute('data-status')).toBe('running');
    });

    const makerEventListener = ipc.on.mock.calls.findLast(([channel]) => channel === 'maker:event')?.[1] as
      | ((_event: unknown, payload: unknown, ownerStamp?: unknown) => void)
      | undefined;
    expect(makerEventListener).toBeTypeOf('function');
    act(() => {
      makerEventListener?.({}, {
        sessionId: childSessionId,
        event: { type: 'status', data: { status: 'Idle', isRunning: false } },
      }, { dataOwnerId: 'fixture', ownerGeneration: 1 });
    });
    await waitFor(() => {
      const badge = view.getByTestId('bot-started-task-status');
      expect(badge.getAttribute('data-status')).toBe('idle');
    });
  } finally {
    view.unmount();
    sessionsStore.reset();
    makerChatStore.purgeSession(childSessionId);
  }
});
