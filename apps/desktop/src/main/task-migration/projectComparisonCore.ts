import path from 'node:path';
import { sameRestoredWorktreeFiles, type FileEvidence } from '../worktree/recoveryArchiveIO.js';
import { selectPortableEntries, type SkippedEntry } from './portableEntries.js';

export interface ProjectComparison {
  missing: string[];
  identical: string[];
  conflicts: string[];
  targetOnly: string[];
  skipped: SkippedEntry[];
}

const folded = (name: string) => name.normalize('NFC').toLowerCase();

export function compareProjectFiles(
  snapshot: { archive: { files: Record<string, FileEvidence> }; skipped: SkippedEntry[] },
  target: Record<string, FileEvidence>,
): ProjectComparison {
  const source = selectPortableEntries(snapshot.archive.files, [], '/');
  const result: ProjectComparison = {
    missing: [], identical: [], conflicts: [], targetOnly: [],
    skipped: [...snapshot.skipped, ...source.skipped],
  };
  const local = new Map<string, FileEvidence>();
  const names = new Map<string, string | null>();
  for (const [relative, entry] of Object.entries(target)) {
    const name = relative.split(path.sep).join('/');
    const key = folded(name);
    names.set(key, names.has(key) ? null : name);
    local.set(name, entry);
  }
  const blocked = new Set<string>();
  for (const name of Object.keys(source.files).sort()) {
    const parent = path.posix.dirname(name);
    const candidate = names.get(folded(name));
    if (blocked.has(parent) || (candidate !== undefined && candidate !== name)) {
      result.conflicts.push(name);
      blocked.add(name);
      continue;
    }
    const existing = local.get(name);
    const entry = source.files[name];
    if (!existing) result.missing.push(name);
    else if (sameRestoredWorktreeFiles({ [name]: existing }, { [name]: entry })) result.identical.push(name);
    else {
      result.conflicts.push(name);
      if (existing.kind !== 'directory' || entry.kind !== 'directory') blocked.add(name);
    }
  }
  result.targetOnly = [...local.keys()].filter(name => !Object.hasOwn(source.files, name)).sort();
  return result;
}
