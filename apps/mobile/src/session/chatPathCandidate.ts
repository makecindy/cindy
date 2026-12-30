import { stripTrailingPathSeparators } from '@cindy/maker-shared/path-text';

const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;
const POSIX_ABS_PATH_RE = /^\/[^/].*\.[a-z0-9]{1,10}(?:\?|$)/i;
const REL_PATH_WITH_SEP_AND_EXT_RE = /^[^\\/:]*[\\/][^:]+\.[a-z0-9]{1,10}(?:\?|$)/i;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const ABSOLUTE_PATH_SHAPE_RE = /^(?:file:\/\/|\/|[A-Za-z]:[\\/])/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const TRAILING_SEP_RE = /[\\/]$/;
const BARE_FILE_REF_RE = /^[^\s:<>()[\]{}"'`]+?\.[a-z0-9]{1,10}$/i;
const HAS_EXT_RE = /\.[a-z0-9]{1,10}(\?.*)?$/i;
const POSITIVE_LINE_NUMBER_RE = /^[1-9]\d{0,6}$/;
const LINE_RANGE_SUFFIX_RE = /^([1-9]\d{0,6})-([1-9]\d{0,6})$/;
const LINE_ANCHOR_SUFFIX_RE =
  /#L([1-9]\d{0,6})(?:[C:]([1-9]\d{0,6}))?(?:-L?([1-9]\d{0,6})(?:[C:]([1-9]\d{0,6}))?)?$/;

export interface ChatPathLineSuffix {
  href: string;
  line?: number;
  column?: number;
}

export function splitChatPathLineSuffix(raw: string, allowFragment = true): ChatPathLineSuffix {
  const href = raw.trim();
  if (!href) return { href };
  if (URL_SCHEME_RE.test(href) && !href.toLowerCase().startsWith('file://')) {
    return { href };
  }

  const anchor = allowFragment ? LINE_ANCHOR_SUFFIX_RE.exec(href) : null;
  if (anchor && anchor.index > 0) {
    const line = Number(anchor[1]);
    const column = anchor[2] !== undefined ? Number(anchor[2]) : undefined;
    const endLine = anchor[3] !== undefined ? Number(anchor[3]) : undefined;
    const endColumn = anchor[4] !== undefined ? Number(anchor[4]) : undefined;
    if (
      endLine !== undefined &&
      (endLine < line ||
        (endLine === line && column !== undefined && endColumn !== undefined && endColumn < column))
    ) {
      return { href };
    }
    return {
      href: href.slice(0, anchor.index),
      line,
      ...(column !== undefined ? { column } : {}),
    };
  }

  const lastColon = href.lastIndexOf(':');
  if (lastColon <= 0) return { href };

  const lastPart = href.slice(lastColon + 1);
  const beforeLastPart = href.slice(0, lastColon);

  const rangeMatch = lastPart.match(LINE_RANGE_SUFFIX_RE);
  if (rangeMatch) {
    const line = Number(rangeMatch[1]);
    const endLine = Number(rangeMatch[2]);
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(endLine) || endLine < line) {
      return { href };
    }
    return { href: beforeLastPart, line };
  }

  if (!POSITIVE_LINE_NUMBER_RE.test(lastPart)) return { href };

  const previousColon = beforeLastPart.lastIndexOf(':');
  const previousPart = previousColon >= 0 ? beforeLastPart.slice(previousColon + 1) : '';
  const hasColumn = POSITIVE_LINE_NUMBER_RE.test(previousPart);
  const base = hasColumn ? beforeLastPart.slice(0, previousColon) : beforeLastPart;
  if (!base) return { href };

  const line = Number(hasColumn ? previousPart : lastPart);
  const column = hasColumn ? Number(lastPart) : undefined;
  if (!Number.isSafeInteger(line) || line <= 0) return { href };
  if (column !== undefined && (!Number.isSafeInteger(column) || column <= 0)) return { href };

  return {
    href: base,
    line,
    ...(column !== undefined ? { column } : {}),
  };
}

export function looksLikeDirectoryPath(text: string): boolean {
  if (!text) return false;
  return TRAILING_SEP_RE.test(text);
}

function hasUnsupportedScheme(value: string): boolean {
  if (WIN_ABS_RE.test(value)) return false;
  if (value.toLowerCase().startsWith('file://')) return false;
  return SCHEME_RE.test(value);
}

export function looksLikeFilePath(text: string): boolean {
  if (!text) return false;
  if (text.includes('\n')) return false;
  if (URL_SCHEME_RE.test(text)) return false;
  if (looksLikeDirectoryPath(text)) return false;
  if (WIN_ABS_RE.test(text)) return true;
  if (/\s/.test(text)) return false;
  return POSIX_ABS_PATH_RE.test(text) || REL_PATH_WITH_SEP_AND_EXT_RE.test(text);
}

export function looksLikeBareFileReference(value: string): boolean {
  if (!value || value.includes('\n')) return false;
  if (hasUnsupportedScheme(value)) return false;
  if (looksLikeDirectoryPath(value)) return false;
  return BARE_FILE_REF_RE.test(value);
}

function looksLikeLocalHref(href: string): boolean {
  if (!href) return false;
  if (/^https?:\/\//i.test(href)) return false;
  if (href.startsWith('#')) return false;
  if (URL_SCHEME_RE.test(href) && !href.startsWith('file://')) return false;
  let probe = href;
  if (probe.startsWith('file://')) probe = probe.slice(7);
  return (
    probe.startsWith('/')
    || WIN_ABS_RE.test(probe)
    || probe.includes('/')
    || probe.includes('\\')
    || HAS_EXT_RE.test(probe)
  );
}

export interface ChatPathCandidate {
  href: string;
  line?: number;
  column?: number;
  directoryShape: boolean;
  ambiguousShape: boolean;
}

export function isAmbiguousChatPathShape(href: string, originalHref?: string): boolean {
  const raw = originalHref ?? href;
  if (looksLikeDirectoryPath(raw)) return false;
  if (ABSOLUTE_PATH_SHAPE_RE.test(raw)) return false;
  return !looksLikeFilePath(href);
}

export function classifyInlineCodePathCandidate(text: string): ChatPathCandidate | null {
  const raw = text.trim();
  if (!raw || raw !== text || raw.includes('\n')) return null;
  if (hasUnsupportedScheme(raw)) return null;

  const lineInfo = splitChatPathLineSuffix(raw);
  const href = lineInfo.href;
  if (looksLikeDirectoryPath(href)) {
    const stripped = stripTrailingPathSeparators(href);
    if (!stripped) return null;
    return { href: stripped, directoryShape: true, ambiguousShape: isAmbiguousChatPathShape(stripped, raw) };
  }
  if (!looksLikeFilePath(href) && !looksLikeBareFileReference(href) && !looksLikeLocalHref(href)) {
    return null;
  }
  return {
    href,
    directoryShape: false,
    ambiguousShape: isAmbiguousChatPathShape(href, raw),
    ...(lineInfo.line !== undefined ? { line: lineInfo.line } : {}),
    ...(lineInfo.column !== undefined ? { column: lineInfo.column } : {}),
  };
}

export function classifyChatPathLinkTarget(url: string): ChatPathCandidate | null {
  let raw = url.trim();
  const managedFile = /^xdt-file:\/\//i.test(raw);
  if (managedFile) {
    try {
      raw = /^xdt-file:\/\/\//i.test(raw)
        ? decodeURIComponent(raw.slice('xdt-file://'.length).split(/[?#]/, 1)[0])
        : new URL(raw).searchParams.get('path') ?? '';
      if (/^\/[A-Za-z]:[\\/]/.test(raw)) raw = raw.slice(1);
      if (!isAbsolutePathShape(raw) || /[\0\r\n]/.test(raw)) return null;
    } catch { return null; }
  }
  if (!raw || raw.includes('\n')) return null;
  if (/^https?:\/\//i.test(raw)) return null;
  if (raw.startsWith('#')) return null;
  if (hasUnsupportedScheme(raw)) return null;

  const lineInfo = splitChatPathLineSuffix(raw, !managedFile);
  const href = lineInfo.href;
  if (looksLikeDirectoryPath(href)) {
    const stripped = stripTrailingPathSeparators(href);
    if (!stripped) return null;
    return { href: stripped, directoryShape: true, ambiguousShape: isAmbiguousChatPathShape(stripped, raw) };
  }
  if (!looksLikeLocalHref(href)) return null;
  return {
    href,
    directoryShape: false,
    ambiguousShape: isAmbiguousChatPathShape(href, raw),
    ...(lineInfo.line !== undefined ? { line: lineInfo.line } : {}),
    ...(lineInfo.column !== undefined ? { column: lineInfo.column } : {}),
  };
}

function safeDecodeChatPath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function fileUrlToChatPath(href: string, windowsWorkdir: boolean): string {
  const rest = href.slice('file://'.length);
  const authorityEnd = rest.search(/[\\/]/);
  const host = authorityEnd >= 0 ? rest.slice(0, authorityEnd) : rest;
  const stripDriveSlash = (p: string) => {
    if (windowsWorkdir) {
      if (/^[\\/]+[A-Za-z]:$/.test(p)) return `${p.replace(/^[\\/]+/, '')}/`;
      if (/^[\\/]+[A-Za-z]:[\\/]/.test(p)) return p.replace(/^[\\/]+/, '');
    }
    return /^\/[A-Za-z]:[\\/]/.test(p) ? p.slice(1) : p;
  };
  if (!host) return stripDriveSlash(safeDecodeChatPath(rest));
  if (/^[A-Za-z]:$/.test(host)) return safeDecodeChatPath(rest);
  if (host.toLowerCase() === 'localhost') {
    return stripDriveSlash(safeDecodeChatPath(rest.slice(host.length) || '/').replace(/^[\\/]+/, '/'));
  }
  const decodedHost = safeDecodeChatPath(host);
  if (decodedHost === '.' || decodedHost === '..' || decodedHost === '?') return safeDecodeChatPath(rest);
  const uncHost = /[\\/]/.test(decodedHost) ? host : decodedHost;
  return `\\\\${uncHost}${safeDecodeChatPath(rest.slice(host.length)).replace(/\//g, '\\')}`;
}

export function resolveChatAbsPath(href: string, workdir: string): string {
  const windowsWorkdir = WIN_ABS_RE.test(workdir) || workdir.startsWith('\\\\') || workdir.startsWith('//');
  if (href.startsWith('file://')) return fileUrlToChatPath(href, windowsWorkdir);
  if (windowsWorkdir && /^\/[A-Za-z]:$/.test(href)) return `${href.slice(1)}/`;
  if (windowsWorkdir && /^\/[A-Za-z]:[\\/]/.test(href)) return href.slice(1);
  if (href.startsWith('/')) return href;
  if (WIN_ABS_RE.test(href)) return href;
  if (href.startsWith('\\\\')) return href;

  const isWin = workdir.includes('\\');
  const sep = isWin ? '\\' : '/';
  const trimmed = workdir.replace(/[\\/]+$/, '');
  const base = trimmed || (workdir.startsWith('/') ? '/' : workdir);
  const normalizedHref = isWin ? href.replace(/\//g, '\\') : href;
  return base === '/' ? `/${normalizedHref}` : `${base}${sep}${normalizedHref}`;
}

export function isUncPathOutsideWorkdir(workdir: string, absPath: string): boolean {
  const windowsWorkdir = WIN_ABS_RE.test(workdir) || /^[\\/]{2}/.test(workdir);
  const candidate = windowsWorkdir ? absPath.replace(/\//g, '\\') : absPath;
  if (!candidate.startsWith('\\\\')) return false;
  if (candidate.split(/[\\/]/).includes('..')) return true;
  const base = workdir.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const normalized = candidate.replace(/\//g, '\\').toLowerCase();
  return !(base.startsWith('\\\\') && normalized.startsWith(`${base}\\`));
}

export function dropDotSegments(p: string): string {
  const isAbs = p.startsWith('/');
  const segs = p.split('/').filter((s) => s !== '.' && s !== '');
  return (isAbs ? '/' : '') + segs.join('/');
}

function toWorkdirRelPosix(workdir: string, absPath: string): string | null {
  if (!workdir.startsWith('/') || !absPath.startsWith('/')) return null;
  if (absPath.split('/').includes('..')) return null;
  const base = workdir.replace(/\/+$/, '');
  if (!absPath.startsWith(`${base}/`)) return null;
  const rel = absPath.slice(base.length + 1);
  return rel.length > 0 ? rel : null;
}

export function toWorkdirRel(workdir: string, absPath: string): string | null {
  if (!workdir || !absPath) return null;
  if (workdir.startsWith('/')) {
    return toWorkdirRelPosix(workdir, dropDotSegments(absPath));
  }
  if (!WIN_ABS_RE.test(workdir) || !WIN_ABS_RE.test(absPath)) return null;
  const w = workdir.replace(/\\/g, '/').replace(/\/+$/, '');
  const a = dropDotSegments(absPath.replace(/\\/g, '/'));
  if (a.split('/').includes('..')) return null;
  if (!a.toLowerCase().startsWith(`${w.toLowerCase()}/`)) return null;
  const rel = a.slice(w.length + 1);
  return rel.length > 0 ? rel : null;
}

export function isAbsolutePathShape(p: string): boolean {
  return p.startsWith('/') || WIN_ABS_RE.test(p) || p.startsWith('\\\\');
}

export function pathDisplayName(p: string): string {
  const last = p.split(/[\\/]/).filter(Boolean).pop();
  return last ?? p;
}

export function canOpenChatPathChip(kind: 'file' | 'directory', relPath: string | null): boolean {
  return kind === 'file' || relPath !== null;
}

export function chatPathLabelReadsAsFileReference(
  label: string,
  candidate: ChatPathCandidate,
  originalUrl: string,
): boolean {
  const trimmed = label.trim();
  if (!trimmed || trimmed.includes('\n')) return false;
  if (trimmed === candidate.href || trimmed === originalUrl.trim()) return true;
  const baseName = pathDisplayName(candidate.href);
  if (trimmed === baseName) return true;
  if (candidate.line !== undefined) {
    if (trimmed === `${baseName}:${candidate.line}`) return true;
    if (candidate.column !== undefined && trimmed === `${baseName}:${candidate.line}:${candidate.column}`) {
      return true;
    }
  }
  const labelPath = splitChatPathLineSuffix(trimmed).href;
  return looksLikeFilePath(labelPath) || looksLikeBareFileReference(labelPath);
}

const BARE_PATH_CJK = '\\u4e00-\\u9fff\\u3400-\\u4dbf\\u3040-\\u30ff\\uac00-\\ud7af';
const BARE_PATH_SEG = `[A-Za-z0-9._~@+\\-${BARE_PATH_CJK}]+`;
const BARE_PATH_SEP = '\\\\/';
const BARE_PATH_ANCHOR = `(?:[A-Za-z]:[${BARE_PATH_SEP}]|\\.{1,2}[${BARE_PATH_SEP}]|[${BARE_PATH_SEP}])`;
const BARE_PATH_NO_HOME = '(?!~[\\\\/])';
const BARE_PATH_RIGHT_BOUNDARY = `(?![A-Za-z0-9_~@+\\-${BARE_PATH_CJK}${BARE_PATH_SEP}])`;
const BARE_PATH_BODY =
  `(?:${BARE_PATH_ANCHOR}(?:${BARE_PATH_SEG}[${BARE_PATH_SEP}])*`
  + `|(?:${BARE_PATH_SEG}[${BARE_PATH_SEP}])+)${BARE_PATH_SEG}\\.[A-Za-z0-9]{1,10}${BARE_PATH_RIGHT_BOUNDARY}`;
const BARE_PATH_LINE_SUFFIX = '(?::[1-9]\\d{0,6}(?::[1-9]\\d{0,6})?)?';
const BARE_PATH_LEFT_BOUNDARY = `(?<![A-Za-z0-9._~@+${BARE_PATH_CJK}${BARE_PATH_SEP}])`;
const BARE_PATH_RE_SOURCE =
  `${BARE_PATH_LEFT_BOUNDARY}${BARE_PATH_NO_HOME}(${BARE_PATH_BODY}${BARE_PATH_LINE_SUFFIX})`;

const TOKEN_CHAR_RE = new RegExp(`[A-Za-z0-9_~@+\\-${BARE_PATH_CJK}\\\\/]`);
const ALLOWED_BEFORE_RE = /[([{（【「『"'`:：,;，；、>]/;
const SEP_IN_RUN_RE = /[\\/]/;
const TRAILING_EXT_RE = /\.[A-Za-z0-9]{1,10}$/;

function startsMidPathToken(text: string, start: number): boolean {
  if (start === 0) return false;
  let runStart = start - 1;
  while (runStart >= 0 && !/\s/.test(text[runStart])) runStart -= 1;
  const runPrefix = text.slice(runStart + 1, start);
  if (runPrefix.length > 0) {
    return !ALLOWED_BEFORE_RE.test(text[start - 1]);
  }
  let i = start - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) i -= 1;
  if (i < 0 || i === start - 1) return false;
  let j = i;
  while (j >= 0 && !/\s/.test(text[j])) j -= 1;
  const prevRun = text.slice(j + 1, i + 1);
  if (!SEP_IN_RUN_RE.test(prevRun)) return false;
  return !TRAILING_EXT_RE.test(prevRun);
}

function endsMidPathToken(text: string, end: number): boolean {
  const next = text[end];
  if (next === undefined) return false;
  if (TOKEN_CHAR_RE.test(next)) return true;
  if (next === '.' || next === ':') {
    let i = end;
    while (text[i] === '.' || text[i] === ':') i += 1;
    const after = text[i];
    return after !== undefined && TOKEN_CHAR_RE.test(after);
  }
  return false;
}

export interface BareFilePathMatch {
  index: number;
  end: number;
  value: string;
}

export function findBareFilePathMatch(
  input: string,
  from: number,
  search?: (regex: RegExp) => RegExpExecArray | null,
): BareFilePathMatch | null {
  if (!input.includes('/') && !input.includes('\\')) return null;
  const re = new RegExp(BARE_PATH_RE_SOURCE, 'g');
  re.lastIndex = Math.max(0, from);
  let m: RegExpExecArray | null;
  while ((m = search ? search(re) : re.exec(input)) !== null) {
    const value = m[1];
    if (!looksLikeFilePath(splitChatPathLineSuffix(value).href)) continue;
    const index = m.index + (m[0].length - value.length);
    if (startsMidPathToken(input, index)) continue;
    if (endsMidPathToken(input, index + value.length)) continue;
    return { index, end: index + value.length, value };
  }
  return null;
}
