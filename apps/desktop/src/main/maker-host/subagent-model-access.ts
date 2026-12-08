
import { createClaudeSubagentModelAccess } from './subagentModelAccessCore.js';
import { readClaudeApiKey } from './auth-adapters.js';
import { getDesktopProviderService } from './createDesktopProviderService.js';

const desktopSubagentModelAccess = createClaudeSubagentModelAccess({
  readClaudeApiKey: (...args) => readClaudeApiKey(...args),
  getDesktopProviderService: (...args) => getDesktopProviderService(...args),
});
type Instance = typeof desktopSubagentModelAccess;

export function resolveDesktopClaudeSubagentModelAccess(...args: Parameters<Instance['resolveDesktopClaudeSubagentModelAccess']>): ReturnType<Instance['resolveDesktopClaudeSubagentModelAccess']> {
  return desktopSubagentModelAccess.resolveDesktopClaudeSubagentModelAccess(...args);
}
