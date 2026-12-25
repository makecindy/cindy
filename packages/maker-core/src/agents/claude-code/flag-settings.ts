import type { Settings } from '@anthropic-ai/claude-agent-sdk';
import type { CapabilityRoutingPolicy } from '../../types/capability-routing.js';
import type { BotRuntimeSkillPolicy } from '../base-agent.js';
import {
  buildClaudeDeniedMcpServers,
  buildClaudeSkillOverrides,
} from './capability-routing.js';

export interface ClaudeFlagSettingsInput {
  showThinkingSummaries: boolean;
  memoryOverride?: boolean;
  fastMode: boolean;
  fastModeAllowed?: boolean;
  capabilityRouting?: CapabilityRoutingPolicy;
  botSkillPolicy?: BotRuntimeSkillPolicy;
  availableModels?: readonly string[];
}

export function buildClaudeFlagSettings(input: ClaudeFlagSettingsInput): Settings {
  const skillOverrides: NonNullable<Settings['skillOverrides']> = {};
  if (input.botSkillPolicy) {
    const allowed = input.botSkillPolicy.mode === 'allowlist'
      ? new Set(input.botSkillPolicy.configured.map((item) => item.trim()))
      : new Set<string>();
    for (const item of input.botSkillPolicy.catalog) {
      const name = item.name.trim();
      if (!name) continue;
      const runtimeName = item.runtimeCommandName?.trim();
      skillOverrides[name] = item.enabled !== false && item.runtimeStatus !== 'failed' &&
        (allowed.has(name) || (!!runtimeName && allowed.has(runtimeName)))
        ? 'on'
        : 'off';
    }
  }
  Object.assign(skillOverrides, buildClaudeSkillOverrides(input.capabilityRouting));
  const deniedMcpServers = buildClaudeDeniedMcpServers(input.capabilityRouting);
  return {
    showThinkingSummaries: input.showThinkingSummaries,
    apiKeyHelper: '',
    attribution: {
      commit: '',
      pr: '',
    },
    ...(input.memoryOverride !== undefined && {
      autoMemoryEnabled: input.memoryOverride,
      autoDreamEnabled: input.memoryOverride,
    }),
    ...(input.fastModeAllowed === false ? { fastMode: false } : input.fastMode ? { fastMode: true } : {}),
    ...(input.availableModels && input.availableModels.length > 0 && {
      availableModels: [...new Set(input.availableModels)],
    }),
    ...(Object.keys(skillOverrides).length > 0 && { skillOverrides }),
    ...(deniedMcpServers.length > 0 && { deniedMcpServers }),
  };
}
