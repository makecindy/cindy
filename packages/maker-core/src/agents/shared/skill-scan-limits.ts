export const SKILL_SCAN_PRUNED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '__macosx',
  '__pycache__',
]);

export function shouldPruneSkillScanDirectory(name: string): boolean {
  return SKILL_SCAN_PRUNED_DIRS.has(name.toLowerCase());
}
