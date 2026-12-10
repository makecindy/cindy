import type { CollabDraft } from '@/state/newMakerDraft';
import type { WorkerSavedModelRoute } from '@/state/workerCreationPrefs';
import type { SelectableCompanion } from './WorkerFormFields';
import { createWorkerDraft, workerDraftFromSavedModel, type ExecutionDeviceOption, type WorkerDraftValues, type WorkerMemberDraft } from './workerFormDraft';

export const WORKER_TEAM_TEMPLATES = [
  { id: 'developmentReview', roles: ['developer', 'reviewer'] },
  { id: 'developmentTest', roles: ['developer', 'tester'] },
  { id: 'delivery', roles: ['developer', 'tester', 'reviewer'] },
] as const;

export interface WorkerTeamDraft {
  members: readonly WorkerMemberDraft[];
  pinnedDevices: readonly string[];
  customRoles: readonly string[];
}

export interface WorkerTeamDevice extends ExecutionDeviceOption {
  online: boolean;
}

export interface WorkerTeamLimits {
  activeCount: number;
  softLimit?: number;
  hardLimit: number;
}

export type WorkerTeamMemberSeed =
  | { kind: 'worker'; role: string; executionDeviceId: string | null }
  | { kind: 'companion'; companion: SelectableCompanion };

function companionModelRoute(companion: SelectableCompanion): WorkerSavedModelRoute | undefined {
  if (companion.kind === 'remote') return;
  const capabilities = companion.bot.capabilities;
  const primary = capabilities?.modelChain?.[0];
  const harness = primary?.harness ?? capabilities?.harness;
  const agent = harness === 'claude' ? 'claude-code' : harness;
  const model = (primary?.model ?? capabilities?.model ?? '').trim();
  if (!model) return;
  const providerId = primary?.providerId ?? capabilities?.providerId ?? null;
  const agentDeviceId = primary?.agentDeviceId ?? capabilities?.agentDeviceId ?? null;
  const effort = primary?.effort ?? capabilities?.effort ?? '';
  const modelGroup = primary?.modelGroup ?? undefined;
  if (agent === 'acp' && providerId) return { agent, providerId, model, effort, agentDeviceId, modelGroup };
  if (agent === 'claude-code' || agent === 'codex' || agent === 'pi') {
    return {
      agent, providerId, model, effort: effort as WorkerDraftValues['effort'], agentDeviceId, modelGroup,
      fast: primary?.fastMode ?? capabilities?.fastMode ?? false,
    };
  }
}

export function workerTeamMemberDraft(
  seed: WorkerTeamMemberSeed,
  restore: (seed: WorkerTeamMemberSeed) => WorkerDraftValues,
): WorkerDraftValues {
  const restored = restore(seed);
  if (seed.kind === 'companion') {
    const route = companionModelRoute(seed.companion);
    return {
      ...restored,
      selectedBotKey: seed.companion.key,
      executionDeviceId: seed.companion.deviceId,
      initialTask: '',
      model: '',
      effort: '',
      fast: false,
      providerSource: null,
      agentDeviceId: null,
      pluginEngine: null,
      pluginEngineOrigin: null,
      modelGroup: null,
      modelGroupOrigin: null,
      modelSelectionChosen: !!route,
      restoredModelSelection: false,
      ...(route ? workerDraftFromSavedModel(route) : {}),
    };
  }
  return {
    ...restored,
    selectedRole: seed.role,
    customRole: '',
    selectedBotKey: null,
    executionDeviceId: seed.executionDeviceId,
  };
}

export function readLegacyTeamMember(collab: CollabDraft): WorkerTeamDraft | undefined {
  const config = collab.workerConfig;
  if (!collab.enabled || !config) return undefined;
  const agent = collab.worker === 'cc' ? 'claude-code' : collab.worker;
  const { providerId = null } = config;
  if (agent === 'acp' && !providerId) return undefined;
  const route = {
    model: config.model,
    agentDeviceId: config.agentDeviceId ?? null,
    effort: config.effort ?? '',
    ...(config.modelGroup ? { modelGroup: config.modelGroup } : {}),
  };
  const model = agent === 'acp'
    ? workerDraftFromSavedModel({ ...route, agent, providerId: providerId! })
    : workerDraftFromSavedModel({ ...route, agent, providerId, fast: config.fast ?? false });
  const values = createWorkerDraft(false);
  return {
    members: [{
      id: 'legacy-worker',
      values: {
        ...values,
        ...model,
        selectedRole: config.role,
        selectedBotKey: config.botId ? `${config.executionDeviceId ?? 'local'}:${config.botId}` : null,
        initialTask: config.initialTask ?? '',
        executionDeviceId: config.executionDeviceId ?? null,
        remoteDir: config.executionWorkingDir ?? '',
        remoteDirMode: config.executionWorkingDir ? 'path' : 'dialogue',
        selectedWorkerPermissionMode: config.workerPermissionMode ?? values.selectedWorkerPermissionMode,
        permissionChosen: config.followsWorkerPermissionDefault !== true && config.workerPermissionMode !== undefined,
        modelSelectionChosen: true,
        restoredModelSelection: true,
      },
    }],
    pinnedDevices: [],
    customRoles: [],
  };
}
