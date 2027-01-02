import { localMediaUrlPaths } from '../../shared/localMediaUrl';
import {
  classifyMarkdownHref,
  looksLikeDirectoryPath,
  looksLikeFilePath,
  normalizeXdtFileUrlForRenderer,
  resolveKnownLocalFileHref,
  type KnownLocalFileRef,
  type LocalHrefKind,
} from './localPathResolver';
import { detectRenderable } from './textPreview';

const HTTP_URL_RE = /^https?:\/\//i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_ABSOLUTE_PATH_RE = /^[a-z]:[\\/]/i;
const SANDBOX_HREF_RE = /^sandbox:\/*(?:([a-z]:[\\/][^\n]*)|(\/[^\n]*))$/i;
const URL_WITH_DOUBLE_SLASH_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const BARE_FILE_REF_RE = /^[^\s:<>()[\]{}"'`]+?\.[a-z0-9]{1,10}$/i;
const ABSOLUTE_PATH_SHAPE_RE = /^(?:file:\/\/|\/|[A-Za-z]:[\\/])/i;
const POSITIVE_LINE_NUMBER_RE = /^[1-9]\d{0,6}$/;
const LINE_RANGE_SUFFIX_RE = /^([1-9]\d{0,6})-([1-9]\d{0,6})$/;
const LINE_ANCHOR_SUFFIX_RE =
  /#L([1-9]\d{0,6})(?:[C:]([1-9]\d{0,6}))?(?:-L?([1-9]\d{0,6})(?:[C:]([1-9]\d{0,6}))?)?$/;

export type MarkdownLocalKind = 'image' | 'model' | 'text' | 'directory';

interface MarkdownDocumentFallbacks {
  files?: readonly KnownLocalFileRef[];
}

const MARKDOWN_FRAGMENT_RE = /\.(?:md|markdown|mdown|mkd|mdx)#(?=.)/i;
const MARKDOWN_SUFFIX_RE = /\.(?:md|markdown|mdown|mkd|mdx)$/i;
const MAX_DOCUMENT_FALLBACKS = 512;
const MAX_DOCUMENT_FALLBACK_PATH_CHARS = 2 * 1024 * 1024;

export function* markdownDocumentFallbacks(raw: string, files?: readonly KnownLocalFileRef[]) {
  let count = 0;
  let totalPathLength = 0;
  for (let hash = raw.lastIndexOf('#', raw.length - 2); hash > 0; hash = raw.lastIndexOf('#', hash - 1)) {
    if (!MARKDOWN_SUFFIX_RE.test(raw.slice(Math.max(0, hash - 9), hash))) continue;
    if (count >= MAX_DOCUMENT_FALLBACKS || totalPathLength + hash > MAX_DOCUMENT_FALLBACK_PATH_CHARS) return;
    count += 1;
    totalPathLength += hash;
    const href = raw.slice(0, hash);
    if (detectRenderable(href).kind !== 'markdown') continue;
    yield {
      href,
      fragmentStart: hash + 1,
      knownPath: /[\\/]|%2f|%5c/i.test(href)
        ? null
        : resolveKnownLocalFileHref(href.replaceAll('#', '%23'), files),
    };
  }
}

export function decodeMarkdownFragment(raw: string, start: number): string {
  return decodeAnchorId(raw.slice(start));
}

export type MarkdownTarget =
  | { kind: 'external'; href: string }
  | { kind: 'anchor'; id: string; href: string }
  | { kind: 'audio'; href: string }
  | { kind: 'local-image-url'; href: string }
  | {
      kind: 'resolved-local';
      href: string;
      absPath: string;
      localKind: MarkdownLocalKind;
      line?: number;
      column?: number;
      fragment?: string;
    }
  | {
      kind: 'local-candidate';
      href: string;
      originalHref: string;
      documentFallbacks?: MarkdownDocumentFallbacks;
      attachmentFallback?: string;
      localKind: MarkdownLocalKind;
      line?: number;
      column?: number;
    }
  | {
      kind: 'code-reference';
      href: string;
      reason: 'directory' | 'path-like-unsupported' | 'unsupported-scheme';
    }
  | {
      kind: 'plain-text';
      href: string;
      reason: 'empty' | 'unsupported-scheme' | 'not-a-target';
    };

export interface ParsedLineSuffix {
  href: string;
  line?: number;
  column?: number;
}

export function splitLocalLineSuffix(raw: string, allowFragment = true): ParsedLineSuffix {
  const href = raw.trim();
  if (!href) return { href };
  if (URL_WITH_DOUBLE_SLASH_RE.test(href) && !href.toLowerCase().startsWith('file://')) {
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

export function looksLikeBareFileReference(value: string): boolean {
  if (!value || value.includes('\n')) return false;
  if (hasUnsupportedScheme(value)) return false;
  if (looksLikeDirectoryPath(value)) return false;
  return BARE_FILE_REF_RE.test(value);
}

function hasUnsupportedScheme(value: string): boolean {
  if (WINDOWS_ABSOLUTE_PATH_RE.test(value)) return false;
  if (value.toLowerCase().startsWith('file://')) return false;
  return SCHEME_RE.test(value);
}

export function normalizeSandboxHref(raw: string): string {
  const m = raw.match(SANDBOX_HREF_RE);
  if (!m) return raw;
  return m[1] ?? m[2] ?? raw;
}

function decodeAnchorId(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function toMarkdownLocalKind(kind: LocalHrefKind): MarkdownLocalKind | null {
  if (kind === 'image-local') return 'image';
  if (kind === 'model-local') return 'model';
  if (kind === 'text-local') return 'text';
  return null;
}

function classifyLocalCandidate(
  originalHref: string,
  href: string,
  localKind: MarkdownLocalKind,
  files?: readonly KnownLocalFileRef[],
  allowFragment = true,
  directoryHref = href,
): MarkdownTarget {
  const knownPath = resolveKnownLocalFileHref(href, files);
  const lineInfo = splitLocalLineSuffix(originalHref, allowFragment);
  const hasRelativeDirectory = /[\\/]|%2f|%5c/i.test(directoryHref) &&
    !/^(?:file:\/\/|[\\/]|[a-z]:[\\/]|~[\\/]|%2f|%5c)/i.test(directoryHref);
  if (knownPath && !hasRelativeDirectory) {
    return {
      kind: 'resolved-local',
      href,
      absPath: knownPath,
      localKind,
      ...(lineInfo.line !== undefined ? { line: lineInfo.line } : {}),
      ...(lineInfo.column !== undefined ? { column: lineInfo.column } : {}),
    };
  }
  return {
    kind: 'local-candidate',
    href,
    originalHref,
    ...(knownPath && hasRelativeDirectory ? { attachmentFallback: knownPath } : {}),
    localKind,
    ...(lineInfo.line !== undefined ? { line: lineInfo.line } : {}),
    ...(lineInfo.column !== undefined ? { column: lineInfo.column } : {}),
  };
}

export function isAmbiguousPathShape(href: string, originalHref?: string): boolean {
  const raw = originalHref ?? href;
  if (looksLikeDirectoryPath(raw)) return false;
  if (ABSOLUTE_PATH_SHAPE_RE.test(raw)) return false;
  return !looksLikeFilePath(href);
}

export type RemoteLitDecision = { lit: false } | { lit: true; kind: 'file' | 'directory'; useAttachment?: boolean };

export function decideRemoteLit(
  verdict: 'file' | 'directory' | 'nonfile' | 'forbidden' | 'unknown' | undefined,
  href: string,
  originalHref?: string,
  resolvedKind?: 'file' | 'directory',
  hasAttachmentFallback = false,
): RemoteLitDecision {
  if (verdict === 'nonfile' && hasAttachmentFallback) return { lit: true, kind: 'file', useAttachment: true };
  if (verdict === 'file') return { lit: true, kind: 'file' };
  if (verdict === 'directory') return { lit: true, kind: 'directory' };
  if (verdict === 'unknown' && resolvedKind) return { lit: true, kind: resolvedKind };
  if (verdict === 'unknown' && !isAmbiguousPathShape(href, originalHref)) {
    const dirShape = looksLikeDirectoryPath(originalHref ?? href);
    return { lit: true, kind: dirShape ? 'directory' : 'file' };
  }
  return { lit: false };
}

export function classifyMarkdownLinkTarget(
  href: string | undefined,
  files?: readonly KnownLocalFileRef[],
  allowDocumentFragment = true,
): MarkdownTarget {
  let raw = normalizeSandboxHref(href?.trim() ?? '');
  let managedFile = false;
  if (raw.startsWith('xdt-file://')) {
    let [filePath] = localMediaUrlPaths(raw);
    if (filePath && /^\/[A-Za-z]:\//.test(filePath)) filePath = filePath.slice(1);
    if (
      filePath &&
      !/\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(filePath) &&
      (filePath.startsWith('/') || WINDOWS_ABSOLUTE_PATH_RE.test(filePath))
    ) {
      raw = filePath;
      managedFile = true;
    }
  }
  if (!raw) return { kind: 'plain-text', href: raw, reason: 'empty' };

  if (raw.startsWith('#')) return { kind: 'anchor', id: decodeAnchorId(raw.slice(1)), href: raw };
  if (raw.startsWith('xdt-audio://')) return { kind: 'audio', href: raw };
  if (raw.startsWith('xdt-image://') || raw.startsWith('xdt-file://')) {
    return {
      kind: 'local-image-url',
      href: raw.startsWith('xdt-file://') ? normalizeXdtFileUrlForRenderer(raw) : raw,
    };
  }
  if (HTTP_URL_RE.test(raw)) return { kind: 'external', href: raw };

  if (hasUnsupportedScheme(raw)) {
    return { kind: 'plain-text', href: raw, reason: 'unsupported-scheme' };
  }

  const lineInfo = splitLocalLineSuffix(raw, !managedFile);
  const localHref = lineInfo.href;
  if (allowDocumentFragment && !managedFile && lineInfo.line === undefined) {
    if (MARKDOWN_FRAGMENT_RE.test(raw)) {
      return { kind: 'local-candidate', href: raw, originalHref: raw, localKind: 'text', documentFallbacks: { files } };
    }
  }
  const localKind = toMarkdownLocalKind(classifyMarkdownHref(localHref));
  if (localKind) {
    return classifyLocalCandidate(raw, localHref, localKind, files, !managedFile);
  }

  if (classifyMarkdownHref(localHref) === 'directory' || looksLikeDirectoryPath(localHref)) {
    const stripped = localHref.replace(/[\\/]+$/, '');
    if (stripped) return classifyLocalCandidate(raw, stripped, 'text', files, !managedFile);
    return { kind: 'code-reference', href: localHref, reason: 'directory' };
  }

  if (looksLikeBareFileReference(localHref) || looksLikeFilePath(localHref)) {
    return { kind: 'code-reference', href: localHref, reason: 'path-like-unsupported' };
  }

  return { kind: 'plain-text', href: raw, reason: 'not-a-target' };
}

export function classifyInlineCodeTarget(text: string): MarkdownTarget | null {
  const raw = text.trim();
  if (!raw || raw !== text || raw.includes('\n')) return null;
  if (hasUnsupportedScheme(raw)) return null;

  const lineInfo = splitLocalLineSuffix(raw);
  const href = lineInfo.href;
  if (looksLikeDirectoryPath(href)) {
    const stripped = href.replace(/[\\/]+$/, '');
    if (!stripped) return null;
    return {
      kind: 'local-candidate',
      href: stripped,
      originalHref: raw,
      localKind: 'text',
    };
  }
  const localKind = toMarkdownLocalKind(classifyMarkdownHref(href));
  if (!looksLikeFilePath(href) && !looksLikeBareFileReference(href) && !localKind) return null;

  if (!localKind) return { kind: 'code-reference', href, reason: 'path-like-unsupported' };
  return {
    kind: 'local-candidate',
    href,
    originalHref: raw,
    localKind,
    ...(lineInfo.line !== undefined ? { line: lineInfo.line } : {}),
    ...(lineInfo.column !== undefined ? { column: lineInfo.column } : {}),
  };
}
