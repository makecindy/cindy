// @vitest-environment jsdom

import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createElement, createRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileBodyView } from '@/features/cc-agent/workdir-browse/FileBodyView';
import { useFileContent } from '@/features/cc-agent/workdir-browse/hooks/useFileContent';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import {
  makeProjectDraftRightSidebarSessionId,
  setDraftRightSidebarComposerKey,
} from '@/features/cc-agent/newMakerDraftRightSidebar';
import { clearDraft, getDraft } from '@/lib/composerDraftStore';
import { SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL } from '../../shared/selectionContextMenu';
import '../../preload/sidebarWindowPreload';

const preloadMocks = vi.hoisted(() => ({
  expose: vi.fn(),
  writeFile: vi.fn(),
  readFile: vi.fn(),
  fileEvents: new Set<(event: { workdir: string; relPath: string }) => void>(),
  listeners: new Map<string, Set<(event: unknown, ...payload: unknown[]) => void>>(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: preloadMocks.expose },
  ipcRenderer: {
    sendSync: vi.fn(() => null),
    on: (channel: string, listener: (event: unknown, ...payload: unknown[]) => void) => {
      if (!preloadMocks.listeners.has(channel)) preloadMocks.listeners.set(channel, new Set());
      preloadMocks.listeners.get(channel)!.add(listener);
    },
    removeListener: (channel: string, listener: (event: unknown, ...payload: unknown[]) => void) =>
      preloadMocks.listeners.get(channel)?.delete(listener),
  },
}));

function emitAddToChat() {
  for (const listener of preloadMocks.listeners.get(SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL) ?? []) {
    listener({ sender: 'must stay in preload' }, 'unexpected payload');
  }
}

vi.mock('react-i18next', () => {
  const t = (key: string, values?: { message?: string }) => values?.message ? `${key}: ${values.message}` : key;
  return { useTranslation: () => ({ t, i18n: { language: 'en' } }) };
});
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/components/markdown/MermaidLightboxHost', () => ({ MermaidLightboxHost: () => null }));
vi.mock('@/components/markdown/MermaidSourceEditor', () => ({ MermaidSourceEditorHost: () => null }));
vi.mock('@/components/markdown/MarkdownImageLightboxHost', () => ({ MarkdownImageLightboxHost: () => null }));
vi.mock('@/features/cc-agent/workdir-browse/ImagePreview', () => ({ ImagePreview: ({ src, relPath }: { src: string; relPath: string }) => createElement('img', { src, alt: relPath }) }));
vi.mock('@/features/cc-agent/workdir-browse/PdfPreview', () => ({ PdfPreview: () => null }));
vi.mock('@/features/cc-agent/workdir-browse/DrawioPreview', () => ({ DrawioPreview: () => null }));
vi.mock('@/lib/fileBrowserTransport', () => ({
  fileBrowserApiFor: () => ({ writeFile: preloadMocks.writeFile, readFile: preloadMocks.readFile }),
  onFileTreeEventFor: (_deviceId: unknown, listener: (event: { workdir: string; relPath: string }) => void) => {
    preloadMocks.fileEvents.add(listener);
    return () => preloadMocks.fileEvents.delete(listener);
  },
}));

const sessionId = 'file-body-selection-quote';
const recoveredKey = 'remote-create-draft-f34d8b9e-74d4-46fc-8ee0-cade6cc07135';
const workdir = resolve(tmpdir(), 'cindy-file-body-selection-quote');
const projectSidebarId = makeProjectDraftRightSidebarSessionId(workdir);
const draftKeys = [sessionId, NEW_MAKER_DRAFT_KEY, recoveredKey, projectSidebarId];
const rect = new DOMRect(120, 100, 160, 20);
const rangeDescriptors = {
  getClientRects: Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects'),
  getBoundingClientRect: Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect'),
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('electronAPI', preloadMocks.expose.mock.calls.find(([name]) => name === 'electronAPI')![1]);
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true, value: () => [rect],
  });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true, value: () => rect,
  });
});

afterEach(() => {
  cleanup();
  draftKeys.forEach((key) => clearDraft(key));
  setDraftRightSidebarComposerKey(null);
  window.getSelection()?.removeAllRanges();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [key, descriptor] of Object.entries(rangeDescriptors)) {
    if (descriptor) Object.defineProperty(Range.prototype, key, descriptor);
    else Reflect.deleteProperty(Range.prototype, key);
  }
});

describe('FileBodyView selection quotes', () => {
  it.each([
    { action: 'button', place: 'a task', viewSessionId: sessionId, composerKey: sessionId },
    { action: 'native menu', place: 'a task', viewSessionId: sessionId, composerKey: sessionId },
    { action: 'button', place: 'the new-task project sidebar', viewSessionId: projectSidebarId, composerKey: NEW_MAKER_DRAFT_KEY },
    { action: 'native menu', place: 'the new-task project sidebar', viewSessionId: projectSidebarId, composerKey: NEW_MAKER_DRAFT_KEY },
    { action: 'button', place: 'the project sidebar of a recovered draft', viewSessionId: projectSidebarId, composerKey: recoveredKey },
    { action: 'button', place: 'a project sidebar in its own window', viewSessionId: projectSidebarId, composerKey: projectSidebarId },
  ])('adds the source slice, path and lines through the $action in $place', ({ action, viewSessionId, composerKey }) => {
    if (viewSessionId !== composerKey) setDraftRightSidebarComposerKey(composerKey);
    const tableSource = '| Name | Value |\n| --- | --- |\n| Ada | 1 |';
    const source = '# Notes\n\n' + tableSource + '\n\nAfter';
    const { container, unmount } = render(createElement(FileBodyView, {
      workdir,
      sessionId: viewSessionId,
      relPath: 'notes.md',
      content: {
        kind: 'text', relPath: 'notes.md', content: source,
        size: source.length, mtimeMs: 0, truncated: false,
      },
    }));
    const editor = container.querySelector<HTMLElement>('.cm-editor')!;
    const view = EditorView.findFromDOM(editor)!;
    const table = screen.getByRole('table');
    const from = source.indexOf(tableSource);
    act(() => {
      view.focus();
      view.dispatch({ selection: { anchor: from, head: from + tableSource.length } });
      vi.advanceTimersByTime(32);
    });

    const domRange = document.createRange();
    domRange.selectNodeContents(table);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(domRange);
    expect(view.hasFocus).toBe(true);
    expect(view.state.selection.main.empty).toBe(false);
    expect(selection.toString()).toContain('Ada');
    expect(selection.toString()).not.toBe(tableSource);

    fireEvent.mouseUp(table);
    act(() => { vi.advanceTimersByTime(16); });
    expect(selection.isCollapsed).toBe(false);
    expect(view.hasFocus).toBe(true);
    expect(view.state.selection.main.empty).toBe(false);
    expect(selection.toString()).not.toBe(tableSource);
    if (action === 'button') {
      const quoteButton = screen.getByRole('button', { name: 'chat.quote.addToChat' });
      fireEvent.mouseDown(quoteButton);
      fireEvent.click(quoteButton);
    } else {
      act(emitAddToChat);
    }

    expect(draftKeys.filter((key) => getDraft(key))).toEqual([composerKey]);
    expect(getDraft(composerKey)?.text?.content?.[0]?.content).toEqual([
      {
        type: 'composerQuote',
        attrs: { text: tableSource, sourcePath: 'notes.md', startLine: 3, endLine: 5 },
      },
    ]);
    expect(selection.isCollapsed).toBe(true);
    expect(screen.queryByRole('button', { name: 'chat.quote.addToChat' })).toBeNull();
    unmount();
    expect(preloadMocks.listeners.get(SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL)?.size).toBe(0);
  });

  it('keeps native-menu subscribers independent, strips IPC arguments and stops after unsubscribe', () => {
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = window.electronAPI.onSelectionContextMenuAddToChat(first);
    const offSecond = window.electronAPI.onSelectionContextMenuAddToChat(second);
    emitAddToChat();
    expect(first.mock.calls).toEqual([[]]);
    expect(second.mock.calls).toEqual([[]]);
    offFirst();
    emitAddToChat();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
    offSecond();
    emitAddToChat();
    expect(second).toHaveBeenCalledTimes(2);
  });
});

it('previews SVG by default and retains source edits across preview toggles', () => {
  const source = '<svg xmlns="http://www.w3.org/2000/svg"><text>before</text></svg>';
  const props = {
    workdir, relPath: 'drawing.svg',
    content: { kind: 'text' as const, relPath: 'drawing.svg', content: source, size: source.length, mtimeMs: 0, truncated: false },
  };
  const { container, rerender } = render(createElement(FileBodyView, props));
  expect(decodeURIComponent(screen.getByRole('img').getAttribute('src')!)).toContain(source);
  fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.source' }));
  expect(screen.queryByRole('img')).toBeNull();
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  const updated = source.replace('before', 'after');
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: updated } }));
  fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.rendered' }));
  expect(decodeURIComponent(screen.getByRole('img').getAttribute('src')!)).toContain(updated);
  fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.source' }));
  expect(view.state.doc.toString()).toBe(updated);
  rerender(createElement(FileBodyView, { ...props, jumpQuery: 'text', jumpLine: 1 }));
  expect(screen.queryByRole('img')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.rendered' }));
  expect(screen.getByRole('img')).toBeTruthy();
});

it.each([
  { mode: 'manual', target: 'b/note.md', reason: 'targetChanged' },
  { mode: 'autosave', target: 'b/note.md', reason: 'targetChanged' },
  { mode: 'autosave', target: 'a/note.md', reason: 'externalChangeBlocked' },
])('retains the draft and explains $reason on $mode', async ({ mode, target, reason }) => {
  preloadMocks.writeFile.mockClear();
  const ref = createRef<import('@/features/cc-agent/workdir-browse/FileBodyView').FileBodyHandle>();
  const props = {
    workdir, relPath: 'alias/note.md', ref,
    content: { kind: 'text' as const, relPath: 'alias/note.md', content: 'A',
      size: 1, mtimeMs: 1, truncated: false, resolvedPath: 'a/note.md' },
  };
  const { container, rerender } = render(createElement(FileBodyView, props));
  const editor = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => { editor.dispatch({ changes: { from: 1, insert: ' edited' } }); });
  rerender(createElement(FileBodyView, { ...props,
    content: { ...props.content, content: 'B', resolvedPath: target },
  }));
  if (mode === 'manual') {
    preloadMocks.writeFile.mockResolvedValueOnce({ ok: false, message: 'FILE_TARGET_CHANGED' });
    await act(async () => { expect(await ref.current!.save()).toBe(false); });
    expect(preloadMocks.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({
      content: 'A edited', expectedResolvedPath: 'a/note.md',
    }));
  } else {
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(preloadMocks.writeFile).not.toHaveBeenCalled();
  }
  expect(editor.state.doc.toString()).toBe('A edited');
  expect(ref.current!.isDirty()).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('ccAgent.workdirBrowse.fileBody.saveFailed');
  expect(screen.getByRole('alert').textContent).toContain(`ccAgent.workdirBrowse.fileBody.${reason}`);
});

it.each([
  { result: 'succeeds', receipt: { ok: true, size: 8, mtimeMs: 2, resolvedPath: 'a.txt' } },
  { result: 'fails', receipt: { ok: false, message: 'disk full' } },
])('leaves the next file alone when the save of the previous one $result late', async ({ receipt }) => {
  const pending = Promise.withResolvers<unknown>();
  preloadMocks.writeFile.mockReset().mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ ok: true, size: 8, mtimeMs: 3 });
  const ref = createRef<import('@/features/cc-agent/workdir-browse/FileBodyView').FileBodyHandle>();
  const onSaved = vi.fn();
  const props = (relPath: string, text: string) => ({
    workdir, relPath, ref, onSaved,
    content: { kind: 'text' as const, relPath, content: text, size: 1, mtimeMs: 1, truncated: false, resolvedPath: relPath },
  });
  const { container, rerender } = render(createElement(FileBodyView, props('a.txt', 'A')));
  const editorOf = () => EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => { editorOf().dispatch({ changes: { from: 1, insert: ' edited' } }); });
  let saved!: Promise<boolean>;
  act(() => { saved = ref.current!.save(); });
  rerender(createElement(FileBodyView, props('b.txt', 'B')));
  act(() => { editorOf().dispatch({ changes: { from: 1, insert: ' draft' } }); });
  await act(async () => { pending.resolve(receipt); });
  expect(await saved).toBe(false);
  expect(onSaved.mock.calls).toEqual(receipt.ok
    ? [[{ content: 'A edited', size: 8, mtimeMs: 2, truncated: false, resolvedPath: 'a.txt' }]]
    : []);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(editorOf().state.doc.toString()).toBe('B draft');
  expect(ref.current!.isDirty()).toBe(true);
  await act(async () => { expect(await ref.current!.save()).toBe(true); });
  expect(preloadMocks.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({
    relPath: 'b.txt', content: 'B draft', expectedResolvedPath: 'b.txt',
  }));
  expect(ref.current!.isDirty()).toBe(false);
});

it.each(['ssh', 'device'])('preserves the dirty editor when %s retargets to a large file', async (transport) => {
  const remoteHostId = transport === 'ssh' ? 'test-host' : null;
  const deviceId = transport === 'device' ? 'test-device' : null;
  const relPath = 'alias/large.md';
  const small = { relPath, content: 'A', size: 1, mtimeMs: 1, truncated: false, resolvedPath: 'a/large.md' };
  const large = { ...small, content: 'B', size: 3 * 1024 * 1024, truncated: true, resolvedPath: 'b/large.md' };
  preloadMocks.readFile.mockReset().mockResolvedValueOnce({ ok: true, data: small })
    .mockResolvedValue({ ok: true, data: large });
  preloadMocks.writeFile.mockReset().mockResolvedValue({ ok: false, message: 'FILE_TARGET_CHANGED' });
  const fetchRemote = vi.fn().mockResolvedValue({ ok: true, cachePath: resolve(workdir, 'large-cache.md') });
  vi.stubGlobal('electronAPI', {
    ...window.electronAPI,
    fileBrowser: {
      ...window.electronAPI.fileBrowser, cachePut: vi.fn(), fetchRemote,
      readCached: vi.fn().mockResolvedValue({ ok: true, content: 'B', truncated: true }),
    },
  });
  const ref = createRef<import('@/features/cc-agent/workdir-browse/FileBodyView').FileBodyHandle>();
  function Preview() {
    const { content } = useFileContent(workdir, relPath, remoteHostId, deviceId);
    return createElement(FileBodyView, { workdir, relPath, remoteHostId, deviceId, ref, content });
  }
  const mounted = render(createElement(Preview));
  await act(async () => {});
  const editorNode = mounted.container.querySelector<HTMLElement>('.cm-editor')!;
  const editor = EditorView.findFromDOM(editorNode)!;
  act(() => { editor.dispatch({ changes: { from: 1, insert: ' edited' } }); });
  await act(async () => {
    for (const listener of preloadMocks.fileEvents) listener({ workdir, relPath: 'alias' });
  });
  expect(mounted.container.querySelector('.cm-editor')).toBe(editorNode);
  expect(editor.state.doc.toString()).toBe('A edited');
  expect(ref.current!.isDirty()).toBe(true);
  expect(fetchRemote).not.toHaveBeenCalled();
  await act(async () => { expect(await ref.current!.save()).toBe(false); });
  expect(preloadMocks.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({
    remoteHostId, content: 'A edited', expectedResolvedPath: 'a/large.md',
  }));
  expect(screen.getByRole('alert').textContent).toContain('ccAgent.workdirBrowse.fileBody.targetChanged');
  expect(editor.state.doc.toString()).toBe('A edited');
  mounted.unmount();
  render(createElement(Preview));
  await act(async () => {});
  expect(fetchRemote).toHaveBeenCalledTimes(1);
  expect(fetchRemote).toHaveBeenCalledWith(expect.objectContaining({ relPath, size: large.size, remoteHostId, deviceId }));
});

it.each([false, true])('rechecks a hidden document and keeps its editor (dirty=%s)', async dirty => {
  const relPath = 'resume.txt';
  const response = (content: string) => ({ ok: true, data: { relPath, content, size: content.length, mtimeMs: 1, truncated: false } });
  preloadMocks.readFile.mockReset().mockResolvedValueOnce(response('A')).mockResolvedValue(response('B'));
  preloadMocks.writeFile.mockReset();
  const ref = createRef<import('@/features/cc-agent/workdir-browse/FileBodyView').FileBodyHandle>();
  function Preview({ visible }: { visible: boolean }) {
    const { content } = useFileContent(workdir, relPath, null, null, visible);
    return createElement(FileBodyView, { workdir, relPath, ref, content });
  }
  const mounted = render(createElement(Preview, { visible: true }));
  await act(async () => {});
  const node = mounted.container.querySelector<HTMLElement>('.cm-editor')!;
  const editor = EditorView.findFromDOM(node)!;
  if (dirty) act(() => { editor.dispatch({ changes: { from: 1, insert: ' draft' } }); });
  mounted.rerender(createElement(Preview, { visible: false }));
  await act(async () => {
    for (const listener of preloadMocks.fileEvents) listener({ workdir, relPath });
  });
  expect(preloadMocks.readFile).toHaveBeenCalledTimes(1);
  mounted.rerender(createElement(Preview, { visible: true }));
  await act(async () => {});
  expect(preloadMocks.readFile).toHaveBeenCalledTimes(2);
  expect(mounted.container.querySelector('.cm-editor')).toBe(node);
  expect(editor.state.doc.toString()).toBe(dirty ? 'A draft' : 'B');
  expect(ref.current!.isDirty()).toBe(dirty);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(preloadMocks.writeFile).not.toHaveBeenCalled();
});

it.each(['changed', 'unchanged', 'unreadable'])('resumes Markdown autosave only after checking the disk (%s)', async outcome => {
  const relPath = 'draft.md';
  const response = (text: string) => ({ ok: true, data: { relPath, content: text, size: text.length, mtimeMs: 1, truncated: false } });
  const recheck = Promise.withResolvers<unknown>();
  preloadMocks.readFile.mockReset().mockResolvedValueOnce(response('A')).mockReturnValueOnce(recheck.promise);
  preloadMocks.writeFile.mockReset().mockResolvedValue({ ok: true, size: 7, mtimeMs: 2 });
  function Preview({ visible }: { visible: boolean }) {
    const file = useFileContent(workdir, relPath, null, null, visible);
    return createElement(FileBodyView, { workdir, relPath, content: file.content, visible, autosaveReady: file.autosaveReady, onSaved: file.setLocal });
  }
  const view = render(createElement(Preview, { visible: true }));
  await act(async () => {});
  const editor = EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => { editor.dispatch({ changes: { from: 1, insert: ' draft' } }); });
  view.rerender(createElement(Preview, { visible: false }));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(preloadMocks.writeFile).not.toHaveBeenCalled();
  view.rerender(createElement(Preview, { visible: true }));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(preloadMocks.readFile).toHaveBeenCalledTimes(2);
  expect(preloadMocks.writeFile).not.toHaveBeenCalled();
  await act(async () => {
    recheck.resolve(outcome === 'unreadable' ? { ok: false, code: 'NOT_FOUND' } : response(outcome === 'changed' ? 'B' : 'A'));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(editor.state.doc.toString()).toBe('A draft');
  if (outcome === 'unchanged') {
    expect(preloadMocks.writeFile).toHaveBeenCalledTimes(1);
    expect(preloadMocks.writeFile).toHaveBeenCalledWith(expect.objectContaining({ relPath, content: 'A draft' }));
  } else {
    expect(preloadMocks.writeFile).not.toHaveBeenCalled();
    if (outcome === 'changed') expect(screen.getByRole('alert').textContent).toContain('externalChangeBlocked');
  }
});

it('explains in the interface language why a non-UTF-8 file cannot be saved', async () => {
  const ref = createRef<import('@/features/cc-agent/workdir-browse/FileBodyView').FileBodyHandle>();
  const { container } = render(createElement(FileBodyView, {
    workdir, relPath: 'list.csv', ref,
    content: { kind: 'text', relPath: 'list.csv', content: 'A', size: 1, mtimeMs: 1, truncated: false },
  }));
  const editor = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => { editor.dispatch({ changes: { from: 1, insert: ' edited' } }); });
  preloadMocks.writeFile.mockResolvedValueOnce({
    ok: false, message: 'Error: FILE_NOT_UTF8: refusing to overwrite list.csv',
  });
  await act(async () => { expect(await ref.current!.save()).toBe(false); });
  expect(screen.getByRole('alert').textContent).toContain('ccAgent.workdirBrowse.fileBody.notUtf8');
  expect(editor.state.doc.toString()).toBe('A edited');
});

it('shows a file that is not UTF-8 read-only and never writes it', async () => {
  const relPath = 'legacy.md';
  const data = { relPath, content: '\uFFFD\uFFFD body', size: 9, mtimeMs: 1, truncated: false, notUtf8: true };
  preloadMocks.readFile.mockReset().mockResolvedValueOnce({ ok: true, data })
    .mockResolvedValue({ ok: true, data: { ...data, content: 'converted', notUtf8: false } });
  preloadMocks.writeFile.mockReset();
  const ref = createRef<import('@/features/cc-agent/workdir-browse/FileBodyView').FileBodyHandle>();
  function Preview() {
    const file = useFileContent(workdir, relPath);
    return createElement(FileBodyView, { workdir, relPath, ref, content: file.content, onSaved: file.setLocal });
  }
  const { container } = render(createElement(Preview));
  await act(async () => {});
  const notice = 'ccAgent.workdirBrowse.fileBody.notUtf8Notice';
  const editor = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  expect(screen.getByText(notice)).toBeTruthy();
  expect(editor.state.facet(EditorView.editable)).toBe(false);
  act(() => { editor.dispatch({ changes: { from: 0, insert: 'x' } }); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => { expect(await ref.current!.save()).toBe(false); });
  expect(preloadMocks.writeFile).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('ccAgent.workdirBrowse.fileBody.notUtf8');
  await act(async () => {
    for (const listener of preloadMocks.fileEvents) listener({ workdir, relPath });
  });
  expect(screen.queryByText(notice)).toBeNull();
  expect(editor.state.doc.toString()).toBe('converted');
  expect(editor.state.facet(EditorView.editable)).toBe(true);
});

it.each([false, true])('stops editing when the open file changes to another encoding (dirty=%s)', async dirty => {
  preloadMocks.writeFile.mockReset();
  const ref = createRef<import('@/features/cc-agent/workdir-browse/FileBodyView').FileBodyHandle>();
  const content = { kind: 'text' as const, relPath: 'note.txt', content: 'A', size: 1, mtimeMs: 1, truncated: false, notUtf8: false };
  const props = { workdir, relPath: 'note.txt', ref, content };
  const { container, rerender } = render(createElement(FileBodyView, props));
  const editor = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  expect(editor.state.facet(EditorView.editable)).toBe(true);
  if (dirty) act(() => { editor.dispatch({ changes: { from: 1, insert: ' draft' } }); });
  rerender(createElement(FileBodyView, { ...props, content: { ...content, content: 'A\uFFFD', notUtf8: true } }));
  expect(editor.state.facet(EditorView.editable)).toBe(false);
  expect(editor.state.doc.toString()).toBe(dirty ? 'A draft' : 'A\uFFFD');
  await act(async () => { expect(await ref.current!.save()).toBe(!dirty); });
  expect(preloadMocks.writeFile).not.toHaveBeenCalled();
});

it.each([
  { notUtf8: true, cached: 0 },
  { notUtf8: false, cached: 1 },
])('keeps a local copy of remote text only when it is exact (notUtf8=$notUtf8)', async ({ notUtf8, cached }) => {
  const relPath = `copy-${notUtf8}.txt`;
  preloadMocks.readFile.mockReset().mockResolvedValue({ ok: true,
    data: { relPath, content: 'A', size: 1, mtimeMs: 1, truncated: false, notUtf8 } });
  const cachePut = vi.fn();
  vi.stubGlobal('electronAPI', { ...window.electronAPI, fileBrowser: { ...window.electronAPI.fileBrowser, cachePut } });
  function Preview() {
    return createElement(FileBodyView, { workdir, relPath, content: useFileContent(workdir, relPath, 'test-host').content });
  }
  render(createElement(Preview));
  await act(async () => {});
  expect(cachePut).toHaveBeenCalledTimes(cached);
});
