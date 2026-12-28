import { isSubscriptionDirectModel } from '../../../shared/subscriptionModels';
import type { WorkerModelMemoryEdit } from './workerModelMemory';
import type { PluginEngineSelection, resolveActivePluginEngine } from '@/lib/pluginEngineSelection';
import { normalizeOrcaRemoteWorkerWorkingDir } from '@cindy/device-link';
import type { OrcaRemoteWorkerDefault } from '@cindy/maker-shared/orca-team';
import type { Effort } from '@/lib/userPreferences.types';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  isWorkerModelGroupSelection,
  isWorkerPluginEngineSelection,
  listedWorkerRoles,
  workerPermissionOverride,
  workerRoleMemory,
  type WorkerCreationPrefs,
  type WorkerLeadModelDefault,
  type WorkerRolePrefs,
  type WorkerSavedModelRoute,
} from '@/state/workerCreationPrefs';
import { isExpandedModelGroupId, isModelGroupTaskEffort } from '../../../shared/modelGroups';
import {
  DEFAULT_ORCA_WORKER_PERMISSION_MODE,
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../../shared/orca-worker-permission-mode';
import type { WorkerWorktreeRequest } from '../../../shared/orca-worker-project';
import type { PluginEngineEffort } from '../../../shared/pluginEngines';
import { BUILTIN_WORKER_ROLES, resolveCustomWorkerRole } from './workerTemplates';

type WorkerModelOrigin = 'restored' | 'lead' | 'picked' | null;

export interface WorkerProjectDraft {
  target?: { directory: string } | { dialogue: true };
  worktreeChecked: boolean;
  sourceBranch: string;
}

export const EMPTY_WORKER_PROJECT_DRAFT: WorkerProjectDraft = {
  worktreeChecked: false,
  sourceBranch: '',
};

export type TeamRoleEdit = 'model' | 'effort' | 'fast' | 'permission';

export interface WorkerDraftValues {
  selectedRole: string | null;
  customRole: string;
  selectedBotKey: string | null;
  initialTask: string;
  initialTaskEdited?: true;
  awaitingRolePreferences?: true;
  carrySourceContext: boolean;
  executionDeviceId: string | null;
  remoteDirMode: 'dialogue' | 'path';
  remoteDir: string;
  project: WorkerProjectDraft;
  selectedWorkerPermissionMode: OrcaWorkerPermissionMode;
  permissionChosen: boolean;
  restorePermissionDefault?: boolean;
  agent: 'claude-code' | 'codex' | 'pi';
  model: string;
  effort: Effort;
  fast: boolean | 'ultrafast';
  providerSource: string | null;
  agentDeviceId: string | null;
  modelGroup: string | null;
  modelGroupOrigin: WorkerModelOrigin;
  routeTaskEffort?: string | null;
  pluginEngine: PluginEngineSelection | null;
  pluginEngineOrigin: WorkerModelOrigin;
  modelSettingsEdited?: true;
  teamRoleSources?: readonly TeamRoleEdit[];
  pendingModelMemoryEdits?: readonly WorkerModelMemoryEdit[];
  modelSelectionChosen: boolean;
  restoredModelSelection: boolean;
}

export interface WorkerFavoriteProjectIssue {
  field: 'project' | 'directoryUnchecked' | 'worktree';
  value: string;
  source?: 'save';
}

export interface WorkerMemberDraft {
  readonly id: string;
  values: WorkerDraftValues;
  favoriteProject?: { directory: string; projectPath: string };
  favoriteProjectIssues?: readonly WorkerFavoriteProjectIssue[];
}

export interface CreateWorkerForm {
  role: string;
  botId?: string;
  carrySourceContext?: boolean;
  agent: WorkerDraftValues['agent'] | 'acp';
  model: string;
  modelGroup?: string;
  routeTaskEffort?: string | null;
  effort?: Effort | PluginEngineEffort;
  fast?: boolean | 'ultrafast';
  providerId: string | null;
  initialTask: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  followsWorkerPermissionDefault?: true;
  executionDeviceId?: string;
  executionDeviceName?: string;
  workingDir?: string;
  worktree?: WorkerWorktreeRequest;
  projectPath?: string;
  workerDialogue?: true;
  agentDeviceId?: string | null;
}

export interface ExecutionDeviceOption {
  deviceId: string;
  name: string;
  platform: string | null;
  supported: boolean;
  supportsAgentDevice?: boolean;
  supportsModelGroup?: boolean;
  supportsCompanionWorker?: boolean;
}

export function createWorkerDraft(carrySourceContext: boolean): WorkerDraftValues {
  const defaults = DEFAULT_WORKER_CREATION_PREFS.codex;
  return {
    selectedRole: BUILTIN_WORKER_ROLES[0] ?? null,
    customRole: '',
    selectedBotKey: null,
    initialTask: '',
    carrySourceContext,
    executionDeviceId: null,
    remoteDirMode: 'dialogue',
    remoteDir: '',
    project: EMPTY_WORKER_PROJECT_DRAFT,
    selectedWorkerPermissionMode: DEFAULT_ORCA_WORKER_PERMISSION_MODE,
    permissionChosen: false,
    agent: 'codex',
    model: defaults.model,
    effort: defaults.effort,
    fast: defaults.fast,
    providerSource: null,
    agentDeviceId: null,
    modelGroup: null,
    modelGroupOrigin: null,
    pluginEngine: null,
    pluginEngineOrigin: null,
    modelSelectionChosen: false,
    restoredModelSelection: false,
  };
}

export function remoteWorkerModelDraft(choice: OrcaRemoteWorkerDefault): Partial<WorkerDraftValues> {
  const route = choice.agent === 'acp'
    ? { ...choice, agentDeviceId: null }
    : { ...choice, agentDeviceId: null, providerId: null, effort: choice.effort ?? '', fast: false };
  return { ...workerDraftFromSavedModel(route), modelSelectionChosen: false, restoredModelSelection: true };
}

export function savedWorkerRouteTaskEffort(
  selection: { modelGroup?: string; routeTaskEffort?: string | null; effort?: string },
): string | null {
  const effort = selection.routeTaskEffort === undefined ? selection.effort : selection.routeTaskEffort;
  return selection.modelGroup && isModelGroupTaskEffort(effort) ? effort : null;
}

export function workerDraftFromSavedModel(selection: WorkerSavedModelRoute): Partial<WorkerDraftValues> {
  const routeTaskEffort = savedWorkerRouteTaskEffort(selection);
  if (isWorkerPluginEngineSelection(selection)) {
    return {
      pluginEngine: {
        providerId: selection.providerId,
        modelId: selection.model,
        ...(selection.agentDeviceId ? { deviceId: selection.agentDeviceId } : {}),
        ...(selection.effort ? { effort: selection.effort as PluginEngineEffort } : {}),
        ...(selection.fast ? { fastMode: selection.fast } : {}),
      },
      pluginEngineOrigin: 'restored',
      agentDeviceId: selection.agentDeviceId,
      modelGroup: selection.modelGroup ?? null,
      modelGroupOrigin: selection.modelGroup ? 'restored' : null,
      routeTaskEffort,
    };
  }
  if (isWorkerModelGroupSelection(selection)) {
    return {
      pluginEngine: null,
      pluginEngineOrigin: null,
      agentDeviceId: null,
      modelGroup: selection.modelGroup,
      modelGroupOrigin: 'restored',
      routeTaskEffort,
    };
  }
  return {
    pluginEngine: null,
    pluginEngineOrigin: null,
    modelGroup: selection.modelGroup ?? null,
    modelGroupOrigin: selection.modelGroup ? 'restored' : null,
    routeTaskEffort,
    agent: selection.agent,
    model: selection.model,
    effort: selection.effort,
    fast: selection.fast,
    agentDeviceId: selection.agentDeviceId,
    providerSource: selection.providerId,
  };
}

interface WorkerLeadModelContext {
  leadLocation: string | null;
  canUseLeadModelGroup: boolean;
  pluginEnginesAllowed: boolean;
}

export function workerDraftFromLeadModel(
  lead: WorkerLeadModelDefault,
  { leadLocation, canUseLeadModelGroup, pluginEnginesAllowed }: WorkerLeadModelContext,
): Partial<WorkerDraftValues> {
  const leadRouteId = lead.modelGroup?.trim() || null;
  const leadCustomRoute = leadRouteId && !isExpandedModelGroupId(leadRouteId) ? leadRouteId : null;
  const leadSourceRoute = leadRouteId && isExpandedModelGroupId(leadRouteId) ? leadRouteId : null;
  const model: Partial<WorkerDraftValues> = lead.agent !== 'acp'
    ? {
        agent: lead.agent,
        model: lead.model,
        effort: (lead.effort ?? '') as Effort,
        fast: lead.fast ?? false,
        providerSource: lead.providerId ?? null,
      }
    : {
        agent: DEFAULT_WORKER_CREATION_PREFS.lastAgent,
        model: '',
        effort: '',
        fast: false,
        providerSource: null,
      };
  if (leadCustomRoute && canUseLeadModelGroup) {
    return {
      ...model,
      agentDeviceId: null,
      pluginEngine: null,
      pluginEngineOrigin: null,
      modelGroup: leadCustomRoute,
      modelGroupOrigin: 'lead',
      routeTaskEffort: null,
    };
  }
  const pluginEngine = lead.agent === 'acp' && pluginEnginesAllowed && lead.providerId && lead.model
    ? {
        providerId: lead.providerId,
        modelId: lead.model,
        ...(leadLocation ? { deviceId: leadLocation } : {}),
        ...(lead.effort ? { effort: lead.effort as PluginEngineEffort } : {}),
        ...(lead.fast ? { fastMode: lead.fast } : {}),
      }
    : null;
  const modelGroup = (lead.agent !== 'acp' || pluginEngine) && canUseLeadModelGroup ? leadSourceRoute : null;
  return {
    ...model,
    agentDeviceId: leadLocation,
    pluginEngine,
    pluginEngineOrigin: pluginEngine ? 'lead' : null,
    modelGroup,
    modelGroupOrigin: modelGroup ? 'lead' : null,
    routeTaskEffort: null,
  };
}

export interface WorkerDraftSeed {
  stored: WorkerCreationPrefs;
  roles: WorkerRolePrefs;
  prefsFromHost: boolean;
  role?: string | null;
}

export function restoreWorkerDraft(
  { stored, roles, prefsFromHost, role: selectedRole }: WorkerDraftSeed,
  context: WorkerLeadModelContext & {
    sshRemote?: boolean;
    leadDeviceId?: string;
    leadModel: WorkerLeadModelDefault | null;
    modelSelectionScope: string;
    dataOwnerId: Parameters<typeof workerPermissionOverride>[1];
    leadDefaultsFullAccess: boolean;
    executionDeviceId: string | null;
    remoteWorkerModel?: OrcaRemoteWorkerDefault;
    defaultTaskFor: (role: string | null, roles: WorkerRolePrefs) => string;
  },
): {
  values: Partial<WorkerDraftValues> & Pick<WorkerDraftValues, 'modelSelectionChosen' | 'restoredModelSelection'>;
  modelValues: Partial<WorkerDraftValues>;
  hasRoleModel: boolean;
  followsRemoteDefault: boolean;
  appliedLeadModel: boolean;
} {
  const role = selectedRole === undefined ? listedWorkerRoles(roles)[0] ?? null : selectedRole;
  const roleMemory = role === null ? undefined : workerRoleMemory(roles, role);
  const roleModel = context.sshRemote ? undefined : roleMemory?.modelSelectionByHost?.[context.modelSelectionScope];
  const remoteDefault = !context.sshRemote && context.executionDeviceId && !roleModel
    ? context.remoteWorkerModel : undefined;
  const savedModel = context.sshRemote || remoteDefault ? undefined : roleModel ?? stored.modelSelectionByHost?.[context.modelSelectionScope];
  const leadModel = context.leadModel;
  const prefs = stored[stored.lastAgent];
  const fallbackModel: Partial<WorkerDraftValues> = {
    pluginEngine: null,
    pluginEngineOrigin: null,
    modelGroup: null,
    modelGroupOrigin: null,
    agent: stored.lastAgent,
    model: prefs.model,
    effort: prefs.effort,
    fast: prefs.fast,
    agentDeviceId: context.leadLocation,
    providerSource: context.executionDeviceId || (context.leadDeviceId && !prefsFromHost) || context.leadLocation ? null : prefs.providerId,
  };
  const modelValues = remoteDefault ? { ...fallbackModel, ...remoteWorkerModelDraft(remoteDefault) }
    : savedModel ? { ...fallbackModel, ...workerDraftFromSavedModel(savedModel) }
    : leadModel ? workerDraftFromLeadModel(leadModel, context) : fallbackModel;
  const rememberedMode = context.leadDeviceId && prefsFromHost
    ? stored.workerPermissionMode : workerPermissionOverride(stored, context.dataOwnerId);
  return {
    values: {
      ...modelValues,
      modelSelectionChosen: !!savedModel,
      restoredModelSelection: !!savedModel || !!remoteDefault,
      selectedRole: role,
      customRole: '',
      initialTask: context.defaultTaskFor(role, roles),
      selectedWorkerPermissionMode: context.leadDefaultsFullAccess
        ? 'bypassPermissions'
        : roleMemory?.permission ?? resolveOrcaWorkerPermissionMode(rememberedMode),
    },
    modelValues,
    hasRoleModel: !!roleModel,
    followsRemoteDefault: !!remoteDefault,
    appliedLeadModel: !remoteDefault && !savedModel && !!leadModel,
  };
}

export function resolveCompanionWorkerRole(companion?: { name: string } | null): string {
  return companion?.name.trim().slice(0, 32) || 'teammate';
}

export function resolveWorkerDraftRole(
  { selectedRole, customRole }: WorkerDraftValues,
  companion: { name: string } | null,
  builtinRoleName: (role: string) => string,
): string {
  return companion
    ? resolveCompanionWorkerRole(companion)
    : (selectedRole ?? resolveCustomWorkerRole(customRole, builtinRoleName));
}

export function clearRemovedWorkerRole(
  draft: WorkerDraftValues,
  role: string,
  builtinRoleName: (role: string) => string,
): WorkerDraftValues {
  if (draft.selectedRole === role) return { ...draft, selectedRole: null, customRole: '' };
  if (resolveCustomWorkerRole(draft.customRole, builtinRoleName) === role) return { ...draft, customRole: '' };
  return draft;
}

export function isAbsoluteRemoteDir(value: string): boolean {
  return /^(\/|[a-zA-Z]:[\\/]|\\\\)/.test(value);
}

export function workerUsesCompanionDefaults(
  draft: WorkerDraftValues,
  companion: { kind: 'local' | 'remote' } | null,
): boolean {
  return !!companion && !draft.modelSelectionChosen && !draft.pluginEngine && !draft.modelGroup;
}

interface WorkerDraftAvailability {
  role: string;
  companion: { kind: 'local' | 'remote' } | null;
  companionLaunch: boolean;
  companionHasContext: boolean;
  projectReady: boolean;
  executionDevice: ExecutionDeviceOption | null;
  executionDeviceUnavailable: boolean;
  remoteDirMode: WorkerDraftValues['remoteDirMode'];
  permissionSupported: boolean;
  pluginEngineAvailable: boolean;
  agentLocationUnsendable: boolean;
  customModelGroup: boolean;
  customModelGroupAvailable: boolean;
  modelAvailable: boolean;
}

export function unsupportedSshWorkerModel(values: WorkerDraftValues): boolean {
  return values.pluginEngine !== null || values.modelGroup !== null || isSubscriptionDirectModel(values.model);
}

export function workerCreationIssue(
  draft: WorkerDraftValues,
  availability: WorkerDraftAvailability,
): 'settings' | 'model' | 'companionGoal' | null {
  const {
    role, companion, companionLaunch, companionHasContext, projectReady, executionDevice,
    executionDeviceUnavailable, remoteDirMode, permissionSupported, pluginEngineAvailable,
    agentLocationUnsendable, customModelGroup, customModelGroupAvailable, modelAvailable,
  } = availability;
  const settingsReady = (
    (!draft.selectedBotKey || !!companion) &&
    projectReady &&
    role.length >= 1 && role.length <= 32 &&
    (!executionDevice || remoteDirMode !== 'path' || isAbsoluteRemoteDir(normalizeOrcaRemoteWorkerWorkingDir(draft.remoteDir))) &&
    !executionDeviceUnavailable &&
    permissionSupported
  );
  if (!settingsReady) return 'settings';
  const modelReady = workerUsesCompanionDefaults(draft, companion)
    ? companion?.kind === 'local' || executionDevice?.supportsCompanionWorker === true
    : draft.pluginEngine
      ? pluginEngineAvailable && !agentLocationUnsendable && (!customModelGroup || customModelGroupAvailable)
      : customModelGroup
        ? customModelGroupAvailable
        : modelAvailable && !agentLocationUnsendable;
  if (!modelReady) return 'model';
  if (companionLaunch && !draft.initialTask.trim() && !(companionHasContext && draft.carrySourceContext)) {
    return 'companionGoal';
  }
  return null;
}

export function canCreateWorker(draft: WorkerDraftValues, availability: WorkerDraftAvailability): boolean {
  return workerCreationIssue(draft, availability) === null;
}

type WorkerProjectRequest = Pick<CreateWorkerForm, 'projectPath' | 'workingDir' | 'worktree' | 'workerDialogue'>;

interface WorkerRequestContext {
  role: string;
  botId?: string;
  carrySourceContext?: boolean;
  submittedTask: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  followingPermission: boolean;
  project?: WorkerProjectRequest;
  executionDevice: ExecutionDeviceOption | null;
  remoteDirMode: WorkerDraftValues['remoteDirMode'];
  agentLocationSelectable: boolean;
  activePluginEngine: ReturnType<typeof resolveActivePluginEngine>;
  modelGroupsAllowed: boolean;
  usingCompanionDefaults: boolean;
  submitProviderId: string | null;
  submitEffort?: Effort;
  currentModelSupportsFast: boolean;
}

export function buildWorkerRequest(draft: WorkerDraftValues, context: WorkerRequestContext): CreateWorkerForm {
  const {
    role, botId, carrySourceContext, submittedTask, workerPermissionMode, followingPermission, project,
    executionDevice, remoteDirMode, agentLocationSelectable, activePluginEngine, modelGroupsAllowed,
    usingCompanionDefaults, submitProviderId, submitEffort, currentModelSupportsFast,
  } = context;
  const shared = {
    ...project,
    role,
    ...(botId !== undefined ? { botId } : {}),
    ...(carrySourceContext !== undefined ? { carrySourceContext } : {}),
    initialTask: submittedTask,
    ...(workerPermissionMode !== undefined && !followingPermission ? { workerPermissionMode } : {}),
    ...(followingPermission ? { followsWorkerPermissionDefault: true as const } : {}),
    ...(executionDevice
      ? {
          executionDeviceId: executionDevice.deviceId,
          executionDeviceName: executionDevice.name,
          ...(remoteDirMode === 'path' ? { workingDir: normalizeOrcaRemoteWorkerWorkingDir(draft.remoteDir) } : {}),
        }
      : {}),
  };
  const taskEffort = draft.routeTaskEffort ?? null;
  const routeTaskEffort = !usingCompanionDefaults && (taskEffort === null || isModelGroupTaskEffort(taskEffort))
    ? { routeTaskEffort: taskEffort } : {};
  if (activePluginEngine) {
    const sourceRoute = draft.modelGroup && isExpandedModelGroupId(draft.modelGroup);
    const modelGroup = modelGroupsAllowed && (sourceRoute || (botId && !executionDevice))
      ? draft.modelGroup : null;
    const effort = modelGroup && !sourceRoute ? undefined : activePluginEngine.effort;
    const fast = modelGroup && !sourceRoute ? undefined : activePluginEngine.fastMode;
    return {
      ...shared,
      agent: 'acp',
      model: activePluginEngine.modelId,
      ...(modelGroup ? { modelGroup, ...routeTaskEffort } : {}),
      ...(effort ? { effort } : {}),
      ...(fast ? { fast } : {}),
      providerId: activePluginEngine.engine.providerId,
      ...(agentLocationSelectable ? { agentDeviceId: activePluginEngine.engine.deviceId ?? null } : {}),
    };
  }
  return {
    ...shared,
    agent: draft.agent,
    model: usingCompanionDefaults ? '' : draft.model,
    ...(draft.modelGroup ? { modelGroup: draft.modelGroup, ...routeTaskEffort } : {}),
    effort: usingCompanionDefaults ? undefined : submitEffort,
    fast: usingCompanionDefaults ? undefined : (currentModelSupportsFast ? draft.fast : undefined),
    providerId: usingCompanionDefaults ? null : submitProviderId,
    ...(agentLocationSelectable && !usingCompanionDefaults ? { agentDeviceId: draft.agentDeviceId } : {}),
  };
}
