import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import {
  activeOwnerScopeKey,
  dataOwnerStorageKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { hasLegacyOwnerNamespaceClaim } from '../ownerNamespaceMigration.js';
import { IM_LEGACY_OWNER_MARKER, readLegacyImOwnerKey } from '../legacyOwnerMarkersCore.js';
import { createLogger } from '../logger.js';
import { createOwnerScopedImSecretStore } from './ownerScopedSecretStore.js';

const log = createLogger('im/owner-scoped-storage');
function safeStorageDir(): string {
  return path.join(app.getPath('userData'), 'safe-storage');
}

function legacyOwnerMarkerPath(): string {
  return path.join(app.getPath('userData'), IM_LEGACY_OWNER_MARKER);
}

function currentVerifiedCloudOwnerKey(): string | null {
  const session = getActiveAppSession();
  if (session.mode !== 'cloud' || !session.dataOwnerId) return null;
  return dataOwnerStorageKey(session.dataOwnerId);
}

export function assertOwnerScopeSettledForWrite(expectedScopeKey: string): void {
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== expectedScopeKey) {
    throw new Error('app session owner boundary active or changed; retry the save');
  }
}

function readLegacyOwnerKey(): string | null | undefined {
  const ownerKey = readLegacyImOwnerKey(app.getPath('userData'));
  if (ownerKey === null) log.warn('invalid IM legacy owner marker; refusing legacy migration');
  return ownerKey;
}

function claimLegacyOwnership(ownerKey: string): boolean {
  const ownerId = getActiveAppSession().dataOwnerId;
  if (!ownerId || !hasLegacyOwnerNamespaceClaim(ownerId)) return false;
  const existing = readLegacyOwnerKey();
  if (existing !== undefined) return existing === ownerKey;

  const marker = legacyOwnerMarkerPath();
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ ownerKey }, null, 2), {
      encoding: 'utf-8',
      flag: 'wx',
    });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return readLegacyOwnerKey() === ownerKey;
    }
    log.warn('failed to claim IM legacy storage', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function claimLegacyImPath(legacyPath: string, scopedPath: string): boolean {
  const ownerKey = currentVerifiedCloudOwnerKey();
  if (!ownerKey) return false;
  if (!fs.existsSync(legacyPath) || !claimLegacyOwnership(ownerKey)) return false;

  try {
    fs.mkdirSync(path.dirname(scopedPath), { recursive: true });
    if (!fs.existsSync(scopedPath)) {
      fs.renameSync(legacyPath, scopedPath);
    } else if (fs.statSync(legacyPath).isDirectory()) {
      fs.cpSync(legacyPath, scopedPath, {
        recursive: true,
        force: false,
        errorOnExist: false,
      });
      fs.rmSync(legacyPath, { recursive: true, force: true });
    } else {
      fs.unlinkSync(legacyPath);
    }
    log.info('claimed legacy IM storage for cloud owner', {
      ownerKey,
      legacyPath,
      scopedPath,
    });
    return true;
  } catch (err) {
    log.warn('failed to migrate legacy IM storage', {
      ownerKey,
      legacyPath,
      scopedPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function ownerScopedImUserDataPath(...parts: string[]): string {
  return ownerScopedUserDataPath(...parts);
}

const secretStore = createOwnerScopedImSecretStore({
  userDataDir: () => app.getPath('userData'),
  ownerStorageKey: () => {
    const { dataOwnerId } = getActiveAppSession();
    return dataOwnerId ? dataOwnerStorageKey(dataOwnerId) : null;
  },
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  encrypt: value => safeStorage.encryptString(value).toString('base64'),
  decrypt: value => safeStorage.decryptString(Buffer.from(value, 'base64')),
  claimLegacy: (name, target) => claimLegacyImPath(path.join(safeStorageDir(), `${name}.enc`), target),
  legacyAbsent(name) {
    const session = getActiveAppSession();
    return session.mode !== 'cloud' || !session.dataOwnerId ||
      !hasLegacyOwnerNamespaceClaim(session.dataOwnerId) ||
      !fs.lstatSync(path.join(safeStorageDir(), `${name}.enc`), { throwIfNoEntry: false });
  },
});

export const ownerScopedImSecrets = secretStore.secrets;
export const ownerScopedImSecretRevision = secretStore.revision;
export const removeOwnerScopedImSecretStrict = secretStore.removeStrict;

export const __testing = {
  legacyOwnerMarkerPath,
  scopedSecretPath: secretStore.scopedSecretPath,
};
