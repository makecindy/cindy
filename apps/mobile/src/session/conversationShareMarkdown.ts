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

const AUTH_QUERY_PARAM_RE =
  /(?:^|[?&])(?:x-amz-(?:signature|credential|security-token)|x-oss-(?:signature|security-token|credential)|x-goog-(?:signature|credential)|ossaccesskeyid|signature|sig|token|access_token|auth|api[_-]?key|apikey|secret|expires|se|sp|sv|sr)=/i;
const REF_DEF_LINE_RE = /^((?: {0,3}>[ \t]?)* {0,3})\[([^\]\n]+)\]:([ \t]*.*)$/;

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

function scanMarkdownFencedLines(normalized: string): {
  chunks: Array<{ kind: "fence" | "text"; lines: string[] }>;
  openFence: OpenCodeFence | null;
} {
  const chunks: Array<{ kind: "fence" | "text"; lines: string[] }> = [];
  const containers: ContainerFrame[] = [];
  let openFence: OpenCodeFence | null = null;
  let current: { kind: "fence" | "text"; lines: string[] } | null = null;

  const pushLine = (kind: "fence" | "text", line: string) => {
    if (!current || current.kind !== kind) {
      current = { kind, lines: [line] };
      chunks.push(current);
      return;
    }
    current.lines.push(line);
  };

  for (const line of normalized.split("\n")) {
    const { matched, rest, col } = matchExistingContainers(line, containers);
    if (matched < containers.length) {
      containers.length = matched;
      if (openFence && matched < openFence.containers.length) {
        openFence = null;
      }
    }

    if (openFence) {
      pushLine("fence", line);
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
        pushLine("fence", line);
        continue;
      }
    }

    pushLine("text", line);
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

function safeAttachmentDisplayName(raw: string): string {
  const normalized = sanitizeSingleLine(raw);
  if (!normalized) return "";
  const withoutQuery = normalized.split(/[?#]/, 1)[0] ?? normalized;
  const parts = withoutQuery.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 1] ?? normalized).trim();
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
  if (parsed.search && AUTH_QUERY_PARAM_RE.test(parsed.search)) return false;
  if (parsed.hash && AUTH_QUERY_PARAM_RE.test(parsed.hash.replace(/^#/, "?"))) {
    return false;
  }
  return true;
}

function destinationLabel(destination: string): string {
  const trimmed = destination.trim().replace(/^<|>$/g, "").trim();
  if (/^data:/i.test(trimmed)) return "";
  return safeAttachmentDisplayName(trimmed);
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function decodeHtmlAttrEntities(value: string): string {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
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
    if (ch === ">") return i;
  }
  return -1;
}

function readHtmlTagAttr(attrs: string, name: string): string | undefined {
  const pattern = new RegExp(
    `(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60/]+))`,
    "i",
  );
  const match = attrs.match(pattern);
  if (!match) return undefined;
  return decodeHtmlAttrEntities(match[1] ?? match[2] ?? match[3] ?? "");
}

function findInlineCodeSpanEnd(source: string, tickStart: number): number {
  let tickCount = 0;
  while (tickStart + tickCount < source.length && source[tickStart + tickCount] === "`") {
    tickCount += 1;
  }
  if (tickCount === 0) return -1;
  const closingTicks = "`".repeat(tickCount);
  let searchFrom = tickStart + tickCount;
  while (searchFrom < source.length) {
    const candidate = source.indexOf(closingTicks, searchFrom);
    if (candidate < 0) return -1;
    const beforeOk = candidate === 0 || source[candidate - 1] !== "`";
    const afterOk =
      candidate + tickCount >= source.length || source[candidate + tickCount] !== "`";
    if (beforeOk && afterOk) return candidate + tickCount;
    searchFrom = candidate + 1;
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
  let depth = 0;
  let inAngles = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i += 1;
      continue;
    }
    if (ch === "<" && i === start) {
      inAngles = true;
      continue;
    }
    if (ch === ">" && inAngles) {
      inAngles = false;
      continue;
    }
    if (!inAngles) {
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
    const end = rawInside.indexOf(">");
    return end > 1 ? rawInside.slice(1, end).trim() : rawInside.slice(1).trim();
  }
  const spaceIndex = rawInside.search(/\s/);
  return spaceIndex >= 0 ? rawInside.slice(0, spaceIndex) : rawInside;
}

function transformSkippingInlineCode(
  text: string,
  transform: (segment: string) => string,
): string {
  let result = "";
  let cursor = 0;
  while (cursor < text.length) {
    const tickStart = text.indexOf("`", cursor);
    if (tickStart < 0) {
      result += transform(text.slice(cursor));
      break;
    }
    if (tickStart > cursor) {
      result += transform(text.slice(cursor, tickStart));
    }
    const tickEnd = findInlineCodeSpanEnd(text, tickStart);
    if (tickEnd < 0) {
      result += transform(text.slice(tickStart));
      break;
    }
    result += text.slice(tickStart, tickEnd);
    cursor = tickEnd;
  }
  return result;
}

function collectLinkRefDefinitions(
  chunks: ReadonlyArray<{ kind: "fence" | "text"; lines: string[] }>,
): Map<string, string> {
  const refDefs = new Map<string, string>();
  for (const chunk of chunks) {
    if (chunk.kind !== "text") continue;
    for (let i = 0; i < chunk.lines.length; i += 1) {
      const match = chunk.lines[i].match(REF_DEF_LINE_RE);
      if (!match) continue;
      const rawLabel = match[2];
      if (rawLabel.startsWith("^")) continue;
      const key = normalizeRefLabel(rawLabel);
      if (!key || refDefs.has(key)) continue;
      let rest = match[3].trim();
      if (!rest && i + 1 < chunk.lines.length) {
        const nextLine = chunk.lines[i + 1].trim();
        if (nextLine && !nextLine.startsWith("[")) rest = nextLine;
      }
      const destination = extractMarkdownLinkDestination(rest);
      if (destination) refDefs.set(key, destination);
    }
  }
  return refDefs;
}

function sanitizeImagesInSegment(
  segment: string,
  refDefs: ReadonlyMap<string, string>,
  strippedRefKeys: Set<string>,
): string {
  let output = "";
  let index = 0;
  while (index < segment.length) {
    if (segment[index] === "\\" && index + 1 < segment.length) {
      output += segment.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (segment[index] === "!" && segment[index + 1] === "[") {
      const altEnd = findMatchingBracket(segment, index + 1);
      if (altEnd >= 0) {
        const alt = segment.slice(index + 2, altEnd);
        const afterAlt = segment[altEnd + 1];
        if (afterAlt === "(") {
          const closeParen = findMarkdownLinkCloseParen(segment, altEnd + 2);
          if (closeParen >= 0) {
            const rawInside = segment.slice(altEnd + 2, closeParen).trim();
            const destination = extractMarkdownLinkDestination(rawInside);
            if (!isPortableHttpImageUrl(destination)) {
              const label = sanitizeSingleLine(alt) || destinationLabel(destination) || "image";
              output += `[${label}]`;
              index = closeParen + 1;
              continue;
            }
          }
        } else if (afterAlt === "[") {
          const refEnd = findMatchingBracket(segment, altEnd + 1);
          if (refEnd >= 0) {
            const rawRef = segment.slice(altEnd + 2, refEnd);
            if (!rawRef.startsWith("^")) {
              const refKey = normalizeRefLabel(rawRef || alt);
              const destination = refDefs.get(refKey);
              if (destination !== undefined && !isPortableHttpImageUrl(destination)) {
                strippedRefKeys.add(refKey);
                const label = sanitizeSingleLine(alt) || destinationLabel(destination) || "image";
                output += `[${label}]`;
                index = refEnd + 1;
                continue;
              }
            }
          }
        } else if (!alt.startsWith("^")) {
          const refKey = normalizeRefLabel(alt);
          const destination = refDefs.get(refKey);
          if (destination !== undefined && !isPortableHttpImageUrl(destination)) {
            strippedRefKeys.add(refKey);
            const label = sanitizeSingleLine(alt) || destinationLabel(destination) || "image";
            output += `[${label}]`;
            index = altEnd + 1;
            continue;
          }
        }
      }
    }

    if (
      segment[index] === "<"
      && /^<img(?=[\s/>])/i.test(segment.slice(index, index + 5))
    ) {
      const tagEnd = findHtmlTagEnd(segment, index + 4);
      if (tagEnd >= 0) {
        const attrs = segment.slice(index + 4, tagEnd);
        const src = readHtmlTagAttr(attrs, "src");
        if (src !== undefined && !isPortableHttpImageUrl(src)) {
          const alt = readHtmlTagAttr(attrs, "alt");
          const title = readHtmlTagAttr(attrs, "title");
          const label =
            sanitizeSingleLine(alt)
            || sanitizeSingleLine(title)
            || destinationLabel(src)
            || "image";
          output += `[${label}]`;
          index = tagEnd + 1;
          continue;
        }
      }
    }

    output += segment[index];
    index += 1;
  }
  return output;
}

function sanitizeUnsafeInlineMedia(input: string): string {
  const normalized = normalizeLineEndings(input);
  const { chunks } = scanMarkdownFencedLines(normalized);
  const refDefs = collectLinkRefDefinitions(chunks);

  const strippedRefKeys = new Set<string>();
  const sanitizedChunks = chunks.map((chunk) => {
    if (chunk.kind !== "text") return chunk;
    const text = chunk.lines.join("\n");
    if (!text.includes("![") && !/<img(?=[\s/>])/i.test(text)) return chunk;
    const rewritten = transformSkippingInlineCode(text, (segment) =>
      sanitizeImagesInSegment(segment, refDefs, strippedRefKeys),
    );
    return { kind: chunk.kind, lines: rewritten.split("\n") };
  });

  return sanitizedChunks
    .flatMap((chunk) => {
      if (chunk.kind !== "text" || strippedRefKeys.size === 0) return chunk.lines;
      return chunk.lines.filter((line) => {
        const match = line.match(REF_DEF_LINE_RE);
        if (!match || match[2].startsWith("^")) return true;
        return !strippedRefKeys.has(normalizeRefLabel(match[2]));
      });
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
  const refDefs = collectLinkRefDefinitions(chunks);
  if (refDefs.size === 0) return input;

  const labelMap = new Map<string, string>();
  let index = 0;
  for (const key of refDefs.keys()) {
    index += 1;
    let candidate = `cindy-ref-${scopeId}-${index}`;
    while (refDefs.has(candidate)) {
      index += 1;
      candidate = `cindy-ref-${scopeId}-${index}`;
    }
    labelMap.set(key, candidate);
  }

  return chunks
    .flatMap((chunk) => {
      if (chunk.kind !== "text") return chunk.lines;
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

      for (const line of chunk.lines) {
        const match = line.match(REF_DEF_LINE_RE);
        if (match && !match[2].startsWith("^")) {
          const scoped = labelMap.get(normalizeRefLabel(match[2]));
          if (scoped) {
            flushBuffer();
            resultLines.push(`${match[1]}[${scoped}]:${match[3]}`);
            continue;
          }
        }
        nonDefBuffer.push(line);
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
