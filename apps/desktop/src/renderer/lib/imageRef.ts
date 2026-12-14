import { readChatReplyQuote, type ChatReplyQuote } from '../../shared/chatReplyQuote';
import { isValidAttachmentIntegrity } from '@cindy/device-link';
import {
  parsePersistedSessionReferenceMetadata,
  type PersistedSessionReferenceMetadata,
} from '../../shared/sessionReferenceMetadata';
import {
  readAgentInputReferences,
  type AgentInputReference,
} from '@cindy/maker-shared/agent-input-projection';

export interface ImageRef {
  url: string;
  mimeType: string;
  originalName: string;
  size?: number;
  sha256?: string;
  annotationSourceUrl?: string;
  annotationStrokes?: Array<{ points: Array<{ x: number; y: number }> }>;
}

export interface FileRef {
  name: string;
  path: string;
  size?: number;
  sha256?: string;
}

export interface PastedTextRange {
  start: number;
  end: number;
  display: string;
}

export interface SlashCommandRange {
  start: number;
  end: number;
}

export interface UserMessageContent {
  text: string;
  images: ImageRef[];
  files: FileRef[];
  sessionReferences?: PersistedSessionReferenceMetadata[];
  replyQuote?: ChatReplyQuote;
  quotesEncoded?: boolean;
  pastedTextRanges?: PastedTextRange[];
  slashCommandRanges?: SlashCommandRange[];
  agentReferences?: AgentInputReference[];
}

function basenameForAttachment(value: string): string {
  const normalized = value.replace(/\\/g, '/');
  const name = normalized.slice(normalized.lastIndexOf('/') + 1);
  return name || 'attachment';
}

export function parseUserContent(content: unknown): UserMessageContent {
  if (typeof content === 'string') {
    if (content.length === 0) return { text: '', images: [], files: [] };
    const first = content[0];
    if (first === '{' || first === '[') {
      try {
        const parsed = JSON.parse(content) as unknown;
        return parseUserContent(parsed);
      } catch {
        return { text: content, images: [], files: [] };
      }
    }
    return { text: content, images: [], files: [] };
  }

  if (Array.isArray(content)) {
    const textParts: string[] = [];
    const images: ImageRef[] = [];
    const files: FileRef[] = [];
    for (const block of content) {
      if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
          textParts.push(b.text);
        }
        if (b.type === 'image') {
          const image = coerceImageRef({
            url: b.url,
            mimeType: b.mimeType,
            originalName:
              typeof b.originalName === 'string'
                ? b.originalName
                : typeof b.path === 'string'
                  ? basenameForAttachment(b.path)
                  : undefined,
          });
          if (image) images.push(image);
        }
        if (b.type === 'file' && typeof b.path === 'string') {
          files.push({
            name:
              typeof b.name === 'string'
                ? b.name
                : typeof b.originalName === 'string'
                  ? b.originalName
                  : basenameForAttachment(b.path),
            path: b.path,
          });
        }
      }
    }
    return { text: textParts.join(''), images, files };
  }

  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') {
      const rawImages = Array.isArray(obj.images) ? obj.images : [];
      const images = rawImages.map(coerceImageRef).filter((ref): ref is ImageRef => ref !== null);
      const rawFiles = Array.isArray(obj.files) ? obj.files : [];
      const files = rawFiles.filter(isValidFileRef);
      const sessionReferences = parsePersistedSessionReferenceMetadata(obj.sessionReferences);
      const pastedTextRanges = coercePastedTextRanges(obj.pastedTextRanges, obj.text);
      const slashCommandRanges = coerceSlashCommandRanges(obj.slashCommandRanges, obj.text);
      const agentReferences = readAgentInputReferences(obj.agentReferences, obj.text);
      const replyQuote = readChatReplyQuote(obj.replyQuote);
      return {
        text: obj.text,
        images,
        files,
        ...(sessionReferences.length > 0 ? { sessionReferences } : {}),
        ...(obj.quotesEncoded === true ? { quotesEncoded: true } : {}),
        ...(pastedTextRanges.length > 0 ? { pastedTextRanges } : {}),
        ...(slashCommandRanges !== null ? { slashCommandRanges } : {}),
        ...(agentReferences.length > 0 ? { agentReferences } : {}),
        ...(replyQuote ? { replyQuote } : {}),
      };
    }
    return { text: JSON.stringify(content), images: [], files: [] };
  }

  return { text: String(content ?? ''), images: [], files: [] };
}

function isManagedImageUrl(url: string): boolean {
  return url.startsWith('xdt-image://') || url.startsWith('cindy-media://');
}

function coerceImageRef(x: unknown): ImageRef | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  if (typeof o.url !== 'string' || !isManagedImageUrl(o.url)) return null;
  if (typeof o.mimeType !== 'string') return null;
  const originalName =
    typeof o.originalName === 'string'
      ? o.originalName
      : typeof o.name === 'string'
        ? o.name
        : null;
  if (originalName === null) return null;
  const ref: ImageRef = { url: o.url, mimeType: o.mimeType, originalName };
  const integrity = { size: o.size, sha256: o.sha256 };
  if (isValidAttachmentIntegrity(integrity)) {
    ref.size = integrity.size;
    ref.sha256 = integrity.sha256;
  }
  const strokes = coerceAnnotationStrokes(o.annotationStrokes);
  if (
    strokes &&
    typeof o.annotationSourceUrl === 'string' &&
    isManagedImageUrl(o.annotationSourceUrl)
  ) {
    ref.annotationSourceUrl = o.annotationSourceUrl;
    ref.annotationStrokes = strokes;
  }
  return ref;
}

function coerceAnnotationStrokes(
  x: unknown,
): Array<{ points: Array<{ x: number; y: number }> }> | null {
  if (!Array.isArray(x) || x.length === 0) return null;
  const strokes: Array<{ points: Array<{ x: number; y: number }> }> = [];
  for (const raw of x) {
    if (!raw || typeof raw !== 'object') return null;
    const points = (raw as { points?: unknown }).points;
    if (!Array.isArray(points) || points.length === 0) return null;
    const copied: Array<{ x: number; y: number }> = [];
    for (const p of points) {
      if (!p || typeof p !== 'object') return null;
      const px = (p as { x?: unknown }).x;
      const py = (p as { y?: unknown }).y;
      if (
        typeof px !== 'number' ||
        typeof py !== 'number' ||
        !Number.isFinite(px) ||
        !Number.isFinite(py)
      ) {
        return null;
      }
      copied.push({ x: px, y: py });
    }
    strokes.push({ points: copied });
  }
  return strokes;
}

function isValidFileRef(x: unknown): x is FileRef {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  if (typeof o.name !== 'string' || typeof o.path !== 'string') return false;
  const hasSize = o.size !== undefined;
  const hasSha256 = o.sha256 !== undefined;
  return (
    (!hasSize && !hasSha256) ||
    (hasSize && hasSha256 && isValidAttachmentIntegrity({ size: o.size, sha256: o.sha256 }))
  );
}

function coercePastedTextRanges(value: unknown, text: string): PastedTextRange[] {
  if (!Array.isArray(value)) return [];
  const ranges: PastedTextRange[] = [];
  let previousEnd = 0;
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') return [];
    const range = candidate as Record<string, unknown>;
    if (
      !Number.isInteger(range.start) ||
      !Number.isInteger(range.end) ||
      typeof range.display !== 'string'
    ) {
      return [];
    }
    const start = range.start as number;
    const end = range.end as number;
    if (start < previousEnd || start < 0 || end <= start || end > text.length) return [];
    ranges.push({ start, end, display: range.display });
    previousEnd = end;
  }
  return ranges;
}

function coerceSlashCommandRanges(value: unknown, text: string): SlashCommandRange[] | null {
  if (!Array.isArray(value)) return null;
  const ranges: SlashCommandRange[] = [];
  let previousEnd = 0;
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') return null;
    const range = candidate as Record<string, unknown>;
    if (!Number.isInteger(range.start) || !Number.isInteger(range.end)) return null;
    const start = range.start as number;
    const end = range.end as number;
    if (start < previousEnd || start < 0 || end <= start || end > text.length) return null;
    if (!/^\/\S+$/.test(text.slice(start, end))) return null;
    ranges.push({ start, end });
    previousEnd = end;
  }
  return ranges;
}

export function stringifyUserContent(
  text: string,
  images: ImageRef[],
  files: FileRef[] = [],
  quotesEncoded = false,
  pastedTextRangesOrSessionReferences: PastedTextRange[] | PersistedSessionReferenceMetadata[] = [],
  slashCommandRanges?: SlashCommandRange[],
  sessionReferences: PersistedSessionReferenceMetadata[] = [],
  agentReferences: AgentInputReference[] = [],
  replyQuote?: ChatReplyQuote,
): string {
  const fifthArgIsSessionReferences =
    pastedTextRangesOrSessionReferences.length > 0 &&
    'sessionId' in pastedTextRangesOrSessionReferences[0];
  const pastedTextRanges = fifthArgIsSessionReferences
    ? []
    : (pastedTextRangesOrSessionReferences as PastedTextRange[]);
  const resolvedSessionReferences = fifthArgIsSessionReferences
    ? (pastedTextRangesOrSessionReferences as PersistedSessionReferenceMetadata[])
    : sessionReferences;
  return JSON.stringify({
    text,
    images,
    files,
    ...(quotesEncoded ? { quotesEncoded: true } : {}),
    ...(pastedTextRanges.length > 0 ? { pastedTextRanges } : {}),
    ...(slashCommandRanges !== undefined ? { slashCommandRanges } : {}),
    ...(resolvedSessionReferences.length > 0
      ? { sessionReferences: resolvedSessionReferences }
      : {}),
    ...(agentReferences.length > 0 ? { agentReferences } : {}),
    ...(replyQuote ? { replyQuote } : {}),
  });
}
