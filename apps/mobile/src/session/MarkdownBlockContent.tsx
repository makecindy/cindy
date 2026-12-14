import { memo, type ReactNode } from 'react';
import type { MobileMarkdownBlock } from '@/session/messageMarkdown';

function shallowEqual(left: object, right: object): boolean {
  if (left === right) return true;
  const entries = Object.entries(left);
  return entries.length === Object.keys(right).length
    && entries.every(([key, value]) => Object.hasOwn(right, key)
      && Object.is(value, (right as Record<string, unknown>)[key]));
}

function sameBlock(left: MobileMarkdownBlock, right: MobileMarkdownBlock): boolean {
  if (left === right) return true;
  if (!('inlines' in left) || !('inlines' in right)) return false;
  const { inlines: leftInlines, ...leftFields } = left;
  const { inlines: rightInlines, ...rightFields } = right;
  return shallowEqual(leftFields, rightFields)
    && leftInlines.length === rightInlines.length
    && leftInlines.every((inline, index) => shallowEqual(inline, rightInlines[index]));
}

export const MarkdownBlockContent = memo(function MarkdownBlockContent({
  block,
  leadingGap = false,
  renderBlock,
}: {
  block: MobileMarkdownBlock;
  leadingGap?: boolean;
  renderBlock: (block: MobileMarkdownBlock, leadingGap: boolean) => ReactNode;
}) {
  return renderBlock(block, leadingGap);
}, (previous, next) => (
  previous.renderBlock === next.renderBlock
  && previous.leadingGap === next.leadingGap
  && sameBlock(previous.block, next.block)
));
