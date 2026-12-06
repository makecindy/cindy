import { mailTextParagraphs } from './mailTextEdit.js';
import { forwardedRequestDisplayText, isHookSchedulerOrigin } from './messageSource.js';
import { stripChatQuoteMarkerLines } from './chatQuotes.js';

export interface OrcaCommunicationContent {
  orcaSource: 'lead' | 'worker';
  content: string;
}

/** 旧 IM 记录没有发送人，沿用聊天卡片的本人署名。 */
export function isOwnImSender(origin?: { sender?: { isOwner: boolean } }): boolean {
  return !origin?.sender || origin.sender.isOwner;
}

export function parseOrcaCommunicationContent(content: string): OrcaCommunicationContent | null {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.orcaSource !== 'lead' && record.orcaSource !== 'worker') return null;
    if (typeof record.content !== 'string') return null;
    return {
      orcaSource: record.orcaSource,
      content: record.content,
    };
  } catch {
    return null;
  }
}

/**
 * 过渡期 hook 消息的兜底:剥正文开头的 <thread_context> 块与紧随的提示行。
 * 刻意不带 /m:^ 只匹配字符串起始(主机拼装的块必在串首),带 /m 会让正文
 * 中间恰好以 <thread_context> 开头的行也被误剥(Copilot review;旧实现的
 * /m 系历史遗留，现改为串首定位与单次扫描)。
 */
function stripThreadContextPrefix(text: string): string {
  const opening = '<thread_context>';
  const closing = '</thread_context>';
  if (!text.startsWith(opening)) return text;
  const end = text.indexOf(closing, opening.length);
  if (end < 0) return text;
  const rest = text.slice(end + closing.length).trimStart();
  // Only the optional, single-line host hint immediately after the block.
  const hint = '(thread 历史中的';
  if (rest.startsWith(hint)) {
    for (let i = hint.length; i < rest.length; i++) {
      const char = rest[i];
      if (char === ')') return rest.slice(i + 1).trimStart();
      if (char === '\r' || char === '\n' || char === '\u2028' || char === '\u2029') break;
    }
  }
  return rest;
}

export function isFeishuIm(im: string | undefined): boolean {
  return im === 'feishu' || im === 'lark';
}

const paragraphFormattingTags = /<\/?(?:p|strong|b|em|i|s|u|del|sub|sup|span)\s*>|<br\s*\/?>/gi;
const remainingMarkup = /<(?:[!?]|\/?[a-z][\w:-]*(?:[\s/>]|$))/i;
/** Preserve code examples rather than interpreting their markup as rich text.
 * Inspect each character once, without backtracking across code spans. */
function hasCodeWithMarkup(text: string): boolean {
  if (text.includes('```')) return true;
  let inCode = false;
  let hasMarkup = false;
  for (const char of text) {
    if (char === '`') {
      if (inCode && hasMarkup) return true;
      // A closing backtick can also be the start of the next candidate span.
      inCode = true;
      hasMarkup = false;
    } else if (char === '\r' || char === '\n') {
      inCode = false;
      hasMarkup = false;
    } else if (inCode && char === '<') {
      hasMarkup = true;
    }
  }
  return false;
}

export function paragraphsAsText(fragment: string): string {
  // Old producers flatten both text and rich text, with no format marker.
  // Only decode the paragraph compatibility subset and keep other examples intact.
  if (hasCodeWithMarkup(fragment) || remainingMarkup.test(fragment.replace(paragraphFormattingTags, ''))) {
    return fragment;
  }
  const text = mailTextParagraphs(fragment, { preserveMultilineWhitespace: true })
    .map((paragraph) => paragraph.text).join('\n\n');
  return text.trim() ? text : fragment;
}

/** Feishu/Lark rich text can arrive as a paragraph-wrapped string. */
function displayImParagraphs(im: string | undefined, text: string): string {
  if (!isFeishuIm(im)) return text;
  const fragment = text.trim();
  if (!/^<p(?:\s[^>]*)?>/i.test(fragment) || !/<\/p>$/i.test(fragment)) return text;
  return paragraphsAsText(fragment);
}

export interface UserDisplayTextSource {
  content: string;
  hookSource?: { im?: string; userText?: string } | null;
  automationOrigin?: { kind: string };
}

export function resolveUserDisplayText(
  source: UserDisplayTextSource,
  // 渲染热路径(UserMessage 本就要单独解析 Orca 结果画卡片)可把已解析值
  // 传进来复用,免得每条 user 消息渲染都重复 JSON.parse(Copilot review);
  // 省略时自行解析,导航条 / chip 侧的单参调用形态不变。
  orcaCommunication: OrcaCommunicationContent | null = parseOrcaCommunicationContent(
    source.content,
  ),
): string {
  const rawDisplayContent = orcaCommunication?.content ?? source.content;
  if (!source.hookSource) return source.automationOrigin?.kind === 'session'
    ? forwardedRequestDisplayText(rawDisplayContent) : rawDisplayContent;
  return displayImParagraphs(
    source.hookSource.im,
    source.hookSource.userText ?? stripThreadContextPrefix(rawDisplayContent).trim(),
  );
}

/**
 * Presentation only. Both clients apply the same sender rule after normalizing messages.
 * Group requests/threads follow chat source labels: teammates who address Cindy also
 * carry groupRequest (the server only verifies the user’s original words), so the
 * presentation layer has no reliable owner marker. Their session origin excludes them.
 */
export function isOwnQuestion(source: {
  sourcePlugin?: unknown;
  sharedAuthorName?: string;
  automationOrigin?: unknown;
  hookSource?: { origin?: { sender?: { isOwner: boolean } } } | null;
}, orca: OrcaCommunicationContent | null): boolean {
  return !orca && !source.sourcePlugin && !source.sharedAuthorName
    && (!source.automationOrigin || (Boolean(source.hookSource) && isHookSchedulerOrigin(source.automationOrigin)))
    && isOwnImSender(source.hookSource?.origin);
}

/** Preview and jump labels use the same length budget. */
export const NAV_RAIL_PROMPT_MAX_CHARS = 160;
export function promptPreviewLine(visibleText: string, isOwn = false): string {
  const lines = stripChatQuoteMarkerLines(visibleText).split('\n');
  const ownLines = lines.filter((line) => line.trim() && !line.trimStart().startsWith('>'));
  const own = isOwn ? ownLines.join(' ') : ownLines[0];
  const anyLine = lines.find((line) => line.trim()) ?? '';
  const preview = (own || anyLine).replace(/^\s*>\s?/, '').trim();
  return isOwn ? preview.replace(/\s+/g, ' ').slice(0, NAV_RAIL_PROMPT_MAX_CHARS) : preview;
}
