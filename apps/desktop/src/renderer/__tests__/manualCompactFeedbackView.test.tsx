// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { makerChatStore } from '@/lib/makerChatStore';
import { toast } from '@/lib/toast';
import type { Session } from '@/lib/ccAgent.types';
import i18n from '@/i18n';
import type { AgentInputProjection } from '../../shared/agentInputQueue';
import { createIpcError } from '../../shared/ipc-errors';
import { getDefaultVoiceInputSettings } from '../../shared/voiceInputData';

const h = vi.hoisted(() => ({
  owner: 'manual-compact-owner',
  capabilities: {
    availableModels: [{ id: 'fixture-model', displayName: 'Fixture', contextWindow: 200000 }],
    permissionModes: [{ id: 'auto', displayName: 'Auto' }],
    effortLevels: [],
    hasFastMode: false,
    manualCompact: { supported: true },
  },
}));

vi.mock('@/contexts/AuthContext', async (original) => ({
  ...(await original<typeof import('@/contexts/AuthContext')>()),
  useAuth: () => ({ dataOwnerId: h.owner, dataOwnerGeneration: getDataOwnerGeneration().generation }),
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
  useDeviceProviders: () => ({ providers: [], loading: false, unsupported: false, error: null }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (original) => ({
  ...(await original<typeof import('@/features/device-link/useDeviceLinkDeviceList')>()),
  useDeviceLinkDeviceList: () => [],
}));

const A = 'manual-compact-a';
const B = 'manual-compact-b';
const WAIT = { timeout: 20_000 };

function makeSession(id: string): Session {
  return {
    id, userId: h.owner, title: id, source: 'desktop', status: 'active', agentKind: 'pi',
    model: 'fixture-model', effort: 'medium', permissionMode: 'auto', workingDir: '/fixture',
    workspaceKind: 'project', sdkSessionId: null, totalTokenUsage: 0, totalCostUsd: 0,
    contextTokens: 150_000, contextWindow: 200_000, fastMode: false, clearedAt: null,
    pinnedAt: null, userSendAt: null, extraDirs: [],
    createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z',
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

type Reply = ReturnType<typeof Promise.withResolvers<unknown>> & { sessionId: string };
let replies: Reply[] = [];
let navigateTo: (to: string) => void = () => undefined;

function installBridge(): void {
  replies = [];
  const compactSession = (sessionId: string) => {
    const reply = { ...Promise.withResolvers<unknown>(), sessionId };
    replies.push(reply);
    return reply.promise;
  };
  const projection = (sessionId: string): AgentInputProjection => ({
    sessionId, turnInProgress: false, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false,
    queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false,
    error: null, recovery: null, errorRetryText: null, credentialSwitchWait: null,
  });

  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });

  vi.stubGlobal('electronAPI', bridge({
    platform: 'darwin',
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
    ghosts: bridge({ listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [] }),
    gitContext: bridge({ listAllPrRefs: async () => [], listPrRefs: async () => [] }),
    sidebarSettings: bridge({
      loadSnapshot: () => ({
        dataOwnerId: h.owner, ownerGeneration: getDataOwnerGeneration().generation,
        hiddenProjectKeys: [], pinnedOrder: [], pinnedOrderIsAuthoritative: false, hiddenMainViewGhostIds: [],
      }),
    }),
    deviceLink: bridge({
      getState: async () => ({ linkStatus: 'online', directDataDeviceIds: [], connectionIssue: null }),
      subscribe: async () => undefined,
      unsubscribe: async () => undefined,
    }),
    maker: bridge({
      compactSession,
      agent: bridge({ getStatus: async () => ({ binaryReady: true, authReady: true }) }),
      listProviders: async () => ({ providers: [] }),
      listSideChats: async () => [],
      claudeOAuthStatus: async () => ({ authorized: true }),
      claudeSessionRouteGet: async () => null,
      listAvailableAgents: async () => ['pi'],
      getCapabilities: async () => h.capabilities,
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
      getGoalStatus: async () => null,
      getPendingInteractions: async () => [],
      listTurnChangeSets: async () => [],
      listDesktopCommands: async () => ({ success: true, commands: [] }),
      listAgentCommands: async () => ({ success: true, commands: [] }),
      listAgentSkills: async () => ({ success: true, skills: [] }),
      getSessionAgentSwitchIntent: async () => null,
      auth: bridge({}),
      input: bridge({ getProjection: async (id: string) => projection(id) }),
      plugins: bridge({ getState: async () => ({ effectiveEnabled: false }) }),
      silentEncryptedRetryGet: async () => ({ enabled: false }),
      crossAgent: bridge({ detect: async () => ({ items: [] }) }),
    }),
    localDb: bridge({
      sessions: bridge({
        list: async () => [makeSession(A), makeSession(B)],
        get: async (id: string) => makeSession(id),
        errorTailPending: async () => [],
      }),
      sessionsPush: bridge({}),
      subagentRuns: bridge({ list: async () => ({ runs: [] }) }),
      messages: bridge({
        list: async (id: string) => [{
          id: `${id}-m`, sessionId: id, clientId: `${id}-m`, role: 'user',
          content: `history ${id}`, createdAt: '2026-12-11T00:00:00Z',
        }],
      }),
      recentWorkdirs: bridge({ list: async () => [] }),
      projectAliases: bridge({ list: async () => [] }),
      orcaWorkflows: bridge({ listWorkersByLead: async () => [], getByLeadSession: async () => null }),
    }),
  }));
}

function NavigatorBridge() {
  const navigate = useNavigate();
  navigateTo = (to) => { navigate(to); };
  return null;
}

function renderApp() {
  return render(
    <ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}>
        <MemoryRouter initialEntries={[`/cc-agent/${A}`]}>
          <NavigatorBridge />
          <Routes>
            <Route path="/cc-agent/:sessionId" element={<CCAgentSessionView navigationMode="route-owner" />} />
            <Route path="/settings" element={<div>settings page</div>} />
          </Routes>
        </MemoryRouter>
      </FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>,
  );
}

const chip = () => document.querySelector<HTMLElement>('[data-context-window-budget-chip]');
const compactName = () => ({ name: i18n.t('ccAgent.contextRingPanel.compact') });
const showsCompacting = () => screen.queryByText(i18n.t('ccAgent.sidebar.sessionMenu.compacting')) !== null;

async function showing(id: string): Promise<void> {
  await waitFor(() => expect(screen.queryByText(`history ${id}`) !== null).toBe(true), WAIT);
  await waitFor(() => expect(chip() !== null).toBe(true), WAIT);
}

async function go(id: string): Promise<void> {
  act(() => navigateTo(`/cc-agent/${id}`));
  await showing(id);
}

async function leavePage(): Promise<void> {
  act(() => navigateTo('/settings'));
  await waitFor(() => expect(screen.queryByText('settings page') !== null).toBe(true), WAIT);
  expect(chip() === null).toBe(true);
}

async function openRingCard(): Promise<void> {
  fireEvent.click(chip()!);
  await waitFor(() => expect(chip()?.getAttribute('aria-expanded')).toBe('true'), WAIT);
}

async function offersCompact(): Promise<boolean> {
  await openRingCard();
  const offered = screen.queryByRole('button', compactName()) !== null;
  fireEvent.click(chip()!);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('button', compactName()) === null).toBe(true), WAIT);
  return offered;
}

async function startCompaction(): Promise<void> {
  const before = replies.length;
  await openRingCard();
  fireEvent.click(screen.getByRole('button', compactName()));
  const dialog = await screen.findByRole('alertdialog', undefined, WAIT);
  fireEvent.click(within(dialog).getByRole('button', {
    name: i18n.t('ccAgent.layout.contextRing.confirmAction'),
  }));
  await waitFor(() => expect(replies.length).toBe(before + 1), WAIT);
}

async function settle(index: number, outcome: Outcome): Promise<void> {
  const reply = replies[index]!;
  await act(async () => {
    if (outcome === 'success') reply.resolve({});
    else if (outcome === 'nothing') reply.resolve({ noop: true });
    else if (outcome === 'empty') reply.resolve(null);
    else if (outcome === 'failure') reply.reject(new Error('fixture failure'));
    else reply.reject(createIpcError('NOT_FOUND', 'fixture missing'));
    await reply.promise.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const OUTCOMES = {
  success: ['success', 'compactSuccess'],
  nothing: ['info', 'compactNothing'],
  empty: ['warning', 'compactFailed'],
  failure: ['warning', 'compactFailed'],
  missing: ['warning', 'compactResumeFirst'],
} as const;
type Outcome = keyof typeof OUTCOMES;

let shown: string[] = [];
const expected = (outcome: Outcome) => {
  const [level, key] = OUTCOMES[outcome];
  return `${level}:${i18n.t(`ccAgent.sidebar.sessionMenu.${key}`)}`;
};
const compactToasts = () => {
  const known = (Object.keys(OUTCOMES) as Outcome[]).map(expected);
  return shown.filter((entry) => known.includes(entry));
};

beforeEach(async () => {
  await i18n.changeLanguage('en');
  setDataOwnerGeneration(h.owner);
  remoteProjectsStore.clear();
  makerChatStore.purgeSession(A);
  makerChatStore.purgeSession(B);
  installBridge();
  shown = [];
  for (const level of ['success', 'info', 'warning'] as const) {
    vi.spyOn(toast, level as 'success').mockImplementation((message) => {
      shown.push(`${level}:${String(message)}`);
      return '';
    });
  }
});

afterEach(async () => {
  for (let index = 0; index < replies.length; index += 1) await settle(index, 'success');
  cleanup();
  makerChatStore.purgeSession(A);
  makerChatStore.purgeSession(B);
  setDataOwnerGeneration(null);
  h.owner = 'manual-compact-owner';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('manual compaction feedback across task switches', { timeout: 60_000 }, () => {
  it.each(Object.keys(OUTCOMES) as Outcome[])('reports %s on the task after switching away and back', async (outcome) => {
    renderApp();
    await showing(A);
    await startCompaction();
    await go(B);
    expect(showsCompacting()).toBe(false);
    await go(A);
    expect(showsCompacting()).toBe(true);
    expect(await offersCompact()).toBe(false);
    await settle(0, outcome);
    expect(compactToasts()).toEqual([expected(outcome)]);
    expect(showsCompacting()).toBe(false);
    expect(await offersCompact()).toBe(true);
  });

  it.each(Object.keys(OUTCOMES) as Outcome[])('holds %s until the task is shown again and reports it once', async (outcome) => {
    renderApp();
    await showing(A);
    await startCompaction();
    await go(B);
    await settle(0, outcome);
    expect(compactToasts()).toEqual([]);
    await go(A);
    expect(compactToasts()).toEqual([expected(outcome)]);
    await go(B);
    await go(A);
    expect(compactToasts()).toEqual([expected(outcome)]);
  });

  it('stays pending and blocks a duplicate after the task view is unmounted and mounted again', async () => {
    renderApp();
    await showing(A);
    await startCompaction();
    await leavePage();
    await go(A);
    expect(showsCompacting()).toBe(true);
    expect(await offersCompact()).toBe(false);
    await settle(0, 'failure');
    expect(compactToasts()).toEqual([expected('failure')]);
    expect(replies.length).toBe(1);
  });

  it('reports a result that arrived while the view was closed', async () => {
    renderApp();
    await showing(A);
    await startCompaction();
    await leavePage();
    await settle(0, 'success');
    expect(compactToasts()).toEqual([]);
    await go(A);
    expect(compactToasts()).toEqual([expected('success')]);
    await leavePage();
    await go(A);
    expect(compactToasts()).toEqual([expected('success')]);
  });

  it('leaves another task free to compact and keeps each result with its task', async () => {
    renderApp();
    await showing(A);
    await startCompaction();
    await go(B);
    await startCompaction();
    expect(replies.map((reply) => reply.sessionId)).toEqual([A, B]);
    await settle(0, 'failure');
    expect(compactToasts()).toEqual([]);
    expect(showsCompacting()).toBe(true);
    await settle(1, 'success');
    expect(compactToasts()).toEqual([expected('success')]);
    await go(A);
    expect(compactToasts()).toEqual([expected('success'), expected('failure')]);
  });

  it('does not carry pending state or results over to another user', async () => {
    const view = renderApp();
    await showing(A);
    await startCompaction();
    view.unmount();
    h.owner = 'another-owner';
    setDataOwnerGeneration(h.owner);
    makerChatStore.purgeSession(A);
    renderApp();
    await showing(A);
    expect(showsCompacting()).toBe(false);
    expect(await offersCompact()).toBe(true);
    await settle(0, 'success');
    expect(compactToasts()).toEqual([]);
  });
});
