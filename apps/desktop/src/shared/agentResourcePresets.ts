export interface AgentResourceLimits {
  maxConcurrentCommands: number;
  processPriority: 'normal' | 'low' | 'lowest';
  capToolchainThreads: boolean;
}

export type AgentResourcePresetId = 'full' | 'balanced' | 'background';
export type AgentResourcePresets = Record<AgentResourcePresetId, AgentResourceLimits>;

export const MAX_CONCURRENT_COMMANDS_CAP = 64;
export const AGENT_RESOURCE_LIMIT_KEYS = ['maxConcurrentCommands', 'processPriority', 'capToolchainThreads'] as const;

export const UNLIMITED_AGENT_RESOURCES: AgentResourceLimits = {
  maxConcurrentCommands: 0, processPriority: 'normal', capToolchainThreads: false,
};

export function balancedAgentResources(cores: number): AgentResourceLimits {
  return {
    maxConcurrentCommands: Math.min(MAX_CONCURRENT_COMMANDS_CAP, Math.max(2, Math.ceil(cores / 2))),
    processPriority: 'low',
    capToolchainThreads: true,
  };
}

export function sameAgentResourceLimits(a: Partial<AgentResourceLimits>, b: Partial<AgentResourceLimits>): boolean {
  return AGENT_RESOURCE_LIMIT_KEYS.every((key) => a[key] === b[key]);
}

export function agentResourcePresets(
  hostDefaults: Partial<AgentResourceLimits> | undefined,
  cores: number,
): AgentResourcePresets {
  const local = balancedAgentResources(cores);
  const hostLimit = hostDefaults?.maxConcurrentCommands;
  return {
    full: UNLIMITED_AGENT_RESOURCES,
    balanced: typeof hostLimit === 'number' && hostLimit > 0 ? { ...local, maxConcurrentCommands: hostLimit } : local,
    background: { maxConcurrentCommands: 2, processPriority: 'lowest', capToolchainThreads: true },
  };
}

export function matchAgentResourcePreset(
  limits: Partial<AgentResourceLimits>,
  presets: AgentResourcePresets,
): AgentResourcePresetId | null {
  return (Object.keys(presets) as AgentResourcePresetId[]).find((id) => sameAgentResourceLimits(limits, presets[id])) ?? null;
}
