import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { stripWinNamespace } from '@cindy/file-browser-core';
import { legacyBrandUserDataDirNames } from '@cindy/maker-shared/brand-identity';
import { dataOwnerStorageKey, getActiveAppSession } from '../appSessionState.js';
import { resolveOfficialUserDataDirs } from '../devCliFlags.js';
import { getAppDataDir, getUserDataDir } from '../userDataPath.js';
import { ATTACHED_CLIENT_DATA_PARENT, resolveBusinessUserDataDir } from '../attachedClientDataCore.js';

const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';
const PROFILE_WORKSPACE = /^(?:dialogues\/[^/]+\/[^/]+|bots\/[^/]+\/workspace|bot-groups\/[^/]+\/files|(?:im-working-dir|chat-workspaces)\/[^/]+|task-copies\/project-[^/]+)(?:\/|$)/;
const TASK_FILE = /^(?:cc-agent\/(?:images|shared-media)|hook-attachments|im-attachments\/[^/]+\/sessions)\/([^/]+)\/./;

function canonicalPath(file: string): string {
  return path.resolve(process.platform === 'win32' ? stripWinNamespace(file) : file);
}

export function foldProfilePath(file: string): string {
  if (!CASE_INSENSITIVE) return file;
  const folded = file.normalize('NFC').replace(/\p{DI}/gu, '').toUpperCase().toLowerCase();
  return process.platform === 'win32' ? folded.replace(/(?<=..):[^\\]*|[. ]+(?=\\|$)/g, '') : folded;
}

function pathPrefix(file: string): string {
  const folded = foldProfilePath(canonicalPath(file));
  return folded.endsWith(path.sep) ? folded : folded + path.sep;
}

export function matchInsidePaths(roots: readonly string[]): (file: string) => boolean {
  const prefixes = roots.map(pathPrefix);
  return file => {
    const target = pathPrefix(file);
    return prefixes.some(prefix => target.startsWith(prefix));
  };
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

function readConfigured(read: () => string): string[] {
  try {
    return [read()];
  } catch {
    return [];
  }
}

function appDataDirs(home: string): string[] {
  const { APPDATA, XDG_CONFIG_HOME, CINDY_HOST_APP_DATA_DIR } = process.env;
  const standard = process.platform === 'darwin' ? ['Library', 'Application Support']
    : process.platform === 'win32' ? ['AppData', 'Roaming'] : ['.config'];
  return [
    ...readConfigured(getAppDataDir), CINDY_HOST_APP_DATA_DIR, APPDATA,
    ...(process.platform === 'linux' ? [XDG_CONFIG_HOME] : []), path.join(home, ...standard),
  ].filter((dir): dir is string => !!dir && path.isAbsolute(dir));
}

export async function resolveKnownProfileDirs(): Promise<string[]> {
  const home = homedir();
  const names = [...legacyBrandUserDataDirNames(), ATTACHED_CLIENT_DATA_PARENT, path.join('CindyHost', 'cn'), path.join('CindyHost', 'global')];
  const dirs = [
    ...readConfigured(getUserDataDir), ...readConfigured(() => resolveBusinessUserDataDir(getUserDataDir())),
    ...appDataDirs(home).flatMap(apps => [...resolveOfficialUserDataDirs(apps), ...names.map(name => path.join(apps, name))]),
    ...['cn', 'global'].map(region => path.join(home, '.cindy-host-unattended', region, 'profile')),
  ].map(canonicalPath);
  const real = await Promise.all([...new Set(dirs)].map(dir => resolveRealTarget(dir).catch(() => dir)));
  return [...new Map(real.map(dir => [foldProfilePath(dir), dir])).values()];
}

function placeInProfile(profile: string, file: string): string {
  if (!matchInsidePaths([profile])(file)) return '';
  const parts = path.relative(foldProfilePath(profile), foldProfilePath(file)).split(path.sep);
  if (parts[0] !== 'owners') return parts.join('/');
  const ownerId = getActiveAppSession().dataOwnerId;
  return ownerId && parts[1] === foldProfilePath(dataOwnerStorageKey(ownerId)) ? parts.slice(2).join('/') : '';
}

export function isProfileWorkspaceDir(profile: string, dir: string): boolean {
  return PROFILE_WORKSPACE.test(placeInProfile(profile, dir));
}

export function isProfileTaskFile(profile: string, file: string, sessionId: string): boolean {
  return TASK_FILE.exec(placeInProfile(profile, file))?.[1] === foldProfilePath(sessionId);
}
