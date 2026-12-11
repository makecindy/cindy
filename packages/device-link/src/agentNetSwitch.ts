export const AGENT_NET_SWITCH_CHANNEL = 'device-link:agent-net-switch:v1';
export const AGENT_NET_SWITCH_VERSION = 1;
export const AGENT_NET_SWITCH_TIMEOUT_MS = 15_000;
export const AGENT_NET_SWITCH_CONFIRM_MS = 60_000;

export type AgentNetSwitchRequest =
  | { action: 'status' }
  | { action: 'set'; enabled: boolean; switchId: string }
  | { action: 'confirm'; switchId: string };

export type AgentNetSwitchBlock = 'NOT_SIGNED_IN' | 'SECURE_STORAGE_UNAVAILABLE' | 'RELAY_IDENTITY_MISSING';
export type AgentNetSwitchDisableBlock = 'ENCRYPTION_REQUIRED' | 'V2_ONLY_RELAY';

export interface AgentNetSwitchStatus {
  version: number;
  enabled: boolean;
  onlyEncrypted: boolean;
  disableBlocked?: AgentNetSwitchDisableBlock | null;
  blocked: AgentNetSwitchBlock | null;
  pending: boolean;
  encrypted?: boolean;
}

export interface AgentNetSwitchAccepted {
  version: number;
  switchId: string;
  enabled: boolean;
  confirmWithinMs: number | null;
}

export interface AgentNetSwitchConfirmed {
  version: number;
  switchId: string;
  confirmed: true;
}

export type AgentNetSwitchErrorCode =
  | 'AGENT_NET_SWITCH_INVALID'
  | 'AGENT_NET_SWITCH_NOT_READY'
  | 'AGENT_NET_SWITCH_ENCRYPTION_REQUIRED'
  | 'AGENT_NET_SWITCH_CONTROLLER_ENCRYPTION_REQUIRED'
  | 'AGENT_NET_SWITCH_V2_ONLY_RELAY'
  | 'AGENT_NET_SWITCH_BUSY'
  | 'AGENT_NET_SWITCH_STALE'
  | 'AGENT_NET_SWITCH_NOT_ON_AGENT_NET'
  | 'AGENT_NET_SWITCH_UNAVAILABLE';

const SWITCH_ID = /^[A-Za-z0-9_-]{8,64}$/;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export function parseAgentNetSwitchRequest(value: unknown): AgentNetSwitchRequest | null {
  const root = record(value);
  if (!root) return null;
  if (root.action === 'status') return { action: 'status' };
  const switchId = typeof root.switchId === 'string' && SWITCH_ID.test(root.switchId) ? root.switchId : null;
  if (!switchId) return null;
  if (root.action === 'set' && typeof root.enabled === 'boolean') return { action: 'set', enabled: root.enabled, switchId };
  if (root.action === 'confirm') return { action: 'confirm', switchId };
  return null;
}

export function parseAgentNetSwitchStatus(value: unknown): AgentNetSwitchStatus | null {
  const root = record(value);
  if (!root || typeof root.enabled !== 'boolean') return null;
  const blocked = root.blocked === 'NOT_SIGNED_IN' || root.blocked === 'SECURE_STORAGE_UNAVAILABLE' || root.blocked === 'RELAY_IDENTITY_MISSING'
    ? root.blocked
    : root.blocked === null || root.blocked === undefined ? null : 'SECURE_STORAGE_UNAVAILABLE';
  return {
    version: typeof root.version === 'number' ? root.version : AGENT_NET_SWITCH_VERSION,
    enabled: root.enabled,
    onlyEncrypted: root.onlyEncrypted === true,
    ...(root.disableBlocked === 'V2_ONLY_RELAY' || root.disableBlocked === 'ENCRYPTION_REQUIRED'
      ? { disableBlocked: root.disableBlocked } : {}),
    blocked,
    pending: root.pending === true,
    ...(typeof root.encrypted === 'boolean' ? { encrypted: root.encrypted } : {}),
  };
}

export function parseAgentNetSwitchAccepted(value: unknown): AgentNetSwitchAccepted | null {
  const root = record(value);
  if (!root || typeof root.switchId !== 'string' || typeof root.enabled !== 'boolean') return null;
  const within = root.confirmWithinMs;
  return {
    version: typeof root.version === 'number' ? root.version : AGENT_NET_SWITCH_VERSION,
    switchId: root.switchId,
    enabled: root.enabled,
    confirmWithinMs: typeof within === 'number' && Number.isFinite(within) && within > 0 ? within : null,
  };
}

export function agentNetSwitchErrorCode(message: unknown): AgentNetSwitchErrorCode | null {
  const match = typeof message === 'string' ? /\[(AGENT_NET_SWITCH_[A-Z_]+)\]/.exec(message) : null;
  return (match?.[1] as AgentNetSwitchErrorCode | undefined) ?? null;
}
