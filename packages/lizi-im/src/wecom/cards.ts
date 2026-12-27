import type {
  TemplateCard,
  TemplateCardButton,
} from '@wecom/aibot-node-sdk';

import type { InteractiveCardButton, InteractiveCardSpec, InteractiveCardVerbatim } from '../types.js';
import { tt } from '../transportText.js';
import { WECOM_MAX_MESSAGE_BYTES } from './codec.js';

export const WECOM_CARD_MAX_BUTTONS = 6;
export const WECOM_CARD_PAGE_SIZE = 4;

const MAX_TITLE_CHARS = 26;
const MAX_DESC_CHARS = 30;
const MAX_SUBTITLE_CHARS = 112;
const MAX_QUOTE_CHARS = 480;
const MAX_BUTTON_LABEL_CHARS = 12;
const LONG_BODY_COMPANION_THRESHOLD = 360;
const FENCE = '```';
const CODE_BLOCK = /^[ \t]*(`{3,})[^`\n]*\n(?:([\s\S]*?)\n)??[ \t]*\1`*[ \t]*$/gm;

export const WECOM_BUTTON_KEY_PREFIX = 'btn:';
export const WECOM_PAGE_KEY_PREFIX = '__page:';

export interface BuiltWecomCard {
  card: TemplateCard;
  page: number;
  totalPages: number;
  longBodyMarkdown?: string;
  verbatimFileText?: string;
}

interface VerbatimSplit {
  before: string;
  text: string;
  after: string;
}

export function parseWecomButtonKey(
  key: string,
): { kind: 'button'; index: number } | { kind: 'page'; page: number } | null {
  if (key.startsWith(WECOM_BUTTON_KEY_PREFIX)) {
    const index = Number.parseInt(key.slice(WECOM_BUTTON_KEY_PREFIX.length), 10);
    return Number.isInteger(index) && index >= 0 ? { kind: 'button', index } : null;
  }
  if (key.startsWith(WECOM_PAGE_KEY_PREFIX)) {
    const page = Number.parseInt(key.slice(WECOM_PAGE_KEY_PREFIX.length), 10);
    return Number.isInteger(page) && page >= 0 ? { kind: 'page', page } : null;
  }
  return null;
}

function normalizeNewlines(source: string): string {
  return source.replace(/\r\n?/g, '\n');
}

function stripProse(source: string): string {
  return source
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$|[.,!?;:，。！？；：])/g, '$1$2')
    .replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,!?;:，。！？；：])/g, '$1$2')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\n{3,}/g, '\n\n');
}

function stripAroundCodeBlocks(source: string): string {
  let plain = '';
  let end = 0;
  for (const match of source.matchAll(CODE_BLOCK)) {
    plain += stripProse(source.slice(end, match.index)) + (match[2] ?? '');
    end = match.index + match[0].length;
  }
  return plain + stripProse(source.slice(end));
}

export function stripMarkdownForWecomCard(source: string): string {
  return stripAroundCodeBlocks(normalizeNewlines(source)).trim();
}

function splitVerbatim(body: string, verbatim?: InteractiveCardVerbatim): VerbatimSplit | null {
  if (!verbatim) return null;
  const text = normalizeNewlines(verbatim.text);
  const block = `\n${text}\n${FENCE}`;
  const start = body.lastIndexOf(block);
  if (start < 0) return null;
  return {
    before: body.slice(0, start).replace(/(^|\n)```[^`\n]*$/, '$1'),
    text,
    after: body.slice(start + block.length),
  };
}

function verbatimCompanion(
  before: string,
  full: string,
): Pick<BuiltWecomCard, 'longBodyMarkdown' | 'verbatimFileText'> {
  const prose = before.trim();
  const markdown = [prose, FENCE, full, FENCE].filter(Boolean).join('\n');
  if (![prose, full].some((part) => part.includes(FENCE)) &&
    Buffer.byteLength(markdown, 'utf8') <= WECOM_MAX_MESSAGE_BYTES) {
    return { longBodyMarkdown: markdown };
  }
  return { ...(prose ? { longBodyMarkdown: prose } : {}), verbatimFileText: full };
}

function truncateLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(1, maxChars - 1))}…`;
}

function truncateBlock(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function mapButtonStyle(type: InteractiveCardButton['type']): number {
  if (type === 'primary') return 1;
  if (type === 'danger') return 3;
  return 2;
}

function compactButtonLabel(label: string, numberedPrefix?: string): string {
  const clean = stripMarkdownForWecomCard(label).replace(/\s+/g, ' ').trim();
  if (!numberedPrefix) return truncateLine(clean || '选择', MAX_BUTTON_LABEL_CHARS);
  return truncateLine(`${numberedPrefix}${clean}`, MAX_BUTTON_LABEL_CHARS);
}

export function buildWecomTemplateCard(
  spec: InteractiveCardSpec,
  taskId: string,
  requestedPage = 0,
): BuiltWecomCard {
  const plainTitle = stripMarkdownForWecomCard(spec.title ?? '');
  const body = normalizeNewlines(spec.body ?? '');
  const verbatim = splitVerbatim(body, spec.verbatim);
  const plainBody = verbatim
    ? `${stripAroundCodeBlocks(verbatim.before)}${verbatim.text}${stripAroundCodeBlocks(verbatim.after)}`.trim()
    : stripMarkdownForWecomCard(body);
  const hasCode = verbatim !== null || body.search(CODE_BLOCK) >= 0;
  const bodyLines = plainBody.split('\n').map((l) => l.trim()).filter(Boolean);
  const resolvedTitle = truncateLine(
    plainTitle || bodyLines[0] || 'Cindy',
    MAX_TITLE_CHARS,
  );
  const bodyForCard = plainTitle || hasCode || (bodyLines[0]?.length ?? 0) > MAX_TITLE_CHARS
    ? plainBody
    : bodyLines.slice(1).join('\n').trim();

  const markdownBody = spec.body.trim();
  const longBodyMarkdown =
    markdownBody.length > LONG_BODY_COMPANION_THRESHOLD ? markdownBody : undefined;

  if (spec.buttons.length === 0) {
    const card: TemplateCard = {
      card_type: 'text_notice',
      main_title: {
        title: resolvedTitle,
      },
      ...(bodyForCard
        ? bodyForCard.length <= MAX_SUBTITLE_CHARS
          ? { sub_title_text: bodyForCard }
          : {
              quote_area: {
                type: 0,
                quote_text: truncateBlock(bodyForCard, MAX_QUOTE_CHARS),
              },
            }
        : {}),
      task_id: taskId,
    };
    return {
      card,
      page: 0,
      totalPages: 1,
      ...(longBodyMarkdown ? { longBodyMarkdown } : {}),
    };
  }

  const paginated = spec.buttons.length > WECOM_CARD_MAX_BUTTONS;
  const totalPages = paginated
    ? Math.max(1, Math.ceil(spec.buttons.length / WECOM_CARD_PAGE_SIZE))
    : 1;
  const page = Math.min(Math.max(0, requestedPage), totalPages - 1);
  const start = paginated ? page * WECOM_CARD_PAGE_SIZE : 0;
  const slice = paginated
    ? spec.buttons.slice(start, start + WECOM_CARD_PAGE_SIZE)
    : spec.buttons;

  const needsFullOptionLegend =
    paginated ||
    spec.buttonLayout === 'list' ||
    slice.some(
      (btn) => stripMarkdownForWecomCard(btn.label).length > MAX_BUTTON_LABEL_CHARS,
    );

  const legendLines = needsFullOptionLegend
    ? slice.map(
        (btn, offset) =>
          `${start + offset + 1}. ${stripMarkdownForWecomCard(btn.label)}`,
      )
    : [];

  const buttonList: TemplateCardButton[] = slice.map((btn, offset) => {
    const globalIndex = start + offset;
    const prefix = needsFullOptionLegend ? `${globalIndex + 1}. ` : undefined;
    return {
      text: compactButtonLabel(btn.label, prefix),
      style: mapButtonStyle(btn.type),
      key: `${WECOM_BUTTON_KEY_PREFIX}${globalIndex}`,
    };
  });

  if (paginated) {
    if (page > 0) {
      buttonList.push({
        text: tt('imBot.text.transport.wecom.cardPrevPage', '上一页'),
        style: 2,
        key: `${WECOM_PAGE_KEY_PREFIX}${page - 1}`,
      });
    }
    if (page + 1 < totalPages) {
      buttonList.push({
        text: tt('imBot.text.transport.wecom.cardNextPage', '下一页'),
        style: 2,
        key: `${WECOM_PAGE_KEY_PREFIX}${page + 1}`,
      });
    }
  }

  const pageDesc = paginated
    ? truncateLine(
        tt('imBot.text.transport.wecom.cardPageDesc', '第 {{current}}/{{total}} 页', {
          current: page + 1,
          total: totalPages,
        }),
        MAX_DESC_CHARS,
      )
    : undefined;

  const quoteSections: string[] = [];
  const bodyQuoteLimit = legendLines.length > 0 ? 220 : MAX_QUOTE_CHARS;
  if (bodyForCard && (needsFullOptionLegend || bodyForCard.length > MAX_SUBTITLE_CHARS)) {
    quoteSections.push(truncateBlock(bodyForCard, bodyQuoteLimit));
  }
  if (legendLines.length > 0) {
    quoteSections.push(legendLines.join('\n'));
  }

  const subTitle =
    !needsFullOptionLegend && bodyForCard && bodyForCard.length <= MAX_SUBTITLE_CHARS
      ? bodyForCard
      : undefined;

  const quoteText = quoteSections.length > 0
    ? truncateBlock(quoteSections.join('\n\n'), MAX_QUOTE_CHARS)
    : undefined;

  const card: TemplateCard = {
    card_type: 'button_interaction',
    main_title: {
      title: resolvedTitle,
      ...(pageDesc ? { desc: pageDesc } : {}),
    },
    ...(subTitle ? { sub_title_text: subTitle } : {}),
    ...(quoteText
      ? {
          quote_area: {
            type: 0,
            quote_text: quoteText,
          },
        }
      : {}),
    button_list: buttonList,
    task_id: taskId,
  };

  const companionMarkdown = bodyForCard.length > bodyQuoteLimit
    ? markdownBody
    : longBodyMarkdown;
  const companion = verbatim && spec.verbatim
    ? bodyForCard === subTitle && spec.verbatim.full === spec.verbatim.text
      ? {}
      : verbatimCompanion(verbatim.before, spec.verbatim.full)
    : companionMarkdown ? { longBodyMarkdown: companionMarkdown } : {};
  return { card, page, totalPages, ...companion };
}
