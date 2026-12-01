import { matchPath } from 'react-router-dom';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isValidCompanionWallpaperKey } from '../../../shared/companionWallpapers';
import { getCompanionCloudSnapshot } from './companionCloudStore';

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

/** Capture identity before the host can remove the companion from its roster. */
export function prepareRemoteCompanionWallpaperCleanup(deviceId: string, botId: string) {
  const owner = getDataOwnerGeneration();
  const key = companionWallpaperKey(botId, deviceId, getCompanionCloudSnapshot());
  return async () => {
    if (!key || !isDataOwnerGenerationCurrent(owner)) return;
    try {
      await window.electronAPI?.companionWallpapers?.deleteEntry?.(key);
    } catch {
      // Local cleanup must not turn a confirmed remote deletion into a failure.
    }
  };
}

/**
 * Extract the active companion's wallpaper key from a router location.
 * Returns null for ordinary tasks, group chats, roster/list/market pages, settings, etc.
 */
export function companionWallpaperKeyFromLocation(
  { pathname, search }: { pathname: string; search?: string },
  cloud?: CompanionCloudActorRef | null,
): string | null {
  if (!pathname.startsWith('/bots/')) return null;

  const remoteMatch =
    matchPath('/bots/remote/:deviceId/:botId/session/:sessionId', pathname) ??
    matchPath('/bots/remote/:deviceId/:botId', pathname);
  if (remoteMatch?.params.botId && remoteMatch.params.deviceId) {
    return companionWallpaperKey(remoteMatch.params.botId, remoteMatch.params.deviceId, cloud);
  }

  const directMatch = matchPath('/bots/:botId/direct/:threadId', pathname);
  const companionMatch =
    directMatch ??
    matchPath('/bots/:botId/session/:sessionId', pathname) ??
    matchPath('/bots/:botId', pathname);
  const botId = companionMatch?.params.botId;
  if (!botId || NON_COMPANION_BOT_SEGMENTS.has(botId)) return null;
  const deviceId = directMatch ? new URLSearchParams(search).get('deviceId') : null;
  return companionWallpaperKey(botId, deviceId, cloud);
}
