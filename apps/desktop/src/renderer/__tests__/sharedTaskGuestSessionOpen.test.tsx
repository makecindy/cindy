// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer, type InvokePayload } from '@cindy/device-link';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { FeatureSidebarSlotProvider } from '@/features/feature-context';
import { assertSharedTaskInvoke, type SharedTaskPeerCapture } from '../../main/device-link/sharedTaskDispatch';
import { getDefaultVoiceInputSettings } from '../../shared/voiceInputData';
import type { AgentInputProjection } from '../../shared/agentInputQueue';
import type { Session } from '@/lib/ccAgent.types';
import i18n from '@/i18n';

const h = vi.hoisted(() => ({
  owner: 'shared-guest-owner',
  capabilities: { availableModels: [{ id: 'fixture-model', displayName: 'Fixture', contextWindow: 200000 }],
    permissionModes: [{ id: 'auto', displayName: 'Auto' }], effortLevels: [], hasFastMode: false },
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
  useDeviceLinkDeviceList: () => [],
}));

const SESSION_ID = 'shared-session';
const peer = sharedTaskHostPeer('shared-task', 'host-device');

function session(): Session {
  return { id: SESSION_ID, userId: h.owner, title: 'Shared task', source: 'desktop', status: 'active',
    agentKind: 'codex', model: 'fixture-model', effort: 'medium', permissionMode: 'auto',
    workingDir: '/fixture', workspaceKind: 'project', sdkSessionId: 'native-session', totalTokenUsage: 0,
    totalCostUsd: 0, contextTokens: 0, contextWindow: 200000, fastMode: false, clearedAt: null,
    pinnedAt: null, userSendAt: null, extraDirs: [], createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z' };
}

function projection(): AgentInputProjection {
  return { sessionId: SESSION_ID, turnInProgress: false,
    pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null,
    recovery: null, errorRetryText: null, credentialSwitchWait: null };
}

const hostCapture = {
  author: { sessionId: SESSION_ID, sharedTaskId: 'shared-task' },
  isCurrent: () => true,
  authorize: () => true,
} as unknown as SharedTaskPeerCapture;

function deniedByHost(channel: string, args: unknown[]): boolean {
  try {
    assertSharedTaskInvoke(hostCapture, { channel, args } as InvokePayload);
    return false;
  } catch {
    return true;
  }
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

it('opens a shared task as a guest without sending the host a request its shared-task contract denies', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[] = []) => {
    if (deniedByHost(channel, args)) throw new Error('[PERMISSION_DENIED] Shared task request denied');
    if (channel === 'local-db:sessions:get') return session();
    if (channel === 'maker:input:get-projection') return projection();
    if (channel === 'maker:get-capabilities') return h.capabilities;
    if (channel === 'maker:provider:list') return { providers: [] };
    if (channel === 'local-db:subagent-runs:list') return { runs: [] };
    if (channel === 'local-db:messages:list') return [];
    return null;
  });
  const localReads = {
    listAgentCommands: vi.fn(async () => ({ success: true, commands: [] })),
    listAgentSkills: vi.fn(async () => ({ success: true, skills: [] })),
    listTurnChangeSets: vi.fn(async () => []),
  };
  const unsubscribe = () => () => {};
  vi.stubGlobal('electronAPI', {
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
    deviceLink: { invoke, getState: async () => ({ linkStatus: 'online', directDataDeviceIds: [], connectionIssue: null }),
      subscribe: async () => undefined, unsubscribe: async () => undefined, onRemotePush: unsubscribe,
      onStatusChanged: unsubscribe, onPresenceChanged: unsubscribe, onControlTargetChanged: unsubscribe,
      onPeerLinkReset: unsubscribe, onPeerLinkReopened: unsubscribe, onResponsivenessChanged: unsubscribe },
    maker: { ...localReads, listAvailableAgents: async () => ['codex'], getCapabilities: async () => h.capabilities,
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }), getGoalStatus: async () => null,
      onGoalStatusChanged: unsubscribe, getPendingInteractions: async () => [], onInteractionRequest: unsubscribe,
      onInteractionDismissed: unsubscribe, onTurnChangeSetUpdated: unsubscribe,
      listDesktopCommands: async () => ({ success: true, commands: [] }), getSessionAgentSwitchIntent: async () => null,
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
  remoteProjectsStore.setDeviceSessions(peer, 'Shared task', [session()]);
  remoteProjectsStore.pinSessionOrigin(peer, SESSION_ID);
  await i18n.changeLanguage('zh-CN');
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${SESSION_ID}`]}>
      <CCAgentSessionView sessionIdProp={SESSION_ID} navigationMode="route-owner" />
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  await waitFor(() => {
    if (!document.querySelector('[contenteditable="true"]')) throw new Error('Waiting for the shared task composer');
  });
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await act(async () => {});

  const hostCalls = invoke.mock.calls.filter(([device]) => device === peer);
  const denied = hostCalls.filter(([, channel, args]) => deniedByHost(channel, args ?? []))
    .map(([, channel, args]) => channel === 'git-review:remote-op'
      ? `${channel}:${String((args?.[0] as { op?: unknown } | undefined)?.op)}` : channel);
  expect(hostCalls.length).toBeGreaterThan(0);
  expect(denied).toEqual([]);
  expect(invoke.mock.calls.every(([device]) => device === peer)).toBe(true);
  expect(localReads.listAgentCommands).not.toHaveBeenCalled();
  expect(localReads.listAgentSkills).not.toHaveBeenCalled();
  expect(localReads.listTurnChangeSets).not.toHaveBeenCalled();
});
