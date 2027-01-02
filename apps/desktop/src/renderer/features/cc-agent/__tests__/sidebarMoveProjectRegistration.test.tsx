// @vitest-environment jsdom

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionMoveTarget } from '../sidebar/sessionMoveTarget';
import { normalizeWorkingDirForStorage } from '../../../../shared/workingDir';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  clearWritableDirectoryPickerGrantsForTesting,
  consumeWritableDirectoryPickerGrants,
  issueWritableDirectoryPickerGrant,
} from '../../../../main/maker-ipc/writableDirectoryPickerGrant';

const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 4 };
const SESSION = {
  id: 'task-1',
  title: 'Task',
  workingDir: '/Users/me/Current',
  workspaceKind: 'project',
  status: 'active',
  updatedAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  lastActivityAt: '2026-01-01T00:00:00Z',
  _count: { messages: 1 },
} as Session;

const state = vi.hoisted(() => ({
  running: new Map<string, { isRunning: boolean }>(),
  listeners: new Set<() => void>(),
  confirmThree: vi.fn(),
  patchLocal: vi.fn(),
  sessionsUpdate: vi.fn(),
  stopSession: vi.fn(),
  toast: { info: vi.fn(() => 'notice'), dismiss: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  logWarn: vi.fn(),
  logError: vi.fn(),
  moveTarget: { kind: 'browseProject' } as SessionMoveTarget,
}));

function setRunning(ids: string[]) {
  state.running = new Map(ids.map((id) => [id, { isRunning: true }]));
  for (const listener of state.listeners) listener();
}

vi.mock('@/lib/toast', () => ({ toast: state.toast }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: state.logWarn, error: state.logError, debug: vi.fn(), info: vi.fn() }),
}));
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));
vi.mock('@/hooks/useTaskListMode', async (original) => ({
  ...await original<typeof import('@/hooks/useTaskListMode')>(),
  useTaskListMode: () => ({ mode: 'tasks', setMode: () => {} }),
}));
vi.mock('../../feature-context', async (original) => ({
  ...await original<typeof import('../../feature-context')>(),
  useSidebarCollapsedState: () => false,
  useOwnTopNavScrollableRows: () => {},
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: OWNER.dataOwnerId, dataOwnerGeneration: OWNER.ownerGeneration, user: null, isAuthenticated: false }),
  useOptionalAuthDeviceId: () => null,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => false, confirmThree: state.confirmThree, confirmWithCheckbox: async () => null }),
}));
vi.mock('../lib/sessionBindingAction', () => ({ readBindingActionState: async () => 'unbound' }));
vi.mock('@/lib/sessionService', () => ({ update: state.sessionsUpdate }));
vi.mock('@/lib/recentWorkdirsStore', () => ({
  recentWorkdirsStore: {
    get: () => [],
    subscribe: () => () => {},
    ensureLoaded: async () => {},
    refresh: async () => [],
    forceRefresh: async () => {},
  },
}));
vi.mock('@/lib/makerChatStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/makerChatStore')>();
  return {
    ...actual,
    makerChatStore: Object.assign(actual.makerChatStore, {
      getRunningSnapshot: () => state.running,
      subscribeAll: (listener: () => void) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      stopSession: state.stopSession,
    }),
  };
});
vi.mock('../sidebar/conversationSearchContext', () => {
  const sources = {};
  const context = { openSignal: 0, search: { trimmed: '', pinnedOnly: false, projectSelection: 'all', lockedSessionGroupName: undefined } };
  return { useSidebarSearchSources: () => sources, useConversationSearchContext: () => context };
});
vi.mock('../sidebar/ConversationSearchBox', () => ({ ConversationSearchBox: () => null, SearchResultsBody: () => null }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (original) => {
  const actual = await original<typeof import('@/features/device-link/useDeviceLinkDeviceList')>();
  const ready = { status: 'ready' as const };
  return { ...actual, useDeviceLinkDeviceListRequestState: () => ready };
});
vi.mock('@/features/device-link/remoteProjectsStore', async (original) => ({
  ...await original<typeof import('@/features/device-link/remoteProjectsStore')>(),
  useRemoteProjectSessions: () => [],
}));
vi.mock('../sidebar/deviceViewPrefs', () => ({ useSidebarDeviceView: () => 'list' }));
vi.mock('@/hooks/useCCSessions', async (original) => ({
  ...await original<typeof import('@/hooks/useCCSessions')>(),
  useCCSessions: ({ includeArchived }: { includeArchived: string }) => ({
    sessions: [SESSION],
    effectiveIncludeArchived: includeArchived,
    isLoading: false,
    refreshSessions: async () => {},
    patchLocal: state.patchLocal,
  }),
}));
vi.mock('../SessionNotificationProvider', () => ({
  useSidebarSessionScope: () => ({
    allSessionsForAttention: [SESSION],
    remoteProjectSessions: [],
    allSessionsForNotification: [SESSION],
  }),
  useSidebarSessionStatus: () => ({
    runningSessionIds: new Set<string>(state.running.keys()),
    notifications: new Set<string>(),
    clearNotification: () => {},
  }),
}));
vi.mock('../sidebar/sections/ProjectsSection', async (original) => ({
  ...await original<typeof import('../sidebar/sections/ProjectsSection')>(),
  ProjectsSection: ({ onMoveSession }: { onMoveSession: (id: string, target: SessionMoveTarget, session?: Session) => Promise<void> }) => (
    <button type="button" onClick={() => void onMoveSession(SESSION.id, state.moveTarget, SESSION)}>
      move-session
    </button>
  ),
}));
vi.mock('../sidebar/sections/PinnedSection', () => ({ PinnedSection: () => null }));
vi.mock('@/features/device-link/SharedTasksSection', () => ({ SharedTasksSection: () => null }));
vi.mock('@/features/bots/TeammatesSection', () => ({ TeammatesSection: () => null }));
vi.mock('@/components/sidebar/SidebarTopNav', () => ({ SidebarTopNav: () => null, SidebarRailNavigation: () => null }));

const { CCAgentSidebarUpper } = await import('../CCAgentSidebarUpper');

let folder = '';
let showOpenDirectory: ReturnType<typeof vi.fn>;
let updateInfo: ReturnType<typeof vi.fn>;
let hiddenKeys: string[] = [];

function stub(): unknown {
  const cache = new Map<PropertyKey, unknown>();
  return new Proxy(function () {}, {
    get: (_target, key) => {
      if (key === 'then') return undefined;
      if (!cache.has(key)) cache.set(key, stub());
      return cache.get(key);
    },
    apply: (_target, _self, args) => typeof args.at(-1) === 'function' ? () => {} : new Promise(() => {}),
  });
}

beforeAll(() => {
  folder = normalizeWorkingDirForStorage(realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-sidebar-move-'))))!;
});

afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  setDataOwnerGeneration(OWNER.dataOwnerId, OWNER.ownerGeneration);
  state.running = new Map();
  state.listeners.clear();
  state.moveTarget = { kind: 'browseProject' };
  hiddenKeys = [];
  vi.clearAllMocks();
  state.toast.info.mockReturnValue('notice');
  state.confirmThree.mockReset();
  state.confirmThree.mockResolvedValue('tertiary');
  state.sessionsUpdate.mockImplementation(async (id: string, patch: Record<string, unknown>) => ({
    id,
    projectDir: patch.workingDir ?? null,
    ...patch,
  }));
  updateInfo = vi.fn(async (input: Record<string, unknown>) => {
    await consumeWritableDirectoryPickerGrants({
      scopeId: String(input.projectGrantScope),
      senderId: 1,
      requestedDirs: [folder],
      previousDirs: [],
      projectPaths: [folder],
    });
    return { dataOwnerId: OWNER.dataOwnerId, ownerGeneration: OWNER.ownerGeneration, createdProjectKey: input.projectKey };
  });
  showOpenDirectory = vi.fn(async (input: { projectGrantScope?: string }) => {
    await issueWritableDirectoryPickerGrant({
      scopeId: String(input.projectGrantScope),
      senderId: 1,
      directory: folder,
      useCanonicalPath: true,
    });
    return { success: true, path: folder };
  });
  const baseApi = stub() as Record<string, unknown>;
  const withStub = (target: object, overrides: Record<string, unknown>) =>
    new Proxy(target, {
      get: (t, key) => (typeof key === 'string' && key in overrides ? overrides[key] : Reflect.get(t, key)),
    });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: withStub(baseApi, {
      platform: 'linux',
      dialog: { showOpenDirectory },
      localDb: withStub(baseApi.localDb as object, {
        projectAliases: withStub((baseApi.localDb as Record<string, unknown>).projectAliases as object, {
          updateInfo,
          list: async () => [],
        }),
      }),
      sidebarSettings: withStub(baseApi.sidebarSettings as object, {
        loadSnapshot: vi.fn(() => ({
          ...OWNER,
          pinnedOrderIsAuthoritative: false,
          pinnedOrder: [],
          hiddenProjectKeys: [...hiddenKeys],
          hiddenMainViewGhostIds: [],
        })),
      }),
    }),
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearWritableDirectoryPickerGrantsForTesting();
  ownerTesting.reset();
});

async function mountAndTriggerMove() {
  render(<MemoryRouter initialEntries={['/cc-agent']}><CCAgentSidebarUpper /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'move-session' }));
}

it('aborts with failure feedback and does not stop or move a running session when the folder grant expired', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  setRunning([SESSION.id]);
  let resolveChoice!: (value: 'tertiary') => void;
  state.confirmThree.mockImplementationOnce(
    () => new Promise<'tertiary'>((resolve) => { resolveChoice = resolve; }),
  );
  await mountAndTriggerMove();
  await waitFor(() => expect(state.confirmThree).toHaveBeenCalledTimes(1));

  vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
  await act(async () => {
    resolveChoice('tertiary');
  });
  await waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('ccAgent.sidebar.sessionMenu.moveToProjectFailed'));
  expect(state.stopSession).not.toHaveBeenCalled();
  expect(state.toast.info).not.toHaveBeenCalled();
  expect(state.sessionsUpdate).not.toHaveBeenCalled();
  expect(state.toast.success).not.toHaveBeenCalled();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await act(async () => {
    setRunning([]);
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(state.sessionsUpdate).not.toHaveBeenCalled();
  expect(state.toast.success).not.toHaveBeenCalled();
});

it('stops and moves a running session when registration succeeds after choosing immediate stop', async () => {
  setRunning([SESSION.id]);
  state.confirmThree.mockResolvedValueOnce('tertiary');
  await mountAndTriggerMove();
  await waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(state.stopSession).toHaveBeenCalledWith(SESSION.id, { keepQueue: true, pauseQueue: true, stopTrigger: 'move-task' }));
  expect(state.toast.error).not.toHaveBeenCalled();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await act(async () => {
    setRunning([]);
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(state.sessionsUpdate).toHaveBeenCalledWith(SESSION.id, {
    workspaceKind: 'project',
    workingDir: folder,
  });
  expect(state.toast.success).toHaveBeenCalledWith('ccAgent.sidebar.sessionMenu.moveToProjectDone');
});

it('shows failure feedback and does not move an idle session when project registration fails', async () => {
  updateInfo.mockRejectedValueOnce(new Error('[INVALID_PARAMS] registration rejected'));
  await mountAndTriggerMove();
  await waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('ccAgent.sidebar.sessionMenu.moveToProjectFailed'));
  expect(state.sessionsUpdate).not.toHaveBeenCalled();
  expect(state.toast.success).not.toHaveBeenCalled();
});

it('does not show error or move when the account changes during registration', async () => {
  updateInfo.mockImplementationOnce(async () => {
    setDataOwnerGeneration('owner-2', 9);
    throw new Error('Project account changed');
  });
  await mountAndTriggerMove();
  await waitFor(() => expect(updateInfo).toHaveBeenCalledTimes(1));
  await act(async () => {
    await Promise.resolve();
  });
  expect(state.sessionsUpdate).not.toHaveBeenCalled();
  expect(state.toast.error).not.toHaveBeenCalled();
});

it('keeps hidden project handling unchanged without calling registration', async () => {
  hiddenKeys = [`local:${folder}`];
  await mountAndTriggerMove();
  await waitFor(() => expect(state.sessionsUpdate).toHaveBeenCalledWith(SESSION.id, {
    workspaceKind: 'project',
    workingDir: folder,
  }));
  expect(updateInfo).not.toHaveBeenCalled();
});

it('moves to an existing project without calling registration', async () => {
  state.moveTarget = { kind: 'project', workingDir: '/Users/me/Existing' };
  await mountAndTriggerMove();
  await waitFor(() => expect(state.sessionsUpdate).toHaveBeenCalledWith(SESSION.id, {
    workspaceKind: 'project',
    workingDir: '/Users/me/Existing',
  }));
  expect(updateInfo).not.toHaveBeenCalled();
});

it('does not register or move when the user cancels the confirmation dialog', async () => {
  setRunning([SESSION.id]);
  state.confirmThree.mockResolvedValueOnce(null);
  await mountAndTriggerMove();
  await waitFor(() => expect(state.confirmThree).toHaveBeenCalledTimes(1));
  expect(updateInfo).not.toHaveBeenCalled();
  expect(state.stopSession).not.toHaveBeenCalled();
  expect(state.sessionsUpdate).not.toHaveBeenCalled();
});
