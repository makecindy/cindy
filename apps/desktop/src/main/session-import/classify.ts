import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeWorkingDirForGrouping, normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import type { HiddenCategory } from './types.js';

export interface ClassifyEnv {
  homeDir: string;
  appDataDir: string | null;
  dialogueRoots: string[];
  peerEditionDirs: string[];
  ownEditionDir: string | null;
  tempRoots: string[];
  platform: NodeJS.Platform;
}

export function defaultClassifyEnv(params: {
  appDataDir: string | null;
  dialogueRoots: string[];
  peerEditionDirs?: readonly string[];
  ownEditionDir?: string | null;
}): ClassifyEnv {
  const tmp = safeRealpath(os.tmpdir());
  const tempRoots = [os.tmpdir(), tmp, '/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
    .filter((v): v is string => !!v);
  return {
    homeDir: os.homedir(),
    appDataDir: params.appDataDir,
    dialogueRoots: params.dialogueRoots,
    peerEditionDirs: [...(params.peerEditionDirs ?? [])],
    ownEditionDir: params.ownEditionDir ?? null,
    tempRoots: [...new Set(tempRoots)],
    platform: process.platform,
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

function physicalKey(p: string, platform: NodeJS.Platform): string {
  const n = (normalizeWorkingDirForStorage(p) ?? p).replace(/\\/g, '/');
  return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
}

const EDITION_DIALOGUE = /^(?:owners\/[^/]+\/)?dialogues\/[^/]/;
const MANAGED_DIALOGUE_REL = /^(?:\d{4}-\d{2}-\d{2}\/(?!\.{1,2}$)[^/]+|dialogue-recovery\/[a-f0-9]{64})$/;

function isDialoguePathOfEdition(cwd: string, editionDir: string, env: ClassifyEnv): boolean {
  if (!isInside(cwd, editionDir, env.platform)) return false;
  const root = key(editionDir, env.platform).replace(/\/+$/, '');
  return EDITION_DIALOGUE.test(key(cwd, env.platform).slice(root.length + 1));
}

export function isPeerEditionDialoguePath(cwd: string, env: ClassifyEnv): boolean {
  return env.peerEditionDirs.some((dir) => isDialoguePathOfEdition(cwd, dir, env));
}

export function isOwnEditionDialoguePath(cwd: string, env: ClassifyEnv): boolean {
  return !!env.ownEditionDir && isDialoguePathOfEdition(cwd, env.ownEditionDir, env);
}

export function isManagedDialogueRootPath(cwd: string, env: ClassifyEnv): boolean {
  const normCwd = physicalKey(cwd, env.platform);
  return env.dialogueRoots.some((root) => {
    const normRoot = physicalKey(root, env.platform).replace(/\/+$/, '');
    if (!normRoot || !normCwd.startsWith(`${normRoot}/`)) return false;
    const rel = normCwd.slice(normRoot.length + 1);
    return MANAGED_DIALOGUE_REL.test(rel);
  });
}

export function isTempPath(cwd: string, env: ClassifyEnv): boolean {
  return env.tempRoots.some((root) => isInside(cwd, root, env.platform));
}

export function hiddenCategoryFor(cwd: string | null, env: ClassifyEnv): HiddenCategory | null {
  if (!cwd) return null;
  if (isPeerEditionDialoguePath(cwd, env)) return null;
  if (env.peerEditionDirs.some((dir) => isInside(cwd, dir, env.platform))) return 'cindy';
  if (isCindyAppDataPath(cwd, env)) return 'cindy';
  if (isTempPath(cwd, env)) return 'temp';
  return null;
}

export function isCodexDatedChatDir(cwd: string, env: ClassifyEnv): boolean {
  const root = path.join(env.homeDir, 'Documents', 'Codex');
  if (!isInside(cwd, root, env.platform)) return false;
  const rel = key(cwd, env.platform).slice(key(root, env.platform).length + 1);
  return /^\d{4}-\d{2}-\d{2}(\/|$)/.test(rel);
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
  worktreeRoot: string | null = null,
): GroupInfo {
  if (!cwd || sourceDialogue || isCodexDatedChatDir(cwd, env)) {
    return { groupKey: 'dialogue', groupName: '', groupPath: null, dialogue: true };
  }
  const root = worktreeRoot ?? cwd;
  const normalized = normalizeWorkingDirForGrouping(root) ?? root;
  const shown = displayPath(normalized, env.homeDir);
  return {
    groupKey: key(normalized, env.platform),
    groupName: shown === '~' ? '~' : path.basename(normalized.replace(/\\/g, '/')),
    groupPath: shown,
    dialogue: false,
  };
}
