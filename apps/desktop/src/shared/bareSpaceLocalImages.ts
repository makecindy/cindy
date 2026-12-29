import type { Nodes, PhrasingContent, Root } from 'mdast';
import type { Point, Position } from 'unist';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { disableGfmAutolinkLiterals } from './markdownPreviewText';

export interface BareSpaceLocalImage {
  start: number;
  end: number;
  alt: string;
  url: string;
  title: string | null;
}

export interface BareSpaceLocalLink {
  kind: 'link';
  start: number;
  end: number;
  label: string;
  url: string;
  title: string | null;
}

export type BareSpaceLocalDestination =
  | (BareSpaceLocalImage & { kind: 'image' })
  | BareSpaceLocalLink;

interface CodeRange {
  start: number;
  end: number;
}

interface ScannedMatch {
  kind: 'image' | 'link';
  start: number;
  end: number;
  label: string;
  url: string;
  title: string | null;
}

interface RecoveryMode {
  includeLinks: boolean;
  includeFileUrlImages: boolean;
}

const MAX_DESTINATION_LENGTH = 4_096;
const QUOTED_TITLE_RE = /^(.*\S)[ \t]+(["'])((?:[^\n\\]|\\.)*)\2$/;
const PAREN_TITLE_RE = /^(.*\S)[ \t]+\(([^()\n]*)\)$/;
const FILE_LOCAL_PREFIX_RE = /^file:\/\/(?:\/(?![\\/])|localhost\/(?![\\/])|[A-Za-z]:[\\/])/i;
const HOSTLESS_MEDIA_PREFIX_RE = /^(?:xdt-image|xdt-file):\/\/\/(?![\\/])/i;
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const WIN_DRIVE_DESTINATION_RE =
  /^(?:[A-Za-z]:[\\/]|(?:file:\/\/(?:\/|localhost\/)?|(?:xdt-image|xdt-file):\/\/\/)[A-Za-z]:[\\/])/i;
const POSIX_ABS_PREFIX_RE = /^\/(?![\\/\s])/;
const CANDIDATE_LOCAL_PREFIX_RE =
  /^(?:file:\/\/(?:\/(?![\\/])|localhost\/(?![\\/])|[A-Za-z]:[\\/])|(?:xdt-image|xdt-file):\/\/\/(?![\\/])|[A-Za-z]:[\\/]|\/(?![\\/\s]))/i;
const UNSAFE_URL_TAIL_RE = /^(?:%2f|%5c|%3f%3f[\\/%])/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const IMAGE_EXTENSION_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|heic|heif|avif)$/i;
const FILE_EXTENSION_RE = /\.[A-Za-z0-9]{1,10}$/;
const POSIX_SLASH_ADJACENT_SPACE_RE = /\s\/|\/\s/;
const LINE_ANCHOR_SUFFIX_RE =
  /#L[1-9]\d{0,6}(?:[C:][1-9]\d{0,6})?(?:-L?[1-9]\d{0,6}(?:[C:][1-9]\d{0,6})?)?$/;
const COLON_LINE_SUFFIX_RE =
  /:(?:[1-9]\d{0,6}-[1-9]\d{0,6}|[1-9]\d{0,6}(?::[1-9]\d{0,6})?)$/;
const PLAIN_LABEL_RE = /^[^\\`*_<>&[\]~]+$/;

const inlineParser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkCjkFriendly)
  .use(disableGfmAutolinkLiterals)
  .freeze();

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 1;
}

function normalizeLocalUrlScheme(destination: string): string {
  return destination.replace(/^(file|xdt-image|xdt-file):\/\//i, (match) => match.toLowerCase());
}

function fileUrlPathTail(destination: string): string | null {
  if (/^file:\/\/localhost\//i.test(destination)) return destination.slice('file://localhost/'.length);
  if (/^file:\/\/\//i.test(destination)) return destination.slice('file:///'.length);
  if (/^file:\/\/[A-Za-z]:[\\/]/i.test(destination)) return destination.slice('file://'.length);
  return null;
}

function hostlessMediaPathTail(destination: string): string | null {
  const match = /^(?:xdt-image|xdt-file):\/\/\//i.exec(destination);
  return match ? destination.slice(match[0].length) : null;
}

function stripLineSuffix(destination: string): string {
  const anchor = LINE_ANCHOR_SUFFIX_RE.exec(destination);
  if (anchor && anchor.index > 0) return destination.slice(0, anchor.index);
  const colon = COLON_LINE_SUFFIX_RE.exec(destination);
  if (colon && colon.index > 2) return destination.slice(0, colon.index);
  return destination;
}

function isValidBareSpaceImageDestination(
  destination: string,
  includeFileUrlImages: boolean,
): boolean {
  if (!/[ \t]/.test(destination) || CONTROL_CHAR_RE.test(destination)) return false;
  if (!IMAGE_EXTENSION_RE.test(destination)) return false;
  if (FILE_LOCAL_PREFIX_RE.test(destination)) {
    if (!includeFileUrlImages) return false;
    const tail = fileUrlPathTail(destination);
    return tail !== null && tail.length > 0 && !/^\s/.test(tail) && !UNSAFE_URL_TAIL_RE.test(tail);
  }
  if (HOSTLESS_MEDIA_PREFIX_RE.test(destination)) {
    const tail = hostlessMediaPathTail(destination);
    return tail !== null && tail.length > 0 && !/^\s/.test(tail) && !UNSAFE_URL_TAIL_RE.test(tail);
  }
  return POSIX_ABS_PREFIX_RE.test(destination) || WIN_DRIVE_PREFIX_RE.test(destination);
}

function isValidBareSpaceLinkDestination(destination: string): boolean {
  if (!/[ \t]/.test(destination) || CONTROL_CHAR_RE.test(destination)) return false;
  const basePath = stripLineSuffix(destination);
  if (!basePath || !/[ \t]/.test(basePath)) return false;
  if (FILE_LOCAL_PREFIX_RE.test(basePath)) {
    const tail = fileUrlPathTail(basePath);
    return tail !== null && tail.length > 0 && !/^\s/.test(tail) && !UNSAFE_URL_TAIL_RE.test(tail);
  }
  if (/^xdt-file:\/\/\/(?![\\/])/i.test(basePath)) {
    const tail = hostlessMediaPathTail(basePath);
    return tail !== null && tail.length > 0 && !/^\s/.test(tail) && !UNSAFE_URL_TAIL_RE.test(tail);
  }
  if (WIN_DRIVE_PREFIX_RE.test(basePath)) {
    return basePath.length > 3 && !/^\s/.test(basePath.slice(3));
  }
  if (POSIX_ABS_PREFIX_RE.test(basePath)) {
    if (basePath.includes('//') || POSIX_SLASH_ADJACENT_SPACE_RE.test(basePath)) return false;
    return FILE_EXTENSION_RE.test(basePath) || basePath.indexOf('/', 1) > 1;
  }
  return false;
}

function findCodeRangeAt(codeRanges: readonly CodeRange[], index: number): CodeRange | null {
  let lo = 0;
  let hi = codeRanges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = codeRanges[mid]!;
    if (index < range.start) hi = mid - 1;
    else if (index >= range.end) lo = mid + 1;
    else return range;
  }
  return null;
}

function nextCodeRangeStartAfter(codeRanges: readonly CodeRange[], index: number): number {
  let lo = 0;
  let hi = codeRanges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (codeRanges[mid]!.end <= index) lo = mid + 1;
    else hi = mid;
  }
  if (lo < codeRanges.length) {
    const range = codeRanges[lo]!;
    return range.start <= index ? index : range.start;
  }
  return Infinity;
}

function matchQuotedTitleTail(text: string, quoteIndex: number, scanEnd: number): number {
  const quote = text[quoteIndex]!;
  for (let j = quoteIndex + 1; j < scanEnd; j++) {
    const ch = text[j]!;
    if (ch === '\n' || ch === '<' || ch === '>') return -1;
    if (ch === '\\') {
      j++;
      continue;
    }
    if (ch === quote) {
      let after = j + 1;
      while (after < scanEnd && (text[after] === ' ' || text[after] === '\t')) after++;
      return after < scanEnd && text[after] === ')' ? after : -1;
    }
  }
  return -1;
}

function scanBalancedDestination(
  text: string,
  destStart: number,
  codeRanges: readonly CodeRange[],
  noCloseParenBefore: number,
): {
  rawDestination: string;
  closeIndex: number;
  noCloseParenUntil: number;
  windowsBackslashPath: boolean;
} | null {
  let start = destStart;
  while (start < text.length && (text[start] === ' ' || text[start] === '\t')) start++;
  if (start >= text.length || start < noCloseParenBefore) return null;
  const limit = Math.min(text.length, start + MAX_DESTINATION_LENGTH);
  const codeLimit = nextCodeRangeStartAfter(codeRanges, destStart);
  if (codeLimit <= start) return null;
  const prefixSample = text.slice(start, Math.min(limit, start + 32));
  if (!CANDIDATE_LOCAL_PREFIX_RE.test(prefixSample)) return null;

  const windowsBackslashPath = WIN_DRIVE_DESTINATION_RE.test(prefixSample);
  let depth = 0;
  let sawCloseParen = false;
  const scanEnd = Math.min(limit, codeLimit);
  for (let i = start; i < scanEnd; i++) {
    const ch = text[i]!;
    if (ch === '\n' || ch === '<' || ch === '>') {
      return {
        rawDestination: '',
        closeIndex: -1,
        noCloseParenUntil: !sawCloseParen && ch === '\n' ? i : noCloseParenBefore,
        windowsBackslashPath,
      };
    }
    if (
      !windowsBackslashPath &&
      ch === '\\' &&
      i + 1 < scanEnd &&
      (text[i + 1] === '(' || text[i + 1] === ')')
    ) {
      i++;
      continue;
    }
    if (
      depth === 0 &&
      (ch === '"' || ch === "'") &&
      i > start &&
      (text[i - 1] === ' ' || text[i - 1] === '\t')
    ) {
      const titleCloseIndex = matchQuotedTitleTail(text, i, scanEnd);
      if (titleCloseIndex >= 0) {
        return {
          rawDestination: text.slice(start, titleCloseIndex),
          closeIndex: titleCloseIndex,
          noCloseParenUntil: noCloseParenBefore,
          windowsBackslashPath,
        };
      }
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      sawCloseParen = true;
      if (depth === 0) {
        return {
          rawDestination: text.slice(start, i),
          closeIndex: i,
          noCloseParenUntil: noCloseParenBefore,
          windowsBackslashPath,
        };
      }
      depth--;
    }
  }
  return {
    rawDestination: '',
    closeIndex: -1,
    noCloseParenUntil: !sawCloseParen && scanEnd === text.length ? text.length : noCloseParenBefore,
    windowsBackslashPath,
  };
}

function decodeMarkdownDestination(destination: string, windowsBackslashPath: boolean): string {
  if (!destination.includes('&') && (windowsBackslashPath || !destination.includes('\\'))) {
    return destination;
  }
  let encoded = windowsBackslashPath ? destination.replace(/\\/g, '\\\\') : destination;
  let trailingBackslashes = 0;
  for (let i = encoded.length - 1; i >= 0 && encoded[i] === '\\'; i--) trailingBackslashes++;
  if (trailingBackslashes % 2 === 1) encoded += '\\';
  const parsed = inlineParser.parse(`[x](<${encoded}>)`).children;
  const first = parsed[0];
  if (
    parsed.length === 1 &&
    first?.type === 'paragraph' &&
    first.children.length === 1 &&
    first.children[0]?.type === 'link'
  ) {
    return first.children[0].url;
  }
  return windowsBackslashPath ? destination : destination.replace(/\\([()])/g, '$1');
}

function splitDestinationAndTitle(
  raw: string,
  isImageSyntax: boolean,
  windowsBackslashPath: boolean,
): { destination: string; title: string | null } {
  let destination = raw.trim();
  let title: string | null = null;
  const quoted = destination.match(QUOTED_TITLE_RE);
  if (quoted) {
    destination = quoted[1]!;
    title = quoted[3]!.replace(/\\([\\"'])/g, '$1');
  } else {
    const parenthesized = destination.match(PAREN_TITLE_RE);
    if (parenthesized) {
      const candidate = parenthesized[1]!;
      const decodedCandidate = decodeMarkdownDestination(candidate, windowsBackslashPath);
      const looksLikeFile = isImageSyntax
        ? IMAGE_EXTENSION_RE.test(decodedCandidate)
        : FILE_EXTENSION_RE.test(stripLineSuffix(decodedCandidate));
      if (looksLikeFile) {
        destination = candidate;
        title = parenthesized[2]!;
      }
    }
  }
  destination = decodeMarkdownDestination(destination, windowsBackslashPath);
  return { destination, title };
}

function extractPlainAlt(rawLabel: string): string {
  if (PLAIN_LABEL_RE.test(rawLabel)) return rawLabel;
  const parsed = inlineParser.parse(rawLabel).children;
  const first = parsed[0];
  if (parsed.length !== 1 || first?.type !== 'paragraph') {
    return rawLabel.replace(/\\([\\[\]])/g, '$1');
  }
  const parts: string[] = [];
  visit(first, (node) => {
    if (node.type === 'text' || node.type === 'inlineCode') parts.push(node.value);
  });
  return parts.join('');
}

function findBareSpaceDestinations(
  text: string,
  codeRanges: readonly CodeRange[],
  mode: RecoveryMode,
): ScannedMatch[] {
  if (!mode.includeLinks && !text.includes('![')) return [];
  if (!text.includes('](')) return [];

  const found: ScannedMatch[] = [];
  const stack: number[] = [];
  let noCloseParenBefore = -1;
  let i = 0;
  while (i < text.length) {
    const codeRange = findCodeRangeAt(codeRanges, i);
    if (codeRange) {
      i = codeRange.end;
      continue;
    }
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\n') {
      stack.length = 0;
      i++;
      continue;
    }
    if (ch === '[') {
      stack.push(i);
      i++;
      continue;
    }
    if (ch === ']') {
      const openIdx = stack.pop();
      if (openIdx === undefined || text[i + 1] !== '(' || findCodeRangeAt(codeRanges, i + 1)) {
        i++;
        continue;
      }
      const isImageSyntax =
        openIdx > 0 &&
        text[openIdx - 1] === '!' &&
        !isEscaped(text, openIdx - 1) &&
        !findCodeRangeAt(codeRanges, openIdx - 1);
      if (!isImageSyntax && (!mode.includeLinks || i === openIdx + 1)) {
        i++;
        continue;
      }
      const scanned = scanBalancedDestination(text, i + 2, codeRanges, noCloseParenBefore);
      if (scanned) noCloseParenBefore = Math.max(noCloseParenBefore, scanned.noCloseParenUntil);
      if (!scanned || scanned.closeIndex < 0) {
        i++;
        continue;
      }
      const { destination, title } = splitDestinationAndTitle(
        scanned.rawDestination,
        isImageSyntax,
        scanned.windowsBackslashPath,
      );
      const valid = isImageSyntax
        ? isValidBareSpaceImageDestination(destination, mode.includeFileUrlImages)
        : isValidBareSpaceLinkDestination(destination);
      if (!valid) {
        i++;
        continue;
      }
      const matchStart = isImageSyntax ? openIdx - 1 : openIdx;
      const rawLabel = text.slice(openIdx + 1, i);
      found.push({
        kind: isImageSyntax ? 'image' : 'link',
        start: matchStart,
        end: scanned.closeIndex + 1,
        label: isImageSyntax ? extractPlainAlt(rawLabel) : rawLabel,
        url: normalizeLocalUrlScheme(destination),
        title,
      });
      stack.length = 0;
      i = scanned.closeIndex + 1;
      continue;
    }
    i++;
  }
  return found;
}

type PositionedInline = {
  node: PhrasingContent;
  start: number;
  end: number;
  plainText?: boolean;
};

function advancePoint(source: string, anchor: Point, fromOffset: number, toOffset: number): Point {
  let line = anchor.line;
  let column = anchor.column;
  for (let i = fromOffset; i < toOffset; i++) {
    if (source[i] === '\n') {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column, offset: toOffset };
}

function matchPosition(
  source: string,
  anchorNode: PositionedInline,
  matchStart: number,
  matchEnd: number,
): Position | undefined {
  const anchorStart = anchorNode.node.position?.start;
  if (!anchorStart) return undefined;
  const start = advancePoint(source, anchorStart, anchorNode.start, matchStart);
  const end = advancePoint(source, start, matchStart, matchEnd);
  return { start, end };
}

function literalGfmAutolinkText(node: PhrasingContent): string | null {
  if (node.type !== 'link' || node.title != null || node.children.length !== 1) return null;
  const sole = node.children[0];
  if (sole?.type !== 'text') return null;
  const text = sole.value;
  if (node.url === `mailto:${text}` || node.url === `http://${text}` || node.url === text) {
    return text;
  }
  return null;
}

function isLiteralGfmAutolink(node: PhrasingContent, source: string): boolean {
  const text = literalGfmAutolinkText(node);
  if (text === null) return false;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start !== undefined && end !== undefined) {
    return source.slice(start, end) === text;
  }
  return true;
}

function canRecoverAcross(
  node: PhrasingContent,
  source: string,
  cache: WeakMap<PhrasingContent, boolean>,
): boolean {
  const cached = cache.get(node);
  if (cached !== undefined) return cached;
  let result = false;
  if (node.type === 'text' || node.type === 'inlineCode' || isLiteralGfmAutolink(node, source)) {
    result = true;
  } else if (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete') {
    result = node.children.every((child) => canRecoverAcross(child, source, cache));
  }
  cache.set(node, result);
  return result;
}

function collectDocumentCodeRanges(tree: Root): CodeRange[] {
  const ranges: CodeRange[] = [];
  visit(tree, 'inlineCode', (codeNode) => {
    const start = codeNode.position?.start.offset;
    const end = codeNode.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      ranges.push({ start, end });
    }
  });
  return ranges.sort((a, b) => a.start - b.start);
}

function sliceCodeRangesForRun(
  allCodeRanges: readonly CodeRange[],
  runStart: number,
  runEnd: number,
): CodeRange[] {
  if (allCodeRanges.length === 0) return [];
  let lo = 0;
  let hi = allCodeRanges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (allCodeRanges[mid]!.end <= runStart) lo = mid + 1;
    else hi = mid;
  }
  const out: CodeRange[] = [];
  for (let i = lo; i < allCodeRanges.length; i++) {
    const range = allCodeRanges[i]!;
    if (range.start >= runEnd) break;
    out.push({ start: range.start - runStart, end: range.end - runStart });
  }
  return out;
}

function parseInlinePhrasing(core: string): PhrasingContent[] | null {
  const parsed = inlineParser.parse(`x ${core}`).children;
  const first = parsed[0];
  if (parsed.length !== 1 || first?.type !== 'paragraph') return null;
  const children = first.children.slice();
  const leadNode = children[0];
  if (leadNode?.type !== 'text' || !leadNode.value.startsWith('x ')) return null;
  if (leadNode.value === 'x ') {
    children.shift();
  } else {
    children[0] = { type: 'text', value: leadNode.value.slice(2) };
  }
  return children;
}

function parseLinkLabelChildren(rawLabel: string): PhrasingContent[] {
  if (PLAIN_LABEL_RE.test(rawLabel)) return [{ type: 'text', value: rawLabel }];
  const lead = /^\s*/.exec(rawLabel)![0];
  const core = rawLabel.slice(lead.length).trimEnd();
  const trail = rawLabel.slice(lead.length + core.length);
  const inner = core ? parseInlinePhrasing(core) : [];
  if (!inner) {
    return [{ type: 'text', value: rawLabel }];
  }
  let hasNestedLink = false;
  for (const child of inner) {
    visit(child, (descendant) => {
      if (descendant.type === 'link' || descendant.type === 'linkReference') {
        hasNestedLink = true;
      }
      delete descendant.position;
    });
  }
  if (hasNestedLink) return [{ type: 'text', value: rawLabel }];
  return [
    ...(lead ? [{ type: 'text', value: lead } as const] : []),
    ...inner,
    ...(trail ? [{ type: 'text', value: trail } as const] : []),
  ];
}

function stripBlockquoteMarkers(fragment: string, blockquoteDepth: number): string {
  if (blockquoteDepth <= 0 || !fragment.includes('\n')) return fragment;
  let out = fragment;
  for (let i = 0; i < blockquoteDepth; i++) {
    out = out.replace(/(\r?\n)[ \t]*>[ \t]?/g, '$1');
  }
  return out;
}

function textFragment(
  source: string,
  item: PositionedInline,
  from: number,
  to: number,
  blockquoteDepth: number,
): PhrasingContent[] {
  if (from === item.start && to === item.end) return [item.node];
  if (from === to) return [];
  const fragment = stripBlockquoteMarkers(source.slice(from, to), blockquoteDepth);
  if (item.plainText === undefined) {
    item.plainText =
      item.node.type === 'text' &&
      item.node.value === stripBlockquoteMarkers(source.slice(item.start, item.end), blockquoteDepth);
  }
  if (item.plainText) return [{ type: 'text', value: fragment }];

  const lead = /^\s*/.exec(fragment)![0];
  const core = fragment.slice(lead.length).trimEnd();
  const trail = fragment.slice(lead.length + core.length);
  const children = core ? inlineParser.parse(core).children : [];
  const first = children[0];
  let inner: PhrasingContent[] = core ? [{ type: 'text', value: core }] : [];
  if (children.length === 1 && first?.type === 'paragraph') inner = first.children;
  for (const child of inner)
    visit(child, (descendant) => {
      delete descendant.position;
    });
  return [
    ...(lead ? [{ type: 'text', value: lead } as const] : []),
    ...inner,
    ...(trail ? [{ type: 'text', value: trail } as const] : []),
  ];
}

function isFormattingContainer(node: PhrasingContent): boolean {
  return node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete';
}

function runHasCrossNodeBoundarySyntax(run: readonly PositionedInline[], source: string): boolean {
  for (const item of run) {
    if (isFormattingContainer(item.node)) continue;
    const text = source.slice(item.start, item.end);
    if (text.includes('[') || text.includes(']') || text.includes('(') || text.includes(')')) {
      return true;
    }
  }
  return false;
}

function recoverRun(
  run: PositionedInline[],
  source: string,
  found: BareSpaceLocalDestination[],
  mode: RecoveryMode,
  allCodeRanges: readonly CodeRange[],
  blockquoteDepth: number,
): PhrasingContent[] {
  if (run.length === 1 && run[0]!.node.type !== 'text') return [run[0]!.node];
  if (!runHasCrossNodeBoundarySyntax(run, source)) return run.map(({ node }) => node);
  const start = run[0]!.start;
  const end = run.at(-1)!.end;
  const slice = source.slice(start, end);
  if ((!mode.includeLinks && !slice.includes('![')) || !slice.includes('](')) {
    return run.map(({ node }) => node);
  }
  const codeRanges = sliceCodeRangesForRun(allCodeRanges, start, end);
  const matches = findBareSpaceDestinations(slice, codeRanges, mode);
  if (!matches.length) return run.map(({ node }) => node);

  const matchSpans: Array<{ match: ScannedMatch; scanStart: number; scanEnd: number }> = [];
  const consumedNodes = new Set<number>();
  let probeStart = 0;
  let probeEnd = 0;
  for (const match of matches) {
    const matchStart = start + match.start;
    const matchEnd = start + match.end;
    while (run[probeStart]!.end <= matchStart) probeStart++;
    probeEnd = Math.max(probeStart, probeEnd);
    while (run[probeEnd]!.end < matchEnd) probeEnd++;
    const startType = run[probeStart]!.node.type;
    const endType = run[probeEnd]!.node.type;
    if (startType === 'inlineCode' || endType === 'inlineCode') continue;
    if (probeStart !== probeEnd) {
      for (let idx = probeStart; idx <= probeEnd; idx++) consumedNodes.add(idx);
    }
    matchSpans.push({ match, scanStart: probeStart, scanEnd: probeEnd });
  }

  const replacement: PhrasingContent[] = [];
  let childIndex = 0;
  let cursor = start;
  let anchorIndex = -1;
  let anchorOffset = 0;
  let anchorPoint: Point | undefined;
  for (const { match, scanStart, scanEnd } of matchSpans) {
    const matchStart = start + match.start;
    const matchEnd = start + match.end;
    const startType = run[scanStart]!.node.type;
    if (scanStart === scanEnd && startType !== 'text' && !consumedNodes.has(scanStart)) continue;
    while (childIndex < scanStart) {
      const child = run[childIndex++]!;
      replacement.push(...textFragment(source, child, cursor, child.end, blockquoteDepth));
      cursor = run[childIndex]!.start;
    }
    replacement.push(...textFragment(source, run[scanStart]!, cursor, matchStart, blockquoteDepth));
    let position: Position | undefined;
    if (anchorIndex === scanStart && anchorPoint && anchorOffset <= matchStart) {
      const startPoint = advancePoint(source, anchorPoint, anchorOffset, matchStart);
      const endPoint = advancePoint(source, startPoint, matchStart, matchEnd);
      position = { start: startPoint, end: endPoint };
      anchorPoint = endPoint;
      anchorOffset = matchEnd;
    } else {
      position = matchPosition(source, run[scanStart]!, matchStart, matchEnd);
      anchorIndex = scanStart;
      anchorPoint = position?.end;
      anchorOffset = matchEnd;
    }
    if (match.kind === 'image') {
      replacement.push({
        type: 'image',
        url: match.url,
        alt: match.label,
        title: match.title,
        ...(position ? { position } : {}),
      });
      found.push({
        kind: 'image',
        start: matchStart,
        end: matchEnd,
        url: match.url,
        alt: match.label,
        title: match.title,
      });
    } else {
      replacement.push({
        type: 'link',
        url: match.url,
        title: match.title,
        children: parseLinkLabelChildren(match.label),
        ...(position ? { position } : {}),
      });
      found.push({
        kind: 'link',
        start: matchStart,
        end: matchEnd,
        label: match.label,
        url: match.url,
        title: match.title,
      });
    }
    childIndex = scanEnd;
    cursor = matchEnd;
  }
  for (const child of run.slice(childIndex)) {
    replacement.push(...textFragment(source, child, cursor, child.end, blockquoteDepth));
    cursor = child.end;
  }
  return replacement;
}

function isRecoverableContainer(
  node: Nodes,
): node is Extract<Nodes, { type: 'paragraph' | 'heading' | 'tableCell' | 'emphasis' | 'strong' | 'delete' }> {
  return (
    node.type === 'paragraph' ||
    node.type === 'heading' ||
    node.type === 'tableCell' ||
    node.type === 'emphasis' ||
    node.type === 'strong' ||
    node.type === 'delete'
  );
}

interface CandidateOffsets {
  linkCloses: number[];
  imageOpens: number[] | null;
}

function collectNeedleOffsets(source: string, needle: string): number[] {
  const offsets: number[] = [];
  let pos = source.indexOf(needle);
  while (pos !== -1) {
    offsets.push(pos);
    pos = source.indexOf(needle, pos + needle.length);
  }
  return offsets;
}

function hasOffsetInRange(offsets: readonly number[], start: number, end: number): boolean {
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid]! < start) lo = mid + 1;
    else hi = mid;
  }
  return lo < offsets.length && offsets[lo]! < end;
}

function subtreeMayContainCandidate(node: Nodes, offsets: CandidateOffsets): boolean {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return true;
  if (!hasOffsetInRange(offsets.linkCloses, start, end)) return false;
  if (offsets.imageOpens && !hasOffsetInRange(offsets.imageOpens, start, end)) return false;
  return true;
}

function inferChildRange(
  child: PhrasingContent,
  source: string,
  expectedOffset: number | undefined,
  containerStart: number | undefined,
  containerEnd: number | undefined,
): { start: number; end: number } | null {
  const start = child.position?.start.offset;
  const end = child.position?.end.offset;
  if (start !== undefined && end !== undefined) return { start, end };
  const literal = child.type === 'text' ? child.value : literalGfmAutolinkText(child);
  if (literal === null || literal.length === 0) return null;
  if (expectedOffset !== undefined && source.startsWith(literal, expectedOffset)) {
    return { start: expectedOffset, end: expectedOffset + literal.length };
  }
  if (expectedOffset === undefined && containerStart !== undefined && containerEnd !== undefined) {
    const foundIdx = source.indexOf(literal, containerStart);
    if (foundIdx >= containerStart && foundIdx + literal.length <= containerEnd) {
      return { start: foundIdx, end: foundIdx + literal.length };
    }
  }
  return null;
}

function walkAndRecover(
  node: Nodes,
  source: string,
  found: BareSpaceLocalDestination[],
  mode: RecoveryMode,
  offsets: CandidateOffsets,
  allCodeRanges: readonly CodeRange[],
  recoverableCache: WeakMap<PhrasingContent, boolean>,
  blockquoteDepth: number,
): void {
  if (node.type === 'link' || node.type === 'linkReference') return;
  if (!subtreeMayContainCandidate(node, offsets)) return;
  const nextDepth = node.type === 'blockquote' ? blockquoteDepth + 1 : blockquoteDepth;
  if (isRecoverableContainer(node)) {
    const previousMatchCount = found.length;
    const containerStart = node.position?.start.offset;
    const containerEnd = node.position?.end.offset;
    let expectedOffset: number | undefined;
    let run: PositionedInline[] = [];
    const children: PhrasingContent[] = [];
    const flush = () => {
      if (!run.length) return;
      children.push(...recoverRun(run, source, found, mode, allCodeRanges, nextDepth));
      run = [];
    };
    for (const child of node.children) {
      const range = inferChildRange(child, source, expectedOffset, containerStart, containerEnd);
      if (range) expectedOffset = range.end;
      else expectedOffset = undefined;
      if (!range || !canRecoverAcross(child, source, recoverableCache)) {
        flush();
        children.push(child);
      } else {
        if (run.length && run.at(-1)!.end !== range.start) flush();
        run.push({ node: child, start: range.start, end: range.end });
      }
    }
    flush();
    if (found.length !== previousMatchCount) node.children = children;
  }
  if ('children' in node) {
    for (const child of node.children) {
      walkAndRecover(child, source, found, mode, offsets, allCodeRanges, recoverableCache, nextDepth);
    }
  }
}

function recoverBareSpaceLocal(
  tree: Root,
  source: string,
  mode: RecoveryMode,
): BareSpaceLocalDestination[] {
  const linkCloses = collectNeedleOffsets(source, '](');
  if (linkCloses.length === 0) return [];
  const imageOpens = mode.includeLinks ? null : collectNeedleOffsets(source, '![');
  if (imageOpens && imageOpens.length === 0) return [];

  const found: BareSpaceLocalDestination[] = [];
  const allCodeRanges = collectDocumentCodeRanges(tree);
  const recoverableCache = new WeakMap<PhrasingContent, boolean>();
  walkAndRecover(tree, source, found, mode, { linkCloses, imageOpens }, allCodeRanges, recoverableCache, 0);
  return found;
}

export function recoverBareSpaceLocalDestinations(
  tree: Root,
  source: string,
): BareSpaceLocalDestination[] {
  return recoverBareSpaceLocal(tree, source, {
    includeLinks: true,
    includeFileUrlImages: true,
  });
}

export function recoverBareSpaceLocalImages(tree: Root, source: string): BareSpaceLocalImage[] {
  return recoverBareSpaceLocal(tree, source, {
    includeLinks: false,
    includeFileUrlImages: false,
  })
    .filter((item): item is BareSpaceLocalImage & { kind: 'image' } => item.kind === 'image')
    .map(({ start, end, alt, url, title }) => ({ start, end, alt, url, title }));
}
