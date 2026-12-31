import fs from 'node:fs/promises';
import path from 'node:path';

import type { OpenPathResult } from '../shared/openPathResult';
import { isRemoteFileOpenBlocked } from '../shared/remoteFileOpenSafety';
import { stripWinNamespace } from './filePathPolicy.js';

function canonicalSpelling(value: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return path.posix.normalize(value);
  return path.win32
    .normalize(stripWinNamespace(value))
    .split('\\')
    .map((segment) => segment.replace(/[. ]+$/, ''))
    .join('\\');
}

function isInside(target: string, root: string, platform: NodeJS.Platform): boolean {
  const fold = (value: string) => (platform === 'linux' ? value : value.toLowerCase());
  const separator = platform === 'win32' ? '\\' : '/';
  const base = fold(root);
  return fold(target).startsWith(base.endsWith(separator) ? base : base + separator);
}

export async function revealRemoteProgramCopy(
  filePath: string,
  cacheRoot: string,
  deps: {
    requestIsCurrent(): boolean;
    showItemInFolder(path: string): void;
    platform?: NodeJS.Platform;
    realpath?(path: string): Promise<string>;
  },
): Promise<OpenPathResult | null> {
  const platform = deps.platform ?? process.platform;
  const readRealPath = deps.realpath ?? ((value: string) => fs.realpath(value));
  const locate = async (value: string) => {
    const requested = canonicalSpelling(value, platform);
    const real = await readRealPath(requested).then(
      (resolved) => canonicalSpelling(resolved, platform),
      () => requested,
    );
    return { real, spellings: [requested, real] };
  };
  const [target, root] = await Promise.all([locate(filePath), locate(cacheRoot)]);
  const inCache = target.spellings.some((value) =>
    root.spellings.some((base) => isInside(value, base, platform)));
  if (!inCache || !target.spellings.some(isRemoteFileOpenBlocked)) return null;
  if (!deps.requestIsCurrent()) return { success: false, error: 'App session changed' };
  deps.showItemInFolder(target.real);
  return { success: true, revealed: true };
}
