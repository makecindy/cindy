import { readToolProcessMedia, readToolProcessText } from '@cindy/maker-shared/tool-process-media';
import { TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX } from '../../shared/toolResultPersistCap.js';
import type {
  ContextBreakdownCategory,
  ContextBreakdownCategoryKey,
  ContextBreakdownResult,
  ContextBreakdownTopItem,
} from '../../shared/contextBreakdown.js';

export interface ContextBreakdownMessageRow {
  id?: string;
  clientId?: string | null;
  role: string;
  content: unknown;
  agentMeta?: unknown;
  toolUseId?: string | null;
  createdAt?: number | null;
}

export interface ComputeContextBreakdownInput {
  sessionId: string;
  reportedContextTokens: number;
  reportedContextWindow: number;
  messages: ContextBreakdownMessageRow[];
  topLimit?: number;
  now?: number;
}

const CJK_REGEX = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g;

const DATA_IMAGE_REGEX = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;

const DATA_URL_PARAMETERS = /(?:;[\w!#$%&'*+.^`|~-]+=[\w!#$%&'*+.^`|~-]+)*/.source;
const MAX_DATA_URL_HEADER_LENGTH = 1024;
const ARRAY_DATA_IMAGE_REGEX = new RegExp(`data:image/[a-z0-9.+-]+${DATA_URL_PARAMETERS};base64,[a-z0-9+/=_-]+`, 'gi');

export const TOKENS_PER_IMAGE = 1600;

export const TOKENS_PER_FILE_BASELINE = 500;

export const MAX_FILE_ESTIMATED_TOKENS = 20_000;

export const MAX_COMPACTED_TOOL_TOKENS = 100_000;

const MEDIA_BLOCK_TYPES = new Set([
  'image',
  'image_url',
  'input_image',
  'input_audio',
  'audio',
  'video',
  'document',
  'file',
]);

const MEDIA_DATA_FIELDS = new Set(['data', 'base64', 'b64_json']);
const MAX_MEDIA_STRIP_DEPTH = 64;

function isWordChar(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    (ch >= 48 && ch <= 57) ||
    ch === 95
  );
}

function isMediaTokenChar(ch: number): boolean {
  return (
    (ch >= 97 && ch <= 122) ||
    (ch >= 65 && ch <= 90) ||
    (ch >= 48 && ch <= 57) ||
    ch === 33 ||
    (ch >= 35 && ch <= 39) ||
    ch === 42 ||
    ch === 43 ||
    ch === 45 ||
    ch === 46 ||
    (ch >= 94 && ch <= 96) ||
    ch === 124 ||
    ch === 126
  );
}

function isBase64BodyChar(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    (ch >= 48 && ch <= 57) ||
    ch === 43 ||
    ch === 47 ||
    ch === 95 ||
    ch === 45
  );
}

function isBase64OrPadChar(ch: number): boolean {
  return isBase64BodyChar(ch) || ch === 61;
}

function parseBase64DataUrlHeader(text: string, start: number): { end: number; isImage: boolean } | null {
  if (start + 13 > text.length) return null;
  if (start > 0 && isWordChar(text.charCodeAt(start - 1))) return null;
  if (
    (text.charCodeAt(start) | 32) !== 100 ||
    (text.charCodeAt(start + 1) | 32) !== 97 ||
    (text.charCodeAt(start + 2) | 32) !== 116 ||
    (text.charCodeAt(start + 3) | 32) !== 97 ||
    text.charCodeAt(start + 4) !== 58
  ) {
    return null;
  }
  const limit = Math.min(text.length, start + MAX_DATA_URL_HEADER_LENGTH);
  let i = start + 5;
  let isImage = false;
  if (i >= limit) return null;
  if (text.charCodeAt(i) !== 59) {
    const typeStart = i;
    while (i < limit && isMediaTokenChar(text.charCodeAt(i))) i += 1;
    if (i === typeStart || i >= limit || text.charCodeAt(i) !== 47) return null;
    isImage = i - typeStart === 5 && text.slice(typeStart, i).toLowerCase() === 'image';
    i += 1;
    const subStart = i;
    while (i < limit && isMediaTokenChar(text.charCodeAt(i))) i += 1;
    if (i === subStart || i >= limit || text.charCodeAt(i) !== 59) return null;
  }
  while (i < limit && text.charCodeAt(i) === 59) {
    i += 1;
    while (i < limit && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i += 1;
    if (i + 7 <= limit && text.slice(i, i + 7).toLowerCase() === 'base64,') {
      return { end: i + 7, isImage };
    }
    while (i < limit) {
      const ch = text.charCodeAt(i);
      if (ch === 59) break;
      if (ch === 34) {
        i += 1;
        let closed = false;
        while (i < limit) {
          const q = text.charCodeAt(i);
          if (q === 92) {
            i += 2;
            continue;
          }
          i += 1;
          if (q === 34) {
            closed = true;
            break;
          }
        }
        if (!closed) return null;
        continue;
      }
      if (ch === 32 || ch === 9) {
        while (i < limit && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i += 1;
        if (i < limit && text.charCodeAt(i) === 59) break;
        return null;
      }
      if (ch === 44 || ch < 32) return null;
      i += 1;
    }
  }
  return null;
}

function isPureWrappedBase64(text: string, start: number): boolean {
  let i = start;
  const len = text.length;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (isBase64BodyChar(ch) || ch === 10 || ch === 13) {
      i += 1;
      continue;
    }
    break;
  }
  let pads = 0;
  while (i < len && text.charCodeAt(i) === 61 && pads < 2) {
    i += 1;
    pads += 1;
  }
  while (i < len && (text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13)) {
    i += 1;
  }
  return i === len;
}

function scanBase64SegmentEnd(text: string, start: number): number {
  let i = start;
  const len = text.length;
  while (i < len && isBase64BodyChar(text.charCodeAt(i))) {
    i += 1;
  }
  let pads = 0;
  while (i < len && text.charCodeAt(i) === 61 && pads < 2) {
    i += 1;
    pads += 1;
  }
  return i;
}

function normalizeDataUrl(value: string): string {
  const len = value.length;
  if (len < 13) return value;
  const leading = parseBase64DataUrlHeader(value, 0);
  if (leading && isPureWrappedBase64(value, leading.end)) {
    return leading.isImage ? 'data:image/png;base64,A' : '';
  }
  let pos = 0;
  let lastCopied = 0;
  let parts: string[] | null = null;
  while (pos < len) {
    const ch = value.charCodeAt(pos);
    if (ch !== 100 && ch !== 68) {
      pos += 1;
      continue;
    }
    const header = parseBase64DataUrlHeader(value, pos);
    if (!header) {
      pos += 1;
      continue;
    }
    const payloadEnd = scanBase64SegmentEnd(value, header.end);
    if (pos > 0 && payloadEnd === header.end) {
      pos = header.end;
      continue;
    }
    if (!parts) parts = [];
    if (pos > lastCopied) parts.push(value.slice(lastCopied, pos));
    if (header.isImage) {
      const needsSeparator = payloadEnd < len && isBase64OrPadChar(value.charCodeAt(payloadEnd));
      parts.push(needsSeparator ? 'data:image/png;base64,A ' : 'data:image/png;base64,A');
    }
    lastCopied = payloadEnd;
    pos = payloadEnd;
  }
  if (!parts) return value;
  if (lastCopied < len) parts.push(value.slice(lastCopied));
  return parts.join('');
}

function stripMediaBlockData(value: unknown, insideMediaBlock = false, nestedFile = false, depth = 0): unknown {
  if (depth >= MAX_MEDIA_STRIP_DEPTH && (typeof value === 'object' || (typeof value === 'string' && !insideMediaBlock))) return '[nested content omitted]';
  if (typeof value === 'string') {
    if (insideMediaBlock) return value.startsWith('data:') ? '' : value;
    return normalizeDataUrl(value);
  }
  if (Array.isArray(value)) return value.map((entry) => stripMediaBlockData(entry, insideMediaBlock, false, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const isTextRecord = record.type === 'text';
  const inMediaBlock = isTextRecord
    ? false
    : insideMediaBlock || (typeof record.type === 'string' && MEDIA_BLOCK_TYPES.has(record.type));
  const sanitized: Record<string, unknown> = {};
  const isResourceRecord = record.type === 'resource';
  const isFileRecord = record.type === 'file' || record.type === 'input_file';
  for (const [key, entry] of Object.entries(record)) {
    const isMediaDataField = inMediaBlock && !isTextRecord && MEDIA_DATA_FIELDS.has(key);
    if (isMediaDataField && typeof entry === 'string') {
      sanitized[key] = '';
      continue;
    }
    if (
      isResourceRecord &&
      key === 'resource' &&
      entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry)
    ) {
      const sanitizedResource: Record<string, unknown> = {};
      for (const [resourceKey, resourceValue] of Object.entries(entry as Record<string, unknown>)) {
        sanitizedResource[resourceKey] =
          resourceKey === 'blob' && typeof resourceValue === 'string'
            ? ''
            : stripMediaBlockData(resourceValue, inMediaBlock, false, depth + 1);
      }
      sanitized[key] = sanitizedResource;
      continue;
    }
    if (
      ((isFileRecord || nestedFile) && key === 'file_data') ||
      (record.type === 'image_generation_call' && key === 'result')
    ) {
      sanitized[key] = typeof entry === 'string' ? '' : stripMediaBlockData(entry, inMediaBlock, false, depth + 1);
      continue;
    }
    sanitized[key] = stripMediaBlockData(
      entry,
      isMediaDataField ? false : inMediaBlock,
      isFileRecord && key === 'file',
      depth + 1,
    );
  }
  return sanitized;
}

export function estimateTextTokens(text: string): number {
  if (!text || typeof text !== 'string') return 0;
  const cjkMatches = text.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = text.length - cjkCount;
  const cjkTokens = Math.ceil(cjkCount / 1.5);
  const otherTokens = Math.ceil(otherCount / 4);
  const total = cjkTokens + otherTokens;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

export function cleanSingleLinePreview(text: string, maxChars = 72, imageRegex = DATA_IMAGE_REGEX): string {
  if (!text || typeof text !== 'string') return '';
  const noSuffix = text.replace(TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX, '');
  const lines = noSuffix.split('\n').filter((line) => !line.includes('<!-- cindy-composer-quote -->'));
  const stripped = lines.join(' ');
  const noDataUris = stripped.replace(imageRegex, '[Image]');
  const collapsed = noDataUris.replace(/\s+/g, ' ').trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars) : collapsed;
}

export function formatToolLabel(toolName: string): string {
  if (!toolName || typeof toolName !== 'string') return 'Tool';
  const trimmed = toolName.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'bash') return 'Bash';
  if (lower === 'read' || lower === 'read_file') return 'Read';
  if (lower === 'edit' || lower === 'edit_file') return 'Edit';
  if (lower === 'write' || lower === 'write_file') return 'Write';
  if (lower === 'glob') return 'Glob';
  if (lower === 'grep') return 'Grep';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function safeParseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) {
    return raw;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    try {
      return String(value);
    } catch {
      return '';
    }
  }
}

interface ExtractedUserContent {
  text: string;
  imageCount: number;
  files: Array<{ size?: number; bytes?: number }>;
}

function extractUserContent(parsed: unknown): ExtractedUserContent {
  if (typeof parsed === 'string') {
    return { text: parsed, imageCount: 0, files: [] };
  }

  if (Array.isArray(parsed)) {
    const textParts: string[] = [];
    let imageCount = 0;
    const files: Array<{ size?: number; bytes?: number }> = [];

    for (const block of parsed) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string') {
        textParts.push(b.text);
      } else if (b.type === 'image') {
        imageCount += 1;
      } else if (b.type === 'file') {
        const size = typeof b.size === 'number' ? b.size : typeof b.bytes === 'number' ? b.bytes : undefined;
        files.push({ size });
      }
    }
    return { text: textParts.join('\n'), imageCount, files };
  }

  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const text = typeof obj.text === 'string' ? obj.text : '';
    const images = Array.isArray(obj.images) ? obj.images : [];
    const rawFiles = Array.isArray(obj.files) ? obj.files : [];
    const files: Array<{ size?: number; bytes?: number }> = [];

    for (const f of rawFiles) {
      if (f && typeof f === 'object') {
        const fileObj = f as Record<string, unknown>;
        const size =
          typeof fileObj.size === 'number'
            ? fileObj.size
            : typeof fileObj.bytes === 'number'
              ? fileObj.bytes
              : undefined;
        files.push({ size });
      } else {
        files.push({});
      }
    }

    return { text, imageCount: images.length, files };
  }

  return { text: String(parsed ?? ''), imageCount: 0, files: [] };
}

interface ExtractedToolUseMeta {
  toolName?: string;
  toolUseId?: string;
  input?: unknown;
}

function extractToolUseMeta(row: ContextBreakdownMessageRow, parsed: unknown): ExtractedToolUseMeta {
  const toolUseId =
    typeof row.toolUseId === 'string' && row.toolUseId
      ? row.toolUseId
      : parsed && typeof parsed === 'object'
        ? (typeof (parsed as Record<string, unknown>).toolUseId === 'string'
            ? ((parsed as Record<string, unknown>).toolUseId as string)
            : typeof (parsed as Record<string, unknown>).id === 'string'
              ? ((parsed as Record<string, unknown>).id as string)
              : undefined)
        : undefined;

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const toolName = typeof obj.toolName === 'string' ? obj.toolName : undefined;
    const input = obj.input;
    return { toolName, toolUseId, input };
  }

  return { toolUseId };
}

function isToolResultTruncated(rawContent: unknown, parsed: unknown): boolean {
  if (typeof rawContent === 'string' && rawContent.includes(TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX)) {
    return true;
  }
  if (parsed && typeof parsed === 'object') {
    if (!Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (obj.truncated === true) return true;
      if (obj.type === 'tool_result_compacted') {
        const hasOriginalBytes =
          typeof obj.originalBytes === 'number' &&
          Number.isFinite(obj.originalBytes) &&
          obj.originalBytes > 0;
        if (!hasOriginalBytes) return true;
      }
      for (const field of ['output', 'content', 'text']) {
        const val = obj[field];
        if (typeof val === 'string' && val.includes(TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX)) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractToolResultMeta(
  row: ContextBreakdownMessageRow,
  parsed: unknown,
): {
  toolUseId?: string;
  isCompacted: boolean;
  isTruncated: boolean;
  originalBytes?: number;
  text: string;
  imageCount: number;
} {
  const isTruncated = isToolResultTruncated(row.content, parsed);
  const toolUseId =
    typeof row.toolUseId === 'string' && row.toolUseId
      ? row.toolUseId
      : parsed && typeof parsed === 'object'
        ? (typeof (parsed as Record<string, unknown>).toolUseId === 'string'
            ? ((parsed as Record<string, unknown>).toolUseId as string)
            : typeof (parsed as Record<string, unknown>).id === 'string'
              ? ((parsed as Record<string, unknown>).id as string)
              : undefined)
        : undefined;

  if (parsed && typeof parsed === 'object') {
    if (!Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (obj.type === 'tool_result_compacted') {
        const originalBytes =
          typeof obj.originalBytes === 'number' && Number.isFinite(obj.originalBytes)
            ? obj.originalBytes
            : undefined;
        return { toolUseId, isCompacted: true, isTruncated, originalBytes, text: '', imageCount: 0 };
      }
      const rawText =
        typeof obj.output === 'string'
          ? obj.output
          : typeof obj.content === 'string'
            ? obj.content
            : typeof obj.text === 'string'
              ? obj.text
              : safeStringify(obj);
      return { toolUseId, isCompacted: false, isTruncated, text: rawText, imageCount: 0 };
    }

    const textParts: string[] = [];
    let imageCount = 0;
    for (const b of parsed) {
      if (b === null || b === undefined) continue;
      if (typeof b === 'string') {
        const normalized = normalizeDataUrl(b);
        if (normalized || b === '') textParts.push(normalized);
      } else if (typeof b === 'number' || typeof b === 'boolean') {
        textParts.push(String(b));
      } else if (typeof b === 'object') {
        const block = b as Record<string, unknown>;
        if (block.type === 'text') {
          if (typeof block.text === 'string') textParts.push(block.text);
        } else if (block.type === 'image') {
          imageCount += 1;
        } else {
          textParts.push(safeStringify(stripMediaBlockData(block)));
        }
      }
    }
    return { toolUseId, isCompacted: false, isTruncated, text: textParts.join('\n'), imageCount };
  }

  return {
    toolUseId,
    isCompacted: false,
    isTruncated,
    text: typeof parsed === 'string' ? parsed : String(parsed ?? ''),
    imageCount: 0,
  };
}

export function computeContextBreakdown(input: ComputeContextBreakdownInput): ContextBreakdownResult {
  const { sessionId, reportedContextTokens, reportedContextWindow, messages } = input;

  let lastBoundaryIndex = -1;
  let lastBoundaryParsed: Record<string, unknown> | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (row.role === 'context_rebuild') {
      lastBoundaryIndex = i;
      const parsed = safeParseJson(row.content);
      lastBoundaryParsed = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
      break;
    }
    if (row.role === 'agent_switch') {
      const parsed = safeParseJson(row.content);
      const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
      if (obj?.modelOnly === true || obj?.resumed === true) continue;
      lastBoundaryIndex = i;
      lastBoundaryParsed = obj;
      break;
    }
  }

  const hasContextRebuild = lastBoundaryIndex >= 0;
  let handoffTokens = 0;
  if (hasContextRebuild) {
    const boundaryMsg = messages[lastBoundaryIndex];
    if (
      typeof lastBoundaryParsed?.handoffTokens === 'number' &&
      Number.isFinite(lastBoundaryParsed.handoffTokens) &&
      lastBoundaryParsed.handoffTokens > 0
    ) {
      handoffTokens = Math.floor(lastBoundaryParsed.handoffTokens);
    } else {
      let handoffText = '';
      if (typeof lastBoundaryParsed?.handoff === 'string') {
        handoffText = lastBoundaryParsed.handoff;
      } else if (!lastBoundaryParsed && typeof boundaryMsg.content === 'string') {
        handoffText = boundaryMsg.content;
      }
      if (handoffText) {
        handoffTokens = estimateTextTokens(handoffText);
      }
    }
  }

  const activeMessages = hasContextRebuild ? messages.slice(lastBoundaryIndex + 1) : messages;

  const toolUseByToolUseId = new Map<string, { toolName?: string; clientId?: string }>();
  for (const msg of activeMessages) {
    if (msg.role === 'tool_use') {
      const parsed = safeParseJson(msg.content);
      const meta = extractToolUseMeta(msg, parsed);
      const toolUseClientId = typeof msg.clientId === 'string' ? msg.clientId.trim() : '';
      if (meta.toolUseId) {
        toolUseByToolUseId.set(meta.toolUseId, {
          toolName: meta.toolName,
          clientId: toolUseClientId || undefined,
        });
      }
    }
  }

  let userTokens = 0;
  let assistantTokens = 0;
  let toolsTokens = 0;
  let mediaTokens = 0;

  let userItemCount = 0;
  let assistantItemCount = 0;
  let toolsItemCount = 0;
  let mediaItemCount = 0;

  let visibleMessageCount = 0;
  let hasTruncatedToolResults = false;

  type CandidateTopItem = {
    clientId: string;
    category: Exclude<ContextBreakdownCategoryKey, 'unattributed'>;
    role: string;
    label: string;
    preview: string;
    estimatedTokens: number;
    createdAt: number;
    mediaCount?: number;
    truncated?: boolean;
  };

  const topCandidates: CandidateTopItem[] = [];

  for (const msg of activeMessages) {
    const role = msg.role;

    if (
      role === 'message_tombstone' ||
      role === 'context_rebuild' ||
      role === 'agent_switch' ||
      role === 'error'
    ) {
      continue;
    }

    visibleMessageCount += 1;
    const clientId = typeof msg.clientId === 'string' ? msg.clientId.trim() : '';
    const createdAt = typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt) ? msg.createdAt : 0;
    const parsed = safeParseJson(msg.content);

    if (role === 'user') {
      const { text, imageCount: rawImageCount, files } = extractUserContent(parsed);

      const inlineMatches = text.match(DATA_IMAGE_REGEX);
      const inlineImageCount = inlineMatches ? inlineMatches.length : 0;
      const sanitizedText = inlineImageCount > 0 ? text.replace(DATA_IMAGE_REGEX, ' ') : text;

      const totalImageCount = rawImageCount + inlineImageCount;
      const thisImageTokens = totalImageCount * TOKENS_PER_IMAGE;

      let thisFileTokens = 0;
      for (const file of files) {
        const bytes = typeof file.size === 'number' ? file.size : typeof file.bytes === 'number' ? file.bytes : undefined;
        if (typeof bytes === 'number' && bytes > 0) {
          thisFileTokens += Math.min(MAX_FILE_ESTIMATED_TOKENS, Math.max(TOKENS_PER_FILE_BASELINE, Math.ceil(bytes / 4)));
        } else {
          thisFileTokens += TOKENS_PER_FILE_BASELINE;
        }
      }

      const thisTextTokens = estimateTextTokens(sanitizedText);
      const thisMediaTokens = thisImageTokens + thisFileTokens;
      const thisMediaCount = totalImageCount + files.length;

      userTokens += thisTextTokens;
      mediaTokens += thisMediaTokens;

      if (thisTextTokens > 0) userItemCount += 1;
      if (thisMediaCount > 0) mediaItemCount += thisMediaCount;

      const totalMsgTokens = thisTextTokens + thisMediaTokens;

      if (clientId && totalMsgTokens > 0) {
        let preview = cleanSingleLinePreview(text);
        if (!preview && thisMediaCount > 0) {
          if (totalImageCount > 0 && files.length > 0) {
            preview = `[${totalImageCount} image${totalImageCount > 1 ? 's' : ''}, ${files.length} file${files.length > 1 ? 's' : ''}]`;
          } else if (totalImageCount > 0) {
            preview = `[${totalImageCount} image${totalImageCount > 1 ? 's' : ''}]`;
          } else {
            preview = `[${files.length} file${files.length > 1 ? 's' : ''}]`;
          }
        }

        const isMediaPrimary = thisMediaTokens >= thisTextTokens && thisMediaTokens > 0;
        topCandidates.push({
          clientId,
          category: isMediaPrimary ? 'media' : 'user',
          role: 'user',
          label: 'User',
          preview,
          estimatedTokens: totalMsgTokens,
          createdAt,
          mediaCount: thisMediaCount > 0 ? thisMediaCount : undefined,
        });
      }
    } else if (role === 'assistant' || role === 'thinking') {
      let text = '';
      if (typeof parsed === 'string') {
        text = parsed;
      } else if (Array.isArray(parsed)) {
        const parts: string[] = [];
        for (const block of parsed) {
          if (block && typeof block === 'object') {
            const b = block as Record<string, unknown>;
            if (typeof b.text === 'string') parts.push(b.text);
          }
        }
        text = parts.join('\n');
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        text = typeof obj.text === 'string' ? obj.text : safeStringify(obj);
      } else {
        text = String(parsed ?? '');
      }

      const inlineMatches = text.match(DATA_IMAGE_REGEX);
      const inlineImageCount = inlineMatches ? inlineMatches.length : 0;
      const sanitizedText = inlineImageCount > 0 ? text.replace(DATA_IMAGE_REGEX, ' ') : text;

      const thisTextTokens = estimateTextTokens(sanitizedText);
      const thisMediaTokens = inlineImageCount * TOKENS_PER_IMAGE;

      assistantTokens += thisTextTokens;
      mediaTokens += thisMediaTokens;

      if (thisTextTokens > 0) assistantItemCount += 1;
      if (inlineImageCount > 0) mediaItemCount += inlineImageCount;

      const totalMsgTokens = thisTextTokens + thisMediaTokens;

      if (clientId && totalMsgTokens > 0) {
        const preview = cleanSingleLinePreview(text);
        topCandidates.push({
          clientId,
          category: 'assistant',
          role,
          label: role === 'thinking' ? 'Thinking' : 'Assistant',
          preview,
          estimatedTokens: totalMsgTokens,
          createdAt,
        });
      }
    } else if (role === 'tool_use') {
      const meta = extractToolUseMeta(msg, parsed);
      const toolName = meta.toolName ?? '';
      const inputStr = typeof meta.input === 'string' ? meta.input : meta.input != null ? safeStringify(meta.input) : '';
      const toolText = toolName ? `${toolName} ${inputStr}` : inputStr;

      const thisToolTokens = estimateTextTokens(toolText);
      toolsTokens += thisToolTokens;
      if (thisToolTokens > 0) toolsItemCount += 1;

      if (clientId && thisToolTokens > 0) {
        const label = formatToolLabel(toolName);
        const preview = cleanSingleLinePreview(inputStr) || `Call ${label}`;
        topCandidates.push({
          clientId,
          category: 'tools',
          role: 'tool_use',
          label,
          preview,
          estimatedTokens: thisToolTokens,
          createdAt,
        });
      }
    } else if (role === 'tool_result') {
      const meta = extractToolResultMeta(msg, parsed);
      const dataImageRegex = Array.isArray(parsed) ? ARRAY_DATA_IMAGE_REGEX : DATA_IMAGE_REGEX;
      if (meta.isTruncated) {
        hasTruncatedToolResults = true;
      }
      const pairedToolUse = meta.toolUseId ? toolUseByToolUseId.get(meta.toolUseId) : undefined;
      const label = pairedToolUse?.toolName ? formatToolLabel(pairedToolUse.toolName) : 'Tool Result';
      const jumpClientId = pairedToolUse?.clientId || clientId;

      const contentStr = typeof msg.content === 'string' ? msg.content : safeStringify(msg.content);
      const agentMetaStr = typeof msg.agentMeta === 'string' ? msg.agentMeta : undefined;
      const processMediaRefs = [
        ...readToolProcessMedia(contentStr),
        ...(agentMetaStr ? readToolProcessMedia(agentMetaStr) : []),
      ];
      const processImageCount = processMediaRefs.filter((ref) => ref.kind === 'image').length;

      let thisToolTokens = 0;
      let thisMediaTokens = 0;
      let thisMediaCount = 0;

      if (meta.isCompacted) {
        if (typeof meta.originalBytes === 'number' && meta.originalBytes > 0) {
          thisToolTokens = Math.min(MAX_COMPACTED_TOOL_TOKENS, Math.ceil(meta.originalBytes / 4));
        } else {
          thisToolTokens = estimateTextTokens(safeStringify(parsed));
        }
        thisMediaTokens = processImageCount * TOKENS_PER_IMAGE;
        thisMediaCount = processImageCount;
      } else {
        const cleanedText = readToolProcessText(meta.text) ?? meta.text;
        const inlineMatches = cleanedText.match(dataImageRegex);
        const inlineCount = inlineMatches ? inlineMatches.length : 0;
        const totalImages = meta.imageCount + inlineCount + processImageCount;
        const sanitizedText = inlineCount > 0 ? cleanedText.replace(dataImageRegex, ' ') : cleanedText;

        thisToolTokens = estimateTextTokens(sanitizedText);
        thisMediaTokens = totalImages * TOKENS_PER_IMAGE;
        thisMediaCount = totalImages;
      }

      toolsTokens += thisToolTokens;
      mediaTokens += thisMediaTokens;

      if (thisToolTokens > 0) toolsItemCount += 1;
      if (thisMediaCount > 0) mediaItemCount += thisMediaCount;

      const totalMsgTokens = thisToolTokens + thisMediaTokens;

      if (jumpClientId && totalMsgTokens > 0) {
        let preview = '';
        if (meta.isCompacted) {
          preview = '[Compacted result]';
        } else {
          const cleanedText = readToolProcessText(meta.text) ?? meta.text;
          preview = cleanSingleLinePreview(cleanedText, undefined, dataImageRegex) || `${label} result`;
        }

        const isMediaPrimary = thisMediaTokens >= thisToolTokens && thisMediaTokens > 0;
        topCandidates.push({
          clientId: jumpClientId,
          category: isMediaPrimary ? 'media' : 'tools',
          role: 'tool_result',
          label,
          preview,
          estimatedTokens: totalMsgTokens,
          createdAt,
          mediaCount: thisMediaCount > 0 ? thisMediaCount : undefined,
          truncated: meta.isTruncated ? true : undefined,
        });
      }
    } else {
      const text = typeof parsed === 'string' ? parsed : safeStringify(parsed);
      const thisTokens = estimateTextTokens(text);
      assistantTokens += thisTokens;
      if (thisTokens > 0) assistantItemCount += 1;

      if (clientId && thisTokens > 0) {
        topCandidates.push({
          clientId,
          category: 'assistant',
          role,
          label: role === 'ask_user' ? 'Ask User' : role === 'plan_review' ? 'Plan Review' : role,
          preview: cleanSingleLinePreview(text),
          estimatedTokens: thisTokens,
          createdAt,
        });
      }
    }
  }

  const estimatedVisibleTokens = userTokens + assistantTokens + toolsTokens + mediaTokens;

  const runtimeDelta =
    reportedContextTokens > 0 ? Math.max(0, reportedContextTokens - estimatedVisibleTokens) : 0;
  const unattributedTokens = Math.max(handoffTokens, runtimeDelta);

  const totalBasisTokens =
    reportedContextTokens > 0
      ? Math.max(reportedContextTokens, estimatedVisibleTokens + unattributedTokens)
      : estimatedVisibleTokens + unattributedTokens;

  const categoryShare = (tokens: number): number =>
    totalBasisTokens > 0 ? Math.min(1, tokens / totalBasisTokens) : 0;

  const categories: ContextBreakdownCategory[] = [
    {
      key: 'user',
      estimatedTokens: userTokens,
      share: categoryShare(userTokens),
      itemCount: userItemCount,
    },
    {
      key: 'assistant',
      estimatedTokens: assistantTokens,
      share: categoryShare(assistantTokens),
      itemCount: assistantItemCount,
    },
    {
      key: 'tools',
      estimatedTokens: toolsTokens,
      share: categoryShare(toolsTokens),
      itemCount: toolsItemCount,
    },
    {
      key: 'media',
      estimatedTokens: mediaTokens,
      share: categoryShare(mediaTokens),
      itemCount: mediaItemCount,
    },
    {
      key: 'unattributed',
      estimatedTokens: unattributedTokens,
      share: categoryShare(unattributedTokens),
      itemCount: unattributedTokens > 0 ? 1 : 0,
    },
  ];

  topCandidates.sort((a, b) => {
    if (b.estimatedTokens !== a.estimatedTokens) {
      return b.estimatedTokens - a.estimatedTokens;
    }
    return b.createdAt - a.createdAt;
  });

  const topLimit = typeof input.topLimit === 'number' && input.topLimit > 0 ? input.topLimit : 5;
  const topItems: ContextBreakdownTopItem[] = topCandidates.slice(0, topLimit).map((c) => ({
    clientId: c.clientId,
    category: c.category,
    role: c.role,
    label: c.label,
    preview: c.preview,
    estimatedTokens: c.estimatedTokens,
    share: categoryShare(c.estimatedTokens),
    createdAt: c.createdAt,
    ...(c.mediaCount !== undefined && c.mediaCount > 0 ? { mediaCount: c.mediaCount } : {}),
    ...(c.truncated ? { truncated: true } : {}),
  }));

  return {
    sessionId,
    reportedContextTokens,
    reportedContextWindow,
    estimatedVisibleTokens,
    totalBasisTokens,
    messageCount: visibleMessageCount,
    categories,
    topItems,
    hasTruncatedToolResults,
    hasContextRebuild,
    computedAt: input.now ?? Date.now(),
  };
}
