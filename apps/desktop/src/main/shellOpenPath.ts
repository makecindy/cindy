import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isPathAllowedAgainst, stripWinNamespace } from './filePathPolicy.js';
import { createLogger } from './logger.js';
import { resolveRealpathWithPercentFallback } from './percentEncodedPathCore.js';

import type { CindyPackageOpenResolution } from './cindy-brain/openFileInstallCore.js';
import * as cindyMediaBlobStore from './cindy-media/blobStore.desktop.js';
import { isCindyPackageFilePath } from '../shared/cindyFile';
import { stripWindowsDriveUriSlash } from '../shared/pathText';
import { isTaskEditor, type OpenPathResult, type TaskEditor } from '../shared/openPathResult';

const EDITOR_BUNDLES: Record<TaskEditor, string> = {
  vscode: 'com.microsoft.VSCode',
  cursor: 'com.todesktop.230313mzl4w4u92',
};

const execFileAsync = promisify(execFile);

export async function openTaskDirectoryInEditor(
  directory: string,
  editor: unknown,
  deps: {
    isPathAllowed(path: string): boolean;
    requestIsCurrent(): boolean;
    platform?: NodeJS.Platform;
    realpath?(path: string): Promise<string>;
    stat?(path: string): Promise<{ isDirectory(): boolean }>;
    launch?(file: string, args: string[]): Promise<unknown>;
  },
): Promise<OpenPathResult> {
  if ((deps.platform ?? process.platform) !== 'darwin' || !isTaskEditor(editor)
    || !deps.requestIsCurrent() || typeof directory !== 'string' || !path.posix.isAbsolute(directory)
    || !deps.isPathAllowed(directory)) return { success: false };
  try {
    const target = await (deps.realpath ?? fs.realpath)(directory);
    if (!deps.isPathAllowed(target) || !(await (deps.stat ?? fs.stat)(target)).isDirectory()
      || !deps.requestIsCurrent()) return { success: false };
    const args = ['-b', EDITOR_BUNDLES[editor], target];
    if (deps.launch) await deps.launch('/usr/bin/open', args);
    else await execFileAsync('/usr/bin/open', args, { timeout: 10_000 });
    return { success: true };
  } catch {
    return { success: false };
  }
}

export function resolveShellOpenPathTarget(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!value) return null;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const target = platform === 'win32' ? stripWindowsDriveUriSlash(value) : value;
  if (pathApi.isAbsolute(target)) return pathApi.normalize(target);
  if (target.startsWith('cindy-media://')) return cindyMediaBlobStore.resolveSafe(target).absPath;
  return null;
}

export function isLocalOriginalForPluginOpen(
  input: string,
  resolvedPath: string,
  managedCopyRoots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (input.startsWith('cindy-media://')) return false;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const fold = (value: string) => {
    const normalized = pathApi.resolve(platform === 'win32' ? stripWinNamespace(value) : value);
    return platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const target = fold(resolvedPath);
  return !managedCopyRoots.some((root) => {
    if (!root) return false;
    const base = fold(root);
    return target === base || target.startsWith(base.endsWith(pathApi.sep) ? base : base + pathApi.sep);
  });
}

function resolveManagedCopyRoots(roots: readonly string[], realpath: (path: string) => Promise<string>) {
  return Promise.all(roots.filter(Boolean).map(async (root) => {
    try {
      return await realpath(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return root;
      throw error;
    }
  }));
}

export async function canRevealChatFile(
  filePath: string,
  managedCopyRoots: readonly string[],
  deps: {
    isPathAllowed(path: string): boolean;
    platform?: NodeJS.Platform;
    realpath?(path: string): Promise<string>;
  },
): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const realpath = deps.realpath ?? fs.realpath;
  const fold = (value: string) => platform === 'darwin' ? value.toLowerCase() : value;
  const isAllowed = (value: string, roots = managedCopyRoots) =>
    deps.isPathAllowed(value) && isPathAllowedAgainst(fold(value), roots.map(fold), platform);
  const target = await resolveRealpathWithPercentFallback(pathApi.normalize(filePath), {
    isAllowed, realpathFn: realpath,
  });
  if (!target.ok) return false;
  try {
    const roots = await resolveManagedCopyRoots(managedCopyRoots, realpath);
    return isAllowed(target.realPath, [...managedCopyRoots, ...roots]);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    createLogger('shell:can-reveal-chat-file').warn('Cache root check failed', {
      code: code === 'EACCES' || code === 'EPERM' || code === 'ELOOP' ? code : 'UNKNOWN',
    });
    return false;
  }
}

export async function resolveLocalOriginalForPluginOpen(
  input: string,
  filePath: string,
  managedCopyRoots: readonly string[],
  isPathAllowed: (filePath: string) => boolean,
  files: {
    realpath(path: string): Promise<string>;
    stat(path: string): Promise<{ isFile(): boolean }>;
  } = fs,
): Promise<string | null> {
  if (!isLocalOriginalForPluginOpen(input, filePath, managedCopyRoots)) return null;
  try {
    const [target, roots] = await Promise.all([
      files.realpath(filePath),
      resolveManagedCopyRoots(managedCopyRoots, (root) => files.realpath(root)),
    ]);
    if (!isPathAllowed(target) || !isLocalOriginalForPluginOpen(input, target, [...managedCopyRoots, ...roots])) {
      return null;
    }
    return (await files.stat(target)).isFile() ? target : null;
  } catch {
    return null;
  }
}

export async function resolveLocalCindyPackageForOpen(
  filePath: string,
  isPathAllowed: (filePath: string) => boolean,
  files: {
    realpath(path: string): Promise<string>;
    stat(path: string): Promise<{ isFile(): boolean }>;
  } = fs,
): Promise<CindyPackageOpenResolution> {
  if (!isCindyPackageFilePath(filePath)) return { kind: 'not-package' };
  if (!isPathAllowed(filePath)) return { kind: 'blocked' };
  try {
    const target = await files.realpath(filePath);
    if (!isPathAllowed(target)) return { kind: 'blocked' };
    if (!(await files.stat(target)).isFile()) return { kind: 'not-package' };
    return {
      kind: 'package',
      targetPath: isCindyPackageFilePath(target) ? target : filePath,
    };
  } catch {
    return { kind: 'blocked' };
  }
}
