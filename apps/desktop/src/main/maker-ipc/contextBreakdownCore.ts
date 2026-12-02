/**
 * Context Breakdown Inspector pure analysis core.
 *
 * Deterministic, zero-Electron, zero-DB engine that computes context token
 * attribution across categories (user, assistant, tools, media, system) and
 * extracts top context-consuming items.
 */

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

/**
 * CJK character regex covering:
 * - \u3400-\u9FFF: CJK Unified Ideographs & Extension A
 * - \uF900-\uFAFF: CJK Compatibility Ideographs
 * - \u3040-\u30FF: Hiragana & Katakana
 * - \uAC00-\uD7AF: Hangul Syllables
 */
const CJK_REGEX = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g;

/** Inline base64 image data URI pattern. */
const DATA_IMAGE_REGEX = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;

/** High-resolution vision tile token baseline per image reference. */
export const TOKENS_PER_IMAGE = 1600;

/** Baseline tokens per file attachment reference when size is missing. */
export const TOKENS_PER_FILE_BASELINE = 500;

/** Upper bound for estimated file attachment tokens. */
export const MAX_FILE_ESTIMATED_TOKENS = 20_000;

/** Upper bound for compacted tool result original bytes estimate. */
export const MAX_COMPACTED_TOOL_TOKENS = 100_000;

/**
 * Deterministic token estimation helper.
 * - CJK characters: ~1.5 chars per token (Math.ceil(cjkCount / 1.5))
 * - Other characters: ~4 chars per token (Math.ceil(otherCount / 4))
 * - Never returns NaN or negative numbers.
 */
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

/**
 * Cleans single-line preview string (max 72 chars):
 * - Strips composer quote marker lines (`> <!-- cindy-composer-quote -->` or `<!-- cindy-composer-quote -->`)
 * - Replaces inline base64 image data with `[Image]`
 * - Collapses consecutive whitespace characters into a single space
 * - Truncates to maxChars
 */
export function cleanSingleLinePreview(text: string, maxChars = 72): string {
  if (!text || typeof text !== 'string') return '';
  const noSuffix = text.replace(TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX, '');
  const lines = noSuffix.split('\n').filter((line) => !line.includes('<!-- cindy-composer-quote -->'));
  const stripped = lines.join(' ');
  const noDataUris = stripped.replace(DATA_IMAGE_REGEX, '[Image]');
  const collapsed = noDataUris.replace(/\s+/g, ' ').trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars) : collapsed;
}

/** Format display label for tool calls and paired tool results. */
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

/** Safely parse potential JSON string without throwing on malformed inputs. */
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

/** Safe stringification for arbitrary values. */
function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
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

    // Array of blocks
    const textParts: string[] = [];
    let imageCount = 0;
    for (const b of parsed) {
      if (b && typeof b === 'object') {
        const block = b as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block.type === 'image') {
          imageCount += 1;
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

/**
 * Pure, deterministic context breakdown computation.
 */
export function computeContextBreakdown(input: ComputeContextBreakdownInput): ContextBreakdownResult {
  const { sessionId, reportedContextTokens, reportedContextWindow, messages } = input;

  // Boundary check: find the latest context_rebuild marker
  let lastRebuildIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'context_rebuild') {
      lastRebuildIndex = i;
      break;
    }
  }

  const hasContextRebuild = lastRebuildIndex >= 0;
  let handoffTokens = 0;
  if (hasContextRebuild) {
    const rebuildMsg = messages[lastRebuildIndex];
    const parsedRebuild = safeParseJson(rebuildMsg.content);
    let handoffText = '';
    if (parsedRebuild && typeof parsedRebuild === 'object' && !Array.isArray(parsedRebuild)) {
      const obj = parsedRebuild as Record<string, unknown>;
      if (typeof obj.handoff === 'string') {
        handoffText = obj.handoff;
      }
    } else if (typeof rebuildMsg.content === 'string') {
      handoffText = rebuildMsg.content;
    }
    if (handoffText) {
      handoffTokens = estimateTextTokens(handoffText);
    }
  }

  const activeMessages = hasContextRebuild ? messages.slice(lastRebuildIndex + 1) : messages;

  // Pass 1: Map toolUseId -> { toolName, clientId } from tool_use messages for accurate pairing.
  // MessageStream renders tool_result merged into its paired tool_use card (data-message-client-id
  // uses the tool_use clientId), so pairing lets click-to-jump land on the rendered tool card.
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

  // Pass 2: Attribute tokens per visible message in the active timeline
  for (const msg of activeMessages) {
    const role = msg.role;

    // Ignore tombstone, context_rebuild, agent_switch, error from visible context attribution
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

      // Check for inline base64 images in user text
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
        const inlineMatches = cleanedText.match(DATA_IMAGE_REGEX);
        const inlineCount = inlineMatches ? inlineMatches.length : 0;
        const totalImages = meta.imageCount + inlineCount + processImageCount;
        const sanitizedText = inlineCount > 0 ? cleanedText.replace(DATA_IMAGE_REGEX, ' ') : cleanedText;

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
          preview = cleanSingleLinePreview(cleanedText) || `${label} result`;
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
      // Fallback for other context roles (e.g. ask_user, plan_review)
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

  // Unattributed & runtime overhead calculation (system prompt, truncation delta, handoff)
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

  // Sort top candidates: descending by estimatedTokens, tie-break by createdAt desc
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
