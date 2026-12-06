/** Production wiring of the local persistent project icon cache on Desktop Main. */
import { promises as fsp } from 'node:fs';

import {
  isProjectImage,
  PROJECT_AUTO_ICON_CHANNEL,
  PROJECT_ICON_IMAGE_CHANNEL,
} from '@cindy/maker-shared/project-alias-sync';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from './appSessionState.js';
import { resolveSafe } from './cindy-media/blobStore.desktop.js';
import { integrationCacheGet, integrationCachePut } from './cindy-media/integrationCache.js';
import { sniffMediaMime } from './cindy-media/sniffMediaMime.js';
import { remoteInvoke } from './device-link/index.js';
import { captureRemoteMediaOwner } from './device-link/remoteMediaPersistentCache.js';
import { getDbClient } from './localDb/client/current.js';
import { createLogger } from './logger.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { readCachedLocalAutomaticProjectIcon, resolveLocalAutomaticProjectIconEntry } from './projectAutomaticIcon.desktop.js';
import {
  createProjectIconCache,
  PROJECT_ICON_CACHE,
  pruneRemoteAutoIconEntries,
  type CachedRemoteAutoIconEntry,
} from './projectIconCache.js';

const VALID_KINDS = new Set(['local', 'website', 'github', 'none']);

const remoteAutoStore = createOverrideSettingsFile<{ entries: Record<string, CachedRemoteAutoIconEntry> }>({
  filePath: () => ownerScopedUserDataPath('remote-project-auto-icons.json'),
  defaults: { entries: {} },
  normalize(raw) {
    const entries: Record<string, CachedRemoteAutoIconEntry> = {};
    const source = (raw as { entries?: unknown })?.entries;
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
        if (!key.includes('\n') || key.length > 4300 || !value || typeof value !== 'object') continue;
        const v = value as Record<string, unknown>;
        if (
          (v.icon === null || isProjectImage(v.icon)) &&
          typeof v.source === 'string' &&
          v.source.length <= 2048 &&
          typeof v.kind === 'string' &&
          VALID_KINDS.has(v.kind) &&
          typeof v.candidate === 'boolean' &&
          typeof v.checkedAt === 'number' &&
          Number.isFinite(v.checkedAt)
        ) {
          entries[key] = {
            icon: v.icon,
            source: v.source,
            kind: v.kind as CachedRemoteAutoIconEntry['kind'],
            candidate: v.candidate,
            checkedAt: v.checkedAt,
          };
        }
      }
    }
    return { entries: pruneRemoteAutoIconEntries(entries) };
  },
  scopeKey: activeOwnerScopeKey,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  maxBytes: 2 * 1024 * 1024,
  log: createLogger('remote-project-auto-icons'),
  label: 'remote-project-auto-icons',
});

export const projectIconCache = createProjectIconCache({
  localBlob: async (url) => {
    await fsp.access(resolveSafe(url).absPath);
    return url;
  },
  scope: () => {
    const session = getActiveAppSession();
    const assertCurrent = captureRemoteMediaOwner();
    const db = getDbClient().drizzle;
    return {
      key: `${session.mode}:${session.dataOwnerId ?? ''}`,
      assertCurrent,
      getBlob: async (cacheKey) => {
        assertCurrent();
        return (await integrationCacheGet(cacheKey, db))?.url ?? null;
      },
      putBlob: async (cacheKey, bytes, mimeType) => {
        assertCurrent();
        return (
          await integrationCachePut(
            {
              cacheKey,
              integration: PROJECT_ICON_CACHE,
              buffer: bytes,
              mimeType,
              assertStillValid: assertCurrent,
            },
            db,
          )
        ).url;
      },
      readAutoEntry: (entryKey) => {
        assertCurrent();
        remoteAutoStore.invalidateIfChanged();
        return remoteAutoStore.read().entries[entryKey] ?? null;
      },
      writeAutoEntry: async (entryKey, entry) => {
        await remoteAutoStore.updateAtomic((current) => {
          assertCurrent();
          return {
            entries: pruneRemoteAutoIconEntries({
              ...current.value.entries,
              [entryKey]: entry,
            }),
          };
        });
      },
    };
  },
  fetchRemoteImage: async (deviceId, projectKey, assertCurrent) => {
    const result = await remoteInvoke(
      deviceId,
      PROJECT_ICON_IMAGE_CHANNEL,
      [{ projectKey }],
      { background: true, preSend: assertCurrent, diagnosticSource: 'main' },
    );
    return result.ok ? result.result : null;
  },
  fetchRemoteAutoIcon: async (deviceId, projectKey, assertCurrent) => {
    const result = await remoteInvoke(
      deviceId,
      PROJECT_AUTO_ICON_CHANNEL,
      [{ projectKey }],
      { background: true, preSend: assertCurrent, diagnosticSource: 'main' },
    );
    return result.ok ? result.result : null;
  },
  readLocalAutoEntry: (projectKey) => readCachedLocalAutomaticProjectIcon(projectKey),
  resolveLocalAutoIcon: (projectKey) => resolveLocalAutomaticProjectIconEntry({ projectKey }),
  clearRemoteAutoEntriesForDevice: async (deviceId) => {
    const prefix = `${deviceId}\n`;
    await remoteAutoStore.updateAtomic((current) => {
      let changed = false;
      const entries: Record<string, CachedRemoteAutoIconEntry> = {};
      for (const [key, value] of Object.entries(current.value.entries)) {
        if (key.startsWith(prefix)) {
          changed = true;
          continue;
        }
        entries[key] = value;
      }
      return changed ? { entries } : current.value;
    });
  },
  clearAllRemoteAutoEntries: async () => {
    await remoteAutoStore.updateAtomic(() => ({ entries: {} }));
  },
  sniff: (bytes) => sniffMediaMime(bytes),
});
