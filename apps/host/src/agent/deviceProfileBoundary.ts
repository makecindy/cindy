import { realpath } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { stripWinNamespace } from '@cindy/file-browser-core';
import { legacyBrandUserDataDirNames } from '@cindy/maker-shared/brand-identity';
import { dataOwnerStorageKey, getActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { resolveOfficialUserDataDirs } from '../../../desktop/src/main/devCliFlags.js';
import { getAppDataDir, getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { resolveHostAppDataDir } from '../profile-path.mjs';

export const DEVICE_PROFILE_BOUNDARY_NOTES = {
  profiles: 'Every known Cindy profile directory on this machine is protected together (current profile, official Desktop profiles, attached client profiles, legacy brand profiles, and both Host regions), including targets that do not exist yet.',
  workspaces: 'Inside any Cindy profile directory, only Cindy workspace layouts (dialogues/<date>/<task>, bots/<bot>/workspace, bot-groups/<group>/files, im-working-dir/<name>, chat-workspaces/<name>, task-copies/project-<id>) are eligible, and anything under owners/ must belong to the active account.',
};

const ATTACHED_CLIENT_DATA_PARENT = 'CindyClient';
const PROFILE_WORKSPACE = /^(?:dialogues\/[^/]+\/[^/]+|bots\/[^/]+\/workspace|bot-groups\/[^/]+\/files|(?:im-working-dir|chat-workspaces)\/[^/]+|task-copies\/project-[^/]+)(?:\/|$)/;
export const SYSTEM_ALIASES = process.platform === 'darwin' ? ['/System/Volumes', '/.nofollow', '/.resolve', '/.vol'] : [];
export const OWN_SHARE = process.platform === 'win32' ? new RegExp(`^\\\\\\\\(localhost|127\\.[\\d.]+|${hostname()}(\\.[^\\\\]+)?|[^\\\\]+\\.ipv6-literal\\.net)\\\\`, 'i') : null;

function pathApiForPlatform(platform: NodeJS.Platform) {
  return platform === 'win32' ? path.win32 : platform === process.platform ? path : path.posix;
}

function canonicalPathForPlatform(file: string, platform: NodeJS.Platform = process.platform): string {
  const api = pathApiForPlatform(platform);
  return api.resolve(platform === 'win32' ? stripWinNamespace(file) : file);
}

export function foldProfilePathForPlatform(file: string, platform: NodeJS.Platform): string {
  if (platform !== 'darwin' && platform !== 'win32') return file;
  const folded = file.normalize('NFC').replace(/\p{DI}/gu, '').toUpperCase().toLowerCase();
  return platform === 'win32' ? folded.replace(/(?<=..):[^\\]*|[. ]+(?=\\|$)/g, '') : folded;
}

export function foldProfilePath(file: string): string {
  return foldProfilePathForPlatform(file, process.platform);
}

function pathPrefixForPlatform(file: string, platform: NodeJS.Platform): string {
  const sep = platform === 'win32' ? path.win32.sep : path.posix.sep;
  const folded = foldProfilePathForPlatform(canonicalPathForPlatform(file, platform), platform);
  return folded.endsWith(sep) ? folded : folded + sep;
}

export function matchInsidePaths(
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): (file: string) => boolean {
  const prefixes = roots.filter(Boolean).map(root => pathPrefixForPlatform(root, platform));
  return file => {
    if (!file) return false;
    const target = pathPrefixForPlatform(file, platform);
    return prefixes.some(prefix => target.startsWith(prefix));
  };
}

export function isInsideProfilePath(
  root: string,
  file: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!root || !file) return false;
  return matchInsidePaths([root], platform)(file);
}

export async function resolveRealTarget(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch (error) {
    const parent = path.dirname(file);
    const { code } = error as NodeJS.ErrnoException;
    if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === file) throw error;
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
  const { APPDATA, XDG_CONFIG_HOME, CINDY_HOST_APP_DATA_DIR } = process.env;
  if (CINDY_HOST_APP_DATA_DIR) dirs.push(CINDY_HOST_APP_DATA_DIR);
  if (APPDATA) dirs.push(APPDATA);
  if (process.platform === 'linux' && XDG_CONFIG_HOME) dirs.push(XDG_CONFIG_HOME);
  const home = homedir();
  if (home) {
    const standard = process.platform === 'darwin'
      ? ['Library', 'Application Support']
      : process.platform === 'win32'
        ? ['AppData', 'Roaming']
        : ['.config'];
    dirs.push(path.join(home, ...standard));
  }
  return dirs.filter(dir => path.isAbsolute(dir));
}

export function listKnownProfileDirs(profileDir?: string): string[] {
  const raw: string[] = [];
  if (profileDir) raw.push(profileDir);
  try {
    raw.push(getUserDataDir());
  } catch {
  }
  const extraNames = [
    ...legacyBrandUserDataDirNames(),
    ATTACHED_CLIENT_DATA_PARENT,
    path.join('CindyHost', 'cn'),
    path.join('CindyHost', 'global'),
  ];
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
    const resolved = canonicalPathForPlatform(dir);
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
        if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return canonicalPathForPlatform(dir);
        throw error;
      }
    }),
  );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of resolved) {
    const normalized = canonicalPathForPlatform(dir);
    const key = foldProfilePath(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export function relativePartsBelowProfile(
  profile: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  const api = pathApiForPlatform(platform);
  const foldedProfile = foldProfilePathForPlatform(canonicalPathForPlatform(profile, platform), platform);
  const foldedTarget = foldProfilePathForPlatform(canonicalPathForPlatform(target, platform), platform);
  if (foldedTarget === foldedProfile || !isInsideProfilePath(foldedProfile, foldedTarget, platform)) return null;
  const rel = api.relative(foldedProfile, foldedTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel)) return null;
  return rel.split(api.sep);
}

export function placeInProfile(
  profile: string,
  target: string,
  ownerId: string | null = getActiveAppSession().dataOwnerId,
  platform: NodeJS.Platform = process.platform,
): { shared: boolean; parts: string[] } {
  const parts = relativePartsBelowProfile(profile, target, platform);
  if (!parts) return { shared: false, parts: [] };
  if (parts[0] !== 'owners') return { shared: true, parts };
  if (!ownerId) return { shared: false, parts: [] };
  const ownerKey = foldProfilePathForPlatform(dataOwnerStorageKey(ownerId), platform);
  return { shared: false, parts: parts[1] === ownerKey ? parts.slice(2) : [] };
}

export function isProfileWorkspaceDir(
  profile: string,
  dir: string,
  ownerId: string | null = getActiveAppSession().dataOwnerId,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return PROFILE_WORKSPACE.test(placeInProfile(profile, dir, ownerId, platform).parts.join('/'));
}

export function storedAncestors(file: string): string[] {
  const found: string[] = [];
  for (let dir = file; ; dir = path.dirname(dir)) {
    const stored = normalizeWorkingDirForStorage(dir);
    if (stored) found.push(stored);
    if (path.dirname(dir) === dir) return found;
  }
}
