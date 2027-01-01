import { throwIpcError } from '../utils/ipcValidate.js';
import { extractSafeTransportErrorCode } from '../utils/errorChain.js';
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
  localViews(scope?: GhostNewTaskReadScope): Promise<ProviderView[]>;
  localAgents(): readonly string[];
  remoteViews(deviceId: string, scope?: GhostNewTaskReadScope): Promise<ProviderView[]>;
  harnessInstalled(agent: 'claude-code' | 'pi' | 'codex', deviceId?: string, scope?: GhostNewTaskReadScope): Promise<boolean>;
  recordUsage(plugin: InstalledGhost): void;
  warn(message: string, fields: Record<string, unknown>): void;
}

interface RequestScope {
  signal: AbortSignal;
  assertWritable(): void;
  isAuthorized(): boolean;
}

export interface GhostNewTaskReadScope {
  readonly signal: AbortSignal;
  isCurrent(): boolean;
}

const agentOf = (route: GhostModelRoute) => route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
function modelName(route: GhostModelRoute, views: ProviderView[]) {
  return views.find(view => view.id === route.providerId)?.models[agentOf(route)]?.find(model => model.id === route.model)?.name ?? route.model;
}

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
    let dispatched = false;
    const dispatchCurrent = () => {
      if (!resolutionCurrent()) return false;
      scope?.assertWritable();
      dispatched = true;
      return true;
    };
    const published = ghost && ports.readPublishedModels(ghost).some(model => model.id === data.modelId);
    const shouldDispatch = published && (!scope || resolutionCurrent());
    if (shouldDispatch) scope?.assertWritable();
    const result = shouldDispatch
      ? await ports.screen(data, {
        pluginId, onFailure: 'block',
        ...(scope && { newTaskScope: { signal: scope.signal, dispatchCurrent, resolutionCurrent } }),
      })
      : { action: 'block' as const };
    if (shouldDispatch && !dispatched && resolutionCurrent()) scope?.assertWritable();

    let local: ProviderView[] = [];
    const kept = (why: 'no-opinion' | 'failed' | 'unavailable-route'): GhostStartTaskRouteResult =>
      ({ outcome: 'kept', pluginName: ghost?.manifest.name ?? pluginId, why, modelName: modelName(data.route, local) });
    const readScope = scope && { signal: scope.signal, isCurrent: resolutionCurrent };
    if (readScope?.isCurrent() === false) return kept('failed');
    local = await (readScope ? ports.localViews(readScope) : ports.localViews());
    const catalog = await readPluginModelRouteCatalog(result.action === 'route' ? result.route : {}, {
      local: async () => local,
      remote: id => {
        if (!readScope) return ports.remoteViews(id);
        return readScope.isCurrent() ? ports.remoteViews(id, readScope) : Promise.resolve([]);
      },
      localAgents: () => readScope?.isCurrent() === false ? [] : ports.localAgents(),
    }).catch((error: unknown) => ({
      views: [], agents: [],
      failureCode: extractSafeTransportErrorCode(error, { aborted: error instanceof Error && error.name === 'AbortError' }),
    }));
    if (!resolutionCurrent()) return kept('failed');
    const { views, agents } = catalog;
    const catalogFailure = 'failureCode' in catalog ? catalog.failureCode : undefined;
    if (catalogFailure && catalogFailure !== 'ABORTED') {
      ports.warn('plugin task route model catalog lookup failed', { code: catalogFailure });
    }
    if (result.action === 'block') return kept('failed');
    if (result.action !== 'route') return kept('no-opinion');
    const base = { ...result.route, fastMode: false as const };
    const agentKind = agentOf(base);
    const installed = await (readScope ? ports.harnessInstalled(agentKind, base.agentDeviceId, readScope)
      : ports.harnessInstalled(agentKind, base.agentDeviceId));
    if (!installed && readScope?.isCurrent() !== false) {
      if (!catalogFailure) ports.warn('plugin chose a Harness that is not installed', { pluginId, agentKind: base.agentKind });
      return kept('unavailable-route');
    }
    if (!resolutionCurrent()) return kept('failed');
    const routed = (route: GhostModelRoute): GhostStartTaskRouteResult => {
      if (ghost) {
        let writable = true;
        try { scope?.assertWritable(); } catch { writable = false; }
        if (writable) ports.recordUsage(ghost);
      }
      return { outcome: 'routed', pluginName: result.ghostName, route, modelName: modelName(result.route, views), reason: result.reason };
    };
    if (base.effort && isPluginModelPickerRouteAvailable({ ...base, effort: base.effort }, views, agents)) {
      return routed(result.route);
    }
    if (isPluginModelPickerRouteAvailable({ ...base, effort: '' }, views, agents)) {
      const { effort: _dropped, ...route } = result.route;
      return routed(route);
    }
    if (!catalogFailure) ports.warn('plugin chose an unavailable model route', { pluginId, agentKind: base.agentKind, model: base.model });
    return kept('unavailable-route');
  };
}

export function createScopedGhostNewTaskRoute(router: ReturnType<typeof createGhostNewTaskRouter>) {
  return async (pluginId: unknown, data: unknown, scope: RequestScope) => {
    scope.assertWritable();
    if (typeof pluginId !== 'string' || !pluginId.trim()) throwIpcError('INVALID_PARAMS', 'pluginId must be a non-empty string');
    const d = (data ?? {}) as Record<string, unknown>;
    const route = d.route as Record<string, unknown> | undefined;
    if (typeof d.modelId !== 'string' || !d.modelId || typeof d.text !== 'string' || !route || typeof route.model !== 'string' || typeof route.providerId !== 'string'
      || (route.agentKind !== 'cc' && route.agentKind !== 'codex' && route.agentKind !== 'pi')) {
      throwIpcError('INVALID_PARAMS', 'invalid new task data');
    }
    const result = await router(pluginId, {
      modelId: d.modelId,
      text: d.text.slice(0, 20_000),
      attachmentCount: typeof d.attachmentCount === 'number' && d.attachmentCount >= 0 ? Math.floor(d.attachmentCount) : 0,
      route: {
        agentKind: route.agentKind,
        model: route.model,
        providerId: route.providerId,
        ...(typeof route.effort === 'string' && route.effort ? { effort: route.effort } : {}),
      },
    }, scope);
    scope.assertWritable();
    return result;
  };
}
