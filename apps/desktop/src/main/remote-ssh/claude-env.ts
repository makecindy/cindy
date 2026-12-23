import { remoteClaudeEnv } from './remoteClaudeEnvCore.js';
import { readClaudeApiKey } from '../maker-host/auth-adapters.js';
import { claudeUpstreamEndpoint } from '../maker-host/runtime-configs.js';

export function getRemoteClaudeEnv(): Record<string, string> | null {
  return remoteClaudeEnv(readClaudeApiKey(), claudeUpstreamEndpoint().trim());
}
