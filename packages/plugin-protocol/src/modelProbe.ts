import { isGhostProviderId } from './providerInfo.js';

export const GHOST_MODEL_PROBE_SERVER = 'model-probe';
export const GHOST_MODEL_PROBE_TOOL = 'probe';
export const GHOST_MODEL_PROBE_AGENTS = ['claude-code', 'codex', 'pi'] as const;
export type GhostModelProbeAgent = (typeof GHOST_MODEL_PROBE_AGENTS)[number];

export interface GhostModelProbeRequest {
  readonly providerId: string;
  readonly modelId: string;
  readonly agent: GhostModelProbeAgent;
}

export interface GhostModelProbeResult {
  readonly ok: boolean;
  readonly supported: boolean;
  readonly latencyMs: number;
  readonly code?: string;
  readonly status?: number;
  readonly detail?: string;
  readonly billingCode?: string;
  readonly retryAt?: number;
}

export function parseGhostModelProbeRequest(value: unknown): GhostModelProbeRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { providerId, modelId, agent, ...unknown } = value as Record<string, unknown>;
  if (
    Object.keys(unknown).length > 0 ||
    typeof providerId !== 'string' ||
    providerId.length > 256 ||
    !isGhostProviderId(providerId) ||
    typeof modelId !== 'string' ||
    !/^[^\s\p{Cc}]{1,256}$/u.test(modelId) ||
    typeof agent !== 'string' ||
    !(GHOST_MODEL_PROBE_AGENTS as readonly string[]).includes(agent)
  ) {
    return null;
  }
  return { providerId, modelId, agent: agent as GhostModelProbeAgent };
}
