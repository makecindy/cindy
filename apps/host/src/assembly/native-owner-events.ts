import type { HostAssemblyEvent } from './context.js';
import { createHostNativeOwnerEvents } from './manifest.js';
import { isOwnerScopedHostEvent } from '../events.mjs';

const requiresNativeOwnerPush = createHostNativeOwnerEvents();

export function requiresNativeOwnerEvent(event: HostAssemblyEvent): boolean {
  return isOwnerScopedHostEvent(event) || requiresNativeOwnerPush(event)
    || event.type === 'terminal_data' || event.type === 'terminal_exit';
}
