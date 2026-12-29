import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { hasBotGroupMentionMarker, type BotGroupTextSegment } from '@cindy/maker-shared/botGroupMentions';

type MentionSegment = BotGroupTextSegment & { tone?: 'plain' | 'all' | 'self'; memberId?: string };
export type BotGroupMentionSegments = (text: string) => readonly MentionSegment[];

type InlinePart = { node: ElementContent; start: number; end: number; children?: InlinePart[] };

export const BOT_GROUP_MENTION_FORMATTING_TAGS = new Set(['strong', 'em', 'del', 'b', 'i', 's', 'span', 'sub', 'sup']);
const FORMATTING = BOT_GROUP_MENTION_FORMATTING_TAGS;
const BARRIERS = new Set(['blockquote', 'pre', 'code', 'a', 'img', 'br', 'math', 'svg', 'input', 'button']);
const CAPSULE = 'inline-block max-w-full whitespace-normal rounded px-1 align-baseline font-medium [overflow-wrap:anywhere]';
const MENTION_CLASSES = {
  plain: 'text-[var(--msg-link)]',
  all: `${CAPSULE} bg-[color-mix(in_srgb,var(--bot-group-mention-all-fg)_14%,transparent)] text-[var(--bot-group-mention-all-fg)]`,
  self: `${CAPSULE} bg-[var(--bot-group-mention-self-bg)] text-[var(--bot-group-mention-self-fg)]`,
};

function isBarrier(node: Element): boolean {
  const classes = node.properties.className;
  return BARRIERS.has(node.tagName) || node.properties.dataMathBlock !== undefined
    || (Array.isArray(classes) && classes.some(value => value === 'katex' || value === 'katex-display'));
}

function literalText(node: ElementContent): string {
  if (node.type === 'text') return node.value;
  return node.type === 'element' ? node.children.map(literalText).join('') : '';
}

function inlineParts(nodes: readonly ElementContent[], stream: { text: string; barriers: InlinePart[] }): InlinePart[] {
  return nodes.map(node => {
    const start = stream.text.length;
    const children = node.type === 'element' && !isBarrier(node) && FORMATTING.has(node.tagName)
      ? inlineParts(node.children, stream) : undefined;
    if (node.type === 'text') stream.text += node.value;
    else if (!children) stream.text += node.type === 'element' && (node.tagName === 'a' || node.tagName === 'code')
      ? literalText(node) || '\u0000' : '\u0000';
    const part = { node, start, end: stream.text.length, children };
    if (node.type !== 'text' && !children) stream.barriers.push(part);
    return part;
  });
}

function sliceParts(parts: readonly InlinePart[], start: number, end: number): ElementContent[] {
  if (start === end) return [];
  return parts.flatMap(({ node, start: from, end: to, children }): ElementContent[] => {
    if (to <= start || end <= from) return [];
    if (start <= from && to <= end) return [node];
    if (node.type === 'text') return [{ ...node, value: node.value.slice(Math.max(start - from, 0), end - from) }];
    return node.type === 'element' && children ? [{ ...node, children: sliceParts(children, start, end) }] : [];
  });
}

function crossesFormatting(parts: readonly InlinePart[], start: number, end: number): boolean {
  return parts.some(part => {
    if (!part.children || part.end <= start || end <= part.start) return false;
    const takesStart = start <= part.start;
    const takesEnd = part.end <= end;
    if (takesStart !== takesEnd && (start < part.start || part.end < end)) return true;
    return crossesFormatting(part.children, start, end);
  });
}

function decorateInlines(nodes: ElementContent[], split: BotGroupMentionSegments): ElementContent[] {
  const stream = { text: '', barriers: [] as InlinePart[] };
  const parts = inlineParts(nodes, stream);
  if (!hasBotGroupMentionMarker(stream.text)) return nodes;
  const result: ElementContent[] = [];
  let cursor = 0;
  let start = 0;
  for (const segment of split(stream.text)) {
    const end = start + segment.text.length;
    if (segment.mention && !stream.barriers.some(part => part.start < end && start < part.end)) {
      const tone = crossesFormatting(parts, start, end) ? 'plain' : segment.tone ?? 'plain';
      result.push(...sliceParts(parts, cursor, start), {
        type: 'element',
        tagName: 'span',
        properties: {
          dataBotGroupMention: tone,
          dataBotGroupMentionMember: segment.memberId,
          className: MENTION_CLASSES[tone].split(' '),
        },
        children: sliceParts(parts, start, end),
      });
      cursor = end;
    }
    start = end;
  }
  if (cursor === 0) return nodes;
  return [...result, ...sliceParts(parts, cursor, stream.text.length)];
}

function decorateChildren(parent: Element, split: BotGroupMentionSegments): void {
  const result: ElementContent[] = [];
  let inlines: ElementContent[] = [];
  for (const child of parent.children) {
    if (child.type === 'text' || child.type === 'element' && (isBarrier(child) || FORMATTING.has(child.tagName))) {
      inlines.push(child);
    } else {
      result.push(...decorateInlines(inlines, split));
      inlines = [];
      if (child.type === 'element') decorateChildren(child, split);
      result.push(child);
    }
  }
  parent.children = [...result, ...decorateInlines(inlines, split)];
}

export const rehypeBotGroupMentions: Plugin<[BotGroupMentionSegments], Root> = split => tree => {
  for (const child of tree.children) {
    if (child.type === 'element' && !isBarrier(child)) decorateChildren(child, split);
  }
};
