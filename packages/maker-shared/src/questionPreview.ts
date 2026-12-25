import { mailTextParagraphs } from './mailTextEdit.js';
import { forwardedRequestDisplayText, isHookSchedulerOrigin } from './messageSource.js';
import { stripChatQuoteMarkerLines } from './chatQuotes.js';
import type { AskUserCardClassification } from './interaction.js';

export interface OrcaCommunicationContent {
  orcaSource: 'lead' | 'worker';
  content: string;
}

export function isOwnImSender(origin?: { sender?: { isOwner: boolean } }): boolean {
  return !origin?.sender || origin.sender.isOwner;
}

export function parseOrcaCommunicationContent(content: string): OrcaCommunicationContent | null {
  try {
    if (typeof content === 'string' && !content.trimStart().startsWith('{')) return null;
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

function stripThreadContextPrefix(text: string): string {
  const opening = '<thread_context>';
  const closing = '</thread_context>';
  if (!text.startsWith(opening)) return text;
  const end = text.indexOf(closing, opening.length);
  if (end < 0) return text;
  const rest = text.slice(end + closing.length).trimStart();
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
function hasCodeWithMarkup(text: string): boolean {
  if (text.includes('```')) return true;
  let inCode = false;
  let hasMarkup = false;
  for (const char of text) {
    if (char === '`') {
      if (inCode && hasMarkup) return true;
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
  if (hasCodeWithMarkup(fragment) || remainingMarkup.test(fragment.replace(paragraphFormattingTags, ''))) {
    return fragment;
  }
  const text = mailTextParagraphs(fragment, { preserveMultilineWhitespace: true })
    .map((paragraph) => paragraph.text).join('\n\n');
  return text.trim() ? text : fragment;
}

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

export const NAV_RAIL_PROMPT_MAX_CHARS = 160;

export function clipPreviewText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = Math.max(0, maxChars);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

export function answeredQuestionPreview(classification: AskUserCardClassification, imageCount: number) {
  if (classification.withdrawalReason || (!classification.answeredCount && !imageCount)) return null;
  const preview = clipPreviewText(
    classification.items
      .filter((item) => item.status === 'answered')
      .map((item) => item.answerItems.map((answer) => answer.trim()).join(', '))
      .join(' · '),
    NAV_RAIL_PROMPT_MAX_CHARS,
  );
  const isOwn = !classification.answeredBy || classification.answeredBy.kind === 'owner';
  return {
    preview,
    isOwn,
    attachmentsOnly: preview ? undefined : imageCount,
    responderName: isOwn ? undefined : classification.answeredBy?.displayName,
  };
}

const previewWord = new RegExp(`\\S{1,${NAV_RAIL_PROMPT_MAX_CHARS}}`, 'gu');

function appendPreviewWords(preview: string, line: string): { preview: string; clipped: boolean } {
  for (const [word] of line.matchAll(previewWord)) {
    preview += (preview ? ' ' : '') + word;
    if (preview.length >= NAV_RAIL_PROMPT_MAX_CHARS) {
      return { preview: clipPreviewText(preview, NAV_RAIL_PROMPT_MAX_CHARS), clipped: true };
    }
  }
  return { preview, clipped: false };
}

export function promptPreviewLine(visibleText: string, isOwn = false): string {
  let firstQuote: string | undefined;
  let preview = '';
  for (let start = 0; start < visibleText.length;) {
    const newline = visibleText.indexOf('\n', start);
    const raw = visibleText.slice(start, newline < 0 ? undefined : newline);
    start += raw.length + 1;
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('>')) {
      if (!preview && firstQuote === undefined && stripChatQuoteMarkerLines(raw)) firstQuote = line.slice(1).trim();
      continue;
    }
    if (!isOwn) return line;
    const appended = appendPreviewWords(preview, line);
    preview = appended.preview;
    if (appended.clipped) return preview;
  }
  if (preview || !firstQuote) return preview;
  return isOwn ? appendPreviewWords('', firstQuote).preview : firstQuote;
}
