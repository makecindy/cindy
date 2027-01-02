// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MENU_CURRENT_ROW_ATTR, MENU_ROW_ATTR } from '@/components/ui/dropdown-menu-highlight';
import { MORPH_CONTENT_RESIZE_EVENT } from '@/components/ui/morph-popover';
import { AtMentionPanel } from '../AtMentionPanel';
import { ExtraDirsButton } from '../ExtraDirsButton';
import type { ComposerSuggestionEntry } from '@/lib/composerSuggestion';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }));
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ENTRIES: ComposerSuggestionEntry[] = [
  { kind: 'action', action: { id: 'attach-files', label: 'Add files', run: vi.fn() } },
  { kind: 'action', action: { id: 'new-goal', label: 'New goal', run: vi.fn() } },
];

function Harness({
  onSelect = vi.fn(),
  onClose = vi.fn(),
}: {
  onSelect?: (entry: ComposerSuggestionEntry) => void;
  onClose?: () => void;
}) {
  const [query, setQuery] = useState('');
  const [focusedIndex, setFocusedIndex] = useState(0);
  return (
    <AtMentionPanel
      embedded
      query={query}
      state={{ kind: 'ready', items: [], truncated: false }}
      entries={ENTRIES}
      focusedIndex={focusedIndex}
      onFocusedIndexChange={setFocusedIndex}
      onSelect={onSelect}
      onClose={onClose}
      onRetry={() => {}}
      searchValue={query}
      onSearchChange={setQuery}
    />
  );
}

const searchBox = () =>
  screen.getByRole('textbox', { name: 'newChat.atMention.typeToSearchFiles' });

describe('「+」面板的搜索框', () => {
  it('打开即聚焦,输入即回报搜索词', () => {
    render(<Harness />);
    const box = searchBox();
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: 'readme' } });
    expect((box as HTMLInputElement).value).toBe('readme');
  });

  it('回车选中当前焦点行', () => {
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);
    fireEvent.keyDown(searchBox(), { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith(ENTRIES[0]);
  });

  it('↑↓ 在面板内移动焦点行', () => {
    render(<Harness />);
    fireEvent.keyDown(searchBox(), { key: 'ArrowDown' });
    const current = document.querySelectorAll(`[${MENU_ROW_ATTR}][${MENU_CURRENT_ROW_ATTR}]`);
    expect(current.length).toBe(1);
    expect(current[0].textContent).toContain('New goal');
  });

  it('输入法组字期间的回车不当作选中', () => {
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);
    fireEvent.keyDown(searchBox(), { key: 'Enter', isComposing: true });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('空框退格收面板(编辑器收不到按键,这里补一份)', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    fireEvent.keyDown(searchBox(), { key: 'Backspace' });
    expect(onClose).toHaveBeenCalled();
  });

  it.each([undefined, 240])('内嵌长列表经 + 入口限高并滚动（上限 %s）', async (maxContentHeight) => {
    const expectedHeight = maxContentHeight ?? 400;
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(480);
    const heights = new WeakMap<HTMLElement, number>();
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'group') return heights.get(this) ?? 600;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'group') return 240;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 800, 120, 30));
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: true,
        media: '(prefers-reduced-motion: reduce)',
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        onchange: null,
        dispatchEvent: () => false,
      })),
    });

    const resources: ComposerSuggestionEntry[] = Array.from({ length: 12 }, (_, index) => ({
      kind: 'resource' as const,
      item: { type: 'file' as const, name: `file-${index}.txt`, relPath: `dir/file-${index}.txt` },
    }));

    function Host() {
      const [open, setOpen] = useState(true);
      const [query, setQuery] = useState('');
      const shown = query ? resources.slice(0, 1) : resources;
      return (
        <>
          <button type="button" onClick={() => setQuery('file-0')}>
            Filter
          </button>
          <ExtraDirsButton
            extraDirsCount={0}
            hasReferenceDirs={false}
            open={open}
            onOpenChange={setOpen}
            maxContentHeight={maxContentHeight}
            panel={
              <AtMentionPanel
                embedded
                query={query}
                state={{ kind: 'ready', items: [], truncated: false }}
                entries={shown}
                focusedIndex={0}
                onFocusedIndexChange={() => {}}
                onSelect={() => {}}
                onClose={() => setOpen(false)}
                onRetry={() => {}}
                searchValue={query}
                onSearchChange={setQuery}
                maxHeight={240}
              />
            }
          />
        </>
      );
    }

    render(<Host />);
    const panel = await screen.findByRole('group', { name: 'extraDirs.menuAria' });
    const shell = panel.firstElementChild as HTMLElement;
    await waitFor(() => {
      expect(panel.style.height).toBe(`${expectedHeight}px`);
      expect(shell.style.overflowY).toBe('hidden');
    });
    const inner = shell.querySelector('[data-morph-scroll="inner"]') as HTMLElement;
    expect(inner.style.height).toBe(`${expectedHeight}px`);
    const row = screen.getByText('file-0.txt').closest('button') as HTMLElement;
    expect(row.className).toContain('h-[36px]');
    expect(row.className).toContain('px-2.5');
    expect(row.className).toContain('shrink-0');

    const group = panel;
    heights.set(group, 80);
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /file-0\.txt/ })).toHaveLength(1);
    });
    act(() => {
      shell.dispatchEvent(new CustomEvent(MORPH_CONTENT_RESIZE_EVENT, { bubbles: true }));
    });
    expect(panel.style.height).toBe('80px');
    expect(inner.style.height).toBe('80px');
    expect(shell.style.overflowY).toBe('hidden');

    cleanup();
    vi.restoreAllMocks();

    render(
      <AtMentionPanel
        query=""
        state={{ kind: 'ready', items: [], truncated: false }}
        entries={ENTRIES}
        focusedIndex={0}
        onFocusedIndexChange={() => {}}
        onSelect={() => {}}
        onClose={() => {}}
        onRetry={() => {}}
        maxHeight={240}
      />,
    );
    const standaloneRoot = document.querySelector('[data-composer-suggestion-panel]') as HTMLElement;
    const standalone = standaloneRoot.firstElementChild as HTMLElement;
    expect(standaloneRoot.hasAttribute('data-morph-scroll')).toBe(false);
    expect(standalone.style.maxHeight).toBe('240px');
    expect(standalone.style.height).toBe('');
  });

  it('keeps action, resource, plugin, and directory rows on the same height and padding', () => {
    const mixed: ComposerSuggestionEntry[] = [
      { kind: 'action', action: { id: 'attach-files', label: 'Add files', run: vi.fn() } },
      { kind: 'resource', item: { type: 'bot', name: 'Buddy', relPath: 'bot-1' } },
      { kind: 'resource', item: { type: 'plugin-command', name: 'Art', relPath: 'art', pluginId: 'cindy-art' } },
      { kind: 'action', action: { id: 'add-extra-dir', label: 'Add dir', run: vi.fn() } },
    ];
    render(
      <AtMentionPanel
        embedded
        query=""
        state={{ kind: 'ready', items: [], truncated: false }}
        entries={mixed}
        focusedIndex={0}
        onFocusedIndexChange={() => {}}
        onSelect={() => {}}
        onClose={() => {}}
        onRetry={() => {}}
        referenceDirs={{ dirs: ['/workspace/docs'], onRemove: vi.fn() }}
      />,
    );
    const rows = [
      screen.getByText('Add files').closest('button')!,
      screen.getByText('Buddy').closest('button')!,
      screen.getByText('Art').closest('button')!,
      screen.getByText('docs').closest('[data-menu-row]')!,
      screen.getByText('Add dir').closest('button')!,
    ];
    for (const row of rows) {
      expect(row.className).toContain('h-[36px]');
      expect(row.className).toContain('px-2.5');
      expect(row.className).toContain('gap-2');
      expect(row.className).toContain('shrink-0');
    }
    expect(screen.getAllByRole('separator')).toHaveLength(2);
  });

  it('嵌入 MorphPopover 开场动画期间不抢先聚焦搜索框，settle 后再聚焦', () => {
    vi.useFakeTimers();
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(480);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'group' ? 240 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 800, 30, 30));

    function MorphHost() {
      const [open, setOpen] = useState(false);
      const [query, setQuery] = useState('');
      const [focusedIndex, setFocusedIndex] = useState(0);
      return (
        <ExtraDirsButton
          extraDirsCount={0}
          hasReferenceDirs={false}
          open={open}
          onOpenChange={setOpen}
          panel={
            <AtMentionPanel
              embedded
              query={query}
              state={{ kind: 'ready', items: [], truncated: false }}
              entries={ENTRIES}
              focusedIndex={focusedIndex}
              onFocusedIndexChange={setFocusedIndex}
              onSelect={() => {}}
              onClose={() => setOpen(false)}
              onRetry={() => {}}
              searchValue={query}
              onSearchChange={setQuery}
            />
          }
        />
      );
    }

    try {
      render(<MorphHost />);
      fireEvent.click(screen.getByRole('button', { name: 'extraDirs.menuAria' }));
      const box = searchBox();
      expect(document.activeElement).not.toBe(box);

      act(() => {
        while (rafCallbacks.length > 0) rafCallbacks.shift()!(16);
      });
      expect(document.activeElement).not.toBe(box);

      act(() => {
        vi.advanceTimersByTime(220);
      });
      expect(document.activeElement).toBe(box);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
