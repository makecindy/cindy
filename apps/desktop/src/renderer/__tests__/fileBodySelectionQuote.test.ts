// @vitest-environment jsdom

import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createElement, createRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileBodyView } from '@/features/cc-agent/workdir-browse/FileBodyView';
import { useFileContent } from '@/features/cc-agent/workdir-browse/hooks/useFileContent';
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
const workdir = resolve(tmpdir(), 'cindy-file-body-selection-quote');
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
  clearDraft(sessionId);
  window.getSelection()?.removeAllRanges();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const [key, descriptor] of Object.entries(rangeDescriptors)) {
    if (descriptor) Object.defineProperty(Range.prototype, key, descriptor);
    else Reflect.deleteProperty(Range.prototype, key);
  }
});

describe('FileBodyView selection quotes', () => {
  it.each(['button', 'native menu'])('adds the source slice, path and lines through the %s', (action) => {
    const tableSource = '| Name | Value |\n| --- | --- |\n| Ada | 1 |';
    const source = '# Notes\n\n' + tableSource + '\n\nAfter';
    const { container, unmount } = render(createElement(FileBodyView, {
      workdir,
      sessionId,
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

    expect(getDraft(sessionId)?.text?.content?.[0]?.content).toEqual([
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

async function mountEditedFile(relPath: string) {
  const ref = createRef<import('@/features/cc-agent/workdir-browse/FileBodyView').FileBodyHandle>();
  const gate = Promise.withResolvers<unknown>();
  preloadMocks.readFile.mockReset().mockImplementation(async ({ relPath: path }) => ({
    ok: true,
    data: { relPath: path, content: 'A\r\nB', size: 4, mtimeMs: 1, truncated: false, resolvedPath: path },
  }));
  preloadMocks.writeFile.mockReset().mockReturnValueOnce(gate.promise)
    .mockResolvedValue({ ok: true, size: 6, mtimeMs: 3 });
  function Preview({ path }: { path: string }) {
    const file = useFileContent(workdir, path);
    return createElement(FileBodyView, { workdir, relPath: path, ref, content: file.content, onSaved: file.setLocal });
  }
  const mounted = render(createElement(Preview, { path: relPath }));
  await act(async () => {});
  const editor = () => {
    const node = mounted.container.querySelector<HTMLElement>('.cm-editor');
    expect(node).not.toBeNull();
    return EditorView.findFromDOM(node!)!;
  };
  act(() => editor().dispatch({ changes: { from: 3, insert: '1' } }));
  return { ref, gate, editor, switchFile: (path: string) => mounted.rerender(createElement(Preview, { path })) };
}

it.each(['append', 'undo'])('preserves a Markdown %s during a pending autosave and persists it next', async action => {
  const relPath = `pending-${action}.md`;
  const { ref, gate, editor } = await mountEditedFile(relPath);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(preloadMocks.writeFile).toHaveBeenCalledWith(expect.objectContaining({ relPath, content: 'A\r\nB1' }));
  const suffix = action === 'append' ? '12' : '';
  act(() => editor().dispatch({ changes: { from: 3, to: 4, insert: suffix } }));
  if (action === 'undo') {
    preloadMocks.readFile.mockResolvedValueOnce({
      ok: true, data: { relPath, content: 'A\r\nB1', size: 5, mtimeMs: 2, truncated: false, resolvedPath: relPath },
    });
    await act(async () => {
      for (const listener of preloadMocks.fileEvents) listener({ workdir, relPath });
    });
    expect(editor().state.doc.toString()).toBe('A\nB');
    expect(ref.current!.isDirty()).toBe(true);
  }
  await act(async () => { gate.resolve({ ok: true, size: 5, mtimeMs: 2 }); });
  expect(editor().state.doc.toString()).toBe('A\nB' + suffix);
  expect(ref.current!.isDirty()).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(preloadMocks.writeFile).toHaveBeenCalledTimes(2);
  expect(preloadMocks.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({ relPath, content: 'A\r\nB' + suffix }));
  expect(ref.current!.isDirty()).toBe(false);
});

it('waits for a pending autosave instead of issuing a second write on save and switch', async () => {
  const { ref, gate } = await mountEditedFile('shared.md');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  let save!: Promise<boolean>;
  act(() => { save = ref.current!.save(); });
  expect(preloadMocks.writeFile).toHaveBeenCalledTimes(1);
  await act(async () => {
    gate.resolve({ ok: true, size: 5, mtimeMs: 2 });
    expect(await save).toBe(true);
  });
  expect(ref.current!.isDirty()).toBe(false);
});

it('does not grant a file switch if the user keeps editing during a manual save', async () => {
  const { ref, gate, editor } = await mountEditedFile('manual.txt');
  let save!: Promise<boolean>;
  act(() => { save = ref.current!.save(); });
  act(() => editor().dispatch({ changes: { from: 4, insert: '2' } }));
  await act(async () => {
    gate.resolve({ ok: true, size: 5, mtimeMs: 2 });
    expect(await save).toBe(false);
  });
  expect(editor().state.doc.toString()).toBe('A\nB12');
  expect(ref.current!.isDirty()).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(preloadMocks.writeFile).toHaveBeenCalledTimes(1);
  await act(async () => { expect(await ref.current!.save()).toBe(true); });
  expect(preloadMocks.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({ content: 'A\r\nB12' }));
  expect(ref.current!.isDirty()).toBe(false);
});

it.each(['success', 'error'])('ignores a late save %s after switching files', async outcome => {
  const { ref, gate, editor, switchFile } = await mountEditedFile(`first-${outcome}.md`);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(preloadMocks.writeFile).toHaveBeenCalledTimes(1);
  const relPath = `second-${outcome}.txt`;
  await act(async () => { switchFile(relPath); });
  act(() => editor().dispatch({ changes: { from: 3, insert: '2' } }));
  await act(async () => {
    if (outcome === 'success') gate.resolve({ ok: true, size: 5, mtimeMs: 2 });
    else gate.reject(new Error('first file failed'));
  });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(editor().state.doc.toString()).toBe('A\nB2');
  expect(ref.current!.isDirty()).toBe(true);
  await act(async () => { expect(await ref.current!.save()).toBe(true); });
  expect(preloadMocks.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({
    relPath, content: 'A\r\nB2', expectedResolvedPath: relPath,
  }));
});

async function reportExternalChangeOnDisk(relPath: string, content: string, mtimeMs = 5) {
  preloadMocks.readFile.mockResolvedValueOnce({
    ok: true, data: { relPath, content, size: content.length, mtimeMs, truncated: false, resolvedPath: relPath },
  });
  await act(async () => {
    for (const listener of preloadMocks.fileEvents) listener({ workdir, relPath });
  });
}

it('keeps an external change reported during a pending autosave and blocks the follow-up save', async () => {
  const relPath = 'external-during-autosave.md';
  const { ref, gate, editor } = await mountEditedFile(relPath);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(preloadMocks.writeFile).toHaveBeenCalledTimes(1);
  act(() => editor().dispatch({ changes: { from: 4, insert: '2' } }));
  await reportExternalChangeOnDisk(relPath, 'EXTERNAL');

  await act(async () => { gate.resolve({ ok: true, size: 5, mtimeMs: 2 }); });
  expect(editor().state.doc.toString()).toBe('A\nB12');
  expect(ref.current!.isDirty()).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('externalChangeBlocked');
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(preloadMocks.writeFile).toHaveBeenCalledTimes(1);

  await act(async () => { expect(await ref.current!.save()).toBe(true); });
  expect(preloadMocks.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({ relPath, content: 'A\r\nB12' }));
  expect(ref.current!.isDirty()).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps the draft unsaved when an external change lands during a manual save', async () => {
  const relPath = 'external-during-manual.txt';
  const { ref, gate } = await mountEditedFile(relPath);
  let save!: Promise<boolean>;
  act(() => { save = ref.current!.save(); });
  await reportExternalChangeOnDisk(relPath, 'EXTERNAL');

  await act(async () => {
    gate.resolve({ ok: true, size: 5, mtimeMs: 2 });
    expect(await save).toBe(false);
  });
  expect(ref.current!.isDirty()).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('externalChangeBlocked');

  await act(async () => { expect(await ref.current!.save()).toBe(true); });
  expect(preloadMocks.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({ relPath, content: 'A\r\nB1' }));
  expect(ref.current!.isDirty()).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('treats the watcher echo of its own write as no external change', async () => {
  const relPath = 'own-echo.txt';
  const { ref, gate } = await mountEditedFile(relPath);
  let save!: Promise<boolean>;
  act(() => { save = ref.current!.save(); });
  await reportExternalChangeOnDisk(relPath, 'A\r\nB1', 2);

  await act(async () => {
    gate.resolve({ ok: true, size: 5, mtimeMs: 2 });
    expect(await save).toBe(true);
  });
  expect(ref.current!.isDirty()).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();
});
