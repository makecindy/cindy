import fs from 'node:fs/promises';
import path from 'node:path';
import { stripWinNamespace } from './filePathPolicy.js';

import * as cindyMediaBlobStore from './cindy-media/blobStore.desktop.js';
import { isCindyPackageFilePath } from '../shared/cindyFile';
import { stripWindowsDriveUriSlash } from '../shared/pathText';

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
    const [target, ...roots] = await Promise.all([
      files.realpath(filePath),
      ...managedCopyRoots.filter(Boolean).map(async (root) => {
        try {
          return await files.realpath(root);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return root;
          throw error;
        }
      }),
    ]);
    if (!isPathAllowed(target) || !isLocalOriginalForPluginOpen(input, target, [...managedCopyRoots, ...roots])) {
      return null;
    }
    return (await files.stat(target)).isFile() ? target : null;
  } catch {
    return null;
  }
}

export type CindyPackageOpenResolution =
  | { kind: 'package'; targetPath: string }
  | { kind: 'not-package' }
  | { kind: 'blocked' };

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
