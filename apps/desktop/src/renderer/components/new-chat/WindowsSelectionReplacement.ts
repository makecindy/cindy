import { Extension } from '@tiptap/core';
import { Plugin, TextSelection } from '@tiptap/pm/state';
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

function observeNativeLineNavigation(view: EditorView) {
  const editor = view.dom;
  const owner = editor.ownerDocument;
  const lifetime = new AbortController();
  let pendingKey: 'Home' | 'End' | undefined;

  function clear() {
    pendingKey = undefined;
    owner.removeEventListener('selectionchange', syncCaret, true);
  }

  function syncCaret() {
    if (!pendingKey || view.composing || !view.hasFocus()) return;
    const native = owner.getSelection();
    if (!native?.isCollapsed || !native.focusNode || !editor.contains(native.focusNode)) return;
    const pos = view.posAtDOM(native.focusNode, native.focusOffset);
    if (pos < 0 || !view.state.doc.resolve(pos).parent.inlineContent) return;
    const selection = TextSelection.create(view.state.doc, pos);
    if (selection.eq(view.state.selection)) return;
    clear();
    view.dispatch(view.state.tr.setSelection(selection));
  }

  function finishPreviousNavigation(event: KeyboardEvent) {
    if (!event.isComposing) syncCaret();
    clear();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (
      (event.key === 'Home' || event.key === 'End') &&
      !event.defaultPrevented &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.isComposing &&
      !view.composing
    ) {
      pendingKey = event.key;
      owner.addEventListener('selectionchange', syncCaret, true);
    }
  }

  function onKeyUp(event: KeyboardEvent) {
    if (event.key !== pendingKey) return;
    syncCaret();
    clear();
  }

  const options = { signal: lifetime.signal };
  editor.addEventListener('keydown', finishPreviousNavigation, { ...options, capture: true });
  editor.addEventListener('keydown', onKeyDown, options);
  editor.addEventListener('keyup', onKeyUp, options);
  editor.addEventListener(
    'beforeinput',
    (event) => {
      if (!event.isComposing) syncCaret();
    },
    { ...options, capture: true },
  );
  editor.addEventListener('blur', clear, options);
  editor.addEventListener('pointerdown', clear, options);
  editor.addEventListener('compositionstart', clear, options);
  return {
    destroy() {
      clear();
      lifetime.abort();
    },
  };
}

export function createWindowsSelectionReplacementPlugin(): Plugin {
  return new Plugin({
    view: observeNativeLineNavigation,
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
