// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { FileLightbox } from '@/components/chat/FileLightbox';
import { i18n } from '@/i18n';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { dispatchForwardedAppShortcut } from '@/lib/desktopShortcutCommands';
import { FileBodyView } from '../FileBodyView';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
