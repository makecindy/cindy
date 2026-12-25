import type { ModelGroupResolveRequest, ModelGroupResolveResult } from '../../shared/modelGroups.js';
import { createLogger } from '../logger.js';
import type { ModelGroupResolveLimits } from './resolver.js';

const log = createLogger('model-groups:recheck');

export interface ModelGroupRemoteRecheckRuntime {
  resolver: { resolve(request: ModelGroupResolveRequest, limits?: ModelGroupResolveLimits): Promise<ModelGroupResolveResult> };
  refreshAutoModelGroupRoutes(options: { waitRemote: true; forceRemote: true }): Promise<void>;
}

function hasRemoteSourceToRecheck(request: ModelGroupResolveRequest, result: ModelGroupResolveResult): boolean {
  return result.outcome === 'unavailable'
    && request.dryRun !== true
    && request.cachedQuota !== true
    && request.passiveQuota !== true
    && request.location?.agentDeviceId !== null
    && result.trace.some((entry) => !!entry.agentDeviceId && entry.state === 'skipped' && entry.why === 'unavailable');
}

export async function resolveModelGroupWithRemoteRecheck(
  runtime: ModelGroupRemoteRecheckRuntime,
  request: ModelGroupResolveRequest,
  limits?: ModelGroupResolveLimits,
): Promise<ModelGroupResolveResult> {
  const first = await runtime.resolver.resolve(request, limits);
  if (!hasRemoteSourceToRecheck(request, first)) return first;
  try {
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true, forceRemote: true });
  } catch (error) {
    log.warn('remote model group source recheck failed', { error: error instanceof Error ? error.message : String(error) });
    return first;
  }
  const second = await runtime.resolver.resolve(request, limits);
  log.info('rechecked remote model group sources', { outcome: second.outcome });
  return second;
}
