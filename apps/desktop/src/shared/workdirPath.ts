import { isWindowsPathLike, stripWindowsLongPathPrefix } from './workingDir';

export function dropDotSegments(p: string): string {
  const isAbs = p.startsWith('/');
  const segs = p.split('/').filter((s) => s !== '.' && s !== '');
  return (isAbs ? '/' : '') + segs.join('/');
}

export function toWorkdirRelPosix(workdir: string, absPath: string): string | null {
  if (!workdir.startsWith('/') || !absPath.startsWith('/')) return null;
  if (absPath.split('/').includes('..')) return null;
  const base = workdir.replace(/\/+$/, '');
  if (!absPath.startsWith(`${base}/`)) return null;
  const rel = absPath.slice(base.length + 1);
  return rel.length > 0 ? rel : null;
}

function normalizeWindowsPath(p: string): string {
  const s = stripWindowsLongPathPrefix(p).replace(/\\/g, '/');
  const segs = s.split('/').filter((x) => x !== '.' && x !== '');
  return (s.startsWith('//') ? '//' : '') + segs.join('/');
}

export function toWorkdirRel(workdir: string, absPath: string): string | null {
  if (!workdir || !absPath) return null;
  if (isWindowsPathLike(workdir)) {
    if (!isWindowsPathLike(absPath)) return null;
    const w = normalizeWindowsPath(workdir);
    const a = normalizeWindowsPath(absPath);
    if (a.split('/').includes('..')) return null;
    if (!a.toLowerCase().startsWith(`${w.toLowerCase()}/`)) return null;
    const rel = a.slice(w.length + 1);
    return rel.length > 0 ? rel : null;
  }
  if (workdir.startsWith('/')) return toWorkdirRelPosix(workdir, dropDotSegments(absPath));
  return null;
}

export function isWorkdirRoot(workdir: string, absPath: string): boolean {
  if (!workdir || !absPath) return false;
  if (isWindowsPathLike(workdir)) {
    return (
      isWindowsPathLike(absPath) &&
      normalizeWindowsPath(absPath).toLowerCase() === normalizeWindowsPath(workdir).toLowerCase()
    );
  }
  return (
    workdir.startsWith('/') &&
    absPath.startsWith('/') &&
    dropDotSegments(absPath) === dropDotSegments(workdir)
  );
}
