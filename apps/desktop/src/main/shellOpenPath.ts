import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveRealpathWithPercentFallback } from './percentEncodedPathCore.js';
import { createLogger } from './logger.js';
import { stripWinNamespace } from './filePathPolicy.js';

import type { CindyPackageOpenResolution } from './cindy-brain/openFileInstallCore.js';
import * as cindyMediaBlobStore from './cindy-media/blobStore.desktop.js';
import { isCindyPackageFilePath } from '../shared/cindyFile';
import { stripWindowsDriveUriSlash } from '../shared/pathText';
import { canOpenCodeOriginal, codeOriginalPath, isTaskEditor, type OpenPathResult, type TaskEditor } from '../shared/openPathResult';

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

export function isLocalOriginalFile(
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

interface OriginalFileSystem {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ isFile(): boolean; mode?: number }>;
}

async function resolveLocalOriginalFile(
  input: string,
  filePath: string,
  managedCopyRoots: readonly string[],
  isPathAllowed: (filePath: string) => boolean,
  files: OriginalFileSystem,
  allowFallback: boolean,
) {
  if (!isLocalOriginalFile(input, filePath, managedCopyRoots)) return null;
  try {
    const [resolved, ...roots] = await Promise.all([
      resolveRealpathWithPercentFallback(filePath, {
        allowFallback,
        isAllowed: isPathAllowed,
        realpathFn: (file) => files.realpath(file),
      }),
      ...managedCopyRoots.filter(Boolean).map(async (root) => {
        try {
          return await files.realpath(root);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return root;
          throw error;
        }
      }),
    ]);
    if (!resolved.ok || !isPathAllowed(resolved.realPath)) return null;
    const allRoots = [...managedCopyRoots, ...roots];
    if (!isLocalOriginalFile(input, resolved.absPath, allRoots)
      || !isLocalOriginalFile(input, resolved.realPath, allRoots)) return null;
    const stat = await files.stat(resolved.realPath);
    return stat.isFile() ? { ...resolved, mode: stat.mode } : null;
  } catch {
    return null;
  }
}

const openPathLog = createLogger('shell:open-path');
type NativeOpenFailure = 'NATIVE_OPEN_ERROR' | 'NATIVE_OPEN_EXCEPTION';
const lastNativeOpenWarning = new Map<NativeOpenFailure, number>();

function nativeOpenFailure(code: NativeOpenFailure): OpenPathResult {
  const now = Date.now();
  const last = lastNativeOpenWarning.get(code);
  if (last === undefined || now - last >= 60_000) {
    lastNativeOpenWarning.set(code, now);
    openPathLog.warn('preview-original native open failed', { code });
  }
  return { success: false };
}

export async function openCodeOriginal(
  input: string,
  deps: {
    managedCopyRoots: readonly string[];
    isPathAllowed(path: string): boolean;
    requestIsCurrent(): boolean;
    openPath(path: string): Promise<string>;
  },
): Promise<OpenPathResult> {
  if (typeof input !== 'string' || !deps.requestIsCurrent()) return { success: false };
  const filePath = codeOriginalPath(input, process.platform);
  if (!filePath || !path.isAbsolute(filePath)) return { success: false };
  const original = await resolveLocalOriginalFile(
    input, path.normalize(filePath), deps.managedCopyRoots, deps.isPathAllowed, fs, true,
  );
  if (!original || !canOpenCodeOriginal(original.realPath)
    || (process.platform !== 'win32' && ((original.mode ?? 0) & 0o111) !== 0)
    || !deps.requestIsCurrent()) return { success: false };
  let error: string;
  try {
    error = await deps.openPath(original.realPath);
  } catch {
    return nativeOpenFailure('NATIVE_OPEN_EXCEPTION');
  }
  return error ? nativeOpenFailure('NATIVE_OPEN_ERROR') : { success: true };
}

export async function resolveLocalOriginalForPluginOpen(
  input: string,
  filePath: string,
  managedCopyRoots: readonly string[],
  isPathAllowed: (filePath: string) => boolean,
  files: OriginalFileSystem = fs,
): Promise<string | null> {
  const original = await resolveLocalOriginalFile(input, filePath, managedCopyRoots, isPathAllowed, files, false);
  return original?.realPath ?? null;
}

export async function resolveChatFileForReveal(
  filePath: string,
  managedCopyRoots: readonly string[],
  isPathAllowed: (filePath: string) => boolean,
): Promise<string | null> {
  if (!path.isAbsolute(filePath)) return null;
  const original = await resolveLocalOriginalFile(
    filePath, path.normalize(filePath), managedCopyRoots, isPathAllowed, fs, true,
  );
  return original?.absPath ?? null;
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
