import { stat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { clampPluginTaskPermissionMode, type PluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import type { ImProjectPorts } from '../../../desktop/src/main/im/shared/imProjectPorts.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import {
  applyPluginTaskModelRoute, normalizeImProjectPermissionMode, resolveSharedImProjectPluginRoute,
} from '../../../desktop/src/main/maker-ipc/pluginTaskModelRoute.js';
import {
  isPluginTaskPermissionAllowed, PluginTaskError, pluginTaskMatchesImProject, type PluginTaskService, type PluginTaskServiceDeps,
} from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { HOOK_CHAT_WORKSPACE_ALIAS } from '../../../desktop/src/shared/hookControlIpc.js';
import type { PluginTaskRequest, PluginTaskView } from '../../../desktop/src/shared/pluginTasks.js';
import type { HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';
import {
  createHostTaskControlService, hostTaskRouteWriter, isLocalTaskRoute, verifyLocalTaskRoute,
  type HostPluginTaskControlInput, type HostPluginTaskControlPorts, type HostPluginTaskRuntimeControl,
} from './pluginTaskControlsCore.js';

export const HOST_PLUGIN_IM_PROJECTS_NOTES = {
  source: '共享项目的名单、权限档、指纹和默认模型都读官方 IM 运行时装好的同一套端口；运行时没起来时报可重试的 HOST_NOT_READY，不把它当成项目已删除。',
  permission: '插件不使用任务偏好（showTaskPreferences: false）时不设插件权限上限，只看项目权限和本人确认过的放宽；有任务偏好的插件仍受偏好里那一档限制。',
  route: '项目走智能路由时取分组当前选中的本机模型建任务，不绑定分组；远端电脑和插件引擎还不能由 Host 派发，明确报 UNSUPPORTED_CAPABILITY。',
  prompt: '确认框只在主窗口弹，同时只开一个；等待期间不占任务写队列，点允许后重新核对授权、项目和账号再落回执。',
  relay: '群友的话按群访客消息入队，不留作用户本人的授权依据；自动审批看不到用户原话时，只读以外的操作都要问本人。',
  restore: '归档任务先核对来源、目录和授权再恢复；目录没了就报 PROJECT_MISMATCH，让插件另开任务。',
} as const;

export interface HostPluginImPermissionDialog {
  message: string;
  confirmText: string;
  cancelText: string;
}

export interface HostPluginImProjectPorts {
  projects(): ImProjectPorts | null;
  t(key: string): string;
  confirm?(pluginId: string, dialog: HostPluginImPermissionDialog, isCurrent: () => boolean): Promise<boolean | null>;
}

export type PluginImProjectServiceDeps = Required<Pick<PluginTaskServiceDeps,
  'resolveImProjectPermission' | 'resolveImProject' | 'assertImProjectDispatch'>>;

type PermissionMode = ReturnType<typeof normalizeImProjectPermissionMode>;
type ImProjectRequest<K extends PluginTaskRequest['kind']> = Extract<PluginTaskRequest, { kind: K }>;

export type HostPluginImProjectRequest = { kind: 'imProjects' }
  | ImProjectRequest<'imProjectConfig'> | ImProjectRequest<'confirmImPermission'> | ImProjectRequest<'followImProject'>;

const BUILTIN_AGENTS = ['claude-code', 'codex', 'pi'] as const;

function needsDesktop(): never {
  throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'This shared project uses a model that only the original Cindy app can run');
}

function notReady(message = 'Shared IM projects are not ready'): never {
  throw new PluginTaskError('HOST_NOT_READY', message, true);
}

export function imProjectPermissionCeiling(defaults: PluginTaskConfig | undefined): PermissionMode | undefined {
  return defaults ? clampPluginTaskPermissionMode(defaults.permissionMode) : undefined;
}

export function createHostPluginImProjects(ports: HostPluginImProjectPorts & { approval(pluginId: string): string | null }) {
  let prompting = false;

  function approvalOf(pluginId: string): string {
    const approval = ports.approval(pluginId);
    if (!approval) throw new PluginTaskError('PERMISSION_DENIED', 'Shared IM projects require agent.targets approval');
    return approval;
  }

  function select(pluginId: string, project: string, check: () => void) {
    check();
    const approval = approvalOf(pluginId);
    const source = ports.projects() ?? notReady();
    const alias = project === HOOK_CHAT_WORKSPACE_ALIAS ? project
      : Object.entries(source.projectWorkspaces()).find(([, directory]) => directory === project)?.[0];
    if (!alias) throw new PluginTaskError('PROJECT_UNAVAILABLE', 'The selected project is no longer available');
    const workingDir = project === HOOK_CHAT_WORKSPACE_ALIAS ? undefined : project;
    const permission = source.projectPermissionMode(alias);
    return {
      alias, approval, source, workingDir,
      permissionMode: () => normalizeImProjectPermissionMode(permission),
      settings: JSON.stringify([source.projectFingerprint(alias), permission]),
      matches: (task: PluginTaskView) => pluginTaskMatchesImProject(task, workingDir,
        [...Object.values(source.projectWorkspaces()), ...Object.values(source.removedProjects?.() ?? {})]),
    };
  }

  async function refresh(check: () => void): Promise<ImProjectPorts> {
    check();
    const source = ports.projects() ?? notReady();
    try { await source.syncProjectWorkspaces(); }
    catch {
      check();
      notReady();
    }
    check();
    return ports.projects() === source ? source : notReady();
  }

  async function open(pluginId: string, project: string, check: () => void) {
    const source = await refresh(check);
    const selected = select(pluginId, project, check);
    return {
      selected,
      target: {
        workingDir: selected.workingDir,
        matches: selected.matches,
        label: selected.alias === HOOK_CHAT_WORKSPACE_ALIAS ? ports.t('settings.tina.chat.title') : selected.alias,
        assertCurrent() {
          const current = select(pluginId, project, check);
          if (current.source !== source || current.alias !== selected.alias || current.approval !== selected.approval
            || current.settings !== selected.settings) {
            throw new PluginTaskError('STALE_REVISION', 'Shared project settings changed');
          }
        },
      },
    };
  }

  async function projectRoute({ alias, source, permissionMode }: ReturnType<typeof select>, assertCurrent: () => void) {
    let config: Awaited<ReturnType<ImProjectPorts['resolveProject']>>;
    try { config = await source.resolveProject(alias, undefined, { dryRun: true }); }
    catch (error) {
      assertCurrent();
      if ((error as { code?: unknown } | null)?.code === 'UNSUPPORTED_CAPABILITY') needsDesktop();
      throw new PluginTaskError('ROUTE_UNAVAILABLE', 'The selected project configuration is unavailable');
    }
    assertCurrent();
    const agentKind = BUILTIN_AGENTS.find(kind => kind === config.agentKind);
    if (!agentKind || config.agentDeviceId) needsDesktop();
    return resolveSharedImProjectPluginRoute({
      agentKind, model: config.model, effort: config.effort, providerId: config.providerId,
      permissionMode: config.permissionMode ?? permissionMode(),
    }, { assertCurrent, admitLocalPluginEngine: needsDesktop, readProviders: needsDesktop, readPluginEngines: needsDesktop });
  }

  function serviceDeps(check: () => void): PluginImProjectServiceDeps {
    return {
      async resolveImProjectPermission(pluginId, project) {
        const { selected, target } = await open(pluginId, project, check);
        target.assertCurrent();
        return { ...target, permissionMode: selected.permissionMode() };
      },
      async resolveImProject(pluginId, project, selectedRoute) {
        const { selected, target } = await open(pluginId, project, check);
        target.assertCurrent();
        if (selectedRoute) return { ...target, permissionMode: selected.permissionMode(), route: selectedRoute };
        return { ...target, ...await projectRoute(selected, target.assertCurrent) };
      },
      assertImProjectDispatch(pluginId, project, task, granted) {
        const selected = select(pluginId, project, check);
        if (!selected.matches(task)) throw new PluginTaskError('PROJECT_MISMATCH', 'Task moved out of the selected project');
        if (!isPluginTaskPermissionAllowed(task.permissionMode, selected.permissionMode(), task.planModeEnabled)
          && !(granted && isPluginTaskPermissionAllowed(task.permissionMode, granted, task.planModeEnabled))) {
          throw new PluginTaskError('PERMISSION_DENIED', 'Shared project permission changed');
        }
      },
    };
  }

  function permissionDialog(name: string, request: ImProjectRequest<'confirmImPermission'>, project: { label?: string; permissionMode: string }) {
    const fill = (key: string, values: Record<string, string>) => Object.entries(values)
      .reduce((text, [slot, value]) => text.replaceAll(`{{${slot}}}`, () => value), ports.t(`pluginImPermission.${key}`));
    const mode = (value: string) => ports.t(`pluginImPermission.modes.${value}`);
    return {
      message: [
        fill('title', {}),
        fill('message', {
          name, conversation: request.conversation.label, project: project.label ?? request.imProject, mode: mode(request.permissionMode),
        }),
        fill('detail', { projectMode: mode(project.permissionMode) }),
        ...(request.conversation.kind === 'group' ? [fill('groupWarning', {})] : []),
      ].join('\n\n'),
      confirmText: ports.t('pluginImPermission.allow'),
      cancelText: ports.t('pluginImPermission.cancel'),
    };
  }

  return {
    serviceDeps,
    async list(pluginId: string, check: () => void) {
      check();
      const approval = approvalOf(pluginId);
      const source = await refresh(check);
      if (approvalOf(pluginId) !== approval) throw new PluginTaskError('PERMISSION_DENIED', 'Plugin authorization changed');
      return {
        projects: [
          { id: HOOK_CHAT_WORKSPACE_ALIAS, label: ports.t('settings.tina.chat.title') },
          ...Object.entries(source.projectWorkspaces()).map(([label, directory]) => ({ id: directory, label, directory })),
        ],
      };
    },
    async config(pluginId: string, project: string, service: PluginTaskService) {
      const { imProject, route, permissionMode } = await service.imProjectConfig(pluginId, project);
      return { imProject, route, permissionMode };
    },
    async confirm(input: {
      pluginId: string;
      pluginName: string;
      request: ImProjectRequest<'confirmImPermission'>;
      service: PluginTaskService;
      check(): void;
      ceiling(): PermissionMode | undefined;
      serialize<T>(run: () => Promise<T>): Promise<T>;
    }): Promise<{ granted: false } | { granted: true; grant?: string }> {
      const { pluginId, request, service } = input;
      const project = await service.imProjectPermission(pluginId, request.imProject);
      const assertCurrent = () => {
        input.check();
        project.assertCurrent();
        const ceiling = input.ceiling();
        if (ceiling !== undefined && !isPluginTaskPermissionAllowed(request.permissionMode, ceiling)) {
          throw new PluginTaskError('PERMISSION_DENIED', 'Requested permission exceeds plugin dispatch policy');
        }
      };
      assertCurrent();
      if (isPluginTaskPermissionAllowed(request.permissionMode, project.permissionMode)) return { granted: true };
      if (!ports.confirm) notReady('Main window is unavailable');
      if (prompting) throw new PluginTaskError('TASK_BUSY', 'A permission request is already open');
      prompting = true;
      try {
        const allowed = await ports.confirm(pluginId, permissionDialog(input.pluginName, request, project), () => {
          try { assertCurrent(); return true; } catch { return false; }
        });
        if (allowed === null) {
          assertCurrent();
          notReady('Main window is unavailable');
        }
        if (!allowed) return { granted: false };
        const grant = await input.serialize(async () => {
          assertCurrent();
          return service.recordImPermissionGrant(pluginId, request.imProject, request.permissionMode);
        });
        return { granted: true, grant };
      } finally {
        prompting = false;
      }
    },
  };
}

export type HostPluginImProjects = ReturnType<typeof createHostPluginImProjects>;

export function createImProjectService(input: HostPluginTaskControlInput & {
  imProjects: HostPluginImProjects;
  ceiling(): PermissionMode | undefined;
}, deps: Partial<PluginTaskServiceDeps> = {}) {
  return createHostTaskControlService(input, {
    ...input.imProjects.serviceDeps(input.check),
    readPermissionMode: input.ceiling,
    ...deps,
  });
}

export function preparePluginImProjectFollow(input: HostPluginTaskControlInput & {
  request: ImProjectRequest<'followImProject'>;
  imProjects: HostPluginImProjects;
  ceiling(): PermissionMode | undefined;
  control: HostPluginTaskRuntimeControl;
  tasks: NonNullable<HostPluginTaskExecutionPorts['tasks']>;
  restore?: HostPluginTaskControlPorts['restore'];
  modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
}) {
  const { pluginId, request, client, check, restore } = input;
  if (request.imOverride?.route && !isLocalTaskRoute(request.imOverride.route)) needsDesktop();
  const writer = hostTaskRouteWriter(input.control, client, check);
  const service = createImProjectService(input, {
    isBusy: id => !input.tasks.readyForInput(id),
    async resolveRoute(_id, route) {
      if (!route) return needsDesktop();
      return verifyLocalTaskRoute(route, input.modelRouteSources, check);
    },
    setModel: (taskId, route, assertUnchanged, permissionMode) => applyPluginTaskModelRoute(writer, taskId, route, async () => {
      check();
      await assertUnchanged();
      check();
    }, permissionMode),
    ...(restore ? {
      restoreArchived: (taskId: string, assertAllowed: () => Promise<void>, beforeWrite: () => void) =>
        withSendToSessionLock(taskId, async () => {
          check();
          await assertAllowed();
          const [row] = await client.drizzle.select({
            status: sessions.status, source: sessions.source, workingDir: sessions.workingDir,
            remoteHostId: sessions.remoteHostId, orcaRole: sessions.orcaRole, orcaRemoteLead: sessions.orcaRemoteLead,
          }).from(sessions).where(eq(sessions.id, taskId)).limit(1);
          check();
          if (!row || row.status === 'deleted') throw new PluginTaskError('TASK_NOT_FOUND', 'Task not found');
          if (row.status === 'active') return true;
          if (row.status !== 'archived' || row.source !== 'plugin' || !row.workingDir || row.remoteHostId || row.orcaRemoteLead
            || (row.orcaRole && row.orcaRole !== 'lead')) return false;
          try {
            if (!(await stat(row.workingDir)).isDirectory()) return false;
          } catch (error) {
            if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
            throw error;
          }
          await assertAllowed();
          await restore(taskId, () => { check(); beforeWrite(); });
          return true;
        }),
    } : {}),
  });
  return async () => {
    check();
    const result = await service.followImProject(pluginId, request);
    check();
    return result;
  };
}
