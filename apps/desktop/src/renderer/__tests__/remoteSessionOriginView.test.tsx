// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';
import { transferableAbortController } from 'node:util';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { Profiler } from 'react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, MemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL } from '@cindy/device-link';
import { HISTORY_VIEW_VERSION, projectHistoryView } from '@cindy/maker-shared/message-window';
import * as focusScroll from '@/components/chat/animateFocusScroll';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore, useRemoteProjectSessionById } from '@/features/device-link/remoteProjectsStore';
import { applyRemoteSessionActivity, removeRemoteSessionActivityEntry } from '@/features/device-link/remoteSessionActivityStore';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { getBucket } from '@/features/right-sidebar/store';
import { getPendingSideChat } from '@/features/right-sidebar/plugins/side-chat/pendingSideChat';
import { clearDraft, getDraft, getDraftPresence } from '@/lib/composerDraftStore';
import {
  __clearAllForTest as clearPendingFirstMessagesForTest,
  rememberRecoverableHandoff,
  setPending,
  setPendingGoal,
} from '@/state/pendingFirstMessage';
import { worktreeCreationStore } from '@/lib/worktreeCreationStore';
import type { NewTaskTeamDraft } from '@/features/cc-agent/newTaskTeamDraft';
import { appendQuoteToComposerDocument } from '@/lib/composerQuoteDocument';
import { isRemoteSessionWriteBlocked } from '@/features/cc-agent/lib/remoteSessionWriteGuard';
import { ContentHeaderSlot } from '@/components/layout/ContentHeader';
import { CCAgentFeatureLayout } from '@/features/cc-agent/CCAgentFeatureLayout';
import * as diagnosis from '@/lib/errorDiagnosisPrompt';
import { dispatchInputDeviceAction } from '@/lib/inputDeviceActions';
import { makerChatStore } from '@/lib/makerChatStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { FeatureSidebarSlotProvider } from '@/features/feature-context';
import { getDefaultVoiceInputSettings } from '../../shared/voiceInputData';
import type { AgentInputProjection } from '../../shared/agentInputQueue';
import { createIpcError } from '../../shared/ipc-errors';
import { IpcHarness } from '../../main/maker-ipc/__tests__/helpers/ipcHarness';
import { testModelChoiceStore } from '../../main/maker-ipc/__tests__/helpers/modelChoiceStore';
import { MAKER_INVOKE } from '../../main/maker-ipc/channels';
import {
  applyPendingAgentSwitchIfIdle, createPendingAgentSwitchRegistry, registerMakerSessionAgentSwitchHandler,
  withdrawFailedAgentSwitch, type MakerSessionAgentSwitchHandlerDeps,
} from '../../main/maker-ipc/sessionAgentSwitchHandler';
import type { ModelGroupSwitchOffer } from '../../shared/modelGroups';
import type { ProviderView } from '@cindy/model-providers';
import { createPiTranslateContext, translatePiEvent } from '../../../../../packages/maker-core/src/agents/pi/translator.js';
import { createAsyncQueue } from '../../../../../packages/maker-core/src/agents/shared/async-queue.js';
import { createConsoleLogger } from '../../../../../packages/maker-core/src/interfaces/logger.js';
import type { AgentEvent } from '../../../../../packages/maker-core/src/types/events.js';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../shared/localModelRuntime';
import { openAcpSession } from '@cindy/maker-core';
import {
  getClaudeSessionBackgroundActivity,
  noteClaudeSessionTurnState,
  observePluginEngineEvent,
  resetClaudeBackgroundActivityForTests,
  setClaudeBackgroundActivityBroadcaster,
} from '../../main/maker-host/claude-session-background-activity';
import type { Session } from '@/lib/ccAgent.types';
import type { BotProfile } from '@/features/bots/botStore';
import { BotDmThreadPanel } from '@/features/bots/BotDmThreadViews';
import { useRemoteBotSync } from '@/features/bots/useRemoteBots';
import { getRemoteBotsSnapshot } from '@/features/bots/remoteBotsSnapshot';
import { toast } from '@/lib/toast';
import i18n from '@/i18n';

const h = vi.hoisted(() => ({
  owner: 'origin-view-owner',
  capabilities: { availableModels: [{ id: 'fixture-model', displayName: 'Fixture', contextWindow: 200000 }],
    permissionModes: [{ id: 'auto', displayName: 'Auto' }], effortLevels: [], hasFastMode: false },
  providers: [] as ProviderView[],
  botProfiles: [] as BotProfile[],
  devices: [{ deviceId: 'new-home', name: 'New home', online: true, remoteControlEnabled: true, controlEnabled: true }],
}));
vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: h.owner, isAuthenticated: true, dataOwnerGeneration: getDataOwnerGeneration().generation }),
}));
vi.mock('@/hooks/useAgentCapabilities', async original => ({
  ...await original<typeof import('@/hooks/useAgentCapabilities')>(),
  useAgentCapabilities: () => ({ capabilities: h.capabilities, loading: false, error: null }),
}));
vi.mock('@/hooks/useProviders', async original => ({
  ...await original<typeof import('@/hooks/useProviders')>(), useProviders: () => ({ providers: h.providers, loading: false }),
}));
vi.mock('@/hooks/useDeviceProviders', async original => ({
  ...await original<typeof import('@/hooks/useDeviceProviders')>(),
  useDeviceProviders: () => ({ providers: [], loading: false, unsupported: false, error: null }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async original => ({
  ...await original<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => h.devices,
}));
vi.mock('@/features/bots/botStore', async original => ({
  ...await original<typeof import('@/features/bots/botStore')>(),
  getBotProfiles: () => h.botProfiles,
  useBotProfiles: () => h.botProfiles,
}));

function session(title: string): Session {
  return { id: 'migrated-canonical', userId: h.owner, title, source: 'bot', status: 'active',
    agentKind: 'codex', model: 'fixture-model', effort: 'medium', permissionMode: 'auto',
    workingDir: '/fixture', workspaceKind: 'project', sdkSessionId: null, totalTokenUsage: 0,
    totalCostUsd: 0, contextTokens: 0, contextWindow: 200000, fastMode: false, clearedAt: null,
    pinnedAt: null, userSendAt: null, extraDirs: [], createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z' };
}

beforeEach(() => {
  setDataOwnerGeneration(h.owner);
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
});
afterEach(() => {
  cleanup();
  h.providers = [];
  h.botProfiles = [];
  clearPendingFirstMessagesForTest();
  worktreeCreationStore.reset();
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function formerCopyFirst() {
  remoteProjectsStore.setDeviceSessions('former-home', 'Former home', [session('Former copy')]);
  remoteProjectsStore.markDeviceDisconnected('former-home');
  remoteProjectsStore.pinSessionOrigin('former-home', 'migrated-canonical');
  remoteProjectsStore.mergeDeviceSessions('new-home', 'New home', [session('Current copy')]);
}

it('tracks a visible session across hidden rows, unrelated edits and origin changes', () => {
  const store = remoteProjectsStore;
  store.setDeviceSessions('new-home', 'New home', [
    { ...session('Hidden'), id: 'hidden', source: 'cindy-make' },
    { ...session('Other'), id: 'other' },
    session('Current copy'),
  ]);
  const { result } = renderHook(() => useRemoteProjectSessionById('migrated-canonical'));
  const selected = result.current;
  expect(selected?.title).toBe('Current copy');
  const scan = vi.spyOn(store.getVisibleMergedRemoteSessions(), 'find');
  try {
    act(() => store.applyPatch('new-home', 'other', { title: 'Other' }));
    expect(result.current).toBe(selected);
    expect(scan).not.toHaveBeenCalled();
  } finally {
    scan.mockRestore();
  }
  act(() => store.applyPatch('new-home', 'other', { title: 'Edited' }));
  expect(result.current).toBe(selected);
  act(() => store.applyPatch('new-home', 'migrated-canonical', { title: 'Updated' }));
  expect(result.current?.title).toBe('Updated');
  act(() => store.applyPatch('new-home', 'other', { status: 'deleted' }));
  expect(result.current?.title).toBe('Updated');
  act(() => store.pinSessionOrigin('former-home', 'migrated-canonical'));
  expect(result.current).toBeNull();
  act(() => store.setDeviceSessions('former-home', 'Former home', [session('Former copy')]));
  expect(result.current?.title).toBe('Former copy');
});

it('updates mounted session selection with the confirmed origin and retains source history', () => {
  formerCopyFirst();
  const { result } = renderHook(() => useRemoteProjectSessionById('migrated-canonical'));
  expect(result.current?.title).toBe('Former copy');
  expect(isRemoteSessionWriteBlocked(result.current)).toBe(true);
  act(() => remoteProjectsStore.pinSessionOrigin('new-home', 'migrated-canonical'));
  expect(result.current?.title).toBe('Current copy');
  expect(result.current?.deviceLinkDeviceId).toBe('new-home');
  expect(isRemoteSessionWriteBlocked(result.current)).toBe(false);
  act(() => remoteProjectsStore.setDeviceSessions('former-home', 'Former home', [session('Late former copy')]));
  expect(result.current?.title).toBe('Current copy');
  expect(remoteProjectsStore.getDeviceSessions('former-home')[0]?.title).toBe('Late former copy');
});

it('does not use the former device row while the confirmed origin has no snapshot', () => {
  remoteProjectsStore.setDeviceSessions('former-home', 'Former home', [session('Former copy')]);
  remoteProjectsStore.pinSessionOrigin('new-home', 'migrated-canonical');
  const { result } = renderHook(() => useRemoteProjectSessionById('migrated-canonical'));
  expect(result.current).toBeNull();
  act(() => remoteProjectsStore.mergeDeviceSessions('new-home', 'New home', [session('Current copy')]));
  expect(result.current?.title).toBe('Current copy');
});

function installSessionViewApi(local?: {
  platform: string;
  row: Session;
  projection?: Partial<AgentInputProjection>;
  sdkError?: string;
  loadErrorSeparately?: boolean;
  detail: Promise<Session>;
  message: { id: string; sessionId: string; clientId: string; role: string; content: string; createdAt: string };
  turnInProgress?: boolean;
  sideChats?: Array<{ id: string }>;
}, remote = session('Current copy')) {
  type PatchListener = Parameters<typeof window.electronAPI.localDb.sessionsPush.onPatched>[0];
  const listeners = new Set<PatchListener>();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
  const storedMessage = local?.sdkError === undefined ? local?.message
    : { ...local.message, content: { message: local.message.content, sdkError: local.sdkError } };
  const projection = (): AgentInputProjection => ({ sessionId: local?.row.id ?? 'migrated-canonical', turnInProgress: local?.turnInProgress ?? false,
    pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null,
    recovery: null, errorRetryText: null, credentialSwitchWait: null, ...local?.projection });
  const invoke = vi.fn(async (_device: string, channel: string, _args?: unknown[]): Promise<unknown> => {
    if (channel === 'local-db:sessions:get') return remote;
    if (channel === 'maker:input:get-projection' || channel === 'maker:input:enqueue') return projection();
    if (channel === 'maker:get-capabilities') return h.capabilities;
    if (channel === 'maker:list-agent-skills' || channel === 'maker:list-agent-commands') return { success: true, skills: [], commands: [] };
    if (channel === 'maker:provider:list') return { providers: [] };
    if (channel === 'maker:collaboration-project-policy:get') return { effectiveEnabled: false };
    if (channel === 'local-db:subagent-runs:list') return { runs: [] };
    if (channel === 'local-db:messages:list' || channel === 'local-db:sessions:list') return [];
    return null;
  });
  const unsubscribe = () => () => {};
  const enqueue = vi.fn(async () => projection());
  const createSideChat = vi.fn(async (_sessionId: string) => ({
    ...local?.row, id: 'follow-up-child', source: 'side-chat', parentSessionId: local?.row.id,
  }));
  const listSideChats = vi.fn(async () => local?.sideChats ?? []);
  vi.stubGlobal('electronAPI', {
    remoteOutbox: { list: vi.fn(async () => []), upsert: vi.fn(async () => {}), remove: vi.fn(async () => {}), removeSession: vi.fn(async () => {}) },
    platform: local?.platform ?? 'linux', remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: unsubscribe },
    worktreeListAll: async () => [], worktreeDetectCwd: async () => ({ isGitRepo: false, isInsideWorktree: false }),
    modelGroups: { get: async () => ({ routes: [] }) },
    binding: { resolveSession: async () => ({ attached: false }), onChanged: unsubscribe },
    learn: { onEvent: unsubscribe },
    voiceInput: { getDataSnapshot: () => ({ settings: getDefaultVoiceInputSettings('linux') }),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      onDataChanged: unsubscribe, onEvent: unsubscribe, onGlobalShortcutTrigger: unsubscribe },
    ghosts: { listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [], onChanged: unsubscribe },
    onNewMakerWorktreeBranchChanged: unsubscribe, onSelectionContextMenuAddToChat: unsubscribe,
    onUsageSessionSpendChanged: unsubscribe,
    gitContext: { onChanged: unsubscribe, getForSession: async () => ({ source: 'none' }),
      listAllPrRefs: async () => [], listPrRefs: async () => [], onPrRefsChanged: unsubscribe },
    sidebarSettings: { loadSnapshot: () => ({ dataOwnerId: h.owner, ownerGeneration: getDataOwnerGeneration().generation,
      hiddenProjectKeys: [], pinnedOrder: [], pinnedOrderIsAuthoritative: false, hiddenMainViewGhostIds: [] }), onHiddenProjectKeysChanged: unsubscribe },
    deviceLink: { invoke, getState: async () => ({ linkStatus: 'online', directDataDeviceIds: ['new-home'], connectionIssue: null }),
      subscribe: async () => undefined, unsubscribe: async () => undefined, onRemotePush: unsubscribe,
      onStatusChanged: unsubscribe, onPresenceChanged: unsubscribe, onControlTargetChanged: unsubscribe,
      onPeerLinkReset: unsubscribe, onResponsivenessChanged: unsubscribe },
    maker: { plugins: { getState: async () => ({ effectiveEnabled: false }) }, listSideChats, createSideChat,
      agent: { getStatus: async () => ({ binaryReady: true, authReady: true }) },
      listProviders: async () => ({ providers: h.providers }),
      listAvailableAgents: async () => ['codex'], getCapabilities: async () => h.capabilities,
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }), getGoalStatus: async () => null,
      onGoalStatusChanged: unsubscribe, getPendingInteractions: async () => [], onInteractionRequest: unsubscribe,
      onInteractionDismissed: unsubscribe, onTurnChangeSetUpdated: unsubscribe, listTurnChangeSets: async () => [],
      listDesktopCommands: async () => ({ success: true, commands: [{ name: 'side', description: 'Side chat', kind: 'desktop' }] }), listAgentCommands: async () => ({ success: true, commands: [] }),
      listAgentSkills: async () => ({ success: true, skills: [] }), getSessionAgentSwitchIntent: async () => null,
      codexRuntimeRouteGet: async () => ({ authInjection: 'provider-oauth' }), onCodexRuntimeRouteChanged: unsubscribe,
      auth: { onStateChanged: unsubscribe }, input: { getProjection: async () => projection(), enqueue, onProjectionChanged: unsubscribe },
      silentEncryptedRetryGet: async () => ({ enabled: false }), crossAgent: { onStep: unsubscribe, detect: async () => ({ items: [] }) },
      onDesktopCommandTriggered: unsubscribe, onPiPackagesChanged: unsubscribe,
      onSessionCredentialSwitchApplied: unsubscribe, onSessionCredentialSwitchFailed: unsubscribe },
    localDb: { sessions: { list: async () => local ? [local.row] : [], get: async () => local?.detail ?? null, errorTailPending: async () => [] },
      sessionsPush: { onCreated: unsubscribe, onPatched: (listener: PatchListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      } },
      subagentRuns: { list: async () => ({ runs: [] }), onChanged: unsubscribe }, messages: {
        list: async () => storedMessage && !local?.loadErrorSeparately ? [storedMessage] : [],
        aroundClientId: async () => storedMessage && local?.loadErrorSeparately ? [storedMessage] : [],
      },
      recentWorkdirs: { list: async () => [], onChanged: unsubscribe }, projectAliases: { list: async () => [], onChanged: unsubscribe },
      orcaWorkflows: { listWorkersByLead: async () => [], getByLeadSession: async () => null } },
  });
  return { invoke, listeners, enqueue, createSideChat, listSideChats };
}

function renderSessionView(sessionId: string) {
  return render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${sessionId}`]}>
      <CCAgentSessionView sessionIdProp={sessionId} navigationMode="route-owner" />
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
}

async function renderPreparingHandoffs(devices: Record<string, string>) {
  const rows = new Map<string, Session>(['handoff-a', 'handoff-b'].map(id =>
    [id, { ...session(id), id, source: 'desktop' }]));
  const rowA = rows.get('handoff-a')!;
  const messageA = { id: 'a1', sessionId: rowA.id, clientId: 'a1', role: 'user', content: 'Start remote team', createdAt: rowA.createdAt };
  const { invoke } = installSessionViewApi({ platform: 'linux', row: rowA, detail: Promise.resolve(rowA), message: messageA });
  window.electronAPI.localDb.sessions.get = async (id: string) => rows.get(id)!;
  const failures = new Map<string, () => void>();
  const originalInvoke = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (device: string, channel: string) => {
    if (Object.values(devices).includes(device) && channel === 'maker:get-capabilities') {
      return new Promise((_resolve, reject) => failures.set(device, () => reject(new Error('preparation failed'))));
    }
    return originalInvoke(device, channel);
  });
  for (const [id, deviceId] of Object.entries(devices)) {
    setPending(id, { text: 'Start remote team', remoteCollab: { deviceId, options: { workerAgent: 'codex' } } });
  }
  await i18n.changeLanguage('zh-CN');
  const renderView = (id: string) => (
    <ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${id}`]}>
        <CCAgentSessionView sessionIdProp={id} sessionSnapshotProp={rows.get(id)!} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>
  );
  const view = render(renderView('handoff-a'));
  return {
    show: (id: string) => view.rerender(renderView(id)),
    expectEditable: (editable: boolean) => waitFor(() => expect(
      view.container.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe(String(editable))),
    failPreparation: async (deviceId: string) => {
      await waitFor(() => expect(failures.has(deviceId)).toBe(true));
      await act(async () => failures.get(deviceId)!());
    },
    waitForPreparation: (deviceId: string) => waitFor(() => expect(failures.has(deviceId)).toBe(true)),
  };
}

it('does not keep the next task composer locked while another task is preparing a remote handoff', async () => {
  const view = await renderPreparingHandoffs({ 'handoff-a': 'new-home' });
  await view.waitForPreparation('new-home');
  await view.expectEditable(false);
  view.show('handoff-b');
  await view.expectEditable(true);
});

it('keeps a preparing task locked after switching back and unlocks it when preparation fails', async () => {
  const view = await renderPreparingHandoffs({ 'handoff-a': 'new-home' });
  await view.waitForPreparation('new-home');
  await view.expectEditable(false);
  view.show('handoff-b');
  await view.expectEditable(true);
  view.show('handoff-a');
  await view.expectEditable(false);
  await view.failPreparation('new-home');
  await view.expectEditable(true);
});

it('does not unlock a preparing task when an earlier task finishes first', async () => {
  const view = await renderPreparingHandoffs({ 'handoff-a': 'new-home', 'handoff-b': 'second-home' });
  await view.waitForPreparation('new-home');
  view.show('handoff-b');
  await view.waitForPreparation('second-home');
  await view.expectEditable(false);
  await view.failPreparation('new-home');
  view.show('handoff-a');
  await view.expectEditable(true);
  view.show('handoff-b');
  await view.expectEditable(false);
  await view.failPreparation('second-home');
  await view.expectEditable(true);
});

async function renderRemoteGoalCollabHandoff(options?: { failSetGoal?: boolean }) {
  const goalId = 'remote-goal-handoff';
  const otherId = 'other-local-task';
  const objective = 'Prepare weekly report';
  const goalRow: Session = {
    ...session('Remote goal'),
    id: goalId,
    source: 'desktop',
    deviceLinkDeviceId: 'new-home',
    deviceLinkDeviceName: 'New home',
  };
  const otherRow: Session = { ...session('Other task'), id: otherId, source: 'desktop' };
  const rows = new Map<string, Session>([
    [goalId, goalRow],
    [otherId, otherRow],
  ]);
  const { invoke } = installSessionViewApi(
    {
      platform: 'linux',
      row: otherRow,
      detail: Promise.resolve(otherRow),
      message: { id: 'o1', sessionId: otherId, clientId: 'o1', role: 'user', content: 'Other', createdAt: otherRow.createdAt },
    },
    goalRow,
  );
  window.electronAPI.localDb.sessions.get = async (id: string) => rows.get(id)!;
  remoteProjectsStore.setDeviceSessions('new-home', 'New home', [goalRow], 'active');

  const enableOrcaStarted = Promise.withResolvers<void>();
  const enableOrcaGate = Promise.withResolvers<{ workerSessionId: string; dispatched: boolean }>();
  const setGoalCalls: unknown[][] = [];
  const originalInvoke = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (device: string, channel: string, args?: unknown[]) => {
    if (device === 'new-home' && channel === 'maker:get-capabilities') {
      return { ...h.capabilities, supportsOrcaWorkerPermissionMode: true };
    }
    if (device === 'new-home' && channel === 'maker:session:enable-orca') {
      enableOrcaStarted.resolve();
      return enableOrcaGate.promise;
    }
    if (device === 'new-home' && channel === 'maker:goal:set') {
      setGoalCalls.push(args ?? []);
      if (options?.failSetGoal) throw new Error('remote goal set failed');
      return { ok: true };
    }
    return originalInvoke(device, channel, args);
  });

  setPendingGoal(goalId, {
    objective,
    limits: { maxTurns: null, budgetTokens: null, noProgressLimit: null },
    remoteCollab: {
      deviceId: 'new-home',
      pendingLeadInput: objective,
      options: { workerAgent: 'codex' },
    },
  });
  rememberRecoverableHandoff(goalId, 'goal', objective);

  const toastInfo = vi.spyOn(toast, 'info');
  const toastError = vi.spyOn(toast, 'error');
  await i18n.changeLanguage('zh-CN');
  const renderView = (id: string) => (
    <ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${id}`]}>
        <CCAgentSessionView sessionIdProp={id} sessionSnapshotProp={rows.get(id)!} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>
  );
  const view = render(renderView(goalId));
  return {
    goalId,
    otherId,
    objective,
    view,
    setGoalCalls,
    toastInfo,
    toastError,
    show: (id: string) => view.rerender(renderView(id)),
    waitForEnableStart: () => enableOrcaStarted.promise,
    finishEnable: async () => {
      await act(async () => {
        enableOrcaGate.resolve({ workerSessionId: 'worker-goal-1', dispatched: true });
      });
    },
    composerText: () => view.container.querySelector('.ProseMirror')?.textContent ?? '',
    expectEditable: (editable: boolean) => waitFor(() => expect(
      view.container.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe(String(editable))),
    cleanupSpies: () => {
      clearDraft(goalId);
      clearDraft(otherId);
      toastInfo.mockRestore();
      toastError.mockRestore();
    },
  };
}

it('does not falsely recover a remote goal handoff when switching away and back during collaboration setup', async () => {
  const ctx = await renderRemoteGoalCollabHandoff();
  try {
    await ctx.waitForEnableStart();
    await ctx.expectEditable(false);
    expect(worktreeCreationStore.get(ctx.goalId)).toEqual({ status: 'handing-off-first-input' });

    ctx.show(ctx.otherId);
    await ctx.expectEditable(true);

    ctx.show(ctx.goalId);
    await ctx.expectEditable(false);
    expect(getDraftPresence(ctx.goalId)).toBe(false);
    expect(ctx.composerText()).toBe('');
    expect(ctx.toastInfo).not.toHaveBeenCalled();

    await ctx.finishEnable();
    await waitFor(() => expect(ctx.setGoalCalls).toHaveLength(1));
    await ctx.expectEditable(true);
    expect(worktreeCreationStore.get(ctx.goalId)).toBeUndefined();
    expect(getDraftPresence(ctx.goalId)).toBe(false);
    expect(ctx.composerText()).toBe('');
    expect(ctx.toastInfo).not.toHaveBeenCalled();

    ctx.show(ctx.otherId);
    await ctx.expectEditable(true);
    ctx.show(ctx.goalId);
    await ctx.expectEditable(true);
    expect(ctx.setGoalCalls).toHaveLength(1);
    expect(getDraftPresence(ctx.goalId)).toBe(false);
    expect(ctx.composerText()).toBe('');
    expect(ctx.toastInfo).not.toHaveBeenCalled();
  } finally {
    ctx.cleanupSpies();
  }
});

it('releases the handoff hold and recovers the goal draft when remote goal handoff fails', async () => {
  const ctx = await renderRemoteGoalCollabHandoff({ failSetGoal: true });
  try {
    await ctx.waitForEnableStart();
    await ctx.expectEditable(false);

    ctx.show(ctx.otherId);
    await ctx.expectEditable(true);
    ctx.show(ctx.goalId);
    await ctx.expectEditable(false);
    expect(ctx.toastInfo).not.toHaveBeenCalled();

    await ctx.finishEnable();
    await waitFor(() => expect(ctx.setGoalCalls).toHaveLength(1));
    await waitFor(() => expect(worktreeCreationStore.get(ctx.goalId)).toBeUndefined());
    await waitFor(() => expect(ctx.toastInfo).toHaveBeenCalledWith(i18n.t('newChat.collaboration.handoffRecoveredGoal')));
    await waitFor(() => expect(ctx.composerText()).toContain(ctx.objective));
    expect(ctx.toastError).toHaveBeenCalledWith(i18n.t('goal.toast.failed'));
    expect(getDraft(ctx.goalId)).toBeDefined();
  } finally {
    ctx.cleanupSpies();
  }
});

it('keeps local team first-message handoff protected across task switches and sends once', async () => {
  const teamId = 'local-team-handoff';
  const otherId = 'local-other-task';
  const text = 'Run local team task';
  const teamRow: Session = { ...session('Local team'), id: teamId, source: 'desktop' };
  const otherRow: Session = { ...session('Other local'), id: otherId, source: 'desktop' };
  const rows = new Map<string, Session>([
    [teamId, teamRow],
    [otherId, otherRow],
  ]);
  const { enqueue } = installSessionViewApi({
    platform: 'linux',
    row: teamRow,
    detail: Promise.resolve(teamRow),
    message: { id: 'lt1', sessionId: teamId, clientId: 'lt1', role: 'user', content: 'History', createdAt: teamRow.createdAt },
  });
  window.electronAPI.localDb.sessions.get = async (id: string) => rows.get(id)!;
  window.electronAPI.localDb.orcaWorkflows.getCollaborationSettings = async () => ({
    workerHardLimit: 10,
    workerSoftLimit: 5,
  });
  const enableStarted = Promise.withResolvers<void>();
  const enableGate = Promise.withResolvers<Awaited<ReturnType<typeof window.electronAPI.maker.enableOrca>>>();
  window.electronAPI.maker.enableOrca = vi.fn(async () => {
    enableStarted.resolve();
    return enableGate.promise;
  });

  const localTeam: NewTaskTeamDraft = {
    version: 1,
    hostDeviceId: null,
    draft: { members: [], pinnedDevices: [], customRoles: [] },
    members: [
      {
        id: 'worker-1',
        form: {
          role: 'developer',
          agent: 'codex',
          model: 'fixture-model',
          providerId: null,
          initialTask: '',
        },
      },
    ],
  };
  setPending(teamId, { text, newTaskTeam: localTeam });
  rememberRecoverableHandoff(teamId, 'message', text);

  const toastInfo = vi.spyOn(toast, 'info');
  await i18n.changeLanguage('zh-CN');
  const renderView = (id: string) => (
    <ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${id}`]}>
        <CCAgentSessionView sessionIdProp={id} sessionSnapshotProp={rows.get(id)!} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>
  );
  const view = render(renderView(teamId));
  try {
    await enableStarted.promise;
    await waitFor(() => expect(worktreeCreationStore.get(teamId)).toEqual({ status: 'handing-off-first-input' }));

    view.rerender(renderView(otherId));
    await waitFor(() => expect(view.container.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('true'));

    view.rerender(renderView(teamId));
    await waitFor(() => expect(view.container.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('false'));
    expect(getDraftPresence(teamId)).toBe(false);
    expect(toastInfo).not.toHaveBeenCalled();

    await act(async () => {
      enableGate.resolve({
        teamId: 'team-local-1',
        workerId: 'w-local-1',
        workerSessionId: 'ws-local-1',
        dispatched: true,
        workerPermissionMode: 'auto',
        uiAssignmentSnapshotBeforeMs: 0,
      });
    });
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(worktreeCreationStore.get(teamId)).toBeUndefined());
    expect(getDraftPresence(teamId)).toBe(false);
    expect(toastInfo).not.toHaveBeenCalled();
  } finally {
    clearDraft(teamId);
    clearDraft(otherId);
    toastInfo.mockRestore();
  }
});

it('keeps remote normal message handoff protected across task switches and sends once', async () => {
  const remoteMsgId = 'remote-msg-handoff';
  const otherId = 'remote-msg-other';
  const text = 'Send remote message';
  const remoteRow: Session = {
    ...session('Remote msg'),
    id: remoteMsgId,
    source: 'desktop',
    deviceLinkDeviceId: 'new-home',
    deviceLinkDeviceName: 'New home',
  };
  const otherRow: Session = { ...session('Other task'), id: otherId, source: 'desktop' };
  const rows = new Map<string, Session>([
    [remoteMsgId, remoteRow],
    [otherId, otherRow],
  ]);
  const { invoke } = installSessionViewApi(
    {
      platform: 'linux',
      row: otherRow,
      detail: Promise.resolve(otherRow),
      message: { id: 'rmo1', sessionId: otherId, clientId: 'rmo1', role: 'user', content: 'Other', createdAt: otherRow.createdAt },
    },
    remoteRow,
  );
  window.electronAPI.localDb.sessions.get = async (id: string) => rows.get(id)!;
  remoteProjectsStore.setDeviceSessions('new-home', 'New home', [remoteRow], 'active');
  remoteProjectsStore.setCreationPreview({
    row: remoteRow,
    message: { id: 'preview-1', clientId: 'preview-1', role: 'user', content: text, createdAt: remoteRow.createdAt },
    handedOff: true,
  });

  const enableStarted = Promise.withResolvers<void>();
  const enableGate = Promise.withResolvers<{ workerSessionId: string; dispatched: boolean }>();
  const enqueueCalls: unknown[][] = [];
  const originalInvoke = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (device: string, channel: string, args?: unknown[]) => {
    if (device === 'new-home' && channel === 'maker:get-capabilities') {
      return { ...h.capabilities, supportsOrcaWorkerPermissionMode: true };
    }
    if (device === 'new-home' && channel === 'maker:session:enable-orca') {
      enableStarted.resolve();
      return enableGate.promise;
    }
    if (device === 'new-home' && channel === 'maker:input:enqueue') {
      enqueueCalls.push(args ?? []);
    }
    return originalInvoke(device, channel, args);
  });

  setPending(remoteMsgId, {
    text,
    remoteCollab: {
      deviceId: 'new-home',
      pendingLeadInput: text,
      options: { workerAgent: 'codex' },
    },
  });
  rememberRecoverableHandoff(remoteMsgId, 'message', text);

  const toastInfo = vi.spyOn(toast, 'info');
  await i18n.changeLanguage('zh-CN');
  const renderView = (id: string) => (
    <ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${id}`]}>
        <CCAgentSessionView sessionIdProp={id} sessionSnapshotProp={rows.get(id)!} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>
  );
  const view = render(renderView(remoteMsgId));
  try {
    await enableStarted.promise;
    await waitFor(() => expect(view.container.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('false'));

    view.rerender(renderView(otherId));
    await waitFor(() => expect(view.container.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('true'));

    view.rerender(renderView(remoteMsgId));
    await waitFor(() => expect(view.container.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('false'));
    expect(getDraftPresence(remoteMsgId)).toBe(false);
    expect(toastInfo).not.toHaveBeenCalled();

    await act(async () => {
      enableGate.resolve({ workerSessionId: 'worker-msg-1', dispatched: true });
    });
    await waitFor(() => expect(enqueueCalls).toHaveLength(1));
    await waitFor(() => expect(view.container.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('true'));
    expect(getDraftPresence(remoteMsgId)).toBe(false);
    expect(toastInfo).not.toHaveBeenCalled();
  } finally {
    clearDraft(remoteMsgId);
    clearDraft(otherId);
    toastInfo.mockRestore();
  }
});

function findReplyAfterComposerFocus(content: string) {
  return waitFor(() => {
    const composer = document.querySelector('[contenteditable="true"]');
    expect(composer).not.toBeNull();
    expect(document.activeElement).toBe(composer);
    return screen.getByText(content);
  }, { timeout: 4_000 });
}

it('carries the current Pi SDK error from the stream to live details and diagnosis before reload', async () => {
  const row: Session = { ...session('Live failure'), id: 'live-pi-error', source: 'desktop', agentKind: 'pi' };
  const message = { id: 'stored', sessionId: row.id, clientId: 'input', role: 'user', content: 'Check image', createdAt: row.createdAt };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message });
  const prefill = vi.spyOn(diagnosis, 'prefillErrorDiagnosisDraft').mockReturnValue({ workspacePrompt: 'dialogue' });
  sessionsStore.reset();
  try {
    await sessionsStore.ensureByFilter('active');
    await i18n.changeLanguage('zh-CN');
    const view = renderSessionView(row.id);
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).historyLoaded).toBe(true));
    const explanation = 'Image exceeds the request limit';
    const emitError = (requestId: string) => act(async () => makerChatStore.__applyStreamEventForTest(row.id, {
      sessionId: row.id, type: 'error', source: 'pi', data: {
        isTerminal: true, message: '400: ' + explanation, errorStatus: 400,
        sdkError: '400 ' + JSON.stringify({ error: { message: explanation, code: 'body_limit', param: 'images' }, request_id: requestId }),
      },
    }));
    await emitError('req_first');
    expect(makerChatStore.getShellLightSnapshot(row.id).errorSdkError).toContain('req_first');
    expect(await view.findByText(explanation)).toBeTruthy();
    await emitError('req_latest');
    fireEvent.click(view.getByText(i18n.t('chat.errorBanner.networkShowRaw')));
    expect(view.getByText(/req_latest/).textContent).toContain('body_limit');
    expect(view.queryByText(/req_first/)).toBeNull();
    fireEvent.click(view.getByText(i18n.t('chat.errorBanner.diagnose')));
    const prompt = prefill.mock.calls[0][0];
    expect(prompt).toContain('req_latest');
    expect(prompt).toContain('images');
    expect(prompt).not.toContain('req_first');
  } finally {
    cleanup();
    prefill.mockRestore();
    sessionsStore.reset();
  }
});

it.each([
  { source: 'history', matches: true },
  { source: 'history', matches: false },
  { source: 'cached', matches: true },
  { source: 'cached', matches: false },
  { source: 'late-session', matches: true },
])('restores Pi diagnostics only for a matching projected error row ($source, matches: $matches)', async ({ source, matches }) => {
  const loadErrorSeparately = source !== 'history';
  const detail = Promise.withResolvers<Session>();
  const row: Session = { ...session('Restored failure'), id: `restored-pi-error-${source}-${matches}`, source: 'desktop', agentKind: 'pi' };
  if (source !== 'late-session') detail.resolve(row);
  const explanation = 'Image exceeds the request limit';
  const savedError = '400: ' + explanation;
  const error = matches ? savedError : '400: Input dispatch failed';
  const sdkError = '400 ' + JSON.stringify({ error: { message: explanation, code: 'body_limit', param: 'images' }, request_id: 'req_restored' });
  const message = { id: 'stored', sessionId: row.id, clientId: 'error-row', role: 'error', content: savedError, createdAt: row.createdAt };
  installSessionViewApi({ platform: 'win32', row, detail: detail.promise, message, sdkError, loadErrorSeparately,
    projection: { error, errorPersistId: message.clientId, errorInstanceId: 'restored-instance' } });
  const prefill = vi.spyOn(diagnosis, 'prefillErrorDiagnosisDraft').mockReturnValue({ workspacePrompt: 'dialogue' });
  sessionsStore.reset();
  try {
    await sessionsStore.ensureByFilter('active');
    await i18n.changeLanguage('zh-CN');
    if (source === 'cached') {
      makerChatStore.ensureInitialMessages(row.id);
      await waitFor(() => expect(makerChatStore.getSnapshot(row.id).historyLoaded).toBe(true));
    }
    const view = renderSessionView(row.id);
    if (source === 'late-session') {
      await waitFor(() => expect(makerChatStore.getSnapshot(row.id).errorPersistId).toBe(message.clientId));
      detail.resolve(row);
    }
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id)).toMatchObject({
      historyLoaded: true, error, errorPersistId: message.clientId,
      ...(loadErrorSeparately
        ? { messages: [], liveErrorPersistedRow: { clientId: message.clientId, sdkError } }
        : { messages: [expect.objectContaining({ clientId: message.clientId, sdkError })] }),
    }));
    if (matches) expect(await view.findByText(explanation)).toBeTruthy();
    expect(view.queryByText(/req_restored/)).toBeNull();
    fireEvent.click(await view.findByText(i18n.t('chat.errorBanner.networkShowRaw')));
    fireEvent.click(view.getByText(i18n.t('chat.errorBanner.diagnose')));
    if (matches) {
      expect(view.getByText(/req_restored/).textContent).toContain('body_limit');
      expect(prefill.mock.calls[0][0]).toContain('req_restored');
    } else {
      expect(view.queryByText(/req_restored/)).toBeNull();
      expect(prefill.mock.calls[0][0]).toContain('Input dispatch failed');
      expect(prefill.mock.calls[0][0]).not.toContain('req_restored');
    }
  } finally {
    cleanup();
    prefill.mockRestore();
    sessionsStore.reset();
  }
});
it('keeps the real session composer writable and sends to the new home with an offline former copy first', async () => {
  const { invoke } = installSessionViewApi();
  formerCopyFirst();
  remoteProjectsStore.pinSessionOrigin('new-home', 'migrated-canonical');
  await i18n.changeLanguage('zh-CN');
  renderSessionView('migrated-canonical');
  const editor = await waitFor(() => {
    const input = document.querySelector<HTMLElement>('[contenteditable="true"]');
    if (!input) throw new Error('Waiting for the verified remote composer');
    return input;
  });
  const user = userEvent.setup();
  await user.click(editor);
  await user.type(editor, 'Continue on the new home');
  await user.keyboard('{Enter}');
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('new-home', 'maker:input:enqueue', expect.any(Array)));
  expect(invoke.mock.calls.some(([device]) => device === 'former-home')).toBe(false);
  expect(remoteProjectsStore.getDeviceSessions('former-home')).toHaveLength(1);
});

it.each(['approval.approve', 'composer.submit'] as const)('requires the loaded group preview for %s', async commandId => {
  const row = { ...session('Group chat'), id: randomUUID() };
  const message = { id: 'reply', sessionId: row.id, clientId: 'prior-reply', role: 'assistant',
    content: 'Generated image', createdAt: row.createdAt };
  installSessionViewApi({ platform: 'linux', row, detail: Promise.resolve(row), message, turnInProgress: true });
  const resolve = vi.fn(async () => ({ accepted: true as const }));
  window.electronAPI.maker.resolveInteraction = resolve;
  window.electronAPI.maker.getPendingInteractions = async () => [{ request: {
    kind: 'permission', requestId: 'avatar', toolName: 'cindy.group.avatar',
    description: 'Change group picture', input: { preview: 'data:image/jpeg;base64,YQ==' },
  } }];
  const unsubscribe = () => () => {};
  Object.assign(window.electronAPI.maker, { onEvent: unsubscribe, onInputProjection: unsubscribe, onStatusChanged: unsubscribe });
  Object.assign(window.electronAPI.localDb, { onMessagesDeleted: unsubscribe, onSessionErrorPersisted: unsubscribe });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  try {
    render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${row.id}`]}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    const preview = await screen.findByAltText('Change group picture');
    const approve = () => act(async () => dispatchInputDeviceAction({ type: 'command', commandId }));
    await approve();
    expect(resolve).not.toHaveBeenCalled();
    fireEvent.load(preview);
    await approve();
    expect(resolve).toHaveBeenCalledExactlyOnceWith('avatar', expect.objectContaining({
      kind: 'permission', behavior: 'allow', updatedInput: { groupAvatarPreview: 'avatar' },
    }));
  } finally {
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
  }
});

it.each(['selection', '/side'])('opens a companion follow-up via %s while the main turn runs', async entry => {
  const row: Session = {
    ...session('Companion chat'), id: `companion-${randomUUID()}`,
    providerId: 'fixture-provider', companion: { id: 'companion', role: 'canonical' },
  };
  const message = {
    id: 'reply', sessionId: row.id, clientId: 'prior-reply', role: 'assistant',
    content: 'Select these words only', createdAt: row.createdAt,
  };
  const { createSideChat, enqueue } = installSessionViewApi({
    platform: 'linux', row, detail: Promise.resolve(row), message, turnInProgress: true,
  });
  h.providers = [{
    id: 'fixture-provider', name: 'Fixture', source: 'user', connected: true, agents: ['codex'], auth: { method: 'none' },
    routing: { codex: { upstream: 'https://example.test', authStrategy: 'api-key-header' } },
    models: { codex: [{ id: row.model, name: 'Fixture', mode: 'chat', contextWindow: 200000, efforts: [], defaultEffort: null, effortsUnknown: false }] },
  }];
  await i18n.changeLanguage('en');
  const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${row.id}`]}>
      <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  const reply = await findReplyAfterComposerFocus(message.content);
  const user = userEvent.setup();
  if (entry === 'selection') {
    const rects = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue(
      [new DOMRect(20, 50, 90, 16)] as unknown as DOMRectList,
    );
    try {
      const range = document.createRange();
      range.setStart(reply.firstChild!, 7);
      range.setEnd(reply.firstChild!, 18);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      expect(selection.toString()).toBe('these words');
      fireEvent.mouseUp(reply);
      await user.click(await screen.findByRole('button', { name: 'Side chat' }));
    } finally {
      window.getSelection()!.removeAllRanges();
      rects.mockRestore();
    }
  } else {
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
    try {
      const editor = view.container.querySelector<HTMLElement>('[contenteditable="true"]')!;
      await user.type(editor, '/side Explain further{Enter}');
      await waitFor(() => {
        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(createSideChat).toHaveBeenCalledTimes(1);
      });
    } finally {
      if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  }
  await waitFor(() => expect(createSideChat).toHaveBeenCalledTimes(1));
  expect(createSideChat.mock.calls[0][0]).toBe(row.id);
  const tab = getBucket(row.id).tabs.find(tab => tab.kind === 'side-chat')!;
  const draftKey = getPendingSideChat(tab.id)!.draftKey;
  if (entry === 'selection') {
    expect(getDraft(draftKey)?.text).toEqual(appendQuoteToComposerDocument(null, { text: 'these words' }));
  } else {
    expect(JSON.stringify(getDraft(draftKey)?.text)).toContain('Explain further');
  }
  expect(enqueue).not.toHaveBeenCalled();
  expect(screen.getByText(message.content)).toBe(reply);
});

it.each(['selection', '/side'])('does not offer a side chat from a hidden companion main chat via %s', async entry => {
  h.botProfiles = [{ id: 'companion', name: 'Companion', enabled: true, status: 'active', hiddenAt: 123 } as BotProfile];
  const row: Session = {
    ...session('Hidden companion chat'), id: `hidden-companion-${randomUUID()}`,
    providerId: 'fixture-provider', companion: { id: 'companion', role: 'canonical' },
  };
  const message = {
    id: 'reply', sessionId: row.id, clientId: 'prior-reply', role: 'assistant',
    content: 'Select these words only', createdAt: row.createdAt,
  };
  const { createSideChat } = installSessionViewApi({
    platform: 'linux', row, detail: Promise.resolve(row), message, turnInProgress: true,
  });
  h.providers = [{
    id: 'fixture-provider', name: 'Fixture', source: 'user', connected: true, agents: ['codex'], auth: { method: 'none' },
    routing: { codex: { upstream: 'https://example.test', authStrategy: 'api-key-header' } },
    models: { codex: [{ id: row.model, name: 'Fixture', mode: 'chat', contextWindow: 200000, efforts: [], defaultEffort: null, effortsUnknown: false }] },
  }];
  await i18n.changeLanguage('en');
  const info = vi.spyOn(toast, 'info').mockImplementation(() => '');
  try {
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${row.id}`]}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    const reply = await findReplyAfterComposerFocus(message.content);
    const user = userEvent.setup();
    if (entry === 'selection') {
      const rects = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue(
        [new DOMRect(20, 50, 90, 16)] as unknown as DOMRectList,
      );
      try {
        const range = document.createRange();
        range.setStart(reply.firstChild!, 7);
        range.setEnd(reply.firstChild!, 18);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        fireEvent.mouseUp(reply);
        await screen.findByRole('button', { name: 'Add to chat' });
        expect(screen.queryByRole('button', { name: 'Side chat' })).toBeNull();
      } finally {
        window.getSelection()!.removeAllRanges();
        rects.mockRestore();
      }
    } else {
      const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
      try {
        const editor = view.container.querySelector<HTMLElement>('[contenteditable="true"]')!;
        await user.type(editor, '/side Explain further{Enter}');
        await waitFor(() => expect(info).toHaveBeenCalledWith('Open a side chat from the main session.'));
      } finally {
        if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll);
        else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
    expect(createSideChat).not.toHaveBeenCalled();
  } finally {
    info.mockRestore();
  }
});

it.each([
  ['hidden', { status: 'active', hiddenAt: 123 }],
  ['paused', { status: 'paused', hiddenAt: null }],
])('still syncs existing side chats while viewing a %s companion main chat', async (label, profile) => {
  h.botProfiles = [{ id: 'companion', name: 'Companion', enabled: true, ...profile } as BotProfile];
  const row: Session = {
    ...session('Hidden companion chat'), id: `hidden-companion-restore-${label}`,
    providerId: 'fixture-provider', companion: { id: 'companion', role: 'canonical' },
  };
  const message = {
    id: 'reply', sessionId: row.id, clientId: 'prior-reply', role: 'assistant',
    content: 'Existing side chats', createdAt: row.createdAt,
  };
  const { listSideChats } = installSessionViewApi({
    platform: 'linux', row, detail: Promise.resolve(row), message, sideChats: [{ id: 'existing-child' }],
  });
  await i18n.changeLanguage('en');
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${row.id}`]}>
      <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  await waitFor(() => expect(listSideChats).toHaveBeenCalledWith(row.id));
  await waitFor(() => expect(getBucket(row.id).tabs).toContainEqual(
    expect.objectContaining({ kind: 'side-chat', state: { sessionId: 'existing-child', deviceId: null } }),
  ));
});

const remoteLead = {
  leadDeviceId: 'lead-device', leadDeviceName: 'Studio', leadSessionId: 'lead-session', leadTitle: 'Team', workerLabel: 'worker',
};

it.each(['archived', 'active'] as const)('locks execution-device Worker history opened %s and preserves its draft', async status => {
  const row: Session = {
    ...session('Execution history'), id: `worker-history-${status}`, status, source: 'desktop', orcaRole: null,
    orcaRemoteLead: status === 'active' ? remoteLead : { ...remoteLead, releasedAt: 1, runtimeClosed: true },
  };
  const message = { id: 'stored', sessionId: row.id, clientId: 'hit', role: 'user', content: 'Stored message', createdAt: row.createdAt };
  const { listeners, enqueue } = installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message });
  const patch = (changes: Partial<Session>) => act(() => {
    for (const notify of listeners) notify({ sessionId: row.id, patch: changes });
  });
  await i18n.changeLanguage('zh-CN');
  const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${row.id}`]}>
      <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  await view.findByText(message.content);
  const editor = view.container.querySelector<HTMLElement>('.ProseMirror')!;
  const user = userEvent.setup();
  const draft = status === 'active' ? 'Keep this' : '';
  if (status === 'active') {
    await user.type(editor, draft);
    expect(editor.textContent).toBe(draft);
    patch({ status: 'archived' });
  }
  await waitFor(() => expect(editor.getAttribute('contenteditable')).toBe('false'));
  const send = view.getByRole('button', { name: i18n.t('newChat.sendButton.send') });
  expect(send.hasAttribute('disabled')).toBe(true);
  await user.click(editor);
  await user.keyboard('ignored{Enter}{Control>}{Enter}{/Control}');
  await user.paste('ignored');
  await user.click(send);
  expect(enqueue).not.toHaveBeenCalled();
  expect(editor.textContent).toBe(draft);
  patch({ status: 'archived', orcaRemoteLead: null });
  await waitFor(() => expect(editor.getAttribute('contenteditable')).toBe('true'));
  expect(editor.textContent).toBe(draft);
});

const missingUserQuery = 'template: No user query found in messages.';

it.each([
  { scenario: 'near the 32K window after a large tool result', inputTokens: 32_042, detail: missingUserQuery, expectGuidance: true },
  { scenario: 'well below the window after a short tool result', inputTokens: 2_048, detail: missingUserQuery, expectGuidance: false },
  { scenario: 'near the window with a different provider failure', inputTokens: 32_042, detail: 'model runner stopped', expectGuidance: false },
])('handles an Ollama 500 $scenario in the Pi task', async ({ inputTokens, detail, expectGuidance }) => {
  const model = 'qwen3.6:35b-a3b-q4_K_M';
  const provider = MANAGED_OLLAMA_PROVIDER_ID;
  const row: Session = {
    ...session('Ollama task'), id: 'ollama-task', agentKind: 'pi', providerId: provider,
    model, source: 'desktop', contextWindow: 32_768,
  };
  const prompt = { id: 'user', clientId: 'user', sessionId: row.id, role: 'user',
    content: '继续检查日志', createdAt: row.createdAt };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message: prompt });
  type MakerApi = typeof window.electronAPI.maker;
  const events = new Set<Parameters<MakerApi['onEvent']>[0]>();
  const unsubscribe = () => () => {};
  Object.assign(window.electronAPI.maker, {
    onEvent: (listener: Parameters<MakerApi['onEvent']>[0]) => {
      events.add(listener);
      return () => events.delete(listener);
    },
    onInputProjection: unsubscribe, onStatusChanged: unsubscribe,
  });
  Object.assign(window.electronAPI.localDb.messages, { onCreated: unsubscribe, onDeleted: unsubscribe, onErrorPersisted: unsubscribe });

  const ctx = createPiTranslateContext(createConsoleLogger(), { model });
  ctx.contextWindow = row.contextWindow;
  const queue = createAsyncQueue<AgentEvent>();
  const push = vi.spyOn(queue, 'push');
  const selection = { role: 'assistant', api: 'openai-completions', provider, model };
  translatePiEvent({ type: 'agent_start' }, queue, ctx);
  for (const [index, input] of [1_024, inputTokens].entries()) {
    const id = `read_${index}`;
    translatePiEvent({ type: 'message_end', message: {
      ...selection, stopReason: 'toolUse', content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `log-${index}` } }],
      usage: { input, output: 20, cacheRead: 0, cacheWrite: 0 },
    } }, queue, ctx);
    translatePiEvent({ type: 'tool_execution_end', toolName: 'read', toolCallId: id, result: { content: [
      { type: 'text', text: ' item'.repeat(index === 1 && inputTokens === 32_042 ? 33_500 : 10) },
    ] } }, queue, ctx);
  }
  translatePiEvent({ type: 'message_end', message: {
    ...selection, stopReason: 'error', content: [], errorMessage: `500 ${JSON.stringify({ error: { message: detail } })}`,
  } }, queue, ctx);
  translatePiEvent({ type: 'agent_settled' }, queue, ctx);

  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={['/cc-agent/ollama-task']}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    await view.findByText(prompt.content);
    await act(async () => {
      for (const [event] of push.mock.calls) {
        for (const notify of events) notify({ sessionId: row.id, event });
      }
    });

    const notices = [...view.container.querySelectorAll('[data-notice-tone]')];
    const noticeText = notices.map(notice => notice.textContent).join(' ');
    if (expectGuidance) {
      expect(noticeText).toMatch(/上下文/);
      expect(noticeText).toMatch(/压缩|新建任务|缩小|分段|精简/);
    } else {
      expect(view.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy();
      expect(view.getByRole('button', { name: i18n.t('chat.errorBanner.networkShowRaw') })).toBeTruthy();
      expect(noticeText).not.toMatch(/上下文/);
    }
  } finally {
    cleanup();
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
  }
});

it.each([
  {
    scenario: 'an old Pi Ollama task saved with the nominal window reopens after the catalog refresh',
    savedWindow: 262_144,
    savedProviderId: MANAGED_OLLAMA_PROVIDER_ID,
    currentProviderId: MANAGED_OLLAMA_PROVIDER_ID,
    expectGuidance: true,
  },
  {
    scenario: 'a reopened Pi task keeps a custom Ollama template error after switching to built-in Ollama',
    savedWindow: 32_768,
    savedProviderId: 'custom-ollama',
    currentProviderId: MANAGED_OLLAMA_PROVIDER_ID,
    expectGuidance: false,
  },
  {
    scenario: 'a reopened Pi task keeps built-in Ollama guidance for an old error after switching to custom Ollama',
    savedWindow: 262_144,
    savedProviderId: MANAGED_OLLAMA_PROVIDER_ID,
    currentProviderId: 'custom-ollama',
    expectGuidance: true,
  },
])('handles $scenario', async ({ savedWindow, savedProviderId, currentProviderId, expectGuidance }) => {
  const model = 'qwen3.6:35b-a3b-q4_K_M';
  h.providers = [{
    id: MANAGED_OLLAMA_PROVIDER_ID, name: 'Ollama', source: 'user', connected: true,
    auth: { method: 'none' }, agents: ['pi'], routing: { pi: {} },
    models: { pi: [{ id: model, name: model, contextWindow: 32_768, contextWindowVerified: true, efforts: [], defaultEffort: null }] },
  } as unknown as ProviderView];
  const row: Session = {
    ...session('Reopened Ollama task'), id: 'reopened-ollama-task', agentKind: 'pi',
    providerId: currentProviderId, model, source: 'desktop',
    contextWindow: savedWindow, contextTokens: 32_042,
  };
  const prompt = { id: 'user', sessionId: row.id, clientId: 'user', role: 'user',
    content: '继续检查日志', createdAt: row.createdAt };
  const savedError = {
    id: 'error', sessionId: row.id, clientId: 'error', role: 'error',
    content: { message: `500 ${JSON.stringify({ error: { message: missingUserQuery } })}`, providerId: savedProviderId },
    createdAt: new Date(Date.parse(row.createdAt) + 1_000).toISOString(),
  };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message: prompt });
  window.electronAPI.localDb.messages.list = async () => [prompt, savedError] as never;
  const unsubscribe = () => () => {};
  Object.assign(window.electronAPI.localDb.messages, { onCreated: unsubscribe, onDeleted: unsubscribe, onErrorPersisted: unsubscribe });
  Object.assign(window.electronAPI.localDb, { onMessagesDeleted: unsubscribe, onSessionErrorPersisted: unsubscribe });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={['/cc-agent/reopened-ollama-task']}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    await view.findByText(prompt.content);
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).messages.some(item => item.clientId === savedError.clientId)).toBe(true));
    const tailNotice = await waitFor(() => {
      const notice = [...view.container.querySelectorAll('[data-notice-tone]')]
        .find(el => el.getAttribute('data-testid') !== 'error-message-card');
      expect(notice).toBeTruthy();
      return notice!;
    });
    const noticeText = tailNotice.textContent ?? '';
    if (expectGuidance) {
      expect(noticeText).toMatch(/上下文/);
      expect(noticeText).toMatch(/压缩|新建任务|缩小|分段|精简/);
    } else {
      expect(view.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy();
      expect(view.getByRole('button', { name: i18n.t('chat.errorBanner.networkShowRaw') })).toBeTruthy();
      expect(noticeText).not.toMatch(/上下文/);
    }
  } finally {
    cleanup();
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
  }
});

it.each([
  {
    scenario: 'a reopened Pi task keeps a live custom Ollama template error after switching to built-in Ollama',
    savedProviderId: 'custom-ollama',
    currentProviderId: MANAGED_OLLAMA_PROVIDER_ID,
    savedWindow: 32_768,
    expectGuidance: false,
  },
  {
    scenario: 'a reopened Pi task shows guidance for a live built-in Ollama template error',
    savedProviderId: MANAGED_OLLAMA_PROVIDER_ID,
    currentProviderId: MANAGED_OLLAMA_PROVIDER_ID,
    savedWindow: 32_768,
    expectGuidance: true,
  },
  {
    scenario: 'a reopened Pi task keeps built-in Ollama guidance for a live error after switching to custom Ollama',
    savedProviderId: MANAGED_OLLAMA_PROVIDER_ID,
    currentProviderId: 'custom-ollama',
    savedWindow: 262_144,
    expectGuidance: true,
  },
])('handles $scenario projected by the host input queue', async ({ savedProviderId, currentProviderId, savedWindow, expectGuidance }) => {
  const model = 'qwen3.6:35b-a3b-q4_K_M';
  h.providers = [{
    id: MANAGED_OLLAMA_PROVIDER_ID, name: 'Ollama', source: 'user', connected: true,
    auth: { method: 'none' }, agents: ['pi'], routing: { pi: {} },
    models: { pi: [{ id: model, name: model, contextWindow: 32_768, contextWindowVerified: true, efforts: [], defaultEffort: null }] },
  } as unknown as ProviderView];
  const row: Session = {
    ...session('Reopened live Ollama task'), id: 'reopened-live-ollama-task', agentKind: 'pi',
    providerId: currentProviderId, model, source: 'desktop',
    contextWindow: savedWindow, contextTokens: 32_042,
  };
  const prompt = { id: 'user', sessionId: row.id, clientId: 'user', role: 'user',
    content: '继续检查日志', createdAt: row.createdAt };
  const savedError = {
    id: 'error', sessionId: row.id, clientId: 'error', role: 'error',
    content: { message: `500 ${JSON.stringify({ error: { message: missingUserQuery } })}`, providerId: savedProviderId },
    createdAt: new Date(Date.parse(row.createdAt) + 1_000).toISOString(),
  };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message: prompt });
  window.electronAPI.localDb.messages.list = async () => [prompt, savedError] as never;
  window.electronAPI.localDb.messages.aroundClientId = async () => [savedError] as never;
  const unsubscribe = () => () => {};
  const projections = new Set<(projection: AgentInputProjection) => void>();
  Object.assign(window.electronAPI.maker, {
    onInputProjection: (listener: (projection: AgentInputProjection) => void) => {
      projections.add(listener);
      return () => projections.delete(listener);
    },
    onStatusChanged: unsubscribe, persistTurnErrorDeferred: vi.fn(async () => undefined),
  });
  Object.assign(window.electronAPI.localDb.messages, { onCreated: unsubscribe, onDeleted: unsubscribe, onErrorPersisted: unsubscribe });
  Object.assign(window.electronAPI.localDb, { onMessagesDeleted: unsubscribe, onSessionErrorPersisted: unsubscribe });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={['/cc-agent/reopened-live-ollama-task']}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    await view.findByText(prompt.content);
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).messages.some(item => item.clientId === savedError.clientId)).toBe(true));
    const projected: AgentInputProjection = {
      ...await window.electronAPI.maker.input.getProjection(row.id),
      error: savedError.content.message,
      errorPersistId: savedError.clientId,
      errorReason: null,
      errorRetryText: null,
    };
    act(() => { for (const notify of projections) notify(projected); });
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).error).toBe(savedError.content.message));
    const notice = await waitFor(() => {
      const el = [...view.container.querySelectorAll('[data-notice-tone]')]
        .find(node => node.getAttribute('data-testid') !== 'error-message-card');
      expect(el).toBeTruthy();
      return el!;
    });
    const noticeText = notice.textContent ?? '';
    if (expectGuidance) {
      expect(noticeText).toMatch(/上下文/);
      expect(noticeText).toMatch(/压缩|新建任务|缩小|分段|精简/);
    } else {
      expect(view.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy();
      expect(noticeText).not.toMatch(/上下文/);
    }
  } finally {
    cleanup();
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
  }
});

it.each([
  {
    scenario: 'a reopened Pi task keeps a live custom Ollama template error while its persisted row is still loading',
    savedProviderId: 'custom-ollama',
    expectGuidance: false,
  },
  {
    scenario: 'a reopened Pi task shows guidance for a live built-in Ollama template error once its persisted row loads',
    savedProviderId: MANAGED_OLLAMA_PROVIDER_ID,
    expectGuidance: true,
  },
])('handles $scenario', async ({ savedProviderId, expectGuidance }) => {
  const model = 'qwen3.6:35b-a3b-q4_K_M';
  h.providers = [{
    id: MANAGED_OLLAMA_PROVIDER_ID, name: 'Ollama', source: 'user', connected: true,
    auth: { method: 'none' }, agents: ['pi'], routing: { pi: {} },
    models: { pi: [{ id: model, name: model, contextWindow: 32_768, contextWindowVerified: true, efforts: [], defaultEffort: null }] },
  } as unknown as ProviderView];
  const row: Session = {
    ...session('Reopened delayed Ollama task'), id: 'reopened-delayed-ollama-task', agentKind: 'pi',
    providerId: MANAGED_OLLAMA_PROVIDER_ID, model, source: 'desktop',
    contextWindow: 32_768, contextTokens: 32_042,
  };
  const prompt = { id: 'user', sessionId: row.id, clientId: 'user', role: 'user',
    content: '继续检查日志', createdAt: row.createdAt };
  const savedError = {
    id: 'error', sessionId: row.id, clientId: 'error', role: 'error',
    content: { message: `500 ${JSON.stringify({ error: { message: missingUserQuery } })}`, providerId: savedProviderId },
    createdAt: new Date(Date.parse(row.createdAt) + 1_000).toISOString(),
  };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message: prompt });
  window.electronAPI.localDb.messages.list = async () => [prompt] as never;
  const rowRead = Promise.withResolvers<Array<typeof savedError>>();
  window.electronAPI.localDb.messages.aroundClientId = async () => rowRead.promise as never;
  const unsubscribe = () => () => {};
  const projections = new Set<(projection: AgentInputProjection) => void>();
  Object.assign(window.electronAPI.maker, {
    onInputProjection: (listener: (projection: AgentInputProjection) => void) => {
      projections.add(listener);
      return () => projections.delete(listener);
    },
    onStatusChanged: unsubscribe, persistTurnErrorDeferred: vi.fn(async () => undefined),
  });
  Object.assign(window.electronAPI.localDb.messages, { onCreated: unsubscribe, onDeleted: unsubscribe, onErrorPersisted: unsubscribe });
  Object.assign(window.electronAPI.localDb, { onMessagesDeleted: unsubscribe, onSessionErrorPersisted: unsubscribe });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={['/cc-agent/reopened-delayed-ollama-task']}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    await view.findByText(prompt.content);
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).historyLoaded).toBe(true));
    const projected: AgentInputProjection = {
      ...await window.electronAPI.maker.input.getProjection(row.id),
      error: savedError.content.message,
      errorPersistId: savedError.clientId,
      errorReason: null,
      errorRetryText: null,
    };
    act(() => { for (const notify of projections) notify(projected); });
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).error).toBe(savedError.content.message));
    const liveNotices = () => [...view.container.querySelectorAll('[data-notice-tone]')]
      .filter(node => node.getAttribute('data-testid') !== 'error-message-card')
      .map(node => node.textContent ?? '').join(' ');
    await waitFor(() => expect(view.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy());
    expect(liveNotices()).not.toMatch(/上下文/);
    await act(async () => { rowRead.resolve([savedError]); await rowRead.promise; });
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).liveErrorPersistedRow?.clientId).toBe(savedError.clientId));
    if (expectGuidance) {
      await waitFor(() => expect(liveNotices()).toMatch(/上下文/));
      expect(liveNotices()).toMatch(/压缩|新建任务|缩小|分段|精简/);
    } else {
      expect(view.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy();
      expect(liveNotices()).not.toMatch(/上下文/);
    }
  } finally {
    cleanup();
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
  }
});

it.each([
  {
    scenario: 'a reopened Pi task keeps a custom Ollama template error generic after an empty persisted row read',
    savedProviderId: 'custom-ollama',
    expectGuidance: false,
  },
  {
    scenario: 'a reopened Pi task shows guidance for a built-in Ollama template error only after a later persisted row read',
    savedProviderId: MANAGED_OLLAMA_PROVIDER_ID,
    expectGuidance: true,
  },
])('handles $scenario', async ({ savedProviderId, expectGuidance }) => {
  const model = 'qwen3.6:35b-a3b-q4_K_M';
  h.providers = [{
    id: MANAGED_OLLAMA_PROVIDER_ID, name: 'Ollama', source: 'user', connected: true,
    auth: { method: 'none' }, agents: ['pi'], routing: { pi: {} },
    models: { pi: [{ id: model, name: model, contextWindow: 32_768, contextWindowVerified: true, efforts: [], defaultEffort: null }] },
  } as unknown as ProviderView];
  const row: Session = {
    ...session('Reopened empty Ollama task'), id: 'reopened-empty-ollama-task', agentKind: 'pi',
    providerId: MANAGED_OLLAMA_PROVIDER_ID, model, source: 'desktop',
    contextWindow: 32_768, contextTokens: 32_042,
  };
  const prompt = { id: 'user', sessionId: row.id, clientId: 'user', role: 'user',
    content: '继续检查日志', createdAt: row.createdAt };
  const savedError = {
    id: 'error', sessionId: row.id, clientId: 'error', role: 'error',
    content: { message: `500 ${JSON.stringify({ error: { message: missingUserQuery } })}`, providerId: savedProviderId },
    createdAt: new Date(Date.parse(row.createdAt) + 1_000).toISOString(),
  };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message: prompt });
  window.electronAPI.localDb.messages.list = async () => [prompt] as never;
  const reads: Array<ReturnType<typeof Promise.withResolvers<Array<typeof savedError>>>> = [];
  const aroundClientId = vi.fn(() => {
    const read = Promise.withResolvers<Array<typeof savedError>>();
    reads.push(read);
    return read.promise;
  });
  window.electronAPI.localDb.messages.aroundClientId = aroundClientId as never;
  const unsubscribe = () => () => {};
  const projections = new Set<(projection: AgentInputProjection) => void>();
  let notifyErrorPersisted: ((data: unknown, ownerStamp?: unknown) => void) | undefined;
  Object.assign(window.electronAPI.maker, {
    onInputProjection: (listener: (projection: AgentInputProjection) => void) => {
      projections.add(listener);
      return () => projections.delete(listener);
    },
    onStatusChanged: unsubscribe, persistTurnErrorDeferred: vi.fn(async () => undefined),
  });
  Object.assign(window.electronAPI.localDb.messages, {
    onCreated: unsubscribe, onDeleted: unsubscribe,
    onErrorPersisted: (listener: (data: unknown, ownerStamp?: unknown) => void) => {
      notifyErrorPersisted = listener;
      return () => { if (notifyErrorPersisted === listener) notifyErrorPersisted = undefined; };
    },
  });
  Object.assign(window.electronAPI.localDb, { onMessagesDeleted: unsubscribe, onSessionErrorPersisted: unsubscribe });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={['/cc-agent/reopened-empty-ollama-task']}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    await view.findByText(prompt.content);
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).historyLoaded).toBe(true));
    const projected: AgentInputProjection = {
      ...await window.electronAPI.maker.input.getProjection(row.id),
      error: savedError.content.message,
      errorPersistId: savedError.clientId,
      errorReason: null,
      errorRetryText: null,
    };
    act(() => { for (const notify of projections) notify(projected); });
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).error).toBe(savedError.content.message));
    const liveNotices = () => [...view.container.querySelectorAll('[data-notice-tone]')]
      .filter(node => node.getAttribute('data-testid') !== 'error-message-card')
      .map(node => node.textContent ?? '').join(' ');
    await waitFor(() => expect(reads).toHaveLength(1));
    await act(async () => { reads[0].resolve([]); await reads[0].promise; });
    expect(view.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy();
    expect(liveNotices()).not.toMatch(/上下文/);
    await act(async () => {
      notifyErrorPersisted?.({ sessionId: row.id, persistId: savedError.clientId });
    });
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => { reads[1].resolve([savedError]); await reads[1].promise; });
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).liveErrorPersistedRow?.clientId).toBe(savedError.clientId));
    if (expectGuidance) {
      await waitFor(() => expect(liveNotices()).toMatch(/上下文/));
      expect(liveNotices()).toMatch(/压缩|新建任务|缩小|分段|精简/);
    } else {
      expect(view.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy();
      expect(liveNotices()).not.toMatch(/上下文/);
    }
  } finally {
    cleanup();
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
  }
});

it('keeps a reopened Pi custom Ollama template error generic when the persisted row read fails', async () => {
  const model = 'qwen3.6:35b-a3b-q4_K_M';
  h.providers = [{
    id: MANAGED_OLLAMA_PROVIDER_ID, name: 'Ollama', source: 'user', connected: true,
    auth: { method: 'none' }, agents: ['pi'], routing: { pi: {} },
    models: { pi: [{ id: model, name: model, contextWindow: 32_768, contextWindowVerified: true, efforts: [], defaultEffort: null }] },
  } as unknown as ProviderView];
  const row: Session = {
    ...session('Reopened rejected Ollama task'), id: 'reopened-rejected-ollama-task', agentKind: 'pi',
    providerId: MANAGED_OLLAMA_PROVIDER_ID, model, source: 'desktop',
    contextWindow: 32_768, contextTokens: 32_042,
  };
  const prompt = { id: 'user', sessionId: row.id, clientId: 'user', role: 'user',
    content: '继续检查日志', createdAt: row.createdAt };
  const savedError = {
    id: 'error', sessionId: row.id, clientId: 'error', role: 'error',
    content: { message: `500 ${JSON.stringify({ error: { message: missingUserQuery } })}`, providerId: 'custom-ollama' },
    createdAt: new Date(Date.parse(row.createdAt) + 1_000).toISOString(),
  };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message: prompt });
  window.electronAPI.localDb.messages.list = async () => [prompt] as never;
  const rowRead = Promise.withResolvers<Array<typeof savedError>>();
  const aroundClientId = vi.fn(async () => rowRead.promise);
  window.electronAPI.localDb.messages.aroundClientId = aroundClientId as never;
  const unsubscribe = () => () => {};
  const projections = new Set<(projection: AgentInputProjection) => void>();
  Object.assign(window.electronAPI.maker, {
    onInputProjection: (listener: (projection: AgentInputProjection) => void) => {
      projections.add(listener);
      return () => projections.delete(listener);
    },
    onStatusChanged: unsubscribe, persistTurnErrorDeferred: vi.fn(async () => undefined),
  });
  Object.assign(window.electronAPI.localDb.messages, { onCreated: unsubscribe, onDeleted: unsubscribe, onErrorPersisted: unsubscribe });
  Object.assign(window.electronAPI.localDb, { onMessagesDeleted: unsubscribe, onSessionErrorPersisted: unsubscribe });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={['/cc-agent/reopened-rejected-ollama-task']}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    await view.findByText(prompt.content);
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).historyLoaded).toBe(true));
    const projected: AgentInputProjection = {
      ...await window.electronAPI.maker.input.getProjection(row.id),
      error: savedError.content.message,
      errorPersistId: savedError.clientId,
      errorReason: null,
      errorRetryText: null,
    };
    act(() => { for (const notify of projections) notify(projected); });
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).error).toBe(savedError.content.message));
    await waitFor(() => expect(aroundClientId).toHaveBeenCalled());
    const liveNotices = () => [...view.container.querySelectorAll('[data-notice-tone]')]
      .filter(node => node.getAttribute('data-testid') !== 'error-message-card')
      .map(node => node.textContent ?? '').join(' ');
    await waitFor(() => expect(view.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy());
    expect(liveNotices()).not.toMatch(/上下文/);
    await act(async () => {
      rowRead.reject(new Error('local ipc read failed'));
      await rowRead.promise.catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(view.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy();
    expect(view.getByRole('button', { name: i18n.t('chat.errorBanner.networkShowRaw') })).toBeTruthy();
    expect(liveNotices()).not.toMatch(/上下文/);
  } finally {
    cleanup();
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
  }
});

it('keeps a reopened Pi custom Ollama template error generic on first render after returning while the persisted row read is pending', async () => {
  const model = 'qwen3.6:35b-a3b-q4_K_M';
  h.providers = [{
    id: MANAGED_OLLAMA_PROVIDER_ID, name: 'Ollama', source: 'user', connected: true,
    auth: { method: 'none' }, agents: ['pi'], routing: { pi: {} },
    models: { pi: [{ id: model, name: model, contextWindow: 32_768, contextWindowVerified: true, efforts: [], defaultEffort: null }] },
  } as unknown as ProviderView];
  const row: Session = {
    ...session('Reopened remounted Ollama task'), id: 'reopened-remounted-ollama-task', agentKind: 'pi',
    providerId: MANAGED_OLLAMA_PROVIDER_ID, model, source: 'desktop',
    contextWindow: 32_768, contextTokens: 32_042,
  };
  const prompt = { id: 'user', sessionId: row.id, clientId: 'user', role: 'user',
    content: '继续检查日志', createdAt: row.createdAt };
  const savedError = {
    id: 'error', sessionId: row.id, clientId: 'error', role: 'error',
    content: { message: `500 ${JSON.stringify({ error: { message: missingUserQuery } })}`, providerId: 'custom-ollama' },
    createdAt: new Date(Date.parse(row.createdAt) + 1_000).toISOString(),
  };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message: prompt });
  window.electronAPI.localDb.messages.list = async () => [prompt] as never;
  const reads: Array<ReturnType<typeof Promise.withResolvers<Array<typeof savedError>>>> = [];
  const aroundClientId = vi.fn(() => {
    const read = Promise.withResolvers<Array<typeof savedError>>();
    reads.push(read);
    return read.promise;
  });
  window.electronAPI.localDb.messages.aroundClientId = aroundClientId as never;
  const unsubscribe = () => () => {};
  const projections = new Set<(projection: AgentInputProjection) => void>();
  Object.assign(window.electronAPI.maker, {
    onInputProjection: (listener: (projection: AgentInputProjection) => void) => {
      projections.add(listener);
      return () => projections.delete(listener);
    },
    onStatusChanged: unsubscribe, persistTurnErrorDeferred: vi.fn(async () => undefined),
  });
  Object.assign(window.electronAPI.localDb.messages, { onCreated: unsubscribe, onDeleted: unsubscribe, onErrorPersisted: unsubscribe });
  Object.assign(window.electronAPI.localDb, { onMessagesDeleted: unsubscribe, onSessionErrorPersisted: unsubscribe });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  const renderView = () => (
    <ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={['/cc-agent/reopened-remounted-ollama-task']}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>
  );
  const liveNoticesIn = (container: HTMLElement) => [...container.querySelectorAll('[data-notice-tone]')]
    .filter(node => node.getAttribute('data-testid') !== 'error-message-card')
    .map(node => node.textContent ?? '').join(' ');
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(renderView());
    await view.findByText(prompt.content);
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).historyLoaded).toBe(true));
    const projected: AgentInputProjection = {
      ...await window.electronAPI.maker.input.getProjection(row.id),
      error: savedError.content.message,
      errorPersistId: savedError.clientId,
      errorReason: null,
      errorRetryText: null,
    };
    act(() => { for (const notify of projections) notify(projected); });
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).error).toBe(savedError.content.message));
    await waitFor(() => expect(reads).toHaveLength(1));
    await waitFor(() => expect(view.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy());
    expect(liveNoticesIn(view.container)).not.toMatch(/上下文/);
    window.electronAPI.maker.input.getProjection = async () => projected;
    view.unmount();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const commits: string[] = [];
    const remounted = render(
      <Profiler id="remounted-ollama-task" onRender={() => { commits.push(liveNoticesIn(container)); }}>
        {renderView()}
      </Profiler>,
      { container },
    );
    expect(commits[0]).toContain(i18n.t('chat.errorBanner.replyFailed'));
    expect(commits[0]).not.toMatch(/上下文/);
    await waitFor(() => expect(reads).toHaveLength(2));
    expect(liveNoticesIn(container)).not.toMatch(/上下文/);
    await act(async () => { reads[1].resolve([savedError]); await reads[1].promise; });
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).liveErrorPersistedRow?.clientId).toBe(savedError.clientId));
    expect(remounted.getByText(i18n.t('chat.errorBanner.replyFailed'))).toBeTruthy();
    expect(liveNoticesIn(container)).not.toMatch(/上下文/);
  } finally {
    cleanup();
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
  }
});

it('requests a model group switch only after automatic retries end', async () => {
  const message = 'Individual quota reached.';
  const row: Session = { ...session('Limited task'), id: 'limited-task', source: 'desktop', workspaceKind: 'dialogue', workingDir: null };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row),
    message: { id: 'stored', sessionId: row.id, clientId: 'hit', role: 'user', content: 'Stored message', createdAt: row.createdAt } });
  const events = new Set<(payload: unknown) => void>();
  const unsubscribe = () => () => {};
  const projections = new Set<(projection: AgentInputProjection) => void>();
  const switchOffer = vi.fn(async (): Promise<ModelGroupSwitchOffer> => ({ groupName: 'Backup', selection: { type: 'route', id: 'backup' },
    agentKind: 'codex', providerId: 'backup', model: 'backup-model', modelName: 'Backup model', sourceName: 'Backup source', crossEngine: false }));
  Object.assign(window.electronAPI.modelGroups, { switchOffer });
  Object.assign(window.electronAPI.maker, {
    onEvent: (listener: (payload: unknown) => void) => {
      events.add(listener);
      return () => events.delete(listener);
    },
    onInputProjection: (listener: (projection: AgentInputProjection) => void) => {
      projections.add(listener);
      return () => projections.delete(listener);
    },
    onStatusChanged: unsubscribe, persistTurnErrorDeferred: vi.fn(async () => undefined),
  });
  Object.assign(window.electronAPI.localDb, { onMessagesDeleted: unsubscribe, onSessionErrorPersisted: unsubscribe });
  const fail = (data: Record<string, unknown>) => act(async () => {
    for (const notify of events) notify({ sessionId: row.id, event: { type: 'error', source: 'acp',
      hostTurn: { runtime: 'fixture-runtime', seq: 1 },
      data: { message, reason: 'acp-usage-limit', usageLimit: true, errorStatus: 429, usageResetAt: Date.UTC(2099, 5, 15), ...data } } });
  });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${row.id}`]}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    await view.findByText('Stored message');
    const offered = { name: /Backup model/ };
    for (const retryAttempt of [1, 2, 3]) {
      await fail({ isTerminal: false, willRetry: true, retryAttempt, maxRetries: 3 });
      expect(makerChatStore.getSnapshot(row.id).recoverableError).toContain(message);
      expect(view.queryByRole('button', offered)).toBeNull();
    }
    expect(switchOffer).not.toHaveBeenCalled();
    await fail({ isTerminal: true, willRetry: false });
    const failed: AgentInputProjection = { ...await window.electronAPI.maker.input.getProjection(row.id),
      error: `${message} (HTTP 429)`, errorReason: 'acp-usage-limit', errorRetryText: 'Stored message' };
    act(() => { for (const notify of projections) notify(failed); });
    expect(await view.findByRole('button', offered)).toBeTruthy();
    expect(view.getByText(/2099/)).toBeTruthy();
    expect(switchOffer).toHaveBeenCalledExactlyOnceWith({ sessionId: row.id });
  } finally {
    cleanup();
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
  }
});

it('continues showing remote ACP work after auto-compaction when the chat stream has no running status', async () => {
  const deviceId = 'new-home';
  const row: Session = {
    ...session('Remote compaction'),
    id: 'remote-acp-compaction',
    source: 'desktop',
    agentKind: 'acp' as Session['agentKind'],
    deviceLinkDeviceId: deviceId,
  };
  installSessionViewApi(undefined, row);
  remoteProjectsStore.setDeviceSessions(deviceId, 'New home', [row], 'active');
  const activity = { sessionId: row.id, attention: false, compactDetail: '' };
  const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${row.id}`]}>
      <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  const statusText = () => view.container.querySelector('[data-running-status-text]')?.textContent;
  try {
    act(() => applyRemoteSessionActivity(deviceId, { ...activity, phase: 'running', workingPhase: 'thinking' }));
    expect(statusText()).toBeUndefined();
    act(() => makerChatStore.__applyStreamEventForTest(row.id, {
      sessionId: row.id,
      type: 'compact_boundary',
      data: { boundaryId: 'remote-acp-compact', trigger: 'auto', preTokens: 180000, postTokens: 35000 },
    }));
    await waitFor(() => expect(statusText()).toBe(i18n.t('ccAgent.agentStatus.thinking')));
    expect(makerChatStore.getSnapshot(row.id).agentStatus.isRunning).toBe(false);

    act(() => applyRemoteSessionActivity(deviceId, { ...activity, phase: 'running', workingPhase: 'replying' }));
    expect(statusText()).toBe(i18n.t('ccAgent.agentStatus.generating'));
    act(() => applyRemoteSessionActivity(deviceId, { ...activity, phase: 'completed' }));
    expect(statusText()).not.toBe(i18n.t('ccAgent.agentStatus.generating'));
  } finally {
    act(() => removeRemoteSessionActivityEntry(row.id, deviceId));
  }
});

it('shows the remaining ACP commands after the foreground reply ends and clears the background status automatically', async () => {
  const row: Session = { ...session('Background commands'), id: 'acp-background-commands', source: 'desktop', agentKind: 'acp' as Session['agentKind'] };
  const message = { id: 'stored', sessionId: row.id, clientId: 'prompt', role: 'user',
    content: 'Run the checks', createdAt: row.createdAt };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message });
  type MakerApi = typeof window.electronAPI.maker;
  const events = new Set<Parameters<MakerApi['onEvent']>[0]>();
  const activity = new Set<Parameters<MakerApi['onSessionBackgroundActivityChanged']>[0]>();
  const unsubscribe = () => () => {};
  Object.assign(window.electronAPI.maker, {
    onEvent: (listener: Parameters<MakerApi['onEvent']>[0]) => {
      events.add(listener);
      return () => events.delete(listener);
    },
    getSessionBackgroundActivity: async (sessionId: string) => ({ active: getClaudeSessionBackgroundActivity(sessionId) }),
    onSessionBackgroundActivityChanged: (listener: Parameters<MakerApi['onSessionBackgroundActivityChanged']>[0]) => {
      activity.add(listener);
      return () => activity.delete(listener);
    },
    onInputProjection: unsubscribe, onStatusChanged: unsubscribe,
  });
  Object.assign(window.electronAPI.localDb.messages, {
    onCreated: unsubscribe, onDeleted: unsubscribe, onErrorPersisted: unsubscribe,
  });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();

  let receiveLine: ((line: string) => void) | undefined;
  let finishPrompt: (() => void) | undefined;
  const receive = (payload: Record<string, unknown>) => receiveLine!(JSON.stringify({ jsonrpc: '2.0', ...payload }));
  const update = (update: Record<string, unknown>) => {
    receive({ method: 'session/update', params: { sessionId: 'background-agent', update } });
  };
  const complete = (toolCallId: string) => update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
  let acp: Awaited<ReturnType<typeof openAcpSession>> | undefined;
  let forwardEvents: Promise<void> | undefined;
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${row.id}`]}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    const statusText = () => view.container.querySelector('[data-running-status-text]')?.textContent ?? '';
    await view.findByText(message.content);
    vi.useFakeTimers();
    setClaudeBackgroundActivityBroadcaster(payload => { for (const notify of activity) notify(payload); });
    acp = await openAcpSession({
      cwd: '/fixture', clientInfo: { name: 'cindy', version: 'test' },
      transport: {
        write(line) {
          const { method, id } = JSON.parse(line) as { method: string; id?: number };
          if (id === undefined) return;
          queueMicrotask(() => {
            if (method === 'initialize') receive({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
            else if (method === 'session/new') receive({ id, result: { sessionId: 'background-agent' } });
            else if (method === 'session/prompt') finishPrompt = () => receive({ id, result: { stopReason: 'end_turn' } });
            else receive({ id, error: { code: -32601, message: 'Method not found' } });
          });
        },
        onLine(listener) { receiveLine = listener; return () => { receiveLine = undefined; }; },
        onClose: unsubscribe,
        async close() {},
      },
    });
    const activeSession = acp;
    forwardEvents = (async () => {
      for await (const event of activeSession.events()) {
        if (event.type === 'status' && event.turnScope !== 'background' && (event.data as { isRunning?: boolean }).isRunning) {
          noteClaudeSessionTurnState(row.id, true);
        }
        observePluginEngineEvent(row.id, event);
        for (const notify of events) notify({ sessionId: row.id, event });
        if (event.type === 'done' && event.turnScope !== 'background') noteClaudeSessionTurnState(row.id, false);
      }
    })();

    await act(async () => { await activeSession.send({ type: 'user', content: message.content }); });
    expect(finishPrompt).toBeTypeOf('function');
    await act(async () => {
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', title: 'Build', kind: 'execute',
        rawInput: { command: 'npm run build' }, status: 'in_progress' });
      update({ sessionUpdate: 'tool_call', toolCallId: 'b', title: 'Lint', kind: 'execute',
        rawInput: { command: 'npm run lint' }, status: 'in_progress' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Both checks are running.' } });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    const bothCommands = /^等待 2 个后台工具：(Build, Lint|Lint, Build)$/;
    expect(statusText()).toMatch(bothCommands);

    await act(async () => { finishPrompt!(); });
    expect(activeSession.isTurnRunning()).toBe(false);
    expect.soft(statusText()).toMatch(bothCommands);

    await act(async () => { complete('a'); });
    expect.soft(statusText()).toBe('等待后台工具：Lint');
    expect(activeSession.isTurnRunning()).toBe(false);

    await act(async () => { complete('b'); });
    expect.soft(statusText()).not.toMatch(/等待.*后台工具/);
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(statusText()).not.toMatch(/等待.*后台工具|正在后台继续工作/);
    expect(activeSession.isTurnRunning()).toBe(false);
  } finally {
    await acp?.close();
    await forwardEvents;
    cleanup();
    resetClaudeBackgroundActivityForTests();
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
    vi.useRealTimers();
  }
});

it('prefers persisted ACP usageResetAt over relative text when reopening an active quota error', async () => {
  const errorAt = Date.UTC(2030, 0, 2, 12, 0);
  const reopenAt = Date.UTC(2030, 0, 2, 12, 15);
  const structuredResetAt = Date.UTC(2030, 0, 2, 14, 0);
  const driftedResetAt = reopenAt + 3_600_000;
  const message = 'Individual quota reached. Try again in 1h';
  const persistId = 'persisted-acp-quota';
  const acpProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const row: Session = { ...session('Reopened ACP quota'), id: 'reopened-acp-quota', source: 'desktop', workspaceKind: 'dialogue', workingDir: null, providerId: 'openai' };
  const savedError = {
    id: 'stored-acp-quota',
    sessionId: row.id,
    clientId: persistId,
    role: 'error',
    content: { message, reason: 'acp-usage-limit', providerId: acpProviderId, usageResetAt: structuredResetAt },
    createdAt: new Date(errorAt).toISOString(),
  };
  installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row), message: savedError as never });
  const unsubscribe = () => () => {};
  const projections = new Set<(projection: AgentInputProjection) => void>();
  const failedProjection: AgentInputProjection = {
    ...await window.electronAPI.maker.input.getProjection(row.id),
    error: message,
    errorReason: 'acp-usage-limit',
    errorInstanceId: 'acp-quota-instance',
    errorPersistId: persistId,
    errorRetryText: 'hello',
  };
  Object.assign(window.electronAPI, { hostClientMode: true });
  Object.assign(window.electronAPI.modelGroups, { switchOffer: vi.fn(async () => null) });
  Object.assign(window.electronAPI.maker, {
    onEvent: unsubscribe,
    onInputProjection: (listener: (projection: AgentInputProjection) => void) => {
      projections.add(listener);
      return () => projections.delete(listener);
    },
    onStatusChanged: unsubscribe,
    persistTurnErrorDeferred: vi.fn(async () => undefined),
    input: {
      ...window.electronAPI.maker.input,
      getProjection: async () => failedProjection,
    },
  });
  Object.assign(window.electronAPI.localDb, { onMessagesDeleted: unsubscribe, onSessionErrorPersisted: unsubscribe });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(reopenAt);
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${row.id}`]}>
        <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    const expected = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(structuredResetAt);
    const drifted = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(driftedResetAt);
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).messages.some(item => item.clientId === persistId)).toBe(true));
    act(() => { for (const notify of projections) notify(failedProjection); });
    const notice = await waitFor(() => {
      const banner = Array.from(document.querySelectorAll('[data-notice-tone="error"]'))
        .find(el => el.getAttribute('data-testid') !== 'error-message-card');
      expect(banner?.textContent).toMatch(/2030/);
      return banner!;
    });
    expect(notice.textContent).toContain(expected);
    expect(notice.textContent).not.toContain(drifted);
    expect(notice.textContent).not.toContain('OpenAI');
  } finally {
    vi.useRealTimers();
    cleanup();
    makerChatStore.purgeSession(row.id);
    makerChatStore.__teardownGlobalListeners();
  }
});

it.each(['restored', 'failed'])('lets the user keep Pi without resending paused text after a %s Codex switch', async state => {
  const row: Session = {
    ...session('Previous task'), id: `keep-pi-${state}`, source: 'desktop', agentKind: 'pi', model: 'pi-model', providerId: 'pi-provider',
  };
  const { id } = row;
  const store = testModelChoiceStore(() => h.owner);
  const open = () => {
    const ipc = new IpcHarness();
    const pendingSwitches = createPendingAgentSwitchRegistry(store);
    const deps: MakerSessionAgentSwitchHandlerDeps = {
      pendingSwitches, enableFailedSwitchWithdrawal: true,
      getSessionRow: async () => ({
        id, source: row.source, agentKind: row.agentKind, model: row.model, providerId: row.providerId ?? null,
        status: row.status, sdkSessionId: row.sdkSessionId, remoteHostId: null, orcaRole: null, agentDeviceId: null,
      }),
      getLiveSession: () => null, closeSession: vi.fn(), listMessagesForHandoff: async () => [],
      assertStoredLocalModelAvailable: async () => {
        if (state === 'failed') throw createIpcError('MODEL_CONTEXT_USAGE_UNKNOWN', 'Unknown context usage');
      },
      applyAgentSwitchToDb: async (_id, patch, commit) => {
        if (commit) store.land(id, commit);
        Object.assign(row, patch);
      },
      setSessionProvider: vi.fn(), insertBoundaryMessage: vi.fn(),
      applyResumeFallbackAtomically: vi.fn(), setPendingHandoff: vi.fn(), bootstrapSwitchedSession: vi.fn(),
      withCloseSuppressed: (_id, run) => run(), log: { info: vi.fn(), warn: vi.fn() },
    };
    registerMakerSessionAgentSwitchHandler(ipc, deps, vi.fn());
    return { ipc, pendingSwitches, deps };
  };
  await expect(open().ipc.invoke(MAKER_INVOKE.SWITCH_SESSION_AGENT, id, 'codex', 'gpt-6.3-astra', 'openai'))
    .resolves.toMatchObject({ deferred: true });
  const restored = open();
  if (state === 'failed') {
    await expect(applyPendingAgentSwitchIfIdle(restored.deps, id)).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
  }
  const { enqueue } = installSessionViewApi({ platform: 'win32', row, detail: Promise.resolve(row),
    message: { id: 'stored', sessionId: id, clientId: 'prior', role: 'assistant', content: 'Previous reply', createdAt: row.createdAt } });
  const maker = window.electronAPI.maker;
  const opts = { model: row.model, effort: row.effort, permissionMode: row.permissionMode, workingDir: '/fixture' };
  const paused: AgentInputProjection = {
    ...await maker.input.getProjection(id), queuePaused: true, queueExpanded: true,
    pendingQueue: [{
      ...opts, clientId: 'queued', text: '继续检查', persistedContent: '继续检查', createOpts: { ...opts, agentKind: 'pi' },
      chatMessage: { clientId: 'queued', role: 'user', content: '继续检查', createdAt: row.updatedAt },
    }],
  };
  maker.input.getProjection = async () => paused;
  maker.input.resume = vi.fn(async () => paused);
  maker.getSessionAgentSwitchIntent = sid =>
    restored.ipc.invoke(MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT, sid) as ReturnType<typeof maker.getSessionAgentSwitchIntent>;
  maker.withdrawFailedAgentSwitch = (sid, token) => withdrawFailedAgentSwitch(restored.pendingSwitches, sid, token,
    sessionId => makerChatStore.mirrorAgentSwitchIntent(sessionId, null));
  try {
    await i18n.changeLanguage('zh-CN');
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${id}`]}>
        <CCAgentSessionView sessionIdProp={id} sessionSnapshotProp={row} navigationMode="route-owner" />
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    await view.findByRole('button', { name: '继续发送' });
    await waitFor(() => expect(makerChatStore.getAgentSwitchIntent(id)?.model).toBe('gpt-6.3-astra'));
    const keep = { name: /保留当前模型|撤销切换|取消切换/ };
    await userEvent.setup().click(await view.findByRole('button', keep));
    await waitFor(() => expect(view.queryByRole('button', keep)).toBeNull());
    expect(await open().ipc.invoke(MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT, id)).toBeNull();
    expect(row).toMatchObject({ agentKind: 'pi', model: 'pi-model' });
    expect(view.getByText('Previous reply')).toBeTruthy();
    expect(view.getByText('继续检查')).toBeTruthy();
    expect(view.getByRole('button', { name: '继续发送' })).toBeTruthy();
    expect(maker.input.resume).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    cleanup();
    makerChatStore.purgeSession(id);
  }
});

it.each([
  { status: 'active', orcaRemoteLead: { ...remoteLead, releasedAt: 0 } },
  { status: 'archived', orcaRemoteLead: remoteLead },
] as const)('locks the remote composer when a Worker becomes history ($status)', async patch => {
  const row: Session = { ...session('Remote Worker'), source: 'desktop', orcaRemoteLead: remoteLead };
  installSessionViewApi(undefined, row);
  remoteProjectsStore.setDeviceSessions('new-home', 'New home', [row]);
  remoteProjectsStore.pinSessionOrigin('new-home', row.id);
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={['/cc-agent/migrated-canonical']}>
      <CCAgentSessionView sessionIdProp={row.id} navigationMode="route-owner" />
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  const editor = () => document.querySelector('[contenteditable="true"]');
  await waitFor(() => expect(editor()).not.toBeNull());
  act(() => remoteProjectsStore.applyPatch('new-home', row.id, patch));
  await waitFor(() => expect(editor()).toBeNull());
  expect(remoteProjectsStore.getDeviceSessions('new-home').find(s => s.id === row.id)).toMatchObject(patch);
});

it.each([
  { platform: 'win32', remoteWorker: false },
  { platform: 'darwin', remoteWorker: false },
  { platform: 'win32', remoteWorker: true },
])('focuses a loaded search hit with a pending session patch on $platform (remote worker: $remoteWorker)', async ({ platform, remoteWorker }) => {
  const row: Session = {
    ...session('Search task'), id: `local-search-${platform}-${remoteWorker}`, source: 'desktop', workspaceKind: 'dialogue', workingDir: null,
    orcaRemoteLead: remoteWorker ? { ...remoteLead, releasedAt: 1 } : null,
  };
  const message = { id: 'stored', sessionId: row.id, clientId: 'hit', role: 'user', content: 'Find me', createdAt: row.createdAt };
  const detail = Promise.withResolvers<Session>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {},
  }));
  const scrollIntoView = vi.fn();
  const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
  const { listeners } = installSessionViewApi({ platform, row, detail: detail.promise, message });
  const url = `/cc-agent/${row.id}`;
  const router = createMemoryRouter([{
    element: <FeatureSidebarSlotProvider isCollapsed={false}>
      <ContentHeaderSlot sidebarVisible showCollapsedActions={false} isSidebarRail={false} rightSidebarAvailable={false}>
        <Outlet />
      </ContentHeaderSlot>
    </FeatureSidebarSlotProvider>,
    children: [{ element: <CCAgentFeatureLayout />, children: [
      { path: '/cc-agent/:sessionId', element: <CCAgentSessionView /> },
    ] }],
  }], { initialEntries: [url] });
  const errors: unknown[] = [];
  const focus = vi.spyOn(focusScroll, 'animateFocusScroll');
  sessionsStore.reset();
  try {
    await sessionsStore.ensureByFilter('active');
    await i18n.changeLanguage('zh-CN');
    render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <RouterProvider router={router} onError={error => errors.push(error)} />
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    if (errors.length) throw errors[0];
    await waitFor(() => expect(makerChatStore.getSnapshot(row.id).messages.some(m => m.clientId === message.clientId)).toBe(true));
    expect(document.querySelector('header')?.textContent).toContain(row.title);
    act(() => {
      for (const notify of listeners) notify({ sessionId: row.id, patch: { effort: 'high' } });
    });
    const searchJump = { kind: 'conversation-search', sessionId: row.id, messageId: message.id, messageClientId: message.clientId };
    vi.stubGlobal('Request', class extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        const signal = init?.signal;
        if (!signal) {
          super(input, init);
          return;
        }
        const controller = transferableAbortController();
        const abort = () => controller.abort(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
        super(input, { ...init, signal: controller.signal });
      }
    });
    await act(async () => { await router.navigate(url, { state: { searchJump } }); });
    if (errors.length) throw errors[0];
    expect(router.state.location.state?.searchJump).toBeUndefined();
    expect(document.querySelector('header')?.textContent).toContain(row.title);
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' }));
    expect(focus).toHaveBeenCalledTimes(1);
    const target = focus.mock.calls[0][0].getTarget();
    expect(target?.dataset.messageClientId).toBe(message.clientId);
    expect(scrollIntoView.mock.contexts).toContain(target);
    if (remoteWorker) {
      expect(document.querySelector('header')?.textContent).toContain(i18n.t('ccAgent.sessionHeader.orcaRemoteLeadReleased', { device: 'Studio' }));
      expect(document.querySelector('[contenteditable="true"]')).toBeNull();
    }
    expect(errors).toEqual([]);
  } finally {
    cleanup();
    router.dispose();
    focus.mockRestore();
    if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    detail.resolve(row);
    sessionsStore.reset();
  }
});

describe('a companion topic of another computer that loses the connection', () => {
  const topicId = 'remote-topic';
  const at = (second: number) => new Date(Date.UTC(2026, 11, 11, 0, 0, second)).toISOString();
  const row = (clientId: string, role: string, content: string, second: number, turnCompleted?: boolean) => ({
    id: `row-${clientId}`, sessionId: topicId, clientId, role, content, createdAt: at(second),
    ...(turnCompleted === undefined ? {} : { agentMeta: { turnCompleted } }),
  });
  const question = row('ask', 'user', 'Question', 1);
  const reply = (content: string, turnCompleted?: boolean) => row('reply', 'assistant', content, 2, turnCompleted);
  const listeners = new Set<(state: { status: string; dataPathChangedDeviceId?: string }) => void>();
  const pushes = new Set<Parameters<typeof window.electronAPI.deviceLink.onRemotePush>[0]>();
  const reopened = new Set<(peer: { deviceId: string }) => void>();
  const responsive = new Set<(peer: { deviceId: string; unresponsive: boolean }) => void>();
  let messages: Array<ReturnType<typeof row>>;
  let unread: number;
  let linked: boolean;
  let holdHistory: Promise<void> | null;
  let holdRoster: Promise<void> | null;
  let historyFails: boolean | Error;
  let historyPages: boolean;
  let readFails: boolean;
  let invoke: Mock<(device: string, channel: string, ...rest: unknown[]) => Promise<unknown>>;
  const reports = () => invoke.mock.calls.filter(([, channel]) => channel === REMOTE_RESOURCE_INVOKE_CHANNEL)
    .map(([, , args]) => (args as Array<{ input: unknown }>)[0]!.input);
  const seen = { at: Date.parse(at(2)), threadSessionId: topicId };
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(200); });
  const link = async (up: boolean) => {
    linked = up;
    act(() => { for (const notify of [...listeners]) notify({ status: up ? 'online' : 'reconnecting' }); });
    await settle();
  };
  function Roster() { useRemoteBotSync(); return null; }
  const screenWith = (open: boolean, roster = true) => (
    <ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter>
        {roster ? <Roster /> : null}
        {open ? <BotDmThreadPanel bot={{ id: 'writer', name: 'Writer', deviceId: 'new-home' }} deviceId="new-home"
          rootSessionId="migrated-canonical" rootClientId="root" state={{ kind: 'ready', sessionId: topicId }}
          mentions={[]} onRetry={() => {}} onClose={() => {}} /> : null}
      </MemoryRouter></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>
  );
  const openTopic = async (text: string) => {
    const view = render(screenWith(true));
    await screen.findByText(text);
    await waitFor(() => expect(getRemoteBotsSnapshot()[0]).toMatchObject({ online: true, topicUnreadCount: 1 }));
    await settle();
    return { leave: async () => { view.rerender(screenWith(false)); await settle(); } };
  };

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    listeners.clear();
    reopened.clear();
    responsive.clear();
    messages = [question];
    unread = 1;
    linked = true;
    holdHistory = null;
    holdRoster = null;
    historyFails = false;
    historyPages = false;
    pushes.clear();
    readFails = false;
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const topic = { ...session('Topic'), id: topicId };
    invoke = installSessionViewApi(undefined, topic).invoke as unknown as typeof invoke;
    const base = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (device: string, channel: string, ...rest: unknown[]) => {
      if (!linked) throw new Error('offline');
      if (channel === REMOTE_RESOURCE_LIST_CHANNEL) {
        await holdRoster;
        return { collectionId: 'teammates', items: [{
          ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
          display: { title: 'Writer', lastReplyAt: 1, lastReadAt: 1, unreadCount: 0, topicUnreadCount: unread },
          links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'migrated-canonical' } }],
        }] };
      }
      if (channel === REMOTE_RESOURCE_INVOKE_CHANNEL) {
        if (readFails) throw new Error('timeout');
        const { input } = (rest[0] as Array<{ input: { at: number } }>)[0]!;
        unread = 0;
        return { effects: [], lastReadAt: input.at };
      }
      if (channel === 'local-db:messages:view' && historyPages) {
        const items = projectHistoryView(messages.map((message) => ({ ...message })), false);
        await holdHistory;
        if (historyFails) throw historyFails === true ? new Error('timeout') : historyFails;
        return { version: HISTORY_VIEW_VERSION, items, nextCursor: null, hasMore: false };
      }
      if (channel === 'local-db:messages:list') {
        const topicRead = (rest[0] as unknown[])[0] === topicId;
        await holdHistory;
        if (historyFails && topicRead) throw historyFails === true ? new Error('timeout') : historyFails;
        return (rest[0] as unknown[])[0] === topicId ? messages : [];
      }
      return base(device, channel);
    });
    Object.assign(window.electronAPI.deviceLink, {
      onStatusChanged: (listener: (state: { status: string }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onRemotePush: (listener: Parameters<typeof window.electronAPI.deviceLink.onRemotePush>[0]) => {
        pushes.add(listener);
        return () => pushes.delete(listener);
      },
      onResponsivenessChanged: (listener: (peer: { deviceId: string; unresponsive: boolean }) => void) => {
        responsive.add(listener);
        return () => responsive.delete(listener);
      },
      onAccessRevoked: () => () => {}, onOwnershipChanged: () => () => {}, onPeerLinkReopened: (listener: (peer: { deviceId: string }) => void) => {
        reopened.add(listener);
        return () => reopened.delete(listener);
      },
    });
    remoteProjectsStore.setDeviceSessions('new-home', 'New home', [topic]);
    await i18n.changeLanguage('en');
  });
  afterEach(() => {
    cleanup();
    makerChatStore.purgeSession(topicId);
    makerChatStore.__teardownGlobalListeners();
    window.history.replaceState(null, '', '/');
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const unreadHere = () => getRemoteBotsSnapshot()[0]?.topicUnreadCount;
  const lookAway = () => vi.mocked(document.hasFocus).mockReturnValue(false);
  const lookBack = async () => {
    vi.mocked(document.hasFocus).mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await settle();
  };

  it('reports a normally stopped reply at once while connected', async () => {
    messages = [question, reply('Stopped here', false)];
    await openTopic('Stopped here');
    expect(reports()).toEqual([seen]);
  });

  it('keeps a half reply unread when its ending arrives after the topic was left', async () => {
    messages = [question, reply('Half of', false)];
    readFails = true;
    const { leave } = await openTopic('Half of');
    expect(reports()).toEqual([seen]);
    await link(false);
    await leave();
    messages = [question, reply('Half of the whole reply', false)];
    readFails = false;
    await link(true);
    await link(false);
    await link(true);
    expect(reports()).toEqual([seen]);
    expect(unreadHere()).toBe(1);
  });

  it.each([
    ['history', 'roster'],
    ['roster', 'history'],
  ])('reports once by itself after the ending is on screen when %s comes back before %s', async (first) => {
    messages = [question, reply('Half of', false)];
    readFails = true;
    await openTopic('Half of');
    await link(false);
    const sent = reports().length;
    messages = [question, reply('Half of the whole reply', false)];
    readFails = false;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    if (first === 'history') holdRoster = held;
    else holdHistory = held;
    await link(true);
    expect(reports()).toHaveLength(sent);
    await act(async () => release());
    await screen.findByText('Half of the whole reply');
    await waitFor(() => expect(reports()).toHaveLength(sent + 1));
    expect(reports().at(-1)).toEqual(seen);
    await settle();
    expect(reports()).toHaveLength(sent + 1);
  });

  it.each([
    ['reports a finished reply once', true, [seen]],
    ['leaves an unfinished reply unread', false, []],
  ])('%s after reconnecting when it was read offline and the topic was left', async (_label, turnCompleted, expected) => {
    lookAway();
    messages = [question, reply('Answer', turnCompleted)];
    const { leave } = await openTopic('Answer');
    await link(false);
    await lookBack();
    await leave();
    expect(reports()).toEqual([]);
    await link(true);
    await link(false);
    await link(true);
    expect(reports()).toEqual(expected);
  });

  const lines = ['reopened', 'moved from direct to relay'] as const;
  const switchLine = async (how: typeof lines[number]) => {
    act(() => {
      if (how === 'reopened') for (const notify of [...reopened]) notify({ deviceId: 'new-home' });
      else for (const notify of [...listeners]) notify({ status: 'online', dataPathChangedDeviceId: 'new-home' });
    });
    await settle();
    await settle();
  };
  const readsContent = (channel: string, args: unknown) =>
    channel === (historyPages ? 'local-db:messages:view' : 'local-db:messages:list') && (args as unknown[])[0] === topicId;
  const contentReads = () => invoke.mock.calls.filter(([, channel, args]) => readsContent(channel, args)).length;
  const hold = () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    return { held, release: async () => { await act(async () => release()); await settle(); } };
  };
  const openHalfReply = async (content = 'Half of') => {
    messages = [question, reply(content, false)];
    readFails = true;
    const topic = await openTopic(content);
    await link(true);
    await settle();
    readFails = false;
    return { ...topic, sent: reports().length };
  };
  const whole = (content = 'Half of the whole reply') => { messages = [question, reply(content, false)]; };
  const endings = [['longer', 'Half of the whole reply'], ['equally long', 'Half on'], ['shorter', 'Half']];
  const push = (channel: string, payload: unknown) => {
    const { dataOwnerId, generation } = getDataOwnerGeneration();
    const stamp = { dataOwnerId: dataOwnerId!, ownerGeneration: generation };
    act(() => { for (const notify of [...pushes]) notify({ deviceId: 'new-home', channel, payload, ownerStamp: stamp }, stamp); });
  };
  const pushReply = () => push('local-db:messages:created', { sessionId: topicId, message: messages[1] });
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const reportsOnceWhole = async (sent: number, page: ReturnType<typeof hold>, content = 'Half of the whole reply') => {
    await pass(1_000);
    expect(reports()).toHaveLength(sent);
    expect(screen.queryByText(content)).toBeNull();
    await page.release();
    await screen.findByText(content);
    await waitFor(() => expect(reports()).toHaveLength(sent + 1));
    await pass(3_000);
    expect(reports()).toHaveLength(sent + 1);
    expect(unread).toBe(0);
  };

  it.each(endings)('waits for the page when a %s ending is pushed while the other computer is being read again on the same line', async (_label, ending) => {
    historyPages = true;
    makerChatStore.initGlobalListeners();
    const { sent } = await openHalfReply();
    const early = hold();
    holdHistory = early.held;
    for (const unresponsive of [true, false]) {
      act(() => { for (const notify of [...responsive]) notify({ deviceId: 'new-home', unresponsive }); });
      await settle();
    }
    whole(ending);
    pushReply();
    const page = hold();
    holdHistory = page.held;
    await early.release();
    await reportsOnceWhole(sent, page, ending);
  });

  describe.each(lines)('whose line %s without going offline', (how) => {
    it.each(['roster', 'content'])('reports an unfinished reply only after its ending is on screen when the %s comes back first', async (first) => {
      const { sent } = await openHalfReply();
      whole();
      const late = hold();
      if (first === 'roster') holdHistory = late.held;
      else holdRoster = late.held;
      await switchLine(how);
      expect(reports()).toHaveLength(sent);
      expect(!!screen.queryByText('Half of the whole reply')).toBe(first === 'content');
      await late.release();
      await screen.findByText('Half of the whole reply');
      await waitFor(() => expect(reports()).toHaveLength(sent + 1));
      await settle();
      expect(reports()).toHaveLength(sent + 1);
      expect(unread).toBe(0);
    });

    it('keeps the ending unread when the topic is left during the check', async () => {
      const { sent, leave } = await openHalfReply();
      whole();
      const late = hold();
      holdHistory = late.held;
      await switchLine(how);
      await leave();
      await late.release();
      await settle();
      expect(reports()).toHaveLength(sent);
      expect(unread).toBe(1);
    });

    it('waits for the window to come back when it lost focus during the check', async () => {
      const { sent } = await openHalfReply();
      whole();
      const late = hold();
      holdHistory = late.held;
      await switchLine(how);
      lookAway();
      await late.release();
      await screen.findByText('Half of the whole reply');
      expect(reports()).toHaveLength(sent);
      await lookBack();
      await waitFor(() => expect(reports()).toHaveLength(sent + 1));
    });

    it.each(['message lists', 'history pages'])('drops the check of %s when the line changes again before it ends', async (source) => {
      historyPages = source === 'history pages';
      const { sent } = await openHalfReply();
      const early = hold();
      holdHistory = early.held;
      await switchLine(how);
      const late = hold();
      holdHistory = late.held;
      await switchLine(how);
      whole();
      await early.release();
      await settle();
      expect(reports()).toHaveLength(sent);
      await late.release();
      await screen.findByText('Half of the whole reply');
      await waitFor(() => expect(reports()).toHaveLength(sent + 1));
    });

    it.each(['message lists', 'history pages'])('stops after one failed check of %s and reports the reply after the window is looked at again', async (source) => {
      historyPages = source === 'history pages';
      const { sent } = await openHalfReply();
      const reads = contentReads();
      const subscribe = vi.spyOn(window.electronAPI.deviceLink, 'subscribe');
      historyFails = true;
      await switchLine(how);
      await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
      expect(contentReads()).toBe(reads + 1);
      expect(subscribe).not.toHaveBeenCalled();
      expect(reports()).toHaveLength(sent);
      expect(unread).toBe(1);
      historyFails = false;
      whole();
      await lookBack();
      await settle();
      await screen.findByText('Half of the whole reply');
      expect(contentReads()).toBe(reads + 2);
      expect(reports()).toHaveLength(sent + 1);
    });

    it('reads at most once for each line change or look while the check keeps failing', async () => {
      const { sent } = await openHalfReply();
      const reads = contentReads();
      historyFails = true;
      for (let turn = 1; turn <= 3; turn++) {
        await switchLine(how);
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(contentReads()).toBe(reads + turn * 2 - 1);
        await lookBack();
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(contentReads()).toBe(reads + turn * 2);
      }
      expect(reports()).toHaveLength(sent);
    });

    it('checks once more when the ending is pushed after a failed check', async () => {
      historyPages = true;
      makerChatStore.initGlobalListeners();
      const { sent } = await openHalfReply();
      historyFails = true;
      await switchLine(how);
      await pass(60_000);
      historyFails = false;
      whole();
      pushReply();
      await pass(5_000);
      expect(screen.queryByText('Half of the whole reply')).not.toBeNull();
      await waitFor(() => expect(reports()).toHaveLength(sent + 1));
      expect(unread).toBe(0);
    });

    it('stops reading when the check says this computer has no access any more', async () => {
      const { sent } = await openHalfReply();
      historyFails = new Error('[PERMISSION_DENIED] revoked');
      await switchLine(how);
      expect(reports()).toHaveLength(sent);
      await screen.findByText(i18n.t('ccAgent.remoteSession.syncHalted'));
    });

    it.each(['message lists', 'history pages'])('has the ending on screen when a push completes the reply during the check of %s', async (source) => {
      historyPages = source === 'history pages';
      makerChatStore.initGlobalListeners();
      const { sent } = await openHalfReply();
      const shown: boolean[] = [];
      const answer = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (device, channel, ...rest) => {
        if (channel === REMOTE_RESOURCE_INVOKE_CHANNEL) shown.push(!!screen.queryByText('Half of the whole reply'));
        return answer(device, channel, ...rest);
      });
      const late = hold();
      holdHistory = late.held;
      const reads = contentReads();
      await switchLine(how);
      expect(contentReads()).toBe(reads + 1);
      whole();
      pushReply();
      await settle();
      expect(reports()).toHaveLength(sent);
      await late.release();
      if (!historyPages) expect(contentReads()).toBe(reads + 1);
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(screen.queryByText('Half of the whole reply')).not.toBeNull();
      expect(shown[0]).toBe(true);
      expect(unread).toBe(0);
    });

    it.each(endings)('waits for the page when a %s ending is pushed after the check has ended', async (_label, ending) => {
      historyPages = true;
      makerChatStore.initGlobalListeners();
      const { sent } = await openHalfReply();
      const roster = hold();
      holdRoster = roster.held;
      const reads = contentReads();
      await switchLine(how);
      expect(contentReads()).toBe(reads + 1);
      const page = hold();
      holdHistory = page.held;
      whole(ending);
      pushReply();
      await pass(1_000);
      await roster.release();
      await reportsOnceWhole(sent, page, ending);
    });

    const stopWithOlderCopy = async (kept: string, notice: boolean) => {
      historyPages = true;
      makerChatStore.initGlobalListeners();
      await openHalfReply(kept);
      readFails = true;
      pushReply();
      await pass(1_000);
      readFails = false;
      const sent = reports().length;
      whole('Half of the');
      const page = hold();
      holdHistory = page.held;
      await switchLine(how);
      if (notice) push('maker:interaction-dismissed', { sessionId: topicId, requestId: 'other' });
      await page.release();
      await screen.findByText('Half of the');
      expect(makerChatStore.getSnapshot(topicId).messages.at(-1)?.content).toBe(kept);
      return sent;
    };

    it.each(['Half', 'Half of the reply'])('clears a stopped reply at once when this computer keeps the older copy "%s"', async (kept) => {
      const sent = await stopWithOlderCopy(kept, false);
      await waitFor(() => expect(reports()).toHaveLength(sent + 1));
      expect(unread).toBe(0);
    });

    it.each([
      ['Half', 'the page is read again'],
      ['Half', 'the window is looked at again'],
      ['Half of the reply', 'the page is read again'],
      ['Half of the reply', 'the window is looked at again'],
    ])('keeps a stopped reply unread after an unrelated notice while the older copy is "%s", until %s', async (kept, until) => {
      const sent = await stopWithOlderCopy(kept, true);
      await pass(1_000);
      expect(reports()).toHaveLength(sent);
      expect(unread).toBe(1);
      if (until === 'the page is read again') push('maker:history-view-changed', { sessionId: topicId });
      else await lookBack();
      await pass(1_000);
      await waitFor(() => expect(reports()).toHaveLength(sent + 1));
      expect(unread).toBe(0);
    });

    const failNextRead = (error: string) => {
      const failure = hold();
      const answer = invoke.getMockImplementation()!;
      let next = true;
      invoke.mockImplementation(async (device, channel, ...rest) => {
        if (!next || !readsContent(channel, rest[0])) return answer(device, channel, ...rest);
        next = false;
        await failure.held;
        throw new Error(error);
      });
      return failure;
    };

    it('keeps reading on the new line when a check of the earlier line ends without access', async () => {
      historyPages = true;
      const { sent } = await openHalfReply();
      const early = failNextRead('[PERMISSION_DENIED] revoked');
      await switchLine(how);
      await switchLine(how);
      whole();
      await early.release();
      await pass(1_000);
      expect(screen.queryByText(i18n.t('ccAgent.remoteSession.syncHalted'))).toBeNull();
      await waitFor(() => expect(reports()).toHaveLength(sent + 1));
    });

    it('does not take a failed check for a good one while the next read is on its way', async () => {
      historyPages = true;
      const { sent } = await openHalfReply();
      const early = failNextRead('timeout');
      await switchLine(how);
      const page = hold();
      holdHistory = page.held;
      whole();
      await lookBack();
      await early.release();
      await reportsOnceWhole(sent, page);
    });

    it('still clears a normally stopped reply, reading it once and without a syncing notice', async () => {
      const { sent } = await openHalfReply('Stopped here');
      const reads = contentReads();
      const late = hold();
      holdHistory = late.held;
      await switchLine(how);
      await settle();
      await settle();
      expect(contentReads()).toBe(reads + 1);
      expect(screen.queryByText(i18n.t('ccAgent.remoteSession.syncing'))).toBeNull();
      await late.release();
      await waitFor(() => expect(reports()).toHaveLength(sent + 1));
      await settle();
      expect(contentReads()).toBe(reads + 1);
      expect(unread).toBe(0);
    });

    it('does not read an unfinished reply again once the other computer has nothing left to clear', async () => {
      messages = [question, reply('Stopped here', false)];
      await openTopic('Stopped here');
      await link(true);
      expect(unread).toBe(0);
      await switchLine(how);
      expect(unreadHere()).toBe(0);
      const reads = contentReads();
      await switchLine(how);
      expect(contentReads()).toBe(reads);
      expect(reports()).toEqual([seen]);
    });

    it('reports a finished reply without reading it again', async () => {
      messages = [question, reply('Answer', true)];
      readFails = true;
      await openTopic('Answer');
      await link(true);
      await settle();
      readFails = false;
      const reads = contentReads();
      await switchLine(how);
      await waitFor(() => expect(unread).toBe(0));
      expect(contentReads()).toBe(reads);
    });

    it('checks an unfinished reply in a popped-out window before passing the read on', async () => {
      window.history.replaceState(null, '', '?sidebarWindow=1');
      const setItem = vi.spyOn(Storage.prototype, 'setItem');
      const passed = () => setItem.mock.calls.filter(([key]) => key === 'cindy.remoteTopicRead.v1').map(([, value]) => JSON.parse(value).at);
      messages = [question, reply('Half of', false)];
      render(screenWith(true, false));
      await screen.findByText('Half of');
      await settle();
      await link(true);
      await settle();
      const before = passed().length;
      expect(passed().at(-1)).toBe(seen.at);
      whole();
      const late = hold();
      holdHistory = late.held;
      await switchLine(how);
      expect(passed()).toHaveLength(before);
      await late.release();
      await screen.findByText('Half of the whole reply');
      await waitFor(() => expect(passed().length).toBeGreaterThan(before));
      expect(reports()).toEqual([]);
    });
  });
});

async function renderRefusedInput(row: Session) {
  installSessionViewApi({ platform: 'linux', row, detail: Promise.resolve(row),
    message: { id: 'refused', sessionId: row.id, clientId: 'refused', role: 'user', content: 'Name the colour', createdAt: row.createdAt } });
  const maker = window.electronAPI.maker;
  const opts = { model: row.model, effort: row.effort, permissionMode: row.permissionMode, workingDir: '/fixture' };
  const failed: AgentInputProjection = {
    ...await maker.input.getProjection(row.id),
    error: '[REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer', errorRetryText: 'Name the colour',
  };
  const recovery: AgentInputProjection['recovery'] = { kind: 'active-turn', item: {
    ...opts, clientId: 'refused', text: 'Name the colour', persistedContent: 'Name the colour',
    createOpts: { ...opts, agentKind: 'codex' },
    chatMessage: { clientId: 'refused', role: 'user', content: 'Name the colour', createdAt: row.createdAt },
  } };
  let current = failed;
  const listeners = new Set<(projection: AgentInputProjection) => void>();
  maker.input.getProjection = async () => current;
  maker.onInputProjection = listener => {
    listeners.add(listener as (projection: AgentInputProjection) => void);
    return () => { listeners.delete(listener as (projection: AgentInputProjection) => void); };
  };
  maker.input.retryLastError = vi.fn(async () => current);
  maker.onEvent = () => () => {};
  makerChatStore.initGlobalListeners();
  await i18n.changeLanguage('en');
  const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${row.id}`]}>
      <CCAgentSessionView sessionIdProp={row.id} sessionSnapshotProp={row} navigationMode="route-owner" />
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  await view.findByText(i18n.t('chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE'));
  const stay = screen.queryByRole('button', { name: 'Stay here' });
  if (stay) await user.click(stay);
  return {
    retry: maker.input.retryLastError,
    resend: () => screen.queryByRole('button', { name: 'Retry' }),
    publish: (next: AgentInputProjection['recovery']) => act(async () => {
      current = { ...failed, recovery: next };
      for (const listener of listeners) listener(current);
    }),
    recovery,
    close: () => {
      cleanup();
      makerChatStore.purgeSession(row.id);
      makerChatStore.__teardownGlobalListeners();
    },
  };
}

it('follows a recovery-only change after the task was rerouted, without resending by itself', async () => {
  const row: Session = { ...session('Refused task'), id: 'rerouted-recovery-only', source: 'desktop',
    agentDeviceId: 'share:provider', sdkSessionId: 'old-native' };
  const f = await renderRefusedInput(row);
  try {
    act(() => makerChatStore.noteAgentSwitchIntent(row.id, 'codex', { model: 'own-model', providerId: 'own-provider', agentDeviceId: null }));
    expect(f.resend()).toBeNull();
    await f.publish(f.recovery);
    expect(makerChatStore.getShellLightSnapshot(row.id).activeTurnRecovery).toBe(true);
    await waitFor(() => expect(f.resend()).not.toBeNull());
    await f.publish(null);
    expect(makerChatStore.getShellLightSnapshot(row.id).activeTurnRecovery).toBe(false);
    await waitFor(() => expect(f.resend()).toBeNull());
    await f.publish(f.recovery);
    await waitFor(() => expect(f.resend()).not.toBeNull());
    act(() => makerChatStore.mirrorAgentSwitchIntent(row.id, null));
    await waitFor(() => expect(f.resend()).toBeNull());
    expect(f.retry).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it('offers the explicit resend when a plugin engine task moves to Claude Code on the same computer', async () => {
  const row: Session = { ...session('Refused plugin task'), id: 'rerouted-plugin-engine', source: 'desktop',
    agentKind: 'acp' as Session['agentKind'], providerId: 'plugin:fixture', sdkSessionId: 'old-native' };
  const f = await renderRefusedInput(row);
  try {
    await f.publish(f.recovery);
    expect(f.resend()).toBeNull();
    act(() => makerChatStore.noteAgentSwitchIntent(row.id, 'claude-code', { model: 'own-model', providerId: 'own-provider' }));
    await waitFor(() => expect(f.resend()).not.toBeNull());
    expect(f.retry).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});
