// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { FileBodyView, type FileBodyHandle } from '../FileBodyView';
import { useFileContent } from '../hooks/useFileContent';
import { invalidateWorkdirCache } from '../lib/fileContentCache';

const AUTOSAVE_DELAY_MS = 900;
const WORKDIR_A = '/project-a';
const WORKDIR_B = '/project-b';
const NOTES_MD = 'notes.md';
const OTHER_MD = 'other.md';

const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
const disk = new Map<string, string>();
const writeFile = vi.fn();
const readFile = vi.fn();
let fileTreeListeners = new Set<(event: { workdir: string; relPath: string }) => void>();
let bodyHandleRef: FileBodyHandle | null = null;
let latestAutosaveReady = true;
let latestSetLocal: ((data: {
  content: string;
  size: number;
  mtimeMs: number;
  truncated: boolean;
  resolvedPath?: string;
}) => void) | null = null;

function diskKey(workdir: string, relPath: string): string {
  return `${workdir}::${relPath}`;
}

function emitFileChange(workdir: string, relPath: string) {
  for (const listener of [...fileTreeListeners]) {
    listener({ workdir, relPath });
  }
}

function FileEditorHarness({
  workdir = WORKDIR_A,
  relPath = NOTES_MD,
  visible = true,
}: {
  workdir?: string;
  relPath?: string | null;
  visible?: boolean;
}) {
  const { content, autosaveReady, setLocal } = useFileContent(workdir, relPath, null, null, visible);
  latestAutosaveReady = autosaveReady;
  latestSetLocal = setLocal;
  const ref = useRef<FileBodyHandle>(null);
  return (
    <FileBodyView
      ref={(handle) => {
        ref.current = handle;
        bodyHandleRef = handle;
      }}
      workdir={workdir}
      relPath={relPath}
      content={content}
      autosaveReady={autosaveReady}
      onSaved={setLocal}
      visible={visible}
    />
  );
}

async function getEditor(): Promise<EditorView> {
  const node = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('.cm-editor');
    expect(found).not.toBeNull();
    return found!;
  });
  return EditorView.findFromDOM(node)!;
}

const append = (editor: EditorView, insert: string) =>
  act(async () => {
    editor.dispatch({ changes: { from: editor.state.doc.length, insert } });
  });

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

const pressSave = () => {
  const mac = getAppShortcutPlatform() === 'darwin';
  return act(async () => {
    fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', ctrlKey: !mac, metaKey: mac });
  });
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function okRead(relPath: string, content: string, mtimeMs = 1) {
  return {
    ok: true as const,
    data: {
      kind: 'text' as const,
      relPath,
      content,
      size: content.length,
      mtimeMs,
      truncated: false,
    },
  };
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await i18n.changeLanguage('en');
  disk.clear();
  disk.set(diskKey(WORKDIR_A, NOTES_MD), '# Title\ninitial');
  disk.set(diskKey(WORKDIR_A, OTHER_MD), '# Other\nbody');
  disk.set(diskKey(WORKDIR_B, NOTES_MD), '# Project B\nbody');
  invalidateWorkdirCache(`local:${WORKDIR_A}`);
  invalidateWorkdirCache(`local:${WORKDIR_B}`);
  fileTreeListeners = new Set();
  bodyHandleRef = null;
  latestAutosaveReady = true;
  latestSetLocal = null;

  writeFile.mockReset();
  writeFile.mockImplementation(async ({ workdir, relPath, content }: {
    workdir: string;
    relPath: string;
    content: string;
  }) => {
    disk.set(diskKey(workdir, relPath), content);
    return { ok: true, size: content.length, mtimeMs: Date.now() };
  });

  readFile.mockReset();
  readFile.mockImplementation(async ({ workdir, relPath }: { workdir: string; relPath: string }) => {
    const text = disk.get(diskKey(workdir, relPath)) ?? '';
    return okRead(relPath, text);
  });

  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => [],
      startWatch: vi.fn(),
      stopWatch: vi.fn(),
      onEvent: (cb: (event: { workdir: string; relPath: string }) => void) => {
        fileTreeListeners.add(cb);
        return () => {
          fileTreeListeners.delete(cb);
        };
      },
      stat: async ({ relPath }: { relPath: string }) => ({ relPath, type: 'file', mtimeMs: 1, size: 15 }),
      readFile,
      cachePut: async () => undefined,
      writeFile,
    },
    search: { onEvent: () => () => {} },
    onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (scrollToDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollToDescriptor);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
});

describe('FileBodyView + useFileContent save and re-read synchronization', () => {
  it('recovers an unreadable image on a later change without polling or reopening it', async () => {
    const relPath = 'gallery/sunrise.png';
    readFile.mockResolvedValue({ ok: false, code: 'READ_FAILED', message: 'temporarily unavailable' });
    render(<FileEditorHarness relPath={relPath} />);
    await screen.findByTitle('temporarily unavailable');

    await act(async () => emitFileChange(WORKDIR_A, relPath));
    await advance(5_000);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(screen.getByTitle('temporarily unavailable')).toBeTruthy();

    readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
    await act(async () => emitFileChange(WORKDIR_A, relPath));
    expect(screen.getByRole('img', { name: 'sunrise.png' })).toBeTruthy();
    expect(screen.queryByTitle('temporarily unavailable')).toBeNull();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('ignores a late image stat after switching from a failed preview to a text file', async () => {
    const relPath = 'gallery/sunrise.png';
    const stat = deferred<Awaited<ReturnType<typeof window.electronAPI.fileBrowser.stat>>>();
    const lookup = vi.spyOn(window.electronAPI.fileBrowser, 'stat').mockReturnValueOnce(stat.promise);
    readFile.mockResolvedValueOnce({ ok: false, code: 'READ_FAILED', message: 'temporarily unavailable' })
      .mockResolvedValueOnce({ ok: false, code: 'BINARY_FILE' });
    const view = render(<FileEditorHarness relPath={relPath} />);
    try {
      await screen.findByTitle('temporarily unavailable');
      await act(async () => emitFileChange(WORKDIR_A, relPath));
      expect(lookup).toHaveBeenCalledTimes(1);
      view.rerender(<FileEditorHarness relPath={NOTES_MD} />);
      await getEditor();
    } finally {
      await act(async () => stat.resolve({ relPath, type: 'file', mtimeMs: 1, size: 15 }));
      lookup.mockRestore();
    }
    expect((await getEditor()).state.doc.toString()).toContain('initial');
    expect(screen.queryByRole('img', { name: 'sunrise.png' })).toBeNull();
  });

  it('keeps newly typed text and dirty flag after an in-flight autosave succeeds, then persists it', async () => {
    const firstSave = deferred<{ ok: true; size: number; mtimeMs: number }>();
    writeFile.mockImplementationOnce(({ workdir, relPath, content }: {
      workdir: string;
      relPath: string;
      content: string;
    }) => {
      disk.set(diskKey(workdir, relPath), content);
      return firstSave.promise;
    });

    render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    await append(editor, ' part1');
    expect(bodyHandleRef?.isDirty()).toBe(true);

    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile.mock.calls[0][0].content).toBe('# Title\ninitial part1');

    await append(editor, ' part2');
    expect(editor.state.doc.toString()).toBe('# Title\ninitial part1 part2');
    expect(bodyHandleRef?.isDirty()).toBe(true);

    await act(async () => {
      firstSave.resolve({ ok: true, size: 21, mtimeMs: 2 });
    });

    expect(editor.state.doc.toString()).toBe('# Title\ninitial part1 part2');
    expect(bodyHandleRef?.isDirty()).toBe(true);

    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(disk.get(diskKey(WORKDIR_A, NOTES_MD))).toBe('# Title\ninitial part1 part2');
    expect(editor.state.doc.toString()).toBe('# Title\ninitial part1 part2');
    expect(bodyHandleRef?.isDirty()).toBe(false);
  });

  it('keeps newly typed text and dirty flag when an in-flight autosave fails', async () => {
    const failedSave = deferred<{ ok: false; message: string }>();
    writeFile.mockImplementationOnce(() => failedSave.promise);

    render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    await append(editor, ' part1');
    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(writeFile).toHaveBeenCalledTimes(1);

    await append(editor, ' part2');
    await act(async () => {
      failedSave.resolve({ ok: false, message: 'EACCES: permission denied' });
    });

    expect(editor.state.doc.toString()).toBe('# Title\ninitial part1 part2');
    expect(bodyHandleRef?.isDirty()).toBe(true);
    expect(screen.getByRole('alert').textContent).toContain('EACCES');
  });

  it('pauses autosave while a watcher re-read is in flight and discards stale re-read after a manual save (Cmd/Ctrl+S)', async () => {
    render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    await append(editor, ' part1');
    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(disk.get(diskKey(WORKDIR_A, NOTES_MD))).toBe('# Title\ninitial part1');

    const staleReread = deferred<ReturnType<typeof okRead>>();
    const followUpReread = deferred<ReturnType<typeof okRead>>();
    readFile
      .mockImplementationOnce(() => staleReread.promise)
      .mockImplementationOnce(() => followUpReread.promise);

    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    expect(latestAutosaveReady).toBe(false);

    await append(editor, ' part2');
    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(writeFile).toHaveBeenCalledTimes(1);

    await pressSave();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(2));
    expect(disk.get(diskKey(WORKDIR_A, NOTES_MD))).toBe('# Title\ninitial part1 part2');
    expect(bodyHandleRef?.isDirty()).toBe(false);
    expect(latestAutosaveReady).toBe(false);

    await act(async () => {
      staleReread.resolve(okRead(NOTES_MD, '# Title\ninitial part1', 2));
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
    expect(editor.state.doc.toString()).toBe('# Title\ninitial part1 part2');
    expect(latestAutosaveReady).toBe(false);

    await act(async () => {
      followUpReread.resolve(okRead(NOTES_MD, '# Title\ninitial part1 part2', 3));
    });
    await waitFor(() => expect(latestAutosaveReady).toBe(true));
    expect(editor.state.doc.toString()).toBe('# Title\ninitial part1 part2');
  });

  it('prevents an in-flight initial read from overwriting content applied by setLocal', async () => {
    const slowInitial = deferred<ReturnType<typeof okRead>>();
    const followUp = deferred<ReturnType<typeof okRead>>();
    readFile
      .mockImplementationOnce(() => slowInitial.promise)
      .mockImplementationOnce(() => followUp.promise);

    render(<FileEditorHarness />);
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));

    await act(async () => {
      latestSetLocal?.({
        content: '# Saved locally',
        size: 15,
        mtimeMs: 2,
        truncated: false,
      });
    });

    const editor = await getEditor();
    expect(editor.state.doc.toString()).toBe('# Saved locally');
    expect(latestAutosaveReady).toBe(false);

    await act(async () => {
      slowInitial.resolve(okRead(NOTES_MD, '# Stale initial', 1));
    });
    expect(editor.state.doc.toString()).toBe('# Saved locally');

    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    await act(async () => {
      followUp.resolve(okRead(NOTES_MD, '# Saved locally', 2));
    });
    await waitFor(() => expect(latestAutosaveReady).toBe(true));
    expect(editor.state.doc.toString()).toBe('# Saved locally');
  });

  it('surfaces newer external disk content after a late save receipt when editor has no unsaved edits', async () => {
    const delayedSave = deferred<{ ok: true; size: number; mtimeMs: number }>();
    writeFile.mockImplementationOnce(({ workdir, relPath, content }: {
      workdir: string;
      relPath: string;
      content: string;
    }) => {
      disk.set(diskKey(workdir, relPath), content);
      return delayedSave.promise;
    });

    render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    await append(editor, ' v1');
    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(writeFile).toHaveBeenCalledTimes(1);

    disk.set(diskKey(WORKDIR_A, NOTES_MD), '# Title\nexternal v2');
    const inFlightReread = deferred<ReturnType<typeof okRead>>();
    const verifyReread = deferred<ReturnType<typeof okRead>>();
    readFile
      .mockImplementationOnce(() => inFlightReread.promise)
      .mockImplementationOnce(() => verifyReread.promise);

    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));

    await act(async () => {
      delayedSave.resolve({ ok: true, size: 18, mtimeMs: 2 });
    });
    expect(bodyHandleRef?.isDirty()).toBe(false);
    expect(latestAutosaveReady).toBe(false);

    await act(async () => {
      inFlightReread.resolve(okRead(NOTES_MD, '# Title\nexternal v2', 3));
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
    expect(latestAutosaveReady).toBe(false);

    await act(async () => {
      verifyReread.resolve(okRead(NOTES_MD, '# Title\nexternal v2', 3));
    });
    await waitFor(() => expect(latestAutosaveReady).toBe(true));
    expect(editor.state.doc.toString()).toBe('# Title\nexternal v2');
    expect(bodyHandleRef?.isDirty()).toBe(false);
  });

  it('preserves user edits and blocks overwriting external content after a late save receipt when editor is dirty', async () => {
    const delayedSave = deferred<{ ok: true; size: number; mtimeMs: number }>();
    writeFile.mockImplementationOnce(({ workdir, relPath, content }: {
      workdir: string;
      relPath: string;
      content: string;
    }) => {
      disk.set(diskKey(workdir, relPath), content);
      return delayedSave.promise;
    });

    render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    await append(editor, ' v1');
    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(writeFile).toHaveBeenCalledTimes(1);

    await append(editor, ' user-extra');
    disk.set(diskKey(WORKDIR_A, NOTES_MD), '# Title\nexternal v2');
    const inFlightReread = deferred<ReturnType<typeof okRead>>();
    const verifyReread = deferred<ReturnType<typeof okRead>>();
    readFile
      .mockImplementationOnce(() => inFlightReread.promise)
      .mockImplementationOnce(() => verifyReread.promise);

    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));

    await act(async () => {
      delayedSave.resolve({ ok: true, size: 18, mtimeMs: 2 });
    });
    expect(bodyHandleRef?.isDirty()).toBe(true);
    expect(latestAutosaveReady).toBe(false);

    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(writeFile).toHaveBeenCalledTimes(1);

    await act(async () => {
      inFlightReread.resolve(okRead(NOTES_MD, '# Title\nexternal v2', 3));
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));

    await act(async () => {
      verifyReread.resolve(okRead(NOTES_MD, '# Title\nexternal v2', 3));
    });
    await waitFor(() => expect(latestAutosaveReady).toBe(true));

    expect(editor.state.doc.toString()).toBe('# Title\ninitial v1 user-extra');
    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(disk.get(diskKey(WORKDIR_A, NOTES_MD))).toBe('# Title\nexternal v2');
    expect(editor.state.doc.toString()).toBe('# Title\ninitial v1 user-extra');
    expect(screen.getByRole('alert').textContent).toContain('The file changed on disk');
  });

  const failedReads = {
    'returns an error': async () => ({ ok: false, code: 'READ_FAILED', message: 'EBUSY' }),
    throws: async () => { throw new Error('IPC read timeout'); },
  };
  it.each(Object.entries(failedReads).flatMap(([label, fail]) =>
    [false, true].map((external) => ({ label, fail, external })),
  ))('checks the disk again before autosaving when a re-read $label (changed outside=$external)', async ({ fail, external }) => {
    render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    if (external) disk.set(diskKey(WORKDIR_A, NOTES_MD), '# Title\nexternal');
    readFile.mockImplementationOnce(fail).mockImplementationOnce(fail);
    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await append(editor, ' mine');
    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(latestAutosaveReady).toBe(false);
    expect(writeFile).not.toHaveBeenCalled();

    await advance(3_000);
    expect(latestAutosaveReady).toBe(true);
    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(editor.state.doc.toString()).toBe('# Title\ninitial mine');
    expect(readFile).toHaveBeenCalledTimes(4);
    if (external) {
      expect(writeFile).not.toHaveBeenCalled();
      expect(disk.get(diskKey(WORKDIR_A, NOTES_MD))).toBe('# Title\nexternal');
      expect(screen.getByRole('alert').textContent).toContain('The file changed on disk');
    } else {
      expect(disk.get(diskKey(WORKDIR_A, NOTES_MD))).toBe('# Title\ninitial mine');
      expect(bodyHandleRef?.isDirty()).toBe(false);
    }
  });

  it('does not autosave text over a file that became binary', async () => {
    render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    readFile.mockImplementation(async () => ({ ok: false, code: 'BINARY_FILE' }));
    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await append(editor, ' mine');
    await advance(10_000);
    expect(writeFile).not.toHaveBeenCalled();
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it.each(['hide', 'switch', 'unmount'] as const)('slows down retries and stops them on %s', async (action) => {
    const view = render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    readFile.mockImplementation(async ({ relPath }: { relPath: string }) => relPath === NOTES_MD
      ? { ok: false, code: 'READ_FAILED', message: 'EBUSY' } : okRead(relPath, '# Other\nbody'));
    const notesReads = () => readFile.mock.calls.filter(([request]) => request.relPath === NOTES_MD).length;
    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await advance(100_000);
    const reads = notesReads();
    expect(reads).toBeGreaterThan(5);
    expect(reads).toBeLessThan(11);

    if (action === 'hide') view.rerender(<FileEditorHarness visible={false} />);
    if (action === 'switch') view.rerender(<FileEditorHarness relPath={OTHER_MD} />);
    if (action === 'unmount') view.unmount();
    await advance(100_000);
    expect(notesReads()).toBe(reads);
  });

  it('does not leak an in-flight re-read into another file or another project after switching', async () => {
    const view = render(<FileEditorHarness workdir={WORKDIR_A} relPath={NOTES_MD} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    const oldFileReread = deferred<ReturnType<typeof okRead>>();
    readFile.mockImplementationOnce(() => oldFileReread.promise);
    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));

    view.rerender(<FileEditorHarness workdir={WORKDIR_A} relPath={OTHER_MD} />);
    const otherEditor = await getEditor();
    await waitFor(() => expect(otherEditor.state.doc.toString()).toBe('# Other\nbody'));

    await act(async () => {
      oldFileReread.resolve(okRead(NOTES_MD, '# Stale from notes.md', 9));
    });
    expect(otherEditor.state.doc.toString()).toBe('# Other\nbody');

    const oldProjectReread = deferred<ReturnType<typeof okRead>>();
    readFile.mockImplementationOnce(() => oldProjectReread.promise);
    await act(async () => {
      emitFileChange(WORKDIR_A, OTHER_MD);
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(4));

    view.rerender(<FileEditorHarness workdir={WORKDIR_B} relPath={NOTES_MD} />);
    const projectBEditor = await getEditor();
    await waitFor(() => expect(projectBEditor.state.doc.toString()).toBe('# Project B\nbody'));

    await act(async () => {
      oldProjectReread.resolve(okRead(OTHER_MD, '# Stale from project A', 10));
    });
    expect(projectBEditor.state.doc.toString()).toBe('# Project B\nbody');
  });

  it('shows the unsaved badge after 1.5s when Markdown autosave stays paused on read failure and clears it on recovery', async () => {
    render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    let shouldFail = true;
    readFile.mockImplementation(async ({ workdir, relPath }: { workdir: string; relPath: string }) => {
      if (shouldFail) return { ok: false, code: 'READ_FAILED', message: 'ENOENT' };
      return okRead(relPath, disk.get(diskKey(workdir, relPath)) ?? '');
    });

    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await append(editor, ' unsaved-edit');
    expect(latestAutosaveReady).toBe(false);

    await advance(1_400);
    expect(screen.queryByRole('status')).toBeNull();

    await advance(200);
    expect(screen.getByRole('status').textContent).toContain('Unsaved');

    shouldFail = false;
    await advance(5_000);
    await waitFor(() => expect(latestAutosaveReady).toBe(true));
    expect(screen.queryByRole('status')).toBeNull();
    await advance(AUTOSAVE_DELAY_MS + 50);
    expect(disk.get(diskKey(WORKDIR_A, NOTES_MD))).toBe('# Title\ninitial unsaved-edit');
  });

  it('shows the unsaved badge after 1.5s when an open Markdown file turns binary and user keeps editing', async () => {
    render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    readFile.mockImplementation(async () => ({ ok: false, code: 'BINARY_FILE' }));
    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await append(editor, ' binary-edit');
    await advance(1_600);
    expect(screen.getByRole('status').textContent).toContain('Unsaved');
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('does not flash the unsaved badge during a brief post-save re-read', async () => {
    render(<FileEditorHarness />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    const inFlightReread = deferred<ReturnType<typeof okRead>>();
    const verifyReread = deferred<ReturnType<typeof okRead>>();
    readFile
      .mockImplementationOnce(() => inFlightReread.promise)
      .mockImplementationOnce(() => verifyReread.promise);

    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await append(editor, ' v1');
    await pressSave();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    await append(editor, ' v2');
    expect(latestAutosaveReady).toBe(false);

    await advance(500);
    expect(screen.queryByRole('status')).toBeNull();

    await act(async () => {
      inFlightReread.resolve(okRead(NOTES_MD, '# Title\ninitial', 2));
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
    await act(async () => {
      verifyReread.resolve(okRead(NOTES_MD, '# Title\ninitial v1', 3));
    });
    await waitFor(() => expect(latestAutosaveReady).toBe(true));

    await advance(2_000);
    expect(screen.queryByRole('status')).toBeNull();
    expect(disk.get(diskKey(WORKDIR_A, NOTES_MD))).toBe('# Title\ninitial v1 v2');
  });

  it('clears the pending timer and unsaved badge when switching files', async () => {
    let failNotes = false;
    readFile.mockImplementation(async ({ workdir, relPath }: { workdir: string; relPath: string }) => {
      if (relPath === NOTES_MD && failNotes) return { ok: false, code: 'READ_FAILED', message: 'EACCES' };
      return okRead(relPath, disk.get(diskKey(workdir, relPath)) ?? '');
    });

    const view = render(<FileEditorHarness workdir={WORKDIR_A} relPath={NOTES_MD} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Title\ninitial'));

    failNotes = true;
    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await append(editor, ' paused-a');
    await advance(1_000);
    expect(screen.queryByRole('status')).toBeNull();

    view.rerender(<FileEditorHarness workdir={WORKDIR_A} relPath={OTHER_MD} />);
    const otherEditor = await getEditor();
    await waitFor(() => expect(otherEditor.state.doc.toString()).toBe('# Other\nbody'));
    await advance(2_000);
    expect(screen.queryByRole('status')).toBeNull();

    failNotes = false;
    view.rerender(<FileEditorHarness workdir={WORKDIR_A} relPath={NOTES_MD} />);
    const notesAgain = await getEditor();
    await waitFor(() => expect(notesAgain.state.doc.toString()).toBe('# Title\ninitial'));
    failNotes = true;
    await act(async () => {
      emitFileChange(WORKDIR_A, NOTES_MD);
    });
    await append(notesAgain, ' paused-b');
    await advance(1_600);
    expect(screen.getByRole('status').textContent).toContain('Unsaved');

    view.rerender(<FileEditorHarness workdir={WORKDIR_A} relPath={OTHER_MD} />);
    expect(screen.queryByRole('status')).toBeNull();
    await advance(2_000);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
