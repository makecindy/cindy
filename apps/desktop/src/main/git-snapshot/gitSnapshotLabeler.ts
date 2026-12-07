/** Deterministic after-edit label for Git's repository-relative paths. */
export function deterministicLabel(changedPaths: readonly string[]): string {
  const files = [...new Set(changedPaths)];
  if (files.length === 0) return '保存改动';

  // Git uses '/' on every platform; a backslash can itself be part of a filename.
  const basenames = files.map((file) => file.slice(file.lastIndexOf('/') + 1));
  const counts = new Map<string, number>();
  for (const name of basenames) counts.set(name, (counts.get(name) ?? 0) + 1);

  const labels = files.slice(0, 2).map((file, index) => {
    const name = basenames[index];
    const display = counts.get(name) === 1 ? name : file;
    // Keep the commit subject on one line and preserve Git log record separators.
    return display.replace(/\p{Cc}/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  });
  if (files.length === 1) return `改动 ${labels[0]}`;
  return `改动 ${files.length} 个文件: ${labels.join(', ')}`;
}
