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

function normalizeFileDisplaySeparators(path: string): string {
  return isWindowsPathLike(path) ? path.replace(/\\/g, '/') : path;
}

export function filePathBasename(path: string): string {
  const normalized = normalizeFileDisplaySeparators(path);
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

function fileDisplayDirectory(path: string): string {
  const normalized = normalizeFileDisplaySeparators(path);
  const split = normalized.lastIndexOf('/');
  return split < 0 ? '.' : split === 0 ? '/' : normalized.slice(0, split);
}

export function fileDirectoryLabel(relPath: string, peers?: readonly string[]): string {
  const directory = fileDisplayDirectory(relPath);
  if (!peers) return directory;
  const name = filePathBasename(relPath);
  const otherDirectories = peers
    .filter((peer) => peer !== relPath && filePathBasename(peer) === name)
    .map(fileDisplayDirectory);
  const parts = directory.split('/');
  for (let depth = 1; depth < parts.length; depth++) {
    const suffix = parts.slice(-depth).join('/');
    if (!otherDirectories.some((other) => other === suffix || other.endsWith(`/${suffix}`))) {
      return suffix;
    }
  }
  return directory;
}

export function fileDisplayPath(workdir: string, relPath: string): string {
  if (relPath.startsWith('/') || isWindowsPathLike(relPath)) return relPath;
  return toOsAbsolutePath(workdir, relPath);
}

export function isTemplateRulePath(relPath: string): boolean {
  return relPath === 'AGENTS.md' || relPath === 'CLAUDE.md';
}

export function hasCindyTemplateRule(relPath: string, recordContent: string): boolean {
  if (!isTemplateRulePath(relPath)) return false;
  try {
    const record: unknown = JSON.parse(recordContent);
    if (!record || typeof record !== 'object') return false;
    const { version, files } = record as { version?: unknown; files?: unknown };
    return typeof version === 'number' && Number.isInteger(version) && version > 0
      && !!files && typeof files === 'object' && !Array.isArray(files)
      && Object.hasOwn(files, relPath)
      && typeof (files as Record<string, unknown>)[relPath] === 'string'
      && /^[a-f0-9]{64}$/.test((files as Record<string, string>)[relPath]);
  } catch {
    return false;
  }
}
