import { micromark, parse, postprocess, preprocess } from 'micromark';
import { cjkFriendlyExtension } from 'micromark-extension-cjk-friendly';
import { gfmAutolinkLiteral } from 'micromark-extension-gfm-autolink-literal';

export interface OutboundMentionMember {
  memberId: string;
  name: string;
}

export interface OutboundMentionMembersPage {
  items: ReadonlyArray<OutboundMentionMember>;
  memberTotal: number | null;
  nextPageToken: string | null;
}

export type OutboundMentionMode = 'text' | 'markdown';

const EXTENSIONS = [gfmAutolinkLiteral(), cjkFriendlyExtension()];
const SAFE_MEMBER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PAREN_NAME_RE = /^(.+?)\s*[(（]([^()（）]+)[)）]\s*$/u;
const TABLE_SEPARATOR_CELL_RE = /^:?-+:?$/;
const LEFT_PUNCT_RE = /^[([{"'‘“（【《「『,，、;；:：!！?？。—–]$/u;
const LEFT_CJK_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
const RIGHT_PUNCT_RE = /^[,，、;；:：!！?？)）\]】}>》」』"”’'~～。—–]$/u;
const ASCII_ALNUM_RE = /^[A-Za-z0-9]$/;
const COMBINING_MARK_RE = /^\p{M}$/u;
const OPEN_AT_TAG_RE = /^<at(?:\s[^>]*)?>$/i;
const CLOSE_AT_TAG_RE = /^<\/at\s*>$/i;

const MAX_MEMBER_PAGES = 20;
const MEMBER_PAGE_SIZE = 100;

const HTML_UNESCAPE: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
};
const MAX_DECODED_ENTITY_CACHE = 2500;
const decodedNamedEntityCache = new Map<string, string>();

interface VisibleChar {
  ch: string;
  sourceStart: number;
  sourceEnd: number;
  replaceable: boolean;
  blockId: number;
  formatId: number;
  tablePipe: boolean;
  fromLink: boolean;
}

interface TrieNode {
  children: Map<string, TrieNode> | null;
  hasMatch: boolean;
  memberId: string | null;
  hasSigmaVariant: boolean;
}

interface MemberIndex {
  root: TrieNode;
  byKey: Map<string, string | null>;
}

interface Range {
  start: number;
  end: number;
}

function normalizeNameKey(name: string): string {
  return name.trim().normalize('NFC').toLowerCase();
}

function foldGreekSigma(text: string): string {
  return text.includes('\u03C2') ? text.replace(/\u03C2/g, '\u03C3') : text;
}

function escapeTagText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function decodeNamedCharacterReference(raw: string): string {
  const cached = decodedNamedEntityCache.get(raw);
  if (cached !== undefined) return cached;
  const html = micromark(`x${raw}x`);
  const trimmed = html.endsWith('\n') ? html.slice(0, -1) : html;
  const decoded =
    trimmed.startsWith('<p>x') && trimmed.endsWith('x</p>')
      ? trimmed
          .slice(4, -5)
          .replace(/&(amp|lt|gt|quot);/g, (_, name: string) => HTML_UNESCAPE[name]!)
      : raw;
  if (decodedNamedEntityCache.size < MAX_DECODED_ENTITY_CACHE) {
    decodedNamedEntityCache.set(raw, decoded);
  }
  return decoded;
}

function decodeCharacterReference(raw: string): string {
  if (!raw.startsWith('&') || !raw.endsWith(';')) return raw;
  const body = raw.slice(1, -1);
  if (body.startsWith('#x') || body.startsWith('#X')) {
    const code = Number.parseInt(body.slice(2), 16);
    if (Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
      return String.fromCodePoint(code);
    }
    return '\uFFFD';
  }
  if (body.startsWith('#')) {
    const code = Number.parseInt(body.slice(1), 10);
    if (Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
      return String.fromCodePoint(code);
    }
    return '\uFFFD';
  }
  return decodeNamedCharacterReference(raw);
}

function buildMemberIndex(members: ReadonlyArray<OutboundMentionMember>): MemberIndex {
  const byKey = new Map<string, string | null>();
  for (const member of members) {
    if (!SAFE_MEMBER_ID_RE.test(member.memberId)) continue;
    const trimmed = member.name.trim();
    if (!trimmed) continue;
    const aliases = [trimmed];
    const paren = PAREN_NAME_RE.exec(trimmed);
    if (paren) {
      const outer = paren[1].trim();
      const inner = paren[2].trim();
      if (outer) aliases.push(outer);
      if (inner) aliases.push(inner);
    }
    for (const alias of aliases) {
      const key = normalizeNameKey(alias);
      if (!key) continue;
      const existing = byKey.get(key);
      if (existing === undefined) {
        byKey.set(key, member.memberId);
      } else if (existing !== member.memberId) {
        byKey.set(key, null);
      }
    }
  }

  const root: TrieNode = {
    children: null,
    hasMatch: false,
    memberId: null,
    hasSigmaVariant: false,
  };
  for (const [key, memberId] of byKey) {
    const folded = foldGreekSigma(key);
    let node = root;
    for (let k = 0; k < folded.length; k += 1) {
      const unit = folded[k]!;
      let next = node.children?.get(unit);
      if (!next) {
        next = { children: null, hasMatch: false, memberId: null, hasSigmaVariant: false };
        if (!node.children) node.children = new Map();
        node.children.set(unit, next);
      }
      node = next;
    }
    if (node.hasMatch) {
      node.hasSigmaVariant = true;
      node.memberId = null;
    } else {
      node.hasMatch = true;
      node.memberId = memberId;
      if (folded !== key || key.includes('\u03C3')) {
        node.hasSigmaVariant = true;
      }
    }
  }
  return { root, byKey };
}

function isTableSeparatorLine(line: string): boolean {
  if (!line.includes('|')) return false;
  const cells = line.trim().split('|');
  if (cells[0].trim() === '') cells.shift();
  if (cells.length > 0 && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.length > 0 && cells.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell.trim()));
}

function insideAnyRange(offset: number, ranges: readonly Range[]): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const r = ranges[mid];
    if (offset < r.start) high = mid - 1;
    else if (offset >= r.end) low = mid + 1;
    else return true;
  }
  return false;
}

function collectTableRowRanges(source: string, codeBlockRanges: readonly Range[]): Range[] {
  const lines = source.split('\n');
  const ranges: Range[] = [];
  let inTable = false;
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const start = offset;
    const end = start + line.length;
    offset = end + 1;
    if (insideAnyRange(start, codeBlockRanges)) {
      inTable = false;
      continue;
    }
    if (inTable) {
      if (line.includes('|') && line.trim() !== '') {
        ranges.push({ start, end });
      } else {
        inTable = false;
      }
      continue;
    }
    if (i > 0 && isTableSeparatorLine(line)) {
      const prevLine = lines[i - 1];
      const prevStart = start - prevLine.length - 1;
      if (
        prevStart >= 0 &&
        !insideAnyRange(prevStart, codeBlockRanges) &&
        prevLine.includes('|') &&
        prevLine.trim() !== ''
      ) {
        ranges.push({ start: prevStart, end: prevStart + prevLine.length });
        inTable = true;
      }
    }
  }
  return ranges;
}

function findPlainAtTagRanges(source: string): Range[] {
  const tokens: Array<{ kind: 'open' | 'close'; start: number; end: number }> = [];
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) break;
    const gt = source.indexOf('>', lt + 1);
    if (gt === -1) break;
    const raw = source.slice(lt, gt + 1);
    if (OPEN_AT_TAG_RE.test(raw)) {
      tokens.push({ kind: 'open', start: lt, end: gt + 1 });
      i = gt + 1;
    } else if (CLOSE_AT_TAG_RE.test(raw)) {
      tokens.push({ kind: 'close', start: lt, end: gt + 1 });
      i = gt + 1;
    } else {
      i = lt + 1;
    }
  }
  const ranges: Range[] = [];
  const openStack: Array<{ start: number; end: number }> = [];
  for (const tok of tokens) {
    if (tok.kind === 'open') {
      openStack.push(tok);
    } else if (openStack.length > 0) {
      const open = openStack.pop()!;
      ranges.push({ start: open.start, end: tok.end });
    } else {
      ranges.push({ start: tok.start, end: tok.end });
    }
  }
  for (const unclosed of openStack) {
    ranges.push({ start: unclosed.start, end: unclosed.end });
  }
  ranges.sort((a, b) => a.start - b.start);
  const merged: Range[] = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end) {
      prev.end = Math.max(prev.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

function pushCodePoints(
  out: VisibleChar[],
  text: string,
  baseStart: number,
  opts: {
    replaceable: boolean;
    blockId: number;
    formatId: number;
    onTableRow: boolean;
    fromLink: boolean;
  },
): void {
  let offset = 0;
  while (offset < text.length) {
    const cp = text.codePointAt(offset)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = text.slice(offset, offset + step);
    const sourceStart = baseStart + offset;
    const isTablePipe = opts.onTableRow && ch === '|';
    out.push({
      ch,
      sourceStart,
      sourceEnd: sourceStart + step,
      replaceable: isTablePipe ? false : opts.replaceable,
      blockId: opts.blockId,
      formatId: opts.formatId,
      tablePipe: isTablePipe,
      fromLink: opts.fromLink,
    });
    offset += step;
  }
}

function matchesPrefixAt(chars: readonly VisibleChar[], index: number, prefix: string): boolean {
  if (index + prefix.length > chars.length) return false;
  const blockId = chars[index].blockId;
  for (let k = 0; k < prefix.length; k++) {
    const item = chars[index + k];
    if (item.blockId !== blockId || item.tablePipe) return false;
    if (item.ch.toLowerCase() !== prefix[k]) return false;
  }
  return true;
}

function isUrlPrefixBoundary(chars: readonly VisibleChar[], index: number): boolean {
  if (index === 0) return true;
  const prev = chars[index - 1];
  if (prev.blockId !== chars[index].blockId || prev.tablePipe) return true;
  return !/[A-Za-z0-9_.:/-]/u.test(prev.ch);
}

function isUriStopChar(ch: string): boolean {
  return /\s/u.test(ch) || ch === '<' || ch === '>' || ch === '"' || ch === '`' ||
    /^[\u3000-\u303f\uff00-\uffef]$/u.test(ch);
}

function protectInlineUrls(chars: VisibleChar[]): void {
  let i = 0;
  while (i < chars.length) {
    let prefixLen = 0;
    if (isUrlPrefixBoundary(chars, i)) {
      if (matchesPrefixAt(chars, i, 'https://')) prefixLen = 8;
      else if (matchesPrefixAt(chars, i, 'http://')) prefixLen = 7;
      else if (matchesPrefixAt(chars, i, 'ftp://')) prefixLen = 6;
      else if (matchesPrefixAt(chars, i, 'mailto:')) prefixLen = 7;
      else if (matchesPrefixAt(chars, i, 'urn:')) prefixLen = 4;
      else if (matchesPrefixAt(chars, i, 'www.')) prefixLen = 4;
      else if (
        matchesPrefixAt(chars, i, '//') &&
        i + 2 < chars.length &&
        chars[i + 2].blockId === chars[i].blockId &&
        /[A-Za-z0-9]/u.test(chars[i + 2].ch)
      ) {
        prefixLen = 2;
      }
    }
    if (prefixLen === 0) {
      i += 1;
      continue;
    }
    const blockId = chars[i].blockId;
    let end = i + prefixLen;
    let parenDepth = 0;
    let sawHostDot = prefixLen !== 2;
    while (end < chars.length) {
      const cur = chars[end];
      if (cur.blockId !== blockId || cur.tablePipe || isUriStopChar(cur.ch)) break;
      if (cur.ch === '\\' && end + 1 < chars.length && chars[end + 1].blockId === blockId) {
        const escaped = chars[end + 1].ch;
        if (escaped === '(' || escaped === ')') {
          end += 2;
          continue;
        }
      }
      if (cur.ch === '(') {
        parenDepth += 1;
      } else if (cur.ch === ')') {
        if (parenDepth === 0) break;
        parenDepth -= 1;
      }
      if (prefixLen === 2 && cur.ch === '.') sawHostDot = true;
      end += 1;
    }
    if (prefixLen === 2 && !sawHostDot) {
      i += 2;
      continue;
    }
    for (let k = i; k < end; k++) {
      chars[k].replaceable = false;
    }
    i = end;
  }
}

function buildPlainVisibleChars(source: string): VisibleChar[] {
  const atRanges = findPlainAtTagRanges(source);
  const out: VisibleChar[] = [];
  let blockId = 0;
  let offset = 0;
  let rangeIdx = 0;
  while (offset < source.length) {
    while (rangeIdx < atRanges.length && atRanges[rangeIdx].end <= offset) rangeIdx += 1;
    const inAt = rangeIdx < atRanges.length && offset >= atRanges[rangeIdx].start && offset < atRanges[rangeIdx].end;
    const cp = source.codePointAt(offset)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = source.slice(offset, offset + step);
    if (ch === '\n') {
      blockId += 1;
      offset += step;
      continue;
    }
    out.push({
      ch,
      sourceStart: offset,
      sourceEnd: offset + step,
      replaceable: !inAt,
      blockId,
      formatId: 0,
      tablePipe: false,
      fromLink: false,
    });
    offset += step;
  }
  protectInlineUrls(out);
  return out;
}

const SKIP_CONTAINERS = new Set([
  'codeFenced',
  'codeIndented',
  'htmlFlow',
  'definition',
  'resource',
  'reference',
]);

const BLOCK_BOUNDARIES = new Set([
  'paragraph',
  'atxHeading',
  'setextHeading',
  'blockQuote',
  'listUnordered',
  'listOrdered',
  'codeFenced',
  'codeIndented',
  'htmlFlow',
  'thematicBreak',
  'definition',
]);

const FORMAT_BOUNDARIES = new Set([
  'strong',
  'emphasis',
  'htmlText',
  'link',
  'image',
  'codeText',
  'autolink',
  'literalAutolink',
]);

function buildMarkdownVisibleChars(source: string): VisibleChar[] {
  const bom = source.startsWith('\uFEFF') ? 1 : 0;
  const events = postprocess(
    parse({ extensions: EXTENSIONS }).document().write(preprocess()(source, undefined, true)),
  );

  const codeBlockRanges: Range[] = [];
  const openAtEventStack: number[] = [];
  const pairedAtEventSpans = new Map<number, number>();
  for (let idx = 0; idx < events.length; idx++) {
    const [kind, token] = events[idx];
    if (kind !== 'enter') continue;
    if (token.type === 'codeFenced' || token.type === 'codeIndented') {
      codeBlockRanges.push({ start: token.start.offset + bom, end: token.end.offset + bom });
    } else if (token.type === 'htmlText') {
      const raw = source.slice(token.start.offset + bom, token.end.offset + bom);
      if (OPEN_AT_TAG_RE.test(raw)) {
        openAtEventStack.push(idx);
      } else if (CLOSE_AT_TAG_RE.test(raw) && openAtEventStack.length > 0) {
        const openIdx = openAtEventStack.pop()!;
        pairedAtEventSpans.set(openIdx, idx);
      }
    }
  }
  const tableRowRanges = collectTableRowRanges(source, codeBlockRanges);

  const out: VisibleChar[] = [];
  let blockId = 0;
  let formatId = 0;
  let skipDepth = 0;
  let codeTextDepth = 0;
  let linkDepth = 0;
  let imageDepth = 0;
  let autolinkDepth = 0;
  const activeAtCloseIndices: number[] = [];

  for (let idx = 0; idx < events.length; idx++) {
    const [kind, token] = events[idx];
    const type = token.type;
    const entering = kind === 'enter';

    if (BLOCK_BOUNDARIES.has(type)) {
      blockId += 1;
    }
    if (FORMAT_BOUNDARIES.has(type)) {
      formatId += 1;
    }
    if (SKIP_CONTAINERS.has(type)) {
      skipDepth += entering ? 1 : -1;
      continue;
    }
    if (skipDepth > 0) continue;

    if (type === 'codeText') {
      codeTextDepth += entering ? 1 : -1;
      continue;
    }
    if (type === 'link') {
      linkDepth += entering ? 1 : -1;
      continue;
    }
    if (type === 'image') {
      imageDepth += entering ? 1 : -1;
      continue;
    }
    if (type === 'autolink') {
      autolinkDepth += entering ? 1 : -1;
      if (entering) {
        const start = token.start.offset + bom;
        const end = token.end.offset + bom;
        pushCodePoints(out, source.slice(start, end), start, {
          replaceable: false,
          blockId,
          formatId,
          onTableRow: false,
          fromLink: false,
        });
      }
      continue;
    }
    if (autolinkDepth > 0) continue;

    if (type === 'htmlText') {
      if (entering) {
        const closeIdx = pairedAtEventSpans.get(idx);
        if (closeIdx !== undefined) {
          activeAtCloseIndices.push(closeIdx);
        }
      } else {
        while (
          activeAtCloseIndices.length > 0 &&
          activeAtCloseIndices[activeAtCloseIndices.length - 1] <= idx
        ) {
          activeAtCloseIndices.pop();
        }
      }
      continue;
    }

    if (!entering) continue;

    const start = token.start.offset + bom;
    const end = token.end.offset + bom;
    const inAtTag = activeAtCloseIndices.length > 0;
    const onTableRow =
      codeTextDepth === 0 &&
      linkDepth === 0 &&
      imageDepth === 0 &&
      !inAtTag &&
      insideAnyRange(start, tableRowRanges);
    const replaceable = codeTextDepth === 0 && linkDepth === 0 && imageDepth === 0 && !inAtTag;
    const fromLink = linkDepth > 0 || imageDepth > 0;

    if (type === 'lineEnding' || type === 'hardBreakEscape' || type === 'hardBreakTrailing') {
      if (codeTextDepth > 0) {
        out.push({
          ch: ' ',
          sourceStart: start,
          sourceEnd: end,
          replaceable: false,
          blockId,
          formatId,
          tablePipe: false,
          fromLink,
        });
      } else {
        blockId += 1;
      }
      continue;
    }

    if (type === 'literalAutolink') {
      const raw = source.slice(start, end);
      if (onTableRow && raw.includes('|')) {
        const pipeIdx = raw.indexOf('|');
        pushCodePoints(out, raw.slice(0, pipeIdx), start, {
          replaceable: false,
          blockId,
          formatId,
          onTableRow: false,
          fromLink,
        });
        formatId += 1;
        pushCodePoints(out, raw.slice(pipeIdx), start + pipeIdx, {
          replaceable,
          blockId,
          formatId,
          onTableRow: true,
          fromLink,
        });
      } else {
        pushCodePoints(out, raw, start, {
          replaceable: false,
          blockId,
          formatId,
          onTableRow: false,
          fromLink,
        });
      }
      continue;
    }

    if (type === 'codeTextData') {
      pushCodePoints(out, source.slice(start, end), start, {
        replaceable: false,
        blockId,
        formatId,
        onTableRow: false,
        fromLink,
      });
      continue;
    }

    if (type === 'characterEscape') {
      const decoded = source.slice(start + 1, end);
      out.push({
        ch: decoded,
        sourceStart: start,
        sourceEnd: end,
        replaceable,
        blockId,
        formatId,
        tablePipe: false,
        fromLink,
      });
      continue;
    }

    if (type === 'characterReference') {
      const decoded = decodeCharacterReference(source.slice(start, end));
      out.push({
        ch: decoded,
        sourceStart: start,
        sourceEnd: end,
        replaceable,
        blockId,
        formatId,
        tablePipe: false,
        fromLink,
      });
      continue;
    }

    if (type === 'data') {
      pushCodePoints(out, source.slice(start, end), start, {
        replaceable,
        blockId,
        formatId,
        onTableRow,
        fromLink,
      });
    }
  }

  protectInlineUrls(out);
  return out;
}

function buildVisibleChars(source: string, mode: OutboundMentionMode): VisibleChar[] {
  return mode === 'markdown' ? buildMarkdownVisibleChars(source) : buildPlainVisibleChars(source);
}

function isValidLeftBoundary(chars: readonly VisibleChar[], atIdx: number): boolean {
  if (atIdx === 0) return true;
  const cur = chars[atIdx];
  const prev = chars[atIdx - 1];
  if (prev.blockId !== cur.blockId) return true;
  if (prev.fromLink) return false;
  if (prev.tablePipe) return true;
  if (/\s/u.test(prev.ch)) return true;
  return LEFT_PUNCT_RE.test(prev.ch) || LEFT_CJK_RE.test(prev.ch);
}

function isValidRightBoundary(chars: readonly VisibleChar[], endIdx: number, blockId: number): boolean {
  if (endIdx >= chars.length) return true;
  const next = chars[endIdx];
  if (next.blockId !== blockId) return true;
  if (next.tablePipe) return true;
  if (/\s/u.test(next.ch)) return true;
  if (next.ch === '.') {
    const afterDot = endIdx + 1 < chars.length ? chars[endIdx + 1] : null;
    if (!afterDot || afterDot.blockId !== blockId) return true;
    return !ASCII_ALNUM_RE.test(afterDot.ch);
  }
  return RIGHT_PUNCT_RE.test(next.ch);
}

function hasPotentialNameAfterAt(chars: readonly VisibleChar[], atIdx: number): boolean {
  const nextIdx = atIdx + 1;
  if (nextIdx >= chars.length) return false;
  const cur = chars[atIdx];
  const next = chars[nextIdx];
  if (next.blockId !== cur.blockId) return false;
  if (!next.replaceable || next.formatId !== cur.formatId || next.tablePipe) return false;
  return !/\s/u.test(next.ch) && next.ch !== '@';
}

function isLiteralAtChar(c: VisibleChar): boolean {
  return c.ch === '@' && c.replaceable && c.sourceEnd - c.sourceStart === 1;
}

export function hasOutboundMentionCandidate(text: string, mode: OutboundMentionMode): boolean {
  if (!text.includes('@')) return false;
  const chars = buildVisibleChars(text, mode);
  for (let i = 0; i < chars.length; i++) {
    if (!isLiteralAtChar(chars[i])) continue;
    if (!isValidLeftBoundary(chars, i)) continue;
    if (hasPotentialNameAfterAt(chars, i)) return true;
  }
  return false;
}

function collectVisibleSlice(
  chars: readonly VisibleChar[],
  startIdx: number,
  endIdx: number,
): string {
  let out = '';
  for (let k = startIdx; k < endIdx; k += 1) {
    out += chars[k].ch;
  }
  return out;
}

function matchLongestAlias(
  chars: readonly VisibleChar[],
  firstIdx: number,
  blockId: number,
  index: MemberIndex,
): { endIdx: number; memberId: string | null } | null {
  let node: TrieNode | undefined = index.root;
  let endIdx = firstIdx;
  let bestMatch: { endIdx: number; memberId: string | null } | null = null;

  while (
    node &&
    node.children !== null &&
    endIdx < chars.length &&
    chars[endIdx].blockId === blockId &&
    !chars[endIdx].tablePipe
  ) {
    const base = chars[endIdx].ch;
    let nextIdx = endIdx + 1;
    const hasCombining =
      nextIdx < chars.length &&
      chars[nextIdx].blockId === blockId &&
      !chars[nextIdx].tablePipe &&
      chars[nextIdx].ch.charCodeAt(0) >= 0x80 &&
      COMBINING_MARK_RE.test(chars[nextIdx].ch);

    if (!hasCombining && base.length === 1) {
      const code = base.charCodeAt(0);
      if (code < 0x80) {
        const unit = code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : base;
        node = node.children.get(unit);
        endIdx = nextIdx;
      } else {
        const folded = foldGreekSigma(base.normalize('NFC').toLowerCase());
        for (let k = 0; k < folded.length && node; k += 1) {
          node = node.children?.get(folded[k]!);
        }
        endIdx = nextIdx;
      }
    } else {
      let cluster = base;
      while (
        nextIdx < chars.length &&
        chars[nextIdx].blockId === blockId &&
        !chars[nextIdx].tablePipe &&
        chars[nextIdx].ch.charCodeAt(0) >= 0x80 &&
        COMBINING_MARK_RE.test(chars[nextIdx].ch)
      ) {
        cluster += chars[nextIdx].ch;
        nextIdx += 1;
      }
      const folded = foldGreekSigma(cluster.normalize('NFC').toLowerCase());
      for (let k = 0; k < folded.length && node; k += 1) {
        node = node.children?.get(folded[k]!);
      }
      endIdx = nextIdx;
    }

    if (!node) break;
    if (node.hasMatch && isValidRightBoundary(chars, endIdx, blockId)) {
      if (node.hasSigmaVariant) {
        const exactKey = collectVisibleSlice(chars, firstIdx, endIdx).normalize('NFC').toLowerCase();
        if (index.byKey.has(exactKey)) {
          bestMatch = { endIdx, memberId: index.byKey.get(exactKey)! };
        }
      } else {
        bestMatch = { endIdx, memberId: node.memberId };
      }
    }
  }

  return bestMatch;
}

export function resolveOutboundMentions(
  text: string,
  members: ReadonlyArray<OutboundMentionMember>,
  mode: OutboundMentionMode,
): string {
  if (!text.includes('@') || members.length === 0) return text;
  const index = buildMemberIndex(members);
  if (index.byKey.size === 0) return text;
  const chars = buildVisibleChars(text, mode);

  const replacements: Array<{ start: number; end: number; replacement: string }> = [];
  let i = 0;
  while (i < chars.length) {
    const cur = chars[i];
    if (!isLiteralAtChar(cur) || !isValidLeftBoundary(chars, i)) {
      i += 1;
      continue;
    }
    const firstIdx = i + 1;
    if (firstIdx >= chars.length || chars[firstIdx].blockId !== cur.blockId) {
      i += 1;
      continue;
    }

    const match = matchLongestAlias(chars, firstIdx, cur.blockId, index);
    if (!match) {
      i += 1;
      continue;
    }
    if (match.memberId === null) {
      i = match.endIdx;
      continue;
    }
    let cleanSpan = true;
    for (let k = i; k < match.endIdx; k += 1) {
      if (!chars[k].replaceable || chars[k].formatId !== cur.formatId) {
        cleanSpan = false;
        break;
      }
    }
    if (!cleanSpan) {
      i = match.endIdx;
      continue;
    }
    const start = cur.sourceStart;
    const end = chars[match.endIdx - 1].sourceEnd;
    const replacement =
      mode === 'markdown'
        ? `<at id="${match.memberId}"></at>`
        : `<at user_id="${match.memberId}">${escapeTagText(collectVisibleSlice(chars, firstIdx, match.endIdx))}</at>`;
    replacements.push({ start, end, replacement });
    i = match.endIdx;
  }

  if (replacements.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const rep of replacements) {
    parts.push(text.slice(cursor, rep.start), rep.replacement);
    cursor = rep.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

export async function loadCompleteChatMembers(
  fetchPage: (opts: { pageToken?: string; pageSize: number }) => Promise<OutboundMentionMembersPage>,
  opts?: { isCurrent?: () => boolean },
): Promise<OutboundMentionMember[] | null> {
  const seen = new Map<string, OutboundMentionMember>();
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;

  for (let pageNumber = 1; pageNumber <= MAX_MEMBER_PAGES; pageNumber += 1) {
    if (opts?.isCurrent && !opts.isCurrent()) return null;
    let page: OutboundMentionMembersPage;
    try {
      page = await fetchPage({ pageSize: MEMBER_PAGE_SIZE, ...(pageToken ? { pageToken } : {}) });
    } catch {
      return null;
    }
    if (opts?.isCurrent && !opts.isCurrent()) return null;
    for (const item of page.items) {
      if (!item.memberId) continue;
      seen.set(item.memberId, item);
    }
    if (!page.nextPageToken) {
      return [...seen.values()];
    }
    const remainingPages = MAX_MEMBER_PAGES - pageNumber;
    if (remainingPages <= 0) return null;
    if (
      page.memberTotal !== null &&
      page.memberTotal > seen.size + remainingPages * MEMBER_PAGE_SIZE
    ) {
      return null;
    }
    if (seenTokens.has(page.nextPageToken)) return null;
    seenTokens.add(page.nextPageToken);
    pageToken = page.nextPageToken;
  }
  return null;
}
