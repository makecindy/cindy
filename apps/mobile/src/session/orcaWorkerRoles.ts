import {
  ORCA_WORKER_ROLE_TASK_MAX_LENGTH,
  parseOrcaWorkerRoles,
  type OrcaWorkerChoice,
  type OrcaWorkerDefaults,
  type OrcaWorkerRoleEntry,
  type OrcaWorkerRolePluginEngine,
  type OrcaWorkerRolesMutation,
} from '@cindy/device-link';
import {
  DEFAULT_ORCA_WORKER_EFFORT,
  ORCA_PREDEFINED_WORKER_ROLES,
  ORCA_STARTER_TASK_WORKER_ROLES,
  resolveOrcaWorkerRoleName,
  type OrcaWorkerAgentKind,
} from '@cindy/maker-shared/orca-team';
import { i18n } from '@/i18n';
import type { OrcaWorkerFormValue } from '@/session/orcaTeam';
import {
  defaultOrcaWorkerCreationPrefs,
  type OrcaWorkerCreationPrefs,
  type OrcaWorkerModelSelection,
} from '@/session/orcaWorkerPrefs';

export type { OrcaWorkerRoleEntry };

export const BUILTIN_ORCA_ROLE_ENTRIES: readonly OrcaWorkerRoleEntry[] =
  ORCA_PREDEFINED_WORKER_ROLES.map((role) => ({ role }));

export function isBuiltinOrcaRole(role: string): boolean {
  return (ORCA_PREDEFINED_WORKER_ROLES as readonly string[]).includes(role);
}

export function orcaRoleDisplayName(role: string): string {
  return isBuiltinOrcaRole(role) ? i18n.t(`session.collab.roles.${role}.name`) : role;
}

export function orcaRoleStarterTask(role: string): string {
  return ORCA_STARTER_TASK_WORKER_ROLES.includes(role) ? i18n.t(`session.collab.roles.${role}.task`) : '';
}

export function orcaRoleDefaultTask(
  role: string,
  entries: readonly OrcaWorkerRoleEntry[],
  leadHasWork = true,
): string {
  return entries.find((entry) => entry.role === role)?.task ?? (leadHasWork ? orcaRoleStarterTask(role) : '');
}

export function resolveOrcaRoleInput(name: string): string {
  return resolveOrcaWorkerRoleName(name, orcaRoleDisplayName);
}

function selectionFromHostRoute(fields: {
  model?: OrcaWorkerRoleEntry['model'];
  pluginEngine?: OrcaWorkerRolePluginEngine;
  modelGroup?: string;
}): OrcaWorkerModelSelection | undefined {
  if (fields.pluginEngine) {
    return {
      agent: 'acp',
      agentDeviceId: fields.pluginEngine.agentDeviceId,
      model: {
        id: fields.pluginEngine.model,
        providerId: fields.pluginEngine.providerId,
        effort: fields.pluginEngine.effort ?? null,
        fast: fields.pluginEngine.fast ?? false,
      },
      ...(fields.pluginEngine.modelGroup ? { modelGroup: fields.pluginEngine.modelGroup } : {}),
    };
  }
  if (fields.model) {
    return {
      agent: fields.model.agent,
      agentDeviceId: fields.model.agentDeviceId,
      model: {
        id: fields.model.model,
        providerId: fields.model.providerId,
        effort: fields.model.effort || null,
        fast: fields.model.fast,
      },
      ...(fields.model.modelGroup ? { modelGroup: fields.model.modelGroup } : {}),
    };
  }
  if (fields.modelGroup) {
    return { kind: 'model-group', modelGroup: fields.modelGroup };
  }
  return undefined;
}

export function orcaPrefsFromHostDefaults(
  defaults: OrcaWorkerDefaults | undefined,
  taskHostDeviceId: string | null | undefined,
): OrcaWorkerCreationPrefs {
  if (!defaults) return defaultOrcaWorkerCreationPrefs();
  const agent = (kind: OrcaWorkerDefaults['agent']) => ({
    model: defaults.agents[kind].model,
    effort: defaults.agents[kind].effort || DEFAULT_ORCA_WORKER_EFFORT,
    fast: defaults.agents[kind].fast,
    providerId: defaults.agents[kind].providerId,
  });
  const selection = selectionFromHostRoute(defaults);
  return {
    lastAgent: defaults.agent,
    agents: { codex: agent('codex'), 'claude-code': agent('claude-code'), pi: agent('pi') },
    workerPermissionMode: defaults.permission,
    ...(selection && taskHostDeviceId ? {
      modelSelectionByHost: {
        [taskHostDeviceId]: selection,
      },
    } : {}),
  };
}

export function parseOrcaHostMemory(
  value: unknown,
  taskHostDeviceId: string | null | undefined,
): { entries: OrcaWorkerRoleEntry[]; prefs: OrcaWorkerCreationPrefs } {
  const parsed = parseOrcaWorkerRoles(value);
  return { entries: parsed.roles, prefs: orcaPrefsFromHostDefaults(parsed.defaults, taskHostDeviceId) };
}

export function listedOrcaRoles(
  entries: readonly OrcaWorkerRoleEntry[],
  selectedRole: string | null,
): string[] {
  const roles = entries.map((entry) => entry.role);
  return selectedRole && !roles.includes(selectedRole) ? [selectedRole, ...roles] : roles;
}

export function withRememberedOrcaRole(
  entries: readonly OrcaWorkerRoleEntry[],
  mutation: OrcaWorkerRolesMutation,
): OrcaWorkerRoleEntry[] {
  if (mutation.kind !== 'remember') return entries.filter((entry) => entry.role !== mutation.role);
  const previous = entries.find((entry) => entry.role === mutation.role);
  const permission = mutation.permission ?? previous?.permission;
  const hasNewRoute = !!(mutation.pluginEngine || mutation.model || mutation.modelGroup);
  const routeFields = hasNewRoute
    ? {
        ...(mutation.pluginEngine ? { pluginEngine: mutation.pluginEngine } : {}),
        ...(mutation.model ? { model: mutation.model } : {}),
        ...(mutation.modelGroup ? { modelGroup: mutation.modelGroup } : {}),
      }
    : {
        ...(previous?.pluginEngine ? { pluginEngine: previous.pluginEngine } : {}),
        ...(previous?.model ? { model: previous.model } : {}),
        ...(previous?.modelGroup ? { modelGroup: previous.modelGroup } : {}),
      };
  return [
    {
      role: mutation.role,
      ...(mutation.task !== undefined ? { task: mutation.task } : {}),
      ...(permission ? { permission } : {}),
      ...routeFields,
    },
    ...entries.filter((entry) => entry.role !== mutation.role),
  ];
}

export interface OrcaSubmittedRoute {
  agentDeviceId: string | null;
  explicit: boolean;
  hostCatalog: boolean;
  fallbackEffort: string;
  fallbackAgent?: OrcaWorkerAgentKind;
}

export function orcaRoleRememberMutation(
  form: Pick<OrcaWorkerFormValue, 'role' | 'initialTask' | 'permissionMode' | 'followPermissionDefault' | 'agent' | 'model' | 'modelGroup' | 'executionDeviceId'>,
  route: OrcaSubmittedRoute,
): OrcaWorkerRolesMutation {
  const task = form.initialTask;
  const rememberTask = task.trim() !== ''
    && task.length <= ORCA_WORKER_ROLE_TASK_MAX_LENGTH
    && task !== orcaRoleStarterTask(form.role);
  if (form.model?.fromRemoteDefault) {
    return {
      kind: 'remember',
      role: form.role,
      ...(rememberTask ? { task } : {}),
      ...(!form.followPermissionDefault ? { permission: form.permissionMode } : {}),
    };
  }
  if (form.agent === 'acp') {
    const pluginEngine: OrcaWorkerRolePluginEngine | undefined =
      form.model?.providerId && route.explicit && route.hostCatalog
        ? {
            providerId: form.model.providerId,
            model: form.model.id,
            agentDeviceId: route.agentDeviceId,
            ...(form.model.effort ? { effort: form.model.effort } : {}),
            ...(form.model.fast ? { fast: form.model.fast } : {}),
            ...(form.modelGroup ? { modelGroup: form.modelGroup.id } : {}),
          }
        : undefined;
    return {
      kind: 'remember',
      role: form.role,
      ...(rememberTask ? { task } : {}),
      ...(!form.followPermissionDefault ? { permission: form.permissionMode } : {}),
      ...(pluginEngine ? { pluginEngine } : {}),
      ...(pluginEngine
        ? {
            choice: {
              agent: route.fallbackAgent ?? 'codex',
              route: null,
              pluginEngine,
              modelGroup: null,
            },
          }
        : !form.followPermissionDefault
          ? { choice: { agent: route.fallbackAgent ?? 'codex' } }
          : {}),
    };
  }
  const model = form.model;
  if (form.modelGroup && !model) {
    const customGroupId = route.explicit && route.hostCatalog ? form.modelGroup.id : undefined;
    return {
      kind: 'remember',
      role: form.role,
      ...(rememberTask ? { task } : {}),
      ...(!form.followPermissionDefault ? { permission: form.permissionMode } : {}),
      ...(customGroupId ? { modelGroup: customGroupId } : {}),
      ...(customGroupId
        ? {
            choice: {
              agent: form.agent,
              route: null,
              pluginEngine: null,
              modelGroup: customGroupId,
            },
          }
        : !form.followPermissionDefault
          ? { choice: { agent: route.fallbackAgent ?? form.agent } }
          : {}),
    };
  }
  const fullRoute = model && route.explicit && route.hostCatalog ? {
    agent: form.agent,
    agentDeviceId: route.agentDeviceId,
    model: model.id,
    effort: model.effort ?? '',
    fast: model.fast,
    providerId: model.providerId,
    ...(form.modelGroup ? { modelGroup: form.modelGroup.id } : {}),
  } : null;
  const choice: OrcaWorkerChoice = {
    agent: form.agent,
    ...(model && route.agentDeviceId === null && !form.executionDeviceId ? {
      agentModel: {
        model: model.id,
        effort: model.effort ?? route.fallbackEffort,
        fast: model.fast,
        providerId: model.providerId,
      },
    } : {}),
    ...(route.hostCatalog ? { route: fullRoute } : {}),
  };
  return {
    kind: 'remember',
    role: form.role,
    ...(rememberTask ? { task } : {}),
    ...(!form.followPermissionDefault ? { permission: form.permissionMode } : {}),
    ...(fullRoute ? { model: fullRoute } : {}),
    choice,
  };
}
