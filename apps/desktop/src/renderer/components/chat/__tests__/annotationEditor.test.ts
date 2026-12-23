// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import type { AnnotationMark } from '@cindy/maker-shared/image-annotation-marks';
import {
  AnnotationEditor,
  DEFAULT_ANNOTATION_PREFERENCE,
  annotationTargetKind,
  annotationTargetStyle,
  type AnnotationTool,
  type AnnotationToolPreference,
  type PointerReach,
} from '../annotationEditor';

const SIZE = { width: 2000, height: 1000 };
const REACH: PointerReach = { tolerance: 7, handle: 9, slop: 3, minMiddleHandleEdge: 48 };

function editorWith(
  tool: AnnotationTool,
  marks: readonly AnnotationMark[] = [],
  onPreferenceChange?: (preference: AnnotationToolPreference) => void,
) {
  const editor = new AnnotationEditor(
    marks,
    { ...DEFAULT_ANNOTATION_PREFERENCE, tool },
    onPreferenceChange,
  );
  editor.setImageSize(SIZE);
  return editor;
}

const press = (editor: AnnotationEditor, x: number, y: number, shift = false, canPan = false) =>
  editor.press({ x, y }, REACH, { shift, canPan });

function drag(
  editor: AnnotationEditor,
  from: [number, number],
  to: [number, number],
  shift = false,
) {
  press(editor, from[0], from[1], shift);
  editor.drag({ x: (from[0] + to[0]) / 2, y: (from[1] + to[1]) / 2 }, shift);
  editor.drag({ x: to[0], y: to[1] }, shift);
  editor.release();
}

function tap(editor: AnnotationEditor, x: number, y: number) {
  press(editor, x, y);
  editor.release();
}

describe('drawing', () => {
  it('draws a rectangle, keeps it selected and ignores a stray click', () => {
    const editor = editorWith('rect');
    tap(editor, 200, 200);
    expect(editor.marks).toEqual([]);

    drag(editor, [200, 100], [600, 400]);
    expect(editor.marks).toEqual([
      { kind: 'rect', points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.4 }] },
    ]);
    expect(editor.getState().selected).toBe(0);
  });

  it('locks lines to horizontal, vertical and 45 degrees while Shift is held', () => {
    const ends = (to: [number, number]) => {
      const editor = editorWith('line');
      drag(editor, [1000, 500], to, true);
      const [from, end] = editor.marks[0]!.points;
      return [
        Math.round((end!.x - from!.x) * SIZE.width),
        Math.round((end!.y - from!.y) * SIZE.height),
      ];
    };
    expect(ends([1400, 520])[1]).toBe(0);
    expect(ends([1015, 900])[0]).toBe(0);
    const [dx, dy] = ends([1300, 760]);
    expect(Math.abs(dx! - dy!)).toBeLessThanOrEqual(1);
    expect(dx).toBeGreaterThan(200);
  });

  it('turns a rectangle into a square when Shift is pressed without moving the pointer', () => {
    const editor = editorWith('rect');
    press(editor, 200, 200);
    editor.drag({ x: 600, y: 300 }, false);
    editor.refreshConstraint(true);
    editor.release();
    const [from, to] = editor.marks[0]!.points;
    expect((to!.x - from!.x) * SIZE.width).toBeCloseTo((to!.y - from!.y) * SIZE.height, 0);
  });

  it('numbers steps automatically and continues after the highest remaining one', () => {
    const editor = editorWith('step');
    tap(editor, 200, 200);
    tap(editor, 600, 200);
    tap(editor, 1000, 200);
    expect(editor.marks.map((mark) => mark.step)).toEqual([1, 2, 3]);

    tap(editor, 600, 200);
    editor.deleteSelected();
    tap(editor, 1400, 200);
    expect(editor.marks.map((mark) => mark.step)).toEqual([1, 3, 4]);
  });

  it('closes a polygon on its first corner and drops one with too few corners', () => {
    const editor = editorWith('polygon');
    tap(editor, 200, 200);
    tap(editor, 800, 200);
    expect(editor.finishPolygon()).toBe(true);
    expect(editor.marks).toEqual([]);

    tap(editor, 200, 200);
    tap(editor, 800, 200);
    tap(editor, 800, 700);
    tap(editor, 203, 202);
    expect(editor.marks).toHaveLength(1);
    expect(editor.marks[0]).toMatchObject({ kind: 'polygon' });
    expect(editor.marks[0]!.points).toHaveLength(3);
  });

  it('undoes one polygon corner at a time before the shape is finished', () => {
    const editor = editorWith('polygon');
    tap(editor, 200, 200);
    tap(editor, 800, 200);
    tap(editor, 800, 700);
    editor.undo();
    expect(editor.getState().polygon?.vertices).toBe(2);
    editor.undo();
    editor.undo();
    expect(editor.getState().polygon).toBeNull();
    expect(editor.marks).toEqual([]);
  });

  it('keeps labels inside the image and discards empty ones', () => {
    const editor = editorWith('text');
    tap(editor, 1990, 990);
    editor.changeText('靠近右下角的一段说明');
    editor.commitText();
    const [mark] = editor.marks;
    expect(mark!.points[0]!.x).toBeLessThan(0.95);
    expect(mark!.points[0]!.y).toBeLessThan(0.99);

    editor.escape();
    tap(editor, 400, 400);
    editor.changeText('   ');
    editor.commitText();
    expect(editor.marks).toHaveLength(1);
  });
});

describe('editing one mark', () => {
  const rect: AnnotationMark = { kind: 'rect', points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.4 }] };
  const arrow: AnnotationMark = { kind: 'arrow', points: [{ x: 0.6, y: 0.8 }, { x: 0.9, y: 0.2 }] };

  it('moves only the picked mark and reverts it with one undo', () => {
    const editor = editorWith('select', [rect, arrow]);
    drag(editor, [200, 250], [300, 350]);
    expect(editor.marks[0]!.points).toEqual([{ x: 0.15, y: 0.2 }, { x: 0.35, y: 0.5 }]);
    expect(editor.marks[1]).toBe(arrow);
    editor.undo();
    expect(editor.marks).toEqual([rect, arrow]);
    editor.redo();
    expect(editor.marks[0]!.points[0]).toEqual({ x: 0.15, y: 0.2 });
  });

  it('resizes from a corner handle', () => {
    const editor = editorWith('select', [rect]);
    tap(editor, 200, 250);
    drag(editor, [600, 400], [800, 600]);
    expect(editor.marks[0]!.points).toEqual([{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.6 }]);
  });

  it('recolors, thickens, fills and deletes just the selected mark', () => {
    const editor = editorWith('select', [rect, arrow]);
    tap(editor, 200, 250);
    editor.setStyle({ ink: 'blue' });
    editor.setStyle({ size: 2 });
    editor.setStyle({ filled: true });
    expect(editor.marks).toEqual([{ ...rect, ink: 'blue', size: 2, filled: true }, arrow]);
    expect(annotationTargetStyle(editor.getState())).toEqual({
      ink: 'blue',
      size: 2,
      filled: true,
    });
    editor.deleteSelected();
    expect(editor.marks).toEqual([arrow]);
  });

  it('collapses a burst of arrow-key nudges into one undo step', () => {
    const editor = editorWith('select', [rect]);
    tap(editor, 200, 250);
    for (let i = 0; i < 5; i++) editor.nudge(2, 0);
    expect(editor.marks[0]!.points[0]!.x).toBeCloseTo(0.105, 4);
    editor.undo();
    expect(editor.marks).toEqual([rect]);
  });

  it('starts a new shape when dragging across an existing outline with a drawing tool', () => {
    const editor = editorWith('rect', [rect]);
    drag(editor, [600, 300], [900, 700]);
    expect(editor.marks).toHaveLength(2);
    expect(editor.marks[0]).toBe(rect);
  });

  it('reopens a label for editing and removes it when the text is emptied', () => {
    const editor = editorWith('text');
    tap(editor, 400, 400);
    editor.changeText('旧说明');
    editor.commitText();
    editor.editSelectedText();
    editor.changeText('新说明');
    editor.commitText();
    expect(editor.marks.map((mark) => mark.text)).toEqual(['新说明']);
    editor.editSelectedText();
    editor.changeText('');
    editor.commitText();
    expect(editor.marks).toEqual([]);
    editor.undo();
    expect(editor.marks.map((mark) => mark.text)).toEqual(['新说明']);
  });

  it('pans instead of drawing when the select tool presses empty space on a zoomed image', () => {
    const editor = editorWith('select', [rect]);
    expect(press(editor, 1500, 500, false, true)).toBe('pan');
    expect(press(editor, 1500, 500, false, false)).toBe('ignored');
  });
});

describe('sending only the annotated area', () => {
  it('follows new marks until its edges are dragged by hand', () => {
    const editor = editorWith('rect');
    drag(editor, [900, 400], [1000, 500]);
    editor.toggleCrop();
    const fitted = editor.marks[1]!;
    expect(fitted).toMatchObject({ kind: 'crop', fitted: true });

    drag(editor, [300, 200], [400, 300]);
    const grown = editor.marks[2]!;
    expect(grown.kind).toBe('crop');
    expect(grown.points[0]!.x).toBeLessThan(fitted.points[0]!.x);

    const [topLeft] = grown.points;
    editor.escape();
    drag(
      editor,
      [topLeft!.x * SIZE.width, topLeft!.y * SIZE.height],
      [topLeft!.x * SIZE.width - 40, topLeft!.y * SIZE.height - 30],
    );
    const adjusted = editor.marks[2]!;
    expect(adjusted.fitted).toBeUndefined();
    drag(editor, [1700, 800], [1800, 900]);
    expect(editor.marks[3]).toEqual(adjusted);
  });

  it('disappears together with the last mark', () => {
    const editor = editorWith('rect');
    drag(editor, [900, 400], [1000, 500]);
    editor.toggleCrop();
    editor.deleteSelected();
    expect(editor.marks).toEqual([]);
    editor.undo();
    expect(editor.marks.map((mark) => mark.kind)).toEqual(['rect', 'crop']);
  });
});

describe('visibility, preferences and unsaved work', () => {
  it('peeks while the key is held and toggles on a short press', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const editor = editorWith('rect');
      drag(editor, [200, 100], [600, 400]);
      editor.startPeek();
      expect(editor.getState().hidden).toBe(true);
      clock.mockReturnValue(800);
      editor.endPeek(300);
      expect(editor.getState().hidden).toBe(false);

      editor.startPeek();
      clock.mockReturnValue(900);
      editor.endPeek(300);
      expect(editor.getState().hidden).toBe(true);
      expect(editor.marks).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('shows the marks again as soon as something is drawn or undone', () => {
    const editor = editorWith('rect');
    drag(editor, [200, 100], [600, 400]);
    editor.toggleHidden();
    drag(editor, [900, 100], [1200, 400]);
    expect(editor.getState().hidden).toBe(false);
    editor.toggleHidden();
    editor.undo();
    expect(editor.getState().hidden).toBe(false);
    expect(editor.marks).toHaveLength(1);
  });

  it('remembers the tool and style that were last chosen', () => {
    const remember = vi.fn();
    const editor = editorWith('pen', [], remember);
    editor.setTool('ellipse');
    editor.setStyle({ ink: 'green' });
    editor.setStyle({ filled: true });
    expect(remember).toHaveBeenLastCalledWith({
      tool: 'ellipse',
      ink: 'green',
      size: 1,
      filled: true,
    });
  });

  it('counts half-finished work as unsaved, but not a mark that was drawn and undone', () => {
    const editor = editorWith('rect');
    drag(editor, [200, 100], [600, 400]);
    expect(editor.hasChanges()).toBe(true);
    editor.undo();
    expect(editor.hasChanges()).toBe(false);

    editor.setTool('polygon');
    tap(editor, 200, 200);
    expect(editor.hasChanges()).toBe(true);
    editor.escape();
    expect(editor.hasChanges()).toBe(false);

    editor.setTool('text');
    tap(editor, 300, 300);
    expect(editor.hasChanges()).toBe(false);
    editor.changeText('还没写完');
    expect(editor.hasChanges()).toBe(true);
  });

  it('leaves the current step first when Escape is pressed, then the selection, then the editor', () => {
    const editor = editorWith('text');
    tap(editor, 400, 400);
    editor.changeText('说明');
    expect(editor.escape()).toBe(true);
    expect(editor.marks.map((mark) => mark.text)).toEqual(['说明']);
    expect(annotationTargetKind(editor.getState())).toBe('text');
    expect(editor.escape()).toBe(true);
    expect(editor.getState().selected).toBeNull();
    expect(editor.escape()).toBe(false);
  });

  it('clears everything in one undoable step', () => {
    const editor = editorWith('rect');
    drag(editor, [200, 100], [600, 400]);
    drag(editor, [900, 100], [1200, 400]);
    editor.clear();
    expect(editor.marks).toEqual([]);
    editor.undo();
    expect(editor.marks).toHaveLength(2);
  });
});
