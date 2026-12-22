import { normalizeWorkingDirForGrouping } from '../../shared/workingDir.js';

export function pickSessionForWorkdir(
  rows: ReadonlyArray<{ id: string; workingDir: string | null; updatedAt: number }>,
  dirAbs: string,
): string | null {
  const targetKey = normalizeWorkingDirForGrouping(dirAbs);
  if (targetKey == null) return null;
  let best: { id: string; updatedAt: number } | null = null;
  for (const row of rows) {
    if (normalizeWorkingDirForGrouping(row.workingDir) !== targetKey) continue;
    if (best === null || row.updatedAt > best.updatedAt) {
      best = { id: row.id, updatedAt: row.updatedAt };
    }
  }
  return best?.id ?? null;
}
