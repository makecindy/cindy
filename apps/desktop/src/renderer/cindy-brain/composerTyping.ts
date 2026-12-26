import type { EditorEvents } from '@tiptap/core';
import { ReplaceAroundStep, ReplaceStep } from '@tiptap/pm/transform';
import type { Editor } from '@tiptap/react';

export interface ComposerTyping {
  caretLeft(): number | null;
  listen(typed: () => void): () => void;
}

export function editorTyping(editor: Editor): ComposerTyping {
  return {
    caretLeft: () => {
      if (editor.isDestroyed || !editor.isFocused) return null;
      try {
        return editor.view.coordsAtPos(editor.state.selection.head).left;
      } catch {
        return null;
      }
    },
    listen: typed => {
      if (editor.isDestroyed) return () => {};
      const dom = editor.view.dom;
      const onTransaction = ({ transaction }: EditorEvents['transaction']) => {
        if (!transaction.docChanged || !editor.isFocused || editor.view.composing) return;
        // setContent marks both emitting and silent resets with preventUpdate.
        const replacesText = () => transaction.getMeta('preventUpdate') === undefined &&
          transaction.steps.some(step =>
            (step instanceof ReplaceStep || step instanceof ReplaceAroundStep) &&
            step.from < step.to && step.slice.content.firstChild?.textContent,
          );
        if (transaction.doc.content.size > transaction.before.content.size || replacesText()) typed();
      };
      const onCommit = (event: CompositionEvent) => { if (event.data) typed(); };
      editor.on('transaction', onTransaction);
      dom.addEventListener('compositionend', onCommit, true);
      return () => {
        editor.off('transaction', onTransaction);
        dom.removeEventListener('compositionend', onCommit, true);
      };
    },
  };
}

const MIRRORED = ['boxSizing', 'width', 'paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth', 'fontFamily',
  'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'textTransform', 'wordSpacing', 'tabSize'] as const;

export function fieldTyping(root: HTMLElement): ComposerTyping {
  let mirror: HTMLDivElement | null = null;
  let mark: HTMLSpanElement | null = null;
  let textNode: Text | null = null;
  let listenerCount = 0;
  const textareaCaretLeft = (field: HTMLTextAreaElement): number => {
    const style = getComputedStyle(field);
    mirror ??= document.createElement('div');
    mark ??= document.createElement('span');
    textNode ??= document.createTextNode('');
    for (const key of MIRRORED) mirror.style[key] = style[key];
    Object.assign(mirror.style, { position: 'fixed', top: '0', left: '0', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word' });
    if (!mark.parentNode) mirror.append(textNode, mark);
    textNode.data = field.value.slice(0, field.selectionEnd ?? field.value.length);
    if (!mirror.isConnected) document.body.append(mirror);
    mark.textContent = '​';
    const offset = mark.offsetLeft;
    return field.getBoundingClientRect().left + offset - field.scrollLeft;
  };
  const disposeMirror = () => {
    mirror?.remove();
    mirror = null;
    mark = null;
    textNode = null;
  };
  return {
    caretLeft: () => {
      const active = document.activeElement;
      if (!active || !root.contains(active)) return null;
      if (active instanceof HTMLTextAreaElement) return textareaCaretLeft(active);
      const selection = document.getSelection();
      if (!selection?.rangeCount) return null;
      const range = selection.getRangeAt(0);
      return (range.getClientRects()[0] ?? range.getBoundingClientRect()).left;
    },
    listen: typed => {
      listenerCount += 1;
      let active = true;
      const onInput = (event: Event) => {
        if (event instanceof InputEvent && event.inputType.startsWith('insert') && !event.isComposing) typed();
      };
      const onCommit = (event: CompositionEvent) => { if (event.data) typed(); };
      root.addEventListener('input', onInput, true);
      root.addEventListener('compositionend', onCommit, true);
      return () => {
        if (!active) return;
        active = false;
        root.removeEventListener('input', onInput, true);
        root.removeEventListener('compositionend', onCommit, true);
        listenerCount -= 1;
        if (!listenerCount) disposeMirror();
      };
    },
  };
}
