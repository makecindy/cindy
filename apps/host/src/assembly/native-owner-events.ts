import type { HostAssemblyEvent } from './context.js';
import { createHostNativeOwnerEvents } from './manifest.js';
import { USAGE_TODAY_SPEND_CHANGED } from '../../../desktop/src/main/usageBroadcasterCore.js';
import { AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL } from '../../../desktop/src/shared/agentIsland.js';
import { isOwnerScopedHostEvent } from '../events.mjs';

const requiresNativeOwnerPush = createHostNativeOwnerEvents();

export function requiresNativeOwnerEvent(event: HostAssemblyEvent): boolean {
  return isOwnerScopedHostEvent(event) || requiresNativeOwnerPush(event)
    || event.type === 'terminal_data' || event.type === 'terminal_exit'
    || (event.type === 'plugin_push'
      && (event.channel === USAGE_TODAY_SPEND_CHANGED
        || event.channel === AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL));
}
