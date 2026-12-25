import type { DiffLine, FileDiff, Hunk } from '@/lib/gitReview.types';
import type { ReviewAnchor } from '../ReviewComments';

export type Side = ReviewAnchor['side'];

function endpoint(root: HTMLElement, hunk: Hunk, node: Node, offset: number, side: Side) {
  const element = node instanceof Element ? node : node.parentElement;
  const code = element?.closest<HTMLElement>('[data-review-code]');
  if (!code || !root.contains(code) || (code.dataset.side && code.dataset.side !== side)) return;
  if (code.closest<HTMLElement>('[data-review-hunk]')?.dataset.reviewHunk !== String(hunk.index)) return;
  const prefix = document.createRange();
  prefix.selectNodeContents(code);
  prefix.setEnd(node, offset);
  return { index: Number(code.dataset.reviewCode), offset: prefix.toString().length };
}

export function commentAnchor(diff: FileDiff, hunk: Hunk, line: DiffLine, side: Side, root: HTMLElement): ReviewAnchor | null {
  const number = (entry: DiffLine) => side === 'old' ? entry.oldLineNumber : entry.newLineNumber;
  const path = side === 'old' ? diff.oldPath ?? diff.path : diff.path;
  const at = number(line);
  if (at == null) return null;
  const single = { path, side, start: at, end: at, code: line.content };
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return single;
  const range = selection.getRangeAt(0);
  const first = endpoint(root, hunk, range.startContainer, range.startOffset, side);
  const last = endpoint(root, hunk, range.endContainer, range.endOffset, side);
  if (!first || !last || line.index < first.index || line.index > last.index) return single;
  const lines = hunk.lines.filter(entry => entry.index >= first.index && entry.index <= last.index && number(entry) != null);
  if (lines[0]?.index !== first.index || lines.at(-1)?.index !== last.index) return single;
  if (first.index !== last.index && !last.offset) lines.pop();
  if (lines.length > 1 && first.offset === lines[0].content.length) lines.shift();
  const code = lines.map(entry => entry.content.slice(
    entry.index === first.index ? first.offset : 0,
    entry.index === last.index ? last.offset : undefined,
  )).join('\n');
  return { path, side, start: number(lines[0])!, end: number(lines[lines.length - 1])!, code };
}
