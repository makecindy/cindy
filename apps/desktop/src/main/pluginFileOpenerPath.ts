/**
 * Pure Node.js path canonicalization and local-original boundary for `fileOpener` plugins.
 * Shared by Electron main (`shellOpenPath.ts`) and Node Host (`apps/host/src/plugins/ghosts-ipc-service.ts`).
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import { stripWinNamespace } from './filePathPolicy.js';
import { stripWindowsDriveUriSlash } from '../shared/pathText.js';

/** Normalize an absolute local path target (rejects relative paths and URI schemes). */
export function resolveAbsoluteLocalPathTarget(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!value) return null;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  // `/D:/x` 是 URI pathname 形态的盘符路径(模型常在 markdown 链接里这么写);
  // Windows 上剥掉前导斜杠还给盘符,否则 normalize 会产出当前盘下的非法
  // `\D:\x`。POSIX 的 `/D:` 是合法根目录名,不动。
  const target = platform === 'win32' ? stripWindowsDriveUriSlash(value) : value;
  if (pathApi.isAbsolute(target)) return pathApi.normalize(target);
  return null;
}

/**
 * 只有用户本机的原件才交给声明了 `fileOpener` 的插件打开。Cindy 媒体库里的文件和其它
 * 电脑文件的缓存副本(远程文件缓存、聊天附件缓存)照旧交给系统默认应用:插件改了副本,
 * 改动回不到原来那台电脑。
 */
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

/** Resolve the file and cache roots before giving a path to a plugin. */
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
          // A cache that has not been created cannot contain this file.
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
