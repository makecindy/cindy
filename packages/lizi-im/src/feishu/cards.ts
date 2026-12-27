import type {
  InteractiveCardSpec,
  StreamingPlanSnapshot,
  StreamingProcessRecord,
} from '../types.js';
import { FENCE, splitVerbatim } from '../verbatim.js';
import { collectXdtImageRefs } from '../xdtRefs.js';
import { messages as transportMessages } from './messages.js';
import { spaceReplyEmphasis } from './replyEmphasis.js';

function escapeFeishuHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sanitizeFeishuPlanLine(text: string): string {
  return stripSegmentInlineCode(text.replace(/`{3,}/g, "'''")).replace(/`/g, "'");
}

function escapeFeishuBoldText(text: string): string {
  return escapeFeishuHtmlText(sanitizeFeishuPlanLine(text)).replace(/\*/g, '∗');
}

export function formatFeishuPlanMarkdown(plan: StreamingPlanSnapshot): string {
  const lines: string[] = [];
  if (plan.omittedBefore && plan.omittedBefore > 0 && plan.omittedBeforeLabel) {
    lines.push(
      `<font color='grey'>${escapeFeishuHtmlText(sanitizeFeishuPlanLine(plan.omittedBeforeLabel))}</font>`,
    );
  }
  for (const item of plan.items) {
    if (item.status === 'completed') {
      lines.push(
        `<font color='grey'>✓ ${escapeFeishuHtmlText(sanitizeFeishuPlanLine(item.content))}</font>`,
      );
    } else if (item.status === 'in_progress') {
      lines.push(`◉ **${escapeFeishuBoldText(item.content)}**`);
    } else {
      lines.push(`○ ${escapeFeishuHtmlText(sanitizeFeishuPlanLine(item.content))}`);
    }
  }
  if (plan.omittedAfter && plan.omittedAfter > 0 && plan.omittedAfterLabel) {
    lines.push(
      `<font color='grey'>${escapeFeishuHtmlText(sanitizeFeishuPlanLine(plan.omittedAfterLabel))}</font>`,
    );
  }
  return lines.join('\n');
}

function planPanelElement(plan: StreamingPlanSnapshot, expanded: boolean): unknown {
  return {
    tag: 'collapsible_panel',
    expanded,
    header: {
      title: { tag: 'plain_text', content: plan.title },
      background_color: 'grey',
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: { color: 'grey', corner_radius: '5px' },
    vertical_spacing: '8px',
    padding: '8px 12px 8px 12px',
    elements: [
      {
        tag: 'markdown',
        content: formatFeishuPlanMarkdown(plan),
      },
    ],
  };
}

function stripInlineCode(text: string): string {
  const parts: string[] = [];
  const segments = text.split(/(```[\s\S]*?```)/g);
  for (let i = 0; i < segments.length; i++) {
    if (i % 2 === 1) {
      parts.push(segments[i]);
    } else {
      parts.push(stripSegmentInlineCode(segments[i]));
    }
  }
  return parts.join('');
}

function stripSegmentInlineCode(seg: string): string {
  let out = '';
  let i = 0;
  while (i < seg.length) {
    const open = seg.indexOf('`', i);
    if (open === -1) {
      out += seg.slice(i);
      break;
    }
    out += seg.slice(i, open);
    let openEnd = open + 1;
    while (openEnd < seg.length && seg.charCodeAt(openEnd) === 0x60) openEnd += 1;
    const close = seg.indexOf('`', openEnd);
    if (close === -1) {
      out += seg.slice(open);
      break;
    }
    out += seg.slice(openEnd, close);
    let closeEnd = close + 1;
    while (closeEnd < seg.length && seg.charCodeAt(closeEnd) === 0x60) closeEnd += 1;
    i = closeEnd;
  }
  return out;
}

interface ButtonValueWrapper {
  id: string;
  [key: string]: unknown;
}

function buttonElement(
  text: string,
  type: 'primary' | 'default' | 'danger',
  value: ButtonValueWrapper,
  fill: boolean,
): unknown {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    ...(fill ? { width: 'fill' } : {}),
    value,
  };
}

export const FEISHU_V1_ACTION_MAX_COMPONENTS = 5;

function chunkButtons<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size) as T[]);
  return out;
}

export const FEISHU_CARD_REQUEST_MAX_BYTES = 30 * 1024;

export function cardRequestBytes(card: unknown): number {
  return Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) }), 'utf8');
}

function interactiveBodyElements(spec: InteractiveCardSpec): unknown[] {
  const markdown = (content: string) => ({
    tag: 'div',
    text: { tag: 'lark_md', content: stripInlineCode(content) },
  });
  const split = splitVerbatim(spec.body, spec.verbatim?.text);
  if (!split || !`${split.before}\n${split.text}`.includes(FENCE)) return [markdown(spec.body)];
  const before = split.before.trim();
  const after = split.after.trim();
  return [
    ...(before ? [markdown(before)] : []),
    ...(split.text ? [{ tag: 'div', text: { tag: 'plain_text', content: split.text } }] : []),
    ...(after ? [markdown(after)] : []),
  ];
}

export function buildInteractiveCardV1(spec: InteractiveCardSpec): unknown {
  const elements: unknown[] = [];
  const list = spec.buttonLayout === 'list';

  if (spec.title) {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: `**${spec.title}**` },
    });
  }
  if (spec.body) {
    elements.push(...interactiveBodyElements(spec));
  }
  if (spec.buttons.length > 0) {
    for (const group of chunkButtons(spec.buttons, FEISHU_V1_ACTION_MAX_COMPONENTS)) {
      elements.push({
        tag: 'action',
        ...(list ? { layout: 'flow' } : {}),
        actions: group.map((b) =>
          buttonElement(
            b.label,
            b.type ?? 'default',
            {
              id: b.id,
              ...(b.payload ?? {}),
            },
            list,
          ),
        ),
      });
    }
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    elements,
  };
}

export function buildMarkdownCardV2(
  text: string,
  footerNote?: string,
  plan?: StreamingPlanSnapshot | null,
): unknown {
  const elements: unknown[] = [];
  if (plan && plan.items.length > 0) {
    elements.push(planPanelElement(plan, true));
  }
  if (text.trim().length > 0 || elements.length === 0) {
    elements.push({
      tag: 'markdown',
      content: stripInlineCode(spaceReplyEmphasis(text)),
    });
  }
  if (footerNote) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${escapeFeishuHtmlText(footerNote)}</font>`,
      text_size: 'notation',
    });
  }
  return {
    schema: '2.0',
    config: { update_multi: true },
    body: {
      elements,
    },
  };
}

function mixedBodyElements(
  text: string,
  imageMap: Map<string, string>,
  appendImageKeys?: ReadonlyArray<string>,
): unknown[] {
  const elements: unknown[] = [];
  let lastIdx = 0;
  for (const ref of collectXdtImageRefs(text)) {
    const before = text.slice(lastIdx, ref.start);
    if (before) elements.push({ tag: 'markdown', content: stripInlineCode(before) });
    const { alt, url } = ref;
    const key = imageMap.get(url);
    if (key) {
      elements.push({
        tag: 'img',
        img_key: key,
        alt: { tag: 'plain_text', content: alt },
      });
    } else {
      elements.push({
        tag: 'markdown',
        content: transportMessages.card.imageLoadFailed(alt || url),
      });
    }
    lastIdx = ref.end;
  }
  const tail = text.slice(lastIdx);
  if (tail) elements.push({ tag: 'markdown', content: stripInlineCode(tail) });
  if (appendImageKeys && appendImageKeys.length > 0) {
    for (const key of appendImageKeys) {
      elements.push({
        tag: 'img',
        img_key: key,
        alt: { tag: 'plain_text', content: '' },
      });
    }
  }
  return elements;
}

function processPanelElement(process: StreamingProcessRecord): unknown {
  const elements: unknown[] = [];
  const hasPlan = Boolean(process.plan && process.plan.items.length > 0);
  const hasLines = process.lines.length > 0;
  if (hasPlan && process.plan) {
    elements.push({
      tag: 'markdown',
      content: formatFeishuPlanMarkdown(process.plan),
      text_size: 'notation',
    });
    if (hasLines) {
      elements.push({ tag: 'hr' });
    }
  }
  if (hasLines || !hasPlan) {
    elements.push({
      tag: 'markdown',
      content: stripInlineCode(process.lines.join('\n')),
      text_size: 'notation',
    });
  }
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: { tag: 'plain_text', content: process.title },
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: { color: 'grey', corner_radius: '5px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements,
  };
}

export interface ReplyCardSpec {
  text: string;
  imageMap: Map<string, string> | null;
  appendImageKeys?: ReadonlyArray<string>;
  process?: StreamingProcessRecord;
  plan?: StreamingPlanSnapshot;
  partNote?: string;
  footerNote?: string;
}

export function buildReplyCardV2(spec: ReplyCardSpec): unknown {
  const text = spaceReplyEmphasis(spec.text);
  const hasImages = spec.imageMap !== null || Boolean(spec.appendImageKeys?.length);
  const body =
    !hasImages
      ? text.trim().length > 0
        ? [{ tag: 'markdown', content: stripInlineCode(text) }]
        : []
      : mixedBodyElements(text, spec.imageMap ?? new Map(), spec.appendImageKeys);
  const elements: unknown[] = [];
  const plan = spec.process ? spec.process.plan : spec.plan;
  const hasPlan = !!plan?.items.length;
  if (spec.process) elements.push(processPanelElement(spec.process));
  else if (plan && hasPlan) elements.push(planPanelElement(plan, true));
  if (body.length === 0 && !hasPlan) {
    body.push({ tag: 'markdown', content: transportMessages.streaming.emptyReply });
  }
  elements.push(...body);
  if (spec.partNote) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${spec.partNote}</font>`,
      text_size: 'notation',
    });
  }
  if (spec.footerNote) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${escapeFeishuHtmlText(spec.footerNote)}</font>`,
      text_size: 'notation',
    });
  }
  return { schema: '2.0', config: { update_multi: true }, body: { elements } };
}
