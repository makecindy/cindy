import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DbClient } from '../localDb/client/DbClient.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../profile/profileRegistryModel.js';
import { resolveApprovedUserDataRoot } from '../utils/approvedUserDataRoot.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { pinDirectory, replacePinnedSibling } from '../utils/pinnedDirectory.js';

export const TOKEN_GRANTS_FILE = 'product-token-grants-v1.json';

export function resolveRevocationDbOwner(
  currentUserId: string | null,
  localMode: boolean,
  boundaryPending: boolean,
): string | null {
  if (boundaryPending || (localMode && currentUserId !== null)) {
    throw new Error('Statistics account changed');
  }
  return localMode ? LOCAL_PROFILE_DATA_OWNER_ID : currentUserId;
}

export function clearTokenGrants(file: string, check: () => void = () => {}): void {
  check();
  if (readAtomicFileSync(file) === null) return;
  check();
  atomicWriteFileSync(file, '{}', { beforeWrite: check });
}

export interface PinnedProfile {
  root: string;
  identity: string;
}

export function captureProfileDirectory(root: string): PinnedProfile {
  const resolution = resolveApprovedUserDataRoot(root);
  if (resolution.status === 'invalidated' || resolution.status === 'missing') {
    throwIpcError('PRECONDITION_FAILED', 'Profile directory is unavailable');
  }
  const stat = resolution.status === 'approved'
    ? resolution.physicalStat
    : fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || !stat.ino) throwIpcError('PRECONDITION_FAILED', 'Profile directory is unavailable');
  return { root, identity: `${stat.dev}:${stat.ino}` };
}

export function clearPinnedTokenGrants(profile: PinnedProfile, check: () => void): void {
  check();
  const pinned = pinDirectory(profile.root, profile.root);
  try {
    const assertSameProfile = () => {
      check();
      if (`${pinned.stat.dev}:${pinned.stat.ino}` !== profile.identity) {
        throwIpcError('PRECONDITION_FAILED', 'Profile directory changed');
      }
    };
    assertSameProfile();
    const destination = path.join(pinned.path, TOKEN_GRANTS_FILE);
    if (readAtomicFileSync(destination, { repair: false }) === null) return;
    publishEmptyGrants(destination, assertSameProfile);
  } finally { pinned.close(); }
}

function publishEmptyGrants(destination: string, assertSameProfile: () => void): void {
  const tmp = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    created = true;
    let file: fs.BigIntStats;
    try {
      fs.writeFileSync(fd, '{}');
      file = fs.fstatSync(fd, { bigint: true });
    } finally { fs.closeSync(fd); }
    const entry = fs.lstatSync(tmp, { bigint: true });
    if (!entry.isFile() || entry.nlink !== 1n || !entry.ino || entry.dev !== file.dev || entry.ino !== file.ino) {
      throwIpcError('PRECONDITION_FAILED', 'Grant file changed before publication');
    }
    assertSameProfile();
    replacePinnedSibling(tmp, destination, file.ino, true);
    created = false;
  } finally {
    if (created) fs.rmSync(tmp, { force: true });
  }
}

export async function deleteTokenReportingWindow(db: Pick<DbClient, 'exec'>, check?: () => void): Promise<void> {
  check?.();
  await db.exec('DELETE FROM token_reporting_window WHERE id=1', [], check);
  check?.();
  await db.exec(`DELETE FROM token_reporting_first_day WHERE generation NOT IN
        (SELECT generation FROM token_reporting_window)`, [], check);
}
