// @vitest-environment jsdom
import { createRef } from 'react';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { FileLightbox } from '@/components/chat/FileLightbox';
import { i18n } from '@/i18n';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { dispatchForwardedAppShortcut } from '@/lib/desktopShortcutCommands';
import { toast } from '@/lib/toast';
import { FileBodyView, type FileBodyHandle } from '../FileBodyView';
import { getActiveFileBodyHandle } from '../lib/activeFileBodyHandle';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['keyboard', 'forwarded'])('keeps %s save from writing the editor under a foreground file preview', async (source) => {
  await i18n.changeLanguage('en');
  const workdir = '/file-preview-shortcuts';
  const readFile = vi.fn(async ({ relPath }: { relPath: string }) => ({
    ok: true, data: { kind: 'text', relPath, content: 'Read-only preview B', size: 19, mtimeMs: 1, truncated: false },
  }));
  const writeFile = vi.fn().mockResolvedValue({ ok: true, size: 16, mtimeMs: 2 });
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => [], startWatch: vi.fn(), stopWatch: vi.fn(), onEvent: () => () => {},
      readFile, writeFile,
    },
    search: { onEvent: () => () => {} },
    setForegroundLightboxOpen: vi.fn(),
    onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

  const content = { kind: 'text' as const, relPath: 'edited.txt', content: 'Draft A', size: 7, mtimeMs: 1, truncated: false };
  const scene = (preview: boolean) => (
    <ChatSessionFileProvider value={{ sessionId: 'preview-shortcut', workingDir: workdir, origin: { kind: 'local' } }}>
      <FileBodyView visible autosaveReady={false} workdir={workdir} relPath={content.relPath} content={content} />
      {preview && <FileLightbox filePath={workdir + '/preview.txt'} onClose={() => {}} />}
    </ChatSessionFileProvider>
  );
  const view = render(scene(false));
  const editor = EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => { editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' unsaved' } }); });
  expect(editor.state.doc.toString()).toBe('Draft A unsaved');
  expect(writeFile).not.toHaveBeenCalled();

  view.rerender(scene(true));
  const preview = await screen.findByRole('dialog', { name: 'preview.txt' });
  await waitFor(() => expect(readFile).toHaveBeenCalledWith(expect.objectContaining({ relPath: 'preview.txt' })));
  await waitFor(() => expect(preview.contains(document.activeElement)).toBe(true));
  const metaKey = getAppShortcutPlatform() === 'darwin';
  const save = (target: Element) => source === 'forwarded'
    ? dispatchForwardedAppShortcut('save-file')
    : !fireEvent.keyDown(target, { key: 's', code: 'KeyS', metaKey, ctrlKey: !metaKey });

  await act(async () => { save(document.activeElement!); });
  expect(writeFile).not.toHaveBeenCalled();
  expect(editor.state.doc.toString()).toBe('Draft A unsaved');

  view.rerender(scene(false));
  expect(screen.queryByRole('dialog', { name: 'preview.txt' })).toBeNull();
  editor.contentDOM.focus();
  await act(async () => { expect(save(editor.contentDOM)).toBe(true); });
  expect(writeFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    relPath: 'edited.txt', content: 'Draft A unsaved',
  }));
});

describe('markdown table pending edits in FileBodyView', () => {
  function setupMarkdownFileBody(initialText: string) {
    const writeFile = vi.fn().mockImplementation(async ({ content }: { content: string }) => ({
      ok: true,
      size: content.length,
      mtimeMs: Date.now(),
    }));
    vi.stubGlobal('electronAPI', {
      platform: 'win32',
      fileBrowser: {
        listDir: async () => [],
        startWatch: vi.fn(),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        readFile: vi.fn(),
        writeFile,
      },
      search: { onEvent: () => () => {} },
      setForegroundLightboxOpen: vi.fn(),
      onSelectionContextMenuAddToChat: () => () => {},
    });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    }

    const handleRef = createRef<FileBodyHandle>();
    const makeProps = (text: string, mtimeMs: number) => ({
      visible: true,
      allowEdit: true,
      autosaveReady: false,
      workdir: '/table-pending-test',
      relPath: 'notes.md',
      content: {
        kind: 'text' as const,
        relPath: 'notes.md',
        content: text,
        size: text.length,
        mtimeMs,
        truncated: false,
      },
    });
    const onSaved = ({ content, mtimeMs }: { content: string; mtimeMs: number }): void => {
      view.rerender(<FileBodyView ref={handleRef} onSaved={onSaved} {...makeProps(content, mtimeMs)} />);
    };
    const view = render(<FileBodyView ref={handleRef} onSaved={onSaved} {...makeProps(initialText, 1)} />);
    const metaKey = getAppShortcutPlatform() === 'darwin';
    const triggerSave = (target: Element) =>
      fireEvent.keyDown(target, { key: 's', code: 'KeyS', metaKey, ctrlKey: !metaKey });
    return { view, handleRef, makeProps, writeFile, triggerSave };
  }

  it('marks unblurred table edits dirty, protects against external reload, and requires save confirmation before flushing', async () => {
    await i18n.changeLanguage('en');
    const initial = '# Doc\n\n| A | B |\n| --- | --- |\n| alpha | ready |\n';
    const { view, handleRef, makeProps, writeFile, triggerSave } = setupMarkdownFileBody(initial);
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;

    act(() => {
      cell.tabIndex = -1;
      cell.focus();
      cell.textContent = 'edited';
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });

    expect(handleRef.current?.isDirty()).toBe(true);
    expect(getActiveFileBodyHandle()?.isDirty()).toBe(true);

    act(() => {
      view.rerender(<FileBodyView ref={handleRef} {...makeProps(initial.replace('ready', 'disk-v2'), 2)} />);
    });
    expect(view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')?.textContent).toBe('edited');

    const externalProps = { ...makeProps(initial.replace('ready', 'disk-v2'), 2), autosaveReady: true };
    act(() => {
      view.rerender(<FileBodyView ref={handleRef} {...externalProps} visible={false} />);
    });
    act(() => {
      view.rerender(<FileBodyView ref={handleRef} {...externalProps} visible />);
    });
    expect(screen.getByRole('alert').textContent).toContain(
      i18n.t('ccAgent.workdirBrowse.fileBody.externalChangeBlocked'),
    );

    await act(async () => {
      triggerSave(view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!);
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(handleRef.current?.isDirty()).toBe(true);
    const flushedCell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    expect(flushedCell.textContent).toBe('edited');

    await act(async () => {
      triggerSave(flushedCell);
    });
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({
      relPath: 'notes.md',
      content: initial.replace('alpha', 'edited'),
    }));
    await waitFor(() => expect(handleRef.current?.isDirty()).toBe(false));
  });

  it('refreshes normally on external disk update when a focused table cell has no edits', async () => {
    await i18n.changeLanguage('en');
    const initial = '# Doc\n\n| A | B |\n| --- | --- |\n| alpha | ready |\n';
    const updated = '# Doc\n\n| A | B |\n| --- | --- |\n| alpha | refreshed |\n';
    const { view, handleRef, makeProps } = setupMarkdownFileBody(initial);
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;

    act(() => {
      cell.tabIndex = -1;
      cell.focus();
    });
    expect(handleRef.current?.isDirty()).toBe(false);

    act(() => {
      view.rerender(<FileBodyView ref={handleRef} {...makeProps(updated, 2)} />);
    });
    const cells = view.container.querySelectorAll<HTMLTableCellElement>('.cm-md-table-widget td');
    expect(cells[1]?.textContent).toBe('refreshed');
  });

  it('accepts disk updates after reverting a focused cell with an escaped pipe', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const initial = '| A | B |\n| --- | --- |\n| red\\|blue | ready |\n';
    const { view, handleRef, makeProps, writeFile } = setupMarkdownFileBody(initial);
    const cells = () => view.container.querySelectorAll<HTMLTableCellElement>('.cm-md-table-widget td');
    const cell = cells()[0];
    const type = (text: string) => act(() => {
      cell.textContent = text;
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });

    act(() => cell.focus());
    expect(cell.textContent).toBe('red|blue');
    type('red|blues');
    expect(handleRef.current?.isDirty()).toBe(true);
    type('red|blue');
    expect(document.activeElement).toBe(cell);
    expect(cell.hasAttribute('data-draft')).toBe(false);
    expect(handleRef.current?.isDirty()).toBe(false);

    const updated = initial.replace('ready', 'refreshed');
    view.rerender(<FileBodyView ref={handleRef} {...makeProps(updated, 2)} />);
    expect(Array.from(cells(), entry => entry.textContent)).toEqual(['red|blue', 'refreshed']);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('does not interrupt IME composition or write partial pinyin on Ctrl/Cmd+S, then blocks external overwrite and saves after compositionend', async () => {
    await i18n.changeLanguage('en');
    const initial = '# Doc\n\n| A | B |\n| --- | --- |\n| alpha | ready |\n';
    const { view, handleRef, makeProps, writeFile, triggerSave } = setupMarkdownFileBody(initial);
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;

    act(() => {
      cell.tabIndex = -1;
      cell.focus();
      cell.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      cell.textContent = 'nihao';
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });

    expect(handleRef.current?.isDirty()).toBe(true);

    act(() => {
      view.rerender(<FileBodyView ref={handleRef} {...makeProps(initial.replace('ready', 'disk-v2'), 2)} />);
    });
    expect(cell.isConnected).toBe(true);
    expect(cell.dataset.composing).toBe('true');

    await act(async () => {
      triggerSave(cell);
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(cell.isConnected).toBe(true);
    expect(cell.dataset.composing).toBe('true');
    expect(cell.textContent).toBe('nihao');
    expect(handleRef.current?.isDirty()).toBe(true);

    act(() => {
      cell.textContent = '你好';
      cell.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    await act(async () => {
      triggerSave(cell);
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(handleRef.current?.isDirty()).toBe(true);
    const committedCell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    expect(committedCell.textContent).toBe('你好');
    expect(committedCell.dataset.composing).toBeUndefined();

    await act(async () => {
      triggerSave(committedCell);
    });
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({
      relPath: 'notes.md',
      content: initial.replace('alpha', '你好'),
    }));
  });

  it('tracks Cmd/Ctrl+B and Shift+Enter shortcuts as dirty without blurring and flushes them on save', async () => {
    await i18n.changeLanguage('en');
    const initial = '# Doc\n\n| A | B |\n| --- | --- |\n| alpha | ready |\n';
    const { view, handleRef, writeFile, triggerSave } = setupMarkdownFileBody(initial);
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;

    act(() => {
      cell.tabIndex = -1;
      cell.focus();
      cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(handleRef.current?.isDirty()).toBe(true);

    act(() => {
      cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(handleRef.current?.isDirty()).toBe(true);

    await act(async () => {
      triggerSave(cell);
    });
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    const written = writeFile.mock.calls[0]?.[0]?.content as string;
    expect(written).toContain('**');
    expect(written).toContain('<br>');
    await waitFor(() => expect(handleRef.current?.isDirty()).toBe(false));
  });

  async function startTableSave() {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const initial = '# Doc\n\n| A | B |\n| --- | --- |\n| alpha | ready |\n';
    const body = setupMarkdownFileBody(initial);
    const first = Promise.withResolvers<void>();
    body.writeFile.mockImplementationOnce(async ({ content }: { content: string }) => {
      await first.promise;
      return { ok: true, size: content.length, mtimeMs: 2 };
    });
    const cell = () => body.view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    const type = (text: string) => act(() => {
      const target = cell();
      target.textContent = text;
      window.getSelection()!.collapse(target.firstChild, text.length);
      target.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    act(() => cell().focus());
    type('first');
    await act(async () => body.triggerSave(cell()));
    expect(body.writeFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: initial.replace('alpha', 'first'),
    }));
    await waitFor(() => expect(document.activeElement).toBe(cell()));
    const finishFirst = () => act(async () => first.resolve());
    return { ...body, initial, cell, type, finishFirst };
  }

  it('keeps an unsaved edit dirty after the first write returns', async () => {
    const { type, finishFirst, handleRef, writeFile, triggerSave, cell, initial } = await startTableSave();
    type('second');
    await finishFirst();
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(handleRef.current?.isDirty()).toBe(true);
    await act(async () => triggerSave(cell()));
    expect(writeFile.mock.calls[1][0].content).toBe(initial.replace('alpha', 'second'));
    expect(handleRef.current?.isDirty()).toBe(false);
  });

  it.each(['keyboard', 'forwarded'])('queues a %s save of the focused draft until the previous write returns', async (source) => {
    const { type, finishFirst, handleRef, writeFile, triggerSave, cell, initial } = await startTableSave();
    const success = vi.spyOn(toast, 'success');
    const second = Promise.withResolvers<void>();
    writeFile.mockImplementationOnce(async ({ content }: { content: string }) => {
      await second.promise;
      return { ok: true, size: content.length, mtimeMs: 3 };
    });
    type('second');
    act(() => {
      if (source === 'keyboard') expect(triggerSave(cell())).toBe(false);
      else dispatchForwardedAppShortcut('save-file');
    });
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(cell());
    await finishFirst();
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(writeFile.mock.calls[1][0]).toMatchObject({ relPath: 'notes.md', content: initial.replace('alpha', 'second') });
    expect(handleRef.current?.isDirty()).toBe(true);
    expect(success).not.toHaveBeenCalled();
    await act(async () => second.resolve());
    expect(handleRef.current?.isDirty()).toBe(false);
    expect(success).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).toBe(cell()));
    expect(window.getSelection()!.focusOffset).toBe('second'.length);
  });

  it('skips a redundant queued write and leaves an ongoing composition alone', async () => {
    const { type, finishFirst, handleRef, writeFile, triggerSave, cell } = await startTableSave();
    triggerSave(cell());
    fireEvent.compositionStart(cell());
    type('nihao');
    await finishFirst();
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(cell());
    expect(cell().dataset.composing).toBe('true');
    expect(cell().textContent).toBe('nihao');
    expect(handleRef.current?.isDirty()).toBe(true);
  });

  it('keeps the draft dirty after a queued write fails until a fresh save succeeds', async () => {
    const { type, finishFirst, handleRef, writeFile, triggerSave, cell, initial } = await startTableSave();
    writeFile.mockResolvedValueOnce({ ok: false, message: 'EACCES' });
    type('second');
    triggerSave(cell());
    triggerSave(cell());
    await finishFirst();
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(handleRef.current?.isDirty()).toBe(true);
    expect(screen.getByRole('alert').textContent).toContain('EACCES');
    await act(async () => triggerSave(cell()));
    expect(writeFile.mock.calls[2][0].content).toBe(initial.replace('alpha', 'second'));
    expect(handleRef.current?.isDirty()).toBe(false);
  });

  it('cancels the queued save when the file changes', async () => {
    const { type, finishFirst, view, makeProps, handleRef, writeFile, triggerSave, cell, initial } = await startTableSave();
    type('second');
    triggerSave(cell());
    const savingOnClose = handleRef.current!.save();
    const other = makeProps(initial, 1);
    other.relPath = other.content.relPath = 'other.md';
    view.rerender(<FileBodyView ref={handleRef} {...other} />);
    await finishFirst();
    expect(await savingOnClose).toBe(false);
    expect(writeFile).toHaveBeenCalledTimes(1);
  });

  it('does not let queued saves confirm an external overwrite before the warning appears', async () => {
    const { type, finishFirst, view, makeProps, handleRef, writeFile, triggerSave, cell, initial } = await startTableSave();
    type('second');
    triggerSave(cell());
    triggerSave(cell());
    view.rerender(<FileBodyView ref={handleRef} {...makeProps(initial.replace('ready', 'external'), 3)} />);
    await finishFirst();
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(handleRef.current?.isDirty()).toBe(true);
    expect(screen.getByRole('alert').textContent).toContain(i18n.t('ccAgent.workdirBrowse.fileBody.externalChangeManualBlocked'));
    await act(async () => triggerSave(cell()));
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(writeFile.mock.calls[1][0].content).toBe(initial.replace('alpha', 'second'));
  });

  function makeCellsFocusable() {
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
      const element = createElement(tag, options);
      if (tag === 'td') element.tabIndex = -1;
      return element;
    }) as typeof document.createElement);
  }

  it('returns the caret to the same place in the cell after Ctrl/Cmd+S', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const { view, writeFile, triggerSave } = setupMarkdownFileBody('| A | B |\n| --- | --- |\n| alpha | ready |\n');
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    act(() => {
      cell.focus();
      cell.textContent = 'edited';
      window.getSelection()!.collapse(cell.firstChild, 3);
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await act(async () => triggerSave(cell));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    const rebuilt = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    expect(rebuilt).not.toBe(cell);
    await waitFor(() => expect(document.activeElement).toBe(rebuilt));
    await waitFor(() => expect(window.getSelection()!.focusOffset).toBe(3));
    expect(rebuilt.contains(window.getSelection()!.focusNode)).toBe(true);
  });

  it.each([
    { name: 'caret after a newly escaped pipe', typed: 'a|b', escaped: 'a\\|b', rebuilt: 'a|b', from: 3, to: 3, expectedFrom: 3, expectedTo: 3 },
    { name: 'selection endpoints across two escaped pipes', typed: 'a|b|c', escaped: 'a\\|b\\|c', rebuilt: 'a|b|c', from: 2, to: 5, expectedFrom: 2, expectedTo: 5 },
    { name: 'selection after trimmed leading whitespace', typed: ' a|b', escaped: ' a\\|b', rebuilt: 'a|b', from: 1, to: 4, expectedFrom: 0, expectedTo: 3 },
    { name: 'caret after a pipe following two backslashes', typed: 'a\\\\|b', escaped: 'a\\\\\\\\\\|b', rebuilt: 'a\\\\|b', from: 5, to: 5, expectedFrom: 5, expectedTo: 5 },
    { name: 'caret after a literal backslash before a pipe', typed: 'a\\|b', escaped: 'a\\\\\\|b', rebuilt: 'a\\|b', from: 3, to: 3, expectedFrom: 3, expectedTo: 3 },
    { name: 'caret between a literal backslash and pipe', typed: 'a\\|b', escaped: 'a\\\\\\|b', rebuilt: 'a\\|b', from: 2, to: 2, expectedFrom: 2, expectedTo: 2 },
    { name: 'selection inside three literal backslashes', typed: 'a\\\\\\|b', escaped: 'a' + '\\'.repeat(7) + '|b', rebuilt: 'a\\\\\\|b', from: 2, to: 3, expectedFrom: 2, expectedTo: 3 },
    { name: 'caret immediately before a pipe', typed: 'a|b', escaped: 'a\\|b', rebuilt: 'a|b', from: 1, to: 1, expectedFrom: 1, expectedTo: 1 },
  ])('maps the saved cell selection for $name', async ({ typed, escaped, rebuilt, from, to, expectedFrom, expectedTo }) => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const { view, writeFile, triggerSave } = setupMarkdownFileBody('| A | B |\n| --- | --- |\n| alpha | ready |\n');
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    act(() => {
      cell.focus();
      cell.textContent = typed;
      const range = document.createRange();
      range.setStart(cell.firstChild!, from);
      range.setEnd(cell.firstChild!, to);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await act(async () => triggerSave(cell));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(writeFile.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      content: `| A | B |\n| --- | --- |\n| ${escaped} | ready |\n`,
    }));

    await waitFor(() => {
      const active = document.activeElement;
      expect(active).toBeInstanceOf(HTMLTableCellElement);
      expect((active as HTMLElement).textContent).toBe(rebuilt);
      const selection = window.getSelection()!;
      expect(selection.anchorOffset).toBe(expectedFrom);
      expect(selection.focusOffset).toBe(expectedTo);
      expect((active as HTMLElement).contains(selection.focusNode)).toBe(true);
    });
  });

  it('round-trips a pipe through save, reopen and a second edit without changing its neighbours', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const header = '| Label | Result |\n| --- | --- |\n';
    const first = setupMarkdownFileBody(header + '| green | next\\|cell |\n');
    const edit = (cell: HTMLTableCellElement, value: string, caret: number) => {
      act(() => {
        cell.focus();
        cell.textContent = value;
        window.getSelection()!.collapse(cell.firstChild, caret);
        cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
      });
    };
    const cell = first.view.container.querySelector<HTMLTableCellElement>('td')!;
    edit(cell, 'red|blue', 3);
    await act(async () => first.triggerSave(cell));
    await waitFor(() => expect(first.writeFile).toHaveBeenCalledTimes(1));
    const saved = first.writeFile.mock.calls[0][0].content;
    expect(saved).toBe(header + '| red\\|blue | next\\|cell |\n');
    first.view.unmount();

    const reopened = setupMarkdownFileBody(saved);
    const cells = () => reopened.view.container.querySelectorAll<HTMLTableCellElement>('td');
    expect(Array.from(cells(), entry => entry.textContent)).toEqual(['red|blue', 'next|cell']);
    act(() => cells()[0].focus());
    expect(cells()[0].textContent).toBe('red|blue');
    expect(reopened.handleRef.current?.isDirty()).toBe(false);
    const target = cells()[0];
    edit(target, 'red|blue|gold', 9);
    await act(async () => reopened.triggerSave(target));
    await waitFor(() => expect(reopened.writeFile).toHaveBeenCalledTimes(1));
    expect(reopened.writeFile.mock.calls[0][0].content).toBe(header + '| red\\|blue\\|gold | next\\|cell |\n');
    await waitFor(() => expect(document.activeElement).toBe(cells()[0]));
    expect(window.getSelection()!.focusOffset).toBe(9);
    expect(Array.from(cells(), entry => entry.textContent)).toEqual(['red|blue|gold', 'next|cell']);
    expect(reopened.handleRef.current?.isDirty()).toBe(false);
  });

  it('round-trips literal backslashes before pipes through save, reopen and follow-up edits without changing neighbours', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const header = '| Label | Result |\n| --- | --- |\n';
    const first = setupMarkdownFileBody(header + '| green | next\\|cell |\n');
    const edit = (cell: HTMLTableCellElement, value: string, caret: number) => {
      act(() => {
        cell.focus();
        cell.textContent = value;
        window.getSelection()!.collapse(cell.firstChild, caret);
        cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
      });
    };
    const cell = first.view.container.querySelector<HTMLTableCellElement>('td')!;
    edit(cell, 'a\\|b', 4);
    await act(async () => first.triggerSave(cell));
    await waitFor(() => expect(first.writeFile).toHaveBeenCalledTimes(1));
    const saved = first.writeFile.mock.calls[0][0].content;
    expect(saved).toBe(header + '| a\\\\\\|b | next\\|cell |\n');
    await waitFor(() => expect(document.activeElement).toBe(first.view.container.querySelector<HTMLTableCellElement>('td')));
    expect(first.view.container.querySelector<HTMLTableCellElement>('td')!.textContent).toBe('a\\|b');
    expect(window.getSelection()!.focusOffset).toBe(4);
    first.view.unmount();

    const reopened = setupMarkdownFileBody(saved);
    const cells = () => reopened.view.container.querySelectorAll<HTMLTableCellElement>('td');
    expect(Array.from(cells(), entry => entry.textContent)).toEqual(['a\\|b', 'next|cell']);
    expect(reopened.handleRef.current?.isDirty()).toBe(false);

    edit(cells()[0], 'a\\\\|b|c\\|d', 10);
    await act(async () => reopened.triggerSave(cells()[0]));
    await waitFor(() => expect(reopened.writeFile).toHaveBeenCalledTimes(1));
    const savedMulti = reopened.writeFile.mock.calls[0][0].content;
    expect(savedMulti).toBe(header + '| a\\\\\\\\\\|b\\|c\\\\\\|d | next\\|cell |\n');
    await waitFor(() => expect(document.activeElement).toBe(cells()[0]));
    expect(Array.from(cells(), entry => entry.textContent)).toEqual(['a\\\\|b|c\\|d', 'next|cell']);
    expect(window.getSelection()!.focusOffset).toBe(10);
    reopened.view.unmount();

    const inlineDoc = setupMarkdownFileBody(header + '| plain | `code` |\n');
    const inlineCells = () => inlineDoc.view.container.querySelectorAll<HTMLTableCellElement>('td');
    edit(inlineCells()[0], '**x\\|y** and `m\\|n`', 19);
    await act(async () => inlineDoc.triggerSave(inlineCells()[0]));
    await waitFor(() => expect(inlineDoc.writeFile).toHaveBeenCalledTimes(1));
    const savedInline = inlineDoc.writeFile.mock.calls[0][0].content;
    expect(savedInline).toBe(header + '| **x\\\\\\|y** and `m\\\\\\|n` | `code` |\n');
    inlineDoc.view.unmount();

    const reopenedInline = setupMarkdownFileBody(savedInline);
    const reopenedCell = reopenedInline.view.container.querySelector<HTMLTableCellElement>('td')!;
    expect(reopenedCell.querySelector('strong')?.textContent).toBe('x\\|y');
    expect(reopenedCell.querySelector('code')?.textContent).toBe('m\\|n');
  });

  it('maps the saved caret after a typed pipe in a cell with a line break', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const { view, writeFile, triggerSave } = setupMarkdownFileBody('| A | B |\n| --- | --- |\n| a<br>b | ready |\n');
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    act(() => {
      cell.focus();
      const lastText = cell.lastChild as Text;
      expect(lastText.textContent).toBe('b');
      lastText.appendData('|');
      const range = document.createRange();
      range.setStart(lastText, 2);
      range.collapse(true);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await act(async () => triggerSave(cell));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(writeFile.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      content: '| A | B |\n| --- | --- |\n| a<br>b\\| | ready |\n',
    }));

    await waitFor(() => {
      const active = document.activeElement;
      expect(active).toBeInstanceOf(HTMLTableCellElement);
      const selection = window.getSelection()!;
      expect(selection.isCollapsed).toBe(true);
      expect(selection.focusNode).toBe((active as HTMLElement).lastChild);
      expect(selection.focusOffset).toBe(2);
    });
  });

  it('saves a literal backslash added before a pipe instead of collapsing it back to the saved pipe', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const { view, handleRef, writeFile } = setupMarkdownFileBody('| A | B |\n| --- | --- |\n| a\\|b | ready |\n');
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    act(() => {
      cell.focus();
      cell.textContent = 'a\\|b';
      window.getSelection()!.collapse(cell.firstChild, 4);
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    expect(handleRef.current?.isDirty()).toBe(true);

    let saved: boolean | undefined;
    await act(async () => { saved = await handleRef.current!.save(); });
    expect(saved).toBe(true);
    await waitFor(() => expect(handleRef.current?.isDirty()).toBe(false));
    expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({
      content: '| A | B |\n| --- | --- |\n| a\\\\\\|b | ready |\n',
    }));
    expect(view.container.querySelector('[data-draft]')).toBeNull();
    expect(view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!.textContent).toBe('a\\|b');
    await waitFor(() => expect(window.getSelection()!.focusOffset).toBe(4));
  });

  it('keeps the dirty marker when a committed cell edit really changes the saved text', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const { view, handleRef, writeFile } = setupMarkdownFileBody('| A | B |\n| --- | --- |\n| a\\|b | ready |\n');
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    act(() => {
      cell.focus();
      cell.textContent = 'a|bc';
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    expect(handleRef.current?.isDirty()).toBe(true);
    writeFile.mockResolvedValueOnce({ ok: false, message: 'disk full' });

    let saved: boolean | undefined;
    await act(async () => { saved = await handleRef.current!.save(); });
    expect(saved).toBe(false);
    await waitFor(() => expect(handleRef.current?.isDirty()).toBe(true));
    expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({
      content: '| A | B |\n| --- | --- |\n| a\\|bc | ready |\n',
    }));
    expect(view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!.textContent).toBe('a|bc');
  });

  it('commits a literal backslash added before a pipe when leaving the cell', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const { view, handleRef, writeFile } = setupMarkdownFileBody('| A | B |\n| --- | --- |\n| a\\|b | ready |\n');
    const editor = EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    act(() => {
      cell.focus();
      cell.textContent = 'a\\|b';
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    expect(handleRef.current?.isDirty()).toBe(true);

    act(() => cell.blur());

    await waitFor(() => expect(view.container.querySelector('[data-draft]')).toBeNull());
    expect(handleRef.current?.isDirty()).toBe(true);
    expect(editor.state.doc.toString()).toBe('| A | B |\n| --- | --- |\n| a\\\\\\|b | ready |\n');
    expect(view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!.textContent).toBe('a\\|b');
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('keeps earlier edits when undo reverts an uncommitted literal backslash before a pipe', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const { view } = setupMarkdownFileBody('| A | B |\n| --- | --- |\n| a\\|b | ready |\n');
    const editor = EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
    const cells = () => view.container.querySelectorAll<HTMLTableCellElement>('.cm-md-table-widget td');
    act(() => {
      cells()[1].focus();
      cells()[1].textContent = 'done';
      cells()[1].dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    act(() => cells()[1].blur());
    expect(editor.state.doc.toString()).toContain('done');

    const cell = cells()[0];
    act(() => {
      cell.focus();
      cell.textContent = 'a\\|b';
      window.getSelection()!.collapse(cell.firstChild, 4);
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    expect(cell.hasAttribute('data-draft')).toBe(true);
    act(() => { fireEvent.keyDown(cell, { key: 'z', ctrlKey: true }); });

    expect(editor.state.doc.toString()).toBe('| A | B |\n| --- | --- |\n| a\\|b | done |\n');
    expect(cells()[0].textContent).toBe('a|b');
    expect(view.container.querySelector('[data-draft]')).toBeNull();
  });

  it('leaves a composing cell alone on save even when its draft would normalize back', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const { view, handleRef, writeFile, triggerSave } = setupMarkdownFileBody('| A | B |\n| --- | --- |\n| a\\|b | ready |\n');
    const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    act(() => {
      cell.focus();
      cell.textContent = 'a|b';
      cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
      cell.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      cell.textContent = 'a|bni';
    });

    await act(async () => triggerSave(cell));
    expect(writeFile).not.toHaveBeenCalled();
    expect(cell.dataset.composing).toBe('true');
    expect(cell.textContent).toBe('a|bni');
    expect(handleRef.current?.isDirty()).toBe(true);

    act(() => {
      cell.textContent = 'a|b';
      cell.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    expect(handleRef.current?.isDirty()).toBe(false);
    await act(async () => triggerSave(cell));
    await waitFor(() => expect(handleRef.current?.isDirty()).toBe(false));
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('autosaves earlier edits without committing the cell being typed in', async () => {
    await i18n.changeLanguage('en');
    makeCellsFocusable();
    const initial = 'Text\n\n| A | B |\n| --- | --- |\n| alpha | ready |\n';
    const { view, handleRef, makeProps, writeFile } = setupMarkdownFileBody(initial);
    view.rerender(<FileBodyView ref={handleRef} {...makeProps(initial, 1)} autosaveReady />);
    const editor = EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
    vi.useFakeTimers();
    try {
      act(() => editor.dispatch({ changes: { from: 4, insert: ' edited' } }));
      const cell = view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
      act(() => {
        cell.focus();
        cell.textContent = 'typing';
        cell.dispatchEvent(new InputEvent('input', { bubbles: true }));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });

      expect(writeFile).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: initial.replace('Text', 'Text edited') }),
      );
      expect(cell.isConnected).toBe(true);
      expect(document.activeElement).toBe(cell);
      expect(handleRef.current?.isDirty()).toBe(true);

      act(() => cell.blur());
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(writeFile).toHaveBeenLastCalledWith(
        expect.objectContaining({ content: initial.replace('Text', 'Text edited').replace('alpha', 'typing') }),
      );
      expect(handleRef.current?.isDirty()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows undone edits, row changes and column resizes', async () => {
    const { view, handleRef } = setupMarkdownFileBody('| A | B |\n| --- | --- |\n| alpha | ready |\n');
    const firstCell = () => view.container.querySelector<HTMLTableCellElement>('.cm-md-table-widget td')!;
    const type = (text: string) => act(() => {
      firstCell().focus();
      firstCell().textContent = text;
      firstCell().dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    const undoAll = () => act(() => {
      firstCell().dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    const pending = () => view.container.querySelectorAll('[data-draft]').length;

    type('edited');
    expect(handleRef.current?.isDirty()).toBe(true);
    type('alpha');
    expect(handleRef.current?.isDirty()).toBe(false);

    type('edited');
    act(() => view.container.querySelector<HTMLElement>('[data-action="add-row-below"]')!.click());
    await act(async () => {});
    expect(pending()).toBe(0);
    expect(handleRef.current?.isDirty()).toBe(true);
    undoAll();
    await act(async () => {});
    expect(firstCell().textContent).toBe('alpha');
    expect(handleRef.current?.isDirty()).toBe(false);

    type('edited');
    act(() => {
      view.container.querySelector('.cm-md-table-resize-handle')!
        .dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100 }));
      document.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 160 }));
      document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 160 }));
    });
    await act(async () => {});
    expect(pending()).toBe(0);
    expect(handleRef.current?.isDirty()).toBe(true);
    undoAll();
    await act(async () => {});
    expect(handleRef.current?.isDirty()).toBe(false);
  });

  it('keeps doc search bar on composing Escape, then closes after composition ends', async () => {
    await i18n.changeLanguage('en');
    const { view } = setupMarkdownFileBody('# Doc\n\napple banana\n');
    await act(async () => { expect(dispatchForwardedAppShortcut('find-in-page')).toBe(true); await Promise.resolve(); });
    const input = view.container.querySelector<HTMLInputElement>('[data-doc-search-bar] input')!;
    const onWindowKeyDown = vi.fn(); window.addEventListener('keydown', onWindowKeyDown);
    fireEvent.change(input, { target: { value: 'apple' } }); fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true }); fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    window.removeEventListener('keydown', onWindowKeyDown);
    expect(onWindowKeyDown).not.toHaveBeenCalled();
    expect.soft(view.container.querySelector('[data-doc-search-bar] input')).toBe(input); expect.soft(input.value).toBe('apple');
    fireEvent.compositionEnd(input); fireEvent.keyDown(input, { key: 'Escape' });
    expect(view.container.querySelector('[data-doc-search-bar]')).toBeNull();
  });
});
