export const BROWSER_OPENABLE_EXTS = new Set<string>(['.html', '.htm']);

export function isBrowserOpenablePath(filePath: string): boolean {
  if (!filePath) return false;
  const lastSep = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const name = lastSep >= 0 ? filePath.slice(lastSep + 1) : filePath;
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  const ext = name.slice(dotIdx).toLowerCase();
  return BROWSER_OPENABLE_EXTS.has(ext);
}
