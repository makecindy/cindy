// @vitest-environment jsdom

import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { i18n } from '@/i18n';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { dispatchForwardedAppShortcut } from '@/lib/desktopShortcutCommands';
import { RightSidebarShell } from '../RightSidebarShell';
import { tabGroupPanelComponent } from '../TabGroupPanel';
import { TabGroupHostProvider } from '../tabGroupHost';
import '../plugins/file-browser/FileBrowserBody';
import { __resetTabGroupsForTest } from '../tabGroups';
import { _resetStore, addTab, ensureHydrated } from '../store';

const LeftTabGroup = tabGroupPanelComponent('left');
const sessionId = 'file-browser-group-save';
const workdir = '/group-save';
const leftFile = 'left.txt';
const rightFile = 'right.txt';
const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');

afterEach(() => {
  cleanup();
  _resetStore();
  __resetTabGroupsForTest();
  vi.unstubAllGlobals();
  if (scrollToDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollToDescriptor);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
});

async function renderFileGroups(first: 'left' | 'right' = 'right') {
  await i18n.changeLanguage('en');
  const writeFile = vi.fn().mockResolvedValue({ ok: true, size: 64, mtimeMs: 2 });
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => [], startWatch: vi.fn(), stopWatch: vi.fn(), onEvent: () => () => {},
      stat: async () => ({ mtimeMs: 1, size: 64 }),
      readFile: async ({ relPath }: { relPath: string }) => ({
        ok: true, data: { kind: 'text', relPath, content: relPath, size: relPath.length, mtimeMs: 1, truncated: false },
      }),
      writeFile,
    },
    search: { onEvent: () => () => {} },
    onRsbBrowserCommand: () => () => {},
    onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  await ensureHydrated(sessionId);
  await addTab(sessionId, 'file-browser', { selectedFilePath: leftFile }, { groupId: 'left' });
  await addTab(sessionId, 'file-browser', { selectedFilePath: rightFile });
  const host = { sessionId, workdir, remoteHostId: null, isMac: true, sidebarCollapsed: false, hasRailChromeActions: false };
  const scene = (groups: 'left' | 'right' | 'both') => (
    <ConfirmDialogProvider>
      <TabGroupHostProvider value={host}>
        <main>
          {groups !== 'right' && <LeftTabGroup paneId="left-file-group" />}
          {groups !== 'left' && (
            <section aria-label="Right file group"><RightSidebarShell {...host} /></section>
          )}
          <button type="button">Outside both editors</button>
        </main>
      </TabGroupHostProvider>
    </ConfirmDialogProvider>
  );
  const view = render(scene(first));
  const editorIn = async (selector: string) => {
    const node = await waitFor(() => {
      const el = view.container.querySelector<HTMLElement>(`${selector} .cm-editor`);
      expect(el).not.toBeNull();
      return el!;
    });
    const editor = EditorView.findFromDOM(node);
    expect(editor).not.toBeNull();
    expect(node.closest('[aria-hidden="true"]')).toBeNull();
    return editor!;
  };
  const selectors = { left: '[data-tab-group="left"]', right: '[aria-label="Right file group"]' };
  const second = first === 'right' ? 'left' : 'right';
  const firstEditor = await editorIn(selectors[first]);
  view.rerender(scene('both'));
  const secondEditor = await editorIn(selectors[second]);
  const left = first === 'left' ? firstEditor : secondEditor;
  const right = first === 'right' ? firstEditor : secondEditor;
  return { ...view, left, right, writeFile };
}

function edit(editor: EditorView) {
  editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' edited' } });
}

function keyboardSave(target: Element): boolean {
  const isMac = getAppShortcutPlatform() === 'darwin';
  return !fireEvent.keyDown(target, { key: 's', code: 'KeyS', metaKey: isMac, ctrlKey: !isMac });
}

it.each([
  { route: 'keyboard', first: 'right', focused: 'left', file: leftFile },
  { route: 'keyboard', first: 'left', focused: 'right', file: rightFile },
  { route: 'forwarded dispatcher', first: 'right', focused: 'right', file: rightFile },
] as const)('writes only the $focused tab when it owns focus for $route save', async ({ route, first, focused, file }) => {
  const layout = await renderFileGroups(first);
  const editor = layout[focused];
  await act(async () => {
    edit(layout.left);
    edit(layout.right);
    editor.focus();
    expect(document.activeElement).toBe(editor.contentDOM);
  });
  expect(layout.writeFile).not.toHaveBeenCalled();
  const save = route === 'keyboard' ? () => keyboardSave(editor.contentDOM) : () => dispatchForwardedAppShortcut('save-file');
  await act(async () => { expect(save()).toBe(true); });
  expect(layout.writeFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ relPath: file, content: file + ' edited' }));
});

it('does not write another dirty tab when the focused editor is unchanged', async () => {
  const { left, right, writeFile } = await renderFileGroups();
  await act(async () => {
    edit(right);
    left.focus();
    expect(document.activeElement).toBe(left.contentDOM);
    expect(keyboardSave(left.contentDOM)).toBe(true);
  });
  expect(writeFile).not.toHaveBeenCalled();
});

it('keeps global keyboard save with no explicit file editor focus', async () => {
  const { right, writeFile, getByRole } = await renderFileGroups();
  const outside = getByRole('button', { name: 'Outside both editors' });
  await act(async () => {
    edit(right);
    outside.focus();
    expect(document.activeElement).toBe(outside);
    expect(keyboardSave(outside)).toBe(true);
  });
  expect(writeFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    relPath: rightFile, content: rightFile + ' edited',
  }));
});
