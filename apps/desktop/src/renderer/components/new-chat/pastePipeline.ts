import {
  parseSessionDeepLinkHref,
  parseProjectDeepLinkHref,
  projectDisplayName,
  findMarkdownLabelStart,
  unescapeMarkdownLabelBrackets,
  SESSION_DEEP_LINK_RE_SOURCE,
  PROJECT_DEEP_LINK_RE_SOURCE,
} from '@/lib/deepLink';
import { textContainsDeepLink } from '../../../shared/deepLinkSchemes';

import type { MentionChipAttrs } from './MentionChipNode';
import { sanitizeSessionChipTitle } from './sessionLinkPaste';

export { LONG_PASTE_LINE_THRESHOLD, LONG_PASTE_CHAR_THRESHOLD, LONG_PASTE_MAX_CHARS, isLongPasteText, countPasteLines } from './longPasteText';

export function htmlCarriesOwnChipMarkup(html: string): boolean {
  return /data-(?:mention-chip|pasted-text-chip|composer-quote|quick-start-pill)/i.test(html);
}



export type PastedContentSegment =
  | { kind: 'text'; text: string }
  | { kind: 'session'; href: string; label: string | null }
  | { kind: 'project'; href: string; label: string | null }
  | { kind: 'path'; path: string };

const TRAILING_PUNCT_RE = /[.,;:!?]+$/;

const PATH_CANDIDATE_RE =
  /(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|\u2000-\u206F\u3000-\u303F\uFE30-\uFE4F\uFF00-\uFFEF]+/g;

export function trimPathCandidate(raw: string): string {
  let out = raw;
  for (;;) {
    const next = out
      .replace(TRAILING_PUNCT_RE, '')
      .replace(/[)\]}]+$/, '')
      .replace(/(?::\d+){1,2}$/, '')
      .replace(/[\\/]+$/, '');
    if (next === out) return out;
    out = next;
  }
}

export interface SegmentPastedContentOptions {
  workingDir?: string | null;
}

function normalizeWinCompare(p: string): string {
  return p.toLowerCase().replace(/\\/g, '/');
}

function isWithinWorkingDir(candidate: string, workingDir: string): boolean {
  const winLike = /^[A-Za-z]:[\\/]/.test(workingDir);
  const a = winLike ? normalizeWinCompare(candidate) : candidate;
  const b = winLike ? normalizeWinCompare(workingDir) : workingDir;
  const base = b.replace(/[\\/]+$/, '');
  if (!a.startsWith(base)) return false;
  const next = a.charAt(base.length);
  return next === '/' || next === '\\';
}

export function toWorkdirRelativePath(candidate: string, workingDir: string): string {
  const base = workingDir.replace(/[\\/]+$/, '');
  return candidate.slice(base.length + 1).replace(/\\/g, '/');
}

export function segmentPastedContent(
  text: string,
  options: SegmentPastedContentOptions = {},
): PastedContentSegment[] | null {
  const deepLinkSegments = segmentDeepLinks(text);
  const workingDir = options.workingDir?.trim() || null;

  if (deepLinkSegments) return deepLinkSegments;

  const winLike = workingDir ? /^[A-Za-z]:[\\/]/.test(workingDir) : false;
  const containsWorkdir = workingDir
    ? (winLike ? text.toLowerCase().replace(/\\/g, '/') : text).includes(
        (winLike ? workingDir.toLowerCase().replace(/\\/g, '/') : workingDir).replace(/[\\/]+$/, ''),
      )
    : false;
  if (!workingDir || !containsWorkdir) return null;
  const pathSegments = segmentPathCandidates(text, workingDir);
  if (!pathSegments) return null;
  const paths = pathSegments.filter((seg) => seg.kind === 'path');
  const hasOnlySurroundingWhitespace = pathSegments.every(
    (seg) => seg.kind === 'path' || (seg.kind === 'text' && seg.text.trim().length === 0),
  );
  return paths.length === 1 && hasOnlySurroundingWhitespace ? pathSegments : null;
}

function segmentDeepLinks(text: string): PastedContentSegment[] | null {
  if (!textContainsDeepLink(text)) return null;
  interface Candidate {
    start: number;
    end: number;
    seg: PastedContentSegment;
  }
  const candidates: Candidate[] = [];
  const mdClose = new RegExp(
    `\\]\\((?:(${SESSION_DEEP_LINK_RE_SOURCE})|(${PROJECT_DEEP_LINK_RE_SOURCE}))\\)`,
    'g',
  );
  let m: RegExpExecArray | null;
  while ((m = mdClose.exec(text)) !== null) {
    const kind = m[1] !== undefined ? ('session' as const) : ('project' as const);
    const href = m[1] ?? m[2];
    const valid =
      kind === 'session' ? parseSessionDeepLinkHref(href) : parseProjectDeepLinkHref(href);
    if (!valid) continue;
    const open = findMarkdownLabelStart(text, m.index);
    if (open < 0) continue;
    const raw = unescapeMarkdownLabelBrackets(text.slice(open + 1, m.index)).trim();
    candidates.push({
      start: open,
      end: m.index + m[0].length,
      seg: { kind, href, label: raw && raw !== href ? raw : null },
    });
  }
  const bareRe = new RegExp(
    `(${SESSION_DEEP_LINK_RE_SOURCE})|(${PROJECT_DEEP_LINK_RE_SOURCE})`,
    'g',
  );
  while ((m = bareRe.exec(text)) !== null) {
    const kind = m[1] !== undefined ? ('session' as const) : ('project' as const);
    const bare = m[0].replace(TRAILING_PUNCT_RE, '');
    const valid =
      kind === 'session' ? parseSessionDeepLinkHref(bare) : parseProjectDeepLinkHref(bare);
    if (!valid) continue;
    candidates.push({
      start: m.index,
      end: m.index + bare.length,
      seg: { kind, href: bare, label: null },
    });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);
  const segments: PastedContentSegment[] = [];
  let cursor = 0;
  for (const c of candidates) {
    if (c.start < cursor) continue;
    if (c.start > cursor) segments.push({ kind: 'text', text: text.slice(cursor, c.start) });
    segments.push(c.seg);
    cursor = c.end;
  }
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) });
  return segments;
}

function segmentPathCandidates(
  text: string,
  workingDir: string,
): PastedContentSegment[] | null {
  PATH_CANDIDATE_RE.lastIndex = 0;
  const segments: PastedContentSegment[] = [];
  let cursor = 0;
  let matchedAny = false;
  let m: RegExpExecArray | null;
  while ((m = PATH_CANDIDATE_RE.exec(text)) !== null) {
    const trimmed = trimPathCandidate(m[0]);
    if (!trimmed || !isWithinWorkingDir(trimmed, workingDir)) continue;
    if (m.index > cursor) segments.push({ kind: 'text', text: text.slice(cursor, m.index) });
    segments.push({ kind: 'path', path: trimmed });
    matchedAny = true;
    cursor = m.index + trimmed.length;
    cursor += /^[\\/]+/.exec(text.slice(cursor))?.[0].length ?? 0;
    PATH_CANDIDATE_RE.lastIndex = cursor;
  }
  if (!matchedAny) return null;
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) });
  return segments;
}

export function pastedProjectChipAttrs(
  seg: Extract<PastedContentSegment, { kind: 'project' }>,
): MentionChipAttrs {
  const target = parseProjectDeepLinkHref(seg.href);
  const fallback = target ? projectDisplayName(target.workingDir) : seg.href;
  const label = seg.label ? sanitizeSessionChipTitle(seg.label) : '';
  return label
    ? { kind: 'project', label, path: seg.href, titled: true }
    : { kind: 'project', label: fallback, path: seg.href, titled: false };
}

export function serializeProjectChipText(attrs: MentionChipAttrs): string {
  return attrs.titled && attrs.label ? `[${attrs.label}](${attrs.path})` : attrs.path;
}
