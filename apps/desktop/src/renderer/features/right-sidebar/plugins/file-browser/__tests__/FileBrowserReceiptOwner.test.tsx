// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { i18n } from '@/i18n';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { FileBrowserBody } from '../FileBrowserBody';
import type { FileBrowserState } from '../index';

vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));

type Source = 'local' | 'device';
type Change = { workdir: string; relPath: string; type: 'change' };
type Push = { deviceId: string; channel: string; payload: Change };
type Receipt = { ok: true; size: number; mtimeMs: number };
type Request = { op?: string; workdir: string; relPath: string; content: string };

const AUTOSAVE_MS = 950;
const DIALOG_CLOSE_MS = 200;
const owner = getDataOwnerGeneration();
let run = 0;

beforeEach(() => {
  setDataOwnerGeneration('late-receipt-test');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
});

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function openFirst(source: Source) {
  const workdir = `/receipt-owner-${source}-${++run}`;
  const files = new Map([
    [`${workdir}/first.md`, 'first'], [`${workdir}/second.md`, 'second'], ['/outside/outside.md', 'outside'],
  ]);
  const receipts: Array<() => void> = [];
  const listeners = new Set<(event: Change) => void>();
  const pushes = new Set<(event: Push) => void>();
  const readFile = vi.fn(async (request: Request) => {
    if (request.relPath.endsWith('.mp4')) return { ok: false, code: 'BINARY_FILE' };
    const content = files.get(`${request.workdir}/${request.relPath}`)!;
    return { ok: true, data: { relPath: request.relPath, content, size: content.length, mtimeMs: 1, truncated: false } };
  });
  const listDir = async () => ['first.md', 'second.md', 'clip.mp4']
    .map(name => ({ name, relPath: name, type: 'file', size: 8, mtimeMs: 1 }));
  const stat = async (request: Request) => ({ type: 'file', relPath: request.relPath, size: 1024, mtimeMs: 1 });
  const writeFile = vi.fn((request: Request) => {
    files.set(`${request.workdir}/${request.relPath}`, request.content);
    return new Promise<Receipt>(resolve => {
      receipts.push(() => resolve({ ok: true, size: request.content.length, mtimeMs: 2 }));
    });
  });
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir, startWatch: vi.fn(), stopWatch: vi.fn(), cachePut: vi.fn(), readFile, writeFile, stat,
      fetchRemote: async () => ({ ok: true, cachePath: '/cache/clip.mp4' }), onTransferProgress: () => () => {},
      onEvent: (listener: (event: Change) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    deviceLink: {
      subscribe: vi.fn(), unsubscribe: vi.fn(), onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
      onRemotePush: (listener: (event: Push) => void) => {
        pushes.add(listener);
        return () => pushes.delete(listener);
      },
      invoke: async (_id: string, _channel: string, [request]: [Request]) => {
        if (request.op === 'readFile') return readFile(request);
        if (request.op === 'writeFile') return writeFile(request);
        if (request.op === 'stat') return stat(request);
        if (request.op === 'listDir') return listDir();
        return [];
      },
    },
    search: { onEvent: () => () => {} }, onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const patch = { current: (_next: Partial<FileBrowserState>) => {} };
  function Tab() {
    const [state, setState] = useState<FileBrowserState>({ selectedFilePath: 'first.md' });
    patch.current = next => setState(previous => ({ ...previous, ...next }));
    const [ctx] = useState(() => ({
      sessionId: '', tabId: `owner-${run}`, workdir, remoteHostId: null,
      deviceLinkDeviceId: source === 'device' ? 'peer' : null,
      patchState: (next: unknown) => patch.current(next as Partial<FileBrowserState>),
      onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
    }));
    return <FileBrowserBody ctx={ctx} state={state} />;
  }
  const view = render(<ConfirmDialogProvider><Tab /></ConfirmDialogProvider>);
  await settle();
  const node = () => view.container.querySelector<HTMLElement>('.cm-editor');
  const editor = () => EditorView.findFromDOM(node()!)!;
  const mac = getAppShortcutPlatform() === 'darwin';
  return {
    files, workdir, readFile, writeFile, view, node,
    text: () => (node() ? editor().state.doc.toString() : null),
    type: (insert: string) => act(async () => {
      editor().dispatch({ changes: { from: editor().state.doc.length, insert } });
    }),
    save: () => act(async () => {
      fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', ctrlKey: !mac, metaKey: mac });
    }),
    notify: (relPath: string) => act(async () => {
      const payload: Change = { workdir, relPath, type: 'change' };
      for (const listener of listeners) listener(payload);
      for (const push of pushes) push({ deviceId: 'peer', channel: 'maker:file-browser:event', payload });
    }),
    delayNextRead: () => {
      const gate = Promise.withResolvers<void>();
      const read = readFile.getMockImplementation()!;
      readFile.mockImplementationOnce(async request => {
        await gate.promise;
        return read(request);
      });
      return () => act(async () => { gate.resolve(); });
    },
    receive: (index: number) => act(async () => { receipts[index](); }),
    leaveForPreview: async () => {
      await act(async () => { patch.current({ externalFilePath: '/outside/outside.md', externalFileNonce: 1 }); });
      fireEvent.click(view.getByRole('button', { name: i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.tertiary') }));
      await settle();
      expect(editor().state.doc.toString()).toBe('outside');
    },
    landOnReceipt: () => writeFile.mockImplementationOnce(request => new Promise<Receipt>(resolve => {
      receipts.push(() => {
        files.set(`${request.workdir}/${request.relPath}`, request.content);
        resolve({ ok: true, size: request.content.length, mtimeMs: 2 });
      });
    })),
    showTree: () => fireEvent.click(view.getByText(i18n.t('ccAgent.workdirBrowse.projectTree'))),
    pickInTree: async (relPath: string) => {
      fireEvent.click(view.getByText(relPath));
      await settle();
      const discard = view.queryByRole('button', { name: i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.tertiary') });
      if (discard) fireEvent.click(discard);
      await settle();
    },
    open: async (relPath: string) => {
      fireEvent.click(view.getByTitle(workdir.slice(1)));
      await settle();
      fireEvent.click(view.getByText(relPath));
      await settle();
    },
  };
}

it.each(['local', 'device'] as const)(
  'keeps edits in the next file when the previous file receipt arrives late (%s)', async source => {
    const tab = await openFirst(source);
    await tab.type(' saved');
    await tab.save();
    await tab.leaveForPreview();
    await tab.open('second.md');
    expect(tab.text()).toBe('second');
    const editor = tab.node();
    await tab.type(' draft');

    await tab.receive(0);
    const finishRead = tab.delayNextRead();
    await tab.notify('second.md');
    await settle();
    expect(tab.node()).toBe(editor);
    await finishRead();
    expect(tab.text()).toBe('second draft');
    await settle(AUTOSAVE_MS);
    expect(tab.files.get(`${tab.workdir}/second.md`)).toBe('second draft');
    expect(tab.files.get(`${tab.workdir}/first.md`)).toBe('first saved');
  });

it.each(['local', 'device'] as const)(
  'keeps the next video on screen when the previous file receipt arrives late (%s)', async source => {
    const tab = await openFirst(source);
    await tab.type(' saved');
    await tab.save();
    await tab.leaveForPreview();
    await tab.open('clip.mp4');
    const video = tab.view.container.querySelector('video');
    expect(video).not.toBeNull();

    await tab.receive(0);
    await settle();
    expect(tab.view.container.querySelector('video')).toBe(video);
  });

it.each(['local', 'device'] as const)(
  'keeps newer content of a reopened file when its earlier receipt arrives late (%s)', async source => {
    const tab = await openFirst(source);
    await tab.type(' saved');
    await tab.save();
    await tab.leaveForPreview();
    tab.files.set(`${tab.workdir}/first.md`, 'external');
    await tab.notify('first.md');
    await tab.open('first.md');
    expect(tab.text()).toBe('external');

    await tab.receive(0);
    await settle();
    expect(tab.text()).toBe('external');
    await tab.type(' more');
    await settle(AUTOSAVE_MS);
    expect(tab.files.get(`${tab.workdir}/first.md`)).toBe('external more');
    expect(tab.view.queryByRole('alert')).toBeNull();
  });

it('keeps a draft without a conflict when the reopened file already shows the saved content', async () => {
  const tab = await openFirst('local');
  await tab.type(' saved');
  await tab.save();
  await tab.leaveForPreview();
  await tab.notify('first.md');
  await tab.open('first.md');
  expect(tab.text()).toBe('first saved');
  await tab.type(' draft');

  await tab.receive(0);
  await settle(AUTOSAVE_MS * 2);
  expect(tab.files.get(`${tab.workdir}/first.md`)).toBe('first saved draft');
  expect(tab.view.queryByRole('alert')).toBeNull();
});

it.each(['local', 'device'] as const)(
  'keeps the second save when two receipts of a reopened file arrive out of order (%s)', async source => {
    const tab = await openFirst(source);
    await tab.type(' one');
    await tab.save();
    await tab.leaveForPreview();
    await tab.notify('first.md');
    await tab.open('first.md');
    await tab.type(' two');
    await tab.save();
    expect(tab.writeFile).toHaveBeenCalledTimes(2);

    await tab.receive(1);
    const finishRead = tab.delayNextRead();
    await tab.receive(0);
    expect(tab.text()).toBe('first one two');
    await finishRead();
    await tab.type(' three');
    await settle(AUTOSAVE_MS);
    expect(tab.files.get(`${tab.workdir}/first.md`)).toBe('first one two three');
    expect(tab.view.queryByRole('alert')).toBeNull();
  });

it('shows the saved content when the write lands after switching directly to another file and back', async () => {
  const tab = await openFirst('local');
  tab.showTree();
  await settle();
  await tab.type(' saved');
  tab.landOnReceipt();
  await tab.save();
  await tab.pickInTree('second.md');
  expect(tab.text()).toBe('second');
  await tab.pickInTree('first.md');
  expect(tab.text()).toBe('first');

  await tab.receive(0);
  await settle();
  expect(tab.text()).toBe('first saved');
  await tab.pickInTree('second.md');
  expect(tab.text()).toBe('second');
});

it('keeps a new draft when a save-and-switch started before reopening the file finishes', async () => {
  const tab = await openFirst('local');
  const answer = async (choice: 'saveAndSwitch' | 'tertiary') => {
    fireEvent.click(tab.view.getByRole('button', { name: i18n.t(`ccAgent.workdirBrowse.confirmSwitchAway.${choice}`) }));
    await settle(DIALOG_CLOSE_MS);
  };
  tab.showTree();
  await settle();
  await tab.type(' saved');
  fireEvent.click(tab.view.getByText('second.md'));
  await answer('saveAndSwitch');
  expect(tab.writeFile).toHaveBeenCalledTimes(1);

  fireEvent.click(tab.view.getByTitle(tab.workdir.slice(1)));
  await answer('tertiary');
  expect(tab.node()).toBeNull();
  const listed = tab.view.getAllByText('first.md').find(entry => !entry.closest('.rsb-fbody-tree-pane'));
  fireEvent.click(listed!);
  await settle();
  const editor = tab.node();
  expect(tab.text()).toBe('first saved');
  await tab.type(' draft');

  await tab.receive(0);
  await settle();
  expect(tab.node()).toBe(editor);
  expect(tab.text()).toBe('first saved draft');
  await settle(AUTOSAVE_MS);
  expect(tab.files.get(`${tab.workdir}/first.md`)).toBe('first saved draft');
  expect(tab.files.get(`${tab.workdir}/second.md`)).toBe('second');
});
