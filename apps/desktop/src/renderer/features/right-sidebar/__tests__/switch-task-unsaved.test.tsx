// @vitest-environment jsdom

import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { RightSidebarShell } from '../RightSidebarShell';
import '../plugins/file-browser/FileBrowserBody';
import { __resetTabGroupsForTest } from '../tabGroups';
import { _resetStore, addTab, closeTab, ensureHydrated } from '../store';

const scrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
const AUTOSAVE_WINDOW_MS = 1200;

interface Location {
  workdir?: string;
  remoteHostId?: string | null;
}

const disk = new Map<string, string>();
const writeFile = vi.fn();

function scene(sessionId: string | null, { workdir = '/project', remoteHostId = null }: Location = {}) {
  return (
    <ConfirmDialogProvider>
      <RightSidebarShell sessionId={sessionId} workdir={workdir} remoteHostId={remoteHostId} isMac />
    </ConfirmDialogProvider>
  );
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const editorNodes = () => [...document.querySelectorAll<HTMLElement>('.cm-editor')];
const visibleEditor = async () => {
  const node = await waitFor(() => {
    const found = editorNodes().find((el) => !el.closest('[aria-hidden="true"]'));
    expect(found).toBeDefined();
    return found!;
  });
  return EditorView.findFromDOM(node)!;
};
const pressSave = () => {
  const mac = getAppShortcutPlatform() === 'darwin';
  return act(async () => {
    fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', ctrlKey: !mac, metaKey: mac });
  });
};
const writes = () => writeFile.mock.calls.map(([request]) => request);

function holdNextWrite() {
  let finish!: () => void;
  writeFile.mockImplementationOnce(({ relPath, content }: { relPath: string; content: string }) => new Promise((resolve) => {
    finish = () => {
      disk.set(relPath, content);
      resolve({ ok: true, size: content.length, mtimeMs: 2 });
    };
  }));
  return () => act(async () => { finish(); });
}
const append = (editor: EditorView, insert: string) => act(async () => {
  editor.dispatch({ changes: { from: editor.state.doc.length, insert } });
});

async function openAndEdit(file: string, location?: Location, original = 'original') {
  disk.set(file, original);
  await ensureHydrated('task-a');
  await ensureHydrated('task-b');
  const tab = await addTab('task-a', 'file-browser', { selectedFilePath: file });
  const view = render(scene('task-a', location));
  const editor = await visibleEditor();
  await waitFor(() => expect(editor.state.doc.toString()).toBe(original.replaceAll('\r\n', '\n')));
  await append(editor, ' my edit');
  return { tab, view, editor };
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await i18n.changeLanguage('en');
  setDataOwnerGeneration('owner-a', 1);
  disk.clear();
  writeFile.mockReset();
  writeFile.mockImplementation(async ({ relPath, content }: { relPath: string; content: string }) => {
    disk.set(relPath, content);
    return { ok: true, size: content.length, mtimeMs: 2 };
  });
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => [], startWatch: vi.fn(), stopWatch: vi.fn(), onEvent: () => () => {},
      stat: async () => ({ mtimeMs: 1, size: 8 }),
      readFile: async ({ relPath }: { relPath: string }) => ({
        ok: true, data: { kind: 'text', relPath, content: disk.get(relPath), size: 8, mtimeMs: 1, truncated: false },
      }),
      cachePut: async () => undefined,
      writeFile,
    },
    search: { onEvent: () => () => {} },
    onRsbBrowserCommand: () => () => {},
    onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  _resetStore();
  __resetTabGroupsForTest();
  ownerTesting.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (scrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollTo);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
});

it.each([
  ['notes.txt', 0],
  ['notes.md', 1],
])('keeps unsaved edits to %s when switching tasks and back', async (file, autosaves) => {
  const { view } = await openAndEdit(file, { workdir: '/remote-a', remoteHostId: 'host-a' });

  view.rerender(scene(null, { workdir: '' }));
  view.rerender(scene('task-b', { workdir: '/project-b' }));
  await pressSave();
  await advance(AUTOSAVE_WINDOW_MS);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(editorNodes()).toHaveLength(1);
  expect(editorNodes()[0].closest('[aria-hidden="true"]')).not.toBeNull();
  expect(writeFile).not.toHaveBeenCalled();

  view.rerender(scene('task-a', { workdir: '' }));
  view.rerender(scene('task-a', { workdir: '/remote-a', remoteHostId: 'host-a' }));
  expect((await visibleEditor()).state.doc.toString()).toBe('original my edit');
  await advance(AUTOSAVE_WINDOW_MS);
  expect(writes()).toHaveLength(autosaves);
  if (autosaves === 0) await pressSave();
  expect(writes()).toEqual([
    expect.objectContaining({
      workdir: '/remote-a', remoteHostId: 'host-a', relPath: file, content: 'original my edit',
    }),
  ]);
});

it('unmounts the editor on a task switch once the edits are saved or were never made', async () => {
  const { view, editor } = await openAndEdit('notes.txt');
  await pressSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  view.rerender(scene('task-b'));
  expect(editorNodes()).toHaveLength(0);

  view.rerender(scene('task-a'));
  expect(await visibleEditor()).not.toBe(editor);
  view.rerender(scene('task-b'));
  expect(editorNodes()).toHaveLength(0);
});

it('releases a background editor when the save it was waiting for finishes', async () => {
  let finish!: () => void;
  writeFile.mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve({ ok: true, size: 16, mtimeMs: 2 });
  }));
  const { view } = await openAndEdit('notes.txt');
  await pressSave();
  view.rerender(scene('task-b'));
  expect(editorNodes()).toHaveLength(1);
  await act(async () => { finish(); });
  await waitFor(() => expect(editorNodes()).toHaveLength(0));
});

it.each([
  ['its tab is closed', (tabId: string) => closeTab('task-a', tabId, { skipBeforeClose: true })],
  ['its task is deleted', async () => { sessionsStore.patchLocal('task-a', { status: 'deleted' }); }],
  ['the account changes', async () => { setDataOwnerGeneration('owner-b', 2); }],
])('releases a background editor when %s', async (_reason, trigger) => {
  const { tab, view } = await openAndEdit('notes.md');
  view.rerender(scene('task-b'));
  expect(editorNodes()).toHaveLength(1);
  await act(async () => { await trigger(tab.id); });
  expect(editorNodes()).toHaveLength(0);
  expect(writeFile).not.toHaveBeenCalled();
});

it.each(['notes.txt', 'notes.md'])('warns instead of overwriting %s when it changed on disk meanwhile', async (file) => {
  const { view } = await openAndEdit(file);
  view.rerender(scene('task-b'));
  disk.set(file, 'changed by someone else');
  view.rerender(scene('task-a'));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The file changed on disk'));
  await advance(AUTOSAVE_WINDOW_MS);
  expect((await visibleEditor()).state.doc.toString()).toBe('original my edit');
  expect(writeFile).not.toHaveBeenCalled();
});

it('keeps writing to the original folder until the edits are saved when the task moved', async () => {
  const { view } = await openAndEdit('notes.txt');
  view.rerender(scene('task-b'));
  view.rerender(scene('task-a', { workdir: '/moved' }));
  const editor = await visibleEditor();
  expect(editor.state.doc.toString()).toBe('original my edit');
  await pressSave();
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]).toMatchObject({ workdir: '/project', content: 'original my edit' });
  await waitFor(async () => expect(await visibleEditor()).not.toBe(editor));
});

it.each([
  ['notes.txt', false],
  ['notes.txt', true],
  ['notes.md', false],
  ['notes.md', true],
])('keeps text typed into %s while a save is running (switching tasks: %s)', async (file, switching) => {
  const finishSave = holdNextWrite();
  const { view, editor } = await openAndEdit(file);
  await pressSave();
  await append(editor, ' later');
  if (switching) view.rerender(scene('task-b'));
  await finishSave();
  expect(disk.get(file)).toBe('original my edit');
  if (switching) {
    await advance(AUTOSAVE_WINDOW_MS);
    expect(writes()).toHaveLength(1);
    view.rerender(scene('task-a'));
  }
  expect(await visibleEditor()).toBe(editor);
  expect(editor.state.doc.toString()).toBe('original my edit later');
  await advance(AUTOSAVE_WINDOW_MS * 2);
  if (file.endsWith('.txt')) {
    expect(writes()).toHaveLength(1);
    await pressSave();
  }
  expect(writes()).toHaveLength(2);
  expect(disk.get(file)).toBe('original my edit later');
  view.rerender(scene('task-b'));
  expect(editorNodes()).toHaveLength(0);
});

it('saves the file again when an edit is undone while it is being saved', async () => {
  const finishSave = holdNextWrite();
  const { editor } = await openAndEdit('notes.md');
  await pressSave();
  await act(async () => {
    editor.dispatch({ changes: { from: 'original'.length, to: editor.state.doc.length, insert: '' } });
  });
  await finishSave();
  await advance(AUTOSAVE_WINDOW_MS * 2);
  expect(disk.get('notes.md')).toBe('original');
});

it('treats a saved CRLF file as saved', async () => {
  const { view } = await openAndEdit('notes.txt', undefined, 'one\r\ntwo');
  await pressSave();
  expect(disk.get('notes.txt')).toBe('one\r\ntwo my edit');
  view.rerender(scene('task-b'));
  expect(editorNodes()).toHaveLength(0);
});

it.each([
  ['stays open', ' later', 1],
  ['closes', '', 0],
])('%s after "Save" on close when the text typed meanwhile is "%s"', async (_result, typed, editors) => {
  const finishSave = holdNextWrite();
  const { tab, editor } = await openAndEdit('notes.txt');
  let closing!: Promise<unknown>;
  await act(async () => { closing = Promise.resolve(closeTab('task-a', tab.id)); });
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Save' })); });
  expect(writes()).toHaveLength(1);
  if (typed) await append(editor, typed);
  await finishSave();
  await act(async () => { await closing; });
  expect(editorNodes()).toHaveLength(editors);
  if (typed) expect(editor.state.doc.toString()).toBe('original my edit later');
});

it.each([
  [' later', 2, 'original my edit later'],
  ['', 1, 'original my edit'],
])('keeps text typed during an in-flight autosave when closing and choosing Save (typed: "%s")', async (typed, expectedWrites, expectedDisk) => {
  const finishFirstSave = holdNextWrite();
  const { tab, editor } = await openAndEdit('notes.md');
  await advance(AUTOSAVE_WINDOW_MS);
  expect(writes()).toHaveLength(1);
  expect(writes()[0]).toMatchObject({ content: 'original my edit' });
  if (typed) await append(editor, typed);
  let closing!: Promise<unknown>;
  await act(async () => { closing = Promise.resolve(closeTab('task-a', tab.id)); });
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Save' })); });
  await finishFirstSave();
  await act(async () => { await closing; });
  expect(editorNodes()).toHaveLength(0);
  expect(writes()).toHaveLength(expectedWrites);
  if (typed) expect(writes()[1]).toMatchObject({ content: expectedDisk });
  expect(disk.get('notes.md')).toBe(expectedDisk);
});
