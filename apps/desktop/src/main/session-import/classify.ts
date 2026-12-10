import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeWorkingDirForGrouping, normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import type { HiddenCategory } from './types.js';

export const MAX_GIT_WORKTREE_WALK_DEPTH = 12;

const WINDOWS_EXTENDED_UNC_RE = /^(?:\\\\\?\\|\/\/\?\/)unc[\\/]([^\\/]+)(?:[\\/]([^\\/]+))?(?:[\\/](.*))?$/i;
const WINDOWS_STANDARD_UNC_RE = /^(?:\\\\|\/\/)(?![.?][\\/])([^\\/]+)(?:[\\/]([^\\/]+))?(?:[\\/](.*))?$/;

export interface WindowsUncPath {
  host: string;
  share: string | null;
  hasSubPath: boolean;
}

export function platformPath(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

export function parseWindowsUncPath(rawPath: string): WindowsUncPath | null {
  const match = WINDOWS_EXTENDED_UNC_RE.exec(rawPath) ?? WINDOWS_STANDARD_UNC_RE.exec(rawPath);
  if (!match) return null;
  const host = match[1] ?? '';
  if (!host) return null;
  const share = match[2] || null;
  const rest = match[3] ?? '';
  const hasSubPath = share !== null && /[^\\/]/.test(rest);
  return { host, share, hasSubPath };
}

export function parentDirectoryForGitSearch(dir: string, platform: NodeJS.Platform): string | null {
  if (platform === 'win32') {
    const unc = parseWindowsUncPath(dir);
    if (unc) {
      if (!unc.share || !unc.hasSubPath) return null;
      const parent = path.win32.dirname(dir);
      if (parent === dir) return null;
      const parentUnc = parseWindowsUncPath(parent);
      return parentUnc?.share ? parent : null;
    }
  }
  const pathApi = platformPath(platform);
  const parent = pathApi.dirname(dir);
  return parent === dir ? null : parent;
}

const WINDOWS_EXTENDED_UNC_PREFIX_RE = /^(?:\\\\\?\\|\/\/\?\/)unc[\\/]/i;
const WINDOWS_EXTENDED_DRIVE_PREFIX_RE = /^(?:\\\\\?\\|\/\/\?\/)([A-Za-z]:[\\/])/;

function stripExtendedPrefix(p: string): string {
  if (WINDOWS_EXTENDED_UNC_PREFIX_RE.test(p)) return p.replace(WINDOWS_EXTENDED_UNC_PREFIX_RE, '\\\\');
  if (WINDOWS_EXTENDED_DRIVE_PREFIX_RE.test(p)) return p.replace(WINDOWS_EXTENDED_DRIVE_PREFIX_RE, '$1');
  return p;
}

export function parseGitWorktreeRoot(gitFile: string, dir: string, platform: NodeJS.Platform): string | null {
  const match = gitFile.match(/^gitdir:\s*(.+)$/m);
  const gitdir = match?.[1]?.trim();
  if (!gitdir) return null;
  const pathApi = platformPath(platform);
  const abs = pathApi.isAbsolute(gitdir) ? gitdir : pathApi.resolve(dir, gitdir);
  const cleaned = platform === 'win32' ? stripExtendedPrefix(abs) : abs;
  const worktree = cleaned.replace(/\\/g, '/').match(/^(.*)\/\.git\/worktrees\/[^/]+\/?$/);
  return worktree?.[1] ?? null;
}

export function probePathKey(p: string, platform: NodeJS.Platform): string {
  const prepared = platform === 'win32' ? stripExtendedPrefix(p) : p;
  const normalized = normalizeWorkingDirForStorage(prepared) ?? prepared;
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

export interface ClassifyEnv {
  homeDir: string;
  appDataDir: string | null;
  dialogueRoots: string[];
  tempRoots: string[];
  platform: NodeJS.Platform;
  exists: (p: string) => boolean;
  readFile: (p: string) => string | null;
}

export function defaultClassifyEnv(params: { appDataDir: string | null; dialogueRoots: string[] }): ClassifyEnv {
  const tmp = safeRealpath(os.tmpdir());
  const tempRoots = [os.tmpdir(), tmp, '/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
    .filter((v): v is string => !!v);
  return {
    homeDir: os.homedir(),
    appDataDir: params.appDataDir,
    dialogueRoots: params.dialogueRoots,
    tempRoots: [...new Set(tempRoots)],
    platform: process.platform,
    exists: (p) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch {
        return false;
      }
    },
    readFile: (p) => {
      try {
        return fs.readFileSync(p, 'utf-8');
      } catch {
        return null;
      }
    },
  };
}

function safeRealpath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function key(p: string, platform: NodeJS.Platform): string {
  const n = normalizeWorkingDirForGrouping(p) ?? p;
  return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
}

function isInside(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const c = key(child, platform);
  const p = key(parent, platform).replace(/\/+$/, '');
  return c === p || c.startsWith(`${p}/`);
}

export function isCindyAppDataPath(cwd: string, env: ClassifyEnv): boolean {
  if (env.dialogueRoots.some((root) => isInside(cwd, root, env.platform))) return true;
  if (!env.appDataDir) return false;
  if (!isInside(cwd, env.appDataDir, env.platform)) return false;
  const rel = key(cwd, env.platform).slice(key(env.appDataDir, env.platform).replace(/\/+$/, '').length + 1);
  const top = rel.split('/')[0] ?? '';
  return top.startsWith('cindy') || top.startsWith('xdt');
}

export function isTempPath(cwd: string, env: ClassifyEnv): boolean {
  return env.tempRoots.some((root) => isInside(cwd, root, env.platform));
}

export function hiddenCategoryFor(cwd: string | null, env: ClassifyEnv): HiddenCategory | null {
  if (!cwd) return null;
  if (isCindyAppDataPath(cwd, env)) return 'cindy';
  if (isTempPath(cwd, env)) return 'temp';
  return null;
}

export function isCodexDatedChatDir(cwd: string, env: ClassifyEnv): boolean {
  const root = platformPath(env.platform).join(env.homeDir, 'Documents', 'Codex');
  if (!isInside(cwd, root, env.platform)) return false;
  const rel = key(cwd, env.platform).slice(key(root, env.platform).length + 1);
  return /^\d{4}-\d{2}-\d{2}(\/|$)/.test(rel);
}

export function createWorktreeResolver(env: ClassifyEnv): (cwd: string) => string | null {
  const cache = new Map<string, string | null>();
  const pathApi = platformPath(env.platform);
  return (cwd: string) => {
    const k = probePathKey(cwd, env.platform);
    if (cache.has(k)) return cache.get(k) ?? null;
    if (env.platform === 'win32') {
      const unc = parseWindowsUncPath(cwd);
      if (unc && !unc.share) {
        cache.set(k, null);
        return null;
      }
    }
    let found: string | null = null;
    let dir = cwd;
    for (let i = 0; i < MAX_GIT_WORKTREE_WALK_DEPTH; i += 1) {
      const gitPath = pathApi.join(dir, '.git');
      const gitFile = env.readFile(gitPath);
      if (gitFile !== null) {
        found = parseGitWorktreeRoot(gitFile, dir, env.platform);
        break;
      }
      if (env.exists(gitPath)) break;
      const parent = parentDirectoryForGitSearch(dir, env.platform);
      if (!parent) break;
      dir = parent;
    }
    cache.set(k, found);
    return found;
  };
}

export function displayPath(p: string, homeDir: string): string {
  const n = (normalizeWorkingDirForGrouping(p) ?? p).replace(/\\/g, '/');
  const h = (normalizeWorkingDirForGrouping(homeDir) ?? homeDir).replace(/\\/g, '/').replace(/\/+$/, '');
  if (n === h) return '~';
  if (n.startsWith(`${h}/`)) return `~${n.slice(h.length)}`;
  return n;
}

export interface GroupInfo {
  groupKey: string;
  groupName: string;
  groupPath: string | null;
  dialogue: boolean;
}

export function groupFor(
  cwd: string | null,
  sourceDialogue: boolean,
  env: ClassifyEnv,
  resolveWorktree: (cwd: string) => string | null,
): GroupInfo {
  if (!cwd || sourceDialogue || isCodexDatedChatDir(cwd, env)) {
    return { groupKey: 'dialogue', groupName: '', groupPath: null, dialogue: true };
  }
  const root = resolveWorktree(cwd) ?? cwd;
  const normalized = normalizeWorkingDirForGrouping(root) ?? root;
  const shown = displayPath(normalized, env.homeDir);
  return {
    groupKey: key(normalized, env.platform),
    groupName: shown === '~' ? '~' : path.basename(normalized.replace(/\\/g, '/')),
    groupPath: shown,
    dialogue: false,
  };
}
