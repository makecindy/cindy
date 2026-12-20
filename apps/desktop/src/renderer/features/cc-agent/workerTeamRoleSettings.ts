import { normalizeOrcaWorkerRole } from '@cindy/maker-shared/orca-team';
import type { TeamRoleEdit, WorkerDraftValues } from './workerFormDraft';

type ModelSettings = Pick<WorkerDraftValues,
  'agent' | 'model' | 'effort' | 'fast' | 'providerSource' | 'agentDeviceId' |
  'pluginEngine' | 'pluginEngineOrigin' | 'modelGroup' | 'modelGroupOrigin' | 'routeTaskEffort' |
  'modelSelectionChosen' | 'restoredModelSelection' | 'modelSettingsEdited'>;

interface RoleSettings {
  models?: ReadonlyMap<string, Partial<ModelSettings> & { fastRemembered?: boolean }>;
  permission?: WorkerDraftValues['selectedWorkerPermissionMode'];
}

export type TeamRoleSettings = ReadonlyMap<string, RoleSettings>;

export function workerModelSnapshot({
  agent, model, effort, fast, providerSource, agentDeviceId, modelGroup, modelGroupOrigin, routeTaskEffort,
  pluginEngine, pluginEngineOrigin, modelSettingsEdited, modelSelectionChosen, restoredModelSelection,
}: WorkerDraftValues): ModelSettings {
  return {
    agent, model, effort, fast, providerSource, agentDeviceId, modelGroup, modelGroupOrigin, routeTaskEffort,
    pluginEngine, pluginEngineOrigin, modelSettingsEdited, modelSelectionChosen, restoredModelSelection,
  };
}

export function rememberTeamRoleEdit(
  settings: TeamRoleSettings | undefined, draft: WorkerDraftValues, computer: string, edit: TeamRoleEdit,
): TeamRoleSettings | undefined {
  const role = !draft.selectedBotKey && normalizeOrcaWorkerRole(draft.selectedRole ?? draft.customRole);
  if (!role || !role.ok) return settings;
  const previous = settings?.get(role.value) ?? {};
  const next = new Map(settings);
  if (edit === 'permission') {
    next.set(role.value, { ...previous, permission: draft.permissionChosen ? draft.selectedWorkerPermissionMode : undefined });
  } else {
    const models = new Map(previous.models);
    const priorModel = models.get(computer);
    if (edit === 'model' && draft.modelSelectionChosen) {
      models.set(computer, {
        ...workerModelSnapshot(draft),
        fastRemembered: draft.fast === true || draft.fast === 'ultrafast' || priorModel?.fastRemembered,
        restoredModelSelection: true,
        pluginEngineOrigin: draft.pluginEngine ? 'restored' : null,
        modelGroupOrigin: draft.modelGroup ? 'restored' : null,
      });
    } else if (edit !== 'model' && draft.modelSettingsEdited) {
      models.set(computer, {
        ...(edit === 'effort' && draft.modelGroup
          ? { ...workerModelSnapshot(draft), modelGroupOrigin: 'restored', restoredModelSelection: true }
          : { ...priorModel, [edit]: draft[edit] }),
        fastRemembered: edit === 'fast' || priorModel?.fastRemembered,
        modelSettingsEdited: true,
      });
    } else {
      return settings;
    }
    next.set(role.value, { ...previous, models });
  }
  return next;
}

export function teamRoleDraftDefaults(
  settings: TeamRoleSettings | undefined, role: string | null, computer: string, permissionSupported: boolean,
): Partial<WorkerDraftValues> {
  const key = role && normalizeOrcaWorkerRole(role);
  const values = key && key.ok ? settings?.get(key.value) : undefined;
  const { fastRemembered, ...model } = values?.models?.get(computer) ?? {};
  const permission = permissionSupported ? values?.permission : undefined;
  const sources: TeamRoleEdit[] = [];
  if (model.agent) sources.push('model');
  if (modelEffort(model)) sources.push('effort');
  if (fastRemembered && !model.modelGroup && !model.pluginEngine && model.fast !== undefined) sources.push('fast');
  if (permission !== undefined) sources.push('permission');
  return {
    ...model,
    ...(permission !== undefined ? {
      permissionChosen: true, selectedWorkerPermissionMode: permission, restorePermissionDefault: false,
    } : {}),
    teamRoleSources: sources.length ? sources : undefined,
  };
}

function modelEffort(values: Partial<ModelSettings>) {
  return values.modelGroup ? values.routeTaskEffort
    : values.pluginEngine ? values.pluginEngine.effort : values.effort;
}

function modelIdentity(values: WorkerDraftValues) {
  const { agent, model, providerSource, agentDeviceId, modelGroup, pluginEngine } = values;
  return [modelGroup, ...(pluginEngine
    ? [pluginEngine.providerId, pluginEngine.modelId, pluginEngine.deviceId]
    : [agent, providerSource, model, agentDeviceId])];
}

export function reconcileTeamRoleSources(current: WorkerDraftValues, next: WorkerDraftValues): WorkerDraftValues {
  const sources = next.teamRoleSources;
  if (!sources || current === next) return next;
  if (next.selectedBotKey) return { ...next, teamRoleSources: undefined };
  if (sources !== current.teamRoleSources) return next;
  if (current.selectedRole !== next.selectedRole || current.customRole !== next.customRole) {
    return { ...next, teamRoleSources: undefined };
  }
  const previousModel = modelIdentity(current);
  const nextModel = modelIdentity(next);
  const retained = sources.filter(field => {
    if (field === 'permission') {
      return next.permissionChosen && current.selectedWorkerPermissionMode === next.selectedWorkerPermissionMode;
    }
    if (current.executionDeviceId !== next.executionDeviceId) return false;
    if (field === 'effort') return modelEffort(current) === modelEffort(next);
    if (field === 'fast') return !next.modelGroup && !next.pluginEngine && current.fast === next.fast;
    return previousModel.length === nextModel.length && previousModel.every((value, index) => value === nextModel[index]);
  });
  return retained.length === sources.length ? next : { ...next, teamRoleSources: retained.length ? retained : undefined };
}

export function clearTeamRoleSources(draft: WorkerDraftValues, ...fields: TeamRoleEdit[]): WorkerDraftValues {
  const sources = draft.teamRoleSources;
  if (!sources) return draft;
  const retained = sources.filter(field => !fields.includes(field));
  return retained.length === sources.length ? draft : { ...draft, teamRoleSources: retained.length ? retained : undefined };
}
