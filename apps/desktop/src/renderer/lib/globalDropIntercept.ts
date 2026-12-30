import { isCindyPackageFilePath } from '../../shared/cindyFile';
import { SHARE_FILE_EXTS } from '../../shared/fileTypes';

export type GlobalDropKind = 'cindy' | 'share';

export function classifyGlobalDropPath(path: string): GlobalDropKind | null {
  if (isCindyPackageFilePath(path)) return 'cindy';
  const lower = path.toLowerCase();
  if (SHARE_FILE_EXTS.some((ext) => lower.endsWith(ext))) return 'share';
  return null;
}

const interceptedDrops = new WeakSet<Event>();

export function markGlobalDropIntercepted(e: Event): void {
  interceptedDrops.add(e);
}

export function isGlobalDropIntercepted(e: Event): boolean {
  return interceptedDrops.has(e);
}
