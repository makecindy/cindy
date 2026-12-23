import path from 'node:path';

import { normalizeWorkingDirForStorage, workingDirComparisonKey } from '../shared/workingDir.js';

export interface GuestAdoptionWorkspace {
  source: string;
  target: string;
}

export function guestAdoptionPathMapper(workspaces: readonly GuestAdoptionWorkspace[]) {
  const roots = workspaces.map(({ source, target }) => ({
    source: workingDirComparisonKey(source)!,
    target,
  }));
  return (value: string): string => {
    const prefix = /^(?:project:)?local:|^project:/.exec(value)?.[0] ?? '';
    const raw = value.slice(prefix.length);
    const normalized = normalizeWorkingDirForStorage(raw);
    if (!normalized || !path.isAbsolute(normalized)) return value;
    const absolute = normalizeWorkingDirForStorage(path.normalize(normalized))!;
    const key = workingDirComparisonKey(absolute);
    for (const { source, target } of roots) {
      if (key === source || key?.startsWith(source + '/')) {
        const suffix = absolute.slice(source.length);
        if (!prefix) return suffix ? path.join(target, suffix.slice(1)) : target;
        return prefix + normalizeWorkingDirForStorage(target) + suffix;
      }
    }
    return value;
  };
}
