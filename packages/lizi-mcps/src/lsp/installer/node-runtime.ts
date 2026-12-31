import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { LspMcpError } from '../errors.js';

export interface ResolveNodeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  fallbackDirs?: readonly string[];
  isExecutable?: (file: string) => Promise<boolean>;
}

const MAX_NVM_VERSIONS = 6;

function pathModuleFor(platform: NodeJS.Platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function nodeBinaryName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'node.exe' : 'node';
}

function findPathKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (Object.prototype.hasOwnProperty.call(env, 'PATH')) return 'PATH';
  if (platform === 'win32') {
    const matched = Object.keys(env).find((key) => key.toLowerCase() === 'path');
    if (matched) return matched;
  } else if (Object.prototype.hasOwnProperty.call(env, 'Path')) {
    return 'Path';
  }
  return 'PATH';
}

function splitPathEntries(pathValue: string, platform: NodeJS.Platform): string[] {
  const delimiter = platform === 'win32' ? ';' : ':';
  return pathValue
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

async function defaultIsExecutable(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    if (!(await fs.stat(file)).isFile()) return false;
    if (platform !== 'win32') await fs.access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutableInDirs(
  dirs: Iterable<string>,
  binary: string,
  platform: NodeJS.Platform,
  isExecutable: (file: string) => Promise<boolean>,
): Promise<string | null> {
  const pathApi = pathModuleFor(platform);
  for (const rawDir of dirs) {
    const directory = rawDir.trim().replace(/^"|"$/g, '');
    if (!directory || !pathApi.isAbsolute(directory)) continue;
    const candidate = pathApi.join(directory, binary);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

function parseSemverTuple(name: string): [number, number, number] {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name);
  return match ? [Number(match[1]) || 0, Number(match[2]) || 0, Number(match[3]) || 0] : [0, 0, 0];
}

async function defaultFallbackNodeDirs(
  platform: NodeJS.Platform,
  homeDir: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  if (platform === 'win32') {
    const dirs: string[] = [];
    if (env.NVM_SYMLINK) dirs.push(env.NVM_SYMLINK);
    if (env.VOLTA_HOME) dirs.push(path.win32.join(env.VOLTA_HOME, 'bin'));
    else if (homeDir) dirs.push(path.win32.join(homeDir, '.volta', 'bin'));
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
      if (base) dirs.push(path.win32.join(base, 'nodejs'));
    }
    if (env.LOCALAPPDATA) dirs.push(path.win32.join(env.LOCALAPPDATA, 'Programs', 'nodejs'));
    if (homeDir) dirs.push(path.win32.join(homeDir, 'scoop', 'shims'));
    return dirs;
  }

  const dirs = ['/opt/homebrew/bin', '/usr/local/bin'];
  if (!homeDir) return dirs;
  dirs.push(
    path.posix.join(homeDir, '.volta', 'bin'),
    path.posix.join(homeDir, '.fnm', 'current', 'bin'),
    path.posix.join(homeDir, '.asdf', 'shims'),
    path.posix.join(homeDir, '.local', 'share', 'mise', 'shims'),
    path.posix.join(homeDir, '.mise', 'shims'),
    path.posix.join(homeDir, '.nvm', 'current', 'bin'),
  );
  const nvmRoot = path.posix.join(homeDir, '.nvm', 'versions', 'node');
  try {
    const entries = await fs.readdir(nvmRoot);
    entries.sort((a, b) => {
      const ta = parseSemverTuple(a);
      const tb = parseSemverTuple(b);
      return (tb[0] - ta[0]) || (tb[1] - ta[1]) || (tb[2] - ta[2]);
    });
    for (const version of entries.slice(0, MAX_NVM_VERSIONS)) {
      dirs.push(path.posix.join(nvmRoot, version, 'bin'));
    }
  } catch {
  }
  return dirs;
}

export async function resolveNodeExecutable(options?: ResolveNodeOptions): Promise<string | null> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const binary = nodeBinaryName(platform);
  const isExecutable = options?.isExecutable ?? ((file) => defaultIsExecutable(file, platform));

  const pathKey = findPathKey(env, platform);
  const fromPath = await findExecutableInDirs(
    splitPathEntries(env[pathKey] ?? '', platform),
    binary,
    platform,
    isExecutable,
  );
  if (fromPath) return fromPath;

  const homeDir = options?.homeDir ?? env.HOME ?? env.USERPROFILE ?? os.homedir();
  const fallbackDirs = options?.fallbackDirs ?? await defaultFallbackNodeDirs(platform, homeDir, env);
  return findExecutableInDirs(fallbackDirs, binary, platform, isExecutable);
}

export async function requireNodeExecutable(options?: ResolveNodeOptions): Promise<string> {
  const nodeExecutable = await resolveNodeExecutable(options);
  if (!nodeExecutable) {
    throw new LspMcpError(
      'LSP_NOT_READY',
      'Node.js executable not found. Please install Node.js to use the TypeScript language server.',
    );
  }
  return nodeExecutable;
}

function normalizeDirEntry(dir: string, platform: NodeJS.Platform): string {
  const trimmed = dir.replace(/[\\/]+$/, '');
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function buildNodeChildEnv(
  nodeExecutable: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue;
    env[key] = value;
  }

  const pathApi = pathModuleFor(platform);
  const pathKey = findPathKey(env, platform);
  const currentPath = env[pathKey] ?? '';
  const nodeDir = pathApi.dirname(nodeExecutable);
  const normalizedNodeDir = normalizeDirEntry(nodeDir, platform);
  const hasNodeDir = splitPathEntries(currentPath, platform).some(
    (entry) => normalizeDirEntry(entry, platform) === normalizedNodeDir,
  );
  if (!hasNodeDir) {
    env[pathKey] = currentPath ? `${currentPath}${pathApi.delimiter}${nodeDir}` : nodeDir;
  }
  return env;
}
