import type { HostAssemblyEvent } from './context.js';
import { isGithubConnectedEvent } from './git-github.js';

export function requiresNativeOwnerEvent(event: HostAssemblyEvent): boolean {
  return isGithubConnectedEvent(event) || event.type === 'terminal_data' || event.type === 'terminal_exit';
}
