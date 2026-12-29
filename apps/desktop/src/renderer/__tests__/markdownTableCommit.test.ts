// @vitest-environment jsdom
import { history, undo } from '@codemirror/commands';
import { EditorState, StateEffect } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

describe('column resize safety', () => {
  function mountTable(initialDoc: string) {
    return new EditorView({
      doc: initialDoc,
      parent: document.body,
      extensions: [history(), docSearchRangesField, markdownTableDecorationField],
    });
  }

  function dragFirstColumn(view: EditorView, deltaX: number) {
    const handle = view.dom.querySelector<HTMLElement>('.cm-md-table-resize-handle')!;
    handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100 }));
    document.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 100 + deltaX }));
    document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 100 + deltaX }));
  }

  it('commits shortened cell edit and column width in one transaction without swallowing following text, and single undo restores original', ({ onTestFinished }) => {
    const initial = 'before\n\n| Name | Status |\n| --- | --- |\n| very-long-cell-value | ready |\n\nafter paragraph must stay';
    const view = mountTable(initial);
    onTestFinished(() => view.destroy());

    const cell = view.dom.querySelector<HTMLTableCellElement>('td')!;
    cell.tabIndex = -1;
    cell.focus();
    cell.textContent = 'x';
    cell.dispatchEvent(new InputEvent('input', { bubbles: true }));

    dragFirstColumn(view, 60);

    const updated = view.state.doc.toString();
    expect(updated).toContain('| x ');
    expect(updated).toMatch(/\|\n\nafter paragraph must stay$/);

    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(initial);
  });

  it('commits lengthened cell edit and column width without leaving trailing duplicate fragments', ({ onTestFinished }) => {
    const initial = 'before\n\n| Name | Status |\n| --- | --- |\n| a | ready |\n\nafter paragraph must stay';
    const view = mountTable(initial);
    onTestFinished(() => view.destroy());

    const cell = view.dom.querySelector<HTMLTableCellElement>('td')!;
    cell.tabIndex = -1;
    cell.focus();
    cell.textContent = 'a-much-longer-edited-value';
    cell.dispatchEvent(new InputEvent('input', { bubbles: true }));

    dragFirstColumn(view, 80);

    const updated = view.state.doc.toString();
    expect(updated).toContain('a-much-longer-edited-value');
    expect(updated.match(/ready/g) ?? []).toHaveLength(1);
    expect(updated).toMatch(/\|\n\nafter paragraph must stay$/);
  });

  it('resizes a column cleanly when no cell text was edited', ({ onTestFinished }) => {
    const initial = 'before\n\n| Name | Status |\n| --- | --- |\n| alpha | ready |\n\nafter';
    const view = mountTable(initial);
    onTestFinished(() => view.destroy());

    dragFirstColumn(view, 80);

    const updated = view.state.doc.toString();
    expect(updated).not.toBe(initial);
    expect(updated).toContain('alpha');
    expect(updated).toMatch(/\|\n\nafter$/);
  });

  it('abandons resize when the document changes during drag and preserves unblurred cell text if the table stays mounted', ({ onTestFinished }) => {
    const initial = 'before\n\n| Name | Status |\n| --- | --- |\n| alpha | ready |\n\nafter';
    const view = mountTable(initial);
    onTestFinished(() => view.destroy());

    const cell = view.dom.querySelector<HTMLTableCellElement>('td')!;
    cell.tabIndex = -1;
    cell.focus();
    cell.textContent = 'draft';
    cell.dispatchEvent(new InputEvent('input', { bubbles: true }));

    const handle = view.dom.querySelector<HTMLElement>('.cm-md-table-resize-handle')!;
    handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100 }));
    document.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 180 }));

    view.dispatch({ changes: { from: view.state.doc.length, insert: ' external' } });
    const afterExternal = view.state.doc.toString();
    document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 180 }));

    expect(view.state.doc.toString()).toBe(afterExternal);
    expect(view.dom.querySelector<HTMLTableCellElement>('td')?.dataset.sourceText).toBe('draft');

    const dispatchSpy = vi.spyOn(view, 'dispatch');
    const handle2 = view.dom.querySelector<HTMLElement>('.cm-md-table-resize-handle')!;
    handle2.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100 }));
    view.dispatch({ changes: { from: 0, insert: 'prefix\n' } });
    dispatchSpy.mockClear();
    document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 180 }));
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it.for(['pointercancel', 'window blur', 'editor destroyed'])('stops resizing on %s and leaves no listeners', (reason, { onTestFinished }) => {
    const view = mountTable(doc);
    onTestFinished(() => view.destroy());
    const added = vi.spyOn(document, 'addEventListener');
    const removed = vi.spyOn(document, 'removeEventListener');
    const windowRemoved = vi.spyOn(window, 'removeEventListener');
    const dispatchSpy = vi.spyOn(view, 'dispatch');

    const handle = view.dom.querySelector<HTMLElement>('.cm-md-table-resize-handle')!;
    handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100 }));
    document.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 180 }));
    const listeners = added.mock.calls.filter(([type]) => type.startsWith('pointer'));
    if (reason === 'pointercancel') document.dispatchEvent(new MouseEvent('pointercancel'));
    else if (reason === 'window blur') window.dispatchEvent(new Event('blur'));
    else view.destroy();

    expect(listeners).toHaveLength(3);
    for (const listener of listeners) expect(removed).toHaveBeenCalledWith(...listener);
    expect(windowRemoved).toHaveBeenCalledWith('blur', expect.any(Function));
    document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 180 }));
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('keeps unfinished IME text in the cell when a resize ends during composition', ({ onTestFinished }) => {
    const view = mountTable(doc);
    onTestFinished(() => view.destroy());
    const cell = view.dom.querySelector('td')!;
    cell.tabIndex = -1;
    cell.focus();
    cell.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    cell.textContent = 'alphapin';
    cell.dispatchEvent(new InputEvent('input', { bubbles: true }));

    dragFirstColumn(view, 80);
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.dom.querySelector('td')).toBe(cell);

    cell.textContent = 'alpha拼';
    cell.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    cell.blur();
    expect(view.state.doc.toString()).toBe(doc.replace('alpha', 'alpha拼'));
  });

  it('preserves literal backslashes before pipes across column resize, row insertion and ragged row saves', ({ onTestFinished }) => {
    const initial = '| Name | Status | Owner |\n| --- | --- | --- |\n| a\\\\\\|b | x\\\\\\\\\\|y |';
    const view = mountTable(initial);
    onTestFinished(() => view.destroy());

    const cells = () => view.dom.querySelectorAll<HTMLTableCellElement>('td');
    expect(Array.from(cells(), (cell) => cell.textContent)).toEqual(['a\\|b', 'x\\\\|y', '']);

    const paddedCell = cells()[2];
    paddedCell.tabIndex = -1;
    paddedCell.focus();
    paddedCell.textContent = 'p\\|q';
    paddedCell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    paddedCell.blur();
    expect(Array.from(cells(), (cell) => cell.textContent)).toEqual(['a\\|b', 'x\\\\|y', 'p\\|q']);
    expect(view.state.doc.toString()).toContain('a\\\\\\|b');
    expect(view.state.doc.toString()).toContain('x\\\\\\\\\\|y');
    expect(view.state.doc.toString()).toContain('p\\\\\\|q');

    dragFirstColumn(view, 80);
    expect(Array.from(cells(), (cell) => cell.textContent)).toEqual(['a\\|b', 'x\\\\|y', 'p\\|q']);
    expect(view.state.doc.toString()).toContain('a\\\\\\|b');
    expect(view.state.doc.toString()).toContain('x\\\\\\\\\\|y');
    expect(view.state.doc.toString()).toContain('p\\\\\\|q');

    view.dom.querySelector<HTMLElement>('[data-action="add-row-below"]')!.click();
    expect(Array.from(cells(), (cell) => cell.textContent)).toEqual(['', '', '', 'a\\|b', 'x\\\\|y', 'p\\|q']);
    expect(view.state.doc.toString()).toContain('a\\\\\\|b');
    expect(view.state.doc.toString()).toContain('x\\\\\\\\\\|y');
    expect(view.state.doc.toString()).toContain('p\\\\\\|q');
  });

  it('commits cells with long backslash runs before unrelated pipes linearly', ({ onTestFinished }) => {
    const longBackslashes = '\\'.repeat(40_000);
    const view = mountTable('| Name | Status |\n| --- | --- |\n| alpha | ready |');
    onTestFinished(() => view.destroy());

    const cell = view.dom.querySelector<HTMLTableCellElement>('td')!;
    cell.tabIndex = -1;
    cell.focus();
    cell.textContent = `${longBackslashes}x|y`;
    cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    cell.blur();

    expect(view.dom.querySelector<HTMLTableCellElement>('td')?.textContent).toBe(`${longBackslashes}x|y`);
    expect(view.state.doc.toString()).toContain(`| ${longBackslashes}x\\|y | ready`);
  });
});
