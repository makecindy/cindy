import { agentNetStunServer } from '@cindy/agent-net-protocol';
import { getOfficialAgentNetPeerBase } from '@cindy/maker-shared/client-endpoints';

export { getOfficialAgentNetPeerBase };

export const AGENT_NET_UDP_PORT_ENV = 'CINDY_AGENT_NET_UDP_PORT';

const PEER_STUN_INFO_TTL_MS = 10 * 60_000;
const PEER_STUN_INFO_RETRY_MS = 60_000;
const PEER_STUN_INFO_TIMEOUT_MS = 3_000;

interface PeerStunCacheEntry {
  server: string | null;
  nextReadAt: number;
  pending?: Promise<string | null>;
}

const peerStunCache = new Map<string, PeerStunCacheEntry>();

export function parseAgentNetUdpPort(
  raw: string | undefined,
  log?: { warn(message: string): void },
): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === '0') return undefined;
  if (/^\d{1,5}$/.test(trimmed)) {
    const port = Number(trimmed);
    if (Number.isInteger(port) && port >= 1 && port <= 65_535) return port;
  }
  log?.warn(`agent-net ignoring invalid ${AGENT_NET_UDP_PORT_ENV}=${trimmed}; using ephemeral UDP port`);
  return undefined;
}

export function mergeStunServers(...servers: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of servers) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value || seen.has(value)) continue;
    seen.add(value);
    merged.push(value);
  }
  return merged;
}

export function getCachedPeerOfficialStunServer(peerBase: string): string | null {
  return peerStunCache.get(peerBase)?.server ?? null;
}

export function readPeerOfficialStunServer(
  peerBase: string,
  fetchImpl: typeof fetch,
  options: { timeoutMs?: number; now?: () => number } = {},
): { cached: string | null; pending: Promise<string | null> | null } {
  const now = options.now ?? Date.now;
  const entry = peerStunCache.get(peerBase) ?? { server: null, nextReadAt: 0 };
  if (entry.pending) return { cached: entry.server, pending: entry.pending };
  if (now() < entry.nextReadAt) return { cached: entry.server, pending: null };
  const timeoutMs = options.timeoutMs ?? PEER_STUN_INFO_TIMEOUT_MS;
  const pending = (async (): Promise<string | null> => {
    let interval = PEER_STUN_INFO_RETRY_MS;
    try {
      const response = await fetchImpl(peerBase + '/api/agent-net/info', {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        const info: unknown = await response.json();
        entry.server = agentNetStunServer(peerBase, info);
        interval = PEER_STUN_INFO_TTL_MS;
      }
    } catch {
    } finally {
      entry.nextReadAt = now() + interval;
      entry.pending = undefined;
    }
    return entry.server;
  })();
  entry.pending = pending;
  peerStunCache.set(peerBase, entry);
  return { cached: entry.server, pending };
}

export function resetPeerOfficialStunCacheForTest(): void {
  peerStunCache.clear();
}
