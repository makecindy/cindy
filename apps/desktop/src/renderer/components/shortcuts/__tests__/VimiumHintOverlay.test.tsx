// @vitest-environment jsdom
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { act, render, fireEvent, cleanup } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { VimiumHintOverlay } from '../VimiumHintOverlay';
import { VimShortcutsDialog } from '../VimShortcutsDialog';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import {
  VIM_HINTS_ACTIVE_DATASET_KEY,
  VIM_MODE_DOM_ATTR,
  VIM_MODE_STORAGE_KEY,
  getVimModeEnabled,
  registerComposerVimPendingClearer,
  setVimModeEnabled,
} from '@/lib/vimModePreference';
import { VIM_STEP_SCROLL_PX, generateHintLabels } from '@/lib/vimiumHints';

function mockRect(el: HTMLElement, left: number, top: number, width = 80, height = 28): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect);
}

describe('vimModePreference & VimiumHintOverlay', () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY];
    delete document.body.dataset.appShortcutRecording;
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    delete document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY];
    delete document.body.dataset.appShortcutRecording;
    vi.restoreAllMocks();
  });

  it('defaults to off and follows override-only persistence', () => {
    expect(getVimModeEnabled()).toBe(false);
    expect(localStorage.getItem(VIM_MODE_STORAGE_KEY)).toBeNull();

    setVimModeEnabled(true);
    expect(getVimModeEnabled()).toBe(true);
    expect(localStorage.getItem(VIM_MODE_STORAGE_KEY)).toBe('1');

    setVimModeEnabled(false);
    expect(getVimModeEnabled()).toBe(false);
    expect(localStorage.getItem(VIM_MODE_STORAGE_KEY)).toBeNull();
  });

  it.each([1, 5, 14, 25, 196, 220])('generates %i prefix-free unique hint labels', (count) => {
    const labels = generateHintLabels(count);
    expect(labels).toHaveLength(count);
    expect(new Set(labels).size).toBe(count);
    for (let i = 0; i < labels.length; i++) {
      for (let j = i + 1; j < labels.length; j++) {
        expect(labels[i].startsWith(labels[j])).toBe(false);
        expect(labels[j].startsWith(labels[i])).toBe(false);
      }
    }
  });

  it('does not trigger when Vim mode is off, and clicks target when on', () => {
    const onBtnClick = vi.fn();
    const { getByTestId, queryByTestId } = render(
      <>
        <button data-testid="nav-btn" onClick={onBtnClick}>
          Settings
        </button>
        <VimiumHintOverlay />
      </>,
    );
    mockRect(getByTestId('nav-btn'), 20, 20);

    fireEvent.keyDown(document.body, { key: 'f' });
    expect(queryByTestId('vimium-hints-overlay')).toBeNull();

    act(() => {
      setVimModeEnabled(true);
    });
    fireEvent.keyDown(document.body, { key: 'f' });

    const overlay = getByTestId('vimium-hints-overlay');
    const firstHint = overlay.querySelector<HTMLElement>('[data-vim-hint-label]');
    expect(firstHint).not.toBeNull();
    expect(document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY]).toBe('1');

    const label = firstHint!.dataset.vimHintLabel!;
    for (const ch of label) {
      fireEvent.keyDown(document.body, { key: ch });
    }

    expect(onBtnClick).toHaveBeenCalledTimes(1);
    expect(queryByTestId('vimium-hints-overlay')).toBeNull();
    expect(document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY]).toBeUndefined();
  });

  it('triggers from Composer Normal mode, yields in Insert / plain input / xterm / CodeMirror', () => {
    setVimModeEnabled(true);
    const onTabClick = vi.fn();
    const { getByTestId, queryByTestId } = render(
      <>
        <button role="tab" data-testid="tab-btn" onClick={onTabClick}>
          Tab 1
        </button>
        <input data-testid="plain-input" />
        <div
          data-testid="composer-insert"
          contentEditable
          suppressContentEditableWarning
          {...{ [VIM_MODE_DOM_ATTR]: 'insert' }}
        />
        <div
          data-testid="composer-normal"
          contentEditable
          suppressContentEditableWarning
          {...{ [VIM_MODE_DOM_ATTR]: 'normal' }}
        />
        <div className="xterm">
          <div data-testid="xterm-inner" tabIndex={0} />
        </div>
        <div className="cm-editor">
          <div data-testid="cm-inner" tabIndex={0} />
        </div>
        <VimiumHintOverlay />
      </>,
    );
    mockRect(getByTestId('tab-btn'), 10, 10);

    for (const id of ['plain-input', 'composer-insert', 'xterm-inner', 'cm-inner']) {
      fireEvent.keyDown(getByTestId(id), { key: 'f' });
      expect(queryByTestId('vimium-hints-overlay'), id).toBeNull();
    }

    fireEvent.keyDown(getByTestId('composer-normal'), { key: 'f' });
    expect(queryByTestId('vimium-hints-overlay')).not.toBeNull();

    const downstreamEscape = vi.fn();
    document.addEventListener('keydown', downstreamEscape);
    fireEvent.keyDown(getByTestId('composer-normal'), { key: 'Escape' });
    document.removeEventListener('keydown', downstreamEscape);

    expect(queryByTestId('vimium-hints-overlay')).toBeNull();
    expect(downstreamEscape).not.toHaveBeenCalled();
  });

  it('scopes hints to the topmost open dialog when a modal is active', () => {
    setVimModeEnabled(true);
    const { getByTestId } = render(
      <>
        <button data-testid="bg-btn">Background</button>
        <div role="dialog" data-testid="top-dialog">
          <button data-testid="dialog-btn">Confirm</button>
        </div>
        <VimiumHintOverlay />
      </>,
    );
    mockRect(getByTestId('bg-btn'), 10, 10);
    mockRect(getByTestId('top-dialog'), 100, 100, 400, 300);
    mockRect(getByTestId('dialog-btn'), 140, 180);

    fireEvent.keyDown(document.body, { key: 'f' });
    const overlay = getByTestId('vimium-hints-overlay');
    const labels = overlay.querySelectorAll('[data-vim-hint-label]');
    expect(labels).toHaveLength(1);
    expect(labels[0].className).toContain('bg-[var(--task-tag-yellow)]');
  });

  it('scrolls main pane with j/k and Ctrl+d/u, and scrolls left sidebar with Alt+j/k', () => {
    setVimModeEnabled(true);
    const { getByTestId } = render(
      <>
        <aside>
          <div
            data-testid="left-sidebar-scroll"
            style={{ overflowY: 'auto' }}
          />
        </aside>
        <main data-panel-drag-root="chat-main">
          <div
            data-testid="main-scroll"
            style={{ overflowY: 'auto' }}
          />
          <div data-chat-input-root="true">
            <div
              data-testid="composer-normal"
              contentEditable
              suppressContentEditableWarning
              {...{ [VIM_MODE_DOM_ATTR]: 'normal' }}
            />
          </div>
        </main>
        <aside data-panel-drag-root="right-tabs">
          <div
            data-testid="right-sidebar-scroll"
            style={{ overflowY: 'auto' }}
          />
        </aside>
        <VimiumHintOverlay />
      </>,
    );

    const mainEl = getByTestId('main-scroll');
    const leftEl = getByTestId('left-sidebar-scroll');
    const rightEl = getByTestId('right-sidebar-scroll');
    for (const [el, w, h, sh] of [
      [mainEl, 800, 500, 2000],
      [leftEl, 240, 500, 1500],
      [rightEl, 360, 500, 1500],
    ] as const) {
      mockRect(el, 0, 0, w, h);
      Object.defineProperty(el, 'clientWidth', { value: w, configurable: true });
      Object.defineProperty(el, 'clientHeight', { value: h, configurable: true });
      Object.defineProperty(el, 'scrollHeight', { value: sh, configurable: true });
      el.scrollTop = 0;
    }

    fireEvent.keyDown(document.body, { key: 'j' });
    expect(mainEl.scrollTop).toBe(VIM_STEP_SCROLL_PX);
    fireEvent.keyDown(document.body, { key: 'k' });
    expect(mainEl.scrollTop).toBe(0);

    fireEvent.keyDown(getByTestId('composer-normal'), { key: 'd', ctrlKey: true });
    expect(mainEl.scrollTop).toBe(250);
    fireEvent.keyDown(getByTestId('composer-normal'), { key: 'u', ctrlKey: true });
    expect(mainEl.scrollTop).toBe(0);

    fireEvent.keyDown(getByTestId('composer-normal'), { key: '∆', code: 'KeyJ', altKey: true });
    expect(leftEl.scrollTop).toBe(VIM_STEP_SCROLL_PX);
    expect(rightEl.scrollTop).toBe(0);
    fireEvent.keyDown(document.body, { key: 'k', code: 'KeyK', altKey: true });
    expect(leftEl.scrollTop).toBe(0);
  });

  it('toggles Vim shortcuts help dialog on ? in Normal mode and yields in text inputs', () => {
    setVimModeEnabled(true);
    const { getByTestId, queryByTestId } = render(
      <>
        <input data-testid="plain-input" />
        <div
          data-testid="composer-normal"
          contentEditable
          suppressContentEditableWarning
          {...{ [VIM_MODE_DOM_ATTR]: 'normal' }}
        />
        <VimiumHintOverlay />
      </>,
    );

    fireEvent.keyDown(getByTestId('plain-input'), { key: '?', shiftKey: true });
    expect(queryByTestId('vim-shortcuts-dialog')).toBeNull();

    const composer = getByTestId('composer-normal');
    composer.focus();
    fireEvent.keyDown(composer, { key: '?', shiftKey: true });
    const dialog = getByTestId('vim-shortcuts-dialog');
    expect(dialog).not.toBeNull();
    expect(document.activeElement).toBe(dialog);

    fireEvent.keyDown(dialog, { key: '?', shiftKey: true });
    expect(queryByTestId('vim-shortcuts-dialog')).toBeNull();
  });

  it('intercepts zero keyboard events across all Vim bindings when disabled', () => {
    expect(getVimModeEnabled()).toBe(false);
    const { queryByTestId } = render(<VimiumHintOverlay />);

    const combos: KeyboardEventInit[] = [
      { key: 'f' },
      { key: 'j' },
      { key: 'k' },
      { key: 'd', ctrlKey: true },
      { key: 'u', ctrlKey: true },
      { key: 'j', code: 'KeyJ', altKey: true },
      { key: 'k', code: 'KeyK', altKey: true },
      { key: '?', shiftKey: true },
      { key: 'Escape' },
    ];

    for (const init of combos) {
      const event = new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        ...init,
      });
      document.body.dispatchEvent(event);
      expect(event.defaultPrevented, JSON.stringify(init)).toBe(false);
    }
    expect(queryByTestId('vimium-hints-overlay')).toBeNull();
    expect(queryByTestId('vim-shortcuts-dialog')).toBeNull();
  });

  it.each([
    {
      platform: 'darwin',
      expected: ['⌥J', '⌥K', '⌃D', '⌃U', '⌃R'],
      forbidden: ['Alt+J', 'Ctrl+D'],
    },
    {
      platform: 'win32',
      expected: ['Alt+J', 'Alt+K', 'Ctrl+D', 'Ctrl+U', 'Ctrl+R'],
      forbidden: ['⌥J', '⌃D'],
    },
    {
      platform: 'linux',
      expected: ['Alt+J', 'Alt+K', 'Ctrl+D', 'Ctrl+U', 'Ctrl+R'],
      forbidden: ['⌥J', '⌃D'],
    },
  ])(
    'formats VimShortcutsDialog modifier keycaps for $platform',
    ({ platform, expected, forbidden }) => {
      const { getByTestId } = render(
        <VimShortcutsDialog open onClose={() => {}} platform={platform} />,
      );
      const dialog = getByTestId('vim-shortcuts-dialog');
      const keycaps = Array.from(dialog.querySelectorAll('kbd')).map((el) => el.textContent);
      for (const label of expected) {
        expect(keycaps).toContain(label);
      }
      for (const label of forbidden) {
        expect(keycaps).not.toContain(label);
      }
      expect(keycaps).toContain('d');
      expect(keycaps).toContain('D');
      expect(keycaps).toContain('gg');
      expect(keycaps).toContain('G');
    },
  );

  it('yields pre-existing useAppShortcut Ctrl+U to Vim scrolling once Vim mode is toggled on', () => {
    const onAttention = vi.fn();
    function AttentionListener() {
      useAppShortcut('session-next-attention', onAttention);
      return null;
    }

    const { getByTestId } = render(
      <>
        <AttentionListener />
        <main>
          <div data-testid="main-scroll" style={{ overflowY: 'auto' }}>
            content
          </div>
        </main>
        <VimiumHintOverlay />
      </>,
    );

    const mainEl = getByTestId('main-scroll');
    mockRect(mainEl, 240, 0, 800, 400);
    Object.defineProperty(mainEl, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(mainEl, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(mainEl, 'scrollHeight', { value: 2000, configurable: true });
    mainEl.scrollTop = 500;

    fireEvent.keyDown(document.body, { key: 'u', code: 'KeyU', ctrlKey: true });
    expect(onAttention).toHaveBeenCalledTimes(1);
    expect(mainEl.scrollTop).toBe(500);
    onAttention.mockClear();

    act(() => {
      setVimModeEnabled(true);
    });

    fireEvent.keyDown(document.body, { key: 'u', code: 'KeyU', ctrlKey: true });
    expect(onAttention).not.toHaveBeenCalled();
    expect(mainEl.scrollTop).toBe(300);
  });

  it('keeps global Vim shortcuts reserved in Composer Visual mode while routing j/k to the editor', () => {
    setVimModeEnabled(true);
    const onAttention = vi.fn();
    function AttentionListener() {
      useAppShortcut('session-next-attention', onAttention);
      return null;
    }

    const { getByTestId, queryByTestId } = render(
      <>
        <AttentionListener />
        <button data-testid="nav-btn">Settings</button>
        <main>
          <div data-testid="main-scroll" style={{ overflowY: 'auto' }}>
            content
          </div>
          <div
            data-testid="composer-visual"
            contentEditable
            suppressContentEditableWarning
            {...{ [VIM_MODE_DOM_ATTR]: 'visual' }}
          />
        </main>
        <VimiumHintOverlay />
      </>,
    );
    mockRect(getByTestId('nav-btn'), 20, 20);

    const mainEl = getByTestId('main-scroll');
    mockRect(mainEl, 240, 0, 800, 400);
    Object.defineProperty(mainEl, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(mainEl, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(mainEl, 'scrollHeight', { value: 2000, configurable: true });
    mainEl.scrollTop = 500;
    const composer = getByTestId('composer-visual');

    const downstreamJ = vi.fn();
    document.addEventListener('keydown', downstreamJ);
    fireEvent.keyDown(composer, { key: 'j' });
    document.removeEventListener('keydown', downstreamJ);
    expect(mainEl.scrollTop).toBe(500);
    expect(downstreamJ).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(composer, { key: 'u', code: 'KeyU', ctrlKey: true });
    expect(onAttention).not.toHaveBeenCalled();
    expect(mainEl.scrollTop).toBe(300);

    fireEvent.keyDown(composer, { key: 'f' });
    expect(queryByTestId('vimium-hints-overlay')).not.toBeNull();
  });

  it('clears pending composer Vim operator before handling global f, Ctrl+d, and ?', () => {
    setVimModeEnabled(true);
    const clearSpy = vi.fn();
    const unregister = registerComposerVimPendingClearer(clearSpy);
    try {
      const { getByTestId } = render(
        <>
          <button data-testid="btn">Click</button>
          <main>
            <div data-testid="main-scroll" className="overflow-y-auto">
              content
            </div>
          </main>
          <div
            data-testid="composer-normal"
            contentEditable
            suppressContentEditableWarning
            {...{ [VIM_MODE_DOM_ATTR]: 'normal' }}
          />
          <VimiumHintOverlay />
        </>,
      );
      mockRect(getByTestId('btn'), 10, 10);
      const mainEl = getByTestId('main-scroll');
      Object.defineProperty(mainEl, 'clientHeight', { value: 400, configurable: true });
      Object.defineProperty(mainEl, 'scrollHeight', { value: 2000, configurable: true });
      const composer = getByTestId('composer-normal');

      fireEvent.keyDown(composer, { key: 'f' });
      expect(clearSpy).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(document.body, { key: 'Escape' });

      fireEvent.keyDown(composer, { key: 'd', ctrlKey: true });
      expect(clearSpy).toHaveBeenCalledTimes(2);

      fireEvent.keyDown(composer, { key: '?', shiftKey: true });
      expect(clearSpy).toHaveBeenCalledTimes(3);
    } finally {
      unregister();
    }
  });

  it('lets non-Vim modified app shortcuts execute on first press while dismissing active hints', () => {
    const onPalette = vi.fn(() => true);
    const onAttention = vi.fn(() => true);
    function ShortcutListeners() {
      useAppShortcut('command-palette', onPalette, { stopImmediate: true });
      useAppShortcut('session-next-attention', onAttention);
      return null;
    }

    const { getByTestId, queryByTestId } = render(
      <>
        <ShortcutListeners />
        <button data-testid="nav-btn">Settings</button>
        <VimiumHintOverlay />
      </>,
    );
    mockRect(getByTestId('nav-btn'), 20, 20);

    act(() => {
      setVimModeEnabled(true);
    });

    fireEvent.keyDown(document.body, { key: 'f' });
    expect(queryByTestId('vimium-hints-overlay')).not.toBeNull();

    const isMac = getAppShortcutPlatform() === 'darwin';
    fireEvent.keyDown(document.body, {
      key: 'k',
      code: 'KeyK',
      ctrlKey: !isMac,
      metaKey: isMac,
    });
    expect(onPalette).toHaveBeenCalledTimes(1);
    expect(queryByTestId('vimium-hints-overlay')).toBeNull();
    expect(document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY]).toBeUndefined();

    fireEvent.keyDown(document.body, { key: 'f' });
    expect(queryByTestId('vimium-hints-overlay')).not.toBeNull();
    fireEvent.keyDown(document.body, { key: 'u', code: 'KeyU', ctrlKey: true });
    expect(onAttention).not.toHaveBeenCalled();
    expect(queryByTestId('vimium-hints-overlay')).toBeNull();
  });
});
