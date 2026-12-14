import {
  ORCA_WORKER_ROLES_APPLY,
  ORCA_WORKER_ROLES_GET,
  parseOrcaWorkerRoles,
  type OrcaWorkerChoice,
  type OrcaWorkerRolesMutation,
} from '@cindy/device-link';
import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import i18n from '@/i18n';
import { getCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  isWorkerBuiltInModelSelection,
  isWorkerModelGroupSelection,
  isWorkerPluginEngineSelection,
  MAX_REMEMBERED_WORKER_TASK_LENGTH,
  readWorkerCreationPrefs,
  rememberWorkerRoleSubmission,
  withWorkerPermissionOverride,
  workerModelSelectionScope,
  writeWorkerCreationPrefs,
  type WorkerAgentPrefs,
  type WorkerAgentKind,
  type WorkerCreationPrefs,
  type WorkerSavedModelRoute,
} from '@/state/workerCreationPrefs';
import { extractIpcError } from '@/utils/ipcError';
import { isExpandedModelGroupId } from '../../../shared/modelGroups';
import type { OrcaWorkerPermissionMode } from '../../../shared/orca-worker-permission-mode';
import type { CreateWorkerForm, WorkerDraftValues } from './workerFormDraft';
import { workerStarterTaskKey } from './workerTemplates';

type MemoryHome = 'host' | 'controller' | 'none';

function rememberTask(role: string, submittedTask: string, translate: (key: string) => string) {
  const starter = workerStarterTaskKey(role);
  return starter && submittedTask === translate(starter) ? undefined : submittedTask;
}

function shouldPreserveTask(task: string | undefined) {
  return !task?.trim() || task.length > MAX_REMEMBERED_WORKER_TASK_LENGTH;
}

interface WorkerSubmissionMemory {
  owner: DataOwnerGeneration;
  role: string;
  task?: string;
  preserveTask: boolean;
  permission?: OrcaWorkerPermissionMode;
  route?: WorkerSavedModelRoute;
  leadDeviceId?: string | null;
  executionDeviceId?: string | null;
  memoryHome: MemoryHome;
  lastAgent: WorkerAgentKind;
  globalModel?: {
    builtIn?: WorkerAgentPrefs & { agent: WorkerAgentKind };
    rememberBuiltInHere: boolean;
    sendBuiltInToHost: boolean;
  };
  onLocalWrite?: (prefs: WorkerCreationPrefs) => void;
}

export async function rememberWorkerSubmission({
  owner, role, task, preserveTask, permission, route, leadDeviceId, executionDeviceId,
  memoryHome, lastAgent, globalModel, onLocalWrite,
}: WorkerSubmissionMemory): Promise<void> {
  if (!isDataOwnerGenerationCurrent(owner)) return;
  const { dataOwnerId } = owner;
  const scope = workerModelSelectionScope(dataOwnerId, leadDeviceId ?? 'local');
  const executionScope = executionDeviceId
    ? workerModelSelectionScope(dataOwnerId, executionDeviceId === getCurrentAuthDeviceId() ? 'local' : executionDeviceId)
    : scope;
  const save = (prefs: WorkerCreationPrefs) => {
    onLocalWrite?.(prefs);
    writeWorkerCreationPrefs(prefs);
  };
  const globalPreferences = (latest: WorkerCreationPrefs, rememberPermission: boolean) => {
    const { agent, ...builtIn } = globalModel?.builtIn ?? {};
    const updated = !globalModel || executionDeviceId ? latest : {
      ...latest,
      ...(route ? { modelSelectionByHost: { ...latest.modelSelectionByHost, [scope]: route } } : {}),
      ...(agent ? {
        lastAgent: agent,
        ...(globalModel.rememberBuiltInHere ? { [agent]: builtIn } : {}),
      } : {}),
    };
    return rememberPermission && permission ? withWorkerPermissionOverride(updated, dataOwnerId, permission) : updated;
  };
  if (!leadDeviceId || executionDeviceId) {
    save(rememberWorkerRoleSubmission(globalPreferences(readWorkerCreationPrefs(), !leadDeviceId), dataOwnerId, {
      role, task, preserveTask: preserveTask || !!leadDeviceId,
      ...(!leadDeviceId && permission ? { permission } : {}),
      ...(route ? { model: { scope: executionScope, selection: route } } : {}),
    }));
  }
  if (!leadDeviceId || preserveTask) return;
  const rememberHere = () => {
    if (isDataOwnerGenerationCurrent(owner)) save(globalPreferences(readWorkerCreationPrefs(), true));
  };
  if (memoryHome === 'controller') {
    rememberHere();
    return;
  }
  const hostRoute = executionDeviceId ? undefined : route;
  const pluginEngine = isWorkerPluginEngineSelection(hostRoute) ? {
    providerId: hostRoute.providerId, model: hostRoute.model, agentDeviceId: hostRoute.agentDeviceId,
    ...(hostRoute.effort ? { effort: hostRoute.effort } : {}),
    ...(hostRoute.modelGroup ? { modelGroup: hostRoute.modelGroup } : {}),
  } : undefined;
  const model = isWorkerBuiltInModelSelection(hostRoute) ? hostRoute : undefined;
  const modelGroup = isWorkerModelGroupSelection(hostRoute) ? hostRoute.modelGroup : undefined;
  let choice: OrcaWorkerChoice | undefined = permission ? { agent: lastAgent } : undefined;
  if (globalModel) {
    const builtIn = globalModel.builtIn;
    if (builtIn) {
      const { agent, model: modelId, effort, fast, providerId } = builtIn;
      choice = {
        agent,
        ...(globalModel.sendBuiltInToHost ? { agentModel: { model: modelId, effort, fast, providerId } } : {}),
        ...(model ? { route: model } : {}),
      };
    } else if (pluginEngine) {
      choice = { agent: lastAgent, route: null, pluginEngine, modelGroup: null };
    } else if (modelGroup) {
      choice = { agent: lastAgent, route: null, pluginEngine: null, modelGroup };
    }
  }
  const mutation: OrcaWorkerRolesMutation = {
    kind: 'remember', role,
    ...(task?.trim() ? { task } : {}),
    ...(permission ? { permission } : {}),
    ...(pluginEngine ? { pluginEngine } : {}),
    ...(model ? { model } : {}),
    ...(modelGroup ? { modelGroup } : {}),
    ...(choice ? { choice } : {}),
  };
  try {
    await Promise.resolve();
    if (isDataOwnerGenerationCurrent(owner)) {
      await window.electronAPI.deviceLink.invoke(leadDeviceId, ORCA_WORKER_ROLES_APPLY, [mutation]);
    }
  } catch (error) {
    if (memoryHome === 'none' && extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') rememberHere();
  }
}

export function workerSubmittedTask(role: string, task: string, translate: (key: string) => string, preserve: boolean) {
  const remembered = rememberTask(role, task, translate);
  return { task: remembered, preserveTask: preserve && shouldPreserveTask(remembered) };
}

function teamModelRoute(form: CreateWorkerForm, values: WorkerDraftValues | undefined): WorkerSavedModelRoute | undefined {
  if (!values?.modelSelectionChosen) return undefined;
  if (form.agent === 'acp') {
    if (!form.providerId || !form.model) return undefined;
    return {
      agent: form.agent, model: form.model, providerId: form.providerId,
      agentDeviceId: form.agentDeviceId ?? values.pluginEngine?.deviceId ?? null,
      effort: form.effort, modelGroup: form.modelGroup,
    };
  }
  if (form.modelGroup && !isExpandedModelGroupId(form.modelGroup)) return { kind: 'model-group', modelGroup: form.modelGroup };
  if (!form.model) return undefined;
  return {
    agent: form.agent, model: form.model, providerId: form.providerId,
    agentDeviceId: form.agentDeviceId ?? values.agentDeviceId,
    effort: values.effort, fast: values.fast, modelGroup: form.modelGroup,
  };
}

export function createTeamSubmissionRecorder(owner: DataOwnerGeneration, leadDeviceId?: string) {
  let pending = Promise.resolve();
  let readLastAgent: Promise<WorkerAgentKind> | undefined;
  const fallbackAgent = DEFAULT_WORKER_CREATION_PREFS.lastAgent;
  return (form: CreateWorkerForm, values?: WorkerDraftValues) => {
    if (form.botId || form.carrySourceContext !== undefined || !isDataOwnerGenerationCurrent(owner)) return;
    const task = workerSubmittedTask(form.role, values?.initialTask ?? form.initialTask, i18n.t, true);
    const permission = form.followsWorkerPermissionDefault ? undefined : form.workerPermissionMode;
    const remember = (lastAgent: WorkerAgentKind) => rememberWorkerSubmission({
      owner, leadDeviceId, executionDeviceId: form.executionDeviceId, role: form.role, ...task,
      permission, route: teamModelRoute(form, values), memoryHome: 'none', lastAgent,
    });
    if (!leadDeviceId) {
      void remember(fallbackAgent);
      return;
    }
    pending = pending.then(async () => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (permission && !task.preserveTask) {
        readLastAgent ??= Promise.resolve()
          .then(() => window.electronAPI.deviceLink.invoke(leadDeviceId, ORCA_WORKER_ROLES_GET, []))
          .then(value => parseOrcaWorkerRoles(value).defaults?.agent ?? fallbackAgent)
          .catch(() => fallbackAgent);
      }
      await remember(await readLastAgent ?? fallbackAgent);
    });
  };
}
