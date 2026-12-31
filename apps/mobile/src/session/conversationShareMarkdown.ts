import { stripChatQuoteMarkerLines } from "@cindy/maker-shared/chat-quotes";
import { conversationShareMarkdownRichBody } from "@/session/conversationShareMarkdownRichAnswer";
import type {
  ConversationShareAttachment,
  ConversationShareBodyPart,
  ConversationShareMessage,
} from "@/session/conversationShareWebViewHtml";

const MAX_FILENAME_CODE_POINTS = 60;
const MAX_FILENAME_UTF8_BYTES = 180;
const FALLBACK_FILENAME_BASE = "conversation";

const AUTH_QUERY_PARAM_NAME_PATTERN =
  "x-amz-(?:signature|credential|security-token)|x-oss-(?:signature|security-token|credential)|x-goog-(?:signature|credential)|ossaccesskeyid|signature|sig|token|access_token|auth|api[_-]?key|apikey|secret|expires|se|sp|sv|sr";
const AUTH_QUERY_PARAM_RE = new RegExp(
  `(?:^|[?&])(?:${AUTH_QUERY_PARAM_NAME_PATTERN})=`,
  "i",
);
const AUTH_QUERY_PARAM_NAME_RE = new RegExp(
  `^(?:${AUTH_QUERY_PARAM_NAME_PATTERN})$`,
  "i",
);
const CONTENT_REF_DEF_RE = /^( {0,3})\[([^\]\n]+)\]:([ \t]*.*)$/;
const HTML_IMG_ATTR_RE =
  /([A-Za-z_:][A-Za-z0-9:._-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>]+)))?/g;

interface ParsedLinkRefDefinition {
  startLine: number;
  endLine: number;
  prefix: string;
  label: string;
  key: string;
  destination: string;
  afterColon: string;
}

type ContainerFrame =
  | { kind: "blockquote" }
  | { kind: "list"; contentIndent: number };

interface OpenCodeFence {
  char: "`" | "~";
  length: number;
  containers: readonly ContainerFrame[];
  closingPrefix: string;
}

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
    sanitizeFilenameCandidate(title)
    || sanitizeFilenameCandidate(fallbackTitle)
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

function stripLeadingColumns(
  text: string,
  startCol: number,
  targetCols: number,
): { rest: string; nextCol: number } {
  let pos = 0;
  let col = startCol;
  while (pos < text.length && col - startCol < targetCols) {
    const ch = text[pos];
    if (ch === " ") {
      pos += 1;
      col += 1;
    } else if (ch === "\t") {
      const tabWidth = 4 - (col % 4);
      pos += 1;
      col += tabWidth;
      const overshoot = col - startCol - targetCols;
      if (overshoot > 0) {
        return {
          rest: `${" ".repeat(overshoot)}${text.slice(pos)}`,
          nextCol: startCol + targetCols,
        };
      }
    } else {
      break;
    }
  }
  return { rest: text.slice(pos), nextCol: col };
}

function matchExistingContainers(
  line: string,
  containers: readonly ContainerFrame[],
): { matched: number; rest: string; col: number } {
  let rest = line;
  let col = 0;
  let matched = 0;

  for (let i = 0; i < containers.length; i += 1) {
    const frame = containers[i];
    if (frame.kind === "blockquote") {
      const ws = measureLeadingWhitespace(rest, col);
      if (ws.cols <= 3 && rest[ws.pos] === ">") {
        let nextRest = rest.slice(ws.pos + 1);
        let nextCol = col + ws.cols + 1;
        if (nextRest[0] === " " || nextRest[0] === "\t") {
          const stripped = stripLeadingColumns(nextRest, nextCol, 1);
          nextRest = stripped.rest;
          nextCol = stripped.nextCol;
        }
        rest = nextRest;
        col = nextCol;
        matched = i + 1;
        continue;
      }
      break;
    }

    if (/^[ \t]*$/.test(rest)) {
      rest = "";
      matched = i + 1;
      continue;
    }
    const ws = measureLeadingWhitespace(rest, col);
    if (ws.cols < frame.contentIndent) break;
    const stripped = stripLeadingColumns(rest, col, frame.contentIndent);
    rest = stripped.rest;
    col = stripped.nextCol;
    matched = i + 1;
  }

  return { matched, rest, col };
}

function consumeNewContainers(
  initialRest: string,
  initialCol: number,
  containers: ContainerFrame[],
): string {
  let rest = initialRest;
  let col = initialCol;

  while (rest.length > 0) {
    const ws = measureLeadingWhitespace(rest, col);
    if (ws.cols > 3) break;
    const afterWs = rest.slice(ws.pos);

    if (afterWs[0] === ">") {
      let nextRest = afterWs.slice(1);
      let nextCol = col + ws.cols + 1;
      if (nextRest[0] === " " || nextRest[0] === "\t") {
        const stripped = stripLeadingColumns(nextRest, nextCol, 1);
        nextRest = stripped.rest;
        nextCol = stripped.nextCol;
      }
      containers.push({ kind: "blockquote" });
      rest = nextRest;
      col = nextCol;
      continue;
    }

    const listMatch = afterWs.match(/^([-+*]|\d{1,9}[.)])(?:([ \t]+)|$)/);
    if (listMatch) {
      const markerLen = listMatch[1].length;
      const afterMarker = afterWs.slice(markerLen);
      const afterMarkerCol = col + ws.cols + markerLen;
      if (/^[ \t]*$/.test(afterMarker)) {
        containers.push({ kind: "list", contentIndent: ws.cols + markerLen + 1 });
        rest = "";
        break;
      }
      const postWs = measureLeadingWhitespace(afterMarker, afterMarkerCol);
      const consumeCols = postWs.cols >= 5 ? 1 : postWs.cols;
      const stripped = stripLeadingColumns(afterMarker, afterMarkerCol, consumeCols);
      containers.push({
        kind: "list",
        contentIndent: ws.cols + markerLen + consumeCols,
      });
      rest = stripped.rest;
      col = stripped.nextCol;
      continue;
    }

    break;
  }

  return rest;
}

function containerClosingPrefix(containers: readonly ContainerFrame[]): string {
  return containers
    .map((frame) =>
      frame.kind === "blockquote" ? "> " : " ".repeat(frame.contentIndent),
    )
    .join("");
}

interface MarkdownScannedChunk {
  kind: "fence" | "text";
  lines: string[];
  initialContainers: readonly ContainerFrame[];
}

function scanMarkdownFencedLines(normalized: string): {
  chunks: MarkdownScannedChunk[];
  openFence: OpenCodeFence | null;
} {
  const chunks: MarkdownScannedChunk[] = [];
  const containers: ContainerFrame[] = [];
  let openFence: OpenCodeFence | null = null;
  let current: MarkdownScannedChunk | null = null;

  const pushLine = (
    kind: "fence" | "text",
    line: string,
    lineStartContainers: readonly ContainerFrame[],
  ) => {
    if (!current || current.kind !== kind) {
      current = { kind, lines: [line], initialContainers: lineStartContainers };
      chunks.push(current);
      return;
    }
    current.lines.push(line);
  };

  for (const line of normalized.split("\n")) {
    const lineStartContainers = [...containers];
    const { matched, rest, col } = matchExistingContainers(line, containers);
    if (matched < containers.length) {
      containers.length = matched;
      if (openFence && matched < openFence.containers.length) {
        openFence = null;
      }
    }

    if (openFence) {
      pushLine("fence", line, lineStartContainers);
      const closeMatch = rest.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch
        && closeMatch[1][0] === openFence.char
        && closeMatch[1].length >= openFence.length
      ) {
        openFence = null;
      }
      continue;
    }

    const contentRest = consumeNewContainers(rest, col, containers);
    const openMatch = contentRest.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2];
      const char = marker[0] as "`" | "~";
      if (!(char === "`" && info.includes("`"))) {
        openFence = {
          char,
          length: marker.length,
          containers: [...containers],
          closingPrefix: containerClosingPrefix(containers),
        };
        pushLine("fence", line, lineStartContainers);
        continue;
      }
    }

    pushLine("text", line, lineStartContainers);
  }

  return { chunks, openFence };
}

export function closeUnclosedCodeFences(input: string): string {
  const normalized = normalizeLineEndings(input);
  const { openFence } = scanMarkdownFencedLines(normalized);
  if (!openFence) return normalized;
  const closing = `${openFence.closingPrefix}${openFence.char.repeat(openFence.length)}`;
  return normalized.endsWith("\n") ? `${normalized}${closing}` : `${normalized}\n${closing}`;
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
    return extractUrlPathnameBasename(normalized);
  }
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 1] ?? normalized).trim();
}

function hasSensitiveQueryParams(rawPart: string): boolean {
  if (!rawPart) return false;
  if (AUTH_QUERY_PARAM_RE.test(`?${rawPart}`)) return true;
  for (const entry of rawPart.split("&")) {
    const eqIndex = entry.indexOf("=");
    if (eqIndex < 0) continue;
    const rawKey = entry.slice(0, eqIndex);
    const questionIndex = rawKey.lastIndexOf("?");
    const candidates =
      questionIndex >= 0 ? [rawKey, rawKey.slice(questionIndex + 1)] : [rawKey];
    for (const candidate of candidates) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(candidate.replace(/\+/g, " "));
      } catch {
        return true;
      }
      if (AUTH_QUERY_PARAM_NAME_RE.test(decoded.trim())) return true;
    }
  }
  return false;
}

function isPortableHttpImageUrl(rawDestination: string): boolean {
  let target = rawDestination.trim();
  if (!target) return false;
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  }
  if (!/^https?:\/\//i.test(target)) return false;
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.search && hasSensitiveQueryParams(parsed.search.slice(1))) return false;
  if (parsed.hash && hasSensitiveQueryParams(parsed.hash.slice(1))) return false;
  return true;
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

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:(amp|lt|gt|quot|apos|colon|sol|equals|quest|num)|#(\d+)|#x([0-9a-fA-F]+));/gi,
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
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
        return entity;
      }
      return String.fromCodePoint(codePoint);
    },
  );
}

function decodeMarkdownDestination(raw: string): string {
  return raw.replace(
    /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])|&(?:(?:amp|lt|gt|quot|apos|colon|sol|equals|quest|num)|#\d+|#x[0-9a-fA-F]+);/gi,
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

function findInlineCodeSpanEnd(source: string, tickStart: number): number {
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

  const { startBqDepth, startMaxIndent } = computeInlineCodeStartContext(source, tickStart);
  let lineStart = firstNewline + 1;
  while (lineStart <= source.length) {
    const nextNewline = source.indexOf("\n", lineStart);
    const lineEnd = nextNewline < 0 ? source.length : nextNewline;
    const line = source.slice(lineStart, lineEnd);
    if (isInlineCodeBoundaryLine(line, startBqDepth, startMaxIndent)) return -1;
    const hit = findClosingTicksInRange(source, lineStart, lineEnd, closingTicks, tickCount);
    if (hit >= 0) return hit;
    if (nextNewline < 0) break;
    lineStart = nextNewline + 1;
  }
  return -1;
}

function findMatchingBracket(source: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      const codeEnd = findInlineCodeSpanEnd(source, i);
      if (codeEnd >= 0) {
        i = codeEnd - 1;
        continue;
      }
      while (i + 1 < source.length && source[i + 1] === "`") i += 1;
      continue;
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

function findMarkdownLinkCloseParen(source: string, start: number): number {
  let i = start;
  while (i < source.length && /[ \t\n]/.test(source[i])) i += 1;
  let depth = 0;
  let inAngles = false;
  let titleQuote: '"' | "'" | null = null;
  let afterWhitespace = false;
  const destStart = i;
  for (; i < source.length; i += 1) {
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
      if (/[ \t\n]/.test(ch)) {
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
      } else if (ch === ")") {
        if (depth === 0) return i;
        depth -= 1;
      }
    }
  }
  return -1;
}

function extractMarkdownLinkDestination(rawInside: string): string {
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

function stripBlockquotePrefix(line: string, depth: number): string | null {
  let rest = line;
  for (let i = 0; i < depth; i += 1) {
    const match = rest.match(/^ {0,3}>[ \t]?/);
    if (!match) return null;
    rest = rest.slice(match[0].length);
  }
  return rest;
}

function consumeRefDestination(
  text: string,
): { destination: string; remainder: string } | null {
  if (!text) return null;
  if (text.startsWith("<")) {
    for (let i = 1; i < text.length; i += 1) {
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (text[i] === "<") return null;
      if (text[i] === ">") {
        const rawDest = text.slice(1, i).trim();
        const after = text.slice(i + 1);
        if (after && !/^[ \t]/.test(after)) return null;
        return {
          destination: decodeMarkdownDestination(rawDest),
          remainder: after.trim(),
        };
      }
    }
    return null;
  }
  let parenDepth = 0;
  let i = 0;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (/[ \t]/.test(ch)) break;
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      if (parenDepth === 0) return null;
      parenDepth -= 1;
    }
  }
  if (i === 0 || parenDepth !== 0) return null;
  return {
    destination: decodeMarkdownDestination(text.slice(0, i)),
    remainder: text.slice(i).trim(),
  };
}

function consumeRefTitle(
  lines: readonly string[],
  startLine: number,
  startText: string,
  bqDepth: number,
): number | null {
  const open = startText[0];
  if (open !== '"' && open !== "'" && open !== "(") return null;
  const close = open === "(" ? ")" : open;
  let lineIdx = startLine;
  let text = startText;
  let pos = 1;

  while (lineIdx < lines.length) {
    while (pos < text.length) {
      const ch = text[pos];
      if (ch === "\\" && pos + 1 < text.length) {
        pos += 2;
        continue;
      }
      if (open === "(" && ch === "(") return null;
      if (ch === close) {
        return text.slice(pos + 1).trim() === "" ? lineIdx : null;
      }
      pos += 1;
    }
    lineIdx += 1;
    if (lineIdx >= lines.length) return null;
    const stripped = stripBlockquotePrefix(lines[lineIdx], bqDepth);
    if (stripped === null || stripped.trim() === "") return null;
    text = stripped;
    pos = 0;
  }

  return null;
}

function parseLinkRefDefinitions(
  lines: readonly string[],
  initialContainers: readonly ContainerFrame[] = [],
): ParsedLinkRefDefinition[] {
  const definitions: ParsedLinkRefDefinition[] = [];
  const containers: ContainerFrame[] = [...initialContainers];

  for (let i = 0; i < lines.length; i += 1) {
    const { matched, rest: afterExisting, col } = matchExistingContainers(
      lines[i],
      containers,
    );
    containers.length = matched;
    const contentRest = consumeNewContainers(afterExisting, col, containers);
    const match = contentRest.match(CONTENT_REF_DEF_RE);
    if (!match) continue;
    const label = match[2];
    if (label.startsWith("^")) continue;
    const key = normalizeRefLabel(label);
    if (!key) continue;
    const bqDepth = containers.filter((frame) => frame.kind === "blockquote").length;
    let endLine = i;
    let rest = match[3].trim();
    if (!rest) {
      if (i + 1 >= lines.length) continue;
      const nextStripped = stripBlockquotePrefix(lines[i + 1], bqDepth);
      if (nextStripped === null || /^ {0,3}>/.test(nextStripped)) continue;
      const nextTrimmed = nextStripped.trim();
      if (
        !nextTrimmed
        || CONTENT_REF_DEF_RE.test(nextTrimmed)
        || /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(nextTrimmed)
      ) {
        continue;
      }
      endLine = i + 1;
      rest = nextTrimmed;
    }
    const parsedDest = consumeRefDestination(rest);
    if (!parsedDest || !parsedDest.destination) continue;

    if (parsedDest.remainder) {
      const titleEnd = consumeRefTitle(lines, endLine, parsedDest.remainder, bqDepth);
      if (titleEnd === null) continue;
      endLine = titleEnd;
    } else if (endLine + 1 < lines.length) {
      const nextStripped = stripBlockquotePrefix(lines[endLine + 1], bqDepth);
      if (nextStripped !== null && !/^ {0,3}>/.test(nextStripped)) {
        const nextTrimmed = nextStripped.trim();
        if (
          nextTrimmed
          && (nextTrimmed[0] === '"' || nextTrimmed[0] === "'" || nextTrimmed[0] === "(")
        ) {
          const titleEnd = consumeRefTitle(lines, endLine + 1, nextTrimmed, bqDepth);
          if (titleEnd !== null) endLine = titleEnd;
        }
      }
    }

    const bracketIndex = lines[i].indexOf(`[${label}]:`);
    const prefix = bracketIndex >= 0 ? lines[i].slice(0, bracketIndex) : "";

    definitions.push({
      startLine: i,
      endLine,
      prefix,
      label,
      key,
      destination: parsedDest.destination,
      afterColon: match[3],
    });
    for (let cont = i + 1; cont <= endLine; cont += 1) {
      const { matched: contMatched } = matchExistingContainers(lines[cont], containers);
      containers.length = contMatched;
    }
    i = endLine;
  }
  return definitions;
}

function sanitizeImagesInText(
  text: string,
  refDefs: ReadonlyMap<string, string>,
  strippedRefKeys: Set<string>,
  protectedDefLabelEnds?: ReadonlyMap<number, number>,
): string {
  let output = "";
  let index = 0;
  while (index < text.length) {
    if (text[index] === "\\" && index + 1 < text.length) {
      output += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (text[index] === "`") {
      const codeEnd = findInlineCodeSpanEnd(text, index);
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
      const altEnd = findMatchingBracket(text, index + 1);
      if (altEnd >= 0) {
        const alt = text.slice(index + 2, altEnd);
        const afterAlt = text[altEnd + 1];
        if (afterAlt === "(") {
          const closeParen = findMarkdownLinkCloseParen(text, altEnd + 2);
          if (closeParen >= 0) {
            const rawInside = text.slice(altEnd + 2, closeParen).trim();
            const destination = extractMarkdownLinkDestination(rawInside);
            const sanitizedAlt = sanitizeImagesInText(alt, refDefs, strippedRefKeys);
            if (!isPortableHttpImageUrl(destination)) {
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
        } else if (afterAlt === "[") {
          const refEnd = findMatchingBracket(text, altEnd + 1);
          if (refEnd >= 0) {
            const rawRef = text.slice(altEnd + 2, refEnd);
            if (!rawRef.startsWith("^")) {
              const refKey = normalizeRefLabel(rawRef || alt);
              const destination = refDefs.get(refKey);
              if (destination !== undefined) {
                const sanitizedAlt = sanitizeImagesInText(alt, refDefs, strippedRefKeys);
                if (!isPortableHttpImageUrl(destination)) {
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
        } else if (!alt.startsWith("^")) {
          const refKey = normalizeRefLabel(alt);
          const destination = refDefs.get(refKey);
          if (destination !== undefined) {
            const sanitizedAlt = sanitizeImagesInText(alt, refDefs, strippedRefKeys);
            if (!isPortableHttpImageUrl(destination)) {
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
        if (allUrls.length > 0 && allUrls.some((url) => !isPortableHttpImageUrl(url))) {
          const firstUnsafe = allUrls.find((url) => !isPortableHttpImageUrl(url)) ?? "";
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

    output += text[index];
    index += 1;
  }
  return output;
}

function sanitizeUnsafeInlineMedia(input: string): string {
  const normalized = normalizeLineEndings(input);
  const { chunks } = scanMarkdownFencedLines(normalized);
  const chunkDefs = chunks.map((chunk) =>
    chunk.kind === "text"
      ? parseLinkRefDefinitions(chunk.lines, chunk.initialContainers)
      : [],
  );
  const refDefs = new Map<string, string>();
  for (const defs of chunkDefs) {
    for (const def of defs) {
      if (!refDefs.has(def.key)) refDefs.set(def.key, def.destination);
    }
  }

  const strippedRefKeys = new Set<string>();
  const sanitizedChunks = chunks.map((chunk, chunkIdx) => {
    if (chunk.kind !== "text") return chunk;
    const text = chunk.lines.join("\n");
    if (!text.includes("![") && !/<img(?=[\s/>])/i.test(text)) return chunk;
    let protectedDefLabelEnds: Map<number, number> | undefined;
    const defs = chunkDefs[chunkIdx];
    if (defs.length > 0) {
      const lineOffsets: number[] = [];
      let offset = 0;
      for (const line of chunk.lines) {
        lineOffsets.push(offset);
        offset += line.length + 1;
      }
      for (const def of defs) {
        if (!def.label.includes("![") && !/<img(?=[\s/>])/i.test(def.label)) {
          continue;
        }
        const labelStart = lineOffsets[def.startLine] + def.prefix.length;
        const labelEnd = labelStart + def.label.length + 3;
        if (!protectedDefLabelEnds) protectedDefLabelEnds = new Map<number, number>();
        protectedDefLabelEnds.set(labelStart, labelEnd);
      }
    }
    const rewritten = sanitizeImagesInText(
      text,
      refDefs,
      strippedRefKeys,
      protectedDefLabelEnds,
    );
    return {
      kind: chunk.kind,
      lines: rewritten.split("\n"),
      initialContainers: chunk.initialContainers,
      hadProtectedLabels: protectedDefLabelEnds !== undefined,
    };
  });

  return sanitizedChunks
    .flatMap((chunk) => {
      if (chunk.kind !== "text") return chunk.lines;
      const hadProtected = "hadProtectedLabels" in chunk && chunk.hadProtectedLabels;
      if (strippedRefKeys.size === 0 && !hadProtected) return chunk.lines;
      const removedLines = new Set<number>();
      const rewrittenLabelLines = new Map<number, string>();
      for (const def of parseLinkRefDefinitions(chunk.lines, chunk.initialContainers)) {
        if (strippedRefKeys.has(def.key)) {
          for (let lineIdx = def.startLine; lineIdx <= def.endLine; lineIdx += 1) {
            removedLines.add(lineIdx);
          }
          continue;
        }
        if (hadProtected && (def.label.includes("![") || /<img(?=[\s/>])/i.test(def.label))) {
          const cleanLabel = sanitizeImagesInText(def.label, refDefs, strippedRefKeys);
          rewrittenLabelLines.set(
            def.startLine,
            `${def.prefix}[${cleanLabel}]:${def.afterColon}`,
          );
        }
      }
      if (removedLines.size === 0 && rewrittenLabelLines.size === 0) return chunk.lines;
      const out: string[] = [];
      for (let lineIdx = 0; lineIdx < chunk.lines.length; lineIdx += 1) {
        if (removedLines.has(lineIdx)) continue;
        out.push(rewrittenLabelLines.get(lineIdx) ?? chunk.lines[lineIdx]);
      }
      return out;
    })
    .join("\n");
}

function rewriteReferencesInSegment(
  segment: string,
  labelMap: ReadonlyMap<string, string>,
  imagesOnly = false,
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
      const codeEnd = findInlineCodeSpanEnd(segment, index);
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
    const isImage = segment[index] === "!" && segment[index + 1] === "[";
    const openBracket = isImage ? index + 1 : segment[index] === "[" ? index : -1;
    if (openBracket >= 0 && (!imagesOnly || isImage)) {
      const closeBracket = findMatchingBracket(segment, openBracket);
      if (closeBracket >= 0) {
        const inner = segment.slice(openBracket + 1, closeBracket);
        const after = segment[closeBracket + 1];
        if (after === "(") {
          const closeParen = findMarkdownLinkCloseParen(segment, closeBracket + 2);
          if (closeParen >= 0) {
            const rewrittenInner = isImage
              ? inner
              : rewriteReferencesInSegment(inner, labelMap, true);
            output += `${isImage ? "!" : ""}[${rewrittenInner}]${segment.slice(closeBracket + 1, closeParen + 1)}`;
            index = closeParen + 1;
            continue;
          }
        } else if (after === "[") {
          const refEnd = findMatchingBracket(segment, closeBracket + 1);
          if (refEnd >= 0) {
            const rawRef = segment.slice(closeBracket + 2, refEnd);
            if (!rawRef.startsWith("^")) {
              const refKey = normalizeRefLabel(rawRef || inner);
              const scoped = labelMap.get(refKey);
              if (scoped) {
                const rewrittenInner = isImage
                  ? inner
                  : rewriteReferencesInSegment(inner, labelMap, true);
                output += `${isImage ? "!" : ""}[${rewrittenInner}][${scoped}]`;
                index = refEnd + 1;
                continue;
              }
            }
          }
        } else if (!inner.startsWith("^")) {
          const refKey = normalizeRefLabel(inner);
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
  const { chunks } = scanMarkdownFencedLines(input);
  const chunkDefs = chunks.map((chunk) =>
    chunk.kind === "text"
      ? parseLinkRefDefinitions(chunk.lines, chunk.initialContainers)
      : [],
  );
  const refKeys = new Set<string>();
  for (const defs of chunkDefs) {
    for (const def of defs) refKeys.add(def.key);
  }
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
    .flatMap((chunk, chunkIdx) => {
      if (chunk.kind !== "text") return chunk.lines;
      const defByStart = new Map<number, ParsedLinkRefDefinition>();
      for (const def of chunkDefs[chunkIdx]) {
        defByStart.set(def.startLine, def);
      }

      const resultLines: string[] = [];
      const nonDefBuffer: string[] = [];

      const flushBuffer = () => {
        if (nonDefBuffer.length === 0) return;
        const text = nonDefBuffer.join("\n");
        const rewritten = text.includes("[")
          ? rewriteReferencesInSegment(text, labelMap)
          : text;
        resultLines.push(...rewritten.split("\n"));
        nonDefBuffer.length = 0;
      };

      for (let lineIdx = 0; lineIdx < chunk.lines.length; lineIdx += 1) {
        const def = defByStart.get(lineIdx);
        const scoped = def ? labelMap.get(def.key) : undefined;
        if (def && scoped) {
          flushBuffer();
          resultLines.push(`${def.prefix}[${scoped}]:${def.afterColon}`);
          for (let cont = def.startLine + 1; cont <= def.endLine; cont += 1) {
            resultLines.push(chunk.lines[cont]);
          }
          lineIdx = def.endLine;
          continue;
        }
        nonDefBuffer.push(chunk.lines[lineIdx]);
      }
      flushBuffer();
      return resultLines;
    })
    .join("\n");
}

function formatMarkdownBlockquote(raw: string, scopeId: number): string {
  const cleaned = closeUnclosedCodeFences(
    isolateReferenceDefinitions(
      sanitizeUnsafeInlineMedia(stripChatQuoteMarkerLines(normalizeLineEndings(raw))),
      scopeId,
    ),
  ).trim();
  if (!cleaned) return "";
  return cleaned
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function formatTextBlock(raw: string, scopeId: number): string {
  const normalized = closeUnclosedCodeFences(
    isolateReferenceDefinitions(
      sanitizeUnsafeInlineMedia(stripChatQuoteMarkerLines(normalizeLineEndings(raw))),
      scopeId,
    ),
  );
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

export function formatConversationShareMarkdown(
  messages: readonly ConversationShareMessage[],
  options: FormatConversationShareMarkdownOptions,
): string {
  const sections: string[] = [];
  const headingTitle =
    sanitizeSingleLine(options.title) || sanitizeSingleLine(options.fallbackTitle);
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
      sanitizeSingleLine(message.author?.name)
      || (message.kind === "assistant"
        ? sanitizeSingleLine(options.assistantLabel)
        : sanitizeSingleLine(options.userLabel));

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
