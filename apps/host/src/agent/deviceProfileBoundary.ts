import { realpath } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { isPathAllowedAgainst, stripWinNamespace } from '@cindy/file-browser-core';
import { legacyBrandUserDataDirNames } from '@cindy/maker-shared/brand-identity';
import { dataOwnerStorageKey, getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { resolveOfficialUserDataDirs } from '../../../desktop/src/main/devCliFlags.js';
import { getAppDataDir, getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { resolveHostAppDataDir } from '../profile-path.mjs';

export const DEVICE_PROFILE_BOUNDARY_NOTES = {
  profiles: 'Every known Cindy profile directory on this machine is protected together (current profile, official Desktop profiles, legacy brand profiles, and both Host regions), including targets that do not exist yet.',
  workspaces: 'Inside any Cindy profile directory, only Cindy workspace layouts (dialogues/<date>/<task>, bots/<bot>/workspace, bot-groups/<group>/files, im-working-dir/<name>, chat-workspaces/<name>, task-copies/project-<id>) are eligible, and anything under owners/ must belong to the active account.',
};

const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';
const PROFILE_WORKSPACE = /^(?:dialogues\/[^/]+\/[^/]+|bots\/[^/]+\/workspace|bot-groups\/[^/]+\/files|(?:im-working-dir|chat-workspaces)\/[^/]+|task-copies\/project-[^/]+)(?:\/|$)/;
export const SYSTEM_ALIASES = process.platform === 'darwin' ? ['/System/Volumes', '/.nofollow', '/.resolve', '/.vol'] : [];
export const OWN_SHARE = process.platform === 'win32' ? new RegExp(`^\\\\\\\\(localhost|127\\.[\\d.]+|${hostname()}(\\.[^\\\\]+)?|[^\\\\]+\\.ipv6-literal\\.net)\\\\`, 'i') : null;

function canonicalPath(file: string): string {
  return path.resolve(process.platform === 'win32' ? stripWinNamespace(file) : file);
}

export function foldProfilePath(file: string): string {
  return CASE_INSENSITIVE ? file.toLowerCase() : file;
}

export function isInsideProfilePath(root: string, file: string): boolean {
  return !isPathAllowedAgainst(foldProfilePath(file), [foldProfilePath(root)]);
}

export async function resolveRealTarget(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch (error) {
    const parent = path.dirname(file);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === file) throw error;
    return path.join(await resolveRealTarget(parent), path.basename(file));
  }
}

function configuredAppDataDirs(): string[] {
  const dirs: string[] = [];
  for (const read of [
    () => getAppDataDir(),
    () => resolveHostAppDataDir(),
    () => resolveHostAppDataDir({ env: { ...process.env, CINDY_HOST_APP_DATA_DIR: '' } }),
  ]) {
    try {
      const dir = read();
      if (dir) dirs.push(dir);
    } catch {
    }
  }
  const home = homedir();
  if (home) {
    if (process.platform === 'linux') dirs.push(path.join(home, '.config'));
    else if (process.platform === 'win32') dirs.push(path.join(home, 'AppData', 'Roaming'));
  }
  return dirs;
}

export function listKnownProfileDirs(profileDir?: string): string[] {
  const raw: string[] = [];
  if (profileDir) raw.push(profileDir);
  try {
    raw.push(getUserDataDir());
  } catch {
  }
  const extraNames = [...legacyBrandUserDataDirNames(), path.join('CindyHost', 'cn'), path.join('CindyHost', 'global')];
  for (const apps of configuredAppDataDirs()) {
    raw.push(...resolveOfficialUserDataDirs(apps));
    for (const name of extraNames) raw.push(path.join(apps, name));
  }
  const home = homedir();
  if (home) {
    raw.push(
      path.join(home, '.cindy-host-unattended', 'cn', 'profile'),
      path.join(home, '.cindy-host-unattended', 'global', 'profile'),
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of raw) {
    const resolved = canonicalPath(dir);
    const key = foldProfilePath(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

export async function resolveKnownProfileDirs(profileDir?: string): Promise<string[]> {
  const resolved = await Promise.all(
    listKnownProfileDirs(profileDir).map(async dir => {
      try {
        return await resolveRealTarget(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return canonicalPath(dir);
        throw error;
      }
    }),
  );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of resolved) {
    const normalized = canonicalPath(dir);
    const key = foldProfilePath(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export function relativePartsBelowProfile(profile: string, target: string): string[] | null {
  const foldedProfile = foldProfilePath(canonicalPath(profile));
  const foldedTarget = foldProfilePath(canonicalPath(target));
  if (foldedTarget === foldedProfile || !isInsideProfilePath(foldedProfile, foldedTarget)) return null;
  const rel = path.relative(foldedProfile, foldedTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep);
}

export function placeInProfile(
  profile: string,
  target: string,
  ownerId: string | null = getActiveAppSession().dataOwnerId,
): { shared: boolean; parts: string[] } {
  const parts = relativePartsBelowProfile(profile, target);
  if (!parts) return { shared: false, parts: [] };
  if (parts[0] !== 'owners') return { shared: true, parts };
  if (!ownerId) return { shared: false, parts: [] };
  const ownerKey = foldProfilePath(dataOwnerStorageKey(ownerId));
  return { shared: false, parts: parts[1] === ownerKey ? parts.slice(2) : [] };
}

export function isProfileWorkspaceDir(
  profile: string,
  dir: string,
  ownerId: string | null = getActiveAppSession().dataOwnerId,
): boolean {
  return PROFILE_WORKSPACE.test(placeInProfile(profile, dir, ownerId).parts.join('/'));
}

export function storedAncestors(file: string): string[] {
  const found: string[] = [];
  for (let dir = file; ; dir = path.dirname(dir)) {
    const stored = normalizeWorkingDirForStorage(dir);
    if (stored) found.push(stored);
    if (path.dirname(dir) === dir) return found;
  }
}
