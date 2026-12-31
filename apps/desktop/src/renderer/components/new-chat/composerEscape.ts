import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';

const unconsumedEscapes = new WeakSet<KeyboardEvent>();

export function takeUnconsumedComposerEscape(event: KeyboardEvent): boolean {
  return unconsumedEscapes.delete(event);
}

export const ComposerEscapePassthrough = Extension.create({
  name: 'composerEscapePassthrough',
  priority: -1000,
  addProseMirrorPlugins() {
    return [new Plugin({
      props: {
        handleKeyDown(view, event) {
          if (event.key === 'Escape' && !event.defaultPrevented && !view.composing) {
            unconsumedEscapes.add(event);
          }
          return false;
        },
      },
    })];
  },
});
