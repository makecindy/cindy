// @vitest-environment jsdom
import { promises as fs, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { hasFileTreeWatcher } from '@/features/cc-agent/workdir-browse/hooks/useFileTree';
import { setCachedFileContent } from '@/features/cc-agent/workdir-browse/lib/fileContentCache';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { i18n } from '@/i18n';
import { TabStrip } from '../../../TabBar';
import {
  _resetStore,
  addTab,
  closeTab,
  getBucket,
  patchTabState,
  setActiveTab,
  setTabCloseInterceptor,
  subscribe,
} from '../../../store';
import { FileBrowserBody } from '../FileBrowserBody';
import type { FileBrowserState } from '../index';
import '../index';

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('@/lib/toast', () => ({
  toast: { error: toastError, success: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));

type TextReadData = {
  kind?: 'text';
  relPath: string;
  content: string;
  size: number;
  mtimeMs: number;
  truncated: boolean;
  notUtf8?: boolean;
  resolvedPath?: string;
};
type ReadResult =
  | { ok: true; data: TextReadData }
  | {
      ok: false;
      code: 'BINARY_FILE' | 'READ_FAILED' | 'OVERSIZE';
      message?: string;
      stat?: { relPath: string; type: 'file'; size: number; mtimeMs: number };
    };

const okText = (relPath: string, content: string, extra: Partial<TextReadData> = {}): ReadResult => ({
  ok: true,
  data: {
    kind: 'text',
    relPath,
    content,
    size: content.length,
    mtimeMs: 1,
    truncated: false,
    resolvedPath: relPath,
    ...extra,
  },
});

const sessionId = 'hidden-external-save';
let workdir = '/project';
let run = 0;
const AUTOSAVE_WINDOW_MS = 1200;
const scrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
const writeFile = vi.fn();
const readFile = vi.fn();
let tempRoot = '';
let fileTreeListeners = new Set<(event: { workdir: string; relPath: string }) => void>();

const filePath = (relPath: string) => path.join(tempRoot, relPath);
const readDisk = (relPath: string) => fs.readFile(filePath(relPath), 'utf8');
const writeDisk = (relPath: string, content: string) => fs.writeFile(filePath(relPath), content, 'utf8');
const readCount = () => readFile.mock.calls.length;
const readCallsFor = (relPath: string) =>
  readFile.mock.calls.filter(([request]) => (request as { relPath?: string }).relPath === relPath).length;

function emitFileChange(relPath: string) {
  for (const listener of [...fileTreeListeners]) listener({ workdir, relPath });
}

function Browsers({ workdirOverride }: { workdirOverride?: string } = {}) {
  const currentWorkdir = workdirOverride ?? workdir;
  const { tabs, activeTabId } = useSyncExternalStore(subscribe, () => getBucket(sessionId));
  return (
    <ConfirmDialogProvider>
      <TabStrip
        tabs={tabs}
        activeTabId={activeTabId}
        creationMenu={{ items: [], select: vi.fn() }}
        onClose={(id) => void closeTab(sessionId, id)}
        onActivate={(id) => void setActiveTab(sessionId, id)}
        onReorder={vi.fn()}
      />
      {tabs.map(({ id, state }) => (
        <FileBrowserBody
          key={id}
          state={state as FileBrowserState}
          active={activeTabId === id}
          ctx={{
            sessionId,
            tabId: id,
            workdir: currentWorkdir,
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: (patch) => {
              void patchTabState(sessionId, id, (current) => ({
                ...(current as object),
                ...(patch as object),
              }));
            },
            onVisibilityChange: vi.fn(),
            setCloseInterceptor: (interceptor) => setTabCloseInterceptor(id, interceptor),
          }}
        />
      ))}
    </ConfirmDialogProvider>
  );
}

const editorNodes = () => [...document.querySelectorAll<HTMLElement>('.cm-editor')];
const editorViews = () => editorNodes().map((node) => EditorView.findFromDOM(node)!);
const editorFor = (text: string) => editorViews().find((view) => view.state.doc.toString() === text);

async function waitForEditorText(text: string) {
  return waitFor(() => {
    const editor = editorFor(text);
    expect(editor).toBeDefined();
    return editor!;
  });
}

const advance = (ms: number) => act(async () => {
  await vi.advanceTimersByTimeAsync(ms);
});

const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realDelay = (ms: number) => new Promise<void>((resolve) => { realSetTimeout(resolve, ms); });

async function openDraft(file: string, initial = 'original') {
  await writeDisk(file, initial);
  await writeDisk('other.txt', 'other');
  const tab = await addTab(sessionId, 'file-browser', { selectedFilePath: file });
  const view = render(<Browsers />);
  await act(async () => {});
  const editor = await waitForEditorText(initial);
  await act(async () => {
    editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' my edit' } });
  });
  await waitFor(() => expect(editor.state.doc.toString()).toBe(`${initial} my edit`));
  return { tab, editor, view };
}

async function hideTab() {
  const other = await addTab(sessionId, 'file-browser', { selectedFilePath: 'other.txt' });
  await act(async () => {});
  expect(getBucket(sessionId).activeTabId).toBe(other.id);
  return other;
}

async function chooseOpenDialog(action: 'save' | 'tertiary' | 'cancel') {
  const dialog = await screen.findByRole('alertdialog');
  const button = within(dialog).getByRole('button', {
    name: i18n.t(`ccAgent.workdirBrowse.confirmSwitchAway.${action}`),
  });
  await act(async () => { fireEvent.click(button); });
}

async function closeAndChoose(tabId: string, action: 'save' | 'tertiary' | 'cancel' = 'save') {
  let closing!: Promise<void>;
  await act(async () => {
    closing = closeTab(sessionId, tabId);
  });
  await screen.findByRole('alertdialog');
  const button = screen.getByRole('button', {
    name: i18n.t(`ccAgent.workdirBrowse.confirmSwitchAway.${action}`),
  });
  await act(async () => {
    fireEvent.click(button);
    await closing;
  });
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
}

async function startCloseSave(tabId: string) {
  let closing!: Promise<void>;
  await act(async () => {
    closing = closeTab(sessionId, tabId);
  });
  await chooseOpenDialog('save');
  return { closing };
}

function deferNextRead() {
  let release!: (value: ReadResult) => void;
  readFile.mockImplementationOnce(() => new Promise<ReadResult>((resolve) => { release = resolve; }));
  return { release: (value: ReadResult) => release(value) };
}

function deferNextWrite(failureMessage?: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  writeFile.mockImplementationOnce(async ({ relPath, content }: { relPath: string; content: string }) => {
    await gate;
    if (failureMessage !== undefined) return { ok: false, message: failureMessage };
    const stat = statSync(filePath(relPath));
    if (!stat.isFile()) return { ok: false, message: `not a file: ${relPath}` };
    writeFileSync(filePath(relPath), content, 'utf8');
    return { ok: true, size: content.length, mtimeMs: Date.now(), resolvedPath: relPath };
  });
  return { release: () => release() };
}

const bodyText = () => document.body.textContent ?? '';
const tabStillOpen = (tabId: string) => getBucket(sessionId).tabs.some((tab) => tab.id === tabId);
const manualBlocked = () => i18n.t('ccAgent.workdirBrowse.fileBody.externalChangeManualBlocked');

async function retainOriginalInWatchedCache() {
  await waitFor(() => expect(hasFileTreeWatcher(workdir, null, null)).toBe(true));
  setCachedFileContent(workdir, {
    relPath: 'notes.txt',
    content: 'original',
    size: 'original'.length,
    mtimeMs: 1,
    truncated: false,
    resolvedPath: 'notes.txt',
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await i18n.changeLanguage('en');
  _resetStore();
  workdir = `/project-${++run}`;
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hidden-external-save-'));
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(400);
  fileTreeListeners = new Set();
  toastError.mockReset();
  writeFile.mockReset();
  readFile.mockReset();
  writeFile.mockImplementation(async ({ relPath, content }: { relPath: string; content: string }) => {
    try {
      const stat = statSync(filePath(relPath));
      if (!stat.isFile()) return { ok: false, message: `not a file: ${relPath}` };
      writeFileSync(filePath(relPath), content, 'utf8');
      return { ok: true, size: content.length, mtimeMs: Date.now(), resolvedPath: relPath };
    } catch (error) {
      return { ok: false, message: String(error) };
    }
  });
  readFile.mockImplementation(async ({ relPath }: { relPath: string }) => {
    try {
      const content = readFileSync(filePath(relPath), 'utf8');
      return okText(relPath, content, { mtimeMs: Date.now() });
    } catch (error) {
      return { ok: false as const, code: 'READ_FAILED' as const, message: String(error) };
    }
  });
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => {
        const names = readdirSync(tempRoot);
        return names.map((name) => ({ name, relPath: name, type: 'file', size: 8, mtimeMs: 1 }));
      },
      startWatch: vi.fn(),
      stopWatch: vi.fn(),
      onEvent: (callback: (event: { workdir: string; relPath: string }) => void) => {
        fileTreeListeners.add(callback);
        return () => {
          fileTreeListeners.delete(callback);
        };
      },
      stat: async ({ relPath }: { relPath: string }) => {
        const stat = statSync(filePath(relPath));
        return { type: 'file', relPath, size: stat.size, mtimeMs: stat.mtimeMs, resolvedPath: relPath };
      },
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

afterEach(async () => {
  cleanup();
  _resetStore();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (scrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollTo);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
  tempRoot = '';
});

describe('995 hidden file tab external-change save', () => {
  it.each([
    ['notes.txt', 'original'],
    ['notes.md', '# Notes\noriginal'],
  ])('blocks the first hidden close Save on external change, keeps the draft, and overwrites only after confirmation (%s)', async (file, initial) => {
    const { tab, editor } = await openDraft(file, initial);
    await hideTab();

    await writeDisk(file, 'changed by someone else');
    await act(async () => { emitFileChange(file); });
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTOSAVE_WINDOW_MS); });
    expect(writeFile).not.toHaveBeenCalled();
    expect(await readDisk(file)).toBe('changed by someone else');

    await closeAndChoose(tab.id, 'save');
    expect(writeFile).not.toHaveBeenCalled();
    expect(await readDisk(file)).toBe('changed by someone else');
    expect(tabStillOpen(tab.id)).toBe(true);
    expect(editor.state.doc.toString()).toBe(`${initial} my edit`);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining(manualBlocked()));
    expect(bodyText()).toContain(manualBlocked());

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(await readDisk(file)).toBe(`${initial} my edit`);
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it.each([
    { conflictCount: 1, notifyWatcher: false },
    { conflictCount: 2, notifyWatcher: true },
  ])('keeps the confirmation after $conflictCount hidden save conflicts (watcher event: $notifyWatcher)', async ({
    conflictCount,
    notifyWatcher,
  }) => {
    const { tab, editor } = await openDraft('notes.txt');
    await hideTab();
    await retainOriginalInWatchedCache();

    for (let version = 1; version <= conflictCount; version++) {
      const external = `external change ${version}`;
      await writeDisk('notes.txt', external);
      if (notifyWatcher) await act(async () => { emitFileChange('notes.txt'); });
      await closeAndChoose(tab.id);
      expect(writeFile).not.toHaveBeenCalled();
      expect(await readDisk('notes.txt')).toBe(external);
      expect(tabStillOpen(tab.id)).toBe(true);
      expect(toastError).toHaveBeenCalledTimes(version);
      expect(toastError).toHaveBeenLastCalledWith(expect.stringContaining(manualBlocked()));
    }

    const readsBeforeActivation = readCallsFor('notes.txt');
    await act(async () => { await setActiveTab(sessionId, tab.id); });
    expect(getBucket(sessionId).activeTabId).toBe(tab.id);
    expect(editor.state.doc.toString()).toBe('original my edit');
    await waitFor(() => expect(readCallsFor('notes.txt')).toBe(readsBeforeActivation + 1));
    expect(screen.getByRole('alert').textContent).toContain(manualBlocked());

    await closeAndChoose(tab.id);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it.each(['before', 'after'])('blocks another external change %s reactivating the warned tab', async (timing) => {
    const { tab, editor } = await openDraft('notes.txt');
    await hideTab();
    await retainOriginalInWatchedCache();
    await writeDisk('notes.txt', 'first external change');
    await closeAndChoose(tab.id);
    expect(writeFile).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(1);

    if (timing === 'before') await writeDisk('notes.txt', 'second external change');
    const readsBeforeActivation = readCallsFor('notes.txt');
    await act(async () => { await setActiveTab(sessionId, tab.id); });
    await waitFor(() => expect(readCallsFor('notes.txt')).toBe(readsBeforeActivation + 1));
    if (timing === 'after') {
      await writeDisk('notes.txt', 'second external change');
      await act(async () => { emitFileChange('notes.txt'); });
      await waitFor(() => expect(readCallsFor('notes.txt')).toBe(readsBeforeActivation + 2));
    }
    expect(editor.state.doc.toString()).toBe('original my edit');
    expect(screen.getByRole('alert').textContent).toContain(manualBlocked());

    await closeAndChoose(tab.id);
    expect(writeFile).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(2);
    expect(await readDisk('notes.txt')).toBe('second external change');
    expect(tabStillOpen(tab.id)).toBe(true);

    await closeAndChoose(tab.id);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it.each([
    { disk: 'first external change', canRead: true, canSave: true },
    { disk: 'second external change', canRead: true, canSave: false },
    { disk: 'second external change', canRead: false, canSave: false },
  ])('verifies a pending resume before shortcut save ($disk, readable: $canRead)', async ({
    disk,
    canRead,
    canSave,
  }) => {
    const { tab, editor } = await openDraft('notes.txt');
    await hideTab();
    await writeDisk('notes.txt', 'first external change');
    await closeAndChoose(tab.id);
    expect(writeFile).not.toHaveBeenCalled();

    await writeDisk('notes.txt', disk);
    const resumeRead = deferNextRead();
    const readsBeforeActivation = readCallsFor('notes.txt');
    await act(async () => { await setActiveTab(sessionId, tab.id); });
    await waitFor(() => expect(readCallsFor('notes.txt')).toBe(readsBeforeActivation + 1));
    if (!canRead) {
      readFile.mockResolvedValueOnce({ ok: false, code: 'READ_FAILED' });
    }

    const mac = getAppShortcutPlatform() === 'darwin';
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', ctrlKey: !mac, metaKey: mac });
    });
    expect(readCallsFor('notes.txt')).toBe(readsBeforeActivation + 2);
    expect(editor.state.doc.toString()).toBe('original my edit');
    if (canSave) {
      expect(writeFile).toHaveBeenCalledTimes(1);
      expect(await readDisk('notes.txt')).toBe('original my edit');
    } else {
      expect(writeFile).not.toHaveBeenCalled();
      expect(await readDisk('notes.txt')).toBe(disk);
      expect(screen.getByRole('alert').textContent).toContain(manualBlocked());
    }

    await act(async () => { resumeRead.release(okText('notes.txt', disk)); });
  });

  it.each([false, true])('keeps an existing conflict blocked when the hidden save read fails (reactivated: %s)', async (reactivate) => {
    const { tab, editor } = await openDraft('notes.txt');
    await hideTab();
    await writeDisk('notes.txt', 'first external change');
    await closeAndChoose(tab.id);
    expect(writeFile).not.toHaveBeenCalled();

    await writeDisk('notes.txt', 'second external change');
    const saveRead = deferNextRead();
    const { closing } = await startCloseSave(tab.id);
    const resumeRead = reactivate ? deferNextRead() : null;
    if (resumeRead) {
      const readsBeforeActivation = readCallsFor('notes.txt');
      await act(async () => { await setActiveTab(sessionId, tab.id); });
      expect(readCallsFor('notes.txt')).toBe(readsBeforeActivation + 1);
    }

    await act(async () => {
      saveRead.release({ ok: false, code: 'READ_FAILED' });
      await closing;
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(tabStillOpen(tab.id)).toBe(true);
    expect(await readDisk('notes.txt')).toBe('second external change');
    expect(editor.state.doc.toString()).toBe('original my edit');

    if (resumeRead) await act(async () => { resumeRead.release(okText('notes.txt', 'second external change')); });
    await closeAndChoose(tab.id);
    expect(writeFile).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(2);
  });

  it('clicks the real background tab close button without activating it before the dialog', async () => {
    const { tab } = await openDraft('notes.txt');
    const other = await hideTab();
    await writeDisk('notes.txt', 'changed by someone else');
    const readsBefore = readCount();
    const closeAria = i18n.t('rightSidebar.tabs.tabCloseAria');
    const pill = document.querySelector(`[data-tab-pill="${tab.id}"]`) as HTMLElement;
    expect(pill).toBeTruthy();

    fireEvent.click(within(pill).getByRole('button', { name: closeAria }));
    await screen.findByRole('alertdialog');
    expect(getBucket(sessionId).activeTabId).toBe(other.id);
    expect(readFile).toHaveBeenCalledTimes(readsBefore);

    await chooseOpenDialog('save');
    expect(readFile).toHaveBeenCalledTimes(readsBefore + 1);
    expect(writeFile).not.toHaveBeenCalled();
    expect(getBucket(sessionId).activeTabId).toBe(other.id);
    expect(tabStillOpen(tab.id)).toBe(true);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining(manualBlocked()));

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const pillAgain = document.querySelector(`[data-tab-pill="${tab.id}"]`) as HTMLElement;
    fireEvent.click(within(pillAgain).getByRole('button', { name: closeAria }));
    await screen.findByRole('alertdialog');
    expect(getBucket(sessionId).activeTabId).toBe(other.id);
    await chooseOpenDialog('save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
    expect(getBucket(sessionId).activeTabId).toBe(other.id);
  });

  it('re-reads on hidden manual Save even when no file change event arrived', async () => {
    const { tab, editor } = await openDraft('notes.txt');
    await hideTab();
    await writeDisk('notes.txt', 'changed by someone else');
    const readsBefore = readCount();

    await closeAndChoose(tab.id, 'save');
    expect(readFile).toHaveBeenCalledTimes(readsBefore + 1);
    expect(writeFile).not.toHaveBeenCalled();
    expect(await readDisk('notes.txt')).toBe('changed by someone else');
    expect(tabStillOpen(tab.id)).toBe(true);
    expect(editor.state.doc.toString()).toBe('original my edit');
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining(manualBlocked()));

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it.each([
    ['no change event', false],
    ['same-content change event', true],
  ])('saves and closes a hidden tab without an extra external-change prompt (%s)', async (_label, emitSame) => {
    const { tab } = await openDraft('notes.txt');
    await hideTab();
    if (emitSame) {
      await act(async () => { emitFileChange('notes.txt'); });
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    }
    const readsBefore = readCount();

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(readFile).toHaveBeenCalledTimes(readsBefore + 1);
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
    expect(toastError).not.toHaveBeenCalled();
    expect(bodyText()).not.toContain(manualBlocked());
  });

  it('keeps the foreground external-change guard and confirmation flow unchanged', async () => {
    const { tab, editor } = await openDraft('notes.txt');
    await writeDisk('notes.txt', 'changed by someone else');
    await act(async () => { emitFileChange('notes.txt'); });
    await waitFor(() => {
      expect(bodyText()).toContain(manualBlocked());
    });
    const readsBefore = readCount();

    await closeAndChoose(tab.id, 'save');
    expect(readFile).toHaveBeenCalledTimes(readsBefore);
    expect(writeFile).not.toHaveBeenCalled();
    expect(await readDisk('notes.txt')).toBe('changed by someone else');
    expect(tabStillOpen(tab.id)).toBe(true);
    expect(editor.state.doc.toString()).toBe('original my edit');

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(readFile).toHaveBeenCalledTimes(readsBefore);
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it('does not re-read or prompt on a foreground manual save', async () => {
    const { tab } = await openDraft('notes.txt');
    const readsBefore = readCount();

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(readFile).toHaveBeenCalledTimes(readsBefore);
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('keeps foreground Markdown autosave paused on external change without extra reads', async () => {
    const { tab, editor } = await openDraft('notes.md', '# Notes\noriginal');
    await writeDisk('notes.md', '# Notes\nexternal');
    await act(async () => { emitFileChange('notes.md'); });
    await waitFor(() => {
      expect(bodyText()).toContain(i18n.t('ccAgent.workdirBrowse.fileBody.externalChangeBlocked'));
    });
    const readsBefore = readCount();

    await advance(AUTOSAVE_WINDOW_MS * 2);
    expect(writeFile).not.toHaveBeenCalled();
    expect(readFile).toHaveBeenCalledTimes(readsBefore);
    expect(await readDisk('notes.md')).toBe('# Notes\nexternal');

    await closeAndChoose(tab.id, 'save');
    expect(writeFile).not.toHaveBeenCalled();
    expect(readFile).toHaveBeenCalledTimes(readsBefore);
    expect(tabStillOpen(tab.id)).toBe(true);
    expect(editor.state.doc.toString()).toBe('# Notes\noriginal my edit');

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(readFile).toHaveBeenCalledTimes(readsBefore);
    expect(await readDisk('notes.md')).toBe('# Notes\noriginal my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it('keeps foreground Save and switch behavior on external change unchanged', async () => {
    const { tab, view } = await openDraft('notes.txt');
    await writeDisk('notes.txt', 'changed by someone else');
    await act(async () => { emitFileChange('notes.txt'); });
    await waitFor(() => {
      expect(bodyText()).toContain(manualBlocked());
    });
    const notesReadsBefore = readCallsFor('notes.txt');

    fireEvent.click(view.getByText(i18n.t('ccAgent.workdirBrowse.projectTree')));
    const otherEntry = await view.findByText('other.txt');
    fireEvent.click(otherEntry);
    await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {
        name: i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.saveAndSwitch'),
      }));
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(readCallsFor('notes.txt')).toBe(notesReadsBefore);
    expect(writeFile).not.toHaveBeenCalled();
    expect(getBucket(sessionId).tabs.find((entry) => entry.id === tab.id)?.state).toMatchObject({
      selectedFilePath: 'notes.txt',
    });
    expect(await readDisk('notes.txt')).toBe('changed by someone else');

    fireEvent.click(view.getByText('other.txt'));
    await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {
        name: i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.saveAndSwitch'),
      }));
    });
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(readCallsFor('notes.txt')).toBe(notesReadsBefore);
    expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({
      relPath: 'notes.txt',
      content: 'original my edit',
    }));
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(getBucket(sessionId).tabs.find((entry) => entry.id === tab.id)?.state).toMatchObject({
      selectedFilePath: 'other.txt',
    });
  });

  it('treats CRLF and LF as unchanged when re-reading a hidden manual Save', async () => {
    const { tab } = await openDraft('notes.txt', 'one\ntwo');
    await hideTab();
    await writeDisk('notes.txt', 'one\r\ntwo');

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(await readDisk('notes.txt')).toBe('one\ntwo my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
    expect(toastError).not.toHaveBeenCalled();
    expect(bodyText()).not.toContain(manualBlocked());
  });

  it('does not treat own saved content as external when a late older read arrives', async () => {
    const { tab, editor } = await openDraft('notes.txt');
    await hideTab();
    const gate = deferNextRead();
    const { closing } = await startCloseSave(tab.id);
    expect(writeFile).not.toHaveBeenCalled();

    await act(async () => { await setActiveTab(sessionId, tab.id); });
    const mac = getAppShortcutPlatform() === 'darwin';
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', ctrlKey: !mac, metaKey: mac });
    });
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(await readDisk('notes.txt')).toBe('original my edit');

    await act(async () => {
      gate.release(okText('notes.txt', 'original'));
      await closing;
    });
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(tabStillOpen(tab.id)).toBe(true);
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(toastError).not.toHaveBeenCalled();

    await act(async () => {
      editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' more' } });
    });
    const other = await hideTab();
    expect(getBucket(sessionId).activeTabId).toBe(other.id);
    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(2));
    expect(await readDisk('notes.txt')).toBe('original my edit more');
    expect(tabStillOpen(tab.id)).toBe(false);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('keeps a foreground dirty tab open when the file was deleted before Save', async () => {
    const { tab, editor } = await openDraft('notes.txt');
    await fs.rm(filePath('notes.txt'));
    await act(async () => { emitFileChange('notes.txt'); });
    await act(async () => {});

    await closeAndChoose(tab.id, 'save');
    expect(tabStillOpen(tab.id)).toBe(true);
    expect(editor.state.doc.toString()).toBe('original my edit');
    await expect(readDisk('notes.txt')).rejects.toThrow();
    expect(bodyText()).toContain('ENOENT');
  });

  it.each([
    ['read error', async () => {
      readFile.mockImplementation(async () => ({
        ok: false as const, code: 'READ_FAILED' as const, message: 'Input/output error',
      }));
    }],
    ['disconnected', async () => {
      readFile.mockImplementation(async () => { throw new Error('disconnected'); });
    }],
    ['truncated', async () => {
      readFile.mockImplementation(async ({ relPath }: { relPath: string }) =>
        okText(relPath, 'changed by someone else', { truncated: true }));
    }],
    ['binary', async () => {
      readFile.mockImplementation(async () => ({ ok: false as const, code: 'BINARY_FILE' as const }));
    }],
    ['non-UTF-8', async () => {
      readFile.mockImplementation(async ({ relPath }: { relPath: string }) =>
        okText(relPath, 'changed by someone else', { notUtf8: true }));
    }],
    ['oversize', async () => {
      readFile.mockImplementation(async () => ({
        ok: false as const,
        code: 'OVERSIZE' as const,
        stat: { relPath: 'notes.txt', type: 'file' as const, size: 999, mtimeMs: 1 },
      }));
    }],
  ] as Array<[string, () => Promise<void>]>)('keeps original hidden Save behavior when the fresh read is %s', async (_label, breakRead) => {
    const { tab, editor } = await openDraft('notes.txt');
    await hideTab();
    await writeDisk('notes.txt', 'changed by someone else');
    await breakRead();

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
    expect(editor.state.doc.toString()).toBe('original my edit');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('keeps original hidden Save behavior when the fresh read finds the file deleted', async () => {
    const { tab, editor } = await openDraft('notes.txt');
    await hideTab();
    await fs.rm(filePath('notes.txt'));

    await closeAndChoose(tab.id, 'save');
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(tabStillOpen(tab.id)).toBe(true);
    expect(editor.state.doc.toString()).toBe('original my edit');
    await expect(readDisk('notes.txt')).rejects.toThrow();
    expect(toastError).toHaveBeenCalled();

    await closeAndChoose(tab.id, 'tertiary');
    expect(tabStillOpen(tab.id)).toBe(false);
    expect(writeFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['returns an error', async () => ({ ok: false as const, code: 'READ_FAILED' as const, message: 'EBUSY' })],
    ['throws', async () => { throw new Error('IPC read timeout'); }],
  ])('keeps a foreground dirty tab savable when its file read %s', async (_label, failRead) => {
    const { tab } = await openDraft('notes.txt');
    readFile.mockImplementation(failRead);

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it('does not write stale edits to another file switched during the hidden fresh read', async () => {
    const { tab } = await openDraft('notes.txt');
    await hideTab();
    await writeDisk('notes.txt', 'changed by someone else');
    const gate = deferNextRead();
    const { closing } = await startCloseSave(tab.id);
    expect(writeFile).not.toHaveBeenCalled();

    await act(async () => {
      await patchTabState(sessionId, tab.id, (state) => ({
        ...(state as object),
        selectedFilePath: 'other.txt',
      }));
    });
    await act(async () => {
      gate.release(okText('notes.txt', 'changed by someone else'));
      await closing;
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(await readDisk('notes.txt')).toBe('changed by someone else');
    expect(await readDisk('other.txt')).toBe('other');
  });

  it('does not write stale edits to another project switched during the hidden fresh read', async () => {
    const { tab, view } = await openDraft('notes.txt');
    await hideTab();
    await writeDisk('notes.txt', 'changed by someone else');
    const gate = deferNextRead();
    const { closing } = await startCloseSave(tab.id);
    expect(writeFile).not.toHaveBeenCalled();

    await act(async () => {
      view.rerender(<Browsers workdirOverride={`${workdir}-other`} />);
    });
    await act(async () => {
      gate.release(okText('notes.txt', 'changed by someone else'));
      await closing;
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(await readDisk('notes.txt')).toBe('changed by someone else');
  });

  it('does not write stale edits after the tab closes during the hidden fresh read', async () => {
    const { tab } = await openDraft('notes.txt');
    await hideTab();
    await writeDisk('notes.txt', 'changed by someone else');
    const gate = deferNextRead();
    const { closing } = await startCloseSave(tab.id);
    expect(writeFile).not.toHaveBeenCalled();

    await act(async () => {
      await closeTab(sessionId, tab.id, { skipBeforeClose: true });
    });
    await act(async () => {
      gate.release(okText('notes.txt', 'changed by someone else'));
      await closing;
    });
    expect(writeFile).not.toHaveBeenCalled();
    expect(tabStillOpen(tab.id)).toBe(false);
    expect(await readDisk('notes.txt')).toBe('changed by someone else');
  });

  it('runs the hidden fresh read and write once for two concurrent Save attempts', async () => {
    const { tab } = await openDraft('notes.txt');
    await hideTab();
    const gate = deferNextRead();
    const readsBefore = readCount();
    let closing1!: Promise<void>;
    let closing2!: Promise<void>;
    await act(async () => {
      closing1 = closeTab(sessionId, tab.id);
      closing2 = closeTab(sessionId, tab.id);
    });
    await chooseOpenDialog('save');
    expect(writeFile).not.toHaveBeenCalled();
    expect(readFile).toHaveBeenCalledTimes(readsBefore + 1);

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await chooseOpenDialog('save');
    expect(readFile).toHaveBeenCalledTimes(readsBefore + 1);

    await act(async () => {
      gate.release(okText('notes.txt', 'original'));
      await Promise.all([closing1, closing2]);
    });
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenCalledTimes(readsBefore + 1);
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it('writes the latest draft when an earlier hidden save is still writing', async () => {
    const { tab } = await openDraft('notes.txt');
    await hideTab();
    const slowWrite = deferNextWrite();
    const { closing: firstClose } = await startCloseSave(tab.id);
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(writeFile.mock.calls[0][0]).toMatchObject({
      relPath: 'notes.txt',
      content: 'original my edit',
    });

    await act(async () => { await setActiveTab(sessionId, tab.id); });
    const editor = await waitForEditorText('original my edit');
    await act(async () => {
      editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' newer edit' } });
    });
    await waitFor(() => expect(editor.state.doc.toString()).toBe('original my edit newer edit'));
    await hideTab();

    const { closing: secondClose } = await startCloseSave(tab.id);
    const readsBefore = readCount();
    readFile.mockImplementation(async ({ relPath }: { relPath: string }) => {
      await realDelay(20);
      return okText(relPath, readFileSync(filePath(relPath), 'utf8'), { mtimeMs: Date.now() });
    });
    slowWrite.release();
    await Promise.all([firstClose, secondClose]);
    await realDelay(100);
    expect(readCount()).toBe(readsBefore + 1);
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(writeFile.mock.calls[1][0]).toMatchObject({
      relPath: 'notes.txt',
      content: 'original my edit newer edit',
    });
    expect(await readDisk('notes.txt')).toBe('original my edit newer edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it('writes the latest draft when an earlier foreground save is still writing', async () => {
    const { tab } = await openDraft('notes.txt');
    const slowWrite = deferNextWrite();
    const { closing: firstClose } = await startCloseSave(tab.id);
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    const editor = await waitForEditorText('original my edit');
    await act(async () => {
      editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' newer edit' } });
    });
    await waitFor(() => expect(editor.state.doc.toString()).toBe('original my edit newer edit'));
    await hideTab();

    const { closing: secondClose } = await startCloseSave(tab.id);
    const readsBefore = readCount();
    readFile.mockImplementation(async ({ relPath }: { relPath: string }) => {
      await realDelay(20);
      return okText(relPath, readFileSync(filePath(relPath), 'utf8'), { mtimeMs: Date.now() });
    });
    slowWrite.release();
    await Promise.all([firstClose, secondClose]);
    await realDelay(100);
    expect(readCount()).toBe(readsBefore + 1);
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(writeFile.mock.calls[1][0]).toMatchObject({
      relPath: 'notes.txt',
      content: 'original my edit newer edit',
    });
    expect(await readDisk('notes.txt')).toBe('original my edit newer edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it('blocks a hidden close Save when an external change has an older modification time', async () => {
    const { tab, editor } = await openDraft('notes.txt');
    await hideTab();
    await writeDisk('notes.txt', 'restored older content');
    readFile.mockImplementation(async ({ relPath }: { relPath: string }) =>
      okText(relPath, 'restored older content', { mtimeMs: 1 }));

    await closeAndChoose(tab.id, 'save');
    expect(writeFile).not.toHaveBeenCalled();
    expect(await readDisk('notes.txt')).toBe('restored older content');
    expect(tabStillOpen(tab.id)).toBe(true);
    expect(editor.state.doc.toString()).toBe('original my edit');
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining(manualBlocked()));
    expect(bodyText()).toContain(manualBlocked());
  });

  it('keeps a queued second save working after the first write fails', async () => {
    const { tab } = await openDraft('notes.txt');
    await hideTab();
    const firstWrite = deferNextWrite('disk full');
    const secondWrite = deferNextWrite();
    const { closing: firstClose } = await startCloseSave(tab.id);
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    const { closing: secondClose } = await startCloseSave(tab.id);
    let firstSettled = false;
    firstClose.then(() => { firstSettled = true; });
    await act(async () => {
      firstWrite.release();
    });
    await waitFor(() => expect(firstSettled).toBe(true));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(2));
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    expect(tabStillOpen(tab.id)).toBe(true);

    await act(async () => {
      secondWrite.release();
      await Promise.all([firstClose, secondClose]);
    });
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it('prompts once and writes nothing for two concurrent hidden saves after an external change', async () => {
    const { tab } = await openDraft('notes.txt');
    await hideTab();
    await writeDisk('notes.txt', 'changed externally');
    const gate = deferNextRead();
    const readsBefore = readCount();
    let closing1!: Promise<void>;
    let closing2!: Promise<void>;
    await act(async () => {
      closing1 = closeTab(sessionId, tab.id);
      closing2 = closeTab(sessionId, tab.id);
    });
    await chooseOpenDialog('save');
    expect(writeFile).not.toHaveBeenCalled();
    expect(readFile).toHaveBeenCalledTimes(readsBefore + 1);

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await chooseOpenDialog('save');
    expect(readFile).toHaveBeenCalledTimes(readsBefore + 1);

    await act(async () => {
      gate.release(okText('notes.txt', 'changed externally'));
      await Promise.all([closing1, closing2]);
    });
    expect(readFile).toHaveBeenCalledTimes(readsBefore + 1);
    expect(writeFile).not.toHaveBeenCalled();
    expect(await readDisk('notes.txt')).toBe('changed externally');
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining(manualBlocked()));
    expect(bodyText()).toContain(manualBlocked());
    expect(tabStillOpen(tab.id)).toBe(true);

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });

  it('blocks a queued hidden save when the disk changes externally while an earlier write fails', async () => {
    const { tab } = await openDraft('notes.txt');
    await hideTab();
    const failedWrite = deferNextWrite('disk full');
    const { closing: firstClose } = await startCloseSave(tab.id);
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    const { closing: secondClose } = await startCloseSave(tab.id);
    await writeDisk('notes.txt', 'changed while writing');
    await act(async () => {
      failedWrite.release();
      await Promise.all([firstClose, secondClose]);
    });
    expect(await readDisk('notes.txt')).toBe('changed while writing');
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining(manualBlocked()));
    expect(bodyText()).toContain(manualBlocked());
    expect(tabStillOpen(tab.id)).toBe(true);

    await closeAndChoose(tab.id, 'save');
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(2));
    expect(await readDisk('notes.txt')).toBe('original my edit');
    expect(tabStillOpen(tab.id)).toBe(false);
  });
});
