/**
 * Generates a concise deterministic label for an after-edit snapshot.
 */

function parseChangedFiles(diffStat: string): string[] {
  const seen = new Set<string>();
  return diffStat
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('|');
      if (idx <= 0) return '';
      const filePath = line.slice(0, idx).trim();
      return filePath.split('/').pop()?.split('\\').pop() ?? filePath;
    })
    .filter(
      (name): name is string => Boolean(name) && !seen.has(name) && seen.add(name) !== undefined,
    );
}

/** Deterministic after-edit snapshot label derived from changed file names. */
export function deterministicLabel(diffStat: string): string {
  const files = parseChangedFiles(diffStat);
  if (files.length === 0) return '保存改动';
  if (files.length === 1) return `改动 ${files[0]}`;
  return `改动 ${files.length} 个文件: ${files.slice(0, 2).join(', ')}`;
}
