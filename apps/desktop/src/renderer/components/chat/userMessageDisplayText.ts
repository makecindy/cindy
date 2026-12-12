import { captureImContext, type ImMessageSource } from '../../../shared/imMessageSource';

import { isFeishuIm, paragraphsAsText } from '@cindy/maker-shared/message-search';
export { isFeishuIm, isOwnImSender, parseOrcaCommunicationContent, resolveUserDisplayText } from '@cindy/maker-shared/message-search';
export type { OrcaCommunicationContent, UserDisplayTextSource } from '@cindy/maker-shared/message-search';

export function hasEmbeddedImPrompt(source?: ImMessageSource): boolean {
  return Boolean(source && source.contentFormat !== 'user-text');
}

export function resolveHookGroupContext(source: {
  content: string;
  hookSource?: ImMessageSource | null;
}): string | null {
  if (typeof source.hookSource?.im !== 'string' || !source.hookSource.im.trim()) return null;
  if (source.hookSource.contextSnapshot) {
    const context = source.hookSource.contextSnapshot.groupContext;
    return typeof context === 'string' ? context : null;
  }
  return captureImContext({ groupPrefix: source.content }).groupContext ?? null;
}

const historyTime = String.raw`(?:\d{4}-)?(?:\d{2}-\d{2} )?\d{2}:\d{2}(?: UTC| \(UTC[+-]\d{2}:\d{2}\))?`;
const contextAuthor = String.raw`\[[^\r\n]*?\][ \t]+`;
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
const groupEntryStart = new RegExp(String.raw`^${groupAuthor}`, 'gm');
const forwardHeading = new RegExp(String.raw`^${groupAuthor}\[合并转发消息\][ \t]*\r?\n`);
const forwardedParagraphs = new RegExp(
  String.raw`^(${contextAuthor})(${contextParagraphRun})${contextParagraphEnd}`,
  'gim',
);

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

export function displayImContext(im: string, text: string, kind: 'group' | 'reply'): string {
  if (!isFeishuIm(im)) return text;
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
