import { stripChatQuoteMarkerLines } from "@cindy/maker-shared/chat-quotes";
import { redactSensitiveText } from "@cindy/maker-shared/error-redaction";
import {
  lexMarkdownStructure,
  normalizeMarkdownRefLabel,
  type LexedMarkdownRefDef,
} from "@cindy/maker-shared/markdown-share-lex";
import { conversationShareMarkdownRichBody } from "@/session/conversationShareMarkdownRichAnswer";
import { isPortableHttpMediaUrl } from "@/session/conversationSharePortableUrl";
import type {
  ConversationShareAttachment,
  ConversationShareBodyPart,
  ConversationShareMessage,
} from "@/session/conversationShareWebViewHtml";

const MAX_FILENAME_CODE_POINTS = 60;
const MAX_FILENAME_UTF8_BYTES = 180;
const FALLBACK_FILENAME_BASE = "conversation";

const HTML_IMG_ATTR_RE =
  /([A-Za-z_:][A-Za-z0-9:._-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>]+)))?/g;

export interface FormatConversationShareMarkdownOptions {
  title?: string | null;
  fallbackTitle?: string;
  userLabel: string;
  assistantLabel: string;
  formatAttachments?: (names: readonly string[]) => string;
}

function normalizeLineEndings(input: string): string {
  return input.replace(/\r\n?/g, "\n");
}

function sanitizeSingleLine(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(/[\x00-\x1f\x7f\p{Bidi_Control}]+/gu, " ").replace(/\s+/g, " ").trim();
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

function truncateFilenameBase(value: string): string {
  let out = "";
  let codePoints = 0;
  let bytes = 0;
  for (const char of value) {
    const charBytes = utf8ByteLength(char);
    if (codePoints + 1 > MAX_FILENAME_CODE_POINTS || bytes + charBytes > MAX_FILENAME_UTF8_BYTES) {
      break;
    }
    out += char;
    codePoints += 1;
    bytes += charBytes;
  }
  return out.replace(/[.\s]+$/g, "");
}

function sanitizeFilenameCandidate(raw: string | null | undefined): string {
  if (!raw) return "";
  let cleaned = raw
    .replace(/[\x00-\x1f\x7f\p{Bidi_Control}]+/gu, " ")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "");
  while (/\.md$/i.test(cleaned)) {
    cleaned = cleaned.slice(0, -3).replace(/[.\s]+$/g, "");
  }
  if (!cleaned || cleaned === "." || cleaned === "..") return "";
  return truncateFilenameBase(cleaned);
}

export function buildConversationShareMarkdownFilename(
  title: string | null | undefined,
  fallbackTitle: string,
): string {
  const base =
    sanitizeFilenameCandidate(sanitizeHeadingMetadata(title))
    || sanitizeFilenameCandidate(sanitizeHeadingMetadata(fallbackTitle))
    || FALLBACK_FILENAME_BASE;
  return `${base}.md`;
}

function measureLeadingWhitespace(
  text: string,
  startCol: number,
): { pos: number; cols: number } {
  let pos = 0;
  let col = startCol;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === " ") {
      pos += 1;
      col += 1;
    } else if (ch === "\t") {
      pos += 1;
      col += 4 - (col % 4);
    } else {
      break;
    }
  }
  return { pos, cols: col - startCol };
}

export function closeUnclosedCodeFences(input: string): string {
  const normalized = normalizeLineEndings(input);
  const { openFence } = lexMarkdownStructure(normalized);
  if (!openFence) return normalized;
  return normalized.endsWith("\n")
    ? `${normalized}${openFence.closingLine}`
    : `${normalized}\n${openFence.closingLine}`;
}

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const HIERARCHICAL_URL_RE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|\/\/)/;
const ANY_SCHEME_URL_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function escapeMarkdownFallbackLabel(value: string): string {
  return value.replace(/[\\[\]<>]/g, "\\$&");
}

function extractUrlPathnameBasename(candidate: string): string {
  let parsed: URL;
  try {
    parsed = candidate.startsWith("//")
      ? new URL(`https:${candidate}`)
      : new URL(candidate);
  } catch {
    return "";
  }
  const pathname = parsed.pathname;
  if (!pathname || pathname.endsWith("/")) return "";
  const segments = pathname.split("/").filter(Boolean);
  const rawLast = segments[segments.length - 1] ?? "";
  if (!rawLast) return "";
  let decoded = rawLast;
  try {
    decoded = decodeURIComponent(rawLast);
  } catch {
    decoded = rawLast;
  }
  const cleaned = sanitizeSingleLine(decoded);
  if (!cleaned) return "";
  const leaf = (cleaned.split(/[\\/]/).pop() ?? "").trim();
  if (!leaf || leaf === "." || leaf === "..") return "";
  return leaf;
}

function safeAttachmentDisplayName(raw: string): string {
  const normalized = sanitizeSingleLine(raw);
  if (!normalized) return "";
  if (/^data:/i.test(normalized)) return "";
  if (HIERARCHICAL_URL_RE.test(normalized)) {
    const basename = extractUrlPathnameBasename(normalized);
    return basename ? sanitizeSingleLine(redactSensitiveText(basename)) : "";
  }
  const mediaFiltered = sanitizeHeadingMetadata(raw);
  if (!mediaFiltered) return "";
  const parts = mediaFiltered.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 1] ?? mediaFiltered).trim();
}

function destinationLabel(destination: string): string {
  const trimmed = sanitizeSingleLine(destination.trim().replace(/^<|>$/g, "").trim());
  if (!trimmed) return "";
  if (HIERARCHICAL_URL_RE.test(trimmed)) {
    const basename = extractUrlPathnameBasename(trimmed);
    return basename ? escapeMarkdownFallbackLabel(basename) : "";
  }
  if (!WINDOWS_DRIVE_PATH_RE.test(trimmed) && ANY_SCHEME_URL_RE.test(trimmed)) {
    return "";
  }
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  const parts = withoutQuery.split(/[\\/]/).filter(Boolean);
  const last = (parts[parts.length - 1] ?? "").trim();
  if (!last || last === "." || last === "..") return "";
  return escapeMarkdownFallbackLabel(last);
}

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:(amp|lt|gt|quot|apos|colon|sol|equals|quest|num);|#(\d+);?|#x([0-9a-fA-F]+);?)/gi,
    (entity, named?: string, dec?: string, hex?: string) => {
      if (named) {
        switch (named.toLowerCase()) {
          case "amp":
            return "&";
          case "lt":
            return "<";
          case "gt":
            return ">";
          case "quot":
            return '"';
          case "apos":
            return "'";
          case "colon":
            return ":";
          case "sol":
            return "/";
          case "equals":
            return "=";
          case "quest":
            return "?";
          case "num":
            return "#";
          default:
            return entity;
        }
      }
      const codePoint = dec
        ? Number.parseInt(dec, 10)
        : Number.parseInt(hex ?? "", 16);
      if (
        !Number.isFinite(codePoint)
        || codePoint <= 0
        || codePoint > 0x10ffff
        || (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return entity;
      }
      return String.fromCodePoint(codePoint);
    },
  );
}

function decodeMarkdownDestination(raw: string): string {
  return raw.replace(
    /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])|&(?:(?:amp|lt|gt|quot|apos|colon|sol|equals|quest|num);|#\d+;?|#x[0-9a-fA-F]+;?)/gi,
    (match, escaped?: string) => {
      if (escaped !== undefined) return escaped;
      return decodeHtmlEntities(match);
    },
  );
}

function findHtmlTagEnd(source: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "<") return -1;
    if (ch === ">") return i;
  }
  return -1;
}

function parseSrcsetUrls(srcset: string): string[] {
  const urls: string[] = [];
  let pos = 0;
  while (pos < srcset.length) {
    while (pos < srcset.length && /[\s,]/.test(srcset[pos])) pos += 1;
    if (pos >= srcset.length) break;
    let urlEnd = pos;
    while (urlEnd < srcset.length && !/\s/.test(srcset[urlEnd])) urlEnd += 1;
    let url = srcset.slice(pos, urlEnd);
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
      if (url) urls.push(url);
      pos = urlEnd;
      continue;
    }
    if (url) urls.push(url);
    pos = urlEnd;
    let inParens = false;
    while (pos < srcset.length) {
      const ch = srcset[pos];
      if (ch === "(") inParens = true;
      else if (ch === ")") inParens = false;
      else if (ch === "," && !inParens) {
        pos += 1;
        break;
      }
      pos += 1;
    }
  }
  return urls;
}

function parseHtmlImgTagAttrs(rawTagBody: string): {
  srcs: string[];
  srcsetUrls: string[];
  alt?: string;
  title?: string;
} {
  const inner = rawTagBody.replace(/\/$/, "");
  const srcs: string[] = [];
  const srcsetUrls: string[] = [];
  let alt: string | undefined;
  let title: string | undefined;
  HTML_IMG_ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_IMG_ATTR_RE.exec(inner)) !== null) {
    const rawValue = match[2] ?? match[3] ?? match[4];
    if (rawValue === undefined) continue;
    const key = match[1].toLowerCase();
    const value = decodeHtmlEntities(rawValue);
    if (key === "src") {
      srcs.push(value);
    } else if (key === "srcset") {
      srcsetUrls.push(...parseSrcsetUrls(value));
    } else if (key === "alt" && alt === undefined) {
      alt = value;
    } else if (key === "title" && title === undefined) {
      title = value;
    }
  }
  return { srcs, srcsetUrls, alt, title };
}

function computeInlineCodeStartContext(
  source: string,
  tickStart: number,
): { startBqDepth: number; startMaxIndent: number } {
  const lineStart = source.lastIndexOf("\n", tickStart - 1) + 1;
  const linePrefix = source.slice(lineStart, tickStart);
  const bqMatch = linePrefix.match(/^(?: {0,3}>[ \t]?)+/);
  const startBqDepth = bqMatch ? (bqMatch[0].match(/>/g) ?? []).length : 0;
  let rest = bqMatch ? linePrefix.slice(bqMatch[0].length) : linePrefix;
  let indent = 0;
  while (rest.length > 0) {
    const wsMatch = rest.match(/^[ \t]+/);
    const wsCols = wsMatch ? measureLeadingWhitespace(wsMatch[0], indent).cols : 0;
    const afterWs = wsMatch ? rest.slice(wsMatch[0].length) : rest;
    const listMatch = afterWs.match(/^([-+*]|\d{1,9}[.)])([ \t]+)/);
    if (listMatch && wsCols <= 3) {
      const markerCols =
        listMatch[1].length
        + measureLeadingWhitespace(listMatch[2], indent + wsCols + listMatch[1].length).cols;
      indent += wsCols + markerCols;
      rest = afterWs.slice(listMatch[0].length);
      continue;
    }
    indent += wsCols;
    break;
  }
  return { startBqDepth, startMaxIndent: indent + 3 };
}

function isInlineCodeBoundaryLine(
  line: string,
  startBqDepth: number,
  startMaxIndent: number,
): boolean {
  const bqMatch = line.match(/^(?: {0,3}>[ \t]?)+/);
  const lineBqDepth = bqMatch ? (bqMatch[0].match(/>/g) ?? []).length : 0;
  if (lineBqDepth > startBqDepth) return true;
  const stripped = bqMatch ? line.slice(bqMatch[0].length) : line;
  if (/^[ \t]*$/.test(stripped)) return true;
  const ws = measureLeadingWhitespace(stripped, 0);
  if (ws.cols > startMaxIndent) return false;
  const afterIndent = stripped.slice(ws.pos);
  if (/^#{1,6}(?:[ \t]|$)/.test(afterIndent)) return true;
  if (/^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(afterIndent)) return true;
  if (/^(?:`{3,}[^`]*$|~{3,})/.test(afterIndent)) return true;
  if (/^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|=+[ \t]*)$/.test(afterIndent)) {
    return true;
  }
  return false;
}

function findClosingTicksInRange(
  source: string,
  start: number,
  end: number,
  closingTicks: string,
  tickCount: number,
): number {
  let searchFrom = start;
  while (searchFrom < end) {
    const candidate = source.indexOf(closingTicks, searchFrom);
    if (candidate < 0 || candidate + tickCount > end) return -1;
    const beforeOk = candidate === 0 || source[candidate - 1] !== "`";
    const afterOk =
      candidate + tickCount >= source.length || source[candidate + tickCount] !== "`";
    if (beforeOk && afterOk) return candidate + tickCount;
    searchFrom = candidate + 1;
  }
  return -1;
}

interface InlineCodeBlockContext {
  chunkStartLine: number;
  lineOffsets: readonly number[];
  blockStartLines: ReadonlySet<number>;
  baseOffset: number;
}

function findLineIndexAtOffset(lineOffsets: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineOffsets[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function findInlineBlockEnd(
  source: string,
  start: number,
  blockContext?: InlineCodeBlockContext,
): number {
  const firstNewline = source.indexOf("\n", start);
  if (firstNewline < 0) return source.length;
  const { startBqDepth, startMaxIndent } = computeInlineCodeStartContext(source, start);
  let relLine = blockContext
    ? findLineIndexAtOffset(blockContext.lineOffsets, blockContext.baseOffset + start)
    : -1;
  let lineStart = firstNewline + 1;
  while (lineStart <= source.length) {
    if (blockContext) {
      relLine += 1;
      if (blockContext.blockStartLines.has(blockContext.chunkStartLine + relLine)) {
        return lineStart - 1;
      }
    }
    const nextNewline = source.indexOf("\n", lineStart);
    const lineEnd = nextNewline < 0 ? source.length : nextNewline;
    if (isInlineCodeBoundaryLine(source.slice(lineStart, lineEnd), startBqDepth, startMaxIndent)) {
      return lineStart - 1;
    }
    if (nextNewline < 0) break;
    lineStart = nextNewline + 1;
  }
  return source.length;
}

function findInlineCodeSpanEnd(
  source: string,
  tickStart: number,
  blockContext?: InlineCodeBlockContext,
): number {
  let tickCount = 0;
  while (tickStart + tickCount < source.length && source[tickStart + tickCount] === "`") {
    tickCount += 1;
  }
  if (tickCount === 0) return -1;
  const closingTicks = "`".repeat(tickCount);
  const firstSearchFrom = tickStart + tickCount;
  const firstNewline = source.indexOf("\n", firstSearchFrom);
  const firstLineEnd = firstNewline < 0 ? source.length : firstNewline;

  const sameLineHit = findClosingTicksInRange(
    source,
    firstSearchFrom,
    firstLineEnd,
    closingTicks,
    tickCount,
  );
  if (sameLineHit >= 0) return sameLineHit;
  if (firstNewline < 0) return -1;

  const blockEnd = findInlineBlockEnd(source, tickStart, blockContext);
  if (blockEnd <= firstLineEnd) return -1;
  return findClosingTicksInRange(source, firstNewline + 1, blockEnd, closingTicks, tickCount);
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45;
}

function isAsciiAttrNameStart(code: number): boolean {
  return isAsciiLetter(code) || code === 95 || code === 58;
}

function isAsciiAttrNameChar(code: number): boolean {
  return (
    isAsciiAttrNameStart(code)
    || (code >= 48 && code <= 57)
    || code === 46
    || code === 45
  );
}

function isInlineHtmlSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n";
}

function findInlineAngleConstructEnd(
  source: string,
  start: number,
  blockContext?: InlineCodeBlockContext,
): number {
  const end = findRawInlineAngleConstructEnd(source, start);
  if (end < 0) return -1;
  const firstNewline = source.indexOf("\n", start);
  if (firstNewline < 0 || end < firstNewline) return end;
  return end < findInlineBlockEnd(source, start, blockContext) ? end : -1;
}

function findRawInlineAngleConstructEnd(source: string, start: number): number {
  if (source[start] !== "<" || start + 2 >= source.length) return -1;
  const next = source[start + 1];

  if (next === "!") {
    if (source.startsWith("<!--", start)) {
      if (source.startsWith("<!-->", start)) return start + 4;
      if (source.startsWith("<!--->", start)) return start + 5;
      const closeIdx = source.indexOf("-->", start + 4);
      return closeIdx >= 0 ? closeIdx + 2 : -1;
    }
    if (source.startsWith("<![CDATA[", start)) {
      const closeIdx = source.indexOf("]]>", start + 9);
      return closeIdx >= 0 ? closeIdx + 2 : -1;
    }
    if (isAsciiLetter(source.charCodeAt(start + 2))) {
      let i = start + 3;
      while (i < source.length && isAsciiLetter(source.charCodeAt(i))) i += 1;
      if (i < source.length && isInlineHtmlSpace(source[i])) {
        const closeIdx = source.indexOf(">", i + 1);
        return closeIdx >= 0 ? closeIdx : -1;
      }
    }
    return -1;
  }

  if (next === "?") {
    const closeIdx = source.indexOf("?>", start + 2);
    return closeIdx >= 0 ? closeIdx + 1 : -1;
  }

  if (next === "/") {
    if (!isAsciiLetter(source.charCodeAt(start + 2))) return -1;
    let i = start + 3;
    while (i < source.length && isAsciiTagNameChar(source.charCodeAt(i))) i += 1;
    while (i < source.length && isInlineHtmlSpace(source[i])) i += 1;
    return source[i] === ">" ? i : -1;
  }

  if (isAsciiLetter(source.charCodeAt(start + 1))) {
    let schemeEnd = start + 2;
    while (schemeEnd < source.length && schemeEnd - (start + 1) < 32) {
      const code = source.charCodeAt(schemeEnd);
      if (
        isAsciiLetter(code)
        || (code >= 48 && code <= 57)
        || code === 43
        || code === 45
        || code === 46
      ) {
        schemeEnd += 1;
      } else {
        break;
      }
    }
    if (schemeEnd - (start + 1) >= 2 && source[schemeEnd] === ":") {
      let i = schemeEnd + 1;
      while (i < source.length) {
        const code = source.charCodeAt(i);
        if (code === 62) return i;
        if (code <= 32 || code === 60) break;
        i += 1;
      }
    }
  }

  const emailEnd = source.indexOf(">", start + 1);
  if (emailEnd > start + 1 && emailEnd - start <= 320) {
    const candidate = source.slice(start + 1, emailEnd);
    if (
      /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(
        candidate,
      )
    ) {
      return emailEnd;
    }
  }

  if (!isAsciiLetter(source.charCodeAt(start + 1))) return -1;
  let i = start + 2;
  while (i < source.length && isAsciiTagNameChar(source.charCodeAt(i))) i += 1;

  while (i < source.length) {
    const wsStart = i;
    while (i < source.length && isInlineHtmlSpace(source[i])) i += 1;
    if (i >= source.length) return -1;
    if (source[i] === ">") return i;
    if (source[i] === "/" && source[i + 1] === ">") return i + 1;
    if (i === wsStart || !isAsciiAttrNameStart(source.charCodeAt(i))) return -1;
    i += 1;
    while (i < source.length && isAsciiAttrNameChar(source.charCodeAt(i))) i += 1;
    const afterName = i;
    while (i < source.length && isInlineHtmlSpace(source[i])) i += 1;
    if (source[i] !== "=") {
      i = afterName;
      continue;
    }
    i += 1;
    while (i < source.length && isInlineHtmlSpace(source[i])) i += 1;
    if (i >= source.length) return -1;
    const quote = source[i];
    if (quote === '"' || quote === "'") {
      const closeQuote = source.indexOf(quote, i + 1);
      if (closeQuote < 0) return -1;
      i = closeQuote + 1;
    } else {
      const valStart = i;
      while (i < source.length) {
        const ch = source[i];
        if (
          isInlineHtmlSpace(ch)
          || ch === '"'
          || ch === "'"
          || ch === "="
          || ch === "<"
          || ch === ">"
          || ch === "`"
        ) {
          break;
        }
        i += 1;
      }
      if (i === valStart) return -1;
    }
  }
  return -1;
}

function findMatchingBracket(
  source: string,
  openIndex: number,
  blockContext?: InlineCodeBlockContext,
): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      const codeEnd = findInlineCodeSpanEnd(source, i, blockContext);
      if (codeEnd >= 0) {
        i = codeEnd - 1;
        continue;
      }
      while (i + 1 < source.length && source[i + 1] === "`") i += 1;
      continue;
    }
    if (ch === "<") {
      const angleEnd = findInlineAngleConstructEnd(source, i, blockContext);
      if (angleEnd >= 0) {
        i = angleEnd;
        continue;
      }
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isAsciiPunctuation(code: number): boolean {
  return (
    (code >= 33 && code <= 47)
    || (code >= 58 && code <= 64)
    || (code >= 91 && code <= 96)
    || (code >= 123 && code <= 126)
  );
}

function parseInlineMarkdownLinkTarget(
  source: string,
  openParenIndex: number,
  blockContext?: InlineCodeBlockContext,
): { closeParen: number; destination: string } | null {
  if (source[openParenIndex] !== "(") return null;
  let startContext: { startBqDepth: number; startMaxIndent: number } | null = null;
  let relLine = -1;
  const canCrossNewline = (nlIndex: number): boolean => {
    const nextLineStart = nlIndex + 1;
    if (nextLineStart > source.length) return false;
    if (blockContext) {
      if (relLine < 0) {
        relLine = findLineIndexAtOffset(
          blockContext.lineOffsets,
          blockContext.baseOffset + openParenIndex,
        );
      }
      relLine += 1;
      if (blockContext.blockStartLines.has(blockContext.chunkStartLine + relLine)) {
        return false;
      }
    }
    if (!startContext) {
      startContext = computeInlineCodeStartContext(source, openParenIndex);
    }
    const nextNl = source.indexOf("\n", nextLineStart);
    const lineEnd = nextNl < 0 ? source.length : nextNl;
    return !isInlineCodeBoundaryLine(
      source.slice(nextLineStart, lineEnd),
      startContext.startBqDepth,
      startContext.startMaxIndent,
    );
  };

  let i = openParenIndex + 1;
  const skipWs = (): boolean => {
    while (i < source.length) {
      const ch = source[i];
      if (ch === " " || ch === "\t") {
        i += 1;
        continue;
      }
      if (ch === "\n") {
        if (!canCrossNewline(i)) return false;
        i += 1;
        if (startContext && startContext.startBqDepth > 0) {
          let remaining = startContext.startBqDepth;
          while (remaining > 0 && i < source.length) {
            const bqMatch = source.slice(i, i + 5).match(/^ {0,3}>[ \t]?/);
            if (!bqMatch) break;
            i += bqMatch[0].length;
            remaining -= 1;
          }
        }
        continue;
      }
      break;
    }
    return true;
  };

  if (!skipWs()) return null;
  if (i >= source.length) return null;
  if (source[i] === ")") {
    return { closeParen: i, destination: "" };
  }

  let rawDest = "";
  if (source[i] === "<") {
    const destStart = i + 1;
    i += 1;
    let closedAngle = false;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\" && i + 1 < source.length && isAsciiPunctuation(source.charCodeAt(i + 1))) {
        i += 2;
        continue;
      }
      if (ch === "\n" || ch === "<") return null;
      if (ch === ">") {
        rawDest = source.slice(destStart, i);
        i += 1;
        closedAngle = true;
        break;
      }
      i += 1;
    }
    if (!closedAngle) return null;
  } else {
    const destStart = i;
    let parenDepth = 0;
    while (i < source.length) {
      const code = source.charCodeAt(i);
      if (code <= 32 || code === 127) break;
      if (code === 92 && i + 1 < source.length && isAsciiPunctuation(source.charCodeAt(i + 1))) {
        i += 2;
        continue;
      }
      if (code === 40) {
        parenDepth += 1;
        if (parenDepth > 32) return null;
        i += 1;
        continue;
      }
      if (code === 41) {
        if (parenDepth === 0) break;
        parenDepth -= 1;
        i += 1;
        continue;
      }
      i += 1;
    }
    if (parenDepth !== 0 || i === destStart) return null;
    rawDest = source.slice(destStart, i);
  }

  const afterDest = i;
  if (!skipWs()) return null;
  if (i >= source.length) return null;
  if (source[i] === ")") {
    return { closeParen: i, destination: decodeMarkdownDestination(rawDest) };
  }

  if (i === afterDest) return null;
  const openTitle = source[i];
  if (openTitle !== '"' && openTitle !== "'" && openTitle !== "(") return null;
  const closeTitle = openTitle === "(" ? ")" : openTitle;
  i += 1;
  let closedTitle = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length && isAsciiPunctuation(source.charCodeAt(i + 1))) {
      i += 2;
      continue;
    }
    if (ch === "\n") {
      if (!canCrossNewline(i)) return null;
      i += 1;
      continue;
    }
    if (openTitle === "(" && ch === "(") return null;
    if (ch === closeTitle) {
      i += 1;
      closedTitle = true;
      break;
    }
    i += 1;
  }
  if (!closedTitle) return null;

  if (!skipWs()) return null;
  if (i >= source.length || source[i] !== ")") return null;
  return { closeParen: i, destination: decodeMarkdownDestination(rawDest) };
}

const ADDRESS_LIKE_INLINE_DEST_RE = /^[a-z][a-z0-9+.-]*:|[/\\]/i;

interface LooseInlineCloseParenScanState {
  lastCloseParenIndex: number;
  lastAngleCloseIndex: number;
  remainingCloseParens: Int32Array | null;
}

function createLooseInlineCloseParenScanState(source: string): LooseInlineCloseParenScanState {
  return {
    lastCloseParenIndex: source.lastIndexOf(")"),
    lastAngleCloseIndex: source.lastIndexOf(">"),
    remainingCloseParens: null,
  };
}

function buildRemainingCloseParens(source: string): Int32Array {
  const counts = new Int32Array(source.length + 1);
  let total = 0;
  for (let i = source.length - 1; i >= 0; i -= 1) {
    if (source.charCodeAt(i) === 41) total += 1;
    counts[i] = total;
  }
  return counts;
}

function findLooseMarkdownLinkCloseParen(
  source: string,
  start: number,
  scanState: LooseInlineCloseParenScanState,
): number {
  if (start > scanState.lastCloseParenIndex) return -1;
  const remainingCloseParens = scanState.remainingCloseParens;
  let i = start;
  while (i < source.length && (source[i] === " " || source[i] === "\t" || source[i] === "\n")) {
    i += 1;
  }
  let depth = 0;
  let inAngles = false;
  let titleQuote: '"' | "'" | null = null;
  let afterWhitespace = false;
  const destStart = i;
  for (; i <= scanState.lastCloseParenIndex; i += 1) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i += 1;
      afterWhitespace = false;
      continue;
    }
    if (titleQuote) {
      if (ch === titleQuote) titleQuote = null;
      continue;
    }
    if (ch === "<" && i === destStart) {
      if (i >= scanState.lastAngleCloseIndex) return -1;
      inAngles = true;
      afterWhitespace = false;
      continue;
    }
    if (ch === ">" && inAngles) {
      inAngles = false;
      afterWhitespace = false;
      continue;
    }
    if (!inAngles) {
      if (ch === " " || ch === "\t" || ch === "\n") {
        afterWhitespace = true;
        continue;
      }
      if (afterWhitespace && (ch === '"' || ch === "'")) {
        titleQuote = ch;
        afterWhitespace = false;
        continue;
      }
      afterWhitespace = false;
      if (ch === "(") {
        depth += 1;
        if (remainingCloseParens && remainingCloseParens[i + 1] <= depth) return -1;
      } else if (ch === ")") {
        if (depth === 0) return i;
        depth -= 1;
      }
    }
  }
  if (!scanState.remainingCloseParens) {
    scanState.remainingCloseParens = buildRemainingCloseParens(source);
  }
  return -1;
}

function extractLooseMarkdownLinkDestination(rawInside: string): string {
  if (!rawInside) return "";
  if (rawInside.startsWith("<")) {
    for (let i = 1; i < rawInside.length; i += 1) {
      if (rawInside[i] === "\\" && i + 1 < rawInside.length) {
        i += 1;
        continue;
      }
      if (rawInside[i] === ">") {
        return decodeMarkdownDestination(rawInside.slice(1, i).trim());
      }
    }
    return decodeMarkdownDestination(rawInside.slice(1).trim());
  }
  const spaceIndex = rawInside.search(/\s/);
  const token = spaceIndex >= 0 ? rawInside.slice(0, spaceIndex) : rawInside;
  return decodeMarkdownDestination(token);
}

function findMalformedInlineAddress(
  source: string,
  open: number,
  scanState: LooseInlineCloseParenScanState,
): { closeParen: number; destination: string } | null {
  const closeParen = findLooseMarkdownLinkCloseParen(source, open + 1, scanState);
  if (closeParen < 0) return null;
  const destination = extractLooseMarkdownLinkDestination(
    source.slice(open + 1, closeParen).trim().replace(/^(?:>\s*)+/, ""),
  );
  if (!ADDRESS_LIKE_INLINE_DEST_RE.test(destination)) return null;
  return isPortableHttpMediaUrl(destination) ? null : { closeParen, destination };
}

function computeLineOffsets(lines: readonly string[]): number[] {
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  return offsets;
}

function findDefLabelSpan(
  chunkText: string,
  chunkLines: readonly string[],
  lineOffsets: readonly number[],
  relStartLine: number,
): { start: number; end: number; label: string } | null {
  const line = chunkLines[relStartLine];
  if (line === undefined) return null;
  const bracketInLine = line.indexOf("[");
  if (bracketInLine < 0) return null;
  const start = lineOffsets[relStartLine] + bracketInLine;
  const close = findMatchingBracket(chunkText, start);
  if (close < 0 || chunkText[close + 1] !== ":") return null;
  return {
    start,
    end: close + 2,
    label: chunkText.slice(start + 1, close),
  };
}

function defsWithinChunk(
  defs: readonly LexedMarkdownRefDef[],
  startLine: number,
  lineCount: number,
): LexedMarkdownRefDef[] {
  const endExclusive = startLine + lineCount;
  return defs.filter(
    (def) => def.startLine >= startLine && def.endLine < endExclusive,
  );
}

function sanitizeImagesInText(
  text: string,
  refDefs: ReadonlyMap<string, string>,
  strippedRefKeys: Set<string>,
  protectedDefLabelEnds?: ReadonlyMap<number, number>,
  blockContext?: InlineCodeBlockContext,
): string {
  let output = "";
  let angleUntil = 0;
  let index = 0;
  let looseParenScanState: LooseInlineCloseParenScanState | undefined;
  while (index < text.length) {
    if (text[index] === "\\" && index + 1 < text.length) {
      output += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (text[index] === "`" && index < angleUntil) {
      output += "`";
      index += 1;
      continue;
    }
    if (text[index] === "`") {
      const codeEnd = findInlineCodeSpanEnd(text, index, blockContext);
      if (codeEnd >= 0) {
        output += text.slice(index, codeEnd);
        index = codeEnd;
        continue;
      }
      let end = index + 1;
      while (end < text.length && text[end] === "`") end += 1;
      output += text.slice(index, end);
      index = end;
      continue;
    }
    if (protectedDefLabelEnds && text[index] === "[") {
      const protectedEnd = protectedDefLabelEnds.get(index);
      if (protectedEnd !== undefined) {
        output += text.slice(index, protectedEnd);
        index = protectedEnd;
        continue;
      }
    }
    if (text[index] === "!" && text[index + 1] === "[") {
      const altEnd = findMatchingBracket(text, index + 1, blockContext);
      if (altEnd >= 0) {
        const alt = text.slice(index + 2, altEnd);
        const altContext = blockContext
          ? { ...blockContext, baseOffset: blockContext.baseOffset + index + 2 }
          : undefined;
        const afterAlt = text[altEnd + 1];
        if (afterAlt === "(") {
          const inlineTarget = parseInlineMarkdownLinkTarget(text, altEnd + 1, blockContext);
          if (inlineTarget) {
            const { closeParen, destination } = inlineTarget;
            const sanitizedAlt = sanitizeImagesInText(
              alt,
              refDefs,
              strippedRefKeys,
              undefined,
              altContext,
            );
            if (!isPortableHttpMediaUrl(destination)) {
              const label =
                sanitizeSingleLine(sanitizedAlt) || destinationLabel(destination) || "image";
              output += `[${label}]`;
              index = closeParen + 1;
              continue;
            }
            output += `![${sanitizedAlt}]${text.slice(altEnd + 1, closeParen + 1)}`;
            index = closeParen + 1;
            continue;
          }
          if (!looseParenScanState) {
            looseParenScanState = createLooseInlineCloseParenScanState(text);
          }
          const malformed = findMalformedInlineAddress(text, altEnd + 1, looseParenScanState);
          if (malformed) {
            const sanitizedAlt = sanitizeImagesInText(
              alt,
              refDefs,
              strippedRefKeys,
              undefined,
              altContext,
            );
            if (!alt.startsWith("^")) {
              const refKey = normalizeMarkdownRefLabel(alt);
              const refDestination = refDefs.get(refKey);
              if (refDestination !== undefined && !isPortableHttpMediaUrl(refDestination)) {
                strippedRefKeys.add(refKey);
              }
            }
            const label =
              sanitizeSingleLine(sanitizedAlt)
              || destinationLabel(malformed.destination)
              || "image";
            output += `[${label}]`;
            index = malformed.closeParen + 1;
            continue;
          }
        } else if (afterAlt === "[") {
          const refEnd = findMatchingBracket(text, altEnd + 1, blockContext);
          if (refEnd >= 0) {
            const rawRef = text.slice(altEnd + 2, refEnd);
            if (!rawRef.startsWith("^")) {
              const refKey = normalizeMarkdownRefLabel(rawRef || alt);
              const destination = refDefs.get(refKey);
              if (destination !== undefined) {
                const sanitizedAlt = sanitizeImagesInText(
                  alt,
                  refDefs,
                  strippedRefKeys,
                  undefined,
                  altContext,
                );
                if (!isPortableHttpMediaUrl(destination)) {
                  strippedRefKeys.add(refKey);
                  const label =
                    sanitizeSingleLine(sanitizedAlt) || destinationLabel(destination) || "image";
                  output += `[${label}]`;
                  index = refEnd + 1;
                  continue;
                }
                output += `![${sanitizedAlt}]${text.slice(altEnd + 1, refEnd + 1)}`;
                index = refEnd + 1;
                continue;
              }
            }
          }
        }
        if (afterAlt !== "[" && !alt.startsWith("^")) {
          const refKey = normalizeMarkdownRefLabel(alt);
          const destination = refDefs.get(refKey);
          if (destination !== undefined) {
            const sanitizedAlt = sanitizeImagesInText(
              alt,
              refDefs,
              strippedRefKeys,
              undefined,
              altContext,
            );
            if (!isPortableHttpMediaUrl(destination)) {
              strippedRefKeys.add(refKey);
              const label =
                sanitizeSingleLine(sanitizedAlt) || destinationLabel(destination) || "image";
              output += `[${label}]`;
              index = altEnd + 1;
              continue;
            }
            output += `![${sanitizedAlt}]`;
            index = altEnd + 1;
            continue;
          }
        }
      }
    }

    if (
      text[index] === "<"
      && /^<img(?=[\s/>])/i.test(text.slice(index, index + 5))
    ) {
      const tagEnd = findHtmlTagEnd(text, index + 4);
      if (tagEnd >= 0) {
        const { srcs, srcsetUrls, alt, title } = parseHtmlImgTagAttrs(
          text.slice(index + 4, tagEnd),
        );
        const allUrls = [...srcs, ...srcsetUrls];
        if (allUrls.length > 0 && allUrls.some((url) => !isPortableHttpMediaUrl(url))) {
          const firstUnsafe = allUrls.find((url) => !isPortableHttpMediaUrl(url)) ?? "";
          const sanitizedAlt = alt ? sanitizeImagesInText(alt, refDefs, strippedRefKeys) : "";
          const sanitizedTitle = title
            ? sanitizeImagesInText(title, refDefs, strippedRefKeys)
            : "";
          const label =
            sanitizeSingleLine(sanitizedAlt)
            || sanitizeSingleLine(sanitizedTitle)
            || destinationLabel(firstUnsafe)
            || "image";
          output += `[${label}]`;
          index = tagEnd + 1;
          continue;
        }
        output += text.slice(index, tagEnd + 1);
        index = tagEnd + 1;
        continue;
      }
    }

    if (text[index] === "<") {
      const angleEnd = findInlineAngleConstructEnd(text, index, blockContext);
      if (angleEnd >= angleUntil) angleUntil = angleEnd + 1;
    }

    output += text[index];
    index += 1;
  }
  return output;
}

function sanitizeUnsafeInlineMedia(input: string): string {
  const normalized = normalizeLineEndings(input);
  const { chunks, defs, blockStartLines } = lexMarkdownStructure(normalized);
  const refDefs = new Map<string, string>();
  for (const def of defs) {
    if (!refDefs.has(def.key)) refDefs.set(def.key, decodeHtmlEntities(def.href));
  }

  const strippedRefKeys = new Set<string>();
  let hadProtectedLabels = false;
  const rewrittenFull = chunks
    .map((chunk) => {
      if (chunk.kind !== "text") return chunk.lines.join("\n");
      const text = chunk.lines.join("\n");
      if (!text.includes("![") && !/<img(?=[\s/>])/i.test(text)) return text;
      const lineOffsets = computeLineOffsets(chunk.lines);
      const chunkDefs = defsWithinChunk(defs, chunk.startLine, chunk.lines.length);
      let protectedDefLabelEnds: Map<number, number> | undefined;
      if (chunkDefs.length > 0) {
        for (const def of chunkDefs) {
          const span = findDefLabelSpan(
            text,
            chunk.lines,
            lineOffsets,
            def.startLine - chunk.startLine,
          );
          if (!span) continue;
          if (!span.label.includes("![") && !/<img(?=[\s/>])/i.test(span.label)) {
            continue;
          }
          if (!protectedDefLabelEnds) protectedDefLabelEnds = new Map<number, number>();
          protectedDefLabelEnds.set(span.start, span.end);
          hadProtectedLabels = true;
        }
      }
      return sanitizeImagesInText(text, refDefs, strippedRefKeys, protectedDefLabelEnds, {
        chunkStartLine: chunk.startLine,
        lineOffsets,
        blockStartLines,
        baseOffset: 0,
      });
    })
    .join("\n");

  if (strippedRefKeys.size === 0 && !hadProtectedLabels) return rewrittenFull;

  const { defs: postDefs } = lexMarkdownStructure(rewrittenFull);
  if (postDefs.length === 0) return rewrittenFull;

  const lines = rewrittenFull.split("\n");
  const removedLines = new Set<number>();
  const lineOffsets = hadProtectedLabels ? computeLineOffsets(lines) : [];
  const labelRewrites: Array<{ start: number; end: number; replacement: string }> = [];

  for (const def of postDefs) {
    if (strippedRefKeys.has(def.key)) {
      for (let lineIdx = def.startLine; lineIdx <= def.endLine; lineIdx += 1) {
        removedLines.add(lineIdx);
      }
      continue;
    }
    if (hadProtectedLabels) {
      const span = findDefLabelSpan(rewrittenFull, lines, lineOffsets, def.startLine);
      if (span && (span.label.includes("![") || /<img(?=[\s/>])/i.test(span.label))) {
        const cleanLabel = sanitizeImagesInText(span.label, refDefs, strippedRefKeys);
        labelRewrites.push({
          start: span.start,
          end: span.end,
          replacement: `[${cleanLabel}]:`,
        });
      }
    }
  }

  let outputText = rewrittenFull;
  if (labelRewrites.length > 0) {
    labelRewrites.sort((a, b) => b.start - a.start);
    for (const edit of labelRewrites) {
      outputText = `${outputText.slice(0, edit.start)}${edit.replacement}${outputText.slice(edit.end)}`;
    }
  }
  if (removedLines.size === 0) return outputText;
  return outputText
    .split("\n")
    .filter((_, lineIdx) => !removedLines.has(lineIdx))
    .join("\n");
}

function rewriteReferencesInSegment(
  segment: string,
  labelMap: ReadonlyMap<string, string>,
  imagesOnly = false,
  blockContext?: InlineCodeBlockContext,
): string {
  let output = "";
  let index = 0;
  while (index < segment.length) {
    if (segment[index] === "\\" && index + 1 < segment.length) {
      output += segment.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (segment[index] === "`") {
      const codeEnd = findInlineCodeSpanEnd(segment, index, blockContext);
      if (codeEnd >= 0) {
        output += segment.slice(index, codeEnd);
        index = codeEnd;
        continue;
      }
      let end = index + 1;
      while (end < segment.length && segment[end] === "`") end += 1;
      output += segment.slice(index, end);
      index = end;
      continue;
    }
    if (segment[index] === "<") {
      const angleEnd = findInlineAngleConstructEnd(segment, index, blockContext);
      if (angleEnd >= 0) {
        output += segment.slice(index, angleEnd + 1);
        index = angleEnd + 1;
        continue;
      }
    }
    const isImage = segment[index] === "!" && segment[index + 1] === "[";
    const openBracket = isImage ? index + 1 : segment[index] === "[" ? index : -1;
    if (openBracket >= 0 && (!imagesOnly || isImage)) {
      const closeBracket = findMatchingBracket(segment, openBracket, blockContext);
      if (closeBracket >= 0) {
        const inner = segment.slice(openBracket + 1, closeBracket);
        const innerContext = blockContext
          ? { ...blockContext, baseOffset: blockContext.baseOffset + openBracket + 1 }
          : undefined;
        const after = segment[closeBracket + 1];
        if (after === "(") {
          const inlineTarget = parseInlineMarkdownLinkTarget(
            segment,
            closeBracket + 1,
            blockContext,
          );
          if (inlineTarget) {
            const { closeParen } = inlineTarget;
            const rewrittenInner = isImage
              ? inner
              : rewriteReferencesInSegment(inner, labelMap, true, innerContext);
            output += `${isImage ? "!" : ""}[${rewrittenInner}]${segment.slice(closeBracket + 1, closeParen + 1)}`;
            index = closeParen + 1;
            continue;
          }
        } else if (after === "[") {
          const refEnd = findMatchingBracket(segment, closeBracket + 1, blockContext);
          if (refEnd >= 0) {
            const rawRef = segment.slice(closeBracket + 2, refEnd);
            if (!rawRef.startsWith("^")) {
              const refKey = normalizeMarkdownRefLabel(rawRef || inner);
              const scoped = labelMap.get(refKey);
              if (scoped) {
                const rewrittenInner = isImage
                  ? inner
                  : rewriteReferencesInSegment(inner, labelMap, true, innerContext);
                output += `${isImage ? "!" : ""}[${rewrittenInner}][${scoped}]`;
                index = refEnd + 1;
                continue;
              }
            }
          }
        }
        if (after !== "[" && !inner.startsWith("^")) {
          const refKey = normalizeMarkdownRefLabel(inner);
          const scoped = labelMap.get(refKey);
          if (scoped) {
            output += `${isImage ? "!" : ""}[${inner}][${scoped}]`;
            index = closeBracket + 1;
            continue;
          }
        }
      }
    }
    output += segment[index];
    index += 1;
  }
  return output;
}

function isolateReferenceDefinitions(input: string, scopeId: number): string {
  const { chunks, defs, blockStartLines } = lexMarkdownStructure(input);
  const refKeys = new Set<string>();
  for (const def of defs) refKeys.add(def.key);
  if (refKeys.size === 0) return input;

  const labelMap = new Map<string, string>();
  let index = 0;
  for (const key of refKeys) {
    index += 1;
    let candidate = `cindy-ref-${scopeId}-${index}`;
    while (refKeys.has(candidate)) {
      index += 1;
      candidate = `cindy-ref-${scopeId}-${index}`;
    }
    labelMap.set(key, candidate);
  }

  return chunks
    .map((chunk) => {
      if (chunk.kind !== "text") return chunk.lines.join("\n");
      const text = chunk.lines.join("\n");
      const lineOffsets = computeLineOffsets(chunk.lines);
      const chunkDefs = defsWithinChunk(defs, chunk.startLine, chunk.lines.length);
      if (chunkDefs.length === 0) {
        return text.includes("[")
          ? rewriteReferencesInSegment(text, labelMap, false, {
              chunkStartLine: chunk.startLine,
              lineOffsets,
              blockStartLines,
              baseOffset: 0,
            })
          : text;
      }

      let output = "";
      let cursor = 0;

      for (const def of chunkDefs) {
        const scoped = labelMap.get(def.key);
        if (!scoped) continue;
        const relStart = def.startLine - chunk.startLine;
        const relEnd = def.endLine - chunk.startLine;
        const span = findDefLabelSpan(text, chunk.lines, lineOffsets, relStart);
        if (!span || span.start < cursor) continue;
        const defEndOffset =
          lineOffsets[relEnd] + (chunk.lines[relEnd]?.length ?? 0);
        if (span.start > cursor) {
          const before = text.slice(cursor, span.start);
          output += before.includes("[")
            ? rewriteReferencesInSegment(before, labelMap, false, {
                chunkStartLine: chunk.startLine,
                lineOffsets,
                blockStartLines,
                baseOffset: cursor,
              })
            : before;
        }
        output += `[${scoped}]:${text.slice(span.end, defEndOffset)}`;
        cursor = defEndOffset;
      }

      if (cursor < text.length) {
        const tail = text.slice(cursor);
        output += tail.includes("[")
          ? rewriteReferencesInSegment(tail, labelMap, false, {
              chunkStartLine: chunk.startLine,
              lineOffsets,
              blockStartLines,
              baseOffset: cursor,
            })
          : tail;
      }
      return output;
    })
    .join("\n");
}

function closeUnclosedBlocks(input: string, closeTopLevelHtml: boolean): string {
  const normalized = normalizeLineEndings(input);
  const { openFence, openHtmlBlock } = lexMarkdownStructure(normalized);
  let out = normalized;
  if (openFence) {
    out = out.endsWith("\n")
      ? `${out}${openFence.closingLine}`
      : `${out}\n${openFence.closingLine}`;
  }
  if (closeTopLevelHtml && openHtmlBlock) {
    out = out.endsWith("\n")
      ? `${out}${openHtmlBlock.closingLine}`
      : `${out}\n${openHtmlBlock.closingLine}`;
  }
  return out;
}

function prepareMarkdownBlock(raw: string, scopeId: number, closeTopLevelHtml: boolean): string {
  const stripped = stripChatQuoteMarkerLines(normalizeLineEndings(raw));
  const firstSanitized = sanitizeUnsafeInlineMedia(stripped);
  const redacted = redactSensitiveText(firstSanitized);
  const mediaSanitized =
    redacted === firstSanitized ? redacted : sanitizeUnsafeInlineMedia(redacted);
  const isolated = isolateReferenceDefinitions(mediaSanitized, scopeId);
  return closeUnclosedBlocks(isolated, closeTopLevelHtml);
}

function formatMarkdownBlockquote(raw: string, scopeId: number): string {
  const cleaned = prepareMarkdownBlock(raw, scopeId, false).trim();
  if (!cleaned) return "";
  return cleaned
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function formatTextBlock(raw: string, scopeId: number): string {
  const normalized = prepareMarkdownBlock(raw, scopeId, true);
  if (!normalized.trim()) return "";
  return normalized.replace(/^\n+|\n+$/g, "");
}

function formatBodyParts(
  parts: readonly ConversationShareBodyPart[],
  nextScopeId: () => number,
): string {
  const blocks: string[] = [];
  let inlineBuffer = "";

  const flushInline = () => {
    if (!inlineBuffer.trim()) {
      inlineBuffer = "";
      return;
    }
    const formatted = formatTextBlock(inlineBuffer, nextScopeId());
    if (formatted) blocks.push(formatted);
    inlineBuffer = "";
  };

  for (const part of parts) {
    if (part.kind === "quote") {
      flushInline();
      const quoted = formatMarkdownBlockquote(part.label, nextScopeId());
      if (quoted) blocks.push(quoted);
      continue;
    }
    inlineBuffer += part.kind === "text" ? part.text : part.label;
  }
  flushInline();
  return blocks.join("\n\n");
}

function formatAttachmentNames(
  attachments: readonly ConversationShareAttachment[] | undefined,
  formatAttachments?: (names: readonly string[]) => string,
): string {
  if (!attachments || attachments.length === 0) return "";
  const names = attachments
    .map((attachment) => safeAttachmentDisplayName(attachment.name))
    .filter(Boolean);
  if (names.length === 0) return "";
  return formatAttachments ? formatAttachments(names) : `Attachments: ${names.join(", ")}`;
}

function sanitizeHeadingMetadata(value: string | null | undefined): string {
  if (!value) return "";
  const normalized = normalizeLineEndings(value);
  const firstSanitized = sanitizeUnsafeInlineMedia(normalized);
  const redacted = redactSensitiveText(firstSanitized);
  const mediaSanitized =
    redacted === firstSanitized ? redacted : sanitizeUnsafeInlineMedia(redacted);
  return sanitizeSingleLine(mediaSanitized);
}

export function formatConversationShareMarkdown(
  messages: readonly ConversationShareMessage[],
  options: FormatConversationShareMarkdownOptions,
): string {
  const sections: string[] = [];
  const headingTitle =
    sanitizeHeadingMetadata(options.title) || sanitizeHeadingMetadata(options.fallbackTitle);
  if (headingTitle) {
    sections.push(`# ${headingTitle}`);
  }

  let scopeSeq = 0;
  const nextScopeId = () => {
    scopeSeq += 1;
    return scopeSeq;
  };

  for (const message of messages) {
    const speaker =
      sanitizeHeadingMetadata(message.author?.name)
      || (message.kind === "assistant"
        ? sanitizeHeadingMetadata(options.assistantLabel)
        : sanitizeHeadingMetadata(options.userLabel));

    const messageBlocks: string[] = [`## ${speaker}`];

    const primaryBody =
      message.bodyParts && message.bodyParts.length > 0
        ? formatBodyParts(message.bodyParts, nextScopeId)
        : formatTextBlock(
            message.kind === "assistant"
              ? conversationShareMarkdownRichBody(message, message.body)
              : message.body,
            nextScopeId(),
          );
    if (primaryBody) messageBlocks.push(primaryBody);

    if (message.secondaryBody) {
      const secondary = formatTextBlock(
        message.kind === "assistant"
          ? conversationShareMarkdownRichBody(message, message.secondaryBody)
          : message.secondaryBody,
        nextScopeId(),
      );
      if (secondary) messageBlocks.push(secondary);
    }

    const attachmentLine = formatAttachmentNames(
      message.attachments,
      options.formatAttachments,
    );
    if (attachmentLine) messageBlocks.push(attachmentLine);

    sections.push(messageBlocks.join("\n\n"));
  }

  return sections.length > 0 ? `${sections.join("\n\n")}\n` : "";
}
