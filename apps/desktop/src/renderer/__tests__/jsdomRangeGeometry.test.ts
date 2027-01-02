// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installJsdomRangeGeometry } from '../../test/vitest/jsdom-range-geometry-setup';

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('jsdom Range geometry setup', () => {
  it('handles TipTap focus scrollIntoView when its requestAnimationFrame fires before destroy', () => {
    const queuedFrames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      queuedFrames.push(callback);
      return queuedFrames.length;
    });
    const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});

    const mount = document.createElement('div');
    document.body.append(mount);
    const editor = new Editor({
      element: mount,
      extensions: [Document, Paragraph, Text],
      content: '<p>Existing draft for task B</p>',
    });
    editors.push(editor);

    editor.commands.focus('end');
    expect(queuedFrames.length).toBeGreaterThan(0);

    expect(() => {
      for (const frame of queuedFrames.splice(0)) frame(16);
    }).not.toThrow();
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('installs configurable empty Range geometry defaults without overriding existing methods', () => {
    const range = document.createRange();
    const rects = range.getClientRects();
    expect(rects).toHaveLength(0);
    expect(rects.item(0)).toBeNull();
    expect(Array.from(rects)).toEqual([]);

    const bounds = range.getBoundingClientRect();
    expect({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      top: bounds.top,
      right: bounds.right,
      bottom: bounds.bottom,
      left: bounds.left,
    }).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    });

    const customRect = new DOMRect(10, 20, 30, 40);
    const spy = vi
      .spyOn(Range.prototype, 'getClientRects')
      .mockReturnValue(Object.assign([customRect], { item: (i: number) => (i === 0 ? customRect : null) }) as unknown as DOMRectList);
    expect(range.getClientRects()[0]).toBe(customRect);
    spy.mockRestore();
    expect(range.getClientRects()).toHaveLength(0);

    const existingRects = () => Object.assign([customRect], { item: () => customRect }) as unknown as DOMRectList;
    const existingBounds = () => customRect;
    const target: Partial<Pick<Range, 'getClientRects' | 'getBoundingClientRect'>> = {
      getClientRects: existingRects,
      getBoundingClientRect: existingBounds,
    };
    installJsdomRangeGeometry(target);
    expect(target.getClientRects).toBe(existingRects);
    expect(target.getBoundingClientRect).toBe(existingBounds);
    expect(() => installJsdomRangeGeometry(undefined)).not.toThrow();
  });
});
