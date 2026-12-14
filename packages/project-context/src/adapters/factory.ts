import type { ConfigFile } from '../types.js';
import { createClaudeCodeAdapter } from './claude-code.js';
import type { AgentAdapter } from './types.js';

export function makeAdapter(config: ConfigFile): AgentAdapter {
  switch (config.agent) {
    case 'claude-code':
      return createClaudeCodeAdapter({
        model: config.agent_options?.model,
        timeoutSeconds: config.agent_options?.timeout,
        refreshTimeoutSeconds: config.agent_options?.refreshTimeout,
        command: config.agent_options?.command,
      });
    case 'codex':
    case 'custom':
      throw new Error(`agent "${config.agent}" is not implemented in MVP. Use "claude-code".`);
    default:
      throw new Error(`Unknown agent "${describeAgent(config.agent)}". Use "claude-code".`);
  }
}

function describeAgent(agent: unknown): string {
  if (agent !== null && typeof agent === 'object') {
    return Array.isArray(agent) ? '[array]' : '[object]';
  }
  return typeof agent === 'function' ? '[function]' : String(agent);
}
