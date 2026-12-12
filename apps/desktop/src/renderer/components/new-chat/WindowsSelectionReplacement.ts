import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

interface WindowsSelectionReplacementOptions {
  enabled: boolean;
}

export function handleWindowsSelectedTextInput(view: EditorView, event: InputEvent): boolean {
  const { selection } = view.state;
  const isSupportedInput =
    event.inputType === 'insertText' ||
    (event.inputType === 'insertReplacementText' && !selection.empty);
  if (
    view.composing ||
    event.isComposing ||
    !event.cancelable ||
    !isSupportedInput ||
    event.data == null ||
    event.data.length === 0
  ) {
    return false;
  }

  event.preventDefault();
  const text = event.data;
  const { from, to } = selection;
  const insertText = () => view.state.tr.insertText(text, from, to).scrollIntoView();
  if (!view.someProp('handleTextInput', (handler) => handler(view, from, to, text, insertText))) {
    view.dispatch(insertText());
  }
  return true;
}

export function createWindowsSelectionReplacementPlugin(): Plugin {
  return new Plugin({
    props: {
      handleDOMEvents: {
        beforeinput: (view, event) => handleWindowsSelectedTextInput(view, event as InputEvent),
      },
    },
  });
}

export const WindowsSelectionReplacement = Extension.create<WindowsSelectionReplacementOptions>({
  name: 'windowsSelectionReplacement',

  addOptions() {
    return { enabled: false };
  },

  addProseMirrorPlugins() {
    return this.options.enabled ? [createWindowsSelectionReplacementPlugin()] : [];
  },
});
