import { stripChatQuoteMarkerLines } from "@cindy/maker-shared/chat-quotes";
import { conversationShareReadableBody } from "@/session/conversationShareRichAnswer";
import type {
  ConversationShareAttachment,
  ConversationShareBodyPart,
  ConversationShareMessage,
} from "@/session/conversationShareWebViewHtml";

const MAX_FILENAME_CODE_POINTS = 60;
const MAX_FILENAME_UTF8_BYTES = 180;
const FALLBACK_FILENAME_BASE = "conversation";

const UNSAFE_SCHEME_RE = /^(?:data:|file:|xdt-media:|xdt-video:|xdt-file:|content:|blob:)/i;
const LOCAL_PATH_RE = /^(?:\/|[a-zA-Z]:[\\/]|\\\\|\.\.?[\\/])/;
const URL_USERINFO_RE = /^https?:\/\/[^/?#]*@/i;
const AUTH_QUERY_PARAM_RE =
  /(?:^|[?&])(?:x-amz-(?:signature|credential|security-token)|x-oss-(?:signature|security-token|credential)|ossaccesskeyid|signature|sig|token|access_token|auth|api[_-]?key|secret|expires|se|sp|sv|sr)=/i;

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

function isUnsafeInlineMediaDestination(destination: string): boolean {
  const target = destination.trim();
  if (!target) return false;
  if (UNSAFE_SCHEME_RE.test(target) || LOCAL_PATH_RE.test(target) || URL_USERINFO_RE.test(target)) {
    return true;
  }
  const queryStart = target.indexOf("?");
  if (queryStart >= 0 && AUTH_QUERY_PARAM_RE.test(target.slice(queryStart))) {
    return true;
  }
  return false;
}

function destinationLabel(destination: string): string {
  const trimmed = destination.trim();
  if (/^data:/i.test(trimmed)) return "";
  return safeAttachmentDisplayName(trimmed);
}

function sanitizeInlineImagesInSegment(segment: string): string {
  let output = "";
  let index = 0;
  while (index < segment.length) {
    if (segment[index] === "!" && segment[index + 1] === "[") {
      const altEnd = segment.indexOf("]", index + 2);
      if (altEnd >= 0 && segment[altEnd + 1] === "(") {
        const closeParen = findMarkdownLinkCloseParen(segment, altEnd + 2);
        if (closeParen >= 0) {
          const alt = segment.slice(index + 2, altEnd);
          const rawInside = segment.slice(altEnd + 2, closeParen).trim();
          const destination = extractMarkdownLinkDestination(rawInside);
          if (isUnsafeInlineMediaDestination(destination)) {
            const label = sanitizeSingleLine(alt) || destinationLabel(destination) || "image";
            output += `[${label}]`;
            index = closeParen + 1;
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

function sanitizeInlineImagesInLine(line: string): string {
  if (!line.includes("![")) return line;
  let result = "";
  let cursor = 0;
  while (cursor < line.length) {
    const tickStart = line.indexOf("`", cursor);
    if (tickStart < 0) {
      result += sanitizeInlineImagesInSegment(line.slice(cursor));
      break;
    }
    if (tickStart > cursor) {
      result += sanitizeInlineImagesInSegment(line.slice(cursor, tickStart));
    }
    let tickCount = 0;
    while (tickStart + tickCount < line.length && line[tickStart + tickCount] === "`") {
      tickCount += 1;
    }
    const closingTicks = "`".repeat(tickCount);
    let searchFrom = tickStart + tickCount;
    let tickEnd = -1;
    while (searchFrom < line.length) {
      const candidate = line.indexOf(closingTicks, searchFrom);
      if (candidate < 0) break;
      const beforeOk = candidate === 0 || line[candidate - 1] !== "`";
      const afterOk = candidate + tickCount >= line.length || line[candidate + tickCount] !== "`";
      if (beforeOk && afterOk) {
        tickEnd = candidate + tickCount;
        break;
      }
      searchFrom = candidate + 1;
    }
    if (tickEnd < 0) {
      result += sanitizeInlineImagesInSegment(line.slice(tickStart));
      break;
    }
    result += line.slice(tickStart, tickEnd);
    cursor = tickEnd;
  }
  return result;
}

function sanitizeUnsafeInlineMedia(input: string): string {
  const normalized = normalizeLineEndings(input);
  let openFence: { char: "`" | "~"; length: number } | null = null;
  const lines = normalized.split("\n").map((line) => {
    if (!openFence) {
      const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2];
        const char = marker[0] as "`" | "~";
        if (!(char === "`" && info.includes("`"))) {
          openFence = { char, length: marker.length };
          return line;
        }
      }
      return sanitizeInlineImagesInLine(line);
    }
    const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if (
      closeMatch
      && closeMatch[1][0] === openFence.char
      && closeMatch[1].length >= openFence.length
    ) {
      openFence = null;
    }
    return line;
  });
  return lines.join("\n");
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
              ? conversationShareReadableBody(message, message.body)
              : message.body,
          );
    if (primaryBody) messageBlocks.push(primaryBody);

    if (message.secondaryBody) {
      const secondary = formatTextBlock(
        message.kind === "assistant"
          ? conversationShareReadableBody(message, message.secondaryBody)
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
