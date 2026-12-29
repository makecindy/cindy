// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { FeatureSidebarSlotProvider } from '@/features/feature-context';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getDefaultVoiceInputSettings } from '../../shared/voiceInputData';
import type { AgentInputProjection } from '../../shared/agentInputQueue';
import type { Session } from '@/lib/ccAgent.types';
import i18n from '@/i18n';

const h = vi.hoisted(() => ({
  owner: 'snapshot-owner',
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

const SESSION_ID = 'snapshot-session';
const pendingCommit = 'b'.repeat(40);

function session(workingDir: string): Session {
  return { id: SESSION_ID, userId: h.owner, title: 'Snapshot task', source: 'desktop', status: 'active',
    agentKind: 'cc', model: 'fixture-model', effort: 'medium', permissionMode: 'auto',
    workingDir, workspaceKind: 'project', sdkSessionId: null, totalTokenUsage: 0,
    totalCostUsd: 0, contextTokens: 0, contextWindow: 200000, fastMode: false, clearedAt: null,
    pinnedAt: null, userSendAt: null, extraDirs: [], createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z' };
}

function projection(): AgentInputProjection {
  return { sessionId: SESSION_ID, turnInProgress: false,
    pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null,
    recovery: null, errorRetryText: null, credentialSwitchWait: null };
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

it.each([false, true])('shows the Windows read-only status for the normalized directory (recovered: %s)', async recovered => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
  const row = session('C:/repo/.cindy-worktrees/snap');
  const worktree = {
    sessionId: SESSION_ID, name: 'snap', path: 'C:\\repo\\.cindy-worktrees\\snap', baseRepo: 'C:\\repo',
    branch: 'cindy/snap', sourceBranch: 'main', createdAt: '2026-12-11T00:00:00Z', pendingCommit,
    ...(recovered ? { generation: 'second', recoveryKey: 'recovered-project-second' } : {}),
  };
  const unsubscribe = () => () => {};
  vi.stubGlobal('electronAPI', {
    platform: 'win32', remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: unsubscribe },
    worktreeListAll: async () => [worktree],
    worktreeGetForSession: async () => worktree,
    onWorktreeChanged: unsubscribe,
    worktreeDetectCwd: async () => ({ isGitRepo: true, isInsideWorktree: false }),
    modelGroups: { get: async () => ({ routes: [] }) },
    binding: { resolveSession: async () => ({ attached: false }), onChanged: unsubscribe },
    learn: { onEvent: unsubscribe },
    voiceInput: { getDataSnapshot: () => ({ settings: getDefaultVoiceInputSettings('win32') }),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      onDataChanged: unsubscribe, onEvent: unsubscribe, onGlobalShortcutTrigger: unsubscribe },
    ghosts: { listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [], onChanged: unsubscribe },
    onNewMakerWorktreeBranchChanged: unsubscribe, onSelectionContextMenuAddToChat: unsubscribe,
    onUsageSessionSpendChanged: unsubscribe,
    gitContext: { onChanged: unsubscribe, getForSession: async () => ({ source: 'none' }),
      findLinkedWorktree: async () => null,
      listAllPrRefs: async () => [], listPrRefs: async () => [], onPrRefsChanged: unsubscribe },
    sidebarSettings: { loadSnapshot: () => ({ dataOwnerId: h.owner, ownerGeneration: getDataOwnerGeneration().generation,
      hiddenProjectKeys: [], pinnedOrder: [], pinnedOrderIsAuthoritative: false, hiddenMainViewGhostIds: [] }), onHiddenProjectKeysChanged: unsubscribe },
    deviceLink: { getState: async () => ({ linkStatus: 'online', directDataDeviceIds: [], connectionIssue: null }),
      subscribe: async () => undefined, unsubscribe: async () => undefined, onRemotePush: unsubscribe,
      onStatusChanged: unsubscribe, onPresenceChanged: unsubscribe, onControlTargetChanged: unsubscribe,
      onPeerLinkReset: unsubscribe, onPeerLinkReopened: unsubscribe, onResponsivenessChanged: unsubscribe },
    maker: { plugins: { getState: async () => ({ effectiveEnabled: false }) }, listSideChats: async () => [],
      agent: { getStatus: async () => ({ binaryReady: true, authReady: true }) },
      listProviders: async () => ({ providers: [] }),
      listAvailableAgents: async () => ['cc'], getCapabilities: async () => h.capabilities,
      claudeOAuthStatus: async () => ({ authorized: true }), claudeSessionRouteGet: async () => null,
      onClaudeSessionRouteChanged: unsubscribe,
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
    localDb: { sessions: { list: async () => [row], get: async () => row, errorTailPending: async () => [] },
      sessionsPush: { onCreated: unsubscribe, onPatched: unsubscribe },
      subagentRuns: { list: async () => ({ runs: [] }), onChanged: unsubscribe }, messages: { list: async () => [] },
      recentWorkdirs: { list: async () => [], onChanged: unsubscribe }, projectAliases: { list: async () => [], onChanged: unsubscribe },
      orcaWorkflows: { listWorkersByLead: async () => [], getByLeadSession: async () => null } },
  });
  await i18n.changeLanguage('en');
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${SESSION_ID}`]}>
      <CCAgentSessionView sessionIdProp={SESSION_ID} sessionSnapshotProp={row} navigationMode="route-owner" />
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  await waitFor(() => {
    if (!document.querySelector('[contenteditable="true"]')) throw new Error('Waiting for the snapshot composer');
  });
  expect(await screen.findByText(recovered ? 'Read-only project' : 'Read-only snapshot')).toBeTruthy();
  if (recovered) expect(await screen.findByRole('button', { name: 'Create new worktree now' })).toBeTruthy();
});
