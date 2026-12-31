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
const REF_DEF_LINE_RE = /^ {0,3}\[([^\]]+)\]:[ \t]*(.+)$/;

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

export function closeUnclosedCodeFences(input: string): string {
  const normalized = normalizeLineEndings(input);
  let openFence: { char: "`" | "~"; length: number } | null = null;
  for (const line of normalized.split("\n")) {
    if (!openFence) {
      const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2];
        const char = marker[0] as "`" | "~";
        if (char === "`" && info.includes("`")) continue;
        openFence = { char, length: marker.length };
      }
      continue;
    }
    const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if (
      closeMatch
      && closeMatch[1][0] === openFence.char
      && closeMatch[1].length >= openFence.length
    ) {
      openFence = null;
    }
  }
  if (!openFence) return normalized;
  const closing = openFence.char.repeat(openFence.length);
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

function sanitizeImagesInSegment(
  segment: string,
  refDefs: ReadonlyMap<string, string>,
  strippedRefKeys: Set<string>,
): string {
  let output = "";
  let index = 0;
  while (index < segment.length) {
    if (segment[index] === "!" && segment[index + 1] === "[") {
      const altEnd = segment.indexOf("]", index + 2);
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
          const refEnd = segment.indexOf("]", altEnd + 2);
          if (refEnd >= 0) {
            const rawRef = segment.slice(altEnd + 2, refEnd);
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
        } else {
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

function sanitizeImagesSkippingInlineCode(
  text: string,
  refDefs: ReadonlyMap<string, string>,
  strippedRefKeys: Set<string>,
): string {
  if (!text.includes("![") && !/<img(?=[\s/>])/i.test(text)) return text;
  let result = "";
  let cursor = 0;
  while (cursor < text.length) {
    const tickStart = text.indexOf("`", cursor);
    if (tickStart < 0) {
      result += sanitizeImagesInSegment(text.slice(cursor), refDefs, strippedRefKeys);
      break;
    }
    if (tickStart > cursor) {
      result += sanitizeImagesInSegment(
        text.slice(cursor, tickStart),
        refDefs,
        strippedRefKeys,
      );
    }
    let tickCount = 0;
    while (tickStart + tickCount < text.length && text[tickStart + tickCount] === "`") {
      tickCount += 1;
    }
    const closingTicks = "`".repeat(tickCount);
    let searchFrom = tickStart + tickCount;
    let tickEnd = -1;
    while (searchFrom < text.length) {
      const candidate = text.indexOf(closingTicks, searchFrom);
      if (candidate < 0) break;
      const beforeOk = candidate === 0 || text[candidate - 1] !== "`";
      const afterOk = candidate + tickCount >= text.length || text[candidate + tickCount] !== "`";
      if (beforeOk && afterOk) {
        tickEnd = candidate + tickCount;
        break;
      }
      searchFrom = candidate + 1;
    }
    if (tickEnd < 0) {
      result += sanitizeImagesInSegment(text.slice(tickStart), refDefs, strippedRefKeys);
      break;
    }
    result += text.slice(tickStart, tickEnd);
    cursor = tickEnd;
  }
  return result;
}

function splitMarkdownFencedChunks(
  normalized: string,
): Array<{ kind: "fence" | "text"; lines: string[] }> {
  const chunks: Array<{ kind: "fence" | "text"; lines: string[] }> = [];
  let openFence: { char: "`" | "~"; length: number } | null = null;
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
    if (!openFence) {
      const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2];
        const char = marker[0] as "`" | "~";
        if (!(char === "`" && info.includes("`"))) {
          openFence = { char, length: marker.length };
          pushLine("fence", line);
          continue;
        }
      }
      pushLine("text", line);
      continue;
    }
    pushLine("fence", line);
    const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if (
      closeMatch
      && closeMatch[1][0] === openFence.char
      && closeMatch[1].length >= openFence.length
    ) {
      openFence = null;
    }
  }

  return chunks;
}

function sanitizeUnsafeInlineMedia(input: string): string {
  const normalized = normalizeLineEndings(input);
  const chunks = splitMarkdownFencedChunks(normalized);
  const refDefs = new Map<string, string>();
  for (const chunk of chunks) {
    if (chunk.kind !== "text") continue;
    for (const line of chunk.lines) {
      const match = line.match(REF_DEF_LINE_RE);
      if (!match) continue;
      const key = normalizeRefLabel(match[1]);
      if (!key || refDefs.has(key)) continue;
      const destination = extractMarkdownLinkDestination(match[2].trim());
      if (destination) refDefs.set(key, destination);
    }
  }

  const strippedRefKeys = new Set<string>();
  const sanitizedChunks = chunks.map((chunk) => {
    if (chunk.kind !== "text") return chunk;
    const text = sanitizeImagesSkippingInlineCode(
      chunk.lines.join("\n"),
      refDefs,
      strippedRefKeys,
    );
    return { kind: chunk.kind, lines: text.split("\n") };
  });

  return sanitizedChunks
    .flatMap((chunk) => {
      if (chunk.kind !== "text" || strippedRefKeys.size === 0) return chunk.lines;
      return chunk.lines.filter((line) => {
        const match = line.match(REF_DEF_LINE_RE);
        if (!match) return true;
        return !strippedRefKeys.has(normalizeRefLabel(match[1]));
      });
    })
    .join("\n");
}

function formatMarkdownBlockquote(raw: string): string {
  const cleaned = closeUnclosedCodeFences(
    sanitizeUnsafeInlineMedia(stripChatQuoteMarkerLines(normalizeLineEndings(raw))),
  ).trim();
  if (!cleaned) return "";
  return cleaned
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function formatTextBlock(raw: string): string {
  const normalized = closeUnclosedCodeFences(
    sanitizeUnsafeInlineMedia(stripChatQuoteMarkerLines(normalizeLineEndings(raw))),
  );
  if (!normalized.trim()) return "";
  return normalized.replace(/^\n+|\n+$/g, "");
}

function formatBodyParts(parts: readonly ConversationShareBodyPart[]): string {
  const blocks: string[] = [];
  let inlineBuffer = "";

  const flushInline = () => {
    const formatted = formatTextBlock(inlineBuffer);
    if (formatted) blocks.push(formatted);
    inlineBuffer = "";
  };

  for (const part of parts) {
    if (part.kind === "quote") {
      flushInline();
      const quoted = formatMarkdownBlockquote(part.label);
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

  for (const message of messages) {
    const speaker =
      sanitizeSingleLine(message.author?.name)
      || (message.kind === "assistant"
        ? sanitizeSingleLine(options.assistantLabel)
        : sanitizeSingleLine(options.userLabel));

    const messageBlocks: string[] = [`## ${speaker}`];

    const primaryBody =
      message.bodyParts && message.bodyParts.length > 0
        ? formatBodyParts(message.bodyParts)
        : formatTextBlock(
            message.kind === "assistant"
              ? conversationShareMarkdownRichBody(message, message.body)
              : message.body,
          );
    if (primaryBody) messageBlocks.push(primaryBody);

    if (message.secondaryBody) {
      const secondary = formatTextBlock(
        message.kind === "assistant"
          ? conversationShareMarkdownRichBody(message, message.secondaryBody)
          : message.secondaryBody,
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
