// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireAppInteractionLock } from '@/lib/appInteractionLock';
import { getAppShortcutCombos } from '@/lib/appShortcutStore';
import { pluginUiSelection } from '../pluginUiContext';
import type { InstalledGhost } from '../../../shared/ghost';
import type { PluginUiLauncher } from '../PluginUiContributions';

const mocked = vi.hoisted(() => ({
  launchers: [] as PluginUiLauncher[],
  runPluginUiLauncher: vi.fn(async () => {}),
}));

vi.mock('../PluginUiContributions', () => ({
  usePluginUiLaunchers: () => mocked.launchers,
  runPluginUiLauncher: mocked.runPluginUiLauncher,
}));

vi.mock('@/features/right-sidebar/lib/openPluginUiView', () => ({
  openPluginUiView: vi.fn(),
}));

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { PluginUiHost } from '../PluginUiHost';

const fixtureGhost: InstalledGhost = {
  enabled: true,
  dir: '/fixture',
  approval: { state: 'approved', revision: 'one' },
  manifest: {
    schemaVersion: 3,
    id: 'reader',
    name: 'Reader',
    kind: 'chip',
    entry: 'main.js',
    version: '1',
    tools: [],
  },
};

function makeLauncher(overrides: Partial<PluginUiLauncher> = {}): PluginUiLauncher {
  return {
    ghost: fixtureGhost,
    instanceId: 'reader',
    id: 'read-selection',
    title: 'Read Selection',
    kind: 'command',
    view: 'reader-view',
    scope: 'task',
    shortcut: 'Alt+R',
    ...overrides,
  };
}

function selectNodes(startNode: Node, startOffset: number, endNode: Node, endOffset: number): void {
  const selection = document.getSelection();
  if (!selection) throw new Error('Selection API unavailable');
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  selection.removeAllRanges();
  selection.addRange(range);
}

function dispatchShortcut(
  target: EventTarget = window,
  init: KeyboardEventInit = { key: 'r', code: 'KeyR', altKey: true },
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

describe('PluginUiHost task shortcut selection resolution', () => {
  beforeEach(() => {
    mocked.launchers = [];
    mocked.runPluginUiLauncher.mockReset();
    mocked.runPluginUiLauncher.mockResolvedValue(undefined);
    document.getSelection()?.removeAllRanges();
    delete document.body.dataset.appShortcutRecording;
    window.electronAPI = {
      maker: {
        mcpApps: vi.fn(async () => ({})),
        onPluginUiAction: () => () => {},
      },
    } as unknown as typeof window.electronAPI;
  });

  afterEach(() => {
    cleanup();
    document.getSelection()?.removeAllRanges();
    delete document.body.dataset.appShortcutRecording;
    vi.restoreAllMocks();
  });

  it('triggers a task command from a non-empty local chat selection when focus falls to body and preserves the selection', () => {
    const command = makeLauncher();
    mocked.launchers = [command];
    const { getByTestId } = render(
      <>
        <PluginUiHost />
        <section data-plugin-ui-task="task-local-1">
          <p data-testid="message">Hello selected chat text</p>
        </section>
      </>,
    );
    const textNode = getByTestId('message').firstChild!;
    selectNodes(textNode, 6, textNode, 24);
    expect(document.activeElement).toBe(document.body);

    const event = dispatchShortcut(document.body);

    expect(event.defaultPrevented).toBe(true);
    expect(mocked.runPluginUiLauncher).toHaveBeenCalledTimes(1);
    expect(mocked.runPluginUiLauncher).toHaveBeenCalledWith(command, 'task-local-1');
    expect(document.getSelection()?.toString()).toBe('selected chat text');
    expect(pluginUiSelection('task-local-1')).toBe('selected chat text');
  });

  it('supports element-level selection endpoints inside the task container', () => {
    const command = makeLauncher();
    mocked.launchers = [command];
    const { getByTestId } = render(
      <>
        <PluginUiHost />
        <section data-testid="task-root" data-plugin-ui-task="task-local-el">
          <p>Whole task selection</p>
        </section>
      </>,
    );
    const root = getByTestId('task-root');
    const range = document.createRange();
    range.selectNodeContents(root);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    const event = dispatchShortcut(document.body);

    expect(event.defaultPrevented).toBe(true);
    expect(mocked.runPluginUiLauncher).toHaveBeenCalledWith(command, 'task-local-el');
    expect(pluginUiSelection('task-local-el')).toBe('Whole task selection');
  });

  it('does not guess a foreground task when there is no selection, collapsed caret, or whitespace-only selection', () => {
    const command = makeLauncher();
    mocked.launchers = [command];
    const { getByTestId } = render(
      <>
        <PluginUiHost />
        <section data-plugin-ui-task="only-task">
          <p data-testid="message">   visible text</p>
        </section>
      </>,
    );
    const textNode = getByTestId('message').firstChild!;

    expect(dispatchShortcut(document.body).defaultPrevented).toBe(false);
    expect(mocked.runPluginUiLauncher).not.toHaveBeenCalled();

    selectNodes(textNode, 5, textNode, 5);
    expect(dispatchShortcut(document.body).defaultPrevented).toBe(false);
    expect(mocked.runPluginUiLauncher).not.toHaveBeenCalled();

    selectNodes(textNode, 0, textNode, 3);
    expect(dispatchShortcut(document.body).defaultPrevented).toBe(false);
    expect(mocked.runPluginUiLauncher).not.toHaveBeenCalled();
  });

  it('rejects cross-task, task-to-outside, remote-task, and hidden-task selections', () => {
    const command = makeLauncher();
    mocked.launchers = [command];
    const { getByTestId } = render(
      <>
        <PluginUiHost />
        <aside data-testid="outside">Sidebar text</aside>
        <section data-plugin-ui-task="task-a">
          <p data-testid="msg-a">Task A text</p>
        </section>
        <section data-plugin-ui-task="task-b">
          <p data-testid="msg-b">Task B text</p>
        </section>
        <section data-testid="remote-task">
          <p data-testid="msg-remote">Remote task text</p>
        </section>
        <div aria-hidden="true">
          <section data-plugin-ui-task="task-hidden">
            <p data-testid="msg-hidden">Hidden task text</p>
          </section>
        </div>
      </>,
    );

    const aNode = getByTestId('msg-a').firstChild!;
    const bNode = getByTestId('msg-b').firstChild!;
    const outsideNode = getByTestId('outside').firstChild!;
    const remoteNode = getByTestId('msg-remote').firstChild!;
    const hiddenNode = getByTestId('msg-hidden').firstChild!;

    selectNodes(aNode, 0, bNode, 6);
    expect(dispatchShortcut(document.body).defaultPrevented).toBe(false);
    expect(pluginUiSelection('task-a')).toBe('');
    expect(pluginUiSelection('task-b')).toBe('');

    selectNodes(outsideNode, 0, aNode, 4);
    expect(dispatchShortcut(document.body).defaultPrevented).toBe(false);
    expect(pluginUiSelection('task-a')).toBe('');

    selectNodes(remoteNode, 0, remoteNode, 6);
    expect(dispatchShortcut(document.body).defaultPrevented).toBe(false);

    selectNodes(hiddenNode, 0, hiddenNode, 6);
    expect(dispatchShortcut(document.body).defaultPrevented).toBe(false);
    expect(pluginUiSelection('task-hidden')).toBe('');

    expect(mocked.runPluginUiLauncher).not.toHaveBeenCalled();
  });

  it('preserves focus priority inside a task and refuses selection fallback when focus is on an outside input or control', () => {
    const command = makeLauncher();
    mocked.launchers = [command];
    const { getByTestId } = render(
      <>
        <PluginUiHost />
        <input data-testid="sidebar-search" />
        <button type="button" data-testid="sidebar-button">Nav</button>
        <section data-plugin-ui-task="task-a">
          <textarea data-testid="composer-a" />
          <p data-testid="msg-a">Task A message</p>
        </section>
        <section data-plugin-ui-task="task-b">
          <p data-testid="msg-b">Task B message</p>
        </section>
      </>,
    );

    const msgB = getByTestId('msg-b').firstChild!;
    const composerA = getByTestId('composer-a') as HTMLTextAreaElement;
    const sidebarSearch = getByTestId('sidebar-search') as HTMLInputElement;
    const sidebarButton = getByTestId('sidebar-button') as HTMLButtonElement;

    selectNodes(msgB, 0, msgB, 6);
    composerA.focus();
    const focusedEvent = dispatchShortcut(composerA);
    expect(focusedEvent.defaultPrevented).toBe(true);
    expect(mocked.runPluginUiLauncher).toHaveBeenLastCalledWith(command, 'task-a');

    mocked.runPluginUiLauncher.mockClear();
    sidebarSearch.focus();
    expect(dispatchShortcut(sidebarSearch).defaultPrevented).toBe(false);
    expect(mocked.runPluginUiLauncher).not.toHaveBeenCalled();

    sidebarButton.focus();
    expect(dispatchShortcut(sidebarButton).defaultPrevented).toBe(false);
    expect(mocked.runPluginUiLauncher).not.toHaveBeenCalled();

    sidebarButton.blur();
    expect(document.activeElement).toBe(document.body);
    expect(dispatchShortcut(sidebarSearch).defaultPrevented).toBe(false);
    expect(mocked.runPluginUiLauncher).not.toHaveBeenCalled();
  });

  it('keeps non-task commands unchanged and does not pass selection sessionId to them', () => {
    const globalCommand = makeLauncher({ id: 'open-global', scope: 'global', shortcut: 'Alt+G' });
    const toolCommand = makeLauncher({ id: 'run-tool', view: undefined, scope: undefined, shortcut: 'Alt+T' });
    mocked.launchers = [globalCommand, toolCommand];
    const { getByTestId } = render(
      <>
        <PluginUiHost />
        <section data-plugin-ui-task="task-a">
          <textarea data-testid="composer-a" />
          <p data-testid="msg-a">Selected chat text</p>
        </section>
      </>,
    );

    const msgA = getByTestId('msg-a').firstChild!;
    selectNodes(msgA, 0, msgA, 8);

    const globalEvent = dispatchShortcut(document.body, { key: 'g', code: 'KeyG', altKey: true });
    expect(globalEvent.defaultPrevented).toBe(true);
    expect(mocked.runPluginUiLauncher).toHaveBeenLastCalledWith(globalCommand, null);

    const toolEvent = dispatchShortcut(document.body, { key: 't', code: 'KeyT', altKey: true });
    expect(toolEvent.defaultPrevented).toBe(true);
    expect(mocked.runPluginUiLauncher).toHaveBeenLastCalledWith(toolCommand, null);

    (getByTestId('composer-a') as HTMLTextAreaElement).focus();
    const focusedToolEvent = dispatchShortcut(getByTestId('composer-a'), { key: 't', code: 'KeyT', altKey: true });
    expect(focusedToolEvent.defaultPrevented).toBe(true);
    expect(mocked.runPluginUiLauncher).toHaveBeenLastCalledWith(toolCommand, 'task-a');
  });

  it('keeps existing shortcut protections for reserved combos, app conflicts, locks, recording, repeat, composing, and defaultPrevented', () => {
    const appCombo = getAppShortcutCombos('command-palette')[0];
    expect(appCombo).toBeDefined();
    const appShortcutString = [
      appCombo.ctrl ? 'Ctrl' : '',
      appCombo.meta ? 'Meta' : '',
      appCombo.alt ? 'Alt' : '',
      appCombo.shift ? 'Shift' : '',
      appCombo.code.replace(/^Key/, ''),
    ].filter(Boolean).join('+');
    const validCommand = makeLauncher({ id: 'valid', shortcut: 'Alt+R' });
    const reservedCommand = makeLauncher({ id: 'reserved', shortcut: 'Ctrl+C' });
    const conflictingCommand = makeLauncher({ id: 'conflict', shortcut: appShortcutString });
    mocked.launchers = [reservedCommand, conflictingCommand, validCommand];

    const { getByTestId } = render(
      <>
        <PluginUiHost />
        <section data-plugin-ui-task="task-a">
          <p data-testid="msg-a">Protected selection text</p>
        </section>
      </>,
    );

    const msgA = getByTestId('msg-a').firstChild!;
    selectNodes(msgA, 0, msgA, 9);

    expect(dispatchShortcut(document.body, { key: 'c', code: 'KeyC', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(dispatchShortcut(document.body, {
      key: appCombo.code.replace(/^Key/, '').toLowerCase(),
      code: appCombo.code,
      ctrlKey: appCombo.ctrl,
      metaKey: appCombo.meta,
      altKey: appCombo.alt,
      shiftKey: appCombo.shift,
    }).defaultPrevented).toBe(false);

    expect(dispatchShortcut(document.body, { key: 'r', code: 'KeyR', altKey: true, repeat: true }).defaultPrevented).toBe(false);
    expect(dispatchShortcut(document.body, { key: 'r', code: 'KeyR', altKey: true, isComposing: true }).defaultPrevented).toBe(false);

    const prevented = new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', altKey: true, bubbles: true, cancelable: true });
    prevented.preventDefault();
    document.body.dispatchEvent(prevented);

    document.body.dataset.appShortcutRecording = '1';
    expect(dispatchShortcut(document.body).defaultPrevented).toBe(false);
    delete document.body.dataset.appShortcutRecording;

    const releaseLock = acquireAppInteractionLock();
    try {
      expect(dispatchShortcut(document.body).defaultPrevented).toBe(false);
    } finally {
      releaseLock();
    }

    expect(mocked.runPluginUiLauncher).not.toHaveBeenCalled();
    expect(document.getSelection()?.toString()).toBe('Protected');
  });
});
