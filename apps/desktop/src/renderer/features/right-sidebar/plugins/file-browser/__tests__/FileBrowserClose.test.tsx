// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { i18n } from '@/i18n';
import { TabStrip } from '../../../TabBar';
import {
  _resetStore, addTab, closeTab, getBucket, hasTabCloseInterceptor, setActiveTab, setTabCloseInterceptor, subscribe,
} from '../../../store';
import { FileBrowserBody } from '../FileBrowserBody';
import type { FileBrowserState } from '../index';
import '../index';

vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));

const scrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
const sessionId = 'browser-close';
const bucket = () => getBucket(sessionId);

function Browsers() {
  const { tabs, activeTabId } = useSyncExternalStore(subscribe, bucket);
  return (
    <ConfirmDialogProvider>
      <TabStrip tabs={tabs} activeTabId={activeTabId} creationMenu={{ items: [], select: vi.fn() }}
        onClose={id => void closeTab(sessionId, id)} onActivate={id => void setActiveTab(sessionId, id)}
        onReorder={vi.fn()} />
      {tabs.map(({ id, state }) => (
        <FileBrowserBody key={id} state={state as FileBrowserState} active={activeTabId === id}
          ctx={{ sessionId, tabId: id, workdir: '/close', remoteHostId: null, deviceLinkDeviceId: null,
            patchState: vi.fn(), onVisibilityChange: vi.fn(),
            setCloseInterceptor: interceptor => setTabCloseInterceptor(id, interceptor) }} />
      ))}
    </ConfirmDialogProvider>
  );
}

afterEach(() => {
  cleanup();
  if (scrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollTo);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
  _resetStore();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openFile() {
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'] });
  const writeFile = vi.fn().mockResolvedValue({ ok: true, size: 7, mtimeMs: 2 });
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => [], startWatch: vi.fn(), stopWatch: vi.fn(), onEvent: () => () => {}, writeFile,
      readFile: async ({ relPath }: { relPath: string }) => ({
        ok: true, data: { relPath, content: 'A', size: 1, mtimeMs: 1, truncated: false },
      }),
    },
    search: { onEvent: () => () => {} }, onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const tab = await addTab(sessionId, 'file-browser', { selectedFilePath: 'draft.txt' });
  const view = render(<Browsers />);
  await act(async () => {});
  const editor = EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
  const close = () => fireEvent.click(screen.getAllByLabelText(i18n.t('rightSidebar.tabs.tabCloseAria'))[0]);
  return { tab, editor, writeFile, close };
}

it.each([
  { action: 'cancel', fail: false, closed: false },
  { action: 'tertiary', fail: false, closed: true },
  { action: 'save', fail: true, closed: false },
  { action: 'save', fail: false, closed: true },
] as const)('protects the correct draft on tab close: $action, failure=$fail', async ({ action, fail, closed }) => {
  const { tab, editor, writeFile, close } = await openFile();
  act(() => { editor.dispatch({ changes: { from: 1, insert: ' draft' } }); });
  if (action === 'save') {
    await act(async () => { await addTab(sessionId, 'file-browser', { selectedFilePath: 'other.txt' }); });
    expect(bucket().activeTabId).not.toBe(tab.id);
  }
  if (fail) writeFile.mockResolvedValueOnce({ ok: false, message: 'write failed' });
  await act(async () => { close(); });
  expect(bucket().tabs).toContain(tab);
  expect(screen.getByRole('alertdialog').textContent).toContain(
    i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.descriptionCloseTab', { path: 'draft.txt' }),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: i18n.t(`ccAgent.workdirBrowse.confirmSwitchAway.${action}`) }));
  });
  if (action === 'save') {
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ relPath: 'draft.txt', content: 'A draft' }));
  } else {
    expect(writeFile).not.toHaveBeenCalled();
  }
  expect(bucket().tabs.includes(tab)).toBe(!closed);
  expect(hasTabCloseInterceptor(tab.id)).toBe(!closed);
  if (!closed) expect(editor.state.doc.toString()).toBe('A draft');
});

it('closes an unedited file immediately without a prompt or disk write', async () => {
  const { close, writeFile } = await openFile();
  await act(async () => { close(); });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(bucket().tabs).toEqual([]);
  expect(writeFile).not.toHaveBeenCalled();
});

it('checks the foreground editor when navigating back after opening a second file', async () => {
  const { tab, editor, writeFile } = await openFile();
  act(() => { editor.dispatch({ changes: { from: 1, insert: ' draft' } }); });
  await act(async () => { await addTab(sessionId, 'file-browser', { selectedFilePath: 'other.txt' }); });
  await act(async () => { await setActiveTab(sessionId, tab.id); });
  fireEvent.click(screen.getAllByTitle('close')[0]);
  expect(screen.getByRole('alertdialog').textContent).toContain(
    i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.descriptionSwitchFile', { path: 'draft.txt' }),
  );
  fireEvent.click(screen.getByRole('button', { name: i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.cancel') }));
  expect(editor.state.doc.toString()).toBe('A draft');
  expect(writeFile).not.toHaveBeenCalled();
});
