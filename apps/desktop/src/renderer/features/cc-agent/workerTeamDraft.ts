import { isExpandedModelGroupId } from '../../../shared/modelGroups';
import type { OrcaWorkerStatus } from '../../../shared/orca-worker-status';
import type { OrcaWorkerPermissionMode } from '../../../shared/orca-worker-permission-mode';
import type { CollabDraft } from '@/state/newMakerDraft';
import { DEFAULT_WORKER_CREATION_PREFS, type WorkerSavedModelRoute } from '@/state/workerCreationPrefs';
import type { BotAvatarProps } from '@/features/bots/BotAvatar';
import type { ProtocolKind } from '@/features/remote-connection-v2/topologyPresentation';
import type { SelectableCompanion } from './WorkerFormFields';
import type { WorkerIdentity } from './workerLabel';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';
import { createWorkerDraft, workerDraftFromSavedModel, type CreateWorkerForm, type ExecutionDeviceOption, type WorkerDraftValues, type WorkerMemberDraft } from './workerFormDraft';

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
  protocol?: ProtocolKind;
}

export interface WorkerTeamMemberPermission {
  mode: OrcaWorkerPermissionMode;
  followingDefault: boolean;
}

export interface WorkerTeamExistingMember {
  id: string;
  name: string;
  identity?: WorkerIdentity;
  executionDeviceId: string | null;
  permissionMode?: OrcaWorkerPermissionMode;
  agent?: CreateWorkerForm['agent'];
  agentDeviceId?: string;
  providerId?: string;
  modelId?: string;
  modelGroupRouteName?: string;
  effort?: string | null;
  projectLabel?: string;
  projectPath?: string;
  worktreeBranch?: string;
  worktreePath?: string;
  status?: OrcaWorkerStatus;
  avatar?: BotAvatarProps['bot'];
}

export interface WorkerTeamAppend {
  id: string;
  existingMembers: readonly WorkerTeamExistingMember[];
  occupiedLabels?: readonly string[];
}

export interface WorkerTeamCanvas {
  lead: {
    name: string;
    agent?: CreateWorkerForm['agent'];
    engineName?: string;
    providerId?: string | null;
    modelId?: string;
    agentDeviceId?: string | null;
    modelGroup?: string | null;
    modelLabel?: string;
    computer?: { name: string; platform: string | null; isCurrent: boolean; nameIsFallback?: boolean };
  };
  devices: readonly Pick<WorkerTeamDevice, 'deviceId' | 'name' | 'platform' | 'protocol' | 'online' | 'supported'>[];
  members: Readonly<Record<string, {
    name: string;
    model?: string;
    engineName?: string;
    projectName?: string;
    worktreeBranch?: string;
    followsCompanionModel: boolean;
    permission?: WorkerTeamMemberPermission;
    avatar?: BotAvatarProps['bot'];
  }>>;
}

export function usesCompanionModel(form: Pick<CreateWorkerForm, 'botId' | 'model'>): boolean {
  return Boolean(form.botId && !form.model);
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
  const routeEffort = modelGroup ? { routeTaskEffort: null } : {};
  if (agent === 'acp' && providerId) {
    if (modelGroup && !isExpandedModelGroupId(modelGroup)) {
      return { kind: 'model-group', modelGroup, routeTaskEffort: null };
    }
    return { agent, providerId, model, effort, agentDeviceId, modelGroup, ...routeEffort };
  }
  if (agent === 'claude-code' || agent === 'codex' || agent === 'pi') {
    return {
      agent, providerId, model, effort: effort as WorkerDraftValues['effort'], agentDeviceId, modelGroup, ...routeEffort,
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
      initialTask: '',
      selectedBotKey: seed.companion.key,
      executionDeviceId: seed.companion.deviceId,
      model: '',
      effort: '',
      fast: false,
      providerSource: null,
      agentDeviceId: null,
      pluginEngine: null,
      pluginEngineOrigin: null,
      modelGroup: null,
      modelGroupOrigin: null,
      routeTaskEffort: null,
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
  if (!collab.enabled) return undefined;
  const agent = collab.worker === 'cc' ? 'claude-code' : collab.worker;
  const defaults = agent === 'acp' ? undefined : DEFAULT_WORKER_CREATION_PREFS[agent];
  const config: CollabDraft['workerConfig'] = collab.workerConfig ?? (defaults && { ...defaults, role: BUILTIN_WORKER_ROLES[0] });
  if (!config) return undefined;
  const { providerId = null } = config;
  if (agent === 'acp' && !providerId) return undefined;
  const route = {
    model: config.model,
    agentDeviceId: config.agentDeviceId ?? null,
    effort: config.effort ?? '',
    ...(config.modelGroup ? { modelGroup: config.modelGroup, routeTaskEffort: config.routeTaskEffort } : {}),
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
        modelSelectionChosen: !!collab.workerConfig,
        restoredModelSelection: !!collab.workerConfig,
      },
    }],
    pinnedDevices: [],
    customRoles: [],
  };
}
