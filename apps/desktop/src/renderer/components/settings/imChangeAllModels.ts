import { HOOK_CHAT_WORKSPACE_ALIAS, type HookWorkspacePrefs, type HookWorkspaceProviderSourceEntry } from '../../../shared/hookControlIpc';
import {
  channelEnforcesTurnPolicyForMode,
  IM_DEFAULT_SETTINGS,
  isImDefaultBuiltinAgentKind,
  isImDefaultEffort,
  type ImDefaultAgentKind,
  type ImDefaultSettingsChannel,
  type ImDefaultSettingsPatch,
  type ImDefaultSettingsState,
} from '../../../shared/imDefaultSettings';
import { buildAgentSettingsPatch } from './imDefaultSettingsLogic';

const SHARED = 'shared';

export interface ImModelChoice {
  agentKind: ImDefaultAgentKind;
  model: string;
  effort: string | null;
  providerId: string | null;
  agentDeviceId: string | null;
  modelGroup: string | null;
}

export interface ImBotTarget {
  channel: ImDefaultSettingsChannel;
  name: string;
}

export interface ImChangeAllResult {
  failed: string[];
  unsupported: string[];
  tasks: number;
}

type Api = Pick<Window['electronAPI'], 'maker' | 'hookControl'>;

export function imDefaultChoice({ agentKind, agents, modelGroup }: ImDefaultSettingsState): ImModelChoice | null {
  const current = agents[agentKind];
  return current?.model
    ? {
        agentKind,
        model: current.model,
        effort: current.effort || null,
        providerId: current.providerId,
        agentDeviceId: current.agentDeviceId ?? null,
        modelGroup: modelGroup ?? null,
      }
    : null;
}

export function imDefaultsPatchFor(choice: ImModelChoice): ImDefaultSettingsPatch {
  const { agentKind, model, effort, providerId, agentDeviceId, modelGroup } = choice;
  const route = { model, providerId, agentDeviceId };
  return {
    agentKind,
    modelGroup,
    ...(isImDefaultBuiltinAgentKind(agentKind)
      ? buildAgentSettingsPatch(agentKind, {
          ...route,
          effort: isImDefaultEffort(effort) ? effort : IM_DEFAULT_SETTINGS.agents[agentKind].effort,
        })
      : buildAgentSettingsPatch('acp', { ...route, effort: isImDefaultEffort(effort) ? effort : '' })),
  };
}

export function projectsWithOwnModel(
  aliases: readonly string[],
  prefs: readonly HookWorkspacePrefs[],
  sources: readonly HookWorkspaceProviderSourceEntry[],
): string[] {
  return aliases.filter((alias) => {
    const row = prefs.find((item) => item.workspace === alias);
    return !!row?.model
      || sources.some((item) => item.channel === SHARED && item.workspace === alias);
  });
}

export async function readProjectsWithOwnModel(api: Api): Promise<string[]> {
  const [{ hook }, { prefs }, { entries }] = await Promise.all([
    api.hookControl.get(),
    api.hookControl.getSharedProjectPrefs(),
    api.hookControl.getWorkspaceProviderSources(),
  ]);
  return projectsWithOwnModel([HOOK_CHAT_WORKSPACE_ALIAS, ...Object.keys(hook.workspaces)], prefs.prefs, entries);
}

export async function saveImProjectModel(api: Api, workspace: string, choice: ImModelChoice, assertCurrent?: () => void): Promise<void> {
  assertCurrent?.();
  await api.hookControl.setSharedProjectPrefs(workspace, {
    agentKind: choice.agentKind, model: choice.model, effort: choice.effort,
  });
  assertCurrent?.();
  await api.hookControl.setWorkspaceProviderSource({
    channel: SHARED,
    teamId: null,
    workspace,
    providerId: choice.providerId,
    agentDeviceId: choice.agentDeviceId,
    modelGroup: choice.modelGroup,
  });
}

export async function changeAllImModels(
  api: Api,
  choice: ImModelChoice,
  bots: readonly ImBotTarget[],
  labels: { defaults: string; chat: string; tasks: string },
  assertCurrent?: () => void,
): Promise<ImChangeAllResult> {
  const result: ImChangeAllResult = { failed: [], unsupported: [], tasks: 0 };
  let accountChanged: unknown;
  const ensureCurrent = assertCurrent && (() => {
    try {
      assertCurrent();
    } catch (error) {
      accountChanged = error;
      throw error;
    }
  });
  const attempt = async (name: string, run: () => Promise<unknown>) => {
    ensureCurrent?.();
    try {
      await run();
    } catch (error) {
      if (accountChanged) throw accountChanged;
      result.failed.push(name);
    }
  };
  const patch = imDefaultsPatchFor(choice);

  await attempt(labels.defaults, () => api.maker.imDefaultSettingsSet(patch));
  for (const { channel, name } of bots) {
    await attempt(name, async () => {
      if (choice.agentKind === 'acp' || choice.agentKind === 'pi') {
        const { permissionMode } = await api.maker.imDefaultSettingsGet(channel);
        if (channelEnforcesTurnPolicyForMode(channel, permissionMode)) {
          result.unsupported.push(name);
          return;
        }
      }
      ensureCurrent?.();
      await api.maker.imDefaultSettingsSet(patch, channel);
    });
  }

  let projects: string[] = [];
  await attempt(labels.chat, async () => { projects = await readProjectsWithOwnModel(api); });
  for (const workspace of projects) {
    await attempt(workspace === HOOK_CHAT_WORKSPACE_ALIAS ? labels.chat : workspace, async () => {
      await saveImProjectModel(api, workspace, choice, ensureCurrent);
    });
  }
  if (result.failed.length > 0) return result;

  await attempt(labels.tasks, async () => {
    const updated = new Set<string>(bots.filter(({ name }) => !result.unsupported.includes(name)).map(({ channel }) => channel));
    ensureCurrent?.();
    const { tasks } = await api.maker.imExistingTasksList();
    const reached = tasks.filter((task) => !(task.personal && task.workspace === null) || updated.has(task.channel));
    const apart = reached.filter((task) => !task.followsDefault).map((task) => task.sessionId);
    ensureCurrent?.();
    if (apart.length > 0) await api.maker.imExistingTasksFollowDefault(apart);
    result.tasks = reached.length;
  });
  return result;
}
