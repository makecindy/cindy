import { normalizeOrcaWorkerRole } from '@cindy/maker-shared/orca-team';
import type { WorkerDraftValues } from './workerFormDraft';

export type TeamRoleEdit = 'model' | 'effort' | 'fast' | 'permission';
type ModelSettings = Pick<WorkerDraftValues,
  'agent' | 'model' | 'effort' | 'fast' | 'providerSource' | 'agentDeviceId' |
  'pluginEngine' | 'pluginEngineOrigin' | 'modelGroup' | 'modelGroupOrigin' | 'routeTaskEffort' |
  'modelSelectionChosen' | 'restoredModelSelection' | 'modelSettingsEdited'>;

interface RoleSettings {
  models?: ReadonlyMap<string, Partial<ModelSettings>>;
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
        restoredModelSelection: true,
        pluginEngineOrigin: draft.pluginEngine ? 'restored' : null,
        modelGroupOrigin: draft.modelGroup ? 'restored' : null,
      });
    } else if (edit !== 'model' && draft.modelSettingsEdited) {
      models.set(computer, {
        ...(edit === 'effort' && draft.modelGroup
          ? { ...workerModelSnapshot(draft), modelGroupOrigin: 'restored', restoredModelSelection: true }
          : { ...priorModel, [edit]: draft[edit] }),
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
  return {
    ...values?.models?.get(computer),
    ...(permissionSupported && values?.permission !== undefined ? {
      permissionChosen: true, selectedWorkerPermissionMode: values.permission, restorePermissionDefault: false,
    } : {}),
  };
}
