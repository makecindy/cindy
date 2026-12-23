import { eq, isNull } from 'drizzle-orm';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { isBotVisibleRemotely } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { companionHomes } from '../../../desktop/src/main/companion-cloud/homes.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { CompanionProfileSyncOptions } from './companion-local.js';
import type { CompanionProfileSyncResult } from './companion-runtime.js';

const TEAMMATE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_DISPLAY_NAME_LENGTH = 200;

export interface HostTeammatesControlPorts {
  updateProfile(
    input: Record<string, unknown>,
    expectedVersion?: number,
    assertExternal?: () => void,
    options?: { skipImmediateCloudSync?: boolean },
  ): Promise<{ id: string; currentVersion: number }>;
  syncCloudProfile(botId: string, options?: CompanionProfileSyncOptions): Promise<CompanionProfileSyncResult>;
  isShadowed(botId: string): boolean;
  isLocalOnly(botId: string): boolean;
  invalidateEntry(): void;
  publishProfileChanged(botId: string): void;
  cloudSnapshot?(): ReturnType<typeof companionHomes.snapshot>;
}

export interface HostTeammatesControlScope {
  assertWritable(): void;
}

function requireTeammateId(raw: unknown): string {
  if (typeof raw !== 'string' || !TEAMMATE_ID_PATTERN.test(raw)) {
    throwIpcError('INVALID_PARAMS', 'Invalid teammateId');
  }
  return raw;
}

function requireDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throwIpcError('INVALID_PARAMS', 'Invalid display name');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
    throwIpcError('INVALID_PARAMS', 'Display name must be 1-200 characters');
  }
  return trimmed;
}

export function createHostTeammatesControl(ports: HostTeammatesControlPorts) {
  function captureDb() {
    const scope = activeOwnerScopeKey();
    const snapshot = getCurrentDbClientSnapshot();
    if (!scope || !snapshot || isAppSessionBoundaryPending()) {
      throwIpcError('PRECONDITION_FAILED', 'Companion owner unavailable');
    }
    const assertCurrent = () => {
      if (
        isAppSessionBoundaryPending()
        || getCurrentDbClientSnapshot() !== snapshot
        || activeOwnerScopeKey() !== scope
      ) {
        throwIpcError('OWNER_CHANGED', 'Account changed');
      }
    };
    return { client: snapshot.client, assertCurrent };
  }

  const readSnapshot = () => (ports.cloudSnapshot ?? (() => companionHomes.snapshot()))();

  return async function handleTeammatesControl(
    body: Record<string, unknown>,
    scope: HostTeammatesControlScope,
  ): Promise<Record<string, unknown>> {
    const action = typeof body.action === 'string' ? body.action : '';

    if (action === 'list') {
      const db = captureDb();
      const rows = await db.client.drizzle
        .select()
        .from(botProfiles)
        .where(isNull(botProfiles.hiddenAt));
      db.assertCurrent();
      const snapshot = readSnapshot();
      const actorByBotId = new Map(snapshot.actors.map(actor => [actor.externalId, actor]));
      const teammates = rows
        .filter(row => isBotVisibleRemotely(row))
        .sort(
          (left, right) =>
            Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt))
            || (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0)
            || right.updatedAt - left.updatedAt
            || left.id.localeCompare(right.id),
        )
        .map(row => {
          const actor = actorByBotId.get(row.id);
          const shadowed = ports.isShadowed(row.id);
          const localOnly = ports.isLocalOnly(row.id);
          const isHomeHere = Boolean(
            snapshot.enabled
              && snapshot.selfDeviceId
              && actor
              && actor.homeDeviceId === snapshot.selfDeviceId
              && !shadowed,
          );
          const cloudName = actor?.name ?? null;
          return {
            id: row.id,
            name: row.displayName,
            cloudName,
            status: row.status,
            version: row.currentVersion,
            homeDeviceId: actor?.homeDeviceId ?? null,
            isHomeHere,
            localOnly,
            shadowed,
            nameDrift: Boolean(
              isHomeHere
                && !localOnly
                && row.status === 'active'
                && cloudName !== null
                && cloudName !== row.displayName,
            ),
          };
        });
      return {
        ok: true,
        action: 'list',
        cloudEnabled: snapshot.enabled,
        selfDeviceId: snapshot.selfDeviceId,
        teammates,
      };
    }

    if (action === 'rename') {
      scope.assertWritable();
      const teammateId = requireTeammateId(body.teammateId);
      const nextName = requireDisplayName(body.name);
      const db = captureDb();
      const [row] = await db.client.drizzle
        .select()
        .from(botProfiles)
        .where(eq(botProfiles.id, teammateId))
        .limit(1);
      db.assertCurrent();
      scope.assertWritable();
      if (!row || !isBotVisibleRemotely(row)) {
        throwIpcError('NOT_FOUND', 'Buddy unavailable');
      }
      if (ports.isShadowed(teammateId)) {
        throwIpcError('PRECONDITION_FAILED', 'Buddy home is on another computer');
      }
      const previousName = row.displayName;
      let version = row.currentVersion;
      let localUpdated = false;
      if (row.displayName !== nextName) {
        const updated = await ports.updateProfile(
          { id: teammateId, name: nextName },
          row.currentVersion,
          () => {
            db.assertCurrent();
            scope.assertWritable();
          },
          { skipImmediateCloudSync: true },
        );
        version = updated.currentVersion;
        localUpdated = true;
      } else {
        ports.invalidateEntry();
        ports.publishProfileChanged(teammateId);
      }
      const syncResult = await ports.syncCloudProfile(teammateId, { preserveCloudAvatar: true });
      ports.invalidateEntry();
      return {
        ok: true,
        action: 'rename',
        id: teammateId,
        previousName,
        name: nextName,
        version,
        localUpdated,
        cloudSynced: syncResult.synced,
        ...(syncResult.synced
          ? {
              cloudName: syncResult.name,
              avatar: syncResult.avatar,
              avatarSource: syncResult.avatarSource,
            }
          : { cloudSyncReason: syncResult.reason }),
      };
    }

    if (action === 'sync') {
      scope.assertWritable();
      const teammateId = requireTeammateId(body.teammateId);
      const nameOnly = body.nameOnly === true;
      const db = captureDb();
      const [row] = await db.client.drizzle
        .select()
        .from(botProfiles)
        .where(eq(botProfiles.id, teammateId))
        .limit(1);
      db.assertCurrent();
      scope.assertWritable();
      if (!row || !isBotVisibleRemotely(row)) {
        throwIpcError('NOT_FOUND', 'Buddy unavailable');
      }
      if (ports.isShadowed(teammateId)) {
        throwIpcError('PRECONDITION_FAILED', 'Buddy home is on another computer');
      }
      const syncResult = await ports.syncCloudProfile(teammateId, { preserveCloudAvatar: nameOnly });
      ports.invalidateEntry();
      return {
        ok: true,
        action: 'sync',
        id: teammateId,
        name: row.displayName,
        nameOnly,
        cloudSynced: syncResult.synced,
        ...(syncResult.synced
          ? {
              cloudName: syncResult.name,
              avatar: syncResult.avatar,
              avatarSource: syncResult.avatarSource,
            }
          : { cloudSyncReason: syncResult.reason }),
      };
    }

    throwIpcError('INVALID_PARAMS', 'Unknown teammates action');
  };
}
