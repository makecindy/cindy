/**
 * Shared file metadata helpers for workdir-browse preview surfaces.
 */
import { isWindowsPathLike } from '@/../shared/workingDir';

const BYTE_UNITS = [
  { unit: 'KB', digits: 1 },
  { unit: 'MB', digits: 1 },
  { unit: 'GB', digits: 2 },
] as const;

/** 档位按取整后的展示值选:1048575 B 应显示 "1.0 MB",不是 "1024.0 KB"。 */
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

/**
 * 把 (workdir, relPath) 拼成文件所在系统的绝对路径,Windows 把所有 `/` 归一化为 `\`,
 * POSIX 保持 `/`。用于复制路径到剪贴板等需要 OS-native 形态的场景。
 *
 * 与 `joinPath` 的区别:`joinPath` 始终用 `/`(项目内部统一形态);本函数则按
 * 平台输出,只在"对外"场景(剪贴板 / "在系统中打开")用。
 */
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
