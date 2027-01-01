import path from 'node:path';

import { normalizeWorkingDirForStorage, workingDirComparisonKey } from '../shared/workingDir.js';

export class UnmigratedGuestCheckoutError extends Error {
  constructor(message = 'Guest adoption cannot publish a task or schedule bound to an unmigrated Git checkout') {
    super(message);
    this.name = 'UnmigratedGuestCheckoutError';
  }
}

export interface GuestAdoptionWorkspace {
  source: string;
  target: string;
  readonly excluded?: readonly string[];
  readonly linkedCheckouts?: readonly string[];
  readonly uncopiedFiles?: readonly string[];
  readonly projectAutomationFiles?: ReadonlyArray<{ source: string; target: string; staged: string; identity: string }>;
}

function matchesRoot(key: string | null, root: string): boolean {
  return key === root || key?.startsWith(root + '/') === true;
}

export function guestAdoptionPathMatcher(paths: readonly string[]): (value: string) => boolean {
  const roots = paths.map((entry) => workingDirComparisonKey(entry)!);
  return (value) => {
    const raw = value.replace(/^(?:project:)?local:|^project:/, '');
    const normalized = normalizeWorkingDirForStorage(raw);
    if (!normalized || !path.isAbsolute(normalized)) return false;
    const key = workingDirComparisonKey(path.normalize(normalized));
    return roots.some((root) => matchesRoot(key, root));
  };
}

export function guestAdoptionPathMapper(workspaces: readonly GuestAdoptionWorkspace[]) {
  const roots = workspaces.map(({ source, target, excluded }) => {
    const sourceKey = workingDirComparisonKey(source)!;
    return {
      sourceKey,
      sourceSegmentCount: sourceKey.split('/').length,
      target,
      excluded: (excluded ?? []).map((entry) => workingDirComparisonKey(entry)!),
    };
  });
  return (value: string): string => {
    const prefix = /^(?:project:)?local:|^project:/.exec(value)?.[0] ?? '';
    const raw = value.slice(prefix.length);
    const normalized = normalizeWorkingDirForStorage(raw);
    if (!normalized || !path.isAbsolute(normalized)) return value;
    const absolute = normalizeWorkingDirForStorage(path.normalize(normalized))!;
    const key = workingDirComparisonKey(absolute);
    for (const { sourceKey, sourceSegmentCount, target, excluded } of roots) {
      if (matchesRoot(key, sourceKey)) {
        if (excluded.some((skip) => matchesRoot(key, skip))) return value;
        const suffix = absolute.split('/').slice(sourceSegmentCount).join('/');
        if (!prefix) return suffix ? path.join(target, suffix) : target;
        return prefix + normalizeWorkingDirForStorage(target) + (suffix ? '/' + suffix : '');
      }
    }
    return value;
  };
}
