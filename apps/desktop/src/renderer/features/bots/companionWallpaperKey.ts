import { matchPath } from 'react-router-dom';
import { isValidCompanionWallpaperKey } from '../../../shared/companionWallpapers';

export interface CompanionCloudActorRef {
  enabled: boolean;
  actors: ReadonlyArray<{ externalId: string }>;
}

const NON_COMPANION_BOT_SEGMENTS = new Set(['list', 'roster', 'market', 'groups', 'remote']);

/**
 * Stable client-local wallpaper key for a companion.
 * - Local companions and cloud companions (same logical companion across computers) use `botId`.
 * - Non-cloud remote companions are scoped by `remote:<deviceId>:<botId>` so built-in `cindy-default`
 *   on another computer does not collide with this computer's local Cindy.
 */
export function companionWallpaperKey(
  botId: string,
  deviceId?: string | null,
  cloud?: CompanionCloudActorRef | null,
): string | null {
  if (!botId) return null;
  const isCloudCompanion = Boolean(
    cloud?.enabled && cloud.actors.some((actor) => actor.externalId === botId),
  );
  const candidate = deviceId && !isCloudCompanion ? `remote:${deviceId}:${botId}` : botId;
  return isValidCompanionWallpaperKey(candidate) ? candidate : null;
}

/**
 * Extract the active companion's wallpaper key from a router pathname.
 * Returns null for ordinary tasks, group chats, roster/list/market pages, settings, etc.
 */
export function companionWallpaperKeyFromPathname(
  pathname: string,
  cloud?: CompanionCloudActorRef | null,
): string | null {
  if (!pathname.startsWith('/bots/')) return null;

  const remoteMatch =
    matchPath('/bots/remote/:deviceId/:botId/session/:sessionId', pathname) ??
    matchPath('/bots/remote/:deviceId/:botId', pathname);
  if (remoteMatch?.params.botId && remoteMatch.params.deviceId) {
    return companionWallpaperKey(remoteMatch.params.botId, remoteMatch.params.deviceId, cloud);
  }

  const localMatch =
    matchPath('/bots/:botId/session/:sessionId', pathname) ??
    matchPath('/bots/:botId/direct/:threadId', pathname) ??
    matchPath('/bots/:botId', pathname);
  const botId = localMatch?.params.botId;
  if (!botId || NON_COMPANION_BOT_SEGMENTS.has(botId)) return null;
  return companionWallpaperKey(botId, null, cloud);
}
