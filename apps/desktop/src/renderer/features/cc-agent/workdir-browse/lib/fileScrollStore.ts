export interface FileScrollAnchor {
  top: number;
  line: number | null;
  offset: number | null;
}

const store = new Map<string, FileScrollAnchor>();

function makeKey(workdir: string, relPath: string): string {
  return `${workdir}\u0000${relPath}`;
}

export function loadFileScroll(workdir: string, relPath: string): FileScrollAnchor | null {
  const v = store.get(makeKey(workdir, relPath));
  return v ?? null;
}

export function saveFileScroll(
  workdir: string,
  relPath: string,
  anchor: FileScrollAnchor,
): void {
  store.set(makeKey(workdir, relPath), anchor);
}

export function clearFileScroll(workdir: string, relPath: string): void {
  store.delete(makeKey(workdir, relPath));
}
