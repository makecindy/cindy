// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { collectUnsentWork } from '@/lib/unsentWork';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { FileBodyView, type FileBodyHandle } from '../FileBodyView';
import { useFileContent } from '../hooks/useFileContent';
import { invalidateWorkdirCache } from '../lib/fileContentCache';

const AUTOSAVE_DELAY_MS = 900;
const WORKDIR = '/project-external-guard';
const CODE_FILE = 'src/app.ts';
const MD_FILE = 'notes.md';
const SYMLINK_FILE = 'alias/app.ts';

const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
const disk = new Map<string, { content: string; resolvedPath?: string; mtimeMs?: number }>();
const writeFile = vi.fn();
const readFile = vi.fn();
let fileTreeListeners = new Set<(event: { workdir: string; relPath: string }) => void>();
let bodyHandleRef: FileBodyHandle | null = null;

function diskKey(workdir: string, relPath: string): string {
  return `${workdir}::${relPath}`;
}

function emitFileChange(workdir: string, relPath: string) {
  for (const listener of [...fileTreeListeners]) {
    listener({ workdir, relPath });
  }
}

function FileEditorHarness({
  workdir = WORKDIR,
  relPath = CODE_FILE,
  visible = true,
}: {
  workdir?: string;
  relPath?: string | null;
  visible?: boolean;
}) {
  const { content, autosaveReady, setLocal } = useFileContent(workdir, relPath, null, null, visible);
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

async function clickContextMenuSave(): Promise<void> {
  const editorNode = document.querySelector<HTMLElement>('.cm-editor')!;
  await act(async () => {
    fireEvent.contextMenu(editorNode, { clientX: 20, clientY: 20 });
  });
  const saveMenuItem = screen.getByRole('menuitem', { name: /Save/ });
  await act(async () => {
    fireEvent.click(saveMenuItem);
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await i18n.changeLanguage('en');
  disk.clear();
  disk.set(diskKey(WORKDIR, CODE_FILE), { content: 'const v = 1;\n', resolvedPath: CODE_FILE });
  disk.set(diskKey(WORKDIR, MD_FILE), { content: '# Notes\ninitial', resolvedPath: MD_FILE });
  disk.set(diskKey(WORKDIR, SYMLINK_FILE), { content: 'export const x = 1;\n', resolvedPath: 'a/app.ts' });
  invalidateWorkdirCache(`local:${WORKDIR}`);
  fileTreeListeners = new Set();
  bodyHandleRef = null;

  writeFile.mockReset();
  writeFile.mockImplementation(async ({ workdir, relPath, content, expectedResolvedPath }: {
    workdir: string;
    relPath: string;
    content: string;
    expectedResolvedPath?: string;
  }) => {
    const entry = disk.get(diskKey(workdir, relPath));
    if (expectedResolvedPath !== undefined && entry?.resolvedPath !== undefined && entry.resolvedPath !== expectedResolvedPath) {
      return { ok: false, message: 'FILE_TARGET_CHANGED: file target changed' };
    }
    const resolvedPath = entry?.resolvedPath ?? relPath;
    disk.set(diskKey(workdir, relPath), { content, resolvedPath });
    return { ok: true, size: content.length, mtimeMs: Date.now(), resolvedPath };
  });

  readFile.mockReset();
  readFile.mockImplementation(async ({ workdir, relPath }: { workdir: string; relPath: string }) => {
    const entry = disk.get(diskKey(workdir, relPath)) ?? { content: '', resolvedPath: relPath };
    return {
      ok: true as const,
      data: {
        kind: 'text' as const,
        relPath,
        content: entry.content,
        size: entry.content.length,
        mtimeMs: entry.mtimeMs ?? Date.now(),
        truncated: false,
        resolvedPath: entry.resolvedPath,
      },
    };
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
      stat: async () => ({ mtimeMs: 1, size: 15 }),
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

describe('FileBodyView external change guard for manual saves', () => {
  it('warns immediately on external edit to a dirty code file, blocks first Cmd/Ctrl+S, and overwrites on second save', async () => {
    render(<FileEditorHarness relPath={CODE_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('const v = 1;\n'));

    await append(editor, 'const mine = true;\n');
    expect(bodyHandleRef?.isDirty()).toBe(true);

    disk.set(diskKey(WORKDIR, CODE_FILE), { content: 'const v = 2;\n', resolvedPath: CODE_FILE });
    await act(async () => {
      emitFileChange(WORKDIR, CODE_FILE);
    });

    await waitFor(() => {
      const alertText = screen.getByRole('alert').textContent ?? '';
      expect(alertText).toContain('The file changed on disk');
      expect(alertText).not.toContain('Autosave paused');
    });
    expect(editor.state.doc.toString()).toBe('const v = 1;\nconst mine = true;\n');

    await pressSave();
    expect(writeFile).not.toHaveBeenCalled();
    expect(disk.get(diskKey(WORKDIR, CODE_FILE))?.content).toBe('const v = 2;\n');
    expect(bodyHandleRef?.isDirty()).toBe(true);

    await pressSave();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(disk.get(diskKey(WORKDIR, CODE_FILE))?.content).toBe('const v = 1;\nconst mine = true;\n');
    expect(bodyHandleRef?.isDirty()).toBe(false);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('counts an edit until it is on disk', async () => {
    const view = render(<FileEditorHarness relPath={CODE_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('const v = 1;\n'));
    expect(await collectUnsentWork()).toEqual([]);

    await append(editor, 'const mine = 1;\n');
    expect(await collectUnsentWork()).toEqual(['file-edit']);

    await pressSave();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    await waitFor(async () => expect(await collectUnsentWork()).toEqual([]));

    await append(editor, 'const more = 1;\n');
    view.unmount();
    expect(await collectUnsentWork()).toEqual([]);
  });

  it('blocks the first context-menu Save click after external edit and writes on the second click', async () => {
    render(<FileEditorHarness relPath={CODE_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('const v = 1;\n'));

    await append(editor, 'const draft = 1;\n');
    disk.set(diskKey(WORKDIR, CODE_FILE), { content: 'const v = 2;\n', resolvedPath: CODE_FILE });
    await act(async () => {
      emitFileChange(WORKDIR, CODE_FILE);
    });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The file changed on disk'));

    await clickContextMenuSave();
    expect(writeFile).not.toHaveBeenCalled();
    expect(disk.get(diskKey(WORKDIR, CODE_FILE))?.content).toBe('const v = 2;\n');

    await clickContextMenuSave();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(disk.get(diskKey(WORKDIR, CODE_FILE))?.content).toBe('const v = 1;\nconst draft = 1;\n');
    expect(bodyHandleRef?.isDirty()).toBe(false);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('blocks again when disk changes to a newer external version after the first confirmation', async () => {
    render(<FileEditorHarness relPath={CODE_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('const v = 1;\n'));

    await append(editor, 'const mine = 1;\n');
    disk.set(diskKey(WORKDIR, CODE_FILE), { content: 'const v = 2;\n', resolvedPath: CODE_FILE });
    await act(async () => {
      emitFileChange(WORKDIR, CODE_FILE);
    });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The file changed on disk'));

    await pressSave();
    expect(writeFile).not.toHaveBeenCalled();
    expect(disk.get(diskKey(WORKDIR, CODE_FILE))?.content).toBe('const v = 2;\n');

    disk.set(diskKey(WORKDIR, CODE_FILE), { content: 'const v = 3;\n', resolvedPath: CODE_FILE });
    await act(async () => {
      emitFileChange(WORKDIR, CODE_FILE);
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));

    await pressSave();
    expect(writeFile).not.toHaveBeenCalled();
    expect(disk.get(diskKey(WORKDIR, CODE_FILE))?.content).toBe('const v = 3;\n');

    await pressSave();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(disk.get(diskKey(WORKDIR, CODE_FILE))?.content).toBe('const v = 1;\nconst mine = 1;\n');
    expect(bodyHandleRef?.isDirty()).toBe(false);
  });

  it('clears the external conflict warning and saves on first press when disk reverts to the baseline', async () => {
    render(<FileEditorHarness relPath={CODE_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('const v = 1;\n'));

    await append(editor, 'const mine = 1;\n');
    disk.set(diskKey(WORKDIR, CODE_FILE), { content: 'const v = 2;\n', resolvedPath: CODE_FILE });
    await act(async () => {
      emitFileChange(WORKDIR, CODE_FILE);
    });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The file changed on disk'));

    disk.set(diskKey(WORKDIR, CODE_FILE), { content: 'const v = 1;\n', resolvedPath: CODE_FILE });
    await act(async () => {
      emitFileChange(WORKDIR, CODE_FILE);
    });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());

    await pressSave();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(disk.get(diskKey(WORKDIR, CODE_FILE))?.content).toBe('const v = 1;\nconst mine = 1;\n');
    expect(bodyHandleRef?.isDirty()).toBe(false);
  });

  it('saves normally on first Cmd/Ctrl+S when there is no external modification', async () => {
    render(<FileEditorHarness relPath={CODE_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('const v = 1;\n'));

    await append(editor, 'const clean = true;\n');
    expect(screen.queryByRole('alert')).toBeNull();

    await pressSave();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(disk.get(diskKey(WORKDIR, CODE_FILE))?.content).toBe('const v = 1;\nconst clean = true;\n');
    expect(bodyHandleRef?.isDirty()).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps Markdown autosave blocked on external edit and requires confirmation before manual overwrite', async () => {
    render(<FileEditorHarness relPath={MD_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Notes\ninitial'));

    await append(editor, ' draft');
    disk.set(diskKey(WORKDIR, MD_FILE), { content: '# Notes\nexternal', resolvedPath: MD_FILE });
    await act(async () => {
      emitFileChange(WORKDIR, MD_FILE);
    });

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Autosave paused');
    });

    await advance(AUTOSAVE_DELAY_MS + 100);
    expect(writeFile).not.toHaveBeenCalled();
    expect(disk.get(diskKey(WORKDIR, MD_FILE))?.content).toBe('# Notes\nexternal');

    await pressSave();
    expect(writeFile).not.toHaveBeenCalled();
    expect(disk.get(diskKey(WORKDIR, MD_FILE))?.content).toBe('# Notes\nexternal');

    await pressSave();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(disk.get(diskKey(WORKDIR, MD_FILE))?.content).toBe('# Notes\ninitial draft');
    expect(bodyHandleRef?.isDirty()).toBe(false);
  });

  it('warns immediately and keeps blocking manual overwrite when the symlink target changes', async () => {
    render(<FileEditorHarness relPath={SYMLINK_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('export const x = 1;\n'));

    await append(editor, 'export const y = 2;\n');
    disk.set(diskKey(WORKDIR, SYMLINK_FILE), { content: 'export const z = 3;\n', resolvedPath: 'b/app.ts' });
    await act(async () => {
      emitFileChange(WORKDIR, SYMLINK_FILE);
    });

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('points to a different location');
    });

    await act(async () => {
      expect(await bodyHandleRef?.save()).toBe(false);
    });
    await act(async () => {
      expect(await bodyHandleRef?.save()).toBe(false);
    });
    expect(disk.get(diskKey(WORKDIR, SYMLINK_FILE))?.content).toBe('export const z = 3;\n');
    expect(bodyHandleRef?.isDirty()).toBe(true);
  });

  it('does not warn when a watcher reread returns the editor own in-flight manual write before receipt', async () => {
    let resolveWrite!: (value: { ok: true; size: number; mtimeMs: number; resolvedPath: string }) => void;
    writeFile.mockImplementationOnce(({ workdir, relPath, content }: {
      workdir: string;
      relPath: string;
      content: string;
    }) => {
      disk.set(diskKey(workdir, relPath), { content, resolvedPath: relPath });
      return new Promise((resolve) => {
        resolveWrite = resolve;
      });
    });

    render(<FileEditorHarness relPath={CODE_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('const v = 1;\n'));

    await append(editor, 'const mine = true;\n');
    await pressSave();
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    await act(async () => {
      emitFileChange(WORKDIR, CODE_FILE);
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));

    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      resolveWrite({ ok: true, size: 32, mtimeMs: Date.now(), resolvedPath: CODE_FILE });
    });
    await waitFor(() => expect(bodyHandleRef?.isDirty()).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(disk.get(diskKey(WORKDIR, CODE_FILE))?.content).toBe('const v = 1;\nconst mine = true;\n');
  });

  it('does not show autosave paused when a watcher reread returns Markdown own in-flight autosave before receipt', async () => {
    let resolveWrite!: (value: { ok: true; size: number; mtimeMs: number; resolvedPath: string }) => void;
    writeFile.mockImplementationOnce(({ workdir, relPath, content }: {
      workdir: string;
      relPath: string;
      content: string;
    }) => {
      disk.set(diskKey(workdir, relPath), { content, resolvedPath: relPath });
      return new Promise((resolve) => {
        resolveWrite = resolve;
      });
    });

    render(<FileEditorHarness relPath={MD_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('# Notes\ninitial'));

    await append(editor, ' draft');
    await advance(AUTOSAVE_DELAY_MS + 100);
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    await act(async () => {
      emitFileChange(WORKDIR, MD_FILE);
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));

    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      resolveWrite({ ok: true, size: 21, mtimeMs: Date.now(), resolvedPath: MD_FILE });
    });
    await waitFor(() => expect(bodyHandleRef?.isDirty()).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    { snapshot: 'newer', mtimeMs: 4, blocked: true },
    { snapshot: 'older', mtimeMs: 2, blocked: false },
  ])('checks the $snapshot disk snapshot against a delayed save receipt', async ({ mtimeMs, blocked }) => {
    const key = diskKey(WORKDIR, CODE_FILE);
    disk.set(key, { content: 'const v = 1;\n', resolvedPath: CODE_FILE, mtimeMs: 1 });
    render(<FileEditorHarness relPath={CODE_FILE} />);
    const editor = await getEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('const v = 1;\n'));

    await append(editor, 'const mine = true;\n');
    const saved = editor.state.doc.toString();
    const external = 'const external = 99;\n';
    let release!: () => void;
    const receipt = new Promise<void>(resolve => { release = resolve; });
    writeFile.mockImplementationOnce(async ({ content }: { content: string }) => {
      disk.set(key, { content, resolvedPath: CODE_FILE, mtimeMs: 3 });
      await receipt;
      return { ok: true, size: content.length, mtimeMs: 3, resolvedPath: CODE_FILE };
    });
    try {
      await pressSave();
      expect(writeFile).toHaveBeenCalledTimes(1);
      await append(editor, 'const more = true;\n');
      disk.set(key, { content: external, resolvedPath: CODE_FILE, mtimeMs });
      await act(async () => { emitFileChange(WORKDIR, CODE_FILE); });
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The file changed on disk'));
      if (!blocked) disk.set(key, { content: saved, resolvedPath: CODE_FILE, mtimeMs: 3 });
    } finally {
      await act(async () => { release(); });
    }
    expect(bodyHandleRef?.isDirty()).toBe(true);
    expect(editor.state.doc.toString()).toBe(saved + 'const more = true;\n');
    if (blocked) {
      expect(screen.getByRole('alert').textContent).toContain('The file changed on disk');
      await pressSave();
      expect(writeFile).toHaveBeenCalledTimes(1);
      expect(disk.get(key)?.content).toBe(external);
      expect(screen.getByRole('alert').textContent).toContain('The file changed on disk');
    } else {
      expect(screen.queryByRole('alert')).toBeNull();
    }
    await pressSave();
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(disk.get(key)?.content).toBe(editor.state.doc.toString());
  });
});
