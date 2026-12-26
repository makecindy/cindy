// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { acquireAppInteractionLock } from '@/lib/appInteractionLock';
import { openPluginUiView } from '@/features/right-sidebar/lib/openPluginUiView';
import type { InstalledGhost } from '../../../shared/ghost';
import { DEFAULT_PLUGIN_UI_REGIONS } from '../../../shared/pluginUi';
import { PluginUiProvider } from '../PluginUiContributions';
import { PluginUiHost } from '../PluginUiHost';
import { pluginUiSelection } from '../pluginUiContext';
import { applyPluginUiRegions } from '../pluginUiVisibility';

vi.mock('../useInstalledGhosts', () => ({ useInstalledGhosts: () => plugins }));
vi.mock('@/features/right-sidebar/lib/openPluginUiView', () => ({ openPluginUiView: vi.fn(async () => {}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const plugins: InstalledGhost[] = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
  manifest: { schemaVersion: 3, id: 'notes', name: 'Notes', kind: 'chip', entry: 'main.js', version: '1', tools: [],
    mcpApps: { ui: { resources: [{ uri: 'ui://notes', file: 'notes.html' }], tools: {} },
      host: {
        views: [{ id: 'clip', title: 'Clip', resourceUri: 'ui://notes', scope: 'task' },
          { id: 'all', title: 'All', resourceUri: 'ui://notes', scope: 'global' }],
        commands: [{ id: 'capture', title: 'Capture', view: 'clip', shortcut: 'Ctrl+Alt+Q' },
          { id: 'show', title: 'Show', view: 'all', shortcut: 'Ctrl+Alt+J' }],
      } } } }];

beforeEach(() => {
  window.electronAPI = { maker: { onPluginUiAction: () => () => {} } } as unknown as typeof window.electronAPI;
});
afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  vi.clearAllMocks();
});

function pane(id: string, local = true) {
  return <section key={id} data-plugin-ui-task={local ? id : undefined}>
    <div data-plugin-ui-element="messages" data-plugin-ui-selection-task={local ? id : undefined}>
      <p data-message-client-id="one">{id}</p>
    </div>
    <textarea aria-label={id} />
  </section>;
}

const scene = (first = 'alpha') => <PluginUiProvider host={<PluginUiHost />}>
  {pane(first)}{pane('bravo')}{pane('remote', false)}<input aria-label="search" />
</PluginUiProvider>;
const select = (from = 'alpha', to = from, start = 0, end = 4) =>
  document.getSelection()!.setBaseAndExtent(screen.getByText(from).firstChild!, start, screen.getByText(to).firstChild!, end);
const press = (options: KeyboardEventInit = {}) => fireEvent.keyDown(document.activeElement!, {
  code: 'KeyQ', ctrlKey: true, altKey: true, ...options,
});

it.each([[0, 4], [4, 0]])('opens exactly the selected task for a message range from %i to %i', async (start, end) => {
  render(scene());
  select('alpha', 'alpha', start, end);
  expect(document.activeElement).toBe(document.body);
  expect(press()).toBe(false);
  await vi.dynamicImportSettled();
  expect(openPluginUiView).toHaveBeenCalledExactlyOnceWith('notes', 'clip', 'alpha', undefined, undefined);
  expect(pluginUiSelection('alpha')).toBe('alph');
  expect(pluginUiSelection('bravo')).toBe('');
});

it('leaves ambiguous, remote, collapsed and removed selections unhandled', () => {
  const view = render(scene());
  expect(press()).toBe(true);
  select('alpha', 'bravo');
  expect(press()).toBe(true);
  select('remote');
  expect(press()).toBe(true);
  select('alpha', 'alpha', 2, 2);
  expect(press()).toBe(true);
  select();
  view.rerender(scene('charlie'));
  expect(press()).toBe(true);
  expect(openPluginUiView).not.toHaveBeenCalled();
});

it.each(['hidden', 'inert', 'aria-hidden'])('ignores a selection in a pane marked %s', attribute => {
  render(scene());
  select();
  screen.getByText('alpha').closest('section')!.setAttribute(attribute, 'true');
  expect(press()).toBe(true);
  expect(openPluginUiView).not.toHaveBeenCalled();
});

it('requires a visible message region with a confirmed local task matching the selection', () => {
  render(scene());
  select();
  const pane = screen.getByText('alpha').parentElement!;
  delete pane.dataset.pluginUiSelectionTask;
  expect(press()).toBe(true);
  pane.dataset.pluginUiSelectionTask = 'bravo';
  expect(press()).toBe(true);
  pane.dataset.pluginUiSelectionTask = 'alpha';
  applyPluginUiRegions({ ...DEFAULT_PLUGIN_UI_REGIONS, messages: false });
  expect(press()).toBe(true);
  expect(openPluginUiView).not.toHaveBeenCalled();
});

it('preserves focus ownership and does not infer a task for global commands', async () => {
  render(scene());
  select();
  expect(press({ code: 'KeyJ' })).toBe(false);
  await vi.dynamicImportSettled();
  expect(openPluginUiView).toHaveBeenLastCalledWith('notes', 'all', null, undefined, undefined);
  screen.getByLabelText('search').focus();
  select();
  expect(press()).toBe(true);
  screen.getByLabelText('bravo').focus();
  select();
  expect(press()).toBe(false);
  await vi.dynamicImportSettled();
  expect(openPluginUiView).toHaveBeenLastCalledWith('notes', 'clip', 'bravo', undefined, undefined);
  expect(openPluginUiView).toHaveBeenCalledTimes(2);
});

it('respects canceled, repeating, composing and locked keys before considering a selection', async () => {
  render(scene());
  select();
  document.body.addEventListener('keydown', event => event.preventDefault(), { once: true });
  expect(press()).toBe(false);
  expect(press({ repeat: true })).toBe(true);
  expect(press({ isComposing: true })).toBe(true);
  document.body.dataset.appShortcutRecording = '1';
  try { expect(press()).toBe(true); } finally { delete document.body.dataset.appShortcutRecording; }
  const release = acquireAppInteractionLock();
  try { expect(press()).toBe(true); } finally { release(); }
  await vi.dynamicImportSettled();
  expect(openPluginUiView).not.toHaveBeenCalled();
  expect(press()).toBe(false);
  await vi.dynamicImportSettled();
  expect(openPluginUiView).toHaveBeenCalledTimes(1);
});
