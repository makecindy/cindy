import { withoutTrustedGhostHints } from '../../../desktop/src/main/cindy-brain/trustedGhostRosterHints.js';

export function webRoster<T>(ghosts: T): T {
  return Array.isArray(ghosts) ? withoutTrustedGhostHints(ghosts) as T : ghosts;
}

export function webRosterEvent<T extends { type?: unknown; channel?: unknown; payload?: { ghosts?: unknown } }>(event: T): T {
  return event.type === 'plugin_push' && event.channel === 'ghosts:changed' && event.payload
    ? { ...event, payload: { ...event.payload, ghosts: webRoster(event.payload.ghosts) } } : event;
}
