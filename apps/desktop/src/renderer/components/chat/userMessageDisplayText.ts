import { captureImContext, type ImMessageSource } from '../../../shared/imMessageSource';
/**
 * userMessageDisplayText
 * ---------------------------------------------------------------------------
 * user 消息「显示文本」的唯一推导处:气泡正文(UserMessage)与提问导航条预览
 * (messageNavRailModel)共用。两类特殊消息的显示文本与存库 content 不同:
 *   - hook 消息(IM 转入):正文优先 hookSource.userText(干净原文,与 agent
 *     prompt 分离);过渡期消息(有 hookSource 无 userText)回退正则剥
 *     <thread_context> 块;
 *   - Orca 通信行:content 是 {orcaSource, content} 的 JSON 封装,显示的是
 *     内层 content。
 * 各消费方自行解析会走偏 —— 导航条曾直接用原始 content,把 hook 消息的隐藏
 * prompt / thread 上下文和 Orca 行的 JSON 原文暴露进预览卡与 aria-label
 * (PR #830 review)。无 DOM 依赖,node 环境直接单测。
 */

import { isFeishuIm, paragraphsAsText } from '@cindy/maker-shared/message-search';
export { isFeishuIm, isOwnImSender, parseOrcaCommunicationContent, resolveUserDisplayText } from '@cindy/maker-shared/message-search';
export type { OrcaCommunicationContent, UserDisplayTextSource } from '@cindy/maker-shared/message-search';

export function hasEmbeddedImPrompt(source?: ImMessageSource): boolean {
  return Boolean(source && source.contentFormat !== 'user-text');
}

/**
 * Display-only projection of the groupWindowCore snapshot saved with this message.
 * Only recognize its complete, anchored envelope on attributed IM messages;
 * never scan user text for arbitrary tags or fetch today's group history.
 * Preserve multiline messages and the omission marker verbatim. The legacy
 * snapshot has no structured entries, so line counts are not message counts.
 */
export function resolveHookGroupContext(source: {
  content: string;
  hookSource?: ImMessageSource | null;
}): string | null {
  // TaskSource.im is an open set. The saved shape, not the platform name,
  // determines whether there is context to show (including future channels).
  if (typeof source.hookSource?.im !== 'string' || !source.hookSource.im.trim()) return null;
  if (source.hookSource.contextSnapshot) {
    const context = source.hookSource.contextSnapshot.groupContext;
    return typeof context === 'string' ? context : null;
  }
  return captureImContext({ groupPrefix: source.content }).groupContext ?? null;
}

const historyTime = String.raw`(?:\d{4}-)?(?:\d{2}-\d{2} )?\d{2}:\d{2}(?: UTC| \(UTC[+-]\d{2}:\d{2}\))?`;
const contextAuthor = String.raw`\[[^\r\n]*?\][ \t]+`;
// Do not consume a later opening paragraph when a closing tag is missing.
const contextParagraph = String.raw`<p(?:[ \t][^>\r\n]*)?>(?:(?!<\/?p(?:\s|>))[\s\S])*?(?:<\/p>|\[…已截断\])`;
const contextParagraphRun = String.raw`${contextParagraph}(?:\s*${contextParagraph})*`;
const groupAuthor = String.raw`${contextAuthor}${historyTime}[ \t]+`;
const contextParagraphEnd = String.raw`(?=\r?$|[ \t]+\[(?:图片[；\]]|文件[:：]))`;
const groupParagraphs = new RegExp(
  String.raw`^(${groupAuthor})(${contextParagraphRun})${contextParagraphEnd}`,
  'gim',
);
const replyAuthor = String.raw`(?:${contextAuthor}(?:(?:${historyTime}|\[时间未知\])[ \t]+)?)?`;
const replyParagraphs = new RegExp(
  String.raw`^(${replyAuthor})(${contextParagraphRun})${contextParagraphEnd}`,
  'gim',
);
// The group snapshot timestamps only the outer forward, not its child messages.
const groupEntryStart = new RegExp(String.raw`^${groupAuthor}`, 'gm');
const forwardHeading = new RegExp(String.raw`^${groupAuthor}\[合并转发消息\][ \t]*\r?\n`);
const forwardedParagraphs = new RegExp(
  String.raw`^(${contextAuthor})(${contextParagraphRun})${contextParagraphEnd}`,
  'gim',
);

// Feishu prefixes a stored quote's first line with its author and time.
const fenceLines = new RegExp(String.raw`^(${replyAuthor})[ \t]{0,3}(\x60{3,}|~{3,})([^\r\n]*)`, 'gm');
const fenceAttachmentSuffix = /^(?:[ \t]*\[(?:图片|文件[:：][^\]\r\n]*)\])*[ \t]*$/;

function contextFenceRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let open: { marker: string; start: number } | undefined;
  for (const match of text.matchAll(fenceLines)) {
    const [line, author, marker, suffix] = match;
    if (!open) {
      if (marker[0] !== '`' || !suffix.includes('`')) open = { marker, start: match.index };
    } else if (!author && marker[0] === open.marker[0] && marker.length >= open.marker.length
      && fenceAttachmentSuffix.test(suffix)) {
      ranges.push({ start: open.start, end: match.index + line.length });
      open = undefined;
    }
  }
  if (open) ranges.push({ start: open.start, end: text.length });
  return ranges;
}

function replaceContextParagraphs(prefix: string, markup: string): string {
  const truncation = '[…已截断]';
  return markup.endsWith(truncation)
    ? prefix + paragraphsAsText(markup.slice(0, -truncation.length)) + truncation
    : prefix + paragraphsAsText(markup);
}

/** Convert paragraph runs while retaining author lines, attachments and the saved appendix. */
export function displayImContext(im: string, text: string, kind: 'group' | 'reply'): string {
  if (!isFeishuIm(im)) return text;
  // Group snapshots may end with actual file text, where tags are content.
  const appendix = kind === 'group'
    ? text.search(/\n(?:历史附件实际提供情况（JSON 数据）：|\[历史消息 [^\r\n]+ 的内容\])/)
    : -1;
  const context = appendix < 0 ? text : text.slice(0, appendix);
  const trailing = appendix < 0 ? '' : text.slice(appendix);
  const fences = contextFenceRanges(context);
  const overlapsFence = (start: number, end: number) =>
    fences.some(fence => start < fence.end && fence.start < end);
  const project = (source: string, pattern: RegExp, offset = 0) =>
    source.replace(pattern, (matched, prefix: string, markup: string, index: number) => {
      const start = offset + index;
      return overlapsFence(start, start + matched.length)
        ? matched
        : replaceContextParagraphs(prefix, markup);
    });
  if (kind === 'reply') return project(context, replyParagraphs);

  const entries = [...context.matchAll(groupEntryStart)]
    .filter(match => !overlapsFence(match.index, match.index + match[0].length));
  const leading = context.slice(0, entries[0]?.index ?? context.length);
  const displayed = entries.map((match, index) => {
    const entry = context.slice(match.index, entries[index + 1]?.index ?? context.length);
    return project(entry, forwardHeading.test(entry) ? forwardedParagraphs : groupParagraphs, match.index);
  });
  return leading + displayed.join('') + trailing;
}
