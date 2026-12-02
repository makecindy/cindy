// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppShortcutId } from '../../../shared/appShortcuts';

const platformState = vi.hoisted(() => ({ platform: 'win32' as 'darwin' | 'win32' }));

vi.mock('@/lib/appShortcutStore', async () => {
  const shared = await import('../../../shared/appShortcuts');
  return {
    getAppShortcutCombos: (id: AppShortcutId) =>
      shared.getEffectiveAppShortcuts({}, platformState.platform).get(id) ?? [],
    getAppShortcutPlatform: () => platformState.platform,
    subscribeAppShortcuts: () => () => {},
  };
});

import { useAppShortcut } from '../useAppShortcut';
import { dispatchForwardedAppShortcut } from '@/lib/desktopShortcutCommands';
import {
  getTerminalPreferCtrlShortcuts,
  setTerminalPreferCtrlShortcuts,
} from '@/lib/terminalShortcutPriority';

function fireKey(target: EventTarget, init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

describe('useAppShortcut terminal priority, CodeMirror yield, and webview forwarding', () => {
  beforeEach(() => {
    platformState.platform = 'win32';
    localStorage.clear();
    setTerminalPreferCtrlShortcuts(true);
    delete document.body.dataset.appShortcutRecording;
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('yields Ctrl shortcuts inside .xterm when terminal priority is on, except allowInTerminal and macOS Cmd', () => {
    const onArchive = vi.fn(() => true);
    const onTerminal = vi.fn(() => true);

    function Harness() {
      useAppShortcut('archive-or-complete-task', onArchive);
      useAppShortcut('open-terminal', onTerminal, { allowInTerminal: true });
      return (
        <div className="xterm">
          <textarea data-testid="xterm-input" />
        </div>
      );
    }

    const { getByTestId } = render(<Harness />);
    const xtermInput = getByTestId('xterm-input');
    xtermInput.focus();

    // Default preference is true (override-only: no storage key written).
    expect(getTerminalPreferCtrlShortcuts()).toBe(true);
    expect(localStorage.getItem('terminal.preferCtrlShortcuts')).toBeNull();

    // Windows Ctrl+E inside xterm yields to PTY.
    fireKey(xtermInput, { code: 'KeyE', key: 'e', ctrlKey: true });
    expect(onArchive).not.toHaveBeenCalled();

    // Ctrl+` with allowInTerminal still fires inside xterm.
    fireKey(xtermInput, { code: 'Backquote', key: '`', ctrlKey: true });
    expect(onTerminal).toHaveBeenCalledTimes(1);

    // Turning off preference lets Ctrl+E fire inside xterm (writes '0').
    act(() => setTerminalPreferCtrlShortcuts(false));
    expect(localStorage.getItem('terminal.preferCtrlShortcuts')).toBe('0');
    fireKey(xtermInput, { code: 'KeyE', key: 'e', ctrlKey: true });
    expect(onArchive).toHaveBeenCalledTimes(1);

    // Restoring true clears the override key, and macOS ⌘E still works inside xterm.
    act(() => setTerminalPreferCtrlShortcuts(true));
    expect(localStorage.getItem('terminal.preferCtrlShortcuts')).toBeNull();
    platformState.platform = 'darwin';
    fireKey(xtermInput, { code: 'KeyE', key: 'e', metaKey: true });
    expect(onArchive).toHaveBeenCalledTimes(2);
  });

  it('yields shortcuts marked yieldToCodeMirror when focus is inside .cm-editor', () => {
    platformState.platform = 'darwin';
    const onCheatSheet = vi.fn(() => true);

    function Harness() {
      useAppShortcut('shortcut-cheatsheet', onCheatSheet, { yieldToCodeMirror: true });
      return (
        <div>
          <div className="cm-editor">
            <div data-testid="cm-content" tabIndex={0} />
          </div>
          <button type="button" data-testid="outside">
            outside
          </button>
        </div>
      );
    }

    const { getByTestId } = render(<Harness />);
    const cm = getByTestId('cm-content');
    const outside = getByTestId('outside');

    cm.focus();
    fireKey(cm, { code: 'Slash', key: '/', metaKey: true });
    expect(onCheatSheet).not.toHaveBeenCalled();

    outside.focus();
    fireKey(outside, { code: 'Slash', key: '/', metaKey: true });
    expect(onCheatSheet).toHaveBeenCalledTimes(1);
  });

  it('yields toggle-review-tab (Mod+D) inside .cm-editor when yieldToCodeMirror is set', () => {
    platformState.platform = 'darwin';
    const onToggleReview = vi.fn(() => true);

    function Harness() {
      useAppShortcut('toggle-review-tab', onToggleReview, { yieldToCodeMirror: true });
      return (
        <div>
          <div className="cm-editor">
            <div data-testid="cm-content" tabIndex={0} />
          </div>
          <button type="button" data-testid="outside">
            outside
          </button>
        </div>
      );
    }

    const { getByTestId } = render(<Harness />);
    const cm = getByTestId('cm-content');
    const outside = getByTestId('outside');

    cm.focus();
    fireKey(cm, { code: 'KeyD', key: 'd', metaKey: true });
    expect(onToggleReview).not.toHaveBeenCalled();

    outside.focus();
    fireKey(outside, { code: 'KeyD', key: 'd', metaKey: true });
    expect(onToggleReview).toHaveBeenCalledTimes(1);
  });

  it('executes handler when a matching shortcut is forwarded from a guest webview', () => {
    const onPalette = vi.fn(() => true);

    function Harness() {
      useAppShortcut('command-palette', onPalette);
      return null;
    }

    render(<Harness />);
    expect(dispatchForwardedAppShortcut('command-palette')).toBe(true);
    expect(onPalette).toHaveBeenCalledTimes(1);

    // Respects shortcut recording suppression.
    document.body.dataset.appShortcutRecording = '1';
    expect(dispatchForwardedAppShortcut('command-palette')).toBe(false);
    expect(onPalette).toHaveBeenCalledTimes(1);
  });
});
