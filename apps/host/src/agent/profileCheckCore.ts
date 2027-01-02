import { lstatSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { profileRefusal, type ProfileCheck, type ProfileEntryKind } from '../../../desktop/src/main/managedProfileCheckCore.js';
import { scanSharedProfile } from './retirement-coordinator.js';

const ATTEMPTS = 3;
const SETTLE_MS = 300;

function entryKind(path: string | undefined): ProfileEntryKind {
  if (path === undefined) return 'unknown';
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return 'missing';
    if (stat.isSymbolicLink()) return 'link';
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile()) return stat.nlink > 1n ? 'hard-link' : 'file';
    return stat.isSocket() ? 'socket' : stat.isFIFO() ? 'pipe' : 'device';
  } catch { return 'unknown'; }
}

export async function checkSharedProfile(root: string, hostOwned: boolean): Promise<ProfileCheck> {
  let previous: ProfileCheck | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      await scanSharedProfile(root, hostOwned);
      return { ok: true };
    } catch (error) {
      const refused = profileRefusal(error);
      const result = { ok: false, ...refused, kind: entryKind(refused.path) } as const;
      const again = previous?.ok === false && previous.path === result.path && result.kind !== 'missing';
      if (again || attempt === ATTEMPTS) return result;
      previous = result;
      await delay(SETTLE_MS);
    }
  }
}
