// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import type { GhostHostUiContribution } from '@cindy/plugin-protocol';
import type { InstalledGhost } from '../../../shared/ghost';
import { NativePluginUiState } from '../../../main/mcp-apps/nativeState';
import type { PluginUiStateChange } from '../../../shared/pluginUi';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { PluginUiComposerActionScope, PluginUiProvider, PluginUiSlot } from '../PluginUiContributions';

const installed = vi.hoisted(() => ({ ghosts: [] as InstalledGhost[] }));
const failed = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { error: failed } }));
const page = vi.hoisted(() => ({ mounted: vi.fn(), released: vi.fn() }));
vi.mock('../useInstalledGhosts', () => ({ useInstalledGhosts: () => installed.ghosts,
  readInstalledGhostsSnapshot: () => installed.ghosts }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../PluginUiView', async () => {
  const { useEffect } = await import('react');
  return { PluginUiView: ({ sessionId }: { sessionId: string | null }) => {
    useEffect(() => { page.mounted(sessionId); return () => { page.released(sessionId); }; }, []);
    return <div>Local page</div>;
  } };
});

type Position = 'composer.header' | 'composer.toolbar' | 'statusbar' | 'session.header';
let receive: ((update: { epoch: string; updates: PluginUiStateChange[] }) => void) | undefined;
let host: NativePluginUiState;
let actions: { session: string | null; instance: string; resolve(): void; reject(): void }[];

beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => {};
  page.mounted.mockClear(); page.released.mockClear(); failed.mockClear();
  actions = [];
  const authority = {};
  host = new NativePluginUiState({ owner: () => 'owner', authority: () => authority, demand: () => {},
    send: (_caller, epoch, updates) => receive?.({ epoch, updates }) });
  const mcpApps = vi.fn((session: string | null, input: { op: string; epoch: string; entries: []; instanceId: string }) => {
    if (input.op === 'native-interest') return Promise.resolve({ updates: host.subscribe('renderer:1', input.epoch, input.entries) });
    return new Promise<object>((resolve, reject) => { actions.push({ session, instance: input.instanceId,
      resolve: () => resolve({}), reject: () => reject(new Error('fixture')) }); });
  });
  window.electronAPI = { maker: { mcpApps, onPluginUiState: (listener: NonNullable<typeof receive>) => {
    receive = listener; return () => { receive = undefined; };
  } } } as unknown as typeof window.electronAPI;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function install(...contributions: GhostHostUiContribution[]) {
  installed.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    manifest: { schemaVersion: 3, id: 'planner', name: 'Planner', kind: 'chip', entry: 'main.js', version: '1',
      tools: [{ name: 'refresh', description: 'Refresh' }], mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: { refresh: { visibility: ['app'] } } },
        host: { views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'task' }], contributions } } } }];
}
const popover = (position: Position): GhostHostUiContribution =>
  ({ id: 'open', title: 'Open here', position, view: 'view', presentation: 'popover' });
const tool: GhostHostUiContribution = { id: 'go', title: 'Go', position: 'composer.header', tool: 'refresh' };
const select: GhostHostUiContribution = { id: 'scope', title: 'Scope', position: 'composer.header', kind: 'select',
  tool: 'refresh', options: [{ label: 'All', value: 'all' }] };
const scene = (sessionId: string | null, position: Position = 'composer.header') => <>
  <textarea aria-label="composer" />
  <PluginUiProvider><PluginUiSlot position={position} sessionId={sessionId} /></PluginUiProvider>
</>;
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const scope = () => screen.getByRole('combobox', { name: 'Scope' });
const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
async function choose() {
  fireEvent.click(scope());
  fireEvent.click(await screen.findByRole('option', { name: 'All' }));
}

it.each(['composer.header', 'composer.toolbar', 'statusbar', 'session.header'] as const)(
  'releases a %s popover on task change and does not reopen it on return', async position => {
    install(popover(position));
    const view = render(scene('task-a', position));
    fireEvent.click(button('Open here'));
    await screen.findByText('Local page');
    view.rerender(scene('task-b', position));
    await settle();
    expect(screen.queryByText('Local page')).toBeNull();
    view.rerender(scene('task-a', position));
    await settle();
    expect(screen.queryByText('Local page')).toBeNull();
    expect(page.mounted.mock.calls).toEqual([['task-a']]);
    expect(page.released).toHaveBeenCalledTimes(1);
  });

it('does not pull focus back to the plugin button when the task changes', async () => {
  install(popover('composer.header'));
  const view = render(scene('task-a'));
  fireEvent.click(button('Open here'));
  await screen.findByText('Local page');
  await settle();
  view.rerender(scene('task-b'));
  await settle();
  expect(document.activeElement).not.toBe(button('Open here'));
});

it('closes an open option list on task change', async () => {
  install(select);
  const view = render(scene('task-a'));
  fireEvent.click(scope());
  await screen.findByRole('option', { name: 'All' });
  view.rerender(scene('task-b'));
  await settle();
  expect(screen.queryByRole('option')).toBeNull();
  expect(actions).toHaveLength(0);
});

it('keeps the popover and the selection while the task stays the same', async () => {
  install(select, popover('composer.header'));
  const view = render(scene('task-a'));
  await choose();
  await act(async () => { actions[0].resolve(); });
  await settle();
  fireEvent.click(button('Open here'));
  await screen.findByText('Local page');
  view.rerender(scene('task-a'));
  await settle();
  expect(screen.getByText('Local page')).toBeTruthy();
  expect(scope().textContent).toContain('All');
  expect(page.mounted).toHaveBeenCalledTimes(1);
});

it('scopes a running action to its task and never starts it twice after switching back', async () => {
  install(tool);
  const view = render(scene('task-a'));
  fireEvent.click(button('Go'));
  view.rerender(scene('task-b'));
  expect(button('Go').disabled).toBe(false);
  view.rerender(scene('task-a'));
  expect(button('Go').disabled).toBe(true);
  fireEvent.click(button('Go'));
  await settle();
  expect(actions.map(action => action.session)).toEqual(['task-a']);
  view.rerender(scene('task-b'));
  fireEvent.click(button('Go'));
  await settle();
  await act(async () => { actions[0].resolve(); });
  expect(button('Go').disabled).toBe(true);
  view.rerender(scene('task-a'));
  expect(button('Go').disabled).toBe(false);
  expect(actions.map(action => action.session)).toEqual(['task-a', 'task-b']);
});

it('keeps a late selection result out of the next task', async () => {
  install(select);
  const view = render(scene('task-a'));
  await choose();
  view.rerender(scene('task-b'));
  await act(async () => { actions[0].resolve(); });
  expect(scope().textContent).not.toContain('All');
  view.rerender(scene('task-a'));
  expect(scope().textContent).toContain('All');
  expect(actions).toHaveLength(1);
});

it('resets when a surface without a task ID gains one', async () => {
  install(select);
  const view = render(scene(null));
  await choose();
  await act(async () => { actions[0].resolve(); });
  expect(scope().textContent).toContain('All');
  view.rerender(scene('task-a'));
  expect(scope().textContent).not.toContain('All');
});

it('releases a dynamic popover when the next task has no matching item', async () => {
  install({ id: 'actions', title: 'Template', position: 'composer.header', dynamicItems: true, presentation: 'popover', view: 'view' });
  const editor = new Editor({ extensions: [Document, Paragraph, Text] });
  const dynamic = (sessionId: string) => <PluginUiProvider>
    <PluginUiComposerActionScope sessionId={sessionId} editor={editor} disabled={false}>
      <PluginUiSlot position="composer.header" sessionId={sessionId} />
    </PluginUiComposerActionScope>
  </PluginUiProvider>;
  const view = render(dynamic('task-a'));
  await waitFor(() => expect(host.consumers('planner')).toHaveLength(1));
  await act(async () => { host.publish('planner', 'actions', { sessionId: 'task-a' }, () => ({ visible: true,
    items: [{ id: 'two', title: 'Second' }] })); });
  fireEvent.click(button('Second'));
  await screen.findByText('Local page');
  view.rerender(dynamic('task-b'));
  await settle();
  expect(screen.queryByText('Local page')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Second' })).toBeNull();
  expect(page.mounted).toHaveBeenCalledTimes(1);
  view.unmount();
  editor.destroy();
});

it('closes the overflow bar on task change', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const width = this.hasAttribute('data-plugin-composer-header') ? 60 : 100;
    return { width, height: 24, left: 0, right: width, top: 0, bottom: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
  install(tool);
  const view = render(scene('task-a'));
  fireEvent.click(button('sidebar.navigation.more'));
  expect(await screen.findByRole('dialog', { name: 'sidebar.navigation.more' })).toBeTruthy();
  view.rerender(scene('task-b'));
  await settle();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).not.toBe(button('sidebar.navigation.more'));
  view.rerender(scene('task-a'));
  await settle();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(actions).toHaveLength(0);
});

function narrowHeader() {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const width = this.hasAttribute('data-plugin-composer-header') ? 60 : 100;
    return { width, height: 24, left: 0, right: width, top: 0, bottom: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
}
async function overflowButton() {
  fireEvent.click(button('sidebar.navigation.more'));
  const bar = await screen.findByRole('dialog', { name: 'sidebar.navigation.more' });
  return within(bar).getByRole('button', { name: 'Go' }) as HTMLButtonElement;
}

it('keeps an unfinished overflow action disabled when the overflow bar is rebuilt', async () => {
  narrowHeader();
  install(tool);
  const view = render(scene('task-a'));
  fireEvent.click(await overflowButton());
  view.rerender(scene('task-b'));
  await settle();
  expect((await overflowButton()).disabled).toBe(false);
  view.rerender(scene('task-a'));
  await settle();
  const rebuilt = await overflowButton();
  expect(rebuilt.disabled).toBe(true);
  fireEvent.click(rebuilt);
  await settle();
  expect(actions).toHaveLength(1);
  await act(async () => { actions[0].resolve(); });
  expect(rebuilt.disabled).toBe(false);
  fireEvent.click(rebuilt);
  expect(actions).toHaveLength(2);
});

it('keeps an unfinished dynamic item disabled after it is removed and published again', async () => {
  install({ id: 'actions', title: 'Template', position: 'composer.header', dynamicItems: true, tool: 'refresh' });
  const editor = new Editor({ extensions: [Document, Paragraph, Text] });
  const view = render(<PluginUiProvider>
    <PluginUiComposerActionScope sessionId="task-a" editor={editor} disabled={false}>
      <PluginUiSlot position="composer.header" sessionId="task-a" />
    </PluginUiComposerActionScope>
  </PluginUiProvider>);
  await waitFor(() => expect(host.consumers('planner')).toHaveLength(1));
  const publish = async (...ids: string[]) => { await act(async () => {
    host.publish('planner', 'actions', { sessionId: 'task-a' }, () => ({ visible: true, items: ids.map(id => ({ id, title: id })) }));
  }); };
  await publish('one', 'two');
  fireEvent.click(button('one'));
  await publish();
  await publish('one', 'two');
  expect(button('one').disabled).toBe(true);
  expect(button('two').disabled).toBe(false);
  fireEvent.click(button('one'));
  expect(actions).toHaveLength(1);
  await publish();
  await act(async () => { actions[0].resolve(); });
  await publish('one', 'two');
  expect(button('one').disabled).toBe(false);
  view.unmount();
  editor.destroy();
});

it.each(['resolve', 'reject'] as const)('releases a rebuilt control after the old action settles by %s', async outcome => {
  install(tool);
  const slot = (key: string) => <PluginUiProvider><PluginUiSlot key={key} position="composer.header" sessionId="task-a" /></PluginUiProvider>;
  const view = render(slot('first'));
  fireEvent.click(button('Go'));
  view.rerender(slot('second'));
  expect(button('Go').disabled).toBe(true);
  await act(async () => { actions[0][outcome](); });
  expect(button('Go').disabled).toBe(false);
  expect(failed).toHaveBeenCalledTimes(outcome === 'reject' ? 1 : 0);
  expect(actions).toHaveLength(1);
});

it('isolates unfinished actions between same-named plugins and messages', async () => {
  install({ ...tool, position: 'message.actions' });
  const first = installed.ghosts[0];
  installed.ghosts = [first, { ...first, dir: '/other', manifest: { ...first.manifest, id: 'other' } }];
  render(<PluginUiProvider>
    <PluginUiSlot position="message.actions" sessionId="task-a" clientId="one" />
    <PluginUiSlot position="message.actions" sessionId="task-a" clientId="two" />
  </PluginUiProvider>);
  const buttons = screen.getAllByRole('button', { name: 'Go' }) as HTMLButtonElement[];
  expect(buttons).toHaveLength(4);
  fireEvent.click(buttons[0]);
  expect(buttons.map(item => item.disabled)).toEqual([true, false, false, false]);
  for (const item of buttons.slice(1)) fireEvent.click(item);
  expect(actions.map(action => action.instance)).toEqual(['planner', 'other', 'planner', 'other']);
});

it('does not let a previous owner\'s completion release the next owner\'s action', async () => {
  setDataOwnerGeneration('owner-a', 1);
  install(tool);
  render(scene('task-a'));
  fireEvent.click(button('Go'));
  await act(async () => { setDataOwnerGeneration('owner-b', 2); });
  expect(button('Go').disabled).toBe(false);
  fireEvent.click(button('Go'));
  await act(async () => { actions[0].resolve(); });
  expect(button('Go').disabled).toBe(true);
  expect(actions).toHaveLength(2);
  await act(async () => { actions[1].resolve(); });
  expect(button('Go').disabled).toBe(false);
  setDataOwnerGeneration(null);
});
