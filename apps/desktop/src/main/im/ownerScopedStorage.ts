/**
 * Owner-scoped private storage for direct third-party IM integrations.
 *
 * Legacy unscoped data is claimed by the first verified cloud owner that
 * reaches it. Local mode never scans or moves legacy data.
 */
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
import { createLogger } from '../logger.js';
import { createOwnerScopedImSecretStore } from './ownerScopedSecretStore.js';

const log = createLogger('im/owner-scoped-storage');
const LEGACY_OWNER_MARKER = 'im-legacy-owner.json';
function safeStorageDir(): string {
  return path.join(app.getPath('userData'), 'safe-storage');
}

function legacyOwnerMarkerPath(): string {
  return path.join(app.getPath('userData'), LEGACY_OWNER_MARKER);
}

function currentVerifiedCloudOwnerKey(): string | null {
  const session = getActiveAppSession();
  if (session.mode !== 'cloud' || !session.dataOwnerId) return null;
  return dataOwnerStorageKey(session.dataOwnerId);
}

/**
 * 写 owner 域设置前的账号边界校验(PR #5155 review P1): 进入 handler 时快照的
 * owner scope 仍未变、且没有登出/切号 boundary 在途, 才允许把本次保存写进 owner
 * 域存储 —— boundary 在途时「当前 owner」处于 A→B 的过渡, 写入会落进登出命名空间
 * 或下一个账号; 不满足即抛错失败重试(与 botModelRouteReconciler / SUBAGENT 设置
 * 同口径: boundary 在途一律 fail-closed)。
 */
export function assertOwnerScopeSettledForWrite(expectedScopeKey: string): void {
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== expectedScopeKey) {
    throw new Error('app session owner boundary active or changed; retry the save');
  }
}

function readLegacyOwnerKey(): string | null | undefined {
  const marker = legacyOwnerMarkerPath();
  if (!fs.existsSync(marker)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf-8')) as { ownerKey?: unknown };
    return typeof parsed.ownerKey === 'string' && parsed.ownerKey ? parsed.ownerKey : null;
  } catch (err) {
    log.warn('invalid IM legacy owner marker; refusing legacy migration', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function claimLegacyOwnership(ownerKey: string): boolean {
  // The global claim is the source of truth for the first cloud owner. IM
  // storage must not create an independent claim that lets a later owner
  // reinterpret files left in the shared legacy root.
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

/**
 * Move one legacy file/directory into the current owner namespace.
 * Existing scoped data wins conflicts; non-conflicting directory entries are
 * merged before the legacy directory is removed.
 */
export function claimLegacyImPath(legacyPath: string, scopedPath: string): boolean {
  const ownerKey = currentVerifiedCloudOwnerKey();
  // Resolve the session before touching the legacy path. Local/signed-out
  // sessions must not even probe whether old account data exists.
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

/** Resolve an IM-private path under the active data owner. */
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
    // An eligible legacy file that failed to migrate can reappear on a later read.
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
