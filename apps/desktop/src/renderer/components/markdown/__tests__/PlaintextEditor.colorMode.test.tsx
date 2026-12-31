// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

import { PlaintextEditor } from '../PlaintextEditor';

describe('PlaintextEditor reading background', () => {
  afterEach(cleanup);

  it.each([undefined, 'markdown', 'typescript'])('keeps edits undoable and the selection when the background turns dark (%s)', (language) => {
    const editor = (colorMode: 'light' | 'dark') => (
      <PlaintextEditor initialValue="hello" language={language} colorMode={colorMode} />
    );
    const { container, rerender } = render(editor('light'));
    const view = () => EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
    view().dispatch({ changes: { from: 5, insert: ' world' }, selection: { anchor: 2, head: 8 } });
    expect(view().state.facet(EditorView.darkTheme)).toBe(false);

    rerender(editor('dark'));

    expect(view().state.facet(EditorView.darkTheme)).toBe(true);
    expect(view().state.selection.main).toMatchObject({ anchor: 2, head: 8 });
    expect(undo(view())).toBe(true);
    expect(view().state.doc.toString()).toBe('hello');
  });
});
