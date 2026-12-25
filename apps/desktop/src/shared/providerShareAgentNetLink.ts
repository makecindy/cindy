export const PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL = 'provider-share:agent-net-link:v1';

const KEY = /^[A-Za-z0-9_-]{43}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

export interface ProviderShareAgentNetLinkRequest {
  version: 1;
  signingKey: string;
  transportKey: string;
}

export interface ProviderShareAgentNetLinkRoute {
  server: string;
  networkId: string;
  rootPublicKey: string;
  hostDeviceId: string;
  region: 'cn' | 'global';
}

export type ProviderShareAgentNetLinkUnavailable = 'agent-net-off' | 'relay-unsupported' | 'link-failed' | 'rate-limited' | 'limit-reached';

const MAX_RETRY_AFTER_MS = 30 * 60_000;

export type ProviderShareAgentNetLinkResponse =
  | { route: ProviderShareAgentNetLinkRoute }
  | { unavailable: ProviderShareAgentNetLinkUnavailable; retryAfterMs?: number };

function isKey(value: unknown): value is string {
  return typeof value === 'string' && KEY.test(value) && /[AEIMQUYcgkosw048]$/.test(value);
}

export function parseProviderShareAgentNetLinkRequest(value: unknown): ProviderShareAgentNetLinkRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 3 || row.version !== 1 || !isKey(row.signingKey) || !isKey(row.transportKey)
    || row.signingKey === row.transportKey) return null;
  return { version: 1, signingKey: row.signingKey, transportKey: row.transportKey };
}

export function parseProviderShareAgentNetLinkResponse(value: unknown): ProviderShareAgentNetLinkResponse | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.unavailable === 'string') {
    const unavailable: ProviderShareAgentNetLinkUnavailable =
      ['agent-net-off', 'relay-unsupported', 'rate-limited', 'limit-reached'].includes(row.unavailable)
        ? row.unavailable as ProviderShareAgentNetLinkUnavailable
        : 'link-failed';
    const retryAfterMs = typeof row.retryAfterMs === 'number' && Number.isFinite(row.retryAfterMs) && row.retryAfterMs > 0
      ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(row.retryAfterMs))
      : undefined;
    return retryAfterMs !== undefined ? { unavailable, retryAfterMs } : { unavailable };
  }
  const route = row.route as Record<string, unknown> | undefined;
  if (!route || typeof route !== 'object' || Array.isArray(route)) return null;
  const { server, networkId, rootPublicKey, hostDeviceId, region } = route;
  if (typeof server !== 'string' || server.length > 512 || typeof networkId !== 'string' || !ID.test(networkId)
    || !isKey(rootPublicKey) || typeof hostDeviceId !== 'string' || !ID.test(hostDeviceId)
    || (region !== 'cn' && region !== 'global')) return null;
  return { route: { server, networkId, rootPublicKey, hostDeviceId, region } };
}
