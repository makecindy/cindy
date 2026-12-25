import type { EditorView } from '@tiptap/pm/view';
import type { ResolvedPos } from '@tiptap/pm/model';
import { hasUserVisibleText } from '../../shared/visibleText';

export type ListContinuation =
  | { action: 'continue'; insert: string }
  | { action: 'exit' };

export interface ListPrefixMatch {
  prefixLength: number;
  nextPrefix: string;
}

const CHECKBOX_RE = /^(\s*)([-+*])(\s+)\[[ xX]\](\s+|$)/;
const BULLET_RE = /^(\s*)([-+*•])(\s+)/;
const ORDERED_RE = /^(\s*)(\d{1,9})([.)])(\s+)/;
const ORDERED_CJK_RE = /^(\s*)(\d{1,2})(、)(\s*)/;
const QUOTE_RE = /^(\s*)(>)(\s+)/;

export function matchListPrefix(line: string): ListPrefixMatch | null {
  let m = line.match(CHECKBOX_RE);
  if (m) {
    return {
      prefixLength: m[0].length,
      nextPrefix: `${m[1]}${m[2]}${m[3]}[ ]${m[4] || ' '}`,
    };
  }
  m = line.match(BULLET_RE);
  if (m) return { prefixLength: m[0].length, nextPrefix: m[0] };
  m = line.match(ORDERED_RE);
  if (m) {
    return {
      prefixLength: m[0].length,
      nextPrefix: `${m[1]}${Number(m[2]) + 1}${m[3]}${m[4]}`,
    };
  }
  m = line.match(ORDERED_CJK_RE);
  if (m) {
    return {
      prefixLength: m[0].length,
      nextPrefix: `${m[1]}${Number(m[2]) + 1}${m[3]}${m[4]}`,
    };
  }
  m = line.match(QUOTE_RE);
  if (m) return { prefixLength: m[0].length, nextPrefix: m[0] };
  return null;
}

export function computeListContinuation(
  lineBeforeCaret: string,
  lineAfterCaret = '',
): ListContinuation | null {
  const match = matchListPrefix(lineBeforeCaret);
  if (!match) return null;
  const rest = lineBeforeCaret.slice(match.prefixLength);
  if (!hasUserVisibleText(rest) && !hasUserVisibleText(lineAfterCaret)) return { action: 'exit' };
  return { action: 'continue', insert: match.nextPrefix };
}

function scanCaretLine($from: ResolvedPos): {
  lineText: string;
  lineStartOffset: number;
  lineAfter: string;
} {
  let lineText = '';
  let lineStartOffset = 0;
  $from.parent.nodesBetween(0, $from.parentOffset, (node, pos) => {
    if (node.type.name === 'hardBreak') {
      lineText = '';
      lineStartOffset = pos + node.nodeSize;
    } else if (node.isText) {
      lineText += (node.text ?? '').slice(0, $from.parentOffset - pos);
    } else {
      lineText += '\uFFFC';
    }
    return false;
  });
  let lineAfter = '';
  let stopped = false;
  $from.parent.nodesBetween($from.parentOffset, $from.parent.content.size, (node, pos) => {
    if (stopped) return false;
    if (node.type.name === 'hardBreak') {
      stopped = true;
      return false;
    }
    if (node.isText) {
      lineAfter += (node.text ?? '').slice(Math.max(0, $from.parentOffset - pos));
    } else {
      lineAfter += '\uFFFC';
    }
    return false;
  });
  return { lineText, lineStartOffset, lineAfter };
}

export function applyListContinuation(view: EditorView): boolean {
  const { state } = view;
  if (!state.selection.empty) return false;
  const $from = state.selection.$from;
  if (!$from.parent.isTextblock) return false;

  const { lineText, lineStartOffset, lineAfter } = scanCaretLine($from);
  const continuation = computeListContinuation(lineText, lineAfter);
  if (!continuation) return false;

  if (continuation.action === 'exit') {
    const lineStartAbs = $from.start() + lineStartOffset;
    view.dispatch(state.tr.delete(lineStartAbs, $from.pos).scrollIntoView());
    return true;
  }

  if (QUOTE_RE.test(lineText) && $from.depth === 1 && $from.parent.type.name === 'paragraph') {
    const tr = state.tr.split($from.pos);
    tr.insertText(continuation.insert);
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  const hardBreak = state.schema.nodes.hardBreak;
  if (!hardBreak) return false;
  const tr = state.tr.replaceSelectionWith(hardBreak.create(), false);
  tr.insertText(continuation.insert);
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function applyListBackspace(view: EditorView): boolean {
  const { state } = view;
  if (!state.selection.empty) return false;
  const $from = state.selection.$from;
  if (!$from.parent.isTextblock) return false;

  const after = $from.nodeAfter;
  if (after && after.type.name !== 'hardBreak') return false;

  const { lineText, lineStartOffset } = scanCaretLine($from);
  if (computeListContinuation(lineText)?.action !== 'exit') return false;

  const lineStartAbs = $from.start() + lineStartOffset;
  view.dispatch(state.tr.delete(lineStartAbs, $from.pos).scrollIntoView());
  return true;
}
