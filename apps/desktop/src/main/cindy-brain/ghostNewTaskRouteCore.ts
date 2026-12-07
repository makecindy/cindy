import type { ProviderView } from '@cindy/model-providers';
import {
  ghostControlPointActive,
  ghostInstallApprovalToken,
  type GhostControlPointResult,
  type GhostModelRoute,
  type GhostStartTaskPointData,
  type GhostStartTaskRouteResult,
  type InstalledGhost,
} from '../../shared/ghost.js';
import {
  isPluginModelPickerRouteAvailable,
  readPluginModelRouteCatalog,
} from './ghostModelPicker.js';
import type { RuntimePluginDispatchTarget } from './runtimeControl.js';

interface RoutePorts {
  ownerScope(): string;
  findPlugin(id: string): InstalledGhost | null;
  readPublishedModels(plugin: InstalledGhost): readonly { id: string }[];
  screen(data: GhostStartTaskPointData, target: RuntimePluginDispatchTarget): Promise<GhostControlPointResult>;
  localViews(): Promise<ProviderView[]>;
  localAgents(): readonly string[];
  remoteViews(deviceId: string): Promise<ProviderView[]>;
  harnessInstalled(agent: 'claude-code' | 'pi' | 'codex', deviceId?: string): Promise<boolean>;
  recordUsage(plugin: InstalledGhost): void;
  warn(message: string, fields: Record<string, unknown>): void;
}

interface RequestScope {
  signal: AbortSignal;
  assertWritable(): void;
  isAuthorized(): boolean;
}

const agentOf = (route: GhostModelRoute) => route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
function modelName(route: GhostModelRoute, views: ProviderView[]) {
  return views.find(view => view.id === route.providerId)?.models[agentOf(route)]?.find(model => model.id === route.model)?.name ?? route.model;
}

/** Decide once before a task starts. Each launcher supplies its own installed
 * roster, control-point gateway and target-device ports. */
export function createGhostNewTaskRouter(ports: RoutePorts) {
  return async function route(pluginId: string, data: GhostStartTaskPointData, scope?: RequestScope): Promise<GhostStartTaskRouteResult> {
    const owner = ports.ownerScope();
    const ghost = ports.findPlugin(pluginId);
    const approval = ghost && ghostInstallApprovalToken(ghost.approval);
    const ownerCurrent = () => owner === ports.ownerScope();
    const resolutionCurrent = () => {
      if (!ownerCurrent()) return false;
      if (!scope) return true;
      if (scope.signal.aborted || !scope.isAuthorized()) return false;
      const current = ports.findPlugin(pluginId);
      return current !== null && ghostControlPointActive(current, 'will-start-task')
        && approval === ghostInstallApprovalToken(current.approval);
    };
    const dispatchCurrent = () => {
      if (!resolutionCurrent()) return false;
      try { scope?.assertWritable(); return true; } catch { return false; }
    };
    // An unpublished picker row cannot have a verdict. "block" is only the
    // fallback discriminator here: this control point never blocks the send.
    const published = ghost && ports.readPublishedModels(ghost).some(model => model.id === data.modelId);
    const result = published && (!scope || dispatchCurrent())
      ? await ports.screen(data, {
        pluginId, onFailure: 'block',
        ...(scope && { newTaskScope: { signal: scope.signal, dispatchCurrent, resolutionCurrent } }),
      })
      : { action: 'block' as const };

    const local = await ports.localViews();
    const { views, agents } = await readPluginModelRouteCatalog(result.action === 'route' ? result.route : {}, {
      local: async () => local, remote: id => ports.remoteViews(id), localAgents: () => ports.localAgents(),
    }).catch(() => ({ views: [], agents: [] }));
    const kept = (why: 'no-opinion' | 'failed' | 'unavailable-route'): GhostStartTaskRouteResult =>
      ({ outcome: 'kept', pluginName: ghost?.manifest.name ?? pluginId, why, modelName: modelName(data.route, local) });
    if (!resolutionCurrent() || result.action === 'block') return kept('failed');
    if (result.action !== 'route') return kept('no-opinion');
    const base = { ...result.route, fastMode: false as const };
    const agentKind = agentOf(base);
    if (!await ports.harnessInstalled(agentKind, base.agentDeviceId)) {
      ports.warn('plugin chose a Harness that is not installed', { pluginId, agentKind: base.agentKind });
      return kept('unavailable-route');
    }
    if (!resolutionCurrent()) return kept('failed');
    const routed = (route: GhostModelRoute): GhostStartTaskRouteResult => {
      if (ghost) ports.recordUsage(ghost);
      return { outcome: 'routed', pluginName: result.ghostName, route, modelName: modelName(result.route, views), reason: result.reason };
    };
    if (base.effort && isPluginModelPickerRouteAvailable({ ...base, effort: base.effort }, views, agents)) {
      return routed(result.route);
    }
    if (isPluginModelPickerRouteAvailable({ ...base, effort: '' }, views, agents)) {
      const { effort: _dropped, ...route } = result.route;
      return routed(route);
    }
    ports.warn('plugin chose an unavailable model route', { pluginId, agentKind: base.agentKind, model: base.model });
    return kept('unavailable-route');
  };
}
