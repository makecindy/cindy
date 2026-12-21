// @vitest-environment jsdom
import { EditorState, StateEffect } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, expect, it, vi } from 'vitest';

import { docSearchRangesField, setDocSearchRangesEffect } from '@/components/markdown/docSearchRanges';
import { markdownTableDecorationField } from '@/components/markdown/markdownTableLivePreview';

const doc = 'before\n\n| A | B |\n| --- | --- |\n| alpha | ready |\n\nafter';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function editCell(onChange?: (doc: string) => void) {
  const view = new EditorView({
    doc,
    parent: document.body,
    extensions: [
      docSearchRangesField,
      markdownTableDecorationField,
      EditorView.updateListener.of((update) => {
        if (update.docChanged) onChange?.(update.state.doc.toString());
      }),
    ],
  });
  const cell = view.dom.querySelector('td')!;
  cell.tabIndex = -1;
  cell.focus();
  cell.textContent = 'edited';
  cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
  return { view, cell };
}

function blurOnTableRemoval(view: EditorView, cell: HTMLTableCellElement) {
  const removeChild = view.contentDOM.removeChild.bind(view.contentDOM);
  vi.spyOn(view.contentDOM, 'removeChild').mockImplementation(<T extends Node>(child: T) => {
    if (child.contains(cell)) cell.blur();
    return removeChild(child);
  });
}

it('commits once when removing the focused table fires focusout during Enter', ({ onTestFinished }) => {
  vi.stubGlobal('electronAPI', { platform: 'darwin' });
  const { view, cell } = editCell();
  onTestFinished(() => view.destroy());
  const dispatch = vi.spyOn(view, 'dispatch');
  const focusOut = vi.fn();
  cell.addEventListener('focusout', focusOut);
  blurOnTableRemoval(view, cell);

  cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

  expect(focusOut).toHaveBeenCalledOnce();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(view.state.doc.toString()).toBe(doc.replace('alpha', 'edited'));
});

it('keeps blur commits on reused tables and ignores late focusout from replaced cells', ({ onTestFinished }) => {
  const { view, cell } = editCell();
  onTestFinished(() => view.destroy());
  const from = doc.indexOf('ready');
  view.dispatch({ effects: setDocSearchRangesEffect.of([{ from, to: from + 5, active: true }]) });
  expect(view.dom.querySelector('td')).toBe(cell);

  cell.blur();
  expect(view.state.doc.toString()).toBe(doc.replace('alpha', 'edited'));
  view.dispatch({ changes: { from: 0, insert: 'prefix\n' } });
  cell.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  expect(view.state.doc.toString()).toBe('prefix\n' + doc.replace('alpha', 'edited'));
});

it('writes the focused draft once when the entire editor is removed', () => {
  const writes: string[] = [];
  const { view, cell } = editCell((next) => writes.push(next));
  const remove = view.dom.remove.bind(view.dom);
  vi.spyOn(view.dom, 'remove').mockImplementation(() => {
    cell.blur();
    remove();
  });

  view.destroy();

  expect(writes).toEqual([doc.replace('alpha', 'edited')]);
  expect(view.state.doc.toString()).toBe(writes[0]);
});

it.for(['reset', 'remove field'])('discards the obsolete draft on %s', (mode, { onTestFinished }) => {
  const { view, cell } = editCell();
  onTestFinished(() => view.destroy());
  blurOnTableRemoval(view, cell);
  const focusOut = vi.fn();
  cell.addEventListener('focusout', focusOut);
  const dispatch = vi.spyOn(view, 'dispatch');
  if (mode === 'reset') {
    view.setState(EditorState.create({ doc, extensions: [markdownTableDecorationField] }));
    expect(dispatch).not.toHaveBeenCalled();
  } else {
    view.dispatch({ effects: StateEffect.reconfigure.of([]) });
    expect(dispatch).toHaveBeenCalledOnce();
  }
  expect(focusOut).toHaveBeenCalledOnce();
  expect(view.state.doc.toString()).toBe(doc);
});
