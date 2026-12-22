import { isWindowsPathLike } from '@/../shared/workingDir';

const BYTE_UNITS = [
  { unit: 'KB', digits: 1 },
  { unit: 'MB', digits: 1 },
  { unit: 'GB', digits: 2 },
] as const;

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  let value = n / 1024;
  for (let index = 0; ; index += 1) {
    const { unit, digits } = BYTE_UNITS[index];
    const text = value.toFixed(digits);
    if (Number(text) < 1024 || index === BYTE_UNITS.length - 1) return `${text} ${unit}`;
    value /= 1024;
  }
}

export function formatMtime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function basename(p: string): string {
  const slash = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return slash < 0 ? p : p.slice(slash + 1);
}

export function dirname(p: string): string {
  const slash = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return slash <= 0 ? '' : p.slice(0, slash);
}

export function joinPath(a: string, b: string): string {
  if (!b) return a;
  if (a.endsWith('/') || a.endsWith('\\')) return a + b;
  return `${a}/${b}`;
}

export function toOsAbsolutePath(workdir: string, relPath: string): string {
  if (isWindowsPathLike(workdir)) {
    const normalizedWd = workdir.replace(/\//g, '\\');
    const normalizedRel = relPath.replace(/\//g, '\\');
    const sep = normalizedWd.endsWith('\\') ? '' : '\\';
    return `${normalizedWd}${sep}${normalizedRel}`;
  }
  const sep = workdir.endsWith('/') ? '' : '/';
  return `${workdir}${sep}${relPath}`;
}
