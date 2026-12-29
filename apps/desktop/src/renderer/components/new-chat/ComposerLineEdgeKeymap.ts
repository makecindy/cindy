import { Extension } from '@tiptap/core';
import type { ResolvedPos } from '@tiptap/pm/model';
import { Selection, TextSelection, type EditorState } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

export type CaretLineEdge = 'start' | 'end';

interface BlankLineGoalColumn {
  doc: EditorState['doc'];
  pos: number;
  left: number;
}

const blankLineGoalColumns = new WeakMap<EditorView, BlankLineGoalColumn>();

function lineRangeAt($pos: ResolvedPos): { start: number; end: number } | null {
  if (!$pos.parent.isTextblock) return null;
  const contentStart = $pos.start();
  let lineStart = contentStart;
  let lineEnd = $pos.end();
  let foundLineEnd = false;
  $pos.parent.forEach((child, offset) => {
    if (child.type.name !== 'hardBreak') return;
    const breakPos = contentStart + offset;
    if (breakPos < $pos.pos) {
      lineStart = breakPos + child.nodeSize;
    } else if (!foundLineEnd) {
      lineEnd = breakPos;
      foundLineEnd = true;
    }
  });
  return { start: lineStart, end: lineEnd };
}

export function caretLineEdgePosition(state: EditorState, edge: CaretLineEdge): number | null {
  const range = lineRangeAt(state.selection.$head);
  if (!range) return null;
  return edge === 'start' ? range.start : range.end;
}

function previousBlankLineTarget(state: EditorState): { start: number; target: number } | null {
  const { doc, selection } = state;
  const { $head } = selection;
  if ($head.parent.type.name !== 'paragraph') return null;

  const range = lineRangeAt($head);
  if (!range) return null;
  const { start } = range;
  if (start > $head.start()) {
    const target = start - 1;
    if (target !== $head.start() && doc.resolve(target).nodeBefore?.type.name !== 'hardBreak') {
      return null;
    }
    return { start, target };
  }

  const before = $head.before();
  const previous = doc.resolve(before).nodeBefore;
  if (previous?.type.name !== 'paragraph') return null;
  if (previous.content.size && previous.lastChild?.type.name !== 'hardBreak') return null;
  return { start, target: before - 1 };
}

function nextBlankLineTarget(state: EditorState): number | null {
  const { doc, selection } = state;
  const { $head } = selection;
  if ($head.parent.type.name !== 'paragraph') return null;

  if ($head.pos < $head.end()) {
    const nodeAfter = doc.resolve($head.pos).nodeAfter;
    if (nodeAfter?.type.name !== 'hardBreak') return null;
    const nextStart = $head.pos + nodeAfter.nodeSize;
    if (nextStart === $head.end() || doc.resolve(nextStart).nodeAfter?.type.name === 'hardBreak') {
      return nextStart;
    }
    return null;
  }

  const after = $head.after();
  const next = doc.resolve(after).nodeAfter;
  if (next?.type.name !== 'paragraph') return null;
  if (next.content.size && next.firstChild?.type.name !== 'hardBreak') return null;
  return after + 1;
}

function adjacentLineRange(state: EditorState, dir: -1 | 1): { start: number; end: number } | null {
  const { doc, selection } = state;
  const { $head } = selection;

  if (dir < 0) {
    const range = lineRangeAt($head);
    if (!range) return null;
    if (range.start > $head.start()) {
      const prevBreak = doc.resolve(range.start).nodeBefore;
      return prevBreak ? lineRangeAt(doc.resolve(range.start - prevBreak.nodeSize)) : null;
    }
    if ($head.depth === 0) return null;
    const prevSel = Selection.findFrom(doc.resolve($head.before()), -1, true);
    if (!(prevSel instanceof TextSelection)) return null;
    return lineRangeAt(prevSel.$head);
  }

  if ($head.pos < $head.end()) {
    const nodeAfter = doc.resolve($head.pos).nodeAfter;
    if (nodeAfter?.type.name !== 'hardBreak') return null;
    return lineRangeAt(doc.resolve($head.pos + nodeAfter.nodeSize));
  }
  if ($head.depth === 0) return null;
  const nextSel = Selection.findFrom(doc.resolve($head.after()), 1, true);
  if (!(nextSel instanceof TextSelection)) return null;
  return lineRangeAt(nextSel.$head);
}

function resolveGoalColumnPosition(
  view: EditorView,
  range: { start: number; end: number },
  dir: -1 | 1,
  goalLeft: number,
): number | null {
  if (range.start >= range.end) return null;
  const anchorPos = dir < 0 ? range.end : range.start;
  const anchorSide = dir < 0 ? -1 : 1;
  const anchorRect = view.coordsAtPos(anchorPos, anchorSide);
  if (anchorRect.bottom <= anchorRect.top) return null;

  const hit = view.posAtCoords({
    left: goalLeft,
    top: (anchorRect.top + anchorRect.bottom) / 2,
  });
  if (!hit) return null;
  return Math.max(range.start, Math.min(range.end, hit.pos));
}

function dispatchBlankLineSelection(view: EditorView, event: KeyboardEvent, target: number): void {
  event.preventDefault();
  view.dispatch(
    view.state.tr
      .setSelection(TextSelection.create(view.state.doc, target))
      .setMeta('addToHistory', false)
      .scrollIntoView(),
  );
}

export function moveToPreviousBlankLine(view: EditorView, event: KeyboardEvent): boolean {
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
    blankLineGoalColumns.delete(view);
    return false;
  }
  if (
    event.defaultPrevented || event.isComposing || view.composing ||
    event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !view.editable
  ) {
    blankLineGoalColumns.delete(view);
    return false;
  }

  const { state } = view;
  const { doc, selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) {
    blankLineGoalColumns.delete(view);
    return false;
  }
  const { $head } = selection;
  const savedGoal = blankLineGoalColumns.get(view);
  const activeGoal = savedGoal && savedGoal.doc === doc && savedGoal.pos === $head.pos ? savedGoal : null;
  if (savedGoal && !activeGoal) {
    blankLineGoalColumns.delete(view);
  }

  if (event.key === 'ArrowUp') {
    const blankTarget = previousBlankLineTarget(state);
    if (blankTarget) {
      let goalLeft = activeGoal?.left ?? null;
      if ($head.pos !== blankTarget.start) {
        const first = view.coordsAtPos(blankTarget.start, 1);
        const caret = view.coordsAtPos($head.pos, 1);
        if (caret.top >= first.bottom || caret.bottom <= first.top) {
          blankLineGoalColumns.delete(view);
          return false;
        }
        if (goalLeft === null && caret.bottom > caret.top) {
          goalLeft = caret.left;
        }
      }
      dispatchBlankLineSelection(view, event, blankTarget.target);
      if (goalLeft !== null) {
        blankLineGoalColumns.set(view, { doc, pos: blankTarget.target, left: goalLeft });
      } else {
        blankLineGoalColumns.delete(view);
      }
      return true;
    }

    if (!activeGoal) return false;
    const prevRange = adjacentLineRange(state, -1);
    const target = prevRange ? resolveGoalColumnPosition(view, prevRange, -1, activeGoal.left) : null;
    blankLineGoalColumns.delete(view);
    if (target === null) return false;
    dispatchBlankLineSelection(view, event, target);
    return true;
  }

  if (!activeGoal) return false;
  const nextBlank = nextBlankLineTarget(state);
  if (nextBlank !== null) {
    dispatchBlankLineSelection(view, event, nextBlank);
    blankLineGoalColumns.set(view, { doc, pos: nextBlank, left: activeGoal.left });
    return true;
  }

  const nextRange = adjacentLineRange(state, 1);
  const target = nextRange ? resolveGoalColumnPosition(view, nextRange, 1, activeGoal.left) : null;
  blankLineGoalColumns.delete(view);
  if (target === null) return false;
  dispatchBlankLineSelection(view, event, target);
  return true;
}

export interface ComposerLineEdgeKeymapOptions {
  enabled: boolean;
}

export const ComposerLineEdgeKeymap = Extension.create<ComposerLineEdgeKeymapOptions>({
  name: 'composerLineEdgeKeymap',
  priority: 1000,

  addOptions() {
    return { enabled: false };
  },

  addKeyboardShortcuts(): Record<string, () => boolean> {
    if (!this.options.enabled) return {};
    const moveTo = (edge: CaretLineEdge) => () => {
      const { state, view } = this.editor;
      const position = caretLineEdgePosition(state, edge);
      if (position === null) return false;
      view.dispatch(
        state.tr.setSelection(TextSelection.create(state.doc, position)).scrollIntoView(),
      );
      return true;
    };
    return {
      'Ctrl-a': moveTo('start'),
      'Ctrl-e': moveTo('end'),
    };
  },
});
