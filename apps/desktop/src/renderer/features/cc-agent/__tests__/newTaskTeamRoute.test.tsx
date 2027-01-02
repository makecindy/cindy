// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { COMPOSER_DRAFT_NEW_SESSION_KEY } from '@cindy/device-link';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import i18n from '@/i18n';
import type { Session } from '@/lib/ccAgent.types';
import { clearDraft, discardDraft, getDraftPresence } from '@/lib/composerDraftStore';
import { registerDesktopRemoteOutboxHandlers } from '@/lib/desktopRemoteOutbox';
import { makerChatStore } from '@/lib/makerChatStore';
import { getDraft, patchDraft, setNewMakerDraftOwner, switchVendor } from '@/state/newMakerDraft';
import { setPendingHandoffOwner, takeRecoverableHandoff } from '@/state/pendingFirstMessage';
import { resetProvisionalDraftTaskForTest } from '../provisionalDraftTask';
import { createOrcaUiAssignmentDispatchClaims, createOrcaUiAssignmentHistoryGate } from '../../../../main/maker-ipc/orcaUiAssignmentHistoryGate';
import type { AgentInputProjection, AgentInputQueuedMessage } from '../../../../shared/agentInputQueue';
import { getDefaultVoiceInputSettings } from '../../../../shared/voiceInputData';
import { CCAgentSessionView } from '../CCAgentSessionView';
import { getRecoverableDeferredUiAssignment, setDeferredUiAssignmentOwner } from '../deferredUiAssignment';
import { NewMakerDraftRoute } from '../NewMakerDraftRoute';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '../newMakerDraftKeys';
import { newTaskWorkerTeamDraftScope, readWorkerTeamDraftMemory } from '../workerTeamDraftMemory';
import { getNewTaskTeamMembersWithStaleLeadProject, readNewTaskTeamDraft } from '../newTaskTeamDraft';
import { createWorkerDraft } from '../workerFormDraft';
import { FeatureSidebarSlotProvider } from '../../feature-context';

const deviceId = 'fixture-team-host';
const secondDeviceId = 'fixture-second-team-host';
const projectDir = '/fixture/team-project';
const modelId = 'codex/gpt-5.5';
const ownerId = 'fixture-team-owner';
const recoveryId = 'f34d8b9e-74d4-46fc-8ee0-cade6cc07135';

const hostCatalogue = vi.hoisted(() => {
  const models = [{ id: 'codex/gpt-5.5', name: 'GPT 5.5', contextWindow: 200000, efforts: [], defaultEffort: null }];
  return {
    providers: [{
      id: 'fixture-team-provider', name: 'Fixture provider', source: 'user', connected: true, auth: { method: 'none' },
      agents: ['codex'], remoteInvocationEnabled: true, routing: { codex: {} }, models: { codex: models },
    }],
    capabilities: {
      supportOrca: true, supportsOrcaWorkerPermissionMode: true, supportsOrcaWorkerProject: true,
      supportsDeferredOrcaUiAssignment: true,
      availableModels: models.map(model => ({ ...model, displayName: model.name })), effortLevels: [],
      permissionModes: [{ id: 'auto', displayName: 'Auto' }], hasFastMode: false,
    },
    devices: [
      { deviceId: 'fixture-team-host', name: 'Team Host', online: true, remoteControlEnabled: true, controlEnabled: true, platform: 'linux' },
      { deviceId: 'fixture-second-team-host', name: 'Second Team Host', online: true, remoteControlEnabled: true, controlEnabled: true, platform: 'linux' },
    ],
  };
});

vi.mock('@/contexts/AuthContext', async importOriginal => ({
  ...await importOriginal<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: ownerId, dataOwnerGeneration: getDataOwnerGeneration().generation }),
}));

vi.mock('@/hooks/useVendorAuthGate', () => ({
  useVendorAuthGate: () => ({ checkAndConfirm: async () => ({ proceed: true }) }),
}));

vi.mock('@/hooks/useAgentCapabilities', async importOriginal => ({
  ...await importOriginal<typeof import('@/hooks/useAgentCapabilities')>(),
  useAgentCapabilities: () => ({ capabilities: hostCatalogue.capabilities, loading: false, error: null }),
}));

vi.mock('@/hooks/useProviders', async importOriginal => ({
  ...await importOriginal<typeof import('@/hooks/useProviders')>(),
  useProviders: () => ({ providers: hostCatalogue.providers, loading: false }),
}));

vi.mock('@/hooks/useDeviceProviders', async importOriginal => ({
  ...await importOriginal<typeof import('@/hooks/useDeviceProviders')>(),
  useDeviceProviders: () => ({ providers: hostCatalogue.providers, loading: false, unsupported: false, error: null }),
}));

vi.mock('@/hooks/useControllableDevices', async importOriginal => ({
  ...await importOriginal<typeof import('@/hooks/useControllableDevices')>(),
  useSelectableDevices: () => ({ devices: hostCatalogue.devices, loaded: true }),
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', async importOriginal => ({
  ...await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => hostCatalogue.devices,
}));

vi.mock('../hooks/useCollabProjectPolicy', () => ({
  useCollabProjectPolicy: () => ({ enabled: true, loading: false, unavailable: false }),
}));

afterEach(() => {
  cleanup();
  resetProvisionalDraftTaskForTest();
  clearDraft(COMPOSER_DRAFT_NEW_SESSION_KEY);
  clearDraft(NEW_MAKER_DRAFT_KEY);
  clearDraft(remoteNewMakerDraftKey(deviceId));
  clearDraft(remoteNewMakerDraftKey(secondDeviceId));
  clearDraft(`remote-create-draft-${recoveryId}`);
  registerDesktopRemoteOutboxHandlers({ onCreationCompleted: undefined });
  setNewMakerDraftOwner(null);
  setPendingHandoffOwner(null);
  setDeferredUiAssignmentOwner(null);
  setDataOwnerGeneration(null);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('keeps the model edit marker in the live team draft only', async () => {
  setNewMakerDraftOwner(ownerId);
  const values = { ...createWorkerDraft(false), selectedRole: 'reviewer', effort: 'low', modelSettingsEdited: true } as const;
  const team = {
    version: 1 as const,
    draft: { members: [{ id: 'reviewer', values }], pinnedDevices: [], customRoles: [] },
    members: [{ id: 'reviewer', form: { agent: 'codex' as const, role: 'reviewer', model: values.model,
      effort: 'low', providerId: null, initialTask: '' } }],
  };
  patchDraft({ collab: { enabled: true, worker: 'codex', team } });
  expect(getDraft().collab.team?.draft.members[0].values.modelSettingsEdited).toBe(true);
  const key = `xdt:newMakerTeamDraft:v1:${encodeURIComponent(ownerId)}`;
  await waitFor(() => expect(window.localStorage.getItem(key)).not.toBeNull());
  const saved = window.localStorage.getItem(key)!;
  expect(saved).not.toContain('modelSettingsEdited');
  const restored = readNewTaskTeamDraft(JSON.parse(saved).team);
  expect(restored?.draft.members[0].values).toMatchObject({ effort: 'low', modelSelectionChosen: false });
  expect(restored?.draft.members[0].values).not.toHaveProperty('modelSettingsEdited');
});

const newTaskRoutes: Array<{
  route: 'remote' | 'ordinary' | 'local-slash' | 'goal' | 'remote-goal';
  retry: boolean;
  workerSnapshotDelay: number;
  reload?: boolean;
  rejectInput?: boolean;
  editSource?: boolean;
  appendedTasks?: boolean;
  reloadAssignments?: boolean;
  retryRejectedInput?: 'same-view' | 'reloaded' | 'unknown' | 'remote-media' | 'remote-unknown';
  remoteClockSkew?: boolean;
  desktopCommand?: boolean;
  legacyHost?: boolean;
  teamModeDisabled?: boolean;
  sendWithoutConfirmingTeam?: boolean;
  recoveryRemoteDraft?: boolean;
  switchToSingleAfterRejection?: boolean;
  memberProjects?: boolean;
  clearRemoteTeam?: boolean;
  withdrawTeam?: 'close' | 'cancel action' | 'close from single mode';
}> = [
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, appendedTasks: true, memberProjects: true, reloadAssignments: true },
  { route: 'remote', retry: false, workerSnapshotDelay: 255 },
  { route: 'remote', retry: true, workerSnapshotDelay: 276 },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0 },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, teamModeDisabled: true },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, sendWithoutConfirmingTeam: true },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, withdrawTeam: 'close' },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, withdrawTeam: 'cancel action' },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, withdrawTeam: 'close from single mode' },
  { route: 'remote', retry: false, workerSnapshotDelay: 0, clearRemoteTeam: true },
  { route: 'remote', retry: false, workerSnapshotDelay: 0, sendWithoutConfirmingTeam: true },
  { route: 'remote', retry: false, workerSnapshotDelay: 0, sendWithoutConfirmingTeam: true, recoveryRemoteDraft: true },
  { route: 'goal', retry: false, workerSnapshotDelay: 0 },
  { route: 'ordinary', retry: true, workerSnapshotDelay: 0 },
  { route: 'goal', retry: true, workerSnapshotDelay: 300 },
  { route: 'remote-goal', retry: true, workerSnapshotDelay: 300, appendedTasks: true },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, reload: true },
  { route: 'goal', retry: false, workerSnapshotDelay: 0, reload: true },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, rejectInput: true },
  { route: 'goal', retry: false, workerSnapshotDelay: 0, editSource: true },
  { route: 'remote', retry: false, workerSnapshotDelay: 255, appendedTasks: true },
  { route: 'remote', retry: false, workerSnapshotDelay: 255, appendedTasks: true, reloadAssignments: true },
  { route: 'remote', retry: false, workerSnapshotDelay: 255, appendedTasks: true, remoteClockSkew: true },
  { route: 'remote', retry: false, workerSnapshotDelay: 0, appendedTasks: true, retryRejectedInput: 'remote-media' },
  { route: 'remote', retry: false, workerSnapshotDelay: 0, appendedTasks: true, retryRejectedInput: 'remote-unknown' },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, appendedTasks: true, rejectInput: true },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, appendedTasks: true, retryRejectedInput: 'same-view' },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, appendedTasks: true, retryRejectedInput: 'reloaded' },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, appendedTasks: true, retryRejectedInput: 'unknown' },
  { route: 'local-slash', retry: false, workerSnapshotDelay: 0, reload: true },
  { route: 'local-slash', retry: false, workerSnapshotDelay: 0, appendedTasks: true, retryRejectedInput: 'same-view' },
  { route: 'local-slash', retry: false, workerSnapshotDelay: 0, appendedTasks: true, retryRejectedInput: 'unknown' },
  { route: 'ordinary', retry: false, workerSnapshotDelay: 0, appendedTasks: true, desktopCommand: true },
  { route: 'remote', retry: false, workerSnapshotDelay: 255, appendedTasks: true, legacyHost: true },
  { route: 'remote', retry: true, workerSnapshotDelay: 0, switchToSingleAfterRejection: true },
];

it.each(newTaskRoutes)('handles first input from the $route new-task route (retry: $retry, reload: $reload, reject: $rejectInput, edit: $editSource, append tasks: $appendedTasks, reload assignments: $reloadAssignments, retry rejected input: $retryRejectedInput, clock skew: $remoteClockSkew, desktop command: $desktopCommand, legacy Host: $legacyHost, build switch off: $teamModeDisabled, unconfirmed team: $sendWithoutConfirmingTeam, recovery draft: $recoveryRemoteDraft, single after rejection: $switchToSingleAfterRejection, member projects: $memberProjects, withdraw team: $withdrawTeam, clear remote team: $clearRemoteTeam)', async ({ route, retry, workerSnapshotDelay, reload, rejectInput, editSource, appendedTasks, reloadAssignments, retryRejectedInput, remoteClockSkew, desktopCommand, legacyHost, teamModeDisabled, sendWithoutConfirmingTeam, recoveryRemoteDraft, switchToSingleAfterRejection, memberProjects, withdrawTeam, clearRemoteTeam }) => {
  const workerDir = '/fixture/worker-project';
  const remote = route === 'remote' || route === 'remote-goal';
  const goal = route === 'goal' || route === 'remote-goal';
  const localSlash = route === 'local-slash';
  const hostClockLagMs = route === 'remote-goal' || remoteClockSkew ? 5_000 : 0;
  const leadText = desktopCommand ? '/review inspect' : localSlash ? '/fixture-skill inspect' : 'Hello Lead';
  vi.stubEnv('DEV', false);
  vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', teamModeDisabled ? '0' : undefined);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
  const session: Session = {
    id: '', userId: ownerId, agentKind: 'codex', model: modelId, providerId: 'fixture-team-provider', effort: 'medium',
    permissionMode: 'auto', workspaceKind: 'project', workingDir: projectDir, title: 'Team project',
    ...(remote ? { deviceLinkDeviceId: deviceId } : {}), status: 'active', createdAt: '2026-12-10T19:00:00.000Z',
    updatedAt: '2026-12-10T19:00:00.000Z', extraDirs: [], orcaRole: null, sdkSessionId: null,
    totalTokenUsage: 0, totalCostUsd: 0, contextTokens: 0, contextWindow: 200000, fastMode: false,
    clearedAt: null, pinnedAt: null, userSendAt: null,
  };
  const workers: Array<{ id: string; sessionId: string; teamId: string; leadSessionId: string; label: string; status: string }> = [];
  const addWorker = (label: string) => {
    const worker = { id: `worker-${label}`, sessionId: `session-${label}`, teamId: 'fixture-team', leadSessionId: session.id, label, status: 'idle' };
    workers.push(worker);
    return { workerId: worker.id, workerSessionId: worker.sessionId, dispatched: false };
  };
  const reply = Promise.withResolvers<void>();
  const inputReply = Promise.withResolvers<void>();
  const manualRetryReply = Promise.withResolvers<void>();
  const lateWorkerReply = Promise.withResolvers<void>();
  const assignmentReply = Promise.withResolvers<{ ok: true }>();
  const assign = vi.fn<(lead: string, worker: string, task: string, cutoff: number) => Promise<{ ok: true }>>(
    () => assignmentReply.promise,
  );
  const assignmentClaims = createOrcaUiAssignmentDispatchClaims();
  let leadIdentity: { clientId: string; createdAt: string };
  let durableInput: AgentInputQueuedMessage | undefined;
  const durableHistory = () => durableInput ? [{
    id: 'durable-lead-input', sessionId: session.id, role: 'user',
    clientId: durableInput.clientId, createdAt: durableInput.chatMessage.createdAt, content: { text: durableInput.text },
  }] : [];
  let durableGoal: { objective: string; atMs: number } | undefined;
  const leadWrites: string[] = [];
  const setFixtureGoal = vi.fn(async (objective: string) => {
    leadWrites.push(objective);
    await inputReply.promise;
    durableGoal = { objective, atMs: hostClockLagMs ? Date.parse(session.createdAt) + 100 : Date.now() };
  });
  const startReview = vi.fn(async () => undefined);
  let enableAttempts = 0;
  const history = createOrcaUiAssignmentHistoryGate({
    timeoutMs: 0,
    hasUserMessageSince: async (id, since) => id === session.id
      && (durableGoal?.atMs ?? Date.parse(durableInput?.chatMessage.createdAt ?? '')) >= since,
  });
  const inputProjection = (): AgentInputProjection => ({
    sessionId: session.id, turnInProgress: false, pendingQueue: [], steeringQueueClientIds: [],
    queuePaused: false, queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [],
    queueAbortPending: false, error: null, recovery: null, errorRetryText: null, credentialSwitchWait: null,
  });
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[] = []) => {
    switch (channel) {
      case 'maker:get-new-maker-defaults':
        return { model: modelId, providerId: 'fixture-team-provider', selectedAgentKind: 'codex', permissionMode: 'auto' };
      case 'maker:get-capabilities': return legacyHost
        ? { ...hostCatalogue.capabilities, supportsDeferredOrcaUiAssignment: undefined }
        : hostCatalogue.capabilities;
      case 'maker:list-available-agents': return ['codex'];
      case 'maker:worker-roles:get': return { roles: [] };
      case 'maker:worker-roles:apply': return {};
      case 'maker:worker-permission-preference': return { defaultMode: 'auto', override: null };
      case 'maker:provider:list': return { providers: hostCatalogue.providers };
      case 'maker:create-session': {
        session.id = (args[0] as { id: string }).id;
        session.createdAt = new Date(Date.now() - hostClockLagMs).toISOString();
        if (!goal) {
          const preview = remoteProjectsStore.getCreationPreview(session.id)!;
          leadIdentity = { clientId: preview.message.clientId, createdAt: preview.row.createdAt };
        }
        return { sessionId: session.id, workDir: projectDir };
      }
      case 'local-db:sessions:get': return session;
      case 'local-db:sessions:list': return [];
      case 'local-db:messages:list': return durableHistory();
      case 'maker:collaboration-settings:get': return { workerHardLimit: 6, workerSoftLimit: 4 };
      case 'local-db:orca-workflows:list-workers-by-lead': return workers;
      case 'local-db:orca-workflows:get-by-lead': return workers.length ? { id: 'fixture-team', leadSessionId: session.id, status: 'active' } : null;
      case 'maker:session:enable-orca':
        await reply.promise;
        enableAttempts += 1;
        if (retry && enableAttempts === 1) throw new Error('[INVALID_PARAMS] Worker configuration rejected');
        session.orcaRole = 'lead';
        return {
          ...addWorker((args[1] as { label: string }).label),
          uiAssignmentSnapshotBeforeMs: remote && !goal
            ? Date.parse(leadIdentity.createdAt) + workerSnapshotDelay
              : (durableGoal?.atMs ?? Date.now() - hostClockLagMs) + workerSnapshotDelay,
        };
      case 'maker:goal:set': return setFixtureGoal((args[0] as { objective: string }).objective);
      case 'maker:input:enqueue':
        if (retryRejectedInput || desktopCommand) {
          const input = args[1] as AgentInputQueuedMessage;
          leadWrites.push(input.text);
          if (leadWrites.length === 1 && !desktopCommand) {
            const { createdAt } = input.chatMessage;
            if (!createdAt) throw new Error('Expected a timestamp for the original Lead input');
            leadIdentity = { clientId: input.clientId, createdAt };
            await inputReply.promise;
            const code = localSlash ? 'PERMISSION_DENIED' : 'INVALID_PARAMS';
            if (retryRejectedInput === 'remote-media') throw new Error('[DEVICE_LINK_MEDIA_ACCESS_DENIED] Media access denied');
            if (retryRejectedInput === 'unknown' || retryRejectedInput === 'remote-unknown') {
              throw new Error('Host disconnected before returning an enqueue response');
            }
            throw new Error(`[${code}] Lead input rejected before enqueue`);
          }
          await manualRetryReply.promise;
          durableInput = input;
          return inputProjection();
        }
        await inputReply.promise;
        durableInput = args[1] as AgentInputQueuedMessage;
        if (remoteClockSkew) {
          durableInput = { ...durableInput, chatMessage: { ...durableInput.chatMessage,
            createdAt: new Date(Date.parse(session.createdAt) + 100).toISOString(),
          } };
        }
        return inputProjection();
      case 'maker:worker:dispatch-ui-assignment': {
        const [leadSessionId, workerSessionId, task, snapshotBeforeMs, wait] = args as [string, string, string, number, boolean];
        if (wait && !(await history.waitUntilQueryable(leadSessionId, snapshotBeforeMs))) {
          throw new Error('[PRECONDITION_FAILED] Lead input was not queryable');
        }
        return assignmentClaims.runOnce({ leadSessionId, workerSessionId, snapshotBeforeMs }, () =>
          assign(leadSessionId, workerSessionId, task, snapshotBeforeMs));
      }
      case 'maker:input:get-projection': return inputProjection();
      case 'maker:worker:create': {
        const { label } = args[0] as { label: string };
        if (retryRejectedInput === 'same-view' && label === 'reviewer') await lateWorkerReply.promise;
        return addWorker(label);
      }
      case 'maker:orca:execution-devices': return { devices: [] };
      case 'maker:list-agent-skills': return { success: true, skills: [] };
      case 'maker:list-agent-commands': return { success: true, commands: [] };
      default: return null;
    }
  });
  const sendLocal = !remote && !retryRejectedInput && !desktopCommand && vi.spyOn(makerChatStore, 'sendMessage').mockImplementation(async (_id, text) => {
    leadWrites.push(text);
    if (text === 'Hello Lead') {
      await inputReply.promise;
      return !rejectInput;
    }
    return true;
  });
  const unsubscribe = () => () => {};
  vi.stubGlobal('electronAPI', {
    remoteOutbox: { list: vi.fn(async () => []), upsert: vi.fn(async () => {}), remove: vi.fn(async () => {}), removeSession: vi.fn(async () => {}) },
    platform: 'linux',
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: unsubscribe },
    worktreeListAll: async () => [],
    fsBrowse: { statPath: async (directory: string) => ({ kind: 'dir', resolvedPath: directory }) },
    worktreeDetectCwd: async ({ cwd }: { cwd: string }) => memberProjects
      ? { isGitRepo: true, isInsideWorktree: false, repoRoot: cwd, currentBranch: 'main' }
      : { isGitRepo: false, isInsideWorktree: false },
    worktreeListBranches: async () => ({ branches: ['main', 'feature-worker'], current: 'main' }),
    getNewMakerWorktreeBranchPreference: async () => null,
    modelGroups: { get: async () => ({ routes: [] }) },
    binding: { resolveSession: async () => ({ attached: false }), onChanged: unsubscribe },
    learn: { onEvent: unsubscribe },
    voiceInput: {
      getDataSnapshot: () => ({ settings: getDefaultVoiceInputSettings('linux') }),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      onDataChanged: unsubscribe, onEvent: unsubscribe, onGlobalShortcutTrigger: unsubscribe,
    },
    ghosts: { listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [], onChanged: unsubscribe },
    onNewMakerWorktreeBranchChanged: unsubscribe,
    onSelectionContextMenuAddToChat: unsubscribe,
    onUsageSessionSpendChanged: unsubscribe,
    gitContext: { listAllPrRefs: async () => [], listPrRefs: async () => [], onPrRefsChanged: unsubscribe },
    sidebarSettings: {
      loadSnapshot: () => ({
        dataOwnerId: ownerId, ownerGeneration: getDataOwnerGeneration().generation,
        hiddenProjectKeys: [], pinnedOrder: [], pinnedOrderIsAuthoritative: false, hiddenMainViewGhostIds: [],
      }),
      onHiddenProjectKeysChanged: unsubscribe,
    },
    deviceLink: {
      invoke, getState: async () => ({ linkStatus: 'online', directDataDeviceIds: [deviceId], connectionIssue: null }),
      subscribe: async () => undefined, unsubscribe: async () => undefined,
      onRemotePush: unsubscribe, onStatusChanged: unsubscribe, onPresenceChanged: unsubscribe,
      onControlTargetChanged: unsubscribe, onPeerLinkReset: unsubscribe, onResponsivenessChanged: unsubscribe,
    },
    maker: {
      plugins: { getState: async () => ({ effectiveEnabled: true }) },
      listAvailableAgents: async () => ['codex'], getCapabilities: async () => hostCatalogue.capabilities,
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
      getGoalStatus: async () => null,
      startReview,
      listDesktopCommands: async () => ({
        success: true, commands: desktopCommand ? [{ kind: 'desktop', name: 'review' }] : [],
      }),
      listAgentCommands: async () => ({ success: true, commands: [] }),
      listAgentSkills: async () => ({
        success: true, skills: localSlash ? [{ kind: 'agent-skill', name: 'fixture-skill', source: 'user' }] : [],
      }),
      onGoalStatusChanged: unsubscribe,
      getPendingInteractions: async () => [],
      onInteractionRequest: unsubscribe,
      onInteractionDismissed: unsubscribe,
      onTurnChangeSetUpdated: unsubscribe,
      listTurnChangeSets: async () => [],
      autoTitle: async () => ({ title: 'Team project' }),
      getSessionAgentSwitchIntent: async () => null,
      codexRuntimeRouteGet: async () => ({ authInjection: 'provider-oauth' }),
      onCodexRuntimeRouteChanged: unsubscribe,
      auth: { onStateChanged: unsubscribe },
      enableOrca: (...args: unknown[]) => invoke('', 'maker:session:enable-orca', args),
      workerPermissionPreference: async () => ({ defaultMode: 'auto', override: null }),
      setGoal: ({ objective }: { objective: string }) => setFixtureGoal(objective),
      dispatchOrcaUiAssignment: (...args: unknown[]) => invoke('', 'maker:worker:dispatch-ui-assignment', args),
      input: {
        enqueue: (...args: unknown[]) => invoke('', 'maker:input:enqueue', args),
        getProjection: async () => inputProjection(),
        onProjectionChanged: unsubscribe,
      },
      silentEncryptedRetryGet: async () => ({ enabled: false }),
      crossAgent: { onStep: unsubscribe, detect: async () => ({ items: [] }) },
      onDesktopCommandTriggered: unsubscribe, onPiPackagesChanged: unsubscribe,
      onSessionCredentialSwitchApplied: unsubscribe, onSessionCredentialSwitchFailed: unsubscribe,
    },
    localDb: {
      sessions: { list: async () => [], get: async () => session, errorTailPending: async () => [], create: async ({ id }: { id: string }) => {
        session.id = id;
        return session;
      } },
      sessionsPush: { onCreated: unsubscribe, onPatched: unsubscribe },
      subagentRuns: { list: async () => ({ runs: [] }), onChanged: unsubscribe },
      messages: { list: async () => retryRejectedInput || desktopCommand ? durableHistory() : [] },
      recentWorkdirs: { list: async () => memberProjects ? [{ path: workerDir, exists: true }] : [], onChanged: unsubscribe },
      projectAliases: { list: async () => [], onChanged: unsubscribe },
      orcaWorkflows: {
        getCollaborationSettings: () => invoke('', 'maker:collaboration-settings:get'),
        listWorkersByLead: () => invoke('', 'local-db:orca-workflows:list-workers-by-lead'),
        getByLeadSession: () => invoke('', 'local-db:orca-workflows:get-by-lead'),
        createWorker: (...args: unknown[]) => invoke('', 'maker:worker:create', args),
        listExecutionDevices: async () => [],
      },
    },
  });
  setDataOwnerGeneration(ownerId);
  setNewMakerDraftOwner(ownerId);
  setPendingHandoffOwner(ownerId);
  setDeferredUiAssignmentOwner(ownerId);
  registerDesktopRemoteOutboxHandlers({ onCreationCompleted: makerChatStore.resumeRemoteOptimisticSends });
  switchVendor('codex');
  patchDraft({ workingDir: projectDir, deviceLinkDeviceId: remote ? deviceId : undefined, deviceLinkDeviceName: remote ? 'Team Host' : undefined });
  await i18n.changeLanguage('zh-CN');
  const mountAt = (path: string) => {
    const router = createMemoryRouter([
      { path: '/cc-agent/new', element: <NewMakerDraftRoute /> },
      { path: '/cc-agent/:sessionId', element: <CCAgentSessionView navigationMode="route-owner" /> },
    ], { initialEntries: [recoveryRemoteDraft && path === '/cc-agent/new'
      ? { pathname: path, state: { remoteCreationRecoveryId: recoveryId } }
      : path] });
    const view = render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}>
        <RouterProvider router={router} />
      </FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
    return { router, unmount: view.unmount };
  };
  let { router, unmount } = mountAt('/cc-agent/new');
  const user = userEvent.setup();
  const getLeadEditor = () => waitFor(() => {
    const input = document.querySelector<HTMLElement>('[contenteditable="true"]');
    if (!input) throw new Error('The Lead composer is waiting for the draft');
    return input;
  });
  let editor = await getLeadEditor();
  await user.click(editor);
  await user.clear(editor);
  expect(document.activeElement).toBe(editor);
  await user.paste(leadText);
  expect(editor.textContent).toBe(leadText);
  const openPlanner = async () => {
    const menu = await waitFor(() => {
      const button = screen.getByRole<HTMLButtonElement>('button', { name: i18n.t('extraDirs.menuAria'), expanded: false });
      expect(button.disabled).toBe(false);
      return button;
    });
    await user.click(menu);
    expect(menu.getAttribute('aria-expanded')).toBe('true');
    await user.click(await screen.findByRole('menuitemcheckbox', { name: i18n.t('newChat.collaboration.modeLabel') }));
  };
  await openPlanner();
  if (teamModeDisabled) {
    const singleForm = await screen.findByRole('dialog', { name: i18n.t('orca.createWorker.enableCollabTitle') });
    expect(within(singleForm).getByRole('button', { name: i18n.t('orca.createWorker.enableCollabSubmit') })).toBeTruthy();
    expect(within(singleForm).queryByRole('radio', { name: i18n.t('orca.teamMode.team') })).toBeNull();
    expect(screen.queryByTestId('worker-team-canvas')).toBeNull();
    expect(screen.queryByRole('button', { name: i18n.t('orca.newTaskTeam.teamCount', { count: 0 }) })).toBeNull();
    expect(workers).toEqual([]);
    return;
  }
  await user.click(await screen.findByRole('radio', { name: i18n.t('orca.teamMode.team') }));
  const total = appendedTasks ? 3 : 2;
  const template = await screen.findByRole<HTMLButtonElement>('button', {
    name: i18n.t(appendedTasks ? 'orca.teamView.delivery' : 'orca.teamView.developmentReview'),
    pressed: false,
  });
  await waitFor(() => expect(template.disabled).toBe(false));
  await user.click(template);
  const teamCanvas = () => within(screen.getByTestId('worker-team-canvas'));
  await user.click(await teamCanvas().findByRole('button', { name: name =>
    name.split(' ')[0] === i18n.t('orca.createWorker.templates.developer.name') && !name.includes(' + '),
  }));
  const initialTasksByRole = { developer: 'Review the changes', tester: 'Run the tests', reviewer: 'Check the result' };
  const setInitialTask = async (value: string) => {
    fireEvent.change(await screen.findByRole('textbox', { name: i18n.t('orca.createWorker.initialTaskLabel') }), { target: { value } });
  };
  if (remote || (goal && retry) || appendedTasks) await setInitialTask(initialTasksByRole.developer);
  const chooseWorkerProject = async (withWorktree: boolean) => {
    const settings = within(screen.getByRole('complementary', { name: i18n.t('orca.teamView.memberSettings') }));
    const projectField = await settings.findByRole('button', { name: i18n.t('orca.workerProject.label') });
    expect(projectField.textContent).toBe(i18n.t('orca.workerProject.current'));
    await user.click(projectField);
    const picker = await screen.findByRole('dialog', {
      name: (_, dialog) => dialog.id === projectField.getAttribute('aria-controls'),
    });
    await user.click(await within(picker).findByRole('button', { name: /worker-project/ }));
    await waitFor(() => expect(settings.getByRole('button', { name: i18n.t('orca.workerProject.label') }).textContent).toBe('worker-project'));
    if (withWorktree) {
      await user.click(settings.getByRole('checkbox', { name: i18n.t('orca.workerProject.newWorktree') }));
      await user.click(settings.getByRole('button', { name: i18n.t('newChat.branchChip.label') }));
      await user.click(await screen.findByRole('option', { name: /^feature-worker$/ }));
      await within(await screen.findByTestId('worker-team-canvas')).findByText('worker-project', { exact: true });
    }
  };
  if (memberProjects) await chooseWorkerProject(true);
  if (appendedTasks) {
    for (const role of ['tester', 'reviewer'] as const) {
      await user.click(await teamCanvas().findByRole('button', { name: name =>
        name.split(' ')[0] === i18n.t(`orca.createWorker.templates.${role}.name`) && !name.includes(' + '),
      }));
      await setInitialTask(initialTasksByRole[role]);
      if (memberProjects && role === 'tester') await chooseWorkerProject(false);
    }
  }
  if (clearRemoteTeam) {
    const memberName = (role: 'developer' | 'reviewer') => i18n.t(`orca.createWorker.templates.${role}.name`);
    const remoteScope = newTaskWorkerTeamDraftScope(getDataOwnerGeneration(), remoteNewMakerDraftKey(deviceId), deviceId)!;
    expect(readWorkerTeamDraftMemory(remoteScope).draft?.members).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: i18n.t('orca.teamView.favorites.blank') }));
    expect(screen.getByRole('button', { name: i18n.t('orca.teamView.favorites.blank'), pressed: true })).toBeTruthy();
    expect(teamCanvas().queryByRole('button', { name: memberName('developer') })).toBeNull();
    expect(teamCanvas().queryByRole('button', { name: memberName('reviewer') })).toBeNull();
    expect(screen.queryByRole('button', { name: i18n.t('orca.teamView.favorites.restoreDraft') })).toBeNull();
    expect(readWorkerTeamDraftMemory(remoteScope).draft).toBeUndefined();
    await user.click(screen.getByRole('button', { name: i18n.t('orca.newTaskTeam.cancelTeam') }));
    expect(editor.textContent).toBe(leadText);
    return;
  }
  if (sendWithoutConfirmingTeam) {
    const unsentTask = 'An instruction for the unsent team';
    const draftKeyForHost = (hostDeviceId: string) =>
      recoveryRemoteDraft ? `remote-create-draft-${recoveryId}` : remoteNewMakerDraftKey(hostDeviceId);
    const planner = () => within(screen.getByRole('dialog', { name: i18n.t('orca.newTaskTeam.plannerTitle') }));
    const closePlanner = () => user.click(planner().getByRole('button', { name: i18n.t('orca.teamView.close') }));
    const teamMember = (role: 'developer' | 'reviewer') => teamCanvas()
      .queryByRole('button', { name: i18n.t(`orca.createWorker.templates.${role}.name`) });
    const expectRestoredTeam = async (initialTask: string) => {
      const dialog = within(await screen.findByRole('dialog', { name: i18n.t('orca.newTaskTeam.plannerTitle') }));
      await dialog.findByRole('radio', { name: i18n.t('orca.teamMode.team'), checked: true });
      expect(screen.queryByRole('dialog', { name: i18n.t('orca.teamView.addMember') })).toBeNull();
      expect(teamMember('reviewer')).toBeTruthy();
      await user.click(teamMember('developer')!);
      expect((await dialog.findByRole<HTMLTextAreaElement>('textbox', { name: i18n.t('orca.createWorker.initialTaskLabel') })).value)
        .toBe(initialTask);
    };
    await setInitialTask(unsentTask);
    await closePlanner();
    expect(screen.queryByRole('button', { name: i18n.t('orca.newTaskTeam.teamCount', { count: total }) })).toBeNull();
    expect(editor.textContent).toBe(leadText);
    await openPlanner();
    await expectRestoredTeam(unsentTask);
    await closePlanner();

    if (remote) {
      const secondTask = 'A separate instruction for the second computer';
      const switchHost = async (device: string, name: string) => {
        act(() => patchDraft({ deviceLinkDeviceId: device, deviceLinkDeviceName: name }));
        const nextEditor = await getLeadEditor();
        await waitFor(() => {
          expect(nextEditor.textContent).toBe(leadText);
          expect(getDraftPresence(draftKeyForHost(device))).toBe(true);
        });
        await user.click(nextEditor);
      };
      await switchHost(secondDeviceId, 'Second Team Host');
      await openPlanner();
      await screen.findByRole('radio', { name: i18n.t('orca.teamMode.single'), checked: true });
      await user.click(await screen.findByRole('radio', { name: i18n.t('orca.teamMode.team') }));
      expect(teamMember('developer')).toBeNull();
      expect(teamMember('reviewer')).toBeNull();
      const secondPlanner = planner();
      const secondTemplate = await secondPlanner.findByRole<HTMLButtonElement>('button', { name: i18n.t('orca.teamView.developmentReview'), pressed: false });
      await waitFor(() => expect(secondTemplate.disabled).toBe(false));
      await user.click(secondTemplate);
      await user.click(teamMember('developer')!);
      const instruction = await secondPlanner.findByRole<HTMLTextAreaElement>('textbox', { name: i18n.t('orca.createWorker.initialTaskLabel') });
      expect(instruction.value).toBe('');
      fireEvent.change(instruction, { target: { value: secondTask } });
      await closePlanner();

      await switchHost(deviceId, 'Team Host');
      await openPlanner();
      await expectRestoredTeam(unsentTask);
      await closePlanner();

      await switchHost(secondDeviceId, 'Second Team Host');
      await openPlanner();
      await expectRestoredTeam(secondTask);
      await closePlanner();
      await switchHost(deviceId, 'Team Host');
    }
    expect(screen.queryByRole('button', { name: i18n.t('orca.newTaskTeam.teamCount', { count: total }) })).toBeNull();
    const draftKey = remote ? draftKeyForHost(deviceId) : NEW_MAKER_DRAFT_KEY;
    const owner = getDataOwnerGeneration();
    const scope = newTaskWorkerTeamDraftScope(owner, draftKey, remote ? deviceId : undefined)!;
    const secondDraftKey = draftKeyForHost(secondDeviceId);
    const secondScope = remote && newTaskWorkerTeamDraftScope(owner, secondDraftKey, secondDeviceId)!;
    expect(readWorkerTeamDraftMemory(scope).draft?.members).toHaveLength(total);
    if (secondScope) expect(readWorkerTeamDraftMemory(secondScope).draft?.members).toHaveLength(total);
    await user.click(screen.getByRole('button', { name: i18n.t('newChat.sendButton.send') }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/cc-agent/${session.id}`));
    await act(async () => inputReply.resolve());
    if (remote) {
      await waitFor(() => expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toEqual([
        [deviceId, 'maker:input:enqueue', [session.id, expect.objectContaining({ text: leadText }), expect.anything()]],
      ]));
    } else {
      await waitFor(() => expect(leadWrites).toEqual([leadText]));
    }
    expect(invoke.mock.calls.some(([, channel]) => channel === 'maker:session:enable-orca')).toBe(false);
    await waitFor(() => expect(readWorkerTeamDraftMemory(scope)).toEqual({}));
    if (secondScope) {
      if (!recoveryRemoteDraft) {
        expect(readWorkerTeamDraftMemory(secondScope).draft?.members).toHaveLength(total);
        discardDraft(secondDraftKey);
      }
      expect(readWorkerTeamDraftMemory(secondScope)).toEqual({});
    }
    return;
  }
  const save = await screen.findByRole<HTMLButtonElement>('button', { name: '去写第一条消息' });
  await waitFor(() => expect(save.disabled).toBe(false));
  await user.click(save);
  if (withdrawTeam) {
    const teamChip = (count: number) => screen.findByRole('button', { name: i18n.t('orca.newTaskTeam.teamCount', { count }) });
    const memberButton = (role: 'developer' | 'reviewer') => teamCanvas()
      .queryByRole('button', { name: i18n.t(`orca.createWorker.templates.${role}.name`) });
    const removeMember = async (role: 'developer' | 'reviewer') => {
      await user.click(memberButton(role)!);
      const settings = within(screen.getByRole('complementary', { name: i18n.t('orca.teamView.memberSettings') }));
      await user.click(settings.getByRole('button', {
        name: i18n.t('orca.teamView.removeMember', { name: i18n.t(`orca.createWorker.templates.${role}.name`) }),
      }));
    };
    const closePlanner = () => user.click(screen.getByRole('button', { name: i18n.t('orca.teamView.close') }));
    await user.click(await teamChip(2));
    await removeMember('developer');
    await closePlanner();
    expect(await teamChip(1)).toBeTruthy();
    expect(screen.getByText(i18n.t('orca.newTaskTeam.reviewChanges'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: i18n.t('orca.newTaskTeam.sendAndEnable') }));
    await screen.findByRole('radio', { name: i18n.t('orca.teamMode.team'), checked: true });
    expect(leadWrites).toEqual([]);
    expect(workers).toHaveLength(0);
    expect(memberButton('developer')).toBeNull();
    await removeMember('reviewer');
    const cancel = screen.getByRole<HTMLButtonElement>('button', { name: i18n.t('orca.newTaskTeam.cancelTeam') });
    expect(cancel.disabled).toBe(false);
    if (withdrawTeam === 'close') await closePlanner();
    else if (withdrawTeam === 'close from single mode') {
      await user.click(screen.getByRole('radio', { name: i18n.t('orca.teamMode.single') }));
      await user.click(screen.getByRole('button', { name: i18n.t('orca.createWorker.closeAria') }));
    } else await user.click(cancel);
    expect(getDraft().collab).toMatchObject({ enabled: false });
    expect(getDraft().collab.team).toBeUndefined();
    expect(screen.queryByRole('button', { name: /团队 · / })).toBeNull();
    expect(screen.queryByRole('button', { name: i18n.t('orca.newTaskTeam.sendAndEnable') })).toBeNull();
    expect(editor.textContent).toBe(leadText);
    await openPlanner();
    await user.click(await screen.findByRole('radio', { name: i18n.t('orca.teamMode.team') }));
    expect(memberButton('developer')).toBeNull();
    expect(memberButton('reviewer')).toBeNull();
    await user.click(screen.getByRole('button', { name: i18n.t('orca.newTaskTeam.cancelTeam') }));
    await user.click(screen.getByRole('button', { name: i18n.t('newChat.sendButton.send') }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/cc-agent/${session.id}`));
    await act(async () => inputReply.resolve());
    await waitFor(() => expect(leadWrites).toEqual([leadText]));
    expect(workers).toHaveLength(0);
    return;
  }
  if (memberProjects) {
    unmount();
    setNewMakerDraftOwner(null);
    setNewMakerDraftOwner(ownerId);
    const restored = readNewTaskTeamDraft(getDraft().collab.team);
    expect(restored?.members.map(({ form }) => ({ workingDir: form.workingDir, projectPath: form.projectPath, worktree: form.worktree }))).toEqual([
      { workingDir: workerDir, projectPath: workerDir, worktree: { sourceBranch: 'feature-worker' } },
      { workingDir: workerDir, projectPath: workerDir, worktree: undefined },
      { workingDir: undefined, projectPath: undefined, worktree: undefined },
    ]);
    expect(restored?.draft.members[0].values.project.target).toEqual({ directory: workerDir });
    ({ router, unmount } = mountAt('/cc-agent/new'));
    editor = await getLeadEditor();
  }
  await user.click(await screen.findByRole('button', { name: i18n.t('orca.newTaskTeam.teamCount', { count: total }) }));
  const reopenSave = await screen.findByRole<HTMLButtonElement>('button', { name: '去写第一条消息' });
  await waitFor(() => expect(reopenSave.disabled).toBe(false));
  await user.click(reopenSave);
  expect(editor.textContent).toBe(leadText);
  if (goal) {
    await user.type(editor, ' @');
    await user.click(await screen.findByText(i18n.t('goal.newGoalMenuItem'), { exact: true }));
    await user.click(await screen.findByRole('button', { name: i18n.t('goal.newGoalDialog.start') }));
  } else {
    await user.click(await screen.findByRole('button', { name: i18n.t('orca.newTaskTeam.sendAndEnable') }));
  }

  if (memberProjects) {
    await waitFor(() => expect(invoke.mock.calls.find(([, channel]) => channel === 'maker:session:enable-orca')?.[2]?.[1]).toMatchObject({
      workingDir: workerDir, projectPath: workerDir, worktree: { sourceBranch: 'feature-worker' }, deferDelegateTask: true,
    }));
  }
  const panel = await screen.findByRole('complementary', { name: i18n.t('orca.teamProgress.title') });
  const progress = panel.closest<HTMLElement>('[role=dialog]')!;
  await within(panel).findByText(i18n.t('orca.teamProgress.status.creating'), { exact: true });
  expect(router.state.location.pathname).toBe(`/cc-agent/${session.id}`);
  const recoverableKind = goal ? 'goal' : 'message';
  if (editSource) {
    await act(async () => router.navigate('/cc-agent/new'));
    const nextEditor = await getLeadEditor();
    await user.clear(nextEditor);
    await user.type(nextEditor, 'A different Goal draft');

    await act(async () => reply.resolve());
    await waitFor(() => expect(setFixtureGoal).toHaveBeenCalledExactlyOnceWith('Hello Lead'));
    await act(async () => inputReply.resolve());
    expect(nextEditor.textContent).toBe('A different Goal draft');
    expect(getDraft().collab.team).toBeDefined();
    expect(router.state.location.pathname).toBe('/cc-agent/new');
    expect(takeRecoverableHandoff(session.id, 'goal')).toBeNull();
    return;
  }
  if (reload) {
    await user.click(within(progress).getByRole('button', { name: i18n.t('orca.teamProgress.background') }));
    if (localSlash) expect(getDraftPresence(session.id)).toBe(false);
    else expect((await getLeadEditor()).textContent).toBe('');
    expect(leadWrites).toEqual([]);

    unmount();
    if (localSlash) {
      expect(getDraftPresence(COMPOSER_DRAFT_NEW_SESSION_KEY)).toBe(false);
      const sameRun = mountAt(`/cc-agent/${session.id}`);
      await screen.findByRole('heading', { name: i18n.t('orca.teamChatCard.creating') });
      expect(getDraftPresence(session.id)).toBe(false);
      sameRun.unmount();
    }
    setDataOwnerGeneration(ownerId);
    const reopened = mountAt(`/cc-agent/${session.id}`);
    const recoveredEditor = await getLeadEditor();
    await waitFor(() => expect(recoveredEditor.textContent).toBe(leadText));
    expect(takeRecoverableHandoff(session.id, recoverableKind)).toBeNull();
    expect(leadWrites).toEqual([]);

    await user.clear(recoveredEditor);
    reopened.unmount();
    mountAt(`/cc-agent/${session.id}`);
    expect((await getLeadEditor()).textContent).toBe('');
    await act(async () => reply.resolve());
    expect(leadWrites).toEqual([]);
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:session:enable-orca')).toHaveLength(1);
    return;
  }
  if (goal && retry) {
    expect(setFixtureGoal).not.toHaveBeenCalled();
    await act(async () => reply.resolve());
    await waitFor(() => expect(setFixtureGoal).toHaveBeenCalledExactlyOnceWith('Hello Lead'));
    expect(assign).not.toHaveBeenCalled();
    await act(async () => inputReply.resolve());
    await within(progress).findByText(i18n.t('orca.newTaskTeam.firstMessageSent'));
    expect(takeRecoverableHandoff(session.id, recoverableKind)).toBeNull();
    await user.click(await within(progress).findByRole('button', { name: i18n.t('orca.teamProgress.retry') }));
    const taskedCount = appendedTasks ? total : 1;
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(taskedCount));
    expect(assign.mock.calls.map(([lead, worker, task]) => [lead, worker, task])).toEqual(
      expect.arrayContaining(workers.slice(0, taskedCount).map(({ sessionId, label }) => [
        session.id, sessionId, initialTasksByRole[label as keyof typeof initialTasksByRole],
      ])),
    );
    for (const [, , , cutoff] of assign.mock.calls) {
      if (remote) expect(cutoff).toBe(Date.parse(session.createdAt));
      expect([durableGoal].filter(item => item && item.atMs >= cutoff).map(item => item?.objective)).toEqual(['Hello Lead']);
    }
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:dispatch-ui-assignment')).toEqual(
      assign.mock.calls.map(args => [remote ? deviceId : '', 'maker:worker:dispatch-ui-assignment', [...args, false]]),
    );
    expect(setFixtureGoal).toHaveBeenCalledOnce();
    expect(invoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
    await act(async () => assignmentReply.resolve({ ok: true }));
    return;
  }
  if (retryRejectedInput || desktopCommand) {
    if (!desktopCommand) await user.click(within(progress).getByRole('button', { name: i18n.t('orca.teamProgress.background') }));
    await act(async () => reply.resolve());
    if (desktopCommand) {
      await waitFor(() => expect(startReview).toHaveBeenCalledExactlyOnceWith({
        sourceSessionId: session.id, focus: 'inspect',
      }));
      expect(leadWrites).toEqual([]);
      expect(within(progress).queryByText(i18n.t('orca.newTaskTeam.firstMessageSent'))).toBeNull();
      await user.click(await within(progress).findByRole('button', { name: i18n.t('orca.teamProgress.done') }));
    } else {
      await waitFor(() => expect(leadWrites).toEqual([leadText]));
    }
    await waitFor(() => expect(workers).toHaveLength(retryRejectedInput === 'same-view' ? 2 : total));
    expect(assign).not.toHaveBeenCalled();
    if (!desktopCommand) await act(async () => inputReply.resolve());
    if (retryRejectedInput === 'remote-unknown') {
      await waitFor(() => expect(makerChatStore.getSnapshot(session.id).pendingQueue).toEqual(expect.arrayContaining([
        expect.objectContaining({ clientId: leadIdentity.clientId, remoteDelivery: expect.objectContaining({ state: 'unconfirmed' }) }),
      ])));
      durableInput = { clientId: 'other-durable-input', text: 'An unrelated input',
        chatMessage: { createdAt: new Date().toISOString() } } as AgentInputQueuedMessage;
      await act(async () => makerChatStore.reloadMessages(session.id));
      expect(makerChatStore.getSnapshot(session.id).messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ clientId: durableInput.clientId, role: 'user' }),
      ]));
      expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:dispatch-ui-assignment')).toEqual([]);
      return;
    }
    const restoredEditor = await getLeadEditor();
    if (retryRejectedInput === 'remote-media') {
      await waitFor(() => expect(makerChatStore.getSnapshot(session.id).pendingQueue).toHaveLength(0));
    } else {
      await waitFor(() => expect(restoredEditor.textContent).toBe(desktopCommand ? '' : leadText));
    }
    if (retryRejectedInput === 'reloaded') {
      unmount();
      setDataOwnerGeneration(ownerId);
      mountAt(`/cc-agent/${session.id}`);
    }
    if (retryRejectedInput === 'remote-media') {
      await act(async () => {
        expect(await makerChatStore.sendMessage(session.id, 'Manual Lead input', modelId, 'medium', 'auto', projectDir)).toBe(true);
      });
    } else {
      const resendEditor = await getLeadEditor();
      await user.clear(resendEditor);
      expect(document.activeElement).toBe(resendEditor);
      await user.paste('Manual Lead input');
      await user.click(await screen.findByRole('button', { name: i18n.t('newChat.sendButton.send') }));
    }
    await waitFor(() => expect(leadWrites).toEqual(desktopCommand ? ['Manual Lead input'] : [leadText, 'Manual Lead input']));
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:dispatch-ui-assignment')).toEqual([]);
    await act(async () => manualRetryReply.resolve());
    await waitFor(() => expect(durableInput?.text).toBe('Manual Lead input'));
    if (!desktopCommand) expect(durableInput?.clientId).not.toBe(leadIdentity!.clientId);
    if (retryRejectedInput === 'remote-media') unmount();
    await act(async () => makerChatStore.reloadMessages(session.id));
    await waitFor(() => expect(makerChatStore.getSnapshot(session.id)).toMatchObject({
      historyLoaded: true,
      messages: expect.arrayContaining([expect.objectContaining({ clientId: durableInput!.clientId, role: 'user' })]),
    }));
    if (retryRejectedInput === 'remote-media') {
      expect(getRecoverableDeferredUiAssignment({
        leadSessionId: session.id, deviceId, remoteRouteUnavailable: false,
        messages: makerChatStore.getSnapshot(session.id).messages,
      })).toMatchObject({ workerSessionId: workers[0].sessionId });
      remoteProjectsStore.setDeviceSessions(deviceId, 'Team Host', [session]);
      mountAt(`/cc-agent/${session.id}`);
    }
    if (retryRejectedInput === 'unknown') {
      expect(assign).not.toHaveBeenCalled();
      expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:dispatch-ui-assignment')).toEqual([]);
      return;
    }
    if (retryRejectedInput === 'same-view') {
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(2));
      await act(async () => lateWorkerReply.resolve());
    }
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(total));
    const cutoff = desktopCommand ? assign.mock.calls[0][3] : Date.parse(leadIdentity!.createdAt);
    if (desktopCommand) expect(cutoff).toBeLessThanOrEqual(Date.parse(durableInput?.chatMessage.createdAt ?? ''));
    expect(assign.mock.calls).toEqual(expect.arrayContaining(workers.map(worker => [
      session.id, worker.sessionId, initialTasksByRole[worker.label as keyof typeof initialTasksByRole], cutoff,
    ])));
    await act(async () => assignmentReply.resolve({ ok: true }));
    await act(async () => makerChatStore.reloadMessages(session.id));
    await waitFor(() => expect(makerChatStore.getSnapshot(session.id).historyLoaded).toBe(true));
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:dispatch-ui-assignment')).toHaveLength(total);
    return;
  }
  if (!remote) {
    await user.click(within(progress).getByRole('button', { name: i18n.t('orca.teamProgress.background') }));
    await waitFor(() => expect(progress.isConnected).toBe(false));
    const leadEditor = await getLeadEditor();
    expect(leadEditor.textContent).toBe('');
    await user.type(leadEditor, 'A follow-up');
    const send = await screen.findByRole<HTMLButtonElement>('button', { name: i18n.t('newChat.sendButton.send') });
    expect(send.disabled).toBe(true);
    await user.keyboard('{Enter}');
    expect(leadWrites).toEqual([]);

    await act(async () => reply.resolve());
    await waitFor(() => expect(leadWrites).toEqual(['Hello Lead']));
    await user.keyboard('{Enter}');
    expect(leadWrites).toEqual(['Hello Lead']);

    await act(async () => inputReply.resolve());
    await waitFor(() => expect(send.disabled).toBe(false));
    expect(takeRecoverableHandoff(session.id, recoverableKind)).toBeNull();
    if (goal) {
      expect(getDraftPresence(COMPOSER_DRAFT_NEW_SESSION_KEY)).toBe(false);
      expect(getDraft().collab.team).toBeUndefined();
    }
    if (rejectInput) {
      await waitFor(() => expect(leadEditor.textContent).toBe('Hello LeadA follow-up'));
      expect(leadWrites).toEqual(['Hello Lead']);
      if (appendedTasks) {
        await waitFor(() => expect(workers).toHaveLength(total));
        expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:dispatch-ui-assignment')).toEqual([]);
      }
      return;
    }
    await user.click(send);
    expect(leadWrites).toEqual(['Hello Lead', 'A follow-up']);
    expect(sendLocal && sendLocal.mock.calls.filter(([, text]) => text === 'Hello Lead')).toHaveLength(route === 'ordinary' ? 1 : 0);
    return;
  }
  const enableRequests = invoke.mock.calls.filter(([, channel]) => channel === 'maker:session:enable-orca');
  expect(enableRequests).toEqual([
    [deviceId, 'maker:session:enable-orca', [session.id, expect.objectContaining({ role: 'developer' })]],
  ]);
  const enableOptions = enableRequests[0][2]?.[1];
  if (legacyHost) expect(enableOptions).not.toHaveProperty('deferDelegateTask');
  else expect(enableOptions).toHaveProperty('deferDelegateTask', true);
  expect(within(progress).queryByText(i18n.t('orca.newTaskTeam.firstMessageSent'))).toBeNull();
  expect(invoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
  await act(async () => reply.resolve());
  if (switchToSingleAfterRejection) {
    await act(async () => remoteProjectsStore.setDeviceSessions(deviceId, 'Team Host', [session]));
    await within(panel).findByText(i18n.t('orca.teamProgress.status.not-created'), { exact: true });
    const single = within(progress).getByRole<HTMLButtonElement>('radio', { name: i18n.t('orca.teamMode.single') });
    await waitFor(() => expect(single.disabled).toBe(false));
    await user.click(single);

    const singleForm = await screen.findByRole('dialog', { name: i18n.t('orca.createWorker.enableCollabTitle') });
    expect(within(singleForm).getByRole('button', { name: i18n.t('orca.createWorker.enableCollabSubmit') })).toBeTruthy();
    expect(screen.queryByTestId('worker-team-canvas')).toBeNull();
    await user.keyboard('{Escape}');

    await user.click(await screen.findByRole('button', { name: i18n.t('orca.teamChatCard.viewTeam') }));
    const preservedCanvas = within(await screen.findByTestId('worker-team-canvas'));
    const developer = preservedCanvas.getByRole('button', { name: i18n.t('orca.createWorker.templates.developer.name') });
    expect(developer.getAttribute('title')).toBe(initialTasksByRole.developer);
    expect(preservedCanvas.getByRole('button', { name: i18n.t('orca.createWorker.templates.reviewer.name') })).toBeTruthy();
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:session:enable-orca')).toHaveLength(1);
    await act(async () => inputReply.resolve());
    return;
  }
  if (retry) {
    await waitFor(() => expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1));
    await user.click(await within(progress).findByRole('button', { name: i18n.t('orca.teamProgress.retry') }));
  }
  await within(progress).findByText(i18n.t('orca.teamProgress.summary', { created: total, total }));
  await waitFor(() => expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toEqual([
    [deviceId, 'maker:input:enqueue', [session.id, expect.objectContaining({ text: 'Hello Lead' }), expect.anything()]],
  ]));
  expect(within(progress).queryByText(i18n.t('orca.newTaskTeam.firstMessageSent'))).toBeNull();
  expect(assign).not.toHaveBeenCalled();
  expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:dispatch-ui-assignment')).toEqual([]);
  if (legacyHost) {
    expect(enableOptions).toHaveProperty('delegateTask', expect.stringContaining('Hello Lead'));
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:create')).toEqual([
      [deviceId, 'maker:worker:create', [expect.objectContaining({
        role: 'tester', initialTask: expect.stringMatching(/(?=.*Run the tests)(?=.*Hello Lead)/s),
      })]],
      [deviceId, 'maker:worker:create', [expect.objectContaining({
        role: 'reviewer', initialTask: expect.stringMatching(/(?=.*Check the result)(?=.*Hello Lead)/s),
      })]],
    ]);
    await act(async () => inputReply.resolve());
    await within(progress).findByText(i18n.t('orca.newTaskTeam.firstMessageSent'));
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:dispatch-ui-assignment')).toEqual([]);
    return;
  }
  expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:create').map(([, , args]) => (args?.[0] as { initialTask?: string } | undefined)?.initialTask))
    .toEqual(Array(total - 1).fill(undefined));
  if (memberProjects) {
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:create').map(([, , args]) => args?.[0])).toEqual([
      expect.objectContaining({ role: 'tester', workingDir: workerDir, projectPath: workerDir }),
      expect.not.objectContaining({ workingDir: expect.anything() }),
    ]);
  }
  if (appendedTasks) {
    expect(within(progress).getAllByText(i18n.t('orca.teamProgress.initialInstructionUnconfirmed'))).toHaveLength(total);
  }
  if (reloadAssignments) {
    unmount();
    setDataOwnerGeneration(ownerId);
    await act(async () => inputReply.resolve());
    expect(assign).not.toHaveBeenCalled();
    remoteProjectsStore.setDeviceSessions(deviceId, 'Team Host', [session]);
    mountAt(`/cc-agent/${session.id}`);
  }
  if (retry) {
    await user.click(within(progress).getByRole('button', { name: i18n.t('orca.teamProgress.done') }));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: i18n.t('orca.teamProgress.title') })).toBeNull());
  }
  if (!reloadAssignments) await act(async () => inputReply.resolve());
  if (!retry && !reloadAssignments) await within(progress).findByText(i18n.t('orca.newTaskTeam.firstMessageSent'));
  const durableInputCreatedAt = remoteClockSkew
    ? new Date(Date.parse(session.createdAt) + 100).toISOString()
    : leadIdentity!.createdAt;
  expect(durableInput).toMatchObject({ clientId: leadIdentity!.clientId, chatMessage: { createdAt: durableInputCreatedAt } });
  const taskedWorkers = appendedTasks ? workers : workers.slice(0, 1);
  const cutoff = remoteClockSkew ? Date.parse(session.createdAt) : Date.parse(leadIdentity!.createdAt);
  const expectedAssignments = taskedWorkers.map(worker => [
    session.id, worker.sessionId, initialTasksByRole[worker.label as keyof typeof initialTasksByRole], cutoff,
  ]);
  await waitFor(() => {
    expect(assign.mock.calls).toHaveLength(taskedWorkers.length);
    expect(assign.mock.calls).toEqual(expect.arrayContaining(expectedAssignments));
  });
  if (!retry && !reloadAssignments) {
    expect(within(progress).getAllByText(i18n.t('orca.teamProgress.initialInstructionUnconfirmed'))).toHaveLength(taskedWorkers.length);
  }
  await act(async () => assignmentReply.resolve({ ok: true }));
  if (!retry && !reloadAssignments) {
    await waitFor(() => expect(within(progress).queryByText(i18n.t('orca.teamProgress.initialInstructionUnconfirmed'))).toBeNull());
  }
  if (reloadAssignments) {
    cleanup();
    mountAt(`/cc-agent/${session.id}`);
    await screen.findByText('Hello Lead', { exact: true });
  }
  const assignmentRequests = invoke.mock.calls.filter(([, channel]) => channel === 'maker:worker:dispatch-ui-assignment');
  expect(assignmentRequests).toHaveLength(taskedWorkers.length);
  expect(assignmentRequests).toEqual(expect.arrayContaining(expectedAssignments.map(args => [
    deviceId, 'maker:worker:dispatch-ui-assignment', [...args, true],
  ])));
  expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
}, 15_000);

it('requires review when a follow-lead worktree member becomes stale after changing the Lead draft project', async () => {
  const leadA = '/fixture/lead-a';
  const leadB = '/fixture/lead-b';
  const branchA = 'feature-lead-a';
  const branchB = 'main';
  const leadText = 'Hello Lead';
  vi.stubEnv('DEV', false);
  vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', undefined);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
  const session: Session = {
    id: '', userId: ownerId, agentKind: 'codex', model: modelId, providerId: 'fixture-team-provider', effort: 'medium',
    permissionMode: 'auto', workspaceKind: 'project', workingDir: leadB, title: 'Team project',
    status: 'active', createdAt: '2026-12-10T19:00:00.000Z', updatedAt: '2026-12-10T19:00:00.000Z',
    extraDirs: [], orcaRole: null, sdkSessionId: null, totalTokenUsage: 0, totalCostUsd: 0,
    contextTokens: 0, contextWindow: 200000, fastMode: false, clearedAt: null, pinnedAt: null, userSendAt: null,
  };
  const invoke = vi.fn(async (_device: string, channel: string, _args: unknown[] = []) => {
    switch (channel) {
      case 'maker:collaboration-settings:get':
        return { workerHardLimit: 6, workerSoftLimit: 4 };
      case 'maker:worker-roles:get': return { roles: [] };
      case 'maker:worker-roles:apply': return {};
      case 'maker:worker-permission-preference': return { defaultMode: 'auto', override: null };
      case 'local-db:orca-workflows:list-workers-by-lead': return [];
      case 'local-db:orca-workflows:get-by-lead': return null;
      case 'maker:session:enable-orca':
        return { teamId: 'fixture-team', workerId: 'worker-dev', workerSessionId: 'session-dev', dispatched: false };
      case 'maker:orca:execution-devices': return { devices: [] };
      default: return null;
    }
  });
  vi.spyOn(makerChatStore, 'sendMessage').mockResolvedValue(true);
  const unsubscribe = () => () => {};
  vi.stubGlobal('electronAPI', {
    remoteOutbox: { list: vi.fn(async () => []), upsert: vi.fn(async () => {}), remove: vi.fn(async () => {}), removeSession: vi.fn(async () => {}) },
    platform: 'linux',
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: unsubscribe },
    worktreeListAll: async () => [],
    fsBrowse: { statPath: async (directory: string) => ({ kind: 'dir', resolvedPath: directory }) },
    worktreeDetectCwd: async ({ cwd }: { cwd: string }) => ({
      isGitRepo: true,
      isInsideWorktree: false,
      repoRoot: cwd,
      currentBranch: cwd === leadA ? branchA : branchB,
    }),
    worktreeListBranches: async ({ baseRepo }: { baseRepo: string }) => ({
      branches: baseRepo === leadA ? ['main', branchA] : [branchB],
      current: baseRepo === leadA ? branchA : branchB,
    }),
    getNewMakerWorktreeBranchPreference: async () => null,
    modelGroups: { get: async () => ({ routes: [] }) },
    binding: { resolveSession: async () => ({ attached: false }), onChanged: unsubscribe },
    learn: { onEvent: unsubscribe },
    voiceInput: {
      getDataSnapshot: () => ({ settings: getDefaultVoiceInputSettings('linux') }),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      onDataChanged: unsubscribe, onEvent: unsubscribe, onGlobalShortcutTrigger: unsubscribe,
    },
    ghosts: { listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [], onChanged: unsubscribe },
    onNewMakerWorktreeBranchChanged: unsubscribe,
    onSelectionContextMenuAddToChat: unsubscribe,
    onUsageSessionSpendChanged: unsubscribe,
    gitContext: { listAllPrRefs: async () => [], listPrRefs: async () => [], onPrRefsChanged: unsubscribe },
    sidebarSettings: {
      loadSnapshot: () => ({
        dataOwnerId: ownerId, ownerGeneration: getDataOwnerGeneration().generation,
        hiddenProjectKeys: [], pinnedOrder: [], pinnedOrderIsAuthoritative: false, hiddenMainViewGhostIds: [],
      }),
      onHiddenProjectKeysChanged: unsubscribe,
    },
    deviceLink: {
      invoke, getState: async () => ({ linkStatus: 'online', directDataDeviceIds: [], connectionIssue: null }),
      subscribe: async () => undefined, unsubscribe: async () => undefined,
      onRemotePush: unsubscribe, onStatusChanged: unsubscribe, onPresenceChanged: unsubscribe,
      onControlTargetChanged: unsubscribe, onPeerLinkReset: unsubscribe, onResponsivenessChanged: unsubscribe,
    },
    maker: {
      plugins: { getState: async () => ({ effectiveEnabled: true }) },
      listAvailableAgents: async () => ['codex'], getCapabilities: async () => hostCatalogue.capabilities,
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
      getGoalStatus: async () => null,
      listDesktopCommands: async () => ({ success: true, commands: [] }),
      listAgentCommands: async () => ({ success: true, commands: [] }),
      listAgentSkills: async () => ({ success: true, skills: [] }),
      onGoalStatusChanged: unsubscribe,
      getPendingInteractions: async () => [],
      onInteractionRequest: unsubscribe,
      onInteractionDismissed: unsubscribe,
      onTurnChangeSetUpdated: unsubscribe,
      listTurnChangeSets: async () => [],
      autoTitle: async () => ({ title: 'Team project' }),
      getSessionAgentSwitchIntent: async () => null,
      codexRuntimeRouteGet: async () => ({ authInjection: 'provider-oauth' }),
      onCodexRuntimeRouteChanged: unsubscribe,
      auth: { onStateChanged: unsubscribe },
      enableOrca: (...args: unknown[]) => invoke('', 'maker:session:enable-orca', args),
      workerPermissionPreference: async () => ({ defaultMode: 'auto', override: null }),
      input: { enqueue: vi.fn(), getProjection: async () => ({ sessionId: session.id, turnInProgress: false, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null, credentialSwitchWait: null }), onProjectionChanged: unsubscribe },
      silentEncryptedRetryGet: async () => ({ enabled: false }),
      crossAgent: { onStep: unsubscribe, detect: async () => ({ items: [] }) },
      onDesktopCommandTriggered: unsubscribe, onPiPackagesChanged: unsubscribe,
      onSessionCredentialSwitchApplied: unsubscribe, onSessionCredentialSwitchFailed: unsubscribe,
    },
    localDb: {
      sessions: { list: async () => [], get: async () => session, errorTailPending: async () => [], create: async ({ id }: { id: string }) => {
        session.id = id;
        return session;
      } },
      sessionsPush: { onCreated: unsubscribe, onPatched: unsubscribe },
      subagentRuns: { list: async () => ({ runs: [] }), onChanged: unsubscribe },
      messages: { list: async () => [] },
      recentWorkdirs: { list: async () => [{ path: leadA, exists: true }, { path: leadB, exists: true }], onChanged: unsubscribe },
      projectAliases: { list: async () => [], onChanged: unsubscribe },
      orcaWorkflows: {
        getCollaborationSettings: () => invoke('', 'maker:collaboration-settings:get'),
        listWorkersByLead: () => invoke('', 'local-db:orca-workflows:list-workers-by-lead'),
        getByLeadSession: () => invoke('', 'local-db:orca-workflows:get-by-lead'),
        createWorker: (...args: unknown[]) => invoke('', 'maker:worker:create', args),
        listExecutionDevices: async () => [],
      },
    },
  });
  setDataOwnerGeneration(ownerId);
  setNewMakerDraftOwner(ownerId);
  setPendingHandoffOwner(ownerId);
  setDeferredUiAssignmentOwner(ownerId);
  switchVendor('codex');
  patchDraft({ workingDir: leadA });
  await i18n.changeLanguage('zh-CN');
  const router = createMemoryRouter([
    { path: '/cc-agent/new', element: <NewMakerDraftRoute /> },
    { path: '/cc-agent/:sessionId', element: <CCAgentSessionView navigationMode="route-owner" /> },
  ], { initialEntries: ['/cc-agent/new'] });
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}>
      <RouterProvider router={router} />
    </FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  const user = userEvent.setup();
  const editor = await waitFor(() => {
    const input = document.querySelector<HTMLElement>('[contenteditable="true"]');
    if (!input) throw new Error('The Lead composer is waiting for the draft');
    return input;
  });
  await user.click(editor);
  await user.paste(leadText);
  const menu = await waitFor(() => {
    const button = screen.getByRole<HTMLButtonElement>('button', { name: i18n.t('extraDirs.menuAria'), expanded: false });
    expect(button.disabled).toBe(false);
    return button;
  });
  await user.click(menu);
  await user.click(await screen.findByRole('menuitemcheckbox', { name: i18n.t('newChat.collaboration.modeLabel') }));
  await user.click(await screen.findByRole('radio', { name: i18n.t('orca.teamMode.team') }));
  const template = await screen.findByRole<HTMLButtonElement>('button', {
    name: i18n.t('orca.teamView.developmentReview'),
    pressed: false,
  });
  await waitFor(() => expect(template.disabled).toBe(false));
  await user.click(template);
  await user.click(await within(screen.getByTestId('worker-team-canvas')).findByRole('button', { name: name =>
    name.split(' ')[0] === i18n.t('orca.createWorker.templates.developer.name') && !name.includes(' + '),
  }));
  const settings = within(screen.getByRole('complementary', { name: i18n.t('orca.teamView.memberSettings') }));
  const projectField = await settings.findByRole('button', { name: i18n.t('orca.workerProject.label') });
  expect(projectField.textContent).toBe(i18n.t('orca.workerProject.current'));
  await user.click(await settings.findByRole('checkbox', { name: i18n.t('orca.workerProject.newWorktree') }));
  const save = await screen.findByRole<HTMLButtonElement>('button', { name: i18n.t('orca.newTaskTeam.writeToLead') });
  await waitFor(() => expect(save.disabled).toBe(false));
  await user.click(save);
  expect(readNewTaskTeamDraft(getDraft().collab.team)?.members[0]?.form).toMatchObject({
    workingDir: leadA,
    worktree: { sourceBranch: branchA },
  });

  act(() => patchDraft({ workingDir: leadB }));
  await user.click(await screen.findByRole('button', { name: i18n.t('orca.newTaskTeam.sendAndEnable') }));

  await screen.findByRole('dialog', { name: i18n.t('orca.newTaskTeam.plannerTitle') });
  await screen.findByText(i18n.t('orca.newTaskTeam.recheckLeadProjectMember'));
  expect(invoke.mock.calls.some(([, channel]) => channel === 'maker:session:enable-orca')).toBe(false);
  expect(router.state.location.pathname).toBe('/cc-agent/new');

  const reopenSave = await screen.findByRole<HTMLButtonElement>('button', { name: i18n.t('orca.newTaskTeam.writeToLead') });
  await waitFor(() => expect(reopenSave.disabled).toBe(false));
  await user.click(reopenSave);
  expect(readNewTaskTeamDraft(getDraft().collab.team)?.members[0]?.form).toMatchObject({
    workingDir: leadB,
    worktree: { sourceBranch: branchB },
  });
}, 15_000);

it('flags only local follow-lead worktree members whose Lead directory changed', () => {
  const baseValues = createWorkerDraft(false);
  const team = {
    version: 1 as const,
    hostDeviceId: null,
    draft: {
      pinnedDevices: [],
      customRoles: [],
      members: [
        { id: 'follow-wt', values: { ...baseValues, project: { worktreeChecked: true, sourceBranch: 'main' } } },
        { id: 'explicit-wt', values: { ...baseValues, project: { target: { directory: '/fixture/other' }, worktreeChecked: true, sourceBranch: 'main' } } },
        { id: 'follow-plain', values: { ...baseValues, project: { worktreeChecked: false, sourceBranch: '' } } },
      ],
    },
    members: [
      { id: 'follow-wt', form: { agent: 'codex' as const, role: 'developer', model: baseValues.model, providerId: null, initialTask: '', workingDir: '/fixture/lead-a', worktree: { sourceBranch: 'main' } } },
      { id: 'explicit-wt', form: { agent: 'codex' as const, role: 'reviewer', model: baseValues.model, providerId: null, initialTask: '', workingDir: '/fixture/other', projectPath: '/fixture/other', worktree: { sourceBranch: 'main' } } },
      { id: 'follow-plain', form: { agent: 'codex' as const, role: 'tester', model: baseValues.model, providerId: null, initialTask: '' } },
    ],
  };

  expect(getNewTaskTeamMembersWithStaleLeadProject(team, null, '/fixture/lead-a')).toEqual([]);
  expect(getNewTaskTeamMembersWithStaleLeadProject(team, null, '/fixture/lead-b')).toEqual(['follow-wt']);
  expect(getNewTaskTeamMembersWithStaleLeadProject(team, null, null)).toEqual(['follow-wt']);
  expect(getNewTaskTeamMembersWithStaleLeadProject(team, deviceId, '/fixture/lead-b')).toEqual([]);
  expect(getNewTaskTeamMembersWithStaleLeadProject({ ...team, hostDeviceId: deviceId }, null, '/fixture/lead-b')).toEqual([]);
  const winTeam = {
    ...team,
    members: team.members.map(member => member.id === 'follow-wt'
      ? { ...member, form: { ...member.form, workingDir: 'C:\\Work\\LeadA' } }
      : member),
  };
  expect(getNewTaskTeamMembersWithStaleLeadProject(winTeam, null, 'c:/work/leada', true)).toEqual([]);
  expect(getNewTaskTeamMembersWithStaleLeadProject(winTeam, null, 'c:/work/leadb', true)).toEqual(['follow-wt']);
});
