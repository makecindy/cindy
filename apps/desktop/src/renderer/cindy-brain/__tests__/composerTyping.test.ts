// @vitest-environment jsdom

import type { Editor } from '@tiptap/core';
import { describe, expect, it, vi } from 'vitest';
import { editorTyping } from '../composerTyping';

describe('editorTyping', () => {
  it('ignores caret layout errors when the editor has no DOM layout', () => {
    const editor = {
      isDestroyed: false,
      isFocused: true,
      state: { selection: { head: 0 } },
      view: { coordsAtPos: vi.fn(() => { throw new TypeError('layout unavailable'); }) },
    } as unknown as Editor;

    expect(editorTyping(editor).caretLeft()).toBeNull();
  });
});
