// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { toast } from '@/lib/toast';
import { FileBodyView, type FileBodyHandle } from '../FileBodyView';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('announces a refused autosave once and keeps the draft unsaved until a save succeeds', async () => {
  await i18n.changeLanguage('en');
  vi.useFakeTimers();
  const toastError = vi.spyOn(toast, 'error');
  const writeFile = vi.fn().mockResolvedValue({ ok: false, message: 'FILE_NOT_UTF8: not saved' });
  vi.stubGlobal('electronAPI', { fileBrowser: { writeFile }, onSelectionContextMenuAddToChat: () => () => {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const body = createRef<FileBodyHandle>();
  const content = { kind: 'text' as const, relPath: 'notes.md', content: 'A', size: 1, mtimeMs: 1, truncated: false };
  const view = render(<FileBodyView ref={body} visible workdir="/repo" relPath="notes.md" content={content} />);
  const editor = EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
  const restoreOriginal = () => act(() => {
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'A' } });
  });
  const typeAndWait = async () => {
    act(() => { editor.dispatch({ changes: { from: editor.state.doc.length, insert: 'x' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  };

  for (const attempt of [1, 2, 3]) {
    await typeAndWait();
    expect(writeFile).toHaveBeenCalledTimes(attempt);
    expect(toastError).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert').textContent).toContain("This file isn't UTF-8 encoded");
    expect(screen.getByRole('alert').textContent).not.toContain('FILE_NOT_UTF8');
    expect(body.current!.isDirty()).toBe(true);
  }
  await act(async () => { expect(await body.current!.save()).toBe(false); });
  expect(toastError).toHaveBeenCalledTimes(2);

  writeFile.mockResolvedValue({ ok: false, message: 'disk full' });
  await typeAndWait();
  expect(toastError).toHaveBeenCalledTimes(3);
  expect(screen.getByRole('alert').textContent).toContain('disk full');

  restoreOriginal();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(body.current!.isDirty()).toBe(false);

  let refuse!: () => void;
  writeFile.mockImplementationOnce(() => new Promise((resolve) => {
    refuse = () => resolve({ ok: false, message: 'disk full' });
  }));
  await typeAndWait();
  restoreOriginal();
  await act(async () => { refuse(); });
  expect(screen.getByRole('alert').textContent).toContain('disk full');
  await act(async () => { expect(await body.current!.save()).toBe(true); });
  expect(screen.queryByRole('alert')).toBeNull();

  writeFile.mockResolvedValue({ ok: true, size: 5, mtimeMs: 2 });
  await typeAndWait();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(body.current!.isDirty()).toBe(false);
});
