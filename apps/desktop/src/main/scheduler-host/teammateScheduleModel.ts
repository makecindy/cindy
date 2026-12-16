import type { Schedule } from '@cindy/maker-scheduler';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import { routeModelFields } from '../maker-ipc/botV2Carryover.js';
import type { ProjectRunModelRoute } from './project-automation-loader.js';

export async function resolveTeammateScheduleModel(schedule: Pick<Schedule, 'source' | 'projectConfigId' | 'workingDir' | 'model'>, deps: {
  isOwnProject: (workingDir: string) => Promise<boolean>;
  follows?: (workingDir: string, id: string) => Promise<boolean>;
  readRoute?: () => Promise<ProjectRunModelRoute>;
  primaryModel: (workingDir: string) => Promise<BotModelRoute>;
}): Promise<Partial<Schedule> | null> {
  if (schedule.source !== 'project' || !schedule.projectConfigId
    || !schedule.workingDir || schedule.model?.trim()) return null;
  if (!await deps.isOwnProject(schedule.workingDir)) return null;
  const modelRoute = await deps.readRoute?.();
  if (modelRoute?.kind === 'explicit') return modelRoute.route;
  if (modelRoute?.kind === 'default') return null;
  if (modelRoute?.kind !== 'follow' && modelRoute?.kind !== 'group'
    && !await deps.follows?.(schedule.workingDir, schedule.projectConfigId)) return null;
  const route = await deps.primaryModel(schedule.workingDir);
  const fields = routeModelFields(route);
  if (!fields || !fields.model?.trim())
    throw new Error('schedule route unavailable: buddy primary model route is incomplete');
  return { agentKind: fields.agentKind, model: fields.model, modelAgentKind: fields.agentKind,
    modelAgentDeviceId: fields.agentDeviceId ?? '',
    agentDeviceId: fields.agentDeviceId, providerId: fields.providerId,
    effort: fields.effort, fastMode: fields.fastMode ?? false,
    ...(modelRoute?.kind === 'group' ? { modelGroup: modelRoute.modelGroup } : {}) };
}
