export type SshHostAgentProxyPref =
  | {
      enabled: boolean;
      mode: 'tunnel';
      localHost: string;
      localPort: number;
      remotePort: number;
    }
  | {
      enabled: boolean;
      mode: 'env';
      proxyUrl: string;
    };

export interface AgentProxyTunnelState {
  phase: 'connecting' | 'active' | 'port-busy' | 'error' | 'paused';
  remotePort?: number;
  lastError?: string;
}

export const LEGACY_AGENT_PROXY_REMOTE_PORT = 17893;

const PROXY_URL_SCHEMES = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

export function redactAgentProxyUrlForLog(raw: unknown): string {
  if (typeof raw !== 'string') return '[redacted]';
  if (!raw.trim() || /\s/.test(raw)) return '[redacted]';
  try {
    const url = new URL(raw.trim());
    if (!PROXY_URL_SCHEMES.has(url.protocol) || !url.hostname) return '[redacted]';
    return `${url.protocol}//${url.host}`;
  } catch {
    return '[redacted]';
  }
}

export function normalizeAgentProxyUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes("'") || trimmed.includes('"')) return null;
  try {
    const url = new URL(trimmed);
    if (!PROXY_URL_SCHEMES.has(url.protocol)) return null;
    if (!url.hostname) return null;
    if (url.username || url.password) return null;
    return trimmed;
  } catch {
    return null;
  }
}
