/**
 * 群聊消息编辑的共享判据与 content blocks 重组（Main / Renderer 共用，零运行时依赖）。
 *
 * Chat Server 的 `PATCH /conversations/:roomId/messages/:messageId` 接收完整的新
 * `content` 数组并校验 `expectedRevision`。编辑正文时必须原样保留原有 `cindy.quote`
 * 引用卡和 `media` 附件块，并拒绝携带 `plan` / `thread-share` / `task` 等结构化卡片
 * 的消息，避免覆盖或破坏非文本内容。
 */
import { BOT_GROUP_QUOTE_NAMESPACE, BOT_GROUP_QUOTE_SCHEMA_REVISION } from './botGroupQuote.js';
import type { BotGroupAssistantDeviceWait, BotGroupMessageView, BotGroupSpeaker } from './botGroupChat.js';

export const BOT_GROUP_EDIT_TEXT_MAX_CHARS = 8_000;
/** Matches Chat Server `contracts/index.ts` `content` byte budget. */
export const BOT_GROUP_MESSAGE_CONTENT_MAX_BYTES = 64 * 1024;

export interface BotGroupRawContentBlock {
  type: string;
  text?: string;
  language?: string;
  mediaId?: string;
  caption?: string;
  namespace?: string;
  schemaRevision?: number;
  fallback?: string;
  data?: Record<string, unknown>;
}

export type BotGroupEditBuildResult =
  | { ok: true; content: BotGroupRawContentBlock[]; unchanged: boolean }
  | { ok: false; errorCode: 'MESSAGE_NOT_EDITABLE' | 'EMPTY_MESSAGE' | 'MESSAGE_TOO_LONG' };

function isQuoteCardBlock(block: BotGroupRawContentBlock): boolean {
  return block.type === 'card'
    && block.namespace === BOT_GROUP_QUOTE_NAMESPACE
    && block.schemaRevision === BOT_GROUP_QUOTE_SCHEMA_REVISION;
}

/**
 * Only messages composed solely of plain `text`, `media` attachments, and an optional
 * `cindy.quote` card may be edited as text. Any other card (`plan`, `thread-share`, `task`,
 * capability notices) or `code` block is refused so editing never strips structured blocks.
 */
export function hasEditableBotGroupContentBlocks(blocks: readonly BotGroupRawContentBlock[]): boolean {
  if (blocks.length === 0) return false;
  return blocks.every(block =>
    block.type === 'text'
    || (block.type === 'media' && typeof block.mediaId === 'string' && block.mediaId.length > 0)
    || isQuoteCardBlock(block),
  );
}

/** Whether the UI may offer editing for a projected timeline/thread message. */
export function isBotGroupMessageEditable(
  message: Pick<
    BotGroupMessageView,
    | 'kind'
    | 'authorKind'
    | 'isSelf'
    | 'deleted'
    | 'planId'
    | 'threadShare'
    | 'task'
    | 'liveTask'
    | 'capabilityNoticeCode'
    | 'runtimeFailureCode'
    | 'maskAttribution'
  > & { pending?: boolean; outbox?: unknown },
): boolean {
  return message.kind === 'message'
    && message.authorKind === 'user'
    && message.isSelf === true
    && message.deleted !== true
    && message.pending !== true
    && !message.outbox
    && !message.planId
    && !message.threadShare
    && !message.task
    && !message.liveTask
    && !message.capabilityNoticeCode
    && !message.runtimeFailureCode
    && !message.maskAttribution;
}

/**
 * Rebuilds the message's `content` blocks for a text edit:
 * - Preserves any `cindy.quote` card (leading) and `media` blocks (trailing, original order).
 * - Replaces all existing `text` blocks with a single trimmed `text` block (or removes text
 *   entirely when attachments exist and the user cleared the caption text).
 * - Refuses empty text when no attachments exist, oversized text/payload, or non-editable blocks.
 */
export function buildEditedBotGroupContent(
  originalBlocks: readonly BotGroupRawContentBlock[],
  nextText: string,
): BotGroupEditBuildResult {
  if (!hasEditableBotGroupContentBlocks(originalBlocks)) {
    return { ok: false, errorCode: 'MESSAGE_NOT_EDITABLE' };
  }
  const trimmed = nextText.trim();
  if (trimmed.length > BOT_GROUP_EDIT_TEXT_MAX_CHARS) {
    return { ok: false, errorCode: 'MESSAGE_TOO_LONG' };
  }
  const quoteBlocks = originalBlocks.filter(isQuoteCardBlock);
  const mediaBlocks = originalBlocks.filter(block => block.type === 'media');
  if (trimmed.length === 0 && mediaBlocks.length === 0) {
    return { ok: false, errorCode: 'EMPTY_MESSAGE' };
  }
  const nextBlocks: BotGroupRawContentBlock[] = [
    ...quoteBlocks,
    ...(trimmed.length > 0 ? [{ type: 'text', text: trimmed }] : []),
    ...mediaBlocks,
  ];
  if (nextBlocks.length === 0 || nextBlocks.length > 32) {
    return { ok: false, errorCode: 'MESSAGE_TOO_LONG' };
  }
  if (new TextEncoder().encode(JSON.stringify(nextBlocks)).byteLength > BOT_GROUP_MESSAGE_CONTENT_MAX_BYTES) {
    return { ok: false, errorCode: 'MESSAGE_TOO_LONG' };
  }
  const originalText = originalBlocks
    .filter(block => block.type === 'text')
    .map(block => block.text ?? '')
    .join('\n')
    .trim();
  const unchanged = originalText === trimmed
    && originalBlocks.length === nextBlocks.length
    && JSON.stringify(originalBlocks) === JSON.stringify(nextBlocks);
  return { ok: true, content: nextBlocks, unchanged };
}

export type BotGroupEditActiveWorkMode = 'none' | 'rerun' | 'stop_only';

/**
 * Classifies how saving an edit to `messageId` affects in-flight group work:
 * - `'rerun'`: non-stopping active speaker(s) tied to this message and no open plan blocking `/continue`;
 *   saving stops the current run and restarts with the updated text.
 * - `'stop_only'`: either an open plan blocks automatic `/continue`, or this message is only awaiting
 *   group-Cindy computer selection (`assistantDeviceWaits`, where restarting would post a duplicate
 *   choose-computer card).
 * - `'none'`: no active non-stopping work (including speakers already marked `stopping`).
 */
export function classifyBotGroupMessageActiveWork(
  messageId: string,
  state: {
    speakers?: readonly Pick<BotGroupSpeaker, 'sourceMessageId' | 'stopping' | 'executionStatus'>[];
    assistantDeviceWaits?: readonly Pick<BotGroupAssistantDeviceWait, 'sourceMessageId'>[];
    hasOpenPlan?: boolean;
  },
): BotGroupEditActiveWorkMode {
  const hasActiveSpeaker = Boolean(
    state.speakers?.some(
      speaker =>
        speaker.sourceMessageId === messageId
        && speaker.stopping !== true
        && speaker.executionStatus !== 'stopping',
    ),
  );
  if (hasActiveSpeaker) {
    return state.hasOpenPlan ? 'stop_only' : 'rerun';
  }
  if (state.assistantDeviceWaits?.some(wait => wait.sourceMessageId === messageId)) {
    return 'stop_only';
  }
  return 'none';
}

/**
 * True when editing this message will stop in-flight group work tied to it
 * (queued/running teammate turns, local planning, or pending group-Cindy computer choice).
 * Already-stopping speakers return false so editing does not resurrect a manually stopped turn.
 */
export function botGroupMessageHasActiveWork(
  messageId: string,
  state: {
    speakers?: readonly Pick<BotGroupSpeaker, 'sourceMessageId' | 'stopping' | 'executionStatus'>[];
    assistantDeviceWaits?: readonly Pick<BotGroupAssistantDeviceWait, 'sourceMessageId'>[];
    hasOpenPlan?: boolean;
  },
): boolean {
  return classifyBotGroupMessageActiveWork(messageId, state) !== 'none';
}
