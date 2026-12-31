import { modelCatalogKey } from '../../shared/controlledModelCatalog';

export const DEFAULT_CONTEXT_WINDOW = 200_000;

export function resolveContextWindowCatalogRoute(input: {
  taskDeviceId?: string;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  controlledAgentLocation: boolean;
  catalogHostDeviceId?: string;
}) {
  const executor = input.agentDeviceId;
  if (input.remoteHostId || !executor || executor === input.taskDeviceId) {
    return { agentDeviceId: undefined, catalogDeviceId: input.taskDeviceId };
  }
  return {
    agentDeviceId: executor,
    catalogDeviceId: input.taskDeviceId && !input.controlledAgentLocation
      ? null
      : modelCatalogKey(executor, input.catalogHostDeviceId),
  };
}

interface ResolveDisplayContextWindowOptions {
  sdkContextWindow: number;
  modelContextWindow?: number;
  verifiedContextWindow?: number | null;
  nativeContextWindow?: number | null;
  nativeContextPending?: boolean;
  runtimeWindowAuthoritative?: boolean;
}

export function resolveDisplayContextWindow({
  sdkContextWindow,
  modelContextWindow,
  verifiedContextWindow,
  runtimeWindowAuthoritative = false,
  nativeContextWindow,
  nativeContextPending = false,
}: ResolveDisplayContextWindowOptions): number {
  if (runtimeWindowAuthoritative) {
    if (nativeContextPending) return 0;
    return Number.isFinite(nativeContextWindow) && (nativeContextWindow ?? 0) > 0
      ? Math.floor(nativeContextWindow!) : 0;
  }
  if (Number.isFinite(sdkContextWindow) && sdkContextWindow > 0) {
    return Math.floor(sdkContextWindow);
  }
  for (const fallback of [verifiedContextWindow, modelContextWindow]) {
    if (Number.isFinite(fallback) && (fallback ?? 0) > 0) return Math.floor(fallback!);
  }
  return DEFAULT_CONTEXT_WINDOW;
}
