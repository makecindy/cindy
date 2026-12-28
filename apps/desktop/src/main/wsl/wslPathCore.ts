export type WslUncHost = 'wsl.localhost' | 'wsl$';

export interface ParsedWslPath {
  readonly distro: string;
  readonly posixPath: string;
  readonly uncPrefix: string;
  readonly host: WslUncHost;
}

const MAX_DISTRO_LENGTH = 128;
const VALID_DISTRO_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const WSL_UNC_RE = /^(?:\\\\|\/\/)(wsl\.localhost|wsl\$)(?:[\\/])([^\\/]+)(?:[\\/](.*))?$/i;
const FORBIDDEN_PATH_CHAR_RE = /[\0\r\n:]/;

export function isValidWslDistroName(distro: string): boolean {
  if (!distro || distro.length > MAX_DISTRO_LENGTH) return false;
  if (distro === '.' || distro === '..') return false;
  return VALID_DISTRO_RE.test(distro);
}

export function isSafePosixPath(posixPath: string): boolean {
  if (!posixPath || !posixPath.startsWith('/')) return false;
  if (FORBIDDEN_PATH_CHAR_RE.test(posixPath)) return false;
  if (posixPath.includes('\\')) return false;
  const rawSegments = posixPath.split('/');
  for (const segment of rawSegments) {
    if (segment === '.' || segment === '..') return false;
  }
  return true;
}

function normalizePosixSegments(segments: readonly string[]): string | null {
  const cleaned: string[] = [];
  for (const segment of segments) {
    if (!segment) continue;
    if (segment === '.' || segment === '..') return null;
    if (FORBIDDEN_PATH_CHAR_RE.test(segment)) return null;
    cleaned.push(segment);
  }
  return cleaned.length === 0 ? '/' : `/${cleaned.join('/')}`;
}

export function parseWslUncPath(input: string): ParsedWslPath | null {
  if (typeof input !== 'string' || input.length === 0) return null;
  if (FORBIDDEN_PATH_CHAR_RE.test(input)) return null;
  if (/^(?:\\\\|\/\/)[?.][\\/]/.test(input)) return null;

  const match = WSL_UNC_RE.exec(input);
  if (!match) return null;

  const rawHost = match[1]!.toLowerCase();
  const host: WslUncHost = rawHost === 'wsl$' ? 'wsl$' : 'wsl.localhost';
  const distro = match[2]!;
  if (!isValidWslDistroName(distro)) return null;

  const rest = match[3] ?? '';
  const rawSegments = rest ? rest.split(/[\\/]/) : [];
  const posixPath = normalizePosixSegments(rawSegments);
  if (posixPath === null) return null;

  return {
    distro,
    posixPath,
    uncPrefix: `\\\\${host}\\${distro}`,
    host,
  };
}

export function toWslUncPath(
  distro: string,
  posixPath: string,
  host: WslUncHost = 'wsl.localhost',
): string {
  if (!isValidWslDistroName(distro)) {
    throw new Error(`WSL_INVALID_DISTRO: invalid distro name`);
  }
  if (!isSafePosixPath(posixPath)) {
    throw new Error(`WSL_INVALID_PATH: unsafe posix path`);
  }
  const normalized = normalizePosixSegments(posixPath.split('/'));
  if (normalized === null) {
    throw new Error(`WSL_INVALID_PATH: unnormalized posix path`);
  }
  const prefix = `\\\\${host}\\${distro}`;
  if (normalized === '/') return prefix;
  return `${prefix}\\${normalized.slice(1).split('/').join('\\')}`;
}

export function isWithinPosixRoot(rootPosix: string, candidatePosix: string): boolean {
  if (!isSafePosixPath(rootPosix) || !isSafePosixPath(candidatePosix)) return false;
  const root = normalizePosixSegments(rootPosix.split('/'));
  const candidate = normalizePosixSegments(candidatePosix.split('/'));
  if (root === null || candidate === null) return false;
  if (root === '/') return true;
  return candidate === root || candidate.startsWith(`${root}/`);
}
