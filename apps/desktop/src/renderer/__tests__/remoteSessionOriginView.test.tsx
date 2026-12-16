// @vitest-environment jsdom
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore, useRemoteProjectSessionById } from '@/features/device-link/remoteProjectsStore';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { isRemoteSessionWriteBlocked } from '@/features/cc-agent/lib/remoteSessionWriteGuard';
import { FeatureSidebarSlotProvider } from '@/features/feature-context';
import { getDefaultVoiceInputSettings } from '../../shared/voiceInputData';
import type { AgentInputProjection } from '../../shared/agentInputQueue';
import type { Session } from '@/lib/ccAgent.types';
import i18n from '@/i18n';

const h = vi.hoisted(() => ({
  owner: 'origin-view-owner',
  capabilities: { availableModels: [{ id: 'fixture-model', displayName: 'Fixture', contextWindow: 200000 }],
    permissionModes: [{ id: 'auto', displayName: 'Auto' }], effortLevels: [], hasFastMode: false },
  devices: [{ deviceId: 'new-home', name: 'New home', online: true, remoteControlEnabled: true, controlEnabled: true }],
}));
vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: h.owner, dataOwnerGeneration: getDataOwnerGeneration().generation }),
}));
vi.mock('@/hooks/useAgentCapabilities', async original => ({
  ...await original<typeof import('@/hooks/useAgentCapabilities')>(),
  useAgentCapabilities: () => ({ capabilities: h.capabilities, loading: false, error: null }),
}));
vi.mock('@/hooks/useProviders', async original => ({
  ...await original<typeof import('@/hooks/useProviders')>(), useProviders: () => ({ providers: [], loading: false }),
}));
vi.mock('@/hooks/useDeviceProviders', async original => ({
  ...await original<typeof import('@/hooks/useDeviceProviders')>(),
  useDeviceProviders: () => ({ providers: [], loading: false, unsupported: false, error: null }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async original => ({
  ...await original<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => h.devices,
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

it('keeps the real session composer writable and sends to the new home with an offline former copy first', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
  const projection = (): AgentInputProjection => ({ sessionId: 'migrated-canonical', turnInProgress: false,
    pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null,
    recovery: null, errorRetryText: null, credentialSwitchWait: null });
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'local-db:sessions:get') return session('Current copy');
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
  vi.stubGlobal('electronAPI', {
    remoteOutbox: { list: vi.fn(async () => []), upsert: vi.fn(async () => {}), remove: vi.fn(async () => {}), removeSession: vi.fn(async () => {}) },
    platform: 'linux', remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: unsubscribe },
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
    gitContext: { listAllPrRefs: async () => [], listPrRefs: async () => [], onPrRefsChanged: unsubscribe },
    sidebarSettings: { loadSnapshot: () => ({ dataOwnerId: h.owner, ownerGeneration: getDataOwnerGeneration().generation,
      hiddenProjectKeys: [], pinnedOrder: [], pinnedOrderIsAuthoritative: false, hiddenMainViewGhostIds: [] }), onHiddenProjectKeysChanged: unsubscribe },
    deviceLink: { invoke, getState: async () => ({ linkStatus: 'online', directDataDeviceIds: ['new-home'], connectionIssue: null }),
      subscribe: async () => undefined, unsubscribe: async () => undefined, onRemotePush: unsubscribe,
      onStatusChanged: unsubscribe, onPresenceChanged: unsubscribe, onControlTargetChanged: unsubscribe,
      onPeerLinkReset: unsubscribe, onResponsivenessChanged: unsubscribe },
    maker: { listAvailableAgents: async () => ['codex'], getCapabilities: async () => h.capabilities,
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }), getGoalStatus: async () => null,
      onGoalStatusChanged: unsubscribe, getPendingInteractions: async () => [], onInteractionRequest: unsubscribe,
      onInteractionDismissed: unsubscribe, onTurnChangeSetUpdated: unsubscribe, listTurnChangeSets: async () => [],
      listDesktopCommands: async () => ({ success: true, commands: [] }), listAgentCommands: async () => ({ success: true, commands: [] }),
      listAgentSkills: async () => ({ success: true, skills: [] }), getSessionAgentSwitchIntent: async () => null,
      codexRuntimeRouteGet: async () => ({ authInjection: 'provider-oauth' }), onCodexRuntimeRouteChanged: unsubscribe,
      auth: { onStateChanged: unsubscribe }, input: { getProjection: async () => projection(), onProjectionChanged: unsubscribe },
      silentEncryptedRetryGet: async () => ({ enabled: false }), crossAgent: { onStep: unsubscribe, detect: async () => ({ items: [] }) },
      onDesktopCommandTriggered: unsubscribe, onPiPackagesChanged: unsubscribe,
      onSessionCredentialSwitchApplied: unsubscribe, onSessionCredentialSwitchFailed: unsubscribe },
    localDb: { sessions: { list: async () => [], get: async () => null, errorTailPending: async () => [] },
      sessionsPush: { onCreated: unsubscribe, onPatched: unsubscribe },
      subagentRuns: { list: async () => ({ runs: [] }), onChanged: unsubscribe }, messages: { list: async () => [] },
      recentWorkdirs: { list: async () => [], onChanged: unsubscribe }, projectAliases: { list: async () => [], onChanged: unsubscribe },
      orcaWorkflows: { listWorkersByLead: async () => [], getByLeadSession: async () => null } },
  });
  formerCopyFirst();
  remoteProjectsStore.pinSessionOrigin('new-home', 'migrated-canonical');
  await i18n.changeLanguage('zh-CN');
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={['/cc-agent/migrated-canonical']}>
      <CCAgentSessionView sessionIdProp="migrated-canonical" navigationMode="route-owner" />
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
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
