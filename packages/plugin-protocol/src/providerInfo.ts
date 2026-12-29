export const GHOST_PROVIDER_INFO_SERVER = 'provider-info';
export const GHOST_PROVIDER_INFO_TOOL = 'inspect';

export interface GhostProviderInfoRequest {
  readonly providerId: string;
  readonly modelId?: string;
  readonly agentKind?: string;
  readonly sessionId?: string;
}

export interface GhostProviderInfoCapacity {
  readonly status: string;
  readonly fullUsd: number | null;
  readonly remainingUsd: number | null;
  readonly observedDeltaPercent: number;
  readonly requiredDeltaPercent: number;
}

export interface GhostProviderInfoWindow {
  readonly id: string;
  readonly label: string | null;
  readonly windowMinutes: number;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly resetsAt: number | null;
  readonly updatedAt: number | null;
  readonly scoped?: boolean;
  readonly capacity?: GhostProviderInfoCapacity | null;
}

export interface GhostProviderInfoBalance {
  readonly currency: string;
  readonly remaining: number | null;
  readonly total: number | null;
  readonly resetsAt: number | null;
}

export interface GhostProviderInfoSnapshot {
  readonly ok: true;
  readonly at: string;
  readonly providerId: string;
  readonly connected: boolean;
  readonly topology: 'local' | 'device' | 'shared' | 'group';
  readonly accessKind: 'subscription' | 'api' | 'managed' | 'unknown';
  readonly billingMode: 'subscription' | 'quota' | 'metered' | 'unknown';
  readonly plan?: { readonly label: string | null; readonly type: string | null; readonly tier: string | null } | null;
  readonly quota?: {
    readonly status: 'available' | 'stale' | 'unavailable' | 'unlimited';
    readonly updatedAt: number | null;
    readonly windows: readonly GhostProviderInfoWindow[];
    readonly balances?: readonly GhostProviderInfoBalance[];
  } | null;
}

const providerIdPart = /^[a-z0-9][a-z0-9._:~-]{0,255}$/i;

export function isGhostProviderId(value: string): boolean {
  if (providerIdPart.test(value)) return true;
  const [engine, provider, ...rest] = value.split('@');
  const routedEngine = /^device:[^:]+:(.+)$/.exec(engine)?.[1] ?? engine;
  return routedEngine.startsWith('acp-plugin:') && !!provider && rest.length === 0
    && providerIdPart.test(engine) && providerIdPart.test(provider);
}

export function parseGhostProviderInfoRequest(value: unknown): GhostProviderInfoRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { providerId, modelId, agentKind, sessionId, ...unknown } = value as Record<string, unknown>;
  if (Object.keys(unknown).length || typeof providerId !== 'string' || providerId.length > 256 || !isGhostProviderId(providerId)
    || (modelId !== undefined && (typeof modelId !== 'string' || !/^[^\s\p{Cc}]{1,256}$/u.test(modelId)))
    || (agentKind !== undefined && (typeof agentKind !== 'string' || agentKind.length > 256 || !isGhostProviderId(agentKind)))
    || (sessionId !== undefined && (typeof sessionId !== 'string' || !/^[a-z\d_-]{1,128}$/i.test(sessionId)))) return null;
  return { providerId, ...(modelId !== undefined ? { modelId } : {}),
    ...(agentKind !== undefined ? { agentKind } : {}), ...(sessionId !== undefined ? { sessionId } : {}) };
}
