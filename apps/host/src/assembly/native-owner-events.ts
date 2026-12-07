import { isNativeImBindingChange } from '../../../desktop/src/shared/imClientControl.js';
import type { HostAssemblyEvent } from './context.js';
import { isGithubConnectedEvent } from './git-github.js';

export function requiresNativeOwnerEvent(event: HostAssemblyEvent): boolean {
  return isGithubConnectedEvent(event) || isNativeImBindingChange(event)
    || event.type === 'terminal_data' || event.type === 'terminal_exit';
}
