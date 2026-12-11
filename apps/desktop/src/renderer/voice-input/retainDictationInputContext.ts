import type { Editor } from '@tiptap/core';

type EditContextHost = HTMLElement & { editContext?: EventTarget | null };
type EditContextWindow = Window & { EditContext?: new () => EventTarget };

export function retainDictationInputContext(editor: Editor): (() => void) | undefined {
  const view = editor.view;
  const host: EditContextHost = view.dom;
  const doc = host.ownerDocument;
  const EditContext = (doc.defaultView as EditContextWindow | null)?.EditContext;
  if (!EditContext || !('editContext' in host) || host.editContext || view.composing) return;
  const focusFromBody = doc.activeElement === doc.body && doc.hasFocus();
  if (doc.activeElement !== host && !focusFromBody) return;

  const context = new EditContext();
  const previousReadOnly = host.ariaReadOnly;
  host.editContext = context;
  host.ariaReadOnly = 'true';
  if (focusFromBody) host.focus({ preventScroll: true });

  return () => {
    if (host.editContext === context) host.editContext = null;
    if (host.ariaReadOnly === 'true') host.ariaReadOnly = previousReadOnly;
  };
}
